/**
 * Unit tests for offline plan approval (ADR-0014 section 3, approval
 * command). Each test uses its own real temporary directory (resolved with
 * `realpath`, mode 0700) holding a vault with one task note and a run store,
 * and removes it afterwards. Faults are injected by wrapping the real
 * adapter; no child process is started and nothing leaves the directory.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { approvePlan, type ApprovePlanDeps, type ApprovePlanReport } from './approve-plan.ts';
import type { ApprovalArgs } from './approval-binding.ts';
import type { RunGenesis } from './run-record.ts';
import {
  APPROVAL_RECORD_CODES,
  TASK_RUN_CODES,
  TASK_RUN_LIMITS,
  acquireTaskLock,
  appendEvent,
  createRun,
  listTaskRuns,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  readPlanFileDigest,
  readRunForDecision,
  recordPlanApproval,
  releaseTaskLock,
  type RunStore,
  type RunStoreFs,
  type StoreResult,
  type TaskLock,
} from './run-store.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { validateTaskNote } from './task-note.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'approval-task';
const RUN_ID = '20261130T122332Z-3fa9c1d2';
const SIBLING = '20261201T080000Z-0badc0de';
const THIRD = '20261202T090000Z-00c0ffee';
const BASE_COMMIT = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const AT = ['2026-11-30T12:23:32Z', '2026-11-30T12:25:00Z', '2026-11-30T12:30:00Z'] as const;
const APPROVED_AT = '2026-11-30T13:00:00Z';
/** The plan fixture from the run-store tests, and its digest. */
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

function noteText(taskId = TASK, objective = 'Synthetic objective text.'): string {
  return `---
task_id: ${taskId}
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: normal
allowed_paths: []
max_repair_rounds: 2
---

# Objective

${objective}

# Background

Synthetic background text.

# Acceptance criteria

- [ ] Synthetic criterion

# Constraints

Synthetic constraint.

# Human decisions

None.
`;
}

function digestOf(text: string): string {
  const document = taskInputDocumentFor(validateTaskNote(new TextEncoder().encode(text)));
  assert.ok(document !== undefined);
  return document.sha256;
}

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface World {
  readonly base: string;
  readonly root: string;
  readonly vault: string;
  readonly notePath: string;
  readonly taskInputDigest: string;
}

/** A fresh vault with one valid note, and an empty store root. */
function world(t: TestContext): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'approve-plan-')));
  chmodSync(base, 0o700);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const vault = join(base, 'vault');
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  const root = join(base, 'store');
  mkdirSync(root, { mode: 0o700 });
  chmodSync(root, 0o700);
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  writeFileSync(notePath, noteText());
  return { base, root, vault, notePath, taskInputDigest: digestOf(noteText()) };
}

