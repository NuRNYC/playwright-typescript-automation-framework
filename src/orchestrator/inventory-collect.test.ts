/**
 * Unit tests for bounded offline inventory collection (ADR-0014 section 9).
 * Each test uses its own real temporary directory (resolved with `realpath`)
 * and removes it afterwards. Races, unsupported node types, other devices
 * and names the local filesystem cannot hold are produced by wrapping the
 * real adapter, so no timing, child process or privilege is needed.
 * Non-ASCII characters are built with `String.fromCharCode`.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  INVENTORY_LIMITS,
  diffInventories,
  validateInventory,
  type InventoryEntry,
} from './change-inventory.ts';
import {
  COLLECT_ERRNOS,
  COLLECT_LIMITS,
  COLLECT_PROBLEMS,
  collectInventory,
  isSupportedPlatform,
  nodeCollectFs,
  type Classify,
  type CollectDir,
  type CollectErrno,
  type CollectFs,
  type CollectStat,
  type CollectLimits,
  type CollectOptions,
  type CollectProblemCode,
  type CollectResult,
} from './inventory-collect.ts';

const EMPTY_DIGEST = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const ABC_DIGEST = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const E_ACUTE = String.fromCharCode(0xe9);
const COMBINING_ACUTE = String.fromCharCode(0x301);
const BOM = String.fromCharCode(0xfeff);
const DOTLESS_I = String.fromCharCode(0x131);
const GRINNING = String.fromCodePoint(0x1f600);
const PAST = 1_000_000; // seconds; any fixed time earlier than the test run

const untracked: Classify = () => 'untracked';

function sha(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function fixture(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inventory-collect-')));
  chmodSync(root, 0o700);
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function put(root: string, rel: string, content = '', mode = 0o644): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

function dir(root: string, rel: string, mode = 0o755): string {
  const path = join(root, rel);
  mkdirSync(path, { recursive: true });
  chmodSync(path, mode);
  return path;
}

function link(root: string, rel: string, target: string | Buffer): string {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

function linkMode(path: string): number {
  return lstatSync(path).mode & 0o7777;
}

function fileEntry(path: string, content: string, mode: number): Record<string, unknown> {
  return {
    path,
    classification: 'untracked',
    kind: 'file',
    mode,
    size: Buffer.byteLength(content),
    sha256: sha(content),
  };
}

function linkEntry(path: string, target: string, mode: number): Record<string, unknown> {
  return {
    path,
    classification: 'untracked',
    kind: 'symlink',
    mode,
    size: Buffer.byteLength(target),
    sha256: sha(target),
    target,
  };
}

// ---------------------------------------------------------------------------
// A recording wrapper over the real adapter
// ---------------------------------------------------------------------------

interface Spy {
  readonly fs: CollectFs;
  /** Operations in order, with paths relative to the root (`.` for the root). */
  readonly calls: string[];
  readonly live: { fds: number; dirs: number; doubleCloses: number; opened: number };
}

/** Wraps `patch` over `nodeCollectFs`, recording calls and handle lifetimes. */
function spy(root: string, patch: Partial<CollectFs> = {}): Spy {
  const base: CollectFs = { ...nodeCollectFs, ...patch };
  const calls: string[] = [];
  const live = { fds: 0, dirs: 0, doubleCloses: 0, opened: 0 };
  const fds = new Map<number, string>();
  const label = (path: string): string =>
    path === root ? '.' : path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const fs: CollectFs = {
    realpath: (path) => {
      calls.push(`realpath ${label(path)}`);
      return base.realpath(path);
    },
    lstat: (path) => {
      calls.push(`lstat ${label(path)}`);
      return base.lstat(path);
    },
    opendir: (path): CollectDir => {
      calls.push(`opendir ${label(path)}`);
      const handle = base.opendir(path);
      live.dirs++;
      live.opened++;
      let closed = false;
      return {
        read: () => {
          calls.push(`dir.read ${label(path)}`);
          return handle.read();
        },
        close: () => {
          calls.push(`dir.close ${label(path)}`);
          if (closed) {
            live.doubleCloses++;
          } else {
            closed = true;
            live.dirs--;
          }
          handle.close();
        },
      };
    },
    open: (path) => {
      calls.push(`open ${label(path)}`);
      const fd = base.open(path);
      fds.set(fd, label(path));
      live.fds++;
      live.opened++;
      return fd;
    },
    fstat: (fd) => {
      calls.push(`fstat ${fds.get(fd) ?? '?'}`);
      return base.fstat(fd);
    },
    read: (fd, buffer, offset, length) => {
      calls.push(`read ${fds.get(fd) ?? '?'}`);
      return base.read(fd, buffer, offset, length);
    },
    close: (fd) => {
      const name = fds.get(fd);
      calls.push(`close ${name ?? '?'}`);
      if (name === undefined) {
        live.doubleCloses++;
      } else {
        fds.delete(fd);
        live.fds--;
      }
      base.close(fd);
    },
    readlink: (path) => {
      calls.push(`readlink ${label(path)}`);
      return base.readlink(path);
    },
  };
  return { fs, calls, live };
}

function assertClosed(s: Spy): void {
  assert.deepEqual(
    { fds: s.live.fds, dirs: s.live.dirs, doubleCloses: s.live.doubleCloses },
    { fds: 0, dirs: 0, doubleCloses: 0 },
  );
}

