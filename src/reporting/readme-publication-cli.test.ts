/**
 * Unit tests for the README health publication command (ADR-0013 C5E-3):
 * argument validation before network access, disabled operation and
 * aggregate output. Synthetic HTTP adapters only; no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_RESULT_BYTES,
  parsePreflightResult,
  parsePublicationResult,
  parsePublishArgs,
  renderPreflightSummary,
  renderPublicationSummary,
  runPublishCommand,
  type CommandAdapters,
} from './readme-publication-cli.ts';
import {
  serializePreflightResult,
  serializePublicationResult,
  type PreflightResult,
  type PublicationResult,
} from './readme-publication-executor.ts';
import type { HttpResult } from './verdict-cli.ts';

const TOKEN = `ghs_TOKENCANARY${'7'.repeat(24)}`;
const PUBLISH = [
  '--mode',
  'publish',
  '--run-id',
  '46189441934',
  '--run-attempt',
  '1',
  '--prepared-on',
  '2026-11-28',
  '--activation',
  'disabled',
];
const MAINTAIN = [
  '--mode',
  'integrate-main',
  '--prepared-on',
  '2026-11-28',
  '--activation',
  'disabled',
];

const enc = new TextEncoder();
const headers = { location: null, rateLimitRemaining: null, retryAfter: null };

/** Adapters that record every request and answer with a canary-laden server error. */
function adapters(): CommandAdapters & { gets: string[]; sends: string[] } {
  const gets: string[] = [];
  const sends: string[] = [];
  const failure = (): Promise<HttpResult> =>
    Promise.resolve({
      kind: 'response',
      status: 500,
      headers,
      body: enc.encode(JSON.stringify({ message: 'REMOTE-ERROR-CANARY' })),
    });
  return {
    gets,
    sends,
    http: {
      get: (r) => {
        gets.push(r.url);
        return failure();
      },
    },
    send: {
      send: (r) => {
        sends.push(r.url);
        return failure();
      },
    },
  };
}

test('both modes parse with every flag exactly once', () => {
  assert.deepEqual(parsePublishArgs(PUBLISH), {
    mode: 'publish',
    runId: 46189441934,
    runAttempt: 1,
    preparedOn: '2026-11-28',
    activation: 'disabled',
  });
  assert.deepEqual(parsePublishArgs(MAINTAIN), {
    mode: 'integrate-main',
    preparedOn: '2026-11-28',
    activation: 'disabled',
  });
  const enabled = [...MAINTAIN.slice(0, 4), '--activation', 'enabled'];
  assert.equal(parsePublishArgs(enabled)?.activation, 'enabled');
});

test('anything else is a usage error', () => {
  const bad: string[][] = [
    [],
    PUBLISH.slice(0, -2), // activation is required: never defaulted to enabled
    MAINTAIN.slice(0, -2),
    [...PUBLISH, '--activation', 'enabled'],
    PUBLISH.map((a) => (a === 'disabled' ? 'yes' : a)),
    PUBLISH.map((a) => (a === 'disabled' ? 'ENABLED' : a)),
    PUBLISH.map((a) => (a === 'publish' ? 'merge' : a)),
    PUBLISH.map((a) => (a === '46189441934' ? '0' : a)),
    PUBLISH.map((a) => (a === '46189441934' ? '1e3' : a)),
    PUBLISH.map((a) => (a === '1' ? '-1' : a)),
    PUBLISH.map((a) => (a === '2026-11-28' ? '2026-02-30' : a)),
    PUBLISH.map((a) => (a === '2026-11-28' ? 'today' : a)),
    [...MAINTAIN, '--run-id', '1'], // maintenance takes no candidate
    [
      '--mode',
      'publish',
      '--token',
      TOKEN,
      '--prepared-on',
      '2026-11-28',
      '--activation',
      'disabled',
    ],
    [...MAINTAIN.slice(0, 5)],
    ['--mode', 'integrate-main', '--mode', 'integrate-main', '--activation', 'disabled'],
  ];
  for (const argv of bad) assert.equal(parsePublishArgs(argv), undefined, JSON.stringify(argv));
});

test('a usage error or missing token makes no request and prints fixed codes', async () => {
  for (const [argv, token, code, stderr] of [
    [['--mode', 'publish'], TOKEN, 2, 'readme-health-publish: usage\n'],
    [PUBLISH, undefined, 1, 'readme-health-publish: token-missing\n'],
    [PUBLISH, '', 1, 'readme-health-publish: token-missing\n'],
  ] as const) {
    const a = adapters();
    const r = await runPublishCommand(argv, token, a);
    assert.equal(r.exitCode, code);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, stderr);
    assert.deepEqual([a.gets, a.sends], [[], []], 'no network access');
  }
});

