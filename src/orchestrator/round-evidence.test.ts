/**
 * Unit tests for the round evidence contract (ADR-0014 section 3, high-risk
 * round gate). Golden instruction and evidence bytes are written by hand
 * from the documented wire format; digests are recomputed here with
 * `node:crypto` directly, and the changes-digest framing is rebuilt with
 * `Buffer` rather than the module's own encoder. All data is synthetic.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { canonicalize, type CanonicalJsonValue } from './canonical-json.ts';
import { acceptPlanText } from './plan-json.ts';
import {
  CHANGES_DIGEST_TAG,
  ROUND_EVIDENCE_LIMITS,
  ROUND_EVIDENCE_REASONS,
  computeChangesDigest,
  encodeRoundEvidence,
  encodeRoundInstructions,
  verifyRoundEvidence,
  verifyRoundInstructions,
  type InstructionSource,
  type RoundContext,
  type RoundEvidence,
  type RoundEvidenceReason,
} from './round-evidence.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RUN_ID = '20261201T000000Z-0000abcd';
const OTHER_RUN_ID = '20261201T000000Z-0000abce';
const TASK_DIGEST = '1'.repeat(64);
const PREVIOUS_DIGEST = '3'.repeat(64);
const REPAIR_PLAN_DIGEST = '4'.repeat(64);
const CHANGES = '5'.repeat(64);
const ROUND_DIGEST = '6'.repeat(64);

const PLAN_TEXT =
  '{"acceptance_checks":["npm test passes"],"behaviour_change":false,' +
  '"intended_paths":["src/a.ts"],"open_questions":[],"plan_schema_version":1,' +
  '"steps":[{"detail":"Add foo.","title":"Step 1"}],"summary":"Add foo."}';
const REPAIR_TEXT = 'Fix test bar.\n';

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function dec(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function sha(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const PLAN_DIGEST = sha(PLAN_TEXT);

const GOLDEN_ROUND_0 = String.raw`{"instructions":"{\"acceptance_checks\":[\"npm test passes\"],\"behaviour_change\":false,\"intended_paths\":[\"src/a.ts\"],\"open_questions\":[],\"plan_schema_version\":1,\"steps\":[{\"detail\":\"Add foo.\",\"title\":\"Step 1\"}],\"summary\":\"Add foo.\"}","kind":"plan","plan_digest":"${PLAN_DIGEST}","round":0,"run_id":"${RUN_ID}","schema":"round-instructions/v1","task_input_digest":"${TASK_DIGEST}"}`;

const GOLDEN_ROUND_1 = String.raw`{"instructions":"Fix test bar.\n","kind":"repair","plan_digest":"${REPAIR_PLAN_DIGEST}","previous_round_digest":"${PREVIOUS_DIGEST}","round":1,"run_id":"${RUN_ID}","schema":"round-instructions/v1","task_input_digest":"${TASK_DIGEST}"}`;

const GOLDEN_EVIDENCE = `{"changes_digest":"${CHANGES}","plan_digest":"${REPAIR_PLAN_DIGEST}","round":1,"round_digest":"${ROUND_DIGEST}","run_id":"${RUN_ID}","schema":"round-evidence/v1","task_input_digest":"${TASK_DIGEST}"}`;

function round0Context(overrides: Partial<RoundContext> = {}): RoundContext {
  return {
    runId: RUN_ID,
    round: 0,
    planDigest: PLAN_DIGEST,
    taskInputDigest: TASK_DIGEST,
    ...overrides,
  };
}

function planSource(planBytes: Uint8Array = enc(PLAN_TEXT)): InstructionSource {
  return { kind: 'plan', planBytes };
}

function repairContext(overrides: Partial<RoundContext> = {}): RoundContext {
  return {
    runId: RUN_ID,
    round: 1,
    planDigest: REPAIR_PLAN_DIGEST,
    taskInputDigest: TASK_DIGEST,
    ...overrides,
  };
}

function repairSource(
  repairBytes: Uint8Array = enc(REPAIR_TEXT),
  previousRoundDigest: string = PREVIOUS_DIGEST,
): InstructionSource {
  return { kind: 'repair', repairBytes, previousRoundDigest };
}

function evidence(overrides: Partial<RoundEvidence> = {}): RoundEvidence {
  return {
    runId: RUN_ID,
    round: 1,
    planDigest: REPAIR_PLAN_DIGEST,
    taskInputDigest: TASK_DIGEST,
    roundDigest: ROUND_DIGEST,
    changesDigest: CHANGES,
    ...overrides,
  };
}

const INVENTORY: readonly Record<string, unknown>[] = [
  {
    path: 'b.txt',
    classification: 'untracked',
    kind: 'file',
    mode: 0o644,
    size: 3,
    sha256: '2'.repeat(64),
  },
  {
    path: 'a.txt',
    classification: 'tracked',
    kind: 'file',
    mode: 0o644,
    size: 0,
    sha256: '1'.repeat(64),
  },
];

const INVENTORY_TEXT =
  `[{"classification":"tracked","kind":"file","mode":420,"path":"a.txt","sha256":"${'1'.repeat(64)}","size":0},` +
  `{"classification":"untracked","kind":"file","mode":420,"path":"b.txt","sha256":"${'2'.repeat(64)}","size":3}]`;

const DIFF = enc('--- a/b.txt\n+++ b/b.txt\n@@ -0,0 +1 @@\n+hi\n');

/** Independent framing: Buffer writes, not the module's DataView. */
function framedDigest(inventory: Uint8Array, diff: Uint8Array): string {
  const length = (n: number): Buffer => {
    const out = Buffer.alloc(8);
    out.writeUInt32BE(Math.floor(n / 2 ** 32), 0);
    out.writeUInt32BE(n % 2 ** 32, 4);
    return out;
  };
  return sha(
    Buffer.concat([
      Buffer.from(`${CHANGES_DIGEST_TAG}\0`, 'ascii'),
      length(inventory.length),
      inventory,
      length(diff.length),
      diff,
    ]),
  );
}

