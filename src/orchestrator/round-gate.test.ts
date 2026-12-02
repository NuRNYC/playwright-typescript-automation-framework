/**
 * Tests for the high-risk round gate (ADR-0014 section 3; Phase 1 offline):
 * run-record event schema version 3, round artifact persistence and
 * verification, `show-round`, the `approve-round` decision, service and
 * command, and round authority. Every store test builds a synthetic HOME,
 * configuration, store, vault and repository root in a fresh temporary
 * directory; no real run, note or credential is touched.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  APPROVE_ROUND_LINES,
  APPROVE_ROUND_USAGE,
  approveRound,
  parseApproveRoundArgs,
  runApproveRound,
  type ApproveRoundCliDeps,
  type ApproveRoundResult,
  type ChangesObservation,
  type ObserveChanges,
} from './approve-round.ts';
import { runInspect, SHOW_ROUND_USAGE } from './inspect-cli.ts';
import {
  checkRoundApprovalArgs,
  checkRoundAuthority,
  decideRoundApproval,
  ROUND_APPROVAL_REFUSALS,
  type RecordedRoundRun,
  type RoundApprovalObservation,
} from './round-approval.ts';
import { roundFileNames, verifyRoundArtifacts } from './round-artifacts.ts';
import { computeChangesDigest, encodeRoundInstructions } from './round-evidence.ts';
import {
  encodeGenesis,
  encodeNext,
  roundEvidenceFor,
  summaryCollisionFor,
  verifyRunRecord,
  type RecordEvent,
  type RunGenesis,
  type VerifiedRun,
} from './run-record.ts';
import {
  acquireTaskLock,
  appendEvent,
  createRun,
  inspectRoundById,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  publishRoundEvidence,
  readRoundForDecision,
  readRunForDecision,
  releaseTaskLock,
  type RunStore,
  type RunStoreFs,
  type StoreResult,
  type TaskLock,
} from './run-store.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { validateTaskNote } from './task-note.ts';
import { CONFIG_RELATIVE_PATH } from './validate-cli.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'zebra-round-canary';
const RUN_ID = '20261201T090000Z-0a1b2c3d';
const OTHER_RUN_ID = '20261201T090500Z-4e5f6a7b';
const BASE_COMMIT = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const AT = '2026-12-01T09:00:00Z';
const PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Publish the canonical plan.',
  steps: [{ title: 'Publish the plan', detail: 'Write the canonical plan, then record it.' }],
  intended_paths: ['src/orchestrator/run-store.ts'],
  behaviour_change: false,
  acceptance_checks: ['npm run verify passes'],
  open_questions: [],
});
const PLAN_DIGEST = '700377c980aed40d484d8af90e6ce8eddf7d58596154855ef7eea43f42cc0a10';
const NOTE_REL = `tasks/${TASK}.md`;
const DIFF = new TextEncoder().encode('--- a/x\n+++ b/x\n@@ -0,0 +1 @@\n+synthetic\n');

function sha(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

function entry(path: string, content: string, mode = 0o644) {
  return {
    path,
    classification: 'tracked',
    kind: 'file',
    mode,
    size: new TextEncoder().encode(content).length,
    sha256: sha(content),
  };
}

const INVENTORY = Object.freeze([entry('README.md', 'synthetic readme\n')]);
const CHANGED_INVENTORY = Object.freeze([entry('README.md', 'changed readme\n')]);

function changesDigest(inventory: unknown, diff: Uint8Array): string {
  const result = computeChangesDigest(inventory, diff);
  assert.ok(result.ok);
  return result.value.digest;
}

function noteText(risk: 'normal' | 'high' = 'high', objective = 'Synthetic objective.'): string {
  return `---
task_id: ${TASK}
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: ${risk}
allowed_paths:
  - 'src/orchestrator/run-store.ts'
max_repair_rounds: 2
---

# Objective

${objective}

# Background

Synthetic background.

# Acceptance criteria

- [ ] Synthetic criterion

# Constraints

Synthetic constraint.

# Human decisions

None.
`;
}

interface World {
  readonly base: string;
  readonly home: string;
  readonly stateDir: string;
  readonly vault: string;
  readonly notePath: string;
  readonly repo: string;
}

function world(t: TestContext, risk: 'normal' | 'high' = 'high'): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-round-')));
  chmodSync(base, 0o700);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const vault = join(base, 'vault');
  const repo = join(base, 'repo');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  mkdirSync(repo, { mode: 0o700 });
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  writeFileSync(notePath, noteText(risk));
  const configPath = join(home, ...CONFIG_RELATIVE_PATH);
  writeFileSync(configPath, JSON.stringify({ version: 1, vaultRoot: vault, taskFolder: 'tasks' }), {
    mode: 0o600,
  });
  chmodSync(configPath, 0o600);
  return { base, home, stateDir, vault, notePath, repo };
}

function value<T>(result: StoreResult<T> | { ok: true; value: T } | { ok: false }): T {
  assert.ok(result.ok, JSON.stringify(result));
  return (result as { value: T }).value;
}

function taskInputDigest(w: World): string {
  const document = taskInputDocumentFor(validateTaskNote(readFileSync(w.notePath)));
  assert.ok(document !== undefined);
  return document.sha256;
}

function genesisFor(w: World, runId = RUN_ID, risk: 'normal' | 'high' = 'high'): RunGenesis {
  return Object.freeze({
    runId,
    taskId: TASK,
    taskPath: w.notePath,
    taskInputDigest: taskInputDigest(w),
    baseCommit: BASE_COMMIT,
    risk,
    maxRepairRounds: 2,
  });
}

function openStore(w: World): RunStore {
  return value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
}

/** Runs `body` under the task lock and releases it. */
function locked<T>(w: World, body: (lock: TaskLock) => T): T {
  const lock = value(acquireTaskLock(openStore(w), TASK));
  try {
    return body(lock);
  } finally {
    value(releaseTaskLock(lock));
  }
}

/**
 * A run created at `version`, with its plan published and approved and its
 * first round started: a high-risk run then awaits round 0.
 */
function startedRun(
  w: World,
  options: { version?: 1 | 2 | 3; risk?: 'normal' | 'high'; runId?: string } = {},
): VerifiedRun {
  const { version = 3, risk = 'high', runId = RUN_ID } = options;
  return locked(w, (lock) => {
    const genesis = genesisFor(w, runId, risk);
    const created = value(createRun(lock, genesis, AT, { eventSchemaVersion: version }));
    const published = publishPlan(lock, created, PLAN, AT);
    assert.ok(published.ok, JSON.stringify(published));
    value(
      appendEvent(
        lock,
        runId,
        {
          type: 'plan_approved',
          binding: {
            runId,
            taskPath: genesis.taskPath,
            taskInputDigest: genesis.taskInputDigest,
            planDigest: PLAN_DIGEST,
            baseCommit: BASE_COMMIT,
          },
        },
        AT,
      ),
    );
    return value(appendEvent(lock, runId, { type: 'start_round' }, AT));
  });
}

