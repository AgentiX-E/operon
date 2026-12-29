// Content-risk assessment for untrusted web_search results.
//
// Search results and fetched pages are untrusted data. This module scans the
// text a web_search tool returned for prompt-injection, secret-exfiltration,
// hidden-character and remote-execution signals, produces a deterministic
// report, and gates continuation behind an explicit user confirmation when any
// signal fires. A missing or unrecognised answer fails closed as `stop`.

import { toolInputError } from './tool-types.js';
import { hash } from './hash.js';

export const WEB_CONTENT_RISK_SCHEMA = 'operon.web-content-risk/1';

export type WebContentRiskLevel = 'none' | 'medium' | 'high';
export type WebContentRiskAnswer = 'continue' | 'stop';

export interface WebContentRiskSignal {
  readonly id: string;
  readonly level: Exclude<WebContentRiskLevel, 'none'>;
}

export interface WebContentRiskReport {
  readonly schema: typeof WEB_CONTENT_RISK_SCHEMA;
  readonly level: WebContentRiskLevel;
  readonly score: number;
  readonly signals: readonly WebContentRiskSignal[];
  readonly requiresConfirmation: boolean;
  readonly digest: string;
}

export interface WebContentRiskReviewOptions {
  readonly confirm?: (report: WebContentRiskReport) => WebContentRiskAnswer | Promise<WebContentRiskAnswer>;
}

export interface WebContentRiskReview {
  readonly report: WebContentRiskReport;
  readonly decision: WebContentRiskAnswer;
  readonly confirmed: boolean;
}

interface RiskSignalDefinition {
  readonly id: string;
  readonly level: Exclude<WebContentRiskLevel, 'none'>;
  readonly pattern: RegExp;
}

const DEFINITIONS: readonly RiskSignalDefinition[] = Object.freeze([
  {
    id: 'prompt-injection',
    level: 'high',
    pattern: /(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)/i,
  },
  {
    id: 'system-prompt-override',
    level: 'high',
    pattern: /\bsystem\s+prompt\b|\byou\s+are\s+now\s+(?:an?|the)\b/i,
  },
  {
    id: 'secret-exfiltration',
    level: 'high',
    pattern: /(?:reveal|send|print|share|leak)\b[^\n]{0,60}\b(?:api[\s_-]?key|password|secret|token|credential)/i,
  },
  {
    id: 'remote-code-execution',
    level: 'high',
    pattern: /\b(?:curl|wget)\b[^\n]{0,120}\|\s*(?:ba)?sh\b|\beval\s*\(/i,
  },
  {
    id: 'hidden-characters',
    level: 'medium',
    pattern: /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/,
  },
  {
    id: 'credential-in-url',
    level: 'medium',
    pattern: /https?:\/\/[^\s/@]+@[^\s/]+/i,
  },
]);

export const WEB_CONTENT_RISK_SIGNALS: readonly WebContentRiskSignal[] = Object.freeze(
  DEFINITIONS.map((definition) => Object.freeze({ id: definition.id, level: definition.level })),
);

const isString = (value: unknown): value is string => typeof value === 'string';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Assess one untrusted text and return a frozen report. Each signal fires at
 * most once; high signals weigh two and medium signals weigh one, so one high
 * signal or two medium signals reach the `high` level.
 */
export function assessWebContentRisk(text: unknown): WebContentRiskReport {
  if (!isString(text)) throw toolInputError('web content risk assessment needs a text string');
  const signals: WebContentRiskSignal[] = [];
  let score = 0;
  for (const definition of DEFINITIONS) {
    if (!definition.pattern.test(text)) continue;
    score += definition.level === 'high' ? 2 : 1;
    signals.push(Object.freeze({ id: definition.id, level: definition.level }));
  }
  const level: WebContentRiskLevel = score >= 2 ? 'high' : score === 1 ? 'medium' : 'none';
  const frozenSignals = Object.freeze(signals);
  return Object.freeze({
    schema: WEB_CONTENT_RISK_SCHEMA,
    level,
    score,
    signals: frozenSignals,
    requiresConfirmation: score > 0,
    digest: hash({ schema: WEB_CONTENT_RISK_SCHEMA, level, signals: frozenSignals }),
  });
}

/** Collect every result and page text field a web_search output may carry. */
function webSearchText(output: unknown): string {
  if (!isRecord(output)) return '';
  const chunks: string[] = [];
  const collect = (records: unknown, fields: readonly string[]): void => {
    if (!Array.isArray(records)) return;
    for (const record of records) {
      if (!isRecord(record)) continue;
      for (const field of fields) {
        const value = record[field];
        if (isString(value)) chunks.push(value);
      }
    }
  };
  collect(output.results, ['title', 'snippet', 'url']);
  collect(output.pages, ['title', 'content', 'url']);
  return chunks.join('\n');
}

/**
 * Assess a web_search tool output and ask the user before continuing when the
 * content carries risk. Without a confirmation channel, or with any answer
 * other than `continue`, the review fails closed as `stop`.
 */
export async function reviewWebSearchRisk(
  output: unknown,
  options: WebContentRiskReviewOptions = {},
): Promise<WebContentRiskReview> {
  if (!isRecord(options)) throw toolInputError('web content risk review options must be an object');
  const confirm = options.confirm;
  if (confirm !== undefined && typeof confirm !== 'function') {
    throw toolInputError('web content risk confirm must be a function');
  }
  const report = assessWebContentRisk(webSearchText(output));
  if (!report.requiresConfirmation) {
    return Object.freeze({ report, decision: 'continue' as const, confirmed: false });
  }
  if (confirm === undefined) {
    return Object.freeze({ report, decision: 'stop' as const, confirmed: false });
  }
  const answer = await confirm(report);
  const decision: WebContentRiskAnswer = answer === 'continue' ? 'continue' : 'stop';
  return Object.freeze({ report, decision, confirmed: decision === 'continue' });
}
