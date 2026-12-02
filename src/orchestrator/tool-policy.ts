/**
 * Tool validation and the per-run tool directory (ADR-0014 section 6,
 * Phase 1). Offline and pure: every observation comes from an injected
 * probe. This module never reads the process environment or the caller's
 * `PATH`, never touches the filesystem itself, never hashes a file itself,
 * never uses the network and never starts a process.
 *
 * Approved tools. The operator records one entry per tool
 * (`{ tool, path, sha256 }`) with `tool` one of `git`, `node`, `npm`,
 * `claude`, `path` already resolved (no symlink) and `sha256` the lowercase
 * hex digest at approval time.
 *
 * `validateToolsAtStartup` validates each requested tool, in `TOOL_NAMES`
 * order, with section 6 checks 1 to 6, stopping at the first failure:
 * 1. path form: absolute, not `/`, no trailing `/`, no empty, `.` or `..`
 *    segment, no NUL, at most `MAX_TOOL_PATH_LENGTH` characters;
 * 2. directory chain: every directory from `/` down to the tool's parent,
 *    in that order, observed with the `lstat` probe (never followed): a
 *    real directory, owned by `root` (uid 0) or the operator, without
 *    group or other write bits, and the ACL probe reporting `none`;
 * 3. the file: a regular file (not a symlink), executable by the operator
 *    (the owner bit when the operator owns it, the other bit when `root`
 *    does), owned by `root` or the operator, without group or other write
 *    bits, ACL `none`;
 * 4. location: not equal to or below any forbidden root (repository,
 *    worktrees, run directory, vault), compared segment by segment after
 *    Unicode NFC normalisation and case folding, so a case or normalisation
 *    variant counts as inside (APFS is case- and normalisation-insensitive
 *    by default);
 * 5. identity: at start-up the SHA-256 probe must return the approved
 *    digest, and a second `lstat` must show the same device, inode, size,
 *    modification and change time as the first; the record keeps these;
 * 6. lookup: at start-up only, the lookup probe receives the caller's
 *    `PATH` value (an injected string, never read here) and the tool name,
 *    and must return exactly the approved path.
 *
 * `validateToolsBeforeChild` repeats checks 1 to 4 for the tools of one
 * child kind and requires the identity to equal the start-up record. It
 * takes no lookup probe and no caller `PATH`: after start-up the caller's
 * `PATH` is not used again.
 *
 * Refusals. Every failure, including a probe that throws or returns a value
 * of the wrong shape, is `{ ok: false, code: 'tool_path_not_approved',
 * tool, check }` with a fixed check code (`TOOL_CHECKS`). The `_incomplete`
 * codes mark a check that could not be completed. A refusal never carries a
 * path, a digest or probe output. Malformed input (not a plain object with
 * exactly the documented keys, an accessor property, a probe that is not a
 * function) is the check `input_invalid` with `tool: null`.
 *
 * There is no warning mode, option or override. Every input takes exactly
 * its documented keys, any other key is refused, and no key skips or
 * weakens a check. A start-up record is accepted later only if this module
 * issued it.
 *
 * Per-run tool directory. `planToolDirectories` turns an issued record into
 * a plan of `<run>/bin/<kind>/<tool>` symlinks (`TOOL_DIR_LINKS`), and
 * `createToolDirectories` creates exactly that plan through an injected
 * filesystem: `<run>/bin` and each kind directory with an exclusive
 * `mkdir`, then `chmod` to exactly `0700` whatever the umask, then one
 * symlink per tool, then a read-back of every directory and link. Nothing
 * is removed or repaired after a failure.
 *
 * Non-claims (section 6). Ownership by `root` or the operator does not
 * protect a tool from the operator's own processes (open question 15); the
 * checks are a fail-closed guard against misconfiguration, shadowing and
 * other users. Node has no ACL API: the ACL probe is injected, and how the
 * entry point obtains it is a maintainer decision. Path-based checks
 * cannot see a replacement made and undone between two observations.
 */
import { isValidRunDir } from './child-env.ts';
import { caseKey } from './path-policy.ts';

/** Approved tool names (section 6). Frozen. */
export const TOOL_NAMES = Object.freeze(['git', 'node', 'npm', 'claude'] as const);

