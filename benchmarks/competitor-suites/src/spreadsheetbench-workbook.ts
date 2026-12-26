// Minimal SpreadsheetML workbook reader for the SpreadsheetBench grader.
//
// The official grader opens both workbooks with openpyxl `data_only=True`,
// which reads the cached cell values (no formula evaluation) and converts
// date-formatted numbers to datetimes. This reader reproduces exactly that
// view without any third-party dependency: an OOXML workbook is a ZIP of XML
// parts, and `node:zlib` already inflates deflate entries.
//
// Supported parts: `xl/workbook.xml` (sheet order), `xl/_rels/workbook.xml.rels`
// (sheet targets), `xl/sharedStrings.xml`, `xl/styles.xml` (number formats) and
// `xl/worksheets/*.xml`. Everything else in the archive is ignored.
//
// Nothing here is imported by a product package.

import { inflateRawSync } from 'node:zlib';
import {
  COMPETITOR_SUITE_ERRORS,
  CompetitorSuiteError,
} from './contract.js';

export type XlsxCell =
  | { readonly kind: 'empty' }
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'date'; readonly serial: number }
  | { readonly kind: 'time'; readonly serial: number }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'boolean'; readonly value: boolean };

export interface XlsxWorkbook {
  readonly sheetNames: readonly string[];
  readonly sheets: ReadonlyMap<string, ReadonlyMap<string, XlsxCell>>;
}

export type XlsxNumberFormatKind = 'number' | 'date' | 'time';

const EMPTY_CELL: XlsxCell = Object.freeze({ kind: 'empty' as const });

// Built-in number format ids that openpyxl treats as dates or times.
// 14-17, 22, 27-36, 50-58 are date; 18-21, 45-47 are time-only.
const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);
const BUILTIN_TIME_IDS = new Set([18, 19, 20, 21, 45, 46, 47]);

interface ZipEntry {
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localOffset: number;
}

function fail(code: string, message: string, details: Record<string, unknown> = {}): never {
  throw new CompetitorSuiteError(code, message, details);
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Index the central directory of a ZIP archive. Stored (0) and deflate (8)
 * entries are accepted; zip64 and encrypted archives are refused explicitly so
 * a malformed workbook fails loudly instead of grading as a zero.
 */
export function readZipDirectory(bytes: Uint8Array): ReadonlyMap<string, ZipEntry> {
  if (bytes.length < 22) {
    fail(COMPETITOR_SUITE_ERRORS.UNSUPPORTED, 'workbook is not a ZIP archive: too short');
  }
  const view = viewOf(bytes);
  const minOffset = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd === -1) {
    fail(COMPETITOR_SUITE_ERRORS.UNSUPPORTED, 'workbook is not a ZIP archive: no end-of-central-directory record');
  }
  const entries = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    fail(COMPETITOR_SUITE_ERRORS.UNSUPPORTED, 'zip64 workbooks are not supported');
  }
  const out = new Map<string, ZipEntry>();
  const decoder = new TextDecoder('utf-8');
  let cursor = directoryOffset;
  for (let index = 0; index < entries; index += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook ZIP central directory is truncated', { index });
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > bytes.length) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook ZIP entry name overruns the archive', { index });
    }
    const name = decoder.decode(bytes.subarray(nameStart, nameEnd));
    out.set(name, { method, compressedSize, uncompressedSize, localOffset });
    cursor = nameEnd + extraLength + commentLength;
  }
  return out;
}

/** Inflate one archive entry, refusing unsupported compression methods. */
export function readZipEntry(
  bytes: Uint8Array,
  entry: ZipEntry,
): Uint8Array {
  const view = viewOf(bytes);
  const offset = entry.localOffset;
  if (offset + 30 > bytes.length || view.getUint32(offset, true) !== 0x04034b50) {
    fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook ZIP local header is malformed', { offset });
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook ZIP entry overruns the archive', { offset });
  }
  const compressed = bytes.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    return compressed;
  }
  if (entry.method === 8) {
    try {
      return new Uint8Array(inflateRawSync(compressed));
    } catch {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook ZIP entry failed to inflate', { offset });
    }
  }
  fail(COMPETITOR_SUITE_ERRORS.UNSUPPORTED, `ZIP compression method ${entry.method} is not supported`);
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    }
    if (body.startsWith('#')) {
      return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    }
    switch (body) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return '\'';
      default: return whole;
    }
  });
}

/**
 * Read one attribute from an XML start tag. Namespace prefixes are accepted
 * for `id`-style attributes, and both quote styles are recognized.
 */
