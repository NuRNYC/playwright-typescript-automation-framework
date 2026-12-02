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
 * Plan publication (`publishPlan`) is the only way to record `plan_ready`;
 * `appendEvent` refuses that event before any file-system call. Under the
 * lock, and only for a run whose fresh verified read still has the
 * caller's basis anchor, it validates the supplied plan with `validatePlan`,
 * takes one private copy of the canonical bytes and hashes that copy. It
 * creates `plan.canonical.json` exclusively (`0600`) in the verified run
 * directory, or, while the run is still in `planning`, reuses an identical
 * safe file left by an earlier attempt. It reads the file back with the
 * bounded, owner-only, no-follow read, fsyncs that verified file and the
 * run directory, rechecks the lock and the original anchor, and appends the
 * precomputed `plan_ready` event with the ordinary log and state write. A
 * conflicting, incomplete or unsafe file is refused and left in place. A
 * failure after the decision read is classified from one fresh locked read;
 * it is reported as recorded (with the final sync unconfirmed) only when the
 * whole expected next anchor is on disk and the plan file still verifies,
 * and as `outcome_unknown` if the lock is lost while classifying. Nothing is
 * retried or repaired automatically.
 *
 * Plan approval (ADR-0014 section 3, approval command; offline integration).
 * Under the lock, `listTaskRuns` enumerates every run of the task: at most
 * `TASK_RUN_LIMITS.maxEntries` directory entries, every entry the lock file
 * or a run directory, and at most `TASK_RUN_LIMITS.maxReadBytes` of log and
 * state read in total; each run is verified as `readRunForDecision` would,
 * and the entry list and task directory must be unchanged afterwards. Any
 * overflow, unsafe or inconsistent entry, or changed inventory refuses the
 * whole enumeration; no partial list is returned. `readPlanFileDigest`
 * hashes the run's `plan.canonical.json` with the bounded, owner-only,
 * no-follow, identity-checked read, independently of the recorded digest.
 * `recordPlanApproval` appends a caller-frozen `plan_approved` event only
 * while a fresh verified read still has the caller's basis anchor: it
 * encodes the event and its exact next anchor once, rechecks the lock and
 * uses the ordinary log and state write. A failure after the decision read
 * is classified from one fresh locked read: the original anchor is
 * `not_recorded`; the expected next anchor with the same binding is recorded
 * with the final sync unconfirmed; an inconsistent record is refused and
 * kept; any other valid anchor is `anchor_moved`; a lost lock or an
 * unreadable record is `outcome_unknown`. Nothing is retried.
 *
 * Offline inspection (ADR-0014 sections 3 and 12; `status` and `show-plan`).
 * `inspectRunById`, `inspectTaskRuns` and `inspectPlanById` take **no** lock,
 * never create, open for writing, sync, rename or remove anything, and use
 * only the read-only operations of the adapter plus `readDirectory`. They
 * are diagnostic snapshots, never decision evidence. A run id is located
 * with one bounded listing of `runs/` (at most `TASK_RUN_LIMITS.maxEntries`
 * names, each a task id naming a safe directory) and one `lstat` of
 * `runs/<task_id>/<run_id>` per task; no task directory is listed for it.
 * An unsafe candidate, an unexpected name, more than one match or a listing
 * that differs when read again is refused. A task's runs are enumerated
 * under the same entry and read bounds as `listTaskRuns`, verified with the
 * same reader, and refused whole on any overflow, unsafe, inconsistent or
 * changed entry. `inspectPlanById` requires a recorded plan digest, reads the
 * plan file with the bounded, owner-only, no-follow read, requires its exact
 * SHA-256 to equal the recorded digest and its bytes to be the canonical
 * bytes of a valid plan, then reads the run again and requires the same
 * anchor before returning the plan. Any observed change is refused, never
 * retried. What a snapshot cannot show: a change made and undone between
 * two observations, a consistent rewrite of both record files, or anything
 * that happens after it returns.
 *
 * Event schema version 2 (ADR-0014 section 8; offline store opt-in).
 * `createRun` takes optional per-call options: omitted, empty or
 * `eventSchemaVersion: 1` create a version 1 run with unchanged bytes;
 * `eventSchemaVersion: 2` creates a version 2 run. Anything else is
 * `options_invalid`, before any file-system call. The version is fixed at
 * genesis; reads, enumerations and inspections keep their shapes for both
 * versions. Budget events are recorded only by `appendBudgetEvent`;
 * `appendEvent` refuses them (`budget_append_required`) before any
 * file-system call, and `recordPlanApproval` accepts only `plan_approved`.
 * `appendBudgetEvent` appends one budget event only while a fresh verified
 * read still has the caller's basis anchor and the run is version 2 or 3
 * (version 3 includes every version 2 rule). It encodes the event and its
 * exact next anchor once, rechecks the lock and
 * root, and uses the ordinary log and state write. A failure after the
 * decision read is classified from one fresh locked read of the same run
 * directory and log file: the exact expected next anchor is recorded with the
 * final sync unconfirmed; the exact original anchor is `not_recorded`; a
 * torn, partial, unreadable or otherwise unverifiable record, or any other
 * anchor, is inconsistent and kept; a lost lock or changed root while
 * classifying is `outcome_unknown`. Nothing is retried or repaired. Which
 * lifecycle states may take a budget event, and any command that creates a
 * version 2 run, are later slices.
 *
 * Round evidence (event schema version 3; ADR-0014 section 3, high-risk
 * round gate). `createRun` also accepts `eventSchemaVersion: 3`.
 * `publishRoundEvidence` is the only way to record `round_ready`;
 * `appendEvent` refuses it (`round_publication_required`). Under the lock,
 * for a version 3 run awaiting approval of round n whose fresh verified
 * read still has the caller's basis anchor, it builds the canonical round
 * instructions from the plan file (round 0; its bytes must hash to the
 * bound plan digest) or from the supplied repair text and the recorded,
 * approved previous round (n >= 1), computes the changes digest from the
 * supplied inventory and diff, and encodes the evidence record. It creates
 * `round-<n>.canonical.json` and `round-<n>.evidence.json` exclusively
 * (`0600`) in the verified run directory, or reuses identical safe files an
 * earlier attempt left, reads each back, fsyncs both and the directory,
 * rechecks the lock and anchor, and appends `round_ready` with the ordinary
 * write. A failed append is classified from one fresh locked read; nothing
 * is retried or repaired. `readRoundForDecision` (locked) and
 * `inspectRoundById` (lock-free, diagnostic) return a round only after its
 * files verify against the anchored evidence (`round-artifacts.ts`) and a
 * second verified read shows the same anchor. `recordRoundApproval` appends
 * a version 3 `round_approved`, whose digests the encoder binds to the
 * round's evidence, only while the caller's basis anchor holds.
 *
 * Refusals carry fixed codes and reasons only: never paths or content.
 */
import { createHash } from 'node:crypto';
import {
  constants,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  opendirSync,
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
import { isBudgetEventType } from './budget-record.ts';
import {
  BUDGET_EVENT_SCHEMA_VERSION,
  EVENT_SCHEMA_VERSION,
  ROUND_EVENT_SCHEMA_VERSION,
  RUN_RECORD_LIMITS,
  encodeGenesis,
  encodeNext,
  eventSchemaVersionFor,
  roundEvidenceFor,
  verifyRunRecord,
  type EncodeRefusal,
  type EncodeResult,
  type EventSchemaVersion,
  type RecordEvent,
  type RunAnchor,
  type RunGenesis,
  type RunRecordReason,
  type VerifiedRun,
} from './run-record.ts';
import { MAX_REPAIR_ROUNDS, type RunState } from './lifecycle.ts';
import { MAX_PLAN_BYTES, validatePlan, type Plan } from './plan.ts';
import { acceptPlanBytes } from './plan-json.ts';
import {
  roundFileNames,
  verifyRoundArtifacts,
  type RoundArtifactReason,
  type VerifiedRoundArtifacts,
} from './round-artifacts.ts';
import {
  ROUND_EVIDENCE_LIMITS,
  computeChangesDigest,
  encodeRoundEvidence,
  encodeRoundInstructions,
  type InstructionSource,
  type RoundEvidenceReason,
} from './round-evidence.ts';
import { MAX_TASK_ID_LENGTH, type Risk } from './task-note.ts';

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
  /**
   * Lists the names in a directory, in no particular order, stopping after
   * `max + 1` names so that an overflow is seen without reading the rest.
   */
  readonly readDirectory: (path: string, max: number) => readonly string[];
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
  /** `appendEvent` was given `plan_ready`; only `publishPlan` records it. */
  'plan_publication_required',
  /** `createRun` options that are not omitted, empty, or a version 1 or 2. */
  'options_invalid',
  /** `appendEvent` was given a budget event; only `appendBudgetEvent` records it. */
  'budget_append_required',
  /** `appendEvent` was given `round_ready`; only `publishRoundEvidence` records it. */
  'round_publication_required',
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
  /** A recorded `plan_ready` whose plan file no longer holds its bytes. */
  'plan_file_changed',
  /** Plan file bytes with the recorded digest that are not a valid plan. */
  'plan_invalid',
  /** Plan file bytes with the recorded digest that are not canonical. */
  'plan_not_canonical',
  /** A recorded `round_ready` whose round files no longer hold its bytes. */
  'round_file_changed',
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

/** Why a plan publication is refused or not known to have happened. */
export const PLAN_PUBLISH_CODES = Object.freeze([
  /** `validatePlan` refused the plan, or its canonical bytes are unusable. */
  'plan_refused',
  /** The run's verified anchor is not the caller's basis anchor. */
  'anchor_moved',
  /** No matching plan is recorded and the run is not in `planning`. */
  'not_planning',
  /** Another plan is recorded, or other bytes are at the plan path. */
  'plan_conflict',
  /** The file at the plan path is unsafe or incomplete; it is kept. */
  'plan_file_unsafe',
  /** A failure left the original anchor and no plan file. */
  'failed_before_publication',
  /** A failure left the original anchor and an identical plan file. */
  'plan_unrecorded',
  /** The lock was lost while classifying a failure. */
  'outcome_unknown',
] as const);
export type PlanPublishCode = (typeof PLAN_PUBLISH_CODES)[number];

/** Why the file at the plan path cannot be used. */
export const PLAN_FILE_REASONS = Object.freeze([
  'not_regular',
  'multiple_links',
  'permissions',
  'too_large',
  'changed_during_read',
  'unreadable',
  /** A strict prefix of the expected bytes, as a torn create leaves. */
  'incomplete',
] as const);
export type PlanFileReason = (typeof PLAN_FILE_REASONS)[number];

/** A recorded plan. `planDigest` is the SHA-256 of the file's bytes. */
export type PlanPublication =
  | {
      readonly kind: 'recorded';
      readonly run: VerifiedRun;
      readonly planDigest: string;
      /** Whether an identical file from an earlier attempt was reused. */
      readonly reusedFile: boolean;
    }
  | { readonly kind: 'already_recorded'; readonly run: VerifiedRun; readonly planDigest: string }
  | {
      /** Recorded, but a sync after the state rename failed. */
      readonly kind: 'recorded_sync_unconfirmed';
      readonly run: VerifiedRun;
      readonly planDigest: string;
    };

export type PlanPublishRefusal =
  | StoreRefusal
  | { readonly ok: false; readonly code: Exclude<PlanPublishCode, 'plan_file_unsafe'> }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason };

