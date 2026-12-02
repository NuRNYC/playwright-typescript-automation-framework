/**
 * Unit tests for file-backed run records (ADR-0014 sections 3 and 11,
 * Phase 1 slice 9). Each test uses its own real temporary directory
 * (resolved with `realpath`, mode 0700) and removes it afterwards. Failures
 * are injected by wrapping the real adapter; no child process is started.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import {
  RUN_RECORD_REASONS,
  budgetEvidenceFor,
  eventSchemaVersionFor,
  recordedRunFor,
  type RunGenesis,
  type VerifiedRun,
} from './run-record.ts';
import {
  BUDGET_APPEND_CODES,
  PLAN_FILE_REASONS,
  PLAN_PUBLISH_CODES,
  STORE_CODES,
  STORE_REASONS,
  acquireTaskLock,
  appendBudgetEvent,
  appendEvent,
  createRun,
  inspectTaskRuns,
  listTaskRuns,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  readRunDiagnostic,
  readRunForDecision,
  recordPlanApproval,
  releaseTaskLock,
  type ApprovalRecordResult,
  type BudgetAppendEvent,
  type BudgetAppendRecord,
  type BudgetAppendResult,
  type CreateRunOptions,
  type PlanPublication,
  type PlanPublishResult,
  type RunStore,
  type RunStoreFs,
  type StoreResult,
  type TaskLock,
} from './run-store.ts';

// ---------------------------------------------------------------------------
// Fixtures (ADR-0014 slice 8; hashes computed independently with shasum)
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'approval-task';
const RUN_ID = '20261130T122332Z-3fa9c1d2';
const OTHER_RUN_ID = '20261201T080000Z-0badc0de';
/** A plan schema v1 value, and its RFC 8785 bytes written out by hand. */
const PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Publish the canonical plan.',
  steps: [{ title: 'Publish the plan', detail: 'Write the canonical plan, then record it.' }],
  intended_paths: ['src/orchestrator/run-store.ts'],
  behaviour_change: false,
  acceptance_checks: ['npm run verify passes'],
  open_questions: [],
});
const PLAN_TEXT =
  '{"acceptance_checks":["npm run verify passes"],"behaviour_change":false,"intended_paths":["src/orchestrator/run-store.ts"],"open_questions":[],"plan_schema_version":1,"steps":[{"detail":"Write the canonical plan, then record it.","title":"Publish the plan"}],"summary":"Publish the canonical plan."}';
const PLAN_DIGEST = '700377c980aed40d484d8af90e6ce8eddf7d58596154855ef7eea43f42cc0a10';
/** Another valid plan, for conflicts. */
const OTHER_PLAN = Object.freeze({ ...PLAN, summary: 'A different plan.' });
const AT = ['2026-11-30T12:23:32Z', '2026-11-30T12:25:00Z', '2026-11-30T12:30:00Z'] as const;
const GENESIS: RunGenesis = Object.freeze({
  runId: RUN_ID,
  taskId: TASK,
  taskPath: '/vault/tasks/approval-task.md',
  taskInputDigest: '1'.repeat(64),
  baseCommit: '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8',
  risk: 'normal',
  maxRepairRounds: 2,
});
const BINDING = Object.freeze({
  runId: RUN_ID,
  taskPath: GENESIS.taskPath,
  taskInputDigest: GENESIS.taskInputDigest,
  planDigest: PLAN_DIGEST,
  baseCommit: GENESIS.baseCommit,
});
const L0 =
  '{"at":"2026-11-30T12:23:32Z","event_schema_version":1,"payload":{"base_commit":"8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8","max_repair_rounds":2,"risk":"normal","run_id":"20261130T122332Z-3fa9c1d2","task_id":"approval-task","task_input_digest":"1111111111111111111111111111111111111111111111111111111111111111","task_path":"/vault/tasks/approval-task.md"},"prev_hash":"0000000000000000000000000000000000000000000000000000000000000000","seq":0,"type":"run_created"}';
/** The `plan_ready` line `publishPlan` appends for `PLAN` at `AT[1]`. */
const L1 =
  '{"at":"2026-11-30T12:25:00Z","event_schema_version":1,"payload":{"plan_digest":"700377c980aed40d484d8af90e6ce8eddf7d58596154855ef7eea43f42cc0a10"},"prev_hash":"fb7dbd5322ae4ed147cc61566acb6a8b6925b92e877e5eeac7304c7573446a67","seq":1,"type":"plan_ready"}';
const H1 = 'eb5d1d43bdf99cc0acaf14dcf83e2e929d939cc3bb3b6adc9de7373697cd6ee1';
/** The three-event fixture: genesis, `plan_ready` for `PLAN`, `plan_approved`. */
const EVENTS_SHA256 = '692e0294a7f59f4e5fbdb31a4cb8b04d84acf8d37412a68af7a8fc21a36c3e2f';
const STATE_SHA256 = 'fb316613a1513bb8016403360810ea120ea68e9a9c899e67597a0881ebda4f62';

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A fresh real temporary root, removed after the test. */
function tempRoot(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'run-store-')));
  chmodSync(root, 0o700);
  t.after(() => {
    restoreModes(root);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

/** Makes every directory under `root` traversable again before removal. */
function restoreModes(root: string): void {
  try {
    chmodSync(root, 0o700);
    for (const sub of ['runs', `runs/${TASK}`, `runs/${TASK}/${RUN_ID}`]) {
      const path = join(root, sub);
      if (existsSync(path) && lstatSync(path).isDirectory()) {
        chmodSync(path, 0o700);
      }
    }
  } catch {
    // Best effort only.
  }
}

function value<T>(result: StoreResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function openStore(root: string, fs: RunStoreFs = nodeRunStoreFs): RunStore {
  return value(openRunStore(fs, root, UID));
}

function lockFor(store: RunStore, task = TASK): TaskLock {
  return value(acquireTaskLock(store, task));
}

const runDir = (root: string, task = TASK, run = RUN_ID): string => join(root, 'runs', task, run);
const eventsPath = (root: string): string => join(runDir(root), 'events.jsonl');
const statePath = (root: string): string => join(runDir(root), 'state.json');
const tempPath = (root: string): string => join(runDir(root), 'state.json.tmp');
const planPath = (root: string): string => join(runDir(root), 'plan.canonical.json');
const mode = (path: string): number => lstatSync(path).mode & 0o777;

/** Publishes `plan` against the run's current verified read. */
function publish(lock: TaskLock, plan: unknown = PLAN, at: string = AT[1]): PlanPublishResult {
  const basis = readRunForDecision(lock, RUN_ID);
  assert.ok(basis.ok, JSON.stringify(basis));
  return publishPlan(lock, basis.value, plan, at);
}

function published(result: PlanPublishResult): PlanPublication {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

/** Creates the three-event fixture run through the store's normal entry points. */
function createFixture(lock: TaskLock): void {
  const created = value(createRun(lock, GENESIS, AT[0]));
  published(publishPlan(lock, created, PLAN, AT[1]));
  value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
}

/** SHA-256 of every file in the run directory, by name. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['events.jsonl', 'state.json', 'state.json.tmp', 'plan.canonical.json']) {
    const path = join(runDir(root), name);
    if (existsSync(path) && lstatSync(path).isFile()) {
      out[name] = sha(readFileSync(path));
    }
  }
  return out;
}

/** The last path component of a path argument, or '' for anything else. */
function fileName(value: unknown): string {
  return typeof value === 'string' ? basename(value) : '';
}

type Hook = (name: keyof RunStoreFs, args: unknown[], call: () => unknown) => unknown;

/** Wraps every adapter method with `hook`. */
function wrap(base: RunStoreFs, hook: Hook): RunStoreFs {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(base) as (keyof RunStoreFs)[]) {
    const fn = base[key] as (...args: unknown[]) => unknown;
    out[key] = (...args: unknown[]): unknown => hook(key, args, () => fn(...args));
  }
  return out as unknown as RunStoreFs;
}

/** Throws on the `nth` call of `method` whose first argument's name is `file`. */
function failOn(method: keyof RunStoreFs, file: string, nth = 1): RunStoreFs {
  let seen = 0;
  const names = new Map<number, string>();
  return wrap(nodeRunStoreFs, (name, args, call) => {
    const target = typeof args[0] === 'number' ? names.get(args[0]) : fileName(args[0]);
    if (name === method && target === file && ++seen === nth) {
      throw new Error('injected failure');
    }
    const result = call();
    trackFd(name, args, result, names);
    return result;
  });
}

function trackFd(name: string, args: unknown[], result: unknown, names: Map<number, string>): void {
  const file = fileName(args[0]);
  if (name === 'openDirectory' && typeof result === 'number') {
    names.set(result, file);
  }
  if ((name === 'openNew' || name === 'openAppend' || name === 'open') && isOpened(result)) {
    names.set(result.fd, file);
  }
}

function isOpened(result: unknown): result is { ok: true; fd: number } {
  return typeof result === 'object' && result !== null && 'fd' in result;
}

/** Records the mutating and syncing operations, labelled by file name. */
function recorder(): { fs: RunStoreFs; log: string[] } {
  const log: string[] = [];
  const names = new Map<number, string>();
  // Read-only descriptors are labelled only once they are synced.
  const reads = new Map<number, string>();
  const fs = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    const file = fileName(args[0]);
    if (name === 'open' && isOpened(result)) {
      reads.set(result.fd, file);
    }
    if (name === 'fsync' && reads.has(args[0] as number)) {
      names.set(args[0] as number, reads.get(args[0] as number) ?? '?');
    }
    if (name === 'close') {
      reads.delete(args[0] as number);
    }
    switch (name) {
      case 'mkdir':
        log.push(`mkdir ${file}`);
        break;
      case 'openNew':
      case 'openAppend':
      case 'openDirectory':
        trackFd(name, args, result, names);
        log.push(`${name} ${file}`);
        break;
      case 'fchmod':
      case 'write':
      case 'fsync':
        log.push(`${name} ${names.get(args[0] as number) ?? '?'}`);
        break;
      case 'close': {
        const label = names.get(args[0] as number);
        if (label !== undefined) {
          log.push(`close ${label}`);
          names.delete(args[0] as number);
        }
        break;
      }
      case 'rename':
        log.push(`rename ${file} ${fileName(args[1])}`);
        break;
      case 'unlink':
        log.push(`unlink ${file}`);
        break;
      default:
        break;
    }
    return result;
  });
  return { fs, log };
}

function code(
  result: StoreResult<unknown> | PlanPublishResult | BudgetAppendResult | ApprovalRecordResult,
): string {
  assert.equal(result.ok, false);
  return result.ok ? '' : 'reason' in result ? `${result.code}/${result.reason}` : result.code;
}

// ---------------------------------------------------------------------------
// Store and ids
// ---------------------------------------------------------------------------

test('the root must be a real, owner-only directory', (t) => {
  const root = tempRoot(t);
  assert.equal(openRunStore(nodeRunStoreFs, root, UID).ok, true);
  const link = `${root}-link`;
  symlinkSync(root, link);
  t.after(() => {
    unlinkSync(link);
  });
  const bad = [
    join(root, 'missing'),
    'relative/root',
    `${root}/`,
    `${root}/../${basename(root)}`,
    link,
  ];
  // On macOS the temporary directory is reached through a symlink (/var).
  if (realpathSync(tmpdir()) !== tmpdir()) {
    bad.push(join(tmpdir(), basename(root)));
  }
  for (const path of bad) {
    assert.equal(code(openRunStore(nodeRunStoreFs, path, UID)), 'store_invalid', path);
  }
  assert.equal(code(openRunStore(nodeRunStoreFs, root, UID + 1)), 'store_invalid');
  chmodSync(root, 0o750);
  assert.equal(code(openRunStore(nodeRunStoreFs, root, UID)), 'store_invalid');
  chmodSync(root, 0o700);
});

test('ids are checked before any file-system call', (t) => {
  const root = tempRoot(t);
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _args, call) => {
    calls++;
    return call();
  });
  const store = openStore(root, counting);
  const lock = lockFor(store);
  const badTasks = ['', 'Approval', '../x', 'a/b', 'x'.repeat(49), '.lock'];
  const badRuns = ['', 'run-1', '../20261130T122332Z-3fa9c1d2', '20261130T122332Z-3FA9C1D2'];
  calls = 0;
  for (const task of badTasks) {
    assert.equal(code(acquireTaskLock(store, task)), 'invalid_id');
    assert.equal(code(readRunDiagnostic(store, task, RUN_ID)), 'invalid_id');
    assert.equal(code(createRun(lock, { ...GENESIS, taskId: task }, AT[0])), 'invalid_id');
  }
  for (const run of badRuns) {
    assert.equal(code(readRunDiagnostic(store, TASK, run)), 'invalid_id');
    assert.equal(code(readRunForDecision(lock, run)), 'invalid_id');
    assert.equal(code(createRun(lock, { ...GENESIS, runId: run }, AT[0])), 'invalid_id');
    assert.equal(
      code(appendEvent(lock, run, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1])),
      'invalid_id',
    );
    const basis = { genesis: { runId: run, taskId: TASK }, anchor: { seq: 0, hash: '0' } };
    assert.equal(code(publishPlan(lock, basis as never, PLAN, AT[1])), 'invalid_id');
  }
  for (const task of badTasks) {
    const basis = { genesis: { runId: RUN_ID, taskId: task }, anchor: { seq: 0, hash: '0' } };
    assert.equal(code(publishPlan(lock, basis as never, PLAN, AT[1])), 'invalid_id');
  }
  assert.equal(code(publishPlan(lock, undefined as never, PLAN, AT[1])), 'invalid_id');
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// Create and append
// ---------------------------------------------------------------------------

