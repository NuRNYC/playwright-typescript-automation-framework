/**
 * Unit tests for the Phase 2 planning building blocks: the planning
 * configuration, the credential boundary and the Responses API adapter.
 * Every credential here is synthetic and built at run time; nothing reads a
 * Keychain, an environment variable or the network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

import {
  interpretKeychainResult,
  KEYCHAIN_COMMAND,
  KEYCHAIN_ITEM,
  OpenAiKey,
} from './openai-credential.ts';
import {
  buildPlanRequest,
  interpretPlanResponse,
  isResponsesEndpoint,
  MAX_RESPONSE_BYTES,
  PLAN_OUTPUT_SCHEMA,
  RESPONSES_ENDPOINTS,
  RESPONSES_URL,
  RETRYABLE_STATUSES,
} from './openai-plan-adapter.ts';
import { openAiBudgetConfigFor, parsePlanningConfig } from './planning-config.ts';

/** A synthetic key, built so no key-shaped literal sits in the source. */
const FAKE_KEY = ['s', 'k-', 'test', 'Z'.repeat(40)].join('');
const KEY_BYTES = new TextEncoder().encode(FAKE_KEY);

const PLANNING = Object.freeze({
  model: 'gpt-test-planner',
  timeoutMs: 30_000,
  maxAttempts: 1,
  maxInputBytes: 16_384,
  maxOutputTokens: 2_000,
  bytesPerToken: 3,
  maxPriceAgeSeconds: 2_592_000,
  allowanceMicroUsd: '500000',
  prices: {
    'gpt-test-planner': {
      takenAt: '2026-12-01T00:00:00Z',
      input: '1250000',
      cachedInput: '125000',
      output: '10000000',
    },
  },
});

// ---------------------------------------------------------------------------
// Planning configuration
// ---------------------------------------------------------------------------

test('a complete planning section parses into frozen values and ledger configuration', () => {
  const parsed = parsePlanningConfig(PLANNING);
  assert.ok(parsed.ok);
  const config = parsed.value;
  assert.equal(config.model, 'gpt-test-planner');
  assert.equal(config.allowance, 500_000n);
  assert.deepEqual(config.prices.get('gpt-test-planner'), {
    takenAt: '2026-12-01T00:00:00Z',
    input: 1_250_000n,
    cachedInput: 125_000n,
    output: 10_000_000n,
  });
  assert.ok(Object.isFrozen(config));
  assert.deepEqual(openAiBudgetConfigFor(config), {
    allowance: 500_000n,
    bytesPerToken: 3,
    maxPriceAgeSeconds: 2_592_000,
    limits: { plan: { maxInputBytes: 16_384, maxOutputTokens: 2_000 } },
  });
});

test('a missing section, a wrong value or an extra key is refused with a fixed code', () => {
  assert.deepEqual(parsePlanningConfig(undefined), {
    ok: false,
    code: 'planning_config_missing',
  });
  const bad: Record<string, unknown>[] = [
    { model: '' },
    { model: 'bad model' },
    { timeoutMs: 999 },
    { timeoutMs: 600_001 },
    { maxAttempts: 0 },
    { maxAttempts: 4 },
    { maxInputBytes: 0 },
    { maxOutputTokens: 1.5 },
    { bytesPerToken: 0 },
    { maxPriceAgeSeconds: -1 },
    { allowanceMicroUsd: 500000 },
    { allowanceMicroUsd: '-1' },
    { prices: [] },
    { prices: { 'gpt-test-planner': { input: 1 } } },
    { prices: { 'gpt-test-planner': { takenAt: 'yesterday' } } },
    { prices: { 'gpt-test-planner': { extra: '1' } } },
    { extra: true },
  ];
  for (const change of bad) {
    assert.deepEqual(
      parsePlanningConfig({ ...PLANNING, ...change }),
      { ok: false, code: 'planning_config_invalid' },
      JSON.stringify(change),
    );
  }
  // A partial price entry parses: the ledger, not the parser, refuses it.
  const partial = parsePlanningConfig({ ...PLANNING, prices: { 'gpt-test-planner': {} } });
  assert.ok(partial.ok);
  // An accessor is never invoked.
  const trap = Object.defineProperty({ ...PLANNING }, 'model', {
    get: () => {
      throw new Error('read');
    },
    enumerable: true,
  });
  assert.equal(parsePlanningConfig(trap).ok, false);
});

