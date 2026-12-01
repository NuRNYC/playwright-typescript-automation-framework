/**
 * Offline budget ledger (ADR-0014 section 8, Phase 1). Pure: every function
 * takes the ledger, the request and the caller's configuration as values and
 * returns a new frozen ledger. It never reads a clock, the environment, the
 * network or the file system, and it holds no price, model name or allowance
 * of its own. Event recording, lifecycle wiring, provider adapters and
 * publication are later slices.
 *
 * The ledger is an estimated usage control, not a billing cap. It counts the
 * caller's estimates and the usage each response reports, which can differ
 * from what a provider bills. Its only decision is whether a further call is
 * made; it claims no bound on what has already been spent. Nothing here is a
 * provider charge: OpenAI figures are estimates from reported usage, and the
 * Claude Code figure is that tool's own report.
 *
 * Units. Money is integer micro-USD as `bigint`. Prices are micro-USD per
 * million tokens for the categories `input`, `cachedInput` and `output`;
 * every OpenAI call requires all three. A cost is the sum over categories of
 * tokens times price, divided by one million and rounded up once per attempt
 * (one ceiling over the whole sum, never one per category).
 *
 * OpenAI reservation. Before each attempt, a retry included, the caller asks
 * for a reservation with a new attempt id. The estimated input tokens are
 * `ceil(inputBytes / bytesPerToken)`. Because cache hits are unknown before a
 * call, all estimated input is reserved at the higher of the `input` and
 * `cachedInput` rates, plus `maxOutputTokens` at the `output` rate. The rates
 * are captured in the attempt and used again at settlement. The remaining
 * balance is the allowance minus every committed figure and every outstanding
 * reservation, so each retry and each outstanding attempt counts separately.
 * The balance can be negative after an overrun.
 *
 * Caller configuration. `bytesPerToken` and `maxPriceAgeSeconds` are
 * explicit positive safe integers; there is no default. A price is fresh when
 * `now - takenAt <= maxPriceAgeSeconds` in whole seconds, so the exact limit
 * is accepted; a `takenAt` after `now` is refused. Both timestamps use the
 * strict form `YYYY-MM-DDTHH:MM:SSZ` with a valid calendar day.
 *
 * Reservation check order (the first failure wins):
 * 1. attempt id: invalid or already used (fixed errors, not refusals);
 * 2. a ledger block from an earlier settlement;
 * 3. `bytesPerToken`, `maxPriceAgeSeconds`, then the call type's
 *    `maxInputBytes` and `maxOutputTokens`;
 * 4. input size: invalid, then over its limit (`input_over_limit`, a
 *    ledger-local detail under `cost_not_estimable`; never truncated);
 * 5. any requested feature (none is priced, so any feature is refused);
 * 6. the supplied clock;
 * 7. the price entry: model, then each category in the order above (missing,
 *    then invalid), then its timestamp, future date and age;
 * 8. the allowance, then the balance (`budget_insufficient`).
 *
 * OpenAI settlement. Reported usage is `{inputTokens, cachedInputTokens,
 * outputTokens}`: own data properties only, non-negative safe integers, with
 * cached input counted inside input and no other key. It is priced at the
 * captured rates. Missing usage (`undefined`) keeps the full reservation.
 * Malformed usage keeps the full reservation and blocks every later OpenAI
 * reservation as `cost_not_estimable`. A valid figure is committed even when
 * it exceeds the reservation; when reported input exceeds the estimate or
 * reported output exceeds the cap, later OpenAI reservations are blocked the
 * same way. The first block reason is kept.
 *
 * Claude Code. A separate allowance and a separate id namespace. A
 * reservation needs an explicit positive per-invocation cap and an allowance
 * with at least that much remaining; otherwise `budget_insufficient`.
 * Settlement always debits the full cap. A valid reported cost (a
 * non-negative micro-USD `bigint`) is kept as a separate figure and never
 * changes the debit.
 *
 * Errors. A duplicate settlement, an unknown id and a reused id return fixed,
 * frozen errors with no ledger; the caller's ledger is unchanged. A
 * non-object request, context or configuration, an unknown call type or a
 * non-array feature list is a programming error and throws a `TypeError`.
 */

