// The nine public operators. Every data access a frozen kernel can perform is
// one of these nine, composed ahead of time into a typed function and trialled
// on two graphs before it is allowed into the catalog. They are pure: they read
// a snapshot, return sorted values, and never write, never call a model and
// never look at a wall clock.
//
// The set is closed on purpose. An operator outside this table cannot be
// registered, and a function whose body names it is refused with
// E_OAK_UNKNOWN_OPERATOR at compile time rather than failing at run time.

import { OAK_ERRORS, OakError } from './errors.js';
import { codePointCompare } from './canonical.js';
import { graphIndex } from './graph.js';
import type { OakGraphIndex, OakGraphSnapshot } from './graph.js';
import { classIndex, isNumericProperty } from './schema.js';
import type { OakClassDef, OakPropertyDef, OakSchema } from './schema.js';

export const OAK_OPERATORS = Object.freeze([
  'extract_runtime_slots',
  'lookup_entities',
  'traverse_relations',
  'project_properties',
  'filter_property_categorical',
  'filter_relation_connected',
  'filter_numeric',
  'filter_set_overlap',
  'aggregate_values',
] as const);

export type OakOperatorName = (typeof OAK_OPERATORS)[number];

export interface OakOperatorContext {
  readonly snapshot: OakGraphSnapshot;
  readonly schema: OakSchema;
  readonly index: OakGraphIndex;
  readonly classByName: Map<string, OakClassDef>;
  readonly propertyByName: Map<string, OakPropertyDef>;
}

export interface OakOperatorResult {
  operator: string;
  kind: string;
  value: unknown;
}

type Args = Record<string, unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const keysOf = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
    else if (isRecord(item)) {
      const key = item.__key ?? item.key;
      if (typeof key === 'string') out.push(key);
    }
  }
  return out;
};

const uniqSorted = (keys: readonly string[]): string[] => [...new Set(keys)].sort(codePointCompare);

const requireSchemaProperty = (ctx: OakOperatorContext, name: unknown, instancePath: string): OakPropertyDef => {
  if (typeof name !== 'string') {
    throw new OakError(OAK_ERRORS.UNKNOWN_PROPERTY, 'property name must be a string', { instancePath });
  }
  const prop = ctx.propertyByName.get(name);
  if (!prop) {
    throw new OakError(OAK_ERRORS.UNKNOWN_PROPERTY, `unknown property ${name}`, { instancePath, property: name });
  }
  return prop;
};

const requireClass = (ctx: OakOperatorContext, id: unknown, instancePath: string): string => {
  if (typeof id !== 'string' || !ctx.classByName.has(id)) {
    throw new OakError(OAK_ERRORS.UNKNOWN_CLASS, `unknown class ${String(id)}`, { instancePath, classId: id });
  }
  return id;
};

const badArgs = (operator: string, why: string, details: Record<string, unknown> = {}): OakError => new OakError(
  OAK_ERRORS.QUERY_INVALID,
  `${operator}: ${why}`,
  { operator, ...details },
);

const contextOf = (snapshot: OakGraphSnapshot, schema: OakSchema, index: OakGraphIndex): OakOperatorContext => {
  const { classes, properties } = classIndex(schema);
  return { snapshot, schema, index, classByName: classes, propertyByName: properties };
};

const numeric = (raw: unknown): number | null => {
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return null;
};

const RELATIONAL: Readonly<Record<string, (a: number, b: number) => boolean>> = Object.freeze({
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
  eq: (a, b) => a === b,
});

interface OperatorOutput {
  kind: string;
  value: unknown;
}

