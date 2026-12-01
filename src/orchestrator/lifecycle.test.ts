/**
 * Unit tests for the run lifecycle (ADR-0014 section 3, Phase 1 slice 7).
 * The allowed transitions below are written by hand from the section 3
 * diagram, independently of the implementation's table.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BLOCK_REASONS,
  MAX_REPAIR_ROUNDS,
  PAUSE_REASONS,
  RUN_EVENT_TYPES,
  RUN_STATES,
  TERMINAL_STATES,
  TRANSITION_REFUSALS,
  VIOLATION_REASONS,
  isValidPosition,
  pendingApproval,
  transition,
  type RunEvent,
  type RunPosition,
  type RunState,
} from './lifecycle.ts';
import type { Risk } from './task-note.ts';

function at(
  state: RunState,
  round = 0,
  risk: Risk = 'normal',
  maxRepairRounds: 0 | 1 | 2 = 2,
): RunPosition {
  return Object.freeze({ state, round, risk, maxRepairRounds });
}

/** Applies events in order; every step must succeed. */
function run(start: RunPosition, events: readonly RunEvent[]): RunPosition {
  let position = start;
  for (const event of events) {
    const result = transition(position, event);
    assert.ok(result.ok, `${position.state} + ${event.type}: ${JSON.stringify(result)}`);
    position = result.next;
  }
  return position;
}

const E = {
  planReady: { type: 'plan_ready' },
  planApproved: { type: 'plan_approved' },
  startRound: { type: 'start_round' },
  roundApproved: (round: number): RunEvent => ({ type: 'round_approved', round }),
  finished: { type: 'implementation_finished' },
  verified: { type: 'verification_passed' },
  violation: { type: 'violation', reason: 'path_violation' },
  reviewPassed: { type: 'review_passed' },
  changes: { type: 'changes_requested' },
  inputsChanged: { type: 'inputs_changed' },
  budget: { type: 'budget_paused', reason: 'budget_insufficient' },
  died: { type: 'process_died' },
  abort: { type: 'abort' },
  blocked: { type: 'run_blocked', reason: 'writer_may_be_active' },
} as const satisfies Record<string, RunEvent | ((round: number) => RunEvent)>;

/** One representative, well-formed event of each type (round 0 for approvals). */
function sampleEvents(): RunEvent[] {
  return [
    E.planReady,
    E.planApproved,
    E.startRound,
    E.roundApproved(0),
    E.finished,
    E.verified,
    E.violation,
    E.reviewPassed,
    E.changes,
    E.inputsChanged,
    E.budget,
    E.died,
    E.abort,
    E.blocked,
  ];
}

/** Every valid position, for exhaustive checks. */
/**
 * The position invariants, stated independently of the implementation
 * (ADR-0014 sections 2 and 3): the round lies within the note's limit; no
 * round has started before plan approval; only `risk: high` waits for a
 * round approval; only `risk: normal` repairs, and only at a repair round.
 */
function expectedValid(p: RunPosition): boolean {
  if (!Number.isInteger(p.round) || p.round < 0 || p.round > p.maxRepairRounds) {
    return false;
  }
  switch (p.state) {
    case 'planning':
    case 'awaiting_plan_approval':
    case 'plan_approved':
      return p.round === 0;
    case 'awaiting_round_approval':
      return p.risk === 'high';
    case 'repairing':
      return p.risk === 'normal' && p.round >= 1;
    default:
      return true;
  }
}

/** Every state, risk and limit with rounds from -1 to 3. */
function grid(): RunPosition[] {
  const out: RunPosition[] = [];
  for (const state of RUN_STATES) {
    for (const risk of ['normal', 'high'] as const) {
      for (const limit of [0, 1, 2] as const) {
        for (let round = -1; round <= 3; round++) {
          out.push(at(state, round, risk, limit));
        }
      }
    }
  }
  return out;
}

/** Every valid position, chosen by the independent invariants. */
function allPositions(): RunPosition[] {
  return grid().filter(expectedValid);
}

