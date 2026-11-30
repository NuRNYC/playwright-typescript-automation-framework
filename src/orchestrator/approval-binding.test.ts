/**
 * Unit tests for plan-approval binding (ADR-0014 section 3, Phase 1 slice
 * 7). Task-input digests come from the real parser and digest, and the plan
 * digest from the real plan validator; everything else is supplied
 * evidence, as in production.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  APPROVAL_REFUSALS,
  INVALIDATION_REASONS,
  checkApprovalArgs,
  checkRoundStart,
  decidePlanApproval,
  type ApprovalArgs,
  type ApprovalBinding,
  type ApprovalObservation,
  type RecordedRun,
  type RoundStartEvidence,
} from './approval-binding.ts';
import { pendingApproval } from './lifecycle.ts';
import { validatePlan } from './plan.ts';
import { taskInputDocument } from './task-input-digest.ts';
import { REPOSITORY_NAME, validateTaskNote, type TaskNote } from './task-note.ts';

const RUN_ID = '20261130T122332Z-3fa9c1d2';
const OTHER_RUN_ID = '20261130T130000Z-0badc0de';
const TASK_PATH = '/vault/07-Claude-Prompts/HumanInLoopDev/approval-task.md';
const BASE = '8bf2a5d78ba21d9158bb660504907ea8ecb4fbf8';

function noteText(status: 'draft' | 'ready', objective = 'O.', allowed = 'docs/*.md'): string {
  return (
    '---\n' +
    'task_id: approval-task\n' +
    `status: ${status}\n` +
    `repository: ${REPOSITORY_NAME}\n` +
    'base_branch: main\n' +
    'risk: normal\n' +
    `allowed_paths:\n  - '${allowed}'\n` +
    'max_repair_rounds: 2\n' +
    `---\n\n# Objective\n\n${objective}\n\n# Background\n\nB.\n\n` +
    '# Acceptance criteria\n\n- [ ] C\n\n# Constraints\n\nK.\n\n# Human decisions\n\nNone.\n'
  );
}

function parse(text: string): TaskNote {
  const result = validateTaskNote(new TextEncoder().encode(text));
  assert.ok(result.valid, JSON.stringify(result.diagnostics));
  return result.note;
}

const NOTE = parse(noteText('ready'));
const TASK_DIGEST = taskInputDocument(NOTE).sha256;
const PLAN = validatePlan({
  plan_schema_version: 1,
  summary: 'S.',
  steps: [{ title: 'T', detail: 'D' }],
  intended_paths: ['docs/a.md'],
  behaviour_change: false,
  acceptance_checks: [],
  open_questions: [],
});
assert.ok(PLAN.ok);
const PLAN_DIGEST = PLAN.document.sha256;
const OTHER_DIGEST = 'a'.repeat(64);

function args(
  overrides: Partial<Record<keyof ApprovalArgs, string | undefined>> = {},
): ApprovalArgs {
  return { task: 'approval-task.md', runId: RUN_ID, planDigest: PLAN_DIGEST, ...overrides };
}

function recorded(overrides: Partial<RecordedRun> = {}): RecordedRun {
  return {
    runId: RUN_ID,
    taskId: NOTE.taskId,
    taskPath: TASK_PATH,
    taskInputDigest: TASK_DIGEST,
    planDigest: PLAN_DIGEST,
    baseCommit: BASE,
    pending: [{ kind: 'plan' }],
    ...overrides,
  };
}

function observed(overrides: Partial<ApprovalObservation> = {}): ApprovalObservation {
  return {
    run: recorded(),
    pendingRunIdsForTask: [RUN_ID],
    resolvedTaskPath: TASK_PATH,
    noteTaskId: NOTE.taskId,
    noteTaskInputDigest: TASK_DIGEST,
    planFileDigest: PLAN_DIGEST,
    ...overrides,
  };
}

/** An observation whose every property read throws: proves no lookup happened. */
const UNTOUCHABLE = new Proxy({} as ApprovalObservation, {
  get(): never {
    throw new Error('observation read');
  },
});

