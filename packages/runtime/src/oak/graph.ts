// The typed evidence graph, as a value.
//
// The graph is built from a task corpus by chunk -> map -> merge. Input order
// is discarded before chunking (records are sorted by canonical JSON), so
// reversing the corpus yields the same snapshot fingerprint. Entity folding is
// keyed by the signature (type, primary key), duplicates are counted, and
// derived edges are computed by code rather than asked of a model. The snapshot
// is a value: there is no store and no mutation API. Operators read it; the
// graph gate refuses dangling references, disconnected relations and missing
// required fields.

import { OAK_ERRORS, OakError, fail } from './errors.js';
import { canonicalJson, digestOf, deepFreeze, codePointCompare } from './canonical.js';
import type { OakDiagnostic, OakPropertyDef, OakSchema } from './schema.js';

export interface OakRecord {
  readonly [key: string]: unknown;
}

export interface OakDeriveRule {
  readonly from?: string;
  readonly property: string;
  readonly relation: string;
}

export interface OakGraphEntity {
  key: string;
  id: string;
  type: string;
  properties: Record<string, unknown>;
  links: Record<string, string>;
  sources: number[];
}

export interface OakGraphEdge {
  from: string;
  to: string;
  relation: string;
  derived: boolean;
  via?: string;
}

export interface OakGraphSnapshot {
  entities: OakGraphEntity[];
  edges: OakGraphEdge[];
  fingerprint: string;
  stats: {
    records: number;
    chunks: number;
    entities: number;
    edges: number;
    duplicatesFolded: number;
    quarantined: number;
    diagnostics: number;
  };
  diagnostics: OakDiagnostic[];
}

export interface OakGraphIndex {
  byKey: Map<string, OakGraphEntity>;
  byType: Map<string, OakGraphEntity[]>;
  out: Map<string, OakGraphEdge[]>;
  incoming: Map<string, OakGraphEdge[]>;
}

export interface OakGateVerdict {
  ok: boolean;
  diagnostics: OakDiagnostic[];
  codes: string[];
  checked: number;
}

export interface OakRow {
  __key?: string;
  key?: string;
  id?: string;
  type?: string;
  [key: string]: unknown;
}

function primaryKeyOf(schema: OakSchema, type: string): string {
  const prop = (schema.properties ?? []).find((p) => p.domain === type && p.primaryKey === true);
  return prop ? prop.id : 'id';
}

function propertiesOfClass(schema: OakSchema, type: string): OakPropertyDef[] {
  const ancestors = new Set<string>();
  const byId = new Map((schema.classes ?? []).map((c) => [c.id, c]));
  const walk = (id: string): void => {
    if (ancestors.has(id)) return;
    ancestors.add(id);
    for (const p of byId.get(id)?.subClassOf ?? []) walk(p);
  };
  walk(type);
  const out: OakPropertyDef[] = [];
  for (const p of schema.properties ?? []) {
    if (p.domain !== undefined && ancestors.has(p.domain)) out.push(p);
  }
  return out;
}

/** Validate one corpus record before map; returns a diagnostic or null. */
export function inspectRecord(schema: OakSchema, record: unknown): OakDiagnostic | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { code: OAK_ERRORS.GRAPH_MISSING_FIELD, instancePath: '$', message: 'record must be an object' };
  }
  const typed = record as Record<string, unknown>;
  const type = typed.__type;
  const cls = (schema.classes ?? []).find((c) => c.id === type);
  if (!cls) return { code: OAK_ERRORS.UNKNOWN_CLASS, instancePath: '$.__type', message: `unknown record type ${String(type)}` };
  const props = propertiesOfClass(schema, type as string);
  const known = new Set(props.map((p) => p.id));
  for (const name of Object.keys(typed)) {
    if (name === '__type') continue;
    if (!known.has(name)) {
      return { code: OAK_ERRORS.UNKNOWN_PROPERTY, instancePath: `$.${name}`, message: `property ${name} is not declared on ${String(type)}` };
    }
  }
  for (const prop of props) {
    if (prop.required === true && (typed[prop.id] === undefined || typed[prop.id] === null || typed[prop.id] === '')) {
      return {
        code: OAK_ERRORS.GRAPH_MISSING_FIELD, instancePath: `$.${prop.id}`,
        message: `required property ${prop.id} is missing on ${String(type)}`,
        property: prop.id, entityType: String(type),
      };
    }
  }
  return null;
}

export interface OakGraphBuildInput {
  readonly schema: OakSchema;
  readonly records: readonly OakRecord[];
  readonly chunkSize?: number;
  readonly deriveRules?: readonly OakDeriveRule[];
  readonly quarantine?: boolean;
}

