/**
 * Unit and entry-point tests for `orchestrate status` and `orchestrate
 * show-plan` (ADR-0014 sections 3 and 12; offline, read-only inspection).
 * Every test builds a synthetic `HOME`, configuration, run store, vault and
 * repository root in a fresh temporary directory and removes it afterwards;
 * the operator's real configuration, vault and run store are never touched.
 * Valid records are made through the real store writer; damaged ones are
 * edited by hand afterwards, or built with the pure encoder where the writer
 * cannot produce them.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runApprove } from './approve-cli.ts';
import {
  INSPECT_LINES,
  SHOW_PLAN_USAGE,
  STATUS_USAGE,
  escape,
  parseInspectArgs,
  runInspect,
  textLines,
  type InspectDeps,
  type InspectResult,
} from './inspect-cli.ts';
import { encodeNext, type VerifiedRun } from './run-record.ts';
import {
  TASK_RUN_LIMITS,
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
const TASK = 'zebra-inspect-canary';
const OTHER_TASK = 'okapi-inspect-canary';
const RUN_ID = '20261130T140000Z-3fa9c1d2';
const RUN_2 = '20261130T150000Z-0b1c2d3e';
const MISSING_RUN = '20261130T160000Z-ffffffff';
const BASE_COMMIT = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const AT = ['2026-11-30T14:00:00Z', '2026-11-30T14:05:00Z', '2026-11-30T14:10:00Z'] as const;
const SUMMARY = 'Inspect the synthetic canary plan.';
const PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: SUMMARY,
  steps: [{ title: 'Read the record', detail: 'First line.\nSecond line with a \\ backslash.' }],
  intended_paths: ['src/orchestrator/inspect-cli.ts'],
  behaviour_change: false,
  acceptance_checks: ['npm run verify passes'],
  open_questions: [],
});
const NOTE_REL = `tasks/${TASK}.md`;

function noteText(taskId = TASK): string {
  return `---
task_id: ${taskId}
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: normal
allowed_paths: []
max_repair_rounds: 2
---

# Objective

Synthetic objective text.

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
  readonly stateDir: string;
  readonly vault: string;
  readonly notePath: string;
  readonly repo: string;
}

function world(t: TestContext): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-inspect-')));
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
  writeFileSync(notePath, noteText());
  writeFileSync(join(vault, 'tasks', `${OTHER_TASK}.md`), noteText(OTHER_TASK));
  writeFileSync(
    join(home, ...CONFIG_RELATIVE_PATH),
    JSON.stringify({ version: 1, vaultRoot: vault, taskFolder: 'tasks' }),
    { mode: 0o600 },
  );
  return { base, home, stateDir, vault, notePath, repo };
}

function value<T>(result: StoreResult<T>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Creates a run through the real writer; with `plan`, publishes it too. */
function makeRun(
  w: World,
  options: { taskId?: string; runId?: string; plan?: boolean } = {},
): VerifiedRun {
  const taskId = options.taskId ?? TASK;
  const runId = options.runId ?? RUN_ID;
  const store = value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
  const lock = value(acquireTaskLock(store, taskId));
  try {
    const notePath = join(w.vault, 'tasks', `${taskId}.md`);
    const document = taskInputDocumentFor(validateTaskNote(readFileSync(notePath)));
    assert.ok(document !== undefined);
    let run = value(
      createRun(
        lock,
        Object.freeze({
          runId,
          taskId,
          taskPath: notePath,
          taskInputDigest: document.sha256,
          baseCommit: BASE_COMMIT,
          risk: 'normal' as const,
          maxRepairRounds: 2,
        }),
        AT[0],
      ),
    );
    if (options.plan !== false) {
      const published = publishPlan(lock, run, PLAN, AT[1]);
      assert.ok(published.ok, JSON.stringify(published));
      run = published.value.run;
    }
    return run;
  } finally {
    value(releaseTaskLock(lock));
  }
}

/**
 * Records `plan_ready` for `bytes` by hand, with the pure encoder: the only
 * way to give the record a digest of bytes the writer would never publish.
 */
function recordPlanBytesByHand(w: World, run: VerifiedRun, bytes: Uint8Array): void {
  const encoded = encodeNext(run, { type: 'plan_ready', planDigest: sha256(bytes) }, AT[1]);
  assert.ok(encoded.ok, JSON.stringify(encoded));
  const dir = runDir(w, run.genesis.taskId, run.genesis.runId);
  appendFileSync(join(dir, 'events.jsonl'), encoded.line);
  writeFileSync(join(dir, 'state.json'), encoded.state);
  writeFileSync(join(dir, 'plan.canonical.json'), bytes, { mode: 0o600 });
  chmodSync(join(dir, 'plan.canonical.json'), 0o600);
}

const runsDir = (w: World): string => join(w.stateDir, 'runs');
const taskDir = (w: World, taskId = TASK): string => join(runsDir(w), taskId);
const runDir = (w: World, taskId = TASK, runId = RUN_ID): string => join(taskDir(w, taskId), runId);
const planPath = (w: World, taskId = TASK, runId = RUN_ID): string =>
  join(runDir(w, taskId, runId), 'plan.canonical.json');

