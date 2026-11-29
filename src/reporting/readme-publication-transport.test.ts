/**
 * Unit tests for the README health publication transport (ADR-0013 C5E-2),
 * over synthetic HTTP adapters. No network, no credentials, no workflow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  AUTOMATION_REF,
  FILE_LIMIT,
  LIST_LIMIT,
  createPublicationTransport,
  type HttpSendAdapter,
  type HttpSendRequest,
} from './readme-publication-transport.ts';
import { AUTOMATION_BRANCH } from './readme-publication.ts';
import { API_ORIGIN, type HttpAdapter, type HttpRequest, type HttpResult } from './verdict-cli.ts';

const REPO = 'example-owner/example-repo';
const PREFIX = `${API_ORIGIN}/repos/${REPO}`;
const TOKEN = `ghs_TOKENCANARY${'7'.repeat(24)}`;
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const T = 'd'.repeat(40);

const enc = new TextEncoder();
const headers = { location: null, rateLimitRemaining: null, retryAfter: null };

function json(value: unknown, status = 200): HttpResult {
  return { kind: 'response', status, headers, body: enc.encode(JSON.stringify(value)) };
}

function setup(
  getRoute: (path: string) => HttpResult | undefined = () => undefined,
  sendRoute: (request: HttpSendRequest, path: string) => HttpResult | undefined = () => undefined,
) {
  const gets: HttpRequest[] = [];
  const sends: HttpSendRequest[] = [];
  const http: HttpAdapter = {
    get: (request) => {
      gets.push(request);
      const path = request.url.startsWith(PREFIX) ? request.url.slice(PREFIX.length) : request.url;
      return Promise.resolve(getRoute(path) ?? json({ message: 'Not Found' }, 404));
    },
  };
  const send: HttpSendAdapter = {
    send: (request) => {
      sends.push(request);
      const path = request.url.startsWith(PREFIX) ? request.url.slice(PREFIX.length) : request.url;
      return Promise.resolve(sendRoute(request, path) ?? json({ message: 'Server Error' }, 500));
    },
  };
  return {
    t: createPublicationTransport({ token: TOKEN, repository: REPO, http, send }),
    gets,
    sends,
  };
}

function listed(sha: string, parent: string, verified = true) {
  return {
    sha,
    parents: [{ sha: parent }],
    commit: {
      author: { name: 'github-actions[bot]', email: 'bot@example.invalid' },
      committer: { name: 'github-actions[bot]', email: 'bot@example.invalid' },
      message: 'docs: refresh',
      verification: { verified, reason: verified ? 'valid' : 'unsigned' },
    },
  };
}

function gitCommit(sha: string, tree: string, parent: string) {
  return {
    sha,
    tree: { sha: tree },
    parents: [{ sha: parent }],
    author: { name: 'github-actions[bot]', email: 'bot@example.invalid' },
    committer: { name: 'github-actions[bot]', email: 'bot@example.invalid' },
    message: 'm',
    verification: { verified: true, reason: 'valid' },
  };
}

function pullJson(overrides: Record<string, unknown> = {}) {
  return {
    number: 7,
    state: 'open',
    merged_at: null,
    head: { ref: AUTOMATION_BRANCH, sha: B, repo: { full_name: REPO } },
    base: { ref: 'main' },
    body: 'x',
    ...overrides,
  };
}

/* ------------------------------------------------------------------ *
 * Writes: the fixed request set
 * ------------------------------------------------------------------ */