test('creating and appending writes the exact fixture bytes with owner-only modes', (t) => {
  const root = tempRoot(t);
  const store = openStore(root);
  const lock = lockFor(store);
  const created = value(createRun(lock, GENESIS, AT[0]));
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n`);
  assert.equal(created.eventCount, 1);
  published(publishPlan(lock, created, PLAN, AT[1]));
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n${L1}\n`);
  const last = value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
  assert.equal(sha(readFileSync(eventsPath(root))), EVENTS_SHA256);
  assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);
  assert.equal(readFileSync(planPath(root), 'utf8'), PLAN_TEXT);
  assert.equal(existsSync(tempPath(root)), false);
  for (const dir of [join(root, 'runs'), join(root, 'runs', TASK), runDir(root)]) {
    assert.equal(mode(dir), 0o700, dir);
  }
  for (const file of [
    eventsPath(root),
    statePath(root),
    planPath(root),
    join(root, 'runs', TASK, '.lock'),
  ]) {
    assert.equal(mode(file), 0o600, file);
  }
  const reread = value(readRunForDecision(lock, RUN_ID));
  assert.deepEqual(reread, last);
  assert.ok(recordedRunFor(reread) !== undefined);
  assert.deepEqual(value(readRunDiagnostic(store, TASK, RUN_ID)), {
    taskId: TASK,
    runId: RUN_ID,
    state: 'plan_approved',
    round: 0,
    eventCount: 3,
    planDigest: PLAN_DIGEST,
    approved: true,
  });
  value(releaseTaskLock(lock));
  assert.equal(existsSync(join(root, 'runs', TASK, '.lock')), false);
});

test('modes are exact whatever the umask', (t) => {
  for (const mask of [0o077, 0o000, 0o222]) {
    const root = tempRoot(t);
    const previous = process.umask(mask);
    try {
      const lock = lockFor(openStore(root));
      createFixture(lock);
    } finally {
      process.umask(previous);
    }
    assert.equal(mode(join(root, 'runs')), 0o700);
    assert.equal(mode(runDir(root)), 0o700);
    assert.equal(mode(eventsPath(root)), 0o600);
    assert.equal(mode(statePath(root)), 0o600);
    assert.equal(mode(planPath(root)), 0o600);
    assert.equal(lstatSync(planPath(root)).nlink, 1);
    assert.equal(lstatSync(planPath(root)).uid, UID);
    assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);
  }
});

test('a run is never created over an existing one', (t) => {
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  createFixture(lock);
  const before = snapshot(root);
  assert.equal(code(createRun(lock, GENESIS, AT[0])), 'run_exists');
  assert.deepEqual(snapshot(root), before);
  // An empty directory already holding the run id is not reused either.
  mkdirSync(runDir(root, TASK, OTHER_RUN_ID), { mode: 0o700 });
  assert.equal(code(createRun(lock, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0])), 'run_exists');
  assert.deepEqual(existsSync(join(runDir(root, TASK, OTHER_RUN_ID), 'events.jsonl')), false);
});

test('operations happen in the documented order', (t) => {
  const root = tempRoot(t);
  const { fs, log } = recorder();
  const lock = lockFor(openStore(root, fs));
  log.length = 0;
  value(createRun(lock, GENESIS, AT[0]));
  assert.deepEqual(log, [
    `mkdir ${RUN_ID}`,
    `openDirectory ${RUN_ID}`,
    `fchmod ${RUN_ID}`,
    `close ${RUN_ID}`,
    `openDirectory ${TASK}`,
    `fsync ${TASK}`,
    `close ${TASK}`,
    'openNew events.jsonl',
    'fchmod events.jsonl',
    'write events.jsonl',
    'fsync events.jsonl',
    'close events.jsonl',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
    'openNew state.json.tmp',
    'fchmod state.json.tmp',
    'write state.json.tmp',
    'fsync state.json.tmp',
    'close state.json.tmp',
    'rename state.json.tmp state.json',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
  ]);
  const appendOrder = [
    'openAppend events.jsonl',
    'write events.jsonl',
    'fsync events.jsonl',
    'close events.jsonl',
    'openNew state.json.tmp',
    'fchmod state.json.tmp',
    'write state.json.tmp',
    'fsync state.json.tmp',
    'close state.json.tmp',
    'rename state.json.tmp state.json',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
  ];
  const basis = value(readRunForDecision(lock, RUN_ID));
  log.length = 0;
  published(publishPlan(lock, basis, PLAN, AT[1]));
  assert.deepEqual(log, [
    // The plan file is created and written, read back, then synced with
    // its directory before the event that names it.
    'openNew plan.canonical.json',
    'fchmod plan.canonical.json',
    'write plan.canonical.json',
    'close plan.canonical.json',
    'fsync plan.canonical.json',
    'close plan.canonical.json',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
    ...appendOrder,
  ]);
  log.length = 0;
  value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
  assert.deepEqual(log, appendOrder);
  log.length = 0;
  value(releaseTaskLock(lock));
  // The held lock descriptor is closed only after the lock file is removed.
  assert.deepEqual(log, ['unlink .lock', 'close .lock']);
  // A new lock on a fresh store creates and syncs the layout directories.
  const fresh = tempRoot(t);
  const second = recorder();
  lockFor(openStore(fresh, second.fs));
  assert.deepEqual(second.log, [
    'mkdir runs',
    'openDirectory runs',
    'fchmod runs',
    'close runs',
    `openDirectory ${basename(fresh)}`,
    `fsync ${basename(fresh)}`,
    `close ${basename(fresh)}`,
    `mkdir ${TASK}`,
    `openDirectory ${TASK}`,
    `fchmod ${TASK}`,
    `close ${TASK}`,
    'openDirectory runs',
    'fsync runs',
    'close runs',
    'openNew .lock',
    'fchmod .lock',
    // The lock descriptor stays open for the life of the lock.
  ]);
});

