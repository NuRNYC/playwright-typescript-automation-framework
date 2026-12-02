/**
 * End-to-end tests for the Phase 2 planning path (`plan-command.ts`,
 * `plan-cli.ts`) with deterministic fakes: a synthetic credential source
 * and transport fixtures in place of the Keychain and the OpenAI API. Every
 * test builds a synthetic HOME, configuration, run store, vault and
 * repository root in a fresh temporary directory. No real Keychain item,
 * credential, network or provider is touched.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runInspect } from './inspect-cli.ts';
import { OpenAiKey, type CredentialSource } from './openai-credential.ts';
import type { TransportOutcome } from './openai-plan-adapter.ts';
import {
  CREDENTIAL_CHECK_USAGE,
  PLAN_LINES,
  PLAN_USAGE,
  runCredentialCheck,
  runPlan,
  runPlanRequest,
  type PlanCliDeps,
} from './plan-cli.ts';
import { PROBE_FAILURES, probeVerdict, type TransportRequest } from './plan-command.ts';
import { nodeRunStoreFs, type RunStoreFs } from './run-store.ts';
import { CONFIG_RELATIVE_PATH } from './validate-cli.ts';

const UID = process.getuid?.() ?? -1;
const REPO = process.cwd();
const SAMPLE = 'docs/orchestrator-planning-sample.md';
const TASK = 'orchestrator-planning-sample';
const RUN_ID = '20261201T130000Z-5a5a5a5a';
const BASE_COMMIT = '7c6e5840fcac76111de8d92084461bca3c316dd0';
const AT = '2026-12-01T13:00:00Z';
/** A synthetic key, built at run time so no key-shaped literal sits in the source. */
const FAKE_KEY = ['s', 'k-', 'probe', 'Q'.repeat(40)].join('');

const PLANNING = {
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
};

const PLAN = {
  plan_schema_version: 1,
  summary: 'Add a short synthetic page that explains the offline demo.',
  steps: [
    {
      title: 'Write the page',
      detail: 'Create docs/orchestrator-planning-sample-output.md with three sentences.',
    },
  ],
  intended_paths: ['docs/orchestrator-planning-sample-output.md'],
  behaviour_change: false,
  acceptance_checks: ['The page has three sentences.'],
  open_questions: [],
};

interface World {
  readonly base: string;
  readonly home: string;
  readonly stateDir: string;
  readonly vault: string;
  readonly notePath: string;
  readonly repo: string;
  readonly noteBytes: Buffer;
}

/** A synthetic world; `planning: 'omit'` leaves the planning section out. */
function world(t: TestContext, planning: unknown = PLANNING): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-plan-')));
  chmodSync(base, 0o700);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const vault = join(base, 'vault');
  const repo = join(base, 'repo');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  mkdirSync(repo, { mode: 0o700 });
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  copyFileSync(join(REPO, SAMPLE), notePath);
  const config: Record<string, unknown> = { version: 1, vaultRoot: vault, taskFolder: 'tasks' };
  if (planning !== 'omit') {
    config.planning = planning;
  }
  const configPath = join(home, ...CONFIG_RELATIVE_PATH);
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  chmodSync(configPath, 0o600);
  return { base, home, stateDir, vault, notePath, repo, noteBytes: readFileSync(notePath) };
}

interface Calls {
  credentials: number;
  transport: TransportRequest[];
  /** The last recorded event type at the moment each request was sent. */
  lastEventAtSend?: string[];
  world?: World;
}

const fakeCredentials =
  (calls: Calls, key = FAKE_KEY): CredentialSource =>
  () => {
    calls.credentials++;
    const parsed = OpenAiKey.from(new TextEncoder().encode(key));
    assert.ok(parsed !== undefined);
    return { ok: true, key: parsed };
  };

function completed(text: string, usage: unknown = defaultUsage()): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      id: 'resp_fixture',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
      ...(usage === 'omit' ? {} : { usage }),
    }),
  );
}

function defaultUsage(outputTokens = 350): unknown {
  return {
    input_tokens: 900,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: outputTokens,
    output_tokens_details: { reasoning_tokens: 120 },
    total_tokens: 900 + outputTokens,
  };
}

/** A transport that answers each attempt from the fixture list, in order. */
function fixtures(calls: Calls, outcomes: readonly TransportOutcome[]) {
  return (request: TransportRequest): Promise<TransportOutcome> => {
    calls.transport.push(request);
    if (calls.world !== undefined) {
      (calls.lastEventAtSend ??= []).push(events(calls.world).at(-1)?.type ?? 'none');
    }
    const outcome = outcomes[calls.transport.length - 1];
    assert.ok(outcome !== undefined, 'unexpected extra attempt');
    return Promise.resolve(outcome);
  };
}

const ok200 = (body: Uint8Array): TransportOutcome => ({ kind: 'response', status: 200, body });

function cliDeps(w: World, calls: Calls, outcomes: readonly TransportOutcome[]): PlanCliDeps {
  return {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
    now: () => AT,
    newRunId: () => RUN_ID,
    credentials: fakeCredentials(calls),
    transport: fixtures(calls, outcomes),
  };
}

function requestSha(w: World): string {
  const preview = runPlanRequest(['plan-request', '--task', w.notePath], {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
  });
  assert.equal(preview.exitCode, 0, preview.stderr.join('\n'));
  const line = preview.stdout.find((l) => l.startsWith('request_sha256: '));
  assert.ok(line !== undefined);
  return line.slice('request_sha256: '.length);
}

const GLOBAL = 'https://api.openai.com/v1/responses';
const US = 'https://us.api.openai.com/v1/responses';

function planArgv(w: World, sha: string, endpoint: string = GLOBAL): string[] {
  return [
    'plan',
    '--task',
    w.notePath,
    '--base-commit',
    BASE_COMMIT,
    '--request-sha256',
    sha,
    '--expected-endpoint',
    endpoint,
  ];
}

