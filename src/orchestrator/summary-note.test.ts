/**
 * Unit tests for the summary note renderer and writer (ADR-0014 section 12,
 * Phase 1). The renderer is driven with typed fields and injection strings;
 * the writer runs against temporary vaults made with `mkdtempSync` under the
 * system temporary directory, through a spy adapter that records every path
 * it is given, and against in-memory failure injections over the real
 * adapter.
 *
 * Every credential-shaped value here is synthetic and is built by string
 * concatenation.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { caseKey } from './path-policy.ts';
import {
  APPROVE_ROUND_TEMPLATE,
  APPROVE_TEMPLATE,
  CHANGE_TYPES,
  COMMAND_IDS,
  COST_PROVIDERS,
  FINDING_IDS,
  NOTE_PLACEHOLDER,
  REVIEW_VERDICTS,
  SUMMARY_FIELDS,
  SUMMARY_LIMITS,
  SUMMARY_REASONS,
  SUMMARY_WRITE_CODES,
  nodeSummaryFs,
  renderSummary,
  writeSummaryNote,
  type RenderOutcome,
  type SummaryFs,
  type SummaryWriteRequest,
} from './summary-note.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const TASK = 'demo-task';
const RUN = '20261201T101500Z-0123abcd';
const FILE_NAME = `${TASK}-${RUN}-summary.md`;
const DIGEST_A = '0123456789abcdef'.repeat(4);
const DIGEST_B = 'fedcba9876543210'.repeat(4);
const DIGEST_C = '1'.repeat(64);
const DIGEST_D = '2'.repeat(64);
const DIGEST_E = '3'.repeat(64);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

type Fields = Record<string, unknown>;

function base(): Fields {
  return {
    task_id: TASK,
    run_id: RUN,
    status: 'awaiting_round_approval',
    review_verdict: 'changes_requested',
    started_at: '2026-12-01T10:15:00Z',
    updated_at: '2026-12-01T10:45:30Z',
    base_commit: COMMIT,
    branch: `feat/orch-${TASK}`,
    repair_round: 1,
    max_repair_rounds: 2,
    task_input_digest: DIGEST_A,
    plan_digest: DIGEST_B,
    round_digests: [
      { round: 1, digest: DIGEST_D },
      { round: 0, digest: DIGEST_C },
    ],
    changes_digest: DIGEST_E,
    approval_command: { command: 'approve-round', round: 1 },
    changed_paths: [
      { path: 'src/b.ts', change: 'modified' },
      { path: 'docs/a \u00e9.md', change: 'added' },
    ],
    findings: [
      { id: 'C2', path: 'src/b.ts', line: 12 },
      { id: 'U', path: null, line: 0 },
      { id: 'outside-scope', path: 'docs/a \u00e9.md', line: 0 },
    ],
    commands: [{ id: 'npm_run_verify', exit_code: 1, duration_ms: 61234 }],
    estimated_cost: [
      { provider: 'claude_code', micro_usd: 2_500_000n },
      { provider: 'openai', micro_usd: 12_345n },
    ],
  };
}

const EXPECTED_TEXT = [
  '# Orchestrator run summary',
  '',
  'Rendered by the local agent orchestrator from typed run fields only (ADR-0014 section 12).',
  'It never holds task text, plan text, round instructions, diffs, command output or model output.',
  '',
  '## Run',
  '',
  '- task_id: `demo-task`',
  '- run_id: `20261201T101500Z-0123abcd`',
  '- status: `awaiting_round_approval`',
  '- pause_reason: (none)',
  '- review_verdict: `changes_requested`',
  '- started_at: `2026-12-01T10:15:00Z`',
  '- updated_at: `2026-12-01T10:45:30Z`',
  `- base_commit: \`${COMMIT}\``,
  '- branch: `feat/orch-demo-task`',
  '- repair_round: `1`',
  '- max_repair_rounds: `2`',
  '- omitted_fields: `0`',
  '',
  '## Digests',
  '',
  `- task_input_digest: \`${DIGEST_A}\``,
  `- plan_digest: \`${DIGEST_B}\``,
  `- round_digest round \`0\`: \`${DIGEST_C}\``,
  `- round_digest round \`1\`: \`${DIGEST_D}\``,
  `- changes_digest: \`${DIGEST_E}\``,
  '',
  '## Approval',
  '',
  '- approval_command:',
  '',
  '```sh',
  `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve-round --task <note> --run-id ${RUN} --round 1 --round-digest ${DIGEST_D}`,
  '```',
  '',
  'Replace `<note>` with the task note path before running the command.',
  '',
  '## Changed paths',
  '',
  '- `added` `docs/a \u00e9.md`',
  '- `modified` `src/b.ts`',
  '',
  '## Findings',
  '',
  '- `C2` `src/b.ts` line `12`',
  '- `U` path withheld line `0`',
  '- `outside-scope` `docs/a \u00e9.md` line `0`',
  '',
  '## Commands',
  '',
  '- `npm_run_verify` exit_code `1` duration_ms `61234`',
  '',
  '## Estimated cost',
  '',
  'Estimated totals per provider from the run budget ledger. These are estimates, not provider charges.',
  '',
  '- `openai` estimated_usd `0.012345`',
  '- `claude_code` estimated_usd `2.500000`',
  '',
].join('\n');

const openAi = (): string => 's' + 'k-' + 'A1b2C3d4E5f6G7h8I9j0K1';
const KEY_TEXT = 'Zq' + '9'.repeat(10) + 'xY' + 'w'.repeat(30);

/** Every injection string carries this sentinel. */
const SENTINEL = 'ZZINJECT';
const INJECTIONS = [
  `\`${SENTINEL}\``,
  `[${SENTINEL}](https://example.invalid/x)`,
  `[[${SENTINEL}]]`,
  `<img src=x onerror=${SENTINEL}>`,
  `${SENTINEL}\nstatus: ready`,
  `${SENTINEL}\r\n# Heading`,
  `\u202e${SENTINEL}`,
  `\u2066${SENTINEL}\u2069`,
  `${SENTINEL}\u0000`,
  `${SENTINEL}\u2028`,
  `${SENTINEL}|col`,
] as const;