function deps(w: World, overrides: Partial<InspectDeps> = {}): InspectDeps {
  return {
    home: w.home,
    uid: UID,
    cwd: w.vault,
    fs: nodeRunStoreFs,
    repositoryRoot: w.repo,
    ...overrides,
  };
}

const statusRun = (runId = RUN_ID): string[] => ['status', '--run-id', runId];
const statusTask = (task = NOTE_REL): string[] => ['status', '--task', task];
const showPlan = (runId = RUN_ID): string[] => ['show-plan', '--run-id', runId];

const refusal = (line: string): InspectResult => ({ exitCode: 3, stdout: [], stderr: [line] });
const inconsistent = (reason: string): InspectResult => ({
  exitCode: 1,
  stdout: [],
  stderr: [`inconsistent: ${reason}`],
});

/** No path, plan text or exception text in any output line. */
function assertNoLeak(result: InspectResult, w: World): void {
  const all = [...result.stdout, ...result.stderr].join('\n');
  for (const secret of [w.base, 'Error', 'ENOENT', 'events.jsonl', 'plan.canonical.json']) {
    assert.ok(!all.includes(secret), `output leaks ${secret}`);
  }
}

/** A refusal prints no plan content anywhere. */
function assertNoPlan(result: InspectResult): void {
  const all = [...result.stdout, ...result.stderr].join('\n');
  assert.deepEqual(result.stdout, []);
  for (const text of [SUMMARY, 'Read the record', INSPECT_LINES.planBegin]) {
    assert.ok(!all.includes(text), 'refusal shows plan content');
  }
}

/** A filesystem adapter that fails the test if touched. */
const untouched: RunStoreFs = new Proxy({} as RunStoreFs, {
  get: () => {
    throw new Error('filesystem touched');
  },
});

const WRITE_METHODS = [
  'mkdir',
  'openNew',
  'openAppend',
  'openDirectory',
  'fchmod',
  'write',
  'fsync',
  'rename',
  'unlink',
] as const satisfies readonly (keyof RunStoreFs)[];

/**
 * The real adapter with every write-capable method replaced by one that
 * records its name and throws, plus optional hooks around reads.
 */
function guardedFs(
  calls: string[],
  hooks: Partial<Pick<RunStoreFs, 'open' | 'lstat' | 'readDirectory'>> = {},
): RunStoreFs {
  const fs: Record<string, unknown> = { ...nodeRunStoreFs, ...hooks };
  for (const name of WRITE_METHODS) {
    fs[name] = () => {
      calls.push(name);
      throw new Error('write attempted');
    };
  }
  return fs as unknown as RunStoreFs;
}

/** Path, type, mode, size, inode, link count, mtime and content hash of every entry. */
function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    const st = lstatSync(path, { bigint: true });
    const kind = st.isDirectory() ? 'd' : st.isSymbolicLink() ? 'l' : st.isFile() ? 'f' : 'o';
    const hash = st.isFile() ? sha256(readFileSync(path)) : '';
    out.push(
      [path, kind, st.mode, st.size, st.ino, st.nlink, st.mtimeNs, st.ctimeNs, hash].join(' '),
    );
    if (st.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        walk(join(path, name));
      }
    }
  };
  walk(root);
  return out;
}

// ---------------------------------------------------------------------------
// Syntax: before any file access
// ---------------------------------------------------------------------------

test('only the three ADR forms parse', () => {
  assert.deepEqual(parseInspectArgs(statusRun()), {
    command: 'status',
    selector: 'run',
    runId: RUN_ID,
  });
  assert.deepEqual(parseInspectArgs(statusTask()), {
    command: 'status',
    selector: 'task',
    task: NOTE_REL,
  });
  assert.deepEqual(parseInspectArgs(showPlan()), {
    command: 'show-plan',
    selector: 'run',
    runId: RUN_ID,
  });
  for (const argv of [
    ['status'],
    ['status', '--run-id'],
    ['status', '--run-id', ''],
    ['status', '--run-id', '--task'],
    ['status', '--run-id', RUN_ID, '--task', NOTE_REL],
    ['status', '--task', NOTE_REL, '--run-id', RUN_ID],
    ['status', '--run-id=' + RUN_ID],
    ['status', '--plan-digest', 'a'.repeat(64)],
    ['show-plan', '--task', NOTE_REL],
    ['show-plan', '--run-id'],
    ['show-plan', '--run-id', RUN_ID, '--task', NOTE_REL],
    ['show-round', '--run-id', RUN_ID],
  ]) {
    assert.equal(parseInspectArgs(argv), undefined, argv.join(' '));
  }
});

