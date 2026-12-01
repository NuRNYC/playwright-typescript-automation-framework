/**
 * Offline child-environment builder (ADR-0014 section 6, Phase 1). Pure: it
 * builds the exact environment map for one child kind from an injected
 * caller map and a supplied run directory. It never reads the real process
 * environment, never touches the filesystem and never starts a process.
 * Command execution, entry-point wiring, tool validation, the per-run tool
 * and npm directories, and the npm preflight checks are later slices.
 *
 * Each child environment is built from scratch and holds only:
 * - the caller variables in that child's section 6 row, copied verbatim;
 * - the fixed constants in that row, including the constructed `PATH`.
 *
 * | Child      | Caller variables read   | Constants                                               |
 * | ---------- | ----------------------- | ------------------------------------------------------- |
 * | `security` | `HOME`                  | none (no `PATH`; run by absolute path)                  |
 * | `git`      | `HOME`                  | `PATH`, `GIT_TERMINAL_PROMPT=0`, `LC_ALL=C`             |
 * | `npm`      | `TMPDIR`                | `PATH`, `LC_ALL=C`, per-run `HOME` and `npm_config_*`   |
 * | `claude`   | `HOME`, `TMPDIR`, `USER`| `PATH`, `LC_ALL=C`                                      |
 *
 * The caller's `PATH` is never read here; only the later start-up tool
 * lookup reads it. The npm child never receives the operator's `HOME`: its
 * `HOME` is `<run>/npm/home`.
 *
 * Reading. For the selected kind only, each required variable is read once,
 * in row order, with `Object.getOwnPropertyDescriptor`, so a getter is never
 * invoked. No other property is read and the caller's keys are never
 * enumerated. Reading stops at the first refusal.
 * - no own property (absent, or only inherited through the prototype):
 *   `caller_variable_missing`;
 * - an own accessor property, a non-string value, an empty string, a NUL
 *   character, or (for `HOME` and `TMPDIR`) a value not starting with `/`:
 *   `caller_variable_invalid`.
 * There is no fallback value. `TMPDIR` keeps a trailing `/` verbatim.
 *
 * Run directory. Checked first, for every kind, before any caller read. It
 * must be a lexical absolute POSIX path: a string starting with `/`, not `/`
 * itself, with no trailing `/`, no empty, `.` or `..` segment, and no `:`
 * (the `PATH` separator) or NUL. Spaces and non-ASCII text are kept
 * verbatim. Any failure is `run_dir_invalid`. The check is lexical only; it
 * does not resolve symlinks or test existence.
 *
 * Refusals are frozen, fixed objects carrying a code and at most the
 * affected variable's name, never a value or the run directory. An unknown
 * kind or a non-object caller is a programming error and throws a
 * `TypeError` with a fixed message.
 */

/** Child kinds with a section 6 row. Frozen. */
export const CHILD_KINDS = Object.freeze(['security', 'git', 'npm', 'claude'] as const);

export type ChildKind = (typeof CHILD_KINDS)[number];

/** The only caller variables this builder ever reads. `PATH` is not one of them. Frozen. */
export const CALLER_VARIABLES = Object.freeze(['HOME', 'TMPDIR', 'USER'] as const);

export type CallerVariable = (typeof CALLER_VARIABLES)[number];

/** Caller variables each child receives, in section 6 row order. Frozen. */
export const CHILD_CALLER_VARIABLES = Object.freeze({
  security: Object.freeze(['HOME'] as const),
  git: Object.freeze(['HOME'] as const),
  npm: Object.freeze(['TMPDIR'] as const),
  claude: Object.freeze(['HOME', 'TMPDIR', 'USER'] as const),
} as const satisfies Readonly<Record<ChildKind, readonly CallerVariable[]>>);

/** Trusted system directories appended to every constructed `PATH` (section 6). */
export const SYSTEM_PATH_SUFFIX = '/usr/bin:/bin';

/** The fixed npm registry constant (section 6). */
export const NPM_REGISTRY = 'https://registry.npmjs.org/';

/** Refusal codes. Frozen. */
export const CHILD_ENV_REFUSALS = Object.freeze([
  'caller_variable_missing',
  'caller_variable_invalid',
  'run_dir_invalid',
] as const);

export type ChildEnvRefusalCode = (typeof CHILD_ENV_REFUSALS)[number];

