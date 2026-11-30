/**
 * Plan-approval binding (ADR-0014 section 3, Phase 1 slice 7). Pure and
 * offline: every decision compares values the caller supplies.
 *
 * `orchestrate approve --task <note> --run-id <run_id> --plan-digest <hex>`
 * binds `{run_id, task_path, task_input_digest, plan_digest, base_commit}`.
 * This module decides whether that approval may be recorded, and whether a
 * recorded binding still holds when a round starts. It reads nothing: the
 * run record, the pending approvals, the task's pending runs, the resolved
 * note path and every digest are **supplied evidence**. Verifying that
 * evidence (the event chain and its anchor, locks, run enumeration) and
 * producing it (run ids, resolving and reading the note, hashing the plan
 * file) belong to the run store and command layer, which are later slices.
 *
 * Formats, all checked exactly:
 * - run id: `YYYYMMDDTHHMMSSZ-` and eight lowercase hex digits (shape only);
 * - digests: 64 lowercase hex digits; a prefix never matches;
 * - base commit: 40 lowercase hex digits;
 * - task id: the task-note rule (lowercase letters, digits, single hyphens,
 *   at most `MAX_TASK_ID_LENGTH`);
 * - task paths: absolute, passing `notePathProblem` (no NUL, empty or dot
 *   segment; ends in `.md`) and compared as exact strings, so another
 *   spelling of the same file is refused.
 * Malformed recorded or observed values fail closed (`invalid_evidence`):
 * a container that is `null`, an array or not an object, a field of the
 * wrong form, and a list with a hole at any index. Only an absent
 * (`undefined`) record or binding has its own meaning: `unknown_run` and
 * `approval_not_established`. Evidence is read only after the arguments
 * pass, and each field is read once into a checked copy, so the values
 * compared are the values validated. Refusals carry a fixed snake_case code
 * only, never input text.
 */
import { MAX_REPAIR_ROUNDS, type PendingApproval } from './lifecycle.ts';
import { MAX_TASK_ID_LENGTH } from './task-note.ts';
import { notePathProblem } from './validate-cli.ts';

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** The task-note `task_id` rule (task-note.ts). */
const TASK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Why `approve` is refused. Listed in precedence order: when several hold,
 * the first one in this list is reported.
 */
export const APPROVAL_REFUSALS = Object.freeze([
  'missing_argument',
  'malformed_task_path',
  'malformed_run_id',
  'malformed_plan_digest',
  'unknown_run',
  'invalid_evidence',
  'run_record_mismatch',
  'no_pending_approval',
  'multiple_pending_approvals',
  'pending_approval_is_round',
  'other_run_pending',
  'task_path_mismatch',
  'task_id_mismatch',
  'plan_digest_mismatch',
  'plan_file_changed',
  'task_input_stale',
] as const);
export type ApprovalRefusal = (typeof APPROVAL_REFUSALS)[number];

/** The raw `approve` arguments; an absent or empty value is missing. */
export interface ApprovalArgs {
  readonly task?: string | undefined;
  readonly runId?: string | undefined;
  readonly planDigest?: string | undefined;
}

export interface CheckedApprovalArgs {
  readonly task: string;
  readonly runId: string;
  readonly planDigest: string;
}

/** A run as recorded by the run store (supplied evidence). */
export interface RecordedRun {
  readonly runId: string;
  readonly taskId: string;
  /** The note's resolved real path, recorded when the run was created. */
  readonly taskPath: string;
  readonly taskInputDigest: string;
  readonly planDigest: string;
  /** The base commit pinned when the run was created. */
  readonly baseCommit: string;
  /** Pending approvals derived from the verified record. */
  readonly pending: readonly PendingApproval[];
}

/** Everything `decidePlanApproval` compares (supplied evidence). */
export interface ApprovalObservation {
  /** The store's record for the requested run id, or `undefined`. */
  readonly run: RecordedRun | undefined;
  /** Ids of every run of the task with a pending approval. */
  readonly pendingRunIdsForTask: readonly string[];
  /** `--task`, resolved as in ADR-0014 section 12. */
  readonly resolvedTaskPath: string;
  /** `task_id` of the note read from that path. */
  readonly noteTaskId: string;
  /** Task-input digest recomputed from that note. */
  readonly noteTaskInputDigest: string;
  /** SHA-256 of the run's `plan.canonical.json` as it is now. */
  readonly planFileDigest: string;
}

/** The five values an `approved` event binds. Always frozen. */
export interface ApprovalBinding {
  readonly runId: string;
  readonly taskPath: string;
  readonly taskInputDigest: string;
  readonly planDigest: string;
  readonly baseCommit: string;
}

export type ArgsCheck =
  | { readonly ok: true; readonly args: CheckedApprovalArgs }
  | { readonly ok: false; readonly code: ApprovalRefusal };

export type ApprovalDecision =
  | { readonly ok: true; readonly binding: ApprovalBinding }
  | { readonly ok: false; readonly code: ApprovalRefusal };

