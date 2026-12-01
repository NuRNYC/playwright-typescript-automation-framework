/**
 * Unit and end-to-end tests for `orchestrate approve` (ADR-0014 section 3,
 * approval command; offline). Every test builds a synthetic `HOME`,
 * configuration, run store, vault and repository root in a fresh temporary
 * directory and removes it afterwards; the operator's real configuration,
 * vault and run store are never touched, and no real approval is made.
 * Edge cases the store cannot be driven into cheaply use an injected fake
 * approval service.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { ApprovalArgs } from './approval-binding.ts';
import {
  APPROVE_LINES,
  APPROVE_USAGE,
  overlaps,
  parseApproveArgs,
  renderReport,
  runApprove,
  type ApproveDeps,
  type ApproveResult,
  type ApproveService,
} from './approve-cli.ts';
import type { ApprovePlanDeps, ApprovePlanReport } from './approve-plan.ts';
import {
  acquireTaskLock,
  createRun,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  releaseTaskLock,
  type RunStoreFs,
  type StoreResult,
} from './run-store.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { validateTaskNote } from './task-note.ts';
import { CONFIG_RELATIVE_PATH, USAGE } from './validate-cli.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'zebra-approval-canary';
const RUN_ID = '20261130T122332Z-3fa9c1d2';
const BASE_COMMIT = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const AT = ['2026-11-30T12:23:32Z', '2026-11-30T12:25:00Z'] as const;
const APPROVED_AT = '2026-11-30T13:00:00Z';
/** The plan fixture from the run-store tests, and its digest. */
const PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Publish the canonical plan.',
  steps: [{ title: 'Publish the plan', detail: 'Write the canonical plan, then record it.' }],
  intended_paths: ['src/orchestrator/run-store.ts'],
  behaviour_change: false,
  acceptance_checks: ['npm run verify passes'],
  open_questions: [],
});
const PLAN_DIGEST = '700377c980aed40d484d8af90e6ce8eddf7d58596154855ef7eea43f42cc0a10';
const OTHER_DIGEST = 'a'.repeat(64);
const NOTE_REL = `tasks/${TASK}.md`;

function noteText(objective = 'Synthetic objective text.'): string {
  return `---
task_id: ${TASK}
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: normal
allowed_paths: []
max_repair_rounds: 2
---

# Objective

${objective}

# Background

Synthetic background text.

# Acceptance criteria

- [ ] Synthetic criterion

# Constraints

Synthetic constraint.

# Human decisions

None.
`;
}

interface World {
  readonly base: string;
  readonly home: string;
  /** The configuration's directory, which is the run-store root. */
  readonly stateDir: string;
  readonly configPath: string;
  readonly vault: string;
  readonly notePath: string;
  readonly repo: string;
}

/** A synthetic HOME with configuration and store root, a vault and a repository root. */
function world(t: TestContext): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-approve-')));
  chmodSync(base, 0o700);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const configPath = join(home, ...CONFIG_RELATIVE_PATH);
  const vault = join(base, 'vault');
  const repo = join(base, 'repo');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  mkdirSync(repo, { mode: 0o700 });
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  writeFileSync(notePath, noteText());
  const w = { base, home, stateDir, configPath, vault, notePath, repo };
  writeConfig(w, { version: 1, vaultRoot: vault, taskFolder: 'tasks' });
  return w;
}

function writeConfig(w: World, config: unknown): void {
  writeFileSync(w.configPath, JSON.stringify(config), { mode: 0o600 });
  chmodSync(w.configPath, 0o600);
}

