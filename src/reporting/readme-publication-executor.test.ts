/**
 * Unit tests for the README health publication executor (ADR-0013 C5E-2).
 *
 * Every test runs against an in-memory synthetic GitHub repository (commit
 * graph, trees, refs and pull requests) behind the injected read and write
 * transports. No network, no credentials, no real repository. Human edits
 * are synthetic fixture commits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  EXECUTOR_REASONS,
  gitBlobSha,
  publicationBody,
  runPublication,
  type Evaluate,
  type RenderSource,
  type PublicationRequest,
  type PublicationResult,
} from './readme-publication-executor.ts';
import type {
  CommitComparison,
  ComparedCommit,
  CreatedCommit,
  PublicationReads,
  PublicationWrites,
  TreeEntry,
  WriteOutcome,
} from './readme-publication-transport.ts';
import {
  AUTOMATION_BRANCH,
  AUTOMATION_IDENTITY,
  PLAN_REASONS,
  commitMessage,
  parsePrMarker,
  parseSourceTrailer,
  type PublicationSource,
  type PullState,
} from './readme-publication.ts';
import { SECTION_END, SECTION_START, locateSection, replaceSection } from './readme-health.ts';
import type { DryRunReport } from './readme-dry-run.ts';
import type { Retrieved } from './verdict.ts';

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

const REPO = 'example-owner/example-repo';
const HUMAN = { name: 'Example Maintainer', email: 'maintainer@example.invalid' };
const BOT = { name: AUTOMATION_IDENTITY.name, email: AUTOMATION_IDENTITY.email };
const BADGES =
  '[![Playwright UI Tests](https://example.invalid/badge.svg?branch=main&event=push)](https://example.invalid)\n[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6)](https://www.typescriptlang.org/)\n';

const digest = (c: string): string => `sha256:${c.repeat(64).slice(0, 64)}`;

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

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

function outside(text: string): string {
  const l = locateSection(text);
  assert.ok(l.ok);
  return `${l.before}\u0000${l.after}`;
}

/* ------------------------------------------------------------------ *
 * In-memory GitHub
 * ------------------------------------------------------------------ */

interface Person {
  readonly name: string;
  readonly email: string;
}
interface FakeCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly tree: string;
  readonly author: Person;
  readonly committer: Person;
  readonly message: string;
  readonly verified: boolean;
}

type WriteKind = keyof PublicationWrites;
type Fault = 'rejected' | 'lost-applied' | 'lost-not-applied';

class FakeGitHub {
  readonly blobs = new Map<string, string>();
  readonly trees = new Map<string, TreeEntry[]>();
  readonly commits = new Map<string, FakeCommit>();
  main: string;
  branch: string | null = null;
  pulls: PullState[] = [];
  latestAttempt = new Map<number, number>();
  readonly writeLog: WriteKind[] = [];
  /** Run just before a write is applied (after the executor revalidated). */
  readonly before = new Map<WriteKind, () => void>();
  readonly faults = new Map<WriteKind, Fault>();
  readonly failingReads = new Set<keyof PublicationReads>();
  commitIdentity: Person = BOT;
  signsCommits = true;
  compareComplete = true;
  private counter = 0;
  private nextPull = 7;

  constructor(mainReadme: string) {
    const root = this.commit(
      [],
      { 'README.md': mainReadme, 'src/app.ts': 'export {};\n' },
      HUMAN,
      'root',
    );
    this.main = root;
  }

  blob(text: string): string {
    const sha = gitBlobSha(text);
    this.blobs.set(sha, text);
    return sha;
  }

  mkTree(files: Readonly<Record<string, string>>): string {
    const entries = Object.keys(files)
      .sort()
      .map((path) => ({ path, mode: '100644', type: 'blob', sha: this.blob(files[path] ?? '') }));
    return this.storeTree(entries);
  }

  storeTree(entries: TreeEntry[]): string {
    const sha = sha1(`tree:${JSON.stringify(entries)}`);
    this.trees.set(sha, entries);
    return sha;
  }

  files(commitSha: string): Record<string, string> {
    const c = this.commits.get(commitSha);
    assert.ok(c);
    const out: Record<string, string> = {};
    for (const e of this.trees.get(c.tree) ?? []) out[e.path] = this.blobs.get(e.sha) ?? '';
    return out;
  }

  storeCommit(
    parents: readonly string[],
    tree: string,
    author: Person,
    message: string,
    verified: boolean,
    committer: Person = author,
  ): string {
    this.counter += 1;
    const sha = sha1(`commit:${String(this.counter)}:${tree}:${parents.join(',')}:${message}`);
    this.commits.set(sha, { sha, parents, tree, author, committer, message, verified });
    return sha;
  }

  commit(
    parents: readonly string[],
    files: Readonly<Record<string, string>>,
    author: Person,
    message: string,
    verified = true,
  ): string {
    return this.storeCommit(parents, this.mkTree(files), author, message, verified);
  }

