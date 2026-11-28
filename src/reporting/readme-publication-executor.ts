/**
 * README health publication executor (ADR-0013, Phase C5E-2). DISABLED.
 *
 *   runPublication(request, deps) -> Promise<PublicationResult>
 *
 * Credential model: option A, the workflow `GITHUB_TOKEN`. This module is
 * not wired into any workflow or entry script, no job holds a write
 * permission, and it performs no write unless the caller passes
 * `activation: 'enabled'`. With any other value it reads, evaluates and
 * plans, then returns `disabled` with the planned step kinds.
 *
 * Order of work:
 *
 * 1. Read the `main` tip and its README (bounded, strict UTF-8).
 * 2. Recompute the evidence and proposal through the injected evaluator
 *    (`createEvaluator`: the existing C5B dry run over the `main` README),
 *    then re-validate its report independently: the strict report parser,
 *    the requested run and attempt, a validated source SHA and a metric
 *    digest in the proposed section.
 * 3. Read the automation branch, its complete history against `main`
 *    (`main...branch`, a linear first-parent chain from the merge base,
 *    files of every refresh commit), its README and the merge-base README,
 *    every pull request for the branch, and — when an open PR's marker
 *    names an older head — validated continuity from that head.
 * 4. Hand that state to the accepted C5E-1 planner, which reconstructs the
 *    expected README from the CURRENT main README (only the marked section
 *    replaced, so badges and all other bytes are preserved) and compares the
 *    published section with the freshly rendered one — not with its digest
 *    comment alone.
 * 5. Execute only the planner's step kinds, with these limits:
 *    - Any plan that needs a merge of `main` stops with
 *      `maintenance-required` before writing; no merge is ever made.
 *    - Content already on an unmerged branch that a write builds on is
 *      re-verified first: the branch section must equal a section freshly
 *      rendered from evidence for its RECORDED source (`renderSource`),
 *      ignoring only `Prepared`; unverifiable evidence stops.
 *    - Before EVERY write, `main`, the branch head, the candidate's newest
 *      attempt and the open PR (number, state, head SHA, head and base
 *      branch, exact body) are re-read; any change or read failure stops.
 *      Expected state advances only after a validated write of our own.
 *    - Commits are created against the expected parent; the created tree
 *      must equal the parent's tree except `README.md` (whose blob id is
 *      recomputed locally), and the created commit must have exactly that
 *      tree, parent, message and the expected identity, signed by GitHub,
 *      before the branch is moved by a NON-force update.
 *    - A definite rejection stops. An ambiguous response (timeout, 5xx,
 *      malformed success) is never retried: the state is re-read, the
 *      observation (`applied`, `not-applied`, `unknown`) is reported, and
 *      the run stops. The next run reconciles through the planner's
 *      idempotent cases (already published, PR missing after a commit,
 *      continuity-based PR-body repair).
 *
 * Trusted-writer assumption. Author and committer names, trailers, the PR
 * marker and GitHub's signature flag are consistency indicators, not proof
 * of exclusive ownership: with `GITHUB_TOKEN` every workflow in this
 * repository writes as the same `github-actions[bot]`, and GitHub offers no
 * branch rule restricting updates to that identity. Anyone with write access
 * (the maintainer, or a workflow or App granted it) can therefore write the
 * automation branch. What IS checked independently of identity: the branch
 * tree differs from its merge base only in `README.md`, the README outside
 * the markers equals the merge base's, the section matches an independent
 * re-render for the same source, history is linear and automation-shaped,
 * and nothing moved since the last recorded head without validated
 * continuity. A forger who writes exactly the bytes the automation would
 * write is harmless; misuse by a writer is a maintainer trust assumption,
 * bounded by the reviewed PR, required CI and `main` protection.
 *
 * Free of `@/` imports so Node's type-stripping test runner can load it
 * directly (ADR-0002).
 */
import { createHash } from 'node:crypto';

