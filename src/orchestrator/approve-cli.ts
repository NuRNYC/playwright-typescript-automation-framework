/**
 * `orchestrate approve --task <note.md> --run-id <run_id> --plan-digest
 * <64-hex>` (ADR-0014 section 3, approval command; offline). Called by
 * `scripts/orchestrate.ts`, which supplies `HOME`, the user id, the working
 * directory, the repository root (from the entry point's own location, not
 * the working directory), the clock and the filesystem adapter; this module
 * reads no environment variable.
 *
 * Order of work (first failure wins; nothing is written before step 6):
 * 1. Strict syntax: exactly the three flags, each once, in any order, each
 *    as a separate flag token and value token. Then `checkApprovalArgs`, the
 *    approval service's own pure argument check. No filesystem access.
 * 2. `HOME` and the operator configuration, through `loadOperatorConfig`
 *    (the same reader and schema as `orchestrate validate`).
 * 3. The run-store root is the configuration file's parent directory (the
 *    store adds `runs/`). It is opened with `openRunStore`, which requires an
 *    existing real directory, owned by the caller, with no group or other
 *    bits. Nothing is created here.
 * 4. The resolved store root must not equal, contain or lie inside the
 *    resolved vault root.
 * 5. Likewise for the resolved repository root.
 * 6. `approvePlan` with its existing note and store dependencies.
 *
 * Exit status: 0 recorded, 2 usage, 3 refused (nothing recorded by this
 * command), 4 recorded with the final sync unconfirmed, 5 outcome unknown,
 * 6 lock release failed (unless the outcome is unknown, which keeps 5).
 * When the release fails, both the approval outcome and the release
 * failure are reported. Nothing is retried.
 *
 * Output is fixed text and fixed codes only: never a path, digest, run id,
 * task id or exception text.
 */
import { checkApprovalArgs, type ApprovalArgs, type ApprovalRefusal } from './approval-binding.ts';
import {
  approvePlan,
  type ApprovePlanDeps,
  type ApprovePlanOutcome,
  type ApprovePlanReport,
} from './approve-plan.ts';
import { isStrictDescendant } from './note-file.ts';
import {
  openRunStore,
  type ApprovalRecordCode,
  type RunStoreFs,
  type StoreRefusal,
} from './run-store.ts';
import { isCleanAbsolute, loadOperatorConfig, type LoadedConfig } from './validate-cli.ts';

export const APPROVE_USAGE =
  'usage: orchestrate approve --task <note.md> --run-id <run_id> --plan-digest <64-hex>';

export type ApproveExitCode = 0 | 2 | 3 | 4 | 5 | 6;

/** Refusals found by this command before the approval service runs. */
export type ApproveCliRefusal =
  | ApprovalRefusal
  | Extract<LoadedConfig, { readonly ok: false }>['code']
  | 'run-store-invalid'
  | 'vault-root-invalid'
  | 'repository-root-invalid'
  | 'run-store-overlaps-vault'
  | 'run-store-overlaps-repository';

export type ApproveService = (args: ApprovalArgs, deps: ApprovePlanDeps) => ApprovePlanReport;

export interface ApproveDeps {
  /** The caller's `HOME`, unvalidated; `undefined` when unset. */
  readonly home: string | undefined;
  readonly uid: number;
  /** Absolute working directory, for a relative `--task`. */
  readonly cwd: string;
  readonly fs: RunStoreFs;
  /** The running repository's root, from the entry point's location. */
  readonly repositoryRoot: string;
  /** The audit timestamp source, handed to the approval service. */
  readonly now: () => string;
  /** The approval service; `approvePlan` unless a test injects another. */
  readonly approve?: ApproveService;
}