/** Collects through a spy and checks that every handle was closed exactly once. */
function run(
  root: string,
  patch: Partial<CollectFs> = {},
  options: Partial<CollectOptions> = {},
): { result: CollectResult; spy: Spy } {
  const s = spy(root, patch);
  const result = collectInventory(root, { classify: untracked, ...options, fs: s.fs });
  assertClosed(s);
  return { result, spy: s };
}

function entriesOf(result: CollectResult): readonly InventoryEntry[] {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.ok ? result.inventory.entries : [];
}

function assertFailure(
  result: CollectResult,
  code: CollectProblemCode,
  errnoValue: CollectErrno | null = null,
): void {
  assert.ok(COLLECT_PROBLEMS.includes(code));
  assert.deepEqual(result, { ok: false, stage: 'collect', code, errno: errnoValue });
}

function listing(names: readonly Uint8Array[]): CollectDir {
  let next = 0;
  return {
    read: () => names[next++] ?? null,
    close: () => undefined,
  };
}

/** Reads a real directory's names and closes it. */
function drain(path: string): Uint8Array[] {
  const handle = nodeCollectFs.opendir(path);
  const names: Uint8Array[] = [];
  for (let name = handle.read(); name !== null; name = handle.read()) {
    names.push(name);
  }
  handle.close();
  return names;
}

/** Lists the real directory at `path`, adding `extra` raw names. */
function withNames(path: string, extra: readonly Uint8Array[]): Partial<CollectFs> {
  return {
    opendir: (p) => (p === path ? listing([...drain(p), ...extra]) : nodeCollectFs.opendir(p)),
  };
}

function errno(code: string): Error {
  return Object.assign(new Error('injected'), { code });
}

const limited = (limits: Partial<CollectLimits>): Partial<CollectOptions> => ({ limits });

// ---------------------------------------------------------------------------
// Collection
// ---------------------------------------------------------------------------

test('an empty root collects no entries', (t) => {
  const root = fixture(t);
  const { result, spy: s } = run(root);
  assert.deepEqual(entriesOf(result), []);
  assert.deepEqual(s.calls, [
    'realpath .',
    'lstat .',
    'opendir .',
    'dir.read .',
    'dir.close .',
    'lstat .',
    'lstat .',
    'realpath .',
  ]);
});

test('files are collected with paths, sizes, modes and digests', (t) => {
  const root = fixture(t);
  put(root, 'a.txt', 'abc', 0o644);
  put(root, 'dir/b', '', 0o600);
  put(root, 'dir/sub/run.sh', 'x', 0o755);
  const entries = entriesOf(run(root).result);
  assert.deepEqual(entries, [
    fileEntry('a.txt', 'abc', 0o644),
    fileEntry('dir/b', '', 0o600),
    fileEntry('dir/sub/run.sh', 'x', 0o755),
  ]);
  assert.equal(entries[0]?.sha256, ABC_DIGEST);
  assert.equal(entries[1]?.sha256, EMPTY_DIGEST);
});

test('a file larger than one read buffer is hashed completely', (t) => {
  const root = fixture(t);
  const content = 'z'.repeat(64 * 1024 * 2 + 17);
  put(root, 'big', content);
  const { result, spy: s } = run(root);
  assert.deepEqual(entriesOf(result), [fileEntry('big', content, 0o644)]);
  assert.equal(s.calls.filter((call) => call === 'read big').length, 4);
});

test('output and call order do not depend on creation or listing order', (t) => {
  const first = fixture(t);
  const second = fixture(t);
  for (const name of ['b', 'a', 'c/z', 'c/y']) {
    put(first, name, name);
  }
  for (const name of ['c/y', 'c/z', 'a', 'b']) {
    put(second, name, name);
  }
  const one = run(first);
  const two = run(second);
  assert.deepEqual(entriesOf(one.result), entriesOf(two.result));
  assert.deepEqual(one.spy.calls, two.spy.calls);

  const reversed = run(first, {
    opendir: (path) => listing(drain(path).reverse()),
  });
  assert.deepEqual(entriesOf(reversed.result), entriesOf(one.result));
  assert.deepEqual(reversed.spy.calls, one.spy.calls);
});

test('a permission-only change is a mode modification', (t) => {
  const root = fixture(t);
  const path = put(root, 'a', 'abc', 0o600);
  const first = run(root).result;
  chmodSync(path, 0o640);
  const second = run(root).result;
  assert.ok(first.ok && second.ok);
  const diff = diffInventories(first.inventory, second.inventory);
  assert.deepEqual(
    diff.modified.map((change) => [change.path, change.flags]),
    [['a', ['mode']]],
  );
});

test('symlinks are recorded as text and never followed', (t) => {
  const root = fixture(t);
  const outside = fixture(t);
  put(outside, 'secret', 'outside');
  put(root, 'real/inner', 'in');
  const links = {
    'abs-dangling': '/nonexistent/absolute/target',
    dangling: 'missing',
    'escape-dir': outside,
    'to-dir': 'real',
    'to-file': '../outside/secret',
  };
  for (const [name, target] of Object.entries(links)) {
    link(root, name, target);
  }
  const { result, spy: s } = run(root);
  const linked = (name: keyof typeof links): Record<string, unknown> =>
    linkEntry(name, links[name], linkMode(join(root, name)));
  assert.deepEqual(entriesOf(result), [
    linked('abs-dangling'),
    linked('dangling'),
    linked('escape-dir'),
    fileEntry('real/inner', 'in', 0o644),
    linked('to-dir'),
    linked('to-file'),
  ]);
  for (const name of Object.keys(links)) {
    const touching = s.calls.filter((call) => {
      const path = call.slice(call.indexOf(' ') + 1);
      return path === name || path.startsWith(`${name}/`);
    });
    assert.deepEqual(touching, [
      `lstat ${name}`,
      `readlink ${name}`,
      `lstat ${name}`,
      `lstat ${name}`,
    ]);
  }
  assert.ok(!s.calls.some((call) => call.includes(outside)));
});

