/**
 * Offline acceptance of raw plan JSON (ADR-0014 section 3, Phase 1).
 *
 * One bounded, single-pass RFC 8259 parser feeds the parsed value, unchanged,
 * to `validatePlan` (plan schema v1). The parser enforces only:
 * - strict RFC 8259 grammar: one top-level value, whitespace limited to
 *   space, TAB, LF and CR, no comments, trailing commas, single quotes,
 *   unquoted names, leading zeros, `+`, `.5`, `1.`, `NaN` or `Infinity`, and
 *   no raw U+0000-U+001F inside strings;
 * - unique member names in every object, compared after escape decoding, so
 *   a repeated name is rejected before any value can be collapsed;
 * - raw size limits, checked before any scanning or decoding, independent of
 *   the 64 KiB canonical limit: 256 Ki UTF-16 units for text, 256 KiB for
 *   bytes;
 * - container depth: a root object or array is depth 1; deeper than 8 is
 *   rejected before recursing further;
 * - no leading byte-order mark; bytes must be well-formed UTF-8.
 *
 * Every content rule (characters, lone surrogates, numbers, types, keys)
 * stays with `validatePlan`, so acceptance is never looser than direct
 * validation, and the accepted canonical document is validation's own.
 *
 * Members are created as ordinary own data properties, as `JSON.parse`
 * creates them, so `__proto__` is a plain property and never changes a
 * prototype. Problems carry a fixed code and, where useful, a UTF-16 offset
 * into the (decoded) text; never input text.
 */
import type { CanonicalDocument } from './canonical-json.ts';
import { validatePlan, type Plan, type PlanProblem } from './plan.ts';

/** Largest text accepted, in UTF-16 code units. */
export const MAX_RAW_PLAN_UNITS = 256 * 1024;
/** Largest byte input accepted. */
export const MAX_RAW_PLAN_BYTES = 256 * 1024;
/** Deepest container nesting accepted; a root object or array is depth 1. */
export const MAX_PLAN_JSON_DEPTH = 8;

export const PLAN_JSON_CODES = Object.freeze([
  'too-large',
  'invalid-utf8',
  'byte-order-mark',
  'syntax-error',
  'unexpected-end',
  'invalid-string',
  'invalid-number',
  'trailing-content',
  'duplicate-key',
  'too-deep',
] as const);
export type PlanJsonCode = (typeof PLAN_JSON_CODES)[number];

export interface PlanJsonProblem {
  readonly code: PlanJsonCode;
  /** UTF-16 index in the (decoded) text, when the problem has a position. */
  readonly offset?: number;
}

export type ParsePlanJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly problem: PlanJsonProblem };

export type AcceptPlanResult =
  | { readonly ok: true; readonly plan: Plan; readonly document: CanonicalDocument }
  | { readonly ok: false; readonly stage: 'parse'; readonly problem: PlanJsonProblem }
  | { readonly ok: false; readonly stage: 'validate'; readonly problems: readonly PlanProblem[] };

const BYTE_ORDER_MARK = 0xfeff;

/** Accepts raw plan JSON text: strict parse, then `validatePlan`. */
export function acceptPlanText(text: string): AcceptPlanResult {
  const parsed = parsePlanJson(text);
  if (!parsed.ok) {
    return { ok: false, stage: 'parse', problem: parsed.problem };
  }
  const validated = validatePlan(parsed.value);
  if (!validated.ok) {
    return { ok: false, stage: 'validate', problems: validated.problems };
  }
  return { ok: true, plan: validated.plan, document: validated.document };
}

/**
 * Accepts raw plan JSON bytes: size limit, no byte-order mark, strict UTF-8
 * decoding, then `acceptPlanText`. Offsets refer to the decoded text.
 */
