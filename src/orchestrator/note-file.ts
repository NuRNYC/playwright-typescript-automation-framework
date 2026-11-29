/**
 * Read-only filesystem boundary for `orchestrate validate` (ADR-0014,
 * Phase 1, offline validate slice).
 *
 * Opens the operator configuration file and one task note, each read-only
 * with `O_NOFOLLOW | O_NONBLOCK`, checks the opened handle before reading,
 * and reads a bounded number of bytes. Nothing is ever written, created,
 * renamed or touched. Every failure maps to a fixed refusal code; no OS error
 * text and no path is ever returned.
 *
 * **Filesystem assumption.** This validator targets a local operator whose
 * directory ancestry is stable while a lookup runs. A component walk with
 * `lstat`, a `realpath` comparison and matching device/inode identifiers on
 * the opened file cannot guarantee the ancestry against a concurrent
 * directory replacement: Node offers no `openat`-style lookup relative to a
 * held directory handle and no `O_RESOLVE_BENEATH`. What the code does is
 * recheck everything it can observe — the identity of every ancestor
 * directory, the task folder's real path, the note's real path and the
 * file's identity, size and modification time — after reading, and refuse
 * on any mismatch. A replacement that is undone before the recheck would not
 * be seen. A successful validation is therefore a report, never a stored
 * authorization: no later model call or implementation step may rely on it.
 * Stronger guarantees for later execution are a separate design decision.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type BigIntStats,
} from 'node:fs';

/** Largest configuration file accepted, in bytes. */
export const MAX_CONFIG_BYTES = 16 * 1024;

export type FileKind = 'file' | 'directory' | 'symlink' | 'fifo' | 'other';

/** What the boundary needs to know about one filesystem object. */
export interface FileInfo {
  readonly kind: FileKind;
  /** `dev:ino`, stable while the object exists. */
  readonly identity: string;
  readonly nlink: number;
  readonly uid: number;
  /** Permission bits only (`mode & 0o7777`). */
  readonly mode: number;
  readonly size: number;
  /** Modification time in nanoseconds, as a decimal string. */
  readonly mtime: string;
}

export type OpenResult =
  | { readonly ok: true; readonly fd: number }
  | { readonly ok: false; readonly reason: 'missing' | 'symlink' | 'other' };

/**
 * The only filesystem operations the validator performs. Every method may
 * throw; callers map any exception to a fixed refusal code.
 */
export interface ReadOnlyFs {
  /** `undefined` when nothing exists at the path. Never follows a final symlink. */
  readonly lstat: (path: string) => FileInfo | undefined;
  readonly realpath: (path: string) => string;
  /** Opens read-only with `O_NOFOLLOW | O_NONBLOCK`. */
  readonly open: (path: string) => OpenResult;
  readonly fstat: (fd: number) => FileInfo;
  /** Reads into `buffer` at `offset`; returns the byte count, 0 at end of file. */
  readonly read: (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
  readonly close: (fd: number) => void;
}

export type ReadCode =
  | 'changed-during-open'
  | 'changed-during-read'
  | 'not-regular-file'
  | 'multiple-links'
  | 'permissions'
  | 'too-large'
  | 'unreadable';

export type ReadOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: ReadCode };

export interface ReadRules {
  /** The `lstat` result observed before opening; the handle must match it. */
  readonly expected: FileInfo;
  readonly maxBytes: number;
  /** When set, the file must be owned by this uid and have no group or other bits. */
  readonly ownerOnly?: { readonly uid: number };
}

