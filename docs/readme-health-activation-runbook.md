# README health publication: live activation runbook

Status: **executed; closeout accepted** (ADR-0013 section 12, C5E-4; the
preparation was accepted through PR #63 and the closeout through PR #68,
both on 2026-11-29). Controlled manual publication is complete. The planned
live checks, steps 1, 2, 4–8, 10 and the explicit paused-gate check of step
11, passed on 2026-11-29 (see "Observed results" below); steps 7 and 8 each
needed one body-only recovery run (step 9). Automatic publication is not
approved and stays disabled. Every step is a separate maintainer action,
taken in order, after the activation PR is reviewed and merged. Stop at the
first unexpected result: pause (step 0.3), keep the evidence, and report.
Never retry a write, patch a step or work around a check.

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
> (ADR-0013 section 12; accepted through PR #65 on 2026-11-29).
>
> Third attempt (2026-11-29, run 46224338315): **passed**. Both commits
> (`e19dcd8…`, single-parent; `f17fa30…`, two-parent with parents
> `[e19dcd8…, 06df7d0…]`) had the bot author, the GitHub committer,
> verification `valid`, exact messages and `main`'s tree. The gate was open
> for 7 seconds.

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

Observed on 2026-11-29 (not induced): steps 7 and 8 each stopped after
their first write with `state-changed-before-write`, before the body
update was sent. The observations are consistent with GitHub reporting the
pull request's new head with a delay. Each was followed by one controlled
dispatch of the same mode, which planned and completed only
`update-pr-body`. This does not mean every commit-plus-body operation will
stop.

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

## Observed results (2026-11-29)

These observations were accepted by the maintainer through PR #67 on
2026-11-29. The pending steps below are not accepted.

| Step                | Run                    | Observed                                                                                                     |
| ------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| 1. Disabled gate    | 46213036084            | `publish` job skipped                                                                                        |
| 2. Preflight        | 46224338315            | `passed` (after runs 46213793701 and 46216172504 failed and the commit contract was amended)                 |
| 4. First refresh PR | 46227132341            | `published`: PR #66, branch head `8f89c5af67aa597a9712b5de36299f9cbf551c22`, one verified README-only commit |
| 5. Repeat           | 46228996058            | `no-op` / `already-published`, no writes                                                                     |
| 6. PR CI            | 46227154096, attempt 2 | approved by the maintainer; `checks`, both shards and the required `test` passed, from integration 15368     |

For step 6, PR #66 was `CLEAN` with zero reviews under the current ruleset,
and the unattributed-changes rule did not require an extra approval for
that PR. This is an observation for PR #66, not a guarantee for later PRs.

The PR-creation setting was enabled manually for step 4 only and restored
to `false` afterwards. The activation variable is unset.

The remaining checks were observed later on 2026-11-29; the maintainer
accepted them through PR #68 on 2026-11-29:

| Step                       | Run                    | Observed                                                                                                                            |
| -------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 7. Maintenance             | 46230803036            | `stopped` / `state-changed-before-write` after `merge-main`: branch head `5e02836bd3dc2e04a606a4297a4baa143c2c42f2`, body unchanged |
| 9. Maintenance recovery    | 46268707443            | `published`, `update-pr-body` only; no commit, branch unmoved, marker names `5e02836…`                                              |
| 8. Newer evidence          | 46268978203            | `stopped` / `state-changed-before-write` after `commit-section`: head `1b8b2f75ebb494c0f85972aeadaeab4446d07459`, body unchanged    |
| 9. Newer-evidence recovery | 46269367539            | `published`, `update-pr-body` only; no commit, marker names `1b8b2f7…` and source 46230212359/1                                     |
| 6. PR CI (final head)      | 46269017172, attempt 2 | approved by the maintainer; `checks`, both shards and `test` passed from integration 15368; PR `CLEAN`, 0 behind                    |
| 10. Protected merge        | —                      | PR #66 merged as `4f9f47aa61fdbd050e2822745862c2d19bc8839a` with `--match-head-commit`                                              |
| 10. Production CI          | 46270491744            | passed, including `health`                                                                                                          |
| 10. Automatic dry run      | 46270891425            | `no-op` / `documentation-only-no-substantive-change`, metrics `same`, no proposed section                                           |
| 11. Paused gate            | 46272252771            | variable unset: `publish` job skipped, zero steps, no artifact                                                                      |

After the merge the README snapshot stays pinned to run 46230212359,
attempt 1, at `eed5080c085e8b62c3e51a6cdcf8753f27eb0e34`; it was not
rewritten to the merge commit. The maintenance and newer-evidence operations
needed one body-only recovery (see step 9). A bounded, read-only poll for
the pull request to report its new head before the body update is
proposed before C5E-5; it is not implemented or approved.

Final state: the activation variable is unset, settings are `read` /
`false`, no refresh PR is open, and `automation/readme-test-health` is
preserved at `1b8b2f7…`. Automatic publication is not approved and stays
disabled.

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
not planned. The planned steps were executed on 2026-11-29 as recorded
above; destructive and human-edit scenarios were not exercised live.
