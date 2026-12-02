/**
 * Unit tests for the offline change inventory core (ADR-0014 section 9).
 * Expected results are written by hand from the slice rules. Non-ASCII
 * characters are built with `String.fromCharCode`/`fromCodePoint` so the
 * source holds no ambiguous text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  CHANGE_FLAGS,
  INVENTORY_LIMITS,
  INVENTORY_PROBLEMS,
  MAX_MODE,
  compareUtf8,
  diffInventories,
  isValidatedInventory,
  validateInventory,
  type Inventory,
  type InventoryLimits,
  type InventoryProblem,
} from './change-inventory.ts';

const E_ACUTE = String.fromCharCode(0xe9); // 2 UTF-8 bytes
const COMBINING_ACUTE = String.fromCharCode(0x301);
const SHARP_S = String.fromCharCode(0xdf);
const REPLACEMENT = String.fromCharCode(0xfffd); // 3 UTF-8 bytes, UTF-16 0xFFFD
const GRINNING = String.fromCodePoint(0x1f600); // 4 UTF-8 bytes, UTF-16 surrogates
const EMPTY_DIGEST = createHash('sha256').update('').digest('hex');
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);

type Raw = Record<string, unknown>;

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function file(path: string, overrides: Raw = {}): Raw {
  return {
    path,
    classification: 'tracked',
    kind: 'file',
    mode: 0o644,
    size: 0,
    sha256: EMPTY_DIGEST,
    ...overrides,
  };
}

function symlink(path: string, target: string, overrides: Raw = {}): Raw {
  return {
    path,
    classification: 'tracked',
    kind: 'symlink',
    mode: 0o755,
    size: Buffer.byteLength(target, 'utf8'),
    sha256: sha(target),
    target,
    ...overrides,
  };
}

function valid(input: unknown, limits?: Partial<InventoryLimits>): Inventory {
  const result = validateInventory(input, limits);
  if (!result.ok) {
    assert.fail(JSON.stringify(result));
  }
  return result.inventory;
}

function problems(input: unknown, limits?: Partial<InventoryLimits>): readonly InventoryProblem[] {
  const result = validateInventory(input, limits);
  if (result.ok) {
    assert.fail('expected problems');
  }
  return result.problems;
}

function codes(input: unknown, limits?: Partial<InventoryLimits>): string[] {
  return problems(input, limits).map((p) => `${p.code}@${String(p.index)}`);
}

function pathsOf(entries: readonly { readonly path: string }[]): string[] {
  return entries.map((entry) => entry.path);
}

/** Fixed-seed linear congruential generator. */
function lcg(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state;
  };
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('limits, flags and codes are frozen with the documented defaults', () => {
  assert.deepEqual(INVENTORY_LIMITS, {
    maxEntries: 200_000,
    maxPathBytes: 4096,
    maxPathSegments: 64,
    maxTextBytes: 33_554_432,
    maxProblems: 100,
  });
  assert.equal(MAX_MODE, 0o7777);
  assert.deepEqual(CHANGE_FLAGS, ['classification', 'kind', 'mode', 'content']);
  assert.ok(Object.isFrozen(INVENTORY_LIMITS));
  assert.ok(Object.isFrozen(CHANGE_FLAGS));
  assert.ok(Object.isFrozen(INVENTORY_PROBLEMS));
  assert.equal(new Set(INVENTORY_PROBLEMS).size, INVENTORY_PROBLEMS.length);
});

// ---------------------------------------------------------------------------
// Valid inventories
// ---------------------------------------------------------------------------

test('an empty array is a valid empty inventory', () => {
  assert.deepEqual(valid([]).entries, []);
});

test('a valid inventory keeps every field and is deep-frozen', () => {
  const inventory = valid([
    file('src/a.ts', { size: 3, sha256: DIGEST_A, mode: 0o755, classification: 'untracked' }),
    symlink('link', '../outside/target'),
    file('node_modules/x', { classification: 'ignored' }),
  ]);
  assert.deepEqual(inventory.entries, [
    symlink('link', '../outside/target'),
    file('node_modules/x', { classification: 'ignored' }),
    file('src/a.ts', { size: 3, sha256: DIGEST_A, mode: 0o755, classification: 'untracked' }),
  ]);
  assert.ok(isDeepFrozen(inventory));
});

