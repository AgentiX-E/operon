// The semantic schema and its compile-time gates.
//
// Five logical-validity checks are named separately because they fail for
// different reasons and need different repairs: disjointness, restriction,
// property-level shape, global consistency and unsatisfiable classes. The check
// is a pure mirror of an offline reasoner gate: cheap enough to run on every
// compile, every diagnostic carries a JSON instance path, and it does not claim
// that logical consistency implies factual truth or policy compliance.
//
// A query is validated and repaired against the schema before any data is read.
// The repair is deliberately narrow: rename a known alias, coerce a numeric
// string, swap an inverted bound, drop an unknown or duplicate projection.
// Anything else stays a named refusal rather than a guess.

import { OAK_ERRORS, OakError } from './errors.js';
import { codePointCompare, digestOf, stableSortBy } from './canonical.js';

export const XSD = 'http://www.w3.org/2001/XMLSchema#';
export const NUMERIC_XSD: ReadonlySet<string> = new Set([
  `${XSD}integer`, `${XSD}decimal`, `${XSD}double`, `${XSD}float`, `${XSD}int`, `${XSD}long`,
]);

export const QUERY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  price: 'nightlyRate',
  cost: 'nightlyRate',
  stars: 'rating',
  cityName: 'city',
  cityname: 'city',
  host: 'host',
});

export interface OakClassDef {
  readonly id: string;
  readonly label?: string;
  readonly subClassOf?: readonly string[];
  readonly disjointWith?: readonly string[];
  readonly properties?: readonly string[];
}

export interface OakPropertyDef {
  readonly id: string;
  readonly kind?: string;
  readonly domain?: string;
  readonly range?: string;
  readonly required?: boolean;
  readonly maxCount?: number;
  readonly primaryKey?: boolean;
}

export interface OakRestrictionDef {
  readonly kind?: string;
  readonly onClass?: string;
  readonly onProperty?: string;
  readonly value?: unknown;
}

export interface OakSchema {
  readonly id: string;
  readonly classes?: readonly OakClassDef[];
  readonly properties?: readonly OakPropertyDef[];
  readonly restrictions?: readonly OakRestrictionDef[];
}

export interface OakDiagnostic {
  code: string;
  instancePath: string;
  message: string;
  dimension?: string;
  property?: string;
  classId?: string;
  entityKey?: string | null;
  relation?: string;
  target?: string;
  chunk?: number;
  [extra: string]: unknown;
}

export interface OakDlResult {
  ok: boolean;
  diagnostics: OakDiagnostic[];
  five: {
    disjointness: { ok: boolean };
    restriction: { ok: boolean };
    propertyLevel: { ok: boolean };
    globalConsistency: { ok: boolean };
    unsatisfiableClasses: { ok: boolean; found: string[] };
  };
  dimensionFailures: number;
  code: string | null;
}

export interface OakQueryFilter {
  readonly kind: string;
  readonly property: string;
  readonly value?: unknown;
  readonly op?: string;
}

export interface OakRelatedJoin {
  readonly target: string;
  readonly property: string;
  readonly filters?: readonly OakQueryFilter[];
}

export interface OakQuery {
  readonly target: string;
  readonly match?: Readonly<Record<string, unknown>>;
  readonly filters?: readonly OakQueryFilter[];
  readonly select?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
  readonly required?: Readonly<Record<string, { readonly required?: boolean }>>;
  readonly related?: readonly OakRelatedJoin[];
}

export interface OakRepairChange {
  path: string;
  from?: unknown;
  to?: unknown;
  why: string;
  property?: string;
}

export interface OakQueryCheck {
  ok: boolean;
  diagnostics: OakDiagnostic[];
}

export interface OakRepairResult {
  ok: boolean;
  query: OakQuery;
  changes: OakRepairChange[];
  remaining: OakDiagnostic[];
}

export interface OakOntologyDocument {
  id: string;
  classes: Array<{ id: string; label?: string; subClassOf?: string[] }>;
  properties: Array<{ id: string; kind?: string; domain?: string; range?: string; required?: true; maxCount?: number }>;
}