test('usage, a malformed run id and a bad note path are refused before any file access', () => {
  const d = { home: '/nowhere', uid: UID, cwd: '/', fs: untouched, repositoryRoot: '/' };
  assert.deepEqual(runInspect(['status'], d), {
    exitCode: 2,
    stdout: [],
    stderr: [STATUS_USAGE],
  });
  assert.deepEqual(runInspect(['show-plan', '--task', NOTE_REL], d), {
    exitCode: 2,
    stdout: [],
    stderr: [SHOW_PLAN_USAGE],
  });
  for (const bad of [
    '20261130T140000Z-3FA9C1D2',
    '20261130T140000Z-3fa9c1d',
    '../20261130T140000Z-3fa9c1d2',
    'x/y',
    '.',
    '..',
    '20261130T140000Z-3fa9c1d2\0',
    `${RUN_ID}/`,
  ]) {
    for (const argv of [statusRun(bad), showPlan(bad)]) {
      const result = runInspect(argv, d);
      assert.deepEqual(result, refusal('refused: malformed_run_id'), bad);
      assert.ok(!result.stderr.join('').includes(bad));
    }
  }
  assert.deepEqual(runInspect(statusTask('tasks/../x.md'), d), refusal('refused: dot-segment'));
  assert.deepEqual(runInspect(statusTask('tasks/x.txt'), d), refusal('refused: not-md'));
  assert.deepEqual(runInspect(statusTask('tasks//x.md'), d), refusal('refused: empty-segment'));
  assert.deepEqual(runInspect(statusTask('tasks/x\0.md'), d), refusal('refused: nul-character'));
});

// ---------------------------------------------------------------------------
// Configuration, store root and overlaps
// ---------------------------------------------------------------------------

test('HOME, configuration, store root and overlap checks match approve', (t) => {
  const w = world(t);
  makeRun(w);
  assert.deepEqual(
    runInspect(statusRun(), deps(w, { home: undefined })),
    refusal('refused: home-invalid'),
  );
  chmodSync(w.stateDir, 0o755);
  assert.deepEqual(runInspect(statusRun(), deps(w)), refusal('refused: run-store-invalid'));
  chmodSync(w.stateDir, 0o700);

  // The repository root inside the store root, and the store inside it.
  const inside = join(w.stateDir, 'repo-inside');
  mkdirSync(inside, { mode: 0o700 });
  assert.deepEqual(
    runInspect(showPlan(), deps(w, { repositoryRoot: inside })),
    refusal('refused: run-store-overlaps-repository'),
  );
  rmSync(inside, { recursive: true });
  assert.deepEqual(
    runInspect(statusTask(), deps(w, { repositoryRoot: w.home })),
    refusal('refused: run-store-overlaps-repository'),
  );
  assert.deepEqual(
    runInspect(statusRun(), deps(w, { repositoryRoot: join(w.base, 'missing') })),
    refusal('refused: repository-root-invalid'),
  );

  // A vault that resolves onto the store root.
  writeFileSync(
    join(w.home, ...CONFIG_RELATIVE_PATH),
    JSON.stringify({ version: 1, vaultRoot: w.home, taskFolder: 'tasks' }),
    { mode: 0o600 },
  );
  assert.deepEqual(runInspect(statusRun(), deps(w)), refusal('refused: run-store-overlaps-vault'));
});

test('a missing store directory is refused and never created', (t) => {
  const w = world(t);
  rmSync(w.stateDir, { recursive: true });
  for (const argv of [statusRun(), statusTask(), showPlan()]) {
    assert.deepEqual(runInspect(argv, deps(w)), refusal('refused: config-missing'));
  }
  assert.equal(existsSync(w.stateDir), false);
});

// ---------------------------------------------------------------------------
// status --run-id
// ---------------------------------------------------------------------------

test('status --run-id prints fixed lifecycle fields and safe identifiers only', (t) => {
  const w = world(t);
  const run = makeRun(w);
  const result = runInspect(statusRun(), deps(w));
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: [
      INSPECT_LINES.snapshot,
      `task_id: ${TASK}`,
      `run_id: ${RUN_ID}`,
      'state: awaiting_plan_approval',
      'round: 0',
      'risk: normal',
      'max_repair_rounds: 2',
      'events: 2',
      `plan_digest: ${run.planDigest ?? ''}`,
      'approved: no',
    ],
    stderr: [],
  });
  assertNoLeak(result, w);
  assert.ok(!result.stdout.join('\n').includes(SUMMARY));
  assert.ok(!result.stdout.join('\n').includes('Synthetic objective'));
});

test('status --run-id: a run with no plan, and an approved run', (t) => {
  const w = world(t);
  makeRun(w, { plan: false });
  const planning = runInspect(statusRun(), deps(w));
  assert.equal(planning.exitCode, 0);
  assert.ok(planning.stdout.includes('state: planning'));
  assert.ok(planning.stdout.includes('plan_digest: none'));

  const w2 = world(t);
  const run = makeRun(w2);
  const approved = runApprove(
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', run.planDigest ?? ''],
    { ...deps(w2), now: () => AT[2] },
  );
  assert.equal(approved.exitCode, 0, approved.stderr.join());
  const after = runInspect(statusRun(), deps(w2));
  assert.ok(after.stdout.includes('state: plan_approved'));
  assert.ok(after.stdout.includes('approved: yes'));
  assert.ok(after.stdout.includes('events: 3'));
});

