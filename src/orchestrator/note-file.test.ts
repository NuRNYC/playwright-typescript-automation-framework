/**
 * Unit tests for the read-only filesystem boundary (ADR-0014, Phase 1,
 * offline validate slice). Handle substitution, growth, ancestor changes and
 * handle cleanup are driven through an injected in-memory fake; the real
 * adapter is exercised against temporary directories.
 *
 * Deterministic outcomes documented by these tests:
 * - growth past the cap after `fstat` (more bytes read than allowed) is
 *   always `too-large`, never `changed-during-read`;
 * - growth or shrinkage that stays within the cap is `changed-during-read`;
 * - a handle whose identity differs from the `lstat` result is
 *   `changed-during-open`;
 * - an observed ancestor, task-folder or note change after reading is
 *   `ancestry-changed`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  MAX_CONFIG_BYTES,
  components,
  isStrictDescendant,
  nodeReadOnlyFs,
  readBounded,
  readConfigFile,
  readTaskNote,
  resolveTaskFolder,
  type FileInfo,
  type ReadOnlyFs,
} from './note-file.ts';

const UID = 501;

// ---------------------------------------------------------------------------
// In-memory fake
// ---------------------------------------------------------------------------

interface Entry {
  info: FileInfo;
  data?: Uint8Array;
}

interface Hooks {
  /** Replaces what `fstat` returns, by call number (1-based) per fd. */
  fstat?: (call: number, info: FileInfo) => FileInfo;
  /** Extra bytes appended to the data before the first read. */
  growBy?: number;
  afterOpen?: () => void;
  afterRead?: () => void;
  readThrows?: boolean;
  closeThrows?: boolean;
  openResult?: 'missing' | 'symlink' | 'other' | 'throw';
}

let nextIdentity = 1;

function fileInfo(overrides: Partial<FileInfo> = {}): FileInfo {
  return {
    kind: 'file',
    identity: `1:${String(nextIdentity++)}`,
    nlink: 1,
    uid: UID,
    mode: 0o600,
    size: 0,
    mtime: '1000',
    ...overrides,
  };
}

function dirInfo(overrides: Partial<FileInfo> = {}): FileInfo {
  return fileInfo({ kind: 'directory', mode: 0o700, ...overrides });
}

class FakeFs implements ReadOnlyFs {
  readonly entries = new Map<string, Entry>();
  readonly realpaths = new Map<string, string>();
  readonly opened: number[] = [];
  readonly closed: number[] = [];
  hooks: Hooks = {};
  private fds = new Map<
    number,
    { entry: Entry; offset: number; fstats: number; data: Uint8Array }
  >();
  private nextFd = 10;

  addDir(path: string, overrides: Partial<FileInfo> = {}): this {
    this.entries.set(path, { info: dirInfo(overrides) });
    return this;
  }

  addFile(path: string, text: string, overrides: Partial<FileInfo> = {}): this {
    const data = new TextEncoder().encode(text);
    this.entries.set(path, { info: fileInfo({ size: data.length, ...overrides }), data });
    return this;
  }

  lstat = (path: string): FileInfo | undefined => this.entries.get(path)?.info;

  realpath = (path: string): string => {
    const mapped = this.realpaths.get(path);
    if (mapped !== undefined) return mapped;
    if (!this.entries.has(path)) throw new Error('ENOENT');
    return path;
  };

  open = (path: string): ReturnType<ReadOnlyFs['open']> => {
    const forced = this.hooks.openResult;
    if (forced === 'throw') throw new Error('boom');
    if (forced !== undefined) return { ok: false, reason: forced };
    const entry = this.entries.get(path);
    if (entry === undefined) return { ok: false, reason: 'missing' };
    if (entry.info.kind === 'symlink') return { ok: false, reason: 'symlink' };
    const fd = this.nextFd++;
    const base = entry.data ?? new Uint8Array();
    const grown = new Uint8Array(base.length + (this.hooks.growBy ?? 0)).fill(0x78);
    grown.set(base);
    this.fds.set(fd, { entry, offset: 0, fstats: 0, data: grown });
    this.opened.push(fd);
    this.hooks.afterOpen?.();
    return { ok: true, fd };
  };

  fstat = (fd: number): FileInfo => {
    const handle = this.fds.get(fd);
    if (handle === undefined) throw new Error('EBADF');
    handle.fstats += 1;
    // Like a real handle, fstat follows the opened file, not the path.
    const info = handle.entry.info;
    return this.hooks.fstat ? this.hooks.fstat(handle.fstats, info) : info;
  };