function value<T>(result: StoreResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function openStore(w: World, fs: RunStoreFs = nodeRunStoreFs): RunStore {
  return value(openRunStore(fs, w.root, UID));
}

function genesis(w: World, runId: string, overrides: Partial<RunGenesis> = {}): RunGenesis {
  return Object.freeze({
    runId,
    taskId: TASK,
    taskPath: w.notePath,
    taskInputDigest: w.taskInputDigest,
    baseCommit: BASE_COMMIT,
    risk: 'normal',
    maxRepairRounds: 2,
    ...overrides,
  });
}

type Stage = 'planning' | 'awaiting_plan' | 'plan_approved' | 'awaiting_round';

/** Creates a run and advances it to `stage` through the store's entry points. */
function makeRun(w: World, runId: string, stage: Stage, extra: Partial<RunGenesis> = {}): void {
  const store = openStore(w);
  const lock = value(acquireTaskLock(store, TASK));
  try {
    const risky: Partial<RunGenesis> = stage === 'awaiting_round' ? { risk: 'high' } : {};
    const g = genesis(w, runId, { ...risky, ...extra });
    const created = value(createRun(lock, g, AT[0]));
    if (stage === 'planning') {
      return;
    }
    const published = publishPlan(lock, created, PLAN, AT[1]);
    assert.ok(published.ok, JSON.stringify(published));
    if (stage === 'awaiting_plan') {
      return;
    }
    const binding = {
      runId,
      taskPath: g.taskPath,
      taskInputDigest: g.taskInputDigest,
      planDigest: PLAN_DIGEST,
      baseCommit: g.baseCommit,
    };
    value(appendEvent(lock, runId, { type: 'plan_approved', binding }, AT[2]));
    if (stage === 'awaiting_round') {
      value(appendEvent(lock, runId, { type: 'start_round' }, AT[2]));
    }
  } finally {
    value(releaseTaskLock(lock));
  }
}

const runDir = (w: World, runId = RUN_ID): string => join(w.root, 'runs', TASK, runId);
const lockPath = (w: World): string => join(w.root, 'runs', TASK, '.lock');
const planPath = (w: World, runId = RUN_ID): string =>
  join(runDir(w, runId), 'plan.canonical.json');

/** SHA-256 of every file under the run directory, plus the note. */
function snapshot(w: World, runId = RUN_ID): Record<string, string> {
  const out: Record<string, string> = { note: sha(readFileSync(w.notePath)) };
  for (const name of ['events.jsonl', 'state.json', 'state.json.tmp', 'plan.canonical.json']) {
    const path = join(runDir(w, runId), name);
    if (existsSync(path)) {
      out[name] = sha(readFileSync(path));
    }
  }
  return out;
}

function lines(w: World, runId = RUN_ID): string[] {
  return readFileSync(join(runDir(w, runId), 'events.jsonl'), 'utf8')
    .trimEnd()
    .split('\n');
}

function args(overrides: ApprovalArgs = {}): ApprovalArgs {
  return { task: 'tasks/approval-task.md', runId: RUN_ID, planDigest: PLAN_DIGEST, ...overrides };
}

interface Call {
  readonly report: ApprovePlanReport;
  readonly nowCalls: number;
}

/** Runs `approvePlan` with the note given relative to the vault. */
function approve(w: World, request = args(), fs: RunStoreFs = nodeRunStoreFs): Call {
  let nowCalls = 0;
  const deps: ApprovePlanDeps = {
    fs,
    store: openStore(w, fs),
    config: { vaultRoot: w.vault, taskFolder: 'tasks' },
    uid: UID,
    cwd: w.vault,
    now: () => {
      nowCalls++;
      return APPROVED_AT;
    },
  };
  return { report: approvePlan(request, deps), nowCalls };
}

/** The outcome as `kind`, `kind/code` or `kind/code/reason`. */
function outcome(report: ApprovePlanReport): string {
  const o = report.outcome;
  switch (o.kind) {
    case 'approved':
    case 'recorded_sync_unconfirmed':
      return o.kind;
    case 'store_refused':
      return 'reason' in o.refusal
        ? `${o.kind}/${o.refusal.code}/${String(o.refusal.reason)}`
        : `${o.kind}/${o.refusal.code}`;
    case 'plan_file_refused':
      return 'reason' in o ? `${o.kind}/${o.code}/${o.reason}` : `${o.kind}/${o.code}`;
    default:
      return `${o.kind}/${o.code}`;
  }
}

function release(report: ApprovePlanReport): string {
  return report.release.kind === 'release_failed'
    ? `release_failed/${report.release.refusal.code}`
    : report.release.kind;
}

type Hook = (name: keyof RunStoreFs, args: unknown[], call: () => unknown) => unknown;

function wrap(base: RunStoreFs, hook: Hook): RunStoreFs {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base) as (keyof RunStoreFs)[]) {
    const fn = base[key] as (...a: unknown[]) => unknown;
    out[key] = (...a: unknown[]): unknown => hook(key, a, () => fn(...a));
  }
  return out as unknown as RunStoreFs;
}

const fileName = (v: unknown): string => (typeof v === 'string' ? basename(v) : '');

function isOpened(result: unknown): result is { ok: true; fd: number } {
  return typeof result === 'object' && result !== null && 'fd' in result;
}

/**
 * Wraps the real adapter, naming descriptors by the file they were opened
 * for, and calls `hook` with that name for every call.
 */
type NamedHook = (name: keyof RunStoreFs, file: string, call: () => unknown) => unknown;

