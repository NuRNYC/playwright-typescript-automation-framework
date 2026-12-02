/**
 * Unit tests for the credential scan (ADR-0014 section 10, Phase 1).
 *
 * Every credential-shaped value here is synthetic and is built by string
 * concatenation, so this file holds no contiguous credential-shaped literal.
 * Each test that produces findings also checks that no matched text, and no
 * text around a match, appears in any result or thrown message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECK_IDS,
  CONTENT_CHECKS,
  DIFF_LABEL,
  GITHUB_TOKEN_PREFIXES,
  KEY_LIMITS,
  SCAN_LIMITS,
  decideChangeSet,
  guardOutbound,
  isScanLabel,
  isUsableKey,
  redactArtifact,
  scanArtifact,
  scanChangeSet,
  withheldMarker,
  type Finding,
  type ScanReport,
} from './credential-scan.ts';

// ---------------------------------------------------------------------------
// Synthetic shapes
// ---------------------------------------------------------------------------

const enc = (text: string): Uint8Array => Buffer.from(text, 'utf8');

/** `sk-` plus a body. */
const openAi = (body = 'A1b2C3d4E5f6G7h8I9j0K1'): string => 's' + 'k-' + body;
/** A GitHub prefix (passed split) plus a body. */
const github = (head: string, tail: string, body: string): string => head + tail + body;
/** A PEM header with an optional label such as `RSA `. */
const pem = (label: string): string => '-----' + 'BEGIN ' + label + 'PRIVATE' + ' KEY' + '-----';
/** A synthetic 44-byte key value. */
const KEY_TEXT = 'Zq' + '9'.repeat(10) + 'xY' + 'w'.repeat(30);
const KEY = enc(KEY_TEXT);

/** Text placed around matches; it must never appear in any output. */
const CONTEXT = 'SURROUNDING-CONTEXT';

function assertNoText(value: unknown, ...texts: string[]): void {
  const json = JSON.stringify(value);
  for (const text of [CONTEXT, ...texts]) {
    assert.equal(json.includes(text), false, 'output must not contain scanned text');
  }
}

function only(report: ScanReport): Finding {
  assert.equal(report.findings.length, 1);
  const [finding] = report.findings;
  assert.ok(finding);
  return finding;
}

function checks(report: ScanReport): string[] {
  return report.findings.map((finding) => finding.check);
}

function assertThrowsFixed(fn: () => unknown, kind: ErrorConstructor, ...secrets: string[]): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof kind);
    assert.match(error.message, /^credential scan: [A-Za-z0-9 ]+$/);
    for (const secret of secrets) {
      assert.equal(error.message.includes(secret), false);
    }
    return true;
  });
}

// ---------------------------------------------------------------------------
// Code lists
// ---------------------------------------------------------------------------

test('code lists are fixed and frozen', () => {
  assert.deepEqual([...CHECK_IDS], ['C1', 'C2', 'C3', 'C4', 'U']);
  assert.deepEqual([...CONTENT_CHECKS], ['C1', 'C2', 'C3', 'C4']);
  assert.equal(GITHUB_TOKEN_PREFIXES.length, 6);
  for (const list of [CHECK_IDS, CONTENT_CHECKS, GITHUB_TOKEN_PREFIXES, SCAN_LIMITS, KEY_LIMITS]) {
    assert.ok(Object.isFrozen(list));
  }
});

// ---------------------------------------------------------------------------
// C1
// ---------------------------------------------------------------------------

test('C1 finds the exact key bytes with line, offset and length only', () => {
  const text = `${CONTEXT}\nline two\nab ${KEY_TEXT} cd ${KEY_TEXT}\n`;
  const report = scanArtifact('run/review.json', enc(text), { key: KEY });
  const offset = text.indexOf(KEY_TEXT);
  assert.equal(report.clean, false);
  assert.deepEqual(
    report.findings.map((f) => ({ ...f })),
    [
      { check: 'C1', path: 'run/review.json', line: 3, offset, length: KEY.length },
      {
        check: 'C1',
        path: 'run/review.json',
        line: 3,
        offset: offset + KEY.length + 4,
        length: KEY.length,
      },
    ],
  );
  assert.deepEqual(Object.keys(report.findings[0] ?? {}), [
    'check',
    'path',
    'line',
    'offset',
    'length',
  ]);
  assertNoText(report, KEY_TEXT, 'ab ', ' cd');
});

