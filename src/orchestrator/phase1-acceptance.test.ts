/**
 * Offline Phase 1 acceptance flow (ADR-0014 sections 3, 6, 8 to 12 and 13).
 * Every gate runs end to end against a real run store in a fresh temporary
 * directory, driven by deterministic fakes: a fake planner and reviewer in
 * place of OpenAI, a fake implementer in place of Claude Code, a fake
 * verifier, an in-memory worktree, and synthetic tool, `lsof`, process and
 * file-system observations. There is no model call, no Keychain access, no
 * provider credential, no network, no child process and no real worktree.
 *
 * The driver below is test code. It composes the Phase 1 modules in the
 * order the ADR gives (plan, approval, round start, high-risk round gate,
 * child, writer checks, inventories, verification, change policy, scan,
 * cleanup, review, summary); the live command layer that will do the same
 * with real clients is Phase 3 work.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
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

import { checkRoundStart } from './approval-binding.ts';
import { approvePlan } from './approve-plan.ts';
import { approveRound, type ObserveChanges } from './approve-round.ts';
import type { BudgetRecord, OpenAiInputs } from './budget-record.ts';
import { validateInventory, type Inventory } from './change-inventory.ts';
import {
  checkBaseline,
  checkCleanup,
  classifyRound,
  validateGeneratedOutputDirs,
} from './change-policy.ts';
import { decideChangeSet, guardOutbound } from './credential-scan.ts';
import type { BlockReason, PauseReason, RunState } from './lifecycle.ts';
import { checkNpmPreflight } from './npm-preflight.ts';
import { checkRoundAuthority } from './round-approval.ts';
import { computeChangesDigest } from './round-evidence.ts';
import {
  roundEvidenceFor,
  summaryCollisionFor,
  type RecordEvent,
  type RunGenesis,
  type VerifiedRun,
} from './run-record.ts';
import {
  acquireTaskLock,
  appendBudgetEvent,
  appendEvent,
  createRun,
  inspectRoundById,
  nodeRunStoreFs,
  openRunStore,
  publishPlan,
  publishRoundEvidence,
  readPlanFileDigest,
  readRoundForDecision,
  readRunForDecision,
  releaseTaskLock,
  type RunStore,
  type RunStoreFs,
  type TaskLock,
} from './run-store.ts';
import { nodeSummaryFs, writeSummaryNote, type SummaryFs } from './summary-note.ts';
import { taskInputDocumentFor } from './task-input-digest.ts';
import { validateTaskNote } from './task-note.ts';
import {
  validateToolsAtStartup,
  validateToolsBeforeChild,
  type StatObservation,
  type ToolRecord,
} from './tool-policy.ts';
import { CONFIG_RELATIVE_PATH } from './validate-cli.ts';
import { runWriterChecks } from './writer-checks.ts';

// ---------------------------------------------------------------------------
// World: synthetic HOME, configuration, store, vault and repository root
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK = 'acceptance-canary';
const BASE_COMMIT = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';
const AT = '2026-12-01T10:00:00Z';
const PLAN = Object.freeze({
  plan_schema_version: 1,
  summary: 'Document the synthetic feature.',
  steps: [{ title: 'Write the guide', detail: 'Add docs/guide.md with the synthetic text.' }],
  intended_paths: ['docs/guide.md'],
  behaviour_change: false,
  acceptance_checks: ['npm run verify passes'],
  open_questions: [],
});

interface NoteOptions {
  readonly risk?: 'normal' | 'high';
  readonly maxRepairRounds?: 0 | 1 | 2;
  readonly objective?: string;
}

function noteText(options: NoteOptions = {}): string {
  const { risk = 'normal', maxRepairRounds = 2, objective = 'Synthetic objective.' } = options;
  return `---
task_id: ${TASK}
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: ${risk}
allowed_paths:
  - 'docs/**'
max_repair_rounds: ${String(maxRepairRounds)}
---

# Objective

${objective}

# Background

Synthetic background.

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
  readonly stateDir: string;
  readonly vault: string;
  readonly notePath: string;
  readonly summaryDir: string;
  readonly noteBytes: Buffer;
  readonly noteIdentity: string;
}

function world(t: TestContext, options: NoteOptions = {}): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-accept-')));
  chmodSync(base, 0o700);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const vault = join(base, 'vault');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  mkdirSync(join(vault, 'tasks'), { recursive: true, mode: 0o700 });
  const summaryDir = join(vault, 'summaries');
  mkdirSync(summaryDir, { mode: 0o700 });
  const notePath = join(vault, 'tasks', `${TASK}.md`);
  writeFileSync(notePath, noteText(options), { mode: 0o600 });
  const info = statSync(notePath);
  return {
    base,
    stateDir,
    vault,
    notePath,
    summaryDir,
    noteBytes: readFileSync(notePath),
    noteIdentity: `${String(info.ino)}:${String(info.mtimeMs)}`,
  };
}

/** The note's bytes, inode and modification time are what they were. */
function assertNoteUnchanged(w: World): void {
  assert.deepEqual(readFileSync(w.notePath), w.noteBytes);
  const info = statSync(w.notePath);
  assert.equal(`${String(info.ino)}:${String(info.mtimeMs)}`, w.noteIdentity);
}

function sha(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

// ---------------------------------------------------------------------------
// Write spy: no code path may open the task note for writing
// ---------------------------------------------------------------------------

const WRITE_OPERATIONS = [
  'mkdir',
  'openNew',
  'openAppend',
  'openDirectory',
  'rename',
  'unlink',
  'createExclusive',
] as const;

interface Spy {
  readonly writes: string[];
  readonly reads: string[];
}

/**
 * A plain copy of `fs` whose every function records the path it is given.
 * A copy rather than a proxy: the real adapters are frozen objects.
 */
function spyFs<T extends object>(fs: T, spy: Spy): T {
  const copy: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(fs)) {
    if (typeof value !== 'function') {
      copy[name] = value;
      continue;
    }
    copy[name] = (...args: unknown[]) => {
      const path = args[0];
      if (typeof path === 'string') {
        const list = (WRITE_OPERATIONS as readonly string[]).includes(name)
          ? spy.writes
          : spy.reads;
        list.push(`${name} ${path}`);
      }
      if (name === 'rename' && typeof args[1] === 'string') {
        spy.writes.push(`rename-to ${args[1]}`);
      }
      return (value as (...a: unknown[]) => unknown)(...args);
    };
  }
  return Object.freeze(copy) as T;
}

