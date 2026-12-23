import test from 'node:test';
import assert from 'node:assert/strict';
import {
  API_SKILL_ERRORS,
  BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH,
  MemoryAPI_rec_sum,
  createBfclWorld,
  evaluateBfclAgentic,
  pyStr,
  standardizeAgenticText,
} from '../dist/index.js';

const isInput = (error: unknown): boolean =>
  (error as { code?: string }).code === API_SKILL_ERRORS.INPUT;

test('MemoryAPI_rec_sum mirrors the upstream append, retrieve and clear round trip', () => {
  assert.equal(BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH, 10000);
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_rec_sum'] });
  assert.deepEqual(world.state(), { MemoryAPI_rec_sum: { memory: '' } });
  assert.equal(
    world.executeOne('memory_retrieve()'),
    '{"error": "Memory is empty."}',
  );
  assert.equal(
    world.executeOne('memory_append("alpha")'),
    '{"status": "Memory appended."}',
  );
  assert.equal(
    world.executeOne('memory_append(" beta")'),
    '{"status": "Memory appended."}',
  );
  assert.equal(
    world.executeOne('memory_retrieve()'),
    '{"memory_content": "alpha beta"}',
  );
  assert.equal(
    world.executeOne('memory_clear()'),
    '{"status": "Short term memory cleared."}',
  );
  assert.deepEqual(world.state(), { MemoryAPI_rec_sum: { memory: '' } });
  assert.equal(world.executeOne('memory_retrieve()'), '{"error": "Memory is empty."}');
  // Python `''.replace('', '-')` inserts the replacement once on an empty text.
  assert.equal(world.executeOne('memory_replace("", "-")'), '{"status": "Memory updated."}');
  assert.deepEqual(world.state(), { MemoryAPI_rec_sum: { memory: '-' } });
});

test('MemoryAPI_rec_sum mirrors update, replace and their length ceilings', () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_rec_sum'] });
  const over = 'x'.repeat(BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH + 1);
  const exactly = 'y'.repeat(BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH);
  assert.equal(
    world.executeOne(`memory_update("${over}")`),
    '{"error": "Entry will be too long after updating. Please shorten the entry to less than 10000 characters."}',
  );
  assert.equal(world.executeOne('memory_retrieve()'), '{"error": "Memory is empty."}');
  assert.equal(
    world.executeOne(`memory_update("${exactly}")`),
    '{"status": "Memory updated."}',
  );
  assert.equal(world.state().MemoryAPI_rec_sum!.memory, exactly);
  assert.equal(
    world.executeOne(`memory_append("z")`),
    '{"error": "Entry will be too long after appending. Please shorten the entry to less than 10000 characters."}',
  );
  assert.equal(world.state().MemoryAPI_rec_sum!.memory, exactly);

  const small = createBfclWorld({ involvedClasses: ['MemoryAPI_rec_sum'] });
  assert.equal(
    small.executeOne('memory_append("one two one")'),
    '{"status": "Memory appended."}',
  );
  assert.equal(
    small.executeOne('memory_replace("missing", "x")'),
    `{"error": "Text 'missing' not found in memory."}`,
  );
  assert.equal(
    small.executeOne(`memory_replace("one", "${over}")`),
    '{"error": "Entry will be too long after replacing. Please shorten the entry to less than 10000 characters."}',
  );
  assert.equal(small.executeOne('memory_replace("one", "1")'), '{"status": "Memory updated."}');
  assert.equal(small.state().MemoryAPI_rec_sum!.memory, '1 two 1');
  assert.equal(small.executeOne('memory_replace("", "-")'), '{"status": "Memory updated."}');
  assert.equal(small.state().MemoryAPI_rec_sum!.memory, '-1- -t-w-o- -1-');
  assert.equal(small.executeOne('memory_update("")'), '{"status": "Memory updated."}');
  assert.equal(small.executeOne('memory_retrieve()'), '{"error": "Memory is empty."}');
});

test('MemoryAPI_rec_sum counts Unicode code points and coerces arguments with Python str()', () => {
  const world = createBfclWorld({ involvedClasses: ['MemoryAPI_rec_sum'] });
  const emoji = '😀'.repeat(BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH);
  assert.equal(emoji.length, 2 * BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH);
  assert.equal(
    world.executeOne(`memory_update("${emoji}")`),
    '{"status": "Memory updated."}',
  );
  assert.equal(
    world.executeOne('memory_append("😀")'),
    '{"error": "Entry will be too long after appending. Please shorten the entry to less than 10000 characters."}',
  );
  assert.equal(
    world.executeOne('memory_replace("😀", "")'),
    '{"status": "Memory updated."}',
  );
  assert.equal(world.executeOne('memory_retrieve()'), '{"error": "Memory is empty."}');

  const coerced = new MemoryAPI_rec_sum();
  coerced._loadScenario({ memory: 'seed' });
  assert.equal(coerced.invoke('memory_append', [123], {}), '{"status": "Memory appended."}');
  assert.equal(coerced.invoke('memory_append', [true], {}), '{"status": "Memory appended."}');
  assert.equal(coerced.invoke('memory_update', [], { text: pyStr({ a: 1 }) }),
    '{"status": "Memory updated."}');
  assert.equal(coerced.memory, "{'a': 1}");
  assert.equal(
    coerced.invoke('memory_append', [], {}),
    "Error during execution: MemoryAPI_rec_sum.memory_append() missing 1 required positional argument: 'text'",
  );
});

