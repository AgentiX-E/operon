// Own-property helpers for dictionaries addressed by external keys.
//
// A key such as `__proto__` is data, not an accessor: writes define an own
// enumerable property and reads never follow the prototype chain.

export function setOwn<T extends object>(target: T, key: PropertyKey, value: unknown): T {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  return target;
}

export function getOwn(target: object, key: PropertyKey): unknown {
  return Object.hasOwn(target, key) ? (target as Record<PropertyKey, unknown>)[key] : undefined;
}
