/**
 * Offline budget event codec and replay (ADR-0014 section 8, Phase 1). Pure:
 * no clock, environment, network or file system, and no price, model name or
 * allowance of its own. Replay calls the budget ledger's own functions
 * (`budget-ledger.ts`) and never repeats its arithmetic or check order.
 * Integration with the run record (schema version 2), the pairing of a
 * refusal with a lifecycle pause, lifecycle transitions and provider calls
 * are later slices; nothing here appends to a log.
 *
 * Money. Every micro-USD figure, and every rate (micro-USD per million
 * tokens), is a JSON string in canonical decimal: `0` or a digit 1-9
 * followed by digits, with no sign, leading zero, fraction, exponent or
 * whitespace, and at most `MAX_MICRO_USD` (2^63 - 1). The decoder checks the
 * type, length, form and bound on the text before converting it; the encoder
 * refuses any value outside the same bound. Token and byte counts are JSON
 * numbers (non-negative safe integers).
 *
 * Payloads. Each `(type, provider)` pair has an exact key set; a key that
 * may be empty holds `null` and is never omitted, so each value has one
 * canonical form. Ids are 1-64 characters from `[A-Za-z0-9._-]` starting
 * with a letter or digit; model names are 1-128 from `[A-Za-z0-9._:-]`,
 * likewise.
 * - `budget_reserved`, `openai`: `{provider, attempt_id, call_type, inputs,
 *   estimated_input_tokens, reserved_micro_usd}`.
 * - `budget_reserved`, `claude_code`: `{provider, invocation_id, inputs,
 *   reserved_micro_usd}`.
 * - `budget_settled`, `openai`: `{provider, attempt_id, usage_status,
 *   reported_usage, committed_micro_usd, exceeded_estimate}`.
 * - `budget_settled`, `claude_code`: `{provider, invocation_id,
 *   reported_status, reported_cost_micro_usd, debited_micro_usd,
 *   reported_exceeds_cap}`.
 * - `budget_refused`, `openai`: `{provider, attempt_id, call_type, reason,
 *   detail, evidence, inputs}`; `claude_code`: `{provider, invocation_id,
 *   reason, detail, evidence, inputs}`.
 *
 * Inputs. OpenAI `inputs` are exactly the ledger inputs a reservation reads:
 * `{model, clock, price_taken_at, rates: {input, cached_input, output},
 * bytes_per_token, max_price_age_seconds, input_bytes, max_input_bytes,
 * max_output_tokens, allowance_micro_usd}` (the limits of the event's call
 * type only, the one price entry for its model, and no feature list, since
 * any feature is refused). Claude `inputs` are `{cap_micro_usd,
 * allowance_micro_usd}`. The allowance is the snapshot the ledger was given
 * for that call. No raw provider payload is ever recorded: a malformed usage
 * or cost keeps only its status, and replay passes the fixed sentinel
 * `null` to the ledger to reproduce that path.
 *
 * Derived fields. `estimated_input_tokens`, `reserved_micro_usd`,
 * `committed_micro_usd`, `exceeded_estimate`, `debited_micro_usd`, the
 * report statuses and `reported_exceeds_cap` are recomputed by the ledger and
 * must match. Claude's `reported_cost_micro_usd` is that tool's own figure:
 * it is never a debit, the debit is always the full cap, and the two are
 * totalled separately.
 *
 * Refusal evidence. `evidence` is fixed per detail by the documented
 * allowlists `OPENAI_REFUSAL_EVIDENCE` and `CLAUDE_REFUSAL_EVIDENCE`:
 * - `recomputed_from_inputs`: `inputs` is required; replay runs the ledger
 *   reservation on them and must get exactly the recorded reason and detail.
 * - `recomputed_from_ledger` (OpenAI blocks only): `inputs` is `null`;
 *   replay probes the ledger and must get the recorded block detail.
 * - `asserted`: `inputs` is `null`. Used only where the offending value is
 *   outside the payload grammar (an invalid configuration value, an unpriced
 *   model or feature, an invalid clock or price entry). Replay cannot
 *   recompute the detail; it checks with a ledger probe only that the id is
 *   unused and no OpenAI block is active, since either would have decided the
 *   outcome first. A refusal can only prevent spending.
 * A refusal never consumes its id, as in the ledger.
 *
 * Replay. Events are applied in order to a ledger that starts empty, with
 * the ledger's own allowance snapshot and concurrency semantics: several
 * reservations may be outstanding at once, each counts in full, and a
 * verified prefix may end with outstanding reservations. Totals come from
 * the replayed ledger. The first failure gives one fixed code and its index,
 * never input text and never a partial ledger.
 *
 * **Limit.** Replay proves that recorded figures follow from the recorded
 * inputs through the ledger, in the recorded order. It cannot prove that the
 * inputs matched the operator's price table, configuration or clock at the
 * time, or what any provider billed.
 */