test('status --run-id: missing and duplicate ids are refused', (t) => {
  const w = world(t);
  // No runs directory at all.
  assert.deepEqual(runInspect(statusRun(), deps(w)), refusal('refused: run_missing'));
  makeRun(w);
  assert.deepEqual(runInspect(statusRun(MISSING_RUN), deps(w)), refusal('refused: run_missing'));
  assert.deepEqual(runInspect(showPlan(MISSING_RUN), deps(w)), refusal('refused: run_missing'));

  // The same run id under a second task.
  makeRun(w, { taskId: OTHER_TASK });
  for (const argv of [statusRun(), showPlan()]) {
    const result = runInspect(argv, deps(w));
    assert.deepEqual(result, refusal('refused: ambiguous_run'));
    assertNoPlan(result);
    assertNoLeak(result, w);
  }
  // Each task still shows its own run.
  assert.equal(runInspect(statusTask(), deps(w)).exitCode, 0);
});

test('status --run-id: locating is bounded and refuses unsafe or unexpected entries', (t) => {
  const w = world(t);
  makeRun(w);

  // At most TASK_RUN_LIMITS.maxEntries task names; one more is refused, and
  // the listing stops after max + 1 names.
  const extra: string[] = [];
  for (let i = 0; i < TASK_RUN_LIMITS.maxEntries; i += 1) {
    const dir = join(runsDir(w), `filler-${String(i)}`);
    mkdirSync(dir, { mode: 0o700 });
    extra.push(dir);
  }
  const listed: number[] = [];
  const calls: string[] = [];
  const counting = guardedFs(calls, {
    readDirectory: (path, max) => {
      const names = nodeRunStoreFs.readDirectory(path, max);
      listed.push(names.length);
      assert.equal(max, TASK_RUN_LIMITS.maxEntries);
      return names;
    },
  });
  const tooMany = runInspect(statusRun(), deps(w, { fs: counting }));
  assert.deepEqual(tooMany, refusal('refused: too_many_entries'));
  assert.deepEqual(listed, [TASK_RUN_LIMITS.maxEntries + 1]);
  assert.deepEqual(calls, []);
  // Exactly at the bound is fine.
  rmSync(extra[0] ?? '', { recursive: true });
  assert.equal(runInspect(statusRun(), deps(w)).exitCode, 0);
  for (const dir of extra) {
    rmSync(dir, { recursive: true, force: true });
  }

  // A name that is not a task id.
  mkdirSync(join(runsDir(w), 'Not_A_Task'), { mode: 0o700 });
  assert.deepEqual(runInspect(statusRun(), deps(w)), refusal('refused: unexpected_entry'));
  rmSync(join(runsDir(w), 'Not_A_Task'), { recursive: true });

  // A task entry that is a symlink, or group-readable, is never followed.
  const elsewhere = join(w.base, 'elsewhere');
  mkdirSync(join(elsewhere, RUN_ID), { recursive: true, mode: 0o700 });
  symlinkSync(elsewhere, join(runsDir(w), 'linked-task'));
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('unsafe_entry'));
  rmSync(join(runsDir(w), 'linked-task'));
  mkdirSync(taskDir(w, OTHER_TASK), { mode: 0o750 });
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('unsafe_entry'));
  chmodSync(taskDir(w, OTHER_TASK), 0o700);
  assert.equal(runInspect(statusRun(), deps(w)).exitCode, 0);

  // A candidate run entry that is a symlink, or a file.
  symlinkSync(join(elsewhere, RUN_ID), runDir(w, OTHER_TASK));
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('unsafe_entry'));
  rmSync(runDir(w, OTHER_TASK));
  writeFileSync(runDir(w, OTHER_TASK), '', { mode: 0o600 });
  assert.deepEqual(runInspect(showPlan(), deps(w)), inconsistent('unsafe_entry'));
});

test('status --run-id: a listing or directory that changes while locating is refused', (t) => {
  const w = world(t);
  makeRun(w);
  let fired = false;
  const calls: string[] = [];
  const fs = guardedFs(calls, {
    lstat: (path) => {
      const info = nodeRunStoreFs.lstat(path);
      if (!fired && path === runDir(w)) {
        fired = true;
        // Another task appears beside the located one.
        mkdirSync(taskDir(w, OTHER_TASK), { mode: 0o700 });
      }
      return info;
    },
  });
  assert.deepEqual(runInspect(statusRun(), deps(w, { fs })), refusal('refused: inventory_changed'));
  assert.ok(fired);
  assert.deepEqual(calls, []);
});

test('status --run-id: damaged records are reported as inconsistent', (t) => {
  const w = world(t);
  makeRun(w);
  const events = join(runDir(w), 'events.jsonl');
  const state = join(runDir(w), 'state.json');
  const original = readFileSync(events);

  // A torn trailing line.
  appendFileSync(events, '{"at":');
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('torn_line'));
  writeFileSync(events, original);

  // The anchor no longer matches the log's end.
  const lines = original.toString('utf8').trimEnd().split('\n');
  writeFileSync(events, `${lines[0] ?? ''}\n`);
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('anchor_mismatch'));
  writeFileSync(events, original);

  // Missing state, and a stale temporary file.
  const stateBytes = readFileSync(state);
  rmSync(state);
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('missing_state'));
  writeFileSync(state, stateBytes, { mode: 0o600 });
  writeFileSync(join(runDir(w), 'state.json.tmp'), '', { mode: 0o600 });
  assert.deepEqual(runInspect(statusRun(), deps(w)), inconsistent('stale_temp_file'));
  rmSync(join(runDir(w), 'state.json.tmp'));

  // Group-readable log.
  chmodSync(events, 0o640);
  const loose = runInspect(statusRun(), deps(w));
  assert.deepEqual(loose, inconsistent('unsafe_entry'));
  assertNoLeak(loose, w);
  chmodSync(events, 0o600);
  assert.equal(runInspect(statusRun(), deps(w)).exitCode, 0);
});