export interface OakOwsProjection {
  document: { dsl: string; namespace: string; name: string; version: string };
  input: { schema: Record<string, unknown> };
  output: { schema: Record<string, unknown> };
  catalog: {
    name: string;
    classes: string[];
    properties: Array<{ id: string; kind?: string; domain?: string; range?: string; required: boolean }>;
  };
}

const ancestorsOf = (classes: Map<string, OakClassDef>, id: string): Set<string> => {
  const out = new Set<string>();
  const walk = (cur: string, seen: Set<string>): void => {
    if (seen.has(cur)) return;
    seen.add(cur);
    const cls = classes.get(cur);
    if (!cls) return;
    out.add(cur);
    for (const parent of cls.subClassOf ?? []) walk(parent, seen);
  };
  walk(id, new Set<string>());
  return out;
};

const classDisjoints = (classes: Map<string, OakClassDef>): Map<string, Set<string>> => {
  const map = new Map<string, Set<string>>();
  for (const cls of classes.values()) {
    map.set(cls.id, new Set(cls.disjointWith ?? []));
  }
  for (const [id, set] of map) {
    for (const other of set) {
      const inverse = map.get(other);
      if (inverse) inverse.add(id);
    }
  }
  return map;
};

/**
 * Check the schema on the five named dimensions. Every failure is reported,
 * not only the first, because a repair loop needs the whole list.
 */
