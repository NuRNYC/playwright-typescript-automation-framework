/**
 * README health refresh publication planner (ADR-0013, Phase C5E-1). Pure.
 *
 *   planPublication(input) -> PublicationPlan
 *
 * Given a FRESH refresh decision and a snapshot of live repository state
 * (gathered by a later integration phase), returns either a `stop`, a
 * `no-op`, or an ordered list of append-only write steps for the single
 * automation branch `automation/readme-test-health` and its one pull request
 * into `main`. Nothing here performs I/O; nothing here can write.
 *
 * Guarantees encoded in the plan (each step is still revalidated by the
 * executor immediately before it runs):
 *
 * - Writes are proposed only for a fresh `refresh` decision; every other
 *   decision is a `no-op`, except an explicitly requested main integration
 *   of an otherwise valid open PR (see `maintenance`).
 * - Append-only: a branch is created at the main tip, extended with new
 *   commits whose parent is the EXPECTED branch head, merged with main by a
 *   merge commit, or fast-forwarded. There is no force update, deletion,
 *   write to `main`, auto-merge or protection bypass step type at all.
 * - At most one open pull request; any ambiguity stops.
 * - The new README is the CURRENT main README with only the bytes between
 *   the markers replaced (`replaceSection`), so everything outside them —
 *   including the badge row — is preserved byte for byte.
 * - Source ordering uses the caller-computed ancestry relation and the
 *   attempt, never the run id alone; older evidence stops.
 * - Human edits and unrelated branch changes stop without overwriting.
 *
 * Ownership is NOT authenticated here. Author and committer strings, commit
 * trailers, pull-request markers and even GitHub-verified commit signatures
 * are each only consistency indicators, not proof that the automation alone
 * controls the branch: anyone able to push can reproduce strings and
 * trailers, and a verified signature identifies a signer, not exclusive
 * write access. How ownership is established live (which credential, which
 * branch protection, and whether a ruleset restricted to that identity is
 * available for it in this repository) is UNRESOLVED and belongs to the
 * integration phase, which must verify it before enabling writes. Until
 * then the planner refuses every state it cannot explain: the approved
 * baseline is the `head=` recorded in the open PR's marker by the last
 * automation write, and a different branch head stops unless the caller
 * supplies validated continuity (see `continuity`).
 *
 * The section's metric digest comment does not authenticate the Markdown
 * around it. Published state is accepted only when the latest refresh
 * trailer, the section's pin and digest and the PR marker agree, and a
 * section claimed to be already published must equal the freshly rendered
 * one for that source (ignoring only its `Prepared` row). The integration
 * phase must re-render from validated evidence; when that evidence is gone,
 * the published Markdown is unverified beyond these consistency checks.
 *
 * Checks across `main` and the automation branch are not one atomic
 * transaction: state may change between the read, each revalidation and
 * each write. The executor therefore re-reads the expected SHAs before every
 * step and creates commits against an expected parent followed by a NON-force
 * ref update, which GitHub rejects unless it is a fast-forward of the current
 * ref; a README blob SHA alone is not used as the concurrency guard. Required
 * CI and the `main` merge protections still apply to every pull request.
 *
 * Free of `@/` imports so Node's type-stripping test runner can load it
 * directly (ADR-0002).
 */
import {
  locateSection,
  parseMetricsDigest,
  parseSnapshotPin,
  replaceSection,
} from './readme-health.ts';
import type { RefreshAction, RefreshReason, Ancestry } from './refresh-decision.ts';

/* ------------------------------------------------------------------ *
 * Contract
 * ------------------------------------------------------------------ */

export const AUTOMATION_BRANCH = 'automation/readme-test-health';
export const BASE_BRANCH = 'main';
export const README_PATH = 'README.md';

/**
 * Expected AUTHOR of automation commits (consistency only). The committer is
 * `AUTOMATION_COMMITTER`: GitHub records itself as committer when it signs a
 * commit created through the API without author or committer fields
 * (ADR-0013 section 12, commit-contract amendment; observed in preflight run
 * 46216172504).
 */
export const AUTOMATION_IDENTITY = Object.freeze({
  name: 'github-actions[bot]',
  email: '41898282+github-actions[bot]@users.noreply.github.com',
});

/** Expected COMMITTER of automation commits (consistency only). */
export const AUTOMATION_COMMITTER = Object.freeze({
  name: 'GitHub',
  email: 'noreply@github.com',
});