test('empty directories and directory metadata produce no entries', (t) => {
  const root = fixture(t);
  dir(root, 'e');
  dir(root, 'f/g/h');
  assert.deepEqual(entriesOf(run(root).result), []);

  const d = dir(root, 'd', 0o755);
  put(root, 'd/x', 'x');
  const first = run(root).result;
  chmodSync(d, 0o700);
  utimesSync(d, PAST, PAST);
  dir(root, 'f/g/h/i');
  const second = run(root).result;
  assert.ok(first.ok && second.ok);
  assert.deepEqual(second.inventory.entries, first.inventory.entries);
  assert.deepEqual(diffInventories(first.inventory, second.inventory), {
    added: [],
    removed: [],
    modified: [],
  });
});

test('directories count against traversal limits', (t) => {
  const root = fixture(t);
  dir(root, 'a/b/c');
  // Nodes a, a/b and a/b/c; paths of 1, 3 and 5 bytes (9 in all); 3 segments.
  for (const [limits, code] of [
    [{ maxNodes: 2 }, 'too-many-nodes'],
    [{ maxPathSegments: 2 }, 'path-too-deep'],
    [{ maxPathBytes: 4 }, 'path-too-long'],
    [{ maxTextBytes: 8 }, 'text-too-large'],
  ] as const) {
    assertFailure(run(root, {}, limited(limits)).result, code);
  }
  for (const limits of [
    { maxNodes: 3 },
    { maxPathSegments: 3 },
    { maxPathBytes: 5 },
    { maxTextBytes: 9 },
    { maxEntries: 0 },
  ]) {
    assert.deepEqual(entriesOf(run(root, {}, limited(limits)).result), []);
  }
  const { result, spy: s } = run(root, {}, limited({ maxPathSegments: 2 }));
  assertFailure(result, 'path-too-deep');
  assert.ok(!s.calls.includes('lstat a/b/c'));
});

test('hard links are recorded as separate entries with the same digest', (t) => {
  const root = fixture(t);
  const path = put(root, 'one', 'shared');
  linkSync(path, join(root, 'two'));
  assert.deepEqual(entriesOf(run(root).result), [
    fileEntry('one', 'shared', 0o644),
    fileEntry('two', 'shared', 0o644),
  ]);
});

test('classify runs once per leaf after the walk and its values are used', (t) => {
  const root = fixture(t);
  put(root, 'b/file', 'f');
  link(root, 'a-link', 'b');
  put(root, 'c', 'c');
  const s = spy(root);
  const seen: [string, string, number][] = [];
  const result = collectInventory(root, {
    fs: s.fs,
    classify: (path, kind) => {
      seen.push([path, kind, s.calls.length]);
      return path === 'c' ? 'ignored' : path === 'a-link' ? 'tracked' : 'untracked';
    },
  });
  assertClosed(s);
  const total = s.calls.length;
  assert.deepEqual(seen, [
    ['a-link', 'symlink', total],
    ['b/file', 'file', total],
    ['c', 'file', total],
  ]);
  assert.deepEqual(
    entriesOf(result).map((entry) => [entry.path, entry.classification]),
    [
      ['a-link', 'tracked'],
      ['b/file', 'untracked'],
      ['c', 'ignored'],
    ],
  );
});

test('a value from classify that is not a classification fails validation', (t) => {
  const root = fixture(t);
  put(root, 'a', 'a');
  put(root, 'b', 'b');
  const classify = ((path: string) =>
    path === 'b' ? 'modified' : 'tracked') as unknown as Classify;
  assert.deepEqual(run(root, {}, { classify }).result, {
    ok: false,
    stage: 'validate',
    problems: [{ code: 'classification-invalid', index: 1 }],
    truncated: false,
  });
});

test('an exception from classify propagates after every handle is closed', (t) => {
  const root = fixture(t);
  put(root, 'a', 'a');
  const s = spy(root);
  const boom = new Error('classify failed');
  assert.throws(
    () =>
      collectInventory(root, {
        fs: s.fs,
        classify: () => {
          throw boom;
        },
      }),
    (error) => error === boom,
  );
  assertClosed(s);
});

