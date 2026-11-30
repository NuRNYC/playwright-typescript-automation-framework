/**
 * Unit tests for the lexical path policy (ADR-0014 section 9, Phase 1).
 * Expected results are written by hand from the section 9 rules and the
 * approved refinements; non-ASCII characters are built with
 * `String.fromCharCode` so the source holds no ambiguous escapes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MATCH_WORK_LIMIT,
  PATH_REFUSALS,
  PROTECTED_DIRECTORIES,
  PROTECTED_FILES,
  WorkBudget,
  authorizePath,
  caseKey,
  isProtectedPath,
  matchPatternWithin,
  matchesPattern,
  type MatchOutcome,
  type PathScope,
} from './path-policy.ts';

const SHARP_S = String.fromCharCode(0xdf);

/** Runs the bounded matcher; `cost` is the number of units it charged. */
function measure(
  path: string,
  pattern: string,
  limit: number = MATCH_WORK_LIMIT,
): { outcome: MatchOutcome; cost: number; budget: WorkBudget } {
  const budget = new WorkBudget(limit);
  const outcome = matchPatternWithin(path, pattern, budget);
  return { outcome, cost: limit - budget.remaining, budget };
}

/** The per-attempt setup charge: `path.length + pattern.length + 1`. */
function setupCost(path: string, pattern: string): number {
  return path.length + pattern.length + 1;
}

// ---------------------------------------------------------------------------
// Matcher
// ---------------------------------------------------------------------------

test('literal patterns match exactly and case-sensitively, by whole segments', () => {
  const cases: [string, string, boolean][] = [
    ['docs/a.md', 'docs/a.md', true],
    ['docs/a.md', 'docs/A.md', false],
    ['docs/a.md', 'docs', false],
    ['docs', 'docs/a.md', false],
    ['docs/a.md', 'docs/a', false],
    ['docs/a.mdx', 'docs/a.md', false],
    ['a b/c(1).md', 'a b/c(1).md', true],
  ];
  for (const [path, pattern, expected] of cases) {
    assert.equal(matchesPattern(path, pattern), expected, `${path} ~ ${pattern}`);
  }
});

test('* matches within one segment and follows the dot rule', () => {
  const cases: [string, string, boolean][] = [
    ['docs/a.md', 'docs/*.md', true],
    ['docs/sub/a.md', 'docs/*.md', false],
    ['docs/.md', 'docs/*.md', false],
    ['docs/.hidden.md', 'docs/*.md', false],
    ['docs/a', 'docs/a*', true],
    ['docs/abc', 'docs/a*c', true],
    ['docs/ac', 'docs/a*c', true],
    ['docs/abd', 'docs/a*c', false],
    ['docs/aXbYc', 'docs/a*b*c', true],
    ['docs/aaab', 'docs/*a*ab', true],
    ['docs/x', 'docs/*', true],
    ['.env', '*', false],
    ['.env', '.*', true],
    ['.github', '.*', true],
    ['docs/.x', 'docs/.*', true],
    ['docs/a.md', 'docs/.*', false],
    ['a', '*a', true],
  ];
  for (const [path, pattern, expected] of cases) {
    assert.equal(matchesPattern(path, pattern), expected, `${path} ~ ${pattern}`);
  }
});

test('** matches zero or more whole segments anywhere and follows the dot rule', () => {
  const cases: [string, string, boolean][] = [
    ['src/a.ts', 'src/**', true],
    ['src/a/b/c.ts', 'src/**', true],
    ['src', 'src/**', true],
    ['srcx/a.ts', 'src/**', false],
    ['src/.hidden/x.ts', 'src/**', false],
    ['src/a/.hidden', 'src/**', false],
    ['src/x.ts', 'src/**/x.ts', true],
    ['src/a/b/x.ts', 'src/**/x.ts', true],
    ['src/a/b/y.ts', 'src/**/x.ts', false],
    ['src/.a/x.ts', 'src/**/x.ts', false],
    ['a/b/c', 'a/**/b/**/c', true],
    ['a/x/b/y/z/c', 'a/**/b/**/c', true],
    ['a/x/c', 'a/**/b/**/c', false],
    ['x', '**', true],
    ['a/b/c', '**', true],
    ['.github/x.yml', '**', false],
    ['a/.b/c', '**', false],
    ['.env', '**/.env', true],
    ['a/b/.env', '**/.env', true],
    ['a/.b/.env', '**/.env', false],
    ['x', '**/**', true],
    ['docs/a.md', '**/*.md', true],
    ['a.md', '**/*.md', true],
    ['docs/.a.md', '**/*.md', false],
  ];
  for (const [path, pattern, expected] of cases) {
    assert.equal(matchesPattern(path, pattern), expected, `${path} ~ ${pattern}`);
  }
});

