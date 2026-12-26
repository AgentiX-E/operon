// @agentix-e/operon-bench-competitor-suites -- benchmark-side export surface.
//
// Adapters for the official test sets of the replicated competitor
// capabilities (SkillLens, SkillOpt, Resource2Skill) and for the RRSI / Oak lab
// suites, plus the unified report shell. Nothing here is exported from a
// product package.

export {
  COMPETITOR_SUITE_ERRORS, CompetitorSuiteError, isPlainObject, canonicalJson,
  sha256Hex, digestOf, requireString, requireUniqueIds,
} from './contract.js';
export type { CompetitorJsonValue } from './contract.js';
export {
  SKILL_LENS_BENCHMARKS, SKILL_LENS_SOURCE, SKILL_LENS_METRICS,
  isSkillLensBenchmark, normalizeSkillLensPool, buildSkillLensManifest, skillLensPoolPath,
} from './skilllens.js';
export type { SkillLensBenchmark, SkillLensPool, SkillLensManifest } from './skilllens.js';
export {
  SKILL_OPT_DATASETS, SKILL_OPT_SPLITS, SKILL_OPT_SPLIT_DIRECTORIES, SKILL_OPT_SOURCE,
  isSkillOptDataset, isSkillOptSplit, normalizeSkillOptManifest, normalizeSkillOptSplit,
  assertSkillOptDisjoint, skillOptManifestPath, skillOptItemsPath,
} from './skillopt.js';
export type { SkillOptDataset, SkillOptSplit, SkillOptManifest, SkillOptSplitPool } from './skillopt.js';
export {
  RESOURCE2SKILL_DOMAINS, RESOURCE2SKILL_TIERS, RESOURCE2SKILL_SOURCE,
  isResource2SkillDomain, normalizeResource2SkillIndex, normalizeResource2SkillCapabilities,
  normalizeResource2SkillSmokeFixture, resource2SkillIndexPath, resource2SkillCapabilitiesPath,
  resource2SkillSmokeFixturePath,
} from './resource2skill.js';
export type {
  Resource2SkillDomain, Resource2SkillTier, Resource2SkillSkill, Resource2SkillIndex,
  Resource2SkillCapabilities, Resource2SkillSmokeFixture,
} from './resource2skill.js';
export {
  SKILLOPT_SEARCHQA_PAYLOAD_SCHEMA, bindSkillOptSearchQaPayload,
} from './skillopt-payload.js';
export type { SkillOptSearchQaRow, SkillOptSearchQaPayload } from './skillopt-payload.js';
export {
  SPREADSHEETBENCH_PAYLOAD_SCHEMA, SPREADSHEETBENCH_INSTRUCTION_TYPES, SPREADSHEETBENCH_SOURCE,
  normalizeSpreadsheetBenchItem, bindSkillOptSpreadsheetBenchPayload,
} from './spreadsheetbench-payload.js';
export type {
  SpreadsheetBenchInstructionType, SpreadsheetBenchItem, SpreadsheetBenchPayload,
} from './spreadsheetbench-payload.js';
export {
  readZipDirectory, readZipEntry, readXmlAttribute, classifyNumberFormat, readXlsxWorkbook,
  XLSX_EMPTY_CELL,
} from './spreadsheetbench-workbook.js';
export type { XlsxCell, XlsxWorkbook, XlsxNumberFormatKind } from './spreadsheetbench-workbook.js';
export {
  SPREADSHEETBENCH_GRADE_SCHEMA, SPREADSHEETBENCH_GRADER_SOURCE, SPREADSHEETBENCH_MAX_RANGE_CELLS,
  SPREADSHEETBENCH_GRADE_REASONS, roundHalfEven, parsePythonFloat, excelDateSerial,
  excelTimeString, transformSpreadsheetBenchCell, compareSpreadsheetBenchCellValues,
  parseSpreadsheetBenchAnswerPosition, expandSpreadsheetBenchRange, gradeSpreadsheetBenchWorkbook,
} from './spreadsheetbench-grade.js';
export type {
  SpreadsheetBenchGradedValue, SpreadsheetBenchAnswerPart, SpreadsheetBenchCellMismatch,
  SpreadsheetBenchCaseGrade, SpreadsheetBenchGradeInput, SpreadsheetBenchGradeReason,
} from './spreadsheetbench-grade.js';
export {
  SPREADSHEETBENCH_ARM_SCHEMA, SPREADSHEETBENCH_CANDIDATE_SOURCES, SPREADSHEETBENCH_ARM_REASONS,
  isSpreadsheetBenchCandidateSource, loadSpreadsheetBenchDataset, runSpreadsheetBenchArm,
} from './spreadsheetbench-arm.js';
export type {
  SpreadsheetBenchCandidateSource, SpreadsheetBenchArmReason, SpreadsheetBenchDataset,
  SpreadsheetBenchArmOptions, SpreadsheetBenchArmConfig, SpreadsheetBenchArmRecord,
  SpreadsheetBenchArmRate, SpreadsheetBenchArmSummary, SpreadsheetBenchArmResult,
  SpreadsheetBenchArmReport,
} from './spreadsheetbench-arm.js';
export {
  SPREADSHEETBENCH_CANDIDATES_SCHEMA, SPREADSHEETBENCH_CANDIDATE_ARM_SCHEMA,
  SPREADSHEETBENCH_CANDIDATE_PREVIEW_DEFAULTS, SPREADSHEETBENCH_CANDIDATE_TEXT_LIMIT,
  SPREADSHEETBENCH_CANDIDATE_EDIT_LIMIT,
  SPREADSHEETBENCH_CANDIDATE_REASONS, SPREADSHEETBENCH_CANDIDATE_SYSTEM,
  previewXlsxWorkbook, buildSpreadsheetBenchCandidateMessages,
  parseSpreadsheetBenchCandidateEdits, applySpreadsheetBenchCandidateEdits,
  runSpreadsheetBenchCandidateArm,
} from './spreadsheetbench-candidates.js';
export type {
  SpreadsheetBenchCandidateReason, SpreadsheetBenchCandidateOutcomeReason,
  SpreadsheetBenchCellValue, SpreadsheetBenchCellEdit, SpreadsheetBenchEditsResult,
  SpreadsheetBenchApplyResult, SpreadsheetBenchCandidateMessage, SpreadsheetBenchCandidateChat,
  SpreadsheetBenchCandidateRecord, SpreadsheetBenchCandidateSummary,
  SpreadsheetBenchCandidateArmConfig, SpreadsheetBenchCandidateArmReport,
} from './spreadsheetbench-candidates.js';
export {
  RRSI_LAB_SUITES, OAK_LAB_SUITES, COMPETITOR_SOURCE_REGISTRY,
  labSuiteNames, isLabSuiteSource, normalizeLabSuiteResult,
} from './rrsi-oak.js';
export type { LabSuiteSource, LabSuiteCase, LabSuiteResult } from './rrsi-oak.js';
export {
  RESOURCE2SKILL_TASKS_SCHEMA, RESOURCE2SKILL_ARM_SCHEMA, RESOURCE2SKILL_ARM_SUITE,
  RESOURCE2SKILL_TASKS_SOURCE, RESOURCE2SKILL_SOURCE_SHA256, RESOURCE2SKILL_PLAN_REASONS,
  RESOURCE2SKILL_PLAN_SYSTEM, bindResource2SkillCapabilityTasks, selectResource2SkillTasks,
  buildResource2SkillPlanMessages, scoreResource2SkillPlan, runResource2SkillCapabilityArm,
} from './resource2skill-tasks.js';
export type {
  Resource2SkillPlanReason, Resource2SkillOutcomeReason, Resource2SkillCapabilityTask,
  Resource2SkillReferenceOnlyTier, Resource2SkillCapabilityBinding, Resource2SkillPlanStep,
  Resource2SkillPlanVerdict, Resource2SkillPlanMessage, Resource2SkillPlanReply,
  Resource2SkillPlanChat, Resource2SkillTaskOutcome, Resource2SkillArmSlice,
  Resource2SkillCapabilityArmReport,
} from './resource2skill-tasks.js';
export {
  COMPETITOR_REPORT_SCHEMA, WILSON_Z_95, normalizeCompetitorRecord, wilsonInterval,
  buildCompetitorReport, exactSignTest, pairedSuiteDelta, renderCompetitorReport,
} from './report.js';
export type {
  CompetitorCaseRecord, CompetitorSuiteSummary, CompetitorReport, PairedSuiteDelta,
} from './report.js';
export {
  COMPETITOR_RUN_SCHEMA, COMPETITOR_EXECUTABLE_SUITES, SKILLLENS_BFCL_CATEGORIES,
  COMPETITOR_DEFAULT_PRICE_CNY_PER_MILLION_TOKENS,
  planSkillLensBfcl, joinSkillLensBfclItems, runCompetitorSuiteArm,
} from './runner.js';
export type { CompetitorExecutableSuite, SkillLensBfclSelection, SkillLensBfclRunReport } from './runner.js';
export { COMPETITOR_PROMPT_PRESETS, resolveCompetitorSystemPrompt } from './prompts.js';
export type { CompetitorPromptPreset } from './prompts.js';
export { SKILL_LENS_STAGE_METRICS_SCHEMA, computeSkillLensStageMetrics } from './skilllens-metrics.js';
export type {
  SkillLensDeltaCell, SkillLensExtractionEfficacy, SkillLensTargetEvolvability,
  SkillLensStageMetrics,
} from './skilllens-metrics.js';
export {
  SKILLLENS_STAGE_SCHEMA, SKILLLENS_STAGE_DOMAIN, SKILLLENS_STAGE_EXTRACTORS,
  SKILLLENS_STAGE_EXPERIENCE_MODES, SKILLLENS_EXTRACTOR_MODEL_MAX_CHARS,
  SKILLLENS_SKILL_MIN_CHARS, SKILLLENS_SKILL_MAX_CHARS, SKILLLENS_STAGE_BRIEF,
  normalizeSkillLensStageExtractor, normalizeSkillLensExtractorModel,
  normalizeSkillLensStageExperience, buildSkillLensRolloutSummary,
  buildSkillLensExtractionMessages,
  skillLensExtractionDigest, normalizeExtractedSkill, composeSkillSystemPrompt,
  buildSkillLensStageCells, buildSkillLensStageReport,
} from './skilllens-stage.js';
export type {
  SkillLensStageExtractor, SkillLensStageExperience, SkillLensRolloutSummary,
  SkillLensExperienceInput, SkillLensExtractionMessage, ExtractedSkill,
  SkillLensStageCellInput, SkillLensStageReport,
} from './skilllens-stage.js';
