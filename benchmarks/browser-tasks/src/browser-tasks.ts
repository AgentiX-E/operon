// Browser-task benchmark side: a deterministic self-hosted site, the closed
// task set and a strict judge.
//
// Nothing here is exported from a product package. The site is an ordinary
// `node:http` handler over loopback so the benchmark runs without external
// network access or third-party state; every task is judged by exact page
// state (URL and rendered text), never by model self-report.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserObservation } from '@agentix-e/operon-specs';

export const BROWSER_TASK_SCHEMA = 'operon.benchmark.browser-tasks/v5';
export const BROWSER_TASK_SITE_PASSWORD = 'task-site-passphrase';
export const BROWSER_TASK_MAX_STEPS = 16;
export const BROWSER_TASK_HOME_PATH = '/';
/** Four-digit code drawn only onto the canvas panel of `/canvas`. */
export const BROWSER_TASK_CANVAS_CODE = '5173';

const CATALOG = ['Desk Lamp', 'Travel Mug', 'Notebook'] as const;
const REPORTS = Object.freeze([
  Object.freeze({ slug: 'alpha', name: 'Alpha', confidence: 11 }),
  Object.freeze({ slug: 'beta', name: 'Beta', confidence: 22 }),
  Object.freeze({ slug: 'gamma', name: 'Gamma', confidence: 33 }),
]);
const USER_NAME = 'ada';

export interface BrowserTaskCheck {
  readonly urlIncludes?: string;
  readonly includes?: readonly string[];
  readonly excludes?: readonly string[];
  readonly secretsTyped?: number;
}

export interface BrowserTask {
  readonly id: string;
  readonly instruction: string;
  readonly maxSteps: number;
  readonly check: BrowserTaskCheck;
}

export const BROWSER_TASKS: readonly BrowserTask[] = Object.freeze([
  Object.freeze({
    id: 'shop-catalog',
    instruction: 'Starting from the home page, open the shop and confirm the product catalog is shown.',
    maxSteps: 6,
    check: Object.freeze({ urlIncludes: '/shop', includes: Object.freeze(['Catalog', 'Desk Lamp', 'Travel Mug', 'Notebook']) }),
  }),
  Object.freeze({
    id: 'search-lamp',
    instruction: "Search the shop for 'lamp' and confirm the matching product is listed.",
    maxSteps: 8,
    check: Object.freeze({ urlIncludes: '/search', includes: Object.freeze(['Search results', 'Desk Lamp']) }),
  }),
  Object.freeze({
    id: 'cart-one',
    instruction: 'Add the Desk Lamp to the cart and open the cart page.',
    maxSteps: 8,
    check: Object.freeze({ urlIncludes: '/cart', includes: Object.freeze(['Cart (1)', 'Desk Lamp']) }),
  }),
  Object.freeze({
    id: 'sign-in',
    instruction: "Sign in as user ada using the password secret named 'password', then confirm the account page greets ada.",
    maxSteps: 10,
    check: Object.freeze({ urlIncludes: '/account', includes: Object.freeze(['Signed in as ada']), secretsTyped: 1 }),
  }),
  Object.freeze({
    id: 'scroll-terms',
    instruction: 'Go to the bottom of the home page, open the Terms link and confirm the terms page is shown.',
    maxSteps: 8,
    check: Object.freeze({ urlIncludes: '/terms', includes: Object.freeze(['Terms of Service']) }),
  }),
  Object.freeze({
    id: 'checkout-two',
    instruction: 'Add the Desk Lamp and the Travel Mug to the cart, then check out.',
    maxSteps: 14,
    check: Object.freeze({ urlIncludes: '/checkout', includes: Object.freeze(['Order confirmed: 2 items']) }),
  }),
  Object.freeze({
    id: 'heal-continue',
    instruction: 'Open Docs, follow the Continue session link, then press the Continue button and verify the healed confirmation page is shown.',
    maxSteps: 10,
    check: Object.freeze({ urlIncludes: '/healed', includes: Object.freeze(['Healed confirmation']) }),
  }),
  Object.freeze({
    id: 'back-catalog',
    instruction: 'Open the shop catalog, open the Docs page through the navigation, then go back and confirm the catalog is shown again.',
    maxSteps: 10,
    check: Object.freeze({ urlIncludes: '/shop', includes: Object.freeze(['Catalog', 'Travel Mug']) }),
  }),
  Object.freeze({
    id: 'canvas-code',
    instruction: 'Open Canvas from the navigation, read the four-digit code drawn on the canvas panel, enter it in the Code field and submit the form, then confirm the accepted page is shown.',
    maxSteps: 10,
    check: Object.freeze({ urlIncludes: '/canvas-accepted', includes: Object.freeze(['Canvas code accepted']) }),
  }),
  Object.freeze({
    id: 'tabs-reports',
    instruction: 'Open Reports, open the Beta report in a new tab, open the Gamma report in another new tab, switch back to the Beta tab and close it, then switch back to the Reports tab and confirm the reports index is shown.',
    maxSteps: 12,
    check: Object.freeze({
      urlIncludes: '/reports',
      includes: Object.freeze(['Reports index', 'Alpha report', 'Beta report']),
      excludes: Object.freeze(['Beta confidence 22', 'Gamma confidence 33']),
    }),
  }),
]);