/** Canonical bytes of a hand-built record, for tampered but canonical inputs. */
function canonicalRecord(value: Record<string, CanonicalJsonValue>): Uint8Array {
  const result = canonicalize(value);
  assert.ok(result.ok);
  return result.document.bytes();
}

function parsedGolden(text: string): Record<string, CanonicalJsonValue> {
  return JSON.parse(text) as Record<string, CanonicalJsonValue>;
}

function assertFailure(result: { readonly ok: boolean }, reason: RoundEvidenceReason): void {
  assert.deepEqual(result, { ok: false, code: 'round_evidence_invalid', reason });
}

function okBytes(result: ReturnType<typeof encodeRoundInstructions>): Uint8Array {
  assert.ok(result.ok);
  return result.value.bytes();
}

// ---------------------------------------------------------------------------
// Fixture sanity
// ---------------------------------------------------------------------------

test('the plan fixture is the canonical form of a valid plan', () => {
  const accepted = acceptPlanText(PLAN_TEXT);
  assert.ok(accepted.ok);
  assert.equal(accepted.document.text, PLAN_TEXT);
  assert.equal(accepted.document.sha256, PLAN_DIGEST);
});

test('golden records are canonical, as written by hand', () => {
  for (const text of [GOLDEN_ROUND_0, GOLDEN_ROUND_1, GOLDEN_EVIDENCE]) {
    const result = canonicalize(parsedGolden(text));
    assert.ok(result.ok);
    assert.equal(result.document.text, text);
  }
});

// ---------------------------------------------------------------------------
// Round 0
// ---------------------------------------------------------------------------

test('round 0 encodes to the golden bytes, with no trailing LF', () => {
  const result = encodeRoundInstructions(round0Context(), planSource());
  assert.ok(result.ok);
  const bytes = result.value.bytes();
  assert.equal(dec(bytes), GOLDEN_ROUND_0);
  assert.equal(bytes[bytes.length - 1], 0x7d);
  assert.equal(result.value.byteLength, enc(GOLDEN_ROUND_0).length);
  assert.equal(
    result.value.digest,
    '14b355a28db148be5cea0fc12207704939504cb4011192fd0d02f8ffda8bf68f',
  );
});

