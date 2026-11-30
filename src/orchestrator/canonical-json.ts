/**
 * Canonical JSON, safe-integer subset of RFC 8785 (ADR-0014, Phase 1,
 * slice 3).
 *
 * Supported values: `null`, booleans, safe integers, strings without lone
 * surrogates, arrays, and plain objects (prototype `Object.prototype` or
 * `null`) with string keys. For these values the output agrees with RFC 8785
 * (JSON Canonicalization Scheme):
 * - object keys are sorted recursively by raw UTF-16 code units, including
 *   objects inside arrays, and emitted directly in that order, so
 *   integer-like keys are not reordered by JavaScript property enumeration
 *   (`"10"` comes before `"2"`);
 * - array order is preserved;
 * - no insignificant whitespace;
 * - strings use the JSON short escapes `\"`, `\\`, `\b`, `\f`, `\n`, `\r`,
 *   `\t`, other C0 controls as lowercase `\u00xx`, and every other character
 *   as itself, encoded as UTF-8;
 * - integers are written in plain decimal; `-0` is written as `0`.
 *
 * Anything else is rejected, never dropped or coerced: non-integer or
 * non-finite numbers, integers outside the safe range (RFC 8785 number
 * formatting beyond safe integers is deliberately not implemented), lone
 * surrogates in keys or values, `undefined`, functions, symbols, bigints,
 * symbol-keyed properties, array holes, arrays with any own property other
 * than `length` and element indices (enumerable or not), plain objects
 * (including null-prototype and nested ones) with any non-enumerable own
 * string property, non-plain objects and cycles. Property metadata is checked
 * without reading a rejected property's value or calling its getter.
 *
 * This module only serializes a value that has already been checked. It
 * performs no schema validation and does not parse JSON text.
 */
import { createHash } from 'node:crypto';

/**
 * A value this serializer supports. `number` must be a safe integer; this is
 * checked at run time.
 */
export type CanonicalJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly CanonicalJsonValue[]
  | { readonly [key: string]: CanonicalJsonValue };

export type CanonicalizeErrorCode =
  'non-integer-number' | 'unsafe-integer' | 'lone-surrogate' | 'unsupported-value' | 'cyclic-value';

export type CanonicalizeResult =
  | { readonly ok: true; readonly document: CanonicalDocument }
  | { readonly ok: false; readonly code: CanonicalizeErrorCode };

/** Module-private: only `canonicalize` can construct a document. */
const CONSTRUCT: unique symbol = Symbol('CanonicalDocument');

/**
 * Canonical text, its UTF-8 bytes and their SHA-256, kept consistent: every
 * instance is frozen, so `text` and `sha256` cannot be reassigned or
 * redefined at run time; the bytes are held privately and every read returns
 * a fresh copy, so modifying returned bytes cannot change the document or a
 * later read.
 */
export class CanonicalDocument {
  readonly #bytes: Uint8Array;
  /** The canonical JSON text. */
  readonly text: string;
  /** Lowercase hex SHA-256 of the UTF-8 bytes of `text`. */
  readonly sha256: string;

  /** Not callable outside this module: use `canonicalize`. */
  constructor(token: typeof CONSTRUCT, text: string) {
    if (token !== CONSTRUCT) {
      throw new TypeError('use canonicalize()');
    }
    this.text = text;
    this.#bytes = new TextEncoder().encode(text);
    this.sha256 = createHash('sha256').update(this.#bytes).digest('hex');
    Object.freeze(this);
  }

  /** A fresh copy of the exact UTF-8 bytes. */
  bytes(): Uint8Array {
    return this.#bytes.slice();
  }

  get byteLength(): number {
    return this.#bytes.length;
  }
}

class CanonicalizeError extends Error {
  readonly code: CanonicalizeErrorCode;

  constructor(code: CanonicalizeErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Serializes `value` canonically, or reports why it is unsupported. */
export function canonicalize(value: CanonicalJsonValue): CanonicalizeResult {
  try {
    const text = serialize(value, new Set());
    return { ok: true, document: new CanonicalDocument(CONSTRUCT, text) };
  } catch (error) {
    if (error instanceof CanonicalizeError) {
      return { ok: false, code: error.code };
    }
    throw error;
  }
}

function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return serializeNumber(value);
    case 'string':
      return serializeString(value);
    case 'object':
      return serializeContainer(value, ancestors);
    default:
      throw new CanonicalizeError('unsupported-value');
  }
}

function serializeNumber(n: number): string {
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new CanonicalizeError('non-integer-number');
  }
  if (!Number.isSafeInteger(n)) {
    throw new CanonicalizeError('unsafe-integer');
  }
  return Object.is(n, -0) ? '0' : String(n);
}

const SHORT_ESCAPES: Readonly<Record<number, string>> = {
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0c: '\\f',
  0x0d: '\\r',
  0x22: '\\"',
  0x5c: '\\\\',
};

function serializeString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const unit = s.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new CanonicalizeError('lone-surrogate');
      }
      out += s[i] ?? '';
      out += s[i + 1] ?? '';
      i++;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new CanonicalizeError('lone-surrogate');
    }
    const short = SHORT_ESCAPES[unit];
    if (short !== undefined) {
      out += short;
    } else if (unit < 0x20) {
      out += `\\u${unit.toString(16).padStart(4, '0')}`;
    } else {
      out += s[i] ?? '';
    }
  }
  return `${out}"`;
}

const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

/**
 * True when the array's own string keys are only `length` and element
 * indices below `length`. Non-enumerable properties are included, and only
 * key names are inspected: no property value (or getter) is read.
 */
function hasOnlyIndexProperties(array: readonly unknown[]): boolean {
  return Object.getOwnPropertyNames(array).every(
    (key) => key === 'length' || (ARRAY_INDEX.test(key) && Number(key) < array.length),
  );
}

/**
 * True when every own string-keyed property of `record` is enumerable.
 * Uses property metadata only (`propertyIsEnumerable`), so a hidden
 * property's value is never read and its getter is never called.
 */
function hasOnlyEnumerableProperties(record: object): boolean {
  return Object.getOwnPropertyNames(record).every((key) =>
    Object.prototype.propertyIsEnumerable.call(record, key),
  );
}

/** Raw UTF-16 code-unit order (JavaScript string comparison). */
function compareUtf16(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function serializeContainer(value: object, ancestors: Set<object>): string {
  if (ancestors.has(value)) {
    throw new CanonicalizeError('cyclic-value');
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new CanonicalizeError('unsupported-value');
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (!hasOnlyIndexProperties(value)) {
        throw new CanonicalizeError('unsupported-value'); // extra own property
      }
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new CanonicalizeError('unsupported-value'); // hole
        }
        items.push(serialize((value as unknown[])[i], ancestors));
      }
      return `[${items.join(',')}]`;
    }
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new CanonicalizeError('unsupported-value');
    }
    const record = value as Record<string, unknown>;
    if (!hasOnlyEnumerableProperties(record)) {
      throw new CanonicalizeError('unsupported-value'); // hidden own property
    }
    const keys = Object.keys(record).sort(compareUtf16);
    const members = keys.map(
      (key) => `${serializeString(key)}:${serialize(record[key], ancestors)}`,
    );
    return `{${members.join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}
