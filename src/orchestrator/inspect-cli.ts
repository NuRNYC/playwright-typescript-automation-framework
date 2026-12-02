/**
 * `orchestrate status --run-id <run_id>`, `orchestrate status --task
 * <note.md>`, `orchestrate show-plan --run-id <run_id>` and `orchestrate
 * show-round --run-id <run_id> --round <n>` (ADR-0014 sections 3 and 12;
 * offline, read-only inspection). Called by
 * `scripts/orchestrate.ts`, which supplies `HOME`, the user id, the working
 * directory, the repository root (from the entry point's own location) and
 * the filesystem adapter; this module reads no environment variable.
 *
 * Order of work (first failure wins):
 * 1. Strict syntax: exactly one of the four forms above, each a separate
 *    flag token and value token (`show-round` takes its two flags in either
 *    order). The run id must have the ADR form, the round must be a decimal
 *    0 to 2 without sign or leading zero, and the note path must pass the
 *    `validate` lexical checks. No filesystem access.
 * 2. `HOME` and the operator configuration, through `loadOperatorConfig`.
 * 3. The run-store root (the configuration's directory), opened with
 *    `openRunStore`: an existing, owner-only real directory. Nothing is
 *    created.
 * 4. The resolved store root must not equal, contain or lie inside the
 *    resolved vault root, nor the resolved repository root.
 * 5. For `--task`, the note is read through the same task-folder and
 *    task-note reader as `validate` and must pass `validateTaskNote`; only
 *    its `task_id` is used.
 * 6. The lock-free store inspection: `inspectRunById`, `inspectTaskRuns`,
 *    `inspectPlanById` or `inspectRoundById` (run-store.ts). `show-round`
 *    prints a round only after its instruction and evidence files verify
 *    against the `round_ready` evidence the record anchors (event schema
 *    version 3), and a second verified read shows the same anchor.
 *
 * Read-only: no lock is taken or inspected for ownership, and nothing is
 * created, written, synced, renamed or removed. Every result is a
 * diagnostic snapshot of what was observed, never decision evidence: only
 * `approve` decides, under the task lock. A change observed during the
 * snapshot is refused, not retried; a change made and undone between two
 * observations, a consistent rewrite of both record files, or a change
 * after the snapshot returns is not seen.
 *
 * Output. Results go to standard output only on success, all at once.
 * `status` prints fixed lifecycle fields and validated identifiers: never a
 * path, note text or plan text. `show-plan` prints the same header, the
 * verified digest, then the plan between fixed begin and end markers, each
 * content line prefixed with `| ` and every control, format or separator
 * character (and the backslash) escaped. Refusals go to standard error as
 * fixed codes, with no plan content, path, input echo or exception text.
 * `show-round` prints the run header, the round's digests and whether a
 * bound approval is recorded, then the instructions between fixed markers
 * with the same escaping: the plan form for round 0, the repair text for a
 * repair round. Unverified instructions are never printed.
 *
 * Exit status: 0 shown, 1 run record inconsistent (including a change
 * observed during the read, and a plan or round file that does not match
 * its record), 2 usage, 3 refused.
 */
import { resolveRoot, overlaps } from './approve-cli.ts';
import { readTaskNote, resolveTaskFolder } from './note-file.ts';
import type { Plan } from './plan.ts';
import { acceptPlanBytes } from './plan-json.ts';
import {
  inspectPlanById,
  inspectRoundById,
  inspectRunById,
  inspectTaskRuns,
  isRunId,
  openRunStore,
  type InspectionRefusal,
  type PlanInspection,
  type RoundInspection,
  type RoundReadRefusal,
  type RunInspection,
  type RunStore,
  type RunStoreFs,
} from './run-store.ts';
import { MAX_NOTE_BYTES, validateTaskNote } from './task-note.ts';
import {
  isCleanAbsolute,
  loadOperatorConfig,
  notePathProblem,
  type OperatorConfig,
} from './validate-cli.ts';

