/**
 * Unit tests for the task-note parser (ADR-0014, Phase 1, first offline
 * slice). Pure: every note is a synthetic in-memory fixture.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_NOTE_BYTES,
  MAX_TASK_ID_LENGTH,
  REPOSITORY_NAME,
  isValidBranchName,
  patternProblem,
  renderDiagnostic,
  validateTaskNote,
  type Diagnostic,
  type DiagnosticCode,
  type TaskNoteResult,
} from './task-note.ts';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * Byte-for-byte shape of the existing task template: double-quoted empty
 * `task_id`, flow `[]` for `allowed_paths`, level-1 headings, placeholder
 * bodies.
 */
const TEMPLATE = `---
task_id: ""
status: ready
repository: playwright-typescript-automation-framework
base_branch: main
risk: normal
allowed_paths: []
max_repair_rounds: 2
---

# Objective

What outcome do you want?

# Background

Relevant project context, decisions, or links.

# Acceptance criteria

- [ ] Observable condition that must be true
- [ ] Required validation evidence

# Constraints

What must not change? Include scope limits and prohibited actions.

# Human decisions

Questions the workflow must pause and ask you about.
`;

const DEFAULT_FIELDS: Readonly<Record<string, string>> = {
  task_id: 'sample-task',
  status: 'ready',
  repository: REPOSITORY_NAME,
  base_branch: 'main',
  risk: 'normal',
  allowed_paths: '[]',
  max_repair_rounds: '2',
};

const DEFAULT_BODY = `
# Objective

Synthetic objective text.

# Background

Synthetic background text.

# Acceptance criteria

- [ ] Synthetic criterion

# Constraints

Synthetic constraint.

# Human decisions

None.
`;

/**
 * Builds a note. A field value of `undefined` drops the key; a value starting
 * with a newline is placed verbatim after `key:` (for block lists).
 */
function note(
  fields: Readonly<Record<string, string | undefined>> = {},
  body: string = DEFAULT_BODY,
): string {
  const merged = { ...DEFAULT_FIELDS, ...fields };
  const lines = Object.entries(merged)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => (value.startsWith('\n') ? `${key}:${value}` : `${key}: ${value}`));
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Validates and asserts the input bytes are unchanged afterwards. */
function check(input: string | Uint8Array): TaskNoteResult {
  const data = typeof input === 'string' ? bytes(input) : input;
  const before = Uint8Array.from(data);
  const result = validateTaskNote(data);
  assert.deepEqual(data, before, 'input bytes must not change');
  return result;
}

function codes(result: TaskNoteResult, severity?: Diagnostic['severity']): DiagnosticCode[] {
  return result.diagnostics
    .filter((d) => severity === undefined || d.severity === severity)
    .map((d) => d.code);
}

function assertInvalid(result: TaskNoteResult, code: DiagnosticCode): void {
  assert.equal(result.valid, false, `expected invalid with ${code}`);
  assert.ok(
    codes(result, 'error').includes(code),
    `expected ${code}, got ${codes(result).join(', ')}`,
  );
}

// ---------------------------------------------------------------------------
// The existing template and the three valid outcomes
// ---------------------------------------------------------------------------

test('the unedited template is invalid only because task_id is empty', () => {
  const result = check(TEMPLATE);
  assert.equal(result.valid, false);
  assert.deepEqual(codes(result, 'error'), ['empty']);
  const [empty] = result.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(empty?.location, { kind: 'field', field: 'task_id', line: 2 });
  assert.equal(codes(result, 'warning').filter((c) => c === 'placeholder-text').length, 5);
});

test('the template syntax with task_id filled is a ready, plan-only note', () => {
  const result = check(TEMPLATE.replace('task_id: ""', 'task_id: "sample-task"'));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.status, 'ready');
  assert.equal(result.pathScope, 'plan-only');
  assert.equal(result.note.taskId, 'sample-task');
  assert.deepEqual(result.note.allowedPaths, []);
  assert.equal(result.note.maxRepairRounds, 2);
  assert.ok(result.diagnostics.every((d) => d.code === 'placeholder-text'));
});