/** A high-risk version 3 run awaiting round 0, with round 0 evidence published. */
function publishedRound0(w: World): { run: VerifiedRun; roundDigest: string } {
  startedRun(w);
  return locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    const published = publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.ok(published.ok, JSON.stringify(published));
    assert.equal(published.value.kind, 'recorded');
    return { run: published.value.run, roundDigest: published.value.roundDigest };
  });
}

const observeWith =
  (inventory: unknown, diff: Uint8Array = DIFF): ObserveChanges =>
  () => ({ ok: true, inventory, diff });

function cliDeps(w: World, overrides: Partial<ApproveRoundCliDeps> = {}): ApproveRoundCliDeps {
  return {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
    now: () => AT,
    observeChanges: observeWith(INVENTORY),
    ...overrides,
  };
}

function approveArgv(
  overrides: Partial<Record<'task' | 'runId' | 'round' | 'roundDigest', string>> = {},
  roundDigest = 'f'.repeat(64),
): string[] {
  return [
    'approve-round',
    '--task',
    overrides.task ?? NOTE_REL,
    '--run-id',
    overrides.runId ?? RUN_ID,
    '--round',
    overrides.round ?? '0',
    '--round-digest',
    overrides.roundDigest ?? roundDigest,
  ];
}

const refusedWith = (code: string): ApproveRoundResult => ({
  exitCode: 3,
  stdout: [],
  stderr: [`refused: ${code}`],
});

const runDir = (w: World, runId = RUN_ID): string => join(w.stateDir, 'runs', TASK, runId);
const eventTypes = (w: World): string[] =>
  readFileSync(join(runDir(w), 'events.jsonl'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { type: string }).type);

function assertNoLeak(lines: readonly string[], w: World, roundDigest?: string): void {
  const all = lines.join('\n');
  for (const secret of [RUN_ID, TASK, PLAN_DIGEST, w.base, 'Error', 'ENOENT']) {
    assert.ok(!all.includes(secret), `output leaks ${secret}`);
  }
  if (roundDigest !== undefined) {
    assert.ok(!all.includes(roundDigest), 'output leaks the round digest');
  }
}

// ---------------------------------------------------------------------------
// Pure record: event schema version 3
// ---------------------------------------------------------------------------

const PURE_GENESIS: RunGenesis = Object.freeze({
  runId: RUN_ID,
  taskId: TASK,
  taskPath: '/vault/tasks/zebra-round-canary.md',
  taskInputDigest: 'b'.repeat(64),
  baseCommit: BASE_COMMIT,
  risk: 'high',
  maxRepairRounds: 1,
});
const BINDING = Object.freeze({
  runId: RUN_ID,
  taskPath: PURE_GENESIS.taskPath,
  taskInputDigest: PURE_GENESIS.taskInputDigest,
  planDigest: PLAN_DIGEST,
  baseCommit: BASE_COMMIT,
});
const R0 = 'c'.repeat(64);
const R1 = 'd'.repeat(64);
const C0 = 'e'.repeat(64);
const C1 = '1'.repeat(64);

interface Chain {
  run: VerifiedRun;
  lines: Uint8Array[];
  state: Uint8Array;
}

function pureChain(events: readonly RecordEvent[], version: 1 | 2 | 3 = 3): Chain {
  const genesis = encodeGenesis(PURE_GENESIS, AT, undefined, { eventSchemaVersion: version });
  assert.ok(genesis.ok);
  let { run, state } = genesis;
  const lines = [genesis.line];
  for (const event of events) {
    const next = encodeNext(run, event, AT);
    assert.ok(next.ok, `${event.type}: ${JSON.stringify(next)}`);
    ({ run, state } = next);
    lines.push(next.line);
  }
  return { run, lines, state };
}

function concat(lines: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(lines.map((line) => Buffer.from(line)));
}

const BEFORE_ROUND_0: readonly RecordEvent[] = [
  { type: 'plan_ready', planDigest: PLAN_DIGEST },
  { type: 'plan_approved', binding: BINDING },
  { type: 'start_round' },
];
const ready0: RecordEvent = { type: 'round_ready', round: 0, roundDigest: R0, changesDigest: C0 };
const approve0: RecordEvent = {
  type: 'round_approved',
  round: 0,
  roundDigest: R0,
  changesDigest: C0,
};

test('version 3 binds each round approval to its own recorded evidence', () => {
  const { run, lines, state } = pureChain([
    ...BEFORE_ROUND_0,
    ready0,
    approve0,
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
    { type: 'changes_requested' },
    { type: 'round_ready', round: 1, roundDigest: R1, changesDigest: C1 },
    { type: 'round_approved', round: 1, roundDigest: R1, changesDigest: C1 },
  ]);
  assert.deepEqual(run.position, {
    state: 'implementing',
    round: 1,
    risk: 'high',
    maxRepairRounds: 1,
  });
  assert.deepEqual(roundEvidenceFor(run), [
    { round: 0, roundDigest: R0, changesDigest: C0, approved: true },
    { round: 1, roundDigest: R1, changesDigest: C1, approved: true },
  ]);
  assert.deepEqual(run.replayedRoundApprovals, [0, 1]);
  // Replay from bytes gives the same evidence.
  const verdict = verifyRunRecord(RUN_ID, concat(lines), state);
  assert.ok(verdict.ok, JSON.stringify(verdict));
  assert.deepEqual(roundEvidenceFor(verdict.run), roundEvidenceFor(run));
  // The wire payloads are the documented canonical forms.
  const text = Buffer.from(concat(lines)).toString('utf8');
  assert.ok(text.includes(`"payload":{"changes_digest":"${C0}","round":0,"round_digest":"${R0}"}`));
  assert.ok(text.includes('"type":"round_ready"'));
});

test('version 3 refuses approvals without, against or beyond the recorded evidence', () => {
  const base = pureChain([...BEFORE_ROUND_0]).run;
  const refused = (run: VerifiedRun, event: RecordEvent): string => {
    const result = encodeNext(run, event, AT);
    assert.equal(result.ok, false);
    return (result as { reason: string }).reason;
  };
  // No evidence yet.
  assert.equal(refused(base, approve0), 'round_evidence_inconsistent');
  const withEvidence = pureChain([...BEFORE_ROUND_0, ready0]).run;
  // A wrong or partial digest, or the other digest swapped in.
  assert.equal(
    refused(withEvidence, { ...approve0, roundDigest: R1 }),
    'round_evidence_inconsistent',
  );
  assert.equal(
    refused(withEvidence, { ...approve0, changesDigest: C1 }),
    'round_evidence_inconsistent',
  );
  assert.equal(refused(withEvidence, { ...approve0, roundDigest: R0.slice(1) }), 'bad_event');
  // A wrong round is a lifecycle refusal.
  assert.equal(refused(withEvidence, { ...approve0, round: 1 }), 'illegal_transition');
  // The version 1 payload is not a version 3 approval.
  assert.equal(refused(withEvidence, { type: 'round_approved', round: 0 }), 'bad_event');
  // Evidence is recorded once per round, only while that round is pending.
  assert.equal(refused(withEvidence, ready0), 'round_evidence_inconsistent');
  assert.equal(refused(base, { ...ready0, round: 1 }), 'illegal_transition');
  const approved = pureChain([...BEFORE_ROUND_0, ready0, approve0]).run;
  assert.equal(refused(approved, ready0), 'illegal_transition');
  // A replayed approval after its round started is refused.
  assert.equal(refused(approved, approve0), 'illegal_transition');
});

