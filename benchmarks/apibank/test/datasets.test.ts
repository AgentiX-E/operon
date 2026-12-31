import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APIBANK_TOOL_CATALOG_SCHEMA, apiBankSchemaType, buildApiBankOpenApi, corpusDigest,
  dialogueIsInSlice, parseApiBankCatalog, parseApiBankDialogue, parseApiBankDialogues,
  selectApiBankDialogues, sha256Hex, verifyApiBankCorpus, verifyDigest,
} from '../dist/index.js';
import type { ApiBankCatalog } from '../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.resolve(here, '..', 'fixtures', 'slice-apis.json');
const fixtureText = fs.readFileSync(fixturePath, 'utf8');

const baseCatalog = (): Record<string, any> => JSON.parse(fixtureText) as Record<string, any>;

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    return (error as { code: string }).code;
  }
  return 'NO_THROW';
};

const expectDatasetError = (fn: () => unknown, pattern: RegExp = /.*/): void => {
  assert.throws(fn, (error: { code?: string; message?: string }) => (
    error.code === 'E_APIBANK_DATASET' && pattern.test(error.message ?? '')
  ));
};

test('the committed fixture parses and carries the pinned provenance', () => {
  const catalog = parseApiBankCatalog(fixtureText);
  assert.equal(catalog.schema, APIBANK_TOOL_CATALOG_SCHEMA);
  assert.equal(catalog.source.repository, 'AlibabaResearch/DAMO-ConvAI');
  assert.equal(catalog.source.commit.length, 40);
  assert.equal(catalog.source.corpus.files, 214);
  assert.equal(catalog.apis.length, 12);
  assert.deepEqual(
    catalog.apis.map((api) => api.name),
    ['GetUserToken', 'GetToday', 'Calculator', 'AddAgenda', 'QueryAgenda', 'DeleteAgenda',
      'AddAlarm', 'QueryAlarm', 'DeleteAlarm', 'AddReminder', 'QueryReminder', 'DeleteReminder'],
  );
  assert.deepEqual(Object.keys(catalog.apis[0]!.inputParameters), ['username', 'password']);
  assert.equal(catalog.apis[1]!.databaseName, null);
  assert.equal(catalog.apis[3]!.databaseName, 'Agenda');
  // Objects parse the same way as text.
  assert.deepEqual(parseApiBankCatalog(JSON.parse(fixtureText)), catalog);
});

test('digest helpers verify and refuse mismatches', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(verifyDigest('sample', sha256Hex('abc'), 'abc'), sha256Hex('abc'));
  expectDatasetError(() => verifyDigest('sample', 'a'.repeat(64), 'abc'), /digest mismatch/);

  const entries = [
    { fileName: 'b.jsonl', content: 'two' },
    { fileName: 'a.jsonl', content: 'one' },
  ];
  const reversed = [...entries].reverse();
  assert.equal(corpusDigest(entries), corpusDigest(reversed));
  const pins = {
    repository: 'r',
    commit: 'c'.repeat(40),
    directory: 'd',
    corpus: { path: 'p', files: 2, sha256: corpusDigest(entries) },
    allApisCsv: { path: 'x', sha256: sha256Hex('x') },
    databases: [],
  };
  assert.equal(verifyApiBankCorpus(entries, pins), pins.corpus.sha256);
  expectDatasetError(() => verifyApiBankCorpus([entries[0]!], pins), /file count mismatch/);
  expectDatasetError(
    () => verifyApiBankCorpus(entries, { ...pins, corpus: { ...pins.corpus, sha256: 'b'.repeat(64) } }),
    /corpus digest mismatch/,
  );
});

