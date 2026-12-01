/**
 * Run record verification and encoding (ADR-0014 section 3, Phase 1 slice
 * 8). Pure and offline: no file system, no clock, no randomness. A later
 * file slice reads `events.jsonl` and `state.json`, calls
 * `verifyRunRecord`, and writes the bytes `encodeGenesis` and `encodeNext`
 * return, in the ADR's order (append and fsync the line, then write
 * `state.json` to a temporary file, fsync and rename).
 *
 * Wire format, version 1:
 * - `events.jsonl`: one event per line, each the RFC 8785 canonical JSON
 *   (`canonicalize`) of `{at, event_schema_version: 1, payload, prev_hash,
 *   seq, type}`, terminated by one LF. Strict UTF-8, no byte-order mark, no
 *   CR, no blank line. An event's hash is the SHA-256 of its canonical bytes
 *   without the LF. `seq` counts from 0; `prev_hash` is the previous event's
 *   hash, and 64 zeros for event 0.
 * - `state.json`: exactly the canonical bytes of `{anchor: {hash, seq},
 *   position: {max_repair_rounds, risk, round, state}, run_id,
 *   state_schema_version: 1}`, with no trailing LF. The anchor names the
 *   last event.
 * - Event types: `run_created` (event 0 only), `plan_ready` with
 *   `{plan_digest}`, `plan_approved` with the five binding values, which
 *   must equal the genesis values and the plan digest, then the lifecycle
 *   events with their payloads (`round_approved` `{round}`, `violation` and
 *   `budget_paused` `{reason}`, the rest `{}`). Anything else is rejected.
 * - `at` is a UTC `YYYY-MM-DDTHH:MM:SSZ` timestamp for audit only: its form
 *   is checked, its value is never used in a decision and its order is not
 *   enforced.
 * - Limits (`RUN_RECORD_LIMITS`): 16 KiB per canonical event line without
 *   its LF, 4,096 events, 64 MiB of log bytes including LFs, 4 KiB of state
 *   bytes. Checked before parsing, and by the encoder before returning bytes.
 *   Callers (tests) may pass tighter limits, never looser ones.
 *
 * Event schema version 2 (opt-in, ADR-0014 section 8):
 * - Selected only at genesis (`encodeGenesis` option `eventSchemaVersion:
 *   2`); version 1 stays the default and its bytes are unchanged. The
 *   genesis payload is the same in both versions; only the envelope's
 *   `event_schema_version` differs. Every event of a run carries its genesis
 *   version; a line with another version is `bad_envelope`, as before.
 * - Version 2 adds the budget event types of `budget-record.ts`
 *   (`budget_reserved`, `budget_settled`, `budget_refused`) with that
 *   codec's payloads. They are ordinary chain events: they take `seq` and
 *   `prev_hash`, and the anchor may name one, but they never change the
 *   replayed position, and event 0 is always `run_created`. Replay applies
 *   each through `applyBudgetEvent` to a ledger that starts empty with the
 *   genesis, so the ledger's concurrency rules hold: several reservations
 *   may be outstanding, including at a verified tail. An invalid payload or
 *   a replay failure is `budget_inconsistent`, without the codec's detail.
 * - `state.json` keeps `state_schema_version: 1`: its shape is unchanged.
 * - Refusal and pause pairing (version 2 only): a `budget_refused` that
 *   replays must be followed immediately by `budget_paused` with the same
 *   reason. A log may end right after the refusal (a recoverable tail: the
 *   position is unchanged and only the matching pause may come next). A
 *   refusal is accepted only if the lifecycle would take the matching pause
 *   from the current position. Any other next event (budget or lifecycle),
 *   a pause with another reason, and a pause with no refusal right before it
 *   are `budget_inconsistent`. Replay and `encodeNext` use the same checks.
 *   Version 1 is unchanged: no budget events, and `budget_paused` stands
 *   alone.
 * - State matrix (version 2 only, `BUDGET_STATE_MATRIX`): a reservation or
 *   refusal is accepted only in the one lifecycle state its call belongs to:
 *   an OpenAI `plan` call in `planning`, an OpenAI `review` call in
 *   `reviewing`, and a Claude Code invocation in `implementing` (any round,
 *   so approved repair rounds included). Any other state is
 *   `budget_inconsistent`, in replay and on append alike. Settlement is
 *   state-agnostic: an outstanding attempt may settle in any state, after an
 *   interruption or a pause included, so its charge is never lost.
 * - Not enforced here (later slices): forcing settlement of outstanding
 *   attempts, and any store or command path that creates a version 2 run.
 *
 * Event schema version 3 (opt-in, ADR-0014 section 3 high-risk round gate):
 * - Selected only at genesis (`eventSchemaVersion: 3`). It is version 2 plus
 *   the round evidence binding, the `run_blocked` lifecycle event and the
 *   `summary_collision` annotation. Every version 2 rule (budget events,
 *   refusal and pause pairing, the state matrix) applies unchanged.
 * - `round_ready` `{changes_digest, round, round_digest}` records the
 *   evidence of the pending high-risk round. It is accepted only in
 *   `awaiting_round_approval` at that round, once per round, and for a
 *   repair round only after the previous round's evidence was approved. It
 *   never changes the position.
 * - `round_approved` carries `{changes_digest, round, round_digest}`, which
 *   must equal that round's `round_ready`; the lifecycle rules are
 *   unchanged. A version 3 approval is therefore bound to the exact round
 *   digest and changes digest recorded for that round, and one approval
 *   covers one round only. In versions 1 and 2 `round_approved` keeps its
 *   `{round}` payload and stays ordering evidence only.
 * - `run_blocked` `{reason}` (lifecycle `BLOCK_REASONS`) blocks from any
 *   active state.
 * - `summary_collision` `{}` records that the summary note already existed
 *   (ADR-0014 section 12). It is accepted once, in any state, and never
 *   changes the position.
 * - A failed round binding is `round_evidence_inconsistent`. While a budget
 *   pause is owed, a round or summary event is `budget_inconsistent`.
 *
 * `verifyRunRecord` checks, in order: sizes; the log's genesis, framing,
 * UTF-8 and line limits; each line's strict parse and canonical form; the
 * envelope; sequence and previous hash; genesis and the caller's expected
 * run id; full replay through the lifecycle table; the plan-approval
 * binding; then `state.json`'s presence and form, its run id, the anchor
 * and the replayed position. The first failure gives a fixed
 * `run_record_inconsistent` reason, never input text and never partial
 * evidence.
 *
 * Replayed version 1 and 2 `round_approved` events check round numbers and
 * lifecycle ordering only. They give no authority to start a high-risk
 * round. Version 3 binds each approval to its round's recorded digests
 * (`roundEvidenceFor`); whether those digests still match the files and the
 * worktree is the caller's check (`round-approval.ts`).
 *
 * **Limit.** The hash chain and anchor make the record tamper-evident
 * against accidental truncation, torn writes and partial edits. They are
 * not tamper-proof: any process running as the operator can rewrite the log
 * and `state.json` consistently, or replace the run directory, and the
 * result verifies. A key would not help, because the same user could read
 * it.
 */
