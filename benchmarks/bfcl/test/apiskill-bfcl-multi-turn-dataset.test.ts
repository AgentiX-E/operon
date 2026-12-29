import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BFCL_MULTI_TURN_CATEGORIES, BFCL_MULTI_TURN_DATASET_FILES, BFCL_MULTI_TURN_FUNCTION_DOCS,
  PyFloat, PyRaw, bfclReportReplacer, createBfclWorld, loadBfclMultiTurnDataset, pyJsonDumps,
} from '../dist/index.js';

type Category = (typeof BFCL_MULTI_TURN_CATEGORIES)[number];

const DOC_ROWS: Record<string, Array<Record<string, unknown>>> = Object.fromEntries(
  Object.entries(BFCL_MULTI_TURN_FUNCTION_DOCS).map(([className, spec]) => [
    className,
    Array.from({ length: spec.count }, (_unused, index) => ({
      name: `${className}_fn_${index}`,
      description: `${className} function ${index}`,
      parameters: { type: 'dict', properties: {}, required: [] },
    })),
  ]),
);

function writeJsonLines(file: string, rows: readonly unknown[]): void {
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function writeDataset(root: string): void {
  fs.mkdirSync(path.join(root, 'possible_answer'), { recursive: true });
  fs.mkdirSync(path.join(root, 'multi_turn_func_doc'), { recursive: true });
  for (const [className, rows] of Object.entries(DOC_ROWS)) {
    writeJsonLines(path.join(root, 'multi_turn_func_doc', BFCL_MULTI_TURN_FUNCTION_DOCS[className]!.file), rows);
  }
  for (const category of BFCL_MULTI_TURN_CATEGORIES) {
    const spec = BFCL_MULTI_TURN_DATASET_FILES[category];
    const rows: Array<Record<string, unknown>> = [];
    const answers: Array<Record<string, unknown>> = [];
    for (let index = 0; index < spec.count; index += 1) {
      const id = `${category}_${index}`;
      const row: Record<string, unknown> = {
        id,
        question: [[{ role: 'user', content: `question ${index}` }]],
        involved_classes: ['GorillaFileSystem'],
      };
      if (index === 0) row.initial_config = { GorillaFileSystem: { root: 'x' } };
      if (category === 'multi_turn_miss_func' && index === 0) {
        row.missed_function = { 0: ['GorillaFileSystem_fn_0'] };
      }
      rows.push(row);
      answers.push({ id, ground_truth: [['pwd()']] });
    }
    writeJsonLines(path.join(root, spec.file), rows);
    writeJsonLines(path.join(root, 'possible_answer', spec.file), answers);
  }
}

function withDataset<T>(mutate: (root: string) => void, body: (root: string) => T): T {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'operon-bfcl-dataset-'));
  try {
    writeDataset(root);
    mutate(root);
    return body(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function categoryFile(root: string, category: Category): string {
  return path.join(root, BFCL_MULTI_TURN_DATASET_FILES[category].file);
}

function answerFile(root: string, category: Category): string {
  return path.join(root, 'possible_answer', BFCL_MULTI_TURN_DATASET_FILES[category].file);
}

function rewriteRows(file: string, indices: readonly number[], transform: (row: Record<string, unknown>) => unknown): void {
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  for (const index of indices) rows[index] = transform(rows[index]!) as Record<string, unknown>;
  writeJsonLines(file, rows);
}

test('loadBfclMultiTurnDataset preserves Python float typing in initialConfig', () => {
  withDataset((root) => {
    const file = categoryFile(root, 'multi_turn_base');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    const row = JSON.parse(lines[0]!) as Record<string, unknown>;
    row.involved_classes = ['VehicleControlAPI'];
    row.initial_config = { VehicleControlAPI: { fuelLevel: 30 } };
    lines[0] = JSON.stringify(row).replace('"fuelLevel":30', '"fuelLevel":30.0');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
  }, (root) => {
    const item = loadBfclMultiTurnDataset(root).items[0]!;
    const config = item.initialConfig as { VehicleControlAPI: { fuelLevel: unknown } };
    assert.equal(config.VehicleControlAPI.fuelLevel instanceof PyFloat, true);
    assert.equal(pyJsonDumps(config.VehicleControlAPI.fuelLevel), '30.0');
    const world = createBfclWorld({
      involvedClasses: item.involvedClasses,
      initialConfig: item.initialConfig,
      longContext: false,
    });
    assert.deepEqual(world.execute(["displayCarStatus(option='fuel')"]), ['{"fuelLevel": 30.0}']);
  });
});

test('bfclReportReplacer keeps Python-domain diagnostics readable in JSON', () => {
  const text = JSON.stringify({
    fuel: new PyFloat(30),
    raw: new PyRaw('plain'),
    map: new Map<unknown, unknown>([['a', new PyFloat(1.5)], [2, 'two']]),
    set: new Set([1, 2]),
    plain: 7,
  }, bfclReportReplacer);
  assert.equal(text, '{"fuel":30,"raw":"plain","map":{"2":"two","a":1.5},"set":[1,2],"plain":7}');
});

test('loadBfclMultiTurnDataset resolves the pinned layout with held-out tools and answers', () => {
  withDataset(() => {}, (root) => {
    const dataset = loadBfclMultiTurnDataset(root);
    assert.equal(dataset.items.length, 800);
    for (const category of BFCL_MULTI_TURN_CATEGORIES) {
      assert.equal(dataset.counts[category], 200);
    }
    assert.equal(dataset.functionDocs.GorillaFileSystem, 18);
    assert.equal(dataset.functionDocs.MathAPI, 17);
    assert.equal(dataset.functionDocs.VehicleControlAPI, 22);
    assert.equal(Object.isFrozen(dataset), true);
    assert.equal(Object.isFrozen(dataset.counts), true);
    assert.equal(Object.isFrozen(dataset.functionDocs), true);

    const first = dataset.items[0]!;
    assert.equal(first.id, 'multi_turn_base_0');
    assert.equal(first.category, 'multi_turn_base');
    assert.equal(first.functions.length, 18);
    assert.deepEqual(first.initialConfig, { GorillaFileSystem: { root: 'x' } });
    assert.deepEqual(first.groundTruth, [['pwd()']]);
    assert.equal(first.missedFunction, undefined);

    const plain = dataset.items[1]!;
    assert.deepEqual(plain.initialConfig, {});

    const miss = dataset.items.find((item) => item.category === 'multi_turn_miss_func')!;
    assert.deepEqual(Object.keys(miss.missedFunction!), ['0']);
    assert.equal(miss.missedFunction![0]!.length, 1);
    assert.equal((miss.missedFunction![0]![0] as { name?: string }).name, 'GorillaFileSystem_fn_0');
    assert.equal(miss.functions.length, 17);
  });
});

test('loadBfclMultiTurnDataset refuses document and category count drift', () => {
  withDataset((root) => {
    const file = path.join(root, 'multi_turn_func_doc', 'gorilla_file_system.json');
    writeJsonLines(file, DOC_ROWS.GorillaFileSystem!.slice(1));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /expected 18 function docs, got 17/);
  });

  withDataset((root) => {
    const file = path.join(root, 'multi_turn_func_doc', 'math_api.json');
    writeJsonLines(file, DOC_ROWS.MathAPI!.map((row, index) => (index === 0 ? { ...row, name: '' } : row)));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /function doc without a name/);
  });

  withDataset((root) => {
    const file = path.join(root, 'multi_turn_func_doc', 'math_api.json');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    lines[0] = '5';
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /function doc without a name/);
  });

  withDataset((root) => {
    const file = categoryFile(root, 'multi_turn_base');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    fs.writeFileSync(file, `${lines.slice(1).join('\n')}\n`);
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /multi_turn_base: expected 200 rows, got 199/);
  });

  withDataset((root) => {
    const file = answerFile(root, 'multi_turn_miss_param');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    fs.writeFileSync(file, `${lines.slice(1).join('\n')}\n`);
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /multi_turn_miss_param: expected 200 answers, got 199/);
  });
});