function value<T>(result: StoreResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

/** Creates a run awaiting plan approval in the world's store. */
function awaitingPlan(w: World): void {
  const store = value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
  const lock = value(acquireTaskLock(store, TASK));
  try {
    const document = taskInputDocumentFor(validateTaskNote(readFileSync(w.notePath)));
    assert.ok(document !== undefined);
    const run = value(
      createRun(
        lock,
        Object.freeze({
          runId: RUN_ID,
          taskId: TASK,
          taskPath: w.notePath,
          taskInputDigest: document.sha256,
          baseCommit: BASE_COMMIT,
          risk: 'normal' as const,
          maxRepairRounds: 2,
        }),
        AT[0],
      ),
    );
    const published = publishPlan(lock, run, PLAN, AT[1]);
    assert.ok(published.ok, JSON.stringify(published));
  } finally {
    value(releaseTaskLock(lock));
  }
}

const runsDir = (w: World): string => join(w.stateDir, 'runs');
const lockPath = (w: World): string => join(runsDir(w), TASK, '.lock');
const eventsPath = (w: World): string => join(runsDir(w), TASK, RUN_ID, 'events.jsonl');
const eventTypes = (w: World): string[] =>
  readFileSync(eventsPath(w), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => (JSON.parse(line) as { type: string }).type);

function argv(overrides: Partial<Record<'task' | 'runId' | 'planDigest', string>> = {}): string[] {
  return [
    'approve',
    '--task',
    overrides.task ?? NOTE_REL,
    '--run-id',
    overrides.runId ?? RUN_ID,
    '--plan-digest',
    overrides.planDigest ?? PLAN_DIGEST,
  ];
}

function deps(w: World, overrides: Partial<ApproveDeps> = {}): ApproveDeps {
  return {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
    now: () => APPROVED_AT,
    ...overrides,
  };
}

/** Asserts that no output line carries a path, identifier or digest. */
function assertNoLeak(result: ApproveResult, w?: World): void {
  const all = [...result.stdout, ...result.stderr].join('\n');
  for (const secret of [RUN_ID, PLAN_DIGEST, OTHER_DIGEST, TASK, 'Error', 'ENOENT']) {
    assert.ok(!all.includes(secret), `output leaks ${secret}`);
  }
  if (w !== undefined) {
    assert.ok(!all.includes(w.base), 'output leaks a path');
  }
}

const refusal = (code: string): ApproveResult => ({
  exitCode: 3,
  stdout: [],
  stderr: [`refused: ${code}`],
});

/** A filesystem adapter that fails the test if touched. */
const untouched: RunStoreFs = new Proxy({} as RunStoreFs, {
  get: () => {
    throw new Error('filesystem touched');
  },
});

// ---------------------------------------------------------------------------
// Syntax
// ---------------------------------------------------------------------------

test('the three flags are accepted once each, in any order', () => {
  const pairs: [string, string][] = [
    ['--task', NOTE_REL],
    ['--run-id', RUN_ID],
    ['--plan-digest', PLAN_DIGEST],
  ];
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  for (const order of orders) {
    const tokens = ['approve', ...order.flatMap((i) => pairs[i] ?? [])];
    assert.deepEqual(
      parseApproveArgs(tokens),
      { task: NOTE_REL, runId: RUN_ID, planDigest: PLAN_DIGEST },
      tokens.join(' '),
    );
  }
});

test('usage errors are found before any file access and never echo input', () => {
  const cases: string[][] = [
    [],
    ['approve'],
    argv().slice(0, 5),
    argv().slice(0, 6),
    [...argv(), 'extra'],
    [...argv(), '--task', NOTE_REL],
    ['approve', '--task', NOTE_REL, '--task', NOTE_REL, '--run-id', RUN_ID],
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST, '--x'],
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, '--digest', PLAN_DIGEST],
    ['approve', `--task=${NOTE_REL}`, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST, 'x'],
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, PLAN_DIGEST, '--plan-digest'],
    ['approve', '--TASK', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST],
    ['approve', '--t', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST],
    ['approve', 'constructor', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST],
    argv({ task: '' }),
    argv({ runId: '' }),
    argv({ planDigest: '' }),
    argv({ task: '--help' }),
    argv({ runId: '-x' }),
    ['validate', '--task', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', PLAN_DIGEST],
  ];
  for (const tokens of cases) {
    const result = runApprove(tokens, {
      home: undefined,
      uid: UID,
      cwd: '/c',
      fs: untouched,
      repositoryRoot: '/r',
      now: () => assert.fail('clock read'),
      approve: () => assert.fail('service called'),
    });
    assert.deepEqual(
      result,
      { exitCode: 2, stdout: [], stderr: [APPROVE_USAGE] },
      JSON.stringify(tokens),
    );
    assertNoLeak(result);
  }
});

