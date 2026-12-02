/**
 * `orchestrate plan-request --task <note.md>` and `orchestrate plan --task
 * <note.md> --base-commit <40-hex> --request-sha256 <64-hex>` (ADR-0014
 * Phase 2). Called by `scripts/orchestrate.ts`, which supplies `HOME`, the
 * user id, the working directory, the repository root, the clock, the
 * run-id source, the Keychain credential source and the HTTPS transport;
 * this module reads no environment variable.
 *
 * Both commands check their syntax before any file access, then load the
 * operator configuration, open the existing owner-only run-store root (the
 * configuration's directory) and refuse any overlap of that root with the
 * vault or the repository, exactly as `approve` does.
 *
 * `plan-request` makes no credential lookup and no network call and writes
 * nothing. It prints the destination, the model and limits, the request's
 * byte length and SHA-256, and the request body (canonical JSON, one line)
 * between fixed markers: byte for byte when it holds no control, format,
 * separator, private-use or surrogate code point, and display-escaped (and
 * labelled so) otherwise. That is the input the operator reviews and
 * approves by its SHA-256, which covers the body only: the destination is
 * the configuration's validated `planning.endpoint`, printed on its own line
 * and used unchanged by `plan`.
 *
 * `plan` takes `--expected-endpoint <url>`: the destination shown by
 * `plan-request`. It must be one of the two allowed Responses URLs and
 * equal the configured `planning.endpoint`; otherwise `plan` refuses
 * (`expected_endpoint_missing`, `expected_endpoint_invalid`,
 * `expected_endpoint_mismatch`) before any credential lookup, store write or
 * network I/O, and the checked value is the one the request is sent to.
 *
 * `plan` runs `planTask` (plan-command.ts) and ends with one
 * `probe-verdict:` line. Exit status: 0 probe passed (plan recorded with
 * reported usage within `max_output_tokens`, and a complete, clean, saved
 * credential search; the run awaits plan approval), 2 usage, 3 refused
 * before any outbound attempt (including a budget refusal, which is
 * recorded and pauses the run), 4 an attempt was made and no plan was
 * recorded, 5 the credential search is incomplete, unsaved or found the key,
 * or the outcome is unknown, 6 a plan was recorded but its usage is missing,
 * malformed or over `max_output_tokens`.
 */
import { overlaps, resolveRoot } from './approve-cli.ts';
import { escape } from './inspect-cli.ts';
import {
  checkCredentialAbsence,
  planTask,
  previewPlanRequest,
  type PlanArgs,
  type PlanDeps,
} from './plan-command.ts';
import { openRunStore, type RunStore, type RunStoreFs } from './run-store.ts';
import { loadOperatorConfig, type OperatorConfig } from './validate-cli.ts';

export const PLAN_USAGE =
  'usage: orchestrate plan --task <note.md> --base-commit <40-hex> --request-sha256 <64-hex> --expected-endpoint <url>';
export const PLAN_REQUEST_USAGE = 'usage: orchestrate plan-request --task <note.md>';
export const CREDENTIAL_CHECK_USAGE =
  'usage: orchestrate credential-check --task <note.md> --run-id <run_id>';

export const PLAN_LINES = Object.freeze({
  requestBegin: '--- begin request body (exact bytes; canonical JSON) ---',
  requestEnd: '--- end request body ---',
});

export interface PlanCliDeps extends Omit<PlanDeps, 'store' | 'config'> {
  /** The caller's `HOME`, unvalidated. */
  readonly home: string | undefined;
  readonly repositoryRoot: string;
}

export interface PlanCliResult {
  readonly exitCode: 0 | 2 | 3 | 4 | 5 | 6;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}

const PLAN_FLAGS = Object.freeze({
  '--task': 'task',
  '--base-commit': 'baseCommit',
  '--request-sha256': 'requestSha256',
  '--expected-endpoint': 'expectedEndpoint',
} as const);
type PlanFlag = keyof typeof PLAN_FLAGS;

/**
 * `plan` with `--flag value` pairs, each at most once, in any order: the
 * first three always, and `--expected-endpoint`, which `planTask` requires
 * (a command without it is refused as `expected_endpoint_missing`, so the
 * pre-0108 form gets a specific diagnostic rather than the usage line).
 */
export function parsePlanArgs(argv: readonly string[]): PlanArgs | undefined {
  if ((argv.length !== 7 && argv.length !== 9) || argv[0] !== 'plan') {
    return undefined;
  }
  const out: {
    task?: string;
    baseCommit?: string;
    requestSha256?: string;
    expectedEndpoint?: string;
  } = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i] ?? '';
    const value = argv[i + 1] ?? '';
    if (!Object.hasOwn(PLAN_FLAGS, flag)) {
      return undefined;
    }
    const key = PLAN_FLAGS[flag as PlanFlag];
    if (out[key] !== undefined || value === '' || value.startsWith('-')) {
      return undefined;
    }
    out[key] = value;
  }
  if (out.task === undefined || out.baseCommit === undefined || out.requestSha256 === undefined) {
    return undefined;
  }
  return Object.freeze(out);
}

