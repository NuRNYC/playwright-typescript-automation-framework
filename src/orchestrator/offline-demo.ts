/**
 * Offline Phase 1 demo (ADR-0014 section 13). A reviewer-facing harness that
 * runs the real offline orchestration and approval logic against a
 * temporary fixture directory, with deterministic fake clients in place of
 * OpenAI and Claude Code. It is not the orchestrator: it makes no model
 * call, no Keychain call, no network request, starts no child process,
 * reads no environment variable and writes only below the fixture
 * directory the caller names.
 *
 * Fixture layout (`demoPaths`):
 *
 *   <fixture>/home/Library/Application Support/playwright-qe-orchestrator/
 *       config.json             operator configuration (vault root, task folder)
 *       runs/...                the run store (the configuration's directory)
 *   <fixture>/vault/tasks/orchestrator-demo.md   copy of the sample task note
 *   <fixture>/vault/summaries/                   summary note folder
 *   <fixture>/worktree/                          a plain directory standing in
 *                                                for the task worktree (no Git)
 *
 * Commands use the same functions as `scripts/orchestrate.ts` (`runInspect`,
 * `runApprove`, `runApproveRound`) with `home` set to the fixture's home and
 * the real file-system adapters. Only `approve-round` differs from the real
 * entry point: Phase 1 has no worktree integration, so the real command
 * reports the worktree as unobservable; the demo supplies an observer that
 * collects the fixture worktree with the real inventory collector.
 *
 * `continue` drives the run to its next human gate with the real gates:
 * round-start binding, baseline symlinks, start of the round and round
 * evidence publication (high risk), round authority, tool validation,
 * budget events, writer checks, inventories, npm preflight, the change
 * policy, the credential scan, verifier-output cleanup, review and the
 * typed summary note. Synthetic parts, each labelled in the output: the
 * planner, implementer, verifier and reviewer; the budget figures; the tool
 * observations (no real tool is inspected); and the process and `lsof`
 * probes of the writer checks. The demo worktree has no Git, so its diff
 * component is empty and the changes digest binds the inventory, which
 * carries every file's SHA-256.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { checkRoundStart } from './approval-binding.ts';
import { runApprove } from './approve-cli.ts';
import { runApproveRound, type ObserveChanges } from './approve-round.ts';
import type { BudgetRecord, OpenAiInputs } from './budget-record.ts';
import { validateInventory, type Inventory } from './change-inventory.ts';
import {
  checkBaseline,
  checkCleanup,
  classifyRound,
  validateGeneratedOutputDirs,
} from './change-policy.ts';
import { decideChangeSet } from './credential-scan.ts';
import { runInspect } from './inspect-cli.ts';
import { collectInventory } from './inventory-collect.ts';
import { checkNpmPreflight } from './npm-preflight.ts';
import { validatePlan } from './plan.ts';
import { checkPlanScope } from './plan-scope.ts';
import { checkRoundAuthority } from './round-approval.ts';
import { computeChangesDigest } from './round-evidence.ts';
import type { RecordEvent, VerifiedRun } from './run-record.ts';
import {
  acquireTaskLock,
  appendBudgetEvent,
  appendEvent,
  createRun,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  publishRoundEvidence,
  readPlanFileDigest,
  readRoundForDecision,
  readRunForDecision,
  releaseTaskLock,
  type RunStore,
  type TaskLock,
} from './run-store.ts';
import { nodeSummaryFs, writeSummaryNote } from './summary-note.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { validateTaskNote } from './task-note.ts';
import {
  validateToolsAtStartup,
  validateToolsBeforeChild,
  type StatObservation,
  type ToolName,
  type ToolRecord,
} from './tool-policy.ts';
import { CONFIG_RELATIVE_PATH } from './validate-cli.ts';
import { runWriterChecks } from './writer-checks.ts';

/** Fixed identifiers, so every demo run is reproducible. */
export const DEMO_RUN_ID = '20261201T120000Z-d3e0a1b2';
export const DEMO_TASK_ID = 'orchestrator-demo';
/** The audit timestamp of every demo event (a fixed clock). */
export const DEMO_AT = '2026-12-01T12:00:00Z';
/** The base commit recorded at run creation: this work's baseline. */
export const DEMO_BASE_COMMIT = 'a2e00c05f22f137977bf460979d3fcd120afb213';
/** The sample note, relative to the repository root. */
export const DEMO_SAMPLE_NOTE = 'docs/orchestrator-demo-task.md';

/** The fake planner's plan: one docs-only step inside `allowed_paths`. */
export const DEMO_PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Add a short synthetic guide for the offline orchestrator demo.',
  steps: Object.freeze([
    Object.freeze({
      title: 'Write the demo guide',
      detail: 'Create docs/demo-guide.md with two lines of synthetic text.',
    }),
  ]),
  intended_paths: Object.freeze(['docs/demo-guide.md']),
  behaviour_change: false,
  acceptance_checks: Object.freeze(['docs/demo-guide.md exists']),
  open_questions: Object.freeze([]),
});

/** What the fake implementer writes. */
export const DEMO_GUIDE = 'docs/demo-guide.md';
const DEMO_GUIDE_TEXT = '# Demo guide\n\nWritten by the fake implementer of the offline demo.\n';