test('loadBfclMultiTurnDataset refuses malformed answers and dataset rows', () => {
  withDataset((root) => {
    rewriteRows(answerFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, ground_truth: 'x' }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /answer row must carry an id and a ground_truth array/);
  });

  withDataset((root) => {
    rewriteRows(answerFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, id: 5 }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /answer row must carry an id and a ground_truth array/);
  });

  withDataset((root) => {
    const file = answerFile(root, 'multi_turn_base');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    lines[0] = '7';
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /answer row must carry an id and a ground_truth array/);
  });

  withDataset((root) => {
    const file = categoryFile(root, 'multi_turn_base');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line !== '');
    lines[0] = '9';
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /multi_turn_base: dataset row must be an object/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, id: 'other_0' }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /row id other_0 does not belong to the category/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, question: [] }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /question has no turn list/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, involved_classes: [] }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /involved_classes is missing/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, involved_classes: ['Nope'] }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /unknown class Nope/);
  });
});

test('loadBfclMultiTurnDataset refuses malformed holdout tools and ground truth', () => {
  const miss = 'multi_turn_miss_func';
  withDataset((root) => {
    rewriteRows(categoryFile(root, miss), [0], (row) => ({ ...row, missed_function: 'x' }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /missed_function must be an object/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, miss), [0], (row) => ({ ...row, missed_function: { 0: 'x' } }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /missed_function turn 0 must be an array/);
  });

  withDataset((root) => {
    rewriteRows(categoryFile(root, miss), [0], (row) => ({ ...row, missed_function: { 0: ['math_only'] } }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /holdout function math_only is not in the tool list/);
  });

  withDataset((root) => {
    rewriteRows(answerFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, id: 'multi_turn_base_999' }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /multi_turn_base_0: ground truth has 0 turns for 1 question turns/);
  });

  withDataset((root) => {
    rewriteRows(answerFile(root, 'multi_turn_base'), [0], (row) => ({ ...row, ground_truth: [['a'], ['b']] }));
  }, (root) => {
    assert.throws(() => loadBfclMultiTurnDataset(root), /multi_turn_base_0: ground truth has 2 turns for 1 question turns/);
  });
});
