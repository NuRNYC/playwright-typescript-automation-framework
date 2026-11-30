/**
 * Bounded offline inventory collection for trusted fixtures (ADR-0014
 * section 9, Phase 1). Synchronous, read-only and offline: no Git, no child
 * process, no clock, no environment.
 *
 * `collectInventory(root, { classify })` walks a caller-supplied canonical
 * absolute directory on a supported POSIX platform (macOS or Linux) and
 * hands what it read to `validateInventory`, so the same path rules apply to
 * collected and supplied data. It returns that validator's inventory, one
 * fixed collection code for the whole collection, or the validator's
 * problems. Codes never contain path or name text. On any other platform the
 * result is `platform-unsupported`.
 *
 * Classification comes only from the required caller-supplied `classify`
 * function. Nothing is inferred from Git. `classify` runs once per leaf, in
 * traversal order, after the walk has finished and every handle is closed;
 * a value it returns that is not a classification is reported by the
 * validator, and an exception it throws propagates to the caller.
 *
 * Root. It must be an absolute path that `realpath` returns unchanged (no
 * symlink anywhere on it, no trailing slash) and a directory.
 *
 * Traversal. Depth first. Each directory's names are read as raw bytes,
 * counted against `maxDirEntries` and `maxNodes` as they are read, and
 * sorted by byte order before any of them is used, so the walk order, the
 * output order and the first reported failure do not depend on the order
 * the filesystem lists names in. Then, for each name in order:
 * 1. it must be well-formed UTF-8 (`name-not-utf8`); a leading byte order
 *    mark is kept, so the decoded name addresses the same file;
 * 2. it must not be empty, `.`, `..` or contain `/` or NUL (`name-invalid`);
 * 3. a name equal to `.git` under `caseKey` is refused before the node is
 *    read (`git-metadata-present`), whether it is a directory or a file;
 * 4. the relative path's segments, UTF-8 bytes and the running text total
 *    are checked (`path-too-deep`, `path-too-long`, `text-too-large`);
 * 5. `lstat`, never `stat`: a node on another device is refused
 *    (`cross-device`). A directory is listed and walked. A regular file is
 *    hashed and a symlink's text is read. Anything else (FIFO, socket,
 *    device, unknown) is refused without being opened (`unsupported-node`).
 *
 * Directories produce no entry: the inventory format stays leaf-only, so an
 * empty directory and a directory's mode, times or ownership are not
 * recorded. Directories still count against `maxNodes`, `maxDirEntries`,
 * `maxPathSegments`, `maxPathBytes` and `maxTextBytes`.
 *
 * Regular files. The size from `lstat` is checked against `maxFileBytes`
 * before the file is opened and charged to `maxReadBytes` before any byte is
 * read. The file is opened read-only with `O_NOFOLLOW | O_NONBLOCK`; `fstat`
 * on the descriptor must match the `lstat` result (type, device, inode,
 * permission bits, size, modification and change times). Exactly `size`
 * bytes are read through one reused 64 KiB buffer into SHA-256, then one more
 * read must return end of file. `fstat` and `lstat` are repeated afterwards.
 * The descriptor is closed exactly once on every path.
 *
 * Symlinks. The link text is read as bytes with `readlink`, never followed,
 * resolved or opened. Its length must equal the `lstat` size, it is charged
 * to `maxTextBytes`, it must be well-formed UTF-8 (`target-not-utf8`), and
 * the entry's size and digest are of those bytes. Mode is the link's own
 * permission bits.
 *
 * Change detection. Every directory is listed between two `lstat` calls that
 * must match, every leaf is checked as above, and after the walk every
 * visited node, the root included, is checked with `lstat` again and the
 * root's `realpath` once more. A detected difference, or a node that went
 * missing, changed type, or became a symlink (`ENOENT`, `ENOTDIR`, `ELOOP`),
 * is `changed-during-collection`. Any other filesystem error is `io-error`
 * with an allowlisted `errno` (`other` otherwise). The collector never
 * retries and never returns a partial inventory: every failure is a failure
 * of the whole collection.
 *
 * Exceptions. Only caller errors throw: a non-string root, a missing
 * `classify`, a `limits` value that is not an object (`TypeError`), a limit
 * that is unknown, not a safe integer, negative or above its default
 * (`RangeError`), or an exception from `classify` itself.
 *
 * Non-claims. This collector is for trusted, quiescent fixtures. It is
 * unsuitable for live or adversarial worktrees.
 * - Pathname checks can miss concurrent replacement. Every call resolves the
 *   whole path again: `O_NOFOLLOW` covers only the last component, Node's
 *   `opendir` follows symlinks, and Node has no `openat`, `fdopendir` or
 *   `RESOLVE_BENEATH`. Results that carry an identity (`lstat`, and `fstat`
 *   after `open`) are compared with the first observation, but a directory
 *   listing and a symlink's text carry none. An ancestor swapped and restored
 *   around `opendir` or `readlink` is not detected, so names can be omitted or
 *   added from elsewhere and link text can come from another link.
 * - Change and modification times are evidence, not proof: timestamp
 *   granularity, delayed updates from memory-mapped writes and inode reuse
 *   can hide a change. The tree is never observed at a single instant.
 * - A hard link is recorded as is; it may share content with a file outside
 *   the root. Containment of symlink targets is not checked.
 * - Ownership, extended attributes, ACLs and file flags are not recorded.
 * - The bounds limit work, not wall-clock time.
 * Production containment, writer checks, origin attribution and round digest
 * binding are later layers.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  readlinkSync,
  realpathSync,
  type BigIntStats,
  type OpenDirOptions,
} from 'node:fs';

import {
  INVENTORY_LIMITS,
  validateInventory,
  type Classification,
  type EntryKind,
  type Inventory,
  type InventoryProblem,
} from './change-inventory.ts';
import { caseKey } from './path-policy.ts';

export interface CollectLimits {
  /** Leaves (files and symlinks) per collection. */
  readonly maxEntries: number;
  /** Nodes below the root, directories included, counted as names are read. */
  readonly maxNodes: number;
  /** Names read from one directory. */
  readonly maxDirEntries: number;
  /** UTF-8 bytes per relative path, directories included. */
  readonly maxPathBytes: number;
  /** Segments per relative path, directories included: the depth bound. */
  readonly maxPathSegments: number;
  /** Combined UTF-8 bytes of every visited relative path and symlink target. */
  readonly maxTextBytes: number;
  /** Bytes in one regular file. */
  readonly maxFileBytes: number;
  /** Regular-file bytes hashed in one collection. */
  readonly maxReadBytes: number;
}