test('round 0 golden bytes verify and give the round digest', () => {
  const result = verifyRoundInstructions(enc(GOLDEN_ROUND_0), round0Context(), planSource());
  assert.ok(result.ok);
  assert.equal(
    result.value.digest,
    '14b355a28db148be5cea0fc12207704939504cb4011192fd0d02f8ffda8bf68f',
  );
});

test('round 0 refuses plan bytes whose digest differs from the verified plan digest', () => {
  const changed = enc(PLAN_TEXT.replace('foo', 'fop'));
  assertFailure(
    encodeRoundInstructions(round0Context(), planSource(changed)),
    'plan_digest_mismatch',
  );
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_0), round0Context(), planSource(changed)),
    'plan_digest_mismatch',
  );
});

test('round 0 refuses plan bytes that match their digest but are not canonical', () => {
  const pretty = enc(`${PLAN_TEXT}\n`);
  assertFailure(
    encodeRoundInstructions(round0Context({ planDigest: sha(pretty) }), planSource(pretty)),
    'plan_not_canonical',
  );
  const invalid = enc('{}');
  assertFailure(
    encodeRoundInstructions(round0Context({ planDigest: sha(invalid) }), planSource(invalid)),
    'plan_not_canonical',
  );
});

test('round 0 refuses an oversized plan before hashing', () => {
  const big = new Uint8Array(64 * 1024 + 1);
  assertFailure(encodeRoundInstructions(round0Context(), planSource(big)), 'too_large');
});

// ---------------------------------------------------------------------------
// Repair rounds
// ---------------------------------------------------------------------------

test('round 1 encodes to the golden bytes and verifies', () => {
  const encoded = encodeRoundInstructions(repairContext(), repairSource());
  assert.ok(encoded.ok);
  assert.equal(dec(encoded.value.bytes()), GOLDEN_ROUND_1);
  assert.equal(
    encoded.value.digest,
    '899e13de304829e0342cfc42b2e484be70640255e0c937896f2c62932b2c9786',
  );
  const verified = verifyRoundInstructions(enc(GOLDEN_ROUND_1), repairContext(), repairSource());
  assert.ok(verified.ok);
  assert.equal(
    verified.value.digest,
    '899e13de304829e0342cfc42b2e484be70640255e0c937896f2c62932b2c9786',
  );
});

test('a repair round chains to the verified predecessor digest', () => {
  const round0 = encodeRoundInstructions(round0Context(), planSource());
  assert.ok(round0.ok);
  const context = repairContext({ planDigest: PLAN_DIGEST });
  const round1 = encodeRoundInstructions(context, repairSource(undefined, round0.value.digest));
  assert.ok(round1.ok);
  const fields = parsedGolden(dec(round1.value.bytes()));
  assert.equal(fields.previous_round_digest, round0.value.digest);
  const bytes = round1.value.bytes();
  const chained = repairSource(undefined, round0.value.digest);
  assert.ok(verifyRoundInstructions(bytes, context, chained).ok);
  assertFailure(
    verifyRoundInstructions(bytes, context, repairSource(undefined, PREVIOUS_DIGEST)),
    'previous_round_digest_mismatch',
  );
});

test('changed repair text is refused', () => {
  const changed = repairSource(enc('Fix test baz.\n'));
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_1), repairContext(), changed),
    'instructions_mismatch',
  );
});

test('empty and malformed repair text are refused', () => {
  assertFailure(
    encodeRoundInstructions(repairContext(), repairSource(new Uint8Array(0))),
    'repair_text_invalid',
  );
  assertFailure(
    encodeRoundInstructions(repairContext(), repairSource(new Uint8Array([0x46, 0xc3]))),
    'invalid_utf8',
  );
  assertFailure(
    encodeRoundInstructions(
      repairContext(),
      repairSource(new Uint8Array([0xef, 0xbb, 0xbf, 0x46])),
    ),
    'invalid_utf8',
  );
});

