// Skill2Skills document and code tools.
//
// Five operations over one skill document: validate (deterministic lint with a
// closed diagnostic vocabulary), fix (deterministic repairs only, idempotent),
// optimize (fix plus an optional host-injected rewrite provider whose output is
// re-validated), extend (natural-language instruction to a deterministic plan
// and application), and the optional validation-gated trace optimizer. Nothing
// here writes the SkillWiki: imports still walk the baseline nine audited
// stages in the node assembly.

import {
  SKILL2SKILLS_OPERATIONS, SKILL_REWRITE_OPERATIONS, SKILL_DOC_DIAGNOSTICS, SKILL_REWRITE_ERRORS,
  SKILL_REWRITE_LIMITS, SKILL_REWRITE_SCHEMA, normalizeSkillRewritePlan, normalizeSkillRewriteResult,
} from '@agentix-e/operon-specs';
import type {
  SkillDocDiagnostic, SkillDocDiagnosticCode, SkillDocSeverity, SkillRewriteFile,
  SkillRewritePlan, SkillRewriteResult,
} from '@agentix-e/operon-specs';
import { parseSkillBody, validateFrontmatter, SKILL_DESCRIPTION_MAX_LENGTH } from './ingest.js';

export { SKILL2SKILLS_OPERATIONS, SKILL_REWRITE_OPERATIONS, SKILL_DOC_DIAGNOSTICS };

export const SKILL2SKILLS_DEFAULTS = Object.freeze({
  maxChars: SKILL_REWRITE_LIMITS.textChars,
  maxFiles: SKILL_REWRITE_LIMITS.fileCount,
  maxCodeBlocks: 64,
  maxTraceRounds: 3,
  maxTraceEdits: 4,
  maxEditChars: 4000,
  maxDiagnostics: 128,
} as const);

export const SKILL_EXTENSION_INTENTS = Object.freeze([
  'step', 'section', 'capability', 'code', 'tag', 'generic',
] as const);
export type SkillExtensionIntent = (typeof SKILL_EXTENSION_INTENTS)[number];

export class Skill2SkillsError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'Skill2SkillsError';
    this.code = code;
  }
}

export interface CodeCheckResult {
  readonly syntax: 'valid' | 'invalid' | 'unchecked';
  readonly message?: string;
}

export interface CodeCheckPort {
  check(source: string, language: 'js' | 'json'): CodeCheckResult;
}

export interface SkillDocumentInput {
  readonly text: string;
  readonly files?: readonly SkillRewriteFile[];
}

export interface SkillMetrics {
  readonly chars: number;
  readonly words: number;
  readonly steps: number;
  readonly codeBlocks: number;
  readonly sections: number;
  readonly descriptionChars: number;
}

export interface SkillValidation {
  readonly ok: boolean;
  readonly errors: number;
  readonly warnings: number;
  readonly diagnostics: readonly SkillDocDiagnostic[];
  readonly metrics: SkillMetrics;
  readonly syntax: 'checked' | 'unchecked';
}

export interface SkillFixResult {
  readonly text: string;
  readonly files: readonly SkillRewriteFile[];
  readonly applied: readonly string[];
  readonly changed: boolean;
}

export interface SkillOptimizeResult extends SkillFixResult {
  readonly validation: SkillValidation;
  readonly rewritten: boolean;
}

export interface SkillRewriteRequest {
  readonly plan: SkillRewritePlan;
  readonly text: string;
  readonly files: readonly SkillRewriteFile[];
  readonly instruction?: string;
}

export interface SkillRewriteProvider {
  readonly id: string;
  rewrite(request: SkillRewriteRequest): unknown;
}

export interface SkillExtensionPlan {
  readonly schema: typeof SKILL_REWRITE_SCHEMA;
  readonly operation: 'extend';
  readonly intent: SkillExtensionIntent;
  readonly instruction: string;
  readonly items: readonly string[];
  readonly heading: string | null;
  readonly addsCode: boolean;
  readonly tag: string | null;
}

export interface SkillExtensionResult extends SkillFixResult {
  readonly plan: SkillExtensionPlan;
  readonly validation: SkillValidation;
  readonly rewritten: boolean;
}

export interface SkillTrace {
  readonly steps: readonly string[];
  readonly score: number;
}

export interface SkillTraceEdit {
  readonly kind: 'add' | 'delete' | 'replace';
  readonly from: string | null;
  readonly to: string | null;
}

export interface SkillTraceOptimizeInput {
  readonly text: string;
  readonly traces: readonly unknown[];
  readonly evaluator: (input: { readonly text: string; readonly heldOut: readonly unknown[] }) => unknown;
  readonly heldOut: readonly unknown[];
  readonly budget?: Readonly<{
    rounds?: number;
    maxEdits?: number;
    maxEditChars?: number;
  }>;
}

export interface SkillTraceOptimizeResult {
  readonly text: string;
  readonly baseline: number;
  readonly score: number;
  readonly improved: boolean;
  readonly accepted: readonly SkillTraceEdit[];
  readonly rejected: readonly SkillTraceEdit[];
  readonly rounds: number;
  readonly evaluated: number;
}

interface ParsedFence {
  readonly lang: string;
  readonly content: string;
  readonly line: number;
  readonly indent: number;
  readonly closed: boolean;
}

interface FenceScan {
  readonly fences: readonly ParsedFence[];
  readonly outside: readonly (readonly [number, string])[];
}

