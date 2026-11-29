/**
 * Live GitHub transport for README health publication (ADR-0013, Phase C5E-2).
 *
 *   createPublicationTransport(config) -> { reads, writes }
 *
 * Built for the workflow `GITHUB_TOKEN` (credential option A). It is NOT
 * wired into any workflow or entry script: no job holds a write permission
 * and publication is disabled (`readme-publication-executor.ts`).
 *
 * Reads compose the read-only `createHealthTransport` (main tip, ancestry,
 * newest attempt) unchanged and add fixed GET requests for the automation
 * branch, README bytes, comparisons, commits, trees and pull requests.
 *
 * Writes are limited by construction to exactly six requests, every URL and
 * body built here from fixed parts:
 *
 *   POST  /repos/{repo}/git/refs                         create the automation branch
 *   POST  /repos/{repo}/git/trees                        README-only tree on a base tree
 *   POST  /repos/{repo}/git/commits                      one commit, explicit single parent
 *                                                        (or, for explicit integrate-main
 *                                                        maintenance only, exactly two
 *                                                        distinct parents: C5E-3, change A)
 *   PATCH /repos/{repo}/git/refs/heads/{automation}      `force: false`, always
 *   POST  /repos/{repo}/pulls                            head = automation branch, base = main
 *   PATCH /repos/{repo}/pulls/{number}                   body only
 *
 * There is no DELETE, no force update, no merge, no `main` ref, no
 * auto-merge, review or settings request: the adapter type allows only
 * POST and PATCH and no function here builds any other path. Commits are
 * created without author, committer or signature fields so GitHub records
 * and signs them as the token's identity; the executor checks the result.
 *
 * Write responses are classified, never retried:
 *
 * - `ok`: the documented success status with a well-formed body.
 * - `rejected`: a definite refusal (400, 401, 403, 404, 409, 422, 429); the
 *   request was not applied.
 * - `unknown`: anything else — timeout, network error, 5xx, a redirect, an
 *   oversized or malformed success body. The write may or may not have been
 *   applied; the executor reads state to reconcile and stops.
 *
 * The token stays inside this closure and is sent only to `API_ORIGIN`.
 * Nothing is logged. Free of `@/` imports so Node's type-stripping test
 * runner can load it directly (ADR-0002).
 */
import {
  API_ORIGIN,
  API_VERSION,
  MAX_JSON_BYTES,
  PER_PAGE,
  REQUEST_TIMEOUT_MS,
  USER_AGENT,
  classifyStatus,
  type HttpAdapter,
  type HttpResult,
  type ResponseHeaders,
} from './verdict-cli.ts';
import type { AncestryEvidence, Retrieved, RetrievalFailure } from './verdict.ts';
import { createHealthTransport } from './health-transport.ts';
import { MAX_README_BYTES } from './readme-dry-run.ts';
import {
  AUTOMATION_BRANCH,
  BASE_BRANCH,
  README_PATH,
  type PullState,
} from './readme-publication.ts';

/* ------------------------------------------------------------------ *
 * Contract
 * ------------------------------------------------------------------ */

export const AUTOMATION_REF = `refs/heads/${AUTOMATION_BRANCH}`;
/** GitHub's documented maximum number of files in one comparison or commit response. */
export const FILE_LIMIT = 300;
/** A listing at or above this size is never treated as complete. */
export const LIST_LIMIT = PER_PAGE;

export interface ComparedCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
  /**
   * GitHub's signature verification: true only for `verified: true` with
   * reason `valid` (ADR-0013 section 12). A consistency indicator only.
   */
  readonly verified: boolean;
}

export interface CommitComparison {
  /** `compare/{base}...{head}` from the head's point of view. */
  readonly status: 'identical' | 'ahead' | 'behind' | 'diverged';
  readonly mergeBaseSha: string;
  /** Commits reachable from head but not base, as listed. */
  readonly commits: readonly ComparedCommit[];
  /** Paths changed merge-base...head; renames and copies contribute both paths. */
  readonly files: readonly string[];
  /** False whenever either list may be truncated. */
  readonly complete: boolean;
}

export interface TreeEntry {
  readonly path: string;
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
}

export interface CreatedCommit extends ComparedCommit {
  readonly tree: string;
}

export interface PullListing {
  readonly pulls: readonly PullState[];
}