test('writes are exactly six fixed POST/PATCH requests; the ref update is never forced', async () => {
  const { t, sends } = setup(undefined, (_request, path) => {
    if (path === '/git/refs') return json({ ref: AUTOMATION_REF, object: { sha: A } }, 201);
    if (path === '/git/trees') return json({ sha: T, truncated: false, tree: [] }, 201);
    if (path === '/git/commits') return json(gitCommit(C, T, A), 201);
    if (path === `/git/refs/heads/${AUTOMATION_BRANCH}`) {
      return json({ ref: AUTOMATION_REF, object: { sha: C } });
    }
    if (path === '/pulls') return json(pullJson(), 201);
    if (path === '/pulls/7') return json(pullJson());
    return undefined;
  });
  assert.equal((await t.writes.createBranch(A)).status, 'ok');
  assert.equal((await t.writes.createTree(A, 'text\n')).status, 'ok');
  assert.equal((await t.writes.createCommit('m', T, A)).status, 'ok');
  assert.equal((await t.writes.updateBranch(C)).status, 'ok');
  assert.equal((await t.writes.openPull('title', 'body')).status, 'ok');
  assert.equal((await t.writes.updatePullBody(7, 'body')).status, 'ok');

  assert.deepEqual(
    sends.map((s) => `${s.method} ${s.url.slice(PREFIX.length)}`),
    [
      'POST /git/refs',
      'POST /git/trees',
      'POST /git/commits',
      `PATCH /git/refs/heads/${AUTOMATION_BRANCH}`,
      'POST /pulls',
      'PATCH /pulls/7',
    ],
  );
  const bodies = sends.map((s) => JSON.parse(s.body) as Record<string, unknown>);
  assert.deepEqual(bodies[0], { ref: `refs/heads/${AUTOMATION_BRANCH}`, sha: A });
  assert.deepEqual(bodies[1], {
    base_tree: A,
    tree: [{ path: 'README.md', mode: '100644', type: 'blob', content: 'text\n' }],
  });
  // No author, committer or signature: GitHub attributes and signs the commit.
  assert.deepEqual(bodies[2], { message: 'm', tree: T, parents: [A] });
  assert.deepEqual(bodies[3], { sha: C, force: false });
  assert.deepEqual(bodies[4], {
    title: 'title',
    head: AUTOMATION_BRANCH,
    base: 'main',
    body: 'body',
  });
  assert.deepEqual(bodies[5], { body: 'body' });
  for (const s of sends) {
    assert.ok(s.url.startsWith(`${API_ORIGIN}/repos/${REPO}/`));
    assert.equal(s.headers.Authorization, `Bearer ${TOKEN}`);
    assert.ok(!s.url.includes('/heads/main'));
  }
});

test('write responses are ok, rejected or unknown; nothing is retried', async () => {
  const cases: [HttpResult, string][] = [
    [json({ ref: AUTOMATION_REF, object: { sha: C } }), 'ok'],
    [json({ message: 'not a fast forward' }, 422), 'rejected'],
    [json({ message: 'conflict' }, 409), 'rejected'],
    [json({ message: 'forbidden' }, 403), 'rejected'],
    [json({ message: 'server' }, 500), 'unknown'],
    [json({ message: 'bad gateway' }, 502), 'unknown'],
    [{ kind: 'error', error: 'timeout' }, 'unknown'],
    [{ kind: 'error', error: 'network' }, 'unknown'],
    [{ kind: 'response', status: 200, headers, body: enc.encode('{not json') }, 'unknown'],
    [json({ ref: 'refs/heads/main', object: { sha: C } }), 'unknown'],
    [{ kind: 'response', status: 307, headers, body: new Uint8Array(0) }, 'unknown'],
  ];
  for (const [response, expected] of cases) {
    const { t, sends } = setup(undefined, () => response);
    const r = await t.writes.updateBranch(C);
    assert.equal(r.status, expected, JSON.stringify(response));
    assert.equal(sends.length, 1, 'exactly one request');
  }
});

test('invalid write arguments are refused before any request', async () => {
  const { t, sends } = setup();
  assert.equal((await t.writes.createBranch('main')).status, 'rejected');
  assert.equal((await t.writes.updateBranch('HEAD')).status, 'rejected');
  assert.equal((await t.writes.createCommit('m', 'x', A)).status, 'rejected');
  assert.equal((await t.writes.createTree('../x', 'y')).status, 'rejected');
  assert.equal((await t.writes.updatePullBody(0, 'b')).status, 'rejected');
  assert.equal(sends.length, 0);
});

