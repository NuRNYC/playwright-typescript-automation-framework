/**
 * Unit tests for the offline budget event codec and replay (ADR-0014 section
 * 8). Every price, model name, allowance, id and clock value is synthetic and
 * chosen for exact arithmetic; nothing is read from the environment, the
 * network or a real price list. The only file read is this module's own
 * source, as text, for the static checks.
 *
 * Default fixture: rates 2_000_000 (input), 500_000 (cached input) and
 * 8_000_000 (output) micro-USD per million tokens; 3 bytes per token; a plan
 * call of 3000 input bytes capped at 2000 output tokens, so a reservation is
 * (1000 * 2_000_000 + 2000 * 8_000_000) / 1_000_000 = 18_000, and reported
 * usage of 900 input (300 cached) and 1500 output tokens commits
 * (600 * 2_000_000 + 300 * 500_000 + 1500 * 8_000_000) / 1_000_000 = 13_350.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as budgetRecord from './budget-record.ts';
import {
  BUDGET_EVENT_TYPES,
  BUDGET_PROVIDERS,
  BUDGET_REPLAY_FAILURES,
  CLAUDE_REFUSAL_EVIDENCE,
  MAX_MICRO_USD,
  OPENAI_REFUSAL_EVIDENCE,
  REFUSAL_EVIDENCE_KINDS,
  REPORT_STATUSES,
  applyBudgetEvent,
  decodeBudgetEvent,
  decodeMicroUsd,
  encodeBudgetEvent,
  encodeMicroUsd,
  isBudgetEventType,
  replayBudgetEvents,
  type BudgetEventInput,
  type BudgetRecord,
  type BudgetReplayFailure,
  type BudgetReplaySuccess,
  type ClaudeInputs,
  type EncodedBudgetEvent,
  type OpenAiInputs,
  type OpenAiRefusalDetail,
} from './budget-record.ts';
import {
  BUDGET_INSUFFICIENT_DETAILS,
  COST_NOT_ESTIMABLE_DETAILS,
  createBudgetLedger,
  reserveClaude,
  reserveOpenAi,
  settleClaude,
  settleOpenAi,
  type BudgetInsufficientDetail,
  type BudgetLedger,
  type CallType,
  type ClaudeReportStatus,
  type MicroUsd,
  type OpenAiRates,
  type OpenAiUsage,
  type OpenAiUsageStatus,
} from './budget-ledger.ts';
import { canonicalize } from './canonical-json.ts';

const MODEL = 'synthetic-model-x';
const CLOCK = '2026-01-10T00:00:00Z';
/** Exactly one day before CLOCK, the configured maximum age. */
const AT_LIMIT = '2026-01-09T00:00:00Z';
const ONE_SECOND_TOO_OLD = '2026-01-08T23:59:59Z';
const ONE_SECOND_AHEAD = '2026-01-10T00:00:01Z';
const DAY = 86_400;

const RATES: OpenAiRates = Object.freeze({
  input: 2_000_000n,
  cachedInput: 500_000n,
  output: 8_000_000n,
});
const FULL = 18_000n;
const REPORTED = 13_350n;
const USAGE: OpenAiUsage = Object.freeze({
  inputTokens: 900,
  cachedInputTokens: 300,
  outputTokens: 1500,
});

const CAP = 1_000_000n;
const CLAUDE_ALLOWANCE = 3_000_000n;
const MAX_TEXT = '9223372036854775807';

type Json = Record<string, unknown>;

function openAiInputs(overrides: Partial<OpenAiInputs> = {}): OpenAiInputs {
  return Object.freeze({
    model: MODEL,
    clock: CLOCK,
    priceTakenAt: AT_LIMIT,
    rates: RATES,
    bytesPerToken: 3,
    maxPriceAgeSeconds: DAY,
    inputBytes: 3000,
    maxInputBytes: 65_536,
    maxOutputTokens: 2000,
    allowance: 20_000n,
    ...overrides,
  });
}

function claudeInputs(overrides: Partial<ClaudeInputs> = {}): ClaudeInputs {
  return Object.freeze({ cap: CAP, allowance: CLAUDE_ALLOWANCE, ...overrides });
}

type ReserveOptions = {
  inputs?: OpenAiInputs;
  estimated?: number;
  reserved?: MicroUsd;
  callType?: CallType;
};

function reserve(attemptId: string, options: ReserveOptions = {}): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_reserved',
    provider: 'openai',
    attemptId,
    callType: options.callType ?? 'plan',
    inputs: options.inputs ?? openAiInputs(),
    estimatedInputTokens: options.estimated ?? 1000,
    reserved: options.reserved ?? FULL,
  });
}

function settle(
  attemptId: string,
  usageStatus: OpenAiUsageStatus,
  reportedUsage: OpenAiUsage | null,
  committed: MicroUsd,
  exceededEstimate = false,
): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_settled',
    provider: 'openai',
    attemptId,
    usageStatus,
    reportedUsage,
    committed,
    exceededEstimate,
  });
}

function refusalReason(detail: string): 'cost_not_estimable' | 'budget_insufficient' {
  const costDetails: readonly string[] = COST_NOT_ESTIMABLE_DETAILS;
  return costDetails.includes(detail) ? 'cost_not_estimable' : 'budget_insufficient';
}

function refuse(
  attemptId: string,
  detail: OpenAiRefusalDetail,
  inputs: OpenAiInputs | null = null,
  callType: CallType = 'plan',
): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_refused',
    provider: 'openai',
    attemptId,
    callType,
    reason: refusalReason(detail),
    detail,
    evidence: OPENAI_REFUSAL_EVIDENCE[detail],
    inputs,
  });
}

function claudeReserve(
  invocationId: string,
  inputs: ClaudeInputs = claudeInputs(),
  reserved: MicroUsd = inputs.cap,
): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_reserved',
    provider: 'claude_code',
    invocationId,
    inputs,
    reserved,
  });
}

function claudeSettle(
  invocationId: string,
  reportedStatus: ClaudeReportStatus,
  reportedCost: MicroUsd | null,
  debited: MicroUsd = CAP,
  reportedExceedsCap = false,
): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_settled',
    provider: 'claude_code',
    invocationId,
    reportedStatus,
    reportedCost,
    debited,
    reportedExceedsCap,
  });
}

