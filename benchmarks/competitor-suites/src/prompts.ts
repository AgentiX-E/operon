// System-prompt presets for the executable competitor suites.
//
// A competitor-suite arm is only reproducible when the harness prompt is part
// of the pinned configuration, so prompts are addressed by preset name and
// resolved to fixed text here. Literal text still passes through unchanged for
// ad-hoc ablations; empty input means "no system message".
//
// Preset names:
//   @tool_discipline         conservative no-call policy (baseline prompt)
//   @tool_discipline_strict  adds ask-don't-guess, honour-late-tools and
//                            finish-the-turn-without-repeating rules
//
// Nothing here is imported by a product package.

import { BFCL_TOOL_DISCIPLINE_PROMPT, BFCL_TOOL_DISCIPLINE_STRICT_PROMPT } from '../../bfcl/dist/index.js';
import { COMPETITOR_SUITE_ERRORS, CompetitorSuiteError } from './contract.js';

export const COMPETITOR_PROMPT_PRESETS = Object.freeze(['@tool_discipline', '@tool_discipline_strict'] as const);

export type CompetitorPromptPreset = (typeof COMPETITOR_PROMPT_PRESETS)[number];

const PRESET_PROMPTS: Readonly<Record<CompetitorPromptPreset, string>> = Object.freeze({
  '@tool_discipline': BFCL_TOOL_DISCIPLINE_PROMPT,
  '@tool_discipline_strict': BFCL_TOOL_DISCIPLINE_STRICT_PROMPT,
});

function isPreset(value: string): value is CompetitorPromptPreset {
  return (COMPETITOR_PROMPT_PRESETS as readonly string[]).includes(value);
}

/**
 * Resolve a system-prompt option into the text sent to the model.
 *
 * `undefined`, `null` and blank strings mean no system message (`null`).
 * A `@`-prefixed value must name a known preset; anything else is literal
 * prompt text and is returned unchanged.
 */
export function resolveCompetitorSystemPrompt(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new CompetitorSuiteError(
      COMPETITOR_SUITE_ERRORS.INPUT,
      'systemPrompt must be a string or a known preset name',
      { raw },
    );
  }
  if (raw.trim() === '') return null;
  if (raw.startsWith('@')) {
    if (!isPreset(raw)) {
      throw new CompetitorSuiteError(
        COMPETITOR_SUITE_ERRORS.INPUT,
        `unknown system-prompt preset ${raw}`,
        { presets: [...COMPETITOR_PROMPT_PRESETS] },
      );
    }
    return PRESET_PROMPTS[raw];
  }
  return raw;
}