test('short writes are continued; zero progress fails without repair', (t) => {
  const root = tempRoot(t);
  const short = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'write') {
      const [fd, bytes, offset, length] = args as [number, Uint8Array, number, number];
      return nodeRunStoreFs.write(fd, bytes, offset, Math.min(length, 7));
    }
    return call();
  });
  createFixture(lockFor(openStore(root, short)));
  assert.equal(sha(readFileSync(eventsPath(root))), EVENTS_SHA256);
  assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);

  // Zero progress at the first byte: nothing written, the old record stands.
  for (const partial of [0, 5]) {
    const dir = twoEventRun(t);
    let first = true;
    const stalls = wrap(nodeRunStoreFs, (name, args, call) => {
      if (name === 'write') {
        const [fd, bytes, offset] = args as [number, Uint8Array, number, number];
        if (first && partial > 0) {
          first = false;
          return nodeRunStoreFs.write(fd, bytes, offset, partial);
        }
        return 0;
      }
      return call();
    });
    const lock = lockFor(openStore(dir, stalls));
    assert.equal(
      code(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
      'write_failed',
    );
    value(releaseTaskLock(lock));
    const fresh = lockFor(openStore(dir));
    const read = readRunForDecision(fresh, RUN_ID);
    if (partial === 0) {
      assert.equal(value(read).eventCount, 2);
    } else {
      assert.equal(code(read), 'run_record_inconsistent/torn_line');
      const before = readFileSync(eventsPath(dir));
      assert.equal(
        code(appendEvent(fresh, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
        'run_record_inconsistent/torn_line',
      );
      assert.deepEqual(readFileSync(eventsPath(dir)), before);
    }
  }
});

// ---------------------------------------------------------------------------
// Failures: before the append, during it, and after the state rename
// ---------------------------------------------------------------------------

/** A run holding genesis and plan_ready, written with the real adapter. */
function twoEventRun(t: TestContext): string {
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  const created = value(createRun(lock, GENESIS, AT[0]));
  published(publishPlan(lock, created, PLAN, AT[1]));
  value(releaseTaskLock(lock));
  return root;
}

test('append failures leave a record that a fresh read classifies', (t) => {
  const cases: [keyof RunStoreFs, string, number, string][] = [
    // Before the append: nothing written, the old record stands.
    ['openAppend', 'events.jsonl', 1, 'old'],
    // During it: the log is ahead of its anchor.
    ['fsync', 'events.jsonl', 1, 'run_record_inconsistent/anchor_mismatch'],
    ['openNew', 'state.json.tmp', 1, 'run_record_inconsistent/anchor_mismatch'],
    ['write', 'state.json.tmp', 1, 'run_record_inconsistent/anchor_mismatch'],
    ['rename', 'state.json.tmp', 1, 'run_record_inconsistent/anchor_mismatch'],
    // After the state rename: the new record stands.
    ['fsync', RUN_ID, 1, 'new'],
  ];
  for (const [method, file, nth, expected] of cases) {
    const root = twoEventRun(t);
    const before = snapshot(root);
    const lock = lockFor(openStore(root, failOn(method, file, nth)));
    assert.equal(
      code(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
      'write_failed',
      `${method} ${file}`,
    );
    value(releaseTaskLock(lock));
    const fresh = lockFor(openStore(root));
    const read = readRunForDecision(fresh, RUN_ID);
    if (expected === 'old') {
      assert.equal(value(read).eventCount, 2, method);
      assert.deepEqual(snapshot(root), before);
    } else if (expected === 'new') {
      assert.equal(value(read).eventCount, 3, method);
      assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);
    } else {
      assert.equal(code(read), expected, `${method} ${file}`);
      // Never repaired: a later append is refused and changes nothing.
      const after = snapshot(root);
      assert.equal(code(appendEvent(fresh, RUN_ID, { type: 'start_round' }, AT[2])), expected);
      assert.deepEqual(snapshot(root), after);
    }
  }
  // A refused encoding writes nothing at all.
  const root = twoEventRun(t);
  const before = snapshot(root);
  const lock = lockFor(openStore(root));
  assert.equal(
    code(appendEvent(lock, RUN_ID, { type: 'start_round' }, AT[2])),
    'encode_refused/illegal_transition',
  );
  assert.deepEqual(snapshot(root), before);
});

test('create failures leave a record that a fresh read classifies', (t) => {
  const cases: [keyof RunStoreFs, string, string][] = [
    ['mkdir', RUN_ID, 'run_missing'],
    ['openNew', 'events.jsonl', 'run_record_inconsistent/missing_log'],
    // The first write fails before any byte: the log exists but is empty.
    ['write', 'events.jsonl', 'run_record_inconsistent/bad_genesis'],
    ['fsync', 'events.jsonl', 'run_record_inconsistent/missing_state'],
    ['rename', 'state.json.tmp', 'run_record_inconsistent/missing_state'],
    ['openNew', 'state.json.tmp', 'run_record_inconsistent/missing_state'],
  ];
  for (const [method, file, expected] of cases) {
    const root = tempRoot(t);
    const lock = lockFor(openStore(root, failOn(method, file)));
    assert.equal(code(createRun(lock, GENESIS, AT[0])), 'write_failed', `${method} ${file}`);
    value(releaseTaskLock(lock));
    const fresh = lockFor(openStore(root));
    assert.equal(code(readRunForDecision(fresh, RUN_ID)), expected, `${method} ${file}`);
    if (expected !== 'run_missing') {
      assert.equal(code(createRun(fresh, GENESIS, AT[0])), 'run_exists');
    }
  }
  // A failed sync after the rename still leaves a valid genesis record.
  const root = tempRoot(t);
  const lock = lockFor(openStore(root, failOn('fsync', RUN_ID, 2)));
  assert.equal(code(createRun(lock, GENESIS, AT[0])), 'write_failed');
  value(releaseTaskLock(lock));
  assert.equal(value(readRunForDecision(lockFor(openStore(root)), RUN_ID)).eventCount, 1);
});

// ---------------------------------------------------------------------------
// Appends re-verify; reads are bounded and refuse unsafe entries
// ---------------------------------------------------------------------------

test('appends re-verify, check the opened log, and never repair', (t) => {
  // A truncated log (the last event removed).
  const truncated = tempRoot(t);
  const fixtureLock = lockFor(openStore(truncated));
  createFixture(fixtureLock);
  value(releaseTaskLock(fixtureLock));
  const lines = readFileSync(eventsPath(truncated), 'utf8').split('\n');
  writeFileSync(eventsPath(truncated), `${lines.slice(0, 2).join('\n')}\n`);
  let before = snapshot(truncated);
  const lockB = lockFor(openStore(truncated));
  assert.equal(
    code(appendEvent(lockB, RUN_ID, { type: 'start_round' }, AT[2])),
    'run_record_inconsistent/anchor_mismatch',
  );
  assert.deepEqual(snapshot(truncated), before);

  // A stale temporary file.
  const stale = twoEventRun(t);
  writeFileSync(tempPath(stale), 'leftover', { mode: 0o600 });
  before = snapshot(stale);
  const lockC = lockFor(openStore(stale));
  assert.equal(
    code(appendEvent(lockC, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
    'run_record_inconsistent/stale_temp_file',
  );
  assert.deepEqual(snapshot(stale), before);

  // The log changed between the verified read and the append.
  const changed = twoEventRun(t);
  before = snapshot(changed);
  let appendFd = -1;
  const grows = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    if (name === 'openAppend' && isOpened(result)) {
      appendFd = result.fd;
    }
    if (name === 'fstat' && args[0] === appendFd) {
      return { ...(result as object), size: (result as { size: number }).size + 1 };
    }
    return result;
  });
  const lockD = lockFor(openStore(changed, grows));
  assert.equal(
    code(appendEvent(lockD, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
    'run_record_inconsistent/changed_during_read',
  );
  assert.deepEqual(snapshot(changed), before);
});

test('reads are bounded and refuse unsafe entries', (t) => {
  const check = (prepare: (root: string) => void, expected: string, fs?: RunStoreFs): void => {
    const root = twoEventRun(t);
    prepare(root);
    const result = readRunDiagnostic(openStore(root, fs ?? nodeRunStoreFs), TASK, RUN_ID);
    assert.equal(code(result), expected);
  };
  check((root) => chmodSync(eventsPath(root), 0o644), 'run_record_inconsistent/unsafe_entry');
  check((root) => chmodSync(statePath(root), 0o640), 'run_record_inconsistent/unsafe_entry');
  check((root) => chmodSync(runDir(root), 0o755), 'run_record_inconsistent/unsafe_entry');
  check((root) => chmodSync(join(root, 'runs'), 0o750), 'run_record_inconsistent/unsafe_entry');
  check(
    (root) => linkSync(eventsPath(root), join(root, 'second-name')),
    'run_record_inconsistent/unsafe_entry',
  );
  // A symlinked log: its target is never opened.
  let targetOpened = false;
  const watching = wrap(nodeRunStoreFs, (name, args, call) => {
    if ((name === 'open' || name === 'openAppend') && fileName(args[0]) === 'real-log') {
      targetOpened = true;
    }
    return call();
  });
  check(
    (root) => {
      const real = join(root, 'real-log');
      writeFileSync(real, readFileSync(eventsPath(root)), { mode: 0o600 });
      unlinkSync(eventsPath(root));
      symlinkSync(real, eventsPath(root));
    },
    'run_record_inconsistent/unsafe_entry',
    watching,
  );
  assert.equal(targetOpened, false);
  // A symlinked run directory.
  check((root) => {
    const moved = join(root, 'elsewhere');
    cpSync(runDir(root), moved, { recursive: true });
    rmSync(runDir(root), { recursive: true });
    symlinkSync(moved, runDir(root));
  }, 'run_record_inconsistent/unsafe_entry');
  // A FIFO and another owner, through the adapter.
  const faked = (patch: object): RunStoreFs =>
    wrap(nodeRunStoreFs, (name, args, call) => {
      const result = call();
      return name === 'lstat' && fileName(args[0]) === 'events.jsonl' && result !== undefined
        ? { ...(result as object), ...patch }
        : result;
    });
  check(() => undefined, 'run_record_inconsistent/unsafe_entry', faked({ kind: 'fifo' }));
  check(() => undefined, 'run_record_inconsistent/unsafe_entry', faked({ uid: UID + 1 }));
  // Sizes, before any byte is read.
  let readCalls = 0;
  const reads = wrap(nodeRunStoreFs, (name, _args, call) => {
    if (name === 'read') readCalls++;
    return call();
  });
  check(
    (root) => truncateSync(eventsPath(root), 64 * 1024 * 1024 + 1),
    'run_record_inconsistent/too_large',
    reads,
  );
  assert.equal(readCalls, 0);
  check((root) => truncateSync(statePath(root), 4097), 'run_record_inconsistent/too_large');
  // Missing pieces.
  check((root) => unlinkSync(statePath(root)), 'run_record_inconsistent/missing_state');
  check((root) => unlinkSync(eventsPath(root)), 'run_record_inconsistent/missing_log');
  check((root) => rmSync(runDir(root), { recursive: true }), 'run_missing');
});

/** Copies a run directory with owner-only modes. */
function copyRun(from: string, to: string): void {
  cpSync(from, to, { recursive: true });
  chmodSync(to, 0o700);
  for (const name of ['events.jsonl', 'state.json']) {
    chmodSync(join(to, name), 0o600);
  }
}

test('the expected run id and the requested task id must match the record', (t) => {
  const root = twoEventRun(t);
  const store = openStore(root);
  // The same record under another run id.
  copyRun(runDir(root), runDir(root, TASK, OTHER_RUN_ID));
  assert.equal(
    code(readRunDiagnostic(store, TASK, OTHER_RUN_ID)),
    'run_record_inconsistent/run_id_mismatch',
  );
  // The same record under another task.
  mkdirSync(join(root, 'runs', 'other-task'), { mode: 0o700 });
  chmodSync(join(root, 'runs', 'other-task'), 0o700);
  copyRun(runDir(root), runDir(root, 'other-task'));
  assert.equal(
    code(readRunDiagnostic(store, 'other-task', RUN_ID)),
    'run_record_inconsistent/task_id_mismatch',
  );
  assert.equal(code(readRunDiagnostic(store, 'missing-task', RUN_ID)), 'run_missing');
});

// ---------------------------------------------------------------------------
// The lock
// ---------------------------------------------------------------------------

test('the task lock is exclusive, per task, and fails closed', (t) => {
  const root = tempRoot(t);
  const store = openStore(root);
  const lock = lockFor(store);
  assert.equal(code(acquireTaskLock(store, TASK)), 'task_locked');
  assert.equal(code(acquireTaskLock(openStore(root), TASK)), 'task_locked');
  const other = lockFor(store, 'other-task');
  // A lock for one task cannot create a run of another.
  assert.equal(code(createRun(other, GENESIS, AT[0])), 'task_mismatch');
  value(createRun(lock, GENESIS, AT[0]));
  // Nor read or append to it: it looks in its own task.
  assert.equal(code(readRunForDecision(other, RUN_ID)), 'run_missing');
  value(releaseTaskLock(lock));
  // A released handle, or a copy, is no lock at all.
  for (const stale of [lock, { ...lock }]) {
    assert.equal(code(createRun(stale, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0])), 'lock_lost');
    assert.equal(code(appendEvent(stale, RUN_ID, { type: 'start_round' }, AT[1])), 'lock_lost');
    assert.equal(code(readRunForDecision(stale, RUN_ID)), 'lock_lost');
    assert.equal(code(releaseTaskLock(stale)), 'lock_lost');
  }
  // Release, then reacquire.
  const again = lockFor(store);
  value(releaseTaskLock(again));
  // A lock file left by a crashed holder is not recovered.
  writeFileSync(join(root, 'runs', TASK, '.lock'), '', { mode: 0o600 });
  assert.equal(code(acquireTaskLock(store, TASK)), 'task_locked');
});

test('a lock whose file changed identity can neither be used nor released', (t) => {
  for (const change of ['replaced', 'removed'] as const) {
    const root = tempRoot(t);
    const lock = lockFor(openStore(root));
    const path = join(root, 'runs', TASK, '.lock');
    unlinkSync(path);
    if (change === 'replaced') {
      writeFileSync(path, 'someone else', { mode: 0o600 });
    }
    assert.equal(code(createRun(lock, GENESIS, AT[0])), 'lock_lost');
    assert.equal(existsSync(runDir(root)), false);
    assert.equal(code(appendEvent(lock, RUN_ID, { type: 'start_round' }, AT[1])), 'lock_lost');
    assert.equal(code(readRunForDecision(lock, RUN_ID)), 'lock_lost');
    assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
    if (change === 'replaced') {
      // The other file is left alone.
      assert.equal(readFileSync(path, 'utf8'), 'someone else');
    }
  }
});

// ---------------------------------------------------------------------------
// Diagnostic reads
// ---------------------------------------------------------------------------

test('a diagnostic read can observe a write in progress', (t) => {
  const root = twoEventRun(t);
  const observer = openStore(root);
  const seen: string[] = [];
  let firstWrite = true;
  const pausing = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'write' && firstWrite) {
      firstWrite = false;
      // Write part of the line, then look.
      const [fd, bytes, offset] = args as [number, Uint8Array, number, number];
      const n = nodeRunStoreFs.write(fd, bytes, offset, 10);
      seen.push(code(readRunDiagnostic(observer, TASK, RUN_ID)));
      return n;
    }
    if (name === 'rename') {
      seen.push(code(readRunDiagnostic(observer, TASK, RUN_ID)));
    }
    return call();
  });
  const lock = lockFor(openStore(root, pausing));
  value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
  assert.deepEqual(seen, [
    'run_record_inconsistent/torn_line',
    'run_record_inconsistent/anchor_mismatch',
  ]);
  // After the write, the diagnostic summary is consistent, and it is not
  // decision evidence.
  const status = value(readRunDiagnostic(observer, TASK, RUN_ID));
  assert.equal(status.state, 'plan_approved');
  assert.ok(Object.isFrozen(status));
  assert.throws(() => recordedRunFor(status as never), TypeError);
  assert.equal(value(readRunForDecision(lock, RUN_ID)).eventCount, 3);
});

test('refusals carry fixed codes only, never paths or content', (t) => {
  const root = twoEventRun(t);
  chmodSync(eventsPath(root), 0o644);
  const results: StoreResult<unknown>[] = [
    readRunDiagnostic(openStore(root), TASK, RUN_ID),
    openRunStore(nodeRunStoreFs, join(root, 'missing'), UID),
    acquireTaskLock(openStore(root), 'Bad'),
  ];
  for (const result of results) {
    assert.equal(result.ok, false);
    const json = JSON.stringify(result);
    assert.ok(!json.includes(root), json);
    assert.ok(!json.includes('events'), json);
    assert.ok(!result.ok && STORE_CODES.includes(result.code));
    if (!result.ok && 'reason' in result) {
      assert.ok(
        (STORE_REASONS as readonly string[]).includes(result.reason) ||
          (RUN_RECORD_REASONS as readonly string[]).includes(result.reason),
      );
    }
  }
  for (const list of [STORE_CODES, STORE_REASONS] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
  }
  assert.equal(statSync(root).isDirectory(), true);
});

// ---------------------------------------------------------------------------
// Review 0050: one genesis snapshot; owner-only lock checks around reads
// ---------------------------------------------------------------------------

/** A genesis whose `field` returns `first` on its first read, then `later`. */
function shifting(
  field: 'runId' | 'taskId',
  first: string,
  later: string,
): {
  genesis: RunGenesis;
  reads: () => number;
} {
  let count = 0;
  const genesis = { ...GENESIS };
  Object.defineProperty(genesis, field, {
    enumerable: true,
    get: () => (++count === 1 ? first : later),
  });
  return { genesis, reads: () => count };
}

