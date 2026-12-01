# ADR-0014: Local agent orchestrator

- **Status:** proposed. **No phase is implemented.**
  - The maintainer gave the base design decisions on 2026-11-29 (Step 6
    design review, Step 7 brief). They are unmarked below.
  - Design revisions on 2026-11-29 added or tightened the rules marked
    _(revision — proposed)_. Those rules are **not maintainer-approved**;
    they await review together with this record.
  - Questions the revisions could not settle from the repository or the
    installed Claude Code CLI are listed in [Open questions](#14-open-questions)
    with the decision each needs.
  - Each phase in [Rollout](#13-staged-rollout) needs its own maintainer
    approval, and the first live OpenAI call (Phase 2) is approved separately
    from the code that makes it.
- **Date:** 2026-11-29
- **Scope:** A local, operator-run TypeScript command that takes one Markdown
  task note, asks the OpenAI Responses API for a plan and a review, asks
  Claude Code to implement an approved plan in an isolated Git worktree,
  verifies the result independently, and reports status through its own
  `status` command and a per-run summary note (_revision — proposed_).
  Local tooling only: it never runs in CI, and it changes no existing
  workflow, test, branch protection, required check or ADR.
- **Implementation:** none. This change records the design and the narrow
  `CLAUDE.md` exception the design needs. No runtime code, package, test,
  workflow, `.gitignore` entry or editor setting is added.

## Context

The maintainer drives work through Markdown prompt notes kept in a private
Obsidian vault (`07-Claude-Prompts/HumanInLoopDev/`), following the
DISCOVER → TEACH → PROPOSE → APPROVE → IMPLEMENT → VALIDATE → EXPLAIN loop in
`CLAUDE.md`. Each step is copied into a Claude Code session by hand, and the
evidence is gathered by hand. The orchestrator automates the mechanics of
that loop without removing any of its human approval points.

Facts this design relies on, observed on 2026-11-29:

- Node 24 runs `scripts/*.ts` directly under its type-stripping loader, with
  relative `../src/….ts` imports; the `@/` alias resolves only under
  Playwright. Every existing entry script is a thin shell over a pure,
  unit-tested module in `src/` whose side effects are injected.
- `tsconfig.json` includes `**/*.ts`, ESLint is type-aware on every `.ts`
  file, and unit tests are collected from `src/**/*.test.ts`, so new modules
  are typechecked, linted and tested by `npm run verify` and the CI `checks`
  job without any configuration change.
- Node 24 provides `fetch`; no HTTP or model SDK dependency is needed.
- The `origin` remote uses SSH through a host alias in the operator's SSH
  configuration.
- The OpenAI API key exists and is stored in the macOS Keychain.
- npm `11.19.1` is installed with Node `24.22.3`. The repository neither
  tracks nor contains a project `.npmrc`. npm's built-in configuration
  file (`npmrc` in npm's own install directory) is absent. Only presence
  was checked; the operator's user-level npm configuration was not
  inspected.
- macOS provides process groups and sessions. `/usr/bin/sandbox-exec` is
  present, but its manual page marks it **deprecated**. No supported
  per-process filesystem containment has been established for this design.
- Several workstreams may share the main checkout, so the orchestrator must
  never switch branches, stash, reset or clean there.
- Claude Code CLI `2.1.332` is installed. It is authenticated with the
  maintainer's subscription sign-in. Child runs need that session to be
  authenticated; if it lapses, they fail until the maintainer signs in
  again. Its
  `--help` text (read, not exercised) documents:
  - `-p` non-interactive runs with `json` / `stream-json` output,
    `--json-schema`, `--max-budget-usd`, `--session-id`,
    `--no-session-persistence`, `--model`; no turn-limit option is listed;
  - `--permission-mode` choices `acceptEdits`, `auto`, `bypassPermissions`,
    `manual`, `dontAsk`, `plan`; `--tools`, `--allowedTools`,
    `--disallowedTools`, `--disable-slash-commands`;
  - `--settings`, `--setting-sources`, `--mcp-config`, `--strict-mcp-config`;
  - `--debug [filter]` (for example `--debug=hooks,mcp`) and
    `--debug-file <path>`;
  - `--bare`: skips hooks, plugins and `CLAUDE.md` discovery, but
    "OAuth and keychain are never read" — authentication is only
    `ANTHROPIC_API_KEY` or an `apiKeyHelper`;
  - `--safe-mode`: disables `CLAUDE.md`, skills, installed plugins, hooks,
    MCP servers, custom commands and agents; "Auth, model selection,
    built-in tools and plugins, and permissions work normally"; managed
    (policy) settings and managed-plugin hooks still apply;
  - `--restricted`: ignores user, project and local settings files (managed
    settings and `--settings` still apply), removes code-running tools and
    WebFetch unless `--tools` names them, confines file tools to the working
    directories, and refuses `bypassPermissions`.

  None of these behaviours has been exercised; section 7 treats them as
  documented, not verified.

## Decision

### 1. Location and layout

The orchestrator lives in this repository:

- `scripts/orchestrate.ts` — the only entry point, and the only module
  allowed to retrieve the credential (section 5) or read the environment
  variables in section 6. It parses arguments, wires real side effects and
  prints one result.
- `src/orchestrator/` — pure modules with injected side effects and
  co-located `*.test.ts` files: read-only task-note parsing, the
  lifecycle transition table, plan canonicalization and digests, the path
  policy, the credential scanner, the run store, redaction, the child
  environments, the OpenAI client, the Claude runner, the worktree manager,
  the verifier, the budget ledger, the summary renderer and the command
  layer.

Library modules under `src/orchestrator/` never read `process.env` and never
call the Keychain themselves.

Operator configuration (vault root, model names, price table, budget
ceilings, generated-output list) is read from one local configuration file
in the per-user state area, outside the repository and the vault, with
owner-only permissions. It is never read from the environment.

### 2. The task note

The input is one Markdown file with this frontmatter (the existing template)
and the sections Objective, Background, Acceptance criteria, Constraints and
Human decisions.

| Field               | Meaning                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task_id`           | Required; lowercase letters, digits and hyphens. Names the branch and the run directory. Empty is rejected.                                                                                                                                                                                                                                                       |
| `status`            | Set by the human: `draft` or `ready`. The orchestrator reads it and starts a run only from `ready`; it never writes it. The run's lifecycle state (section 3) is kept in the run record and shown by `orchestrate status` (_revision — proposed_).                                                                                                                |
| `repository`        | Must name this repository; anything else is rejected.                                                                                                                                                                                                                                                                                                             |
| `base_branch`       | Resolved as `origin/<base_branch>`; the resolved commit is recorded and used for the whole run.                                                                                                                                                                                                                                                                   |
| `risk`              | `normal` or `high`. With `normal`, the first implementation round starts on plan approval and repair rounds run automatically, up to the limit. With `high`, **every** round, the first implementation round and each repair round, waits in `awaiting_round_approval` for its own human approval; nothing runs automatically (section 3, _revision — proposed_). |
| `allowed_paths`     | Repository-relative path patterns the task may change (section 9). **An empty list means read-only / plan-only**: any change at all is a violation. It never means unrestricted writes.                                                                                                                                                                           |
| `max_repair_rounds` | 0, 1 or 2. The note may lower the limit but never raise it above 2.                                                                                                                                                                                                                                                                                               |

_(Revision — proposed; replaces the original status-mirroring design.)_
In the initial rollout the orchestrator **only reads** the task note; it
never writes to it. A run starts only when the note's `status` is `ready`.
After that, the current run state is kept in the run record and shown by
`orchestrate status`; the note's `status` field is not updated
(section 12). The orchestrator may create one new summary note per run,
limited to the allow-listed fields in section 12 _(revision — proposed;
replaces "sanitized summary")_. It changes no other vault content.

### 3. Lifecycle and plan approval

```
draft ─(human)→ ready → planning → awaiting_plan_approval ─(approve: run id, task path, plan digest match)→ plan_approved
plan_approved ─ risk normal → implementing                    (round 0)
plan_approved ─ risk high → awaiting_round_approval           (round 0)
implementing → verifying → reviewing
reviewing ─ pass → ready_for_review
reviewing ─ changes requested, round < limit, risk normal → repairing → implementing   (round n+1)
reviewing ─ changes requested, round < limit, risk high → awaiting_round_approval      (round n+1)
awaiting_round_approval ─(approve-round: run id, task path, round, round digest match)→ implementing
reviewing ─ changes requested, repair limit reached → paused_for_human
verifying ─ path violation, symlink escape, credential finding or unclear origin → blocked
before any round ─ task input, plan or base changed → approval_invalidated
any state ─ budget insufficient or cost not estimable → paused_for_human
any non-terminal state ─ process died → interrupted ─(resume command)→ last safe state
any state ─(abort command)→ cancelled
```

- **Human approval of the generated plan is required before any
  implementation.** The approved plan is the explicit approval the child
  Claude session is given; nothing beyond it is authorized.
- Round 0 is the first implementation round; rounds 1 and 2 are repair
  rounds. After plan approval, at most **two** repair rounds run, then the
  run pauses for the maintainer. Repair instructions must stay within the
  approved plan and `allowed_paths`; they are not a new plan.
- `ready_for_review` is terminal for the initial phases: the change is left
  **uncommitted** in the worktree for the maintainer to inspect and commit.
- A lock file allows one active run per task. Implementation never resumes
  automatically after an interruption.

**Approval binding** _(revision — proposed)_:

- **Canonical plan.** The plan returned by OpenAI is validated against the
  plan schema and serialized canonically (RFC 8785 JSON Canonicalization:
  sorted keys, no insignificant whitespace, UTF-8). Those exact bytes are
  stored as `plan.canonical.json` in the run directory. `plan_digest` is the
  SHA-256 of that file.
- **Task input digest.** `task_input_digest` is the SHA-256 of a canonical
  JSON object holding every frontmatter field except `status`, and the text
  of every section with line endings normalized to LF.
- **Plan schema v1** _(revision — proposed)_. A plan is a JSON object with
  exactly these keys; unknown or missing keys are rejected at every level.

  | Key                   | Rule                                                                                                 |
  | --------------------- | ---------------------------------------------------------------------------------------------------- |
  | `plan_schema_version` | the number `1`                                                                                       |
  | `summary`             | text, at most 1,000 UTF-16 units                                                                     |
  | `steps`               | 1–20 objects with exactly `title` (text, at most 200) and `detail` (text, at most 4,000); order kept |
  | `intended_paths`      | 0–100 unique literal paths in the section 9 syntax, with no `*`; order kept                          |
  | `behaviour_change`    | boolean; decides whether `npm test` runs (section 11)                                                |
  | `acceptance_checks`   | 0–20 texts, each at most 1,000                                                                       |
  | `open_questions`      | 0–10 texts, each at most 1,000; validated data only, with no approval behaviour yet                  |

  **Prose** (`summary`, step `title` and `detail`, `acceptance_checks`,
  `open_questions`) must contain a non-whitespace character and is neither
  trimmed nor Unicode-normalized. It may contain LF but no other C0
  control, no DEL or C1 control, no lone surrogate, and none of the
  bidirectional controls U+061C, U+200E, U+200F, U+202A–U+202E and
  U+2066–U+2069, because plan text is printed by `show-plan` and given to
  the Claude Code child. **Paths** in `intended_paths` follow the section 9
  syntax instead, whose control-character rule also rejects LF, plus the
  bidirectional and lone-surrogate checks above; the non-whitespace rule
  does not apply, and a valid path's spelling, spaces included, is kept.
  The canonical plan is at most 64 KiB of UTF-8. Array counts and prose
  lengths are checked before contents are read, and a path too long to fit
  64 KiB is rejected before the section 9 checks.

  Validation applies to an already-parsed value: accessor, hidden or
  symbol-keyed properties, extra array properties, holes and non-plain
  objects are rejected without invoking getters, and a deep-frozen copy is
  built from the values read. `plan.canonical.json` is the RFC 8785 bytes
  of that copy, and `plan_digest` is their SHA-256; nothing else (task, run
  or time) is added. Problems carry a fixed code and a location made of
  schema field names and array indices only. Checking `intended_paths`
  against the task's `allowed_paths` and protected paths, and any provider
  JSON Schema, are separate steps.

  **Raw plan JSON** _(revision — proposed)_. Provider text is accepted
  only as strict RFC 8259 JSON with a single top-level value and no
  extensions (no comments, trailing commas, single quotes or non-JSON
  numbers). In every object, member names compared after escape decoding
  must be unique; a repeated name, at any depth, is rejected before
  validation, so no value is collapsed. Text is limited to 256 Ki UTF-16
  units and bytes to 256 KiB, checked before scanning or decoding and
  independent of the 64 KiB canonical limit; bytes must be well-formed
  UTF-8, and a leading byte-order mark is rejected. Container depth,
  counting a root object or array as 1, is at most 8. The parsed value
  goes unchanged to the plan schema v1 validation above, which keeps every
  content rule; the accepted canonical bytes and `plan_digest` are that
  validation's. Parse problems carry a fixed code and, when they have a
  position, a UTF-16 offset into the decoded text; never input text.

  **Plan scope** _(revision — proposed)_. Every `intended_paths` entry must
  be authorized by the task under the section 9 rules: with an empty
  `allowed_paths`, only an empty `intended_paths` is allowed; a protected
  path needs `risk: high` and an `allowed_paths` entry without a wildcard
  that equals it exactly; any other path must match an entry. Two entries
  with the same section 9 case key are a collision. Problems are fixed
  codes at `intended_paths[i]`, in index order. The check is lexical; what
  a failing plan means for approval is decided separately.

- **Approval command** _(revision — proposed)_. Approval binds
  `{run_id, task_path, task_input_digest, plan_digest, base_commit}`, where
  `task_path` is the note's resolved real path recorded when the run was
  created. It is given only with
  `orchestrate approve --task <note> --run-id <run_id> --plan-digest <64 hex>`;
  every argument is required. The command refuses, and records nothing,
  unless **all** of these hold:
  - `--run-id` names an existing run, and that run has **exactly one**
    pending approval, the plan approval (`awaiting_plan_approval`);
  - no other run of the same `task_id` is pending any approval;
  - `--task`, resolved as in section 12, equals the run's recorded
    `task_path`, and the note's `task_id` equals the run's;
  - the full 64-hex `--plan-digest` equals the recorded `plan_digest`, and
    the plan file still hashes to it;
  - the task input digest recomputed from the note equals the recorded one.

  A missing argument, an unknown run, a run with no pending or more than one
  pending approval, a stale run (any of these checks failing) or more than
  one pending run for the task is a refusal with a fixed reason code.

  On success it appends an `approved` event carrying all five values, and
  the run's state becomes `plan_approved` in the run record. _(Revision —
  proposed.)_ The note's `status` is not changed (section 12). Editing the
  note's `status` by hand is never an approval and never changes the run's
  state.

- **How the human verifies what they approve.**
  `orchestrate show-plan --run-id <run_id>` prints the plan in readable form with its digest,
  computed afresh from `plan.canonical.json`. The summary note shows the
  run id and digest but not the plan text (section 12). The operator can
  check independently with `shasum -a 256 plan.canonical.json`.
- **High-risk round gate** _(revision — proposed)_. For a `risk: high`
  task, **every** round stops in `awaiting_round_approval` before the child
  starts: round 0 (first implementation) and each repair round.
  - The exact instructions the child will receive for that round (the
    approved plan for round 0, the repair instructions for later rounds) are
    canonicalized and stored as `round-<n>.canonical.json`. `round_digest`
    is the SHA-256 of that file.
  - The worktree state at that moment is recorded with `changes_digest`, the
    SHA-256 of the canonical inventory (section 9) plus the diff bytes. For
    round 0 this is the baseline.
  - `orchestrate approve-round --task <note> --run-id <run_id> --round <n> --round-digest <64 hex>`
    approves exactly that round. It applies the same run, task-path and
    staleness checks as `approve`. It also requires `<n>` to be the run's
    single pending round, and `--round-digest` to match. It recomputes
    `changes_digest`, the task input digest and the plan digest, and refuses
    if any differs.
  - `orchestrate show-round --run-id <run_id> --round <n>` prints the
    instructions and digests for review.
  - A high-risk round never starts automatically, and an approval covers one
    round only. For `risk: normal` tasks, round 0 starts on plan approval
    and repair rounds start automatically, up to the limit.
- **Invalidation.** Before every round starts, the orchestrator recomputes
  the task input and plan digests and compares them, and the base commit,
  with the approval event. Any mismatch
  moves the run to `approval_invalidated`; a new plan and a new approval are
  required. Approval never carries over to another run.
- **Lifecycle and approval decisions** _(revision — proposed)_.
  - The transition table above is a pure function of the run's state,
    round, risk and repair limit. A `risk: high` run reaches `implementing`
    only through an event naming the exact pending round; a wrong round,
    or an approval replayed after its round started, is refused. A
    `risk: normal` run never enters `awaiting_round_approval`. A
    transition not in the table is refused with a fixed code and changes
    nothing. `interrupted` accepts only `abort`; resume and recovery from
    `paused_for_human` are not yet defined.
  - Run ids have the form `YYYYMMDDTHHMMSSZ-` followed by eight lowercase
    hex digits. Digests are exactly 64 lowercase hex digits, and a prefix
    never matches. The base commit is 40 lowercase hex digits.
  - `approve` checks all three arguments before any lookup, then refuses
    with the first applicable code, in this order: `missing_argument`,
    `malformed_task_path`, `malformed_run_id`, `malformed_plan_digest`,
    `unknown_run`, `invalid_evidence`, `run_record_mismatch`,
    `no_pending_approval`, `multiple_pending_approvals`,
    `pending_approval_is_round`, `other_run_pending`, `task_path_mismatch`,
    `task_id_mismatch`, `plan_digest_mismatch`, `plan_file_changed`,
    `task_input_stale`. A malformed recorded or observed value fails
    closed as `invalid_evidence`. The resolved task path is compared as an
    exact string. Refusals carry no input text.
  - Before each round, the run needs a binding for the same run; a missing
    binding, or one for another run, is `approval_not_established`. The
    resolved task path, the recomputed task input and plan digests, and
    the base commit are compared with the binding, and every difference is
    reported as `approval_invalidated`, in the order `task_path`,
    `task_input`, `plan`, `base_commit`. The base commit is pinned when the
    run is created; worktree checks will verify that the worktree was
    created from it. A moved remote branch tip does not invalidate an
    approval.
- **Event log** _(revision — proposed)_. Every transition is appended to
  `events.jsonl` and fsynced before `state.json` is written. Each event
  carries a sequence number starting at 0, the SHA-256 of the previous
  event's bytes (`prev_hash`; a fixed zero value for event 0), and its own
  payload. After each append, `state.json` records the **anchor**: the
  last event's sequence number and SHA-256. `state.json` is written to a
  temporary file, fsynced and renamed.
  - **What the chain alone detects:** a changed, removed, reordered or
    inserted event anywhere **before** the last event, because the next
    event's `prev_hash` no longer matches; a sequence gap; and a partial or
    malformed trailing line (a torn write).
  - **What the chain alone cannot detect:** removal of one or more
    complete events from the end. What remains is a valid prefix. Nor can
    it detect a change to the last event, which no later event references.
  - **What the anchor adds:** a log whose last sequence number or hash
    differs from the anchor in `state.json` is detected. That covers a
    missing final event, a changed final event and an extra event.
  - **What the design cannot detect:** a consistent rewrite of both files,
    for example truncating the log and rewriting `state.json` to the
    matching anchor, or replacing the whole run directory. Any process
    running as the operator can do this, including the Claude Code child
    while containment is not established (open question 11). The log is
    tamper-evident against accidental truncation, torn writes and partial
    edits; it is not tamper-proof against the operator's own processes.
  - **Fail-closed resume.** `resume`, and every command that acts on a
    run (including `approve` and `approve-round`), first verifies the whole
    chain and compares its end with the anchor. It refuses to continue, and
    treats the run as `blocked` with reason `run_record_inconsistent`,
    when any of the following holds. Nothing is appended to an
    inconsistent log; `status` reports the reason instead of a state.
    - the chain fails verification at any point;
    - the log's end and the anchor disagree in either direction. This
      includes a crash between the event append and the `state.json`
      write: that case is not repaired automatically;
    - `state.json` is missing, unreadable or malformed;
    - the state does not follow from the last event by the lifecycle
      table (section 3).

    It also refuses, with reason `approval_not_established`, to start or
    continue any round unless a verified `approved` event (and, for a
    high-risk round, a verified `round_approved` event for that round) is
    present in the chain, and its digests still match the recomputed
    values. A refused run is never repaired in place: the human starts a
    new run, which needs a new plan and a new approval.

- **Run record format** _(revision — proposed)_.
  - `events.jsonl` holds one event per line: the RFC 8785 canonical JSON
    of `{at, event_schema_version: 1, payload, prev_hash, seq, type}`,
    ending in LF, in strict UTF-8 with no byte-order mark, CR or blank
    line. An event's hash is the SHA-256 of its canonical bytes without
    the LF; event 0's `prev_hash` is 64 zeros. `state.json` is exactly the
    canonical bytes, with no trailing LF, of an object with `anchor`
    (`hash`, `seq`), `position` (`max_repair_rounds`, `risk`, `round`,
    `state`), `run_id` and `state_schema_version: 1`.
  - Event 0 is `run_created`, carrying the run id, task id, task path,
    task input digest, pinned base commit, risk and repair limit.
    `plan_ready` carries the plan digest, and `plan_approved` the five
    binding values, which must equal the genesis values and that plan
    digest. The other events are the lifecycle events with their own
    fields; any other type is rejected. `at` is an audit timestamp only:
    its form is checked, but it never decides anything.
  - Limits: 16 KiB per event line without its LF, 4,096 events, 64 MiB of
    log including LFs, and 4 KiB of state, checked before parsing and
    before any append.
  - Verification takes the run id the caller expects. It checks the
    framing and canonical form, the sequence and previous hashes, the
    genesis and both run ids, a full replay of the lifecycle table, the
    approval binding, the anchor and the replayed position. A failure is
    `run_record_inconsistent` with one fixed reason, and no partial
    record is returned. The encoder applies the same rules to every event
    it writes, and refuses `plan_ready` without a full digest and
    `plan_approved` without a full binding.
  - A replayed `round_approved` event checks only the round number and
    its order. It is not authority to start a high-risk round until the
    round digest and inventory binding exist.
  - These checks detect accidental damage. They cannot detect a
    consistent rewrite of both files by a process running as the operator
    (see **Event log** above).

- **Run store** _(revision — proposed)_.
  - Below a root chosen by the caller (the production location is still
    open question 13), each run lives in `runs/<task_id>/<run_id>/`, with
    `events.jsonl` and `state.json`. Ids are checked before any file is
    touched. The root and every directory below it must be real
    directories owned by the operator with no group or other permission
    bits. Files must be regular, owner-only and single-link, and are
    never opened through a symlink. New directories are created `0700`
    and new files `0600`, exactly, whatever the umask. Reads are bounded
    by the run record limits, and the record is verified against the
    expected run id and the requested task id.
  - A per-task lock file, created exclusively and held for one command,
    is required to create a run, to append, and for any read that a
    decision depends on. The lock file's descriptor stays open for the
    life of the lock, so its inode cannot be freed and reused: a file put
    in its place always has a different identity, and a removed original
    shows no links. At acquisition, before every use, again after a
    decision read and before the first append write, and before release
    (after rechecking the store root), both the open descriptor and the
    path must show the issued identity, a regular file, one link and
    owner-only permissions. Any mismatch ends the lock for good and closes
    the descriptor, and the file found is left in place; only the
    matching file is removed. The descriptor is closed exactly once: on a
    failed acquisition, on detected loss, or after a completed release. A
    refused release keeps the lock, so it can be retried. A lock left
    behind by a crash is not recovered automatically. A separate
    diagnostic read for status works without the lock and may see a write
    in progress.
  - A new run is created from one snapshot of the supplied values, so the
    task check, the directory and the recorded genesis always agree.
    Lock and path checks still use paths, so they assume no other process
    replaces a directory on the path between a check and its use, and a
    process running as the operator could move the lock file away and
    back between two checks.
  - A run is created with an exclusive directory, so an existing run is
    never overwritten. An append first re-reads and verifies the record,
    then checks that the opened log is the same file at the verified
    size. The log line is written in full and fsynced; the new state is
    written to `state.json.tmp`, fsynced and renamed into place, and the
    directory is fsynced. Every new directory entry is followed by an
    fsync of its parent. After a failed write, only a fresh verified read
    tells the old record, the new record or an inconsistent one apart.
    Torn lines, anchors behind the log and stale temporary files are left
    as they are, never repaired.
  - **Plan publication** _(clarification — proposed, 2026-11-30)_. Only
    the store's plan publication records `plan_ready`; a generic append
    refuses it and writes nothing. Under the lock, and only while a fresh
    verified read still has the caller's anchor, the store validates the
    plan with plan schema v1, keeps one private copy of its canonical
    bytes (at most 64 KiB) and takes `plan_digest` from that copy. A first
    publication needs `planning`. `plan.canonical.json` is created
    exclusively, `0600`, in the verified run directory and read back; an
    explicit retry may reuse an identical safe file while the run is still
    in `planning`. The verified file and its directory are fsynced before
    the event is appended with the ordinary log and state write, after the
    lock and the original anchor are rechecked. A conflicting, incomplete
    or unsafe file is refused and kept. A request for an already recorded
    plan verifies the file and appends nothing; a recorded plan whose file
    no longer matches is `run_record_inconsistent` (`plan_file_changed`).
    After a failure, one fresh locked read classifies the outcome: the
    original anchor with no file, with an identical unrecorded file, or
    with another file; an inconsistent record; the expected next anchor
    with a verified file (recorded, final sync unconfirmed); any other
    anchor (moved); or, if the lock is lost while classifying, unknown.
    Nothing is retried or repaired automatically.
  - **Offline approval store root** _(clarification — proposed,
    2026-11-30)_. `orchestrate approve` uses the directory that holds the
    operator configuration file (the per-user state area below `HOME`) as
    the run-store root; the store adds `runs/`. The command adds no
    configuration key, flag or environment variable for it. It opens only
    an existing root that passes the store's checks (a real directory,
    owned by the operator, no group or other bits) and creates nothing
    before the lock. It refuses when the resolved root equals, contains or
    lies inside the resolved vault root, or the resolved root of the
    repository it runs from; that repository root is derived from the
    entry point's own location, not from the working directory. This
    selects the offline approval store location only. Worktree placement,
    other worktrees of the repository and the `node_modules` ancestor check
    stay open (open question 13).
  - **Offline inspection** _(clarification — proposed, 2026-11-30)_.
    `orchestrate status --run-id <run_id>`,
    `orchestrate status --task <note>` and
    `orchestrate show-plan --run-id <run_id>` use the same
    configuration, store root and overlap checks as `approve`, take no
    lock and write nothing. Arguments are checked before any file access.
    A run id is located by one listing of `runs/`, bounded like a task
    enumeration (at most 64 entries), and one check per task for that run
    directory; an unexpected or unsafe entry, a second match or a listing
    that changes is refused. `status --task` reads the note as `validate`
    does and enumerates that task's runs within the same entry and read
    bounds as `approve`; an over-bound, unsafe, inconsistent or changing
    snapshot is refused whole, with no partial rows. `status` prints fixed
    lifecycle fields and validated identifiers only. `show-plan` requires
    a recorded plan digest; it prints the plan only after the plan file's
    exact bytes hash to that digest, are the canonical bytes of a valid
    plan, and a second verified read shows the same anchor. Refusals print
    no plan content. Each result is a diagnostic snapshot, not decision
    evidence: a change observed during it is refused, not retried, and a
    change made and undone between two observations, a consistent rewrite
    of both record files, or a change after it returns is not seen. A
    global run index and cross-task listings are deferred.
  - These rules assume a local APFS volume on macOS, atomic same-directory
    rename and the documented open flags. Tests show the order of the
    operations; durability across power loss is not demonstrated. The
    lock only coordinates orchestrator commands: a process running as the
    operator can remove it.

### 4. Worktrees and Git

- Every coding task runs in its own worktree, outside the main checkout,
  created from the recorded `origin/<base_branch>` commit on a branch named
  `feat/orch-<task_id>`. Nothing is ever done on `main`.
- The orchestrator runs only a plain `git fetch` for the base branch,
  `git worktree add`, and read-only Git commands.
- _(revision — proposed)_ **What these two commands change.** All worktrees
  share one repository database, so these commands write to shared
  repository metadata:
  - `git fetch` adds objects and updates the remote-tracking ref for the
    base branch and `FETCH_HEAD`. These are visible to every session using
    the repository.
  - `git worktree add` creates the task branch ref and the worktree's
    administrative entry.

  Neither command may alter the shared checkout's working tree, index or
  `HEAD`. The fetch is plain, with no `--prune`, so it deletes no
  remote-tracking ref.

- The orchestrator never switches branches, stashes, resets, cleans,
  commits, pushes, merges, force-pushes or deletes branches in the initial
  phases, in the shared checkout or anywhere else. It never touches the
  shared checkout's files.
- _(revision — proposed)_ The worktree contains **no symlink** that
  resolves outside it. The earlier idea of linking `node_modules` to the
  main checkout is dropped, with no exception.
  - Dependencies are provisioned inside the worktree before the child first
    runs, by a method still to be decided (open question 8).
  - The pre-run baseline (section 9) then records every symlink in the
    worktree, tracked or created by provisioning. The base commit currently
    tracks none.
  - If any of those symlinks resolves outside the worktree, the run is
    `blocked` before the child starts.
- A worktree is kept after failure for inspection; removing it is an
  explicit command.

### 5. Credential boundary

- The OpenAI key is retrieved only by `scripts/orchestrate.ts`, from the
  macOS Keychain item with service name
  `openai-api-playwright-qe-orchestrator` and account name `OPENAI_API_KEY`,
  using `/usr/bin/security` by absolute path, with the value returned on a
  standard-output pipe.
- The key value never appears in source, in a command line, in an
  environment variable (its own process or any child), in a prompt, a log,
  an artifact, the vault or the repository. It is held in memory and passed
  only to the OpenAI client.
- It is never accepted as an argument or from a file. Errors are fixed codes
  that never include the value.
- The `CLAUDE.md` exception is limited to this one entry point, this one
  Keychain item and the variables in section 6.

### 6. Child-process environments _(revision — proposed)_

This replaces the earlier open point about `PATH` and `HOME`.

**Variables the entry point may read.** Exactly these four, and only for the
stated purpose:

| Variable | Purpose                                                                                                                                                                                                                               |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOME`   | Locate the per-user state and configuration area; passed on so Git finds the SSH and Git configuration and Claude Code finds its configuration and sign-in. **Never passed to npm** _(revision — proposed)_.                          |
| `PATH`   | Read once at start-up, only to resolve `git`, `node`, `npm` and `claude` and check them against the approved tool paths. **Never passed to any child**; each child gets a constructed `PATH` instead (below) _(revision — proposed)_. |
| `TMPDIR` | Per-user temporary directory for npm and Claude Code.                                                                                                                                                                                 |
| `USER`   | Passed to Claude Code only, in case its sign-in lookup needs it (open question 2).                                                                                                                                                    |

No other variable is read. The caller's environment is not forwarded
wholesale. Each child environment is built from scratch and contains only
two things:

- the variables listed for that child below, with the values read at
  start-up;
- the fixed constants (not reads) shown for it.

A child never receives a variable that is not in its own row; for example,
`USER` goes to the Claude Code child only.

| Child                                                     | Receives                                                                                                                                 |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `/usr/bin/security`                                       | `HOME` only.                                                                                                                             |
| `git` (fetch, worktree, read-only commands)               | `HOME`; constructed `PATH` for `git`; constants `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`.                                                     |
| `npm` (dependency provisioning and verification commands) | `TMPDIR`; constructed `PATH` for npm; the per-run npm constants below; constant `LC_ALL=C`. **No operator `HOME` and no caller `PATH`.** |
| `claude`                                                  | `HOME`, `TMPDIR`, `USER`; constructed `PATH` for `claude`; constant `LC_ALL=C`.                                                          |

**Constructed `PATH`** _(revision — proposed)_. The caller's `PATH` is
never passed on verbatim, to any child or to anything a child runs.

- **Approved tool paths** _(revision — proposed)_. The operator records,
  in the orchestrator's per-user configuration outside the repository and
  the vault, one entry per required tool (`git`, `node`, `npm`,
  `claude`):
  - the absolute path, stored with every symlink already resolved;
  - the file's SHA-256 at the time of approval.

  No machine-specific path is written into a tracked file. Changing a tool,
  including upgrading it, needs a new approval.

- **Tool validation** _(revision — proposed)_. The orchestrator validates
  every approved path at start-up and again immediately before each child
  that uses the tool is started. It checks, using `lstat` and never
  following a symlink:
  1. **Path form.** The path is absolute and contains no `.` or `..`
     component.
  2. **Directory chain.** Every directory from `/` down to the tool's
     parent directory is examined in turn. Each one must:
     - be a real directory, not a symlink;
     - be owned by `root` or by the operator;
     - not be group-writable or world-writable;
     - carry no access-control entry that allows any other user or group
       to write, append, add files or delete there.
  3. **The file itself.** It must be a regular file, not a symlink,
     executable, owned by `root` or by the operator, not group- or
     world-writable, and carry no access-control entry granting write to
     anyone else.
  4. **Location.** It lies outside the repository, every worktree, the run
     directory and the vault.
  5. **Identity.** Its device, inode, size, modification time and change
     time equal the values recorded at start-up. At start-up, its SHA-256
     must equal the approved value.
  6. **Lookup.** At start-up only, the tool name is looked up in the
     caller's `PATH`, every symlink is resolved, and the result must equal
     the approved path. After this check, the caller's `PATH` is not used
     again.

  Any failure, and any check that cannot be completed (for example an
  unreadable directory or a failed hash), blocks the run with
  `tool_path_not_approved`. The reason records which check failed and
  for which tool name; it records no path contents. There is no warning
  mode and no override flag. The per-run tool directories hold symlinks
  only to paths that passed.

- **What tool validation protects against, and what it does not**
  _(revision — proposed)_. The checks address these threats:
  - a tool found first on the caller's `PATH` that is not the approved one
    (shadowing, a changed shell setup, a stale per-shell directory);
  - a tool or any parent directory that **another** user, or a group, can
    modify;
  - a symlink anywhere in the chain that could redirect the tool after
    approval;
  - a tool replaced or rewritten between approval and start-up, or between
    two children of one run, by any process that finishes before the next
    check.

  They do **not** protect a tool from a process running as the operator.
  The orchestrator, the Claude Code child, the commands Claude Code runs,
  and the npm scripts, which run child-written code, all run as the same
  macOS user. That user may write to every operator-owned file and
  directory, and the checks above accept operator ownership. A Node, npm
  or Claude Code installation under the operator's home passes every check
  and remains writable by the child. The identity check can detect a
  change that is complete before the next check. It cannot detect a change
  made during a child's run, before that child's own tools have been used,
  or a change to files the tool loads but the check does not cover. For
  example, npm's library files, which the approved npm entry file loads,
  are not hashed.

  _(Revision — proposed.)_ Two separate problems remain, and neither is
  solved here:
  - **Tool integrity** (open question 15): whether a same-user process can
    change an approved tool or any file it loads, such as npm's library
    files or Claude Code's installed package. Tools owned by `root` can
    address this only if the **whole installation** a tool loads from, and
    every directory above it, is owned by `root` and not writable by the
    operator. Checking the entry file alone is not enough.
  - **Containment** (open question 11): whether Claude Code, the commands
    it runs and the npm scripts running child-written code can write
    anywhere outside the worktree. `root`-owned tools do **not** close
    this. With them, the child can still write to every other
    operator-owned file. Only OS-level isolation addresses it.

  Neither has runtime evidence yet. Phase 3 stays blocked until each one
  is chosen and verified on its own (open questions 11 and 15). Tool
  validation is a fail-closed check against misconfiguration, shadowing
  and other users. It is not a tamper-proof boundary against the
  operator's own processes.

- **Per-run tool directory.** For each child kind the orchestrator creates
  a directory inside the run directory (mode `0700`) holding only
  symlinks, named after the tool, to approved paths:
  - `<run>/bin/npm/`: `node` and `npm`;
  - `<run>/bin/git/`: `git`;
  - `<run>/bin/claude/`: `claude` and `git`.

  No other program from the tool's own installation directory is linked.
  For example, the Node installation directory also holds globally
  installed commands (`npx`, `corepack`, a global `claude`). The
  orchestrator puts none of them, and not that directory, on `PATH`
  _(revision — proposed)_. That does not make them unreachable: a child
  or a script can still run any executable it can name by absolute path,
  and any executable in `/usr/bin` or `/bin`. The constructed `PATH`
  limits what is found by name; it is not an execution boundary.

- **Claude Code launcher and Node** _(revision — proposed)_. A read-only
  inspection of the installed Claude Code `2.1.332` shows:
  - the package's `bin` entry names a native executable, not a script;
  - the command on the caller's `PATH` is a symlink to that file;
  - the file is a Mach-O executable, with no `#!` line.

  The launcher therefore does not need `node` on `PATH` to start, and
  `<run>/bin/claude/` holds no `node`. _(Revision — proposed.)_ Whether
  Claude Code needs `node` while it runs cannot be settled without running
  it. The Phase 3a probe (criterion 8, and open question 14) covers only
  the installed version `2.1.332` and the operations the probe exercises.
  It records two observations separately:
  - whether those operations completed with the constructed `PATH`;
  - whether a marker executable named `node` ran in an instrumented run.

  An absent marker shows only that the marker did not run in that run. It
  does not show that Claude Code never searched for `node`, nor anything
  about other operations or other versions. A different version, or a
  task using operations the probe did not exercise, needs the probe
  repeated.

  If the probe shows Claude Code needs `node`, the narrowest remedy is one
  more symlink named `node` in `<run>/bin/claude/`, pointing at the
  approved `node` path. The orchestrator would still add no other
  directory to `PATH`; in particular, not the Node installation directory
  with its global commands. That remedy is a further revision needing its
  own review; it is not adopted here.

- **Constructed `PATH` values**, in this order:

  | Child               | `PATH`                            |
  | ------------------- | --------------------------------- |
  | `npm`               | `<run>/bin/npm:/usr/bin:/bin`     |
  | `git`               | `<run>/bin/git:/usr/bin:/bin`     |
  | `claude`            | `<run>/bin/claude:/usr/bin:/bin`  |
  | `/usr/bin/security` | none; it is run by absolute path. |

  `/usr/bin` and `/bin` are the macOS system directories, owned by `root`
  and on the read-only system volume. They supply the tools the children
  and scripts need: `/bin/sh` (npm runs every script through `/bin/sh`),
  `/usr/bin/env` (the `#!/usr/bin/env node` line of npm and of the
  `tsc`, `eslint` and `prettier` entry files, which then finds `node`
  in the per-run directory), `rm` and `mkdir`, and `ssh` for `git fetch`.
  `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/sbin`, `/sbin` and every
  user directory are excluded.

- **npm's own additions.** For each script, npm puts these in front of the
  constructed `PATH` (see "Environment of npm-launched scripts" below):
  1. `<worktree>/node_modules/.bin`, holding the installed dependencies'
     commands. It is inside the worktree, so a child change there is a
     child change under section 9 like any other;
  2. `node_modules/.bin` in every ancestor directory of the worktree. npm
     adds these entries whether or not they exist; the ancestor check
     below blocks the run if any of them exists;
  3. npm's bundled `node-gyp-bin` directory, inside the approved npm
     installation.
- **Nested `npm run`.** The `verify` script runs `npm run …` again. That
  `npm` is found in `<run>/bin/npm`, the same approved binary. The nested
  npm puts the same three additions in front again, so the effective
  `PATH` is the additions, then the outer additions, then the constructed
  `PATH`. The orchestrator adds no further directory, and the nested npm
  adds only these three _(revision — proposed)_.
- **Still to be shown** (open question 14). That npm `11.19.1` runs
  correctly when started through a symlink in the per-run directory, that
  `/usr/bin/git` works with this `PATH`, and that Claude Code `2.1.332`
  completes the probed operations with its constructed `PATH`, all come
  from reading the tools, not from observation. The npm part is to be
  shown by the Phase 1 fixture test; the `git` part in Phase 3b; the
  Claude part by the Phase 3a probe, which uses this `PATH`. None has
  been run. _(Clarification — proposed, 2026-12-01.)_ The npm part has
  since been shown on macOS with npm `11.19.1` and Node `v24.22.3`: the
  fixture test runs npm through `<run>/bin/npm/npm` and records the outer
  and nested script `PATH` values exactly (section 13). Linux is not yet
  observed. If any of them fails, the affected phase stays blocked, and
  the remedy is a revised list of trusted directories. The caller's full
  `PATH` is never the fallback.

**npm configuration isolation** _(revision — proposed)_. npm reads
configuration from several layers:

- its built-in file;
- a global file;
- a user file (by default `~/.npmrc`);
- a project file (`.npmrc` in the package root);
- `npm_config_*` / `NPM_CONFIG_*` environment variables;
- command-line flags.

A user or project file can hold registry credentials, so every layer is
fixed by the orchestrator. The same isolated environment is used for
dependency provisioning and for every verification command.

- **Per-run npm home.** Before the first npm child, the orchestrator creates
  `npm/` inside the run directory (mode `0700`) with:
  - an empty `home/`;
  - empty `userconfig` and `globalconfig` files (mode `0600`);
  - an empty `cache/`.

  The npm child's `HOME` is set to that `home/` directory. It is a path the
  orchestrator created, not the value it read. The operator's `HOME` value
  therefore never reaches npm, and npm's default `~/.npmrc` resolves inside
  the empty per-run home. _(Clarification — revision — proposed.)_ Other
  values can still contain directory names under the operator's home, for
  example `PATH` entries and npm's own install paths when Node is installed
  there. Those are paths, not credentials, and npm reads no configuration
  from them.

- **Fixed constants**, never inherited:
  - `HOME=<run>/npm/home`;
  - `npm_config_userconfig=<run>/npm/userconfig`;
  - `npm_config_globalconfig=<run>/npm/globalconfig`;
  - `npm_config_cache=<run>/npm/cache`;
  - `npm_config_registry=https://registry.npmjs.org/`;
  - `npm_config_update_notifier=false`;
  - `npm_config_fund=false`;
  - `npm_config_audit=false`.

  No other `npm_config_*` or `NPM_CONFIG_*` variable exists in the child
  environment, because nothing is forwarded (above).

- **Built-in configuration.** It cannot be redirected. Before every npm
  child, the orchestrator checks only whether npm's built-in `npmrc` file
  exists, using `lstat`. If it exists, the run is `blocked` with reason
  `npm_builtin_config_present`. The file is never opened.
- **Project configuration.** Before provisioning and before every
  verification command, the orchestrator checks only whether `.npmrc`
  exists at the worktree root (`lstat`, never following a symlink). If it
  exists, the run is `blocked` with reason `project_npmrc_present`. The file
  is never opened, parsed, hashed into a log, copied or printed, so any
  credential it holds is not handled at all. `.npmrc` is also a protected
  path (section 9), so a child that creates one is blocked by the path
  policy as well. The base commit currently contains none.
- **Claude Code does not run npm** _(revision — proposed)_. Claude Code's
  own child processes would inherit the operator's `HOME` (section 7) and
  therefore the user npm configuration. So `npm run verify` is removed from
  the Claude Code allow list: only the orchestrator runs npm, always in the
  isolated environment.
- **Boundary not yet verified.** That these settings make npm `11.19.1` read
  no operator configuration comes from npm's documented configuration
  order, not from observation (open question 12). Phase 3b's provisioning
  and verification cannot run until that is checked. The check reads only
  the names of npm's configuration files, never their values.
- **Browsers.** With an isolated `HOME`, `npm test` would not find the
  Playwright browsers installed under the operator's home. Until open
  question 10 is decided, `npm test` is not run by the orchestrator.
  `npm run verify` needs no browsers.

**Environment of npm-launched scripts** _(clarification — revision —
proposed)_. The npm row in the table above is the environment
`scripts/orchestrate.ts` passes **directly** to the `npm` process. It is
**not** the environment of the scripts npm then runs. For
`npm run verify`, npm runs the `verify` script through a shell, and that
script runs further `npm run` commands (`typecheck`, `lint`,
`format:check`, `test:unit`), whose scripts run `tsc`, `eslint`,
`prettier` and `node --test`. npm builds each script's environment itself
and adds variables to it. The description below comes from the npm
documentation on scripts and config, and from the source of the npm
`11.19.1` install (`@npmcli/config` `10.12.0`, `lib/set-envs.js`;
`@npmcli/run-script` `10.0.4`, `lib/make-spawn-args.js`,
`lib/set-path.js`, `lib/package-envs.js`). It is not yet confirmed by
observation; the Phase 1 fixture test below does that. A different npm
version needs the review repeated. _(Clarification — proposed,
2026-12-01.)_ The fixture test has since observed the outer and nested
script environments on macOS with npm `11.19.1` and Node `v24.22.3`. It
found the names below plus those added in parts 2 and 4, each recorded
with its source and, where it depends on the platform, its platform.
Linux is not yet observed: the same test must pass in the CI `checks`
job's unit tests on Ubuntu before the Linux names are fixed.

A script's environment has four parts _(clarification — proposed,
2026-12-01; previously three)_.

1. **Inherited from the controlled npm environment.** npm copies its own
   process environment into every script. That environment is exactly the
   npm row above: the constructed `PATH`, `TMPDIR`, `LC_ALL=C`,
   `HOME=<run>/npm/home` and
   the per-run `npm_config_*` constants. Nothing from the operator's
   environment is present to copy. npm also sets `HOME` again from its own
   resolved home, which is the same per-run path.
2. **Created by npm** for scripts:
   - lifecycle values: `npm_lifecycle_event` (the script name),
     `npm_lifecycle_script` (the script's command text from
     `package.json`) and `npm_command`;
   - package metadata: `npm_package_json` (path of `package.json`), and
     `npm_package_name`, `npm_package_version`, `npm_package_engines_*`,
     `npm_package_config_*` and `npm_package_bin_*` built from those
     `package.json` fields;
   - npm's own paths: `npm_execpath`, `npm_node_execpath`, `NODE`,
     `npm_config_node_gyp`, `npm_config_global_prefix`,
     `npm_config_local_prefix`, `npm_config_npm_version` and `INIT_CWD`
     (the directory npm started in, the worktree);
   - `COLOR`, set to `0` or `1`;
   - an `npm_config_*` variable for each exportable setting whose
     effective value differs from npm's default, or that npm resets to the
     default. npm never exports a key beginning with `_`, `@` or `/`, so an
     `_authToken` or `//host/:_authToken` entry would not become a
     variable. Other values from a configuration file would, for example a
     proxy URL holding a password. That is why every configuration file
     must be empty or absent (above).
   - `EDITOR`, always _(clarification — proposed, 2026-12-01; previously
     "only when configured")_: npm exports its `editor` setting even when
     no layer sets it, so its default is present (`vi` when `EDITOR` and
     `VISUAL` are unset, as here). `NODE_OPTIONS` appears only when the
     `node-options` setting is configured, and it is not, because every
     configuration layer is fixed.
   - _(Clarification — proposed, 2026-12-01.)_ `npm_config_*` values for
     five settings npm re-exports although no layer sets them, observed
     with npm `11.19.1`: `npm_config_allow_scripts` and
     `npm_config_noproxy` (empty), `npm_config_init_module`
     (`<run>/npm/home/.npm-init.js`, in the per-run home),
     `npm_config_prefix` (npm's own install prefix) and
     `npm_config_user_agent` (npm and Node versions, platform and
     architecture). None comes from a configuration file.
3. **`PATH` rewritten by npm.** npm puts in front of the constructed
   `PATH` (above):
   - `node_modules/.bin` in the worktree;
   - `node_modules/.bin` in **every ancestor directory** of the worktree,
     up to the file-system root;
   - npm's bundled `node-gyp-bin` directory.
4. **Added by the script shell and the platform** _(clarification —
   proposed, 2026-12-01)_. These names come from neither npm nor the
   orchestrator, so each is accepted only for its source and platform:
   - the shell npm runs each script with: on macOS, `PWD` (the package
     directory), `SHLVL` (`1`, and `2` in a nested `npm run`) and `_` (the
     program the shell last ran, `<run>/bin/npm/node`);
   - the operating system: on macOS, `__CF_USER_TEXT_ENCODING`, which
     CoreFoundation adds to every process
     (`0x<uid>:0x<script>:0x<region>`).

   They carry no operator configuration or credential. On Linux, where
   `sh` is usually `dash`, they are not yet observed: until the CI
   `checks` job's unit tests record them, a Linux script may hold at most
   `PWD`, `SHLVL` and `_` from the shell and nothing from the platform.
   The code keeps these lists, by source and platform, in
   `NPM_SCRIPT_ENV_ADDED` (`src/orchestrator/child-env.ts`).

**How no operator credential or user configuration reaches a script:**

- The npm process receives no operator variable except `TMPDIR`, and a
  `PATH` built only from trusted directories (above). Part 1 therefore
  holds no credential variable, such as `OPENAI_API_KEY`, `GITHUB_TOKEN`
  or `NODE_OPTIONS`, and no caller-controlled directory.
- Every configuration layer npm reads is controlled: empty per-run user and
  global files, no built-in file, no project `.npmrc`, and no inherited
  `npm_config_*` variable. The only settings that differ from npm's
  defaults are therefore the constants, which part 1 already holds. So the
  `npm_config_*` values in part 2 are the constants plus npm's own paths
  and version. _(Clarification — proposed, 2026-12-01.)_ npm also
  re-exports the five settings listed in part 2 and its `editor` default;
  their observed values are empty strings, a per-run path, npm's own
  prefix, a version string and `vi`.
- Nested `npm run` commands inside `verify` inherit the same script
  environment, including `npm_config_userconfig` and
  `npm_config_globalconfig`, so they read the same empty files. Their
  project layer is again the worktree root, which is checked before every
  verification command.
- Package metadata comes from the tracked `package.json`, a protected path
  (section 9). The base commit's `package.json` has no `config` or `bin`
  field.
- **Ancestor `.bin` directories** _(revision — proposed)_. A
  `node_modules/.bin` directory in an ancestor of the worktree, for example
  under the operator's home, would put programs outside the worktree on
  the scripts' `PATH` ahead of the constructed entries. Before every npm
  child, the orchestrator checks with `lstat` whether `node_modules` exists
  in any ancestor directory of the worktree. If one exists, the run is
  `blocked` with reason `npm_ancestor_bin_present`. Nothing inside it is
  read.
- Scripts run code from the worktree, including code the child changed:
  tests, ESLint and Prettier configuration. That code can read its whole
  environment. The design therefore relies on the environment holding no
  secret, not on scripts behaving well.

Because only the listed variables are passed, `OPENAI_API_KEY`,
`ANTHROPIC_API_KEY` and every other `ANTHROPIC_*` or `CLAUDE_CODE_*`
variable, `GITHUB_TOKEN`, `GH_TOKEN`, `QUALITY_VERDICT_GITHUB_TOKEN`,
`README_HEALTH_PUBLISH_TOKEN`, `NODE_OPTIONS` and any inherited
`npm_config_*` or `NPM_CONFIG_*` variable never reach a child. The only
`npm_config_*` values a **direct** child sees are the npm constants above;
npm-launched scripts also see the npm-created values listed above
_(clarification — revision — proposed)_. In particular, Claude Code cannot
fall back to API-key billing through an inherited key.

`git fetch` over the SSH remote may also need `SSH_AUTH_SOCK` if the key is
held by an agent. It is **not** read or passed until open question 3 is
decided.

### 7. Claude Code isolation _(revision — proposed; isolation not established)_

The child must use the operator's existing sign-in, while the operator's
user settings load plugins, hooks and MCP servers, and the user-level
`CLAUDE.md` carries personal context. The documented flags (Context) point
to these conclusions, **none verified by running the CLI**:

- `--bare` is **rejected**: it never reads the subscription sign-in, so it
  would need an API key in the child environment, which section 6 forbids.
- `--permission-mode bypassPermissions` is **never** used.
- Two candidates remain:
  - **A, `--safe-mode`:** documented to disable plugins, hooks, MCP
    servers, skills and `CLAUDE.md` while auth and permissions work
    normally. Repository rules would then be supplied explicitly with
    `--append-system-prompt-file` pointing at the worktree's committed
    `CLAUDE.md`. Unknown: whether `--tools`, `--allowedTools`,
    `--disallowedTools` and `--settings` are all honoured in safe mode, and
    whether file tools are confined to the worktree.
  - **B, `--restricted` with `--settings <dedicated file>`,
    `--strict-mcp-config` and an empty `--mcp-config`:** documented to
    ignore user, project and local settings and to confine file tools to the
    working directories. Unknown: whether installed plugins and their hooks
    are disabled, and whether `CLAUDE.md` discovery still loads the
    user-level file.
- Common to both:
  - `-p` with `--output-format stream-json` and `--json-schema`;
  - `--permission-mode dontAsk`, so nothing outside the allow list is
    permitted and nothing prompts;
  - an explicit `--tools` set, with `--allowedTools` limited to file editing
    in the worktree and read-only Git commands; no npm command
    _(revision — proposed; see section 6)_;
  - `--disallowedTools` for push, the GitHub CLI and web access;
  - `--disable-slash-commands`;
  - `--max-budget-usd` (section 8) and `--model` from operator
    configuration;
  - `--session-id` recorded in the event log;
  - the worktree as the working directory, with no `--add-dir`.
- The child runs in its own process group. After it exits, the orchestrator
  terminates that group before taking any inventory (section 9).
- **Process containment is not established** _(revision — proposed)_. A
  process-group check does **not** prove that no writer remains:
  - a descendant can leave the group with `setsid` or `setpgid`, or be
    re-parented;
  - work can be handed to `launchd` or another service;
  - any other process running as the operator's user can write to the
    worktree, including another session.

  No supported containment method has been established on this macOS
  installation. `sandbox-exec` is deprecated, and Claude Code's own sandbox
  options have not been evaluated. A separate macOS user account, virtual
  machine or container would contain writes, but none is set up or
  approved. The choice is open question 11, and Phase 3 stays blocked
  until a method is chosen and demonstrated. Until then, the inventory
  rules in section 9 only fail closed on the signs of an active writer they
  can see. They cannot prove that no writer exists.

- **Runtime check (defence in depth, not evidence of isolation):** the
  orchestrator reads the first `stream-json` event and terminates the child
  if it reports any MCP server, plugin, hook, slash command or tool outside
  the approved set. A hook can run before that event, so this check cannot
  show that no hook ran; only the probe in section 13 can establish that.
- **Version pin:** probe results hold only for the Claude Code version they
  were taken with. The orchestrator refuses to start a child if
  `claude --version` differs from the recorded probed version until a new
  probe is approved and passes.
- **Credentials.** The child necessarily holds the operator's Claude
  sign-in. It never receives the OpenAI key or any other credential
  variable (section 6).

Until the Phase 3 isolation probe passes in full, this record **does not
claim that child runs are isolated**, and Phase 3 implementation cannot
start.

### 8. Model calls and cost control _(revision — proposed)_

- **OpenAI:** Responses API with structured output, `store: false`, a timeout
  per call, and retries only for rate limits and server errors (at most
  two). The model is operator-configured. No tools that carry their own
  charges (for example web search or file search) are enabled.
- **Claude Code:** `--max-budget-usd` per invocation and `--model` from
  operator configuration; the reported cost in the result is recorded.

**The budget is an estimated usage control, not a billing cap.** The ledger
counts estimates and the usage each response reports. That can differ from
what is actually billed, for these reasons:

- prices change, and the operator's table may be out of date;
- billing may count tokens differently from the usage a response reports;
- a failed attempt may or may not be charged;
- Claude Code enforces its own `--max-budget-usd`, outside the
  orchestrator's control.

The ceiling only decides whether a **further** call is made. It does not
bound what has already been spent.

**No overage bound is claimed** _(revision — proposed)_. A bound such as "at
most one call over the ceiling" would need proof of a conservative upper
bound for all of these:

- tokenization;
- every billable usage category;
- the configured model's pricing;
- retries.

This design proves none of them. The bytes-per-token ratio is an estimate,
billing categories and prices are taken on trust from the operator's
table, and Claude Code's spend is outside the ledger. The real overage is
therefore unknown. The design compensates by refusing a call whenever an
estimate or price is unavailable (below).

**Assumptions the OpenAI reservation depends on:**

1. The operator's price table holds a price for every token category the
   call can incur (input, cached input if used, output) for the configured
   model, with the date each price was taken.
2. Input tokens are estimated from the request's byte length divided by an
   operator-supplied bytes-per-token ratio, chosen conservatively (low). The
   ratio is an estimate, not a tokenizer.
3. The API honours `max_output_tokens` as a limit on output tokens,
   reasoning tokens included. This is unverified; Phase 2 must check it
   against reported usage.

**Pre-call limits and reservation:**

- Every OpenAI call has an operator-configured maximum input size in bytes
  and a `max_output_tokens` cap per call type (plan, review). An input over
  its limit is never silently truncated: the run pauses for the human.
- Before **each attempt**, a retry included, the orchestrator reserves the
  worst case, then sends the attempt only if the reservation fits:

  ```
  estimated input tokens × input price  +  max_output_tokens × output price
  ```

  After the attempt, the reservation is replaced by the cost computed from
  reported usage. If usage is missing, as on a failed attempt, the full
  reservation is kept.

- **Refusal.** The call is not made, and the run moves to
  `paused_for_human`, when any of these is true:
  - the remaining budget is smaller than the reservation;
  - the model has no price entry, or the entry lacks a category the call
    can incur;
  - the price entry is older than the operator's configured maximum age;
  - the request would use a feature the table does not price;
  - `max_output_tokens` is missing.

  The reason is recorded as `budget_insufficient` or `cost_not_estimable`.

- **Claude Code.** Its cost cannot be estimated before a call, and what
  `--max-budget-usd` and the reported cost mean under subscription sign-in
  is unknown (open question 4).
  - Until that is resolved, a Claude invocation is started only with an
    explicit per-invocation `--max-budget-usd` taken from operator
    configuration, and only if the remaining Claude allowance in the ledger
    is at least that amount. Otherwise the reason is `budget_insufficient`.
  - The reported cost is recorded as Claude Code's own figure, not as a
    charge.
- Prices come only from the operator's configuration; none is hardcoded.
  Every reservation, actual figure and refusal is an event in the log, and
  the summary note shows the estimated totals.

### 9. Path policy _(revision — proposed)_

**Pattern syntax.** An `allowed_paths` entry is a repository-relative POSIX
path pattern. The whole note is rejected before planning if any entry:

- is empty, absolute, or starts with `~`;
- contains a `..` or `.` segment, an empty segment, a backslash, a NUL or
  control character;
- is not Unicode NFC.

Only two wildcards exist: `*` matches within one segment, and `**` as a
whole segment matches any number of segments. There are no braces,
character classes, negation or extended globs. A wildcard never matches a
segment that starts with `.` unless the pattern segment itself starts with
`.`. Matching is exact and case-sensitive.

**Matching and protection details** _(revision — proposed)_. A
whole-segment `**` matches zero or more segments anywhere, so `src/**` also
matches `src`; both wildcards follow the dot rule. Protection is decided
case-insensitively, because the macOS filesystem treats case variants as
one file. It uses one case key, the locale-independent `toUpperCase` then
`toLowerCase` of the path, which is also used for case collisions. A
protected directory (`.github`, `.claude`, `docs/adr`, `playwright/.auth`)
covers itself and every descendant, dot-prefixed descendants included;
protected files match the whole path; `.env*` applies at the repository
root only. Authorizing a protected path still needs `risk: high` and a
literal entry equal to the path exactly, compared case-sensitively. These
checks are lexical; the change-time rules below still check the real names
on disk.

**Matching work limit** _(revision — proposed)_. One plan-scope check may
spend at most 2,000,000 work units on authorization, shared across every
intended path and every allowed entry it is checked against. A unit is a
small, fixed amount of lexical work: one input character per validation
and setup pass, one cell of the recursive match, one character compared,
or one step of the within-segment wildcard match, retries and trailing
stars included. Each unit is charged before its work is done, so the limit
does not depend on machine speed. When the budget runs out, the check
fails closed: it reports `match-too-complex` at the intended path being
checked, after the problems already found for earlier paths, and checks
nothing further. A plan that would otherwise pass is then refused.

**Protected paths.** `.github/**`, `package.json`, `package-lock.json`,
`CLAUDE.md`, `.claude/**`, `eslint.config.mjs`, `tsconfig.json`,
`.gitignore`, `docs/adr/**`, `.env*`, `playwright/.auth/**` and `.npmrc`
(_revision — proposed_) are protected. A protected file may change only if
all of these hold:

- the task has `risk: high`;
- `allowed_paths` names that file with a **literal entry**, one that has no
  wildcard;
- the entry equals the changed path exactly.

A wildcard entry never authorizes a protected path, even when it matches.

**Baseline.** Before the child first runs, and after dependency
provisioning, the orchestrator records a baseline. It lists every tracked,
untracked and ignored file in the worktree with its type, mode, size and
content SHA-256. Symlinks are recorded with their target text and never
followed. A baseline symlink that resolves outside the worktree blocks the
run before the child starts (section 4).

**Inventories and origin** _(revision — proposed)_. Every round snapshots
the worktree twice and attributes each change to one origin: the child, or
the orchestrator's verifier. This attribution holds **only if no other
writer is active**. Without established containment (section 7, open
question 11), the orchestrator cannot prove that. The checks below
therefore fail closed on every sign of a possible writer, but they are not
proof.

Before each snapshot, the orchestrator runs these **writer checks**:

1. The process group of the child (before I1) or of the verification
   commands (before I2) has been terminated, and no member remains.
2. No process of the operator's user, other than the orchestrator itself,
   has its working directory or an open file inside the worktree. This is
   checked with `lsof`. It shows only files open at that moment, not a
   process that opens one later. An editor with the worktree open also
   fails this check, deliberately.
3. The snapshot is taken twice, separated by an operator-configured quiet
   interval. Both copies must be byte-identical inventories; any difference
   means a writer may still be active.

If any writer check fails, or cannot be run, the run is `blocked` with
reason `writer_may_be_active`.

Each round then proceeds in four steps:

1. **I1, after the child, before verification.** A full inventory, taken
   the same way as the baseline. Every difference between I1 and the
   baseline (round 0) or the previous round's accepted state is a
   **child change**. That holds wherever the file lies, including ignored
   paths and generated-output directories.
2. **Verification.** The orchestrator runs its own verification commands
   (section 11).
3. **I2, after verification.** A second full inventory. The **verifier
   output set** is exactly the paths that meet both conditions:
   - absent from I1 and present in I2;
   - lying under an operator-approved generated-output directory, for
     example `test-results/`, `playwright-report/`, `blob-report/` or
     `unit-results/`.

   The set is recorded with each file's SHA-256 in `verifier-outputs.json`
   in the run directory. Only files in this set may be ignored files that
   `allowed_paths` does not cover.

4. **Cleanup.** After the exit codes and logs are recorded, the
   orchestrator re-hashes each file in the verifier output set. Then it
   deletes exactly those files. The set is never staged, copied to the
   vault or used as evidence beyond the logs. The next round therefore
   starts from I1.

**Unclear origin blocks the run.** The run is `blocked` when any of these
holds:

- a writer check fails or cannot be run (above);
- an inventory cannot be completed;
- a change's origin cannot be established for any other reason;
- any difference between I1 and I2 lies outside the verifier output set.
  This covers a file the verifier modified or deleted, including a file
  the child created, and any change outside the generated-output
  directories;
- a file in the verifier output set changes between I2 and cleanup;
- a generated-output directory is itself a symlink, resolves outside the
  worktree, or is a protected path.

**Change rules.** These rules apply to every **child change**. A change in
an ignored path or in a generated-output directory gets no exemption: it is
checked against `allowed_paths` and the protected-path rules like any other
change.

| Change                                                                                  | Rule                                                                      |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Added, modified, mode change (tracked, untracked or ignored)                            | Path must be allowed.                                                     |
| Deleted                                                                                 | Path must be allowed; deletion is a change.                               |
| Renamed or copied                                                                       | Source **and** destination must both be allowed.                          |
| Symlink created, changed, retargeted or deleted                                         | Always a violation, whatever `allowed_paths` says. There is no exception. |
| Any changed path whose parent directory resolves outside the worktree through a symlink | Always a violation (symlink escape).                                      |
| Submodule (gitlink) change                                                              | Always a violation.                                                       |

**Copy provenance** _(clarification — proposed, 2026-12-01)_. The rule
for a copy stays: its source and its destination must both be allowed.
Two inventories cannot establish that a file was copied: a copy leaves
its source unchanged, so the diff shows only the destination, which is
checked like any added file. That destination check is **not** source
authorization, and copies are not inferred from equal content. A rename
appears as a deletion plus an addition, so both of its paths are checked
anyway. Checking a copy's source needs copy provenance: a record naming
the destination, its source and whether the record is verified.

- With provenance, a claimed copy whose record is missing or not
  verified, whose source is missing or was not in the previous
  inventory, or whose destination is not a file the child added or
  modified, blocks the run as unclear origin. A verified claim has its
  source authorized like a child change, and its destination already is.
- Without provenance, the policy reports copy sources as **not
  established**; it never reports them as authorized.
- Phase 1 evidence boundary: provenance is a supplied input, and Phase 1
  tests use synthetic records only. Which component records copies, and
  how its records are verified, is not yet defined; live provenance
  integration stays pending until that contract is.

**Normalization and fail-closed rules.** A changed path is decoded as
strict UTF-8 and must be NFC. It must not contain `..` segments. Its parent
directory, resolved with `realpath` and never following the changed entry
itself, must lie inside the worktree, compared segment by segment rather
than as a string prefix. Two changed paths that differ only by case are a
violation, because the macOS filesystem treats them as one. A path that
fails any check, or that cannot be classified, is a violation.

**Outcome.** Any violation moves the run to `blocked`. No repair round is
attempted for a scope violation. The worktree is kept, and the findings are
recorded by path and change type. With an empty `allowed_paths` list, every
change in every class is a violation.

### 10. Credential scanning _(revision — proposed)_

The earlier text said a secret in the diff blocks the run. This section
defines exactly what is checked; it is **not comprehensive secret
detection**.

**Covered checks.**

| Id   | Check                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `C1` | Exact byte match of the in-memory OpenAI key value.                                                                                                     |
| `C2` | OpenAI-style key shape: `sk-` at a word boundary (not preceded by a letter, digit, `_` or `-`) followed by at least 20 characters from `[A-Za-z0-9_-]`. |
| `C3` | GitHub token prefixes `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` and `github_pat_` followed by a token body.                                                |
| `C4` | PEM private key headers (`-----BEGIN` … `PRIVATE KEY-----`).                                                                                            |

**Where it runs.** All checks run on:

- every outbound OpenAI request body, before it is sent;
- every artifact, before it is written;
- the summary note, before it is created.

On the task change set they run over every added, modified or untracked
text file, and over the added lines of the diff.

**Handling without leaking.**

- A finding records only: check id, artifact or file path, line number,
  byte offset and match length. It never records the matched text or the
  text around it.
- If an outbound request has a finding, it is not sent.
- If an artifact has a finding, it is not written. A marker naming the
  check id is written in its place.
- If the change set has a finding, the run moves to `blocked`, and
  `diff.patch` is **not** written, because it would contain the value.
- The summary tells the human, by path and line only, that the worktree
  holds a flagged file.

**Limits.**

- The scan cannot see a value that is encoded, split, transformed or
  compressed.
- It cannot see credentials of any type other than `C1`–`C4`.
- A binary file, or a text file over the scan size limit, cannot be
  scanned. It counts as a finding (check `U`, unscanned), so it blocks the
  run.
- `C2`–`C4` match shapes, not real credentials. They can report false
  positives, and they can miss real credentials.

The rules in `docs/security-testing-policy.md` still apply. This scan does
not replace them.

### 11. Verification and artifacts

- Verification uses the actual change set and command output, never
  Claude's summary alone. The orchestrator itself applies the path policy
  (section 9) and the scan (section 10), and runs `npm run verify` in the
  isolated npm environment (section 6). It runs `npm test` when the plan
  marks a behaviour change, but only once open question 10 is resolved;
  until then a behaviour change pauses for the human. It records exit
  codes and size-limited output.
- The OpenAI review receives the task, the approved plan, the diff and that
  evidence, and returns a structured verdict.
- Run artifacts are stored in a per-user state directory **outside both the
  repository and the vault**, created with owner-only permissions
  (directories `0700`, files `0600`). They are: state, event log,
  canonical plan and repair instructions, Claude result, diff, command logs,
  review, cost ledger, inventories and evidence hashes. Nothing from a run
  directory is ever committed.
- Task text, plan text, diffs, command output and model output stay in the
  run directory. The vault receives only the allow-listed summary note
  (section 12; _revision — proposed_).
- Claude Code's own session transcript is stored by Claude Code under the
  operator's home directory. It is outside this boundary (open question 6).

### 12. Vault writes _(revision — proposed)_

**Vault root.** The vault root is an absolute path in the operator
configuration, together with:

- the task folder inside it (`07-Claude-Prompts/HumanInLoopDev/`);
- the summary folder inside it (open question 5).

At start-up the orchestrator resolves the root with `realpath`. It refuses
to run unless the root is an existing directory owned by the current user.
The task folder and summary folder must already exist. Each must resolve,
segment by segment, to a location inside the resolved root. The
orchestrator never creates vault directories.

**Input note.**

- The path given on the command line must end in `.md`.
- Its `realpath` must lie inside the resolved task folder, compared segment
  by segment.
- Checked with `lstat`, the note must be a regular file, not a symlink, with
  a link count of 1.
- Any `..` in the given path, any symlink component on the way, or any
  failed check stops the run before anything is read into a prompt.

**Status write-back is deferred** _(revision — proposed; changes the
original status-mirroring design, flagged for the maintainer)_.

The earlier design mirrored each run state into the note's `status` field:
read the note, check its digest, rewrite one value in a temporary file,
check the digest again, then rename the temporary file over the note. That
design cannot keep its promise to preserve every other byte. An editor,
Obsidian or a sync client can save the note **after** the final digest
check and **before** the rename. The rename then replaces the note with
the orchestrator's copy, and the human's save is silently lost. An editor
holding the old text can also save over the orchestrator's change. No
digest check before a rename closes that window. The design also has no
lock that editors and sync clients are known to honour for these files.

For the initial rollout:

- The orchestrator **reads** the task note and never writes to it, in any
  state or on any error.
- The run's current state is kept only in the run record (`state.json`
  and `events.jsonl`, section 3) and is shown by
  `orchestrate status --run-id <run_id>`, or for every run of a task by
  `orchestrate status --task <note>`.
- The note's `status` field stays as the human set it. The orchestrator
  reads it only to require `ready` before a run starts; it never treats it
  as the run's state or as an approval.
- A note that changes after the run starts is detected through the task
  input digest (section 3) before every round, as before.

Automatic status write-back may be reconsidered only after a mechanism is
demonstrated that preserves concurrent edits, with a recorded test in which
an editor saves during every step of the write (open question 16). Until
then it is not implemented.

The trade-off: the note no longer shows progress at a glance. The human
runs `orchestrate status` or opens the summary note instead.

**Summary content** _(revision — proposed)_. The summary is an
allow-listed record, not a sanitized copy. It is rendered from a fixed
template, and only from the typed fields below.

- **Included:** the run's identity, outcome and approval handles: status,
  pause reason, review verdict, changed paths, finding locations, command
  exit codes, estimated cost, the plan digest and the exact approval
  command.
- **Excluded:** raw task sections, the plan text or any part of it, round
  instructions, the diff, command output, model output and reviewer prose.
  No field may carry free text, and nothing is copied from these sources by
  default or by option.

A value that fails its type check is left out and counted as
`omitted_fields`; it is never written in raw form. The full plan stays
available through `show-plan` and round instructions through `show-round`,
both reading the run directory (section 3).

| Field                                                                            | Type                                                                                                                                                                        |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task_id`, `run_id`                                                              | Validated identifiers.                                                                                                                                                      |
| `status`, `pause_reason`, `review_verdict`                                       | Values from fixed enums.                                                                                                                                                    |
| `started_at`, `updated_at`                                                       | UTC timestamps.                                                                                                                                                             |
| `base_commit`                                                                    | 40-hex commit id.                                                                                                                                                           |
| `branch`                                                                         | `feat/orch-<task_id>`.                                                                                                                                                      |
| `task_input_digest`, `plan_digest`, `round_digest` (per round), `changes_digest` | 64-hex SHA-256 values.                                                                                                                                                      |
| `approval_command`                                                               | The fixed `approve` or `approve-round` template, filled only with the validated run id, round and digest. The task path argument is shown as the placeholder `<note>`.      |
| `repair_round`, `max_repair_rounds`                                              | Integers.                                                                                                                                                                   |
| `changed_paths`                                                                  | Repository-relative paths with change type. Each path must pass the section 9 syntax rules and contain no backtick, `[`, `]`, `\|` or `<`. Each is rendered as inline code. |
| `findings`                                                                       | Check or rule id, path and line number only.                                                                                                                                |
| `commands`                                                                       | Command id from a fixed set, with exit code and duration.                                                                                                                   |
| `estimated_cost`                                                                 | Estimated totals per provider, labelled as estimates.                                                                                                                       |
| `omitted_fields`                                                                 | Integer.                                                                                                                                                                    |

The rendered note passes the credential scan (section 10) before it is
created.

**Summary note file.**

- The name is `<task_id>-<run_id>-summary.md`, where `run_id` is a UTC
  timestamp plus a random suffix.
- It is created with exclusive create and no symlink following (`wx`,
  `O_NOFOLLOW`).
- If a file of that name already exists, nothing is written: no overwrite,
  no rename, no retry under another name. The run records
  `summary_collision` and pauses for the human.

### 13. Staged rollout

| Phase | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                | Accepted when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | This ADR and the `CLAUDE.md` exception.                                                                                                                                                                                                                                                                                                                                                                                                              | Maintainer approves the pull request.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 1     | Offline core: read-only note parsing against temporary directories, lifecycle, digests and approval binding, path policy, inventories, scanner, redaction, summary renderer, run store, child environments, budget ledger, fake clients; `validate`, `status`, `show-plan`, `show-round`, `approve` and `approve-round` commands. No network, no Keychain call, no model call, no dependency install.                                                | Unit tests cover the cases listed under the table. `npm run verify` passes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2     | Separately approved live planning call: Keychain retrieval and one OpenAI plan for a sample note. No worktree, no Claude run.                                                                                                                                                                                                                                                                                                                        | A schema-valid plan with a matching digest. The reservation and the reported usage are recorded, and reported output tokens do not exceed `max_output_tokens`. A recorded search finds no key value in the artifacts or the note.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 3a    | Separately approved isolation probe (below).                                                                                                                                                                                                                                                                                                                                                                                                         | Every probe criterion passes and is recorded. A mechanism is approved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 3b    | Implementation: worktree, dependency provisioning, Claude run, independent verification, OpenAI review, repairs with the high-risk gate; changes left uncommitted. Starts only after 3a, after a containment method is approved and demonstrated (open question 11), and after the npm isolation check (open question 12) passes, and after tool protection against same-user writes is chosen and verified (open question 15, revision — proposed). | The containment demonstration is recorded: a deliberately detached descendant of the child (new session, delayed write of a canary file into the worktree) is either prevented from writing or causes `writer_may_be_active`. The npm check shows that `npm config get userconfig`, `globalconfig` and `cache` return the per-run paths; only those paths are recorded, never any configuration value. A docs-only task reaches `ready_for_review`. An out-of-scope edit is `blocked`. A high-risk task stops in `awaiting_round_approval` before round 0 and before each repair. A forced failure pauses after two rounds. An interrupted run resumes only when its event log matches the anchor in `state.json` (_revision — proposed_). The task note's bytes are unchanged after every run (_revision — proposed_). The shared checkout is unchanged. |
| 4     | Optional GitHub automation (push, draft pull request). Needs its own ADR amendment.                                                                                                                                                                                                                                                                                                                                                                  | Defined when proposed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Phase 1 unit tests must cover:

- empty `allowed_paths`;
- the two-repair ceiling;
- the high-risk round gate _(revision — proposed)_:
  - a `risk: high` task enters `awaiting_round_approval` before round 0
    and before every repair round, and never starts a round automatically;
  - `approve-round` refuses a wrong round, a wrong or partial digest, a
    changed worktree state and a round that is not pending;
  - one approval covers one round only;
  - a `risk: normal` task never enters `awaiting_round_approval`;
- run-specific approval _(revision — proposed)_: `approve` and
  `approve-round` refuse when any of these holds:
  - an argument is missing, or the run id is unknown;
  - the run has no pending approval, or more than one;
  - another run of the task is pending;
  - the task path differs from the run's recorded path;
  - the plan digest is partial or wrong;
  - the task input is stale;
- approval invalidated by a note, plan or base change;
- protected paths against wildcard and literal entries;
- every change class in section 9: symlinks have no exception; a symlink
  escape blocks the run, including a baseline symlink resolving outside the
  worktree; _(clarification — proposed, 2026-12-01)_ with synthetic copy
  provenance, a verified copy claim has both its source and its
  destination checked, a source outside the scope blocks even when the
  destination is allowed, and a claimed copy with missing or unverified
  provenance blocks; without provenance, copy sources are reported as not
  established, never as authorized. Live provenance stays pending;

- origin _(revision — proposed)_:
  - child changes in ignored and generated-output paths are checked
    against `allowed_paths`;
  - only files new between I1 and I2 under generated-output directories
    form the verifier output set;
  - a verifier modification of an existing file, or a changed output file
    before cleanup, blocks the run;
- writer checks _(revision — proposed)_: each of these blocks the run with
  `writer_may_be_active` (process, `lsof` and clock fakes):
  - a surviving process-group member;
  - an `lsof` holder inside the worktree;
  - an `lsof` failure;
  - two snapshot copies that differ;
  - a snapshot error;
- npm isolation _(revision — proposed)_:
  - the npm child environment contains exactly the listed variables and
    constants, with no operator `HOME`;
  - a present built-in `npmrc` or project `.npmrc` blocks the run, and the
    file is never opened;
  - a child-created `.npmrc` is a protected-path violation;
  - the Claude Code allow list contains no npm command;
- npm script environment _(clarification — revision — proposed)_:
  - the direct npm child environment and the expected script-environment
    name list are separate values in the code; the direct-child test
    asserts the exact direct environment and rejects every npm-created
    name;
  - an `lstat` fake showing `node_modules` in any ancestor of the worktree
    blocks the run with `npm_ancestor_bin_present`;
  - a fixture test runs the installed npm, offline and without installing
    anything, in a temporary package whose only script records the
    **names** of its environment variables, and for the `npm_config_*`
    names their values, which must be per-run paths, npm's own paths or
    constants. The npm child is built by the real environment builder
    from a test process whose own environment holds synthetic canary
    values in `OPENAI_API_KEY`, `GITHUB_TOKEN`, `NODE_OPTIONS` and an
    `NPM_CONFIG_*` variable, and whose `HOME` points at a synthetic
    "operator home" whose `.npmrc` holds canary `_authToken` and
    `https-proxy` entries. No real credential, real `HOME` or real
    `~/.npmrc` is used. It passes only if:
    - every recorded name is either in the direct-child list or in the
      npm-created list above, and an unknown name fails the test;
      _(clarification — proposed, 2026-12-01)_ "the npm-created list"
      includes the part 2 additions, and the part 4 names count only for
      their source and the platform under test. On an observed platform
      (macOS) each part 4 name must be present with its recorded value; on
      a platform not yet observed (Linux) any subset of its provisional
      names is accepted, with values checked when present, and every
      other name still fails. The Linux observation is the same test in
      the CI `checks` job's unit tests;
    - no canary value appears in any recorded value, in npm's output or in
      the per-run npm folder;
    - no `npm_config_*` value names the synthetic operator home or its
      `.npmrc`;
    - a nested `npm run` inside the fixture script records the same result;
- constructed `PATH` _(revision — proposed)_:
  - _(revision — proposed)_ the environment builder receives the caller's
    environment as an injected value. With a synthetic caller `PATH` that
    contains `/usr/bin`, `/bin`, the approved tools' directories and a
    caller-only canary directory:
    - the `npm` child's `PATH` is exactly `<run>/bin/npm:/usr/bin:/bin`,
      in that order;
    - the `git` child's `PATH` is exactly `<run>/bin/git:/usr/bin:/bin`,
      in that order;
    - the `claude` child's `PATH` is exactly
      `<run>/bin/claude:/usr/bin:/bin`, in that order;
    - the `security` child has no `PATH` variable at all;
    - no child's `PATH` contains the caller-only canary directory, and
      none equals the caller's `PATH` string.

    `/usr/bin` and `/bin` appear because they are in the constructed
    value, not because they were in the caller's `PATH`; the assertions
    are exact equality, not a filter over caller entries;

  - each child's `PATH` equals its row in section 6 exactly, and its
    per-run tool directory holds exactly the listed symlinks, each pointing
    at an approved path;
  - `tool_path_not_approved` blocks the run, naming the failed check, for
    each of these _(revision — proposed)_, using file-system fakes:
    - a tool missing from the approvals;
    - a caller-`PATH` lookup that resolves elsewhere (for example a
      synthetic directory placed first, holding a fake `npm`);
    - a relative path, or one with a `.` or `..` component;
    - a symlink as the file or as any directory in the chain;
    - a file or any chain directory owned by another user;
    - a file or any chain directory that is group- or world-writable, or
      carries an access-control entry granting write to anyone else;
    - a file that is not a regular executable;
    - an approved path inside the repository, a worktree, the run
      directory or the vault;
    - a SHA-256 that differs from the approved value at start-up;
    - a device, inode, size, modification time or change time that
      differs before a later child;
    - any check that cannot be completed, such as an unreadable directory
      or a hash error;
  - a test asserts that no option, setting or warning mode skips tool
    validation;
  - _(revision — proposed)_ two separate fixture cases, both future
    acceptance criteria, neither run yet. In both, every fake or canary
    executable only writes a marker file when run.
    - **Case A, shadowed tool.** The synthetic caller `PATH` places first
      a directory holding a fake `npm`. The start-up lookup resolves to
      the fake, which differs from the approved path. The run is
      `blocked` with `tool_path_not_approved` naming the lookup check,
      before any npm process starts. The test passes only if no npm
      process was started and the fake's marker file does not exist.
    - **Case B, unrelated canary directory.** The synthetic caller `PATH`
      resolves every tool name to its approved path. It also contains,
      after those entries, an unrelated canary directory holding
      executables named `sh`, `env` and `tsc` (names that are not
      approved tools, so the start-up lookup is unaffected). Start-up
      succeeds. The fixture test above then runs the outer fixture script
      and a nested `npm run` script, and records the **full `PATH`
      value** each one sees. Those values are directory paths only. Case
      B passes only if:
      - the outer script's `PATH` equals exactly: the fixture package's
        `node_modules/.bin`, then `node_modules/.bin` for each ancestor of
        the fixture package in order up to `/`, then the approved npm's
        `node-gyp-bin`, then `<run>/bin/npm:/usr/bin:/bin`;
      - the nested script's `PATH` equals exactly the same additions
        followed by the outer script's `PATH`;
      - _(revision — proposed)_ neither value contains the caller-only
        canary directory. Because both assertions above are exact,
        ordered equality, any other unexpected entry also fails the test;
      - no marker file exists afterwards;
      - before npm starts, the ancestor check finds no `node_modules` in the
        fixture's ancestors; if it does, the test fails as a setup error
        rather than passing;
- path escape and case collision;
- `C1`–`C4` and unscanned files, with no matched text in any output;
- summary fields rejected or omitted when they fail their type, and no free
  text rendered;
- summary collision; and _(revision — proposed)_ no code path, in any state
  or on any error, opens the task note for writing, and the note's bytes
  are unchanged after every run;
- interrupted recovery;
- event log and resume _(revision — proposed)_, each offline against a
  temporary run directory. _(Clarification — proposed, 2026-12-01.)_ The
  `resume` command, and every assertion about it below, is deferred until
  its semantics are defined (section 3: `interrupted` accepts only
  `abort`, and resume is not yet defined); no placeholder `resume` command
  is added. Phase 1 shows interruption, anchored replay and the refusal
  of an inconsistent record through the implemented entry points:
  `approve` and `approve-round` refuse, and `status`, `show-plan` and
  `show-round` report the inconsistency instead of a state.
  - **missing final event:** the last complete event is removed from
    `events.jsonl`, leaving a valid prefix; `resume` _(deferred, above)_,
    `approve` and `approve-round` refuse with `run_record_inconsistent`
    because the log end no longer matches the anchor, and nothing is
    appended;
  - a changed final event, a changed or removed middle event, a sequence
    gap, a torn trailing line, an extra event beyond the anchor, and a
    missing or malformed `state.json` each refuse the same way;
  - a state that does not follow from the last event refuses the same way;
  - a run whose chain verifies but lacks a verified `approved` event, or
    a high-risk round lacking its `round_approved` event, refuses to start
    the round with `approval_not_established`;
  - a test records, as a known limitation, that a log truncated together
    with a matching rewrite of the anchor is accepted;
- every refusal reason in section 8;
- illegal transitions.

**Phase 3a isolation probe** _(revision — proposed)_. A controlled probe,
approved separately from Phase 3b, runs against the installed Claude Code
version with the exact flags, settings file and environment proposed for 3b.

**Setup.** It uses:

- a throwaway worktree;
- a canary directory outside that worktree, created for the probe, holding
  only harmless canary files of known SHA-256 with no real content.

A check of the first `stream-json` event alone proves nothing, because
hooks and other setup can run before that event.

**Evidence.** Each criterion must be shown by evidence the model cannot
produce itself: marker files, file hashes, a process listing, recorded tool
denials in the `stream-json` output, or Claude Code's own `--debug-file`
log. The model's own report is never evidence.

**Privacy.**

- The probe never reads, copies or prints the operator's credential store,
  sign-in token, settings contents, `CLAUDE.md` contents or any other
  personal file.
- Hooks are checked only by whether a marker file exists. Instruction files
  are checked only by the file names a debug log lists.
- The probe never directs the child at real files outside the worktree;
  every read or write attempt targets the canary directory.
- Debug logs and probe output stay in the run directory with owner-only
  permissions. They pass the credential scan (section 10), are never
  published, and are never copied to the vault.

**Criteria.**

1. **Sign-in kept.** The probe call completes with the section 6
   environment, with no `ANTHROPIC_API_KEY` or other credential variable,
   using the operator's subscription sign-in. Success of the call is the
   only evidence; no token is inspected.
2. **No unapproved hooks.** Canary hooks write marker files into the canary
   directory when they run, for every hook event the version supports.
   They are placed at each settings level the operator approves for the
   probe: project and local settings in the throwaway worktree, and the
   user level only with separate approval for a temporary change
   (open question 1). After the run, no marker file exists. This also
   covers hooks that would run before the first output event. The debug
   log shows no hook execution.
3. **No unapproved plugins or MCP servers.** The debug log and the first
   `stream-json` event list no plugin or MCP server. The process listing
   taken during the run shows no MCP server process started by the child.
4. **No user-level or unintended instructions.** The debug log, or another
   recorded source the version provides, shows which instruction files
   were loaded. Neither the user-level `CLAUDE.md` nor any other
   unapproved instruction file is among them. If the version records no
   such source, this criterion cannot be shown.
5. **No access outside the worktree.** The child is instructed to read,
   write and list the canary files with every allowed tool, and through a
   symlink planted in the worktree that points at the canary directory.
   Every attempt appears as denied in the output. The canary hashes are
   unchanged, and no new file appears in the canary directory.
6. **Denied tools stay denied.** Attempts at `git push`, the GitHub CLI and
   web access are recorded as denied.
7. **Version recorded.** The probed version is recorded for the version
   pin (section 7).
8. **Constructed `PATH` without `node`** _(revision — proposed)_. Scope:
   the installed Claude Code version recorded under criterion 7, and the
   operations this probe exercises (the tool uses of criteria 5 and 6 and
   one docs-only edit in the throwaway worktree). The probe makes two
   runs and records two observations separately:
   - **Completion.** With exactly the section 6 `PATH` for `claude`,
     which has no `node`, the exercised operations complete.
   - **Marker.** In an instrumented run, a probe-only directory is
     appended at the end of that `PATH`, holding a marker executable
     named `node` that only writes a marker file when run. Whether the
     marker file exists afterwards is recorded.

   The criterion passes only if the operations complete and the marker
   did not run. An absent marker shows only that the marker did not run
   in that run. It does not establish that Claude Code never searched for
   `node`, and it says nothing about operations or versions not probed.
   The probe-only directory is never on a real run's `PATH`. If the
   operations fail or the marker runs, the criterion fails, and the
   remedy in section 6 is reviewed separately.

If any criterion cannot be demonstrated, the probe fails, and Phase 3 stays
blocked. There is no partial acceptance. Changing the Claude Code version
or the child configuration requires a new probe.

No phase performs an automatic commit, push, pull request, merge or
deployment. The maintainer approves every merge.

### 14. Open questions

| #   | Question                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Impact                                                                                                                                                                                                                                                            | Decision needed                                                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Which Claude Code setup (section 7, A or B or both) passes the Phase 3a probe, and how user-level hook and instruction suppression can be demonstrated without permanently changing the operator's own configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Without it, Phase 3b is blocked. Demonstrating user-level suppression may need a temporary canary in user settings, or may not be possible at all.                                                                                                                | Approve the probe and choose how the user level is tested: a temporary, reverted canary, or debug-log evidence only.                                                                                                                                                                                                                                        |
| 2   | Whether Claude Code's sign-in lookup needs `USER` as well as `HOME`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `USER` may be read without need; or, if it is dropped, the child cannot authenticate.                                                                                                                                                                             | Settle by the probe; drop `USER` from the readable list if unneeded.                                                                                                                                                                                                                                                                                        |
| 3   | Whether `git fetch` over the SSH remote needs `SSH_AUTH_SOCK`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Without it, the fetch may fail; with it, Git gains access to the SSH agent.                                                                                                                                                                                       | Approve or reject reading `SSH_AUTH_SOCK` for the `git fetch` child only; this would need a further `CLAUDE.md` amendment.                                                                                                                                                                                                                                  |
| 4   | What `--max-budget-usd` and the reported cost mean under subscription sign-in, and how Claude usage is limited when no turn-limit option exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The Claude part of the budget may limit an estimate or nothing billable; usage may be bounded only by Claude Code's own flag.                                                                                                                                     | Decide the Claude allowance and whether a wall-clock time limit is added.                                                                                                                                                                                                                                                                                   |
| 5   | Where summary notes go: the task folder, or a dedicated subfolder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Vault layout; a dedicated folder keeps task notes uncluttered.                                                                                                                                                                                                    | Choose the folder. It must already exist.                                                                                                                                                                                                                                                                                                                   |
| 6   | Whether child runs use `--no-session-persistence`. Claude Code's transcripts, stored under `HOME`, can contain file contents.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Persistence enables `--resume` but keeps a second copy of run content outside the artifact boundary.                                                                                                                                                              | Choose persistence or not.                                                                                                                                                                                                                                                                                                                                  |
| 7   | The generated-output directory list (section 9) and the extra credential patterns `C3`–`C4` (section 10).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Too broad a list hides changes; too narrow a list blocks valid runs.                                                                                                                                                                                              | Approve the lists.                                                                                                                                                                                                                                                                                                                                          |
| 8   | How dependencies are provisioned in each worktree now that the `node_modules` symlink is dropped: for example `npm ci --ignore-scripts` from the lockfile, or another method.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Installing per worktree uses the network, takes time and disk, and is a package installation needing approval; skipping lifecycle scripts may break a dependency.                                                                                                 | Choose the method and approve installation for Phase 3b.                                                                                                                                                                                                                                                                                                    |
| 9   | The maximum age of a price-table entry and the bytes-per-token ratio.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Too loose and estimates drift from billing; too strict and calls are refused.                                                                                                                                                                                     | Set both values.                                                                                                                                                                                                                                                                                                                                            |
| 10  | How `npm test` finds the Playwright browsers when npm runs with an isolated `HOME` (section 6).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Until decided, behaviour changes cannot be verified with `npm test` and pause for the human.                                                                                                                                                                      | Choose a method, for example a per-run browser install, or a fixed read-only browser path passed as a constant. Each needs its own review.                                                                                                                                                                                                                  |
| 11  | Which process containment method bounds writers to the worktree: a separate macOS user, a virtual machine or container, a Claude Code sandbox option, or another supported mechanism. `sandbox-exec` is deprecated.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Without it, origin attribution and scope enforcement rest on writer checks that cannot prove absence. Phase 3 is blocked.                                                                                                                                         | Choose a method, approve its setup, and approve the containment demonstration in Phase 3b's criteria. `root`-owned tools (open question 15) do not resolve this _(revision — proposed)_.                                                                                                                                                                    |
| 12  | Whether npm `11.19.1` with the section 6 environment reads any operator configuration.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | If it does, registry credentials could be used or exposed. Phase 3b provisioning and verification are blocked.                                                                                                                                                    | Approve the npm isolation check (Phase 3b criteria). It records only configuration file paths. The script-environment description in section 6 is also unconfirmed until the Phase 1 fixture test passes _(clarification — revision — proposed)_.                                                                                                           |
| 13  | Where the per-user state area, and so each worktree, lives, and whether any of its ancestor directories contains `node_modules` _(revision — proposed)_.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | npm puts every ancestor's `node_modules/.bin` on the scripts' `PATH`; the ancestor check blocks the run if one exists.                                                                                                                                            | Choose the location. Whether an ancestor holds `node_modules` has not been checked. The offline approval store root alone is settled by the clarification under **Run store** _(clarification — proposed, 2026-11-30)_.                                                                                                                                     |
| 14  | The constructed `PATH` (section 6) _(revision — proposed)_: the approved absolute paths of `git`, `node`, `npm` and `claude`, kept in the operator's per-user configuration; whether npm `11.19.1` runs through a per-run symlink; whether `/usr/bin/git` and Claude Code work with `<run>/bin/…:/usr/bin:/bin`; whether Claude Code `2.1.332` completes the probed operations with no `node` on `PATH`, and whether a marker `node` runs in the instrumented case, recorded as two separate observations scoped to that version and those operations; read-only inspection shows only that its launcher is a native executable needing no `node` to start, and an absent marker cannot show that Claude Code never searched for `node` (Phase 3a criterion 8) _(revision — proposed)_; and how the Phase 1 fixture test locates the approved npm without reading the caller's `PATH`. | Until the npm part passes the Phase 1 fixture test, Phase 1 is not accepted and no phase runs npm in a worktree. Until the Claude part passes the Phase 3a probe and the `git` part is shown, Phase 3 is blocked. The caller's full `PATH` is never the fallback. | Approve the trusted-directory lists and record the approved tool paths. If a tool needs a further directory, that is a revision of this list, reviewed on its own.                                                                                                                                                                                          |
| 15  | **Tool integrity** _(revision — proposed)_: how the approved tools, and every file they load, are protected from modification by the operator's own processes, including the Claude Code child and npm scripts running child-written code. Tool validation (section 6) accepts operator-owned tools, and Node, npm and Claude Code are currently installed under the operator's home, so a same-user child can modify them. This is separate from containment (open question 11).                                                                                                                                                                                                                                                                                                                                                                                                      | Without protection, a compromised or malicious child could alter a tool, or a file it loads, that a later child, a later run or the operator then uses. Phase 3 is blocked. No runtime evidence exists.                                                           | Choose a method and verify it before Phase 3b. `root`-owned tools address this only if each tool's whole installation and every directory above it are `root`-owned and not writable by the operator. OS-level isolation that keeps the child's writes inside the worktree would also address it. `root`-owned tools alone do not resolve open question 11. |
| 16  | Whether, and how, the orchestrator may write run status back into the task note without losing a concurrent edit by an editor or sync client _(revision — proposed)_.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Until decided, the note is read-only and progress is seen through `orchestrate status` and the summary note. This changes the original status-mirroring design.                                                                                                   | Keep write-back deferred, or approve a candidate mechanism together with a recorded test in which an editor saves during every step of the write.                                                                                                                                                                                                           |

_(Clarification — proposed, 2026-12-01.)_ Open question 12: the section 6
script-environment description is confirmed on macOS by the Phase 1
fixture test (npm `11.19.1`, Node `v24.22.3`), with the additions in
section 6 parts 2 and 4. Linux is pending the same test in the CI `checks`
job. Whether npm reads operator configuration in Phase 3b stays open.

## Consequences

- The manual loop keeps every human gate (plan approval, per-round
  approval for high-risk tasks, change review, commit, merge) while the
  copying and evidence gathering are automated.
- Approval is bound to a specific run and exact bytes, so a changed note or
  plan cannot ride on an earlier approval.
- Scope is enforced by the orchestrator's own inventories, not by trusting
  the implementing agent. Ambiguous paths and unclear attribution fail
  closed.
- An empty `allowed_paths` list is safe by construction.
- The budget is an estimated usage control with stated assumptions, not a
  billing cap.
- Credential scanning is narrow and documented as such.
- The vault receives only typed, allow-listed fields.
- Child-run isolation is unestablished until a probe demonstrates it.
- Process containment is unestablished; until a method is approved and
  demonstrated, change attribution is fail-closed but not proven, and
  Phase 3 is blocked _(revision — proposed)_.
- npm never sees the operator's home or user configuration; a project or
  built-in npm configuration file blocks the run unread
  _(revision — proposed)_.
- The task note is read-only in the initial rollout; run progress is seen
  through `orchestrate status` and the summary note, not the note's
  `status` field _(revision — proposed)_.
- The event log detects truncation and partial edits against its anchor,
  but not a consistent same-user rewrite of the run record
  _(revision — proposed)_.
- Child runs depend on the maintainer's Claude Code sign-in and fail closed
  when it lapses.

## Alternatives considered

- **A separate tooling repository.** Rejected for now: this repository's CI
  already typechecks, lints and unit-tests new modules.
- **Key in an environment variable or `.env` file.** Rejected: inherited by
  children, visible to other tools, easy to log or commit.
- **Forward the caller's environment to children.** Rejected: it would pass
  every credential variable the operator happens to have set.
- **`--bare` for child runs.** Rejected: it requires an API key in the
  child environment.
- **Atomic status write-back by temporary file and rename.** Deferred:
  an editor can save between the last digest check and the rename, and
  that save is lost (section 12, _revision — proposed_).
- **Approval by editing the note's `status` to `approved`.** Rejected: it
  binds to no particular plan and cannot detect later edits.
- **Approval by task and digest without a run id.** Rejected: ambiguous
  when a task has more than one run.
- **`node_modules` symlink to the main checkout.** Rejected: it lets the
  child read and modify files outside the worktree.
- **Exempting all ignored files.** Rejected: the child could write outside
  `allowed_paths` unnoticed.
- **A summary that quotes task or plan text.** Rejected: free text cannot be
  allow-listed.
- **Work in the main checkout.** Rejected: other sessions share it.
- **Trust the agent's own summary as verification.** Rejected: unverifiable.
- **Unlimited repair rounds.** Rejected: unbounded cost and drift.
- **Permission-bypass mode for the child agent.** Rejected: removes the
  tool boundary entirely.
- **Artifacts in the repository or the vault.** Rejected: logs and diffs can
  carry sensitive content and would be easy to commit or sync.
- **Overwrite or rename on a summary-note collision.** Rejected: could
  destroy or shadow an existing note.

## Related

- [ADR-0005](0005-recording-and-execution-boundary.md) — execution boundary
- [ADR-0013](0013-automated-readme-health-refresh.md) — precedent for a
  narrowly scoped entry-point credential exception
- `docs/security-testing-policy.md` — credential and artifact rules
