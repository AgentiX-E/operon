import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BFCL_EVIDENCE_LEDGER_DEFAULTS, chunkEvidenceText, createBfclEvidenceLedger, evidenceQueryTerms,
  parseBfclToolPayload, scoreEvidenceText,
} from '../dist/bfcl-web-search-ledger.js';

const searchPayload = (hits: unknown): string => JSON.stringify(hits);
const fetchPayload = (content: string): string => JSON.stringify({ content });

test('evidenceQueryTerms keeps distinct question terms and drops stopwords and short tokens', () => {
  const terms = evidenceQueryTerms('What is the population of the city of Paris in 2024, Paris?');
  assert.deepEqual(terms, ['population', 'city', 'paris', '2024']);
  assert.deepEqual(scoreEvidenceText(terms, 'Paris had a population of 2.1 million in 2024.'), 3);
  assert.deepEqual(scoreEvidenceText(terms, 'nothing relevant'), 0);
});

test('chunkEvidenceText splits paragraphs, sentences and oversized sentences', () => {
  assert.deepEqual(chunkEvidenceText('  \n\nshort paragraph\n\n', 40), ['short paragraph']);
  assert.deepEqual(
    chunkEvidenceText('One sentence here. Two sentences here. Three is long enough to split.', 42),
    ['One sentence here. Two sentences here.', 'Three is long enough to split.'],
  );
  const longSentence = `${'a'.repeat(50)}.`;
  assert.deepEqual(chunkEvidenceText(`Lead sentence. ${longSentence}`, 20), [
    'Lead sentence.', 'a'.repeat(20),
  ]);
  assert.deepEqual(
    chunkEvidenceText(`Lead sentence. ${'b'.repeat(15)} tail words here.`, 20),
    ['Lead sentence.', 'bbbbbbbbbbbbbbb tail'],
  );
});

test('createBfclEvidenceLedger validates its closed options', () => {
  assert.throws(() => createBfclEvidenceLedger(null), /needs an options object/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', bogus: 1 }), /unknown ledger option bogus/);
  assert.throws(() => createBfclEvidenceLedger({ question: 7 }), /ledger question must be a string/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxEntries: 0 }), /maxEntries/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxEntries: 65 }), /maxEntries/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxEntryChars: 1.5 }), /maxEntryChars/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxChunksPerFetch: '2' }), /maxChunksPerFetch/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxSearchHits: 21 }), /maxSearchHits/);
  assert.throws(() => createBfclEvidenceLedger({ question: 'q', maxChars: 15 }), /maxChars/);
  const defaults = createBfclEvidenceLedger({ question: 'q' });
  assert.equal(defaults.size, 0);
  assert.deepEqual(defaults.entries(), []);
  assert.equal(defaults.render(), '');
  assert.deepEqual(BFCL_EVIDENCE_LEDGER_DEFAULTS, {
    maxEntries: 24, maxEntryChars: 360, maxChunksPerFetch: 2, maxSearchHits: 8, maxChars: 4000,
  });
});

test('observe ignores blank results, errors, malformed JSON and unknown tools', () => {
  const ledger = createBfclEvidenceLedger({ question: 'Paris population' });
  ledger.observe('search_engine_query', '{}', '   ');
  ledger.observe('search_engine_query', '{}', '{not json');
  ledger.observe('search_engine_query', '{}', '{"error":"HTTP status 403"}');
  ledger.observe('fetch_url_content', '{}', '{"error":"An error occurred while fetching x"}');
  ledger.observe('fetch_url_content', '{}', fetchPayload('   '));
  ledger.observe('other_tool', '{}', searchPayload([{ title: 'Paris', href: 'https://x' }]));
  ledger.observe('search_engine_query', '{}', searchPayload([null, { title: '' }, { title: 7 }]));
  ledger.observe('fetch_url_content', 'not json', fetchPayload('Paris has 2.1 million people.'));
  assert.equal(ledger.size, 1);
  const [entry] = ledger.entries();
  assert.deepEqual(
    { tool: entry?.tool, source: entry?.source, score: entry?.score, seq: entry?.seq },
    { tool: 'fetch_url_content', source: '', score: 1, seq: 0 },
  );
});

test('observe records search hits, caps them and dedupes identical text', () => {
  const ledger = createBfclEvidenceLedger({ question: 'Paris population', maxSearchHits: 2, maxEntryChars: 48 });
  ledger.observe('search_engine_query', '{}', searchPayload([
    { title: 'Paris', href: 'https://a.example/paris', body: 'Paris population is 2.1 million' },
    { title: 'Lyon', href: 'https://b.example/lyon' },
    { title: 'Third hit is capped out', href: 'https://c.example/paris' },
  ]));
  assert.equal(ledger.size, 2);
  const entries = ledger.entries();
  assert.equal(entries[0]?.tool, 'search_engine_query');
  assert.equal(entries[0]?.source, 'https://a.example/paris');
  assert.ok(entries[0]!.text.length <= 48);
  assert.ok(entries[0]!.score > entries[1]!.score);
  assert.equal(entries[1]?.text, 'Lyon — https://b.example/lyon');

  const dedupe = createBfclEvidenceLedger({ question: 'Paris population', maxEntryChars: 48 });
  dedupe.observe('search_engine_query', '{}', searchPayload([
    { title: 'Paris', href: 'https://a.example/paris' },
    { title: 'Paris', href: 'https://a.example/paris' },
  ]));
  dedupe.observe('search_engine_query', '{}', searchPayload([{ title: 'No link at all' }]));
  assert.equal(dedupe.size, 2);
  assert.equal(dedupe.entries()[0]?.source, 'https://a.example/paris');
  assert.equal(dedupe.entries()[1]?.source, '');
});

