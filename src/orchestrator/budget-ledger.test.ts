/**
 * Unit tests for the offline budget ledger (ADR-0014 section 8; section 13,
 * "every refusal reason in section 8"). Every price, model name, allowance
 * and clock value is synthetic and chosen for exact arithmetic; nothing is
 * read from the environment, the network or a real price list. The only file
 * read is this module's own source, as text, for the static checks.
 *
 * Default fixture: rates 3_000_000 (input), 750_000 (cached input) and
 * 15_000_000 (output) micro-USD per million tokens; 4 bytes per token; a plan
 * call capped at 4000 input bytes and 1000 output tokens, so a full plan
 * reservation is (1000 * 3_000_000 + 1000 * 15_000_000) / 1_000_000 = 18_000.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as budgetLedger from './budget-ledger.ts';
import {
  BUDGET_INSUFFICIENT_DETAILS,
  BUDGET_REFUSAL_REASONS,
  CALL_TYPES,
  COST_NOT_ESTIMABLE_DETAILS,
  LEDGER_ERRORS,
  PRICE_CATEGORIES,
  TOKENS_PER_PRICE_UNIT,
  claudeRemaining,
  claudeTotals,
  createBudgetLedger,
  estimateInputTokens,
  openAiRemaining,
  openAiTotals,
  parseUtcSeconds,
  reserveClaude,
  reserveOpenAi,
  settleClaude,
  settleOpenAi,
  type BudgetLedger,
  type BudgetRefusal,
  type ClaudeBudgetConfig,
  type ClaudeReserveResult,
  type ClaudeReserved,
  type ClaudeSettleResult,
  type ClaudeSettled,
  type LedgerError,
  type OpenAiBudgetConfig,
  type OpenAiReservationContext,
  type OpenAiReservationRequest,
  type OpenAiReserveResult,
  type OpenAiReserved,
  type OpenAiSettleResult,
  type OpenAiSettled,
  type PriceEntry,
  type PriceTable,
} from './budget-ledger.ts';
import { PAUSE_REASONS } from './lifecycle.ts';

const NOW = '2026-01-01T00:00:00Z';
const TAKEN_AT = '2025-12-31T00:00:00Z';
/** Exactly thirty days before NOW. */
const AT_LIMIT = '2025-12-02T00:00:00Z';
const ONE_SECOND_TOO_OLD = '2025-12-01T23:59:59Z';
const ONE_SECOND_AHEAD = '2026-01-01T00:00:01Z';
const THIRTY_DAYS = 2_592_000;

const MODEL = 'synthetic-model';
const RATES = Object.freeze({ input: 3_000_000n, cachedInput: 750_000n, output: 15_000_000n });
const FULL_PLAN = 18_000n;
const FULL_REVIEW = 36_000n;

const LIMITS = Object.freeze({
  plan: Object.freeze({ maxInputBytes: 4000, maxOutputTokens: 1000 }),
  review: Object.freeze({ maxInputBytes: 8000, maxOutputTokens: 2000 }),
});

const CLAUDE = Object.freeze({ allowance: 5_000_000n, maxBudgetPerInvocation: 2_000_000n });

function cast<T>(value: unknown): T {
  return value as T;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !(value instanceof Map)) {
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function priceTable(entry: Record<string, unknown> = {}, model: string = MODEL): PriceTable {
  const full = deepFreeze({ takenAt: TAKEN_AT, ...RATES, ...entry });
  return new Map([[model, cast<PriceEntry>(full)]]);
}

function openAiConfig(overrides: Record<string, unknown> = {}): OpenAiBudgetConfig {
  const config = {
    allowance: 1_000_000n,
    bytesPerToken: 4,
    maxPriceAgeSeconds: THIRTY_DAYS,
    limits: LIMITS,
    ...overrides,
  };
  return cast<OpenAiBudgetConfig>(deepFreeze(config));
}

type ContextOptions = { now?: unknown; config?: OpenAiBudgetConfig; prices?: PriceTable };

function openAiContext(options: ContextOptions = {}): OpenAiReservationContext {
  const context = {
    now: Object.hasOwn(options, 'now') ? options.now : NOW,
    config: options.config ?? openAiConfig(),
    prices: options.prices ?? priceTable(),
  };
  return cast<OpenAiReservationContext>(Object.freeze(context));
}

function openAiRequest(overrides: Record<string, unknown> = {}): OpenAiReservationRequest {
  const request = {
    attemptId: 'attempt-1',
    callType: 'plan',
    model: MODEL,
    inputBytes: 4000,
    features: [],
    ...overrides,
  };
  return cast<OpenAiReservationRequest>(deepFreeze(request));
}

function claudeConfig(overrides: Record<string, unknown> = {}): ClaudeBudgetConfig {
  return cast<ClaudeBudgetConfig>(Object.freeze({ ...CLAUDE, ...overrides }));
}

function usage(inputTokens: number, cachedInputTokens: number, outputTokens: number): unknown {
  return { inputTokens, cachedInputTokens, outputTokens };
}

function describeFailure(result: BudgetRefusal | LedgerError): string {
  return result.kind === 'error' ? result.error : `${result.reason}/${result.detail}`;
}

function reserved(result: OpenAiReserveResult): OpenAiReserved {
  if (!result.ok) throw new Error(`expected a reservation, got ${describeFailure(result)}`);
  return result;
}

function settled(result: OpenAiSettleResult): OpenAiSettled {
  if (!result.ok) throw new Error(`expected a settlement, got ${result.error}`);
  return result;
}

function claudeReserved(result: ClaudeReserveResult): ClaudeReserved {
  if (!result.ok) throw new Error(`expected a reservation, got ${describeFailure(result)}`);
  return result;
}

function claudeSettled(result: ClaudeSettleResult): ClaudeSettled {
  if (!result.ok) throw new Error(`expected a settlement, got ${result.error}`);
  return result;
}

function notEstimable(detail: string): object {
  return { ok: false, kind: 'refused', reason: 'cost_not_estimable', detail };
}

function insufficient(detail: string): object {
  return { ok: false, kind: 'refused', reason: 'budget_insufficient', detail };
}

function ledgerError(error: string): object {
  return { ok: false, kind: 'error', error };
}

/** Reserves a default plan attempt, optionally with another configuration. */
function reservePlan(
  ledger: BudgetLedger,
  attemptId: string,
  config: OpenAiBudgetConfig = openAiConfig(),
): OpenAiReserved {
  return reserved(reserveOpenAi(ledger, openAiRequest({ attemptId }), openAiContext({ config })));
}

function refusalFor(
  requestOverrides: Record<string, unknown>,
  contextOptions: ContextOptions = {},
): OpenAiReserveResult {
  const request = openAiRequest(requestOverrides);
  return reserveOpenAi(createBudgetLedger(), request, openAiContext(contextOptions));
}

function assertDeepFrozen(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  assert.ok(Object.isFrozen(value), 'expected a frozen object');
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen((value as Record<PropertyKey, unknown>)[key]);
  }
}

