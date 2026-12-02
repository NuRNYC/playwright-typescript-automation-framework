/**
 * `orchestrate validate --task <note.md>` (ADR-0014, Phase 1, offline
 * validate slice). Called by `scripts/orchestrate.ts`, which supplies `HOME`,
 * the user id, the working directory and the filesystem adapter; this module
 * reads no environment variable.
 *
 * Order of work:
 * 1. command syntax and the raw note path, before any filesystem access;
 * 2. `HOME` must be a non-empty absolute path;
 * 3. the operator configuration file in the per-user state area
 *    (`CONFIG_RELATIVE_PATH` below `HOME`), JSON version 1 with `vaultRoot`
 *    and `taskFolder` only;
 * 4. the vault root and task folder (ADR-0014 section 12);
 * 5. the note, read through the read-only boundary in `note-file.ts`;
 * 6. `validateTaskNote` from `task-note.ts`.
 *
 * Exit status: 0 valid, 1 invalid content, 2 usage, 3 refused access.
 *
 * Output never contains a path, the `task_id`, any other note or
 * configuration text, or exception text: only the verdict, fixed enums,
 * counts and the parser's fixed diagnostics. A valid verdict is a report,
 * never an authorization for any later step (see `note-file.ts`).
 */
import {
  MAX_NOTE_BYTES,
  renderDiagnostic,
  validateTaskNote,
  type TaskNoteResult,
} from './task-note.ts';
import {
  readConfigFile,
  readTaskNote,
  resolveTaskFolder,
  type ConfigReadCode,
  type FolderCode,
  type NoteReadCode,
  type ReadOnlyFs,
} from './note-file.ts';

/** Configuration file location below `HOME`. */
export const CONFIG_RELATIVE_PATH = [
  'Library',
  'Application Support',
  'playwright-qe-orchestrator',
  'config.json',
] as const;

export const USAGE = 'usage: orchestrate validate --task <note.md>';

export type ExitCode = 0 | 1 | 2 | 3;

export type PathCode = 'not-md' | 'dot-segment' | 'empty-segment' | 'nul-character';

export type RefusalCode =
  | 'home-invalid'
  | ConfigReadCode
  | 'config-invalid-json'
  | 'config-invalid'
  | FolderCode
  | PathCode
  | NoteReadCode;

export interface ValidateDeps {
  /** The caller's `HOME`, unvalidated; `undefined` when unset. */
  readonly home: string | undefined;
  readonly uid: number;
  /** Absolute working directory, for relative note paths. */
  readonly cwd: string;
  readonly fs: ReadOnlyFs;
}

export interface ValidateResult {
  readonly exitCode: ExitCode;
  /** Lines for standard output (verdicts). */
  readonly stdout: readonly string[];
  /** Lines for standard error (usage and refusals). */
  readonly stderr: readonly string[];
}

export interface OperatorConfig {
  readonly vaultRoot: string;
  readonly taskFolder: string;
  /**
   * The optional `planning` section (ADR-0014 section 8, Phase 2), kept
   * unparsed here; only the planning commands read it, through
   * `parsePlanningConfig` (planning-config.ts). Absent when not configured.
   */
  readonly planning?: unknown;
}