import { locateSection, parseMetricsDigest, renderReadmeSection } from './readme-health.ts';
import { evidenceProblems, type Ancestry } from './refresh-decision.ts';
import {
  parseDryRunReport,
  runReadmeDryRun,
  serializeDryRunReport,
  type DryRunReport,
} from './readme-dry-run.ts';
import {
  EVIDENCE_POLICIES,
  collectHealthEvidence,
  type EvidencePolicies,
  type HealthEvidenceTransport,
} from './health-evidence.ts';
import {
  AUTOMATION_BRANCH,
  AUTOMATION_IDENTITY,
  BASE_BRANCH,
  README_PATH,
  parsePrMarker,
  parseSourceTrailer,
  planPublication,
  prMarker,
  type BranchCommit,
  type BranchState,
  type PlanReason,
  type PlanStep,
  type PublicationPlan,
  type PublicationSource,
  type PullState,
} from './readme-publication.ts';
import type {
  ComparedCommit,
  CommitComparison,
  PublicationReads,
  PublicationWrites,
  TreeEntry,
} from './readme-publication-transport.ts';

/* ------------------------------------------------------------------ *
 * Contract
 * ------------------------------------------------------------------ */

export const EXECUTOR_REASONS = [
  'publication-disabled',
  'evaluation-invalid',
  'state-unavailable',
  'branch-history-not-linear',
  'branch-commit-unverified',
  'recorded-source-unverifiable',
  'recorded-section-mismatch',
  'maintenance-required',
  'state-changed-before-write',
  'candidate-attempt-superseded',
  'plan-not-executable',
  'created-object-unexpected',
  'write-rejected',
  'write-outcome-unknown',
  'post-write-state-mismatch',
] as const;
export type ExecutorReason = (typeof EXECUTOR_REASONS)[number];

export type StepKind = PlanStep['kind'];

export interface PublicationRequest {
  readonly runId: number;
  readonly runAttempt: number;
  /** `YYYY-MM-DD` shown in the section; no clock is read. */
  readonly preparedOn: string;
  /** The explicit switch. Anything other than `enabled` performs no write. */
  readonly activation: 'enabled' | 'disabled';
}

export interface EvaluationRequest {
  readonly runId: number;
  readonly runAttempt: number;
  readonly preparedOn: string;
  /** README.md at the `main` tip that was just read. */
  readonly mainReadme: string;
}

export type Evaluate = (request: EvaluationRequest) => Promise<DryRunReport>;

/**
 * Re-renders the section for a source ALREADY published on the branch from
 * freshly validated evidence, or `null` when that evidence cannot be
 * verified (expired, superseded, mismatched or unavailable).
 */
export type RenderSource = (
  source: PublicationSource,
  preparedOn: string,
) => Promise<string | null>;

export interface PublicationDeps {
  readonly reads: PublicationReads;
  readonly writes: PublicationWrites;
  readonly evaluate: Evaluate;
  readonly renderSource: RenderSource;
  /** `owner/name`. */
  readonly repository: string;
}

export interface PublicationResult {
  readonly kind: 'readme-health-publication';
  readonly outcome: 'published' | 'no-op' | 'stopped' | 'disabled';
  readonly reasons: readonly (PlanReason | ExecutorReason)[];
  readonly candidate: {
    readonly runId: number;
    readonly runAttempt: number;
    readonly sourceSha: string | null;
  };
  readonly plannedSteps: readonly StepKind[];
  readonly completedSteps: readonly StepKind[];
  /** Set when a write's response was ambiguous: what a fresh read showed. */
  readonly reconciliation: {
    readonly step: StepKind;
    readonly observed: 'applied' | 'not-applied' | 'unknown';
  } | null;
}

const SHA = /^[0-9a-f]{40}$/;
const ZERO_SHA = '0'.repeat(40);
const ZERO_DIGEST = `sha256:${'0'.repeat(64)}`;