/**
 * Variables npm itself creates for the scripts it launches (section 6,
 * "Environment of npm-launched scripts", part 2).
 *
 * Modeled from the npm documentation and a source reading of npm `11.19.1`
 * (`@npmcli/config` `10.12.0`, `@npmcli/run-script` `10.0.4`), and
 * confirmed, together with `NPM_SCRIPT_ENV_ADDED`, by the Phase 1 fixture
 * test that runs the installed npm (`npm-fixture.test.ts`): on macOS with
 * Node v24.22.3; Linux is pending. A different npm version needs the review
 * repeated.
 *
 * It is deliberately a separate value from the direct npm environment built
 * below: these names are never put into a direct child environment.
 * - `names`: exact variable names;
 * - `prefixes`: name prefixes npm expands from `package.json` fields.
 * Not listed here: the further names in `NPM_SCRIPT_ENV_ADDED`, and
 * `NODE_OPTIONS`, which npm sets only when the `node-options` setting is
 * configured, and it is not.
 */
export const NPM_SCRIPT_ENV = Object.freeze({
  names: Object.freeze([
    'npm_lifecycle_event',
    'npm_lifecycle_script',
    'npm_command',
    'npm_package_json',
    'npm_package_name',
    'npm_package_version',
    'npm_execpath',
    'npm_node_execpath',
    'NODE',
    'npm_config_node_gyp',
    'npm_config_global_prefix',
    'npm_config_local_prefix',
    'npm_config_npm_version',
    'INIT_CWD',
    'COLOR',
  ] as const),
  prefixes: Object.freeze([
    'npm_package_engines_',
    'npm_package_config_',
    'npm_package_bin_',
  ] as const),
});

/**
 * Names a script environment also holds beyond `NPM_SCRIPT_ENV` (section 6,
 * parts 2 and 4, clarification of 2026-12-01), kept apart by source and,
 * where it depends on the platform, by `process.platform` value. Observed by
 * the Phase 1 fixture test with npm `11.19.1` on macOS; the Linux entries
 * are provisional until the CI `checks` job's unit tests observe them
 * (`observed`). Like `NPM_SCRIPT_ENV`, these names never enter a direct
 * child environment, and any name in none of the lists fails the fixture.
 * - `npmConfig` (npm, part 2): settings npm re-exports although no layer
 *   sets them: `allow_scripts` and `noproxy` (empty), `init_module` (in the
 *   per-run npm home), `prefix` (npm's own prefix) and `user_agent` (npm,
 *   Node, platform and architecture).
 * - `npm` (npm, part 2): `EDITOR`, npm's `editor` default, exported even
 *   when no layer sets it (`vi` when `EDITOR` and `VISUAL` are unset).
 * - `shell` (the shell npm runs each script with, part 4): on macOS `PWD`
 *   (the package directory), `SHLVL` (1, and 2 in a nested `npm run`) and
 *   `_` (the program the shell last ran: `<run>/bin/npm/node`).
 * - `platform` (the operating system, part 4): on macOS
 *   `__CF_USER_TEXT_ENCODING`, which CoreFoundation adds to every process
 *   (`0x<uid>:0x<script>:0x<region>`).
 */
export const NPM_SCRIPT_ENV_ADDED = Object.freeze({
  npmConfig: Object.freeze([
    'npm_config_allow_scripts',
    'npm_config_init_module',
    'npm_config_noproxy',
    'npm_config_prefix',
    'npm_config_user_agent',
  ] as const),
  npm: Object.freeze(['EDITOR'] as const),
  shell: Object.freeze({
    darwin: Object.freeze(['PWD', 'SHLVL', '_'] as const),
    /** Provisional: at most these names, until observed on Linux. */
    linux: Object.freeze(['PWD', 'SHLVL', '_'] as const),
  }),
  platform: Object.freeze({
    darwin: Object.freeze(['__CF_USER_TEXT_ENCODING'] as const),
    linux: Object.freeze([] as const),
  }),
  /** Whether a platform's `shell` and `platform` lists were observed exactly. */
  observed: Object.freeze({ darwin: true, linux: false }),
});

export type ChildEnvironment = Readonly<Record<string, string>>;

export type ChildEnvRefusal = Readonly<{
  ok: false;
  code: ChildEnvRefusalCode;
  /** The affected caller variable's name; `null` for `run_dir_invalid`. */
  variable: CallerVariable | null;
}>;

export type ChildEnvResult = Readonly<{ ok: true; env: ChildEnvironment }> | ChildEnvRefusal;

const NUL = '\u0000';