test('malformed values are refused by the service argument check before any file access', () => {
  const cases: [string[], string][] = [
    [argv({ task: 'tasks/../x.md' }), 'malformed_task_path'],
    [argv({ task: 'tasks/x.txt' }), 'malformed_task_path'],
    [argv({ task: 'tasks//x.md' }), 'malformed_task_path'],
    [argv({ runId: '20261130T122332Z-3FA9C1D2' }), 'malformed_run_id'],
    [argv({ runId: 'run' }), 'malformed_run_id'],
    [argv({ planDigest: PLAN_DIGEST.slice(0, 63) }), 'malformed_plan_digest'],
    [argv({ planDigest: `${PLAN_DIGEST}0` }), 'malformed_plan_digest'],
    [argv({ planDigest: PLAN_DIGEST.toUpperCase() }), 'malformed_plan_digest'],
    [argv({ planDigest: `sha256:${PLAN_DIGEST}` }), 'malformed_plan_digest'],
    [argv({ planDigest: ` ${PLAN_DIGEST}` }), 'malformed_plan_digest'],
    [argv({ planDigest: `${PLAN_DIGEST} ` }), 'malformed_plan_digest'],
    [argv({ planDigest: `${PLAN_DIGEST.slice(0, 63)}g` }), 'malformed_plan_digest'],
  ];
  for (const [tokens, code] of cases) {
    const result = runApprove(tokens, {
      home: undefined,
      uid: UID,
      cwd: '/c',
      fs: untouched,
      repositoryRoot: '/r',
      now: () => assert.fail('clock read'),
      approve: () => assert.fail('service called'),
    });
    assert.deepEqual(result, refusal(code), JSON.stringify(tokens));
    assertNoLeak(result);
  }
});

// ---------------------------------------------------------------------------
// Configuration and store root
// ---------------------------------------------------------------------------

test('a missing or unsafe HOME or configuration is refused and nothing is created', (t) => {
  const w = world(t);
  awaitingPlan(w);
  const service: ApproveService = () => assert.fail('service called');
  assert.deepEqual(
    runApprove(argv(), deps(w, { home: undefined, approve: service })),
    refusal('home-invalid'),
  );
  assert.deepEqual(
    runApprove(argv(), deps(w, { home: 'relative/home', approve: service })),
    refusal('home-invalid'),
  );

  chmodSync(w.configPath, 0o644);
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('config-permissions'),
  );
  chmodSync(w.configPath, 0o600);

  writeFileSync(w.configPath, '{"version":1}');
  assert.deepEqual(runApprove(argv(), deps(w, { approve: service })), refusal('config-invalid'));

  rmSync(w.configPath);
  const missing = runApprove(argv(), deps(w, { approve: service }));
  assert.deepEqual(missing, refusal('config-missing'));
  assertNoLeak(missing, w);
  assert.equal(existsSync(lockPath(w)), false);
});

