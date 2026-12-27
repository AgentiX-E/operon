// Chrome DevTools Protocol browser provider.
//
// The provider speaks CDP over a caller-supplied websocket transport (Node's
// built-in WebSocket by default) with no browser-automation dependency. One
// provider connection creates one target per opened session; every action is
// a real input event (mouse, text, key, wheel) or navigation command, and a
// fresh accessibility-tree observation is returned after each action.
//
// The page session is also constructible around any `CdpClient`, so a host
// can supply another transport while keeping the same closed action mapping.

import { WebSocket } from 'node:http';
import {
  BROWSER_ERRORS,
  BROWSER_LIMITS,
  BROWSER_PROVIDER_CONTRACT,
  BROWSER_SCREENSHOT_SCHEMA,
  BROWSER_SNAPSHOT_SCHEMA,
  clipBrowserText,
  type BrowserAction,
  type BrowserKey,
  type BrowserNode,
  type BrowserObservation,
  type BrowserOpenOptions,
  type BrowserProvider,
  type BrowserScreenshot,
  type BrowserSession,
  type BrowserViewport,
} from '@agentix-e/operon-specs';
import { BrowserError } from './errors.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 5000;
const DEFAULT_VIEWPORT: BrowserViewport = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_SCROLL_PX = 600;
const CDP_STALE_NODE_CODE = -32000;
const SETTLE_MS = 40;
const LOAD_POLL_MS = 15;
const SCREENSHOT_JPEG_QUALITY = 80;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SCREENSHOT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

type CdpParams = Record<string, unknown>;

export interface CdpSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onOpen(handler: () => void): void;
  onError(handler: () => void): void;
  onClose(handler: () => void): void;
  onMessage(handler: (data: string) => void): void;
}

export interface CdpTransport {
  isOpen(): boolean;
  send(data: string): void;
  close(): void;
  onMessage(handler: (data: string) => void): void;
  onClose(handler: () => void): void;
}

export interface CdpClient {
  send(method: string, params?: CdpParams, sessionId?: string): Promise<Record<string, unknown>>;
  close(): void;
}

export interface CdpPendingCall {
  readonly method: string;
  clear(): void;
  resolve(result: Record<string, unknown>): void;
  reject(error: BrowserError): void;
}

interface CdpErrorBody {
  readonly code?: unknown;
  readonly message?: unknown;
}

interface CdpMessage {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: CdpErrorBody;
}

/**
 * Route one raw CDP websocket frame to its pending call. Events (no numeric
 * id), unknown ids and malformed frames are ignored.
 */
export function handleCdpMessage(raw: string, pending: Map<number, CdpPendingCall>): void {
  let message: CdpMessage;
  try {
    message = JSON.parse(raw) as CdpMessage;
  } catch {
    return;
  }
  if (message === null || typeof message !== 'object' || typeof message.id !== 'number') return;
  const call = pending.get(message.id);
  if (call === undefined) return;
  pending.delete(message.id);
  call.clear();
  if (message.error !== undefined) {
    call.reject(new BrowserError(
      BROWSER_ERRORS.CDP_ERROR,
      `CDP ${call.method} failed: ${String(message.error.message)}`,
      { code: message.error.code },
    ));
    return;
  }
  call.resolve((message.result ?? {}) as Record<string, unknown>);
}

/** Build a JSON-RPC client over a transport with a per-command timeout. */
export function createCdpClient(transport: CdpTransport, timeoutMs: number): CdpClient {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('CDP timeoutMs must be a positive integer');
  }
  const pending = new Map<number, CdpPendingCall>();
  let nextId = 1;
  transport.onMessage((data) => {
    handleCdpMessage(data, pending);
  });
  transport.onClose(() => {
    for (const call of pending.values()) {
      call.clear();
      call.reject(new BrowserError(
        BROWSER_ERRORS.CONNECT_FAILED,
        `CDP connection closed during ${call.method}`,
      ));
    }
    pending.clear();
  });
  return {
    send(method, params, sessionId) {
      if (!transport.isOpen()) {
        return Promise.reject(new BrowserError(
          BROWSER_ERRORS.CONNECT_FAILED,
          `CDP transport is not open for ${method}`,
        ));
      }
      const id = nextId;
      nextId += 1;
      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) payload.params = params;
      if (sessionId !== undefined) payload.sessionId = sessionId;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new BrowserError(BROWSER_ERRORS.TIMEOUT, `CDP ${method} timed out after ${timeoutMs} ms`));
        }, timeoutMs);
        pending.set(id, {
          method,
          clear: () => clearTimeout(timer),
          resolve,
          reject,
        });
        transport.send(JSON.stringify(payload));
      });
    },
    close() {
      transport.close();
    },
  };
}