  read = (fd: number, buffer: Uint8Array, offset: number, length: number): number => {
    if (this.hooks.readThrows) throw new Error('EIO');
    const handle = this.fds.get(fd);
    if (handle === undefined) throw new Error('EBADF');
    const chunk = handle.data.subarray(handle.offset, handle.offset + length);
    buffer.set(chunk, offset);
    handle.offset += chunk.length;
    if (handle.offset >= handle.data.length) this.hooks.afterRead?.();
    return chunk.length;
  };

  close = (fd: number): void => {
    this.closed.push(fd);
    this.fds.delete(fd);
    if (this.hooks.closeThrows) throw new Error('EIO');
  };

  assertClosed(): void {
    assert.deepEqual([...this.closed].sort(), [...this.opened].sort(), 'every handle closed');
  }
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

test('components and strict descendants compare whole path components', () => {
  assert.deepEqual(components('/'), []);
  assert.deepEqual(components('/a/b'), ['a', 'b']);
  assert.equal(isStrictDescendant('/v/tasks/x.md', '/v/tasks'), true);
  assert.equal(isStrictDescendant('/v/tasks/a/x.md', '/v/tasks'), true);
  assert.equal(isStrictDescendant('/v/tasks', '/v/tasks'), false);
  assert.equal(isStrictDescendant('/v/tasks-old/x.md', '/v/tasks'), false);
  assert.equal(isStrictDescendant('/v/taskss/x.md', '/v/tasks'), false);
  assert.equal(isStrictDescendant('/x.md', '/'), true);
});

// ---------------------------------------------------------------------------
// readBounded
// ---------------------------------------------------------------------------

function boundedFixture(text = 'hello'): { fs: FakeFs; expected: FileInfo } {
  const fs = new FakeFs().addFile('/f', text);
  const expected = fs.lstat('/f');
  assert.ok(expected);
  return { fs, expected };
}

test('readBounded reads a regular file and closes it', () => {
  const { fs, expected } = boundedFixture();
  const out = readBounded(fs, '/f', { expected, maxBytes: 10 });
  assert.equal(out.ok, true);
  if (out.ok) assert.equal(new TextDecoder().decode(out.bytes), 'hello');
  fs.assertClosed();
  assert.equal(fs.opened.length, 1);
});

test('readBounded refuses with a fixed code and always closes the handle', () => {
  const cases: [string, (fs: FakeFs, e: FileInfo) => void, number, string][] = [
    [
      'fifo on the handle',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, kind: 'fifo' })),
      10,
      'not-regular-file',
    ],
    [
      'substituted handle',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, identity: 'x:y' })),
      10,
      'changed-during-open',
    ],
    [
      'hard link on the handle',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, nlink: 2 })),
      10,
      'multiple-links',
    ],
    [
      'stated size above cap',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, size: 11 })),
      10,
      'too-large',
    ],
    ['growth past cap after fstat', (fs) => (fs.hooks.growBy = 6), 10, 'too-large'],
    ['growth within cap', (fs) => (fs.hooks.growBy = 2), 10, 'changed-during-read'],
    [
      'size changes between fstats',
      (fs) => (fs.hooks.fstat = (n, i) => (n === 2 ? { ...i, size: 6 } : i)),
      10,
      'changed-during-read',
    ],
    [
      'mtime changes between fstats',
      (fs) => (fs.hooks.fstat = (n, i) => (n === 2 ? { ...i, mtime: '2' } : i)),
      10,
      'changed-during-read',
    ],
    [
      'identity changes between fstats',
      (fs) => (fs.hooks.fstat = (n, i) => (n === 2 ? { ...i, identity: 'z:z' } : i)),
      10,
      'changed-during-read',
    ],
    [
      'shrink after fstat',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, size: 7 })),
      10,
      'changed-during-read',
    ],
    ['read error', (fs) => (fs.hooks.readThrows = true), 10, 'unreadable'],
  ];
  for (const [name, arrange, maxBytes, code] of cases) {
    const { fs, expected } = boundedFixture();
    arrange(fs, expected);
    const out = readBounded(fs, '/f', { expected, maxBytes });
    assert.deepEqual(out, { ok: false, code }, name);
    fs.assertClosed();
    assert.equal(fs.opened.length, 1, name);
  }
});