// ---------------------------------------------------------------------------
// approve
// ---------------------------------------------------------------------------

test('a valid approval returns the frozen five-value binding', () => {
  const decision = decidePlanApproval(args(), observed());
  assert.ok(decision.ok);
  assert.deepEqual(decision.binding, {
    runId: RUN_ID,
    taskPath: TASK_PATH,
    taskInputDigest: TASK_DIGEST,
    planDigest: PLAN_DIGEST,
    baseCommit: BASE,
  });
  assert.ok(Object.isFrozen(decision.binding));
  // The pending approval as the lifecycle derives it.
  const pending = pendingApproval({
    state: 'awaiting_plan_approval',
    round: 0,
    risk: 'normal',
    maxRepairRounds: 2,
  });
  assert.ok(pending !== undefined);
  assert.equal(
    decidePlanApproval(args(), observed({ run: recorded({ pending: [pending] }) })).ok,
    true,
  );
  const checked = checkApprovalArgs(args());
  assert.ok(checked.ok && Object.isFrozen(checked.args));
});

test('all three arguments are validated before any lookup', () => {
  const cases: [Partial<Record<keyof ApprovalArgs, string | undefined>>, string][] = [
    [{ task: undefined }, 'missing_argument'],
    [{ runId: undefined }, 'missing_argument'],
    [{ planDigest: undefined }, 'missing_argument'],
    [{ task: '' }, 'missing_argument'],
    [{ runId: '' }, 'missing_argument'],
    [{ planDigest: '' }, 'missing_argument'],
    [{ task: 'note.txt' }, 'malformed_task_path'],
    [{ task: 'a/../note.md' }, 'malformed_task_path'],
    [{ task: 'a//note.md' }, 'malformed_task_path'],
    [{ task: 'note.md/' }, 'malformed_task_path'],
    [{ task: `no${String.fromCharCode(0)}te.md` }, 'malformed_task_path'],
    [{ runId: '20261130T122332Z-3FA9C1D2' }, 'malformed_run_id'],
    [{ runId: '20261130T122332Z-3fa9c1d' }, 'malformed_run_id'],
    [{ runId: '20261130T122332Z-3fa9c1d2a' }, 'malformed_run_id'],
    [{ runId: '20261130t122332z-3fa9c1d2' }, 'malformed_run_id'],
    [{ runId: '20261130T122332-3fa9c1d2' }, 'malformed_run_id'],
    [{ runId: ` ${RUN_ID}` }, 'malformed_run_id'],
    [{ runId: '../20261130T122332Z-3fa9c1d2' }, 'malformed_run_id'],
    [{ planDigest: PLAN_DIGEST.slice(0, 8) }, 'malformed_plan_digest'],
    [{ planDigest: PLAN_DIGEST.slice(0, 63) }, 'malformed_plan_digest'],
    [{ planDigest: `${PLAN_DIGEST}0` }, 'malformed_plan_digest'],
    [{ planDigest: PLAN_DIGEST.toUpperCase() }, 'malformed_plan_digest'],
    [{ planDigest: `${PLAN_DIGEST.slice(0, 63)}g` }, 'malformed_plan_digest'],
    [{ planDigest: ` ${PLAN_DIGEST}` }, 'malformed_plan_digest'],
  ];
  for (const [overrides, code] of cases) {
    assert.deepEqual(
      checkApprovalArgs(args(overrides)),
      { ok: false, code },
      JSON.stringify(overrides),
    );
    // The decision never reads the evidence when the arguments are wrong.
    assert.deepEqual(decidePlanApproval(args(overrides), UNTOUCHABLE), { ok: false, code });
  }
  // Absolute and relative note paths are both acceptable arguments.
  assert.equal(checkApprovalArgs(args({ task: TASK_PATH })).ok, true);
});