function claudeRefuse(
  invocationId: string,
  detail: BudgetInsufficientDetail,
  inputs: ClaudeInputs | null = null,
): EncodedBudgetEvent {
  return encodeBudgetEvent({
    type: 'budget_refused',
    provider: 'claude_code',
    invocationId,
    reason: 'budget_insufficient',
    detail,
    evidence: CLAUDE_REFUSAL_EVIDENCE[detail],
    inputs,
  });
}

/** A plain copy of an encoded event with its payload edited. */
function mutate(
  event: EncodedBudgetEvent,
  edit: (payload: Json) => void,
  type: unknown = event.type,
): BudgetEventInput {
  const payload = JSON.parse(JSON.stringify(event.payload)) as Json;
  edit(payload);
  return { type, payload };
}

function child(value: unknown): Json {
  return value as Json;
}

function replayed(events: readonly BudgetEventInput[]): BudgetReplaySuccess {
  const result = replayBudgetEvents(events);
  if (!result.ok) {
    throw new Error(
      `expected replay to verify; failed at ${String(result.index)}: ${result.failure}`,
    );
  }
  return result;
}

function assertRejected(
  events: readonly BudgetEventInput[],
  index: number,
  failure: BudgetReplayFailure,
): void {
  assert.deepEqual(replayBudgetEvents(events), { ok: false, index, failure });
}

function assertDeepFrozen(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  assert.ok(Object.isFrozen(value), 'expected a frozen object');
  for (const key of Reflect.ownKeys(value)) {
    assertDeepFrozen((value as Record<PropertyKey, unknown>)[key]);
  }
}

// --- Constants and module surface -------------------------------------------

test('the export list is pinned', () => {
  assert.deepEqual(Object.keys(budgetRecord).sort(), [
    'BUDGET_EVENT_TYPES',
    'BUDGET_PROVIDERS',
    'BUDGET_REPLAY_FAILURES',
    'CLAUDE_REFUSAL_EVIDENCE',
    'MAX_MICRO_USD',
    'OPENAI_REFUSAL_EVIDENCE',
    'REFUSAL_EVIDENCE_KINDS',
    'REPORT_STATUSES',
    'applyBudgetEvent',
    'decodeBudgetEvent',
    'decodeMicroUsd',
    'encodeBudgetEvent',
    'encodeMicroUsd',
    'isBudgetEventType',
    'replayBudgetEvents',
  ]);
});

test('constant lists are frozen, unique and fixed', () => {
  const lists: readonly (readonly string[])[] = [
    BUDGET_EVENT_TYPES,
    BUDGET_PROVIDERS,
    BUDGET_REPLAY_FAILURES,
    REFUSAL_EVIDENCE_KINDS,
    REPORT_STATUSES,
  ];
  for (const list of lists) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
  assert.deepEqual(
    [...BUDGET_EVENT_TYPES],
    ['budget_reserved', 'budget_settled', 'budget_refused'],
  );
  assert.deepEqual([...BUDGET_PROVIDERS], ['openai', 'claude_code']);
  assert.deepEqual(
    [...REFUSAL_EVIDENCE_KINDS],
    ['recomputed_from_inputs', 'recomputed_from_ledger', 'asserted'],
  );
  assert.deepEqual(
    [...BUDGET_REPLAY_FAILURES],
    [
      'malformed_event',
      'reservation_id_reused',
      'reservation_unknown',
      'reservation_already_settled',
      'reservation_not_granted',
      'derived_mismatch',
      'refusal_mismatch',
    ],
  );
  assert.ok(Object.isFrozen(OPENAI_REFUSAL_EVIDENCE));
  assert.ok(Object.isFrozen(CLAUDE_REFUSAL_EVIDENCE));
  assert.equal(isBudgetEventType('budget_settled'), true);
  assert.equal(isBudgetEventType('budget_paused'), false);
});

test('the evidence allowlists cover every ledger refusal detail exactly once', () => {
  assert.deepEqual(
    Object.keys(OPENAI_REFUSAL_EVIDENCE).sort(),
    [...COST_NOT_ESTIMABLE_DETAILS, 'allowance_invalid', 'balance'].sort(),
  );
  assert.deepEqual(
    Object.keys(CLAUDE_REFUSAL_EVIDENCE).sort(),
    [...BUDGET_INSUFFICIENT_DETAILS].sort(),
  );
});

test('the asserted and recomputed allowlists are pinned', () => {
  const byEvidence = (table: Readonly<Record<string, string>>, evidence: string): string[] =>
    Object.keys(table)
      .filter((detail) => table[detail] === evidence)
      .sort();
  assert.deepEqual(byEvidence(OPENAI_REFUSAL_EVIDENCE, 'asserted'), [
    'allowance_invalid',
    'bytes_per_token_invalid',
    'clock_invalid',
    'feature_unpriced',
    'input_cap_invalid',
    'input_size_invalid',
    'max_price_age_invalid',
    'model_unpriced',
    'output_cap_invalid',
    'price_category_invalid',
    'price_category_missing',
    'price_timestamp_invalid',
  ]);
  assert.deepEqual(byEvidence(OPENAI_REFUSAL_EVIDENCE, 'recomputed_from_inputs'), [
    'balance',
    'input_over_limit',
    'price_from_future',
    'price_stale',
  ]);
  assert.deepEqual(byEvidence(OPENAI_REFUSAL_EVIDENCE, 'recomputed_from_ledger'), [
    'ledger_blocked_usage_exceeded',
    'ledger_blocked_usage_malformed',
  ]);
  assert.deepEqual(byEvidence(CLAUDE_REFUSAL_EVIDENCE, 'asserted'), [
    'allowance_invalid',
    'claude_cap_invalid',
  ]);
  assert.deepEqual(byEvidence(CLAUDE_REFUSAL_EVIDENCE, 'recomputed_from_inputs'), ['balance']);
});

