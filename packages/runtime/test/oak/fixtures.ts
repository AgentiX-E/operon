import {
  buildGraphSnapshot, compileKernel, createEvaluator,
} from '../../dist/oak/index.js';
import type {
  OakEvaluator, OakFunctionSpec, OakGraphSnapshot, OakKernel, OakQuery, OakSchema,
} from '../../dist/oak/index.js';

export const XSD = 'http://www.w3.org/2001/XMLSchema#';

export const STAY_SCHEMA: OakSchema = {
  id: 'urn:oak:stay-search',
  classes: [
    { id: 'Stay', label: 'Stay', disjointWith: ['Host'] },
    { id: 'Host', label: 'Host' },
    { id: 'City', label: 'City' },
  ],
  properties: [
    { id: 'id', kind: 'datatype', domain: 'Stay', range: `${XSD}string`, required: true, primaryKey: true },
    { id: 'name', kind: 'datatype', domain: 'Stay', range: `${XSD}string` },
    { id: 'city', kind: 'object', domain: 'Stay', range: 'City', required: true },
    { id: 'host', kind: 'object', domain: 'Stay', range: 'Host', required: true },
    { id: 'nightlyRate', kind: 'datatype', domain: 'Stay', range: `${XSD}decimal` },
    { id: 'rating', kind: 'datatype', domain: 'Stay', range: `${XSD}decimal` },
    { id: 'minNights', kind: 'datatype', domain: 'Stay', range: `${XSD}integer` },
    { id: 'amenities', kind: 'datatype', domain: 'Stay', range: `${XSD}string` },
    { id: 'hostId', kind: 'datatype', domain: 'Host', range: `${XSD}string`, required: true, primaryKey: true },
    { id: 'hostName', kind: 'datatype', domain: 'Host', range: `${XSD}string` },
    { id: 'superhost', kind: 'datatype', domain: 'Host', range: `${XSD}boolean` },
    { id: 'cityId', kind: 'datatype', domain: 'City', range: `${XSD}string`, required: true, primaryKey: true },
    { id: 'cityName', kind: 'datatype', domain: 'City', range: `${XSD}string` },
  ],
  restrictions: [],
};

export const STAY_RECORDS: ReadonlyArray<Record<string, unknown>> = [
  { __type: 'City', cityId: 'c1', cityName: 'Shanghai' },
  { __type: 'City', cityId: 'c2', cityName: 'Hangzhou' },
  { __type: 'Host', hostId: 'h1', hostName: 'Ada', superhost: true },
  { __type: 'Host', hostId: 'h2', hostName: 'Bob', superhost: false },
  { __type: 'Stay', id: 's1', name: 'Loft', city: 'c1', host: 'h1', nightlyRate: 120, rating: 4.8, minNights: 2, amenities: ['wifi', 'kitchen'] },
  { __type: 'Stay', id: 's2', name: 'Flat', city: 'c1', host: 'h2', nightlyRate: 80, rating: 4.5, minNights: 1, amenities: ['wifi'] },
  { __type: 'Stay', id: 's3', name: 'Villa', city: 'c2', host: 'h1', nightlyRate: 300, rating: 4.9, minNights: 3, amenities: ['pool'] },
];

export const EVALUATOR: OakEvaluator = createEvaluator();

export const stayQuery = (overrides: Partial<OakQuery> = {}): OakQuery => ({
  target: 'Stay',
  select: ['name', 'nightlyRate'],
  ...overrides,
});

export function staySnapshot(overrides: Partial<Parameters<typeof buildGraphSnapshot>[0]> = {}): OakGraphSnapshot {
  return buildGraphSnapshot({ schema: STAY_SCHEMA, records: STAY_RECORDS, ...overrides });
}

export function stayKernel(overrides: Partial<Parameters<typeof compileKernel>[0]> = {}): OakKernel {
  return compileKernel({
    schema: STAY_SCHEMA,
    graph: staySnapshot(),
    evaluator: EVALUATOR,
    ...overrides,
  });
}

export const SIMPLE_FUNCTION: OakFunctionSpec = {
  name: 'cheap_stays',
  accepts: 'Any',
  returns: 'RowSet',
  params: [],
  steps: [
    { op: 'lookup_entities', args: { type: 'Stay' } },
    { op: 'filter_numeric', args: { from: { ref: 'prev' }, property: 'nightlyRate', op: 'lte', value: 150 } },
    { op: 'project_properties', args: { from: { ref: 'prev' }, properties: ['name', 'nightlyRate'] } },
  ],
  digest: 'placeholder',
} as OakFunctionSpec;