/**
 * Build the snapshot. Records are sorted canonically first, chunked, mapped to
 * partial entity/edge records, then merged by signature.
 */
export function buildGraphSnapshot({
  schema, records, chunkSize = 4, deriveRules = [], quarantine = true,
}: OakGraphBuildInput): OakGraphSnapshot {
  if (!Array.isArray(records)) fail(OAK_ERRORS.INCONSISTENT_ONTOLOGY, 'records must be an array', {});
  const propsByClass = new Map((schema.classes ?? []).map((c) => [c.id, propertiesOfClass(schema, c.id)]));
  const canonicalRecords = [...records].sort((a, b) => codePointCompare(canonicalJson(a), canonicalJson(b)));
  const chunks: Array<readonly OakRecord[]> = [];
  for (let i = 0; i < canonicalRecords.length; i += chunkSize) {
    chunks.push(canonicalRecords.slice(i, i + chunkSize));
  }
  const partials = new Map<string, OakGraphEntity>();
  const diagnostics: OakDiagnostic[] = [];
  const edgeMap = new Map<string, OakGraphEdge>();
  let duplicatesFolded = 0;
  let quarantined = 0;
  let chunkIndex = 0;
  for (const chunk of chunks) {
    chunkIndex += 1;
    for (const record of chunk) {
      const issue = inspectRecord(schema, record);
      if (issue) {
        diagnostics.push({ ...issue, chunk: chunkIndex });
        if (quarantine) { quarantined += 1; continue; }
      }
      const type = record?.__type;
      if (typeof type !== 'string') continue;
      const pk = (record as Record<string, unknown>)[primaryKeyOf(schema, type)];
      if (pk === undefined || pk === null || pk === '') continue;
      const key = `${type}:${String(pk)}`;
      const props = propsByClass.get(type) ?? [];
      const properties: Record<string, unknown> = {};
      const links: Record<string, string> = {};
      for (const prop of props) {
        const value = (record as Record<string, unknown>)[prop.id];
        if (value === undefined) continue;
        if (prop.kind === 'object') {
          links[prop.id] = String(value).includes(':') ? String(value) : `${String(prop.range)}:${String(value)}`;
        } else {
          properties[prop.id] = value;
        }
      }
      const existing = partials.get(key);
      if (existing) {
        duplicatesFolded += 1;
        const mergedProps = { ...existing.properties };
        for (const [k, v] of Object.entries(properties)) {
          if (mergedProps[k] === undefined) mergedProps[k] = v;
          else if (canonicalJson(mergedProps[k]) !== canonicalJson(v)) {
            mergedProps[k] = codePointCompare(canonicalJson(v), canonicalJson(mergedProps[k])) < 0 ? v : mergedProps[k];
          }
        }
        const mergedLinks = { ...existing.links };
        for (const k of Object.keys(links).sort(codePointCompare)) {
          if (mergedLinks[k] === undefined) mergedLinks[k] = links[k]!;
        }
        existing.properties = mergedProps;
        existing.links = mergedLinks;
        if (!existing.sources.includes(chunkIndex)) existing.sources.push(chunkIndex);
      } else {
        partials.set(key, { key, id: String(pk), type, properties, links, sources: [chunkIndex] });
      }
      for (const [rel, target] of Object.entries(links)) {
        const edgeKey = `${key}|${rel}|${target}`;
        if (!edgeMap.has(edgeKey)) edgeMap.set(edgeKey, { from: key, to: target, relation: rel, derived: false });
      }
    }
  }
  // Quarantine: a record whose object link points at an entity that does not
  // exist cannot enter a trusted snapshot. Removing one can leave another
  // dangling, so the pass runs to a fixed point.
  if (quarantine) {
    let changed = true;
    while (changed) {
      changed = false;
      for (const [key, entity] of [...partials.entries()]) {
        const dangling = Object.entries(entity.links).filter(([, target]) => !partials.has(target));
        if (dangling.length === 0) continue;
        partials.delete(key);
        quarantined += 1;
        changed = true;
        for (const [rel, target] of dangling) {
          diagnostics.push({
            code: OAK_ERRORS.GRAPH_DANGLING, instancePath: `$.${rel}`, entityKey: key, relation: rel, target,
            message: `quarantined: ${key} links to missing ${target}`,
          });
        }
        for (const edgeKey of [...edgeMap.keys()]) {
          const edge = edgeMap.get(edgeKey)!;
          if (edge.from === key || edge.to === key) edgeMap.delete(edgeKey);
        }
      }
    }
  }
  // Derived edges: computed from properties, never asked of a model.
  for (const rule of deriveRules) {
    const groups = new Map<string, string[]>();
    for (const entity of partials.values()) {
      if (rule.from && entity.type !== rule.from) continue;
      const value = entity.properties[rule.property];
      if (value === undefined) continue;
      const id = `${rule.property}:${String(value)}`;
      const list = groups.get(id) ?? [];
      list.push(entity.key);
      groups.set(id, list);
    }
    for (const [groupId, keys] of groups) {
      const sorted = [...keys].sort(codePointCompare);
      for (let i = 0; i < sorted.length; i += 1) {
        for (let j = i + 1; j < sorted.length; j += 1) {
          const edgeKey = `${sorted[i]}|${rule.relation}|${sorted[j]}`;
          if (!edgeMap.has(edgeKey)) {
            edgeMap.set(edgeKey, {
              from: sorted[i]!, to: sorted[j]!, relation: rule.relation, derived: true, via: groupId,
            });
          }
        }
      }
    }
  }
  const entities = [...partials.values()].sort((a, b) => codePointCompare(a.key, b.key));
  const edges = [...edgeMap.values()].sort((a, b) => codePointCompare(
    `${a.from}|${a.relation}|${a.to}`, `${b.from}|${b.relation}|${b.to}`,
  ));
  // Provenance (`sources`: which chunk an entity was seen in) is not part of
  // the identity: a different chunk size or record order must not change the
  // snapshot fingerprint.
  const fingerprint = digestOf({
    entities: entities.map(({ key, id, type, properties, links }) => ({ key, id, type, properties, links })),
    edges,
  });
  return deepFreeze({
    entities,
    edges,
    fingerprint,
    stats: {
      records: records.length,
      chunks: chunks.length,
      entities: entities.length,
      edges: edges.length,
      duplicatesFolded,
      quarantined,
      diagnostics: diagnostics.length,
    },
    diagnostics,
  });
}

