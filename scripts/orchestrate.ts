/**
 * Local agent orchestrator entry point (ADR-0014, proposed). The offline
 * commands and the Phase 2 planning call are implemented. Supported
 * invocation (Node 24, from the repository root):
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts validate --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve --task <note.md> --run-id <run_id> --plan-digest <64-hex>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts status --run-id <run_id>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts status --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts show-plan --run-id <run_id>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts show-round --run-id <run_id> --round <n>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve-round --task <note.md> --run-id <run_id> --round <n> --round-digest <64-hex>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts plan-request --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts plan --task <note.md> --base-commit <40-hex> --request-sha256 <64-hex> --expected-endpoint <url>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts credential-check --task <note.md> --run-id <run_id>
 *
 * `package.json` declares no module type, so a plain `node` invocation also
 * works but may additionally print Node's MODULE_TYPELESS_PACKAGE_JSON
 * loader warning, which includes the local repository path, on standard
 * error. The option above suppresses only that warning.
 *
 * All behaviour lives in `src/orchestrator/validate-cli.ts`,
 * `src/orchestrator/approve-cli.ts`, `src/orchestrator/approve-round.ts`,
 * `src/orchestrator/inspect-cli.ts` and `src/orchestrator/plan-cli.ts`.
 * This entry point supplies the arguments, `HOME` (the only environment
 * variable it reads, to locate the per-user configuration file and the run
 * store beside it, and to build the `security` child's environment), the
 * user id, the working directory, the repository root (derived from this
 * file's own location, never from the working directory), the clock, the
 * run-id source and the filesystem adapters. It makes no Git call and starts
 * no Claude Code child.
 *
 * Only `plan` and `credential-check` read the Keychain, and only `plan`
 * reaches the network, each only after every check that needs no credential
 * has passed (plan-command.ts):
 * - the OpenAI key is read once from the Keychain item in `KEYCHAIN_ITEM`
 *   by running `/usr/bin/security` by absolute path, with the section 6
 *   `security` environment (`HOME` only), standard output piped and bounded,
 *   standard error discarded. The value stays in memory as an `OpenAiKey`
 *   and is handed only to the OpenAI transport below; it is never put in an
 *   environment variable, a command line, a log, an artifact or the output;
 * - the transport sends one HTTPS POST to the Responses API per attempt,
 *   to the configuration's `planning.endpoint` (only one of
 *   `RESPONSES_ENDPOINTS`; any other URL is refused unsent), with the
 *   per-call timeout from the operator configuration, no redirect, and a
 *   response body read up to `MAX_RESPONSE_BYTES + 1` bytes.
 * `plan-request` makes no credential lookup and no network call.
 *
 * `validate`, `status`, `show-plan`, `show-round` and `plan-request` write
 * no file and take no lock; `approve`, `approve-round` and `plan` write
 * only through the run store. Phase 1 has no worktree integration, so the
 * changes observer given to `approve-round` reports the worktree as
 * unobservable and every `approve-round` is refused with
 * `changes_unobservable` after its other checks.
 *
 * Exit status, `validate`: 0 valid, 1 invalid content, 2 usage, 3 refused
 * access. `approve` and `approve-round`: 0 recorded, 2 usage, 3 refused,
 * 4 recorded with the final sync unconfirmed, 5 outcome unknown, 6 lock
 * release failed. `status`, `show-plan` and `show-round`: 0 shown, 1 run
 * record inconsistent, 2 usage, 3 refused. `plan-request`: 0 shown, 2 usage,
 * 3 refused. `plan`: 0 probe passed, 2 usage, 3 refused before any
 * outbound attempt, 4 attempted without a recorded plan, 5 the credential
 * search is incomplete, unsaved or found the key (or the outcome is
 * unknown), 6 a plan was recorded but its usage evidence fails.
 * `credential-check`: 0 key looked up and absent, 2 usage, 3 refused (a
 * failed lookup included), 5 incomplete or found.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

import { runApprove } from '../src/orchestrator/approve-cli.ts';
import { runApproveRound } from '../src/orchestrator/approve-round.ts';
import { buildChildEnvironment } from '../src/orchestrator/child-env.ts';
import { isInspectCommand, runInspect } from '../src/orchestrator/inspect-cli.ts';
import { nodeReadOnlyFs } from '../src/orchestrator/note-file.ts';
import {
  interpretKeychainResult,
  KEYCHAIN_COMMAND,
  type CredentialResult,
} from '../src/orchestrator/openai-credential.ts';
import {
  isResponsesEndpoint,
  MAX_RESPONSE_BYTES,
  type TransportOutcome,
} from '../src/orchestrator/openai-plan-adapter.ts';
import { runCredentialCheck, runPlan, runPlanRequest } from '../src/orchestrator/plan-cli.ts';
import type { TransportRequest } from '../src/orchestrator/plan-command.ts';
import { nodeRunStoreFs } from '../src/orchestrator/run-store.ts';
import { CONFIG_RELATIVE_PATH, runValidate } from '../src/orchestrator/validate-cli.ts';

const argv = process.argv.slice(2);
const home = process.env.HOME;
const uid = process.getuid?.() ?? -1;
const cwd = process.cwd();
// `process.argv[1]` is Node's absolute path of this script, so the
// repository root does not depend on the working directory. The approve
// and inspection commands resolve it with `realpath` before comparing.
const repositoryRoot = dirname(dirname(process.argv[1] ?? ''));

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A run id in the ADR form: `YYYYMMDDTHHMMSSZ-` and eight lowercase hex digits. */
const newRunId = (): string => `${now().replace(/[-:]/g, '')}-${randomBytes(4).toString('hex')}`;

