/**
 * Phase 2 planning walkthrough with fakes (ADR-0014 section 13). It runs
 * the real `plan-request`, `plan` and `show-plan` code paths (plan-cli.ts,
 * inspect-cli.ts) against a fresh temporary fixture, with a synthetic
 * credential source and a deterministic transport in place of the Keychain
 * and the OpenAI API, then makes the operator's checks:
 *
 * 1. the plan file's SHA-256 equals the recorded and shown `plan_digest`;
 * 2. a reservation (`budget_reserved`) precedes the one attempt, and its
 *    settlement (`budget_settled`) records the reported usage;
 * 3. the reported output tokens do not exceed `max_output_tokens`;
 * 4. the sent request is byte-identical to `plan-request.json` and has the
 *    reviewed SHA-256;
 * 5. the key value is absent from every run file, the note and the output
 *    (the recorded `credential-search.json`, `credential-check` with the
 *    same synthetic source, and an independent byte search), and a failed
 *    lookup makes `credential-check` refuse instead of reporting absence;
 * 6. `plan` ends with `probe-verdict: pass`, after a `plan` whose
 *    `--expected-endpoint` differs from the configured destination was
 *    refused with no credential read, no request and no run;
 * 7. the task note's bytes are unchanged.
 *
 * It makes no Keychain call and no network request, reads no environment
 * variable and writes only below the fixture directory. The synthetic key
 * is built at run time and never printed. Passing it is implementation
 * readiness only; Phase 2 acceptance needs the separately approved live
 * probe.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { runInspect } from './inspect-cli.ts';
import { OpenAiKey } from './openai-credential.ts';
import { RESPONSES_ENDPOINTS, type TransportOutcome } from './openai-plan-adapter.ts';
import { runCredentialCheck, runPlan, runPlanRequest } from './plan-cli.ts';
import type { TransportRequest } from './plan-command.ts';
import { nodeRunStoreFs } from './run-store.ts';
import { CONFIG_RELATIVE_PATH } from './validate-cli.ts';

export const PLANNING_SAMPLE_NOTE = 'docs/orchestrator-planning-sample.md';
const TASK = 'orchestrator-planning-sample';
const RUN_ID = '20261201T140000Z-c0ffee01';
const AT = '2026-12-01T14:00:00Z';
const BASE_COMMIT = '7c6e5840fcac76111de8d92084461bca3c316dd0';

/** Demo-only planning settings: a fake model and fake prices. */
const DEMO_PLANNING = Object.freeze({
  model: 'demo-planner',
  timeoutMs: 30_000,
  maxAttempts: 1,
  maxInputBytes: 16_384,
  maxOutputTokens: 2_000,
  bytesPerToken: 3,
  maxPriceAgeSeconds: 2_592_000,
  allowanceMicroUsd: '500000',
  prices: Object.freeze({
    'demo-planner': Object.freeze({
      takenAt: '2026-12-01T00:00:00Z',
      input: '1250000',
      cachedInput: '125000',
      output: '10000000',
    }),
  }),
});

/** The fake provider's plan: docs-only, inside the sample's allowed paths. */
const DEMO_PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Add a three-sentence page explaining the offline orchestrator demo.',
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
});

export interface PlanWalkthroughOutput {
  readonly exitCode: number;
  readonly lines: readonly string[];
}