export function checkDL(schema: OakSchema): OakDlResult {
  const diagnostics: OakDiagnostic[] = [];
  const classes = new Map<string, OakClassDef>();
  const properties = new Map<string, OakPropertyDef>();
  const add = (code: string, instancePath: string, message: string, extra: Record<string, unknown> = {}): void => {
    diagnostics.push({ code, instancePath, message, ...extra });
  };

  if (!schema || typeof schema !== 'object' || typeof schema.id !== 'string') {
    add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, '$', 'a semantic schema needs a string id');
    return finish(diagnostics, []);
  }
  for (const [i, cls] of (schema.classes ?? []).entries()) {
    if (!cls || typeof cls.id !== 'string' || cls.id.length === 0) {
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.classes[${i}].id`, 'every class needs an IRI');
      continue;
    }
    if (classes.has(cls.id)) add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.classes[${i}].id`, `duplicate class ${cls.id}`);
    classes.set(cls.id, cls);
  }
  for (const [i, prop] of (schema.properties ?? []).entries()) {
    if (!prop || typeof prop.id !== 'string' || prop.id.length === 0) {
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].id`, 'every property needs an IRI');
      continue;
    }
    if (properties.has(prop.id)) add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].id`, `duplicate property ${prop.id}`);
    properties.set(prop.id, prop);
  }

  // Unknown references: a property domain/range or restriction that names a
  // class outside the schema is refused, because a missing class is not an
  // open world here — it is a compile error.
  for (const [i, cls] of (schema.classes ?? []).entries()) {
    for (const [j, parent] of (cls.subClassOf ?? []).entries()) {
      if (!classes.has(parent)) add(OAK_ERRORS.UNKNOWN_CLASS, `$.classes[${i}].subClassOf[${j}]`, `unknown superclass ${parent}`);
    }
    for (const [j, other] of (cls.disjointWith ?? []).entries()) {
      if (!classes.has(other)) add(OAK_ERRORS.UNKNOWN_CLASS, `$.classes[${i}].disjointWith[${j}]`, `unknown disjoint class ${other}`);
    }
  }
  for (const [i, prop] of (schema.properties ?? []).entries()) {
    if (!classes.has(prop.domain ?? '')) {
      add(OAK_ERRORS.UNKNOWN_CLASS, `$.properties[${i}].domain`, `unknown domain class ${String(prop.domain)}`);
    }
    if (prop.kind === 'object' && !classes.has(prop.range ?? '')) {
      add(OAK_ERRORS.UNKNOWN_CLASS, `$.properties[${i}].range`, `unknown range class ${String(prop.range)}`);
    }
  }
  for (const [i, rule] of (schema.restrictions ?? []).entries()) {
    if (rule.kind !== 'unsatisfiable' && !properties.has(rule.onProperty ?? '')) {
      add(OAK_ERRORS.UNKNOWN_CLASS, `$.restrictions[${i}].onProperty`, `unknown restricted property ${String(rule.onProperty)}`);
    }
    if (rule.onClass && !classes.has(rule.onClass)) {
      add(OAK_ERRORS.UNKNOWN_CLASS, `$.restrictions[${i}].onClass`, `unknown restricted class ${rule.onClass}`);
    }
    if (rule.kind === 'allValuesFrom' && typeof rule.value === 'string'
      && !classes.has(rule.value) && !rule.value.startsWith(XSD)) {
      add(OAK_ERRORS.UNKNOWN_CLASS, `$.restrictions[${i}].value`, `unknown restriction value class ${rule.value}`);
    }
  }

  // Dimension 1: disjointness.
  const disj = classDisjoints(classes);
  let disjointnessOk = true;
  for (const [i, cls] of (schema.classes ?? []).entries()) {
    if ((cls.disjointWith ?? []).includes(cls.id)) {
      disjointnessOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.classes[${i}].disjointWith`, `${cls.id} is disjoint with itself`, { dimension: 'disjointness' });
    }
  }

  // Dimension 2: restrictions and cardinality bounds.
  let restrictionOk = true;
  const minByClassProp = new Map<string, number>();
  const maxByClassProp = new Map<string, number>();
  for (const [i, prop] of (schema.properties ?? []).entries()) {
    if (prop.required === true && prop.maxCount === 0) {
      restrictionOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].required`, `${prop.id} is required and capped at zero`, { dimension: 'restriction' });
    }
  }
  for (const [i, rule] of (schema.restrictions ?? []).entries()) {
    if (!['minCount', 'maxCount', 'allValuesFrom', 'someValuesFrom', 'unsatisfiable'].includes(rule.kind ?? '')) {
      restrictionOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.restrictions[${i}].kind`, `unknown restriction kind ${String(rule.kind)}`, { dimension: 'restriction' });
      continue;
    }
    const key = `${rule.onClass ?? '*'}\u0000${String(rule.onProperty)}`;
    if (rule.kind === 'minCount') minByClassProp.set(key, Math.max(minByClassProp.get(key) ?? 0, Number(rule.value ?? 0)));
    if (rule.kind === 'maxCount') {
      const prior = maxByClassProp.get(key);
      const value = Number(rule.value ?? 0);
      maxByClassProp.set(key, prior === undefined ? value : Math.min(prior, value));
    }
    if ((rule.kind === 'minCount' || rule.kind === 'maxCount')
      && (!Number.isInteger(Number(rule.value)) || Number(rule.value) < 0)) {
      restrictionOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.restrictions[${i}].value`, 'cardinality must be a non-negative integer', { dimension: 'restriction' });
    }
  }
  for (const [key, min] of minByClassProp) {
    const max = maxByClassProp.get(key);
    if (max !== undefined && min > max) {
      restrictionOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, '$.restrictions', `minCount ${min} exceeds maxCount ${max} on ${key.replace('\u0000', '/')}`, { dimension: 'restriction' });
    }
  }

  // Dimension 3: property-level shape.
  let propertyLevelOk = true;
  for (const [i, prop] of (schema.properties ?? []).entries()) {
    if (prop.kind !== 'datatype' && prop.kind !== 'object') {
      propertyLevelOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].kind`, `property ${prop.id} has unsupported kind ${String(prop.kind)}`, { dimension: 'propertyLevel' });
    }
    if (prop.kind === 'datatype' && !String(prop.range ?? '').startsWith(XSD)) {
      propertyLevelOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].range`, `datatype property ${prop.id} must range over an XSD datatype`, { dimension: 'propertyLevel' });
    }
    if (prop.maxCount !== undefined && (!Number.isInteger(prop.maxCount) || prop.maxCount < 1)) {
      propertyLevelOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.properties[${i}].maxCount`, `cardinality on ${prop.id} must be a positive integer`, { dimension: 'propertyLevel' });
    }
  }

  // Dimension 4: global consistency.
  let globalOk = true;
  for (const [i, rule] of (schema.restrictions ?? []).entries()) {
    if (rule.kind !== 'allValuesFrom' || !rule.onProperty) continue;
    const prop = properties.get(rule.onProperty);
    if (!prop || prop.kind !== 'object' || typeof prop.range !== 'string' || typeof rule.value !== 'string') continue;
    if (!classes.has(prop.range) || !classes.has(rule.value)) continue;
    const clash = disj.get(prop.range)?.has(rule.value) === true && rule.value !== prop.range;
    if (clash) {
      globalOk = false;
      add(OAK_ERRORS.INCONSISTENT_ONTOLOGY, `$.restrictions[${i}].value`, `${rule.onProperty} ranges over ${prop.range} but allValuesFrom ${rule.value}, which is disjoint`, { dimension: 'globalConsistency' });
    }
  }

  // Dimension 5: unsatisfiable classes.
  const unsatisfiable = new Set<string>();
  for (const cls of classes.values()) {
    const ancestors = ancestorsOf(classes, cls.id);
    for (const anc of ancestors) {
      const direct = disj.get(anc)!;
      for (const other of direct) {
        if (ancestors.has(other)) unsatisfiable.add(cls.id);
      }
    }
  }
  for (const rule of schema.restrictions ?? []) {
    if (rule.kind === 'unsatisfiable' && rule.onClass) unsatisfiable.add(rule.onClass);
  }
  const found = [...unsatisfiable].sort(codePointCompare);
  for (const id of found) {
    add(OAK_ERRORS.UNSATISFIABLE_CLASS, '$.classes', `class ${id} has no possible instance`, { dimension: 'unsatisfiableClasses', classId: id });
  }
  const five = {
    disjointness: { ok: disjointnessOk },
    restriction: { ok: restrictionOk },
    propertyLevel: { ok: propertyLevelOk },
    globalConsistency: { ok: globalOk },
    unsatisfiableClasses: { ok: found.length === 0, found },
  };
  return finish(diagnostics, found, five);
}

function finish(
  diagnostics: OakDiagnostic[],
  found: string[],
  five?: OakDlResult['five'],
): OakDlResult {
  const has = (code: string): boolean => diagnostics.some((d) => d.code === code);
  const code = has(OAK_ERRORS.UNKNOWN_CLASS)
    ? OAK_ERRORS.UNKNOWN_CLASS
    : has(OAK_ERRORS.INCONSISTENT_ONTOLOGY)
      ? OAK_ERRORS.INCONSISTENT_ONTOLOGY
      : has(OAK_ERRORS.UNSATISFIABLE_CLASS)
        ? OAK_ERRORS.UNSATISFIABLE_CLASS
        : null;
  return {
    ok: diagnostics.length === 0,
    diagnostics,
    five: five ?? {
      disjointness: { ok: !diagnostics.some((d) => d.dimension === 'disjointness') },
      restriction: { ok: !diagnostics.some((d) => d.dimension === 'restriction') },
      propertyLevel: { ok: !diagnostics.some((d) => d.dimension === 'propertyLevel') },
      globalConsistency: { ok: !diagnostics.some((d) => d.dimension === 'globalConsistency') },
      unsatisfiableClasses: {
        ok: !diagnostics.some((d) => d.dimension === 'unsatisfiableClasses'),
        found,
      },
    },
    dimensionFailures: diagnostics.filter((d) => d.dimension !== undefined).length,
    code,
  };
}

export function assertSemantic(schema: OakSchema): OakDlResult {
  const result = checkDL(schema);
  if (!result.ok) {
    const first = result.diagnostics[0]!;
    throw new OakError(first.code, first.message, {
      diagnostics: result.diagnostics,
      instancePath: first.instancePath,
      dimension: first.dimension ?? null,
    });
  }
  return result;
}

export interface OakSchemaIndex {
  classes: Map<string, OakClassDef>;
  properties: Map<string, OakPropertyDef>;
}

export function classIndex(schema: OakSchema): OakSchemaIndex {
  const classes = new Map<string, OakClassDef>((schema.classes ?? []).map((c) => [c.id, c]));
  const properties = new Map<string, OakPropertyDef>((schema.properties ?? []).map((p) => [p.id, p]));
  return { classes, properties };
}

export function propertyVisibleOn(classes: Map<string, OakClassDef>, property: OakPropertyDef, classId: string): boolean {
  const ancestors = ancestorsOf(classes, classId);
  for (const clsId of ancestors) {
    const cls = classes.get(clsId)!;
    const props = cls.properties ?? [];
    if (props.includes(property.id)) return true;
    if (property.domain === clsId) return true;
  }
  return property.domain === classId;
}

export function isNumericProperty(property: OakPropertyDef | undefined): boolean {
  return property?.kind === 'datatype' && NUMERIC_XSD.has(property.range ?? '');
}

export function isBooleanProperty(property: OakPropertyDef | undefined): boolean {
  return property?.kind === 'datatype' && property.range === `${XSD}boolean`;
}

/**
 * Validate a query against the schema. Every diagnostic carries the JSON path
 * of the field that caused it, so a repair can change exactly that field.
 */
export function validateQuery(schema: OakSchema, query: OakQuery): OakQueryCheck {
  const diagnostics: OakDiagnostic[] = [];
  const { classes, properties } = classIndex(schema);
  const add = (code: string, instancePath: string, message: string, extra: Record<string, unknown> = {}): void => {
    diagnostics.push({ code, instancePath, message, ...extra });
  };
  if (!query || typeof query !== 'object') {
    add(OAK_ERRORS.QUERY_INVALID, '$', 'a query must be an object');
    return { ok: false, diagnostics };
  }
  if (!classes.has(query.target)) {
    add(OAK_ERRORS.UNKNOWN_CLASS, '$.target', `unknown target class ${String(query.target)}`);
  }
  const target = classes.get(query.target);
  const checkProp = (name: string, instancePath: string): OakPropertyDef | null => {
    const prop = properties.get(name);
    if (!prop) {
      add(OAK_ERRORS.UNKNOWN_PROPERTY, instancePath, `unknown property ${name}`);
      return null;
    }
    if (target && !propertyVisibleOn(classes, prop, query.target)) {
      add(OAK_ERRORS.UNKNOWN_PROPERTY, instancePath, `property ${name} is not declared on ${query.target}`);
      return null;
    }
    return prop;
  };
  for (const [name, value] of Object.entries(query.match ?? {})) {
    const prop = checkProp(name, `$.match.${name}`);
    if (prop && isBooleanProperty(prop) && typeof value !== 'boolean') {
      add(OAK_ERRORS.QUERY_INVALID, `$.match.${name}`, `${name} is boolean and its match value must be a boolean`);
    }
  }
  for (const [idx, filter] of (query.filters ?? []).entries()) {
    if (!filter || typeof filter !== 'object') {
      add(OAK_ERRORS.QUERY_INVALID, `$.filters[${idx}]`, 'filter must be an object');
      continue;
    }
    const prop = checkProp(filter.property, `$.filters[${idx}].property`);
    if (prop && filter.kind === 'numeric') {
      if (!isNumericProperty(prop)) {
        add(OAK_ERRORS.QUERY_INVALID, `$.filters[${idx}].property`, `${filter.property} is not numeric`);
      } else if (typeof filter.value !== 'number' || !Number.isFinite(filter.value)) {
        add(OAK_ERRORS.QUERY_INVALID, `$.filters[${idx}].value`, 'numeric filter value must be a finite number');
      }
    }
    if (prop && (filter.kind === 'eq' || filter.kind === 'neq') && isBooleanProperty(prop)
      && typeof filter.value !== 'boolean') {
      add(OAK_ERRORS.QUERY_INVALID, `$.filters[${idx}].value`, `${filter.property} is boolean and its filter value must be a boolean`);
    }
    if (!['eq', 'neq', 'numeric', 'inSet'].includes(filter.kind)) {
      add(OAK_ERRORS.QUERY_INVALID, `$.filters[${idx}].kind`, `unknown filter kind ${String(filter.kind)}`);
    }
  }
  for (const [idx, name] of (query.select ?? []).entries()) checkProp(name, `$.select[${idx}]`);
  // Contradictory bounds on one property: low > high.
  const ranges = new Map<string, { min: { value: number; at: number } | null; max: { value: number; at: number } | null }>();
  for (const [idx, filter] of (query.filters ?? []).entries()) {
    if (!filter || filter.kind !== 'numeric' || typeof filter.value !== 'number') continue;
    const cur = ranges.get(filter.property) ?? { min: null, max: null };
    if (filter.op === 'gte' || filter.op === 'gt') cur.min = { value: filter.value, at: idx };
    if (filter.op === 'lte' || filter.op === 'lt') cur.max = { value: filter.value, at: idx };
    ranges.set(filter.property, cur);
  }
  for (const [name, range] of ranges) {
    if (range.min && range.max && range.min.value > range.max.value) {
      add(OAK_ERRORS.QUERY_INVALID, `$.filters[${range.max.at}].value`, `range on ${name} is inverted`, { property: name });
    }
  }
  if (query.params && typeof query.params !== 'object') {
    add(OAK_ERRORS.QUERY_INVALID, '$.params', 'params must be an object');
  }
  for (const [slot, spec] of Object.entries(query.required ?? {})) {
    if (spec?.required && (query.params?.[slot] === undefined || query.params?.[slot] === null || query.params?.[slot] === '')) {
      add(OAK_ERRORS.QUERY_INVALID, `$.params.${slot}`, `required slot ${slot} is missing`);
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
}

/**
 * Narrow deterministic repair. Returns the repaired query plus the list of
 * changes; refuses when a diagnostic is outside the documented repair set.
 */
export function repairQuery(schema: OakSchema, query: OakQuery): OakRepairResult {
  const changes: OakRepairChange[] = [];
  type MutableQuery = {
    target?: string;
    match?: Record<string, unknown>;
    filters?: Array<{ kind: string; property: string; value?: unknown; op?: string }>;
    select?: string[];
    params?: Record<string, unknown>;
    required?: Record<string, { required?: boolean }>;
    related?: readonly OakRelatedJoin[];
  };
  const next = JSON.parse(JSON.stringify(query ?? {})) as MutableQuery;
  const { properties } = classIndex(schema);
  const fixPropName = (name: string, path: string): string => {
    if (properties.has(name)) return name;
    const alias = QUERY_ALIASES[name];
    if (alias && properties.has(alias)) {
      changes.push({ path, from: name, to: alias, why: 'alias' });
      return alias;
    }
    return name;
  };
  if (next.match) {
    const fixed: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(next.match)) {
      fixed[fixPropName(name, `$.match.${name}`)] = value;
    }
    next.match = fixed;
  }
  for (const [idx, filter] of (next.filters ?? []).entries()) {
    if (!filter || typeof filter !== 'object') continue;
    filter.property = fixPropName(filter.property, `$.filters[${idx}].property`);
    if (filter.kind === 'numeric' && typeof filter.value === 'string' && filter.value.trim() !== '' && Number.isFinite(Number(filter.value))) {
      changes.push({ path: `$.filters[${idx}].value`, from: filter.value, to: Number(filter.value), why: 'numeric-coercion' });
      filter.value = Number(filter.value);
    }
  }
  // Swap an inverted numeric range.
  const byProperty = new Map<string, { min?: { value?: unknown }; max?: { value?: unknown } }>();
  for (const filter of next.filters ?? []) {
    if (!filter || filter.kind !== 'numeric') continue;
    const entry = byProperty.get(filter.property) ?? {};
    if (filter.op === 'gte' || filter.op === 'gt') entry.min = filter;
    if (filter.op === 'lte' || filter.op === 'lt') entry.max = filter;
    byProperty.set(filter.property, entry);
  }
  for (const [name, entry] of byProperty) {
    if (entry.min && entry.max && Number(entry.min.value) > Number(entry.max.value)) {
      const tmp = entry.min.value;
      entry.min.value = entry.max.value;
      entry.max.value = tmp;
      changes.push({
        path: '$.filters', property: name, why: 'range-swap',
        from: [entry.max.value, entry.min.value], to: [entry.min.value, entry.max.value],
      });
    }
  }
  if (Array.isArray(next.select)) {
    const currentSelect = next.select;
    const kept: string[] = [];
    for (const [idx, name] of currentSelect.entries()) {
      const fixed = fixPropName(name, `$.select[${idx}]`);
      if (properties.has(fixed) && !kept.includes(fixed)) kept.push(fixed);
    }
    if (kept.length !== currentSelect.length || kept.some((v, i) => v !== currentSelect[i])) {
      changes.push({ path: '$.select', from: currentSelect, to: kept, why: 'projection-cleanup' });
    }
    next.select = kept;
  }
  const after = validateQuery(schema, next as unknown as OakQuery);
  return { ok: after.ok, query: next as unknown as OakQuery, changes, remaining: after.diagnostics };
}

/** Project the schema to a class/property document another host can compile. */
export function projectOntologyDocument(schema: OakSchema): OakOntologyDocument {
  return {
    id: schema.id,
    classes: (schema.classes ?? []).map((c) => ({
      id: c.id,
      ...(c.label !== undefined ? { label: c.label } : {}),
      ...(c.subClassOf ? { subClassOf: [...c.subClassOf] } : {}),
    })),
    properties: (schema.properties ?? []).map((p) => ({
      id: p.id,
      ...(p.kind !== undefined ? { kind: p.kind } : {}),
      ...(p.domain !== undefined ? { domain: p.domain } : {}),
      ...(p.range !== undefined ? { range: p.range } : {}),
      ...(p.required === true ? { required: true as const } : {}),
      ...(p.maxCount !== undefined ? { maxCount: p.maxCount } : {}),
    })),
  };
}

/** The workflow-definition projection: deterministic in the schema. */
export function projectToOws(schema: OakSchema, workflowName = 'oak-task'): OakOwsProjection {
  const document = projectOntologyDocument(schema);
  const classes = stableSortBy(document.classes, (c) => c.id);
  const properties = stableSortBy(document.properties, (p) => p.id);
  return {
    document: { dsl: '1.1.0', namespace: 'oak', name: workflowName, version: '1.0.0' },
    input: {
      schema: {
        type: 'object',
        required: ['target'],
        properties: {
          target: { enum: classes.map((c) => c.id) },
          match: { type: 'object' },
          filters: { type: 'array' },
          select: { type: 'array', items: { enum: properties.map((p) => p.id) } },
        },
      },
    },
    output: {
      schema: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id'],
          properties: Object.fromEntries(properties.map((p) => [p.id, { type: p.kind === 'datatype' ? p.range : 'string' }])),
        },
      },
    },
    catalog: {
      name: schema.id,
      classes: classes.map((c) => c.id),
      properties: properties.map((p) => ({
        id: p.id,
        ...(p.kind === undefined ? {} : { kind: p.kind }),
        ...(p.domain === undefined ? {} : { domain: p.domain }),
        ...(p.range === undefined ? {} : { range: p.range }),
        required: p.required === true,
      })),
    },
  };
}

export function schemaDigest(schema: OakSchema): string {
  return digestOf(schema);
}