test('readBounded maps open failures without opening a handle', () => {
  for (const [reason, code] of [
    ['missing', 'changed-during-open'],
    ['symlink', 'changed-during-open'],
    ['other', 'unreadable'],
    ['throw', 'unreadable'],
  ] as const) {
    const { fs, expected } = boundedFixture();
    fs.hooks.openResult = reason;
    assert.deepEqual(readBounded(fs, '/f', { expected, maxBytes: 10 }), { ok: false, code });
    assert.deepEqual(fs.opened, []);
  }
});

test('readBounded enforces owner-only rules on the handle', () => {
  const { fs, expected } = boundedFixture();
  fs.hooks.fstat = (_n, i) => ({ ...i, mode: 0o640 });
  assert.deepEqual(readBounded(fs, '/f', { expected, maxBytes: 10, ownerOnly: { uid: UID } }), {
    ok: false,
    code: 'permissions',
  });
  fs.assertClosed();
  const other = boundedFixture();
  other.fs.hooks.fstat = (_n, i) => ({ ...i, uid: UID + 1 });
  assert.equal(
    readBounded(other.fs, '/f', { expected: other.expected, maxBytes: 10, ownerOnly: { uid: UID } })
      .ok,
    false,
  );
});

test('a failing close turns success into unreadable and keeps an earlier failure', () => {
  const ok = boundedFixture();
  ok.fs.hooks.closeThrows = true;
  assert.deepEqual(readBounded(ok.fs, '/f', { expected: ok.expected, maxBytes: 10 }), {
    ok: false,
    code: 'unreadable',
  });
  assert.equal(ok.fs.closed.length, 1, 'close attempted exactly once');

  const failed = boundedFixture();
  failed.fs.hooks.closeThrows = true;
  failed.fs.hooks.growBy = 20;
  assert.deepEqual(readBounded(failed.fs, '/f', { expected: failed.expected, maxBytes: 10 }), {
    ok: false,
    code: 'too-large',
  });
  assert.equal(failed.fs.closed.length, 1, 'close attempted exactly once');
});

test('close is attempted exactly once on every outcome', () => {
  for (const arrange of [
    (): void => undefined,
    (fs: FakeFs): void => {
      fs.hooks.readThrows = true;
    },
    (fs: FakeFs): void => {
      fs.hooks.fstat = (_n, i) => ({ ...i, kind: 'fifo' });
    },
  ]) {
    const { fs, expected } = boundedFixture();
    arrange(fs);
    readBounded(fs, '/f', { expected, maxBytes: 10 });
    assert.equal(fs.opened.length, 1);
    assert.deepEqual(fs.closed, fs.opened);
  }
});

test('exactly maxBytes is accepted; one more byte is too-large', () => {
  const exact = boundedFixture('x'.repeat(10));
  assert.equal(readBounded(exact.fs, '/f', { expected: exact.expected, maxBytes: 10 }).ok, true);
  const over = boundedFixture('x'.repeat(10));
  over.fs.hooks.growBy = 1;
  assert.deepEqual(readBounded(over.fs, '/f', { expected: over.expected, maxBytes: 10 }), {
    ok: false,
    code: 'too-large',
  });
});

// ---------------------------------------------------------------------------
// readConfigFile
// ---------------------------------------------------------------------------

const STATE = '/home/state';
const CONFIG = `${STATE}/config.json`;

function configFs(): FakeFs {
  return new FakeFs().addDir(STATE).addFile(CONFIG, '{}');
}

test('readConfigFile reads a valid owner-only config', () => {
  const fs = configFs();
  const out = readConfigFile(fs, STATE, CONFIG, UID);
  assert.equal(out.ok, true);
  fs.assertClosed();
});