test('long paths with several recursive wildcards stay correct within a small budget', () => {
  const long = Array.from({ length: 50 }, (_, i) => `s${String(i)}`);
  const path = [...long, 'x'].join('/');
  const star = 'a'.repeat(60);
  const cases: [string, string, MatchOutcome][] = [
    [path, '**/**/**/**/x', 'match'],
    [path, '**/**/**/**/y', 'no-match'],
    [path, 's0/**/s10/**/s20/**/s49/x', 'match'],
    [path, 's0/**/s20/**/s10/**/x', 'no-match'],
    [path, `${'**/'.repeat(40)}x`, 'match'],
    [path, `${'**/'.repeat(40)}*`, 'match'],
    [`d/${star}`, `d/${'*a'.repeat(30)}b`, 'no-match'],
    [`d/${star}`, `d/${'*a'.repeat(30)}`, 'match'],
  ];
  for (const [p, pattern, expected] of cases) {
    const { outcome, cost } = measure(p, pattern);
    assert.equal(outcome, expected, pattern);
    assert.equal(matchesPattern(p, pattern), expected === 'match', pattern);
    // No blow-up: a small multiple of the setup charge alone.
    assert.ok(cost <= 6 * setupCost(p, pattern), `${pattern}: ${String(cost)} units`);
  }
});

test('invalid inputs fail closed', () => {
  assert.equal(matchesPattern('docs/*.md', 'docs/*.md'), false);
  assert.equal(matchesPattern('/abs', '**'), false);
  assert.equal(matchesPattern('a/../b', '**'), false);
  assert.equal(matchesPattern('docs/a.md', 'docs/[a].md'), false);
  assert.equal(matchesPattern('docs/a.md', ''), false);
  assert.equal(matchesPattern('', '**'), false);
});

// ---------------------------------------------------------------------------
// Protection
// ---------------------------------------------------------------------------

test('every section 9 entry is protected, including directory roots', () => {
  for (const path of [
    'package.json',
    'package-lock.json',
    'CLAUDE.md',
    'eslint.config.mjs',
    'tsconfig.json',
    '.gitignore',
    '.npmrc',
    '.github',
    '.github/workflows/ci.yml',
    '.claude',
    '.claude/settings.json',
    'docs/adr',
    'docs/adr/0001-x.md',
    'playwright/.auth',
    'playwright/.auth/user.json',
    '.env',
    '.env.local',
    '.envrc',
  ]) {
    assert.equal(isProtectedPath(path), true, path);
  }
});

test('protected directories cover hidden descendants', () => {
  for (const path of [
    '.github/.hidden',
    '.github/workflows/.secret.yml',
    '.claude/.local/x',
    'docs/adr/.draft.md',
    'playwright/.auth/.state/session.json',
  ]) {
    assert.equal(isProtectedPath(path), true, path);
  }
});

test('protection is case-insensitive', () => {
  for (const path of [
    'claude.md',
    'Claude.MD',
    'PACKAGE.JSON',
    '.GitHub/workflows/ci.yml',
    '.GITHUB',
    'Docs/ADR/0001.md',
    'PLAYWRIGHT/.Auth/user.json',
    '.ENV',
    '.Env.Local',
    '.NPMRC',
  ]) {
    assert.equal(isProtectedPath(path), true, path);
  }
});

test('near misses are not protected', () => {
  for (const path of [
    'sub/.env',
    'src/package.json',
    'docs/CLAUDE.md',
    'docs/adr.md',
    'docs/adrx/a.md',
    'docs/adr-notes/a.md',
    'playwright/.authx',
    'playwright/auth/user.json',
    'github/x.yml',
    '.githubx/x',
    'env',
    'x.env',
  ]) {
    assert.equal(isProtectedPath(path), false, path);
  }
});

