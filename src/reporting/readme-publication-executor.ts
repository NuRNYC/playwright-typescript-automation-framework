/**
 * README health publication executor (ADR-0013, Phases C5E-2 and C5E-3).
 *
 *   runPublication(request, deps) -> Promise<PublicationResult>   routine refresh
 *   runMaintenance(request, deps) -> Promise<PublicationResult>   explicit integrate-main
 *
 * Credential model: option A, the workflow `GITHUB_TOKEN`. It performs no
 * write unless the caller passes `activation: 'enabled'`; with any other
 * value it reads, evaluates and plans, then returns `disabled` with the
 * planned step kinds. The entry script `scripts/readme-health-publish.ts`
 * and the manual-only workflow currently pass `disabled` with read-only
 * permissions (ADR-0013 section 11).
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
 *    (`main...branch`: duplicate-free, one first-parent chain ending at the
 *    exact head, whose first parent and every merge's second parent are
 *    verified reachable from the pinned `main` tip; files of every refresh
 *    commit), its README and the merge-base README, every pull request for
 *    the branch, and — when an open PR's marker names an older head that
 *    occurs in that validated history — continuity from that head.
 * 4. Hand that state to the accepted C5E-1 planner, which reconstructs the
 *    expected README from the CURRENT main README (only the marked section
 *    replaced, so badges and all other bytes are preserved) and compares the
 *    published section with the freshly rendered one — not with its digest
 *    comment alone.
 * 5. Execute only the planner's step kinds, with these limits:
 *    - Routine publication never merges: a plan that needs a merge of `main`
 *      stops with `maintenance-required`. Only `runMaintenance` builds the
 *      narrow three-way merge (ADR-0013 section 11): `main`'s section must
 *      equal the merge base's, the merged README is `main`'s with the
 *      verified branch section, the merged tree is `main`'s with only
 *      `README.md` replaced, and the commit has parents
 *      `[expected branch head, pinned main tip]`. `POST /merges` is never
 *      used.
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

import {
  locateSection,
  parseMetricsDigest,
  renderReadmeSection,
  replaceSection,
} from './readme-health.ts';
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
  AUTOMATION_COMMITTER,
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
  CreatedCommit,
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
  'branch-base-not-on-main',
  'branch-ancestry-unknown',
  'maintenance-conflict',
  'maintenance-readme-invalid',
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

/** Explicit integrate-main maintenance of the existing refresh PR. No candidate. */
export interface MaintenanceRequest {
  /** `YYYY-MM-DD` for re-rendering the recorded source; no clock is read. */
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

export type PublicationMode = 'publish' | 'integrate-main';

export interface PublicationResult {
  readonly kind: 'readme-health-publication';
  readonly mode: PublicationMode;
  readonly outcome: 'published' | 'no-op' | 'stopped' | 'disabled';
  readonly reasons: readonly (PlanReason | ExecutorReason)[];
  /** The evaluated candidate (publish) or the recorded source (maintenance); null when none. */
  readonly candidate: {
    readonly runId: number;
    readonly runAttempt: number;
    readonly sourceSha: string | null;
  } | null;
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

/**
 * The listed commits form one duplicate-free first-parent chain ending at
 * `head`: each commit's first parent is the previous listed commit. The
 * first commit's own first parent is returned for an explicit ancestry
 * check against `main`; it is never assumed to be on `main` merely because
 * it is unlisted. An empty list is valid only when the merge base is `head`.
 */
function firstParentChain(
  commits: readonly ComparedCommit[],
  mergeBase: string,
  head: string,
): { readonly ok: true; readonly base: string | null } | { readonly ok: false } {
  if (commits.length === 0) return mergeBase === head ? { ok: true, base: null } : { ok: false };
  const listed = new Set(commits.map((c) => c.sha));
  if (listed.size !== commits.length) return { ok: false };
  const first = commits[0];
  const base = first?.parents[0];
  if (first === undefined || base === undefined || listed.has(base)) return { ok: false };
  for (let i = 1; i < commits.length; i++) {
    if (commits[i]?.parents[0] !== commits[i - 1]?.sha) return { ok: false };
  }
  return commits[commits.length - 1]?.sha === head ? { ok: true, base } : { ok: false };
}

/** Whether `sha` is reachable from the pinned `main` tip; unknown ancestry stops. */
async function onMain(reads: PublicationReads, sha: string, mainSha: string): Promise<boolean> {
  const a = await reads.ancestry(sha, mainSha);
  if (a.status !== 'ok') throw new Stop('branch-ancestry-unknown');
  return a.value.relation === 'identical' || a.value.relation === 'head-is-ancestor';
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
      if (c.parents[0] === c.parents[1]) throw new Stop('branch-history-not-linear');
      // Checked against the pinned main tip; unknown ancestry stops.
      secondParentOnMain = await onMain(reads, c.parents[1], mainSha);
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

/** Routine publication of one evaluated candidate. Never merges `main`. */
export function runPublication(
  request: PublicationRequest,
  deps: PublicationDeps,
): Promise<PublicationResult> {
  return execute({ mode: 'publish', ...request }, deps);
}

/**
 * Explicit, operator-requested integrate-main maintenance of the existing
 * refresh PR (ADR-0013 section 11). Evaluates no new candidate; the recorded
 * source is re-verified instead. Never invoked by routine publication.
 */
export function runMaintenance(
  request: MaintenanceRequest,
  deps: PublicationDeps,
): Promise<PublicationResult> {
  return execute(
    { mode: 'integrate-main', preparedOn: request.preparedOn, activation: request.activation },
    deps,
  );
}

type InternalRequest =
  | ({ readonly mode: 'publish' } & PublicationRequest)
  | ({ readonly mode: 'integrate-main' } & MaintenanceRequest);

async function execute(
  request: InternalRequest,
  deps: PublicationDeps,
): Promise<PublicationResult> {
  const { reads, writes } = deps;
  let candidateSha: string | null = null;
  let resultCandidate: PublicationResult['candidate'] = null;
  let planned: StepKind[] = [];
  const completed: StepKind[] = [];
  let reconciliation: PublicationResult['reconciliation'] = null;

  const result = (
    outcome: PublicationResult['outcome'],
    reasons: readonly (PlanReason | ExecutorReason)[],
  ): PublicationResult => ({
    kind: 'readme-health-publication',
    mode: request.mode,
    outcome,
    reasons,
    candidate:
      request.mode === 'publish'
        ? { runId: request.runId, runAttempt: request.runAttempt, sourceSha: candidateSha }
        : resultCandidate,
    plannedSteps: planned,
    completedSteps: [...completed],
    reconciliation,
  });

  try {
    // 1. main and its README.
    const mainSha = need(await reads.mainTip());
    if (!SHA.test(mainSha)) throw new Stop('state-unavailable');
    const mainReadme = need(await reads.readme(mainSha));

    // 2. Evidence and proposal (publish only), re-validated independently of
    //    the evaluator. Maintenance evaluates no new candidate.
    let checked: DryRunReport | undefined;
    let digest: string | undefined;
    if (request.mode === 'publish') {
      const report = await deps.evaluate({
        runId: request.runId,
        runAttempt: request.runAttempt,
        preparedOn: request.preparedOn,
        mainReadme,
      });
      checked = parseDryRunReport(serializeDryRunReport(report));
      if (
        checked === undefined ||
        checked.candidate.runId !== request.runId ||
        checked.candidate.runAttempt !== request.runAttempt
      ) {
        throw new Stop('evaluation-invalid');
      }
      candidateSha = checked.candidate.sourceSha;
      digest =
        checked.proposedSection === null ? undefined : parseMetricsDigest(checked.proposedSection);
      if (checked.action === 'refresh' && (candidateSha === null || digest === undefined)) {
        throw new Stop('evaluation-invalid');
      }
    }
    const refresh = checked?.action === 'refresh';

    // 3. Branch, history, README bytes and pull requests.
    const branchSha = need(await reads.branchTip());
    if (branchSha !== null && !SHA.test(branchSha)) throw new Stop('state-unavailable');
    const pulls = need(await reads.listPulls()).pulls;
    let branch: BranchState | null = null;
    let verified = true;
    if (branchSha !== null) {
      const cmp = need(await reads.compareCommits(mainSha, branchSha));
      // Incomplete history reaches the planner as incomplete and stops there.
      if (cmp.complete) {
        const chain = firstParentChain(cmp.commits, cmp.mergeBaseSha, branchSha);
        if (!chain.ok) throw new Stop('branch-history-not-linear');
        if (chain.base !== null && !(await onMain(reads, chain.base, mainSha))) {
          throw new Stop('branch-base-not-on-main');
        }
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
    // Continuity comes only from the validated first-parent history; a
    // marker head outside it is never inferred (the planner then stops).
    if (branch?.complete === true && marker !== undefined && marker.head !== branch.sha) {
      const index = branch.commits.findIndex((c) => c.sha === marker.head);
      if (index !== -1) {
        continuity = {
          from: marker.head,
          to: branch.sha,
          complete: true,
          commits: branch.commits.slice(index + 1),
        };
      }
    }

    // Ordering against the branch's latest recorded source.
    let candidateVsBranchSource: Ancestry | 'none' = 'none';
    const recorded = branch === null ? undefined : latestSource(branch.commits);
    const candidate: PublicationSource =
      request.mode === 'publish'
        ? {
            runId: request.runId,
            runAttempt: request.runAttempt,
            sourceSha: candidateSha ?? ZERO_SHA,
            metricsDigest: digest ?? ZERO_DIGEST,
          }
        : (recorded ?? {
            runId: 1,
            runAttempt: 1,
            sourceSha: ZERO_SHA,
            metricsDigest: ZERO_DIGEST,
          });
    if (request.mode === 'integrate-main' && recorded !== undefined) {
      resultCandidate = {
        runId: recorded.runId,
        runAttempt: recorded.runAttempt,
        sourceSha: recorded.sourceSha,
      };
    }
    if (refresh && recorded !== undefined) {
      candidateVsBranchSource = await relationTo(reads, candidate.sourceSha, recorded.sourceSha);
    }

    // 4. The accepted planner.
    const plan: PublicationPlan = planPublication({
      decision:
        checked === undefined
          ? { action: 'no-op', reasons: [] }
          : { action: checked.action, reasons: checked.reasons },
      candidate,
      proposedSection: refresh ? (checked?.proposedSection ?? null) : null,
      ...(request.mode === 'integrate-main' ? { maintenance: 'integrate-main' as const } : {}),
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
    // Routine publication never merges main; only explicit maintenance does,
    // and maintenance executes nothing but its merge and body update.
    if (request.mode === 'publish' && plan.steps.some((s) => s.kind === 'merge-main')) {
      return result('stopped', ['maintenance-required']);
    }
    // Maintenance runs its merge plus body update, or (after a lost body
    // update) the planner's continuity-based body repair; nothing else.
    if (
      request.mode === 'integrate-main' &&
      !['merge-main,update-pr-body', 'update-pr-body'].includes(planned.join(','))
    ) {
      return result('stopped', ['plan-not-executable']);
    }
    // Conflicts and invalid README states are refused before any write, and
    // also while publication is disabled.
    if (request.mode === 'integrate-main' && branch !== null && planned[0] === 'merge-main') {
      mergedReadme(mainReadme, branch.mergeBaseReadme, branch.readme);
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
          ? (checked?.proposedSection ?? null)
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
    // The run whose newest attempt must not change: the candidate, or (for
    // maintenance) the recorded source.
    const attemptOf = request.mode === 'publish' ? request : candidate;
    const revalidate = async (): Promise<void> => {
      const now = await observe(reads, attemptOf.runId);
      if (now.latestAttempt !== attemptOf.runAttempt) {
        throw new Stop('candidate-attempt-superseded');
      }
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
            !createdAsExpected(c.value, t.value.sha, [parent], step.message)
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
        case 'merge-main': {
          // Only explicit maintenance reaches here; routine plans were refused above.
          if (request.mode !== 'integrate-main') throw new Stop('maintenance-required');
          if (
            branch === null ||
            step.branchSha !== branch.sha ||
            step.branchSha !== expected.branchSha ||
            step.mainSha !== expected.mainSha
          ) {
            throw new Stop('plan-not-executable');
          }
          const readme = mergedReadme(mainReadme, branch.mergeBaseReadme, branch.readme);
          const mainTree = need(await reads.commitTree(step.mainSha));
          const mainEntries = need(await reads.tree(mainTree));
          const mainReadmeEntry = mainEntries.filter((e) => e.path === README_PATH);
          if (
            mainReadmeEntry.length !== 1 ||
            mainReadmeEntry[0]?.mode !== '100644' ||
            mainReadmeEntry[0].type !== 'blob'
          ) {
            throw new Stop('maintenance-readme-invalid');
          }

          await revalidate();
          const t = await writes.createTree(mainTree, readme);
          if (t.status === 'rejected') throw new Stop('write-rejected');
          if (t.status === 'unknown') ambiguous(step.kind, 'unknown');
          if (t.status !== 'ok' || !treeMatches(mainEntries, t.value.entries, readme)) {
            throw new Stop('created-object-unexpected');
          }

          await revalidate();
          const parents = [step.branchSha, step.mainSha] as const;
          const c = await writes.createMergeCommit(step.message, t.value.sha, parents);
          if (c.status === 'rejected') throw new Stop('write-rejected');
          if (c.status === 'unknown') ambiguous(step.kind, 'unknown');
          if (
            c.status !== 'ok' ||
            !createdAsExpected(c.value, t.value.sha, parents, step.message)
          ) {
            // The merge commit exists but is unreferenced: the branch is not moved.
            throw new Stop('created-object-unexpected');
          }
          await moveBranch(step.kind, step.branchSha, c.value.sha);
          break;
        }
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

/** A created commit has exactly the tree, ordered parents, message and identity indicators. */
function createdAsExpected(
  c: CreatedCommit,
  tree: string,
  parents: readonly string[],
  message: string,
): boolean {
  return (
    c.tree === tree &&
    c.parents.length === parents.length &&
    c.parents.every((p, i) => p === parents[i]) &&
    c.message === message &&
    c.authorName === AUTOMATION_IDENTITY.name &&
    c.authorEmail === AUTOMATION_IDENTITY.email &&
    c.committerName === AUTOMATION_COMMITTER.name &&
    c.committerEmail === AUTOMATION_COMMITTER.email &&
    c.verified
  );
}

/**
 * The narrow three-way merge of the README: `main`'s section must equal the
 * merge base's byte for byte (otherwise `main` changed it too: a conflict),
 * and the result is `main`'s README with the branch's verified section.
 */
function mergedReadme(main: string, mergeBase: string, branch: string): string {
  const m = locateSection(main);
  const b = locateSection(mergeBase);
  const br = locateSection(branch);
  if (!m.ok || !b.ok || !br.ok) throw new Stop('maintenance-readme-invalid');
  if (m.section !== b.section) throw new Stop('maintenance-conflict');
  const merged = replaceSection(main, br.section);
  if (!merged.ok) throw new Stop('maintenance-readme-invalid');
  return merged.text;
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

/* ------------------------------------------------------------------ *
 * Object-only preflight (ADR-0013 section 12)
 * ------------------------------------------------------------------ */

export const PREFLIGHT_REASONS = [
  'preflight-disabled',
  'state-unavailable',
  'preflight-tree-mismatch',
  'preflight-parents-mismatch',
  /** The message differs only by trailing newlines (diagnostic; still a failure). */
  'preflight-message-trailing-newline-mismatch',
  /** Any other message difference. */
  'preflight-message-mismatch',
  'preflight-author-name-mismatch',
  'preflight-author-email-mismatch',
  'preflight-committer-name-mismatch',
  'preflight-committer-email-mismatch',
  'preflight-signature-unverified',
  'write-rejected',
  'write-outcome-unknown',
  'preflight-state-changed',
] as const;
export type PreflightReason = (typeof PREFLIGHT_REASONS)[number];

export const PREFLIGHT_OBJECT_STATES = [
  'not-attempted',
  'created-valid',
  'created-invalid',
  'rejected',
  'unknown',
] as const;
export type PreflightObjectState = (typeof PREFLIGHT_OBJECT_STATES)[number];

export interface PreflightResult {
  readonly kind: 'readme-health-preflight';
  readonly outcome: 'passed' | 'failed' | 'stopped' | 'disabled';
  readonly reasons: readonly PreflightReason[];
  /** The pinned `main` tip the objects were built on; null when unread. */
  readonly mainSha: string | null;
  readonly objects: {
    readonly tree: PreflightObjectState;
    readonly singleParent: PreflightObjectState;
    readonly twoParent: PreflightObjectState;
  };
  /**
   * The validated SHA of each commit object GitHub returned, valid or not,
   * so its recorded metadata can be inspected read-only; null when no valid
   * object SHA was returned. Unreferenced objects only.
   */
  readonly commits: {
    readonly singleParent: string | null;
    readonly twoParent: string | null;
  };
}

export interface PreflightRequest {
  /** The explicit switch. Anything other than `enabled` creates nothing. */
  readonly activation: 'enabled' | 'disabled';
}

export function preflightMessage(kind: 'single' | 'merge', mainSha: string): string {
  return `README health preflight: unreferenced ${kind === 'single' ? 'single-parent' : 'two-parent'} object\n\nReadme-Health-Preflight: kind=${kind} main=${mainSha}`;
}

/** Every ref and PR fact the preflight must leave untouched. */
async function snapshot(reads: PublicationReads): Promise<string> {
  const main = need(await reads.mainTip());
  const branch = need(await reads.branchTip());
  const pulls = need(await reads.listPulls()).pulls;
  return JSON.stringify({
    main,
    branch,
    pulls: pulls.map((p) => [p.number, p.state, p.merged, p.headRef, p.baseRef, p.headSha, p.body]),
  });
}

/** Which strict expectations a created commit fails; empty means valid. */
function commitProblems(
  c: CreatedCommit,
  tree: string,
  parents: readonly string[],
  message: string,
): PreflightReason[] {
  const problems: PreflightReason[] = [];
  if (c.tree !== tree) problems.push('preflight-tree-mismatch');
  if (c.parents.length !== parents.length || !c.parents.every((p, i) => p === parents[i])) {
    problems.push('preflight-parents-mismatch');
  }
  if (c.message !== message) {
    // Classification only: both kinds fail. No other whitespace is ignored.
    const bare = (text: string): string => text.replace(/\n+$/, '');
    problems.push(
      bare(c.message) === bare(message)
        ? 'preflight-message-trailing-newline-mismatch'
        : 'preflight-message-mismatch',
    );
  }
  if (c.authorName !== AUTOMATION_IDENTITY.name) problems.push('preflight-author-name-mismatch');
  if (c.authorEmail !== AUTOMATION_IDENTITY.email) problems.push('preflight-author-email-mismatch');
  if (c.committerName !== AUTOMATION_COMMITTER.name) {
    problems.push('preflight-committer-name-mismatch');
  }
  if (c.committerEmail !== AUTOMATION_COMMITTER.email) {
    problems.push('preflight-committer-email-mismatch');
  }
  if (!c.verified) problems.push('preflight-signature-unverified');
  return problems;
}

/**
 * Creates only unreferenced objects on the pinned `main` tip — a tree equal
 * to `main`'s, a single-parent commit and a two-parent commit — and
 * validates them with the same expectations as real publication. Never
 * creates or moves a ref, never opens or edits a pull request, never
 * retries. `createMergeCommit` is used here for an unreferenced object only.
 */
export async function runPreflight(
  request: PreflightRequest,
  deps: Pick<PublicationDeps, 'reads' | 'writes'>,
): Promise<PreflightResult> {
  const { reads, writes } = deps;
  let mainSha: string | null = null;
  const objects: {
    tree: PreflightObjectState;
    singleParent: PreflightObjectState;
    twoParent: PreflightObjectState;
  } = { tree: 'not-attempted', singleParent: 'not-attempted', twoParent: 'not-attempted' };
  const commits: { singleParent: string | null; twoParent: string | null } = {
    singleParent: null,
    twoParent: null,
  };
  const reasons: PreflightReason[] = [];
  const done = (outcome: PreflightResult['outcome']): PreflightResult => ({
    kind: 'readme-health-preflight',
    outcome,
    reasons: [...new Set(reasons)],
    mainSha,
    objects: { ...objects },
    commits: { ...commits },
  });

  try {
    const main = need(await reads.mainTip());
    if (!SHA.test(main)) throw new Stop('state-unavailable');
    mainSha = main;
    if (request.activation !== 'enabled') {
      reasons.push('preflight-disabled');
      return done('disabled');
    }
    const before = await snapshot(reads);
    const mainTree = need(await reads.commitTree(main));
    const entries = need(await reads.tree(mainTree));
    const readme = need(await reads.readme(main));
    const pinned = async (): Promise<void> => {
      if ((await snapshot(reads)) !== before) throw new Stop('state-changed-before-write');
    };

    // 1. Tree: main's own tree rebuilt from the unchanged README.
    await pinned();
    const t = await writes.createTree(mainTree, readme);
    if (t.status !== 'ok') {
      objects.tree = t.status;
      reasons.push(t.status === 'rejected' ? 'write-rejected' : 'write-outcome-unknown');
      return done('stopped');
    }
    const treeValid = t.value.sha === mainTree && treeMatches(entries, t.value.entries, readme);
    objects.tree = treeValid ? 'created-valid' : 'created-invalid';
    if (!treeValid) {
      reasons.push('preflight-tree-mismatch');
      return done('failed');
    }

    // 2. Single-parent commit on the main tip.
    await pinned();
    const singleMessage = preflightMessage('single', main);
    const single = await writes.createCommit(singleMessage, mainTree, main);
    if (single.status !== 'ok') {
      objects.singleParent = single.status;
      reasons.push(single.status === 'rejected' ? 'write-rejected' : 'write-outcome-unknown');
      return done('stopped');
    }
    commits.singleParent = SHA.test(single.value.sha) ? single.value.sha : null;
    const singleProblems = commitProblems(single.value, mainTree, [main], singleMessage);
    objects.singleParent = singleProblems.length === 0 ? 'created-valid' : 'created-invalid';
    reasons.push(...singleProblems);
    // Fail fast: an invalid single-parent commit ends the preflight; no
    // two-parent commit is attempted.
    if (singleProblems.length > 0) return done('failed');

    // 3. Two-parent commit: [that commit, main tip], as maintenance orders them.
    await pinned();
    const mergeMessage = preflightMessage('merge', main);
    const parents = [single.value.sha, main] as const;
    const merge = await writes.createMergeCommit(mergeMessage, mainTree, parents);
    if (merge.status !== 'ok') {
      objects.twoParent = merge.status;
      reasons.push(merge.status === 'rejected' ? 'write-rejected' : 'write-outcome-unknown');
      return done('stopped');
    }
    commits.twoParent = SHA.test(merge.value.sha) ? merge.value.sha : null;
    const mergeProblems = commitProblems(merge.value, mainTree, parents, mergeMessage);
    objects.twoParent = mergeProblems.length === 0 ? 'created-valid' : 'created-invalid';
    reasons.push(...mergeProblems);

    // 4. Nothing referenced anything: refs and PRs are exactly as before.
    if ((await snapshot(reads)) !== before) reasons.push('preflight-state-changed');
    return done(reasons.length === 0 ? 'passed' : 'failed');
  } catch (error) {
    if (error instanceof Stop) {
      reasons.push(
        error.reason === 'state-changed-before-write'
          ? 'preflight-state-changed'
          : 'state-unavailable',
      );
      return done('stopped');
    }
    throw error;
  }
}

export function serializePreflightResult(result: PreflightResult): string {
  return `${JSON.stringify(result, null, 2)}\n`;
}