/** The pull-request body: fixed text, validated values and the marker. */
export function publicationBody(source: PublicationSource, head: string): string {
  return [
    'Automated README test automation health refresh (ADR-0013).',
    '',
    `- Source run: ${String(source.runId)}, attempt ${String(source.runAttempt)}`,
    `- Source commit: \`${source.sourceSha}\``,
    `- Metric digest: \`${source.metricsDigest}\``,
    '',
    'Only the marked section of `README.md` changes. Review the rendered section before merging.',
    'This pull request is written with the workflow `GITHUB_TOKEN`, so its CI runs wait for maintainer approval.',
    '',
    prMarker(source, head),
    '',
  ].join('\n');
}

/** Git's blob id of the README bytes, computed locally. */
export function gitBlobSha(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1')
    .update(`blob ${String(bytes.byteLength)}\u0000`)
    .update(bytes)
    .digest('hex');
}

/** The production evaluator: the C5B dry run over the README just read from `main`. */
export function createEvaluator(
  transport: HealthEvidenceTransport,
  policies?: EvidencePolicies,
): Evaluate {
  return (request) =>
    runReadmeDryRun(
      {
        runId: request.runId,
        runAttempt: request.runAttempt,
        readme: `${BASE_BRANCH}:${README_PATH}`,
        preparedOn: request.preparedOn,
      },
      {
        transport,
        ...(policies === undefined ? {} : { policies }),
        readReadme: (_path, maxBytes) =>
          Buffer.byteLength(request.mainReadme, 'utf8') > maxBytes
            ? { status: 'too-large' }
            : { status: 'ok', text: request.mainReadme },
      },
    );
}

/**
 * The production re-renderer: the C5B evidence reader for the recorded run
 * attempt, which must still be eligible, evaluate to complete matching
 * evidence for the recorded commit, and render to the recorded digest.
 */
export function createSourceRenderer(
  transport: HealthEvidenceTransport,
  policies: EvidencePolicies = EVIDENCE_POLICIES,
): RenderSource {
  return async (source, preparedOn) => {
    const evidence = await collectHealthEvidence(
      transport,
      { runId: source.runId, runAttempt: source.runAttempt },
      policies,
    );
    if (evidence.status !== 'evaluated') return null;
    if (evidence.candidate.headSha !== source.sourceSha) return null;
    if (evidenceProblems(evidence.evidence).length > 0) return null;
    if (
      evidence.verification.verdict !== 'VERIFIED_PASS' ||
      evidence.verification.summary !== 'SUMMARY_VERIFIED_ORIGIN' ||
      evidence.candidate.completedAt === null
    ) {
      return null;
    }
    const rendered = renderReadmeSection({
      repository: policies.refresh.repository,
      completedAt: evidence.candidate.completedAt,
      verdict: 'VERIFIED_PASS',
      summary: 'SUMMARY_VERIFIED_ORIGIN',
      verdictSource: 'local-operator',
      preparedOn,
      maintenance: 'reviewed-automation-pr',
      model: evidence.model,
    });
    if (!rendered.ok) return null;
    return parseMetricsDigest(rendered.section) === source.metricsDigest ? rendered.section : null;
  };
}

/**
 * Section text without its `Prepared` row, the only line a re-render may
 * change. Mirrors the C5E-1 planner's rule, which is not exported.
 */
function comparable(section: string): string {
  return section
    .split('\n')
    .filter((line) => !/^\| Prepared +\|/.test(line))
    .join('\n');
}

function sameSource(a: PublicationSource, b: PublicationSource): boolean {
  return (
    a.runId === b.runId &&
    a.runAttempt === b.runAttempt &&
    a.sourceSha === b.sourceSha &&
    a.metricsDigest === b.metricsDigest
  );
}

/* ------------------------------------------------------------------ *
 * Reading state
 * ------------------------------------------------------------------ */