test('non-ASCII repair text is kept as UTF-8, not escaped', () => {
  const text = `Fix ${String.fromCharCode(0xe9)} ${String.fromCodePoint(0x1f600)}`;
  const result = encodeRoundInstructions(repairContext(), repairSource(enc(text)));
  assert.ok(result.ok);
  assert.ok(dec(result.value.bytes()).startsWith(`{"instructions":"${text}","kind":"repair"`));
});

// ---------------------------------------------------------------------------
// Context checks
// ---------------------------------------------------------------------------

test('the source kind must match the round', () => {
  assertFailure(encodeRoundInstructions(round0Context(), repairSource()), 'bad_context');
  assertFailure(encodeRoundInstructions(repairContext(), planSource()), 'bad_context');
});

test('an invalid expected context is refused', () => {
  const cases: unknown[] = [
    round0Context({ runId: 'run-1' }),
    repairContext({ round: 3 }),
    repairContext({ round: -1 }),
    repairContext({ round: 1.5 }),
    repairContext({ planDigest: 'A'.repeat(64) }),
    repairContext({ taskInputDigest: '1'.repeat(63) }),
    null,
    [],
  ];
  for (const context of cases) {
    assertFailure(encodeRoundInstructions(context as RoundContext, repairSource()), 'bad_context');
  }
  assertFailure(
    encodeRoundInstructions(repairContext(), repairSource(undefined, 'f'.repeat(40))),
    'bad_context',
  );
});

test('a context accessor is refused without being called', () => {
  let called = false;
  const context = repairContext();
  Object.defineProperty(context, 'runId', {
    enumerable: true,
    get: () => {
      called = true;
      return RUN_ID;
    },
  });
  assertFailure(encodeRoundInstructions(context, repairSource()), 'bad_context');
  assert.equal(called, false);
});

test('the record is checked against the expected run and pending round', () => {
  const otherRun = round0Context({ runId: OTHER_RUN_ID });
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_0), otherRun, planSource()),
    'run_id_mismatch',
  );
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_1), repairContext({ round: 2 }), repairSource()),
    'round_mismatch',
  );
  const otherPlan = repairContext({ planDigest: '7'.repeat(64) });
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_1), otherPlan, repairSource()),
    'plan_digest_mismatch',
  );
  assertFailure(
    verifyRoundInstructions(
      enc(GOLDEN_ROUND_1),
      repairContext({ taskInputDigest: '7'.repeat(64) }),
      repairSource(),
    ),
    'task_input_digest_mismatch',
  );
});

test('a canonical record whose kind does not match its round is refused', () => {
  const fields = parsedGolden(GOLDEN_ROUND_1);
  delete fields.previous_round_digest;
  fields.kind = 'plan';
  assertFailure(
    verifyRoundInstructions(canonicalRecord(fields), repairContext(), repairSource()),
    'kind_mismatch',
  );
});

// ---------------------------------------------------------------------------
// Record form
// ---------------------------------------------------------------------------

test('noncanonical instruction bytes are refused', () => {
  const swapped = GOLDEN_ROUND_1.replace(
    '{"instructions":"Fix test bar.\\n","kind":"repair",',
    '{"kind":"repair","instructions":"Fix test bar.\\n",',
  );
  const cases = [
    `${GOLDEN_ROUND_1}\n`,
    ` ${GOLDEN_ROUND_1}`,
    swapped,
    GOLDEN_ROUND_1.replace('"Fix', '"\\u0046ix'),
    GOLDEN_ROUND_1.replace('"round":1', '"round":1.0'),
  ];
  for (const text of cases) {
    assert.notEqual(text, GOLDEN_ROUND_1);
    const result = verifyRoundInstructions(enc(text), repairContext(), repairSource());
    assertFailure(result, 'noncanonical');
  }
});