export type ToolName = (typeof TOOL_NAMES)[number];

/** The single refusal code for every tool validation failure (section 6). */
export const TOOL_REFUSAL_CODE = 'tool_path_not_approved';

/** Fixed check codes naming which check failed. Frozen. */
export const TOOL_CHECKS = Object.freeze([
  'input_invalid',
  'not_approved',
  'not_validated',
  'path_form',
  'chain_missing',
  'chain_not_directory',
  'chain_symlink',
  'chain_owner',
  'chain_writable',
  'chain_acl',
  'chain_incomplete',
  'file_missing',
  'file_symlink',
  'file_not_regular',
  'file_not_executable',
  'file_owner',
  'file_writable',
  'file_acl',
  'file_incomplete',
  'location',
  'hash_mismatch',
  'hash_incomplete',
  'identity_changed',
  'identity_incomplete',
  'lookup_mismatch',
  'lookup_incomplete',
] as const);

export type ToolCheck = (typeof TOOL_CHECKS)[number];

/** Node kinds an `lstat` probe may report. Frozen. */
export const STAT_KINDS = Object.freeze(['file', 'directory', 'symlink', 'other'] as const);

export type StatKind = (typeof STAT_KINDS)[number];

/** One `lstat` observation. `mode` holds the permission bits only (`0` to `0o7777`). */
export interface StatObservation {
  readonly kind: StatKind;
  readonly uid: number;
  readonly mode: number;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

/** What the injected ACL probe may answer. Anything else, or a throw, fails closed. */
export type AclResult = 'none' | 'grants_write';

/** `undefined` when nothing exists at the path. Must never follow a symlink. */
export type LstatProbe = (path: string) => StatObservation | undefined;

/** Whether any access-control entry lets another user or group write, append, add or delete. */
export type AclProbe = (path: string) => AclResult;

/** Lowercase hex SHA-256 of the file's bytes. */
export type HashProbe = (path: string) => string;

/**
 * Looks `tool` up in the given caller `PATH` value, resolves every symlink
 * and returns the real path of the first match, or `undefined` for none.
 */
export type LookupProbe = (callerPath: string, tool: ToolName) => string | undefined;

export interface StartupProbes {
  readonly lstat: LstatProbe;
  readonly acl: AclProbe;
  readonly sha256: HashProbe;
  readonly lookup: LookupProbe;
}

export interface ChildProbes {
  readonly lstat: LstatProbe;
  readonly acl: AclProbe;
}

export interface ApprovedTool {
  readonly tool: ToolName;
  readonly path: string;
  readonly sha256: string;
}

export interface StartupInput {
  /** The tools this run needs: non-empty, no duplicates. Validated in `TOOL_NAMES` order. */
  readonly tools: readonly ToolName[];
  /** The operator's approvals. Every entry must be well formed. */
  readonly approvals: readonly ApprovedTool[];
  readonly operatorUid: number;
  /** Canonical absolute roots the tools must lie outside. Non-empty. */
  readonly forbiddenRoots: readonly string[];
  /** The caller's `PATH` value, passed only to the lookup probe. */
  readonly callerPath: string;
  readonly probes: StartupProbes;
}

/** Child kinds with a per-run tool directory. Frozen. */
export const TOOL_DIR_KINDS = Object.freeze(['npm', 'git', 'claude'] as const);

export type ToolDirKind = (typeof TOOL_DIR_KINDS)[number];

/** The symlinks in `<run>/bin/<kind>/`, in order (section 6). Frozen. */
export const TOOL_DIR_LINKS = Object.freeze({
  npm: Object.freeze(['node', 'npm'] as const),
  git: Object.freeze(['git'] as const),
  claude: Object.freeze(['claude', 'git'] as const),
} as const satisfies Readonly<Record<ToolDirKind, readonly ToolName[]>>);

export interface ChildCheckInput {
  readonly kind: ToolDirKind;
  readonly record: ToolRecord;
  /** Roots at the time of the child, the current worktree included. Non-empty. */
  readonly forbiddenRoots: readonly string[];
  readonly probes: ChildProbes;
}

/** Identity values as decimal strings. */
export interface ToolIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

export interface ValidatedTool {
  readonly tool: ToolName;
  readonly path: string;
  readonly identity: ToolIdentity;
}

/** A start-up record. Deeply frozen; only records issued by this module are accepted. */
export interface ToolRecord {
  readonly operatorUid: number;
  readonly tools: readonly ValidatedTool[];
}

export type ToolRefusal = Readonly<{
  ok: false;
  code: typeof TOOL_REFUSAL_CODE;
  /** The tool that failed; `null` for `input_invalid`, an unusable approvals list or a foreign record. */
  tool: ToolName | null;
  check: ToolCheck;
}>;

export type StartupResult = Readonly<{ ok: true; record: ToolRecord }> | ToolRefusal;

export type ChildCheckResult = Readonly<{ ok: true; kind: ToolDirKind }> | ToolRefusal;

/** Longest accepted tool path or root, in UTF-16 code units. */
export const MAX_TOOL_PATH_LENGTH = 4096;

/** Most approval entries read. */
export const MAX_APPROVALS = 16;

/** Most forbidden roots read. */
export const MAX_FORBIDDEN_ROOTS = 64;

/** Mode of `<run>/bin` and each `<run>/bin/<kind>`. */
export const TOOL_DIR_MODE = 0o700;

const NUL = '\u0000';
const SHA256_HEX = /^[0-9a-f]{64}$/;
const GROUP_OR_OTHER_WRITE = 0o022;
const MAX_MODE = 0o7777;

const STARTUP_KEYS = Object.freeze([
  'tools',
  'approvals',
  'operatorUid',
  'forbiddenRoots',
  'callerPath',
  'probes',
]);
const STARTUP_PROBE_KEYS = Object.freeze(['lstat', 'acl', 'sha256', 'lookup']);
const CHILD_KEYS = Object.freeze(['kind', 'record', 'forbiddenRoots', 'probes']);
const CHILD_PROBE_KEYS = Object.freeze(['lstat', 'acl']);
const APPROVAL_KEYS = Object.freeze(['tool', 'path', 'sha256']);
const STAT_KEYS = Object.freeze([
  'kind',
  'uid',
  'mode',
  'dev',
  'ino',
  'size',
  'mtimeNs',
  'ctimeNs',
]);

const ISSUED_RECORDS = new WeakSet<object>();

// ---------------------------------------------------------------------------
// Reading untrusted input
// ---------------------------------------------------------------------------

/**
 * Reads a plain object that has exactly `keys` as own enumerable data
 * properties, each once. Accessors, symbols, other keys, a prototype other
 * than `Object.prototype` or `null`, or a throwing proxy give `undefined`.
 */
function readExact(value: unknown, keys: readonly string[]): Map<string, unknown> | undefined {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length) return undefined;
    const fields = new Map<string, unknown>();
    for (const key of own) {
      if (typeof key !== 'string' || !keys.includes(key) || fields.has(key)) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
        return undefined;
      }
      fields.set(key, descriptor.value as unknown);
    }
    return fields;
  } catch {
    return undefined;
  }
}