/**
 * Opens `path` and reads it under `rules`. The handle is closed on every
 * path. Outcomes, in the order they are checked:
 * 1. open fails: `changed-during-open` (the path no longer holds the file
 *    observed with `lstat`: missing or now a symlink), else `unreadable`;
 * 2. the handle is not a regular file: `not-regular-file`;
 * 3. the handle's identity differs from `expected`: `changed-during-open`;
 * 4. more than one link: `multiple-links`;
 * 5. owner or permission rule fails: `permissions`;
 * 6. size above the limit: `too-large`;
 * 7. more than `maxBytes` bytes actually read, including growth after the
 *    stat: `too-large`;
 * 8. a second `fstat` shows a different identity, size or modification time,
 *    or the bytes read differ from the stated size: `changed-during-read`.
 * Any exception: `unreadable`. The handle is closed exactly once; if closing
 * fails after an otherwise successful read the outcome is `unreadable`, and
 * an earlier failure code is kept.
 */
export function readBounded(fs: ReadOnlyFs, path: string, rules: ReadRules): ReadOutcome {
  let opened: OpenResult;
  try {
    opened = fs.open(path);
  } catch {
    return { ok: false, code: 'unreadable' };
  }
  if (!opened.ok) {
    return {
      ok: false,
      code: opened.reason === 'other' ? 'unreadable' : 'changed-during-open',
    };
  }
  const { fd } = opened;
  let outcome: ReadOutcome;
  try {
    outcome = readOpened(fs, fd, rules);
  } catch {
    outcome = { ok: false, code: 'unreadable' };
  }
  // Close exactly once. A failed close turns a success into `unreadable`;
  // an earlier, more specific failure is kept.
  let closed = true;
  try {
    fs.close(fd);
  } catch {
    closed = false;
  }
  if (!closed && outcome.ok) {
    return { ok: false, code: 'unreadable' };
  }
  return outcome;
}

function readOpened(fs: ReadOnlyFs, fd: number, rules: ReadRules): ReadOutcome {
  const first = fs.fstat(fd);
  if (first.kind !== 'file') {
    return { ok: false, code: 'not-regular-file' };
  }
  if (first.identity !== rules.expected.identity) {
    return { ok: false, code: 'changed-during-open' };
  }
  if (first.nlink !== 1) {
    return { ok: false, code: 'multiple-links' };
  }
  if (rules.ownerOnly && !isOwnerOnly(first, rules.ownerOnly.uid)) {
    return { ok: false, code: 'permissions' };
  }
  if (first.size > rules.maxBytes) {
    return { ok: false, code: 'too-large' };
  }

  // Read at most maxBytes + 1 bytes: one extra byte proves growth past the cap.
  const buffer = new Uint8Array(rules.maxBytes + 1);
  let total = 0;
  while (total < buffer.length) {
    const n = fs.read(fd, buffer, total, buffer.length - total);
    if (n <= 0) {
      break;
    }
    total += n;
  }
  if (total > rules.maxBytes) {
    return { ok: false, code: 'too-large' };
  }

  const second = fs.fstat(fd);
  if (
    second.identity !== first.identity ||
    second.size !== first.size ||
    second.mtime !== first.mtime ||
    total !== first.size
  ) {
    return { ok: false, code: 'changed-during-read' };
  }
  return { ok: true, bytes: buffer.slice(0, total) };
}

/** Owned by `uid`, with no group or other permission bits. */
export function isOwnerOnly(info: FileInfo, uid: number): boolean {
  return info.uid === uid && (info.mode & 0o077) === 0;
}

// ---------------------------------------------------------------------------
// Path components
// ---------------------------------------------------------------------------

/** Components of an absolute, already-validated path (`/a/b` gives `['a', 'b']`). */
export function components(absolute: string): string[] {
  return absolute === '/' ? [] : absolute.slice(1).split('/');
}

/** `child` lies strictly below `parent`, compared component by component. */
export function isStrictDescendant(child: string, parent: string): boolean {
  const c = components(child);
  const p = components(parent);
  return c.length > p.length && p.every((segment, i) => c[i] === segment);
}

// ---------------------------------------------------------------------------
// Configuration file
// ---------------------------------------------------------------------------

export type ConfigReadCode =
  | 'config-missing'
  | 'config-dir-invalid'
  | 'config-not-regular'
  | 'config-multiple-links'
  | 'config-permissions'
  | 'config-too-large'
  | 'config-changed'
  | 'config-unreadable';

