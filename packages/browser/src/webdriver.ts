// W3C WebDriver browser provider.
//
// A hardened Chrome profile (or an enterprise policy with remote debugging
// disabled) cannot be driven over CDP, and Firefox, Safari and Edge never speak
// CDP at all. This provider speaks the W3C WebDriver HTTP protocol to a
// driver endpoint (chromedriver, geckodriver, safaridriver, msedgedriver) and
// maps the same closed action vocabulary onto it.
//
// Because WebDriver has no accessibility-tree command, an observation comes
// from a DOM walk executed in the page: elements with an implicit or explicit
// ARIA role are emitted in document order with fresh `e1..eN` references whose
// backing nodes live in a page-side table for the session. Every action either
// uses a real WebDriver element command (click, send keys, window management)
// or a scripted scroll; element interactions still re-check attachment and
// interactability first so the runtime can heal a stale reference.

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

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_VIEWPORT: BrowserViewport = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_BROWSER = 'chrome';
const DEFAULT_SCROLL_PX = 600;
const SETTLE_MS = 40;
const ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf';
const SCREENSHOT_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const KEY_VALUES: Readonly<Record<BrowserKey, string>> = Object.freeze({
  Enter: '\uE007',
  Tab: '\uE004',
  Escape: '\uE00C',
  Backspace: '\uE003',
  ArrowDown: '\uE015',
  ArrowUp: '\uE013',
  ArrowLeft: '\uE012',
  ArrowRight: '\uE014',
});

// Page-side DOM walk. Kept as one self-contained script so the provider needs
// no injected page bundle; it stores its element table on `window` for later
// reference resolution and returns a plain serialisable snapshot body.
export const WEBDRIVER_SNAPSHOT_SCRIPT = `var maxNodes = arguments[0] || 200;
var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, META: 1, LINK: 1 };
var ROLES = { A: 'link', BUTTON: 'button', TEXTAREA: 'textbox', SELECT: 'combobox', IMG: 'img',
  H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading', H6: 'heading',
  NAV: 'navigation', MAIN: 'main', FORM: 'form', UL: 'list', OL: 'list', LI: 'listitem',
  TABLE: 'table', TR: 'row', TD: 'cell', TH: 'columnheader', DIALOG: 'dialog', IFRAME: 'iframe' };
var INPUT_ROLES = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button',
  reset: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox', email: 'textbox',
  tel: 'textbox', url: 'textbox', password: 'textbox', text: 'textbox' };
function collapse(value) {
  return String(value == null ? '' : value).replace(/\\s+/g, ' ').replace(/^ +| +$/g, '');
}
function roleOf(el, tag) {
  var explicit = el.getAttribute('role');
  if (explicit) {
    var first = collapse(explicit).split(' ')[0];
    if (first) return first;
  }
  if (tag === 'INPUT') {
    var type = (el.getAttribute('type') || 'text').toLowerCase();
    return INPUT_ROLES[type] || 'textbox';
  }
  return ROLES[tag] || 'generic';
}
function hidden(el) {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
  return style !== null && (style.display === 'none' || style.visibility === 'hidden');
}
function labelFor(el) {
  if (!el.id) return '';
  var labels = document.getElementsByTagName('label');
  for (var i = 0; i < labels.length; i++) {
    if (labels[i].htmlFor === el.id) return collapse(labels[i].textContent);
  }
  return '';
}
function nameOf(el, tag) {
  var labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    var parts = [];
    var ids = labelledBy.split(/\\s+/);
    for (var i = 0; i < ids.length; i++) {
      var target = document.getElementById(ids[i]);
      if (target) parts.push(collapse(target.textContent));
    }
    var joined = collapse(parts.join(' '));
    if (joined) return joined;
  }
  var aria = el.getAttribute('aria-label');
  if (aria) return collapse(aria);
  if (tag === 'IMG') {
    var alt = el.getAttribute('alt');
    if (alt) return collapse(alt);
  }
  if (el.labels && el.labels.length > 0) return collapse(el.labels[0].textContent);
  var label = labelFor(el);
  if (label) return label;
  var placeholder = el.getAttribute('placeholder');
  if (placeholder) return collapse(placeholder);
  var title = el.getAttribute('title');
  if (title) return collapse(title);
  if (tag === 'INPUT' && (el.type === 'submit' || el.type === 'button' || el.type === 'reset')) {
    return collapse(el.value);
  }
  return collapse(el.innerText !== undefined ? el.innerText : el.textContent);
}
function valueOf(el, tag) {
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return String(el.value == null ? '' : el.value);
  }
  return '';
}
function disabled(el) {
  return el.disabled === true || el.getAttribute('aria-disabled') === 'true';
}
var refs = [];
window.__operonRefs = refs;
var nodes = [];
var truncated = false;
function walk(el, depth) {
  if (truncated || !el || !el.tagName) return;
  var tag = el.tagName.toUpperCase();
  if (SKIP[tag] === 1 || hidden(el)) return;
  var role = roleOf(el, tag);
  var nextDepth = depth;
  if (role !== 'generic' && role !== 'none' && role !== 'presentation') {
    if (nodes.length >= maxNodes) { truncated = true; return; }
    refs.push(el);
    var node = { ref: 'e' + refs.length, depth: depth, role: role, name: nameOf(el, tag) };
    var value = valueOf(el, tag);
    if (value !== '') node.value = value;
    if (disabled(el)) node.disabled = true;
    nodes.push(node);
    nextDepth = depth + 1;
  }
  var children = el.children || [];
  for (var i = 0; i < children.length; i++) walk(children[i], nextDepth);
}
if (document.body) walk(document.body, 0);
return {
  url: String(window.location.href || 'about:blank'),
  title: document.title ? String(document.title) : '',
  nodes: nodes,
  text: document.body && document.body.innerText !== undefined ? String(document.body.innerText) : '',
  truncated: truncated
};`;