test('an invalid repository throws before any request', () => {
  assert.throws(() =>
    createPublicationTransport({
      token: TOKEN,
      repository: 'not a repo',
      http: { get: () => Promise.reject(new Error('unreachable')) },
      send: { send: () => Promise.reject(new Error('unreachable')) },
    }),
  );
});

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

test('a missing automation branch reads as null; other failures stay failures', async () => {
  const absent = setup();
  assert.deepEqual(await absent.t.reads.branchTip(), { status: 'ok', value: null });
  const present = setup((p) =>
    p === `/git/ref/heads/${AUTOMATION_BRANCH}`
      ? json({ ref: AUTOMATION_REF, object: { sha: B, type: 'commit' } })
      : undefined,
  );
  assert.deepEqual(await present.t.reads.branchTip(), { status: 'ok', value: B });
  const prefix = setup((p) =>
    p === `/git/ref/heads/${AUTOMATION_BRANCH}`
      ? json({ ref: `${AUTOMATION_REF}-other`, object: { sha: B, type: 'commit' } })
      : undefined,
  );
  assert.equal((await prefix.t.reads.branchTip()).status, 'failed');
  const error = setup(() => json({}, 500));
  assert.equal((await error.t.reads.branchTip()).status, 'failed');
});

test('the README is read raw at a commit, bounded and strict UTF-8', async () => {
  const { t, gets } = setup((p) =>
    p === `/contents/README.md?ref=${A}`
      ? { kind: 'response', status: 200, headers, body: enc.encode('# Title\n') }
      : p === `/contents/README.md?ref=${B}`
        ? { kind: 'response', status: 200, headers, body: new Uint8Array([0xff, 0xfe]) }
        : undefined,
  );
  assert.deepEqual(await t.reads.readme(A), { status: 'ok', value: '# Title\n' });
  assert.equal(gets[0]?.headers.Accept, 'application/vnd.github.raw+json');
  assert.equal(gets[0]?.maxBytes, 256 * 1024);
  assert.equal((await t.reads.readme(B)).status, 'failed');
  assert.equal((await t.reads.readme('main')).status, 'failed');
});

test('a comparison is complete only when every commit and file is listed', async () => {
  const body = (over: Record<string, unknown> = {}) => ({
    status: 'ahead',
    base_commit: { sha: A },
    merge_base_commit: { sha: A },
    total_commits: 1,
    commits: [listed(B, A)],
    files: [{ filename: 'README.md', status: 'modified' }],
    ...over,
  });
  const run = async (over: Record<string, unknown>) => {
    const { t } = setup((p) =>
      p.startsWith(`/compare/${A}...${B}`) ? json(body(over)) : undefined,
    );
    return t.reads.compareCommits(A, B);
  };
  const full = await run({});
  assert.equal(full.status, 'ok');
  assert.ok(full.status === 'ok' && full.value.complete);
  assert.ok(full.status === 'ok' && full.value.commits[0]?.verified === true);

  const moreCommits = await run({ total_commits: 2 });
  assert.ok(moreCommits.status === 'ok' && !moreCommits.value.complete);
  const manyFiles = await run({
    files: Array.from({ length: FILE_LIMIT }, (_, i) => ({
      filename: `f${String(i)}`,
      status: 'added',
    })),
  });
  assert.ok(manyFiles.status === 'ok' && !manyFiles.value.complete);
  const rename = await run({
    files: [{ filename: 'new.md', status: 'renamed', previous_filename: 'README.md' }],
  });
  assert.ok(rename.status === 'ok');
  assert.deepEqual(rename.status === 'ok' ? rename.value.files : [], ['README.md', 'new.md']);
  assert.equal((await run({ status: 'weird' })).status, 'failed');
  assert.equal((await run({ base_commit: { sha: C } })).status, 'failed');
  assert.equal((await run({ files: [{ filename: 'x', status: 'exotic' }] })).status, 'failed');
  const unsigned = await run({ commits: [listed(B, A, false)] });
  assert.ok(unsigned.status === 'ok' && unsigned.value.commits[0]?.verified === false);
});