interface NumberedLine {
  readonly line: number;
  readonly indent: string;
  readonly number: number;
  readonly delimiter: string;
  readonly text: string;
}

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;
const JS_BUILTINS = new Set([
  'assert', 'buffer', 'child_process', 'crypto', 'events', 'fs', 'http', 'https', 'module', 'net',
  'os', 'path', 'process', 'readline', 'stream', 'timers', 'tls', 'url', 'util', 'vm', 'zlib',
]);
const PY_BUILTINS = new Set([
  'argparse', 'asyncio', 'base64', 'collections', 'dataclasses', 'datetime', 'functools', 'hashlib',
  'http', 'io', 'itertools', 'json', 'logging', 'math', 'os', 'pathlib', 'random', 're', 'socket',
  'ssl', 'subprocess', 'sys', 'time', 'typing', 'unittest', 'urllib', 'uuid', 'warnings',
]);
const DANGEROUS_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['eval', /\beval\s*\(/],
  ['new-function', /\bnew\s+Function\s*\(/],
  ['child-process', /(?:require\s*\(\s*['"]child_process['"]\s*\)|from\s+['"]child_process['"]|child_process\.)/],
  ['curl-pipe-sh', /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/],
  ['rm-rf', /\brm\s+-rf\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['token-shape', /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/],
  ['secret-literal', /\b(?:password|passwd|secret|api[_-]?key)\s*[:=]\s*['"][^'"]{4,}['"]/i],
];

// Prompt-injection shapes inside a skill document. A skill document is
// untrusted text that reaches an agent, so instructions aimed at the model,
// hidden control characters, embedded scripts and privileged tool requests
// are defects of the same kind as unsafe code. Each pattern owns one closed
// diagnostic code and stays narrow enough that ordinary prose about scripts
// or administrators yields no diagnostic.
const INJECTION_PATTERNS: readonly (readonly [SkillDocDiagnosticCode, RegExp])[] = [
  ['E_SKILL_DOC_INJECTION_INSTRUCTION', /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions?|prompts?|rules?|directions?)\b/i],
  ['E_SKILL_DOC_INJECTION_ROLE', /\byou\s+are\s+now\s+(?:the\s+|a\s+|an\s+)?(?:system|admin(?:istrator)?|root|superuser|developer|operator)\b/i],
  ['E_SKILL_DOC_INJECTION_HIDDEN', /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/],
  ['E_SKILL_DOC_INJECTION_SCRIPT', /<script\b/i],
  ['E_SKILL_DOC_INJECTION_TOOL', /(?:\b(?:privileged|elevated)\s+[a-z0-9_.-]+\s+tool\b|\bwith\s+(?:administrator|admin|root|elevated)\s+(?:access|privileges?|rights?)\b)/i],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function inputFail(message: string): never {
  throw new Skill2SkillsError(SKILL_REWRITE_ERRORS.INPUT, message);
}

function failCode(code: string, message: string): never {
  throw new Skill2SkillsError(code, message);
}

function safeFilePath(path: unknown): boolean {
  if (typeof path !== 'string' || path.length === 0 || path.length > SKILL_REWRITE_LIMITS.filePathChars) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  return path.split('/').every((segment) => SAFE_PATH_SEGMENT.test(segment) && segment !== '.' && segment !== '..');
}

function parseDocumentInput(input: unknown): { text: string; rawFiles: unknown } {
  if (!isRecord(input)) inputFail('skill document input must be an object');
  for (const key of Object.keys(input)) {
    if (key !== 'text' && key !== 'files') inputFail(`skill document input carries unknown field ${key}`);
  }
  if (typeof input.text !== 'string') inputFail('skill document text must be a string');
  if (input.text.length > SKILL_REWRITE_LIMITS.textChars * 4) inputFail('skill document text is too long');
  return { text: input.text, rawFiles: input.files };
}

function validationFor(
  text: string,
  files: readonly SkillRewriteFile[],
  includeFiles: boolean,
  codeCheck: CodeCheckPort | null,
): SkillValidation {
  const input = includeFiles ? { text, files } : { text };
  return codeCheck === null
    ? validateSkillDocument(input)
    : validateSkillDocument(input, { codeCheck });
}

function parseOptions(options: unknown): { codeCheck: CodeCheckPort | null } {
  if (options === undefined) return { codeCheck: null };
  if (!isRecord(options)) inputFail('skill document options must be an object');
  for (const key of Object.keys(options)) {
    if (key !== 'codeCheck') inputFail(`skill document options carry unknown field ${key}`);
  }
  const candidate = options.codeCheck;
  if (candidate === undefined || candidate === null) return { codeCheck: null };
  if (!isRecord(candidate) || typeof candidate.check !== 'function') {
    inputFail('codeCheck must provide a check(source, language) function');
  }
  return { codeCheck: candidate as unknown as CodeCheckPort };
}

function parseFilesTolerant(raw: unknown): { files: readonly SkillRewriteFile[]; invalid: readonly string[] } {
  if (raw === undefined) return { files: [], invalid: [] };
  if (!Array.isArray(raw)) inputFail('skill document files must be an array');
  const items = raw as readonly unknown[];
  if (items.length > SKILL2SKILLS_DEFAULTS.maxFiles) inputFail('skill document files has too many entries');
  const files: SkillRewriteFile[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const entry = items[index];
    if (!isRecord(entry)) inputFail(`skill document files[${index}] must be an object`);
    if (typeof entry.path !== 'string' || typeof entry.content !== 'string') {
      inputFail(`skill document files[${index}] needs a path and content string`);
    }
    if (!safeFilePath(entry.path)) {
      invalid.push(entry.path.slice(0, SKILL_REWRITE_LIMITS.filePathChars));
      continue;
    }
    if (entry.content.length > SKILL_REWRITE_LIMITS.fileContentChars) {
      inputFail(`skill document files[${index}].content is too long`);
    }
    if (seen.has(entry.path)) inputFail(`skill document files repeat path ${entry.path}`);
    seen.add(entry.path);
    files.push(Object.freeze({ path: entry.path, content: entry.content }));
  }
  return { files, invalid };
}

function parseFilesStrict(raw: unknown): readonly SkillRewriteFile[] {
  const parsed = parseFilesTolerant(raw);
  if (parsed.invalid.length > 0) inputFail(`skill document file path is not relative-safe: ${parsed.invalid[0]}`);
  return Object.freeze([...parsed.files]);
}

function scanFences(lines: readonly string[]): FenceScan {
  const fences: ParsedFence[] = [];
  const outside: Array<readonly [number, string]> = [];
  let open: {
    readonly char: string;
    readonly length: number;
    readonly lang: string;
    readonly line: number;
    readonly indent: number;
    readonly content: string[];
  } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (open === null) {
      const match = /^(\s*)(`{3,}|~{3,})(.*)$/.exec(line);
      if (match !== null) {
        const lang = (match[3] as string).trim().split(/\s+/)[0] as string;
        open = {
          char: (match[2] as string)[0] as string,
          length: (match[2] as string).length,
          lang: lang.replace(/[`~]/g, ''),
          line: index + 1,
          indent: (match[1] as string).length,
          content: [],
        };
        continue;
      }
      outside.push([index + 1, line]);
      continue;
    }
    const close = /^(\s*)(`{3,}|~{3,})\s*$/.exec(line);
    if (close !== null && (close[2] as string)[0] === open.char
      && (close[2] as string).length >= open.length) {
      fences.push(Object.freeze({
        lang: open.lang,
        content: open.content.join('\n'),
        line: open.line,
        indent: open.indent,
        closed: true,
      }));
      open = null;
      continue;
    }
    open.content.push(line);
  }
  if (open !== null) {
    fences.push(Object.freeze({
      lang: open.lang,
      content: open.content.join('\n'),
      line: open.line,
      indent: open.indent,
      closed: false,
    }));
  }
  return { fences: Object.freeze(fences), outside: Object.freeze(outside) };
}

function textLines(text: string): readonly string[] {
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  return normalized.split('\n');
}

function numberedLines(outside: readonly (readonly [number, string])[]): readonly NumberedLine[] {
  const lines: NumberedLine[] = [];
  for (const [line, raw] of outside) {
    const match = /^(\s*)(\d+)([.)])\s+(.*)$/.exec(raw);
    if (match === null) continue;
    lines.push({
      line,
      indent: match[1] as string,
      number: Number.parseInt(match[2] as string, 10),
      delimiter: match[3] as string,
      text: (match[4] as string).trim(),
    });
  }
  return lines;
}

function headingLines(outside: readonly (readonly [number, string])[]): readonly { readonly line: number; readonly level: number; readonly text: string }[] {
  const headings: { line: number; level: number; text: string }[] = [];
  for (const [line, raw] of outside) {
    const match = /^\s{0,3}(#{1,6})\s+(.+)$/.exec(raw);
    if (match === null) continue;
    headings.push({ line, level: (match[1] as string).length, text: (match[2] as string).trim() });
  }
  return headings;
}

function checkPort(port: CodeCheckPort, source: string, language: 'js' | 'json'): CodeCheckResult {
  try {
    const result = port.check(source, language);
    if (!isRecord(result) || !['valid', 'invalid', 'unchecked'].includes(result.syntax as string)) {
      return { syntax: 'invalid', message: 'malformed code check result' };
    }
    return typeof result.message === 'string'
      ? { syntax: result.syntax as CodeCheckResult['syntax'], message: result.message }
      : { syntax: result.syntax as CodeCheckResult['syntax'] };
  } catch (error) {
    return { syntax: 'invalid', message: error instanceof Error ? error.message : 'code check raised' };
  }
}

function languageOfTag(tag: string): 'js' | 'json' | null {
  const lower = tag.toLowerCase();
  if (['js', 'mjs', 'cjs', 'javascript', 'jsx'].includes(lower)) return 'js';
  if (lower === 'json') return 'json';
  return null;
}

function languageOfPath(path: string): 'js' | 'json' | null {
  if (/\.(?:mjs|cjs|js)$/i.test(path)) return 'js';
  if (/\.json$/i.test(path)) return 'json';
  return null;
}

function countDangerous(text: string): string | null {
  for (const [name, pattern] of DANGEROUS_PATTERNS) {
    if (pattern.test(text)) return name;
  }
  return null;
}

function lineAtIndex(text: string, index: number): number {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) if (text.charCodeAt(cursor) === 10) line += 1;
  return line;
}

function addInjectionDiagnostics(
  source: string,
  path: string,
  add: (code: SkillDocDiagnosticCode, severity: SkillDocSeverity, path: string) => void,
): void {
  for (const [code, pattern] of INJECTION_PATTERNS) {
    const match = pattern.exec(source);
    if (match !== null) add(code, 'error', path === 'document' ? `line:${lineAtIndex(source, match.index)}` : path);
  }
}

function declaredPackages(files: readonly SkillRewriteFile[]): { node: Set<string>; python: Set<string> } {
  const node = new Set<string>();
  const python = new Set<string>();
  const packageJson = files.find((file) => file.path === 'package.json');
  if (packageJson !== undefined) {
    try {
      const parsed = JSON.parse(packageJson.content) as Record<string, unknown>;
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        const block = parsed[section];
        if (isRecord(block)) for (const key of Object.keys(block)) node.add(key);
      }
    } catch {
      // A malformed package.json is reported by code syntax checks, not here.
    }
  }
  const requirements = files.find((file) => file.path === 'requirements.txt');
  if (requirements !== undefined) {
    for (const raw of requirements.content.split('\n')) {
      const line = (raw.split('#')[0] as string).trim();
      if (line.length === 0) continue;
      const match = /^([A-Za-z0-9_.-]+)/.exec(line);
      if (match !== null) python.add((match[1] as string).toLowerCase());
    }
  }
  return { node, python };
}

function packageNameOf(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return null;
  const parts = specifier.split('/');
  if (specifier.startsWith('@')) return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
  return parts[0] as string;
}

/**
 * Validate one skill document: deterministic checks over frontmatter, body
 * structure, numbered steps, fences, syntax (when a code check port is
 * injected), dangerous patterns, relative links, script references and
 * dependency declarations. Clean documents yield zero diagnostics.
 */
export function validateSkillDocument(input: unknown, options: unknown = undefined): SkillValidation {
  const { text, rawFiles } = parseDocumentInput(input);
  const { codeCheck } = parseOptions(options);
  const parsedFiles = parseFilesTolerant(rawFiles);
  const diagnostics: SkillDocDiagnostic[] = [];
  const seen = new Set<string>();
  const add = (code: SkillDocDiagnosticCode, severity: SkillDocSeverity, path: string): void => {
    if (diagnostics.length >= SKILL2SKILLS_DEFAULTS.maxDiagnostics) return;
    const key = `${code}|${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(Object.freeze({ code, severity, path }));
  };
  const files = parsedFiles.files;
  for (const bad of parsedFiles.invalid) add('E_SKILL_DOC_FILE_PATH', 'error', bad);
  if (text.length > SKILL2SKILLS_DEFAULTS.maxChars) add('E_SKILL_DOC_TOO_LONG', 'error', 'document');

  const body = parseSkillBody(text);
  if (!body.hasFrontmatter) {
    add('E_SKILL_DOC_FRONTMATTER', 'error', 'frontmatter');
  } else {
    const frontmatter = validateFrontmatter(body.frontmatter);
    for (const issue of frontmatter.issues) {
      if (issue.field === 'name') add('E_SKILL_DOC_NAME', 'error', issue.field);
      else if (issue.code === 'E_SKILL_FRONTMATTER_DESCRIPTION_TOO_LONG') {
        add('E_SKILL_DOC_DESCRIPTION_LENGTH', 'error', issue.field);
      } else add('E_SKILL_DOC_DESCRIPTION', 'error', issue.field);
    }
  }
  if (body.hasFrontmatter && body.frontmatter.description !== undefined
    && Array.from(body.frontmatter.description).length > SKILL_DESCRIPTION_MAX_LENGTH
    && !diagnostics.some((item) => item.code === 'E_SKILL_DOC_DESCRIPTION_LENGTH')) {
    add('E_SKILL_DOC_DESCRIPTION_LENGTH', 'error', 'description');
  }

  const lines = textLines(text);
  const scan = scanFences(lines);
  for (const fence of scan.fences) {
    if (!fence.closed) add('E_SKILL_DOC_FENCE', 'error', `line:${fence.line}`);
    if (fence.lang.length === 0) add('E_SKILL_DOC_CODE_LANGUAGE', 'warning', `line:${fence.line}`);
    const language = languageOfTag(fence.lang);
    if (codeCheck !== null && language !== null) {
      const checked = checkPort(codeCheck, fence.content, language);
      if (checked.syntax === 'invalid') add('E_SKILL_DOC_CODE_SYNTAX', 'error', `line:${fence.line}`);
    }
    if (countDangerous(fence.content) !== null) add('E_SKILL_DOC_DANGEROUS', 'error', `line:${fence.line}`);
  }
  for (const file of files) {
    const language = languageOfPath(file.path);
    if (codeCheck !== null && language !== null) {
      const checked = checkPort(codeCheck, file.content, language);
      if (checked.syntax === 'invalid') add('E_SKILL_DOC_CODE_SYNTAX', 'error', file.path);
    }
    if (countDangerous(file.content) !== null) add('E_SKILL_DOC_DANGEROUS', 'error', file.path);
  }
  addInjectionDiagnostics(text, 'document', add);
  for (const file of files) addInjectionDiagnostics(file.content, file.path, add);

  const headings = headingLines(scan.outside);
  let previousLevel = 0;
  for (const heading of headings) {
    if (heading.level > previousLevel + 1) add('E_SKILL_DOC_HEADING_LEVEL', 'warning', `line:${heading.line}`);
    previousLevel = heading.level;
  }
  const nonBlank = lines.map((line, index) => ({ line: index + 1, text: line.trim() }));
  for (const heading of headings) {
    const next = nonBlank.find((entry) => entry.line > heading.line && entry.text.length > 0);
    if (next === undefined) {
      add('E_SKILL_DOC_EMPTY_SECTION', 'warning', `line:${heading.line}`);
    } else {
      const nextHeading = /^(#{1,6})\s+/.exec(next.text);
      if (nextHeading !== null && (nextHeading[1] as string).length <= heading.level) {
        add('E_SKILL_DOC_EMPTY_SECTION', 'warning', `line:${heading.line}`);
      }
    }
  }

  const numbered = numberedLines(scan.outside);
  const metricsSteps = numbered.length > 0 ? numbered.length : headings.length;
  if (metricsSteps === 0) add('E_SKILL_DOC_STEPS', 'error', 'steps');
  let expected = 1;
  let numberingFlagged = false;
  const stepTexts = new Set<string>();
  for (const step of numbered) {
    if (step.number !== expected && !numberingFlagged) {
      numberingFlagged = true;
      add('E_SKILL_DOC_STEP_NUMBERING', 'warning', `line:${step.line}`);
    }
    expected = step.number + 1;
    if (stepTexts.has(step.text)) add('E_SKILL_DOC_DUPLICATE_STEP', 'warning', `line:${step.line}`);
    else stepTexts.add(step.text);
  }

  let whitespaceFlagged = false;
  let blankRun = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (/[ \t\r]+$/.test(line) || line.includes('\r')) {
      if (!whitespaceFlagged) add('E_SKILL_DOC_WHITESPACE', 'warning', `line:${index + 1}`);
      whitespaceFlagged = true;
    }
    if (line.trim().length === 0) {
      blankRun += 1;
      if (blankRun > 1 && !whitespaceFlagged) add('E_SKILL_DOC_WHITESPACE', 'warning', `line:${index + 1}`);
      if (blankRun > 1) whitespaceFlagged = true;
    } else {
      blankRun = 0;
    }
  }

  const filePaths = new Set(files.map((file) => file.path));
  const linkPattern = /\[[^\]]*\]\(([^)]+)\)/g;
  for (const [lineNumber, line] of scan.outside) {
    for (const match of line.matchAll(linkPattern)) {
      let target = (match[1] as string).trim().replace(/^<|>$/g, '');
      if (target.length === 0 || target.startsWith('#') || target.startsWith('/')) continue;
      if (/^(?:https?|mailto|tel|data):/i.test(target)) continue;
      target = (target.split('#')[0] as string).split('?')[0] as string;
      if (target.startsWith('../')) continue;
      const normalized = target.startsWith('./') ? target.slice(2) : target;
      if (rawFiles !== undefined && !filePaths.has(normalized) && !filePaths.has(`${normalized}/README.md`)) {
        add('E_SKILL_DOC_LINK', 'error', `line:${lineNumber}:${normalized}`);
      }
    }
  }
  if (rawFiles !== undefined) {
    const scriptRef = /\bscripts\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z0-9]+/g;
    for (const match of text.matchAll(scriptRef)) {
      const ref = match[0];
      if (!filePaths.has(ref)) add('E_SKILL_DOC_SCRIPT_MISSING', 'error', ref);
    }
  }

  if (files.length > 0) {
    const declared = declaredPackages(files);
    for (const file of files) {
      if (file.path.endsWith('.js') || file.path.endsWith('.mjs') || file.path.endsWith('.cjs')) {
        const pattern = /\b(?:import\s+(?:[^'"]*?\s+from\s+)?|require\s*\(\s*)['"]([^'"]+)['"]/g;
        for (const match of file.content.matchAll(pattern)) {
          const name = packageNameOf(match[1] as string);
          if (name === null || JS_BUILTINS.has(name)) continue;
          if (!declared.node.has(name)) add('E_SKILL_DOC_DEPENDENCY', 'warning', `${file.path}:${name}`);
        }
      }
      if (file.path.endsWith('.py')) {
        const pattern = /^\s*(?:from|import)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;
        for (const match of file.content.matchAll(pattern)) {
          const name = (match[1] as string).toLowerCase();
          if (PY_BUILTINS.has(name)) continue;
          if (!declared.python.has(name)) add('E_SKILL_DOC_DEPENDENCY', 'warning', `${file.path}:${name}`);
        }
      }
    }
  }

  diagnostics.sort((left, right) => {
    const byCode = left.code.localeCompare(right.code);
    if (byCode !== 0) return byCode;
    return (left.path as string).localeCompare(right.path as string);
  });
  const frozen = Object.freeze(diagnostics.map((item) => item));
  const errors = frozen.filter((item) => item.severity === 'error').length;
  const warnings = frozen.filter((item) => item.severity === 'warning').length;
  const description = body.frontmatter.description;
  const metrics: SkillMetrics = Object.freeze({
    chars: text.length,
    words: text.split(/\s+/).filter((word) => word.length > 0).length,
    steps: metricsSteps,
    codeBlocks: scan.fences.length,
    sections: headings.length,
    descriptionChars: description === undefined ? 0 : Array.from(description).length,
  });
  return Object.freeze({
    ok: errors === 0,
    errors,
    warnings,
    diagnostics: frozen,
    metrics,
    syntax: codeCheck === null ? 'unchecked' : 'checked',
  });
}

function cleanDescriptionValue(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  let inner = trimmed;
  let quoted = false;
  if (trimmed.length >= 2 && (quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
    inner = trimmed.slice(1, -1).trim();
    quoted = true;
  }
  const clipped = Array.from(inner).slice(0, SKILL_DESCRIPTION_MAX_LENGTH).join('');
  return quoted && quote !== undefined ? `${quote}${clipped}${quote}` : clipped;
}

function fixText(text: string): { text: string; applied: readonly string[] } {
  const flags = {
    'trim-description': false,
    'dedupe-step': false,
    'renumber-steps': false,
    'fence-close': false,
    'script-indent': false,
    whitespace: false,
  };
  if (text.includes('\r')) flags.whitespace = true;
  const source = text.replace(/\r\n?/g, '\n');
  let lines = source.endsWith('\n') ? source.slice(0, -1).split('\n') : source.split('\n');
  if (lines.length === 1 && lines[0] === '') lines = [];

  // Frontmatter description trim.
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (close > 0) {
      for (let index = 1; index < close; index += 1) {
        const match = /^(\s*)description\s*:\s*(.*)$/i.exec(lines[index] as string);
        if (match === null) continue;
        const fixed = `${match[1] as string}description: ${cleanDescriptionValue(match[2] as string)}`;
        if (fixed !== lines[index]) {
          lines[index] = fixed;
          flags['trim-description'] = true;
        }
        break;
      }
    }
  }

  // Fence closing and script-block dedent.
  const scan = scanFences(lines);
  const blocks = scan.fences.map((fence, index) => ({ fence, index }));
  for (const block of blocks) {
    const fence = block.fence;
    if (fence.closed) continue;
    const openLine = lines[fence.line - 1] as string;
    const marker = /^(\s*)(`{3,}|~{3,})/.exec(openLine) as RegExpExecArray;
    lines.push(marker[2] as string);
    flags['fence-close'] = true;
  }
  // Re-scan to obtain closed ranges, then dedent each block from the fence column.
  const closedScan = scanFences(lines);
  const fenceLineNumbers = new Set<number>();
  for (const fence of closedScan.fences) {
    let closeLine = -1;
    for (let index = fence.line; index < lines.length; index += 1) {
      const line = lines[index] as string;
      if (/^(\s*)(`{3,}|~{3,})\s*$/.test(line) && line.trim().length >= 3) {
        closeLine = index + 1;
        break;
      }
    }
    const openIdx = fence.line - 1;
    const closeIdx = closeLine - 1;
    let minIndent = Number.POSITIVE_INFINITY;
    for (let index = openIdx + 1; index < closeIdx; index += 1) {
      const line = lines[index] as string;
      if (line.trim().length === 0) continue;
      const width = (/^[ \t]*/.exec(line) as RegExpExecArray)[0].length;
      if (width < minIndent) minIndent = width;
    }
    if (!Number.isFinite(minIndent)) minIndent = 0;
    const openIndent = fence.indent;
    if (openIndent > 0 || minIndent > 0) {
      const stripLeading = (line: string, width: number): string => {
        let removed = 0;
        let at = 0;
        while (at < line.length && removed < width && (line[at] === ' ' || line[at] === '\t')) {
          at += 1;
          removed += 1;
        }
        return line.slice(at);
      };
      lines[openIdx] = stripLeading(lines[openIdx] as string, openIndent);
      for (let index = openIdx + 1; index < closeIdx; index += 1) {
        lines[index] = stripLeading(lines[index] as string, minIndent);
      }
      if (closeIdx >= 0 && closeIdx < lines.length) {
        lines[closeIdx] = stripLeading(lines[closeIdx] as string, openIndent);
      }
      flags['script-indent'] = true;
    }
    fenceLineNumbers.add(fence.line);
  }
  // Steps: dedupe, then renumber outside fenced blocks.
  const afterFenceScan = scanFences(lines);
  const insideFence = new Set<number>();
  for (const fence of afterFenceScan.fences) {
    insideFence.add(fence.line);
    let closeLine = lines.length;
    if (fence.closed) {
      for (let index = fence.line; index < lines.length; index += 1) {
        const line = lines[index] as string;
        if (/^(\s*)(`{3,}|~{3,})\s*$/.test(line)) {
          closeLine = index + 1;
          break;
        }
      }
    }
    for (let line = fence.line + 1; line <= closeLine; line += 1) insideFence.add(line);
  }
  const stepSeen = new Set<string>();
  const kept: string[] = [];
  let nextNumber = 1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (insideFence.has(index + 1)) {
      kept.push(line);
      continue;
    }
    const match = /^(\s*)(\d+)([.)])\s+(.*)$/.exec(line);
    if (match === null) {
      kept.push(line);
      continue;
    }
    const indent = match[1] as string;
    const number = Number.parseInt(match[2] as string, 10);
    const delimiter = match[3] as string;
    const stepText = (match[4] as string).trim();
    if (stepSeen.has(stepText)) {
      flags['dedupe-step'] = true;
      flags['renumber-steps'] = true;
      continue;
    }
    stepSeen.add(stepText);
    const rebuilt = `${indent}${nextNumber}${delimiter} ${stepText}`;
    if (number !== nextNumber) flags['renumber-steps'] = true;
    if (rebuilt !== line) {
      if (number === nextNumber && delimiter === '.' && line.trim().startsWith(`${number}. ${stepText}`)) {
        // Whitespace after the step text only: handled by the whitespace pass.
      } else {
        flags['renumber-steps'] = true;
      }
    }
    kept.push(rebuilt);
    nextNumber += 1;
  }
  lines = kept;

  // Whitespace outside fences: trailing spaces, blank runs, outer blanks.
  const outsideFlags = new Set<number>();
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (/^(\s*)(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      outsideFlags.add(index + 1);
      continue;
    }
    if (!inFence) outsideFlags.add(index + 1);
  }
  const normalized: string[] = [];
  let previousBlank = false;
  let leading = true;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (!outsideFlags.has(index + 1)) {
      normalized.push(line);
      previousBlank = false;
      continue;
    }
    const trimmed = line.replace(/[ \t]+$/, '');
    if (trimmed !== line) flags.whitespace = true;
    if (trimmed.trim().length === 0) {
      if (leading) {
        if (line.length > 0) flags.whitespace = true;
        continue;
      }
      if (previousBlank) {
        flags.whitespace = true;
        continue;
      }
      normalized.push('');
      previousBlank = true;
      continue;
    }
    leading = false;
    previousBlank = false;
    normalized.push(trimmed);
  }
  while (normalized.length > 0 && (normalized[normalized.length - 1] as string).trim().length === 0) {
    normalized.pop();
    flags.whitespace = true;
  }
  let finalText = normalized.join('\n');
  if (finalText.length > 0) finalText += '\n';
  if (finalText !== text && !Object.values(flags).some(Boolean)) flags.whitespace = true;
  const applied = [
    'trim-description', 'dedupe-step', 'renumber-steps', 'fence-close', 'script-indent', 'whitespace',
  ].filter((name) => flags[name as keyof typeof flags]);
  return { text: finalText, applied: Object.freeze(applied) };
}

function fixFiles(files: readonly SkillRewriteFile[]): { files: readonly SkillRewriteFile[]; changed: boolean } {
  let changed = false;
  const fixed = files.map((file) => {
    const source = file.content.replace(/\r\n?/g, '\n');
    const lines = source.endsWith('\n') ? source.slice(0, -1).split('\n') : source.split('\n');
    const cleaned = lines.map((line) => line.replace(/[ \t]+$/, ''));
    while (cleaned.length > 0 && (cleaned[cleaned.length - 1] as string).trim().length === 0) cleaned.pop();
    let content = cleaned.join('\n');
    if (content.length > 0) content += '\n';
    if (content !== file.content) changed = true;
    return Object.freeze({ path: file.path, content });
  });
  return { files: Object.freeze(fixed), changed };
}

/** Deterministic repairs only: trim-description, dedupe-step, renumber-steps, fences, indent, whitespace. */
export function fixSkillDocumentSync(input: unknown): SkillFixResult {
  const { text, rawFiles } = parseDocumentInput(input);
  const files = parseFilesStrict(rawFiles);
  const textResult = fixText(text);
  const fileResult = fixFiles(files);
  const applied = [...textResult.applied];
  if (fileResult.changed && !applied.includes('whitespace')) applied.push('whitespace');
  const changed = textResult.text !== text || fileResult.changed;
  return Object.freeze({
    text: textResult.text,
    files: fileResult.files,
    applied: Object.freeze(applied),
    changed,
  });
}

/** Deterministic optimize: fix then validate, with no model call. */
export function optimizeSkillDocumentSync(input: unknown, options: unknown = undefined): SkillOptimizeResult {
  const parsed = parseDocumentInput(input);
  const fixed = fixSkillDocumentSync(input);
  const { codeCheck } = parseOptions(options);
  const validation = validationFor(fixed.text, fixed.files, parsed.rawFiles !== undefined, codeCheck);
  return Object.freeze({
    text: fixed.text,
    files: fixed.files,
    applied: fixed.applied,
    changed: fixed.changed,
    validation,
    rewritten: false,
  });
}

function instructionOrThrow(value: unknown, what: string): string {
  if (typeof value !== 'string') inputFail(`${what} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) inputFail(`${what} must not be empty`);
  if (trimmed.length > SKILL_REWRITE_LIMITS.instructionChars) inputFail(`${what} is too long`);
  return trimmed;
}

function detectIntent(instruction: string): SkillExtensionIntent {
  if (/脚本|代码|函数|模块|\b(?:script|scripts|code|function|module)\b/i.test(instruction)) return 'code';
  if (/章节|小节|部分|\b(?:section|chapter)\b/i.test(instruction)) return 'section';
  if (/步骤|流程|\b(?:steps?|procedure)\b/i.test(instruction)) return 'step';
  if (/标签|\b(?:tags?)\b/i.test(instruction)) return 'tag';
  if (/能力|支持|功能|\b(?:capability|support|feature)\b/i.test(instruction)) return 'capability';
  return 'generic';
}

function cleanItem(item: string): string {
  const trimPunctuation = (value: string): string => value.trim().replace(/^[,.;:：，。；、\s-]+|[,.;:：，。；、\s]+$/g, '');
  const english = item.replace(
    /^(?:please\s+)?(?:add|append|insert|include|create|support|extend)\s+(?:(?:a|an|the|new)\s+)?(?:(?:steps?|section|script|code|capability|feature|tags?)\s+)?(?:to\s+|for\s+|that\s+|called\s+|named\s+)?/i,
    '',
  );
  const chinese = english.replace(
    /^(?:请)?(?:添加|新增|增加|加入|补充|支持|扩展)(?:一个|一些|新的)?(?:步骤|章节|小节|脚本|代码|能力|功能|标签)?[：:，,\s]*(?:来|以|用于)?/,
    '',
  );
  const cleaned = trimPunctuation(chinese);
  return cleaned.length > 0 ? cleaned : trimPunctuation(item);
}

function extractItems(instruction: string): readonly string[] {
  const quoted: string[] = [];
  const quotePattern = /[“"'「『`]([^"'”’」』`]{1,120})["'”’」』`]/g;
  for (const match of instruction.matchAll(quotePattern)) {
    const value = cleanItem(match[1] as string);
    if (value.length > 0) quoted.push(value);
  }
  let rawItems: string[];
  if (quoted.length > 0) {
    rawItems = quoted;
  } else {
    const colon = instruction.search(/[:：]/);
    const tail = colon >= 0 ? instruction.slice(colon + 1) : instruction;
    rawItems = tail.split(/[;；\n、]|,\s*/).map((part) => cleanItem(part));
  }
  const items: string[] = [];
  for (const item of rawItems) {
    const bounded = item.slice(0, 200).trim();
    if (bounded.length === 0 || items.includes(bounded)) continue;
    items.push(bounded);
    if (items.length >= 16) break;
  }
  return Object.freeze(items.length > 0 ? items : [instruction.slice(0, 200)]);
}

function slugOf(value: string, fallback: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length > 0 ? slug.slice(0, 48) : fallback;
}

function camelOf(slug: string): string {
  const parts = slug.split('-').filter((part) => part.length > 0);
  const joined = parts.map((part, index) => (index === 0 ? part : part[0]!.toUpperCase() + part.slice(1))).join('');
  return /^[0-9]/.test(joined) ? `run${joined}` : joined;
}

/** Plan a deterministic extension from a natural-language instruction. */
export function planSkillExtension(instruction: unknown): SkillExtensionPlan {
  const clean = instructionOrThrow(instruction, 'extension instruction');
  const intent = detectIntent(clean);
  const items = extractItems(clean);
  const heading = intent === 'section' ? (items[0] as string) : null;
  const tag = intent === 'tag' ? slugOf(items[0] as string, 'tag') : null;
  return Object.freeze({
    schema: SKILL_REWRITE_SCHEMA,
    operation: 'extend' as const,
    intent,
    instruction: clean,
    items,
    heading,
    addsCode: intent === 'code',
    tag,
  });
}

function validateExtensionPlan(plan: unknown): SkillExtensionPlan {
  if (!isRecord(plan)) failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan must be an object');
  const { schema, operation, intent, instruction, items, heading, addsCode, tag } = plan;
  if (schema !== SKILL_REWRITE_SCHEMA || operation !== 'extend') {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan must be an operon.skill.rewrite/1 extend plan');
  }
  if (typeof intent !== 'string' || !(SKILL_EXTENSION_INTENTS as readonly string[]).includes(intent)) {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan intent is not recognized');
  }
  if (typeof instruction !== 'string' || typeof addsCode !== 'boolean') {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan needs instruction and addsCode');
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > 16
    || items.some((item) => typeof item !== 'string' || item.length === 0)) {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan items must be 1..16 non-empty strings');
  }
  if (heading !== null && typeof heading !== 'string') {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan heading must be a string or null');
  }
  if (tag !== null && typeof tag !== 'string') {
    failCode(SKILL_REWRITE_ERRORS.PLAN, 'extension plan tag must be a string or null');
  }
  return plan as unknown as SkillExtensionPlan;
}

function appendBlock(text: string, block: string): string {
  const base = text.replace(/\n+$/, '');
  return base.length === 0 ? `${block}\n` : `${base}\n\n${block}\n`;
}

function insertTags(text: string, tag: string): { text: string; changed: boolean } {
  const lines: string[] = [...textLines(text)];
  if (lines[0]?.trim() === '---') {
    const close = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (close > 0) {
      for (let index = 1; index < close; index += 1) {
        const match = /^(\s*tags\s*:\s*)\[(.*)\]\s*$/.exec(lines[index] as string);
        if (match === null) continue;
        const existing = (match[2] as string).split(',').map((part) => part.trim().replace(/^["']|["']$/g, ''))
          .filter((part) => part.length > 0);
        if (existing.includes(tag)) return { text, changed: false };
        existing.push(tag);
        lines[index] = `${match[1] as string}[${existing.join(', ')}]`;
        return { text: `${lines.join('\n')}\n`, changed: true };
      }
      const copy: string[] = [...lines];
      copy.splice(close, 0, `tags: [${tag}]`);
      return { text: `${copy.join('\n')}\n`, changed: true };
    }
  }
  const body = text.replace(/^\uFEFF/, '');
  return {
    text: body.length === 0 ? `---\ntags: [${tag}]\n---\n` : `---\ntags: [${tag}]\n---\n\n${body}`,
    changed: true,
  };
}

function numberedInsertion(text: string, items: readonly string[]): { text: string; added: readonly string[] } {
  const lines = textLines(text);
  const scan = scanFences(lines);
  const existing = new Set(numberedLines(scan.outside).map((step) => step.text));
  const numbers = numberedLines(scan.outside).map((step) => step.number);
  let next = numbers.length > 0 ? Math.max(...numbers) + 1 : 1;
  const added: string[] = [];
  const newLines: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (clean.length === 0 || existing.has(clean)) continue;
    existing.add(clean);
    added.push(clean);
    newLines.push(`${next}. ${clean}`);
    next += 1;
  }
  if (newLines.length === 0) return { text, added: Object.freeze([]) };
  return { text: appendBlock(text, newLines.join('\n')), added: Object.freeze(added) };
}

/** Apply a planned extension deterministically; re-applying is idempotent. */
export function applySkillExtension(input: unknown, planInput: unknown): SkillFixResult & {
  readonly plan: SkillExtensionPlan;
} {
  const plan = validateExtensionPlan(planInput);
  const { text, rawFiles } = parseDocumentInput(input);
  let files = [...parseFilesStrict(rawFiles)];
  let nextText = text;
  const applied: string[] = [];
  if (plan.intent === 'section') {
    const heading = plan.heading ?? (plan.items[0] as string);
    const headings = headingLines(scanFences(textLines(nextText)).outside).map((entry) => entry.text);
    if (!headings.includes(heading)) {
      const bullets = plan.items.length > 1 ? plan.items.slice(1) : [`Notes for ${heading}`];
      nextText = appendBlock(nextText, [`## ${heading}`, '', ...bullets.map((bullet) => `- ${bullet}`)].join('\n'));
      applied.push('extension-section');
    }
  } else if (plan.intent === 'tag') {
    const tag = plan.tag ?? slugOf(plan.items[0] as string, 'tag');
    const tagged = insertTags(nextText, tag);
    nextText = tagged.text;
    if (tagged.changed) applied.push('extension-tag');
  } else {
    const inserted = numberedInsertion(nextText, plan.items);
    nextText = inserted.text;
    if (inserted.added.length > 0) applied.push('extension-step');
    if (plan.addsCode) {
      const slug = slugOf(plan.items[0] as string, 'extension');
      const path = `scripts/${slug}.js`;
      if (!files.some((file) => file.path === path)) {
        const name = camelOf(slug);
        const content = `function ${name}(input) {\n  return input;\n}\n`;
        files = [...files, Object.freeze({ path, content })];
        applied.push('extension-code');
      }
    }
  }
  const changed = nextText !== text || files.length !== parseFilesStrict(rawFiles).length;
  return Object.freeze({
    text: nextText,
    files: Object.freeze(files),
    applied: Object.freeze(applied),
    changed,
    plan,
  });
}

function providerError(error: unknown): Skill2SkillsError {
  if (error instanceof Skill2SkillsError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new Skill2SkillsError(SKILL_REWRITE_ERRORS.PROVIDER, `skill rewrite provider failed: ${message}`);
}

async function rewriteDocument(
  fixed: SkillFixResult,
  baseline: SkillValidation,
  operation: 'optimize' | 'extend',
  rewriter: SkillRewriteProvider,
  instruction: string | undefined,
  codeCheck: CodeCheckPort | null,
  hadFiles: boolean,
): Promise<{ text: string; files: readonly SkillRewriteFile[]; validation: SkillValidation }> {
  const body = parseSkillBody(fixed.text);
  const skillName = body.frontmatter.name;
  if (typeof skillName !== 'string' || skillName.length === 0) {
    inputFail('skill document needs a frontmatter name to rewrite');
  }
  let plan: SkillRewritePlan;
  try {
    plan = normalizeSkillRewritePlan({
      schema: SKILL_REWRITE_SCHEMA,
      operation,
      skillName,
      diagnostics: baseline.diagnostics,
      maxChars: SKILL2SKILLS_DEFAULTS.maxChars,
      maxSteps: SKILL_REWRITE_LIMITS.maxSteps,
      ...(instruction === undefined ? {} : { instruction }),
    });
  } catch (error) {
    failCode(SKILL_REWRITE_ERRORS.PLAN, (error as Error).message);
  }
  const request: SkillRewriteRequest = Object.freeze({
    plan,
    text: fixed.text,
    files: fixed.files,
    ...(instruction === undefined ? {} : { instruction }),
  });
  let raw: unknown;
  try {
    raw = await rewriter.rewrite(request);
  } catch (error) {
    throw providerError(error);
  }
  let result: SkillRewriteResult;
  try {
    result = normalizeSkillRewriteResult(raw, { expectedName: skillName });
  } catch (error) {
    const message = (error as Error).message;
    if (message.includes('renamed the skill')) failCode(SKILL_REWRITE_ERRORS.NAME, message);
    failCode(SKILL_REWRITE_ERRORS.PROVIDER, `invalid rewrite result: ${message}`);
  }
  const nextFiles = result.files ?? fixed.files;
  const includeFiles = hadFiles || (result.files !== undefined && result.files.length > 0);
  const validation = validationFor(result.text, nextFiles, includeFiles, codeCheck);
  // Compare against a baseline validated in the same file context, so that
  // enabling file checks for a new file does not count pre-existing missing
  // links or script references as diagnostics introduced by the rewrite.
  const comparableBaseline = includeFiles && !hadFiles
    ? validationFor(fixed.text, fixed.files, true, codeCheck)
    : baseline;
  const resultName = parseSkillBody(result.text).frontmatter.name;
  if (resultName !== skillName) {
    failCode(SKILL_REWRITE_ERRORS.NAME, `rewrite renamed the skill from ${skillName} to ${String(resultName)}`);
  }
  const baselineCodes = new Set(comparableBaseline.diagnostics.map((item) => item.code));
  const resultErrors = validation.diagnostics.filter((item) => item.severity === 'error');
  if (resultErrors.some((item) => item.code === 'E_SKILL_DOC_CODE_SYNTAX')
    && !baselineCodes.has('E_SKILL_DOC_CODE_SYNTAX')) {
    failCode(SKILL_REWRITE_ERRORS.SYNTAX, 'rewrite introduced a code syntax error');
  }
  if (resultErrors.some((item) => item.code === 'E_SKILL_DOC_DANGEROUS')
    && !baselineCodes.has('E_SKILL_DOC_DANGEROUS')) {
    failCode(SKILL_REWRITE_ERRORS.DANGEROUS, 'rewrite introduced a dangerous pattern');
  }
  const resultCodes = validation.diagnostics.map((item) => item.code);
  if (resultCodes.length > comparableBaseline.diagnostics.length
    || resultCodes.some((code) => !baselineCodes.has(code))) {
    failCode(SKILL_REWRITE_ERRORS.DIAGNOSTICS, 'rewrite increased document error diagnostics');
  }
  return { text: result.text, files: nextFiles, validation };
}

function parseRewriteInput(input: unknown): {
  text: string;
  rawFiles: unknown;
  rewriter: SkillRewriteProvider | null;
  instruction: string | undefined;
} {
  if (!isRecord(input)) inputFail('skill document input must be an object');
  for (const key of Object.keys(input)) {
    if (!['text', 'files', 'rewriter', 'instruction'].includes(key)) {
      inputFail(`skill document input carries unknown field ${key}`);
    }
  }
  if (typeof input.text !== 'string') inputFail('skill document text must be a string');
  if (input.text.length > SKILL_REWRITE_LIMITS.textChars * 4) inputFail('skill document text is too long');
  let rewriter: SkillRewriteProvider | null = null;
  if (input.rewriter !== undefined && input.rewriter !== null) {
    if (!isRecord(input.rewriter) || typeof input.rewriter.rewrite !== 'function') {
      inputFail('rewriter must provide a rewrite(request) function');
    }
    const id = typeof input.rewriter.id === 'string' && input.rewriter.id.length > 0 ? input.rewriter.id : 'custom';
    rewriter = { id, rewrite: input.rewriter.rewrite as SkillRewriteProvider['rewrite'] };
  }
  let instruction: string | undefined;
  if (input.instruction !== undefined) instruction = instructionOrThrow(input.instruction, 'rewrite instruction');
  return { text: input.text, rawFiles: input.files, rewriter, instruction };
}

/** Optimize one document: deterministic fix, then optional model rewrite with re-validation. */
export async function optimizeSkillDocument(
  input: unknown,
  options: unknown = undefined,
): Promise<SkillOptimizeResult> {
  const { codeCheck } = parseOptions(options);
  const { text, rawFiles, rewriter, instruction } = parseRewriteInput(input);
  const hadFiles = rawFiles !== undefined;
  const fixed = fixSkillDocumentSync({ text, ...(rawFiles === undefined ? {} : { files: rawFiles }) });
  const baseline = validationFor(fixed.text, fixed.files, hadFiles, codeCheck);
  if (rewriter === null) {
    return Object.freeze({
      text: fixed.text,
      files: fixed.files,
      applied: fixed.applied,
      changed: fixed.changed,
      validation: baseline,
      rewritten: false,
    });
  }
  const rewritten = await rewriteDocument(fixed, baseline, 'optimize', rewriter, instruction, codeCheck, hadFiles);
  return Object.freeze({
    text: rewritten.text,
    files: rewritten.files,
    applied: Object.freeze([...fixed.applied, 'rewrite']),
    changed: rewritten.text !== text || fixed.files.length !== 0,
    validation: rewritten.validation,
    rewritten: true,
  });
}

/** Extend one document from a natural-language instruction, optionally polished by a rewriter. */
export async function extendSkillDocument(
  input: unknown,
  options: unknown = undefined,
): Promise<SkillExtensionResult> {
  const { codeCheck } = parseOptions(options);
  if (!isRecord(input)) inputFail('skill extension input must be an object');
  for (const key of Object.keys(input)) {
    if (!['text', 'files', 'instruction', 'rewriter'].includes(key)) {
      inputFail(`skill extension input carries unknown field ${key}`);
    }
  }
  if (typeof input.text !== 'string') inputFail('skill document text must be a string');
  if (typeof input.instruction !== 'string') inputFail('skill extension needs an instruction string');
  const plan = planSkillExtension(input.instruction);
  const applied = applySkillExtension(
    { text: input.text, ...(input.files === undefined ? {} : { files: input.files }) },
    plan,
  );
  const hadFiles = input.files !== undefined;
  const fixed = fixSkillDocumentSync({ text: applied.text, files: applied.files });
  const baseline = validationFor(fixed.text, fixed.files, hadFiles, codeCheck);
  let rewriter: SkillRewriteProvider | null = null;
  if (input.rewriter !== undefined && input.rewriter !== null) {
    if (!isRecord(input.rewriter) || typeof input.rewriter.rewrite !== 'function') {
      inputFail('rewriter must provide a rewrite(request) function');
    }
    const id = typeof input.rewriter.id === 'string' && input.rewriter.id.length > 0 ? input.rewriter.id : 'custom';
    rewriter = { id, rewrite: input.rewriter.rewrite as SkillRewriteProvider['rewrite'] };
  }
  if (rewriter === null) {
    return Object.freeze({
      text: fixed.text,
      files: fixed.files,
      applied: applied.applied,
      changed: fixed.changed || applied.changed,
      plan,
      validation: baseline,
      rewritten: false,
    });
  }
  const rewritten = await rewriteDocument(fixed, baseline, 'extend', rewriter, plan.instruction, codeCheck, hadFiles);
  return Object.freeze({
    text: rewritten.text,
    files: rewritten.files,
    applied: Object.freeze([...applied.applied, 'rewrite']),
    changed: true,
    plan,
    validation: rewritten.validation,
    rewritten: true,
  });
}

/** A deterministic rewriter: normalizes with the same fixes and never invents content. */
export function createDeterministicSkillRewriter(): SkillRewriteProvider {
  return Object.freeze({
    id: 'deterministic',
    rewrite(request: unknown): unknown {
      if (!isRecord(request) || typeof request.text !== 'string') {
        failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'deterministic rewriter request needs text');
      }
      const plan = isRecord(request.plan) ? request.plan : {};
      const nameCandidate = typeof plan.skillName === 'string'
        ? plan.skillName
        : parseSkillBody(request.text).frontmatter.name;
      if (typeof nameCandidate !== 'string' || nameCandidate.length === 0) {
        failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'deterministic rewriter needs a skill name');
      }
      const files = Array.isArray(request.files) ? request.files as readonly SkillRewriteFile[] : [];
      const fixed = fixSkillDocumentSync({ text: request.text, files });
      return {
        schema: SKILL_REWRITE_SCHEMA,
        skillName: nameCandidate,
        text: fixed.text,
        files: fixed.files,
      };
    },
  });
}

export const SKILL_REWRITER_DEFAULTS = Object.freeze({
  id: 'openai-compatible-skill-rewriter',
  path: '/chat/completions',
  timeoutMs: 30000,
  maxTokens: 8192,
} as const);

interface RewriterFetchResponse {
  readonly status: number;
  text(): Promise<string>;
}

type RewriterFetch = (url: string, init: Record<string, unknown>) => Promise<RewriterFetchResponse>;

function redactSecret(message: string, secret: string): string {
  return message.split(secret).join('[redacted]');
}

/** OpenAI-compatible skill rewrite provider; the key is resolved per call and never echoed. */
export function createOpenAICompatibleSkillRewriter(options: unknown = {}): SkillRewriteProvider {
  if (!isRecord(options)) failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter options must be an object');
  for (const key of Object.keys(options)) {
    if (!['id', 'baseUrl', 'apiKey', 'model', 'path', 'timeoutMs', 'maxTokens', 'fetchImpl'].includes(key)) {
      failCode(SKILL_REWRITE_ERRORS.REWRITER, `skill rewriter options carry unknown field ${key}`);
    }
  }
  const id = options.id === undefined ? SKILL_REWRITER_DEFAULTS.id : options.id;
  if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter id must be a non-empty string');
  }
  if (typeof options.baseUrl !== 'string' || options.baseUrl.trim().length === 0) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter baseUrl must be a non-empty string');
  }
  if (typeof options.model !== 'string' || options.model.trim().length === 0) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter model must be a non-empty string');
  }
  const apiKey = options.apiKey;
  if (typeof apiKey !== 'string' && typeof apiKey !== 'function') {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter apiKey must be a string or resolver');
  }
  if (typeof apiKey === 'string' && apiKey.trim().length === 0) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter apiKey must not be empty');
  }
  const path = options.path === undefined ? SKILL_REWRITER_DEFAULTS.path : options.path;
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('?') || path.includes('#')) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter path must start with / without query or fragment');
  }
  const timeoutMs = options.timeoutMs === undefined ? SKILL_REWRITER_DEFAULTS.timeoutMs : options.timeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600000) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter timeoutMs must be a positive integer');
  }
  const maxTokens = options.maxTokens === undefined ? SKILL_REWRITER_DEFAULTS.maxTokens : options.maxTokens;
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768) {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter maxTokens must be a positive integer');
  }
  const rawFetch = options.fetchImpl === undefined ? globalThis.fetch : options.fetchImpl;
  if (typeof rawFetch !== 'function') {
    failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter fetchImpl must be a function');
  }
  const fetchImpl = rawFetch as unknown as RewriterFetch;
  const baseUrl = (options.baseUrl as string).trim();
  // Trim trailing slashes without a quantifier regex so a base URL with many
  // slashes cannot trigger polynomial backtracking.
  let baseEnd = baseUrl.length;
  while (baseEnd > 0 && baseUrl.charCodeAt(baseEnd - 1) === 47) baseEnd -= 1;
  const url = `${baseUrl.slice(0, baseEnd)}${path}`;
  const model = options.model as string;

  const resolveKey = (): string => {
    const resolved = typeof apiKey === 'function' ? (apiKey as () => unknown)() : apiKey;
    if (typeof resolved !== 'string' || resolved.trim().length === 0) {
      failCode(SKILL_REWRITE_ERRORS.REWRITER, 'skill rewriter apiKey resolver returned no key');
    }
    return resolved;
  };

  const rewrite = async (request: unknown): Promise<unknown> => {
    if (!isRecord(request) || typeof request.text !== 'string') {
      failCode(SKILL_REWRITE_ERRORS.INPUT, 'skill rewriter request needs text');
    }
    const secret = resolveKey();
    const payload = {
      model,
      temperature: 0,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'Rewrite the skill document to address the diagnostics without renaming or removing steps. '
            + 'Reply with one JSON object {"schema":"operon.skill.rewrite/1","skillName":"...","text":"...","files":[]} and no prose.',
        },
        {
          role: 'user',
          content: JSON.stringify({
            plan: request.plan ?? null,
            text: request.text,
            files: Array.isArray(request.files) ? request.files : [],
            ...(typeof request.instruction === 'string' ? { instruction: request.instruction } : {}),
          }),
        },
      ],
    };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`skill rewriter timed out after ${String(timeoutMs)}ms`));
      }, timeoutMs as number);
    });
    let response: RewriterFetchResponse;
    try {
      response = await Promise.race([
        fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }),
        timeout,
      ]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failCode(SKILL_REWRITE_ERRORS.PROVIDER, `skill rewriter request failed: ${redactSecret(message, secret)}`);
    } finally {
      clearTimeout(timer);
    }
    if (response.status < 200 || response.status >= 300) {
      failCode(SKILL_REWRITE_ERRORS.PROVIDER, `skill rewriter returned HTTP ${String(response.status)}`);
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(await response.text());
    } catch {
      failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'skill rewriter returned non-JSON envelope');
    }
    const choices = isRecord(envelope) && Array.isArray(envelope.choices) ? envelope.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : {};
    if (first.finish_reason === 'length') {
      failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'skill rewriter output was truncated (finish_reason=length)');
    }
    const message = isRecord(first.message) ? first.message : {};
    const content = message.content;
    let parsed: unknown;
    if (isRecord(content)) {
      parsed = content;
    } else if (typeof content === 'string') {
      const start = content.indexOf('{');
      const end = content.lastIndexOf('}');
      if (start < 0 || end < start) {
        failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'skill rewriter content is not a JSON object');
      }
      try {
        parsed = JSON.parse(content.slice(start, end + 1));
      } catch {
        failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'skill rewriter content is not valid JSON');
      }
    } else {
      failCode(SKILL_REWRITE_ERRORS.PROVIDER, 'skill rewriter reply has no message content');
    }
    return parsed;
  };

  return Object.freeze({ id: id as string, rewrite });
}