/** Every path, size and mtime below the state directory, for "nothing written" checks. */
function stateSnapshot(w: World): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = statSync(path);
      out.push(`${path} ${String(stat.size)} ${String(stat.mtimeMs)}`);
      if (stat.isDirectory()) {
        walk(path);
      }
    }
  };
  walk(w.stateDir);
  return out;
}

const runDir = (w: World): string => join(w.stateDir, 'runs', TASK, RUN_ID);

function events(w: World): { type: string; payload: Record<string, unknown> }[] {
  return readFileSync(join(runDir(w), 'events.jsonl'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
}

/** The key is in no run file, no output line and not in the note. */
function assertKeyAbsent(w: World, output: readonly string[]): void {
  const needle = Buffer.from(FAKE_KEY);
  assert.ok(!output.join('\n').includes(FAKE_KEY), 'key in output');
  assert.ok(!output.join('\n').includes('Q'.repeat(20)), 'key fragment in output');
  if (existsSync(runDir(w))) {
    for (const name of readdirSync(runDir(w))) {
      assert.ok(!readFileSync(join(runDir(w), name)).includes(needle), `key in ${name}`);
    }
  }
  assert.ok(!readFileSync(w.notePath).includes(needle), 'key in the note');
  assert.deepEqual(readFileSync(w.notePath), w.noteBytes, 'note changed');
}

// ---------------------------------------------------------------------------
// Success
// ---------------------------------------------------------------------------

test('one attempt records reservation, usage and the canonical plan, then waits for approval', async (t) => {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [], world: w };
  const sha = requestSha(w);
  const result = await runPlan(
    planArgv(w, sha),
    cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
  );
  assert.equal(result.exitCode, 0, result.stderr.join('\n'));
  assert.equal(calls.credentials, 1);
  assert.equal(calls.transport.length, 1);
  // The reservation was on disk before the request left.
  assert.deepEqual(calls.lastEventAtSend, ['budget_reserved']);
  // The one request: the reviewed bytes, the key only in the header, the timeout.
  const sent = calls.transport[0];
  assert.ok(sent !== undefined);
  assert.equal(sent.url, 'https://api.openai.com/v1/responses');
  assert.equal(createHash('sha256').update(sent.body).digest('hex'), sha);
  assert.equal(sent.headers.authorization, `Bearer ${FAKE_KEY}`);
  assert.equal(sent.timeoutMs, 30_000);
  assert.ok(!Buffer.from(sent.body).includes(Buffer.from(FAKE_KEY)));
  // The record: genesis, reservation, settlement, plan.
  const recorded = events(w);
  assert.deepEqual(
    recorded.map((e) => e.type),
    ['run_created', 'budget_reserved', 'budget_settled', 'plan_ready'],
  );
  const reserved = recorded[1]?.payload ?? {};
  assert.equal(reserved.attempt_id, 'plan-1');
  const inputs = reserved.inputs as Record<string, unknown>;
  assert.equal(inputs.max_output_tokens, 2_000);
  assert.equal(inputs.input_bytes, sent.body.length);
  const settled = recorded[2]?.payload ?? {};
  assert.equal(settled.usage_status, 'reported');
  const usage = settled.reported_usage as Record<string, number>;
  assert.equal(usage.output_tokens, 350);
  assert.ok((usage.output_tokens ?? Infinity) <= (inputs.max_output_tokens as number));
  assert.equal(settled.exceeded_estimate, false);
  // The plan: canonical file, matching digest, shown by show-plan.
  const planFile = readFileSync(join(runDir(w), 'plan.canonical.json'));
  const digest = createHash('sha256').update(planFile).digest('hex');
  assert.equal(recorded[3]?.payload.plan_digest, digest);
  assert.ok(result.stdout.includes(`plan_digest: ${digest}`));
  assert.ok(result.stdout.includes('state: awaiting_plan_approval'));
  const shown = runInspect(['show-plan', '--run-id', RUN_ID], {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
  });
  assert.equal(shown.exitCode, 0);
  assert.ok(shown.stdout.includes(`plan_digest: ${digest}`));
  // Evidence: the exact request, the response, the credential search.
  assert.equal(
    createHash('sha256')
      .update(readFileSync(join(runDir(w), 'plan-request.json')))
      .digest('hex'),
    sha,
  );
  assert.ok(existsSync(join(runDir(w), 'plan-response-1.json')));
  const search = JSON.parse(readFileSync(join(runDir(w), 'credential-search.json'), 'utf8')) as {
    check: string;
    files: { name: string; findings: number }[];
    note_findings: number;
    output_findings: number;
  };
  assert.equal(search.check, 'C1');
  assert.deepEqual(search.files.map((f) => f.name).sort(), [
    'events.jsonl',
    'plan-request.json',
    'plan-response-1.json',
    'plan.canonical.json',
    'state.json',
  ]);
  assert.ok(search.files.every((f) => f.findings === 0));
  assert.equal(search.note_findings, 0);
  assert.equal(search.output_findings, 0);
  assert.ok(result.stdout.some((l) => l.startsWith('credential-search: key absent')));
  assert.ok(
    result.stdout.includes(
      'attempt 1: plan_text; usage reported; input_tokens 900; output_tokens 350 of max_output_tokens 2000; reserved_micro_usd ' +
        String(reserved.reserved_micro_usd) +
        '; committed_micro_usd ' +
        String(settled.committed_micro_usd),
    ),
  );
  assertKeyAbsent(w, [...result.stdout, ...result.stderr]);
});

// ---------------------------------------------------------------------------
// Refusals before any attempt
// ---------------------------------------------------------------------------

test('refusals before the credential: arguments, configuration, note and request approval', async (t) => {
  const w = world(t);
  const sha = requestSha(w);
  const cases: [string[], string, World?][] = [
    [['plan', '--task', w.notePath], 'usage'],
    [
      planArgv(w, sha).map((a) => (a === BASE_COMMIT ? 'HEAD' : a)),
      'refused: malformed_base_commit',
    ],
    [planArgv(w, sha.slice(0, 40)), 'refused: malformed_request_sha256'],
    [planArgv(w, 'a'.repeat(64)), 'refused: request_not_approved'],
  ];
  for (const [argv, expected] of cases) {
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(argv, cliDeps(w, calls, []));
    assert.equal(result.stderr[0], expected === 'usage' ? PLAN_USAGE : expected, argv.join(' '));
    assert.equal(calls.credentials, 0, 'credential read');
    assert.equal(calls.transport.length, 0);
  }
  // No planning section, and an invalid one.
  for (const [planning, code] of [
    ['omit', 'planning_config_missing'],
    [{ ...PLANNING, maxAttempts: 9 }, 'planning_config_invalid'],
  ] as const) {
    const other = world(t, planning);
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(planArgv(other, sha), cliDeps(other, calls, []));
    assert.deepEqual(result.stderr, [`refused: ${code}`]);
    assert.equal(calls.credentials, 0);
  }
  // A note that is not ready, and a note changed after review.
  const draft = world(t);
  writeFileSync(
    draft.notePath,
    readFileSync(draft.notePath, 'utf8').replace('status: ready', 'status: draft'),
  );
  const draftCalls: Calls = { credentials: 0, transport: [] };
  assert.deepEqual((await runPlan(planArgv(draft, sha), cliDeps(draft, draftCalls, []))).stderr, [
    'refused: note_not_ready',
  ]);
  const edited = world(t);
  writeFileSync(
    edited.notePath,
    readFileSync(edited.notePath, 'utf8').replace('under docs/.', 'below docs/.'),
  );
  const editedCalls: Calls = { credentials: 0, transport: [] };
  assert.deepEqual(
    (await runPlan(planArgv(edited, sha), cliDeps(edited, editedCalls, []))).stderr,
    ['refused: request_not_approved'],
  );
  assert.equal(editedCalls.credentials + draftCalls.credentials, 0);
  // Nothing was created for any of them.
  for (const each of [w, draft, edited]) {
    assert.ok(!existsSync(join(each.stateDir, 'runs', TASK, RUN_ID)));
  }
});

test('credential failures and an outbound finding refuse before any run or attempt', async (t) => {
  const w = world(t);
  const sha = requestSha(w);
  for (const code of [
    'credential_missing',
    'credential_unavailable',
    'credential_invalid',
  ] as const) {
    const calls: Calls = { credentials: 0, transport: [] };
    const deps = { ...cliDeps(w, calls, []), credentials: () => ({ ok: false as const, code }) };
    const result = await runPlan(planArgv(w, sha), deps);
    assert.deepEqual(result, { exitCode: 3, stdout: [], stderr: [`refused: ${code}`] });
  }
  const throwing = await runPlan(planArgv(w, sha), {
    ...cliDeps(w, { credentials: 0, transport: [] }, []),
    credentials: () => {
      throw new Error(`lookup failed ${FAKE_KEY}`);
    },
  });
  assert.deepEqual(throwing.stderr, ['refused: credential_unavailable']);
  assert.ok(!existsSync(join(w.stateDir, 'runs', TASK)));
  // The key's own value inside the note: the outbound scan refuses (C1).
  const leaky = world(t);
  writeFileSync(
    leaky.notePath,
    readFileSync(leaky.notePath, 'utf8').replace('under docs/.', `under docs/. ${FAKE_KEY}`),
  );
  const leakySha = requestSha(leaky);
  const calls: Calls = { credentials: 0, transport: [] };
  const result = await runPlan(planArgv(leaky, leakySha), cliDeps(leaky, calls, []));
  assert.deepEqual(result.stderr, ['refused: request_scan_refused']);
  assert.equal(calls.transport.length, 0);
  assert.ok(!result.stderr.join('').includes(FAKE_KEY));
});

test('an input over its limit is refused before a run exists', async (t) => {
  const w = world(t, { ...PLANNING, maxInputBytes: 100 });
  const calls: Calls = { credentials: 0, transport: [] };
  const result = await runPlan(planArgv(w, requestSha(w)), cliDeps(w, calls, []));
  assert.deepEqual(result.stderr, ['refused: input_over_limit']);
  assert.equal(calls.credentials, 0);
});

// ---------------------------------------------------------------------------
// Budget refusals: recorded, paired with a pause, nothing sent
// ---------------------------------------------------------------------------

test('stale or missing prices and an insufficient budget are recorded refusals; nothing is sent', async (t) => {
  const cases: [unknown, string, string][] = [
    [
      {
        ...PLANNING,
        maxPriceAgeSeconds: 60,
        prices: {
          'gpt-test-planner': {
            ...PLANNING.prices['gpt-test-planner'],
            takenAt: '2026-11-01T00:00:00Z',
          },
        },
      },
      'cost_not_estimable',
      'price_stale',
    ],
    [{ ...PLANNING, prices: {} }, 'cost_not_estimable', 'model_unpriced'],
    [
      {
        ...PLANNING,
        prices: { 'gpt-test-planner': { takenAt: '2026-12-01T00:00:00Z', input: '1' } },
      },
      'cost_not_estimable',
      'price_category_missing',
    ],
    [{ ...PLANNING, allowanceMicroUsd: '10' }, 'budget_insufficient', 'balance'],
  ];
  for (const [planning, reason, detail] of cases) {
    const w = world(t, planning);
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(planArgv(w, requestSha(w)), cliDeps(w, calls, []));
    assert.equal(result.exitCode, 3, result.stderr.join('\n'));
    assert.ok(
      result.stderr.includes(`budget: refused ${reason} (${detail}); nothing sent`),
      detail,
    );
    assert.ok(result.stderr.includes('state: paused_for_human'));
    assert.equal(calls.transport.length, 0, detail);
    const recorded = events(w);
    assert.deepEqual(
      recorded.map((e) => e.type),
      ['run_created', 'budget_refused', 'budget_paused'],
    );
    assert.equal(recorded[1]?.payload.detail, detail);
    assert.equal(recorded[2]?.payload.reason, reason);
    assert.ok(!existsSync(join(runDir(w), 'plan.canonical.json')));
    assertKeyAbsent(w, result.stderr);
  }
});

// ---------------------------------------------------------------------------
// Provider outcomes: retries, timeouts, malformed and invalid plans
// ---------------------------------------------------------------------------

test('a timeout keeps the full reservation and is never retried', async (t) => {
  const w = world(t, { ...PLANNING, maxAttempts: 3 });
  const calls: Calls = { credentials: 0, transport: [] };
  const result = await runPlan(
    planArgv(w, requestSha(w)),
    cliDeps(w, calls, [{ kind: 'timeout' }]),
  );
  assert.equal(result.exitCode, 4);
  assert.equal(calls.transport.length, 1);
  assert.ok(result.stderr.includes('plan: not recorded (provider_timeout)'));
  const recorded = events(w);
  assert.deepEqual(
    recorded.map((e) => e.type),
    ['run_created', 'budget_reserved', 'budget_settled'],
  );
  const reserved = recorded[1]?.payload.reserved_micro_usd;
  assert.equal(recorded[2]?.payload.usage_status, 'missing');
  assert.equal(recorded[2]?.payload.committed_micro_usd, reserved);
  assertKeyAbsent(w, result.stderr);
});

test('rate limits and server errors retry within maxAttempts, each with a new reservation', async (t) => {
  const busy: TransportOutcome = { kind: 'response', status: 429, body: new Uint8Array() };
  const down: TransportOutcome = { kind: 'response', status: 503, body: new Uint8Array() };
  // The first live probe: maxAttempts 1, so a 429 is not retried.
  const probe = world(t);
  const probeCalls: Calls = { credentials: 0, transport: [] };
  const single = await runPlan(
    planArgv(probe, requestSha(probe)),
    cliDeps(probe, probeCalls, [busy]),
  );
  assert.equal(single.exitCode, 4);
  assert.equal(probeCalls.transport.length, 1);
  assert.ok(single.stderr.includes('plan: not recorded (provider_http_error)'));
  // maxAttempts 3: 429, 503, then success.
  const w = world(t, { ...PLANNING, maxAttempts: 3 });
  const calls: Calls = { credentials: 0, transport: [], world: w };
  const result = await runPlan(
    planArgv(w, requestSha(w)),
    cliDeps(w, calls, [busy, down, ok200(completed(JSON.stringify(PLAN)))]),
  );
  // Every attempt, the retries included, had its own reservation first.
  assert.deepEqual(calls.lastEventAtSend, [
    'budget_reserved',
    'budget_reserved',
    'budget_reserved',
  ]);
  assert.equal(result.exitCode, 0, result.stderr.join('\n'));
  assert.equal(calls.transport.length, 3);
  assert.equal(calls.credentials, 1);
  assert.deepEqual(
    events(w).map(
      (e) =>
        `${e.type}${typeof e.payload.attempt_id === 'string' ? `:${e.payload.attempt_id}` : ''}`,
    ),
    [
      'run_created',
      'budget_reserved:plan-1',
      'budget_settled:plan-1',
      'budget_reserved:plan-2',
      'budget_settled:plan-2',
      'budget_reserved:plan-3',
      'budget_settled:plan-3',
      'plan_ready',
    ],
  );
  // A non-retryable status stops at once.
  const denied = world(t, { ...PLANNING, maxAttempts: 3 });
  const deniedCalls: Calls = { credentials: 0, transport: [] };
  const refusedResult = await runPlan(
    planArgv(denied, requestSha(denied)),
    cliDeps(denied, deniedCalls, [{ kind: 'response', status: 401, body: new Uint8Array() }]),
  );
  assert.equal(refusedResult.exitCode, 4);
  assert.equal(deniedCalls.transport.length, 1);
});

test('malformed output, an invalid plan and an out-of-scope plan record no plan', async (t) => {
  const outside = { ...PLAN, intended_paths: ['src/app.ts'] };
  const cases: [TransportOutcome, string][] = [
    [ok200(new TextEncoder().encode('{"status":"incomplete"}')), 'provider_output_malformed'],
    [ok200(completed('{"plan_schema_version": 2}')), 'plan_invalid'],
    [ok200(completed('not json')), 'plan_invalid'],
    [ok200(completed(JSON.stringify(outside))), 'plan_out_of_scope'],
  ];
  for (const [outcome, code] of cases) {
    const w = world(t);
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(planArgv(w, requestSha(w)), cliDeps(w, calls, [outcome]));
    assert.equal(result.exitCode, 4, code);
    assert.ok(result.stderr.includes(`plan: not recorded (${code})`), code);
    assert.ok(result.stderr.includes('state: planning'));
    assert.deepEqual(
      events(w).map((e) => e.type),
      ['run_created', 'budget_reserved', 'budget_settled'],
    );
    assert.ok(!existsSync(join(runDir(w), 'plan.canonical.json')));
    assertKeyAbsent(w, result.stderr);
  }
});

// ---------------------------------------------------------------------------
// Probe verdict: usage evidence
// ---------------------------------------------------------------------------

/** One plan run with the given usage in the provider response. */
async function planWithUsage(t: TestContext, usage: unknown) {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const result = await runPlan(
    planArgv(w, requestSha(w)),
    cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN), usage))]),
  );
  return { w, result, lines: [...result.stdout, ...result.stderr] };
}

