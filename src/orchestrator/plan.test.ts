/**
 * Unit tests for plan schema v1, offline validation and the plan digest
 * (ADR-0014 section 3, Phase 1).
 *
 * Expected canonical texts, bytes, lengths and SHA-256 values were computed
 * before the implementation and outside it: hand-written canonical bytes
 * hashed with `shasum -a 256`, reproduced with an independent Python
 * serializer (`json.dumps(sort_keys=True, separators=(",", ":"),
 * ensure_ascii=False)` + `hashlib.sha256`; all keys are ASCII, so its order
 * equals UTF-16 order). They are constants here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PATH_UNITS,
  MAX_PLAN_BYTES,
  PATH_CODES,
  PLAN_KEYS,
  PLAN_LIMITS,
  STEP_KEYS,
  validatePlan,
  type Plan,
  type PlanProblem,
} from './plan.ts';

// ---------------------------------------------------------------------------
// Fixed expectations
// ---------------------------------------------------------------------------

const P1_TEXT =
  '{"acceptance_checks":["npm run verify passes."],"behaviour_change":false,' +
  '"intended_paths":["docs/a.md"],"open_questions":[],"plan_schema_version":1,' +
  '"steps":[{"detail":"Add one sentence to docs/a.md.","title":"Edit docs"}],' +
  '"summary":"Add a README note."}';
const P1_LENGTH = 253;

/** P2 detail: LF, U+2014 EM DASH and U+00E9, written as source escapes. */
const P2_DETAIL = 'Line 1\nLine 2 \u2014 caf\u00e9';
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Mutable = Record<string, unknown>;

/** The P1 plan as a fresh, mutable object, keys deliberately unsorted. */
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

function valid(value: unknown): Extract<ReturnType<typeof validatePlan>, { ok: true }> {
  const result = validatePlan(value);
  assert.ok(result.ok, `expected a valid plan, got ${JSON.stringify(result)}`);
  return result;
}

function problems(value: unknown): readonly PlanProblem[] {
  const result = validatePlan(value);
  assert.equal(result.ok, false, 'expected an invalid plan');
  return result.ok ? [] : result.problems;
}

