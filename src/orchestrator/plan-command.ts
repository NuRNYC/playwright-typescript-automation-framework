/**
 * The operator-invoked planning path (ADR-0014 sections 3, 5, 8 and 13,
 * Phase 2): `orchestrate plan-request --task <note>` previews the exact
 * request, and `orchestrate plan --task <note> --base-commit <40-hex>
 * --request-sha256 <64-hex>` makes the planning call for one task note.
 * Library level: the credential source, the transport, the clock and the
 * run-id source are injected. This module reads no environment variable,
 * runs no process and opens no network connection itself.
 *
 * `plan` order of work (the first failure wins):
 * 1. Arguments, before any file access: `--task` (the `validate` path
 *    rules), `--base-commit` (40 lowercase hex), `--request-sha256` (64
 *    lowercase hex). The base commit is supplied by the operator: Phase 2
 *    has no worktree and runs no Git command.
 * 2. The `planning` configuration section (`parsePlanningConfig`).
 * 3. The note, read and validated as `validate` does; its human `status`
 *    must be `ready`.
 * 4. The request bytes (`buildPlanRequest`) from the canonical task input.
 *    Their SHA-256 must equal `--request-sha256`, the hash of the request
 *    the operator reviewed with `plan-request`; any other request is
 *    `request_not_approved`. A request over `maxInputBytes` is refused here
 *    (`input_over_limit`), before a run exists.
 * 5. The credential, from the injected source, once. A failure refuses
 *    with its fixed code; no run is created and nothing is sent.
 * 6. The outbound scan (`guardOutbound`, C1-C4 with the key): a finding
 *    refuses; nothing is created or sent.
 * 7. Under the task lock: a new version 3 run is created in `planning`, and
 *    the request bytes are written as `plan-request.json`.
 * 8. Attempts, at most `maxAttempts` (the first live probe uses 1). Before
 *    each one, the ledger replayed from the run reserves the worst case; a
 *    refusal is recorded as `budget_refused` with its paired
 *    `budget_paused`, the run waits for the human in `paused_for_human`,
 *    and nothing is sent. A granted reservation is recorded as
 *    `budget_reserved`, then the transport sends the request once with the
 *    per-call timeout. The response body is scanned and written as
 *    `plan-response-<n>.json` (a withheld marker in its place on a finding),
 *    and the attempt is settled from the reported usage (`budget_settled`:
 *    reported usage reconciled, or the full reservation kept when usage is
 *    missing or malformed). Only HTTP 429, 500, 502, 503 and 504 are
 *    retried, each with a new reservation; a timeout or transport failure
 *    is not.
 * 9. The plan text is parsed and validated strictly (`acceptPlanText`), its
 *    `intended_paths` checked against the note (`checkPlanScope`), its
 *    canonical bytes scanned, then published with `publishPlan`, which
 *    records `plan_ready` with the matching digest: the run waits for the
 *    human in `awaiting_plan_approval`. A refused plan publishes nothing,
 *    and the run stays in `planning` with its budget settled.
 * 10. The credential search (ADR-0014 section 13, Phase 2): every file of
 *    the run directory, the note's bytes and the command's own output lines
 *    are searched for the exact key bytes (C1). The result, counts and
 *    names only, is written as `credential-search.json`.
 * 11. The lock is released. Output is fixed lines with validated values:
 *    run id, digests, codes, token counts and micro-USD figures; never the
 *    key, note text, plan text or provider text.
 */
import type { BudgetLedger, OpenAiReservationContext } from './budget-ledger.ts';
import { reserveOpenAi, settleOpenAi } from './budget-ledger.ts';
import {
  OPENAI_REFUSAL_EVIDENCE,
  type BudgetRecord,
  type OpenAiInputs,
  type OpenAiRefusalDetail,
} from './budget-record.ts';
import { canonicalize } from './canonical-json.ts';
import { guardOutbound, redactArtifact, scanArtifact } from './credential-scan.ts';
import { readTaskNote, resolveTaskFolder } from './note-file.ts';
import type { CredentialSource, OpenAiKey } from './openai-credential.ts';
import {
  buildPlanRequest,
  interpretPlanResponse,
  isResponsesEndpoint,
  type PlanRequest,
  type PlanResponse,
  type ReportedUsage,
  type ResponsesEndpoint,
  type TransportOutcome,
} from './openai-plan-adapter.ts';
import { acceptPlanText } from './plan-json.ts';
import { checkPlanScope } from './plan-scope.ts';
import {
  openAiBudgetConfigFor,
  parsePlanningConfig,
  type PlanningConfig,
} from './planning-config.ts';
import { budgetEvidenceFor, type VerifiedRun } from './run-record.ts';
import {
  acquireTaskLock,
  appendBudgetEvent,
  appendEvent,
  createRun,
  publishPlan,
  readRunFilesForSearch,
  readRunForDecision,
  releaseTaskLock,
  writeRunArtifact,
  type RunStore,
  type RunStoreFs,
  type TaskLock,
} from './run-store.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { MAX_NOTE_BYTES, validateTaskNote, type TaskNote } from './task-note.ts';
import { isCleanAbsolute, notePathProblem, type OperatorConfig } from './validate-cli.ts';