export interface BrowserTaskJudgeInput {
  readonly observation: BrowserObservation | null;
  readonly secretsTyped: number;
}

export interface BrowserTaskJudgeResult {
  readonly passed: boolean;
  readonly failures: string[];
}

/** Judge one task against the final observation and runtime counters. */
export function judgeBrowserTask(
  task: BrowserTask,
  input: BrowserTaskJudgeInput,
): BrowserTaskJudgeResult {
  const failures: string[] = [];
  const { check } = task;
  if (input.observation === null) {
    failures.push('no observation was recorded');
  } else {
    if (check.urlIncludes !== undefined && !input.observation.url.includes(check.urlIncludes)) {
      failures.push(`url ${input.observation.url} does not include ${check.urlIncludes}`);
    }
    for (const needle of check.includes ?? []) {
      if (!input.observation.text.includes(needle)) failures.push(`page text does not include ${needle}`);
    }
    for (const forbidden of check.excludes ?? []) {
      if (input.observation.text.includes(forbidden)) failures.push(`page text must not include ${forbidden}`);
    }
  }
  if (check.secretsTyped !== undefined && input.secretsTyped < check.secretsTyped) {
    failures.push(`expected at least ${check.secretsTyped} typed secret, saw ${input.secretsTyped}`);
  }
  return { passed: failures.length === 0, failures };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function page(title: string, body: string): string {
  return '<!doctype html><html><head><meta charset="utf-8">'
    + `<title>${escapeHtml(title)}</title></head><body>${body}</body></html>`;
}

const NAV = '<nav><a href="/shop">Shop</a> <a href="/reports">Reports</a> <a href="/canvas">Canvas</a> <a href="/docs">Docs</a> <a href="/account">Account</a></nav>';

function parseCookies(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name !== '') cookies.set(name, value);
  }
  return cookies;
}

function cartItems(cookies: Map<string, string>): string[] {
  const raw = cookies.get('cart');
  if (raw === undefined || raw === '') return [];
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(raw));
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) return [];
    return parsed as string[];
  } catch {
    return [];
  }
}

function cartCookie(items: readonly string[]): string {
  return `cart=${encodeURIComponent(JSON.stringify(items))}; Path=/`;
}

