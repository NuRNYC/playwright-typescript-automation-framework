---
task_id: orchestrator-planning-sample
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: normal
allowed_paths:
  - 'docs/**'
max_repair_rounds: 1
---

# Objective

Plan a short synthetic page, docs/orchestrator-planning-sample-output.md, that explains in three
sentences what the offline orchestrator demo shows.

# Background

Synthetic sample task for the ADR-0014 Phase 2 planning probe. It holds no personal data, no
credential and no repository content beyond its own text. Only a plan is requested: no file is
changed, no worktree is created and no Claude Code child runs.

# Acceptance criteria

- [ ] The plan changes only docs/orchestrator-planning-sample-output.md.
- [ ] The plan has at most three steps.

# Constraints

Change only paths under docs/. Mark behaviour_change false.

# Human decisions

The maintainer reviews the plan with show-plan and decides whether to approve it.