/** One request the transport sends. Holds the key in a header; never logged. */
export interface TransportRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly timeoutMs: number;
}

/** Sends one request; resolves to its outcome, never rejects on purpose. */
export type Transport = (request: TransportRequest) => Promise<TransportOutcome>;

export interface PlanDeps {
  readonly fs: RunStoreFs;
  readonly store: RunStore;
  readonly config: OperatorConfig;
  readonly uid: number;
  readonly cwd: string;
  /** `YYYY-MM-DDTHH:MM:SSZ`: event times and the ledger clock. */
  readonly now: () => string;
  /** A new run id in the ADR form. */
  readonly newRunId: () => string;
  readonly credentials: CredentialSource;
  readonly transport: Transport;
}

export interface PlanArgs {
  readonly task?: string | undefined;
  readonly baseCommit?: string | undefined;
  readonly requestSha256?: string | undefined;
  /**
   * The destination the operator reviewed in `plan-request` output. It must
   * be one of `RESPONSES_ENDPOINTS` and equal this invocation's configured
   * `planning.endpoint`; `request_sha256` covers the body only, so this
   * binds the destination separately.
   */
  readonly expectedEndpoint?: string | undefined;
}

export const PLAN_REFUSALS = Object.freeze([
  'missing_argument',
  'malformed_task_path',
  'malformed_base_commit',
  'malformed_request_sha256',
  'expected_endpoint_missing',
  'expected_endpoint_invalid',
  'planning_config_missing',
  'planning_config_invalid',
  'expected_endpoint_mismatch',
  'note_unreadable',
  'note_invalid',
  'note_not_ready',
  'request_not_approved',
  'input_over_limit',
  'credential_missing',
  'credential_unavailable',
  'credential_invalid',
  'request_scan_refused',
  'store_refused',
  'run_not_created',
] as const);
export type PlanRefusal = (typeof PLAN_REFUSALS)[number];

/** Why an attempted planning call produced no plan. */
export const PLAN_FAILURES = Object.freeze([
  'provider_timeout',
  'provider_unreachable',
  'provider_http_error',
  'provider_output_malformed',
  'plan_invalid',
  'plan_out_of_scope',
  'plan_scan_refused',
  'plan_not_recorded',
] as const);
export type PlanFailure = (typeof PLAN_FAILURES)[number];

/** One attempt, as reported: codes and numbers only. */
export interface AttemptSummary {
  readonly attempt: number;
  readonly result: string;
  readonly reservedMicroUsd: string;
  readonly committedMicroUsd: string;
  readonly usageStatus: 'reported' | 'missing' | 'malformed';
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly maxOutputTokens: number;
}

export type PlanOutcome =
  | { readonly kind: 'refused'; readonly code: PlanRefusal }
  | {
      readonly kind: 'budget_refused';
      readonly runId: string;
      readonly reason: string;
      readonly detail: string;
      readonly attempts: readonly AttemptSummary[];
    }
  | {
      readonly kind: 'plan_recorded';
      readonly runId: string;
      readonly planDigest: string;
      readonly attempts: readonly AttemptSummary[];
    }
  | {
      readonly kind: 'attempt_failed';
      readonly runId: string;
      readonly code: PlanFailure;
      readonly attempts: readonly AttemptSummary[];
    };

export interface CredentialSearch {
  readonly files: readonly { readonly name: string; readonly findings: number }[];
  readonly noteFindings: number;
  readonly outputFindings: number;
  /** False when the run files could not all be read: the search is partial. */
  readonly complete: boolean;
  /** Whether `credential-search.json` was written and read back. */
  readonly saved: boolean;
}

/**
 * Why a probe run does not pass (ADR-0014 section 13, Phase 2), in a fixed
 * order. A probe passes only with none of them: a recorded plan, reported
 * and well-formed usage for the attempt that produced it, output tokens at
 * or below the approved `max_output_tokens`, and a complete, clean and saved
 * credential search. A validated plan alone never passes.
 */
export const PROBE_FAILURES = Object.freeze([
  'plan_not_recorded',
  'usage_missing',
  'usage_malformed',
  'output_tokens_over_limit',
  'credential_search_incomplete',
  'credential_found',
  'credential_search_unsaved',
] as const);
export type ProbeFailure = (typeof PROBE_FAILURES)[number];