// --- Constants and module surface -------------------------------------------

test('refusal reasons equal the lifecycle pause reasons', () => {
  assert.deepEqual([...BUDGET_REFUSAL_REASONS], [...PAUSE_REASONS]);
});

test('constant lists are frozen, unique and fixed', () => {
  const lists: readonly (readonly string[])[] = [
    BUDGET_REFUSAL_REASONS,
    COST_NOT_ESTIMABLE_DETAILS,
    BUDGET_INSUFFICIENT_DETAILS,
    LEDGER_ERRORS,
    CALL_TYPES,
    PRICE_CATEGORIES,
  ];
  for (const list of lists) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
  assert.deepEqual([...CALL_TYPES], ['plan', 'review']);
  assert.deepEqual([...PRICE_CATEGORIES], ['input', 'cachedInput', 'output']);
  assert.deepEqual(
    [...BUDGET_INSUFFICIENT_DETAILS],
    ['claude_cap_invalid', 'allowance_invalid', 'balance'],
  );
  assert.deepEqual(
    [...LEDGER_ERRORS],
    [
      'reservation_id_invalid',
      'reservation_id_reused',
      'reservation_unknown',
      'reservation_already_settled',
    ],
  );
  assert.ok(COST_NOT_ESTIMABLE_DETAILS.includes('input_over_limit'));
  assert.equal(TOKENS_PER_PRICE_UNIT, 1_000_000n);
});

test('the export list is pinned and holds no price, model or allowance', () => {
  assert.deepEqual(Object.keys(budgetLedger).sort(), [
    'BUDGET_INSUFFICIENT_DETAILS',
    'BUDGET_REFUSAL_REASONS',
    'CALL_TYPES',
    'COST_NOT_ESTIMABLE_DETAILS',
    'LEDGER_ERRORS',
    'PRICE_CATEGORIES',
    'TOKENS_PER_PRICE_UNIT',
    'claudeRemaining',
    'claudeTotals',
    'createBudgetLedger',
    'estimateInputTokens',
    'openAiRemaining',
    'openAiTotals',
    'parseUtcSeconds',
    'reserveClaude',
    'reserveOpenAi',
    'settleClaude',
    'settleOpenAi',
  ]);
});

test('the module source reads no clock, environment, network or file and hardcodes no price', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'orchestrator', 'budget-ledger.ts'),
    'utf8',
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\bDate\b/);
  assert.doesNotMatch(code, /\bprocess\b/);
  assert.doesNotMatch(code, /\bglobalThis\b/);
  assert.doesNotMatch(code, /\bperformance\b/);
  assert.doesNotMatch(code, /\bfetch\b/);
  assert.doesNotMatch(code, /Math\.random/);
  assert.doesNotMatch(code, /^\s*import\s/m);
  assert.doesNotMatch(code, /\brequire\s*\(/);
  const bigintLiterals = new Set(code.match(/\b\d[\d_]*n\b/g) ?? []);
  assert.deepEqual([...bigintLiterals].sort(), ['0n', '1_000_000n', '1n']);
});

// --- Units -------------------------------------------------------------------

test('parseUtcSeconds accepts strict UTC timestamps with exact values', () => {
  assert.equal(parseUtcSeconds('1970-01-01T00:00:00Z'), 0);
  assert.equal(parseUtcSeconds('1969-12-31T23:59:59Z'), -1);
  assert.equal(parseUtcSeconds('2000-03-01T00:00:00Z'), 951_868_800);
  assert.equal(parseUtcSeconds('2024-02-29T23:59:59Z'), 1_709_251_199);
  assert.equal(parseUtcSeconds(NOW), 1_767_225_600);
  const now = parseUtcSeconds(NOW) ?? Number.NaN;
  assert.equal(now - (parseUtcSeconds(AT_LIMIT) ?? Number.NaN), THIRTY_DAYS);
  assert.equal(now - (parseUtcSeconds(ONE_SECOND_TOO_OLD) ?? Number.NaN), THIRTY_DAYS + 1);
  assert.equal((parseUtcSeconds(ONE_SECOND_AHEAD) ?? Number.NaN) - now, 1);
});

test('parseUtcSeconds rejects every other form', () => {
  const invalid: readonly unknown[] = [
    undefined,
    null,
    1_767_225_600,
    '',
    '2026-01-01',
    '2026-01-01T00:00:00',
    '2026-01-01T00:00:00+00:00',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01 00:00:00Z',
    '2026-01-01t00:00:00z',
    ' 2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z ',
    '2026-1-01T00:00:00Z',
    '2026-00-10T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-01-00T00:00:00Z',
    '2026-01-32T00:00:00Z',
    '2026-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:60:00Z',
    '2026-01-01T00:00:60Z',
  ];
  for (const value of invalid) assert.equal(parseUtcSeconds(value), undefined, String(value));
});

test('estimateInputTokens rounds up at exact byte boundaries', () => {
  assert.equal(estimateInputTokens(0, 4), 0);
  assert.equal(estimateInputTokens(1, 4), 1);
  assert.equal(estimateInputTokens(4, 4), 1);
  assert.equal(estimateInputTokens(5, 4), 2);
  assert.equal(estimateInputTokens(4000, 4), 1000);
  assert.equal(estimateInputTokens(4001, 4), 1001);
  assert.equal(estimateInputTokens(Number.MAX_SAFE_INTEGER, 1), Number.MAX_SAFE_INTEGER);
  for (const [bytes, ratio] of [
    [-1, 4],
    [1.5, 4],
    [4, 0],
    [4, 1.5],
    [Number.NaN, 4],
  ]) {
    assert.throws(() => estimateInputTokens(bytes ?? 0, ratio ?? 0), TypeError);
  }
});

// --- Reservation formula -----------------------------------------------------

