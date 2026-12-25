import test from 'node:test';
import assert from 'node:assert/strict';
import * as specs from '../dist/index.js';

const zero = specs.BROWSER_ERRORS;

test('browser contract exposes frozen closed vocabularies', () => {
  assert.equal(specs.BROWSER_PROVIDER_CONTRACT, 'operon.browser.provider/1');
  assert.equal(specs.BROWSER_SNAPSHOT_SCHEMA, 'operon.browser.snapshot/1');
  assert.deepEqual([...specs.BROWSER_ACTIONS], [
    'navigate', 'click', 'type', 'press', 'scroll', 'back', 'tab', 'screenshot',
  ]);
  assert.equal(specs.BROWSER_SCREENSHOT_SCHEMA, 'operon.browser.screenshot/1');
  assert.deepEqual([...specs.BROWSER_SCREENSHOT_MIMES], ['image/png', 'image/jpeg']);
  assert.deepEqual([...specs.BROWSER_TAB_OPS], ['open', 'switch', 'close']);
  assert.deepEqual([...specs.BROWSER_KEYS], [
    'Enter', 'Tab', 'Escape', 'Backspace', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
  ]);
  assert.deepEqual([...specs.BROWSER_SCROLL_DIRECTIONS], ['up', 'down']);
  assert.deepEqual({ ...specs.BROWSER_LIMITS }, {
    maxNodes: 200,
    maxTextChars: 4000,
    maxNameChars: 160,
    maxActions: 40,
    actionTimeoutMs: 5000,
    maxTextLength: 1000,
    maxScrollPx: 5000,
    maxTabs: 8,
    maxScreenshotBytes: 262144,
    minViewport: { width: 320, height: 240 },
    maxViewport: { width: 1920, height: 1200 },
  });
  assert.equal(Object.isFrozen(specs.BROWSER_ACTIONS), true);
  assert.equal(Object.isFrozen(specs.BROWSER_LIMITS), true);
  assert.equal(Object.isFrozen(specs.BROWSER_ERRORS), true);
  assert.equal(zero.ACTION_INVALID, 'E_BROWSER_ACTION_INVALID');
  assert.equal(zero.ACTION_LIMIT, 'E_BROWSER_ACTION_LIMIT');
  assert.equal(zero.REF_STALE, 'E_BROWSER_REF_STALE');
  assert.equal(zero.SECRET_UNKNOWN, 'E_BROWSER_SECRET_UNKNOWN');
  assert.equal(zero.ORIGIN_NOT_ALLOWED, 'E_BROWSER_ORIGIN_NOT_ALLOWED');
  assert.equal(zero.SCHEME_NOT_ALLOWED, 'E_BROWSER_SCHEME_NOT_ALLOWED');
  assert.equal(zero.NAVIGATION_BLOCKED, 'E_BROWSER_NAVIGATION_BLOCKED');
  assert.equal(zero.OBSERVATION_INVALID, 'E_BROWSER_OBSERVATION_INVALID');
  assert.equal(zero.SESSION_CLOSED, 'E_BROWSER_SESSION_CLOSED');
  assert.equal(zero.TIMEOUT, 'E_BROWSER_TIMEOUT');
  assert.equal(zero.PROVIDER_FAILED, 'E_BROWSER_PROVIDER_FAILED');
  assert.equal(zero.BINARY_NOT_FOUND, 'E_BROWSER_BINARY_NOT_FOUND');
  assert.equal(zero.LAUNCH_FAILED, 'E_BROWSER_LAUNCH_FAILED');
  assert.equal(zero.LAUNCH_TIMEOUT, 'E_BROWSER_LAUNCH_TIMEOUT');
  assert.equal(zero.CONNECT_FAILED, 'E_BROWSER_CONNECT_FAILED');
  assert.equal(zero.CDP_ERROR, 'E_BROWSER_CDP_ERROR');
  assert.equal(zero.ELEMENT_MISSING, 'E_BROWSER_ELEMENT_MISSING');
  assert.equal(zero.NOT_INTERACTABLE, 'E_BROWSER_NOT_INTERACTABLE');
  assert.equal(zero.SCREENSHOT_UNSUPPORTED, 'E_BROWSER_SCREENSHOT_UNSUPPORTED');
});