import type { CanonicalJsonValue } from './canonical-json.ts';
import {
  BUDGET_REFUSAL_REASONS,
  CALL_TYPES,
  COST_NOT_ESTIMABLE_DETAILS,
  claudeTotals,
  createBudgetLedger,
  openAiTotals,
  parseUtcSeconds,
  reserveClaude,
  reserveOpenAi,
  settleClaude,
  settleOpenAi,
  type BudgetInsufficientDetail,
  type BudgetLedger,
  type BudgetRefusalReason,
  type CallLimits,
  type CallType,
  type ClaudeBudgetConfig,
  type ClaudeReportStatus,
  type ClaudeReserveResult,
  type ClaudeTotals,
  type CostNotEstimableDetail,
  type LedgerError,
  type MicroUsd,
  type OpenAiBlock,
  type OpenAiRates,
  type OpenAiReservationContext,
  type OpenAiReservationRequest,
  type OpenAiReserveResult,
  type OpenAiTotals,
  type OpenAiUsage,
  type OpenAiUsageStatus,
  type PriceEntry,
} from './budget-ledger.ts';

/** Largest encodable micro-USD figure: 2^63 - 1. */
export const MAX_MICRO_USD: MicroUsd = 9_223_372_036_854_775_807n;
const MAX_MICRO_USD_TEXT = '9223372036854775807';
const MICRO_USD_TEXT = /^(?:0|[1-9][0-9]*)$/;

/** Attempt and invocation ids. */
const BUDGET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_ID_LENGTH = 64;
/** Model names. */
const BUDGET_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_MODEL_LENGTH = 128;
const TIMESTAMP_LENGTH = 20;

export const BUDGET_EVENT_TYPES = Object.freeze([
  'budget_reserved',
  'budget_settled',
  'budget_refused',
] as const);
export type BudgetEventType = (typeof BUDGET_EVENT_TYPES)[number];

export const BUDGET_PROVIDERS = Object.freeze(['openai', 'claude_code'] as const);
export type BudgetProvider = (typeof BUDGET_PROVIDERS)[number];

/** Recorded report statuses, the same names the ledger uses. */
export const REPORT_STATUSES = Object.freeze(['reported', 'missing', 'malformed'] as const);

export const REFUSAL_EVIDENCE_KINDS = Object.freeze([
  'recomputed_from_inputs',
  'recomputed_from_ledger',
  'asserted',
] as const);
export type RefusalEvidence = (typeof REFUSAL_EVIDENCE_KINDS)[number];

export type OpenAiRefusalDetail = CostNotEstimableDetail | 'allowance_invalid' | 'balance';

/** The only evidence each OpenAI refusal detail may carry. Frozen. */
export const OPENAI_REFUSAL_EVIDENCE = Object.freeze({
  ledger_blocked_usage_malformed: 'recomputed_from_ledger',
  ledger_blocked_usage_exceeded: 'recomputed_from_ledger',
  bytes_per_token_invalid: 'asserted',
  max_price_age_invalid: 'asserted',
  input_cap_invalid: 'asserted',
  output_cap_invalid: 'asserted',
  input_size_invalid: 'asserted',
  input_over_limit: 'recomputed_from_inputs',
  feature_unpriced: 'asserted',
  clock_invalid: 'asserted',
  model_unpriced: 'asserted',
  price_category_missing: 'asserted',
  price_category_invalid: 'asserted',
  price_timestamp_invalid: 'asserted',
  price_from_future: 'recomputed_from_inputs',
  price_stale: 'recomputed_from_inputs',
  allowance_invalid: 'asserted',
  balance: 'recomputed_from_inputs',
} as const satisfies Record<OpenAiRefusalDetail, RefusalEvidence>);

/** The only evidence each Claude Code refusal detail may carry. Frozen. */
export const CLAUDE_REFUSAL_EVIDENCE = Object.freeze({
  claude_cap_invalid: 'asserted',
  allowance_invalid: 'asserted',
  balance: 'recomputed_from_inputs',
} as const satisfies Record<BudgetInsufficientDetail, RefusalEvidence>);

/** Fixed replay failure codes. Frozen. */
export const BUDGET_REPLAY_FAILURES = Object.freeze([
  'malformed_event',
  'reservation_id_reused',
  'reservation_unknown',
  'reservation_already_settled',
  'reservation_not_granted',
  'derived_mismatch',
  'refusal_mismatch',
] as const);
export type BudgetReplayFailure = (typeof BUDGET_REPLAY_FAILURES)[number];

export type OpenAiInputs = Readonly<{
  model: string;
  /** Ledger clock, `YYYY-MM-DDTHH:MM:SSZ`; a decision input, not the envelope time. */
  clock: string;
  priceTakenAt: string;
  rates: OpenAiRates;
  bytesPerToken: number;
  maxPriceAgeSeconds: number;
  inputBytes: number;
  maxInputBytes: number;
  maxOutputTokens: number;
  allowance: MicroUsd;
}>;

export type ClaudeInputs = Readonly<{ cap: MicroUsd; allowance: MicroUsd }>;

export type OpenAiReservedRecord = Readonly<{
  type: 'budget_reserved';
  provider: 'openai';
  attemptId: string;
  callType: CallType;
  inputs: OpenAiInputs;
  estimatedInputTokens: number;
  reserved: MicroUsd;
}>;

export type ClaudeReservedRecord = Readonly<{
  type: 'budget_reserved';
  provider: 'claude_code';
  invocationId: string;
  inputs: ClaudeInputs;
  reserved: MicroUsd;
}>;

