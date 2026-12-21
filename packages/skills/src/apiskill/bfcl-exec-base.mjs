// Shared base for the BFCL v4 multi-turn API reference executors.
//
// Each executor mirrors one upstream Python API class
// (`func_source_code/*.py` at pinned commit 6ea5797). `invoke` follows the
// upstream `execute_multi_turn_func_call` contract: a call resolves against the
// public methods of the involved classes, is executed against persistent
// instance state through the same parameter binding Python uses (positional
// and keyword arguments plus defaults), and every outcome becomes a string:
// returned strings verbatim, dictionaries through `json.dumps`, and every
// other value through `str()`. Exception messages are wrapped as
// `Error during execution: <message>` exactly like upstream.

import { resultString } from './py-runtime.mjs';

const BLOCKED_NAMES = new Set(['kill', 'exit', 'quit', 'remove', 'unlink', 'popen', 'Popen', 'run']);
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const MISSING = Symbol('missing');

function quotedArgumentList(names) {
  if (names.length === 1) return `'${names[0]}'`;
  if (names.length === 2) return `'${names[0]}' and '${names[1]}'`;
  return `${names.slice(0, -1).map((name) => `'${name}'`).join(', ')}, and '${names[names.length - 1]}'`;
}

/**
 * CPython-compatible argument binding for bound methods: the messages mirror
 * Python 3.11 `TypeError` text because execution errors are part of the
 * compared response strings.
 */
function bindArguments(methodName, signature, positional, keywords) {
  const params = signature.params;
  const defaults = signature.defaults;
  const args = new Array(params.length).fill(MISSING);
  if (positional.length > params.length) {
    const declared = params.length + 1;
    const supplied = positional.length + 1;
    if (Object.keys(defaults).length === 0) {
      const noun = declared === 1 ? 'argument' : 'arguments';
      throw new Error(`${methodName}() takes ${declared} positional ${noun} but ${supplied} were given`);
    }
    const required = params.filter((name) => !hasOwn(defaults, name)).length + 1;
    throw new Error(
      `${methodName}() takes from ${required} to ${declared} positional arguments but ${supplied} were given`,
    );
  }
  positional.forEach((value, index) => {
    args[index] = value;
  });
  for (const [key, value] of Object.entries(keywords)) {
    const index = params.indexOf(key);
    if (index === -1) throw new Error(`${methodName}() got an unexpected keyword argument '${key}'`);
    if (args[index] !== MISSING) throw new Error(`${methodName}() got multiple values for argument '${key}'`);
    args[index] = value;
  }
  const missing = [];
  for (let at = 0; at < params.length; at += 1) {
    if (args[at] !== MISSING) continue;
    if (!hasOwn(defaults, params[at])) missing.push(params[at]);
    else args[at] = defaults[params[at]];
  }
  if (missing.length > 0) {
    const noun = missing.length === 1 ? 'argument' : 'arguments';
    throw new Error(
      `${methodName}() missing ${missing.length} required positional ${noun}: ${quotedArgumentList(missing)}`,
    );
  }
  return args;
}

export class BfclApiClass {
  static signatures = Object.freeze({});

  invoke(name, positional = [], keywords = {}) {
    if (BLOCKED_NAMES.has(name)) {
      return `Error during execution: Function call ${name} is not allowed.`;
    }
    const signatures = this.constructor.signatures;
    if (!hasOwn(signatures, name)) {
      return `Error during execution: name '${name}' is not defined`;
    }
    try {
      const qualified = `${this.constructor.name}.${name}`;
      const args = bindArguments(qualified, signatures[name], positional, keywords);
      return resultString(this[name](...args));
    } catch (error) {
      return `Error during execution: ${error.message}`;
    }
  }

  /**
   * Public state snapshot compared by the multi-turn state checker.
   * Plain data plus `PyFloat` numbers; `_`-prefixed attributes are excluded
   * the same way upstream `_compare_instances` skips them.
   */
  stateView() {
    const out = {};
    for (const key of Object.keys(this)) {
      if (key.startsWith('_')) continue;
      out[key] = this[key];
    }
    return out;
  }
}

/** Build a static signature table from `{ name: [params, defaults?] }`. */
export function signatures(entries) {
  const out = {};
  for (const [name, [params, defaults]] of Object.entries(entries)) {
    out[name] = { params, defaults: defaults ?? {} };
  }
  return Object.freeze(out);
}