function hasProblem(value: unknown, code: string, at: string): void {
  const found = problems(value);
  assert.ok(
    found.some((p) => p.code === code && p.at === at),
    `expected ${code} at "${at}", got ${JSON.stringify(found)}`,
  );
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function withField(key: string, value: unknown): Mutable {
  return { ...base(), [key]: value };
}

// ---------------------------------------------------------------------------
// Fixtures P1-P6
// ---------------------------------------------------------------------------

test('P1: exact canonical bytes, length and digest', () => {
  const { plan, document } = valid(base());
  assert.equal(document.text, P1_TEXT);
  assert.equal(new TextDecoder().decode(document.bytes()), P1_TEXT);
  assert.equal(document.byteLength, P1_LENGTH);
  assert.equal(document.sha256, EXPECTED.P1);
  assert.deepEqual(JSON.parse(document.text), plan);
});

test('P2: LF is escaped, non-ASCII is literal UTF-8', () => {
  const value = base();
  value.steps = [{ title: 'Edit docs', detail: P2_DETAIL }];
  const { document } = valid(value);
  assert.equal(hex(document.bytes()), P2_HEX);
  assert.equal(document.byteLength, P2_LENGTH);
  assert.equal(document.sha256, EXPECTED.P2);
});

test('P3: step order is bound by the digest', () => {
  const second = { title: 'B', detail: 'Second.' };
  const first = { title: 'A', detail: 'First.' };
  const a = valid(withField('steps', [second, first])).document.sha256;
  const b = valid(withField('steps', [first, second])).document.sha256;
  assert.equal(a, EXPECTED.P3a);
  assert.equal(b, EXPECTED.P3b);
  assert.notEqual(a, b);
});

test('P4-P6: behaviour_change, open_questions and empty intended_paths', () => {
  assert.equal(valid(withField('behaviour_change', true)).document.sha256, EXPECTED.P4);
  assert.equal(valid(withField('open_questions', ['Which folder?'])).document.sha256, EXPECTED.P5);
  assert.equal(valid(withField('intended_paths', [])).document.sha256, EXPECTED.P6);
});

test('input key order does not matter', () => {
  const reordered = {
    steps: [{ detail: 'Add one sentence to docs/a.md.', title: 'Edit docs' }],
    open_questions: [],
    summary: 'Add a README note.',
    acceptance_checks: ['npm run verify passes.'],
    intended_paths: ['docs/a.md'],
    plan_schema_version: 1,
    behaviour_change: false,
  };
  assert.equal(valid(reordered).document.sha256, EXPECTED.P1);
});

test('null-prototype objects are accepted', () => {
  const root = Object.assign(Object.create(null) as Mutable, base());
  const step = Object.assign(Object.create(null) as Mutable, {
    title: 'Edit docs',
    detail: 'Add one sentence to docs/a.md.',
  });
  root.steps = [step];
  assert.equal(valid(root).document.sha256, EXPECTED.P1);
});

// ---------------------------------------------------------------------------
// Version, keys and types
// ---------------------------------------------------------------------------

test('plan_schema_version accepts only the number 1', () => {
  assert.equal(valid(withField('plan_schema_version', 1)).plan.plan_schema_version, 1);
  for (const bad of [1.5, 2, 0, -1, Number.NaN]) {
    hasProblem(withField('plan_schema_version', bad), 'wrong-value', 'plan_schema_version');
  }
  for (const bad of ['1', true, null, [1]]) {
    hasProblem(withField('plan_schema_version', bad), 'wrong-type', 'plan_schema_version');
  }
});

test('every key is required, at the root and in steps', () => {
  for (const key of Object.keys(base())) {
    const value = base();
    delete value[key];
    hasProblem(value, 'missing-key', key);
  }
  hasProblem(withField('steps', [{ title: 'T' }]), 'missing-key', 'steps[0].detail');
  hasProblem(withField('steps', [{ detail: 'D' }]), 'missing-key', 'steps[0].title');
});

test('unknown keys are reported at the enclosing location without the key', () => {
  const canary = 'CANARY_KEY_93f1';
  const root = { ...base(), [canary]: 'CANARY_VALUE_93f1' };
  hasProblem(root, 'unknown-key', '');
  const step = withField('steps', [{ title: 'T', detail: 'D', [canary]: 1 }]);
  hasProblem(step, 'unknown-key', 'steps[0]');
  const second = withField('steps', [
    { title: 'T', detail: 'D' },
    { title: 'T', detail: 'D', [canary]: 1 },
  ]);
  hasProblem(second, 'unknown-key', 'steps[1]');
  for (const value of [root, step, second]) {
    assert.ok(!JSON.stringify(problems(value)).includes('CANARY'));
  }
});

test('wrong types are reported per field', () => {
  const cases: [string, unknown, string][] = [
    ['summary', 1, 'summary'],
    ['summary', ['x'], 'summary'],
    ['steps', 'x', 'steps'],
    ['steps', { title: 'T', detail: 'D' }, 'steps'],
    ['steps', ['x'], 'steps[0]'],
    ['steps', [null], 'steps[0]'],
    ['steps', [[]], 'steps[0]'],
    ['steps', [{ title: 1, detail: 'D' }], 'steps[0].title'],
    ['intended_paths', 'docs/a.md', 'intended_paths'],
    ['intended_paths', [1], 'intended_paths[0]'],
    ['behaviour_change', 'false', 'behaviour_change'],
    ['behaviour_change', 0, 'behaviour_change'],
    ['acceptance_checks', [{}], 'acceptance_checks[0]'],
    ['open_questions', null, 'open_questions'],
  ];
  for (const [key, value, at] of cases) {
    hasProblem(withField(key, value), 'wrong-type', at);
  }
  for (const root of [null, 'plan', 1, [], [base()]]) {
    hasProblem(root, 'wrong-type', '');
  }
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

test('string length limits are inclusive and counted in UTF-16 units', () => {
  const limits: [string, (text: string) => Mutable, number, string][] = [
    ['summary', (t) => withField('summary', t), PLAN_LIMITS.summaryLength, 'summary'],
    [
      'title',
      (t) => withField('steps', [{ title: t, detail: 'D' }]),
      PLAN_LIMITS.titleLength,
      'steps[0].title',
    ],
    [
      'detail',
      (t) => withField('steps', [{ title: 'T', detail: t }]),
      PLAN_LIMITS.detailLength,
      'steps[0].detail',
    ],
    [
      'check',
      (t) => withField('acceptance_checks', [t]),
      PLAN_LIMITS.acceptanceCheckLength,
      'acceptance_checks[0]',
    ],
    [
      'question',
      (t) => withField('open_questions', [t]),
      PLAN_LIMITS.openQuestionLength,
      'open_questions[0]',
    ],
  ];
  for (const [name, build, max, at] of limits) {
    assert.equal(validatePlan(build('x'.repeat(max))).ok, true, name);
    hasProblem(build('x'.repeat(max + 1)), 'too-long', at);
  }
  // U+1F600 is two UTF-16 units.
  assert.equal(validatePlan(withField('summary', '\u{1F600}'.repeat(500))).ok, true);
  hasProblem(withField('summary', `${'\u{1F600}'.repeat(500)}x`), 'too-long', 'summary');
});

test('empty and whitespace-only prose is rejected', () => {
  for (const blank of ['', ' ', '\n', ' \n  ']) {
    hasProblem(withField('summary', blank), 'empty', 'summary');
    hasProblem(withField('steps', [{ title: blank, detail: 'D' }]), 'empty', 'steps[0].title');
    hasProblem(withField('open_questions', [blank]), 'empty', 'open_questions[0]');
  }
});

test('array count limits', () => {
  const step = { title: 'T', detail: 'D' };
  hasProblem(withField('steps', []), 'too-few', 'steps');
  assert.equal(
    validatePlan(
      withField(
        'steps',
        Array.from({ length: 20 }, () => ({ ...step })),
      ),
    ).ok,
    true,
  );
  hasProblem(
    withField(
      'steps',
      Array.from({ length: 21 }, () => ({ ...step })),
    ),
    'too-many',
    'steps',
  );
  const paths = (n: number): string[] =>
    Array.from({ length: n }, (_, i) => `docs/f${String(i)}.md`);
  assert.equal(validatePlan(withField('intended_paths', paths(100))).ok, true);
  hasProblem(withField('intended_paths', paths(101)), 'too-many', 'intended_paths');
  const texts = (n: number): string[] => Array.from({ length: n }, () => 'x');
  assert.equal(validatePlan(withField('acceptance_checks', texts(20))).ok, true);
  hasProblem(withField('acceptance_checks', texts(21)), 'too-many', 'acceptance_checks');
  assert.equal(validatePlan(withField('open_questions', texts(10))).ok, true);
  hasProblem(withField('open_questions', texts(11)), 'too-many', 'open_questions');
});

/**
 * Builds an ASCII-only plan whose canonical size is exactly `size` bytes,
 * using JSON.stringify with keys inserted in sorted order as an independent
 * length oracle (equal to RFC 8785 for this ASCII, escape-free content).
 */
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
  const last = 3240 + (size - baseLength);
  assert.ok(last >= 1 && last <= PLAN_LIMITS.detailLength, 'fixture stays within field limits');
  const value = sortedPlan('x'.repeat(last));
  assert.equal(Buffer.byteLength(JSON.stringify(value)), size);
  return value;
}

test('the 64 KiB limit applies to canonical UTF-8 bytes, inclusive', () => {
  assert.equal(MAX_PLAN_BYTES, 65536);
  const atLimit = valid(planOfSize(MAX_PLAN_BYTES));
  assert.equal(atLimit.document.byteLength, 65536);
  const over = problems(planOfSize(MAX_PLAN_BYTES + 1));
  assert.deepEqual(over, [{ code: 'too-large', at: '' }]);
});

// ---------------------------------------------------------------------------
// Text rules
// ---------------------------------------------------------------------------

test('forbidden characters are rejected in prose; LF is allowed', () => {
  const forbidden = [
    '\u0000',
    '\u0009',
    '\u000d',
    '\u001b',
    '\u007f',
    '\u0085',
    '\u009f',
    '\u061c',
    '\u200e',
    '\u200f',
    '\u202a',
    '\u202b',
    '\u202c',
    '\u202d',
    '\u202e',
    '\u2066',
    '\u2067',
    '\u2068',
    '\u2069',
    '\ud800',
    '\udc00',
  ];
  for (const char of forbidden) {
    hasProblem(withField('summary', `a${char}b`), 'forbidden-character', 'summary');
    hasProblem(
      withField('steps', [{ title: 'T', detail: `a${char}b` }]),
      'forbidden-character',
      'steps[0].detail',
    );
    hasProblem(
      withField('acceptance_checks', [`a${char}`]),
      'forbidden-character',
      'acceptance_checks[0]',
    );
  }
  const multiline = valid(withField('steps', [{ title: 'T', detail: 'one\ntwo\n' }]));
  assert.equal(multiline.plan.steps[0]?.detail, 'one\ntwo\n');
  // A valid surrogate pair and other non-ASCII text are fine.
  assert.equal(validatePlan(withField('summary', 'caf\u00e9 \u{1F600} \u05d3')).ok, true);
});

test('prose is not trimmed or normalized', () => {
  const { plan } = valid(withField('summary', '  cafe\u0301  '));
  assert.equal(plan.summary, '  cafe\u0301  ');
  const nfc = valid(withField('summary', 'caf\u00e9')).document.sha256;
  const nfd = valid(withField('summary', 'cafe\u0301')).document.sha256;
  assert.notEqual(nfc, nfd);
});

// ---------------------------------------------------------------------------
// intended_paths
// ---------------------------------------------------------------------------

test('intended_paths use the section 9 syntax, must be literal and unique', () => {
  const cases: [string, string][] = [
    ['/abs/a.md', 'absolute-path'],
    ['~/a.md', 'home-path'],
    ['a/../b.md', 'dot-segment'],
    ['./a.md', 'dot-segment'],
    ['a//b.md', 'empty-segment'],
    ['', 'empty'],
    ['a\\b.md', 'backslash'],
    ['a/[b].md', 'unsupported-glob'],
    ['src/*', 'wildcard'],
    ['src/**', 'wildcard'],
    ['src/**/x.ts', 'wildcard'],
    ['a/**b', 'invalid-wildcard'],
    ['cafe\u0301.md', 'not-nfc'],
    // LF is allowed in prose but rejected in paths by the existing validator.
    ['docs/a\nb.md', 'control-character'],
    ['docs/a\u200eb.md', 'forbidden-character'],
    ['docs/\u202ea.md', 'forbidden-character'],
  ];
  for (const [path, code] of cases) {
    hasProblem(withField('intended_paths', ['docs/ok.md', path]), code, 'intended_paths[1]');
  }
  hasProblem(
    withField('intended_paths', ['docs/a.md', 'docs/b.md', 'docs/a.md']),
    'duplicate-path',
    'intended_paths[2]',
  );
  const ordered = valid(withField('intended_paths', ['z.md', 'a.md', 'CLAUDE.md']));
  assert.deepEqual(ordered.plan.intended_paths, ['z.md', 'a.md', 'CLAUDE.md']);
});

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

test('accessor properties are rejected and their getters never run', () => {
  let calls = 0;
  const getter = {
    enumerable: true,
    get: (): string => {
      calls += 1;
      return 'x';
    },
  };
  const root = base();
  delete root.summary;
  Object.defineProperty(root, 'summary', getter);
  hasProblem(root, 'unsupported-structure', '');

  const step: Mutable = { detail: 'D' };
  Object.defineProperty(step, 'title', getter);
  hasProblem(withField('steps', [step]), 'unsupported-structure', 'steps[0]');

  const list: unknown[] = ['placeholder'];
  Object.defineProperty(list, '0', getter);
  hasProblem(withField('open_questions', list), 'unsupported-structure', 'open_questions');

  const unknownAccessor = base();
  Object.defineProperty(unknownAccessor, 'extra', getter);
  hasProblem(unknownAccessor, 'unsupported-structure', '');

  assert.equal(calls, 0);
});

test('unsupported structures are rejected', () => {
  class PlanClass {
    summary = 'x';
  }
  class List extends Array<string> {}
  const hidden = base();
  Object.defineProperty(hidden, 'note', { value: 1, enumerable: false });
  const symbolKey = { ...base(), [Symbol('s')]: 1 };
  const extraArray = Object.assign(['docs/a.md'], { extra: 1 });
  const holey: unknown[] = ['a'];
  holey[2] = 'c';
  const hiddenElement: unknown[] = ['a'];
  Object.defineProperty(hiddenElement, '0', { value: 'a', enumerable: false });
  const subclass = new List();
  subclass.push('x');

  hasProblem(new PlanClass(), 'unsupported-structure', '');
  hasProblem(hidden, 'unsupported-structure', '');
  hasProblem(symbolKey, 'unsupported-structure', '');
  hasProblem(withField('intended_paths', extraArray), 'unsupported-structure', 'intended_paths');
  hasProblem(withField('open_questions', holey), 'unsupported-structure', 'open_questions');
  hasProblem(withField('open_questions', hiddenElement), 'unsupported-structure', 'open_questions');
  hasProblem(
    withField('acceptance_checks', subclass),
    'unsupported-structure',
    'acceptance_checks',
  );
  hasProblem(withField('steps', [new Map()]), 'unsupported-structure', 'steps[0]');
  hasProblem(withField('steps', new Map()), 'wrong-type', 'steps');
  hasProblem(withField('summary', new Date(0)), 'wrong-type', 'summary');
});

// ---------------------------------------------------------------------------
// Privacy, immutability, stability
// ---------------------------------------------------------------------------

test('problems never contain input text', () => {
  const canary = 'CANARY-c0ffee';
  const value = {
    plan_schema_version: canary,
    summary: `${canary}\u0000`,
    steps: [{ title: `${canary}\u202e`, detail: '', [canary]: canary }],
    intended_paths: [`/${canary}`, `${canary}/*`, canary, canary],
    behaviour_change: canary,
    acceptance_checks: [canary.repeat(400)],
    open_questions: [`${canary}\u200e`],
    [canary]: canary,
  };
  const found = problems(value);
  assert.ok(found.length >= 9);
  const serialized = JSON.stringify(found);
  assert.ok(!serialized.includes(canary));
  assert.ok(!serialized.toLowerCase().includes('canary'));
});

test('the returned plan is a deep-frozen copy; input changes do not affect it', () => {
  const input = base();
  const { plan, document } = valid(input);
  assert.notEqual(plan, input);
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.steps));
  assert.ok(Object.isFrozen(plan.steps[0]));
  assert.ok(Object.isFrozen(plan.intended_paths));
  assert.ok(Object.isFrozen(plan.acceptance_checks));
  assert.ok(Object.isFrozen(plan.open_questions));

  (input.steps as Mutable[])[0] = { title: 'Changed', detail: 'Changed' };
  (input.intended_paths as string[]).push('docs/b.md');
  input.summary = 'Changed';
  assert.equal(plan.summary, 'Add a README note.');
  assert.equal(plan.steps[0]?.title, 'Edit docs');
  assert.deepEqual(plan.intended_paths, ['docs/a.md']);
  assert.equal(document.text, P1_TEXT);
  assert.equal(document.sha256, EXPECTED.P1);

  assert.throws(() => {
    (plan as unknown as Mutable).summary = 'x';
  }, TypeError);
  const bytes = document.bytes();
  bytes.fill(0);
  assert.equal(new TextDecoder().decode(document.bytes()), P1_TEXT);
});

