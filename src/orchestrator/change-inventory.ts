/**
 * Offline change inventory core (ADR-0014 section 9). Pure and in memory:
 * no filesystem, no child process, no Git, no clock, no environment.
 *
 * `validateInventory(input)` checks supplied snapshot data, an array of
 * entries, and returns a deep-frozen `Inventory` whose entries are sorted by
 * the UTF-8 byte order of their paths, or fixed problem codes at entry
 * indices. Problems never contain supplied text.
 *
 * Each entry is a plain object with exactly these own data properties:
 * - `path`: a repository-relative literal POSIX path. Non-empty, well-formed
 *   UTF-16, NFC, no control character, no backslash, not absolute, no empty,
 *   `.` or `..` segment. Wildcard characters are kept as literal text.
 * - `classification`: `tracked`, `untracked` or `ignored`.
 * - `kind`: `file` or `symlink`. Any other kind (directory, gitlink, FIFO,
 *   socket, device, unknown) is refused; Git index and gitlink evidence
 *   belongs to collection.
 * - `mode`: the POSIX permission bits, an integer from 0 to 0o7777, so a
 *   permission-only change is observable. File type bits are not accepted.
 * - `size`: a non-negative safe integer. For a file, the content byte count
 *   as reported; for a symlink, the UTF-8 byte count of `target`.
 * - `sha256`: a lowercase bare SHA-256 hex digest. For a file, of the
 *   content as reported; for a symlink, of the UTF-8 bytes of `target`.
 * - `target` (symlinks only): the link text, kept as data. Non-empty,
 *   well-formed, no NUL. `size` and `sha256` are checked against it. It is
 *   never resolved or followed.
 *
 * Set rules: no two entries share a path (`duplicate-path`) or a `caseKey`
 * (`case-equivalent-path`, the macOS filesystem treats case variants as one
 * file), reported at the later index; and no entry's path, under `caseKey`,
 * is a proper ancestor of another entry's path (`leaf-has-descendant`,
 * reported at the ancestor's index). Set rules run only when every entry is
 * valid on its own.
 *
 * Bounds are checked before the work they protect: the entry count before
 * any element is read; each path's UTF-16 length, then byte count, before
 * segments are split; the running total of path and target text against
 * `maxTextBytes` before each string is scanned and before a target is
 * hashed. UTF-8 never needs fewer bytes than UTF-16 code units, so a
 * code-unit count is a safe lower bound before encoding; invalid text is
 * charged at least its code units. Exceeding the combined text bound stops
 * validation at that entry. Problems are capped at `maxProblems`;
 * `truncated` is true when more were found.
 *
 * `diffInventories(before, after)` matches entries by exact path only and
 * returns sorted additions, removals and modifications; each modification
 * carries flags in the fixed order of `CHANGE_FLAGS`. No rename, copy or
 * writer is inferred. A case-only change (`Readme.md` to `README.md`) is one
 * removal and one addition, both kept, so later path checks can see it.
 *
 * Non-claims. Validation checks only the supplied data's shape and internal
 * consistency. It does not establish that the entries match a real worktree,
 * that a file's reported digest matches its content, where a symlink points,
 * that a path is contained in the worktree, or that any change is
 * authorized. A diff does not establish which process wrote a change.
 * Collection, writer checks, path authorization, generated-output
 * attribution and round digests are later layers.
 */
import { createHash } from 'node:crypto';

import { caseKey } from './path-policy.ts';

export interface InventoryLimits {
  /** Entries per inventory. */
  readonly maxEntries: number;
  /** UTF-8 bytes per path. */
  readonly maxPathBytes: number;
  /** Segments per path. */
  readonly maxPathSegments: number;
  /** Combined UTF-8 bytes of every path and symlink target. */
  readonly maxTextBytes: number;
  /** Problems reported before `truncated` is set. */
  readonly maxProblems: number;
}