// ---------------------------------------------------------------------------
// Credential boundary
// ---------------------------------------------------------------------------

test('planning.endpoint: the global default, the US host, and nothing else', () => {
  assert.deepEqual(
    [...RESPONSES_ENDPOINTS],
    ['https://api.openai.com/v1/responses', 'https://us.api.openai.com/v1/responses'],
  );
  assert.equal(RESPONSES_URL, RESPONSES_ENDPOINTS[0]);
  const omitted = parsePlanningConfig(PLANNING);
  assert.ok(omitted.ok);
  assert.equal(omitted.value.endpoint, 'https://api.openai.com/v1/responses');
  for (const endpoint of RESPONSES_ENDPOINTS) {
    const parsed = parsePlanningConfig({ ...PLANNING, endpoint });
    assert.ok(parsed.ok, endpoint);
    assert.equal(parsed.value.endpoint, endpoint);
    assert.ok(Object.isFrozen(parsed.value));
  }
  for (const endpoint of [
    '',
    'http://api.openai.com/v1/responses',
    'http://us.api.openai.com/v1/responses',
    'https://api.openai.com/v1/responses/',
    'https://API.openai.com/v1/responses',
    'https://eu.api.openai.com/v1/responses',
    'https://us.api.openai.com/v1/chat/completions',
    'https://us.api.openai.com/v1/Responses',
    'https://api.openai.com.example.net/v1/responses',
    'https://user@api.openai.com/v1/responses',
    'https://api.openai.com:443/v1/responses',
    'https://api.openai.com/v1/responses?x=1',
    'https://api.openai.com/v1/responses#x',
    ' https://api.openai.com/v1/responses',
    'https://us.api.openai.com/v1/responses\n',
    'https://us.api.openai.com/v1/../v1/responses',
    null,
    1,
    ['https://api.openai.com/v1/responses'],
    { url: 'https://api.openai.com/v1/responses' },
  ]) {
    assert.deepEqual(
      parsePlanningConfig({ ...PLANNING, endpoint }),
      { ok: false, code: 'planning_config_invalid' },
      JSON.stringify(endpoint),
    );
  }
  assert.equal(isResponsesEndpoint('https://us.api.openai.com/v1/responses'), true);
  assert.equal(isResponsesEndpoint(new String('https://api.openai.com/v1/responses')), false);
  assert.equal(isResponsesEndpoint(undefined), false);
});

test('a key never prints: string, JSON, inspection and templates give a placeholder', () => {
  const key = OpenAiKey.from(KEY_BYTES);
  assert.ok(key !== undefined);
  for (const shown of [
    String(key),
    `${String(key)}`,
    JSON.stringify({ key }),
    inspect(key),
    inspect({ nested: { key } }, { depth: 5 }),
    Object.keys(key).join(','),
  ]) {
    assert.ok(!shown.includes(FAKE_KEY), shown);
    assert.ok(!shown.includes('Z'.repeat(20)), shown);
  }
  assert.equal(key.authorizationHeader(), `Bearer ${FAKE_KEY}`);
  assert.deepEqual(key.scanBytes(), KEY_BYTES);
  // The bytes are copied in and out.
  const source = new Uint8Array(KEY_BYTES);
  const copy = OpenAiKey.from(source);
  source.fill(0x41);
  assert.equal(copy?.authorizationHeader(), `Bearer ${FAKE_KEY}`);
  copy?.scanBytes().fill(0x41);
  assert.equal(copy?.authorizationHeader(), `Bearer ${FAKE_KEY}`);
});