/** The only line shapes the template can produce. */
const TEMPLATE_LINES: readonly RegExp[] = [
  /^$/,
  /^# Orchestrator run summary$/,
  /^Rendered by the local agent orchestrator from typed run fields only \(ADR-0014 section 12\)\.$/,
  /^It never holds task text, plan text, round instructions, diffs, command output or model output\.$/,
  /^## (Run|Digests|Approval|Changed paths|Findings|Commands|Estimated cost)$/,
  /^- [a-z_]+: (\(none\)|\(omitted\)|`[A-Za-z0-9_:/.-]+`)$/,
  /^- round_digest round `[0-2]`: `[0-9a-f]{64}`$/,
  /^- approval_command:$/,
  /^```(sh)?$/,
  /^node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts\/orchestrate\.ts approve --task <note> --run-id \d{8}T\d{6}Z-[0-9a-f]{8} --plan-digest [0-9a-f]{64}$/,
  /^node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts\/orchestrate\.ts approve-round --task <note> --run-id \d{8}T\d{6}Z-[0-9a-f]{8} --round [0-2] --round-digest [0-9a-f]{64}$/,
  /^Replace `<note>` with the task note path before running the command\.$/,
  /^\((none|omitted)\)$/,
  /^- `(added|modified|removed)` `[^`[\]|<\\]+`$/u,
  /^- `[A-Za-z0-9_-]+` (path withheld|`[^`[\]|<\\]+`) line `\d+`$/u,
  /^- `(npm_ci|npm_run_verify|npm_test)` exit_code `\d+` duration_ms `\d+`$/,
  /^Estimated totals per provider from the run budget ledger\. These are estimates, not provider charges\.$/,
  /^- `(openai|claude_code)` estimated_usd `\d+\.\d{6}`$/,
];

function render(fields: unknown, key?: Uint8Array): Extract<RenderOutcome, { ok: true }> {
  const outcome = renderSummary(fields, key === undefined ? {} : { key });
  assert.equal(outcome.ok, true);
  assert.ok(outcome.ok);
  return outcome;
}

/** No free text: every line is a template line, and no control or format character appears. */
function assertTemplateOnly(text: string): void {
  for (const line of text.split('\n')) {
    assert.ok(
      TEMPLATE_LINES.some((pattern) => pattern.test(line)),
      `line outside the template: ${JSON.stringify(line)}`,
    );
  }
  assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u.test(text.replaceAll('\n', '')), false);
  assert.equal(text.includes(SENTINEL), false);
}

function withField(name: string, value: unknown): Fields {
  return { ...base(), [name]: value };
}

function lineOf(text: string, prefix: string): string | undefined {
  return text.split('\n').find((line) => line.startsWith(prefix));
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

test('code lists are fixed and frozen', () => {
  for (const list of [
    SUMMARY_FIELDS,
    SUMMARY_REASONS,
    REVIEW_VERDICTS,
    CHANGE_TYPES,
    FINDING_IDS,
    COMMAND_IDS,
    COST_PROVIDERS,
    SUMMARY_WRITE_CODES,
    SUMMARY_LIMITS,
  ]) {
    assert.ok(Object.isFrozen(list));
  }
  assert.deepEqual(
    [...SUMMARY_REASONS],
    [
      'budget_insufficient',
      'cost_not_estimable',
      'repair_limit_reached',
      'summary_collision',
      'path_violation',
      'symlink_escape',
      'credential_finding',
      'unclear_origin',
      'writer_may_be_active',
      'tool_path_not_approved',
      'npm_builtin_config_present',
      'project_npmrc_present',
      'npm_ancestor_bin_present',
    ],
  );
});

test('a valid record renders the fixed template exactly', () => {
  const outcome = render(base());
  assert.equal(outcome.text, EXPECTED_TEXT);
  assert.equal(outcome.omittedFields, 0);
  assert.equal(outcome.fileName, FILE_NAME);
  assert.ok(Object.isFrozen(outcome));
  assertTemplateOnly(outcome.text);
});

test('rendering is deterministic whatever the key and list order', () => {
  const fields = base();
  const reversed = Object.fromEntries(Object.entries(fields).reverse());
  reversed.changed_paths = [...(fields.changed_paths as unknown[])].reverse();
  reversed.estimated_cost = [...(fields.estimated_cost as unknown[])].reverse();
  assert.equal(render(reversed).text, EXPECTED_TEXT);
  assert.equal(render(base()).text, render(base()).text);
});

test('absent optional fields show (none) and are not counted; undefined counts as absent', () => {
  const minimal: Fields = {
    task_id: TASK,
    run_id: RUN,
    status: 'planning',
    started_at: '2026-12-01T10:15:00Z',
    updated_at: '2026-12-01T10:15:00Z',
    repair_round: 0,
    max_repair_rounds: 0,
    task_input_digest: DIGEST_A,
    plan_digest: undefined,
  };
  const outcome = render(minimal);
  assert.equal(outcome.omittedFields, 0);
  for (const name of [
    'pause_reason',
    'review_verdict',
    'base_commit',
    'branch',
    'plan_digest',
    'round_digest',
    'changes_digest',
    'approval_command',
  ]) {
    assert.equal(lineOf(outcome.text, `- ${name}:`), `- ${name}: (none)`);
  }
  assert.equal(outcome.text.split('\n').filter((line) => line === '(none)').length, 4);
  assertTemplateOnly(outcome.text);
});

test('each value that fails its type is left out and counted', () => {
  const cases: readonly (readonly [string, unknown, number])[] = [
    ['task_id', 'Demo_Task', 2], // branch can no longer be checked
    ['task_id', 'x'.repeat(49), 2],
    ['run_id', '20261201T101500Z-0123ABCD', 2], // approval needs the run id
    ['status', 'done', 2], // approval needs the status
    ['review_verdict', 'approved', 1],
    ['started_at', '2026-02-30T00:00:00Z', 1],
    ['started_at', '2026-12-01 10:15:00Z', 1],
    ['updated_at', '2026-12-01T10:14:59Z', 1], // before started_at
    ['updated_at', 1_764_584_100, 1],
    ['base_commit', COMMIT.toUpperCase(), 1],
    ['base_commit', COMMIT.slice(1), 1],
    ['branch', 'feat/orch-other', 1],
    ['branch', 'main', 1],
    ['repair_round', 3, 2], // approval needs the round
    ['repair_round', 1.5, 2],
    ['repair_round', '1', 2],
    ['max_repair_rounds', 0, 2], // repair_round 1 is now above it
    ['max_repair_rounds', -1, 1],
    ['task_input_digest', 'g'.repeat(64), 1],
    ['plan_digest', DIGEST_B.slice(1), 1],
    ['changes_digest', DIGEST_A.toUpperCase(), 1],
    ['round_digests', 'not a list', 2], // approval needs the round digest
    ['pause_reason', 'budget_insufficient', 1], // status is not paused_for_human
    ['pause_reason', 'credential_finding', 1], // status is not blocked
    ['approval_command', { command: 'approve' }, 1], // status awaits a round
    ['approval_command', 'approve', 1],
    ['changed_paths', {}, 1],
    ['findings', 'none', 1],
    ['commands', null, 1],
    ['estimated_cost', 12, 1],
  ];
  for (const [name, value, omitted] of cases) {
    const outcome = render(withField(name, value));
    assert.equal(outcome.omittedFields, omitted, `${name}: ${String(value)}`);
    assert.equal(lineOf(outcome.text, '- omitted_fields:'), `- omitted_fields: \`${omitted}\``);
    assertTemplateOnly(outcome.text);
    if (typeof value === 'string' && value.length > 2) {
      assert.equal(outcome.text.includes(`\`${value}\``), false, `${name} rendered raw`);
    }
  }
});