class Stop extends Error {
  readonly reason: ExecutorReason;
  constructor(reason: ExecutorReason) {
    super(reason);
    this.reason = reason;
  }
}

function need<T>(r: { status: 'ok'; value: T } | { status: 'failed' }): T {
  if (r.status !== 'ok') throw new Stop('state-unavailable');
  return r.value;
}

/** Commits must form one first-parent chain from `from` to `to`. */
function linear(commits: readonly ComparedCommit[], from: string, to: string): boolean {
  let previous = from;
  for (const commit of commits) {
    if (commit.parents[0] !== previous) return false;
    previous = commit.sha;
  }
  return previous === to;
}

interface GatheredHistory {
  readonly commits: BranchCommit[];
  readonly verified: boolean;
  readonly complete: boolean;
}

async function history(
  reads: PublicationReads,
  comparison: CommitComparison,
  mainSha: string,
): Promise<GatheredHistory> {
  const commits: BranchCommit[] = [];
  let complete = comparison.complete;
  for (const c of comparison.commits) {
    let files: readonly string[] | null = null;
    let secondParentOnMain: boolean | null = null;
    if (c.parents.length === 1) {
      const listed = await reads.commitFiles(c.sha);
      files = listed.status === 'ok' && listed.value.complete ? listed.value.files : null;
      if (files === null) complete = false;
    } else if (c.parents.length === 2 && c.parents[1] !== undefined) {
      const a = await reads.ancestry(c.parents[1], mainSha);
      secondParentOnMain =
        a.status === 'ok'
          ? a.value.relation === 'head-is-ancestor' || a.value.relation === 'identical'
          : null;
    }
    commits.push({
      sha: c.sha,
      parents: c.parents,
      authorName: c.authorName,
      authorEmail: c.authorEmail,
      committerName: c.committerName,
      committerEmail: c.committerEmail,
      message: c.message,
      files,
      secondParentOnMain,
    });
  }
  return { commits, verified: comparison.commits.every((c) => c.verified), complete };
}

/** Relation of `candidate` to `other`, oriented to describe the candidate. */
async function relationTo(
  reads: PublicationReads,
  candidate: string,
  other: string,
): Promise<Ancestry> {
  if (candidate === other) return 'same';
  const a = await reads.ancestry(candidate, other);
  if (a.status !== 'ok') return 'unknown';
  switch (a.value.relation) {
    case 'identical':
      return 'same';
    case 'head-is-ancestor':
      return 'ancestor';
    case 'head-ahead':
      return 'descendant';
    case 'diverged':
      return 'diverged';
    default:
      return 'unknown';
  }
}

function latestSource(commits: readonly BranchCommit[]): PublicationSource | undefined {
  let latest: PublicationSource | undefined;
  for (const commit of commits) {
    if (commit.parents.length !== 1) continue;
    const s = parseSourceTrailer(commit.message);
    if (s !== undefined) latest = s;
  }
  return latest;
}

interface Observed {
  readonly mainSha: string;
  readonly branchSha: string | null;
  readonly open: readonly PullState[];
  readonly latestAttempt: number;
}

async function observe(reads: PublicationReads, runId: number): Promise<Observed> {
  const main = need(await reads.mainTip());
  const branch = need(await reads.branchTip());
  const pulls = need(await reads.listPulls()).pulls;
  const latest = need(await reads.latestAttempt(runId));
  if (!SHA.test(main) || (branch !== null && !SHA.test(branch))) {
    throw new Stop('state-unavailable');
  }
  return {
    mainSha: main,
    branchSha: branch,
    open: pulls.filter((p) => p.state === 'open'),
    latestAttempt: latest,
  };
}

/* ------------------------------------------------------------------ *
 * Executor
 * ------------------------------------------------------------------ */

interface Expected {
  mainSha: string;
  branchSha: string | null;
  /** Every field the revalidation compares; advanced only after our own validated write. */
  openPr: {
    number: number;
    headSha: string;
    headRef: string;
    baseRef: string;
    body: string;
  } | null;
}

