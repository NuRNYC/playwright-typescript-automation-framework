/**
 * Unit tests for the version 1 task-input digest (ADR-0014, Phase 1,
 * slice 3), through the parser-to-digest flow.
 *
 * Expected canonical text, length and SHA-256 values were computed before
 * the implementation, outside this code: the T1 canonical bytes were written
 * by hand and hashed with `shasum -a 256`, and every hash was reproduced with
 * an independent Python serializer (`json.dumps(sort_keys=True,
 * separators=(",", ":"), ensure_ascii=False)` + `hashlib.sha256`; all keys are
 * ASCII, so its order equals UTF-16 order). They are constants here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateTaskNote } from './task-note.ts';
import {
  TASK_INPUT_DIGEST_VERSION,
  taskInputDocumentFor,
  taskInputProjection,
} from './task-input-digest.ts';

/** T1 base note. Every line ends with LF, including the last. */
const T1_NOTE =
  '---\n' +
  'task_id: sample-task\n' +
  'status: ready\n' +
  'repository: playwright-typescript-automation-framework\n' +
  'base_branch: main\n' +
  'risk: normal\n' +
  'allowed_paths:\n' +
  '  - docs/a.md\n' +
  '  - src/**\n' +
  'max_repair_rounds: 2\n' +
  '---\n' +
  '\n' +
  '# Objective\n' +
  '\n' +
  'Do X.\n' +
  '\n' +
  '# Background\n' +
  '\n' +
  'B.\n' +
  '\n' +
  '# Acceptance criteria\n' +
  '\n' +
  '- [ ] C\n' +
  '\n' +
  '# Constraints\n' +
  '\n' +
  'K.\n' +
  '\n' +
  '# Human decisions\n' +
  '\n' +
  'None.\n';

/** Hand-written canonical text of the T1 projection. */
const T1_CANONICAL =
  '{"allowed_paths":["docs/a.md","src/**"],"base_branch":"main",' +
  '"body":"\\n# Objective\\n\\nDo X.\\n\\n# Background\\n\\nB.\\n\\n# Acceptance criteria\\n\\n- [ ] C\\n\\n# Constraints\\n\\nK.\\n\\n# Human decisions\\n\\nNone.\\n",' +
  '"digest_version":1,"max_repair_rounds":2,' +
  '"repository":"playwright-typescript-automation-framework","risk":"normal","task_id":"sample-task"}';
const T1_LENGTH = 345;

const EXPECTED = {
  T1: 'b9422d03b2a18b8cf5ab3b5709b3f125e5c3b3f7998907096d8ff7732fd37739',
  T5: 'eda2817bf61db23fdf35ebb96a96440a5e642c62d5d6a1138e3b57219ad48f32',
  T6: '96c466b2cb1c1172ddee10c4590bbd4461f999b2050f1c1e5e5c321f489a8bfd',
  T7: '4fa957c696fc2ae194f59aa0f1f5ab256e143497272bb4b59f6126cc33f67243',
  T8: '920871604500b75e734b0167522a98b1b37a91fa69b0f318df1f40988c2440dd',
  T9: '266162861e8cdf1880132294a8dd452943e90e48549523ff938274e066bb07c3',
} as const;

function digestOf(text: string): string {
  const result = validateTaskNote(new TextEncoder().encode(text));
  assert.equal(result.valid, true, 'fixture must be a valid note');
  const doc = taskInputDocumentFor(result);
  assert.ok(doc);
  return doc.sha256;
}

/** Replaces exactly one occurrence, so a fixture edit cannot silently miss. */
function edit(text: string, from: string, to: string): string {
  assert.equal(text.split(from).length, 2, `expected exactly one "${from}"`);
  return text.replace(from, to);
}

// ---------------------------------------------------------------------------
// T1 and invariance (T2-T4)
// ---------------------------------------------------------------------------

test('T1: the base note gives the independently computed bytes and hash', () => {
  const result = validateTaskNote(new TextEncoder().encode(T1_NOTE));
  assert.equal(result.valid, true);
  const doc = taskInputDocumentFor(result);
  assert.ok(doc);
  assert.equal(doc.text, T1_CANONICAL);
  assert.equal(new TextDecoder().decode(doc.bytes()), T1_CANONICAL);
  assert.equal(doc.byteLength, T1_LENGTH);
  assert.equal(doc.sha256, EXPECTED.T1);
});

test('T2: status is not part of the digest', () => {
  assert.equal(digestOf(edit(T1_NOTE, 'status: ready', 'status: draft')), EXPECTED.T1);
});

test('T3: CRLF line endings give the same digest', () => {
  assert.equal(digestOf(T1_NOTE.replace(/\n/g, '\r\n')), EXPECTED.T1);
});

test('T4: frontmatter formatting and key order do not matter', () => {
  let text = edit(T1_NOTE, 'task_id: sample-task', 'task_id: "sample-task"');
  text = edit(text, 'risk: normal', 'risk:   normal');
  text = edit(text, '  - docs/a.md\n  - src/**', '- docs/a.md\n- src/**');
  text = edit(text, 'max_repair_rounds: 2\n', '');
  text = edit(text, '---\ntask_id', "---\nmax_repair_rounds: '2'\ntask_id");
  assert.equal(digestOf(text), EXPECTED.T1);
});