test('an absent required field is counted and shown as (omitted)', () => {
  for (const name of [
    'task_id',
    'run_id',
    'status',
    'started_at',
    'updated_at',
    'repair_round',
    'max_repair_rounds',
    'task_input_digest',
  ]) {
    const fields = base();
    delete fields[name];
    const outcome = render(fields);
    assert.ok(outcome.omittedFields >= 1, name);
    assert.equal(lineOf(outcome.text, `- ${name}:`), `- ${name}: (omitted)`);
  }
  const noRun = base();
  delete noRun.run_id;
  assert.equal(render(noRun).fileName, null);
});

test('no free text is rendered from any field, element or key', () => {
  for (const injection of INJECTIONS) {
    const fields: Fields = {};
    for (const name of SUMMARY_FIELDS) {
      fields[name] = injection;
    }
    fields[injection] = injection;
    const outcome = render(fields);
    assertTemplateOnly(outcome.text);
    assert.equal(outcome.omittedFields, SUMMARY_FIELDS.length + 1);
    assert.equal(outcome.fileName, null);

    const nested = base();
    nested.changed_paths = [
      { path: `src/${injection}`, change: 'added' },
      { path: 'src/ok.ts', change: injection },
      { path: 'src/extra.ts', change: 'added', note: injection },
    ];
    nested.findings = [
      { id: injection, path: 'src/b.ts', line: 1 },
      { id: 'C2', path: `src/${injection}`, line: 1 },
      { id: 'C2', path: 'src/b.ts', line: injection },
    ];
    nested.commands = [{ id: injection, exit_code: 0, duration_ms: 1 }];
    nested.estimated_cost = [{ provider: injection, micro_usd: 1n }];
    nested.round_digests = [{ round: 0, digest: injection }];
    nested.approval_command = { command: 'approve-round', round: 1, task: injection };
    const inner = render(nested);
    assertTemplateOnly(inner.text);
    assert.equal(inner.omittedFields, 3 + 3 + 1 + 1 + 1 + 1);
  }
});