export function acceptPlanBytes(bytes: Uint8Array): AcceptPlanResult {
  if (bytes.length > MAX_RAW_PLAN_BYTES) {
    return { ok: false, stage: 'parse', problem: { code: 'too-large' } };
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { ok: false, stage: 'parse', problem: { code: 'byte-order-mark', offset: 0 } };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: false, stage: 'parse', problem: { code: 'invalid-utf8' } };
  }
  return acceptPlanText(text);
}

/**
 * Strict parse only (no schema validation). Applies the text size limit and
 * the byte-order-mark rule before scanning.
 */
export function parsePlanJson(text: string): ParsePlanJsonResult {
  if (text.length > MAX_RAW_PLAN_UNITS) {
    return { ok: false, problem: { code: 'too-large' } };
  }
  if (text.length > 0 && text.charCodeAt(0) === BYTE_ORDER_MARK) {
    return { ok: false, problem: { code: 'byte-order-mark', offset: 0 } };
  }
  try {
    return { ok: true, value: new Parser(text).parseDocument() };
  } catch (error) {
    if (error instanceof ParseFailure) {
      return { ok: false, problem: { code: error.code, offset: error.offset } };
    }
    throw error;
  }
}

class ParseFailure extends Error {
  readonly code: PlanJsonCode;
  readonly offset: number;

  constructor(code: PlanJsonCode, offset: number) {
    super(code);
    this.code = code;
    this.offset = offset;
  }
}

const NUMBER = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
const HEX4 = /^[0-9a-fA-F]{4}$/;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;

const SHORT_ESCAPES: Readonly<Record<number, string>> = {
  0x22: '"',
  0x5c: String.fromCharCode(0x5c),
  0x2f: '/',
  0x62: String.fromCharCode(0x08),
  0x66: String.fromCharCode(0x0c),
  0x6e: String.fromCharCode(0x0a),
  0x72: String.fromCharCode(0x0d),
  0x74: String.fromCharCode(0x09),
};

class Parser {
  private pos = 0;
  private readonly text: string;

  constructor(text: string) {
    this.text = text;
  }

  parseDocument(): unknown {
    this.skipWhitespace();
    if (this.pos >= this.text.length) {
      throw new ParseFailure('unexpected-end', this.pos);
    }
    const value = this.parseValue(0);
    this.skipWhitespace();
    if (this.pos < this.text.length) {
      throw new ParseFailure('trailing-content', this.pos);
    }
    return value;
  }