test('validating the same value twice gives identical bytes and digest', () => {
  const value = base();
  const a = valid(value);
  const b = valid(value);
  assert.deepEqual(a.document.bytes(), b.document.bytes());
  assert.equal(a.document.sha256, b.document.sha256);
  const typed: Plan = a.plan;
  assert.equal(typed.behaviour_change, false);
});

// ---------------------------------------------------------------------------
// Review 0022 regressions
// ---------------------------------------------------------------------------

test('exported schema configuration cannot be changed at run time', () => {
  // Reproduced in review: this succeeded and an empty steps array then passed.
  assert.equal(Reflect.set(PLAN_LIMITS, 'stepsMin', 0), false);
  assert.equal(PLAN_LIMITS.stepsMin, 1);
  hasProblem(withField('steps', []), 'too-few', 'steps');

  assert.equal(Reflect.set(PLAN_LIMITS, 'summaryLength', 10_000_000), false);
  assert.equal(Reflect.defineProperty(PLAN_LIMITS, 'stepsMax', { value: 1000 }), false);
  for (const list of [PLAN_KEYS, STEP_KEYS, PATH_CODES] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
    assert.equal(Reflect.set(list, '0', 'changed'), false);
    assert.throws(() => (list as string[]).push('extra'), TypeError);
  }
  assert.ok(Object.isFrozen(PLAN_LIMITS));
  assert.equal(PLAN_KEYS[0], 'plan_schema_version');
  assert.equal(STEP_KEYS[0], 'title');
  assert.equal(PATH_CODES[0], 'empty');
  assert.equal(valid(base()).document.sha256, EXPECTED.P1);
});