test('standardizeAgenticText removes upstream punctuation and folds case and quotes', () => {
  assert.equal(standardizeAgenticText("April 1, 2024. It's (fine)*^"), 'april 1 2024 it"s fine');
  assert.equal(standardizeAgenticText('a-b_c/d\\e'), 'abcd\\e');
  assert.equal(standardizeAgenticText('  Mixed CASE  '), '  mixed case  ');
});

test('evaluateBfclAgentic mirrors the upstream containment and word-boundary rules', () => {
  const found = evaluateBfclAgentic({ modelResponse: "The answer is {'answer': 'Seattle'}!", possibleAnswers: ['seattle'] });
  assert.deepEqual(found, {
    schema: 'operon.apiskill.bfcl-agentic/v1', valid: true, errorType: null, errors: [],
  });
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'It is April 1 2024.', possibleAnswers: ['April 1, 2024'] }).valid,
    true,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'concatenate', possibleAnswers: ['cat'] }).valid,
    false,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'a cat sat', possibleAnswers: ['cat'] }).valid,
    true,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'the answer is 35.', possibleAnswers: ['35'] }).valid,
    true,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'the answer is 150.', possibleAnswers: ['35', '15'] }).valid,
    false,
  );
  const missing = evaluateBfclAgentic({ modelResponse: 'I do not know', possibleAnswers: ['strawberry matcha'] });
  assert.equal(missing.valid, false);
  assert.equal(missing.errorType, 'agentic:answer_not_found');
  assert.deepEqual(missing.errors, ['None of the expected answers were found in the model response.']);
  assert.deepEqual(missing.details, {
    modelResponse: 'I do not know',
    possibleAnswers: ['strawberry matcha'],
    standardizedModelResponse: 'i do not know',
    standardizedPossibleAnswers: ['strawberry matcha'],
  });
});

test('evaluateBfclAgentic handles list responses, non-string responses and Unicode boundaries', () => {
  assert.equal(
    evaluateBfclAgentic({ modelResponse: ["{'answer': 'Michael', 'context': 'name'}"], possibleAnswers: ['Michael'] }).valid,
    true,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 35, possibleAnswers: ['35'] }).valid,
    true,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: { answer: 'Seattle' }, possibleAnswers: ['Seattle'] }).valid,
    true,
  );
  // Python's `\b` treats CJK characters as word characters, so an answer that
  // is adjacent to another CJK character has no boundary and does not match.
  assert.equal(
    evaluateBfclAgentic({ modelResponse: '一只猫', possibleAnswers: ['猫'] }).valid,
    false,
  );
  assert.equal(
    evaluateBfclAgentic({ modelResponse: 'a 猫 b', possibleAnswers: ['猫'] }).valid,
    true,
  );
  // An empty answer standardizes to `\b\b`: it matches any response that has a
  // word boundary and misses one that has none.
  assert.equal(evaluateBfclAgentic({ modelResponse: 'abc', possibleAnswers: [''] }).valid, true);
  assert.equal(evaluateBfclAgentic({ modelResponse: '!!!', possibleAnswers: [''] }).valid, false);
  assert.equal(evaluateBfclAgentic({ modelResponse: '', possibleAnswers: [''] }).valid, false);
});

test('evaluateBfclAgentic validates its inputs and fails closed on malformed shapes', () => {
  for (const input of [undefined, null, 'x', 5, []]) {
    assert.throws(() => evaluateBfclAgentic(input), isInput);
  }
  assert.throws(() => evaluateBfclAgentic({ modelResponse: 'x' }), /possibleAnswers/);
  assert.throws(() => evaluateBfclAgentic({ modelResponse: 'x', possibleAnswers: 'Seattle' }), /possibleAnswers/);
  assert.throws(() => evaluateBfclAgentic({ modelResponse: 'x', possibleAnswers: ['ok', 5] }), /possibleAnswers/);
  assert.throws(() => evaluateBfclAgentic({ modelResponse: [], possibleAnswers: ['x'] }), /modelResponse/);
});
