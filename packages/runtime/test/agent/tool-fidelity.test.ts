import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TOOL_VALUE_REPAIR_MIN_LENGTH, createToolValueLedger,
} from '../../dist/agent/index.js';

test('value ledger constants default to an 8 character floor', () => {
  assert.equal(TOOL_VALUE_REPAIR_MIN_LENGTH, 8);
});

test('value ledger validates its options', () => {
  assert.throws(() => createToolValueLedger(null), /tool value ledger options must be an object/);
  assert.throws(() => createToolValueLedger([]), /tool value ledger options must be an object/);
  assert.throws(() => createToolValueLedger({ minLength: 0 }), /minLength must be a positive integer/);
  assert.throws(() => createToolValueLedger({ minLength: 2.5 }), /minLength must be a positive integer/);
  assert.throws(() => createToolValueLedger({ minLength: '8' }), /minLength must be a positive integer/);
  assert.equal(createToolValueLedger().observe('short'), 0);
  assert.equal(createToolValueLedger({}).observe('short'), 0);
  assert.equal(createToolValueLedger({ minLength: 3 }).observe('abc'), 1);
  assert.throws(() => createToolValueLedger({ minLength: -1 }), /minLength must be a positive integer/);
});

test('value ledger observes strings inside JSON results and bare text, ignoring short ones', () => {
  const ledger = createToolValueLedger();
  const added = ledger.observe(JSON.stringify({
    file_content: 'Line one\nLine two\nLine three',
    count: 3,
    nested: ['deep value here', { note: 'ok' }],
  }));
  assert.equal(added, 2, 'the note is shorter than the floor and is skipped');
  assert.equal(ledger.observe(JSON.stringify({ file_content: 'Line one\nLine two\nLine three' })), 0);
  assert.equal(ledger.observe('a bare plain text result'), 1);
  assert.equal(ledger.observe(42), 0);
  assert.deepEqual(ledger.stats(), { observed: 4, recorded: 3, matched: 0, repaired: 0 });
});

test('value ledger repairs whitespace and case drift, but leaves exact and ambiguous values alone', () => {
  const ledger = createToolValueLedger();
  ledger.observe(JSON.stringify({ content: 'Line one\nLine two\nLine three' }));

  const exact = ledger.match('Line one\nLine two\nLine three');
  assert.equal(exact, null, 'an exact value needs no repair');
  assert.equal(ledger.match('Line one   Line two\tLine three'), 'Line one\nLine two\nLine three');
  assert.equal(ledger.match('LINE ONE LINE TWO LINE THREE'), 'Line one\nLine two\nLine three');
  assert.equal(ledger.match('Line one Line two'), null, 'a different word count is not repaired');

  ledger.observe(JSON.stringify({ content: 'Line one\nLine two\nLine three ' }));
  assert.equal(ledger.match('line one   line two\nline three'), null, 'two near values are ambiguous');
  assert.deepEqual(ledger.stats(), { observed: 2, recorded: 2, matched: 2, repaired: 0 });
});

test('value ledger repairs reordered free text but never JSON-shaped values', () => {
  const ledger = createToolValueLedger();
  ledger.observe(JSON.stringify({
    tweet: 'Initial report content More unsorted data Unsorted data',
    payload: '{"experiment": "Apollo Test", "result": "Success"}',
  }));

  assert.equal(
    ledger.match('Initial report content\nUnsorted data\nMore unsorted data'),
    'Initial report content More unsorted data Unsorted data',
  );
  assert.equal(
    ledger.match('{"result": "Success", "experiment": "Apollo Test"}'),
    null,
    'JSON-shaped text is only repaired through whitespace and case',
  );
  assert.equal(ledger.match('beta alpha gamma delta'), null, 'unknown words are never repaired');
  assert.equal(ledger.match('["x", "y", "z"]'), null, 'array-shaped text never takes the reordered path');
  assert.equal(ledger.match('abcdefgh'), null, 'a single long word never takes the reordered path');
});

test('value ledger repairText rewrites quoted call arguments and preserves the rest', () => {
  const ledger = createToolValueLedger({ minLength: 6 });
  ledger.observe(JSON.stringify({ file_content: 'Line one\nLine two\nLine three' }));

  const call = "write_file('notes.txt', 'Line one Line two Line three', true)";
  assert.equal(
    ledger.repairText(call),
    "write_file('notes.txt', 'Line one\\nLine two\\nLine three', true)",
  );
  const doubleQuoted = 'write_file("notes.txt", "line one line two\\tline three")';
  assert.equal(
    ledger.repairText(doubleQuoted),
    'write_file("notes.txt", \'Line one\\nLine two\\nLine three\')',
  );
  const untouched = "write_file('other.txt', 'unrelated content here')";
  assert.equal(ledger.repairText(untouched), untouched);
  assert.equal(ledger.repairText('no_quotes_here(1)'), 'no_quotes_here(1)');
  assert.equal(ledger.repairText("broken('open"), "broken('open", 'an unterminated literal stays verbatim');
  assert.equal(ledger.repairText("escaped('a\\'b', 2)"), "escaped('a\\'b', 2)");
  assert.equal(ledger.repairText('row("a\\\\b")'), 'row("a\\\\b")');
  assert.equal(ledger.repairText("f('a\\qb')"), "f('a\\qb')", 'an unknown escape stays literal');
  assert.deepEqual(ledger.stats(), { observed: 1, recorded: 1, matched: 2, repaired: 2 });
});

test('value ledger escapes control characters and quotes on both sides of a repair', () => {
  const ledger = createToolValueLedger({ minLength: 6 });
  ledger.observe(JSON.stringify({
    quoted: "O'Brien\tvalue line", path: 'C:\\temp\\file name', lines: 'alpha\rbeta gamma',
  }));
  assert.equal(ledger.repairText("f('o\\'brien value line')"), "f('O\\'Brien\\tvalue line')");
  assert.equal(ledger.repairText("f('c:\\\\temp\\\\file name')"), "f('C:\\\\temp\\\\file name')");
  assert.equal(ledger.repairText("f('alpha beta gamma')"), "f('alpha\\rbeta gamma')");
  assert.equal(ledger.repairText("f('alpha\\nbeta gamma')"), "f('alpha\\rbeta gamma')");
});

test('value ledger reset clears values and counters', () => {
  const ledger = createToolValueLedger({ minLength: 6 });
  ledger.observe(JSON.stringify({ content: 'Line one\nLine two' }));
  assert.equal(ledger.match('line one line two'), 'Line one\nLine two');
  ledger.reset();
  assert.deepEqual(ledger.stats(), { observed: 0, recorded: 0, matched: 0, repaired: 0 });
  assert.equal(ledger.match('line one line two'), null);
});