import { canonicalize, type CanonicalJsonValue } from './canonical-json.ts';
import type { ApprovalBinding, RecordedRun } from './approval-binding.ts';
import { createBudgetLedger, type BudgetLedger } from './budget-ledger.ts';
import {
  applyBudgetEvent,
  encodeBudgetEvent,
  isBudgetEventType,
  type BudgetRecord,
  type BudgetStepResult,
  type EncodedBudgetEvent,
} from './budget-record.ts';
import {
  isValidEvent,
  isValidPosition,
  pendingApproval,
  transition,
  type PauseReason,
  type RunEvent,
  type RunPosition,
  type RunState,
} from './lifecycle.ts';
import { parsePlanJson } from './plan-json.ts';
import { MAX_TASK_ID_LENGTH, RISKS, type Risk } from './task-note.ts';
import { notePathProblem } from './validate-cli.ts';

/** The default event schema version. */
export const EVENT_SCHEMA_VERSION = 1;
/** The opt-in event schema version that adds the budget event types. */
export const BUDGET_EVENT_SCHEMA_VERSION = 2;
/** The opt-in event schema version that adds the round evidence binding. */
export const ROUND_EVENT_SCHEMA_VERSION = 3;
export const EVENT_SCHEMA_VERSIONS = Object.freeze([
  EVENT_SCHEMA_VERSION,
  BUDGET_EVENT_SCHEMA_VERSION,
  ROUND_EVENT_SCHEMA_VERSION,
] as const);
export type EventSchemaVersion = (typeof EVENT_SCHEMA_VERSIONS)[number];
/** Unchanged by version 2: the state shape is the same. */
export const STATE_SCHEMA_VERSION = 1;
/** `prev_hash` of event 0. */
export const ZERO_HASH = '0'.repeat(64);

export interface RunRecordLimits {
  /** Bytes per canonical event line, without its LF. */
  readonly maxLineBytes: number;
  readonly maxEvents: number;
  /** Bytes of the whole log, LFs included. */
  readonly maxLogBytes: number;
  readonly maxStateBytes: number;
}

export const RUN_RECORD_LIMITS: RunRecordLimits = Object.freeze({
  maxLineBytes: 16 * 1024,
  maxEvents: 4096,
  maxLogBytes: 64 * 1024 * 1024,
  maxStateBytes: 4 * 1024,
});

/** Why a record is inconsistent. Each refusal names exactly one. */
export const RUN_RECORD_REASONS = Object.freeze([
  'too_large',
  'bad_genesis',
  'torn_line',
  'invalid_utf8',
  'malformed_line',
  'not_canonical',
  'bad_envelope',
  'sequence_mismatch',
  'prev_hash_mismatch',
  'run_id_mismatch',
  'illegal_transition',
  'binding_inconsistent',
  'missing_state',
  'malformed_state',
  'anchor_mismatch',
  'state_mismatch',
  /** Version 2 only: a budget payload or its ledger replay failed. */
  'budget_inconsistent',
  /** Version 3 only: a round event does not match the recorded round evidence. */
  'round_evidence_inconsistent',
] as const);
export type RunRecordReason = (typeof RUN_RECORD_REASONS)[number];

/** Why the encoder refuses to produce bytes. */
export const ENCODE_REFUSALS = Object.freeze([
  'unverified_run',
  'bad_genesis',
  'bad_timestamp',
  'bad_event',
  'illegal_transition',
  'binding_inconsistent',
  'too_large',
  /** Version 2 only: the budget record is invalid or the ledger refuses it. */
  'budget_inconsistent',
  /** Version 3 only: the round event does not match the recorded evidence. */
  'round_evidence_inconsistent',
] as const);
export type EncodeRefusal = (typeof ENCODE_REFUSALS)[number];

/** The run as created: the genesis event's payload. */
export interface RunGenesis {
  readonly runId: string;
  readonly taskId: string;
  /** The note's resolved real path. */
  readonly taskPath: string;
  readonly taskInputDigest: string;
  /** The base commit pinned at run creation. */
  readonly baseCommit: string;
  readonly risk: Risk;
  readonly maxRepairRounds: 0 | 1 | 2;
}

export interface RunAnchor {
  readonly seq: number;
  readonly hash: string;
}

/** A verified run. Deep-frozen; only this module creates one. */
export interface VerifiedRun {
  readonly genesis: RunGenesis;
  /** The position replayed from genesis; equal to `state.json`'s. */
  readonly position: RunPosition;
  readonly anchor: RunAnchor;
  readonly eventCount: number;
  /** Log bytes, LFs included, for cumulative limits on append. */
  readonly logBytes: number;
  /**
   * The largest event line so far, in bytes without its LF. An append under
   * a tighter line limit is refused unless every line, old and new, fits,
   * so whatever the encoder accepts verifies under the same limits.
   */
  readonly largestLineBytes: number;
  /** From `plan_ready`, if present. */
  readonly planDigest: string | undefined;
  /** From `plan_approved`, if present. */
  readonly binding: ApprovalBinding | undefined;
  /**
   * Rounds named by replayed `round_approved` events, in order. Ordering
   * evidence only: never authority to start a round.
   */
  readonly replayedRoundApprovals: readonly number[];
}

export type RunRecordVerdict =
  | { readonly ok: true; readonly run: VerifiedRun }
  | {
      readonly ok: false;
      readonly code: 'run_record_inconsistent';
      readonly reason: RunRecordReason;
    };

/**
 * An event to encode. `plan_ready` and `plan_approved` need their data. A
 * `budget` event carries a `budget-record.ts` record and is accepted only by
 * a version 2 run; a version 1 run refuses it as `bad_event`.
 */
export type RecordEvent =
  | { readonly type: 'plan_ready'; readonly planDigest: string }
  | { readonly type: 'plan_approved'; readonly binding: ApprovalBinding }
  | { readonly type: 'budget'; readonly record: BudgetRecord }
  | {
      /** Version 3 only. */
      readonly type: 'round_ready';
      readonly round: number;
      readonly roundDigest: string;
      readonly changesDigest: string;
    }
  | {
      /** Version 3 form of `round_approved`. */
      readonly type: 'round_approved';
      readonly round: number;
      readonly roundDigest: string;
      readonly changesDigest: string;
    }
  | { readonly type: 'summary_collision' }
  | Exclude<RunEvent, { readonly type: 'plan_ready' } | { readonly type: 'plan_approved' }>;

/** Version 3: the evidence recorded for one high-risk round. Frozen. */
export interface RecordedRoundEvidence {
  readonly round: number;
  readonly roundDigest: string;
  readonly changesDigest: string;
  /** Whether a bound `round_approved` for this round follows it. */
  readonly approved: boolean;
}

/** Options fixed at genesis for the run's whole life. */
export interface GenesisOptions {
  /** The run's event schema version; `EVENT_SCHEMA_VERSION` (1) when omitted. */
  readonly eventSchemaVersion?: EventSchemaVersion;
}