test('a disabled run with unavailable state prints one aggregate result and never writes', async () => {
  for (const argv of [PUBLISH, MAINTAIN]) {
    const a = adapters();
    const r = await runPublishCommand(argv, TOKEN, a);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stderr, '');
    assert.deepEqual(a.sends, [], 'no write request');
    const result = parsePublicationResult(r.stdout);
    assert.ok(result, r.stdout);
    assert.equal(result.outcome, 'stopped');
    assert.deepEqual(result.reasons, ['state-unavailable']);
    for (const canary of [TOKEN, 'REMOTE-ERROR-CANARY']) {
      assert.ok(!r.stdout.includes(canary), canary);
    }
  }
});

const SAMPLE: PublicationResult = {
  kind: 'readme-health-publication',
  mode: 'publish',
  outcome: 'disabled',
  reasons: ['publication-disabled'],
  candidate: { runId: 5, runAttempt: 1, sourceSha: 'a'.repeat(40) },
  plannedSteps: ['create-branch', 'commit-section', 'open-pr'],
  completedSteps: [],
  reconciliation: null,
};

test('a result round-trips through the strict parser; anything else is refused', () => {
  assert.deepEqual(parsePublicationResult(serializePublicationResult(SAMPLE)), SAMPLE);
  const bad: unknown[] = [
    { ...SAMPLE, extra: 1 },
    { ...SAMPLE, kind: 'other' },
    { ...SAMPLE, mode: 'merge' },
    { ...SAMPLE, outcome: 'done' },
    { ...SAMPLE, reasons: ['free text from GitHub'] },
    { ...SAMPLE, plannedSteps: ['delete-branch'] },
    { ...SAMPLE, candidate: { ...SAMPLE.candidate, sourceSha: 'main' } },
    { ...SAMPLE, candidate: { runId: 0, runAttempt: 1, sourceSha: null } },
    { ...SAMPLE, reconciliation: { step: 'open-pr', observed: 'maybe' } },
  ];
  for (const value of bad) {
    assert.equal(parsePublicationResult(JSON.stringify(value)), undefined, JSON.stringify(value));
  }
  assert.equal(parsePublicationResult('x'.repeat(MAX_RESULT_BYTES + 1)), undefined);
  assert.equal(parsePublicationResult('{'), undefined);
});

test('the summary states that a disabled run wrote nothing and shows fixed codes only', () => {
  const md = renderPublicationSummary(SAMPLE);
  assert.match(md, /Publication is disabled\.\*\* Nothing was written/);
  assert.match(md, /\| Mode \| `publish` \|/);
  assert.match(md, /`create-branch`, `commit-section`, `open-pr`/);
  const maintenance = renderPublicationSummary({
    ...SAMPLE,
    mode: 'integrate-main',
    outcome: 'stopped',
    reasons: ['maintenance-conflict'],
    candidate: null,
    reconciliation: { step: 'merge-main', observed: 'applied' },
  });
  assert.match(maintenance, /\| Source run \| none \|/);
  assert.match(maintenance, /`merge-main`: `applied`/);
});

/* ------------------------------------------------------------------ *
 * Cross-field consistency
 * ------------------------------------------------------------------ */

const SHA = 'b'.repeat(40);
const STEPS3 = ['create-branch', 'commit-section', 'open-pr'] as const;

function doc(overrides: Partial<PublicationResult>): string {
  return serializePublicationResult({ ...SAMPLE, ...overrides });
}

test('valid partial-success, lost-response and complete results are accepted', () => {
  const accepted: Partial<PublicationResult>[] = [
    // Partial success: a refused PR creation after the commit.
    {
      outcome: 'stopped',
      reasons: ['write-rejected'],
      plannedSteps: [...STEPS3],
      completedSteps: ['create-branch', 'commit-section'],
    },
    // Lost ref-update response during the commit step.
    {
      outcome: 'stopped',
      reasons: ['write-outcome-unknown'],
      plannedSteps: [...STEPS3],
      completedSteps: ['create-branch'],
      reconciliation: { step: 'commit-section', observed: 'applied' },
    },
    // Lost maintenance merge, nothing completed yet.
    {
      mode: 'integrate-main',
      outcome: 'stopped',
      reasons: ['write-outcome-unknown'],
      plannedSteps: ['merge-main', 'update-pr-body'],
      completedSteps: [],
      reconciliation: { step: 'merge-main', observed: 'unknown' },
    },
    // A stop before planning.
    { outcome: 'stopped', reasons: ['state-unavailable'], plannedSteps: [], completedSteps: [] },
    {
      outcome: 'stopped',
      reasons: ['evaluation-invalid'],
      candidate: { runId: 5, runAttempt: 1, sourceSha: null },
    },
    {
      outcome: 'published',
      reasons: [],
      plannedSteps: [...STEPS3],
      completedSteps: [...STEPS3],
      candidate: { runId: 5, runAttempt: 1, sourceSha: SHA },
    },
    { outcome: 'no-op', reasons: ['already-published'], plannedSteps: [], completedSteps: [] },
    { outcome: 'disabled' },
  ];
  for (const overrides of accepted) {
    assert.ok(parsePublicationResult(doc(overrides)), JSON.stringify(overrides));
  }
});

