import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyNumberFormat, readXlsxWorkbook, readXmlAttribute, readZipDirectory, readZipEntry,
} from '../dist/index.js';
import { buildWorkbook, buildZip, sheetXml, sharedStringsXml, stylesXml } from './xlsx-fixture.ts';

const codeOf = (error: unknown): string | null =>
  error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : null;

const rejection = (fn: () => unknown): unknown => {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
};

const textOf = (bytes: Uint8Array): string => new TextDecoder('utf-8').decode(bytes);

const eocdOffset = (bytes: Uint8Array): number => bytes.length - 22;

test('ZIP directory and entry reading handle stored and deflated archives', () => {
  for (const deflate of [false, true]) {
    const archive = buildZip({ 'a.txt': 'hello', 'dir/b.txt': 'world', 'empty.txt': '' }, { deflate });
    const directory = readZipDirectory(archive);
    assert.deepEqual([...directory.keys()], ['a.txt', 'dir/b.txt', 'empty.txt']);
    assert.equal(textOf(readZipEntry(archive, directory.get('a.txt')!)), 'hello');
    assert.equal(textOf(readZipEntry(archive, directory.get('dir/b.txt')!)), 'world');
    assert.equal(textOf(readZipEntry(archive, directory.get('empty.txt')!)), '');
  }
  const stored = buildZip({ 'only.bin': 'stored-bytes' });
  assert.equal(textOf(readZipEntry(stored, readZipDirectory(stored).get('only.bin')!)), 'stored-bytes');
});

test('ZIP structural refusals report the contract code', () => {
  assert.equal(codeOf(rejection(() => readZipDirectory(new Uint8Array(10)))), 'E_COMPETITOR_SUITE_UNSUPPORTED');
  assert.equal(codeOf(rejection(() => readZipDirectory(new Uint8Array(64)))), 'E_COMPETITOR_SUITE_UNSUPPORTED');

  const zip64 = new Uint8Array(22);
  const zip64View = new DataView(zip64.buffer);
  zip64View.setUint32(0, 0x06054b50, true);
  zip64View.setUint16(10, 0xffff, true);
  assert.equal(codeOf(rejection(() => readZipDirectory(zip64))), 'E_COMPETITOR_SUITE_UNSUPPORTED');

  const valid = buildZip({ 'a.txt': 'one' });

  const truncated = valid.slice();
  new DataView(truncated.buffer).setUint16(eocdOffset(truncated) + 10, 2, true);
  assert.equal(codeOf(rejection(() => readZipDirectory(truncated))), 'E_COMPETITOR_SUITE_INPUT');

  const longName = valid.slice();
  const longNameOffset = new DataView(longName.buffer).getUint32(eocdOffset(longName) + 16, true);
  new DataView(longName.buffer).setUint16(longNameOffset + 28, 0xfff0, true);
  assert.equal(codeOf(rejection(() => readZipDirectory(longName))), 'E_COMPETITOR_SUITE_INPUT');

  const badLocal = valid.slice();
  const badLocalEntry = { ...readZipDirectory(badLocal).get('a.txt')! };
  badLocal[0] = 0;
  assert.equal(codeOf(rejection(() => readZipEntry(badLocal, badLocalEntry))), 'E_COMPETITOR_SUITE_INPUT');

  const overrunArchive = valid.slice();
  const overrunView = new DataView(overrunArchive.buffer);
  const overrunDirectoryOffset = overrunView.getUint32(eocdOffset(overrunArchive) + 16, true);
  overrunView.setUint32(overrunDirectoryOffset + 20, 0xfffff, true);
  const overrunEntry = { ...readZipDirectory(overrunArchive).get('a.txt')! };
  assert.equal(codeOf(rejection(() => readZipEntry(overrunArchive, overrunEntry))), 'E_COMPETITOR_SUITE_INPUT');

  const unsupported = buildZip({ 'a.txt': 'one' }, { method: 99 });
  assert.equal(
    codeOf(rejection(() => readZipEntry(unsupported, readZipDirectory(unsupported).get('a.txt')!))),
    'E_COMPETITOR_SUITE_UNSUPPORTED',
  );

  const corrupt = buildZip({ 'a.txt': 'deflate me please, repeated repeated repeated' }, { deflate: true });
  const corruptNameLength = new DataView(corrupt.buffer).getUint16(26, true);
  corrupt.fill(0xff, 30 + corruptNameLength, 30 + corruptNameLength + 8);
  assert.equal(
    codeOf(rejection(() => readZipEntry(corrupt, readZipDirectory(corrupt).get('a.txt')!))),
    'E_COMPETITOR_SUITE_INPUT',
  );
});