test('C1 runs only with a key and needs every byte', () => {
  const text = `${KEY_TEXT}\n${KEY_TEXT.slice(0, -1)}`;
  assert.equal(scanArtifact('a.txt', enc(text)).clean, true);
  const report = scanArtifact('a.txt', enc(text), { key: KEY });
  assert.deepEqual(checks(report), ['C1']);
  assert.equal(only(report).line, 1);
  assertNoText(report, KEY_TEXT);
});

test('an empty, short, long or non-printable key is a usage error with a fixed message', () => {
  const printable = (length: number): Uint8Array => enc('k'.repeat(length));
  const bad: unknown[] = [
    new Uint8Array(0),
    printable(KEY_LIMITS.minBytes - 1),
    printable(KEY_LIMITS.maxBytes + 1),
    enc('k'.repeat(30) + ' ' + 'k'.repeat(5)),
    enc('k'.repeat(30) + '\n'),
    enc('k'.repeat(30) + '\u00e9'),
    'k'.repeat(40),
    [...printable(30)],
  ];
  for (const key of bad) {
    assert.equal(isUsableKey(key), false);
    assertThrowsFixed(
      () => scanArtifact('a.txt', enc('x'), { key: key as Uint8Array }),
      RangeError,
      'kkkk',
    );
  }
  assert.equal(isUsableKey(printable(KEY_LIMITS.minBytes)), true);
  assert.equal(isUsableKey(printable(KEY_LIMITS.maxBytes)), true);
});

// ---------------------------------------------------------------------------
// C2
// ---------------------------------------------------------------------------

test('C2 matches sk- at a boundary followed by at least 20 body bytes', () => {
  const body = 'Ab_9-'.repeat(4); // 20 bytes from [A-Za-z0-9_-]
  for (const before of ['', ' ', '"', '/', '+', '=', '(', '\u00e9', '\t']) {
    const value = openAi(body);
    const text = `${before}${value}`;
    const report = scanArtifact('a.txt', enc(text));
    const finding = only(report);
    assert.equal(finding.check, 'C2');
    assert.equal(finding.offset, Buffer.byteLength(before, 'utf8'));
    assert.equal(finding.length, value.length);
    assertNoText(report, body);
  }
});

test('C2 covers the whole body run and ignores non-boundaries and short bodies', () => {
  const long = openAi('x'.repeat(57));
  assert.equal(only(scanArtifact('a.txt', enc(`${long}.end`))).length, long.length);
  for (const text of [
    `a${openAi()}`,
    `9${openAi()}`,
    `_${openAi()}`,
    `-${openAi()}`,
    openAi('B'.repeat(19)),
    'S' + 'K-' + 'B'.repeat(30),
    's' + 'k_' + 'B'.repeat(30),
    's' + 'k-',
  ]) {
    assert.equal(scanArtifact('a.txt', enc(text)).clean, true);
  }
});

// ---------------------------------------------------------------------------
// C3
// ---------------------------------------------------------------------------

test('C3 matches each GitHub prefix followed by a token body', () => {
  const body20 = 'aB3dE6gH9jK2mN5pQ8sT';
  for (const tail of ['p_', 'o_', 'u_', 's_', 'r_']) {
    const value = github('gh', tail, body20);
    const report = scanArtifact('a.txt', enc(`x ${value} y`));
    const finding = only(report);
    assert.equal(finding.check, 'C3');
    assert.equal(finding.offset, 2);
    assert.equal(finding.length, 4 + 20);
    assertNoText(report, body20);
    assert.equal(scanArtifact('a.txt', enc(github('gh', tail, body20.slice(1)))).clean, true);
  }
  // A classic body is [A-Za-z0-9] only: it stops at `_`.
  const stopped = github('gh', 'p_', body20) + '_' + 'more';
  assert.equal(only(scanArtifact('a.txt', enc(stopped))).length, 24);
  // A fine-grained body includes `_`.
  const fine = github('github', '_pat_', '11ABCDEFG0' + '_' + 'abcdefghijklmnop');
  assert.equal(only(scanArtifact('a.txt', enc(fine))).length, fine.length);
  assert.equal(scanArtifact('a.txt', enc(github('github', '_pat_', 'A'.repeat(19)))).clean, true);
});