function named(hook: NamedHook): RunStoreFs {
  const fds = new Map<number, string>();
  return wrap(nodeRunStoreFs, (name, a, call) => {
    const file = typeof a[0] === 'number' ? (fds.get(a[0]) ?? '') : fileName(a[0]);
    const result = hook(name, file, call);
    if (name === 'openDirectory' && typeof result === 'number') {
      fds.set(result, fileName(a[0]));
    }
    if ((name === 'open' || name === 'openNew' || name === 'openAppend') && isOpened(result)) {
      fds.set(result.fd, fileName(a[0]));
    }
    return result;
  });
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

test('arguments are checked before any file access', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  const before = snapshot(w);
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _a, call) => {
    calls++;
    return call();
  });
  const store = openStore(w, counting);
  const cases: [ApprovalArgs, string][] = [
    [{}, 'missing_argument'],
    [{ ...args(), task: '' }, 'missing_argument'],
    [{ ...args(), runId: undefined }, 'missing_argument'],
    [{ ...args(), planDigest: '' }, 'missing_argument'],
    [args({ task: 'tasks/../approval-task.md' }), 'malformed_task_path'],
    [args({ task: 'tasks/approval-task.txt' }), 'malformed_task_path'],
    [args({ runId: '20261130T122332Z-3FA9C1D2' }), 'malformed_run_id'],
    [args({ planDigest: PLAN_DIGEST.slice(0, 63) }), 'malformed_plan_digest'],
    [args({ planDigest: PLAN_DIGEST.toUpperCase() }), 'malformed_plan_digest'],
  ];
  for (const [request, expected] of cases) {
    calls = 0;
    let nowCalls = 0;
    const report = approvePlan(request, {
      fs: counting,
      store,
      config: { vaultRoot: w.vault, taskFolder: 'tasks' },
      uid: UID,
      cwd: w.vault,
      now: () => {
        nowCalls++;
        return APPROVED_AT;
      },
    });
    assert.equal(outcome(report), `refused/${expected}`, JSON.stringify(request));
    assert.equal(release(report), 'not_acquired');
    assert.equal(calls, 0, 'no file-system call');
    assert.equal(nowCalls, 0);
  }
  assert.deepEqual(snapshot(w), before);
  assert.equal(existsSync(lockPath(w)), false);
});

// ---------------------------------------------------------------------------
// Success and repeats
// ---------------------------------------------------------------------------

test('a pending plan approval is recorded once, with the frozen event and timestamp', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  const plan = readFileSync(planPath(w));
  const note = readFileSync(w.notePath);
  const { report, nowCalls } = approve(w);
  assert.equal(outcome(report), 'approved');
  assert.equal(release(report), 'released');
  assert.equal(nowCalls, 1);
  assert.ok(Object.isFrozen(report) && Object.isFrozen(report.outcome));
  assert.ok(report.outcome.kind === 'approved');
  assert.deepEqual(report.outcome.binding, {
    runId: RUN_ID,
    taskPath: w.notePath,
    taskInputDigest: w.taskInputDigest,
    planDigest: PLAN_DIGEST,
    baseCommit: BASE_COMMIT,
  });
  assert.equal(report.outcome.run.position.state, 'plan_approved');
  // The wire format is the existing `plan_approved` event, at the one timestamp.
  const written = lines(w);
  assert.equal(written.length, 3);
  const last = JSON.parse(written[2] ?? '') as Record<string, unknown>;
  assert.equal(last.type, 'plan_approved');
  assert.equal(last.at, APPROVED_AT);
  assert.equal(last.seq, 2);
  assert.deepEqual(last.payload, {
    base_commit: BASE_COMMIT,
    plan_digest: PLAN_DIGEST,
    run_id: RUN_ID,
    task_input_digest: w.taskInputDigest,
    task_path: w.notePath,
  });
  assert.equal(report.outcome.run.anchor.hash, sha(written[2] ?? ''));
  // The plan, the note and its human status are untouched; the lock is gone.
  assert.deepEqual(readFileSync(planPath(w)), plan);
  assert.deepEqual(readFileSync(w.notePath), note);
  assert.equal(existsSync(lockPath(w)), false);
  assert.equal(existsSync(join(runDir(w), 'state.json.tmp')), false);
  // The store's own verified read agrees.
  const store = openStore(w);
  const lock = value(acquireTaskLock(store, TASK));
  t.after(() => releaseTaskLock(lock));
  assert.deepEqual(value(readRunForDecision(lock, RUN_ID)).binding, report.outcome.binding);
});