/**
 * Default and maximum limits. An injected limit may only lower these. The
 * entry, path and text limits equal the validator's, which receives the same
 * values.
 */
export const COLLECT_LIMITS: CollectLimits = Object.freeze({
  maxEntries: INVENTORY_LIMITS.maxEntries,
  maxNodes: 2 * INVENTORY_LIMITS.maxEntries,
  maxDirEntries: 100_000,
  maxPathBytes: INVENTORY_LIMITS.maxPathBytes,
  maxPathSegments: INVENTORY_LIMITS.maxPathSegments,
  maxTextBytes: INVENTORY_LIMITS.maxTextBytes,
  maxFileBytes: 64 * 1024 * 1024,
  maxReadBytes: 1024 * 1024 * 1024,
});

const LIMIT_KEYS = Object.freeze(Object.keys(COLLECT_LIMITS) as (keyof CollectLimits)[]);

export const COLLECT_PROBLEMS = Object.freeze([
  'platform-unsupported',
  'root-not-absolute',
  'root-not-canonical',
  'root-missing',
  'root-unreadable',
  'root-not-directory',
  'directory-too-large',
  'too-many-nodes',
  'name-not-utf8',
  'name-invalid',
  'git-metadata-present',
  'path-too-deep',
  'path-too-long',
  'text-too-large',
  'cross-device',
  'unsupported-node',
  'too-many-entries',
  'file-too-large',
  'read-budget-exceeded',
  'target-not-utf8',
  'changed-during-collection',
  'io-error',
] as const);
export type CollectProblemCode = (typeof COLLECT_PROBLEMS)[number];

/** `errno` values reported with `io-error` and `root-unreadable`; anything else is `other`. */
export const COLLECT_ERRNOS = Object.freeze([
  'EACCES',
  'EPERM',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ENAMETOOLONG',
  'ENOMEM',
  'EOVERFLOW',
  'other',
] as const);
export type CollectErrno = (typeof COLLECT_ERRNOS)[number];