test('malformed and wrongly shaped instruction records are refused', () => {
  const malformed = [
    'not json',
    GOLDEN_ROUND_1.replace('"kind":"repair"', '"kind":"repair","kind":"repair"'),
    '',
  ];
  for (const text of malformed) {
    assertFailure(verifyRoundInstructions(enc(text), repairContext(), repairSource()), 'malformed');
  }
  const shapes = [
    '[]',
    GOLDEN_ROUND_1.replace('round-instructions/v1', 'round-instructions/v2'),
    GOLDEN_ROUND_1.replace('"kind":"repair"', '"kind":"other"'),
    GOLDEN_ROUND_1.replace('"round":1', '"round":"1"'),
    GOLDEN_ROUND_1.replace('{"instructions"', '{"extra":1,"instructions"'),
  ];
  for (const text of shapes) {
    assertFailure(verifyRoundInstructions(enc(text), repairContext(), repairSource()), 'bad_shape');
  }
});

test('malformed UTF-8 in an instruction record is refused', () => {
  const golden = enc(GOLDEN_ROUND_1);
  const withByte = (index: number, byte: number): Uint8Array => {
    const out = golden.slice();
    out[index] = byte;
    return out;
  };
  const cases = [
    withByte(20, 0xff),
    withByte(20, 0xc0),
    new Uint8Array([0xef, 0xbb, 0xbf, ...golden]),
    new Uint8Array([...golden.subarray(0, 20), 0xe2, 0x82, ...golden.subarray(20)]),
  ];
  for (const bytes of cases) {
    assertFailure(verifyRoundInstructions(bytes, repairContext(), repairSource()), 'invalid_utf8');
  }
});

test('non-byte inputs are refused', () => {
  const text = GOLDEN_ROUND_1 as unknown as Uint8Array;
  assertFailure(verifyRoundInstructions(text, repairContext(), repairSource()), 'invalid_input');
  assertFailure(
    encodeRoundInstructions(repairContext(), repairSource(REPAIR_TEXT as unknown as Uint8Array)),
    'invalid_input',
  );
});

// ---------------------------------------------------------------------------
// Size bounds
// ---------------------------------------------------------------------------

test('the instruction limit is inclusive and checked before decoding', () => {
  const size = enc(GOLDEN_ROUND_1).length;
  const at = { maxInstructionBytes: size };
  const under = { maxInstructionBytes: size - 1 };
  assert.ok(verifyRoundInstructions(enc(GOLDEN_ROUND_1), repairContext(), repairSource(), at).ok);
  assert.ok(encodeRoundInstructions(repairContext(), repairSource(), at).ok);
  assertFailure(
    verifyRoundInstructions(enc(GOLDEN_ROUND_1), repairContext(), repairSource(), under),
    'too_large',
  );
  assertFailure(encodeRoundInstructions(repairContext(), repairSource(), under), 'too_large');

  const max = ROUND_EVIDENCE_LIMITS.maxInstructionBytes;
  assert.equal(max, 256 * 1024);
  // Invalid UTF-8 one byte over the limit: size is refused before decoding.
  assertFailure(
    verifyRoundInstructions(new Uint8Array(max + 1).fill(0xff), repairContext(), repairSource()),
    'too_large',
  );
  // Exactly at the limit, decoding is reached.
  assertFailure(
    verifyRoundInstructions(new Uint8Array(max).fill(0xff), repairContext(), repairSource()),
    'invalid_utf8',
  );
});

test('the repair text limit is inclusive and the default fits the worst-case escape', () => {
  const max = ROUND_EVIDENCE_LIMITS.maxRepairTextBytes;
  assert.equal(max, 32 * 1024);
  const worst = new Uint8Array(max).fill(0x01); // each becomes \u0001
  const result = encodeRoundInstructions(repairContext(), repairSource(worst));
  assert.ok(result.ok);
  assert.ok(result.value.byteLength > 6 * max);
  assert.ok(result.value.byteLength <= ROUND_EVIDENCE_LIMITS.maxInstructionBytes);
  assertFailure(
    encodeRoundInstructions(repairContext(), repairSource(new Uint8Array(max + 1).fill(0x41))),
    'too_large',
  );
  const text = enc(REPAIR_TEXT);
  const at = { maxRepairTextBytes: text.length };
  const under = { maxRepairTextBytes: text.length - 1 };
  assert.ok(encodeRoundInstructions(repairContext(), repairSource(text), at).ok);
  assertFailure(encodeRoundInstructions(repairContext(), repairSource(text), under), 'too_large');
});

