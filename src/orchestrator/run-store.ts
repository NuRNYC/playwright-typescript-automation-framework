/**
 * File-backed run records (ADR-0014 sections 3 and 11, Phase 1 slice 9).
 *
 * Layout below a caller-supplied root (the production root is still ADR
 * open question 13):
 *
 *   <root>/runs/<task_id>/.lock                    the task lock
 *   <root>/runs/<task_id>/<run_id>/events.jsonl    the event log
 *   <root>/runs/<task_id>/<run_id>/state.json      the state and anchor
 *   <root>/runs/<task_id>/<run_id>/state.json.tmp  only during a write
 *
 * Every file operation goes through an injected `RunStoreFs`. Ids are
 * checked before any file-system call. The root must be a real directory
 * whose `realpath` is itself, owned by the caller's uid with no group or
 * other permission bits; so must every directory below it. Files are
 * regular, owner-only, single-link and never followed through a symlink.
 * New directories are created `0700` and new files `0600`, set exactly with
 * `fchmod` whatever the umask.
 *
 * Lock: one exclusive lock file per task, held for one command. Creating a
 * run, appending, and any read used for a decision need a live lock handle
 * issued by `acquireTaskLock` for that task; its on-disk identity is
 * rechecked before every use and before release, and only the matching file
 * is removed. A lock left by a crashed holder is not recovered: the task
 * stays locked until a human removes it. The lock file's descriptor is
 * held open for the life of the lock, so its inode cannot be freed and
 * reused: a file put in its place always has a different identity, and a
 * removed original shows no links. At every checkpoint (before every use,
 * after every decision read, before the first append write and before
 * release) both the held descriptor (`fstat`) and the path (`lstat`) must
 * show the issued identity, a regular file, one link, the store's uid and
 * no group or other bits. A mismatch ends the handle for good, closes the
 * descriptor, and leaves the file found in place. The descriptor is closed
 * exactly once: on an acquisition failure, on detected loss, or after a
 * completed release; a crashed holder's descriptor is closed by the
 * system, and its lock file stays. Between two checks a process running as
 * the operator could still move the file away and back; the lock only
 * coordinates orchestrator commands. The lock file's directory entry
 * is not fsynced: losing it in a power failure frees a lock that no running
 * process can still hold. `readRunDiagnostic` reads without the lock, for
 * status only, and may observe a write in progress.
 *
 * Writes: a run is created with an exclusive `mkdir`, so an existing run is
 * never overwritten. The genesis line is written to a new log; an append
 * first re-reads and verifies the record under the lock, then opens the log
 * for append and requires the same identity and the verified size. The log
 * is written fully (short writes are continued, zero progress fails) and
 * fsynced; then `state.json.tmp` is created exclusively, written, fsynced,
 * renamed over `state.json` in the same directory, and the run directory is
 * fsynced. Each new directory entry is followed by an fsync of its parent.
 * Nothing is ever truncated, cleaned up or repaired: after a failed write
 * the caller must read again to see the old record, the new record or an
 * inconsistent one, and a torn line, a log ahead of its anchor or a stale
 * temporary file stays as it is.
 *
 * Path-based checks (an `lstat`, then an open with `O_NOFOLLOW`, then an
 * identity comparison) assume, as `note-file.ts` does, that no concurrent
 * process replaces a directory on the path between the check and the use:
 * Node offers no `openat`-style lookup relative to a held directory.
 *
 * Platform assumptions, not demonstrated: a local APFS volume on macOS,
 * atomic same-directory `rename`, `O_EXCL`, `O_APPEND` and `O_NOFOLLOW` as
 * documented, and fsync of files and directories reaching stable storage.
 * The tests show the order of operations, not durability across power
 * loss. The root must not be in a synced or network folder. The lock and
 * the hash chain only guard against other orchestrator commands and
 * accidents; a process running as the same user can remove or rewrite
 * anything here.
 *
 * Refusals carry fixed codes and reasons only: never paths or content.
 */
