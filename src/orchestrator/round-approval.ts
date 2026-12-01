/**
 * High-risk round approval and round authority (ADR-0014 section 3,
 * high-risk round gate; Phase 1 offline). Pure: every decision compares
 * values the caller supplies or that a verified run record carries.
 *
 * `orchestrate approve-round --task <note> --run-id <run_id> --round <n>
 * --round-digest <64 hex>` approves exactly one round. `decideRoundApproval`
 * applies the same run, task-path and staleness checks as `approve`, then
 * requires `<n>` to be the run's single pending round, evidence recorded for
 * it (event schema version 3 `round_ready`), the full `--round-digest` to
 * equal the recorded round digest, the round files to verify against that
 * evidence, and the recomputed plan, task input and changes digests to equal
 * the bound and recorded values. Refusals use the first applicable code of
 * `ROUND_APPROVAL_REFUSALS`, in list order, and carry no input text. On
 * success it returns the frozen version 3 `round_approved` event, whose
 * digests the run record then binds to that round's evidence.
 *
 * `checkRoundAuthority` decides whether the round at the run's position may
 * run: the plan-approval binding must hold (`checkRoundStart`), and a
 * `risk: high` round additionally needs a version 3 approval bound to that
 * round's evidence, with the round file and the worktree still matching the
 * approved digests. A replayed version 1 or 2 `round_approved` is ordering
 * evidence only and never authority (`approval_not_established`), and an
 * approval covers only the round it names.
 */
import {
  checkRoundStart,
  type ApprovalBinding,
  type InvalidationReason,
} from './approval-binding.ts';
import { MAX_REPAIR_ROUNDS, pendingApproval, type PendingApproval } from './lifecycle.ts';
import {
  bindingFor,
  eventSchemaVersionFor,
  roundEvidenceFor,
  ROUND_EVENT_SCHEMA_VERSION,
  type RecordedRoundEvidence,
  type VerifiedRun,
} from './run-record.ts';
import { MAX_TASK_ID_LENGTH } from './task-note.ts';
import { notePathProblem } from './validate-cli.ts';

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const TASK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A round argument: a decimal integer without sign or leading zero. */
const ROUND = /^(?:0|[1-9][0-9]*)$/;

/** Why `approve-round` is refused, in precedence order. */
export const ROUND_APPROVAL_REFUSALS = Object.freeze([
  'missing_argument',
  'malformed_task_path',
  'malformed_run_id',
  'malformed_round',
  'malformed_round_digest',
  'unknown_run',
  'invalid_evidence',
  'run_record_mismatch',
  'no_pending_approval',
  'multiple_pending_approvals',
  'pending_approval_is_plan',
  'round_not_pending',
  'other_run_pending',
  'task_path_mismatch',
  'task_id_mismatch',
  'approval_not_established',
  'round_evidence_missing',
  'round_digest_mismatch',
  'round_file_changed',
  'plan_file_changed',
  'task_input_stale',
  'changes_unobservable',
  'changes_stale',
] as const);
export type RoundApprovalRefusal = (typeof ROUND_APPROVAL_REFUSALS)[number];

/** The raw `approve-round` arguments; an absent or empty value is missing. */
export interface RoundApprovalArgs {
  readonly task?: string | undefined;
  readonly runId?: string | undefined;
  readonly round?: string | undefined;
  readonly roundDigest?: string | undefined;
}

export interface CheckedRoundApprovalArgs {
  readonly task: string;
  readonly runId: string;
  readonly round: number;
  readonly roundDigest: string;
}

/** A run as the verified record shows it, for `approve-round`. */
export interface RecordedRoundRun {
  readonly runId: string;
  readonly taskId: string;
  readonly taskPath: string;
  readonly baseCommit: string;
  readonly pending: readonly PendingApproval[];
  /** The verified plan-approval binding, if any. */
  readonly binding: ApprovalBinding | undefined;
  /** Version 3 round evidence; empty for versions 1 and 2. */
  readonly rounds: readonly RecordedRoundEvidence[];
}

/** Everything `decideRoundApproval` compares (supplied evidence). */
export interface RoundApprovalObservation {
  readonly run: RecordedRoundRun | undefined;
  /** Ids of every run of the task with a pending approval. */
  readonly pendingRunIdsForTask: readonly string[];
  readonly resolvedTaskPath: string;
  readonly noteTaskId: string;
  readonly noteTaskInputDigest: string;
  /** SHA-256 of `plan.canonical.json` now. */
  readonly planFileDigest: string;
  /** Whether the pending round's files verify against the recorded evidence. */
  readonly roundFiles: 'verified' | 'changed';
  /** The changes digest recomputed now; `undefined` when it cannot be observed. */
  readonly currentChangesDigest: string | undefined;
}

/** The version 3 `round_approved` event to record. Frozen. */
export interface RoundApprovalEvent {
  readonly type: 'round_approved';
  readonly round: number;
  readonly roundDigest: string;
  readonly changesDigest: string;
}