test('the result does not alias the supplied objects', () => {
  const input = [file('a')];
  const inventory = valid(input);
  (input[0] as Raw).path = 'b';
  assert.equal(inventory.entries[0]?.path, 'a');
});

test('entries are sorted by UTF-8 byte order, not UTF-16 code units', () => {
  const astral = `x${GRINNING}`;
  const bmp = `x${REPLACEMENT}`;
  assert.ok(astral < bmp, 'UTF-16 order puts the astral path first');
  const paths = pathsOf(valid([file(astral), file(bmp), file('x'), file('xa')]).entries);
  assert.deepEqual(paths, ['x', 'xa', bmp, astral]);
  const asBytes = paths.slice().sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  assert.deepEqual(paths, asBytes);
});

test('input order does not change the result', () => {
  const entries = [file('b'), file('a/c'), symlink('a/d', 'c'), file('C/e'), file(`z${GRINNING}`)];
  const reference = JSON.stringify(valid(entries));
  for (const order of [
    [4, 3, 2, 1, 0],
    [2, 0, 4, 1, 3],
    [1, 4, 0, 3, 2],
  ]) {
    assert.equal(JSON.stringify(valid(order.map((i) => entries[i]))), reference);
  }
});

test('null-prototype entries are accepted', () => {
  const entry = Object.assign(Object.create(null) as object, file('a'));
  assert.equal(valid([entry]).entries.length, 1);
});

test('literal wildcard characters and dot-prefixed names are data', () => {
  const paths = ['*', '**/x', '.git', '.env', 'a/.hidden', '...', 'a b', `caf${E_ACUTE}`];
  assert.equal(valid(paths.map((p) => file(p))).entries.length, paths.length);
});

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

test('the input must be an ordinary dense array', () => {
  for (const input of [undefined, null, {}, 'a', 1, { length: 0 }]) {
    assert.deepEqual(codes(input), ['not-array@null']);
  }
  const holey: unknown[] = [file('a')];
  holey[2] = file('b');
  assert.deepEqual(codes(holey), ['sparse-array@null']);
  assert.deepEqual(codes(new Array(3)), ['sparse-array@null']);
  const extra: unknown[] = [file('a')];
  (extra as unknown as Raw).extra = 1;
  assert.deepEqual(codes(extra), ['unsupported-structure@null']);
  const symbolic: unknown[] = [file('a')];
  (symbolic as unknown as Record<symbol, unknown>)[Symbol('s')] = 1;
  assert.deepEqual(codes(symbolic), ['unsupported-structure@null']);
  class Sub extends Array<unknown> {}
  const sub = new Sub();
  sub.push(file('a'));
  assert.deepEqual(codes(sub), ['unsupported-structure@null']);
});

test('array accessors are refused without being called', () => {
  let called = false;
  const input: unknown[] = [];
  Object.defineProperty(input, '0', {
    enumerable: true,
    get() {
      called = true;
      return file('a');
    },
  });
  assert.deepEqual(codes(input), ['unsupported-structure@null']);
  assert.equal(called, false);
});

test('entries must be plain objects of own enumerable data properties', () => {
  assert.deepEqual(codes([null, 'a', [], 1]), [
    'not-object@0',
    'not-object@1',
    'not-object@2',
    'not-object@3',
  ]);
  class Entry {
    path = 'a';
  }
  assert.deepEqual(codes([new Entry()]), ['unsupported-structure@0']);
  let called = false;
  const accessor = file('a');
  Object.defineProperty(accessor, 'size', {
    enumerable: true,
    get() {
      called = true;
      return 0;
    },
  });
  assert.deepEqual(codes([accessor]), ['unsupported-structure@0']);
  assert.equal(called, false);
  const hidden = file('a');
  Object.defineProperty(hidden, 'x', { enumerable: false, value: 1 });
  assert.deepEqual(codes([hidden]), ['unsupported-structure@0']);
  const symbolic = file('a') as Record<string | symbol, unknown>;
  symbolic[Symbol('s')] = 1;
  assert.deepEqual(codes([symbolic]), ['unsupported-structure@0']);
});