test('the case key is one documented deterministic comparison', () => {
  assert.equal(caseKey('CLAUDE.md'), 'claude.md');
  assert.equal(caseKey(`docs/stra${SHARP_S}e.md`), caseKey('docs/STRASSE.md'));
  assert.equal(caseKey('docs/Strasse.md'), caseKey('docs/STRASSE.md'));
  assert.notEqual(caseKey('docs/a.md'), caseKey('docs/b.md'));
  assert.equal(caseKey('a/B/c'), caseKey('A/b/C'));
});

test('protection lists and refusal codes are frozen', () => {
  for (const list of [
    PROTECTED_FILES,
    PROTECTED_DIRECTORIES,
    PATH_REFUSALS,
  ] as readonly (readonly string[])[]) {
    assert.ok(Object.isFrozen(list));
    assert.equal(Reflect.set(list, '0', 'x'), false);
    assert.throws(() => (list as string[]).push('x'), TypeError);
  }
  assert.equal(isProtectedPath('package.json'), true);
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

function scope(risk: 'normal' | 'high', allowedPaths: string[]): PathScope {
  return { risk, allowedPaths };
}

test('authorizePath: plan-only, scope and protected rules in order', () => {
  const cases: [string, PathScope, string | undefined][] = [
    ['docs/a.md', scope('normal', []), 'plan-only-task'],
    ['CLAUDE.md', scope('high', []), 'plan-only-task'],
    ['docs/a.md', scope('normal', ['docs/*.md']), undefined],
    ['docs/sub/a.md', scope('normal', ['docs/*.md']), 'outside-scope'],
    ['src/a.ts', scope('normal', ['docs/*.md', 'README.md']), 'outside-scope'],
    ['src/a/b.ts', scope('normal', ['docs/*.md', 'src/**']), undefined],
    ['CLAUDE.md', scope('normal', ['CLAUDE.md']), 'protected-needs-high-risk'],
    ['CLAUDE.md', scope('normal', ['*.md']), 'protected-needs-high-risk'],
    ['CLAUDE.md', scope('high', ['*.md']), 'protected-needs-literal-entry'],
    ['CLAUDE.md', scope('high', ['**']), 'protected-needs-literal-entry'],
    ['CLAUDE.md', scope('high', ['CLAUDE.md']), undefined],
    ['CLAUDE.md', scope('high', ['claude.md']), 'protected-needs-literal-entry'],
    ['claude.md', scope('high', ['*.md']), 'protected-needs-literal-entry'],
    ['claude.md', scope('high', ['claude.md']), undefined],
    ['.github/workflows/ci.yml', scope('high', ['.github/**']), 'protected-needs-literal-entry'],
    ['.github/workflows/ci.yml', scope('high', ['.github/workflows/ci.yml']), undefined],
    [
      'docs/adr/.draft.md',
      scope('high', ['docs/adr/**', 'docs/**']),
      'protected-needs-literal-entry',
    ],
    ['docs/adr/.draft.md', scope('high', ['docs/adr/.draft.md']), undefined],
    ['.env.local', scope('high', ['.env.local']), undefined],
    ['sub/.env', scope('normal', ['sub/.*']), undefined],
  ];
  for (const [path, s, code] of cases) {
    const decision = authorizePath(path, s);
    assert.deepEqual(
      decision,
      code === undefined ? { ok: true } : { ok: false, code },
      `${path} ${JSON.stringify(s)}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Review 0032: fast paths, long paths and the ** collapse
// ---------------------------------------------------------------------------

function longPath(count: number, insert?: { at: number; segment: string }): string {
  const segments = Array.from({ length: count }, (_, i) => `s${String(i)}`);
  if (insert !== undefined) {
    segments.splice(insert.at, 0, insert.segment);
  }
  return segments.join('/');
}

test('long literal patterns compare directly', () => {
  const path = longPath(10_000);
  const cases: [string, string, MatchOutcome][] = [
    [path, path, 'match'],
    [path, path.replace('s5000', 's5001'), 'no-match'],
    [path, `${path}/x`, 'no-match'],
    [`${path}/x`, path, 'no-match'],
    [path, path.toUpperCase(), 'no-match'],
  ];
  for (const [p, pattern, expected] of cases) {
    const { outcome, cost } = measure(p, pattern);
    assert.equal(outcome, expected);
    // The setup charge only: no work per segment.
    assert.equal(cost, setupCost(p, pattern));
  }
});

test('long non-recursive wildcard patterns pair segments one to one', () => {
  const path = longPath(10_000);
  const stars = Array.from({ length: 10_000 }, () => '*').join('/');
  const cases: [string, string, MatchOutcome][] = [
    [path, stars, 'match'],
    [path, `${stars}/*`, 'no-match'],
    [longPath(10_000, { at: 5000, segment: '.hidden' }), `${stars}/*`, 'no-match'],
    [path, stars.replace(/^\*/, 's*'), 'match'],
    [path, stars.replace(/^\*/, 'x*'), 'no-match'],
  ];
  for (const [p, pattern, expected] of cases) {
    const { outcome, cost } = measure(p, pattern);
    assert.equal(outcome, expected);
    // Linear: rows over 10,000 segments would need about 10^8 units.
    assert.ok(cost <= 2 * setupCost(p, pattern), String(cost));
  }
});

test('long recursive patterns, with and without dot-prefixed segments', () => {
  const plain = `src/${longPath(5000)}/x.ts`;
  const dotted = `src/${longPath(5000, { at: 2500, segment: '.cache' })}/x.ts`;
  const cases: [string, string, MatchOutcome][] = [
    [plain, 'src/**', 'match'],
    [plain, 'src/**/x.ts', 'match'],
    [plain, '**/s2500/**/*.ts', 'match'],
    [plain, 'src/**/y.ts', 'no-match'],
    [dotted, 'src/**', 'no-match'],
    [dotted, 'src/**/x.ts', 'no-match'],
    [dotted, '**/x.ts', 'no-match'],
    [dotted, 'src/**/.cache/**/x.ts', 'match'],
    [dotted, 'src/**/.*/**/x.ts', 'match'],
    // 500 adjacent `**` collapse into one; uncollapsed, their rows of 5,003
    // cells alone would exceed the limit.
    [dotted, `src/${'**/'.repeat(500)}.cache/**/x.ts`, 'match'],
  ];
  for (const [p, pattern, expected] of cases) {
    const { outcome, cost } = measure(p, pattern);
    assert.equal(outcome, expected, pattern.slice(0, 40));
    assert.equal(matchesPattern(p, pattern), expected === 'match');
    assert.ok(cost <= 4 * setupCost(p, pattern), String(cost));
  }
});

/**
 * Independent reference matcher for small inputs: plain recursion over
 * segments and characters, with no collapsing, rows or fast paths.
 */
function referenceSegment(pattern: string, segment: string): boolean {
  if (pattern.includes('*') && segment.startsWith('.') && !pattern.startsWith('.')) {
    return false;
  }
  const go = (p: number, s: number): boolean => {
    if (p === pattern.length) return s === segment.length;
    if (pattern[p] === '*') {
      for (let k = s; k <= segment.length; k++) {
        if (go(p + 1, k)) return true;
      }
      return false;
    }
    return s < segment.length && pattern[p] === segment[s] && go(p + 1, s + 1);
  };
  return go(0, 0);
}

function reference(segments: readonly string[], parts: readonly string[]): boolean {
  if (parts.length === 0) return segments.length === 0;
  const [part, ...rest] = parts;
  if (part === '**') {
    for (let k = 0; k <= segments.length; k++) {
      if (k > 0 && (segments[k - 1] ?? '').startsWith('.')) return false;
      if (reference(segments.slice(k), rest)) return true;
    }
    return false;
  }
  return (
    segments.length > 0 &&
    referenceSegment(part ?? '', segments[0] ?? '') &&
    reference(segments.slice(1), rest)
  );
}

test('adjacent ** collapse is equivalent under the dot rule (checked against a reference)', () => {
  const alphabet = ['a', '.b', 'c'];
  const paths: string[] = [];
  const grow = (prefix: string[]): void => {
    if (prefix.length > 0) paths.push(prefix.join('/'));
    if (prefix.length === 4) return;
    for (const segment of alphabet) grow([...prefix, segment]);
  };
  grow([]);
  assert.equal(paths.length, 120);
  const pairs: [string, string][] = [
    ['**/**', '**'],
    ['**/**/**', '**'],
    ['**/**/a', '**/a'],
    ['a/**/**/**', 'a/**'],
    ['**/.b/**/**', '**/.b/**'],
    ['*/**/**/c', '*/**/c'],
    ['**/**/*', '**/*'],
    ['.*/**/**/**/a', '.*/**/a'],
    ['**/**/.b/**/**/c', '**/.b/**/c'],
  ];
  for (const [repeated, collapsed] of pairs) {
    for (const path of paths) {
      const expected = reference(path.split('/'), repeated.split('/'));
      assert.equal(
        reference(path.split('/'), collapsed.split('/')),
        expected,
        `${repeated} vs ${collapsed} on ${path}`,
      );
      assert.equal(matchesPattern(path, repeated), expected, `${path} ~ ${repeated}`);
      assert.equal(matchesPattern(path, collapsed), expected, `${path} ~ ${collapsed}`);
    }
  }
  // The matcher also agrees with the reference on mixed non-collapsible patterns.
  for (const pattern of ['**/a/**', 'a/*/**', '*/.b', '**/c', 'a/**/c', '.b/**', '**/*c*/**']) {
    for (const path of paths) {
      assert.equal(
        matchesPattern(path, pattern),
        reference(path.split('/'), pattern.split('/')),
        `${path} ~ ${pattern}`,
      );
    }
  }
});

// ---------------------------------------------------------------------------
// Review 0033: the work budget
// ---------------------------------------------------------------------------

test('the work budget is 2,000,000 units, charged up front and closed once exceeded', () => {
  assert.equal(MATCH_WORK_LIMIT, 2_000_000);
  assert.equal(new WorkBudget().remaining, MATCH_WORK_LIMIT);
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.throws(() => new WorkBudget(bad), RangeError);
  }
  const budget = new WorkBudget(10);
  assert.equal(budget.charge(4), true);
  assert.equal(budget.charge(6), true); // an exact fit is not exhaustion
  assert.equal(budget.remaining, 0);
  assert.equal(budget.exhausted, false);
  assert.equal(budget.charge(1), false);
  assert.equal(budget.exhausted, true);
  const closed = new WorkBudget(10);
  assert.equal(closed.charge(11), false); // too big: nothing is spent on work
  assert.equal(closed.remaining, 0);
  assert.equal(closed.charge(0), false); // and nothing can be charged later
  assert.ok(PATH_REFUSALS.includes('match-too-complex'));
});