export const PR_TITLE = 'docs: refresh README test automation health snapshot';

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const SOURCE_TRAILER =
  /^Readme-Health-Source: run=([1-9]\d{0,15}) attempt=([1-9]\d{0,3}) sha=([0-9a-f]{40}) metrics=(sha256:[0-9a-f]{64})$/;
const MERGE_TRAILER = /^Readme-Health-Merge: main=([0-9a-f]{40})$/;
const PR_MARKER =
  /<!-- readme-health-publication: run=([1-9]\d{0,15}) attempt=([1-9]\d{0,3}) sha=([0-9a-f]{40}) metrics=(sha256:[0-9a-f]{64}) head=([0-9a-f]{40}) -->/g;

/** The evidence a refresh commit carries. */
export interface PublicationSource {
  readonly runId: number;
  readonly runAttempt: number;
  readonly sourceSha: string;
  readonly metricsDigest: string;
}

export function sourceTrailer(source: PublicationSource): string {
  return `Readme-Health-Source: run=${String(source.runId)} attempt=${String(source.runAttempt)} sha=${source.sourceSha} metrics=${source.metricsDigest}`;
}

export function mergeTrailer(mainSha: string): string {
  return `Readme-Health-Merge: main=${mainSha}`;
}

/** The pull-request body marker: source of the last write and the branch head it produced. */
export function prMarker(source: PublicationSource, head: string): string {
  return `<!-- readme-health-publication: run=${String(source.runId)} attempt=${String(source.runAttempt)} sha=${source.sourceSha} metrics=${source.metricsDigest} head=${head} -->`;
}

function validSource(source: PublicationSource): boolean {
  return (
    Number.isSafeInteger(source.runId) &&
    source.runId >= 1 &&
    Number.isSafeInteger(source.runAttempt) &&
    source.runAttempt >= 1 &&
    SHA.test(source.sourceSha) &&
    DIGEST.test(source.metricsDigest)
  );
}

function trailerOf(message: string, pattern: RegExp): RegExpExecArray | undefined {
  const lines = message.trimEnd().split('\n');
  const matches = lines.map((line) => pattern.exec(line)).filter((m) => m !== null);
  return matches.length === 1 ? (matches[0] ?? undefined) : undefined;
}

export function parseSourceTrailer(message: string): PublicationSource | undefined {
  const m = trailerOf(message, SOURCE_TRAILER);
  if (m === undefined) return undefined;
  return {
    runId: Number(m[1]),
    runAttempt: Number(m[2]),
    sourceSha: m[3] ?? '',
    metricsDigest: m[4] ?? '',
  };
}

export function parsePrMarker(
  body: string,
): { readonly source: PublicationSource; readonly head: string } | undefined {
  const matches = [...body.matchAll(PR_MARKER)];
  if (matches.length !== 1) return undefined;
  const m = matches[0];
  if (m === undefined) return undefined;
  return {
    source: {
      runId: Number(m[1]),
      runAttempt: Number(m[2]),
      sourceSha: m[3] ?? '',
      metricsDigest: m[4] ?? '',
    },
    head: m[5] ?? '',
  };
}

/* ------------------------------------------------------------------ *
 * Live state (gathered by the integration phase)
 * ------------------------------------------------------------------ */

/** A commit unique to the automation branch (in `main...branch`, oldest first). */
export interface BranchCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
  /** Files changed against the FIRST parent; null when unknown or truncated. */
  readonly files: readonly string[] | null;
  /** For merges: whether the second parent is reachable from the current main tip. */
  readonly secondParentOnMain: boolean | null;
}

export interface BranchState {
  readonly sha: string;
  /** README at the branch head. */
  readonly readme: string;
  /** README at the merge base of main and the branch. */
  readonly mergeBaseReadme: string;
  /** `compare/main...branch` from the branch's point of view. */
  readonly relationToMain: 'identical' | 'ahead' | 'behind' | 'diverged';
  /** False when the comparison or any commit listing may be incomplete. */
  readonly complete: boolean;
  /** Commits unique to the branch, oldest first. */
  readonly commits: readonly BranchCommit[];
  /** Files changed in merge-base...branch (three-dot); null when unknown. */
  readonly changedFiles: readonly string[] | null;
}

export interface PullState {
  readonly number: number;
  readonly state: 'open' | 'closed';
  readonly merged: boolean;
  readonly headRef: string;
  readonly baseRef: string;
  readonly headSha: string;
  readonly body: string;
}