test('an absolute note path is accepted the same way', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  assert.equal(outcome(approve(w, args({ task: w.notePath })).report), 'approved');
});

test('a repeated request, or a run still planning, gets no new event', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  assert.equal(outcome(approve(w).report), 'approved');
  const after = snapshot(w);
  const again = approve(w);
  assert.equal(outcome(again.report), 'refused/no_pending_approval');
  assert.equal(release(again.report), 'released');
  assert.equal(again.nowCalls, 0);
  assert.deepEqual(snapshot(w), after);

  const v = world(t);
  makeRun(v, RUN_ID, 'planning');
  const planning = snapshot(v);
  // No plan file exists; it is never looked for.
  const reads: string[] = [];
  const watching = named((name, file, call) => {
    if (file === 'plan.canonical.json') {
      reads.push(name);
    }
    return call();
  });
  assert.equal(outcome(approve(v, args(), watching).report), 'refused/no_pending_approval');
  assert.deepEqual(reads, []);
  assert.deepEqual(snapshot(v), planning);
});

test('an unknown run, and a run past approval, are refused without writing', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  const before = snapshot(w);
  assert.equal(outcome(approve(w, args({ runId: THIRD })).report), 'refused/unknown_run');
  assert.deepEqual(snapshot(w), before);

  const v = world(t);
  makeRun(v, RUN_ID, 'awaiting_round');
  const round = snapshot(v);
  assert.equal(outcome(approve(v).report), 'refused/pending_approval_is_round');
  assert.deepEqual(snapshot(v), round);
});

// ---------------------------------------------------------------------------
// Stale note and plan evidence
// ---------------------------------------------------------------------------

test('stale note evidence is refused', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  writeFileSync(w.notePath, noteText(TASK, 'Changed objective.'));
  const before = snapshot(w);
  assert.equal(outcome(approve(w).report), 'refused/task_input_stale');
  assert.deepEqual(snapshot(w), before);

  // The run recorded another resolved path for the note.
  const v = world(t);
  makeRun(v, RUN_ID, 'awaiting_plan', { taskPath: join(v.vault, 'tasks', 'moved.md') });
  assert.equal(outcome(approve(v).report), 'refused/task_path_mismatch');

  // A note that no longer validates, or is missing, never reaches the lock.
  const u = world(t);
  makeRun(u, RUN_ID, 'awaiting_plan');
  writeFileSync(u.notePath, noteText('Bad_Id'));
  const invalid = approve(u).report;
  assert.equal(outcome(invalid), 'note_refused/note_invalid');
  assert.equal(release(invalid), 'not_acquired');
  unlinkSync(u.notePath);
  assert.equal(outcome(approve(u).report), 'note_refused/note-missing');
});

test('the task-input digest comes from the note read under the lock', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  // The note changes after the first read, while the lock is being taken.
  const changing = named((name, file, call) => {
    if (name === 'openNew' && file === '.lock') {
      writeFileSync(w.notePath, noteText(TASK, 'Changed while locking.'));
    }
    return call();
  });
  const report = approve(w, args(), changing).report;
  assert.equal(outcome(report), 'refused/task_input_stale');
  assert.equal(release(report), 'released');

  // A different task id under the lock is a changed note, not another task.
  const v = world(t);
  makeRun(v, RUN_ID, 'awaiting_plan');
  const swapping = named((name, file, call) => {
    if (name === 'openNew' && file === '.lock') {
      writeFileSync(v.notePath, noteText('other-task'));
    }
    return call();
  });
  const swapped = approve(v, args(), swapping).report;
  assert.equal(outcome(swapped), 'note_refused/note_changed');
  assert.equal(release(swapped), 'released');
  assert.equal(lines(v).length, 2);
});

