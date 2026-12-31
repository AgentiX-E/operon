import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PLAYGROUND_ERRORS, RENDER_TAGS, RENDER_ATTRS,
  buildAskPanel, validateAskAnswer, buildAskTree, buildAskView, createAskAnswer, buildAskViewTree,
} from '../dist/index.js';
import type { AskViewModel, RenderElement, RenderNode } from '../dist/index.js';

function question(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    questionId: 'q-1',
    questionHash: 'h-1',
    slots: ['deploy-target'],
    options: [
      { label: 'Staging', value: 'staging', description: 'deploy to staging', header: 'Target' },
      { label: 'Production', value: 'prod', recommended: true },
    ],
    defaultPolicy: 'safe-guess-with-assumption',
    blocking: false,
    timeoutTicks: 10,
    dedupeKey: 'q-1:abc:1',
    generation: 1,
    irreversible: false,
    actorScope: 'tenant:acme',
    source: 'hitl',
    ...overrides,
  };
}

function walk(node: RenderNode, visit: (element: RenderElement) => void): void {
  if (node.kind !== 'element') return;
  visit(node);
  for (const child of node.children) walk(child, visit);
}

test('buildAskPanel derives the closed presentation rows with one Other row last', () => {
  const panel = buildAskPanel(question());
  assert.equal(panel.questionId, 'q-1');
  assert.equal(panel.questionHash, 'h-1');
  assert.deepEqual(panel.slots, ['deploy-target']);
  assert.equal(panel.policy, 'safe-guess-with-assumption');
  assert.equal(panel.blocking, false);
  assert.equal(panel.irreversible, false);
  assert.equal(panel.maxFreeTextChars, 1000);
  assert.equal(panel.rows.length, 3);
  assert.deepEqual(panel.rows.map((row) => [row.kind, row.value, row.recommended, row.freeText]), [
    ['option', 'staging', false, false],
    ['option', 'prod', true, false],
    ['other', '__other__', false, true],
  ]);
  assert.equal(panel.rows[0]!.description, 'deploy to staging');
  assert.equal(panel.rows[0]!.header, 'Target');
  assert.match(panel.digest, /^[0-9a-f]{8}$/);
  assert.throws(() => buildAskPanel(null), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => buildAskPanel({ options: [] }), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => buildAskPanel({ questionId: 'q', options: 'no' }), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => buildAskPanel({ questionId: 'q', options: [{ label: 'one', value: '1' }] }), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  assert.throws(() => buildAskPanel({ questionId: 'q', options: [], slots: [5] }), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
});

test('buildAskPanel defaults unknown policy and flags and changes digest with options', () => {
  const panel = buildAskPanel({
    questionId: 'q-2',
    options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }],
    defaultPolicy: 'unknown-policy',
    blocking: 'yes',
    irreversible: 1,
  });
  assert.equal(panel.policy, 'suspend-for-human');
  assert.equal(panel.blocking, false);
  assert.equal(panel.irreversible, false);
  assert.equal(panel.questionHash, null);
  assert.deepEqual(panel.slots, []);
  const other = buildAskPanel({
    questionId: 'q-2',
    options: [{ label: 'A', value: 'a' }, { label: 'C', value: 'c' }],
  });
  assert.notEqual(panel.digest, other.digest);
});

