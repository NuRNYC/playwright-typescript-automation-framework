/**
 * README health publication command (ADR-0013, Phase C5E-3).
 *
 *   parsePublishArgs(argv)                          -> PublishArgs | undefined
 *   runPublishCommand(argv, token, adapters)        -> Promise<CommandOutcome>
 *   parsePublicationResult(text)                    -> PublicationResult | undefined
 *   renderPublicationSummary(result)                -> Markdown
 *
 * Wires the accepted executor (`runPublication`, `runMaintenance`), the C5B
 * evaluator, the recorded-source renderer and the publication transport.
 * The entry script `scripts/readme-health-publish.ts` supplies the token
 * (from its one documented environment variable) and the live HTTP
 * adapters; this module reads no environment variable.
 *
 * - Arguments are validated before any network access; a usage error never
 *   builds a transport or sends a request.
 * - Activation is an explicit, required flag; only the literal `enabled`
 *   permits writes. The manual-only workflow passes `disabled`.
 * - Output is one aggregate JSON result of fixed codes, integers and
 *   validated SHAs. No token, remote error body or raw evidence is printed;
 *   failures print fixed codes only.
 *
 * Free of `@/` imports so Node's type-stripping test runner can load it
 * directly (ADR-0002).
 */
import { TRUST_POLICY, type HttpAdapter } from './verdict-cli.ts';
import { createHealthTransport } from './health-transport.ts';
import { isCalendarInstant } from './readme-health.ts';
import { PLAN_REASONS } from './readme-publication.ts';
import {
  EXECUTOR_REASONS,
  createEvaluator,
  createSourceRenderer,
  PREFLIGHT_OBJECT_STATES,
  PREFLIGHT_REASONS,
  runMaintenance,
  runPreflight,
  runPublication,
  serializePreflightResult,
  serializePublicationResult,
  type PreflightResult,
  type PublicationDeps,
  type PublicationResult,
} from './readme-publication-executor.ts';
import {
  createPublicationTransport,
  type HttpSendAdapter,
} from './readme-publication-transport.ts';

/* ------------------------------------------------------------------ *
 * Arguments
 * ------------------------------------------------------------------ */

export type PublishArgs =
  | {
      readonly mode: 'publish';
      readonly runId: number;
      readonly runAttempt: number;
      readonly preparedOn: string;
      readonly activation: 'enabled' | 'disabled';
    }
  | {
      readonly mode: 'integrate-main';
      readonly preparedOn: string;
      readonly activation: 'enabled' | 'disabled';
    }
  | {
      /** Object-only preflight (ADR-0013 section 12): no ref or PR is touched. */
      readonly mode: 'preflight';
      readonly activation: 'enabled' | 'disabled';
    };

const POSITIVE = /^[1-9]\d{0,15}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PUBLISH_FLAGS = ['--mode', '--run-id', '--run-attempt', '--prepared-on', '--activation'];
const MAINTENANCE_FLAGS = ['--mode', '--prepared-on', '--activation'];
const PREFLIGHT_FLAGS = ['--mode', '--activation'];

/** Every flag of the mode exactly once, each with a value; anything else is a usage error. */
export function parsePublishArgs(argv: readonly string[]): PublishArgs | undefined {
  if (argv.length % 2 !== 0 || argv.length > PUBLISH_FLAGS.length * 2) return undefined;
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || value === undefined || values.has(flag)) return undefined;
    if (!PUBLISH_FLAGS.includes(flag) || value.length === 0 || value.length > 64) return undefined;
    values.set(flag, value);
  }
  const mode = values.get('--mode');
  const expected =
    mode === 'publish'
      ? PUBLISH_FLAGS
      : mode === 'integrate-main'
        ? MAINTENANCE_FLAGS
        : mode === 'preflight'
          ? PREFLIGHT_FLAGS
          : undefined;
  if (expected === undefined || values.size !== expected.length) return undefined;
  if (!expected.every((flag) => values.has(flag))) return undefined;
  const activation = values.get('--activation');
  if (activation !== 'enabled' && activation !== 'disabled') return undefined;
  if (mode === 'preflight') return { mode, activation };
  const preparedOn = values.get('--prepared-on') ?? '';
  if (!DAY.test(preparedOn) || !isCalendarInstant(`${preparedOn}T00:00:00Z`)) return undefined;
  if (mode === 'integrate-main') return { mode, preparedOn, activation };
  const runId = values.get('--run-id') ?? '';
  const runAttempt = values.get('--run-attempt') ?? '';
  if (!POSITIVE.test(runId) || !POSITIVE.test(runAttempt)) return undefined;
  const id = Number(runId);
  const attempt = Number(runAttempt);
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(attempt)) return undefined;
  return { mode: 'publish', runId: id, runAttempt: attempt, preparedOn, activation };
}