test('inherited fields are not read', () => {
  const entry = Object.create(file('a')) as object;
  assert.deepEqual(codes([entry]), ['unsupported-structure@0']);
  const own = file('a');
  delete own.mode;
  Object.setPrototypeOf(own, { mode: 0o644 });
  assert.deepEqual(codes([own]), ['unsupported-structure@0']);
});

test('keys are exact for each kind', () => {
  assert.deepEqual(codes([file('a', { extra: 1 })]), ['unknown-key@0']);
  assert.deepEqual(codes([file('a', { target: 'b' })]), ['unknown-key@0']);
  const missing = file('a');
  delete missing.sha256;
  assert.deepEqual(codes([missing]), ['missing-key@0']);
  const link = symlink('a', 'b');
  delete link.target;
  assert.deepEqual(codes([link]), ['missing-key@0']);
  const noKind = file('a');
  delete noKind.kind;
  assert.deepEqual(codes([noKind]), ['missing-key@0']);
  const noPath = file('a');
  delete noPath.path;
  assert.deepEqual(codes([noPath]), ['missing-key@0']);
});

test('unsupported and special kinds are refused', () => {
  const kinds = ['directory', 'gitlink', 'submodule', 'fifo', 'socket', 'device', 'FILE', 1, null];
  for (const kind of kinds) {
    assert.deepEqual(codes([file('a', { kind })]), ['kind-unsupported@0']);
  }
});

test('classification must be tracked, untracked or ignored', () => {
  for (const classification of ['staged', 'Tracked', '', 0, null]) {
    assert.deepEqual(codes([file('a', { classification })]), ['classification-invalid@0']);
  }
});

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

test('malformed paths get a fixed code each', () => {
  const cases: [unknown, string][] = [
    [1, 'path-not-string'],
    [null, 'path-not-string'],
    ['', 'path-empty'],
    ['a\0b', 'path-control-character'],
    ['a\nb', 'path-control-character'],
    ['a\u007fb', 'path-control-character'],
    [`a${String.fromCharCode(0x85)}b`, 'path-control-character'],
    [`a${String.fromCharCode(0xd800)}`, 'path-not-well-formed'],
    [`${String.fromCharCode(0xdc00)}a`, 'path-not-well-formed'],
    [`e${COMBINING_ACUTE}`, 'path-not-nfc'],
    ['/a', 'path-absolute'],
    ['a\\b', 'path-backslash'],
    ['a//b', 'path-empty-segment'],
    ['a/', 'path-empty-segment'],
    ['./a', 'path-dot-segment'],
    ['a/./b', 'path-dot-segment'],
    ['a/..', 'path-dot-segment'],
    ['../a', 'path-dot-segment'],
  ];
  for (const [path, code] of cases) {
    assert.deepEqual(codes([file('ok'), file(path as string)]), [`${code}@1`], String(path));
  }
});

test('path byte bound is exact and counts UTF-8 bytes', () => {
  assert.equal(valid([file('a'.repeat(4096))]).entries.length, 1);
  assert.deepEqual(codes([file('a'.repeat(4097))]), ['path-too-long@0']);
  // 2,048 two-byte characters: 2,048 code units but 4,096 bytes.
  assert.equal(valid([file(E_ACUTE.repeat(2048))]).entries.length, 1);
  assert.deepEqual(codes([file(`${E_ACUTE.repeat(2048)}a`)]), ['path-too-long@0']);
  assert.equal(valid([file(GRINNING.repeat(1024))]).entries.length, 1);
  assert.deepEqual(codes([file(`${GRINNING.repeat(1024)}a`)]), ['path-too-long@0']);
  assert.deepEqual(codes([file('ab')], { maxPathBytes: 1 }), ['path-too-long@0']);
});

test('path segment bound is exact', () => {
  const at = (n: number): string => Array.from({ length: n }, () => 's').join('/');
  assert.equal(valid([file(at(64))]).entries.length, 1);
  assert.deepEqual(codes([file(at(65))]), ['path-too-deep@0']);
  assert.equal(valid([file(at(3))], { maxPathSegments: 3 }).entries.length, 1);
  assert.deepEqual(codes([file(at(4))], { maxPathSegments: 3 }), ['path-too-deep@0']);
});