export interface ProbeVerdict {
  readonly pass: boolean;
  readonly failures: readonly ProbeFailure[];
}

export interface PlanReport {
  readonly outcome: PlanOutcome;
  /** Present when a run was created and the search ran. */
  readonly search: CredentialSearch | undefined;
  readonly verdict: ProbeVerdict;
  readonly lines: readonly string[];
  /**
   * 0 probe passed; 3 refused before any outbound attempt (a recorded
   * budget refusal included); 4 attempted without a recorded plan; 5 the
   * credential search is incomplete, unsaved or found the key, or the
   * outcome is unknown; 6 a plan was recorded but its usage evidence fails.
   */
  readonly exitCode: 0 | 2 | 3 | 4 | 5 | 6;
}

const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;

// ---------------------------------------------------------------------------
// plan-request: the exact request, for review
// ---------------------------------------------------------------------------

export type RequestPreview =
  | {
      readonly ok: true;
      readonly request: PlanRequest;
      readonly config: PlanningConfig;
      readonly taskId: string;
    }
  | { readonly ok: false; readonly code: PlanRefusal };

/** Steps 2 to 4 of `plan` without the approval check: the request to review. */
export function previewPlanRequest(
  task: string,
  deps: Pick<PlanDeps, 'fs' | 'config' | 'uid' | 'cwd'>,
): RequestPreview {
  if (typeof task !== 'string' || task === '') {
    return { ok: false, code: 'missing_argument' };
  }
  if (notePathProblem(task) !== undefined) {
    return { ok: false, code: 'malformed_task_path' };
  }
  const planning = parsePlanningConfig(deps.config.planning);
  if (!planning.ok) {
    return { ok: false, code: planning.code };
  }
  const note = readReadyNote(deps, task);
  if (!note.ok) {
    return note;
  }
  const request = buildPlanRequest({
    model: planning.value.model,
    maxOutputTokens: planning.value.maxOutputTokens,
    taskInput: note.taskInput,
  });
  return { ok: true, request, config: planning.value, taskId: note.note.taskId };
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

/** Runs the planning path (see the module comment). Never throws on purpose. */
export async function planTask(args: PlanArgs, deps: PlanDeps): Promise<PlanReport> {
  const checked = checkPlanArgs(args);
  if (!checked.ok) {
    return refused(checked.code);
  }
  const planning = parsePlanningConfig(deps.config.planning);
  if (!planning.ok) {
    return refused(planning.code);
  }
  const config = planning.value;
  // The reviewed destination must be the one this invocation would use;
  // nothing has been read from the Keychain, written or sent yet.
  if (config.endpoint !== checked.expectedEndpoint) {
    return refused('expected_endpoint_mismatch');
  }
  const destination = checked.expectedEndpoint;
  const note = readReadyNote(deps, checked.task);
  if (!note.ok) {
    return refused(note.code);
  }
  const request = buildPlanRequest({
    model: config.model,
    maxOutputTokens: config.maxOutputTokens,
    taskInput: note.taskInput,
  });
  if (request.sha256 !== checked.requestSha256) {
    return refused('request_not_approved');
  }
  if (request.bytes.length > config.maxInputBytes) {
    return refused('input_over_limit');
  }
  let credential: ReturnType<CredentialSource>;
  try {
    credential = deps.credentials();
  } catch {
    return refused('credential_unavailable');
  }
  if (!credential.ok) {
    return refused(credential.code);
  }
  const key = credential.key;
  const outbound = guardOutbound('plan-request.json', request.bytes, { key: key.scanBytes() });
  if (!outbound.send) {
    return refused('request_scan_refused');
  }

  const lock = acquireTaskLock(deps.store, note.note.taskId);
  if (!lock.ok) {
    return refused('store_refused');
  }
  let outcome: PlanOutcome;
  let search: CredentialSearch | undefined;
  try {
    const created = createRun(
      lock.value,
      {
        runId: deps.newRunId(),
        taskId: note.note.taskId,
        taskPath: note.notePath,
        taskInputDigest: note.taskInputDigest,
        baseCommit: checked.baseCommit,
        risk: note.note.risk,
        maxRepairRounds: note.note.maxRepairRounds,
      },
      deps.now(),
      { eventSchemaVersion: 3 },
    );
    if (!created.ok) {
      return refused('run_not_created');
    }
    const runId = created.value.genesis.runId;
    outcome = await attemptAndPublish(
      lock.value,
      runId,
      request,
      destination,
      note.note,
      config,
      key,
      deps,
    );
    const lines = renderOutcome(outcome);
    const found = credentialSearch(lock.value, runId, key, note.bytes, lines);
    let saved = false;
    if (found.complete) {
      // Counts and names only; written even when the search found the key.
      const evidence = canonicalize({
        check: 'C1',
        files: found.files.map((file) => ({ findings: file.findings, name: file.name })),
        note_findings: found.noteFindings,
        output_findings: found.outputFindings,
        run_id: runId,
        searched_at: deps.now(),
      });
      saved =
        evidence.ok &&
        writeRunArtifact(lock.value, runId, 'credential-search.json', evidence.document.bytes()).ok;
    }
    search = { ...found, saved };
  } catch {
    // A failure after the run exists: the record is the evidence.
    return {
      outcome: { kind: 'refused', code: 'store_refused' },
      search: undefined,
      verdict: Object.freeze({
        pass: false,
        failures: Object.freeze(['plan_not_recorded'] as const),
      }),
      lines: ['plan: outcome-unknown'],
      exitCode: 5,
    };
  } finally {
    releaseTaskLock(lock.value);
  }
  return finish(outcome, search);
}

async function attemptAndPublish(
  lock: TaskLock,
  runId: string,
  request: PlanRequest,
  destination: ResponsesEndpoint,
  note: TaskNote,
  config: PlanningConfig,
  key: OpenAiKey,
  deps: PlanDeps,
): Promise<PlanOutcome> {
  // The exact bytes to be sent are on disk before any attempt.
  if (!writeRunArtifact(lock, runId, 'plan-request.json', request.bytes).ok) {
    throw new Error('request artifact not written');
  }
  const attempts: AttemptSummary[] = [];
  let last: PlanResponse | undefined;
  for (let n = 1; n <= config.maxAttempts; n++) {
    const run = current(lock, runId);
    const ledger = ledgerOf(run);
    const attemptId = `plan-${String(n)}`;
    const clock = deps.now();
    const context: OpenAiReservationContext = Object.freeze({
      now: clock,
      config: openAiBudgetConfigFor(config),
      prices: config.prices,
    });
    const reserveRequest = Object.freeze({
      attemptId,
      callType: 'plan' as const,
      model: config.model,
      inputBytes: request.bytes.length,
      features: Object.freeze([]),
    });
    const reserved = reserveOpenAi(ledger, reserveRequest, context);
    if (!reserved.ok) {
      if (reserved.kind === 'error') {
        throw new Error('ledger error');
      }
      const detail = reserved.detail as OpenAiRefusalDetail;
      const evidence = OPENAI_REFUSAL_EVIDENCE[detail];
      const inputs =
        evidence === 'recomputed_from_inputs' ? inputsFor(config, clock, request) : null;
      record(
        lock,
        runId,
        {
          type: 'budget_refused',
          provider: 'openai',
          attemptId,
          callType: 'plan',
          reason: reserved.reason,
          detail,
          evidence,
          inputs,
        },
        deps.now(),
      );
      appendOrThrow(lock, runId, { type: 'budget_paused', reason: reserved.reason }, deps.now());
      return {
        kind: 'budget_refused',
        runId,
        reason: reserved.reason,
        detail,
        attempts: Object.freeze(attempts),
      };
    }
    const inputs = inputsFor(config, clock, request);
    if (inputs === null) {
      throw new Error('reservation without a complete price entry');
    }
    record(
      lock,
      runId,
      {
        type: 'budget_reserved',
        provider: 'openai',
        attemptId,
        callType: 'plan',
        inputs,
        estimatedInputTokens: reserved.attempt.estimatedInputTokens,
        reserved: reserved.attempt.reserved,
      },
      deps.now(),
    );
    let outcome: TransportOutcome;
    try {
      outcome = await deps.transport(
        Object.freeze({
          url: destination,
          headers: Object.freeze({
            authorization: key.authorizationHeader(),
            'content-type': 'application/json',
          }),
          body: request.bytes,
          timeoutMs: config.timeoutMs,
        }),
      );
    } catch {
      outcome = { kind: 'transport_failed' };
    }
    last = interpretPlanResponse(outcome);
    const usage: ReportedUsage = 'usage' in last ? last.usage : undefined;
    const settled = settleOpenAi(reserved.ledger, attemptId, usage);
    if (!settled.ok) {
      throw new Error('settlement refused');
    }
    const { settlement } = settled;
    record(
      lock,
      runId,
      {
        type: 'budget_settled',
        provider: 'openai',
        attemptId,
        usageStatus: settlement.usageStatus,
        reportedUsage: settlement.usage,
        committed: settlement.committed,
        exceededEstimate: settlement.exceededEstimate,
      },
      deps.now(),
    );
    // The response, scanned first; a flagged body is replaced by its marker.
    if (outcome.kind === 'response') {
      const name = `plan-response-${String(n)}.json`;
      const redacted = redactArtifact(name, outcome.body, { key: key.scanBytes() });
      const bytes =
        redacted.status === 'clean' ? outcome.body : new TextEncoder().encode(redacted.marker);
      writeRunArtifact(lock, runId, name, bytes);
    }
    attempts.push(
      Object.freeze({
        attempt: n,
        result: resultCode(last),
        reservedMicroUsd: reserved.attempt.reserved.toString(),
        committedMicroUsd: settlement.committed.toString(),
        usageStatus: settlement.usageStatus,
        inputTokens: settlement.usage?.inputTokens ?? null,
        outputTokens: settlement.usage?.outputTokens ?? null,
        maxOutputTokens: config.maxOutputTokens,
      }),
    );
    if (!(last.kind === 'http_error' && last.retryable)) {
      break;
    }
  }
  const done = Object.freeze(attempts);
  if (last === undefined || last.kind !== 'plan_text') {
    return { kind: 'attempt_failed', runId, code: failureCode(last), attempts: done };
  }
  const accepted = acceptPlanText(last.text);
  if (!accepted.ok) {
    return { kind: 'attempt_failed', runId, code: 'plan_invalid', attempts: done };
  }
  if (!checkPlanScope(note, accepted.plan).ok) {
    return { kind: 'attempt_failed', runId, code: 'plan_out_of_scope', attempts: done };
  }
  const scan = scanArtifact('plan.canonical.json', accepted.document.bytes(), {
    key: key.scanBytes(),
  });
  if (!scan.clean) {
    return { kind: 'attempt_failed', runId, code: 'plan_scan_refused', attempts: done };
  }
  const published = publishPlan(lock, current(lock, runId), accepted.plan, deps.now());
  if (!published.ok) {
    return { kind: 'attempt_failed', runId, code: 'plan_not_recorded', attempts: done };
  }
  return {
    kind: 'plan_recorded',
    runId,
    planDigest: published.value.planDigest,
    attempts: done,
  };
}

/** The ledger inputs of a reservation: `null` when the price entry is incomplete. */
function inputsFor(
  config: PlanningConfig,
  clock: string,
  request: PlanRequest,
): OpenAiInputs | null {
  const price = config.prices.get(config.model);
  if (
    price?.takenAt === undefined ||
    price.input === undefined ||
    price.cachedInput === undefined ||
    price.output === undefined
  ) {
    return null;
  }
  return Object.freeze({
    model: config.model,
    clock,
    priceTakenAt: price.takenAt,
    rates: Object.freeze({
      input: price.input,
      cachedInput: price.cachedInput,
      output: price.output,
    }),
    bytesPerToken: config.bytesPerToken,
    maxPriceAgeSeconds: config.maxPriceAgeSeconds,
    inputBytes: request.bytes.length,
    maxInputBytes: config.maxInputBytes,
    maxOutputTokens: config.maxOutputTokens,
    allowance: config.allowance,
  });
}

function current(lock: TaskLock, runId: string): VerifiedRun {
  const read = readRunForDecision(lock, runId);
  if (!read.ok) {
    throw new Error('run unreadable');
  }
  return read.value;
}

function ledgerOf(run: VerifiedRun): BudgetLedger {
  const evidence = budgetEvidenceFor(run);
  if (evidence === undefined) {
    throw new Error('run has no budget ledger');
  }
  return evidence.ledger;
}

/** Appends one budget event on the run's fresh verified read; a refusal throws. */
function record(lock: TaskLock, runId: string, budgetRecord: BudgetRecord, at: string): void {
  const basis = current(lock, runId);
  const result = appendBudgetEvent(lock, basis, { type: 'budget', record: budgetRecord }, at);
  if (!result.ok) {
    throw new Error('budget event refused');
  }
}

function appendOrThrow(
  lock: TaskLock,
  runId: string,
  event: Parameters<typeof appendEvent>[2],
  at: string,
): void {
  const result = appendEvent(lock, runId, event, at);
  if (!result.ok) {
    throw new Error('event refused');
  }
}

function resultCode(response: PlanResponse): string {
  switch (response.kind) {
    case 'plan_text':
      return 'plan_text';
    case 'malformed':
      return 'malformed';
    case 'http_error':
      return `http_${String(response.status)}`;
    case 'timeout':
      return 'timeout';
    case 'transport_failed':
      return 'transport_failed';
  }
}

function failureCode(response: PlanResponse | undefined): PlanFailure {
  switch (response?.kind) {
    case 'timeout':
      return 'provider_timeout';
    case 'transport_failed':
    case undefined:
      return 'provider_unreachable';
    case 'http_error':
      return 'provider_http_error';
    default:
      return 'provider_output_malformed';
  }
}

// ---------------------------------------------------------------------------
// Credential search (ADR-0014 section 13, Phase 2)
// ---------------------------------------------------------------------------

function credentialSearch(
  lock: TaskLock,
  runId: string,
  key: OpenAiKey,
  noteBytes: Uint8Array,
  lines: readonly string[],
): Omit<CredentialSearch, 'saved'> {
  const options = { key: key.scanBytes() };
  const c1 = (label: string, bytes: Uint8Array): number =>
    scanArtifact(label, bytes, options).findings.filter((finding) => finding.check === 'C1').length;
  const files = readRunFilesForSearch(lock, runId);
  const output = new TextEncoder().encode(lines.join('\n'));
  if (!files.ok) {
    return {
      files: [],
      noteFindings: c1('note.md', noteBytes),
      outputFindings: c1('output.txt', output),
      complete: false,
    };
  }
  return {
    files: files.value.map((file) => ({ name: file.name, findings: c1(file.name, file.bytes) })),
    noteFindings: c1('note.md', noteBytes),
    outputFindings: c1('output.txt', output),
    complete: true,
  };
}

// ---------------------------------------------------------------------------
// credential-check: an independent, later search
// ---------------------------------------------------------------------------

export interface CredentialCheckReport {
  readonly lines: readonly string[];
  /** 0 key looked up and absent; 3 refused (the lookup failed: nothing searched); 5 incomplete or found. */
  readonly exitCode: 0 | 2 | 3 | 5;
}

/**
 * `orchestrate credential-check --task <note> --run-id <run_id>`: looks the
 * key up again and searches the run's files and the note for its exact
 * bytes (C1), in a separate process from `plan`. A failed lookup is a
 * refusal (`lookup failed`, nothing searched), never an "absent" result, so
 * a missing or unreadable credential cannot pass for a clean search. An
 * unreadable or changing run directory is `incomplete`. Output is counts and
 * fixed codes only.
 */
export function checkCredentialAbsence(
  args: { readonly task?: string | undefined; readonly runId?: string | undefined },
  deps: Pick<PlanDeps, 'fs' | 'store' | 'config' | 'uid' | 'cwd' | 'credentials'>,
): CredentialCheckReport {
  const { task, runId } = args;
  if (typeof task !== 'string' || notePathProblem(task) !== undefined) {
    return { lines: ['credential-check: refused (malformed_task_path)'], exitCode: 3 };
  }
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) {
    return { lines: ['credential-check: refused (malformed_run_id)'], exitCode: 3 };
  }
  const note = readValidNote(deps, task);
  if (!note.ok) {
    return { lines: [`credential-check: refused (${note.code})`], exitCode: 3 };
  }
  let credential: ReturnType<CredentialSource>;
  try {
    credential = deps.credentials();
  } catch {
    credential = { ok: false, code: 'credential_unavailable' };
  }
  if (!credential.ok) {
    return {
      lines: [`credential-check: lookup failed (${credential.code}); nothing searched`],
      exitCode: 3,
    };
  }
  const key = credential.key;
  const lock = acquireTaskLock(deps.store, note.taskId);
  if (!lock.ok) {
    return { lines: [`credential-check: incomplete (${lock.code})`], exitCode: 5 };
  }
  try {
    const files = readRunFilesForSearch(lock.value, runId);
    if (!files.ok) {
      return { lines: [`credential-check: incomplete (${files.code})`], exitCode: 5 };
    }
    const options = { key: key.scanBytes() };
    const c1 = (label: string, bytes: Uint8Array): number =>
      scanArtifact(label, bytes, options).findings.filter((finding) => finding.check === 'C1')
        .length;
    const found =
      files.value.reduce((sum, file) => sum + c1(file.name, file.bytes), 0) +
      c1('note.md', note.bytes);
    return found > 0
      ? { lines: [`credential-check: FOUND in ${String(found)} place(s)`], exitCode: 5 }
      : {
          lines: [
            `credential-check: absent (key looked up; ${String(files.value.length)} run files and the note searched)`,
          ],
          exitCode: 0,
        };
  } catch {
    return { lines: ['credential-check: incomplete (unreadable)'], exitCode: 5 };
  } finally {
    releaseTaskLock(lock.value);
  }
}

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

