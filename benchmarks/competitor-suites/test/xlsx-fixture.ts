// Test-only fixtures: hand-built OOXML workbooks and ZIP archives.
// Nothing in this file is imported by the library or by a product package.

import { deflateRawSync } from 'node:zlib';

export interface ZipBuildOptions {
  readonly deflate?: boolean;
  readonly method?: number;
}

/** Encode a minimal ZIP archive with the given entries (stored or deflated). */
export function buildZip(
  files: Readonly<Record<string, string>>,
  options: ZipBuildOptions = {},
): Uint8Array {
  const encoder = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBytes = encoder.encode(name);
    const raw = encoder.encode(content);
    const method = options.method ?? (options.deflate === true ? 8 : 0);
    const payload = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(8, method, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(20, payload.length, true);
    centralView.setUint32(24, raw.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    locals.push(local, payload);
    centrals.push(central);
    offset += local.length + payload.length;
  }
  const centralSize = centrals.reduce((total, entry) => total + entry.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(10, centrals.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + 22);
  let cursor = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

export function sheetXml(cells: string): string {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${cells}</sheetData></worksheet>`;
}

export function sharedStringsXml(items: readonly string[]): string {
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + items.map((item) => `<si><t>${item}</t></si>`).join('')
    + '</sst>';
}

export function stylesXml(
  xfIds: readonly number[],
  numFmts: Readonly<Record<number, string>> = {},
): string {
  const numFmtTags = Object.entries(numFmts)
    .map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${code.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"/>`)
    .join('');
  const xfTags = xfIds.map((id) => `<xf numFmtId="${id}" applyNumberFormat="1"/>`).join('');
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<numFmts count="${Object.keys(numFmts).length}">${numFmtTags}</numFmts>`
    + `<cellXfs count="${xfIds.length}">${xfTags}</cellXfs>`
    + '</styleSheet>';
}

export interface SheetFixture {
  readonly name: string;
  /** Inner `<sheetData>` XML. Defaults to an empty sheet. */
  readonly cells?: string;
  /** Full worksheet XML override (wins over `cells`). */
  readonly xml?: string;
  /** Override the relationship target for this sheet. */
  readonly target?: string;
}

export interface WorkbookFixture {
  readonly sheets: readonly SheetFixture[];
  /** Shared string table contents; `null` omits `xl/sharedStrings.xml`. */
  readonly sharedStrings?: readonly string[] | null;
  /** `cellXfs` number format ids; `null` omits `xl/styles.xml`. */
  readonly xfIds?: readonly number[] | null;
  readonly numFmts?: Readonly<Record<number, string>>;
  readonly deflate?: boolean;
  /** Omit one part by archive path, to exercise missing-part refusals. */
  readonly omit?: string;
  /** Replace one part's XML by archive path. */
  readonly override?: Readonly<Record<string, string>>;
}

/** Build a complete workbook archive from parts. */
export function buildWorkbook(fixture: WorkbookFixture): Uint8Array {
  const files: Record<string, string> = {};
  const workbookXml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<sheets>'
    + fixture.sheets.map((sheet, index) => `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
    + '</sheets></workbook>';
  const relsXml = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + fixture.sheets.map((sheet, index) => `<Relationship Id="rId${index + 1}" `
      + `Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" `
      + `Target="${sheet.target ?? `worksheets/sheet${index + 1}.xml`}"/>`).join('')
    + '</Relationships>';
  files['xl/workbook.xml'] = workbookXml;
  files['xl/_rels/workbook.xml.rels'] = relsXml;
  fixture.sheets.forEach((sheet, index) => {
    const target = sheet.target ?? `worksheets/sheet${index + 1}.xml`;
    const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    files[path] = sheet.xml ?? sheetXml(sheet.cells ?? '');
  });
  if (fixture.sharedStrings !== null) {
    files['xl/sharedStrings.xml'] = sharedStringsXml(fixture.sharedStrings ?? []);
  }
  if (fixture.xfIds !== null) {
    files['xl/styles.xml'] = stylesXml(fixture.xfIds ?? [0], fixture.numFmts ?? {});
  }
  for (const [path, xml] of Object.entries(fixture.override ?? {})) {
    files[path] = xml;
  }
  if (fixture.omit !== undefined) delete files[fixture.omit];
  return buildZip(files, { deflate: fixture.deflate === true });
}