test('regression: a create uses one genesis snapshot for task, directory and record', (t) => {
  // A run id that changes after its first read.
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  const runShift = shifting('runId', RUN_ID, OTHER_RUN_ID);
  const created = value(createRun(lock, runShift.genesis, AT[0]));
  assert.equal(runShift.reads(), 1);
  assert.equal(created.genesis.runId, RUN_ID);
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n`);
  assert.equal(existsSync(runDir(root, TASK, OTHER_RUN_ID)), false);
  assert.equal(value(readRunForDecision(lock, RUN_ID)).genesis.runId, RUN_ID);

  // A task id that changes after its first read: never written elsewhere.
  const second = tempRoot(t);
  const secondLock = lockFor(openStore(second));
  const taskShift = shifting('taskId', TASK, 'other-task');
  const made = value(createRun(secondLock, taskShift.genesis, AT[0]));
  assert.equal(taskShift.reads(), 1);
  assert.equal(made.genesis.taskId, TASK);
  assert.equal(existsSync(join(second, 'runs', 'other-task')), false);

  // A first read that is invalid is refused before any file-system call.
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _args, call) => {
    calls++;
    return call();
  });
  const third = tempRoot(t);
  const thirdLock = lockFor(openStore(third, counting));
  calls = 0;
  assert.equal(
    code(createRun(thirdLock, shifting('runId', 'run-1', RUN_ID).genesis, AT[0])),
    'invalid_id',
  );
  assert.equal(calls, 0);
  // A task id that differs from the lock's on its only read.
  assert.equal(
    code(createRun(thirdLock, shifting('taskId', 'other-task', TASK).genesis, AT[0])),
    'task_mismatch',
  );
  // Exact-field validation is unchanged: an extra field is refused.
  assert.equal(
    code(createRun(thirdLock, { ...GENESIS, extra: 1 } as RunGenesis, AT[0])),
    'encode_refused/bad_genesis',
  );
  assert.equal(existsSync(runDir(third)), false);
});

test('regression: the lock must stay owner-only, from acquisition to release', (t) => {
  // Acquisition refuses a lock file whose mode is not owner-only.
  const root = tempRoot(t);
  let lockFd = -1;
  const loose = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    if (name === 'openNew' && fileName(args[0]) === '.lock' && isOpened(result)) {
      lockFd = result.fd;
    }
    if (name === 'fstat' && args[0] === lockFd) {
      return { ...(result as object), mode: 0o644 };
    }
    return result;
  });
  assert.equal(code(acquireTaskLock(openStore(root, loose), TASK)), 'write_failed');
  // The file stays: the task remains locked (fail closed).
  assert.equal(code(acquireTaskLock(openStore(root), TASK)), 'task_locked');

  // Permission drift after acquisition ends the handle; nothing is written.
  const drift = twoEventRun(t);
  const lock = lockFor(openStore(drift));
  const lockPath = join(drift, 'runs', TASK, '.lock');
  const before = snapshot(drift);
  chmodSync(lockPath, 0o644);
  assert.equal(
    code(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])),
    'lock_lost',
  );
  assert.equal(code(readRunForDecision(lock, RUN_ID)), 'lock_lost');
  assert.equal(code(createRun(lock, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0])), 'lock_lost');
  // Restoring the mode does not revive the handle, and release keeps the file.
  chmodSync(lockPath, 0o600);
  assert.equal(code(readRunForDecision(lock, RUN_ID)), 'lock_lost');
  assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
  assert.equal(existsSync(lockPath), true);
  assert.deepEqual(snapshot(drift), before);

  // The store root is rechecked before release; the lock survives a refusal.
  const rooted = tempRoot(t);
  const rootLock = lockFor(openStore(rooted));
  chmodSync(rooted, 0o750);
  assert.equal(code(releaseTaskLock(rootLock)), 'store_invalid');
  assert.equal(existsSync(join(rooted, 'runs', TASK, '.lock')), true);
  chmodSync(rooted, 0o700);
  value(releaseTaskLock(rootLock));
  assert.equal(existsSync(join(rooted, 'runs', TASK, '.lock')), false);
});

test('regression: losing the lock during the verified read stops before any write', (t) => {
  for (const loss of ['replaced', 'loosened'] as const) {
    for (const operation of ['append', 'decision'] as const) {
      const root = twoEventRun(t);
      const lockPath = join(root, 'runs', TASK, '.lock');
      let armed = false;
      const losing = wrap(nodeRunStoreFs, (name, args, call) => {
        // While the record is being read, the lock changes underneath.
        if (armed && name === 'open' && fileName(args[0]) === 'events.jsonl') {
          armed = false;
          if (loss === 'replaced') {
            unlinkSync(lockPath);
            writeFileSync(lockPath, 'replacement', { mode: 0o600 });
          } else {
            chmodSync(lockPath, 0o640);
          }
        }
        return call();
      });
      const lock = lockFor(openStore(root, losing));
      const before = snapshot(root);
      armed = true;
      const result =
        operation === 'append'
          ? appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])
          : readRunForDecision(lock, RUN_ID);
      assert.equal(code(result), 'lock_lost', `${loss} ${operation}`);
      // The record is untouched and the lock file found is preserved.
      assert.deepEqual(snapshot(root), before);
      assert.equal(existsSync(tempPath(root)), false);
      if (loss === 'replaced') {
        assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
      } else {
        assert.equal(mode(lockPath), 0o640);
      }
      assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
      assert.equal(existsSync(lockPath), true);
    }
  }
});

// ---------------------------------------------------------------------------
// Review 0052: the held lock descriptor
// ---------------------------------------------------------------------------

test('regression: a replacement is refused even when its path reports the original identity', (t) => {
  // Simulates inode reuse on any platform: after the swap, `lstat` of the
  // lock path reports the original identity. The held descriptor still
  // shows the original file, now with no links, so the lock is lost.
  for (const operation of ['create', 'append', 'decision', 'release'] as const) {
    const root = twoEventRun(t);
    const lockPath = join(root, 'runs', TASK, '.lock');
    const spoof: { identity?: string } = {};
    const reusing = wrap(nodeRunStoreFs, (name, args, call) => {
      const result = call();
      if (
        spoof.identity !== undefined &&
        name === 'lstat' &&
        args[0] === lockPath &&
        result !== undefined
      ) {
        return { ...(result as object), identity: spoof.identity };
      }
      return result;
    });
    const lock = lockFor(openStore(root, reusing));
    const original = nodeRunStoreFs.lstat(lockPath);
    assert.ok(original !== undefined);
    unlinkSync(lockPath);
    writeFileSync(lockPath, 'replacement', { mode: 0o600 });
    spoof.identity = original.identity;
    // The path alone now looks exactly like the issued lock.
    assert.equal(reusing.lstat(lockPath)?.identity, original.identity);
    const before = snapshot(root);
    const result =
      operation === 'create'
        ? createRun(lock, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0])
        : operation === 'append'
          ? appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2])
          : operation === 'decision'
            ? readRunForDecision(lock, RUN_ID)
            : releaseTaskLock(lock);
    assert.equal(code(result), 'lock_lost', operation);
    assert.deepEqual(snapshot(root), before);
    assert.equal(existsSync(runDir(root, TASK, OTHER_RUN_ID)), false);
    assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
    assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
  }
});

/** Tracks every descriptor, flags double closes, and counts lock closes. */
function fdTracker(base: RunStoreFs = nodeRunStoreFs): {
  fs: RunStoreFs;
  lockOpen: () => number;
  lockCloses: () => number;
  doubleCloses: () => number;
} {
  const open = new Set<number>();
  const lockFds = new Set<number>();
  let lockCloses = 0;
  let doubleCloses = 0;
  const fs = wrap(base, (name, args, call) => {
    if (name === 'close') {
      const fd = args[0] as number;
      if (!open.delete(fd)) {
        doubleCloses++;
      }
      if (lockFds.delete(fd)) {
        lockCloses++;
      }
      return call();
    }
    const result = call();
    if ((name === 'open' || name === 'openNew' || name === 'openAppend') && isOpened(result)) {
      open.add(result.fd);
      if (name === 'openNew' && fileName(args[0]) === '.lock') {
        lockFds.add(result.fd);
      }
    }
    if (name === 'openDirectory' && typeof result === 'number') {
      open.add(result);
    }
    return result;
  });
  return {
    fs,
    lockOpen: () => lockFds.size,
    lockCloses: () => lockCloses,
    doubleCloses: () => doubleCloses,
  };
}

test('the lock descriptor is held for the life of the lock and closed exactly once', (t) => {
  // Release: open throughout the command, closed once by the release.
  const root = tempRoot(t);
  const tracked = fdTracker();
  const lock = lockFor(openStore(root, tracked.fs));
  createFixture(lock);
  value(readRunForDecision(lock, RUN_ID));
  assert.equal(tracked.lockOpen(), 1);
  assert.equal(tracked.lockCloses(), 0);
  value(releaseTaskLock(lock));
  assert.equal(tracked.lockOpen(), 0);
  assert.equal(tracked.lockCloses(), 1);
  assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
  assert.equal(tracked.lockCloses(), 1);
  assert.equal(tracked.doubleCloses(), 0);

  // A refused release keeps the handle live and its descriptor open; a retry
  // after the root is fixed closes it once.
  const retry = tempRoot(t);
  const retryTracked = fdTracker();
  const retryLock = lockFor(openStore(retry, retryTracked.fs));
  chmodSync(retry, 0o750);
  assert.equal(code(releaseTaskLock(retryLock)), 'store_invalid');
  assert.equal(retryTracked.lockOpen(), 1);
  chmodSync(retry, 0o700);
  value(releaseTaskLock(retryLock));
  assert.equal(retryTracked.lockCloses(), 1);
  assert.equal(retryTracked.doubleCloses(), 0);

  // Detected loss: closed once at the first checkpoint, never again.
  const lost = twoEventRun(t);
  const lostTracked = fdTracker();
  const lostLock = lockFor(openStore(lost, lostTracked.fs));
  const lockPath = join(lost, 'runs', TASK, '.lock');
  unlinkSync(lockPath);
  writeFileSync(lockPath, 'replacement', { mode: 0o600 });
  assert.equal(code(readRunForDecision(lostLock, RUN_ID)), 'lock_lost');
  assert.equal(lostTracked.lockCloses(), 1);
  assert.equal(code(appendEvent(lostLock, RUN_ID, { type: 'start_round' }, AT[2])), 'lock_lost');
  assert.equal(code(createRun(lostLock, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0])), 'lock_lost');
  assert.equal(code(releaseTaskLock(lostLock)), 'lock_lost');
  assert.equal(lostTracked.lockCloses(), 1);
  assert.equal(lostTracked.lockOpen(), 0);
  assert.equal(lostTracked.doubleCloses(), 0);
  assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
});

test('an acquisition failure closes the new lock descriptor exactly once', (t) => {
  const failures: [string, keyof RunStoreFs, (result: unknown) => unknown][] = [
    // The new lock file's mode is not owner-only after fchmod.
    ['loose mode', 'fstat', (result) => ({ ...(result as object), mode: 0o644 })],
    [
      'fchmod throws',
      'fchmod',
      () => {
        throw new Error('injected');
      },
    ],
    [
      'fstat throws',
      'fstat',
      () => {
        throw new Error('injected');
      },
    ],
  ];
  for (const [label, method, inject] of failures) {
    const root = tempRoot(t);
    let lockFd = -1;
    const faulty = wrap(nodeRunStoreFs, (name, args, call) => {
      if (name === method && args[0] === lockFd) {
        return inject(call());
      }
      const result = call();
      if (name === 'openNew' && fileName(args[0]) === '.lock' && isOpened(result)) {
        lockFd = result.fd;
      }
      return result;
    });
    const tracked = fdTracker(faulty);
    assert.equal(code(acquireTaskLock(openStore(root, tracked.fs), TASK)), 'write_failed', label);
    assert.equal(tracked.lockCloses(), 1, label);
    assert.equal(tracked.lockOpen(), 0, label);
    assert.equal(tracked.doubleCloses(), 0, label);
    // The lock file stays, so the task remains locked (fail closed).
    assert.equal(code(acquireTaskLock(openStore(root), TASK)), 'task_locked', label);
  }
});

// ---------------------------------------------------------------------------
// Plan publication (review 0055 design, prompt 0056)
// ---------------------------------------------------------------------------

/** A run holding only its genesis event, written with the real adapter. */
function genesisRun(t: TestContext): string {
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  value(createRun(lock, GENESIS, AT[0]));
  value(releaseTaskLock(lock));
  return root;
}

/** Writes `bytes` at the plan path, owner-only. */
function placePlan(root: string, bytes: string | Uint8Array, fileMode = 0o600): void {
  writeFileSync(planPath(root), bytes, { mode: fileMode });
  chmodSync(planPath(root), fileMode);
}

/** The event count, from a diagnostic read (no lock needed). */
function eventCount(root: string): number {
  return value(readRunDiagnostic(openStore(root), TASK, RUN_ID)).eventCount;
}

/** The SHA-256 the event names, read back from the log without the store. */
function recordedDigest(root: string): string | undefined {
  const lines = readFileSync(eventsPath(root), 'utf8').trim().split('\n');
  const event = lines
    .map((line) => JSON.parse(line) as { type: string; payload: { plan_digest?: string } })
    .find((entry) => entry.type === 'plan_ready');
  return event?.payload.plan_digest;
}

test('publishing writes the exact canonical plan and records its digest', (t) => {
  // Independent fixture checks: the hand-written bytes are the digest's.
  assert.equal(sha(PLAN_TEXT), PLAN_DIGEST);
  assert.equal(sha(L1), H1);
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const result = published(publish(lock));
  assert.equal(result.kind, 'recorded');
  assert.equal(result.planDigest, PLAN_DIGEST);
  assert.ok(result.kind === 'recorded' && !result.reusedFile);
  assert.equal(result.run.eventCount, 2);
  assert.equal(result.run.anchor.seq, 1);
  assert.equal(result.run.anchor.hash, H1);
  assert.equal(result.run.position.state, 'awaiting_plan_approval');
  assert.ok(Object.isFrozen(result));
  // The file, the event and the fixture agree.
  const file = readFileSync(planPath(root));
  assert.equal(file.toString('utf8'), PLAN_TEXT);
  assert.equal(sha(file), PLAN_DIGEST);
  assert.equal(recordedDigest(root), PLAN_DIGEST);
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n${L1}\n`);
  const info = lstatSync(planPath(root));
  assert.equal(info.mode & 0o777, 0o600);
  assert.equal(info.nlink, 1);
  assert.equal(info.isFile(), true);
  assert.deepEqual(value(readRunForDecision(lock, RUN_ID)), result.run);
  assert.equal(value(readRunDiagnostic(openStore(root), TASK, RUN_ID)).planDigest, PLAN_DIGEST);
});

test('a generic append refuses plan_ready before any file-system call', (t) => {
  const root = genesisRun(t);
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _args, call) => {
    calls++;
    return call();
  });
  const lock = lockFor(openStore(root, counting));
  const before = snapshot(root);
  calls = 0;
  assert.equal(
    code(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1])),
    'plan_publication_required',
  );
  // The type is read once: a getter cannot show one type to the check and
  // another to the encoder.
  let reads = 0;
  const shifty = { planDigest: PLAN_DIGEST } as Record<string, unknown>;
  Object.defineProperty(shifty, 'type', {
    enumerable: true,
    get: () => (++reads === 1 ? 'plan_ready' : 'abort'),
  });
  assert.equal(
    code(appendEvent(lock, RUN_ID, shifty as never, AT[1])),
    'plan_publication_required',
  );
  assert.equal(reads, 1);
  assert.equal(code(appendEvent(lock, RUN_ID, null as never, AT[1])), 'encode_refused/bad_event');
  assert.equal(calls, 0);
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(planPath(root)), false);
  assert.equal(eventCount(root), 1);
  assert.ok(STORE_CODES.includes('plan_publication_required'));
});