test('malformed recorded or observed evidence fails closed', () => {
  const cases: [string, ApprovalObservation][] = [
    ['record run id', observed({ run: recorded({ runId: 'run-1' }) })],
    ['record task id', observed({ run: recorded({ taskId: 'Approval_Task' }) })],
    ['record task path relative', observed({ run: recorded({ taskPath: 'approval-task.md' }) })],
    ['record task path not .md', observed({ run: recorded({ taskPath: '/vault/task.txt' }) })],
    ['record task digest', observed({ run: recorded({ taskInputDigest: TASK_DIGEST.slice(1) }) })],
    ['record plan digest', observed({ run: recorded({ planDigest: PLAN_DIGEST.toUpperCase() }) })],
    ['record base commit', observed({ run: recorded({ baseCommit: BASE.slice(0, 7) }) })],
    ['pending round 3', observed({ run: recorded({ pending: [{ kind: 'round', round: 3 }] }) })],
    [
      'pending unknown kind',
      observed({ run: recorded({ pending: [{ kind: 'merge' } as unknown as { kind: 'plan' }] }) }),
    ],
    [
      'pending not a list',
      observed({ run: recorded({ pending: 'plan' as unknown as RecordedRun['pending'] }) }),
    ],
    ['pending-run id', observed({ pendingRunIdsForTask: [RUN_ID, 'other'] })],
    ['resolved path relative', observed({ resolvedTaskPath: 'approval-task.md' })],
    ['note task id', observed({ noteTaskId: '' })],
    ['note digest', observed({ noteTaskInputDigest: TASK_DIGEST.slice(0, 63) })],
    ['plan file digest', observed({ planFileDigest: PLAN_DIGEST.toUpperCase() })],
  ];
  for (const [name, evidence] of cases) {
    assert.deepEqual(
      decidePlanApproval(args(), evidence),
      { ok: false, code: 'invalid_evidence' },
      name,
    );
  }
});

test('each binding check refuses with its own code', () => {
  const round0 = { kind: 'round', round: 0 } as const;
  const cases: [string, ApprovalArgs, ApprovalObservation, string][] = [
    ['unknown run', args(), observed({ run: undefined }), 'unknown_run'],
    [
      'record for another run',
      args(),
      observed({ run: recorded({ runId: OTHER_RUN_ID }) }),
      'run_record_mismatch',
    ],
    [
      'no pending approval',
      args(),
      observed({ run: recorded({ pending: [] }) }),
      'no_pending_approval',
    ],
    [
      'two pending approvals',
      args(),
      observed({ run: recorded({ pending: [{ kind: 'plan' }, round0] }) }),
      'multiple_pending_approvals',
    ],
    [
      'pending round',
      args(),
      observed({ run: recorded({ pending: [round0] }) }),
      'pending_approval_is_round',
    ],
    [
      'another run pending',
      args(),
      observed({ pendingRunIdsForTask: [RUN_ID, OTHER_RUN_ID] }),
      'other_run_pending',
    ],
    [
      'only another run',
      args(),
      observed({ pendingRunIdsForTask: [OTHER_RUN_ID] }),
      'other_run_pending',
    ],
    ['empty pending list', args(), observed({ pendingRunIdsForTask: [] }), 'other_run_pending'],
    [
      'duplicate entry',
      args(),
      observed({ pendingRunIdsForTask: [RUN_ID, RUN_ID] }),
      'other_run_pending',
    ],
    [
      'different path',
      args(),
      observed({ resolvedTaskPath: '/vault/07-Claude-Prompts/HumanInLoopDev/other.md' }),
      'task_path_mismatch',
    ],
    [
      'case variant of the path',
      args(),
      observed({ resolvedTaskPath: TASK_PATH.replace('approval-task', 'Approval-Task') }),
      'task_path_mismatch',
    ],
    ['note task id', args(), observed({ noteTaskId: 'other-task' }), 'task_id_mismatch'],
    ['wrong plan digest', args({ planDigest: OTHER_DIGEST }), observed(), 'plan_digest_mismatch'],
    ['plan file changed', args(), observed({ planFileDigest: OTHER_DIGEST }), 'plan_file_changed'],
    [
      'task input stale',
      args(),
      observed({ noteTaskInputDigest: OTHER_DIGEST }),
      'task_input_stale',
    ],
  ];
  for (const [name, a, o, code] of cases) {
    assert.deepEqual(decidePlanApproval(a, o), { ok: false, code }, name);
  }
});