test('stale plan evidence is refused, with the binding precedence', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  assert.equal(
    outcome(approve(w, args({ planDigest: 'f'.repeat(64) })).report),
    'refused/plan_digest_mismatch',
  );
  // The file is hashed as it is now, byte for byte.
  const original = readFileSync(planPath(w));
  writeFileSync(planPath(w), Buffer.concat([original, Buffer.from('\n')]));
  assert.equal(outcome(approve(w).report), 'refused/plan_file_changed');
  writeFileSync(planPath(w), original);
  chmodSync(planPath(w), 0o644);
  assert.equal(outcome(approve(w).report), 'plan_file_refused/plan_file_unsafe/permissions');
  chmodSync(planPath(w), 0o600);
  unlinkSync(planPath(w));
  const before = snapshot(w);
  assert.equal(outcome(approve(w).report), 'plan_file_refused/plan_file_missing');
  // An earlier refusal still wins over a plan file that cannot be hashed.
  assert.equal(
    outcome(approve(w, args({ planDigest: 'f'.repeat(64) })).report),
    'refused/plan_digest_mismatch',
  );
  assert.deepEqual(snapshot(w), before);
  assert.equal(lines(w).length, 2);
});

// ---------------------------------------------------------------------------
// Siblings
// ---------------------------------------------------------------------------

test('another run awaiting plan or round approval competes; others do not', (t) => {
  const cases: [Stage, string][] = [
    ['awaiting_plan', 'refused/other_run_pending'],
    ['awaiting_round', 'refused/other_run_pending'],
    ['planning', 'approved'],
    ['plan_approved', 'approved'],
  ];
  for (const [stage, expected] of cases) {
    const w = world(t);
    makeRun(w, RUN_ID, 'awaiting_plan');
    makeRun(w, SIBLING, stage);
    const sibling = snapshot(w, SIBLING);
    assert.equal(outcome(approve(w).report), expected, stage);
    assert.deepEqual(snapshot(w, SIBLING), sibling, 'a sibling is never written');
    assert.equal(lines(w).length, expected === 'approved' ? 3 : 2);
  }
});

test('unsafe, inconsistent or over-bound enumerations refuse the whole request', (t) => {
  // A stray entry.
  const a = world(t);
  makeRun(a, RUN_ID, 'awaiting_plan');
  writeFileSync(join(a.root, 'runs', TASK, 'notes.txt'), 'x', { mode: 0o600 });
  assert.equal(outcome(approve(a).report), 'enumeration_refused/unexpected_entry');

  // A sibling whose record is torn.
  const b = world(t);
  makeRun(b, RUN_ID, 'awaiting_plan');
  makeRun(b, SIBLING, 'planning');
  writeFileSync(join(runDir(b, SIBLING), 'events.jsonl'), '{"torn":', { flag: 'a' });
  assert.match(outcome(approve(b).report), /^store_refused\/run_record_inconsistent\//);

  // A sibling entry that is not a directory.
  const c = world(t);
  makeRun(c, RUN_ID, 'awaiting_plan');
  writeFileSync(join(c.root, 'runs', TASK, SIBLING), '', { mode: 0o600 });
  assert.equal(outcome(approve(c).report), 'store_refused/run_record_inconsistent/unsafe_entry');

  // More entries than the bound; nothing beyond the bound is read.
  const d = world(t);
  makeRun(d, RUN_ID, 'awaiting_plan');
  for (let i = 0; i < TASK_RUN_LIMITS.maxEntries - 1; i++) {
    const id = `20261203T000000Z-${i.toString(16).padStart(8, '0')}`;
    mkdirSync(join(d.root, 'runs', TASK, id), { mode: 0o700 });
  }
  const before = snapshot(d);
  const over = approve(d).report;
  assert.equal(outcome(over), 'enumeration_refused/too_many_entries');
  assert.equal(release(over), 'released');
  assert.deepEqual(snapshot(d), before);
});

test('the total log and state read is bounded across runs', (t) => {
  // Each log claims 60 MiB, within the 64 MiB per-log limit: four fit in the
  // 256 MiB budget with their states, the fifth does not.
  const sixty = 60 * 1024 * 1024;
  assert.ok(sixty * 4 < TASK_RUN_LIMITS.maxReadBytes && sixty * 5 > TASK_RUN_LIMITS.maxReadBytes);
  const ids = [RUN_ID, SIBLING, THIRD, '20261204T000000Z-0000000a', '20261204T000000Z-0000000b'];
  const w = world(t);
  for (const id of ids) {
    makeRun(w, id, id === RUN_ID ? 'awaiting_plan' : 'planning');
  }
  let logStats = 0;
  const inflated = wrap(nodeRunStoreFs, (name, a, call) => {
    const result = call();
    if (name === 'lstat' && fileName(a[0]) === 'events.jsonl' && result !== undefined) {
      logStats++;
      return { ...(result as object), size: sixty };
    }
    return result;
  });
  const before = snapshot(w);
  const report = approve(w, args(), inflated).report;
  assert.equal(outcome(report), 'enumeration_refused/read_budget_exceeded');
  assert.equal(release(report), 'released');
  assert.equal(logStats, 5, 'the overflow is found before the fifth log is read');
  assert.deepEqual(snapshot(w), before);

  // The same runs at their real sizes fit, and no planning sibling competes.
  assert.equal(outcome(approve(w).report), 'approved');
});

test('a changed inventory refuses the enumeration', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  let listings = 0;
  const growing = wrap(nodeRunStoreFs, (name, _a, call) => {
    const result = call();
    if (name === 'readDirectory' && ++listings === 2) {
      return [...(result as string[]), SIBLING];
    }
    return result;
  });
  const report = approve(w, args(), growing).report;
  assert.equal(outcome(report), 'enumeration_refused/inventory_changed');
  assert.equal(release(report), 'released');
  assert.equal(lines(w).length, 2);
});