export type OpenAiSettledRecord = Readonly<{
  type: 'budget_settled';
  provider: 'openai';
  attemptId: string;
  usageStatus: OpenAiUsageStatus;
  /** Reported usage when `usageStatus` is `reported`, otherwise `null`. */
  reportedUsage: OpenAiUsage | null;
  committed: MicroUsd;
  exceededEstimate: boolean;
}>;

export type ClaudeSettledRecord = Readonly<{
  type: 'budget_settled';
  provider: 'claude_code';
  invocationId: string;
  reportedStatus: ClaudeReportStatus;
  /** Claude Code's own figure when reported, otherwise `null`. Never a debit. */
  reportedCost: MicroUsd | null;
  /** Allowance debit: always the full cap. */
  debited: MicroUsd;
  reportedExceedsCap: boolean;
}>;

export type OpenAiRefusedRecord = Readonly<{
  type: 'budget_refused';
  provider: 'openai';
  attemptId: string;
  callType: CallType;
  reason: BudgetRefusalReason;
  detail: OpenAiRefusalDetail;
  evidence: RefusalEvidence;
  /** Required for `recomputed_from_inputs`, otherwise `null`. */
  inputs: OpenAiInputs | null;
}>;

export type ClaudeRefusedRecord = Readonly<{
  type: 'budget_refused';
  provider: 'claude_code';
  invocationId: string;
  reason: 'budget_insufficient';
  detail: BudgetInsufficientDetail;
  evidence: RefusalEvidence;
  /** Required for `recomputed_from_inputs`, otherwise `null`. */
  inputs: ClaudeInputs | null;
}>;

export type BudgetRecord =
  | OpenAiReservedRecord
  | ClaudeReservedRecord
  | OpenAiSettledRecord
  | ClaudeSettledRecord
  | OpenAiRefusedRecord
  | ClaudeRefusedRecord;

export type BudgetPayload = { readonly [key: string]: CanonicalJsonValue };

export type EncodedBudgetEvent = Readonly<{ type: BudgetEventType; payload: BudgetPayload }>;

export type BudgetStepResult =
  | Readonly<{ ok: true; ledger: BudgetLedger; record: BudgetRecord }>
  | Readonly<{ ok: false; failure: BudgetReplayFailure }>;

export type BudgetReplaySummary = Readonly<{
  openAi: OpenAiTotals;
  openAiBlock: OpenAiBlock | null;
  /** `debited` is allowance debit; `reported` is Claude Code's own figure. */
  claude: ClaudeTotals;
  outstandingOpenAi: readonly string[];
  outstandingClaude: readonly string[];
  refusals: Readonly<{ openAi: number; claude: number }>;
}>;

export type BudgetReplaySuccess = Readonly<{
  ok: true;
  ledger: BudgetLedger;
  records: readonly BudgetRecord[];
  summary: BudgetReplaySummary;
}>;

export type BudgetReplayRejection = Readonly<{
  ok: false;
  /** Index of the first event that failed. */
  index: number;
  failure: BudgetReplayFailure;
}>;

export type BudgetReplayResult = BudgetReplaySuccess | BudgetReplayRejection;

/** One wire event as the run record will supply it. */
export type BudgetEventInput = Readonly<{ type: unknown; payload: unknown }>;

// --- Money -------------------------------------------------------------------

/**
 * Canonical decimal text to micro-USD; `undefined` for anything else. The
 * type, length, form and bound are checked on the text before conversion.
 */
export function decodeMicroUsd(value: unknown): MicroUsd | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > MAX_MICRO_USD_TEXT.length) return undefined;
  if (!MICRO_USD_TEXT.test(value)) return undefined;
  if (value.length === MAX_MICRO_USD_TEXT.length && value > MAX_MICRO_USD_TEXT) return undefined;
  return BigInt(value);
}

/** Micro-USD to canonical decimal text; throws a `TypeError` outside 0..2^63-1. */
export function encodeMicroUsd(value: MicroUsd): string {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_MICRO_USD) {
    throw new TypeError('budget-record: micro-USD outside the encodable range');
  }
  return value.toString(10);
}

// --- Grammar -----------------------------------------------------------------

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value > 0;
}

function isBudgetId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_ID_LENGTH && BUDGET_ID.test(value);
}

function isModel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_MODEL_LENGTH && BUDGET_MODEL.test(value);
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === TIMESTAMP_LENGTH &&
    parseUtcSeconds(value) !== undefined
  );
}

function hasOwnKey<T extends object>(table: T, key: unknown): key is keyof T {
  return typeof key === 'string' && Object.hasOwn(table, key);
}

/** The object when its own enumerable keys are exactly `keys`. */
function fields(
  value: unknown,
  keys: readonly string[],
): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (Object.keys(value).length !== keys.length) return undefined;
  if (!keys.every((key) => Object.hasOwn(value, key))) return undefined;
  return value as Readonly<Record<string, unknown>>;
}

