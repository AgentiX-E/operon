import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, resolveCompetitorSystemPrompt } from '../dist/index.js';

const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
  } catch (error) {
    return error instanceof CompetitorSuiteError ? error.code : null;
  }
  return null;
};

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

test('resolveCompetitorSystemPrompt maps empty input to no system message', () => {
  assert.equal(resolveCompetitorSystemPrompt(undefined), null);
  assert.equal(resolveCompetitorSystemPrompt(null), null);
  assert.equal(resolveCompetitorSystemPrompt(''), null);
  assert.equal(resolveCompetitorSystemPrompt('   \n\t'), null);
});

test('resolveCompetitorSystemPrompt resolves pinned presets by name', () => {
  const discipline = resolveCompetitorSystemPrompt('@tool_discipline');
  const strict = resolveCompetitorSystemPrompt('@tool_discipline_strict');
  assert.equal(typeof discipline, 'string');
  assert.equal(typeof strict, 'string');
  assert.notEqual(discipline, strict);
  // Pinned prompt hashes: a wording change must be deliberate and re-pinned.
  assert.equal(sha256(discipline!), '9b4e6b16d98d2cc035ee982ae212ca0bc15af1544cbe3a2cb979f38690087e1e');
  assert.match(strict!, /Never guess a value for a required parameter/);
  assert.match(strict!, /New tools can appear later in the conversation/);
  assert.match(strict!, /Do not repeat a call that already succeeded/);
  assert.doesNotMatch(strict!, /^\s|\s$/);
});

test('resolveCompetitorSystemPrompt passes literal prompt text through unchanged', () => {
  const text = 'Call a function when needed.';
  assert.equal(resolveCompetitorSystemPrompt(text), text);
});

test('resolveCompetitorSystemPrompt rejects unknown presets and non-strings', () => {
  assert.equal(codeOf(() => resolveCompetitorSystemPrompt('@unknown_preset')), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => resolveCompetitorSystemPrompt(42)), COMPETITOR_SUITE_ERRORS.INPUT);
  assert.equal(codeOf(() => resolveCompetitorSystemPrompt({ text: 'x' })), COMPETITOR_SUITE_ERRORS.INPUT);
});