test('pull requests: only same-repository heads count; a full page is incomplete', async () => {
  const route = (list: unknown) => (p: string) =>
    p.startsWith('/pulls?state=all&head=') ? json(list) : undefined;
  const { t, gets } = setup(
    route([
      pullJson(),
      pullJson({
        number: 8,
        head: { ref: AUTOMATION_BRANCH, sha: B, repo: { full_name: 'fork/x' } },
      }),
    ]),
  );
  const r = await t.reads.listPulls();
  assert.ok(r.status === 'ok');
  assert.deepEqual(r.status === 'ok' ? r.value.pulls.map((p) => [p.number, p.headRef]) : [], [
    [7, AUTOMATION_BRANCH],
    [8, ''],
  ]);
  assert.ok(gets[0]?.url.includes(encodeURIComponent(`example-owner:${AUTOMATION_BRANCH}`)));
  const full = setup(
    route(Array.from({ length: LIST_LIMIT }, (_, i) => pullJson({ number: i + 1 }))),
  );
  assert.deepEqual(await full.t.reads.listPulls(), {
    status: 'failed',
    reason: 'incomplete-pagination',
  });
  const dup = setup(route([pullJson(), pullJson()]));
  assert.equal((await dup.t.reads.listPulls()).status, 'failed');
});

test('a truncated tree is malformed', async () => {
  const { t } = setup((p) =>
    p === `/git/trees/${T}` ? json({ sha: T, truncated: true, tree: [] }) : undefined,
  );
  assert.equal((await t.reads.tree(T)).status, 'failed');
});

test('the token is sent only to the API origin', async () => {
  const { t, gets } = setup();
  await t.reads.branchTip();
  await t.reads.readme(A);
  await t.reads.listPulls();
  for (const g of gets) assert.ok(g.url.startsWith(`${API_ORIGIN}/`));
});

/* ------------------------------------------------------------------ *
 * Not activated
 * ------------------------------------------------------------------ */

test('merge commits take exactly two distinct validated parents, in order, on the same endpoint', async () => {
  const { t, sends } = setup(undefined, (_request, path) =>
    path === '/git/commits'
      ? json({ ...gitCommit(C, T, A), parents: [{ sha: A }, { sha: B }] }, 201)
      : undefined,
  );
  const r = await t.writes.createMergeCommit('merge', T, [A, B]);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.status === 'ok' ? r.value.parents : [], [A, B]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.method, 'POST');
  assert.equal(sends[0]?.url, `${PREFIX}/git/commits`);
  // No author, committer or signature fields.
  assert.deepEqual(JSON.parse(sends[0]?.body ?? ''), {
    message: 'merge',
    tree: T,
    parents: [A, B],
  });

  for (const parents of [[A, A], [A, 'main'], ['HEAD', B], [A], [A, B, C]]) {
    const before: number = sends.length;
    const refused = await t.writes.createMergeCommit(
      'merge',
      T,
      parents as unknown as readonly [string, string],
    );
    assert.equal(refused.status, 'rejected', JSON.stringify(parents));
    assert.equal(sends.length, before, 'no request');
  }
  assert.equal((await t.writes.createMergeCommit('merge', 'tree', [A, B])).status, 'rejected');
});

test('single-parent commits stay single-parent', async () => {
  const { t, sends } = setup(undefined, () => json(gitCommit(C, T, A), 201));
  await t.writes.createCommit('m', T, A);
  assert.deepEqual((JSON.parse(sends[0]?.body ?? '') as { parents: string[] }).parents, [A]);
});

/* ------------------------------------------------------------------ *
 * Not armed (C5E-3: wiring permitted, enabled publication and writes not)
 * ------------------------------------------------------------------ */

