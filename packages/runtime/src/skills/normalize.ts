// Normalization adapter between natural-language SKILL.md text and the closed
// gate vocabulary (`FETCH_OPS` / `PRODUCE_OPS` / middle ops).
//
// The five rules are auditable and deterministic:
//   R-ORDER      numbered steps first, headings second, mapped to a closed op
//   R-PARTITION  fetch steps, then middle steps, then produce steps
//   R-READ       prepend a fetch op only when body evidence names a read action
//   R-PRODUCE    append a produce op only when body evidence names a produce action
//   R-EVIDENCE   evidence comes from body action lines (never frontmatter), with
//                word boundaries so `builder` never matches `build`
// A document with no extractable action step is refused as E_SKILL_NO_STEPS.

import { FETCH_OPS, PRODUCE_OPS } from './gates.js';
import { E_SKILL_NO_STEPS, parseSkillBody } from './ingest.js';
import type { SkillActionLine } from './ingest.js';

export const NORMALIZE_RULES = Object.freeze([
  'R-ORDER', 'R-PARTITION', 'R-READ', 'R-PRODUCE', 'R-EVIDENCE',
] as const);

export const MIDDLE_OPS: readonly string[] = Object.freeze([
  'install-deps', 'run', 'verify', 'transform',
]);

export const NORMALIZE_OPS: readonly string[] = Object.freeze([
  ...FETCH_OPS, ...MIDDLE_OPS, ...PRODUCE_OPS,
]);

interface SynonymGroup {
  readonly op: string;
  readonly words: readonly string[];
  readonly zh: readonly string[];
}

const SYNONYMS: readonly SynonymGroup[] = Object.freeze([
  { op: 'read', words: ['read', 'load', 'inspect', 'open', 'view', 'examine', 'list'], zh: ['读取', '阅读', '查看', '检查', '列出'] },
  { op: 'fetch', words: ['fetch', 'retrieve', 'download', 'obtain', 'request', 'query', 'get'], zh: ['获取', '拉取', '请求', '查询', '下载'] },
  { op: 'search', words: ['search', 'find', 'locate', 'lookup', 'grep'], zh: ['搜索', '查找', '定位', '检索'] },
  { op: 'write', words: ['write', 'save', 'store', 'export', 'create', 'generate', 'produce'], zh: ['写入', '保存', '创建', '生成', '产出', '导出'] },
  { op: 'report', words: ['report', 'summarize', 'reply', 'respond', 'emit', 'print', 'publish', 'send', 'return'], zh: ['报告', '总结', '回复', '发送', '发布', '返回', '输出'] },
  { op: 'commit', words: ['commit', 'push', 'submit', 'merge', 'apply'], zh: ['提交', '推送', '合并', '应用'] },
  { op: 'install-deps', words: ['install', 'dependency', 'dependencies', 'setup'], zh: ['安装依赖', '安装', '依赖', '配置'] },
  { op: 'run', words: ['run', 'execute', 'launch', 'start', 'compile', 'build', 'invoke'], zh: ['运行', '执行', '编译', '构建', '启动', '调用'] },
  { op: 'verify', words: ['verify', 'validate', 'check', 'assert', 'confirm', 'lint', 'test'], zh: ['验证', '校验', '断言', '确认', '测试'] },
  { op: 'transform', words: ['transform', 'convert', 'format', 'normalize', 'parse', 'map'], zh: ['转换', '格式化', '规范化', '解析', '映射'] },
]);

export interface OpMatch {
  readonly op: string;
  readonly token: string;
  readonly index: number;
}

export interface NormalizedStep {
  readonly op: string;
  readonly origin: string;
  readonly description?: string;
}

export interface NormalizationEvidence {
  readonly rule: 'R-READ' | 'R-PRODUCE';
  readonly line: number;
  readonly token: string;
  readonly op: string;
  readonly snippet: string;
}

