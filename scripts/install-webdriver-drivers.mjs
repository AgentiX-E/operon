#!/usr/bin/env node
// Install W3C WebDriver drivers for the real cross-browser E2E gates.
//
// Chrome: the driver must match the installed Chrome build, so the version is
// read from the installed browser and matched against the Chrome for Testing
// catalog (exact build first, then the catalog's last known good build).
// Firefox: geckodriver is pinned to a release tarball and Firefox is unpacked
// from the Mozilla release archive, so the browser and the driver are both
// independent of the runner image.
// Edge: when a Microsoft Edge binary is installed (the CI workflow installs the
// stable package before this script runs), msedgedriver is fetched for the
// installed browser version from the Microsoft driver host.
//
// Every downloaded archive is written under a private temporary directory and
// only the driver and browser entry points are exported. When running under
// GitHub Actions the four paths are appended to GITHUB_ENV; locally the script
// prints the three variables so a shell can export them by hand.

import { spawnSync } from 'node:child_process';
import {
  accessSync, appendFileSync, chmodSync, constants, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const CHROME_FOR_TESTING =
  'https://googlechromelabs.github.io/chrome-for-testing/known-good-versions-with-downloads.json';
const CHROME_FOR_TESTING_LAST_GOOD =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const GECKODRIVER_VERSION = '0.36.0';
const GECKODRIVER_URL =
  `https://github.com/mozilla/geckodriver/releases/download/v${GECKODRIVER_VERSION}/geckodriver-v${GECKODRIVER_VERSION}-linux64.tar.gz`;
const FIREFOX_URL = 'https://download.mozilla.org/?product=firefox-latest-ssl&os=linux64&lang=en-US';
const DOWNLOAD_TIMEOUT_MS = 180000;
const DOWNLOAD_ATTEMPTS = 3;

const WORK_DIR = join(tmpdir(), 'operon-webdriver');

function log(message) {
  process.stdout.write(`[webdriver-drivers] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[webdriver-drivers] ${message}\n`);
  process.exit(1);
}

function isExecutable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function findOnPath(names, env = process.env) {
  const dirs = (env.PATH ?? '').split(delimiter);
  for (const name of names) {
    for (const dir of dirs) {
      if (dir === '') continue;
      const candidate = join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error !== undefined && result.error !== null) {
    fail(`${command} failed: ${String(result.error)}`);
  }
  if (result.status !== 0) {
    fail(`${command} exited ${String(result.status)}: ${(result.stderr ?? '').trim()}`);
  }
  return result.stdout ?? '';
}

async function download(url, destination) {
  let lastError = null;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) throw new Error('empty response body');
      mkdirSync(join(destination, '..'), { recursive: true });
      writeFileSync(destination, bytes);
      return bytes.length;
    } catch (error) {
      lastError = error;
      log(`download attempt ${attempt} failed for ${url}: ${String(error)}`);
    }
  }
  fail(`could not download ${url}: ${String(lastError)}`);
}

function chromeVersion(binary) {
  const output = run(binary, ['--version']);
  const match = /(\d+\.\d+\.\d+\.\d+)/.exec(output);
  if (match === null) fail(`could not parse a Chrome version from: ${output.trim()}`);
  return match[1];
}

function downloadUrlFor(catalog, version, kind) {
  const entry = (catalog.versions ?? []).find((candidate) => candidate.version === version);
  const download = entry?.downloads?.[kind]?.find((item) => item.platform === 'linux64');
  return typeof download?.url === 'string' ? download.url : null;
}

