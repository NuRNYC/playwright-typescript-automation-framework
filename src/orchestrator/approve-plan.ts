/**
 * Offline plan approval (ADR-0014 section 3, approval command). Library
 * level only: no command-line wiring, no resume, no round approval, no
 * commit and no model call. It records one `plan_approved` event through
 * the run store, or refuses with a fixed code.
 *
 * Order of work (first failure wins; nothing is written before step 9):
 * 1. `checkApprovalArgs`, before any file access.
 * 2. The task folder (`resolveTaskFolder`) and the note path, resolved as
 *    `orchestrate validate` resolves them; the note is read with
 *    `readTaskNote` and must pass `validateTaskNote`. Its `task_id` names the
 *    lock.
 * 3. The task lock (`acquireTaskLock`).
 * 4. Under the lock, the folder and note are resolved and read again. The
 *    task id and the resolved note path must be the ones seen before the
 *    lock (`note_changed`); the task-input digest is computed from this
 *    locked read only.
 * 5. `listTaskRuns`: every run of the task, verified, within the store's
 *    entry and read bounds, or a refusal with no partial result.
 * 6. Pending approvals come from `pendingApproval` (lifecycle.ts) for each
 *    verified run. A run awaiting plan or round approval competes; the
 *    broader one-active-run rule belongs to run start.
 * 7. A run with no recorded plan (still `planning`, or ended before one) has
 *    no pending plan approval: `no_pending_approval`. Otherwise
 *    `readPlanFileDigest` hashes the plan file's exact bytes, independently
 *    of the recorded digest, and `decidePlanApproval` decides with every
 *    piece of evidence. A plan file that cannot be hashed is reported only
 *    when no refusal earlier than `plan_file_changed` applies.
 * 8. The timestamp is taken once and the `plan_approved` event is frozen
 *    before the store precomputes its next anchor.
 * 9. `recordPlanApproval` appends it only while the run still has the
 *    anchor read in step 5, rechecking the lock first, with the ordinary
 *    write order. Failures are classified by the store from one fresh
 *    locked read; nothing is retried.
 * 10. The lock is released in `finally`; a release failure is reported next
 *     to the primary outcome and never replaces it.
 *
 * A run already approved, or past approval, has no pending approval and gets
 * no new event, so a repeated request is `no_pending_approval`. The note's
 * human `status` is read only as part of validation and is never changed.
 * Outcomes carry fixed codes only, never paths or note text.
 */
import {
  checkApprovalArgs,
  decidePlanApproval,
  APPROVAL_REFUSALS,
  type ApprovalArgs,
  type ApprovalBinding,
  type ApprovalRefusal,
} from './approval-binding.ts';
import { pendingApproval } from './lifecycle.ts';
import {
  readTaskNote,
  resolveTaskFolder,
  type FolderCode,
  type NoteReadCode,
} from './note-file.ts';
import { recordedRunFor, type VerifiedRun } from './run-record.ts';
import {
  acquireTaskLock,
  listTaskRuns,
  readPlanFileDigest,
  recordPlanApproval,
  releaseTaskLock,
  type ApprovalRecordCode,
  type PlanFileReason,
  type RunStore,
  type RunStoreFs,
  type StoreRefusal,
  type TaskLock,
  type TaskRunCode,
} from './run-store.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { MAX_NOTE_BYTES, validateTaskNote } from './task-note.ts';
import type { OperatorConfig } from './validate-cli.ts';

export interface ApprovePlanDeps {
  readonly fs: RunStoreFs;
  readonly store: RunStore;
  /** The operator configuration, already read and parsed. */
  readonly config: OperatorConfig;
  readonly uid: number;
  /** Absolute working directory, for a relative `--task`. */
  readonly cwd: string;
  /** The audit timestamp source; called at most once, after the decision. */
  readonly now: () => string;
}

/** Why the note could not be used. */
export type NoteRefusalCode =
  | FolderCode
  | NoteReadCode
  /** `validateTaskNote` rejected the note. */
  | 'note_invalid'
  /** The task id or resolved note path differs under the lock. */
  | 'note_changed';