// ---------------------------------------------------------------------------
// status --task
// ---------------------------------------------------------------------------

test('status --task checks the runs directory before looking up its child', (t) => {
  const w = world(t);
  const target = join(w.vault, 'tasks');
  symlinkSync(target, runsDir(w));
  const fs = {
    ...nodeRunStoreFs,
    lstat(path: string) {
      assert.notEqual(path, join(runsDir(w), TASK));
      return nodeRunStoreFs.lstat(path);
    },
  };

  assert.deepEqual(runInspect(statusTask(), deps(w, { fs })), inconsistent('unsafe_entry'));
});

test('status --task lists every run of the note task in run-id order', (t) => {
  const w = world(t);
  // Before any run exists.
  assert.deepEqual(runInspect(statusTask(), deps(w)), {
    exitCode: 0,
    stdout: [INSPECT_LINES.snapshot, `task_id: ${TASK}`, 'runs: 0'],
    stderr: [],
  });
  const second = makeRun(w, { runId: RUN_2, plan: false });
  const first = makeRun(w);
  makeRun(w, { taskId: OTHER_TASK, runId: MISSING_RUN, plan: false });
  const result = runInspect(statusTask(join(w.vault, NOTE_REL)), deps(w, { cwd: '/' }));
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: [
      INSPECT_LINES.snapshot,
      `task_id: ${TASK}`,
      'runs: 2',
      'run:',
      `  run_id: ${RUN_ID}`,
      '  state: awaiting_plan_approval',
      '  round: 0',
      '  risk: normal',
      '  max_repair_rounds: 2',
      '  events: 2',
      `  plan_digest: ${first.planDigest ?? ''}`,
      '  approved: no',
      'run:',
      `  run_id: ${second.genesis.runId}`,
      '  state: planning',
      '  round: 0',
      '  risk: normal',
      '  max_repair_rounds: 2',
      '  events: 1',
      '  plan_digest: none',
      '  approved: no',
    ],
    stderr: [],
  });
  assertNoLeak(result, w);
  assert.ok(!result.stdout.join('\n').includes('Synthetic objective'));
});

test('status --task reuses the note reader and its refusals', (t) => {
  const w = world(t);
  makeRun(w);
  assert.deepEqual(
    runInspect(statusTask('tasks/missing.md'), deps(w)),
    refusal('refused: note-missing'),
  );
  assert.deepEqual(
    runInspect(statusTask(join(w.base, 'outside.md')), deps(w)),
    refusal('refused: outside-task-folder'),
  );
  writeFileSync(join(w.vault, 'tasks', 'broken.md'), 'no frontmatter\n');
  assert.deepEqual(
    runInspect(statusTask('tasks/broken.md'), deps(w)),
    refusal('refused: note-invalid'),
  );
  symlinkSync(w.notePath, join(w.vault, 'tasks', 'linked.md'));
  assert.deepEqual(
    runInspect(statusTask('tasks/linked.md'), deps(w)),
    refusal('refused: symlink-component'),
  );
});

test('status --task refuses over-bound, unexpected, inconsistent or changing snapshots', (t) => {
  const w = world(t);
  makeRun(w);
  makeRun(w, { runId: RUN_2, plan: false });

  // An unexpected name.
  writeFileSync(join(taskDir(w), 'notes.txt'), '', { mode: 0o600 });
  assert.deepEqual(runInspect(statusTask(), deps(w)), refusal('refused: unexpected_entry'));
  rmSync(join(taskDir(w), 'notes.txt'));

  // One inconsistent run: no partial rows.
  const events = join(runDir(w, TASK, RUN_2), 'events.jsonl');
  const original = readFileSync(events);
  appendFileSync(events, 'x');
  const torn = runInspect(statusTask(), deps(w));
  assert.deepEqual(torn, inconsistent('torn_line'));
  writeFileSync(events, original);

  // More than TASK_RUN_LIMITS.maxEntries entries.
  const extra: string[] = [];
  for (let i = 0; i < TASK_RUN_LIMITS.maxEntries - 1; i += 1) {
    const name = `20261201T000000Z-${i.toString(16).padStart(8, '0')}`;
    mkdirSync(join(taskDir(w), name), { mode: 0o700 });
    extra.push(join(taskDir(w), name));
  }
  assert.deepEqual(runInspect(statusTask(), deps(w)), refusal('refused: too_many_entries'));
  for (const dir of extra) {
    rmSync(dir, { recursive: true });
  }

  // A run directory that appears during the enumeration.
  let fired = false;
  const calls: string[] = [];
  const fs = guardedFs(calls, {
    open: (path) => {
      if (!fired && path.endsWith('events.jsonl')) {
        fired = true;
        mkdirSync(join(taskDir(w), MISSING_RUN), { mode: 0o700 });
      }
      return nodeRunStoreFs.open(path);
    },
  });
  const changed = runInspect(statusTask(), deps(w, { fs }));
  assert.ok(fired);
  assert.deepEqual(changed, refusal('refused: inventory_changed'));
  assert.deepEqual(calls, []);
  rmSync(join(taskDir(w), MISSING_RUN), { recursive: true });

  // A run directory that disappears after the listing.
  let removed = false;
  const vanishing = guardedFs(calls, {
    readDirectory: (path, max) => {
      const names = nodeRunStoreFs.readDirectory(path, max);
      if (!removed && path === taskDir(w)) {
        removed = true;
        rmSync(runDir(w, TASK, RUN_2), { recursive: true });
      }
      return names;
    },
  });
  assert.deepEqual(
    runInspect(statusTask(), deps(w, { fs: vanishing })),
    refusal('refused: inventory_changed'),
  );
});