test('the module source reads no clock, environment, network or file and holds no price', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'orchestrator', 'budget-record.ts'),
    'utf8',
  );
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /\bDate\b/);
  assert.doesNotMatch(code, /\bprocess\b/);
  assert.doesNotMatch(code, /\bglobalThis\b/);
  assert.doesNotMatch(code, /\bperformance\b/);
  assert.doesNotMatch(code, /\bfetch\b/);
  assert.doesNotMatch(code, /Math\.random/);
  assert.doesNotMatch(code, /\brequire\s*\(/);
  const specifiers = [...code.matchAll(/from '([^']+)'/g)].map((match) => match[1]);
  assert.deepEqual([...new Set(specifiers)].sort(), ['./budget-ledger.ts', './canonical-json.ts']);
  const bigintLiterals = new Set(code.match(/\b\d[\d_]*n\b/g) ?? []);
  assert.deepEqual([...bigintLiterals].sort(), ['0n', '9_223_372_036_854_775_807n']);
});

// --- Money codec -------------------------------------------------------------

test('MAX_MICRO_USD is 2^63 - 1', () => {
  assert.equal(MAX_MICRO_USD, 2n ** 63n - 1n);
  assert.equal(MAX_MICRO_USD.toString(), MAX_TEXT);
});

test('canonical micro-USD text decodes exactly, including zero and the maximum', () => {
  assert.equal(decodeMicroUsd('0'), 0n);
  assert.equal(decodeMicroUsd('1'), 1n);
  assert.equal(decodeMicroUsd('18000'), 18_000n);
  assert.equal(decodeMicroUsd(MAX_TEXT), MAX_MICRO_USD);
  assert.equal(decodeMicroUsd('9223372036854775806'), MAX_MICRO_USD - 1n);
  assert.equal(decodeMicroUsd('1000000000000000000'), 10n ** 18n);
});

test('non-canonical or out-of-range micro-USD text is rejected', () => {
  const rejected: unknown[] = [
    '',
    '00',
    '0123',
    '-0',
    '-1',
    '+1',
    '1.0',
    '1.',
    '.5',
    '1e6',
    '1E6',
    '0x10',
    ' 1',
    '1 ',
    '1\n',
    '1_000',
    '1,000',
    '１',
    'Infinity',
    'NaN',
    '9223372036854775808',
    '9999999999999999999',
    '10000000000000000000',
    '9'.repeat(10_000),
    18_000,
    18_000n,
    0,
    null,
    undefined,
    true,
    ['1'],
    { value: '1' },
  ];
  for (const value of rejected) {
    assert.equal(decodeMicroUsd(value), undefined, `accepted ${JSON.stringify(String(value))}`);
  }
});

test('encoding accepts exactly the decodable range and round-trips', () => {
  for (const value of [0n, 1n, 999_999n, 1_000_000n, 18_000n, MAX_MICRO_USD - 1n, MAX_MICRO_USD]) {
    const text = encodeMicroUsd(value);
    assert.equal(decodeMicroUsd(text), value);
    assert.equal(text, value.toString());
  }
  for (const value of [-1n, MAX_MICRO_USD + 1n, 2n ** 64n]) {
    assert.throws(() => encodeMicroUsd(value), TypeError);
  }
  for (const value of [1, '1', null, undefined]) {
    assert.throws(() => encodeMicroUsd(value as unknown as bigint), TypeError);
  }
});

// --- Wire format -------------------------------------------------------------

test('payload shapes are pinned for both providers', () => {
  const recomputedInputs = {
    model: MODEL,
    clock: CLOCK,
    price_taken_at: AT_LIMIT,
    rates: { input: '2000000', cached_input: '500000', output: '8000000' },
    bytes_per_token: 3,
    max_price_age_seconds: 86_400,
    input_bytes: 3000,
    max_input_bytes: 65_536,
    max_output_tokens: 2000,
    allowance_micro_usd: '20000',
  };
  assert.deepEqual(reserve('a-0001'), {
    type: 'budget_reserved',
    payload: {
      provider: 'openai',
      attempt_id: 'a-0001',
      call_type: 'plan',
      inputs: recomputedInputs,
      estimated_input_tokens: 1000,
      reserved_micro_usd: '18000',
    },
  });
  assert.deepEqual(settle('a-0001', 'reported', USAGE, REPORTED), {
    type: 'budget_settled',
    payload: {
      provider: 'openai',
      attempt_id: 'a-0001',
      usage_status: 'reported',
      reported_usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 1500 },
      committed_micro_usd: '13350',
      exceeded_estimate: false,
    },
  });
  assert.deepEqual(refuse('a-0002', 'balance', openAiInputs()), {
    type: 'budget_refused',
    payload: {
      provider: 'openai',
      attempt_id: 'a-0002',
      call_type: 'plan',
      reason: 'budget_insufficient',
      detail: 'balance',
      evidence: 'recomputed_from_inputs',
      inputs: recomputedInputs,
    },
  });
  assert.deepEqual(refuse('a-0003', 'model_unpriced').payload, {
    provider: 'openai',
    attempt_id: 'a-0003',
    call_type: 'plan',
    reason: 'cost_not_estimable',
    detail: 'model_unpriced',
    evidence: 'asserted',
    inputs: null,
  });
  assert.deepEqual(claudeReserve('c-0001'), {
    type: 'budget_reserved',
    payload: {
      provider: 'claude_code',
      invocation_id: 'c-0001',
      inputs: { cap_micro_usd: '1000000', allowance_micro_usd: '3000000' },
      reserved_micro_usd: '1000000',
    },
  });
  assert.deepEqual(claudeSettle('c-0001', 'reported', 1_250_000n, CAP, true).payload, {
    provider: 'claude_code',
    invocation_id: 'c-0001',
    reported_status: 'reported',
    reported_cost_micro_usd: '1250000',
    debited_micro_usd: '1000000',
    reported_exceeds_cap: true,
  });
  assert.deepEqual(claudeSettle('c-0002', 'missing', null).payload, {
    provider: 'claude_code',
    invocation_id: 'c-0002',
    reported_status: 'missing',
    reported_cost_micro_usd: null,
    debited_micro_usd: '1000000',
    reported_exceeds_cap: false,
  });
  assert.deepEqual(claudeRefuse('c-0003', 'balance', claudeInputs()).payload, {
    provider: 'claude_code',
    invocation_id: 'c-0003',
    reason: 'budget_insufficient',
    detail: 'balance',
    evidence: 'recomputed_from_inputs',
    inputs: { cap_micro_usd: '1000000', allowance_micro_usd: '3000000' },
  });
});