test('changed paths follow the section 9 rules and exclude Markdown-active characters', () => {
  const rejected = [
    '',
    '/abs/path.ts',
    '~/notes.md',
    'a\\b.ts',
    'a//b.ts',
    './a.ts',
    'a/../b.ts',
    'src/a`b.ts',
    'src/[x].ts',
    'src/a]b.ts',
    'src/a|b.ts',
    'src/<b>.ts',
    'src/a\nb.ts',
    'src/a\rb.ts',
    'src/a\u0000b.ts',
    'src/a\u007fb.ts',
    'src/a\u0085b.ts',
    'src/a\u202eb.ts',
    'src/a\u2066b.ts',
    'src/a\u200bb.ts',
    'src/a\ufeffb.ts',
    'src/a\u2028b.ts',
    'src/a\ue000b.ts',
    'src/a\ud800b.ts',
    'cafe\u0301.md',
    ' lead.ts',
    'trail.ts ',
    'x'.repeat(4097),
    Array.from({ length: 65 }, () => 'd').join('/'),
    `src/${openAi()}.ts`,
    42,
  ];
  for (const path of rejected) {
    const outcome = render(withField('changed_paths', [{ path, change: 'added' }]));
    assert.equal(outcome.omittedFields, 1, JSON.stringify(path));
    // The section shows that its only entry was left out, not that it was empty.
    assert.equal(outcome.text.split('\n').filter((line) => line === '(omitted)').length, 1);
    assert.equal(outcome.text.includes('\n(none)\n'), false);
    assertTemplateOnly(outcome.text);
  }
  const accepted = ['README.md', 'docs/r\u00e9sum\u00e9 (1).md', 'src/**/odd*.ts', 'a/b c/d.ts'];
  const outcome = render(
    withField(
      'changed_paths',
      accepted.map((path) => ({ path, change: 'removed' })),
    ),
  );
  assert.equal(outcome.omittedFields, 0);
  for (const path of accepted) {
    assert.ok(outcome.text.includes(`- \`removed\` \`${path}\``));
  }
});

test('a summary path holding the key is left out when the key is given', () => {
  const fields = withField('changed_paths', [{ path: `src/${KEY_TEXT}.ts`, change: 'added' }]);
  assert.equal(render(fields).omittedFields, 0);
  const keyed = render(fields, Buffer.from(KEY_TEXT, 'utf8'));
  assert.equal(keyed.omittedFields, 1);
  assert.equal(keyed.text.includes(KEY_TEXT), false);
  assert.deepEqual(renderSummary(base(), { key: Buffer.from('short') }), {
    ok: false,
    code: 'scan_key_invalid',
  });
});

test('duplicates and elements past a cap are counted; past-cap elements are never read', () => {
  const duplicates = base();
  duplicates.changed_paths = [
    { path: 'a.ts', change: 'added' },
    { path: 'a.ts', change: 'modified' },
  ];
  duplicates.round_digests = [
    { round: 1, digest: DIGEST_D },
    { round: 1, digest: DIGEST_C },
  ];
  duplicates.estimated_cost = [
    { provider: 'openai', micro_usd: 1n },
    { provider: 'openai', micro_usd: 2n },
  ];
  const outcome = render(duplicates);
  assert.equal(outcome.omittedFields, 3);
  assert.ok(outcome.text.includes('- `added` `a.ts`'));

  const cap = SUMMARY_LIMITS.maxCommands;
  const commands: unknown[] = Array.from({ length: cap }, () => ({
    id: 'npm_test',
    exit_code: 0,
    duration_ms: 5,
  }));
  let reads = 0;
  for (let index = cap; index < cap + 5; index++) {
    Object.defineProperty(commands, index, {
      enumerable: true,
      configurable: true,
      get() {
        reads++;
        return { id: 'npm_test', exit_code: 0, duration_ms: 5 };
      },
    });
  }
  const capped = render(withField('commands', commands));
  assert.equal(reads, 0);
  assert.equal(capped.omittedFields, 5);

  const paths = Array.from({ length: SUMMARY_LIMITS.maxChangedPaths + 1 }, (_, i) => ({
    path: `f/${String(i)}.ts`,
    change: 'added',
  }));
  assert.equal(render(withField('changed_paths', paths)).omittedFields, 1);
});

test('accessors are never invoked and proxies or non-plain values are refused', () => {
  let calls = 0;
  const fields = base();
  Object.defineProperty(fields, 'status', {
    enumerable: true,
    get() {
      calls++;
      return 'planning';
    },
  });
  const element = {};
  Object.defineProperty(element, 'path', {
    enumerable: true,
    get() {
      calls++;
      return 'src/a.ts';
    },
  });
  Object.defineProperty(element, 'change', { enumerable: true, value: 'added' });
  const withHole: unknown[] = [element];
  withHole[2] = { path: 'b.ts', change: 'added' };
  fields.changed_paths = withHole;
  const outcome = render(fields);
  assert.equal(calls, 0);
  // status (+ approval, which needs it), the accessor element and the hole.
  assert.equal(outcome.omittedFields, 4);

  const trap = new Proxy(base(), {
    get() {
      calls++;
      return 'x';
    },
  });
  assert.deepEqual(renderSummary(trap), { ok: false, code: 'summary_input_invalid' });
  for (const value of [null, [], 'text', 5, new (class Fields {})(), new Map()]) {
    assert.deepEqual(renderSummary(value), { ok: false, code: 'summary_input_invalid' });
  }
  const tooMany = base();
  for (let i = 0; i < 64; i++) {
    tooMany[`k${String(i)}`] = i;
  }
  assert.deepEqual(renderSummary(tooMany), { ok: false, code: 'summary_input_invalid' });
  const proxiedList = render(withField('findings', new Proxy([], {})));
  assert.equal(proxiedList.omittedFields, 1);
  const symbolKey = base();
  (symbolKey as Record<symbol, unknown>)[Symbol('note')] = SENTINEL;
  assert.equal(render(symbolKey).omittedFields, 1);
  assert.equal(render(Object.assign(Object.create(null) as Fields, base())).omittedFields, 0);
  assert.equal(calls, 0);
});

