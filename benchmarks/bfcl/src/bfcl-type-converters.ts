// BFCL v4 language type converters (Java and JavaScript).
//
// Faithful TypeScript ports of the upstream Python helpers at the pinned BFCL
// commit 6ea57973c7a6097fd7c5915698c54c17c5b1b6c8:
//
//   bfcl_eval/eval_checker/ast_eval/type_convertor/java_type_converter.py
//   bfcl_eval/eval_checker/ast_eval/type_convertor/js_type_converter.py
//   bfcl_eval/constants/type_mappings.py (JAVA_TYPE_CONVERSION / JS_TYPE_CONVERSION)
//
// OpenAI-style tool arguments arrive as JSON strings for the `simple_java` and
// `simple_javascript` categories, so the evaluator converts each string into
// the Python value the AST checker compares (the upstream `type_checker` only
// checks the converted value). Every helper mirrors the upstream regular
// expression and its default-to-string fallback byte for byte; a value that
// does not match its declared shape stays a string and fails the value check
// instead of throwing.

/** Python class names each Java type declaration converts into. */
export const JAVA_TYPE_CONVERSION: Readonly<Record<string, string>> = Object.freeze({
  byte: 'int',
  short: 'int',
  integer: 'int',
  float: 'float',
  double: 'float',
  long: 'int',
  boolean: 'bool',
  char: 'str',
  Array: 'list',
  ArrayList: 'list',
  Set: 'set',
  HashMap: 'dict',
  Hashtable: 'dict',
  Queue: 'list',
  Stack: 'list',
  String: 'str',
  any: 'str',
});

/** Python class names each JavaScript type declaration converts into. */
export const JS_TYPE_CONVERSION: Readonly<Record<string, string>> = Object.freeze({
  String: 'str',
  integer: 'int',
  float: 'float',
  Bigint: 'int',
  Boolean: 'bool',
  dict: 'dict',
  array: 'list',
  any: 'str',
});

/** Type declarations whose parameter also carries an `items.type`. */
export const BFCL_NESTED_CONVERSION_TYPES: readonly string[] = Object.freeze(['Array', 'ArrayList', 'array']);

const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Python `int(s)`/`float(s)` over the shapes tool arguments use; null on failure. */
function pyInt(value: string): number | null {
  return INT_RE.test(value) ? Number(value) : null;
}

function pyFloat(value: string): number | null {
  return FLOAT_RE.test(value) ? Number(value) : null;
}