test('clipBrowserText bounds text without splitting a surrogate pair', () => {
  assert.deepEqual(specs.clipBrowserText('hello', 5), { text: 'hello', truncated: false });
  assert.deepEqual(specs.clipBrowserText('hello', 4), { text: 'hell', truncated: true });
  assert.deepEqual(specs.clipBrowserText('hello', 0), { text: '', truncated: true });
  assert.deepEqual(specs.clipBrowserText('', 0), { text: '', truncated: false });
  // "a" + U+1F600 occupies three UTF-16 code units; a cap of 2 must not leave a lone high surrogate.
  const emoji = `a\u{1F600}b`;
  assert.equal(emoji.length, 4);
  const clipped = specs.clipBrowserText(emoji, 2);
  assert.deepEqual(clipped, { text: 'a', truncated: true });
  assert.equal(clipped.text.charCodeAt(clipped.text.length - 1) >= 0xd800 && clipped.text.charCodeAt(clipped.text.length - 1) <= 0xdbff, false);
  assert.throws(() => specs.clipBrowserText(1, 5), /must be a string/);
  assert.throws(() => specs.clipBrowserText('a', -1), /non-negative integer/);
  assert.throws(() => specs.clipBrowserText('a', 1.5), /non-negative integer/);
});

test('browserOrigin accepts only http and https URLs', () => {
  assert.equal(specs.browserOrigin('https://Example.COM:443/path?q=1#x'), 'https://example.com');
  assert.equal(specs.browserOrigin('http://example.com:8080/a'), 'http://example.com:8080');
  assert.equal(specs.browserOrigin('ftp://example.com/a'), null);
  assert.equal(specs.browserOrigin('not a url'), null);
  assert.equal(specs.browserOrigin(42), null);
  // Bracketed IPv6 literals keep their brackets and optional port.
  assert.equal(specs.browserOrigin('http://[::1]:8080/x'), 'http://[::1]:8080');
  assert.equal(specs.browserOrigin('https://[2001:DB8::1]/'), 'https://[2001:db8::1]');
  assert.equal(specs.browserOrigin('http://[::1]:80/a'), 'http://[::1]');
  assert.equal(specs.browserOrigin('http://[::1/a'), null);
  assert.equal(specs.browserOrigin('http://[::1]x/a'), null);
  // Malformed authorities, hosts and ports are rejected rather than guessed.
  assert.equal(specs.browserOrigin('http://example.com:abc/a'), null);
  assert.equal(specs.browserOrigin('http://example.com:0/a'), null);
  assert.equal(specs.browserOrigin('http://example.com:65536/a'), null);
  assert.equal(specs.browserOrigin('http://a!b/a'), null);
});

test('browserActionProblem accepts every closed action shape', () => {
  assert.equal(specs.browserActionProblem({ kind: 'navigate', url: 'https://example.com/a' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'click', ref: 'e12' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'type', ref: 'e1', text: 'hello' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'type', ref: 'e1', secret: 'password' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'type', ref: 'e1', text: '' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'press', key: 'Enter' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'scroll', direction: 'down' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'scroll', direction: 'up', amount: 5000 }), null);
  assert.equal(specs.browserActionProblem({ kind: 'back' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'screenshot' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'open', url: 'https://example.com/a' }), null);
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'switch', index: 0 }), null);
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'close', index: 7 }), null);
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'clone', index: 0 }), 'tab op must be open, switch or close');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 5 }), 'tab op must be open, switch or close');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'open', url: 'https://x.test/', index: 1 }), 'tab open does not take an index');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'open' }), 'tab open url must be a non-empty string');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'open', url: 'javascript:alert(1)' }), 'tab open url must be a valid http or https URL');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'open', url: 'https://u:p@x.test/' }), 'tab open url must not carry credentials');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'switch', index: 0, url: 'https://x.test/' }), 'tab switch does not take a url');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'close', index: 8 }), 'tab index must be an integer 0..7');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'switch', index: -1 }), 'tab index must be an integer 0..7');
  assert.equal(specs.browserActionProblem({ kind: 'tab', op: 'switch', index: 1.5 }), 'tab index must be an integer 0..7');
});