export type PlanPublishResult =
  { readonly ok: true; readonly value: PlanPublication } | PlanPublishRefusal;

/** Bounds on one enumeration of a task's runs (`listTaskRuns`). */
export const TASK_RUN_LIMITS = Object.freeze({
  /** Directory entries below `runs/<task_id>/`, the lock file included. */
  maxEntries: 64,
  /** Log and state bytes read across every run of the enumeration. */
  maxReadBytes: 256 * 1024 * 1024,
});

/** Why an enumeration of a task's runs is refused, beside store refusals. */
export const TASK_RUN_CODES = Object.freeze([
  /** More than `TASK_RUN_LIMITS.maxEntries` directory entries. */
  'too_many_entries',
  /** The runs' logs and states exceed `TASK_RUN_LIMITS.maxReadBytes`. */
  'read_budget_exceeded',
  /** An entry that is neither the lock file nor a run directory name. */
  'unexpected_entry',
  /** The entries or the task directory changed during the enumeration. */
  'inventory_changed',
] as const);
export type TaskRunCode = (typeof TASK_RUN_CODES)[number];

export type TaskRunsResult =
  | { readonly ok: true; readonly value: readonly VerifiedRun[] }
  | StoreRefusal
  | { readonly ok: false; readonly code: TaskRunCode };

/** Why a run's plan file cannot be hashed for a decision. */
export type PlanFileReadRefusal =
  | StoreRefusal
  | { readonly ok: false; readonly code: 'plan_file_missing' }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason };

export type PlanFileReadResult =
  { readonly ok: true; readonly value: { readonly digest: string } } | PlanFileReadRefusal;

/** Why an approval append is refused or not known to have happened. */
export const APPROVAL_RECORD_CODES = Object.freeze([
  /** The run's verified anchor is not the caller's basis anchor. */
  'anchor_moved',
  /** A failure left the original anchor: the event was not recorded. */
  'not_recorded',
  /** The lock was lost, or the record unreadable, while classifying. */
  'outcome_unknown',
] as const);
export type ApprovalRecordCode = (typeof APPROVAL_RECORD_CODES)[number];

/** A recorded `plan_approved` event. */
export interface ApprovalRecord {
  /** `recorded_sync_unconfirmed`: recorded, but a later sync failed. */
  readonly kind: 'recorded' | 'recorded_sync_unconfirmed';
  readonly run: VerifiedRun;
}

export type ApprovalRecordResult =
  | { readonly ok: true; readonly value: ApprovalRecord }
  | StoreRefusal
  | { readonly ok: false; readonly code: ApprovalRecordCode };

/** Per-call `createRun` options. Omitted: a version 1 run. */
export interface CreateRunOptions {
  /** 1 (the default) or 2, which admits budget events for the run's life. */
  readonly eventSchemaVersion?: EventSchemaVersion;
}

/** The only event `appendBudgetEvent` accepts. */
export type BudgetAppendEvent = Extract<RecordEvent, { readonly type: 'budget' }>;

/** Why a budget append is refused or not known to have happened. */
export const BUDGET_APPEND_CODES = Object.freeze([
  /** The run's verified anchor is not the caller's basis anchor. */
  'anchor_moved',
  /** The run's event schema version does not admit budget events. */
  'version_mismatch',
  /** A failure left the exact original anchor: the event was not recorded. */
  'not_recorded',
  /** The lock was lost, or the root changed, while classifying a failure. */
  'outcome_unknown',
] as const);
export type BudgetAppendCode = (typeof BUDGET_APPEND_CODES)[number];

/** A recorded budget event. */
export interface BudgetAppendRecord {
  /** `recorded_sync_unconfirmed`: recorded, but a later sync failed. */
  readonly kind: 'recorded' | 'recorded_sync_unconfirmed';
  readonly run: VerifiedRun;
}

export type BudgetAppendResult =
  | { readonly ok: true; readonly value: BudgetAppendRecord }
  | StoreRefusal
  | { readonly ok: false; readonly code: BudgetAppendCode };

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
const PLAN_NAME = 'plan.canonical.json';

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
 * `write_failed`, read again to see what is on disk. `options` are read once
 * and checked before anything else: omitted, `{}` or `eventSchemaVersion: 1`
 * keep the version 1 encoding call unchanged; `eventSchemaVersion: 2` creates
 * a version 2 run; anything else is `options_invalid`.
 */
