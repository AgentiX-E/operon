// Canonical JSON, content digests and deep freezing.
//
// Two hosts must agree about a key order before they can agree about a digest.
// `canonicalJson` fixes the order by code point, refuses values that cannot be
// part of a stable identity (non-finite numbers, bigints, dates, cycles) and
// keeps the same bytes on every run, so a kernel id is a pure function of its
// parts. Nothing here reads a clock, a file or the environment.

import { OAK_ERRORS, fail } from './errors.js';

/** Code-point ordering, so two hosts never disagree about a key order. */
export function codePointCompare(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  const n = Math.min(left.length, right.length);
  for (let i = 0; i < n; i += 1) {
    const x = left[i]!.codePointAt(0)!;
    const y = right[i]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

function renderCanonical(value: unknown, path: string, open: Set<object>): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'boolean') return value === true ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `non-finite number at ${path}`, { path });
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (kind === 'string') return JSON.stringify(value);
  if (kind !== 'object') {
    fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `${kind} at ${path} cannot enter a kernel digest`, { path });
  }
  if (value instanceof Date) {
    fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `Date at ${path}; sign its explicit string form`, { path });
  }
  const record = value as Record<string, unknown>;
  if (open.has(record)) fail(OAK_ERRORS.KERNEL_DIGEST_MISMATCH, `cycle at ${path}`, { path });
  open.add(record);
  try {
    if (Array.isArray(record)) {
      const parts = record.map((entry, index) => renderCanonical(entry, `${path}[${index}]`, open));
      return `[${parts.join(',')}]`;
    }
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort(codePointCompare);
    const entries = keys.map((k) => `${JSON.stringify(k)}:${renderCanonical(record[k], `${path}.${k}`, open)}`);
    return `{${entries.join(',')}}`;
  } finally {
    open.delete(record);
  }
}

export function canonicalJson(value: unknown): string {
  return renderCanonical(value, '$', new Set());
}

// SHA-256 over the UTF-8 encoding of a string, implemented in pure TypeScript
// so the kernel runs unchanged in Node, a browser tab or a worker without
// `node:crypto` or an async `crypto.subtle`. The UTF-8 encoder follows the
// WHATWG model: lone surrogates become U+FFFD, matching Buffer.from(text).

const SHA256_ROUND = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INITIAL = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    else out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
  }
  return Uint8Array.from(out);
}

function sha256Padded(bytes: Uint8Array): Uint8Array {
  const blocks = Math.ceil((bytes.length + 9) / 64);
  const out = new Uint8Array(blocks * 64);
  out.set(bytes);
  out[bytes.length] = 0x80;
  const view = new DataView(out.buffer);
  const bits = bytes.length * 8;
  view.setUint32(out.length - 8, Math.floor(bits / 0x100000000));
  view.setUint32(out.length - 4, bits >>> 0);
  return out;
}

function sha256Compress(state: Uint32Array, block: Uint8Array, offset: number): void {
  const words = new Uint32Array(64);
  const view = new DataView(block.buffer, block.byteOffset + offset, 64);
  for (let i = 0; i < 16; i += 1) words[i] = view.getUint32(i * 4);
  for (let i = 16; i < 64; i += 1) {
    const w15 = words[i - 15]!;
    const w2 = words[i - 2]!;
    const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
    const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
    words[i] = (words[i - 16]! + s0 + words[i - 7]! + s1) >>> 0;
  }
  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;
  for (let i = 0; i < 64; i += 1) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + s1 + ch + SHA256_ROUND[i]! + words[i]!) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0]! + a) >>> 0;
  state[1] = (state[1]! + b) >>> 0;
  state[2] = (state[2]! + c) >>> 0;
  state[3] = (state[3]! + d) >>> 0;
  state[4] = (state[4]! + e) >>> 0;
  state[5] = (state[5]! + f) >>> 0;
  state[6] = (state[6]! + g) >>> 0;
  state[7] = (state[7]! + h) >>> 0;
}

export function sha256Hex(text: string): string {
  const bytes = sha256Padded(utf8Bytes(String(text)));
  const state = new Uint32Array(SHA256_INITIAL);
  for (let offset = 0; offset < bytes.length; offset += 64) sha256Compress(state, bytes, offset);
  let digest = '';
  for (let i = 0; i < 8; i += 1) digest += state[i]!.toString(16).padStart(8, '0');
  return digest;
}

export function digestOf(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function deepFreeze<T>(value: T, seen: Set<object> = new Set()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

/** A JSON value that has already been signed is verifiable by anyone holding the bytes. */
export function stableSortBy<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  return [...items].sort((a, b) => codePointCompare(keyOf(a), keyOf(b)));
}