/** An array proxy that counts every enumeration and descriptor read. */
function countingArray(length: number): { array: unknown[]; reads: () => number } {
  let reads = 0;
  const target: unknown[] = [];
  target.length = length;
  const array = new Proxy(target, {
    ownKeys: (t) => {
      reads += 1;
      return Reflect.ownKeys(t);
    },
    getOwnPropertyDescriptor: (t, key) => {
      reads += 1;
      return Reflect.getOwnPropertyDescriptor(t, key);
    },
  });
  return { array, reads: () => reads };
}

test('array count limits are enforced before enumeration or descriptor reads', () => {
  const cases: [string, number, string][] = [
    ['steps', PLAN_LIMITS.stepsMax + 1, 'too-many'],
    ['steps', 0, 'too-few'],
    ['intended_paths', 1_000_000, 'too-many'],
    ['acceptance_checks', 10_000_000, 'too-many'],
    ['open_questions', PLAN_LIMITS.openQuestionsMax + 1, 'too-many'],
  ];
  for (const [key, length, code] of cases) {
    const { array, reads } = countingArray(length);
    hasProblem(withField(key, array), code, key);
    assert.equal(reads(), 0, `${key}: no enumeration or descriptor read`);
  }
});

test('prose length is checked before the text is scanned', () => {
  const bidi = String.fromCharCode(0x202e);
  const huge = 'x'.repeat(5_000_000);
  // Over-limit text that also holds a forbidden character reports too-long.
  hasProblem(withField('summary', `${huge}${bidi}`), 'too-long', 'summary');
  hasProblem(
    withField('summary', `${'x'.repeat(PLAN_LIMITS.summaryLength)}\u0000`),
    'too-long',
    'summary',
  );
  hasProblem(
    withField('steps', [{ title: `${'t'.repeat(PLAN_LIMITS.titleLength)}${bidi}`, detail: 'D' }]),
    'too-long',
    'steps[0].title',
  );
  hasProblem(withField('steps', [{ title: 'T', detail: huge }]), 'too-long', 'steps[0].detail');
  hasProblem(withField('acceptance_checks', [huge]), 'too-long', 'acceptance_checks[0]');
  hasProblem(withField('open_questions', [huge]), 'too-long', 'open_questions[0]');
  // Whitespace-only over-limit text is too-long, not empty.
  hasProblem(
    withField('summary', ' '.repeat(PLAN_LIMITS.summaryLength + 1)),
    'too-long',
    'summary',
  );
});

