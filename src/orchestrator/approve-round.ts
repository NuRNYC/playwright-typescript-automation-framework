/**
 * Offline high-risk round approval (ADR-0014 section 3, high-risk round
 * gate): the `approve-round` service and command. It records one version 3
 * `round_approved` event through the run store, or refuses with a fixed
 * code. No resume, no child process, no model call.
 *
 * Service order of work (first failure wins; nothing is written before 9):
 * 1. `checkRoundApprovalArgs`, before any file access.
 * 2. The note, resolved and validated as `approve` does; its `task_id` names
 *    the lock.
 * 3. The task lock.
 * 4. Under the lock, the note again; the task id and resolved path must be
 *    unchanged (`note_changed`). The task-input digest comes from this read.
 * 5. `listTaskRuns`: every run of the task, verified, or a refusal.
 * 6. Pending approvals of every run compete, as for `approve`.
 * 7. `readRoundForDecision` verifies the pending round's files against the
 *    evidence the record anchors, and `readPlanFileDigest` hashes the plan
 *    file now. A failed file read counts as changed files or a changed plan.
 * 8. `decideRoundApproval` decides. The current changes evidence is observed
 *    only when every earlier check passes, through the injected
 *    `observeChanges`, and its digest is recomputed with
 *    `computeChangesDigest`; an observer that refuses or throws is
 *    `changes_unobservable`.
 * 9. One timestamp; `recordRoundApproval` appends the frozen event only
 *    while the run still has the anchor read in step 5.
 * 10. The lock is released in `finally`; a release failure is reported next
 *     to the primary outcome.
 *
 * Command (`runApproveRound`): strict syntax (exactly the four flags, each
 * once), then the same configuration, store root and overlap checks as
 * `approve`, then the service. Exit status and output follow `approve`: 0
 * recorded, 2 usage, 3 refused, 4 recorded with the final sync unconfirmed,
 * 5 outcome unknown, 6 lock release failed. Output is fixed text and fixed
 * codes only.
 */
import { pendingApproval } from './lifecycle.ts';
import { overlaps, resolveRoot } from './approve-cli.ts';
import { readNote, type NoteRefusalCode, type ReleaseOutcome } from './approve-plan.ts';
import { computeChangesDigest } from './round-evidence.ts';
import {
  checkRoundApprovalArgs,
  decideRoundApproval,
  recordedRoundRunFor,
  type RoundApprovalArgs,
  type RoundApprovalEvent,
  type RoundApprovalObservation,
  type RoundApprovalRefusal,
} from './round-approval.ts';
import type { VerifiedRun } from './run-record.ts';
import {
  acquireTaskLock,
  listTaskRuns,
  openRunStore,
  readPlanFileDigest,
  readRoundForDecision,
  recordRoundApproval,
  releaseTaskLock,
  type ApprovalRecordCode,
  type RunStore,
  type RunStoreFs,
  type StoreRefusal,
  type TaskLock,
  type TaskRunCode,
} from './run-store.ts';
import { loadOperatorConfig, type LoadedConfig, type OperatorConfig } from './validate-cli.ts';

/** Current worktree changes evidence, for the changes digest. */
export type ChangesObservation =
  | { readonly ok: true; readonly inventory: unknown; readonly diff: Uint8Array }
  | { readonly ok: false };

/** Observes the run's worktree now. Phase 1 has no worktree integration. */
export type ObserveChanges = (run: {
  readonly taskId: string;
  readonly runId: string;
  readonly round: number;
}) => ChangesObservation;

export interface ApproveRoundDeps {
  readonly fs: RunStoreFs;
  readonly store: RunStore;
  readonly config: OperatorConfig;
  readonly uid: number;
  readonly cwd: string;
  readonly now: () => string;
  readonly observeChanges: ObserveChanges;
}