/** Reads a plain dense array of at most `max` data elements, each once. */
function readArray(value: unknown, max: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) {
      return undefined;
    }
    const lengthField = Object.getOwnPropertyDescriptor(value, 'length');
    if (lengthField === undefined || !('value' in lengthField)) return undefined;
    const length: unknown = lengthField.value;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length > max) {
      return undefined;
    }
    // Indices plus `length`, nothing else: no holes, extra keys or symbols.
    if (Reflect.ownKeys(value).length !== length + 1) return undefined;
    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
        return undefined;
      }
      items.push(descriptor.value as unknown);
    }
    return items;
  } catch {
    return undefined;
  }
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

function isUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Reads a function-valued probe set with exactly `keys`. */
function readProbes(value: unknown, keys: readonly string[]): Map<string, unknown> | undefined {
  const fields = readExact(value, keys);
  if (fields === undefined) return undefined;
  for (const probe of fields.values()) {
    if (typeof probe !== 'function') return undefined;
  }
  return fields;
}

/** Non-empty, duplicate-free subset of `list`, returned in `list` order. */
function readSubset<T extends string>(value: unknown, list: readonly T[]): T[] | undefined {
  const items = readArray(value, list.length);
  if (items === undefined || items.length === 0) return undefined;
  if (!items.every((item) => isOneOf(list, item))) return undefined;
  if (new Set(items).size !== items.length) return undefined;
  return list.filter((name) => items.includes(name));
}

