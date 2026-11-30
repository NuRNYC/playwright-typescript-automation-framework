/**
 * Unit tests for the safe-integer RFC 8785 subset (ADR-0014, Phase 1,
 * slice 3).
 *
 * Expected texts are written by hand from RFC 8785's rules, and expected
 * byte strings and SHA-256 values were computed outside this code (with
 * `shasum -a 256` and an independent Python serializer) before the
 * implementation existed. They are constants here and never derived from
 * the code under test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CanonicalDocument, canonicalize, type CanonicalJsonValue } from './canonical-json.ts';

function ok(value: CanonicalJsonValue): CanonicalDocument {
  const result = canonicalize(value);
  assert.ok(result.ok, `expected success, got ${result.ok ? '' : result.code}`);
  return result.document;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

// ---------------------------------------------------------------------------
// J1: ordering by UTF-16 code units and string escaping
// ---------------------------------------------------------------------------

/** U+FB33 HEBREW LETTER DALET WITH DAGESH: one code point, one UTF-16 unit. */
const DALET_DAGESH = '\uFB33';
/** U+1F600: surrogate pair D83D DE00. */
const GRINNING = '\u{1F600}';

/** Hand-written RFC 8785 output for J1. */
const J1_TEXT = `{"a":"\\"\\\\\\n\\u001f","\u00E9":true,"\u20AC":null,"${GRINNING}":[],"${DALET_DAGESH}":0}`;
const J1_HEX =
  '7b2261223a225c225c5c5c6e5c7530303166222c22c3a9223a747275652c22e282ac223a6e756c6c2c22f09f9880223a5b5d2c22efacb3223a307d';
const J1_LENGTH = 59;
const J1_SHA256 = 'c4b4d5389fe60c79da934c265c4b31014558b7174524d6ea2b156dd6fce8e736';

test('J1: keys sort by raw UTF-16 units and strings escape per RFC 8785', () => {
  // Inserted out of order on purpose.
  const value: CanonicalJsonValue = {
    [DALET_DAGESH]: 0,
    [GRINNING]: [],
    '\u20AC': null,
    '\u00E9': true,
    a: '"\\\n\u001f',
  };
  const doc = ok(value);
  assert.equal(doc.text, J1_TEXT);
  assert.equal(hex(doc.bytes()), J1_HEX);
  assert.equal(doc.byteLength, J1_LENGTH);
  assert.equal(doc.sha256, J1_SHA256);
  // D83D (the emoji's first unit) sorts before FB33; code-point order would not.
  assert.ok(doc.text.indexOf(GRINNING) < doc.text.indexOf(DALET_DAGESH));
});

test('J1 contrast: the two-code-point look-alike key sorts differently', () => {
  const lookAlike = '\u05D3\u05BC';
  assert.notEqual(lookAlike, DALET_DAGESH);
  const doc = ok({ [GRINNING]: [], [lookAlike]: 0, a: 1 });
  assert.equal(doc.text, `{"a":1,"${lookAlike}":0,"${GRINNING}":[]}`);
  assert.notEqual(doc.sha256, J1_SHA256);
});

// ---------------------------------------------------------------------------
// J2: nesting, arrays and integer-like keys
// ---------------------------------------------------------------------------

test('J2: nested objects sort at every level, including inside arrays', () => {
  const doc = ok({
    b: [{ z: 1, a: [2, 1] }, 'x', [], {}],
    a: { '2': true, '10': false },
    '': 0,
  });
  assert.equal(doc.text, '{"":0,"a":{"10":false,"2":true},"b":[{"a":[2,1],"z":1},"x",[],{}]}');
});

test('integer-like keys are emitted in UTF-16 order, not JS property order', () => {
  const value = { '2': 'two', '10': 'ten', b: 'b', '1': 'one' };
  // JavaScript enumerates integer-like keys numerically first.
  assert.deepEqual(Object.keys(value), ['1', '2', '10', 'b']);
  assert.equal(ok(value).text, '{"1":"one","10":"ten","2":"two","b":"b"}');
});

test('array order is preserved', () => {
  assert.equal(ok([3, 1, 2, 'b', 'a', 'a']).text, '[3,1,2,"b","a","a"]');
});

test('scalars', () => {
  assert.equal(ok(null).text, 'null');
  assert.equal(ok(true).text, 'true');
  assert.equal(ok(false).text, 'false');
  assert.equal(ok('').text, '""');
  assert.equal(ok(0).text, '0');
  assert.equal(ok(-0).text, '0'); // J4
  assert.equal(ok(-42).text, '-42');
  assert.equal(ok(Number.MAX_SAFE_INTEGER).text, '9007199254740991');
  assert.equal(ok(Number.MIN_SAFE_INTEGER).text, '-9007199254740991');
});

test('string escapes: short forms, other C0 controls in lowercase hex, DEL literal', () => {
  assert.equal(ok('\b\f\n\r\t"\\').text, '"\\b\\f\\n\\r\\t\\"\\\\"');
  assert.equal(ok('\u0000\u0001\u001f').text, '"\\u0000\\u0001\\u001f"');
  assert.equal(ok('\u007f').text, '"\u007f"');
  assert.equal(ok('/').text, '"/"');
  assert.equal(hex(ok(`${GRINNING}`).bytes()), '22f09f988022');
});