const OPERATOR_IMPL: Record<OakOperatorName, (ctx: OakOperatorContext, args: Args) => OperatorOutput> = {
  // 1. Extract typed runtime slots from a natural-language task string.
  extract_runtime_slots(_ctx, args) {
    const text = args.text;
    if (typeof text !== 'string') throw badArgs('extract_runtime_slots', 'text must be a string');
    const specs = args.slots;
    if (!Array.isArray(specs) || specs.length === 0) throw badArgs('extract_runtime_slots', 'slots must be a non-empty array');
    const slots: Record<string, unknown> = {};
    const missing: string[] = [];
    for (const rawSpec of specs) {
      if (!isRecord(rawSpec) || typeof rawSpec.name !== 'string') {
        throw badArgs('extract_runtime_slots', 'every slot needs a name');
      }
      const pattern = typeof rawSpec.pattern === 'string'
        ? rawSpec.pattern
        : rawSpec.type === 'number'
          ? '-?\\d+(?:\\.\\d+)?'
          : rawSpec.type === 'boolean'
            ? '(?:true|false)'
            : '[A-Za-z0-9_.-]+';
      const match = new RegExp(pattern, 'u').exec(text);
      if (!match) {
        if (rawSpec.required === true) missing.push(rawSpec.name);
        continue;
      }
      const raw = match[1] ?? match[0];
      if (rawSpec.type === 'number') {
        const n = Number(raw);
        if (!Number.isFinite(n)) throw badArgs('extract_runtime_slots', `slot ${rawSpec.name} did not parse as a number`, { slot: rawSpec.name });
        slots[rawSpec.name] = n;
      } else if (rawSpec.type === 'boolean') {
        slots[rawSpec.name] = raw === 'true';
      } else {
        slots[rawSpec.name] = raw;
      }
    }
    if (missing.length > 0) {
      throw new OakError(OAK_ERRORS.QUERY_INVALID, `required slots missing: ${missing.join(', ')}`, { slots: missing, instancePath: '$.params' });
    }
    return { kind: 'slots', value: slots };
  },

  // 2. Look up entities of one class by key or by property equality.
  lookup_entities(ctx, args) {
    const type = requireClass(ctx, args.type, '$.args.type');
    const all = ctx.index.byType.get(type) ?? [];
    if (args.keys !== undefined) {
      const wanted = new Set(keysOf(args.keys));
      return { kind: 'keys', value: uniqSorted(all.map((e) => e.key).filter((k) => wanted.has(k))) };
    }
    if (args.property === undefined) return { kind: 'keys', value: uniqSorted(all.map((e) => e.key)) };
    const prop = requireSchemaProperty(ctx, args.property, '$.args.property');
    if (prop.domain !== type && !all.every((e) => e.properties[prop.id] !== undefined)) return { kind: 'keys', value: [] };
    if (args.value === undefined) throw badArgs('lookup_entities', 'value is required when property is given');
    const hit = all.filter((e) => e.properties[prop.id] === args.value || e.links[prop.id] === args.value);
    return { kind: 'keys', value: uniqSorted(hit.map((e) => e.key)) };
  },

  // 3. Traverse a declared relation, in either direction, bounded depth.
  traverse_relations(ctx, args) {
    const from = keysOf(args.from);
    if (from.length === 0) throw badArgs('traverse_relations', 'from must be a non-empty key list');
    requireSchemaProperty(ctx, args.relation, '$.args.relation');
    const relation = args.relation as string;
    const direction = args.direction ?? 'out';
    if (direction !== 'out' && direction !== 'in') throw badArgs('traverse_relations', 'direction must be out or in');
    const depth = args.depth ?? 1;
    if (!Number.isInteger(depth) || (depth as number) < 1 || (depth as number) > 3) {
      throw badArgs('traverse_relations', 'depth must be an integer in 1..3');
    }
    let frontier = uniqSorted(from);
    const seen = new Set(frontier);
    const reached = new Set<string>();
    for (let step = 0; step < (depth as number); step += 1) {
      const next: string[] = [];
      for (const key of frontier) {
        const bucket = ctx.index[direction === 'out' ? 'out' : 'incoming'].get(`${key}|${relation}`) ?? [];
        for (const edge of bucket) {
          const other = direction === 'out' ? edge.to : edge.from;
          reached.add(other);
          if (!seen.has(other)) {
            seen.add(other);
            next.push(other);
          }
        }
      }
      frontier = uniqSorted(next);
      if (frontier.length === 0) break;
    }
    return { kind: 'keys', value: uniqSorted([...reached]) };
  },

  // 4. Project selected properties of a key set into rows.
  project_properties(ctx, args) {
    const from = keysOf(args.from);
    const properties = args.properties;
    if (!Array.isArray(properties) || properties.length === 0) {
      throw badArgs('project_properties', 'properties must be a non-empty array');
    }
    for (const [id, name] of properties.entries()) requireSchemaProperty(ctx, name, `$.args.properties[${id}]`);
    const rows: Array<Record<string, unknown>> = [];
    for (const key of uniqSorted(from)) {
      const entity = ctx.index.byKey.get(key);
      if (!entity) continue;
      const row: Record<string, unknown> = { __key: key, id: entity.id, type: entity.type };
      for (const name of properties as string[]) {
        const value = entity.properties[name] !== undefined ? entity.properties[name] : entity.links[name];
        if (value !== undefined) row[name] = value;
      }
      rows.push(row);
    }
    return { kind: 'rows', value: rows };
  },

  // 5. Categorical equality / membership filter.
  filter_property_categorical(ctx, args) {
    const from = keysOf(args.from);
    const property = args.property;
    requireSchemaProperty(ctx, property, '$.args.property');
    const name = property as string;
    const hasEquals = args.equals !== undefined;
    const hasIn = Array.isArray(args.in);
    const hasNotIn = Array.isArray(args.notIn);
    if (!hasEquals && !hasIn && !hasNotIn) {
      throw badArgs('filter_property_categorical', 'one of equals, in, notIn is required');
    }
    const inSet = hasIn ? new Set(args.in as unknown[]) : null;
    const notIn = hasNotIn ? new Set(args.notIn as unknown[]) : null;
    const hit = (value: unknown): boolean => {
      if (hasEquals && value !== args.equals) return false;
      if (inSet && !inSet.has(value)) return false;
      if (notIn && notIn.has(value)) return false;
      return true;
    };
    const value = uniqSorted(from.filter((key) => {
      const entity = ctx.index.byKey.get(key);
      if (!entity) return false;
      const propValue = entity.properties[name] !== undefined ? entity.properties[name] : entity.links[name];
      return hit(propValue);
    }));
    return { kind: 'keys', value };
  },

  // 6. Keep entities in `from` connected by `relation` to a key in `to`.
  filter_relation_connected(ctx, args) {
    const from = keysOf(args.from);
    const relation = args.relation;
    requireSchemaProperty(ctx, relation, '$.args.relation');
    const rel = relation as string;
    const to = new Set(keysOf(args.to));
    const hit = from.filter((key) => {
      const edges = ctx.index.out.get(`${key}|${rel}`) ?? [];
      if (to.size === 0) return edges.length > 0;
      return edges.some((edge) => to.has(edge.to));
    });
    return { kind: 'keys', value: uniqSorted(hit) };
  },

  // 7. Numeric comparison on a datatype property.
  filter_numeric(ctx, args) {
    const from = keysOf(args.from);
    const property = args.property;
    const prop = requireSchemaProperty(ctx, property, '$.args.property');
    if (!isNumericProperty(prop)) throw badArgs('filter_numeric', `${String(property)} is not numeric`);
    const op = (args.op ?? 'gte') as string;
    const compare = RELATIONAL[op];
    if (!compare) throw badArgs('filter_numeric', `unknown comparison ${op}`);
    const bound = numeric(args.value);
    if (bound === null) throw badArgs('filter_numeric', 'value must be a finite number');
    const name = property as string;
    const hit = from.filter((key) => {
      const entity = ctx.index.byKey.get(key);
      if (!entity) return false;
      const value = numeric(entity.properties[name]);
      return value !== null && compare(value, bound);
    });
    return { kind: 'keys', value: uniqSorted(hit) };
  },

  // 8. Overlap between a set-valued property and a literal set.
  filter_set_overlap(ctx, args) {
    const from = keysOf(args.from);
    const property = args.property;
    requireSchemaProperty(ctx, property, '$.args.property');
    if (!Array.isArray(args.values)) throw badArgs('filter_set_overlap', 'values must be an array');
    const mode = args.mode ?? 'any';
    if (mode !== 'any' && mode !== 'all' && mode !== 'none') {
      throw badArgs('filter_set_overlap', `unknown mode ${String(mode)}`);
    }
    const name = property as string;
    const wanted = new Set(args.values as unknown[]);
    const hit = from.filter((key) => {
      const entity = ctx.index.byKey.get(key);
      if (!entity) return false;
      const raw = entity.properties[name];
      const have = new Set(Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]);
      let overlap = 0;
      for (const v of wanted) if (have.has(v)) overlap += 1;
      if (mode === 'any') return overlap > 0;
      if (mode === 'all') return overlap === wanted.size && wanted.size > 0;
      return overlap === 0;
    });
    return { kind: 'keys', value: uniqSorted(hit) };
  },

  // 9. Aggregate a value set: count, sum, min, max, mean, or a deterministic top-k.
  aggregate_values(ctx, args) {
    const from = keysOf(args.from);
    const fn = (args.fn ?? 'count') as string;
    if (!['count', 'sum', 'min', 'max', 'mean', 'topK'].includes(fn)) {
      throw badArgs('aggregate_values', `unknown aggregate ${fn}`);
    }
    if (fn === 'count') return { kind: 'value', value: { fn, value: from.length } };
    const property = args.property;
    const prop = requireSchemaProperty(ctx, property, '$.args.property');
    if (!isNumericProperty(prop)) throw badArgs('aggregate_values', `${String(property)} is not numeric`);
    const name = property as string;
    const entries: Array<{ key: string; value: number }> = [];
    for (const key of uniqSorted(from)) {
      const entity = ctx.index.byKey.get(key);
      if (!entity) continue;
      const value = numeric(entity.properties[name]);
      if (value !== null) entries.push({ key, value });
    }
    if (fn === 'topK') {
      const k = args.k ?? 1;
      if (!Number.isInteger(k) || (k as number) < 1) throw badArgs('aggregate_values', 'k must be a positive integer');
      const desc = (args.order ?? 'desc') === 'desc';
      const sorted = [...entries]
        .sort((a, b) => (desc ? b.value - a.value : a.value - b.value) || codePointCompare(a.key, b.key))
        .slice(0, k as number);
      return { kind: 'rows', value: sorted.map((e) => ({ __key: e.key, [name]: e.value })) };
    }
    const values = entries.map((e) => e.value);
    if (fn === 'sum') return { kind: 'value', value: { fn, value: values.reduce((a, b) => a + b, 0), n: values.length } };
    if (fn === 'mean') {
      return { kind: 'value', value: { fn, value: values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null, n: values.length } };
    }
    if (fn === 'min') {
      return { kind: 'value', value: { fn, value: values.length > 0 ? Math.min(...values) : null, n: values.length } };
    }
    return { kind: 'value', value: { fn, value: values.length > 0 ? Math.max(...values) : null, n: values.length } };
  },
};

/** Run one operator. The table is the whitelist; a name outside it is a named refusal. */
export function runOperator(name: string, opContext: OakOperatorContext, args: Args): OakOperatorResult {
  const operator = assertKnownOperator(name);
  const impl = (OPERATOR_IMPL as Record<string, ((ctx: OakOperatorContext, a: Args) => OperatorOutput) | undefined>)[operator];
  if (!impl) throw new OakError(OAK_ERRORS.UNKNOWN_OPERATOR, `unknown operator ${operator}`, { operator });
  const result = impl(opContext, args);
  return { operator, kind: result.kind, value: result.value };
}

export function operatorContext(
  snapshot: OakGraphSnapshot,
  schema: OakSchema,
  index: OakGraphIndex = graphIndex(snapshot),
): OakOperatorContext {
  return contextOf(snapshot, schema, index);
}

export function assertKnownOperator(
  name: string,
  details: Readonly<Record<string, unknown>> = {},
): OakOperatorName {
  if (!(OAK_OPERATORS as readonly string[]).includes(name)) {
    throw new OakError(OAK_ERRORS.UNKNOWN_OPERATOR, `unknown operator ${name}`, { operator: name, ...details });
  }
  return name as OakOperatorName;
}