test('C3 ignores non-boundaries, other cases and other prefixes', () => {
  const body = 'Q'.repeat(36);
  for (const text of [
    'x' + github('gh', 'p_', body),
    '_' + github('gh', 'p_', body),
    '-' + github('gh', 's_', body),
    github('GH', 'P_', body),
    github('gh', 'x_', body),
    github('GitHub', '_pat_', body),
  ]) {
    assert.equal(scanArtifact('a.txt', enc(text)).clean, true);
  }
});

// ---------------------------------------------------------------------------
// C4
// ---------------------------------------------------------------------------

test('C4 matches PEM private key headers on one line', () => {
  for (const label of ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ']) {
    const header = pem(label);
    const text = `${CONTEXT}\n${header}\nMIIBOgIBAAJBAK\n`;
    const report = scanArtifact('key.txt', enc(text));
    const finding = only(report);
    assert.equal(finding.check, 'C4');
    assert.equal(finding.line, 2);
    assert.equal(finding.offset, CONTEXT.length + 1);
    assert.equal(finding.length, header.length);
    assertNoText(report, 'MIIBOgIBAAJBAK', header);
  }
});

test('C4 ignores public keys, lower case, broken headers and PGP armour', () => {
  for (const text of [
    '-----' + 'BEGIN PUBLIC' + ' KEY' + '-----',
    '-----' + 'begin private' + ' key' + '-----',
    '-----' + 'BEGIN PRIVATE' + ' KEY' + '----',
    '-----' + 'BEGIN RSA\nPRIVATE' + ' KEY' + '-----',
    '-----' + 'BEGIN PGP PRIVATE' + ' KEY BLOCK' + '-----',
    '-----' + 'BEGINPRIVATE' + ' KEY' + '-----',
  ]) {
    assert.equal(scanArtifact('a.txt', enc(text)).clean, true);
  }
});

// ---------------------------------------------------------------------------
// Locations and overlap
// ---------------------------------------------------------------------------

test('lines count LF once for CRLF and offsets are bytes after multi-byte text', () => {
  const value = openAi();
  const prefix = 'r\u00e9sum\u00e9 \u{1f600}\r\n\r\nx ';
  const report = scanArtifact('a.txt', enc(prefix + value));
  const finding = only(report);
  assert.equal(finding.line, 3);
  assert.equal(finding.offset, Buffer.byteLength(prefix, 'utf8'));
  assertNoText(report, value);
});

test('one check never overlaps itself; different checks are all reported', () => {
  const twice = openAi() + ' ' + openAi();
  assert.deepEqual(checks(scanArtifact('a.txt', enc(twice))), ['C2', 'C2']);
  // A key with the C2 shape: both checks report the same span, C1 first.
  const keyText = openAi('K'.repeat(30));
  const report = scanArtifact('a.txt', enc(`= ${keyText}`), { key: enc(keyText) });
  assert.deepEqual(
    report.findings.map((f) => [f.check, f.offset, f.length]),
    [
      ['C1', 2, keyText.length],
      ['C2', 2, keyText.length],
    ],
  );
  // A C2 body run swallowing dashes still lets C4 start inside it.
  const joined = 's' + 'k-' + 'A'.repeat(20) + pem('');
  assert.deepEqual(checks(scanArtifact('a.txt', enc(joined))), ['C2', 'C4']);
  assertNoText(report, keyText);
});