test('injected limits may only lower the defaults', () => {
  assert.throws(
    () => encodeRoundInstructions(repairContext(), repairSource(), { maxEvidenceBytes: 4097 }),
    RangeError,
  );
  assert.throws(
    () => encodeRoundInstructions(repairContext(), repairSource(), { maxDiffBytes: -1 }),
    RangeError,
  );
});

// ---------------------------------------------------------------------------
// Changes digest
// ---------------------------------------------------------------------------

test('the changes digest frames the canonical inventory and the diff', () => {
  const result = computeChangesDigest(INVENTORY, DIFF);
  assert.ok(result.ok);
  assert.equal(dec(result.value.inventoryBytes()), INVENTORY_TEXT);
  assert.equal(result.value.inventoryByteLength, enc(INVENTORY_TEXT).length);
  assert.equal(result.value.digest, framedDigest(enc(INVENTORY_TEXT), DIFF));
  assert.equal(
    result.value.digest,
    '4382a900203df86e0d093e24e1c0476180e458a8046b40aa74eb2cd19d0a06dc',
  );
  // Not the unframed concatenation.
  const naive = sha(Buffer.concat([Buffer.from(CHANGES_DIGEST_TAG), enc(INVENTORY_TEXT), DIFF]));
  assert.notEqual(result.value.digest, naive);
});

test('the changes digest preimage for an empty inventory and empty diff', () => {
  const preimage = new Uint8Array([
    ...enc('orchestrator-changes-digest/v1'),
    0x00,
    ...[0, 0, 0, 0, 0, 0, 0, 2],
    0x5b,
    0x5d,
    ...[0, 0, 0, 0, 0, 0, 0, 0],
  ]);
  assert.equal(preimage.length, 49);
  const result = computeChangesDigest([], new Uint8Array(0));
  assert.ok(result.ok);
  assert.equal(result.value.digest, sha(preimage));
});

test('an empty diff is valid and differs from a non-empty diff', () => {
  const empty = computeChangesDigest(INVENTORY, new Uint8Array(0));
  const full = computeChangesDigest(INVENTORY, DIFF);
  assert.ok(empty.ok && full.ok);
  assert.equal(empty.value.digest, framedDigest(enc(INVENTORY_TEXT), new Uint8Array(0)));
  assert.notEqual(empty.value.digest, full.value.digest);
});

test('the changes digest ignores supplied order and treats the diff as opaque bytes', () => {
  const forward = computeChangesDigest(INVENTORY, DIFF);
  const reversed = computeChangesDigest([...INVENTORY].reverse(), DIFF);
  assert.ok(forward.ok && reversed.ok);
  assert.equal(forward.value.digest, reversed.value.digest);
  const binary = new Uint8Array([0xff, 0xfe, 0x00, 0xc0]);
  const opaque = computeChangesDigest(INVENTORY, binary);
  assert.ok(opaque.ok);
  assert.equal(opaque.value.digest, framedDigest(enc(INVENTORY_TEXT), binary));
});

test('a changed diff byte or inventory field changes the digest', () => {
  const base = computeChangesDigest(INVENTORY, DIFF);
  assert.ok(base.ok);
  const flipped = DIFF.slice();
  flipped[0] = 0x2b;
  const diffChanged = computeChangesDigest(INVENTORY, flipped);
  const [first, second] = INVENTORY;
  const modeChanged = computeChangesDigest([{ ...first, mode: 0o755 }, second], DIFF);
  assert.ok(diffChanged.ok && modeChanged.ok);
  assert.notEqual(diffChanged.value.digest, base.value.digest);
  assert.notEqual(modeChanged.value.digest, base.value.digest);
});

