// API-skill layer: descriptor ingestion (curl, Postman, Insomnia, OpenAPI,
// samples) into one catalog IR, deterministic composition, validation, and
// Arazzo 1.0.1 export.

export {
  API_SKILL_CATALOG_SCHEMA, API_SKILL_SCHEMA, API_SKILL_ERRORS, ApiSkillError,
} from './internal.mjs';
export { ingestApiSkill, classifyEnvironment, normalizePathTemplate } from './ingest.mjs';
export { composeSkill, API_SKILL_ENVIRONMENT_PARAMETER } from './compose.mjs';
export { validateSkill } from './validate.mjs';
export { toArazzo, ARAZZO_VERSION } from './arazzo.mjs';