/* ------------------------------------------------------------------ *
 * Command
 * ------------------------------------------------------------------ */

export interface CommandOutcome {
  readonly exitCode: 0 | 1 | 2;
  /** The aggregate JSON result, or empty. */
  readonly stdout: string;
  /** One fixed code line, or empty. */
  readonly stderr: string;
}

export interface CommandAdapters {
  readonly http: HttpAdapter;
  readonly send: HttpSendAdapter;
}

/** Live dependencies for the trusted repository; the token stays in the transports. */
export function publicationDeps(token: string, adapters: CommandAdapters): PublicationDeps {
  const repository = TRUST_POLICY.repositoryFullName;
  const { reads, writes } = createPublicationTransport({
    token,
    repository,
    http: adapters.http,
    send: adapters.send,
  });
  const health = createHealthTransport({
    token,
    repository,
    branch: TRUST_POLICY.trustedBranch,
    http: adapters.http,
  });
  return {
    reads,
    writes,
    evaluate: createEvaluator(health),
    renderSource: createSourceRenderer(health),
    repository,
  };
}

/**
 * Exit codes: 0 result printed (whatever the outcome), 1 token missing or
 * internal error, 2 usage error. Arguments are checked first.
 */
export async function runPublishCommand(
  argv: readonly string[],
  token: string | undefined,
  adapters: CommandAdapters,
): Promise<CommandOutcome> {
  const args = parsePublishArgs(argv);
  if (args === undefined)
    return { exitCode: 2, stdout: '', stderr: 'readme-health-publish: usage\n' };
  if (token === undefined || token.length === 0) {
    return { exitCode: 1, stdout: '', stderr: 'readme-health-publish: token-missing\n' };
  }
  try {
    const deps = publicationDeps(token, adapters);
    if (args.mode === 'preflight') {
      const preflight = await runPreflight({ activation: args.activation }, deps);
      return { exitCode: 0, stdout: serializePreflightResult(preflight), stderr: '' };
    }
    const result =
      args.mode === 'publish'
        ? await runPublication(
            {
              runId: args.runId,
              runAttempt: args.runAttempt,
              preparedOn: args.preparedOn,
              activation: args.activation,
            },
            deps,
          )
        : await runMaintenance({ preparedOn: args.preparedOn, activation: args.activation }, deps);
    return { exitCode: 0, stdout: serializePublicationResult(result), stderr: '' };
  } catch {
    // Fixed output only: no error text, which could carry remote data.
    return { exitCode: 1, stdout: '', stderr: 'readme-health-publish: internal-error\n' };
  }
}

/* ------------------------------------------------------------------ *
 * Reading a result back and summarising it
 * ------------------------------------------------------------------ */

export const MAX_RESULT_BYTES = 64 * 1024;
const SHA = /^[0-9a-f]{40}$/;
const OUTCOMES = ['published', 'no-op', 'stopped', 'disabled'];
const MODES = ['publish', 'integrate-main'];
const STEPS = [
  'create-branch',
  'commit-section',
  'merge-main',
  'fast-forward-branch',
  'open-pr',
  'update-pr-body',
];
const OBSERVED = ['applied', 'not-applied', 'unknown'];
const REASONS: ReadonlySet<string> = new Set<string>([...PLAN_REASONS, ...EXECUTOR_REASONS]);
const RESULT_KEYS = [
  'kind',
  'mode',
  'outcome',
  'reasons',
  'candidate',
  'plannedSteps',
  'completedSteps',
  'reconciliation',
];

function exactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

function positiveSafe(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function codeList(value: unknown, allowed: { has: (v: string) => boolean }): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every((v) => typeof v === 'string' && allowed.has(v))
  );
}