test('encoded events are deeply frozen, canonicalizable and decode to the same record', () => {
  const records: BudgetRecord[] = [
    {
      type: 'budget_reserved',
      provider: 'openai',
      attemptId: 'a-0001',
      callType: 'review',
      inputs: openAiInputs(),
      estimatedInputTokens: 1000,
      reserved: FULL,
    },
    {
      type: 'budget_settled',
      provider: 'openai',
      attemptId: 'a-0001',
      usageStatus: 'malformed',
      reportedUsage: null,
      committed: FULL,
      exceededEstimate: false,
    },
    {
      type: 'budget_refused',
      provider: 'openai',
      attemptId: 'a-0002',
      callType: 'plan',
      reason: 'cost_not_estimable',
      detail: 'ledger_blocked_usage_malformed',
      evidence: 'recomputed_from_ledger',
      inputs: null,
    },
    {
      type: 'budget_reserved',
      provider: 'claude_code',
      invocationId: 'c-0001',
      inputs: claudeInputs({ cap: MAX_MICRO_USD, allowance: 0n }),
      reserved: MAX_MICRO_USD,
    },
    {
      type: 'budget_settled',
      provider: 'claude_code',
      invocationId: 'c-0001',
      reportedStatus: 'reported',
      reportedCost: 0n,
      debited: CAP,
      reportedExceedsCap: false,
    },
    {
      type: 'budget_refused',
      provider: 'claude_code',
      invocationId: 'c-0002',
      reason: 'budget_insufficient',
      detail: 'claude_cap_invalid',
      evidence: 'asserted',
      inputs: null,
    },
  ];
  for (const record of records) {
    const encoded = encodeBudgetEvent(record);
    assertDeepFrozen(encoded);
    assert.equal(canonicalize(encoded.payload).ok, true);
    const decoded = decodeBudgetEvent(encoded.type, encoded.payload);
    assert.deepEqual(decoded, record);
    assertDeepFrozen(decoded);
  }
});

test('the encoder rejects every value outside the decoder bounds', () => {
  const base: BudgetRecord = {
    type: 'budget_reserved',
    provider: 'openai',
    attemptId: 'a-0001',
    callType: 'plan',
    inputs: openAiInputs(),
    estimatedInputTokens: 1000,
    reserved: FULL,
  };
  const bad: unknown[] = [
    { ...base, reserved: MAX_MICRO_USD + 1n },
    { ...base, reserved: -1n },
    { ...base, inputs: openAiInputs({ allowance: MAX_MICRO_USD + 1n }) },
    { ...base, inputs: openAiInputs({ rates: { ...RATES, output: -1n } }) },
    { ...base, inputs: openAiInputs({ bytesPerToken: 0 }) },
    { ...base, inputs: openAiInputs({ bytesPerToken: 1.5 }) },
    { ...base, inputs: openAiInputs({ maxOutputTokens: 0 }) },
    { ...base, inputs: openAiInputs({ inputBytes: -1 }) },
    { ...base, inputs: openAiInputs({ inputBytes: Number.MAX_SAFE_INTEGER + 1 }) },
    { ...base, inputs: openAiInputs({ clock: '2026-02-30T00:00:00Z' }) },
    { ...base, inputs: openAiInputs({ priceTakenAt: '2026-01-09 00:00:00Z' }) },
    { ...base, inputs: openAiInputs({ model: 'model with spaces' }) },
    { ...base, inputs: openAiInputs({ model: '' }) },
    { ...base, attemptId: '' },
    { ...base, attemptId: 'a'.repeat(65) },
    { ...base, attemptId: '-leading-dash' },
    { ...base, callType: 'summary' },
    { ...base, estimatedInputTokens: -1 },
    { ...base, provider: 'anthropic' },
    { ...base, type: 'budget_paused' },
    {
      type: 'budget_settled',
      provider: 'openai',
      attemptId: 'a-0001',
      usageStatus: 'reported',
      reportedUsage: null,
      committed: REPORTED,
      exceededEstimate: false,
    },
    {
      type: 'budget_settled',
      provider: 'openai',
      attemptId: 'a-0001',
      usageStatus: 'missing',
      reportedUsage: USAGE,
      committed: FULL,
      exceededEstimate: false,
    },
    {
      type: 'budget_settled',
      provider: 'claude_code',
      invocationId: 'c-0001',
      reportedStatus: 'reported',
      reportedCost: -1n,
      debited: CAP,
      reportedExceedsCap: false,
    },
    {
      type: 'budget_settled',
      provider: 'claude_code',
      invocationId: 'c-0001',
      reportedStatus: 'malformed',
      reportedCost: 5n,
      debited: CAP,
      reportedExceedsCap: false,
    },
    {
      type: 'budget_refused',
      provider: 'openai',
      attemptId: 'a-0001',
      callType: 'plan',
      reason: 'budget_insufficient',
      detail: 'balance',
      evidence: 'asserted',
      inputs: null,
    },
    {
      type: 'budget_refused',
      provider: 'claude_code',
      invocationId: 'c-0001',
      reason: 'budget_insufficient',
      detail: 'claude_cap_invalid',
      evidence: 'asserted',
      inputs: claudeInputs(),
    },
    null,
    'budget_reserved',
  ];
  for (const record of bad) {
    assert.throws(() => encodeBudgetEvent(record as BudgetRecord), TypeError);
  }
});

