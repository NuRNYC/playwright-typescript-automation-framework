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
import {
  ENCODE_REFUSALS,
  EVENT_SCHEMA_VERSION,
  RUN_RECORD_LIMITS,
  RUN_RECORD_REASONS,
  STATE_SCHEMA_VERSION,
  ZERO_HASH,
  bindingFor,
  encodeGenesis,
  encodeNext,
  recordedRunFor,
  verifyRunRecord,
  type EncodeResult,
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
function chain(steps: readonly Step[]): { lines: string[]; hashes: string[] } {
  const lines: string[] = [];
  const hashes: string[] = [];
  steps.forEach((step, seq) => {
    const line = canon({
      at: step.at ?? '2026-11-30T12:00:00Z',
      event_schema_version: 1,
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