/** Default and maximum limits. An injected limit may only lower these. */
export const INVENTORY_LIMITS: InventoryLimits = Object.freeze({
  maxEntries: 200_000,
  maxPathBytes: 4096,
  maxPathSegments: 64,
  maxTextBytes: 32 * 1024 * 1024,
  maxProblems: 100,
});

export const CLASSIFICATIONS = Object.freeze(['tracked', 'untracked', 'ignored'] as const);
export type Classification = (typeof CLASSIFICATIONS)[number];

export const ENTRY_KINDS = Object.freeze(['file', 'symlink'] as const);
export type EntryKind = (typeof ENTRY_KINDS)[number];

/** Highest accepted `mode`: every POSIX permission, setuid, setgid and sticky bit. */
export const MAX_MODE = 0o7777;

export const INVENTORY_PROBLEMS = Object.freeze([
  'not-array',
  'too-many-entries',
  'sparse-array',
  'unsupported-structure',
  'not-object',
  'unknown-key',
  'missing-key',
  'kind-unsupported',
  'classification-invalid',
  'path-not-string',
  'path-empty',
  'path-not-well-formed',
  'path-control-character',
  'path-not-nfc',
  'path-absolute',
  'path-backslash',
  'path-empty-segment',
  'path-dot-segment',
  'path-too-long',
  'path-too-deep',
  'mode-invalid',
  'size-invalid',
  'digest-invalid',
  'target-invalid',
  'symlink-size-mismatch',
  'symlink-digest-mismatch',
  'text-too-large',
  'duplicate-path',
  'case-equivalent-path',
  'leaf-has-descendant',
] as const);
export type InventoryProblemCode = (typeof INVENTORY_PROBLEMS)[number];

export interface InventoryProblem {
  readonly code: InventoryProblemCode;
  /** The entry index, or `null` for the input as a whole. Never path text. */
  readonly index: number | null;
}

interface EntryBase {
  readonly path: string;
  readonly classification: Classification;
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
}

export interface FileEntry extends EntryBase {
  readonly kind: 'file';
}

export interface SymlinkEntry extends EntryBase {
  readonly kind: 'symlink';
  readonly target: string;
}

export type InventoryEntry = FileEntry | SymlinkEntry;

export interface Inventory {
  /** Sorted by the UTF-8 byte order of `path`; unique under `caseKey`. */
  readonly entries: readonly InventoryEntry[];
}

export type InventoryResult =
  | { readonly ok: true; readonly inventory: Inventory }
  | {
      readonly ok: false;
      readonly problems: readonly InventoryProblem[];
      readonly truncated: boolean;
    };

/** Fixed flag order for a modification. `content` covers size, digest and symlink target. */
export const CHANGE_FLAGS = Object.freeze(['classification', 'kind', 'mode', 'content'] as const);
export type ChangeFlag = (typeof CHANGE_FLAGS)[number];

export interface Modification {
  readonly path: string;
  readonly flags: readonly ChangeFlag[];
  readonly before: InventoryEntry;
  readonly after: InventoryEntry;
}

export interface InventoryDiff {
  readonly added: readonly InventoryEntry[];
  readonly removed: readonly InventoryEntry[];
  readonly modified: readonly Modification[];
}

const DIGEST = /^[0-9a-f]{64}$/;
const INDEX = /^(?:0|[1-9][0-9]*)$/;
const BASE_KEYS = ['path', 'classification', 'kind', 'mode', 'size', 'sha256'] as const;
const SYMLINK_KEYS = [...BASE_KEYS, 'target'] as const;

/** Inventories issued by `validateInventory`; `diffInventories` accepts only these. */
const issued = new WeakSet<Inventory>();

/**
 * Compares two strings by the UTF-8 byte order of their code points
 * (equivalently, code point order). Unlike `<` on JavaScript strings, which
 * compares UTF-16 code units, it orders U+10000 and above after U+E000 to
 * U+FFFF. Meant for well-formed strings.
 */