/** Refusal reasons; the same names as the lifecycle pause reasons. Frozen. */
export const BUDGET_REFUSAL_REASONS = Object.freeze([
  'budget_insufficient',
  'cost_not_estimable',
] as const);

export type BudgetRefusalReason = (typeof BUDGET_REFUSAL_REASONS)[number];

/** Ledger-local details under `cost_not_estimable`, in check order. Frozen. */
export const COST_NOT_ESTIMABLE_DETAILS = Object.freeze([
  'ledger_blocked_usage_malformed',
  'ledger_blocked_usage_exceeded',
  'bytes_per_token_invalid',
  'max_price_age_invalid',
  'input_cap_invalid',
  'output_cap_invalid',
  'input_size_invalid',
  'input_over_limit',
  'feature_unpriced',
  'clock_invalid',
  'model_unpriced',
  'price_category_missing',
  'price_category_invalid',
  'price_timestamp_invalid',
  'price_from_future',
  'price_stale',
] as const);

export type CostNotEstimableDetail = (typeof COST_NOT_ESTIMABLE_DETAILS)[number];

/** Ledger-local details under `budget_insufficient`. Frozen. */
export const BUDGET_INSUFFICIENT_DETAILS = Object.freeze([
  'claude_cap_invalid',
  'allowance_invalid',
  'balance',
] as const);

export type BudgetInsufficientDetail = (typeof BUDGET_INSUFFICIENT_DETAILS)[number];

/** Fixed integrity errors. Frozen. */
export const LEDGER_ERRORS = Object.freeze([
  'reservation_id_invalid',
  'reservation_id_reused',
  'reservation_unknown',
  'reservation_already_settled',
] as const);

export type LedgerErrorCode = (typeof LEDGER_ERRORS)[number];

/** OpenAI call types with their own caps. Frozen. */
export const CALL_TYPES = Object.freeze(['plan', 'review'] as const);

export type CallType = (typeof CALL_TYPES)[number];

/** Price categories every OpenAI call requires, in check order. Frozen. */
export const PRICE_CATEGORIES = Object.freeze(['input', 'cachedInput', 'output'] as const);

export type PriceCategory = (typeof PRICE_CATEGORIES)[number];

/** Prices are per this many tokens. */
export const TOKENS_PER_PRICE_UNIT = 1_000_000n;

/** Integer micro-USD. */
export type MicroUsd = bigint;

/** One operator price entry: micro-USD per million tokens, and when taken. */
export type PriceEntry = Readonly<{
  takenAt?: string;
  input?: MicroUsd;
  cachedInput?: MicroUsd;
  output?: MicroUsd;
}>;

/** Operator price table, keyed by model id. */
export type PriceTable = ReadonlyMap<string, PriceEntry>;

export type CallLimits = Readonly<{
  maxInputBytes?: number;
  maxOutputTokens?: number;
}>;

/** Caller configuration for OpenAI. Every field is validated at reservation. */
export type OpenAiBudgetConfig = Readonly<{
  allowance?: MicroUsd;
  bytesPerToken?: number;
  maxPriceAgeSeconds?: number;
  limits?: Readonly<Partial<Record<CallType, CallLimits>>>;
}>;

export type OpenAiReservationContext = Readonly<{
  /** Supplied clock, `YYYY-MM-DDTHH:MM:SSZ`. */
  now: string;
  config: OpenAiBudgetConfig;
  prices: PriceTable;
}>;

export type OpenAiReservationRequest = Readonly<{
  attemptId: string;
  callType: CallType;
  model: string;
  /** Exact byte length of the request body, computed by the caller. */
  inputBytes: number;
  features: readonly string[];
}>;

/** Caller configuration for Claude Code. */
export type ClaudeBudgetConfig = Readonly<{
  allowance?: MicroUsd;
  maxBudgetPerInvocation?: MicroUsd;
}>;