function assertNoteNeverWritten(w: World, spy: Spy): void {
  for (const entry of spy.writes) {
    assert.ok(!entry.endsWith(` ${w.notePath}`), `write operation on the task note: ${entry}`);
    assert.ok(!entry.includes(join(w.vault, 'tasks')), `write in the task folder: ${entry}`);
  }
  // The note is read, through the read-only boundary only.
  assert.ok(spy.reads.some((entry) => entry.endsWith(` ${w.notePath}`)));
}

// ---------------------------------------------------------------------------
// In-memory worktree
// ---------------------------------------------------------------------------

interface WorktreeFile {
  content: string;
  mode: number;
  classification: 'tracked' | 'untracked' | 'ignored';
  kind: 'file' | 'symlink';
}

type Worktree = Map<string, WorktreeFile>;

function newWorktree(): Worktree {
  return new Map<string, WorktreeFile>([
    [
      'README.md',
      { content: 'Synthetic readme.\n', mode: 0o644, classification: 'tracked', kind: 'file' },
    ],
    ['package.json', { content: '{}\n', mode: 0o644, classification: 'tracked', kind: 'file' }],
    [
      'docs/index.md',
      { content: 'Index.\n', mode: 0o644, classification: 'tracked', kind: 'file' },
    ],
  ]);
}

function entries(wt: Worktree): unknown[] {
  return [...wt.entries()].map(([path, file]) => {
    const bytes = new TextEncoder().encode(file.content);
    const base = {
      path,
      classification: file.classification,
      kind: file.kind,
      mode: file.mode,
      size: bytes.length,
      sha256: sha(bytes),
    };
    return file.kind === 'symlink' ? { ...base, target: file.content } : base;
  });
}

function inventoryOf(wt: Worktree): Inventory {
  const result = validateInventory(entries(wt));
  assert.ok(result.ok, JSON.stringify(result));
  return result.inventory;
}