/**
 * Verified budget evidence of a version 2 run, from `budgetEvidenceFor`. Kept
 * off `VerifiedRun` so that existing consumers, which may serialize a run,
 * never meet a `bigint`. Frozen.
 */
export interface RunBudgetEvidence {
  /**
   * The ledger replayed from every budget event in log order, from an empty
   * ledger at genesis. Outstanding reservations stay in it.
   */
  readonly ledger: BudgetLedger;
  /** The decoded budget records, in log order. */
  readonly records: readonly BudgetRecord[];
}

export type EncodeResult =
  | {
      readonly ok: true;
      /** The canonical event line followed by its LF: the bytes to append. */
      readonly line: Uint8Array;
      /** The complete new `state.json` bytes. */
      readonly state: Uint8Array;
      readonly run: VerifiedRun;
    }
  | { readonly ok: false; readonly code: 'event_refused'; readonly reason: EncodeRefusal };

const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
/** The task-note `task_id` rule (task-note.ts). */
const TASK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;
const LF = 0x0a;
const CR = 0x0d;

const ENVELOPE_KEYS = ['at', 'event_schema_version', 'payload', 'prev_hash', 'seq', 'type'];
const STATE_KEYS = ['anchor', 'position', 'run_id', 'state_schema_version'];
const GENESIS_KEYS = [
  'base_commit',
  'max_repair_rounds',
  'risk',
  'run_id',
  'task_id',
  'task_input_digest',
  'task_path',
];
const BINDING_KEYS = ['base_commit', 'plan_digest', 'run_id', 'task_input_digest', 'task_path'];
/** Version 3 `round_ready` and `round_approved` payload keys. */
const ROUND_EVIDENCE_KEYS = ['changes_digest', 'round', 'round_digest'];
/** Lifecycle events whose payload is `{}`. */
const BARE_TYPES: ReadonlySet<string> = new Set([
  'start_round',
  'implementation_finished',
  'verification_passed',
  'review_passed',
  'changes_requested',
  'inputs_changed',
  'process_died',
  'abort',
]);

/**
 * Version 2: the lifecycle state in which each kind of call may be reserved
 * or refused. Keys are the OpenAI call types and the Claude Code provider.
 * Settlements are not gated.
 */
export const BUDGET_STATE_MATRIX = Object.freeze({
  plan: 'planning',
  review: 'reviewing',
  claude_code: 'implementing',
} as const satisfies Readonly<Record<string, RunState>>);

/** Runs created by this module; the encoder accepts only these. */
const ISSUED = new WeakSet<VerifiedRun>();

/** What an issued run carries beside its `VerifiedRun` fields. */
interface RunMeta {
  readonly version: EventSchemaVersion;
  /** `undefined` for version 1. */
  readonly budget: RunBudgetEvidence | undefined;
  /** Version 3: recorded round evidence in round order; empty otherwise. */
  readonly rounds: readonly RecordedRoundEvidence[];
  /** Version 3: whether `summary_collision` was recorded. */
  readonly summaryCollision: boolean;
  /**
   * Version 2: the reason of a replayed `budget_refused` that the next event
   * must pause with; `undefined` when no pause is owed.
   */
  readonly pendingPause: PauseReason | undefined;
}

/** Set for every issued run, together with `ISSUED`. */
const META = new WeakMap<VerifiedRun, RunMeta>();

// ---------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------

/**
 * Verifies a run record's bytes against the run id the caller expects.
 * `state` is `undefined` when `state.json` is absent.
 */