/** The note, read and validated as `validate` does; any human status. */
function readValidNote(
  deps: Pick<PlanDeps, 'fs' | 'config' | 'uid' | 'cwd'>,
  task: string,
):
  | { readonly ok: true; readonly taskId: string; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: 'note_unreadable' | 'note_invalid' } {
  const folder = resolveTaskFolder(
    deps.fs,
    deps.config.vaultRoot,
    deps.config.taskFolder,
    deps.uid,
  );
  if (!folder.ok) {
    return { ok: false, code: 'note_unreadable' };
  }
  const notePath = task.startsWith('/')
    ? task
    : isCleanAbsolute(deps.cwd)
      ? `${deps.cwd === '/' ? '' : deps.cwd}/${task}`
      : undefined;
  if (notePath === undefined) {
    return { ok: false, code: 'note_unreadable' };
  }
  const read = readTaskNote(deps.fs, folder.taskDir, notePath, MAX_NOTE_BYTES);
  if (!read.ok) {
    return { ok: false, code: 'note_unreadable' };
  }
  const result = validateTaskNote(read.bytes);
  return result.valid
    ? { ok: true, taskId: result.note.taskId, bytes: read.bytes }
    : { ok: false, code: 'note_invalid' };
}

// ---------------------------------------------------------------------------
// Arguments and the note
// ---------------------------------------------------------------------------