  /** Synthetic commit on main changing the given files. */
  advanceMain(changes: Readonly<Record<string, string>>, message = 'feat: change'): string {
    this.main = this.commit([this.main], { ...this.files(this.main), ...changes }, HUMAN, message);
    return this.main;
  }

  /** Synthetic commit pushed straight to the automation branch. */
  pushToBranch(
    changes: Readonly<Record<string, string>>,
    author: Person = HUMAN,
    message = 'docs: tweak',
    verified = false,
  ): string {
    assert.ok(this.branch);
    const next = this.commit(
      [this.branch],
      { ...this.files(this.branch), ...changes },
      author,
      message,
      verified,
    );
    this.moveBranch(next);
    return next;
  }

  moveBranch(to: string): void {
    this.branch = to;
    for (const p of this.pulls) if (p.state === 'open') Object.assign(p, { headSha: to });
  }

  ancestors(sha: string): Set<string> {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length > 0) {
      const s = stack.pop();
      if (s === undefined || seen.has(s)) continue;
      seen.add(s);
      stack.push(...(this.commits.get(s)?.parents ?? []));
    }
    return seen;
  }

  private listed(sha: string): ComparedCommit {
    const c = this.commits.get(sha);
    assert.ok(c);
    return {
      sha,
      parents: c.parents,
      authorName: c.author.name,
      authorEmail: c.author.email,
      committerName: c.committer.name,
      committerEmail: c.committer.email,
      message: c.message,
      verified: c.verified,
    };
  }

  private diff(a: string, b: string): string[] {
    const fa = this.files(a);
    const fb = this.files(b);
    return [...new Set([...Object.keys(fa), ...Object.keys(fb)])]
      .filter((p) => fa[p] !== fb[p])
      .sort();
  }

  compare(base: string, head: string): CommitComparison {
    const ab = this.ancestors(base);
    const ah = this.ancestors(head);
    let status: CommitComparison['status'];
    if (base === head) status = 'identical';
    else if (ah.has(base)) status = 'ahead';
    else if (ab.has(head)) status = 'behind';
    else status = 'diverged';
    let mergeBase = base;
    if (status === 'behind') mergeBase = head;
    if (status === 'diverged') {
      const queue = [head];
      const seen = new Set<string>();
      while (queue.length > 0) {
        const s = queue.shift();
        if (s === undefined || seen.has(s)) continue;
        seen.add(s);
        if (ab.has(s)) {
          mergeBase = s;
          break;
        }
        queue.push(...(this.commits.get(s)?.parents ?? []));
      }
    }
    // Oldest first: parents before children.
    const order: string[] = [];
    const visited = new Set<string>();
    const visit = (s: string): void => {
      if (visited.has(s) || ab.has(s)) return;
      visited.add(s);
      for (const p of this.commits.get(s)?.parents ?? []) visit(p);
      order.push(s);
    };
    visit(head);
    return {
      status,
      mergeBaseSha: mergeBase,
      commits: order.map((s) => this.listed(s)),
      files: this.diff(mergeBase, head),
      complete: this.compareComplete,
    };
  }

  private gate<T>(name: keyof PublicationReads, value: () => T): Retrieved<T> {
    if (this.failingReads.has(name)) return { status: 'failed', reason: 'http-error' };
    return { status: 'ok', value: value() };
  }

  reads(): PublicationReads {
    const ok = <T>(name: keyof PublicationReads, value: () => T) =>
      Promise.resolve(this.gate(name, value));
    return {
      mainTip: () => ok('mainTip', () => this.main),
      branchTip: () => ok('branchTip', () => this.branch),
      readme: (sha) => ok('readme', () => this.files(sha)['README.md'] ?? ''),
      compareCommits: (base, head) => ok('compareCommits', () => this.compare(base, head)),
      commitFiles: (sha) =>
        ok('commitFiles', () => {
          const c = this.commits.get(sha);
          assert.ok(c?.parents[0]);
          return { files: this.diff(c.parents[0], sha), complete: true };
        }),
      commitTree: (sha) => ok('commitTree', () => this.commits.get(sha)?.tree ?? ''),
      tree: (sha) => ok('tree', () => [...(this.trees.get(sha) ?? [])]),
      ancestry: (evaluated, tip) =>
        ok('ancestry', () => {
          const relation: 'identical' | 'head-is-ancestor' | 'head-ahead' | 'diverged' =
            evaluated === tip
              ? 'identical'
              : this.ancestors(tip).has(evaluated)
                ? 'head-is-ancestor'
                : this.ancestors(evaluated).has(tip)
                  ? 'head-ahead'
                  : 'diverged';
          return { evaluatedSha: evaluated, mainTipSha: tip, relation };
        }),
      listPulls: () => ok('listPulls', () => ({ pulls: this.pulls.map((p) => ({ ...p })) })),
      latestAttempt: (runId) => ok('latestAttempt', () => this.latestAttempt.get(runId) ?? 1),
    };
  }

  private apply<T>(kind: WriteKind, run: () => WriteOutcome<T>): Promise<WriteOutcome<T>> {
    this.writeLog.push(kind);
    this.before.get(kind)?.();
    const fault = this.faults.get(kind);
    this.faults.delete(kind);
    if (fault === 'rejected') return Promise.resolve({ status: 'rejected' });
    if (fault === 'lost-not-applied') return Promise.resolve({ status: 'unknown' });
    const outcome = run();
    return Promise.resolve(fault === 'lost-applied' ? { status: 'unknown' } : outcome);
  }

  writes(): PublicationWrites {
    return {
      createBranch: (atSha) =>
        this.apply('createBranch', (): WriteOutcome<string> => {
          if (this.branch !== null) return { status: 'rejected' };
          this.branch = atSha;
          return { status: 'ok', value: atSha };
        }),
      createTree: (baseTree, text) =>
        this.apply('createTree', () => {
          const entries = (this.trees.get(baseTree) ?? []).map((e) =>
            e.path === 'README.md' ? { ...e, sha: this.blob(text) } : e,
          );
          return { status: 'ok', value: { sha: this.storeTree(entries), entries } };
        }),
      createCommit: (message, tree, parent) =>
        this.apply('createCommit', (): WriteOutcome<CreatedCommit> => {
          const sha = this.storeCommit(
            [parent],
            tree,
            this.commitIdentity,
            message,
            this.signsCommits,
          );
          return { status: 'ok', value: { ...this.listed(sha), tree } };
        }),
      updateBranch: (to) =>
        this.apply('updateBranch', (): WriteOutcome<string> => {
          // Non-force: only a fast-forward of the CURRENT ref is accepted.
          if (this.branch === null || !this.ancestors(to).has(this.branch)) {
            return { status: 'rejected' };
          }
          this.moveBranch(to);
          return { status: 'ok', value: to };
        }),
      openPull: (_title, body) =>
        this.apply('openPull', (): WriteOutcome<PullState> => {
          if (this.branch === null || this.pulls.some((p) => p.state === 'open')) {
            return { status: 'rejected' };
          }
          const p: PullState = {
            number: this.nextPull++,
            state: 'open',
            merged: false,
            headRef: AUTOMATION_BRANCH,
            baseRef: 'main',
            headSha: this.branch,
            body,
          };
          this.pulls.push(p);
          return { status: 'ok', value: { ...p } };
        }),
      updatePullBody: (number, body) =>
        this.apply('updatePullBody', (): WriteOutcome<PullState> => {
          const p = this.pulls.find((x) => x.number === number);
          if (p === undefined) return { status: 'rejected' };
          Object.assign(p, { body });
          return { status: 'ok', value: { ...p } };
        }),
    };
  }

  /** The maintainer merges the open PR with a merge commit (synthetic). */
  mergeOpenPull(): void {
    const p = this.pulls.find((x) => x.state === 'open');
    assert.ok(p && this.branch);
    this.main = this.storeCommit(
      [this.main, this.branch],
      this.commits.get(this.branch)?.tree ?? '',
      HUMAN,
      'Merge pull request',
      true,
    );
    Object.assign(p, { state: 'closed', merged: true });
  }
}

