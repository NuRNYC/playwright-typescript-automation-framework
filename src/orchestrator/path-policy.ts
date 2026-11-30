/**
 * Lexical path policy (ADR-0014 section 9, Phase 1). Pure and offline: it
 * reasons about path strings only and never touches the filesystem.
 * Change-time enforcement on real names (strict UTF-8 and NFC decoding,
 * `realpath` of the parent, symlinks, on-disk case collisions) is a later
 * step that reuses these functions on observed paths.
 *
 * Matching (`matchesPattern`), for a validated literal path and a validated
 * `allowed_paths` pattern, both in section 9 syntax:
 * - segment by segment, exact and case-sensitive;
 * - `*` matches zero or more characters within one segment;
 * - a whole-segment `**` matches zero or more whole segments anywhere, so
 *   `src/**` matches `src` itself;
 * - the dot rule: neither wildcard matches a segment that starts with `.`
 *   unless the pattern segment itself starts with `.`;
 * - no regular expression is built from input.
 *
 * Work limit. Matching runs against a `WorkBudget` of abstract work units,
 * charged before the work they pay for, so the bound does not depend on
 * machine speed. `checkPlanScope` gives one budget of `MATCH_WORK_LIMIT`
 * (2,000,000) units to a whole check and shares it across every intended
 * path and allowed entry; a standalone `authorizePath` or `matchesPattern`
 * call gets a fresh budget. One unit pays for a small, fixed amount of work:
 * - each pattern attempt: `path.length + pattern.length + 1` for a fixed
 *   number of linear passes over both inputs (validation, the `*` checks,
 *   the literal comparison, splitting, collapsing `**` and marking which
 *   parts contain `*`); this is charged again on every attempt, so repeated
 *   validation is paid for;
 * - the recursive case: `2 x (segments + 1)` for the two zero-filled rows,
 *   then `segments + 1` per pattern part, one per row cell written (every
 *   cell is written, so no row is cleared separately);
 * - a segment comparison without `*`: `1 + min(lengths)`;
 * - a segment comparison with `*`: 1 for the dot rule and final check, then
 *   1 per step of the greedy loop (a character match, a star, or a retry
 *   after a mismatch) and 1 per trailing `*`;
 * - in `authorizePath`: `path.length + 1` for the protection check, and for
 *   a protected path `entry.length + 1` per entry for the literal-entry
 *   check.
 * A charge that does not fit exhausts the budget for good: the work is not
 * done, the outcome is `exhausted`, and every later charge fails too. Memory
 * stays O(segments) for the two rows. Work outside authorization (the case
 * key and collision map in `checkPlanScope`) runs once per intended path and
 * is linear in the plan's size, so it is not charged.
 *
 * Protection (`isProtectedPath`) covers every section 9 entry and is decided
 * case-insensitively with `caseKey`, because the macOS filesystem treats
 * case variants as one file. A protected directory covers itself and every
 * descendant, dot-prefixed descendants included; protected files match the
 * whole path; `.env*` applies at the repository root only.
 *
 * Authorization (`authorizePath`): an empty `allowed_paths` authorizes
 * nothing; a protected path needs `risk: high` and an `allowed_paths` entry
 * with no wildcard that equals the path exactly (case-sensitive); any other
 * path must match at least one entry. When the budget runs out first, the
 * path is refused with `match-too-complex`, even if it would otherwise match.
 */
import { patternProblem, type Risk } from './task-note.ts';

/** Protected root-level files (section 9). Frozen. */
export const PROTECTED_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'CLAUDE.md',
  'eslint.config.mjs',
  'tsconfig.json',
  '.gitignore',
  '.npmrc',
] as const);

/** Protected directories (section 9 `<dir>/**`): the root and every descendant. Frozen. */
export const PROTECTED_DIRECTORIES = Object.freeze([
  '.github',
  '.claude',
  'docs/adr',
  'playwright/.auth',
] as const);

/** Section 9 `.env*`: a root-level name starting with this prefix. */
export const PROTECTED_ROOT_NAME_PREFIX = '.env';

/**
 * The one case comparison used for protection and for case collisions:
 * `String.prototype.toUpperCase` then `toLowerCase`, both locale-independent
 * Unicode mappings, so for example `STRASSE`, `Strasse` and the same word
 * spelled with U+00DF (sharp s) share a key. Deterministic for a given
 * JavaScript engine's Unicode version. It is a lexical approximation of
 * filesystem case-insensitivity; the real check on
 * disk happens at change time.
 */
export function caseKey(path: string): string {
  return path.toUpperCase().toLowerCase();
}