export interface ApproveResult {
  readonly exitCode: ApproveExitCode;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

const FLAGS = Object.freeze({
  '--task': 'task',
  '--run-id': 'runId',
  '--plan-digest': 'planDigest',
} as const satisfies Record<string, keyof ApprovalArgs>);
type Flag = keyof typeof FLAGS;

/** Fixed output lines. */
export const APPROVE_LINES = Object.freeze({
  recorded: 'approval: recorded',
  syncUnconfirmed: 'approval: recorded-sync-unconfirmed',
  unknown: 'approval: outcome-unknown',
});

export function runApprove(argv: readonly string[], deps: ApproveDeps): ApproveResult {
  // 1. Syntax and the service's own argument check, before any file access.
  const parsed = parseApproveArgs(argv);
  if (parsed === undefined) {
    return usage();
  }
  const checked = checkApprovalArgs(parsed);
  if (!checked.ok) {
    return refused(checked.code);
  }

  // 2. HOME and the configuration.
  const config = loadOperatorConfig(deps.fs, deps.home, deps.uid);
  if (!config.ok) {
    return refused(config.code);
  }

  // 3. The existing, owner-only store root (the configuration's directory).
  const root = config.stateDir;
  const opened = openRunStore(deps.fs, root, deps.uid);
  if (!opened.ok) {
    return refused('run-store-invalid');
  }

  // 4 and 5. No overlap with the vault or the running repository.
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

  // 6. The approval service. Any exception from it may follow a write.
  const service = deps.approve ?? approvePlan;
  let report: ApprovePlanReport;
  try {
    report = service(checked.args, {
      fs: deps.fs,
      store: opened.value,
      config: config.value,
      uid: deps.uid,
      cwd: deps.cwd,
      now: deps.now,
    });
  } catch {
    return { exitCode: 5, stdout: [], stderr: [APPROVE_LINES.unknown] };
  }
  return renderReport(report);
}

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

/**
 * `approve` followed by exactly three `--flag value` pairs, each flag once,
 * in any order. Values are non-empty and do not start with `-`. Returns
 * `undefined` for anything else; the input is never echoed.
 */
export function parseApproveArgs(argv: readonly string[]): ApprovalArgs | undefined {
  if (argv.length !== 7 || argv[0] !== 'approve') {
    return undefined;
  }
  const out: { task?: string; runId?: string; planDigest?: string } = {};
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

// ---------------------------------------------------------------------------
// Roots
// ---------------------------------------------------------------------------

/** `realpath` of a clean absolute path, or `undefined`. */
export function resolveRoot(fs: RunStoreFs, path: string): string | undefined {
  if (!isCleanAbsolute(path)) {
    return undefined;
  }
  try {
    const real = fs.realpath(path);
    return isCleanAbsolute(real) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Equal, or one strictly inside the other, compared by component. */
export function overlaps(a: string, b: string): boolean {
  return a === b || isStrictDescendant(a, b) || isStrictDescendant(b, a);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/**
 * Maps the service's report to fixed output. Precedence: an unknown write
 * outcome (5), then a failed release (6), then the outcome itself (0, 4 or
 * 3). A failed release is always reported beside the outcome.
 */
export function renderReport(report: ApprovePlanReport): ApproveResult {
  const main = renderOutcome(report.outcome);
  if (report.release.kind !== 'release_failed') {
    return main;
  }
  const releaseLine = `lock-release-failed: ${report.release.refusal.code}`;
  return {
    exitCode: main.exitCode === 5 ? 5 : 6,
    stdout: main.stdout,
    stderr: [...main.stderr, releaseLine],
  };
}

function renderOutcome(outcome: ApprovePlanOutcome): ApproveResult {
  switch (outcome.kind) {
    case 'approved':
      return { exitCode: 0, stdout: [APPROVE_LINES.recorded], stderr: [] };
    case 'recorded_sync_unconfirmed':
      return { exitCode: 4, stdout: [APPROVE_LINES.syncUnconfirmed], stderr: [] };
    case 'append_unsettled':
      return outcome.code === 'outcome_unknown'
        ? { exitCode: 5, stdout: [], stderr: [APPROVE_LINES.unknown] }
        : refused(outcome.code);
    case 'store_refused':
      return refused(outcome.refusal.code);
    case 'refused':
    case 'note_refused':
    case 'plan_file_refused':
    case 'enumeration_refused':
      return refused(outcome.code);
  }
}

function usage(): ApproveResult {
  return { exitCode: 2, stdout: [], stderr: [APPROVE_USAGE] };
}

/** Every code printed after `refused: `; each is a fixed enumeration member. */
type RefusalLineCode =
  | ApproveCliRefusal
  | StoreRefusal['code']
  | Extract<
      ApprovePlanOutcome,
      { readonly kind: 'refused' | 'note_refused' | 'plan_file_refused' | 'enumeration_refused' }
    >['code']
  | Exclude<ApprovalRecordCode, 'outcome_unknown'>;

function refused(code: RefusalLineCode): ApproveResult {
  return { exitCode: 3, stdout: [], stderr: [`refused: ${code}`] };
}