/** Runs the walkthrough in an existing, empty, absolute fixture directory. */
export async function runPlanWalkthrough(
  fixtureArg: string,
  repositoryRoot: string,
): Promise<PlanWalkthroughOutput> {
  const lines: string[] = [];
  const fixture = resolveEmpty(fixtureArg);
  if (fixture === undefined) {
    return {
      exitCode: 1,
      lines: ['demo error: fixture must be an existing, empty, absolute directory'],
    };
  }
  // The fixture: HOME with configuration and store root, a vault with the
  // sample note, and a repository root for the overlap check.
  chmodSync(fixture, 0o700);
  const home = join(fixture, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const vault = join(fixture, 'vault');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  copyFileSync(join(repositoryRoot, PLANNING_SAMPLE_NOTE), notePath);
  const configPath = join(home, ...CONFIG_RELATIVE_PATH);
  writeFileSync(
    configPath,
    JSON.stringify({ version: 1, vaultRoot: vault, taskFolder: 'tasks', planning: DEMO_PLANNING }),
    { mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  const noteSha = sha256(readFileSync(notePath));
  const base = {
    home,
    uid: process.getuid?.() ?? -1,
    cwd: vault,
    fs: nodeRunStoreFs,
    repositoryRoot,
  };
  let ok = true;
  const check = (passed: boolean, message: string): void => {
    lines.push(`   check: ${message}: ${passed ? 'OK' : 'FAILED'}`);
    ok = ok && passed;
  };
  const section = (title: string, output: readonly string[]): void => {
    lines.push('', `== ${title}`, ...output.map((line) => `   ${line}`));
  };

  // 1. The request preview (no credential, no network).
  const preview = runPlanRequest(['plan-request', '--task', notePath], base);
  section(
    'plan-request (real CLI; the body line is omitted here)',
    preview.stdout.filter(
      (_line, i, all) => all[i - 1] !== '--- begin request body (exact bytes; canonical JSON) ---',
    ),
  );
  const approvedSha = valueAfter(preview.stdout, 'request_sha256: ');
  const reviewedEndpoint = valueAfter(preview.stdout, 'destination: POST ');
  check(
    preview.exitCode === 0 && approvedSha !== undefined && reviewedEndpoint !== undefined,
    `request previewed with its SHA-256 and destination ${String(reviewedEndpoint)}`,
  );

  // 2. The planning call, with a synthetic key and a deterministic transport.
  const fakeKey = ['s', 'k-', 'demo', 'W'.repeat(40)].join('');
  const credentials = () => {
    const key = OpenAiKey.from(new TextEncoder().encode(fakeKey));
    return key === undefined
      ? ({ ok: false, code: 'credential_invalid' } as const)
      : ({ ok: true, key } as const);
  };
  let lookups = 0;
  const countedCredentials = () => {
    lookups++;
    return credentials();
  };
  const sent: TransportRequest[] = [];
  const transport = (request: TransportRequest): Promise<TransportOutcome> => {
    sent.push(request);
    return Promise.resolve({ kind: 'response', status: 200, body: fakeResponse() });
  };
  const planArgv = (endpoint: string): string[] => [
    'plan',
    '--task',
    notePath,
    '--base-commit',
    BASE_COMMIT,
    '--request-sha256',
    approvedSha ?? '',
    '--expected-endpoint',
    endpoint,
  ];
  const planDeps = {
    ...base,
    now: () => AT,
    newRunId: () => RUN_ID,
    credentials: countedCredentials,
    transport,
  };
  // A destination other than the configured one is refused before anything.
  const otherEndpoint =
    reviewedEndpoint === RESPONSES_ENDPOINTS[0] ? RESPONSES_ENDPOINTS[1] : RESPONSES_ENDPOINTS[0];
  const mismatched = await runPlan(planArgv(otherEndpoint), planDeps);
  section(`plan --expected-endpoint ${otherEndpoint} (real CLI; not the configured one)`, [
    ...mismatched.stdout,
    ...mismatched.stderr,
  ]);
  check(
    mismatched.exitCode === 3 &&
      mismatched.stderr.join('\n') === 'refused: expected_endpoint_mismatch' &&
      lookups === 0 &&
      sent.length === 0 &&
      !existsSync(join(stateDir, 'runs', TASK, RUN_ID)),
    'mismatched destination refused: 0 credential reads, 0 requests, no run',
  );
  const planned = await runPlan(planArgv(reviewedEndpoint ?? ''), planDeps);
  section('plan (real CLI; synthetic credential, fake transport)', [
    ...planned.stdout,
    ...planned.stderr,
  ]);
  check(
    planned.exitCode === 0 && planned.stdout.at(-1) === 'probe-verdict: pass',
    'plan recorded, run awaiting plan approval, probe-verdict: pass',
  );
  check(
    sent.length === 1 && sent[0]?.url === reviewedEndpoint && lookups === 1,
    `exactly one outbound attempt, to the reviewed destination ${String(reviewedEndpoint)}`,
  );

  // 3. show-plan and the digest.
  const shown = runInspect(['show-plan', '--run-id', RUN_ID], base);
  section('show-plan (real CLI; plan content omitted here)', shown.stdout.slice(0, 7));
  const runDir = join(stateDir, 'runs', TASK, RUN_ID);
  const fileDigest = sha256(readFileSync(join(runDir, 'plan.canonical.json')));
  check(
    shown.stdout.includes(`plan_digest: ${fileDigest}`),
    `shasum -a 256 plan.canonical.json equals plan_digest (${fileDigest})`,
  );

  // 4. Budget evidence and output tokens.
  lines.push('', '== evidence');
  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
  const types = events.map((event) => event.type);
  check(
    types.join(',') === 'run_created,budget_reserved,budget_settled,plan_ready',
    `event order ${types.join(' > ')}`,
  );
  const reserved = events.find((event) => event.type === 'budget_reserved')?.payload;
  const settled = events.find((event) => event.type === 'budget_settled')?.payload;
  const maxOutput = (reserved?.inputs as Record<string, unknown> | undefined)?.max_output_tokens;
  const usage = settled?.reported_usage as Record<string, unknown> | undefined;
  check(
    typeof reserved?.reserved_micro_usd === 'string',
    `reservation recorded before the attempt (reserved_micro_usd ${String(reserved?.reserved_micro_usd)})`,
  );
  check(
    settled?.usage_status === 'reported' && typeof settled.committed_micro_usd === 'string',
    `usage reconciled (committed_micro_usd ${String(settled?.committed_micro_usd)})`,
  );
  check(
    typeof usage?.output_tokens === 'number' &&
      typeof maxOutput === 'number' &&
      usage.output_tokens <= maxOutput &&
      settled?.exceeded_estimate === false,
    `reported output_tokens ${String(usage?.output_tokens)} <= max_output_tokens ${String(maxOutput)}`,
  );
  const requestFile = readFileSync(join(runDir, 'plan-request.json'));
  check(
    sha256(requestFile) === approvedSha &&
      sent[0] !== undefined &&
      Buffer.from(sent[0].body).equals(requestFile),
    'the sent request equals plan-request.json and the reviewed SHA-256',
  );

  // 5. The key is nowhere: the recorded search and an independent byte search.
  const search = JSON.parse(readFileSync(join(runDir, 'credential-search.json'), 'utf8')) as {
    files: { name: string; findings: number }[];
    note_findings: number;
    output_findings: number;
  };
  check(
    search.files.every((file) => file.findings === 0) &&
      search.note_findings === 0 &&
      search.output_findings === 0,
    `credential-search.json: 0 findings in ${String(search.files.length)} run files, the note and the output`,
  );
  const checkArgv = ['credential-check', '--task', notePath, '--run-id', RUN_ID];
  const checked = runCredentialCheck(checkArgv, { ...base, credentials });
  section('credential-check (real CLI; same synthetic credential)', [
    ...checked.stdout,
    ...checked.stderr,
  ]);
  check(checked.exitCode === 0, 'credential-check: key looked up and absent (exit 0)');
  const noLookup = runCredentialCheck(checkArgv, {
    ...base,
    credentials: () => ({ ok: false, code: 'credential_missing' }),
  });
  section('credential-check (real CLI; lookup made to fail)', [
    ...noLookup.stdout,
    ...noLookup.stderr,
  ]);
  check(
    noLookup.exitCode === 3 && noLookup.stdout.length === 0,
    'a failed lookup is refused (exit 3), never reported as absent',
  );
  const needle = Buffer.from(fakeKey);
  const everywhere = [
    ...readdirSync(runDir).map((name) => readFileSync(join(runDir, name))),
    readFileSync(notePath),
    Buffer.from(
      [...planned.stdout, ...planned.stderr, ...checked.stdout, ...checked.stderr, ...lines].join(
        '\n',
      ),
    ),
  ];
  check(
    everywhere.every((bytes) => !bytes.includes(needle)),
    'independent search: key absent from run files, note and output',
  );

  // 6. The note.
  check(sha256(readFileSync(notePath)) === noteSha, `task note unchanged (sha256 ${noteSha})`);
  lines.push(
    '',
    ok
      ? 'RESULT: planning walkthrough passed with fakes (implementation readiness; live acceptance pending)'
      : 'RESULT: planning walkthrough FAILED',
  );
  return { exitCode: ok ? 0 : 1, lines };
}

function fakeResponse(): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      id: 'resp_demo',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify(DEMO_PLAN) }],
        },
      ],
      usage: {
        input_tokens: 900,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 350,
        output_tokens_details: { reasoning_tokens: 120 },
        total_tokens: 1_250,
      },
    }),
  );
}

function resolveEmpty(fixture: string): string | undefined {
  if (typeof fixture !== 'string' || !fixture.startsWith('/')) {
    return undefined;
  }
  try {
    const real = realpathSync(fixture);
    return statSync(real).isDirectory() && readdirSync(real).length === 0 ? real : undefined;
  } catch {
    return undefined;
  }
}

function valueAfter(lines: readonly string[], prefix: string): string | undefined {
  return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