test('usage exactly at max_output_tokens passes; one token over fails and keeps the plan', async (t) => {
  const at = await planWithUsage(t, defaultUsage(2_000));
  assert.equal(at.result.exitCode, 0, at.lines.join('\n'));
  assert.ok(at.lines.includes('probe-verdict: pass'));
  const over = await planWithUsage(t, defaultUsage(2_001));
  assert.equal(over.result.exitCode, 6);
  assert.ok(over.lines.includes('probe-verdict: fail (output_tokens_over_limit)'));
  assert.ok(over.lines.some((l) => l.includes('output_tokens 2001 of max_output_tokens 2000')));
  // The plan and both budget records are kept for diagnosis.
  assert.deepEqual(
    events(over.w).map((e) => e.type),
    ['run_created', 'budget_reserved', 'budget_settled', 'plan_ready'],
  );
  const settled = events(over.w).find((e) => e.type === 'budget_settled')?.payload ?? {};
  assert.equal(settled.exceeded_estimate, true);
  assert.equal((settled.reported_usage as Record<string, number>).output_tokens, 2_001);
  assert.ok(existsSync(join(runDir(over.w), 'plan.canonical.json')));
  assert.ok(over.lines.includes('state: awaiting_plan_approval'));
  assertKeyAbsent(over.w, over.lines);
});

