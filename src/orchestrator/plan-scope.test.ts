/**
 * Unit tests for the plan-versus-task scope check (ADR-0014 sections 3 and
 * 9, Phase 1). Notes and plans go through the real validators, so the
 * check only ever sees validated values.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { MATCH_WORK_LIMIT, WorkBudget, authorizePath } from './path-policy.ts';
import { checkPlanScope } from './plan-scope.ts';
import { validatePlan, type Plan } from './plan.ts';
import { REPOSITORY_NAME, validateTaskNote, type TaskNote } from './task-note.ts';

const SHARP_S = String.fromCharCode(0xdf);

function note(risk: 'normal' | 'high', allowedPaths: readonly string[]): TaskNote {
  const paths =
    allowedPaths.length === 0 ? ' []' : allowedPaths.map((p) => `\n  - '${p}'`).join('');
  const text =
    '---\n' +
    'task_id: scope-task\n' +
    'status: ready\n' +
    `repository: ${REPOSITORY_NAME}\n` +
    'base_branch: main\n' +
    `risk: ${risk}\n` +
    `allowed_paths:${paths}\n` +
    'max_repair_rounds: 2\n' +
    '---\n\n# Objective\n\nO.\n\n# Background\n\nB.\n\n# Acceptance criteria\n\n- [ ] C\n\n' +
    '# Constraints\n\nK.\n\n# Human decisions\n\nNone.\n';
  const result = validateTaskNote(new TextEncoder().encode(text));
  assert.ok(result.valid, JSON.stringify(result.diagnostics));
  return result.note;
}

function plan(intendedPaths: readonly string[]): Plan {
  const result = validatePlan({
    plan_schema_version: 1,
    summary: 'S.',
    steps: [{ title: 'T', detail: 'D' }],
    intended_paths: [...intendedPaths],
    behaviour_change: false,
    acceptance_checks: [],
    open_questions: [],
  });
  assert.ok(result.ok, JSON.stringify(result));
  return result.plan;
}

function problems(n: TaskNote, p: Plan): readonly { code: string; at: string }[] {
  const result = checkPlanScope(n, p);
  return result.ok ? [] : result.problems;
}

test('a plan-only task permits only an empty intended_paths list', () => {
  assert.deepEqual(checkPlanScope(note('normal', []), plan([])), { ok: true });
  assert.deepEqual(problems(note('normal', []), plan(['docs/a.md'])), [
    { code: 'plan-only-task', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(problems(note('high', []), plan(['docs/a.md', 'CLAUDE.md'])), [
    { code: 'plan-only-task', at: 'intended_paths[0]' },
    { code: 'plan-only-task', at: 'intended_paths[1]' },
  ]);
});

test('intended paths inside the declared scope pass', () => {
  assert.deepEqual(checkPlanScope(note('normal', ['docs/*.md']), plan(['docs/a.md'])), {
    ok: true,
  });
  assert.deepEqual(checkPlanScope(note('normal', ['src/**']), plan(['src', 'src/a/b.ts'])), {
    ok: true,
  });
  assert.deepEqual(checkPlanScope(note('normal', ['docs/*.md', 'src/**']), plan([])), { ok: true });
});

test('paths outside the declared scope are reported in index order', () => {
  assert.deepEqual(
    problems(note('normal', ['docs/*.md']), plan(['docs/sub/a.md', 'docs/b.md', 'src/a.ts'])),
    [
      { code: 'outside-scope', at: 'intended_paths[0]' },
      { code: 'outside-scope', at: 'intended_paths[2]' },
    ],
  );
  assert.deepEqual(problems(note('normal', ['src/**']), plan(['src/a/b.ts', 'src/.cache/x'])), [
    { code: 'outside-scope', at: 'intended_paths[1]' },
  ]);
});

test('protected paths need high risk and an exact literal entry', () => {
  assert.deepEqual(problems(note('normal', ['CLAUDE.md']), plan(['CLAUDE.md'])), [
    { code: 'protected-needs-high-risk', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(problems(note('high', ['*.md']), plan(['CLAUDE.md'])), [
    { code: 'protected-needs-literal-entry', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(checkPlanScope(note('high', ['CLAUDE.md']), plan(['CLAUDE.md'])), { ok: true });
  assert.deepEqual(problems(note('high', ['claude.md']), plan(['CLAUDE.md'])), [
    { code: 'protected-needs-literal-entry', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(problems(note('high', ['*.md']), plan(['claude.md'])), [
    { code: 'protected-needs-literal-entry', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(problems(note('high', ['.github/**']), plan(['.github/workflows/ci.yml'])), [
    { code: 'protected-needs-literal-entry', at: 'intended_paths[0]' },
  ]);
  assert.deepEqual(
    checkPlanScope(
      note('high', ['.github/workflows/ci.yml', 'docs/*.md']),
      plan(['.github/workflows/ci.yml', 'docs/a.md']),
    ),
    { ok: true },
  );
  // Protected roots and hidden descendants.
  assert.deepEqual(problems(note('high', ['docs/**']), plan(['docs/adr', 'docs/adr/.draft.md'])), [
    { code: 'protected-needs-literal-entry', at: 'intended_paths[0]' },
    { code: 'protected-needs-literal-entry', at: 'intended_paths[1]' },
  ]);
  // Mixed case of a protected directory.
  assert.deepEqual(problems(note('normal', ['Docs/**']), plan(['Docs/ADR/0001.md'])), [
    { code: 'protected-needs-high-risk', at: 'intended_paths[0]' },
  ]);
});

test('case-equivalent intended paths collide at the later index', () => {
  assert.deepEqual(
    problems(note('normal', ['docs/*.md']), plan(['docs/A.md', 'docs/b.md', 'docs/a.md'])),
    [{ code: 'case-collision', at: 'intended_paths[2]' }],
  );
  assert.deepEqual(
    problems(
      note('normal', ['docs/*.md']),
      plan([`docs/stra${SHARP_S}e.md`, 'docs/STRASSE.md', 'docs/Strasse.md']),
    ),
    [
      { code: 'case-collision', at: 'intended_paths[1]' },
      { code: 'case-collision', at: 'intended_paths[2]' },
    ],
  );
  // An authorization problem comes before a collision at the same index.
  assert.deepEqual(problems(note('normal', ['docs/a.md']), plan(['docs/a.md', 'docs/A.md'])), [
    { code: 'outside-scope', at: 'intended_paths[1]' },
    { code: 'case-collision', at: 'intended_paths[1]' },
  ]);
});

test('problems carry no path text and inputs are unchanged', () => {
  const canary = 'CANARY-path-77';
  const n = note('normal', ['docs/*.md']);
  const p = plan([
    `${canary}/a.md`,
    `docs/${canary}/b.md`,
    `docs/${canary.toLowerCase()}.md`,
    `docs/${canary}.md`,
  ]);
  const before = JSON.stringify({ n, p });
  const found = problems(n, p);
  assert.ok(found.length >= 3);
  assert.ok(!JSON.stringify(found).toLowerCase().includes('canary'));
  assert.equal(JSON.stringify({ n, p }), before);
});

// ---------------------------------------------------------------------------
// Review 0033: one work budget per check
// ---------------------------------------------------------------------------

/** A path segment whose star match costs a large, known share of the budget. */
const HEAVY = `${'a'.repeat(20_000)}b`;
const HEAVY_ENTRY = `**/*${'a'.repeat(44)}b`;