export type ConfigReadOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: ConfigReadCode };

const CONFIG_CODES: Readonly<Record<ReadCode, ConfigReadCode>> = {
  'changed-during-open': 'config-changed',
  'changed-during-read': 'config-changed',
  'not-regular-file': 'config-not-regular',
  'multiple-links': 'config-multiple-links',
  permissions: 'config-permissions',
  'too-large': 'config-too-large',
  unreadable: 'config-unreadable',
};

/**
 * Reads the configuration file `file` inside `stateDir`.
 *
 * The state directory must be a real directory (not a symlink) owned by
 * `uid` and not writable by group or others. The file must be a regular
 * file with one link, owned by `uid` with no group or other permission bits,
 * and at most `MAX_CONFIG_BYTES`. The same rules are checked again on the
 * opened handle. After reading, the pathname must still name the same
 * regular file (identity, size, modification time, one link, owner-only
 * permissions) and the state directory must keep its identity and rules;
 * any observed change is `config-changed`.
 */
export function readConfigFile(
  fs: ReadOnlyFs,
  stateDir: string,
  file: string,
  uid: number,
): ConfigReadOutcome {
  try {
    const dir = fs.lstat(stateDir);
    if (dir === undefined) {
      return { ok: false, code: 'config-missing' };
    }
    if (!isSafeStateDir(dir, uid)) {
      return { ok: false, code: 'config-dir-invalid' };
    }
    const info = fs.lstat(file);
    if (info === undefined) {
      return { ok: false, code: 'config-missing' };
    }
    if (info.kind !== 'file') {
      return { ok: false, code: 'config-not-regular' };
    }
    if (info.nlink !== 1) {
      return { ok: false, code: 'config-multiple-links' };
    }
    if (!isOwnerOnly(info, uid)) {
      return { ok: false, code: 'config-permissions' };
    }
    if (info.size > MAX_CONFIG_BYTES) {
      return { ok: false, code: 'config-too-large' };
    }
    const read = readBounded(fs, file, {
      expected: info,
      maxBytes: MAX_CONFIG_BYTES,
      ownerOnly: { uid },
    });
    if (!read.ok) {
      return { ok: false, code: CONFIG_CODES[read.code] };
    }
    // Observable recheck: the pathname must still name the file that was
    // read, with the same metadata, and the state directory must still meet
    // its rules. Path-based, so subject to the module's ancestry assumption.
    const fileNow = fs.lstat(file);
    const dirNow = fs.lstat(stateDir);
    if (
      !sameFile(fileNow, info) ||
      fileNow?.nlink !== 1 ||
      !isOwnerOnly(fileNow, uid) ||
      dirNow === undefined ||
      dirNow.identity !== dir.identity ||
      !isSafeStateDir(dirNow, uid)
    ) {
      return { ok: false, code: 'config-changed' };
    }
    return { ok: true, bytes: read.bytes };
  } catch {
    return { ok: false, code: 'config-unreadable' };
  }
}

/** A real directory owned by `uid`, not writable by group or others. */
function isSafeStateDir(info: FileInfo, uid: number): boolean {
  return info.kind === 'directory' && info.uid === uid && (info.mode & 0o022) === 0;
}

// ---------------------------------------------------------------------------
// Vault root and task folder
// ---------------------------------------------------------------------------

export type FolderCode = 'vault-root-invalid' | 'task-folder-invalid';

export type FolderOutcome =
  | { readonly ok: true; readonly taskDir: string }
  | { readonly ok: false; readonly code: FolderCode };

/**
 * Resolves the vault root with `realpath`; it must be a directory owned by
 * `uid`. The task folder is the real root joined with `taskFolder` (already
 * validated as a relative path with no `.`, `..` or empty segment). Its
 * `realpath` must equal that joined path exactly, which rules out a symlink
 * in any of its segments, and it must be a directory strictly inside the
 * root. Nothing is created.
 */