test('contradictory documents are refused', () => {
  const refused: [string, Partial<PublicationResult>][] = [
    ['disabled with completed steps', { outcome: 'disabled', completedSteps: ['create-branch'] }],
    [
      'disabled with a reconciliation',
      { outcome: 'disabled', reconciliation: { step: 'create-branch', observed: 'applied' } },
    ],
    [
      'no-op with completed steps',
      { outcome: 'no-op', plannedSteps: ['open-pr'], completedSteps: ['open-pr'] },
    ],
    [
      'published without a candidate',
      { outcome: 'published', reasons: [], completedSteps: [...STEPS3], candidate: null },
    ],
    [
      'published without a source commit',
      {
        outcome: 'published',
        reasons: [],
        completedSteps: [...STEPS3],
        candidate: { runId: 5, runAttempt: 1, sourceSha: null },
      },
    ],
    [
      'published with steps left over',
      { outcome: 'published', reasons: [], completedSteps: ['create-branch'] },
    ],
    [
      'published with nothing planned',
      { outcome: 'published', reasons: [], plannedSteps: [], completedSteps: [] },
    ],
    [
      'published with a reconciliation',
      {
        outcome: 'published',
        reasons: [],
        plannedSteps: ['create-branch', 'open-pr'],
        completedSteps: ['create-branch'],
        reconciliation: { step: 'open-pr', observed: 'applied' },
      },
    ],
    [
      'completed steps out of order',
      { outcome: 'stopped', completedSteps: ['commit-section', 'create-branch'] },
    ],
    ['completed step not planned', { outcome: 'stopped', completedSteps: ['merge-main'] }],
    [
      'more completed than planned',
      { outcome: 'stopped', plannedSteps: ['open-pr'], completedSteps: ['open-pr', 'open-pr'] },
    ],
    [
      'reconciliation of an already completed step',
      {
        outcome: 'stopped',
        completedSteps: ['create-branch'],
        reconciliation: { step: 'create-branch', observed: 'applied' },
      },
    ],
    [
      'reconciliation skipping ahead',
      {
        outcome: 'stopped',
        completedSteps: ['create-branch'],
        reconciliation: { step: 'open-pr', observed: 'applied' },
      },
    ],
    [
      'reconciliation after every step completed',
      {
        outcome: 'stopped',
        completedSteps: [...STEPS3],
        reconciliation: { step: 'open-pr', observed: 'applied' },
      },
    ],
  ];
  for (const [name, overrides] of refused) {
    assert.equal(parsePublicationResult(doc(overrides)), undefined, name);
  }
});

/* ------------------------------------------------------------------ *
 * C5E-4: preflight mode
 * ------------------------------------------------------------------ */

test('preflight takes only --mode and --activation', () => {
  assert.deepEqual(parsePublishArgs(['--mode', 'preflight', '--activation', 'enabled']), {
    mode: 'preflight',
    activation: 'enabled',
  });
  for (const bad of [
    ['--mode', 'preflight'],
    ['--mode', 'preflight', '--activation', 'enabled', '--prepared-on', '2026-11-29'],
    ['--mode', 'preflight', '--activation', 'enabled', '--run-id', '1'],
    ['--mode', 'preflight', '--activation', 'on'],
  ]) {
    assert.equal(parsePublishArgs(bad), undefined, JSON.stringify(bad));
  }
});

test('a preflight with unavailable state prints an aggregate result and writes nothing', async () => {
  const a = adapters();
  const r = await runPublishCommand(['--mode', 'preflight', '--activation', 'enabled'], TOKEN, a);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(a.sends, []);
  const result = parsePreflightResult(r.stdout);
  assert.ok(result, r.stdout);
  assert.equal(result.outcome, 'stopped');
  assert.deepEqual(result.reasons, ['state-unavailable']);
  for (const canary of [TOKEN, 'REMOTE-ERROR-CANARY']) assert.ok(!r.stdout.includes(canary));
  assert.equal(parsePublicationResult(r.stdout), undefined, 'not a publication result');
});