/** `orchestrate plan` (see the module comment). */
export async function runPlan(argv: readonly string[], deps: PlanCliDeps): Promise<PlanCliResult> {
  const parsed = parsePlanArgs(argv);
  if (parsed === undefined) {
    return { exitCode: 2, stdout: [], stderr: [PLAN_USAGE] };
  }
  const opened = openStoreFor(deps);
  if (!opened.ok) {
    return { exitCode: 3, stdout: [], stderr: [`refused: ${opened.code}`] };
  }
  let report;
  try {
    report = await planTask(parsed, {
      fs: deps.fs,
      store: opened.store,
      config: opened.config,
      uid: deps.uid,
      cwd: deps.cwd,
      now: deps.now,
      newRunId: deps.newRunId,
      credentials: deps.credentials,
      transport: deps.transport,
    });
  } catch {
    return { exitCode: 5, stdout: [], stderr: ['plan: outcome-unknown'] };
  }
  return report.exitCode === 0
    ? { exitCode: 0, stdout: report.lines, stderr: [] }
    : { exitCode: report.exitCode, stdout: [], stderr: report.lines };
}

/** `orchestrate plan-request` (see the module comment). */
export function runPlanRequest(
  argv: readonly string[],
  deps: Pick<PlanCliDeps, 'home' | 'uid' | 'cwd' | 'fs' | 'repositoryRoot'>,
): PlanCliResult {
  if (argv.length !== 3 || argv[0] !== 'plan-request' || argv[1] !== '--task') {
    return { exitCode: 2, stdout: [], stderr: [PLAN_REQUEST_USAGE] };
  }
  const task = argv[2] ?? '';
  if (task === '' || task.startsWith('-')) {
    return { exitCode: 2, stdout: [], stderr: [PLAN_REQUEST_USAGE] };
  }
  const opened = openStoreFor(deps);
  if (!opened.ok) {
    return { exitCode: 3, stdout: [], stderr: [`refused: ${opened.code}`] };
  }
  const preview = previewPlanRequest(task, {
    fs: deps.fs,
    config: opened.config,
    uid: deps.uid,
    cwd: deps.cwd,
  });
  if (!preview.ok) {
    return { exitCode: 3, stdout: [], stderr: [`refused: ${preview.code}`] };
  }
  const { request, config, taskId } = preview;
  // Canonical JSON never holds a raw control character; a format, separator,
  // private-use or surrogate code point from the note would be escaped for
  // display, and the output says so.
  const text = new TextDecoder().decode(request.bytes);
  const exact = !UNSAFE_DISPLAY.test(text);
  return {
    exitCode: 0,
    stdout: [
      `task_id: ${taskId}`,
      `destination: POST ${config.endpoint}`,
      `model: ${config.model}`,
      `max_output_tokens: ${String(config.maxOutputTokens)}`,
      `max_input_bytes: ${String(config.maxInputBytes)}`,
      `max_attempts: ${String(config.maxAttempts)}`,
      `timeout_ms: ${String(config.timeoutMs)}`,
      'store: false; tools: none; structured output: orchestrator_plan_v1 (strict)',
      `request_bytes: ${String(request.bytes.length)}`,
      `request_sha256: ${request.sha256}`,
      'request_sha256_covers: the request body only (not the destination or the headers)',
      exact
        ? 'request_body_display: exact (the line below is the request bytes)'
        : 'request_body_display: escaped (the SHA-256 is over the exact bytes)',
      PLAN_LINES.requestBegin,
      exact ? text : escape(text),
      PLAN_LINES.requestEnd,
    ],
    stderr: [],
  };
}

/** Code points `escape` would rewrite, other than the backslash. */
const UNSAFE_DISPLAY = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;

/**
 * `orchestrate credential-check --task <note.md> --run-id <run_id>`: the
 * independent key search after a probe (`checkCredentialAbsence`). Exit
 * status: 0 the key was looked up and is absent, 2 usage, 3 refused (a
 * failed lookup included: nothing was searched), 5 incomplete or found.
 */
export function runCredentialCheck(
  argv: readonly string[],
  deps: Pick<PlanCliDeps, 'home' | 'uid' | 'cwd' | 'fs' | 'repositoryRoot' | 'credentials'>,
): PlanCliResult {
  if (argv.length !== 5 || argv[0] !== 'credential-check') {
    return { exitCode: 2, stdout: [], stderr: [CREDENTIAL_CHECK_USAGE] };
  }
  const values: { task?: string; runId?: string } = {};
  for (let i = 1; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1] ?? '';
    const key = flag === '--task' ? 'task' : flag === '--run-id' ? 'runId' : undefined;
    if (key === undefined || values[key] !== undefined || value === '' || value.startsWith('-')) {
      return { exitCode: 2, stdout: [], stderr: [CREDENTIAL_CHECK_USAGE] };
    }
    values[key] = value;
  }
  const opened = openStoreFor(deps);
  if (!opened.ok) {
    return { exitCode: 3, stdout: [], stderr: [`credential-check: refused (${opened.code})`] };
  }
  const report = checkCredentialAbsence(values, {
    fs: deps.fs,
    store: opened.store,
    config: opened.config,
    uid: deps.uid,
    cwd: deps.cwd,
    credentials: deps.credentials,
  });
  return report.exitCode === 0
    ? { exitCode: 0, stdout: report.lines, stderr: [] }
    : { exitCode: report.exitCode, stdout: [], stderr: report.lines };
}

type OpenedStore =
  | { readonly ok: true; readonly store: RunStore; readonly config: OperatorConfig }
  | { readonly ok: false; readonly code: string };

/** The configuration, store root and overlap checks shared with `approve`. */
function openStoreFor(deps: {
  readonly home: string | undefined;
  readonly uid: number;
  readonly fs: RunStoreFs;
  readonly repositoryRoot: string;
}): OpenedStore {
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
