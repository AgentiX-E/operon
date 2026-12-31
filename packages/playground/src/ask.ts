// Ask panel: an `on_interrupt` question becomes one closed, accessible view.
//
// The playground never invents options: the rows come from the shared
// `presentationRows` helper in `@agentix-e/operon-specs`, which keeps stored
// options first (recommended label decorated) and appends exactly one derived
// `Other` row that accepts free text. `validateAskAnswer` mirrors the answer
// contract (`freeText` is stand-alone and bounded) before anything is posted,
// and `buildAskTree` produces a data-only render tree whose every tag and
// attribute is on the `render.ts` allowlist.

import {
  ASK_FREE_TEXT, ASK_POLICIES, OTHER_ROW, OTHER_VALUE, freeTextProblem, presentationRows,
} from '@agentix-e/operon-specs';
import { PLAYGROUND_ERRORS, fail } from './errors.js';
import { isNonEmptyString, isPlainObject, isUnknownArray } from './guards.js';
import { digest } from './hash.js';
import type { RenderElement, RenderNode, RenderText } from './types.js';

export const ASK_OPTION_MIN = 2;
export const ASK_OPTION_MAX = 4;

export interface AskPanelRow {
  kind: 'option' | 'other';
  label: string;
  value: string;
  recommended: boolean;
  freeText: boolean;
  description?: string;
  header?: string;
}

export interface AskPanel {
  questionId: string;
  questionHash: string | null;
  slots: readonly string[];
  policy: string;
  blocking: boolean;
  irreversible: boolean;
  rows: readonly AskPanelRow[];
  maxFreeTextChars: number;
  digest: string;
}

export type AskAnswerCheck =
  | { ok: true; body: { optionValue: string } | { freeText: string } }
  | { ok: false; code: 'E_ASK_MISSING_REQUIRED' | 'E_ASK_FREE_TEXT_INVALID'; reason: string };

export interface AskTreeOptions {
  heading?: string;
  selected?: string | null;
  focus?: 'options' | 'freeText' | 'submit' | null;
}

function textNode(value: string): RenderText {
  return Object.freeze({ kind: 'text', text: value });
}

function element(
  tag: string,
  attrs: Record<string, string>,
  children: readonly RenderNode[],
): RenderElement {
  return Object.freeze({
    kind: 'element',
    tag,
    attrs: Object.freeze(attrs),
    children: Object.freeze(children),
  });
}

function readQuestion(question: unknown): Record<string, unknown> {
  if (!isPlainObject(question)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'an ask question must be an object');
  }
  if (!isNonEmptyString(question.questionId)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'an ask question needs a questionId');
  }
  if (question.options !== undefined && !isUnknownArray(question.options)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'question options must be an array');
  }
  return question;
}

/** Build the closed panel model for one `on_interrupt` question. */
export function buildAskPanel(question: unknown): AskPanel {
  const record = readQuestion(question);
  if (!Array.isArray(record.options)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'an ask question needs an options array');
  }
  if (record.options.length < ASK_OPTION_MIN || record.options.length > ASK_OPTION_MAX) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'an ask question carries 2..4 options');
  }
  let rows: readonly AskPanelRow[];
  try {
    rows = presentationRows(record as { readonly options: ReadonlyArray<Record<string, unknown>> })
      .map((row): AskPanelRow => {
        const base: AskPanelRow = {
          kind: row.kind,
          label: row.label,
          value: row.value,
          recommended: row.recommended,
          freeText: row.kind === 'other',
        };
        const withFields = {
          ...base,
          ...('description' in row && row.description !== undefined ? { description: row.description } : {}),
          ...('header' in row && row.header !== undefined ? { header: row.header } : {}),
        };
        return Object.freeze(withFields);
      });
  } catch (error) {
    fail(PLAYGROUND_ERRORS.ANSWER, error instanceof Error ? error.message : 'question options are invalid');
  }
  let slots: string[] = [];
  if (record.slots !== undefined) {
    if (!isUnknownArray(record.slots) || !record.slots.every((slot) => isNonEmptyString(slot))) {
      fail(PLAYGROUND_ERRORS.ANSWER, 'question slots must be an array of non-empty strings');
    }
    slots = [...record.slots];
  }
  const policy = typeof record.defaultPolicy === 'string' && (ASK_POLICIES as readonly string[]).includes(record.defaultPolicy)
    ? record.defaultPolicy
    : 'suspend-for-human';
  return Object.freeze({
    questionId: record.questionId as string,
    questionHash: typeof record.questionHash === 'string' ? record.questionHash : null,
    slots: Object.freeze(slots),
    policy,
    blocking: record.blocking === true,
    irreversible: record.irreversible === true,
    rows: Object.freeze(rows),
    maxFreeTextChars: ASK_FREE_TEXT.maxChars,
    digest: digest(rows),
  });
}