export type RoundArgsCheck =
  | { readonly ok: true; readonly args: CheckedRoundApprovalArgs }
  | { readonly ok: false; readonly code: RoundApprovalRefusal };

export type RoundApprovalDecision =
  | { readonly ok: true; readonly event: RoundApprovalEvent }
  | { readonly ok: false; readonly code: RoundApprovalRefusal };

/** Checks the four arguments before any lookup. */
export function checkRoundApprovalArgs(args: RoundApprovalArgs): RoundArgsCheck {
  if (!isRecord(args)) {
    return { ok: false, code: 'missing_argument' };
  }
  const { task, runId, round, roundDigest } = args;
  if (
    !isNonEmptyString(task) ||
    !isNonEmptyString(runId) ||
    !isNonEmptyString(round) ||
    !isNonEmptyString(roundDigest)
  ) {
    return { ok: false, code: 'missing_argument' };
  }
  if (notePathProblem(task) !== undefined) {
    return { ok: false, code: 'malformed_task_path' };
  }
  if (!RUN_ID.test(runId)) {
    return { ok: false, code: 'malformed_run_id' };
  }
  if (!ROUND.test(round) || Number(round) > MAX_REPAIR_ROUNDS) {
    return { ok: false, code: 'malformed_round' };
  }
  if (!DIGEST.test(roundDigest)) {
    return { ok: false, code: 'malformed_round_digest' };
  }
  return {
    ok: true,
    args: Object.freeze({ task, runId, round: Number(round), roundDigest }),
  };
}

/**
 * Decides an `approve-round` request against supplied evidence, in the order
 * of `ROUND_APPROVAL_REFUSALS` (see the module comment). Evidence is read only
 * after the arguments pass, each field once.
 */
export function decideRoundApproval(
  args: RoundApprovalArgs,
  observed: RoundApprovalObservation,
): RoundApprovalDecision {
  const checked = checkRoundApprovalArgs(args);
  if (!checked.ok) {
    return checked;
  }
  const { runId, round, roundDigest } = checked.args;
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
    roundFiles,
    currentChangesDigest,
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
    !isDigest(planFileDigest) ||
    (roundFiles !== 'verified' && roundFiles !== 'changed') ||
    (currentChangesDigest !== undefined && !isDigest(currentChangesDigest))
  ) {
    return refuse('invalid_evidence');
  }
  if (run.runId !== runId) {
    return refuse('run_record_mismatch');
  }
  const [pending, ...more] = run.pending;
  if (pending === undefined) {
    return refuse('no_pending_approval');
  }
  if (more.length > 0) {
    return refuse('multiple_pending_approvals');
  }
  if (pending.kind === 'plan') {
    return refuse('pending_approval_is_plan');
  }
  if (pending.round !== round) {
    return refuse('round_not_pending');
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
  const binding = run.binding;
  if (binding === undefined || binding.runId !== run.runId) {
    return refuse('approval_not_established');
  }
  const evidence = run.rounds.find((item) => item.round === round);
  if (evidence === undefined || evidence.approved) {
    return refuse('round_evidence_missing');
  }
  if (roundDigest !== evidence.roundDigest) {
    return refuse('round_digest_mismatch');
  }
  if (roundFiles !== 'verified') {
    return refuse('round_file_changed');
  }
  if (planFileDigest !== binding.planDigest) {
    return refuse('plan_file_changed');
  }
  if (noteTaskInputDigest !== binding.taskInputDigest) {
    return refuse('task_input_stale');
  }
  if (currentChangesDigest === undefined) {
    return refuse('changes_unobservable');
  }
  if (currentChangesDigest !== evidence.changesDigest) {
    return refuse('changes_stale');
  }
  return {
    ok: true,
    event: Object.freeze({
      type: 'round_approved',
      round,
      roundDigest: evidence.roundDigest,
      changesDigest: evidence.changesDigest,
    }),
  };
}

/** The `approve-round` evidence a verified run carries. */
export function recordedRoundRunFor(run: VerifiedRun): RecordedRoundRun {
  const pending = pendingApproval(run.position);
  return Object.freeze({
    runId: run.genesis.runId,
    taskId: run.genesis.taskId,
    taskPath: run.genesis.taskPath,
    baseCommit: run.genesis.baseCommit,
    pending: Object.freeze(pending === undefined ? [] : [pending]),
    binding: bindingFor(run),
    rounds: roundEvidenceFor(run),
  });
}

// ---------------------------------------------------------------------------
// Round authority
// ---------------------------------------------------------------------------

/** Current values when a round is about to run (supplied evidence). */
export interface RoundAuthorityEvidence {
  /** The note path resolved now. */
  readonly taskPath: string;
  /** Task-input digest recomputed from the note now. */
  readonly taskInputDigest: string;
  /** SHA-256 of `plan.canonical.json` now. */
  readonly planDigest: string;
  /** High-risk only: SHA-256 of `round-<n>.canonical.json` now. */
  readonly roundDigest?: string | undefined;
  /** High-risk only: the changes digest recomputed from the worktree now. */
  readonly changesDigest?: string | undefined;
}