// ---------------------------------------------------------------------------
// Moved anchors, append faults and lock loss
// ---------------------------------------------------------------------------

test('an anchor moved after the decision read stops the append', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  // A record one event further on, prepared separately.
  const dir = runDir(w);
  const saved = join(w.base, 'saved');
  mkdirSync(saved, { mode: 0o700 });
  for (const name of ['events.jsonl', 'state.json']) {
    copyFileSync(join(dir, name), join(saved, name));
  }
  const store = openStore(w);
  const lock = value(acquireTaskLock(store, TASK));
  value(appendEvent(lock, RUN_ID, { type: 'budget_paused', reason: 'budget_insufficient' }, AT[2]));
  value(releaseTaskLock(lock));
  const moved = join(w.base, 'moved');
  mkdirSync(moved, { mode: 0o700 });
  for (const name of ['events.jsonl', 'state.json']) {
    copyFileSync(join(dir, name), join(moved, name));
    copyFileSync(join(saved, name), join(dir, name));
  }
  // The moved record appears once the plan file has been hashed.
  const moving = named((name, file, call) => {
    const result = call();
    if (name === 'close' && file === 'plan.canonical.json') {
      for (const n of ['events.jsonl', 'state.json']) {
        copyFileSync(join(moved, n), join(dir, n));
      }
    }
    return result;
  });
  const report = approve(w, args(), moving).report;
  assert.equal(outcome(report), 'append_unsettled/anchor_moved');
  assert.equal(release(report), 'released');
  const kept = readFileSync(join(moved, 'events.jsonl'));
  assert.deepEqual(readFileSync(join(dir, 'events.jsonl')), kept, 'the moved record is kept');
});