test('a plan reservation is estimated input plus capped output at the captured rates', () => {
  const result = reservePlan(createBudgetLedger(), 'attempt-1');
  assert.deepEqual(result.attempt, {
    attemptId: 'attempt-1',
    callType: 'plan',
    model: MODEL,
    rates: { ...RATES },
    estimatedInputTokens: 1000,
    maxOutputTokens: 1000,
    reserved: FULL_PLAN,
    settlement: null,
  });
  assert.deepEqual(openAiTotals(result.ledger), { outstanding: FULL_PLAN, committed: 0n });
  assert.equal(openAiRemaining(result.ledger, 1_000_000n), 1_000_000n - FULL_PLAN);
});

test('a review reservation uses the review caps', () => {
  const request = openAiRequest({ callType: 'review', inputBytes: 8000 });
  const result = reserved(reserveOpenAi(createBudgetLedger(), request, openAiContext()));
  assert.equal(result.attempt.estimatedInputTokens, 2000);
  assert.equal(result.attempt.maxOutputTokens, 2000);
  assert.equal(result.attempt.reserved, FULL_REVIEW);
});

test('all estimated input is reserved at the higher of the input and cached-input rates', () => {
  const prices = priceTable({ input: 1_000_000n, cachedInput: 2_000_000n, output: 0n });
  const higherCached = reserveOpenAi(
    createBudgetLedger(),
    openAiRequest(),
    openAiContext({ prices }),
  );
  assert.equal(reserved(higherCached).attempt.reserved, 2000n);
  const lowerCached = priceTable({ input: 2_000_000n, cachedInput: 1_000_000n, output: 0n });
  const result = reserveOpenAi(
    createBudgetLedger(),
    openAiRequest(),
    openAiContext({ prices: lowerCached }),
  );
  assert.equal(reserved(result).attempt.reserved, 2000n);
});

test('aggregate cost is rounded up once per attempt, not once per category', () => {
  const config = openAiConfig({ limits: { plan: { maxInputBytes: 4000, maxOutputTokens: 1 } } });
  const tiny = priceTable({ input: 1n, cachedInput: 1n, output: 1n });
  const request = openAiRequest({ inputBytes: 4 });
  const first = reserved(
    reserveOpenAi(createBudgetLedger(), request, openAiContext({ config, prices: tiny })),
  );
  // 1 input token + 1 output token at 1 micro-USD per million: ceil(2 / 1e6) = 1, not 1 + 1.
  assert.equal(first.attempt.reserved, 1n);
  const settlement = settled(settleOpenAi(first.ledger, 'attempt-1', usage(1, 0, 1))).settlement;
  assert.equal(settlement.committed, 1n);

  const exact = priceTable({ input: 999_999n, cachedInput: 0n, output: 1n });
  const atMillion = reserveOpenAi(
    createBudgetLedger(),
    request,
    openAiContext({ config, prices: exact }),
  );
  assert.equal(reserved(atMillion).attempt.reserved, 1n);
  const over = priceTable({ input: 999_999n, cachedInput: 0n, output: 2n });
  const aboveMillion = reserveOpenAi(
    createBudgetLedger(),
    request,
    openAiContext({ config, prices: over }),
  );
  assert.equal(reserved(aboveMillion).attempt.reserved, 2n);

  const free = priceTable({ output: 0n });
  const empty = openAiRequest({ inputBytes: 0 });
  const zero = reserveOpenAi(createBudgetLedger(), empty, openAiContext({ config, prices: free }));
  assert.equal(reserved(zero).attempt.reserved, 0n);
});

// --- Freshness -----------------------------------------------------------------

test('a price exactly at the age limit is accepted; one second older is stale', () => {
  const atLimit = refusalFor({}, { prices: priceTable({ takenAt: AT_LIMIT }) });
  assert.equal(reserved(atLimit).attempt.reserved, FULL_PLAN);
  const stale = refusalFor({}, { prices: priceTable({ takenAt: ONE_SECOND_TOO_OLD }) });
  assert.deepEqual(stale, notEstimable('price_stale'));
});

test('a price taken at the supplied clock is accepted; one second later is refused', () => {
  assert.equal(refusalFor({}, { prices: priceTable({ takenAt: NOW }) }).ok, true);
  const future = refusalFor({}, { prices: priceTable({ takenAt: ONE_SECOND_AHEAD }) });
  assert.deepEqual(future, notEstimable('price_from_future'));
});

test('the age limit is the caller value, with no default', () => {
  const config = openAiConfig({ maxPriceAgeSeconds: 1 });
  const oneSecond = priceTable({ takenAt: '2025-12-31T23:59:59Z' });
  assert.equal(refusalFor({}, { config, prices: oneSecond }).ok, true);
  const twoSeconds = priceTable({ takenAt: '2025-12-31T23:59:58Z' });
  assert.deepEqual(refusalFor({}, { config, prices: twoSeconds }), notEstimable('price_stale'));
});

test('a malformed clock or price timestamp is refused', () => {
  for (const now of [undefined, '', '2026-01-01', '2026-01-01T00:00:00.000Z', 1_767_225_600]) {
    assert.deepEqual(refusalFor({}, { now }), notEstimable('clock_invalid'), String(now));
  }
  for (const takenAt of [undefined, '', '2025-12-31', '2025-02-29T00:00:00Z', 1_767_139_200]) {
    const prices = priceTable({ takenAt });
    const result = refusalFor({}, { prices });
    assert.deepEqual(result, notEstimable('price_timestamp_invalid'), String(takenAt));
  }
});

// --- Input size and caps -----------------------------------------------------

test('input at its byte limit proceeds; one byte more is over the limit', () => {
  assert.equal(reserved(refusalFor({ inputBytes: 4000 })).attempt.reserved, FULL_PLAN);
  assert.deepEqual(refusalFor({ inputBytes: 4001 }), notEstimable('input_over_limit'));
  const review = { callType: 'review' };
  assert.equal(reserved(refusalFor({ ...review, inputBytes: 8000 })).attempt.reserved, FULL_REVIEW);
  assert.deepEqual(refusalFor({ ...review, inputBytes: 8001 }), notEstimable('input_over_limit'));
  assert.equal(reserved(refusalFor({ inputBytes: 0 })).attempt.estimatedInputTokens, 0);
});

