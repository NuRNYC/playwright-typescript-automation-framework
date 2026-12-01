/**
 * Verification of persisted round artifacts (ADR-0014 section 3, high-risk
 * round gate). Pure and offline: the caller supplies a verified run record
 * and the bytes it read; this module reads nothing.
 *
 * A round's artifacts are two files in the run directory:
 * - `round-<n>.canonical.json`, the canonical round instructions
 *   (`round-evidence.ts`, format 1);
 * - `round-<n>.evidence.json`, the canonical round evidence record (format 3).
 *
 * They count only when the verified run record (event schema version 3)
 * anchors them: a `round_ready` event for round n names their
 * `round_digest` and `changes_digest`. `verifyRoundArtifacts` checks, in
 * order, and stops at the first failure:
 * 1. the run is a version 3 run with a plan-approval binding
 *    (`not_round_run`, `approval_missing`);
 * 2. evidence is recorded for round n (`round_not_recorded`); for a repair
 *    round, the previous round's evidence is recorded too;
 * 3. the instruction bytes hash to the recorded `round_digest`
 *    (`instructions_changed`), checked before any parse;
 * 4. the instructions verify against the expected context taken from the
 *    verified record only: the run id, the round, the bound plan digest and
 *    task input digest, and, for a repair round, the recorded previous round
 *    digest (`instructions_invalid`). Round 0 also needs the plan file's
 *    bytes, which must hash to the bound plan digest; the repair text of a
 *    later round is taken from the instruction file itself, so for a repair
 *    the anchored digest is what binds the text;
 * 5. the evidence record verifies against the same context and both
 *    recorded digests (`evidence_invalid`).
 * The result carries the decoded instructions for display, the digests and
 * whether a bound `round_approved` follows. Failures carry one fixed reason,
 * never input text.
 *
 * Non-claims: the record and both files can be rewritten consistently by any
 * process running as the operator (ADR-0014 section 3, Event log). Whether
 * the worktree still matches `changes_digest` is a separate check made with
 * current changes evidence (`round-approval.ts`).
 */
import { createHash } from 'node:crypto';

import { parsePlanJson } from './plan-json.ts';
import {
  bindingFor,
  eventSchemaVersionFor,
  roundEvidenceFor,
  ROUND_EVENT_SCHEMA_VERSION,
  type VerifiedRun,
} from './run-record.ts';
import {
  verifyRoundEvidence,
  verifyRoundInstructions,
  type InstructionSource,
  type RoundContext,
} from './round-evidence.ts';

export const ROUND_ARTIFACT_REASONS = Object.freeze([
  'not_round_run',
  'approval_missing',
  'round_not_recorded',
  'instructions_changed',
  'instructions_invalid',
  'evidence_invalid',
] as const);
export type RoundArtifactReason = (typeof ROUND_ARTIFACT_REASONS)[number];

/** File names of round n's artifacts inside the run directory. */
export function roundFileNames(round: number): {
  readonly instructions: string;
  readonly evidence: string;
} {
  return Object.freeze({
    instructions: `round-${round}.canonical.json`,
    evidence: `round-${round}.evidence.json`,
  });
}

export interface RoundArtifactBytes {
  /** `round-<n>.canonical.json` as read. */
  readonly instructions: Uint8Array;
  /** `round-<n>.evidence.json` as read. */
  readonly evidence: Uint8Array;
  /** `plan.canonical.json` as read; required for round 0 only. */
  readonly plan?: Uint8Array | undefined;
}

/** A round whose artifacts verified against the record. Frozen. */
export interface VerifiedRoundArtifacts {
  readonly runId: string;
  readonly round: number;
  readonly kind: 'plan' | 'repair';
  /** The instruction text the child would receive, decoded. */
  readonly instructions: string;
  readonly roundDigest: string;
  readonly changesDigest: string;
  readonly planDigest: string;
  readonly taskInputDigest: string;
  /** Repair rounds only. */
  readonly previousRoundDigest: string | undefined;
  /** Whether a bound `round_approved` for this round is recorded. */
  readonly approved: boolean;
}

export type RoundArtifactResult =
  | { readonly ok: true; readonly value: VerifiedRoundArtifacts }
  | { readonly ok: false; readonly reason: RoundArtifactReason };

/** Verifies round `round`'s artifacts against `run` (see the module comment). */
export function verifyRoundArtifacts(
  run: VerifiedRun,
  round: number,
  bytes: RoundArtifactBytes,
): RoundArtifactResult {
  if (eventSchemaVersionFor(run) !== ROUND_EVENT_SCHEMA_VERSION) {
    return fail('not_round_run');
  }
  const binding = bindingFor(run);
  if (binding === undefined) {
    return fail('approval_missing');
  }
  const recorded = roundEvidenceFor(run);
  const current = recorded.find((item) => item.round === round);
  if (current === undefined) {
    return fail('round_not_recorded');
  }
  const previous = round === 0 ? undefined : recorded.find((item) => item.round === round - 1);
  if (round > 0 && previous === undefined) {
    return fail('round_not_recorded');
  }
  const { instructions, evidence, plan } = bytes;
  if (!(instructions instanceof Uint8Array) || !(evidence instanceof Uint8Array)) {
    return fail('instructions_invalid');
  }
  if (sha256(instructions) !== current.roundDigest) {
    return fail('instructions_changed');
  }
  const context: RoundContext = Object.freeze({
    runId: run.genesis.runId,
    round,
    planDigest: binding.planDigest,
    taskInputDigest: binding.taskInputDigest,
  });
  let source: InstructionSource;
  if (round === 0) {
    if (!(plan instanceof Uint8Array)) {
      return fail('instructions_invalid');
    }
    source = { kind: 'plan', planBytes: plan };
  } else {
    const text = instructionText(instructions);
    if (text === undefined || previous === undefined) {
      return fail('instructions_invalid');
    }
    source = {
      kind: 'repair',
      repairBytes: new TextEncoder().encode(text),
      previousRoundDigest: previous.roundDigest,
    };
  }
  const verified = verifyRoundInstructions(instructions, context, source);
  if (!verified.ok || verified.value.digest !== current.roundDigest) {
    return fail('instructions_invalid');
  }
  const record = verifyRoundEvidence(evidence, {
    ...context,
    roundDigest: current.roundDigest,
    changesDigest: current.changesDigest,
  });
  if (!record.ok) {
    return fail('evidence_invalid');
  }
  const text = instructionText(instructions);
  if (text === undefined) {
    return fail('instructions_invalid');
  }
  return {
    ok: true,
    value: Object.freeze({
      runId: context.runId,
      round,
      kind: round === 0 ? 'plan' : 'repair',
      instructions: text,
      roundDigest: current.roundDigest,
      changesDigest: current.changesDigest,
      planDigest: context.planDigest,
      taskInputDigest: context.taskInputDigest,
      previousRoundDigest: previous?.roundDigest,
      approved: current.approved,
    }),
  };
}

/** The `instructions` string of an instruction record, or `undefined`. */
function instructionText(bytes: Uint8Array): string | undefined {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const parsed = parsePlanJson(text);
  if (!parsed.ok) {
    return undefined;
  }
  const value: unknown = parsed.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const field = Object.getOwnPropertyDescriptor(value, 'instructions');
  return field !== undefined && 'value' in field && typeof field.value === 'string'
    ? field.value
    : undefined;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fail(reason: RoundArtifactReason): RoundArtifactResult {
  return { ok: false, reason };
}