export type ApprovePlanOutcome =
  /** The event was written and synced. */
  | { readonly kind: 'approved'; readonly run: VerifiedRun; readonly binding: ApprovalBinding }
  /** The event is on disk with the expected anchor; a later sync failed. */
  | {
      readonly kind: 'recorded_sync_unconfirmed';
      readonly run: VerifiedRun;
      readonly binding: ApprovalBinding;
    }
  /** `decidePlanApproval` (or argument checking) refused; nothing written. */
  | { readonly kind: 'refused'; readonly code: ApprovalRefusal }
  /** The note could not be resolved, read or validated; nothing written. */
  | { readonly kind: 'note_refused'; readonly code: NoteRefusalCode }
  /** The plan file could not be hashed; nothing written. */
  | { readonly kind: 'plan_file_refused'; readonly code: 'plan_file_missing' }
  | {
      readonly kind: 'plan_file_refused';
      readonly code: 'plan_file_unsafe';
      readonly reason: PlanFileReason;
    }
  /** The store refused (lock, enumeration, record); nothing written by us. */
  | { readonly kind: 'store_refused'; readonly refusal: StoreRefusal }
  | { readonly kind: 'enumeration_refused'; readonly code: TaskRunCode }
  /**
   * After the append was attempted: `not_recorded` (original anchor),
   * `anchor_moved` (another valid anchor) or `outcome_unknown`.
   */
  | { readonly kind: 'append_unsettled'; readonly code: ApprovalRecordCode };

/** The lock release: not attempted, done, or refused with its code. */
export type ReleaseOutcome =
  | { readonly kind: 'not_acquired' }
  | { readonly kind: 'released' }
  | { readonly kind: 'release_failed'; readonly refusal: StoreRefusal };

export interface ApprovePlanReport {
  readonly outcome: ApprovePlanOutcome;
  readonly release: ReleaseOutcome;
}

const PLAN_FILE_CHANGED_RANK = APPROVAL_REFUSALS.indexOf('plan_file_changed');

/** Runs the offline approval (see the module comment). */
export function approvePlan(args: ApprovalArgs, deps: ApprovePlanDeps): ApprovePlanReport {
  // 1. Arguments, before any file access.
  const checked = checkApprovalArgs(args);
  if (!checked.ok) {
    return unlocked({ kind: 'refused', code: checked.code });
  }
  const request = checked.args;

  // 2. The note, without the lock, to learn which task to lock.
  const first = readNote(deps, request.task);
  if (!first.ok) {
    return unlocked({ kind: 'note_refused', code: first.code });
  }

  // 3. The lock.
  const acquired = acquireTaskLock(deps.store, first.taskId);
  if (!acquired.ok) {
    return unlocked({ kind: 'store_refused', refusal: acquired });
  }
  const lock = acquired.value;
  let outcome: ApprovePlanOutcome;
  let release: ReleaseOutcome;
  try {
    outcome = underLock(lock, request, first, deps);
  } finally {
    // 10. Always released; a failure is reported beside the outcome.
    const released = releaseTaskLock(lock);
    release = released.ok ? { kind: 'released' } : { kind: 'release_failed', refusal: released };
  }
  return Object.freeze({ outcome: Object.freeze(outcome), release: Object.freeze(release) });
}

function underLock(
  lock: TaskLock,
  request: { readonly task: string; readonly runId: string; readonly planDigest: string },
  first: Extract<NoteRead, { readonly ok: true }>,
  deps: ApprovePlanDeps,
): ApprovePlanOutcome {
  // 4. The locked observation of the note.
  const note = readNote(deps, request.task);
  if (!note.ok) {
    return { kind: 'note_refused', code: note.code };
  }
  if (note.taskId !== first.taskId || note.notePath !== first.notePath) {
    return { kind: 'note_refused', code: 'note_changed' };
  }

  // 5. Every run of the task, verified, or nothing.
  const listed = listTaskRuns(lock);
  if (!listed.ok) {
    return isTaskRunCode(listed)
      ? { kind: 'enumeration_refused', code: listed.code }
      : { kind: 'store_refused', refusal: listed };
  }
  const runs = listed.value;
  const target = runs.find((run) => run.genesis.runId === request.runId);
  if (target === undefined) {
    return { kind: 'refused', code: 'unknown_run' };
  }

  // 6. Runs awaiting a plan or round approval compete.
  const pendingRunIdsForTask = runs
    .filter((run) => pendingApproval(run.position) !== undefined)
    .map((run) => run.genesis.runId);

  // 7. The decision.
  const recorded = recordedRunFor(target);
  if (recorded === undefined) {
    // No plan was ever recorded, so no plan approval can be pending.
    return { kind: 'refused', code: 'no_pending_approval' };
  }
  const planFile = readPlanFileDigest(lock, request.runId);
  if (!planFile.ok && !isPlanFileCode(planFile)) {
    return { kind: 'store_refused', refusal: planFile };
  }
  const decision = decidePlanApproval(request, {
    run: recorded,
    pendingRunIdsForTask,
    resolvedTaskPath: note.notePath,
    noteTaskId: note.taskId,
    noteTaskInputDigest: note.taskInputDigest,
    // Without a file digest, the recorded one stands in only to find an
    // earlier refusal; the plan file problem is reported otherwise.
    planFileDigest: planFile.ok ? planFile.value.digest : recorded.planDigest,
  });
  if (!planFile.ok) {
    if (!decision.ok && APPROVAL_REFUSALS.indexOf(decision.code) < PLAN_FILE_CHANGED_RANK) {
      return { kind: 'refused', code: decision.code };
    }
    return planFile.code === 'plan_file_missing'
      ? { kind: 'plan_file_refused', code: 'plan_file_missing' }
      : { kind: 'plan_file_refused', code: 'plan_file_unsafe', reason: planFile.reason };
  }
  if (!decision.ok) {
    return { kind: 'refused', code: decision.code };
  }

  // 8. One timestamp and one frozen event, before the next anchor exists.
  const { binding } = decision;
  const at = deps.now();
  const event = Object.freeze({ type: 'plan_approved' as const, binding });

  // 9. The guarded append.
  const written = recordPlanApproval(lock, target, event, at);
  if (!written.ok) {
    return isApprovalRecordCode(written)
      ? { kind: 'append_unsettled', code: written.code }
      : { kind: 'store_refused', refusal: written };
  }
  return written.value.kind === 'recorded'
    ? { kind: 'approved', run: written.value.run, binding }
    : { kind: 'recorded_sync_unconfirmed', run: written.value.run, binding };
}

