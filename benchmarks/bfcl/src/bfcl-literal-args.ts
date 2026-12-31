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
// becomes a JSON string and one sentence per function says which literal
// syntax to write — without touching the dataset, the evaluator or the ground
// truth. It is a harness ablation switch: it never changes what the checker
// demands, it only restates the demand in the tool contract. Default is `off`.

/** Closed set of literal-argument modes (`off` keeps the dataset schema). */
export const BFCL_LITERAL_ARGS_MODES = Object.freeze(['off', 'string'] as const);

/** One literal-argument mode. */
export type BfclLiteralArgsMode = (typeof BFCL_LITERAL_ARGS_MODES)[number];

/** Categories whose evaluator requires string-valued source literals. */
export const BFCL_LITERAL_ARG_LANGUAGES: Readonly<Record<string, 'java' | 'javascript'>> = Object.freeze({
  simple_java: 'java',
  simple_javascript: 'javascript',
});

/** One sentence per function naming the literal syntax the checker accepts. */
export const BFCL_LITERAL_ARG_HINTS: Readonly<Record<'java' | 'javascript', string>> = Object.freeze({
  java: ' Pass every argument value as a JSON string containing the Java literal for it, '
    + 'for example "true", "42", "3.5f", "123L", "\\"text\\"", "new int[]{1, 2}", '
    + '"new ArrayList<>(Arrays.asList(\\"a\\", \\"b\\"))", '
    + 'or "new HashMap<String, String>() {{ put(\\"key\\", \\"value\\"); }}".',
  javascript: ' Pass every argument value as a JSON string containing the JavaScript literal for it, '
    + 'for example "true", "42", "[1, 2]", "{\\"a\\": 1}", or "\\"text\\"".',
});

const hasOwn = (object: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(object, key);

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

/** Rewrite a JSON-schema node so every leaf value is declared as a string. */
function stringifySchema(node: unknown): unknown {
  if (!isRecord(node)) return clone(node);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type') out[key] = 'string';
    else if (key === 'items') out[key] = stringifySchema(value);
    else if (key === 'properties' && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, property] of Object.entries(value)) properties[name] = stringifySchema(property);
      out[key] = properties;
    } else if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map(stringifySchema);
    } else out[key] = clone(value);
  }
  return out;
}

/**
 * Return the tools a BFCL single-turn request should present under a literal
 * argument mode. `off` (or a category that is not Java/JavaScript) returns the
 * input untouched; `string` returns a frozen deep copy whose parameters are
 * declared as strings and whose function descriptions carry the literal hint.
 * Non-object entries and descriptors without parameters pass through as-is so
 * a malformed dataset row is still scored (and fails) by the evaluator.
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
            properties[name] = stringifySchema(property);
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