// ---------------------------------------------------------------------------
// Changes that must invalidate (T5-T10)
// ---------------------------------------------------------------------------

test('T5: editing only an extra section changes the task digest', () => {
  const withExtra = `${T1_NOTE}\n# Notes\n\nExtra.\n`;
  assert.equal(digestOf(withExtra), EXPECTED.T5);
  const editedExtra = edit(withExtra, 'Extra.', 'Extra, edited.');
  assert.notEqual(digestOf(editedExtra), EXPECTED.T5);
  assert.notEqual(digestOf(editedExtra), EXPECTED.T1);
});

test('T6: reordering allowed_paths changes the digest', () => {
  assert.equal(
    digestOf(edit(T1_NOTE, '  - docs/a.md\n  - src/**', '  - src/**\n  - docs/a.md')),
    EXPECTED.T6,
  );
});

test('T7: risk high changes the digest', () => {
  assert.equal(digestOf(edit(T1_NOTE, 'risk: normal', 'risk: high')), EXPECTED.T7);
});

test('T8: a trailing space in the body changes the digest', () => {
  assert.equal(digestOf(edit(T1_NOTE, 'Do X.\n', 'Do X. \n')), EXPECTED.T8);
});

test('T9: an empty allowed_paths list changes the digest', () => {
  assert.equal(
    digestOf(edit(T1_NOTE, 'allowed_paths:\n  - docs/a.md\n  - src/**\n', 'allowed_paths: []\n')),
    EXPECTED.T9,
  );
});

test('T10: every other bound value, preamble, duplicates and the final newline matter', () => {
  // repository is not varied: the parser accepts exactly one value.
  const variants = {
    task_id: edit(T1_NOTE, 'task_id: sample-task', 'task_id: other-task'),
    base_branch: edit(T1_NOTE, 'base_branch: main', 'base_branch: release/v1.2'),
    max_repair_rounds: edit(T1_NOTE, 'max_repair_rounds: 2', 'max_repair_rounds: 1'),
    preamble: edit(T1_NOTE, '---\n\n# Objective', '---\n\nPreamble.\n\n# Objective'),
    duplicate_path: edit(T1_NOTE, '  - src/**\n', '  - src/**\n  - src/**\n'),
    final_newline: T1_NOTE.slice(0, -1),
    nfc_body: edit(T1_NOTE, 'Do X.', 'Do caf\u00E9.'),
  };
  const nfd = edit(T1_NOTE, 'Do X.', 'Do cafe\u0301.');
  const digests = Object.values(variants).map(digestOf);
  digests.push(digestOf(nfd));
  for (const d of digests) {
    assert.notEqual(d, EXPECTED.T1);
  }
  assert.equal(new Set(digests).size, digests.length, 'every variant differs from every other');
});

// ---------------------------------------------------------------------------
// T11 and the projection contract
// ---------------------------------------------------------------------------

test('T11: digests are stable and the input is unchanged', () => {
  const bytes = new TextEncoder().encode(T1_NOTE);
  const copy = Uint8Array.from(bytes);
  const a = taskInputDocumentFor(validateTaskNote(bytes));
  const b = taskInputDocumentFor(validateTaskNote(bytes));
  assert.ok(a && b);
  assert.deepEqual(a.bytes(), b.bytes());
  assert.equal(a.sha256, b.sha256);
  assert.deepEqual(bytes, copy);
});

test('an invalid note produces no digest through the flow', () => {
  for (const text of [
    edit(T1_NOTE, 'task_id: sample-task', 'task_id: ""'),
    edit(T1_NOTE, 'risk: normal', 'risk: low'),
    edit(T1_NOTE, '# Constraints\n', ''),
    'not a note',
  ]) {
    const result = validateTaskNote(new TextEncoder().encode(text));
    assert.equal(result.valid, false);
    assert.equal(taskInputDocumentFor(result), undefined);
  }
});

test('the version 1 projection binds exactly the documented keys', () => {
  const result = validateTaskNote(new TextEncoder().encode(T1_NOTE));
  assert.ok(result.valid);
  const projection = taskInputProjection(result.note) as Record<string, unknown>;
  assert.equal(TASK_INPUT_DIGEST_VERSION, 1);
  assert.deepEqual(Object.keys(projection).sort(), [
    'allowed_paths',
    'base_branch',
    'body',
    'digest_version',
    'max_repair_rounds',
    'repository',
    'risk',
    'task_id',
  ]);
  assert.equal(projection.digest_version, 1);
  assert.equal(projection.body, result.note.body);
  for (const excluded of ['status', 'sections', 'pathScope', 'path_scope']) {
    assert.ok(!(excluded in projection), excluded);
  }
  // The projection copies the path array; later mutation cannot alter the note.
  (projection.allowed_paths as string[]).push('x');
  assert.deepEqual(result.note.allowedPaths, ['docs/a.md', 'src/**']);
});