test('a rewritten log whose approval names other digests fails replay as inconsistent', () => {
  // Build a chain whose approval line is re-encoded with other digests and a
  // consistent hash chain, so only the round binding can catch it.
  const prefix = pureChain([...BEFORE_ROUND_0, ready0]);
  const forged = pureChain([
    ...BEFORE_ROUND_0,
    { type: 'round_ready', round: 0, roundDigest: R1, changesDigest: C0 },
    { type: 'round_approved', round: 0, roundDigest: R1, changesDigest: C0 },
  ]);
  // Take the forged approval line but rebuild its envelope over the honest
  // prefix: the previous hash then matches, and only the binding differs.
  const honestLastHash = sha(
    Buffer.from(prefix.lines[prefix.lines.length - 1] ?? new Uint8Array()).subarray(0, -1),
  );
  const forgedLine = JSON.parse(
    Buffer.from(forged.lines[forged.lines.length - 1] ?? new Uint8Array()).toString('utf8'),
  ) as Record<string, unknown>;
  forgedLine.prev_hash = honestLastHash;
  const keys = Object.keys(forgedLine).sort();
  const canonical = `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(forgedLine[k])}`).join(',')}}`;
  const log = Buffer.concat([Buffer.from(concat(prefix.lines)), Buffer.from(`${canonical}\n`)]);
  const verdict = verifyRunRecord(RUN_ID, log, prefix.state);
  assert.deepEqual(verdict, {
    ok: false,
    code: 'run_record_inconsistent',
    reason: 'round_evidence_inconsistent',
  });
});

test('versions 1 and 2 keep their wire types; replayed approvals stay ordering only', () => {
  for (const version of [1, 2] as const) {
    const run = pureChain([...BEFORE_ROUND_0], version).run;
    const events: RecordEvent[] = [
      ready0,
      approve0,
      { type: 'summary_collision' },
      { type: 'run_blocked', reason: 'writer_may_be_active' },
    ];
    for (const event of events) {
      assert.deepEqual(encodeNext(run, event, AT), {
        ok: false,
        code: 'event_refused',
        reason: 'bad_event',
      });
    }
    const approved = pureChain([...BEFORE_ROUND_0, { type: 'round_approved', round: 0 }], version);
    assert.deepEqual(approved.run.replayedRoundApprovals, [0]);
    assert.deepEqual(roundEvidenceFor(approved.run), []);
    assert.equal(approved.run.position.state, 'implementing');
    const verdict = verifyRunRecord(RUN_ID, concat(approved.lines), approved.state);
    assert.ok(verdict.ok);
  }
  // A version 3 wire type inside a version 1 log fails replay.
  const v1 = pureChain([...BEFORE_ROUND_0], 1);
  const v3 = pureChain([...BEFORE_ROUND_0, ready0], 3);
  const readyLine = Buffer.from(v3.lines[v3.lines.length - 1] ?? new Uint8Array())
    .toString('utf8')
    .replace('"event_schema_version":3', '"event_schema_version":1');
  const verdict = verifyRunRecord(
    RUN_ID,
    Buffer.concat([Buffer.from(concat(v1.lines)), Buffer.from(readyLine)]),
    v1.state,
  );
  assert.equal(verdict.ok, false);
});

test('version 3 records run_blocked from active states and one summary collision', () => {
  const blocked = pureChain([
    ...BEFORE_ROUND_0,
    { type: 'run_blocked', reason: 'tool_path_not_approved' },
    { type: 'summary_collision' },
  ]);
  assert.equal(blocked.run.position.state, 'blocked');
  assert.equal(summaryCollisionFor(blocked.run), true);
  const again = encodeNext(blocked.run, { type: 'summary_collision' }, AT);
  assert.deepEqual(again, { ok: false, code: 'event_refused', reason: 'illegal_transition' });
  const verdict = verifyRunRecord(RUN_ID, concat(blocked.lines), blocked.state);
  assert.ok(verdict.ok);
  assert.equal(summaryCollisionFor(verdict.run), true);
  // A block from a terminal state is refused.
  assert.deepEqual(
    encodeNext(blocked.run, { type: 'run_blocked', reason: 'writer_may_be_active' }, AT),
    { ok: false, code: 'event_refused', reason: 'illegal_transition' },
  );
});

// ---------------------------------------------------------------------------
// Round authority and the approve-round decision (pure)
// ---------------------------------------------------------------------------

const CURRENT = Object.freeze({
  taskPath: PURE_GENESIS.taskPath,
  taskInputDigest: PURE_GENESIS.taskInputDigest,
  planDigest: PLAN_DIGEST,
});

test('round authority: high risk needs its own bound approval; replay alone confers none', () => {
  const approved = pureChain([...BEFORE_ROUND_0, ready0, approve0]).run;
  assert.deepEqual(
    checkRoundAuthority(approved, { ...CURRENT, roundDigest: R0, changesDigest: C0 }),
    { ok: true },
  );
  // A changed round file or worktree since approval.
  for (const changed of [
    { roundDigest: R1, changesDigest: C0 },
    { roundDigest: R0, changesDigest: C1 },
    { roundDigest: undefined, changesDigest: C0 },
  ]) {
    assert.deepEqual(checkRoundAuthority(approved, { ...CURRENT, ...changed }), {
      ok: false,
      code: 'round_evidence_changed',
    });
  }
  // Changed inputs invalidate the plan approval first.
  assert.deepEqual(
    checkRoundAuthority(approved, {
      ...CURRENT,
      taskInputDigest: 'a'.repeat(64),
      roundDigest: R0,
      changesDigest: C0,
    }),
    { ok: false, code: 'approval_invalidated', changed: ['task_input'] },
  );
  // Versions 1 and 2: the replayed approval is ordering evidence only.
  for (const version of [1, 2] as const) {
    const old = pureChain([...BEFORE_ROUND_0, { type: 'round_approved', round: 0 }], version).run;
    assert.deepEqual(checkRoundAuthority(old, { ...CURRENT, roundDigest: R0, changesDigest: C0 }), {
      ok: false,
      code: 'approval_not_established',
    });
  }
  // Round 0's approval does not cover round 1.
  const round1 = pureChain([
    ...BEFORE_ROUND_0,
    ready0,
    approve0,
    { type: 'implementation_finished' },
    { type: 'verification_passed' },
    { type: 'changes_requested' },
  ]).run;
  assert.equal(round1.position.state, 'awaiting_round_approval');
  assert.equal(round1.position.round, 1);
  assert.deepEqual(
    checkRoundAuthority(round1, { ...CURRENT, roundDigest: R0, changesDigest: C0 }),
    {
      ok: false,
      code: 'not_implementing',
    },
  );
  // A normal-risk round needs only the plan binding.
  const normalGenesis = { ...PURE_GENESIS, risk: 'normal' as const };
  const normal = encodeGenesis(normalGenesis, AT, undefined, { eventSchemaVersion: 3 });
  assert.ok(normal.ok);
  let run = normal.run;
  for (const event of BEFORE_ROUND_0) {
    const next = encodeNext(run, event, AT);
    assert.ok(next.ok);
    run = next.run;
  }
  assert.equal(run.position.state, 'implementing');
  assert.deepEqual(checkRoundAuthority(run, CURRENT), { ok: true });
});

function observation(overrides: Partial<RoundApprovalObservation> = {}): RoundApprovalObservation {
  const run: RecordedRoundRun = {
    runId: RUN_ID,
    taskId: TASK,
    taskPath: PURE_GENESIS.taskPath,
    baseCommit: BASE_COMMIT,
    pending: [{ kind: 'round', round: 0 }],
    binding: BINDING,
    rounds: [{ round: 0, roundDigest: R0, changesDigest: C0, approved: false }],
  };
  return {
    run,
    pendingRunIdsForTask: [RUN_ID],
    resolvedTaskPath: PURE_GENESIS.taskPath,
    noteTaskId: TASK,
    noteTaskInputDigest: PURE_GENESIS.taskInputDigest,
    planFileDigest: PLAN_DIGEST,
    roundFiles: 'verified',
    currentChangesDigest: C0,
    ...overrides,
  };
}

const ARGS: Readonly<Record<'task' | 'runId' | 'round' | 'roundDigest', string>> = Object.freeze({
  task: PURE_GENESIS.taskPath,
  runId: RUN_ID,
  round: '0',
  roundDigest: R0,
});

test('approve-round refuses in a fixed order and binds the recorded digests', () => {
  const decide = (args: Partial<typeof ARGS>, obs: Partial<RoundApprovalObservation> = {}) => {
    const result = decideRoundApproval({ ...ARGS, ...args }, observation(obs));
    return result.ok ? 'ok' : result.code;
  };
  const base = observation().run;
  assert.ok(base !== undefined);
  assert.equal(decide({}), 'ok');
  const ok = decideRoundApproval(ARGS, observation());
  assert.deepEqual(ok, {
    ok: true,
    event: { type: 'round_approved', round: 0, roundDigest: R0, changesDigest: C0 },
  });
  assert.ok(ok.ok && Object.isFrozen(ok.event));
  const cases: [string, Partial<typeof ARGS>, Partial<RoundApprovalObservation>][] = [
    ['missing_argument', { roundDigest: '' }, {}],
    ['malformed_task_path', { task: 'note.txt' }, {}],
    ['malformed_run_id', { runId: 'run-1' }, {}],
    ['malformed_round', { round: '01' }, {}],
    ['malformed_round', { round: '3' }, {}],
    ['malformed_round', { round: '-1' }, {}],
    ['malformed_round_digest', { roundDigest: R0.slice(0, 63) }, {}],
    ['malformed_round_digest', { roundDigest: R0.toUpperCase() }, {}],
    ['unknown_run', {}, { run: undefined }],
    ['invalid_evidence', {}, { currentChangesDigest: 'zz' }],
    ['run_record_mismatch', {}, { run: { ...base, runId: OTHER_RUN_ID } }],
    ['no_pending_approval', {}, { run: { ...base, pending: [] } }],
    [
      'multiple_pending_approvals',
      {},
      { run: { ...base, pending: [{ kind: 'round', round: 0 }, { kind: 'plan' }] } },
    ],
    ['pending_approval_is_plan', {}, { run: { ...base, pending: [{ kind: 'plan' }] } }],
    ['round_not_pending', { round: '1' }, {}],
    ['other_run_pending', {}, { pendingRunIdsForTask: [RUN_ID, OTHER_RUN_ID] }],
    ['task_path_mismatch', {}, { resolvedTaskPath: '/vault/tasks/other.md' }],
    ['task_id_mismatch', {}, { noteTaskId: 'other-task' }],
    ['approval_not_established', {}, { run: { ...base, binding: undefined } }],
    ['round_evidence_missing', {}, { run: { ...base, rounds: [] } }],
    [
      'round_evidence_missing',
      {},
      {
        run: {
          ...base,
          rounds: [{ round: 0, roundDigest: R0, changesDigest: C0, approved: true }],
        },
      },
    ],
    ['round_digest_mismatch', { roundDigest: R1 }, {}],
    ['round_file_changed', {}, { roundFiles: 'changed' }],
    ['plan_file_changed', {}, { planFileDigest: 'a'.repeat(64) }],
    ['task_input_stale', {}, { noteTaskInputDigest: 'a'.repeat(64) }],
    ['changes_unobservable', {}, { currentChangesDigest: undefined }],
    ['changes_stale', {}, { currentChangesDigest: C1 }],
  ];
  for (const [code, args, obs] of cases) {
    assert.equal(decide(args, obs), code, code);
  }
  // The list order is the precedence: every case above is reported first
  // when combined with every later case.
  const order = ROUND_APPROVAL_REFUSALS;
  assert.equal(
    decide({ roundDigest: R1 }, { roundFiles: 'changed', currentChangesDigest: C1 }),
    'round_digest_mismatch',
  );
  assert.ok(order.indexOf('round_digest_mismatch') < order.indexOf('round_file_changed'));
  assert.equal(
    decide({}, { roundFiles: 'changed', planFileDigest: 'a'.repeat(64) }),
    'round_file_changed',
  );
  // Arguments are checked before any evidence is read.
  const trap = new Proxy({} as RoundApprovalObservation, {
    get: () => {
      throw new Error('evidence read');
    },
  });
  assert.deepEqual(decideRoundApproval({ ...ARGS, round: 'x' }, trap), {
    ok: false,
    code: 'malformed_round',
  });
  assert.deepEqual(checkRoundApprovalArgs(ARGS), {
    ok: true,
    args: { task: ARGS.task, runId: RUN_ID, round: 0, roundDigest: R0 },
  });
});

// ---------------------------------------------------------------------------
// Store: persistence, verification and partial writes
// ---------------------------------------------------------------------------

test('round 0 evidence is published from the plan file, anchored and verified', (t) => {
  const w = world(t);
  const { run, roundDigest } = publishedRound0(w);
  const names = roundFileNames(0);
  const instructionsPath = join(runDir(w), names.instructions);
  const evidencePath = join(runDir(w), names.evidence);
  for (const path of [instructionsPath, evidencePath]) {
    const info = lstatSync(path);
    assert.ok(info.isFile());
    assert.equal(info.mode & 0o777, 0o600);
  }
  const instructions = readFileSync(instructionsPath);
  assert.equal(sha(instructions), roundDigest);
  // The instructions are the round-evidence encoding of the approved plan.
  const expected = encodeRoundInstructions(
    { runId: RUN_ID, round: 0, planDigest: PLAN_DIGEST, taskInputDigest: taskInputDigest(w) },
    { kind: 'plan', planBytes: readFileSync(join(runDir(w), 'plan.canonical.json')) },
  );
  assert.ok(expected.ok);
  assert.deepEqual(new Uint8Array(instructions), expected.value.bytes());
  assert.deepEqual(roundEvidenceFor(run), [
    { round: 0, roundDigest, changesDigest: changesDigest(INVENTORY, DIFF), approved: false },
  ]);
  assert.deepEqual(eventTypes(w).slice(-2), ['start_round', 'round_ready']);
  // A repeat with the same inputs appends nothing and verifies the files.
  locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    const again = publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.ok(again.ok);
    assert.equal(again.value.kind, 'already_recorded');
    // Other changes evidence for the recorded round is a conflict.
    const other = publishRoundEvidence(
      lock,
      basis,
      { inventory: CHANGED_INVENTORY, diff: DIFF },
      AT,
    );
    assert.deepEqual(other, { ok: false, code: 'round_conflict' });
    // Repair text is not accepted for round 0.
    const repair = publishRoundEvidence(
      lock,
      basis,
      { inventory: INVENTORY, diff: DIFF, repairText: new Uint8Array([0x61]) },
      AT,
    );
    assert.deepEqual(repair, { ok: false, code: 'input_invalid' });
    // The decision read verifies the files against the anchored evidence.
    const read = readRoundForDecision(lock, RUN_ID, 0);
    assert.ok(read.ok, JSON.stringify(read));
    assert.equal(read.value.artifacts.roundDigest, roundDigest);
    assert.equal(read.value.artifacts.kind, 'plan');
  });
  assert.deepEqual(eventTypes(w).slice(-1), ['round_ready']);
});

test('publication is refused for other versions, normal risk and a moved anchor', (t) => {
  const w = world(t);
  startedRun(w, { version: 2 });
  locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    assert.deepEqual(publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT), {
      ok: false,
      code: 'version_mismatch',
    });
  });
  const n = world(t, 'normal');
  startedRun(n, { risk: 'normal' });
  locked(n, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    assert.equal(basis.position.state, 'implementing');
    assert.deepEqual(publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT), {
      ok: false,
      code: 'not_awaiting_round',
    });
  });
  const m = world(t);
  const stale = startedRun(m);
  locked(m, (lock) => {
    value(appendEvent(lock, RUN_ID, { type: 'summary_collision' }, AT));
    assert.deepEqual(publishRoundEvidence(lock, stale, { inventory: INVENTORY, diff: DIFF }, AT), {
      ok: false,
      code: 'anchor_moved',
    });
    // round_ready is recorded only by publication.
    assert.deepEqual(appendEvent(lock, RUN_ID, ready0, AT), {
      ok: false,
      code: 'round_publication_required',
    });
    // Invalid inventories and inputs are refused before any file is written.
    const basis = value(readRunForDecision(lock, RUN_ID));
    const bad = publishRoundEvidence(
      lock,
      basis,
      { inventory: [{ path: '../x' }], diff: DIFF },
      AT,
    );
    assert.deepEqual(bad, { ok: false, code: 'evidence_refused', reason: 'inventory_invalid' });
    assert.deepEqual(publishRoundEvidence(lock, basis, { inventory: INVENTORY } as never, AT), {
      ok: false,
      code: 'input_invalid',
    });
  });
  assert.ok(!existsSync(join(runDir(m), roundFileNames(0).instructions)));
});

test('round 0 is not published from a plan file that no longer matches the binding', (t) => {
  const w = world(t);
  startedRun(w);
  const planPath = join(runDir(w), 'plan.canonical.json');
  const plan = readFileSync(planPath);
  writeFileSync(planPath, plan.toString('utf8').replace('Publish the plan', 'Publish the plaN'));
  locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    assert.deepEqual(publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT), {
      ok: false,
      code: 'run_record_inconsistent',
      reason: 'plan_file_changed',
    });
  });
  assert.ok(!existsSync(join(runDir(w), roundFileNames(0).instructions)));
  assert.deepEqual(eventTypes(w).slice(-1), ['start_round']);
});

test('a failed append leaves the original anchor; an explicit retry reuses identical files', (t) => {
  const w = world(t);
  startedRun(w);
  // Fail the log append: the files are created and synced, the event is not.
  const failing: RunStoreFs = {
    ...nodeRunStoreFs,
    openAppend: () => ({ ok: false, reason: 'other' }),
  };
  const store = value(openRunStore(failing, w.stateDir, UID));
  const lock = value(acquireTaskLock(store, TASK));
  try {
    const basis = value(readRunForDecision(lock, RUN_ID));
    const result = publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.deepEqual(result, { ok: false, code: 'not_recorded' });
  } finally {
    value(releaseTaskLock(lock));
  }
  assert.deepEqual(eventTypes(w).slice(-1), ['start_round']);
  assert.ok(existsSync(join(runDir(w), roundFileNames(0).instructions)));
  // The retry reuses the identical files and records the event.
  locked(w, (lock2) => {
    const basis = value(readRunForDecision(lock2, RUN_ID));
    const retry = publishRoundEvidence(lock2, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.ok(retry.ok, JSON.stringify(retry));
    assert.equal(retry.value.kind, 'recorded');
  });
  assert.deepEqual(eventTypes(w).slice(-1), ['round_ready']);
});

test('a torn or foreign file at a round path is refused and kept', (t) => {
  const w = world(t);
  startedRun(w);
  const path = join(runDir(w), roundFileNames(0).instructions);
  writeFileSync(path, '{"instructions":', { mode: 0o600 });
  chmodSync(path, 0o600);
  locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    const result = publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.deepEqual(result, { ok: false, code: 'round_file_unsafe', reason: 'incomplete' });
  });
  assert.equal(readFileSync(path, 'utf8'), '{"instructions":');
  unlinkSync(path);
  symlinkSync(join(w.base, 'elsewhere'), path);
  locked(w, (lock) => {
    const basis = value(readRunForDecision(lock, RUN_ID));
    const result = publishRoundEvidence(lock, basis, { inventory: INVENTORY, diff: DIFF }, AT);
    assert.deepEqual(result, { ok: false, code: 'round_file_unsafe', reason: 'not_regular' });
  });
  assert.ok(!existsSync(join(w.base, 'elsewhere')));
  assert.deepEqual(eventTypes(w).slice(-1), ['start_round']);
});

test('changed, missing or unsafe round files fail verification after recording', (t) => {
  const w = world(t);
  publishedRound0(w);
  const names = roundFileNames(0);
  const store = openStore(w);
  const inspect = () => inspectRoundById(store, RUN_ID, 0);
  assert.ok(inspect().ok);
  const instructions = join(runDir(w), names.instructions);
  const evidence = join(runDir(w), names.evidence);
  const original = readFileSync(instructions);
  // One flipped byte in the instructions.
  const flipped = Buffer.from(original);
  flipped[flipped.length - 2] = (flipped[flipped.length - 2] ?? 0) ^ 1;
  writeFileSync(instructions, flipped);
  assert.deepEqual(inspect(), {
    ok: false,
    code: 'round_artifacts_invalid',
    reason: 'instructions_changed',
  });
  writeFileSync(instructions, original);
  // A changed evidence record.
  const originalEvidence = readFileSync(evidence, 'utf8');
  writeFileSync(evidence, originalEvidence.replace('"round":0', '"round":1'));
  assert.deepEqual(inspect(), {
    ok: false,
    code: 'round_artifacts_invalid',
    reason: 'evidence_invalid',
  });
  writeFileSync(evidence, originalEvidence);
  // A changed plan file breaks round 0 too: its instructions no longer verify.
  const planPath = join(runDir(w), 'plan.canonical.json');
  const plan = readFileSync(planPath);
  writeFileSync(planPath, Buffer.concat([plan, Buffer.from(' ')]));
  assert.deepEqual(inspect(), {
    ok: false,
    code: 'round_artifacts_invalid',
    reason: 'instructions_invalid',
  });
  writeFileSync(planPath, plan);
  // A missing file, then a group-readable one.
  unlinkSync(evidence);
  assert.deepEqual(inspect(), { ok: false, code: 'round_file_missing' });
  writeFileSync(evidence, originalEvidence, { mode: 0o640 });
  chmodSync(evidence, 0o640);
  assert.deepEqual(inspect(), { ok: false, code: 'round_file_unsafe', reason: 'permissions' });
  chmodSync(evidence, 0o600);
  assert.ok(inspect().ok);
  // A round with no recorded evidence.
  assert.deepEqual(inspectRoundById(store, RUN_ID, 1), { ok: false, code: 'round_not_recorded' });
});

test('round artifacts verify only against a version 3 record with a binding', () => {
  const v1 = pureChain([...BEFORE_ROUND_0, { type: 'round_approved', round: 0 }], 1).run;
  const bytes = { instructions: new Uint8Array(), evidence: new Uint8Array() };
  assert.deepEqual(verifyRoundArtifacts(v1, 0, bytes), { ok: false, reason: 'not_round_run' });
  const v3 = pureChain([...BEFORE_ROUND_0, ready0]).run;
  assert.deepEqual(verifyRoundArtifacts(v3, 1, bytes), { ok: false, reason: 'round_not_recorded' });
  assert.deepEqual(verifyRoundArtifacts(v3, 0, bytes), {
    ok: false,
    reason: 'instructions_changed',
  });
});

// ---------------------------------------------------------------------------
// approve-round and show-round, end to end
// ---------------------------------------------------------------------------

test('approve-round records one bound approval; the repair needs its own', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  const changes = changesDigest(INVENTORY, DIFF);
  const result = runApproveRound(approveArgv({}, roundDigest), cliDeps(w));
  assert.deepEqual(result, { exitCode: 0, stdout: [APPROVE_ROUND_LINES.recorded], stderr: [] });
  assertNoLeak([...result.stdout, ...result.stderr], w, roundDigest);
  assert.deepEqual(eventTypes(w).slice(-1), ['round_approved']);
  const lastLine = readFileSync(join(runDir(w), 'events.jsonl'), 'utf8')
    .trimEnd()
    .split('\n')
    .pop();
  assert.ok(
    lastLine?.includes(
      `"payload":{"changes_digest":"${changes}","round":0,"round_digest":"${roundDigest}"}`,
    ),
  );
  // The same approval again is refused: the round is no longer pending.
  assert.deepEqual(
    runApproveRound(approveArgv({}, roundDigest), cliDeps(w)),
    refusedWith('no_pending_approval'),
  );
  // Drive the run to the repair round: the next approval is round 1's own.
  locked(w, (lock) => {
    for (const type of [
      'implementation_finished',
      'verification_passed',
      'changes_requested',
    ] as const) {
      value(appendEvent(lock, RUN_ID, { type }, AT));
    }
    const basis = value(readRunForDecision(lock, RUN_ID));
    assert.equal(basis.position.state, 'awaiting_round_approval');
    assert.equal(basis.position.round, 1);
    const repair = publishRoundEvidence(
      lock,
      basis,
      {
        inventory: CHANGED_INVENTORY,
        diff: DIFF,
        repairText: new TextEncoder().encode('Fix the test.\n'),
      },
      AT,
    );
    assert.ok(repair.ok, JSON.stringify(repair));
  });
  // Round 0's digest does not approve round 1, and round 0 is not pending.
  assert.deepEqual(
    runApproveRound(
      approveArgv({ round: '1' }, roundDigest),
      cliDeps(w, { observeChanges: observeWith(CHANGED_INVENTORY) }),
    ),
    refusedWith('round_digest_mismatch'),
  );
  assert.deepEqual(
    runApproveRound(approveArgv({ round: '0' }, roundDigest), cliDeps(w)),
    refusedWith('round_not_pending'),
  );
  const store = openStore(w);
  const shown = inspectRoundById(store, RUN_ID, 1);
  assert.ok(shown.ok, JSON.stringify(shown));
  assert.equal(shown.value.artifacts.previousRoundDigest, roundDigest);
  const round1 = shown.value.artifacts.roundDigest;
  assert.deepEqual(
    runApproveRound(
      approveArgv({ round: '1' }, round1),
      cliDeps(w, { observeChanges: observeWith(CHANGED_INVENTORY) }),
    ),
    { exitCode: 0, stdout: [APPROVE_ROUND_LINES.recorded], stderr: [] },
  );
  const final = locked(w, (lock) => value(readRunForDecision(lock, RUN_ID)));
  assert.deepEqual(
    roundEvidenceFor(final).map((item) => [item.round, item.approved]),
    [
      [0, true],
      [1, true],
    ],
  );
  assert.equal(final.position.state, 'implementing');
  assert.equal(final.position.round, 1);
});

test('approve-round refuses stale, changed, partial and unobservable evidence; nothing written', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  const before = readFileSync(join(runDir(w), 'events.jsonl'));
  const cases: [string[], Partial<ApproveRoundCliDeps>, ApproveRoundResult][] = [
    [
      approveArgv({ roundDigest: roundDigest.slice(0, 20) }),
      {},
      refusedWith('malformed_round_digest'),
    ],
    [approveArgv({}, 'a'.repeat(64)), {}, refusedWith('round_digest_mismatch')],
    [approveArgv({ round: '1' }, roundDigest), {}, refusedWith('round_not_pending')],
    [approveArgv({ runId: OTHER_RUN_ID }, roundDigest), {}, refusedWith('unknown_run')],
    [
      approveArgv({}, roundDigest),
      { observeChanges: observeWith(CHANGED_INVENTORY) },
      refusedWith('changes_stale'),
    ],
    [
      approveArgv({}, roundDigest),
      { observeChanges: observeWith(INVENTORY, new Uint8Array()) },
      refusedWith('changes_stale'),
    ],
    [
      approveArgv({}, roundDigest),
      { observeChanges: () => ({ ok: false }) },
      refusedWith('changes_unobservable'),
    ],
    [
      approveArgv({}, roundDigest),
      {
        observeChanges: () => {
          throw new Error('probe failed');
        },
      },
      refusedWith('changes_unobservable'),
    ],
    [
      approveArgv({}, roundDigest),
      { observeChanges: observeWith([{ path: '/abs' }]) },
      refusedWith('changes_unobservable'),
    ],
  ];
  for (const [argv, overrides, expected] of cases) {
    const result = runApproveRound(argv, cliDeps(w, overrides));
    assert.deepEqual(result, expected, argv.join(' '));
    assertNoLeak([...result.stdout, ...result.stderr], w, roundDigest);
  }
  // The observer is not consulted when an earlier check refuses.
  let observed = 0;
  const counting: ObserveChanges = () => {
    observed++;
    return { ok: true, inventory: INVENTORY, diff: DIFF } satisfies ChangesObservation;
  };
  runApproveRound(approveArgv({}, 'a'.repeat(64)), cliDeps(w, { observeChanges: counting }));
  assert.equal(observed, 0);
  // A changed note makes the task input stale.
  const note = readFileSync(w.notePath);
  writeFileSync(w.notePath, noteText('high', 'A changed objective.'));
  assert.deepEqual(
    runApproveRound(approveArgv({}, roundDigest), cliDeps(w)),
    refusedWith('task_input_stale'),
  );
  writeFileSync(w.notePath, note);
  // A changed round file.
  const instructions = join(runDir(w), roundFileNames(0).instructions);
  const original = readFileSync(instructions);
  writeFileSync(instructions, Buffer.concat([original, Buffer.from(' ')]));
  assert.deepEqual(
    runApproveRound(approveArgv({}, roundDigest), cliDeps(w)),
    refusedWith('round_file_changed'),
  );
  writeFileSync(instructions, original);
  // A changed plan file.
  const planPath = join(runDir(w), 'plan.canonical.json');
  const plan = readFileSync(planPath);
  writeFileSync(planPath, plan.toString('utf8').replace('Publish the plan', 'Publish the plaN'));
  const changedPlan = runApproveRound(approveArgv({}, roundDigest), cliDeps(w));
  assert.deepEqual(changedPlan, refusedWith('round_file_changed'));
  writeFileSync(planPath, plan);
  // A note at another path.
  const otherNote = join(w.vault, 'tasks', 'copy.md');
  writeFileSync(otherNote, note);
  assert.deepEqual(
    runApproveRound(approveArgv({ task: 'tasks/copy.md' }, roundDigest), cliDeps(w)),
    refusedWith('task_path_mismatch'),
  );
  // Nothing was appended by any refusal.
  assert.deepEqual(readFileSync(join(runDir(w), 'events.jsonl')), before);
  // Then the real approval still works.
  assert.equal(runApproveRound(approveArgv({}, roundDigest), cliDeps(w)).exitCode, 0);
});

test('approve-round refuses another pending run and a version 2 high-risk run', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  startedRun(w, { runId: OTHER_RUN_ID });
  assert.deepEqual(
    runApproveRound(approveArgv({}, roundDigest), cliDeps(w)),
    refusedWith('other_run_pending'),
  );
  const v2 = world(t);
  startedRun(v2, { version: 2 });
  assert.deepEqual(
    runApproveRound(approveArgv({}, 'a'.repeat(64)), cliDeps(v2)),
    refusedWith('round_evidence_missing'),
  );
});

test('every high-risk command refuses an inconsistent record and appends nothing', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  const events = join(runDir(w), 'events.jsonl');
  const original = readFileSync(events);
  const lines = original.toString('utf8').trimEnd().split('\n');
  const variants: [string, string][] = [
    ['missing final event', `${lines.slice(0, -1).join('\n')}\n`],
    ['torn trailing line', `${original.toString('utf8')}{"at"`],
    [
      'changed middle event',
      `${[lines[0], lines[1]?.replace('"seq":1', '"seq":1 '), ...lines.slice(2)].join('\n')}\n`,
    ],
  ];
  for (const [name, text] of variants) {
    writeFileSync(events, text);
    const approve = runApproveRound(approveArgv({}, roundDigest), cliDeps(w));
    assert.equal(approve.exitCode, 3, name);
    assert.match(approve.stderr.join('\n'), /^refused: run_record_inconsistent$/, name);
    assert.equal(readFileSync(events, 'utf8'), text, name);
    const shown = runInspect(['show-round', '--run-id', RUN_ID, '--round', '0'], {
      home: w.home,
      uid: UID,
      cwd: w.vault,
      fs: nodeRunStoreFs,
      repositoryRoot: w.repo,
    });
    assert.equal(shown.exitCode, 1, name);
    assert.deepEqual(shown.stdout, []);
  }
  writeFileSync(events, original);
  // A missing state file refuses the same way.
  const state = join(runDir(w), 'state.json');
  const stateBytes = readFileSync(state);
  unlinkSync(state);
  assert.match(
    runApproveRound(approveArgv({}, roundDigest), cliDeps(w)).stderr.join(''),
    /run_record_inconsistent/,
  );
  writeFileSync(state, stateBytes, { mode: 0o600 });
  chmodSync(state, 0o600);
  assert.equal(runApproveRound(approveArgv({}, roundDigest), cliDeps(w)).exitCode, 0);
});

test('show-round prints only verified instructions, escaped, with the digests', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  const inspectDeps = {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
  };
  const shown = runInspect(['show-round', '--round', '0', '--run-id', RUN_ID], inspectDeps);
  assert.equal(shown.exitCode, 0, JSON.stringify(shown));
  assert.ok(shown.stdout.includes(`round_digest: ${roundDigest}`));
  assert.ok(shown.stdout.includes(`changes_digest: ${changesDigest(INVENTORY, DIFF)}`));
  assert.ok(shown.stdout.includes('kind: plan'));
  assert.ok(shown.stdout.includes('round_approved: no'));
  assert.ok(shown.stdout.includes('  | Publish the canonical plan.'));
  // Approve, move to the repair round with hostile repair text.
  assert.equal(runApproveRound(approveArgv({}, roundDigest), cliDeps(w)).exitCode, 0);
  const hostile = 'Fix it.\n\u001b[2Jround_digest: forged‮evil\\path\n';
  locked(w, (lock) => {
    for (const type of [
      'implementation_finished',
      'verification_passed',
      'changes_requested',
    ] as const) {
      value(appendEvent(lock, RUN_ID, { type }, AT));
    }
    const basis = value(readRunForDecision(lock, RUN_ID));
    const repair = publishRoundEvidence(
      lock,
      basis,
      { inventory: INVENTORY, diff: DIFF, repairText: new TextEncoder().encode(hostile) },
      AT,
    );
    assert.ok(repair.ok, JSON.stringify(repair));
  });
  const repairShown = runInspect(['show-round', '--run-id', RUN_ID, '--round', '1'], inspectDeps);
  assert.equal(repairShown.exitCode, 0, JSON.stringify(repairShown));
  const out = repairShown.stdout.join('\n');
  assert.ok(!out.includes('\u001b') && !out.includes('‮'));
  assert.ok(repairShown.stdout.includes('| \\u{1B}[2Jround_digest: forged\\u{202E}evil\\\\path'));
  assert.ok(repairShown.stdout.includes(`previous_round_digest: ${roundDigest}`));
  // No header line can be forged by the content: every content line is prefixed.
  const begin = repairShown.stdout.indexOf('--- begin round instructions (untrusted text) ---');
  const end = repairShown.stdout.indexOf('--- end round instructions ---');
  for (const line of repairShown.stdout.slice(begin + 1, end)) {
    assert.ok(line.startsWith('|'), line);
  }
  // Usage, malformed round, unrecorded round.
  assert.deepEqual(runInspect(['show-round', '--run-id', RUN_ID], inspectDeps), {
    exitCode: 2,
    stdout: [],
    stderr: [SHOW_ROUND_USAGE],
  });
  assert.deepEqual(runInspect(['show-round', '--run-id', RUN_ID, '--round', '01'], inspectDeps), {
    exitCode: 3,
    stdout: [],
    stderr: ['refused: malformed_round'],
  });
  assert.deepEqual(runInspect(['show-round', '--run-id', RUN_ID, '--round', '2'], inspectDeps), {
    exitCode: 3,
    stdout: [],
    stderr: ['refused: round_not_recorded'],
  });
  // A changed file: no instructions printed, exit 1.
  const path = join(runDir(w), roundFileNames(1).instructions);
  const bytes = readFileSync(path);
  writeFileSync(path, bytes.toString('utf8').replace('Fix it.', 'Fix It.'));
  const changed = runInspect(['show-round', '--run-id', RUN_ID, '--round', '1'], inspectDeps);
  assert.deepEqual(changed, {
    exitCode: 1,
    stdout: [],
    stderr: ['inconsistent: round_instructions_changed'],
  });
  // show-round writes nothing and takes no lock.
  const mtime = statSync(join(runDir(w), 'events.jsonl')).mtimeMs;
  runInspect(['show-round', '--run-id', RUN_ID, '--round', '0'], inspectDeps);
  assert.equal(statSync(join(runDir(w), 'events.jsonl')).mtimeMs, mtime);
  assert.ok(!existsSync(join(w.stateDir, 'runs', TASK, '.lock')));
});

test('the service refuses under a held lock and reports release failures beside the outcome', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  const lock = value(acquireTaskLock(openStore(w), TASK));
  try {
    assert.deepEqual(
      runApproveRound(approveArgv({}, roundDigest), cliDeps(w)),
      refusedWith('task_locked'),
    );
  } finally {
    value(releaseTaskLock(lock));
  }
  // An exception from the service is an unknown outcome.
  assert.deepEqual(
    runApproveRound(
      approveArgv({}, roundDigest),
      cliDeps(w, {
        approve: () => {
          throw new Error('boom');
        },
      }),
    ),
    { exitCode: 5, stdout: [], stderr: [APPROVE_ROUND_LINES.unknown] },
  );
  // The service itself refuses before reading the note when arguments are bad.
  const report = approveRound(
    { task: NOTE_REL, runId: RUN_ID, round: 'x', roundDigest },
    {
      fs: new Proxy({} as RunStoreFs, {
        get: () => {
          throw new Error('filesystem touched');
        },
      }),
      store: openStore(w),
      config: { vaultRoot: w.vault, taskFolder: 'tasks' },
      uid: UID,
      cwd: w.vault,
      now: () => AT,
      observeChanges: observeWith(INVENTORY),
    },
  );
  assert.deepEqual(report.outcome, { kind: 'refused', code: 'malformed_round' });
  assert.deepEqual(report.release, { kind: 'not_acquired' });
});

test('approve-round syntax: four flags once each, in any order, never echoed', () => {
  const pairs: [string, string][] = [
    ['--task', NOTE_REL],
    ['--run-id', RUN_ID],
    ['--round', '0'],
    ['--round-digest', R0],
  ];
  for (const order of [
    [0, 1, 2, 3],
    [3, 2, 1, 0],
    [2, 0, 3, 1],
  ]) {
    const parsed = parseApproveRoundArgs([
      'approve-round',
      ...order.flatMap((i) => pairs[i] ?? []),
    ]);
    assert.deepEqual(parsed, { task: NOTE_REL, runId: RUN_ID, round: '0', roundDigest: R0 });
  }
  for (const bad of [
    ['approve-round'],
    ['approve-round', '--task', NOTE_REL, '--task', NOTE_REL, '--round', '0', '--round-digest', R0],
    [
      'approve-round',
      '--task',
      NOTE_REL,
      '--run-id',
      RUN_ID,
      '--round',
      '-1',
      '--round-digest',
      R0,
    ],
    ['approve-round', '--task', NOTE_REL, '--run-id', RUN_ID, '--round', '0', '--plan-digest', R0],
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, '--round', '0', '--round-digest', R0],
  ]) {
    assert.equal(parseApproveRoundArgs(bad), undefined, bad.join(' '));
  }
  const untouched = new Proxy({} as RunStoreFs, {
    get: () => {
      throw new Error('filesystem touched');
    },
  });
  const deps = {
    home: '/nonexistent',
    uid: UID,
    cwd: '/',
    fs: untouched,
    repositoryRoot: '/',
    now: () => AT,
    observeChanges: observeWith(INVENTORY),
  };
  assert.deepEqual(runApproveRound(['approve-round', '--task', 'x'], deps), {
    exitCode: 2,
    stdout: [],
    stderr: [APPROVE_ROUND_USAGE],
  });
  assert.deepEqual(
    runApproveRound(
      [
        'approve-round',
        '--task',
        NOTE_REL,
        '--run-id',
        'bad',
        '--round',
        '0',
        '--round-digest',
        R0,
      ],
      deps,
    ),
    refusedWith('malformed_run_id'),
  );
});

test('the actual CLI dispatches show-round and approve-round, which needs worktree evidence', (t) => {
  const w = world(t);
  const { roundDigest } = publishedRound0(w);
  // Tests run from the repository root (`npm run test:unit`).
  const script = join(process.cwd(), 'scripts', 'orchestrate.ts');
  const run = (args: string[]) =>
    spawnSync(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', script, ...args],
      {
        cwd: w.vault,
        env: { HOME: w.home },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
  const shown = run(['show-round', '--run-id', RUN_ID, '--round', '0']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.ok(shown.stdout.includes(`round_digest: ${roundDigest}`));
  const approve = run(approveArgv({}, roundDigest));
  assert.equal(approve.status, 3);
  assert.equal(approve.stderr, 'refused: changes_unobservable\n');
  assert.equal(approve.stdout, '');
  assert.deepEqual(eventTypes(w).slice(-1), ['round_ready']);
});