// Reference probe: telling a missing or detached node apart from one that is
// present but not clickable lets the runtime heal the first and refuse the
// second.
const PROBE_SCRIPT = `var el = (window.__operonRefs || [])[arguments[0]];
if (!el) return 'missing';
if (el.isConnected === false) return 'stale';
if (el.disabled === true || el.getAttribute('aria-disabled') === 'true') return 'not-interactable';
var style = window.getComputedStyle ? window.getComputedStyle(el) : null;
if (style && (style.display === 'none' || style.visibility === 'hidden')) return 'not-interactable';
if (typeof el.click !== 'function') return 'not-interactable';
if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
return 'ok';`;

const ELEMENT_SCRIPT = 'return (window.__operonRefs || [])[arguments[0]];';
const SCROLL_SCRIPT = 'window.scrollBy(0, arguments[0]); return true;';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sleepFor(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Read width and height from a PNG IHDR header; null when the bytes are not a PNG. */
function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) return null;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1) return null;
  return { width, height };
}

function driverError(value: unknown, status: number, method: string, path: string): BrowserError {
  const body = isRecord(value) ? value : {};
  const error = typeof body.error === 'string' && body.error !== '' ? body.error : 'unknown error';
  const message = typeof body.message === 'string' && body.message !== ''
    ? body.message
    : `WebDriver ${method} ${path} responded ${status}`;
  const details = Object.freeze({ webdriverError: error, status });
  if (error === 'no such element' || error === 'stale element reference') {
    return new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, message, details);
  }
  if (error === 'element not interactable' || error === 'element click intercepted') {
    return new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, message, details);
  }
  if (error === 'no such window' || error === 'no such session' || error === 'invalid session id') {
    return new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, message, details);
  }
  return new BrowserError(BROWSER_ERRORS.WEBDRIVER_ERROR, message, details);
}

