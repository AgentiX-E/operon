// Small narrowing guards shared by the browser modules.
//
// The client validates every payload at the edge, so the guards keep the
// unknown-to-known transitions in one place and never reach for `any`.

export type Dict = Record<string, unknown>;

export const isPlainObject = (value: unknown): value is Dict => value !== null
  && typeof value === 'object' && !Array.isArray(value);

export const isArray = (value: unknown): value is readonly unknown[] => Array.isArray(value);

export const isUnknownArray = (value: unknown): value is unknown[] => Array.isArray(value);

export const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

export const isInteger = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value);

/** A JSON round-trip clone; callers pass JSON-shaped data only. */
export function clone<T>(value: T): T {
  const parsed: unknown = JSON.parse(JSON.stringify(value));
  return parsed as T;
}