// ---------------------------------------------------------------------------
// Mode, size and digest
// ---------------------------------------------------------------------------

test('mode keeps POSIX permission bits from 0 to 0o7777', () => {
  for (const mode of [0, 0o644, 0o755, 0o4755, MAX_MODE]) {
    assert.equal(valid([file('a', { mode })]).entries[0]?.mode, mode);
  }
  for (const mode of [0o10000, 0o100644, -1, -0, 1.5, Number.NaN, Infinity, '644', null]) {
    assert.deepEqual(codes([file('a', { mode })]), ['mode-invalid@0'], String(mode));
  }
});

test('size is a non-negative safe integer', () => {
  const largest = Number.MAX_SAFE_INTEGER;
  assert.equal(valid([file('a', { size: largest })]).entries[0]?.size, largest);
  for (const size of [-1, -0, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, '1', 1n]) {
    assert.deepEqual(codes([file('a', { size })]), ['size-invalid@0'], String(size));
  }
});

test('digests are lowercase bare SHA-256 hex', () => {
  for (const sha256 of [
    DIGEST_A.toUpperCase(),
    `sha256:${DIGEST_A}`,
    DIGEST_A.slice(1),
    `${DIGEST_A}a`,
    'g'.repeat(64),
    '',
    1,
  ]) {
    assert.deepEqual(codes([file('a', { sha256 })]), ['digest-invalid@0']);
  }
});

test('every field problem of one entry is reported in fixed order', () => {
  const entry = file('/a', { classification: 'x', mode: -1, size: -1, sha256: 'x', extra: 1 });
  assert.deepEqual(codes([entry]), [
    'unknown-key@0',
    'path-absolute@0',
    'classification-invalid@0',
    'mode-invalid@0',
    'size-invalid@0',
    'digest-invalid@0',
  ]);
});

// ---------------------------------------------------------------------------
// Symlinks
// ---------------------------------------------------------------------------

test('symlink targets are kept as data and never resolved', () => {
  for (const target of ['../../etc/passwd', '/absolute', 'a//b/./c', `t${GRINNING}`, 'x\ny']) {
    const entry = valid([symlink('l', target)]).entries[0];
    assert.equal(entry?.kind, 'symlink');
    assert.equal(entry?.kind === 'symlink' ? entry.target : undefined, target);
  }
});

test('symlink size and digest must match the target text', () => {
  const target = `t${E_ACUTE}`; // 3 UTF-8 bytes
  assert.equal(valid([symlink('l', target)]).entries[0]?.size, 3);
  assert.deepEqual(codes([symlink('l', target, { size: 2 })]), ['symlink-size-mismatch@0']);
  assert.deepEqual(codes([symlink('l', target, { sha256: sha('t') })]), [
    'symlink-digest-mismatch@0',
  ]);
  assert.deepEqual(codes([symlink('l', target, { size: 0, sha256: EMPTY_DIGEST })]), [
    'symlink-size-mismatch@0',
    'symlink-digest-mismatch@0',
  ]);
});

test('symlink targets must be non-empty, well-formed and NUL-free', () => {
  for (const target of ['', 'a\0b', String.fromCharCode(0xd800), 1, null]) {
    assert.deepEqual(codes([symlink('l', 'x', { target })]), ['target-invalid@0']);
  }
});

// ---------------------------------------------------------------------------
// Combined bounds and diagnostics
// ---------------------------------------------------------------------------

test('entry count bound is checked before any element is read', () => {
  assert.deepEqual(codes(new Array(200_001)), ['too-many-entries@null']);
  assert.equal(valid([file('a'), file('b')], { maxEntries: 2 }).entries.length, 2);
  assert.deepEqual(codes([file('a'), file('b'), file('c')], { maxEntries: 2 }), [
    'too-many-entries@null',
  ]);
});

test('exactly 200,000 entries are accepted', () => {
  const entries = Array.from({ length: 200_000 }, (_, i) => file(`f${String(i)}`));
  assert.equal(valid(entries).entries.length, 200_000);
});