/** A valid round for `state` (repairs need a repair round). */
function roundFor(state: RunState): number {
  return state === 'repairing' ? 1 : 0;
}

const ACTIVE: readonly RunState[] = [
  'planning',
  'awaiting_plan_approval',
  'plan_approved',
  'awaiting_round_approval',
  'implementing',
  'verifying',
  'reviewing',
  'repairing',
];

/** Hand-written allowed (state, event type) pairs from ADR-0014 section 3. */
const ALLOWED: Readonly<Record<RunState, readonly string[]>> = {
  planning: ['plan_ready', 'budget_paused', 'process_died', 'abort', 'run_blocked'],
  awaiting_plan_approval: [
    'plan_approved',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  plan_approved: [
    'start_round',
    'inputs_changed',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  awaiting_round_approval: [
    'round_approved',
    'inputs_changed',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  implementing: [
    'implementation_finished',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  verifying: [
    'verification_passed',
    'violation',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  reviewing: [
    'review_passed',
    'changes_requested',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  repairing: [
    'start_round',
    'inputs_changed',
    'budget_paused',
    'process_died',
    'abort',
    'run_blocked',
  ],
  ready_for_review: [],
  paused_for_human: [],
  blocked: [],
  approval_invalidated: [],
  interrupted: ['abort'],
  cancelled: [],
};

test('tables are frozen and complete', () => {
  assert.equal(RUN_STATES.length, 14);
  assert.equal(MAX_REPAIR_ROUNDS, 2);
  assert.deepEqual(
    [...TERMINAL_STATES],
    ['ready_for_review', 'paused_for_human', 'blocked', 'approval_invalidated', 'cancelled'],
  );
  assert.deepEqual(
    [...TRANSITION_REFUSALS],
    ['invalid_position', 'invalid_event', 'illegal_transition', 'wrong_round'],
  );
  for (const list of [
    RUN_STATES,
    TERMINAL_STATES,
    TRANSITION_REFUSALS,
    RUN_EVENT_TYPES,
    VIOLATION_REASONS,
    PAUSE_REASONS,
    BLOCK_REASONS,
  ] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
  }
  assert.deepEqual(Object.keys(ALLOWED).sort(), [...RUN_STATES].sort());
});

test('a normal-risk run proceeds without a round gate', () => {
  const end = run(at('planning'), [
    E.planReady,
    E.planApproved,
    E.startRound,
    E.finished,
    E.verified,
    E.reviewPassed,
  ]);
  assert.deepEqual(end, at('ready_for_review'));
  assert.ok(Object.isFrozen(end));
  // The next position has exactly these keys: no human status.
  assert.deepEqual(Object.keys(end).sort(), ['maxRepairRounds', 'risk', 'round', 'state']);
  const started = transition(at('plan_approved'), E.startRound);
  assert.deepEqual(started, { ok: true, next: at('implementing') });
});

test('a high-risk run waits for an event naming the exact round, before round 0 and each repair', () => {
  const high = (state: RunState, round: number): RunPosition => at(state, round, 'high', 2);
  let p = run(high('planning', 0), [E.planReady, E.planApproved, E.startRound]);
  assert.deepEqual(p, high('awaiting_round_approval', 0));
  for (const round of [0, 1, 2]) {
    assert.deepEqual(pendingApproval(p), { kind: 'round', round });
    // Wrong round numbers, including an earlier round's approval.
    for (const wrong of [0, 1, 2, 3].filter((r) => r !== round)) {
      assert.deepEqual(transition(p, E.roundApproved(wrong)), { ok: false, code: 'wrong_round' });
    }
    // The gate cannot be skipped.
    for (const skip of [E.startRound, E.finished, E.verified, E.reviewPassed]) {
      assert.deepEqual(transition(p, skip), { ok: false, code: 'illegal_transition' });
    }
    p = run(p, [E.roundApproved(round)]);
    assert.deepEqual(p, high('implementing', round));
    // A replayed approval is refused once the round has started.
    assert.deepEqual(transition(p, E.roundApproved(round)), {
      ok: false,
      code: 'illegal_transition',
    });
    p = run(p, [E.finished, E.verified, E.changes]);
  }
  // After round 2, the limit is reached.
  assert.deepEqual(p, high('paused_for_human', 2));
  // A replayed plan approval is refused too.
  assert.deepEqual(transition(high('plan_approved', 0), E.planApproved), {
    ok: false,
    code: 'illegal_transition',
  });
});

/** All positions reachable from `planning`, recording each edge. */
function explore(
  risk: Risk,
  limit: 0 | 1 | 2,
): { positions: RunPosition[]; edges: [RunPosition, RunEvent, RunPosition][] } {
  const start = at('planning', 0, risk, limit);
  const seen = new Map<string, RunPosition>([[JSON.stringify(start), start]]);
  const edges: [RunPosition, RunEvent, RunPosition][] = [];
  const queue = [start];
  const events = [
    ...sampleEvents().filter((e) => e.type !== 'round_approved'),
    E.roundApproved(0),
    E.roundApproved(1),
    E.roundApproved(2),
    E.roundApproved(3),
  ];
  for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
    for (const event of events) {
      const result = transition(p, event);
      if (!result.ok) {
        continue;
      }
      edges.push([p, event, result.next]);
      const key = JSON.stringify(result.next);
      if (!seen.has(key)) {
        seen.set(key, result.next);
        queue.push(result.next);
      }
    }
  }
  return { positions: [...seen.values()], edges };
}

test('normal risk never reaches the round gate; high risk only starts rounds through it', () => {
  for (const limit of [0, 1, 2] as const) {
    const normal = explore('normal', limit);
    assert.ok(normal.positions.every((p) => p.state !== 'awaiting_round_approval'));
    const high = explore('high', limit);
    assert.ok(high.positions.every((p) => p.state !== 'repairing'));
    for (const [from, event, to] of high.edges) {
      if (to.state === 'implementing') {
        assert.equal(from.state, 'awaiting_round_approval');
        assert.deepEqual(event, E.roundApproved(from.round));
      }
    }
    assert.ok(high.positions.some((p) => p.state === 'awaiting_round_approval'));
  }
});

test('repair limits of zero, one and two are enforced and capped at two', () => {
  for (const risk of ['normal', 'high'] as const) {
    for (const limit of [0, 1, 2] as const) {
      // Rounds never exceed the note's limit.
      const { positions } = explore(risk, limit);
      assert.equal(Math.max(...positions.map((p) => p.round)), limit);
      // Requesting changes repeatedly runs exactly `limit` repairs, then pauses.
      let p = run(at('planning', 0, risk, limit), [E.planReady, E.planApproved, E.startRound]);
      let repairs = 0;
      for (;;) {
        p = p.state === 'awaiting_round_approval' ? run(p, [E.roundApproved(p.round)]) : p;
        p = run(p, [E.finished, E.verified, E.changes]);
        if (p.state === 'paused_for_human') {
          break;
        }
        repairs++;
        assert.equal(p.state, risk === 'high' ? 'awaiting_round_approval' : 'repairing');
        p = p.state === 'repairing' ? run(p, [E.startRound]) : p;
      }
      assert.equal(repairs, limit);
      assert.deepEqual(p, at('paused_for_human', limit, risk, limit));
    }
  }
  // A limit above two is not a valid position.
  assert.equal(isValidPosition({ ...at('planning'), maxRepairRounds: 3 }), false);
});

test('stops, pauses, interruption and abort', () => {
  let covered = 0;
  for (const state of ACTIVE) {
    for (const risk of ['normal', 'high'] as const) {
      const round = roundFor(state);
      const p = at(state, round, risk);
      if (!expectedValid(p)) {
        continue;
      }
      covered++;
      assert.deepEqual(transition(p, E.budget), {
        ok: true,
        next: at('paused_for_human', round, risk),
      });
      assert.deepEqual(transition(p, E.died), { ok: true, next: at('interrupted', round, risk) });
      assert.deepEqual(transition(p, E.abort), { ok: true, next: at('cancelled', round, risk) });
    }
  }
  // Every active state is covered: six for both risks, one each for the
  // risk-specific round-approval and repair states.
  assert.equal(covered, 14);
  // Interrupted: only abort; resume is deferred.
  const interrupted = at('interrupted', 1);
  assert.deepEqual(transition(interrupted, E.abort), { ok: true, next: at('cancelled', 1) });
  for (const event of sampleEvents().filter((e) => e.type !== 'abort')) {
    assert.deepEqual(transition(interrupted, event), { ok: false, code: 'illegal_transition' });
  }
  // A failed preflight, writer or tool check blocks from every active state,
  // with any block reason; violation reasons are a subset of block reasons.
  assert.deepEqual(BLOCK_REASONS, [
    'path_violation',
    'symlink_escape',
    'credential_finding',
    'unclear_origin',
    'writer_may_be_active',
    'tool_path_not_approved',
    'npm_builtin_config_present',
    'project_npmrc_present',
    'npm_ancestor_bin_present',
  ]);
  for (const reason of BLOCK_REASONS) {
    for (const state of ACTIVE) {
      const p = at(state, roundFor(state), state === 'awaiting_round_approval' ? 'high' : 'normal');
      assert.deepEqual(transition(p, { type: 'run_blocked', reason }), {
        ok: true,
        next: { ...p, state: 'blocked' },
      });
    }
    assert.deepEqual(transition(at('interrupted'), { type: 'run_blocked', reason }), {
      ok: false,
      code: 'illegal_transition',
    });
  }
  for (const reason of ['budget_insufficient', 'other', undefined, 1]) {
    assert.deepEqual(transition(at('verifying'), { type: 'run_blocked', reason } as never), {
      ok: false,
      code: 'invalid_event',
    });
  }
  // Violations block only from verifying.
  for (const reason of VIOLATION_REASONS) {
    assert.deepEqual(transition(at('verifying', 1), { type: 'violation', reason }), {
      ok: true,
      next: at('blocked', 1),
    });
  }
  // Changed inputs before a round invalidate the approval.
  for (const p of [
    at('plan_approved'),
    at('awaiting_round_approval', 1, 'high'),
    at('repairing', 1),
  ]) {
    assert.deepEqual(transition(p, E.inputsChanged), {
      ok: true,
      next: { ...p, state: 'approval_invalidated' },
    });
  }
});

test('every transition outside the table is refused and nothing changes', () => {
  let checked = 0;
  for (const p of allPositions()) {
    for (const event of sampleEvents()) {
      const before = JSON.stringify([p, event]);
      const result = transition(p, event);
      assert.equal(JSON.stringify([p, event]), before);
      const allowed = ALLOWED[p.state].includes(event.type);
      if (!allowed) {
        assert.deepEqual(
          result,
          { ok: false, code: 'illegal_transition' },
          `${p.state} ${event.type}`,
        );
      } else if (event.type === 'round_approved' && p.round !== 0) {
        assert.deepEqual(result, { ok: false, code: 'wrong_round' });
      } else {
        assert.equal(result.ok, true, `${p.state} ${event.type}`);
      }
      checked++;
    }
  }
  assert.equal(checked, allPositions().length * sampleEvents().length);
  // 135 valid positions times 14 event types (13 before `run_blocked`).
  assert.equal(checked, 1890);
  for (const state of TERMINAL_STATES) {
    assert.deepEqual(ALLOWED[state], []);
  }
});

test('invalid positions and events are refused, position first', () => {
  const badPositions: unknown[] = [
    null,
    'planning',
    { ...at('planning'), state: 'approved' },
    { ...at('planning'), risk: 'low' },
    { ...at('planning'), maxRepairRounds: 3 },
    { ...at('implementing'), round: -1 },
    { ...at('implementing'), round: 1.5 },
    { ...at('implementing', 0, 'normal', 1), round: 2 },
    at('planning', 1),
    at('plan_approved', 1),
    at('awaiting_round_approval', 0, 'normal'),
    at('repairing', 1, 'high'),
  ];
  for (const bad of badPositions) {
    assert.deepEqual(transition(bad as RunPosition, E.planReady), {
      ok: false,
      code: 'invalid_position',
    });
    assert.deepEqual(transition(bad as RunPosition, { type: 'nope' } as unknown as RunEvent), {
      ok: false,
      code: 'invalid_position',
    });
    assert.equal(pendingApproval(bad as RunPosition), undefined);
  }
  const badEvents: unknown[] = [
    null,
    'plan_ready',
    { type: 'approve' },
    { type: 'round_approved' },
    { type: 'round_approved', round: -1 },
    { type: 'round_approved', round: 0.5 },
    { type: 'round_approved', round: '0' },
    { type: 'violation', reason: 'other' },
    { type: 'budget_paused' },
  ];
  for (const bad of badEvents) {
    assert.deepEqual(transition(at('awaiting_round_approval', 0, 'high'), bad as RunEvent), {
      ok: false,
      code: 'invalid_event',
    });
  }
});

test('pending approval is derived from the position', () => {
  assert.deepEqual(pendingApproval(at('awaiting_plan_approval')), { kind: 'plan' });
  assert.deepEqual(pendingApproval(at('awaiting_round_approval', 2, 'high')), {
    kind: 'round',
    round: 2,
  });
  assert.ok(Object.isFrozen(pendingApproval(at('awaiting_plan_approval'))));
  for (const p of allPositions()) {
    if (p.state !== 'awaiting_plan_approval' && p.state !== 'awaiting_round_approval') {
      assert.equal(pendingApproval(p), undefined, p.state);
    }
  }
});

test('valid positions match the independent invariants exactly', () => {
  const all = grid();
  for (const p of all) {
    assert.equal(isValidPosition(p), expectedValid(p), JSON.stringify(p));
  }
  assert.equal(all.length, 14 * 2 * 3 * 5);
  assert.equal(allPositions().length, 135);
});

test('regression: a repair position needs a repair round within its limit', () => {
  for (const limit of [0, 1, 2] as const) {
    const p = at('repairing', 0, 'normal', limit);
    const before = JSON.stringify(p);
    assert.equal(isValidPosition(p), false);
    assert.deepEqual(transition(p, E.startRound), { ok: false, code: 'invalid_position' });
    for (const event of sampleEvents()) {
      assert.deepEqual(transition(p, event), { ok: false, code: 'invalid_position' });
    }
    assert.equal(pendingApproval(p), undefined);
    assert.equal(JSON.stringify(p), before);
  }
  assert.deepEqual(transition(at('repairing', 1, 'normal', 0), E.startRound), {
    ok: false,
    code: 'invalid_position',
  });
  assert.deepEqual(transition(at('repairing', 1, 'normal', 1), E.startRound), {
    ok: true,
    next: at('implementing', 1, 'normal', 1),
  });
});

test('position and event fields are read once', () => {
  const reads = new Map<string, number>();
  const counted = <T extends object>(name: string, value: T): T =>
    new Proxy(value, {
      get(target, key, receiver): unknown {
        const id = `${name}.${String(key)}`;
        reads.set(id, (reads.get(id) ?? 0) + 1);
        return Reflect.get(target, key, receiver);
      },
    });
  const result = transition(
    counted('position', at('awaiting_round_approval', 1, 'high')),
    counted('event', E.roundApproved(1)),
  );
  assert.deepEqual(result, { ok: true, next: at('implementing', 1, 'high') });
  for (const field of ['state', 'round', 'risk', 'maxRepairRounds']) {
    assert.equal(reads.get(`position.${field}`), 1, field);
  }
  assert.equal(reads.get('event.type'), 1);
  assert.equal(reads.get('event.round'), 1);
});