const PASSED: PreflightResult = {
  kind: 'readme-health-preflight',
  outcome: 'passed',
  reasons: [],
  mainSha: 'c'.repeat(40),
  objects: { tree: 'created-valid', singleParent: 'created-valid', twoParent: 'created-valid' },
  commits: { singleParent: 'd'.repeat(40), twoParent: 'e'.repeat(40) },
};

test('preflight results are strictly validated, including consistency', () => {
  assert.deepEqual(parsePreflightResult(serializePreflightResult(PASSED)), PASSED);
  const accepted: PreflightResult[] = [
    {
      ...PASSED,
      outcome: 'failed',
      reasons: ['preflight-committer-name-mismatch', 'preflight-message-trailing-newline-mismatch'],
      objects: {
        tree: 'created-valid',
        singleParent: 'created-invalid',
        twoParent: 'not-attempted',
      },
      commits: { singleParent: 'd'.repeat(40), twoParent: null },
    },
    {
      ...PASSED,
      outcome: 'stopped',
      reasons: ['write-outcome-unknown'],
      objects: { tree: 'created-valid', singleParent: 'unknown', twoParent: 'not-attempted' },
      commits: { singleParent: null, twoParent: null },
    },
    {
      ...PASSED,
      outcome: 'disabled',
      reasons: ['preflight-disabled'],
      objects: { tree: 'not-attempted', singleParent: 'not-attempted', twoParent: 'not-attempted' },
      commits: { singleParent: null, twoParent: null },
    },
  ];
  for (const r of accepted) assert.deepEqual(parsePreflightResult(serializePreflightResult(r)), r);
  const refused: unknown[] = [
    { ...PASSED, extra: true },
    { ...PASSED, reasons: ['preflight-author-name-mismatch'] },
    { ...PASSED, outcome: 'failed', reasons: ['preflight-identity-mismatch'] },
    { ...PASSED, commits: { singleParent: 'D'.repeat(40), twoParent: 'e'.repeat(40) } },
    { ...PASSED, commits: { singleParent: 'd'.repeat(39), twoParent: 'e'.repeat(40) } },
    { ...PASSED, commits: { singleParent: 'd'.repeat(40), twoParent: 'd'.repeat(40) } },
    { ...PASSED, commits: { singleParent: null, twoParent: 'e'.repeat(40) } },
    { ...PASSED, commits: { singleParent: 'd'.repeat(40) } },
    { ...PASSED, commits: { singleParent: 'd'.repeat(40), twoParent: 'e'.repeat(40), name: 'x' } },
    {
      ...PASSED,
      outcome: 'stopped',
      reasons: ['write-outcome-unknown'],
      objects: { tree: 'created-valid', singleParent: 'unknown', twoParent: 'not-attempted' },
      commits: { singleParent: 'd'.repeat(40), twoParent: null },
    },
    { ...PASSED, commits: { singleParent: 'github-actions[bot]', twoParent: 'e'.repeat(40) } },
    { ...PASSED, objects: { ...PASSED.objects, twoParent: 'created-invalid' } },
    { ...PASSED, mainSha: null },
    { ...PASSED, outcome: 'failed', reasons: [] },
    { ...PASSED, outcome: 'failed', reasons: ['write-rejected'] },
    { ...PASSED, outcome: 'disabled', reasons: ['preflight-disabled'] },
    {
      ...PASSED,
      outcome: 'stopped',
      reasons: ['write-rejected'],
      objects: { tree: 'rejected', singleParent: 'created-valid', twoParent: 'not-attempted' },
    },
    { ...PASSED, objects: { ...PASSED.objects, tree: 'moved-ref' } },
  ];
  for (const r of refused) {
    assert.equal(parsePreflightResult(JSON.stringify(r)), undefined, JSON.stringify(r));
  }
});

test('the preflight summary says no ref or pull request is touched', () => {
  const md = renderPreflightSummary(PASSED);
  assert.match(md, /no branch, ref or pull request is created, moved or edited/);
  assert.match(md, /\| Two-parent commit \| `created-valid` \|/);
  assert.match(md, new RegExp(`\\| Single-parent object \\| \`${'d'.repeat(40)}\` \\|`));
  const none = renderPreflightSummary({
    ...PASSED,
    commits: { singleParent: null, twoParent: null },
  });
  assert.match(none, /\| Two-parent object \| none \|/);
});