test('missing or malformed usage fails the probe even with a valid plan', async (t) => {
  for (const [usage, status, failure] of [
    ['omit', 'missing', 'usage_missing'],
    [{ input_tokens: -1, output_tokens: 5 }, 'malformed', 'usage_malformed'],
    [{ input_tokens: 10 }, 'malformed', 'usage_malformed'],
  ] as const) {
    const run = await planWithUsage(t, usage);
    assert.equal(run.result.exitCode, 6, failure);
    assert.ok(run.lines.includes(`probe-verdict: fail (${failure})`), failure);
    const recorded = events(run.w);
    assert.deepEqual(
      recorded.map((e) => e.type),
      ['run_created', 'budget_reserved', 'budget_settled', 'plan_ready'],
    );
    const reserved = recorded[1]?.payload ?? {};
    const settled = recorded[2]?.payload ?? {};
    assert.equal(settled.usage_status, status);
    // Unknown usage keeps the full reservation.
    assert.equal(settled.committed_micro_usd, reserved.reserved_micro_usd);
    assert.ok(existsSync(join(runDir(run.w), 'plan.canonical.json')));
  }
});

test('the verdict is pure and requires every item', () => {
  const attempt = {
    attempt: 1,
    result: 'plan_text',
    reservedMicroUsd: '100',
    committedMicroUsd: '50',
    usageStatus: 'reported' as const,
    inputTokens: 10,
    outputTokens: 2_000,
    maxOutputTokens: 2_000,
  };
  const recorded = {
    kind: 'plan_recorded' as const,
    runId: RUN_ID,
    planDigest: 'a'.repeat(64),
    attempts: [attempt],
  };
  const clean = {
    files: [{ name: 'events.jsonl', findings: 0 }],
    noteFindings: 0,
    outputFindings: 0,
    complete: true,
    saved: true,
  };
  assert.deepEqual(probeVerdict(recorded, clean), { pass: true, failures: [] });
  assert.deepEqual(probeVerdict(recorded, undefined).failures, ['credential_search_incomplete']);
  assert.deepEqual(probeVerdict(recorded, { ...clean, complete: false }).failures, [
    'credential_search_incomplete',
  ]);
  assert.deepEqual(probeVerdict(recorded, { ...clean, saved: false }).failures, [
    'credential_search_unsaved',
  ]);
  assert.deepEqual(probeVerdict(recorded, { ...clean, noteFindings: 1 }).failures, [
    'credential_found',
  ]);
  assert.deepEqual(
    probeVerdict({ ...recorded, attempts: [{ ...attempt, outputTokens: null }] }, clean).failures,
    ['output_tokens_over_limit'],
  );
  assert.deepEqual(
    probeVerdict(
      { kind: 'attempt_failed', runId: RUN_ID, code: 'plan_invalid', attempts: [attempt] },
      clean,
    ).failures,
    ['plan_not_recorded'],
  );
  assert.deepEqual(
    [...PROBE_FAILURES],
    [
      'plan_not_recorded',
      'usage_missing',
      'usage_malformed',
      'output_tokens_over_limit',
      'credential_search_incomplete',
      'credential_found',
      'credential_search_unsaved',
    ],
  );
});