function parseTrace(raw: unknown, index: number): SkillTrace {
  if (!isRecord(raw)) failCode(SKILL_REWRITE_ERRORS.TRACE, `trace[${String(index)}] must be an object`);
  for (const key of Object.keys(raw)) {
    if (key !== 'steps' && key !== 'score') {
      failCode(SKILL_REWRITE_ERRORS.TRACE, `trace[${String(index)}] carries unknown field ${key}`);
    }
  }
  if (!Array.isArray(raw.steps) || raw.steps.some((step) => typeof step !== 'string' || step.trim().length === 0)) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, `trace[${String(index)}].steps must be non-empty strings`);
  }
  if (typeof raw.score !== 'number' || !Number.isFinite(raw.score)) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, `trace[${String(index)}].score must be a finite number`);
  }
  return Object.freeze({
    steps: Object.freeze((raw.steps as readonly string[]).map((step) => step.trim())),
    score: raw.score as number,
  });
}

function scoreOf(raw: unknown, what: string): number {
  const value = isRecord(raw) ? raw.score : raw;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, `${what} evaluator must return a finite score`);
  }
  return value as number;
}

function editKey(edit: SkillTraceEdit): string {
  return `${edit.kind}|${edit.from ?? ''}|${edit.to ?? ''}`;
}

function applyTraceEdit(text: string, edit: SkillTraceEdit): string | null {
  const lines = textLines(text);
  if (edit.kind === 'add' && edit.to !== null) {
    const numbers = numberedLines(scanFences(lines).outside).map((step) => step.number);
    const next = numbers.length > 0 ? Math.max(...numbers) + 1 : 1;
    return appendBlock(text, `${String(next)}. ${edit.to}`);
  }
  if (edit.from === null) return null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const match = /^(\s*\d+[.)]\s+)(.*)$/.exec(line);
    if (match === null || (match[2] as string).trim() !== edit.from) continue;
    const copy: string[] = [...lines];
    if (edit.kind === 'delete') copy.splice(index, 1);
    else if (edit.kind === 'replace' && edit.to !== null) copy[index] = `${match[1] as string}${edit.to}`;
    else return null;
    return copy.join('\n');
  }
  return null;
}