/** Python `str.strip("'\"")`: drop any of the quote characters from both ends. */
function stripQuotes(value: string): string {
  return value.replace(/^['"]+|['"]+$/g, '');
}

function parseJavaValue(valueStr: string): unknown {
  if (valueStr === 'true') return true;
  if (valueStr === 'false') return false;
  if (valueStr.startsWith('"') && valueStr.endsWith('"')) return valueStr.slice(1, -1);
  if (/^-?\d+[lL]$/.test(valueStr)) return pyInt(valueStr.slice(0, -1));
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?[fF]$/.test(valueStr)) {
    return pyFloat(valueStr.replace(/[fF]$/, ''));
  }
  const asInt = pyInt(valueStr);
  if (asInt !== null) return asInt;
  const asFloat = pyFloat(valueStr);
  if (asFloat !== null) return asFloat;
  return valueStr;
}

function parseJavaArray(input: string, nestedType: string | null = null): unknown {
  const match = /new\s+\w+\[\]\s*\{(.*?)\}/.exec(input);
  if (match === null) return input;
  const elementsStr = match[1]!;
  return elementsStr
    .split(',')
    .map((element) => element.trim())
    .filter((element) => element !== '')
    .map((element) => (nestedType === null ? parseJavaValue(element) : javaTypeConverter(element, nestedType)));
}

function parseArrayList(input: string, nestedType: string | null = null): unknown {
  const asList = /new\s+ArrayList<\w*>\(Arrays\.asList\((.+?)\)\)/.exec(input);
  if (asList !== null) {
    return asList[1]!.split(',').map((raw) => {
      const elementStr = raw.trim();
      if (nestedType === 'char' || nestedType === 'String') return elementStr.slice(1, -1);
      return nestedType === null ? parseJavaValue(elementStr) : javaTypeConverter(elementStr, nestedType);
    });
  }
  const add = /new\s+ArrayList<\w*>\(\)\s*\{\{\s*(.+?)\s*\}\}/.exec(input);
  if (add !== null) {
    const elements: unknown[] = [];
    for (const found of add[1]!.matchAll(/add\((.+?)\)/g)) {
      const valueStr = found[1]!.trim();
      if (nestedType === 'char' || nestedType === 'String') elements.push(valueStr.slice(1, -1));
      else elements.push(nestedType === null ? parseJavaValue(valueStr) : javaTypeConverter(valueStr, nestedType));
    }
    return elements;
  }
  if (/new\s+ArrayList<\w*>\(\)/.test(input)) return [];
  return input;
}

function parseHashMap(input: string): unknown {
  const match = /new\s+HashMap<[\s\S]*?>\s*\(\)\s*\{\s*\{?\s*([\s\S]*?)\s*\}?\s*\}/.exec(input);
  if (match !== null) {
    const putsStr = match[1]!;
    const elements: Record<string, unknown> = {};
    if (putsStr.trim() !== '') {
      for (const found of putsStr.matchAll(/put\("(.*?)",\s*(.*?)\)/g)) {
        elements[found[1]!] = parseJavaValue(found[2]!.trim());
      }
    }
    return elements;
  }
  if (/new\s+HashMap<[\s\S]*?>\s*\(\)/.test(input)) return {};
  return input;
}

function parseJavaCollection(input: string, typeStr: string, nestedType: string | null = null): unknown {
  if (typeStr === 'ArrayList') return parseArrayList(input, nestedType);
  if (typeStr === 'HashMap') return parseHashMap(input);
  return parseJavaArray(input, nestedType);
}

/** Convert one Java tool-argument string into the upstream AST value. */
export function javaTypeConverter(value: string, expectedType: string, nestedType: string | null = null): unknown {
  if (!Object.prototype.hasOwnProperty.call(JAVA_TYPE_CONVERSION, expectedType)) {
    throw new Error(`Unsupported type: ${expectedType}`);
  }
  if (expectedType === 'byte' || expectedType === 'short' || expectedType === 'integer') {
    return /^-?\d+$/.test(value) ? Number(value) : String(value);
  }
  if (expectedType === 'float') {
    return /^-?\d+(\.\d+)?([eE][+-]?\d+)?[fF]$/.test(value)
      ? Number(value.replace(/[fF]$/, '')) : String(value);
  }
  if (expectedType === 'double') {
    return /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value) ? Number(value) : String(value);
  }
  if (expectedType === 'long') {
    return /^-?\d+[lL]$/.test(value) ? Number(value.slice(0, -1)) : String(value);
  }
  if (expectedType === 'boolean') {
    if (value !== 'true' && value !== 'false') return String(value);
    return value === 'true';
  }
  if (expectedType === 'char') {
    return /^'.'$/.test(value) ? value : String(value);
  }
  if (expectedType === 'Array' || expectedType === 'ArrayList' || expectedType === 'HashMap') {
    return parseJavaCollection(value, expectedType, nestedType);
  }
  if (expectedType === 'Set' || expectedType === 'Hashtable') {
    throw new Error('Set conversion is not implemented');
  }
  if (expectedType === 'Queue' || expectedType === 'Stack') {
    throw new Error(`${expectedType} conversion is not implemented`);
  }
  return String(value);
}

function parseJsValue(valueStr: string): unknown {
  const trimmed = valueStr.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  const asInt = pyInt(trimmed);
  if (asInt !== null) return asInt;
  const asFloat = pyFloat(trimmed);
  if (asFloat !== null) return asFloat;
  return trimmed;
}

const JS_SPACE = /\s/;
const JS_LINE_BREAK = /\r|\n|\u2028|\u2029/;

function skipJsSpaces(code: string, start: number): number {
  let index = start;
  while (index < code.length && JS_SPACE.test(code[index]!)) index += 1;
  return index;
}