// ---------------------------------------------------------------------------
// show-plan
// ---------------------------------------------------------------------------

test('show-plan prints the verified plan between markers, with its digest', (t) => {
  const w = world(t);
  const run = makeRun(w);
  const digest = run.planDigest ?? '';
  assert.equal(digest, sha256(readFileSync(planPath(w))));
  const result = runInspect(showPlan(), deps(w));
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: [
      INSPECT_LINES.snapshot,
      `task_id: ${TASK}`,
      `run_id: ${RUN_ID}`,
      'state: awaiting_plan_approval',
      'approved: no',
      `plan_digest: ${digest}`,
      INSPECT_LINES.planCheck,
      INSPECT_LINES.planBegin,
      'plan_schema_version: 1',
      'summary:',
      `  | ${SUMMARY}`,
      'steps: 1',
      '  step 1 title:',
      '    | Read the record',
      '  step 1 detail:',
      '    | First line.',
      '    | Second line with a \\\\ backslash.',
      'intended_paths: 1',
      '  | src/orchestrator/inspect-cli.ts',
      'behaviour_change: false',
      'acceptance_checks: 1',
      '  check 1:',
      '    | npm run verify passes',
      'open_questions: 0',
      INSPECT_LINES.planEnd,
    ],
    stderr: [],
  });
  assertNoLeak(result, w);
});

test('show-plan requires a recorded plan', (t) => {
  const w = world(t);
  makeRun(w, { plan: false });
  const result = runInspect(showPlan(), deps(w));
  assert.deepEqual(result, refusal('refused: plan_not_recorded'));
  // A plan file without a recorded digest is still not shown.
  writeFileSync(planPath(w), '{}', { mode: 0o600 });
  assert.deepEqual(runInspect(showPlan(), deps(w)), refusal('refused: plan_not_recorded'));
});

test('show-plan refuses a tampered, missing or unsafe plan file and prints no plan', (t) => {
  const w = world(t);
  makeRun(w);
  const path = planPath(w);
  const original = readFileSync(path);

  // One byte changed in place.
  const flipped = Buffer.from(original);
  flipped[flipped.length - 2] = (flipped[flipped.length - 2] ?? 0) ^ 0x01;
  writeFileSync(path, flipped);
  const tampered = runInspect(showPlan(), deps(w));
  assert.deepEqual(tampered, inconsistent('plan_file_changed'));
  assertNoPlan(tampered);
  assertNoLeak(tampered, w);
  writeFileSync(path, original);

  // Permissions, a second link, a symlink, a directory, a FIFO-free missing file.
  chmodSync(path, 0o644);
  const loose = runInspect(showPlan(), deps(w));
  assert.deepEqual(loose, refusal('refused: plan_file_unsafe: permissions'));
  assertNoPlan(loose);
  chmodSync(path, 0o600);

  rmSync(path);
  const missing = runInspect(showPlan(), deps(w));
  assert.deepEqual(missing, refusal('refused: plan_file_missing'));
  assertNoPlan(missing);

  const target = join(w.base, 'plan-target.json');
  writeFileSync(target, original, { mode: 0o600 });
  symlinkSync(target, path);
  const linked = runInspect(showPlan(), deps(w));
  assert.deepEqual(linked, refusal('refused: plan_file_unsafe: not_regular'));
  assertNoPlan(linked);
  rmSync(path);

  mkdirSync(path, { mode: 0o700 });
  assert.deepEqual(
    runInspect(showPlan(), deps(w)),
    refusal('refused: plan_file_unsafe: not_regular'),
  );
  rmSync(path, { recursive: true });

  writeFileSync(path, original, { mode: 0o600 });
  assert.equal(runInspect(showPlan(), deps(w)).exitCode, 0);
});