/**
 * Checks the three `approve` arguments before any lookup: all present, then
 * the task path's syntax, the run id's shape and the digest's form. An
 * argument container that is not a record has no arguments.
 */
export function checkApprovalArgs(args: ApprovalArgs): ArgsCheck {
  if (!isRecord(args)) {
    return { ok: false, code: 'missing_argument' };
  }
  const { task, runId, planDigest } = args;
  if (!isNonEmptyString(task) || !isNonEmptyString(runId) || !isNonEmptyString(planDigest)) {
    return { ok: false, code: 'missing_argument' };
  }
  if (notePathProblem(task) !== undefined) {
    return { ok: false, code: 'malformed_task_path' };
  }
  if (!RUN_ID.test(runId)) {
    return { ok: false, code: 'malformed_run_id' };
  }
  if (!DIGEST.test(planDigest)) {
    return { ok: false, code: 'malformed_plan_digest' };
  }
  return { ok: true, args: Object.freeze({ task, runId, planDigest }) };
}

/**
 * Decides an `approve` request against supplied evidence. Checks, in the
 * order of `APPROVAL_REFUSALS`: the arguments (again, before any evidence is
 * read), that a record was found (`run` is not `undefined`), that all
 * evidence is well formed, that the record is the requested run, exactly
 * one pending approval and that it is the plan approval, that the task's
 * pending-run list is exactly this run, the resolved task path, the note's
 * task id, the supplied plan digest, the plan file's current digest and the
 * recomputed task-input digest. An observation that is not a record cannot
 * be looked up and gives `invalid_evidence`. On success it returns the
 * frozen binding of the recorded values.
 */
export function decidePlanApproval(
  args: ApprovalArgs,
  observed: ApprovalObservation,
): ApprovalDecision {
  const checked = checkApprovalArgs(args);
  if (!checked.ok) {
    return checked;
  }
  const { runId, planDigest } = checked.args;
  if (!isRecord(observed)) {
    return refuse('invalid_evidence');
  }
  const {
    run: suppliedRun,
    pendingRunIdsForTask,
    resolvedTaskPath,
    noteTaskId,
    noteTaskInputDigest,
    planFileDigest,
  } = observed;
  if (suppliedRun === undefined) {
    return refuse('unknown_run');
  }
  const run = readRecordedRun(suppliedRun);
  const others = readList(pendingRunIdsForTask, (id) => (isRunId(id) ? id : undefined));
  if (
    run === undefined ||
    others === undefined ||
    !isTaskPath(resolvedTaskPath) ||
    !isTaskId(noteTaskId) ||
    !isDigest(noteTaskInputDigest) ||
    !isDigest(planFileDigest)
  ) {
    return refuse('invalid_evidence');
  }
  if (run.runId !== runId) {
    return refuse('run_record_mismatch');
  }
  if (run.pending.length === 0) {
    return refuse('no_pending_approval');
  }
  if (run.pending.length > 1) {
    return refuse('multiple_pending_approvals');
  }
  if (run.pending[0]?.kind !== 'plan') {
    return refuse('pending_approval_is_round');
  }
  if (others.length !== 1 || others[0] !== runId) {
    return refuse('other_run_pending');
  }
  if (resolvedTaskPath !== run.taskPath) {
    return refuse('task_path_mismatch');
  }
  if (noteTaskId !== run.taskId) {
    return refuse('task_id_mismatch');
  }
  if (planDigest !== run.planDigest) {
    return refuse('plan_digest_mismatch');
  }
  if (planFileDigest !== run.planDigest) {
    return refuse('plan_file_changed');
  }
  if (noteTaskInputDigest !== run.taskInputDigest) {
    return refuse('task_input_stale');
  }
  return {
    ok: true,
    binding: Object.freeze({
      runId: run.runId,
      taskPath: run.taskPath,
      taskInputDigest: run.taskInputDigest,
      planDigest: run.planDigest,
      baseCommit: run.baseCommit,
    }),
  };
}

/** What changed since approval, in this fixed order. */
export const INVALIDATION_REASONS = Object.freeze([
  'task_path',
  'task_input',
  'plan',
  'base_commit',
] as const);
export type InvalidationReason = (typeof INVALIDATION_REASONS)[number];

/** Current values at round start (supplied evidence). */
export interface RoundStartEvidence {
  readonly runId: string;
  /** The verified `approved` event's binding, if one exists. */
  readonly binding: ApprovalBinding | undefined;
  /** The note path resolved now. */
  readonly taskPath: string;
  /** Task-input digest recomputed from the note now. */
  readonly taskInputDigest: string;
  /** SHA-256 of `plan.canonical.json` now. */
  readonly planDigest: string;
  /** The base commit pinned when the run was created. */
  readonly baseCommit: string;
}