type CallerValues = Partial<Record<CallerVariable, string>>;

function refuse(code: ChildEnvRefusalCode, variable: CallerVariable | null): ChildEnvRefusal {
  const refusal: ChildEnvRefusal = { ok: false, code, variable };
  return Object.freeze(refusal);
}

function isChildKind(kind: unknown): kind is ChildKind {
  return typeof kind === 'string' && (CHILD_KINDS as readonly string[]).includes(kind);
}

/** Lexical check of the run directory; see the module comment. */
export function isValidRunDir(runDir: unknown): runDir is string {
  if (typeof runDir !== 'string') return false;
  if (!runDir.startsWith('/') || runDir.endsWith('/')) return false;
  if (runDir.includes(':') || runDir.includes(NUL)) return false;
  for (const segment of runDir.slice(1).split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
  }
  return true;
}

/** Validates one caller value already known to be a string. */
function valueProblem(name: CallerVariable, value: string): boolean {
  if (value === '' || value.includes(NUL)) return true;
  if ((name === 'HOME' || name === 'TMPDIR') && !value.startsWith('/')) return true;
  return false;
}

/**
 * Reads one own data property without invoking a getter. Returns the string
 * value or the refusal for that variable.
 */
function readCallerVariable(
  caller: Readonly<Record<string, unknown>>,
  name: CallerVariable,
): string | ChildEnvRefusal {
  const descriptor = Object.getOwnPropertyDescriptor(caller, name);
  if (descriptor === undefined) return refuse('caller_variable_missing', name);
  if (!('value' in descriptor)) return refuse('caller_variable_invalid', name);
  const value: unknown = descriptor.value;
  if (typeof value !== 'string' || valueProblem(name, value)) {
    return refuse('caller_variable_invalid', name);
  }
  return value;
}

function required(values: CallerValues, name: CallerVariable): string {
  const value = values[name];
  // Unreachable: every name read here was read and validated above.
  if (value === undefined) throw new TypeError('child-env: internal read mismatch');
  return value;
}

function constructedPath(runDir: string, kind: Exclude<ChildKind, 'security'>): string {
  return `${runDir}/bin/${kind}:${SYSTEM_PATH_SUFFIX}`;
}

/**
 * Builds the exact, frozen environment for one child kind (ADR-0014
 * section 6). `caller` is an injected map; this module never reads the real
 * process environment.
 */
export function buildChildEnvironment(
  kind: ChildKind,
  caller: Readonly<Record<string, unknown>>,
  runDir: string,
): ChildEnvResult {
  if (!isChildKind(kind)) throw new TypeError('child-env: unknown child kind');
  if (typeof caller !== 'object' || caller === null) {
    throw new TypeError('child-env: caller must be an object');
  }
  if (!isValidRunDir(runDir)) return refuse('run_dir_invalid', null);

  const values: CallerValues = {};
  for (const name of CHILD_CALLER_VARIABLES[kind]) {
    const read = readCallerVariable(caller, name);
    if (typeof read !== 'string') return read;
    values[name] = read;
  }

  const result: ChildEnvResult = {
    ok: true,
    env: Object.freeze(environmentFor(kind, values, runDir)),
  };
  return Object.freeze(result);
}

/** The section 6 row for one kind, from already validated values. */
function environmentFor(
  kind: ChildKind,
  values: CallerValues,
  runDir: string,
): Record<string, string> {
  switch (kind) {
    case 'security':
      return { HOME: required(values, 'HOME') };
    case 'git':
      return {
        HOME: required(values, 'HOME'),
        PATH: constructedPath(runDir, 'git'),
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      };
    case 'npm':
      return {
        TMPDIR: required(values, 'TMPDIR'),
        PATH: constructedPath(runDir, 'npm'),
        LC_ALL: 'C',
        HOME: `${runDir}/npm/home`,
        npm_config_userconfig: `${runDir}/npm/userconfig`,
        npm_config_globalconfig: `${runDir}/npm/globalconfig`,
        npm_config_cache: `${runDir}/npm/cache`,
        npm_config_registry: NPM_REGISTRY,
        npm_config_update_notifier: 'false',
        npm_config_fund: 'false',
        npm_config_audit: 'false',
      };
    case 'claude':
      return {
        HOME: required(values, 'HOME'),
        TMPDIR: required(values, 'TMPDIR'),
        USER: required(values, 'USER'),
        PATH: constructedPath(runDir, 'claude'),
        LC_ALL: 'C',
      };
  }
}
