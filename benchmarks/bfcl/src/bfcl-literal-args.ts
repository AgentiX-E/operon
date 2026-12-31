// Harness-side literal-string argument mode for the Java and JavaScript BFCL
// categories.
//
// The official parity evaluator for `simple_java` and `simple_javascript`
// requires every argument value to arrive as a *string* holding a source
// literal (for example `"true"`, `"42"`, `"new int[]{1, 2}"`,
// `"[1, 2]"`); a native JSON boolean, number, array or object is rejected as
// `type_error:java` / `type_error:js` before any value comparison happens. The
// dataset's tool descriptors annotate those parameters with their Java or
// JavaScript type names (`boolean`, `HashMap`, `ArrayList`, ...), so a
// tool-calling model naturally emits native JSON values and loses the item on
// a serialisation convention rather than on reasoning.
//
// `literalArgs: 'string'` rewrites the schema the model sees — every parameter
// becomes a JSON string and each parameter description states the literal
// shape its converter accepts — without touching the dataset, the evaluator or
// the ground truth. The per-type wording matters: `String` and `any` values are
// compared verbatim (quotes are not stripped), so they must stay plain text,
// while numbers, booleans and collections must carry their source literal
// (`true`, `42L`, `3.5f`, `new int[]{1, 2}`, `[1, 2]`). It is a harness
// ablation switch: it never changes what the checker demands, it only restates
// the demand in the tool contract. Default is `off`.

/** Closed set of literal-argument modes (`off` keeps the dataset schema). */
export const BFCL_LITERAL_ARGS_MODES = Object.freeze(['off', 'string'] as const);

/** One literal-argument mode. */
export type BfclLiteralArgsMode = (typeof BFCL_LITERAL_ARGS_MODES)[number];

/** Categories whose evaluator requires string-valued source literals. */
export const BFCL_LITERAL_ARG_LANGUAGES: Readonly<Record<string, 'java' | 'javascript'>> = Object.freeze({
  simple_java: 'java',
  simple_javascript: 'javascript',
});

/** One sentence per function restating the string-value contract. */
export const BFCL_LITERAL_ARG_HINTS: Readonly<Record<'java' | 'javascript', string>> = Object.freeze({
  java: ' Pass every argument value as a JSON string: text as plain text without surrounding quotes, '
    + 'and numbers, booleans and collections as their Java source literal '
    + '(for example "true", "42", "42L", "3.5f", "new int[]{1, 2}").',
  javascript: ' Pass every argument value as a JSON string: text as plain text without surrounding quotes, '
    + 'and numbers, booleans and collections as their JavaScript source literal '
    + '(for example "true", "42", "[1, 2]", "{\\"a\\": 1}").',
});

const JAVA_PARAM_HINTS: Readonly<Record<string, string>> = Object.freeze({
  boolean: 'boolean string: "true" or "false"',
  byte: 'integer string, e.g. "42"',
  short: 'integer string, e.g. "42"',
  integer: 'integer string, e.g. "42"',
  long: 'long literal string with a trailing L, e.g. "42L"',
  float: 'float literal string with a trailing f, e.g. "3.5f"',
  double: 'decimal literal string, e.g. "3.5"',
  char: 'single character string, e.g. "a"',
  String: 'plain text, without surrounding quotes',
  any: 'plain text, without surrounding quotes',
  Any: 'plain text, without surrounding quotes',
  Array: 'Java array literal string, e.g. "new int[]{1, 2}"',
  ArrayList: 'Java list literal string, e.g. "new ArrayList<>(Arrays.asList(1, 2))"',
  HashMap: 'Java map literal string, e.g. "new HashMap<String, String>() {{ put(\\"key\\", \\"value\\"); }}"',
  Hashtable: 'Java map literal string, e.g. "new HashMap<String, String>() {{ put(\\"key\\", \\"value\\"); }}"',
  Queue: 'Java list literal string, e.g. "new ArrayList<>(Arrays.asList(1, 2))"',
  Stack: 'Java list literal string, e.g. "new ArrayList<>(Arrays.asList(1, 2))"',
});