export interface PublicationReads {
  readonly mainTip: () => Promise<Retrieved<string>>;
  /** `null` when the automation branch does not exist. */
  readonly branchTip: () => Promise<Retrieved<string | null>>;
  /** README.md at a commit: bounded, strict UTF-8. */
  readonly readme: (sha: string) => Promise<Retrieved<string>>;
  readonly compareCommits: (base: string, head: string) => Promise<Retrieved<CommitComparison>>;
  /** Files a single-parent commit changed against its parent. */
  readonly commitFiles: (
    sha: string,
  ) => Promise<Retrieved<{ readonly files: readonly string[]; readonly complete: boolean }>>;
  readonly commitTree: (sha: string) => Promise<Retrieved<string>>;
  readonly tree: (sha: string) => Promise<Retrieved<readonly TreeEntry[]>>;
  /** The operator's ancestry relation of `evaluated` to `tip` (ADR-0010 transport). */
  readonly ancestry: (evaluated: string, tip: string) => Promise<Retrieved<AncestryEvidence>>;
  /** Every pull request whose head is the automation branch; fails when possibly incomplete. */
  readonly listPulls: () => Promise<Retrieved<PullListing>>;
  readonly latestAttempt: (runId: number) => Promise<Retrieved<number>>;
}

export type WriteOutcome<T> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'rejected' }
  | { readonly status: 'unknown' };

export interface PublicationWrites {
  readonly createBranch: (atSha: string) => Promise<WriteOutcome<string>>;
  readonly createTree: (
    baseTree: string,
    readme: string,
  ) => Promise<WriteOutcome<{ readonly sha: string; readonly entries: readonly TreeEntry[] }>>;
  readonly createCommit: (
    message: string,
    tree: string,
    parent: string,
  ) => Promise<WriteOutcome<CreatedCommit>>;
  /**
   * Maintenance only (ADR-0013 section 11, change A): a merge commit with
   * exactly two validated, distinct parents, in the given order.
   */
  readonly createMergeCommit: (
    message: string,
    tree: string,
    parents: readonly [string, string],
  ) => Promise<WriteOutcome<CreatedCommit>>;
  /** Non-force update of the automation branch only. */
  readonly updateBranch: (toSha: string) => Promise<WriteOutcome<string>>;
  readonly openPull: (title: string, body: string) => Promise<WriteOutcome<PullState>>;
  readonly updatePullBody: (number: number, body: string) => Promise<WriteOutcome<PullState>>;
}

/** One POST or PATCH. Implementations never follow redirects and never throw. */
export interface HttpSendRequest {
  readonly method: 'POST' | 'PATCH';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}
export interface HttpSendAdapter {
  readonly send: (request: HttpSendRequest) => Promise<HttpResult>;
}

export interface PublicationTransportConfig {
  readonly token: string;
  readonly repository: string;
  readonly http: HttpAdapter;
  readonly send: HttpSendAdapter;
}

/* ------------------------------------------------------------------ *
 * Validation helpers
 * ------------------------------------------------------------------ */

const SHA = /^[0-9a-f]{40}$/;
const KNOWN_FILE_STATUSES = new Set([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);
const COMPARE_STATUSES = ['identical', 'ahead', 'behind', 'diverged'] as const;
/** Definite refusals: the request was not applied. */
const REJECTED = new Set([400, 401, 403, 404, 409, 422, 429]);

type Rec = Readonly<Record<string, unknown>>;

function isRec(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function posInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}
function nonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value);
}
function ok<T>(value: T): Retrieved<T> {
  return { status: 'ok', value };
}
function failed<T>(reason: RetrievalFailure): Retrieved<T> {
  return { status: 'failed', reason };
}
function utf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Paths of a GitHub file list, or undefined if any entry is not understood. */
function filePaths(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const paths = new Set<string>();
  for (const entry of raw as unknown[]) {
    if (!isRec(entry) || typeof entry.filename !== 'string' || typeof entry.status !== 'string') {
      return undefined;
    }
    if (!KNOWN_FILE_STATUSES.has(entry.status)) return undefined;
    paths.add(entry.filename);
    if (entry.status === 'renamed' || entry.status === 'copied') {
      if (typeof entry.previous_filename !== 'string') return undefined;
      paths.add(entry.previous_filename);
    }
  }
  return [...paths].sort();
}