export function runValidate(argv: readonly string[], deps: ValidateDeps): ValidateResult {
  // 1. Syntax, before touching the filesystem.
  if (argv.length !== 3 || argv[0] !== 'validate' || argv[1] !== '--task') {
    return usage();
  }
  const raw = argv[2] ?? '';
  if (raw === '' || raw.startsWith('-')) {
    return usage();
  }
  const pathProblem = notePathProblem(raw);
  if (pathProblem !== undefined) {
    return refused(pathProblem);
  }

  // 2 and 3. HOME and the configuration.
  const config = loadOperatorConfig(deps.fs, deps.home, deps.uid);
  if (!config.ok) {
    return refused(config.code);
  }

  // 4. Vault root and task folder.
  const folder = resolveTaskFolder(
    deps.fs,
    config.value.vaultRoot,
    config.value.taskFolder,
    deps.uid,
  );
  if (!folder.ok) {
    return refused(folder.code);
  }

  // 5. The note.
  const notePath = raw.startsWith('/') ? raw : joinCwd(deps.cwd, raw);
  if (notePath === undefined) {
    return refused('outside-task-folder');
  }
  const note = readTaskNote(deps.fs, folder.taskDir, notePath, MAX_NOTE_BYTES);
  if (!note.ok) {
    return refused(note.code);
  }

  // 6. Content.
  return verdict(validateTaskNote(note.bytes));
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Lexical checks on the note path as given. An absolute path may start with
 * a single `/`; apart from that, no component may be empty, `.` or `..`.
 */
export function notePathProblem(raw: string): PathCode | undefined {
  if (raw.includes('\0')) {
    return 'nul-character';
  }
  const body = raw.startsWith('/') ? raw.slice(1) : raw;
  const parts = body.split('/');
  for (const part of parts) {
    if (part === '') {
      return 'empty-segment';
    }
    if (part === '.' || part === '..') {
      return 'dot-segment';
    }
  }
  const last = parts[parts.length - 1] ?? '';
  if (!last.endsWith('.md') || last === '.md') {
    return 'not-md';
  }
  return undefined;
}

/** An absolute path with no empty, `.` or `..` component (the root alone is allowed). */
export function isCleanAbsolute(path: string): boolean {
  if (!path.startsWith('/') || path.includes('\0')) {
    return false;
  }
  if (path === '/') {
    return true;
  }
  return path
    .slice(1)
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

function joinCwd(cwd: string, relative: string): string | undefined {
  if (!isCleanAbsolute(cwd)) {
    return undefined;
  }
  return cwd === '/' ? `/${relative}` : `${cwd}/${relative}`;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type LoadedConfig =
  | {
      readonly ok: true;
      readonly value: OperatorConfig;
      /** The per-user state directory holding the configuration file. */
      readonly stateDir: string;
    }
  | {
      readonly ok: false;
      readonly code: 'home-invalid' | ConfigReadCode | 'config-invalid-json' | 'config-invalid';
    };

/**
 * Steps 2 and 3 of `runValidate`, shared with `orchestrate approve`: `HOME`
 * must be a clean absolute path, then the configuration file below it is
 * read with `readConfigFile` and parsed with `parseConfig`.
 */
export function loadOperatorConfig(
  fs: ReadOnlyFs,
  home: string | undefined,
  uid: number,
): LoadedConfig {
  if (home === undefined || !isCleanAbsolute(home)) {
    return { ok: false, code: 'home-invalid' };
  }
  const stateDir = [home === '/' ? '' : home, ...CONFIG_RELATIVE_PATH.slice(0, -1)].join('/');
  const configPath = `${stateDir}/${CONFIG_RELATIVE_PATH[CONFIG_RELATIVE_PATH.length - 1] ?? ''}`;
  const configRead = readConfigFile(fs, stateDir, configPath, uid);
  if (!configRead.ok) {
    return { ok: false, code: configRead.code };
  }
  const config = parseConfig(configRead.bytes);
  if (!config.ok) {
    return { ok: false, code: config.code };
  }
  return { ok: true, value: config.value, stateDir };
}

type ConfigOutcome =
  | { readonly ok: true; readonly value: OperatorConfig }
  | { readonly ok: false; readonly code: 'config-invalid-json' | 'config-invalid' };

const CONFIG_KEYS = ['taskFolder', 'vaultRoot', 'version'] as const;
/** The one optional key (Phase 2 planning), validated by its own parser. */
const OPTIONAL_CONFIG_KEY = 'planning';

/**
 * JSON version 1: exactly `version`, `vaultRoot` and `taskFolder`, plus the
 * optional `planning` section, which is returned unparsed.
 */
export function parseConfig(bytes: Uint8Array): ConfigOutcome {
  let value: unknown;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    return { ok: false, code: 'config-invalid-json' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, code: 'config-invalid' };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => key !== OPTIONAL_CONFIG_KEY)
    .sort();
  if (keys.length !== CONFIG_KEYS.length || keys.some((key, i) => key !== CONFIG_KEYS[i])) {
    return { ok: false, code: 'config-invalid' };
  }
  const { version, vaultRoot, taskFolder } = record;
  const planning: unknown = Object.hasOwn(record, OPTIONAL_CONFIG_KEY)
    ? record[OPTIONAL_CONFIG_KEY]
    : undefined;
  if (
    version !== 1 ||
    typeof vaultRoot !== 'string' ||
    !isCleanAbsolute(vaultRoot) ||
    typeof taskFolder !== 'string' ||
    !isCleanRelative(taskFolder)
  ) {
    return { ok: false, code: 'config-invalid' };
  }
  return {
    ok: true,
    value: planning === undefined ? { vaultRoot, taskFolder } : { vaultRoot, taskFolder, planning },
  };
}

/** A relative path with at least one component and no empty, `.` or `..` component. */
function isCleanRelative(path: string): boolean {
  // No leading or trailing slash: every component, including the last, must
  // be non-empty.
  return (
    path !== '' &&
    !path.includes('\0') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function usage(): ValidateResult {
  return { exitCode: 2, stdout: [], stderr: [USAGE] };
}

function refused(code: RefusalCode): ValidateResult {
  return { exitCode: 3, stdout: [], stderr: [`refused: ${code}`] };
}

/**
 * Renders only safe fields of the parser result: the verdict, the human
 * status, the declared path scope, the risk enum, counts and the parser's
 * fixed diagnostics. Never the task id, the paths or any note text.
 */
export function verdict(result: TaskNoteResult): ValidateResult {
  const warnings = result.diagnostics.filter((d) => d.severity === 'warning');
  if (!result.valid) {
    const errors = result.diagnostics.filter((d) => d.severity === 'error');
    return {
      exitCode: 1,
      stdout: [
        'verdict: invalid',
        `errors: ${String(errors.length)}`,
        `warnings: ${String(warnings.length)}`,
        ...result.diagnostics.map(renderDiagnostic),
      ],
      stderr: [],
    };
  }
  const name =
    result.status === 'draft'
      ? 'valid-draft'
      : result.pathScope === 'plan-only'
        ? 'ready-plan-only'
        : 'ready-paths-declared';
  return {
    exitCode: 0,
    stdout: [
      `verdict: ${name}`,
      `status: ${result.status}`,
      `path_scope: ${result.pathScope}`,
      `risk: ${result.note.risk}`,
      `allowed_paths: ${String(result.note.allowedPaths.length)}`,
      `max_repair_rounds: ${String(result.note.maxRepairRounds)}`,
      `warnings: ${String(warnings.length)}`,
      ...warnings.map(renderDiagnostic),
    ],
    stderr: [],
  };
}
