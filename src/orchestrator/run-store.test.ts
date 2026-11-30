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

import { RUN_RECORD_REASONS, recordedRunFor, type RunGenesis } from './run-record.ts';
import {
  STORE_CODES,
  STORE_REASONS,
  acquireTaskLock,
  appendEvent,
  createRun,
  nodeRunStoreFs,
  openRunStore,
  readRunDiagnostic,
  readRunForDecision,
  releaseTaskLock,
  type RunStore,
  type RunStoreFs,
  type StoreResult,
  type TaskLock,
} from './run-store.ts';

// ---------------------------------------------------------------------------
// Fixtures (ADR-0014 slice 8; hashes computed independently)
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'approval-task';
const RUN_ID = '20261130T122332Z-3fa9c1d2';
const OTHER_RUN_ID = '20261201T080000Z-0badc0de';
const PLAN_DIGEST = '2'.repeat(64);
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
const EVENTS_SHA256 = '6aac68df1a512d2d8f6a37ce30b260a7286a077ab5ca17cec5111dc46ef361c0';
const STATE_SHA256 = 'f54850c41e60d5a1fef2069dec3682d88d99a5d6bb6a6d29c3af278886c1598d';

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
const mode = (path: string): number => lstatSync(path).mode & 0o777;

/** Creates the three-event fixture run through the store. */
function createFixture(lock: TaskLock): void {
  value(createRun(lock, GENESIS, AT[0]));
  value(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1]));
  value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
}

/** SHA-256 of every file in the run directory, by name. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ['events.jsonl', 'state.json', 'state.json.tmp']) {
    const path = join(runDir(root), name);
    if (existsSync(path)) {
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
  const fs = wrap(nodeRunStoreFs, (name, args, call) => {
    const result = call();
    const file = fileName(args[0]);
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

function code(result: StoreResult<unknown>): string {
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
  }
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
  value(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1]));
  const last = value(appendEvent(lock, RUN_ID, { type: 'plan_approved', binding: BINDING }, AT[2]));
  assert.equal(sha(readFileSync(eventsPath(root))), EVENTS_SHA256);
  assert.equal(sha(readFileSync(statePath(root))), STATE_SHA256);
  assert.equal(existsSync(tempPath(root)), false);
  for (const dir of [join(root, 'runs'), join(root, 'runs', TASK), runDir(root)]) {
    assert.equal(mode(dir), 0o700, dir);
  }
  for (const file of [eventsPath(root), statePath(root), join(root, 'runs', TASK, '.lock')]) {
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
  log.length = 0;
  value(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1]));
  assert.deepEqual(log, [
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
    const dir = tempRoot(t);
    const plainLock = lockFor(openStore(dir));
    value(createRun(plainLock, GENESIS, AT[0]));
    value(releaseTaskLock(plainLock));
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
      code(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1])),
      'write_failed',
    );
    value(releaseTaskLock(lock));
    const fresh = lockFor(openStore(dir));
    const read = readRunForDecision(fresh, RUN_ID);
    if (partial === 0) {
      assert.equal(value(read).eventCount, 1);
    } else {
      assert.equal(code(read), 'run_record_inconsistent/torn_line');
      const before = readFileSync(eventsPath(dir));
      assert.equal(
        code(appendEvent(fresh, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1])),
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
  value(createRun(lock, GENESIS, AT[0]));
  value(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[1]));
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
    code(appendEvent(lock, RUN_ID, { type: 'plan_ready', planDigest: PLAN_DIGEST }, AT[2])),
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