const OPENAI_INPUT_KEYS = Object.freeze([
  'allowance_micro_usd',
  'bytes_per_token',
  'clock',
  'input_bytes',
  'max_input_bytes',
  'max_output_tokens',
  'max_price_age_seconds',
  'model',
  'price_taken_at',
  'rates',
]);
const RATE_KEYS = Object.freeze(['cached_input', 'input', 'output']);
const CLAUDE_INPUT_KEYS = Object.freeze(['allowance_micro_usd', 'cap_micro_usd']);
const USAGE_KEYS = Object.freeze(['cached_input_tokens', 'input_tokens', 'output_tokens']);

function readOpenAiInputs(value: unknown): OpenAiInputs | undefined {
  const f = fields(value, OPENAI_INPUT_KEYS);
  if (f === undefined) return undefined;
  const r = fields(f.rates, RATE_KEYS);
  if (r === undefined) return undefined;
  const input = decodeMicroUsd(r.input);
  const cachedInput = decodeMicroUsd(r.cached_input);
  const output = decodeMicroUsd(r.output);
  const allowance = decodeMicroUsd(f.allowance_micro_usd);
  const { model, clock, bytes_per_token: bytesPerToken } = f;
  const { price_taken_at: priceTakenAt, max_price_age_seconds: maxPriceAgeSeconds } = f;
  const { input_bytes: inputBytes, max_input_bytes: maxInputBytes } = f;
  const maxOutputTokens = f.max_output_tokens;
  if (input === undefined || cachedInput === undefined || output === undefined) return undefined;
  if (allowance === undefined || !isModel(model)) return undefined;
  if (!isTimestamp(clock) || !isTimestamp(priceTakenAt)) return undefined;
  if (!isPositiveSafeInteger(bytesPerToken) || !isPositiveSafeInteger(maxPriceAgeSeconds)) {
    return undefined;
  }
  if (!isNonNegativeSafeInteger(inputBytes) || !isPositiveSafeInteger(maxInputBytes)) {
    return undefined;
  }
  if (!isPositiveSafeInteger(maxOutputTokens)) return undefined;
  return Object.freeze({
    model,
    clock,
    priceTakenAt,
    rates: Object.freeze({ input, cachedInput, output }),
    bytesPerToken,
    maxPriceAgeSeconds,
    inputBytes,
    maxInputBytes,
    maxOutputTokens,
    allowance,
  });
}

function readClaudeInputs(value: unknown): ClaudeInputs | undefined {
  const f = fields(value, CLAUDE_INPUT_KEYS);
  if (f === undefined) return undefined;
  const cap = decodeMicroUsd(f.cap_micro_usd);
  const allowance = decodeMicroUsd(f.allowance_micro_usd);
  if (cap === undefined || allowance === undefined) return undefined;
  return Object.freeze({ cap, allowance });
}

function readUsage(value: unknown): OpenAiUsage | undefined {
  const f = fields(value, USAGE_KEYS);
  if (f === undefined) return undefined;
  const { input_tokens: inputTokens, cached_input_tokens: cachedInputTokens } = f;
  const outputTokens = f.output_tokens;
  if (!isNonNegativeSafeInteger(inputTokens) || !isNonNegativeSafeInteger(cachedInputTokens)) {
    return undefined;
  }
  if (!isNonNegativeSafeInteger(outputTokens)) return undefined;
  return Object.freeze({ inputTokens, cachedInputTokens, outputTokens });
}

function readOpenAiReserved(payload: unknown): OpenAiReservedRecord | undefined {
  const f = fields(payload, [
    'attempt_id',
    'call_type',
    'estimated_input_tokens',
    'inputs',
    'provider',
    'reserved_micro_usd',
  ]);
  if (f === undefined) return undefined;
  const { attempt_id: attemptId, call_type: callType } = f;
  const estimatedInputTokens = f.estimated_input_tokens;
  const inputs = readOpenAiInputs(f.inputs);
  const reserved = decodeMicroUsd(f.reserved_micro_usd);
  if (!isBudgetId(attemptId) || !isOneOf(CALL_TYPES, callType)) return undefined;
  if (!isNonNegativeSafeInteger(estimatedInputTokens)) return undefined;
  if (inputs === undefined || reserved === undefined) return undefined;
  return Object.freeze({
    type: 'budget_reserved',
    provider: 'openai',
    attemptId,
    callType,
    inputs,
    estimatedInputTokens,
    reserved,
  });
}

function readClaudeReserved(payload: unknown): ClaudeReservedRecord | undefined {
  const f = fields(payload, ['inputs', 'invocation_id', 'provider', 'reserved_micro_usd']);
  if (f === undefined) return undefined;
  const invocationId = f.invocation_id;
  const inputs = readClaudeInputs(f.inputs);
  const reserved = decodeMicroUsd(f.reserved_micro_usd);
  if (!isBudgetId(invocationId) || inputs === undefined || reserved === undefined) {
    return undefined;
  }
  return Object.freeze({
    type: 'budget_reserved',
    provider: 'claude_code',
    invocationId,
    inputs,
    reserved,
  });
}