/* ------------------------------------------------------------------ *
 * Scenario helpers
 * ------------------------------------------------------------------ */

const SNAPSHOT = {
  runId: 50,
  runAttempt: 1,
  sourceSha: '5'.repeat(40),
  metricsDigest: digest('5'),
};

/** main: root -> m1 -> m2; candidates point at m1 (older) and m2 (newer). */
function world(): { gh: FakeGitHub; m1: string; m2: string; mainReadme: string } {
  const mainReadme = readme(section(SNAPSHOT));
  const gh = new FakeGitHub(mainReadme);
  const m1 = gh.advanceMain({ 'src/app.ts': 'export const a = 1;\n' });
  const m2 = gh.advanceMain({ 'src/app.ts': 'export const a = 2;\n' });
  return { gh, m1, m2, mainReadme };
}

function source(runId: number, sourceSha: string, runAttempt = 1): PublicationSource {
  return { runId, runAttempt, sourceSha, metricsDigest: digest(String(runId % 10)) };
}

function evaluator(
  s: PublicationSource,
  options: { action?: DryRunReport['action']; onCall?: () => void; seen?: string[] } = {},
): Evaluate {
  return (request) => {
    options.onCall?.();
    options.seen?.push(request.mainReadme);
    const refresh = (options.action ?? 'refresh') === 'refresh';
    return Promise.resolve({
      kind: 'readme-health-dry-run',
      dryRun: true,
      action: options.action ?? 'refresh',
      reasons: refresh ? ['test-affecting-change-since-snapshot'] : ['no-substantive-change'],
      candidate: { runId: request.runId, runAttempt: request.runAttempt, sourceSha: s.sourceSha },
      metrics: refresh ? 'different' : 'same',
      diagnostics: [],
      proposedSection: refresh ? section(s, request.preparedOn) : null,
    });
  };
}