export type OpenAiRates = Readonly<{
  input: MicroUsd;
  cachedInput: MicroUsd;
  output: MicroUsd;
}>;

export type OpenAiUsage = Readonly<{
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}>;

export type OpenAiUsageStatus = 'reported' | 'missing' | 'malformed';

export type OpenAiSettlement = Readonly<{
  usageStatus: OpenAiUsageStatus;
  /** The validated usage when reported, otherwise `null`. */
  usage: OpenAiUsage | null;
  /** Estimated cost committed for this attempt. */
  committed: MicroUsd;
  /** Reported input above the estimate or reported output above the cap. */
  exceededEstimate: boolean;
}>;

export type OpenAiAttempt = Readonly<{
  attemptId: string;
  callType: CallType;
  model: string;
  rates: OpenAiRates;
  estimatedInputTokens: number;
  maxOutputTokens: number;
  reserved: MicroUsd;
  settlement: OpenAiSettlement | null;
}>;

export type ClaudeReportStatus = 'reported' | 'missing' | 'malformed';

export type ClaudeSettlement = Readonly<{
  /** Always the full cap. */
  debited: MicroUsd;
  reportedStatus: ClaudeReportStatus;
  /** Claude Code's own figure when valid, otherwise `null`. Not a charge. */
  reportedCost: MicroUsd | null;
  reportedExceedsCap: boolean;
}>;

export type ClaudeInvocation = Readonly<{
  invocationId: string;
  cap: MicroUsd;
  settlement: ClaudeSettlement | null;
}>;

export type OpenAiBlock = 'usage_malformed' | 'usage_exceeded';

export type BudgetLedger = Readonly<{
  openAiAttempts: readonly OpenAiAttempt[];
  openAiBlock: OpenAiBlock | null;
  claudeInvocations: readonly ClaudeInvocation[];
}>;

export type CostNotEstimableRefusal = Readonly<{
  ok: false;
  kind: 'refused';
  reason: 'cost_not_estimable';
  detail: CostNotEstimableDetail;
}>;

export type BudgetInsufficientRefusal = Readonly<{
  ok: false;
  kind: 'refused';
  reason: 'budget_insufficient';
  detail: BudgetInsufficientDetail;
}>;

export type BudgetRefusal = CostNotEstimableRefusal | BudgetInsufficientRefusal;

export type LedgerError = Readonly<{
  ok: false;
  kind: 'error';
  error: LedgerErrorCode;
}>;

export type OpenAiReserved = Readonly<{
  ok: true;
  ledger: BudgetLedger;
  attempt: OpenAiAttempt;
}>;

export type OpenAiReserveResult = OpenAiReserved | BudgetRefusal | LedgerError;

export type OpenAiSettled = Readonly<{
  ok: true;
  ledger: BudgetLedger;
  attempt: OpenAiAttempt;
  settlement: OpenAiSettlement;
}>;

export type OpenAiSettleResult = OpenAiSettled | LedgerError;

export type ClaudeReserved = Readonly<{
  ok: true;
  ledger: BudgetLedger;
  invocation: ClaudeInvocation;
}>;

export type ClaudeReserveResult = ClaudeReserved | BudgetInsufficientRefusal | LedgerError;

export type ClaudeSettled = Readonly<{
  ok: true;
  ledger: BudgetLedger;
  invocation: ClaudeInvocation;
  settlement: ClaudeSettlement;
}>;

export type ClaudeSettleResult = ClaudeSettled | LedgerError;

export type OpenAiTotals = Readonly<{ outstanding: MicroUsd; committed: MicroUsd }>;

export type ClaudeTotals = Readonly<{
  outstanding: MicroUsd;
  debited: MicroUsd;
  reported: MicroUsd;
}>;

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const SECONDS_PER_DAY = 86_400;

function notEstimable(detail: CostNotEstimableDetail): CostNotEstimableRefusal {
  const refusal: CostNotEstimableRefusal = {
    ok: false,
    kind: 'refused',
    reason: 'cost_not_estimable',
    detail,
  };
  return Object.freeze(refusal);
}