test('append faults are classified from one fresh locked read, never retried', (t) => {
  const cases: [string, keyof RunStoreFs, string, string][] = [
    ['log write fails', 'write', 'events.jsonl', 'append_unsettled/not_recorded'],
    ['log will not open', 'openAppend', 'events.jsonl', 'append_unsettled/not_recorded'],
    // The log is ahead of its anchor: kept as it is and refused.
    ['state never written', 'openNew', 'state.json.tmp', 'store_refused/run_record_inconsistent/'],
    ['final directory sync fails', 'fsync', RUN_ID, 'recorded_sync_unconfirmed'],
  ];
  for (const [label, method, file, expected] of cases) {
    const w = world(t);
    makeRun(w, RUN_ID, 'awaiting_plan');
    let writes = 0;
    let armed = true;
    const faulty = named((name, target, call) => {
      if (name === 'write' && target === 'events.jsonl') {
        writes++;
      }
      if (armed && name === method && target === file) {
        armed = false;
        throw new Error('injected failure');
      }
      return call();
    });
    const { report, nowCalls } = approve(w, args(), faulty);
    if (expected.endsWith('/')) {
      assert.ok(outcome(report).startsWith(expected), `${label}: ${outcome(report)}`);
      assert.equal(lines(w).length, 3, `${label}: the written line is kept`);
      assert.equal(existsSync(join(runDir(w), 'state.json.tmp')), false);
    } else {
      assert.equal(outcome(report), expected, label);
    }
    assert.equal(release(report), 'released', label);
    assert.equal(nowCalls, 1, label);
    assert.ok(writes <= 1, `${label}: no retry`);
    if (expected === 'recorded_sync_unconfirmed') {
      assert.equal(lines(w).length, 3);
    }
    if (expected === 'append_unsettled/not_recorded') {
      assert.equal(lines(w).length, 2);
    }
  }
});

test('a classification that cannot read the record is unknown', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  let failed = false;
  const faulty = named((name, file, call) => {
    if (name === 'write' && file === 'events.jsonl') {
      failed = true;
      throw new Error('injected failure');
    }
    if (failed && name === 'lstat' && file === 'events.jsonl') {
      throw new Error('unreadable');
    }
    return call();
  });
  const report = approve(w, args(), faulty).report;
  assert.equal(outcome(report), 'append_unsettled/outcome_unknown');
  assert.equal(release(report), 'released');
});

test('losing the lock stops before writing, or leaves the outcome unknown', (t) => {
  // Lost during the enumeration.
  const a = world(t);
  makeRun(a, RUN_ID, 'awaiting_plan');
  const enumerating = named((name, _file, call) => {
    const result = call();
    if (name === 'readDirectory' && existsSync(lockPath(a))) {
      unlinkSync(lockPath(a));
    }
    return result;
  });
  const lostEarly = approve(a, args(), enumerating).report;
  assert.equal(outcome(lostEarly), 'store_refused/lock_lost');
  assert.equal(release(lostEarly), 'release_failed/lock_lost');
  assert.equal(lines(a).length, 2);

  // Lost while hashing the plan file.
  const b = world(t);
  makeRun(b, RUN_ID, 'awaiting_plan');
  const hashing = named((name, file, call) => {
    const result = call();
    if (name === 'open' && file === 'plan.canonical.json' && existsSync(lockPath(b))) {
      unlinkSync(lockPath(b));
    }
    return result;
  });
  const lostHashing = approve(b, args(), hashing).report;
  assert.equal(outcome(lostHashing), 'store_refused/lock_lost');
  assert.equal(release(lostHashing), 'release_failed/lock_lost');
  assert.equal(lines(b).length, 2);

  // Lost during a failed append: the outcome cannot be classified.
  const c = world(t);
  makeRun(c, RUN_ID, 'awaiting_plan');
  const appending = named((name, file, call) => {
    if (name === 'write' && file === 'events.jsonl') {
      unlinkSync(lockPath(c));
      throw new Error('injected failure');
    }
    return call();
  });
  const unknown = approve(c, args(), appending).report;
  assert.equal(outcome(unknown), 'append_unsettled/outcome_unknown');
  assert.equal(release(unknown), 'release_failed/lock_lost');

  // A held lock is refused before anything is read.
  const d = world(t);
  makeRun(d, RUN_ID, 'awaiting_plan');
  writeFileSync(lockPath(d), '', { mode: 0o600 });
  const locked = approve(d).report;
  assert.equal(outcome(locked), 'store_refused/task_locked');
  assert.equal(release(locked), 'not_acquired');
  assert.equal(lines(d).length, 2);
});