test('an invalid input size is refused', () => {
  for (const inputBytes of [-1, 1.5, Number.NaN, 2 ** 53, '4000', 4000n, undefined]) {
    const result = refusalFor({ inputBytes });
    assert.deepEqual(result, notEstimable('input_size_invalid'), String(inputBytes));
  }
});

const INVALID_POSITIVE_INTEGERS: readonly unknown[] = [
  undefined,
  null,
  0,
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  2 ** 53,
  '4',
  4n,
];

test('a missing or invalid bytes-per-token ratio is refused', () => {
  for (const bytesPerToken of INVALID_POSITIVE_INTEGERS) {
    const config = openAiConfig({ bytesPerToken });
    const result = refusalFor({}, { config });
    assert.deepEqual(result, notEstimable('bytes_per_token_invalid'), String(bytesPerToken));
  }
  const { bytesPerToken: _omitted, ...rest } = openAiConfig();
  const absent = refusalFor({}, { config: cast<OpenAiBudgetConfig>(rest) });
  assert.deepEqual(absent, notEstimable('bytes_per_token_invalid'));
});

test('a missing or invalid maximum price age is refused', () => {
  for (const maxPriceAgeSeconds of INVALID_POSITIVE_INTEGERS) {
    const config = openAiConfig({ maxPriceAgeSeconds });
    const result = refusalFor({}, { config });
    assert.deepEqual(result, notEstimable('max_price_age_invalid'), String(maxPriceAgeSeconds));
  }
  const { maxPriceAgeSeconds: _omitted, ...rest } = openAiConfig();
  const absent = refusalFor({}, { config: cast<OpenAiBudgetConfig>(rest) });
  assert.deepEqual(absent, notEstimable('max_price_age_invalid'));
});

test('a missing or invalid input cap is refused', () => {
  const limitSets: readonly unknown[] = [
    undefined,
    null,
    {},
    { plan: undefined },
    { plan: null },
    { plan: { maxOutputTokens: 1000 } },
    { review: LIMITS.review },
  ];
  for (const limits of limitSets) {
    const result = refusalFor({}, { config: openAiConfig({ limits }) });
    assert.deepEqual(result, notEstimable('input_cap_invalid'));
  }
  for (const maxInputBytes of INVALID_POSITIVE_INTEGERS) {
    const limits = { plan: { maxInputBytes, maxOutputTokens: 1000 } };
    const result = refusalFor({}, { config: openAiConfig({ limits }) });
    assert.deepEqual(result, notEstimable('input_cap_invalid'), String(maxInputBytes));
  }
});

test('a missing or invalid output cap is refused', () => {
  for (const maxOutputTokens of INVALID_POSITIVE_INTEGERS) {
    const limits = { plan: { maxInputBytes: 4000, maxOutputTokens } };
    const result = refusalFor({}, { config: openAiConfig({ limits }) });
    assert.deepEqual(result, notEstimable('output_cap_invalid'), String(maxOutputTokens));
  }
});

test('caps are per call type', () => {
  const config = openAiConfig({ limits: { plan: LIMITS.plan } });
  assert.equal(refusalFor({}, { config }).ok, true);
  const review = refusalFor({ callType: 'review', inputBytes: 10 }, { config });
  assert.deepEqual(review, notEstimable('input_cap_invalid'));
});

// --- Prices and features -------------------------------------------------------

test('an unpriced model is refused', () => {
  assert.deepEqual(refusalFor({ model: 'other-model' }), notEstimable('model_unpriced'));
  assert.deepEqual(refusalFor({ model: 42 }), notEstimable('model_unpriced'));
  const nullEntry = new Map([[MODEL, cast<PriceEntry>(null)]]);
  assert.deepEqual(refusalFor({}, { prices: nullEntry }), notEstimable('model_unpriced'));
  const empty = new Map<string, PriceEntry>();
  assert.deepEqual(refusalFor({}, { prices: empty }), notEstimable('model_unpriced'));
});

test('input, cached-input and output prices are each required', () => {
  for (const category of PRICE_CATEGORIES) {
    const undefinedPrice = refusalFor({}, { prices: priceTable({ [category]: undefined }) });
    assert.deepEqual(undefinedPrice, notEstimable('price_category_missing'), category);
    const entry: Record<string, unknown> = { takenAt: TAKEN_AT, ...RATES };
    delete entry[category];
    const absent = new Map([[MODEL, cast<PriceEntry>(Object.freeze(entry))]]);
    assert.deepEqual(refusalFor({}, { prices: absent }), notEstimable('price_category_missing'));
  }
});

test('an invalid price is refused; a zero price is accepted', () => {
  for (const category of PRICE_CATEGORIES) {
    for (const value of [-1n, 1, '1', null, 1.5]) {
      const result = refusalFor({}, { prices: priceTable({ [category]: value }) });
      assert.deepEqual(
        result,
        notEstimable('price_category_invalid'),
        `${category} ${String(value)}`,
      );
    }
    assert.equal(refusalFor({}, { prices: priceTable({ [category]: 0n }) }).ok, true);
  }
});

test('any requested feature is unpriced and refused', () => {
  assert.deepEqual(refusalFor({ features: ['web_search'] }), notEstimable('feature_unpriced'));
  const two = refusalFor({ features: ['file_search', 'web_search'] });
  assert.deepEqual(two, notEstimable('feature_unpriced'));
  assert.equal(refusalFor({ features: [] }).ok, true);
});

// --- Allowance and balance ---------------------------------------------------

test('a missing or invalid OpenAI allowance is refused as budget_insufficient', () => {
  for (const allowance of [undefined, null, -1n, 18_000, '18000']) {
    const result = refusalFor({}, { config: openAiConfig({ allowance }) });
    assert.deepEqual(result, insufficient('allowance_invalid'), String(allowance));
  }
});

test('a reservation equal to the remaining balance proceeds; one micro-USD more is refused', () => {
  const exact = refusalFor({}, { config: openAiConfig({ allowance: FULL_PLAN }) });
  assert.equal(reserved(exact).attempt.reserved, FULL_PLAN);
  assert.equal(openAiRemaining(reserved(exact).ledger, FULL_PLAN), 0n);
  const short = refusalFor({}, { config: openAiConfig({ allowance: FULL_PLAN - 1n }) });
  assert.deepEqual(short, insufficient('balance'));
  const zero = openAiConfig({ allowance: 0n });
  assert.deepEqual(refusalFor({}, { config: zero }), insufficient('balance'));
  const free = priceTable({ input: 0n, cachedInput: 0n, output: 0n });
  assert.equal(refusalFor({}, { config: zero, prices: free }).ok, true);
});