/** Synthetic re-renderer: fresh evidence for every source unless listed as unavailable. */
function renderer(
  unavailable: readonly number[] = [],
  seen: PublicationSource[] = [],
): RenderSource {
  return (s, preparedOn) => {
    seen.push(s);
    return Promise.resolve(unavailable.includes(s.runId) ? null : section(s, preparedOn));
  };
}

function run(
  gh: FakeGitHub,
  s: PublicationSource,
  options: {
    activation?: PublicationRequest['activation'];
    evaluate?: Evaluate;
    renderSource?: RenderSource;
    reads?: PublicationReads;
  } = {},
): Promise<PublicationResult> {
  return runPublication(
    {
      runId: s.runId,
      runAttempt: s.runAttempt,
      preparedOn: '2026-11-28',
      activation: options.activation ?? 'enabled',
    },
    {
      reads: options.reads ?? gh.reads(),
      writes: gh.writes(),
      evaluate: options.evaluate ?? evaluator(s),
      renderSource: options.renderSource ?? renderer(),
      repository: REPO,
    },
  );
}

function branchReadme(gh: FakeGitHub): string {
  assert.ok(gh.branch);
  return gh.files(gh.branch)['README.md'] ?? '';
}

function openPull(gh: FakeGitHub): PullState {
  const open = gh.pulls.filter((p) => p.state === 'open');
  assert.equal(open.length, 1);
  assert.ok(open[0]);
  return open[0];
}

/* ------------------------------------------------------------------ *
 * Activation switch
 * ------------------------------------------------------------------ */

test('publication is disabled unless explicitly enabled: it plans but never writes', async () => {
  const { gh, m1 } = world();
  const r = await run(gh, source(200, m1), { activation: 'disabled' });
  assert.equal(r.outcome, 'disabled');
  assert.deepEqual(r.reasons, ['publication-disabled']);
  assert.deepEqual(r.plannedSteps, ['create-branch', 'commit-section', 'open-pr']);
  assert.deepEqual(r.completedSteps, []);
  assert.deepEqual(gh.writeLog, []);
  assert.equal(gh.branch, null);
});

/* ------------------------------------------------------------------ *
 * First publication, repeat, newer evidence
 * ------------------------------------------------------------------ */

test('first publication: branch at main, one README-only commit, one PR with the marker', async () => {
  const { gh, m1, mainReadme } = world();
  const mainBefore = gh.main;
  const s = source(200, m1);
  const seen: string[] = [];
  const r = await run(gh, s, { evaluate: evaluator(s, { seen }) });

  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.completedSteps, ['create-branch', 'commit-section', 'open-pr']);
  assert.deepEqual(gh.writeLog, [
    'createBranch',
    'createTree',
    'createCommit',
    'updateBranch',
    'openPull',
  ]);
  // The evaluator saw the README read from the main tip.
  assert.deepEqual(seen, [mainReadme]);
  assert.equal(gh.main, mainBefore, 'main is never written');

  assert.ok(gh.branch);
  const head = gh.commits.get(gh.branch);
  assert.ok(head);
  assert.deepEqual(head.parents, [mainBefore]);
  assert.deepEqual(head.author, BOT);
  assert.deepEqual(parseSourceTrailer(head.message), s);
  assert.equal(head.message, commitMessage(s));

  // Only README.md changed, only inside the markers; badges preserved byte for byte.
  const after = branchReadme(gh);
  const expected = replaceSection(mainReadme, section(s));
  assert.ok(expected.ok);
  assert.equal(after, expected.text);
  assert.equal(outside(after), outside(mainReadme));
  assert.ok(after.includes(BADGES));
  const filesBefore = gh.files(mainBefore);
  const filesAfter = gh.files(gh.branch);
  assert.deepEqual(Object.keys(filesAfter).sort(), Object.keys(filesBefore).sort());
  assert.equal(filesAfter['src/app.ts'], filesBefore['src/app.ts']);

  const pr = openPull(gh);
  assert.equal(pr.headSha, gh.branch);
  assert.equal(pr.body, publicationBody(s, gh.branch));
  assert.deepEqual(parsePrMarker(pr.body), { source: s, head: gh.branch });
});

test('repeat evaluation of the same evidence is a no-op with no writes', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  await run(gh, s);
  const writes = gh.writeLog.length;
  const head = gh.branch;
  const r = await run(gh, s);
  assert.equal(r.outcome, 'no-op');
  assert.deepEqual(r.reasons, ['already-published']);
  assert.equal(gh.writeLog.length, writes);
  assert.equal(gh.branch, head);
});