test('the Keychain result maps to a key or one fixed code, never the output', () => {
  const ok = (stdout: Uint8Array) => interpretKeychainResult({ status: 0, stdout, failed: false });
  const withLf = new Uint8Array([...KEY_BYTES, 0x0a]);
  const found = ok(withLf);
  assert.ok(found.ok);
  assert.equal(found.key.authorizationHeader(), `Bearer ${FAKE_KEY}`);
  assert.ok(ok(KEY_BYTES).ok);
  const cases: [Parameters<typeof interpretKeychainResult>[0], string][] = [
    [{ status: 44, stdout: new Uint8Array(), failed: false }, 'credential_missing'],
    [{ status: 1, stdout: withLf, failed: false }, 'credential_unavailable'],
    [{ status: null, stdout: withLf, failed: false }, 'credential_unavailable'],
    [{ status: 0, stdout: withLf, failed: true }, 'credential_unavailable'],
    [{ status: 0, stdout: undefined, failed: false }, 'credential_unavailable'],
    [{ status: 0, stdout: new Uint8Array([0x0a]), failed: false }, 'credential_invalid'],
    [
      { status: 0, stdout: new TextEncoder().encode('short\n'), failed: false },
      'credential_invalid',
    ],
    [
      { status: 0, stdout: new TextEncoder().encode(`${FAKE_KEY} with spaces\n`), failed: false },
      'credential_invalid',
    ],
    [
      {
        status: 0,
        stdout: new Uint8Array(KEYCHAIN_COMMAND.maxOutputBytes + 1).fill(0x61),
        failed: false,
      },
      'credential_invalid',
    ],
  ];
  for (const [run, code] of cases) {
    const result = interpretKeychainResult(run);
    assert.deepEqual(result, { ok: false, code });
    assert.ok(!JSON.stringify(result).includes(FAKE_KEY));
  }
  assert.deepEqual(KEYCHAIN_ITEM, {
    service: 'openai-api-playwright-qe-orchestrator',
    account: 'OPENAI_API_KEY',
  });
  assert.equal(KEYCHAIN_COMMAND.file, '/usr/bin/security');
  assert.deepEqual(
    [...KEYCHAIN_COMMAND.args],
    ['find-generic-password', '-s', KEYCHAIN_ITEM.service, '-a', KEYCHAIN_ITEM.account, '-w'],
  );
  // Output bound unchanged; the lookup may wait 120 s for a person to answer
  // a macOS access dialog.
  assert.equal(KEYCHAIN_COMMAND.maxOutputBytes, 1025);
  assert.equal(KEYCHAIN_COMMAND.timeoutMs, 120_000);
});

// ---------------------------------------------------------------------------
// Responses API adapter
// ---------------------------------------------------------------------------

const TASK_INPUT = '{"body":"Synthetic task.","digest_version":1}';

test('the request is canonical, deterministic, single-call and carries no tools', () => {
  const request = buildPlanRequest({
    model: 'gpt-test-planner',
    maxOutputTokens: 2_000,
    taskInput: TASK_INPUT,
  });
  const again = buildPlanRequest({
    model: 'gpt-test-planner',
    maxOutputTokens: 2_000,
    taskInput: TASK_INPUT,
  });
  assert.deepEqual(request.bytes, again.bytes);
  assert.equal(request.sha256, createHash('sha256').update(request.bytes).digest('hex'));
  const body = JSON.parse(new TextDecoder().decode(request.bytes)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(body), ['input', 'max_output_tokens', 'model', 'store', 'text']);
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 2_000);
  assert.equal(body.model, 'gpt-test-planner');
  assert.ok(!('tools' in body));
  assert.deepEqual(body.text, {
    format: {
      name: 'orchestrator_plan_v1',
      schema: PLAN_OUTPUT_SCHEMA,
      strict: true,
      type: 'json_schema',
    },
  });
  const input = body.input as { role: string; content: string }[];
  assert.deepEqual(
    input.map((item) => item.role),
    ['developer', 'user'],
  );
  assert.equal(input[1]?.content, TASK_INPUT);
  assert.equal(RESPONSES_URL, 'https://api.openai.com/v1/responses');
  // Any change of model, limit or task input changes the hash.
  for (const changed of [
    { model: 'gpt-other', maxOutputTokens: 2_000, taskInput: TASK_INPUT },
    { model: 'gpt-test-planner', maxOutputTokens: 2_001, taskInput: TASK_INPUT },
    { model: 'gpt-test-planner', maxOutputTokens: 2_000, taskInput: `${TASK_INPUT} ` },
  ]) {
    assert.notEqual(buildPlanRequest(changed).sha256, request.sha256);
  }
});

