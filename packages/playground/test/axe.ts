// Automated accessibility rule scan for the shell end-to-end tests.
//
// axe-core is a dev-only dependency: its browser bundle is read from
// node_modules, injected into the real page and run against the WCAG 2.2 A/AA
// tags plus best-practice rules. The scan complements — it does not replace —
// the real Chromium accessibility-tree assertions in shell.test.mjs and
// review-shell.test.mjs: automated rules cover only part of WCAG, so the
// manual and assistive-technology checklist in the operon docs stays part of
// the acceptance gate.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Browser } from '../../../scripts/test-support/browser.ts';

const require = createRequire(import.meta.url);
const AXE_PATH = require.resolve('axe-core/axe.min.js');
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice'];

export interface AxeViolation {
  id: string;
  impact: string | null;
  targets: string[];
}

export interface AxeReport {
  violations: AxeViolation[];
  undecidedContrast: string[];
  passes: number;
}

/** Inject the axe-core browser bundle into the current page. */
export async function injectAxe(browser: Browser): Promise<void> {
  await browser.evaluate(readFileSync(AXE_PATH, 'utf8'));
}

/**
 * Run axe on the current document. Violations are reduced to id, impact and
 * targets so an assertion failure names the rule and the element; colour
 * contrast nodes axe could not decide are returned separately so a test can
 * demand they be empty instead of silently ignoring them.
 */
export function runAxe(browser: Browser): Promise<AxeReport> {
  return browser.evaluate<AxeReport>(`axe.run(document, { runOnly: { type: 'tag', values: ${JSON.stringify(AXE_TAGS)} } }).then((report) => ({
    violations: report.violations.map((rule) => ({
      id: rule.id,
      impact: rule.impact,
      targets: rule.nodes.map((node) => node.target.join(' ')),
    })),
    undecidedContrast: report.incomplete
      .filter((rule) => rule.id === 'color-contrast')
      .flatMap((rule) => rule.nodes.map((node) => node.target.join(' '))),
    passes: report.passes.length,
  }))`);
}