test('stale task input and status-only edits, through the real parser and digest', () => {
  const digestOf = (text: string): string => taskInputDocument(parse(text)).sha256;
  // Status is not part of the digest: a status-only edit still approves.
  assert.equal(digestOf(noteText('draft')), TASK_DIGEST);
  assert.equal(
    decidePlanApproval(args(), observed({ noteTaskInputDigest: digestOf(noteText('draft')) })).ok,
    true,
  );
  // A body or allowed_paths edit is stale.
  for (const edited of [noteText('ready', 'O2.'), noteText('ready', 'O.', 'src/**')]) {
    assert.notEqual(digestOf(edited), TASK_DIGEST);
    assert.deepEqual(
      decidePlanApproval(args(), observed({ noteTaskInputDigest: digestOf(edited) })),
      {
        ok: false,
        code: 'task_input_stale',
      },
    );
  }
});

test('refusal precedence follows APPROVAL_REFUSALS', () => {
  // One breaker per code, in list order. Applying breakers i..end must
  // report code i: every earlier check passes, every later one fails too.
  type Writable<T> = { -readonly [K in keyof T]?: T[K] };
  type Case = {
    a: Partial<Record<keyof ApprovalArgs, string | undefined>>;
    o: Writable<ApprovalObservation>;
    r: Writable<RecordedRun>;
  };
  const breakers: Record<string, (c: Case) => void> = {
    missing_argument: (c) => (c.a.runId = undefined),
    malformed_task_path: (c) => (c.a.task = 'note.txt'),
    malformed_run_id: (c) => (c.a.runId = 'not-a-run'),
    malformed_plan_digest: (c) => (c.a.planDigest = 'abc'),
    unknown_run: (c) => (c.o.run = undefined),
    invalid_evidence: (c) => (c.r.baseCommit = 'HEAD'),
    run_record_mismatch: (c) => (c.r.runId = OTHER_RUN_ID),
    no_pending_approval: (c) => (c.r.pending = []),
    multiple_pending_approvals: (c) => (c.r.pending = [{ kind: 'plan' }, { kind: 'plan' }]),
    pending_approval_is_round: (c) => (c.r.pending = [{ kind: 'round', round: 0 }]),
    other_run_pending: (c) => (c.o.pendingRunIdsForTask = [RUN_ID, OTHER_RUN_ID]),
    task_path_mismatch: (c) => (c.o.resolvedTaskPath = '/vault/other.md'),
    task_id_mismatch: (c) => (c.o.noteTaskId = 'other-task'),
    plan_digest_mismatch: (c) => (c.a.planDigest = OTHER_DIGEST),
    plan_file_changed: (c) => (c.o.planFileDigest = 'b'.repeat(64)),
    task_input_stale: (c) => (c.o.noteTaskInputDigest = 'c'.repeat(64)),
  };
  assert.deepEqual(Object.keys(breakers), [...APPROVAL_REFUSALS]);
  APPROVAL_REFUSALS.forEach((code, i) => {
    const c: Case = { a: {}, o: {}, r: {} };
    // Apply later breakers first so an earlier one overrides a shared field.
    for (const later of [...APPROVAL_REFUSALS.slice(i)].reverse()) {
      breakers[later]?.(c);
    }
    const run = 'run' in c.o && c.o.run === undefined ? undefined : recorded(c.r);
    const result = decidePlanApproval(args(c.a), observed({ ...c.o, run }));
    assert.deepEqual(result, { ok: false, code }, code);
  });
  assert.ok(Object.isFrozen(APPROVAL_REFUSALS));
});