export function compareUtf8(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      return codeUnitRank(x) - codeUnitRank(y);
    }
  }
  return a.length - b.length;
}

/** Moves surrogates (astral code points) above U+E000 to U+FFFF. */
function codeUnitRank(unit: number): number {
  if (unit >= 0xe000) {
    return unit - 0x800;
  }
  if (unit >= 0xd800) {
    return unit + 0x2000;
  }
  return unit;
}

/**
 * Validates supplied snapshot data. Never throws on bad input; throws
 * `RangeError` only when an injected limit is not a safe integer between 0
 * (1 for `maxProblems`) and its default.
 */
export function validateInventory(
  input: unknown,
  limits: Partial<InventoryLimits> = {},
): InventoryResult {
  const bounds = resolveLimits(limits);
  const problems = new Problems(bounds.maxProblems);
  const elements = readArray(input, bounds.maxEntries, problems);
  if (elements === undefined) {
    return problems.result();
  }
  const text = { remaining: bounds.maxTextBytes };
  const entries: InventoryEntry[] = [];
  for (const [index, element] of elements.entries()) {
    const outcome = readEntry(element, index, bounds, text, problems);
    if (outcome === 'stop') {
      return problems.result();
    }
    if (outcome !== undefined) {
      entries.push(outcome);
    }
    if (problems.full) {
      return problems.result();
    }
  }
  if (!problems.empty) {
    return problems.result();
  }
  checkSet(entries, problems);
  if (!problems.empty) {
    return problems.result();
  }
  const sorted = entries.slice().sort((a, b) => compareUtf8(a.path, b.path));
  const inventory: Inventory = Object.freeze({ entries: Object.freeze(sorted) });
  issued.add(inventory);
  return Object.freeze({ ok: true, inventory });
}

/**
 * Whether `value` is an inventory issued by `validateInventory`. Constant
 * time; reads no property of `value`.
 */
export function isValidatedInventory(value: unknown): value is Inventory {
  return typeof value === 'object' && value !== null && issued.has(value as Inventory);
}

/**
 * Diffs two validated inventories by exact path. Lists are sorted by UTF-8
 * path order. Throws `TypeError` for an inventory not issued by
 * `validateInventory`.
 */
export function diffInventories(before: Inventory, after: Inventory): InventoryDiff {
  if (!issued.has(before) || !issued.has(after)) {
    throw new TypeError('diffInventories accepts only validated inventories');
  }
  const added: InventoryEntry[] = [];
  const removed: InventoryEntry[] = [];
  const modified: Modification[] = [];
  const left = before.entries;
  const right = after.entries;
  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    const a = left[i];
    const b = right[j];
    if (b === undefined || (a !== undefined && compareUtf8(a.path, b.path) < 0)) {
      if (a !== undefined) {
        removed.push(a);
      }
      i++;
    } else if (a === undefined || compareUtf8(a.path, b.path) > 0) {
      added.push(b);
      j++;
    } else {
      const flags = changeFlags(a, b);
      if (flags.length > 0) {
        const change = { path: a.path, flags: Object.freeze(flags), before: a, after: b };
        modified.push(Object.freeze(change));
      }
      i++;
      j++;
    }
  }
  return Object.freeze({
    added: Object.freeze(added),
    removed: Object.freeze(removed),
    modified: Object.freeze(modified),
  });
}

function changeFlags(a: InventoryEntry, b: InventoryEntry): ChangeFlag[] {
  const flags: ChangeFlag[] = [];
  if (a.classification !== b.classification) {
    flags.push('classification');
  }
  if (a.kind !== b.kind) {
    flags.push('kind');
  }
  if (a.mode !== b.mode) {
    flags.push('mode');
  }
  if (a.size !== b.size || a.sha256 !== b.sha256 || targetOf(a) !== targetOf(b)) {
    flags.push('content');
  }
  return flags;
}

