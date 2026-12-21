// Own-property helpers for dictionaries addressed by external keys.
//
// A key such as `__proto__` is data, not an accessor: writes define an own
// enumerable property and reads never follow the prototype chain.

export function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  return target;
}

export function getOwn(target, key) {
  return Object.hasOwn(target, key) ? target[key] : undefined;
}