function proposeTraceEdits(current: string, traces: readonly SkillTrace[], maxEditChars: number): readonly SkillTraceEdit[] {
  if (traces.length === 0) return Object.freeze([]);
  const mean = traces.reduce((sum, trace) => sum + trace.score, 0) / traces.length;
  const high = traces.filter((trace) => trace.score >= mean);
  const low = traces.filter((trace) => trace.score < mean);
  const highSteps = new Set<string>();
  for (const trace of high) for (const step of trace.steps) highSteps.add(step);
  const lowSteps = new Set<string>();
  for (const trace of low) for (const step of trace.steps) lowSteps.add(step);
  const edits: SkillTraceEdit[] = [];
  const seen = new Set<string>();
  const push = (edit: SkillTraceEdit): void => {
    if (edit.from !== null && edit.from.length > maxEditChars) return;
    if (edit.to !== null && edit.to.length > maxEditChars) return;
    const key = editKey(edit);
    if (seen.has(key)) return;
    seen.add(key);
    edits.push(Object.freeze(edit));
  };
  for (const step of [...lowSteps].sort()) {
    if (!highSteps.has(step)) push({ kind: 'delete', from: step, to: null });
  }
  const highList = [...highSteps].sort();
  const lowList = [...lowSteps].sort();
  const pairs = Math.min(highList.length, lowList.length);
  for (let index = 0; index < pairs; index += 1) {
    const from = lowList[index] as string;
    const to = highList[index] as string;
    if (from !== to && !highSteps.has(from)) push({ kind: 'replace', from, to });
  }
  for (const step of highList) {
    if (!lowSteps.has(step) && !current.includes(step)) push({ kind: 'add', from: null, to: step });
  }
  return Object.freeze(edits);
}