// ---------------------------------------------------------------------------
// The note
// ---------------------------------------------------------------------------

export type NoteRead =
  | {
      readonly ok: true;
      readonly taskId: string;
      readonly notePath: string;
      readonly taskInputDigest: string;
    }
  | { readonly ok: false; readonly code: NoteRefusalCode };

/**
 * Resolves the task folder and the note path, reads the note through the
 * read-only boundary and validates it. `readTaskNote` requires the note's
 * real path to equal the path read, so that path is the resolved path.
 */
export function readNote(
  deps: Pick<ApprovePlanDeps, 'fs' | 'config' | 'uid' | 'cwd'>,
  task: string,
): NoteRead {
  const folder = resolveTaskFolder(
    deps.fs,
    deps.config.vaultRoot,
    deps.config.taskFolder,
    deps.uid,
  );
  if (!folder.ok) {
    return { ok: false, code: folder.code };
  }
  const notePath = task.startsWith('/') ? task : joinCwd(deps.cwd, task);
  if (notePath === undefined) {
    return { ok: false, code: 'outside-task-folder' };
  }
  const read = readTaskNote(deps.fs, folder.taskDir, notePath, MAX_NOTE_BYTES);
  if (!read.ok) {
    return { ok: false, code: read.code };
  }
  const result = validateTaskNote(read.bytes);
  const document = taskInputDocumentFor(result);
  if (!result.valid || document === undefined) {
    return { ok: false, code: 'note_invalid' };
  }
  return { ok: true, taskId: result.note.taskId, notePath, taskInputDigest: document.sha256 };
}

/** Joins a relative note path to a clean absolute working directory. */
function joinCwd(cwd: string, relative: string): string | undefined {
  const clean =
    typeof cwd === 'string' &&
    cwd.startsWith('/') &&
    !cwd.includes('\0') &&
    (cwd === '/' ||
      cwd
        .slice(1)
        .split('/')
        .every((part) => part !== '' && part !== '.' && part !== '..'));
  if (!clean) {
    return undefined;
  }
  return cwd === '/' ? `/${relative}` : `${cwd}/${relative}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unlocked(outcome: ApprovePlanOutcome): ApprovePlanReport {
  return Object.freeze({
    outcome: Object.freeze(outcome),
    release: Object.freeze({ kind: 'not_acquired' as const }),
  });
}

function isTaskRunCode(
  refusal: Exclude<ReturnType<typeof listTaskRuns>, { readonly ok: true }>,
): refusal is { readonly ok: false; readonly code: TaskRunCode } {
  return (
    refusal.code === 'too_many_entries' ||
    refusal.code === 'read_budget_exceeded' ||
    refusal.code === 'unexpected_entry' ||
    refusal.code === 'inventory_changed'
  );
}

function isPlanFileCode(
  refusal: Exclude<ReturnType<typeof readPlanFileDigest>, { readonly ok: true }>,
): refusal is
  | { readonly ok: false; readonly code: 'plan_file_missing' }
  | { readonly ok: false; readonly code: 'plan_file_unsafe'; readonly reason: PlanFileReason } {
  return refusal.code === 'plan_file_missing' || refusal.code === 'plan_file_unsafe';
}

function isApprovalRecordCode(
  refusal: Exclude<ReturnType<typeof recordPlanApproval>, { readonly ok: true }>,
): refusal is { readonly ok: false; readonly code: ApprovalRecordCode } {
  return (
    refusal.code === 'anchor_moved' ||
    refusal.code === 'not_recorded' ||
    refusal.code === 'outcome_unknown'
  );
}