test('caller errors throw before any filesystem call', (t) => {
  const root = fixture(t);
  const s = spy(root);
  const call = (rootArg: unknown, options: unknown) => () =>
    collectInventory(rootArg as string, options as CollectOptions);
  assert.throws(call(root, { fs: s.fs }), TypeError);
  assert.throws(call(root, { fs: s.fs, classify: 'untracked' }), TypeError);
  assert.throws(call(42, { fs: s.fs, classify: untracked }), TypeError);
  assert.throws(call(root, { fs: s.fs, classify: untracked, limits: null }), TypeError);
  for (const limits of [
    { maxNodes: COLLECT_LIMITS.maxNodes + 1 },
    { maxFileBytes: -1 },
    { maxReadBytes: 1.5 },
    { maxEntries: Number.NaN },
    { maxDirEntries: '10' },
    { maxTextBytes: Number.MAX_SAFE_INTEGER + 2 },
    { maxProblems: 1 },
    JSON.parse('{"constructor": 1}') as unknown,
    JSON.parse('{"__proto__": 1}') as unknown,
  ]) {
    assert.throws(call(root, { fs: s.fs, classify: untracked, limits }), RangeError);
  }
  assert.deepEqual(s.calls, []);
  // Inherited properties are not limits.
  const inherited = Object.create({ maxNodes: 0 }) as Partial<CollectLimits>;
  put(root, 'a', 'a');
  assert.equal(entriesOf(run(root, {}, limited(inherited)).result).length, 1);
});

test('default limits are frozen and the shared ones equal the validator limits', () => {
  assert.ok(Object.isFrozen(COLLECT_LIMITS));
  assert.ok(Object.isFrozen(COLLECT_PROBLEMS));
  assert.ok(Object.isFrozen(COLLECT_ERRNOS));
  assert.deepEqual(COLLECT_LIMITS, {
    maxEntries: INVENTORY_LIMITS.maxEntries,
    maxNodes: 2 * INVENTORY_LIMITS.maxEntries,
    maxDirEntries: 100_000,
    maxPathBytes: INVENTORY_LIMITS.maxPathBytes,
    maxPathSegments: INVENTORY_LIMITS.maxPathSegments,
    maxTextBytes: INVENTORY_LIMITS.maxTextBytes,
    maxFileBytes: 64 * 1024 * 1024,
    maxReadBytes: 1024 * 1024 * 1024,
  });
});

test('only macOS and Linux are supported platforms', () => {
  assert.equal(isSupportedPlatform('darwin'), true);
  assert.equal(isSupportedPlatform('linux'), true);
  for (const platform of ['win32', 'freebsd', 'openbsd', 'aix', 'sunos', 'android', '']) {
    assert.equal(isSupportedPlatform(platform), false);
  }
});

test('collected inventories validate again and diff cleanly', (t) => {
  const root = fixture(t);
  put(root, 'z', 'z');
  put(root, 'a/b', 'ab');
  link(root, 'l', 'z');
  const first = run(root).result;
  const second = run(root).result;
  assert.ok(first.ok && second.ok);
  const again = validateInventory(first.inventory.entries.map((entry) => ({ ...entry })));
  assert.ok(again.ok);
  assert.deepEqual(again.inventory, first.inventory);
  assert.deepEqual(diffInventories(first.inventory, second.inventory), {
    added: [],
    removed: [],
    modified: [],
  });
});

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

test('the root must be an absolute, canonical, existing directory', (t) => {
  const root = fixture(t);
  const file = put(root, 'file', 'x');
  dir(root, 'sub');
  link(root, 'alias', root);
  const cases: [string, CollectProblemCode][] = [
    ['relative/dir', 'root-not-absolute'],
    ['', 'root-not-absolute'],
    [`${root}/`, 'root-not-canonical'],
    [`${root}/sub/..`, 'root-not-canonical'],
    [`${root}/./sub`, 'root-not-canonical'],
    [join(root, 'alias'), 'root-not-canonical'],
    [`${root}/sub${String.fromCharCode(0)}`, 'root-not-canonical'],
    [file, 'root-not-directory'],
    [join(root, 'missing'), 'root-missing'],
    [join(file, 'below'), 'root-missing'],
  ];
  for (const [candidate, code] of cases) {
    const s = spy(root);
    assertFailure(collectInventory(candidate, { classify: untracked, fs: s.fs }), code);
    assert.ok(!s.calls.some((call) => call.startsWith('opendir')), candidate);
  }
  const s = spy(root, {
    realpath: () => {
      throw errno('EACCES');
    },
  });
  assertFailure(
    collectInventory(root, { classify: untracked, fs: s.fs }),
    'root-unreadable',
    'EACCES',
  );
});

// ---------------------------------------------------------------------------
// Names and targets
// ---------------------------------------------------------------------------

test('names that are not well-formed UTF-8 are refused before the node is read', (t) => {
  const root = fixture(t);
  put(root, 'ok', 'ok');
  for (const bytes of [
    [0xff],
    [0x61, 0xc3], // truncated two-byte sequence
    [0xc0, 0xaf], // overlong encoding of '/'
    [0xed, 0xa0, 0x80], // an encoded surrogate
    [0xf4, 0x90, 0x80, 0x80], // above U+10FFFF
  ]) {
    const { result, spy: s } = run(root, withNames(root, [Uint8Array.from(bytes)]));
    assertFailure(result, 'name-not-utf8');
    const read = s.calls.filter((call) => call.startsWith('lstat ') || call.startsWith('open '));
    assert.ok(
      read.every((call) => call.endsWith(' .') || call.endsWith(' ok')),
      read.join(),
    );
  }
});

test('a leading byte order mark is kept in names and symlink targets', (t) => {
  const root = fixture(t);
  put(root, `${BOM}a`, 'bom');
  link(root, 'l', `${BOM}t`);
  assert.deepEqual(entriesOf(run(root).result), [
    linkEntry('l', `${BOM}t`, linkMode(join(root, 'l'))),
    fileEntry(`${BOM}a`, 'bom', 0o644),
  ]);
});