export function readXmlAttribute(tag: string, name: string): string | null {
  const pattern = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
  const match = pattern.exec(tag);
  if (match === null) return null;
  return decodeEntities((match[1] ?? match[2])!);
}

function readPart(
  bytes: Uint8Array,
  directory: ReadonlyMap<string, ZipEntry>,
  name: string,
): string | null {
  const entry = directory.get(name);
  if (entry === undefined) return null;
  return new TextDecoder('utf-8').decode(readZipEntry(bytes, entry));
}

function sheetTargets(relsXml: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of relsXml.matchAll(/<Relationship(?=[\s/>])[^>]*>/g)) {
    const tag = match[0];
    const id = readXmlAttribute(tag, 'Id');
    const target = readXmlAttribute(tag, 'Target');
    if (id === null || target === null) continue;
    const normalized = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    out.set(id, normalized);
  }
  return out;
}

function parseSharedStrings(xml: string): readonly string[] {
  const out: string[] = [];
  for (const match of xml.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g)) {
    const body = match[1]!.replace(/<rPh(?:\s[^>]*)?>[\s\S]*?<\/rPh>/g, '');
    let text = '';
    for (const textMatch of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
      text += decodeEntities(textMatch[1]!);
    }
    out.push(text);
  }
  return out;
}

function dateTokens(formatCode: string): { hasDate: boolean; hasTime: boolean } {
  // Strip quoted literals, bracketed conditions/colors and escaped characters
  // the way openpyxl's is_date_format does before scanning for y/m/d/h/s.
  const stripped = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .replace(/_.?/g, '')
    .replace(/\*.?/g, '');
  const hasDate = /[yd]/i.test(stripped);
  const hasTime = /[hs]/i.test(stripped);
  return { hasDate, hasTime };
}

/**
 * Classify one number format id (and optional format code) as a plain number,
 * a date or a time-only format. Built-in ids are resolved first; custom codes
 * fall back to the token scan.
 */
export function classifyNumberFormat(numFmtId: number, formatCode: string | null): XlsxNumberFormatKind {
  if (BUILTIN_TIME_IDS.has(numFmtId)) return 'time';
  if (BUILTIN_DATE_IDS.has(numFmtId)) return 'date';
  if (numFmtId < 164 || formatCode === null) return 'number';
  const { hasDate, hasTime } = dateTokens(formatCode);
  if (hasDate) return 'date';
  if (hasTime) return 'time';
  return 'number';
}

interface StyleBook {
  readonly xfFormats: readonly XlsxNumberFormatKind[];
}

function parseStyles(xml: string | null): StyleBook {
  if (xml === null) return { xfFormats: [] };
  const codes = new Map<number, string>();
  for (const match of xml.matchAll(/<numFmt(?=\s)[^>]*>/g)) {
    const id = readXmlAttribute(match[0], 'numFmtId');
    const code = readXmlAttribute(match[0], 'formatCode');
    if (id !== null && code !== null) codes.set(Number(id), code);
  }
  const block = /<cellXfs(?:\s[^>]*)?>([\s\S]*?)<\/cellXfs>/.exec(xml);
  const xfFormats: XlsxNumberFormatKind[] = [];
  if (block !== null) {
    for (const match of block[1]!.matchAll(/<xf(?=\s|\/)[^>]*>/g)) {
      const raw = readXmlAttribute(match[0], 'numFmtId');
      const id = raw === null ? 0 : Number(raw);
      xfFormats.push(classifyNumberFormat(id, codes.get(id) ?? null));
    }
  }
  return { xfFormats };
}

function parseCellText(body: string): string | null {
  const valueMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(body);
  if (valueMatch !== null) return decodeEntities(valueMatch[1]!);
  if (/<v\s*\/>/.test(body)) return '';
  return null;
}

function parseInlineString(body: string): string {
  let text = '';
  for (const match of body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
    text += decodeEntities(match[1]!);
  }
  return text;
}

function numberCell(value: number, style: XlsxNumberFormatKind): XlsxCell {
  if (style === 'date') return { kind: 'date', serial: value };
  if (style === 'time' && value >= 0 && value < 1) return { kind: 'time', serial: value };
  return { kind: 'number', value };
}