test('findings, commands and costs take only typed values', () => {
  const findings = render(
    withField('findings', [
      { id: 'C5', path: 'a.ts', line: 1 },
      { id: 'C1', path: 'a.ts', line: -1 },
      { id: 'C1', path: 'a.ts', line: 1.5 },
      { id: 'C1', path: '../a.ts', line: 1 },
      { id: 'C1', line: 1 },
      { id: 'symlink_escape', path: 'link', line: 0 },
      { id: 'C4', path: null, line: 7 },
    ]),
  );
  assert.equal(findings.omittedFields, 5);
  assert.ok(findings.text.includes('- `symlink_escape` `link` line `0`'));
  assert.ok(findings.text.includes('- `C4` path withheld line `7`'));

  const commands = render(
    withField('commands', [
      { id: 'npm_ci', exit_code: 0, duration_ms: 0 },
      { id: 'npm_test', exit_code: 255, duration_ms: SUMMARY_LIMITS.maxDurationMs },
      { id: 'npm_test', exit_code: 256, duration_ms: 1 },
      { id: 'npm_test', exit_code: -1, duration_ms: 1 },
      { id: 'npm_test', exit_code: 0, duration_ms: SUMMARY_LIMITS.maxDurationMs + 1 },
      { id: 'git_push', exit_code: 0, duration_ms: 1 },
      { id: 'npm_test', exit_code: 0n, duration_ms: 1 },
    ]),
  );
  assert.equal(commands.omittedFields, 5);

  const costs = (micro: unknown): RenderOutcome =>
    renderSummary(withField('estimated_cost', [{ provider: 'openai', micro_usd: micro }]));
  const shown = (micro: unknown): string | undefined => {
    const outcome = costs(micro);
    return outcome.ok ? lineOf(outcome.text, '- `openai`') : undefined;
  };
  assert.equal(shown(0n), '- `openai` estimated_usd `0.000000`');
  assert.equal(shown(1n), '- `openai` estimated_usd `0.000001`');
  assert.equal(shown(12_345_678n), '- `openai` estimated_usd `12.345678`');
  assert.equal(shown(SUMMARY_LIMITS.maxMicroUsd), '- `openai` estimated_usd `1000000.000000`');
  for (const bad of [-1n, SUMMARY_LIMITS.maxMicroUsd + 1n, 5, '5']) {
    const outcome = costs(bad);
    assert.ok(outcome.ok && outcome.omittedFields === 1);
  }
  const unknown = render(withField('estimated_cost', [{ provider: 'anthropic', micro_usd: 1n }]));
  assert.equal(unknown.omittedFields, 1);
});

test('pause reasons must agree with the status', () => {
  const paused = render({
    ...withField('status', 'paused_for_human'),
    pause_reason: 'repair_limit_reached',
    approval_command: undefined,
  });
  assert.equal(paused.omittedFields, 0);
  assert.equal(lineOf(paused.text, '- pause_reason:'), '- pause_reason: `repair_limit_reached`');
  const blocked = render({
    ...withField('status', 'blocked'),
    pause_reason: 'credential_finding',
    approval_command: undefined,
  });
  assert.equal(blocked.omittedFields, 0);
  const wrong = render({
    ...withField('status', 'blocked'),
    pause_reason: 'summary_collision',
    approval_command: undefined,
  });
  assert.equal(wrong.omittedFields, 1);
});

// ---------------------------------------------------------------------------
// Approval command
// ---------------------------------------------------------------------------

test('the approval templates hold only fixed text, slots and the <note> placeholder', () => {
  assert.equal(
    APPROVE_TEMPLATE,
    'node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve --task <note> --run-id {run_id} --plan-digest {plan_digest}',
  );
  assert.equal(
    APPROVE_ROUND_TEMPLATE,
    'node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve-round --task <note> --run-id {run_id} --round {round} --round-digest {round_digest}',
  );
  assert.equal(NOTE_PLACEHOLDER, '<note>');
});

test('approve is filled only with the validated run id and plan digest', () => {
  const fields = {
    ...withField('status', 'awaiting_plan_approval'),
    approval_command: { command: 'approve' },
  };
  const outcome = render(fields);
  assert.equal(outcome.omittedFields, 0);
  const command = outcome.text.split('\n').find((line) => line.startsWith('node '));
  assert.equal(
    command,
    APPROVE_TEMPLATE.replace('{run_id}', RUN).replace('{plan_digest}', DIGEST_B),
  );
  assert.equal(command?.split('<').length, 2);
  assert.equal(command?.includes('{'), false);
  assertTemplateOnly(outcome.text);
});

test('approve-round is filled only with the validated run id, round and round digest', () => {
  const outcome = render(base());
  const command = outcome.text.split('\n').find((line) => line.startsWith('node '));
  assert.equal(
    command,
    APPROVE_ROUND_TEMPLATE.replace('{run_id}', RUN)
      .replace('{round}', '1')
      .replace('{round_digest}', DIGEST_D),
  );
});