export interface NormalizationResult {
  readonly ok: boolean;
  readonly code: string | null;
  readonly steps: readonly NormalizedStep[];
  readonly evidence: readonly NormalizationEvidence[];
  readonly referenceOnly: boolean;
  readonly rules: readonly string[];
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const WORD_PATTERNS: ReadonlyArray<{ readonly group: SynonymGroup; readonly patterns: readonly RegExp[] }> =
  SYNONYMS.map((group) => ({
    group,
    patterns: group.words.map((word) => new RegExp(`\\b${escapeRegExp(word)}(?:s|es|ed|ing)?\\b`, 'i')),
  }));

/** Find the earliest synonym mention in a line (ties resolved by table order). */
export function classifyOp(text: string): OpMatch | null {
  let best: OpMatch | null = null;
  for (const { group, patterns } of WORD_PATTERNS) {
    for (let index = 0; index < patterns.length; index += 1) {
      const match = patterns[index]!.exec(text);
      if (match !== null && (best === null || match.index < best.index)) {
        best = { op: group.op, token: match[0], index: match.index };
      }
    }
    for (const token of group.zh) {
      const at = text.indexOf(token);
      if (at >= 0 && (best === null || at < best.index)) {
        best = { op: group.op, token, index: at };
      }
    }
  }
  return best;
}

const isListLine = (line: string): string | null => {
  const match = /^\s*[-*]\s+(.+)$/.exec(line);
  return match === null ? null : (match[1] as string).trim();
};

/** Collect body action lines (numbered, headings, bullets) outside fences. */
function actionLinesOf(text: string, bodyStartLine: number): SkillActionLine[] {
  const all = text.split('\n');
  const lines = all.slice(bodyStartLine);
  const actionLines: SkillActionLine[] = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] as string;
    if (raw.trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      if (trimmed.length > 0) {
        const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
        if (heading !== null) actionLines.push({ text: (heading[1] as string).trim(), line: bodyStartLine + index + 1 });
      }
      continue;
    }
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(raw);
    const list = isListLine(raw);
    const content = numbered !== null ? (numbered[1] as string).trim() : list;
    if (content !== null) actionLines.push({ text: content, line: bodyStartLine + index + 1 });
  }
  return actionLines;
}

const snippetOf = (text: string): string => (text.length > 80 ? `${text.slice(0, 77)}...` : text);

const findEvidence = (
  lines: readonly SkillActionLine[],
  ops: readonly string[],
  rule: 'R-READ' | 'R-PRODUCE',
): NormalizationEvidence | null => {
  for (const line of lines) {
    const match = classifyOp(line.text);
    if (match === null || !ops.includes(match.op)) continue;
    return {
      rule,
      line: line.line,
      token: match.token,
      op: match.op,
      snippet: snippetOf(line.text),
    };
  }
  return null;
};

const regionOf = (op: string): number => {
  if (FETCH_OPS.includes(op)) return 0;
  if (PRODUCE_OPS.includes(op)) return 2;
  return 1;
};

/**
 * Normalize a SKILL.md text to closed gate steps. Pure and deterministic:
 * equal text yields equal steps, evidence and origins.
 */
export function normalizeToGateVocabulary(skillText: string): NormalizationResult {
  if (typeof skillText !== 'string') throw new TypeError('skill text must be a string');
  const parsed = parseSkillBody(skillText);
  const rules = NORMALIZE_RULES;
  if (parsed.steps.length === 0) {
    return Object.freeze({
      ok: false,
      code: E_SKILL_NO_STEPS,
      steps: Object.freeze([]),
      evidence: Object.freeze([]),
      referenceOnly: true,
      rules,
    });
  }
  const mapped: NormalizedStep[] = [];
  for (const step of parsed.steps) {
    const match = classifyOp(step.text);
    mapped.push({
      op: match === null ? 'run' : match.op,
      origin: `source:${step.line}`,
      description: step.text,
    });
  }
  const seen = new Set<string>();
  const deduped: NormalizedStep[] = [];
  for (const step of mapped) {
    if (seen.has(step.op)) continue;
    seen.add(step.op);
    deduped.push(step);
  }
  const partitioned = [
    ...deduped.filter((step) => regionOf(step.op) === 0),
    ...deduped.filter((step) => regionOf(step.op) === 1),
    ...deduped.filter((step) => regionOf(step.op) === 2),
  ];
  const steps = [...partitioned];
  const evidence: NormalizationEvidence[] = [];
  const actionLines = actionLinesOf(skillText, parsed.bodyStartLine);
  if (!steps.some((step) => FETCH_OPS.includes(step.op))) {
    const found = findEvidence(actionLines, FETCH_OPS, 'R-READ');
    if (found !== null) {
      evidence.push(found);
      steps.unshift({
        op: found.op,
        origin: `normalization:R-READ:${found.token}`,
        description: found.snippet,
      });
    }
  }
  if (!steps.some((step) => PRODUCE_OPS.includes(step.op))) {
    const found = findEvidence(actionLines, PRODUCE_OPS, 'R-PRODUCE');
    if (found !== null) {
      evidence.push(found);
      steps.push({
        op: found.op,
        origin: `normalization:R-PRODUCE:${found.token}`,
        description: found.snippet,
      });
    }
  }
  return Object.freeze({
    ok: true,
    code: null,
    steps: Object.freeze(steps),
    evidence: Object.freeze(evidence),
    referenceOnly: !steps.some((step) => PRODUCE_OPS.includes(step.op)),
    rules,
  });
}