test('readConfigFile refusals', () => {
  const cases: [string, (fs: FakeFs) => void, string][] = [
    ['no state dir', (fs) => fs.entries.delete(STATE), 'config-missing'],
    ['no file', (fs) => fs.entries.delete(CONFIG), 'config-missing'],
    ['state dir is a symlink', (fs) => fs.addDir(STATE, { kind: 'symlink' }), 'config-dir-invalid'],
    ['state dir group-writable', (fs) => fs.addDir(STATE, { mode: 0o770 }), 'config-dir-invalid'],
    ['state dir other owner', (fs) => fs.addDir(STATE, { uid: UID + 1 }), 'config-dir-invalid'],
    [
      'file is a symlink',
      (fs) => fs.addFile(CONFIG, '{}', { kind: 'symlink' }),
      'config-not-regular',
    ],
    ['two links', (fs) => fs.addFile(CONFIG, '{}', { nlink: 2 }), 'config-multiple-links'],
    ['group-readable', (fs) => fs.addFile(CONFIG, '{}', { mode: 0o640 }), 'config-permissions'],
    ['other owner', (fs) => fs.addFile(CONFIG, '{}', { uid: UID + 1 }), 'config-permissions'],
    ['too large', (fs) => fs.addFile(CONFIG, 'x'.repeat(MAX_CONFIG_BYTES + 1)), 'config-too-large'],
    [
      'handle substituted',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, identity: 'q:q' })),
      'config-changed',
    ],
    [
      'grows past cap after stat',
      (fs) => {
        fs.addFile(CONFIG, 'x'.repeat(MAX_CONFIG_BYTES));
        fs.hooks.growBy = 1;
      },
      'config-too-large',
    ],
    ['grows within cap', (fs) => (fs.hooks.growBy = 3), 'config-changed'],
    [
      'mode changes on the handle',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, mode: 0o644 })),
      'config-permissions',
    ],
    [
      'state dir replaced after read',
      (fs) => (fs.hooks.afterRead = () => fs.addDir(STATE)),
      'config-changed',
    ],
    ['read error', (fs) => (fs.hooks.readThrows = true), 'config-unreadable'],
  ];
  for (const [name, arrange, code] of cases) {
    const fs = configFs();
    arrange(fs);
    assert.deepEqual(readConfigFile(fs, STATE, CONFIG, UID), { ok: false, code }, name);
    fs.assertClosed();
  }
  const throwing = configFs();
  throwing.lstat = () => {
    throw new Error('EACCES /private/path');
  };
  assert.deepEqual(readConfigFile(throwing, STATE, CONFIG, UID), {
    ok: false,
    code: 'config-unreadable',
  });
});

// ---------------------------------------------------------------------------
// resolveTaskFolder
// ---------------------------------------------------------------------------

test('resolveTaskFolder', () => {
  const fs = new FakeFs().addDir('/vault').addDir('/vault/a').addDir('/vault/a/tasks');
  assert.deepEqual(resolveTaskFolder(fs, '/vault', 'a/tasks', UID), {
    ok: true,
    taskDir: '/vault/a/tasks',
  });
  fs.realpaths.set('/alias', '/vault');
  assert.deepEqual(resolveTaskFolder(fs, '/alias', 'a/tasks', UID), {
    ok: true,
    taskDir: '/vault/a/tasks',
  });
  assert.deepEqual(resolveTaskFolder(fs, '/missing', 'a/tasks', UID), {
    ok: false,
    code: 'vault-root-invalid',
  });
  assert.deepEqual(resolveTaskFolder(fs, '/vault', 'a/none', UID), {
    ok: false,
    code: 'task-folder-invalid',
  });
  fs.realpaths.set('/vault/a/tasks', '/elsewhere/tasks');
  assert.deepEqual(resolveTaskFolder(fs, '/vault', 'a/tasks', UID), {
    ok: false,
    code: 'task-folder-invalid',
  });
  const other = new FakeFs().addDir('/vault', { uid: UID + 1 }).addDir('/vault/t');
  assert.deepEqual(resolveTaskFolder(other, '/vault', 't', UID), {
    ok: false,
    code: 'vault-root-invalid',
  });
  const fileTask = new FakeFs().addDir('/vault').addFile('/vault/t', '');
  assert.deepEqual(resolveTaskFolder(fileTask, '/vault', 't', UID), {
    ok: false,
    code: 'task-folder-invalid',
  });
});

// ---------------------------------------------------------------------------
// readTaskNote (fake: observed changes)
// ---------------------------------------------------------------------------

const TASKS = '/vault/tasks';
const NOTE = `${TASKS}/sub/note.md`;

function noteFs(): FakeFs {
  return new FakeFs().addDir(TASKS).addDir(`${TASKS}/sub`).addFile(NOTE, 'body');
}

test('readTaskNote reads a note below the task folder', () => {
  const fs = noteFs();
  const out = readTaskNote(fs, TASKS, NOTE, 64);
  assert.equal(out.ok, true);
  fs.assertClosed();
});