function targetOf(entry: InventoryEntry): string | undefined {
  return entry.kind === 'symlink' ? entry.target : undefined;
}

// ---------------------------------------------------------------------------
// Limits and problems
// ---------------------------------------------------------------------------

function resolveLimits(limits: Partial<InventoryLimits>): InventoryLimits {
  const out = { ...INVENTORY_LIMITS };
  for (const key of Object.keys(INVENTORY_LIMITS) as (keyof InventoryLimits)[]) {
    const value = limits[key];
    if (value === undefined) {
      continue;
    }
    const min = key === 'maxProblems' ? 1 : 0;
    if (!Number.isSafeInteger(value) || value < min || value > INVENTORY_LIMITS[key]) {
      throw new RangeError(`${key} must be a safe integer from ${String(min)} to its default`);
    }
    out[key] = value;
  }
  return out;
}

class Problems {
  readonly #max: number;
  readonly #list: InventoryProblem[] = [];
  #truncated = false;

  constructor(max: number) {
    this.#max = max;
  }

  get empty(): boolean {
    return this.#list.length === 0;
  }

  get full(): boolean {
    return this.#truncated;
  }

  add(code: InventoryProblemCode, index: number | null): undefined {
    if (this.#list.length < this.#max) {
      this.#list.push(Object.freeze({ code, index }));
    } else {
      this.#truncated = true;
    }
    return undefined;
  }

  result(): InventoryResult {
    return Object.freeze({
      ok: false,
      problems: Object.freeze(this.#list.slice()),
      truncated: this.#truncated,
    });
  }
}

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

/** An ordinary dense array of own data elements, count-checked before reading. */
function readArray(input: unknown, max: number, problems: Problems): unknown[] | undefined {
  if (!Array.isArray(input)) {
    return problems.add('not-array', null);
  }
  const length = input.length;
  if (length > max) {
    return problems.add('too-many-entries', null);
  }
  if (Object.getPrototypeOf(input) !== Array.prototype || hasSymbols(input)) {
    return problems.add('unsupported-structure', null);
  }
  const names = Object.getOwnPropertyNames(input);
  if (!names.every((name) => name === 'length' || (INDEX.test(name) && Number(name) < length))) {
    return problems.add('unsupported-structure', null);
  }
  if (names.length - 1 < length) {
    return problems.add('sparse-array', null);
  }
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
    if (descriptor === undefined) {
      return problems.add('sparse-array', null);
    }
    if (!('value' in descriptor) || descriptor.enumerable !== true) {
      return problems.add('unsupported-structure', null);
    }
    out.push(descriptor.value as unknown);
  }
  return out;
}

function hasSymbols(value: object): boolean {
  return Object.getOwnPropertySymbols(value).length > 0;
}

/**
 * Reads own enumerable data properties of a plain object. Accessors and
 * hidden properties are never read.
 */
function readFields(
  value: unknown,
  index: number,
  problems: Problems,
): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return problems.add('not-object', index);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || hasSymbols(value)) {
    return problems.add('unsupported-structure', index);
  }
  const fields = new Map<string, unknown>();
  for (const name of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return problems.add('unsupported-structure', index);
    }
    fields.set(name, descriptor.value as unknown);
  }
  return fields;
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