test('an approval command that does not fit the run is left out', () => {
  const planWaiting = withField('status', 'awaiting_plan_approval');
  const cases: Fields[] = [
    { ...planWaiting, approval_command: { command: 'approve', round: 0 } },
    { ...planWaiting, approval_command: { command: 'approve' }, plan_digest: undefined },
    { ...planWaiting, approval_command: { command: 'approve-round', round: 1 } },
    withField('approval_command', { command: 'approve-round', round: 0 }),
    withField('approval_command', { command: 'approve-round', round: '1' }),
    withField('approval_command', { command: 'approve-round' }),
    withField('approval_command', { command: 'approve_round', round: 1 }),
    withField('approval_command', { command: 'approve-round', round: 1, task: '/vault/x.md' }),
    { ...base(), round_digests: [{ round: 0, digest: DIGEST_C }] },
    withField('status', 'implementing'),
  ];
  for (const fields of cases) {
    const outcome = render(fields);
    assert.equal(lineOf(outcome.text, '- approval_command:'), '- approval_command: (omitted)');
    assert.equal(outcome.text.includes('scripts/orchestrate.ts'), false);
    assert.equal(outcome.omittedFields, 1);
  }
});

// ---------------------------------------------------------------------------
// Writer: temporary vault
// ---------------------------------------------------------------------------

const UID = process.getuid?.() ?? -1;
const TASK_FOLDER = '07-Claude-Prompts/HumanInLoopDev';
const SUMMARY_FOLDER = `${TASK_FOLDER}/summaries`;
const NOTE_TEXT = '---\ntask_id: demo-task\nstatus: ready\n---\n\n## Goal\n\nKeep me.\n';

interface Vault {
  readonly root: string;
  readonly summaryDir: string;
  readonly notePath: string;
}

function makeVault(t: TestContext, noteName = 'demo-task.md'): Vault {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'orch-summary-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, SUMMARY_FOLDER), { recursive: true });
  const notePath = join(root, TASK_FOLDER, noteName);
  writeFileSync(notePath, NOTE_TEXT, { mode: 0o644 });
  return { root, summaryDir: join(root, SUMMARY_FOLDER), notePath };
}

interface NoteState {
  readonly hex: string;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mode: bigint;
  readonly nlink: bigint;
}

function noteState(path: string): NoteState {
  const stats = lstatSync(path, { bigint: true });
  return {
    hex: readFileSync(path).toString('hex'),
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    ino: stats.ino,
    size: stats.size,
    mode: stats.mode,
    nlink: stats.nlink,
  };
}

interface Spy {
  readonly fs: SummaryFs;
  readonly paths: string[];
  readonly calls: string[];
}

/** Records every path and every call, then delegates (with optional overrides). */
function spy(overrides: Partial<SummaryFs> = {}): Spy {
  const paths: string[] = [];
  const calls: string[] = [];
  const real = { ...nodeSummaryFs, ...overrides };
  const fs: SummaryFs = {
    lstat: (path) => {
      calls.push('lstat');
      paths.push(path);
      return real.lstat(path);
    },
    realpath: (path) => {
      calls.push('realpath');
      paths.push(path);
      return real.realpath(path);
    },
    createExclusive: (path, mode) => {
      calls.push('createExclusive');
      paths.push(path);
      return real.createExclusive(path, mode);
    },
    fchmod: (fd, mode) => {
      calls.push('fchmod');
      real.fchmod(fd, mode);
    },
    fstat: (fd) => {
      calls.push('fstat');
      return real.fstat(fd);
    },
    write: (fd, bytes, offset, length) => {
      calls.push('write');
      return real.write(fd, bytes, offset, length);
    },
    fsync: (fd) => {
      calls.push('fsync');
      real.fsync(fd);
    },
    close: (fd) => {
      calls.push('close');
      real.close(fd);
    },
  };
  return { fs, paths, calls };
}

function request(vault: Vault, overrides: Partial<SummaryWriteRequest> = {}): SummaryWriteRequest {
  return {
    vaultRoot: vault.root,
    summaryFolder: SUMMARY_FOLDER,
    uid: UID,
    taskNotePath: vault.notePath,
    summary: base(),
    ...overrides,
  };
}

/** The writer never named the task note, and the note is byte- and metadata-identical. */
function assertNoteUntouched(vault: Vault, before: NoteState, recorded: Spy): void {
  assert.deepEqual(noteState(vault.notePath), before);
  const noteKey = caseKey(vault.notePath);
  for (const path of recorded.paths) {
    assert.notEqual(path, vault.notePath);
    assert.notEqual(caseKey(path), noteKey);
  }
}

test('the real adapter offers only lookups and one exclusive create', () => {
  assert.deepEqual(Object.keys(nodeSummaryFs).sort(), [
    'close',
    'createExclusive',
    'fchmod',
    'fstat',
    'fsync',
    'lstat',
    'realpath',
    'write',
  ]);
  assert.ok(Object.isFrozen(nodeSummaryFs));
});

test('a summary is created once with mode 0600 and the note is untouched', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy();
  const outcome = writeSummaryNote(recorded.fs, request(vault));
  assert.deepEqual(outcome, {
    ok: true,
    code: 'summary_created',
    fileName: FILE_NAME,
    omittedFields: 0,
  });
  const target = join(vault.summaryDir, FILE_NAME);
  assert.equal(readFileSync(target, 'utf8'), EXPECTED_TEXT);
  assert.equal(lstatSync(target).mode & 0o777, 0o600);
  assert.equal(recorded.calls.filter((call) => call === 'createExclusive').length, 1);
  assert.equal(recorded.calls.filter((call) => call === 'close').length, 1);
  assertNoteUntouched(vault, before, recorded);
});