test('an invalid inventory or diff input is refused', () => {
  assertFailure(computeChangesDigest([{ path: '../x' }], DIFF), 'inventory_invalid');
  assertFailure(computeChangesDigest('not an array', DIFF), 'inventory_invalid');
  assertFailure(computeChangesDigest(INVENTORY, 'diff' as unknown as Uint8Array), 'invalid_input');
});

test('the diff and inventory limits are inclusive', () => {
  const diffAt = { maxDiffBytes: DIFF.length };
  const diffUnder = { maxDiffBytes: DIFF.length - 1 };
  assert.ok(computeChangesDigest(INVENTORY, DIFF, diffAt).ok);
  assertFailure(computeChangesDigest(INVENTORY, DIFF, diffUnder), 'too_large');
  // The diff is size-checked before the inventory is validated.
  assertFailure(computeChangesDigest('not an array', DIFF, { maxDiffBytes: 0 }), 'too_large');
  const size = enc(INVENTORY_TEXT).length;
  assert.ok(computeChangesDigest(INVENTORY, DIFF, { maxInventoryBytes: size }).ok);
  const inventoryUnder = { maxInventoryBytes: size - 1 };
  assertFailure(computeChangesDigest(INVENTORY, DIFF, inventoryUnder), 'too_large');
});

// ---------------------------------------------------------------------------
// Evidence record
// ---------------------------------------------------------------------------

test('evidence encodes to the golden bytes and verifies', () => {
  const encoded = encodeRoundEvidence(evidence());
  assert.ok(encoded.ok);
  assert.equal(dec(encoded.value.bytes()), GOLDEN_EVIDENCE);
  assert.equal(encoded.value.digest, sha(GOLDEN_EVIDENCE));
  const verified = verifyRoundEvidence(enc(GOLDEN_EVIDENCE), evidence());
  assert.ok(verified.ok);
  assert.deepEqual({ ...verified.evidence }, evidence());
  assert.ok(Object.isFrozen(verified.evidence));
});

test('evidence binds digests computed by this module end to end', () => {
  const instructions = encodeRoundInstructions(round0Context(), planSource());
  const changes = computeChangesDigest(INVENTORY, new Uint8Array(0));
  assert.ok(instructions.ok && changes.ok);
  const expected: RoundEvidence = {
    ...round0Context(),
    roundDigest: instructions.value.digest,
    changesDigest: changes.value.digest,
  };
  const record = encodeRoundEvidence(expected);
  assert.ok(record.ok);
  assert.ok(verifyRoundEvidence(record.value.bytes(), expected).ok);
});

test('each evidence field mismatch has its own reason', () => {
  const bytes = enc(GOLDEN_EVIDENCE);
  const other = '7'.repeat(64);
  const cases: [Partial<RoundEvidence>, RoundEvidenceReason][] = [
    [{ runId: OTHER_RUN_ID }, 'run_id_mismatch'],
    [{ round: 2 }, 'round_mismatch'],
    [{ planDigest: other }, 'plan_digest_mismatch'],
    [{ taskInputDigest: other }, 'task_input_digest_mismatch'],
    [{ roundDigest: other }, 'round_digest_mismatch'],
    [{ changesDigest: other }, 'changes_digest_mismatch'],
  ];
  for (const [overrides, reason] of cases) {
    assertFailure(verifyRoundEvidence(bytes, evidence(overrides)), reason);
  }
});