test('a path that cannot fit 64 KiB is rejected before path checks', () => {
  assert.equal(MAX_PATH_UNITS, MAX_PLAN_BYTES - 2);
  // One unit over: rejected as too-long, even though it also holds an LF
  // that the section 9 check would report as control-character.
  const over = `${'a'.repeat(MAX_PATH_UNITS)}\n`;
  assert.equal(over.length, MAX_PATH_UNITS + 1);
  const found = problems(withField('intended_paths', [over]));
  assert.deepEqual(found, [{ code: 'too-long', at: 'intended_paths[0]' }]);
  hasProblem(
    withField('intended_paths', ['docs/ok.md', 'x'.repeat(10_000_000)]),
    'too-long',
    'intended_paths[1]',
  );
  // At the pre-check limit the entry reaches the path checks, and the exact
  // canonical byte limit still applies after serialization.
  const atLimit = problems(withField('intended_paths', ['a'.repeat(MAX_PATH_UNITS)]));
  assert.deepEqual(atLimit, [{ code: 'too-large', at: '' }]);
  const lfAtLimit = problems(withField('intended_paths', [`${'a'.repeat(MAX_PATH_UNITS - 1)}\n`]));
  assert.deepEqual(lfAtLimit, [{ code: 'control-character', at: 'intended_paths[0]' }]);
});