import {
  constants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';

import {
  isOwnerOnly,
  nodeReadOnlyFs,
  readBounded,
  type FileInfo,
  type OpenResult,
  type ReadCode,
  type ReadOnlyFs,
} from './note-file.ts';
import {
  RUN_RECORD_LIMITS,
  encodeGenesis,
  encodeNext,
  verifyRunRecord,
  type EncodeRefusal,
  type RecordEvent,
  type RunGenesis,
  type RunRecordReason,
  type VerifiedRun,
} from './run-record.ts';
import type { RunState } from './lifecycle.ts';
import { MAX_TASK_ID_LENGTH } from './task-note.ts';

/** File operations the store performs, on top of the read-only boundary. */
export interface RunStoreFs extends ReadOnlyFs {
  /** Creates one directory (never recursive); `exists` if anything is there. */
  readonly mkdir: (path: string, mode: number) => 'created' | 'exists';
  /** Opens a new file with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`. */
  readonly openNew: (
    path: string,
    mode: number,
  ) =>
    { readonly ok: true; readonly fd: number } | { readonly ok: false; readonly reason: 'exists' };
  /** Opens an existing file with `O_WRONLY|O_APPEND|O_NOFOLLOW|O_NONBLOCK`. */
  readonly openAppend: (path: string) => OpenResult;
  /** Opens a directory with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, for fsync. */
  readonly openDirectory: (path: string) => number;
  readonly fchmod: (fd: number, mode: number) => void;
  /** Writes from `bytes` at `offset`; returns the byte count written. */
  readonly write: (fd: number, bytes: Uint8Array, offset: number, length: number) => number;
  readonly fsync: (fd: number) => void;
  readonly rename: (from: string, to: string) => void;
  readonly unlink: (path: string) => void;
}

export const DIRECTORY_MODE = 0o700;
export const FILE_MODE = 0o600;

/** Why a store operation is refused. */
export const STORE_CODES = Object.freeze([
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
] as const);
export type StoreCode = (typeof STORE_CODES)[number];

/** Store-level reasons for `run_record_inconsistent`, beside the verifier's. */
export const STORE_REASONS = Object.freeze([
  'missing_log',
  'unsafe_entry',
  'unreadable',
  'changed_during_read',
  'task_id_mismatch',
  'stale_temp_file',
] as const);
export type StoreReason = (typeof STORE_REASONS)[number] | RunRecordReason;

export type StoreRefusal =
  | {
      readonly ok: false;
      readonly code: Exclude<StoreCode, 'run_record_inconsistent' | 'encode_refused'>;
    }
  | { readonly ok: false; readonly code: 'run_record_inconsistent'; readonly reason: StoreReason }
  | { readonly ok: false; readonly code: 'encode_refused'; readonly reason: EncodeRefusal };

export type StoreResult<T> = { readonly ok: true; readonly value: T } | StoreRefusal;

/** An opened store. Opaque; only this module creates one. */
export interface RunStore {
  readonly kind: 'run-store';
}

/** A held task lock. Opaque; only `acquireTaskLock` creates one. */
export interface TaskLock {
  readonly kind: 'task-lock';
  readonly taskId: string;
}

/** What a diagnostic read reports. Never usable as decision evidence. */
export interface RunStatus {
  readonly taskId: string;
  readonly runId: string;
  readonly state: RunState;
  readonly round: number;
  readonly eventCount: number;
  readonly planDigest: string | undefined;
  readonly approved: boolean;
}

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
/** The task-note `task_id` rule (task-note.ts). */
const TASK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LOCK_NAME = '.lock';
const EVENTS_NAME = 'events.jsonl';
const STATE_NAME = 'state.json';
const TEMP_NAME = 'state.json.tmp';

interface StoreState {
  readonly fs: RunStoreFs;
  readonly root: string;
  readonly uid: number;
  readonly rootIdentity: string;
}

interface LockState {
  readonly store: StoreState;
  readonly taskId: string;
  readonly path: string;
  readonly identity: string;
  /** The held lock descriptor; `undefined` once closed. */
  fd: number | undefined;
  live: boolean;
}

const STORES = new WeakMap<RunStore, StoreState>();
const LOCKS = new WeakMap<TaskLock, LockState>();

// ---------------------------------------------------------------------------
// Store and lock
// ---------------------------------------------------------------------------

/**
 * Opens the store at `root`: an absolute, clean path whose `realpath` is
 * itself, naming a directory owned by `uid` with no group or other bits.
 * Nothing is created.
 */
export function openRunStore(fs: RunStoreFs, root: string, uid: number): StoreResult<RunStore> {
  if (!isCleanAbsolute(root) || !Number.isSafeInteger(uid) || uid < 0) {
    return refuse('store_invalid');
  }
  try {
    if (fs.realpath(root) !== root) {
      return refuse('store_invalid');
    }
    const info = fs.lstat(root);
    if (!isSafeDirectory(info, uid)) {
      return refuse('store_invalid');
    }
    const handle: RunStore = Object.freeze({ kind: 'run-store' });
    STORES.set(handle, { fs, root, uid, rootIdentity: info.identity });
    return { ok: true, value: handle };
  } catch {
    return refuse('store_invalid');
  }
}

/**
 * Takes the task's lock: creates `runs/` and `runs/<task_id>/` if needed,
 * then the lock file exclusively. An existing lock file, from a live holder
 * or a crashed one, is `task_locked`.
 */
export function acquireTaskLock(store: RunStore, taskId: string): StoreResult<TaskLock> {
  if (!isTaskId(taskId)) {
    return refuse('invalid_id');
  }
  const st = STORES.get(store);
  if (st === undefined) {
    return refuse('store_invalid');
  }
  const { fs, uid } = st;
  try {
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const runsDir = join(st.root, 'runs');
    const taskDir = join(runsDir, taskId);
    if (
      !ensureDirectory(fs, st.root, runsDir, uid) ||
      !ensureDirectory(fs, runsDir, taskDir, uid)
    ) {
      return refuse('store_invalid');
    }
    const path = join(taskDir, LOCK_NAME);
    const opened = fs.openNew(path, FILE_MODE);
    if (!opened.ok) {
      return refuse('task_locked');
    }
    // From here this call owns the descriptor: it is either handed to the
    // lock, or closed exactly once below.
    const { fd } = opened;
    let identity: string | undefined;
    try {
      fs.fchmod(fd, FILE_MODE);
      const info = fs.fstat(fd);
      identity =
        info.kind === 'file' && info.nlink === 1 && isOwnerOnly(info, uid)
          ? info.identity
          : undefined;
    } catch {
      identity = undefined;
    }
    if (identity === undefined) {
      closeQuietly(fs, fd);
      // The lock file stays: the task remains locked (fail closed).
      return refuse('write_failed');
    }
    const handle: TaskLock = Object.freeze({ kind: 'task-lock', taskId });
    LOCKS.set(handle, { store: st, taskId, path, identity, fd, live: true });
    return { ok: true, value: handle };
  } catch {
    return refuse('write_failed');
  }
}

/** Releases a lock, removing the lock file only if it is still this lock's. */
export function releaseTaskLock(lock: TaskLock): StoreResult<undefined> {
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  try {
    // A refusal here keeps the handle live and its descriptor open, so the
    // release can be retried.
    if (!rootStillSafe(ls.store)) {
      return refuse('store_invalid');
    }
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    ls.store.fs.unlink(ls.path);
  } catch {
    return refuse('write_failed');
  }
  endLock(ls);
  return { ok: true, value: undefined };
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/**
 * Creates a new run under the lock: the run directory exclusively (an
 * existing one is `run_exists`), then the genesis log, then `state.json`
 * through a temporary file. Returns the encoder's verified run; after a
 * `write_failed`, read again to see what is on disk.
 */
export function createRun(
  lock: TaskLock,
  genesis: RunGenesis,
  at: string,
): StoreResult<VerifiedRun> {
  // One read of each supplied field; everything below uses this snapshot.
  const supplied = snapshotGenesis(genesis);
  if (supplied === undefined || !isTaskId(supplied.taskId) || !isRunId(supplied.runId)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (supplied.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const encoded = encodeGenesis(supplied as unknown as RunGenesis, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  // The directory is chosen from the encoded genesis, which must be the
  // snapshot's task and run.
  const { taskId, runId } = encoded.run.genesis;
  if (taskId !== ls.taskId || runId !== supplied.runId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const taskDir = join(st.root, 'runs', taskId);
  const runDir = join(taskDir, runId);
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    if (fs.mkdir(runDir, DIRECTORY_MODE) === 'exists') {
      return refuse('run_exists');
    }
    settleNewDirectory(fs, runDir, uid);
    syncDirectory(fs, taskDir);
    writeNewFile(fs, join(runDir, EVENTS_NAME), encoded.line);
    syncDirectory(fs, runDir);
    replaceState(fs, runDir, encoded.state);
  } catch {
    return refuse('write_failed');
  }
  return { ok: true, value: encoded.run };
}

/**
 * Appends one event under the lock: re-reads and verifies the record, checks
 * the opened log is the verified file at the verified size, writes and syncs
 * the line, then replaces `state.json`. After a `write_failed`, read again.
 */
export function appendEvent(
  lock: TaskLock,
  runId: string,
  event: RecordEvent,
  at: string,
): StoreResult<VerifiedRun> {
  if (!isRunId(runId)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
  const { fs, uid } = st;
  let verified: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, runId);
    if (!read.ok) {
      return read;
    }
    verified = read.value;
  } catch {
    return inconsistent('unreadable');
  }
  const encoded = encodeNext(verified.run, event, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const runDir = join(st.root, 'runs', ls.taskId, runId);
  try {
    // The lock must still be this command's after the read, before any write.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const opened = fs.openAppend(join(runDir, EVENTS_NAME));
    if (!opened.ok) {
      return refuse('write_failed');
    }
    let unchanged = false;
    try {
      const info = fs.fstat(opened.fd);
      unchanged =
        info.kind === 'file' &&
        info.identity === verified.eventsIdentity &&
        info.size === verified.run.logBytes &&
        info.nlink === 1 &&
        isOwnerOnly(info, uid);
      if (unchanged) {
        writeAll(fs, opened.fd, encoded.line);
        fs.fsync(opened.fd);
      }
    } finally {
      fs.close(opened.fd);
    }
    if (!unchanged) {
      return inconsistent('changed_during_read');
    }
    replaceState(fs, runDir, encoded.state);
  } catch {
    return refuse('write_failed');
  }
  return { ok: true, value: encoded.run };
}

/** Reads and verifies a run under its task's lock, for decisions. */
export function readRunForDecision(lock: TaskLock, runId: string): StoreResult<VerifiedRun> {
  if (!isRunId(runId)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(ls.store)) {
      return refuse('store_invalid');
    }
    const read = readVerified(ls.store, ls.taskId, runId);
    if (!read.ok) {
      return read;
    }
    // Evidence is returned only if the lock is still this command's.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    return { ok: true, value: read.value.run };
  } catch {
    return inconsistent('unreadable');
  }
}

/**
 * Reads a run **without** the lock, for status only. It may observe a write
 * in progress (a torn line, a log ahead of its anchor, a temporary file),
 * and returns a summary, not decision evidence.
 */
export function readRunDiagnostic(
  store: RunStore,
  taskId: string,
  runId: string,
): StoreResult<RunStatus> {
  if (!isTaskId(taskId) || !isRunId(runId)) {
    return refuse('invalid_id');
  }
  const st = STORES.get(store);
  if (st === undefined) {
    return refuse('store_invalid');
  }
  try {
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, taskId, runId);
    if (!read.ok) {
      return read;
    }
    const { run } = read.value;
    return {
      ok: true,
      value: Object.freeze({
        taskId,
        runId,
        state: run.position.state,
        round: run.position.round,
        eventCount: run.eventCount,
        planDigest: run.planDigest,
        approved: run.binding !== undefined,
      }),
    };
  } catch {
    return inconsistent('unreadable');
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface Verified {
  readonly run: VerifiedRun;
  readonly eventsIdentity: string;
}

/**
 * Reads both files of a run with bounded, owner-only, no-follow reads, then
 * verifies them against the expected run id and task id.
 */
function readVerified(st: StoreState, taskId: string, runId: string): StoreResult<Verified> {
  const { fs, uid } = st;
  const runsDir = join(st.root, 'runs');
  const taskDir = join(runsDir, taskId);
  const runDir = join(taskDir, runId);
  const dirs = [runsDir, taskDir, runDir];
  const identities: string[] = [];
  for (const dir of dirs) {
    const info = fs.lstat(dir);
    if (info === undefined) {
      return refuse('run_missing');
    }
    if (!isSafeDirectory(info, uid)) {
      return inconsistent('unsafe_entry');
    }
    identities.push(info.identity);
  }
  const events = readFile(fs, join(runDir, EVENTS_NAME), RUN_RECORD_LIMITS.maxLogBytes, uid);
  if (events === 'missing') {
    return inconsistent('missing_log');
  }
  if (typeof events === 'string') {
    return inconsistent(events);
  }
  const state = readFile(fs, join(runDir, STATE_NAME), RUN_RECORD_LIMITS.maxStateBytes, uid);
  if (typeof state === 'string' && state !== 'missing') {
    return inconsistent(state);
  }
  // The directories must be the ones the files were read from.
  if (dirs.some((dir, i) => fs.lstat(dir)?.identity !== identities[i])) {
    return inconsistent('changed_during_read');
  }
  const verdict = verifyRunRecord(
    runId,
    events.bytes,
    state === 'missing' ? undefined : state.bytes,
  );
  if (!verdict.ok) {
    return inconsistent(verdict.reason);
  }
  if (fs.lstat(join(runDir, TEMP_NAME)) !== undefined) {
    return inconsistent('stale_temp_file');
  }
  if (verdict.run.genesis.taskId !== taskId) {
    return inconsistent('task_id_mismatch');
  }
  return { ok: true, value: { run: verdict.run, eventsIdentity: events.identity } };
}

type FileRead =
  | { readonly bytes: Uint8Array; readonly identity: string }
  | 'missing'
  | 'unsafe_entry'
  | 'too_large'
  | 'unreadable'
  | 'changed_during_read';

function readFile(fs: RunStoreFs, path: string, maxBytes: number, uid: number): FileRead {
  const info = fs.lstat(path);
  if (info === undefined) {
    return 'missing';
  }
  if (info.kind !== 'file' || info.nlink !== 1 || !isOwnerOnly(info, uid)) {
    return 'unsafe_entry';
  }
  if (info.size > maxBytes) {
    return 'too_large';
  }
  const read = readBounded(fs, path, { expected: info, maxBytes, ownerOnly: { uid } });
  if (!read.ok) {
    return READ_REASONS[read.code];
  }
  return { bytes: read.bytes, identity: info.identity };
}

const READ_REASONS: Readonly<Record<ReadCode, Exclude<FileRead, object | 'missing'>>> = {
  'changed-during-open': 'changed_during_read',
  'changed-during-read': 'changed_during_read',
  'not-regular-file': 'unsafe_entry',
  'multiple-links': 'unsafe_entry',
  permissions: 'unsafe_entry',
  'too-large': 'too_large',
  unreadable: 'unreadable',
};

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Writes all of `bytes`, continuing short writes; zero progress throws. */
function writeAll(fs: RunStoreFs, fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    const n = fs.write(fd, bytes, offset, remaining);
    if (!Number.isSafeInteger(n) || n <= 0 || n > remaining) {
      throw new Error('write made no progress');
    }
    offset += n;
  }
}

/** Creates a new file exclusively (`0600`), writes it fully and fsyncs it. */
function writeNewFile(fs: RunStoreFs, path: string, bytes: Uint8Array): void {
  const opened = fs.openNew(path, FILE_MODE);
  if (!opened.ok) {
    throw new Error('file exists');
  }
  try {
    fs.fchmod(opened.fd, FILE_MODE);
    writeAll(fs, opened.fd, bytes);
    fs.fsync(opened.fd);
  } finally {
    fs.close(opened.fd);
  }
}

/**
 * Writes `state.json.tmp` exclusively and fsyncs it, renames it over
 * `state.json` in the same directory, then fsyncs the directory.
 */
function replaceState(fs: RunStoreFs, runDir: string, bytes: Uint8Array): void {
  const temp = join(runDir, TEMP_NAME);
  writeNewFile(fs, temp, bytes);
  fs.rename(temp, join(runDir, STATE_NAME));
  syncDirectory(fs, runDir);
}

function syncDirectory(fs: RunStoreFs, path: string): void {
  const fd = fs.openDirectory(path);
  try {
    fs.fsync(fd);
  } finally {
    fs.close(fd);
  }
}

/** Sets a directory this call created to exactly `0700` and checks it. */
function settleNewDirectory(fs: RunStoreFs, path: string, uid: number): void {
  const fd = fs.openDirectory(path);
  try {
    fs.fchmod(fd, DIRECTORY_MODE);
    const info = fs.fstat(fd);
    if (info.kind !== 'directory' || info.uid !== uid) {
      throw new Error('unexpected directory');
    }
  } finally {
    fs.close(fd);
  }
}

/**
 * Creates `path` (`0700`) if absent, syncing `parent`, and checks that it is
 * a safe directory.
 */
function ensureDirectory(fs: RunStoreFs, parent: string, path: string, uid: number): boolean {
  if (fs.mkdir(path, DIRECTORY_MODE) === 'created') {
    settleNewDirectory(fs, path, uid);
    syncDirectory(fs, parent);
  }
  return isSafeDirectory(fs.lstat(path), uid);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/**
 * Whether the lock is still the issued one: both the held descriptor
 * (`fstat`) and the path (`lstat`) show the issued identity, a regular
 * file, one link, the store's uid and no group or other bits. While the
 * descriptor is held its inode cannot be reused, so a replacement shows a
 * different identity and a removed original shows no links. A mismatch, or
 * a failed check, ends the handle for good and closes the descriptor; the
 * file found is left in place.
 */
function confirmLock(ls: LockState): boolean {
  if (!ls.live || ls.fd === undefined) {
    return false;
  }
  let held: boolean;
  try {
    const onDisk = ls.store.fs.lstat(ls.path);
    const open = ls.store.fs.fstat(ls.fd);
    held = onDisk !== undefined && isIssuedLock(onDisk, ls) && isIssuedLock(open, ls);
  } catch {
    held = false;
  }
  if (!held) {
    endLock(ls);
  }
  return held;
}

function isIssuedLock(info: FileInfo, ls: LockState): boolean {
  return (
    info.kind === 'file' &&
    info.identity === ls.identity &&
    info.nlink === 1 &&
    isOwnerOnly(info, ls.store.uid)
  );
}

/** Ends a lock for good and closes its descriptor exactly once. */
function endLock(ls: LockState): void {
  ls.live = false;
  const { fd } = ls;
  if (fd !== undefined) {
    ls.fd = undefined;
    closeQuietly(ls.store.fs, fd);
  }
}

/** Closes a descriptor once; a failed close leaves nothing to retry. */
function closeQuietly(fs: RunStoreFs, fd: number): void {
  try {
    fs.close(fd);
  } catch {
    // The descriptor is released or unusable either way.
  }
}

function rootStillSafe(st: StoreState): boolean {
  const info = st.fs.lstat(st.root);
  return isSafeDirectory(info, st.uid) && info.identity === st.rootIdentity;
}

/** A real directory owned by `uid` with no group or other permission bits. */
function isSafeDirectory(info: FileInfo | undefined, uid: number): info is FileInfo {
  return info !== undefined && info.kind === 'directory' && isOwnerOnly(info, uid);
}

function isCleanAbsolute(path: string): boolean {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) {
    return false;
  }
  if (path === '/') {
    return true;
  }
  return path
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TASK_ID_LENGTH && TASK_ID.test(value);
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A frozen plain copy of a supplied genesis, reading each own enumerable
 * field once. Extra keys are kept, so the encoder's exact-field check still
 * applies to the same values.
 */
function snapshotGenesis(genesis: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecordLike(genesis)) {
    return undefined;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(genesis)) {
    Object.defineProperty(copy, key, { value: genesis[key], enumerable: true });
  }
  return Object.freeze(copy);
}

function join(...parts: string[]): string {
  const [first = '', ...rest] = parts;
  return [first === '/' ? '' : first, ...rest].join('/');
}

function refuse(
  code: Exclude<StoreCode, 'run_record_inconsistent' | 'encode_refused'>,
): StoreRefusal {
  return { ok: false, code };
}

function inconsistent(reason: StoreReason): StoreRefusal {
  return { ok: false, code: 'run_record_inconsistent', reason };
}

// ---------------------------------------------------------------------------
// Real Node adapter
// ---------------------------------------------------------------------------

const O_NOFOLLOW: number | undefined = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW;
const O_NONBLOCK: number | undefined = (constants as { O_NONBLOCK?: number }).O_NONBLOCK;
const O_DIRECTORY: number | undefined = (constants as { O_DIRECTORY?: number }).O_DIRECTORY;

function flags(...values: (number | undefined)[]): number {
  if (values.some((value) => value === undefined)) {
    throw new Error('open flag unavailable');
  }
  return values.reduce<number>((all, value) => all | (value ?? 0), 0);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/** The real adapter: `nodeReadOnlyFs` plus synchronous `node:fs` writes. */
export const nodeRunStoreFs: RunStoreFs = {
  ...nodeReadOnlyFs,
  mkdir: (path, mode) => {
    try {
      mkdirSync(path, { mode });
      return 'created';
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        return 'exists';
      }
      throw error;
    }
  },
  openNew: (path, mode) => {
    try {
      const fd = openSync(
        path,
        flags(constants.O_WRONLY, constants.O_CREAT, constants.O_EXCL, O_NOFOLLOW),
        mode,
      );
      return { ok: true, fd };
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        return { ok: false, reason: 'exists' };
      }
      throw error;
    }
  },
  openAppend: (path) => {
    try {
      return {
        ok: true,
        fd: openSync(path, flags(constants.O_WRONLY, constants.O_APPEND, O_NOFOLLOW, O_NONBLOCK)),
      };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return { ok: false, reason: 'missing' };
      }
      if (code === 'ELOOP' || code === 'EMLINK' || code === 'EFTYPE') {
        return { ok: false, reason: 'symlink' };
      }
      return { ok: false, reason: 'other' };
    }
  },
  openDirectory: (path) => openSync(path, flags(constants.O_RDONLY, O_DIRECTORY, O_NOFOLLOW)),
  fchmod: (fd, mode) => {
    fchmodSync(fd, mode);
  },
  write: (fd, bytes, offset, length) => writeSync(fd, bytes, offset, length, null),
  fsync: (fd) => {
    fsyncSync(fd);
  },
  rename: (from, to) => {
    renameSync(from, to);
  },
  unlink: (path) => {
    unlinkSync(path);
  },
};