test('noncanonical, malformed and wrongly shaped evidence is refused', () => {
  const check = (text: string, reason: RoundEvidenceReason): void => {
    assertFailure(verifyRoundEvidence(enc(text), evidence()), reason);
  };
  check(`${GOLDEN_EVIDENCE}\n`, 'noncanonical');
  check(GOLDEN_EVIDENCE.replace('"round":1,', '"round": 1,'), 'noncanonical');
  check('{', 'malformed');
  check(GOLDEN_EVIDENCE.replace('round-evidence/v1', 'round-evidence/v2'), 'bad_shape');
  check(GOLDEN_EVIDENCE.replace(`"changes_digest":"${CHANGES}",`, ''), 'bad_shape');
  check(GOLDEN_EVIDENCE.replace('"round":1', '"round":true'), 'bad_shape');
  const bad = enc(GOLDEN_EVIDENCE);
  bad[5] = 0xff;
  assertFailure(verifyRoundEvidence(bad, evidence()), 'invalid_utf8');
  assertFailure(
    verifyRoundEvidence(enc(GOLDEN_EVIDENCE), evidence({ changesDigest: 'x' })),
    'bad_context',
  );
});

test('the evidence limit is inclusive and checked before decoding', () => {
  const size = enc(GOLDEN_EVIDENCE).length;
  assert.ok(verifyRoundEvidence(enc(GOLDEN_EVIDENCE), evidence(), { maxEvidenceBytes: size }).ok);
  assertFailure(
    verifyRoundEvidence(enc(GOLDEN_EVIDENCE), evidence(), { maxEvidenceBytes: size - 1 }),
    'too_large',
  );
  assertFailure(encodeRoundEvidence(evidence(), { maxEvidenceBytes: size - 1 }), 'too_large');
  const max = ROUND_EVIDENCE_LIMITS.maxEvidenceBytes;
  assert.equal(max, 4 * 1024);
  assertFailure(verifyRoundEvidence(new Uint8Array(max + 1).fill(0xff), evidence()), 'too_large');
  assertFailure(verifyRoundEvidence(new Uint8Array(max).fill(0xff), evidence()), 'invalid_utf8');
});

// ---------------------------------------------------------------------------
// Ownership and failures
// ---------------------------------------------------------------------------

test('returned bytes are fresh copies', () => {
  const result = encodeRoundInstructions(repairContext(), repairSource());
  const first = okBytes(result);
  first.fill(0);
  assert.equal(dec(okBytes(result)), GOLDEN_ROUND_1);
  const changes = computeChangesDigest(INVENTORY, DIFF);
  assert.ok(changes.ok);
  changes.value.inventoryBytes().fill(0);
  assert.equal(dec(changes.value.inventoryBytes()), INVENTORY_TEXT);
  assert.ok(result.ok);
  assert.ok(Object.isFrozen(result.value));
});

test('supplied bytes are copied on entry, including Buffer views', () => {
  const plan = enc(PLAN_TEXT);
  const encoded = encodeRoundInstructions(round0Context(), planSource(plan));
  plan.fill(0x20);
  assert.equal(dec(okBytes(encoded)), GOLDEN_ROUND_0);

  const backing = Buffer.from(`xx${GOLDEN_ROUND_1}yy`);
  const view = backing.subarray(2, backing.length - 2);
  const verified = verifyRoundInstructions(view, repairContext(), repairSource());
  backing.fill(0x20);
  assert.equal(dec(okBytes(verified)), GOLDEN_ROUND_1);

  const evidenceBytes = enc(GOLDEN_EVIDENCE);
  const checked = verifyRoundEvidence(evidenceBytes, evidence());
  evidenceBytes.fill(0x20);
  assert.ok(checked.ok);
  assert.equal(dec(checked.value.bytes()), GOLDEN_EVIDENCE);
});

test('failures carry only the fixed code and reason, never input text', () => {
  const marker = 'SECRET-MARKER-0097';
  const tampered = GOLDEN_ROUND_1.replace('Fix test bar.', marker);
  const result = verifyRoundInstructions(enc(tampered), repairContext(), repairSource());
  assert.equal(result.ok, false);
  assert.deepEqual(Object.keys(result).sort(), ['code', 'ok', 'reason']);
  assert.ok(!JSON.stringify(result).includes(marker));
  assert.ok(Object.isFrozen(result));
  if (!result.ok) {
    assert.ok(ROUND_EVIDENCE_REASONS.includes(result.reason));
  }
});