test('a valid ready note with [] is plan-only', () => {
  const result = check(note());
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.status, 'ready');
  assert.equal(result.pathScope, 'plan-only');
  assert.deepEqual(result.diagnostics, []);
});

test('a valid ready note with a block list declares paths and nothing more', () => {
  const result = check(note({ allowed_paths: '\n  - docs/notes.md\n  - src/orchestrator/**' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.status, 'ready');
  assert.equal(result.pathScope, 'paths-declared');
  assert.deepEqual(result.note.allowedPaths, ['docs/notes.md', 'src/orchestrator/**']);
  // The result type carries no approval: only validity, status and scope.
  assert.deepEqual(Object.keys(result).sort(), [
    'diagnostics',
    'note',
    'pathScope',
    'status',
    'valid',
  ]);
});

test('a block list may start at column 0 or use quoted items', () => {
  const result = check(note({ allowed_paths: '\n- \'docs/a.md\'\n- "docs/b.md"' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.deepEqual(result.note.allowedPaths, ['docs/a.md', 'docs/b.md']);
});

test('a valid draft is valid with status draft, kept separate from scope', () => {
  const result = check(note({ status: 'draft', allowed_paths: '\n  - docs/a.md' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.status, 'draft');
  assert.equal(result.pathScope, 'paths-declared');
});

test('a draft gets the same checks as a ready note', () => {
  assertInvalid(check(note({ status: 'draft', task_id: '""' })), 'empty');
});

test('CRLF line endings are accepted and normalised in section bodies', () => {
  const result = check(note().replace(/\n/g, '\r\n'));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.note.sections.Objective, 'Synthetic objective text.');
});

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

test('every one of the seven fields is required', () => {
  for (const field of Object.keys(DEFAULT_FIELDS)) {
    const result = check(note({ [field]: undefined }));
    assertInvalid(result, 'missing-key');
    const missing = result.diagnostics.find((d) => d.code === 'missing-key');
    assert.deepEqual(missing?.location, { kind: 'field', field });
  }
});

test('task_id format and length', () => {
  for (const bad of ['Upper', 'has_underscore', '-leading', 'trailing-', 'double--hyphen', 'a.b']) {
    assertInvalid(check(note({ task_id: bad })), 'invalid-format');
  }
  assertInvalid(check(note({ task_id: 'a'.repeat(MAX_TASK_ID_LENGTH + 1) })), 'too-long');
  assert.equal(check(note({ task_id: 'a'.repeat(MAX_TASK_ID_LENGTH) })).valid, true);
  assert.equal(check(note({ task_id: 'm9-2-task' })).valid, true);
});

test('status accepts only the two human values', () => {
  for (const bad of ['plan_approved', 'ready_for_review', 'approved', 'Ready', '""']) {
    assertInvalid(check(note({ status: bad })), 'not-human-status');
  }
});

test('repository must name this repository exactly', () => {
  for (const bad of ['other-repo', `owner/${REPOSITORY_NAME}`, REPOSITORY_NAME.toUpperCase()]) {
    assertInvalid(check(note({ repository: bad })), 'repository-mismatch');
  }
  assertInvalid(check(note({ repository: '""' })), 'empty');
});

test('risk accepts only normal or high', () => {
  assertInvalid(check(note({ risk: 'low' })), 'invalid-risk');
  assert.equal(check(note({ risk: 'high' })).valid, true);
});

test('max_repair_rounds must be a canonical integer from 0 to 2', () => {
  for (const ok of ['0', '1', '2']) {
    assert.equal(check(note({ max_repair_rounds: ok })).valid, true);
  }
  assertInvalid(check(note({ max_repair_rounds: '3' })), 'out-of-range');
  for (const bad of ['01', '2.0', '-1', 'two', '1e0']) {
    assertInvalid(check(note({ max_repair_rounds: bad })), 'not-integer');
  }
});

test('base_branch syntax is checked offline', () => {
  for (const ok of ['main', 'release/v1.2', 'feature/a_b-c', 'v1.2.3']) {
    assert.equal(isValidBranchName(ok), true, ok);
    assert.equal(check(note({ base_branch: ok })).valid, true, ok);
  }
  for (const bad of [
    'HEAD',
    'release.',
    'release/.hidden',
    'release/x.lock/y',
    'main.lock',
    'a..b',
    'a//b',
    'a/',
    '/a',
    '-a',
    'a b',
    'a~1',
    'a^',
    'a:b',
    'a@{1}',
  ]) {
    assert.equal(isValidBranchName(bad), false, bad);
  }
  for (const bad of ['release.', 'release/.hidden', 'release/x.lock/y']) {
    assertInvalid(check(note({ base_branch: bad })), 'invalid-format');
  }
});

test('a list where a scalar is expected, and a scalar for allowed_paths, are wrong-type', () => {
  assertInvalid(check(note({ risk: '\n  - normal' })), 'wrong-type');
  assertInvalid(check(note({ allowed_paths: 'docs/a.md' })), 'wrong-type');
});

// ---------------------------------------------------------------------------
// Frontmatter subset
// ---------------------------------------------------------------------------

test('duplicate keys are rejected and neither value is used', () => {
  const text = note().replace('risk: normal', 'risk: normal\nrisk: high');
  const result = check(text);
  assertInvalid(result, 'duplicate-key');
  const duplicate = result.diagnostics.find((d) => d.code === 'duplicate-key');
  assert.deepEqual(duplicate?.location, { kind: 'field', field: 'risk', line: 7 });
  assert.ok(!codes(result).includes('missing-key'));
});

test('unknown keys are rejected, including their list items', () => {
  const result = check(note({ owner: 'someone', extra: '\n  - x' }));
  assertInvalid(result, 'unknown-key');
  assert.equal(codes(result).filter((c) => c === 'unknown-key').length, 2);
  assert.ok(!codes(result).includes('malformed-line'));
});

test('unsupported YAML is rejected', () => {
  const cases: [string, DiagnosticCode][] = [
    ['risk: normal # trailing comment', 'unsupported-syntax'],
    ['risk: &anchor normal', 'unsupported-syntax'],
    ['risk: *alias', 'unsupported-syntax'],
    ['risk: |', 'unsupported-syntax'],
    ['risk: >', 'unsupported-syntax'],
    ['risk: [normal]', 'unsupported-syntax'],
    ['risk: {a: b}', 'unsupported-syntax'],
    ['risk: !tag normal', 'unsupported-syntax'],
    ['risk: "norm\\u0061l"', 'unsupported-syntax'],
    ["risk: 'it''s'", 'unsupported-syntax'],
    ['risk: "unterminated', 'unsupported-syntax'],
    ['risk: a: b', 'unsupported-syntax'],
    ['risk:normal', 'malformed-line'],
    ['  risk: normal', 'malformed-line'],
    ['# a comment line', 'comment'],
    ['risk:\tnormal', 'tab-character'],
  ];
  for (const [line, code] of cases) {
    assertInvalid(check(note().replace('risk: normal', line)), code);
  }
});

test('a key with no value and no list items is missing-value', () => {
  assertInvalid(check(note({ base_branch: '' })), 'missing-value');
});

test('frontmatter must open on line 1 and close', () => {
  assertInvalid(check(`\n${note()}`), 'missing-frontmatter');
  assertInvalid(check('---\ntask_id: a\n# Objective\n'), 'unclosed-frontmatter');
});

// ---------------------------------------------------------------------------
// allowed_paths patterns (ADR-0014 section 9)
// ---------------------------------------------------------------------------

test('malformed path patterns are rejected with their index', () => {
  const cases: [string, DiagnosticCode][] = [
    ['/etc/passwd', 'absolute-path'],
    ['~/notes.md', 'home-path'],
    ['a/../b', 'dot-segment'],
    ['./a', 'dot-segment'],
    ['a//b', 'empty-segment'],
    ['docs/', 'empty-segment'],
    ['a\\b', 'backslash'],
    ['a\u0001b', 'control-character'],
    ['a\u0085b', 'control-character'],
    ['café.md', 'not-nfc'],
    ['a/**b/c', 'invalid-wildcard'],
    ['a/***/c', 'invalid-wildcard'],
    ['a/[b]', 'unsupported-glob'],
    ['a/{b,c}', 'unsupported-glob'],
    ['a/?.md', 'unsupported-glob'],
    ['!a', 'unsupported-glob'],
    ['a/@(b)', 'unsupported-glob'],
  ];
  for (const [pattern, code] of cases) {
    assert.equal(patternProblem(pattern), code, pattern);
  }
  const result = check(note({ allowed_paths: '\n  - docs/a.md\n  - /abs\n  - a/../b' }));
  assert.equal(result.valid, false);
  const errors = result.diagnostics.filter((d) => d.severity === 'error');
  assert.deepEqual(
    errors.map((d) => [d.code, d.location.kind === 'field' ? d.location.index : undefined]),
    [
      ['absolute-path', 1],
      ['dot-segment', 2],
    ],
  );
});

test('well-formed patterns pass', () => {
  for (const ok of [
    'docs/a.md',
    'src/**',
    '**/*.test.ts',
    'src/*/index.ts',
    '.github/x.yml',
    'a b/c(1).md',
  ]) {
    assert.equal(patternProblem(ok), undefined, ok);
  }
});

test('a normal-risk note listing a protected file literally gets a warning', () => {
  for (const literal of [
    'CLAUDE.md',
    'package.json',
    '.github/workflows/ci.yml',
    '.env.local',
    'docs/adr/0001-x.md',
  ]) {
    const result = check(note({ allowed_paths: `\n  - ${literal}` }));
    assert.equal(result.valid, true, literal);
    assert.deepEqual(codes(result), ['protected-literal-needs-high-risk'], literal);
    assert.equal(result.diagnostics[0]?.severity, 'warning');
  }
  const high = check(note({ risk: 'high', allowed_paths: '\n  - CLAUDE.md' }));
  assert.deepEqual(codes(high), []);
  const wildcard = check(note({ allowed_paths: '\n  - .github/**' }));
  assert.deepEqual(codes(wildcard), []);
  const nested = check(note({ allowed_paths: '\n  - docs/.env.example' }));
  assert.deepEqual(codes(nested), []);
});

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

test('each of the five sections is required at level 1', () => {
  for (const name of [
    'Objective',
    'Background',
    'Acceptance criteria',
    'Constraints',
    'Human decisions',
  ]) {
    const removed = check(note({}, DEFAULT_BODY.replace(`# ${name}\n`, '')));
    assertInvalid(removed, 'missing-section');
    const demoted = check(note({}, DEFAULT_BODY.replace(`# ${name}\n`, `## ${name}\n`)));
    assertInvalid(demoted, 'wrong-heading-level');
  }
});

test('a duplicated or empty section is rejected', () => {
  assertInvalid(check(note({}, `${DEFAULT_BODY}\n# Background\n\nAgain.\n`)), 'duplicate-section');
  assertInvalid(
    check(note({}, DEFAULT_BODY.replace('Synthetic constraint.', '   '))),
    'empty-section',
  );
});

test('extra sections and subheadings are allowed; subheadings stay in the body', () => {
  const body =
    DEFAULT_BODY.replace('Synthetic background text.', 'Text.\n\n## Detail\n\nMore.') +
    '\n# Notes\n\nExtra.\n';
  const result = check(note({}, body));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.note.sections.Background, 'Text.\n\n## Detail\n\nMore.');
  assert.equal(result.note.sections['Human decisions'], 'None.');
});

test('heading-like text inside fenced code is ignored', () => {
  const fenced = DEFAULT_BODY.replace(
    'Synthetic background text.',
    'Example:\n\n```md\n# Objective\n# Constraints\n```\n\n~~~\n# Human decisions\n~~~',
  );
  const result = check(note({}, fenced));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.ok(result.note.sections.Background.includes('```md\n# Objective'));

  // A fenced heading alone does not satisfy a missing section.
  const onlyFenced = DEFAULT_BODY.replace('# Objective\n', '```\n# Objective\n```\n');
  assertInvalid(check(note({}, onlyFenced)), 'missing-section');
});

test('an unclosed code fence is rejected', () => {
  assertInvalid(check(note({}, `${DEFAULT_BODY}\n\`\`\`\n# Objective\n`)), 'unclosed-code-fence');
});

// ---------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------

test('invalid UTF-8, a byte-order mark and NUL are rejected', () => {
  const valid = bytes(note());
  const invalid = Uint8Array.from([...valid.slice(0, 10), 0xff, ...valid.slice(10)]);
  assertInvalid(check(invalid), 'invalid-utf8');
  const truncated = Uint8Array.from([...valid, 0xe2, 0x82]);
  assertInvalid(check(truncated), 'invalid-utf8');
  assertInvalid(check(Uint8Array.from([0xef, 0xbb, 0xbf, ...valid])), 'byte-order-mark');
  assertInvalid(check(note({}, `${DEFAULT_BODY}\0`)), 'nul-byte');
});

test('mixed or bare-CR line endings are rejected', () => {
  assertInvalid(check(note().replace('\n', '\r\n')), 'mixed-line-endings');
  assertInvalid(check(note().replace(/\n/g, '\r')), 'mixed-line-endings');
});

test('the size limit is inclusive', () => {
  const base = note();
  const pad = (size: number): string => `${base}\n${'x'.repeat(size - bytes(base).length - 1)}`;
  assert.equal(bytes(pad(MAX_NOTE_BYTES)).length, MAX_NOTE_BYTES);
  assert.equal(check(pad(MAX_NOTE_BYTES)).valid, true);
  const tooLarge = check(pad(MAX_NOTE_BYTES + 1));
  assertInvalid(tooLarge, 'too-large');
  assert.deepEqual(tooLarge.diagnostics[0]?.location, { kind: 'file' });
});

// ---------------------------------------------------------------------------
// Diagnostics never carry note content
// ---------------------------------------------------------------------------

test('diagnostics omit private input', () => {
  const canary = 'CANARY-7f3a9c';
  const text = [
    '---',
    `task_id: ${canary}`,
    `status: ${canary}`,
    `repository: ${canary}`,
    `base_branch: ${canary}..x`,
    `risk: ${canary}`,
    'allowed_paths:',
    `  - /${canary}`,
    `  - ${canary}/../x`,
    `max_repair_rounds: ${canary}`,
    `${canary}: x`,
    `# ${canary}`,
    '---',
    '',
    `# ${canary}`,
    '',
    `${canary} body`,
    '',
    '# Objective',
    '',
    '',
  ].join('\n');
  const result = check(text);
  assert.equal(result.valid, false);
  assert.ok(result.diagnostics.length >= 10);
  const serialised = JSON.stringify(result.diagnostics);
  const rendered = result.diagnostics.map(renderDiagnostic).join('\n');
  for (const output of [serialised, rendered]) {
    assert.ok(!output.includes(canary), 'diagnostic output must not contain note text');
    assert.ok(!output.toLowerCase().includes('canary'));
  }
});

test('renderDiagnostic uses only fixed text and locations', () => {
  assert.equal(
    renderDiagnostic({
      severity: 'error',
      code: 'dot-segment',
      location: { kind: 'field', field: 'allowed_paths', index: 2, line: 9 },
    }),
    'error allowed_paths[2] (line 9): dot-segment',
  );
  assert.equal(
    renderDiagnostic({
      severity: 'warning',
      code: 'placeholder-text',
      location: { kind: 'section', section: 'Objective', line: 12 },
    }),
    'warning section "Objective" (line 12): placeholder-text',
  );
  assert.equal(
    renderDiagnostic({ severity: 'error', code: 'too-large', location: { kind: 'file' } }),
    'error file: too-large',
  );
  assert.equal(
    renderDiagnostic({ severity: 'error', code: 'comment', location: { kind: 'line', line: 3 } }),
    'error line 3: comment',
  );
});

test('input bytes are unchanged on success and on failure', () => {
  for (const input of [note(), TEMPLATE, note({ risk: 'bad' }), `${note()}\0`]) {
    const data = bytes(input);
    const copy = Uint8Array.from(data);
    const result = validateTaskNote(data);
    assert.deepEqual(data, copy);
    assert.equal(typeof result.valid, 'boolean');
  }
});

// ---------------------------------------------------------------------------
// Revision: complete body, separator spaces, list indentation, HEAD
// ---------------------------------------------------------------------------

test('the valid note exposes the complete body after frontmatter', () => {
  const body = `\n\n  leading text before any heading\n${DEFAULT_BODY}\n# Notes\n\nExtra section.\n\n\n`;
  const result = check(note({}, body));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.note.body, body);
  // Parsed section fields are still provided.
  assert.equal(result.note.sections.Objective, 'Synthetic objective text.');
});

test('the body is normalised only in its line endings', () => {
  const body = `\n${DEFAULT_BODY}  \n# Notes\n\n  indented  \n`;
  const result = check(note({}, body).replace(/\n/g, '\r\n'));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.note.body, body);
});

test('editing only an extra section changes the returned body, not the sections', () => {
  const first = check(note({}, `${DEFAULT_BODY}\n# Notes\n\nVersion one.\n`));
  const second = check(note({}, `${DEFAULT_BODY}\n# Notes\n\nVersion two.\n`));
  assert.equal(first.valid, true);
  assert.equal(second.valid, true);
  if (!first.valid || !second.valid) return;
  assert.notEqual(first.note.body, second.note.body);
  assert.deepEqual(first.note.sections, second.note.sections);
});

test('separator spaces are not part of an unquoted value', () => {
  const result = check(note({ risk: '   normal', base_branch: '  release/v1.2  ' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.equal(result.note.risk, 'normal');
  assert.equal(result.note.baseBranch, 'release/v1.2');
});

test('an extra separator space before CLAUDE.md yields the exact literal and the protected warning', () => {
  const result = check(note({ allowed_paths: '\n  -  CLAUDE.md' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.deepEqual(result.note.allowedPaths, ['CLAUDE.md']);
  assert.deepEqual(codes(result), ['protected-literal-needs-high-risk']);
});

test('an absolute path after extra separator spaces is still rejected', () => {
  const result = check(note({ allowed_paths: '\n  -    /etc/hosts' }));
  assertInvalid(result, 'absolute-path');
  const absolute = result.diagnostics.find((d) => d.code === 'absolute-path');
  assert.deepEqual(absolute?.location, {
    kind: 'field',
    field: 'allowed_paths',
    index: 0,
    line: 8,
  });
});

test('spaces inside quoted scalars are preserved', () => {
  const result = check(note({ allowed_paths: '\n  - \'  docs/a b.md\'\n  - "docs/c d.md "' }));
  assert.equal(result.valid, true);
  if (!result.valid) return;
  assert.deepEqual(result.note.allowedPaths, ['  docs/a b.md', 'docs/c d.md ']);
});

test('list markers must keep one indentation within a block list', () => {
  for (const list of [
    '\n- docs/a.md\n- docs/b.md',
    '\n  - docs/a.md\n  - docs/b.md',
    '\n    - docs/a.md',
  ]) {
    assert.equal(check(note({ allowed_paths: list })).valid, true, JSON.stringify(list));
  }
  for (const list of [
    '\n  - docs/a.md\n- docs/b.md',
    '\n- docs/a.md\n  - docs/b.md',
    '\n  - docs/a.md\n   - docs/b.md',
  ]) {
    const result = check(note({ allowed_paths: list }));
    assertInvalid(result, 'inconsistent-indentation');
    assert.equal(result.valid, false);
    const bad = result.diagnostics.find((d) => d.code === 'inconsistent-indentation');
    assert.deepEqual(bad?.location, { kind: 'field', field: 'allowed_paths', line: 9 });
  }
});

test('HEAD is rejected as base_branch; main and release/v1.2 stay valid', () => {
  assert.equal(isValidBranchName('HEAD'), false);
  assert.equal(isValidBranchName('main'), true);
  assert.equal(isValidBranchName('release/v1.2'), true);
  assertInvalid(check(note({ base_branch: 'HEAD' })), 'invalid-format');
  assert.equal(check(note({ base_branch: 'main' })).valid, true);
  assert.equal(check(note({ base_branch: 'release/v1.2' })).valid, true);
  // Only the exact reserved name is rejected.
  assert.equal(isValidBranchName('feature/HEAD-fix'), true);
});