test('a null-prototype object is supported', () => {
  const record = Object.create(null) as Record<string, CanonicalJsonValue>;
  record.b = 1;
  record.a = 2;
  assert.equal(ok(record).text, '{"a":2,"b":1}');
});

// ---------------------------------------------------------------------------
// J3: rejections
// ---------------------------------------------------------------------------

function code(value: unknown): string | undefined {
  const result = canonicalize(value as CanonicalJsonValue);
  return result.ok ? undefined : result.code;
}

test('J3: unsupported numbers are rejected', () => {
  assert.equal(code(1.5), 'non-integer-number');
  assert.equal(code(Number.NaN), 'non-integer-number');
  assert.equal(code(Number.POSITIVE_INFINITY), 'non-integer-number');
  assert.equal(code(Number.NEGATIVE_INFINITY), 'non-integer-number');
  assert.equal(code(2 ** 53), 'unsafe-integer');
  assert.equal(code(-(2 ** 53)), 'unsafe-integer');
  assert.equal(code(1e21), 'unsafe-integer');
  assert.equal(code({ a: [1, 0.1] }), 'non-integer-number');
});

test('J3: lone surrogates in keys and values are rejected', () => {
  assert.equal(code('\uD800'), 'lone-surrogate');
  assert.equal(code('\uDC00'), 'lone-surrogate');
  assert.equal(code('a\uD83D'), 'lone-surrogate');
  assert.equal(code('\uDE00\uD83D'), 'lone-surrogate');
  assert.equal(code({ '\uD800': 1 }), 'lone-surrogate');
  assert.equal(code([{ ok: '\uDFFF' }]), 'lone-surrogate');
});

test('J3: unsupported values are rejected, never dropped', () => {
  class Plan {
    a = 1;
  }
  const holey: unknown[] = [1];
  holey[2] = 2;
  const withSymbol = { a: 1, [Symbol('s')]: 2 };
  const cases: [string, unknown, string][] = [
    ['undefined', undefined, 'unsupported-value'],
    ['undefined property', { a: undefined }, 'unsupported-value'],
    ['undefined element', [undefined], 'unsupported-value'],
    ['function', () => 1, 'unsupported-value'],
    ['bigint', 1n, 'unsupported-value'],
    ['symbol', Symbol('x'), 'unsupported-value'],
    ['Date', new Date(0), 'unsupported-value'],
    ['Map', new Map(), 'unsupported-value'],
    ['class instance', new Plan(), 'unsupported-value'],
    ['array hole', holey, 'unsupported-value'],
    ['symbol key', withSymbol, 'unsupported-value'],
  ];
  for (const [name, value, expected] of cases) {
    assert.equal(code(value), expected, name);
  }
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  assert.equal(code(cyclic), 'cyclic-value');
  const cyclicArray: unknown[] = [];
  cyclicArray.push([cyclicArray]);
  assert.equal(code(cyclicArray), 'cyclic-value');
  // Shared but acyclic references are fine.
  const shared = { x: 1 };
  assert.equal(ok({ a: shared, b: [shared] }).text, '{"a":{"x":1},"b":[{"x":1}]}');
});

// ---------------------------------------------------------------------------
// Document consistency
// ---------------------------------------------------------------------------

test('returned bytes are copies: mutating them cannot alter the document', () => {
  const doc = ok({ a: 'b' });
  const first = doc.bytes();
  first.fill(0);
  first[0] = 0x5b;
  const second = doc.bytes();
  assert.equal(new TextDecoder().decode(second), '{"a":"b"}');
  assert.notEqual(first, second);
  assert.equal(doc.text, '{"a":"b"}');
  // SHA-256 of the 9 bytes {"a":"b"}, computed with shasum -a 256.
  assert.equal(doc.sha256, 'db4a7ecb114bc66c623a06c4ff6fe8daa2f49cc270ebbf7a1f81e22ab061c837');
  assert.equal(doc.byteLength, 9);
});

test('a document cannot be constructed outside canonicalize', () => {
  const Ctor = CanonicalDocument as unknown as new (token: unknown, text: string) => unknown;
  assert.throws(() => new Ctor(Symbol('fake'), '{}'), TypeError);
});

// ---------------------------------------------------------------------------
// Review 0015 regressions
// ---------------------------------------------------------------------------