/** Verified only with `verified: true` AND reason `valid`; anything else is not. */
function verifiedValid(value: unknown): boolean {
  return isRec(value) && value.verified === true && value.reason === 'valid';
}

function person(value: unknown): { name: string; email: string } | undefined {
  if (!isRec(value) || typeof value.name !== 'string' || typeof value.email !== 'string') {
    return undefined;
  }
  return { name: value.name, email: value.email };
}

function parents(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const shas = (value as unknown[]).map((p) => (isRec(p) && isSha(p.sha) ? p.sha : undefined));
  return shas.every((s) => s !== undefined) ? shas : undefined;
}

/** A commit from the REST commits/compare listing (`{sha, parents, commit: {...}}`). */
function listedCommit(value: unknown): ComparedCommit | undefined {
  if (!isRec(value) || !isSha(value.sha) || !isRec(value.commit)) return undefined;
  const ps = parents(value.parents);
  const author = person(value.commit.author);
  const committer = person(value.commit.committer);
  const message = value.commit.message;
  if (ps === undefined || author === undefined || committer === undefined) return undefined;
  if (typeof message !== 'string') return undefined;
  const verification = value.commit.verification;
  return {
    sha: value.sha,
    parents: ps,
    authorName: author.name,
    authorEmail: author.email,
    committerName: committer.name,
    committerEmail: committer.email,
    message,
    verified: verifiedValid(verification),
  };
}

/** A commit from the Git database API (`{sha, tree, parents, author, committer, ...}`). */
function gitCommit(value: unknown): CreatedCommit | undefined {
  if (!isRec(value) || !isSha(value.sha) || !isRec(value.tree) || !isSha(value.tree.sha)) {
    return undefined;
  }
  const ps = parents(value.parents);
  const author = person(value.author);
  const committer = person(value.committer);
  if (ps === undefined || author === undefined || committer === undefined) return undefined;
  if (typeof value.message !== 'string') return undefined;
  const verification = value.verification;
  return {
    sha: value.sha,
    tree: value.tree.sha,
    parents: ps,
    authorName: author.name,
    authorEmail: author.email,
    committerName: committer.name,
    committerEmail: committer.email,
    message: value.message,
    verified: verifiedValid(verification),
  };
}

function treeEntries(value: unknown): TreeEntry[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries: TreeEntry[] = [];
  for (const e of value as unknown[]) {
    if (
      !isRec(e) ||
      typeof e.path !== 'string' ||
      typeof e.mode !== 'string' ||
      typeof e.type !== 'string' ||
      !isSha(e.sha)
    ) {
      return undefined;
    }
    entries.push({ path: e.path, mode: e.mode, type: e.type, sha: e.sha });
  }
  return entries;
}

function pull(value: unknown, repository: string): PullState | undefined {
  if (!isRec(value) || !posInt(value.number) || !isRec(value.head) || !isRec(value.base)) {
    return undefined;
  }
  const { head, base } = value;
  if (value.state !== 'open' && value.state !== 'closed') return undefined;
  if (typeof head.ref !== 'string' || !isSha(head.sha) || typeof base.ref !== 'string') {
    return undefined;
  }
  if (value.merged_at !== null && typeof value.merged_at !== 'string') return undefined;
  if (value.body !== null && typeof value.body !== 'string') return undefined;
  // A head from any other repository never counts as the automation branch.
  const sameRepo = isRec(head.repo) && head.repo.full_name === repository;
  return {
    number: value.number,
    state: value.state,
    merged: typeof value.merged_at === 'string',
    headRef: sameRepo ? head.ref : '',
    baseRef: base.ref,
    headSha: head.sha,
    body: value.body ?? '',
  };
}

/* ------------------------------------------------------------------ *
 * Transport
 * ------------------------------------------------------------------ */

