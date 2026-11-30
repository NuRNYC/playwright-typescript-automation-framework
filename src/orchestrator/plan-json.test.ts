/**
 * Unit tests for offline acceptance of raw plan JSON (ADR-0014 section 3,
 * Phase 1).
 *
 * Expected canonical bytes and digests are the independently derived plan
 * fixtures P1-P6 (hand-written canonical bytes hashed with `shasum -a 256`,
 * reproduced with an independent Python serializer); acceptance must
 * reproduce them. Expected offsets are computed from the test texts with
 * `indexOf`, independently of the parser. JSON escapes are built with
 * `String.fromCharCode` so the source holds no ambiguous escapes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PLAN_JSON_DEPTH,
  MAX_RAW_PLAN_BYTES,
  MAX_RAW_PLAN_UNITS,
  PLAN_JSON_CODES,
  acceptPlanBytes,
  acceptPlanText,
  parsePlanJson,
  type AcceptPlanResult,
} from './plan-json.ts';
import { MAX_PLAN_BYTES, validatePlan } from './plan.ts';

/** A single backslash, for writing JSON escapes. */
const B = String.fromCharCode(0x5c);
const EM_DASH = String.fromCharCode(0x2014);
const E_ACUTE = String.fromCharCode(0xe9);

const P1_TEXT =
  '{"acceptance_checks":["npm run verify passes."],"behaviour_change":false,' +
  '"intended_paths":["docs/a.md"],"open_questions":[],"plan_schema_version":1,' +
  '"steps":[{"detail":"Add one sentence to docs/a.md.","title":"Edit docs"}],' +
  '"summary":"Add a README note."}';
const P1_LENGTH = 253;
const P2_HEX =
  '7b22616363657074616e63655f636865636b73223a5b226e706d2072756e20766572696679207061737365732e225d2c226265686176696f75725f6368616e6765223a66616c73652c22696e74656e6465645f7061746873223a5b22646f63732f612e6d64225d2c226f70656e5f7175657374696f6e73223a5b5d2c22706c616e5f736368656d615f76657273696f6e223a312c227374657073223a5b7b2264657461696c223a224c696e6520315c6e4c696e65203220e2809420636166c3a9222c227469746c65223a224564697420646f6373227d5d2c2273756d6d617279223a22416464206120524541444d45206e6f74652e227d';
const P2_LENGTH = 247;

const EXPECTED = {
  P1: '0382372604b2b42eedeb32c36ccfbbbc44f717b3a5cf5c6c0f578b7894f3c903',
  P2: '87b4ecbc6462c4390dbdcb509c965de525b2188bd49e210d8076d4b9e86a6f68',
  P3a: '51fb2dc73e92a53ce790908bd74e31e632b33b1be339fbdc7d53e4b61b48d301',
  P3b: '8e3b4f9f848349152200ec5e5a9cc9c9d3e094200d25a59b7eb577163d44b452',
  P4: '668723bb58efea38dab6e08bd57de9bcd2a2130dc93e6dae9a7fe4393f1787d0',
  P5: 'ef17e12fb0dfc313c2fea94a949d25fa34c6f2f9d676faed9a05ea64933027df',
  P6: '759fa29742ca795dcb2d1b315095d55a5b3b5d7e67f7f56b1ab4fa9b21f4e105',
} as const;

type Mutable = Record<string, unknown>;

function base(): Mutable {
  return {
    plan_schema_version: 1,
    summary: 'Add a README note.',
    steps: [{ title: 'Edit docs', detail: 'Add one sentence to docs/a.md.' }],
    intended_paths: ['docs/a.md'],
    behaviour_change: false,
    acceptance_checks: ['npm run verify passes.'],
    open_questions: [],
  };
}

function accepted(result: AcceptPlanResult): Extract<AcceptPlanResult, { ok: true }> {
  assert.ok(result.ok, `expected acceptance, got ${JSON.stringify(result)}`);
  return result;
}