export const STATUS_USAGE = 'usage: orchestrate status (--run-id <run_id> | --task <note.md>)';
export const SHOW_PLAN_USAGE = 'usage: orchestrate show-plan --run-id <run_id>';
export const SHOW_ROUND_USAGE = 'usage: orchestrate show-round --run-id <run_id> --round <n>';

export const INSPECT_COMMANDS = Object.freeze(['status', 'show-plan', 'show-round'] as const);
export type InspectCommand = (typeof INSPECT_COMMANDS)[number];

export type InspectExitCode = 0 | 1 | 2 | 3;

export interface InspectDeps {
  /** The caller's `HOME`, unvalidated; `undefined` when unset. */
  readonly home: string | undefined;
  readonly uid: number;
  /** Absolute working directory, for a relative `--task`. */
  readonly cwd: string;
  /** Only its read-only operations and `readDirectory` are used. */
  readonly fs: RunStoreFs;
  /** The running repository's root, from the entry point's location. */
  readonly repositoryRoot: string;
}

export interface InspectResult {
  readonly exitCode: InspectExitCode;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

export type InspectRequest =
  | { readonly command: 'status'; readonly selector: 'run'; readonly runId: string }
  | { readonly command: 'status'; readonly selector: 'task'; readonly task: string }
  | { readonly command: 'show-plan'; readonly selector: 'run'; readonly runId: string }
  | {
      readonly command: 'show-round';
      readonly selector: 'run';
      readonly runId: string;
      /** Unchecked text; `runInspect` checks it before any file access. */
      readonly round: string;
    };

/** Fixed output lines. */
export const INSPECT_LINES = Object.freeze({
  snapshot: 'inspection: lock-free snapshot; diagnostic only, not approval evidence',
  planCheck: 'plan_check: file bytes match the recorded digest; canonical plan schema v1',
  planBegin: '--- begin plan content (untrusted text) ---',
  planEnd: '--- end plan content ---',
  roundCheck:
    'round_check: files match the recorded round evidence; canonical round instructions v1',
  roundBegin: '--- begin round instructions (untrusted text) ---',
  roundEnd: '--- end round instructions ---',
});

/** A round argument: 0, 1 or 2, decimal, without sign or leading zero. */
const ROUND_ARGUMENT = /^[0-2]$/;

export function isInspectCommand(value: string | undefined): value is InspectCommand {
  return value === 'status' || value === 'show-plan' || value === 'show-round';
}

export function runInspect(argv: readonly string[], deps: InspectDeps): InspectResult {
  // 1. Syntax, before any file access.
  const request = parseInspectArgs(argv);
  if (request === undefined) {
    return usage(
      argv[0] === 'show-plan'
        ? SHOW_PLAN_USAGE
        : argv[0] === 'show-round'
          ? SHOW_ROUND_USAGE
          : STATUS_USAGE,
    );
  }
  if (request.selector === 'run' && !isRunId(request.runId)) {
    return refused('malformed_run_id');
  }
  if (request.command === 'show-round' && !ROUND_ARGUMENT.test(request.round)) {
    return refused('malformed_round');
  }
  if (request.selector === 'task') {
    const problem = notePathProblem(request.task);
    if (problem !== undefined) {
      return refused(problem);
    }
  }

  // 2 to 4. Configuration, store root and overlap checks.
  const opened = openStore(deps);
  if (!opened.ok) {
    return refused(opened.code);
  }
  const { store, config } = opened;

  // 5 and 6.
  switch (request.command) {
    case 'show-plan': {
      const result = inspectPlanById(store, request.runId);
      return result.ok ? render(showPlanLines(result.value)) : fromRefusal(result);
    }
    case 'show-round': {
      const result = inspectRoundById(store, request.runId, Number(request.round));
      return result.ok ? render(showRoundLines(result.value)) : fromRoundRefusal(result);
    }
    case 'status': {
      if (request.selector === 'run') {
        const result = inspectRunById(store, request.runId);
        return result.ok
          ? render([INSPECT_LINES.snapshot, ...runLines(result.value)])
          : fromRefusal(result);
      }
      const note = noteTaskId(deps, config, request.task);
      if (!note.ok) {
        return refused(note.code);
      }
      const result = inspectTaskRuns(store, note.taskId);
      return result.ok ? render(taskLines(note.taskId, result.value)) : fromRefusal(result);
    }
  }
}

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

/**
 * `status --run-id <id>`, `status --task <note>` or `show-plan --run-id
 * <id>`: exactly three tokens, the value non-empty and not starting with
 * `-`. Returns `undefined` for anything else; the input is never echoed.
 */
export function parseInspectArgs(argv: readonly string[]): InspectRequest | undefined {
  if (argv.length === 5 && argv[0] === 'show-round') {
    return parseShowRound(argv);
  }
  if (argv.length !== 3) {
    return undefined;
  }
  const [command, flag, value = ''] = argv;
  if (value === '' || value.startsWith('-')) {
    return undefined;
  }
  if (command === 'status' && flag === '--run-id') {
    return Object.freeze({ command, selector: 'run', runId: value });
  }
  if (command === 'status' && flag === '--task') {
    return Object.freeze({ command, selector: 'task', task: value });
  }
  if (command === 'show-plan' && flag === '--run-id') {
    return Object.freeze({ command, selector: 'run', runId: value });
  }
  return undefined;
}

/** `show-round` with `--run-id` and `--round`, each once, in either order. */
function parseShowRound(argv: readonly string[]): InspectRequest | undefined {
  const values: { runId?: string; round?: string } = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1] ?? '';
    if (value === '' || value.startsWith('-')) {
      return undefined;
    }
    const key = flag === '--run-id' ? 'runId' : flag === '--round' ? 'round' : undefined;
    if (key === undefined || values[key] !== undefined) {
      return undefined;
    }
    values[key] = value;
  }
  const { runId, round } = values;
  return runId === undefined || round === undefined
    ? undefined
    : Object.freeze({ command: 'show-round', selector: 'run', runId, round });
}