export const SUPPORTED_PLATFORMS = Object.freeze(['darwin', 'linux'] as const);

/** The caller's classification of one leaf. Must be supplied; never inferred. */
export type Classify = (path: string, kind: EntryKind) => Classification;

export type NodeKind = 'file' | 'directory' | 'symlink' | 'other';

/** What the collector needs to know about one filesystem object. */
export interface CollectStat {
  readonly kind: NodeKind;
  readonly dev: bigint;
  readonly ino: bigint;
  /** Permission bits only (`st_mode & 0o7777`). */
  readonly perm: number;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export interface CollectDir {
  /** The next name as raw bytes, or `null` at the end. */
  readonly read: () => Uint8Array | null;
  readonly close: () => void;
}

/**
 * The only filesystem operations the collector performs, all synchronous.
 * Every method may throw; an error's `code` selects the collection code.
 */
export interface CollectFs {
  readonly realpath: (path: string) => string;
  /** Never follows a final symlink. */
  readonly lstat: (path: string) => CollectStat;
  /** Follows symlinks: Node's `opendir` takes no `O_NOFOLLOW`. */
  readonly opendir: (path: string) => CollectDir;
  /** Opens read-only with `O_NOFOLLOW | O_NONBLOCK`; returns the descriptor. */
  readonly open: (path: string) => number;
  readonly fstat: (fd: number) => CollectStat;
  /** Reads into `buffer` at `offset`; returns the byte count, 0 at end of file. */
  readonly read: (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
  readonly close: (fd: number) => void;
  /** The link text as raw bytes. Never follows the link. */
  readonly readlink: (path: string) => Uint8Array;
}

export interface CollectOptions {
  readonly classify: Classify;
  readonly limits?: Partial<CollectLimits>;
  /** Test seam; defaults to `nodeCollectFs`. */
  readonly fs?: CollectFs;
}

export type CollectResult =
  | { readonly ok: true; readonly inventory: Inventory }
  | {
      readonly ok: false;
      readonly stage: 'collect';
      readonly code: CollectProblemCode;
      /** Set for `io-error` and `root-unreadable`, otherwise `null`. */
      readonly errno: CollectErrno | null;
    }
  | {
      readonly ok: false;
      readonly stage: 'validate';
      readonly problems: readonly InventoryProblem[];
      readonly truncated: boolean;
    };

/** Node returns `Buffer` names with this encoding; its type declarations omit it. */
const BUFFER_NAMES = { encoding: 'buffer' } as unknown as OpenDirOptions;

/** The Node adapter: `node:fs` synchronous calls with `bigint` stats. */
export const nodeCollectFs: CollectFs = Object.freeze({
  realpath: (path: string): string => realpathSync(path),
  lstat: (path: string): CollectStat => toStat(lstatSync(path, { bigint: true })),
  opendir: (path: string): CollectDir => {
    const dir = opendirSync(path, BUFFER_NAMES);
    return Object.freeze({
      read: (): Uint8Array | null => {
        const entry = dir.readSync();
        if (entry === null) {
          return null;
        }
        const name: unknown = entry.name;
        if (!(name instanceof Uint8Array)) {
          throw new TypeError('directory names must be bytes');
        }
        return Uint8Array.from(name);
      },
      close: (): void => {
        dir.closeSync();
      },
    });
  },
  open: (path: string): number =>
    openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK),
  fstat: (fd: number): CollectStat => toStat(fstatSync(fd, { bigint: true })),
  read: (fd: number, buffer: Uint8Array, offset: number, length: number): number =>
    readSync(fd, buffer, offset, length, null),
  close: (fd: number): void => {
    closeSync(fd);
  },
  readlink: (path: string): Uint8Array =>
    Uint8Array.from(readlinkSync(path, { encoding: 'buffer' })),
});

function toStat(stats: BigIntStats): CollectStat {
  const kind: NodeKind = stats.isFile()
    ? 'file'
    : stats.isDirectory()
      ? 'directory'
      : stats.isSymbolicLink()
        ? 'symlink'
        : 'other';
  return Object.freeze({
    kind,
    dev: stats.dev,
    ino: stats.ino,
    perm: Number(stats.mode & 0o7777n),
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
  });
}

export function isSupportedPlatform(platform: string): boolean {
  return (SUPPORTED_PLATFORMS as readonly string[]).includes(platform);
}

/**
 * Collects an inventory of the leaves below `root`. See the module comment
 * for the rules, failure codes and non-claims.
 */
export function collectInventory(root: string, options: CollectOptions): CollectResult {
  if (typeof root !== 'string') {
    throw new TypeError('root must be a string');
  }
  const { classify, limits, fs } = options;
  if (typeof classify !== 'function') {
    throw new TypeError('classify must be a function');
  }
  const bounds = resolveLimits(limits === undefined ? {} : limits);
  if (!isSupportedPlatform(process.platform)) {
    return failure('platform-unsupported', null);
  }
  let leaves: readonly Leaf[];
  try {
    leaves = walk(root, fs ?? nodeCollectFs, bounds);
  } catch (error) {
    // Filesystem failures are already `Stop`s; anything else fails closed.
    const stop = stopFor(error);
    return failure(stop.code, stop.errno);
  }
  // Every handle is closed and no filesystem call follows.
  const entries = leaves.map((leaf) => {
    const classification = classify(leaf.path, leaf.kind);
    const base = {
      path: leaf.path,
      classification,
      kind: leaf.kind,
      mode: leaf.mode,
      size: leaf.size,
      sha256: leaf.sha256,
    };
    return leaf.target === undefined ? base : { ...base, target: leaf.target };
  });
  const result = validateInventory(entries, {
    maxEntries: bounds.maxEntries,
    maxPathBytes: bounds.maxPathBytes,
    maxPathSegments: bounds.maxPathSegments,
    maxTextBytes: bounds.maxTextBytes,
  });
  if (result.ok) {
    return result;
  }
  return Object.freeze({
    ok: false,
    stage: 'validate',
    problems: result.problems,
    truncated: result.truncated,
  });
}

function failure(code: CollectProblemCode, errno: CollectErrno | null): CollectResult {
  return Object.freeze({ ok: false, stage: 'collect', code, errno });
}

function resolveLimits(limits: unknown): CollectLimits {
  if (typeof limits !== 'object' || limits === null) {
    throw new TypeError('limits must be an object');
  }
  for (const key of Object.keys(limits)) {
    if (!Object.hasOwn(COLLECT_LIMITS, key)) {
      throw new RangeError('unknown collection limit');
    }
  }
  const out: Record<keyof CollectLimits, number> = { ...COLLECT_LIMITS };
  for (const key of LIMIT_KEYS) {
    if (!Object.hasOwn(limits, key)) {
      continue;
    }
    const value: unknown = (limits as Record<string, unknown>)[key];
    if (value === undefined) {
      continue;
    }
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > COLLECT_LIMITS[key]
    ) {
      throw new RangeError(`${key} must be a safe integer from 0 to its default`);
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

/** Internal: ends the walk with one collection code. */
class Stop extends Error {
  readonly code: CollectProblemCode;
  readonly errno: CollectErrno | null;

  constructor(code: CollectProblemCode, errno: CollectErrno | null = null) {
    super(code);
    this.code = code;
    this.errno = errno;
  }
}

/** Errors that mean the node observed earlier is gone or replaced. */
const CHANGED_ERRNOS: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

function changed(): Stop {
  return new Stop('changed-during-collection');
}

function errnoOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  return typeof error.code === 'string' ? error.code : undefined;
}

function allowlisted(code: string | undefined): CollectErrno {
  return COLLECT_ERRNOS.find((name) => name !== 'other' && name === code) ?? 'other';
}

function stopFor(error: unknown): Stop {
  if (error instanceof Stop) {
    return error;
  }
  const code = errnoOf(error);
  if (code !== undefined && CHANGED_ERRNOS.has(code)) {
    return changed();
  }
  return new Stop('io-error', allowlisted(code));
}

/** Runs one filesystem call, mapping any exception to a `Stop`. */
function attempt<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw stopFor(error);
  }
}