test('refusals carry no input text and inputs are unchanged', () => {
  const canary = 'canary-zz';
  const a = args({ task: `${canary}/approval-task.md` });
  const o = observed({
    resolvedTaskPath: `/vault/${canary}/approval-task.md`,
    noteTaskId: `${canary}-x`,
  });
  const before = JSON.stringify([a, o]);
  const result = decidePlanApproval(a, o);
  assert.deepEqual(result, { ok: false, code: 'task_path_mismatch' });
  assert.ok(!JSON.stringify(result).includes(canary));
  assert.equal(JSON.stringify([a, o]), before);
});

// ---------------------------------------------------------------------------
// Round start
// ---------------------------------------------------------------------------

const BINDING: ApprovalBinding = Object.freeze({
  runId: RUN_ID,
  taskPath: TASK_PATH,
  taskInputDigest: TASK_DIGEST,
  planDigest: PLAN_DIGEST,
  baseCommit: BASE,
});

function current(overrides: Partial<RoundStartEvidence> = {}): RoundStartEvidence {
  return {
    runId: RUN_ID,
    binding: BINDING,
    taskPath: TASK_PATH,
    taskInputDigest: TASK_DIGEST,
    planDigest: PLAN_DIGEST,
    baseCommit: BASE,
    ...overrides,
  };
}

test('a round starts under a matching binding for the same run', () => {
  assert.deepEqual(checkRoundStart(current()), { ok: true });
  // The binding produced by a real approval is accepted as is.
  const decision = decidePlanApproval(args(), observed());
  assert.ok(decision.ok);
  assert.deepEqual(checkRoundStart(current({ binding: decision.binding })), { ok: true });
});

test('a missing binding, or a binding for another run, is not established', () => {
  assert.deepEqual(checkRoundStart(current({ binding: undefined })), {
    ok: false,
    code: 'approval_not_established',
  });
  assert.deepEqual(checkRoundStart(current({ binding: { ...BINDING, runId: OTHER_RUN_ID } })), {
    ok: false,
    code: 'approval_not_established',
  });
});

test('changed inputs invalidate the approval, with reasons in a fixed order', () => {
  const cases: [Partial<RoundStartEvidence>, string[]][] = [
    [{ taskPath: '/vault/07-Claude-Prompts/HumanInLoopDev/moved.md' }, ['task_path']],
    [{ taskInputDigest: OTHER_DIGEST }, ['task_input']],
    [{ planDigest: OTHER_DIGEST }, ['plan']],
    [{ baseCommit: 'f7c691fb1e4e8310ec2b363bb225fc5a7e453e06' }, ['base_commit']],
    [
      {
        baseCommit: 'f7c691fb1e4e8310ec2b363bb225fc5a7e453e06',
        planDigest: OTHER_DIGEST,
        taskInputDigest: OTHER_DIGEST,
        taskPath: '/vault/moved.md',
      },
      ['task_path', 'task_input', 'plan', 'base_commit'],
    ],
  ];
  for (const [overrides, changed] of cases) {
    const result = checkRoundStart(current(overrides));
    assert.deepEqual(result, { ok: false, code: 'approval_invalidated', changed });
    assert.ok(!result.ok && 'changed' in result && Object.isFrozen(result.changed));
  }
  assert.deepEqual([...INVALIDATION_REASONS], ['task_path', 'task_input', 'plan', 'base_commit']);
});

