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

import { resultString } from './py-runtime.js';

const BLOCKED_NAMES = new Set(['kill', 'exit', 'quit', 'remove', 'unlink', 'popen', 'Popen', 'run']);
const hasOwn = (object: object, key: PropertyKey): boolean => (
  Object.prototype.hasOwnProperty.call(object, key)
);
const MISSING = Symbol('missing');

type SignatureTuple = readonly [
  params: readonly string[],
  defaults?: Readonly<Record<string, unknown>>,
];

interface MethodSignature {
  readonly params: readonly string[];
  readonly defaults: Readonly<Record<string, unknown>>;
}

function quotedArgumentList(names: readonly string[]): string {
  if (names.length === 1) return `'${names[0]!}'`;
  if (names.length === 2) return `'${names[0]!}' and '${names[1]!}'`;
  return `${names.slice(0, -1).map((name) => `'${name}'`).join(', ')}, and '${names[names.length - 1]!}'`;
}

/**
 * CPython-compatible argument binding for bound methods: the messages mirror
 * Python 3.11 `TypeError` text because execution errors are part of the
 * compared response strings.
 */
function bindArguments(
  methodName: string,
  signature: MethodSignature,
  positional: readonly unknown[],
  keywords: Readonly<Record<string, unknown>>,
): unknown[] {
  const params = signature.params;
  const defaults = signature.defaults;
  const args: unknown[] = new Array<unknown>(params.length).fill(MISSING);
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
  const missing: string[] = [];
  for (let at = 0; at < params.length; at += 1) {
    if (args[at] !== MISSING) continue;
    const param = params[at]!;
    if (!hasOwn(defaults, param)) missing.push(param);
    else args[at] = defaults[param];
  }
  if (missing.length > 0) {
    const noun = missing.length === 1 ? 'argument' : 'arguments';
    throw new Error(
      `${methodName}() missing ${missing.length} required positional ${noun}: ${quotedArgumentList(missing)}`,
    );
  }
  return args;
}

/**
 * Host-provided services for API classes that need an external capability.
 * `MemoryAPI_vector` embeds text through `embed` (OpenAI-compatible client or
 * the deterministic hashed fallback); classes that need nothing ignore it.
 */
export interface BfclWorldServices {
  embed?: (texts: readonly string[]) => Promise<ReadonlyArray<readonly number[]>>;
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return typeof value === 'object' && value !== null
    && typeof (value as { then?: unknown }).then === 'function';
}

export class BfclApiClass {
  [key: string]: unknown;

  static signatures: Readonly<Record<string, MethodSignature>> = Object.freeze({});

  /** Optional hook for services; asynchronous classes override it. */
  _configureServices(_services: BfclWorldServices): void {}

  invoke(
    name: string,
    positional: readonly unknown[] = [],
    keywords: Readonly<Record<string, unknown>> = {},
  ): string | Promise<string> {
    if (BLOCKED_NAMES.has(name)) {
      return `Error during execution: Function call ${name} is not allowed.`;
    }
    const ctor = this.constructor as typeof BfclApiClass;
    const signatures = ctor.signatures;
    const ctorName = ctor.name;
    if (!hasOwn(signatures, name)) {
      return `Error during execution: name '${name}' is not defined`;
    }
    try {
      const qualified = `${ctorName}.${name}`;
      const args = bindArguments(qualified, signatures[name]!, positional, keywords);
      const method = this[name] as (...invokeArgs: unknown[]) => unknown;
      const outcome = Reflect.apply(method, this, args) as unknown;
      if (isPromiseLike(outcome)) return outcome.then(resultString);
      return resultString(outcome);
    } catch (error) {
      return `Error during execution: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /**
   * Public state snapshot compared by the multi-turn state checker.
   * Plain data plus `PyFloat` numbers; `_`-prefixed attributes are excluded
   * the same way upstream `_compare_instances` skips them.
   */
  stateView(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(this)) {
      if (key.startsWith('_')) continue;
      out[key] = this[key];
    }
    return out;
  }
}

/** Build a static signature table from `{ name: [params, defaults?] }`. */
export function signatures(
  entries: Readonly<Record<string, SignatureTuple>>,
): Readonly<Record<string, MethodSignature>> {
  const out: Record<string, MethodSignature> = {};
  for (const name of Object.keys(entries)) {
    const [params, defaults] = entries[name]!;
    out[name] = { params, defaults: defaults ?? {} };
  }
  return Object.freeze(out);
}