/** Absolute path with no empty, `.` or `..` segment, no trailing `/` and no NUL. */
function isCleanAbsolute(path: unknown, allowRoot: boolean): path is string {
  if (typeof path !== 'string' || path.length > MAX_TOOL_PATH_LENGTH) return false;
  if (!path.startsWith('/') || path.includes(NUL)) return false;
  if (path === '/') return allowRoot;
  if (path.endsWith('/')) return false;
  return path
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function readRoots(value: unknown): string[] | undefined {
  const items = readArray(value, MAX_FORBIDDEN_ROOTS);
  if (items === undefined || items.length === 0) return undefined;
  if (!items.every((item) => isCleanAbsolute(item, true))) return undefined;
  return items;
}

/** Approvals keyed by tool, or `undefined` when the list is unusable. */
function readApprovals(value: unknown): Map<ToolName, ApprovedTool> | undefined {
  const items = readArray(value, MAX_APPROVALS);
  if (items === undefined) return undefined;
  const approvals = new Map<ToolName, ApprovedTool>();
  for (const item of items) {
    const fields = readExact(item, APPROVAL_KEYS);
    if (fields === undefined) return undefined;
    const tool = fields.get('tool');
    const path = fields.get('path');
    const sha256 = fields.get('sha256');
    if (!isOneOf(TOOL_NAMES, tool) || approvals.has(tool)) return undefined;
    if (typeof path !== 'string') return undefined;
    if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return undefined;
    approvals.set(tool, { tool, path, sha256 });
  }
  return approvals;
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

interface Observed {
  readonly kind: StatKind;
  readonly uid: number;
  readonly mode: number;
  readonly identity: ToolIdentity;
}

function isBigIntAtLeastZero(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n;
}

/** One `lstat` probe call: an observation, `undefined` for absent, `failed` otherwise. */
function observe(lstat: LstatProbe, path: string): Observed | undefined | 'failed' {
  let raw: unknown;
  try {
    raw = lstat(path);
  } catch {
    return 'failed';
  }
  if (raw === undefined) return undefined;
  const fields = readExact(raw, STAT_KEYS);
  if (fields === undefined) return 'failed';
  const kind = fields.get('kind');
  const uid = fields.get('uid');
  const mode = fields.get('mode');
  const dev = fields.get('dev');
  const ino = fields.get('ino');
  const size = fields.get('size');
  const mtimeNs = fields.get('mtimeNs');
  const ctimeNs = fields.get('ctimeNs');
  if (
    !isOneOf(STAT_KINDS, kind) ||
    !isUid(uid) ||
    typeof mode !== 'number' ||
    !Number.isSafeInteger(mode) ||
    mode < 0 ||
    mode > MAX_MODE ||
    !isBigIntAtLeastZero(dev) ||
    !isBigIntAtLeastZero(ino) ||
    !isBigIntAtLeastZero(size) ||
    typeof mtimeNs !== 'bigint' ||
    typeof ctimeNs !== 'bigint'
  ) {
    return 'failed';
  }
  return {
    kind,
    uid,
    mode,
    identity: {
      dev: dev.toString(),
      ino: ino.toString(),
      size: size.toString(),
      mtimeNs: mtimeNs.toString(),
      ctimeNs: ctimeNs.toString(),
    },
  };
}

function aclOf(acl: AclProbe, path: string): AclResult | 'failed' {
  try {
    const result: unknown = acl(path);
    return result === 'none' || result === 'grants_write' ? result : 'failed';
  } catch {
    return 'failed';
  }
}

function sameIdentity(a: ToolIdentity, b: ToolIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function isTrustedOwner(uid: number, operatorUid: number): boolean {
  return uid === 0 || uid === operatorUid;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** `/`, then every directory down to the parent of `path`. */
function chainOf(path: string): string[] {
  const segments = path.slice(1).split('/');
  const chain = ['/'];
  for (let i = 1; i < segments.length; i += 1) {
    chain.push(`/${segments.slice(0, i).join('/')}`);
  }
  return chain;
}

/** Check 2. */
function checkChain(path: string, operatorUid: number, probes: ChildProbes): ToolCheck | undefined {
  for (const dir of chainOf(path)) {
    const info = observe(probes.lstat, dir);
    if (info === 'failed') return 'chain_incomplete';
    if (info === undefined) return 'chain_missing';
    if (info.kind === 'symlink') return 'chain_symlink';
    if (info.kind !== 'directory') return 'chain_not_directory';
    if (!isTrustedOwner(info.uid, operatorUid)) return 'chain_owner';
    if ((info.mode & GROUP_OR_OTHER_WRITE) !== 0) return 'chain_writable';
    const acl = aclOf(probes.acl, dir);
    if (acl === 'failed') return 'chain_incomplete';
    if (acl === 'grants_write') return 'chain_acl';
  }
  return undefined;
}

/** Check 3; the observation on success. */
function checkFile(path: string, operatorUid: number, probes: ChildProbes): Observed | ToolCheck {
  const info = observe(probes.lstat, path);
  if (info === 'failed') return 'file_incomplete';
  if (info === undefined) return 'file_missing';
  if (info.kind === 'symlink') return 'file_symlink';
  if (info.kind !== 'file') return 'file_not_regular';
  const executeBit = info.uid === operatorUid ? 0o100 : 0o001;
  if ((info.mode & executeBit) === 0) return 'file_not_executable';
  if (!isTrustedOwner(info.uid, operatorUid)) return 'file_owner';
  if ((info.mode & GROUP_OR_OTHER_WRITE) !== 0) return 'file_writable';
  const acl = aclOf(probes.acl, path);
  if (acl === 'failed') return 'file_incomplete';
  if (acl === 'grants_write') return 'file_acl';
  return info;
}

function segmentKeys(path: string): string[] {
  if (path === '/') return [];
  return path
    .slice(1)
    .split('/')
    .map((segment) => caseKey(segment.normalize('NFC')).normalize('NFC'));
}

/** `path` equals `root` or lies below it, segment by segment, case- and NFC-insensitively. */
export function isWithinRoot(path: string, root: string): boolean {
  const p = segmentKeys(path);
  const r = segmentKeys(root);
  return r.length <= p.length && r.every((segment, i) => p[i] === segment);
}

/** Check 4. */
function checkLocation(path: string, roots: readonly string[]): ToolCheck | undefined {
  return roots.some((root) => isWithinRoot(path, root)) ? 'location' : undefined;
}

/** Checks 1 to 4, shared by start-up and before-child validation. */
function checkPlacement(
  path: string,
  operatorUid: number,
  roots: readonly string[],
  probes: ChildProbes,
): Observed | ToolCheck {
  if (!isCleanAbsolute(path, false)) return 'path_form';
  const chain = checkChain(path, operatorUid, probes);
  if (chain !== undefined) return chain;
  const file = checkFile(path, operatorUid, probes);
  if (typeof file === 'string') return file;
  const location = checkLocation(path, roots);
  if (location !== undefined) return location;
  return file;
}

/** Check 5 at start-up: digest, then the identity must not move while it was hashed. */
function checkHash(
  entry: ApprovedTool,
  first: Observed,
  probes: StartupProbes,
): ToolCheck | undefined {
  let digest: unknown;
  try {
    digest = probes.sha256(entry.path);
  } catch {
    return 'hash_incomplete';
  }
  if (typeof digest !== 'string' || !SHA256_HEX.test(digest)) return 'hash_incomplete';
  if (digest !== entry.sha256) return 'hash_mismatch';
  const again = observe(probes.lstat, entry.path);
  if (again === 'failed' || again === undefined) return 'identity_incomplete';
  if (again.kind !== 'file' || !sameIdentity(again.identity, first.identity)) {
    return 'identity_changed';
  }
  return undefined;
}

/** Check 6, start-up only. */
function checkLookup(
  entry: ApprovedTool,
  callerPath: string,
  probes: StartupProbes,
): ToolCheck | undefined {
  let found: unknown;
  try {
    found = probes.lookup(callerPath, entry.tool);
  } catch {
    return 'lookup_incomplete';
  }
  if (found !== undefined && typeof found !== 'string') return 'lookup_incomplete';
  return found === entry.path ? undefined : 'lookup_mismatch';
}

function refuse(tool: ToolName | null, check: ToolCheck): ToolRefusal {
  const refusal: ToolRefusal = { ok: false, code: TOOL_REFUSAL_CODE, tool, check };
  return Object.freeze(refusal);
}

// ---------------------------------------------------------------------------
// Public validation
// ---------------------------------------------------------------------------

/**
 * Start-up validation (checks 1 to 6) of every requested tool. Returns an
 * issued, deeply frozen record, or the first refusal.
 */
export function validateToolsAtStartup(input: StartupInput): StartupResult {
  const fields = readExact(input, STARTUP_KEYS);
  if (fields === undefined) return refuse(null, 'input_invalid');
  const tools = readSubset(fields.get('tools'), TOOL_NAMES);
  const operatorUid = fields.get('operatorUid');
  const roots = readRoots(fields.get('forbiddenRoots'));
  const callerPath = fields.get('callerPath');
  const probeFields = readProbes(fields.get('probes'), STARTUP_PROBE_KEYS);
  if (
    tools === undefined ||
    !isUid(operatorUid) ||
    roots === undefined ||
    typeof callerPath !== 'string' ||
    probeFields === undefined
  ) {
    return refuse(null, 'input_invalid');
  }
  const probes: StartupProbes = {
    lstat: probeFields.get('lstat') as LstatProbe,
    acl: probeFields.get('acl') as AclProbe,
    sha256: probeFields.get('sha256') as HashProbe,
    lookup: probeFields.get('lookup') as LookupProbe,
  };
  const approvals = readApprovals(fields.get('approvals'));
  if (approvals === undefined) return refuse(null, 'not_approved');

  const validated: ValidatedTool[] = [];
  for (const tool of tools) {
    const entry = approvals.get(tool);
    if (entry === undefined) return refuse(tool, 'not_approved');
    const placed = checkPlacement(entry.path, operatorUid, roots, probes);
    if (typeof placed === 'string') return refuse(tool, placed);
    const hash = checkHash(entry, placed, probes);
    if (hash !== undefined) return refuse(tool, hash);
    const lookup = checkLookup(entry, callerPath, probes);
    if (lookup !== undefined) return refuse(tool, lookup);
    validated.push(
      Object.freeze({ tool, path: entry.path, identity: Object.freeze({ ...placed.identity }) }),
    );
  }
  const record: ToolRecord = Object.freeze({
    operatorUid,
    tools: Object.freeze(validated),
  });
  ISSUED_RECORDS.add(record);
  const result: StartupResult = { ok: true, record };
  return Object.freeze(result);
}

function isIssued(record: unknown): record is ToolRecord {
  return typeof record === 'object' && record !== null && ISSUED_RECORDS.has(record);
}

function recordedTool(record: ToolRecord, tool: ToolName): ValidatedTool | undefined {
  return record.tools.find((entry) => entry.tool === tool);
}

/**
 * Validation immediately before a child of `kind` starts: checks 1 to 4 for
 * each of its tools, and the identity must equal the start-up record.
 */
export function validateToolsBeforeChild(input: ChildCheckInput): ChildCheckResult {
  const fields = readExact(input, CHILD_KEYS);
  if (fields === undefined) return refuse(null, 'input_invalid');
  const kind = fields.get('kind');
  const record = fields.get('record');
  const roots = readRoots(fields.get('forbiddenRoots'));
  const probeFields = readProbes(fields.get('probes'), CHILD_PROBE_KEYS);
  if (!isOneOf(TOOL_DIR_KINDS, kind) || roots === undefined || probeFields === undefined) {
    return refuse(null, 'input_invalid');
  }
  if (!isIssued(record)) return refuse(null, 'not_validated');
  const probes: ChildProbes = {
    lstat: probeFields.get('lstat') as LstatProbe,
    acl: probeFields.get('acl') as AclProbe,
  };
  for (const tool of TOOL_DIR_LINKS[kind]) {
    const entry = recordedTool(record, tool);
    if (entry === undefined) return refuse(tool, 'not_validated');
    const placed = checkPlacement(entry.path, record.operatorUid, roots, probes);
    if (typeof placed === 'string') return refuse(tool, placed);
    if (!sameIdentity(placed.identity, entry.identity)) return refuse(tool, 'identity_changed');
  }
  const result: ChildCheckResult = { ok: true, kind };
  return Object.freeze(result);
}

// ---------------------------------------------------------------------------
// Per-run tool directory
// ---------------------------------------------------------------------------

/** Tool directory refusal codes. Frozen. */
export const TOOL_DIR_CODES = Object.freeze([
  'tool_dir_input_invalid',
  'tool_dir_not_validated',
  'run_dir_invalid',
  'run_dir_unsafe',
  'tool_dir_exists',
  'tool_dir_io_error',
  'tool_dir_mismatch',
] as const);

export type ToolDirCode = (typeof TOOL_DIR_CODES)[number];

export type ToolDirRefusal = Readonly<{ ok: false; code: ToolDirCode }>;

export interface ToolLink {
  readonly name: ToolName;
  /** `<run>/bin/<kind>/<name>`. */
  readonly path: string;
  /** The validated approved path. */
  readonly target: string;
}

export interface ToolDirectory {
  readonly kind: ToolDirKind;
  /** `<run>/bin/<kind>`. */
  readonly path: string;
  readonly links: readonly ToolLink[];
}

/** A deeply frozen plan; only plans issued by `planToolDirectories` are created. */
export interface ToolDirPlan {
  readonly runDir: string;
  readonly binDir: string;
  readonly operatorUid: number;
  readonly directories: readonly ToolDirectory[];
}

export interface ToolDirPlanInput {
  readonly record: ToolRecord;
  readonly runDir: string;
  /** Non-empty, no duplicates; planned in `TOOL_DIR_KINDS` order. */
  readonly kinds: readonly ToolDirKind[];
}

export type ToolDirPlanResult = Readonly<{ ok: true; plan: ToolDirPlan }> | ToolDirRefusal;

export type ToolDirCreateResult = Readonly<{ ok: true }> | ToolDirRefusal;

/** The filesystem operations `createToolDirectories` performs. Every method may throw. */
export interface ToolDirFs {
  /** Never follows a final symlink; `undefined` when nothing is there. */
  readonly lstat: LstatProbe;
  /** Creates one directory, never recursively; `exists` when anything is there. */
  readonly mkdir: (path: string, mode: number) => 'created' | 'exists';
  readonly chmod: (path: string, mode: number) => void;
  readonly symlink: (target: string, path: string) => void;
  readonly readlink: (path: string) => string;
  /** Names in a directory, in any order. */
  readonly readdir: (path: string) => readonly string[];
}

const PLAN_KEYS = Object.freeze(['record', 'runDir', 'kinds']);
const DIR_FS_KEYS = Object.freeze(['lstat', 'mkdir', 'chmod', 'symlink', 'readlink', 'readdir']);
const ISSUED_PLANS = new WeakSet<object>();

function dirRefusal(code: ToolDirCode): ToolDirRefusal {
  const refusal: ToolDirRefusal = { ok: false, code };
  return Object.freeze(refusal);
}

/**
 * Plans `<run>/bin/<kind>/` for each requested kind from an issued record.
 * Every tool a kind links must be in the record.
 */
export function planToolDirectories(input: ToolDirPlanInput): ToolDirPlanResult {
  const fields = readExact(input, PLAN_KEYS);
  if (fields === undefined) return dirRefusal('tool_dir_input_invalid');
  const record = fields.get('record');
  const runDir = fields.get('runDir');
  const kinds = readSubset(fields.get('kinds'), TOOL_DIR_KINDS);
  if (kinds === undefined) return dirRefusal('tool_dir_input_invalid');
  if (!isIssued(record)) return dirRefusal('tool_dir_not_validated');
  if (!isValidRunDir(runDir)) return dirRefusal('run_dir_invalid');

  const binDir = `${runDir}/bin`;
  const directories: ToolDirectory[] = [];
  for (const kind of kinds) {
    const path = `${binDir}/${kind}`;
    const links: ToolLink[] = [];
    for (const name of TOOL_DIR_LINKS[kind]) {
      const entry = recordedTool(record, name);
      if (entry === undefined) return dirRefusal('tool_dir_not_validated');
      links.push(Object.freeze({ name, path: `${path}/${name}`, target: entry.path }));
    }
    directories.push(Object.freeze({ kind, path, links: Object.freeze(links) }));
  }
  const plan: ToolDirPlan = Object.freeze({
    runDir,
    binDir,
    operatorUid: record.operatorUid,
    directories: Object.freeze(directories),
  });
  ISSUED_PLANS.add(plan);
  const result: ToolDirPlanResult = { ok: true, plan };
  return Object.freeze(result);
}

/** A directory created by this module: real, owned by the operator, exactly `0700`. */
function isToolDir(info: Observed | undefined | 'failed', uid: number): boolean {
  return (
    info !== undefined &&
    info !== 'failed' &&
    info.kind === 'directory' &&
    info.uid === uid &&
    info.mode === TOOL_DIR_MODE
  );
}

function sameNames(listed: unknown, expected: readonly string[]): boolean {
  const names = readArray(listed, expected.length);
  if (names === undefined || !names.every((name) => typeof name === 'string')) return false;
  return JSON.stringify([...names].sort()) === JSON.stringify([...expected].sort());
}

/**
 * Creates an issued plan. The run directory must already exist as a real
 * directory owned by the operator with no group or other bits. `<run>/bin`
 * must not exist yet.
 */
export function createToolDirectories(fs: ToolDirFs, plan: ToolDirPlan): ToolDirCreateResult {
  const ops = readProbes(fs, DIR_FS_KEYS);
  if (ops === undefined) return dirRefusal('tool_dir_input_invalid');
  if (typeof plan !== 'object' || plan === null || !ISSUED_PLANS.has(plan)) {
    return dirRefusal('tool_dir_not_validated');
  }
  const lstat = ops.get('lstat') as ToolDirFs['lstat'];
  const mkdir = ops.get('mkdir') as ToolDirFs['mkdir'];
  const chmod = ops.get('chmod') as ToolDirFs['chmod'];
  const symlink = ops.get('symlink') as ToolDirFs['symlink'];
  const readlink = ops.get('readlink') as ToolDirFs['readlink'];
  const readdir = ops.get('readdir') as ToolDirFs['readdir'];
  const uid = plan.operatorUid;

  const run = observe(lstat, plan.runDir);
  if (run === 'failed') return dirRefusal('tool_dir_io_error');
  if (run?.kind !== 'directory' || run.uid !== uid || (run.mode & 0o077) !== 0) {
    return dirRefusal('run_dir_unsafe');
  }

  try {
    const made = (path: string): 'created' | 'exists' | 'failed' => {
      const outcome: unknown = mkdir(path, TOOL_DIR_MODE);
      if (outcome === 'exists') return 'exists';
      if (outcome !== 'created') return 'failed';
      chmod(path, TOOL_DIR_MODE);
      return 'created';
    };
    const bin = made(plan.binDir);
    if (bin !== 'created')
      return dirRefusal(bin === 'exists' ? 'tool_dir_exists' : 'tool_dir_io_error');
    for (const directory of plan.directories) {
      const dir = made(directory.path);
      if (dir !== 'created') {
        return dirRefusal(dir === 'exists' ? 'tool_dir_exists' : 'tool_dir_io_error');
      }
      for (const link of directory.links) symlink(link.target, link.path);
    }

    // Read back everything that was created.
    if (!isToolDir(observe(lstat, plan.binDir), uid)) return dirRefusal('tool_dir_mismatch');
    const kinds = plan.directories.map((directory) => directory.kind);
    if (!sameNames(readdir(plan.binDir), kinds)) return dirRefusal('tool_dir_mismatch');
    for (const directory of plan.directories) {
      if (!isToolDir(observe(lstat, directory.path), uid)) return dirRefusal('tool_dir_mismatch');
      const names = directory.links.map((link) => link.name);
      if (!sameNames(readdir(directory.path), names)) return dirRefusal('tool_dir_mismatch');
      for (const link of directory.links) {
        const info = observe(lstat, link.path);
        if (info === undefined || info === 'failed' || info.kind !== 'symlink') {
          return dirRefusal('tool_dir_mismatch');
        }
        const target: unknown = readlink(link.path);
        if (target !== link.target) return dirRefusal('tool_dir_mismatch');
      }
    }
  } catch {
    return dirRefusal('tool_dir_io_error');
  }
  const result: ToolDirCreateResult = { ok: true };
  return Object.freeze(result);
}
