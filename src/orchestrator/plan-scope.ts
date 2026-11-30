/**
 * Plan-versus-task scope check (ADR-0014 sections 3 and 9, Phase 1). Pure,
 * lexical and offline.
 *
 * `checkPlanScope(note, plan)` takes a note accepted by `validateTaskNote`
 * and a plan accepted by `validatePlan` and checks every `intended_paths`
 * entry against the task with `authorizePath`:
 * - an empty `allowed_paths` permits only an empty `intended_paths`;
 * - a protected path needs `risk: high` and an equal literal entry;
 * - any other path must match an `allowed_paths` entry.
 * Two entries with the same `caseKey` but different spelling are a
 * `case-collision` (reported at the later index), because the macOS
 * filesystem treats them as one file.
 *
 * Problems are fixed codes at `intended_paths[i]`, in index order (for one
 * index, an authorization problem before a collision); no path text. What a
 * failing plan means for approval is decided by a later slice. Real
 * filesystem case and alias checks happen at change time.
 *
 * Work limit: one `WorkBudget` of `MATCH_WORK_LIMIT` (2,000,000) units is
 * shared by every intended path and allowed entry in one call (see
 * `path-policy.ts` for the accounting). If it runs out while index `i` is
 * being checked, the check is refused with `match-too-complex` at
 * `intended_paths[i]`, after the problems already found for earlier
 * indices, and stops: no later path is matched or checked for collisions.
 * A plan that would otherwise pass can be refused this way.
 */
import type { Plan } from './plan.ts';
import { WorkBudget, authorizePath, caseKey, type PathRefusal } from './path-policy.ts';
import type { TaskNote } from './task-note.ts';

export type PlanScopeCode = PathRefusal | 'case-collision';

export interface PlanScopeProblem {
  readonly code: PlanScopeCode;
  /** `intended_paths[i]`; never path text. */
  readonly at: string;
}

export type PlanScopeResult =
  { readonly ok: true } | { readonly ok: false; readonly problems: readonly PlanScopeProblem[] };

export function checkPlanScope(note: TaskNote, plan: Plan): PlanScopeResult {
  const scope = { risk: note.risk, allowedPaths: note.allowedPaths };
  const budget = new WorkBudget();
  const problems: PlanScopeProblem[] = [];
  const firstByKey = new Map<string, number>();
  for (const [index, path] of plan.intended_paths.entries()) {
    const at = `intended_paths[${String(index)}]`;
    const decision = authorizePath(path, scope, budget);
    if (!decision.ok) {
      problems.push({ code: decision.code, at });
      if (decision.code === 'match-too-complex') {
        return { ok: false, problems }; // budget spent: refuse and stop
      }
    }
    const key = caseKey(path);
    if (firstByKey.has(key)) {
      problems.push({ code: 'case-collision', at });
    } else {
      firstByKey.set(key, index);
    }
  }
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
