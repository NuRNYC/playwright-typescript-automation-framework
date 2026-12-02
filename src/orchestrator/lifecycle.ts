/**
 * Run lifecycle (ADR-0014 section 3, Phase 1 slice 7). Pure and offline:
 * a transition table over values, with no I/O, no clock and no store.
 *
 * A run's position is its state, its round, the task's risk and the note's
 * repair limit. Round 0 is the first implementation round; rounds 1 and 2
 * are repair rounds, and the note may lower the limit (`maxRepairRounds`
 * 0, 1 or 2, never above `MAX_REPAIR_ROUNDS`).
 *
 * Table (event: from -> to):
 * - `plan_ready`: planning -> awaiting_plan_approval
 * - `plan_approved`: awaiting_plan_approval -> plan_approved. The lifecycle
 *   does not check the approval itself: callers apply this event only after
 *   `decidePlanApproval` (approval-binding.ts) succeeds.
 * - `start_round`: plan_approved -> implementing (risk normal, round 0) or
 *   awaiting_round_approval (risk high, round 0); repairing -> implementing
 *   (risk normal, same round).
 * - `round_approved` naming round n: awaiting_round_approval at round n ->
 *   implementing. Any other round is `wrong_round`; the event in any other
 *   state (a replay) is `illegal_transition`.
 * - `implementation_finished`: implementing -> verifying.
 * - `verification_passed`: verifying -> reviewing.
 * - `violation`: verifying -> blocked.
 * - `review_passed`: reviewing -> ready_for_review.
 * - `changes_requested`: reviewing at round n -> repairing at n + 1 (risk
 *   normal) or awaiting_round_approval at n + 1 (risk high) while
 *   n < maxRepairRounds; otherwise -> paused_for_human.
 * - `inputs_changed`: plan_approved, awaiting_round_approval or repairing
 *   (before a round starts) -> approval_invalidated.
 * - `budget_paused`: any active state -> paused_for_human.
 * - `process_died`: any active state -> interrupted.
 * - `abort`: any active state, or interrupted -> cancelled.
 * - `run_blocked` with a `BLOCK_REASONS` reason: any active state -> blocked.
 *   A writer, tool, npm or baseline check outside verification fails closed
 *   here (ADR-0014 sections 6 and 9). Only run-record event schema version 3
 *   records it; versions 1 and 2 keep their wire types unchanged.
 *
 * So a `risk: high` run waits for an event naming the exact round before
 * round 0 and before every repair, and a `risk: normal` run never enters
 * `awaiting_round_approval`. The states in `TERMINAL_STATES` take no event
 * in this slice, and `interrupted` takes only `abort`: resume and recovery
 * from a pause are deferred to the run store. Anything not in the table is
 * refused with a fixed code, and the input position is never changed. The
 * task note's human `status` is not part of a position.
 */
import { RISKS, type Risk } from './task-note.ts';

export const RUN_STATES = Object.freeze([
  'planning',
  'awaiting_plan_approval',
  'plan_approved',
  'awaiting_round_approval',
  'implementing',
  'verifying',
  'reviewing',
  'repairing',
  'ready_for_review',
  'paused_for_human',
  'blocked',
  'approval_invalidated',
  'interrupted',
  'cancelled',
] as const);
export type RunState = (typeof RUN_STATES)[number];

/** States that take no event in this slice (pause recovery is deferred). */
export const TERMINAL_STATES = Object.freeze([
  'ready_for_review',
  'paused_for_human',
  'blocked',
  'approval_invalidated',
  'cancelled',
] as const satisfies readonly RunState[]);

/** At most two repair rounds after round 0 (ADR-0014 section 3). */
export const MAX_REPAIR_ROUNDS = 2;

export interface RunPosition {
  readonly state: RunState;
  /** 0 = first implementation round; 1..2 = repair rounds. */
  readonly round: number;
  readonly risk: Risk;
  readonly maxRepairRounds: 0 | 1 | 2;
}

export const VIOLATION_REASONS = Object.freeze([
  'path_violation',
  'symlink_escape',
  'credential_finding',
  'unclear_origin',
] as const);
export type ViolationReason = (typeof VIOLATION_REASONS)[number];

export const PAUSE_REASONS = Object.freeze(['budget_insufficient', 'cost_not_estimable'] as const);
export type PauseReason = (typeof PAUSE_REASONS)[number];

/**
 * Why `run_blocked` blocks a run from any active state: the section 9
 * violations, a possible active writer (section 9), a tool that fails
 * validation and the three npm preflight checks (section 6).
 */