test('invalid charges throw RangeError and leave the budget unchanged', () => {
  const invalid = [
    Number.NaN,
    -1,
    -0.5,
    1.5,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    2 ** 53,
    Number.MAX_SAFE_INTEGER + 2,
  ];
  // On a fresh budget, a partly used one and an exhausted one.
  const fresh = new WorkBudget(10);
  const used = new WorkBudget(10);
  assert.equal(used.charge(4), true);
  const spent = new WorkBudget(10);
  assert.equal(spent.charge(11), false);
  for (const [budget, remaining, exhausted] of [
    [fresh, 10, false],
    [used, 6, false],
    [spent, 0, true],
  ] as const) {
    for (const units of invalid) {
      assert.throws(() => budget.charge(units), RangeError, String(units));
      assert.equal(budget.remaining, remaining, String(units));
      assert.equal(budget.exhausted, exhausted, String(units));
    }
  }
  // Valid work and exhaustion behave as before.
  assert.equal(fresh.charge(0), true);
  assert.equal(fresh.charge(10), true);
  assert.equal(fresh.remaining, 0);
  assert.equal(fresh.exhausted, false);
  assert.equal(fresh.charge(1), false);
  assert.equal(fresh.exhausted, true);
  assert.equal(used.charge(6), true);
  assert.equal(used.remaining, 0);
  assert.equal(spent.charge(0), false);
  const large = new WorkBudget();
  assert.equal(large.charge(Number.MAX_SAFE_INTEGER), false); // valid, but does not fit
  assert.equal(large.exhausted, true);
  assert.equal(large.remaining, 0);
});