function parseProblem(result: AcceptPlanResult): { code: string; offset?: number } {
  assert.equal(result.ok, false);
  assert.ok(
    !result.ok && result.stage === 'parse',
    `expected a parse problem, got ${JSON.stringify(result)}`,
  );
  return result.problem;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

// ---------------------------------------------------------------------------
// A: accepted input matches the fixtures and direct validation
// ---------------------------------------------------------------------------

test('A1: the canonical P1 text is accepted with P1 bytes and digest', () => {
  for (const result of [acceptPlanText(P1_TEXT), acceptPlanBytes(encode(P1_TEXT))]) {
    const { document } = accepted(result);
    assert.equal(document.text, P1_TEXT);
    assert.equal(document.byteLength, P1_LENGTH);
    assert.equal(document.sha256, EXPECTED.P1);
  }
});

test('A2: pretty-printed, CRLF and reordered input gives the same bytes and digest', () => {
  const pretty = JSON.stringify(
    {
      summary: 'Add a README note.',
      open_questions: [],
      steps: [{ detail: 'Add one sentence to docs/a.md.', title: 'Edit docs' }],
      behaviour_change: false,
      intended_paths: ['docs/a.md'],
      plan_schema_version: 1,
      acceptance_checks: ['npm run verify passes.'],
    },
    null,
    2,
  ).replace(/\n/g, '\r\n');
  const { document } = accepted(acceptPlanText(`\r\n\t ${pretty} \r\n`));
  assert.equal(document.text, P1_TEXT);
  assert.equal(document.sha256, EXPECTED.P1);
});

test('A3: escaped names and values decode to P1', () => {
  const text =
    `{"acceptance_checks":["npm run verify passes${B}u002e"],"behaviour_change":false,` +
    `"intended_paths":["docs${B}/a.md"],"open_questions":[],"plan_${B}u0073chema_version":1,` +
    `"steps":[{"detail":"Add one sentence to docs/a.md.","title":"Edit${B}u0020docs"}],` +
    `"${B}u0073ummary":"Add a README note${B}u002e"}`;
  const { document } = accepted(acceptPlanText(text));
  assert.equal(document.text, P1_TEXT);
  assert.equal(document.sha256, EXPECTED.P1);
});

test('A4: P2 escaped and literal spellings give the exact P2 bytes', () => {
  const detailEscaped = `Line 1${B}nLine 2 ${B}u2014 caf${B}u00e9`;
  const detailLiteral = `Line 1${B}nLine 2 ${EM_DASH} caf${E_ACUTE}`;
  for (const detail of [detailEscaped, detailLiteral]) {
    const text = P1_TEXT.replace('Add one sentence to docs/a.md.', detail);
    for (const result of [acceptPlanText(text), acceptPlanBytes(encode(text))]) {
      const { document } = accepted(result);
      assert.equal(hex(document.bytes()), P2_HEX);
      assert.equal(document.byteLength, P2_LENGTH);
      assert.equal(document.sha256, EXPECTED.P2);
    }
  }
});

/** ASCII-only plan of exactly `size` canonical bytes (JSON.stringify oracle). */
function planOfSize(size: number): Mutable {
  const sortedPlan = (lastDetail: string): Mutable => ({
    acceptance_checks: [],
    behaviour_change: false,
    intended_paths: [],
    open_questions: [],
    plan_schema_version: 1,
    steps: Array.from({ length: 20 }, (_, i) => ({
      detail: i === 19 ? lastDetail : 'x'.repeat(3240),
      title: 'T',
    })),
    summary: 'S',
  });
  const baseLength = Buffer.byteLength(JSON.stringify(sortedPlan('x'.repeat(3240))));
  const value = sortedPlan('x'.repeat(3240 + (size - baseLength)));
  assert.equal(Buffer.byteLength(JSON.stringify(value)), size);
  return value;
}

test('A5: acceptance equals direct validation for P1-P6 and the 64 KiB boundary', () => {
  const p3 = (order: 'a' | 'b'): Mutable => {
    const second = { title: 'B', detail: 'Second.' };
    const first = { title: 'A', detail: 'First.' };
    return { ...base(), steps: order === 'a' ? [second, first] : [first, second] };
  };
  const cases: [string, Mutable, string | undefined][] = [
    ['P1', base(), EXPECTED.P1],
    [
      'P2',
      {
        ...base(),
        steps: [{ title: 'Edit docs', detail: `Line 1\nLine 2 ${EM_DASH} caf${E_ACUTE}` }],
      },
      EXPECTED.P2,
    ],
    ['P3a', p3('a'), EXPECTED.P3a],
    ['P3b', p3('b'), EXPECTED.P3b],
    ['P4', { ...base(), behaviour_change: true }, EXPECTED.P4],
    ['P5', { ...base(), open_questions: ['Which folder?'] }, EXPECTED.P5],
    ['P6', { ...base(), intended_paths: [] }, EXPECTED.P6],
    ['64 KiB', planOfSize(MAX_PLAN_BYTES), undefined],
  ];
  for (const [name, value, sha] of cases) {
    const direct = validatePlan(value);
    assert.ok(direct.ok, name);
    const text = JSON.stringify(value);
    for (const result of [acceptPlanText(text), acceptPlanBytes(encode(text))]) {
      const { plan, document } = accepted(result);
      assert.deepEqual(document.bytes(), direct.document.bytes(), name);
      assert.equal(document.sha256, direct.document.sha256, name);
      assert.deepEqual(plan, direct.plan, name);
      if (sha !== undefined) assert.equal(document.sha256, sha, name);
    }
  }
  const over = planOfSize(MAX_PLAN_BYTES + 1);
  const viaText = acceptPlanText(JSON.stringify(over));
  assert.ok(!viaText.ok && viaText.stage === 'validate');
  assert.deepEqual(viaText.problems, [{ code: 'too-large', at: '' }]);
});

test('A6: parsed values match JSON.parse for valid duplicate-free input', () => {
  const corpus = [
    '0',
    '-0',
    '1.5e-3',
    '-12.25E+2',
    '1e400',
    '123456789012345678901234567890',
    'true',
    'false',
    'null',
    '""',
    `"${B}"${B}${B}${B}/${B}b${B}f${B}n${B}r${B}t"`,
    `"${B}ud83d${B}ude00 ${B}u00e9 ${B}ud800"`,
    `"caf${E_ACUTE} ${EM_DASH}"`,
    '[]',
    '{}',
    ' [ 1 , [ 2 , { "a" : [ ] } ] ] ',
    '{"__proto__":{"x":1},"b":[null,true]}',
    '{"constructor":1,"toString":2,"hasOwnProperty":3}',
    '{"10":1,"2":2,"a":3,"":4}',
    `{"${B}u0000":"${B}u001f"}`,
  ];
  for (const text of corpus) {
    const parsed = parsePlanJson(text);
    assert.ok(parsed.ok, text);
    assert.deepStrictEqual(parsed.value, JSON.parse(text), text);
  }
  const proto = parsePlanJson('{"__proto__":{"x":1}}');
  assert.ok(proto.ok);
  const value = proto.value as Mutable;
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyNames(value), ['__proto__']);
  assert.ok(Object.prototype.propertyIsEnumerable.call(value, '__proto__'));
});