// ---------------------------------------------------------------------------
// Unscanned
// ---------------------------------------------------------------------------

test('binary input is unscanned (U) with no location and no content findings', () => {
  const value = enc(openAi());
  const inputs: Uint8Array[] = [
    Buffer.concat([value, Buffer.from([0x00])]),
    Buffer.concat([value, Buffer.from([0xff])]),
    Buffer.concat([value, Buffer.from([0xc0, 0xaf])]),
    Buffer.concat([value, Buffer.from([0xed, 0xa0, 0x80])]),
    Buffer.concat([value, Buffer.from([0xf4, 0x90, 0x80, 0x80])]),
    Buffer.concat([value, Buffer.from([0xe2, 0x82])]),
  ];
  for (const bytes of inputs) {
    const report = scanArtifact('bin/data', bytes, { key: KEY });
    assert.deepEqual(
      { ...only(report) },
      {
        check: 'U',
        path: 'bin/data',
        line: 0,
        offset: 0,
        length: 0,
      },
    );
    assertNoText(report, openAi());
  }
  assert.equal(scanArtifact('empty', new Uint8Array(0)).clean, true);
  assert.equal(scanArtifact('bom', Buffer.from([0xef, 0xbb, 0xbf, 0x41])).clean, true);
});

test('input over its byte limit or the running total is unscanned', () => {
  const limits = { maxInputBytes: 10 };
  assert.deepEqual(checks(scanArtifact('a.txt', enc('x'.repeat(11)), { limits })), ['U']);
  assert.equal(scanArtifact('a.txt', enc('x'.repeat(10)), { limits }).clean, true);

  const report = scanChangeSet(
    {
      files: [
        { path: 'a.txt', bytes: enc('x'.repeat(8)) },
        { path: 'b.txt', bytes: enc('y'.repeat(8)) },
        { path: 'c.txt', bytes: enc('z') },
      ],
      diff: new Uint8Array(0),
    },
    { limits: { maxTotalBytes: 12 } },
  );
  assert.deepEqual(
    report.findings.map((f) => [f.check, f.path]),
    [['U', 'b.txt']],
  );
  // The over-limit file is not counted, so the next one still fits.
  assert.equal(report.truncated, false);
});

// ---------------------------------------------------------------------------
// Labels, errors and limits
// ---------------------------------------------------------------------------

test('a label that matches a check is withheld in every finding for that input', () => {
  const value = openAi();
  const label = `src/${value}.txt`;
  const report = scanArtifact(label, enc(`ok\n${github('gh', 'o_', 'Z'.repeat(36))}`));
  assert.deepEqual(
    report.findings.map((f) => ({ ...f })),
    [
      { check: 'C2', path: null, line: 0, offset: 4, length: value.length },
      { check: 'C3', path: null, line: 2, offset: 3, length: 40 },
    ],
  );
  assertNoText(report, value, 'Z'.repeat(36));
  // With a key, the key inside a label is withheld the same way.
  const keyed = scanArtifact(`notes/${KEY_TEXT}`, enc('clean'), { key: KEY });
  assert.deepEqual(
    keyed.findings.map((f) => [f.check, f.path, f.line, f.offset]),
    [['C1', null, 0, 6]],
  );
  assertNoText(keyed, KEY_TEXT);
});

