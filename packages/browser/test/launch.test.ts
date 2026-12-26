import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BROWSER_ERRORS } from '@agentix-e/operon-specs';
import {
  BROWSER_BINARY_NAMES,
  BrowserError,
  WEBDRIVER_DRIVER_NAMES,
  browserArgs,
  findBrowserExecutable,
  findWebDriverExecutable,
  launchBrowserProcess,
  launchWebDriverProcess,
} from '../dist/page-control.js';

function scratchDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function executableScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test('findBrowserExecutable honours OPERON_BROWSER_BIN then PATH names', () => {
  const dir = scratchDir('operon-browser-find-');
  try {
    const explicit = executableScript(dir, 'explicit-browser', '');
    const fromPath = executableScript(dir, BROWSER_BINARY_NAMES[0] as string, '');
    const plain = join(dir, 'not-executable');
    writeFileSync(plain, 'text');
    chmodSync(plain, 0o644);
    mkdirSync(join(dir, 'directory-name'));

    assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: explicit, PATH: '' } }), explicit);
    assert.equal(findBrowserExecutable({
      env: { OPERON_BROWSER_BIN: join(dir, 'missing'), PATH: dir },
    }), fromPath);
    assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: plain, PATH: dir } }), fromPath);
    assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: '', PATH: `::${dir}:` } }), fromPath);
    assert.equal(findBrowserExecutable({ env: { PATH: dir }, names: ['directory-name'] }), null);
    assert.equal(findBrowserExecutable({ env: { PATH: dir }, names: ['unknown-browser'] }), null);
    assert.equal(findBrowserExecutable({ env: {} }), null);
    assert.equal(findBrowserExecutable({ env: { OPERON_BROWSER_BIN: explicit } }), explicit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browserArgs builds a deterministic headless argument list', () => {
  const base = browserArgs({ userDataDir: '/tmp/profile' });
  assert.equal(Object.isFrozen(base), true);
  assert.equal(base[0], '--headless=new');
  assert.equal(base.includes('--remote-debugging-port=0'), true);
  assert.equal(base.includes('--user-data-dir=/tmp/profile'), true);
  assert.equal(base.includes('--window-size=1280,800'), true);
  assert.equal(base.includes('--no-sandbox'), false);
  assert.equal(base[base.length - 1], 'about:blank');

  const custom = browserArgs({
    userDataDir: '/tmp/profile',
    viewport: { width: 640, height: 480 },
    noSandbox: true,
    extraArgs: ['--lang=en-US'],
  });
  assert.equal(custom.includes('--window-size=640,480'), true);
  assert.equal(custom.includes('--no-sandbox'), true);
  assert.equal(custom.indexOf('--lang=en-US'), custom.length - 2);
  assert.equal(browserArgs({ userDataDir: '/tmp/p', noSandbox: false }).includes('--no-sandbox'), false);
});