// ---------------------------------------------------------------------------
// D: duplicate decoded names
// ---------------------------------------------------------------------------

function assertDuplicate(text: string, expectedOffset: number): void {
  for (const result of [acceptPlanText(text), acceptPlanBytes(encode(text))]) {
    assert.deepEqual(parseProblem(result), { code: 'duplicate-key', offset: expectedOffset });
  }
}

test('D1: a repeated root name is rejected at the second name', () => {
  const differing = P1_TEXT.replace(
    '{"acceptance_checks"',
    '{"summary":"First.","acceptance_checks"',
  );
  assertDuplicate(differing, differing.lastIndexOf('"summary"'));
  const identical = P1_TEXT.replace(
    '{"acceptance_checks"',
    '{"summary":"Add a README note.","acceptance_checks"',
  );
  assertDuplicate(identical, identical.lastIndexOf('"summary"'));
});

test('D2: equivalent escape spellings are duplicates', () => {
  const name = `"${B}u0073ummary"`;
  const text = P1_TEXT.replace('{"acceptance_checks"', `{${name}:"x","acceptance_checks"`);
  assertDuplicate(text, text.lastIndexOf('"summary"'));
  const both = `{"summary":1,${name}:2}`;
  assertDuplicate(both, both.indexOf(name));
});