test('multi-byte names are collected and names the validator refuses fail validation', (t) => {
  const root = fixture(t);
  const nfc = `caf${E_ACUTE}`;
  put(root, `${nfc}/${GRINNING}`, 'x');
  assert.deepEqual(entriesOf(run(root).result), [fileEntry(`${nfc}/${GRINNING}`, 'x', 0o644)]);

  for (const [name, code] of [
    [`cafe${COMBINING_ACUTE}`, 'path-not-nfc'],
    [`a${String.fromCharCode(1)}b`, 'path-control-character'],
    ['a\\b', 'path-backslash'],
  ] as const) {
    const other = fixture(t);
    put(other, name, 'x');
    assert.deepEqual(run(other).result, {
      ok: false,
      stage: 'validate',
      problems: [{ code, index: 0 }],
      truncated: false,
    });
  }
});

test('names that are empty, dot, dot-dot or contain a slash or NUL are refused', (t) => {
  const root = fixture(t);
  for (const name of ['', '.', '..', 'a/b', `a${String.fromCharCode(0)}b`]) {
    const { result } = run(root, withNames(root, [Buffer.from(name, 'utf8')]));
    assertFailure(result, 'name-invalid');
  }
});

test('a .git name in any case is refused before the node is read', (t) => {
  for (const [rel, make] of [
    ['.git', 'dir'],
    ['.GIT', 'file'],
    ['sub/.Git', 'link'],
    [`sub/deeper/.g${DOTLESS_I}t`, 'file'],
  ] as const) {
    const root = fixture(t);
    if (make === 'dir') {
      put(root, `${rel}/objects/x`, 'x');
    } else if (make === 'file') {
      put(root, rel, 'gitdir: elsewhere');
    } else {
      link(root, rel, '../elsewhere');
    }
    const { result, spy: s } = run(root);
    assertFailure(result, 'git-metadata-present');
    assert.ok(!s.calls.some((call) => call.endsWith(` ${rel}`) || call.includes(`${rel}/`)));
  }
  const root = fixture(t);
  for (const name of ['.gitignore', '.github/workflow', 'x.git', '.git-x', 'git']) {
    put(root, name, 'x');
  }
  assert.equal(entriesOf(run(root).result).length, 5);
});

test('the first failure does not depend on listing order', (t) => {
  const root = fixture(t);
  const names = [Uint8Array.from([0xff]), Buffer.from('.git'), Buffer.from('a/b')];
  for (const order of [names, names.slice().reverse()]) {
    const { result } = run(root, { opendir: () => listing(order) });
    // Byte order: '.git' (0x2e) before 'a/b' (0x61) before 0xff.
    assertFailure(result, 'git-metadata-present');
  }
});

test('symlink targets that are not well-formed UTF-8 are refused', (t) => {
  const root = fixture(t);
  link(root, 'bad', Buffer.from([0x61, 0xff]));
  assertFailure(run(root).result, 'target-not-utf8');
});

// ---------------------------------------------------------------------------
// Node types and devices
// ---------------------------------------------------------------------------

test('unsupported node types are refused without being opened', (t) => {
  const root = fixture(t);
  const fifo = put(root, 'fifo', 'x');
  const { result, spy: s } = run(root, {
    lstat: (path) => {
      const stat = nodeCollectFs.lstat(path);
      return path === fifo ? { ...stat, kind: 'other' } : stat;
    },
  });
  assertFailure(result, 'unsupported-node');
  assert.deepEqual(
    s.calls.filter((call) => call.endsWith(' fifo')),
    ['lstat fifo'],
  );
});

test('a node on another device is refused before it is read', (t) => {
  for (const make of ['dir', 'file'] as const) {
    const root = fixture(t);
    const mount = make === 'dir' ? dir(root, 'mnt') : put(root, 'mnt', 'x');
    const { result, spy: s } = run(root, {
      lstat: (path) => {
        const stat = nodeCollectFs.lstat(path);
        return path === mount ? { ...stat, dev: stat.dev + 1n } : stat;
      },
    });
    assertFailure(result, 'cross-device');
    assert.deepEqual(
      s.calls.filter((call) => call.endsWith(' mnt')),
      ['lstat mnt'],
    );
  }
});

// ---------------------------------------------------------------------------
// Bounds: each at its limit passes and one below fails before the work
// ---------------------------------------------------------------------------

test('maxFileBytes is checked before the file is opened', (t) => {
  const root = fixture(t);
  put(root, 'f', '12345');
  assert.equal(entriesOf(run(root, {}, limited({ maxFileBytes: 5 })).result).length, 1);
  const { result, spy: s } = run(root, {}, limited({ maxFileBytes: 4 }));
  assertFailure(result, 'file-too-large');
  assert.ok(!s.calls.includes('open f'));
});

test('maxReadBytes is charged before each file is opened', (t) => {
  const root = fixture(t);
  put(root, 'a', 'aaa');
  put(root, 'b', 'bbb');
  assert.equal(entriesOf(run(root, {}, limited({ maxReadBytes: 6 })).result).length, 2);
  const { result, spy: s } = run(root, {}, limited({ maxReadBytes: 5 }));
  assertFailure(result, 'read-budget-exceeded');
  assert.ok(s.calls.includes('open a'));
  assert.ok(!s.calls.includes('open b'));
});