test('an existing summary is a collision: nothing is written, renamed or retried', (t) => {
  const vault = makeVault(t);
  const target = join(vault.summaryDir, FILE_NAME);
  writeFileSync(target, 'earlier summary\n');
  const before = noteState(vault.notePath);
  const recorded = spy();
  assert.deepEqual(writeSummaryNote(recorded.fs, request(vault)), {
    ok: false,
    code: 'summary_collision',
  });
  assert.equal(readFileSync(target, 'utf8'), 'earlier summary\n');
  assert.equal(recorded.calls.filter((call) => call === 'createExclusive').length, 1);
  assert.equal(recorded.calls.includes('write'), false);
  assertNoteUntouched(vault, before, recorded);
});

test('a symlink at the summary path is never followed', (t) => {
  const vault = makeVault(t);
  const target = join(vault.summaryDir, FILE_NAME);
  symlinkSync(vault.notePath, target);
  const before = noteState(vault.notePath);
  const recorded = spy();
  assert.deepEqual(writeSummaryNote(recorded.fs, request(vault)), {
    ok: false,
    code: 'summary_collision',
  });
  assert.ok(lstatSync(target).isSymbolicLink());
  assertNoteUntouched(vault, before, recorded);

  const other = makeVault(t);
  const dangling = join(other.root, 'elsewhere.md');
  symlinkSync(dangling, join(other.summaryDir, FILE_NAME));
  const otherBefore = noteState(other.notePath);
  const otherSpy = spy();
  assert.equal(writeSummaryNote(otherSpy.fs, request(other)).code, 'summary_collision');
  assert.equal(existsSync(dangling), false);
  assertNoteUntouched(other, otherBefore, otherSpy);
});

test('a scan finding refuses creation before any file-system call', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy();
  // The key equals a rendered digest, so C1 finds it in the summary text.
  const keyed = writeSummaryNote(
    recorded.fs,
    request(vault, { key: Buffer.from(DIGEST_A, 'utf8') }),
  );
  assert.equal(keyed.code, 'summary_scan_refused');
  assert.ok(keyed.code === 'summary_scan_refused');
  assert.deepEqual(
    keyed.findings.map((f) => [f.check, f.path, f.line]),
    [['C1', FILE_NAME, 23]],
  );
  assert.equal(JSON.stringify(keyed).includes(DIGEST_A), false);
  // A task id of `sk` puts the C2 shape in the file name; the name is withheld.
  const named = writeSummaryNote(
    recorded.fs,
    request(vault, { summary: { ...base(), task_id: 'sk', branch: undefined } }),
  );
  assert.equal(named.code, 'summary_scan_refused');
  assert.ok(named.code === 'summary_scan_refused');
  assert.deepEqual(
    named.findings.map((f) => [f.check, f.path, f.line]),
    [['C2', null, 0]],
  );
  assert.deepEqual(recorded.calls, []);
  assert.equal(existsSync(join(vault.summaryDir, FILE_NAME)), false);
  assertNoteUntouched(vault, before, recorded);
});

test('the summary folder must already exist inside the vault root and is never created', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy();
  const missing = writeSummaryNote(recorded.fs, request(vault, { summaryFolder: 'Summaries' }));
  assert.deepEqual(missing, { ok: false, code: 'summary_folder_invalid' });
  assert.equal(existsSync(join(vault.root, 'Summaries')), false);

  symlinkSync(join(vault.root, TASK_FOLDER), join(vault.root, 'linked'));
  const linked = writeSummaryNote(recorded.fs, request(vault, { summaryFolder: 'linked' }));
  assert.deepEqual(linked, { ok: false, code: 'summary_folder_invalid' });

  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orch-outside-')));
  t.after(() => {
    rmSync(outside, { recursive: true, force: true });
  });
  symlinkSync(outside, join(vault.root, 'escape'));
  const escaped = writeSummaryNote(recorded.fs, request(vault, { summaryFolder: 'escape' }));
  assert.deepEqual(escaped, { ok: false, code: 'summary_folder_invalid' });
  assert.equal(existsSync(join(outside, FILE_NAME)), false);

  writeFileSync(join(vault.root, 'plain-file'), 'x');
  const notDirectory = writeSummaryNote(
    recorded.fs,
    request(vault, { summaryFolder: 'plain-file' }),
  );
  assert.deepEqual(notDirectory, { ok: false, code: 'summary_folder_invalid' });

  const wrongOwner = writeSummaryNote(recorded.fs, request(vault, { uid: UID + 1 }));
  assert.deepEqual(wrongOwner, { ok: false, code: 'vault_root_invalid' });
  assert.equal(recorded.calls.includes('createExclusive'), false);
  assertNoteUntouched(vault, before, recorded);
});