test('D3: duplicates inside nested objects are rejected', () => {
  const text = P1_TEXT.replace(
    '"steps":[{"detail":"Add one sentence to docs/a.md.","title":"Edit docs"}]',
    '"steps":[{"title":"A","detail":"B"},{"title":"C","detail":"D","title":"E"}]',
  );
  assertDuplicate(text, text.lastIndexOf('"title"'));
  const deep = '{"a":[{"b":{"c":1,"c":2}}]}';
  assertDuplicate(deep, deep.lastIndexOf('"c"'));
});

test('D4: non-schema and __proto__ duplicates are duplicate-key, not unknown-key', () => {
  const extra = P1_TEXT.replace('{"acceptance_checks"', '{"x":1,"x":2,"acceptance_checks"');
  assertDuplicate(extra, extra.lastIndexOf('"x"'));
  const proto = P1_TEXT.replace(
    '{"acceptance_checks"',
    '{"__proto__":1,"__proto__":2,"acceptance_checks"',
  );
  assertDuplicate(proto, proto.lastIndexOf('"__proto__"'));
});

test('D5: "a/b" and its escaped-solidus spelling are duplicates', () => {
  const text = `{"a/b":1,"a${B}/b":2}`;
  assertDuplicate(text, text.indexOf(`"a${B}/b"`));
});

test('D6: the same name in different objects is accepted', () => {
  const text = P1_TEXT.replace(
    '"steps":[{"detail":"Add one sentence to docs/a.md.","title":"Edit docs"}]',
    '"steps":[{"title":"A","detail":"B"},{"title":"C","detail":"D"}]',
  );
  accepted(acceptPlanText(text));
});

test('duplicate offsets are UTF-16 indices in the decoded text, also for bytes', () => {
  const text = `{"summary":"${EM_DASH}${E_ACUTE}${EM_DASH}","summary":"x"}`;
  const expected = text.lastIndexOf('"summary"');
  const byteIndex = Buffer.from(text, 'utf8').indexOf('"summary":"x"');
  assert.notEqual(expected, byteIndex, 'fixture distinguishes the two units');
  assert.deepEqual(parseProblem(acceptPlanBytes(encode(text))), {
    code: 'duplicate-key',
    offset: expected,
  });
});

// ---------------------------------------------------------------------------
// L: raw limits and depth
// ---------------------------------------------------------------------------