test('browserActionProblem rejects malformed actions with attributable messages', () => {
  assert.match(specs.browserActionProblem(null) ?? '', /action must be an object/);
  assert.match(specs.browserActionProblem([]) ?? '', /action must be an object/);
  assert.match(specs.browserActionProblem({ kind: 'eval', script: '1' }) ?? '', /unknown action kind/);
  assert.match(specs.browserActionProblem({ kind: 'back', extra: 1 }) ?? '', /unexpected field extra/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: 'file:///etc/passwd' }) ?? '', /http or https/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: 'https://user:pw@example.com/' }) ?? '', /credentials/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: 'not a url' }) ?? '', /valid URL/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: '' }) ?? '', /non-empty string/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: 'http://example.com:65536/' }) ?? '', /valid URL/);
  assert.match(specs.browserActionProblem({ kind: 'navigate', url: 'http://user@:80/' }) ?? '', /credentials/);
  assert.match(specs.browserActionProblem({ kind: 'click', ref: 'x1' }) ?? '', /never appeared/);
  assert.match(specs.browserActionProblem({ kind: 'click', ref: 'e1', text: 'x' }) ?? '', /unexpected field text/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'x1', text: 'a' }) ?? '', /never appeared/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'e1' }) ?? '', /exactly one of text or secret/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'e1', text: 'a', secret: 'p' }) ?? '', /exactly one of text or secret/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'e1', text: 5 }) ?? '', /text must be a string/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'e1', text: 'a'.repeat(1001) }) ?? '', /at most 1000/);
  assert.match(specs.browserActionProblem({ kind: 'type', ref: 'e1', secret: '1bad' }) ?? '', /secret name/);
  assert.match(specs.browserActionProblem({ kind: 'press', key: 'F13' }) ?? '', /unknown key/);
  assert.match(specs.browserActionProblem({ kind: 'scroll', direction: 'left' }) ?? '', /direction/);
  assert.match(specs.browserActionProblem({ kind: 'scroll', direction: 'down', amount: 0 }) ?? '', /amount/);
  assert.match(specs.browserActionProblem({ kind: 'scroll', direction: 'down', amount: 2.5 }) ?? '', /amount/);
  assert.match(specs.browserActionProblem({ kind: 'scroll', direction: 'down', amount: 5001 }) ?? '', /amount/);
  assert.match(specs.browserActionProblem({ kind: 'screenshot', ref: 'e1' }) ?? '', /unexpected field ref/);
  assert.match(specs.browserActionProblem({ kind: 'screenshot', url: 'https://x.test/' }) ?? '', /unexpected field url/);
});

test('browserScreenshotProblem bounds image payloads', () => {
  const good = {
    schema: specs.BROWSER_SCREENSHOT_SCHEMA,
    mime: 'image/png',
    width: 1280,
    height: 800,
    bytes: 3,
    data: 'AAAA',
  };
  assert.equal(specs.browserScreenshotProblem(good), null);
  assert.equal(specs.browserScreenshotProblem({ ...good, mime: 'image/jpeg' }), null);
  assert.equal(specs.browserScreenshotProblem({ ...good, width: 1, height: 1 }), null);
  assert.equal(specs.browserScreenshotProblem({ ...good, bytes: 262144, data: `${'A'.repeat(349526)}==` }), null);
  assert.match(specs.browserScreenshotProblem(null) ?? '', /screenshot must be an object/);
  assert.match(specs.browserScreenshotProblem({ ...good, schema: 'other' }) ?? '', /schema/);
  assert.match(specs.browserScreenshotProblem({ ...good, mime: 'image/webp' }) ?? '', /mime/);
  assert.match(specs.browserScreenshotProblem({ ...good, width: 0 }) ?? '', /width/);
  assert.match(specs.browserScreenshotProblem({ ...good, width: 1921 }) ?? '', /width/);
  assert.match(specs.browserScreenshotProblem({ ...good, width: 1.5 }) ?? '', /width/);
  assert.match(specs.browserScreenshotProblem({ ...good, height: 1201 }) ?? '', /height/);
  assert.match(specs.browserScreenshotProblem({ ...good, bytes: 0 }) ?? '', /bytes/);
  assert.match(specs.browserScreenshotProblem({ ...good, bytes: 262145 }) ?? '', /bytes/);
  assert.match(specs.browserScreenshotProblem({ ...good, data: '' }) ?? '', /data/);
  assert.match(specs.browserScreenshotProblem({ ...good, data: 'not base64!' }) ?? '', /data/);
  assert.match(specs.browserScreenshotProblem({ ...good, data: 'AAA' }) ?? '', /data/);
  assert.match(specs.browserScreenshotProblem({ ...good, data: 'AA==' , bytes: 3 }) ?? '', /bytes/);
  assert.match(specs.browserScreenshotProblem({ ...good, data: 'AAAA', bytes: 2 }) ?? '', /bytes/);
  assert.match(specs.browserScreenshotProblem({ ...good, extra: 1 }) ?? '', /unexpected field extra/);
});

test('browserObservationProblem accepts a well-formed observation', () => {
  assert.equal(specs.browserObservationProblem({
    schema: specs.BROWSER_SNAPSHOT_SCHEMA,
    url: 'https://example.com/',
    title: 'Example',
    nodes: [
      { ref: 'e1', depth: 0, role: 'link', name: 'More' },
      { ref: 'e2', depth: 1, role: 'textbox', name: 'Search', value: 'q', disabled: true },
    ],
    text: 'Example page',
    truncated: false,
  }), null);
  assert.equal(specs.browserObservationProblem({
    schema: specs.BROWSER_SNAPSHOT_SCHEMA, url: 'about:blank', title: '', nodes: [], text: '', truncated: false,
  }), null);
});

