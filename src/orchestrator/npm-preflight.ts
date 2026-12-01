/**
 * npm preflight checks before every npm child (ADR-0014 section 6, Phase 1).
 * Offline and pure: the only filesystem access is the injected `lstat`
 * probe, which reports whether something exists at a path without following
 * a final symlink. No file is ever opened, read, parsed, hashed, copied or
 * printed, so a credential in any of these files is never handled. This
 * module imports nothing, never reads the process environment and never
 * starts a process.
 *
 * Checks, in order, stopping at the first failure:
 * 1. npm's built-in `npmrc` at the root of the approved npm package. The
 *    approved npm path must be `<root>/bin/npm-cli.js` (the file npm's
 *    `bin` entry names); the root is derived from it, never looked up.
 *    Anything at `<root>/npmrc` (a file, a symlink, a directory, anything)
 *    gives `npm_builtin_config_present`.
 * 2. `.npmrc` at the worktree root: anything there, a dangling symlink
 *    included, gives `project_npmrc_present`.
 * 3. `node_modules` in every strict ancestor of the worktree, from its
 *    parent up to `/` (`/node_modules` included), the directories whose
 *    `node_modules/.bin` npm puts on a script's `PATH`: anything there
 *    gives `npm_ancestor_bin_present`. The worktree's own `node_modules` is
 *    not checked here.
 *
 * Fail closed. A probe that throws, or returns anything other than
 * `undefined` (absent) or an object (present), means absence could not be
 * shown, so the check fails with its own code and `cause: 'unverifiable'`.
 * An approved npm path not of the form `<root>/bin/npm-cli.js` means the
 * built-in file cannot be located: `npm_builtin_config_present`, cause
 * `unverifiable`, before any probe call. A refusal carries only the fixed
 * code and cause, never a path.
 *
 * Input. A plain object with exactly `npmPath`, `worktree` and `probes`;
 * `probes` holds exactly an `lstat` function; `worktree` is a canonical
 * absolute path (no symlink resolution happens here: the caller passes the
 * real path) other than `/`. Anything else is a programming error and
 * throws a `TypeError` with a fixed message.
 *
 * Non-claim. These are point-in-time existence checks by path; a file
 * created after the check and before npm reads it is not seen. The
 * orchestrator runs them immediately before each npm child.
 */

/** Refusal codes (section 6). Frozen. */
export const NPM_PREFLIGHT_CODES = Object.freeze([
  'npm_builtin_config_present',
  'project_npmrc_present',
  'npm_ancestor_bin_present',
] as const);

export type NpmPreflightCode = (typeof NPM_PREFLIGHT_CODES)[number];

/** `present`: something exists there; `unverifiable`: absence could not be shown. Frozen. */
export const NPM_PREFLIGHT_CAUSES = Object.freeze(['present', 'unverifiable'] as const);

export type NpmPreflightCause = (typeof NPM_PREFLIGHT_CAUSES)[number];

/** Reports whether anything exists at `path`, never following a final symlink. */
export type PreflightLstat = (path: string) => object | undefined;

export interface NpmPreflightInput {
  /** The approved, validated npm path: `<root>/bin/npm-cli.js`. */
  readonly npmPath: string;
  /** The worktree root, canonical and absolute. */
  readonly worktree: string;
  readonly probes: { readonly lstat: PreflightLstat };
}

export type NpmPreflightRefusal = Readonly<{
  ok: false;
  code: NpmPreflightCode;
  cause: NpmPreflightCause;
}>;

export type NpmPreflightResult = Readonly<{ ok: true }> | NpmPreflightRefusal;

/** The npm entry file the approved path must name, relative to the package root. */
export const NPM_ENTRY_SUFFIX = '/bin/npm-cli.js';

const NUL = '\u0000';
const INPUT_KEYS = Object.freeze(['npmPath', 'worktree', 'probes']);
const PROBE_KEYS = Object.freeze(['lstat']);

function isCleanAbsolute(path: string): boolean {
  if (!path.startsWith('/') || path === '/' || path.endsWith('/') || path.includes(NUL)) {
    return false;
  }
  return path
    .slice(1)
    .split('/')
    .every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * `<root>/npmrc` for an approved npm path `<root>/bin/npm-cli.js`, or
 * `undefined` when the path does not have that form.
 */
export function npmBuiltinConfigPath(npmPath: unknown): string | undefined {
  if (typeof npmPath !== 'string' || !isCleanAbsolute(npmPath)) return undefined;
  if (!npmPath.endsWith(NPM_ENTRY_SUFFIX)) return undefined;
  const root = npmPath.slice(0, -NPM_ENTRY_SUFFIX.length);
  if (root === '') return undefined;
  return `${root}/npmrc`;
}

/** `<a>/node_modules` for every strict ancestor `<a>` of `worktree`, parent first, `/` last. */
export function ancestorNodeModulesPaths(worktree: string): string[] {
  const segments = worktree.slice(1).split('/');
  const paths: string[] = [];
  for (let keep = segments.length - 1; keep >= 1; keep -= 1) {
    paths.push(`/${segments.slice(0, keep).join('/')}/node_modules`);
  }
  paths.push('/node_modules');
  return paths;
}

/** Reads a plain object with exactly `keys` as own enumerable data properties, each once. */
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

function refuse(code: NpmPreflightCode, cause: NpmPreflightCause): NpmPreflightRefusal {
  const refusal: NpmPreflightRefusal = { ok: false, code, cause };
  return Object.freeze(refusal);
}

/** `absent`, `present` or `unverifiable` for one probe call. */
function existence(lstat: PreflightLstat, path: string): 'absent' | NpmPreflightCause {
  let result: unknown;
  try {
    result = lstat(path);
  } catch {
    return 'unverifiable';
  }
  if (result === undefined) return 'absent';
  if (typeof result === 'object' && result !== null && !(result instanceof Promise)) {
    return 'present';
  }
  return 'unverifiable';
}

/** Runs the three checks; see the module comment. */
export function checkNpmPreflight(input: NpmPreflightInput): NpmPreflightResult {
  const fields = readExact(input, INPUT_KEYS);
  if (fields === undefined) throw new TypeError('npm-preflight: invalid input');
  const probes = readExact(fields.get('probes'), PROBE_KEYS);
  const lstat = probes?.get('lstat');
  if (typeof lstat !== 'function') throw new TypeError('npm-preflight: invalid probes');
  const worktree = fields.get('worktree');
  if (typeof worktree !== 'string' || !isCleanAbsolute(worktree)) {
    throw new TypeError('npm-preflight: worktree must be a canonical absolute path');
  }
  const probe = lstat as PreflightLstat;

  const builtin = npmBuiltinConfigPath(fields.get('npmPath'));
  if (builtin === undefined) return refuse('npm_builtin_config_present', 'unverifiable');
  const builtinState = existence(probe, builtin);
  if (builtinState !== 'absent') return refuse('npm_builtin_config_present', builtinState);

  const project = existence(probe, `${worktree}/.npmrc`);
  if (project !== 'absent') return refuse('project_npmrc_present', project);

  for (const path of ancestorNodeModulesPaths(worktree)) {
    const state = existence(probe, path);
    if (state !== 'absent') return refuse('npm_ancestor_bin_present', state);
  }
  const result: NpmPreflightResult = { ok: true };
  return Object.freeze(result);
}