async function driverCall(
  endpoint: string,
  method: string,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let text: string;
  try {
    const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
    response = await fetch(`${endpoint}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    text = await response.text();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new BrowserError(BROWSER_ERRORS.TIMEOUT, `WebDriver ${method} ${path} timed out after ${timeoutMs} ms`);
    }
    throw new BrowserError(BROWSER_ERRORS.CONNECT_FAILED, `WebDriver ${method} ${path} failed: ${String(error)}`);
  } finally {
    clearTimeout(timer);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new BrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      `WebDriver ${method} ${path} returned invalid JSON`,
    );
  }
  if (!isRecord(payload) || !('value' in payload)) {
    throw new BrowserError(
      BROWSER_ERRORS.PROVIDER_FAILED,
      `WebDriver ${method} ${path} returned an unexpected envelope`,
    );
  }
  if (!response.ok) throw driverError(payload.value, response.status, method, path);
  return payload.value;
}

function snapshotNode(raw: unknown): BrowserNode {
  if (!isRecord(raw)) {
    throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver snapshot node is not an object');
  }
  const { ref, depth, role, name } = raw;
  const valid = typeof ref === 'string' && ref !== ''
    && typeof depth === 'number' && Number.isInteger(depth) && depth >= 0
    && typeof role === 'string' && role !== ''
    && typeof name === 'string';
  if (!valid) {
    throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver snapshot node is malformed');
  }
  const node: { ref: string; depth: number; role: string; name: string; value?: string; disabled?: boolean } = {
    ref: ref as string,
    depth: depth as number,
    role: role as string,
    name: name as string,
  };
  const { value, disabled } = raw;
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') {
      throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver snapshot node value is not a string');
    }
    node.value = value;
  }
  if (disabled !== undefined && disabled !== null) {
    if (typeof disabled !== 'boolean') {
      throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver snapshot node disabled is not a boolean');
    }
    if (disabled) node.disabled = true;
  }
  return Object.freeze(node);
}

export interface WebDriverBrowserProviderOptions {
  /** Base URL of a running W3C WebDriver endpoint, for example `http://127.0.0.1:9515`. */
  readonly endpoint: string;
  /** W3C `browserName`; defaults to `chrome`. */
  readonly browserName?: string;
  /** Extra `alwaysMatch` capabilities such as `firefoxOptions` or `safari:automaticInspection`. */
  readonly capabilities?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
}

export interface WebDriverBrowserProvider extends Omit<BrowserProvider, 'open'> {
  readonly contract: typeof BROWSER_PROVIDER_CONTRACT;
  open(options?: BrowserOpenOptions): Promise<BrowserSession>;
  dispose(): Promise<void>;
}

/**
 * Create a browser provider backed by a W3C WebDriver endpoint. The driver
 * binary itself (chromedriver, geckodriver, safaridriver, msedgedriver) is a
 * host concern; a browser launched this way does not need CDP or a debugging
 * port, and any browser with a W3C driver is supported.
 */
// Strip trailing slashes without a backtracking regex: the endpoint is
// caller-controlled input, and `/\/+$/` is polynomial on long slash runs.
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
  return value.slice(0, end);
}

export function createWebDriverBrowserProvider(
  options: WebDriverBrowserProviderOptions,
): WebDriverBrowserProvider {
  if (!isRecord(options)) throw new TypeError('WebDriver provider options must be an object');
  const endpoint = typeof options.endpoint === 'string' ? trimTrailingSlashes(options.endpoint) : '';
  if (endpoint === '') throw new TypeError('WebDriver endpoint must be a non-empty string');
  const browserName = options.browserName ?? DEFAULT_BROWSER;
  if (typeof browserName !== 'string' || browserName === '') {
    throw new TypeError('WebDriver browserName must be a non-empty string');
  }
  const capabilities = options.capabilities ?? {};
  if (!isRecord(capabilities)) throw new TypeError('WebDriver capabilities must be a plain object');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new TypeError('WebDriver timeoutMs must be a positive integer');
  }
  const call = (method: string, path: string, body?: unknown): Promise<unknown> =>
    driverCall(endpoint, method, path, body, timeoutMs);
  let active: { close(): Promise<void> } | null = null;
  let disposed = false;

  return {
    contract: BROWSER_PROVIDER_CONTRACT,
    async open(openOptions: BrowserOpenOptions = {}): Promise<BrowserSession> {
      if (disposed) {
        throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'WebDriver browser provider is disposed');
      }
      const viewport = openOptions.viewport ?? DEFAULT_VIEWPORT;
      const maxNodes = openOptions.maxNodes ?? BROWSER_LIMITS.maxNodes;
      const maxTextChars = openOptions.maxTextChars ?? BROWSER_LIMITS.maxTextChars;
      const created = await call('POST', '/session', {
        capabilities: { alwaysMatch: { browserName, ...capabilities } },
      });
      if (!isRecord(created) || typeof created.sessionId !== 'string' || created.sessionId === ''
        || !isRecord(created.capabilities)) {
        throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver session response is malformed');
      }
      const sessionId = created.sessionId;
      const base = `/session/${encodeURIComponent(sessionId)}`;
      const post = (path: string, body: unknown): Promise<unknown> => call('POST', base + path, body);
      const del = (path: string): Promise<unknown> => call('DELETE', base + path);

      let closed = false;
      const ensureOpen = (): void => {
        if (closed) throw new BrowserError(BROWSER_ERRORS.SESSION_CLOSED, 'WebDriver page session is closed');
      };
      const currentHandle = async (): Promise<string> => {
        const handle = await call('GET', `${base}/window`, undefined);
        if (typeof handle !== 'string' || handle === '') {
          throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver current window handle is malformed');
        }
        return handle;
      };
      const execute = (script: string, args: readonly unknown[]): Promise<unknown> =>
        post('/execute/sync', { script, args });
      const settle = async (): Promise<void> => {
        await sleepFor(SETTLE_MS);
      };

      let handles: string[];
      try {
        handles = [await currentHandle()];
        await post('/window/rect', { width: viewport.width, height: viewport.height });
        // A driver-created session starts on a browser-specific blank page
        // (`data:,` for Chrome). Pin it to about:blank so every provider
        // starts from the same observable state as the CDP provider.
        await post('/url', { url: 'about:blank' });
      } catch (error) {
        await del('').catch(() => undefined);
        throw error;
      }
      let current = 0;
      const tabHandle = (index: number): string => {
        const handle = handles[index];
        if (handle === undefined) {
          throw new BrowserError(
            BROWSER_ERRORS.PROVIDER_FAILED,
            `tab index ${index} does not exist; ${handles.length} tabs are open`,
          );
        }
        return handle;
      };

      const observe = async (): Promise<BrowserObservation> => {
        ensureOpen();
        const raw = await execute(WEBDRIVER_SNAPSHOT_SCRIPT, [maxNodes]);
        if (!isRecord(raw) || !Array.isArray(raw.nodes) || typeof raw.url !== 'string'
          || typeof raw.title !== 'string' || typeof raw.text !== 'string'
          || typeof raw.truncated !== 'boolean') {
          throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver snapshot is malformed');
        }
        const nodes = Object.freeze(raw.nodes.map(snapshotNode));
        const title = clipBrowserText(raw.title, BROWSER_LIMITS.maxNameChars);
        const text = clipBrowserText(raw.text, maxTextChars);
        return Object.freeze({
          schema: BROWSER_SNAPSHOT_SCHEMA,
          url: raw.url === '' ? 'about:blank' : raw.url,
          title: title.text,
          nodes,
          text: text.text,
          truncated: raw.truncated || title.truncated || text.truncated,
        });
      };

      const resolveElementId = async (ref: string): Promise<string> => {
        const match = /^e(\d+)$/.exec(ref);
        const index = match === null ? -1 : Number(match[1]) - 1;
        const probe = await execute(PROBE_SCRIPT, [index]);
        if (probe === 'missing' || probe === 'stale') {
          throw new BrowserError(
            BROWSER_ERRORS.ELEMENT_MISSING,
            `element ref ${ref} is not in the current page snapshot`,
          );
        }
        if (probe === 'not-interactable') {
          throw new BrowserError(BROWSER_ERRORS.NOT_INTERACTABLE, `element ref ${ref} is not interactable`);
        }
        if (probe !== 'ok') {
          throw new BrowserError(
            BROWSER_ERRORS.PROVIDER_FAILED,
            `unexpected WebDriver element probe result ${JSON.stringify(probe)}`,
          );
        }
        const element = await execute(ELEMENT_SCRIPT, [index]);
        if (!isRecord(element) || typeof element[ELEMENT_KEY] !== 'string' || element[ELEMENT_KEY] === '') {
          throw new BrowserError(BROWSER_ERRORS.ELEMENT_MISSING, `element ref ${ref} is no longer attached`);
        }
        return element[ELEMENT_KEY];
      };

      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        active = null;
        await del('');
      };

      const session: BrowserSession = {
        async observe(): Promise<BrowserObservation> {
          return observe();
        },

        async screenshot(): Promise<BrowserScreenshot> {
          ensureOpen();
          const value = await call('GET', `${base}/screenshot`, undefined);
          if (typeof value !== 'string' || value === '' || !SCREENSHOT_BASE64_PATTERN.test(value)) {
            throw new BrowserError(
              BROWSER_ERRORS.PROVIDER_FAILED,
              'WebDriver screenshot command returned invalid image data',
            );
          }
          const bytes = Buffer.from(value, 'base64');
          const dimensions = pngDimensions(bytes);
          if (dimensions === null) {
            throw new BrowserError(
              BROWSER_ERRORS.PROVIDER_FAILED,
              'WebDriver screenshot command did not return a PNG image',
            );
          }
          if (bytes.length > BROWSER_LIMITS.maxScreenshotBytes) {
            throw new BrowserError(
              BROWSER_ERRORS.PROVIDER_FAILED,
              `screenshot exceeds ${BROWSER_LIMITS.maxScreenshotBytes} bytes`,
            );
          }
          return Object.freeze({
            schema: BROWSER_SCREENSHOT_SCHEMA,
            mime: 'image/png',
            width: dimensions.width,
            height: dimensions.height,
            bytes: bytes.length,
            data: value,
          });
        },

        async act(action: BrowserAction): Promise<BrowserObservation> {
          ensureOpen();
          if (action.kind === 'navigate') {
            await post('/url', { url: action.url });
            await settle();
            return observe();
          }
          if (action.kind === 'back') {
            await post('/back', {});
            await settle();
            return observe();
          }
          if (action.kind === 'scroll') {
            const amount = action.amount ?? DEFAULT_SCROLL_PX;
            await execute(SCROLL_SCRIPT, [action.direction === 'down' ? amount : -amount]);
            await settle();
            return observe();
          }
          if (action.kind === 'press') {
            const value = KEY_VALUES[action.key];
            await post('/actions', {
              actions: [{
                type: 'key',
                id: 'keyboard',
                actions: [{ type: 'keyDown', value }, { type: 'keyUp', value }],
              }],
            });
            await settle();
            return observe();
          }
          if (action.kind === 'click') {
            const elementId = await resolveElementId(action.ref);
            await post(`/element/${encodeURIComponent(elementId)}/click`, {});
            await settle();
            return observe();
          }
          if (action.kind === 'type') {
            const elementId = await resolveElementId(action.ref);
            const text = action.text ?? '';
            await post(`/element/${encodeURIComponent(elementId)}/value`, { text, value: Array.from(text) });
            await settle();
            return observe();
          }
          if (action.kind === 'tab') {
            if (action.op === 'open') {
              const created = await post('/window/new', { type: 'tab' });
              if (!isRecord(created) || typeof created.handle !== 'string' || created.handle === '') {
                throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'WebDriver new window response is malformed');
              }
              handles.push(created.handle);
              await post('/window', { handle: created.handle });
              await post('/url', { url: action.url });
              current = handles.length - 1;
            } else if (action.op === 'switch') {
              const handle = tabHandle(action.index);
              await post('/window', { handle });
              current = action.index;
            } else {
              const handle = tabHandle(action.index);
              if (handles.length === 1) {
                throw new BrowserError(BROWSER_ERRORS.PROVIDER_FAILED, 'cannot close the last remaining tab');
              }
              if (action.index !== current) await post('/window', { handle });
              await del('/window');
              handles.splice(action.index, 1);
              if (action.index < current) current -= 1;
              else if (action.index === current) current = Math.min(action.index, handles.length - 1);
              await post('/window', { handle: handles[current] as string });
            }
            await settle();
            return observe();
          }
          throw new BrowserError(BROWSER_ERRORS.ACTION_INVALID, `unsupported WebDriver action ${action.kind}`);
        },

        close,
      };
      active = { close };
      return session;
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const current = active;
      active = null;
      if (current !== null) await current.close();
    },
  };
}