/** One entry, `undefined` after reporting its problems, or `stop` when the text bound is hit. */
function readEntry(
  element: unknown,
  index: number,
  bounds: InventoryLimits,
  text: { remaining: number },
  problems: Problems,
): InventoryEntry | 'stop' | undefined {
  const fields = readFields(element, index, problems);
  if (fields === undefined) {
    return undefined;
  }
  const kind = fields.get('kind');
  if (kind !== 'file' && kind !== 'symlink') {
    return problems.add(fields.has('kind') ? 'kind-unsupported' : 'missing-key', index);
  }
  const keys: readonly string[] = kind === 'file' ? BASE_KEYS : SYMLINK_KEYS;
  if ([...fields.keys()].some((name) => !keys.includes(name))) {
    problems.add('unknown-key', index);
  }
  if (keys.some((name) => !fields.has(name))) {
    problems.add('missing-key', index);
  }

  const path = fields.get('path');
  // A path is scanned only when it fits `maxPathBytes` code units; its
  // code-unit length, a lower bound on its UTF-8 byte count, is checked
  // against the text budget first.
  const scanned = typeof path === 'string' && path.length <= bounds.maxPathBytes;
  if (scanned && path.length > text.remaining) {
    problems.add('text-too-large', index);
    return 'stop';
  }
  const pathBytes = readPath(path, index, bounds, problems);
  const pathCharge = pathBytes ?? (scanned ? path.length : 0);
  if (pathCharge > text.remaining) {
    problems.add('text-too-large', index);
    return 'stop';
  }
  text.remaining -= pathCharge;

  const classification = fields.get('classification');
  if (fields.has('classification') && !isOneOf(CLASSIFICATIONS, classification)) {
    problems.add('classification-invalid', index);
  }
  const mode = fields.get('mode');
  if (fields.has('mode') && !isIntegerIn(mode, MAX_MODE)) {
    problems.add('mode-invalid', index);
  }
  const size = fields.get('size');
  const sizeValid = isIntegerIn(size, Number.MAX_SAFE_INTEGER);
  if (fields.has('size') && !sizeValid) {
    problems.add('size-invalid', index);
  }
  const sha256 = fields.get('sha256');
  const digestValid = typeof sha256 === 'string' && DIGEST.test(sha256);
  if (fields.has('sha256') && !digestValid) {
    problems.add('digest-invalid', index);
  }

  let target: string | undefined;
  if (kind === 'symlink' && fields.has('target')) {
    const raw = fields.get('target');
    // UTF-8 never uses fewer bytes than UTF-16 code units, so the length
    // check bounds the byte count before any scanning or hashing.
    if (typeof raw === 'string' && raw.length > text.remaining) {
      problems.add('text-too-large', index);
      return 'stop';
    }
    const targetBytes =
      typeof raw === 'string' && raw !== '' && !raw.includes('\0')
        ? textBytes(raw, false)
        : undefined;
    if (typeof raw !== 'string' || targetBytes === undefined) {
      problems.add('target-invalid', index);
      // Invalid text still counts at least its code units.
      text.remaining -= typeof raw === 'string' ? raw.length : 0;
    } else {
      if (targetBytes > text.remaining) {
        problems.add('text-too-large', index);
        return 'stop';
      }
      text.remaining -= targetBytes;
      const sizeMatches = size === targetBytes;
      const digestMatches = sha256 === createHash('sha256').update(raw, 'utf8').digest('hex');
      if (sizeValid && !sizeMatches) {
        problems.add('symlink-size-mismatch', index);
      }
      if (digestValid && !digestMatches) {
        problems.add('symlink-digest-mismatch', index);
      }
      target = sizeMatches && digestMatches ? raw : undefined;
    }
  }

  if (
    pathBytes === undefined ||
    !isOneOf(CLASSIFICATIONS, classification) ||
    !isIntegerIn(mode, MAX_MODE) ||
    !sizeValid ||
    !digestValid ||
    fields.size !== keys.length ||
    (kind === 'symlink' && target === undefined)
  ) {
    return undefined;
  }
  // `pathBytes` defined means `path` is a string.
  const base = { path: path as string, classification, mode, size, sha256 };
  return target === undefined
    ? Object.freeze({ ...base, kind: 'file' })
    : Object.freeze({ ...base, kind: 'symlink', target });
}