export function createRun(
  lock: TaskLock,
  genesis: RunGenesis,
  at: string,
  options?: CreateRunOptions,
): StoreResult<VerifiedRun> {
  const version = snapshotCreateOptions(options);
  if (version === undefined) {
    return refuse('options_invalid');
  }
  // One read of each supplied field; everything below uses this snapshot.
  const supplied = snapshotFields(genesis);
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
  // Version 1 keeps the exact call it had before the opt-in existed.
  const encoded =
    version === EVENT_SCHEMA_VERSION
      ? encodeGenesis(supplied as unknown as RunGenesis, at)
      : encodeGenesis(supplied as unknown as RunGenesis, at, undefined, {
          eventSchemaVersion: version,
        });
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
 * `plan_ready` is refused (`plan_publication_required`) before any file-system
 * call: only `publishPlan` records it. A budget event (`budget`, or a budget
 * wire type) is refused (`budget_append_required`) the same way: only
 * `appendBudgetEvent` records it.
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
  // One read of each supplied field: the type checked here is the type
  // encoded below.
  let supplied: Readonly<Record<string, unknown>> | undefined;
  try {
    supplied = snapshotFields(event);
  } catch {
    supplied = undefined;
  }
  if (supplied === undefined) {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  if (supplied.type === 'plan_ready') {
    return refuse('plan_publication_required');
  }
  if (supplied.type === 'budget' || isBudgetEventType(supplied.type)) {
    return refuse('budget_append_required');
  }
  if (supplied.type === 'round_ready') {
    return refuse('round_publication_required');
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
  const encoded = encodeNext(verified.run, supplied as unknown as RecordEvent, at);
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
    const written = writeEvent(fs, uid, runDir, verified, encoded.line, encoded.state);
    if (written === 'not_opened') {
      return refuse('write_failed');
    }
    if (written === 'log_changed') {
      return inconsistent('changed_during_read');
    }
  } catch {
    return refuse('write_failed');
  }
  return { ok: true, value: encoded.run };
}

/**
 * Publishes a plan for a run in `planning` and records `plan_ready` (see the
 * module comment). `basis` is the caller's verified read of the run, taken
 * under this lock; the run's fresh verified read must still have its anchor.
 * `plan` is validated with `validatePlan`; the store never takes bytes or a
 * digest from the caller. A retry is always a new, explicit call.
 */
export function publishPlan(
  lock: TaskLock,
  basis: VerifiedRun,
  plan: unknown,
  at: string,
): PlanPublishResult {
  // Everything up to the lock lookup touches no file.
  const expected = snapshotBasis(basis);
  if (expected === undefined) {
    return refuse('invalid_id');
  }
  const checked = validatePlan(plan);
  if (!checked.ok) {
    return publishRefusal('plan_refused');
  }
  // One private copy of the canonical bytes: the digest, the file, the
  // checks and the event all come from it.
  const bytes = checked.document.bytes();
  if (bytes.length === 0 || bytes.length > MAX_PLAN_BYTES) {
    return publishRefusal('plan_refused');
  }
  const digest = sha256(bytes);
  if (digest !== checked.document.sha256) {
    return publishRefusal('plan_refused');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (expected.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, expected.runId);
  const planPath = join(runDir, PLAN_NAME);
  const want: PlanBytes = { bytes, digest };

  // The decision read. Nothing is written before it.
  let fresh: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, expected.runId);
    if (!read.ok) {
      return read;
    }
    fresh = read.value;
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
  } catch {
    return inconsistent('unreadable');
  }
  if (!matchesBasis(fresh.run, expected)) {
    return publishRefusal('anchor_moved');
  }
  const recorded = fresh.run.planDigest;
  if (recorded === digest) {
    // Already published: verify the file, append nothing.
    let file: PlanFileCheck;
    try {
      file = inspectPlanFile(fs, planPath, uid, want);
      if (!confirmLock(ls)) {
        return refuse('lock_lost');
      }
    } catch {
      return inconsistent('plan_file_changed');
    }
    return file.kind === 'identical'
      ? published('already_recorded', fresh.run, digest)
      : inconsistent('plan_file_changed');
  }
  if (recorded !== undefined) {
    return publishRefusal('plan_conflict');
  }
  if (fresh.run.position.state !== 'planning') {
    return publishRefusal('not_planning');
  }
  // The exact event, state and next anchor, before anything is written.
  const encoded = encodeNext(fresh.run, { type: 'plan_ready', planDigest: digest }, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const original = fresh.run.anchor;
  const next = encoded.run.anchor;

  let reusedFile: boolean;
  try {
    let created = false;
    if (fs.lstat(planPath) === undefined) {
      if (!confirmLock(ls)) {
        return refuse('lock_lost');
      }
      if (!rootStillSafe(st)) {
        return refuse('store_invalid');
      }
      // The file goes only into the directory the record was verified in.
      if (!sameDirectory(fs, runDir, fresh.runDirIdentity, uid)) {
        return inconsistent('changed_during_read');
      }
      created = createPlanFile(fs, planPath, bytes, uid);
    }
    const file = inspectPlanFile(fs, planPath, uid, want);
    if (!sameDirectory(fs, runDir, fresh.runDirIdentity, uid)) {
      return inconsistent('changed_during_read');
    }
    if (file.kind !== 'identical') {
      // A file this call just wrote must read back identical.
      return created && (file.kind === 'missing' || file.kind === 'conflict')
        ? planFileUnsafe('changed_during_read')
        : planFileRefusal(file);
    }
    reusedFile = !created;
    // New or reused, the verified file and its directory entry are synced
    // before the event that names it.
    syncPlanFile(fs, planPath, file.identity, uid);
    syncDirectory(fs, runDir);

    // The lock and the original anchor are rechecked before the append.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const again = readVerified(st, ls.taskId, expected.runId);
    if (!again.ok) {
      return again;
    }
    if (again.value.runDirIdentity !== fresh.runDirIdentity) {
      return inconsistent('changed_during_read');
    }
    if (!sameAnchor(again.value.run.anchor, original)) {
      return publishRefusal('anchor_moved');
    }
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const written = writeEvent(fs, uid, runDir, again.value, encoded.line, encoded.state);
    if (written !== 'written') {
      return classifyPublication(ls, expected.runId, planPath, want, original, next);
    }
  } catch {
    return classifyPublication(ls, expected.runId, planPath, want, original, next);
  }
  return published('recorded', encoded.run, digest, reusedFile);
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
// Plan approval
// ---------------------------------------------------------------------------

/**
 * Enumerates and verifies every run of the lock's task, for decisions (see
 * the module comment). Returns the verified runs in run-id order, or one
 * refusal; never a partial list.
 */
export function listTaskRuns(lock: TaskLock): TaskRunsResult {
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const taskDir = join(st.root, 'runs', ls.taskId);
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const before = fs.lstat(taskDir);
    if (!isSafeDirectory(before, uid)) {
      return inconsistent('unsafe_entry');
    }
    const names = listEntries(fs, taskDir);
    if (names === undefined) {
      return taskRunRefusal('too_many_entries');
    }
    const runIds: string[] = [];
    for (const name of names) {
      if (name === LOCK_NAME) {
        continue;
      }
      if (!isRunId(name)) {
        return taskRunRefusal('unexpected_entry');
      }
      runIds.push(name);
    }
    const budget: ReadBudget = { remaining: TASK_RUN_LIMITS.maxReadBytes };
    const runs: VerifiedRun[] = [];
    for (const runId of runIds) {
      const read = readVerified(st, ls.taskId, runId, budget);
      if (!read.ok) {
        return read.code === 'run_missing' ? taskRunRefusal('inventory_changed') : read;
      }
      runs.push(read.value.run);
    }
    // The list counts only if the lock was held throughout and the task
    // directory and its entries held still.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    const after = listEntries(fs, taskDir);
    if (
      after === undefined ||
      !sameNames(names, after) ||
      !sameDirectory(fs, taskDir, before.identity, uid)
    ) {
      return taskRunRefusal('inventory_changed');
    }
    return { ok: true, value: Object.freeze(runs) };
  } catch (error) {
    return error instanceof ReadBudgetExceeded
      ? taskRunRefusal('read_budget_exceeded')
      : inconsistent('unreadable');
  }
}

/**
 * SHA-256 of the run's `plan.canonical.json` as it is now, under the lock:
 * the bounded, owner-only, no-follow read of a single-link regular file,
 * which must keep its identity, size and modification time, in run
 * directories that keep theirs. The recorded digest is not consulted.
 */
export function readPlanFileDigest(lock: TaskLock, runId: string): PlanFileReadResult {
  if (!isRunId(runId)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readPlanBytes(st, ls.taskId, runId);
    if (!read.ok) {
      return read;
    }
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    return { ok: true, value: Object.freeze({ digest: sha256(read.bytes) }) };
  } catch {
    return { ok: false, code: 'plan_file_unsafe', reason: 'unreadable' };
  }
}

/**
 * The run's `plan.canonical.json` bytes as they are now: the bounded,
 * owner-only, no-follow read of a single-link regular file, which must keep
 * its identity, size and modification time, in run directories that keep
 * theirs. Takes and checks no lock; may throw.
 */
function readPlanBytes(
  st: StoreState,
  taskId: string,
  runId: string,
): { readonly ok: true; readonly bytes: Uint8Array } | PlanFileReadRefusal {
  const read = readRunFile(st, taskId, runId, PLAN_NAME, MAX_PLAN_BYTES);
  if (read.ok || !('kind' in read)) {
    return read;
  }
  return read.kind === 'missing'
    ? { ok: false, code: 'plan_file_missing' }
    : { ok: false, code: 'plan_file_unsafe', reason: read.reason };
}

type RunFileRead =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | StoreRefusal
  | { readonly ok: false; readonly kind: 'missing' }
  | { readonly ok: false; readonly kind: 'unsafe'; readonly reason: PlanFileReason };

/**
 * A file `name` in the run directory as it is now: the bounded, owner-only,
 * no-follow read of a single-link regular file of at most `maxBytes`, which
 * must keep its identity, size and modification time, in run directories
 * that keep theirs. Takes and checks no lock; may throw.
 */
function readRunFile(
  st: StoreState,
  taskId: string,
  runId: string,
  name: string,
  maxBytes: number,
): RunFileRead {
  const { fs, uid } = st;
  const runsDir = join(st.root, 'runs');
  const taskDir = join(runsDir, taskId);
  const runDir = join(taskDir, runId);
  const path = join(runDir, name);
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
  const info = fs.lstat(path);
  if (info === undefined) {
    return { ok: false, kind: 'missing' };
  }
  const unsafe = fileProblem(info, uid, maxBytes);
  if (unsafe !== undefined) {
    return { ok: false, kind: 'unsafe', reason: unsafe };
  }
  const read = readBounded(fs, path, { expected: info, maxBytes, ownerOnly: { uid } });
  if (!read.ok) {
    return { ok: false, kind: 'unsafe', reason: PLAN_READ_REASONS[read.code] };
  }
  const now = fs.lstat(path);
  if (
    now === undefined ||
    fileProblem(now, uid, maxBytes) !== undefined ||
    now.identity !== info.identity ||
    now.size !== info.size ||
    now.mtime !== info.mtime ||
    dirs.some((dir, i) => fs.lstat(dir)?.identity !== identities[i])
  ) {
    return { ok: false, kind: 'unsafe', reason: 'changed_during_read' };
  }
  return { ok: true, bytes: read.bytes };
}

/**
 * Appends a `plan_approved` event under the lock, only while the run's fresh
 * verified read still has `basis`'s anchor (see the module comment). `event`
 * is read once into a frozen copy; it and `at` are encoded once, with the
 * exact next anchor, before anything is written. Never retries.
 */
export function recordPlanApproval(
  lock: TaskLock,
  basis: VerifiedRun,
  event: RecordEvent,
  at: string,
): ApprovalRecordResult {
  // Everything up to the lock lookup touches no file.
  const expected = snapshotBasis(basis);
  if (expected === undefined) {
    return refuse('invalid_id');
  }
  const frozen = snapshotApprovalEvent(event);
  if (frozen === undefined) {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (expected.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, expected.runId);

  // The decision read. Nothing is written before it.
  let fresh: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, expected.runId);
    if (!read.ok) {
      return read;
    }
    fresh = read.value;
  } catch {
    return inconsistent('unreadable');
  }
  if (!matchesBasis(fresh.run, expected)) {
    return { ok: false, code: 'anchor_moved' };
  }
  // The exact event, state and next anchor, before anything is written.
  const encoded = encodeNext(fresh.run, frozen.event as unknown as RecordEvent, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const original = fresh.run.anchor;
  const next = encoded.run.anchor;
  try {
    // The lock must still be this command's after the read, before any write.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const written = writeEvent(fs, uid, runDir, fresh, encoded.line, encoded.state);
    if (written !== 'written') {
      return classifyApproval(ls, expected.runId, frozen.binding, original, next);
    }
  } catch {
    return classifyApproval(ls, expected.runId, frozen.binding, original, next);
  }
  return { ok: true, value: Object.freeze({ kind: 'recorded', run: encoded.run }) };
}

/**
 * After a failed approval append, classifies the outcome from one fresh
 * read under the lock. Never retries, writes or repairs.
 */
function classifyApproval(
  ls: LockState,
  runId: string,
  binding: Readonly<Record<string, unknown>>,
  original: { readonly seq: number; readonly hash: string },
  next: { readonly seq: number; readonly hash: string },
): ApprovalRecordResult {
  const st = ls.store;
  let read: StoreResult<Verified>;
  try {
    if (!confirmLock(ls) || !rootStillSafe(st)) {
      return { ok: false, code: 'outcome_unknown' };
    }
    read = readVerified(st, ls.taskId, runId);
    // The observation counts only if the lock was held throughout.
    if (!confirmLock(ls)) {
      return { ok: false, code: 'outcome_unknown' };
    }
  } catch {
    return { ok: false, code: 'outcome_unknown' };
  }
  if (!read.ok) {
    // An inconsistent record is kept and refused; anything unreadable or
    // missing leaves the outcome unknown.
    return read.code === 'run_record_inconsistent' && read.reason !== 'unreadable'
      ? read
      : { ok: false, code: 'outcome_unknown' };
  }
  const { run } = read.value;
  if (sameAnchor(run.anchor, next)) {
    return sameBinding(run.binding, binding)
      ? { ok: true, value: Object.freeze({ kind: 'recorded_sync_unconfirmed', run }) }
      : inconsistent('binding_inconsistent');
  }
  if (sameAnchor(run.anchor, original)) {
    return { ok: false, code: 'not_recorded' };
  }
  return { ok: false, code: 'anchor_moved' };
}

/**
 * A frozen copy of a `plan_approved` event and of its binding, reading each
 * own enumerable field once. Extra keys are kept, so the encoder's
 * exact-field check still applies to the same values.
 */
function snapshotApprovalEvent(event: unknown):
  | {
      readonly event: Readonly<Record<string, unknown>>;
      readonly binding: Readonly<Record<string, unknown>>;
    }
  | undefined {
  try {
    const outer = snapshotFields(event);
    if (outer?.type !== 'plan_approved') {
      return undefined;
    }
    const binding = snapshotFields(outer.binding);
    if (binding === undefined) {
      return undefined;
    }
    return Object.freeze({ event: Object.freeze({ ...outer, binding }), binding });
  } catch {
    return undefined;
  }
}

function sameBinding(
  recorded: VerifiedRun['binding'],
  expected: Readonly<Record<string, unknown>>,
): boolean {
  return (
    recorded !== undefined &&
    recorded.runId === expected.runId &&
    recorded.taskPath === expected.taskPath &&
    recorded.taskInputDigest === expected.taskInputDigest &&
    recorded.planDigest === expected.planDigest &&
    recorded.baseCommit === expected.baseCommit
  );
}

// ---------------------------------------------------------------------------
// Budget append (event schema version 2)
// ---------------------------------------------------------------------------

/**
 * Appends one budget event under the lock, only while the run's fresh
 * verified read still has `basis`'s anchor and the run is version 2 (see the
 * module comment). `event` is read once into a frozen copy; it and `at` are
 * encoded once, with the exact next anchor, before anything is written.
 * Never retries or repairs.
 */
export function appendBudgetEvent(
  lock: TaskLock,
  basis: VerifiedRun,
  event: BudgetAppendEvent,
  at: string,
): BudgetAppendResult {
  // Everything up to the lock lookup touches no file.
  const expected = snapshotBasis(basis);
  if (expected === undefined) {
    return refuse('invalid_id');
  }
  const frozen = snapshotBudgetEvent(event);
  if (frozen === undefined) {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (expected.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, expected.runId);

  // The decision read. Nothing is written before it.
  let fresh: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, expected.runId);
    if (!read.ok) {
      return read;
    }
    fresh = read.value;
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
  } catch {
    return inconsistent('unreadable');
  }
  if (!matchesBasis(fresh.run, expected)) {
    return { ok: false, code: 'anchor_moved' };
  }
  // Versions 2 and 3 admit budget events; version 1 does not.
  if (eventSchemaVersionFor(fresh.run) === EVENT_SCHEMA_VERSION) {
    return { ok: false, code: 'version_mismatch' };
  }
  // The exact event, state and next anchor, before anything is written.
  let encoded: EncodeResult;
  try {
    encoded = encodeNext(fresh.run, frozen as unknown as RecordEvent, at);
  } catch {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const original = fresh.run.anchor;
  const next = encoded.run.anchor;
  try {
    // The lock must still be this command's after the read, before any write.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const written = writeEvent(fs, uid, runDir, fresh, encoded.line, encoded.state);
    if (written !== 'written') {
      return classifyBudgetAppend(ls, expected.runId, fresh, original, next);
    }
  } catch {
    return classifyBudgetAppend(ls, expected.runId, fresh, original, next);
  }
  return { ok: true, value: Object.freeze({ kind: 'recorded', run: encoded.run }) };
}

/**
 * After a failed budget append, classifies the outcome from one fresh read
 * under the lock, of the same run directory and log file the decision read
 * saw. Recorded only at the exact expected next anchor; `not_recorded` only
 * at the exact original anchor; anything else is inconsistent and kept.
 * Never retries, writes or repairs.
 */
function classifyBudgetAppend(
  ls: LockState,
  runId: string,
  fresh: Verified,
  original: RunAnchor,
  next: RunAnchor,
): BudgetAppendResult {
  const st = ls.store;
  if (!lockAndRootHeld(ls)) {
    return { ok: false, code: 'outcome_unknown' };
  }
  let read: StoreResult<Verified>;
  try {
    read = readVerified(st, ls.taskId, runId);
  } catch {
    read = inconsistent('unreadable');
  }
  // The observation counts only if the lock and root held throughout.
  if (!lockAndRootHeld(ls)) {
    return { ok: false, code: 'outcome_unknown' };
  }
  if (!read.ok) {
    // A torn, partial or unverifiable record is kept and refused.
    return read.code === 'run_record_inconsistent' ? read : inconsistent('unreadable');
  }
  const seen = read.value;
  if (
    seen.runDirIdentity !== fresh.runDirIdentity ||
    seen.eventsIdentity !== fresh.eventsIdentity
  ) {
    return inconsistent('changed_during_read');
  }
  if (sameAnchor(seen.run.anchor, next) && seen.run.eventCount === next.seq + 1) {
    return {
      ok: true,
      value: Object.freeze({ kind: 'recorded_sync_unconfirmed', run: seen.run }),
    };
  }
  if (sameAnchor(seen.run.anchor, original) && seen.run.eventCount === original.seq + 1) {
    return { ok: false, code: 'not_recorded' };
  }
  return inconsistent('changed_during_read');
}

/** Whether the lock is still this command's and the root still the store's. */
function lockAndRootHeld(ls: LockState): boolean {
  try {
    return confirmLock(ls) && rootStillSafe(ls.store);
  } catch {
    return false;
  }
}

/**
 * A frozen copy of a `budget` event, reading each own enumerable field once.
 * Extra keys are kept, so the encoder's exact-field check still applies.
 * The record itself is encoded exactly once, by the encoder.
 */
function snapshotBudgetEvent(event: unknown): Readonly<Record<string, unknown>> | undefined {
  try {
    const copy = snapshotFields(event);
    return copy?.type === 'budget' ? copy : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The event schema version that `createRun` options select, reading the one
 * allowed own data property once; `undefined` for anything else. Omitted
 * options and an empty plain object are version 1. A non-plain object, a
 * getter, a symbol or any other key, or a value other than 1, 2 or 3 is
 * refused.
 */
function snapshotCreateOptions(options: unknown): EventSchemaVersion | undefined {
  if (options === undefined) {
    return EVENT_SCHEMA_VERSION;
  }
  try {
    if (!isRecordLike(options)) {
      return undefined;
    }
    const proto: unknown = Object.getPrototypeOf(options);
    if (proto !== Object.prototype && proto !== null) {
      return undefined;
    }
    const keys = Reflect.ownKeys(options);
    if (keys.length === 0) {
      return EVENT_SCHEMA_VERSION;
    }
    if (keys.length !== 1 || keys[0] !== 'eventSchemaVersion') {
      return undefined;
    }
    const field = Object.getOwnPropertyDescriptor(options, 'eventSchemaVersion');
    if (field === undefined || !('value' in field)) {
      return undefined;
    }
    const chosen: unknown = field.value;
    return chosen === EVENT_SCHEMA_VERSION ||
      chosen === BUDGET_EVENT_SCHEMA_VERSION ||
      chosen === ROUND_EVENT_SCHEMA_VERSION
      ? chosen
      : undefined;
  } catch {
    return undefined;
  }
}

/** Why a run file's metadata rules it out, if it does. */
function fileProblem(info: FileInfo, uid: number, maxBytes: number): PlanFileReason | undefined {
  if (info.kind !== 'file') {
    return 'not_regular';
  }
  if (info.nlink !== 1) {
    return 'multiple_links';
  }
  if (!isOwnerOnly(info, uid)) {
    return 'permissions';
  }
  return info.size > maxBytes ? 'too_large' : undefined;
}

/** The directory's names in sorted order, or `undefined` above the bound. */
function listEntries(fs: RunStoreFs, path: string): readonly string[] | undefined {
  const names = fs.readDirectory(path, TASK_RUN_LIMITS.maxEntries);
  if (!Array.isArray(names) || names.length > TASK_RUN_LIMITS.maxEntries) {
    return undefined;
  }
  if (!names.every((name): name is string => typeof name === 'string')) {
    throw new Error('unexpected directory entry');
  }
  return Object.freeze([...names].sort());
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

function taskRunRefusal(code: TaskRunCode): TaskRunsResult {
  return { ok: false, code };
}

// ---------------------------------------------------------------------------
// Lock-free inspection
// ---------------------------------------------------------------------------

/** Why an inspection is refused, beside store and enumeration refusals. */
export const INSPECTION_CODES = Object.freeze([
  /** The run id names a run directory under more than one task. */
  'ambiguous_run',
  /** `show-plan` for a run with no recorded plan digest. */
  'plan_not_recorded',
] as const);
export type InspectionCode = (typeof INSPECTION_CODES)[number];

export type InspectionRefusal =
  | StoreRefusal
  | { readonly ok: false; readonly code: TaskRunCode | InspectionCode | 'plan_file_missing' }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason };

export type InspectionResult<T> = { readonly ok: true; readonly value: T } | InspectionRefusal;

/** Fixed lifecycle fields and validated identifiers of one verified run. */
export interface RunInspection {
  readonly taskId: string;
  readonly runId: string;
  readonly state: RunState;
  readonly round: number;
  readonly risk: Risk;
  readonly maxRepairRounds: 0 | 1 | 2;
  readonly eventCount: number;
  readonly planDigest: string | undefined;
  readonly approved: boolean;
}

/** A recorded plan whose file bytes were verified against the record. */
export interface PlanInspection {
  readonly run: RunInspection;
  /** The recorded digest, equal to the SHA-256 of the bytes `plan` came from. */
  readonly planDigest: string;
  readonly plan: Plan;
}

/** Where a located run is, with the identities observed while locating it. */
interface Located {
  readonly taskId: string;
  readonly runsIdentity: string;
  readonly taskIdentity: string;
  readonly runIdentity: string;
}

/**
 * Locates `runId` across every task and returns its verified, lock-free
 * snapshot (see the module comment). Diagnostic only.
 */
export function inspectRunById(store: RunStore, runId: string): InspectionResult<RunInspection> {
  if (!isRunId(runId)) {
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
    const located = locateRun(st, runId);
    if (!located.ok) {
      return located;
    }
    const read = readLocated(st, located.value, runId);
    if (!read.ok) {
      return read;
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    return { ok: true, value: inspectionOf(read.value.run) };
  } catch {
    return inconsistent('unreadable');
  }
}

/**
 * Every run of `taskId`, verified, in run-id order, as one lock-free
 * snapshot within `TASK_RUN_LIMITS`; or one refusal, never a partial list.
 * A task with no run directory yet has no runs. Diagnostic only.
 */
export function inspectTaskRuns(
  store: RunStore,
  taskId: string,
): InspectionResult<readonly RunInspection[]> {
  if (!isTaskId(taskId)) {
    return refuse('invalid_id');
  }
  const st = STORES.get(store);
  if (st === undefined) {
    return refuse('store_invalid');
  }
  const { fs, uid } = st;
  const runsDir = join(st.root, 'runs');
  const taskDir = join(runsDir, taskId);
  try {
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const runs = fs.lstat(runsDir);
    if (runs !== undefined && !isSafeDirectory(runs, uid)) {
      return inconsistent('unsafe_entry');
    }
    const task = runs === undefined ? undefined : fs.lstat(taskDir);
    if (runs === undefined || task === undefined) {
      // Nothing recorded for this task, if that still holds.
      const unchanged =
        runs === undefined
          ? fs.lstat(runsDir) === undefined
          : sameDirectory(fs, runsDir, runs.identity, uid) && fs.lstat(taskDir) === undefined;
      return unchanged && rootStillSafe(st)
        ? { ok: true, value: Object.freeze([]) }
        : { ok: false, code: 'inventory_changed' };
    }
    if (!isSafeDirectory(task, uid)) {
      return inconsistent('unsafe_entry');
    }
    const names = listEntries(fs, taskDir);
    if (names === undefined) {
      return { ok: false, code: 'too_many_entries' };
    }
    const runIds: string[] = [];
    for (const name of names) {
      if (name === LOCK_NAME) {
        continue;
      }
      if (!isRunId(name)) {
        return { ok: false, code: 'unexpected_entry' };
      }
      runIds.push(name);
    }
    const budget: ReadBudget = { remaining: TASK_RUN_LIMITS.maxReadBytes };
    const verified: Verified[] = [];
    for (const runId of runIds) {
      const read = readVerified(st, taskId, runId, budget);
      if (!read.ok) {
        return read.code === 'run_missing' ? { ok: false, code: 'inventory_changed' } : read;
      }
      verified.push(read.value);
    }
    // The snapshot counts only if the listing, the task and runs directories
    // and every run directory read held still.
    const after = listEntries(fs, taskDir);
    if (
      after === undefined ||
      !sameNames(names, after) ||
      !sameDirectory(fs, runsDir, runs.identity, uid) ||
      !sameDirectory(fs, taskDir, task.identity, uid) ||
      verified.some(
        (v, i) => !sameDirectory(fs, join(taskDir, runIds[i] ?? ''), v.runDirIdentity, uid),
      )
    ) {
      return { ok: false, code: 'inventory_changed' };
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    return { ok: true, value: Object.freeze(verified.map((v) => inspectionOf(v.run))) };
  } catch (error) {
    return error instanceof ReadBudgetExceeded
      ? { ok: false, code: 'read_budget_exceeded' }
      : inconsistent('unreadable');
  }
}

/**
 * Locates `runId`, requires a recorded plan digest, and returns the plan
 * only after its file's exact bytes hash to that digest, are the canonical
 * bytes of a valid plan, and a second verified read of the run shows the
 * same anchor (see the module comment). Diagnostic only.
 */
export function inspectPlanById(store: RunStore, runId: string): InspectionResult<PlanInspection> {
  if (!isRunId(runId)) {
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
    const located = locateRun(st, runId);
    if (!located.ok) {
      return located;
    }
    const first = readLocated(st, located.value, runId);
    if (!first.ok) {
      return first;
    }
    const digest = first.value.run.planDigest;
    if (digest === undefined) {
      return { ok: false, code: 'plan_not_recorded' };
    }
    const file = readPlanBytes(st, located.value.taskId, runId);
    if (!file.ok) {
      return file;
    }
    if (sha256(file.bytes) !== digest) {
      return inconsistent('plan_file_changed');
    }
    const accepted = acceptPlanBytes(file.bytes);
    if (!accepted.ok) {
      return inconsistent('plan_invalid');
    }
    if (!sameBytes(accepted.document.bytes(), file.bytes) || accepted.document.sha256 !== digest) {
      return inconsistent('plan_not_canonical');
    }
    // The verified anchor must not have moved while the plan was read.
    const second = readLocated(st, located.value, runId);
    if (!second.ok) {
      return second;
    }
    if (
      second.value.eventsIdentity !== first.value.eventsIdentity ||
      !sameAnchor(second.value.run.anchor, first.value.run.anchor) ||
      second.value.run.eventCount !== first.value.run.eventCount ||
      second.value.run.planDigest !== digest
    ) {
      return inconsistent('changed_during_read');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    return {
      ok: true,
      value: Object.freeze({
        run: inspectionOf(second.value.run),
        planDigest: digest,
        plan: accepted.plan,
      }),
    };
  } catch {
    return inconsistent('unreadable');
  }
}

/**
 * Finds the one task whose directory holds `runId`: one bounded listing of
 * `runs/`, then one `lstat` per task. Every name must be a task id naming a
 * safe directory, and a candidate must be a safe directory. The listing and
 * every directory observed must be unchanged afterwards.
 */
function locateRun(st: StoreState, runId: string): InspectionResult<Located> {
  const { fs, uid } = st;
  const runsDir = join(st.root, 'runs');
  const runs = fs.lstat(runsDir);
  if (runs === undefined) {
    return refuse('run_missing');
  }
  if (!isSafeDirectory(runs, uid)) {
    return inconsistent('unsafe_entry');
  }
  const names = listEntries(fs, runsDir);
  if (names === undefined) {
    return { ok: false, code: 'too_many_entries' };
  }
  const tasks: { readonly path: string; readonly identity: string }[] = [];
  const matches: Located[] = [];
  for (const name of names) {
    if (!isTaskId(name)) {
      return { ok: false, code: 'unexpected_entry' };
    }
    const taskDir = join(runsDir, name);
    const task = fs.lstat(taskDir);
    if (task === undefined) {
      return { ok: false, code: 'inventory_changed' };
    }
    if (!isSafeDirectory(task, uid)) {
      return inconsistent('unsafe_entry');
    }
    tasks.push({ path: taskDir, identity: task.identity });
    const candidate = fs.lstat(join(taskDir, runId));
    if (candidate === undefined) {
      continue;
    }
    if (!isSafeDirectory(candidate, uid)) {
      return inconsistent('unsafe_entry');
    }
    matches.push({
      taskId: name,
      runsIdentity: runs.identity,
      taskIdentity: task.identity,
      runIdentity: candidate.identity,
    });
  }
  const after = listEntries(fs, runsDir);
  if (
    after === undefined ||
    !sameNames(names, after) ||
    !sameDirectory(fs, runsDir, runs.identity, uid) ||
    tasks.some((task) => !sameDirectory(fs, task.path, task.identity, uid)) ||
    matches.some(
      (match) => !sameDirectory(fs, join(runsDir, match.taskId, runId), match.runIdentity, uid),
    )
  ) {
    return { ok: false, code: 'inventory_changed' };
  }
  const [only, ...others] = matches;
  if (only === undefined) {
    return refuse('run_missing');
  }
  if (others.length > 0) {
    return { ok: false, code: 'ambiguous_run' };
  }
  return { ok: true, value: only };
}

/** `readVerified` of a located run, which must still be where it was found. */
function readLocated(st: StoreState, located: Located, runId: string): StoreResult<Verified> {
  const read = readVerified(st, located.taskId, runId);
  if (!read.ok) {
    return read;
  }
  const { fs, uid } = st;
  const runsDir = join(st.root, 'runs');
  const taskDir = join(runsDir, located.taskId);
  if (
    read.value.runDirIdentity !== located.runIdentity ||
    !sameDirectory(fs, runsDir, located.runsIdentity, uid) ||
    !sameDirectory(fs, taskDir, located.taskIdentity, uid) ||
    !sameDirectory(fs, join(taskDir, runId), located.runIdentity, uid)
  ) {
    return inconsistent('changed_during_read');
  }
  return read;
}

function inspectionOf(run: VerifiedRun): RunInspection {
  return Object.freeze({
    taskId: run.genesis.taskId,
    runId: run.genesis.runId,
    state: run.position.state,
    round: run.position.round,
    risk: run.position.risk,
    maxRepairRounds: run.position.maxRepairRounds,
    eventCount: run.eventCount,
    planDigest: run.planDigest,
    approved: run.binding !== undefined,
  });
}

// ---------------------------------------------------------------------------
// Round evidence (event schema version 3)
// ---------------------------------------------------------------------------

/** What a round publication takes beside the verified record. */
export interface RoundPublicationInput {
  /** Repair rounds only: the repair instruction text, UTF-8 bytes. */
  readonly repairText?: Uint8Array | undefined;
  /** The worktree inventory entries now, as `validateInventory` takes them. */
  readonly inventory: unknown;
  /** The diff bytes now: opaque, possibly empty. */
  readonly diff: Uint8Array;
}

/** Why a round publication is refused or not known to have happened. */
export const ROUND_PUBLISH_CODES = Object.freeze([
  /** The run is not an event schema version 3 run. */
  'version_mismatch',
  /** The run is not awaiting approval of a round. */
  'not_awaiting_round',
  /** Repair text for round 0, none for a repair round, or malformed input. */
  'input_invalid',
  /** The round evidence encoder refused the inputs. */
  'evidence_refused',
  /** The run's verified anchor is not the caller's basis anchor. */
  'anchor_moved',
  /** Other evidence is recorded for the round, or other bytes are at a round path. */
  'round_conflict',
  /** A file at a round path is unsafe or incomplete; it is kept. */
  'round_file_unsafe',
  /** A failure left the original anchor: `round_ready` was not recorded. */
  'not_recorded',
  /** The lock was lost, or the record unreadable, while classifying. */
  'outcome_unknown',
] as const);
export type RoundPublishCode = (typeof ROUND_PUBLISH_CODES)[number];

/** A recorded round: its evidence is anchored by a `round_ready` event. */
export interface RoundPublication {
  readonly kind: 'recorded' | 'already_recorded' | 'recorded_sync_unconfirmed';
  readonly run: VerifiedRun;
  readonly round: number;
  readonly roundDigest: string;
  readonly changesDigest: string;
}

export type RoundPublishRefusal =
  | StoreRefusal
  | {
      readonly ok: false;
      readonly code: Exclude<RoundPublishCode, 'round_file_unsafe' | 'evidence_refused'>;
    }
  | { readonly ok: false; readonly code: 'round_file_unsafe'; readonly reason: PlanFileReason }
  | { readonly ok: false; readonly code: 'evidence_refused'; readonly reason: RoundEvidenceReason }
  | { readonly ok: false; readonly code: 'plan_file_missing' }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason };

export type RoundPublishResult =
  { readonly ok: true; readonly value: RoundPublication } | RoundPublishRefusal;

/** Why a round's artifacts cannot be used, beside store refusals. */
export const ROUND_READ_CODES = Object.freeze([
  /** No `round_ready` is recorded for the round. */
  'round_not_recorded',
  /** A round file is absent. */
  'round_file_missing',
  /** A round file is unsafe to read. */
  'round_file_unsafe',
  /** The files do not verify against the recorded evidence. */
  'round_artifacts_invalid',
] as const);
export type RoundReadCode = (typeof ROUND_READ_CODES)[number];

export type RoundReadRefusal =
  | StoreRefusal
  | { readonly ok: false; readonly code: 'round_not_recorded' | 'round_file_missing' }
  | { readonly ok: false; readonly code: 'round_file_unsafe'; readonly reason: PlanFileReason }
  | {
      readonly ok: false;
      readonly code: 'round_artifacts_invalid';
      readonly reason: RoundArtifactReason;
    }
  | { readonly ok: false; readonly code: 'plan_file_missing' }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason };

/** A verified run together with its verified round artifacts. */
export interface RoundRead {
  readonly run: VerifiedRun;
  readonly artifacts: VerifiedRoundArtifacts;
}

export type RoundReadResult = { readonly ok: true; readonly value: RoundRead } | RoundReadRefusal;

/** A recorded `round_approved` event (version 3). */
export interface RoundApprovalRecord {
  readonly kind: 'recorded' | 'recorded_sync_unconfirmed';
  readonly run: VerifiedRun;
}

export type RoundApprovalRecordResult =
  | { readonly ok: true; readonly value: RoundApprovalRecord }
  | StoreRefusal
  | { readonly ok: false; readonly code: ApprovalRecordCode };

/** A round whose files verified, with its run's lifecycle fields. */
export interface RoundInspection {
  readonly run: RunInspection;
  readonly artifacts: VerifiedRoundArtifacts;
}

/**
 * Publishes the evidence of the pending high-risk round of a version 3 run
 * and records `round_ready` (see the module comment). `basis` is the
 * caller's verified read under this lock; the fresh read must still have its
 * anchor. Round 0's instructions are built from the plan file, which must
 * hash to the bound plan digest; a repair round's from `repairText` and the
 * recorded digest of the previous, approved round. The changes digest is
 * computed from `inventory` and `diff`. Nothing is taken from the caller as
 * a digest. A retry is a new, explicit call.
 */
export function publishRoundEvidence(
  lock: TaskLock,
  basis: VerifiedRun,
  input: RoundPublicationInput,
  at: string,
): RoundPublishResult {
  const expected = snapshotBasis(basis);
  if (expected === undefined) {
    return refuse('invalid_id');
  }
  const supplied = snapshotRoundInput(input);
  if (supplied === undefined) {
    return roundRefusal('input_invalid');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (expected.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, expected.runId);

  // The decision read. Nothing is written before it.
  let fresh: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, expected.runId);
    if (!read.ok) {
      return read;
    }
    fresh = read.value;
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
  } catch {
    return inconsistent('unreadable');
  }
  const { run } = fresh;
  if (!matchesBasis(run, expected)) {
    return roundRefusal('anchor_moved');
  }
  if (eventSchemaVersionFor(run) !== ROUND_EVENT_SCHEMA_VERSION) {
    return roundRefusal('version_mismatch');
  }
  const binding = run.binding;
  const { state, round } = run.position;
  if (state !== 'awaiting_round_approval' || binding === undefined) {
    return roundRefusal('not_awaiting_round');
  }
  if ((round === 0) !== (supplied.repairText === undefined)) {
    return roundRefusal('input_invalid');
  }
  const recorded = roundEvidenceFor(run);
  const context = Object.freeze({
    runId: expected.runId,
    round,
    planDigest: binding.planDigest,
    taskInputDigest: binding.taskInputDigest,
  });

  // The expected bytes, from the verified record and the plan file only.
  let source: InstructionSource;
  try {
    if (round === 0) {
      const plan = readPlanBytes(st, ls.taskId, expected.runId);
      if (!plan.ok) {
        return plan;
      }
      if (sha256(plan.bytes) !== binding.planDigest) {
        return inconsistent('plan_file_changed');
      }
      source = { kind: 'plan', planBytes: plan.bytes };
    } else {
      const previous = recorded.find((item) => item.round === round - 1);
      if (previous === undefined || !previous.approved || supplied.repairText === undefined) {
        return inconsistent('round_evidence_inconsistent');
      }
      source = {
        kind: 'repair',
        repairBytes: supplied.repairText,
        previousRoundDigest: previous.roundDigest,
      };
    }
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
  } catch {
    return inconsistent('unreadable');
  }
  const instructions = encodeRoundInstructions(context, source);
  if (!instructions.ok) {
    return evidenceRefused(instructions.reason);
  }
  const changes = computeChangesDigest(supplied.inventory, supplied.diff);
  if (!changes.ok) {
    return evidenceRefused(changes.reason);
  }
  const roundDigest = instructions.value.digest;
  const changesDigest = changes.value.digest;
  const evidence = encodeRoundEvidence({ ...context, roundDigest, changesDigest });
  if (!evidence.ok) {
    return evidenceRefused(evidence.reason);
  }
  const names = roundFileNames(round);
  const files: readonly RoundFile[] = [
    {
      path: join(runDir, names.instructions),
      want: { bytes: instructions.value.bytes(), digest: roundDigest },
      maxBytes: ROUND_EVIDENCE_LIMITS.maxInstructionBytes,
    },
    {
      path: join(runDir, names.evidence),
      want: { bytes: evidence.value.bytes(), digest: evidence.value.digest },
      maxBytes: ROUND_EVIDENCE_LIMITS.maxEvidenceBytes,
    },
  ];

  const existing = recorded.find((item) => item.round === round);
  if (existing !== undefined) {
    // Already recorded: the same evidence must be recorded and on disk.
    if (existing.roundDigest !== roundDigest || existing.changesDigest !== changesDigest) {
      return roundRefusal('round_conflict');
    }
    let identical: boolean;
    try {
      identical = files.every(
        (file) =>
          inspectExactFile(fs, file.path, uid, file.want, file.maxBytes).kind === 'identical',
      );
      if (!confirmLock(ls)) {
        return refuse('lock_lost');
      }
    } catch {
      return inconsistent('round_file_changed');
    }
    return identical
      ? roundPublished('already_recorded', run, round, roundDigest, changesDigest)
      : inconsistent('round_file_changed');
  }

  // The exact event, state and next anchor, before anything is written.
  const encoded = encodeNext(run, { type: 'round_ready', round, roundDigest, changesDigest }, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const original = run.anchor;
  const next = encoded.run.anchor;
  const classify = (): RoundPublishResult =>
    classifyRoundPublication(ls, expected.runId, round, files, {
      original,
      next,
      roundDigest,
      changesDigest,
    });
  try {
    for (const file of files) {
      let created = false;
      if (fs.lstat(file.path) === undefined) {
        if (!confirmLock(ls)) {
          return refuse('lock_lost');
        }
        if (!rootStillSafe(st)) {
          return refuse('store_invalid');
        }
        // The file goes only into the directory the record was verified in.
        if (!sameDirectory(fs, runDir, fresh.runDirIdentity, uid)) {
          return inconsistent('changed_during_read');
        }
        created = createPlanFile(fs, file.path, file.want.bytes, uid);
      }
      const check = inspectExactFile(fs, file.path, uid, file.want, file.maxBytes);
      if (!sameDirectory(fs, runDir, fresh.runDirIdentity, uid)) {
        return inconsistent('changed_during_read');
      }
      if (check.kind !== 'identical') {
        return created && (check.kind === 'missing' || check.kind === 'conflict')
          ? roundFileUnsafe('changed_during_read')
          : roundFileRefusal(check);
      }
      // New or reused, the verified file is synced before the event names it.
      syncPlanFile(fs, file.path, check.identity, uid);
    }
    syncDirectory(fs, runDir);

    // The lock and the original anchor are rechecked before the append.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const again = readVerified(st, ls.taskId, expected.runId);
    if (!again.ok) {
      return again;
    }
    if (again.value.runDirIdentity !== fresh.runDirIdentity) {
      return inconsistent('changed_during_read');
    }
    if (!sameAnchor(again.value.run.anchor, original)) {
      return roundRefusal('anchor_moved');
    }
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const written = writeEvent(fs, uid, runDir, again.value, encoded.line, encoded.state);
    if (written !== 'written') {
      return classify();
    }
  } catch {
    return classify();
  }
  return roundPublished('recorded', encoded.run, round, roundDigest, changesDigest);
}

/**
 * Reads and verifies a run and the artifacts of its round `round` under the
 * task's lock, for decisions (`approve-round`). The files must verify
 * against the evidence the record anchors (`verifyRoundArtifacts`).
 */
export function readRoundForDecision(
  lock: TaskLock,
  runId: string,
  round: number,
): RoundReadResult {
  if (!isRunId(runId) || !isRoundNumber(round)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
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
    const checked = readRoundArtifacts(st, ls.taskId, read.value.run, round);
    if (!checked.ok) {
      return checked;
    }
    const again = readVerified(st, ls.taskId, runId);
    if (!again.ok) {
      return again;
    }
    if (
      again.value.eventsIdentity !== read.value.eventsIdentity ||
      !sameAnchor(again.value.run.anchor, read.value.run.anchor)
    ) {
      return inconsistent('changed_during_read');
    }
    // Evidence is returned only if the lock is still this command's.
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    return { ok: true, value: Object.freeze({ run: read.value.run, artifacts: checked.value }) };
  } catch {
    return inconsistent('unreadable');
  }
}

/**
 * Locates `runId` and returns round `round`'s instructions and digests only
 * after its files verify against the evidence the record anchors and a
 * second verified read shows the same anchor. Takes no lock and writes
 * nothing. Diagnostic only, like `inspectPlanById`.
 */
export function inspectRoundById(
  store: RunStore,
  runId: string,
  round: number,
): InspectionResult<RoundInspection> | RoundReadRefusal {
  if (!isRunId(runId) || !isRoundNumber(round)) {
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
    const located = locateRun(st, runId);
    if (!located.ok) {
      return located;
    }
    const first = readLocated(st, located.value, runId);
    if (!first.ok) {
      return first;
    }
    const checked = readRoundArtifacts(st, located.value.taskId, first.value.run, round);
    if (!checked.ok) {
      return checked;
    }
    const second = readLocated(st, located.value, runId);
    if (!second.ok) {
      return second;
    }
    if (
      second.value.eventsIdentity !== first.value.eventsIdentity ||
      !sameAnchor(second.value.run.anchor, first.value.run.anchor) ||
      second.value.run.eventCount !== first.value.run.eventCount
    ) {
      return inconsistent('changed_during_read');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    return {
      ok: true,
      value: Object.freeze({ run: inspectionOf(second.value.run), artifacts: checked.value }),
    };
  } catch {
    return inconsistent('unreadable');
  }
}

/**
 * Appends a version 3 `round_approved` event under the lock, only while the
 * run's fresh verified read still has `basis`'s anchor. The encoder requires
 * the event's digests to equal the round's recorded evidence. Encoded once,
 * with the exact next anchor, before anything is written. Never retries.
 */
export function recordRoundApproval(
  lock: TaskLock,
  basis: VerifiedRun,
  event: Extract<RecordEvent, { readonly type: 'round_approved'; readonly roundDigest: string }>,
  at: string,
): RoundApprovalRecordResult {
  const expected = snapshotBasis(basis);
  if (expected === undefined) {
    return refuse('invalid_id');
  }
  let frozen: Readonly<Record<string, unknown>> | undefined;
  try {
    frozen = snapshotFields(event);
  } catch {
    frozen = undefined;
  }
  if (frozen?.type !== 'round_approved') {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  if (expected.taskId !== ls.taskId) {
    return refuse('task_mismatch');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, expected.runId);
  let fresh: Verified;
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const read = readVerified(st, ls.taskId, expected.runId);
    if (!read.ok) {
      return read;
    }
    fresh = read.value;
  } catch {
    return inconsistent('unreadable');
  }
  if (!matchesBasis(fresh.run, expected)) {
    return { ok: false, code: 'anchor_moved' };
  }
  if (eventSchemaVersionFor(fresh.run) !== ROUND_EVENT_SCHEMA_VERSION) {
    return { ok: false, code: 'encode_refused', reason: 'bad_event' };
  }
  const encoded = encodeNext(fresh.run, frozen as unknown as RecordEvent, at);
  if (!encoded.ok) {
    return { ok: false, code: 'encode_refused', reason: encoded.reason };
  }
  const original = fresh.run.anchor;
  const next = encoded.run.anchor;
  const round = frozen.round;
  const classify = (): RoundApprovalRecordResult => {
    const read = classifyRead(ls, expected.runId);
    if (!read.ok) {
      return read;
    }
    const { run } = read.value;
    if (sameAnchor(run.anchor, next)) {
      const bound = roundEvidenceFor(run).find((item) => item.round === round);
      return bound?.approved === true &&
        bound.roundDigest === frozen.roundDigest &&
        bound.changesDigest === frozen.changesDigest
        ? { ok: true, value: Object.freeze({ kind: 'recorded_sync_unconfirmed', run }) }
        : inconsistent('round_evidence_inconsistent');
    }
    return sameAnchor(run.anchor, original)
      ? { ok: false, code: 'not_recorded' }
      : { ok: false, code: 'anchor_moved' };
  };
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const written = writeEvent(fs, uid, runDir, fresh, encoded.line, encoded.state);
    if (written !== 'written') {
      return classify();
    }
  } catch {
    return classify();
  }
  return { ok: true, value: Object.freeze({ kind: 'recorded', run: encoded.run }) };
}

/** One round file to create or check: its path, expected bytes and bound. */
interface RoundFile {
  readonly path: string;
  readonly want: PlanBytes;
  readonly maxBytes: number;
}

/**
 * Reads and verifies round `round`'s files (and, for round 0, the plan file)
 * for `run`, which was read from the same task directory. Takes and checks
 * no lock; may throw.
 */
function readRoundArtifacts(
  st: StoreState,
  taskId: string,
  run: VerifiedRun,
  round: number,
): { readonly ok: true; readonly value: VerifiedRoundArtifacts } | RoundReadRefusal {
  if (!roundEvidenceFor(run).some((item) => item.round === round)) {
    return { ok: false, code: 'round_not_recorded' };
  }
  const runId = run.genesis.runId;
  const names = roundFileNames(round);
  const instructions = readRunFile(
    st,
    taskId,
    runId,
    names.instructions,
    ROUND_EVIDENCE_LIMITS.maxInstructionBytes,
  );
  if (!instructions.ok) {
    return roundReadRefusal(instructions);
  }
  const evidence = readRunFile(
    st,
    taskId,
    runId,
    names.evidence,
    ROUND_EVIDENCE_LIMITS.maxEvidenceBytes,
  );
  if (!evidence.ok) {
    return roundReadRefusal(evidence);
  }
  let plan: Uint8Array | undefined;
  if (round === 0) {
    const read = readPlanBytes(st, taskId, runId);
    if (!read.ok) {
      return read;
    }
    plan = read.bytes;
  }
  const verified = verifyRoundArtifacts(run, round, {
    instructions: instructions.bytes,
    evidence: evidence.bytes,
    plan,
  });
  return verified.ok
    ? verified
    : { ok: false, code: 'round_artifacts_invalid', reason: verified.reason };
}

function roundReadRefusal(read: Exclude<RunFileRead, { readonly ok: true }>): RoundReadRefusal {
  if ('kind' in read) {
    return read.kind === 'missing'
      ? { ok: false, code: 'round_file_missing' }
      : { ok: false, code: 'round_file_unsafe', reason: read.reason };
  }
  return read;
}

/** One fresh locked read, for classifying a failed append. */
function classifyRead(
  ls: LockState,
  runId: string,
): StoreResult<Verified> | { readonly ok: false; readonly code: 'outcome_unknown' } {
  const st = ls.store;
  let read: StoreResult<Verified>;
  try {
    if (!confirmLock(ls) || !rootStillSafe(st)) {
      return { ok: false, code: 'outcome_unknown' };
    }
    read = readVerified(st, ls.taskId, runId);
    if (!confirmLock(ls)) {
      return { ok: false, code: 'outcome_unknown' };
    }
  } catch {
    return { ok: false, code: 'outcome_unknown' };
  }
  if (!read.ok) {
    return read.code === 'run_record_inconsistent' && read.reason !== 'unreadable'
      ? read
      : { ok: false, code: 'outcome_unknown' };
  }
  return read;
}

/**
 * After a failed round publication, classifies the outcome from one fresh
 * locked read. Never retries, writes or repairs.
 */
function classifyRoundPublication(
  ls: LockState,
  runId: string,
  round: number,
  files: readonly RoundFile[],
  expected: {
    readonly original: RunAnchor;
    readonly next: RunAnchor;
    readonly roundDigest: string;
    readonly changesDigest: string;
  },
): RoundPublishResult {
  const read = classifyRead(ls, runId);
  if (!read.ok) {
    return read;
  }
  const { run } = read.value;
  if (sameAnchor(run.anchor, expected.next)) {
    const st = ls.store;
    let identical: boolean;
    try {
      identical = files.every(
        (file) =>
          inspectExactFile(st.fs, file.path, st.uid, file.want, file.maxBytes).kind === 'identical',
      );
    } catch {
      identical = false;
    }
    const bound = roundEvidenceFor(run).find((item) => item.round === round);
    return identical &&
      bound?.roundDigest === expected.roundDigest &&
      bound.changesDigest === expected.changesDigest
      ? roundPublished(
          'recorded_sync_unconfirmed',
          run,
          round,
          expected.roundDigest,
          expected.changesDigest,
        )
      : inconsistent('round_file_changed');
  }
  return sameAnchor(run.anchor, expected.original)
    ? roundRefusal('not_recorded')
    : roundRefusal('anchor_moved');
}

/** One read of each round input field; byte inputs are copied. */
function snapshotRoundInput(input: unknown):
  | {
      readonly repairText: Uint8Array | undefined;
      readonly inventory: unknown;
      readonly diff: Uint8Array;
    }
  | undefined {
  try {
    const fields = snapshotFields(input);
    if (fields === undefined) {
      return undefined;
    }
    const keys = Object.keys(fields);
    if (keys.some((key) => key !== 'repairText' && key !== 'inventory' && key !== 'diff')) {
      return undefined;
    }
    const { repairText, inventory, diff } = fields;
    if (!(diff instanceof Uint8Array)) {
      return undefined;
    }
    if (repairText !== undefined && !(repairText instanceof Uint8Array)) {
      return undefined;
    }
    return Object.freeze({
      repairText: repairText === undefined ? undefined : new Uint8Array(repairText),
      inventory,
      diff: new Uint8Array(diff),
    });
  } catch {
    return undefined;
  }
}

function isRoundNumber(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_REPAIR_ROUNDS
  );
}

function roundPublished(
  kind: RoundPublication['kind'],
  run: VerifiedRun,
  round: number,
  roundDigest: string,
  changesDigest: string,
): RoundPublishResult {
  return { ok: true, value: Object.freeze({ kind, run, round, roundDigest, changesDigest }) };
}

function roundRefusal(
  code: Exclude<RoundPublishCode, 'round_file_unsafe' | 'evidence_refused'>,
): RoundPublishRefusal {
  return { ok: false, code };
}

function evidenceRefused(reason: RoundEvidenceReason): RoundPublishRefusal {
  return { ok: false, code: 'evidence_refused', reason };
}

function roundFileUnsafe(reason: PlanFileReason): RoundPublishRefusal {
  return { ok: false, code: 'round_file_unsafe', reason };
}

function roundFileRefusal(
  file: Exclude<PlanFileCheck, { readonly kind: 'identical' }>,
): RoundPublishRefusal {
  switch (file.kind) {
    case 'unsafe':
      return roundFileUnsafe(file.reason);
    case 'conflict':
      return roundRefusal('round_conflict');
    case 'missing':
      return roundFileUnsafe('changed_during_read');
  }
}

// ---------------------------------------------------------------------------
// Run artifacts (Phase 2 planning evidence)
// ---------------------------------------------------------------------------

/** The artifact names a run directory may hold besides the record files. */
export const RUN_ARTIFACT_NAME = /^(?:plan-request|plan-response-[1-3]|credential-search)\.json$/;

/** Bytes per artifact. */
export const MAX_RUN_ARTIFACT_BYTES = 2 * 1024 * 1024;

export const RUN_ARTIFACT_CODES = Object.freeze([
  /** The name is not an allowed artifact name, or the bytes are out of bounds. */
  'artifact_invalid',
  /** Something already exists at the artifact path; it is kept. */
  'artifact_exists',
  /** The file written did not read back as the bytes given. */
  'artifact_unverified',
] as const);
export type RunArtifactCode = (typeof RUN_ARTIFACT_CODES)[number];

export type RunArtifactResult =
  | { readonly ok: true; readonly value: { readonly sha256: string } }
  | StoreRefusal
  | { readonly ok: false; readonly code: RunArtifactCode };

/**
 * Writes one evidence artifact into a verified run directory under the
 * lock: created exclusively (`0600`), read back with the bounded,
 * owner-only, no-follow read, then the file and directory are fsynced.
 * Never overwrites; the caller scans the bytes before writing (ADR-0014
 * section 10). Appends no event.
 */
export function writeRunArtifact(
  lock: TaskLock,
  runId: string,
  name: string,
  bytes: Uint8Array,
): RunArtifactResult {
  if (!isRunId(runId)) {
    return refuse('invalid_id');
  }
  if (
    typeof name !== 'string' ||
    !RUN_ARTIFACT_NAME.test(name) ||
    !(bytes instanceof Uint8Array) ||
    bytes.length > MAX_RUN_ARTIFACT_BYTES
  ) {
    return { ok: false, code: 'artifact_invalid' };
  }
  const own = new Uint8Array(bytes);
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
  const { fs, uid } = st;
  const runDir = join(st.root, 'runs', ls.taskId, runId);
  const path = join(runDir, name);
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
    if (fs.lstat(path) !== undefined) {
      return { ok: false, code: 'artifact_exists' };
    }
    if (!sameDirectory(fs, runDir, read.value.runDirIdentity, uid)) {
      return inconsistent('changed_during_read');
    }
    const want = { bytes: own, digest: sha256(own) };
    if (!createPlanFile(fs, path, own, uid)) {
      return { ok: false, code: 'artifact_exists' };
    }
    const check = inspectExactFile(fs, path, uid, want, MAX_RUN_ARTIFACT_BYTES);
    if (check.kind !== 'identical') {
      return { ok: false, code: 'artifact_unverified' };
    }
    syncPlanFile(fs, path, check.identity, uid);
    syncDirectory(fs, runDir);
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    return { ok: true, value: Object.freeze({ sha256: want.digest }) };
  } catch {
    return refuse('write_failed');
  }
}

/** One file of a run directory, for the credential search. */
export interface RunFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * Every file in a verified run directory, read under the lock with the
 * bounded, owner-only, no-follow read: the record files, the plan and round
 * files and the artifacts. Any other entry, an unsafe or unreadable file,
 * more than `TASK_RUN_LIMITS.maxEntries` entries, or a listing that changes
 * refuses the whole read, so a search over the result is never partial.
 */
export function readRunFilesForSearch(
  lock: TaskLock,
  runId: string,
): { readonly ok: true; readonly value: readonly RunFile[] } | StoreRefusal {
  if (!isRunId(runId)) {
    return refuse('invalid_id');
  }
  const ls = LOCKS.get(lock);
  if (ls === undefined || !ls.live) {
    return refuse('lock_lost');
  }
  const st = ls.store;
  const runDir = join(st.root, 'runs', ls.taskId, runId);
  try {
    if (!confirmLock(ls)) {
      return refuse('lock_lost');
    }
    if (!rootStillSafe(st)) {
      return refuse('store_invalid');
    }
    const verified = readVerified(st, ls.taskId, runId);
    if (!verified.ok) {
      return verified;
    }
    const names = listEntries(st.fs, runDir);
    if (names === undefined) {
      return inconsistent('unsafe_entry');
    }
    const files: RunFile[] = [];
    for (const name of names) {
      const max = searchLimit(name);
      if (max === undefined) {
        return inconsistent('unsafe_entry');
      }
      const read = readRunFile(st, ls.taskId, runId, name, max);
      if (!read.ok) {
        return 'kind' in read ? inconsistent('unreadable') : read;
      }
      files.push(Object.freeze({ name, bytes: read.bytes }));
    }
    const after = listEntries(st.fs, runDir);
    if (after === undefined || !sameNames(names, after) || !confirmLock(ls)) {
      return inconsistent('changed_during_read');
    }
    return { ok: true, value: Object.freeze(files) };
  } catch {
    return inconsistent('unreadable');
  }
}

/** The read bound of each file a run directory may hold; `undefined` for any other name. */
function searchLimit(name: string): number | undefined {
  if (name === EVENTS_NAME) {
    return RUN_RECORD_LIMITS.maxLogBytes;
  }
  if (name === STATE_NAME) {
    return RUN_RECORD_LIMITS.maxStateBytes;
  }
  if (name === PLAN_NAME) {
    return MAX_PLAN_BYTES;
  }
  if (/^round-[0-2]\.(?:canonical|evidence)\.json$/.test(name)) {
    return ROUND_EVIDENCE_LIMITS.maxInstructionBytes;
  }
  return RUN_ARTIFACT_NAME.test(name) ? MAX_RUN_ARTIFACT_BYTES : undefined;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** The bytes an enumeration may still read; shared by every run it reads. */
interface ReadBudget {
  remaining: number;
}

/** Thrown, never returned, when an enumeration's read budget runs out. */
class ReadBudgetExceeded extends Error {}

interface Verified {
  readonly run: VerifiedRun;
  readonly eventsIdentity: string;
  readonly runDirIdentity: string;
}

/**
 * Reads both files of a run with bounded, owner-only, no-follow reads, then
 * verifies them against the expected run id and task id. With a `budget`,
 * the bytes read are charged to it, and running out throws
 * `ReadBudgetExceeded`.
 */
function readVerified(
  st: StoreState,
  taskId: string,
  runId: string,
  budget?: ReadBudget,
): StoreResult<Verified> {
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
  const events = readFile(
    fs,
    join(runDir, EVENTS_NAME),
    RUN_RECORD_LIMITS.maxLogBytes,
    uid,
    budget,
  );
  if (events === 'missing') {
    return inconsistent('missing_log');
  }
  if (typeof events === 'string') {
    return inconsistent(events);
  }
  const state = readFile(
    fs,
    join(runDir, STATE_NAME),
    RUN_RECORD_LIMITS.maxStateBytes,
    uid,
    budget,
  );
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
  return {
    ok: true,
    value: {
      run: verdict.run,
      eventsIdentity: events.identity,
      runDirIdentity: identities[2] ?? '',
    },
  };
}

type FileRead =
  | { readonly bytes: Uint8Array; readonly identity: string }
  | 'missing'
  | 'unsafe_entry'
  | 'too_large'
  | 'unreadable'
  | 'changed_during_read';

function readFile(
  fs: RunStoreFs,
  path: string,
  maxBytes: number,
  uid: number,
  budget?: ReadBudget,
): FileRead {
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
  let cap = maxBytes;
  if (budget !== undefined) {
    // The stated size is charged before reading, and the read is capped so
    // that it cannot go past what is left.
    if (info.size > budget.remaining) {
      throw new ReadBudgetExceeded();
    }
    budget.remaining -= info.size;
    cap = Math.min(maxBytes, info.size + budget.remaining);
  }
  const read = readBounded(fs, path, { expected: info, maxBytes: cap, ownerOnly: { uid } });
  if (!read.ok) {
    return READ_REASONS[read.code];
  }
  if (budget !== undefined && read.bytes.length > info.size) {
    const extra = read.bytes.length - info.size;
    if (extra > budget.remaining) {
      throw new ReadBudgetExceeded();
    }
    budget.remaining -= extra;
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
// Plan publication
// ---------------------------------------------------------------------------

/** The caller's basis, each field read once. */
interface Basis {
  readonly runId: string;
  readonly taskId: string;
  readonly seq: number;
  readonly hash: string;
  readonly eventCount: number;
}

/** The private canonical bytes and their SHA-256. */
interface PlanBytes {
  readonly bytes: Uint8Array;
  readonly digest: string;
}

type PlanFileCheck =
  | { readonly kind: 'missing' }
  | { readonly kind: 'identical'; readonly identity: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unsafe'; readonly reason: PlanFileReason };

function snapshotBasis(basis: unknown): Basis | undefined {
  try {
    if (!isRecordLike(basis)) {
      return undefined;
    }
    const { genesis, anchor, eventCount } = basis;
    if (!isRecordLike(genesis) || !isRecordLike(anchor)) {
      return undefined;
    }
    const { runId, taskId } = genesis;
    const { seq, hash } = anchor;
    if (
      !isRunId(runId) ||
      !isTaskId(taskId) ||
      typeof hash !== 'string' ||
      typeof seq !== 'number' ||
      !Number.isSafeInteger(seq) ||
      typeof eventCount !== 'number' ||
      !Number.isSafeInteger(eventCount)
    ) {
      return undefined;
    }
    return Object.freeze({ runId, taskId, seq, hash, eventCount });
  } catch {
    return undefined;
  }
}

function matchesBasis(run: VerifiedRun, basis: Basis): boolean {
  return (
    run.genesis.runId === basis.runId &&
    run.genesis.taskId === basis.taskId &&
    run.eventCount === basis.eventCount &&
    sameAnchor(run.anchor, basis)
  );
}

function sameAnchor(
  a: { readonly seq: number; readonly hash: string },
  b: { readonly seq: number; readonly hash: string },
): boolean {
  return a.seq === b.seq && a.hash === b.hash;
}

/** Whether `path` is still the safe directory with `identity`. */
function sameDirectory(fs: RunStoreFs, path: string, identity: string, uid: number): boolean {
  const info = fs.lstat(path);
  return isSafeDirectory(info, uid) && info.identity === identity;
}

/**
 * Reads the plan path with the bounded, owner-only, no-follow read and
 * compares it with the expected bytes. Never modifies anything.
 */
function inspectPlanFile(
  fs: RunStoreFs,
  path: string,
  uid: number,
  want: PlanBytes,
): PlanFileCheck {
  return inspectExactFile(fs, path, uid, want, MAX_PLAN_BYTES);
}

/**
 * Reads `path` with the bounded, owner-only, no-follow read of at most
 * `maxBytes` and compares it with the expected bytes. Never modifies
 * anything.
 */
function inspectExactFile(
  fs: RunStoreFs,
  path: string,
  uid: number,
  want: PlanBytes,
  maxBytes: number,
): PlanFileCheck {
  const info = fs.lstat(path);
  if (info === undefined) {
    return { kind: 'missing' };
  }
  if (info.kind !== 'file') {
    return { kind: 'unsafe', reason: 'not_regular' };
  }
  if (info.nlink !== 1) {
    return { kind: 'unsafe', reason: 'multiple_links' };
  }
  if (!isOwnerOnly(info, uid)) {
    return { kind: 'unsafe', reason: 'permissions' };
  }
  if (info.size > maxBytes) {
    return { kind: 'unsafe', reason: 'too_large' };
  }
  const read = readBounded(fs, path, {
    expected: info,
    maxBytes,
    ownerOnly: { uid },
  });
  if (!read.ok) {
    return { kind: 'unsafe', reason: PLAN_READ_REASONS[read.code] };
  }
  const found = read.bytes;
  if (sameBytes(found, want.bytes) && sha256(found) === want.digest) {
    return { kind: 'identical', identity: info.identity };
  }
  if (found.length < want.bytes.length && sameBytes(found, want.bytes.subarray(0, found.length))) {
    return { kind: 'unsafe', reason: 'incomplete' };
  }
  return { kind: 'conflict' };
}

const PLAN_READ_REASONS: Readonly<Record<ReadCode, PlanFileReason>> = {
  'changed-during-open': 'changed_during_read',
  'changed-during-read': 'changed_during_read',
  'not-regular-file': 'not_regular',
  'multiple-links': 'multiple_links',
  permissions: 'permissions',
  'too-large': 'too_large',
  unreadable: 'unreadable',
};

/**
 * Creates the plan file exclusively (`0600`), checks the new file and writes
 * it fully. Returns `false`, touching nothing, if anything is at the path.
 * Not synced here: the file is synced once it has been read back.
 */
function createPlanFile(fs: RunStoreFs, path: string, bytes: Uint8Array, uid: number): boolean {
  const opened = fs.openNew(path, FILE_MODE);
  if (!opened.ok) {
    return false;
  }
  try {
    fs.fchmod(opened.fd, FILE_MODE);
    const info = fs.fstat(opened.fd);
    if (info.kind !== 'file' || info.nlink !== 1 || !isOwnerOnly(info, uid)) {
      throw new Error('unexpected plan file');
    }
    writeAll(fs, opened.fd, bytes);
  } finally {
    fs.close(opened.fd);
  }
  return true;
}

/** Opens the verified plan file without following links and fsyncs it. */
function syncPlanFile(fs: RunStoreFs, path: string, identity: string, uid: number): void {
  const opened = fs.open(path);
  if (!opened.ok) {
    throw new Error('plan file not opened');
  }
  try {
    const info = fs.fstat(opened.fd);
    if (
      info.kind !== 'file' ||
      info.identity !== identity ||
      info.nlink !== 1 ||
      !isOwnerOnly(info, uid)
    ) {
      throw new Error('plan file changed');
    }
    fs.fsync(opened.fd);
  } finally {
    fs.close(opened.fd);
  }
}

/**
 * After a failure, classifies the outcome from one fresh read under the
 * lock. Never retries, writes or repairs.
 */
function classifyPublication(
  ls: LockState,
  runId: string,
  planPath: string,
  want: PlanBytes,
  original: { readonly seq: number; readonly hash: string },
  next: { readonly seq: number; readonly hash: string },
): PlanPublishResult {
  const st = ls.store;
  let read: StoreResult<Verified>;
  let file: PlanFileCheck;
  try {
    if (!confirmLock(ls) || !rootStillSafe(st)) {
      return publishRefusal('outcome_unknown');
    }
    read = readVerified(st, ls.taskId, runId);
    file = inspectPlanFile(st.fs, planPath, st.uid, want);
    // The observation counts only if the lock was held throughout.
    if (!confirmLock(ls)) {
      return publishRefusal('outcome_unknown');
    }
  } catch {
    return publishRefusal('outcome_unknown');
  }
  if (!read.ok) {
    return read;
  }
  const { run } = read.value;
  if (sameAnchor(run.anchor, next)) {
    return file.kind === 'identical' && run.planDigest === want.digest
      ? published('recorded_sync_unconfirmed', run, want.digest)
      : inconsistent('plan_file_changed');
  }
  if (!sameAnchor(run.anchor, original)) {
    return publishRefusal('anchor_moved');
  }
  switch (file.kind) {
    case 'missing':
      return publishRefusal('failed_before_publication');
    case 'identical':
      return publishRefusal('plan_unrecorded');
    default:
      return planFileRefusal(file);
  }
}

function planFileRefusal(
  file: Exclude<PlanFileCheck, { readonly kind: 'identical' }>,
): PlanPublishRefusal {
  switch (file.kind) {
    case 'unsafe':
      return planFileUnsafe(file.reason);
    case 'conflict':
      return publishRefusal('plan_conflict');
    case 'missing':
      return planFileUnsafe('changed_during_read');
  }
}

function published(
  kind: 'recorded',
  run: VerifiedRun,
  planDigest: string,
  reusedFile: boolean,
): PlanPublishResult;
function published(
  kind: 'already_recorded' | 'recorded_sync_unconfirmed',
  run: VerifiedRun,
  planDigest: string,
): PlanPublishResult;
function published(
  kind: PlanPublication['kind'],
  run: VerifiedRun,
  planDigest: string,
  reusedFile = false,
): PlanPublishResult {
  const value: PlanPublication =
    kind === 'recorded' ? { kind, run, planDigest, reusedFile } : { kind, run, planDigest };
  return { ok: true, value: Object.freeze(value) };
}

function publishRefusal(code: Exclude<PlanPublishCode, 'plan_file_unsafe'>): PlanPublishRefusal {
  return { ok: false, code };
}

function planFileUnsafe(reason: PlanFileReason): PlanPublishRefusal {
  return { ok: false, code: 'plan_file_unsafe', reason };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Appends `line` to the verified log and replaces `state.json`. Writes
 * nothing, and says why, unless the opened log is the verified file at the
 * verified size. Throws on a failed write.
 */
function writeEvent(
  fs: RunStoreFs,
  uid: number,
  runDir: string,
  verified: Verified,
  line: Uint8Array,
  state: Uint8Array,
): 'written' | 'not_opened' | 'log_changed' {
  const opened = fs.openAppend(join(runDir, EVENTS_NAME));
  if (!opened.ok) {
    return 'not_opened';
  }
  let unchanged: boolean;
  try {
    const info = fs.fstat(opened.fd);
    unchanged =
      info.kind === 'file' &&
      info.identity === verified.eventsIdentity &&
      info.size === verified.run.logBytes &&
      info.nlink === 1 &&
      isOwnerOnly(info, uid);
    if (unchanged) {
      writeAll(fs, opened.fd, line);
      fs.fsync(opened.fd);
    }
  } finally {
    fs.close(opened.fd);
  }
  if (!unchanged) {
    return 'log_changed';
  }
  replaceState(fs, runDir, state);
  return 'written';
}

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

/** The task-note `task_id` rule, as the store applies it to directory names. */
export function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TASK_ID_LENGTH && TASK_ID.test(value);
}

/** The run id form (ADR-0014 section 3), as the store applies it. */
export function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A frozen plain copy of a supplied genesis or event, reading each own
 * enumerable field once. Extra keys are kept, so the encoder's exact-field
 * check still applies to the same values.
 */
function snapshotFields(supplied: unknown): Readonly<Record<string, unknown>> | undefined {
  if (!isRecordLike(supplied)) {
    return undefined;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(supplied)) {
    Object.defineProperty(copy, key, { value: supplied[key], enumerable: true });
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
  readDirectory: (path, max) => {
    const dir = opendirSync(path);
    const names: string[] = [];
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        names.push(entry.name);
        if (names.length > max) {
          break;
        }
      }
    } finally {
      dir.closeSync();
    }
    return names;
  },
};