export function graphIndex(snapshot: OakGraphSnapshot): OakGraphIndex {
  const byKey = new Map<string, OakGraphEntity>();
  const byType = new Map<string, OakGraphEntity[]>();
  for (const entity of snapshot.entities) {
    byKey.set(entity.key, entity);
    const list = byType.get(entity.type) ?? [];
    list.push(entity);
    byType.set(entity.type, list);
  }
  const out = new Map<string, OakGraphEdge[]>();
  const incoming = new Map<string, OakGraphEdge[]>();
  for (const edge of snapshot.edges) {
    const k = `${edge.from}|${edge.relation}`;
    const list = out.get(k) ?? [];
    list.push(edge);
    out.set(k, list);
    const ik = `${edge.to}|${edge.relation}`;
    const inList = incoming.get(ik) ?? [];
    inList.push(edge);
    incoming.set(ik, inList);
  }
  return { byKey, byType, out, incoming };
}

export function entityKey(type: string, id: string | number): string {
  return `${type}:${String(id)}`;
}

function outboundTargets(snapshot: OakGraphSnapshot, key: string, relation: string): string[] {
  return snapshot.edges.filter((e) => e.from === key && e.relation === relation).map((e) => e.to);
}

/**
 * The graph gate answers three questions for any entity: does it exist, is
 * every required field present, and does a claimed relation connect to a real
 * entity of the declared range?
 */
export function gateGraph(
  snapshot: OakGraphSnapshot,
  schema: OakSchema,
  { requireRelation = null }: { requireRelation?: string | null } = {},
): OakGateVerdict {
  const index = graphIndex(snapshot);
  const diagnostics: OakDiagnostic[] = [];
  const schemaProps = new Map((schema.properties ?? []).map((p) => [p.id, p]));
  for (const entity of snapshot.entities) {
    const props = propertiesOfClass(schema, entity.type);
    for (const prop of props) {
      const present = prop.kind === 'object'
        ? entity.links[prop.id] !== undefined && entity.links[prop.id] !== null
        : entity.properties[prop.id] !== undefined && entity.properties[prop.id] !== null && entity.properties[prop.id] !== '';
      if (prop.required === true && !present) {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_MISSING_FIELD, entityKey: entity.key,
          instancePath: `$.${prop.id}`, property: prop.id, message: `required field ${prop.id} is missing`,
        });
      }
    }
    for (const [rel, target] of Object.entries(entity.links)) {
      const prop = schemaProps.get(rel);
      const targetEntity = index.byKey.get(target);
      if (!targetEntity) {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_DANGLING, entityKey: entity.key, instancePath: `$.${rel}`,
          relation: rel, target, message: `relation ${rel} points to missing entity ${target}`,
        });
      } else if (prop && targetEntity.type !== prop.range) {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_DANGLING, entityKey: entity.key, instancePath: `$.${rel}`,
          relation: rel, target, message: `relation ${rel} must point to ${String(prop.range)}`,
        });
      }
    }
    if (requireRelation) {
      const targets = outboundTargets(snapshot, entity.key, requireRelation);
      if (targets.length === 0) {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_DISCONNECTED, instancePath: '$.edges', entityKey: entity.key,
          relation: requireRelation, message: `${entity.key} is not connected by ${requireRelation}`,
        });
      }
    }
  }
  const codes = [...new Set(diagnostics.map((d) => d.code))].sort(codePointCompare);
  return { ok: diagnostics.length === 0, diagnostics, codes, checked: snapshot.entities.length };
}