export function verifyRunRecord(
  expectedRunId: string,
  events: Uint8Array,
  state: Uint8Array | undefined,
  limits?: Partial<RunRecordLimits>,
): RunRecordVerdict {
  const max = resolveLimits(limits);
  if (!(events instanceof Uint8Array) || (state !== undefined && !(state instanceof Uint8Array))) {
    return inconsistent('malformed_line');
  }
  if (
    events.length > max.maxLogBytes ||
    (state !== undefined && state.length > max.maxStateBytes)
  ) {
    return inconsistent('too_large');
  }
  const lines = splitLines(events, max);
  if (typeof lines === 'string') {
    return inconsistent(lines);
  }

  let run: Builder | undefined;
  for (const [seq, bytes] of lines.entries()) {
    const parsed = parseCanonical(bytes, 'line');
    if (typeof parsed === 'string') {
      return inconsistent(parsed);
    }
    const envelope = readEnvelope(parsed.value);
    if (envelope === undefined) {
      return inconsistent(seq === 0 ? 'bad_genesis' : 'bad_envelope');
    }
    // Mixed versions: refused where version 1 refused any other version.
    if (run !== undefined && envelope.version !== run.version) {
      return inconsistent('bad_envelope');
    }
    if (envelope.seq !== seq) {
      return inconsistent(seq === 0 ? 'bad_genesis' : 'sequence_mismatch');
    }
    if (run === undefined) {
      if (envelope.prevHash !== ZERO_HASH || envelope.type !== 'run_created') {
        return inconsistent('bad_genesis');
      }
      const genesis = readGenesisPayload(envelope.payload);
      if (genesis === undefined) {
        return inconsistent('bad_genesis');
      }
      if (genesis.runId !== expectedRunId) {
        return inconsistent('run_id_mismatch');
      }
      run = startBuilder(genesis, envelope.version);
    } else {
      if (envelope.prevHash !== run.anchor.hash) {
        return inconsistent('prev_hash_mismatch');
      }
      if (envelope.type === 'run_created') {
        return inconsistent('bad_genesis');
      }
      if (run.ledger !== undefined && isBudgetEventType(envelope.type)) {
        const applied = applyBudget(run, run.ledger, envelope.type, envelope.payload);
        if (applied !== undefined) {
          return inconsistent(applied);
        }
      } else if (run.version === ROUND_EVENT_SCHEMA_VERSION && isAnnotationType(envelope.type)) {
        const note = readAnnotation(envelope.type, envelope.payload);
        if (note === undefined) {
          return inconsistent('bad_envelope');
        }
        const applied = applyAnnotation(run, note);
        if (applied !== undefined) {
          return inconsistent(applied);
        }
      } else {
        const event = readWireEvent(envelope.type, envelope.payload, run.version);
        if (event === undefined) {
          return inconsistent('bad_envelope');
        }
        const paired = checkPausePairing(run, event.lifecycle);
        if (paired !== undefined) {
          return inconsistent(paired);
        }
        const applied = applyEvent(run, event);
        if (applied !== undefined) {
          return inconsistent(applied);
        }
      }
    }
    run.anchor = { seq, hash: parsed.sha256 };
    run.eventCount = seq + 1;
    run.logBytes += bytes.length + 1;
    run.largestLineBytes = Math.max(run.largestLineBytes, bytes.length);
  }
  if (run === undefined) {
    return inconsistent('bad_genesis');
  }

  if (state === undefined) {
    return inconsistent('missing_state');
  }
  const parsedState = parseCanonical(state, 'state');
  if (typeof parsedState === 'string') {
    return inconsistent('malformed_state');
  }
  const recorded = readState(parsedState.value);
  if (recorded === undefined) {
    return inconsistent('malformed_state');
  }
  if (recorded.runId !== expectedRunId) {
    return inconsistent('run_id_mismatch');
  }
  if (recorded.anchor.seq !== run.anchor.seq || recorded.anchor.hash !== run.anchor.hash) {
    return inconsistent('anchor_mismatch');
  }
  if (!samePosition(recorded.position, run.position)) {
    return inconsistent('state_mismatch');
  }
  return { ok: true, run: issue(run) };
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

/**
 * The first event and state of a new run, at audit time `at`. The run's
 * event schema version is fixed here: 1 unless `options` selects 2.
 */
export function encodeGenesis(
  genesis: RunGenesis,
  at: string,
  limits?: Partial<RunRecordLimits>,
  options?: GenesisOptions,
): EncodeResult {
  const max = resolveLimits(limits);
  const version = resolveGenesisOptions(options);
  const checked = readGenesisInput(genesis);
  if (checked === undefined) {
    return refused('bad_genesis');
  }
  if (!isTimestamp(at)) {
    return refused('bad_timestamp');
  }
  const run = startBuilder(checked, version);
  return finishWrite(run, 0, ZERO_HASH, 'run_created', genesisPayload(checked), at, max);
}

/**
 * The next event and state after `run`, at audit time `at`. `run` must come
 * from this module. The event goes through the same validation as replay.
 */
export function encodeNext(
  run: VerifiedRun,
  event: RecordEvent,
  at: string,
  limits?: Partial<RunRecordLimits>,
): EncodeResult {
  const max = resolveLimits(limits);
  if (!ISSUED.has(run)) {
    return refused('unverified_run');
  }
  if (!isTimestamp(at)) {
    return refused('bad_timestamp');
  }
  if (isRecord(event) && event.type === 'budget') {
    return encodeBudgetNext(run, event, at, max);
  }
  const version = metaOf(run).version;
  if (isRecord(event) && isAnnotationType(event.type)) {
    const note = version === ROUND_EVENT_SCHEMA_VERSION ? readAnnotationInput(event) : undefined;
    if (note === undefined) {
      return refused('bad_event');
    }
    const next = copyBuilder(run);
    const applied = applyAnnotation(next, note);
    if (applied !== undefined) {
      return refused(applied);
    }
    return finishWrite(next, run.eventCount, run.anchor.hash, note.type, note.payload, at, max);
  }
  const wire = readRecordEventInput(event, version);
  if (wire === undefined) {
    return refused('bad_event');
  }
  const next = copyBuilder(run);
  if (checkPausePairing(next, wire.lifecycle) !== undefined) {
    return refused('budget_inconsistent');
  }
  const applied = applyEvent(next, wire);
  if (applied !== undefined) {
    return refused(applied);
  }
  return finishWrite(next, run.eventCount, run.anchor.hash, wire.type, wire.payload, at, max);
}

/**
 * A budget append: version 2 only. The record is encoded by the codec, then
 * applied through the same `applyBudgetEvent` replay uses, to a copy of the
 * run's ledger; the run itself is never changed.
 */
function encodeBudgetNext(
  run: VerifiedRun,
  event: Record<string, unknown>,
  at: string,
  max: RunRecordLimits,
): EncodeResult {
  const next = copyBuilder(run);
  if (next.ledger === undefined || !hasExactKeys(event, ['record', 'type'])) {
    return refused('bad_event');
  }
  let encoded: EncodedBudgetEvent;
  try {
    encoded = encodeBudgetEvent(event.record as BudgetRecord);
  } catch (error) {
    if (error instanceof TypeError) {
      return refused('budget_inconsistent');
    }
    throw error;
  }
  if (applyBudget(next, next.ledger, encoded.type, encoded.payload) !== undefined) {
    return refused('budget_inconsistent');
  }
  return finishWrite(next, run.eventCount, run.anchor.hash, encoded.type, encoded.payload, at, max);
}

// ---------------------------------------------------------------------------
// Evidence for approval binding and budget
// ---------------------------------------------------------------------------

/** The run's event schema version. Throws for a run this module did not create. */
export function eventSchemaVersionFor(run: VerifiedRun): EventSchemaVersion {
  return metaOf(run).version;
}

/**
 * The verified budget evidence of a version 2 run, or `undefined` for a
 * version 1 run. Throws for a run this module did not create.
 */
export function budgetEvidenceFor(run: VerifiedRun): RunBudgetEvidence | undefined {
  return metaOf(run).budget;
}

/**
 * The `approve` evidence for a verified run: `undefined` before
 * `plan_ready` (no plan can be pending). Throws for a run this module did
 * not create.
 */
export function recordedRunFor(run: VerifiedRun): RecordedRun | undefined {
  assertIssued(run);
  if (run.planDigest === undefined) {
    return undefined;
  }
  const pending = pendingApproval(run.position);
  return Object.freeze({
    runId: run.genesis.runId,
    taskId: run.genesis.taskId,
    taskPath: run.genesis.taskPath,
    taskInputDigest: run.genesis.taskInputDigest,
    planDigest: run.planDigest,
    baseCommit: run.genesis.baseCommit,
    pending: Object.freeze(pending === undefined ? [] : [pending]),
  });
}

/**
 * The verified plan-approval binding, for `checkRoundStart`, or `undefined`
 * if the run has none. Throws for a run this module did not create.
 */
export function bindingFor(run: VerifiedRun): ApprovalBinding | undefined {
  assertIssued(run);
  return run.binding;
}

/**
 * Version 3: the recorded round evidence, in round order, each with whether
 * a bound approval follows it. Empty for versions 1 and 2, whose replayed
 * round approvals are ordering evidence only. Throws for a run this module
 * did not create.
 */
export function roundEvidenceFor(run: VerifiedRun): readonly RecordedRoundEvidence[] {
  return metaOf(run).rounds;
}

/**
 * Version 3: whether `summary_collision` was recorded. Throws for a run this
 * module did not create.
 */
export function summaryCollisionFor(run: VerifiedRun): boolean {
  return metaOf(run).summaryCollision;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

interface Builder {
  genesis: RunGenesis;
  position: RunPosition;
  anchor: RunAnchor;
  eventCount: number;
  logBytes: number;
  largestLineBytes: number;
  planDigest: string | undefined;
  binding: ApprovalBinding | undefined;
  rounds: number[];
  version: EventSchemaVersion;
  /** The replayed budget ledger; `undefined` exactly for version 1. */
  ledger: BudgetLedger | undefined;
  budgetRecords: BudgetRecord[];
  /** Version 2: the reason the next event must pause with, if any. */
  pendingPause: PauseReason | undefined;
  /** Version 3: recorded round evidence, in round order. */
  roundEvidence: RecordedRoundEvidence[];
  /** Version 3: whether `summary_collision` was recorded. */
  summaryCollision: boolean;
}

/** A replayable event: its wire form and its lifecycle event. */
interface WireEvent {
  readonly type: string;
  readonly payload: { readonly [key: string]: CanonicalJsonValue };
  readonly lifecycle: RunEvent;
  readonly planDigest?: string;
  readonly binding?: ApprovalBinding;
  /** Version 3 `round_approved`: the digests it binds. */
  readonly roundBinding?: { readonly roundDigest: string; readonly changesDigest: string };
}

/** A version 3 event that never changes the position. */
type Annotation =
  | {
      readonly type: 'round_ready';
      readonly payload: { readonly [key: string]: CanonicalJsonValue };
      readonly evidence: {
        readonly round: number;
        readonly roundDigest: string;
        readonly changesDigest: string;
      };
    }
  | {
      readonly type: 'summary_collision';
      readonly payload: { readonly [key: string]: CanonicalJsonValue };
    };

const ANNOTATION_TYPES: ReadonlySet<string> = new Set(['round_ready', 'summary_collision']);

function isAnnotationType(type: unknown): type is Annotation['type'] {
  return typeof type === 'string' && ANNOTATION_TYPES.has(type);
}

function startBuilder(genesis: RunGenesis, version: EventSchemaVersion): Builder {
  return {
    genesis,
    position: Object.freeze({
      state: 'planning',
      round: 0,
      risk: genesis.risk,
      maxRepairRounds: genesis.maxRepairRounds,
    }),
    anchor: { seq: -1, hash: ZERO_HASH },
    eventCount: 0,
    logBytes: 0,
    largestLineBytes: 0,
    planDigest: undefined,
    binding: undefined,
    rounds: [],
    version,
    ledger: version === EVENT_SCHEMA_VERSION ? undefined : createBudgetLedger(),
    budgetRecords: [],
    pendingPause: undefined,
    roundEvidence: [],
    summaryCollision: false,
  };
}

function copyBuilder(run: VerifiedRun): Builder {
  const meta = metaOf(run);
  return {
    genesis: run.genesis,
    position: run.position,
    anchor: run.anchor,
    eventCount: run.eventCount,
    logBytes: run.logBytes,
    largestLineBytes: run.largestLineBytes,
    planDigest: run.planDigest,
    binding: run.binding,
    rounds: [...run.replayedRoundApprovals],
    version: meta.version,
    ledger: meta.budget?.ledger,
    budgetRecords: meta.budget === undefined ? [] : [...meta.budget.records],
    pendingPause: meta.pendingPause,
    roundEvidence: [...meta.rounds],
    summaryCollision: meta.summaryCollision,
  };
}

/**
 * Applies one version 2 budget event to `ledger` through the codec's
 * incremental replay, which decodes the payload first. Any failure is one
 * fixed reason; the codec's own failure code is not passed on. A budget
 * event while a pause is owed is refused; a refusal is accepted only if the
 * lifecycle would take its matching pause, and then makes that pause owed.
 */
function applyBudget(
  run: Builder,
  ledger: BudgetLedger,
  type: string,
  payload: unknown,
): 'budget_inconsistent' | undefined {
  if (run.pendingPause !== undefined) {
    return 'budget_inconsistent';
  }
  let step: BudgetStepResult;
  try {
    step = applyBudgetEvent(ledger, type, payload);
  } catch (error) {
    // The ledger throws only for inputs the decoder already excludes; fail
    // closed rather than let recorded bytes raise an exception.
    if (error instanceof TypeError) {
      return 'budget_inconsistent';
    }
    throw error;
  }
  if (!step.ok || !budgetStateAllows(run.position.state, step.record)) {
    return 'budget_inconsistent';
  }
  let owed: PauseReason | undefined;
  if (step.record.type === 'budget_refused') {
    owed = step.record.reason;
    if (!transition(run.position, { type: 'budget_paused', reason: owed }).ok) {
      return 'budget_inconsistent';
    }
  }
  run.ledger = step.ledger;
  run.budgetRecords.push(step.record);
  run.pendingPause = owed;
  return undefined;
}

/**
 * The version 2 state matrix: a reservation or refusal only in its call's
 * state (`BUDGET_STATE_MATRIX`); a settlement in any state.
 */
function budgetStateAllows(state: RunState, record: BudgetRecord): boolean {
  if (record.type === 'budget_settled') {
    return true;
  }
  const kind = record.provider === 'openai' ? record.callType : record.provider;
  return BUDGET_STATE_MATRIX[kind] === state;
}

/**
 * Version 2 pairing for a lifecycle event: while a pause is owed, only
 * `budget_paused` with the owed reason may follow; otherwise no
 * `budget_paused` may appear at all. Clears the owed pause on a match. The
 * caller then applies the event, which the refusal check made legal.
 */
function checkPausePairing(run: Builder, event: RunEvent): 'budget_inconsistent' | undefined {
  if (run.version === EVENT_SCHEMA_VERSION) {
    return undefined;
  }
  const owed = run.pendingPause;
  if (owed === undefined) {
    return event.type === 'budget_paused' ? 'budget_inconsistent' : undefined;
  }
  if (event.type !== 'budget_paused' || event.reason !== owed) {
    return 'budget_inconsistent';
  }
  run.pendingPause = undefined;
  return undefined;
}

/**
 * Applies one non-genesis event: the lifecycle transition, then the plan
 * digest, binding consistency or round bookkeeping. Returns a reason on
 * failure.
 */
function applyEvent(
  run: Builder,
  event: WireEvent,
): 'illegal_transition' | 'binding_inconsistent' | 'round_evidence_inconsistent' | undefined {
  const moved = transition(run.position, event.lifecycle);
  if (!moved.ok) {
    return 'illegal_transition';
  }
  if (event.roundBinding !== undefined && event.lifecycle.type === 'round_approved') {
    // Version 3: the approval must name the exact evidence recorded for the
    // pending round, which no earlier approval used.
    const round = event.lifecycle.round;
    const index = run.roundEvidence.findIndex((item) => item.round === round);
    const recorded = run.roundEvidence[index];
    if (
      recorded === undefined ||
      recorded.approved ||
      recorded.roundDigest !== event.roundBinding.roundDigest ||
      recorded.changesDigest !== event.roundBinding.changesDigest
    ) {
      return 'round_evidence_inconsistent';
    }
    run.roundEvidence[index] = Object.freeze({ ...recorded, approved: true });
  }
  if (event.planDigest !== undefined) {
    run.planDigest = event.planDigest;
  }
  if (event.binding !== undefined) {
    const expected = run.planDigest;
    const { genesis } = run;
    const b = event.binding;
    if (
      expected === undefined ||
      b.runId !== genesis.runId ||
      b.taskPath !== genesis.taskPath ||
      b.taskInputDigest !== genesis.taskInputDigest ||
      b.planDigest !== expected ||
      b.baseCommit !== genesis.baseCommit
    ) {
      return 'binding_inconsistent';
    }
    run.binding = event.binding;
  }
  if (event.lifecycle.type === 'round_approved') {
    run.rounds.push(event.lifecycle.round);
  }
  run.position = moved.next;
  return undefined;
}

/**
 * Applies a version 3 annotation (`round_ready`, `summary_collision`). Never
 * changes the position. Returns a reason on failure.
 */
function applyAnnotation(
  run: Builder,
  note: Annotation,
): 'budget_inconsistent' | 'round_evidence_inconsistent' | 'illegal_transition' | undefined {
  if (run.pendingPause !== undefined) {
    return 'budget_inconsistent';
  }
  if (note.type === 'summary_collision') {
    if (run.summaryCollision) {
      return 'illegal_transition';
    }
    run.summaryCollision = true;
    return undefined;
  }
  const { round, roundDigest, changesDigest } = note.evidence;
  const { state, round: pending } = run.position;
  if (state !== 'awaiting_round_approval' || round !== pending) {
    return 'illegal_transition';
  }
  if (run.roundEvidence.some((item) => item.round === round)) {
    return 'round_evidence_inconsistent';
  }
  // Rounds are recorded in order; a repair round follows an approved round.
  const last = run.roundEvidence[run.roundEvidence.length - 1];
  if (round === 0 ? last !== undefined : last?.round !== round - 1 || !last.approved) {
    return 'round_evidence_inconsistent';
  }
  run.roundEvidence.push(Object.freeze({ round, roundDigest, changesDigest, approved: false }));
  return undefined;
}

function readAnnotation(type: string, payload: Record<string, unknown>): Annotation | undefined {
  if (type === 'summary_collision') {
    return hasExactKeys(payload, []) ? { type, payload: {} } : undefined;
  }
  if (type !== 'round_ready' || !hasExactKeys(payload, ROUND_EVIDENCE_KEYS)) {
    return undefined;
  }
  return roundReady(payload.round, payload.round_digest, payload.changes_digest);
}

function readAnnotationInput(event: Record<string, unknown>): Annotation | undefined {
  if (event.type === 'summary_collision') {
    return hasExactKeys(event, ['type']) ? { type: 'summary_collision', payload: {} } : undefined;
  }
  if (!hasExactKeys(event, ['changesDigest', 'round', 'roundDigest', 'type'])) {
    return undefined;
  }
  return roundReady(event.round, event.roundDigest, event.changesDigest);
}

function roundReady(
  round: unknown,
  roundDigest: unknown,
  changesDigest: unknown,
): Annotation | undefined {
  if (!isRound(round) || !isDigest(roundDigest) || !isDigest(changesDigest)) {
    return undefined;
  }
  return {
    type: 'round_ready',
    payload: { changes_digest: changesDigest, round, round_digest: roundDigest },
    evidence: Object.freeze({ round, roundDigest, changesDigest }),
  };
}

function isRound(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function finishWrite(
  run: Builder,
  seq: number,
  prevHash: string,
  type: string,
  payload: { readonly [key: string]: CanonicalJsonValue },
  at: string,
  max: RunRecordLimits,
): EncodeResult {
  const line = canonicalize({
    at,
    event_schema_version: run.version,
    payload,
    prev_hash: prevHash,
    seq,
    type,
  });
  if (!line.ok) {
    return refused('bad_event');
  }
  const lineBytes = line.document.byteLength;
  // Every limit applies to the whole log after the append, as verification
  // applies it: the largest line so far, the event count and total bytes.
  const largestLineBytes = Math.max(run.largestLineBytes, lineBytes);
  if (
    largestLineBytes > max.maxLineBytes ||
    seq + 1 > max.maxEvents ||
    run.logBytes + lineBytes + 1 > max.maxLogBytes
  ) {
    return refused('too_large');
  }
  run.anchor = { seq, hash: line.document.sha256 };
  run.eventCount = seq + 1;
  run.logBytes += lineBytes + 1;
  run.largestLineBytes = largestLineBytes;
  const state = canonicalize({
    anchor: { hash: run.anchor.hash, seq },
    position: {
      max_repair_rounds: run.position.maxRepairRounds,
      risk: run.position.risk,
      round: run.position.round,
      state: run.position.state,
    },
    run_id: run.genesis.runId,
    state_schema_version: STATE_SCHEMA_VERSION,
  });
  if (!state.ok || state.document.byteLength > max.maxStateBytes) {
    return refused('too_large');
  }
  const out = new Uint8Array(lineBytes + 1);
  out.set(line.document.bytes());
  out[lineBytes] = LF;
  return { ok: true, line: out, state: state.document.bytes(), run: issue(run) };
}

/** Freezes a builder into a verified run and records it as issued. */
function issue(run: Builder): VerifiedRun {
  const verified: VerifiedRun = Object.freeze({
    genesis: run.genesis,
    position: run.position,
    anchor: Object.freeze({ seq: run.anchor.seq, hash: run.anchor.hash }),
    eventCount: run.eventCount,
    logBytes: run.logBytes,
    largestLineBytes: run.largestLineBytes,
    planDigest: run.planDigest,
    binding: run.binding,
    replayedRoundApprovals: Object.freeze([...run.rounds]),
  });
  const budget: RunBudgetEvidence | undefined =
    run.ledger === undefined
      ? undefined
      : Object.freeze({ ledger: run.ledger, records: Object.freeze([...run.budgetRecords]) });
  META.set(
    verified,
    Object.freeze({
      version: run.version,
      budget,
      pendingPause: run.pendingPause,
      rounds: Object.freeze([...run.roundEvidence]),
      summaryCollision: run.summaryCollision,
    }),
  );
  ISSUED.add(verified);
  return verified;
}

function assertIssued(run: VerifiedRun): void {
  if (!ISSUED.has(run)) {
    throw new TypeError('not a verified run');
  }
}

function metaOf(run: VerifiedRun): RunMeta {
  const meta = ISSUED.has(run) ? META.get(run) : undefined;
  if (meta === undefined) {
    throw new TypeError('not a verified run');
  }
  return meta;
}

/**
 * Splits the log into line byte ranges, checking framing and limits before
 * any parsing. Returns a reason on failure.
 */
function splitLines(events: Uint8Array, max: RunRecordLimits): Uint8Array[] | RunRecordReason {
  if (events.length === 0) {
    return 'bad_genesis';
  }
  if (events[events.length - 1] !== LF) {
    return 'torn_line';
  }
  if (events[0] === 0xef && events[1] === 0xbb && events[2] === 0xbf) {
    return 'invalid_utf8';
  }
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < events.length; i++) {
    if (events[i] !== LF) {
      continue;
    }
    if (lines.length === max.maxEvents) {
      return 'too_large';
    }
    const line = events.subarray(start, i);
    if (line.length > max.maxLineBytes) {
      return 'too_large';
    }
    lines.push(line);
    start = i + 1;
  }
  return lines;
}

/**
 * Strictly decodes and parses one line or the state file, and requires the
 * bytes to be exactly the canonical form of what they parse to.
 */
function parseCanonical(
  bytes: Uint8Array,
  kind: 'line' | 'state',
): { value: unknown; sha256: string } | RunRecordReason {
  const malformed: RunRecordReason = kind === 'line' ? 'malformed_line' : 'malformed_state';
  if (bytes.length === 0 || bytes.includes(CR)) {
    return malformed;
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return kind === 'line' ? 'invalid_utf8' : 'malformed_state';
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return kind === 'line' ? 'invalid_utf8' : 'malformed_state';
  }
  const parsed = parsePlanJson(text);
  if (!parsed.ok) {
    return malformed;
  }
  const canonical = canonicalize(parsed.value as CanonicalJsonValue);
  if (!canonical.ok || canonical.document.text !== text) {
    return kind === 'line' ? 'not_canonical' : 'malformed_state';
  }
  return { value: parsed.value, sha256: canonical.document.sha256 };
}

interface Envelope {
  readonly at: string;
  readonly version: EventSchemaVersion;
  readonly payload: Record<string, unknown>;
  readonly prevHash: string;
  readonly seq: number;
  readonly type: string;
}

function readEnvelope(value: unknown): Envelope | undefined {
  if (!hasExactKeys(value, ENVELOPE_KEYS)) {
    return undefined;
  }
  const { at, event_schema_version: version, payload, prev_hash: prevHash, seq, type } = value;
  if (
    !isEventSchemaVersion(version) ||
    !isTimestamp(at) ||
    !isRecord(payload) ||
    !isDigest(prevHash) ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 0 ||
    typeof type !== 'string'
  ) {
    return undefined;
  }
  return { at, version, payload, prevHash, seq, type };
}

function isEventSchemaVersion(value: unknown): value is EventSchemaVersion {
  return (EVENT_SCHEMA_VERSIONS as readonly unknown[]).includes(value);
}

function readGenesisPayload(payload: Record<string, unknown>): RunGenesis | undefined {
  if (!hasExactKeys(payload, GENESIS_KEYS)) {
    return undefined;
  }
  return checkGenesis({
    runId: payload.run_id,
    taskId: payload.task_id,
    taskPath: payload.task_path,
    taskInputDigest: payload.task_input_digest,
    baseCommit: payload.base_commit,
    risk: payload.risk,
    maxRepairRounds: payload.max_repair_rounds,
  });
}

function readGenesisInput(genesis: unknown): RunGenesis | undefined {
  if (
    !hasExactKeys(genesis, [
      'baseCommit',
      'maxRepairRounds',
      'risk',
      'runId',
      'taskId',
      'taskInputDigest',
      'taskPath',
    ])
  ) {
    return undefined;
  }
  return checkGenesis(genesis);
}

function checkGenesis(fields: Record<string, unknown>): RunGenesis | undefined {
  const { runId, taskId, taskPath, taskInputDigest, baseCommit, risk, maxRepairRounds } = fields;
  if (
    !isRunId(runId) ||
    !isTaskId(taskId) ||
    !isTaskPath(taskPath) ||
    !isDigest(taskInputDigest) ||
    !isCommit(baseCommit) ||
    !(RISKS as readonly unknown[]).includes(risk) ||
    !(maxRepairRounds === 0 || maxRepairRounds === 1 || maxRepairRounds === 2)
  ) {
    return undefined;
  }
  return Object.freeze({
    runId,
    taskId,
    taskPath,
    taskInputDigest,
    baseCommit,
    risk: risk as Risk,
    maxRepairRounds,
  });
}

function genesisPayload(genesis: RunGenesis): { readonly [key: string]: CanonicalJsonValue } {
  return {
    base_commit: genesis.baseCommit,
    max_repair_rounds: genesis.maxRepairRounds,
    risk: genesis.risk,
    run_id: genesis.runId,
    task_id: genesis.taskId,
    task_input_digest: genesis.taskInputDigest,
    task_path: genesis.taskPath,
  };
}

/** A logged event (wire type and payload) as a replayable event. */
function readWireEvent(
  type: string,
  payload: Record<string, unknown>,
  version: EventSchemaVersion,
): WireEvent | undefined {
  switch (type) {
    case 'plan_ready': {
      if (!hasExactKeys(payload, ['plan_digest']) || !isDigest(payload.plan_digest)) {
        return undefined;
      }
      return planReady(payload.plan_digest);
    }
    case 'plan_approved': {
      if (!hasExactKeys(payload, BINDING_KEYS)) {
        return undefined;
      }
      const binding = checkBinding({
        runId: payload.run_id,
        taskPath: payload.task_path,
        taskInputDigest: payload.task_input_digest,
        planDigest: payload.plan_digest,
        baseCommit: payload.base_commit,
      });
      return binding === undefined ? undefined : planApproved(binding);
    }
    default:
      return lifecycleEvent(type, payload, version);
  }
}

/** An encoder input as a replayable event; bare plan events are refused. */
function readRecordEventInput(event: unknown, version: EventSchemaVersion): WireEvent | undefined {
  if (!isRecord(event)) {
    return undefined;
  }
  const { type } = event;
  if (type === 'plan_ready') {
    if (!hasExactKeys(event, ['planDigest', 'type']) || !isDigest(event.planDigest)) {
      return undefined;
    }
    return planReady(event.planDigest);
  }
  if (type === 'plan_approved') {
    if (!hasExactKeys(event, ['binding', 'type'])) {
      return undefined;
    }
    const supplied = event.binding;
    if (
      !hasExactKeys(supplied, ['baseCommit', 'planDigest', 'runId', 'taskInputDigest', 'taskPath'])
    ) {
      return undefined;
    }
    const binding = checkBinding(supplied);
    return binding === undefined ? undefined : planApproved(binding);
  }
  if (typeof type !== 'string') {
    return undefined;
  }
  if (type === 'round_approved' && version === ROUND_EVENT_SCHEMA_VERSION) {
    if (!hasExactKeys(event, ['changesDigest', 'round', 'roundDigest', 'type'])) {
      return undefined;
    }
    return roundApprovedV3(event.round, event.roundDigest, event.changesDigest);
  }
  const { type: _type, ...rest } = event;
  return lifecycleEvent(type, rest, version);
}

/** A version 3 `round_approved`, bound to the round's recorded digests. */
function roundApprovedV3(
  round: unknown,
  roundDigest: unknown,
  changesDigest: unknown,
): WireEvent | undefined {
  if (!isRound(round) || !isDigest(roundDigest) || !isDigest(changesDigest)) {
    return undefined;
  }
  return {
    type: 'round_approved',
    payload: { changes_digest: changesDigest, round, round_digest: roundDigest },
    lifecycle: { type: 'round_approved', round },
    roundBinding: Object.freeze({ roundDigest, changesDigest }),
  };
}

function planReady(planDigest: string): WireEvent {
  return {
    type: 'plan_ready',
    payload: { plan_digest: planDigest },
    lifecycle: { type: 'plan_ready' },
    planDigest,
  };
}

function planApproved(binding: ApprovalBinding): WireEvent {
  return {
    type: 'plan_approved',
    payload: {
      base_commit: binding.baseCommit,
      plan_digest: binding.planDigest,
      run_id: binding.runId,
      task_input_digest: binding.taskInputDigest,
      task_path: binding.taskPath,
    },
    lifecycle: { type: 'plan_approved' },
    binding,
  };
}

/** A lifecycle event other than the plan events, with its exact payload. */
function lifecycleEvent(
  type: string,
  payload: Record<string, unknown>,
  version: EventSchemaVersion,
): WireEvent | undefined {
  if (BARE_TYPES.has(type)) {
    if (!hasExactKeys(payload, [])) {
      return undefined;
    }
    const lifecycle = { type };
    return isValidEvent(lifecycle) ? { type, payload: {}, lifecycle } : undefined;
  }
  if (type === 'round_approved') {
    if (version === ROUND_EVENT_SCHEMA_VERSION) {
      return hasExactKeys(payload, ROUND_EVIDENCE_KEYS)
        ? roundApprovedV3(payload.round, payload.round_digest, payload.changes_digest)
        : undefined;
    }
    if (!hasExactKeys(payload, ['round'])) {
      return undefined;
    }
    const lifecycle = { type, round: payload.round };
    return isValidEvent(lifecycle) && lifecycle.type === 'round_approved'
      ? { type, payload: { round: lifecycle.round }, lifecycle }
      : undefined;
  }
  if (
    type === 'violation' ||
    type === 'budget_paused' ||
    (type === 'run_blocked' && version === ROUND_EVENT_SCHEMA_VERSION)
  ) {
    if (!hasExactKeys(payload, ['reason'])) {
      return undefined;
    }
    const lifecycle = { type, reason: payload.reason };
    return isValidEvent(lifecycle) &&
      (lifecycle.type === 'violation' ||
        lifecycle.type === 'budget_paused' ||
        lifecycle.type === 'run_blocked')
      ? { type, payload: { reason: lifecycle.reason }, lifecycle }
      : undefined;
  }
  return undefined;
}

function checkBinding(fields: Record<string, unknown>): ApprovalBinding | undefined {
  const { runId, taskPath, taskInputDigest, planDigest, baseCommit } = fields;
  if (
    !isRunId(runId) ||
    !isTaskPath(taskPath) ||
    !isDigest(taskInputDigest) ||
    !isDigest(planDigest) ||
    !isCommit(baseCommit)
  ) {
    return undefined;
  }
  return Object.freeze({ runId, taskPath, taskInputDigest, planDigest, baseCommit });
}

interface RecordedState {
  readonly runId: string;
  readonly anchor: RunAnchor;
  readonly position: RunPosition;
}

function readState(value: unknown): RecordedState | undefined {
  if (!hasExactKeys(value, STATE_KEYS)) {
    return undefined;
  }
  const { anchor, position, run_id: runId, state_schema_version: version } = value;
  if (version !== STATE_SCHEMA_VERSION || !isRunId(runId)) {
    return undefined;
  }
  if (!hasExactKeys(anchor, ['hash', 'seq'])) {
    return undefined;
  }
  const { hash, seq } = anchor;
  if (!isDigest(hash) || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    return undefined;
  }
  if (!hasExactKeys(position, ['max_repair_rounds', 'risk', 'round', 'state'])) {
    return undefined;
  }
  const recorded = {
    state: position.state,
    round: position.round,
    risk: position.risk,
    maxRepairRounds: position.max_repair_rounds,
  };
  if (!isValidPosition(recorded)) {
    return undefined;
  }
  return { runId, anchor: { seq, hash }, position: recorded };
}

function samePosition(a: RunPosition, b: RunPosition): boolean {
  return (
    a.state === b.state &&
    a.round === b.round &&
    a.risk === b.risk &&
    a.maxRepairRounds === b.maxRepairRounds
  );
}

/**
 * Limits no looser than `RUN_RECORD_LIMITS`. Throws `RangeError` for an
 * options value that is not a plain object, for any own key that is not
 * one of the four limits (checked by own membership of
 * `RUN_RECORD_LIMITS`, so inherited names such as `constructor`, or an own
 * `__proto__`, are refused), and for any value that is not a non-negative
 * safe integer at most its default. Inherited option values are ignored.
 */
function resolveLimits(limits: Partial<RunRecordLimits> | undefined): RunRecordLimits {
  if (limits === undefined) {
    return RUN_RECORD_LIMITS;
  }
  if (!isRecord(limits)) {
    throw new RangeError('run-record limits must be an object');
  }
  for (const key of Reflect.ownKeys(limits)) {
    if (typeof key !== 'string' || !Object.hasOwn(RUN_RECORD_LIMITS, key)) {
      throw new RangeError('unknown run-record limit');
    }
  }
  const pick = (key: keyof RunRecordLimits): number => {
    const ceiling = RUN_RECORD_LIMITS[key];
    if (!Object.hasOwn(limits, key)) {
      return ceiling;
    }
    const value: unknown = limits[key];
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > ceiling) {
      throw new RangeError('run-record limits may only be tightened');
    }
    return value;
  };
  return Object.freeze({
    maxLineBytes: pick('maxLineBytes'),
    maxEvents: pick('maxEvents'),
    maxLogBytes: pick('maxLogBytes'),
    maxStateBytes: pick('maxStateBytes'),
  });
}

/**
 * The run's event schema version from the genesis options: 1 when they or
 * the key are absent. Throws `RangeError`, as for limits, for options that
 * are not a plain object, for any own key other than `eventSchemaVersion`
 * (symbols and `__proto__` included), and for a version other than 1, 2 or 3.
 * An inherited value is ignored.
 */
function resolveGenesisOptions(options: GenesisOptions | undefined): EventSchemaVersion {
  if (options === undefined) {
    return EVENT_SCHEMA_VERSION;
  }
  if (!isRecord(options)) {
    throw new RangeError('run-record genesis options must be an object');
  }
  for (const key of Reflect.ownKeys(options)) {
    if (key !== 'eventSchemaVersion') {
      throw new RangeError('unknown run-record genesis option');
    }
  }
  if (!Object.hasOwn(options, 'eventSchemaVersion')) {
    return EVENT_SCHEMA_VERSION;
  }
  const version: unknown = options.eventSchemaVersion;
  if (!isEventSchemaVersion(version)) {
    throw new RangeError('unknown run-record event schema version');
  }
  return version;
}

function inconsistent(reason: RunRecordReason): RunRecordVerdict {
  return { ok: false, code: 'run_record_inconsistent', reason };
}

function refused(reason: EncodeRefusal): EncodeResult {
  return { ok: false, code: 'event_refused', reason };
}

/** A plain object with exactly `keys` as its own enumerable string keys. */
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const own = Object.keys(value).sort();
  const want = [...keys].sort();
  return own.length === want.length && own.every((key, i) => key === want[i]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

/** An absolute, syntactically valid note path. */
function isTaskPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && notePathProblem(value) === undefined;
}

/** A real UTC calendar time in `YYYY-MM-DDTHH:MM:SSZ` form. */
function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) {
    return false;
  }
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z');
}