test('maxDirEntries is checked as names are read', (t) => {
  const root = fixture(t);
  for (const name of ['d/1', 'd/2', 'd/3']) {
    put(root, name, name);
  }
  assert.equal(entriesOf(run(root, {}, limited({ maxDirEntries: 3 })).result).length, 3);
  const { result, spy: s } = run(root, {}, limited({ maxDirEntries: 2 }));
  assertFailure(result, 'directory-too-large');
  assert.equal(s.calls.filter((call) => call === 'dir.read d').length, 3);
  assert.ok(!s.calls.some((call) => call.startsWith('lstat d/')));
});

test('maxEntries counts files and symlinks, not directories', (t) => {
  const root = fixture(t);
  put(root, 'x/a', 'a');
  link(root, 'y/b', 'a');
  assert.equal(entriesOf(run(root, {}, limited({ maxEntries: 2 })).result).length, 2);
  const { result, spy: s } = run(root, {}, limited({ maxEntries: 1 }));
  assertFailure(result, 'too-many-entries');
  assert.ok(!s.calls.includes('readlink y/b'));
});

test('path bytes, segments and text are checked before the node is read', (t) => {
  const root = fixture(t);
  put(root, `ab/${E_ACUTE}`, 'x');
  link(root, 'l', 'xyz');
  // Text: 'ab' 2, 'ab/<e-acute>' 5, 'l' 1 and its target 3: 11 bytes.
  for (const limits of [{ maxPathBytes: 5 }, { maxPathSegments: 2 }, { maxTextBytes: 11 }]) {
    assert.equal(entriesOf(run(root, {}, limited(limits)).result).length, 2);
  }
  for (const [limits, code, unread] of [
    [{ maxPathBytes: 4 }, 'path-too-long', `lstat ab/${E_ACUTE}`],
    [{ maxPathSegments: 1 }, 'path-too-deep', `lstat ab/${E_ACUTE}`],
    [{ maxTextBytes: 10 }, 'text-too-large', 'readlink l'],
  ] as const) {
    const { result, spy: s } = run(root, {}, limited(limits));
    assertFailure(result, code);
    assert.ok(!s.calls.includes(unread), unread);
  }
});

// ---------------------------------------------------------------------------
// Changes during collection
// ---------------------------------------------------------------------------

/** Runs `action` once, just before the first `open` or `readlink` of `path`. */
function beforeCall(op: 'open' | 'readlink', path: string, action: () => void): Partial<CollectFs> {
  let done = false;
  const hook = (p: string): void => {
    if (p === path && !done) {
      done = true;
      action();
    }
  };
  if (op === 'open') {
    return {
      open: (p) => {
        hook(p);
        return nodeCollectFs.open(p);
      },
    };
  }
  return {
    readlink: (p) => {
      hook(p);
      return nodeCollectFs.readlink(p);
    },
  };
}

/** Runs `action(call)` before each `read` call on any descriptor. */
function onRead(action: (call: number) => void): Partial<CollectFs> {
  let calls = 0;
  return {
    read: (fd, buffer, offset, length) => {
      action(++calls);
      return nodeCollectFs.read(fd, buffer, offset, length);
    },
  };
}

test('a file that changes size before it is opened is a change', (t) => {
  const root = fixture(t);
  const path = put(root, 'f', 'abc');
  const { result, spy: s } = run(
    root,
    beforeCall('open', path, () => {
      appendFileSync(path, 'more');
    }),
  );
  assertFailure(result, 'changed-during-collection');
  assert.ok(!s.calls.includes('read f'));
});

test('same-size content rewritten during the read is a change', (t) => {
  const root = fixture(t);
  const path = put(root, 'f', 'abc');
  utimesSync(path, PAST, PAST);
  const { result, spy: s } = run(
    root,
    onRead((call) => {
      if (call === 2) {
        writeFileSync(path, 'xyz');
      }
    }),
  );
  assertFailure(result, 'changed-during-collection');
  // Caught by the second descriptor check, before the path is checked again.
  assert.deepEqual(
    s.calls.filter((call) => call.endsWith(' f')),
    ['lstat f', 'open f', 'fstat f', 'read f', 'read f', 'fstat f', 'close f'],
  );
});

test('a file that grows or shrinks during the read is a change', (t) => {
  const root = fixture(t);
  const path = put(root, 'f', 'abc');
  const grown = run(
    root,
    onRead((call) => {
      if (call === 2) {
        appendFileSync(path, 'd');
      }
    }),
  );
  assertFailure(grown.result, 'changed-during-collection');
  assert.equal(grown.spy.calls.filter((call) => call === 'read f').length, 2);

  writeFileSync(path, 'abc');
  const shrunk = run(
    root,
    onRead((call) => {
      if (call === 1) {
        truncateSync(path, 1);
      }
    }),
  );
  assertFailure(shrunk.result, 'changed-during-collection');

  const short = run(root, { read: () => 0 });
  assertFailure(short.result, 'changed-during-collection');
});

test('a file replaced by a symlink or a directory before it is opened is a change', (t) => {
  const root = fixture(t);
  const path = put(root, 'f', 'abc');
  const toLink = run(
    root,
    beforeCall('open', path, () => {
      unlinkSync(path);
      symlinkSync('elsewhere', path);
    }),
  );
  assertFailure(toLink.result, 'changed-during-collection');

  unlinkSync(path);
  put(root, 'f', 'abc');
  const toDir = run(
    root,
    beforeCall('open', path, () => {
      unlinkSync(path);
      mkdirSync(path);
    }),
  );
  assertFailure(toDir.result, 'changed-during-collection');
  // The directory was opened but never read.
  assert.ok(toDir.spy.calls.includes('close f'));
  assert.ok(!toDir.spy.calls.includes('read f'));
});