// --- Check order and programming errors -------------------------------------

test('reservation checks run in the documented order; the first failure wins', () => {
  const used = reservePlan(createBudgetLedger(), 'used');
  let ledger = settled(settleOpenAi(used.ledger, 'used', null)).ledger;
  let now: unknown = 'not-a-clock';
  const planLimits: Record<string, unknown> = {};
  const request: Record<string, unknown> = {
    attemptId: '',
    callType: 'plan',
    model: 'other-model',
    inputBytes: -1,
    features: ['web_search'],
  };
  const config: Record<string, unknown> = {
    allowance: -1n,
    bytesPerToken: 0,
    maxPriceAgeSeconds: 0,
    limits: { plan: planLimits },
  };
  const entry: Record<string, unknown> = { takenAt: 'not-a-timestamp' };
  const prices = new Map([[MODEL, cast<PriceEntry>(entry)]]);
  const attempt = (): OpenAiReserveResult =>
    reserveOpenAi(
      ledger,
      cast<OpenAiReservationRequest>(request),
      cast<OpenAiReservationContext>({ now, config, prices }),
    );

  assert.deepEqual(attempt(), ledgerError('reservation_id_invalid'));
  request.attemptId = 'used';
  assert.deepEqual(attempt(), ledgerError('reservation_id_reused'));
  request.attemptId = 'fresh';
  assert.deepEqual(attempt(), notEstimable('ledger_blocked_usage_malformed'));
  ledger = createBudgetLedger();
  assert.deepEqual(attempt(), notEstimable('bytes_per_token_invalid'));
  config.bytesPerToken = 4;
  assert.deepEqual(attempt(), notEstimable('max_price_age_invalid'));
  config.maxPriceAgeSeconds = THIRTY_DAYS;
  assert.deepEqual(attempt(), notEstimable('input_cap_invalid'));
  planLimits.maxInputBytes = 4000;
  assert.deepEqual(attempt(), notEstimable('output_cap_invalid'));
  planLimits.maxOutputTokens = 1000;
  assert.deepEqual(attempt(), notEstimable('input_size_invalid'));
  request.inputBytes = 4001;
  assert.deepEqual(attempt(), notEstimable('input_over_limit'));
  request.inputBytes = 4000;
  assert.deepEqual(attempt(), notEstimable('feature_unpriced'));
  request.features = [];
  assert.deepEqual(attempt(), notEstimable('clock_invalid'));
  now = NOW;
  assert.deepEqual(attempt(), notEstimable('model_unpriced'));
  request.model = MODEL;
  assert.deepEqual(attempt(), notEstimable('price_category_missing'));
  entry.input = -1n;
  assert.deepEqual(attempt(), notEstimable('price_category_invalid'));
  entry.input = RATES.input;
  assert.deepEqual(attempt(), notEstimable('price_category_missing'));
  entry.cachedInput = RATES.cachedInput;
  assert.deepEqual(attempt(), notEstimable('price_category_missing'));
  entry.output = RATES.output;
  assert.deepEqual(attempt(), notEstimable('price_timestamp_invalid'));
  entry.takenAt = ONE_SECOND_AHEAD;
  assert.deepEqual(attempt(), notEstimable('price_from_future'));
  entry.takenAt = ONE_SECOND_TOO_OLD;
  assert.deepEqual(attempt(), notEstimable('price_stale'));
  entry.takenAt = AT_LIMIT;
  assert.deepEqual(attempt(), insufficient('allowance_invalid'));
  config.allowance = FULL_PLAN - 1n;
  assert.deepEqual(attempt(), insufficient('balance'));
  config.allowance = FULL_PLAN;
  assert.equal(reserved(attempt()).attempt.reserved, FULL_PLAN);
});

test('programming errors throw a TypeError with a fixed message', () => {
  const ledger = createBudgetLedger();
  const context = openAiContext();
  const cases: readonly [() => unknown, string][] = [
    [() => reserveOpenAi(ledger, cast(null), context), 'budget-ledger: request must be an object'],
    [
      () => reserveOpenAi(ledger, openAiRequest(), cast(null)),
      'budget-ledger: context must be an object',
    ],
    [
      () => reserveOpenAi(ledger, openAiRequest(), cast({ ...context, config: null })),
      'budget-ledger: config must be an object',
    ],
    [
      () => reserveOpenAi(ledger, openAiRequest(), cast({ ...context, prices: {} })),
      'budget-ledger: prices must be a map',
    ],
    [
      () => reserveOpenAi(ledger, openAiRequest({ callType: 'other' }), context),
      'budget-ledger: unknown call type',
    ],
    [
      () => reserveOpenAi(ledger, openAiRequest({ features: 'web_search' }), context),
      'budget-ledger: features must be an array',
    ],
    [() => reserveClaude(ledger, 'c1', cast(null)), 'budget-ledger: config must be an object'],
    [() => openAiRemaining(ledger, cast(1)), 'budget-ledger: allowance must be bigint'],
    [() => claudeRemaining(ledger, cast(1)), 'budget-ledger: allowance must be bigint'],
  ];
  for (const [run, message] of cases) {
    assert.throws(run, { name: 'TypeError', message });
  }
});

// --- Identifiers ---------------------------------------------------------------

test('invalid and reused attempt ids return fixed errors without changing the ledger', () => {
  const first = reservePlan(createBudgetLedger(), 'attempt-1');
  const before = structuredClone(first.ledger);
  for (const attemptId of ['', 7, undefined, null]) {
    const result = reserveOpenAi(first.ledger, openAiRequest({ attemptId }), openAiContext());
    assert.deepEqual(result, ledgerError('reservation_id_invalid'));
  }
  const reuse = reserveOpenAi(first.ledger, openAiRequest(), openAiContext());
  assert.deepEqual(reuse, ledgerError('reservation_id_reused'));
  const afterSettle = settled(settleOpenAi(first.ledger, 'attempt-1', undefined)).ledger;
  const reuseSettled = reserveOpenAi(afterSettle, openAiRequest(), openAiContext());
  assert.deepEqual(reuseSettled, ledgerError('reservation_id_reused'));
  assert.deepEqual(first.ledger, before);
  assert.ok(Object.isFrozen(reuse));
});