export interface DemoPaths {
  readonly fixture: string;
  readonly home: string;
  readonly stateDir: string;
  readonly vault: string;
  readonly notePath: string;
  readonly summaryDir: string;
  readonly worktree: string;
  readonly runDir: string;
  readonly eventsPath: string;
}

export interface DemoOutput {
  /** 0 on success; otherwise the failing command's exit status, or 1. */
  readonly exitCode: number;
  readonly lines: readonly string[];
}

/** The fixture layout below an absolute, canonical directory. */
export function demoPaths(fixture: string): DemoPaths {
  const home = join(fixture, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const vault = join(fixture, 'vault');
  const runDir = join(stateDir, 'runs', DEMO_TASK_ID, DEMO_RUN_ID);
  return {
    fixture,
    home,
    stateDir,
    vault,
    notePath: join(vault, 'tasks', `${DEMO_TASK_ID}.md`),
    summaryDir: join(vault, 'summaries'),
    worktree: join(fixture, 'worktree'),
    runDir,
    eventsPath: join(runDir, 'events.jsonl'),
  };
}

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/**
 * Creates the fixture in an existing, empty, absolute directory (resolved
 * with `realpath`), copies the sample note into its vault, creates the run
 * (event schema version 3) and publishes the fake planner's plan. Refuses a
 * directory that is not empty, so nothing outside a fresh fixture is used.
 */
export function initDemo(fixtureArg: string, repositoryRoot: string): DemoOutput {
  const lines: string[] = [];
  const fixture = resolveFixture(fixtureArg);
  if (fixture === undefined) {
    return fail(lines, 'fixture must be an existing, empty, absolute directory');
  }
  if (readdirSync(fixture).length > 0) {
    return fail(lines, 'fixture directory is not empty; use a fresh one (mktemp -d)');
  }
  const paths = demoPaths(fixture);
  chmodSync(fixture, 0o700);
  for (const dir of [paths.stateDir, join(paths.vault, 'tasks'), paths.summaryDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  chmodSync(paths.stateDir, 0o700);
  const configPath = join(paths.home, ...CONFIG_RELATIVE_PATH);
  writeFileSync(
    configPath,
    JSON.stringify({ version: 1, vaultRoot: paths.vault, taskFolder: 'tasks' }),
    { mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  copyFileSync(join(repositoryRoot, DEMO_SAMPLE_NOTE), paths.notePath);
  chmodSync(paths.notePath, 0o600);
  // The baseline worktree: tracked files only, fixed modes.
  writeWorktreeFile(paths, 'README.md', '# Demo worktree\n');
  writeWorktreeFile(paths, 'docs/index.md', 'Demo documentation index.\n');
  writeWorktreeFile(paths, 'package.json', '{}\n');

  const note = readNoteDigest(paths);
  if (note === undefined) {
    return fail(lines, 'sample note is not a valid task note');
  }
  lines.push(
    `fixture: ${fixture}`,
    `task note (copy of ${DEMO_SAMPLE_NOTE}): ${paths.notePath}`,
    `task note sha256: ${sha256(readFileSync(paths.notePath))}`,
    `task_input_digest: ${note.digest}`,
  );
  const store = openStore(paths);
  return withLock(store, lines, (lock) => {
    const created = createRun(
      lock,
      {
        runId: DEMO_RUN_ID,
        taskId: DEMO_TASK_ID,
        taskPath: paths.notePath,
        taskInputDigest: note.digest,
        baseCommit: DEMO_BASE_COMMIT,
        risk: note.risk,
        maxRepairRounds: note.maxRepairRounds,
      },
      DEMO_AT,
      { eventSchemaVersion: 3 },
    );
    if (!created.ok) {
      return fail(lines, `run not created: ${created.code}`);
    }
    lines.push(`run created: ${DEMO_RUN_ID} (risk ${note.risk}, event schema version 3)`);
    // Planning: budget reservation, the fake planner, plan scope, publication.
    const reservedRun = budget(lock, created.value, FAKE_BUDGET.reserved('plan-1', 'plan'));
    const plan = validatePlan(DEMO_PLAN);
    if (!plan.ok) {
      return fail(lines, 'fake plan is not schema-valid');
    }
    const scope = checkPlanScope(note.note, plan.plan);
    if (!scope.ok) {
      return fail(lines, 'fake plan is outside the task scope');
    }
    const settledRun = budget(lock, reservedRun, FAKE_BUDGET.settled('plan-1'));
    const published = publishPlan(lock, settledRun, DEMO_PLAN, DEMO_AT);
    if (!published.ok) {
      return fail(lines, `plan not published: ${published.code}`);
    }
    lines.push(
      'fake planner (synthetic, no OpenAI call): plan published; budget reserved and settled',
      `plan_digest: ${published.value.planDigest}`,
      'state: awaiting_plan_approval',
    );
    return { exitCode: 0, lines };
  });
}

// ---------------------------------------------------------------------------
// Commands through the real CLI functions
// ---------------------------------------------------------------------------

/** `status`, `show-plan` or `show-round <n>` through the real inspection CLI. */
export function demoInspect(
  fixtureArg: string,
  repositoryRoot: string,
  command: 'status' | 'show-plan' | 'show-round',
  round?: string,
): DemoOutput {
  const fixture = resolveFixture(fixtureArg);
  if (fixture === undefined) {
    return fail([], 'fixture must be an existing, absolute directory');
  }
  const paths = demoPaths(fixture);
  const argv =
    command === 'show-round'
      ? ['show-round', '--run-id', DEMO_RUN_ID, '--round', round ?? '']
      : [command, '--run-id', DEMO_RUN_ID];
  const result = runInspect(argv, cliDeps(paths, repositoryRoot));
  return { exitCode: result.exitCode, lines: [...result.stdout, ...result.stderr] };
}

/** `approve` through the real approval CLI. */
export function demoApprove(
  fixtureArg: string,
  repositoryRoot: string,
  planDigest: string,
): DemoOutput {
  const fixture = resolveFixture(fixtureArg);
  if (fixture === undefined) {
    return fail([], 'fixture must be an existing, absolute directory');
  }
  const paths = demoPaths(fixture);
  const argv = ['approve', '--task', paths.notePath, '--run-id', DEMO_RUN_ID];
  const result = runApprove([...argv, '--plan-digest', planDigest], {
    ...cliDeps(paths, repositoryRoot),
    now: () => DEMO_AT,
  });
  return { exitCode: result.exitCode, lines: [...result.stdout, ...result.stderr] };
}

/**
 * `approve-round` through the real round-approval CLI, with an observer that
 * collects the fixture worktree now (the real entry point has none yet).
 */
export function demoApproveRound(
  fixtureArg: string,
  repositoryRoot: string,
  round: string,
  roundDigest: string,
): DemoOutput {
  const fixture = resolveFixture(fixtureArg);
  if (fixture === undefined) {
    return fail([], 'fixture must be an existing, absolute directory');
  }
  const paths = demoPaths(fixture);
  const argv = ['approve-round', '--task', paths.notePath, '--run-id', DEMO_RUN_ID];
  const result = runApproveRound([...argv, '--round', round, '--round-digest', roundDigest], {
    ...cliDeps(paths, repositoryRoot),
    now: () => DEMO_AT,
    observeChanges: worktreeObserver(paths),
  });
  return { exitCode: result.exitCode, lines: [...result.stdout, ...result.stderr] };
}

/** The changes evidence of the fixture worktree now: its inventory, no diff. */
function worktreeObserver(paths: DemoPaths): ObserveChanges {
  return () => {
    const collected = collectWorktree(paths);
    return collected === undefined
      ? { ok: false }
      : { ok: true, inventory: collected.entries, diff: new Uint8Array() };
  };
}

// ---------------------------------------------------------------------------
// The driver: continue to the next human gate
// ---------------------------------------------------------------------------

/**
 * Drives the run until it waits for a human or ends, with the real gates and
 * the fake clients (see the module comment). Each step is one locked store
 * transaction; every step's outcome is printed.
 */
export function demoContinue(fixtureArg: string): DemoOutput {
  const lines: string[] = [];
  const fixture = resolveFixture(fixtureArg);
  if (fixture === undefined) {
    return fail(lines, 'fixture must be an existing, absolute directory');
  }
  const paths = demoPaths(fixture);
  const store = openStore(paths);
  for (let i = 0; i < 16; i++) {
    const outcome = withLock(store, lines, (lock) => step(paths, lock, lines));
    if (outcome.exitCode !== 0) {
      return outcome;
    }
    if (outcome.lines.at(-1) === STOP) {
      lines.pop();
      return { exitCode: 0, lines };
    }
  }
  return fail(lines, 'the run did not settle');
}

const STOP = '\u0000stop';

function step(paths: DemoPaths, lock: TaskLock, lines: string[]): DemoOutput {
  const read = readRunForDecision(lock, DEMO_RUN_ID);
  if (!read.ok) {
    return fail(lines, `run record refused: ${read.code}`);
  }
  const run = read.value;
  const { state, round, risk } = run.position;
  const stop = (message: string): DemoOutput => {
    lines.push(message, STOP);
    return { exitCode: 0, lines };
  };
  switch (state) {
    case 'awaiting_plan_approval':
      return stop('waiting: approve the plan (show-plan, then approve with its plan_digest)');
    case 'awaiting_round_approval':
      return stop(
        `waiting: approve round ${String(round)} (show-round ${String(round)}, then approve-round with its round_digest)`,
      );
    case 'plan_approved':
    case 'repairing': {
      // Before every round: the plan approval still binds this note and plan.
      const planFile = readPlanFileDigest(lock, DEMO_RUN_ID);
      const note = readNoteDigest(paths);
      if (!planFile.ok || note === undefined) {
        return fail(lines, 'plan file or task note unreadable');
      }
      const start = checkRoundStart({
        runId: DEMO_RUN_ID,
        binding: run.binding,
        taskPath: paths.notePath,
        taskInputDigest: note.digest,
        planDigest: planFile.value.digest,
        baseCommit: DEMO_BASE_COMMIT,
      });
      if (!start.ok) {
        if (start.code === 'approval_invalidated') {
          append(lock, { type: 'inputs_changed' }, lines);
        }
        return stop(`round start refused: ${start.code}`);
      }
      lines.push('round start: plan approval still binds the note, plan and base commit');
      const baseline = collectWorktree(paths);
      if (baseline === undefined) {
        return fail(lines, 'worktree inventory could not be completed');
      }
      const symlinks = checkBaseline(baseline, { symlinkLocation: locationOf(paths, 'link') });
      if (!symlinks.ok) {
        append(lock, { type: 'run_blocked', reason: symlinks.reason }, lines);
        return stop(`blocked: ${symlinks.reason}`);
      }
      const started = append(lock, { type: 'start_round' }, lines);
      if (started.position.state === 'awaiting_round_approval') {
        const published = publishRoundEvidence(
          lock,
          started,
          { inventory: baseline.entries, diff: new Uint8Array() },
          DEMO_AT,
        );
        if (!published.ok) {
          return fail(lines, `round evidence not published: ${published.code}`);
        }
        lines.push(
          `round ${String(published.value.round)} evidence published (instructions = the approved plan)`,
          `round_digest: ${published.value.roundDigest}`,
          `changes_digest: ${published.value.changesDigest}`,
        );
      }
      return { exitCode: 0, lines };
    }
    case 'implementing':
      return implement(paths, lock, run, lines, stop);
    case 'verifying':
      return verify(paths, lock, run, lines, stop);
    case 'reviewing': {
      const id = `review-${String(round)}`;
      const reserved = budget(lock, run, FAKE_BUDGET.reserved(id, 'review'));
      budget(lock, reserved, FAKE_BUDGET.settled(id));
      lines.push('fake reviewer (synthetic, no OpenAI call): verdict pass');
      append(lock, { type: 'review_passed' }, lines);
      return { exitCode: 0, lines };
    }
    default: {
      const summary = writeSummary(paths, run);
      return stop(`run ${state} (risk ${risk}); ${summary}`);
    }
  }
}

/** The pending round under its own authority, the fake child, writer checks and I1. */
function implement(
  paths: DemoPaths,
  lock: TaskLock,
  run: VerifiedRun,
  lines: string[],
  stop: (message: string) => DemoOutput,
): DemoOutput {
  const { round, risk } = run.position;
  const planFile = readPlanFileDigest(lock, DEMO_RUN_ID);
  const note = readNoteDigest(paths);
  const before = collectWorktree(paths);
  if (!planFile.ok || note === undefined || before === undefined) {
    return fail(lines, 'plan file, task note or worktree unreadable');
  }
  let roundDigest: string | undefined;
  let changesDigest: string | undefined;
  if (risk === 'high') {
    const roundRead = readRoundForDecision(lock, DEMO_RUN_ID, round);
    roundDigest = roundRead.ok ? roundRead.value.artifacts.roundDigest : undefined;
    const changes = computeChangesDigest(before.entries, new Uint8Array());
    changesDigest = changes.ok ? changes.value.digest : undefined;
  }
  const authority = checkRoundAuthority(run, {
    taskPath: paths.notePath,
    taskInputDigest: note.digest,
    planDigest: planFile.value.digest,
    roundDigest,
    changesDigest,
  });
  if (!authority.ok) {
    return stop(`round ${String(round)} refused before the child: ${authority.code}`);
  }
  lines.push(
    risk === 'high'
      ? `round ${String(round)} authority: its own bound approval; round file and worktree unchanged`
      : `round ${String(round)} authority: plan approval binding holds`,
  );
  const tools = toolsBefore('claude');
  if (tools !== undefined) {
    append(lock, { type: 'run_blocked', reason: 'tool_path_not_approved' }, lines);
    return stop(`blocked: tool_path_not_approved (${tools})`);
  }
  const id = `claude-${String(round)}`;
  const reserved = budget(lock, run, FAKE_BUDGET.claudeReserved(id));
  writeWorktreeFile(paths, DEMO_GUIDE, DEMO_GUIDE_TEXT);
  lines.push(`fake implementer (synthetic, no Claude Code child): wrote ${DEMO_GUIDE}`);
  budget(lock, reserved, FAKE_BUDGET.claudeSettled(id));
  const writers = writerChecks(paths);
  if (!writers.ok) {
    append(lock, { type: 'run_blocked', reason: writers.reason }, lines);
    return stop(`blocked: ${writers.reason} (${writers.check})`);
  }
  lines.push('writer checks passed (synthetic process and lsof probes); I1 taken');
  writeBaseline(paths, before, writers.inventory);
  append(lock, { type: 'implementation_finished' }, lines);
  return { exitCode: 0, lines };
}

/** npm preflight, the fake verifier, I2, the change policy, the scan and cleanup. */
function verify(
  paths: DemoPaths,
  lock: TaskLock,
  run: VerifiedRun,
  lines: string[],
  stop: (message: string) => DemoOutput,
): DemoOutput {
  const saved = readBaseline(paths);
  if (saved === undefined) {
    return fail(lines, 'round inventories missing from the fixture');
  }
  const tools = toolsBefore('npm');
  if (tools !== undefined) {
    append(lock, { type: 'run_blocked', reason: 'tool_path_not_approved' }, lines);
    return stop(`blocked: tool_path_not_approved (${tools})`);
  }
  const preflight = checkNpmPreflight({
    npmPath: DEMO_TOOLS.npm,
    worktree: paths.worktree,
    probes: { lstat: (path) => lstatOrUndefined(path) },
  });
  if (!preflight.ok) {
    append(lock, { type: 'run_blocked', reason: preflight.code }, lines);
    return stop(`blocked: ${preflight.code}`);
  }
  lines.push('npm preflight passed (lstat only: built-in npmrc, project .npmrc, ancestors)');
  writeWorktreeFile(paths, 'test-results/demo.json', '{"passed":true}\n');
  lines.push('fake verifier (synthetic, no npm child): wrote test-results/demo.json');
  const writers = writerChecks(paths);
  if (!writers.ok) {
    append(lock, { type: 'run_blocked', reason: writers.reason }, lines);
    return stop(`blocked: ${writers.reason} (${writers.check})`);
  }
  const outputDirs = validateGeneratedOutputDirs(['test-results', 'playwright-report']);
  if (!outputDirs.ok) {
    return fail(lines, 'generated-output directories invalid');
  }
  const classified = classifyRound({
    previous: saved.previous,
    afterChild: saved.afterChild,
    afterVerification: writers.inventory,
    scope: { risk: run.position.risk, allowedPaths: ['docs/**'] },
    generatedOutputDirs: outputDirs.outputDirs,
    probes: {
      parentLocation: locationOf(paths, 'parent'),
      symlinkLocation: locationOf(paths, 'link'),
      directoryLocation: locationOf(paths, 'directory'),
    },
  });
  if (!classified.ok) {
    append(lock, { type: 'violation', reason: classified.reason }, lines);
    return stop(`blocked: ${classified.reason}`);
  }
  lines.push(
    `change policy: child changes ${classified.childChanges.map((c) => `${c.change} ${c.path}`).join(', ')}; verifier outputs ${String(classified.verifierOutputs.length)}; copy sources ${classified.copySources} (no copy provenance in Phase 1)`,
  );
  const scan = decideChangeSet({
    files: classified.childChanges
      .filter((change) => change.change !== 'deleted')
      .map((change) => ({
        path: change.path,
        bytes: readFileSync(join(paths.worktree, change.path)),
      })),
    diff: new Uint8Array(),
  });
  if (scan.status === 'blocked') {
    append(lock, { type: 'violation', reason: scan.reason }, lines);
    return stop('blocked: credential_finding (no diff.patch written)');
  }
  lines.push('credential scan (C1-C4, unscanned): clear');
  const cleanup = checkCleanup(classified.verifierOutputs, {
    rehashOutput: (path: string) => {
      try {
        return sha256(readFileSync(join(paths.worktree, path)));
      } catch {
        return null;
      }
    },
  });
  if (!cleanup.ok) {
    append(lock, { type: 'violation', reason: cleanup.reason }, lines);
    return stop(`blocked: ${cleanup.reason}`);
  }
  for (const output of classified.verifierOutputs) {
    rmSync(join(paths.worktree, output.path));
  }
  rmSync(join(paths.worktree, 'test-results'), { recursive: true, force: true });
  lines.push('verifier outputs re-hashed and removed');
  append(lock, { type: 'verification_passed' }, lines);
  return { exitCode: 0, lines };
}

/** The typed summary note in the fixture vault; a collision is recorded. */
function writeSummary(paths: DemoPaths, run: VerifiedRun): string {
  const outcome = writeSummaryNote(nodeSummaryFs, {
    vaultRoot: paths.vault,
    summaryFolder: 'summaries',
    uid: uid(),
    taskNotePath: paths.notePath,
    summary: {
      task_id: DEMO_TASK_ID,
      run_id: DEMO_RUN_ID,
      status: run.position.state,
      started_at: DEMO_AT,
      updated_at: DEMO_AT,
      base_commit: DEMO_BASE_COMMIT,
      branch: `feat/orch-${DEMO_TASK_ID}`,
      repair_round: run.position.round,
      max_repair_rounds: run.position.maxRepairRounds,
      task_input_digest: run.genesis.taskInputDigest,
      ...(run.planDigest === undefined ? {} : { plan_digest: run.planDigest }),
      changed_paths: [{ path: DEMO_GUIDE, change: 'added' }],
      estimated_cost: [
        { provider: 'openai', micro_usd: 10_600n },
        { provider: 'claude_code', micro_usd: 2_000_000n },
      ],
    },
  });
  if (outcome.ok) {
    return `summary note: ${join(paths.summaryDir, outcome.fileName)}`;
  }
  return `summary note not written: ${outcome.code}`;
}

// ---------------------------------------------------------------------------
// Walkthrough: the whole demo in one command
// ---------------------------------------------------------------------------

/**
 * Runs the complete demo in a fresh fixture: plan, plan approval, round 0
 * evidence, a stale round approval that is refused with no write, the real
 * round approval, the round, and the preservation checks. Every command and
 * its real output is printed. Exit status 0 only if every step behaved as
 * expected.
 */
export function runWalkthrough(fixtureArg: string, repositoryRoot: string): DemoOutput {
  const lines: string[] = [];
  const say = (title: string, output: DemoOutput): DemoOutput => {
    lines.push('', `== ${title}`, ...output.lines.map((line) => `   ${line}`));
    return output;
  };
  const expect = (ok: boolean, message: string): boolean => {
    lines.push(`   check: ${message}: ${ok ? 'OK' : 'FAILED'}`);
    return ok;
  };
  const init = say(
    'init: fixture, sample task copy, run, fake plan',
    initDemo(fixtureArg, repositoryRoot),
  );
  if (init.exitCode !== 0) {
    return { exitCode: init.exitCode, lines };
  }
  const fixture = resolveFixture(fixtureArg) ?? fixtureArg;
  const paths = demoPaths(fixture);
  const noteBefore = noteIdentity(paths);
  const sampleBefore = sha256(readFileSync(join(repositoryRoot, DEMO_SAMPLE_NOTE)));
  let ok = true;

  const plan = say('show-plan (real CLI)', demoInspect(fixture, repositoryRoot, 'show-plan'));
  const planDigest = valueAfter(plan.lines, 'plan_digest: ');
  ok = expect(plan.exitCode === 0 && planDigest !== undefined, 'plan shown with its digest') && ok;
  const approved = say(
    `approve --plan-digest ${planDigest ?? '?'} (real CLI)`,
    demoApprove(fixture, repositoryRoot, planDigest ?? ''),
  );
  ok = expect(approved.exitCode === 0, 'plan approval recorded') && ok;

  const toRound = say('continue: round start, round 0 evidence', demoContinue(fixture));
  ok = expect(toRound.exitCode === 0, 'run waits for round 0 approval') && ok;
  const shown = say(
    'show-round 0 (real CLI)',
    demoInspect(fixture, repositoryRoot, 'show-round', '0'),
  );
  const roundDigest = valueAfter(shown.lines, 'round_digest: ');
  ok = expect(shown.exitCode === 0 && roundDigest !== undefined, 'round 0 shown, verified') && ok;

  // Stale case: the worktree changes after the evidence was shown.
  const eventsBefore = sha256(readFileSync(paths.eventsPath));
  writeWorktreeFile(paths, 'docs/stale-edit.md', 'An edit made after the round was shown.\n');
  lines.push('', '== stale case: wrote docs/stale-edit.md in the fixture worktree');
  const stale = say(
    `approve-round --round 0 --round-digest ${roundDigest ?? '?'} (worktree changed)`,
    demoApproveRound(fixture, repositoryRoot, '0', roundDigest ?? ''),
  );
  ok =
    expect(
      stale.exitCode === 3 && stale.lines.includes('refused: changes_stale'),
      'stale approval refused (changes_stale)',
    ) && ok;
  const eventsAfter = sha256(readFileSync(paths.eventsPath));
  ok =
    expect(
      eventsAfter === eventsBefore,
      `no approval written (events.jsonl sha256 ${eventsAfter})`,
    ) && ok;
  rmSync(join(paths.worktree, 'docs/stale-edit.md'));
  lines.push('   removed docs/stale-edit.md again');

  const roundApproved = say(
    `approve-round --round 0 --round-digest ${roundDigest ?? '?'} (worktree as shown)`,
    demoApproveRound(fixture, repositoryRoot, '0', roundDigest ?? ''),
  );
  ok = expect(roundApproved.exitCode === 0, 'round 0 approval recorded') && ok;

  const finished = say(
    'continue: round 0 with fake clients, verification, review',
    demoContinue(fixture),
  );
  ok = expect(finished.exitCode === 0, 'driver completed') && ok;
  const status = say('status (real CLI)', demoInspect(fixture, repositoryRoot, 'status'));
  ok = expect(status.lines.includes('state: ready_for_review'), 'run is ready_for_review') && ok;
  ok =
    expect(
      existsFile(join(paths.worktree, DEMO_GUIDE)),
      `${DEMO_GUIDE} left uncommitted in the worktree`,
    ) && ok;

  lines.push('', '== preservation');
  const noteAfter = noteIdentity(paths);
  ok =
    expect(
      noteAfter.sha === noteBefore.sha && noteAfter.sha === sampleBefore,
      `task note bytes unchanged (sha256 ${noteAfter.sha}, equal to ${DEMO_SAMPLE_NOTE})`,
    ) && ok;
  ok =
    expect(
      noteAfter.ino === noteBefore.ino && noteAfter.mtimeMs === noteBefore.mtimeMs,
      'task note inode and mtime unchanged',
    ) && ok;
  const sampleAfter = sha256(readFileSync(join(repositoryRoot, DEMO_SAMPLE_NOTE)));
  ok = expect(sampleAfter === sampleBefore, 'repository sample note unchanged') && ok;
  lines.push(
    '   the demo writes only below the fixture directory; confirm the checkout with:',
    '   git status --short && git rev-parse HEAD   (same output before and after)',
    '',
    ok
      ? 'RESULT: demo passed: ready_for_review; stale approval refused with no write'
      : 'RESULT: demo FAILED',
  );
  return { exitCode: ok ? 0 : 1, lines };
}

// ---------------------------------------------------------------------------
// Synthetic observations and records
// ---------------------------------------------------------------------------

/** Synthetic approved tool paths: no real tool is inspected by the demo. */
export const DEMO_TOOLS = Object.freeze({
  git: '/opt/demo-tools/bin/git',
  node: '/opt/demo-tools/bin/node',
  npm: '/opt/demo-tools/lib/node_modules/npm/bin/npm-cli.js',
  claude: '/opt/demo-tools/bin/claude',
} as const satisfies Record<ToolName, string>);
const DEMO_TOOL_HASH = 'a'.repeat(64);

function toolStat(path: string): StatObservation | undefined {
  const tools = Object.values(DEMO_TOOLS) as string[];
  const index = tools.indexOf(path);
  const base = { uid: 0, dev: 1n, size: 4096n, mtimeNs: 1n, ctimeNs: 1n };
  if (index >= 0) {
    return { ...base, kind: 'file', mode: 0o755, ino: BigInt(100 + index) };
  }
  return path === '/' || tools.some((tool) => tool.startsWith(`${path}/`))
    ? { ...base, kind: 'directory', mode: 0o755, ino: BigInt(path.length) }
    : undefined;
}

let demoToolRecord: ToolRecord | undefined;

/** Start-up validation once per process, then the before-child check. */
function toolsBefore(kind: 'claude' | 'npm'): string | undefined {
  if (demoToolRecord === undefined) {
    const startup = validateToolsAtStartup({
      tools: ['git', 'node', 'npm', 'claude'],
      approvals: (Object.keys(DEMO_TOOLS) as ToolName[]).map((tool) => ({
        tool,
        path: DEMO_TOOLS[tool],
        sha256: DEMO_TOOL_HASH,
      })),
      operatorUid: uid(),
      forbiddenRoots: ['/demo/repository', '/demo/worktree', '/demo/run', '/demo/vault'],
      callerPath: '/demo/caller/bin:/usr/bin:/bin',
      probes: {
        lstat: toolStat,
        acl: () => 'none',
        sha256: () => DEMO_TOOL_HASH,
        lookup: (_path: string, tool: ToolName) => DEMO_TOOLS[tool],
      },
    });
    if (!startup.ok) {
      return startup.check;
    }
    demoToolRecord = startup.record;
  }
  const checked = validateToolsBeforeChild({
    kind,
    record: demoToolRecord,
    forbiddenRoots: ['/demo/repository', '/demo/worktree', '/demo/run', '/demo/vault'],
    probes: { lstat: toolStat, acl: () => 'none' },
  });
  return checked.ok ? undefined : checked.check;
}

/** Writer checks with synthetic process and `lsof` probes; real snapshots. */
function writerChecks(paths: DemoPaths) {
  return runWriterChecks({
    groupMembers: () => [],
    openFileHolders: () => [],
    selfPid: 1,
    snapshot: () => {
      const collected = collectWorktree(paths);
      if (collected === undefined) {
        throw new Error('snapshot incomplete');
      }
      return collected;
    },
    waitQuietInterval: () => undefined,
  });
}

/** Real containment checks for the change policy, segment by segment. */
function locationOf(
  paths: DemoPaths,
  what: 'parent' | 'link' | 'directory',
): (path: string) => 'inside' | 'outside' | 'unknown' {
  const root = realpathSync(paths.worktree);
  return (path: string) => {
    try {
      const target = what === 'parent' ? dirname(join(root, path)) : join(root, path);
      const resolved = deepestRealpath(target);
      return resolved === root || resolved.startsWith(`${root}/`) ? 'inside' : 'outside';
    } catch {
      return 'unknown';
    }
  };
}

/**
 * `realpath` of `path`, or, for a path that does not exist yet, of its
 * deepest existing ancestor.
 */
function deepestRealpath(path: string): string {
  for (let probe = path; ; probe = dirname(probe)) {
    try {
      return realpathSync(probe);
    } catch (error) {
      if (probe === '/') {
        throw error;
      }
    }
  }
}

/** The worktree's inventory: tracked unless under `test-results/` (ignored). */
function collectWorktree(paths: DemoPaths): Inventory | undefined {
  const result = collectInventory(realpathSync(paths.worktree), {
    classify: (path) => (path.startsWith('test-results/') ? 'ignored' : 'tracked'),
  });
  return result.ok ? result.inventory : undefined;
}

const OPENAI_INPUTS: OpenAiInputs = Object.freeze({
  model: 'demo-model',
  clock: '2026-12-01T11:00:00Z',
  priceTakenAt: '2026-12-01T00:00:00Z',
  rates: Object.freeze({ input: 2_000_000n, cachedInput: 500_000n, output: 8_000_000n }),
  bytesPerToken: 4,
  maxPriceAgeSeconds: 86_400,
  inputBytes: 4_000,
  maxInputBytes: 100_000,
  maxOutputTokens: 1_000,
  allowance: 1_000_000n,
});

/** Synthetic budget records; the ledger recomputes every derived figure. */
const FAKE_BUDGET = {
  reserved: (attemptId: string, callType: 'plan' | 'review'): BudgetRecord => ({
    type: 'budget_reserved',
    provider: 'openai',
    attemptId,
    callType,
    inputs: OPENAI_INPUTS,
    estimatedInputTokens: 1_000,
    reserved: 10_000n,
  }),
  settled: (attemptId: string): BudgetRecord => ({
    type: 'budget_settled',
    provider: 'openai',
    attemptId,
    usageStatus: 'reported',
    reportedUsage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 500 },
    committed: 5_300n,
    exceededEstimate: false,
  }),
  claudeReserved: (invocationId: string): BudgetRecord => ({
    type: 'budget_reserved',
    provider: 'claude_code',
    invocationId,
    inputs: { cap: 2_000_000n, allowance: 10_000_000n },
    reserved: 2_000_000n,
  }),
  claudeSettled: (invocationId: string): BudgetRecord => ({
    type: 'budget_settled',
    provider: 'claude_code',
    invocationId,
    reportedStatus: 'reported',
    reportedCost: 1_500_000n,
    debited: 2_000_000n,
    reportedExceedsCap: false,
  }),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cliDeps(paths: DemoPaths, repositoryRoot: string) {
  return {
    home: paths.home,
    uid: uid(),
    cwd: paths.vault,
    fs: nodeRunStoreFs,
    repositoryRoot,
  };
}

function uid(): number {
  return process.getuid?.() ?? -1;
}

function openStore(paths: DemoPaths): RunStore {
  const store = openRunStore(nodeRunStoreFs, paths.stateDir, uid());
  if (!store.ok) {
    throw new Error(`demo store refused: ${store.code}`);
  }
  return store.value;
}

function withLock(
  store: RunStore,
  lines: string[],
  body: (lock: TaskLock) => DemoOutput,
): DemoOutput {
  const lock = acquireTaskLock(store, DEMO_TASK_ID);
  if (!lock.ok) {
    return fail(lines, `task lock refused: ${lock.code}`);
  }
  try {
    return body(lock.value);
  } catch (error) {
    if (error instanceof DemoStepError) {
      return fail(lines, error.message);
    }
    throw error;
  } finally {
    const released = releaseTaskLock(lock.value);
    if (!released.ok) {
      lines.push(`lock release failed: ${released.code}`);
    }
  }
}

/** A refused append ends the demo step (`DemoStepError`). */
function append(lock: TaskLock, event: RecordEvent, lines: string[]): VerifiedRun {
  const result = appendEvent(lock, DEMO_RUN_ID, event, DEMO_AT);
  if (!result.ok) {
    throw new DemoStepError(`event ${event.type} refused: ${result.code}`);
  }
  lines.push(`event: ${event.type}`);
  return result.value;
}

/** One budget event on the run's fresh verified read (`basis`). */
function budget(lock: TaskLock, basis: VerifiedRun, record: BudgetRecord): VerifiedRun {
  const result = appendBudgetEvent(lock, basis, { type: 'budget', record }, DEMO_AT);
  if (!result.ok) {
    throw new DemoStepError(`budget event refused: ${result.code}`);
  }
  return result.value.run;
}

/** A demo step that cannot continue; reported, never retried. */
class DemoStepError extends Error {}

function readNoteDigest(paths: DemoPaths) {
  const result = validateTaskNote(readFileSync(paths.notePath));
  const document = taskInputDocumentFor(result);
  if (!result.valid || document === undefined) {
    return undefined;
  }
  return {
    digest: document.sha256,
    note: result.note,
    risk: result.note.risk,
    maxRepairRounds: result.note.maxRepairRounds,
  };
}

function writeWorktreeFile(paths: DemoPaths, relative: string, content: string): void {
  const path = join(paths.worktree, relative);
  mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
  writeFileSync(path, content);
  chmodSync(path, 0o644);
}

const BASELINE_FILE = 'demo-round-inventories.json';

/** Keeps the round's pre-child inventory and I1 between driver steps. */
function writeBaseline(paths: DemoPaths, previous: Inventory, afterChild: Inventory): void {
  writeFileSync(
    join(paths.fixture, BASELINE_FILE),
    JSON.stringify({ previous: previous.entries, afterChild: afterChild.entries }),
    { mode: 0o600 },
  );
}

function readBaseline(
  paths: DemoPaths,
): { readonly previous: Inventory; readonly afterChild: Inventory } | undefined {
  try {
    const saved = JSON.parse(readFileSync(join(paths.fixture, BASELINE_FILE), 'utf8')) as {
      previous: unknown;
      afterChild: unknown;
    };
    const previous = validateSaved(saved.previous);
    const afterChild = validateSaved(saved.afterChild);
    return previous === undefined || afterChild === undefined
      ? undefined
      : { previous, afterChild };
  } catch {
    return undefined;
  }
}

/** Revalidated: the saved file is fixture data, not trusted state. */
function validateSaved(entries: unknown): Inventory | undefined {
  const result = validateInventory(entries);
  return result.ok ? result.inventory : undefined;
}

function lstatOrUndefined(path: string): object | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function existsFile(path: string): boolean {
  return lstatOrUndefined(path) !== undefined;
}

function noteIdentity(paths: DemoPaths): { sha: string; ino: number; mtimeMs: number } {
  const info = statSync(paths.notePath);
  return { sha: sha256(readFileSync(paths.notePath)), ino: info.ino, mtimeMs: info.mtimeMs };
}

function valueAfter(lines: readonly string[], prefix: string): string | undefined {
  const line = lines.find((item) => item.startsWith(prefix));
  return line?.slice(prefix.length);
}

function resolveFixture(fixture: string): string | undefined {
  if (typeof fixture !== 'string' || !fixture.startsWith('/')) {
    return undefined;
  }
  try {
    const real = realpathSync(fixture);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fail(lines: string[], message: string): DemoOutput {
  lines.push(`demo error: ${message}`);
  return { exitCode: 1, lines };
}
