# ADR-0013: Automated README health refresh pull requests

- **Status:** accepted in part. The maintainer accepted the implemented
  Phase C5A scope — sections 1 and 2 (markers and renderer, metric identity,
  strict pin reading and the refresh decision) — on 2026-11-28 through PR
  #55. Sections 3, 4 and 5 (the workflow, the credential model, publication
  and the dry-run bootstrap) remain **proposed and not approved**; each
  needs its own maintainer approval. The maintainer also accepted the
  implemented Phase C5B scope — section 6 (bounded evidence reading, the
  read-only live transport, the local dry-run evaluation and its entry
  script with the narrowly scoped token exception) — on 2026-11-28 through
  PR #56. One C5B check remains **outstanding**: running the entry command
  in an authenticated **local session** against a live run. Authenticated
  **CI** execution (the first C5C post-merge dispatch) is a separate check;
  neither substitutes for the other. The maintainer accepted the implemented
  Phase C5C scope — section 7 (the dispatch-only, read-only dry-run
  workflow) — through PR #57; its four post-merge dispatch checks are
  recorded there. The maintainer accepted the implemented Phase C5D scope —
  section 8 (the automatic `workflow_run` trigger of the same read-only dry
  run) — through PR #58; its production checks are recorded there. The
  maintainer accepted the implemented Phase C5E-1 scope — section 9, the
  pure publication planner only — through PR #60. Live branch ownership,
  credentials, the write transport, workflow publication and activation
  remain unresolved or proposed and are not approved. The visual display of
  job summaries and the authenticated local-session check remain unverified.
  For Phase C5E-2 the maintainer chose credential option A, the workflow
  `GITHUB_TOKEN` (section 4 note). Section 10 — the publication executor and
  its GitHub transport, implemented with publication **disabled** and wired
  into no workflow or script — was accepted by the maintainer through PR
  #61 on 2026-11-28, for the disabled executor and transport only.
  Publication wiring (the entry script and the publish job), write
  permissions, the repository-setting change, live validation, maintenance
  support for PRs behind `main`, and every activation step remain
  **pending** and not approved. Section 11 (C5E-3: the publication entry
  script, a manual-only publication workflow kept read-only and unarmed,
  and explicit integrate-main maintenance, with two additive contract
  changes approved by the maintainer on 2026-11-28) was accepted by the
  maintainer through PR #62 on 2026-11-29: the entry script and its
  environment exception, the disabled manual-only workflow wiring, explicit
  integrate-main maintenance, and the history, continuity and
  result-validation changes. Write permissions, settings changes,
  activation, automatic publication and live validation remain **pending**
  and not approved. Section 12 (C5E-4: the prepared activation change — job
  write permissions and `--activation enabled` behind the still-unset
  activation variable — an object-only preflight mode and the live
  activation runbook) was accepted by the maintainer through PR #63 on
  2026-11-29, as preparation only. The maintainer accepted the C5E-4
  closeout through PR #68 on 2026-11-29: controlled manual publication and
  its planned live checks are **complete** (section 12 live-validation
  records) — the object-only preflight, the first publication (PR #66),
  approved PR CI, a repeat no-op, integrate-main maintenance, newer
  evidence updating PR #66, the protected merge and its no-op, and an
  explicit paused-gate check. Two operations stopped after their first
  write and were completed by a later controlled run. A bounded read-only
  poll remains proposed. C5E-5 automatic publication is not approved and
  stays disabled.
- **Date:** 2026-11-28
- **Scope:** How the README "Test Automation Health" snapshot defined by
  [ADR-0012](0012-readme-test-automation-health.md) may later be refreshed
  through an automatically proposed, human-reviewed pull request. Reads the
  quality summary as [ADR-0009](0009-quality-reporting-dashboard.md) defines
  it and the Gate verdict as [ADR-0010](0010-quality-verdict-provenance.md)
  defines it. Changes neither contract, nor ADR-0011, nor ADR-0012's metric
  rules, nor the C1 diagnostic renderer.
- **Implementation (C5A):** pure modules and tests only:
  `src/reporting/readme-health.ts` (exact marker replacement, deterministic
  README section renderer, strict pin reader, structured metric identity),
  `src/reporting/refresh-decision.ts` (eligibility, ordering, freshness and
  no-op decision), and README section markers around the existing,
  unchanged snapshot. No workflow, credential, environment reader, network
  access, repository setting, branch or pull request is created.

## Context

ADR-0012 keeps the README snapshot by hand: a maintainer picks one completed
push-to-main run, checks its evidence, and opens a PR. Phase C3 made every
push run produce `unit-results-<attempt>`, `quality-summary-<attempt>` and
`test-health-<attempt>`; Phase C4 refreshed the README from such a run by
hand. Doing that by hand after every substantive change is repetitive, but
automating it touches several boundaries at once: privileged tokens,
untrusted artifacts, protected `main`, the strict required `test` check, and
the risk of a refresh PR triggering its own successor.

Observed repository facts (2026-11-28):

- `main` is protected by a ruleset: pull request required (0 approvals,
  threads resolved, extra approval for unattributed changes), required check
  `test` with strict up-to-date, no force push or deletion, no bypass actors.
  Other branches are unprotected.
- Workflow permissions default to read; **"Allow GitHub Actions to create and
  approve pull requests" is off**, so the built-in token cannot open a PR.
- Per GitHub's documentation, events caused by `GITHUB_TOKEN` create no new
  workflow runs, except that a PR it opens or updates gets `pull_request`
  runs in an **approval-required** state. A GitHub App installation token or
  a personal access token makes them run automatically.
- `workflow_run` workflows run from the default branch's workflow file.

## Decision

### 1. Section markers and the renderer (implemented, accepted)

The README section is delimited by exactly one pair of whole-line markers,
`<!-- test-health:start -->` and `<!-- test-health:end -->`. Replacement:

- keeps every byte outside the pair, including line endings;
- refuses a missing, duplicated, nested or out-of-order marker, any
  near-miss text beginning `<!-- test-health:`, and a marker that is not on
  its own line;
- refuses replacement content that contains marker text, a carriage return
  or no final newline.

`renderReadmeSection` renders only **complete CI evidence with a
`VERIFIED_PASS` verdict and a `SUMMARY_VERIFIED_ORIGIN` summary** of a push
run on `main` (both C1 sections
`complete`, every displayed row reported, definitions known, every unit test
passed). It reproduces the committed C4 section byte for byte (golden test),
pads tables as Prettier does, adds an outcome column for every non-zero
non-pass outcome and a retries column when retries occurred, and changes its
disclosure wording when the snapshot is maintained by reviewed automation
instead of by hand. It is separate from the CI diagnostic renderer, which
stays unchanged. The rendered section keeps all provenance — source commit,
run id, attempt, completion time and preparation date.

`parseSnapshotPin(section, repository)` reads the pinned commit, run,
attempt and completion time back from the README. It requires **exactly
one** Commit row, one CI run row and one Completed row (a duplicate is
refused even when it agrees); the run link must point at the expected
repository and repeat the cell's run id and attempt; the completion time
must be a real calendar instant (`isCalendarInstant`: `2026-02-30…`,
`…T24:00:00Z` and fractional seconds are refused). Nothing is guessed.

**Metric identity (structured).** `metricIdentity(model, verification)`
builds, field by field in a fixed order, everything that makes two
snapshots say different things:

- the README contract version (`README_CONTRACT_VERSION`, bumped whenever
  ADR-0012's counting rules or this record's presentation change) and the
  C1 model version;
- the verification state (ADR-0010 verdict and summary state);
- both evidence states with their sorted reasons;
- the unit counts, including `suites`;
- every Playwright row — each group, the authentication setup,
  Unclassified, the subtotals and totals — with `reported`, definitions,
  instances, executions, attempts, retries and every outcome column, plus
  the missing groups.

It deliberately excludes the source commit, run id, attempt, every
timestamp, the preparation date and the Node.js version: those are
provenance. `metricsEqual` compares identities structurally;
`metricsDigest` is the SHA-256 of the canonical identity. Rendered Markdown
is **never** used as the metric identity. A section rendered in
`reviewed-automation-pr` mode records its digest on one
`<!-- test-health-metrics: sha256:… -->` line, so that a later run can be
compared after the source artifacts expire; `parseMetricsDigest` accepts
exactly one such line. The manual C4 rendering carries none and is
unchanged. `compareMetrics` returns `same`, `different` or `unavailable`.

### 2. Refresh decision (implemented, accepted)

`decideRefresh` takes injected facts and returns `refresh`, `no-op`, `skip`
(not publishable, no action implied) or `blocked` (a human must decide),
always with fixed reason codes:

1. **Eligibility.** Exact repository and workflow path, `push` event, branch
   `main`, head repository equal to the repository (a fork is rejected),
   completed status and a positive identity. The attempt must **equal** the
   run's newest attempt: an older attempt is `attempt-superseded`; an
   attempt newer than the newest one is impossible and is
   `invalid-run-identity`. The completion time must be a real calendar
   instant. Every problem is reported together.
2. **Evidence.** Only `VERIFIED_PASS` with `SUMMARY_VERIFIED_ORIGIN`,
   complete unit and Playwright sections, matching identities, and a health
   bundle that matches the recomputed model. Each other state has its own
   reason; contradictions (`CONFLICT`, identity mismatch, bundle mismatch)
   are `blocked`. **A failed, partial or missing run is never replaced by an
   older successful one:** the README keeps its pinned snapshot, and the
   decision records why the new run was not published.
3. **Ordering by ancestry, then attempt.** Run ids never establish
   freshness. Against the README's pinned source the candidate must be a
   descendant; the same source is accepted only for the same run with a
   higher attempt (equal attempt is `no-op`, lower is rejected, a different
   run of the same commit is `blocked`); an ancestor or a divergent source
   is rejected; unknown ancestry is `blocked`.
4. **Two separate comparisons.**
   - **`candidate..main`** — what `main` holds that the candidate run did
     **not** test. Documentation-only: proceed. Test-affecting: the run is
     superseded (`skip`; a newer run will follow). Unknown impact or an
     unavailable list: `blocked`.
   - **`snapshot..candidate`** — what the candidate run **measured** that
     the snapshot did not. Test-affecting: refresh (re-pin) even when the
     figures are unchanged. Unknown impact or an unavailable list:
     `blocked`. Documentation-only or empty: refresh only when the metric
     identities differ (`substantive-change`) or the ADR-0012 30-day age
     limit has passed; otherwise `no-op`. When the snapshot's identity is
     unavailable (for example the manual C4 snapshot, which records no
     digest, after its evidence has expired), a no-op cannot be proved:
     the decision is `blocked` (`snapshot-metrics-unavailable`) unless a
     test-affecting change or the age limit already justifies a refresh.

   Changes of provenance alone — a new commit, run id, attempt or timestamp
   with an identical metric identity — never trigger a refresh. The refresh
   triggers are a test-affecting change since the snapshot, a different
   metric identity, and the age limit.

   Paths use the ADR-0012 section 6 minimum test-affecting list;
   documentation is a closed list (Markdown at the root or under `docs/`);
   everything else — tool, Node.js or browser versions, configuration,
   environment, unrecognised files — is unknown impact.

5. **Loop prevention.** A merged refresh PR changes only `README.md`, so its
   own push run sees a documentation-only `snapshot..candidate` range and,
   with an identical metric identity, returns `no-op` even though its
   commit, run, attempt and timestamps all differ (covered by an end-to-end
   pure test). A difference in metrics, outcomes (including setup and
   Unclassified), evidence state, verification state or contract version is
   substantive and is never hidden. Refresh PRs' own `pull_request` runs
   are never candidates (rule 1).

### 3. Proposed workflow (proposed, not approved, not implemented)

A new workflow, separate from `tests.yml`, triggered by `workflow_run`
(`Playwright UI Tests`, `completed`, branch `main`), with
`concurrency: readme-health-refresh` and `cancel-in-progress: false` so that
competing runs are serialized.

**Job 1, `evidence` — read-only** (`actions: read`, `contents: read`):

1. Reject before any download unless the payload says `push`, `main` and a
   head repository equal to this repository; then re-read the run attempt
   from the API (the payload is not trusted) and apply rule 1.
2. Check out trusted code: the default branch at the **exact SHA** recorded
   at job start, with `persist-credentials: false`. Code from the source run
   or from any artifact is never checked out, imported or executed.
3. Download exactly `unit-results-<attempt>`, `quality-summary-<attempt>`
   and `test-health-<attempt>` of that run id, through the ADR-0010
   operator's bounded, digest-checked transport. Archives are read in memory
   by bounded readers into fixed paths under `runner.temp`; nothing is
   extracted into the workspace.
4. Validate with the C2 parsers, recompute the C1 model with the bundle's
   recorded `generatedAt`, compare it with the bundle, obtain the verdict
   from the ADR-0010 reconciler, compute ancestry and both path lists from a
   trusted Git checkout, and call `decideRefresh`.
5. Upload one small, allow-listed decision artifact: action, reasons, run
   identity, and — for `refresh` only — the rendered section. No tokens,
   logs, signed URLs, private verdict bundles or per-test records.

**Job 2, `publish` — narrowly privileged** (`contents: write`,
`pull-requests: write`), only when job 1 decided `refresh`:

1. Check out the same trusted default-branch SHA. Treat the decision
   artifact as data: validate its schema, re-render the section from the
   recorded facts with the committed renderer rather than pasting it.
2. **Revalidate immediately before publication:** re-read the `main` tip,
   the candidate run attempt and the open refresh PR. If `main` moved, the
   attempt changed, or the decision would differ, stop without writing.
3. Replace only the marked section and commit to the fixed branch
   `automation/readme-test-health`, opening the single refresh PR or
   updating the open one. Never merge, never enable auto-merge, never push
   to `main`, never delete a branch.

**Automation-branch updates (initially append-only).** Updates add a commit
on top of the existing automation branch; there is no force push. Before
writing, the job lists the branch's commits since its merge base with
`main`: if any commit was not made by the automation identity, or any
commit touches anything outside the marked README section, the job stops
and reports `human-edit-detected` without writing. A branch that has fallen
behind `main` is updated by a merge from `main` only when that merge is
conflict-free; otherwise the job stops. A PR closed by a person is never
reopened; the next eligible run opens a new one. No retries within a run; a
re-run is a separate, attempt-specific evidence set.

**Multi-entry archives.** `test-health-<attempt>` holds two files. The
existing single-entry ZIP reader (`zip-entry.ts`) and its contract stay
unchanged. A separate bounded reader for a fixed, allow-listed set of entry
names (exact names, no directories, per-entry and total size limits,
compression-ratio limit, CRC and length checks) is proposed for that
artifact.

### 4. Credential model (proposed, decision required, not approved)

|             | `GITHUB_TOKEN`                                                                                                                                                              | GitHub App installation token                                                                                                                                  |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup       | Enable "Allow GitHub Actions to create and approve pull requests" (also lets the token approve PRs; approvals grant no merge power here: 0 required, the check still gates) | Create an App with Contents and Pull requests write on this repository only; store its private key as a secret, ideally in an environment restricted to `main` |
| Secrets     | None stored; token scoped per job, expires with the job                                                                                                                     | A long-lived private key to protect and rotate                                                                                                                 |
| PR CI       | `pull_request` runs start in an approval-required state: the maintainer must approve them before the required `test` check can report                                       | Runs start automatically                                                                                                                                       |
| Attribution | `github-actions[bot]`                                                                                                                                                       | The App's bot identity                                                                                                                                         |

Recommendation: start with `GITHUB_TOKEN`, since a reviewed PR needs a human
anyway and no credential is stored. **Not yet verified, and needed before
the publish job is enabled:** that an approved approval-required run
satisfies the strict required check, and how
`require_extra_approval_for_unattributed_changes` treats automation commits.

> **Note (2026-11-28, C5E-2).** The maintainer chose `GITHUB_TOKEN`
> (option A) for C5E-2. A GitHub App was not chosen. The two verifications
> above are still open and remain conditions for enabling a publish job;
> section 10 records what this choice means for ownership.

ADR-0010 currently says the operator is "local use only". Running its
reconciler in CI with `GITHUB_TOKEN` (`actions: read`) needs an ADR-0010
amendment and an update to the CLAUDE.md environment-exception list.

### 5. Dry-run bootstrap (proposed, not approved)

`workflow_run` and `workflow_dispatch` only work once the workflow file is on
the default branch, so no remote probe can run from a feature branch. The
sequence is therefore:

1. **C5B:** merge the workflow with only `workflow_dispatch` (inputs: run id
   and attempt) and the `evidence` job, hard-wired to dry run: no write
   permission is declared anywhere in the file.
2. Dispatch dry runs from `main` against recorded runs: the current eligible
   run, the C3 probe runs (failed unit tests, missing artifact, provenance
   mismatch), a pull request run (must be rejected before any download), and
   a documentation-only range (must be `no-op`).
3. **C5C:** add the `workflow_run` trigger to the still read-only job and
   observe decisions on real pushes.
4. **C5D:** add the `publish` job after the credential decision, then one
   controlled live refresh and its follow-up `no-op`.

Fork rejection can be tested only as logic unless a fork PR is made.

> **Note (2026-11-28, C5C).** The phases were renumbered as implemented: C5B
> became the local evidence reader and dry run (section 6), and step 1 above
> is delivered as C5C (section 7). Adding `workflow_run` and a `publish` job
> remain later, separately approved steps.

### 6. C5B: bounded evidence reading and local dry-run evaluation (implemented, accepted)

Read-only additions; no workflow, credential, environment reader, setting
or write path.

- **`src/reporting/zip-entries.ts`** — a separate bounded reader for an
  archive with an **exact, allow-listed set of entries**: the two-file
  `test-health-<attempt>` bundle and the one-file `unit-results-<attempt>`
  archive (whose entry name the single-entry reader cannot accept). It
  applies the `zip-entry.ts` rules per entry (no ZIP64, no encryption,
  stored or deflate only, regular files only, header agreement, CRC and
  length checks, bounded inflate, UTF-8) and adds: exact name set (missing,
  extra, duplicate and unknown names rejected; allow-listed names are plain
  file names, so traversal is impossible), contiguous entries in directory
  order from offset 0, per-entry and total size limits checked from the
  directory before inflating, and the shared archive and ratio limits.
  `zip-entry.ts` and its contract are unchanged; its private helpers are
  restated rather than exported.
- **`src/reporting/health-evidence.ts`** — the read-only evidence adapter
  over an **injected** `HealthEvidenceTransport`:
  1. Eligibility from run metadata **before any artifact request**:
     repository name and id, workflow path and id, push to `main`, head
     repository, completed status, attempt equal to the run's newest
     attempt, and a real completion instant. An ineligible run never
     reaches the artifact list.
  2. The verdict and summary origin from the ADR-0010 operator components
     (`collectEvidence` + `reconcileCollected`), which also download and
     digest-verify `quality-summary-<attempt>`. No verdict label from an
     artifact is used.
  3. `unit-results-<attempt>` and `test-health-<attempt>` of the same run
     only, with the operator's selection rules and the same bounded,
     redirect-restricted download, accepted only when SHA-256 of the exact
     bytes equals the API digest.
  4. The C1 model recomputed from the strictly parsed unit result and the
     verified summary, with the bundle's recorded `generatedAt`, compared
     with the bundle **byte for byte** (JSON as the C2 CLI serializes it,
     and the Markdown).
  5. `assessHistory` computes both ancestry relations through the
     operator's comparison and both changed-path lists. A listing that may
     be incomplete (truncated, paginated beyond the cap, unknown file
     status, a rename without its old path) is `null`, which the decision
     treats as `blocked`; renames and copies contribute both paths.
     Output is aggregate only: fixed reason and diagnostic codes, run
     identity and the recomputed model. Nothing is written or logged.
- **`src/reporting/readme-dry-run.ts`** — `parseDryRunArgs` (explicit
  `--run-id`, `--run-attempt`, `--readme`, `--prepared-on`, each exactly
  once) and `runReadmeDryRun`, which validates the README through an
  injected bounded reader (size, UTF-8, exactly one marker pair, an exact
  pin for the expected repository; otherwise `blocked`), runs the C5A
  decision with complete history, and returns a report labelled
  `"kind": "readme-health-dry-run", "dryRun": true` with the decision, its
  reasons, diagnostics and — only for `refresh` — the proposed section,
  rendered in `reviewed-automation-pr` mode and checked to apply to the
  README. It never writes the README, a file, a branch, a pull request or a
  setting, and stores no downloaded evidence or verifier bundle.
- **Reason code added:** `run-metadata-unavailable` (the run attempt or its
  newest-attempt number could not be read).

**Live read-only transport.** `src/reporting/health-transport.ts`
(`createHealthTransport`) composes the operator's `createTransport`
unchanged and adds three read-only operations with the same request rules
(token only on `API_ORIGIN` URLs, no redirects followed, bounded bodies,
fixed failure codes, no retries):

1. `GET /actions/runs/{id}` — the newest attempt (`run_attempt`, with a
   matching run id).
2. `GET /actions/runs/{id}/attempts/{n}/jobs` — every page until
   `total_count` (at most `MAX_PAGES` of `PER_PAGE`, total unchanged across
   pages); every job must have a positive safe-integer id that occurs only
   once within and across pages, belong to the requested run (`run_id`) and
   attempt, and be `completed` with a real `completed_at` instant. The
   latest one is the completion time; anything else is unavailable.
3. `GET /compare/{base}...{head}` — changed files, only when the head
   descends from the base (`ahead` or `identical`, base equal to the merge
   base). GitHub returns at most 300 files and documents no pagination for
   the file list, so a response with `COMPARE_FILE_LIMIT` (300) or more
   files is **never** marked complete; malformed entries make it
   unavailable.

**Entry script and credential exception.** `scripts/readme-health-dry-run.ts`
is the thin shell: explicit arguments, the live transport, the
`nodeReadReadme` adapter (read-only, `O_NOFOLLOW`, regular files only,
bounded, strict UTF-8) and one JSON report on standard output. The
maintainer authorized a narrowly scoped exception for this script to read
`QUALITY_VERDICT_GITHUB_TOKEN` (recorded in CLAUDE.md). It never accepts the
token as an argument or from a file, never prints or persists it, performs
no repository write and needs no write permission. ADR-0010's operator
policy is otherwise unchanged.

**Report sanitization.** The report's `sourceSha` is a validated
40-character lowercase hexadecimal SHA or `null` on every path, including
ineligible and error paths; every other field is a fixed code, an
integer, or text rendered from validated aggregates.

**Live read-only validation (2026-11-28).** Push-to-main run 46169020722,
attempt 1 of 1, source `ccb9ba6`, completed successfully; metadata matched
the policy (repository and workflow names and ids, event, branch, head
repository). The exact `quality-summary-1`, `unit-results-1` and
`test-health-1` archives were downloaded read-only to a private directory
outside the repository and the vault; each archive's SHA-256 equalled the
API digest, and the **real layouts passed the unweakened bounded readers**
(the single-entry reader for the summary, the exact-entry reader for the
one-file unit archive and the two-file health bundle). No reader rule was
relaxed.

The dry-run **command** was not run: `QUALITY_VERDICT_GITHUB_TOKEN` was not
set in the session. Instead the same library and live transport code were
replayed offline over the recorded read-only responses (no network, a fixed
placeholder token) against the marked README. Result: `refresh`, reason
`test-affecting-change-since-snapshot`; metrics `unavailable`
(diagnostic `readme-metrics-digest-absent`, because the manual C4 snapshot
records no metric digest), which the policy allows here because a
test-affecting change already justifies the refresh. Evidence was complete
and consistent: `VERIFIED_PASS`, `SUMMARY_VERIFIED_ORIGIN`, and a health
bundle equal byte for byte to the recomputed model. The proposed section
was not applied.

**Validation summary.** Verified: the real production archive layouts
and digests (run 46169020722). Passed: the recorded-response replay of the
dry run. **Outstanding:** execution of the authenticated entry command,
because `QUALITY_VERDICT_GITHUB_TOKEN` was absent from the session; no
credential was retrieved from `gh`, created or broadened to substitute for
it.

**Still open:** running the token-reading command itself against a live
run, and the workflow, credential and publication choices (sections 3–5),
which remain proposed and not approved.

### 7. C5C: read-only dry-run workflow bootstrap (implemented, accepted)

`.github/workflows/readme-health-dry-run.yml` registers the dry run on the
default branch so it can later be dispatched remotely. It changes nothing
in `tests.yml`, the Gate or the required check.

- **Trigger:** `workflow_dispatch` only, with `run_id` and `run_attempt`
  string inputs; the dry-run script validates them (`parseDryRunArgs`). No
  `workflow_run`, `push`, `pull_request` or schedule trigger. (C5D later adds `workflow_run`; see section 8.)
- **Trusted execution:** the job runs only when the event is
  `workflow_dispatch` and the ref is `refs/heads/main`; it checks out
  exactly `github.sha` (the `main` commit it was dispatched from) with
  `persist-credentials: false` and confirms `HEAD` equals that SHA. No code
  from the evaluated run or from any artifact is checked out, imported or
  executed; archives are read in memory as data. No dependency is installed:
  the dry-run code imports only Node.js built-ins.
- **Permissions:** `actions: read` and `contents: read` at workflow and job
  level, nothing else. No stored secret, no write token, no credential
  creation, no setting change.
- **Token mapping:** the job's temporary `github.token` is mapped to
  `QUALITY_VERDICT_GITHUB_TOKEN` in the environment of the evaluate step
  only, for `scripts/readme-health-dry-run.ts` (CLAUDE.md). It inherits the
  job's read-only scope and expires with the job.
- **Shared verifier components in CI are read-only:** the evaluate step
  runs the ADR-0010 transport and reconciler through the dry-run adapter.
  Every request is a GET; redirects are handled as in ADR-0010 (no token on
  the storage host); nothing is written to GitHub; the ADR-0010 operator
  script and its private evidence bundle are not used.
- **Inputs and data:** inputs reach the shell only through `env`; no
  `${{ }}` expression appears inside any `run` script. The report is written
  to `$RUNNER_TEMP`, re-validated by `parseDryRunReport` (at most
  `MAX_REPORT_BYTES` before parsing; exact keys; known actions, reasons and
  metric states; diagnostics only from the exact defined set, never merely
  code-shaped; a `refresh` must carry a validated source SHA and a non-empty
  proposed section, every other action a null one) and rendered to the
  job summary by `scripts/readme-health-dry-run-summary.ts`, which shows the
  proposed section only as literal text in a fence (omitted if it could
  close the fence). The summary distinguishes "dry-run command completed"
  from "eligible for a refresh pull request" (only `refresh`).
- **Output:** the aggregate `report.json` only, as
  `readme-health-dry-run-<attempt>` with 3-day retention. No archives,
  verifier bundle, credentials, logs or per-test records.
- **Bounds:** job timeout 10 minutes; every step has its own timeout;
  `concurrency: readme-health-dry-run` without cancelling a running dry run.
- **Contract tests:** `readme-health-workflow.test.ts` pins these properties
  in the committed workflow text.

Planned remote checks, after this workflow is on `main` and only when
separately authorized: an eligible production run; a pull-request run
(rejected before any download); invalid arguments (usage failure, no
report); and missing or expired evidence (explicit `skip` reasons). The
first of these is the **authenticated CI execution** check; it does not
replace the **authenticated local-session** check that C5B leaves
outstanding, which runs the same entry command with an operator-supplied
token.

**Observed post-merge dispatch checks (2026-11-28, `main` `44de40f`, PR #57
merge).** Each was dispatched manually from `main`; reports were downloaded
read-only to a private directory outside the repository and the vault.

| Check                   | Input                                                 | Observed                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Eligible production run | run 46175243257, attempt 1                            | [46175625405](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46175625405): every step succeeded; `refresh` (`test-affecting-change-since-snapshot`), metrics `unavailable` (`readme-metrics-digest-absent`); candidate identity matched the dispatched run and its commit `44de40f`; a 57-line proposal pinned to it; aggregate `readme-health-dry-run-1` (1785 bytes) |
| Pull request run        | run 46174454906, attempt 1                            | [46175690267](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46175690267): `skip` (`not-push-event`, `not-main-branch`), no proposal. The absence of artifact requests is established by unit tests, not observed in the log                                                                                                                                           |
| Invalid arguments       | `run_id=abc`                                          | [46175749676](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46175749676): evaluate step failed with `usage` (exit 2), fallback summary step succeeded, upload skipped, no artifact                                                                                                                                                                                    |
| Missing evidence        | run 46038081078 (pre-C3, no unit or health artifacts) | [46175820232](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46175820232): `skip` (`unit-evidence-unavailable`, `health-bundle-unavailable`; diagnostics `unit-artifact-missing`, `health-artifact-missing`), no proposal                                                                                                                                              |

The authenticated **CI** check is therefore done. Not verified: the visual
display of the job summaries (not exposed by the API, and no browser was
used) and the authenticated **local-session** check.

Publication and its credentials remain **not approved**.

### 8. C5D: automatic `workflow_run` dry run (implemented, accepted)

The same read-only workflow gains a second trigger; there is still no
publish job, write permission, stored credential or setting change.

- **Trigger:** `workflow_run` for workflow `Playwright UI Tests`, type
  `completed`, branch filter `main`, alongside the unchanged
  `workflow_dispatch`. Only that workflow can trigger evaluation, and this
  workflow triggers nothing, so it cannot trigger itself.
- **Source selection before any request:** a new step runs
  `scripts/readme-health-dry-run-source.ts` with the event name and the
  event payload **file** (`$GITHUB_EVENT_PATH`) as arguments; payload text is
  never interpolated into the workflow. `selectDryRunSource`
  (`src/reporting/dry-run-source.ts`) accepts, for `workflow_run`, only a
  `completed` action of a completed `push` run on `main` whose repository id
  and name, head repository id and name, workflow id and path equal the ADR-0010 trust
  policy (imported, not copied), and returns the completed event's **exact**
  run id and attempt. Otherwise it returns a fixed rejection
  (`upstream-not-push`, `upstream-not-main`, `upstream-foreign-repository`,
  `upstream-foreign-head-repository`, `upstream-wrong-workflow`,
  `upstream-not-completed`, `upstream-identity-invalid`, `payload-invalid`,
  `unsupported-event`). For `workflow_dispatch` it validates the inputs
  (`dispatch-inputs-invalid`). Only fixed keys with validated integers or
  fixed codes are written to the step outputs; a rejected source skips the
  evaluate step and the summary states the rejection code. Failed and
  cancelled upstream completions are still evaluated, so their decisions
  carry explicit reasons.
- **Exact attempt:** the evaluated attempt is the completed event's. The
  entry point re-reads the run's newest attempt through the API; if a re-run
  has superseded it, the decision is `skip` (`attempt-superseded`). The
  attempt is never switched.
- **API re-validation:** unchanged from section 6 — the entry point checks
  repository, workflow, event, branch, head repository, status, newest
  attempt and completion time through the API before any artifact request;
  the payload is never the authority.
- **Evaluated SHA versus trusted SHA:** the evaluated source is the
  candidate's `head_sha`, read from the API and reported as
  `candidate.sourceSha`. The trusted execution commit is `github.sha`, which
  differs by trigger: for `workflow_dispatch` it is the `main` commit the run
  was dispatched from; for `workflow_run` it is the latest `main` commit when
  the event was processed, unrelated to the completed run's head. In both
  cases the job requires `github.ref == refs/heads/main`, checks out exactly
  `github.sha` without persisted credentials and confirms `HEAD`; the summary
  names the trusted commit separately from the evaluated source.
- **Concurrency:** group
  `readme-health-dry-run-<event>-<evaluated run id>` without
  `cancel-in-progress`. GitHub allows one running and one pending run per
  group, and a newer pending run replaces an older pending one, so it is
  **not** an unlimited queue: a duplicate evaluation of the same run can be
  dropped. Different runs use different groups. A dropped evaluation only
  loses a dry-run report; nothing is published in this phase.
- **Behaviour change for dispatch:** invalid dispatch inputs are now
  rejected by the source step (`dispatch-inputs-invalid`, job succeeds with
  a rejection summary and no report) instead of failing the evaluate step
  with `usage` as observed in C5C.

Proposed post-merge checks (each separately authorized): one automatic
evaluation triggered by a production push completion on `main` (decision,
report and identities as in check 1 of section 7), and one manual dispatch
showing that `workflow_dispatch` still works.

**Observed production checks (2026-11-28, after the PR #58 merge
`cc3f0ae`).** Production run 46178866735, attempt 1, completed on `main`:

| Check                                                       | Run                                                                                                          | Observed                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automatic `workflow_run`                                    | [46179192529](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46179192529) | Source step selected `workflow_run run 46178866735 attempt 1` from the real payload; `refresh` (`test-affecting-change-since-snapshot`), metrics `unavailable` (`readme-metrics-digest-absent`); aggregate report (1784 bytes); evaluated and trusted SHA both `cc3f0ae` (the run's merge commit was still the `main` tip) |
| Manual dispatch, same run                                   | [46179268191](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46179268191) | Selected `workflow_dispatch run 46178866735 attempt 1`; report identical to the automatic one, including the proposed section                                                                                                                                                                                              |
| Automatic, after the README badge merge (PR #59, `ae08254`) | [46181121990](https://github.com/NuRNYC/playwright-typescript-automation-framework/actions/runs/46181121990) | Selected run 46180721989 attempt 1; `refresh` (`test-affecting-change-since-snapshot`): the README snapshot is still pinned to `305665b`, before the C5A–C5D code changes                                                                                                                                                  |

Not verified: the visual display of the job summaries, and the
authenticated local-session check.

Publication, its credentials and a publish job remain **not approved**.

### 9. C5E-1: pure publication planner (implemented, accepted — planner only)

`src/reporting/readme-publication.ts` (`planPublication`) decides, from a
**fresh** refresh decision and a snapshot of live repository state supplied
by a later integration phase, whether to `stop`, do nothing, or perform an
ordered list of append-only steps on the single automation branch
`automation/readme-test-health` and its one pull request into `main`. It
performs no I/O and cannot write; there is no workflow, transport,
credential, environment reader or setting change in C5E-1.

- **Writes only for a fresh `refresh`.** Every other decision is a `no-op`
  (`decision-not-refresh`); the proposed section must carry the candidate's
  metric digest.
- **Step types are append-only:** `create-branch` (at the main tip),
  `commit-section` (one README-only commit whose parent is an **expected**
  SHA, followed by a non-force ref update), `merge-main` (a merge commit with
  the branch head as first parent), `fast-forward-branch`, `open-pr` and
  `update-pr-body`. No step can force-update, delete, write to `main`,
  enable auto-merge or bypass protection.
- **Bytes outside the markers:** the new README is the **current main**
  README with only the marked section replaced, so the badge row and every
  other byte are preserved.
- **At most one open PR;** several open PRs, a PR for another branch or base,
  an open PR without the branch, or an open PR whose head is not the branch
  head all stop.
- **Ordering:** the branch's latest recorded source (from its newest refresh
  commit trailer) is compared by caller-computed ancestry and, for the same
  source commit, by attempt; older or divergent evidence stops
  (`older-than-branch`) whatever its run id.
- **Branch history:** every commit unique to the branch must be either an
  automation refresh commit (expected identity, exactly one
  `Readme-Health-Source` trailer, one parent, only `README.md`) or an
  automation merge of main (two parents, a `Readme-Health-Merge` trailer
  naming its second parent, which must be on `main`). Inherited main commits
  reach the branch only through such merges, so a merge may touch any file
  while a refresh commit may not. The end state must differ from the merge
  base only in `README.md`, and only inside the markers. Anything else stops
  (`human-edit-detected`, `unrelated-branch-change`,
  `readme-edited-outside-section`, `branch-history-unknown`).
- **Ownership is not authenticated by the planner.** Author and committer
  strings, trailers, PR-body markers and GitHub-verified commit signatures
  are each only consistency indicators, not proof that the automation alone
  controls the branch. The live ownership and credential mechanism — which
  credential, which branch protection, and whether a ruleset restricted to
  that identity is available for it in this repository — is **unresolved**
  and must be verified by the integration phase before writes are enabled.
  Until then the planner's approved baseline is the `head=` recorded in the
  open PR's marker by the last automation write; a different branch head
  stops (`branch-moved-since-last-publication`) unless validated continuity
  is supplied (below).
- **Published state must agree.** When the branch carries a refresh commit,
  its section must contain exactly that trailer's run pin and metric digest
  (`published-state-inconsistent`), and an open PR's marker must name the same
  source at its recorded head (`pr-marker-source-mismatch`). A matching
  trailer alone never means `already-published`: the published section must
  also equal the freshly rendered section for that source, ignoring only its
  `Prepared` row (`published-section-mismatch`). The digest comment does not
  authenticate the surrounding Markdown; the integration phase must
  re-render from validated evidence, and once that evidence has expired the
  published Markdown is unverified beyond these checks.
- **Lost-response repair.** If a refresh commit or a main integration
  succeeded but the PR-body update was lost, the next evaluation finds the
  branch ahead of the marker's head. Repair is allowed only when the caller
  supplies validated continuity — the marker's head is an ancestor of the
  current head, and the complete list of commits in between, each of which
  satisfies the automation contract — and the marker names the source that
  was current at its head. The plan then updates the PR body only, without a
  new commit. Unknown, incomplete or mismatched continuity, or any human
  commit, stops; strict refusal stays the default when proof is absent.
- **Cases covered:** first publication; repeated evaluation
  (`already-published`); newer evidence (append and body update); `main`
  advanced (merge main, then commit on the merge result); a merged PR (fast
  forward the branch, then a fresh cycle); a manually closed PR
  (`refresh-pr-closed`, never reopened or replaced automatically); partial
  success (a commit without a PR only opens the PR; a branch at the main tip
  without commits gets the commit and PR).
- **Revalidation and non-atomicity:** every plan carries the expected main
  SHA, branch SHA and open-PR number and head. Checks across `main` and the
  branch are not one atomic transaction, so the executor must re-read them
  before every step and stop on any change; commits are created against the
  expected parent and published by a non-force ref update, which GitHub
  rejects unless it is a fast-forward of the current ref. A README blob SHA
  alone is not the concurrency guard. A merge conflict stops without
  overwriting. Required CI and the `main` protections still apply.
- **A PR left behind `main`:** on a `no-op` the plan reports
  `open-pr-behind-main` instead of silently stranding the PR under strict
  up-to-date checks, and writes nothing (an automatic integration on every
  no-op could cascade CI runs). An explicit operator request
  (`maintenance: 'integrate-main'`) plans only a merge of main and a body
  update for a valid open PR. Merging main into the automation branch
  triggers PR CI, not a production push, so it cannot start a refresh loop.
- **Lost evaluations:** a queued evaluation dropped by concurrency is not
  assumed to be covered by the next pending run, which may be ineligible.
  Recovery is a manual dispatch of the dry run against the latest eligible
  production run; the planner's idempotent cases then converge.

**Acceptance (2026-11-28, PR #60).** The maintainer accepted the pure
planner only. Still **unresolved or proposed, not approved:** the live
ownership mechanism, the publication credential, the write transport, the
publication workflow job and its activation. No publishing capability or
write permission exists in any workflow.

### 10. C5E-2: publication executor and transport, disabled (implemented, accepted — disabled executor and transport only)

**Credential: option A, the workflow `GITHUB_TOKEN`** (maintainer decision,
2026-11-28). No secret is stored and the token expires with its job. Every
refresh PR's CI runs wait for the maintainer's approval. GitHub's rulesets
accept roles, teams, Apps and Dependabot as bypass actors, not the
built-in Actions identity, so the automation branch **cannot be restricted
to this identity**, and `github-actions[bot]` is shared by every workflow
in the repository. No branch isolation is claimed.

**Scope.** Local implementation and synthetic tests only:

- `src/reporting/readme-publication-transport.ts`: the GitHub transport.
  Reads compose the read-only `createHealthTransport` unchanged (main tip,
  ancestry, newest attempt) and add GETs for the automation branch ref,
  raw README bytes at a commit, `compare`, commit files, Git commits and
  trees, and the branch's pull requests (same-repository heads only). Writes
  are exactly six fixed requests: `POST /git/refs`, `POST /git/trees`,
  `POST /git/commits` (explicit single parent; no author, committer or
  signature fields), `PATCH /git/refs/heads/automation/readme-test-health`
  with `force: false`, `POST /pulls` (head the automation branch, base
  `main`) and `PATCH /pulls/{number}` (body only). The adapter type allows
  only POST and PATCH; there is no DELETE, merge, `main` ref, auto-merge,
  review or settings request. Responses are `ok`, `rejected` (400, 401,
  403, 404, 409, 422, 429) or `unknown` (timeout, network, 5xx, redirect,
  malformed or oversized success body).
- `src/reporting/readme-publication-executor.ts`: `runPublication`.
- Tests for both over injected transports and an in-memory synthetic
  repository.

No workflow, entry script, environment reader, permission, repository
setting, variable or credential is added or changed, and nothing was
dispatched. The read-only dry-run workflow is unchanged. A unit test fails
if any workflow references the publication modules or grants
`contents: write`, `pull-requests: write` or `write-all`.

**Executor.**

- **Disabled by default.** Without `activation: 'enabled'` it reads,
  evaluates and plans, then returns `disabled` with the planned step kinds
  and performs no write.
- **Independent validation before planning.** The `main` README is read at
  the tip just resolved. Evidence and the proposal are recomputed with the
  C5B dry run over that README, and its report is re-validated with the
  strict report parser, the requested run and attempt, a validated source
  SHA and a metric digest in the proposed section. The branch history must
  be complete and a linear first-parent chain from the merge base, every
  single-parent commit's files are listed, a merge's second parent is
  checked against `main`, and the branch and merge-base READMEs are read.
  Every pull request for the branch is listed; a full page is incomplete.
  When an open PR's marker names an older head, continuity from that head
  is read and validated.
- **The accepted C5E-1 planner** reconstructs the expected README from the
  current `main` README (only the marked section replaced, so badges and
  every other byte are preserved) and compares the published section with
  the freshly rendered one, not with its digest comment. Only its step
  kinds are executed.
- **No merge.** Any plan needing a merge of `main` stops with
  `maintenance-required` before writing, and a `no-op` that reports an open
  PR behind `main` adds `maintenance-required`. `POST /merges` is never
  used, because checking the result's parents would detect a race only
  after the branch had changed. Safe fast-forwards are supported.
- **Revalidation before every write:** the `main` tip, the branch head,
  the candidate's newest attempt, and the open PR's number, state, head SHA,
  head branch, base branch and **exact body** are re-read and compared with
  the expected state; any change (`state-changed-before-write`,
  `candidate-attempt-superseded`) or read failure (`state-unavailable`)
  stops. The expected state starts from the planning read and advances only
  after one of the executor's own writes has succeeded and its response has
  been validated (the moved ref, the opened PR, the updated body).
- **Recorded-source re-verification.** Before a write builds on content
  already on an unmerged branch — a newer commit on top of it, or a PR-body
  repair pointing at it — the section on the branch head is compared with a
  section freshly rendered from evidence for its **recorded** source (the
  latest refresh trailer), ignoring only the `Prepared` row. For the same
  source as the candidate, that is the candidate's fresh proposal;
  otherwise `createSourceRenderer` reads the recorded run attempt again
  with the C5B evidence reader, which must still be eligible, evaluate to
  complete matching evidence for the recorded commit, and render to the
  recorded metric digest. A mismatch stops (`recorded-section-mismatch`),
  and evidence that cannot be verified or reconstructed — expired,
  superseded, mismatched or unavailable — stops
  (`recorded-source-unverifiable`). The digest comment is never treated as
  authenticating the Markdown. This check also runs while publication is
  disabled. A branch already merged into `main` (behind it) is not
  re-verified, because the fast-forward discards nothing unmerged.
- **Commits.** The created tree must equal the parent's tree except
  `README.md`, whose blob id is recomputed locally. The created commit must
  have exactly that tree, the expected parent, the planned message, author
  and committer `github-actions[bot]`, and GitHub's verified signature.
  Otherwise it stays unreferenced (`created-object-unexpected`). Only then
  is the branch moved, by a non-force update that GitHub refuses unless it
  fast-forwards the current ref.
- **Lost responses.** A definite rejection stops (`write-rejected`). An
  ambiguous one is never retried: the relevant state is re-read, the
  observation (`applied`, `not-applied` or `unknown`) is reported, and the
  run stops (`write-outcome-unknown`). The next run converges through the
  planner's idempotent cases: an already-published section is a no-op, a
  commit without a PR only opens the PR, and a lost PR-body update is
  repaired from validated continuity without a new commit.
- **Synthetic coverage:** the disabled switch, first publication, repeat
  no-op, newer evidence, older evidence, the post-merge fast-forward cycle,
  human edits (including a reverted human commit, which stays in history),
  a forged unsigned automation-shaped commit, an altered section, changed
  state before and between writes, a concurrent push refused by the
  non-force update, a superseded attempt, unreadable state, incomplete
  history, invalid evaluations, maintenance required, partial success,
  lost responses for every write kind, a PR body or base changed between
  planning and a write or between writes, a newer candidate over a tampered
  older section, a body repair over a tampered section, and an unverifiable
  recorded source. The production re-renderer is tested in
  `health-evidence.test.ts` against the C5B synthetic evidence: it
  reproduces the dry run's proposal byte for byte and renders nothing for a
  different commit or digest, a superseded attempt or expired evidence.

**Trusted-writer assumption.** Author and committer names, trailers, PR
markers and GitHub's signature flag are consistency indicators, not proof
of exclusive ownership: anyone with write access — the maintainer, or any
workflow or App granted it — can write the automation branch as the same
or another identity. Independent of identity, the executor detects
changed files other than `README.md`, README edits outside the markers, a
section that differs from an independent re-render for the same source,
non-linear or non-automation-shaped history, and a head that moved since
the last recorded write without validated continuity. Not detectable, and
therefore a maintainer trust assumption: a writer producing exactly the
bytes the automation would produce (harmless by construction), and misuse
by someone holding write or admin access. The reviewed PR, required CI and
`main` protection remain the controls.

**Limitations.**

- An open PR left behind `main` cannot be merged under the strict
  up-to-date check and is not integrated automatically. GitHub's "Update
  branch" creates a merge commit by a person, which later stops as a human
  edit. The remedy is a maintainer decision and is not yet defined.
- After a ref update, GitHub may report the PR's old head briefly; the
  revalidation before the body update then stops, and the next run repairs
  the body from continuity.
- **Remaining races.** Revalidation narrows but cannot close the window
  between the last read and each write: GitHub offers no compare-and-swap
  for a PR body, a tree or a commit. The ref update is guarded by GitHub
  itself (non-force, so a concurrent push is refused rather than
  overwritten), but a PR body, base or title edited after the final
  revalidation and before `PATCH /pulls/{number}` lands is overwritten by
  the automation body; the next run then sees the marker and body it wrote.
  A base change in that window is not reverted (only the body is sent).
  Objects created before a stop stay unreferenced and harmless.
- Re-verifying a recorded source needs its artifacts. Once they expire, a
  newer candidate on top of that unmerged branch stops as
  `recorded-source-unverifiable` until the maintainer merges or closes the
  PR.
- Not yet observed live: that GitHub records API-created `GITHUB_TOKEN`
  commits with author and committer `github-actions[bot]`, a verified
  signature and the exact message. If it does not, the first live
  publication stops with `created-object-unexpected` without moving the
  branch.
- A stopped run converges only when a later run occurs (the next automatic
  evaluation or a manual dispatch).
- Branch histories of 100 or more commits, or comparisons of 300 or more
  files, are treated as incomplete and stop.
- Once the candidate's artifacts expire, a re-render is impossible and the
  evaluation is no longer a refresh.

**Remaining activation steps (pending; each needs separate approval):**

1. An entry script and a dated CLAUDE.md environment exception for its token
   (the publish step only), with an ADR amendment.
2. A `publish` job: `needs` the dry run; `actions: read`, `contents: write`,
   `pull-requests: write`; its own concurrency group; gated on a `refresh`
   decision, an activation variable, and initially a manual dispatch input.
3. The maintainer enables "Allow GitHub Actions to create and approve pull
   requests" and sets the activation variable.
4. Controlled live checks: first publication, repeat no-op, newer evidence,
   a human-edit refusal, older evidence, approval of the PR's CI and the
   strict required check, the unattributed-changes rule, merge followed by
   a `no-op`, and pausing by unsetting the variable.
5. Publication on `workflow_run`, only after those checks.

**Acceptance (2026-11-28, PR #61).** The maintainer accepted the disabled
executor and transport only. Still **pending, not approved:** publication
wiring (an entry script, its environment exception and the publish job),
any write permission, the repository-setting change and activation
variable, live validation (including commit attribution and signing,
approved PR CI against the strict required check, and the
unattributed-changes rule), maintenance support for an open PR behind
`main`, and every activation step above. The limitations above stand. No
publishing capability or write permission exists in any workflow.

> **Amendment (2026-11-28, C5E-3; see section 11).** The maintainer approved
> two additive changes to the contract above for C5E-3. (A) The transport
> gains a separate `createMergeCommit` on the same `POST /git/commits`
> endpoint, accepting exactly two validated, distinct SHA parents and used
> only by explicit integrate-main maintenance; `createCommit` stays strictly
> single-parent, and there is still no new endpoint, `POST /merges`, force
> update, deletion or write to `main`. (B) Branch-history and continuity
> validation are generalized so that an automation merge of `main` is
> accepted on later evaluations (section 11). The text above remains the
> record of C5E-2 as accepted.

### 11. C5E-3: publication wiring and explicit maintenance (implemented, accepted — disabled wiring and maintenance only)

Live publication stays **disabled**. Nothing in this section grants a
write permission, sets the activation variable, changes a repository
setting or creates a credential.

**Contract change A — merge commits.** `createMergeCommit(message, tree,
[first, second])` refuses anything but two distinct 40-hex SHAs before any
request and sends `{ message, tree, parents: [first, second] }` to
`POST /git/commits` without author, committer or signature fields. It is
called only from the integrate-main maintenance step.

**Contract change B — history validation.** For the branch's unique
commits (`compare/main...branch`):

- the comparison must be complete, and the commit list duplicate-free;
- each commit's first parent is the previous listed commit, and the last
  listed commit is the exact branch head (an empty list requires the merge
  base to be the head);
- the first commit's first parent is **not** assumed to be on `main`
  because it is unlisted: its ancestry against the pinned `main` tip is
  read and must be `identical` or an ancestor; otherwise the run stops
  (`branch-base-not-on-main`), and unknown ancestry stops
  (`branch-ancestry-unknown`);
- every two-parent commit's second parent is checked against the pinned
  `main` tip the same way (unknown ancestry stops), and its parents must be
  distinct; the planner then requires the automation identity, the exact
  two-parent shape and a `Readme-Health-Merge: main=<second parent>`
  trailer, and the executor the signature indicator.

**Continuity.** When an open PR's marker names an older head, continuity is
taken from this validated first-parent history: the commits after
`marker.head`, which the planner requires to be automation-shaped, with the
marker's source equal to the source at that head. When `marker.head` is not
in that history, no continuity is inferred and the run stops
(`branch-moved-since-last-publication`); the separate comparison used in
C5E-2 is removed. All human-edit checks are unchanged.

**Explicit maintenance (`integrate-main`).** `runMaintenance` is a separate
entry point; routine publication still stops with `maintenance-required`
whenever its plan would merge, and never invokes this path. Maintenance
evaluates no new candidate. It requires the planner's integrate-main plan
for one open refresh PR whose branch has diverged from `main`, a branch
section re-verified against freshly rendered evidence for its recorded
source, and the signature indicator on every branch commit. The narrow
three-way merge:

- `main`'s README must contain valid markers, and its health section must
  equal the merge base's section byte for byte; otherwise the run stops
  (`maintenance-conflict`); missing or invalid README states stop
  (`maintenance-readme-invalid`);
- the branch's changes are confined to the marked section (planner: only
  `README.md` changed, bytes outside the markers equal the merge base's);
- the merged README is `main`'s README with the verified branch section
  inside the markers, so `main`'s bytes outside the section are preserved;
- the merged tree is `main`'s tree with only `README.md` replaced; every
  other entry and the README's regular-file mode (`100644`) must match, and
  the README blob id is recomputed locally;
- the commit has parents `[expected branch head, pinned main tip]` in that
  order, the planner's merge message and trailer, the automation identity
  and a verified signature, all checked before a non-force branch update;
- the PR body is then updated to record the new head.

Both histories are preserved: the branch head remains the first parent and
the main tip the second; nothing is copied over the branch's change.
Revalidation before every write and lost-response handling are as in
section 10; after a lost ref update or body update the next run reconciles
through the planner (the merge already applied is accepted as history; a
lost body update is repaired from continuity).

**Entry script.** `scripts/readme-health-publish.ts` wires the executor,
the C5B evaluator, the recorded-source renderer and the transport. Its
arguments are validated before any network access
(`src/reporting/readme-publication-cli.ts`):

    --mode publish --run-id <id> --run-attempt <n> --prepared-on <YYYY-MM-DD> --activation <enabled|disabled>
    --mode integrate-main --prepared-on <YYYY-MM-DD> --activation <enabled|disabled>

Activation defaults to nothing: the flag is required, and only the literal
`enabled` permits writes. It reads exactly one environment variable,
`README_HEALTH_PUBLISH_TOKEN` (a dated CLAUDE.md exception), never accepts a
token as an argument or from a file, and prints one aggregate JSON result
of fixed codes, integers and validated SHAs; no token, remote error body or
raw evidence is ever printed. Exit codes: 0 result printed (whatever the
outcome), 1 token missing or internal error, 2 usage.

The workflow summary renders a result only after a strict parser accepts
it: exact keys and known codes, completed steps an ordered prefix of the
planned steps, a reconciliation naming the next unfinished planned step,
`disabled` and `no-op` with nothing completed or reconciled, and
`published` with a validated source commit, every planned step completed
and nothing to reconcile; a `stopped` result keeps any valid partial
progress. A failed command or an absent or invalid result is reported as
"No valid publication result is available; repository write status is
unconfirmed." — zero writes are never inferred from a failure.

**Workflow.** `.github/workflows/readme-health-publish.yml`, separate from
the unchanged read-only dry-run workflow:

- `workflow_dispatch` only (inputs `mode`, `run_id`, `run_attempt`,
  `publish`), never `workflow_run`;
- the job runs only on `main`, with the `publish` input `true` **and**
  `vars.README_HEALTH_PUBLISH == 'enabled'`; the variable is unset;
- permissions stay `actions: read`, `contents: read` at workflow and job
  level, and the script is invoked with `--activation disabled`, so even a
  gated run only plans;
- checkout of `github.sha` with `persist-credentials: false`, confirmed
  before use; no dependency install; no evaluated-run or artifact code is
  executed, and no dry-run report is consumed — the job recomputes and
  revalidates the evidence itself;
- the job token is mapped to `README_HEALTH_PUBLISH_TOKEN` in the publish
  step only; inputs reach the shell through the environment;
- one concurrency group, `readme-health-publication`, for every
  publication and maintenance run, `cancel-in-progress: false`.
  Concurrency serializes this workflow's runs only; it does not stop other
  repository writers (the maintainer, other workflows or Apps), which the
  revalidation and the non-force update guard against only as far as
  section 10 describes.

**Exact future change to arm publication** (each part needs separate
approval; not made here):

```yaml
# .github/workflows/readme-health-publish.yml, job `publish`
permissions:
  actions: read
  contents: write
  pull-requests: write
# and in the publish step:
--activation enabled
```

plus enabling "Allow GitHub Actions to create and approve pull requests"
and setting `README_HEALTH_PUBLISH=enabled`. Guard tests currently forbid
all three repository-side parts.

**Tests.** Synthetic only:

- maintenance: a merge keeping both histories, followed by a successful
  routine evaluation and a no-op; changed badges and text outside the
  section preserved from `main`; repeated cycles; disabled planning;
  not-applicable without a PR; conflict refusal (enabled and disabled);
  unverifiable or altered recorded sections; lost ref-update, body-update
  and merge-commit responses with safe recovery; concurrent changes and a
  refused non-force update; an unsigned created merge never referenced;
- history: an unlisted first parent that is not on `main`, unknown
  ancestry, duplicate listings, a marker head outside the validated
  history, and human or unauthorized merge shapes (a human merge, a merge
  without or with a wrong trailer, a second parent off `main`), each in
  both routine and maintenance modes;
- the transport's two-parent function and unchanged single-parent commits;
- arguments validated before any request, a missing token, disabled
  operation and aggregate output free of token and remote error text, and
  the strict result parser and summary;
- the publication workflow's gates, read-only permissions, disabled
  invocation, concurrency, pinned checkout and single token mapping, and
  the dry-run workflow's separation;
- guard tests, deliberately updated: wiring is permitted only in the
  publication workflow and its two scripts, while `contents: write`,
  `pull-requests: write`, `write-all` and `--activation enabled` stay
  forbidden in every workflow.

**Remaining limitations.**

- Non-atomicity: GitHub offers no compare-and-swap for trees, commits or
  PR bodies; the window between the last revalidation and each write
  remains (section 10). The non-force ref update is the only guarded write.
- A maintenance merge needs the recorded source's evidence; once it has
  expired, maintenance stops (`recorded-source-unverifiable`).
- Main changing the health section itself (for example a manual refresh on
  `main`) is a conflict; it is never resolved automatically.
- Not yet observed live: attribution and signing of API-created
  `GITHUB_TOKEN` commits and merges, approval of PR CI, the strict required
  check after approval, and the unattributed-changes rule.

**Acceptance (2026-11-29, PR #62).** The maintainer accepted the
publication entry script and its `README_HEALTH_PUBLISH_TOKEN` environment
exception, the disabled manual-only workflow wiring (read-only
permissions, `--activation disabled`, gated on the `publish` input and the
unset activation variable), explicit integrate-main maintenance, and the
history, continuity and result-validation changes, together with the
corresponding ADR-0010 amendment. Still **pending, not approved:** any
write permission, the repository-setting change, the activation variable,
`--activation enabled`, automatic publication, and live validation
(attribution and signing, PR CI approval, the strict required check and the
unattributed-changes rule). The limitations above stand. No workflow holds
a write permission.

### 12. C5E-4: prepared manual activation (implemented, accepted — controlled manual publication and planned live checks complete)

C5E-4 prepares activation without performing it. After this change the
publication job holds write permissions and invokes the executor with
`--activation enabled`, but it still runs **only** when dispatched from
`main` with `publish: true` **and** `vars.README_HEALTH_PUBLISH ==
'enabled'`; the variable stays unset, the repository setting "Allow GitHub
Actions to create and approve pull requests" stays off, and nothing is
dispatched. Setting the variable, changing the setting and each live step
of the runbook are separate maintainer actions.

**Workflow boundary.**

- `workflow_dispatch` only; no `workflow_run` publication.
- Workflow-level permissions stay `actions: read`, `contents: read`.
- Only the `publish` job is granted `actions: read`, `contents: write`,
  `pull-requests: write`. No other job or workflow may hold a write
  permission, and only this job may pass `--activation enabled` (guard
  tests).
- Trusted checkout of `github.sha` without persisted credentials, no
  dependency install, no artifact or evaluated-run code, one job-token
  mapping in the publish step, and the single non-cancelling concurrency
  group are unchanged.
- `contents: write` does not reach `main`: the `main-protection` ruleset
  requires a pull request and has no bypass actor, and the executor has no
  request that targets `main`. `pull-requests: write` together with the
  repository setting also lets the token approve pull requests; approvals
  grant nothing here because 0 are required and the `test` check gates.

**Object-only preflight (`--mode preflight`).** Before any real
publication, GitHub's actual attribution and signing of `GITHUB_TOKEN`
commits are observed with objects nothing references:

- reads the `main` tip, its tree and README, and records the automation
  branch head and the open pull requests;
- creates a tree from `main`'s tree with the unchanged `main` README
  (pinned safe content), which must equal `main`'s tree;
- creates one single-parent commit (parent: the `main` tip) and one
  two-parent commit (parents: that commit, then the `main` tip) with fixed
  messages carrying a `Readme-Health-Preflight` trailer;
- validates each against the same strict expectations as real publication
  — ordered parents, tree, exact message, author and committer
  `github-actions[bot]`, verified signature — and reports which expectation
  failed with fixed codes; no check is relaxed; an invalid single-parent
  commit fails fast, so no two-parent commit is attempted;
- reports, for each commit object GitHub returned (valid or not), its
  validated 40-character lowercase SHA, or null when none was returned, so
  the recorded metadata can be inspected read-only; no recorded name,
  email or message is ever printed;
- re-reads `main`, the branch and the pull requests afterwards and
  requires them unchanged;
- never creates or moves a ref, never opens or edits a pull request, and
  never retries; with `--activation disabled` it writes nothing.

This reuses the accepted transport functions without change. The one
amendment to section 11: `createMergeCommit` is now also called by the
preflight, for an unreferenced object only; it is still never used to move
a ref outside integrate-main maintenance.

**Evidence to collect** (per live step, kept outside the repository): the
dispatch run id and attempt, the trusted execution commit, the evaluated
run id, attempt and source SHA, the aggregate result JSON, the created
branch head and PR number, the commit's GitHub verification state and
reason, the PR's CI run ids and their approval, the required-check state,
and the observed behaviour of the unattributed-changes rule. No token,
log of request bodies or raw evidence archive is kept.

**Stop conditions** (stop, pause, report; never retry or patch):

- the preflight reports anything but `passed`, or any ref or PR changed;
- any result other than the one the runbook step expects, including
  `write-outcome-unknown`, `created-object-unexpected`,
  `post-write-state-mismatch` or `state-changed-before-write`;
- a duplicate commit or a second open refresh PR;
- PR CI that cannot satisfy the strict required `test` check after
  approval, or an unattributed-changes rule that blocks merging;
- any write outside the automation branch and its PR.

**Rollback and pause.**

1. Pause: delete the `README_HEALTH_PUBLISH` variable (or set it to any
   other value). The job's gate then skips it; nothing else is needed.
2. Stronger stop: disable the workflow (`gh workflow disable
readme-health-publish.yml`).
3. Turn the repository setting back off.
4. Leave the automation branch and any refresh PR for the maintainer:
   close the PR if unwanted; branch deletion is a maintainer decision.
   Preflight objects are unreferenced and need no cleanup.
5. Revert the permission and activation change through a reviewed pull
   request if activation is abandoned.

**Tests (synthetic).** Preflight: a passing run creating exactly a tree, a
single-parent and a two-parent commit with no ref or PR write and refs
unchanged; disabled operation; identity, committer and signature
mismatches reported without relaxing a check, failing fast after an
invalid single-parent commit with no further write; a tree
mismatch stopping before any commit; rejected and lost writes never
retried; refs changing mid-run; unreadable state; strict preflight result
parsing and summary. Workflow: workflow-level read-only permissions, the
three job grants, one `--activation enabled` invocation, the unchanged
gate, mode handling and concurrency. Guard tests now allow write grants and
enabled activation only in this job of this workflow and forbid them
everywhere else, along with `workflow_run` publication.

The ordered live procedure is in
[the activation runbook](../readme-health-activation-runbook.md).
Live validation remains **pending**.

**Acceptance (2026-11-29, PR #63).** The maintainer accepted the gated
manual-publication preparation (the `publish` job's `actions: read`,
`contents: write` and `pull-requests: write`, `--activation enabled`
behind the unchanged `main`, `publish: true` and activation-variable gate),
the object-only preflight with fail-fast validation, and the activation
runbook. This is preparation only; C5E-4 is **not complete**. Still
**pending, not approved:** every live validation step of the runbook, the
repository setting "Allow GitHub Actions to create and approve pull
requests", setting the `README_HEALTH_PUBLISH` variable, and automatic
publication. The variable is unset and the setting is off.

> **Live preflight and diagnostics (2026-11-29; diagnostics accepted by the
> maintainer through PR #64 on 2026-11-29).** The first
> enabled preflight (run 46213793701, on `main` at `f82ad8a`, the
> activation variable set for that run only and deleted once the job had
> started) **failed**: the tree was valid, and the single-parent commit was
> invalid with `preflight-message-mismatch` and `preflight-identity-mismatch`
> (signature verified); no two-parent commit was attempted and no ref or
> pull request changed. That result did not say which field differed or
> include the object's SHA. The diagnostic change replaces the identity code
> with `preflight-author-name-mismatch`, `preflight-author-email-mismatch`,
> `preflight-committer-name-mismatch` and
> `preflight-committer-email-mismatch`, classifies a message difference as
> `preflight-message-trailing-newline-mismatch` (only trailing newlines
> differ) or `preflight-message-mismatch` (anything else), and reports the
> created objects' SHAs. Both message kinds still fail; no whitespace is
> trimmed, and no acceptance check of the preflight or of real publication
> is changed. Any change to the expected identity or message is a separate,
> documented decision. The acceptance covers the diagnostics only: live
> validation remains incomplete, the preflight is to be repeated, and no
> change to the expected identity or message contract is approved.

> **Commit-contract amendment (2026-11-29, C5E-4; accepted by the maintainer
> through PR #65 on 2026-11-29).**
> Diagnostic preflight run 46216172504 (on `main` at `ac3be00`) failed with
> `preflight-message-trailing-newline-mismatch`,
> `preflight-committer-name-mismatch` and
> `preflight-committer-email-mismatch`. Read-only inspection of the
> unreferenced single-parent commit
> `8d47da3586f8fa0ca3467259990db8c622c8ad3d` showed: author
> `github-actions[bot]` /
> `41898282+github-actions[bot]@users.noreply.github.com` (as expected);
> committer `GitHub` / `noreply@github.com`; verification `verified: true`,
> reason `valid`; tree equal to `main`'s; parents `[ac3be00…]`; and a
> message equal to the expected one except that the expected single
> trailing LF was not recorded (0 trailing LF recorded, 1 expected).
>
> The maintainer approved this contract for every automation commit:
>
> - author exactly `github-actions[bot]` /
>   `41898282+github-actions[bot]@users.noreply.github.com`;
> - committer exactly `GitHub` / `noreply@github.com`;
> - verification `verified: true` **and** reason `valid` (any other reason,
>   or unverified, is refused);
> - refresh, maintenance-merge and preflight messages are generated
>   **without** a trailing LF and compared exactly with what the API
>   returns; no spaces are trimmed, internal whitespace is not normalized,
>   and arbitrary trailing newlines are not accepted.
>
> It applies to newly created refresh and maintenance commits, to the
> preflight, and to existing automation-branch history and continuity
> (the planner's classification). These remain consistency indicators, not
> proof of exclusive ownership. Trailer and marker formats are unchanged;
> trailer parsing stays line-exact and already ignores a final newline, so
> it accepts history with or without one. Two-parent API commit behaviour
> is **not yet observed live**: the preflight failed fast before creating a
> two-parent commit.
>
> During that run the activation variable was removed late: the job
> started at 02:31:15Z, three seconds after the dispatch, but the operator's
> polling used a mistyped run id, so the variable was deleted only after a
> timeout of about three minutes (about 02:34Z) and then confirmed unset.
> No other publication run occurred in that interval; the workflow's run
> history shows only runs 46213036084, 46213793701 and 46216172504.
>
> The acceptance covers this commit contract only. Live verification of
> two-parent API commits, a passing preflight under the amended contract,
> and every publication validation step of the runbook remain **pending**.

> **Live-validation record (2026-11-29; observations accepted by the
> maintainer through PR #67 on 2026-11-29).** Observed facts,
> each from one controlled run. The activation variable was set only for
> each dispatch, by a script that deletes it when the job starts or after
> 120 seconds and on any error or interruption; each time it was confirmed
> unset afterwards.
>
> - **Preflight under the amended contract — passed.** Run 46224338315 (on
>   `main` at `06df7d0`): outcome `passed`, no reasons, tree and both
>   commits `created-valid`. The single-parent commit
>   `e19dcd8ad49456fe3fe3f9c9d37f5943aa3a34aa` has parents `[06df7d0…]`, and
>   the two-parent commit `f17fa3079544f88d7c3f906e98b0d1a1760758bb` has
>   parents `[e19dcd8…, 06df7d0…]`. Both have `main`'s tree, author
>   `github-actions[bot]`, committer `GitHub <noreply@github.com>`,
>   verification `valid`, and exact messages without a final LF. This is
>   the first live observation of a two-parent API commit; no ref or PR
>   changed.
> - **First publication — published.** For this run only, the maintainer
>   enabled "Allow GitHub Actions to create and approve pull requests"
>   manually (an automated settings change was refused by the operator's
>   permission controls). Run 46227132341 published evidence run
>   46218036022, attempt 1 (source `06df7d0`) with steps `create-branch`,
>   `commit-section` and `open-pr`, and no reconciliation. It created
>   `automation/readme-test-health` at
>   `8f89c5af67aa597a9712b5de36299f9cbf551c22` and PR #66. The commit has
>   the single parent `06df7d0`, the bot author, the GitHub committer,
>   verification `valid` and the exact message, and changes only the marked
>   section of `README.md`. Every byte outside the markers, including the
>   badges, is unchanged. The section's pin and metric digest match the
>   validated evidence, and the PR's base, head and body marker are exact.
> - **Approved PR CI.** PR #66's `pull_request` run 46227154096 waited in
>   `action_required` until the maintainer approved it. Attempt 2 then
>   passed `checks`, both shards and the required `test`, all reported by
>   integration 15368 (GitHub Actions), as the ruleset requires; `health`
>   was skipped.
> - **Merge state.** With the branch up to date and `test` passing, PR #66
>   was `CLEAN` with zero reviews under the current ruleset. In particular,
>   `require_extra_approval_for_unattributed_changes` did not require an
>   extra approval **for PR #66**. This is an observation for that PR, not
>   a guarantee for every future automation PR.
> - **Repeat publication — no writes.** Run 46228996058, for the same
>   evidence, returned `no-op` / `already-published` with no planned or
>   completed steps and no reconciliation. PR #66's head, commit count and
>   body were unchanged, it remained the only refresh PR, and `main` was
>   unchanged.
> - **Afterwards:** the activation variable is unset, and the maintainer
>   restored the PR-creation setting to `false`
>   (`default_workflow_permissions` stayed `read` throughout).
>
> Still **pending** (C5E-4 is not complete): integrate-main maintenance
> after `main` advances, newer evidence updating the existing PR, the
> protected merge and the following no-op, and an explicit paused-gate
> check after publication. Automatic publication remains **unapproved**.
> The acceptance covers the recorded observations only; it does not accept
> those pending checks or approve automatic publication.

> **Live-validation completion record (2026-11-29; closeout accepted by
> the maintainer through PR #68 on 2026-11-29).** Observed facts for the
> checks the previous record left pending, each from one controlled run.
> The activation variable was again set only for each enabled dispatch, by
> the same bounded script, and confirmed unset afterwards; the PR-creation
> setting stayed `false` and `default_workflow_permissions` stayed `read`.
>
> - **Maintenance — merge written, body update stopped.** After PR #67
>   advanced `main` to `eed5080c085e8b62c3e51a6cdcf8753f27eb0e34`, run
>   46230803036 (`mode=integrate-main`) planned `merge-main` and
>   `update-pr-body` and completed only `merge-main`, then stopped with
>   `state-changed-before-write` (no reconciliation). The merge commit
>   `5e02836bd3dc2e04a606a4297a4baa143c2c42f2` has parents
>   `[8f89c5a…, eed5080…]`, the bot author, the GitHub committer,
>   verification `valid` and the exact merge message. Its tree equals
>   `main`'s except for `README.md`, whose bytes outside the markers equal
>   `main`'s and whose section, pin and digest were unchanged. PR #66
>   followed the branch to that head and was no longer behind `main`, but
>   its body marker still named `8f89c5a…`. `main` was unchanged.
> - **Maintenance recovery — body only.** Run 46268707443 (same mode)
>   planned and completed only `update-pr-body` and returned `published`.
>   No commit was created and the branch did not move. The body changed only
>   in the marker's head, which now named `5e02836…`.
> - **Newer evidence — commit written, body update stopped.** Run
>   46268978203 (`mode=publish`, evidence run 46230212359, attempt 1, at
>   `eed5080`) planned `commit-section` and `update-pr-body` and completed
>   only `commit-section`, then stopped with `state-changed-before-write`
>   (no reconciliation). The refresh commit
>   `1b8b2f75ebb494c0f85972aeadaeab4446d07459` has the single parent
>   `5e02836…`, the bot author, the GitHub committer, verification `valid`
>   and the exact message without a final LF. It changes only the marked
>   section of `README.md` (the source commit, run link and completion time),
>   and its trailer pins 46230212359/1 with the unchanged metric digest
>   `sha256:c5bdb556…`. PR #66 remained the only refresh PR; its body
>   marker still named `5e02836…` and the previous source.
> - **Newer-evidence recovery — body only.** Run 46269367539 (same inputs)
>   planned and completed only `update-pr-body` and returned `published`.
>   No commit was created and the branch, commit count and README did not
>   change. The marker now named head `1b8b2f7…` and source
>   46230212359/1 at `eed5080…`, with the unchanged digest.
> - **Approved PR CI.** PR #66's run 46269017172 waited in
>   `action_required` until the maintainer approved it. Attempt 2 passed
>   `checks`, both shards and the required `test` on `1b8b2f7…`, all
>   reported by integration 15368; `health` was skipped. PR #66 was then
>   `CLEAN`, zero commits behind `main`, with no review requests and no
>   unresolved threads.
> - **Protected merge and no-op.** PR #66 was merged normally through
>   protected `main` with `--match-head-commit 1b8b2f7…`, as merge commit
>   `4f9f47aa61fdbd050e2822745862c2d19bc8839a`. Production run
>   46270491744 passed, including `health`. Its automatic dry run
>   46270891425 returned `no-op` / `documentation-only-no-substantive-change`
>   with metrics `same` and no proposed section. The README snapshot stays
>   pinned to run 46230212359, attempt 1, at `eed5080…`; it was not
>   rewritten to the merge commit.
> - **Paused gate.** With the variable unset, run 46272252771
>   (`mode=preflight`, `publish: true`) was skipped: the `publish` job ran
>   zero steps and uploaded no artifact.
>
> **The two partial operations.** In both, the first write succeeded and
> `state-changed-before-write` then stopped the body update before it was
> sent, so nothing was overwritten. The pull request's `updated_at` in each
> case was later than the run's last check, so the observations are
> consistent with GitHub propagating the new branch head to the pull
> request with a delay. If so, the executor's revalidation would have seen
> the PR still at the previous head, treated that as a concurrent change
> and stopped, as designed. The cause was not otherwise confirmed. In each
> case a subsequent controlled run found the marker's head in the validated
> history (continuity) and repaired only the body. This does not mean that
> every commit-plus-body operation will stop.
>
> **Proposed before C5E-5, not implemented or approved:** a bounded,
> read-only poll for the pull request to report the new head before the
> body update, which still fails closed with `state-changed-before-write`
> when the bound expires.
>
> Destructive and human-edit scenarios (human commits, tampered sections,
> forged markers, concurrent pushes, lost responses, section conflicts) were
> **not** exercised live; they remain covered by the synthetic tests only.
>
> **Final state (2026-11-29):** `README_HEALTH_PUBLISH` is unset; settings
> are `read` / `false`; no refresh PR is open; `automation/readme-test-health`
> is preserved at `1b8b2f7…`; the README snapshot on `main` is pinned to run
> 46230212359, attempt 1. Automatic publication remains **unapproved and
> disabled**.
>
> The acceptance records that controlled manual publication and its planned
> live checks are complete. It preserves the partial-run and recovery
> evidence and the limitations above; it does not approve the proposed
> polling change, C5E-5 or automatic publication.

## Consequences

- A README refresh can be proposed without anyone downloading evidence by
  hand, while every change still lands through a reviewed PR on protected
  `main`.
- Only complete, verified evidence is ever proposed; everything else leaves
  the pinned snapshot in place with a recorded reason.
- Documentation-only merges, including the refresh PR's own, do not cause
  new refresh PRs.
- Unknown-impact changes stop automation until a person decides.
- The snapshot wording changes when automation maintains it.

## Alternatives considered

- **Commit directly to `main`.** Rejected: requires bypassing protection.
- **`pull_request_target` or processing artifacts in the source workflow.**
  Rejected: mixes untrusted run output with write permission.
- **Order candidates by run id or creation time.** Rejected: a later run can
  test an older commit.
- **Ignore every documentation-only change unconditionally.** Rejected: it
  would hide a substantive change in a re-run's evidence and the age limit.
- **Compare rendered Markdown.** Rejected: every new run changes the
  commit, run and timestamps, so every docs merge would look substantive
  and the refresh would loop.
- **Widen `zip-entry.ts` to several entries.** Rejected: it would weaken a
  reviewed single-entry contract used by the verdict operator.
- **Personal access token.** Rejected: user-bound, broad, long-lived.

## Related

- [ADR-0009](0009-quality-reporting-dashboard.md) — quality summary
- [ADR-0010](0010-quality-verdict-provenance.md) — verdict provenance
- [ADR-0012](0012-readme-test-automation-health.md) — README snapshot rules