export interface PublicationInput {
  /** The FRESH decision for the candidate, from `decideRefresh` in this run. */
  readonly decision: { readonly action: RefreshAction; readonly reasons: readonly RefreshReason[] };
  readonly candidate: PublicationSource;
  /** Freshly rendered section for the candidate (reviewed-automation mode). */
  readonly proposedSection: string | null;
  readonly main: { readonly sha: string; readonly readme: string };
  /** Null when the automation branch does not exist. */
  readonly branch: BranchState | null;
  /** Every PR whose head is the automation branch, open or closed. */
  readonly pulls: readonly PullState[];
  /**
   * The candidate's source relative to the branch's latest recorded source
   * (from its newest refresh commit), computed by the caller; `none` when the
   * branch records no source.
   */
  readonly candidateVsBranchSource: Ancestry | 'none';
  /** An explicit operator request to integrate main into a behind open PR. */
  readonly maintenance?: 'integrate-main';
  /** `owner/name`, for reading the section's run pin. */
  readonly repository: string;
  /**
   * Validated continuity from the head recorded in the open PR's marker to
   * the current branch head: the caller proved `from` is an ancestor of `to`
   * and listed every commit in between (oldest first). Absent or incomplete
   * means unknown, and a moved head then stops.
   */
  readonly continuity?: {
    readonly from: string;
    readonly to: string;
    readonly complete: boolean;
    readonly commits: readonly BranchCommit[];
  } | null;
}

/* ------------------------------------------------------------------ *
 * Plan
 * ------------------------------------------------------------------ */

export type PlanStep =
  | { readonly kind: 'create-branch'; readonly atMainSha: string }
  /** Commit the README with `parent` as its only parent, then non-force update the ref. */
  | {
      readonly kind: 'commit-section';
      /** The expected parent; `previous-step` means the commit the previous step produced. */
      readonly parent: { readonly sha: string } | { readonly previous: 'previous-step' };
      readonly readme: string;
      readonly message: string;
    }
  /** Merge main into the branch (a merge commit with the branch head as first parent). */
  | {
      readonly kind: 'merge-main';
      readonly branchSha: string;
      readonly mainSha: string;
      readonly message: string;
    }
  /** Non-force ref update to a commit the branch is an ancestor of. */
  | { readonly kind: 'fast-forward-branch'; readonly fromSha: string; readonly toSha: string }
  | { readonly kind: 'open-pr'; readonly title: string; readonly bodyFor: PublicationSource }
  | {
      readonly kind: 'update-pr-body';
      readonly number: number;
      readonly bodyFor: PublicationSource;
    };

export const PLAN_REASONS = [
  // No-op
  'decision-not-refresh',
  'already-published',
  'open-pr-behind-main',
  // Stops
  'invalid-input',
  'readme-markers-invalid',
  'multiple-open-prs',
  'pr-not-for-automation-branch',
  'open-pr-without-branch',
  'open-pr-head-mismatch',
  'open-pr-marker-invalid',
  'branch-moved-since-last-publication',
  'published-state-inconsistent',
  'published-section-mismatch',
  'pr-marker-source-mismatch',
  'branch-history-unknown',
  'human-edit-detected',
  'unrelated-branch-change',
  'readme-edited-outside-section',
  'refresh-pr-closed',
  'older-than-branch',
  'branch-source-unknown',
  'maintenance-not-applicable',
] as const;
export type PlanReason = (typeof PLAN_REASONS)[number];