test('each kind of work is charged as documented', () => {
  const cases: [string, string, MatchOutcome, number][] = [
    // Setup only: 3 + 3 + 1.
    ['a/b', 'a/b', 'match', 7],
    // Invalid input (a path with `*`): setup only.
    ['docs/*.md', 'docs/*.md', 'no-match', 19],
    // Setup 7; literal segment 1 + 1; star segment 1, a star step, a retry.
    ['a/b', 'a/*', 'match', 12],
    // Setup 5; star segment 1, a star step, a retry, a character match.
    ['ab', '*b', 'match', 9],
    // Setup 6; star segment 1, two character matches, one trailing star.
    ['ab', 'ab*', 'match', 10],
    // Setup 4; the dot rule refuses before any step.
    ['.a', '*', 'no-match', 5],
    // Setup 8; two rows of 3 cells 6; two row passes 3 + 3; two literal
    // comparisons of `b` against `a` and `b`, 2 each.
    ['a/b', '**/b', 'match', 24],
  ];
  for (const [path, pattern, expected, units] of cases) {
    const { outcome, cost } = measure(path, pattern);
    assert.equal(outcome, expected, `${path} ~ ${pattern}`);
    assert.equal(cost, units, `${path} ~ ${pattern}`);
  }
  // authorizePath: protection 9 + 1; for a protected path, each entry's
  // length + 1 (10 + 10).
  const protectedBudget = new WorkBudget(1000);
  assert.deepEqual(
    authorizePath('CLAUDE.md', scope('high', ['docs/*.md', 'CLAUDE.md']), protectedBudget),
    { ok: true },
  );
  assert.equal(1000 - protectedBudget.remaining, 30);
  // Protection 10, then each attempt as above: `src/**` 29, `docs/*.md` 30.
  const plainBudget = new WorkBudget(1000);
  assert.deepEqual(
    authorizePath('docs/a.md', scope('normal', ['src/**', 'docs/*.md']), plainBudget),
    { ok: true },
  );
  assert.equal(1000 - plainBudget.remaining, 10 + 29 + 30);
});