const codeOf = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

test('only the publish job of the publication workflow writes or enables publication', () => {
  const dir = resolve('.github/workflows');
  for (const name of readdirSync(dir)) {
    const text = codeOf(readFileSync(resolve(dir, name), 'utf8'));
    assert.ok(!/write-all/.test(text), `${name} grants write-all`);
    if (name === 'readme-health-publish.yml') {
      // Exactly one job-level grant of each write permission, and one enabled invocation.
      assert.deepEqual(text.match(/^ {6}contents: write$/gm), ['      contents: write'], name);
      assert.deepEqual(
        text.match(/^ {6}pull-requests: write$/gm),
        ['      pull-requests: write'],
        name,
      );
      assert.equal(text.match(/:\s*write\b/g)?.length, 2, name);
      assert.equal(text.match(/--activation\s+enabled/g)?.length, 1, name);
      assert.ok(!text.includes('workflow_run'), `${name} must stay manual-only`);
      continue;
    }
    assert.ok(!/contents:\s*write/.test(text), `${name} grants contents: write`);
    assert.ok(!/pull-requests:\s*write/.test(text), `${name} grants pull-requests: write`);
    assert.ok(!/--activation\s+enabled/.test(text), `${name} enables publication`);
    assert.ok(!text.includes('readme-health-publish'), `${name} wires publication`);
    assert.ok(!text.includes('README_HEALTH_PUBLISH'), `${name} maps the publication token`);
  }
});

test('only the publication entry scripts wire publication', () => {
  for (const name of readdirSync(resolve('scripts'))) {
    const text = readFileSync(resolve('scripts', name), 'utf8');
    const wires = text.includes('readme-publication');
    assert.equal(
      wires,
      name === 'readme-health-publish.ts' || name === 'readme-health-publish-summary.ts',
      name,
    );
    if (name !== 'readme-health-publish.ts') {
      assert.ok(!text.includes('README_HEALTH_PUBLISH_TOKEN'), `${name} reads the token`);
    }
  }
});

test('the publication entry script reads exactly one environment variable', () => {
  const text = readFileSync(resolve('scripts/readme-health-publish.ts'), 'utf8');
  assert.deepEqual(text.match(/process\.env\.[A-Z_]+/g), [
    'process.env.README_HEALTH_PUBLISH_TOKEN',
  ]);
  assert.ok(!/process\.env\[/.test(text));
  assert.ok(!/--activation enabled/.test(codeOf(text).replace(/^\s*\*.*$/gm, '')));
});

test('verification counts only verified: true with reason valid', async () => {
  const cases: [unknown, boolean][] = [
    [{ verified: true, reason: 'valid' }, true],
    [{ verified: true, reason: 'unknown_key' }, false],
    [{ verified: true }, false],
    [{ verified: false, reason: 'valid' }, false],
    [{ verified: 'true', reason: 'valid' }, false],
    [null, false],
  ];
  for (const [verification, expected] of cases) {
    const listedBody = {
      status: 'ahead',
      base_commit: { sha: A },
      merge_base_commit: { sha: A },
      total_commits: 1,
      commits: [{ ...listed(B, A), commit: { ...listed(B, A).commit, verification } }],
      files: [{ filename: 'README.md', status: 'modified' }],
    };
    const { t } = setup(
      (p) => (p.startsWith(`/compare/${A}...${B}`) ? json(listedBody) : undefined),
      () => json({ ...gitCommit(C, T, A), verification }, 201),
    );
    const cmp = await t.reads.compareCommits(A, B);
    assert.equal(
      cmp.status === 'ok' && cmp.value.commits[0]?.verified,
      expected,
      JSON.stringify(verification),
    );
    const created = await t.writes.createCommit('m', T, A);
    assert.equal(
      created.status === 'ok' && created.value.verified,
      expected,
      JSON.stringify(verification),
    );
  }
});