test('combined path and target text bound is exact and stops validation', () => {
  // 'ab' (2) + 'l' (1) + 'xyz' (3) = 6 bytes.
  const input = [file('ab'), symlink('l', 'xyz')];
  assert.equal(valid(input, { maxTextBytes: 6 }).entries.length, 2);
  assert.deepEqual(codes(input, { maxTextBytes: 5 }), ['text-too-large@1']);
  assert.deepEqual(codes([...input, file('/bad')], { maxTextBytes: 5 }), ['text-too-large@1']);
  // Multi-byte text counts UTF-8 bytes.
  assert.equal(valid([file(E_ACUTE)], { maxTextBytes: 2 }).entries.length, 1);
  assert.deepEqual(codes([file(E_ACUTE)], { maxTextBytes: 1 }), ['text-too-large@0']);
  // Invalid text is charged too.
  assert.deepEqual(codes([file('/abc'), file('d')], { maxTextBytes: 4 }), [
    'path-absolute@0',
    'text-too-large@1',
  ]);
});

test('problems are capped and report truncation', () => {
  const bad = Array.from({ length: 5 }, () => file('/a'));
  const result = validateInventory(bad, { maxProblems: 3 });
  assert.deepEqual(result, {
    ok: false,
    problems: [0, 1, 2].map((index) => ({ code: 'path-absolute', index })),
    truncated: true,
  });
  const exact = validateInventory(bad.slice(0, 3), { maxProblems: 3 });
  assert.equal(exact.ok === false && exact.truncated, false);
  const many = validateInventory(Array.from({ length: 250 }, () => file('/a')));
  assert.equal(many.ok, false);
  assert.equal(many.ok === false && many.problems.length, 100);
  assert.equal(many.ok === false && many.truncated, true);
  assert.ok(isDeepFrozen(many));
});

test('problems never echo supplied text', () => {
  const secret = 'secret-token-value';
  const result = validateInventory([
    file(`/${secret}`),
    file(secret, { kind: secret, extra: secret }),
    symlink('l', secret, { sha256: sha('other') }),
    file(`${secret}`),
    file(`${secret.toUpperCase()}`),
  ]);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
});

test('injected limits may only lower the defaults', () => {
  for (const [key, value] of [
    ['maxEntries', 200_001],
    ['maxPathBytes', 4097],
    ['maxPathSegments', 65],
    ['maxTextBytes', 32 * 1024 * 1024 + 1],
    ['maxProblems', 101],
    ['maxProblems', 0],
    ['maxEntries', -1],
    ['maxEntries', 1.5],
    ['maxEntries', Number.NaN],
  ] as const) {
    const label = `${key}=${String(value)}`;
    assert.throws(() => validateInventory([], { [key]: value }), RangeError, label);
  }
  assert.equal(valid([], { maxEntries: 0 }).entries.length, 0);
});

test('arbitrary inputs never throw', () => {
  // Fixed-seed linear congruential generator.
  const next = lcg(0x5eed);
  const pool: unknown[] = [
    undefined,
    null,
    0,
    -0,
    1.5,
    '',
    'a',
    '/',
    String.fromCharCode(0xd800),
    [],
    {},
    'file',
    'symlink',
    'tracked',
    DIGEST_A,
  ];
  const keys = ['path', 'classification', 'kind', 'mode', 'size', 'sha256', 'target', 'x'];
  const pick = (): unknown => pool[next() % pool.length];
  for (let round = 0; round < 500; round++) {
    const entries = Array.from({ length: next() % 5 }, () => {
      const entry: Raw = {};
      for (const key of keys) {
        if (next() % 3 !== 0) {
          entry[key] = pick();
        }
      }
      return next() % 7 === 0 ? pick() : entry;
    });
    const result = validateInventory(entries);
    assert.equal(typeof result.ok, 'boolean');
  }
});

// ---------------------------------------------------------------------------
// Set rules
// ---------------------------------------------------------------------------

test('duplicate and case-equivalent paths are refused at the later index', () => {
  assert.deepEqual(codes([file('a'), file('b'), file('a')]), ['duplicate-path@2']);
  assert.deepEqual(codes([file('README.md'), file('readme.md')]), ['case-equivalent-path@1']);
  assert.deepEqual(codes([file('STRASSE'), file(`stra${SHARP_S}e`)]), ['case-equivalent-path@1']);
  assert.deepEqual(codes([file('a'), symlink('A', 'x')]), ['case-equivalent-path@1']);
  assert.deepEqual(codes([file('A'), file('a'), file('a')]), [
    'case-equivalent-path@1',
    'case-equivalent-path@2',
  ]);
});