// ---------------------------------------------------------------------------
// Probe verdict: credential-search evidence
// ---------------------------------------------------------------------------

test('a failed evidence write fails the probe and keeps every other record', async (t) => {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const failing: RunStoreFs = {
    ...nodeRunStoreFs,
    openNew: (path, mode) =>
      path.endsWith('/credential-search.json')
        ? { ok: false, reason: 'exists' }
        : nodeRunStoreFs.openNew(path, mode),
  };
  const result = await runPlan(planArgv(w, requestSha(w)), {
    ...cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
    fs: failing,
  });
  assert.equal(result.exitCode, 5);
  assert.ok(result.stderr.includes('probe-verdict: fail (credential_search_unsaved)'));
  assert.ok(result.stderr.some((l) => l.endsWith('; evidence NOT saved')));
  assert.ok(!existsSync(join(runDir(w), 'credential-search.json')));
  assert.deepEqual(
    events(w).map((e) => e.type),
    ['run_created', 'budget_reserved', 'budget_settled', 'plan_ready'],
  );
  assertKeyAbsent(w, result.stderr);
});

test('an incomplete search fails the probe and saves no evidence', async (t) => {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const unlistable: RunStoreFs = {
    ...nodeRunStoreFs,
    readDirectory: (path, max) => {
      if (path.endsWith(`/${RUN_ID}`)) {
        throw new Error('listing failed');
      }
      return nodeRunStoreFs.readDirectory(path, max);
    },
  };
  const result = await runPlan(planArgv(w, requestSha(w)), {
    ...cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
    fs: unlistable,
  });
  assert.equal(result.exitCode, 5);
  assert.ok(
    result.stderr.includes('credential-search: incomplete (run files unreadable); not saved'),
  );
  assert.ok(result.stderr.includes('probe-verdict: fail (credential_search_incomplete)'));
  assert.ok(!existsSync(join(runDir(w), 'credential-search.json')));
  assert.ok(existsSync(join(runDir(w), 'plan.canonical.json')));
  assertKeyAbsent(w, result.stderr);
});