test('the decoder rejects any payload outside its exact grammar', () => {
  const reservation = reserve('a-0001');
  const settlement = settle('a-0001', 'reported', USAGE, REPORTED);
  const claudeSettlement = claudeSettle('c-0001', 'reported', 1_250_000n, CAP, true);
  const refusal = refuse('a-0002', 'balance', openAiInputs());
  const unpriced = refuse('a-0003', 'model_unpriced');
  const claudeBalance = claudeRefuse('c-0002', 'balance', claudeInputs());
  const claudeCap = claudeRefuse('c-0002', 'claude_cap_invalid');
  const rejected: BudgetEventInput[] = [
    mutate(reservation, (p) => (p.raw_usage = {})),
    mutate(reservation, (p) => delete p.estimated_input_tokens),
    mutate(reservation, (p) => (p.attempt_id = null)),
    mutate(reservation, (p) => (p.provider = 'anthropic')),
    mutate(reservation, (p) => (p.provider = 'claude_code')),
    mutate(reservation, (p) => (p.reserved_micro_usd = 18_000)),
    mutate(reservation, (p) => (p.reserved_micro_usd = '018000')),
    mutate(reservation, (p) => (p.reserved_micro_usd = '18000.0')),
    mutate(reservation, (p) => (p.reserved_micro_usd = '1.8e4')),
    mutate(reservation, (p) => (p.reserved_micro_usd = '9223372036854775808')),
    mutate(reservation, (p) => (child(child(p.inputs).rates).input = '02000000')),
    mutate(reservation, (p) => (child(child(p.inputs).rates).batch = '1')),
    mutate(reservation, (p) => (child(p.inputs).features = [])),
    mutate(reservation, (p) => (child(p.inputs).max_output_tokens = 2000.5)),
    mutate(reservation, (p) => (child(p.inputs).clock = '2026-01-10T00:00:00.000Z')),
    mutate(reservation, (p) => (p.inputs = null)),
    mutate(reservation, () => undefined, 'budget_settled'),
    mutate(reservation, () => undefined, 'budget_paused'),
    mutate(settlement, (p) => (p.reported_usage = null)),
    mutate(settlement, (p) => (child(p.reported_usage).reasoning_tokens = 1)),
    mutate(settlement, (p) => (child(p.reported_usage).output_tokens = -1)),
    mutate(settlement, (p) => (p.usage_status = 'partial')),
    mutate(settlement, (p) => (p.exceeded_estimate = 'false')),
    mutate(claudeSettlement, (p) => (p.reported_status = 'missing')),
    mutate(claudeSettlement, (p) => (p.reported_cost_micro_usd = null)),
    mutate(claudeSettlement, (p) => (p.reported_cost_micro_usd = '1.25')),
    mutate(refusal, (p) => (p.reason = 'cost_not_estimable')),
    mutate(refusal, (p) => (p.evidence = 'asserted')),
    mutate(refusal, (p) => (p.inputs = null)),
    mutate(refusal, (p) => (p.detail = 'claude_cap_invalid')),
    mutate(refusal, (p) => (p.detail = 'unknown_detail')),
    mutate(unpriced, (p) => (p.inputs = child(refusal.payload).inputs)),
    mutate(unpriced, (p) => (p.evidence = 'recomputed_from_inputs')),
    mutate(claudeBalance, (p) => (p.reason = 'cost_not_estimable')),
    mutate(claudeBalance, (p) => (p.evidence = 'asserted')),
    mutate(claudeCap, (p) => (p.evidence = 'recomputed_from_ledger')),
    mutate(claudeCap, (p) => (p.detail = 'price_stale')),
    { type: 'budget_reserved', payload: null },
    { type: 'budget_reserved', payload: [] },
    { type: 'budget_reserved', payload: 'openai' },
  ];
  for (const [index, event] of rejected.entries()) {
    assert.equal(decodeBudgetEvent(event.type, event.payload), undefined, `case ${String(index)}`);
    assertRejected([event], 0, 'malformed_event');
  }
});

// --- Replay: OpenAI ----------------------------------------------------------

test('a reservation and reported settlement replay to the ledger the ledger itself builds', () => {
  const result = replayed([
    reserve('a-0001'),
    settle('a-0001', 'reported', USAGE, REPORTED),
    claudeReserve('c-0001'),
    claudeSettle('c-0001', 'reported', 1_250_000n, CAP, true),
  ]);

  let ledger: BudgetLedger = createBudgetLedger();
  const context = {
    now: CLOCK,
    config: {
      allowance: 20_000n,
      bytesPerToken: 3,
      maxPriceAgeSeconds: DAY,
      limits: { plan: { maxInputBytes: 65_536, maxOutputTokens: 2000 } },
    },
    prices: new Map([[MODEL, { takenAt: AT_LIMIT, ...RATES }]]),
  };
  const request = {
    attemptId: 'a-0001',
    callType: 'plan',
    model: MODEL,
    inputBytes: 3000,
  } as const;
  const reservedStep = reserveOpenAi(ledger, { ...request, features: [] }, context);
  if (!reservedStep.ok) throw new Error('direct reservation failed');
  const settledStep = settleOpenAi(reservedStep.ledger, 'a-0001', { ...USAGE });
  if (!settledStep.ok) throw new Error('direct settlement failed');
  const claudeStep = reserveClaude(settledStep.ledger, 'c-0001', {
    allowance: CLAUDE_ALLOWANCE,
    maxBudgetPerInvocation: CAP,
  });
  if (!claudeStep.ok) throw new Error('direct Claude reservation failed');
  const claudeSettled = settleClaude(claudeStep.ledger, 'c-0001', 1_250_000n);
  if (!claudeSettled.ok) throw new Error('direct Claude settlement failed');
  ledger = claudeSettled.ledger;

  assert.deepEqual(result.ledger, ledger);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: REPORTED });
  assert.equal(result.summary.openAiBlock, null);
  assert.deepEqual(result.summary.outstandingOpenAi, []);
  assert.deepEqual(result.summary.refusals, { openAi: 0, claude: 0 });
  assert.equal(result.records.length, 4);
  assertDeepFrozen(result);
});

test('aggregate cost is rounded up once per attempt', () => {
  const rates = Object.freeze({ input: 400_000n, cachedInput: 400_000n, output: 400_000n });
  const inputs = openAiInputs({ rates, inputBytes: 3, maxOutputTokens: 1 });
  const usage = Object.freeze({ inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 });
  const result = replayed([
    reserve('a-0001', { inputs, estimated: 1, reserved: 1n }),
    settle('a-0001', 'reported', usage, 1n),
  ]);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: 1n });
});

test('the call type selects its own captured caps', () => {
  const inputs = openAiInputs({ maxOutputTokens: 4000, allowance: 40_000n });
  const result = replayed([reserve('a-0001', { inputs, callType: 'review', reserved: 34_000n })]);
  assert.equal(result.ledger.openAiAttempts[0]?.callType, 'review');
  assert.deepEqual(result.summary.openAi, { outstanding: 34_000n, committed: 0n });
});