test('L1: raw text and byte limits are inclusive and checked before scanning or decoding', () => {
  assert.equal(MAX_RAW_PLAN_UNITS, 262144);
  assert.equal(MAX_RAW_PLAN_BYTES, 262144);
  const atLimit = P1_TEXT + ' '.repeat(MAX_RAW_PLAN_UNITS - P1_TEXT.length);
  assert.equal(atLimit.length, MAX_RAW_PLAN_UNITS);
  // The raw limit is independent of the 64 KiB canonical limit.
  assert.equal(accepted(acceptPlanText(atLimit)).document.sha256, EXPECTED.P1);
  assert.equal(accepted(acceptPlanBytes(encode(atLimit))).document.sha256, EXPECTED.P1);

  const over = `${atLimit} `;
  assert.deepEqual(parseProblem(acceptPlanText(over)), { code: 'too-large' });
  assert.deepEqual(parseProblem(acceptPlanBytes(encode(over))), { code: 'too-large' });
  const parseOnly = parsePlanJson(over);
  assert.ok(!parseOnly.ok);
  assert.deepEqual(parseOnly.problem, { code: 'too-large' });

  // Size wins over a byte-order mark, broken syntax and malformed UTF-8.
  const bomOver = String.fromCharCode(0xfeff) + '{'.repeat(MAX_RAW_PLAN_UNITS);
  assert.deepEqual(parseProblem(acceptPlanText(bomOver)), { code: 'too-large' });
  const badBytes = new Uint8Array(MAX_RAW_PLAN_BYTES + 1).fill(0xff);
  assert.deepEqual(parseProblem(acceptPlanBytes(badBytes)), { code: 'too-large' });

  // Multibyte text: within the unit limit but over the byte limit as bytes.
  const wide = `"${EM_DASH.repeat(100000)}"`;
  assert.ok(wide.length <= MAX_RAW_PLAN_UNITS);
  assert.ok(encode(wide).length > MAX_RAW_PLAN_BYTES);
  assert.deepEqual(parseProblem(acceptPlanBytes(encode(wide))), { code: 'too-large' });
});

test('L2: depth 8 is accepted by the parser, depth 9 is rejected (object root)', () => {
  assert.equal(MAX_PLAN_JSON_DEPTH, 8);
  // root object (1) > steps (2) > step object (3) > title arrays (4..8)
  const depth8 = P1_TEXT.replace('"title":"Edit docs"', '"title":[[[[[]]]]]');
  const result8 = acceptPlanText(depth8);
  assert.ok(!result8.ok && result8.stage === 'validate', 'parsed, then refused by validation');
  assert.deepEqual(result8.problems, [{ code: 'wrong-type', at: 'steps[0].title' }]);

  const depth9 = P1_TEXT.replace('"title":"Edit docs"', '"title":[[[[[[]]]]]]');
  const ninth = depth9.indexOf('[[[[[[') + 5;
  assert.deepEqual(parseProblem(acceptPlanText(depth9)), { code: 'too-deep', offset: ninth });
  assert.deepEqual(parseProblem(acceptPlanBytes(encode(depth9))), {
    code: 'too-deep',
    offset: ninth,
  });
});

test('L2: depth 8 and 9 with an array root', () => {
  const eight = `${'['.repeat(8)}${']'.repeat(8)}`;
  const result8 = acceptPlanText(eight);
  assert.ok(!result8.ok && result8.stage === 'validate');
  assert.deepEqual(result8.problems, [{ code: 'wrong-type', at: '' }]);
  const nine = `${'['.repeat(9)}${']'.repeat(9)}`;
  assert.deepEqual(parseProblem(acceptPlanText(nine)), { code: 'too-deep', offset: 8 });
  // Alternating objects and arrays: eight containers parse, a ninth does not.
  const mixed8 = `${'{"a":['.repeat(4)}1${']}'.repeat(4)}`;
  assert.ok(parsePlanJson(mixed8).ok);
  const mixed9 = `${'{"a":['.repeat(4)}{}${']}'.repeat(4)}`;
  const mixed9Result = parsePlanJson(mixed9);
  assert.ok(!mixed9Result.ok);
  assert.deepEqual(mixed9Result.problem, { code: 'too-deep', offset: mixed9.indexOf('{}') });
});

test('L3: very deep nesting is rejected without exhausting the stack', () => {
  assert.deepEqual(parseProblem(acceptPlanText('['.repeat(100000))), {
    code: 'too-deep',
    offset: 8,
  });
  assert.deepEqual(parseProblem(acceptPlanText('{"a":'.repeat(50000))), {
    code: 'too-deep',
    offset: '{"a":'.length * 8,
  });
});