/**
 * Gate a result row set. Rows carry `__key` (the entity key) and properties.
 * A row whose entity is gone, whose required field is absent, or whose claimed
 * relation points nowhere is returned as a diagnostic.
 */
export function gateRows(
  snapshot: OakGraphSnapshot,
  _schema: OakSchema,
  rows: readonly OakRow[],
  { required = [], relation = null }: { required?: readonly string[]; relation?: string | null } = {},
): OakGateVerdict {
  const index = graphIndex(snapshot);
  const diagnostics: OakDiagnostic[] = [];
  for (const [i, row] of rows.entries()) {
    const key = row.__key ?? row.key;
    const entity = typeof key === 'string' ? index.byKey.get(key) : undefined;
    if (!entity) {
      diagnostics.push({
        code: OAK_ERRORS.GRAPH_DANGLING, instancePath: `$[${i}]`, entityKey: key ?? null,
        message: 'row refers to an entity that is not in the snapshot',
      });
      continue;
    }
    const entityKey = key as string;
    for (const field of required) {
      const value = row[field] ?? entity.properties[field];
      if (value === undefined || value === null || value === '') {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_MISSING_FIELD, instancePath: `$[${i}].${field}`, entityKey,
          property: field, message: `required field ${field} is missing`,
        });
      }
    }
    for (const [rel, target] of Object.entries(entity.links)) {
      if (!index.byKey.has(target)) {
        diagnostics.push({
          code: OAK_ERRORS.GRAPH_DANGLING, instancePath: `$[${i}].${rel}`, entityKey,
          relation: rel, target, message: `relation ${rel} points to missing entity ${target}`,
        });
      }
    }
    if (relation && outboundTargets(snapshot, entity.key, relation).length === 0) {
      diagnostics.push({
        code: OAK_ERRORS.GRAPH_DISCONNECTED, instancePath: `$[${i}].${relation}`, entityKey,
        relation, message: `entity is not connected by ${relation}`,
      });
    }
  }
  const codes = [...new Set(diagnostics.map((d) => d.code))].sort(codePointCompare);
  return { ok: diagnostics.length === 0, diagnostics, codes, checked: rows.length };
}

/** Filter a row set to the rows the gate accepts, with the rejected rows. */
export function filterRowsByGate(
  snapshot: OakGraphSnapshot,
  schema: OakSchema,
  rows: readonly OakRow[],
  options: { required?: readonly string[]; relation?: string | null } = {},
): { accepted: OakRow[]; rejected: Array<{ row: OakRow; diagnostics: OakDiagnostic[] }>; index: OakGraphIndex } {
  const accepted: OakRow[] = [];
  const rejected: Array<{ row: OakRow; diagnostics: OakDiagnostic[] }> = [];
  for (const [at, row] of rows.entries()) {
    const verdict = gateRows(snapshot, schema, [row], options);
    if (verdict.ok) accepted.push(row);
    else {
      // The gate numbers diagnostics from the start of the slice it saw; a
      // per-row pass restores the row's position in the caller's row set so a
      // caller that flattens the rejected diagnostics sees the same paths as a
      // single batch gate.
      const diagnostics = verdict.diagnostics.map((d) => ({
        ...d,
        instancePath: d.instancePath.replace(/^\$\[0\]/, `$[${at}]`),
      }));
      rejected.push({ row, diagnostics });
    }
  }
  return { accepted, rejected, index: graphIndex(snapshot) };
}

/** The compile-time gate: a snapshot with dangling edges or missing fields cannot be frozen. */
export function assertGraphGate(snapshot: OakGraphSnapshot, schema: OakSchema): OakGateVerdict {
  const verdict = gateGraph(snapshot, schema);
  if (!verdict.ok) {
    const first = verdict.diagnostics[0]!;
    throw new OakError(first.code, first.message, { diagnostics: verdict.diagnostics, instancePath: first.instancePath });
  }
  return verdict;
}