test('an entry may not be an ancestor of another, case-insensitively', () => {
  assert.deepEqual(codes([file('a/b'), file('a')]), ['leaf-has-descendant@1']);
  assert.deepEqual(codes([symlink('a', 'x'), file('a/b/c')]), ['leaf-has-descendant@0']);
  assert.deepEqual(codes([file('A'), file('a/b')]), ['leaf-has-descendant@0']);
  assert.deepEqual(codes([file('x/A'), file('a-b'), file('x/a/b')]), ['leaf-has-descendant@0']);
  // Final sigma: the case key of a segment does not depend on what follows `/`.
  const upper = String.fromCharCode(0x391, 0x3a3); // capital alpha, capital sigma
  const lower = String.fromCharCode(0x3b1, 0x3c2); // small alpha, final sigma
  assert.deepEqual(codes([file(upper), file(`${lower}/x`)]), ['leaf-has-descendant@0']);
  // Siblings that share a string prefix are fine.
  assert.equal(valid([file('a'), file('ab'), file('a-b/c'), file('a.b')]).entries.length, 4);
});

test('set problems are reported in index order', () => {
  assert.deepEqual(codes([file('a'), file('b/c'), file('b'), file('A')]), [
    'leaf-has-descendant@2',
    'case-equivalent-path@3',
  ]);
});

test('set rules run only when every entry is valid', () => {
  assert.deepEqual(codes([file('a'), file('a'), file('/x')]), ['path-absolute@2']);
});

// ---------------------------------------------------------------------------
// compareUtf8
// ---------------------------------------------------------------------------

test('compareUtf8 agrees with byte comparison of UTF-8 encodings', () => {
  const privateUse = String.fromCharCode(0xe000);
  const alphabet = ['a', 'Z', '/', E_ACUTE, REPLACEMENT, GRINNING, privateUse, '~'];
  const next = lcg(7);
  const word = (): string =>
    Array.from({ length: next() % 5 }, () => alphabet[next() % alphabet.length]).join('');
  for (let i = 0; i < 2000; i++) {
    const a = word();
    const b = word();
    assert.equal(
      Math.sign(compareUtf8(a, b)),
      Math.sign(Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))),
    );
  }
});

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

test('diffing an inventory with itself yields no changes', () => {
  const inventory = valid([file('a'), symlink('b', 'a')]);
  const none = { added: [], removed: [], modified: [] };
  assert.deepEqual(diffInventories(inventory, inventory), none);
});

test('additions, removals and modifications are sorted by UTF-8 path order', () => {
  const astral = `m${GRINNING}`;
  const bmp = `m${REPLACEMENT}`;
  const before = valid([file('keep'), file('gone'), file(astral), file(bmp)]);
  const after = valid([
    file('new'),
    file('keep'),
    file(astral, { size: 1, sha256: DIGEST_A }),
    file(bmp, { mode: 0o600 }),
    file(`n${GRINNING}`),
    file(`n${REPLACEMENT}`),
  ]);
  const diff = diffInventories(before, after);
  assert.deepEqual(pathsOf(diff.added), ['new', `n${REPLACEMENT}`, `n${GRINNING}`]);
  assert.deepEqual(pathsOf(diff.removed), ['gone']);
  const modified = diff.modified.map((m) => [m.path, m.flags]);
  assert.deepEqual(modified, [
    [bmp, ['mode']],
    [astral, ['content']],
  ]);
  assert.ok(isDeepFrozen(diff));
});