export const BLOCK_REASONS = Object.freeze([
  ...VIOLATION_REASONS,
  'writer_may_be_active',
  'tool_path_not_approved',
  'npm_builtin_config_present',
  'project_npmrc_present',
  'npm_ancestor_bin_present',
] as const);
export type BlockReason = (typeof BLOCK_REASONS)[number];

export type RunEvent =
  | { readonly type: 'plan_ready' }
  | { readonly type: 'plan_approved' }
  | { readonly type: 'start_round' }
  | { readonly type: 'round_approved'; readonly round: number }
  | { readonly type: 'implementation_finished' }
  | { readonly type: 'verification_passed' }
  | { readonly type: 'violation'; readonly reason: ViolationReason }
  | { readonly type: 'review_passed' }
  | { readonly type: 'changes_requested' }
  | { readonly type: 'inputs_changed' }
  | { readonly type: 'budget_paused'; readonly reason: PauseReason }
  | { readonly type: 'process_died' }
  | { readonly type: 'abort' }
  | { readonly type: 'run_blocked'; readonly reason: BlockReason };
export type RunEventType = RunEvent['type'];

export const RUN_EVENT_TYPES = Object.freeze([
  'plan_ready',
  'plan_approved',
  'start_round',
  'round_approved',
  'implementation_finished',
  'verification_passed',
  'violation',
  'review_passed',
  'changes_requested',
  'inputs_changed',
  'budget_paused',
  'process_died',
  'abort',
  'run_blocked',
] as const satisfies readonly RunEventType[]);

/** Why `transition` refuses, in the order the checks run. */
export const TRANSITION_REFUSALS = Object.freeze([
  'invalid_position',
  'invalid_event',
  'illegal_transition',
  'wrong_round',
] as const);
export type TransitionRefusal = (typeof TRANSITION_REFUSALS)[number];

export type TransitionResult =
  | { readonly ok: true; readonly next: RunPosition }
  | { readonly ok: false; readonly code: TransitionRefusal };

export type PendingApproval =
  { readonly kind: 'plan' } | { readonly kind: 'round'; readonly round: number };

/** States a running orchestrator can be in (not terminal, not interrupted). */
const ACTIVE_STATES: ReadonlySet<RunState> = new Set<RunState>([
  'planning',
  'awaiting_plan_approval',
  'plan_approved',
  'awaiting_round_approval',
  'implementing',
  'verifying',
  'reviewing',
  'repairing',
]);

/** States before any round has started: the round is always 0. */
const PRE_ROUND_STATES: ReadonlySet<RunState> = new Set<RunState>([
  'planning',
  'awaiting_plan_approval',
  'plan_approved',
]);

/** States in which an approved round is about to start. */
const BEFORE_ROUND_STATES: ReadonlySet<RunState> = new Set<RunState>([
  'plan_approved',
  'awaiting_round_approval',
  'repairing',
]);

/**
 * Applies `event` to `position`. Pure: returns a new frozen position or a
 * refusal code, and never changes its arguments.
 */
export function transition(position: RunPosition, event: RunEvent): TransitionResult {
  // Each input field is read once, into a checked copy, before any use.
  const current = readPosition(position);
  if (current === undefined) {
    return refuse('invalid_position');
  }
  const checked = readEvent(event);
  if (checked === undefined) {
    return refuse('invalid_event');
  }
  const { state, round, risk, maxRepairRounds } = current;
  const to = (next: RunState, nextRound: number = round): TransitionResult => ({
    ok: true,
    next: Object.freeze({ state: next, round: nextRound, risk, maxRepairRounds }),
  });

  switch (checked.type) {
    case 'plan_ready':
      return state === 'planning' ? to('awaiting_plan_approval') : refuse('illegal_transition');
    case 'plan_approved':
      return state === 'awaiting_plan_approval'
        ? to('plan_approved')
        : refuse('illegal_transition');
    case 'start_round':
      if (state === 'plan_approved') {
        return risk === 'high' ? to('awaiting_round_approval', 0) : to('implementing', 0);
      }
      return state === 'repairing' ? to('implementing') : refuse('illegal_transition');
    case 'round_approved':
      if (state !== 'awaiting_round_approval') {
        return refuse('illegal_transition');
      }
      return checked.round === round ? to('implementing') : refuse('wrong_round');
    case 'implementation_finished':
      return state === 'implementing' ? to('verifying') : refuse('illegal_transition');
    case 'verification_passed':
      return state === 'verifying' ? to('reviewing') : refuse('illegal_transition');
    case 'violation':
      return state === 'verifying' ? to('blocked') : refuse('illegal_transition');
    case 'review_passed':
      return state === 'reviewing' ? to('ready_for_review') : refuse('illegal_transition');
    case 'changes_requested':
      if (state !== 'reviewing') {
        return refuse('illegal_transition');
      }
      if (round >= maxRepairRounds) {
        return to('paused_for_human');
      }
      return risk === 'high'
        ? to('awaiting_round_approval', round + 1)
        : to('repairing', round + 1);
    case 'inputs_changed':
      return BEFORE_ROUND_STATES.has(state)
        ? to('approval_invalidated')
        : refuse('illegal_transition');
    case 'budget_paused':
      return ACTIVE_STATES.has(state) ? to('paused_for_human') : refuse('illegal_transition');
    case 'process_died':
      return ACTIVE_STATES.has(state) ? to('interrupted') : refuse('illegal_transition');
    case 'abort':
      return ACTIVE_STATES.has(state) || state === 'interrupted'
        ? to('cancelled')
        : refuse('illegal_transition');
    case 'run_blocked':
      return ACTIVE_STATES.has(state) ? to('blocked') : refuse('illegal_transition');
  }
}