/**
 * Runs `body` with an open handle and closes it exactly once. A failed close
 * after a successful body is an `io-error`; after a failed body the earlier
 * failure is kept.
 */
function withHandle<T>(body: () => T, close: () => void): T {
  let value: T;
  try {
    value = body();
  } catch (error) {
    try {
      close();
    } catch {
      // The earlier failure is reported.
    }
    throw stopFor(error);
  }
  attempt(close);
  return value;
}

// ---------------------------------------------------------------------------
// Walk
// ---------------------------------------------------------------------------

const GIT_NAME = '.git';
const CHUNK_BYTES = 64 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface Leaf {
  readonly path: string;
  readonly kind: EntryKind;
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
  readonly target?: string;
}

interface Frame {
  readonly rel: string;
  /** UTF-8 bytes of `rel`. */
  readonly bytes: number;
  readonly segments: number;
  readonly names: readonly Uint8Array[];
  next: number;
}

interface Walk {
  readonly fs: CollectFs;
  readonly bounds: CollectLimits;
  readonly root: string;
  readonly dev: bigint;
  nodes: number;
  textRemaining: number;
  readRemaining: number;
  readonly leaves: Leaf[];
  /** Every visited node with its first `lstat`, rechecked after the walk. */
  readonly observed: { readonly abs: string; readonly stat: CollectStat }[];
  readonly buffer: Uint8Array;
}