export type ApproveRoundOutcome =
  | { readonly kind: 'approved'; readonly run: VerifiedRun; readonly event: RoundApprovalEvent }
  | {
      readonly kind: 'recorded_sync_unconfirmed';
      readonly run: VerifiedRun;
      readonly event: RoundApprovalEvent;
    }
  | { readonly kind: 'refused'; readonly code: RoundApprovalRefusal }
  | { readonly kind: 'note_refused'; readonly code: NoteRefusalCode }
  | { readonly kind: 'store_refused'; readonly refusal: StoreRefusal }
  | { readonly kind: 'enumeration_refused'; readonly code: TaskRunCode }
  | { readonly kind: 'append_unsettled'; readonly code: ApprovalRecordCode };

export interface ApproveRoundReport {
  readonly outcome: ApproveRoundOutcome;
  readonly release: ReleaseOutcome;
}

/** Runs the offline round approval (see the module comment). */
export function approveRound(args: RoundApprovalArgs, deps: ApproveRoundDeps): ApproveRoundReport {
  const checked = checkRoundApprovalArgs(args);
  if (!checked.ok) {
    return unlocked({ kind: 'refused', code: checked.code });
  }
  const first = readNote(deps, checked.args.task);
  if (!first.ok) {
    return unlocked({ kind: 'note_refused', code: first.code });
  }
  const acquired = acquireTaskLock(deps.store, first.taskId);
  if (!acquired.ok) {
    return unlocked({ kind: 'store_refused', refusal: acquired });
  }
  const lock = acquired.value;
  let outcome: ApproveRoundOutcome;
  let release: ReleaseOutcome;
  try {
    outcome = underLock(lock, args, checked.args, first, deps);
  } finally {
    const released = releaseTaskLock(lock);
    release = released.ok ? { kind: 'released' } : { kind: 'release_failed', refusal: released };
  }
  return Object.freeze({ outcome: Object.freeze(outcome), release: Object.freeze(release) });
}

function underLock(
  lock: TaskLock,
  args: RoundApprovalArgs,
  request: { readonly task: string; readonly runId: string; readonly round: number },
  first: { readonly taskId: string; readonly notePath: string },
  deps: ApproveRoundDeps,
): ApproveRoundOutcome {
  const note = readNote(deps, request.task);
  if (!note.ok) {
    return { kind: 'note_refused', code: note.code };
  }
  if (note.taskId !== first.taskId || note.notePath !== first.notePath) {
    return { kind: 'note_refused', code: 'note_changed' };
  }
  const listed = listTaskRuns(lock);
  if (!listed.ok) {
    return isTaskRunCode(listed.code)
      ? { kind: 'enumeration_refused', code: listed.code }
      : { kind: 'store_refused', refusal: listed as StoreRefusal };
  }
  const runs = listed.value;
  const target = runs.find((run) => run.genesis.runId === request.runId);
  if (target === undefined) {
    return { kind: 'refused', code: 'unknown_run' };
  }
  const pendingRunIdsForTask = runs
    .filter((run) => pendingApproval(run.position) !== undefined)
    .map((run) => run.genesis.runId);
  const recorded = recordedRoundRunFor(target);

  // The round files and the plan file as they are now.
  const roundRead = readRoundForDecision(lock, request.runId, request.round);
  if (!roundRead.ok && isLockOrStoreFailure(roundRead.code)) {
    return { kind: 'store_refused', refusal: roundRead as StoreRefusal };
  }
  const planFile = readPlanFileDigest(lock, request.runId);
  if (!planFile.ok && isLockOrStoreFailure(planFile.code)) {
    return { kind: 'store_refused', refusal: planFile as StoreRefusal };
  }
  const unchangedFiles =
    roundRead.ok && sameRun(roundRead.value.run, target) ? 'verified' : 'changed';
  // An unreadable plan file can never equal the bound digest.
  const planFileDigest = planFile.ok ? planFile.value.digest : '0'.repeat(64);
  const observation = (currentChangesDigest: string | undefined): RoundApprovalObservation => ({
    run: recorded,
    pendingRunIdsForTask,
    resolvedTaskPath: note.notePath,
    noteTaskId: note.taskId,
    noteTaskInputDigest: note.taskInputDigest,
    planFileDigest,
    roundFiles: unchangedFiles,
    currentChangesDigest,
  });

  // Changes are observed only once every earlier check passes.
  let decision = decideRoundApproval(args, observation(undefined));
  if (!decision.ok && decision.code === 'changes_unobservable') {
    decision = decideRoundApproval(args, observation(currentChangesDigest(deps, target, request)));
  }
  if (!decision.ok) {
    return { kind: 'refused', code: decision.code };
  }
  const { event } = decision;
  const at = deps.now();
  const written = recordRoundApproval(lock, target, event, at);
  if (!written.ok) {
    return isApprovalRecordCode(written.code)
      ? { kind: 'append_unsettled', code: written.code }
      : { kind: 'store_refused', refusal: written as StoreRefusal };
  }
  return written.value.kind === 'recorded'
    ? { kind: 'approved', run: written.value.run, event }
    : { kind: 'recorded_sync_unconfirmed', run: written.value.run, event };
}