test('a missing or unsafe store root is refused before the service runs', (t) => {
  const w = world(t);
  const service: ApproveService = () => assert.fail('service called');

  // Readable by group and others: the configuration reader accepts it, the
  // store does not.
  chmodSync(w.stateDir, 0o755);
  const loose = runApprove(argv(), deps(w, { approve: service }));
  assert.deepEqual(loose, refusal('run-store-invalid'));
  assertNoLeak(loose, w);
  assert.equal(existsSync(runsDir(w)), false, 'nothing is created');
  chmodSync(w.stateDir, 0o700);

  // A symlinked state directory is refused by the configuration reader.
  const real = join(w.base, 'real-state');
  rmSync(w.stateDir, { recursive: true });
  mkdirSync(real, { mode: 0o700 });
  symlinkSync(real, w.stateDir);
  writeFileSync(join(real, 'config.json'), '{}', { mode: 0o600 });
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('config-dir-invalid'),
  );
  assert.equal(existsSync(join(real, 'runs')), false);
});

test('store and vault roots may not overlap in either direction, after resolution', (t) => {
  const w = world(t);
  const service: ApproveService = () => assert.fail('service called');
  const tasks = (vaultRoot: string): void => {
    mkdirSync(join(vaultRoot, 'tasks'), { recursive: true, mode: 0o700 });
    writeConfig(w, { version: 1, vaultRoot, taskFolder: 'tasks' });
  };

  // The vault contains the store root.
  tasks(w.home);
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('run-store-overlaps-vault'),
  );
  // The vault is the store root.
  tasks(w.stateDir);
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('run-store-overlaps-vault'),
  );
  // The store root contains the vault.
  tasks(join(w.stateDir, 'vault'));
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('run-store-overlaps-vault'),
  );
  // A vault path that resolves through a symlink to an ancestor of the store.
  const link = join(w.base, 'vault-link');
  symlinkSync(w.home, link);
  writeConfig(w, { version: 1, vaultRoot: link, taskFolder: 'tasks' });
  const resolved = runApprove(argv(), deps(w, { approve: service }));
  assert.deepEqual(resolved, refusal('run-store-overlaps-vault'));
  assertNoLeak(resolved, w);
  // A vault root that does not resolve.
  writeConfig(w, { version: 1, vaultRoot: join(w.base, 'absent'), taskFolder: 'tasks' });
  assert.deepEqual(
    runApprove(argv(), deps(w, { approve: service })),
    refusal('vault-root-invalid'),
  );
  assert.equal(existsSync(runsDir(w)), false, 'nothing is created');
});

test('store and repository roots may not overlap in either direction, after resolution', (t) => {
  const w = world(t);
  const service: ApproveService = () => assert.fail('service called');
  const repoLink = join(w.base, 'repo-link');
  symlinkSync(w.stateDir, repoLink);
  const inside = join(w.stateDir, 'checkout');
  mkdirSync(inside, { mode: 0o700 });
  for (const repositoryRoot of [w.home, w.stateDir, inside, repoLink]) {
    const result = runApprove(argv(), deps(w, { repositoryRoot, approve: service }));
    assert.deepEqual(result, refusal('run-store-overlaps-repository'), repositoryRoot);
    assertNoLeak(result, w);
  }
  for (const repositoryRoot of ['', '.', 'repo', join(w.base, 'absent')]) {
    assert.deepEqual(
      runApprove(argv(), deps(w, { repositoryRoot, approve: service })),
      refusal('repository-root-invalid'),
      repositoryRoot,
    );
  }
  assert.equal(existsSync(runsDir(w)), false, 'nothing is created');
});

test('overlap compares whole components', () => {
  assert.equal(overlaps('/a/b', '/a/b'), true);
  assert.equal(overlaps('/a/b', '/a/b/c'), true);
  assert.equal(overlaps('/a/b/c', '/a/b'), true);
  assert.equal(overlaps('/a/b', '/a/bc'), false);
  assert.equal(overlaps('/a/bc', '/a/b'), false);
  assert.equal(overlaps('/a/b', '/a/c'), false);
  assert.equal(overlaps('/', '/a'), true);
});

// ---------------------------------------------------------------------------
// The merged approval service, in temporary fixtures
// ---------------------------------------------------------------------------