// ---------------------------------------------------------------------------
// U: byte-order mark and Unicode
// ---------------------------------------------------------------------------

test('U1: a leading byte-order mark is rejected for bytes, text and parse-only', () => {
  const bom = String.fromCharCode(0xfeff);
  assert.deepEqual(
    parseProblem(acceptPlanBytes(Uint8Array.from([0xef, 0xbb, 0xbf, ...encode(P1_TEXT)]))),
    {
      code: 'byte-order-mark',
      offset: 0,
    },
  );
  assert.deepEqual(parseProblem(acceptPlanText(bom + P1_TEXT)), {
    code: 'byte-order-mark',
    offset: 0,
  });
  const parseOnly = parsePlanJson(bom + P1_TEXT);
  assert.ok(!parseOnly.ok);
  assert.deepEqual(parseOnly.problem, { code: 'byte-order-mark', offset: 0 });
  // Not leading: whitespace first is a syntax error; inside a string it is data.
  assert.equal(parseProblem(acceptPlanText(` ${bom}${P1_TEXT}`)).code, 'syntax-error');
  assert.ok(parsePlanJson(`"a${bom}b"`).ok);
});

test('U2: malformed UTF-8 is rejected', () => {
  const valid = encode(P1_TEXT);
  const cases: [string, number[]][] = [
    ['lone 0xFF', [0xff]],
    ['truncated sequence', [0xe2, 0x82]],
    ['overlong slash', [0xc0, 0xaf]],
    ['encoded surrogate', [0xed, 0xa0, 0x80]],
    ['continuation byte alone', [0x80]],
    ['above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
  ];
  for (const [name, bad] of cases) {
    const bytes = Uint8Array.from([...valid.slice(0, 20), ...bad, ...valid.slice(20)]);
    assert.deepEqual(parseProblem(acceptPlanBytes(bytes)), { code: 'invalid-utf8' }, name);
  }
});

test('U3: lone surrogates parse, then validation refuses them', () => {
  const escaped = P1_TEXT.replace('Add a README note.', `Note ${B}ud800`);
  const lone = P1_TEXT.replace('Add a README note.', `Note ${String.fromCharCode(0xd800)}`);
  for (const text of [escaped, lone]) {
    const result = acceptPlanText(text);
    assert.ok(!result.ok && result.stage === 'validate');
    assert.deepEqual(result.problems, [{ code: 'forbidden-character', at: 'summary' }]);
  }
});

// ---------------------------------------------------------------------------
// S: strict syntax
// ---------------------------------------------------------------------------

test('S1: syntax errors carry fixed codes and offsets', () => {
  const ctrl = String.fromCharCode(0x01);
  const cases: [string, string, string, number][] = [
    ['trailing comma in object', '{"a":1,}', 'syntax-error', 7],
    ['trailing comma in array', '[1,]', 'syntax-error', 3],
    ['line comment', '{"a":1}//c', 'trailing-content', 7],
    ['block comment', '/*c*/{}', 'syntax-error', 0],
    ['single quotes', "{'a':1}", 'syntax-error', 1],
    ['unquoted name', '{a:1}', 'syntax-error', 1],
    ['missing colon', '{"a" 1}', 'syntax-error', 5],
    ['missing comma', '[1 2]', 'syntax-error', 3],
    ['NaN', 'NaN', 'syntax-error', 0],
    ['Infinity', 'Infinity', 'syntax-error', 0],
    ['bad literal', 'trUe', 'syntax-error', 0],
    ['leading zero', '01', 'invalid-number', 0],
    ['plus sign', '+1', 'invalid-number', 0],
    ['leading dot', '.5', 'invalid-number', 0],
    ['trailing dot', '1.', 'invalid-number', 0],
    ['bare minus', '-', 'invalid-number', 0],
    ['empty exponent', '1e', 'invalid-number', 0],
    ['signed empty exponent', '1e+', 'invalid-number', 0],
    ['raw control character', `"a${ctrl}b"`, 'invalid-string', 2],
    ['raw tab', `"a\tb"`, 'invalid-string', 2],
    ['unknown escape', `"a${B}x"`, 'invalid-string', 2],
    ['short unicode escape', `"${B}u12"`, 'invalid-string', 1],
    ['non-hex unicode escape', `"${B}u00G1"`, 'invalid-string', 1],
    ['unterminated string', '"abc', 'unexpected-end', 4],
    ['truncated unicode escape', `"${B}u12`, 'unexpected-end', 5],
    ['empty input', '', 'unexpected-end', 0],
    ['whitespace only', ' \n\t ', 'unexpected-end', 4],
    ['unterminated object', '{"a":1', 'unexpected-end', 6],
    ['unterminated array', '[1,2', 'unexpected-end', 4],
    ['two top-level values', '{} {}', 'trailing-content', 3],
    ['non-JSON whitespace', `${String.fromCharCode(0xa0)}{}`, 'syntax-error', 0],
  ];
  for (const [name, text, code, offset] of cases) {
    assert.deepEqual(parseProblem(acceptPlanText(text)), { code, offset }, name);
    const parsed = parsePlanJson(text);
    assert.ok(!parsed.ok, name);
    assert.deepEqual(parsed.problem, { code, offset }, name);
  }
});

// ---------------------------------------------------------------------------
// V, privacy, immutability
// ---------------------------------------------------------------------------

test('V1: valid JSON that breaks the schema keeps validatePlan problems', () => {
  const texts = [
    P1_TEXT.replace('{"acceptance_checks"', '{"extra":1,"acceptance_checks"'),
    P1_TEXT.replace('"plan_schema_version":1', '"plan_schema_version":2'),
    P1_TEXT.replace(
      '"intended_paths":["docs/a.md"]',
      '"intended_paths":["src/*","docs/a.md","docs/a.md"]',
    ),
    '[]',
    '"plan"',
  ];
  for (const text of texts) {
    const result = acceptPlanText(text);
    assert.ok(!result.ok && result.stage === 'validate', text);
    const direct = validatePlan(JSON.parse(text) as unknown);
    assert.ok(!direct.ok);
    assert.deepEqual(result.problems, direct.problems, text);
  }
});

test('problems never contain input text', () => {
  const canary = 'CANARY-5eed';
  const texts = [
    `{"${canary}":1,"${canary}":2}`,
    `{"${canary}": ${canary}}`,
    `"${canary}${B}x"`,
    P1_TEXT.replace('Add a README note.', `${canary}${String.fromCharCode(0x202e)}`).replace(
      '{"acceptance_checks"',
      `{"${canary}":"${canary}","acceptance_checks"`,
    ),
  ];
  for (const text of texts) {
    for (const result of [acceptPlanText(text), acceptPlanBytes(encode(text))]) {
      assert.equal(result.ok, false);
      const serialized = JSON.stringify(result);
      assert.ok(!serialized.includes(canary), serialized);
      assert.ok(!serialized.toLowerCase().includes('canary'));
    }
  }
});

test('inputs are unchanged and accepted plans are frozen copies', () => {
  const bytes = encode(P1_TEXT);
  const copy = Uint8Array.from(bytes);
  const { plan, document } = accepted(acceptPlanBytes(bytes));
  assert.deepEqual(bytes, copy);
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.steps));
  assert.ok(Object.isFrozen(plan.steps[0]));
  const first = document.bytes();
  first.fill(0);
  assert.equal(new TextDecoder().decode(document.bytes()), P1_TEXT);
  assert.ok(Object.isFrozen(PLAN_JSON_CODES));
  assert.equal(Reflect.set(PLAN_JSON_CODES, '0', 'changed'), false);
});