function responseBody(fields: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(fields));
}

const PLAN_TEXT = '{"plan_schema_version":1}';
const COMPLETED = {
  id: 'resp_test',
  status: 'completed',
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: PLAN_TEXT }] },
  ],
  usage: {
    input_tokens: 900,
    input_tokens_details: { cached_tokens: 100 },
    output_tokens: 350,
    output_tokens_details: { reasoning_tokens: 120 },
    total_tokens: 1_250,
  },
};

test('responses: plan text with usage, malformed shapes, retryable statuses and timeouts', () => {
  const ok = interpretPlanResponse({
    kind: 'response',
    status: 200,
    body: responseBody(COMPLETED),
  });
  assert.deepEqual(ok, {
    kind: 'plan_text',
    text: PLAN_TEXT,
    usage: { inputTokens: 900, cachedInputTokens: 100, outputTokens: 350 },
  });
  const noDetails = interpretPlanResponse({
    kind: 'response',
    status: 200,
    body: responseBody({ ...COMPLETED, usage: { input_tokens: 10, output_tokens: 5 } }),
  });
  assert.deepEqual(noDetails.kind === 'plan_text' ? noDetails.usage : 'x', {
    inputTokens: 10,
    cachedInputTokens: 0,
    outputTokens: 5,
  });
  const noUsage = interpretPlanResponse({
    kind: 'response',
    status: 200,
    body: responseBody({ ...COMPLETED, usage: undefined }),
  });
  assert.equal(noUsage.kind === 'plan_text' ? noUsage.usage : 'x', undefined);
  const badUsage = interpretPlanResponse({
    kind: 'response',
    status: 200,
    body: responseBody({ ...COMPLETED, usage: { input_tokens: -1, output_tokens: 5 } }),
  });
  assert.equal(badUsage.kind === 'plan_text' ? badUsage.usage : 'x', null);
  const malformed: Uint8Array[] = [
    responseBody({ ...COMPLETED, status: 'incomplete' }),
    responseBody({ ...COMPLETED, output: [] }),
    responseBody({
      ...COMPLETED,
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }],
    }),
    responseBody({
      ...COMPLETED,
      output: [
        {
          type: 'message',
          content: [
            { type: 'output_text', text: 'a' },
            { type: 'output_text', text: 'b' },
          ],
        },
      ],
    }),
    new TextEncoder().encode('not json'),
    new Uint8Array(MAX_RESPONSE_BYTES + 1).fill(0x20),
  ];
  for (const body of malformed) {
    assert.equal(interpretPlanResponse({ kind: 'response', status: 200, body }).kind, 'malformed');
  }
  for (const status of [429, 500, 502, 503, 504]) {
    const result = interpretPlanResponse({ kind: 'response', status, body: new Uint8Array() });
    assert.deepEqual(result, { kind: 'http_error', status, retryable: true, usage: undefined });
  }
  for (const status of [400, 401, 403, 404, 409, 422, 501]) {
    const result = interpretPlanResponse({ kind: 'response', status, body: new Uint8Array() });
    assert.equal(result.kind === 'http_error' && result.retryable, false, String(status));
  }
  assert.deepEqual([...RETRYABLE_STATUSES], [429, 500, 502, 503, 504]);
  assert.deepEqual(interpretPlanResponse({ kind: 'timeout' }), { kind: 'timeout' });
  assert.deepEqual(interpretPlanResponse({ kind: 'transport_failed' }), {
    kind: 'transport_failed',
  });
});