/** Whether a literal path is protected under section 9 (case-insensitive). */
export function isProtectedPath(path: string): boolean {
  const key = caseKey(path);
  if (PROTECTED_FILES.some((file) => caseKey(file) === key)) {
    return true;
  }
  if (
    PROTECTED_DIRECTORIES.some((dir) => {
      const dirKey = caseKey(dir);
      return key === dirKey || key.startsWith(`${dirKey}/`);
    })
  ) {
    return true;
  }
  return !path.includes('/') && key.startsWith(caseKey(PROTECTED_ROOT_NAME_PREFIX));
}

/** Work units one scope check may spend on authorization (section 9). */
export const MATCH_WORK_LIMIT = 2_000_000;

/**
 * A work budget, charged before the work it pays for. Once a charge does not
 * fit, the budget is exhausted for good: `remaining` drops to 0 and every
 * later charge fails, so no further matching happens. Limits and charges are
 * non-negative safe integers; anything else throws `RangeError` and leaves
 * the budget unchanged.
 */
export class WorkBudget {
  #remaining: number;
  #exhausted = false;

  constructor(limit: number = MATCH_WORK_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError('work limit must be a non-negative safe integer');
    }
    this.#remaining = limit;
  }

  get remaining(): number {
    return this.#remaining;
  }

  get exhausted(): boolean {
    return this.#exhausted;
  }

  /**
   * Reserves `units`; `false` (and exhausted) when they do not fit. Throws
   * `RangeError`, before any state changes, unless `units` is a
   * non-negative safe integer.
   */
  charge(units: number): boolean {
    if (!Number.isSafeInteger(units) || units < 0) {
      throw new RangeError('work charge must be a non-negative safe integer');
    }
    if (this.#exhausted) {
      return false;
    }
    if (units > this.#remaining) {
      this.#exhausted = true;
      this.#remaining = 0;
      return false;
    }
    this.#remaining -= units;
    return true;
  }
}

/** A bounded match: matched, did not match, or ran out of budget first. */
export type MatchOutcome = 'match' | 'no-match' | 'exhausted';

/**
 * Whether the literal `path` matches the `allowed_paths` pattern. Both must
 * pass section 9 syntax and the path must be literal; otherwise the result is
 * `false` (fail closed). Runs against a fresh `WorkBudget` and also returns
 * `false` if that budget runs out.
 */
export function matchesPattern(path: string, pattern: string): boolean {
  return matchPatternWithin(path, pattern, new WorkBudget()) === 'match';
}

/** `matchesPattern` against a given budget, keeping exhaustion distinct. */
export function matchPatternWithin(
  path: string,
  pattern: string,
  budget: WorkBudget,
): MatchOutcome {
  // Setup: a fixed number of linear passes over both inputs.
  if (!budget.charge(path.length + pattern.length + 1)) {
    return 'exhausted';
  }
  if (
    path.includes('*') ||
    patternProblem(path) !== undefined ||
    patternProblem(pattern) !== undefined
  ) {
    return 'no-match';
  }
  // Fast path 1: a literal pattern matches only the identical path.
  if (!pattern.includes('*')) {
    return path === pattern ? 'match' : 'no-match';
  }
  const segments = path.split('/');
  const parts = collapseRecursive(pattern.split('/')).map((text) => ({
    text,
    star: text.includes('*'),
  }));
  // Fast path 2: without `**`, segments pair up one to one.
  if (!parts.some((part) => part.text === '**')) {
    if (parts.length !== segments.length) {
      return 'no-match';
    }
    for (const [i, part] of parts.entries()) {
      const outcome = segmentMatches(part.text, part.star, segments[i] ?? '', budget);
      if (outcome !== 'match') {
        return outcome;
      }
    }
    return 'match';
  }
  // Recursive case: two reused rows over the path's segments.
  // reach[j] = 1: the parts consumed so far can match segments[0..j).
  const n = segments.length;
  if (!budget.charge(2 * (n + 1))) {
    return 'exhausted';
  }
  let reach = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  reach[0] = 1;
  for (const part of parts) {
    // One unit per row cell; every cell is written, so no clearing pass.
    if (!budget.charge(n + 1)) {
      return 'exhausted';
    }
    let any = false;
    if (part.text === '**') {
      // Zero or more whole segments, none of them dot-prefixed.
      let run = false;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && isDotSegment(segments[j - 1] ?? '')) {
          run = false;
        }
        run = run || reach[j] === 1;
        next[j] = run ? 1 : 0;
        any = any || run;
      }
    } else {
      next[0] = 0;
      for (let j = 0; j < n; j++) {
        let hit = false;
        if (reach[j] === 1) {
          const outcome = segmentMatches(part.text, part.star, segments[j] ?? '', budget);
          if (outcome === 'exhausted') {
            return 'exhausted';
          }
          hit = outcome === 'match';
        }
        next[j + 1] = hit ? 1 : 0;
        any = any || hit;
      }
    }
    if (!any) {
      return 'no-match'; // no prefix can match any more
    }
    [reach, next] = [next, reach];
  }
  return reach[n] === 1 ? 'match' : 'no-match';
}