/**
 * The approval a position is waiting for: the plan approval in
 * `awaiting_plan_approval`, the named round in `awaiting_round_approval`,
 * otherwise none. An invalid position has none (fail closed).
 */
export function pendingApproval(position: RunPosition): PendingApproval | undefined {
  const current = readPosition(position);
  if (current?.state === 'awaiting_plan_approval') {
    return Object.freeze({ kind: 'plan' });
  }
  if (current?.state === 'awaiting_round_approval') {
    return Object.freeze({ kind: 'round', round: current.round });
  }
  return undefined;
}

/**
 * Whether `value` is a consistent position: a known state and risk, a repair
 * limit of 0 to 2, an integer round within it, round 0 before any round
 * starts, `repairing` only at a repair round (1 to the limit) and only for
 * `risk: normal`, and `awaiting_round_approval` only for `risk: high`.
 */
export function isValidPosition(value: unknown): value is RunPosition {
  return readPosition(value) !== undefined;
}

/** Whether `value` is a well-formed event (known type and valid fields). */
export function isValidEvent(value: unknown): value is RunEvent {
  return readEvent(value) !== undefined;
}

/** A frozen copy of a consistent position, reading each field once. */
function readPosition(value: unknown): RunPosition | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { state, round, risk, maxRepairRounds } = value;
  if (
    !isOneOf(RUN_STATES, state) ||
    !isOneOf(RISKS, risk) ||
    !(maxRepairRounds === 0 || maxRepairRounds === 1 || maxRepairRounds === 2) ||
    typeof round !== 'number' ||
    !Number.isInteger(round) ||
    round < 0 ||
    round > maxRepairRounds
  ) {
    return undefined;
  }
  if (PRE_ROUND_STATES.has(state) && round !== 0) {
    return undefined;
  }
  if (state === 'awaiting_round_approval' && risk !== 'high') {
    return undefined;
  }
  if (state === 'repairing' && (risk !== 'normal' || round < 1)) {
    return undefined;
  }
  return Object.freeze({ state, round, risk, maxRepairRounds });
}

/** A frozen copy of a well-formed event, reading each field once. */
function readEvent(value: unknown): RunEvent | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { type } = value;
  if (!isOneOf(RUN_EVENT_TYPES, type)) {
    return undefined;
  }
  switch (type) {
    case 'round_approved': {
      const { round } = value;
      return typeof round === 'number' && Number.isInteger(round) && round >= 0
        ? Object.freeze({ type, round })
        : undefined;
    }
    case 'violation': {
      const { reason } = value;
      return isOneOf(VIOLATION_REASONS, reason) ? Object.freeze({ type, reason }) : undefined;
    }
    case 'budget_paused': {
      const { reason } = value;
      return isOneOf(PAUSE_REASONS, reason) ? Object.freeze({ type, reason }) : undefined;
    }
    case 'run_blocked': {
      const { reason } = value;
      return isOneOf(BLOCK_REASONS, reason) ? Object.freeze({ type, reason }) : undefined;
    }
    default:
      return Object.freeze({ type });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return (list as readonly unknown[]).includes(value);
}

function refuse(code: TransitionRefusal): TransitionResult {
  return { ok: false, code };
}