test('validateAskAnswer accepts one option or a bounded free text and refuses the rest', () => {
  const panel = buildAskPanel(question());
  assert.deepEqual(validateAskAnswer(panel, { optionValue: 'staging' }), {
    ok: true, body: { optionValue: 'staging' },
  });
  assert.deepEqual(validateAskAnswer(panel, { optionValue: 'prod' }), {
    ok: true, body: { optionValue: 'prod' },
  });
  assert.deepEqual(validateAskAnswer(panel, { freeText: 'canary via helm' }), {
    ok: true, body: { freeText: 'canary via helm' },
  });
  assert.deepEqual(validateAskAnswer(panel, { optionValue: 'unknown' }), {
    ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'unknown-option',
  });
  assert.deepEqual(validateAskAnswer(panel, { optionValue: '__other__' }), {
    ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'other-needs-free-text',
  });
  assert.deepEqual(validateAskAnswer(panel, { optionValue: 'prod', freeText: 'x' }), {
    ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: 'stand-alone',
  });
  assert.deepEqual(validateAskAnswer(panel, {}), {
    ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'no-answer',
  });
  assert.deepEqual(validateAskAnswer(panel, { optionValue: 3 }), {
    ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'option-not-string',
  });
  assert.deepEqual(validateAskAnswer(panel, null), {
    ok: false, code: 'E_ASK_MISSING_REQUIRED', reason: 'answer-not-object',
  });
  assert.deepEqual(validateAskAnswer(panel, { freeText: '   ' }), {
    ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: 'empty',
  });
  assert.deepEqual(validateAskAnswer(panel, { freeText: 'x'.repeat(1001) }), {
    ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: 'too-long',
  });
  assert.deepEqual(validateAskAnswer(panel, { freeText: 'bad\u0001text' }), {
    ok: false, code: 'E_ASK_FREE_TEXT_INVALID', reason: 'control-char',
  });
  assert.throws(() => validateAskAnswer({} as never, {}), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
});

test('buildAskTree renders an allowlisted, accessible option list with one free-text box', () => {
  const panel = buildAskPanel(question());
  const tree = buildAskTree(panel, { heading: 'Deployment target', selected: 'prod', focus: 'options' });
  assert.equal(tree.tag, 'section');
  assert.equal(tree.attrs.role, 'region');
  assert.equal(tree.attrs['data-ask-question'], 'q-1');
  assert.equal(tree.attrs['data-ask-policy'], 'safe-guess-with-assumption');
  assert.equal(tree.attrs['data-ask-blocking'], 'false');
  const elements: RenderElement[] = [];
  walk(tree, (element) => elements.push(element));
  for (const element of elements) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(element.tag), `tag ${element.tag}`);
    for (const name of Object.keys(element.attrs)) {
      assert.ok((RENDER_ATTRS as readonly string[]).includes(name), `attr ${name}`);
    }
  }
  const list = elements.find((element) => element.tag === 'ul');
  assert.equal(list?.attrs.role, 'listbox');
  assert.equal(list?.attrs['aria-label'], 'Deployment target');
  assert.equal(list?.attrs.tabindex, '0');
  assert.equal(list?.children.length, 3);
  const firstRow = list?.children[0] as RenderElement;
  const selectedRow = list?.children[1] as RenderElement;
  const otherRow = list?.children[2] as RenderElement;
  assert.equal(firstRow.attrs['data-ask-row'], 'staging');
  assert.equal(firstRow.attrs['aria-selected'], 'false');
  assert.equal(selectedRow.attrs['data-ask-recommended'], 'true');
  assert.equal(selectedRow.attrs['aria-selected'], 'true');
  assert.equal(otherRow.attrs['data-ask-kind'], 'other');
  const textarea = elements.find((element) => element.tag === 'textarea');
  assert.equal(textarea?.attrs['data-ask-free-text'], 'q-1');
  assert.equal(textarea?.attrs.tabindex, undefined);
  const submit = elements.find((element) => element.tag === 'button');
  assert.equal(submit?.attrs['data-ask-submit'], 'q-1');
  assert.equal(submit?.attrs.type, 'button');
});