test('readXmlAttribute resolves prefixed, single-quoted and entity-bearing attributes', () => {
  const sheetTag = '<sheet name="Sheet 1" sheetId="1" r:id="rId1"/>';
  assert.equal(readXmlAttribute(sheetTag, 'id'), 'rId1');
  assert.equal(readXmlAttribute(sheetTag, 'name'), 'Sheet 1');
  assert.equal(readXmlAttribute(sheetTag, 'sheetId'), '1');
  assert.equal(readXmlAttribute(sheetTag, 'missing'), null);
  assert.equal(readXmlAttribute("<x a='single' b=\"double\"/>", 'a'), 'single');
  assert.equal(readXmlAttribute("<x a='single' b=\"double\"/>", 'b'), 'double');
  assert.equal(readXmlAttribute('<x y="a &amp; b &#65; &#x42; &unknown;"/>', 'y'), 'a & b A B &unknown;');
  assert.equal(readXmlAttribute('<x y="&lt;tag&gt; &quot;q&quot; &apos;s&apos;"/>', 'y'), '<tag> "q" \'s\'');
});

test('shared strings decode rich text, skip phonetic runs and keep entities', () => {
  const sharedXml = '<?xml version="1.0"?><sst>'
    + '<si><t>plain &amp; simple</t></si>'
    + '<si><r><t>rich</t></r><r><t xml:space="preserve"> text</t></r></si>'
    + '<si><t>ph</t><rPh sb="0" eb="1"><t>phonetic</t></rPh></si>'
    + '<si><t/></si>'
    + '</sst>';
  const bytes = buildWorkbook({
    sheets: [{
      name: 'Strings',
      cells: '<c r="A1" t="s"><v>0</v></c>'
        + '<c r="A2" t="s"><v>1</v></c>'
        + '<c r="A3" t="s"><v>2</v></c>'
        + '<c r="A4" t="s"><v>3</v></c>',
    }],
    sharedStrings: ['placeholder'],
    override: { 'xl/sharedStrings.xml': sharedXml },
  });
  const workbook = readXlsxWorkbook(bytes);
  const sheet = workbook.sheets.get('Strings')!;
  assert.deepEqual(sheet.get('A1'), { kind: 'string', value: 'plain & simple' });
  assert.deepEqual(sheet.get('A2'), { kind: 'string', value: 'rich text' });
  assert.deepEqual(sheet.get('A3'), { kind: 'string', value: 'ph' });
  assert.deepEqual(sheet.get('A4'), { kind: 'string', value: '' });

  const outOfRange = buildWorkbook({
    sheets: [{ name: 'S', cells: '<c r="A1" t="s"><v>7</v></c>' }],
    sharedStrings: ['only'],
  });
  assert.equal(codeOf(rejection(() => readXlsxWorkbook(outOfRange))), 'E_COMPETITOR_SUITE_INPUT');
});

test('number formats classify builtin ids and custom format codes', () => {
  assert.equal(classifyNumberFormat(14, null), 'date');
  assert.equal(classifyNumberFormat(18, null), 'time');
  assert.equal(classifyNumberFormat(45, null), 'time');
  assert.equal(classifyNumberFormat(0, null), 'number');
  assert.equal(classifyNumberFormat(164, null), 'number');
  assert.equal(classifyNumberFormat(164, 'yyyy-mm-dd'), 'date');
  assert.equal(classifyNumberFormat(164, 'mm-dd-yy'), 'date');
  assert.equal(classifyNumberFormat(164, 'h:mm'), 'time');
  assert.equal(classifyNumberFormat(164, '[Red]h:mm'), 'time');
  assert.equal(classifyNumberFormat(164, '#,##0.00'), 'number');
  assert.equal(classifyNumberFormat(164, '"day"0.00'), 'number');
  assert.equal(classifyNumberFormat(164, '0.00\\d'), 'number');
  assert.equal(classifyNumberFormat(165, '0.000'), 'number');
});

test('stylesheet parsing tolerates xf defaults and incomplete numFmt declarations', () => {
  const styles = '<?xml version="1.0"?><styleSheet>'
    + '<numFmts count="3">'
    + '<numFmt numFmtId="200" formatCode="yyyy-mm-dd"/>'
    + '<numFmt numFmtId="201"/>'
    + '<numFmt formatCode="h:mm"/>'
    + '</numFmts>'
    + '<cellXfs count="3"><xf applyNumberFormat="1"/><xf numFmtId="200"/><xf numFmtId="999"/></cellXfs>'
    + '</styleSheet>';
  const bytes = buildWorkbook({
    sheets: [{
      name: 'Styles',
      cells: '<c r="A1" s="0"><v>5</v></c><c r="A2" s="1"><v>45000</v></c><c r="A3" s="2"><v>6</v></c>',
    }],
    xfIds: [0],
    override: { 'xl/styles.xml': styles },
  });
  const sheet = readXlsxWorkbook(bytes).sheets.get('Styles')!;
  assert.deepEqual(sheet.get('A1'), { kind: 'number', value: 5 });
  assert.deepEqual(sheet.get('A2'), { kind: 'date', serial: 45000 });
  assert.deepEqual(sheet.get('A3'), { kind: 'number', value: 6 });
});