test('readTaskNote refuses on observed ancestor and note changes', () => {
  const cases: [string, (fs: FakeFs) => void, string][] = [
    [
      'ancestor replaced after read',
      (fs) => (fs.hooks.afterRead = () => fs.addDir(`${TASKS}/sub`)),
      'ancestry-changed',
    ],
    [
      'ancestor became symlink after read',
      (fs) => (fs.hooks.afterRead = () => fs.addDir(`${TASKS}/sub`, { kind: 'symlink' })),
      'ancestry-changed',
    ],
    [
      'task folder replaced after read',
      (fs) => (fs.hooks.afterRead = () => fs.addDir(TASKS)),
      'ancestry-changed',
    ],
    [
      'task folder realpath moved',
      (fs) => (fs.hooks.afterRead = () => fs.realpaths.set(TASKS, '/other')),
      'ancestry-changed',
    ],
    [
      'note realpath moved',
      (fs) => (fs.hooks.afterRead = () => fs.realpaths.set(NOTE, '/other/note.md')),
      'ancestry-changed',
    ],
    [
      'note replaced after read',
      (fs) => (fs.hooks.afterRead = () => fs.addFile(NOTE, 'body')),
      'ancestry-changed',
    ],
    [
      'note ancestor swapped between walk and open',
      (fs) => (fs.hooks.afterOpen = () => fs.addDir(`${TASKS}/sub`)),
      'ancestry-changed',
    ],
    [
      'handle is a different file',
      (fs) => (fs.hooks.fstat = (_n, i) => ({ ...i, identity: 'o:o' })),
      'changed-during-open',
    ],
    ['note grows past cap', (fs) => (fs.hooks.growBy = 64), 'too-large'],
  ];
  for (const [name, arrange, code] of cases) {
    const fs = noteFs();
    arrange(fs);
    assert.deepEqual(readTaskNote(fs, TASKS, NOTE, 64), { ok: false, code }, name);
    fs.assertClosed();
  }
});

test('readTaskNote refusals before opening', () => {
  const cases: [string, (fs: FakeFs) => void, string, string][] = [
    ['outside', () => undefined, '/vault/tasks-old/note.md', 'outside-task-folder'],
    ['missing ancestor', (fs) => fs.entries.delete(`${TASKS}/sub`), NOTE, 'note-missing'],
    [
      'symlinked ancestor',
      (fs) => fs.addDir(`${TASKS}/sub`, { kind: 'symlink' }),
      NOTE,
      'symlink-component',
    ],
    ['file ancestor', (fs) => fs.addFile(`${TASKS}/sub`, ''), NOTE, 'not-a-directory'],
    ['missing note', (fs) => fs.entries.delete(NOTE), NOTE, 'note-missing'],
    [
      'symlinked note',
      (fs) => fs.addFile(NOTE, 'x', { kind: 'symlink' }),
      NOTE,
      'symlink-component',
    ],
    ['fifo note', (fs) => fs.addFile(NOTE, 'x', { kind: 'fifo' }), NOTE, 'not-regular-file'],
    ['hard-linked note', (fs) => fs.addFile(NOTE, 'x', { nlink: 2 }), NOTE, 'multiple-links'],
    ['oversized note', (fs) => fs.addFile(NOTE, 'x'.repeat(65)), NOTE, 'too-large'],
    [
      'realpath differs',
      (fs) => fs.realpaths.set(NOTE, '/elsewhere.md'),
      NOTE,
      'symlink-component',
    ],
  ];
  for (const [name, arrange, path, code] of cases) {
    const fs = noteFs();
    arrange(fs);
    assert.deepEqual(readTaskNote(fs, TASKS, path, 64), { ok: false, code }, name);
    assert.deepEqual(fs.opened, [], name);
  }
});

// ---------------------------------------------------------------------------
// Real adapter
// ---------------------------------------------------------------------------