test('the service receives the configuration, the opened store and the checked arguments', (t) => {
  const w = world(t);
  let seen: { args: ApprovalArgs; deps: ApprovePlanDeps } | undefined;
  const result = runApprove(
    ['approve', '--plan-digest', PLAN_DIGEST, '--task', NOTE_REL, '--run-id', RUN_ID],
    deps(w, {
      approve: (a, d) => {
        seen = { args: a, deps: d };
        return { outcome: { kind: 'refused', code: 'unknown_run' }, release: { kind: 'released' } };
      },
    }),
  );
  assert.deepEqual(result, refusal('unknown_run'));
  assert.ok(seen !== undefined);
  assert.deepEqual(seen.args, { task: NOTE_REL, runId: RUN_ID, planDigest: PLAN_DIGEST });
  assert.deepEqual(seen.deps.config, { vaultRoot: w.vault, taskFolder: 'tasks' });
  assert.equal(seen.deps.cwd, w.vault);
  assert.equal(seen.deps.uid, UID);
  assert.equal(seen.deps.fs, nodeRunStoreFs);
  assert.equal(seen.deps.store.kind, 'run-store');
});

test('a pending plan approval is recorded once; a repeat is refused', (t) => {
  const w = world(t);
  awaitingPlan(w);
  const ok = runApprove(argv(), deps(w));
  assert.deepEqual(ok, { exitCode: 0, stdout: [APPROVE_LINES.recorded], stderr: [] });
  assertNoLeak(ok, w);
  assert.deepEqual(eventTypes(w), ['run_created', 'plan_ready', 'plan_approved']);
  assert.equal(existsSync(lockPath(w)), false, 'the lock is released');

  const again = runApprove(argv(), deps(w));
  assert.deepEqual(again, refusal('no_pending_approval'));
  assert.deepEqual(eventTypes(w), ['run_created', 'plan_ready', 'plan_approved']);
});

test('refusals from the service write nothing', (t) => {
  const w = world(t);
  awaitingPlan(w);
  const before = readFileSync(eventsPath(w));

  assert.deepEqual(
    runApprove(argv({ planDigest: OTHER_DIGEST }), deps(w)),
    refusal('plan_digest_mismatch'),
  );
  assert.deepEqual(
    runApprove(argv({ runId: '20261201T080000Z-0badc0de' }), deps(w)),
    refusal('unknown_run'),
  );
  assert.deepEqual(runApprove(argv({ task: 'tasks/absent.md' }), deps(w)), refusal('note-missing'));

  // Stale evidence: the note changed after the plan was recorded.
  const original = readFileSync(w.notePath);
  writeFileSync(w.notePath, noteText('A changed objective.'));
  const stale = runApprove(argv(), deps(w));
  assert.deepEqual(stale, refusal('task_input_stale'));
  assertNoLeak(stale, w);
  writeFileSync(w.notePath, original);

  // A lock already held (a live or crashed holder).
  const store = value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
  const held = value(acquireTaskLock(store, TASK));
  assert.deepEqual(runApprove(argv(), deps(w)), refusal('task_locked'));
  value(releaseTaskLock(held));

  assert.deepEqual(readFileSync(eventsPath(w)), before);
  assert.equal(existsSync(lockPath(w)), false);
});

test('a refused lock release after a recorded approval reports both outcomes (exit 6)', (t) => {
  const w = world(t);
  awaitingPlan(w);
  const fs: RunStoreFs = {
    ...nodeRunStoreFs,
    unlink: (path) => {
      if (basename(path) === '.lock') {
        throw new Error(`simulated failure at ${path}`);
      }
      nodeRunStoreFs.unlink(path);
    },
  };
  const result = runApprove(argv(), deps(w, { fs }));
  assert.deepEqual(result, {
    exitCode: 6,
    stdout: [APPROVE_LINES.recorded],
    stderr: ['lock-release-failed: write_failed'],
  });
  assertNoLeak(result, w);
  assert.deepEqual(eventTypes(w), ['run_created', 'plan_ready', 'plan_approved']);
  assert.equal(existsSync(lockPath(w)), true, 'the lock file stays for a human');
});