/** The changes digest of the run's worktree now, or `undefined`. */
function currentChangesDigest(
  deps: ApproveRoundDeps,
  run: VerifiedRun,
  request: { readonly round: number },
): string | undefined {
  let observed: ChangesObservation;
  try {
    observed = deps.observeChanges(
      Object.freeze({
        taskId: run.genesis.taskId,
        runId: run.genesis.runId,
        round: request.round,
      }),
    );
  } catch {
    return undefined;
  }
  if (typeof observed !== 'object' || observed === null || observed.ok !== true) {
    return undefined;
  }
  const digest = computeChangesDigest(observed.inventory, observed.diff);
  return digest.ok ? digest.value.digest : undefined;
}

function sameRun(a: VerifiedRun, b: VerifiedRun): boolean {
  return a.anchor.seq === b.anchor.seq && a.anchor.hash === b.anchor.hash;
}

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------

export const APPROVE_ROUND_USAGE =
  'usage: orchestrate approve-round --task <note.md> --run-id <run_id> --round <n> --round-digest <64-hex>';

/** Fixed output lines. */
export const APPROVE_ROUND_LINES = Object.freeze({
  recorded: 'round-approval: recorded',
  syncUnconfirmed: 'round-approval: recorded-sync-unconfirmed',
  unknown: 'round-approval: outcome-unknown',
});

export type ApproveRoundService = (
  args: RoundApprovalArgs,
  deps: ApproveRoundDeps,
) => ApproveRoundReport;

export interface ApproveRoundCliDeps {
  readonly home: string | undefined;
  readonly uid: number;
  readonly cwd: string;
  readonly fs: RunStoreFs;
  readonly repositoryRoot: string;
  readonly now: () => string;
  readonly observeChanges: ObserveChanges;
  /** The service; `approveRound` unless a test injects another. */
  readonly approve?: ApproveRoundService;
}