test('relationships without Id or Target are skipped', () => {
  const bytes = buildWorkbook({
    sheets: [{ name: 'Only', cells: '<c r="A1"><v>1</v></c>' }],
    override: {
      'xl/_rels/workbook.xml.rels': '<Relationships>'
        + '<Relationship Type="worksheet" Target="worksheets/sheet1.xml"/>'
        + '<Relationship Id="rId9" Type="worksheet"/>'
        + '<Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/>'
        + '</Relationships>',
    },
  });
  assert.deepEqual(readXlsxWorkbook(bytes).sheets.get('Only')!.get('A1'), { kind: 'number', value: 1 });
});

test('worksheet cells pick up date and time styles and fall back to numbers', () => {
  const bytes = buildWorkbook({
    sheets: [{
      name: 'Styled',
      cells: '<c r="A1" s="1"><v>45000.5</v></c>'
        + '<c r="A2" s="2"><v>45000</v></c>'
        + '<c r="A3" s="3"><v>0.5</v></c>'
        + '<c r="A4" s="3"><v>1.5</v></c>'
        + '<c r="A5" s="0"><v>3</v></c>'
        + '<c r="A6"><v>4</v></c>'
        + '<c r="A7" s="99"><v>5</v></c>',
    }],
    xfIds: [0, 14, 164, 165],
    numFmts: { 164: 'yyyy-mm-dd', 165: 'h:mm:ss' },
  });
  const sheet = readXlsxWorkbook(bytes).sheets.get('Styled')!;
  assert.deepEqual(sheet.get('A1'), { kind: 'date', serial: 45000.5 });
  assert.deepEqual(sheet.get('A2'), { kind: 'date', serial: 45000 });
  assert.deepEqual(sheet.get('A3'), { kind: 'time', serial: 0.5 });
  assert.deepEqual(sheet.get('A4'), { kind: 'number', value: 1.5 });
  assert.deepEqual(sheet.get('A5'), { kind: 'number', value: 3 });
  assert.deepEqual(sheet.get('A6'), { kind: 'number', value: 4 });
  assert.deepEqual(sheet.get('A7'), { kind: 'number', value: 5 });

  const noParts = readXlsxWorkbook(buildWorkbook({
    sheets: [{ name: 'Plain', cells: '<c r="A1"><v>7</v></c>' }],
    sharedStrings: null,
    xfIds: null,
  }));
  assert.deepEqual(noParts.sheets.get('Plain')!.get('A1'), { kind: 'number', value: 7 });
});