function renderCart(items: readonly string[]): string {
  const list = items.length === 0
    ? '<p>Your cart is empty.</p>'
    : `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
  return page('Cart', `<h1>Cart (${items.length})</h1>${list}<a href="/checkout">Checkout</a> ${NAV}`);
}

function renderAccount(signedIn: boolean, error: string | null): string {
  if (signedIn) {
    return page('Account', `<h1>Account</h1><p>Signed in as ${USER_NAME}</p>${NAV}`);
  }
  const banner = error === null ? '' : `<p>${escapeHtml(error)}</p>`;
  return page('Account', `<h1>Sign in</h1>${banner}`
    + '<form action="/login" method="post">'
    + '<label>Username <input name="user" aria-label="Username"></label>'
    + '<label>Password <input name="password" type="password" aria-label="Password"></label>'
    + '<button type="submit">Sign in</button></form>'
    + NAV);
}

function renderHome(): string {
  return page('Home',
    '<h1>Home</h1>'
    + `<nav><a href="/shop">Shop</a> <a href="/reports">Reports</a> <a href="/canvas">Canvas</a> <a href="/docs">Docs</a> <a href="/account">Account</a></nav>`
    + '<p>Welcome to the Operon task shop.</p>'
    + '<div style="height:2400px" aria-hidden="true"></div>'
    + '<footer><a href="/terms">Terms</a></footer>');
}

function renderReportsIndex(): string {
  const links = REPORTS.map((report) => `<li><a href="/reports/${report.slug}">${report.name} report</a></li>`).join('');
  return page('Reports', `<h1>Reports index</h1><ul>${links}</ul>${NAV}`);
}

function renderReport(name: string, confidence: number): string {
  const title = `${name} report`;
  return page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(name)} confidence ${confidence}</p>${NAV}`);
}

function renderReportRoute(path: string): string | null {
  for (const report of REPORTS) {
    if (path === `/reports/${report.slug}`) return renderReport(report.name, report.confidence);
  }
  return null;
}

function renderShop(cartCount: number): string {
  const items = CATALOG.map((name) => (
    `<li><span>${escapeHtml(name)}</span> <a href="/cart?add=${encodeURIComponent(name)}">Add ${escapeHtml(name)} to cart</a></li>`
  )).join('');
  return page('Shop',
    `<h1>Catalog</h1><p>Cart items: ${cartCount}</p><ul>${items}</ul>`
    + '<form action="/search" method="get">'
    + '<label>Search <input name="q" aria-label="Search"></label>'
    + '<button type="submit">Search</button></form>'
    + NAV);
}

function renderSearch(query: string): string {
  const needle = query.trim().toLowerCase();
  const matches = CATALOG.filter((name) => name.toLowerCase().includes(needle));
  const body = matches.length === 0
    ? '<p>No results.</p>'
    : `<ul>${matches.map((name) => `<li>${escapeHtml(name)}</li>`).join('')}</ul>`;
  return page('Search results', `<h1>Search results</h1><p>Query: ${escapeHtml(query)}</p>${body}${NAV}`);
}

function renderCanvasPage(incorrect: boolean): string {
  const notice = incorrect ? '<p>Incorrect code</p>' : '';
  const draw = '<script>(function(){var panel=document.getElementById("panel");'
    + 'var ink=panel.getContext("2d");ink.fillStyle="#ffffff";ink.fillRect(0,0,panel.width,panel.height);'
    + 'ink.fillStyle="#000000";ink.font="bold 72px monospace";'
    + `ink.fillText("${BROWSER_TASK_CANVAS_CODE}",24,88);})();</script>`;
  return page('Canvas',
    '<h1>Canvas code</h1><p>Enter the four-digit code shown on the panel.</p>'
    + '<canvas id="panel" width="320" height="120" aria-label="Code panel"></canvas>'
    + draw
    + '<form action="/canvas-ok" method="post">'
    + '<label>Code <input name="code" aria-label="Code"></label>'
    + '<button type="submit">Submit code</button></form>'
    + notice + NAV);
}

export interface TaskSiteInput {
  readonly method: string;
  readonly url: string;
  readonly cookie: string;
  readonly body: string;
}

export interface TaskSiteResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly html: string;
}

const HTML_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
});

function notFound(): TaskSiteResponse {
  return { status: 404, headers: HTML_HEADERS, html: page('Not found', '<h1>Not found</h1>') };
}