test('the catalogue parser refuses malformed catalogues', () => {
  expectDatasetError(() => parseApiBankCatalog('{not json'), /not valid JSON/);
  expectDatasetError(() => parseApiBankCatalog(null), /must be an object/);
  expectDatasetError(() => parseApiBankCatalog({ ...baseCatalog(), schema: 'other' }), /schema is not/);

  const mutate = (change: (draft: Record<string, any>) => void, pattern: RegExp): void => {
    const draft = baseCatalog();
    change(draft);
    expectDatasetError(() => parseApiBankCatalog(draft), pattern);
  };
  mutate((d) => { d.source = 'x'; }, /source must be an object/);
  mutate((d) => { d.source.repository = ''; }, /repository/);
  mutate((d) => { d.source.commit = 'abc'; }, /commit/);
  mutate((d) => { d.source.directory = 7; }, /directory/);
  mutate((d) => { d.source.corpus = null; }, /corpus must be an object/);
  mutate((d) => { d.source.corpus.path = ''; }, /corpus\.path/);
  mutate((d) => { d.source.corpus.files = 0; }, /corpus\.files/);
  mutate((d) => { d.source.corpus.sha256 = 'zz'; }, /corpus\.sha256/);
  mutate((d) => { d.source.allApisCsv = { path: 'x' }; }, /allApisCsv/);
  mutate((d) => { d.source.databases = []; }, /databases must be a non-empty array/);
  mutate((d) => { d.source.databases = [null]; }, /databases\[0\] must carry/);
  mutate((d) => { d.apis = []; }, /apis must be a non-empty array/);
  mutate((d) => { d.apis = [null]; }, /apis\[0\] must be an object/);
  mutate((d) => { d.apis[0].name = ''; }, /\.name/);
  mutate((d) => { d.apis[0].description = 1; }, /description must be a string/);
  mutate((d) => { d.apis[0].databaseName = ''; }, /databaseName/);
  mutate((d) => { d.apis[0].inputParameters = null; }, /inputParameters must be an object/);
  mutate((d) => { d.apis[0].inputParameters.username = { type: 'str' }; }, /username\.description/);
  mutate((d) => { d.apis[0].inputParameters.username = 5; }, /username must be an object/);
  mutate((d) => { d.apis[0].inputParameters.username.type = ''; }, /username\.type/);
  mutate((d) => { d.apis[0].outputParameters = []; }, /outputParameters must be an object/);
  mutate((d) => { d.apis[0].sourcePath = ''; }, /sourcePath/);
  mutate((d) => { d.apis[0].sourceSha256 = 'x'; }, /sourceSha256/);
  mutate((d) => { d.apis[1].name = d.apis[0].name; }, /duplicate API name/);
});

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

const validDialogueText = (): string => [
  line({ role: 'User', text: 'Please add an agenda.' }),
  line({ role: 'AI', text: 'Sure.' }),
  line({
    role: 'API',
    api_name: 'GetToday',
    param_dict: {},
    result: { api_name: 'GetToday', input: null, output: '2023-03-31', exception: null },
  }),
  line({ role: 'User', text: 'Thanks.' }),
].join('');

test('the dialogue parser handles roles, API results and upstream edge records', () => {
  const dialogue = parseApiBankDialogue('Demo-level-1-1.jsonl', validDialogueText());
  assert.equal(dialogue.id, 'Demo-level-1-1');
  assert.equal(dialogue.level, 1);
  assert.equal(dialogue.turns.length, 4);
  assert.equal(dialogue.turns[0]!.role, 'user');
  assert.equal(dialogue.turns[1]!.role, 'assistant');
  assert.equal(dialogue.turns[2]!.role, 'api');
  assert.equal(dialogue.goldCalls.length, 1);
  assert.equal(dialogue.goldCalls[0]!.apiName, 'GetToday');

  // A result without `api_name` (some upstream APIs omit it) is accepted.
  const omitted = parseApiBankDialogue('Omit-level-2-1.jsonl', [
    line({ role: 'User', text: 'Hi' }),
    line({ role: 'API', api_name: 'DeleteAccount', param_dict: { token: 't' }, result: { input: { token: 't' }, output: { status: 'success' }, exception: null } }),
  ].join(''));
  assert.equal(omitted.goldCalls[0]!.result.api_name, 'DeleteAccount');

  // Empty files and files without API calls parse to empty call lists.
  assert.deepEqual(parseApiBankDialogue('Empty-level-1-1.jsonl', '').goldCalls, []);
  const noCalls = parseApiBankDialogue('NoApi-level-1-1.jsonl', line({ role: 'User', text: 'Hi' }));
  assert.equal(noCalls.turns.length, 1);

  expectDatasetError(() => parseApiBankDialogue('', validDialogueText()), /fileName/);
  expectDatasetError(() => parseApiBankDialogue('no-level.jsonl', validDialogueText()), /level marker/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', '{bad\n'), /line 1 is not valid JSON/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', '[]\n'), /line 1 must be an object/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', line({ role: 'System', text: 'x' })), /unknown role/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', line({ role: 'User' })), /needs text/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', line({ role: 'API', param_dict: {}, result: {} })), /needs api_name/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', line({ role: 'API', api_name: 'X', param_dict: 'x', result: {} })), /needs param_dict/);
  const baseResult = { api_name: 'X', input: null, output: null, exception: null };
  const withResult = (result: unknown): string => line({ role: 'API', api_name: 'X', param_dict: {}, result });
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', withResult(null)), /result must be an object/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', withResult({ ...baseResult, api_name: 'Y' })), /api_name does not match/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', withResult({ ...baseResult, input: 'x' })), /input must be null/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', withResult({ ...baseResult, exception: 5 })), /exception must be null/);
  expectDatasetError(() => parseApiBankDialogue('Bad-level-1-1.jsonl', withResult({ api_name: 'X', input: null, exception: null })), /output is missing/);
});