function readOpenAiSettled(payload: unknown): OpenAiSettledRecord | undefined {
  const f = fields(payload, [
    'attempt_id',
    'committed_micro_usd',
    'exceeded_estimate',
    'provider',
    'reported_usage',
    'usage_status',
  ]);
  if (f === undefined) return undefined;
  const { attempt_id: attemptId, usage_status: usageStatus } = f;
  const exceededEstimate = f.exceeded_estimate;
  const committed = decodeMicroUsd(f.committed_micro_usd);
  if (!isBudgetId(attemptId) || !isOneOf(REPORT_STATUSES, usageStatus)) return undefined;
  if (typeof exceededEstimate !== 'boolean' || committed === undefined) return undefined;
  let reportedUsage: OpenAiUsage | null = null;
  if (usageStatus === 'reported') {
    const usage = readUsage(f.reported_usage);
    if (usage === undefined) return undefined;
    reportedUsage = usage;
  } else if (f.reported_usage !== null) {
    return undefined;
  }
  return Object.freeze({
    type: 'budget_settled',
    provider: 'openai',
    attemptId,
    usageStatus,
    reportedUsage,
    committed,
    exceededEstimate,
  });
}

function readClaudeSettled(payload: unknown): ClaudeSettledRecord | undefined {
  const f = fields(payload, [
    'debited_micro_usd',
    'invocation_id',
    'provider',
    'reported_cost_micro_usd',
    'reported_exceeds_cap',
    'reported_status',
  ]);
  if (f === undefined) return undefined;
  const { invocation_id: invocationId, reported_status: reportedStatus } = f;
  const reportedExceedsCap = f.reported_exceeds_cap;
  const debited = decodeMicroUsd(f.debited_micro_usd);
  if (!isBudgetId(invocationId) || !isOneOf(REPORT_STATUSES, reportedStatus)) return undefined;
  if (typeof reportedExceedsCap !== 'boolean' || debited === undefined) return undefined;
  let reportedCost: MicroUsd | null = null;
  if (reportedStatus === 'reported') {
    const cost = decodeMicroUsd(f.reported_cost_micro_usd);
    if (cost === undefined) return undefined;
    reportedCost = cost;
  } else if (f.reported_cost_micro_usd !== null) {
    return undefined;
  }
  return Object.freeze({
    type: 'budget_settled',
    provider: 'claude_code',
    invocationId,
    reportedStatus,
    reportedCost,
    debited,
    reportedExceedsCap,
  });
}

function readOpenAiRefused(payload: unknown): OpenAiRefusedRecord | undefined {
  const f = fields(payload, [
    'attempt_id',
    'call_type',
    'detail',
    'evidence',
    'inputs',
    'provider',
    'reason',
  ]);
  if (f === undefined) return undefined;
  const { attempt_id: attemptId, call_type: callType, reason, detail, evidence } = f;
  if (!isBudgetId(attemptId) || !isOneOf(CALL_TYPES, callType)) return undefined;
  if (!isOneOf(BUDGET_REFUSAL_REASONS, reason)) return undefined;
  if (!hasOwnKey(OPENAI_REFUSAL_EVIDENCE, detail)) return undefined;
  const wantReason = isOneOf(COST_NOT_ESTIMABLE_DETAILS, detail)
    ? 'cost_not_estimable'
    : 'budget_insufficient';
  if (reason !== wantReason || !isOneOf(REFUSAL_EVIDENCE_KINDS, evidence)) return undefined;
  if (evidence !== OPENAI_REFUSAL_EVIDENCE[detail]) return undefined;
  let inputs: OpenAiInputs | null = null;
  if (evidence === 'recomputed_from_inputs') {
    const read = readOpenAiInputs(f.inputs);
    if (read === undefined) return undefined;
    inputs = read;
  } else if (f.inputs !== null) {
    return undefined;
  }
  return Object.freeze({
    type: 'budget_refused',
    provider: 'openai',
    attemptId,
    callType,
    reason,
    detail,
    evidence,
    inputs,
  });
}

function readClaudeRefused(payload: unknown): ClaudeRefusedRecord | undefined {
  const f = fields(payload, [
    'detail',
    'evidence',
    'inputs',
    'invocation_id',
    'provider',
    'reason',
  ]);
  if (f === undefined) return undefined;
  const { invocation_id: invocationId, reason, detail, evidence } = f;
  if (!isBudgetId(invocationId) || reason !== 'budget_insufficient') return undefined;
  if (!hasOwnKey(CLAUDE_REFUSAL_EVIDENCE, detail)) return undefined;
  if (!isOneOf(REFUSAL_EVIDENCE_KINDS, evidence)) return undefined;
  if (evidence !== CLAUDE_REFUSAL_EVIDENCE[detail]) return undefined;
  let inputs: ClaudeInputs | null = null;
  if (evidence === 'recomputed_from_inputs') {
    const read = readClaudeInputs(f.inputs);
    if (read === undefined) return undefined;
    inputs = read;
  } else if (f.inputs !== null) {
    return undefined;
  }
  return Object.freeze({
    type: 'budget_refused',
    provider: 'claude_code',
    invocationId,
    reason: 'budget_insufficient',
    detail,
    evidence,
    inputs,
  });
}

/** True for the three budget event types. */
export function isBudgetEventType(value: unknown): value is BudgetEventType {
  return isOneOf(BUDGET_EVENT_TYPES, value);
}