test('browserObservationProblem rejects malformed provider output', () => {
  const good = {
    schema: specs.BROWSER_SNAPSHOT_SCHEMA,
    url: 'https://example.com/',
    title: 'Example',
    nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'More' }],
    text: 'Example page',
    truncated: false,
  };
  assert.match(specs.browserObservationProblem(null) ?? '', /must be an object/);
  assert.match(specs.browserObservationProblem({ ...good, schema: 'other' }) ?? '', /schema/);
  assert.match(specs.browserObservationProblem({ ...good, url: 5 }) ?? '', /url must be a string/);
  assert.match(specs.browserObservationProblem({ ...good, url: 'javascript:alert(1)' }) ?? '', /url/);
  assert.match(specs.browserObservationProblem({ ...good, title: 7 }) ?? '', /title/);
  assert.match(specs.browserObservationProblem({ ...good, text: null }) ?? '', /text/);
  assert.match(specs.browserObservationProblem({ ...good, truncated: 'no' }) ?? '', /truncated/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: 'none' }) ?? '', /nodes/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [null] }) ?? '', /node 0 must be an object/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'x', depth: 0, role: 'link', name: 'a' }] }) ?? '', /node 0 ref must look like/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: -1, role: 'link', name: 'a' }] }) ?? '', /depth/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: 0, role: '', name: 'a' }] }) ?? '', /role/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 5 }] }) ?? '', /name/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'a', value: 5 }] }) ?? '', /value/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'a', disabled: 'y' }] }) ?? '', /disabled/);
  assert.match(specs.browserObservationProblem({ ...good, nodes: [{ ref: 'e1', depth: 0, role: 'link', name: 'a', extra: 1 }] }) ?? '', /unexpected field extra/);
  assert.match(specs.browserObservationProblem({
    ...good,
    nodes: [
      { ref: 'e1', depth: 0, role: 'link', name: 'a' },
      { ref: 'e1', depth: 0, role: 'link', name: 'b' },
    ],
  }) ?? '', /duplicate node ref e1/);
});

test('findBrowserNodes matches case-insensitively and returns ancestor paths', () => {
  const nodes = [
    { ref: 'e1', depth: 0, role: 'navigation', name: 'Main' },
    { ref: 'e2', depth: 1, role: 'link', name: 'Sign in' },
    { ref: 'e3', depth: 1, role: 'form', name: 'Login Form' },
    { ref: 'e4', depth: 2, role: 'textbox', name: 'User', value: 'alice' },
    { ref: 'e5', depth: 2, role: 'button', name: 'Sign in' },
    { ref: 'e6', depth: 0, role: 'contentinfo', name: 'Footer' },
  ];
  const matches = specs.findBrowserNodes(nodes, 'SIGN IN');
  assert.deepEqual(matches.map((m) => m.node.ref), ['e2', 'e5']);
  assert.deepEqual(matches[0]?.path.map((n) => n.ref), ['e1']);
  assert.deepEqual(matches[1]?.path.map((n) => n.ref), ['e1', 'e3']);
  assert.deepEqual(specs.findBrowserNodes(nodes, 'alice').map((m) => m.node.ref), ['e4']);
  assert.deepEqual(specs.findBrowserNodes(nodes, 'login').map((m) => m.node.ref), ['e3']);
  assert.deepEqual(specs.findBrowserNodes(nodes, 'form').map((m) => m.node.ref), ['e3']);
  assert.deepEqual(specs.findBrowserNodes(nodes, 'absent'), []);
  assert.deepEqual(specs.findBrowserNodes(nodes, 'sign in', 1).map((m) => m.node.ref), ['e2']);
  // A depth jump without a recorded ancestor still yields the recorded ancestors only.
  const sparse = [
    { ref: 'e1', depth: 0, role: 'root', name: 'Top' },
    { ref: 'e2', depth: 3, role: 'button', name: 'Deep' },
  ];
  assert.deepEqual(specs.findBrowserNodes(sparse, 'deep')[0]?.path.map((n) => n.ref), ['e1']);
  assert.throws(() => specs.findBrowserNodes(nodes, ''), /query must be a non-empty string/);
  assert.throws(() => specs.findBrowserNodes(nodes, 'x', 0), /limit must be an integer 1..50/);
  assert.throws(() => specs.findBrowserNodes(nodes, 'x', 51), /limit must be an integer 1..50/);
  assert.throws(() => specs.findBrowserNodes('nodes' as unknown as typeof nodes, 'x'), /nodes must be an array/);
});