type CheckedArgs =
  | {
      readonly ok: true;
      readonly task: string;
      readonly baseCommit: string;
      readonly requestSha256: string;
      readonly expectedEndpoint: ResponsesEndpoint;
    }
  | { readonly ok: false; readonly code: PlanRefusal };

function checkPlanArgs(args: PlanArgs): CheckedArgs {
  if (typeof args !== 'object' || args === null) {
    return { ok: false, code: 'missing_argument' };
  }
  const { task, baseCommit, requestSha256, expectedEndpoint } = args;
  if (
    typeof task !== 'string' ||
    task === '' ||
    typeof baseCommit !== 'string' ||
    baseCommit === '' ||
    typeof requestSha256 !== 'string' ||
    requestSha256 === ''
  ) {
    return { ok: false, code: 'missing_argument' };
  }
  if (notePathProblem(task) !== undefined) {
    return { ok: false, code: 'malformed_task_path' };
  }
  if (!COMMIT.test(baseCommit)) {
    return { ok: false, code: 'malformed_base_commit' };
  }
  if (!DIGEST.test(requestSha256)) {
    return { ok: false, code: 'malformed_request_sha256' };
  }
  if (expectedEndpoint === undefined || expectedEndpoint === '') {
    return { ok: false, code: 'expected_endpoint_missing' };
  }
  if (!isResponsesEndpoint(expectedEndpoint)) {
    return { ok: false, code: 'expected_endpoint_invalid' };
  }
  return { ok: true, task, baseCommit, requestSha256, expectedEndpoint };
}

