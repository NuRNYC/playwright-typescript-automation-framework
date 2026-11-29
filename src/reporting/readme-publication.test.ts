/**
 * Unit tests for the README health publication planner (ADR-0013 C5E-1).
 * Synthetic repository state only; nothing is read or written.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTOMATION_BRANCH,
  AUTOMATION_COMMITTER,
  AUTOMATION_IDENTITY,
  PLAN_REASONS,
  commitMessage,
  mergeMessage,
  parsePrMarker,
  parseSourceTrailer,
  planPublication,
  prMarker,
  type BranchCommit,
  type BranchState,
  type PlanStep,
  type PublicationInput,
  type PublicationPlan,
  type PublicationSource,
  type PullState,
} from './readme-publication.ts';
import { SECTION_END, SECTION_START } from './readme-health.ts';

const sha = (c: string): string => c.repeat(40).slice(0, 40);
const MAIN = sha('a');
const MAIN2 = sha('b');
const BRANCH = sha('c');
const BRANCH2 = sha('d');
const BASE = sha('e');
const digest = (c: string): string => `sha256:${c.repeat(64).slice(0, 64)}`;

function source(overrides: Partial<PublicationSource> = {}): PublicationSource {
  return {
    runId: 200,
    runAttempt: 1,
    sourceSha: sha('1'),
    metricsDigest: digest('1'),
    ...overrides,
  };
}

const BADGES =
  '[![Playwright UI Tests](https://example.invalid/badge.svg?branch=main&event=push)](https://example.invalid)\n[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6)](https://www.typescriptlang.org/)\n';

const REPO = 'NuRNYC/playwright-typescript-automation-framework';

/** A section carrying the source's run pin, a Prepared row and its digest line. */
function section(s: PublicationSource, prepared = '2026-11-28', extra = ''): string {
  return [
    '',
    '| Source    | Value |',
    '| --------- | ----- |',
    `| Commit    | \`${s.sourceSha}\` |`,
    `| CI run    | [${String(s.runId)}, attempt ${String(s.runAttempt)}](https://github.com/${REPO}/actions/runs/${String(s.runId)}/attempts/${String(s.runAttempt)}) (\`push\` to \`main\`) |`,
    '| Completed | 2026-11-28T16:00:29Z |',
    `| Prepared  | ${prepared} |`,
    '',
    `Snapshot of run ${String(s.runId)}.${extra}`,
    '',
    `<!-- test-health-metrics: ${s.metricsDigest} -->`,
    '',
    '',
  ].join('\n');
}

function readme(sectionText: string, intro = 'Intro text.\n'): string {
  return `# Title\n\n${BADGES}\n${intro}\n## Test Automation Health\n\n${SECTION_START}\n${sectionText}${SECTION_END}\n\n## Next\n\nTrailing bytes  \n`;
}

const OLD = source({ runId: 100, sourceSha: sha('0'), metricsDigest: digest('0') });

function refreshCommit(s: PublicationSource, parent: string, commitSha: string): BranchCommit {
  return {
    sha: commitSha,
    parents: [parent],
    authorName: AUTOMATION_IDENTITY.name,
    authorEmail: AUTOMATION_IDENTITY.email,
    committerName: AUTOMATION_COMMITTER.name,
    committerEmail: AUTOMATION_COMMITTER.email,
    message: commitMessage(s),
    files: ['README.md'],
    secondParentOnMain: null,
  };
}

function mergeCommit(mainSha: string, parent: string, commitSha: string): BranchCommit {
  return {
    ...refreshCommit(OLD, parent, commitSha),
    parents: [parent, mainSha],
    message: mergeMessage(mainSha),
    // A merge of main inherits any files main changed.
    files: ['README.md', 'src/reporting/verdict.ts', '.github/workflows/tests.yml'],
    secondParentOnMain: true,
  };
}