test('a lock lost under the service is refused, and its release failure reported', (t) => {
  const w = world(t);
  awaitingPlan(w);
  const before = readFileSync(eventsPath(w));
  let removed = false;
  const fs: RunStoreFs = {
    ...nodeRunStoreFs,
    readDirectory: (path, max) => {
      // Another process removes the lock file while the runs are listed.
      if (!removed) {
        removed = true;
        rmSync(lockPath(w));
      }
      return nodeRunStoreFs.readDirectory(path, max);
    },
  };
  const result = runApprove(argv(), deps(w, { fs }));
  assert.equal(removed, true);
  assert.deepEqual(result, {
    exitCode: 6,
    stdout: [],
    stderr: ['refused: lock_lost', 'lock-release-failed: lock_lost'],
  });
  assertNoLeak(result, w);
  assert.deepEqual(readFileSync(eventsPath(w)), before);
});

test('an exception from the service is an unknown outcome (exit 5)', (t) => {
  const w = world(t);
  const result = runApprove(
    argv(),
    deps(w, {
      approve: () => {
        throw new Error(`boom at ${w.base} for ${RUN_ID}`);
      },
    }),
  );
  assert.deepEqual(result, { exitCode: 5, stdout: [], stderr: [APPROVE_LINES.unknown] });
  assertNoLeak(result, w);
});

// ---------------------------------------------------------------------------
// Outcome mapping
// ---------------------------------------------------------------------------

test('every outcome maps to fixed output with the documented precedence', () => {
  const released = { kind: 'released' } as const;
  const notAcquired = { kind: 'not_acquired' } as const;
  const lost = { kind: 'release_failed', refusal: { ok: false, code: 'lock_lost' } } as const;
  // The run and binding are opaque to the renderer; it must never print them.
  const run = { canary: RUN_ID } as never;
  const binding = { runId: RUN_ID, planDigest: PLAN_DIGEST } as never;
  const cases: [ApprovePlanReport, ApproveResult][] = [
    [
      { outcome: { kind: 'approved', run, binding }, release: released },
      { exitCode: 0, stdout: [APPROVE_LINES.recorded], stderr: [] },
    ],
    [
      { outcome: { kind: 'recorded_sync_unconfirmed', run, binding }, release: released },
      { exitCode: 4, stdout: [APPROVE_LINES.syncUnconfirmed], stderr: [] },
    ],
    [
      { outcome: { kind: 'append_unsettled', code: 'outcome_unknown' }, release: released },
      { exitCode: 5, stdout: [], stderr: [APPROVE_LINES.unknown] },
    ],
    [
      { outcome: { kind: 'append_unsettled', code: 'not_recorded' }, release: released },
      refusal('not_recorded'),
    ],
    [
      { outcome: { kind: 'append_unsettled', code: 'anchor_moved' }, release: released },
      refusal('anchor_moved'),
    ],
    [
      { outcome: { kind: 'refused', code: 'task_input_stale' }, release: released },
      refusal('task_input_stale'),
    ],
    [
      { outcome: { kind: 'note_refused', code: 'note_changed' }, release: released },
      refusal('note_changed'),
    ],
    [
      {
        outcome: { kind: 'plan_file_refused', code: 'plan_file_unsafe', reason: 'permissions' },
        release: released,
      },
      refusal('plan_file_unsafe'),
    ],
    [
      { outcome: { kind: 'enumeration_refused', code: 'too_many_entries' }, release: released },
      refusal('too_many_entries'),
    ],
    // Lock loss reported by the store.
    [
      {
        outcome: { kind: 'store_refused', refusal: { ok: false, code: 'lock_lost' } },
        release: released,
      },
      refusal('lock_lost'),
    ],
    [
      {
        outcome: {
          kind: 'store_refused',
          refusal: { ok: false, code: 'run_record_inconsistent', reason: 'stale_temp_file' },
        },
        release: released,
      },
      refusal('run_record_inconsistent'),
    ],
    [
      {
        outcome: { kind: 'store_refused', refusal: { ok: false, code: 'task_locked' } },
        release: notAcquired,
      },
      refusal('task_locked'),
    ],
    // Release failures: 6, both outcomes reported, unless the outcome is unknown.
    [
      { outcome: { kind: 'approved', run, binding }, release: lost },
      {
        exitCode: 6,
        stdout: [APPROVE_LINES.recorded],
        stderr: ['lock-release-failed: lock_lost'],
      },
    ],
    [
      { outcome: { kind: 'recorded_sync_unconfirmed', run, binding }, release: lost },
      {
        exitCode: 6,
        stdout: [APPROVE_LINES.syncUnconfirmed],
        stderr: ['lock-release-failed: lock_lost'],
      },
    ],
    [
      { outcome: { kind: 'refused', code: 'no_pending_approval' }, release: lost },
      {
        exitCode: 6,
        stdout: [],
        stderr: ['refused: no_pending_approval', 'lock-release-failed: lock_lost'],
      },
    ],
    [
      { outcome: { kind: 'append_unsettled', code: 'outcome_unknown' }, release: lost },
      {
        exitCode: 5,
        stdout: [],
        stderr: [APPROVE_LINES.unknown, 'lock-release-failed: lock_lost'],
      },
    ],
  ];
  for (const [report, expected] of cases) {
    const result = renderReport(report);
    assert.deepEqual(result, expected, JSON.stringify(report.outcome));
    assertNoLeak(result);
  }
});