/** The Keychain credential source: one `security` run, HOME-only environment. */
function keychainCredentials(): CredentialResult {
  const stateDir = [home ?? '', ...CONFIG_RELATIVE_PATH.slice(0, -1)].join('/');
  const env = buildChildEnvironment('security', { HOME: home }, stateDir);
  if (!env.ok) {
    return { ok: false, code: 'credential_unavailable' };
  }
  const run = spawnSync(KEYCHAIN_COMMAND.file, [...KEYCHAIN_COMMAND.args], {
    env: { ...env.env },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: KEYCHAIN_COMMAND.timeoutMs,
    maxBuffer: KEYCHAIN_COMMAND.maxOutputBytes,
    shell: false,
  });
  return interpretKeychainResult({
    status: run.status,
    stdout: run.stdout instanceof Uint8Array ? run.stdout : undefined,
    failed: run.error !== undefined || run.signal !== null,
  });
}

/** The HTTPS transport: one POST, the per-call timeout, a bounded body. */
async function httpsTransport(request: TransportRequest): Promise<TransportOutcome> {
  // The configuration already allowed it; refuse anything else unsent.
  if (!isResponsesEndpoint(request.url)) {
    return { kind: 'transport_failed' };
  }
  try {
    const response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: new Uint8Array(request.body),
      redirect: 'error',
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (response.body !== null) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        total += value.length;
        chunks.push(value);
        if (total > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          break;
        }
      }
    }
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
    return { kind: 'response', status: response.status, body };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return name === 'TimeoutError' || name === 'AbortError'
      ? { kind: 'timeout' }
      : { kind: 'transport_failed' };
  }
}

async function main(): Promise<{
  readonly exitCode: number;
  readonly stdout: readonly string[];
  readonly stderr: readonly string[];
}> {
  if (argv[0] === 'approve') {
    return runApprove(argv, { home, uid, cwd, fs: nodeRunStoreFs, repositoryRoot, now });
  }
  if (argv[0] === 'approve-round') {
    return runApproveRound(argv, {
      home,
      uid,
      cwd,
      fs: nodeRunStoreFs,
      repositoryRoot,
      now,
      // Phase 1: no worktree integration, so changes are unobservable.
      observeChanges: () => ({ ok: false }),
    });
  }
  if (argv[0] === 'plan-request') {
    return runPlanRequest(argv, { home, uid, cwd, fs: nodeRunStoreFs, repositoryRoot });
  }
  if (argv[0] === 'plan') {
    return runPlan(argv, {
      home,
      uid,
      cwd,
      fs: nodeRunStoreFs,
      repositoryRoot,
      now,
      newRunId,
      credentials: keychainCredentials,
      transport: httpsTransport,
    });
  }
  if (argv[0] === 'credential-check') {
    return runCredentialCheck(argv, {
      home,
      uid,
      cwd,
      fs: nodeRunStoreFs,
      repositoryRoot,
      credentials: keychainCredentials,
    });
  }
  if (isInspectCommand(argv[0])) {
    return runInspect(argv, { home, uid, cwd, fs: nodeRunStoreFs, repositoryRoot });
  }
  return runValidate(argv, { home, uid, cwd, fs: nodeReadOnlyFs });
}

void main().then(
  (result) => {
    for (const line of result.stdout) {
      console.log(line);
    }
    for (const line of result.stderr) {
      console.error(line);
    }
    process.exitCode = result.exitCode;
  },
  () => {
    // Fixed text only: an exception's message may hold paths or values.
    console.error('orchestrate: outcome-unknown');
    process.exitCode = 5;
  },
);