test('each retry is reserved and settled separately; missing usage keeps the reservation', () => {
  const inputs = openAiInputs({ allowance: 40_000n });
  const result = replayed([
    reserve('a-0001', { inputs }),
    settle('a-0001', 'missing', null, FULL),
    reserve('a-0002', { inputs }),
    settle('a-0002', 'reported', USAGE, REPORTED),
    refuse('a-0003', 'balance', inputs),
  ]);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: FULL + REPORTED });
  assert.deepEqual(result.summary.refusals, { openAi: 1, claude: 0 });
  assert.equal(result.ledger.openAiAttempts.length, 2);
});

test('a retry that no longer fits after earlier attempts is not a valid reservation', () => {
  assertRejected(
    [reserve('a-0001'), settle('a-0001', 'missing', null, FULL), reserve('a-0002')],
    2,
    'reservation_not_granted',
  );
});

test('several outstanding attempts each count; a verified prefix may end outstanding', () => {
  const inputs = openAiInputs({ allowance: 40_000n });
  const log = [
    reserve('a-0001', { inputs }),
    reserve('a-0002', { inputs }),
    refuse('a-0003', 'balance', inputs),
    settle('a-0002', 'reported', USAGE, REPORTED),
    settle('a-0001', 'missing', null, FULL),
  ];
  for (let length = 0; length <= log.length; length += 1) {
    assert.equal(replayBudgetEvents(log.slice(0, length)).ok, true, `prefix ${String(length)}`);
  }
  const prefix = replayed(log.slice(0, 2));
  assert.deepEqual(prefix.summary.openAi, { outstanding: 2n * FULL, committed: 0n });
  assert.deepEqual(prefix.summary.outstandingOpenAi, ['a-0001', 'a-0002']);
  const afterOne = replayed(log.slice(0, 4));
  assert.deepEqual(afterOne.summary.openAi, { outstanding: FULL, committed: REPORTED });
  assert.deepEqual(afterOne.summary.outstandingOpenAi, ['a-0001']);
  const full = replayed(log);
  assert.deepEqual(full.summary.openAi, { outstanding: 0n, committed: FULL + REPORTED });
  assert.deepEqual(full.summary.outstandingOpenAi, []);

  assertRejected(
    [reserve('a-0001', { inputs }), reserve('a-0002', { inputs }), reserve('a-0003', { inputs })],
    2,
    'reservation_not_granted',
  );
});

test('each event is checked against its own allowance snapshot', () => {
  const log = [reserve('a-0001'), settle('a-0001', 'reported', USAGE, REPORTED)];
  replayed([...log, reserve('a-0002', { inputs: openAiInputs({ allowance: 40_000n }) })]);
  assertRejected([...log, reserve('a-0002')], 2, 'reservation_not_granted');
  replayed([...log, refuse('a-0002', 'balance', openAiInputs())]);
  assertRejected(
    [...log, refuse('a-0002', 'balance', openAiInputs({ allowance: 40_000n }))],
    2,
    'refusal_mismatch',
  );
});

test('a reservation equal to the remaining allowance is granted; one micro-USD less is refused', () => {
  replayed([reserve('a-0001', { inputs: openAiInputs({ allowance: FULL }) })]);
  const short = openAiInputs({ allowance: FULL - 1n });
  assertRejected([reserve('a-0001', { inputs: short })], 0, 'reservation_not_granted');
  replayed([refuse('a-0001', 'balance', short)]);
});

test('price age is recomputed: the exact limit is fresh, one second more is stale', () => {
  replayed([reserve('a-0001')]);
  const stale = openAiInputs({ priceTakenAt: ONE_SECOND_TOO_OLD });
  assertRejected([reserve('a-0001', { inputs: stale })], 0, 'reservation_not_granted');
  replayed([refuse('a-0001', 'price_stale', stale)]);
  assertRejected([refuse('a-0001', 'price_from_future', stale)], 0, 'refusal_mismatch');
  assertRejected([refuse('a-0001', 'price_stale', openAiInputs())], 0, 'refusal_mismatch');
});

test('a future price and an over-limit input are recomputed refusals', () => {
  const future = openAiInputs({ priceTakenAt: ONE_SECOND_AHEAD });
  assertRejected([reserve('a-0001', { inputs: future })], 0, 'reservation_not_granted');
  replayed([refuse('a-0001', 'price_from_future', future)]);

  const atLimit = openAiInputs({ inputBytes: 65_536, allowance: 400_000n });
  replayed([reserve('a-0001', { inputs: atLimit, estimated: 21_846, reserved: 59_692n })]);
  const over = openAiInputs({ inputBytes: 65_537 });
  assertRejected([reserve('a-0001', { inputs: over })], 0, 'reservation_not_granted');
  replayed([refuse('a-0001', 'input_over_limit', over)]);
  assertRejected([refuse('a-0001', 'input_over_limit', openAiInputs())], 0, 'refusal_mismatch');
});

test('malformed usage keeps the reservation and blocks later OpenAI reservations', () => {
  const log = [reserve('a-0001'), settle('a-0001', 'malformed', null, FULL)];
  const result = replayed([...log, refuse('a-0002', 'ledger_blocked_usage_malformed')]);
  assert.equal(result.summary.openAiBlock, 'usage_malformed');
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: FULL });

  const roomy = openAiInputs({ allowance: 100_000n });
  assertRejected([...log, reserve('a-0002', { inputs: roomy })], 2, 'reservation_not_granted');
  assertRejected([...log, refuse('a-0002', 'balance', roomy)], 2, 'refusal_mismatch');
  assertRejected([...log, refuse('a-0002', 'model_unpriced')], 2, 'refusal_mismatch');
  assertRejected(
    [...log, refuse('a-0002', 'ledger_blocked_usage_exceeded')],
    2,
    'refusal_mismatch',
  );
  assertRejected([refuse('a-0001', 'ledger_blocked_usage_malformed')], 0, 'refusal_mismatch');
});

test('usage above the estimate commits the actual figure and keeps the first block', () => {
  const over = Object.freeze({ inputTokens: 1000, cachedInputTokens: 0, outputTokens: 2001 });
  const single = replayed([
    reserve('a-0001'),
    settle('a-0001', 'reported', over, 18_008n, true),
    refuse('a-0002', 'ledger_blocked_usage_exceeded'),
  ]);
  assert.deepEqual(single.summary.openAi, { outstanding: 0n, committed: 18_008n });
  assert.equal(single.summary.openAiBlock, 'usage_exceeded');

  const inputs = openAiInputs({ allowance: 40_000n });
  const log = [
    reserve('a-0001', { inputs }),
    reserve('a-0002', { inputs }),
    settle('a-0001', 'reported', over, 18_008n, true),
    settle('a-0002', 'malformed', null, FULL),
  ];
  assert.equal(replayed(log).summary.openAiBlock, 'usage_exceeded');
  replayed([...log, refuse('a-0003', 'ledger_blocked_usage_exceeded')]);
  assertRejected(
    [...log, refuse('a-0003', 'ledger_blocked_usage_malformed')],
    4,
    'refusal_mismatch',
  );
});