function connectCdp(endpoint: string, timeoutMs: number): Promise<CdpClient> {
  return new Promise<CdpClient>((resolve, reject) => {
    const socket = new WebSocket(endpoint);
    const transport: CdpTransport = {
      isOpen: () => socket.readyState === WebSocket.OPEN,
      send: (data) => socket.send(data),
      close: () => socket.close(),
      onMessage: (handler) => {
        socket.addEventListener('message', (event) => handler(String(event.data)));
      },
      onClose: (handler) => {
        socket.addEventListener('close', () => handler());
      },
    };
    const timer = setTimeout(() => {
      reject(new BrowserError(BROWSER_ERRORS.CONNECT_FAILED, `timed out connecting to ${endpoint}`));
      socket.close();
    }, timeoutMs);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(createCdpClient(transport, timeoutMs));
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new BrowserError(BROWSER_ERRORS.CONNECT_FAILED, `failed to connect to ${endpoint}`));
    });
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      reject(new BrowserError(BROWSER_ERRORS.CONNECT_FAILED, `connection to ${endpoint} closed before open`));
    });
  });
}

// ── Accessibility-tree observation ───────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function axHolderText(holder: unknown): string {
  if (!isRecord(holder)) return '';
  const value = holder.value;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return '';
}

function axRole(raw: Record<string, unknown>): string {
  return axHolderText(raw.role);
}