test('the non-whitespace rule applies to prose, not to path spelling', () => {
  // The section 9 contract accepts these paths; their spelling is kept.
  const spaced = valid(withField('intended_paths', [' ', 'docs/a b.md', ' lead.md', 'trail.md ']));
  assert.deepEqual(spaced.plan.intended_paths, [' ', 'docs/a b.md', ' lead.md', 'trail.md ']);
  // Path-specific character checks still apply.
  hasProblem(
    withField('intended_paths', [`docs/${String.fromCharCode(0x200e)}a.md`]),
    'forbidden-character',
    'intended_paths[0]',
  );
  hasProblem(
    withField('intended_paths', ['docs/a\tb.md']),
    'control-character',
    'intended_paths[0]',
  );
  // Prose still needs a non-whitespace character.
  hasProblem(withField('acceptance_checks', [' ']), 'empty', 'acceptance_checks[0]');
  hasProblem(withField('steps', [{ title: 'T', detail: '\n\n' }]), 'empty', 'steps[0].detail');
});

// ---------------------------------------------------------------------------
// Review 0023 regression: bounded diagnostics per object
// ---------------------------------------------------------------------------

function count(found: readonly PlanProblem[], code: string, at: string): number {
  return found.filter((p) => p.code === code && p.at === at).length;
}