function parseSheetXml(
  xml: string,
  sharedStrings: readonly string[],
  styles: StyleBook,
): ReadonlyMap<string, XlsxCell> {
  const cells = new Map<string, XlsxCell>();
  for (const match of xml.matchAll(/<c(?=[\s/>])([^>/]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const attributes = match[1]!;
    const body = match[2] ?? '';
    const reference = readXmlAttribute(attributes, 'r');
    if (reference === null || !/^[A-Za-z]+[0-9]+$/.test(reference)) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'worksheet cell has no valid reference', { reference });
    }
    const cellRef = reference.toUpperCase();
    const type = readXmlAttribute(attributes, 't') ?? 'n';
    const styleIndexRaw = readXmlAttribute(attributes, 's');
    const styleIndex = styleIndexRaw === null ? 0 : Number(styleIndexRaw);
    const style = styles.xfFormats[styleIndex] ?? 'number';
    const rawValue = parseCellText(body);
    let cell: XlsxCell;
    if (type === 's') {
      if (rawValue === null || rawValue.length === 0) {
        cell = EMPTY_CELL;
      } else {
        const index = Number(rawValue);
        if (!Number.isInteger(index) || index < 0 || index >= sharedStrings.length) {
          fail(COMPETITOR_SUITE_ERRORS.INPUT, 'shared string index is out of range', { cellRef, index: rawValue });
        }
        cell = { kind: 'string', value: sharedStrings[index]! };
      }
    } else if (type === 'inlineStr') {
      cell = { kind: 'string', value: parseInlineString(body) };
    } else if (type === 'str') {
      cell = rawValue === null ? EMPTY_CELL : { kind: 'string', value: rawValue };
    } else if (type === 'b') {
      cell = rawValue === null ? EMPTY_CELL : { kind: 'boolean', value: rawValue === '1' };
    } else if (type === 'e') {
      cell = rawValue === null ? EMPTY_CELL : { kind: 'string', value: rawValue };
    } else if (type === 'n') {
      if (rawValue === null || rawValue.trim().length === 0) {
        cell = EMPTY_CELL;
      } else {
        const value = Number(rawValue);
        if (Number.isNaN(value)) {
          fail(COMPETITOR_SUITE_ERRORS.INPUT, 'worksheet numeric cell is not a number', { cellRef, rawValue });
        }
        cell = numberCell(value, style);
      }
    } else {
      fail(COMPETITOR_SUITE_ERRORS.UNSUPPORTED, `worksheet cell type ${type} is not supported`, { cellRef, type });
    }
    cells.set(cellRef, cell);
  }
  return cells;
}

/**
 * Read one workbook from its raw `.xlsx` bytes into per-sheet cell maps.
 * Cell references are upper-cased (`B12`); sheet order is the workbook order,
 * which is what openpyxl exposes as `sheetnames[0]`.
 */
export function readXlsxWorkbook(bytes: Uint8Array): XlsxWorkbook {
  const directory = readZipDirectory(bytes);
  const workbookXml = readPart(bytes, directory, 'xl/workbook.xml');
  if (workbookXml === null) {
    fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook part xl/workbook.xml is missing');
  }
  const relsXml = readPart(bytes, directory, 'xl/_rels/workbook.xml.rels');
  if (relsXml === null) {
    fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook part xl/_rels/workbook.xml.rels is missing');
  }
  const targets = sheetTargets(relsXml);
  const sharedXml = readPart(bytes, directory, 'xl/sharedStrings.xml');
  const sharedStrings = sharedXml === null ? [] : parseSharedStrings(sharedXml);
  const styles = parseStyles(readPart(bytes, directory, 'xl/styles.xml'));
  const sheetNames: string[] = [];
  const sheets = new Map<string, ReadonlyMap<string, XlsxCell>>();
  for (const match of workbookXml.matchAll(/<sheet(?=[\s/>])[^>]*>/g)) {
    const tag = match[0];
    const name = readXmlAttribute(tag, 'name');
    const relId = readXmlAttribute(tag, 'id');
    if (name === null || relId === null) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook sheet entry lacks a name or relationship id');
    }
    const target = targets.get(relId);
    if (target === undefined) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook sheet target is missing from rels', { name, relId });
    }
    const sheetXml = readPart(bytes, directory, target);
    if (sheetXml === null) {
      fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook sheet part is missing', { name, target });
    }
    sheetNames.push(name);
    sheets.set(name, parseSheetXml(sheetXml, sharedStrings, styles));
  }
  if (sheetNames.length === 0) {
    fail(COMPETITOR_SUITE_ERRORS.INPUT, 'workbook declares no sheets');
  }
  return { sheetNames: Object.freeze(sheetNames), sheets };
}

/** Expose the empty-cell singleton for the grader's default lookups. */
export const XLSX_EMPTY_CELL: XlsxCell = EMPTY_CELL;