test('newer evidence appends one commit on the expected parent and updates the PR body', async () => {
  const { gh, m1, m2, mainReadme } = world();
  await run(gh, source(200, m1));
  const firstHead = gh.branch;
  const writes = gh.writeLog.length;
  const newer = source(201, m2);
  const r = await run(gh, newer);

  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.completedSteps, ['commit-section', 'update-pr-body']);
  assert.deepEqual(gh.writeLog.slice(writes), [
    'createTree',
    'createCommit',
    'updateBranch',
    'updatePullBody',
  ]);
  assert.ok(gh.branch);
  assert.deepEqual(gh.commits.get(gh.branch)?.parents, [firstHead]);
  const after = branchReadme(gh);
  assert.equal(outside(after), outside(mainReadme));
  const expected = replaceSection(mainReadme, section(newer));
  assert.ok(expected.ok);
  assert.equal(after, expected.text);
  const pr = openPull(gh);
  assert.deepEqual(parsePrMarker(pr.body), { source: newer, head: gh.branch });
  assert.equal(gh.pulls.length, 1);
});

test('older evidence after newer stops without writing', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(201, m2));
  const writes = gh.writeLog.length;
  const r = await run(gh, source(202, m1));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['older-than-branch']);
  assert.equal(gh.writeLog.length, writes);
});

test('after the maintainer merges, the branch fast-forwards to main and a new cycle opens', async () => {
  const { gh, m1 } = world();
  await run(gh, source(200, m1));
  gh.mergeOpenPull();
  const merged = gh.main;
  // A later main commit, then newer evidence for it.
  const m3 = gh.advanceMain({ 'src/app.ts': 'export const a = 3;\n' });
  const writes = gh.writeLog.length;
  const r = await run(gh, source(203, m3));
  assert.equal(r.outcome, 'published', JSON.stringify(r));
  assert.deepEqual(r.completedSteps, ['fast-forward-branch', 'commit-section', 'open-pr']);
  assert.deepEqual(gh.writeLog.slice(writes), [
    'updateBranch',
    'createTree',
    'createCommit',
    'updateBranch',
    'openPull',
  ]);
  assert.ok(gh.branch);
  assert.deepEqual(gh.commits.get(gh.branch)?.parents, [m3]);
  assert.ok(gh.ancestors(gh.branch).has(merged));
  assert.equal(gh.pulls.filter((p) => p.state === 'open').length, 1);
});

/* ------------------------------------------------------------------ *
 * Human edits (synthetic fixture commits)
 * ------------------------------------------------------------------ */

test('a human commit on the branch stops without overwriting it', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const human = gh.pushToBranch({ 'README.md': `${branchReadme(gh)}\nHand edit.\n` });
  const writes = gh.writeLog.length;
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['human-edit-detected']);
  assert.equal(gh.writeLog.length, writes);
  assert.equal(gh.branch, human);
});

test('a reverted human commit still stops: the revert does not remove it from history', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const original = branchReadme(gh);
  gh.pushToBranch({ 'README.md': `${original}\nHand edit.\n` });
  gh.pushToBranch({ 'README.md': original }, HUMAN, 'Revert "docs: tweak"');
  // The end state equals the automation's, but the history does not.
  assert.equal(branchReadme(gh), original);
  const writes = gh.writeLog.length;
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['human-edit-detected']);
  assert.equal(gh.writeLog.length, writes);
});

test('a human commit touching another file stops', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  gh.pushToBranch(
    { 'src/app.ts': 'export const hacked = true;\n' },
    BOT,
    commitMessage(source(200, m1)),
    true,
  );
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['unrelated-branch-change']);
});

test('an unsigned commit with the automation identity, adopted in the PR marker, stops', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  // A forged, automation-shaped commit and a matching hand-edited PR marker.
  const forged = source(201, m2);
  const text = replaceSection(branchReadme(gh), section(forged));
  assert.ok(text.ok);
  const head = gh.pushToBranch({ 'README.md': text.text }, BOT, commitMessage(forged), false);
  Object.assign(openPull(gh), { body: publicationBody(forged, head) });
  const writes = gh.writeLog.length;
  const r = await run(gh, forged);
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['branch-commit-unverified']);
  assert.equal(gh.writeLog.length, writes);
});

test('a published section altered in place is never treated as already published', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  await run(gh, s);
  // Rewritten under the automation identity: same pin and digest, different Markdown.
  const tampered = replaceSection(branchReadme(gh), section(s, '2026-11-28', ' Altered.'));
  assert.ok(tampered.ok);
  const head = gh.pushToBranch({ 'README.md': tampered.text }, BOT, commitMessage(s), true);
  Object.assign(openPull(gh), { body: publicationBody(s, head) });
  const r = await run(gh, s);
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['published-section-mismatch']);
});

/* ------------------------------------------------------------------ *
 * Changed or uncertain state
 * ------------------------------------------------------------------ */