test('each changed property sets its flag in fixed order', () => {
  const base = file('p', { size: 1, sha256: DIGEST_A });
  const cases: [Raw, string[]][] = [
    [file('p', { size: 1, sha256: DIGEST_A, classification: 'ignored' }), ['classification']],
    [file('p', { size: 1, sha256: DIGEST_A, mode: 0o755 }), ['mode']],
    [file('p', { size: 1, sha256: DIGEST_B }), ['content']],
    [file('p', { size: 2, sha256: DIGEST_A }), ['content']],
    [
      symlink('p', 'x', { classification: 'untracked' }),
      ['classification', 'kind', 'mode', 'content'],
    ],
    [symlink('p', 'x', { mode: 0o644 }), ['kind', 'content']],
  ];
  for (const [after, flags] of cases) {
    const diff = diffInventories(valid([base]), valid([after]));
    assert.deepEqual(
      diff.modified.map((m) => m.flags),
      [flags],
    );
    assert.deepEqual(diff.added, []);
    assert.deepEqual(diff.removed, []);
  }
});

test('a permission-only change is observable', () => {
  const before = valid([file('s', { mode: 0o755 })]);
  const diff = diffInventories(before, valid([file('s', { mode: 0o4755 })]));
  assert.deepEqual(diff.modified[0]?.flags, ['mode']);
  assert.equal(diff.modified[0]?.before.mode, 0o755);
  assert.equal(diff.modified[0]?.after.mode, 0o4755);
});

test('a symlink retarget is a content change', () => {
  const diff = diffInventories(valid([symlink('l', 'a')]), valid([symlink('l', 'b')]));
  assert.deepEqual(diff.modified[0]?.flags, ['content']);
});

test('no rename or copy is inferred', () => {
  const content = { size: 1, sha256: DIGEST_A };
  const diff = diffInventories(
    valid([file('old', content)]),
    valid([file('new', content), file('copy', content)]),
  );
  assert.deepEqual(pathsOf(diff.added), ['copy', 'new']);
  assert.deepEqual(pathsOf(diff.removed), ['old']);
  assert.deepEqual(diff.modified, []);
});

test('a case-only change keeps both sides', () => {
  const diff = diffInventories(valid([file('Readme.md')]), valid([file('README.md')]));
  assert.deepEqual(diff.removed, [file('Readme.md')]);
  assert.deepEqual(diff.added, [file('README.md')]);
  assert.deepEqual(diff.modified, []);
});

test('a file replaced by a directory is one removal and one addition', () => {
  const diff = diffInventories(valid([file('a')]), valid([file('a/b')]));
  assert.deepEqual(pathsOf(diff.removed), ['a']);
  assert.deepEqual(pathsOf(diff.added), ['a/b']);
});

test('swapping the sides mirrors the diff', () => {
  const a = valid([file('x'), file('y', { mode: 0o600 }), symlink('z', 't')]);
  const b = valid([file('w'), file('y'), file('z')]);
  const forward = diffInventories(a, b);
  const backward = diffInventories(b, a);
  assert.deepEqual(forward.added, backward.removed);
  assert.deepEqual(forward.removed, backward.added);
  assert.deepEqual(
    forward.modified.map((m) => [m.path, m.flags, m.before, m.after]),
    backward.modified.map((m) => [m.path, m.flags, m.after, m.before]),
  );
});

test('diff output is deterministic', () => {
  const a = valid([file('b'), file('a'), symlink('c', 'x')]);
  const b = valid([file('a', { mode: 0o600 }), file('d'), symlink('c', 'y')]);
  assert.equal(JSON.stringify(diffInventories(a, b)), JSON.stringify(diffInventories(a, b)));
});

test('only validated inventories can be diffed', () => {
  const inventory = valid([file('a')]);
  const forged = { entries: [...inventory.entries] } as Inventory;
  assert.throws(() => diffInventories(forged, inventory), TypeError);
  assert.throws(() => diffInventories(inventory, forged), TypeError);
});

test('only inventories issued by validateInventory are recognised as validated', () => {
  const result = validateInventory([]);
  assert.ok(result.ok);
  assert.equal(isValidatedInventory(result.inventory), true);
  // A structural copy, or anything else, is not issued.
  for (const other of [{ ...result.inventory }, { entries: [] }, null, undefined, 1, 'x', []]) {
    assert.equal(isValidatedInventory(other), false);
  }
  // No property of the value is read.
  const trap = new Proxy(
    {},
    {
      get: () => {
        throw new Error('read');
      },
    },
  );
  assert.equal(isValidatedInventory(trap), false);
});