function walk(root: string, fs: CollectFs, bounds: CollectLimits): Leaf[] {
  if (!root.startsWith('/')) {
    throw new Stop('root-not-absolute');
  }
  if (root.includes('\0')) {
    throw new Stop('root-not-canonical');
  }
  let real: string;
  try {
    real = fs.realpath(root);
  } catch (error) {
    const code = errnoOf(error);
    throw code === 'ENOENT' || code === 'ENOTDIR'
      ? new Stop('root-missing')
      : new Stop('root-unreadable', allowlisted(code));
  }
  if (real !== root) {
    throw new Stop('root-not-canonical');
  }
  const top = attempt(() => fs.lstat(root));
  if (top.kind !== 'directory') {
    throw new Stop('root-not-directory');
  }
  const state: Walk = {
    fs,
    bounds,
    root,
    dev: top.dev,
    nodes: 0,
    textRemaining: bounds.maxTextBytes,
    readRemaining: bounds.maxReadBytes,
    leaves: [],
    observed: [],
    buffer: new Uint8Array(CHUNK_BYTES),
  };
  const stack: Frame[] = [
    { rel: '', bytes: 0, segments: 0, names: listDirectory(state, root, top), next: 0 },
  ];
  for (let frame = stack.at(-1); frame !== undefined; frame = stack.at(-1)) {
    const name = frame.names[frame.next];
    if (name === undefined) {
      stack.pop();
      continue;
    }
    frame.next++;
    const child = visit(state, frame, name);
    if (child !== undefined) {
      stack.push(child);
    }
  }
  // Every node must still look as it did when it was read.
  for (const { abs, stat } of state.observed) {
    recheck(() => fs.lstat(abs), stat);
  }
  if (attempt(() => fs.realpath(root)) !== root) {
    throw changed();
  }
  return state.leaves;
}

/** Visits one child of `parent`; returns a frame when it is a directory. */
function visit(state: Walk, parent: Frame, raw: Uint8Array): Frame | undefined {
  const name = decodeUtf8(raw);
  if (name === undefined) {
    throw new Stop('name-not-utf8');
  }
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new Stop('name-invalid');
  }
  if (caseKey(name) === GIT_NAME) {
    throw new Stop('git-metadata-present');
  }
  const segments = parent.segments + 1;
  if (segments > state.bounds.maxPathSegments) {
    throw new Stop('path-too-deep');
  }
  const bytes = parent.segments === 0 ? raw.byteLength : parent.bytes + 1 + raw.byteLength;
  if (bytes > state.bounds.maxPathBytes) {
    throw new Stop('path-too-long');
  }
  if (bytes > state.textRemaining) {
    throw new Stop('text-too-large');
  }
  state.textRemaining -= bytes;
  const rel = parent.segments === 0 ? name : `${parent.rel}/${name}`;
  const abs = state.root === '/' ? `/${rel}` : `${state.root}/${rel}`;

  const stat = attempt(() => state.fs.lstat(abs));
  if (stat.dev !== state.dev) {
    throw new Stop('cross-device');
  }
  switch (stat.kind) {
    case 'directory':
      return { rel, bytes, segments, names: listDirectory(state, abs, stat), next: 0 };
    case 'file':
      takeEntry(state);
      state.leaves.push(readFile(state, rel, abs, stat));
      return undefined;
    case 'symlink':
      takeEntry(state);
      state.leaves.push(readSymlink(state, rel, abs, stat));
      return undefined;
    default:
      throw new Stop('unsupported-node');
  }
}