test('regression: identical note content resolved to a different path invalidates', () => {
  // Same bytes, so the same task-input digest, but a different resolved path.
  const copy = taskInputDocument(parse(noteText('ready'))).sha256;
  assert.equal(copy, TASK_DIGEST);
  assert.deepEqual(
    checkRoundStart(
      current({
        taskPath: '/vault/07-Claude-Prompts/HumanInLoopDev/copy-of-approval-task.md',
        taskInputDigest: copy,
      }),
    ),
    { ok: false, code: 'approval_invalidated', changed: ['task_path'] },
  );
});

test('the base is the commit pinned at run creation; a remote tip is not an input', () => {
  // The evidence has exactly these fields: no remote branch tip.
  assert.deepEqual(Object.keys(current()).sort(), [
    'baseCommit',
    'binding',
    'planDigest',
    'runId',
    'taskInputDigest',
    'taskPath',
  ]);
  // With the pinned base unchanged, the round starts however far main has moved.
  assert.deepEqual(checkRoundStart(current({ baseCommit: BASE })), { ok: true });
});

test('malformed round-start evidence fails closed, before the binding is considered', () => {
  const bad: Partial<RoundStartEvidence>[] = [
    { runId: 'run-1' },
    { taskPath: 'relative.md' },
    { taskInputDigest: TASK_DIGEST.toUpperCase() },
    { planDigest: PLAN_DIGEST.slice(0, 40) },
    { baseCommit: PLAN_DIGEST },
  ];
  for (const overrides of bad) {
    assert.deepEqual(checkRoundStart(current(overrides)), { ok: false, code: 'invalid_evidence' });
    // Even with no binding at all, malformed current values come first.
    assert.deepEqual(checkRoundStart(current({ ...overrides, binding: undefined })), {
      ok: false,
      code: 'invalid_evidence',
    });
  }
  // A malformed binding fails closed, even if it names another run.
  for (const binding of [
    { ...BINDING, baseCommit: 'HEAD' },
    { ...BINDING, planDigest: 'x' },
    { ...BINDING, runId: 'run-2' },
    { ...BINDING, taskPath: 'approval-task.md' },
  ]) {
    assert.deepEqual(checkRoundStart(current({ binding })), {
      ok: false,
      code: 'invalid_evidence',
    });
  }
});

// ---------------------------------------------------------------------------
// Review 0040: malformed containers, holes and single reads
// ---------------------------------------------------------------------------

/** A copy of `items` with a hole inserted at `at`; never a sparse literal. */
function withHole<T>(items: readonly T[], at: number): T[] {
  const out = new Array<T>(items.length + 1);
  items.forEach((item, i) => {
    out[i < at ? i : i + 1] = item;
  });
  return out;
}

const NON_RECORDS: readonly unknown[] = [null, [], 'value', 0, true];

test('null and non-record evidence containers fail closed; only undefined is absent', () => {
  for (const bad of NON_RECORDS) {
    // The observation itself.
    assert.deepEqual(decidePlanApproval(args(), bad as ApprovalObservation), {
      ok: false,
      code: 'invalid_evidence',
    });
    // The run record.
    assert.deepEqual(decidePlanApproval(args(), observed({ run: bad as RecordedRun })), {
      ok: false,
      code: 'invalid_evidence',
    });
    // A pending entry.
    assert.deepEqual(
      decidePlanApproval(
        args(),
        observed({ run: recorded({ pending: [bad as RecordedRun['pending'][number]] }) }),
      ),
      { ok: false, code: 'invalid_evidence' },
    );
    // The round-start evidence and its binding.
    assert.deepEqual(checkRoundStart(bad as RoundStartEvidence), {
      ok: false,
      code: 'invalid_evidence',
    });
    assert.deepEqual(checkRoundStart(current({ binding: bad as ApprovalBinding })), {
      ok: false,
      code: 'invalid_evidence',
    });
  }
  // Lists that are not arrays.
  for (const bad of [null, {}, 'plan', 1]) {
    assert.deepEqual(
      decidePlanApproval(
        args(),
        observed({ run: recorded({ pending: bad as RecordedRun['pending'] }) }),
      ),
      { ok: false, code: 'invalid_evidence' },
    );
    assert.deepEqual(
      decidePlanApproval(
        args(),
        observed({ pendingRunIdsForTask: bad as ApprovalObservation['pendingRunIdsForTask'] }),
      ),
      { ok: false, code: 'invalid_evidence' },
    );
  }
  // Absent (undefined) keeps its own meaning.
  assert.deepEqual(decidePlanApproval(args(), observed({ run: undefined })), {
    ok: false,
    code: 'unknown_run',
  });
  assert.deepEqual(checkRoundStart(current({ binding: undefined })), {
    ok: false,
    code: 'approval_not_established',
  });
  // Arguments are still rejected before any evidence, however malformed.
  for (const bad of [...NON_RECORDS, UNTOUCHABLE]) {
    assert.deepEqual(decidePlanApproval(args({ runId: 'bad' }), bad as ApprovalObservation), {
      ok: false,
      code: 'malformed_run_id',
    });
  }
  for (const bad of NON_RECORDS) {
    assert.deepEqual(checkApprovalArgs(bad as ApprovalArgs), {
      ok: false,
      code: 'missing_argument',
    });
    assert.deepEqual(decidePlanApproval(bad as ApprovalArgs, UNTOUCHABLE), {
      ok: false,
      code: 'missing_argument',
    });
  }
});

