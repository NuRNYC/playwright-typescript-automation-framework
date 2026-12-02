/**
 * Operator planning configuration (ADR-0014 sections 1 and 8, Phase 2).
 * Pure: it validates the optional `planning` section of the operator
 * configuration file that `loadOperatorConfig` has already read. Prices,
 * the model, the allowance and every limit come only from this section;
 * nothing here is hardcoded except the fixed bounds below.
 *
 * Shape (every key required except `endpoint`, no other key):
 *
 *   "planning": {
 *     "endpoint": "https://us.api.openai.com/v1/responses", // optional
 *     "model": "<model id>",                  // [A-Za-z0-9._:-], 1-128
 *     "timeoutMs": 60000,                     // per attempt, 1000-600000
 *     "maxAttempts": 1,                       // 1-3: one call plus at most two retries
 *     "maxInputBytes": 65536,                 // request body bytes, 1-262144
 *     "maxOutputTokens": 4096,                // `max_output_tokens`, 1-128000
 *     "bytesPerToken": 3,                     // positive safe integer
 *     "maxPriceAgeSeconds": 2592000,          // positive safe integer
 *     "allowanceMicroUsd": "500000",          // canonical decimal micro-USD
 *     "prices": {
 *       "<model id>": {
 *         "takenAt": "2026-12-01T00:00:00Z",
 *         "input": "1250000",                 // micro-USD per million tokens
 *         "cachedInput": "125000",
 *         "output": "10000000"
 *       }
 *     }
 *   }
 *
 * A price entry may omit any of its four keys: the budget ledger, not this
 * parser, refuses a missing category or timestamp, so that refusal is
 * recorded in the run (`cost_not_estimable`). A present value must have its
 * documented form. The first live probe uses `maxAttempts: 1`.
 *
 * `endpoint` selects the destination and must be exactly one of
 * `RESPONSES_ENDPOINTS` (openai-plan-adapter.ts); it defaults to the global
 * `https://api.openai.com/v1/responses`. Any other value makes the whole
 * section invalid, so `plan` refuses before the credential lookup or any
 * network I/O, and `plan-request` refuses before printing a request.
 */
import { decodeMicroUsd } from './budget-record.ts';
import type { MicroUsd, OpenAiBudgetConfig, PriceEntry, PriceTable } from './budget-ledger.ts';
import {
  isResponsesEndpoint,
  RESPONSES_URL,
  type ResponsesEndpoint,
} from './openai-plan-adapter.ts';

/** Fixed bounds on the operator's values. */
export const PLANNING_BOUNDS = Object.freeze({
  minTimeoutMs: 1_000,
  maxTimeoutMs: 600_000,
  maxAttempts: 3,
  maxInputBytes: 256 * 1024,
  maxOutputTokens: 128_000,
  maxPriceEntries: 32,
});

export interface PlanningConfig {
  /** The destination: one of `RESPONSES_ENDPOINTS`; the global host by default. */
  readonly endpoint: ResponsesEndpoint;
  readonly model: string;
  readonly timeoutMs: number;
  readonly maxAttempts: 1 | 2 | 3;
  readonly maxInputBytes: number;
  readonly maxOutputTokens: number;
  readonly bytesPerToken: number;
  readonly maxPriceAgeSeconds: number;
  readonly allowance: MicroUsd;
  readonly prices: PriceTable;
}

export const PLANNING_CONFIG_CODES = Object.freeze([
  'planning_config_missing',
  'planning_config_invalid',
] as const);
export type PlanningConfigCode = (typeof PLANNING_CONFIG_CODES)[number];

export type PlanningConfigResult =
  | { readonly ok: true; readonly value: PlanningConfig }
  | { readonly ok: false; readonly code: PlanningConfigCode };

const KEYS = [
  'allowanceMicroUsd',
  'bytesPerToken',
  'maxAttempts',
  'maxInputBytes',
  'maxOutputTokens',
  'maxPriceAgeSeconds',
  'model',
  'prices',
  'timeoutMs',
];
const OPTIONAL_KEYS = ['endpoint'];
const PRICE_KEYS = ['cachedInput', 'input', 'output', 'takenAt'];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