function takeEntry(state: Walk): void {
  if (state.leaves.length >= state.bounds.maxEntries) {
    throw new Stop('too-many-entries');
  }
}

/** Reads a directory's names between two matching `lstat` calls, sorted by bytes. */
function listDirectory(state: Walk, abs: string, seen: CollectStat): Uint8Array[] {
  const dir = attempt(() => state.fs.opendir(abs));
  const names = withHandle(
    () => readNames(state, dir),
    () => {
      dir.close();
    },
  );
  recheck(() => state.fs.lstat(abs), seen);
  state.observed.push({ abs, stat: seen });
  return names.sort((a, b) => Buffer.compare(a, b));
}

function readNames(state: Walk, dir: CollectDir): Uint8Array[] {
  const names: Uint8Array[] = [];
  for (let name = attempt(() => dir.read()); name !== null; name = attempt(() => dir.read())) {
    if (names.length >= state.bounds.maxDirEntries) {
      throw new Stop('directory-too-large');
    }
    if (state.nodes >= state.bounds.maxNodes) {
      throw new Stop('too-many-nodes');
    }
    state.nodes++;
    names.push(name);
  }
  return names;
}

function readFile(state: Walk, rel: string, abs: string, seen: CollectStat): Leaf {
  if (seen.size > BigInt(state.bounds.maxFileBytes)) {
    throw new Stop('file-too-large');
  }
  const size = Number(seen.size);
  if (size > state.readRemaining) {
    throw new Stop('read-budget-exceeded');
  }
  state.readRemaining -= size;
  const fd = attempt(() => state.fs.open(abs));
  const sha256 = withHandle(
    () => hashOpened(state, fd, seen, size),
    () => {
      state.fs.close(fd);
    },
  );
  recheck(() => state.fs.lstat(abs), seen);
  state.observed.push({ abs, stat: seen });
  return Object.freeze({ path: rel, kind: 'file', mode: seen.perm, size, sha256 });
}

function hashOpened(state: Walk, fd: number, seen: CollectStat, size: number): string {
  recheck(() => state.fs.fstat(fd), seen);
  const hash = createHash('sha256');
  let total = 0;
  while (total < size) {
    const count = readChunk(state, fd, Math.min(state.buffer.byteLength, size - total));
    if (count === 0) {
      // Shorter than its `lstat` size.
      throw changed();
    }
    hash.update(state.buffer.subarray(0, count));
    total += count;
  }
  if (readChunk(state, fd, 1) !== 0) {
    // Longer than its `lstat` size.
    throw changed();
  }
  recheck(() => state.fs.fstat(fd), seen);
  return hash.digest('hex');
}

function readChunk(state: Walk, fd: number, length: number): number {
  const count = attempt(() => state.fs.read(fd, state.buffer, 0, length));
  if (!Number.isSafeInteger(count) || count < 0 || count > length) {
    throw new Stop('io-error', 'other');
  }
  return count;
}

function readSymlink(state: Walk, rel: string, abs: string, seen: CollectStat): Leaf {
  // On the supported platforms a symlink's size is its text's byte count.
  if (seen.size > BigInt(state.textRemaining)) {
    throw new Stop('text-too-large');
  }
  const bytes = attempt(() => state.fs.readlink(abs));
  if (BigInt(bytes.byteLength) !== seen.size) {
    throw changed();
  }
  state.textRemaining -= bytes.byteLength;
  const target = decodeUtf8(bytes);
  if (target === undefined) {
    throw new Stop('target-not-utf8');
  }
  recheck(() => state.fs.lstat(abs), seen);
  state.observed.push({ abs, stat: seen });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return Object.freeze({
    path: rel,
    kind: 'symlink',
    mode: seen.perm,
    size: bytes.byteLength,
    sha256,
    target,
  });
}

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Repeats a stat call; any difference from `seen` is a change. */
function recheck(stat: () => CollectStat, seen: CollectStat): void {
  if (!sameNode(attempt(stat), seen)) {
    throw changed();
  }
}

function sameNode(a: CollectStat, b: CollectStat): boolean {
  return (
    a.kind === b.kind &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.perm === b.perm &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}