// ---------------------------------------------------------------------------
// The actual CLI
// ---------------------------------------------------------------------------

const REPO_ROOT = process.cwd();
const ENTRY = join(REPO_ROOT, 'scripts', 'orchestrate.ts');

function cli(args: readonly string[], home: string, cwd: string): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', ENTRY, ...args],
    { cwd, encoding: 'utf8', env: { HOME: home } },
  );
}

test('the actual CLI dispatches approve from any working directory', (t) => {
  const w = world(t);
  awaitingPlan(w);

  const usage = cli(['approve', '--task', NOTE_REL], w.home, w.vault);
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, '');
  assert.equal(usage.stderr, `${APPROVE_USAGE}\n`);

  const mismatch = cli(argv({ planDigest: OTHER_DIGEST }), w.home, w.vault);
  assert.equal(mismatch.status, 3);
  assert.equal(mismatch.stdout, '');
  assert.equal(mismatch.stderr, 'refused: plan_digest_mismatch\n');

  // Relative task path from the vault; the repository root comes from the
  // entry point, not from this working directory.
  const ok = cli(argv(), w.home, w.vault);
  assert.equal(ok.status, 0, String(ok.stderr));
  assert.equal(ok.stdout, `${APPROVE_LINES.recorded}\n`);
  assert.equal(ok.stderr, '');
  assert.deepEqual(eventTypes(w), ['run_created', 'plan_ready', 'plan_approved']);
  assert.equal(existsSync(lockPath(w)), false);
  const approved = JSON.parse(
    readFileSync(eventsPath(w), 'utf8').trimEnd().split('\n').at(-1) ?? '',
  ) as { at: string };
  assert.match(approved.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

  // `validate` keeps its own usage line for anything that is not `approve`,
  // `approve-round` or an inspection command (`status`, `show-plan` and
  // `show-round`, inspect-cli.ts); `resume` is not implemented.
  const other = cli(['resume'], w.home, w.vault);
  assert.equal(other.status, 2);
  assert.equal(other.stderr, `${USAGE}\n`);
});