test('show-plan refuses recorded-digest bytes that are not a canonical valid plan', (t) => {
  const w = world(t);
  // Valid plan JSON, recorded by digest, but not in canonical form.
  const run = makeRun(w, { plan: false });
  const pretty = new TextEncoder().encode(JSON.stringify(PLAN, null, 2));
  recordPlanBytesByHand(w, run, pretty);
  const status = runInspect(statusRun(), deps(w));
  assert.ok(status.stdout.includes(`plan_digest: ${sha256(pretty)}`), status.stderr.join());
  const noncanonical = runInspect(showPlan(), deps(w));
  assert.deepEqual(noncanonical, inconsistent('plan_not_canonical'));
  assertNoPlan(noncanonical);

  // Bytes that are not a valid plan at all.
  const w2 = world(t);
  const run2 = makeRun(w2, { plan: false });
  recordPlanBytesByHand(w2, run2, new TextEncoder().encode(`{"summary":"${SUMMARY}"}`));
  const invalid = runInspect(showPlan(), deps(w2));
  assert.deepEqual(invalid, inconsistent('plan_invalid'));
  assertNoPlan(invalid);
});

test('show-plan refuses when the run anchor moves while the plan is read', (t) => {
  const w = world(t);
  const run = makeRun(w);
  const events = join(runDir(w), 'events.jsonl');
  const state = join(runDir(w), 'state.json');
  const before = { events: readFileSync(events), state: readFileSync(state) };
  // Record a real approval, keep its bytes, and restore the earlier record.
  const approved = runApprove(
    ['approve', '--task', NOTE_REL, '--run-id', RUN_ID, '--plan-digest', run.planDigest ?? ''],
    { ...deps(w), now: () => AT[2] },
  );
  assert.equal(approved.exitCode, 0, approved.stderr.join());
  const after = { events: readFileSync(events), state: readFileSync(state) };
  writeFileSync(events, before.events);
  writeFileSync(state, before.state);
  assert.equal(runInspect(showPlan(), deps(w)).exitCode, 0);

  // The approval lands (in place) while the plan file is being read.
  let fired = false;
  const calls: string[] = [];
  const fs = guardedFs(calls, {
    open: (path) => {
      if (!fired && path === planPath(w)) {
        fired = true;
        writeFileSync(events, after.events);
        writeFileSync(state, after.state);
      }
      return nodeRunStoreFs.open(path);
    },
  });
  const moved = runInspect(showPlan(), deps(w, { fs }));
  assert.ok(fired);
  assert.deepEqual(moved, inconsistent('changed_during_read'));
  assertNoPlan(moved);
  assert.deepEqual(calls, []);

  // The approved record itself shows normally.
  const now = runInspect(showPlan(), deps(w));
  assert.equal(now.exitCode, 0);
  assert.ok(now.stdout.includes('approved: yes'));
});

test('show-plan refuses a plan file that changes while it is read', (t) => {
  const w = world(t);
  makeRun(w);
  const original = readFileSync(planPath(w));
  let fired = false;
  const fs = guardedFs([], {
    open: (path) => {
      const opened = nodeRunStoreFs.open(path);
      if (!fired && path === planPath(w)) {
        fired = true;
        appendFileSync(planPath(w), ' ');
      }
      return opened;
    },
  });
  const result = runInspect(showPlan(), deps(w, { fs }));
  assert.ok(fired);
  assert.deepEqual(result, refusal('refused: plan_file_unsafe: changed_during_read'));
  assertNoPlan(result);
  writeFileSync(planPath(w), original);
});

// ---------------------------------------------------------------------------
// Read-only: no lock, no writes
// ---------------------------------------------------------------------------

test('inspection takes no lock and writes nothing, even beside a held lock', (t) => {
  const w = world(t);
  makeRun(w);
  makeRun(w, { runId: RUN_2, plan: false });
  const lockFile = join(taskDir(w), '.lock');

  const check = (): void => {
    const before = snapshotTree(w.stateDir);
    const calls: string[] = [];
    const fs = guardedFs(calls);
    for (const argv of [statusRun(), statusRun(RUN_2), statusTask(), showPlan()]) {
      const result = runInspect(argv, deps(w, { fs }));
      assert.equal(result.exitCode, 0, `${argv.join(' ')}: ${result.stderr.join()}`);
    }
    // Refusals too.
    assert.equal(runInspect(statusRun(MISSING_RUN), deps(w, { fs })).exitCode, 3);
    assert.equal(runInspect(showPlan(RUN_2), deps(w, { fs })).exitCode, 3);
    assert.deepEqual(calls, []);
    assert.deepEqual(snapshotTree(w.stateDir), before);
  };

  check();
  assert.equal(existsSync(lockFile), false);

  // A writer holds the task lock: inspection neither waits nor touches it.
  const store = value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
  const lock = value(acquireTaskLock(store, TASK));
  try {
    assert.equal(existsSync(lockFile), true);
    check();
  } finally {
    value(releaseTaskLock(lock));
  }
});

test('inspection works on a read-only store', (t) => {
  const w = world(t);
  makeRun(w);
  const dirs = [runsDir(w), taskDir(w), runDir(w)];
  const names = ['events.jsonl', 'state.json', 'plan.canonical.json'];
  const files = names.map((f) => join(runDir(w), f));
  for (const f of files) {
    chmodSync(f, 0o400);
  }
  for (const d of [...dirs].reverse()) {
    chmodSync(d, 0o500);
  }
  try {
    for (const argv of [statusRun(), statusTask(), showPlan()]) {
      assert.equal(runInspect(argv, deps(w)).exitCode, 0, argv.join(' '));
    }
  } finally {
    for (const d of dirs) {
      chmodSync(d, 0o700);
    }
  }
});