test('invalid labels and inputs throw fixed messages that echo nothing', () => {
  const secret = openAi();
  const labels: unknown[] = [
    '',
    `/abs/${secret}`,
    `a/../${secret}`,
    `a//${secret}`,
    `./${secret}`,
    `a\\${secret}`,
    `${secret}\n`,
    `${secret}\u0000`,
    `${secret}\ud800`,
    `cafe\u0301/${secret}`,
    'x'.repeat(4097),
    Array.from({ length: 65 }, () => 'd').join('/'),
    42,
  ];
  for (const label of labels) {
    assert.equal(isScanLabel(label), false);
    assertThrowsFixed(() => scanArtifact(label as string, enc('x')), TypeError, secret);
  }
  assertThrowsFixed(
    () => scanArtifact('a.txt', secret as unknown as Uint8Array),
    TypeError,
    secret,
  );
  assertThrowsFixed(
    () => scanChangeSet({ files: [{ path: `${secret}\n`, bytes: enc('x') }], diff: enc('') }),
    TypeError,
    secret,
  );
  assertThrowsFixed(
    () =>
      scanChangeSet({ files: 'x', diff: enc('') } as unknown as Parameters<
        typeof scanChangeSet
      >[0]),
    TypeError,
  );
  assertThrowsFixed(
    () =>
      scanChangeSet({ files: [], diff: secret } as unknown as Parameters<typeof scanChangeSet>[0]),
    TypeError,
    secret,
  );
  assert.equal(isScanLabel('docs/r\u00e9sum\u00e9 (1).md'), true);
});

test('limits may only be lowered', () => {
  const bad: unknown[] = [
    { maxFindings: 0 },
    { maxFindings: SCAN_LIMITS.maxFindings + 1 },
    { maxInputBytes: 1.5 },
    { maxDiffBytes: '10' },
    { unknownLimit: 1 },
    'small',
  ];
  for (const limits of bad) {
    assertThrowsFixed(
      () => scanArtifact('a.txt', enc('x'), { limits: limits as never }),
      RangeError,
    );
  }
  assertThrowsFixed(() => scanArtifact('a.txt', enc('x'), 'opts' as never), TypeError);
  assert.equal(scanArtifact('a.txt', enc('x'), { limits: { maxFindings: 1 } }).clean, true);
});

test('findings stop at the cap and set truncated', () => {
  const text = Array.from({ length: 5 }, () => openAi()).join('\n');
  const report = scanArtifact('a.txt', enc(text), { limits: { maxFindings: 3 } });
  assert.deepEqual(
    report.findings.map((f) => f.line),
    [1, 2, 3],
  );
  assert.equal(report.truncated, true);
  assert.equal(report.clean, false);
  const exact = scanArtifact('a.txt', enc(text), { limits: { maxFindings: 5 } });
  assert.equal(exact.truncated, false);
  assert.equal(exact.findings.length, 5);
  assertNoText(report, openAi());
});

// ---------------------------------------------------------------------------
// Change sets and diffs
// ---------------------------------------------------------------------------

function diffOf(...lines: string[]): Uint8Array {
  return enc(lines.join('\n') + '\n');
}

test('a change set scans whole files and only the added lines of the diff', () => {
  const added = openAi('Added0000000000000000');
  const removed = openAi('Removed00000000000000');
  const context = openAi('Context00000000000000');
  const header = github('gh', 'p_', 'H'.repeat(36));
  const plusContent = github('gh', 'u_', 'P'.repeat(36));
  const diff = diffOf(
    'diff --git a/src/x.ts b/src/x.ts',
    'index 0123456..89abcde 100644',
    `--- a/src/${header}`,
    `+++ b/src/${header}`,
    '@@ -1,3 +1,4 @@ section',
    ` ${context}`,
    `-${removed}`,
    `+const value = '${added}';`,
    `+++${plusContent}`,
    ' tail',
  );
  const report = scanChangeSet({
    files: [
      { path: 'src/clean.ts', bytes: enc('export const a = 1;\n') },
      { path: 'src/flagged.ts', bytes: enc(`// ${CONTEXT}\n${pem('EC ')}\n`) },
    ],
    diff,
  });
  assert.deepEqual(
    report.findings.map((f) => [f.check, f.path, f.line]),
    [
      ['C4', 'src/flagged.ts', 2],
      ['C2', DIFF_LABEL, 8],
      ['C3', DIFF_LABEL, 9],
    ],
  );
  const lineStart = Buffer.from(diff).indexOf(`+const value = '`);
  assert.equal(report.findings[1]?.offset, lineStart + 16);
  assertNoText(report, added, removed, context, header, plusContent);
});