test('text and sha256 cannot be reassigned or redefined at run time', () => {
  const doc = ok({ a: 'b' });
  const original = {
    text: '{"a":"b"}',
    // SHA-256 of the 9 bytes {"a":"b"}, computed with shasum -a 256.
    sha256: 'db4a7ecb114bc66c623a06c4ff6fe8daa2f49cc270ebbf7a1f81e22ab061c837',
  };
  assert.equal(Object.isFrozen(doc), true);

  // The reproduced attack, plus its variants.
  assert.equal(Reflect.set(doc, 'text', '{}'), false);
  assert.equal(Reflect.set(doc, 'sha256', '0'.repeat(64)), false);
  assert.equal(Reflect.defineProperty(doc, 'text', { value: '{}' }), false);
  assert.equal(Reflect.defineProperty(doc, 'sha256', { value: '0'.repeat(64) }), false);
  assert.throws(() => {
    (doc as { text: string }).text = '{}';
  }, TypeError);
  assert.throws(() => {
    (doc as { sha256: string }).sha256 = '0'.repeat(64);
  }, TypeError);
  // No own property can shadow the byte accessor either.
  assert.equal(
    Reflect.set(doc, 'bytes', () => new TextEncoder().encode('{}')),
    false,
  );

  assert.equal(doc.text, original.text);
  assert.equal(doc.sha256, original.sha256);
  assert.equal(new TextDecoder().decode(doc.bytes()), original.text);
  assert.equal(doc.byteLength, 9);
});

test('arrays with extra own properties are rejected', () => {
  // Reproduced in review: previously serialized as [1].
  assert.equal(code(Object.assign([1], { extra: undefined })), 'unsupported-value');

  const hidden = [1, 2];
  Object.defineProperty(hidden, 'secret', { value: 3, enumerable: false });
  assert.equal(code(hidden), 'unsupported-value');

  for (const key of ['01', '-0', '1.5', '+1', ' 1', '4294967295', 'length2']) {
    const array = [1, 2];
    Object.defineProperty(array, key, { value: 0, enumerable: true });
    assert.equal(code(array), 'unsupported-value', JSON.stringify(key));
  }

  const nested = { a: [{ b: Object.assign(['x'], { y: 1 }) }] };
  assert.equal(code(nested), 'unsupported-value');

  const withSymbol = Object.assign([1], { [Symbol('s')]: 2 });
  assert.equal(code(withSymbol), 'unsupported-value');
  const holey: unknown[] = [1];
  holey[2] = 2;
  assert.equal(code(holey), 'unsupported-value');
});

test('extra array properties are inspected by name only, never read', () => {
  let reads = 0;
  const array = [1];
  Object.defineProperty(array, 'extra', {
    enumerable: true,
    get: () => {
      reads += 1;
      return 1;
    },
  });
  assert.equal(code(array), 'unsupported-value');
  assert.equal(reads, 0);
});

test('ordinary arrays keep their order and canonical output', () => {
  assert.equal(ok([3, 1, 2]).text, '[3,1,2]');
  assert.equal(ok(Array.from([2, 1])).text, '[2,1]');
  assert.equal(ok(new Array<number>(3).fill(0)).text, '[0,0,0]');
  assert.equal(ok(Object.freeze(['b', 'a'])).text, '["b","a"]');
  const shrunk = [1, 2, 3];
  shrunk.pop();
  assert.equal(ok(shrunk).text, '[1,2]');
  assert.equal(ok([]).text, '[]');
  assert.equal(ok([[], [{}], { z: [1, 0], a: [] }]).text, '[[],[{}],{"a":[],"z":[1,0]}]');
});

// ---------------------------------------------------------------------------
// Review 0016 regression: hidden properties on plain objects
// ---------------------------------------------------------------------------

test('plain objects with a non-enumerable own property are rejected', () => {
  // Reproduced in review: previously serialized as {"a":1}.
  assert.equal(code(Object.defineProperty({ a: 1 }, 'hidden', { value: 2 })), 'unsupported-value');

  const nullProto = Object.create(null) as Record<string, unknown>;
  nullProto.a = 1;
  Object.defineProperty(nullProto, 'hidden', { value: 2 });
  assert.equal(code(nullProto), 'unsupported-value');

  const nested = { outer: { inner: Object.defineProperty({}, 'h', { value: 0 }) } };
  assert.equal(code(nested), 'unsupported-value');
  const inArray = [{ ok: 1 }, Object.defineProperty({ b: 2 }, 'h', { value: 3 })];
  assert.equal(code(inArray), 'unsupported-value');

  // A hidden key that looks like an array index is rejected too.
  assert.equal(code(Object.defineProperty({ a: 1 }, '0', { value: 2 })), 'unsupported-value');
});

test('a hidden getter on a plain object is never called', () => {
  let calls = 0;
  const value = Object.defineProperty({ a: 1 }, 'hidden', {
    enumerable: false,
    get: () => {
      calls += 1;
      return 2;
    },
  });
  assert.equal(code(value), 'unsupported-value');
  assert.equal(calls, 0);
});

test('plain objects with only enumerable properties are unaffected', () => {
  assert.equal(ok({ b: 2, a: { d: [1], c: null } }).text, '{"a":{"c":null,"d":[1]},"b":2}');
  const viaDefine = Object.defineProperty({}, 'x', { value: 1, enumerable: true });
  assert.equal(ok(viaDefine).text, '{"x":1}');
  assert.equal(ok(Object.freeze({ z: 0, y: 1 })).text, '{"y":1,"z":0}');
  assert.equal(ok({}).text, '{}');
});