/** A frozen typed record when `payload` matches the grammar for `type`. */
export function decodeBudgetEvent(type: unknown, payload: unknown): BudgetRecord | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const provider: unknown = (payload as Readonly<Record<string, unknown>>).provider;
  const openAi = provider === 'openai';
  if (!openAi && provider !== 'claude_code') return undefined;
  switch (type) {
    case 'budget_reserved':
      return openAi ? readOpenAiReserved(payload) : readClaudeReserved(payload);
    case 'budget_settled':
      return openAi ? readOpenAiSettled(payload) : readClaudeSettled(payload);
    case 'budget_refused':
      return openAi ? readOpenAiRefused(payload) : readClaudeRefused(payload);
    default:
      return undefined;
  }
}

// --- Encoding ----------------------------------------------------------------

function freezePayload<T extends BudgetPayload>(payload: T): T {
  for (const value of Object.values(payload)) {
    if (typeof value === 'object' && value !== null) Object.freeze(value);
  }
  return Object.freeze(payload);
}

function openAiInputsPayload(inputs: OpenAiInputs): BudgetPayload {
  return {
    model: inputs.model,
    clock: inputs.clock,
    price_taken_at: inputs.priceTakenAt,
    rates: Object.freeze({
      input: encodeMicroUsd(inputs.rates.input),
      cached_input: encodeMicroUsd(inputs.rates.cachedInput),
      output: encodeMicroUsd(inputs.rates.output),
    }),
    bytes_per_token: inputs.bytesPerToken,
    max_price_age_seconds: inputs.maxPriceAgeSeconds,
    input_bytes: inputs.inputBytes,
    max_input_bytes: inputs.maxInputBytes,
    max_output_tokens: inputs.maxOutputTokens,
    allowance_micro_usd: encodeMicroUsd(inputs.allowance),
  };
}

function claudeInputsPayload(inputs: ClaudeInputs): BudgetPayload {
  return {
    cap_micro_usd: encodeMicroUsd(inputs.cap),
    allowance_micro_usd: encodeMicroUsd(inputs.allowance),
  };
}

function usagePayload(usage: OpenAiUsage | null): BudgetPayload | null {
  if (usage === null) return null;
  return {
    input_tokens: usage.inputTokens,
    cached_input_tokens: usage.cachedInputTokens,
    output_tokens: usage.outputTokens,
  };
}

function optionalMicroUsd(value: MicroUsd | null): string | null {
  return value === null ? null : encodeMicroUsd(value);
}

function buildPayload(record: BudgetRecord): BudgetPayload {
  if (record.type === 'budget_reserved') {
    if (record.provider === 'openai') {
      return {
        provider: 'openai',
        attempt_id: record.attemptId,
        call_type: record.callType,
        inputs: freezePayload(openAiInputsPayload(record.inputs)),
        estimated_input_tokens: record.estimatedInputTokens,
        reserved_micro_usd: encodeMicroUsd(record.reserved),
      };
    }
    return {
      provider: 'claude_code',
      invocation_id: record.invocationId,
      inputs: claudeInputsPayload(record.inputs),
      reserved_micro_usd: encodeMicroUsd(record.reserved),
    };
  }
  if (record.type === 'budget_settled') {
    if (record.provider === 'openai') {
      return {
        provider: 'openai',
        attempt_id: record.attemptId,
        usage_status: record.usageStatus,
        reported_usage: usagePayload(record.reportedUsage),
        committed_micro_usd: encodeMicroUsd(record.committed),
        exceeded_estimate: record.exceededEstimate,
      };
    }
    return {
      provider: 'claude_code',
      invocation_id: record.invocationId,
      reported_status: record.reportedStatus,
      reported_cost_micro_usd: optionalMicroUsd(record.reportedCost),
      debited_micro_usd: encodeMicroUsd(record.debited),
      reported_exceeds_cap: record.reportedExceedsCap,
    };
  }
  if (record.provider === 'openai') {
    return {
      provider: 'openai',
      attempt_id: record.attemptId,
      call_type: record.callType,
      reason: record.reason,
      detail: record.detail,
      evidence: record.evidence,
      inputs: record.inputs === null ? null : freezePayload(openAiInputsPayload(record.inputs)),
    };
  }
  return {
    provider: 'claude_code',
    invocation_id: record.invocationId,
    reason: record.reason,
    detail: record.detail,
    evidence: record.evidence,
    inputs: record.inputs === null ? null : claudeInputsPayload(record.inputs),
  };
}

/**
 * The wire payload for a record. Throws a `TypeError` for money outside the
 * encodable range or for any payload the decoder would reject, so the
 * encoder and decoder accept the same values.
 */
export function encodeBudgetEvent(record: BudgetRecord): EncodedBudgetEvent {
  if (typeof record !== 'object' || record === null) {
    throw new TypeError('budget-record: record must be an object');
  }
  if (!isBudgetEventType(record.type) || !isOneOf(BUDGET_PROVIDERS, record.provider)) {
    throw new TypeError('budget-record: unknown record type or provider');
  }
  const payload = freezePayload(buildPayload(record));
  if (decodeBudgetEvent(record.type, payload) === undefined) {
    throw new TypeError('budget-record: record outside the payload grammar');
  }
  return Object.freeze({ type: record.type, payload });
}