export async function runPublication(
  request: PublicationRequest,
  deps: PublicationDeps,
): Promise<PublicationResult> {
  const { reads, writes } = deps;
  let candidateSha: string | null = null;
  let planned: StepKind[] = [];
  const completed: StepKind[] = [];
  let reconciliation: PublicationResult['reconciliation'] = null;

  const result = (
    outcome: PublicationResult['outcome'],
    reasons: readonly (PlanReason | ExecutorReason)[],
  ): PublicationResult => ({
    kind: 'readme-health-publication',
    outcome,
    reasons,
    candidate: { runId: request.runId, runAttempt: request.runAttempt, sourceSha: candidateSha },
    plannedSteps: planned,
    completedSteps: [...completed],
    reconciliation,
  });

  try {
    // 1. main and its README.
    const mainSha = need(await reads.mainTip());
    if (!SHA.test(mainSha)) throw new Stop('state-unavailable');
    const mainReadme = need(await reads.readme(mainSha));

    // 2. Evidence and proposal, re-validated independently of the evaluator.
    const report = await deps.evaluate({
      runId: request.runId,
      runAttempt: request.runAttempt,
      preparedOn: request.preparedOn,
      mainReadme,
    });
    const checked = parseDryRunReport(serializeDryRunReport(report));
    if (
      checked === undefined ||
      checked.candidate.runId !== request.runId ||
      checked.candidate.runAttempt !== request.runAttempt
    ) {
      throw new Stop('evaluation-invalid');
    }
    candidateSha = checked.candidate.sourceSha;
    const refresh = checked.action === 'refresh';
    const digest =
      checked.proposedSection === null ? undefined : parseMetricsDigest(checked.proposedSection);
    if (refresh && (candidateSha === null || digest === undefined)) {
      throw new Stop('evaluation-invalid');
    }
    const candidate: PublicationSource = {
      runId: request.runId,
      runAttempt: request.runAttempt,
      sourceSha: candidateSha ?? ZERO_SHA,
      metricsDigest: digest ?? ZERO_DIGEST,
    };

    // 3. Branch, history, README bytes and pull requests.
    const branchSha = need(await reads.branchTip());
    if (branchSha !== null && !SHA.test(branchSha)) throw new Stop('state-unavailable');
    const pulls = need(await reads.listPulls()).pulls;
    let branch: BranchState | null = null;
    let verified = true;
    if (branchSha !== null) {
      const cmp = need(await reads.compareCommits(mainSha, branchSha));
      // Oldest first, one first-parent chain from the merge base to the head.
      if (cmp.complete && !linear(cmp.commits, cmp.mergeBaseSha, branchSha)) {
        throw new Stop('branch-history-not-linear');
      }
      const h = await history(reads, cmp, mainSha);
      verified = h.verified;
      branch = {
        sha: branchSha,
        readme: need(await reads.readme(branchSha)),
        mergeBaseReadme: need(await reads.readme(cmp.mergeBaseSha)),
        relationToMain: cmp.status,
        complete: h.complete,
        commits: h.commits,
        changedFiles: cmp.complete ? cmp.files : null,
      };
    }

    // Continuity from the head recorded in an open PR's marker.
    let continuity: {
      from: string;
      to: string;
      complete: boolean;
      commits: BranchCommit[];
    } | null = null;
    const open = pulls.filter((p) => p.state === 'open');
    const marker =
      open.length === 1 && open[0] !== undefined ? parsePrMarker(open[0].body) : undefined;
    if (branch !== null && marker !== undefined && marker.head !== branch.sha) {
      const c = await reads.compareCommits(marker.head, branch.sha);
      if (
        c.status === 'ok' &&
        c.value.status === 'ahead' &&
        c.value.mergeBaseSha === marker.head &&
        linear(c.value.commits, marker.head, branch.sha)
      ) {
        const h = await history(reads, c.value, mainSha);
        verified = verified && h.verified;
        continuity = {
          from: marker.head,
          to: branch.sha,
          complete: h.complete,
          commits: h.commits,
        };
      }
    }

    // Ordering against the branch's latest recorded source.
    let candidateVsBranchSource: Ancestry | 'none' = 'none';
    const recorded = branch === null ? undefined : latestSource(branch.commits);
    if (refresh && recorded !== undefined) {
      candidateVsBranchSource = await relationTo(reads, candidate.sourceSha, recorded.sourceSha);
    }

    // 4. The accepted planner.
    const plan: PublicationPlan = planPublication({
      decision: { action: checked.action, reasons: checked.reasons },
      candidate,
      proposedSection: refresh ? checked.proposedSection : null,
      main: { sha: mainSha, readme: mainReadme },
      branch,
      pulls,
      candidateVsBranchSource,
      repository: deps.repository,
      continuity,
    });
    planned = plan.steps.map((s) => s.kind);

    if (plan.action === 'stop') return result('stopped', plan.reasons);
    // Consistency indicator only; see the trusted-writer assumption above.
    if (branch !== null && !verified) return result('stopped', ['branch-commit-unverified']);
    if (plan.action === 'no-op') {
      return result(
        'no-op',
        plan.reasons.includes('open-pr-behind-main')
          ? [...plan.reasons, 'maintenance-required']
          : plan.reasons,
      );
    }
    // Integrating main needs a merge: never automated in this phase.
    if (plan.steps.some((s) => s.kind === 'merge-main')) {
      return result('stopped', ['maintenance-required']);
    }
    // Content already on the branch that a write builds on (a newer commit on
    // top of it, or a PR-body repair pointing at it) is re-verified against
    // freshly rendered evidence for its recorded source. The digest comment
    // does not authenticate the Markdown around it.
    if (
      branch !== null &&
      recorded !== undefined &&
      (branch.relationToMain === 'ahead' || branch.relationToMain === 'diverged')
    ) {
      const fresh =
        refresh && sameSource(recorded, candidate)
          ? checked.proposedSection
          : await deps.renderSource(recorded, request.preparedOn);
      if (fresh === null) return result('stopped', ['recorded-source-unverifiable']);
      const published = locateSection(branch.readme);
      if (!published.ok || comparable(published.section) !== comparable(fresh)) {
        return result('stopped', ['recorded-section-mismatch']);
      }
    }
    if (request.activation !== 'enabled') return result('disabled', ['publication-disabled']);

    // 5. Execute, revalidating before every write.
    const expected: Expected = {
      mainSha: plan.expected.mainSha,
      branchSha: plan.expected.branchSha,
      openPr: null,
    };
    if (plan.expected.openPr !== null) {
      const number = plan.expected.openPr.number;
      const current = pulls.find((p) => p.number === number && p.state === 'open');
      if (current === undefined || current.headSha !== plan.expected.openPr.headSha) {
        throw new Stop('plan-not-executable');
      }
      expected.openPr = {
        number,
        headSha: current.headSha,
        headRef: current.headRef,
        baseRef: current.baseRef,
        body: current.body,
      };
    }
    const revalidate = async (): Promise<void> => {
      const now = await observe(reads, request.runId);
      if (now.latestAttempt !== request.runAttempt) throw new Stop('candidate-attempt-superseded');
      const openNow = now.open;
      const prOk =
        expected.openPr === null
          ? openNow.length === 0
          : openNow.length === 1 &&
            openNow[0]?.number === expected.openPr.number &&
            openNow[0].state === 'open' &&
            openNow[0].headSha === expected.openPr.headSha &&
            openNow[0].headRef === expected.openPr.headRef &&
            openNow[0].baseRef === expected.openPr.baseRef &&
            openNow[0].body === expected.openPr.body;
      if (now.mainSha !== expected.mainSha || now.branchSha !== expected.branchSha || !prOk) {
        throw new Stop('state-changed-before-write');
      }
    };
    const ambiguous = (step: StepKind, observed: 'applied' | 'not-applied' | 'unknown'): never => {
      reconciliation = { step, observed };
      throw new Stop('write-outcome-unknown');
    };
    const branchNow = async (): Promise<string | null | undefined> => {
      const r = await reads.branchTip();
      return r.status === 'ok' ? r.value : undefined;
    };
    const moveBranch = async (step: StepKind, from: string, to: string): Promise<void> => {
      await revalidate();
      const w = await writes.updateBranch(to);
      if (w.status === 'rejected') throw new Stop('write-rejected');
      if (w.status === 'unknown') {
        const now = await branchNow();
        ambiguous(step, now === to ? 'applied' : now === from ? 'not-applied' : 'unknown');
      }
      if (w.status === 'ok' && w.value !== to) throw new Stop('post-write-state-mismatch');
      expected.branchSha = to;
      if (expected.openPr !== null) expected.openPr.headSha = to;
    };

    for (const step of plan.steps) {
      switch (step.kind) {
        case 'create-branch': {
          if (expected.branchSha !== null || step.atMainSha !== expected.mainSha) {
            throw new Stop('plan-not-executable');
          }
          await revalidate();
          const w = await writes.createBranch(step.atMainSha);
          if (w.status === 'rejected') throw new Stop('write-rejected');
          if (w.status === 'unknown') {
            const now = await branchNow();
            ambiguous(
              step.kind,
              now === step.atMainSha ? 'applied' : now === null ? 'not-applied' : 'unknown',
            );
          }
          if (w.status === 'ok' && w.value !== step.atMainSha) {
            throw new Stop('post-write-state-mismatch');
          }
          expected.branchSha = step.atMainSha;
          break;
        }
        case 'fast-forward-branch': {
          if (step.fromSha !== expected.branchSha || step.toSha !== expected.mainSha) {
            throw new Stop('plan-not-executable');
          }
          await moveBranch(step.kind, step.fromSha, step.toSha);
          break;
        }
        case 'commit-section': {
          if (!('sha' in step.parent) || step.parent.sha !== expected.branchSha) {
            throw new Stop('plan-not-executable');
          }
          const parent = step.parent.sha;
          const baseTree = need(await reads.commitTree(parent));
          const baseEntries = need(await reads.tree(baseTree));
          const baseReadme = baseEntries.filter((e) => e.path === README_PATH);
          if (
            baseReadme.length !== 1 ||
            baseReadme[0]?.mode !== '100644' ||
            baseReadme[0].type !== 'blob'
          ) {
            throw new Stop('plan-not-executable');
          }

          await revalidate();
          const t = await writes.createTree(baseTree, step.readme);
          if (t.status === 'rejected') throw new Stop('write-rejected');
          // An unreferenced tree changes nothing visible; still never retried.
          if (t.status === 'unknown') ambiguous(step.kind, 'unknown');
          if (t.status !== 'ok' || !treeMatches(baseEntries, t.value.entries, step.readme)) {
            throw new Stop('created-object-unexpected');
          }

          await revalidate();
          const c = await writes.createCommit(step.message, t.value.sha, parent);
          if (c.status === 'rejected') throw new Stop('write-rejected');
          if (c.status === 'unknown') ambiguous(step.kind, 'unknown');
          if (
            c.status !== 'ok' ||
            c.value.tree !== t.value.sha ||
            c.value.parents.length !== 1 ||
            c.value.parents[0] !== parent ||
            c.value.message !== step.message ||
            c.value.authorName !== AUTOMATION_IDENTITY.name ||
            c.value.authorEmail !== AUTOMATION_IDENTITY.email ||
            c.value.committerName !== AUTOMATION_IDENTITY.name ||
            c.value.committerEmail !== AUTOMATION_IDENTITY.email ||
            !c.value.verified
          ) {
            // The commit exists but is unreferenced: the branch is not moved.
            throw new Stop('created-object-unexpected');
          }
          await moveBranch(step.kind, parent, c.value.sha);
          break;
        }
        case 'open-pr': {
          const head = expected.branchSha;
          if (expected.openPr !== null || head === null) throw new Stop('plan-not-executable');
          const body = publicationBody(step.bodyFor, head);
          await revalidate();
          const w = await writes.openPull(step.title, body);
          if (w.status === 'rejected') throw new Stop('write-rejected');
          if (w.status === 'unknown') {
            const r = await reads.listPulls();
            const openNow =
              r.status === 'ok' ? r.value.pulls.filter((p) => p.state === 'open') : [];
            ambiguous(
              step.kind,
              r.status !== 'ok'
                ? 'unknown'
                : openNow.length === 0
                  ? 'not-applied'
                  : openNow.length === 1 && openNow[0]?.body === body
                    ? 'applied'
                    : 'unknown',
            );
          }
          if (w.status !== 'ok' || !pullMatches(w.value, head, body)) {
            throw new Stop('post-write-state-mismatch');
          }
          expected.openPr = {
            number: w.value.number,
            headSha: w.value.headSha,
            headRef: w.value.headRef,
            baseRef: w.value.baseRef,
            body: w.value.body,
          };
          break;
        }
        case 'update-pr-body': {
          const head = expected.branchSha;
          if (expected.openPr?.number !== step.number || head === null) {
            throw new Stop('plan-not-executable');
          }
          const body = publicationBody(step.bodyFor, head);
          await revalidate();
          const w = await writes.updatePullBody(step.number, body);
          if (w.status === 'rejected') throw new Stop('write-rejected');
          if (w.status === 'unknown') {
            const r = await reads.listPulls();
            const found =
              r.status === 'ok' ? r.value.pulls.find((p) => p.number === step.number) : undefined;
            ambiguous(
              step.kind,
              found === undefined ? 'unknown' : found.body === body ? 'applied' : 'not-applied',
            );
          }
          if (
            w.status !== 'ok' ||
            w.value.number !== step.number ||
            !pullMatches(w.value, head, body)
          ) {
            throw new Stop('post-write-state-mismatch');
          }
          expected.openPr = { ...expected.openPr, body: w.value.body };
          break;
        }
        case 'merge-main':
          // Unreachable: refused above. Kept explicit so no merge path exists.
          throw new Stop('maintenance-required');
      }
      completed.push(step.kind);
    }
    return result('published', []);
  } catch (error) {
    if (error instanceof Stop) return result('stopped', [error.reason]);
    throw error;
  }
}

/** The new tree equals the base tree except `README.md`, whose blob id is recomputed locally. */
function treeMatches(
  base: readonly TreeEntry[],
  created: readonly TreeEntry[],
  readme: string,
): boolean {
  if (base.length !== created.length) return false;
  const byPath = new Map(created.map((e) => [e.path, e]));
  if (byPath.size !== created.length) return false;
  for (const entry of base) {
    const other = byPath.get(entry.path);
    if (other === undefined) return false;
    if (entry.path === README_PATH) {
      if (other.mode !== '100644' || other.type !== 'blob' || other.sha !== gitBlobSha(readme)) {
        return false;
      }
    } else if (other.mode !== entry.mode || other.type !== entry.type || other.sha !== entry.sha) {
      return false;
    }
  }
  return true;
}

function pullMatches(p: PullState, head: string, body: string): boolean {
  return (
    p.state === 'open' &&
    p.headRef === AUTOMATION_BRANCH &&
    p.baseRef === BASE_BRANCH &&
    p.headSha === head &&
    p.body === body
  );
}

/** One labelled JSON document of fixed codes, integers and validated SHAs. */
export function serializePublicationResult(result: PublicationResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}