test('an invalid plan or a bad basis is refused before any file-system call', (t) => {
  const root = genesisRun(t);
  let calls = 0;
  const counting = wrap(nodeRunStoreFs, (_name, _args, call) => {
    calls++;
    return call();
  });
  const lock = lockFor(openStore(root, counting));
  const basis = value(readRunForDecision(lock, RUN_ID));
  calls = 0;
  let getterCalls = 0;
  const withGetter = { ...PLAN } as Record<string, unknown>;
  Object.defineProperty(withGetter, 'summary', {
    enumerable: true,
    get: () => {
      getterCalls++;
      return 'x';
    },
  });
  const tooLarge = {
    ...PLAN,
    steps: Array.from({ length: 20 }, () => ({ title: 't', detail: 'd'.repeat(4000) })),
  };
  for (const plan of [
    undefined,
    {},
    { ...PLAN, extra: true },
    { ...PLAN, plan_schema_version: 2 },
    withGetter,
    tooLarge,
  ]) {
    assert.equal(code(publishPlan(lock, basis, plan, AT[1])), 'plan_refused');
  }
  assert.equal(getterCalls, 0);
  // A basis for another task is refused before the record is read.
  const otherTask = { ...basis, genesis: { ...basis.genesis, taskId: 'other-task' } };
  assert.equal(code(publishPlan(lock, otherTask, PLAN, AT[1])), 'task_mismatch');
  assert.equal(calls, 0);
  assert.equal(existsSync(planPath(root)), false);
  // A bad timestamp is refused by the encoder before the file is created.
  assert.equal(code(publishPlan(lock, basis, PLAN, 'yesterday')), 'encode_refused/bad_timestamp');
  assert.equal(existsSync(planPath(root)), false);
  assert.equal(eventCount(root), 1);
});

test('a changed caller value after the call cannot change the published bytes', (t) => {
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const plan = structuredClone({ ...PLAN }) as { summary: string };
  const basis = value(readRunForDecision(lock, RUN_ID));
  const result = published(publishPlan(lock, basis, plan, AT[1]));
  plan.summary = 'changed later';
  assert.equal(readFileSync(planPath(root), 'utf8'), PLAN_TEXT);
  assert.equal(result.planDigest, sha(readFileSync(planPath(root))));
});

test('a repeated request appends nothing and verifies the file', (t) => {
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const stale = value(readRunForDecision(lock, RUN_ID));
  published(publishPlan(lock, stale, PLAN, AT[1]));
  const before = snapshot(root);
  const inode = lstatSync(planPath(root)).ino;
  // A fresh basis: already recorded, nothing written.
  const again = published(publish(lock, PLAN, AT[2]));
  assert.equal(again.kind, 'already_recorded');
  assert.equal(again.planDigest, PLAN_DIGEST);
  assert.equal(again.run.eventCount, 2);
  assert.deepEqual(snapshot(root), before);
  assert.equal(lstatSync(planPath(root)).ino, inode);
  // The basis taken before publication has moved.
  assert.equal(code(publishPlan(lock, stale, PLAN, AT[2])), 'anchor_moved');
  // Another plan conflicts with the recorded one.
  assert.equal(code(publish(lock, OTHER_PLAN, AT[2])), 'plan_conflict');
  assert.deepEqual(snapshot(root), before);
  // Still recorded after approval.
  value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
  assert.equal(published(publish(lock)).kind, 'already_recorded');
  assert.equal(code(publish(lock, OTHER_PLAN)), 'plan_conflict');
});

test('a recorded plan whose file changed is inconsistent, and nothing is repaired', (t) => {
  const changes: [string, (root: string) => void][] = [
    ['edited', (root) => placePlan(root, `${PLAN_TEXT} `)],
    ['removed', (root) => unlinkSync(planPath(root))],
    [
      'replaced by a symlink',
      (root) => {
        const target = join(root, 'elsewhere.json');
        placePlan(root, PLAN_TEXT);
        writeFileSync(target, PLAN_TEXT, { mode: 0o600 });
        unlinkSync(planPath(root));
        symlinkSync(target, planPath(root));
      },
    ],
    ['loosened', (root) => chmodSync(planPath(root), 0o644)],
  ];
  for (const [label, change] of changes) {
    const root = twoEventRun(t);
    change(root);
    const before = snapshot(root);
    const lock = lockFor(openStore(root));
    assert.equal(code(publish(lock)), 'run_record_inconsistent/plan_file_changed', label);
    assert.deepEqual(snapshot(root), before, label);
    assert.equal(eventCount(root), 2, label);
  }
});

test('an identical file from an earlier attempt is reused, synced, then recorded', (t) => {
  const root = genesisRun(t);
  placePlan(root, PLAN_TEXT);
  const inode = lstatSync(planPath(root)).ino;
  const { fs, log } = recorder();
  const lock = lockFor(openStore(root, fs));
  const basis = value(readRunForDecision(lock, RUN_ID));
  log.length = 0;
  const result = published(publishPlan(lock, basis, PLAN, AT[1]));
  assert.ok(result.kind === 'recorded' && result.reusedFile);
  assert.equal(lstatSync(planPath(root)).ino, inode);
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n${L1}\n`);
  assert.deepEqual(log, [
    // No create: the verified file and its directory are synced, then the
    // event is appended.
    'fsync plan.canonical.json',
    'close plan.canonical.json',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
    'openAppend events.jsonl',
    'write events.jsonl',
    'fsync events.jsonl',
    'close events.jsonl',
    'openNew state.json.tmp',
    'fchmod state.json.tmp',
    'write state.json.tmp',
    'fsync state.json.tmp',
    'close state.json.tmp',
    'rename state.json.tmp state.json',
    `openDirectory ${RUN_ID}`,
    `fsync ${RUN_ID}`,
    `close ${RUN_ID}`,
  ]);
});

test('conflicting, incomplete and unsafe files are refused and preserved', (t) => {
  const cases: [string, (root: string) => void, string][] = [
    ['different bytes', (root) => placePlan(root, `${PLAN_TEXT} `), 'plan_conflict'],
    [
      'another plan',
      (root) => placePlan(root, PLAN_TEXT.replace('Publish', 'Change')),
      'plan_conflict',
    ],
    ['a prefix', (root) => placePlan(root, PLAN_TEXT.slice(0, 40)), 'plan_file_unsafe/incomplete'],
    ['empty', (root) => placePlan(root, ''), 'plan_file_unsafe/incomplete'],
    ['group-readable', (root) => placePlan(root, PLAN_TEXT, 0o640), 'plan_file_unsafe/permissions'],
    [
      'a second link',
      (root) => {
        placePlan(root, PLAN_TEXT);
        linkSync(planPath(root), join(root, 'second-name'));
      },
      'plan_file_unsafe/multiple_links',
    ],
    [
      'a symlink to an identical file',
      (root) => {
        const target = join(root, 'target.json');
        writeFileSync(target, PLAN_TEXT, { mode: 0o600 });
        symlinkSync(target, planPath(root));
      },
      'plan_file_unsafe/not_regular',
    ],
    [
      'a directory',
      (root) => mkdirSync(planPath(root), { mode: 0o700 }),
      'plan_file_unsafe/not_regular',
    ],
  ];
  for (const [label, prepare, expected] of cases) {
    const root = genesisRun(t);
    prepare(root);
    const before = snapshot(root);
    const info = lstatSync(planPath(root));
    const lock = lockFor(openStore(root));
    assert.equal(code(publish(lock)), expected, label);
    // Preserved: same object, same bytes; nothing recorded.
    assert.deepEqual(snapshot(root), before, label);
    const after = lstatSync(planPath(root));
    assert.equal(after.ino, info.ino, label);
    assert.equal(after.mode, info.mode, label);
    assert.equal(eventCount(root), 1, label);
    // A retry gives the same refusal.
    assert.equal(code(publish(lock)), expected, label);
  }
  // The symlink target is never opened.
  const root = genesisRun(t);
  const target = join(root, 'target.json');
  writeFileSync(target, PLAN_TEXT, { mode: 0o600 });
  symlinkSync(target, planPath(root));
  let opened = false;
  const watching = wrap(nodeRunStoreFs, (name, args, call) => {
    if ((name === 'open' || name === 'openNew') && fileName(args[0]) === 'target.json') {
      opened = true;
    }
    return call();
  });
  assert.equal(code(publish(lockFor(openStore(root, watching)))), 'plan_file_unsafe/not_regular');
  assert.equal(opened, false);
  assert.equal(readFileSync(target, 'utf8'), PLAN_TEXT);
  // A too-large file is refused before any byte is read.
  const large = genesisRun(t);
  placePlan(large, PLAN_TEXT);
  truncateSync(planPath(large), 64 * 1024 + 1);
  let planOpens = 0;
  const opens = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'open' && fileName(args[0]) === 'plan.canonical.json') planOpens++;
    return call();
  });
  const lock = lockFor(openStore(large, opens));
  assert.equal(code(publish(lock)), 'plan_file_unsafe/too_large');
  assert.equal(planOpens, 0);
  assert.equal(lstatSync(planPath(large)).size, 64 * 1024 + 1);
});

test('only a run in planning can publish a first plan', (t) => {
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  value(appendEvent(lock, RUN_ID, { type: 'abort' }, AT[1]));
  assert.equal(code(publish(lock, PLAN, AT[2])), 'not_planning');
  assert.equal(existsSync(planPath(root)), false);
  // Not reused either, even if identical.
  placePlan(root, PLAN_TEXT);
  assert.equal(code(publish(lock, PLAN, AT[2])), 'not_planning');
  assert.equal(eventCount(root), 2);
});

test('a moved anchor or an inconsistent record stops publication', (t) => {
  // An earlier basis.
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const basis = value(readRunForDecision(lock, RUN_ID));
  value(appendEvent(lock, RUN_ID, { type: 'abort' }, AT[1]));
  const before = snapshot(root);
  assert.equal(code(publishPlan(lock, basis, PLAN, AT[2])), 'anchor_moved');
  assert.deepEqual(snapshot(root), before);
  assert.equal(existsSync(planPath(root)), false);
  // A basis with the right ids but another anchor.
  const forged = { ...basis, anchor: { seq: 0, hash: 'f'.repeat(64) } };
  assert.equal(code(publishPlan(lock, forged as VerifiedRun, PLAN, AT[2])), 'anchor_moved');

  // Inconsistent records: no plan file is created.
  const damages: [string, (root: string) => void][] = [
    [
      'run_record_inconsistent/torn_line',
      (r) => writeFileSync(eventsPath(r), '{"at', { flag: 'a' }),
    ],
    ['run_record_inconsistent/stale_temp_file', (r) => placeTemp(r)],
    ['run_record_inconsistent/missing_state', (r) => unlinkSync(statePath(r))],
  ];
  for (const [expected, damage] of damages) {
    const dir = genesisRun(t);
    const damagedLock = lockFor(openStore(dir));
    const good = value(readRunForDecision(damagedLock, RUN_ID));
    damage(dir);
    const snap = snapshot(dir);
    assert.equal(code(publishPlan(damagedLock, good, PLAN, AT[1])), expected);
    assert.deepEqual(snapshot(dir), snap);
    assert.equal(existsSync(planPath(dir)), false);
  }

  // The record moves after the plan file is written, before the append.
  const moving = genesisRun(t);
  const scratch = genesisRun(t);
  const scratchLock = lockFor(openStore(scratch));
  value(appendEvent(scratchLock, RUN_ID, { type: 'abort' }, AT[1]));
  value(releaseTaskLock(scratchLock));
  const movedEvents = readFileSync(eventsPath(scratch));
  const movedState = readFileSync(statePath(scratch));
  const mover = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    if (name === 'openDirectory' && fileName(args[0]) === RUN_ID && existsSync(planPath(moving))) {
      // Another writer's complete append: same files, new anchor.
      writeFileSync(eventsPath(moving), movedEvents);
      writeFileSync(statePath(moving), movedState);
    }
    return result;
  });
  const movingLock = lockFor(openStore(moving, mover));
  assert.equal(code(publish(movingLock)), 'anchor_moved');
  assert.equal(readFileSync(eventsPath(moving)).equals(movedEvents), true);
  // The identical file stays; the run is no longer in planning.
  assert.equal(readFileSync(planPath(moving), 'utf8'), PLAN_TEXT);
});

function placeTemp(root: string): void {
  writeFileSync(tempPath(root), 'leftover', { mode: 0o600 });
}

test('losing the lock stops publication and is reported', (t) => {
  // Lost before the call: nothing is created.
  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const lockPath = join(root, 'runs', TASK, '.lock');
  unlinkSync(lockPath);
  writeFileSync(lockPath, 'someone else', { mode: 0o600 });
  assert.equal(code(publishPlan(lock, basis, PLAN, AT[1])), 'lock_lost');
  assert.equal(existsSync(planPath(root)), false);
  assert.equal(readFileSync(lockPath, 'utf8'), 'someone else');

  // Lost while the plan file is written: the file stays, nothing is recorded,
  // and an explicit retry under a new lock reuses it.
  const during = genesisRun(t);
  const duringLock = join(during, 'runs', TASK, '.lock');
  const stealing = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    if (name === 'openNew' && fileName(args[0]) === 'plan.canonical.json') {
      unlinkSync(duringLock);
      writeFileSync(duringLock, 'someone else', { mode: 0o600 });
    }
    return result;
  });
  const stolen = lockFor(openStore(during, stealing));
  assert.equal(code(publish(stolen)), 'lock_lost');
  assert.equal(readFileSync(planPath(during), 'utf8'), PLAN_TEXT);
  assert.equal(readFileSync(duringLock, 'utf8'), 'someone else');
  unlinkSync(duringLock);
  assert.equal(eventCount(during), 1);
  const retry = lockFor(openStore(during));
  const result = published(publish(retry));
  assert.ok(result.kind === 'recorded' && result.reusedFile);

  // Lost after a failed append, before classification: the outcome is unknown.
  const after = genesisRun(t);
  const afterLock = join(after, 'runs', TASK, '.lock');
  let fsyncs = 0;
  let eventsFd = -1;
  const failing = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'fsync' && args[0] === eventsFd) {
      fsyncs++;
      unlinkSync(afterLock);
      writeFileSync(afterLock, 'someone else', { mode: 0o600 });
      throw new Error('injected failure');
    }
    const opened = call();
    if (name === 'openAppend' && isOpened(opened)) {
      eventsFd = opened.fd;
    }
    return opened;
  });
  assert.equal(code(publish(lockFor(openStore(after, failing)))), 'outcome_unknown');
  assert.equal(fsyncs, 1);
  assert.equal(readFileSync(afterLock, 'utf8'), 'someone else');
});

test('injected failures are classified from a fresh locked read', (t) => {
  type Expect = {
    result: string;
    events: number;
    file: 'none' | 'plan' | 'partial';
    retry: string;
  };
  const cases: [keyof RunStoreFs, string, number, Expect][] = [
    // Before the plan file exists.
    [
      'openNew',
      'plan.canonical.json',
      1,
      { result: 'failed_before_publication', events: 1, file: 'none', retry: 'recorded' },
    ],
    [
      'fchmod',
      'plan.canonical.json',
      1,
      {
        result: 'plan_file_unsafe/incomplete',
        events: 1,
        file: 'partial',
        retry: 'plan_file_unsafe/incomplete',
      },
    ],
    // The file is complete but not recorded.
    [
      'fsync',
      'plan.canonical.json',
      1,
      { result: 'plan_unrecorded', events: 1, file: 'plan', retry: 'reused' },
    ],
    ['fsync', RUN_ID, 1, { result: 'plan_unrecorded', events: 1, file: 'plan', retry: 'reused' }],
    [
      'openAppend',
      'events.jsonl',
      1,
      { result: 'plan_unrecorded', events: 1, file: 'plan', retry: 'reused' },
    ],
    [
      'write',
      'events.jsonl',
      1,
      { result: 'plan_unrecorded', events: 1, file: 'plan', retry: 'reused' },
    ],
    // During the append: inconsistent, preserved, never repaired.
    [
      'fsync',
      'events.jsonl',
      1,
      {
        result: 'run_record_inconsistent/anchor_mismatch',
        events: -1,
        file: 'plan',
        retry: 'run_record_inconsistent/anchor_mismatch',
      },
    ],
    [
      'openNew',
      'state.json.tmp',
      1,
      {
        result: 'run_record_inconsistent/anchor_mismatch',
        events: -1,
        file: 'plan',
        retry: 'run_record_inconsistent/anchor_mismatch',
      },
    ],
    [
      'write',
      'state.json.tmp',
      1,
      {
        result: 'run_record_inconsistent/anchor_mismatch',
        events: -1,
        file: 'plan',
        retry: 'run_record_inconsistent/anchor_mismatch',
      },
    ],
    [
      'rename',
      'state.json.tmp',
      1,
      {
        result: 'run_record_inconsistent/anchor_mismatch',
        events: -1,
        file: 'plan',
        retry: 'run_record_inconsistent/anchor_mismatch',
      },
    ],
    // After the state rename: recorded, the last sync unconfirmed.
    [
      'fsync',
      RUN_ID,
      2,
      { result: 'recorded_sync_unconfirmed', events: 2, file: 'plan', retry: 'already_recorded' },
    ],
  ];
  for (const [method, file, nth, expect] of cases) {
    const label = `${method} ${file} ${nth}`;
    const root = genesisRun(t);
    const lock = lockFor(openStore(root, failOn(method, file, nth)));
    const result = publish(lock);
    if (expect.result === 'recorded_sync_unconfirmed') {
      const value = published(result);
      assert.equal(value.kind, 'recorded_sync_unconfirmed', label);
      assert.equal(value.planDigest, PLAN_DIGEST, label);
      assert.equal(value.run.anchor.hash, H1, label);
      assert.equal(recordedDigest(root), sha(readFileSync(planPath(root))), label);
    } else {
      assert.equal(code(result), expect.result, label);
    }
    if (expect.file === 'none') {
      assert.equal(existsSync(planPath(root)), false, label);
    } else if (expect.file === 'plan') {
      assert.equal(readFileSync(planPath(root), 'utf8'), PLAN_TEXT, label);
    } else {
      assert.ok(PLAN_TEXT.startsWith(readFileSync(planPath(root), 'utf8')), label);
      assert.ok(readFileSync(planPath(root)).length < PLAN_TEXT.length, label);
    }
    value(releaseTaskLock(lock));
    if (expect.events > 0) {
      assert.equal(eventCount(root), expect.events, label);
    }
    // An explicit retry with the real adapter and a fresh basis.
    const snap = snapshot(root);
    const fresh = lockFor(openStore(root));
    const basis = readRunForDecision(fresh, RUN_ID);
    if (!basis.ok) {
      assert.equal(code(basis), expect.retry, label);
      assert.deepEqual(snapshot(root), snap, label);
      continue;
    }
    const retried = publishPlan(fresh, basis.value, PLAN, AT[1]);
    if (
      expect.retry === 'recorded' ||
      expect.retry === 'reused' ||
      expect.retry === 'already_recorded'
    ) {
      const done = published(retried);
      assert.equal(
        done.kind,
        expect.retry === 'already_recorded' ? 'already_recorded' : 'recorded',
        label,
      );
      if (done.kind === 'recorded') {
        assert.equal(done.reusedFile, expect.retry === 'reused', label);
      }
      assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n${L1}\n`, label);
    } else {
      assert.equal(code(retried), expect.retry, label);
      assert.deepEqual(snapshot(root), snap, label);
    }
  }
});