test('asserted refusals check only that the id is unused and no block is active', () => {
  for (const detail of ['model_unpriced', 'clock_invalid', 'allowance_invalid'] as const) {
    const result = replayed([refuse('a-0001', detail)]);
    assert.deepEqual(result.summary.refusals, { openAi: 1, claude: 0 });
    assert.deepEqual(result.ledger, createBudgetLedger());
  }
  assertRejected(
    [reserve('a-0001'), refuse('a-0001', 'model_unpriced')],
    1,
    'reservation_id_reused',
  );
});

test('a refused id is not consumed and may be granted later', () => {
  const result = replayed([
    refuse('a-0001', 'model_unpriced'),
    refuse('a-0001', 'balance', openAiInputs({ allowance: 0n })),
    reserve('a-0001'),
    settle('a-0001', 'reported', USAGE, REPORTED),
  ]);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: REPORTED });
  assert.deepEqual(result.summary.refusals, { openAi: 2, claude: 0 });
});

// --- Replay: Claude Code -----------------------------------------------------

test('Claude reported cost stays separate from the allowance debit', () => {
  const result = replayed([
    claudeReserve('c-0001'),
    claudeSettle('c-0001', 'reported', 1_250_000n, CAP, true),
    claudeReserve('c-0002'),
    claudeSettle('c-0002', 'missing', null),
    claudeReserve('c-0003'),
    claudeSettle('c-0003', 'malformed', null),
    claudeRefuse('c-0004', 'balance', claudeInputs()),
  ]);
  assert.deepEqual(result.summary.claude, {
    outstanding: 0n,
    debited: CLAUDE_ALLOWANCE,
    reported: 1_250_000n,
  });
  assert.deepEqual(result.summary.refusals, { openAi: 0, claude: 1 });
  const settlements = result.ledger.claudeInvocations.map((call) => call.settlement);
  assert.deepEqual(
    settlements.map((s) => s?.reportedStatus),
    ['reported', 'missing', 'malformed'],
  );
  assert.deepEqual(
    settlements.map((s) => s?.debited),
    [CAP, CAP, CAP],
  );
});

test('a Claude reported cost below the cap still debits the full cap', () => {
  const result = replayed([claudeReserve('c-0001'), claudeSettle('c-0001', 'reported', 0n)]);
  assert.deepEqual(result.summary.claude, { outstanding: 0n, debited: CAP, reported: 0n });
});

test('Claude refusals: balance is recomputed, cap and allowance faults are asserted', () => {
  const log = [claudeReserve('c-0001'), claudeReserve('c-0002'), claudeReserve('c-0003')];
  replayed([...log, claudeRefuse('c-0004', 'balance', claudeInputs())]);
  assertRejected(
    [...log, claudeRefuse('c-0004', 'balance', claudeInputs({ allowance: 4_000_000n }))],
    3,
    'refusal_mismatch',
  );
  assertRejected([...log, claudeReserve('c-0004')], 3, 'reservation_not_granted');
  replayed([
    claudeRefuse('c-0001', 'claude_cap_invalid'),
    claudeRefuse('c-0001', 'allowance_invalid'),
  ]);
  assertRejected(
    [claudeReserve('c-0001'), claudeRefuse('c-0001', 'claude_cap_invalid')],
    1,
    'reservation_id_reused',
  );
});

test('outstanding Claude invocations count in full and may end a verified prefix', () => {
  const result = replayed([claudeReserve('c-0001'), claudeReserve('c-0002')]);
  assert.deepEqual(result.summary.claude, { outstanding: 2n * CAP, debited: 0n, reported: 0n });
  assert.deepEqual(result.summary.outstandingClaude, ['c-0001', 'c-0002']);
});

// --- Zero and maximum money --------------------------------------------------

test('zero money values replay exactly', () => {
  const free = openAiInputs({
    rates: Object.freeze({ input: 0n, cachedInput: 0n, output: 0n }),
    allowance: 0n,
  });
  const result = replayed([
    reserve('a-0001', { inputs: free, reserved: 0n }),
    settle('a-0001', 'reported', USAGE, 0n),
    claudeRefuse('c-0001', 'balance', claudeInputs({ allowance: 0n })),
    claudeRefuse('c-0002', 'claude_cap_invalid'),
  ]);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: 0n });
  assert.deepEqual(result.summary.claude, { outstanding: 0n, debited: 0n, reported: 0n });

  const zeroCap = claudeInputs({ cap: 0n });
  assertRejected([claudeReserve('c-0001', zeroCap)], 0, 'reservation_not_granted');
  assertRejected([claudeRefuse('c-0001', 'balance', zeroCap)], 0, 'refusal_mismatch');
});

test('maximum money values replay exactly', () => {
  const max = claudeInputs({ cap: MAX_MICRO_USD, allowance: MAX_MICRO_USD });
  const claude = replayed([
    claudeReserve('c-0001', max),
    claudeSettle('c-0001', 'reported', MAX_MICRO_USD, MAX_MICRO_USD),
    claudeRefuse('c-0002', 'balance', claudeInputs({ cap: 1n, allowance: MAX_MICRO_USD })),
  ]);
  assert.deepEqual(claude.summary.claude, {
    outstanding: 0n,
    debited: MAX_MICRO_USD,
    reported: MAX_MICRO_USD,
  });

  const maxRates = Object.freeze({
    input: MAX_MICRO_USD,
    cachedInput: MAX_MICRO_USD,
    output: MAX_MICRO_USD,
  });
  // ceil(3000 * (2^63 - 1) / 1_000_000)
  const reserved = 27_670_116_110_564_328n;
  const inputs = openAiInputs({ rates: maxRates, allowance: MAX_MICRO_USD });
  const usage = Object.freeze({ inputTokens: 1000, cachedInputTokens: 1000, outputTokens: 2000 });
  const openAi = replayed([
    reserve('a-0001', { inputs, reserved }),
    settle('a-0001', 'reported', usage, reserved),
  ]);
  assert.deepEqual(openAi.summary.openAi, { outstanding: 0n, committed: reserved });

  const huge = openAiInputs({
    rates: maxRates,
    allowance: MAX_MICRO_USD,
    inputBytes: 3_000_003,
    maxInputBytes: 4_000_000,
  });
  replayed([refuse('a-0001', 'balance', huge)]);
});