test('main moving after planning stops before the first write', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  let calls = 0;
  const evaluate = evaluator(s, {
    onCall: () => {
      calls += 1;
    },
  });
  // Move main between the plan's read and the first revalidation.
  const reads = gh.reads();
  let mainReads = 0;
  const racing: PublicationReads = {
    ...reads,
    mainTip: () => {
      mainReads += 1;
      if (mainReads === 2) gh.advanceMain({ 'src/app.ts': 'export const raced = 1;\n' });
      return reads.mainTip();
    },
  };
  const r = await runPublication(
    { runId: 200, runAttempt: 1, preparedOn: '2026-11-28', activation: 'enabled' },
    { reads: racing, writes: gh.writes(), evaluate, renderSource: renderer(), repository: REPO },
  );
  assert.equal(calls, 1);
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['state-changed-before-write']);
  assert.deepEqual(gh.writeLog, []);
});

test('a change between two writes stops before the next write', async () => {
  const { gh, m1 } = world();
  gh.before.set('createTree', () => gh.advanceMain({ 'src/app.ts': 'export const raced = 2;\n' }));
  const r = await run(gh, source(200, m1));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['state-changed-before-write']);
  assert.deepEqual(r.completedSteps, ['create-branch']);
  // The tree was created, but no commit and no ref move followed.
  assert.deepEqual(gh.writeLog, ['createBranch', 'createTree']);
  assert.equal(gh.branch, gh.commits.get(gh.main)?.parents[0]);
});

test('a concurrent push after revalidation is refused by the non-force update and kept', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  let pushed = '';
  gh.before.set('updateBranch', () => {
    pushed = gh.pushToBranch({ 'README.md': `${branchReadme(gh)}\nRace.\n` });
  });
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['write-rejected']);
  assert.equal(gh.branch, pushed, 'the concurrent commit is not overwritten');
});

test('a newer attempt of the candidate run stops before any write', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  const r = await run(gh, s, {
    evaluate: evaluator(s, { onCall: () => gh.latestAttempt.set(200, 2) }),
  });
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['candidate-attempt-superseded']);
  assert.deepEqual(gh.writeLog, []);
});

test('unreadable state stops before planning', async () => {
  for (const name of ['listPulls', 'branchTip', 'readme', 'mainTip'] as const) {
    const { gh, m1 } = world();
    gh.failingReads.add(name);
    const r = await run(gh, source(200, m1));
    assert.equal(r.outcome, 'stopped', name);
    assert.deepEqual(r.reasons, ['state-unavailable'], name);
    assert.deepEqual(gh.writeLog, [], name);
  }
});

test('incomplete branch history stops', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  gh.compareComplete = false;
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['branch-history-unknown']);
});

test('an invalid or mismatched evaluation report stops before reading the branch', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  const wrongRun: Evaluate = async (request) => {
    const report = await evaluator(s)(request);
    return { ...report, candidate: { ...report.candidate, runId: 999 } };
  };
  const noDigest: Evaluate = async (request) => {
    const report = await evaluator(s)(request);
    return { ...report, proposedSection: 'no digest here\n' };
  };
  for (const evaluate of [wrongRun, noDigest]) {
    const r = await run(gh, s, { evaluate });
    assert.equal(r.outcome, 'stopped');
    assert.deepEqual(r.reasons, ['evaluation-invalid']);
  }
  assert.deepEqual(gh.writeLog, []);
});

test('a non-refresh evaluation is a no-op', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  const r = await run(gh, s, { evaluate: evaluator(s, { action: 'no-op' }) });
  assert.equal(r.outcome, 'no-op');
  assert.deepEqual(r.reasons, ['decision-not-refresh']);
  assert.deepEqual(gh.writeLog, []);
});

/* ------------------------------------------------------------------ *
 * Maintenance required
 * ------------------------------------------------------------------ */

test('a refresh that would need a merge of main stops with maintenance-required', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  gh.advanceMain({ 'src/app.ts': 'export const a = 9;\n' });
  const writes = gh.writeLog.length;
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['maintenance-required']);
  assert.deepEqual(r.plannedSteps, ['merge-main', 'commit-section', 'update-pr-body']);
  assert.equal(gh.writeLog.length, writes, 'no merge or any other write');
});

test('an open PR left behind main is reported as maintenance-required on a no-op', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  await run(gh, s);
  gh.advanceMain({ 'src/app.ts': 'export const a = 9;\n' });
  const r = await run(gh, s, { evaluate: evaluator(s, { action: 'no-op' }) });
  assert.equal(r.outcome, 'no-op');
  assert.deepEqual(r.reasons, [
    'decision-not-refresh',
    'open-pr-behind-main',
    'maintenance-required',
  ]);
});

/* ------------------------------------------------------------------ *
 * Partial success and lost responses
 * ------------------------------------------------------------------ */