test('unknown-key is reported at most once per enclosing object', () => {
  // Reproduced in review: 1,000 extra keys gave 1,000 identical diagnostics.
  const root = base();
  for (let i = 0; i < 1000; i++) {
    root[`extra_${String(i)}`] = i;
  }
  assert.deepEqual(problems(root), [{ code: 'unknown-key', at: '' }]);

  const steps = withField('steps', [
    { title: 'T', detail: 'D', a: 1, b: 2, c: 3 },
    { title: 'T', detail: 'D' },
    { title: 'T', detail: 'D', d: 4, e: 5 },
  ]);
  const found = problems(steps);
  assert.equal(count(found, 'unknown-key', 'steps[0]'), 1);
  assert.equal(count(found, 'unknown-key', 'steps[2]'), 1);
  assert.equal(found.length, 2);
});

test('unsupported-structure is reported at most once per object, getters unread', () => {
  let calls = 0;
  const getter = {
    enumerable: true,
    get: (): string => {
      calls += 1;
      return 'x';
    },
  };
  const root = base();
  delete root.summary;
  // Two accessors (one of them a schema key) and two hidden properties.
  Object.defineProperty(root, 'summary', getter);
  Object.defineProperty(root, 'extra_accessor', getter);
  Object.defineProperty(root, 'hidden_a', { value: 1, enumerable: false });
  Object.defineProperty(root, 'hidden_b', { value: 2, enumerable: false });
  // Plus several unknown keys in the same object.
  root.unknown_a = 1;
  root.unknown_b = 2;
  const found = problems(root);
  assert.equal(count(found, 'unsupported-structure', ''), 1);
  assert.equal(count(found, 'unknown-key', ''), 1);
  // Missing-field diagnostics are preserved: the accessor summary was not read.
  assert.equal(count(found, 'missing-key', 'summary'), 1);
  assert.equal(found.length, 3);
  assert.equal(calls, 0);

  const step: Mutable = { title: 'T' };
  Object.defineProperty(step, 'detail', getter);
  Object.defineProperty(step, 'other', getter);
  Object.defineProperty(step, 'hidden', { value: 1, enumerable: false });
  const inStep = problems(withField('steps', [step]));
  assert.equal(count(inStep, 'unsupported-structure', 'steps[0]'), 1);
  assert.equal(count(inStep, 'missing-key', 'steps[0].detail'), 1);
  assert.equal(calls, 0);
});