/** Check one answer before it is posted: exactly one option or a bounded free text. */
export function validateAskAnswer(panel: AskPanel, input: unknown): AskAnswerCheck {
  if (!isPlainObject(panel) || !isNonEmptyString(panel.questionId) || !Array.isArray(panel.rows)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'validateAskAnswer needs a panel from buildAskPanel');
  }
  if (!isPlainObject(input)) {
    return { ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'answer-not-object' };
  }
  const hasOption = input.optionValue !== undefined;
  const hasFreeText = input.freeText !== undefined;
  if (hasOption && hasFreeText) {
    return { ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: 'stand-alone' };
  }
  if (!hasOption && !hasFreeText) {
    return { ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'no-answer' };
  }
  if (hasOption) {
    if (typeof input.optionValue !== 'string') {
      return { ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'option-not-string' };
    }
    if (input.optionValue === OTHER_VALUE) {
      return { ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'other-needs-free-text' };
    }
    const known = panel.rows.some((row) => row.kind === 'option' && row.value === input.optionValue);
    if (!known) return { ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'unknown-option' };
    return { ok: true, body: { optionValue: input.optionValue } };
  }
  const problem = freeTextProblem(input.freeText, panel.maxFreeTextChars);
  if (problem !== null) {
    return { ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: problem };
  }
  return { ok: true, body: { freeText: input.freeText as string } };
}

/** Render the panel as a data-only tree; every tag and attribute is allowlisted. */
export function buildAskTree(panel: AskPanel, options: AskTreeOptions = {}): RenderElement {
  if (!isPlainObject(panel) || !isNonEmptyString(panel.questionId) || !Array.isArray(panel.rows)) {
    fail(PLAYGROUND_ERRORS.ANSWER, 'buildAskTree needs a panel from buildAskPanel');
  }
  const heading = isNonEmptyString(options.heading) ? options.heading : 'Question';
  const selected = typeof options.selected === 'string' ? options.selected : null;
  const focus = options.focus ?? null;
  const rows: RenderNode[] = panel.rows.map((row) => element(
    'li',
    {
      role: 'option',
      'aria-selected': selected === row.value ? 'true' : 'false',
      'data-ask-row': row.value,
      'data-ask-kind': row.kind,
      'data-ask-recommended': row.recommended ? 'true' : 'false',
    },
    [
      element('span', {}, [textNode(row.kind === 'other' ? OTHER_ROW.displayLabel : row.label)]),
      ...(row.description === undefined
        ? []
        : [element('span', { 'data-ask-description': 'true' }, [textNode(row.description)])]),
    ],
  ));
  const list = element(
    'ul',
    {
      role: 'listbox',
      'aria-label': heading,
      'data-ask-options': panel.questionId,
      ...(focus === 'options' ? { tabindex: '0' } : {}),
    },
    rows,
  );
  const freeText = element(
    'textarea',
    {
      'aria-label': 'Other answer (free text)',
      'data-ask-free-text': panel.questionId,
      id: `ask-${panel.questionId}-other`,
      ...(focus === 'freeText' ? { tabindex: '0' } : {}),
    },
    [],
  );
  const submit = element(
    'button',
    {
      type: 'button',
      'aria-label': 'Submit answer',
      'data-ask-submit': panel.questionId,
      ...(focus === 'submit' ? { tabindex: '0' } : {}),
    },
    [textNode('Submit')],
  );
  return element(
    'section',
    {
      role: 'region',
      'aria-label': heading,
      'data-ask-question': panel.questionId,
      'data-ask-policy': panel.policy,
      'data-ask-blocking': panel.blocking ? 'true' : 'false',
    },
    [element('h2', {}, [textNode(heading)]), list, freeText, submit],
  );
}