test('partial success: a refused PR creation leaves the commit; the next run only opens the PR', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  gh.faults.set('openPull', 'rejected');
  const first = await run(gh, s);
  assert.equal(first.outcome, 'stopped');
  assert.deepEqual(first.reasons, ['write-rejected']);
  assert.deepEqual(first.completedSteps, ['create-branch', 'commit-section']);
  const head = gh.branch;

  const writes = gh.writeLog.length;
  const second = await run(gh, s);
  assert.equal(second.outcome, 'published');
  assert.deepEqual(second.completedSteps, ['open-pr']);
  assert.deepEqual(gh.writeLog.slice(writes), ['openPull']);
  assert.equal(gh.branch, head, 'no duplicate commit');
  assert.equal(openPull(gh).headSha, head);
});

test('a lost ref-update response is reconciled by reading, never retried', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  gh.faults.set('updateBranch', 'lost-applied');
  const first = await run(gh, s);
  assert.equal(first.outcome, 'stopped');
  assert.deepEqual(first.reasons, ['write-outcome-unknown']);
  assert.deepEqual(first.reconciliation, { step: 'commit-section', observed: 'applied' });
  assert.equal(gh.writeLog.filter((w) => w === 'updateBranch').length, 1, 'not retried');
  assert.equal(gh.pulls.length, 0);

  const second = await run(gh, s);
  assert.equal(second.outcome, 'published');
  assert.deepEqual(second.completedSteps, ['open-pr']);
});

test('a lost ref-update that did not apply is reported as not applied', async () => {
  const { gh, m1 } = world();
  gh.faults.set('updateBranch', 'lost-not-applied');
  const r = await run(gh, source(200, m1));
  assert.deepEqual(r.reconciliation, { step: 'commit-section', observed: 'not-applied' });
  // The branch exists at the main tip; the next run commits and opens the PR.
  const again = await run(gh, source(200, m1));
  assert.equal(again.outcome, 'published');
  assert.deepEqual(again.completedSteps, ['commit-section', 'open-pr']);
});

test('a lost PR-creation response that applied converges to one PR', async () => {
  const { gh, m1 } = world();
  const s = source(200, m1);
  gh.faults.set('openPull', 'lost-applied');
  const first = await run(gh, s);
  assert.deepEqual(first.reconciliation, { step: 'open-pr', observed: 'applied' });
  const second = await run(gh, s);
  assert.equal(second.outcome, 'no-op');
  assert.deepEqual(second.reasons, ['already-published']);
  assert.equal(gh.pulls.length, 1);
});

test('a lost PR-body update after a refresh commit is repaired from validated continuity', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const newer = source(201, m2);
  gh.faults.set('updatePullBody', 'lost-not-applied');
  const first = await run(gh, newer);
  assert.equal(first.outcome, 'stopped');
  assert.deepEqual(first.reconciliation, { step: 'update-pr-body', observed: 'not-applied' });
  const head = gh.branch;
  // The marker still names the previous head.
  assert.notEqual(parsePrMarker(openPull(gh).body)?.head, head);

  const writes = gh.writeLog.length;
  const repair = await run(gh, newer);
  assert.equal(repair.outcome, 'published', JSON.stringify(repair));
  assert.deepEqual(repair.completedSteps, ['update-pr-body']);
  assert.deepEqual(gh.writeLog.slice(writes), ['updatePullBody'], 'no duplicate commit');
  assert.equal(gh.branch, head);
  assert.deepEqual(parsePrMarker(openPull(gh).body), { source: newer, head });

  const settled = await run(gh, newer);
  assert.equal(settled.outcome, 'no-op');
});

test('a moved head without continuity (a human commit after the lost update) stops', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  gh.faults.set('updatePullBody', 'lost-not-applied');
  await run(gh, source(201, m2));
  gh.pushToBranch({ 'README.md': `${branchReadme(gh)}\nHand edit.\n` });
  const writes = gh.writeLog.length;
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['human-edit-detected']);
  assert.equal(gh.writeLog.length, writes);
});

test('a lost tree or commit creation stops with nothing referenced', async () => {
  for (const kind of ['createTree', 'createCommit'] as const) {
    const { gh, m1 } = world();
    gh.faults.set(kind, 'lost-applied');
    const r = await run(gh, source(200, m1));
    assert.equal(r.outcome, 'stopped', kind);
    assert.deepEqual(r.reconciliation, { step: 'commit-section', observed: 'unknown' }, kind);
    assert.equal(gh.branch, gh.main, `${kind}: the branch still points at main`);
    const again = await run(gh, source(200, m1));
    assert.equal(again.outcome, 'published', kind);
  }
});

test('a created commit with an unexpected identity or no signature is never referenced', async () => {
  for (const tweak of [
    (gh: FakeGitHub) => {
      gh.commitIdentity = HUMAN;
    },
    (gh: FakeGitHub) => {
      gh.signsCommits = false;
    },
  ]) {
    const { gh, m1 } = world();
    tweak(gh);
    const r = await run(gh, source(200, m1));
    assert.equal(r.outcome, 'stopped');
    assert.deepEqual(r.reasons, ['created-object-unexpected']);
    assert.equal(gh.branch, gh.main);
    assert.ok(!gh.writeLog.includes('updateBranch'));
  }
});