test('a positive finding fails the probe and prints counts only', async (t) => {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  // Synthetic: during the attempt, another writer puts the key into a run
  // file the search reads. Nothing in the planning path ever writes it.
  const leaking = (request: TransportRequest): Promise<TransportOutcome> => {
    calls.transport.push(request);
    const planted = join(runDir(w), 'plan-response-3.json');
    writeFileSync(planted, `{"echo":"${FAKE_KEY}"}`, { mode: 0o600 });
    chmodSync(planted, 0o600);
    return Promise.resolve(ok200(completed(JSON.stringify(PLAN))));
  };
  const result = await runPlan(planArgv(w, requestSha(w)), {
    ...cliDeps(w, calls, []),
    transport: leaking,
  });
  assert.equal(result.exitCode, 5);
  assert.deepEqual(result.stderr, [
    'credential-search: FOUND in 1 place(s); see credential-search.json',
    'probe-verdict: fail (credential_found)',
  ]);
  assert.deepEqual(result.stdout, []);
  const search = JSON.parse(readFileSync(join(runDir(w), 'credential-search.json'), 'utf8')) as {
    files: { name: string; findings: number }[];
  };
  assert.deepEqual(
    search.files.filter((f) => f.findings > 0),
    [{ findings: 1, name: 'plan-response-3.json' }],
  );
  // The evidence file holds counts and names only.
  assert.ok(
    !readFileSync(join(runDir(w), 'credential-search.json')).includes(Buffer.from(FAKE_KEY)),
  );
  // Budget and plan records are kept.
  assert.deepEqual(
    events(w).map((e) => e.type),
    ['run_created', 'budget_reserved', 'budget_settled', 'plan_ready'],
  );
});

// ---------------------------------------------------------------------------
// planning.endpoint: the destination
// ---------------------------------------------------------------------------

test('planning.endpoint selects the exact outbound URL and the displayed destination', async (t) => {
  const shas: string[] = [];
  for (const [planning, expected] of [
    [PLANNING, GLOBAL],
    [{ ...PLANNING, endpoint: GLOBAL }, GLOBAL],
    [{ ...PLANNING, endpoint: US }, US],
  ] as const) {
    const w = world(t, planning);
    const preview = runPlanRequest(['plan-request', '--task', w.notePath], {
      home: w.home,
      uid: UID,
      cwd: w.vault,
      fs: nodeRunStoreFs,
      repositoryRoot: w.repo,
    });
    assert.equal(preview.exitCode, 0);
    assert.ok(preview.stdout.includes(`destination: POST ${expected}`), expected);
    assert.ok(
      preview.stdout.includes(
        'request_sha256_covers: the request body only (not the destination or the headers)',
      ),
    );
    const sha = requestSha(w);
    shas.push(sha);
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(
      planArgv(w, sha, expected),
      cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
    );
    assert.equal(result.exitCode, 0, result.stderr.join('\n'));
    assert.deepEqual(
      calls.transport.map((request) => request.url),
      [expected],
    );
    assert.equal(
      createHash('sha256')
        .update(calls.transport[0]?.body ?? new Uint8Array())
        .digest('hex'),
      sha,
    );
  }
  // The body, and so its SHA-256, does not depend on the destination.
  assert.equal(new Set(shas).size, 1);
});

test('an invalid planning.endpoint refuses before the credential, a run or any request', async (t) => {
  for (const endpoint of [
    'https://eu.api.openai.com/v1/responses',
    'http://us.api.openai.com/v1/responses',
    'https://us.api.openai.com/v1/responses/',
    'https://api.openai.com.example.net/v1/responses',
    42,
  ]) {
    const w = world(t, { ...PLANNING, endpoint });
    const preview = runPlanRequest(['plan-request', '--task', w.notePath], {
      home: w.home,
      uid: UID,
      cwd: w.vault,
      fs: nodeRunStoreFs,
      repositoryRoot: w.repo,
    });
    assert.deepEqual(preview, {
      exitCode: 3,
      stdout: [],
      stderr: ['refused: planning_config_invalid'],
    });
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(planArgv(w, 'a'.repeat(64)), cliDeps(w, calls, []));
    assert.equal(result.exitCode, 3, String(endpoint));
    assert.deepEqual(result.stderr, ['refused: planning_config_invalid']);
    assert.equal(calls.credentials, 0);
    assert.equal(calls.transport.length, 0);
    assert.ok(!existsSync(runDir(w)));
  }
});