async function installChromeDriver() {
  const installed = findOnPath(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']);
  if (installed === null) fail('no Chrome/Chromium binary is installed');
  const version = chromeVersion(installed);
  log(`installed Chrome ${version} at ${installed}`);
  const catalog = await fetchJson(CHROME_FOR_TESTING);
  let driverUrl = downloadUrlFor(catalog, version, 'chromedriver');
  let chromeUrl = downloadUrlFor(catalog, version, 'chrome');
  if (driverUrl === null || chromeUrl === null) {
    const lastGood = await fetchJson(CHROME_FOR_TESTING_LAST_GOOD);
    const stable = lastGood?.channels?.Stable;
    const pick = (kind) => stable?.downloads?.[kind]?.find((item) => item.platform === 'linux64')?.url ?? null;
    driverUrl = pick('chromedriver');
    chromeUrl = pick('chrome');
    if (driverUrl === null || chromeUrl === null) fail(`no Chrome for Testing build is published for Chrome ${version}`);
    log(`no exact Chrome for Testing build for ${version}; using the last known good build`);
  }
  const driverArchive = join(WORK_DIR, 'chromedriver.zip');
  const driverDir = join(WORK_DIR, 'chromedriver');
  rmSync(driverDir, { recursive: true, force: true });
  const driverSize = await download(driverUrl, driverArchive);
  log(`downloaded chromedriver archive (${driverSize} bytes) from ${driverUrl}`);
  run('unzip', ['-o', '-q', driverArchive, '-d', driverDir]);
  const driver = join(driverDir, 'chromedriver-linux64', 'chromedriver');
  if (!isExecutable(driver)) fail(`chromedriver was not extracted at ${driver}`);
  chmodSync(driver, 0o755);

  const chromeArchive = join(WORK_DIR, 'chrome.zip');
  const chromeDir = join(WORK_DIR, 'chrome');
  rmSync(chromeDir, { recursive: true, force: true });
  const chromeSize = await download(chromeUrl, chromeArchive);
  log(`downloaded Chrome for Testing archive (${chromeSize} bytes) from ${chromeUrl}`);
  run('unzip', ['-o', '-q', chromeArchive, '-d', chromeDir]);
  const chrome = join(chromeDir, 'chrome-linux64', 'chrome');
  if (!isExecutable(chrome)) fail(`Chrome for Testing was not extracted at ${chrome}`);
  chmodSync(chrome, 0o755);
  return { chrome, driver };
}

async function fetchJson(url) {
  const destination = join(WORK_DIR, 'catalog.json');
  await download(url, destination);
  try {
    return JSON.parse(readFileSync(destination, 'utf8'));
  } catch (error) {
    return fail(`could not parse ${url}: ${String(error)}`);
  }
}

async function installFirefoxDriver() {
  const firefoxDir = join(WORK_DIR, 'firefox');
  rmSync(firefoxDir, { recursive: true, force: true });
  mkdirSync(firefoxDir, { recursive: true });
  const archive = join(WORK_DIR, 'firefox.tar.xz');
  const size = await download(FIREFOX_URL, archive);
  log(`downloaded Firefox archive (${size} bytes)`);
  run('tar', ['-xf', archive, '-C', firefoxDir]);
  const firefox = join(firefoxDir, 'firefox', 'firefox');
  if (!isExecutable(firefox)) fail(`Firefox was not extracted at ${firefox}`);

  const geckoArchive = join(WORK_DIR, 'geckodriver.tar.gz');
  const geckoDir = join(WORK_DIR, 'geckodriver');
  rmSync(geckoDir, { recursive: true, force: true });
  mkdirSync(geckoDir, { recursive: true });
  const geckoSize = await download(GECKODRIVER_URL, geckoArchive);
  log(`downloaded geckodriver archive (${geckoSize} bytes)`);
  run('tar', ['-xf', geckoArchive, '-C', geckoDir]);
  const geckodriver = join(geckoDir, 'geckodriver');
  if (!isExecutable(geckodriver)) fail(`geckodriver was not extracted at ${geckodriver}`);
  chmodSync(geckodriver, 0o755);
  return { firefox, geckodriver };
}

const EDGE_BINARY_NAMES = ['microsoft-edge', 'microsoft-edge-stable'];

// msedgedriver is published per Edge build, so the driver archive URL carries
// the version string read from the installed browser.
async function installEdgeDriver() {
  const edge = findOnPath(EDGE_BINARY_NAMES);
  if (edge === null) {
    log('no Microsoft Edge binary is installed; skipping the Edge driver');
    return null;
  }
  const versionOutput = run(edge, ['--version']);
  const match = /([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/.exec(versionOutput);
  if (match === null) fail(`could not read the Microsoft Edge version from: ${versionOutput.trim()}`);
  const version = match[1];
  log(`installed Microsoft Edge ${version} at ${edge}`);
  const url = `https://msedgedriver.microsoft.com/${version}/edgedriver_linux64.zip`;
  const dir = join(WORK_DIR, 'edgedriver');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const archive = join(WORK_DIR, 'edgedriver.zip');
  const size = await download(url, archive);
  log(`downloaded msedgedriver archive (${size} bytes) from ${url}`);
  run('unzip', ['-o', '-q', archive, '-d', dir]);
  const driver = join(dir, 'msedgedriver');
  if (!isExecutable(driver)) fail(`msedgedriver was not extracted at ${driver}`);
  chmodSync(driver, 0o755);
  return { edge, driver };
}

async function main() {
  rmSync(WORK_DIR, { recursive: true, force: true });
  mkdirSync(WORK_DIR, { recursive: true });
  const chrome = await installChromeDriver();
  const firefox = await installFirefoxDriver();
  const edge = await installEdgeDriver();
  const variables = {
    OPERON_BROWSER_BIN: chrome.chrome,
    OPERON_WEBDRIVER_BIN: chrome.driver,
    OPERON_FIREFOX_BIN: firefox.firefox,
    OPERON_GECKODRIVER_BIN: firefox.geckodriver,
    ...(edge === null ? {} : { OPERON_EDGE_BIN: edge.edge, OPERON_MSEDGEDRIVER_BIN: edge.driver }),
  };
  for (const [name, value] of Object.entries(variables)) {
    log(`${name}=${value}`);
    process.stdout.write(`export ${name}=${JSON.stringify(value)}\n`);
  }
  const githubEnv = process.env.GITHUB_ENV;
  if (typeof githubEnv === 'string' && githubEnv !== '') {
    const lines = Object.entries(variables).map(([name, value]) => `${name}=${value}`).join('\n');
    appendFileSync(githubEnv, `${lines}\n`);
  }
}

await main();