test('observe ranks fetched chunks by question relevance and prefixes the page URL', () => {
  const content = [
    'Intro paragraph about the history of the city government.',
    'The population total for Paris reached a new high.',
    'A third paragraph with statistical notes and methods.',
  ].join('\n');
  const oneChunk = createBfclEvidenceLedger({
    question: 'Paris population total', maxEntryChars: 120, maxChunksPerFetch: 1,
  });
  oneChunk.observe('fetch_url_content', JSON.stringify({ url: 'https://wiki.example/paris' }), fetchPayload(content));
  assert.equal(oneChunk.size, 1);
  const [best] = oneChunk.entries();
  assert.equal(best?.source, 'https://wiki.example/paris');
  assert.ok(best!.text.startsWith('https://wiki.example/paris — The population total'));
  assert.equal(best?.score, 3);
  oneChunk.observe('fetch_url_content', JSON.stringify({ url: 'https://wiki.example/paris' }), fetchPayload(content));
  assert.equal(oneChunk.size, 1);

  const twoChunks = createBfclEvidenceLedger({
    question: 'Paris population total', maxEntryChars: 120, maxChunksPerFetch: 2,
  });
  twoChunks.observe('fetch_url_content', 'not json', fetchPayload(content));
  twoChunks.observe('fetch_url_content', '{}', fetchPayload('   '));
  assert.equal(twoChunks.size, 2);
  assert.equal(twoChunks.entries()[0]?.source, '');
  assert.ok(twoChunks.entries()[0]!.score >= twoChunks.entries()[1]!.score);
});

test('entries caps at maxEntries and render stops at the character budget', () => {
  const ledger = createBfclEvidenceLedger({ question: 'alpha beta', maxEntries: 2, maxChars: 30, maxEntryChars: 24 });
  ledger.observe('search_engine_query', '{}', searchPayload([
    { title: 'alpha beta', href: 'https://a.example' },
    { title: 'alpha gamma', href: 'https://b.example' },
    { title: 'beta delta', href: 'https://c.example' },
  ]));
  assert.equal(ledger.size, 3);
  const entries = ledger.entries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0]?.score, 2);
  const rendered = ledger.render();
  assert.ok(rendered.length <= 30);
  assert.ok(rendered.startsWith('[1] alpha beta'));
  assert.equal(rendered.split('\n').length, 1);

  const roomy = createBfclEvidenceLedger({ question: 'alpha', maxChars: 80, maxEntryChars: 24 });
  roomy.observe('search_engine_query', '{}', searchPayload([
    { title: 'alpha beta gamma', href: 'https://d.example' },
    { title: 'alpha epsilon', href: 'https://e.example' },
  ]));
  const text = roomy.render();
  assert.ok(text.length <= 80);
  assert.ok(text.includes('[1] '));
  assert.ok(text.includes('[2] '));
});

test('render truncates the first line when it exceeds maxChars on its own', () => {
  const ledger = createBfclEvidenceLedger({ question: 'alpha', maxChars: 200, maxEntryChars: 300 });
  ledger.observe('fetch_url_content', '{}', fetchPayload('alpha '.repeat(60)));
  const rendered = ledger.render();
  assert.equal(rendered.length, 200);
  assert.ok(rendered.startsWith('[1] alpha alpha'));
});


test('parseBfclToolPayload reads Python repr and JSON payloads and rejects malformed text', () => {
  assert.deepEqual(
    parseBfclToolPayload("[{'title': 'A', 'n': 1}, {'title': 'B'}]"),
    [{ title: 'A', n: 1 }, { title: 'B' }],
  );
  assert.deepEqual(parseBfclToolPayload('{"content": "x\\u0041"}'), { content: 'xA' });
  assert.equal(parseBfclToolPayload(String.raw`'a\nb\tc\x41\u0042\'d'`), "a\nb\tcAB'd");
  assert.deepEqual(parseBfclToolPayload('[]'), []);
  assert.deepEqual(parseBfclToolPayload('{}'), {});
  assert.deepEqual(
    parseBfclToolPayload('[True, False, None, -1.5, .5, 2e3]'),
    [true, false, null, -1.5, 0.5, 2000],
  );
  assert.equal(parseBfclToolPayload('{} x'), null);
  assert.equal(parseBfclToolPayload('[1 2]'), null);
  assert.equal(parseBfclToolPayload("{'a' 1}"), null);
  assert.equal(parseBfclToolPayload("{'a': 1 'b': 2}"), null);
  assert.equal(parseBfclToolPayload("'unterminated"), null);
  assert.equal(parseBfclToolPayload('nope'), null);
});