test('a file renamed over while it is open is caught by the path check', (t) => {
  const root = fixture(t);
  const spare = fixture(t);
  const path = put(root, 'f', 'abc');
  put(root, 'g', 'g');
  // The descriptor keeps reporting its first `fstat`, as if the replaced
  // file's change time had not moved; only the path check can see the swap.
  const first = new Map<number, CollectStat>();
  const { result, spy: s } = run(root, {
    ...onRead((call) => {
      if (call === 2) {
        renameSync(put(spare, 'f', 'abc'), path);
      }
    }),
    fstat: (fd) => {
      const stat = first.get(fd) ?? nodeCollectFs.fstat(fd);
      first.set(fd, stat);
      return stat;
    },
  });
  assertFailure(result, 'changed-during-collection');
  assert.ok(s.calls.includes('close f'));
  assert.ok(!s.calls.includes('lstat g'));
});

test('a listed entry removed before it is read is a change', (t) => {
  const root = fixture(t);
  put(root, 'a', 'a');
  const path = put(root, 'b', 'b');
  const { result } = run(
    root,
    beforeCall('open', join(root, 'a'), () => {
      unlinkSync(path);
    }),
  );
  assertFailure(result, 'changed-during-collection');
});

test('a directory that gains an entry while it is listed is a change', (t) => {
  const root = fixture(t);
  const d = dir(root, 'd');
  put(root, 'd/a', 'a');
  utimesSync(d, PAST, PAST);
  let done = false;
  const { result, spy: s } = run(root, {
    opendir: (path) => {
      const handle = nodeCollectFs.opendir(path);
      return path !== d
        ? handle
        : {
            read: () => {
              if (!done) {
                done = true;
                put(root, 'd/new', 'new');
              }
              return handle.read();
            },
            close: () => {
              handle.close();
            },
          };
    },
  });
  assertFailure(result, 'changed-during-collection');
  // Caught by the check after listing, before any child is read.
  assert.ok(!s.calls.some((call) => call.startsWith('lstat d/')));
});

test('a symlink retargeted between lstat and readlink is a change', (t) => {
  for (const replacement of ['bbb', 'longer-target']) {
    const root = fixture(t);
    const path = link(root, 'l', 'aaa');
    lutimesSync(path, PAST, PAST);
    const { result, spy: s } = run(
      root,
      beforeCall('readlink', path, () => {
        unlinkSync(path);
        symlinkSync(replacement, path);
      }),
    );
    assertFailure(result, 'changed-during-collection');
    // A different length is caught at once; the same length by the next lstat.
    const expected = ['lstat l', 'readlink l'];
    assert.deepEqual(
      s.calls.filter((call) => call.endsWith(' l')),
      replacement.length === 3 ? [...expected, 'lstat l'] : expected,
    );
  }
});

test('a node changed after it was read is caught by the final check', (t) => {
  const root = fixture(t);
  const a = put(root, 'a', 'abc');
  utimesSync(a, PAST, PAST);
  const d = dir(root, 'd');
  put(root, 'd/x', 'x');
  utimesSync(d, PAST, PAST);
  const z = put(root, 'z', 'z');

  const file = run(
    root,
    beforeCall('open', z, () => {
      writeFileSync(a, 'xyz');
    }),
  );
  assertFailure(file.result, 'changed-during-collection');
  assert.ok(file.spy.calls.includes('read z'));

  writeFileSync(a, 'abc');
  utimesSync(a, PAST, PAST);
  const directory = run(
    root,
    beforeCall('open', z, () => {
      put(root, 'd/later', 'later');
    }),
  );
  assertFailure(directory.result, 'changed-during-collection');
});

test('a root replaced after the walk is caught by the final check', (t) => {
  const root = fixture(t);
  put(root, 'z', 'z');
  const moved = `${root}.moved`;
  t.after(() => {
    rmSync(moved, { recursive: true, force: true });
  });
  let rootLstats = 0;
  const { result, spy: s } = run(root, {
    lstat: (path) => {
      // The root's third lstat is the first one of the final check.
      if (path === root && ++rootLstats === 3) {
        renameSync(root, moved);
        mkdirSync(root);
        writeFileSync(join(root, 'z'), 'z');
      }
      return nodeCollectFs.lstat(path);
    },
  });
  assertFailure(result, 'changed-during-collection');
  assert.ok(s.calls.includes('read z'));
  assert.equal(rootLstats, 3);
});

test('documented limit: a listing read through a swapped path can omit entries', (t) => {
  // An ancestor swapped to a symlink and restored around `opendir` leaves no
  // trace for `lstat`; the listing then comes from elsewhere. This pins the
  // non-claim in the module comment rather than endorsing the outcome.
  const root = fixture(t);
  const elsewhere = fixture(t);
  const d = dir(root, 'd');
  put(root, 'd/f', 'f');
  put(root, 'd/secret', 'secret');
  put(elsewhere, 'f', 'other');
  const { result } = run(root, {
    opendir: (path) => nodeCollectFs.opendir(path === d ? elsewhere : path),
  });
  assert.deepEqual(entriesOf(result), [fileEntry('d/f', 'f', 0o644)]);
});