test('buildAskTree defaults the heading and focuses the free-text box on request', () => {
  const panel = buildAskPanel(question());
  const tree = buildAskTree(panel, { focus: 'freeText' });
  const elements: RenderElement[] = [];
  walk(tree, (element) => elements.push(element));
  const heading = elements.find((element) => element.tag === 'h2');
  assert.deepEqual(heading?.children, [{ kind: 'text', text: 'Question' }]);
  const textarea = elements.find((element) => element.tag === 'textarea');
  assert.equal(textarea?.attrs.tabindex, '0');
  const submitTree = buildAskTree(panel, { focus: 'submit' });
  const submitElements: RenderElement[] = [];
  walk(submitTree, (element) => submitElements.push(element));
  assert.equal(submitElements.find((element) => element.tag === 'button')?.attrs.tabindex, '0');
  assert.throws(() => buildAskTree({} as never), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
});

test('buildAskPanel refuses missing options, bad slots and malformed option records', () => {
  const bad = (input: unknown): void => {
    assert.throws(() => buildAskPanel(input), (error: unknown) =>
      (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  };
  bad({ questionId: 'q-3' });
  bad({ questionId: 'q-3', options: [{ label: 'A', value: 'a' }, null] });
  const thrown: Record<string, unknown> = { value: 'x' };
  Object.defineProperty(thrown, 'label', { get(): string { throw 'raw failure'; } });
  bad({ questionId: 'q-3', options: [thrown, { label: 'B', value: 'b' }] });
  const options = [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }];
  bad({ questionId: 'q-3', options, slots: 5 });
  bad({ questionId: 'q-3', options, slots: [5] });
  bad({ questionId: 'q-3', options, slots: [''] });
});

test('buildAskTree marks blocking panels and defaults without options', () => {
  const blockingPanel = buildAskPanel(question({ blocking: true }));
  assert.equal(blockingPanel.blocking, true);
  const tree = buildAskTree(blockingPanel);
  assert.equal(tree.attrs['data-ask-blocking'], 'true');
  const elements: RenderElement[] = [];
  walk(tree, (element) => elements.push(element));
  assert.equal(elements.find((element) => element.tag === 'ul')?.attrs.tabindex, undefined);
  assert.deepEqual(elements.find((element) => element.tag === 'h2')?.children, [{ kind: 'text', text: 'Question' }]);
});


const askData = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  runId: 'run.7',
  interruptId: 'int-1',
  question: question(),
  ...extra,
});