const REPO_SLUG = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export function createPublicationTransport(config: PublicationTransportConfig): {
  readonly reads: PublicationReads;
  readonly writes: PublicationWrites;
} {
  if (!REPO_SLUG.test(config.repository)) throw new Error('invalid transport configuration');
  // Validates the configuration and captures the token for the read-only operations.
  const health = createHealthTransport({
    token: config.token,
    repository: config.repository,
    branch: BASE_BRANCH,
    http: config.http,
  });
  const owner = config.repository.split('/')[0] ?? '';
  const repoUrl = `${API_ORIGIN}/repos/${config.repository}`;
  const headers = (accept: string): Readonly<Record<string, string>> =>
    Object.freeze({
      Accept: accept,
      Authorization: `Bearer ${config.token}`,
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': API_VERSION,
    });
  const jsonHeaders = headers('application/vnd.github+json');
  const rawHeaders = headers('application/vnd.github.raw+json');
  const sendHeaders = Object.freeze({ ...jsonHeaders, 'Content-Type': 'application/json' });

  async function get(
    path: string,
    maxBytes: number,
    accept = jsonHeaders,
  ): Promise<{ kind: 'ok'; body: Uint8Array } | { kind: 'failed'; reason: RetrievalFailure }> {
    const r = await config.http.get({
      url: `${repoUrl}${path}`,
      headers: accept,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes,
    });
    if (r.kind === 'error') {
      return {
        kind: 'failed',
        reason:
          r.error === 'timeout' ? 'timeout' : r.error === 'too-large' ? 'malformed' : 'http-error',
      };
    }
    if (r.status !== 200) return { kind: 'failed', reason: classifyStatus(r.status, r.headers) };
    return { kind: 'ok', body: r.body };
  }

  async function getJson(path: string): Promise<Retrieved<unknown>> {
    const r = await get(path, MAX_JSON_BYTES);
    if (r.kind === 'failed') return failed(r.reason);
    try {
      return ok(JSON.parse(utf8(r.body)) as unknown);
    } catch {
      return failed('malformed');
    }
  }

  async function write(
    method: 'POST' | 'PATCH',
    path: string,
    payload: Rec,
    expected: number,
  ): Promise<WriteOutcome<unknown>> {
    const r = await config.send.send({
      method,
      url: `${repoUrl}${path}`,
      headers: sendHeaders,
      body: JSON.stringify(payload),
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_JSON_BYTES,
    });
    if (r.kind === 'error') return { status: 'unknown' };
    if (r.status === expected) {
      try {
        return { status: 'ok', value: JSON.parse(utf8(r.body)) as unknown };
      } catch {
        return { status: 'unknown' };
      }
    }
    return REJECTED.has(r.status) ? { status: 'rejected' } : { status: 'unknown' };
  }

  function shaArg(...values: string[]): boolean {
    return values.every((v) => SHA.test(v));
  }

  const reads: PublicationReads = Object.freeze({
    mainTip: () => health.resolveBranchTip(),

    branchTip: async (): Promise<Retrieved<string | null>> => {
      const r = await getJson(`/git/ref/heads/${AUTOMATION_BRANCH}`);
      if (r.status !== 'ok') return r.reason === 'not-found' ? ok(null) : failed(r.reason);
      const v = r.value;
      if (!isRec(v) || v.ref !== AUTOMATION_REF || !isRec(v.object) || !isSha(v.object.sha)) {
        return failed('malformed');
      }
      if (v.object.type !== 'commit') return failed('malformed');
      return ok(v.object.sha);
    },

    readme: async (sha: string): Promise<Retrieved<string>> => {
      if (!shaArg(sha)) return failed('malformed');
      const r = await get(`/contents/${README_PATH}?ref=${sha}`, MAX_README_BYTES, rawHeaders);
      if (r.kind === 'failed') return failed(r.reason);
      try {
        return ok(utf8(r.body));
      } catch {
        return failed('malformed');
      }
    },

    compareCommits: async (base: string, head: string): Promise<Retrieved<CommitComparison>> => {
      if (!shaArg(base, head)) return failed('malformed');
      const r = await getJson(`/compare/${base}...${head}?per_page=${String(LIST_LIMIT)}`);
      if (r.status !== 'ok') return failed(r.reason);
      const v = r.value;
      if (
        !isRec(v) ||
        !isRec(v.base_commit) ||
        v.base_commit.sha !== base ||
        !isRec(v.merge_base_commit) ||
        !isSha(v.merge_base_commit.sha) ||
        !nonNegInt(v.total_commits) ||
        !Array.isArray(v.commits)
      ) {
        return failed('malformed');
      }
      const status = COMPARE_STATUSES.find((s) => s === v.status);
      if (status === undefined) return failed('malformed');
      const commits: ComparedCommit[] = [];
      for (const raw of v.commits as unknown[]) {
        const c = listedCommit(raw);
        if (c === undefined) return failed('malformed');
        commits.push(c);
      }
      const rawFiles = v.files === undefined && status === 'identical' ? [] : v.files;
      const files = filePaths(rawFiles);
      if (files === undefined) return failed('malformed');
      const complete =
        commits.length === v.total_commits &&
        commits.length < LIST_LIMIT &&
        (rawFiles as unknown[]).length < FILE_LIMIT;
      return ok({ status, mergeBaseSha: v.merge_base_commit.sha, commits, files, complete });
    },

    commitFiles: async (
      sha: string,
    ): Promise<Retrieved<{ readonly files: readonly string[]; readonly complete: boolean }>> => {
      if (!shaArg(sha)) return failed('malformed');
      const r = await getJson(`/commits/${sha}?per_page=${String(LIST_LIMIT)}`);
      if (r.status !== 'ok') return failed(r.reason);
      const v = r.value;
      if (!isRec(v) || v.sha !== sha) return failed('malformed');
      const files = filePaths(v.files);
      if (files === undefined) return failed('malformed');
      return ok({ files, complete: (v.files as unknown[]).length < LIST_LIMIT });
    },

    commitTree: async (sha: string): Promise<Retrieved<string>> => {
      if (!shaArg(sha)) return failed('malformed');
      const r = await getJson(`/git/commits/${sha}`);
      if (r.status !== 'ok') return failed(r.reason);
      const c = gitCommit(r.value);
      return c !== undefined && c.sha === sha ? ok(c.tree) : failed('malformed');
    },

    tree: async (sha: string): Promise<Retrieved<readonly TreeEntry[]>> => {
      if (!shaArg(sha)) return failed('malformed');
      const r = await getJson(`/git/trees/${sha}`);
      if (r.status !== 'ok') return failed(r.reason);
      const v = r.value;
      if (!isRec(v) || v.sha !== sha || v.truncated !== false) return failed('malformed');
      const entries = treeEntries(v.tree);
      return entries === undefined ? failed('malformed') : ok(entries);
    },

    ancestry: (evaluated: string, tip: string) => health.compare(evaluated, tip),

    listPulls: async (): Promise<Retrieved<PullListing>> => {
      const head = encodeURIComponent(`${owner}:${AUTOMATION_BRANCH}`);
      const r = await getJson(
        `/pulls?state=all&head=${head}&per_page=${String(LIST_LIMIT)}&page=1`,
      );
      if (r.status !== 'ok') return failed(r.reason);
      if (!Array.isArray(r.value)) return failed('malformed');
      const raw = r.value as unknown[];
      if (raw.length >= LIST_LIMIT) return failed('incomplete-pagination');
      const pulls: PullState[] = [];
      for (const entry of raw) {
        const p = pull(entry, config.repository);
        if (p === undefined) return failed('malformed');
        pulls.push(p);
      }
      if (new Set(pulls.map((p) => p.number)).size !== pulls.length) return failed('malformed');
      return ok({ pulls });
    },

    latestAttempt: (runId: number) => health.getLatestAttempt(runId),
  });

  const writes: PublicationWrites = Object.freeze({
    createBranch: async (atSha: string): Promise<WriteOutcome<string>> => {
      if (!shaArg(atSha)) return { status: 'rejected' };
      const r = await write('POST', '/git/refs', { ref: AUTOMATION_REF, sha: atSha }, 201);
      if (r.status !== 'ok') return r;
      const v = r.value;
      return isRec(v) && v.ref === AUTOMATION_REF && isRec(v.object) && isSha(v.object.sha)
        ? { status: 'ok', value: v.object.sha }
        : { status: 'unknown' };
    },

    createTree: async (
      baseTree: string,
      readme: string,
    ): Promise<WriteOutcome<{ readonly sha: string; readonly entries: readonly TreeEntry[] }>> => {
      if (!shaArg(baseTree)) return { status: 'rejected' };
      const r = await write(
        'POST',
        '/git/trees',
        {
          base_tree: baseTree,
          tree: [{ path: README_PATH, mode: '100644', type: 'blob', content: readme }],
        },
        201,
      );
      if (r.status !== 'ok') return r;
      const v = r.value;
      if (!isRec(v) || !isSha(v.sha) || v.truncated !== false) return { status: 'unknown' };
      const entries = treeEntries(v.tree);
      return entries === undefined
        ? { status: 'unknown' }
        : { status: 'ok', value: { sha: v.sha, entries } };
    },

    createCommit: async (
      message: string,
      tree: string,
      parent: string,
    ): Promise<WriteOutcome<CreatedCommit>> => {
      if (!shaArg(tree, parent)) return { status: 'rejected' };
      // No author, committer or signature: GitHub attributes and signs the commit.
      const r = await write('POST', '/git/commits', { message, tree, parents: [parent] }, 201);
      if (r.status !== 'ok') return r;
      const c = gitCommit(r.value);
      return c === undefined ? { status: 'unknown' } : { status: 'ok', value: c };
    },

    createMergeCommit: async (
      message: string,
      tree: string,
      parents: readonly [string, string],
    ): Promise<WriteOutcome<CreatedCommit>> => {
      const [first, second] = parents;
      if (
        (parents as readonly string[]).length !== 2 ||
        !shaArg(tree, first, second) ||
        first === second
      ) {
        return { status: 'rejected' };
      }
      const r = await write(
        'POST',
        '/git/commits',
        { message, tree, parents: [first, second] },
        201,
      );
      if (r.status !== 'ok') return r;
      const c = gitCommit(r.value);
      return c === undefined ? { status: 'unknown' } : { status: 'ok', value: c };
    },

    updateBranch: async (toSha: string): Promise<WriteOutcome<string>> => {
      if (!shaArg(toSha)) return { status: 'rejected' };
      const r = await write(
        'PATCH',
        `/git/refs/heads/${AUTOMATION_BRANCH}`,
        { sha: toSha, force: false },
        200,
      );
      if (r.status !== 'ok') return r;
      const v = r.value;
      return isRec(v) && v.ref === AUTOMATION_REF && isRec(v.object) && isSha(v.object.sha)
        ? { status: 'ok', value: v.object.sha }
        : { status: 'unknown' };
    },

    openPull: async (title: string, body: string): Promise<WriteOutcome<PullState>> => {
      const r = await write(
        'POST',
        '/pulls',
        { title, head: AUTOMATION_BRANCH, base: BASE_BRANCH, body },
        201,
      );
      if (r.status !== 'ok') return r;
      const p = pull(r.value, config.repository);
      return p === undefined ? { status: 'unknown' } : { status: 'ok', value: p };
    },

    updatePullBody: async (number: number, body: string): Promise<WriteOutcome<PullState>> => {
      if (!posInt(number)) return { status: 'rejected' };
      const r = await write('PATCH', `/pulls/${String(number)}`, { body }, 200);
      if (r.status !== 'ok') return r;
      const p = pull(r.value, config.repository);
      return p === undefined ? { status: 'unknown' } : { status: 'ok', value: p };
    },
  });

  return Object.freeze({ reads, writes });
}