// ---------------------------------------------------------------------------
// Store root and note
// ---------------------------------------------------------------------------

type PreludeCode =
  | Extract<ReturnType<typeof loadOperatorConfig>, { readonly ok: false }>['code']
  | 'run-store-invalid'
  | 'vault-root-invalid'
  | 'repository-root-invalid'
  | 'run-store-overlaps-vault'
  | 'run-store-overlaps-repository';

type Prelude =
  | { readonly ok: true; readonly store: RunStore; readonly config: OperatorConfig }
  | { readonly ok: false; readonly code: PreludeCode };

/** Steps 2 to 4, with the same checks and codes as `orchestrate approve`. */
function openStore(deps: InspectDeps): Prelude {
  const config = loadOperatorConfig(deps.fs, deps.home, deps.uid);
  if (!config.ok) {
    return { ok: false, code: config.code };
  }
  const root = config.stateDir;
  const opened = openRunStore(deps.fs, root, deps.uid);
  if (!opened.ok) {
    return { ok: false, code: 'run-store-invalid' };
  }
  const vault = resolveRoot(deps.fs, config.value.vaultRoot);
  if (vault === undefined) {
    return { ok: false, code: 'vault-root-invalid' };
  }
  if (overlaps(root, vault)) {
    return { ok: false, code: 'run-store-overlaps-vault' };
  }
  const repository = resolveRoot(deps.fs, deps.repositoryRoot);
  if (repository === undefined) {
    return { ok: false, code: 'repository-root-invalid' };
  }
  if (overlaps(root, repository)) {
    return { ok: false, code: 'run-store-overlaps-repository' };
  }
  return { ok: true, store: opened.value, config: config.value };
}

type NoteCode =
  | Extract<ReturnType<typeof resolveTaskFolder>, { readonly ok: false }>['code']
  | Extract<ReturnType<typeof readTaskNote>, { readonly ok: false }>['code']
  | 'note-invalid';

type NoteTaskId =
  { readonly ok: true; readonly taskId: string } | { readonly ok: false; readonly code: NoteCode };