/**
 * Drops a `**` that directly follows another `**`. Equivalent under the dot
 * rule: one `**` matches zero or more non-dot segments, and two in a row
 * match the concatenation of two such runs, which is again zero or more
 * non-dot segments.
 */
function collapseRecursive(parts: readonly string[]): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (part === '**' && out[out.length - 1] === '**') {
      continue;
    }
    out.push(part);
  }
  return out;
}

/** Why `authorizePath` refuses a path. */
export const PATH_REFUSALS = Object.freeze([
  'plan-only-task',
  'outside-scope',
  'protected-needs-high-risk',
  'protected-needs-literal-entry',
  'match-too-complex',
] as const);
export type PathRefusal = (typeof PATH_REFUSALS)[number];

export interface PathScope {
  readonly risk: Risk;
  readonly allowedPaths: readonly string[];
}

export type PathDecision =
  { readonly ok: true } | { readonly ok: false; readonly code: PathRefusal };

const TOO_COMPLEX: PathDecision = Object.freeze({ ok: false, code: 'match-too-complex' });

/**
 * Decides one literal path against a task's scope. Checks, in order:
 * 1. an empty `allowed_paths` gives `plan-only-task`;
 * 2. a protected path without `risk: high` gives `protected-needs-high-risk`;
 * 3. a protected path without a wildcard-free entry equal to it gives
 *    `protected-needs-literal-entry` (a matching wildcard never helps);
 * 4. any other path that matches no entry gives `outside-scope`.
 * If `budget` runs out before a decision, the result is `match-too-complex`.
 * Without a `budget`, the call gets a fresh one of `MATCH_WORK_LIMIT` units.
 */
export function authorizePath(
  path: string,
  scope: PathScope,
  budget: WorkBudget = new WorkBudget(),
): PathDecision {
  if (scope.allowedPaths.length === 0) {
    return { ok: false, code: 'plan-only-task' };
  }
  // Protection: a fixed number of passes over the path.
  if (!budget.charge(path.length + 1)) {
    return TOO_COMPLEX;
  }
  if (isProtectedPath(path)) {
    if (scope.risk !== 'high') {
      return { ok: false, code: 'protected-needs-high-risk' };
    }
    for (const entry of scope.allowedPaths) {
      // The `*` scan and the comparison: at most two passes over the entry.
      if (!budget.charge(entry.length + 1)) {
        return TOO_COMPLEX;
      }
      if (!entry.includes('*') && entry === path) {
        return { ok: true };
      }
    }
    return { ok: false, code: 'protected-needs-literal-entry' };
  }
  for (const entry of scope.allowedPaths) {
    const outcome = matchPatternWithin(path, entry, budget);
    if (outcome === 'match') {
      return { ok: true };
    }
    if (outcome === 'exhausted') {
      return TOO_COMPLEX;
    }
  }
  return { ok: false, code: 'outside-scope' };
}

function isDotSegment(segment: string): boolean {
  return segment.startsWith('.');
}

/**
 * One pattern segment against one path segment, charging `budget` before
 * each step. Without `*` the segments must be equal. With `*`, the dot rule
 * applies, then a greedy star match that remembers only the last star
 * (constant extra space, no recursion).
 */
function segmentMatches(
  pattern: string,
  star: boolean,
  segment: string,
  budget: WorkBudget,
): MatchOutcome {
  if (!star) {
    if (!budget.charge(1 + Math.min(pattern.length, segment.length))) {
      return 'exhausted';
    }
    return pattern === segment ? 'match' : 'no-match';
  }
  // The dot rule and the final check.
  if (!budget.charge(1)) {
    return 'exhausted';
  }
  if (isDotSegment(segment) && !isDotSegment(pattern)) {
    return 'no-match';
  }
  let p = 0;
  let s = 0;
  let last = -1;
  let resume = 0;
  while (s < segment.length) {
    // One step: a character match, a star, or a retry after a mismatch.
    if (!budget.charge(1)) {
      return 'exhausted';
    }
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === segment[s]) {
      p++;
      s++;
    } else if (p < pattern.length && pattern[p] === '*') {
      last = p;
      resume = s;
      p++;
    } else if (last !== -1) {
      p = last + 1;
      resume++;
      s = resume;
    } else {
      return 'no-match';
    }
  }
  while (p < pattern.length && pattern[p] === '*') {
    // One step per trailing star.
    if (!budget.charge(1)) {
      return 'exhausted';
    }
    p++;
  }
  return p === pattern.length ? 'match' : 'no-match';
}