test('each heavy path costs between a third and a half of the budget', () => {
  const budget = new WorkBudget();
  assert.deepEqual(
    authorizePath(`p0/${HEAVY}`, { risk: 'normal', allowedPaths: [HEAVY_ENTRY] }, budget),
    {
      ok: true,
    },
  );
  const cost = MATCH_WORK_LIMIT - budget.remaining;
  assert.ok(2 * cost < MATCH_WORK_LIMIT && MATCH_WORK_LIMIT < 3 * cost, String(cost));
});

test('one budget is shared across a check; each call gets a fresh one', () => {
  const n = note('normal', [HEAVY_ENTRY]);
  const two = plan([`p0/${HEAVY}`, `p1/${HEAVY}`]);
  // Two heavy paths fit; checking the same plan again starts a new budget.
  assert.deepEqual(checkPlanScope(n, two), { ok: true });
  assert.deepEqual(checkPlanScope(n, two), { ok: true });
  // A third heavy path would match, but the shared budget runs out first.
  assert.deepEqual(checkPlanScope(n, plan([`p2/${HEAVY}`])), { ok: true });
  assert.deepEqual(problems(n, plan([`p0/${HEAVY}`, `p1/${HEAVY}`, `p2/${HEAVY}`])), [
    { code: 'match-too-complex', at: 'intended_paths[2]' },
  ]);
});

test('exhaustion keeps earlier problems in order and stops the check', () => {
  const n = note('normal', [HEAVY_ENTRY]);
  const p = plan([
    'docs/x.md', // outside scope
    `p0/${HEAVY}`,
    `P0/${HEAVY}`, // authorized, but a case collision with index 1
    `p2/${HEAVY}`, // the budget runs out here
    'other/y.md', // would be outside scope: not checked
    'DOCS/x.md', // would collide with index 0: not checked
  ]);
  assert.deepEqual(problems(n, p), [
    { code: 'outside-scope', at: 'intended_paths[0]' },
    { code: 'case-collision', at: 'intended_paths[2]' },
    { code: 'match-too-complex', at: 'intended_paths[3]' },
  ]);
});