test('the real adapter opens read-only without following a final symlink', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-fs-')));
  try {
    writeFileSync(join(dir, 'a.md'), 'abc', { mode: 0o600 });
    symlinkSync(join(dir, 'a.md'), join(dir, 'link.md'));
    mkdirSync(join(dir, 'd'));
    linkSync(join(dir, 'a.md'), join(dir, 'hard.md'));

    const info = nodeReadOnlyFs.lstat(join(dir, 'a.md'));
    assert.ok(info);
    assert.equal(info.kind, 'file');
    assert.equal(info.nlink, 2);
    assert.equal(nodeReadOnlyFs.lstat(join(dir, 'link.md'))?.kind, 'symlink');
    assert.equal(nodeReadOnlyFs.lstat(join(dir, 'd'))?.kind, 'directory');
    assert.equal(nodeReadOnlyFs.lstat(join(dir, 'none')), undefined);
    assert.equal(nodeReadOnlyFs.lstat(join(dir, 'a.md', 'x')), undefined);

    assert.deepEqual(nodeReadOnlyFs.open(join(dir, 'link.md')), { ok: false, reason: 'symlink' });
    assert.deepEqual(nodeReadOnlyFs.open(join(dir, 'none')), { ok: false, reason: 'missing' });

    const opened = nodeReadOnlyFs.open(join(dir, 'a.md'));
    assert.equal(opened.ok, true);
    if (!opened.ok) return;
    try {
      const stat = nodeReadOnlyFs.fstat(opened.fd);
      assert.equal(stat.identity, info.identity);
      const buffer = new Uint8Array(8);
      assert.equal(nodeReadOnlyFs.read(opened.fd, buffer, 0, 8), 3);
    } finally {
      nodeReadOnlyFs.close(opened.fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readConfigFile rechecks the pathname and state directory after reading', () => {
  const entry = (fs: FakeFs, path: string): Entry => {
    const found = fs.entries.get(path);
    assert.ok(found);
    return found;
  };
  const cases: [string, (fs: FakeFs) => void][] = [
    [
      'config replaced in an unchanged directory',
      (fs) => {
        fs.hooks.afterRead = () => fs.addFile(CONFIG, '{}');
      },
    ],
    [
      'config removed after read',
      (fs) => {
        fs.hooks.afterRead = () => fs.entries.delete(CONFIG);
      },
    ],
    [
      'config gains a second link',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, CONFIG);
          e.info = { ...e.info, nlink: 2 };
        };
      },
    ],
    [
      'config becomes group-readable',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, CONFIG);
          e.info = { ...e.info, mode: 0o640 };
        };
      },
    ],
    [
      'config changes owner',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, CONFIG);
          e.info = { ...e.info, uid: UID + 1 };
        };
      },
    ],
    [
      'config mtime changes on the path only',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, CONFIG);
          fs.entries.set(CONFIG, { ...e, info: { ...e.info, mtime: '9999' } });
        };
      },
    ],
    [
      'state dir becomes group-writable',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, STATE);
          e.info = { ...e.info, mode: 0o770 };
        };
      },
    ],
    [
      'state dir changes owner',
      (fs) => {
        fs.hooks.afterRead = () => {
          const e = entry(fs, STATE);
          e.info = { ...e.info, uid: UID + 1 };
        };
      },
    ],
  ];
  for (const [name, arrange] of cases) {
    const fs = configFs();
    arrange(fs);
    assert.deepEqual(
      readConfigFile(fs, STATE, CONFIG, UID),
      { ok: false, code: 'config-changed' },
      name,
    );
    fs.assertClosed();
  }
});

test('readTaskNote checks the final note on one stat snapshot', () => {
  /** Counts lstat calls on the note path. */
  const counted = (fs: FakeFs): { calls: () => number } => {
    let calls = 0;
    const inner = fs.lstat;
    fs.lstat = (path: string): FileInfo | undefined => {
      if (path === NOTE) calls += 1;
      return inner(path);
    };
    return { calls: () => calls };
  };
  const replaceNote = (fs: FakeFs, change: (info: FileInfo) => FileInfo): void => {
    fs.hooks.afterRead = () => {
      const e = fs.entries.get(NOTE);
      assert.ok(e);
      fs.entries.set(NOTE, { ...e, info: change(e.info) });
    };
  };

  // Success: one lstat in the walk, exactly one in the final recheck.
  const ok = noteFs();
  const okCount = counted(ok);
  assert.equal(readTaskNote(ok, TASKS, NOTE, 64).ok, true);
  assert.equal(okCount.calls(), 2);

  const cases: [string, (info: FileInfo) => FileInfo][] = [
    ['second link', (info) => ({ ...info, nlink: 2 })],
    ['different identity', (info) => ({ ...info, identity: 'r:r' })],
    ['different size', (info) => ({ ...info, size: info.size + 1 })],
    ['different mtime', (info) => ({ ...info, mtime: '7777' })],
    ['no longer a file', (info) => ({ ...info, kind: 'fifo' })],
  ];
  for (const [name, change] of cases) {
    const fs = noteFs();
    const count = counted(fs);
    replaceNote(fs, change);
    assert.deepEqual(
      readTaskNote(fs, TASKS, NOTE, 64),
      { ok: false, code: 'ancestry-changed' },
      name,
    );
    assert.equal(count.calls(), 2, `${name}: final note stat read once`);
    fs.assertClosed();
  }
});