  private skipWhitespace(): void {
    const { text } = this;
    while (this.pos < text.length) {
      const c = text.charCodeAt(this.pos);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) {
        return;
      }
      this.pos++;
    }
  }

  /** `depth` is the nesting depth of the enclosing container (0 at the top). */
  private parseValue(depth: number): unknown {
    this.skipWhitespace();
    if (this.pos >= this.text.length) {
      throw new ParseFailure('unexpected-end', this.pos);
    }
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b || c === 0x5b) {
      if (depth + 1 > MAX_PLAN_JSON_DEPTH) {
        throw new ParseFailure('too-deep', this.pos);
      }
      return c === 0x7b ? this.parseObject(depth + 1) : this.parseArray(depth + 1);
    }
    if (c === QUOTE) {
      return this.parseString();
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39) || c === 0x2b || c === 0x2e) {
      return this.parseNumber();
    }
    for (const [literal, value] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (this.text.startsWith(literal, this.pos)) {
        this.pos += literal.length;
        return value;
      }
    }
    throw new ParseFailure('syntax-error', this.pos);
  }

  private parseObject(depth: number): Record<string, unknown> {
    this.pos++; // {
    const object: Record<string, unknown> = {};
    const names = new Set<string>();
    this.skipWhitespace();
    if (this.peek() === 0x7d) {
      this.pos++;
      return object;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.pos >= this.text.length) {
        throw new ParseFailure('unexpected-end', this.pos);
      }
      if (this.peek() !== QUOTE) {
        throw new ParseFailure('syntax-error', this.pos);
      }
      const nameOffset = this.pos;
      const name = this.parseString();
      if (names.has(name)) {
        throw new ParseFailure('duplicate-key', nameOffset);
      }
      names.add(name);
      this.skipWhitespace();
      this.expect(0x3a); // :
      const value = this.parseValue(depth);
      // An ordinary own data property, as JSON.parse creates; `__proto__`
      // included, without touching the prototype.
      Object.defineProperty(object, name, {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      this.skipWhitespace();
      const next = this.peek();
      if (next === 0x2c) {
        this.pos++;
        continue;
      }
      if (next === 0x7d) {
        this.pos++;
        return object;
      }
      throw new ParseFailure(next === undefined ? 'unexpected-end' : 'syntax-error', this.pos);
    }
  }

  private parseArray(depth: number): unknown[] {
    this.pos++; // [
    const array: unknown[] = [];
    this.skipWhitespace();
    if (this.peek() === 0x5d) {
      this.pos++;
      return array;
    }
    for (;;) {
      array.push(this.parseValue(depth));
      this.skipWhitespace();
      const next = this.peek();
      if (next === 0x2c) {
        this.pos++;
        continue;
      }
      if (next === 0x5d) {
        this.pos++;
        return array;
      }
      throw new ParseFailure(next === undefined ? 'unexpected-end' : 'syntax-error', this.pos);
    }
  }

  private parseString(): string {
    const { text } = this;
    this.pos++; // opening quote
    let out = '';
    let runStart = this.pos;
    for (;;) {
      if (this.pos >= text.length) {
        throw new ParseFailure('unexpected-end', this.pos);
      }
      const c = text.charCodeAt(this.pos);
      if (c === QUOTE) {
        out += text.slice(runStart, this.pos);
        this.pos++;
        return out;
      }
      if (c < 0x20) {
        throw new ParseFailure('invalid-string', this.pos);
      }
      if (c !== BACKSLASH) {
        this.pos++;
        continue;
      }
      out += text.slice(runStart, this.pos);
      const escapeOffset = this.pos;
      if (this.pos + 1 >= text.length) {
        throw new ParseFailure('unexpected-end', this.pos + 1);
      }
      const e = text.charCodeAt(this.pos + 1);
      const short = SHORT_ESCAPES[e];
      if (short !== undefined) {
        out += short;
        this.pos += 2;
      } else if (e === 0x75) {
        const hex = text.slice(this.pos + 2, this.pos + 6);
        if (!/^[0-9a-fA-F]*$/.test(hex)) {
          throw new ParseFailure('invalid-string', escapeOffset);
        }
        if (!HEX4.test(hex)) {
          throw new ParseFailure('unexpected-end', text.length);
        }
        out += String.fromCharCode(parseInt(hex, 16));
        this.pos += 6;
      } else {
        throw new ParseFailure('invalid-string', escapeOffset);
      }
      runStart = this.pos;
    }
  }

  private parseNumber(): number {
    const start = this.pos;
    NUMBER.lastIndex = start;
    const match = NUMBER.exec(this.text);
    if (match === null || match[0] === '') {
      throw new ParseFailure('invalid-number', start);
    }
    const end = start + match[0].length;
    const after = this.text.charCodeAt(end);
    // A number must not run straight into more number-like characters
    // (leading zeros, "1.", "1e", "1e+").
    if (
      (after >= 0x30 && after <= 0x39) ||
      after === 0x2e ||
      after === 0x65 ||
      after === 0x45 ||
      after === 0x2b ||
      after === 0x2d
    ) {
      throw new ParseFailure('invalid-number', start);
    }
    this.pos = end;
    return Number(match[0]);
  }

  private peek(): number | undefined {
    return this.pos < this.text.length ? this.text.charCodeAt(this.pos) : undefined;
  }

  private expect(code: number): void {
    const next = this.peek();
    if (next === undefined) {
      throw new ParseFailure('unexpected-end', this.pos);
    }
    if (next !== code) {
      throw new ParseFailure('syntax-error', this.pos);
    }
    this.pos++;
  }
}
