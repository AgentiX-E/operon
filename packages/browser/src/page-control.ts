// @agentix-e/operon-browser/page-control -- optional page-control capability.
//
// This entry drives an external browser (CDP or W3C WebDriver) from a Node
// process. It is not the browser-side Operon runtime; that lives on the main
// `@agentix-e/operon-browser` entry. Use this capability only when a host
// needs to operate a separate browser from outside.
//
// Runtime:  createBrowserRuntime, browserObservationDigest, verifyBrowserTrace
// CDP:      createCdpBrowserProvider, createCdpPageSession, createCdpClient,
//           handleCdpMessage, buildObservationNodes
// Launch:   findBrowserExecutable, launchBrowserProcess, browserArgs,
//           BROWSER_BINARY_NAMES
// Errors:   BrowserError, BROWSER_ERRORS, BROWSER_PROVIDER_CONTRACT

export { BrowserError, BROWSER_ERRORS, toBrowserError } from './errors.js';
export { BROWSER_TRACE_GENESIS } from './hash.js';
export {
  BROWSER_PROVIDER_CONTRACT, BROWSER_SNAPSHOT_SCHEMA, BROWSER_ACTIONS, BROWSER_KEYS,
  BROWSER_LIMITS, BROWSER_SCREENSHOT_SCHEMA, BROWSER_SCREENSHOT_MIMES,
} from '@agentix-e/operon-specs';
export type {
  BrowserScreenshot, BrowserScreenshotMime, BrowserScreenshotAction,
} from '@agentix-e/operon-specs';
export {
  createBrowserRuntime, browserObservationDigest, verifyBrowserTrace,
} from './runtime.js';
export type {
  BrowserRuntimeOptions, BrowserRunner, BrowserRuntime, BrowserTraceEntry, BrowserTraceReport,
  BrowserObserved, BrowserActed, BrowserStats,
} from './runtime.js';
export {
  handleCdpMessage, createCdpClient, buildObservationNodes, createCdpPageSession,
  createCdpBrowserProvider,
} from './cdp.js';
export type {
  CdpClient, CdpTransport, CdpSocket, CdpPendingCall, CdpPageSessionOptions, ObservationNodes,
  CdpBrowserProvider, CdpBrowserProviderOptions,
} from './cdp.js';
export {
  createWebDriverBrowserProvider, WEBDRIVER_SNAPSHOT_SCRIPT,
} from './webdriver.js';
export type {
  WebDriverBrowserProvider, WebDriverBrowserProviderOptions,
} from './webdriver.js';
export {
  findBrowserExecutable, browserArgs, launchBrowserProcess, BROWSER_BINARY_NAMES, FIREFOX_BINARY_NAMES,
  EDGE_BINARY_NAMES,
  findWebDriverExecutable, launchWebDriverProcess, WEBDRIVER_DRIVER_NAMES,
} from './launch.js';
export type {
  FindBrowserOptions, BrowserArgsOptions, BrowserLaunchOptions, LaunchedBrowser,
  FindWebDriverOptions, WebDriverLaunchOptions, LaunchedWebDriver,
} from './launch.js';