export type RoundStartDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'invalid_evidence' }
  | { readonly ok: false; readonly code: 'approval_not_established' }
  | {
      readonly ok: false;
      readonly code: 'approval_invalidated';
      readonly changed: readonly InvalidationReason[];
    };

/**
 * Whether a round may start under the run's plan approval. Checks, in
 * order: malformed current values, including evidence that is not a record
 * (`invalid_evidence`); no binding, that is `undefined`
 * (`approval_not_established`); a malformed binding, including `null` or
 * any non-record (`invalid_evidence`); a binding for another run
 * (`approval_not_established`); then compares the resolved task path,
 * task-input digest, plan digest and pinned base commit with the binding
 * and reports every difference, in the order of `INVALIDATION_REASONS`, as
 * `approval_invalidated`. A moved remote branch tip is not an input: the
 * base is the commit pinned at run creation. High-risk round approvals are
 * lifecycle events (`round_approved`), not checked here.
 */
export function checkRoundStart(current: RoundStartEvidence): RoundStartDecision {
  if (!isRecord(current)) {
    return { ok: false, code: 'invalid_evidence' };
  }
  const {
    runId,
    binding: suppliedBinding,
    taskPath,
    taskInputDigest,
    planDigest,
    baseCommit,
  } = current;
  if (
    !isRunId(runId) ||
    !isTaskPath(taskPath) ||
    !isDigest(taskInputDigest) ||
    !isDigest(planDigest) ||
    !isCommit(baseCommit)
  ) {
    return { ok: false, code: 'invalid_evidence' };
  }
  if (suppliedBinding === undefined) {
    return { ok: false, code: 'approval_not_established' };
  }
  const binding = readBinding(suppliedBinding);
  if (binding === undefined) {
    return { ok: false, code: 'invalid_evidence' };
  }
  if (binding.runId !== runId) {
    return { ok: false, code: 'approval_not_established' };
  }
  const changed: InvalidationReason[] = [];
  if (taskPath !== binding.taskPath) {
    changed.push('task_path');
  }
  if (taskInputDigest !== binding.taskInputDigest) {
    changed.push('task_input');
  }
  if (planDigest !== binding.planDigest) {
    changed.push('plan');
  }
  if (baseCommit !== binding.baseCommit) {
    changed.push('base_commit');
  }
  return changed.length === 0
    ? { ok: true }
    : { ok: false, code: 'approval_invalidated', changed: Object.freeze(changed) };
}

function refuse(code: ApprovalRefusal): ApprovalDecision {
  return { ok: false, code };
}

/** A plain object: not `null`, not an array. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && DIGEST.test(value);
}

function isCommit(value: unknown): value is string {
  return typeof value === 'string' && COMMIT.test(value);
}

function isTaskId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TASK_ID_LENGTH && TASK_ID.test(value);
}

/** An absolute, syntactically valid note path. */
function isTaskPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && notePathProblem(value) === undefined;
}

/**
 * A frozen copy of an array whose every index, from 0 to `length - 1`, is
 * present and accepted by `read`; `undefined` for a non-array, a hole at
 * any index or a rejected element.
 */
function readList<T>(
  value: unknown,
  read: (item: unknown) => T | undefined,
): readonly T[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const out: T[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) {
      return undefined;
    }
    const item = read(value[i]);
    if (item === undefined) {
      return undefined;
    }
    out.push(item);
  }
  return Object.freeze(out);
}

function readPendingApproval(value: unknown): PendingApproval | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, round } = value;
  if (kind === 'plan') {
    return Object.freeze({ kind });
  }
  return kind === 'round' &&
    typeof round === 'number' &&
    Number.isInteger(round) &&
    round >= 0 &&
    round <= MAX_REPAIR_ROUNDS
    ? Object.freeze({ kind, round })
    : undefined;
}

/** A frozen copy of a well-formed run record, reading each field once. */
function readRecordedRun(value: unknown): RecordedRun | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { runId, taskId, taskPath, taskInputDigest, planDigest, baseCommit, pending } = value;
  const pendingCopy = readList(pending, readPendingApproval);
  if (
    !isRunId(runId) ||
    !isTaskId(taskId) ||
    !isTaskPath(taskPath) ||
    !isDigest(taskInputDigest) ||
    !isDigest(planDigest) ||
    !isCommit(baseCommit) ||
    pendingCopy === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    runId,
    taskId,
    taskPath,
    taskInputDigest,
    planDigest,
    baseCommit,
    pending: pendingCopy,
  });
}

/** A frozen copy of a well-formed binding, reading each field once. */
function readBinding(value: unknown): ApprovalBinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { runId, taskPath, taskInputDigest, planDigest, baseCommit } = value;
  if (
    !isRunId(runId) ||
    !isTaskPath(taskPath) ||
    !isDigest(taskInputDigest) ||
    !isDigest(planDigest) ||
    !isCommit(baseCommit)
  ) {
    return undefined;
  }
  return Object.freeze({ runId, taskPath, taskInputDigest, planDigest, baseCommit });
}