/** A unified diff of `wt` against `base`, added lines only, as opaque bytes. */
function diffOf(base: Inventory, wt: Worktree): Uint8Array {
  const before = new Map(base.entries.map((entry) => [entry.path, entry.sha256]));
  const lines: string[] = [];
  for (const [path, file] of [...wt.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (before.get(path) !== sha(file.content)) {
      lines.push(`--- a/${path}`, `+++ b/${path}`, '@@ -0,0 +1 @@');
      for (const line of file.content.split('\n').filter((l) => l !== '')) {
        lines.push(`+${line}`);
      }
    }
  }
  return new TextEncoder().encode(lines.length === 0 ? '' : `${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------
// Synthetic tools (no real tool is inspected)
// ---------------------------------------------------------------------------

const TOOL_PATHS = Object.freeze({
  git: '/opt/synthetic/bin/git',
  node: '/opt/synthetic/bin/node',
  npm: '/opt/synthetic/lib/node_modules/npm/bin/npm-cli.js',
  claude: '/opt/synthetic/bin/claude',
});
const TOOL_HASH = 'a'.repeat(64);
const WORKTREE_PATH = '/work/orch/acceptance-canary';
const FORBIDDEN_ROOTS = ['/work/repo', WORKTREE_PATH, '/work/state', '/work/vault'];

function stat(kind: StatObservation['kind'], mode: number, ino: bigint): StatObservation {
  return { kind, uid: 0, mode, dev: 1n, ino, size: 4096n, mtimeNs: 1n, ctimeNs: 1n };
}

interface ToolWorld {
  /** Paths whose lstat shows a group-writable file, to make a check fail. */
  writable: Set<string>;
  /** The caller `PATH` lookup result for npm, when shadowed. */
  shadowNpm?: string;
}

function toolProbes(tw: ToolWorld) {
  const files = new Map<string, bigint>(
    Object.values(TOOL_PATHS).map((path, i) => [path, BigInt(100 + i)]),
  );
  const lstat = (path: string): StatObservation | undefined => {
    const ino = files.get(path);
    if (ino !== undefined) {
      return stat('file', tw.writable.has(path) ? 0o775 : 0o755, ino);
    }
    const isDir = Object.values(TOOL_PATHS).some(
      (tool) => path === '/' || tool.startsWith(`${path}/`),
    );
    return isDir ? stat('directory', 0o755, BigInt(path.length)) : undefined;
  };
  return {
    lstat,
    acl: () => 'none' as const,
    sha256: () => TOOL_HASH,
    lookup: (_callerPath: string, tool: keyof typeof TOOL_PATHS) =>
      tool === 'npm' && tw.shadowNpm !== undefined ? tw.shadowNpm : TOOL_PATHS[tool],
  };
}

/** Before a child only `lstat` and the ACL probe are taken. */
function childProbes(tw: ToolWorld) {
  const { lstat, acl } = toolProbes(tw);
  return { lstat, acl };
}

function startupTools(tw: ToolWorld) {
  return validateToolsAtStartup({
    tools: ['git', 'node', 'npm', 'claude'],
    approvals: Object.entries(TOOL_PATHS).map(([tool, path]) => ({
      tool: tool as keyof typeof TOOL_PATHS,
      path,
      sha256: TOOL_HASH,
    })),
    operatorUid: UID,
    forbiddenRoots: FORBIDDEN_ROOTS,
    callerPath: '/synthetic/caller/bin:/usr/bin:/bin',
    probes: toolProbes(tw),
  });
}

// ---------------------------------------------------------------------------
// Budget records (figures recomputed by the ledger on every append)
// ---------------------------------------------------------------------------

const OPENAI_INPUTS: OpenAiInputs = Object.freeze({
  model: 'gpt-test',
  clock: '2026-11-30T12:00:00Z',
  priceTakenAt: '2026-11-30T00:00:00Z',
  rates: Object.freeze({ input: 2_000_000n, cachedInput: 500_000n, output: 8_000_000n }),
  bytesPerToken: 4,
  maxPriceAgeSeconds: 86_400,
  inputBytes: 4_000,
  maxInputBytes: 100_000,
  maxOutputTokens: 1_000,
  allowance: 1_000_000n,
});

const BUDGET = {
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
  /** An allowance of 5000 cannot hold a 10000 reservation. */
  insufficient: (attemptId: string, callType: 'plan' | 'review'): BudgetRecord => ({
    type: 'budget_refused',
    provider: 'openai',
    attemptId,
    callType,
    reason: 'budget_insufficient',
    detail: 'balance',
    evidence: 'recomputed_from_inputs',
    inputs: { ...OPENAI_INPUTS, allowance: 5_000n },
  }),
  /** A price older than its maximum age. */
  stale: (attemptId: string, callType: 'plan' | 'review'): BudgetRecord => ({
    type: 'budget_refused',
    provider: 'openai',
    attemptId,
    callType,
    reason: 'cost_not_estimable',
    detail: 'price_stale',
    evidence: 'recomputed_from_inputs',
    inputs: { ...OPENAI_INPUTS, clock: '2026-12-02T00:00:01Z' },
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
  claudeInsufficient: (invocationId: string): BudgetRecord => ({
    type: 'budget_refused',
    provider: 'claude_code',
    invocationId,
    reason: 'budget_insufficient',
    detail: 'balance',
    evidence: 'recomputed_from_inputs',
    inputs: { cap: 2_000_000n, allowance: 1_000_000n },
  }),
};

// ---------------------------------------------------------------------------
// Scenario and fakes
// ---------------------------------------------------------------------------

type Verdict = 'pass' | 'changes_requested';

interface Scenario {
  /** The fake implementer: changes the worktree for round `round`. */
  readonly implement: (wt: Worktree, round: number) => void;
  /** The fake reviewer's verdict for each round, in order. */
  readonly verdicts?: readonly Verdict[];
  /** The fake verifier: writes generated output by default. */
  readonly verify?: (wt: Worktree, round: number) => void;
  /** Budget refusals by call, if any. */
  readonly refuse?: {
    readonly plan?: 'insufficient';
    readonly claude?: number;
    readonly review?: 'stale';
  };
  /** A writer is still active before I1 of this round (`lsof` holder). */
  readonly writerActiveBeforeI1?: number;
  /** Tool problems before the npm child. */
  readonly tools?: ToolWorld;
  /** Paths whose `lstat` exists for the npm preflight. */
  readonly npmPresent?: readonly string[];
  /** A verifier output changed between I2 and cleanup. */
  readonly outputChangedBeforeCleanup?: boolean;
}

interface Context {
  readonly w: World;
  readonly store: RunStore;
  readonly runId: string;
  readonly scenario: Scenario;
  readonly wt: Worktree;
  readonly fs: RunStoreFs;
  readonly summaryFs: SummaryFs;
  readonly spy: Spy;
  readonly outputDirs: Extract<
    ReturnType<typeof validateGeneratedOutputDirs>,
    { ok: true }
  >['outputDirs'];
  readonly tools: ToolRecord;
  /** The last accepted inventory: the baseline, then each round's I1. */
  accepted: Inventory;
  afterChild: Inventory | undefined;
  repairText: string | undefined;
  /** Every outcome the driver observed, for assertions. */
  readonly log: string[];
}

function lockOf(ctx: Context): TaskLock {
  const lock = acquireTaskLock(ctx.store, TASK);
  assert.ok(lock.ok, JSON.stringify(lock));
  return lock.value;
}

function underLock<T>(ctx: Context, body: (lock: TaskLock) => T): T {
  const lock = lockOf(ctx);
  try {
    return body(lock);
  } finally {
    assert.ok(releaseTaskLock(lock).ok);
  }
}

function append(ctx: Context, lock: TaskLock, event: RecordEvent): VerifiedRun {
  const result = appendEvent(lock, ctx.runId, event, AT);
  assert.ok(result.ok, `${event.type}: ${JSON.stringify(result)}`);
  ctx.log.push(
    event.type === 'run_blocked' || event.type === 'violation' || event.type === 'budget_paused'
      ? `${event.type}:${event.reason}`
      : event.type,
  );
  return result.value;
}

function budget(ctx: Context, lock: TaskLock, record: BudgetRecord): void {
  const basis = readRunForDecision(lock, ctx.runId);
  assert.ok(basis.ok);
  const result = appendBudgetEvent(lock, basis.value, { type: 'budget', record }, AT);
  assert.ok(result.ok, `${record.type}: ${JSON.stringify(result)}`);
}

/** A refusal and its paired pause, then stop. */
function budgetRefused(
  ctx: Context,
  lock: TaskLock,
  record: BudgetRecord,
  reason: PauseReason,
): void {
  budget(ctx, lock, record);
  append(ctx, lock, { type: 'budget_paused', reason });
}

function noteNow(ctx: Context): { taskPath: string; taskInputDigest: string } {
  const document = taskInputDocumentFor(validateTaskNote(readFileSync(ctx.w.notePath)));
  assert.ok(document !== undefined);
  return { taskPath: ctx.w.notePath, taskInputDigest: document.sha256 };
}

function block(ctx: Context, lock: TaskLock, reason: BlockReason): 'stop' {
  append(ctx, lock, { type: 'run_blocked', reason });
  return 'stop';
}

/** The writer checks with synthetic process and `lsof` probes over the worktree. */
function writerChecks(ctx: Context, active: boolean) {
  return runWriterChecks({
    groupMembers: () => [],
    openFileHolders: () => (active ? [{ pid: 4242, inside: true }] : [{ pid: 1, inside: true }]),
    selfPid: 1,
    snapshot: () => inventoryOf(ctx.wt),
    waitQuietInterval: () => undefined,
  });
}

/** One driver step under the lock; `stop` when the run waits or ends. */
function step(ctx: Context): 'continue' | 'stop' {
  return underLock(ctx, (lock) => {
    const read = readRunForDecision(lock, ctx.runId);
    assert.ok(read.ok, JSON.stringify(read));
    const run = read.value;
    const { state, round, risk } = run.position;
    const { scenario } = ctx;
    switch (state) {
      case 'planning': {
        if (scenario.refuse?.plan === 'insufficient') {
          budgetRefused(ctx, lock, BUDGET.insufficient('plan-1', 'plan'), 'budget_insufficient');
          return 'stop';
        }
        // The outbound request body is scanned before it is sent.
        const body = new TextEncoder().encode(
          JSON.stringify({ task: noteNow(ctx).taskInputDigest }),
        );
        assert.deepEqual(guardOutbound('openai-plan-request', body), { send: true });
        budget(ctx, lock, BUDGET.reserved('plan-1', 'plan'));
        budget(ctx, lock, BUDGET.settled('plan-1'));
        const basis = readRunForDecision(lock, ctx.runId);
        assert.ok(basis.ok);
        const published = publishPlan(lock, basis.value, PLAN, AT);
        assert.ok(published.ok, JSON.stringify(published));
        ctx.log.push('plan_ready');
        return 'stop';
      }
      case 'plan_approved':
      case 'repairing': {
        // Before every round: the binding still holds for the note and plan.
        const planFile = readPlanFileDigest(lock, ctx.runId);
        assert.ok(planFile.ok);
        const decision = checkRoundStart({
          runId: ctx.runId,
          binding: run.binding,
          ...noteNow(ctx),
          planDigest: planFile.value.digest,
          baseCommit: BASE_COMMIT,
        });
        if (!decision.ok) {
          ctx.log.push(`round_start:${decision.code}`);
          if (decision.code === 'approval_invalidated') {
            append(ctx, lock, { type: 'inputs_changed' });
          }
          return 'stop';
        }
        if (state === 'plan_approved') {
          // The baseline: no symlink may resolve outside the worktree.
          const baseline = checkBaseline(ctx.accepted, {
            symlinkLocation: (path) =>
              ctx.wt.get(path)?.content.startsWith('/') ? 'outside' : 'inside',
          });
          if (!baseline.ok) {
            return block(ctx, lock, baseline.reason);
          }
        }
        const started = append(ctx, lock, { type: 'start_round' });
        if (started.position.state === 'awaiting_round_approval') {
          const published = publishRoundEvidence(
            lock,
            started,
            {
              inventory: entries(ctx.wt),
              diff: diffOf(ctx.accepted, ctx.wt),
              // Only round 0 starts here; repairs reach their gate through review.
              repairText: undefined,
            },
            AT,
          );
          assert.ok(published.ok, JSON.stringify(published));
          ctx.log.push(`round_ready:${String(started.position.round)}`);
          return 'stop';
        }
        return 'continue';
      }
      case 'implementing': {
        // Round authority: the binding, and for high risk this round's own
        // bound approval with unchanged round file and worktree.
        const planFile = readPlanFileDigest(lock, ctx.runId);
        assert.ok(planFile.ok);
        let roundDigest: string | undefined;
        if (risk === 'high') {
          // The round file as it is now, verified against the anchored evidence.
          const roundRead = readRoundForDecision(lock, ctx.runId, round);
          roundDigest = roundRead.ok ? roundRead.value.artifacts.roundDigest : undefined;
        }
        const changes = computeChangesDigest(entries(ctx.wt), diffOf(ctx.accepted, ctx.wt));
        assert.ok(changes.ok);
        const authority = checkRoundAuthority(run, {
          ...noteNow(ctx),
          planDigest: planFile.value.digest,
          roundDigest,
          changesDigest: risk === 'high' ? changes.value.digest : undefined,
        });
        if (!authority.ok) {
          ctx.log.push(`authority:${authority.code}`);
          return 'stop';
        }
        const tools = validateToolsBeforeChild({
          kind: 'claude',
          record: ctx.tools,
          forbiddenRoots: FORBIDDEN_ROOTS,
          probes: childProbes(scenario.tools ?? { writable: new Set() }),
        });
        if (!tools.ok) {
          return block(ctx, lock, 'tool_path_not_approved');
        }
        if (scenario.refuse?.claude === round) {
          budgetRefused(
            ctx,
            lock,
            BUDGET.claudeInsufficient(`claude-${String(round)}`),
            'budget_insufficient',
          );
          return 'stop';
        }
        budget(ctx, lock, BUDGET.claudeReserved(`claude-${String(round)}`));
        scenario.implement(ctx.wt, round);
        budget(ctx, lock, BUDGET.claudeSettled(`claude-${String(round)}`));
        const writers = writerChecks(ctx, scenario.writerActiveBeforeI1 === round);
        if (!writers.ok) {
          return block(ctx, lock, writers.reason);
        }
        ctx.afterChild = writers.inventory;
        append(ctx, lock, { type: 'implementation_finished' });
        return 'continue';
      }
      case 'verifying': {
        const afterChild = ctx.afterChild;
        assert.ok(afterChild !== undefined);
        const tools = validateToolsBeforeChild({
          kind: 'npm',
          record: ctx.tools,
          forbiddenRoots: FORBIDDEN_ROOTS,
          probes: childProbes(scenario.tools ?? { writable: new Set() }),
        });
        if (!tools.ok) {
          ctx.log.push(`tool:${tools.check}`);
          return block(ctx, lock, 'tool_path_not_approved');
        }
        const present = new Set(scenario.npmPresent ?? []);
        const preflight = checkNpmPreflight({
          npmPath: TOOL_PATHS.npm,
          worktree: WORKTREE_PATH,
          probes: { lstat: (path) => (present.has(path) ? {} : undefined) },
        });
        if (!preflight.ok) {
          return block(ctx, lock, preflight.code);
        }
        (scenario.verify ?? defaultVerify)(ctx.wt, round);
        const writers = writerChecks(ctx, false);
        if (!writers.ok) {
          return block(ctx, lock, writers.reason);
        }
        const afterVerification = writers.inventory;
        const classified = classifyRound({
          previous: ctx.accepted,
          afterChild,
          afterVerification,
          scope: { risk, allowedPaths: ['docs/**'] },
          generatedOutputDirs: ctx.outputDirs,
          probes: {
            parentLocation: () => 'inside',
            symlinkLocation: (path: string) =>
              ctx.wt.get(path)?.content.startsWith('/') ? 'outside' : 'inside',
            directoryLocation: () => 'inside',
          },
        });
        if (!classified.ok) {
          ctx.log.push(
            `findings:${classified.findings.map((f) => `${f.rule}@${f.path}`).join(',')}`,
          );
          append(ctx, lock, { type: 'violation', reason: classified.reason });
          return 'stop';
        }
        // The change set is scanned; a finding blocks and no diff.patch is written.
        const changed = classified.childChanges.filter((c) => c.change !== 'deleted');
        const scan = decideChangeSet({
          files: changed.map((c) => ({
            path: c.path,
            bytes: new TextEncoder().encode(ctx.wt.get(c.path)?.content ?? ''),
          })),
          diff: diffOf(ctx.accepted, ctx.wt),
        });
        if (scan.status === 'blocked') {
          assert.equal(scan.diffPatchAllowed, false);
          ctx.log.push(
            `scan:${scan.findings.map((f) => `${f.check}@${String(f.path)}:${String(f.line)}`).join(',')}`,
          );
          append(ctx, lock, { type: 'violation', reason: scan.reason });
          return 'stop';
        }
        if (scenario.outputChangedBeforeCleanup === true) {
          for (const output of classified.verifierOutputs) {
            const file = ctx.wt.get(output.path);
            if (file !== undefined) {
              file.content += 'late write\n';
            }
          }
        }
        const cleanup = checkCleanup(classified.verifierOutputs, {
          rehashOutput: (path: string) => {
            const file = ctx.wt.get(path);
            return file === undefined ? null : sha(file.content);
          },
        });
        if (!cleanup.ok) {
          append(ctx, lock, { type: 'violation', reason: cleanup.reason });
          return 'stop';
        }
        for (const output of classified.verifierOutputs) {
          ctx.wt.delete(output.path);
        }
        // The next round starts from I1.
        ctx.accepted = afterChild;
        append(ctx, lock, { type: 'verification_passed' });
        return 'continue';
      }
      case 'reviewing': {
        const id = `review-${String(round)}`;
        if (scenario.refuse?.review === 'stale') {
          budgetRefused(ctx, lock, BUDGET.stale(id, 'review'), 'cost_not_estimable');
          return 'stop';
        }
        budget(ctx, lock, BUDGET.reserved(id, 'review'));
        budget(ctx, lock, BUDGET.settled(id));
        const verdict = scenario.verdicts?.[round] ?? 'pass';
        if (verdict === 'pass') {
          append(ctx, lock, { type: 'review_passed' });
          return 'stop';
        }
        ctx.repairText = `Repair round ${String(round + 1)}: fix the synthetic guide.\n`;
        const next = append(ctx, lock, { type: 'changes_requested' });
        return next.position.state === 'repairing'
          ? 'continue'
          : continueAfter(next.position.state);
      }
      default:
        return 'stop';
    }
  });
}

function continueAfter(state: RunState): 'continue' | 'stop' {
  // A high-risk repair publishes its evidence from awaiting_round_approval.
  return state === 'awaiting_round_approval' ? 'continue' : 'stop';
}

function defaultVerify(wt: Worktree, round: number): void {
  wt.set(`test-results/round-${String(round)}.json`, {
    content: '{"passed":true}\n',
    mode: 0o644,
    classification: 'ignored',
    kind: 'file',
  });
}

function runDirOf(ctx: Context): string {
  return join(ctx.w.stateDir, 'runs', TASK, ctx.runId);
}

/** Steps until the run waits for a human or ends; publishes awaited round evidence. */
function drive(ctx: Context): RunState {
  for (let i = 0; i < 64; i++) {
    const read = underLock(ctx, (lock) => readRunForDecision(lock, ctx.runId));
    assert.ok(read.ok);
    const { state } = read.value.position;
    if (state === 'awaiting_round_approval') {
      const recorded = roundEvidenceFor(read.value).some(
        (e) => e.round === read.value.position.round,
      );
      if (!recorded) {
        publishPending(ctx);
      }
      return 'awaiting_round_approval';
    }
    if (step(ctx) === 'stop') {
      const after = underLock(ctx, (lock) => readRunForDecision(lock, ctx.runId));
      assert.ok(after.ok);
      const now = after.value.position.state;
      if (now !== 'awaiting_round_approval') {
        return now;
      }
    }
  }
  assert.fail('the driver did not settle');
}

/** Publishes the evidence of a repair round reached through `changes_requested`. */
function publishPending(ctx: Context): void {
  underLock(ctx, (lock) => {
    const read = readRunForDecision(lock, ctx.runId);
    assert.ok(read.ok);
    const published = publishRoundEvidence(
      lock,
      read.value,
      {
        inventory: entries(ctx.wt),
        diff: diffOf(ctx.accepted, ctx.wt),
        repairText: new TextEncoder().encode(ctx.repairText ?? ''),
      },
      AT,
    );
    assert.ok(published.ok, JSON.stringify(published));
    ctx.log.push(`round_ready:${String(read.value.position.round)}`);
  });
}

function begin(t: TestContext, scenario: Scenario, note: NoteOptions = {}): Context {
  const w = world(t, note);
  const spy: Spy = { writes: [], reads: [] };
  const fs = spyFs(nodeRunStoreFs, spy);
  const summaryFs = spyFs(nodeSummaryFs, spy);
  const store = openRunStore(fs, w.stateDir, UID);
  assert.ok(store.ok);
  const outputDirs = validateGeneratedOutputDirs(['test-results', 'playwright-report']);
  assert.ok(outputDirs.ok);
  const tools = startupTools({ writable: new Set() });
  assert.ok(tools.ok, JSON.stringify(tools));
  const runId = '20261201T100000Z-0a0b0c0d';
  const wt = newWorktree();
  const ctx: Context = {
    w,
    store: store.value,
    runId,
    scenario,
    wt,
    fs,
    summaryFs,
    spy,
    outputDirs: outputDirs.outputDirs,
    tools: tools.record,
    accepted: inventoryOf(wt),
    afterChild: undefined,
    repairText: undefined,
    log: [],
  };
  underLock(ctx, (lock) => {
    const genesis: RunGenesis = {
      runId,
      taskId: TASK,
      taskPath: w.notePath,
      taskInputDigest: noteNow(ctx).taskInputDigest,
      baseCommit: BASE_COMMIT,
      risk: note.risk ?? 'normal',
      maxRepairRounds: note.maxRepairRounds ?? 2,
    };
    const created = createRun(lock, genesis, AT, { eventSchemaVersion: 3 });
    assert.ok(created.ok, JSON.stringify(created));
  });
  return ctx;
}

function approve(ctx: Context): void {
  const run = underLock(ctx, (lock) => readRunForDecision(lock, ctx.runId));
  assert.ok(run.ok);
  const report = approvePlan(
    { task: ctx.w.notePath, runId: ctx.runId, planDigest: run.value.planDigest ?? '' },
    {
      fs: ctx.fs,
      store: ctx.store,
      config: config(ctx),
      uid: UID,
      cwd: ctx.w.vault,
      now: () => AT,
    },
  );
  assert.equal(report.outcome.kind, 'approved', JSON.stringify(report.outcome));
}

function config(ctx: Context) {
  return { vaultRoot: ctx.w.vault, taskFolder: 'tasks' };
}

const observeNow =
  (ctx: Context): ObserveChanges =>
  () => ({ ok: true, inventory: entries(ctx.wt), diff: diffOf(ctx.accepted, ctx.wt) });

function approveRoundNow(ctx: Context, round: number, digest?: string) {
  const shown = inspectRoundById(ctx.store, ctx.runId, round);
  assert.ok(shown.ok, JSON.stringify(shown));
  return approveRound(
    {
      task: ctx.w.notePath,
      runId: ctx.runId,
      round: String(round),
      roundDigest: digest ?? shown.value.artifacts.roundDigest,
    },
    {
      fs: ctx.fs,
      store: ctx.store,
      config: config(ctx),
      uid: UID,
      cwd: ctx.w.vault,
      now: () => AT,
      observeChanges: observeNow(ctx),
    },
  );
}

function finalRun(ctx: Context): VerifiedRun {
  const read = underLock(ctx, (lock) => readRunForDecision(lock, ctx.runId));
  assert.ok(read.ok);
  return read.value;
}

/** Writes the typed summary note; records a collision in the run. */
function summarize(ctx: Context, reason?: string) {
  const run = finalRun(ctx);
  const outcome = writeSummaryNote(ctx.summaryFs, {
    vaultRoot: ctx.w.vault,
    summaryFolder: 'summaries',
    uid: UID,
    taskNotePath: ctx.w.notePath,
    summary: {
      task_id: TASK,
      run_id: ctx.runId,
      status: run.position.state,
      ...(reason === undefined ? {} : { pause_reason: reason }),
      started_at: AT,
      updated_at: AT,
      base_commit: BASE_COMMIT,
      branch: `feat/orch-${TASK}`,
      repair_round: run.position.round,
      max_repair_rounds: run.position.maxRepairRounds,
      task_input_digest: run.genesis.taskInputDigest,
      ...(run.planDigest === undefined ? {} : { plan_digest: run.planDigest }),
      round_digests: roundEvidenceFor(run).map((e) => ({ round: e.round, digest: e.roundDigest })),
      changed_paths: [{ path: 'docs/guide.md', change: 'added' }],
      commands: [{ id: 'npm_run_verify', exit_code: 0, duration_ms: 1200 }],
      estimated_cost: [
        { provider: 'openai', micro_usd: 10_600n },
        { provider: 'claude_code', micro_usd: 2_000_000n },
      ],
    },
  });
  if (!outcome.ok && outcome.code === 'summary_collision') {
    underLock(ctx, (lock) => append(ctx, lock, { type: 'summary_collision' }));
  }
  return outcome;
}

const writeGuide = (wt: Worktree): void => {
  wt.set('docs/guide.md', {
    content: 'Synthetic guide.\n',
    mode: 0o644,
    classification: 'untracked',
    kind: 'file',
  });
};

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

test('a docs-only normal-risk task reaches ready_for_review with every gate passed', (t) => {
  const ctx = begin(t, { implement: writeGuide });
  assert.equal(drive(ctx), 'awaiting_plan_approval', ctx.log.join(' '));
  approve(ctx);
  assert.equal(drive(ctx), 'ready_for_review', ctx.log.join(' '));
  const run = finalRun(ctx);
  assert.deepEqual(roundEvidenceFor(run), []);
  assert.deepEqual(ctx.log, [
    'plan_ready',
    'start_round',
    'implementation_finished',
    'verification_passed',
    'review_passed',
  ]);
  // The verifier output was cleaned up; the child's change is kept, uncommitted.
  assert.ok(!ctx.wt.has('test-results/round-0.json'));
  assert.ok(ctx.wt.has('docs/guide.md'));
  const summary = summarize(ctx);
  assert.ok(summary.ok, JSON.stringify(summary));
  const text = readFileSync(join(ctx.w.summaryDir, summary.fileName), 'utf8');
  assert.ok(text.includes(ctx.runId));
  assert.ok(!text.includes(PLAN.summary), 'no plan text in the summary');
  assertNoteUnchanged(ctx.w);
  assertNoteNeverWritten(ctx.w, ctx.spy);
});

test('an out-of-scope edit is blocked as a path violation, with no repair round', (t) => {
  const ctx = begin(t, {
    implement: (wt) => {
      writeGuide(wt);
      wt.set('src/app.ts', {
        content: 'export {};\n',
        mode: 0o644,
        classification: 'untracked',
        kind: 'file',
      });
    },
  });
  drive(ctx);
  approve(ctx);
  assert.equal(drive(ctx), 'blocked', ctx.log.join(' '));
  assert.ok(ctx.log.includes('violation:path_violation'));
  assert.ok(ctx.log.some((line) => line.includes('outside_scope@src/app.ts')));
  assert.equal(summarize(ctx).ok, true);
  assertNoteUnchanged(ctx.w);
  assertNoteNeverWritten(ctx.w, ctx.spy);
});

test('symlinks: a child-created link and a baseline escape both block', (t) => {
  const child = begin(t, {
    implement: (wt) => {
      wt.set('docs/link.md', {
        content: 'index.md',
        mode: 0o755,
        classification: 'untracked',
        kind: 'symlink',
      });
    },
  });
  drive(child);
  approve(child);
  assert.equal(drive(child), 'blocked', child.log.join(' '));
  assert.ok(child.log.some((line) => line.includes('symlink_change@docs/link.md')));
  assertNoteUnchanged(child.w);

  const baseline = begin(t, { implement: writeGuide });
  baseline.wt.set('docs/escape', {
    content: '/etc',
    mode: 0o755,
    classification: 'tracked',
    kind: 'symlink',
  });
  baseline.accepted = inventoryOf(baseline.wt);
  drive(baseline);
  approve(baseline);
  assert.equal(drive(baseline), 'blocked', baseline.log.join(' '));
  assert.ok(baseline.log.includes('run_blocked:symlink_escape'));
  assertNoteUnchanged(baseline.w);
});

test('a credential in the change set blocks; the finding carries no matched text', (t) => {
  const fake = `sk-${'A'.repeat(24)}`;
  const ctx = begin(t, {
    implement: (wt) => {
      wt.set('docs/guide.md', {
        content: `Key: ${fake}\n`,
        mode: 0o644,
        classification: 'untracked',
        kind: 'file',
      });
    },
  });
  drive(ctx);
  approve(ctx);
  assert.equal(drive(ctx), 'blocked', ctx.log.join(' '));
  assert.ok(ctx.log.includes('violation:credential_finding'));
  const scanLine = ctx.log.find((line) => line.startsWith('scan:')) ?? '';
  assert.match(scanLine, /C2@docs\/guide\.md:1/);
  assert.ok(!scanLine.includes(fake) && !ctx.log.join('\n').includes(fake));
  // Nothing in the run directory holds the value, and no diff.patch exists.
  const runDir = runDirOf(ctx);
  for (const name of readdirSync(runDir)) {
    assert.ok(!readFileSync(join(runDir, name), 'utf8').includes(fake), name);
  }
  assert.ok(!existsSync(join(runDir, 'diff.patch')));
  assertNoteUnchanged(ctx.w);
});

test('verifier origin: a modified existing file or a late output change blocks as unclear origin', (t) => {
  const modified = begin(t, {
    implement: writeGuide,
    verify: (wt) => {
      const readme = wt.get('README.md');
      assert.ok(readme !== undefined);
      readme.content = 'Rewritten by the verifier.\n';
    },
  });
  drive(modified);
  approve(modified);
  assert.equal(drive(modified), 'blocked', modified.log.join(' '));
  assert.ok(modified.log.includes('violation:unclear_origin'));
  assert.ok(modified.log.some((line) => line.includes('verifier_modified@README.md')));

  const late = begin(t, { implement: writeGuide, outputChangedBeforeCleanup: true });
  drive(late);
  approve(late);
  assert.equal(drive(late), 'blocked', late.log.join(' '));
  assert.ok(late.log.includes('violation:unclear_origin'));
});

test('an active writer, a changed tool and npm configuration each block before their step', (t) => {
  const writer = begin(t, { implement: writeGuide, writerActiveBeforeI1: 0 });
  drive(writer);
  approve(writer);
  assert.equal(drive(writer), 'blocked', writer.log.join(' '));
  assert.ok(writer.log.includes('run_blocked:writer_may_be_active'));
  assert.ok(!writer.log.includes('implementation_finished'));

  const tool = begin(t, {
    implement: writeGuide,
    tools: { writable: new Set([TOOL_PATHS.npm]) },
  });
  drive(tool);
  approve(tool);
  assert.equal(drive(tool), 'blocked', tool.log.join(' '));
  assert.ok(tool.log.includes('run_blocked:tool_path_not_approved'));

  for (const [present, reason] of [
    ['/opt/synthetic/lib/node_modules/npm/npmrc', 'npm_builtin_config_present'],
    [`${WORKTREE_PATH}/.npmrc`, 'project_npmrc_present'],
    ['/work/node_modules', 'npm_ancestor_bin_present'],
  ] as const) {
    const npm = begin(t, { implement: writeGuide, npmPresent: [present] });
    drive(npm);
    approve(npm);
    assert.equal(drive(npm), 'blocked', npm.log.join(' '));
    assert.ok(npm.log.includes(`run_blocked:${reason}`), npm.log.join(' '));
    assert.ok(!npm.log.includes('verification_passed'));
    assertNoteUnchanged(npm.w);
  }
  // A shadowed npm on the caller PATH fails start-up before any child.
  const shadowed = startupTools({ writable: new Set(), shadowNpm: '/synthetic/caller/bin/npm' });
  assert.deepEqual(shadowed, {
    ok: false,
    code: 'tool_path_not_approved',
    tool: 'npm',
    check: 'lookup_mismatch',
  });
});

test('high risk: every round waits for its own approval; replayed order confers none', (t) => {
  const ctx = begin(
    t,
    {
      implement: (wt, round) => {
        wt.set('docs/guide.md', {
          content: `Synthetic guide, round ${String(round)}.\n`,
          mode: 0o644,
          classification: 'untracked',
          kind: 'file',
        });
      },
      verdicts: ['changes_requested', 'pass'],
    },
    { risk: 'high', maxRepairRounds: 1 },
  );
  drive(ctx);
  approve(ctx);
  // Round 0 stops before the child, with its evidence published.
  assert.equal(drive(ctx), 'awaiting_round_approval', ctx.log.join(' '));
  assert.ok(!ctx.log.includes('implementation_finished'));
  // Stepping again changes nothing: a high-risk round never starts by itself.
  assert.equal(drive(ctx), 'awaiting_round_approval', ctx.log.join(' '));
  // A wrong digest is refused; the worktree changing after evidence is stale.
  const wrong = approveRoundNow(ctx, 0, 'b'.repeat(64));
  assert.deepEqual(wrong.outcome, { kind: 'refused', code: 'round_digest_mismatch' });
  ctx.wt.set('docs/extra.md', {
    content: 'x\n',
    mode: 0o644,
    classification: 'untracked',
    kind: 'file',
  });
  const stale = approveRoundNow(ctx, 0);
  assert.deepEqual(stale.outcome, { kind: 'refused', code: 'changes_stale' });
  ctx.wt.delete('docs/extra.md');
  assert.equal(approveRoundNow(ctx, 0).outcome.kind, 'approved');
  // Round 0 runs, review requests changes, and round 1 waits again.
  assert.equal(drive(ctx), 'awaiting_round_approval', ctx.log.join(' '));
  const waiting = finalRun(ctx);
  assert.equal(waiting.position.round, 1);
  assert.deepEqual(
    roundEvidenceFor(waiting).map((e) => [e.round, e.approved]),
    [
      [0, true],
      [1, false],
    ],
  );
  // Round 0's approval does not cover round 1.
  const reused = approveRoundNow(ctx, 1, roundEvidenceFor(waiting)[0]?.roundDigest);
  assert.deepEqual(reused.outcome, { kind: 'refused', code: 'round_digest_mismatch' });
  const shown = inspectRoundById(ctx.store, ctx.runId, 1);
  assert.ok(shown.ok);
  assert.equal(shown.value.artifacts.kind, 'repair');
  assert.equal(shown.value.artifacts.instructions, ctx.repairText);
  assert.equal(approveRoundNow(ctx, 1).outcome.kind, 'approved');
  assert.equal(drive(ctx), 'ready_for_review', ctx.log.join(' '));
  assertNoteUnchanged(ctx.w);
  assertNoteNeverWritten(ctx.w, ctx.spy);
});

test('the repair ceiling pauses for the human after the limit', (t) => {
  const ctx = begin(t, {
    implement: (wt, round) => {
      wt.set('docs/guide.md', {
        content: `Attempt ${String(round)}.\n`,
        mode: 0o644,
        classification: 'untracked',
        kind: 'file',
      });
    },
    verdicts: ['changes_requested', 'changes_requested', 'changes_requested'],
  });
  drive(ctx);
  approve(ctx);
  assert.equal(drive(ctx), 'paused_for_human', ctx.log.join(' '));
  const run = finalRun(ctx);
  assert.equal(run.position.round, 2);
  assert.equal(ctx.log.filter((line) => line === 'start_round').length, 3);
  assert.equal(summarize(ctx, 'repair_limit_reached').ok, true);
  assertNoteUnchanged(ctx.w);
});

test('budget refusals pause with their reason, before any call is made', (t) => {
  const plan = begin(t, { implement: writeGuide, refuse: { plan: 'insufficient' } });
  assert.equal(drive(plan), 'paused_for_human', plan.log.join(' '));
  assert.deepEqual(plan.log, ['budget_paused:budget_insufficient']);
  assert.equal(finalRun(plan).planDigest, undefined);

  let implemented = false;
  const claude = begin(t, {
    implement: () => {
      implemented = true;
    },
    refuse: { claude: 0 },
  });
  drive(claude);
  approve(claude);
  assert.equal(drive(claude), 'paused_for_human', claude.log.join(' '));
  assert.equal(implemented, false, 'the implementer was not called');

  const review = begin(t, { implement: writeGuide, refuse: { review: 'stale' } });
  drive(review);
  approve(review);
  assert.equal(drive(review), 'paused_for_human', review.log.join(' '));
  assert.ok(review.log.includes('budget_paused:cost_not_estimable'));
  assert.equal(summarize(review, 'cost_not_estimable').ok, true);
  assertNoteUnchanged(review.w);
});

test('a note changed after approval invalidates it before the round starts', (t) => {
  const ctx = begin(t, { implement: writeGuide });
  drive(ctx);
  approve(ctx);
  writeFileSync(ctx.w.notePath, noteText({ objective: 'A changed objective.' }));
  assert.equal(drive(ctx), 'approval_invalidated', ctx.log.join(' '));
  assert.ok(ctx.log.includes('round_start:approval_invalidated'));
  assert.ok(!ctx.log.includes('start_round'));
});

test('interrupted recovery and anchored replay: refuse, never repair, append nothing', (t) => {
  const ctx = begin(t, { implement: writeGuide }, { risk: 'high' });
  drive(ctx);
  approve(ctx);
  assert.equal(drive(ctx), 'awaiting_round_approval', ctx.log.join(' '));
  const events = join(runDirOf(ctx), 'events.jsonl');
  const state = join(runDirOf(ctx), 'state.json');
  const good = { events: readFileSync(events), state: readFileSync(state) };
  const restore = () => {
    writeFileSync(events, good.events);
    writeFileSync(state, good.state);
  };
  const lines = good.events.toString('utf8').trimEnd().split('\n');
  const corruptions: [string, () => void][] = [
    ['missing final event', () => writeFileSync(events, `${lines.slice(0, -1).join('\n')}\n`)],
    [
      'changed final event',
      () =>
        writeFileSync(
          events,
          `${[...lines.slice(0, -1), (lines.at(-1) ?? '').replace('"round":0', '"round":1')].join('\n')}\n`,
        ),
    ],
    [
      'removed middle event',
      () => writeFileSync(events, `${[lines[0], ...lines.slice(2)].join('\n')}\n`),
    ],
    [
      'torn trailing line',
      () => writeFileSync(events, Buffer.concat([good.events, Buffer.from('{"at":')])),
    ],
    [
      'extra event beyond the anchor',
      () =>
        writeFileSync(events, Buffer.concat([good.events, Buffer.from(`${lines.at(-1) ?? ''}\n`)])),
    ],
    ['malformed state', () => writeFileSync(state, '{}')],
    [
      'state that does not follow',
      () =>
        writeFileSync(
          state,
          good.state.toString('utf8').replace('"awaiting_round_approval"', '"implementing"'),
        ),
    ],
  ];
  for (const [name, corrupt] of corruptions) {
    corrupt();
    const before = readFileSync(events);
    const report = approveRoundNowUnchecked(ctx);
    assert.equal(report.outcome.kind, 'store_refused', name);
    assert.equal(
      report.outcome.kind === 'store_refused' ? report.outcome.refusal.code : '',
      'run_record_inconsistent',
      name,
    );
    const shown = inspectRoundById(ctx.store, ctx.runId, 0);
    assert.equal(shown.ok, false, name);
    assert.deepEqual(readFileSync(events), before, `${name}: nothing appended`);
    restore();
  }
  // Interrupted: the process died; only abort is accepted afterwards.
  underLock(ctx, (lock) => append(ctx, lock, { type: 'process_died' }));
  assert.equal(finalRun(ctx).position.state, 'interrupted');
  assert.deepEqual(approveRoundNowUnchecked(ctx).outcome, {
    kind: 'refused',
    code: 'no_pending_approval',
  });
  underLock(ctx, (lock) => {
    const refused = appendEvent(lock, ctx.runId, { type: 'start_round' }, AT);
    assert.deepEqual(refused, { ok: false, code: 'encode_refused', reason: 'illegal_transition' });
  });
  underLock(ctx, (lock) => append(ctx, lock, { type: 'abort' }));
  assert.equal(finalRun(ctx).position.state, 'cancelled');
  assertNoteUnchanged(ctx.w);
});

/** `approve-round` with the inspected digest when available, without asserting the inspection. */
function approveRoundNowUnchecked(ctx: Context) {
  return approveRound(
    { task: ctx.w.notePath, runId: ctx.runId, round: '0', roundDigest: 'c'.repeat(64) },
    {
      fs: ctx.fs,
      store: ctx.store,
      config: config(ctx),
      uid: UID,
      cwd: ctx.w.vault,
      now: () => AT,
      observeChanges: observeNow(ctx),
    },
  );
}

test('summary collision: nothing is overwritten, the run records it, the note is untouched', (t) => {
  const ctx = begin(t, { implement: writeGuide });
  drive(ctx);
  approve(ctx);
  assert.equal(drive(ctx), 'ready_for_review', ctx.log.join(' '));
  const name = `${TASK}-${ctx.runId}-summary.md`;
  writeFileSync(join(ctx.w.summaryDir, name), 'existing human text\n');
  const outcome = summarize(ctx);
  assert.deepEqual(outcome, { ok: false, code: 'summary_collision' });
  assert.equal(readFileSync(join(ctx.w.summaryDir, name), 'utf8'), 'existing human text\n');
  assert.equal(summaryCollisionFor(finalRun(ctx)), true);
  assert.deepEqual(readdirSync(ctx.w.summaryDir), [name]);
  assertNoteUnchanged(ctx.w);
  assertNoteNeverWritten(ctx.w, ctx.spy);
});
