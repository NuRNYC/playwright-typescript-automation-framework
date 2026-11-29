# README health publication: live activation runbook

Status: **prepared, not executed** (ADR-0013 section 12, C5E-4; the
preparation was accepted through PR #63 on 2026-11-29, and live validation
is pending). Every step is a separate maintainer action, taken in order, after
the activation PR is reviewed and merged. Stop at the first unexpected
result: pause (step 0.3), keep the evidence, and report. Never retry a
write, patch a step or work around a check.

Destructive and human-edit scenarios (human commits, tampered sections,
forged markers, concurrent pushes, lost responses) are covered by the
synthetic unit tests and are **not** exercised live. A human commit is never
pushed to the real automation branch to test a refusal: a revert does not
remove it from history, and the branch would stay refused.

## 0. Conventions

1. **Evidence** is kept outside the repository and the vault. For each step
   record:
   - the dispatch run id and attempt;
   - the trusted execution commit;
   - the evaluated run id, attempt and source SHA;
   - the aggregate result JSON (the `readme-health-publication-<attempt>`
     artifact);
   - branch heads and PR numbers;
   - each new commit's verification state.

   Never record a token or request bodies.

2. **Dispatch** always targets `main`:

   ```sh
   gh workflow run readme-health-publish.yml --ref main \
     -f mode=<publish|integrate-main|preflight> -f publish=true \
     [-f run_id=<id> -f run_attempt=<n>]
   ```

3. **Pause** at any time: `gh variable delete README_HEALTH_PUBLISH`. The
   job gate then skips every run. For a stronger stop, also run
   `gh workflow disable readme-health-publish.yml`.

## 1. Disabled gate check

Preconditions:

- the activation PR is merged;
- `gh variable list` shows no `README_HEALTH_PUBLISH`;
- the setting "Allow GitHub Actions to create and approve pull requests" is
  off.

Dispatch `mode=preflight`. Expected: the run completes with the `publish`
job **skipped**. Stop if it runs.

## 2. Object-only preflight

1. Set the variable: `gh variable set README_HEALTH_PUBLISH --body enabled`.
2. Dispatch `mode=preflight`.

Expected:

- outcome `passed`;
- tree, single-parent and two-parent objects all `created-valid`;
- no new branch, ref change or PR.

Stop on any other result. Any `preflight-author-*`,
`preflight-committer-*`, `preflight-message-*` or
`preflight-signature-unverified` reason means that GitHub records
`GITHUB_TOKEN` commits differently from the executor's expectations. That
needs a design decision; the checks are never relaxed.

The result lists each returned commit object's SHA (or `none`). Inspect a
reported object read-only, without moving any ref:

```sh
gh api repos/NuRNYC/playwright-typescript-automation-framework/git/commits/<sha>
```

Delete the variable as soon as the job has started, so later dispatches stay
gated off.

> First attempt (2026-11-29, run 46213793701): `failed` with
> `preflight-message-mismatch` and `preflight-identity-mismatch`, recorded
> before the per-field diagnostics existed.
>
> Second attempt (2026-11-29, run 46216172504): `failed` with
> `preflight-message-trailing-newline-mismatch`,
> `preflight-committer-name-mismatch` and
> `preflight-committer-email-mismatch`. Object `8d47da3…` showed the bot
> as author, `GitHub <noreply@github.com>` as committer, verification
> `valid`, and no final LF. The commit contract was amended accordingly
> (ADR-0013 section 12; accepted through PR #65 on 2026-11-29); the
> preflight is to be repeated
> under it. Two-parent behaviour is not yet observed.

## 3. Select fresh eligible evidence

Take the newest successful push run of `Playwright UI Tests` on `main` whose
automatic README health dry run decided `refresh`. Record its run id, attempt
and source SHA.

## 4. First real refresh PR

1. Turn on "Allow GitHub Actions to create and approve pull requests"
   (Settings → Actions → General). Do this only now; the preflight does not
   need it.
2. Dispatch `mode=publish` with the recorded run id and attempt.

Expected:

- outcome `published`, with steps `create-branch`, `commit-section` and
  `open-pr`;
- one branch `automation/readme-test-health` with one README-only commit;
- that commit's author is `github-actions[bot]`
  (`41898282+github-actions[bot]@users.noreply.github.com`), its committer
  is `GitHub` (`noreply@github.com`), and its verification is `verified`
  with reason `valid`;
- the badge row and every byte outside the markers are unchanged;
- one PR whose marker names the source and head.

## 5. Repeat evaluation

Dispatch the same `mode=publish` run again. Expected: `no-op` /
`already-published`, with no new commit and still one open PR.

## 6. PR CI, required check and unattributed changes

1. The PR's `pull_request` run waits for approval. Approve it (Actions → the
   run → Approve workflows to run).

Record:

- whether the run completes and the required `test` check passes;
- whether the strict up-to-date rule is satisfied;
- how the `main-protection` rule for unattributed changes treats the
  automation commit (for example, an extra approval request or a blocked
  merge).

Stop and report if the PR cannot become mergeable through normal review.

## 7. Explicit maintenance after main advances

This needs `main` to advance through an ordinary reviewed merge. Wait for one;
do not create one for this test. Then:

1. Check that the automatic dry run of the new push run decided `refresh`.
2. Dispatch `mode=integrate-main`.

Expected:

- `published`, with steps `merge-main` and `update-pr-body`;
- one merge commit with parents `[previous branch head, main tip]`;
- the README outside the markers equals `main`'s;
- the PR marker names the new head.

A section conflict (`maintenance-conflict`) stops; it is never resolved
automatically.

## 8. Newer evidence updates the same PR

Dispatch `mode=publish` with that newer push run. Expected:

- `published`, with steps `commit-section` and `update-pr-body`;
- one new commit on the previous head;
- still exactly one PR.

## 9. Partial-success recovery (observe only)

If a run reports `write-outcome-unknown` or a partial `stopped` result:

1. Pause.
2. Inspect the branch and PR.
3. Re-dispatch the same mode once only when the result says which step was
   reconciled.

Expected: the planner's idempotent case, with no duplicate commit or PR.
Never induce this live; the synthetic tests cover it.

## 10. Protected merge and docs-only no-op

1. Approve the PR's CI, then merge it normally through protected `main`
   (`gh pr merge <n> --merge --match-head-commit <head>`). If `main` moved,
   run step 7 first.
2. Check the production run on the merge commit and its automatic dry run.

Expected: `no-op`, because the change was documentation-only with the same
metrics. A `mode=publish` dispatch for that run is also a `no-op`.

## 11. Pause

1. `gh variable delete README_HEALTH_PUBLISH`.
2. Dispatch `mode=preflight`.
3. Turn the repository setting back off if publication is to stay paused.

Expected: the `publish` job is skipped.

## Checks that need extra production runs or repository changes

| Step     | What it needs                                                 |
| -------- | ------------------------------------------------------------- |
| 1 and 11 | A dispatch while the variable is unset                        |
| 2        | Setting the variable                                          |
| 4 onward | The repository setting                                        |
| 6        | Approving a PR run                                            |
| 7 and 8  | A real, reviewed advance of `main`, which is not manufactured |
| 10       | A real merge                                                  |

A newer attempt of the same run (same SHA) would need a job re-run, which is
not planned. Nothing in this runbook has been executed.