// Upstream matches the two-dimensional shape with a lazy regex whose nested
// repetition backtracks exponentially on hostile input. This scanner walks the
// same `[[...], [...]]` and `new Array([...], [...])` grammar in one pass:
// each inner array ends at its first `]` on the same line and elements are
// comma separated. Well-formed inputs bind exactly like the upstream regex;
// malformed inputs are rejected instead of being retried with backtracking.
function matchJsTwoDimensional(code: string): string | null {
  let index: number;
  let closer: ']' | ')';
  if (code.startsWith('[')) {
    index = 1;
    closer = ']';
  } else {
    const prefix = /^new\s+Array\(/.exec(code);
    if (prefix === null) return null;
    index = prefix[0].length;
    closer = ')';
  }
  index = skipJsSpaces(code, index);
  if (code[index] !== '[') return null;
  for (;;) {
    const innerClose = code.indexOf(']', index + 1);
    if (innerClose === -1) return null;
    if (JS_LINE_BREAK.test(code.slice(index + 1, innerClose))) return null;
    index = skipJsSpaces(code, innerClose + 1);
    if (code[index] === closer) return code.slice(0, index + 1);
    if (code[index] !== ',') return null;
    index = skipJsSpaces(code, index + 1);
    if (code[index] !== '[') return null;
  }
}

function parseJsArray(code: string, nestedType: string | null): unknown {
  const twoDimensional = matchJsTwoDimensional(code);
  if (twoDimensional !== null) {
    const elementsStr = twoDimensional;
    const innerArrays = [...elementsStr.matchAll(/\[(.*?)\]/g)].map((found) => found[1]!);
    return innerArrays.map((rawInner, index) => {
      let innerArrayStr = rawInner.trim();
      if (index === 0 && innerArrayStr.startsWith('[')) innerArrayStr = innerArrayStr.slice(1);
      return innerArrayStr.split(',').map((element) => parseJsValue(element.trim()));
    });
  }
  const oneDimensional = /^(?:\[(.*?)\]|\bnew\s+Array\((.*?)\))/.exec(code);
  if (oneDimensional === null) return code;
  const inner = oneDimensional[1] !== undefined ? oneDimensional[1] : oneDimensional[2];
  const elementsStr = inner === undefined ? '' : inner.trim();
  const elements = elementsStr === '' ? [] : elementsStr.split(',');
  if (nestedType === null) return elements.map((element) => parseJsValue(element.trim()));
  return elements.map((element) => {
    const trimmed = element.trim();
    if (trimmed.startsWith("'") || trimmed.startsWith('"')) return jsTypeConverter(trimmed, nestedType, 'String');
    return jsTypeConverter(trimmed, nestedType);
  });
}

function parseJsDict(code: string): unknown {
  if (code === '{}') return {};
  const match = /^\{(.*?)\}/.exec(code);
  if (match === null) return code;
  const content = match[1]!;
  const dictionary: Record<string, unknown> = {};
  for (const found of content.matchAll(/([^:]+):\s*(.*?)(?:,\s*(?=[^,]+:)|$)/g)) {
    const key = stripQuotes(found[1]!.trim());
    const rawValue = found[2]!.trim();
    if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      dictionary[key] = parseJsCollection(rawValue, 'array', null);
    } else {
      dictionary[key] = parseJsValue(stripQuotes(rawValue));
    }
  }
  return dictionary;
}

function parseJsCollection(code: string, typeStr: string, nestedType: string | null): unknown {
  const trimmed = code.trim();
  return typeStr === 'array' ? parseJsArray(trimmed, nestedType) : parseJsDict(trimmed);
}

/** Convert one JavaScript tool-argument string into the upstream AST value. */
export function jsTypeConverter(value: string, expectedType: string, nestedType: string | null = null): unknown {
  if (!Object.prototype.hasOwnProperty.call(JS_TYPE_CONVERSION, expectedType)) {
    throw new Error(`Unsupported type: ${expectedType}`);
  }
  if (expectedType === 'String') {
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      return value.slice(1, -1);
    }
    return String(value);
  }
  if (expectedType === 'integer') {
    return /^-?\d+$/.test(value) ? Number(value) : String(value);
  }
  if (expectedType === 'float') {
    return /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : String(value);
  }
  if (expectedType === 'Bigint') {
    return /^-?\d+n$/.test(value) ? Number(value.slice(0, -1)) : String(value);
  }
  if (expectedType === 'Boolean') {
    if (value !== 'true' && value !== 'false') return String(value);
    return value === 'true';
  }
  if (expectedType === 'dict' || expectedType === 'array') {
    return parseJsCollection(value, expectedType, nestedType);
  }
  return String(value);
}