export interface ApproveRoundResult {
  readonly exitCode: 0 | 2 | 3 | 4 | 5 | 6;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

const FLAGS = Object.freeze({
  '--task': 'task',
  '--run-id': 'runId',
  '--round': 'round',
  '--round-digest': 'roundDigest',
} as const satisfies Record<string, keyof RoundApprovalArgs>);
type Flag = keyof typeof FLAGS;

/** `approve-round` with exactly four `--flag value` pairs, each once. */
export function parseApproveRoundArgs(argv: readonly string[]): RoundApprovalArgs | undefined {
  if (argv.length !== 9 || argv[0] !== 'approve-round') {
    return undefined;
  }
  const out: { task?: string; runId?: string; round?: string; roundDigest?: string } = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? '';
    const value = argv[i + 1] ?? '';
    if (!Object.hasOwn(FLAGS, flag)) {
      return undefined;
    }
    const key = FLAGS[flag as Flag];
    if (out[key] !== undefined || value === '' || value.startsWith('-')) {
      return undefined;
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

export function runApproveRound(
  argv: readonly string[],
  deps: ApproveRoundCliDeps,
): ApproveRoundResult {
  const parsed = parseApproveRoundArgs(argv);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: [], stderr: [APPROVE_ROUND_USAGE] };
  }
  const checked = checkRoundApprovalArgs(parsed);
  if (!checked.ok) {
    return refused(checked.code);
  }
  const config = loadOperatorConfig(deps.fs, deps.home, deps.uid);
  if (!config.ok) {
    return refused(config.code);
  }
  const root = config.stateDir;
  const opened = openRunStore(deps.fs, root, deps.uid);
  if (!opened.ok) {
    return refused('run-store-invalid');
  }
  const vault = resolveRoot(deps.fs, config.value.vaultRoot);
  if (vault === undefined) {
    return refused('vault-root-invalid');
  }
  if (overlaps(root, vault)) {
    return refused('run-store-overlaps-vault');
  }
  const repository = resolveRoot(deps.fs, deps.repositoryRoot);
  if (repository === undefined) {
    return refused('repository-root-invalid');
  }
  if (overlaps(root, repository)) {
    return refused('run-store-overlaps-repository');
  }
  const service = deps.approve ?? approveRound;
  let report: ApproveRoundReport;
  try {
    report = service(parsed, {
      fs: deps.fs,
      store: opened.value,
      config: config.value,
      uid: deps.uid,
      cwd: deps.cwd,
      now: deps.now,
      observeChanges: deps.observeChanges,
    });
  } catch {
    return { exitCode: 5, stdout: [], stderr: [APPROVE_ROUND_LINES.unknown] };
  }
  return renderRoundReport(report);
}

/** Maps a report to fixed output with `approve`'s precedence. */
export function renderRoundReport(report: ApproveRoundReport): ApproveRoundResult {
  const main = renderOutcome(report.outcome);
  if (report.release.kind !== 'release_failed') {
    return main;
  }
  return {
    exitCode: main.exitCode === 5 ? 5 : 6,
    stdout: main.stdout,
    stderr: [...main.stderr, `lock-release-failed: ${report.release.refusal.code}`],
  };
}

function renderOutcome(outcome: ApproveRoundOutcome): ApproveRoundResult {
  switch (outcome.kind) {
    case 'approved':
      return { exitCode: 0, stdout: [APPROVE_ROUND_LINES.recorded], stderr: [] };
    case 'recorded_sync_unconfirmed':
      return { exitCode: 4, stdout: [APPROVE_ROUND_LINES.syncUnconfirmed], stderr: [] };
    case 'append_unsettled':
      return outcome.code === 'outcome_unknown'
        ? { exitCode: 5, stdout: [], stderr: [APPROVE_ROUND_LINES.unknown] }
        : refused(outcome.code);
    case 'store_refused':
      return refused(outcome.refusal.code);
    case 'refused':
    case 'note_refused':
    case 'enumeration_refused':
      return refused(outcome.code);
  }
}

type RefusalLineCode =
  | RoundApprovalRefusal
  | NoteRefusalCode
  | TaskRunCode
  | StoreRefusal['code']
  | Exclude<ApprovalRecordCode, 'outcome_unknown'>
  | Extract<LoadedConfig, { readonly ok: false }>['code']
  | 'run-store-invalid'
  | 'vault-root-invalid'
  | 'repository-root-invalid'
  | 'run-store-overlaps-vault'
  | 'run-store-overlaps-repository';

function refused(code: RefusalLineCode): ApproveRoundResult {
  return { exitCode: 3, stdout: [], stderr: [`refused: ${code}`] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function unlocked(outcome: ApproveRoundOutcome): ApproveRoundReport {
  return Object.freeze({
    outcome: Object.freeze(outcome),
    release: Object.freeze({ kind: 'not_acquired' as const }),
  });
}

function isTaskRunCode(code: string): code is TaskRunCode {
  return (
    code === 'too_many_entries' ||
    code === 'read_budget_exceeded' ||
    code === 'unexpected_entry' ||
    code === 'inventory_changed'
  );
}

/** Store failures that end the command rather than count as changed files. */
function isLockOrStoreFailure(code: string): boolean {
  return (
    code === 'lock_lost' ||
    code === 'store_invalid' ||
    code === 'invalid_id' ||
    code === 'run_missing' ||
    code === 'run_record_inconsistent'
  );
}

function isApprovalRecordCode(code: string): code is ApprovalRecordCode {
  return code === 'anchor_moved' || code === 'not_recorded' || code === 'outcome_unknown';
}