export const ROUND_AUTHORITY_REFUSALS = Object.freeze([
  'invalid_evidence',
  'not_implementing',
  'approval_not_established',
  'approval_invalidated',
  'round_evidence_changed',
] as const);
export type RoundAuthorityRefusal = (typeof ROUND_AUTHORITY_REFUSALS)[number];

export type RoundAuthorityDecision =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: Exclude<RoundAuthorityRefusal, 'approval_invalidated'>;
    }
  | {
      readonly ok: false;
      readonly code: 'approval_invalidated';
      readonly changed: readonly InvalidationReason[];
    };

/**
 * Whether the round at `run`'s position may run now (see the module
 * comment). The run must be `implementing`; the plan-approval binding must
 * hold for the current note, plan file and pinned base commit; and for
 * `risk: high` the round needs a version 3 approval bound to its own
 * recorded evidence, with the round file and worktree unchanged since.
 */
export function checkRoundAuthority(
  run: VerifiedRun,
  current: RoundAuthorityEvidence,
): RoundAuthorityDecision {
  const version = eventSchemaVersionFor(run);
  if (!isRecord(current)) {
    return { ok: false, code: 'invalid_evidence' };
  }
  const { taskPath, taskInputDigest, planDigest, roundDigest, changesDigest } = current;
  const { state, round, risk } = run.position;
  if (state !== 'implementing') {
    return { ok: false, code: 'not_implementing' };
  }
  const start = checkRoundStart({
    runId: run.genesis.runId,
    binding: bindingFor(run),
    taskPath,
    taskInputDigest,
    planDigest,
    baseCommit: run.genesis.baseCommit,
  });
  if (!start.ok) {
    return start;
  }
  if (risk !== 'high') {
    return { ok: true };
  }
  if (version !== ROUND_EVENT_SCHEMA_VERSION) {
    // Versions 1 and 2: a replayed approval is ordering evidence only.
    return { ok: false, code: 'approval_not_established' };
  }
  const evidence = roundEvidenceFor(run).find((item) => item.round === round);
  if (evidence === undefined || !evidence.approved) {
    return { ok: false, code: 'approval_not_established' };
  }
  if (
    (roundDigest !== undefined && !isDigest(roundDigest)) ||
    (changesDigest !== undefined && !isDigest(changesDigest))
  ) {
    return { ok: false, code: 'invalid_evidence' };
  }
  if (roundDigest !== evidence.roundDigest || changesDigest !== evidence.changesDigest) {
    return { ok: false, code: 'round_evidence_changed' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function refuse(code: RoundApprovalRefusal): RoundApprovalDecision {
  return { ok: false, code };
}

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

function isTaskPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && notePathProblem(value) === undefined;
}

function isRound(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_REPAIR_ROUNDS
  );
}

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

function readPending(value: unknown): PendingApproval | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { kind, round } = value;
  if (kind === 'plan') {
    return Object.freeze({ kind });
  }
  return kind === 'round' && isRound(round) ? Object.freeze({ kind, round }) : undefined;
}

function readRoundEvidence(value: unknown): RecordedRoundEvidence | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { round, roundDigest, changesDigest, approved } = value;
  return isRound(round) &&
    isDigest(roundDigest) &&
    isDigest(changesDigest) &&
    typeof approved === 'boolean'
    ? Object.freeze({ round, roundDigest, changesDigest, approved })
    : undefined;
}

function readBinding(value: unknown): ApprovalBinding | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { runId, taskPath, taskInputDigest, planDigest, baseCommit } = value;
  return isRunId(runId) &&
    isTaskPath(taskPath) &&
    isDigest(taskInputDigest) &&
    isDigest(planDigest) &&
    isCommit(baseCommit)
    ? Object.freeze({ runId, taskPath, taskInputDigest, planDigest, baseCommit })
    : undefined;
}

/** A frozen copy of a well-formed recorded run, reading each field once. */
function readRecordedRun(value: unknown): RecordedRoundRun | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { runId, taskId, taskPath, baseCommit, pending, binding, rounds } = value;
  const pendingCopy = readList(pending, readPending);
  const roundsCopy = readList(rounds, readRoundEvidence);
  const bindingCopy = binding === undefined ? undefined : readBinding(binding);
  if (
    !isRunId(runId) ||
    !isTaskId(taskId) ||
    !isTaskPath(taskPath) ||
    !isCommit(baseCommit) ||
    pendingCopy === undefined ||
    roundsCopy === undefined ||
    (binding !== undefined && bindingCopy === undefined)
  ) {
    return undefined;
  }
  return Object.freeze({
    runId,
    taskId,
    taskPath,
    baseCommit,
    pending: pendingCopy,
    binding: bindingCopy,
    rounds: roundsCopy,
  });
}