function axValue(raw: Record<string, unknown>): string | null {
  const holder = raw.value;
  if (!isRecord(holder)) return null;
  const value = holder.value;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

function axDisabled(raw: Record<string, unknown>): boolean {
  const properties = raw.properties;
  if (!Array.isArray(properties)) return false;
  for (const entry of properties) {
    if (!isRecord(entry) || entry.name !== 'disabled') continue;
    const inner = entry.value;
    return isRecord(inner) && inner.value === true;
  }
  return false;
}

function axChildIds(raw: Record<string, unknown>): string[] {
  const childIds = raw.childIds;
  if (!Array.isArray(childIds)) return [];
  return childIds.filter((id): id is string => typeof id === 'string');
}

function axBackendId(raw: Record<string, unknown>): number | null {
  const id = raw.backendDOMNodeId;
  return typeof id === 'number' && Number.isInteger(id) ? id : null;
}

const SKIPPED_ROLES = new Set(['', 'none', 'generic', 'presentation', 'RootWebArea']);

export interface ObservationNodes {
  readonly nodes: readonly BrowserNode[];
  readonly refs: ReadonlyMap<string, number>;
  readonly truncated: boolean;
}

/**
 * Convert a CDP accessibility tree into bounded, document-ordered nodes with
 * `e1..eN` references. Nodes without a DOM backend or a meaningful role are
 * skipped (their children are still visited).
 */
export function buildObservationNodes(rawNodes: unknown, maxNodes: number): ObservationNodes {
  if (!Array.isArray(rawNodes)) throw new TypeError('CDP accessibility nodes must be an array');
  if (!Number.isInteger(maxNodes) || maxNodes < 1) throw new TypeError('maxNodes must be a positive integer');
  const nodesById = new Map<string, Record<string, unknown>>();
  for (const raw of rawNodes) {
    if (!isRecord(raw) || typeof raw.nodeId !== 'string') continue;
    nodesById.set(raw.nodeId, raw);
  }
  const root = rawNodes.find((raw) => isRecord(raw) && axRole(raw) === 'RootWebArea');
  if (root === undefined) {
    return Object.freeze({ nodes: Object.freeze([]), refs: new Map(), truncated: false });
  }
  const nodes: BrowserNode[] = [];
  const refs = new Map<string, number>();
  let truncated = false;
  const stack: Array<{ raw: Record<string, unknown>; depth: number }> = [{ raw: root, depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop() as { raw: Record<string, unknown>; depth: number };
    const children = axChildIds(item.raw);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = nodesById.get(children[index] as string);
      if (child !== undefined) stack.push({ raw: child, depth: item.depth + 1 });
    }
    if (item.raw.ignored === true) continue;
    const role = axRole(item.raw);
    if (SKIPPED_ROLES.has(role)) continue;
    const backendId = axBackendId(item.raw);
    if (backendId === null) continue;
    const name = axHolderText(item.raw.name);
    const value = axValue(item.raw);
    if (role === 'StaticText' && name === '' && value === null) continue;
    if (nodes.length >= maxNodes) {
      truncated = true;
      break;
    }
    const ref = `e${nodes.length + 1}`;
    refs.set(ref, backendId);
    const node: { ref: string; depth: number; role: string; name: string; value?: string; disabled?: boolean } = {
      ref,
      depth: item.depth,
      role,
      name,
    };
    if (value !== null) node.value = value;
    if (axDisabled(item.raw)) node.disabled = true;
    nodes.push(Object.freeze(node));
  }
  return Object.freeze({ nodes: Object.freeze(nodes), refs, truncated });
}

// ── Page session ─────────────────────────────────────────────────────────

export interface CdpPageSessionOptions {
  readonly client: CdpClient;
  readonly targetId: string;
  readonly sessionId: string;
  readonly viewport?: BrowserViewport | undefined;
  readonly maxNodes?: number;
  readonly maxTextChars?: number;
  readonly loadTimeoutMs?: number;
  readonly settleMs?: number;
  readonly loadPollMs?: number;
}

const KEY_DEFINITIONS: Readonly<Record<BrowserKey, { readonly code: string; readonly keyCode: number; readonly text?: string }>> = Object.freeze({
  Enter: Object.freeze({ code: 'Enter', keyCode: 13, text: '\r' }),
  Tab: Object.freeze({ code: 'Tab', keyCode: 9 }),
  Escape: Object.freeze({ code: 'Escape', keyCode: 27 }),
  Backspace: Object.freeze({ code: 'Backspace', keyCode: 8 }),
  ArrowDown: Object.freeze({ code: 'ArrowDown', keyCode: 40 }),
  ArrowUp: Object.freeze({ code: 'ArrowUp', keyCode: 38 }),
  ArrowLeft: Object.freeze({ code: 'ArrowLeft', keyCode: 37 }),
  ArrowRight: Object.freeze({ code: 'ArrowRight', keyCode: 39 }),
});

const PAGE_INFO_EXPRESSION = 'JSON.stringify({ url: window.location.href, title: document.title, '
  + 'text: document.body === null ? \'\' : document.body.innerText })';

/** Read width and height from a PNG IHDR header; null when the bytes are not a PNG. */
function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1) return null;
  return { width, height };
}