export interface PublicationPlan {
  readonly action: 'write' | 'no-op' | 'stop';
  readonly reasons: readonly PlanReason[];
  /** State the executor must find unchanged before every step. */
  readonly expected: {
    readonly mainSha: string;
    readonly branchSha: string | null;
    readonly openPr: { readonly number: number; readonly headSha: string } | null;
  };
  readonly steps: readonly PlanStep[];
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function outsideSection(readme: string): string | undefined {
  const located = locateSection(readme);
  return located.ok ? `${located.before}\u0000${located.after}` : undefined;
}

function isAutomationIdentity(commit: BranchCommit): boolean {
  return (
    commit.authorName === AUTOMATION_IDENTITY.name &&
    commit.authorEmail === AUTOMATION_IDENTITY.email &&
    commit.committerName === AUTOMATION_COMMITTER.name &&
    commit.committerEmail === AUTOMATION_COMMITTER.email
  );
}

type Classified =
  | { readonly kind: 'refresh'; readonly source: PublicationSource }
  | { readonly kind: 'merge-main' }
  | { readonly kind: 'foreign'; readonly reason: PlanReason };

/**
 * Inherited main commits never appear here: they are already on main and are
 * reached through the second parent of an automation merge commit. A merge
 * of main may therefore touch any file; a refresh commit only README.md.
 */
function classify(commit: BranchCommit): Classified {
  if (!SHA.test(commit.sha) || !commit.parents.every((p) => SHA.test(p))) {
    return { kind: 'foreign', reason: 'branch-history-unknown' };
  }
  if (!isAutomationIdentity(commit)) return { kind: 'foreign', reason: 'human-edit-detected' };
  if (commit.parents.length === 2) {
    const trailer = trailerOf(commit.message, MERGE_TRAILER);
    if (
      trailer === undefined ||
      trailer[1] !== commit.parents[1] ||
      commit.secondParentOnMain !== true
    ) {
      return { kind: 'foreign', reason: 'human-edit-detected' };
    }
    return { kind: 'merge-main' };
  }
  if (commit.parents.length !== 1) return { kind: 'foreign', reason: 'human-edit-detected' };
  const source = parseSourceTrailer(commit.message);
  if (source === undefined || !validSource(source)) {
    return { kind: 'foreign', reason: 'human-edit-detected' };
  }
  if (commit.files === null) return { kind: 'foreign', reason: 'branch-history-unknown' };
  if (commit.files.length !== 1 || commit.files[0] !== README_PATH) {
    return { kind: 'foreign', reason: 'unrelated-branch-change' };
  }
  return { kind: 'refresh', source };
}

function sectionOf(readme: string): string | undefined {
  const located = locateSection(readme);
  return located.ok ? located.section : undefined;
}

/** Section text without its `Prepared` row: the only part a re-render may change. */
function comparable(section: string): string {
  return section
    .split('\n')
    .filter((line) => !/^\| Prepared +\|/.test(line))
    .join('\n');
}

/** The section carries exactly the source's run pin and metric digest. */
function sectionMatchesSource(
  section: string,
  source: PublicationSource,
  repository: string,
): boolean {
  const pin = parseSnapshotPin(section, repository);
  return (
    parseMetricsDigest(section) === source.metricsDigest &&
    pin !== undefined &&
    pin.runId === source.runId &&
    pin.runAttempt === source.runAttempt &&
    pin.sourceSha === source.sourceSha
  );
}

function sameSource(a: PublicationSource, b: PublicationSource): boolean {
  return (
    a.runId === b.runId &&
    a.runAttempt === b.runAttempt &&
    a.sourceSha === b.sourceSha &&
    a.metricsDigest === b.metricsDigest
  );
}

/**
 * Commit messages carry no trailing LF: GitHub records API-created messages
 * without it, and they are compared exactly (ADR-0013 section 12). Trailer
 * parsing ignores a final newline, so earlier history parses the same.
 */
export function commitMessage(source: PublicationSource): string {
  return `${PR_TITLE}\n\nRegenerated from the verified evidence of run ${String(source.runId)}, attempt ${String(source.runAttempt)}.\n\n${sourceTrailer(source)}`;
}

export function mergeMessage(mainSha: string): string {
  return `Merge main into ${AUTOMATION_BRANCH}\n\n${mergeTrailer(mainSha)}`;
}

/* ------------------------------------------------------------------ *
 * Planner
 * ------------------------------------------------------------------ */

export function planPublication(input: PublicationInput): PublicationPlan {
  const openPulls = input.pulls.filter((p) => p.state === 'open');
  const open = openPulls[0];
  const expected = {
    mainSha: input.main.sha,
    branchSha: input.branch?.sha ?? null,
    openPr:
      openPulls.length === 1 && open !== undefined
        ? { number: open.number, headSha: open.headSha }
        : null,
  };
  const stop = (reason: PlanReason): PublicationPlan => ({
    action: 'stop',
    reasons: [reason],
    expected,
    steps: [],
  });
  const noop = (reasons: PlanReason[]): PublicationPlan => ({
    action: 'no-op',
    reasons,
    expected,
    steps: [],
  });
  const write = (steps: PlanStep[]): PublicationPlan => ({
    action: 'write',
    reasons: [],
    expected,
    steps,
  });

  // Input integrity.
  if (!SHA.test(input.main.sha) || (input.branch !== null && !SHA.test(input.branch.sha))) {
    return stop('invalid-input');
  }
  if (input.pulls.some((p) => p.headRef !== AUTOMATION_BRANCH || p.baseRef !== BASE_BRANCH)) {
    return stop('pr-not-for-automation-branch');
  }
  if (openPulls.length > 1) return stop('multiple-open-prs');
  if (outsideSection(input.main.readme) === undefined) return stop('readme-markers-invalid');

  // Ownership and history of an existing branch (before any decision branch).
  const branch = input.branch;
  let latestSource: PublicationSource | undefined;
  if (branch !== null) {
    if (!branch.complete || branch.changedFiles === null) return stop('branch-history-unknown');
    for (const commit of branch.commits) {
      const c = classify(commit);
      if (c.kind === 'foreign') return stop(c.reason);
      if (c.kind === 'refresh') latestSource = c.source;
    }
    // End state: only README.md differs from the merge base, and only inside the markers.
    if (branch.changedFiles.some((f) => f !== README_PATH)) return stop('unrelated-branch-change');
    const outsideBranch = outsideSection(branch.readme);
    const outsideBase = outsideSection(branch.mergeBaseReadme);
    if (outsideBranch === undefined || outsideBase === undefined || outsideBranch !== outsideBase) {
      return stop('readme-edited-outside-section');
    }
    // The published section must carry exactly the latest trailer's pin and digest.
    if (latestSource !== undefined) {
      const published = sectionOf(branch.readme);
      if (
        published === undefined ||
        !sectionMatchesSource(published, latestSource, input.repository)
      ) {
        return stop('published-state-inconsistent');
      }
    }
  }

  // Pull-request consistency.
  let repairBody = false;
  if (open !== undefined) {
    if (branch === null) return stop('open-pr-without-branch');
    if (open.headSha !== branch.sha) return stop('open-pr-head-mismatch');
    const marker = parsePrMarker(open.body);
    if (marker === undefined || !validSource(marker.source)) return stop('open-pr-marker-invalid');
    // The approved baseline: the head recorded by the last automation write.
    if (marker.head === branch.sha) {
      if (latestSource === undefined || !sameSource(marker.source, latestSource)) {
        return stop('pr-marker-source-mismatch');
      }
    } else {
      // A lost body update after a successful commit or merge can be repaired
      // only with validated continuity whose commits satisfy the contract.
      const c = input.continuity;
      if (
        c === undefined ||
        c === null ||
        !c.complete ||
        c.from !== marker.head ||
        c.to !== branch.sha
      ) {
        return stop('branch-moved-since-last-publication');
      }
      const ids = branch.commits.map((commit) => commit.sha);
      const fromIndex = ids.indexOf(marker.head);
      const after = fromIndex === -1 ? undefined : branch.commits.slice(fromIndex + 1);
      if (
        after === undefined ||
        c.commits.length === 0 ||
        c.commits.length !== after.length ||
        !c.commits.every((commit, k) => commit.sha === after[k]?.sha)
      ) {
        return stop('branch-moved-since-last-publication');
      }
      for (const commit of c.commits) {
        const k = classify(commit);
        if (k.kind === 'foreign') return stop(k.reason);
      }
      // The marker must name the source that was current at its recorded head.
      let sourceAtMarker: PublicationSource | undefined;
      for (const commit of branch.commits.slice(0, fromIndex + 1)) {
        const k = classify(commit);
        if (k.kind === 'refresh') sourceAtMarker = k.source;
      }
      if (sourceAtMarker === undefined || !sameSource(sourceAtMarker, marker.source)) {
        return stop('pr-marker-source-mismatch');
      }
      repairBody = true;
    }
  }
  const closedAtHead =
    branch !== null &&
    input.pulls.some((p) => p.state === 'closed' && !p.merged && p.headSha === branch.sha);
  const mergedAtHead =
    branch !== null &&
    input.pulls.some((p) => p.state === 'closed' && p.merged && p.headSha === branch.sha);

  // Repair a lost body update first; nothing else is written in the same plan.
  if (repairBody && open !== undefined && latestSource !== undefined) {
    return write([{ kind: 'update-pr-body', number: open.number, bodyFor: latestSource }]);
  }

  // Explicit maintenance: keep a behind open PR mergeable under strict checks.
  if (input.maintenance === 'integrate-main') {
    if (
      open === undefined ||
      branch === null ||
      branch.relationToMain !== 'diverged' ||
      latestSource === undefined
    ) {
      return stop('maintenance-not-applicable');
    }
    return write([
      {
        kind: 'merge-main',
        branchSha: branch.sha,
        mainSha: input.main.sha,
        message: mergeMessage(input.main.sha),
      },
      { kind: 'update-pr-body', number: open.number, bodyFor: latestSource },
    ]);
  }

  // Only a fresh refresh decision may propose writes.
  if (input.decision.action !== 'refresh' || input.proposedSection === null) {
    const reasons: PlanReason[] = ['decision-not-refresh'];
    // Never strand a PR silently: report it; integration needs an explicit operator request.
    if (open !== undefined && branch?.relationToMain === 'diverged')
      reasons.push('open-pr-behind-main');
    return noop(reasons);
  }
  if (!validSource(input.candidate)) return stop('invalid-input');
  if (parseMetricsDigest(input.proposedSection) !== input.candidate.metricsDigest)
    return stop('invalid-input');
  const replaced = replaceSection(input.main.readme, input.proposedSection);
  if (!replaced.ok) return stop('readme-markers-invalid');

  // Never reopen a manually closed PR; the maintainer decides.
  if (closedAtHead && open === undefined) return stop('refresh-pr-closed');

  // No branch yet: create it at the main tip, commit, open the PR.
  if (branch === null) {
    if (!replaced.changed) return noop(['already-published']);
    return write([
      { kind: 'create-branch', atMainSha: input.main.sha },
      {
        kind: 'commit-section',
        parent: { sha: input.main.sha },
        readme: replaced.text,
        message: commitMessage(input.candidate),
      },
      { kind: 'open-pr', title: PR_TITLE, bodyFor: input.candidate },
    ]);
  }

  // Ordering against what the branch already carries.
  if (latestSource !== undefined) {
    if (sameSource(latestSource, input.candidate)) {
      // A matching trailer alone is not enough: the published section must
      // equal the freshly rendered one for this source.
      const published = sectionOf(branch.readme);
      if (published === undefined || comparable(published) !== comparable(input.proposedSection)) {
        return stop('published-section-mismatch');
      }
      // Partial success: the commit exists; make sure a PR does too.
      if (open === undefined && !mergedAtHead) {
        return write([{ kind: 'open-pr', title: PR_TITLE, bodyFor: input.candidate }]);
      }
      return noop(['already-published']);
    }
    const relation = input.candidateVsBranchSource;
    if (relation === 'none' || relation === 'unknown') return stop('branch-source-unknown');
    if (relation === 'ancestor' || relation === 'diverged') return stop('older-than-branch');
    if (relation === 'same' && input.candidate.runAttempt <= latestSource.runAttempt) {
      return stop('older-than-branch');
    }
  }

  // A fully merged (or never-advanced) branch starts a fresh cycle from main.
  if (branch.relationToMain === 'behind' || branch.relationToMain === 'identical') {
    if (open !== undefined) return stop('open-pr-head-mismatch');
    if (!replaced.changed) return noop(['already-published']);
    const steps: PlanStep[] = [];
    if (branch.relationToMain === 'behind') {
      steps.push({ kind: 'fast-forward-branch', fromSha: branch.sha, toSha: input.main.sha });
    }
    steps.push(
      {
        kind: 'commit-section',
        parent: { sha: input.main.sha },
        readme: replaced.text,
        message: commitMessage(input.candidate),
      },
      { kind: 'open-pr', title: PR_TITLE, bodyFor: input.candidate },
    );
    return write(steps);
  }

  // Branch ahead of (or diverged from) main with automation commits only.
  // Without a recorded source this is not a state the automation produces.
  if (latestSource === undefined) return stop('branch-source-unknown');
  // Diverged without a PR (partial success behind main): integrate, then open.
  const steps: PlanStep[] = [];
  let parent: { readonly sha: string } | { readonly previous: 'previous-step' } = {
    sha: branch.sha,
  };
  if (branch.relationToMain === 'diverged') {
    steps.push({
      kind: 'merge-main',
      branchSha: branch.sha,
      mainSha: input.main.sha,
      message: mergeMessage(input.main.sha),
    });
    parent = { previous: 'previous-step' };
  }
  steps.push({
    kind: 'commit-section',
    parent,
    readme: replaced.text,
    message: commitMessage(input.candidate),
  });
  steps.push(
    open === undefined
      ? { kind: 'open-pr', title: PR_TITLE, bodyFor: input.candidate }
      : { kind: 'update-pr-body', number: open.number, bodyFor: input.candidate },
  );
  return write(steps);
}