function insufficient(detail: BudgetInsufficientDetail): BudgetInsufficientRefusal {
  const refusal: BudgetInsufficientRefusal = {
    ok: false,
    kind: 'refused',
    reason: 'budget_insufficient',
    detail,
  };
  return Object.freeze(refusal);
}

function ledgerError(error: LedgerErrorCode): LedgerError {
  const result: LedgerError = { ok: false, kind: 'error', error };
  return Object.freeze(result);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeMicroUsd(value: unknown): value is MicroUsd {
  return typeof value === 'bigint' && value >= 0n;
}

function isValidId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Ceiling division for a non-negative numerator and a positive denominator. */
function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - 1n) / denominator;
}

/** `ceil(inputBytes / bytesPerToken)`; throws on invalid operands. */
export function estimateInputTokens(inputBytes: number, bytesPerToken: number): number {
  if (!isNonNegativeSafeInteger(inputBytes) || !isPositiveSafeInteger(bytesPerToken)) {
    throw new TypeError('budget-ledger: invalid token estimate operands');
  }
  return Number(ceilDiv(BigInt(inputBytes), BigInt(bytesPerToken)));
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/** Days since 1970-01-01 in the proleptic Gregorian calendar. */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yearOfEra = y - era * 400;
  const shiftedMonth = month > 2 ? month - 3 : month + 9;
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1;
  const leapDays = Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100);
  const dayOfEra = yearOfEra * 365 + leapDays + dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

/**
 * Seconds since 1970-01-01T00:00:00Z for a strict `YYYY-MM-DDTHH:MM:SSZ`
 * value with a valid calendar day; `undefined` for anything else.
 */
export function parseUtcSeconds(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const match = TIMESTAMP.exec(value);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInMonth(year, month)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const days = daysFromCivil(year, month, day);
  return days * SECONDS_PER_DAY + hour * 3600 + minute * 60 + second;
}

/** Worst case for one attempt, rounded up once. */
function reservationCost(
  estimatedInputTokens: number,
  maxOutputTokens: number,
  rates: OpenAiRates,
): MicroUsd {
  const inputRate = rates.cachedInput > rates.input ? rates.cachedInput : rates.input;
  const input = BigInt(estimatedInputTokens) * inputRate;
  const output = BigInt(maxOutputTokens) * rates.output;
  return ceilDiv(input + output, TOKENS_PER_PRICE_UNIT);
}

/** Cost of reported usage at the captured rates, rounded up once. */
function usageCost(usage: OpenAiUsage, rates: OpenAiRates): MicroUsd {
  const uncached = BigInt(usage.inputTokens - usage.cachedInputTokens) * rates.input;
  const cached = BigInt(usage.cachedInputTokens) * rates.cachedInput;
  const output = BigInt(usage.outputTokens) * rates.output;
  return ceilDiv(uncached + cached + output, TOKENS_PER_PRICE_UNIT);
}

function ownCount(usage: object, name: string): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(usage, name);
  if (descriptor === undefined || !('value' in descriptor)) return undefined;
  const value: unknown = descriptor.value;
  return isNonNegativeSafeInteger(value) ? value : undefined;
}

/** Validates reported usage; `undefined` when malformed. */
function readUsage(usage: unknown): OpenAiUsage | undefined {
  if (!isObject(usage) || Array.isArray(usage)) return undefined;
  if (Reflect.ownKeys(usage).length !== 3) return undefined;
  const inputTokens = ownCount(usage, 'inputTokens');
  const cachedInputTokens = ownCount(usage, 'cachedInputTokens');
  const outputTokens = ownCount(usage, 'outputTokens');
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  if (cachedInputTokens === undefined || cachedInputTokens > inputTokens) return undefined;
  return Object.freeze({ inputTokens, cachedInputTokens, outputTokens });
}

function readRate(entry: object, category: PriceCategory): MicroUsd | CostNotEstimableDetail {
  const value: unknown = (entry as PriceEntry)[category];
  if (value === undefined) return 'price_category_missing';
  return isNonNegativeMicroUsd(value) ? value : 'price_category_invalid';
}