// --- Tampering and integrity -------------------------------------------------

test('tampered derived fields are rejected at the tampered event', () => {
  const openAiLog = [reserve('a-0001'), settle('a-0001', 'reported', USAGE, REPORTED)];
  const claudeLog = [
    claudeReserve('c-0001'),
    claudeSettle('c-0001', 'reported', 1_250_000n, CAP, true),
  ];
  const cases: [BudgetEventInput[], number][] = [
    [[mutate(openAiLog[0]!, (p) => (p.reserved_micro_usd = '18001'))], 0],
    [[mutate(openAiLog[0]!, (p) => (p.reserved_micro_usd = '17999'))], 0],
    [[mutate(openAiLog[0]!, (p) => (p.estimated_input_tokens = 999))], 0],
    [[openAiLog[0]!, mutate(openAiLog[1]!, (p) => (p.committed_micro_usd = '13351'))], 1],
    [[openAiLog[0]!, mutate(openAiLog[1]!, (p) => (p.exceeded_estimate = true))], 1],
    [
      [
        openAiLog[0]!,
        mutate(openAiLog[1]!, (p) => {
          p.usage_status = 'missing';
          p.reported_usage = null;
        }),
      ],
      1,
    ],
    [
      [
        openAiLog[0]!,
        mutate(openAiLog[1]!, (p) => (child(p.reported_usage).cached_input_tokens = 901)),
      ],
      1,
    ],
    [[mutate(claudeLog[0]!, (p) => (p.reserved_micro_usd = '999999'))], 0],
    [[claudeLog[0]!, mutate(claudeLog[1]!, (p) => (p.debited_micro_usd = '1250000'))], 1],
    [[claudeLog[0]!, mutate(claudeLog[1]!, (p) => (p.reported_exceeds_cap = false))], 1],
    [[claudeLog[0]!, mutate(claudeLog[1]!, (p) => (p.reported_cost_micro_usd = '999999'))], 1],
  ];
  replayed(openAiLog);
  replayed(claudeLog);
  for (const [events, index] of cases) {
    assertRejected(events, index, 'derived_mismatch');
  }
});

test('reused, unknown, duplicate and out-of-order ids are rejected', () => {
  const r1 = reserve('a-0001');
  const s1 = settle('a-0001', 'reported', USAGE, REPORTED);
  const roomy = { inputs: openAiInputs({ allowance: 100_000n }) };
  assertRejected([r1, reserve('a-0001', roomy)], 1, 'reservation_id_reused');
  assertRejected([r1, s1, reserve('a-0001', roomy)], 2, 'reservation_id_reused');
  assertRejected([r1, s1, s1], 2, 'reservation_already_settled');
  assertRejected([r1, settle('a-0002', 'missing', null, FULL)], 1, 'reservation_unknown');
  assertRejected([s1, r1], 0, 'reservation_unknown');
  assertRejected([r1, refuse('a-0001', 'balance', openAiInputs())], 1, 'reservation_id_reused');
  assertRejected([r1, claudeSettle('a-0001', 'missing', null)], 1, 'reservation_unknown');
  assertRejected(
    [claudeReserve('c-0001'), settle('c-0001', 'missing', null, FULL)],
    1,
    'reservation_unknown',
  );
  assertRejected([claudeReserve('c-0001'), claudeReserve('c-0001')], 1, 'reservation_id_reused');
  const c1Settle = claudeSettle('c-0001', 'missing', null);
  assertRejected([claudeReserve('c-0001'), c1Settle, c1Settle], 2, 'reservation_already_settled');
});

test('the same id under each provider is two separate reservations', () => {
  const result = replayed([
    reserve('shared-1'),
    claudeReserve('shared-1'),
    settle('shared-1', 'reported', USAGE, REPORTED),
    claudeSettle('shared-1', 'missing', null),
  ]);
  assert.deepEqual(result.summary.openAi, { outstanding: 0n, committed: REPORTED });
  assert.deepEqual(result.summary.claude, { outstanding: 0n, debited: CAP, reported: 0n });
});

// --- Step API and result shape -----------------------------------------------

test('applyBudgetEvent folds one event at a time; a refusal leaves the ledger unchanged', () => {
  const start = createBudgetLedger();
  const step = applyBudgetEvent(start, 'budget_reserved', reserve('a-0001').payload);
  if (!step.ok) throw new Error('expected a reservation');
  assert.equal(step.record.type, 'budget_reserved');
  const refused = refuse('a-0002', 'balance', openAiInputs({ allowance: 18_001n }));
  const next = applyBudgetEvent(step.ledger, refused.type, refused.payload);
  if (!next.ok) throw new Error('expected a verified refusal');
  assert.equal(next.ledger, step.ledger);
  assert.deepEqual(applyBudgetEvent(start, 'budget_settled', {}), {
    ok: false,
    failure: 'malformed_event',
  });
});

test('a failure carries only its index and fixed code', () => {
  const result = replayBudgetEvents([reserve('a-0001'), reserve('a-0001')]);
  assert.deepEqual(Object.keys(result).sort(), ['failure', 'index', 'ok']);
  assert.ok(Object.isFrozen(result));
  assertRejected([reserve('a-0001'), null as unknown as BudgetEventInput], 1, 'malformed_event');
  assert.throws(() => replayBudgetEvents('events' as unknown as BudgetEventInput[]), TypeError);
});

test('replay never changes its input events', () => {
  const events = [reserve('a-0001'), settle('a-0001', 'reported', USAGE, REPORTED)];
  const before = JSON.stringify(events);
  replayed(events);
  replayed(events);
  assert.equal(JSON.stringify(events), before);
  assert.equal(Object.isFrozen(events), false);
  for (const event of events) assertDeepFrozen(event);
});