test('a release failure is reported beside the primary outcome', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  const sticky = named((name, file, call) => {
    if (name === 'unlink' && file === '.lock') {
      throw new Error('injected failure');
    }
    return call();
  });
  const report = approve(w, args(), sticky).report;
  assert.equal(outcome(report), 'approved');
  assert.equal(release(report), 'release_failed/write_failed');
  assert.equal(lines(w).length, 3);

  const v = world(t);
  makeRun(v, RUN_ID, 'awaiting_plan');
  const refusedSticky = named((name, file, call) => {
    if (name === 'unlink' && file === '.lock') {
      throw new Error('injected failure');
    }
    return call();
  });
  const refused = approve(v, args({ planDigest: 'f'.repeat(64) }), refusedSticky).report;
  assert.equal(outcome(refused), 'refused/plan_digest_mismatch');
  assert.equal(release(refused), 'release_failed/write_failed');
});

// ---------------------------------------------------------------------------
// Store entry points
// ---------------------------------------------------------------------------

test('recordPlanApproval refuses a bad event or basis before any file-system call', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _a, call) => {
    calls++;
    return call();
  });
  const store = openStore(w, counting);
  const lock: TaskLock = value(acquireTaskLock(store, TASK));
  t.after(() => releaseTaskLock(lock));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const binding = {
    runId: RUN_ID,
    taskPath: w.notePath,
    taskInputDigest: w.taskInputDigest,
    planDigest: PLAN_DIGEST,
    baseCommit: BASE_COMMIT,
  };
  calls = 0;
  const badEvent = recordPlanApproval(lock, basis, { type: 'abort' }, APPROVED_AT);
  assert.deepEqual(badEvent, { ok: false, code: 'encode_refused', reason: 'bad_event' });
  const badBasis = recordPlanApproval(
    lock,
    {} as typeof basis,
    { type: 'plan_approved', binding },
    APPROVED_AT,
  );
  assert.deepEqual(badBasis, { ok: false, code: 'invalid_id' });
  assert.equal(calls, 0);
  // A stale basis is an anchor move; the encoder still checks the binding.
  value(appendEvent(lock, RUN_ID, { type: 'budget_paused', reason: 'budget_insufficient' }, AT[2]));
  const stale = recordPlanApproval(lock, basis, { type: 'plan_approved', binding }, APPROVED_AT);
  assert.deepEqual(stale, { ok: false, code: 'anchor_moved' });
});

test('the binding must match the run before anything is written', (t) => {
  const w = world(t);
  makeRun(w, RUN_ID, 'awaiting_plan');
  const store = openStore(w);
  const lock = value(acquireTaskLock(store, TASK));
  t.after(() => releaseTaskLock(lock));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const before = snapshot(w);
  const result = recordPlanApproval(
    lock,
    basis,
    {
      type: 'plan_approved',
      binding: {
        runId: RUN_ID,
        taskPath: w.notePath,
        taskInputDigest: 'e'.repeat(64),
        planDigest: PLAN_DIGEST,
        baseCommit: BASE_COMMIT,
      },
    },
    APPROVED_AT,
  );
  assert.deepEqual(result, { ok: false, code: 'encode_refused', reason: 'binding_inconsistent' });
  assert.deepEqual(snapshot(w), before);
});

test('runs are listed in run-id order and the plan file is hashed as it is', (t) => {
  const w = world(t);
  makeRun(w, SIBLING, 'planning');
  makeRun(w, RUN_ID, 'awaiting_plan');
  const store = openStore(w);
  const lock = value(acquireTaskLock(store, TASK));
  t.after(() => releaseTaskLock(lock));
  const listed = listTaskRuns(lock);
  assert.ok(listed.ok);
  assert.deepEqual(
    listed.value.map((run) => run.genesis.runId),
    [RUN_ID, SIBLING],
  );
  assert.ok(Object.isFrozen(listed.value));
  assert.deepEqual(readPlanFileDigest(lock, RUN_ID), {
    ok: true,
    value: { digest: sha(readFileSync(planPath(w))) },
  });
  assert.deepEqual(readPlanFileDigest(lock, SIBLING), { ok: false, code: 'plan_file_missing' });
  assert.deepEqual(readPlanFileDigest(lock, 'nope'), { ok: false, code: 'invalid_id' });
});

test('new codes are fixed snake_case lists', () => {
  for (const list of [TASK_RUN_CODES, APPROVAL_RECORD_CODES] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
    for (const item of list) {
      assert.match(item, /^[a-z]+(?:_[a-z]+)*$/);
    }
  }
});