function freezeLedger(
  openAiAttempts: readonly OpenAiAttempt[],
  openAiBlock: OpenAiBlock | null,
  claudeInvocations: readonly ClaudeInvocation[],
): BudgetLedger {
  return Object.freeze({
    openAiAttempts: Object.freeze([...openAiAttempts]),
    openAiBlock,
    claudeInvocations: Object.freeze([...claudeInvocations]),
  });
}

/** An empty, frozen ledger. */
export function createBudgetLedger(): BudgetLedger {
  return freezeLedger([], null, []);
}

/** Outstanding reservations and committed figures for OpenAI. */
export function openAiTotals(ledger: BudgetLedger): OpenAiTotals {
  let outstanding = 0n;
  let committed = 0n;
  for (const attempt of ledger.openAiAttempts) {
    if (attempt.settlement === null) outstanding += attempt.reserved;
    else committed += attempt.settlement.committed;
  }
  return Object.freeze({ outstanding, committed });
}

/** Allowance minus outstanding and committed; negative after an overrun. */
export function openAiRemaining(ledger: BudgetLedger, allowance: MicroUsd): MicroUsd {
  if (typeof allowance !== 'bigint') {
    throw new TypeError('budget-ledger: allowance must be bigint');
  }
  const totals = openAiTotals(ledger);
  return allowance - totals.outstanding - totals.committed;
}

/** Outstanding caps, debited caps and valid reported figures for Claude Code. */
export function claudeTotals(ledger: BudgetLedger): ClaudeTotals {
  let outstanding = 0n;
  let debited = 0n;
  let reported = 0n;
  for (const invocation of ledger.claudeInvocations) {
    if (invocation.settlement === null) {
      outstanding += invocation.cap;
    } else {
      debited += invocation.settlement.debited;
      reported += invocation.settlement.reportedCost ?? 0n;
    }
  }
  return Object.freeze({ outstanding, debited, reported });
}

/** Claude allowance minus outstanding and debited caps. */
export function claudeRemaining(ledger: BudgetLedger, allowance: MicroUsd): MicroUsd {
  if (typeof allowance !== 'bigint') {
    throw new TypeError('budget-ledger: allowance must be bigint');
  }
  const totals = claudeTotals(ledger);
  return allowance - totals.outstanding - totals.debited;
}

function findAttempt(ledger: BudgetLedger, attemptId: unknown): OpenAiAttempt | undefined {
  return ledger.openAiAttempts.find((attempt) => attempt.attemptId === attemptId);
}

function findInvocation(ledger: BudgetLedger, id: unknown): ClaudeInvocation | undefined {
  return ledger.claudeInvocations.find((invocation) => invocation.invocationId === id);
}

/** A copy of `items` with `from` replaced by `to`. */
function replaced<T>(items: readonly T[], from: T, to: T): T[] {
  return items.map((item) => (item === from ? to : item));
}

/**
 * Reserves the worst case for one OpenAI attempt; see the module comment for
 * the formula and the check order.
 */