/** Validates the raw `planning` section (`undefined` when absent). */
export function parsePlanningConfig(raw: unknown): PlanningConfigResult {
  if (raw === undefined) {
    return { ok: false, code: 'planning_config_missing' };
  }
  const invalid: PlanningConfigResult = { ok: false, code: 'planning_config_invalid' };
  const fields = plainFields(raw);
  if (fields === undefined || !sameKeys(fields, KEYS, OPTIONAL_KEYS)) {
    return invalid;
  }
  const endpoint = fields.has('endpoint') ? fields.get('endpoint') : RESPONSES_URL;
  if (!isResponsesEndpoint(endpoint)) {
    return invalid;
  }
  const model = fields.get('model');
  const timeoutMs = fields.get('timeoutMs');
  const maxAttempts = fields.get('maxAttempts');
  const maxInputBytes = fields.get('maxInputBytes');
  const maxOutputTokens = fields.get('maxOutputTokens');
  const bytesPerToken = fields.get('bytesPerToken');
  const maxPriceAgeSeconds = fields.get('maxPriceAgeSeconds');
  const allowance = decodeMicroUsd(fields.get('allowanceMicroUsd'));
  const prices = readPrices(fields.get('prices'));
  if (
    typeof model !== 'string' ||
    !MODEL.test(model) ||
    !inRange(timeoutMs, PLANNING_BOUNDS.minTimeoutMs, PLANNING_BOUNDS.maxTimeoutMs) ||
    !(maxAttempts === 1 || maxAttempts === 2 || maxAttempts === 3) ||
    !inRange(maxInputBytes, 1, PLANNING_BOUNDS.maxInputBytes) ||
    !inRange(maxOutputTokens, 1, PLANNING_BOUNDS.maxOutputTokens) ||
    !inRange(bytesPerToken, 1, Number.MAX_SAFE_INTEGER) ||
    !inRange(maxPriceAgeSeconds, 1, Number.MAX_SAFE_INTEGER) ||
    allowance === undefined ||
    prices === undefined
  ) {
    return invalid;
  }
  return {
    ok: true,
    value: Object.freeze({
      endpoint,
      model,
      timeoutMs: timeoutMs as number,
      maxAttempts,
      maxInputBytes: maxInputBytes as number,
      maxOutputTokens: maxOutputTokens as number,
      bytesPerToken: bytesPerToken as number,
      maxPriceAgeSeconds: maxPriceAgeSeconds as number,
      allowance,
      prices,
    }),
  };
}

/** The budget ledger configuration for the plan call type. */
export function openAiBudgetConfigFor(config: PlanningConfig): OpenAiBudgetConfig {
  return Object.freeze({
    allowance: config.allowance,
    bytesPerToken: config.bytesPerToken,
    maxPriceAgeSeconds: config.maxPriceAgeSeconds,
    limits: Object.freeze({
      plan: Object.freeze({
        maxInputBytes: config.maxInputBytes,
        maxOutputTokens: config.maxOutputTokens,
      }),
    }),
  });
}

function readPrices(raw: unknown): PriceTable | undefined {
  const entries = plainFields(raw);
  if (entries === undefined || entries.size > PLANNING_BOUNDS.maxPriceEntries) {
    return undefined;
  }
  const table = new Map<string, PriceEntry>();
  for (const [model, value] of entries) {
    const fields = plainFields(value);
    if (!MODEL.test(model) || fields === undefined) {
      return undefined;
    }
    if ([...fields.keys()].some((key) => !PRICE_KEYS.includes(key))) {
      return undefined;
    }
    const entry: { -readonly [K in keyof PriceEntry]: PriceEntry[K] } = {};
    for (const category of ['input', 'cachedInput', 'output'] as const) {
      if (fields.has(category)) {
        const price = decodeMicroUsd(fields.get(category));
        if (price === undefined) {
          return undefined;
        }
        entry[category] = price;
      }
    }
    if (fields.has('takenAt')) {
      const takenAt = fields.get('takenAt');
      if (typeof takenAt !== 'string' || !TIMESTAMP.test(takenAt)) {
        return undefined;
      }
      entry.takenAt = takenAt;
    }
    table.set(model, Object.freeze(entry));
  }
  return table;
}

/** Own enumerable data properties of a plain object, read once. */
function plainFields(value: unknown): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return undefined;
  }
  const fields = new Map<string, unknown>();
  for (const name of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (
      typeof name !== 'string' ||
      descriptor === undefined ||
      !('value' in descriptor) ||
      descriptor.enumerable !== true
    ) {
      return undefined;
    }
    fields.set(name, descriptor.value as unknown);
  }
  return fields;
}

/** Every required key present, and nothing but required or optional keys. */
function sameKeys(
  fields: Map<string, unknown>,
  keys: readonly string[],
  optional: readonly string[],
): boolean {
  const own = [...fields.keys()];
  return (
    keys.every((key) => fields.has(key)) &&
    own.every((key) => keys.includes(key) || optional.includes(key))
  );
}

function inRange(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