// --- Replay ------------------------------------------------------------------

function fail(failure: BudgetReplayFailure): BudgetStepResult {
  return Object.freeze({ ok: false, failure });
}

function done(ledger: BudgetLedger, record: BudgetRecord): BudgetStepResult {
  return Object.freeze({ ok: true, ledger, record });
}

function fromLedgerError(result: LedgerError): BudgetStepResult {
  const code = result.error;
  if (code === 'reservation_id_invalid') return fail('malformed_event');
  return fail(code);
}

function openAiRequest(
  attemptId: string,
  callType: CallType,
  model: string,
  inputBytes: number,
): OpenAiReservationRequest {
  const features: readonly string[] = Object.freeze([]);
  return Object.freeze({ attemptId, callType, model, inputBytes, features });
}

/** The ledger context rebuilt from recorded inputs only. */
function openAiContext(callType: CallType, inputs: OpenAiInputs): OpenAiReservationContext {
  const limits: Partial<Record<CallType, CallLimits>> = {};
  limits[callType] = Object.freeze({
    maxInputBytes: inputs.maxInputBytes,
    maxOutputTokens: inputs.maxOutputTokens,
  });
  const price: PriceEntry = Object.freeze({
    takenAt: inputs.priceTakenAt,
    input: inputs.rates.input,
    cachedInput: inputs.rates.cachedInput,
    output: inputs.rates.output,
  });
  return Object.freeze({
    now: inputs.clock,
    config: Object.freeze({
      allowance: inputs.allowance,
      bytesPerToken: inputs.bytesPerToken,
      maxPriceAgeSeconds: inputs.maxPriceAgeSeconds,
      limits: Object.freeze(limits),
    }),
    prices: new Map([[inputs.model, price]]),
  });
}

function reserveFromInputs(
  ledger: BudgetLedger,
  attemptId: string,
  callType: CallType,
  inputs: OpenAiInputs,
): OpenAiReserveResult {
  const request = openAiRequest(attemptId, callType, inputs.model, inputs.inputBytes);
  return reserveOpenAi(ledger, request, openAiContext(callType, inputs));
}

/**
 * Runs only the ledger's id and block checks: with an empty configuration
 * the next check always refuses `bytes_per_token_invalid`.
 */
function probeOpenAi(
  ledger: BudgetLedger,
  attemptId: string,
  callType: CallType,
): OpenAiReserveResult {
  const context: OpenAiReservationContext = Object.freeze({
    now: '',
    config: Object.freeze({}),
    prices: new Map<string, PriceEntry>(),
  });
  return reserveOpenAi(ledger, openAiRequest(attemptId, callType, '', 0), context);
}

/** The Claude Code configuration rebuilt from recorded inputs only. */
function claudeConfig(inputs: ClaudeInputs): ClaudeBudgetConfig {
  return Object.freeze({ allowance: inputs.allowance, maxBudgetPerInvocation: inputs.cap });
}

/** What `probeOpenAi` and an empty Claude configuration refuse once ids pass. */
const OPENAI_PROBE_DETAIL = 'bytes_per_token_invalid';
const CLAUDE_PROBE_DETAIL = 'claude_cap_invalid';

function expectRefusal(
  ledger: BudgetLedger,
  record: BudgetRecord,
  result: OpenAiReserveResult | ClaudeReserveResult,
  reason: BudgetRefusalReason,
  detail: string,
): BudgetStepResult {
  if (result.ok) return fail('refusal_mismatch');
  if (result.kind === 'error') return fromLedgerError(result);
  if (result.reason !== reason || result.detail !== detail) return fail('refusal_mismatch');
  return done(ledger, record);
}

function applyOpenAiRefusal(ledger: BudgetLedger, record: OpenAiRefusedRecord): BudgetStepResult {
  const { attemptId, callType } = record;
  switch (record.evidence) {
    case 'recomputed_from_inputs': {
      if (record.inputs === null) return fail('malformed_event');
      const result = reserveFromInputs(ledger, attemptId, callType, record.inputs);
      return expectRefusal(ledger, record, result, record.reason, record.detail);
    }
    case 'recomputed_from_ledger': {
      const result = probeOpenAi(ledger, attemptId, callType);
      return expectRefusal(ledger, record, result, record.reason, record.detail);
    }
    case 'asserted': {
      const result = probeOpenAi(ledger, attemptId, callType);
      return expectRefusal(ledger, record, result, 'cost_not_estimable', OPENAI_PROBE_DETAIL);
    }
  }
}

function applyClaudeRefusal(ledger: BudgetLedger, record: ClaudeRefusedRecord): BudgetStepResult {
  const id = record.invocationId;
  switch (record.evidence) {
    case 'recomputed_from_inputs': {
      if (record.inputs === null) return fail('malformed_event');
      const result = reserveClaude(ledger, id, claudeConfig(record.inputs));
      return expectRefusal(ledger, record, result, record.reason, record.detail);
    }
    case 'asserted': {
      const result = reserveClaude(ledger, id, Object.freeze({}));
      return expectRefusal(ledger, record, result, 'budget_insufficient', CLAUDE_PROBE_DETAIL);
    }
    case 'recomputed_from_ledger':
      return fail('malformed_event');
  }
}