/** Path byte count, or `undefined` after reporting the first rule it breaks. */
function readPath(
  path: unknown,
  index: number,
  bounds: InventoryLimits,
  problems: Problems,
): number | undefined {
  if (typeof path !== 'string') {
    return path === undefined ? undefined : problems.add('path-not-string', index);
  }
  if (path === '') {
    return problems.add('path-empty', index);
  }
  // UTF-8 bytes >= UTF-16 code units: refuse before scanning.
  if (path.length > bounds.maxPathBytes) {
    return problems.add('path-too-long', index);
  }
  const bytes = textBytes(path, true);
  if (bytes === undefined) {
    return problems.add('path-not-well-formed', index);
  }
  if (bytes < 0) {
    return problems.add('path-control-character', index);
  }
  if (bytes > bounds.maxPathBytes) {
    return problems.add('path-too-long', index);
  }
  let segments = 1;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 0x2f) {
      segments++;
    }
  }
  if (segments > bounds.maxPathSegments) {
    return problems.add('path-too-deep', index);
  }
  if (path.normalize('NFC') !== path) {
    return problems.add('path-not-nfc', index);
  }
  if (path.startsWith('/')) {
    return problems.add('path-absolute', index);
  }
  if (path.includes('\\')) {
    return problems.add('path-backslash', index);
  }
  for (const segment of path.split('/')) {
    if (segment === '') {
      return problems.add('path-empty-segment', index);
    }
    if (segment === '.' || segment === '..') {
      return problems.add('path-dot-segment', index);
    }
  }
  return bytes;
}

/**
 * UTF-8 byte count of `text`, without encoding it. `undefined` when it has a
 * lone surrogate. With `rejectControls`, -1 when it has a C0 control, DEL or
 * a C1 control.
 */
function textBytes(text: string, rejectControls: boolean): number | undefined {
  let bytes = 0;
  let control = false;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return undefined;
      }
      bytes += 4;
      i++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return undefined;
    } else {
      control ||= unit <= 0x1f || (unit >= 0x7f && unit <= 0x9f);
      bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3;
    }
  }
  return rejectControls && control ? -1 : bytes;
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function isIntegerIn(value: unknown, max: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    !Object.is(value, -0) &&
    value >= 0 &&
    value <= max
  );
}

// ---------------------------------------------------------------------------
// Set rules
// ---------------------------------------------------------------------------

/**
 * Duplicates and case-equivalent paths (at the later index), then
 * leaf/descendant conflicts under `caseKey` (at the ancestor's index). The
 * case key of a path equals the case keys of its segments joined by `/`:
 * case mapping never produces or removes `/`, and `/` ends the context of
 * the one context-sensitive mapping (final sigma).
 */
function checkSet(entries: readonly InventoryEntry[], problems: Problems): void {
  const found: InventoryProblem[] = [];
  const seen = new Map<string, InventoryEntry>();
  const keyed: { key: string; index: number }[] = [];
  for (const [index, entry] of entries.entries()) {
    const key = caseKey(entry.path);
    const first = seen.get(key);
    if (first === undefined) {
      seen.set(key, entry);
      keyed.push({ key, index });
    } else {
      const code = first.path === entry.path ? 'duplicate-path' : 'case-equivalent-path';
      found.push({ code, index });
    }
  }
  // Every key that starts with `k/` sits in one run right after the
  // position where `k/` would be inserted.
  const keys = keyed.map((item) => item.key).sort(compareUtf8);
  for (const { key, index } of keyed) {
    const prefix = `${key}/`;
    const next = keys[lowerBound(keys, prefix)];
    if (next?.startsWith(prefix) === true) {
      found.push({ code: 'leaf-has-descendant', index });
    }
  }
  // An index carries at most one set problem, so index order is total.
  found.sort((a, b) => (a.index ?? -1) - (b.index ?? -1));
  for (const problem of found) {
    problems.add(problem.code, problem.index);
  }
}

function lowerBound(sorted: readonly string[], value: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareUtf8(sorted[mid] ?? '', value) < 0) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}
