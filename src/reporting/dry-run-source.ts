/**
 * Event source selection for the README health dry-run workflow
 * (ADR-0013, Phase C5D). Pure.
 *
 *   selectDryRunSource(eventName, payload, policy) -> SourceSelection
 *
 * Decides, from the triggering event's payload ALONE and before any API call
 * or artifact request, which run attempt the dry run evaluates:
 *
 * - `workflow_dispatch`: the `run_id` and `run_attempt` inputs, which must be
 *   positive decimal integers.
 * - `workflow_run` (`completed`): the completed event's EXACT run id and
 *   attempt. The upstream run must be a completed `push` on `main` of this
 *   repository (id and name), from this repository (head repository), of the
 *   expected workflow (id and path); the head repository must match by id
 *   and name. Anything else is rejected with a fixed
 *   reason; the attempt is never switched to another one.
 *
 * This is an early filter only. The dry-run entry point re-validates every
 * field through the API (ADR-0013 section 6), so the payload is never the
 * authority for eligibility. Payload text is never returned: the output is a
 * trigger, two validated integers, or a fixed rejection code.
 *
 * Free of `@/` imports so Node's type-stripping test runner can load it
 * directly (ADR-0002).
 */

import { TRUST_POLICY } from './verdict-cli.ts';

export interface SourcePolicy {
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly workflowId: number;
  readonly workflowPath: string;
  readonly trustedBranch: string;
}

/** The ADR-0010 trust policy's identity fields; one source, no drift. */
export const SOURCE_POLICY: SourcePolicy = TRUST_POLICY;

export const SOURCE_REJECTIONS = [
  'unsupported-event',
  'payload-invalid',
  'dispatch-inputs-invalid',
  'upstream-not-completed',
  'upstream-not-push',
  'upstream-not-main',
  'upstream-foreign-repository',
  'upstream-foreign-head-repository',
  'upstream-wrong-workflow',
  'upstream-identity-invalid',
] as const;
export type SourceRejection = (typeof SOURCE_REJECTIONS)[number];

export type SourceTrigger = 'workflow_dispatch' | 'workflow_run';

export type SourceSelection =
  | {
      readonly ok: true;
      readonly trigger: SourceTrigger;
      readonly runId: number;
      readonly runAttempt: number;
    }
  | { readonly ok: false; readonly reason: SourceRejection };

type Rec = Readonly<Record<string, unknown>>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

const DECIMAL = /^[1-9]\d{0,15}$/;

function decimal(value: unknown): number | undefined {
  if (typeof value !== 'string' || !DECIMAL.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

function reject(reason: SourceRejection): SourceSelection {
  return { ok: false, reason };
}

/** Selects the run attempt to evaluate, or a fixed rejection. Never throws. */
export function selectDryRunSource(
  eventName: string,
  payload: unknown,
  policy: SourcePolicy = SOURCE_POLICY,
): SourceSelection {
  if (!isRec(payload)) return reject('payload-invalid');

  if (eventName === 'workflow_dispatch') {
    const inputs = payload.inputs;
    if (!isRec(inputs)) return reject('dispatch-inputs-invalid');
    const runId = decimal(inputs.run_id);
    const runAttempt = decimal(inputs.run_attempt);
    if (runId === undefined || runAttempt === undefined) return reject('dispatch-inputs-invalid');
    return { ok: true, trigger: 'workflow_dispatch', runId, runAttempt };
  }

  if (eventName !== 'workflow_run') return reject('unsupported-event');
  const run = payload.workflow_run;
  if (payload.action !== 'completed' || !isRec(run)) {
    return reject(isRec(run) ? 'upstream-not-completed' : 'payload-invalid');
  }
  if (run.status !== 'completed') return reject('upstream-not-completed');
  if (run.event !== 'push') return reject('upstream-not-push');
  if (run.head_branch !== policy.trustedBranch) return reject('upstream-not-main');
  const repository = run.repository;
  if (
    !isRec(repository) ||
    repository.id !== policy.repositoryId ||
    repository.full_name !== policy.repositoryFullName
  ) {
    return reject('upstream-foreign-repository');
  }
  const head = run.head_repository;
  if (
    !isRec(head) ||
    head.id !== policy.repositoryId ||
    head.full_name !== policy.repositoryFullName
  ) {
    return reject('upstream-foreign-head-repository');
  }
  if (run.workflow_id !== policy.workflowId || run.path !== policy.workflowPath) {
    return reject('upstream-wrong-workflow');
  }
  if (!positive(run.id) || !positive(run.run_attempt)) return reject('upstream-identity-invalid');
  return { ok: true, trigger: 'workflow_run', runId: run.id, runAttempt: run.run_attempt };
}

/**
 * `GITHUB_OUTPUT` lines for a selection: only fixed keys, a fixed trigger or
 * rejection code, and validated integers. No payload text.
 */
export function selectionOutput(selection: SourceSelection): string {
  if (!selection.ok) return `eligible=false\nreason=${selection.reason}\n`;
  return [
    'eligible=true',
    `trigger=${selection.trigger}`,
    `run_id=${String(selection.runId)}`,
    `run_attempt=${String(selection.runAttempt)}`,
    '',
  ].join('\n');
}