function branchState(overrides: Partial<BranchState> = {}): BranchState {
  return {
    sha: BRANCH,
    readme: readme(section(OLD)),
    mergeBaseReadme: readme(section(source({ runId: 50 }))),
    relationToMain: 'ahead',
    complete: true,
    commits: [refreshCommit(OLD, BASE, BRANCH)],
    changedFiles: ['README.md'],
    ...overrides,
  };
}

function pr(
  overrides: Partial<PullState> = {},
  s: PublicationSource = OLD,
  head = BRANCH,
): PullState {
  return {
    number: 7,
    state: 'open',
    merged: false,
    headRef: AUTOMATION_BRANCH,
    baseRef: 'main',
    headSha: head,
    body: `Automated README refresh.\n\n${prMarker(s, head)}\n`,
    ...overrides,
  };
}

function input(overrides: Partial<PublicationInput> = {}): PublicationInput {
  const candidate = overrides.candidate ?? source();
  return {
    decision: { action: 'refresh', reasons: ['test-affecting-change-since-snapshot'] },
    candidate,
    proposedSection: section(candidate),
    main: { sha: MAIN, readme: readme(section(source({ runId: 50 }))) },
    branch: null,
    pulls: [],
    candidateVsBranchSource: 'none',
    repository: REPO,
    ...overrides,
  };
}

function kinds(plan: PublicationPlan): string[] {
  return plan.steps.map((step) => step.kind);
}

function commitStep(plan: PublicationPlan): Extract<PlanStep, { kind: 'commit-section' }> {
  const step = plan.steps.find((s) => s.kind === 'commit-section');
  assert.ok(step && step.kind === 'commit-section');
  return step;
}

const ALLOWED_STEPS = new Set([
  'create-branch',
  'commit-section',
  'merge-main',
  'fast-forward-branch',
  'open-pr',
  'update-pr-body',
]);

/* ------------------------------------------------------------------ *
 * First publication and byte preservation
 * ------------------------------------------------------------------ */

test('first PR: branch at the main tip, one README commit, one PR', () => {
  const plan = planPublication(input());
  assert.equal(plan.action, 'write');
  assert.deepEqual(kinds(plan), ['create-branch', 'commit-section', 'open-pr']);
  assert.deepEqual(plan.steps[0], { kind: 'create-branch', atMainSha: MAIN });
  assert.deepEqual(commitStep(plan).parent, { sha: MAIN });
  assert.deepEqual(plan.expected, { mainSha: MAIN, branchSha: null, openPr: null });
  assert.equal(parseSourceTrailer(commitStep(plan).message)?.runId, 200);
});

test('every byte outside the marked section, including the badge row, is preserved', () => {
  const main = readme(section(source({ runId: 50 })), 'Intro with odd bytes \t ✓  end.\n');
  const plan = planPublication(input({ main: { sha: MAIN, readme: main } }));
  const written = commitStep(plan).readme;
  const cut = (text: string): [string, string] => {
    const start = text.indexOf(SECTION_START) + SECTION_START.length + 1;
    const end = text.indexOf(SECTION_END);
    return [text.slice(0, start), text.slice(end)];
  };
  assert.deepEqual(cut(written), cut(main));
  assert.ok(written.includes(BADGES));
  assert.ok(written.includes(section(source())));
});

/* ------------------------------------------------------------------ *
 * Decisions and repeated evaluation
 * ------------------------------------------------------------------ */

test('only a fresh refresh decision proposes writes', () => {
  for (const action of ['no-op', 'skip', 'blocked'] as const) {
    const plan = planPublication(input({ decision: { action, reasons: [] } }));
    assert.deepEqual(
      [plan.action, plan.reasons, plan.steps],
      ['no-op', ['decision-not-refresh'], []],
    );
  }
  assert.equal(planPublication(input({ proposedSection: null })).action, 'no-op');
});

test('repeated evaluation of the published source is a no-op', () => {
  const branch = branchState({
    commits: [refreshCommit(source(), BASE, BRANCH)],
    readme: readme(section(source(), '2026-11-20')),
  });
  const plan = planPublication(input({ branch, pulls: [pr({}, source())] }));
  assert.deepEqual([plan.action, plan.reasons], ['no-op', ['already-published']]);
});