export function resolveTaskFolder(
  fs: ReadOnlyFs,
  vaultRoot: string,
  taskFolder: string,
  uid: number,
): FolderOutcome {
  let root: string;
  try {
    root = fs.realpath(vaultRoot);
    const info = fs.lstat(root);
    if (info?.kind !== 'directory' || info.uid !== uid) {
      return { ok: false, code: 'vault-root-invalid' };
    }
  } catch {
    return { ok: false, code: 'vault-root-invalid' };
  }
  const joined = root === '/' ? `/${taskFolder}` : `${root}/${taskFolder}`;
  try {
    if (fs.realpath(joined) !== joined || fs.lstat(joined)?.kind !== 'directory') {
      return { ok: false, code: 'task-folder-invalid' };
    }
  } catch {
    return { ok: false, code: 'task-folder-invalid' };
  }
  if (!isStrictDescendant(joined, root)) {
    return { ok: false, code: 'task-folder-invalid' };
  }
  return { ok: true, taskDir: joined };
}

// ---------------------------------------------------------------------------
// Task note
// ---------------------------------------------------------------------------

export type NoteReadCode =
  | 'outside-task-folder'
  | 'note-missing'
  | 'symlink-component'
  | 'not-a-directory'
  | 'not-regular-file'
  | 'multiple-links'
  | 'too-large'
  | 'changed-during-open'
  | 'changed-during-read'
  | 'ancestry-changed'
  | 'unreadable'
  /** Not produced for notes (no owner rule applies); kept so read codes pass through. */
  | 'permissions';

export type NoteReadOutcome =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly code: NoteReadCode };

/**
 * Reads the task note at the absolute, lexically validated `notePath`,
 * which must lie strictly inside the real task folder `taskDir`.
 *
 * Sequence (first failure wins):
 * 1. strict descendant check by path components: `outside-task-folder`;
 * 2. `lstat` of the task folder and of every intermediate component: each
 *    must exist (`note-missing`), not be a symlink (`symlink-component`) and
 *    be a directory (`not-a-directory`); their identities are recorded;
 * 3. `lstat` of the note: it must exist (`note-missing`), not be a symlink
 *    (`symlink-component`), be a regular file (`not-regular-file`), have one
 *    link (`multiple-links`) and be at most `maxBytes` (`too-large`);
 * 4. `realpath` of the note must equal `notePath` (`symlink-component`);
 * 5. bounded read on the opened handle (see `readBounded`);
 * 6. recheck: the task folder and every recorded ancestor keep their
 *    identity, the task folder's and the note's `realpath` are unchanged,
 *    and the note path still holds the file that was read, with the same
 *    size and modification time and one link (`ancestry-changed`).
 * Any exception: `unreadable`.
 *
 * See the filesystem assumption at the top of this module: these checks
 * detect observable changes; they do not guarantee ancestry against a
 * concurrent directory replacement.
 */