test('duplicate settlement and unknown ids return fixed errors without changing the ledger', () => {
  const first = reservePlan(createBudgetLedger(), 'attempt-1');
  const once = settled(settleOpenAi(first.ledger, 'attempt-1', usage(800, 200, 500)));
  const before = structuredClone(once.ledger);
  const duplicates = [usage(800, 200, 500), undefined, null, usage(1, 0, 1)];
  for (const repeat of duplicates) {
    const result = settleOpenAi(once.ledger, 'attempt-1', repeat);
    assert.deepEqual(result, ledgerError('reservation_already_settled'));
  }
  for (const attemptId of ['attempt-2', '', 7, undefined]) {
    const result = settleOpenAi(once.ledger, cast<string>(attemptId), usage(1, 0, 1));
    assert.deepEqual(result, ledgerError('reservation_unknown'));
  }
  assert.deepEqual(once.ledger, before);
  assert.deepEqual(openAiTotals(once.ledger), { outstanding: 0n, committed: 9450n });
});

// --- Settlement ------------------------------------------------------------------

test('reported usage replaces the reservation at the rates captured at reservation', () => {
  const first = reservePlan(createBudgetLedger(), 'attempt-1');
  const doubled = priceTable({ input: 6_000_000n, cachedInput: 1_500_000n, output: 30_000_000n });
  const second = reserveOpenAi(
    first.ledger,
    openAiRequest({ attemptId: 'attempt-2' }),
    openAiContext({ prices: doubled }),
  );
  const ledger = reserved(second).ledger;
  // (800 - 200) * 3 + 200 * 0.75 + 500 * 15 = 1800 + 150 + 7500 micro-USD.
  const one = settled(settleOpenAi(ledger, 'attempt-1', usage(800, 200, 500)));
  assert.deepEqual(one.settlement, {
    usageStatus: 'reported',
    usage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 500 },
    committed: 9450n,
    exceededEstimate: false,
  });
  const two = settled(settleOpenAi(one.ledger, 'attempt-2', usage(800, 200, 500)));
  assert.equal(two.settlement.committed, 18_900n);
  assert.deepEqual(openAiTotals(two.ledger), { outstanding: 0n, committed: 28_350n });
  assert.equal(openAiRemaining(two.ledger, 1_000_000n), 1_000_000n - 28_350n);
  assert.equal(two.ledger.openAiBlock, null);
});

test('usage exactly at the estimate and cap commits the reservation and does not block', () => {
  const first = reservePlan(createBudgetLedger(), 'attempt-1');
  const exact = settled(settleOpenAi(first.ledger, 'attempt-1', usage(1000, 0, 1000)));
  assert.equal(exact.settlement.committed, FULL_PLAN);
  assert.equal(exact.settlement.exceededEstimate, false);
  assert.equal(exact.ledger.openAiBlock, null);
  const second = reservePlan(createBudgetLedger(), 'attempt-1');
  const cached = settled(settleOpenAi(second.ledger, 'attempt-1', usage(1000, 1000, 1000)));
  assert.equal(cached.settlement.committed, 15_750n);
  assert.equal(reservePlan(exact.ledger, 'attempt-2').attempt.reserved, FULL_PLAN);
});

test('missing usage keeps the full reservation and does not block', () => {
  const first = reservePlan(createBudgetLedger(), 'attempt-1');
  const result = settled(settleOpenAi(first.ledger, 'attempt-1', undefined));
  assert.deepEqual(result.settlement, {
    usageStatus: 'missing',
    usage: null,
    committed: FULL_PLAN,
    exceededEstimate: false,
  });
  assert.equal(result.ledger.openAiBlock, null);
  assert.deepEqual(openAiTotals(result.ledger), { outstanding: 0n, committed: FULL_PLAN });
  assert.equal(reservePlan(result.ledger, 'attempt-2').attempt.reserved, FULL_PLAN);
});

test('malformed usage keeps the full reservation and blocks later OpenAI reservations', () => {
  let getterReads = 0;
  const withGetter = { cachedInputTokens: 0, outputTokens: 1 };
  Object.defineProperty(withGetter, 'inputTokens', {
    enumerable: true,
    get: () => {
      getterReads += 1;
      return 1;
    },
  });
  const malformed: readonly unknown[] = [
    null,
    'usage',
    42,
    [],
    [1, 0, 1],
    {},
    { inputTokens: 1, cachedInputTokens: 0 },
    { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0 },
    { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, [Symbol('extra')]: 0 },
    { input_tokens: 1, cachedInputTokens: 0, outputTokens: 1 },
    usage(-1, 0, 1),
    usage(1, -1, 1),
    usage(1, 0, -1),
    usage(1.5, 0, 1),
    usage(2 ** 53, 0, 1),
    usage(Number.NaN, 0, 1),
    { inputTokens: '1', cachedInputTokens: 0, outputTokens: 1 },
    { inputTokens: 1n, cachedInputTokens: 0, outputTokens: 1 },
    usage(1, 2, 1),
    withGetter,
    Object.create({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 }) as unknown,
  ];
  for (const [index, value] of malformed.entries()) {
    const first = reservePlan(createBudgetLedger(), 'attempt-1');
    const result = settled(settleOpenAi(first.ledger, 'attempt-1', value));
    assert.deepEqual(
      result.settlement,
      { usageStatus: 'malformed', usage: null, committed: FULL_PLAN, exceededEstimate: false },
      `case ${index}`,
    );
    assert.equal(result.ledger.openAiBlock, 'usage_malformed');
    const next = reserveOpenAi(
      result.ledger,
      openAiRequest({ attemptId: 'attempt-2' }),
      openAiContext(),
    );
    assert.deepEqual(next, notEstimable('ledger_blocked_usage_malformed'));
  }
  assert.equal(getterReads, 0);
});

test('reported output above the cap commits the actual cost and blocks later reservations', () => {
  const config = openAiConfig({ allowance: FULL_PLAN });
  const first = reservePlan(createBudgetLedger(), 'attempt-1', config);
  // 1000 * 3 + 1001 * 15 = 18_015 micro-USD, above the 18_000 reservation.
  const result = settled(settleOpenAi(first.ledger, 'attempt-1', usage(1000, 0, 1001)));
  assert.equal(result.settlement.committed, 18_015n);
  assert.equal(result.settlement.exceededEstimate, true);
  assert.equal(result.ledger.openAiBlock, 'usage_exceeded');
  assert.equal(openAiRemaining(result.ledger, FULL_PLAN), -15n);
  const next = reserveOpenAi(
    result.ledger,
    openAiRequest({ attemptId: 'attempt-2' }),
    openAiContext(),
  );
  assert.deepEqual(next, notEstimable('ledger_blocked_usage_exceeded'));
});