test('a hole at any index of a pending list is malformed', () => {
  const plan = { kind: 'plan' } as const;
  for (const pending of [withHole([], 0), withHole([plan], 0), withHole([plan], 1)]) {
    assert.ok(pending.length > pending.filter(() => true).length, 'the array has a hole');
    assert.deepEqual(decidePlanApproval(args(), observed({ run: recorded({ pending }) })), {
      ok: false,
      code: 'invalid_evidence',
    });
  }
  for (const ids of [withHole([], 0), withHole([RUN_ID], 0), withHole([RUN_ID], 1)]) {
    assert.deepEqual(decidePlanApproval(args(), observed({ pendingRunIdsForTask: ids })), {
      ok: false,
      code: 'invalid_evidence',
    });
  }
  // A dense list is still judged on its contents.
  assert.deepEqual(
    decidePlanApproval(args(), observed({ pendingRunIdsForTask: [RUN_ID] })).ok,
    true,
  );
});

test('evidence fields are read once, so the values compared are the values checked', () => {
  const reads = new Map<string, number>();
  const counted = <T extends object>(name: string, value: T): T =>
    new Proxy(value, {
      get(target, key, receiver): unknown {
        const id = `${name}.${String(key)}`;
        reads.set(id, (reads.get(id) ?? 0) + 1);
        return Reflect.get(target, key, receiver);
      },
    });
  const decision = decidePlanApproval(
    counted('args', args()),
    counted('observed', observed({ run: counted('run', recorded()) })),
  );
  assert.equal(decision.ok, true);
  const roundStart = checkRoundStart(
    counted('current', current({ binding: counted('binding', BINDING) })),
  );
  assert.deepEqual(roundStart, { ok: true });
  const fields = [
    'args.task',
    'args.runId',
    'args.planDigest',
    'observed.run',
    'observed.pendingRunIdsForTask',
    'observed.resolvedTaskPath',
    'observed.noteTaskId',
    'observed.noteTaskInputDigest',
    'observed.planFileDigest',
    'run.runId',
    'run.taskId',
    'run.taskPath',
    'run.taskInputDigest',
    'run.planDigest',
    'run.baseCommit',
    'run.pending',
    'current.runId',
    'current.binding',
    'current.taskPath',
    'current.taskInputDigest',
    'current.planDigest',
    'current.baseCommit',
    'binding.runId',
    'binding.taskPath',
    'binding.taskInputDigest',
    'binding.planDigest',
    'binding.baseCommit',
  ];
  for (const field of fields) {
    assert.equal(reads.get(field), 1, field);
  }
});