function applyRecord(ledger: BudgetLedger, record: BudgetRecord): BudgetStepResult {
  if (record.type === 'budget_reserved' && record.provider === 'openai') {
    const result = reserveFromInputs(ledger, record.attemptId, record.callType, record.inputs);
    if (!result.ok) {
      return result.kind === 'error' ? fromLedgerError(result) : fail('reservation_not_granted');
    }
    const { attempt } = result;
    if (attempt.estimatedInputTokens !== record.estimatedInputTokens) {
      return fail('derived_mismatch');
    }
    if (attempt.reserved !== record.reserved) return fail('derived_mismatch');
    return done(result.ledger, record);
  }
  if (record.type === 'budget_reserved') {
    const result = reserveClaude(ledger, record.invocationId, claudeConfig(record.inputs));
    if (!result.ok) {
      return result.kind === 'error' ? fromLedgerError(result) : fail('reservation_not_granted');
    }
    if (result.invocation.cap !== record.reserved) return fail('derived_mismatch');
    return done(result.ledger, record);
  }
  if (record.type === 'budget_settled' && record.provider === 'openai') {
    let usage: unknown = null;
    if (record.usageStatus === 'missing') usage = undefined;
    if (record.reportedUsage !== null) usage = { ...record.reportedUsage };
    const result = settleOpenAi(ledger, record.attemptId, usage);
    if (!result.ok) return fromLedgerError(result);
    const { settlement } = result;
    if (settlement.usageStatus !== record.usageStatus) return fail('derived_mismatch');
    if (settlement.committed !== record.committed) return fail('derived_mismatch');
    if (settlement.exceededEstimate !== record.exceededEstimate) return fail('derived_mismatch');
    return done(result.ledger, record);
  }
  if (record.type === 'budget_settled') {
    let cost: unknown = null;
    if (record.reportedStatus === 'missing') cost = undefined;
    if (record.reportedCost !== null) cost = record.reportedCost;
    const result = settleClaude(ledger, record.invocationId, cost);
    if (!result.ok) return fromLedgerError(result);
    const { settlement } = result;
    if (settlement.reportedStatus !== record.reportedStatus) return fail('derived_mismatch');
    if (settlement.reportedCost !== record.reportedCost) return fail('derived_mismatch');
    if (settlement.debited !== record.debited) return fail('derived_mismatch');
    if (settlement.reportedExceedsCap !== record.reportedExceedsCap) {
      return fail('derived_mismatch');
    }
    return done(result.ledger, record);
  }
  if (record.provider === 'openai') return applyOpenAiRefusal(ledger, record);
  return applyClaudeRefusal(ledger, record);
}

/**
 * Decodes one event and applies it to `ledger` through the ledger's own
 * functions. A refusal leaves the ledger unchanged. On failure no ledger is
 * returned.
 */
export function applyBudgetEvent(
  ledger: BudgetLedger,
  type: unknown,
  payload: unknown,
): BudgetStepResult {
  const record = decodeBudgetEvent(type, payload);
  if (record === undefined) return fail('malformed_event');
  return applyRecord(ledger, record);
}

/** Totals and outstanding ids, all derived from a replayed ledger. */
function summarize(ledger: BudgetLedger, records: readonly BudgetRecord[]): BudgetReplaySummary {
  const refused = records.filter((record) => record.type === 'budget_refused');
  const openAiOpen = ledger.openAiAttempts.filter((attempt) => attempt.settlement === null);
  const claudeOpen = ledger.claudeInvocations.filter((call) => call.settlement === null);
  return Object.freeze({
    openAi: openAiTotals(ledger),
    openAiBlock: ledger.openAiBlock,
    claude: claudeTotals(ledger),
    outstandingOpenAi: Object.freeze(openAiOpen.map((attempt) => attempt.attemptId)),
    outstandingClaude: Object.freeze(claudeOpen.map((call) => call.invocationId)),
    refusals: Object.freeze({
      openAi: refused.filter((record) => record.provider === 'openai').length,
      claude: refused.filter((record) => record.provider === 'claude_code').length,
    }),
  });
}

/**
 * Replays budget events in order from an empty ledger. The first failure
 * returns its index and fixed code only.
 */
export function replayBudgetEvents(events: readonly BudgetEventInput[]): BudgetReplayResult {
  if (!Array.isArray(events)) throw new TypeError('budget-record: events must be an array');
  let ledger = createBudgetLedger();
  const records: BudgetRecord[] = [];
  for (let index = 0; index < events.length; index += 1) {
    const event: unknown = events[index];
    if (typeof event !== 'object' || event === null) {
      return Object.freeze({ ok: false, index, failure: 'malformed_event' });
    }
    const { type, payload } = event as BudgetEventInput;
    const step = applyBudgetEvent(ledger, type, payload);
    if (!step.ok) return Object.freeze({ ok: false, index, failure: step.failure });
    ledger = step.ledger;
    records.push(step.record);
  }
  const frozen = Object.freeze([...records]);
  return Object.freeze({ ok: true, ledger, records: frozen, summary: summarize(ledger, frozen) });
}