type ReadyNote =
  | {
      readonly ok: true;
      readonly note: TaskNote;
      readonly notePath: string;
      readonly bytes: Uint8Array;
      readonly taskInput: string;
      readonly taskInputDigest: string;
    }
  | { readonly ok: false; readonly code: PlanRefusal };

/** The note, read and validated as `validate` does; `status: ready` required. */
function readReadyNote(
  deps: Pick<PlanDeps, 'fs' | 'config' | 'uid' | 'cwd'>,
  task: string,
): ReadyNote {
  const folder = resolveTaskFolder(
    deps.fs,
    deps.config.vaultRoot,
    deps.config.taskFolder,
    deps.uid,
  );
  if (!folder.ok) {
    return { ok: false, code: 'note_unreadable' };
  }
  let notePath: string;
  if (task.startsWith('/')) {
    notePath = task;
  } else if (isCleanAbsolute(deps.cwd)) {
    notePath = deps.cwd === '/' ? `/${task}` : `${deps.cwd}/${task}`;
  } else {
    return { ok: false, code: 'note_unreadable' };
  }
  const read = readTaskNote(deps.fs, folder.taskDir, notePath, MAX_NOTE_BYTES);
  if (!read.ok) {
    return { ok: false, code: 'note_unreadable' };
  }
  const result = validateTaskNote(read.bytes);
  const document = taskInputDocumentFor(result);
  if (!result.valid || document === undefined) {
    return { ok: false, code: 'note_invalid' };
  }
  if (result.note.status !== 'ready') {
    return { ok: false, code: 'note_not_ready' };
  }
  return {
    ok: true,
    note: result.note,
    notePath,
    bytes: read.bytes,
    taskInput: document.text,
    taskInputDigest: document.sha256,
  };
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function renderOutcome(outcome: PlanOutcome): string[] {
  const attemptLines = (attempts: readonly AttemptSummary[]): string[] =>
    attempts.map(
      (a) =>
        `attempt ${String(a.attempt)}: ${a.result}; usage ${a.usageStatus}` +
        (a.inputTokens === null ? '' : `; input_tokens ${String(a.inputTokens)}`) +
        (a.outputTokens === null
          ? ''
          : `; output_tokens ${String(a.outputTokens)} of max_output_tokens ${String(a.maxOutputTokens)}`) +
        `; reserved_micro_usd ${a.reservedMicroUsd}; committed_micro_usd ${a.committedMicroUsd}`,
    );
  switch (outcome.kind) {
    case 'refused':
      return [`refused: ${outcome.code}`];
    case 'budget_refused':
      return [
        `run_id: ${outcome.runId}`,
        ...attemptLines(outcome.attempts),
        `budget: refused ${outcome.reason} (${outcome.detail}); nothing sent`,
        'state: paused_for_human',
      ];
    case 'attempt_failed':
      return [
        `run_id: ${outcome.runId}`,
        ...attemptLines(outcome.attempts),
        `plan: not recorded (${outcome.code})`,
        'state: planning',
      ];
    case 'plan_recorded':
      return [
        `run_id: ${outcome.runId}`,
        ...attemptLines(outcome.attempts),
        `plan_digest: ${outcome.planDigest}`,
        'state: awaiting_plan_approval',
      ];
  }
}

/**
 * The probe verdict (see `PROBE_FAILURES`). Pure: it reads the outcome and
 * the search only, so it can be tested with synthetic data.
 */
export function probeVerdict(
  outcome: PlanOutcome,
  search: CredentialSearch | undefined,
): ProbeVerdict {
  const failures: ProbeFailure[] = [];
  if (outcome.kind !== 'plan_recorded') {
    failures.push('plan_not_recorded');
  } else {
    // The attempt that produced the recorded plan is the last one.
    const attempt = outcome.attempts.at(-1);
    if (attempt === undefined || attempt.usageStatus === 'missing') {
      failures.push('usage_missing');
    } else if (attempt.usageStatus === 'malformed') {
      failures.push('usage_malformed');
    } else if (attempt.outputTokens === null || attempt.outputTokens > attempt.maxOutputTokens) {
      failures.push('output_tokens_over_limit');
    }
  }
  if (search === undefined || !search.complete) {
    failures.push('credential_search_incomplete');
  } else {
    const total =
      search.files.reduce((sum, file) => sum + file.findings, 0) +
      search.noteFindings +
      search.outputFindings;
    if (total > 0) {
      failures.push('credential_found');
    }
    if (!search.saved) {
      failures.push('credential_search_unsaved');
    }
  }
  return Object.freeze({ pass: failures.length === 0, failures: Object.freeze(failures) });
}

const CREDENTIAL_FAILURES: ReadonlySet<ProbeFailure> = new Set([
  'credential_search_incomplete',
  'credential_found',
  'credential_search_unsaved',
]);

function finish(outcome: PlanOutcome, search: CredentialSearch | undefined): PlanReport {
  const verdict = probeVerdict(outcome, search);
  const verdictLine = verdict.pass
    ? 'probe-verdict: pass'
    : `probe-verdict: fail (${verdict.failures.join(', ')})`;
  if (
    search !== undefined &&
    (verdict.failures.includes('credential_found') || search.outputFindings > 0)
  ) {
    // The key is somewhere it must never be. Counts only: no other output,
    // because any of it may be what the search flagged.
    const total =
      search.files.reduce((sum, file) => sum + file.findings, 0) +
      search.noteFindings +
      search.outputFindings;
    return {
      outcome,
      search,
      verdict,
      lines: [
        `credential-search: FOUND in ${String(total)} place(s)` +
          (search.saved ? '; see credential-search.json' : '; evidence not saved'),
        verdictLine,
      ],
      exitCode: 5,
    };
  }
  const lines = renderOutcome(outcome);
  if (search !== undefined) {
    lines.push(
      search.complete
        ? `credential-search: key absent from ${String(search.files.length)} run files, the note and this output` +
            (search.saved ? '' : '; evidence NOT saved')
        : 'credential-search: incomplete (run files unreadable); not saved',
    );
  }
  lines.push(verdictLine);
  const exitCode = verdict.pass
    ? 0
    : verdict.failures.some((failure) => CREDENTIAL_FAILURES.has(failure))
      ? 5
      : outcome.kind === 'plan_recorded'
        ? 6
        : outcome.kind === 'attempt_failed'
          ? 4
          : 3;
  return { outcome, search, verdict, lines, exitCode };
}

function refused(code: PlanRefusal): PlanReport {
  return {
    outcome: { kind: 'refused', code },
    search: undefined,
    verdict: Object.freeze({
      pass: false,
      failures: Object.freeze(['plan_not_recorded'] as const),
    }),
    lines: [`refused: ${code}`],
    exitCode: 3,
  };
}