test('--expected-endpoint must be given, valid and equal to the configuration, or nothing happens', async (t) => {
  const w = world(t, { ...PLANNING, endpoint: US });
  const sha = requestSha(w);
  const preTwoFlag = [
    'plan',
    '--task',
    w.notePath,
    '--base-commit',
    BASE_COMMIT,
    '--request-sha256',
    sha,
  ];
  const cases: [readonly string[], number, string][] = [
    // The pre-0108 form, without the flag.
    [preTwoFlag, 3, 'refused: expected_endpoint_missing'],
    // Not one of the two allowed URLs.
    [
      planArgv(w, sha, 'https://eu.api.openai.com/v1/responses'),
      3,
      'refused: expected_endpoint_invalid',
    ],
    [
      planArgv(w, sha, 'http://us.api.openai.com/v1/responses'),
      3,
      'refused: expected_endpoint_invalid',
    ],
    [planArgv(w, sha, `${US}/`), 3, 'refused: expected_endpoint_invalid'],
    [planArgv(w, sha, 'us.api.openai.com'), 3, 'refused: expected_endpoint_invalid'],
    // Allowed, but not this configuration's destination.
    [planArgv(w, sha, GLOBAL), 3, 'refused: expected_endpoint_mismatch'],
    // Malformed flags: the usage line.
    [[...planArgv(w, sha, US), '--expected-endpoint', US], 2, PLAN_USAGE],
    [planArgv(w, sha, '-x'), 2, PLAN_USAGE],
    [
      ['plan', '--task', w.notePath, '--base-commit', BASE_COMMIT, '--expected-endpoint', US],
      2,
      PLAN_USAGE,
    ],
  ];
  const before = stateSnapshot(w);
  for (const [argv, exitCode, line] of cases) {
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(argv, cliDeps(w, calls, []));
    assert.equal(result.exitCode, exitCode, argv.join(' '));
    assert.deepEqual(result.stderr, [line], argv.join(' '));
    assert.deepEqual(result.stdout, []);
    assert.equal(calls.credentials, 0, 'credential read');
    assert.equal(calls.transport.length, 0, 'request sent');
  }
  assert.deepEqual(stateSnapshot(w), before, 'the run store changed');
  assert.ok(!existsSync(runDir(w)));
});

test('a configuration change between preview and plan is refused before anything happens', async (t) => {
  for (const [previewed, changed] of [
    [GLOBAL, US],
    [US, GLOBAL],
  ] as const) {
    // The operator reviews plan-request with one destination...
    const w = world(t, { ...PLANNING, endpoint: previewed });
    const preview = runPlanRequest(['plan-request', '--task', w.notePath], {
      home: w.home,
      uid: UID,
      cwd: w.vault,
      fs: nodeRunStoreFs,
      repositoryRoot: w.repo,
    });
    assert.ok(preview.stdout.includes(`destination: POST ${previewed}`));
    const sha = requestSha(w);
    // ...then the configuration changes to the other one; the body, and so
    // its SHA-256, is unchanged.
    const configPath = join(w.home, ...CONFIG_RELATIVE_PATH);
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        vaultRoot: w.vault,
        taskFolder: 'tasks',
        planning: { ...PLANNING, endpoint: changed },
      }),
      { mode: 0o600 },
    );
    assert.equal(requestSha(w), sha);
    const before = stateSnapshot(w);
    const calls: Calls = { credentials: 0, transport: [] };
    const result = await runPlan(
      planArgv(w, sha, previewed),
      cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
    );
    assert.equal(result.exitCode, 3);
    assert.deepEqual(result.stderr, ['refused: expected_endpoint_mismatch']);
    assert.equal(calls.credentials, 0);
    assert.equal(calls.transport.length, 0);
    assert.deepEqual(stateSnapshot(w), before);
    assert.ok(!existsSync(runDir(w)));
    // Reviewing the new destination and naming it lets the plan proceed, to it.
    const accepted = await runPlan(
      planArgv(w, sha, changed),
      cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
    );
    assert.equal(accepted.exitCode, 0, accepted.stderr.join('\n'));
    assert.deepEqual(
      calls.transport.map((request) => request.url),
      [changed],
    );
    assert.equal(calls.credentials, 1);
  }
});

// ---------------------------------------------------------------------------
// credential-check: the independent search after a probe
// ---------------------------------------------------------------------------

function checkDeps(w: World, credentials: CredentialSource) {
  return {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
    credentials,
  };
}

async function plannedWorld(t: TestContext): Promise<World> {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const planned = await runPlan(
    planArgv(w, requestSha(w)),
    cliDeps(w, calls, [ok200(completed(JSON.stringify(PLAN)))]),
  );
  assert.equal(planned.exitCode, 0, planned.stderr.join('\n'));
  return w;
}

test('credential-check: a failed lookup is a refusal, never an absent result', async (t) => {
  const w = await plannedWorld(t);
  const argv = ['credential-check', '--task', w.notePath, '--run-id', RUN_ID];
  for (const code of [
    'credential_missing',
    'credential_unavailable',
    'credential_invalid',
  ] as const) {
    const result = runCredentialCheck(
      argv,
      checkDeps(w, () => ({ ok: false, code })),
    );
    assert.equal(result.exitCode, 3, code);
    assert.deepEqual(result.stdout, []);
    assert.deepEqual(result.stderr, [
      `credential-check: lookup failed (${code}); nothing searched`,
    ]);
  }
  const throwing = runCredentialCheck(
    argv,
    checkDeps(w, () => {
      throw new Error('security failed');
    }),
  );
  assert.equal(throwing.exitCode, 3);
  assert.deepEqual(throwing.stderr, [
    'credential-check: lookup failed (credential_unavailable); nothing searched',
  ]);
  // Malformed arguments are refused before any lookup.
  let lookups = 0;
  const counting: CredentialSource = () => {
    lookups++;
    return { ok: false, code: 'credential_missing' };
  };
  assert.equal(
    runCredentialCheck(['credential-check', '--task', w.notePath], checkDeps(w, counting)).exitCode,
    2,
  );
  assert.deepEqual(
    runCredentialCheck(
      ['credential-check', '--run-id', RUN_ID, '--run-id', RUN_ID],
      checkDeps(w, counting),
    ).stderr,
    [CREDENTIAL_CHECK_USAGE],
  );
  assert.deepEqual(
    runCredentialCheck(
      ['credential-check', '--task', w.notePath, '--run-id', 'not-a-run'],
      checkDeps(w, counting),
    ),
    { exitCode: 3, stdout: [], stderr: ['credential-check: refused (malformed_run_id)'] },
  );
  assert.equal(lookups, 0);
});