test('an exact budget decides and one unit less exhausts', () => {
  const deep = `src/${longPath(50)}/x.ts`;
  const cases: [string, string][] = [
    ['a/b', 'a/b'],
    ['a/b', 'a/*'],
    ['ab', 'ab*'],
    ['.a', '*'],
    [deep, 'src/**/x.ts'],
    [deep, '**/s25/**/*.ts'],
    [deep, 'src/**/.cache/**'],
    [`d/${'a'.repeat(60)}`, `d/${'*a'.repeat(30)}b`],
    [`d/${'a'.repeat(60)}`, `d/${'*a'.repeat(30)}`],
  ];
  for (const [path, pattern] of cases) {
    const full = measure(path, pattern);
    assert.notEqual(full.outcome, 'exhausted', pattern);
    const exact = measure(path, pattern, full.cost);
    assert.equal(exact.outcome, full.outcome, pattern);
    assert.equal(exact.budget.remaining, 0);
    assert.equal(exact.budget.exhausted, false);
    const short = measure(path, pattern, full.cost - 1);
    assert.equal(short.outcome, 'exhausted', pattern);
    assert.equal(short.budget.exhausted, true);
  }
});

test('recursive and within-segment matches beyond the limit are refused', () => {
  // 1,000 alternating `**/a` parts against 2,000 `a` segments then `b`.
  const segments = `${Array.from({ length: 2000 }, () => 'a').join('/')}/b`;
  const alternating = `${Array.from({ length: 1000 }, () => '**/a').join('/')}/b`;
  // One star, 100 `a` and `b` against 30,000 `a` then `b`: about 101
  // steps for every retry.
  const segment = `${'a'.repeat(30_000)}b`;
  const starry = `*${'a'.repeat(100)}b`;
  for (const [path, pattern] of [
    [segments, alternating],
    [segment, starry],
  ] as const) {
    assert.equal(measure(path, pattern).outcome, 'exhausted');
    assert.equal(matchesPattern(path, pattern), false);
    assert.deepEqual(authorizePath(path, scope('normal', [pattern])), {
      ok: false,
      code: 'match-too-complex',
    });
    // Each would otherwise match: an unlimited budget decides it.
    const unlimited = measure(path, pattern, Number.MAX_SAFE_INTEGER);
    assert.equal(unlimited.outcome, 'match');
    assert.ok(unlimited.cost > MATCH_WORK_LIMIT);
  }
});