test('launchBrowserProcess reports missing and non-executable binaries by name', async () => {
  await assert.rejects(launchBrowserProcess({ env: { PATH: '' } }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.BINARY_NOT_FOUND);
    assert.match(error.message, /set OPERON_BROWSER_BIN/);
    return true;
  });
  const dir = scratchDir('operon-browser-bad-');
  try {
    const plain = join(dir, 'plain');
    writeFileSync(plain, 'not executable');
    await assert.rejects(launchBrowserProcess({ executable: plain }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /is not executable/);
      return true;
    });
    const unresolvedInterpreter = join(dir, 'unresolved');
    writeFileSync(unresolvedInterpreter, '#!/nonexistent/operon-interpreter\n');
    chmodSync(unresolvedInterpreter, 0o755);
    await assert.rejects(launchBrowserProcess({ executable: unresolvedInterpreter }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /failed to start/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchBrowserProcess starts a fixture process, parses its endpoint and cleans up', async () => {
  const dir = scratchDir('operon-browser-launch-');
  try {
    const script = executableScript(dir, 'fixture-browser', [
      "process.stderr.write('DevTools listening on ws://127.0.0.1:4321/devtools/browser/fixture\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const launched = await launchBrowserProcess({ executable: script, extraArgs: ['--fixture'] });
    assert.equal(launched.executable, script);
    assert.equal(launched.endpoint, 'ws://127.0.0.1:4321/devtools/browser/fixture');
    assert.equal(typeof launched.pid, 'number');
    assert.equal(existsSync(launched.userDataDir), true);
    assert.equal(launched.args.includes('--fixture'), true);
    assert.equal(launched.args.includes(`--user-data-dir=${launched.userDataDir}`), true);
    await launched.close();
    await launched.close();
    assert.equal(existsSync(launched.userDataDir), false);
    assert.throws(() => process.kill(launched.pid as number, 0));

    const provided = join(dir, 'provided-profile');
    mkdirSync(provided);
    const reused = await launchBrowserProcess({
      executable: script,
      userDataDir: provided,
      viewport: { width: 800, height: 600 },
      timeoutMs: 1000,
    });
    assert.equal(reused.args.includes(`--user-data-dir=${provided}`), true);
    assert.equal(reused.args.includes('--window-size=800,600'), true);
    await reused.close();
    assert.equal(existsSync(provided), true);

    const ephemeral = executableScript(dir, 'ephemeral-browser', [
      "process.stderr.write('DevTools listening on ws://127.0.0.1:4322/devtools/browser/ephemeral\\n');",
      'setTimeout(() => process.exit(0), 40);',
    ].join('\n'));
    const shortLived = await launchBrowserProcess({ executable: ephemeral });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await shortLived.close();
    assert.equal(existsSync(shortLived.userDataDir), false);

    const killedExternally = await launchBrowserProcess({ executable: script });
    process.kill(killedExternally.pid as number, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await killedExternally.close();
    assert.equal(existsSync(killedExternally.userDataDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchBrowserProcess resolves the binary through explicit and default environments', async () => {
  const dir = scratchDir('operon-browser-env-');
  const previous = process.env.OPERON_BROWSER_BIN;
  try {
    const script = executableScript(dir, 'env-browser', [
      "process.stderr.write('DevTools listening on ws://127.0.0.1:4323/devtools/browser/env\\n');",
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    const explicit = await launchBrowserProcess({ env: { OPERON_BROWSER_BIN: script, PATH: process.env.PATH ?? '' } });
    assert.equal(explicit.executable, script);
    await explicit.close();

    // With no environment override the launcher falls back to process.env.
    process.env.OPERON_BROWSER_BIN = script;
    const fallback = await launchBrowserProcess({ timeoutMs: 2000 });
    assert.equal(fallback.executable, script);
    await fallback.close();
  } finally {
    if (previous === undefined) delete process.env.OPERON_BROWSER_BIN;
    else process.env.OPERON_BROWSER_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchBrowserProcess names timeout and early-exit failures', async () => {
  const dir = scratchDir('operon-browser-fail-');
  try {
    const silent = executableScript(dir, 'silent-browser', 'setInterval(() => {}, 1000);');
    await assert.rejects(launchBrowserProcess({ executable: silent, timeoutMs: 60 }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_TIMEOUT);
      assert.match(error.message, /did not report a debugging endpoint within 60 ms/);
      return true;
    });

    const exiting = executableScript(dir, 'exiting-browser', 'process.exit(3);');
    await assert.rejects(launchBrowserProcess({ executable: exiting, timeoutMs: 1000 }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /exited before listening \(code 3, signal null\)/);
      return true;
    });

    const noisy = executableScript(dir, 'noisy-browser', "process.stderr.write('fatal: sandbox namespaces unavailable\\n'); process.exit(4);");
    await assert.rejects(launchBrowserProcess({ executable: noisy, timeoutMs: 1000 }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /exited before listening \(code 4, signal null\): fatal: sandbox namespaces unavailable/);
      return true;
    });

    const signaled = executableScript(dir, 'signaled-browser', "process.kill(process.pid, 'SIGTERM');");
    await assert.rejects(launchBrowserProcess({ executable: signaled, timeoutMs: 1000 }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /exited before listening \(code null, signal SIGTERM\)/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findWebDriverExecutable honours OPERON_WEBDRIVER_BIN then driver names', () => {
  const dir = scratchDir('operon-webdriver-find-');
  try {
    const explicit = executableScript(dir, 'explicit-driver', '');
    const chrome = executableScript(dir, 'chromedriver', '');
    const firefox = executableScript(dir, 'geckodriver', '');
    assert.deepEqual(WEBDRIVER_DRIVER_NAMES.chrome, ['chromedriver']);
    assert.deepEqual(WEBDRIVER_DRIVER_NAMES.firefox, ['geckodriver']);
    assert.deepEqual(WEBDRIVER_DRIVER_NAMES.safari, ['safaridriver']);
    assert.deepEqual(WEBDRIVER_DRIVER_NAMES.edge, ['msedgedriver']);
    assert.equal(findWebDriverExecutable({
      env: { OPERON_WEBDRIVER_BIN: explicit, PATH: '' },
    }), explicit);
    assert.equal(findWebDriverExecutable({
      env: { OPERON_WEBDRIVER_BIN: join(dir, 'missing'), PATH: dir },
    }), chrome);
    assert.equal(findWebDriverExecutable({ browser: 'firefox', env: { PATH: dir } }), firefox);
    assert.equal(findWebDriverExecutable({ browser: 'edge', env: { PATH: dir } }), null);
    assert.equal(findWebDriverExecutable({ browser: 'unknown', env: { PATH: dir } }), null);
    assert.equal(findWebDriverExecutable({ env: { PATH: '' } }), null);
    assert.equal(findWebDriverExecutable({
      env: { PATH: '' },
      names: ['explicit-driver'],
      browser: 'chrome',
    }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchWebDriverProcess starts a driver, waits for readiness and cleans up', async () => {
  const dir = scratchDir('operon-webdriver-launch-');
  try {
    const driverBody = [
      "const http = require('node:http');",
      "const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice('--port='.length));",
      'let calls = 0;',
      "http.createServer((req, res) => {",
      "  res.setHeader('content-type', 'application/json');",
      "  if (req.url === '/status') { calls += 1; res.end(JSON.stringify({ value: { ready: calls > 1 } })); return; }",
      "  res.end(JSON.stringify({ value: null }));",
      "}).listen(port, '127.0.0.1');",
    ].join('\n');
    const driver = executableScript(dir, 'chromedriver', driverBody);
    const launched = await launchWebDriverProcess({ executable: driver, extraArgs: ['--verbose'] });
    try {
      assert.equal(launched.executable, driver);
      assert.equal(typeof launched.port, 'number');
      assert.equal(launched.endpoint, `http://127.0.0.1:${launched.port}`);
      assert.equal(typeof launched.pid, 'number');
      assert.deepEqual([...launched.args], [`--port=${launched.port}`, '--verbose']);
      const status = await fetch(`${launched.endpoint}/status`).then((response) => response.json()) as {
        value: { ready: boolean };
      };
      assert.equal(status.value.ready, true);
    } finally {
      await launched.close();
      await launched.close();
    }
    assert.throws(() => process.kill(launched.pid as number, 0));

    const fixed = await launchWebDriverProcess({
      env: { OPERON_WEBDRIVER_BIN: driver, PATH: process.env.PATH ?? '' },
      port: 39123,
    });
    assert.equal(fixed.endpoint, 'http://127.0.0.1:39123');
    assert.equal(fixed.args[0], '--port=39123');
    await fixed.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchWebDriverProcess reads the inherited environment when no env option is given', async () => {
  const dir = scratchDir('operon-webdriver-inherited-');
  const previous = process.env.OPERON_WEBDRIVER_BIN;
  const driverBody = [
    "const http = require('node:http');",
    "const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice('--port='.length));",
    'let calls = 0;',
    "http.createServer((req, res) => {",
    "  res.setHeader('content-type', 'application/json');",
    "  if (req.url === '/status') { calls += 1; res.end(JSON.stringify({ value: { ready: calls > 1 } })); return; }",
    "  res.end(JSON.stringify({ value: null }));",
    "}).listen(port, '127.0.0.1');",
  ].join('\n');
  try {
    const driver = executableScript(dir, 'chromedriver', driverBody);
    process.env.OPERON_WEBDRIVER_BIN = driver;
    // Neither lookup passes an env option, so both read process.env.
    assert.equal(findWebDriverExecutable({ browser: 'chrome' }), driver);
    const launched = await launchWebDriverProcess({ browser: 'chrome' });
    try {
      assert.equal(launched.executable, driver);
      assert.equal(typeof launched.port, 'number');
    } finally {
      await launched.close();
    }
  } finally {
    if (previous === undefined) delete process.env.OPERON_WEBDRIVER_BIN;
    else process.env.OPERON_WEBDRIVER_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchWebDriverProcess reports missing, unlaunchable, exiting and silent drivers', async () => {
  await assert.rejects(launchWebDriverProcess({ browser: 'chrome', env: { PATH: '' } }), (error: BrowserError) => {
    assert.equal(error.code, BROWSER_ERRORS.BINARY_NOT_FOUND);
    assert.match(error.message, /set OPERON_WEBDRIVER_BIN/);
    return true;
  });
  // An unknown browser name with no environment override on PATH still reports
  // the binary as missing. The environment is pinned empty because a runner may
  // export OPERON_WEBDRIVER_BIN for the real-driver E2E gates, and an explicit
  // override wins over the browser-name table.
  await assert.rejects(
    launchWebDriverProcess({ browser: 'unknown-browser', env: { PATH: '' } }),
    (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.BINARY_NOT_FOUND);
      return true;
    },
  );
  const dir = scratchDir('operon-webdriver-fail-');
  try {
    const plain = join(dir, 'plain-driver');
    writeFileSync(plain, 'not executable');
    await assert.rejects(launchWebDriverProcess({ executable: plain }), (error: BrowserError) => {
      assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
      assert.match(error.message, /is not executable/);
      return true;
    });
    const crashing = executableScript(dir, 'crashing-driver', "process.stderr.write('driver exploded\\n'); process.exit(3);");
    await assert.rejects(
      launchWebDriverProcess({ executable: crashing, timeoutMs: 2000 }),
      (error: BrowserError) => {
        assert.equal(error.code, BROWSER_ERRORS.LAUNCH_FAILED);
        assert.match(error.message, /exited before reporting ready/);
        assert.match(error.message, /driver exploded/);
        return true;
      },
    );
    const silent = executableScript(dir, 'silent-driver', [
      "const http = require('node:http');",
      "const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice('--port='.length));",
      "http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ value: { ready: false } })); }).listen(port, '127.0.0.1');",
      "process.stderr.write('still waiting\\n');",
    ].join('\n'));
    await assert.rejects(
      launchWebDriverProcess({ executable: silent, timeoutMs: 300 }),
      (error: BrowserError) => {
        assert.equal(error.code, BROWSER_ERRORS.LAUNCH_TIMEOUT);
        assert.match(error.message, /did not report ready within 300 ms/);
        return true;
      },
    );
    const quiet = executableScript(dir, 'quiet-driver', [
      "const http = require('node:http');",
      "const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice('--port='.length));",
      "http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ value: { ready: false } })); }).listen(port, '127.0.0.1');",
    ].join('\n'));
    await assert.rejects(
      launchWebDriverProcess({ executable: quiet, timeoutMs: 150 }),
      (error: BrowserError) => {
        assert.equal(error.code, BROWSER_ERRORS.LAUNCH_TIMEOUT);
        assert.equal(error.message.endsWith(' did not report ready within 150 ms'), true);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launchWebDriverProcess tolerates a driver whose readiness probe fails transiently', async () => {
  const dir = scratchDir('operon-webdriver-ready-');
  try {
    const driver = executableScript(dir, 'flaky-driver', [
      "const http = require('node:http');",
      "const port = Number((process.argv.find((a) => a.startsWith('--port=')) || '').slice('--port='.length));",
      'let n = 0;',
      'http.createServer((req, res) => {',
      "  if (req.url === '/status') {",
      '    n += 1;',
      "    if (n === 1) { res.writeHead(503); res.end('down'); return; }",
      '    if (n === 2) { req.socket.destroy(); return; }',
      "    res.setHeader('content-type', 'application/json');",
      "    if (n === 3) { res.end(JSON.stringify({ value: {} })); return; }",
      "    res.end(JSON.stringify({ value: { ready: true } }));",
      '    return;',
      '  }',
      "  res.end(JSON.stringify({ value: null }));",
      "}).listen(port, '127.0.0.1');",
    ].join('\n'));
    const launched = await launchWebDriverProcess({ executable: driver, timeoutMs: 5000 });
    try {
      assert.equal(typeof launched.port, 'number');
      const status = await fetch(`${launched.endpoint}/status`).then((response) => response.json()) as {
        value: { ready: boolean };
      };
      assert.equal(status.value.ready, true);
    } finally {
      await launched.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