test('an added line outside a hunk is still scanned; file headers are not', () => {
  const value = openAi();
  const report = scanChangeSet({
    files: [],
    diff: diffOf(`+++ b/${value}`, `+${value}`),
  });
  assert.deepEqual(
    report.findings.map((f) => [f.check, f.line]),
    [['C2', 2]],
  );
});

test('a diff that cannot be parsed reliably is one U finding', () => {
  const value = openAi();
  const cases: Uint8Array[] = [
    diffOf('@@ -1 +1 @', `+${value}`),
    diffOf('@@ -a,1 +1,1 @@', '+x'),
    diffOf('@@ -1,1 +1,1 @@', '+b', '+c'),
    diffOf('@@ -1,2 +1,2 @@', ' a'),
    diffOf('@@ -1,1 +1,1 @@', '*a'),
    diffOf('@@ -1,10000000000 +1,1 @@', '+x'),
    diffOf('diff --git a/b.bin b/b.bin', 'GIT binary patch', 'literal 4', 'zcmZ'),
    Buffer.concat([diffOf('@@ -0,0 +1 @@'), Buffer.from([0x2b, 0x00, 0x0a])]),
  ];
  for (const diff of cases) {
    const report = scanChangeSet({ files: [], diff });
    assert.ok(
      report.findings.some((f) => f.check === 'U' && f.path === DIFF_LABEL && f.line === 0),
    );
    assert.equal(report.findings.filter((f) => f.check === 'U').length, 1);
    assertNoText(report, value);
  }
  // Well-formed: default counts, a no-newline marker, an empty context line
  // and an empty new file.
  const fine = scanChangeSet({
    files: [],
    diff: diffOf(
      '@@ -1 +1 @@',
      '-a',
      '+b',
      '\\ No newline at end of file',
      '@@ -5,2 +5,2 @@',
      '',
      '-c',
      '+d',
      '@@ -0,0 +0,0 @@',
    ),
  });
  assert.equal(fine.clean, true);
});

test('change-set files beyond maxFiles are U findings', () => {
  const report = scanChangeSet(
    {
      files: [
        { path: 'a.txt', bytes: enc('x') },
        { path: 'b.txt', bytes: enc('y') },
        { path: 'c.txt', bytes: enc(openAi()) },
      ],
      diff: enc(''),
    },
    { limits: { maxFiles: 1 } },
  );
  assert.deepEqual(
    report.findings.map((f) => [f.check, f.path]),
    [
      ['U', 'b.txt'],
      ['U', 'c.txt'],
    ],
  );
});

test('a full collector stops the change set and marks it truncated', () => {
  const report = scanChangeSet(
    {
      files: [
        { path: 'a.txt', bytes: enc(openAi()) },
        { path: 'b.txt', bytes: enc('clean') },
      ],
      diff: diffOf('@@ -0,0 +1 @@', `+${openAi()}`),
    },
    { limits: { maxFindings: 1 } },
  );
  assert.deepEqual(checks(report), ['C2']);
  assert.equal(report.truncated, true);
});

// ---------------------------------------------------------------------------
// Guard, redaction and decision
// ---------------------------------------------------------------------------

test('an outbound request is sent only when its body is clean', () => {
  assert.deepEqual(guardOutbound('openai/plan-request.json', enc('{"input":"ok"}')), {
    send: true,
  });
  const body = enc(`{"input":"${KEY_TEXT}"}`);
  const refused = guardOutbound('openai/plan-request.json', body, { key: KEY });
  assert.equal(refused.send, false);
  assert.ok(!refused.send && refused.findings.length === 1);
  assertNoText(refused, KEY_TEXT);
  const oversized = guardOutbound('openai/plan-request.json', body, {
    limits: { maxInputBytes: 4 },
  });
  assert.equal(oversized.send, false);
});

