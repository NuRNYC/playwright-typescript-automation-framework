---
task_id: orchestrator-demo
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: high
allowed_paths:
  - 'docs/**'
max_repair_rounds: 1
---

# Objective

Add a short synthetic guide at docs/demo-guide.md for the offline orchestrator demo.

# Background

Sample task for the ADR-0014 Phase 1 offline demo (scripts/orchestrator-demo.ts). The demo copies
this note into a temporary fixture vault and never writes to it. No model, provider or network is
used: fake planner, implementer, verifier and reviewer clients stand in.

# Acceptance criteria

- [ ] docs/demo-guide.md exists in the fixture worktree.
- [ ] The run reaches ready_for_review after one approved high-risk round.

# Constraints

Change only paths under docs/.

# Human decisions

The plan and round 0 are approved by the reviewer running the demo.