// ---------------------------------------------------------------------------
// Display escaping
// ---------------------------------------------------------------------------

test('display escaping covers controls, format characters and separators', () => {
  assert.equal(escape('plain text'), 'plain text');
  assert.equal(escape('a\\b'), 'a\\\\b');
  assert.equal(escape('zero​width'), 'zero\\u{200B}width');
  assert.equal(escape('esc\u001B[31m'), 'esc\\u{1B}[31m');
  assert.equal(escape('rlo‮end'), 'rlo\\u{202E}end');
  assert.equal(escape('line sep'), 'line\\u{2028}sep');
  assert.equal(escape('bom﻿'), 'bom\\u{FEFF}');
  assert.equal(escape('tag\u{E0041}'), 'tag\\u{E0041}');
  assert.equal(escape('cr\r'), 'cr\\u{D}');
  assert.deepEqual(textLines('one\n\n--- end plan content ---', '  '), [
    '  | one',
    '  |',
    '  | --- end plan content ---',
  ]);
});

test('a valid plan with format characters is shown escaped', (t) => {
  const w = world(t);
  const store = value(openRunStore(nodeRunStoreFs, w.stateDir, UID));
  const lock = value(acquireTaskLock(store, TASK));
  try {
    const document = taskInputDocumentFor(validateTaskNote(readFileSync(w.notePath)));
    assert.ok(document !== undefined);
    const run = value(
      createRun(
        lock,
        {
          runId: RUN_ID,
          taskId: TASK,
          taskPath: w.notePath,
          taskInputDigest: document.sha256,
          baseCommit: BASE_COMMIT,
          risk: 'normal',
          maxRepairRounds: 2,
        },
        AT[0],
      ),
    );
    const published = publishPlan(
      lock,
      run,
      { ...PLAN, summary: 'zero​width\n--- end plan content ---' },
      AT[1],
    );
    assert.ok(published.ok, JSON.stringify(published));
  } finally {
    value(releaseTaskLock(lock));
  }
  const result = runInspect(showPlan(), deps(w));
  assert.equal(result.exitCode, 0, result.stderr.join());
  assert.ok(result.stdout.includes('  | zero\\u{200B}width'));
  assert.ok(result.stdout.includes('  | --- end plan content ---'));
  assert.equal(result.stdout.filter((line) => line === INSPECT_LINES.planEnd).length, 1);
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

test('the actual CLI dispatches status and show-plan, read-only, from any directory', (t) => {
  const w = world(t);
  const run = makeRun(w);
  const before = snapshotTree(w.stateDir);

  const byRun = cli(statusRun(), w.home, w.base);
  assert.equal(byRun.status, 0, String(byRun.stderr));
  assert.equal(byRun.stderr, '');
  assert.match(String(byRun.stdout), new RegExp(`^${INSPECT_LINES.snapshot}\ntask_id: ${TASK}\n`));
  assert.ok(String(byRun.stdout).includes(`plan_digest: ${run.planDigest ?? ''}\n`));

  const byTask = cli(statusTask(), w.home, w.vault);
  assert.equal(byTask.status, 0, String(byTask.stderr));
  assert.ok(String(byTask.stdout).includes('runs: 1\nrun:\n'));

  const plan = cli(showPlan(), w.home, w.base);
  assert.equal(plan.status, 0, String(plan.stderr));
  assert.equal(plan.stderr, '');
  assert.ok(String(plan.stdout).includes(`${INSPECT_LINES.planBegin}\n`));
  assert.ok(String(plan.stdout).includes(`  | ${SUMMARY}\n`));
  assert.ok(String(plan.stdout).endsWith(`${INSPECT_LINES.planEnd}\n`));

  for (const out of [byRun, byTask, plan]) {
    assert.ok(!String(out.stdout).includes(w.base), 'stdout leaks a path');
  }
  assert.deepEqual(snapshotTree(w.stateDir), before);
  assert.equal(existsSync(join(taskDir(w), '.lock')), false);

  // Refusals print nothing on standard output.
  const usage = cli(['show-plan'], w.home, w.base);
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, '');
  assert.equal(usage.stderr, `${SHOW_PLAN_USAGE}\n`);

  const flipped = readFileSync(planPath(w));
  flipped[1] = (flipped[1] ?? 0) ^ 0x01;
  writeFileSync(planPath(w), flipped);
  const tampered = cli(showPlan(), w.home, w.base);
  assert.equal(tampered.status, 1);
  assert.equal(tampered.stdout, '');
  assert.equal(tampered.stderr, 'inconsistent: plan_file_changed\n');

  const missing = cli(statusRun(MISSING_RUN), w.home, w.base);
  assert.equal(missing.status, 3);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, 'refused: run_missing\n');

  // validate and approve keep their own dispatch.
  const validate = cli(['validate'], w.home, w.base);
  assert.equal(validate.status, 2);
  assert.equal(validate.stderr, `${USAGE}\n`);
});
