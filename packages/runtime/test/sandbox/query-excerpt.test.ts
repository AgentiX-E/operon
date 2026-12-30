import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QUERY_EXCERPT_MIN_PASSAGE_CHARS, QUERY_EXCERPT_SEPARATOR, extractRelevantExcerpt,
} from '../../dist/sandbox/index.js';

test('query excerpt constants and passthrough behaviour', () => {
  assert.equal(QUERY_EXCERPT_MIN_PASSAGE_CHARS, 80);
  assert.equal(QUERY_EXCERPT_SEPARATOR, '\n...\n');
  assert.equal(extractRelevantExcerpt('short text', 'query', 100), 'short text');
  assert.equal(extractRelevantExcerpt('any text here', 'query', 0), 'any text here');
  assert.equal(extractRelevantExcerpt('fine', '', 100), 'fine');
});

test('head cap fallback is used without usable terms, matches or space', () => {
  const text = `${'a'.repeat(50)}\n${'b'.repeat(50)}`;
  assert.equal(
    extractRelevantExcerpt(text, 'to be', 20),
    `${text.slice(0, 20)}\n[truncated ${text.length - 20} characters]`,
  );
  assert.equal(
    extractRelevantExcerpt(text, 'zzz', 20),
    `${text.slice(0, 20)}\n[truncated ${text.length - 20} characters]`,
  );
  const paragraph = 'x'.repeat(200);
  assert.equal(
    extractRelevantExcerpt(paragraph, 'xxx', 10),
    `${paragraph.slice(0, 10)}\n[truncated 190 characters]`,
  );
});

test('relevant passages are ranked, ordered by document position and budgeted', () => {
  const lead = 'intro '.repeat(20).trim();
  const low = `low detail about the capital city ${'filler '.repeat(20)}`.trim();
  const high = `The capital of Ruritania is Zenda and Zenda hosts the capital court ${'extra '.repeat(10)}`.trim();
  const text = [lead, low, high].join('\n');
  const excerpt = extractRelevantExcerpt(text, 'capital Zenda', 220);
  const blocks = excerpt.slice(0, excerpt.lastIndexOf('\n[excerpted')).split(QUERY_EXCERPT_SEPARATOR);
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0]!.includes('low detail'), 'earlier selected passage stays first');
  assert.ok(blocks[1]!.includes('Ruritania'));
  assert.match(excerpt, /\[excerpted from \d+ characters: 2 passages\]$/);
});

test('long paragraphs are windowed around the first query hit', () => {
  const body = `${'head '.repeat(40)}the hidden answer is forty two${' tail'.repeat(40)}`;
  const excerpt = extractRelevantExcerpt(body, 'answer', 140);
  assert.match(excerpt, /hidden answer/);
  assert.ok(excerpt.startsWith(''));
  assert.ok(excerpt.length > 140);
  assert.match(excerpt, /\[excerpted from \d+ characters: 1 passages\]$/);
  const squeezed = extractRelevantExcerpt(`${'head '.repeat(60)}answer${' tail'.repeat(60)}`, 'answer', 100);
  assert.ok(squeezed.indexOf('answer') !== -1);
});

test('separator cost stops selection when remaining budget is too small', () => {
  const first = `alpha ${'word '.repeat(24)}`.trim();
  const second = `beta ${'word '.repeat(24)}`.trim();
  const text = `${first}\n${second}`;
  const budget = first.length + QUERY_EXCERPT_SEPARATOR.length + 79;
  const excerpt = extractRelevantExcerpt(text, 'alpha beta', budget);
  assert.equal(excerpt.includes('beta'), false);
  assert.match(excerpt, /: 1 passages\]$/);
});

test('repeated query terms are counted once', () => {
  const first = `alpha ${'filler '.repeat(30)}`.trim();
  const second = `beta ${'more '.repeat(30)}`.trim();
  const text = `${first}\n${second}`;
  const once = extractRelevantExcerpt(text, 'alpha beta', 120);
  const repeated = extractRelevantExcerpt(text, 'alpha ALPHA beta Beta', 120);
  assert.equal(repeated, once);
});

test('query excerpt rejects malformed arguments', () => {
  assert.throws(() => extractRelevantExcerpt(5 as never, 'q', 10), /string text and query/);
  assert.throws(() => extractRelevantExcerpt('text', 5 as never, 10), /string text and query/);
  assert.throws(() => extractRelevantExcerpt('text', 'q', -1), /non-negative integer/);
  assert.throws(() => extractRelevantExcerpt('text', 'q', 1.5), /non-negative integer/);
});