test('a torn event line is preserved and refuses every retry', (t) => {
  const root = genesisRun(t);
  let eventsFd = -1;
  const tearing = wrap(nodeRunStoreFs, (name, _args, call) => {
    const result = call();
    if (name === 'openAppend' && isOpened(result)) {
      eventsFd = result.fd;
    }
    return result;
  });
  const torn = wrap(tearing, (name, args, call) => {
    if (name === 'write' && args[0] === eventsFd) {
      const [fd, bytes, offset] = args as [number, Uint8Array, number, number];
      nodeRunStoreFs.write(fd, bytes, offset, 12);
      throw new Error('injected failure');
    }
    return call();
  });
  const lock = lockFor(openStore(root, torn));
  assert.equal(code(publish(lock)), 'run_record_inconsistent/torn_line');
  value(releaseTaskLock(lock));
  const before = snapshot(root);
  const fresh = lockFor(openStore(root));
  assert.equal(code(readRunForDecision(fresh, RUN_ID)), 'run_record_inconsistent/torn_line');
  assert.deepEqual(snapshot(root), before);
  assert.equal(readFileSync(planPath(root), 'utf8'), PLAN_TEXT);
});

test('a plan file that reads back differently is never recorded', (t) => {
  const root = genesisRun(t);
  let planFd = -1;
  const altering = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    if (name === 'open' && fileName(args[0]) === 'plan.canonical.json' && isOpened(result)) {
      planFd = result.fd;
    }
    if (name === 'read' && args[0] === planFd && typeof result === 'number' && result > 0) {
      const buffer = args[1] as Uint8Array;
      const at = args[2] as number;
      buffer[at] = 0x20;
    }
    return result;
  });
  const lock = lockFor(openStore(root, altering));
  assert.equal(code(publish(lock)), 'plan_file_unsafe/changed_during_read');
  value(releaseTaskLock(lock));
  assert.equal(eventCount(root), 1);
  assert.equal(readFileSync(planPath(root), 'utf8'), PLAN_TEXT);
});

test('publication refusals carry fixed codes only', (t) => {
  const root = genesisRun(t);
  placePlan(root, `${PLAN_TEXT} `);
  const lock = lockFor(openStore(root));
  const results: PlanPublishResult[] = [
    publish(lock),
    publish(lock, {}),
    publishPlan(lock, value(readRunForDecision(lock, RUN_ID)), PLAN, 'bad'),
  ];
  chmodSync(planPath(root), 0o644);
  results.push(publish(lock));
  for (const result of results) {
    assert.equal(result.ok, false);
    const json = JSON.stringify(result);
    assert.ok(!json.includes(root), json);
    assert.ok(!json.includes('canonical'), json);
    assert.ok(!json.includes('Publish'), json);
    assert.ok(
      !result.ok &&
        ((STORE_CODES as readonly string[]).includes(result.code) ||
          (PLAN_PUBLISH_CODES as readonly string[]).includes(result.code)),
    );
    if (!result.ok && result.code === 'plan_file_unsafe') {
      assert.ok(PLAN_FILE_REASONS.includes(result.reason));
    }
  }
  for (const list of [PLAN_PUBLISH_CODES, PLAN_FILE_REASONS] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
  }
  assert.ok(STORE_REASONS.includes('plan_file_changed'));
});

// ---------------------------------------------------------------------------
// 0087: offline run-store opt-in for event schema version 2
// ---------------------------------------------------------------------------

const V2: CreateRunOptions = Object.freeze({ eventSchemaVersion: 2 });
/** `L0` with only the envelope version changed: the genesis payload is the same. */
const L0_V2 = L0.replace('"event_schema_version":1', '"event_schema_version":2');
/** The hash of `L0`, as `L1` records it in `prev_hash`. */
const H0 = 'fb7dbd5322ae4ed147cc61566acb6a8b6925b92e877e5eeac7304c7573446a67';
const VERIFIED_RUN_KEYS = [
  'anchor',
  'binding',
  'eventCount',
  'genesis',
  'largestLineBytes',
  'logBytes',
  'planDigest',
  'position',
  'replayedRoundApprovals',
];
const INSPECTION_KEYS = [
  'approved',
  'eventCount',
  'maxRepairRounds',
  'planDigest',
  'risk',
  'round',
  'runId',
  'state',
  'taskId',
];

/** The canonical genesis `state.json` text, written out by hand. */
const genesisState = (hash: string): string =>
  `{"anchor":{"hash":"${hash}","seq":0},"position":{"max_repair_rounds":2,"risk":"normal","round":0,"state":"planning"},"run_id":"${RUN_ID}","state_schema_version":1}`;

/** A Claude Code reservation the empty ledger accepts (run-record.test.ts). */
const claudeReserved = (invocationId: string): BudgetAppendEvent => ({
  type: 'budget',
  record: {
    type: 'budget_reserved',
    provider: 'claude_code',
    invocationId,
    inputs: { cap: 2_000_000n, allowance: 10_000_000n },
    reserved: 2_000_000n,
  },
});

/** The settlement of `claudeReserved(invocationId)`. */
const claudeSettled = (invocationId: string): BudgetAppendEvent => ({
  type: 'budget',
  record: {
    type: 'budget_settled',
    provider: 'claude_code',
    invocationId,
    reportedStatus: 'reported',
    reportedCost: 1_500_000n,
    debited: 2_000_000n,
    reportedExceedsCap: false,
  },
});

const INVOCATION = 'inv-1';
const RESERVE: BudgetAppendEvent = {
  type: 'budget',
  record: {
    type: 'budget_reserved',
    provider: 'openai',
    attemptId: INVOCATION,
    callType: 'plan',
    inputs: {
      model: 'gpt-test',
      clock: AT[1],
      priceTakenAt: AT[0],
      rates: { input: 2_000_000n, cachedInput: 500_000n, output: 8_000_000n },
      bytesPerToken: 4,
      maxPriceAgeSeconds: 86_400,
      inputBytes: 4_000,
      maxInputBytes: 100_000,
      maxOutputTokens: 1_000,
      allowance: 1_000_000n,
    },
    estimatedInputTokens: 1_000,
    reserved: 10_000n,
  },
};
const SETTLE: BudgetAppendEvent = {
  type: 'budget',
  record: {
    type: 'budget_settled',
    provider: 'openai',
    attemptId: INVOCATION,
    usageStatus: 'missing',
    reportedUsage: null,
    committed: 10_000n,
    exceededEstimate: false,
  },
};

/** A version 2 run holding only its genesis event, written with the real adapter. */
function v2Run(t: TestContext): string {
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  value(createRun(lock, GENESIS, AT[0], V2));
  value(releaseTaskLock(lock));
  return root;
}