function sleepFor(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createCdpPageSession(options: CdpPageSessionOptions): BrowserSession {
  const viewport = options.viewport ?? DEFAULT_VIEWPORT;
  const maxNodes = options.maxNodes ?? BROWSER_LIMITS.maxNodes;
  const maxTextChars = options.maxTextChars ?? BROWSER_LIMITS.maxTextChars;
  const loadTimeoutMs = options.loadTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const settleMs = options.settleMs ?? SETTLE_MS;
  const loadPollMs = options.loadPollMs ?? LOAD_POLL_MS;
  interface CdpTab {
    readonly targetId: string;
    readonly sessionId: string;
    refs: Map<string, number>;
  }
  let closed = false;
  const tabs: CdpTab[] = [{
    targetId: options.targetId,
    sessionId: options.sessionId,
    refs: new Map<string, number>(),
  }];
  let current = 0;

  const ensureOpen = (): void => {
    if (closed) throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'browser page session is closed');
  };
  const currentTab = (): CdpTab => tabs[current] as CdpTab;
  const send = (method: string, params: CdpParams): Promise<Record<string, unknown>> =>
    options.client.send(method, params, currentTab().sessionId);

  const evaluate = async (expression: string): Promise<unknown> => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true });
    const details = response.exceptionDetails;
    if (details !== undefined && details !== null) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'page evaluation raised an exception');
    }
    const inner = response.result;
    if (inner === null || typeof inner !== 'object') return undefined;
    return (inner as { value?: unknown }).value;
  };

  const loaderCommitted = async (loaderId: string): Promise<boolean> => {
    const tree = await send('Page.getFrameTree', {});
    const frameTree = tree.frameTree;
    if (!isRecord(frameTree)) return false;
    const frame = frameTree.frame;
    if (!isRecord(frame)) return false;
    return frame.loaderId === loaderId;
  };

  // A navigation that starts from a fresh target can read `complete` from the
  // previous about:blank document before the new document commits, so a
  // non-empty loader id from Page.navigate gates readiness until that exact
  // loader owns the frame (redirects keep the same navigation loader).
  const waitForLoad = async (loaderId?: string): Promise<void> => {
    const deadline = Date.now() + loadTimeoutMs;
    let completeReads = 0;
    for (;;) {
      const committed = loaderId === undefined || await loaderCommitted(loaderId);
      const state = committed ? await evaluate('document.readyState') : null;
      if (state === 'complete') {
        completeReads += 1;
        if (completeReads >= 2) return;
      } else {
        completeReads = 0;
      }
      if (Date.now() >= deadline) {
        throw new BrowserError(BROWSER_ERRORS.TIMEOUT, `page did not finish loading within ${loadTimeoutMs} ms`);
      }
      await sleepFor(loadPollMs);
    }
  };

  const settle = async (): Promise<void> => {
    await sleepFor(settleMs);
    await waitForLoad();
  };

  const goto = async (url: string): Promise<void> => {
    const response = await send('Page.navigate', { url });
    if (typeof response.errorText === 'string' && response.errorText !== '') {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, `navigation to ${url} failed: ${response.errorText}`);
    }
    const loaderId = typeof response.loaderId === 'string' && response.loaderId !== ''
      ? response.loaderId : undefined;
    await waitForLoad(loaderId);
  };

  const readPageInfo = async (): Promise<{ url: string; title: string; text: string }> => {
    const raw = await evaluate(PAGE_INFO_EXPRESSION);
    if (typeof raw !== 'string') {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'page info is not a string');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'page info is not valid JSON');
    }
    if (!isRecord(parsed)) throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'page info must be an object');
    return {
      url: typeof parsed.url === 'string' && parsed.url !== '' ? parsed.url : 'about:blank',
      title: typeof parsed.title === 'string' ? parsed.title : '',
      text: typeof parsed.text === 'string' ? parsed.text : '',
    };
  };

  const clickRef = async (ref: string): Promise<void> => {
    const backendNodeId = currentTab().refs.get(ref);
    if (backendNodeId === undefined) {
      throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, `element ref ${ref} is not in the current page snapshot`);
    }
    let box: Record<string, unknown>;
    try {
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
      box = await send('DOM.getBoxModel', { backendNodeId });
    } catch (error) {
      if (error instanceof BrowserError && error.code === BROWSER_ERRORS.CDP_ERROR
        && error.details.code === CDP_STALE_NODE_CODE) {
        throw new BrowserError(
          BROWSER_ERRORS.ELEMENT_MISSING,
          `element ref ${ref} is no longer attached to the page`,
        );
      }
      throw error;
    }
    const model = box.model;
    const quad = isRecord(model) ? model.content : undefined;
    if (!Array.isArray(quad) || quad.length < 8) {
      throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, `element ref ${ref} has no layout box`);
    }
    const numbers = quad as number[];
    const x = ((numbers[0] as number) + (numbers[4] as number)) / 2;
    const y = ((numbers[1] as number) + (numbers[5] as number)) / 2;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
  };

  const pressKey = async (key: BrowserKey): Promise<void> => {
    const definition = KEY_DEFINITIONS[key];
    const base = {
      key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      nativeVirtualKeyCode: definition.keyCode,
    };
    const down: Record<string, unknown> = { type: 'keyDown', ...base };
    if (definition.text !== undefined) down.text = definition.text;
    await send('Input.dispatchKeyEvent', down);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  };

  const goBack = async (): Promise<void> => {
    const history = await send('Page.getNavigationHistory', {});
    const currentIndex = typeof history.currentIndex === 'number' ? history.currentIndex : 0;
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const previous = entries[currentIndex - 1];
    if (!isRecord(previous) || typeof previous.id !== 'number') return;
    await send('Page.navigateToHistoryEntry', { entryId: previous.id });
    await waitForLoad();
  };

  const configureTab = async (sessionId: string): Promise<void> => {
    await options.client.send('Emulation.setDeviceMetricsOverride', {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    await options.client.send('Page.enable', {}, sessionId);
    await options.client.send('Accessibility.enable', {}, sessionId);
  };

  const openTab = async (url: string): Promise<void> => {
    const created = await options.client.send('Target.createTarget', { url: 'about:blank' });
    const targetId = String(created.targetId);
    const attached = await options.client.send('Target.attachToTarget', { targetId, flatten: true });
    const sessionId = String(attached.sessionId);
    await configureTab(sessionId);
    tabs.push({ targetId, sessionId, refs: new Map<string, number>() });
    current = tabs.length - 1;
    await goto(url);
  };

  const switchTab = async (index: number): Promise<void> => {
    const tab = tabs[index];
    if (tab === undefined) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, `tab index ${index} does not exist; ${tabs.length} tabs are open`);
    }
    if (index !== current) {
      await options.client.send('Target.activateTarget', { targetId: tab.targetId });
      current = index;
    }
  };

  const closeTab = async (index: number): Promise<void> => {
    const tab = tabs[index];
    if (tab === undefined) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, `tab index ${index} does not exist; ${tabs.length} tabs are open`);
    }
    if (tabs.length === 1) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'cannot close the last remaining tab');
    }
    await options.client.send('Target.closeTarget', { targetId: tab.targetId });
    tabs.splice(index, 1);
    if (index < current) {
      current -= 1;
    } else if (index === current) {
      current = Math.min(index, tabs.length - 1);
      await options.client.send('Target.activateTarget', { targetId: currentTab().targetId });
    }
  };

  const captureImage = async (format: 'png' | 'jpeg'): Promise<{ data: string; bytes: Buffer }> => {
    const params: CdpParams = { format, fromSurface: true, captureBeyondViewport: false };
    if (format === 'jpeg') params.quality = SCREENSHOT_JPEG_QUALITY;
    const response = await send('Page.captureScreenshot', params);
    const data = response.data;
    if (typeof data !== 'string' || data === '' || !SCREENSHOT_BASE64_PATTERN.test(data)) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'CDP Page.captureScreenshot returned invalid image data');
    }
    return { data, bytes: Buffer.from(data, 'base64') };
  };

  // One bounded viewport capture: PNG first, JPEG at a fixed quality when the
  // PNG exceeds the byte cap; an image that still does not fit is refused.
  const screenshot = async (): Promise<BrowserScreenshot> => {
    ensureOpen();
    const png = await captureImage('png');
    const dimensions = pngDimensions(png.bytes);
    if (dimensions === null) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'CDP Page.captureScreenshot did not return a PNG image');
    }
    const maxBytes = BROWSER_LIMITS.maxScreenshotBytes;
    if (png.bytes.length <= maxBytes) {
      return Object.freeze({
        schema: BROWSER_SCREENSHOT_SCHEMA,
        mime: 'image/png',
        width: dimensions.width,
        height: dimensions.height,
        bytes: png.bytes.length,
        data: png.data,
      });
    }
    const jpeg = await captureImage('jpeg');
    if (jpeg.bytes[0] !== 0xff || jpeg.bytes[1] !== 0xd8) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, 'CDP Page.captureScreenshot did not return a JPEG image');
    }
    if (jpeg.bytes.length > maxBytes) {
      throw new BrowserError(BROWSER_ERRORS.CDP_ERROR, `screenshot exceeds ${maxBytes} bytes even as JPEG`);
    }
    return Object.freeze({
      schema: BROWSER_SCREENSHOT_SCHEMA,
      mime: 'image/jpeg',
      width: dimensions.width,
      height: dimensions.height,
      bytes: jpeg.bytes.length,
      data: jpeg.data,
    });
  };

  const observe = async (): Promise<BrowserObservation> => {
    ensureOpen();
    const info = await readPageInfo();
    const tree = await send('Accessibility.getFullAXTree', {});
    const built = buildObservationNodes(tree.nodes, maxNodes);
    currentTab().refs = new Map(built.refs);
    const title = clipBrowserText(info.title, BROWSER_LIMITS.maxNameChars);
    const text = clipBrowserText(info.text, maxTextChars);
    return Object.freeze({
      schema: BROWSER_SNAPSHOT_SCHEMA,
      url: info.url,
      title: title.text,
      nodes: built.nodes,
      text: text.text,
      truncated: built.truncated || title.truncated || text.truncated,
    });
  };

  return {
    async observe(): Promise<BrowserObservation> {
      return observe();
    },

    async screenshot(): Promise<BrowserScreenshot> {
      return screenshot();
    },

    async act(action: BrowserAction): Promise<BrowserObservation> {
      ensureOpen();
      if (action.kind === 'navigate') {
        await goto(action.url);
        return observe();
      }
      if (action.kind === 'tab') {
        if (action.op === 'open') {
          await openTab(action.url);
          await settle();
        } else if (action.op === 'switch') {
          await switchTab(action.index);
          await settle();
        } else {
          await closeTab(action.index);
          await settle();
        }
        return observe();
      }
      if (action.kind === 'click') {
        await clickRef(action.ref);
        await settle();
        return observe();
      }
      if (action.kind === 'type') {
        await clickRef(action.ref);
        await send('Input.insertText', { text: action.text ?? '' });
        await settle();
        return observe();
      }
      if (action.kind === 'press') {
        await pressKey(action.key);
        await settle();
        return observe();
      }
      if (action.kind === 'scroll') {
        const amount = action.amount ?? DEFAULT_SCROLL_PX;
        const deltaY = action.direction === 'down' ? amount : -amount;
        await send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: Math.floor(viewport.width / 2),
          y: Math.floor(viewport.height / 2),
          deltaX: 0,
          deltaY,
        });
        await settle();
        return observe();
      }
      await goBack();
      return observe();
    },

    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      for (const tab of tabs) {
        await options.client.send('Target.closeTarget', { targetId: tab.targetId });
      }
    },
  };
}