// ---------------------------------------------------------------------------
// Errors and handle cleanup
// ---------------------------------------------------------------------------

test('permission errors are io-error with EACCES', (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root ignores permission bits');
    return;
  }
  const root = fixture(t);
  const file = put(root, 'f', 'f', 0o000);
  try {
    assertFailure(run(root).result, 'io-error', 'EACCES');
  } finally {
    chmodSync(file, 0o644);
  }
  unlinkSync(file);
  const d = dir(root, 'd', 0o000);
  try {
    assertFailure(run(root).result, 'io-error', 'EACCES');
  } finally {
    chmodSync(d, 0o755);
  }
});

test('errors are mapped to fixed codes and allowlisted errno values', (t) => {
  const root = fixture(t);
  put(root, 'f', 'abc');
  const failOpen = (thrown: unknown): Partial<CollectFs> => ({
    open: () => {
      throw thrown;
    },
  });
  for (const [thrown, code, errnoValue] of [
    [errno('EIO'), 'io-error', 'EIO'],
    [errno('EMFILE'), 'io-error', 'EMFILE'],
    [errno('EWEIRD'), 'io-error', 'other'],
    [errno('other'), 'io-error', 'other'],
    ['not an error', 'io-error', 'other'],
    [errno('ENOENT'), 'changed-during-collection', null],
    [errno('ENOTDIR'), 'changed-during-collection', null],
    [errno('ELOOP'), 'changed-during-collection', null],
  ] as const) {
    assertFailure(run(root, failOpen(thrown)).result, code, errnoValue);
  }
  assertFailure(
    run(root, { read: (_fd, _b, _o, length) => length + 1 }).result,
    'io-error',
    'other',
  );
  assertFailure(run(root, { read: () => -1 }).result, 'io-error', 'other');
});

test('a failed close is io-error after success, and an earlier failure is kept', (t) => {
  const root = fixture(t);
  const path = put(root, 'f', 'abc');
  const failingClose: Partial<CollectFs> = {
    close: (fd) => {
      nodeCollectFs.close(fd);
      throw errno('EIO');
    },
  };
  const afterSuccess = run(root, failingClose);
  assertFailure(afterSuccess.result, 'io-error', 'EIO');
  assert.equal(afterSuccess.spy.calls.filter((call) => call === 'close f').length, 1);

  const afterFailure = run(root, {
    ...failingClose,
    ...beforeCall('open', path, () => {
      appendFileSync(path, 'more');
    }),
  });
  assertFailure(afterFailure.result, 'changed-during-collection');
  assert.equal(afterFailure.spy.calls.filter((call) => call === 'close f').length, 1);

  const dirClose = run(root, {
    opendir: (p) => {
      const handle = nodeCollectFs.opendir(p);
      return {
        read: handle.read,
        close: () => {
          handle.close();
          throw errno('EIO');
        },
      };
    },
  });
  assertFailure(dirClose.result, 'io-error', 'EIO');
  assert.equal(dirClose.spy.calls.filter((call) => call === 'dir.close .').length, 1);
});

test('every opened descriptor and directory is closed exactly once', (t) => {
  const root = fixture(t);
  const path = put(root, 'd/f', 'abc');
  link(root, 'l', 'f');
  const scenarios: Partial<CollectFs>[] = [
    {},
    beforeCall('open', path, () => {
      appendFileSync(path, 'x');
    }),
    onRead(() => {
      throw errno('EIO');
    }),
    {
      fstat: () => {
        throw errno('EIO');
      },
    },
    withNames(join(root, 'd'), [Uint8Array.from([0xff])]),
    {
      opendir: (p) => {
        const handle = nodeCollectFs.opendir(p);
        return {
          read: () => {
            handle.read();
            throw errno('EIO');
          },
          close: handle.close,
        };
      },
    },
  ];
  for (const patch of scenarios) {
    // `run` asserts that nothing is left open and nothing is closed twice.
    const { spy: s } = run(root, patch);
    const opens = s.calls.filter((call) => call.startsWith('open ')).length;
    const closes = s.calls.filter((call) => call.startsWith('close ')).length;
    const dirOpens = s.calls.filter((call) => call.startsWith('opendir ')).length;
    const dirCloses = s.calls.filter((call) => call.startsWith('dir.close ')).length;
    assert.equal(closes, opens);
    assert.equal(dirCloses, dirOpens);
    assert.ok(s.live.opened > 0);
  }
});

test('failure results contain no path or name text', (t) => {
  const root = fixture(t);
  const sentinel = 'SENTINEL-name';
  const path = put(root, `${sentinel}/${sentinel}`, 'abc');
  const results = [
    run(root, withNames(join(root, sentinel), [Buffer.from('.git')])).result,
    run(root, withNames(join(root, sentinel), [Uint8Array.from([0x53, 0xff])])).result,
    run(
      root,
      beforeCall('open', path, () => {
        appendFileSync(path, 'x');
      }),
    ).result,
    run(root, {
      open: () => {
        throw Object.assign(new Error(`EACCES: ${path}`), { code: 'EACCES', path });
      },
    }).result,
    run(root, {}, { classify: (() => sentinel) as unknown as Classify }).result,
  ];
  for (const result of results) {
    assert.equal(result.ok, false);
    const text = JSON.stringify(result);
    assert.ok(!text.includes('SENTINEL') && !text.includes(root), text);
  }
});