function appended(result: BudgetAppendResult): BudgetAppendRecord {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

/** An adapter that counts every call. */
function counter(): { fs: RunStoreFs; calls: () => number; reset: () => void } {
  let calls = 0;
  const fs = wrap(nodeRunStoreFs, (_name, _args, call) => {
    calls++;
    return call();
  });
  return {
    fs,
    calls: () => calls,
    reset: () => {
      calls = 0;
    },
  };
}

interface LoggedEvent {
  readonly seq: number;
  readonly type: string;
  readonly event_schema_version: number;
  readonly prev_hash: string;
}

/** The run's log lines, parsed without the store. */
function logLines(root: string): LoggedEvent[] {
  return readFileSync(eventsPath(root), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as LoggedEvent);
}

test('createRun keeps the version 1 bytes when options are omitted, empty or version 1', (t) => {
  assert.equal(sha(L0), H0);
  const choices: (CreateRunOptions | undefined)[] = [undefined, {}, { eventSchemaVersion: 1 }];
  for (const options of choices) {
    const label = options === undefined ? 'omitted' : JSON.stringify(options);
    const root = tempRoot(t);
    const lock = lockFor(openStore(root));
    const created = value(createRun(lock, GENESIS, AT[0], options));
    assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0}\n`, label);
    assert.equal(readFileSync(statePath(root), 'utf8'), genesisState(H0), label);
    assert.equal(created.anchor.hash, H0, label);
    assert.equal(eventSchemaVersionFor(created), 1, label);
    assert.equal(budgetEvidenceFor(created), undefined, label);
    const reread = value(readRunForDecision(lock, RUN_ID));
    assert.deepEqual(reread, created, label);
    assert.equal(eventSchemaVersionFor(reread), 1, label);
    value(releaseTaskLock(lock));
  }
  // The three-event v1 fixture is unchanged.
  const root = tempRoot(t);
  createFixture(lockFor(openStore(root)));
  assert.equal(sha(readFileSync(eventsPath(root))), EVENTS_SHA256);
  assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);
});

test('createRun with version 2 writes the version 2 genesis and keeps the read shapes', (t) => {
  const h0v2 = sha(L0_V2);
  assert.notEqual(h0v2, H0);
  const root = tempRoot(t);
  const store = openStore(root);
  const lock = lockFor(store);
  const created = value(createRun(lock, GENESIS, AT[0], V2));
  assert.equal(readFileSync(eventsPath(root), 'utf8'), `${L0_V2}\n`);
  assert.equal(readFileSync(statePath(root), 'utf8'), genesisState(h0v2));
  assert.equal(created.anchor.hash, h0v2);
  assert.equal(eventSchemaVersionFor(created), 2);
  assert.deepEqual(budgetEvidenceFor(created)?.records, []);
  assert.deepEqual(Object.keys(created).sort(), VERIFIED_RUN_KEYS);
  assert.equal(mode(runDir(root)), 0o700);
  assert.equal(mode(eventsPath(root)), 0o600);
  assert.equal(mode(statePath(root)), 0o600);
  assert.equal(existsSync(tempPath(root)), false);
  const reread = value(readRunForDecision(lock, RUN_ID));
  assert.deepEqual(reread, created);
  assert.equal(eventSchemaVersionFor(reread), 2);
  assert.deepEqual(value(readRunDiagnostic(store, TASK, RUN_ID)), {
    taskId: TASK,
    runId: RUN_ID,
    state: 'planning',
    round: 0,
    eventCount: 1,
    planDigest: undefined,
    approved: false,
  });
  // An existing run is refused whatever the version.
  const before = snapshot(root);
  assert.equal(code(createRun(lock, GENESIS, AT[0], V2)), 'run_exists');
  assert.equal(code(createRun(lock, GENESIS, AT[0])), 'run_exists');
  assert.deepEqual(snapshot(root), before);
});

test('invalid createRun options are refused before any file-system call', (t) => {
  const root = tempRoot(t);
  const counted = counter();
  const lock = lockFor(openStore(root, counted.fs));
  let getterReads = 0;
  const getter = {};
  Object.defineProperty(getter, 'eventSchemaVersion', {
    enumerable: true,
    get: () => {
      getterReads++;
      return 2;
    },
  });
  const invalid: unknown[] = [
    null,
    2,
    'v2',
    [],
    [2],
    { eventSchemaVersion: 0 },
    { eventSchemaVersion: 4 },
    { eventSchemaVersion: '2' },
    { eventSchemaVersion: 2n },
    { eventSchemaVersion: undefined },
    { eventSchemaVersion: null },
    { eventSchemaVersion: 2, extra: 1 },
    { other: 1 },
    JSON.parse('{"__proto__": 2}'),
    { [Symbol('version')]: 2 },
    // An inherited option is refused, not silently ignored.
    Object.create({ eventSchemaVersion: 2 }),
    getter,
  ];
  counted.reset();
  for (const [i, options] of invalid.entries()) {
    assert.equal(
      code(createRun(lock, GENESIS, AT[0], options as CreateRunOptions)),
      'options_invalid',
      `case ${i}`,
    );
  }
  // Options are checked first, even before the ids.
  assert.equal(
    code(createRun(lock, { ...GENESIS, runId: 'run-1' }, AT[0], 3 as never)),
    'options_invalid',
  );
  assert.equal(counted.calls(), 0);
  assert.equal(getterReads, 0);
  assert.equal(existsSync(runDir(root)), false);
});

test('a budget event is appended to a version 2 run only against its basis', (t) => {
  const root = v2Run(t);
  const lock = lockFor(openStore(root));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const first = appended(appendBudgetEvent(lock, basis, RESERVE, AT[1]));
  assert.equal(first.kind, 'recorded');
  assert.ok(Object.isFrozen(first));
  assert.equal(first.run.eventCount, 2);
  assert.equal(first.run.position.state, 'planning');
  const reread = value(readRunForDecision(lock, RUN_ID));
  assert.deepEqual(reread, first.run);
  assert.equal(eventSchemaVersionFor(reread), 2);
  const kinds = budgetEvidenceFor(reread)?.records.map((record) => record.type);
  assert.deepEqual(kinds, ['budget_reserved']);
  const lines = logLines(root);
  const shape = lines.map((line) => [line.seq, line.type, line.event_schema_version]);
  assert.deepEqual(shape, [
    [0, 'run_created', 2],
    [1, 'budget_reserved', 2],
  ]);
  assert.equal(lines[1]?.prev_hash, sha(L0_V2));
  const secondLine = readFileSync(eventsPath(root), 'utf8').split('\n')[1] ?? '';
  assert.equal(sha(secondLine), first.run.anchor.hash);
  assert.equal(existsSync(tempPath(root)), false);

  // A stale basis is refused and changes nothing, so a retry never records twice.
  const before = snapshot(root);
  assert.equal(code(appendBudgetEvent(lock, basis, RESERVE, AT[1])), 'anchor_moved');
  assert.equal(code(appendBudgetEvent(lock, basis, SETTLE, AT[2])), 'anchor_moved');
  assert.deepEqual(snapshot(root), before);

  // The current basis settles the reservation.
  const second = appended(appendBudgetEvent(lock, reread, SETTLE, AT[2]));
  assert.equal(second.run.eventCount, 3);
  const settled = value(readRunForDecision(lock, RUN_ID));
  const settledKinds = budgetEvidenceFor(settled)?.records.map((record) => record.type);
  assert.deepEqual(settledKinds, ['budget_reserved', 'budget_settled']);
  value(releaseTaskLock(lock));
});

test('a budget append is refused on version 1 and for bad input, without a write', (t) => {
  // A version 1 run: refused after the decision read, before any write.
  const v1 = genesisRun(t);
  const rec1 = recorder();
  const lock1 = lockFor(openStore(v1, rec1.fs));
  const basis1 = value(readRunForDecision(lock1, RUN_ID));
  const before1 = snapshot(v1);
  rec1.log.length = 0;
  assert.equal(code(appendBudgetEvent(lock1, basis1, RESERVE, AT[1])), 'version_mismatch');
  assert.deepEqual(rec1.log, []);
  assert.deepEqual(snapshot(v1), before1);
  value(releaseTaskLock(lock1));

  // A version 2 run: the encoder's refusals, before any write.
  const v2 = v2Run(t);
  const rec2 = recorder();
  const lock2 = lockFor(openStore(v2, rec2.fs));
  const basis2 = value(readRunForDecision(lock2, RUN_ID));
  const before2 = snapshot(v2);
  rec2.log.length = 0;
  // The ledger refuses a settlement with no reservation.
  assert.equal(
    code(appendBudgetEvent(lock2, basis2, claudeSettled('inv-9'), AT[1])),
    'encode_refused/budget_inconsistent',
  );
  assert.equal(
    code(appendBudgetEvent(lock2, basis2, RESERVE, 'bad')),
    'encode_refused/bad_timestamp',
  );
  assert.equal(
    code(appendBudgetEvent(lock2, basis2, { ...RESERVE, extra: 1 } as never, AT[1])),
    'encode_refused/bad_event',
  );
  assert.deepEqual(rec2.log, []);
  assert.deepEqual(snapshot(v2), before2);
  value(releaseTaskLock(lock2));

  // Bad events, bases and tasks touch no file at all.
  const counted = counter();
  const lock3 = lockFor(openStore(v2, counted.fs));
  counted.reset();
  const record = RESERVE.record;
  for (const event of [
    null,
    {},
    'budget',
    { type: 'budget_reserved', record },
    { type: 'plan_approved', binding: BINDING },
  ]) {
    assert.equal(
      code(appendBudgetEvent(lock3, basis2, event as never, AT[1])),
      'encode_refused/bad_event',
    );
  }
  for (const basis of [
    undefined,
    { genesis: { runId: 'run-1', taskId: TASK }, anchor: { seq: 0, hash: '0' }, eventCount: 1 },
    { genesis: { runId: RUN_ID, taskId: TASK }, anchor: { seq: 0, hash: '0' } },
  ]) {
    assert.equal(code(appendBudgetEvent(lock3, basis as never, RESERVE, AT[1])), 'invalid_id');
  }
  const otherTask = { genesis: { runId: RUN_ID, taskId: 'other-task' }, anchor: basis2.anchor };
  assert.equal(
    code(
      appendBudgetEvent(
        lock3,
        { ...otherTask, eventCount: 1 } as never,
        claudeReserved('i'),
        AT[1],
      ),
    ),
    'task_mismatch',
  );
  assert.equal(counted.calls(), 0);
  assert.deepEqual(snapshot(v2), before2);
});

test('the generic append and the approval route never record a budget event', (t) => {
  for (const make of [genesisRun, v2Run]) {
    const root = make(t);
    const counted = counter();
    const lock = lockFor(openStore(root, counted.fs));
    const before = snapshot(root);
    const record = RESERVE.record;
    const required = 'budget_append_required';
    counted.reset();
    for (const event of [
      RESERVE,
      { type: 'budget_reserved', record },
      { type: 'budget_settled', record },
      { type: 'budget_refused', record },
    ]) {
      assert.equal(code(appendEvent(lock, RUN_ID, event as never, AT[1])), required);
    }
    // The type is read once: a getter cannot show one type to the check and
    // another to the encoder.
    let reads = 0;
    const shifty = { record } as Record<string, unknown>;
    Object.defineProperty(shifty, 'type', {
      enumerable: true,
      get: () => (++reads === 1 ? 'budget' : 'abort'),
    });
    assert.equal(code(appendEvent(lock, RUN_ID, shifty as never, AT[1])), required);
    assert.equal(reads, 1);
    assert.equal(counted.calls(), 0);
    // The approval route accepts only `plan_approved`.
    const basis = value(readRunForDecision(lock, RUN_ID));
    for (const event of [
      RESERVE,
      { type: 'budget_reserved', record },
      { type: 'plan_approved', binding: BINDING, record },
    ]) {
      assert.equal(
        code(recordPlanApproval(lock, basis, event as never, AT[1])),
        'encode_refused/bad_event',
      );
    }
    assert.deepEqual(snapshot(root), before);
    value(releaseTaskLock(lock));
    assert.equal(eventCount(root), 1);
  }

  // On a version 2 run, approval still records `plan_approved`, and a budget
  // event in the implementing state preserves the position and binding.
  const root = v2Run(t);
  const lock = lockFor(openStore(root));
  const ready = published(publish(lock)).run;
  const approved = recordPlanApproval(
    lock,
    ready,
    { type: 'plan_approved', binding: BINDING },
    AT[2],
  );
  assert.ok(approved.ok, JSON.stringify(approved));
  assert.equal(approved.value.run.position.state, 'plan_approved');
  assert.equal(eventSchemaVersionFor(approved.value.run), 2);
  value(appendEvent(lock, RUN_ID, { type: 'start_round' }, AT[2]));
  const implementing = value(readRunForDecision(lock, RUN_ID));
  const budgeted = appended(
    appendBudgetEvent(lock, implementing, claudeReserved(INVOCATION), AT[2]),
  );
  assert.equal(budgeted.run.eventCount, 5);
  assert.deepEqual(budgeted.run.position, implementing.position);
  assert.deepEqual(budgeted.run.binding, approved.value.run.binding);
  assert.deepEqual(
    logLines(root).map((line) => line.type),
    ['run_created', 'plan_ready', 'plan_approved', 'start_round', 'budget_reserved'],
  );
});

test('budget append failures are classified from a fresh locked read', (t) => {
  // The bytes of a clean append, for comparison.
  const clean = v2Run(t);
  const cleanLock = lockFor(openStore(clean));
  const cleanRun = appended(
    appendBudgetEvent(cleanLock, value(readRunForDecision(cleanLock, RUN_ID)), RESERVE, AT[1]),
  ).run;
  value(releaseTaskLock(cleanLock));
  const cleanEvents = readFileSync(eventsPath(clean));
  const cleanState = readFileSync(statePath(clean));

  const inconsistentTail = 'run_record_inconsistent/anchor_mismatch';
  const cases: [keyof RunStoreFs, string, number, string, string][] = [
    // Before any byte of the line: the exact original anchor still verifies.
    ['openAppend', 'events.jsonl', 1, 'not_recorded', 'recorded'],
    ['write', 'events.jsonl', 1, 'not_recorded', 'recorded'],
    // The line is written but the state is not: inconsistent, kept, refused.
    ['fsync', 'events.jsonl', 1, inconsistentTail, inconsistentTail],
    ['openNew', 'state.json.tmp', 1, inconsistentTail, inconsistentTail],
    ['write', 'state.json.tmp', 1, inconsistentTail, inconsistentTail],
    ['rename', 'state.json.tmp', 1, inconsistentTail, inconsistentTail],
    // After the state rename: recorded, the final sync unconfirmed.
    ['fsync', RUN_ID, 1, 'recorded_sync_unconfirmed', 'anchor_moved'],
  ];
  for (const [method, file, nth, expected, retry] of cases) {
    const label = `${method} ${file} ${nth}`;
    const root = v2Run(t);
    const lock = lockFor(openStore(root, failOn(method, file, nth)));
    const basis = value(readRunForDecision(lock, RUN_ID));
    const before = snapshot(root);
    const result = appendBudgetEvent(lock, basis, RESERVE, AT[1]);
    if (expected === 'recorded_sync_unconfirmed') {
      const done = appended(result);
      assert.equal(done.kind, 'recorded_sync_unconfirmed', label);
      assert.deepEqual(done.run.anchor, cleanRun.anchor, label);
      assert.deepEqual(readFileSync(eventsPath(root)), cleanEvents, label);
      assert.deepEqual(readFileSync(statePath(root)), cleanState, label);
    } else {
      assert.equal(code(result), expected, label);
    }
    if (expected === 'not_recorded') {
      assert.deepEqual(snapshot(root), before, label);
    }
    value(releaseTaskLock(lock));

    // An explicit retry with the real adapter and the same basis.
    const snap = snapshot(root);
    const fresh = lockFor(openStore(root));
    const retried = appendBudgetEvent(fresh, basis, RESERVE, AT[1]);
    if (retry === 'recorded') {
      const done = appended(retried);
      assert.equal(done.kind, 'recorded', label);
      assert.deepEqual(done.run.anchor, cleanRun.anchor, label);
      assert.deepEqual(readFileSync(eventsPath(root)), cleanEvents, label);
      assert.deepEqual(readFileSync(statePath(root)), cleanState, label);
    } else {
      assert.equal(code(retried), retry, label);
      assert.deepEqual(snapshot(root), snap, label);
    }
    value(releaseTaskLock(fresh));
  }
});

test('a torn budget line is inconsistent, kept, and refuses every retry', (t) => {
  const root = v2Run(t);
  let eventsFd = -1;
  const torn = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'write' && args[0] === eventsFd) {
      const [fd, bytes, offset] = args as [number, Uint8Array, number, number];
      nodeRunStoreFs.write(fd, bytes, offset, 12);
      throw new Error('injected failure');
    }
    const result = call();
    if (name === 'openAppend' && isOpened(result)) {
      eventsFd = result.fd;
    }
    return result;
  });
  const lock = lockFor(openStore(root, torn));
  const basis = value(readRunForDecision(lock, RUN_ID));
  assert.equal(
    code(appendBudgetEvent(lock, basis, RESERVE, AT[1])),
    'run_record_inconsistent/torn_line',
  );
  value(releaseTaskLock(lock));
  const before = snapshot(root);
  const fresh = lockFor(openStore(root));
  assert.equal(code(readRunForDecision(fresh, RUN_ID)), 'run_record_inconsistent/torn_line');
  assert.equal(
    code(appendBudgetEvent(fresh, basis, RESERVE, AT[1])),
    'run_record_inconsistent/torn_line',
  );
  assert.equal(
    code(appendEvent(fresh, RUN_ID, { type: 'start_round' }, AT[1])),
    'run_record_inconsistent/torn_line',
  );
  assert.deepEqual(snapshot(root), before);
  const text = readFileSync(eventsPath(root), 'utf8');
  assert.ok(text.startsWith(`${L0_V2}\n`) && text.length > L0_V2.length + 1);
});

test('a log that changed before the budget write is not recorded, and a retry records', (t) => {
  const root = v2Run(t);
  let appendFd = -1;
  const grows = wrap(nodeRunStoreFs, (name, args, call) => {
    if (name === 'close' && args[0] === appendFd) {
      appendFd = -1;
    }
    const result = call();
    if (name === 'openAppend' && isOpened(result)) {
      appendFd = result.fd;
    }
    if (name === 'fstat' && args[0] === appendFd) {
      return { ...(result as object), size: (result as { size: number }).size + 1 };
    }
    return result;
  });
  const lock = lockFor(openStore(root, grows));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const before = snapshot(root);
  assert.equal(code(appendBudgetEvent(lock, basis, RESERVE, AT[1])), 'not_recorded');
  assert.deepEqual(snapshot(root), before);
  value(releaseTaskLock(lock));
  const fresh = lockFor(openStore(root));
  const done = appended(appendBudgetEvent(fresh, basis, RESERVE, AT[1]));
  assert.equal(done.run.eventCount, 2);
});

test('losing the lock or the root around a budget write is reported and writes nothing', (t) => {
  // The lock is replaced after the decision read, before the write.
  {
    const root = v2Run(t);
    const lockPath = join(root, 'runs', TASK, '.lock');
    let armed = false;
    let seen = 0;
    const fs = wrap(nodeRunStoreFs, (name, args, call) => {
      if (armed && name === 'lstat' && args[0] === lockPath && ++seen === 3) {
        unlinkSync(lockPath);
        writeFileSync(lockPath, 'replacement', { mode: 0o600 });
      }
      return call();
    });
    const lock = lockFor(openStore(root, fs));
    const basis = value(readRunForDecision(lock, RUN_ID));
    const before = snapshot(root);
    armed = true;
    assert.equal(code(appendBudgetEvent(lock, basis, RESERVE, AT[1])), 'lock_lost');
    assert.equal(seen, 3);
    assert.deepEqual(snapshot(root), before);
    assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
    assert.equal(code(releaseTaskLock(lock)), 'lock_lost');
  }
  // The root changes after the decision read, before the write.
  {
    const root = v2Run(t);
    let armed = false;
    let seen = 0;
    const fs = wrap(nodeRunStoreFs, (name, args, call) => {
      if (armed && name === 'lstat' && args[0] === root && ++seen === 2) {
        chmodSync(root, 0o750);
      }
      return call();
    });
    const lock = lockFor(openStore(root, fs));
    const basis = value(readRunForDecision(lock, RUN_ID));
    const before = snapshot(root);
    armed = true;
    assert.equal(code(appendBudgetEvent(lock, basis, RESERVE, AT[1])), 'store_invalid');
    assert.equal(seen, 2);
    chmodSync(root, 0o700);
    assert.deepEqual(snapshot(root), before);
    value(releaseTaskLock(lock));
    // Nothing was written, so the same basis still records.
    const fresh = lockFor(openStore(root));
    assert.equal(appended(appendBudgetEvent(fresh, basis, RESERVE, AT[1])).run.eventCount, 2);
  }
  // The lock is lost while a failure is being classified.
  {
    const root = v2Run(t);
    const lockPath = join(root, 'runs', TASK, '.lock');
    let armed = false;
    const fs = wrap(nodeRunStoreFs, (name, _args, call) => {
      if (armed && name === 'openAppend') {
        armed = false;
        unlinkSync(lockPath);
        writeFileSync(lockPath, 'replacement', { mode: 0o600 });
        throw new Error('injected failure');
      }
      return call();
    });
    const lock = lockFor(openStore(root, fs));
    const basis = value(readRunForDecision(lock, RUN_ID));
    const before = snapshot(root);
    armed = true;
    assert.equal(code(appendBudgetEvent(lock, basis, RESERVE, AT[1])), 'outcome_unknown');
    assert.deepEqual(snapshot(root), before);
    assert.equal(readFileSync(lockPath, 'utf8'), 'replacement');
  }
});

test('mixed versions are refused on read, and one task may hold both versions', (t) => {
  // A real version 2 budget line.
  const reference = v2Run(t);
  const refLock = lockFor(openStore(reference));
  appended(appendBudgetEvent(refLock, value(readRunForDecision(refLock, RUN_ID)), RESERVE, AT[1]));
  value(releaseTaskLock(refLock));
  const budgetLine = readFileSync(eventsPath(reference), 'utf8').split('\n')[1] ?? '';
  assert.ok(budgetLine.includes('"event_schema_version":2'));

  const tampered: [(t: TestContext) => string, string][] = [
    // A version 1 log followed by a version 2 line.
    [genesisRun, `${L0}\n${budgetLine}\n`],
    // A version 2 log followed by a version 1 line.
    [
      v2Run,
      `${L0_V2}\n${budgetLine.replace('"event_schema_version":2', '"event_schema_version":1')}\n`,
    ],
  ];
  for (const [make, log] of tampered) {
    const root = make(t);
    const lock = lockFor(openStore(root));
    const basis = value(readRunForDecision(lock, RUN_ID));
    writeFileSync(eventsPath(root), log);
    const before = snapshot(root);
    const expected = 'run_record_inconsistent/bad_envelope';
    assert.equal(code(readRunForDecision(lock, RUN_ID)), expected);
    assert.equal(code(appendBudgetEvent(lock, basis, claudeReserved('inv-2'), AT[2])), expected);
    assert.equal(code(appendEvent(lock, RUN_ID, { type: 'start_round' }, AT[2])), expected);
    assert.deepEqual(snapshot(root), before);
    value(releaseTaskLock(lock));
  }

  // One task holding a version 1 and a version 2 run.
  const root = tempRoot(t);
  const store = openStore(root);
  const lock = lockFor(store);
  value(createRun(lock, GENESIS, AT[0]));
  const second = value(createRun(lock, { ...GENESIS, runId: OTHER_RUN_ID }, AT[0], V2));
  appended(appendBudgetEvent(lock, second, RESERVE, AT[1]));
  const runs = listTaskRuns(lock);
  assert.ok(runs.ok, JSON.stringify(runs));
  const listed = runs.value.map((run) => [
    run.genesis.runId,
    eventSchemaVersionFor(run),
    run.eventCount,
  ]);
  assert.deepEqual(listed, [
    [RUN_ID, 1, 1],
    [OTHER_RUN_ID, 2, 2],
  ]);
  for (const run of runs.value) {
    assert.deepEqual(Object.keys(run).sort(), VERIFIED_RUN_KEYS);
  }
  const inspected = inspectTaskRuns(store, TASK);
  assert.ok(inspected.ok, JSON.stringify(inspected));
  const rows = inspected.value.map((entry) => [entry.runId, entry.eventCount, entry.state]);
  assert.deepEqual(rows, [
    [RUN_ID, 1, 'planning'],
    [OTHER_RUN_ID, 2, 'planning'],
  ]);
  for (const entry of inspected.value) {
    assert.deepEqual(Object.keys(entry).sort(), INSPECTION_KEYS);
  }
  assert.deepEqual(
    Object.keys(value(readRunDiagnostic(store, TASK, OTHER_RUN_ID))),
    Object.keys(value(readRunDiagnostic(store, TASK, RUN_ID))),
  );
  value(releaseTaskLock(lock));
});

test('existing store codes keep their order; budget refusals carry fixed codes only', (t) => {
  assert.deepEqual(
    [...STORE_CODES],
    [
      'store_invalid',
      'invalid_id',
      'task_locked',
      'lock_lost',
      'task_mismatch',
      'run_exists',
      'run_missing',
      'encode_refused',
      'run_record_inconsistent',
      'write_failed',
      'plan_publication_required',
      'options_invalid',
      'budget_append_required',
      'round_publication_required',
    ],
  );
  assert.deepEqual(
    [...STORE_REASONS],
    [
      'missing_log',
      'unsafe_entry',
      'unreadable',
      'changed_during_read',
      'task_id_mismatch',
      'stale_temp_file',
      'plan_file_changed',
      'plan_invalid',
      'plan_not_canonical',
      'round_file_changed',
    ],
  );
  const budgetCodes = ['anchor_moved', 'version_mismatch', 'not_recorded', 'outcome_unknown'];
  assert.deepEqual([...BUDGET_APPEND_CODES], budgetCodes);
  assert.ok(Object.isFrozen(BUDGET_APPEND_CODES));

  const root = genesisRun(t);
  const lock = lockFor(openStore(root));
  const basis = value(readRunForDecision(lock, RUN_ID));
  const results: (BudgetAppendResult | StoreResult<unknown>)[] = [
    appendBudgetEvent(lock, basis, RESERVE, AT[1]),
    appendBudgetEvent(lock, basis, null as never, AT[1]),
    createRun(lock, GENESIS, AT[0], { eventSchemaVersion: 4 } as never),
    appendEvent(lock, RUN_ID, RESERVE, AT[1]),
  ];
  for (const result of results) {
    assert.equal(result.ok, false);
    const json = JSON.stringify(result);
    assert.ok(!json.includes(root), json);
    assert.ok(!json.includes('inv-1'), json);
    assert.ok(
      !result.ok &&
        ((STORE_CODES as readonly string[]).includes(result.code) ||
          (BUDGET_APPEND_CODES as readonly string[]).includes(result.code)),
    );
  }
});

test('a version 3 run takes budget events with the version 2 rules', (t) => {
  const root = tempRoot(t);
  const lock = lockFor(openStore(root));
  value(createRun(lock, GENESIS, AT[0], { eventSchemaVersion: 3 }));
  const basis = value(readRunForDecision(lock, RUN_ID));
  assert.equal(eventSchemaVersionFor(basis), 3);
  const first = appended(appendBudgetEvent(lock, basis, RESERVE, AT[1]));
  const second = appended(appendBudgetEvent(lock, first.run, SETTLE, AT[2]));
  assert.equal(second.run.eventCount, 3);
  const kinds = budgetEvidenceFor(value(readRunForDecision(lock, RUN_ID)))?.records.map(
    (record) => record.type,
  );
  assert.deepEqual(kinds, ['budget_reserved', 'budget_settled']);
  // A settlement with no reservation is still the ledger's refusal.
  assert.equal(
    code(appendBudgetEvent(lock, second.run, claudeSettled('inv-9'), AT[2])),
    'encode_refused/budget_inconsistent',
  );
  value(releaseTaskLock(lock));
});