export function readTaskNote(
  fs: ReadOnlyFs,
  taskDir: string,
  notePath: string,
  maxBytes: number,
): NoteReadOutcome {
  if (!isStrictDescendant(notePath, taskDir)) {
    return { ok: false, code: 'outside-task-folder' };
  }
  try {
    const rest = components(notePath).slice(components(taskDir).length);
    const ancestors: { path: string; identity: string }[] = [];
    const task = fs.lstat(taskDir);
    if (task?.kind !== 'directory') {
      return { ok: false, code: 'ancestry-changed' };
    }
    ancestors.push({ path: taskDir, identity: task.identity });

    let current = taskDir;
    for (const segment of rest.slice(0, -1)) {
      current = `${current}/${segment}`;
      const info = fs.lstat(current);
      if (info === undefined) {
        return { ok: false, code: 'note-missing' };
      }
      if (info.kind === 'symlink') {
        return { ok: false, code: 'symlink-component' };
      }
      if (info.kind !== 'directory') {
        return { ok: false, code: 'not-a-directory' };
      }
      ancestors.push({ path: current, identity: info.identity });
    }

    const note = fs.lstat(notePath);
    if (note === undefined) {
      return { ok: false, code: 'note-missing' };
    }
    if (note.kind === 'symlink') {
      return { ok: false, code: 'symlink-component' };
    }
    if (note.kind !== 'file') {
      return { ok: false, code: 'not-regular-file' };
    }
    if (note.nlink !== 1) {
      return { ok: false, code: 'multiple-links' };
    }
    if (note.size > maxBytes) {
      return { ok: false, code: 'too-large' };
    }
    if (fs.realpath(notePath) !== notePath) {
      return { ok: false, code: 'symlink-component' };
    }

    const read = readBounded(fs, notePath, { expected: note, maxBytes });
    if (!read.ok) {
      return read;
    }

    const unchanged =
      ancestors.every(({ path, identity }) => {
        const now = fs.lstat(path);
        return now?.kind === 'directory' && now.identity === identity;
      }) &&
      fs.realpath(taskDir) === taskDir &&
      fs.realpath(notePath) === notePath &&
      // One snapshot of the final note for kind, identity, size, mtime and
      // link count.
      isSameSingleLinkFile(fs.lstat(notePath), note);
    if (!unchanged) {
      return { ok: false, code: 'ancestry-changed' };
    }
    return read;
  } catch {
    return { ok: false, code: 'unreadable' };
  }
}

/** `sameFile`, and still exactly one link; evaluated on one snapshot. */
function isSameSingleLinkFile(now: FileInfo | undefined, before: FileInfo): boolean {
  return now !== undefined && sameFile(now, before) && now.nlink === 1;
}

function sameFile(now: FileInfo | undefined, before: FileInfo): boolean {
  return (
    now?.kind === 'file' &&
    now.identity === before.identity &&
    now.size === before.size &&
    now.mtime === before.mtime
  );
}

// ---------------------------------------------------------------------------
// Real Node adapter
// ---------------------------------------------------------------------------

function infoOf(stats: BigIntStats): FileInfo {
  const kind: FileKind = stats.isSymbolicLink()
    ? 'symlink'
    : stats.isFile()
      ? 'file'
      : stats.isDirectory()
        ? 'directory'
        : stats.isFIFO()
          ? 'fifo'
          : 'other';
  return {
    kind,
    identity: `${String(stats.dev)}:${String(stats.ino)}`,
    nlink: Number(stats.nlink),
    uid: Number(stats.uid),
    mode: Number(stats.mode & 0o7777n),
    size: Number(stats.size),
    mtime: String(stats.mtimeNs),
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

const O_NOFOLLOW: number | undefined = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW;
const O_NONBLOCK: number | undefined = (constants as { O_NONBLOCK?: number }).O_NONBLOCK;

/** The real, read-only adapter. */
export const nodeReadOnlyFs: ReadOnlyFs = {
  lstat: (path) => {
    try {
      return infoOf(lstatSync(path, { bigint: true }));
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
        return undefined;
      }
      throw error;
    }
  },
  realpath: (path) => realpathSync(path),
  open: (path) => {
    if (O_NOFOLLOW === undefined || O_NONBLOCK === undefined) {
      return { ok: false, reason: 'other' };
    }
    try {
      return { ok: true, fd: openSync(path, constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK) };
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') {
        return { ok: false, reason: 'missing' };
      }
      // ELOOP (Linux) / EMLINK, EFTYPE (BSD, macOS): the final component is a symlink.
      if (code === 'ELOOP' || code === 'EMLINK' || code === 'EFTYPE') {
        return { ok: false, reason: 'symlink' };
      }
      return { ok: false, reason: 'other' };
    }
  },
  fstat: (fd) => infoOf(fstatSync(fd, { bigint: true })),
  read: (fd, buffer, offset, length) => readSync(fd, buffer, offset, length, null),
  close: (fd) => {
    closeSync(fd);
  },
};