/** The note's `task_id`, read and validated as `orchestrate validate` does. */
function noteTaskId(deps: InspectDeps, config: OperatorConfig, task: string): NoteTaskId {
  const folder = resolveTaskFolder(deps.fs, config.vaultRoot, config.taskFolder, deps.uid);
  if (!folder.ok) {
    return { ok: false, code: folder.code };
  }
  let notePath: string;
  if (task.startsWith('/')) {
    notePath = task;
  } else if (isCleanAbsolute(deps.cwd)) {
    notePath = deps.cwd === '/' ? `/${task}` : `${deps.cwd}/${task}`;
  } else {
    return { ok: false, code: 'outside-task-folder' };
  }
  const read = readTaskNote(deps.fs, folder.taskDir, notePath, MAX_NOTE_BYTES);
  if (!read.ok) {
    return { ok: false, code: read.code };
  }
  const result = validateTaskNote(read.bytes);
  if (!result.valid) {
    return { ok: false, code: 'note-invalid' };
  }
  return { ok: true, taskId: result.note.taskId };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

/** One run's fixed fields; identifiers and digests are validated forms. */
export function runLines(run: RunInspection, indent = ''): string[] {
  return [
    `${indent}task_id: ${run.taskId}`,
    `${indent}run_id: ${run.runId}`,
    `${indent}state: ${run.state}`,
    `${indent}round: ${String(run.round)}`,
    `${indent}risk: ${run.risk}`,
    `${indent}max_repair_rounds: ${String(run.maxRepairRounds)}`,
    `${indent}events: ${String(run.eventCount)}`,
    `${indent}plan_digest: ${run.planDigest ?? 'none'}`,
    `${indent}approved: ${run.approved ? 'yes' : 'no'}`,
  ];
}

export function taskLines(taskId: string, runs: readonly RunInspection[]): string[] {
  return [
    INSPECT_LINES.snapshot,
    `task_id: ${taskId}`,
    `runs: ${String(runs.length)}`,
    ...runs.flatMap((run) => [`run:`, ...runLines(run, '  ').slice(1)]),
  ];
}

/** The verified plan, rendered from the validated value only. */
export function showPlanLines(inspection: PlanInspection): string[] {
  const { run, plan, planDigest } = inspection;
  return [
    INSPECT_LINES.snapshot,
    `task_id: ${run.taskId}`,
    `run_id: ${run.runId}`,
    `state: ${run.state}`,
    `approved: ${run.approved ? 'yes' : 'no'}`,
    `plan_digest: ${planDigest}`,
    INSPECT_LINES.planCheck,
    INSPECT_LINES.planBegin,
    ...planLines(plan),
    INSPECT_LINES.planEnd,
  ];
}

/** A verified round, rendered from verified values only. */
export function showRoundLines(inspection: RoundInspection): string[] {
  const { run, artifacts } = inspection;
  return [
    INSPECT_LINES.snapshot,
    `task_id: ${run.taskId}`,
    `run_id: ${run.runId}`,
    `state: ${run.state}`,
    `risk: ${run.risk}`,
    `round: ${String(artifacts.round)}`,
    `kind: ${artifacts.kind}`,
    `round_digest: ${artifacts.roundDigest}`,
    `changes_digest: ${artifacts.changesDigest}`,
    `plan_digest: ${artifacts.planDigest}`,
    `task_input_digest: ${artifacts.taskInputDigest}`,
    `previous_round_digest: ${artifacts.previousRoundDigest ?? 'none'}`,
    `round_approved: ${artifacts.approved ? 'yes' : 'no'}`,
    INSPECT_LINES.roundCheck,
    INSPECT_LINES.roundBegin,
    ...roundInstructionLines(artifacts.kind, artifacts.instructions),
    INSPECT_LINES.roundEnd,
  ];
}

/** Round 0 in the plan form; a repair round as escaped text lines. */
function roundInstructionLines(kind: 'plan' | 'repair', text: string): string[] {
  if (kind === 'plan') {
    const accepted = acceptPlanBytes(new TextEncoder().encode(text));
    if (accepted.ok) {
      return planLines(accepted.plan);
    }
  }
  return textLines(text, '');
}

function planLines(plan: Plan): string[] {
  return [
    `plan_schema_version: ${String(plan.plan_schema_version)}`,
    'summary:',
    ...textLines(plan.summary, '  '),
    `steps: ${String(plan.steps.length)}`,
    ...plan.steps.flatMap((step, i) => [
      `  step ${String(i + 1)} title:`,
      ...textLines(step.title, '    '),
      `  step ${String(i + 1)} detail:`,
      ...textLines(step.detail, '    '),
    ]),
    `intended_paths: ${String(plan.intended_paths.length)}`,
    ...plan.intended_paths.flatMap((path) => textLines(path, '  ')),
    `behaviour_change: ${plan.behaviour_change ? 'true' : 'false'}`,
    `acceptance_checks: ${String(plan.acceptance_checks.length)}`,
    ...plan.acceptance_checks.flatMap((check, i) => [
      `  check ${String(i + 1)}:`,
      ...textLines(check, '    '),
    ]),
    `open_questions: ${String(plan.open_questions.length)}`,
    ...plan.open_questions.flatMap((question, i) => [
      `  question ${String(i + 1)}:`,
      ...textLines(question, '    '),
    ]),
  ];
}

/**
 * Untrusted text as content lines: split at LF, each line prefixed with
 * `| ` so that it cannot pass for a header or marker.
 */
export function textLines(text: string, indent: string): string[] {
  const lines = text.split('\n');
  return lines.map((line) => (line === '' ? `${indent}|` : `${indent}| ${escape(line)}`));
}

/** The backslash and every control, format, separator, private-use or surrogate code point. */
const DISPLAY_ESCAPED = /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu;

/**
 * Escapes each `DISPLAY_ESCAPED` code point: the backslash as `\\`, any
 * other as `\u{HEX}`. Validation already rejects most of them; this is a
 * second, display-side guard.
 */
export function escape(text: string): string {
  return text.replace(DISPLAY_ESCAPED, escapeOne);
}

function escapeOne(c: string): string {
  return c === '\\' ? '\\\\' : `\\u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`;
}

function render(stdout: readonly string[]): InspectResult {
  return { exitCode: 0, stdout, stderr: [] };
}

function usage(line: string): InspectResult {
  return { exitCode: 2, stdout: [], stderr: [line] };
}

type RefusalLineCode =
  | 'malformed_run_id'
  | 'malformed_round'
  | 'round_not_recorded'
  | 'round_file_missing'
  | 'round_file_unsafe'
  | NonNullable<ReturnType<typeof notePathProblem>>
  | PreludeCode
  | NoteCode
  | Exclude<InspectionRefusal['code'], 'run_record_inconsistent'>;

function refused(code: RefusalLineCode, reason?: string): InspectResult {
  return {
    exitCode: 3,
    stdout: [],
    stderr: [reason === undefined ? `refused: ${code}` : `refused: ${code}: ${reason}`],
  };
}

/**
 * Round refusals: round files that do not verify against the anchored
 * evidence are an inconsistent record (exit 1); the rest as `fromRefusal`.
 */
function fromRoundRefusal(refusal: InspectionRefusal | RoundReadRefusal): InspectResult {
  if (refusal.code === 'round_artifacts_invalid') {
    return { exitCode: 1, stdout: [], stderr: [`inconsistent: round_${refusal.reason}`] };
  }
  if (refusal.code === 'round_file_unsafe') {
    return refused(refusal.code, refusal.reason);
  }
  if (refusal.code === 'round_not_recorded' || refusal.code === 'round_file_missing') {
    return refused(refusal.code);
  }
  // Every round-specific code is handled above.
  return fromRefusal(refusal as InspectionRefusal);
}

/** Store refusals: an inconsistent record is exit 1; everything else exit 3. */
function fromRefusal(refusal: InspectionRefusal): InspectResult {
  if (refusal.code === 'run_record_inconsistent') {
    return { exitCode: 1, stdout: [], stderr: [`inconsistent: ${refusal.reason}`] };
  }
  return 'reason' in refusal ? refused(refusal.code, refusal.reason) : refused(refusal.code);
}