export function reserveOpenAi(
  ledger: BudgetLedger,
  request: OpenAiReservationRequest,
  context: OpenAiReservationContext,
): OpenAiReserveResult {
  if (!isObject(request)) throw new TypeError('budget-ledger: request must be an object');
  if (!isObject(context)) throw new TypeError('budget-ledger: context must be an object');
  const { config, prices } = context;
  if (!isObject(config)) throw new TypeError('budget-ledger: config must be an object');
  if (!isObject(prices) || typeof prices.get !== 'function') {
    throw new TypeError('budget-ledger: prices must be a map');
  }
  if (!isOneOf(CALL_TYPES, request.callType)) {
    throw new TypeError('budget-ledger: unknown call type');
  }
  if (!Array.isArray(request.features)) {
    throw new TypeError('budget-ledger: features must be an array');
  }

  if (!isValidId(request.attemptId)) return ledgerError('reservation_id_invalid');
  if (findAttempt(ledger, request.attemptId) !== undefined) {
    return ledgerError('reservation_id_reused');
  }

  const block = ledger.openAiBlock;
  if (block === 'usage_malformed') return notEstimable('ledger_blocked_usage_malformed');
  if (block === 'usage_exceeded') return notEstimable('ledger_blocked_usage_exceeded');

  const { bytesPerToken, maxPriceAgeSeconds } = config;
  if (!isPositiveSafeInteger(bytesPerToken)) return notEstimable('bytes_per_token_invalid');
  if (!isPositiveSafeInteger(maxPriceAgeSeconds)) return notEstimable('max_price_age_invalid');
  const limits: unknown = isObject(config.limits) ? config.limits[request.callType] : undefined;
  const caps = (isObject(limits) ? limits : {}) as CallLimits;
  const maxInputBytes: unknown = caps.maxInputBytes;
  const maxOutputTokens: unknown = caps.maxOutputTokens;
  if (!isPositiveSafeInteger(maxInputBytes)) return notEstimable('input_cap_invalid');
  if (!isPositiveSafeInteger(maxOutputTokens)) return notEstimable('output_cap_invalid');

  const inputBytes: unknown = request.inputBytes;
  if (!isNonNegativeSafeInteger(inputBytes)) return notEstimable('input_size_invalid');
  if (inputBytes > maxInputBytes) return notEstimable('input_over_limit');

  if (request.features.length > 0) return notEstimable('feature_unpriced');

  const now = parseUtcSeconds(context.now);
  if (now === undefined) return notEstimable('clock_invalid');

  const model: unknown = request.model;
  const entry: unknown = typeof model === 'string' ? prices.get(model) : undefined;
  if (typeof model !== 'string' || !isObject(entry)) return notEstimable('model_unpriced');
  const input = readRate(entry, 'input');
  if (typeof input === 'string') return notEstimable(input);
  const cachedInput = readRate(entry, 'cachedInput');
  if (typeof cachedInput === 'string') return notEstimable(cachedInput);
  const output = readRate(entry, 'output');
  if (typeof output === 'string') return notEstimable(output);
  const takenAt = parseUtcSeconds((entry as PriceEntry).takenAt);
  if (takenAt === undefined) return notEstimable('price_timestamp_invalid');
  if (takenAt > now) return notEstimable('price_from_future');
  if (now - takenAt > maxPriceAgeSeconds) return notEstimable('price_stale');

  const allowance: unknown = config.allowance;
  if (!isNonNegativeMicroUsd(allowance)) return insufficient('allowance_invalid');

  const rates: OpenAiRates = Object.freeze({ input, cachedInput, output });
  const estimatedInputTokens = estimateInputTokens(inputBytes, bytesPerToken);
  const reserved = reservationCost(estimatedInputTokens, maxOutputTokens, rates);
  if (reserved > openAiRemaining(ledger, allowance)) return insufficient('balance');

  const attempt: OpenAiAttempt = Object.freeze({
    attemptId: request.attemptId,
    callType: request.callType,
    model,
    rates,
    estimatedInputTokens,
    maxOutputTokens,
    reserved,
    settlement: null,
  });
  const attempts = [...ledger.openAiAttempts, attempt];
  const next = freezeLedger(attempts, ledger.openAiBlock, ledger.claudeInvocations);
  const result: OpenAiReserved = { ok: true, ledger: next, attempt };
  return Object.freeze(result);
}

/**
 * Settles one outstanding OpenAI attempt from its reported usage
 * (`undefined` when missing) at the rates captured at reservation.
 */