test('a flagged artifact is withheld behind a marker naming only check ids', () => {
  assert.deepEqual(redactArtifact('review.json', enc('{"verdict":"pass"}')), { status: 'clean' });
  const text = `${github('gh', 's_', 'S'.repeat(36))} ${openAi()} ${KEY_TEXT} ${openAi()}`;
  const decision = redactArtifact('review.json', enc(text), { key: KEY });
  assert.equal(decision.status, 'withheld');
  assert.ok(decision.status === 'withheld');
  assert.equal(decision.marker, '[artifact withheld: C1, C2, C3]');
  assert.deepEqual([...decision.checks], ['C1', 'C2', 'C3']);
  assert.equal(scanArtifact('review.json', enc(decision.marker)).clean, true);
  assertNoText(decision, KEY_TEXT, openAi(), 'S'.repeat(36));
  const binary = redactArtifact('claude/result.json', Buffer.from([0x00]));
  assert.ok(binary.status === 'withheld');
  assert.equal(binary.marker, '[artifact withheld: U]');
});

test('withheldMarker orders, deduplicates and rejects unknown ids', () => {
  assert.equal(withheldMarker(['U', 'C2', 'C2']), '[artifact withheld: C2, U]');
  assert.equal(withheldMarker(['C4']), '[artifact withheld: C4]');
  assertThrowsFixed(() => withheldMarker([]), RangeError);
  assertThrowsFixed(() => withheldMarker(['C5' as never]), RangeError);
});

test('a flagged change set is blocked with credential_finding and no diff.patch', () => {
  const clear = decideChangeSet({
    files: [{ path: 'docs/a.md', bytes: enc('# A\n') }],
    diff: diffOf('@@ -0,0 +1 @@', '+# A'),
  });
  assert.deepEqual(clear, { status: 'clear', diffPatchAllowed: true });
  const value = openAi();
  const blocked = decideChangeSet({
    files: [{ path: 'docs/a.md', bytes: enc(`# A\n${value}\n`) }],
    diff: diffOf('@@ -0,0 +2 @@', '+# A', `+${value}`),
  });
  assert.equal(blocked.status, 'blocked');
  assert.ok(blocked.status === 'blocked');
  assert.equal(blocked.reason, 'credential_finding');
  assert.equal(blocked.diffPatchAllowed, false);
  assert.deepEqual(
    blocked.findings.map((f) => [f.check, f.path, f.line]),
    [
      ['C2', 'docs/a.md', 2],
      ['C2', DIFF_LABEL, 3],
    ],
  );
  assertNoText(blocked, value);
  const unscanned = decideChangeSet({
    files: [{ path: 'img/logo.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]) }],
    diff: enc(''),
  });
  assert.equal(unscanned.status, 'blocked');
});

test('every result is deeply frozen', () => {
  const report = scanArtifact('a.txt', enc(openAi()));
  assert.ok(Object.isFrozen(report));
  assert.ok(Object.isFrozen(report.findings));
  assert.ok(report.findings.every((finding) => Object.isFrozen(finding)));
  const decision = decideChangeSet({ files: [], diff: diffOf('@@ -0,0 +1 @@', `+${openAi()}`) });
  assert.ok(Object.isFrozen(decision));
  const redaction = redactArtifact('a.txt', enc(openAi()));
  assert.ok(Object.isFrozen(redaction));
  assert.ok(redaction.status === 'withheld' && Object.isFrozen(redaction.checks));
  assert.ok(Object.isFrozen(guardOutbound('a.txt', enc(openAi()))));
});

test('scanning stays linear on adversarial input', () => {
  const size = 2 * 1024 * 1024;
  const inputs = [
    enc(('s' + 'k-!').repeat(size / 4)),
    enc('-----' + 'BEGIN ' + 'A'.repeat(size)),
    enc(('-----' + 'BEGIN ').repeat(size / 11)),
    enc('x' + ('s' + 'k-' + 'B'.repeat(19) + '!').repeat(size / 23)),
  ];
  const started = process.hrtime.bigint();
  for (const bytes of inputs) {
    assert.equal(scanArtifact('a.txt', bytes, { key: KEY }).clean, true);
  }
  const elapsedMs = Number((process.hrtime.bigint() - started) / 1_000_000n);
  assert.ok(elapsedMs < 10_000, 'adversarial inputs must scan in linear time');
});