// ── Provider ─────────────────────────────────────────────────────────────

export interface CdpBrowserProviderOptions {
  readonly endpoint: string;
  readonly timeoutMs?: number;
}

export interface CdpBrowserProvider extends BrowserProvider {
  readonly contract: typeof BROWSER_PROVIDER_CONTRACT;
  dispose(): Promise<void>;
}

export function createCdpBrowserProvider(options: CdpBrowserProviderOptions): CdpBrowserProvider {
  if (typeof options.endpoint !== 'string' || options.endpoint === '') {
    throw new TypeError('CDP endpoint must be a non-empty string');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('CDP timeoutMs must be a positive integer');
  }
  let client: CdpClient | null = null;
  let disposed = false;

  const ensureClient = async (): Promise<CdpClient> => {
    if (disposed) throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'CDP browser provider is disposed');
    if (client !== null) return client;
    const connected = await connectCdp(options.endpoint, timeoutMs);
    client = connected;
    return connected;
  };

  return {
    contract: BROWSER_PROVIDER_CONTRACT,
    async open(openOptions: BrowserOpenOptions = {}): Promise<BrowserSession> {
      const cdp = await ensureClient();
      const viewport = openOptions.viewport ?? DEFAULT_VIEWPORT;
      const maxNodes = openOptions.maxNodes ?? BROWSER_LIMITS.maxNodes;
      const maxTextChars = openOptions.maxTextChars ?? BROWSER_LIMITS.maxTextChars;
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      const targetId = String(created.targetId);
      const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
      const sessionId = String(attached.sessionId);
      const session = createCdpPageSession({
        client: cdp,
        targetId,
        sessionId,
        viewport,
        maxNodes,
        maxTextChars,
        loadTimeoutMs: timeoutMs,
      });
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      }, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      await cdp.send('Accessibility.enable', {}, sessionId);
      return session;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (client !== null) {
        client.close();
        client = null;
      }
    },
  };
}

export { DEFAULT_VIEWPORT as CDP_DEFAULT_VIEWPORT };