/* ------------------------------------------------------------------ *
 * Contract
 * ------------------------------------------------------------------ */

test('the git blob id matches git hash-object', () => {
  // `printf 'hello\n' | git hash-object --stdin`
  assert.equal(gitBlobSha('hello\n'), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('reason codes are fixed and disjoint from the planner reasons', () => {
  const planner = new Set<string>(PLAN_REASONS);
  for (const reason of EXECUTOR_REASONS) assert.ok(!planner.has(reason), reason);
  assert.equal(new Set(EXECUTOR_REASONS).size, EXECUTOR_REASONS.length);
});

test('the PR body carries exactly one marker naming the source and head', () => {
  const s = source(200, 'a'.repeat(40));
  const body = publicationBody(s, 'b'.repeat(40));
  assert.deepEqual(parsePrMarker(body), { source: s, head: 'b'.repeat(40) });
  assert.ok(!body.includes('@'), 'no mentions');
});

/* ------------------------------------------------------------------ *
 * Review fixes: full PR revalidation, recorded-source re-verification
 * ------------------------------------------------------------------ */

test('a PR body changed between planning and the first write stops with no write', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const writes = gh.writeLog.length;
  const reads = gh.reads();
  let listings = 0;
  const racing: PublicationReads = {
    ...reads,
    listPulls: () => {
      listings += 1;
      // The first listing feeds the plan; the second is the first revalidation.
      if (listings === 2) Object.assign(openPull(gh), { body: `${openPull(gh).body}\nEdited.\n` });
      return reads.listPulls();
    },
  };
  const r = await run(gh, source(201, m2), { reads: racing });
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['state-changed-before-write']);
  assert.equal(gh.writeLog.length, writes, 'no write at all');
});

test('a PR base changed between two writes stops before the next write', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const writes = gh.writeLog.length;
  const head = gh.branch;
  gh.before.set('createTree', () => Object.assign(openPull(gh), { baseRef: 'release' }));
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['state-changed-before-write']);
  assert.deepEqual(gh.writeLog.slice(writes), ['createTree'], 'no commit, ref move or PR write');
  assert.equal(gh.branch, head);
});

test('a PR body changed before the body update is not overwritten', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  gh.before.set('updateBranch', () => Object.assign(openPull(gh), { body: 'Maintainer note.\n' }));
  const r = await run(gh, source(201, m2));
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['state-changed-before-write']);
  assert.ok(!gh.writeLog.includes('updatePullBody'));
  assert.equal(openPull(gh).body, 'Maintainer note.\n');
});

/** Replaces the branch's published section under the automation identity, adopting it in the marker. */
function tamper(gh: FakeGitHub, recorded: PublicationSource): void {
  const altered = replaceSection(branchReadme(gh), section(recorded, '2026-11-28', ' Altered.'));
  assert.ok(altered.ok);
  const head = gh.pushToBranch({ 'README.md': altered.text }, BOT, commitMessage(recorded), true);
  Object.assign(openPull(gh), { body: publicationBody(recorded, head) });
}

test('a newer candidate on top of a tampered older published section is refused', async () => {
  const { gh, m1, m2 } = world();
  const older = source(200, m1);
  await run(gh, older);
  tamper(gh, older);
  const writes = gh.writeLog.length;
  const seen: PublicationSource[] = [];
  const r = await run(gh, source(201, m2), { renderSource: renderer([], seen) });
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['recorded-section-mismatch']);
  assert.deepEqual(seen, [older], 'the recorded source was re-rendered');
  assert.equal(gh.writeLog.length, writes);
});

test('a body repair over a tampered published section is refused', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const newer = source(201, m2);
  gh.faults.set('updatePullBody', 'lost-not-applied');
  await run(gh, newer);
  // An automation-shaped commit altering the section, before the repair runs.
  const altered = replaceSection(branchReadme(gh), section(newer, '2026-11-28', ' Altered.'));
  assert.ok(altered.ok);
  gh.pushToBranch({ 'README.md': altered.text }, BOT, commitMessage(newer), true);
  const writes = gh.writeLog.length;
  const r = await run(gh, newer);
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['recorded-section-mismatch']);
  assert.equal(gh.writeLog.length, writes, 'no body repair');
});

test('a newer candidate is refused when the recorded source cannot be verified', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const writes = gh.writeLog.length;
  const r = await run(gh, source(201, m2), { renderSource: renderer([200]) });
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['recorded-source-unverifiable']);
  assert.equal(gh.writeLog.length, writes);
});

test('the recorded-source check also runs while publication is disabled', async () => {
  const { gh, m1, m2 } = world();
  await run(gh, source(200, m1));
  const r = await run(gh, source(201, m2), {
    activation: 'disabled',
    renderSource: renderer([200]),
  });
  assert.equal(r.outcome, 'stopped');
  assert.deepEqual(r.reasons, ['recorded-source-unverifiable']);
});