test('identical regenerated content on a new branch is a no-op', () => {
  const candidate = source();
  const plan = planPublication(
    input({ main: { sha: MAIN, readme: readme(section(candidate)) }, candidate }),
  );
  assert.deepEqual([plan.action, plan.reasons], ['no-op', ['already-published']]);
});

/* ------------------------------------------------------------------ *
 * Newer and older evidence
 * ------------------------------------------------------------------ */

test('newer evidence appends one commit on the expected head and updates the body', () => {
  const plan = planPublication(
    input({ branch: branchState(), pulls: [pr()], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual(kinds(plan), ['commit-section', 'update-pr-body']);
  assert.deepEqual(commitStep(plan).parent, { sha: BRANCH });
  assert.deepEqual(plan.expected, {
    mainSha: MAIN,
    branchSha: BRANCH,
    openPr: { number: 7, headSha: BRANCH },
  });
});

test('older evidence never replaces newer evidence, whatever the run id', () => {
  for (const relation of ['ancestor', 'diverged'] as const) {
    const plan = planPublication(
      input({
        candidate: source({ runId: 999_999 }),
        branch: branchState(),
        pulls: [pr()],
        candidateVsBranchSource: relation,
      }),
    );
    assert.deepEqual([plan.action, plan.reasons], ['stop', ['older-than-branch']], relation);
  }
  // Same source commit: only a later attempt of it counts as newer.
  const sameSource = { sourceSha: OLD.sourceSha, runId: OLD.runId };
  const older = planPublication(
    input({
      candidate: source({ ...sameSource, runAttempt: 1, metricsDigest: digest('9') }),
      branch: branchState(),
      pulls: [pr()],
      candidateVsBranchSource: 'same',
    }),
  );
  assert.deepEqual(older.reasons, ['older-than-branch']);
  const later = planPublication(
    input({
      candidate: source({ ...sameSource, runAttempt: 2 }),
      branch: branchState(),
      pulls: [pr()],
      candidateVsBranchSource: 'same',
    }),
  );
  assert.equal(later.action, 'write');
  const unknown = planPublication(
    input({ branch: branchState(), pulls: [pr()], candidateVsBranchSource: 'unknown' }),
  );
  assert.deepEqual(unknown.reasons, ['branch-source-unknown']);
});

/* ------------------------------------------------------------------ *
 * Human edits and unrelated changes
 * ------------------------------------------------------------------ */

test('human edits and unrelated branch changes stop without overwriting', () => {
  const human = {
    ...refreshCommit(OLD, BASE, BRANCH),
    authorName: 'Someone',
    authorEmail: 'someone@example.invalid',
  };
  const extraFile = { ...refreshCommit(OLD, BASE, BRANCH), files: ['README.md', 'src/x.ts'] };
  const noTrailer = { ...refreshCommit(OLD, BASE, BRANCH), message: 'manual tweak\n' };
  const cases: [Partial<BranchState>, string][] = [
    [{ commits: [human] }, 'human-edit-detected'],
    [{ commits: [noTrailer] }, 'human-edit-detected'],
    [{ commits: [extraFile] }, 'unrelated-branch-change'],
    [{ changedFiles: ['README.md', 'package.json'] }, 'unrelated-branch-change'],
    [{ readme: readme(section(OLD), 'Edited intro.\n') }, 'readme-edited-outside-section'],
    [{ complete: false }, 'branch-history-unknown'],
    [{ changedFiles: null }, 'branch-history-unknown'],
    [{ commits: [{ ...refreshCommit(OLD, BASE, BRANCH), files: null }] }, 'branch-history-unknown'],
  ];
  for (const [overrides, reason] of cases) {
    const plan = planPublication(
      input({
        branch: branchState(overrides),
        pulls: [pr()],
        candidateVsBranchSource: 'descendant',
      }),
    );
    assert.deepEqual([plan.action, plan.reasons, plan.steps], ['stop', [reason], []], reason);
  }
});

test('an inherited main merge may touch any file; a refresh commit may not', () => {
  const commits = [refreshCommit(OLD, BASE, BRANCH2), mergeCommit(MAIN, BRANCH2, BRANCH)];
  const ok = planPublication(
    input({
      branch: branchState({ commits, relationToMain: 'ahead' }),
      pulls: [pr()],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.equal(ok.action, 'write');
  const forged = { ...mergeCommit(MAIN, BRANCH2, BRANCH), secondParentOnMain: false };
  const bad = planPublication(
    input({
      branch: branchState({ commits: [refreshCommit(OLD, BASE, BRANCH2), forged] }),
      pulls: [pr()],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(bad.reasons, ['human-edit-detected']);
  const wrongTrailer = { ...mergeCommit(MAIN, BRANCH2, BRANCH), message: mergeMessage(MAIN2) };
  const bad2 = planPublication(
    input({
      branch: branchState({ commits: [refreshCommit(OLD, BASE, BRANCH2), wrongTrailer] }),
      pulls: [pr()],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(bad2.reasons, ['human-edit-detected']);
});

/* ------------------------------------------------------------------ *
 * Conflicting advances and main integration
 * ------------------------------------------------------------------ */

test('a branch moved since the last automation write stops', () => {
  const moved = planPublication(
    input({
      branch: branchState(),
      pulls: [pr({}, OLD, BRANCH2)],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(moved.reasons, ['open-pr-head-mismatch']);
  const marker = pr({ body: prMarker(OLD, BRANCH2) });
  const stale = planPublication(
    input({ branch: branchState(), pulls: [marker], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual(stale.reasons, ['branch-moved-since-last-publication']);
  const noMarker = planPublication(
    input({
      branch: branchState(),
      pulls: [pr({ body: 'edited' })],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(noMarker.reasons, ['open-pr-marker-invalid']);
});

test('main advanced: merge main first, then commit on the merge result', () => {
  const plan = planPublication(
    input({
      main: { sha: MAIN2, readme: readme(section(source({ runId: 50 })), 'Main moved.\n') },
      branch: branchState({ relationToMain: 'diverged' }),
      pulls: [pr()],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(kinds(plan), ['merge-main', 'commit-section', 'update-pr-body']);
  assert.deepEqual(commitStep(plan).parent, { previous: 'previous-step' });
  assert.ok(commitStep(plan).readme.includes('Main moved.'), 'built from the CURRENT main README');
  assert.equal(plan.expected.mainSha, MAIN2);
});

test('a behind PR is reported on no-op and only integrated on explicit request', () => {
  const behind = { branch: branchState({ relationToMain: 'diverged' as const }), pulls: [pr()] };
  const noop = planPublication(input({ ...behind, decision: { action: 'no-op', reasons: [] } }));
  assert.deepEqual(
    [noop.action, noop.reasons, noop.steps],
    ['no-op', ['decision-not-refresh', 'open-pr-behind-main'], []],
  );
  const maintain = planPublication(
    input({ ...behind, decision: { action: 'no-op', reasons: [] }, maintenance: 'integrate-main' }),
  );
  assert.deepEqual(kinds(maintain), ['merge-main', 'update-pr-body']);
  const notApplicable = planPublication(
    input({ branch: branchState(), pulls: [pr()], maintenance: 'integrate-main' }),
  );
  assert.deepEqual(notApplicable.reasons, ['maintenance-not-applicable']);
});

/* ------------------------------------------------------------------ *
 * Merged and closed PRs
 * ------------------------------------------------------------------ */

test('a merged PR starts a fresh cycle by fast-forwarding the branch', () => {
  const merged = pr({ state: 'closed', merged: true });
  const plan = planPublication(
    input({
      main: { sha: MAIN2, readme: readme(section(OLD)) },
      branch: branchState({ relationToMain: 'behind' }),
      pulls: [merged],
      candidateVsBranchSource: 'descendant',
    }),
  );
  assert.deepEqual(kinds(plan), ['fast-forward-branch', 'commit-section', 'open-pr']);
  assert.deepEqual(plan.steps[0], { kind: 'fast-forward-branch', fromSha: BRANCH, toSha: MAIN2 });
  assert.deepEqual(commitStep(plan).parent, { sha: MAIN2 });
});

test('a manually closed PR is never reopened or replaced automatically', () => {
  const closed = pr({ state: 'closed', merged: false });
  const plan = planPublication(
    input({ branch: branchState(), pulls: [closed], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual([plan.action, plan.reasons], ['stop', ['refresh-pr-closed']]);
  assert.ok(!kinds(plan).includes('open-pr'));
});

/* ------------------------------------------------------------------ *
 * Partial API success and ambiguity
 * ------------------------------------------------------------------ */

test('partial success: an existing commit without a PR only opens the PR', () => {
  const branch = branchState({
    commits: [refreshCommit(source(), BASE, BRANCH)],
    readme: readme(section(source())),
  });
  const plan = planPublication(input({ branch }));
  assert.deepEqual(kinds(plan), ['open-pr']);
});

test('partial success: a branch at the main tip without commits gets the commit and PR', () => {
  const plan = planPublication(
    input({ branch: branchState({ sha: MAIN, relationToMain: 'identical', commits: [] }) }),
  );
  assert.deepEqual(kinds(plan), ['commit-section', 'open-pr']);
  assert.deepEqual(commitStep(plan).parent, { sha: MAIN });
});

test('ambiguous or inconsistent state stops', () => {
  const two = planPublication(input({ branch: branchState(), pulls: [pr(), pr({ number: 8 })] }));
  assert.deepEqual(two.reasons, ['multiple-open-prs']);
  const wrongBase = planPublication(input({ pulls: [pr({ baseRef: 'release' })] }));
  assert.deepEqual(wrongBase.reasons, ['pr-not-for-automation-branch']);
  const noBranch = planPublication(input({ pulls: [pr()] }));
  assert.deepEqual(noBranch.reasons, ['open-pr-without-branch']);
  const aheadNoSource = planPublication(
    input({ branch: branchState({ commits: [mergeCommit(MAIN, BASE, BRANCH)] }) }),
  );
  assert.deepEqual(aheadNoSource.reasons, ['branch-source-unknown']);
  const badSha = planPublication(input({ main: { sha: 'nope', readme: readme(section(OLD)) } }));
  assert.deepEqual(badSha.reasons, ['invalid-input']);
  const noMarkers = planPublication(input({ main: { sha: MAIN, readme: '# no markers\n' } }));
  assert.deepEqual(noMarkers.reasons, ['readme-markers-invalid']);
  const wrongDigest = planPublication(
    input({ proposedSection: section(source({ metricsDigest: digest('7') })) }),
  );
  assert.deepEqual(wrongDigest.reasons, ['invalid-input']);
});

/* ------------------------------------------------------------------ *
 * Structural guarantees
 * ------------------------------------------------------------------ */

test('plans only ever contain append-only step kinds and declared reasons', () => {
  const declared = new Set<string>(PLAN_REASONS);
  const samples = [
    input(),
    input({ branch: branchState(), pulls: [pr()], candidateVsBranchSource: 'descendant' }),
    input({
      branch: branchState({ relationToMain: 'diverged' }),
      pulls: [pr()],
      candidateVsBranchSource: 'descendant',
    }),
    input({
      branch: branchState({ relationToMain: 'behind' }),
      pulls: [pr({ state: 'closed', merged: true })],
      candidateVsBranchSource: 'descendant',
    }),
    input({
      branch: branchState({ relationToMain: 'diverged' }),
      pulls: [pr()],
      maintenance: 'integrate-main',
    }),
  ];
  for (const sample of samples) {
    const plan = planPublication(sample);
    for (const step of plan.steps) assert.ok(ALLOWED_STEPS.has(step.kind), step.kind);
    for (const reason of plan.reasons) assert.ok(declared.has(reason), reason);
    assert.ok(!JSON.stringify(plan).includes('"force"'));
  }
});

test('trailers and markers are parsed strictly; duplicates are rejected', () => {
  assert.deepEqual(parseSourceTrailer(commitMessage(OLD)), OLD);
  assert.equal(parseSourceTrailer(`${commitMessage(OLD)}\n${commitMessage(source())}`), undefined);
  assert.deepEqual(parsePrMarker(prMarker(OLD, BRANCH)), { source: OLD, head: BRANCH });
  assert.equal(parsePrMarker(`${prMarker(OLD, BRANCH)}\n${prMarker(OLD, BRANCH2)}`), undefined);
  assert.equal(parsePrMarker('no marker'), undefined);
});

/* ------------------------------------------------------------------ *
 * Published-state consistency (review fixes)
 * ------------------------------------------------------------------ */

test('a matching trailer with an altered section is not already published', () => {
  const branch = branchState({
    commits: [refreshCommit(source(), BASE, BRANCH)],
    readme: readme(section(source(), '2026-11-28', ' Edited by hand.')),
  });
  const plan = planPublication(input({ branch, pulls: [pr({}, source())] }));
  assert.deepEqual([plan.action, plan.reasons], ['stop', ['published-section-mismatch']]);
});

test('a section whose pin or digest disagrees with the latest trailer stops', () => {
  const otherPin = branchState({
    readme: readme(
      section(source({ runId: 101, metricsDigest: OLD.metricsDigest, sourceSha: OLD.sourceSha })),
    ),
  });
  const p1 = planPublication(
    input({ branch: otherPin, pulls: [pr()], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual(p1.reasons, ['published-state-inconsistent']);
  const otherDigest = branchState({
    readme: readme(section({ ...OLD, metricsDigest: digest('5') })),
  });
  const p2 = planPublication(
    input({ branch: otherDigest, pulls: [pr()], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual(p2.reasons, ['published-state-inconsistent']);
});

test('a PR marker whose source disagrees with the branch source stops', () => {
  const marker = pr({ body: prMarker(source({ runId: 150 }), BRANCH) });
  const plan = planPublication(
    input({ branch: branchState(), pulls: [marker], candidateVsBranchSource: 'descendant' }),
  );
  assert.deepEqual(plan.reasons, ['pr-marker-source-mismatch']);
});

/* ------------------------------------------------------------------ *
 * Lost-response recovery (review fixes)
 * ------------------------------------------------------------------ */

const H0 = sha('f');

test('lost body update after a refresh commit: repair the body, never re-commit', () => {
  const next = refreshCommit(source(), H0, BRANCH);
  const branch = branchState({
    commits: [refreshCommit(OLD, BASE, H0), next],
    readme: readme(section(source())),
  });
  const plan = planPublication(
    input({
      branch,
      pulls: [pr({}, OLD, H0)].map((p) => ({ ...p, headSha: BRANCH })),
      continuity: { from: H0, to: BRANCH, complete: true, commits: [next] },
    }),
  );
  assert.deepEqual(kinds(plan), ['update-pr-body']);
  assert.deepEqual(plan.steps[0], { kind: 'update-pr-body', number: 7, bodyFor: source() });
});

test('lost body update after main integration: repair the body with the unchanged source', () => {
  const merge = mergeCommit(MAIN, H0, BRANCH);
  const branch = branchState({ commits: [refreshCommit(OLD, BASE, H0), merge] });
  const plan = planPublication(
    input({
      branch,
      pulls: [{ ...pr({}, OLD, H0), headSha: BRANCH }],
      continuity: { from: H0, to: BRANCH, complete: true, commits: [merge] },
      decision: { action: 'no-op', reasons: [] },
    }),
  );
  assert.deepEqual(kinds(plan), ['update-pr-body']);
  assert.deepEqual(plan.steps[0], { kind: 'update-pr-body', number: 7, bodyFor: OLD });
});

test('missing or broken continuity, or intervening human edits, stop', () => {
  const next = refreshCommit(source(), H0, BRANCH);
  const base = {
    branch: branchState({
      commits: [refreshCommit(OLD, BASE, H0), next],
      readme: readme(section(source())),
    }),
    pulls: [{ ...pr({}, OLD, H0), headSha: BRANCH }],
  };
  const cases: [PublicationInput['continuity'], string][] = [
    [undefined, 'branch-moved-since-last-publication'],
    [null, 'branch-moved-since-last-publication'],
    [
      { from: H0, to: BRANCH, complete: false, commits: [next] },
      'branch-moved-since-last-publication',
    ],
    [
      { from: BASE, to: BRANCH, complete: true, commits: [next] },
      'branch-moved-since-last-publication',
    ],
    [{ from: H0, to: BRANCH, complete: true, commits: [] }, 'branch-moved-since-last-publication'],
  ];
  for (const [continuity, reason] of cases) {
    const plan = planPublication(input({ ...base, continuity }));
    assert.deepEqual(
      [plan.action, plan.reasons],
      ['stop', [reason]],
      JSON.stringify(continuity)?.slice(0, 60),
    );
  }
  // A human commit after the recorded head is refused, even with continuity.
  const human = {
    ...refreshCommit(source(), H0, BRANCH),
    authorName: 'Someone',
    authorEmail: 'x@example.invalid',
  };
  const edited = planPublication(
    input({
      branch: branchState({
        commits: [refreshCommit(OLD, BASE, H0), human],
        readme: readme(section(source())),
      }),
      pulls: base.pulls,
      continuity: { from: H0, to: BRANCH, complete: true, commits: [human] },
    }),
  );
  assert.deepEqual(edited.reasons, ['human-edit-detected']);
});

/* ------------------------------------------------------------------ *
 * C5E-4 commit contract: bot author, GitHub committer, no final LF
 * ------------------------------------------------------------------ */

test('automation history requires the bot author and the GitHub committer exactly', () => {
  const pulls = [pr({}, OLD)];
  const accepted = planPublication(
    input({ branch: branchState(), pulls, candidate: OLD, proposedSection: section(OLD) }),
  );
  assert.deepEqual([accepted.action, accepted.reasons], ['no-op', ['already-published']]);
  const variants: [string, Partial<BranchCommit>][] = [
    [
      'former bot committer',
      { committerName: AUTOMATION_IDENTITY.name, committerEmail: AUTOMATION_IDENTITY.email },
    ],
    ['committer name', { committerName: 'github' }],
    ['committer email', { committerEmail: 'web-flow@github.com' }],
    ['author name', { authorName: 'GitHub' }],
    ['author email', { authorEmail: 'noreply@github.com' }],
    [
      'author swapped with committer',
      {
        authorName: AUTOMATION_COMMITTER.name,
        authorEmail: AUTOMATION_COMMITTER.email,
        committerName: AUTOMATION_IDENTITY.name,
        committerEmail: AUTOMATION_IDENTITY.email,
      },
    ],
  ];
  for (const [name, change] of variants) {
    const branch = branchState({ commits: [{ ...refreshCommit(OLD, BASE, BRANCH), ...change }] });
    const plan = planPublication(
      input({ branch, pulls, candidate: OLD, proposedSection: section(OLD) }),
    );
    assert.deepEqual([plan.action, plan.reasons], ['stop', ['human-edit-detected']], name);
  }
});

test('generated messages carry no final LF; trailers still parse with or without one', () => {
  for (const message of [commitMessage(OLD), mergeMessage(MAIN)]) {
    assert.ok(!message.endsWith('\n'), message);
    assert.ok(!/\s$/.test(message));
  }
  assert.deepEqual(parseSourceTrailer(commitMessage(OLD)), OLD);
  assert.deepEqual(
    parseSourceTrailer(`${commitMessage(OLD)}\n`),
    OLD,
    'earlier history with a final LF',
  );
  // An altered trailer never parses; exact message equality is checked at creation.
  assert.equal(parseSourceTrailer(commitMessage(OLD).replace('run=100', 'run= 100')), undefined);
});