test('invalid requests and records are refused before any file-system call', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy();
  const requests: [SummaryWriteRequest, string][] = [
    [request(vault, { vaultRoot: 'relative/vault' }), 'request_invalid'],
    [request(vault, { summaryFolder: `${TASK_FOLDER}/../x` }), 'request_invalid'],
    [request(vault, { summaryFolder: `/${SUMMARY_FOLDER}` }), 'request_invalid'],
    [request(vault, { summaryFolder: '' }), 'request_invalid'],
    [request(vault, { uid: -1 }), 'request_invalid'],
    [request(vault, { taskNotePath: 'note.md' }), 'request_invalid'],
    [request(vault, { key: Buffer.from('short') }), 'request_invalid'],
    [request(vault, { summary: 'text' }), 'summary_input_invalid'],
    [request(vault, { summary: withField('run_id', 'bad') }), 'summary_identity_invalid'],
  ];
  for (const [input, code] of requests) {
    assert.deepEqual(writeSummaryNote(recorded.fs, input), { ok: false, code });
  }
  assert.deepEqual(writeSummaryNote(recorded.fs, null as unknown as SummaryWriteRequest), {
    ok: false,
    code: 'request_invalid',
  });
  assert.deepEqual(recorded.calls, []);
  assertNoteUntouched(vault, before, recorded);
});

test('a task note with the summary name is a collision without naming the note', (t) => {
  for (const noteName of [FILE_NAME, FILE_NAME.toUpperCase().replace('.MD', '.md')]) {
    const vault = makeVault(t, noteName);
    const before = noteState(vault.notePath);
    const recorded = spy();
    const outcome = writeSummaryNote(recorded.fs, request(vault, { summaryFolder: TASK_FOLDER }));
    assert.deepEqual(outcome, { ok: false, code: 'summary_collision' });
    assert.equal(recorded.calls.includes('createExclusive'), false);
    assertNoteUntouched(vault, before, recorded);
  }
});

test('a summary beside the task note in the task folder leaves the note untouched', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy();
  const outcome = writeSummaryNote(recorded.fs, request(vault, { summaryFolder: TASK_FOLDER }));
  assert.equal(outcome.code, 'summary_created');
  assert.equal(readFileSync(join(vault.root, TASK_FOLDER, FILE_NAME), 'utf8'), EXPECTED_TEXT);
  assertNoteUntouched(vault, before, recorded);
});

// ---------------------------------------------------------------------------
// Writer: injected failures
// ---------------------------------------------------------------------------

test('short writes are continued until every byte is written', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const recorded = spy({
    write: (fd, bytes, offset) => nodeSummaryFs.write(fd, bytes, offset, 1),
  });
  assert.equal(writeSummaryNote(recorded.fs, request(vault)).code, 'summary_created');
  assert.equal(readFileSync(join(vault.summaryDir, FILE_NAME), 'utf8'), EXPECTED_TEXT);
  assertNoteUntouched(vault, before, recorded);
});

test('write, fsync, fstat and close failures leave the file in place and close once', (t) => {
  const failures: [string, Partial<SummaryFs>][] = [
    [
      'write throws',
      {
        write: () => {
          throw new Error('EIO');
        },
      },
    ],
    ['write makes no progress', { write: () => 0 }],
    [
      'fsync throws',
      {
        fsync: () => {
          throw new Error('EIO');
        },
      },
    ],
    ['fstat shows a second link', { fstat: (fd) => ({ ...nodeSummaryFs.fstat(fd), nlink: 2 }) }],
    [
      'close throws',
      {
        close: (fd) => {
          nodeSummaryFs.close(fd);
          throw new Error('EIO');
        },
      },
    ],
  ];
  for (const [name, override] of failures) {
    const vault = makeVault(t);
    const before = noteState(vault.notePath);
    const recorded = spy(override);
    const outcome = writeSummaryNote(recorded.fs, request(vault));
    assert.deepEqual(outcome, { ok: false, code: 'summary_write_failed' }, name);
    assert.equal(recorded.calls.filter((call) => call === 'close').length, 1, name);
    assert.ok(existsSync(join(vault.summaryDir, FILE_NAME)), name);
    assertNoteUntouched(vault, before, recorded);
  }
});

test('a failed create and an unverifiable result are reported', (t) => {
  const vault = makeVault(t);
  const before = noteState(vault.notePath);
  const failing = spy({
    createExclusive: () => {
      throw new Error('EACCES');
    },
  });
  assert.deepEqual(writeSummaryNote(failing.fs, request(vault)), {
    ok: false,
    code: 'summary_create_failed',
  });
  assert.equal(existsSync(join(vault.summaryDir, FILE_NAME)), false);
  assertNoteUntouched(vault, before, failing);

  const target = join(vault.summaryDir, FILE_NAME);
  const swapped = spy({
    lstat: (path) => {
      const info = nodeSummaryFs.lstat(path);
      return path === target && info !== undefined ? { ...info, identity: '0:0' } : info;
    },
  });
  assert.deepEqual(writeSummaryNote(swapped.fs, request(vault)), {
    ok: false,
    code: 'summary_unverified',
  });
  assertNoteUntouched(vault, before, swapped);
});

test('every writer outcome is frozen', (t) => {
  const vault = makeVault(t);
  const created = writeSummaryNote(nodeSummaryFs, request(vault));
  const collision = writeSummaryNote(nodeSummaryFs, request(vault));
  const refused = writeSummaryNote(
    nodeSummaryFs,
    request(vault, { key: Buffer.from(DIGEST_A, 'utf8') }),
  );
  for (const outcome of [created, collision, refused]) {
    assert.ok(Object.isFrozen(outcome));
  }
  assert.ok(refused.code === 'summary_scan_refused' && Object.isFrozen(refused.findings));
});