/** Strictly re-validates a serialized result: bounded, exact keys, known codes only. */
export function parsePublicationResult(text: string): PublicationResult | undefined {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!exactKeys(value, RESULT_KEYS)) return undefined;
  const v = value;
  if (v.kind !== 'readme-health-publication') return undefined;
  if (typeof v.mode !== 'string' || !MODES.includes(v.mode)) return undefined;
  if (typeof v.outcome !== 'string' || !OUTCOMES.includes(v.outcome)) return undefined;
  if (!codeList(v.reasons, REASONS)) return undefined;
  const steps = new Set(STEPS);
  if (!codeList(v.plannedSteps, steps) || !codeList(v.completedSteps, steps)) return undefined;
  if (v.candidate !== null) {
    if (!exactKeys(v.candidate, ['runId', 'runAttempt', 'sourceSha'])) return undefined;
    const c = v.candidate;
    if (!positiveSafe(c.runId) || !positiveSafe(c.runAttempt)) return undefined;
    if (c.sourceSha !== null && (typeof c.sourceSha !== 'string' || !SHA.test(c.sourceSha))) {
      return undefined;
    }
  }
  if (v.reconciliation !== null) {
    if (!exactKeys(v.reconciliation, ['step', 'observed'])) return undefined;
    const r = v.reconciliation;
    if (typeof r.step !== 'string' || !STEPS.includes(r.step)) return undefined;
    if (typeof r.observed !== 'string' || !OBSERVED.includes(r.observed)) return undefined;
  }
  return consistent(value as unknown as PublicationResult)
    ? (value as unknown as PublicationResult)
    : undefined;
}

/**
 * Cross-field consistency, so a summary never shows a contradictory
 * document: completed steps are an ordered prefix of the planned steps; a
 * reconciliation names the next unfinished planned step; `disabled` and
 * `no-op` completed nothing and reconciled nothing; `published` names a
 * validated source commit and completed every planned step with nothing
 * left to reconcile. `stopped` keeps any valid partial progress.
 */
function consistent(r: PublicationResult): boolean {
  const planned = r.plannedSteps;
  const completed = r.completedSteps;
  if (completed.length > planned.length) return false;
  if (!completed.every((step, i) => step === planned[i])) return false;
  if (r.reconciliation !== null) {
    if (completed.length >= planned.length) return false;
    if (r.reconciliation.step !== planned[completed.length]) return false;
  }
  switch (r.outcome) {
    case 'disabled':
    case 'no-op':
      return completed.length === 0 && r.reconciliation === null;
    case 'published':
      return (
        r.candidate !== null &&
        r.candidate.sourceSha !== null &&
        planned.length > 0 &&
        completed.length === planned.length &&
        r.reconciliation === null
      );
    case 'stopped':
      return true;
  }
}

function codes(values: readonly string[]): string {
  return values.length === 0 ? 'none' : values.map((v) => `\`${v}\``).join(', ');
}