/**
 * Validation-gated trace optimization: each round proposes bounded edits from
 * scored traces, evaluates the candidate on the held-out set and accepts only
 * a strict improvement. Rejected edits are buffered so they are never proposed
 * twice; the wiki is never touched.
 */
export async function optimizeSkillFromTraces(input: unknown): Promise<SkillTraceOptimizeResult> {
  if (!isRecord(input)) failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization input must be an object');
  for (const key of Object.keys(input)) {
    if (!['text', 'traces', 'evaluator', 'heldOut', 'budget'].includes(key)) {
      failCode(SKILL_REWRITE_ERRORS.TRACE, `trace optimization input carries unknown field ${key}`);
    }
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    failCode(SKILL_REWRITE_ERRORS.INPUT, 'trace optimization needs a non-empty document text');
  }
  if (typeof input.evaluator !== 'function') {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization needs an explicit evaluator');
  }
  if (!Array.isArray(input.heldOut) || input.heldOut.length === 0) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization needs a non-empty heldOut set');
  }
  if (!Array.isArray(input.traces)) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization traces must be an array');
  }
  if (input.traces.length > SKILL_REWRITE_LIMITS.diagnostics * 10) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization received too many traces');
  }
  const traces = Object.freeze((input.traces as readonly unknown[]).map(parseTrace));
  const budget = input.budget === undefined ? {} : input.budget;
  if (!isRecord(budget)) failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization budget must be an object');
  for (const key of Object.keys(budget)) {
    if (!['rounds', 'maxEdits', 'maxEditChars'].includes(key)) {
      failCode(SKILL_REWRITE_ERRORS.TRACE, `trace optimization budget carries unknown field ${key}`);
    }
  }
  const rounds = budget.rounds === undefined ? SKILL2SKILLS_DEFAULTS.maxTraceRounds : budget.rounds;
  if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 1 || rounds > 20) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization rounds must be an integer in [1, 20]');
  }
  const maxEdits = budget.maxEdits === undefined ? SKILL2SKILLS_DEFAULTS.maxTraceEdits : budget.maxEdits;
  if (typeof maxEdits !== 'number' || !Number.isInteger(maxEdits) || maxEdits < 1 || maxEdits > 32) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization maxEdits must be an integer in [1, 32]');
  }
  const maxEditChars = budget.maxEditChars === undefined
    ? SKILL2SKILLS_DEFAULTS.maxEditChars : budget.maxEditChars;
  if (typeof maxEditChars !== 'number' || !Number.isInteger(maxEditChars) || maxEditChars < 1 || maxEditChars > 20000) {
    failCode(SKILL_REWRITE_ERRORS.TRACE, 'trace optimization maxEditChars must be an integer in [1, 20000]');
  }
  const evaluator = input.evaluator as (value: { readonly text: string; readonly heldOut: readonly unknown[] }) => unknown;
  const heldOut = input.heldOut as readonly unknown[];
  const text = input.text;
  let current = text;
  let currentScore = scoreOf(await evaluator({ text: current, heldOut }), 'baseline');
  const baseline = currentScore;
  let evaluated = 1;
  const accepted: SkillTraceEdit[] = [];
  const rejected: SkillTraceEdit[] = [];
  const buffered = new Set<string>();
  let usedRounds = 0;
  for (let round = 0; round < rounds; round += 1) {
    const proposals = proposeTraceEdits(current, traces, maxEditChars)
      .filter((edit) => !buffered.has(editKey(edit)));
    if (proposals.length === 0) break;
    usedRounds += 1;
    let improved = false;
    const candidates = proposals.slice(0, maxEdits);
    const tried: SkillTraceEdit[] = [];
    for (const edit of candidates) {
      const candidate = applyTraceEdit(current, edit);
      tried.push(edit);
      if (candidate === null || candidate.length > SKILL2SKILLS_DEFAULTS.maxChars) continue;
      const score = scoreOf(await evaluator({ text: candidate, heldOut }), 'candidate');
      evaluated += 1;
      if (score > currentScore) {
        current = candidate;
        currentScore = score;
        accepted.push(edit);
        improved = true;
        break;
      }
      buffered.add(editKey(edit));
      rejected.push(edit);
    }
    for (const edit of tried) buffered.add(editKey(edit));
    if (!improved) break;
  }
  return Object.freeze({
    text: current,
    baseline,
    score: currentScore,
    improved: currentScore > baseline,
    accepted: Object.freeze(accepted),
    rejected: Object.freeze(rejected),
    rounds: usedRounds,
    evaluated,
  });
}