/** Pure request handler for the task site; the server is a thin wrapper. */
export function renderTaskSite(input: TaskSiteInput): TaskSiteResponse {
  const cookies = parseCookies(input.cookie);
  const url = new URL(input.url, 'http://task-site.local');
  const path = url.pathname;
  if (input.method === 'POST') {
    if (path === '/canvas-ok') {
      const code = new URLSearchParams(input.body).get('code') ?? '';
      if (code === BROWSER_TASK_CANVAS_CODE) {
        return { status: 303, headers: { ...HTML_HEADERS, location: '/canvas-accepted' }, html: '' };
      }
      return { status: 200, headers: HTML_HEADERS, html: renderCanvasPage(true) };
    }
    if (path !== '/login') return notFound();
    const form = new URLSearchParams(input.body);
    const user = form.get('user') ?? '';
    const password = form.get('password') ?? '';
    if (user === USER_NAME && password === BROWSER_TASK_SITE_PASSWORD) {
      return {
        status: 303,
        headers: { ...HTML_HEADERS, location: '/account', 'set-cookie': `user=${USER_NAME}; Path=/` },
        html: '',
      };
    }
    return { status: 200, headers: HTML_HEADERS, html: renderAccount(false, 'Invalid credentials') };
  }
  if (input.method !== 'GET') return notFound();
  if (path === '/') return { status: 200, headers: HTML_HEADERS, html: renderHome() };
  if (path === '/shop') {
    return { status: 200, headers: HTML_HEADERS, html: renderShop(cartItems(cookies).length) };
  }
  if (path === '/search') {
    return { status: 200, headers: HTML_HEADERS, html: renderSearch(url.searchParams.get('q') ?? '') };
  }
  if (path === '/cart') {
    const items = cartItems(cookies);
    const add = url.searchParams.get('add');
    if (add !== null && (CATALOG as readonly string[]).includes(add)) {
      items.push(add);
      return { status: 200, headers: { ...HTML_HEADERS, 'set-cookie': cartCookie(items) }, html: renderCart(items) };
    }
    return { status: 200, headers: HTML_HEADERS, html: renderCart(items) };
  }
  if (path === '/checkout') {
    const count = cartItems(cookies).length;
    const body = count === 0 ? '<p>Cart is empty</p>' : `<p>Order confirmed: ${count} items</p>`;
    return { status: 200, headers: HTML_HEADERS, html: page('Checkout', `<h1>Checkout</h1>${body}${NAV}`) };
  }
  if (path === '/account') {
    return { status: 200, headers: HTML_HEADERS, html: renderAccount(cookies.get('user') === USER_NAME, null) };
  }
  if (path === '/docs') {
    return {
      status: 200,
      headers: HTML_HEADERS,
      html: page('Docs', `<h1>Docs</h1><p>Documentation index</p><a href="/heal">Continue session</a>${NAV}`),
    };
  }
  if (path === '/heal') {
    return {
      status: 200,
      headers: HTML_HEADERS,
      html: page('Continue session',
        '<h1>Continue session</h1>'
        + '<button id="go" onclick="window.location.href=\'/healed\'">Continue</button>'
        + '<script>setTimeout(function(){var old=document.getElementById(\'go\');'
        + 'if(old){old.replaceWith(old.cloneNode(true));}},600);</script>'
        + NAV),
    };
  }
  if (path === '/healed') {
    return {
      status: 200,
      headers: HTML_HEADERS,
      html: page('Healed', `<h1>Healed confirmation</h1><p>Session continued.</p>${NAV}`),
    };
  }
  if (path === '/terms') {
    return {
      status: 200,
      headers: HTML_HEADERS,
      html: page('Terms', `<h1>Terms</h1><p>Terms of Service</p>${NAV}`),
    };
  }
  if (path === '/reports') {
    return { status: 200, headers: HTML_HEADERS, html: renderReportsIndex() };
  }
  if (path === '/canvas') {
    return { status: 200, headers: HTML_HEADERS, html: renderCanvasPage(false) };
  }
  if (path === '/canvas-accepted') {
    return {
      status: 200,
      headers: HTML_HEADERS,
      html: page('Canvas accepted', `<h1>Canvas accepted</h1><p>Canvas code accepted</p>${NAV}`),
    };
  }
  const report = renderReportRoute(path);
  if (report !== null) return { status: 200, headers: HTML_HEADERS, html: report };
  return notFound();
}

export interface TaskSite {
  readonly origin: string;
  close(): Promise<void>;
}

/** Start the task site on an ephemeral loopback port. */
export async function startTaskSite(): Promise<TaskSite> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const result = renderTaskSite({
        method: String(request.method),
        url: String(request.url),
        cookie: request.headers.cookie ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(result.status, result.headers);
      response.end(result.html);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