const JAVASCRIPT_PARAM_HINTS: Readonly<Record<string, string>> = Object.freeze({
  Boolean: 'boolean string: "true" or "false"',
  integer: 'integer string, e.g. "42"',
  Bigint: 'bigint literal string with a trailing n, e.g. "42n"',
  float: 'decimal literal string, e.g. "3.5"',
  String: 'plain text, without surrounding quotes',
  any: 'plain text, without surrounding quotes',
  array: 'JavaScript array literal string, e.g. "[1, 2]"',
  dict: 'JavaScript object literal string, e.g. "{\\"a\\": 1}"',
});

const hasOwn = (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);

/**
 * Literal hint for one declared parameter type, or `null` when the type name is
 * outside the converter table (the property is then only retyped to string).
 */
export function bfclLiteralArgParamHint(typeName: unknown, language: 'java' | 'javascript'): string | null {
  if (typeof typeName !== 'string') return null;
  const table = language === 'java' ? JAVA_PARAM_HINTS : JAVASCRIPT_PARAM_HINTS;
  return hasOwn(table, typeName) ? table[typeName]! : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clone(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clone);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = clone(entry);
    return out;
  }
  return value;
}

/** Retype one declared parameter to string and append its literal hint. */
function annotateProperty(property: unknown, language: 'java' | 'javascript'): unknown {
  if (!isRecord(property)) return clone(property);
  const out: Record<string, unknown> = {};
  const hint = bfclLiteralArgParamHint(property.type, language);
  for (const [key, value] of Object.entries(property)) {
    if (key === 'type') out[key] = 'string';
    else if (key === 'items') out[key] = annotateProperty(value, language);
    else if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, nestedProperty] of Object.entries(value)) {
        properties[name] = annotateProperty(nestedProperty, language);
      }
      out[key] = Object.freeze(properties);
    }
    else if (key === 'description' && typeof value === 'string' && hint !== null) {
      out[key] = value.trim() === '' ? hint : `${value.trim()} (${hint})`;
    } else out[key] = clone(value);
  }
  if (hint !== null && !hasOwn(out, 'description')) out.description = hint;
  return out;
}

/**
 * Return the tools a BFCL single-turn request should present under a literal
 * argument mode. `off` (or a category that is not Java/JavaScript) returns the
 * input untouched; `string` returns a frozen deep copy whose parameters are
 * declared as strings and described with their literal shape. Non-object
 * entries and descriptors without parameters pass through as-is so a malformed
 * dataset row is still scored (and fails) by the evaluator.
 */
export function applyBfclLiteralArgs(
  functions: unknown,
  category: unknown,
  mode: BfclLiteralArgsMode,
): unknown {
  if (mode !== 'string') return functions;
  if (!Array.isArray(functions)) return functions;
  if (typeof category !== 'string' || !hasOwn(BFCL_LITERAL_ARG_LANGUAGES, category)) return functions;
  const language = BFCL_LITERAL_ARG_LANGUAGES[category]!;
  const hint = BFCL_LITERAL_ARG_HINTS[language];
  const rewritten = functions.map((entry: unknown): unknown => {
    if (!isRecord(entry)) return clone(entry);
    const next: Record<string, unknown> = clone(entry) as Record<string, unknown>;
    if (typeof next.description === 'string') next.description = `${next.description}${hint}`;
    if (isRecord(next.parameters)) {
      const parameters = next.parameters;
      const schema: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(parameters)) {
        if (key === 'properties') {
          const properties: Record<string, unknown> = {};
          for (const [name, property] of Object.entries(value as Record<string, unknown>)) {
            properties[name] = annotateProperty(property, language);
          }
          schema[key] = Object.freeze(properties);
        } else schema[key] = clone(value);
      }
      next.parameters = Object.freeze(schema);
    }
    return Object.freeze(next);
  });
  return Object.freeze(rewritten);
}