test('worksheet cells cover every SpreadsheetML cell type', () => {
  const cells = '<c r="A1" t="inlineStr"><is><t>inline </t><t>multi</t></is></c>'
    + '<c r="A2" t="str"><v>calc</v></c>'
    + '<c r="A3" t="str"/>'
    + '<c r="A4" t="b"><v>1</v></c>'
    + '<c r="A5" t="b"><v>0</v></c>'
    + '<c r="A6" t="b"/>'
    + '<c r="A7" t="e"><v>#DIV/0!</v></c>'
    + '<c r="A8" t="e"/>'
    + '<c r="A9"><v>12.5</v></c>'
    + '<c r="A10" t="n"><v/></c>'
    + '<c r="A11" t="n"/>'
    + '<c r="A12" t="n"><v>   </v></c>'
    + '<c r="b3" t="s"><v>0</v></c>'
    + '<c r="A13" t="s"><v></v></c>'
    + '<c r="A14" t="s"/>';
  const bytes = buildWorkbook({
    sheets: [{ name: 'Types', cells }],
    sharedStrings: ['s-zero'],
  });
  const sheet = readXlsxWorkbook(bytes).sheets.get('Types')!;
  assert.deepEqual(sheet.get('A1'), { kind: 'string', value: 'inline multi' });
  assert.deepEqual(sheet.get('A2'), { kind: 'string', value: 'calc' });
  assert.deepEqual(sheet.get('A3'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A4'), { kind: 'boolean', value: true });
  assert.deepEqual(sheet.get('A5'), { kind: 'boolean', value: false });
  assert.deepEqual(sheet.get('A6'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A7'), { kind: 'string', value: '#DIV/0!' });
  assert.deepEqual(sheet.get('A8'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A9'), { kind: 'number', value: 12.5 });
  assert.deepEqual(sheet.get('A10'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A11'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A12'), { kind: 'empty' });
  assert.deepEqual(sheet.get('B3'), { kind: 'string', value: 's-zero' });
  assert.deepEqual(sheet.get('A13'), { kind: 'empty' });
  assert.deepEqual(sheet.get('A14'), { kind: 'empty' });
});

test('worksheet cell refusals name the cell problem', () => {
  const cases: readonly [string, string][] = [
    ['<c r="A1"><v>abc</v></c>', 'E_COMPETITOR_SUITE_INPUT'],
    ['<c r="A1" t="d"><v>2024-01-01T00:00:00</v></c>', 'E_COMPETITOR_SUITE_UNSUPPORTED'],
    ['<c t="n"><v>1</v></c>', 'E_COMPETITOR_SUITE_INPUT'],
    ['<c r="A"><v>1</v></c>', 'E_COMPETITOR_SUITE_INPUT'],
  ];
  for (const [cells, code] of cases) {
    assert.equal(
      codeOf(rejection(() => readXlsxWorkbook(buildWorkbook({ sheets: [{ name: 'S', cells }] })))),
      code,
    );
  }
});

test('workbook parts resolve in declaration order and honor relationships', () => {
  const bytes = buildWorkbook({
    sheets: [
      { name: 'Alpha', cells: '<c r="A1"><v>1</v></c>' },
      { name: 'Beta', cells: '<c r="A1"><v>2</v></c>', target: '/xl/worksheets/custom.xml' },
      { name: 'Gamma', cells: '<c r="A1"><v>3</v></c>' },
    ],
  });
  const workbook = readXlsxWorkbook(bytes);
  assert.deepEqual([...workbook.sheetNames], ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(workbook.sheets.get('Beta')!.get('A1'), { kind: 'number', value: 2 });
  assert.equal(workbook.sheets.get('Alpha')!.has('A1'), true);
});

test('workbook structure refusals name the missing part', () => {
  const ok = {
    sheets: [{ name: 'One', cells: '<c r="A1"><v>1</v></c>' }],
    sharedStrings: null,
    xfIds: null,
  };
  assert.equal(
    codeOf(rejection(() => readXlsxWorkbook(buildWorkbook({ ...ok, omit: 'xl/workbook.xml' })))),
    'E_COMPETITOR_SUITE_INPUT',
  );
  assert.equal(
    codeOf(rejection(() => readXlsxWorkbook(buildWorkbook({ ...ok, omit: 'xl/_rels/workbook.xml.rels' })))),
    'E_COMPETITOR_SUITE_INPUT',
  );
  assert.equal(
    codeOf(rejection(() => readXlsxWorkbook(buildWorkbook({ ...ok, omit: 'xl/worksheets/sheet1.xml' })))),
    'E_COMPETITOR_SUITE_INPUT',
  );
  const brokenRels = buildWorkbook({
    ...ok,
    override: { 'xl/_rels/workbook.xml.rels': '<Relationships></Relationships>' },
  });
  assert.equal(codeOf(rejection(() => readXlsxWorkbook(brokenRels))), 'E_COMPETITOR_SUITE_INPUT');
  const noSheets = buildWorkbook({
    ...ok,
    override: {
      'xl/workbook.xml': '<workbook><sheets></sheets></workbook>',
    },
  });
  assert.equal(codeOf(rejection(() => readXlsxWorkbook(noSheets))), 'E_COMPETITOR_SUITE_INPUT');
  const nameless = buildWorkbook({
    ...ok,
    override: {
      'xl/workbook.xml': '<workbook><sheets><sheet sheetId="1" r:id="rId1"/></sheets></workbook>',
    },
  });
  assert.equal(codeOf(rejection(() => readXlsxWorkbook(nameless))), 'E_COMPETITOR_SUITE_INPUT');
  const Anonymous = buildWorkbook({
    ...ok,
    override: {
      'xl/workbook.xml': '<workbook><sheets><sheet name="One" sheetId="1"/></sheets></workbook>',
    },
  });
  assert.equal(codeOf(rejection(() => readXlsxWorkbook(Anonymous))), 'E_COMPETITOR_SUITE_INPUT');
});

test('fixture helpers stay self-consistent for direct XML overrides', () => {
  assert.match(sheetXml('<c r="A1"/>'), /^<\?xml version="1.0"/);
  assert.match(sharedStringsXml(['a', 'b']), /<si><t>a<\/t><\/si><si><t>b<\/t><\/si>/);
  assert.match(stylesXml([0, 14], { 14: 'mm-dd-yy' }), /numFmtId="14" formatCode="mm-dd-yy"/);
  assert.match(stylesXml([0], { 200: 'a&b' }), /formatCode="a&amp;b"/);
  assert.equal(buildZip({}).length, 22);
});