export function settleOpenAi(
  ledger: BudgetLedger,
  attemptId: string,
  usage: unknown,
): OpenAiSettleResult {
  const attempt = findAttempt(ledger, attemptId);
  if (attempt === undefined) return ledgerError('reservation_unknown');
  if (attempt.settlement !== null) return ledgerError('reservation_already_settled');

  let settlement: OpenAiSettlement;
  let block = ledger.openAiBlock;
  if (usage === undefined) {
    settlement = Object.freeze({
      usageStatus: 'missing',
      usage: null,
      committed: attempt.reserved,
      exceededEstimate: false,
    });
  } else {
    const reported = readUsage(usage);
    if (reported === undefined) {
      settlement = Object.freeze({
        usageStatus: 'malformed',
        usage: null,
        committed: attempt.reserved,
        exceededEstimate: false,
      });
      block ??= 'usage_malformed';
    } else {
      const inputOver = reported.inputTokens > attempt.estimatedInputTokens;
      const outputOver = reported.outputTokens > attempt.maxOutputTokens;
      const exceededEstimate = inputOver || outputOver;
      settlement = Object.freeze({
        usageStatus: 'reported',
        usage: reported,
        committed: usageCost(reported, attempt.rates),
        exceededEstimate,
      });
      if (exceededEstimate) block ??= 'usage_exceeded';
    }
  }

  const settled: OpenAiAttempt = Object.freeze({ ...attempt, settlement });
  const attempts = replaced(ledger.openAiAttempts, attempt, settled);
  const next = freezeLedger(attempts, block, ledger.claudeInvocations);
  const result: OpenAiSettled = { ok: true, ledger: next, attempt: settled, settlement };
  return Object.freeze(result);
}

/**
 * Reserves the full per-invocation cap from the Claude Code allowance. The
 * cap is checked before the allowance.
 */
export function reserveClaude(
  ledger: BudgetLedger,
  invocationId: string,
  config: ClaudeBudgetConfig,
): ClaudeReserveResult {
  if (!isObject(config)) throw new TypeError('budget-ledger: config must be an object');
  if (!isValidId(invocationId)) return ledgerError('reservation_id_invalid');
  if (findInvocation(ledger, invocationId) !== undefined) {
    return ledgerError('reservation_id_reused');
  }

  const cap: unknown = config.maxBudgetPerInvocation;
  if (typeof cap !== 'bigint' || cap <= 0n) return insufficient('claude_cap_invalid');
  const allowance: unknown = config.allowance;
  if (!isNonNegativeMicroUsd(allowance)) return insufficient('allowance_invalid');
  if (cap > claudeRemaining(ledger, allowance)) return insufficient('balance');

  const invocation: ClaudeInvocation = Object.freeze({ invocationId, cap, settlement: null });
  const invocations = [...ledger.claudeInvocations, invocation];
  const next = freezeLedger(ledger.openAiAttempts, ledger.openAiBlock, invocations);
  const result: ClaudeReserved = { ok: true, ledger: next, invocation };
  return Object.freeze(result);
}

/**
 * Settles one Claude Code invocation. The full cap is debited whatever the
 * reported figure; a valid figure (non-negative `bigint` micro-USD) is kept
 * separately, `undefined` is missing, anything else is malformed.
 */
export function settleClaude(
  ledger: BudgetLedger,
  invocationId: string,
  reportedCost: unknown,
): ClaudeSettleResult {
  const invocation = findInvocation(ledger, invocationId);
  if (invocation === undefined) return ledgerError('reservation_unknown');
  if (invocation.settlement !== null) return ledgerError('reservation_already_settled');

  let reportedStatus: ClaudeReportStatus = 'malformed';
  if (reportedCost === undefined) reportedStatus = 'missing';
  else if (isNonNegativeMicroUsd(reportedCost)) reportedStatus = 'reported';
  const validCost = isNonNegativeMicroUsd(reportedCost) ? reportedCost : null;

  const settlement: ClaudeSettlement = Object.freeze({
    debited: invocation.cap,
    reportedStatus,
    reportedCost: validCost,
    reportedExceedsCap: validCost !== null && validCost > invocation.cap,
  });
  const settled: ClaudeInvocation = Object.freeze({ ...invocation, settlement });
  const invocations = replaced(ledger.claudeInvocations, invocation, settled);
  const next = freezeLedger(ledger.openAiAttempts, ledger.openAiBlock, invocations);
  const result: ClaudeSettled = { ok: true, ledger: next, invocation: settled, settlement };
  return Object.freeze(result);
}