test('parseApiBankDialogues refuses duplicate ids', () => {
  const content = validDialogueText();
  const dialogues = parseApiBankDialogues([
    { fileName: 'One-level-1-1.jsonl', content },
    { fileName: 'Two-level-1-2.jsonl', content },
  ]);
  assert.equal(dialogues.length, 2);
  expectDatasetError(() => parseApiBankDialogues([
    { fileName: 'Same-level-1-1.jsonl', content },
    { fileName: 'Same-level-1-1.jsonl', content },
  ]), /duplicate dialogue id/);
});

const dialogueFile = (name: string, apis: readonly string[]): { fileName: string; content: string } => ({
  fileName: `${name}.jsonl`,
  content: [
    line({ role: 'User', text: 'hi' }),
    ...apis.map((api) => line({
      role: 'API',
      api_name: api,
      param_dict: {},
      result: { api_name: api, input: null, output: null, exception: null },
    })),
  ].join(''),
});

test('selection filters to the slice, round-robins levels and honours ids', () => {
  const catalog = parseApiBankCatalog(fixtureText);
  const files = [
    dialogueFile('A-level-1-1', ['GetToday']),
    dialogueFile('B-level-1-2', ['Calculator']),
    dialogueFile('C-level-2-1', ['AddAgenda']),
    dialogueFile('D-level-2-2', ['QueryAlarm']),
    dialogueFile('E-level-1-3', ['BookHotel']),
    dialogueFile('Empty-level-1-4', []),
  ];
  const dialogues = parseApiBankDialogues(files);
  assert.equal(dialogueIsInSlice(dialogues[0]!, catalog), true);
  assert.equal(dialogueIsInSlice(dialogues[4]!, catalog), false);
  assert.equal(dialogueIsInSlice(dialogues[5]!, catalog), false);

  const all = selectApiBankDialogues(dialogues, catalog, { limit: 10 });
  assert.deepEqual(all.map((d) => d.id), ['A-level-1-1', 'C-level-2-1', 'B-level-1-2', 'D-level-2-2']);
  const three = selectApiBankDialogues(dialogues, catalog, { limit: 3 });
  assert.deepEqual(three.map((d) => d.id), ['A-level-1-1', 'C-level-2-1', 'B-level-1-2']);
  assert.deepEqual(
    selectApiBankDialogues(dialogues, catalog).map((d) => d.id),
    ['A-level-1-1', 'C-level-2-1', 'B-level-1-2', 'D-level-2-2'],
  );
  const byIds = selectApiBankDialogues(dialogues, catalog, { ids: ['D-level-2-2', 'A-level-1-1'] });
  assert.deepEqual(byIds.map((d) => d.id), ['D-level-2-2', 'A-level-1-1']);

  assert.equal(codeOf(() => selectApiBankDialogues(dialogues, catalog, { ids: [] })), 'E_APIBANK_INPUT');
  assert.equal(codeOf(() => selectApiBankDialogues(dialogues, catalog, { ids: ['E-level-1-3'] })), 'E_APIBANK_INPUT');
  assert.equal(codeOf(() => selectApiBankDialogues(dialogues, catalog, { ids: ['A-level-1-1', 'A-level-1-1'] })), 'E_APIBANK_INPUT');
  assert.equal(codeOf(() => selectApiBankDialogues(dialogues, catalog, { limit: 0 })), 'E_APIBANK_INPUT');
  assert.equal(codeOf(() => selectApiBankDialogues(dialogues, catalog, { limit: 1.5 })), 'E_APIBANK_INPUT');
});

test('the OpenAPI projection maps every API to one POST operation', () => {
  assert.equal(apiBankSchemaType('str'), 'string');
  assert.equal(apiBankSchemaType('int'), 'integer');
  assert.equal(apiBankSchemaType('float'), 'number');
  assert.equal(apiBankSchemaType('bool'), 'boolean');
  assert.equal(apiBankSchemaType('list'), 'array');
  assert.equal(apiBankSchemaType('list(str)'), 'array');
  assert.equal(apiBankSchemaType('json'), 'string');

  const catalog = parseApiBankCatalog(fixtureText);
  const doc = buildApiBankOpenApi(catalog as ApiBankCatalog) as any;
  assert.equal(doc.openapi, '3.0.3');
  const paths = Object.keys(doc.paths);
  assert.equal(paths.length, 12);
  const addAgenda = doc.paths['/api/AddAgenda'].post;
  assert.equal(addAgenda.operationId, 'AddAgenda');
  assert.deepEqual(addAgenda.requestBody.content['application/json'].schema.required,
    ['token', 'content', 'time', 'location']);
  assert.equal(addAgenda.requestBody.content['application/json'].schema.properties.time.type, 'string');
  const getToday = doc.paths['/api/GetToday'].post;
  assert.equal(getToday.operationId, 'GetToday');
  assert.equal(Object.prototype.hasOwnProperty.call(
    getToday.requestBody.content['application/json'].schema, 'required',
  ), false);
});