/* ------------------------------------------------------------------ *
 * Live send adapter (not wired into any workflow or script)
 * ------------------------------------------------------------------ */

function pickHeaders(headers: Headers): ResponseHeaders {
  return {
    location: headers.get('location'),
    rateLimitRemaining: headers.get('x-ratelimit-remaining'),
    retryAfter: headers.get('retry-after'),
  };
}

/**
 * `fetch` POST/PATCH with redirects disabled, no credentials mode, a timeout
 * and a streaming byte cap. Never throws; error details are discarded.
 */
export const nodeHttpSend: HttpSendAdapter = {
  send: async (request) => {
    let response: Response;
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      return { kind: 'error', error: isTimeout(error) ? 'timeout' : 'network' };
    }
    const headers = pickHeaders(response.headers);
    const status = response.status;
    try {
      if ((status >= 300 && status < 400) || response.body === null) {
        await response.body?.cancel();
        return { kind: 'response', status, headers, body: new Uint8Array(0) };
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > request.maxBytes) {
          await reader.cancel();
          return { kind: 'error', error: 'too-large' };
        }
        chunks.push(value);
      }
      const body = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { kind: 'response', status, headers, body };
    } catch (error) {
      return { kind: 'error', error: isTimeout(error) ? 'timeout' : 'network' };
    }
  },
};

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}