const HEAVY_SEGMENT = `${'a'.repeat(20_000)}b`;
const MISS_C = `*${'a'.repeat(59)}c`;
const MISS_D = `*${'a'.repeat(59)}d`;
const HIT = `*${'a'.repeat(59)}b`;

test('one budget is shared across patterns and paths; nothing is matched after it runs out', () => {
  const alone = [MISS_C, MISS_D, HIT].map((pattern) => measure(HEAVY_SEGMENT, pattern));
  assert.deepEqual(
    alone.map((m) => m.outcome),
    ['no-match', 'no-match', 'match'],
  );
  for (const { cost } of alone) {
    assert.ok(cost > MATCH_WORK_LIMIT / 2 && cost < MATCH_WORK_LIMIT, String(cost));
  }
  // Alone, the matching entry authorizes the path; behind a non-matching
  // entry, the shared budget runs out first.
  assert.deepEqual(authorizePath(HEAVY_SEGMENT, scope('normal', [HIT])), { ok: true });
  const budget = new WorkBudget();
  assert.deepEqual(authorizePath(HEAVY_SEGMENT, scope('normal', [MISS_C, MISS_D, HIT]), budget), {
    ok: false,
    code: 'match-too-complex',
  });
  assert.equal(budget.exhausted, true);
  // After that, even trivial work is refused with this budget.
  assert.equal(matchPatternWithin('a', 'a', budget), 'exhausted');
  for (const [path, s] of [
    ['docs/a.md', scope('normal', ['docs/*.md'])],
    ['CLAUDE.md', scope('high', ['CLAUDE.md'])],
  ] as const) {
    assert.deepEqual(authorizePath(path, s, budget), { ok: false, code: 'match-too-complex' });
  }
  assert.equal(budget.remaining, 0);
  // Across paths: one budget passed to two decisions.
  const shared = new WorkBudget();
  assert.deepEqual(authorizePath(HEAVY_SEGMENT, scope('normal', [HIT]), shared), { ok: true });
  assert.deepEqual(authorizePath(`x${HEAVY_SEGMENT}`, scope('normal', [HIT]), shared), {
    ok: false,
    code: 'match-too-complex',
  });
});

test('standalone calls each get a fresh budget', () => {
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(authorizePath(HEAVY_SEGMENT, scope('normal', [HIT])), { ok: true });
    assert.equal(matchesPattern(HEAVY_SEGMENT, HIT), true);
  }
});

test('a realistic scope check uses a small share of the budget', () => {
  const entries = [
    'docs/*.md',
    'src/**',
    'tests/**/*.spec.ts',
    'scripts/*.ts',
    'README.md',
    'src/orchestrator/*.ts',
    'docs/**/*.md',
    'config/*.json',
    'src/**/fixtures/*.ts',
    'examples/**',
    'a/b/c.ts',
    'lib/**',
    'tools/*.mjs',
    'reports/**/*.json',
    'src/pages/*.ts',
    'src/api/**',
    'data/*.csv',
    'assets/**/*.png',
    'CHANGELOG.md',
    'zz/**',
  ];
  // 100 paths: half match only the last entry, half match none.
  const budget = new WorkBudget();
  for (let i = 0; i < 100; i++) {
    const path =
      i % 2 === 1
        ? `zz/module${String(i)}/sub/file${String(i)}.ts`
        : `nomatch/dir${String(i)}/deep/path/file${String(i)}.ts`;
    assert.deepEqual(
      authorizePath(path, scope('normal', entries), budget),
      i % 2 === 1 ? { ok: true } : { ok: false, code: 'outside-scope' },
    );
  }
  const used = MATCH_WORK_LIMIT - budget.remaining;
  assert.ok(used < MATCH_WORK_LIMIT / 10, String(used));
});