test('buildAskView validates agent.ask data and records one resolved answer', () => {
  const open = buildAskView(askData());
  assert.equal(open.runId, 'run.7');
  assert.equal(open.interruptId, 'int-1');
  assert.equal(open.question.questionId, 'q-1');
  assert.equal(open.panel.questionId, 'q-1');
  assert.equal(open.answer, null);
  assert.equal(Object.isFrozen(open), true);

  const byOption = buildAskView(askData({ answer: { answerId: 'ans-x', optionValue: 'prod' } }));
  assert.deepEqual(byOption.answer, { answerId: 'ans-x', optionValue: 'prod' });
  const byText = buildAskView(askData({ answer: { answerId: 'ans-y', freeText: 'canary via helm' } }));
  assert.deepEqual(byText.answer, { answerId: 'ans-y', freeText: 'canary via helm' });
  assert.equal(Object.isFrozen(byText.answer), true);

  const refused = (input: unknown): void => {
    assert.throws(() => buildAskView(input), (error: unknown) =>
      (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
  };
  refused(null);
  refused(askData({ runId: '' }));
  refused(askData({ interruptId: 5 }));
  refused(askData({ question: 'not-an-object' }));
  refused(askData({ answer: 'yes' }));
  refused(askData({ answer: { optionValue: 'prod' } }));
  refused(askData({ answer: { answerId: 'ans-z', optionValue: 'nope' } }));
  refused(askData({ answer: { answerId: 'ans-z' } }));
});

test('createAskAnswer builds the idempotent on_answer body and refuses invalid answers', () => {
  const view = buildAskView(askData());
  const picked = createAskAnswer(view, { optionValue: 'prod' });
  assert.match(picked.answerId, /^ans-[0-9a-f]+$/);
  assert.deepEqual({ ...picked.body }, {
    answerId: picked.answerId,
    questionId: 'q-1',
    questionHash: 'h-1',
    generation: 1,
    optionValue: 'prod',
  });
  assert.deepEqual(picked.event, {
    type: 'CUSTOM',
    name: 'on_answer',
    value: { interruptId: 'int-1', answerId: picked.answerId, answer: { ...picked.body } },
  });
  // Same content, same answerId; different content, different answerId.
  assert.equal(createAskAnswer(view, { optionValue: 'prod' }).answerId, picked.answerId);
  const written = createAskAnswer(view, { freeText: 'canary via helm' });
  assert.notEqual(written.answerId, picked.answerId);
  assert.equal(written.body.freeText, 'canary via helm');
  assert.equal(written.body.optionValue, undefined);

  const refused = (expected: string, run: () => unknown): void => {
    assert.throws(run, (error: unknown) => (error as { code?: string }).code === expected);
  };
  refused('E_ASK_MISSING_REQUIRED', () => createAskAnswer(view, {}));
  refused('E_ASK_MISSING_REQUIRED', () => createAskAnswer(view, { optionValue: 'unknown' }));
  refused('E_ASK_FREE_TEXT_INVALID', () => createAskAnswer(view, { freeText: 'x'.repeat(1001) }));
  refused('E_ASK_FREE_TEXT_INVALID', () => createAskAnswer(view, { optionValue: 'prod', freeText: 'also' }));
  refused(PLAYGROUND_ERRORS.ANSWER, () => createAskAnswer({} as never, { optionValue: 'prod' }));
  const answered = buildAskView(askData({ answer: { answerId: 'ans-x', optionValue: 'prod' } }));
  refused(PLAYGROUND_ERRORS.ANSWER, () => createAskAnswer(answered, { optionValue: 'prod' }));
  const broken = { ...view, question: { options: question().options } } as unknown as AskViewModel;
  refused(PLAYGROUND_ERRORS.ANSWER, () => createAskAnswer(broken, { optionValue: 'prod' }));
});

test('buildAskViewTree renders the form while open and the recorded answer once resolved', () => {
  const open = buildAskView(askData());
  const form = buildAskViewTree(open, { heading: 'Deployment target', selected: 'staging' });
  assert.equal(form.attrs['data-ask-question'], 'q-1');
  assert.equal(form.attrs['data-ask-answer'], undefined);

  const answered = buildAskView(askData({ answer: { answerId: 'ans-x', optionValue: 'prod' } }));
  const resolved = buildAskViewTree(answered);
  assert.equal(resolved.attrs.role, 'region');
  assert.equal(resolved.attrs['aria-label'], 'Question');
  assert.equal(resolved.attrs['data-ask-question'], 'q-1');
  assert.equal(resolved.attrs['data-ask-answer'], 'ans-x');
  const parts: RenderElement[] = [];
  walk(resolved, (element) => parts.push(element));
  assert.deepEqual(parts.find((element) => element.tag === 'h2')?.children, [{ kind: 'text', text: 'Question' }]);
  // The recorded option renders as the option's label, not its raw value.
  assert.deepEqual(parts.find((element) => element.tag === 'p')?.children, [{ kind: 'text', text: 'Production' }]);
  for (const element of parts) {
    assert.ok((RENDER_TAGS as readonly string[]).includes(element.tag), `tag ${element.tag}`);
    for (const name of Object.keys(element.attrs)) {
      assert.ok((RENDER_ATTRS as readonly string[]).includes(name), `attr ${name}`);
    }
  }

  const written = buildAskView(askData({ answer: { answerId: 'ans-y', freeText: 'canary via helm' } }));
  const heading = buildAskViewTree(written, { heading: 'Where to deploy' });
  const writtenParts: RenderElement[] = [];
  walk(heading, (element) => writtenParts.push(element));
  assert.equal(heading.attrs['aria-label'], 'Where to deploy');
  assert.deepEqual(writtenParts.find((element) => element.tag === 'p')?.children, [
    { kind: 'text', text: 'canary via helm' },
  ]);

  // A hand-built model whose recorded option is not in the panel still renders.
  const orphan = { ...open, answer: { answerId: 'ans-z', optionValue: 'gone' } } as AskViewModel;
  const orphanTree = buildAskViewTree(orphan);
  const orphanParts: RenderElement[] = [];
  walk(orphanTree, (element) => orphanParts.push(element));
  assert.deepEqual(orphanParts.find((element) => element.tag === 'p')?.children, [{ kind: 'text', text: 'gone' }]);

  assert.throws(() => buildAskViewTree({} as never), (error: unknown) =>
    (error as { code?: string }).code === PLAYGROUND_ERRORS.ANSWER);
});