test('reported input above the estimate blocks even when the cost is below the reservation', () => {
  const cases: readonly [unknown, bigint][] = [
    [usage(1001, 0, 0), 3003n],
    // 1001 * 0.75 = 750.75, rounded up once.
    [usage(1001, 1001, 0), 751n],
  ];
  for (const [value, committed] of cases) {
    const first = reservePlan(createBudgetLedger(), 'attempt-1');
    const result = settled(settleOpenAi(first.ledger, 'attempt-1', value));
    assert.equal(result.settlement.committed, committed);
    assert.equal(result.settlement.exceededEstimate, true);
    assert.equal(result.ledger.openAiBlock, 'usage_exceeded');
  }
});

test('the first block reason is kept and outstanding attempts can still settle', () => {
  let ledger = reservePlan(createBudgetLedger(), 'attempt-1').ledger;
  ledger = reservePlan(ledger, 'attempt-2').ledger;
  ledger = settled(settleOpenAi(ledger, 'attempt-1', null)).ledger;
  assert.equal(ledger.openAiBlock, 'usage_malformed');
  const second = settled(settleOpenAi(ledger, 'attempt-2', usage(1000, 0, 1001)));
  assert.equal(second.settlement.committed, 18_015n);
  assert.equal(second.ledger.openAiBlock, 'usage_malformed');
  const next = reserveOpenAi(
    second.ledger,
    openAiRequest({ attemptId: 'attempt-3' }),
    openAiContext(),
  );
  assert.deepEqual(next, notEstimable('ledger_blocked_usage_malformed'));
});

// --- Retries and outstanding attempts --------------------------------------------

test('each retry is reserved separately and must fit after the previous attempt', () => {
  const short = openAiConfig({ allowance: 2n * FULL_PLAN - 1n });
  const first = reservePlan(createBudgetLedger(), 'attempt-1', short);
  const failed = settled(settleOpenAi(first.ledger, 'attempt-1', undefined)).ledger;
  const retry = reserveOpenAi(
    failed,
    openAiRequest({ attemptId: 'attempt-2' }),
    openAiContext({ config: short }),
  );
  assert.deepEqual(retry, insufficient('balance'));

  const enough = openAiConfig({ allowance: 2n * FULL_PLAN });
  const again = reservePlan(createBudgetLedger(), 'attempt-1', enough);
  const missing = settled(settleOpenAi(again.ledger, 'attempt-1', undefined)).ledger;
  const second = reservePlan(missing, 'attempt-2', enough);
  assert.equal(openAiRemaining(second.ledger, 2n * FULL_PLAN), 0n);
  const third = reserveOpenAi(
    second.ledger,
    openAiRequest({ attemptId: 'attempt-3' }),
    openAiContext({ config: enough }),
  );
  assert.deepEqual(third, insufficient('balance'));
});

test('outstanding reservations each count against the balance', () => {
  const config = openAiConfig({ allowance: 2n * FULL_PLAN });
  let ledger = reservePlan(createBudgetLedger(), 'attempt-1', config).ledger;
  ledger = reservePlan(ledger, 'attempt-2', config).ledger;
  assert.deepEqual(openAiTotals(ledger), { outstanding: 2n * FULL_PLAN, committed: 0n });
  const third = openAiRequest({ attemptId: 'attempt-3' });
  assert.deepEqual(
    reserveOpenAi(ledger, third, openAiContext({ config })),
    insufficient('balance'),
  );
  ledger = settled(settleOpenAi(ledger, 'attempt-1', usage(800, 200, 500))).ledger;
  assert.deepEqual(openAiTotals(ledger), { outstanding: FULL_PLAN, committed: 9450n });
  assert.deepEqual(
    reserveOpenAi(ledger, third, openAiContext({ config })),
    insufficient('balance'),
  );
});

test('a lower settled cost frees exactly the difference for the next attempt', () => {
  const config = openAiConfig({ allowance: 9450n + FULL_PLAN });
  const first = reservePlan(createBudgetLedger(), 'attempt-1', config);
  const cheap = settled(settleOpenAi(first.ledger, 'attempt-1', usage(800, 200, 500))).ledger;
  const second = reservePlan(cheap, 'attempt-2', config);
  assert.equal(openAiRemaining(second.ledger, 9450n + FULL_PLAN), 0n);
  const tight = openAiConfig({ allowance: 9450n + FULL_PLAN - 1n });
  const refused = reserveOpenAi(
    cheap,
    openAiRequest({ attemptId: 'attempt-2' }),
    openAiContext({ config: tight }),
  );
  assert.deepEqual(refused, insufficient('balance'));
});

// --- Claude Code -------------------------------------------------------------------

test('a Claude reservation needs remaining allowance of at least the full cap', () => {
  const cap = CLAUDE.maxBudgetPerInvocation;
  const exact = claudeReserved(
    reserveClaude(createBudgetLedger(), 'c1', claudeConfig({ allowance: cap })),
  );
  assert.deepEqual(exact.invocation, { invocationId: 'c1', cap, settlement: null });
  assert.equal(claudeRemaining(exact.ledger, cap), 0n);
  const short = reserveClaude(createBudgetLedger(), 'c1', claudeConfig({ allowance: cap - 1n }));
  assert.deepEqual(short, insufficient('balance'));

  const twice = claudeConfig({ allowance: 2n * cap });
  let ledger = claudeReserved(reserveClaude(createBudgetLedger(), 'c1', twice)).ledger;
  ledger = claudeReserved(reserveClaude(ledger, 'c2', twice)).ledger;
  assert.deepEqual(reserveClaude(ledger, 'c3', twice), insufficient('balance'));
  assert.deepEqual(claudeTotals(ledger), { outstanding: 2n * cap, debited: 0n, reported: 0n });
});

