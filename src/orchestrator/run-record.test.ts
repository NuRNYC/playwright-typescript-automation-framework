/**
 * Unit tests for run-record verification and encoding (ADR-0014 section 3,
 * Phase 1 slice 8). The exact fixtures and their hashes were computed
 * independently (Python hashlib and `shasum -a 256`). Other chains are built
 * here with a test-local canonical serializer and `node:crypto`, not with
 * the module under test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { checkRoundStart, decidePlanApproval } from './approval-binding.ts';
import { claudeTotals, openAiTotals } from './budget-ledger.ts';
import {
  BUDGET_EVENT_TYPES,
  replayBudgetEvents,
  type BudgetRecord,
  type OpenAiInputs,
} from './budget-record.ts';
import { RUN_EVENT_TYPES } from './lifecycle.ts';
import {
  BUDGET_EVENT_SCHEMA_VERSION,
  BUDGET_STATE_MATRIX,
  ENCODE_REFUSALS,
  EVENT_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSIONS,
  RUN_RECORD_LIMITS,
  RUN_RECORD_REASONS,
  STATE_SCHEMA_VERSION,
  ZERO_HASH,
  bindingFor,
  budgetEvidenceFor,
  encodeGenesis,
  encodeNext,
  eventSchemaVersionFor,
  recordedRunFor,
  verifyRunRecord,
  type EncodeResult,
  type GenesisOptions,
  type RecordEvent,
  type RunGenesis,
  type VerifiedRun,
} from './run-record.ts';

// ---------------------------------------------------------------------------
// Exact fixtures (0043) and independently computed constants
// ---------------------------------------------------------------------------

const RUN_ID = '20261130T122332Z-3fa9c1d2';
const OTHER_RUN_ID = '20261201T080000Z-0badc0de';
const TASK_DIGEST = '1'.repeat(64);
const PLAN_DIGEST = '2'.repeat(64);
const BASE = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const TASK_PATH = '/vault/tasks/approval-task.md';

const L0 =
  '{"at":"2026-11-30T12:23:32Z","event_schema_version":1,"payload":{"base_commit":"8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8","max_repair_rounds":2,"risk":"normal","run_id":"20261130T122332Z-3fa9c1d2","task_id":"approval-task","task_input_digest":"1111111111111111111111111111111111111111111111111111111111111111","task_path":"/vault/tasks/approval-task.md"},"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","seq":0,"type":"run_created"}';
const L1 =
  '{"at":"2026-11-30T12:25:00Z","event_schema_version":1,"payload":{"plan_digest":"2222222222222222222222222222222222222222222222222222222222222222"},"prev_hash":"fb7dbd5322ae4ed147cc61566acb6a8b6925b92e877e5eeac7304c7573446a67","seq":1,"type":"plan_ready"}';
const L2 =
  '{"at":"2026-11-30T12:30:00Z","event_schema_version":1,"payload":{"base_commit":"8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8","plan_digest":"2222222222222222222222222222222222222222222222222222222222222222","run_id":"20261130T122332Z-3fa9c1d2","task_input_digest":"1111111111111111111111111111111111111111111111111111111111111111","task_path":"/vault/tasks/approval-task.md"},"prev_hash":"5f57d3752303dc21245f62ff370a13c75f94be93151bfc30c616cf4563c197c5","seq":2,"type":"plan_approved"}';
const STATE =
  '{"anchor":{"hash":"69ede150f80e3775823d543ea27245daf3e2b96aad545ce47dd44566b1da32f9","seq":2},"position":{"max_repair_rounds":2,"risk":"normal","round":0,"state":"plan_approved"},"run_id":"20261130T122332Z-3fa9c1d2","state_schema_version":1}';

const H0 = 'fb7dbd5322ae4ed147cc61566acb6a8b6925b92e877e5eeac7304c7573446a67';
const H1 = '5f57d3752303dc21245f62ff370a13c75f94be93151bfc30c616cf4563c197c5';
const H2 = '69ede150f80e3775823d543ea27245daf3e2b96aad545ce47dd44566b1da32f9';
const EVENTS_SHA256 = '6aac68df1a512d2d8f6a37ce30b260a7286a077ab5ca17cec5111dc46ef361c0';
const STATE_SHA256 = 'f54850c41e60d5a1fef2069dec3682d88d99a5d6bb6a6d29c3af278886c1598d';

const GENESIS: RunGenesis = Object.freeze({
  runId: RUN_ID,
  taskId: 'approval-task',
  taskPath: TASK_PATH,
  taskInputDigest: TASK_DIGEST,
  baseCommit: BASE,
  risk: 'normal',
  maxRepairRounds: 2,
});
const BINDING = Object.freeze({
  runId: RUN_ID,
  taskPath: TASK_PATH,
  taskInputDigest: TASK_DIGEST,
  planDigest: PLAN_DIGEST,
  baseCommit: BASE,
});

const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
const sha = (text: string | Uint8Array): string => createHash('sha256').update(text).digest('hex');
const log = (...lines: string[]): Uint8Array => enc(lines.map((l) => `${l}\n`).join(''));

// ---------------------------------------------------------------------------
// Test-local chain builder (independent of the module)
// ---------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Sorted-key JSON; equal to RFC 8785 for ASCII strings and safe integers. */
function canon(value: Json): string {
  if (Array.isArray(value)) {
    return `[${value.map(canon).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(value[k] ?? null)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

interface Step {
  type: string;
  payload: { [key: string]: Json };
  at?: string;
}

function genesisPayload(runId = RUN_ID, risk = 'normal', max = 2): { [key: string]: Json } {
  return {
    base_commit: BASE,
    max_repair_rounds: max,
    risk,
    run_id: runId,
    task_id: 'approval-task',
    task_input_digest: TASK_DIGEST,
    task_path: TASK_PATH,
  };
}

function bindingPayload(runId = RUN_ID): { [key: string]: Json } {
  return {
    base_commit: BASE,
    plan_digest: PLAN_DIGEST,
    run_id: runId,
    task_input_digest: TASK_DIGEST,
    task_path: TASK_PATH,
  };
}

/** Lines with correct `seq` and `prev_hash`, and their hashes. */
function chain(steps: readonly Step[], version = 1): { lines: string[]; hashes: string[] } {
  const lines: string[] = [];
  const hashes: string[] = [];
  steps.forEach((step, seq) => {
    const line = canon({
      at: step.at ?? '2026-11-30T12:00:00Z',
      event_schema_version: version,
      payload: step.payload,
      prev_hash: seq === 0 ? ZERO_HASH : (hashes[seq - 1] ?? ''),
      seq,
      type: step.type,
    });
    lines.push(line);
    hashes.push(sha(line));
  });
  return { lines, hashes };
}

function stateText(
  runId: string,
  seq: number,
  hash: string,
  position: { state: string; round: number; risk?: string; max?: number },
): string {
  return canon({
    anchor: { hash, seq },
    position: {
      max_repair_rounds: position.max ?? 2,
      risk: position.risk ?? 'normal',
      round: position.round,
      state: position.state,
    },
    run_id: runId,
    state_schema_version: 1,
  });
}

const S = {
  genesis: (runId = RUN_ID, risk = 'normal', max = 2): Step => ({
    type: 'run_created',
    payload: genesisPayload(runId, risk, max),
  }),
  planReady: (digest = PLAN_DIGEST): Step => ({
    type: 'plan_ready',
    payload: { plan_digest: digest },
  }),
  approved: (runId = RUN_ID): Step => ({ type: 'plan_approved', payload: bindingPayload(runId) }),
  bare: (type: string): Step => ({ type, payload: {} }),
  round: (round: number): Step => ({ type: 'round_approved', payload: { round } }),
};

function verdict(
  lines: readonly string[],
  state: string | undefined,
  expected = RUN_ID,
): ReturnType<typeof verifyRunRecord> {
  return verifyRunRecord(expected, log(...lines), state === undefined ? undefined : enc(state));
}

function reason(lines: readonly string[], state: string | undefined, expected = RUN_ID): string {
  const v = verdict(lines, state, expected);
  assert.equal(v.ok, false, 'expected a refusal');
  return v.ok ? '' : v.reason;
}

// ---------------------------------------------------------------------------
// Valid records
// ---------------------------------------------------------------------------

test('the exact fixtures verify with the independently computed hashes', () => {
  assert.equal(sha(L0), H0);
  assert.equal(sha(L1), H1);
  assert.equal(sha(L2), H2);
  assert.equal(sha(log(L0, L1, L2)), EVENTS_SHA256);
  assert.equal(sha(STATE), STATE_SHA256);
  assert.equal(log(L0, L1, L2).length, 1202);
  assert.equal(enc(STATE).length, 241);

  const v = verdict([L0, L1, L2], STATE);
  assert.ok(v.ok);
  const run = v.run;
  assert.deepEqual(run.anchor, { seq: 2, hash: H2 });
  assert.equal(run.eventCount, 3);
  assert.equal(run.logBytes, 1202);
  assert.deepEqual(run.position, {
    state: 'plan_approved',
    round: 0,
    risk: 'normal',
    maxRepairRounds: 2,
  });
  assert.deepEqual(run.genesis, GENESIS);
  assert.equal(run.planDigest, PLAN_DIGEST);
  assert.deepEqual(run.binding, BINDING);
  assert.deepEqual(run.replayedRoundApprovals, []);
  for (const part of [
    run,
    run.genesis,
    run.position,
    run.anchor,
    run.binding,
    run.replayedRoundApprovals,
  ]) {
    assert.ok(Object.isFrozen(part));
  }
});

test('genesis-only and awaiting-approval prefixes verify', () => {
  const genesisOnly = verdict([L0], stateText(RUN_ID, 0, H0, { state: 'planning', round: 0 }));
  assert.ok(genesisOnly.ok);
  assert.equal(genesisOnly.run.planDigest, undefined);
  assert.equal(genesisOnly.run.binding, undefined);
  assert.equal(recordedRunFor(genesisOnly.run), undefined);
  assert.equal(bindingFor(genesisOnly.run), undefined);

  const waiting = verdict(
    [L0, L1],
    stateText(RUN_ID, 1, H1, { state: 'awaiting_plan_approval', round: 0 }),
  );
  assert.ok(waiting.ok);
  assert.equal(waiting.run.binding, undefined);
});

test('a high-risk replay checks round order only', () => {
  const steps = [
    S.genesis(RUN_ID, 'high', 1),
    S.planReady(),
    S.approved(),
    S.bare('start_round'),
    S.round(0),
    S.bare('implementation_finished'),
    S.bare('verification_passed'),
    S.bare('changes_requested'),
    S.round(1),
  ];
  const { lines, hashes } = chain(steps);
  const ok = verdict(
    lines,
    stateText(RUN_ID, 8, hashes[8] ?? '', {
      state: 'implementing',
      round: 1,
      risk: 'high',
      max: 1,
    }),
  );
  assert.ok(ok.ok);
  assert.deepEqual(ok.run.replayedRoundApprovals, [0, 1]);
  // A wrong round in the log is an illegal transition.
  const wrong = chain([...steps.slice(0, 4), S.round(1)]);
  assert.equal(reason(wrong.lines, undefined), 'illegal_transition');
  // A replayed approval after its round started is illegal too.
  const replay = chain([...steps.slice(0, 5), S.round(0)]);
  assert.equal(reason(replay.lines, undefined), 'illegal_transition');
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

test('genesis rules', () => {
  assert.equal(reason([], undefined), 'bad_genesis');
  const notGenesis = chain([S.planReady()]);
  assert.equal(reason(notGenesis.lines, undefined), 'bad_genesis');
  // Event 0 with seq 1, or a non-zero previous hash.
  assert.equal(reason([L0.replace('"seq":0', '"seq":1')], undefined), 'bad_genesis');
  assert.equal(reason([L0.replace(ZERO_HASH, H1)], undefined), 'bad_genesis');
  // A second genesis later in a self-consistent chain.
  const twice = chain([S.genesis(), S.genesis()]);
  assert.equal(reason(twice.lines, undefined), 'bad_genesis');
  // Malformed genesis payloads.
  for (const payload of [
    { ...genesisPayload(), run_id: 'run-1' },
    { ...genesisPayload(), risk: 'low' },
    { ...genesisPayload(), max_repair_rounds: 3 },
    { ...genesisPayload(), task_input_digest: TASK_DIGEST.slice(1) },
    { ...genesisPayload(), base_commit: BASE.toUpperCase() },
    { ...genesisPayload(), task_path: 'tasks/relative.md' },
    { ...genesisPayload(), extra: 1 },
  ]) {
    const bad = chain([{ type: 'run_created', payload }]);
    assert.equal(reason(bad.lines, undefined), 'bad_genesis', JSON.stringify(payload));
  }
});

test('the expected run id must match genesis and state (self-consistent pair)', () => {
  assert.equal(reason([L0, L1, L2], STATE, OTHER_RUN_ID), 'run_id_mismatch');
  // A fully consistent record for another run.
  const other = chain([S.genesis(OTHER_RUN_ID), S.planReady(), S.approved(OTHER_RUN_ID)]);
  const otherState = stateText(OTHER_RUN_ID, 2, other.hashes[2] ?? '', {
    state: 'plan_approved',
    round: 0,
  });
  assert.equal(verdict(other.lines, otherState, OTHER_RUN_ID).ok, true);
  assert.equal(reason(other.lines, otherState, RUN_ID), 'run_id_mismatch');
  // The fixture log with a state written for another run.
  const swapped = stateText(OTHER_RUN_ID, 2, H2, { state: 'plan_approved', round: 0 });
  assert.equal(reason([L0, L1, L2], swapped), 'run_id_mismatch');
});

test('sequence and previous-hash checks', () => {
  const gap = chain([S.genesis(), S.planReady()]).lines;
  assert.equal(
    reason([L0, (gap[1] ?? '').replace('"seq":1', '"seq":2')], undefined),
    'sequence_mismatch',
  );
  assert.equal(reason([L0, L1, L1], undefined), 'sequence_mismatch');
  assert.equal(reason([L0, L2, L1], undefined), 'sequence_mismatch');
  assert.equal(reason([L0, L2], undefined), 'sequence_mismatch');
  // A changed middle event breaks the next event's previous hash.
  const changedMiddle = L1.replace(PLAN_DIGEST, '3'.repeat(64));
  assert.equal(reason([L0, changedMiddle, L2], STATE), 'prev_hash_mismatch');
});

test('the anchor detects a missing, changed or extra final event', () => {
  assert.equal(reason([L0, L1], STATE), 'anchor_mismatch');
  const changedFinal = L2.replace('12:30:00Z', '12:31:00Z');
  assert.equal(reason([L0, L1, changedFinal], STATE), 'anchor_mismatch');
  const third = canon({
    at: '2026-11-30T12:40:00Z',
    event_schema_version: 1,
    payload: {},
    prev_hash: H2,
    seq: 3,
    type: 'start_round',
  });
  assert.equal(reason([L0, L1, L2, third], STATE), 'anchor_mismatch');
  assert.equal(reason([L0, L1, L2], STATE.replace(H2, H1)), 'anchor_mismatch');
  assert.equal(reason([L0, L1, L2], STATE.replace('"seq":2', '"seq":1')), 'anchor_mismatch');
});

test('documented limit: a truncated log with a rewritten anchor verifies', () => {
  // Same-user rewriting of both files is not detectable (ADR-0014 section 3).
  const rewritten = stateText(RUN_ID, 1, H1, { state: 'awaiting_plan_approval', round: 0 });
  const v = verdict([L0, L1], rewritten);
  assert.ok(v.ok, 'accepted: this is the known limitation, not a defect');
  assert.equal(v.run.eventCount, 2);
});

test('framing, encoding and canonical form', () => {
  assert.deepEqual(verifyRunRecord(RUN_ID, enc(`${L0}\n${L1}`), enc(STATE)), {
    ok: false,
    code: 'run_record_inconsistent',
    reason: 'torn_line',
  });
  assert.equal(
    (verifyRunRecord(RUN_ID, enc(`${L0}\n\n${L1}\n`), undefined) as { reason: string }).reason,
    'malformed_line',
  );
  assert.equal(
    (verifyRunRecord(RUN_ID, enc(`${L0}\r\n${L1}\r\n`), undefined) as { reason: string }).reason,
    'malformed_line',
  );
  assert.equal(reason([L0, L1.replace('"seq":1', '"seq": 1')], undefined), 'not_canonical');
  assert.equal(
    reason(
      [
        L0,
        '{"seq":1,"at":"2026-11-30T12:25:00Z","event_schema_version":1,"payload":{},"prev_hash":"x","type":"x"}',
      ],
      undefined,
    ),
    'not_canonical',
  );
  assert.equal(reason([L0, L1.replace('}', '')], undefined), 'malformed_line');
  assert.equal(reason([L0, L1.replace('"seq":1', '"seq":1,"seq":1')], undefined), 'malformed_line');
  const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...log(L0)]);
  assert.equal(
    (verifyRunRecord(RUN_ID, withBom, undefined) as { reason: string }).reason,
    'invalid_utf8',
  );
  const badUtf8 = new Uint8Array([...enc(L0), 0x0a, 0xff, 0x0a]);
  assert.equal(
    (verifyRunRecord(RUN_ID, badUtf8, undefined) as { reason: string }).reason,
    'invalid_utf8',
  );
  // A fractional number cannot be canonical.
  assert.equal(reason([L0, L1.replace('"seq":1', '"seq":1.5')], undefined), 'not_canonical');
});

test('envelope and payload checks', () => {
  const base = chain([S.genesis(), S.planReady()]);
  const envelope = (overrides: { [key: string]: Json }): string =>
    canon({
      at: '2026-11-30T12:00:00Z',
      event_schema_version: 1,
      payload: { plan_digest: PLAN_DIGEST },
      prev_hash: base.hashes[0] ?? '',
      seq: 1,
      type: 'plan_ready',
      ...overrides,
    });
  assert.equal(envelope({}), base.lines[1]);
  const variants: string[] = [
    envelope({ event_schema_version: 2 }),
    envelope({ at: '2026-02-30T12:00:00Z' }),
    envelope({ at: '2026-11-30 12:00:00Z' }),
    envelope({ type: 'plan_rejected' }),
    envelope({ zz: 0 }),
    envelope({ payload: { plan_digest: 'abc' } }),
    envelope({ payload: {} }),
    envelope({ payload: { plan_digest: PLAN_DIGEST, extra: 1 } }),
  ];
  for (const line of variants) {
    assert.equal(reason([base.lines[0] ?? '', line], undefined), 'bad_envelope', line);
  }
});

test('state checks', () => {
  assert.equal(reason([L0, L1, L2], undefined), 'missing_state');
  for (const bad of [
    `${STATE}\n`,
    STATE.replace('"seq":2', '"seq": 2'),
    STATE.replace('"state_schema_version":1', '"state_schema_version":2'),
    STATE.replace('"run_id"', '"extra":1,"run_id"'),
    STATE.replace(H2, H2.toUpperCase()),
    stateText(RUN_ID, 2, H2, { state: 'repairing', round: 0 }),
    '',
  ]) {
    assert.equal(reason([L0, L1, L2], bad), 'malformed_state', bad);
  }
  assert.equal(
    reason([L0, L1, L2], stateText(RUN_ID, 2, H2, { state: 'implementing', round: 0 })),
    'state_mismatch',
  );
});

test('replay refuses illegal transitions and inconsistent bindings', () => {
  const early = chain([S.genesis(), S.approved()]);
  assert.equal(reason(early.lines, undefined), 'illegal_transition');
  const otherPath = chain([
    S.genesis(),
    S.planReady(),
    { type: 'plan_approved', payload: { ...bindingPayload(), task_path: '/vault/tasks/other.md' } },
  ]);
  assert.equal(reason(otherPath.lines, undefined), 'binding_inconsistent');
  const otherPlan = chain([S.genesis(), S.planReady('3'.repeat(64)), S.approved()]);
  assert.equal(reason(otherPlan.lines, undefined), 'binding_inconsistent');
});

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** A genesis line padded to exactly `bytes` bytes, with its matching state. */
function paddedGenesis(bytes: number): { line: string; state: string; genesis: RunGenesis } {
  const pathFor = (k: number): string => `/vault/${'a'.repeat(k)}.md`;
  const lineFor = (k: number): string =>
    chain([{ type: 'run_created', payload: { ...genesisPayload(), task_path: pathFor(k) } }])
      .lines[0] ?? '';
  const k = bytes - lineFor(0).length;
  const line = lineFor(k);
  assert.equal(enc(line).length, bytes);
  return {
    line,
    state: stateText(RUN_ID, 0, sha(line), { state: 'planning', round: 0 }),
    genesis: { ...GENESIS, taskPath: pathFor(k) },
  };
}

test('default limits are exact at their boundaries', () => {
  assert.deepEqual(RUN_RECORD_LIMITS, {
    maxLineBytes: 16384,
    maxEvents: 4096,
    maxLogBytes: 67108864,
    maxStateBytes: 4096,
  });
  assert.ok(Object.isFrozen(RUN_RECORD_LIMITS));
  // Line: 16 KiB without the LF.
  const atLimit = paddedGenesis(16384);
  assert.equal(verdict([atLimit.line], atLimit.state).ok, true);
  const atGenesis = encodeGenesis(atLimit.genesis, '2026-11-30T12:00:00Z');
  assert.ok(atGenesis.ok);
  assert.equal(atGenesis.line.length, 16385);
  const over = paddedGenesis(16385);
  assert.equal(reason([over.line], over.state), 'too_large');
  assert.deepEqual(encodeGenesis(over.genesis, '2026-11-30T12:00:00Z'), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  // State: 4 KiB, checked before parsing.
  assert.equal(reason([L0, L1, L2], 'x'.repeat(4096)), 'malformed_state');
  assert.equal(reason([L0, L1, L2], 'x'.repeat(4097)), 'too_large');
  // Events: 4,096 lines, counted before parsing.
  const lines = (n: number): Uint8Array => enc('x\n'.repeat(n));
  assert.equal(
    (verifyRunRecord(RUN_ID, lines(4096), undefined) as { reason: string }).reason,
    'malformed_line',
  );
  assert.equal(
    (verifyRunRecord(RUN_ID, lines(4097), undefined) as { reason: string }).reason,
    'too_large',
  );
  // Log: 64 MiB including LFs (4,096 lines of 16,383 bytes plus LF), before parsing.
  const full = new Uint8Array(64 * 1024 * 1024).fill(0x78);
  for (let i = 16383; i < full.length; i += 16384) {
    full[i] = 0x0a;
  }
  assert.equal(
    (verifyRunRecord(RUN_ID, full, undefined) as { reason: string }).reason,
    'malformed_line',
  );
  const overLog = new Uint8Array(64 * 1024 * 1024 + 1).fill(0x0a);
  assert.equal(
    (verifyRunRecord(RUN_ID, overLog, undefined) as { reason: string }).reason,
    'too_large',
  );
});

test('tightened limits apply exactly to verification and cumulative appends', () => {
  const events = log(L0, L1, L2);
  const state = enc(STATE);
  const check = (limits: object): boolean | string => {
    const v = verifyRunRecord(RUN_ID, events, state, limits);
    return v.ok ? true : v.reason;
  };
  assert.equal(check({ maxLogBytes: 1202 }), true);
  assert.equal(check({ maxLogBytes: 1201 }), 'too_large');
  assert.equal(check({ maxEvents: 3 }), true);
  assert.equal(check({ maxEvents: 2 }), 'too_large');
  assert.equal(check({ maxLineBytes: 482 }), true);
  assert.equal(check({ maxLineBytes: 481 }), 'too_large');
  assert.equal(check({ maxStateBytes: 241 }), true);
  assert.equal(check({ maxStateBytes: 240 }), 'too_large');
  // The encoder tracks cumulative bytes and events across appends.
  const build = (limits: object): EncodeResult => {
    const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z', limits);
    if (!g.ok) return g;
    const r = encodeNext(
      g.run,
      { type: 'plan_ready', planDigest: PLAN_DIGEST },
      '2026-11-30T12:25:00Z',
      limits,
    );
    if (!r.ok) return r;
    return encodeNext(
      r.run,
      { type: 'plan_approved', binding: BINDING },
      '2026-11-30T12:30:00Z',
      limits,
    );
  };
  assert.equal(build({ maxLogBytes: 1202 }).ok, true);
  assert.deepEqual(build({ maxLogBytes: 1201 }), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  assert.equal(build({ maxEvents: 3 }).ok, true);
  assert.deepEqual(build({ maxEvents: 2 }), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  // The largest state on the way is the awaiting-approval one.
  const largest = enc(
    stateText(RUN_ID, 1, H1, { state: 'awaiting_plan_approval', round: 0 }),
  ).length;
  assert.equal(largest, 250);
  assert.equal(build({ maxStateBytes: largest }).ok, true);
  assert.deepEqual(build({ maxStateBytes: largest - 1 }), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  // Limits can only be tightened.
  for (const bad of [
    { maxEvents: 4097 },
    { maxLineBytes: -1 },
    { maxStateBytes: 1.5 },
    { other: 1 },
  ]) {
    assert.throws(() => verifyRunRecord(RUN_ID, events, state, bad), RangeError);
    assert.throws(() => encodeGenesis(GENESIS, '2026-11-30T12:00:00Z', bad), RangeError);
  }
});

// ---------------------------------------------------------------------------
// Encoder
// ---------------------------------------------------------------------------

test('the encoder reproduces the exact fixtures, and its output verifies', () => {
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z');
  assert.ok(g.ok);
  assert.deepEqual(g.line, log(L0));
  const r = encodeNext(
    g.run,
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    '2026-11-30T12:25:00Z',
  );
  assert.ok(r.ok);
  assert.deepEqual(r.line, log(L1));
  const a = encodeNext(r.run, { type: 'plan_approved', binding: BINDING }, '2026-11-30T12:30:00Z');
  assert.ok(a.ok);
  assert.deepEqual(a.line, log(L2));
  assert.deepEqual(a.state, enc(STATE));
  const v = verdict([L0, L1, L2], STATE);
  assert.ok(v.ok);
  assert.deepEqual(a.run, v.run);
});

test('encoder and verifier agree across a full high-risk run', () => {
  const at = '2026-11-30T13:00:00Z';
  let write = encodeGenesis({ ...GENESIS, risk: 'high', maxRepairRounds: 2 }, at);
  let events: Uint8Array = new Uint8Array(0);
  const events_: RecordEvent[] = [
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    { type: 'plan_approved', binding: BINDING },
    { type: 'start_round' },
    { type: 'round_approved', round: 0 },
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
    { type: 'changes_requested' },
    { type: 'round_approved', round: 1 },
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
    { type: 'changes_requested' },
    { type: 'round_approved', round: 2 },
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
    { type: 'changes_requested' },
  ];
  for (const event of [undefined, ...events_]) {
    if (event !== undefined) {
      assert.ok(write.ok);
      write = encodeNext(write.run, event, at);
    }
    assert.ok(write.ok, JSON.stringify(event));
    events = new Uint8Array([...events, ...write.line]);
    const v = verifyRunRecord(RUN_ID, events, write.state);
    assert.ok(v.ok);
    assert.deepEqual(v.run, write.run);
  }
  assert.ok(write.ok);
  assert.deepEqual(write.run.position, {
    state: 'paused_for_human',
    round: 2,
    risk: 'high',
    maxRepairRounds: 2,
  });
  assert.deepEqual(write.run.replayedRoundApprovals, [0, 1, 2]);
});

test('the encoder refuses incomplete, invalid and unverified input', () => {
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z');
  assert.ok(g.ok);
  const ready = encodeNext(
    g.run,
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    '2026-11-30T12:25:00Z',
  );
  assert.ok(ready.ok);
  const refusal = (r: EncodeResult): string => {
    assert.equal(r.ok, false);
    return r.ok ? '' : r.reason;
  };
  const at = '2026-11-30T12:40:00Z';
  const cases: [VerifiedRun, unknown, string][] = [
    [g.run, { type: 'plan_ready' }, 'bad_event'],
    [g.run, { type: 'plan_ready', planDigest: PLAN_DIGEST.slice(0, 63) }, 'bad_event'],
    [g.run, { type: 'plan_ready', planDigest: PLAN_DIGEST, extra: 1 }, 'bad_event'],
    [ready.run, { type: 'plan_approved' }, 'bad_event'],
    [
      ready.run,
      { type: 'plan_approved', binding: { ...BINDING, baseCommit: undefined } },
      'bad_event',
    ],
    [ready.run, { type: 'plan_approved', binding: { ...BINDING, planDigest: 'abc' } }, 'bad_event'],
    [
      ready.run,
      { type: 'plan_approved', binding: { ...BINDING, taskPath: '/vault/tasks/x.md' } },
      'binding_inconsistent',
    ],
    [
      ready.run,
      { type: 'plan_approved', binding: { ...BINDING, planDigest: '3'.repeat(64) } },
      'binding_inconsistent',
    ],
    [g.run, { type: 'plan_approved', binding: BINDING }, 'illegal_transition'],
    [g.run, { type: 'start_round' }, 'illegal_transition'],
    [g.run, { type: 'run_created' }, 'bad_event'],
    [g.run, { type: 'round_approved', round: -1 }, 'bad_event'],
    [g.run, { type: 'start_round', extra: true }, 'bad_event'],
    [g.run, null, 'bad_event'],
  ];
  for (const [run, event, code] of cases) {
    assert.equal(refusal(encodeNext(run, event as RecordEvent, at)), code, JSON.stringify(event));
  }
  assert.equal(
    refusal(encodeNext(g.run, { type: 'plan_ready', planDigest: PLAN_DIGEST }, '2026-11-30')),
    'bad_timestamp',
  );
  assert.equal(
    refusal(encodeNext({ ...g.run }, { type: 'plan_ready', planDigest: PLAN_DIGEST }, at)),
    'unverified_run',
  );
  assert.equal(refusal(encodeGenesis({ ...GENESIS, runId: 'run-1' }, at)), 'bad_genesis');
  assert.equal(refusal(encodeGenesis({ ...GENESIS, extra: 1 } as RunGenesis, at)), 'bad_genesis');
  assert.equal(refusal(encodeGenesis(GENESIS, '2026-11-30T24:00:00Z')), 'bad_timestamp');
});

test('returned bytes can be mutated without affecting retained metadata', () => {
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z');
  assert.ok(g.ok);
  const anchorBefore = JSON.stringify(g.run);
  g.line.fill(0);
  g.state.fill(0);
  assert.equal(JSON.stringify(g.run), anchorBefore);
  const next = encodeNext(
    g.run,
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    '2026-11-30T12:25:00Z',
  );
  assert.ok(next.ok);
  assert.deepEqual(next.line, log(L1));
  // Verification does not retain or change its inputs either.
  const events = log(L0, L1, L2);
  const copy = events.slice();
  const v = verifyRunRecord(RUN_ID, events, enc(STATE));
  events.fill(0);
  assert.ok(v.ok);
  assert.equal(v.run.anchor.hash, H2);
  assert.notDeepEqual(events, copy);
});

// ---------------------------------------------------------------------------
// Evidence for approval binding
// ---------------------------------------------------------------------------

test('verified records supply plan-approval evidence', () => {
  const waiting = verdict(
    [L0, L1],
    stateText(RUN_ID, 1, H1, { state: 'awaiting_plan_approval', round: 0 }),
  );
  assert.ok(waiting.ok);
  const record = recordedRunFor(waiting.run);
  assert.ok(record !== undefined);
  assert.deepEqual(record.pending, [{ kind: 'plan' }]);
  assert.ok(Object.isFrozen(record));
  const decision = decidePlanApproval(
    { task: 'approval-task.md', runId: RUN_ID, planDigest: PLAN_DIGEST },
    {
      run: record,
      pendingRunIdsForTask: [RUN_ID],
      resolvedTaskPath: TASK_PATH,
      noteTaskId: 'approval-task',
      noteTaskInputDigest: TASK_DIGEST,
      planFileDigest: PLAN_DIGEST,
    },
  );
  assert.deepEqual(decision, { ok: true, binding: BINDING });

  const approved = verdict([L0, L1, L2], STATE);
  assert.ok(approved.ok);
  const current = {
    runId: RUN_ID,
    taskPath: TASK_PATH,
    taskInputDigest: TASK_DIGEST,
    planDigest: PLAN_DIGEST,
    baseCommit: approved.run.genesis.baseCommit,
  };
  assert.deepEqual(checkRoundStart({ ...current, binding: bindingFor(approved.run) }), {
    ok: true,
  });
  assert.deepEqual(recordedRunFor(approved.run)?.pending, []);
  // Without a verified approval, a round is not established.
  assert.deepEqual(checkRoundStart({ ...current, binding: bindingFor(waiting.run) }), {
    ok: false,
    code: 'approval_not_established',
  });
  // Only runs this module verified or encoded are accepted.
  assert.throws(() => recordedRunFor({ ...approved.run }), TypeError);
  assert.throws(() => bindingFor({ ...approved.run }), TypeError);
});

test('refusals use fixed codes without input text', () => {
  assert.equal(EVENT_SCHEMA_VERSION, 1);
  assert.equal(STATE_SCHEMA_VERSION, 1);
  for (const list of [RUN_RECORD_REASONS, ENCODE_REFUSALS] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
  }
  const canary = '/vault/CANARY-zz/approval-task.md';
  const lines = chain([
    { type: 'run_created', payload: { ...genesisPayload(), task_path: canary } },
    S.planReady(),
    S.approved(),
  ]).lines;
  for (const v of [verdict(lines, undefined), verdict(lines, STATE), verdict(lines, STATE, 'x')]) {
    assert.equal(v.ok, false);
    assert.ok(!v.ok && RUN_RECORD_REASONS.includes(v.reason));
    assert.ok(!JSON.stringify(v).includes('CANARY'));
    assert.deepEqual(Object.keys(v).sort(), ['code', 'ok', 'reason']);
  }
});

// ---------------------------------------------------------------------------
// Review 0045: limits across the whole log, and limit keys
// ---------------------------------------------------------------------------

const FIXTURE_STEPS: readonly [RecordEvent, string][] = [
  [{ type: 'plan_ready', planDigest: PLAN_DIGEST }, '2026-11-30T12:25:00Z'],
  [{ type: 'plan_approved', binding: BINDING }, '2026-11-30T12:30:00Z'],
];

test('regression: an append under a tighter line limit counts every earlier line', () => {
  // Genesis (463 bytes) encoded with defaults, then a shorter plan_ready
  // under a 300-byte line limit: the whole log would not verify, so refuse.
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z');
  assert.ok(g.ok);
  assert.equal(g.run.largestLineBytes, 463);
  const [ready, readyAt] = FIXTURE_STEPS[0] ?? [];
  assert.ok(ready !== undefined && readyAt !== undefined);
  assert.deepEqual(encodeNext(g.run, ready, readyAt, { maxLineBytes: 300 }), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  // Exact fit: the largest line so far is the limit.
  assert.equal(encodeNext(g.run, ready, readyAt, { maxLineBytes: 462 }).ok, false);
  const fit = encodeNext(g.run, ready, readyAt, { maxLineBytes: 463 });
  assert.ok(fit.ok);
  const both = new Uint8Array([...g.line, ...fit.line]);
  assert.equal(verifyRunRecord(RUN_ID, both, fit.state, { maxLineBytes: 463 }).ok, true);
  assert.equal(
    (verifyRunRecord(RUN_ID, both, fit.state, { maxLineBytes: 462 }) as { reason: string }).reason,
    'too_large',
  );
});

test('appends to a verified record honour its largest line', () => {
  const v = verdict([L0, L1, L2], STATE);
  assert.ok(v.ok);
  assert.equal(v.run.largestLineBytes, 482);
  const at = '2026-11-30T12:40:00Z';
  // A short start_round after the 482-byte plan_approved line.
  assert.deepEqual(encodeNext(v.run, { type: 'start_round' }, at, { maxLineBytes: 481 }), {
    ok: false,
    code: 'event_refused',
    reason: 'too_large',
  });
  const fit = encodeNext(v.run, { type: 'start_round' }, at, { maxLineBytes: 482 });
  assert.ok(fit.ok);
  assert.equal(fit.run.largestLineBytes, 482);
  const all = new Uint8Array([...log(L0, L1, L2), ...fit.line]);
  const again = verifyRunRecord(RUN_ID, all, fit.state, { maxLineBytes: 482 });
  assert.ok(again.ok);
  assert.deepEqual(again.run, fit.run);
});

test('whatever the encoder accepts verifies under the same limits', () => {
  const variants: Partial<Record<keyof typeof RUN_RECORD_LIMITS, number>>[] = [];
  for (const n of [253, 254, 255, 462, 463, 464, 481, 482, 483]) variants.push({ maxLineBytes: n });
  for (const n of [0, 1, 2, 3, 4]) variants.push({ maxEvents: n });
  for (const n of [463, 464, 718, 719, 1201, 1202]) variants.push({ maxLogBytes: n });
  for (const n of [235, 236, 249, 250, 251]) variants.push({ maxStateBytes: n });
  let accepted = 0;
  let refused = 0;
  for (const limits of variants) {
    // Genesis with defaults, then every append under `limits` (the 0045 case),
    // and also every step under `limits`.
    for (const genesisLimits of [undefined, limits]) {
      const lines: Uint8Array[] = [];
      let write = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z', genesisLimits);
      if (!write.ok) {
        refused++;
        continue;
      }
      lines.push(write.line);
      for (const [event, at] of FIXTURE_STEPS) {
        const next: EncodeResult = encodeNext(write.run, event, at, limits);
        if (!next.ok) {
          refused++;
          break;
        }
        write = next;
        lines.push(next.line);
        // Every accepted append verifies, as a whole log, under the same limits.
        const all = new Uint8Array(lines.flatMap((line) => [...line]));
        const v = verifyRunRecord(RUN_ID, all, next.state, limits);
        assert.ok(v.ok, JSON.stringify(limits));
        assert.deepEqual(v.run, next.run);
        accepted++;
      }
    }
  }
  assert.ok(accepted > 0 && refused > 0, `${String(accepted)} / ${String(refused)}`);
});

test('unknown, inherited and non-object limit options are rejected', () => {
  const events = log(L0, L1, L2);
  const state = enc(STATE);
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z');
  assert.ok(g.ok);
  const bad: unknown[] = [
    { constructor: 1 },
    { toString: 1 },
    { hasOwnProperty: 1 },
    { valueOf: 1 },
    JSON.parse('{"__proto__": 1}'),
    JSON.parse('{"__proto__": {"maxEvents": 1}}'),
    { [Symbol('limit')]: 1 },
    { maxEvents: 3, extra: 1 },
    null,
    [],
    'maxEvents',
  ];
  for (const limits of bad) {
    const options = limits as Partial<typeof RUN_RECORD_LIMITS>;
    assert.throws(() => verifyRunRecord(RUN_ID, events, state, options), RangeError);
    assert.throws(() => encodeGenesis(GENESIS, '2026-11-30T12:23:32Z', options), RangeError);
    assert.throws(
      () =>
        encodeNext(
          g.run,
          { type: 'plan_ready', planDigest: PLAN_DIGEST },
          '2026-11-30T12:25:00Z',
          options,
        ),
      RangeError,
    );
  }
  // Tighten-only behaviour is unchanged.
  assert.throws(() => verifyRunRecord(RUN_ID, events, state, { maxEvents: 4097 }), RangeError);
  assert.equal(verifyRunRecord(RUN_ID, events, state, { maxEvents: 3 }).ok, true);
  // An inherited value is not an option: defaults apply.
  const inherited = Object.create({ maxEvents: 0 }) as Partial<typeof RUN_RECORD_LIMITS>;
  assert.equal(verifyRunRecord(RUN_ID, events, state, inherited).ok, true);
  // Nothing was written to the defaults or to Object.prototype.
  assert.deepEqual(RUN_RECORD_LIMITS, {
    maxLineBytes: 16384,
    maxEvents: 4096,
    maxLogBytes: 67108864,
    maxStateBytes: 4096,
  });
  assert.equal(Object.getPrototypeOf(RUN_RECORD_LIMITS), Object.prototype);
  assert.equal(({} as Record<string, unknown>).maxEvents, undefined);
});

// ---------------------------------------------------------------------------
// 0084: opt-in event schema version 2 with offline budget events
// ---------------------------------------------------------------------------

const V2: GenesisOptions = Object.freeze({ eventSchemaVersion: 2 });
const AT = '2026-11-30T12:00:00Z';

/**
 * Ledger inputs for one OpenAI plan attempt. Worked by hand from the ledger
 * formulas: ceil(4000 / 4) = 1000 estimated input tokens; reservation
 * ceil((1000 * 2000000 + 1000 * 8000000) / 1e6) = 10000 micro-USD.
 */
const OPENAI_INPUTS: OpenAiInputs = Object.freeze({
  model: 'gpt-test',
  clock: '2026-11-30T12:00:00Z',
  priceTakenAt: '2026-11-30T00:00:00Z',
  rates: Object.freeze({ input: 2_000_000n, cachedInput: 500_000n, output: 8_000_000n }),
  bytesPerToken: 4,
  maxPriceAgeSeconds: 86_400,
  inputBytes: 4_000,
  maxInputBytes: 100_000,
  maxOutputTokens: 1_000,
  allowance: 1_000_000n,
});

/** Typed records for the encoder. */
const B = {
  reserved: (attemptId: string, reserved = 10_000n): BudgetRecord => ({
    type: 'budget_reserved',
    provider: 'openai',
    attemptId,
    callType: 'plan',
    inputs: OPENAI_INPUTS,
    estimatedInputTokens: 1_000,
    reserved,
  }),
  /** Usage 800 in (200 cached), 500 out: ceil((600*2e6 + 200*5e5 + 500*8e6) / 1e6) = 5300. */
  settled: (attemptId: string): BudgetRecord => ({
    type: 'budget_settled',
    provider: 'openai',
    attemptId,
    usageStatus: 'reported',
    reportedUsage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 500 },
    committed: 5_300n,
    exceededEstimate: false,
  }),
  /** Missing usage keeps the full reservation. */
  missing: (attemptId: string): BudgetRecord => ({
    type: 'budget_settled',
    provider: 'openai',
    attemptId,
    usageStatus: 'missing',
    reportedUsage: null,
    committed: 10_000n,
    exceededEstimate: false,
  }),
  /** By default an allowance of 5000 cannot hold a 10000 reservation. */
  refused: (attemptId: string, allowance = 5_000n): BudgetRecord => ({
    type: 'budget_refused',
    provider: 'openai',
    attemptId,
    callType: 'plan',
    reason: 'budget_insufficient',
    detail: 'balance',
    evidence: 'recomputed_from_inputs',
    inputs: { ...OPENAI_INPUTS, allowance },
  }),
  claudeReserved: (invocationId: string): BudgetRecord => ({
    type: 'budget_reserved',
    provider: 'claude_code',
    invocationId,
    inputs: { cap: 2_000_000n, allowance: 10_000_000n },
    reserved: 2_000_000n,
  }),
  claudeSettled: (invocationId: string): BudgetRecord => ({
    type: 'budget_settled',
    provider: 'claude_code',
    invocationId,
    reportedStatus: 'reported',
    reportedCost: 1_500_000n,
    debited: 2_000_000n,
    reportedExceedsCap: false,
  }),
};

const budget = (record: BudgetRecord): RecordEvent => ({ type: 'budget', record });

/** The same events as wire payloads, written by hand (not by the codec). */
const OPENAI_INPUTS_WIRE: { [key: string]: Json } = {
  allowance_micro_usd: '1000000',
  bytes_per_token: 4,
  clock: '2026-11-30T12:00:00Z',
  input_bytes: 4000,
  max_input_bytes: 100000,
  max_output_tokens: 1000,
  max_price_age_seconds: 86400,
  model: 'gpt-test',
  price_taken_at: '2026-11-30T00:00:00Z',
  rates: { cached_input: '500000', input: '2000000', output: '8000000' },
};
const W = {
  reserved: (id: string, reserved = '10000', model = 'gpt-test'): Step => ({
    type: 'budget_reserved',
    payload: {
      attempt_id: id,
      call_type: 'plan',
      estimated_input_tokens: 1000,
      inputs: { ...OPENAI_INPUTS_WIRE, model },
      provider: 'openai',
      reserved_micro_usd: reserved,
    },
  }),
  settled: (id: string): Step => ({
    type: 'budget_settled',
    payload: {
      attempt_id: id,
      committed_micro_usd: '5300',
      exceeded_estimate: false,
      provider: 'openai',
      reported_usage: { cached_input_tokens: 200, input_tokens: 800, output_tokens: 500 },
      usage_status: 'reported',
    },
  }),
  refused: (id: string, allowance = '5000'): Step => ({
    type: 'budget_refused',
    payload: {
      attempt_id: id,
      call_type: 'plan',
      detail: 'balance',
      evidence: 'recomputed_from_inputs',
      inputs: { ...OPENAI_INPUTS_WIRE, allowance_micro_usd: allowance },
      provider: 'openai',
      reason: 'budget_insufficient',
    },
  }),
};

type Written = Extract<EncodeResult, { ok: true }>;

/** Genesis (version 2 unless told otherwise) and then `events`, all accepted. */
function write(
  events: readonly RecordEvent[],
  options: GenesisOptions = V2,
): { lines: Uint8Array[]; last: Written } {
  const g = encodeGenesis(GENESIS, AT, undefined, options);
  assert.ok(g.ok);
  let last: Written = g;
  const lines = [g.line];
  for (const event of events) {
    const next = encodeNext(last.run, event, AT);
    assert.ok(next.ok, event.type);
    lines.push(next.line);
    last = next;
  }
  return { lines, last };
}

const concat = (parts: readonly Uint8Array[]): Uint8Array =>
  new Uint8Array(parts.flatMap((part) => [...part]));

const refusedWith = (code: string): EncodeResult => ({
  ok: false,
  code: 'event_refused',
  reason: code as Extract<EncodeResult, { ok: false }>['reason'],
});

test('version 1 stays the default: the same bytes, no budget evidence, the same run shape', () => {
  const at = '2026-11-30T12:23:32Z';
  const options: (GenesisOptions | undefined)[] = [
    undefined,
    {},
    { eventSchemaVersion: 1 },
    // An inherited option is not an option.
    Object.create({ eventSchemaVersion: 2 }) as GenesisOptions,
  ];
  for (const option of options) {
    const g = encodeGenesis(GENESIS, at, undefined, option);
    assert.ok(g.ok);
    assert.deepEqual(g.line, log(L0));
    assert.deepEqual(g.state, enc(stateText(RUN_ID, 0, H0, { state: 'planning', round: 0 })));
    assert.equal(eventSchemaVersionFor(g.run), 1);
    assert.equal(budgetEvidenceFor(g.run), undefined);
  }
  const v = verdict([L0, L1, L2], STATE);
  assert.ok(v.ok);
  assert.equal(eventSchemaVersionFor(v.run), 1);
  assert.equal(budgetEvidenceFor(v.run), undefined);
  // `VerifiedRun` gained no field: version and budget evidence live beside it.
  assert.deepEqual(Object.keys(v.run).sort(), [
    'anchor',
    'binding',
    'eventCount',
    'genesis',
    'largestLineBytes',
    'logBytes',
    'planDigest',
    'position',
    'replayedRoundApprovals',
  ]);
  // A version 1 run refuses a budget append, and a budget line in its log.
  assert.deepEqual(
    encodeNext(v.run, budget(B.reserved('attempt-1')), AT),
    refusedWith('bad_event'),
  );
  assert.equal(
    reason(chain([S.genesis(), W.reserved('attempt-1')]).lines, undefined),
    'bad_envelope',
  );
  const v2Line = canon({
    at: AT,
    event_schema_version: 2,
    payload: W.reserved('attempt-1').payload,
    prev_hash: H0,
    seq: 1,
    type: 'budget_reserved',
  });
  assert.equal(reason([L0, v2Line], undefined), 'bad_envelope');
});

test('version 2 genesis differs from version 1 only in the envelope version', () => {
  const g = encodeGenesis(GENESIS, '2026-11-30T12:23:32Z', undefined, V2);
  assert.ok(g.ok);
  const l0v2 = L0.replace('"event_schema_version":1', '"event_schema_version":2');
  assert.notEqual(l0v2, L0);
  assert.deepEqual(g.line, log(l0v2));
  const genesisState = stateText(RUN_ID, 0, sha(l0v2), { state: 'planning', round: 0 });
  assert.ok(genesisState.includes('"state_schema_version":1'));
  assert.deepEqual(g.state, enc(genesisState));
  const v = verdict([l0v2], genesisState);
  assert.ok(v.ok);
  assert.deepEqual(v.run, g.run);
  assert.deepEqual(v.run.genesis, GENESIS);
  assert.equal(eventSchemaVersionFor(v.run), 2);
  const evidence = budgetEvidenceFor(v.run);
  assert.deepEqual(evidence, {
    ledger: { openAiAttempts: [], openAiBlock: null, claudeInvocations: [] },
    records: [],
  });
  assert.deepEqual(budgetEvidenceFor(g.run), evidence);
});

test('version 2 budget events chain like any event and never move the position', () => {
  // 0093: the refusal is a plan call, so it stays in `planning` (the state
  // matrix) and ends the log as a recoverable tail.
  const steps = [
    S.genesis(),
    W.reserved('attempt-1'),
    W.settled('attempt-1'),
    W.refused('attempt-2'),
  ];
  const { lines, hashes } = chain(steps, 2);
  // The encoder writes exactly the hand-built lines.
  const written = write([
    budget(B.reserved('attempt-1')),
    budget(B.settled('attempt-1')),
    budget(B.refused('attempt-2')),
  ]);
  assert.equal(written.lines.length, lines.length);
  written.lines.forEach((line, i) => {
    assert.deepEqual(line, log(lines[i] ?? ''), String(i));
  });
  // Every prefix verifies; a budget event can be the anchor, and the
  // position never moves.
  for (let n = 1; n <= lines.length; n++) {
    const state = stateText(RUN_ID, n - 1, hashes[n - 1] ?? '', { state: 'planning', round: 0 });
    const v = verdict(lines.slice(0, n), state);
    assert.ok(v.ok, String(n));
    assert.equal(v.run.anchor.hash, hashes[n - 1]);
  }
  const finalState = stateText(RUN_ID, 3, hashes[3] ?? '', { state: 'planning', round: 0 });
  assert.deepEqual(written.last.state, enc(finalState));
  const v = verdict(lines, finalState);
  assert.ok(v.ok);
  assert.deepEqual(v.run, written.last.run);
  // A state claiming the budget event moved the run is refused.
  const paused = stateText(RUN_ID, 1, hashes[1] ?? '', { state: 'paused_for_human', round: 0 });
  assert.equal(reason(lines.slice(0, 2), paused), 'state_mismatch');
  // Evidence: decoded records in log order and the replayed ledger.
  const evidence = budgetEvidenceFor(v.run);
  assert.ok(evidence !== undefined);
  assert.deepEqual(evidence, budgetEvidenceFor(written.last.run));
  assert.deepEqual(evidence.records, [
    B.reserved('attempt-1'),
    B.settled('attempt-1'),
    B.refused('attempt-2'),
  ]);
  assert.deepEqual(openAiTotals(evidence.ledger), { outstanding: 0n, committed: 5_300n });
  const frozen = [evidence, evidence.records, evidence.ledger, evidence.ledger.openAiAttempts];
  for (const part of frozen) {
    assert.ok(Object.isFrozen(part));
  }
  // The run stays serializable: no bigint reaches `VerifiedRun`.
  assert.doesNotThrow(() => JSON.stringify(v.run));
});

test('outstanding reservations stay at a verified tail, with the ledger concurrency', () => {
  // 0093: plan attempts in `planning`, the Claude invocation in `implementing`.
  const head = write([
    budget(B.reserved('attempt-1')),
    budget(B.reserved('attempt-2')),
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    { type: 'plan_approved', binding: BINDING },
    { type: 'start_round' },
    budget(B.claudeReserved('claude-1')),
  ]);
  const v = verifyRunRecord(RUN_ID, concat(head.lines), head.last.state);
  assert.ok(v.ok);
  const open = budgetEvidenceFor(v.run);
  assert.ok(open !== undefined);
  const unsettled = open.ledger.openAiAttempts.filter((attempt) => attempt.settlement === null);
  assert.deepEqual(
    unsettled.map((attempt) => attempt.attemptId),
    ['attempt-1', 'attempt-2'],
  );
  assert.deepEqual(openAiTotals(open.ledger), { outstanding: 20_000n, committed: 0n });
  assert.deepEqual(claudeTotals(open.ledger), {
    outstanding: 2_000_000n,
    debited: 0n,
    reported: 0n,
  });
  // Appending from a verified run never changes it: two appends from the same
  // run are independent (ordering is the store's concern).
  const a = encodeNext(v.run, budget(B.missing('attempt-2')), AT);
  const b = encodeNext(v.run, budget(B.settled('attempt-1')), AT);
  assert.ok(a.ok && b.ok);
  assert.deepEqual(budgetEvidenceFor(v.run), open);
  // Lifecycle events may follow while reservations are outstanding, and
  // settlements may come in any order and in any state.
  let last: Written = a;
  const lines = [...head.lines, a.line];
  const rest: RecordEvent[] = [
    { type: 'implementation_finished' },
    budget(B.claudeSettled('claude-1')),
    budget(B.settled('attempt-1')),
  ];
  for (const event of rest) {
    const next = encodeNext(last.run, event, AT);
    assert.ok(next.ok, event.type);
    lines.push(next.line);
    last = next;
  }
  const all = concat(lines);
  const done = verifyRunRecord(RUN_ID, all, last.state);
  assert.ok(done.ok);
  assert.deepEqual(done.run, last.run);
  assert.equal(done.run.position.state, 'verifying');
  const evidence = budgetEvidenceFor(done.run);
  assert.ok(evidence !== undefined);
  assert.deepEqual(openAiTotals(evidence.ledger), { outstanding: 0n, committed: 15_300n });
  assert.deepEqual(claudeTotals(evidence.ledger), {
    outstanding: 0n,
    debited: 2_000_000n,
    reported: 1_500_000n,
  });
  // Incremental replay equals the codec's batch replay of the same events.
  const wire = new TextDecoder()
    .decode(all)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as { type: string; payload: unknown })
    .filter((event) => (BUDGET_EVENT_TYPES as readonly string[]).includes(event.type));
  assert.equal(wire.length, 6);
  const batch = replayBudgetEvents(wire);
  assert.ok(batch.ok);
  assert.deepEqual(evidence.ledger, batch.ledger);
  assert.deepEqual(evidence.records, batch.records);
});

test('version 2 refuses mixed versions, budget genesis and a changed state version', () => {
  const g = chain([S.genesis()], 2);
  const g0 = g.lines[0] ?? '';
  const h0 = g.hashes[0] ?? '';
  const line = (version: Json, type: string, payload: { [key: string]: Json }): string =>
    canon({ at: AT, event_schema_version: version, payload, prev_hash: h0, seq: 1, type });
  const second = (text: string): string => reason([g0, text], undefined);
  const ready = { plan_digest: PLAN_DIGEST };
  // A version 1 or unknown-version event inside a version 2 run.
  assert.equal(second(line(1, 'plan_ready', ready)), 'bad_envelope');
  const reserved = W.reserved('attempt-1').payload;
  assert.equal(second(line(1, 'budget_reserved', reserved)), 'bad_envelope');
  for (const version of [0, 3, '2']) {
    assert.equal(second(line(version, 'plan_ready', ready)), 'bad_envelope');
  }
  // The same events at the run's version pass replay (and stop at the state).
  assert.equal(second(line(2, 'plan_ready', ready)), 'missing_state');
  assert.equal(second(line(2, 'budget_reserved', reserved)), 'missing_state');
  // An unknown genesis version, as before (3 is the round evidence version).
  assert.equal(reason(chain([S.genesis()], 4).lines, undefined), 'bad_genesis');
  assert.equal(reason(chain([S.genesis()], 0).lines, undefined), 'bad_genesis');
  // Event 0 is always run_created; a budget event cannot be genesis.
  assert.equal(reason(chain([W.reserved('attempt-1')], 2).lines, undefined), 'bad_genesis');
  assert.equal(reason(chain([S.genesis(), S.genesis()], 2).lines, undefined), 'bad_genesis');
  // state.json stays at version 1 for a version 2 run.
  const state = stateText(RUN_ID, 0, h0, { state: 'planning', round: 0 });
  assert.equal(verdict(g.lines, state).ok, true);
  assert.equal(
    reason(g.lines, state.replace('"state_schema_version":1', '"state_schema_version":2')),
    'malformed_state',
  );
});

test('budget lines get the same chain and anchor refusals as any line', () => {
  const extended = chain(
    [S.genesis(), W.reserved('attempt-1'), W.settled('attempt-1'), S.planReady()],
    2,
  );
  const [g0 = '', b1 = '', b2 = '', extra = ''] = extended.lines;
  const state = stateText(RUN_ID, 2, extended.hashes[2] ?? '', { state: 'planning', round: 0 });
  assert.equal(verdict([g0, b1, b2], state).ok, true);
  // `at` is the first key, so the first replacement changes only the audit time.
  const later = (text: string): string => text.replace('12:00:00Z', '12:01:00Z');
  assert.equal(reason([g0, b1], state), 'anchor_mismatch');
  assert.equal(reason([g0, b1, later(b2)], state), 'anchor_mismatch');
  assert.equal(reason([g0, b1, b2, extra], state), 'anchor_mismatch');
  assert.equal(reason([g0, later(b1), b2], state), 'prev_hash_mismatch');
  assert.equal(reason([g0, b2], state), 'sequence_mismatch');
  assert.equal(
    (verifyRunRecord(RUN_ID, enc(`${g0}\n${b1}\n${b2}`), enc(state)) as { reason: string }).reason,
    'torn_line',
  );
  assert.equal(reason([g0, b1, b2], undefined), 'missing_state');
});

test('invalid budget payloads and replays are budget_inconsistent, with no detail', () => {
  const head = [S.genesis(), W.reserved('attempt-1')];
  const rp = W.reserved('attempt-1').payload;
  function alone(type: string, payload: { [key: string]: Json }): Step[] {
    return [S.genesis(), { type, payload }];
  }
  const cases: [string, Step[]][] = [
    ['extra key', alone('budget_reserved', { ...rp, extra: 1 })],
    ['number money', alone('budget_reserved', { ...rp, reserved_micro_usd: 10000 })],
    ['leading zero', [S.genesis(), W.reserved('attempt-1', '010000')]],
    ['unknown provider', alone('budget_reserved', { ...rp, provider: 'other' })],
    ['empty payload', alone('budget_settled', {})],
    ['derived mismatch', [S.genesis(), W.reserved('attempt-1', '10001', 'CANARY-model')]],
    ['unknown reservation', [S.genesis(), W.settled('attempt-1')]],
    ['double settlement', [...head, W.settled('attempt-1'), W.settled('attempt-1')]],
    ['reused id', [...head, W.reserved('attempt-1')]],
    ['refusal that the inputs grant', [S.genesis(), W.refused('attempt-2', '1000000')]],
    ['refusal of a used id', [...head, W.refused('attempt-1')]],
  ];
  for (const [name, steps] of cases) {
    const v = verdict(chain(steps, 2).lines, undefined);
    assert.equal(v.ok, false, name);
    assert.ok(!v.ok && v.reason === 'budget_inconsistent', name);
    assert.ok(!JSON.stringify(v).includes('CANARY'), name);
    assert.deepEqual(Object.keys(v).sort(), ['code', 'ok', 'reason'], name);
  }
});

test('the encoder refuses budget appends it cannot replay', () => {
  const { last } = write([]);
  const reserved = B.reserved('attempt-1');
  const cases: [unknown, string][] = [
    [{ type: 'budget' }, 'bad_event'],
    [{ type: 'budget', record: reserved, extra: 1 }, 'bad_event'],
    [{ type: 'budget_reserved', record: reserved }, 'bad_event'],
    [{ type: 'budget', record: null }, 'budget_inconsistent'],
    [{ type: 'budget', record: { ...reserved, reserved: 10_000 } }, 'budget_inconsistent'],
    [{ type: 'budget', record: { ...reserved, attemptId: '' } }, 'budget_inconsistent'],
    [{ type: 'budget', record: { ...reserved, type: 'budget_paused' } }, 'budget_inconsistent'],
    [budget(B.reserved('attempt-1', 9_999n)), 'budget_inconsistent'],
    [budget(B.settled('attempt-1')), 'budget_inconsistent'],
    [budget(B.refused('attempt-2', 1_000_000n)), 'budget_inconsistent'],
  ];
  for (const [i, [event, code]] of cases.entries()) {
    assert.deepEqual(encodeNext(last.run, event as RecordEvent, AT), refusedWith(code), String(i));
  }
  const event = budget(B.reserved('attempt-1'));
  assert.deepEqual(encodeNext({ ...last.run }, event, AT), refusedWith('unverified_run'));
  assert.deepEqual(encodeNext(last.run, event, '2026-11-30'), refusedWith('bad_timestamp'));
  // Nothing was recorded by the refusals.
  assert.deepEqual(budgetEvidenceFor(last.run)?.records, []);
  assert.equal(encodeNext(last.run, event, AT).ok, true);
});

test('genesis options are validated like limits', () => {
  const bad: unknown[] = [
    { eventSchemaVersion: 4 },
    { eventSchemaVersion: 0 },
    { eventSchemaVersion: '2' },
    { eventSchemaVersion: undefined },
    { eventSchemaVersion: 2, extra: 1 },
    { other: 1 },
    JSON.parse('{"__proto__": 2}'),
    { [Symbol('version')]: 2 },
    null,
    [],
    2,
  ];
  for (const options of bad) {
    assert.throws(
      () => encodeGenesis(GENESIS, AT, undefined, options as GenesisOptions),
      RangeError,
    );
  }
  assert.throws(() => encodeGenesis(GENESIS, AT, { other: 1 } as object, V2), RangeError);
});

// ---------------------------------------------------------------------------
// 0093: version 2 budget state matrix
// ---------------------------------------------------------------------------

const HIGH_GENESIS: RunGenesis = Object.freeze({ ...GENESIS, risk: 'high' });

/** `write`, from a chosen genesis (always version 2). */
function writeFrom(
  genesis: RunGenesis,
  events: readonly RecordEvent[],
): { lines: Uint8Array[]; last: Written } {
  const g = encodeGenesis(genesis, AT, undefined, V2);
  assert.ok(g.ok);
  let last: Written = g;
  const lines = [g.line];
  for (const event of events) {
    const next = encodeNext(last.run, event, AT);
    assert.ok(next.ok, event.type);
    lines.push(next.line);
    last = next;
  }
  return { lines, last };
}

/** Encoded lines back as chain steps, so a log can be re-chained by hand. */
function stepsOf(lines: readonly Uint8Array[]): Step[] {
  return lines.map((line) => {
    const parsed = JSON.parse(new TextDecoder().decode(line)) as Step & { at: string };
    return { type: parsed.type, payload: parsed.payload, at: parsed.at };
  });
}

const M = {
  planReserved: (id: string): BudgetRecord => B.reserved(id),
  reviewReserved: (id: string): BudgetRecord =>
    ({ ...B.reserved(id), callType: 'review' }) as BudgetRecord,
  claudeReserved: (id: string): BudgetRecord => B.claudeReserved(id),
  planRefused: (id: string): BudgetRecord => B.refused(id),
  reviewRefused: (id: string): BudgetRecord =>
    ({ ...B.refused(id), callType: 'review' }) as BudgetRecord,
  claudeRefused: (id: string): BudgetRecord => ({
    type: 'budget_refused',
    provider: 'claude_code',
    invocationId: id,
    reason: 'budget_insufficient',
    detail: 'claude_cap_invalid',
    evidence: 'asserted',
    inputs: null,
  }),
};

const E = {
  planReady: { type: 'plan_ready', planDigest: PLAN_DIGEST } as RecordEvent,
  approved: { type: 'plan_approved', binding: BINDING } as RecordEvent,
  start: { type: 'start_round' } as RecordEvent,
  finished: { type: 'implementation_finished' } as RecordEvent,
  verified: { type: 'verification_passed' } as RecordEvent,
  changes: { type: 'changes_requested' } as RecordEvent,
  passed: { type: 'review_passed' } as RecordEvent,
  round: (round: number): RecordEvent => ({ type: 'round_approved', round }),
};

/** A normal-risk run reaching each named position. */
const R0 = [E.planReady, E.approved, E.start];
const R1 = [...R0, E.finished, E.verified, E.changes, E.start];
const NORMAL_PATHS: readonly (readonly [string, readonly RecordEvent[]])[] = [
  ['planning', []],
  ['awaiting_plan_approval', [E.planReady]],
  ['plan_approved', [E.planReady, E.approved]],
  ['implementing', R0],
  ['verifying', [...R0, E.finished]],
  ['reviewing', [...R0, E.finished, E.verified]],
  ['repairing', [...R0, E.finished, E.verified, E.changes]],
  ['implementing', R1],
  ['verifying', [...R1, E.finished]],
  ['reviewing', [...R1, E.finished, E.verified]],
  ['ready_for_review', [...R1, E.finished, E.verified, E.passed]],
  ['paused_for_human', [budget(M.planRefused('p-0')), pause('budget_insufficient')]],
  ['interrupted', [{ type: 'process_died' }]],
  ['cancelled', [{ type: 'abort' }]],
];

/** Each gated kind: its records and the one state that may take them. */
const KINDS = [
  ['plan', M.planReserved, M.planRefused, [] as RecordEvent[]],
  ['review', M.reviewReserved, M.reviewRefused, [...R0, E.finished, E.verified]],
  ['claude_code', M.claudeReserved, M.claudeRefused, R0],
] as const;

test('state matrix: the constant names one state per call kind', () => {
  assert.deepEqual(BUDGET_STATE_MATRIX, {
    plan: 'planning',
    review: 'reviewing',
    claude_code: 'implementing',
  });
  assert.ok(Object.isFrozen(BUDGET_STATE_MATRIX));
});

test('state matrix: reservations and refusals only in their state, on append', () => {
  for (const [kind, reserve, refuse] of KINDS) {
    const allowed = BUDGET_STATE_MATRIX[kind];
    for (const [state, path] of NORMAL_PATHS) {
      const head = write(path);
      assert.equal(head.last.run.position.state, state);
      const name = `${kind} in ${state} r${String(head.last.run.position.round)}`;
      for (const record of [reserve('x-1'), refuse('x-1')]) {
        const next = encodeNext(head.last.run, budget(record), AT);
        if (state === allowed) {
          assert.ok(next.ok, `${name} ${record.type}`);
          const v = verifyRunRecord(RUN_ID, concat([...head.lines, next.line]), next.state);
          assert.ok(v.ok, `${name} ${record.type} replay`);
          assert.deepEqual(v.run, next.run);
          if (record.type === 'budget_refused') {
            // Pairing still holds: the matching pause follows.
            const paused = encodeNext(next.run, pause('budget_insufficient'), AT);
            assert.ok(paused.ok, name);
            assert.equal(paused.run.position.state, 'paused_for_human');
          }
        } else {
          assert.deepEqual(next, refusedWith('budget_inconsistent'), `${name} ${record.type}`);
        }
      }
      // A refused append records nothing.
      assert.deepEqual(budgetEvidenceFor(head.last.run), budgetEvidenceFor(write(path).last.run));
    }
  }
});

test('state matrix: approval boundaries, risk normal and high', () => {
  // Normal risk: no Claude call before the round starts, none while repairing.
  for (const path of [[E.planReady], [E.planReady, E.approved], R1.slice(0, -1)]) {
    const before = write(path);
    assert.deepEqual(
      encodeNext(before.last.run, budget(M.claudeReserved('c-1')), AT),
      refusedWith('budget_inconsistent'),
    );
    // Starting the round (repair round included) is what grants it.
    const started = encodeNext(before.last.run, E.start, AT);
    if (started.ok) {
      assert.equal(started.run.position.state, 'implementing');
      assert.equal(encodeNext(started.run, budget(M.claudeReserved('c-1')), AT).ok, true);
    }
  }
  // No plan call once the plan is ready, and none awaiting approval.
  const ready = write([E.planReady]);
  assert.deepEqual(
    encodeNext(ready.last.run, budget(M.planReserved('a-1')), AT),
    refusedWith('budget_inconsistent'),
  );
  // High risk: awaiting_round_approval refuses Claude until round_approved,
  // for round 0 and for an approved repair round.
  const highR0 = [E.planReady, E.approved, E.start];
  const highR1 = [...highR0, E.round(0), E.finished, E.verified, E.changes];
  for (const [path, round] of [
    [highR0, 0],
    [highR1, 1],
  ] as const) {
    const waiting = writeFrom(HIGH_GENESIS, path);
    assert.equal(waiting.last.run.position.state, 'awaiting_round_approval');
    assert.equal(waiting.last.run.position.round, round);
    for (const record of [M.claudeReserved('c-1'), M.claudeRefused('c-1')]) {
      assert.deepEqual(
        encodeNext(waiting.last.run, budget(record), AT),
        refusedWith('budget_inconsistent'),
        `round ${String(round)} ${record.type}`,
      );
    }
    const approved = encodeNext(waiting.last.run, E.round(round), AT);
    assert.ok(approved.ok);
    assert.equal(approved.run.position.state, 'implementing');
    const reserved = encodeNext(approved.run, budget(M.claudeReserved('c-1')), AT);
    assert.ok(reserved.ok, `round ${String(round)}`);
    const all = concat([...waiting.lines, approved.line, reserved.line]);
    const v = verifyRunRecord(RUN_ID, all, reserved.state);
    assert.ok(v.ok);
    assert.deepEqual(v.run, reserved.run);
  }
});

test('state matrix: re-chained wrong-state logs are budget_inconsistent on replay', () => {
  const expected = { ok: false, code: 'run_record_inconsistent', reason: 'budget_inconsistent' };
  for (const [kind, reserve, refuse, home] of KINDS) {
    const allowed = BUDGET_STATE_MATRIX[kind];
    for (const record of [reserve('x-1'), refuse('x-1')]) {
      // The record's bytes as the encoder wrote them in its own state.
      const source = write(home);
      const one = encodeNext(source.last.run, budget(record), AT);
      assert.ok(one.ok, kind);
      const [recordStep] = stepsOf([one.line]);
      assert.ok(recordStep !== undefined);
      for (const [state, path] of NORMAL_PATHS) {
        // Every seq and prev_hash is right, so only replay can refuse.
        const steps: Step[] = [...stepsOf(write(path).lines), recordStep];
        const name = `${kind} ${record.type} in ${state}`;
        if (state === allowed) {
          assert.equal(reason(chain(steps, 2).lines, undefined), 'missing_state', name);
        } else {
          assert.deepEqual(verdict(chain(steps, 2).lines, undefined), expected, name);
        }
      }
      // High-risk awaiting_round_approval, before the approval event.
      const waiting = writeFrom(HIGH_GENESIS, [E.planReady, E.approved, E.start]);
      const steps = [...stepsOf(waiting.lines), recordStep];
      assert.deepEqual(verdict(chain(steps, 2).lines, undefined), expected, `${kind} high`);
    }
  }
});

test('state matrix: an outstanding attempt still settles after interruption', () => {
  const cases: [string, RecordEvent[], RecordEvent][] = [
    [
      'openai interrupted',
      [budget(M.planReserved('a-1')), { type: 'process_died' }],
      budget(B.settled('a-1')),
    ],
    [
      'openai cancelled after interruption',
      [budget(M.planReserved('a-1')), { type: 'process_died' }, { type: 'abort' }],
      budget(B.missing('a-1')),
    ],
    [
      'openai paused',
      [budget(M.planReserved('a-1')), budget(M.planRefused('a-2')), pause('budget_insufficient')],
      budget(B.settled('a-1')),
    ],
    [
      'claude interrupted',
      [...R0, budget(M.claudeReserved('c-1')), { type: 'process_died' }],
      budget(B.claudeSettled('c-1')),
    ],
    [
      'claude review moved on',
      [...R0, budget(M.claudeReserved('c-1')), E.finished, E.verified],
      budget(B.claudeSettled('c-1')),
    ],
  ];
  for (const [name, events, settle] of cases) {
    const head = write(events);
    const ended = head.last.run.position.state;
    // A new plan reservation is refused there, but the settlement is not.
    assert.deepEqual(
      encodeNext(head.last.run, budget(M.planReserved('a-9')), AT),
      refusedWith('budget_inconsistent'),
      name,
    );
    const settled = encodeNext(head.last.run, settle, AT);
    assert.ok(settled.ok, name);
    assert.equal(settled.run.position.state, ended, name);
    const v = verifyRunRecord(RUN_ID, concat([...head.lines, settled.line]), settled.state);
    assert.ok(v.ok, name);
    assert.deepEqual(v.run, settled.run);
    const evidence = budgetEvidenceFor(v.run);
    assert.ok(evidence !== undefined);
    assert.equal(openAiTotals(evidence.ledger).outstanding, 0n, name);
    assert.equal(claudeTotals(evidence.ledger).outstanding, 0n, name);
  }
});

test('state matrix: provider id namespaces stay separate across states', () => {
  // The same id as an OpenAI attempt and a Claude invocation, each in its state.
  const run = write([budget(M.planReserved('same-1')), ...R0, budget(M.claudeReserved('same-1'))]);
  const v = verifyRunRecord(RUN_ID, concat(run.lines), run.last.state);
  assert.ok(v.ok);
  const evidence = budgetEvidenceFor(v.run);
  assert.ok(evidence !== undefined);
  assert.deepEqual(openAiTotals(evidence.ledger), { outstanding: 10_000n, committed: 0n });
  assert.equal(claudeTotals(evidence.ledger).outstanding, 2_000_000n);
});

// ---------------------------------------------------------------------------
// 0090: version 2 refusal and pause pairing
// ---------------------------------------------------------------------------

/** An OpenAI `cost_not_estimable` refusal with asserted evidence. */
const unpricedRecord = (attemptId: string): BudgetRecord => ({
  type: 'budget_refused',
  provider: 'openai',
  attemptId,
  callType: 'plan',
  reason: 'cost_not_estimable',
  detail: 'model_unpriced',
  evidence: 'asserted',
  inputs: null,
});
const unpricedWire = (id: string): Step => ({
  type: 'budget_refused',
  payload: {
    attempt_id: id,
    call_type: 'plan',
    detail: 'model_unpriced',
    evidence: 'asserted',
    inputs: null,
    provider: 'openai',
    reason: 'cost_not_estimable',
  },
});
const pauseWire = (why: string): Step => ({ type: 'budget_paused', payload: { reason: why } });
function pause(why: 'budget_insufficient' | 'cost_not_estimable'): RecordEvent {
  return { type: 'budget_paused', reason: why };
}

test('pairing: each refusal reason pairs with its pause, in replay and on append', () => {
  const cases: [BudgetRecord, Step, 'budget_insufficient' | 'cost_not_estimable'][] = [
    [B.refused('attempt-2'), W.refused('attempt-2'), 'budget_insufficient'],
    [unpricedRecord('attempt-2'), unpricedWire('attempt-2'), 'cost_not_estimable'],
  ];
  for (const [record, wire, why] of cases) {
    const written = write([budget(record), pause(why)]);
    assert.equal(written.last.run.position.state, 'paused_for_human', why);
    const { lines, hashes } = chain([S.genesis(), wire, pauseWire(why)], 2);
    written.lines.forEach((line, i) => {
      assert.deepEqual(line, log(lines[i] ?? ''), `${why} ${String(i)}`);
    });
    const state = stateText(RUN_ID, 2, hashes[2] ?? '', { state: 'paused_for_human', round: 0 });
    assert.deepEqual(written.last.state, enc(state), why);
    const v = verdict(lines, state);
    assert.ok(v.ok, why);
    assert.deepEqual(v.run, written.last.run);
    assert.deepEqual(budgetEvidenceFor(v.run)?.records, [record]);
  }
});

test('pairing: a log may end at the refusal; only the matching pause may follow', () => {
  // 0093: a plan refusal is taken in `planning` (the state matrix).
  const head = write([budget(B.refused('a-2'))]);
  // The refusal does not move the position.
  assert.equal(head.last.run.position.state, 'planning');
  const { lines, hashes } = chain([S.genesis(), W.refused('a-2')], 2);
  const tailState = stateText(RUN_ID, 1, hashes[1] ?? '', { state: 'planning', round: 0 });
  assert.deepEqual(head.last.state, enc(tailState));
  // Reread the tail from bytes, then append from the reread run.
  const reread = verifyRunRecord(RUN_ID, concat(head.lines), head.last.state);
  assert.ok(reread.ok);
  assert.deepEqual(reread.run, head.last.run);
  assert.deepEqual(verdict(lines, tailState), reread);
  const refusals: [RecordEvent, string][] = [
    [pause('cost_not_estimable'), 'budget_inconsistent'],
    [{ type: 'plan_ready', planDigest: PLAN_DIGEST }, 'budget_inconsistent'],
    [{ type: 'plan_approved', binding: BINDING }, 'budget_inconsistent'],
    [{ type: 'abort' }, 'budget_inconsistent'],
    [{ type: 'process_died' }, 'budget_inconsistent'],
    [budget(B.reserved('attempt-1')), 'budget_inconsistent'],
    [budget(B.refused('a-3')), 'budget_inconsistent'],
  ];
  for (const run of [head.last.run, reread.run]) {
    for (const [event, code] of refusals) {
      assert.deepEqual(encodeNext(run, event, AT), refusedWith(code), event.type);
    }
    const paused = encodeNext(run, pause('budget_insufficient'), AT);
    assert.ok(paused.ok);
    assert.equal(paused.run.position.state, 'paused_for_human');
    const all = verifyRunRecord(RUN_ID, concat([...head.lines, paused.line]), paused.state);
    assert.ok(all.ok);
    assert.deepEqual(all.run, paused.run);
  }
});

test('pairing: replay refuses unpaired, intervening and mismatched events', () => {
  const g = S.genesis();
  const insufficient = W.refused('a-2');
  const unpriced = unpricedWire('a-2');
  const pauseI = pauseWire('budget_insufficient');
  const pauseC = pauseWire('cost_not_estimable');
  const cases: [string, Step[]][] = [
    ['bare pause', [g, pauseI]],
    ['bare pause after a reservation', [g, W.reserved('attempt-1'), pauseC]],
    ['second pause', [g, insufficient, pauseI, pauseI]],
    ['mismatched reason', [g, insufficient, pauseC]],
    ['mismatched reason, cost', [g, unpriced, pauseI]],
    ['intervening lifecycle', [g, insufficient, S.planReady(), pauseI]],
    ['intervening abort', [g, insufficient, S.bare('abort')]],
    ['intervening reservation', [g, insufficient, W.reserved('attempt-1')]],
    ['intervening refusal', [g, insufficient, unpricedWire('a-3')]],
    ['refusal when cancelled', [g, S.bare('abort'), insufficient]],
    ['refusal when interrupted', [g, S.bare('process_died'), insufficient]],
    ['refusal when paused', [g, insufficient, pauseI, unpricedWire('a-3')]],
  ];
  const expected = { ok: false, code: 'run_record_inconsistent', reason: 'budget_inconsistent' };
  for (const [name, steps] of cases) {
    // Re-chained: every seq and prev_hash is right, so only replay can refuse.
    assert.deepEqual(verdict(chain(steps, 2).lines, undefined), expected, name);
  }
  // The valid prefixes stop only at the missing state.
  assert.equal(reason(chain([g, insufficient], 2).lines, undefined), 'missing_state');
  assert.equal(reason(chain([g, unpriced, pauseC], 2).lines, undefined), 'missing_state');
  assert.equal(reason(chain([g, insufficient, pauseI], 2).lines, undefined), 'missing_state');
});

test('pairing: the encoder refuses a bare pause and a refusal that could not pause', () => {
  const fresh = write([]);
  const inconsistentAppend = refusedWith('budget_inconsistent');
  for (const why of ['budget_insufficient', 'cost_not_estimable'] as const) {
    assert.deepEqual(encodeNext(fresh.last.run, pause(why), AT), inconsistentAppend);
  }
  const reserved = write([budget(B.reserved('attempt-1'))]);
  assert.deepEqual(
    encodeNext(reserved.last.run, pause('budget_insufficient'), AT),
    refusedWith('budget_inconsistent'),
  );
  // Terminal or interrupted: the lifecycle would refuse the pause.
  for (const end of ['abort', 'process_died'] as const) {
    const ended = write([{ type: end }]);
    for (const record of [B.refused('a-2'), unpricedRecord('a-2')]) {
      assert.deepEqual(
        encodeNext(ended.last.run, budget(record), AT),
        refusedWith('budget_inconsistent'),
        end,
      );
    }
    assert.deepEqual(budgetEvidenceFor(ended.last.run)?.records, []);
  }
  const paused = write([budget(B.refused('a-2')), pause('budget_insufficient')]);
  assert.deepEqual(
    encodeNext(paused.last.run, budget(unpricedRecord('a-3')), AT),
    refusedWith('budget_inconsistent'),
  );
});

test('pairing: version 1 keeps a standalone budget_paused', () => {
  const one = write([pause('cost_not_estimable')], { eventSchemaVersion: 1 });
  assert.equal(one.last.run.position.state, 'paused_for_human');
  const v = verifyRunRecord(RUN_ID, concat(one.lines), one.last.state);
  assert.ok(v.ok);
  const { lines, hashes } = chain([S.genesis(), pauseWire('budget_insufficient')]);
  const state = stateText(RUN_ID, 1, hashes[1] ?? '', { state: 'paused_for_human', round: 0 });
  assert.equal(verdict(lines, state).ok, true);
});

test('a lifecycle-only version 2 run replays exactly like version 1', () => {
  const events: RecordEvent[] = [
    { type: 'plan_ready', planDigest: PLAN_DIGEST },
    { type: 'plan_approved', binding: BINDING },
    { type: 'start_round' },
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
  ];
  const one = write(events, { eventSchemaVersion: 1 });
  const two = write(events);
  assert.equal(eventSchemaVersionFor(one.last.run), 1);
  assert.equal(eventSchemaVersionFor(two.last.run), 2);
  const keys = ['position', 'genesis', 'planDigest', 'binding', 'eventCount', 'logBytes'] as const;
  for (const key of keys) {
    assert.deepEqual(two.last.run[key], one.last.run[key], key);
  }
  assert.deepEqual(two.last.run.replayedRoundApprovals, one.last.run.replayedRoundApprovals);
  const v = verifyRunRecord(RUN_ID, concat(two.lines), two.last.state);
  assert.ok(v.ok);
  assert.deepEqual(v.run, two.last.run);
  assert.deepEqual(budgetEvidenceFor(v.run)?.records, []);
});

test('budget lines count toward every limit, on append and on verification', () => {
  const { lines, last } = write([]);
  const event = budget(B.reserved('attempt-1'));
  const ok = encodeNext(last.run, event, AT);
  assert.ok(ok.ok);
  const bytes = ok.line.length - 1;
  assert.ok(bytes > last.run.largestLineBytes);
  const total = last.run.logBytes + bytes + 1;
  const append = (limits: object): EncodeResult => encodeNext(last.run, event, AT, limits);
  const tooLarge = refusedWith('too_large');
  assert.deepEqual(append({ maxLineBytes: bytes - 1 }), tooLarge);
  assert.equal(append({ maxLineBytes: bytes }).ok, true);
  assert.deepEqual(append({ maxEvents: 1 }), tooLarge);
  assert.equal(append({ maxEvents: 2 }).ok, true);
  assert.deepEqual(append({ maxLogBytes: total - 1 }), tooLarge);
  assert.equal(append({ maxLogBytes: total }).ok, true);
  const all = concat([...lines, ok.line]);
  assert.equal(all.length, total);
  const check = (limits: object): boolean | string => {
    const v = verifyRunRecord(RUN_ID, all, ok.state, limits);
    return v.ok ? true : v.reason;
  };
  assert.equal(check({ maxLineBytes: bytes }), true);
  assert.equal(check({ maxLineBytes: bytes - 1 }), 'too_large');
  assert.equal(check({ maxEvents: 2 }), true);
  assert.equal(check({ maxEvents: 1 }), 'too_large');
  assert.equal(check({ maxLogBytes: total }), true);
  assert.equal(check({ maxLogBytes: total - 1 }), 'too_large');
});

test('version constants, reason lists and evidence accessors', () => {
  assert.equal(EVENT_SCHEMA_VERSION, 1);
  assert.equal(BUDGET_EVENT_SCHEMA_VERSION, 2);
  assert.equal(STATE_SCHEMA_VERSION, 1);
  assert.deepEqual(EVENT_SCHEMA_VERSIONS, [1, 2, 3]);
  assert.ok(Object.isFrozen(EVENT_SCHEMA_VERSIONS));
  // Existing codes keep their order; the new one is appended.
  assert.deepEqual(RUN_RECORD_REASONS, [
    'too_large',
    'bad_genesis',
    'torn_line',
    'invalid_utf8',
    'malformed_line',
    'not_canonical',
    'bad_envelope',
    'sequence_mismatch',
    'prev_hash_mismatch',
    'run_id_mismatch',
    'illegal_transition',
    'binding_inconsistent',
    'missing_state',
    'malformed_state',
    'anchor_mismatch',
    'state_mismatch',
    'budget_inconsistent',
    'round_evidence_inconsistent',
  ]);
  assert.deepEqual(ENCODE_REFUSALS, [
    'unverified_run',
    'bad_genesis',
    'bad_timestamp',
    'bad_event',
    'illegal_transition',
    'binding_inconsistent',
    'too_large',
    'budget_inconsistent',
    'round_evidence_inconsistent',
  ]);
  // Budget and lifecycle wire types are disjoint.
  const lifecycle = new Set<string>([...RUN_EVENT_TYPES, 'run_created']);
  for (const type of BUDGET_EVENT_TYPES) {
    assert.ok(!lifecycle.has(type), type);
  }
  // Accessors accept only runs this module issued.
  const { last } = write([budget(B.reserved('attempt-1'))]);
  assert.throws(() => budgetEvidenceFor({ ...last.run }), TypeError);
  assert.throws(() => eventSchemaVersionFor({ ...last.run }), TypeError);
});