/** Job-summary Markdown; every interpolated value is a fixed code, an integer or a SHA. */
export function renderPublicationSummary(result: PublicationResult): string {
  const c = result.candidate;
  const lines = [
    '## README health publication',
    '',
    result.outcome === 'disabled'
      ? '**Publication is disabled.** Nothing was written: no branch, commit, pull request or setting.'
      : `Outcome: \`${result.outcome}\`.`,
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Mode | \`${result.mode}\` |`,
    `| Outcome | \`${result.outcome}\` |`,
    `| Reasons | ${codes(result.reasons)} |`,
    `| Source run | ${c === null ? 'none' : `\`${String(c.runId)}\`, attempt \`${String(c.runAttempt)}\``} |`,
    `| Source commit | ${c?.sourceSha == null ? 'not validated' : `\`${c.sourceSha}\``} |`,
    `| Planned steps | ${codes(result.plannedSteps)} |`,
    `| Completed steps | ${codes(result.completedSteps)} |`,
    `| Reconciliation | ${
      result.reconciliation === null
        ? 'none'
        : `\`${result.reconciliation.step}\`: \`${result.reconciliation.observed}\``
    } |`,
  ];
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ *
 * Preflight results
 * ------------------------------------------------------------------ */

const PREFLIGHT_KEYS = ['kind', 'outcome', 'reasons', 'mainSha', 'objects', 'commits'];
const PREFLIGHT_OUTCOMES = ['passed', 'failed', 'stopped', 'disabled'];
const PREFLIGHT_CHECKS = new Set<string>([
  'preflight-tree-mismatch',
  'preflight-parents-mismatch',
  'preflight-message-trailing-newline-mismatch',
  'preflight-message-mismatch',
  'preflight-author-name-mismatch',
  'preflight-author-email-mismatch',
  'preflight-committer-name-mismatch',
  'preflight-committer-email-mismatch',
  'preflight-signature-unverified',
  'preflight-state-changed',
]);

/**
 * Strictly re-validates a serialized preflight result, including
 * consistency: `passed` created all three objects validly with no reason;
 * `disabled` attempted nothing; objects are attempted in order (tree,
 * single-parent, two-parent); `failed` names at least one check code.
 */
export function parsePreflightResult(text: string): PreflightResult | undefined {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_RESULT_BYTES) {
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!exactKeys(value, PREFLIGHT_KEYS)) return undefined;
  const v = value;
  if (v.kind !== 'readme-health-preflight') return undefined;
  if (typeof v.outcome !== 'string' || !PREFLIGHT_OUTCOMES.includes(v.outcome)) return undefined;
  if (!codeList(v.reasons, new Set<string>(PREFLIGHT_REASONS))) return undefined;
  if (v.mainSha !== null && (typeof v.mainSha !== 'string' || !SHA.test(v.mainSha))) {
    return undefined;
  }
  if (!exactKeys(v.objects, ['tree', 'singleParent', 'twoParent'])) return undefined;
  const states = new Set<string>(PREFLIGHT_OBJECT_STATES);
  const order = [v.objects.tree, v.objects.singleParent, v.objects.twoParent];
  if (!order.every((s) => typeof s === 'string' && states.has(s))) return undefined;
  // A commit SHA is present exactly when that commit object was returned.
  if (!exactKeys(v.commits, ['singleParent', 'twoParent'])) return undefined;
  const pairs: [unknown, unknown][] = [
    [v.objects.singleParent, v.commits.singleParent],
    [v.objects.twoParent, v.commits.twoParent],
  ];
  for (const [state, sha] of pairs) {
    const returned = state === 'created-valid' || state === 'created-invalid';
    if (sha !== null && (typeof sha !== 'string' || !SHA.test(sha))) return undefined;
    if (returned !== (sha !== null)) return undefined;
  }
  if (v.commits.singleParent !== null && v.commits.singleParent === v.commits.twoParent) {
    return undefined;
  }
  const r = value as unknown as PreflightResult;
  // Attempted in order: a later object only after an earlier one was created.
  for (let i = 1; i < order.length; i++) {
    const earlier = order[i - 1];
    const created = earlier === 'created-valid' || earlier === 'created-invalid';
    if (order[i] !== 'not-attempted' && !created) return undefined;
  }
  const reasons = r.reasons;
  switch (r.outcome) {
    case 'passed':
      return reasons.length === 0 && order.every((s) => s === 'created-valid') && r.mainSha !== null
        ? r
        : undefined;
    case 'disabled':
      return reasons.length === 1 &&
        reasons[0] === 'preflight-disabled' &&
        order.every((s) => s === 'not-attempted')
        ? r
        : undefined;
    case 'failed':
      return reasons.length > 0 && reasons.every((x) => PREFLIGHT_CHECKS.has(x)) ? r : undefined;
    case 'stopped':
      return reasons.length > 0 && !reasons.includes('preflight-disabled') ? r : undefined;
  }
}

function sha(value: string | null): string {
  return value === null ? 'none' : `\`${value}\``;
}

export function renderPreflightSummary(result: PreflightResult): string {
  const lines = [
    '## README health preflight',
    '',
    result.outcome === 'disabled'
      ? '**Preflight is disabled.** No object was created.'
      : 'Object-only preflight: no branch, ref or pull request is created, moved or edited by this mode.',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Outcome | \`${result.outcome}\` |`,
    `| Reasons | ${codes(result.reasons)} |`,
    `| Pinned main | ${result.mainSha === null ? 'not read' : `\`${result.mainSha}\``} |`,
    `| Tree | \`${result.objects.tree}\` |`,
    `| Single-parent commit | \`${result.objects.singleParent}\` |`,
    `| Two-parent commit | \`${result.objects.twoParent}\` |`,
    `| Single-parent object | ${sha(result.commits.singleParent)} |`,
    `| Two-parent object | ${sha(result.commits.twoParent)} |`,
  ];
  return `${lines.join('\n')}\n`;
}