test('credential-check: absent, found and incomplete, with counts only', async (t) => {
  const w = await plannedWorld(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const argv = ['credential-check', '--task', w.notePath, '--run-id', RUN_ID];
  const absent = runCredentialCheck(argv, checkDeps(w, fakeCredentials(calls)));
  assert.equal(absent.exitCode, 0, absent.stderr.join('\n'));
  assert.equal(calls.credentials, 1);
  assert.equal(absent.stdout.length, 1);
  assert.match(
    absent.stdout[0] ?? '',
    /^credential-check: absent \(key looked up; [0-9]+ run files and the note searched\)$/,
  );
  // A synthetic leak: the key planted in a run file the search reads.
  writeFileSync(join(runDir(w), 'plan-response-3.json'), `{"echo":"${FAKE_KEY}"}`, { mode: 0o600 });
  const found = runCredentialCheck(argv, checkDeps(w, fakeCredentials(calls)));
  assert.deepEqual(found, {
    exitCode: 5,
    stdout: [],
    stderr: ['credential-check: FOUND in 1 place(s)'],
  });
  // An entry the search cannot classify makes the search incomplete.
  writeFileSync(join(runDir(w), 'stray.txt'), 'x', { mode: 0o600 });
  const incomplete = runCredentialCheck(argv, checkDeps(w, fakeCredentials(calls)));
  assert.equal(incomplete.exitCode, 5);
  assert.equal(incomplete.stderr.length, 1);
  assert.match(incomplete.stderr[0] ?? '', /^credential-check: incomplete \(/);
  for (const result of [absent, found, incomplete]) {
    assert.ok(![...result.stdout, ...result.stderr].join('\n').includes('Q'.repeat(20)));
  }
});

test('a response that echoes the key is withheld; the key reaches no file or output', async (t) => {
  const w = world(t);
  const calls: Calls = { credentials: 0, transport: [] };
  const echo = new TextEncoder().encode(
    JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE_KEY}` } }),
  );
  const result = await runPlan(
    planArgv(w, requestSha(w)),
    cliDeps(w, calls, [{ kind: 'response', status: 401, body: echo }]),
  );
  assert.equal(result.exitCode, 4);
  const stored = readFileSync(join(runDir(w), 'plan-response-1.json'), 'utf8');
  assert.match(stored, /^\[artifact withheld: C1/);
  assertKeyAbsent(w, [...result.stdout, ...result.stderr]);
  const search = JSON.parse(readFileSync(join(runDir(w), 'credential-search.json'), 'utf8')) as {
    files: { findings: number }[];
  };
  assert.ok(search.files.every((f) => f.findings === 0));
});

// ---------------------------------------------------------------------------
// plan-request and the real entry point (no Keychain, no network)
// ---------------------------------------------------------------------------

test('plan-request prints the exact request for review and touches nothing', (t) => {
  const w = world(t);
  const deps = { home: w.home, uid: UID, cwd: w.vault, fs: nodeRunStoreFs, repositoryRoot: w.repo };
  const preview = runPlanRequest(['plan-request', '--task', w.notePath], deps);
  assert.equal(preview.exitCode, 0);
  const begin = preview.stdout.indexOf(PLAN_LINES.requestBegin);
  const body = preview.stdout[begin + 1] ?? '';
  const sha = preview.stdout.find((l) => l.startsWith('request_sha256: '))?.slice(16);
  assert.equal(createHash('sha256').update(body).digest('hex'), sha);
  assert.ok(preview.stdout.includes('destination: POST https://api.openai.com/v1/responses'));
  assert.ok(preview.stdout.includes('max_attempts: 1'));
  assert.ok(!existsSync(join(w.stateDir, 'runs')));
  assert.deepEqual(runPlanRequest(['plan-request'], deps).exitCode, 2);
  assert.deepEqual(statSync(w.notePath).mtimeMs, statSync(w.notePath).mtimeMs);
  assert.deepEqual(readFileSync(w.notePath), w.noteBytes);
});

test('the actual CLI previews requests and refuses plan before the credential', (t) => {
  const w = world(t);
  const missing = world(t, 'omit');
  const script = join(REPO, 'scripts', 'orchestrate.ts');
  const run = (home: string, args: string[]) =>
    spawnSync(
      process.execPath,
      ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', script, ...args],
      {
        cwd: w.vault,
        env: { HOME: home },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
  const preview = run(w.home, ['plan-request', '--task', w.notePath]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /^request_sha256: [0-9a-f]{64}$/m);
  // A HOME without a planning section stops at the configuration: no
  // Keychain lookup and no request can happen.
  const refused = run(missing.home, planArgv(missing, 'a'.repeat(64)));
  assert.equal(refused.status, 3);
  assert.equal(refused.stderr, 'refused: planning_config_missing\n');
  // A destination other than the configured one stops before the Keychain.
  const sha = /^request_sha256: ([0-9a-f]{64})$/m.exec(preview.stdout)?.[1] ?? '';
  const mismatch = run(w.home, planArgv(w, sha, US));
  assert.equal(mismatch.status, 3);
  assert.equal(mismatch.stderr, 'refused: expected_endpoint_mismatch\n');
  const omitted = run(w.home, planArgv(w, sha).slice(0, 7));
  assert.equal(omitted.status, 3);
  assert.equal(omitted.stderr, 'refused: expected_endpoint_missing\n');
  assert.ok(!existsSync(runDir(w)));
  assert.equal(run(w.home, ['plan']).status, 2);
});