test('a missing or invalid Claude cap or allowance is refused as budget_insufficient', () => {
  for (const maxBudgetPerInvocation of [undefined, null, 0n, -1n, 2_000_000, '2']) {
    const config = claudeConfig({ maxBudgetPerInvocation, allowance: undefined });
    const result = reserveClaude(createBudgetLedger(), 'c1', config);
    assert.deepEqual(result, insufficient('claude_cap_invalid'), String(maxBudgetPerInvocation));
  }
  for (const allowance of [undefined, null, -1n, 5_000_000, '5']) {
    const result = reserveClaude(createBudgetLedger(), 'c1', claudeConfig({ allowance }));
    assert.deepEqual(result, insufficient('allowance_invalid'), String(allowance));
  }
  const zero = claudeConfig({ allowance: 0n });
  assert.deepEqual(reserveClaude(createBudgetLedger(), 'c1', zero), insufficient('balance'));
});

test('Claude settlement debits the full cap and keeps the reported figure separately', () => {
  const cap = CLAUDE.maxBudgetPerInvocation;
  const cases: readonly [unknown, string, bigint | null, boolean][] = [
    [300_000n, 'reported', 300_000n, false],
    [0n, 'reported', 0n, false],
    [cap, 'reported', cap, false],
    [cap + 1n, 'reported', cap + 1n, true],
    [undefined, 'missing', null, false],
    [-1n, 'malformed', null, false],
    [null, 'malformed', null, false],
    [0.3, 'malformed', null, false],
    [300_000, 'malformed', null, false],
    ['0.30', 'malformed', null, false],
  ];
  for (const [reportedCost, reportedStatus, kept, reportedExceedsCap] of cases) {
    const first = claudeReserved(reserveClaude(createBudgetLedger(), 'c1', claudeConfig()));
    const result = claudeSettled(settleClaude(first.ledger, 'c1', reportedCost));
    assert.deepEqual(result.settlement, {
      debited: cap,
      reportedStatus,
      reportedCost: kept,
      reportedExceedsCap,
    });
    assert.deepEqual(claudeTotals(result.ledger), {
      outstanding: 0n,
      debited: cap,
      reported: kept ?? 0n,
    });
    assert.equal(claudeRemaining(result.ledger, CLAUDE.allowance), CLAUDE.allowance - cap);
  }
});

test('Claude ids return fixed errors without changing the ledger', () => {
  const first = claudeReserved(reserveClaude(createBudgetLedger(), 'c1', claudeConfig()));
  const before = structuredClone(first.ledger);
  for (const id of ['', 7, undefined]) {
    const result = reserveClaude(first.ledger, cast<string>(id), claudeConfig());
    assert.deepEqual(result, ledgerError('reservation_id_invalid'));
  }
  assert.deepEqual(
    reserveClaude(first.ledger, 'c1', claudeConfig()),
    ledgerError('reservation_id_reused'),
  );
  assert.deepEqual(settleClaude(first.ledger, 'c2', 1n), ledgerError('reservation_unknown'));
  const once = claudeSettled(settleClaude(first.ledger, 'c1', 1n)).ledger;
  const onceBefore = structuredClone(once);
  assert.deepEqual(settleClaude(once, 'c1', 1n), ledgerError('reservation_already_settled'));
  assert.deepEqual(settleClaude(once, 'c1', undefined), ledgerError('reservation_already_settled'));
  assert.deepEqual(reserveClaude(once, 'c1', claudeConfig()), ledgerError('reservation_id_reused'));
  assert.deepEqual(first.ledger, before);
  assert.deepEqual(once, onceBefore);
});

// --- Independence --------------------------------------------------------------------

test('the OpenAI and Claude allowances are independent', () => {
  const tight = openAiConfig({ allowance: FULL_PLAN });
  let ledger = reservePlan(createBudgetLedger(), 'shared', tight).ledger;
  ledger = settled(settleOpenAi(ledger, 'shared', null)).ledger;
  const blocked = reserveOpenAi(
    ledger,
    openAiRequest({ attemptId: 'next' }),
    openAiContext({ config: tight }),
  );
  assert.deepEqual(blocked, notEstimable('ledger_blocked_usage_malformed'));

  const claude = claudeReserved(reserveClaude(ledger, 'shared', claudeConfig()));
  const exhausted = claudeConfig({ allowance: CLAUDE.maxBudgetPerInvocation });
  const full = claudeReserved(reserveClaude(createBudgetLedger(), 'c1', exhausted));
  const done = claudeSettled(settleClaude(full.ledger, 'c1', 9_999_999n)).ledger;
  assert.deepEqual(reserveClaude(done, 'c2', exhausted), insufficient('balance'));
  const openAi = reservePlan(done, 'attempt-1', tight);
  assert.equal(openAi.attempt.reserved, FULL_PLAN);
  assert.deepEqual(openAiTotals(done), { outstanding: 0n, committed: 0n });
  assert.deepEqual(openAiTotals(claude.ledger), openAiTotals(ledger));
  assert.deepEqual(claudeTotals(ledger), { outstanding: 0n, debited: 0n, reported: 0n });
});

// --- Purity ---------------------------------------------------------------------------

test('every result and ledger is deeply frozen and inputs are never changed', () => {
  const empty = createBudgetLedger();
  assertDeepFrozen(empty);
  const emptyBefore = structuredClone(empty);
  const one = reservePlan(empty, 'attempt-1');
  const oneBefore = structuredClone(one.ledger);
  const two = settled(settleOpenAi(one.ledger, 'attempt-1', usage(800, 200, 500)));
  const twoBefore = structuredClone(two.ledger);
  const three = claudeReserved(reserveClaude(two.ledger, 'c1', claudeConfig()));
  const threeBefore = structuredClone(three.ledger);
  const four = claudeSettled(settleClaude(three.ledger, 'c1', 1n));
  const refusal = refusalFor({ inputBytes: 4001 });
  const error = settleOpenAi(empty, 'missing', undefined);
  for (const value of [one, two, three, four, refusal, error]) assertDeepFrozen(value);
  assertDeepFrozen(openAiTotals(four.ledger));
  assertDeepFrozen(claudeTotals(four.ledger));
  assert.deepEqual(empty, emptyBefore);
  assert.deepEqual(one.ledger, oneBefore);
  assert.deepEqual(two.ledger, twoBefore);
  assert.deepEqual(three.ledger, threeBefore);
  assert.notEqual(one.ledger, empty);
  assert.equal(empty.openAiAttempts.length, 0);
  assert.equal(four.ledger.openAiAttempts.length, 1);
  assert.equal(four.ledger.claudeInvocations.length, 1);
});
