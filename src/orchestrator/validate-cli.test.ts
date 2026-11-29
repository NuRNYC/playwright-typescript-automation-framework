/**
 * Unit and end-to-end tests for `orchestrate validate --task` (ADR-0014,
 * Phase 1, offline validate slice). Every test builds a synthetic `HOME`,
 * configuration and vault in a fresh temporary directory; the operator's
 * real configuration and vault are never touched.
 *
 * Deterministic outcomes documented here (see also `note-file.test.ts`):
 * - a symlink as the note itself is `symlink-component`;
 * - an oversized note is `too-large` before it is opened;
 * - any refusal prints exactly one fixed `refused: <code>` line on stderr.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_NOTE_BYTES, REPOSITORY_NAME } from './task-note.ts';
import { nodeReadOnlyFs, type ReadOnlyFs } from './note-file.ts';
import {
  CONFIG_RELATIVE_PATH,
  USAGE,
  notePathProblem,
  parseConfig,
  runValidate,
  type ValidateDeps,
  type ValidateResult,
} from './validate-cli.ts';

const UID = process.getuid?.() ?? -1;
const TASK_FOLDER = '07-Claude-Prompts/HumanInLoopDev';

// ---------------------------------------------------------------------------
// Synthetic environment
// ---------------------------------------------------------------------------

interface Env {
  readonly base: string;
  readonly home: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly vault: string;
  readonly tasks: string;
  cleanup(): void;
}

function makeEnv(config?: unknown): Env {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-validate-')));
  const home = join(base, 'home');
  const stateDir = join(home, ...CONFIG_RELATIVE_PATH.slice(0, -1));
  const configPath = join(home, ...CONFIG_RELATIVE_PATH);
  const vault = join(base, 'vault');
  const tasks = join(vault, TASK_FOLDER);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  mkdirSync(tasks, { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify(config ?? { version: 1, vaultRoot: vault, taskFolder: TASK_FOLDER }),
    { mode: 0o600 },
  );
  chmodSync(configPath, 0o600);
  return {
    base,
    home,
    stateDir,
    configPath,
    vault,
    tasks,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function deps(env: Env, overrides: Partial<ValidateDeps> = {}): ValidateDeps {
  return { home: env.home, uid: UID, cwd: env.base, fs: nodeReadOnlyFs, ...overrides };
}

const BODY = `
# Objective

Synthetic objective.

# Background

Synthetic background.

# Acceptance criteria

- [ ] Synthetic criterion

# Constraints

Synthetic constraint.

# Human decisions

None.
`;

function noteText(fields: Readonly<Record<string, string>> = {}, body = BODY): string {
  const merged: Record<string, string> = {
    task_id: 'sample-task',
    status: 'ready',
    repository: REPOSITORY_NAME,
    base_branch: 'main',
    risk: 'normal',
    allowed_paths: '[]',
    max_repair_rounds: '2',
    ...fields,
  };
  const lines = Object.entries(merged).map(([k, v]) =>
    v.startsWith('\n') ? `${k}:${v}` : `${k}: ${v}`,
  );
  return `---\n${lines.join('\n')}\n---\n${body}`;
}

function writeNote(env: Env, relative: string, text: string): string {
  const path = join(env.tasks, relative);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** Bytes, size, mtime and inode of every file, plus every directory listing. */
function snapshot(root: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    const names = readdirSync(dir).sort();
    out.push(`dir ${dir}: ${names.join(',')}`);
    for (const name of names) {
      const path = join(dir, name);
      const info = lstatSync(path, { bigint: true });
      if (info.isDirectory()) {
        walk(path);
      } else if (info.isFile()) {
        out.push(
          `file ${path} ${String(info.ino)} ${String(info.size)} ${String(info.mtimeNs)} ${readFileSync(path).toString('base64')}`,
        );
      } else {
        out.push(`other ${path} ${String(info.ino)}`);
      }
    }
  };
  walk(root);
  return out.join('\n');
}

/** Runs validate and asserts nothing under the synthetic base changed. */
function run(
  env: Env,
  argv: readonly string[],
  overrides: Partial<ValidateDeps> = {},
): ValidateResult {
  const before = snapshot(env.base);
  const result = runValidate(argv, deps(env, overrides));
  assert.equal(snapshot(env.base), before, 'no file or directory may change');
  return result;
}

function refusedWith(result: ValidateResult, code: string): void {
  assert.equal(result.exitCode, 3, `expected refusal ${code}, got ${JSON.stringify(result)}`);
  assert.deepEqual(result.stdout, []);
  assert.deepEqual(result.stderr, [`refused: ${code}`]);
}

function withEnv(fn: (env: Env) => void, config?: unknown): void {
  const env = makeEnv(config);
  try {
    fn(env);
  } finally {
    env.cleanup();
  }
}

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

test('valid draft', () => {
  withEnv((env) => {
    const note = writeNote(env, 'draft.md', noteText({ status: 'draft' }));
    const result = run(env, ['validate', '--task', note]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.stdout, [
      'verdict: valid-draft',
      'status: draft',
      'path_scope: plan-only',
      'risk: normal',
      'allowed_paths: 0',
      'max_repair_rounds: 2',
      'warnings: 0',
    ]);
    assert.deepEqual(result.stderr, []);
  });
});

test('ready with no allowed paths is ready-plan-only (relative path from cwd)', () => {
  withEnv((env) => {
    writeNote(env, 'plan.md', noteText());
    const relative = join('vault', TASK_FOLDER, 'plan.md');
    const result = run(env, ['validate', '--task', relative]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout[0], 'verdict: ready-plan-only');
    assert.equal(result.stdout[2], 'path_scope: plan-only');
  });
});

test('ready with declared paths prints only their count', () => {
  withEnv((env) => {
    const note = writeNote(
      env,
      'paths.md',
      noteText({ allowed_paths: '\n  - docs/secret-name.md\n  - CLAUDE.md' }),
    );
    const result = run(env, ['validate', '--task', note]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.stdout.slice(0, 7), [
      'verdict: ready-paths-declared',
      'status: ready',
      'path_scope: paths-declared',
      'risk: normal',
      'allowed_paths: 2',
      'max_repair_rounds: 2',
      'warnings: 1',
    ]);
    assert.equal(
      result.stdout[7],
      'warning allowed_paths[1] (line 9): protected-literal-needs-high-risk',
    );
    const all = result.stdout.join('\n');
    assert.ok(!all.includes('secret-name') && !all.includes('docs/'));
  });
});

test('a valid note with a distinctive task_id and body canary prints neither', () => {
  withEnv((env) => {
    const id = 'zebra-canary-417';
    const body = BODY.replace('Synthetic background.', 'BODYCANARY-91c4 private text');
    const note = writeNote(env, 'canary.md', noteText({ task_id: id }, body));
    const result = run(env, ['validate', '--task', note]);
    assert.equal(result.exitCode, 0);
    const all = [...result.stdout, ...result.stderr].join('\n');
    for (const forbidden of [id, 'zebra', 'BODYCANARY', 'private text', env.base, 'canary.md']) {
      assert.ok(!all.includes(forbidden), `output must not contain ${forbidden}`);
    }
  });
});

test('invalid content: exit 1 with fixed diagnostics and no note text', () => {
  withEnv((env) => {
    const canary = 'CANARY-55ab';
    const note = writeNote(
      env,
      'bad.md',
      noteText({ task_id: canary, status: canary, risk: canary }, `\n# ${canary}\n\n${canary}\n`),
    );
    const result = run(env, ['validate', '--task', note]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout[0], 'verdict: invalid');
    assert.match(result.stdout[1] ?? '', /^errors: \d+$/);
    assert.match(result.stdout[2] ?? '', /^warnings: \d+$/);
    assert.ok(result.stdout.length > 3);
    const all = [...result.stdout, ...result.stderr].join('\n');
    assert.ok(!all.includes(canary) && !all.toLowerCase().includes('canary'));
    assert.ok(!all.includes(env.base));
  });
});

// ---------------------------------------------------------------------------
// Refused access: note path and filesystem
// ---------------------------------------------------------------------------

test('a similar-prefix folder outside the task folder is refused', () => {
  withEnv((env) => {
    const outside = join(env.vault, '07-Claude-Prompts', 'HumanInLoopDev-old', 'x.md');
    mkdirSync(join(outside, '..'), { recursive: true });
    writeFileSync(outside, noteText());
    refusedWith(run(env, ['validate', '--task', outside]), 'outside-task-folder');
  });
});

test('a symlinked ancestor inside the task folder is refused', () => {
  withEnv((env) => {
    writeNote(env, 'real/x.md', noteText());
    symlinkSync(join(env.tasks, 'real'), join(env.tasks, 'alias'));
    refusedWith(
      run(env, ['validate', '--task', join(env.tasks, 'alias', 'x.md')]),
      'symlink-component',
    );
  });
});

test('a symlink as the note itself is refused', () => {
  withEnv((env) => {
    const target = writeNote(env, 'target.md', noteText());
    symlinkSync(target, join(env.tasks, 'link.md'));
    refusedWith(run(env, ['validate', '--task', join(env.tasks, 'link.md')]), 'symlink-component');
  });
});

test('a symlinked path above the task folder is refused', () => {
  withEnv((env) => {
    const note = writeNote(env, 'x.md', noteText());
    symlinkSync(env.vault, join(env.base, 'vault-alias'));
    const viaAlias = note.replace(env.vault, join(env.base, 'vault-alias'));
    refusedWith(run(env, ['validate', '--task', viaAlias]), 'outside-task-folder');
  });
});

test('a hard-linked note is refused', () => {
  withEnv((env) => {
    const note = writeNote(env, 'hard.md', noteText());
    linkSync(note, join(env.base, 'other-link.md'));
    refusedWith(run(env, ['validate', '--task', note]), 'multiple-links');
  });
});

test('an oversized note is refused before it is opened', () => {
  withEnv((env) => {
    const note = writeNote(env, 'big.md', 'x'.repeat(MAX_NOTE_BYTES + 1));
    refusedWith(run(env, ['validate', '--task', note]), 'too-large');
  });
});

test('a missing note and a directory named .md are refused', () => {
  withEnv((env) => {
    refusedWith(run(env, ['validate', '--task', join(env.tasks, 'none.md')]), 'note-missing');
    mkdirSync(join(env.tasks, 'dir.md'));
    refusedWith(run(env, ['validate', '--task', join(env.tasks, 'dir.md')]), 'not-regular-file');
  });
});

test('lexical path problems are refused before any filesystem access', () => {
  const untouched: ReadOnlyFs = new Proxy({} as ReadOnlyFs, {
    get: () => {
      throw new Error('filesystem touched');
    },
  });
  const cases: [string, string][] = [
    ['x.txt', 'not-md'],
    ['dir/.md', 'not-md'],
    ['a/../x.md', 'dot-segment'],
    ['./x.md', 'dot-segment'],
    ['a//x.md', 'empty-segment'],
    ['//abs/x.md', 'empty-segment'],
    ['/abs//x.md', 'empty-segment'],
    ['/abs/./x.md', 'dot-segment'],
    ['/abs/../x.md', 'dot-segment'],
    ['x.md/', 'empty-segment'],
    ['a\0.md', 'nul-character'],
  ];
  for (const [path, code] of cases) {
    assert.equal(notePathProblem(path), code, path);
    const result = runValidate(['validate', '--task', path], {
      home: '/h',
      uid: UID,
      cwd: '/c',
      fs: untouched,
    });
    assert.deepEqual(result, { exitCode: 3, stdout: [], stderr: [`refused: ${code}`] }, path);
  }
  assert.equal(notePathProblem('/abs/x.md'), undefined);
  assert.equal(notePathProblem('rel/x.md'), undefined);
});

// ---------------------------------------------------------------------------
// Refused access: HOME and configuration
// ---------------------------------------------------------------------------

test('HOME must be a non-empty absolute path', () => {
  for (const home of [undefined, '', 'relative/home', '/a/../b', '/a//b']) {
    const result = runValidate(['validate', '--task', '/x/n.md'], {
      home,
      uid: UID,
      cwd: '/c',
      fs: nodeReadOnlyFs,
    });
    assert.deepEqual(result.stderr, ['refused: home-invalid'], String(home));
    assert.equal(result.exitCode, 3);
  }
});

test('a missing configuration gives one stable refusal line', () => {
  withEnv((env) => {
    const note = writeNote(env, 'x.md', noteText());
    rmSync(env.configPath);
    refusedWith(run(env, ['validate', '--task', note]), 'config-missing');
    rmSync(env.stateDir, { recursive: true });
    refusedWith(run(env, ['validate', '--task', note]), 'config-missing');
  });
});

test('configuration file refusals', () => {
  withEnv((env) => {
    const note = writeNote(env, 'x.md', noteText());
    chmodSync(env.configPath, 0o640);
    refusedWith(run(env, ['validate', '--task', note]), 'config-permissions');
    chmodSync(env.configPath, 0o600);

    linkSync(env.configPath, join(env.base, 'config-link.json'));
    refusedWith(run(env, ['validate', '--task', note]), 'config-multiple-links');
    rmSync(join(env.base, 'config-link.json'));

    chmodSync(env.stateDir, 0o777);
    refusedWith(run(env, ['validate', '--task', note]), 'config-dir-invalid');
    chmodSync(env.stateDir, 0o700);

    const real = join(env.base, 'real-config.json');
    writeFileSync(real, '{}', { mode: 0o600 });
    rmSync(env.configPath);
    symlinkSync(real, env.configPath);
    refusedWith(run(env, ['validate', '--task', note]), 'config-not-regular');
    rmSync(env.configPath);

    writeFileSync(env.configPath, 'x'.repeat(16 * 1024 + 1), { mode: 0o600 });
    refusedWith(run(env, ['validate', '--task', note]), 'config-too-large');

    writeFileSync(env.configPath, '{not json', { mode: 0o600 });
    refusedWith(run(env, ['validate', '--task', note]), 'config-invalid-json');
  });
});

test('configuration content refusals', () => {
  const cases: [unknown, string][] = [
    [{ version: 2, vaultRoot: '/v', taskFolder: 't' }, 'config-invalid'],
    [{ version: 1, vaultRoot: 'relative', taskFolder: 't' }, 'config-invalid'],
    [{ version: 1, vaultRoot: '/v', taskFolder: '../t' }, 'config-invalid'],
    [{ version: 1, vaultRoot: '/v', taskFolder: '/abs' }, 'config-invalid'],
    [{ version: 1, vaultRoot: '/v', taskFolder: '' }, 'config-invalid'],
    [{ version: 1, vaultRoot: '/v', taskFolder: 't', extra: true }, 'config-invalid'],
    [{ version: 1, vaultRoot: '/v' }, 'config-invalid'],
    [['not', 'an', 'object'], 'config-invalid'],
  ];
  for (const [config, code] of cases) {
    const parsed = parseConfig(new TextEncoder().encode(JSON.stringify(config)));
    assert.deepEqual(parsed, { ok: false, code }, JSON.stringify(config));
  }
  assert.deepEqual(parseConfig(Uint8Array.from([0xff])), {
    ok: false,
    code: 'config-invalid-json',
  });
  assert.equal(
    parseConfig(new TextEncoder().encode('{"version":1,"vaultRoot":"/v","taskFolder":"a/b"}')).ok,
    true,
  );
});

test('taskFolder "tasks" is accepted and "tasks/" is refused before any vault access', () => {
  const encode = (taskFolder: string): Uint8Array =>
    new TextEncoder().encode(JSON.stringify({ version: 1, vaultRoot: '/v', taskFolder }));
  assert.deepEqual(parseConfig(encode('tasks')), {
    ok: true,
    value: { vaultRoot: '/v', taskFolder: 'tasks' },
  });
  for (const bad of ['tasks/', '/tasks', 'a//b', 'a/./b']) {
    assert.deepEqual(parseConfig(encode(bad)), { ok: false, code: 'config-invalid' }, bad);
  }
  // The vault root does not exist: reaching it would refuse with
  // vault-root-invalid, so config-invalid proves the check ran first.
  withEnv(
    (env) => {
      refusedWith(run(env, ['validate', '--task', join(env.tasks, 'x.md')]), 'config-invalid');
    },
    { version: 1, vaultRoot: '/nonexistent-orch-vault', taskFolder: 'tasks/' },
  );
});

test('vault root and task folder refusals', () => {
  withEnv(
    (env) => {
      refusedWith(run(env, ['validate', '--task', '/x/n.md']), 'vault-root-invalid');
    },
    { version: 1, vaultRoot: '/nonexistent-orch-vault', taskFolder: TASK_FOLDER },
  );
  withEnv((env) => {
    rmSync(env.tasks, { recursive: true });
    refusedWith(run(env, ['validate', '--task', join(env.tasks, 'x.md')]), 'task-folder-invalid');
  });
  withEnv((env) => {
    // Task folder reached through a symlink segment.
    const real = join(env.vault, 'real-tasks');
    mkdirSync(real);
    rmSync(env.tasks, { recursive: true });
    symlinkSync(real, env.tasks);
    refusedWith(run(env, ['validate', '--task', join(env.tasks, 'x.md')]), 'task-folder-invalid');
  });
});

test('a refusal never prints paths or exception text', () => {
  withEnv((env) => {
    rmSync(env.configPath);
    const result = run(env, ['validate', '--task', join(env.tasks, 'x.md')]);
    const all = [...result.stdout, ...result.stderr].join('\n');
    assert.ok(!all.includes(env.base) && !all.includes('ENOENT') && !all.includes('Error'));
  });
});

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

test('command syntax is checked before any filesystem access', () => {
  const untouched: ReadOnlyFs = new Proxy({} as ReadOnlyFs, {
    get: () => {
      throw new Error('filesystem touched');
    },
  });
  for (const argv of [
    [],
    ['validate'],
    ['validate', '--task'],
    ['validate', '--task', ''],
    ['validate', '--task', 'a.md', 'extra'],
    ['validate', '--note', 'a.md'],
    ['status', '--task', 'a.md'],
    ['validate', '--task', '--help'],
  ]) {
    const result = runValidate(argv, { home: undefined, uid: UID, cwd: '/c', fs: untouched });
    assert.deepEqual(result, { exitCode: 2, stdout: [], stderr: [USAGE] }, JSON.stringify(argv));
  }
});

// ---------------------------------------------------------------------------
// The actual CLI
// ---------------------------------------------------------------------------

/** The supported invocation, run from the repository root as documented. */
const NODE_OPTIONS = ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON'] as const;
const REPO_ROOT = process.cwd();

function cli(
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  options: readonly string[] = NODE_OPTIONS,
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [...options, 'scripts/orchestrate.ts', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env,
  });
}

const READY_PLAN_ONLY_STDOUT = [
  'verdict: ready-plan-only',
  'status: ready',
  'path_scope: plan-only',
  'risk: normal',
  'allowed_paths: 0',
  'max_repair_rounds: 2',
  'warnings: 0',
  '',
].join('\n');

test('the actual CLI: exact streams for success, misuse and missing config', () => {
  withEnv((env) => {
    const note = writeNote(env, 'cli.md', noteText({ task_id: 'zebra-canary-417' }));
    const before = snapshot(env.base);

    const ok = cli(['validate', '--task', note], { HOME: env.home });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout, READY_PLAN_ONLY_STDOUT);
    assert.equal(ok.stderr, '');

    const usage = cli([], { HOME: env.home });
    assert.equal(usage.status, 2);
    assert.equal(usage.stdout, '');
    assert.equal(usage.stderr, `${USAGE}\n`);

    const noHome = cli(['validate', '--task', note], {});
    assert.equal(noHome.status, 3);
    assert.equal(noHome.stdout, '');
    assert.equal(noHome.stderr, 'refused: home-invalid\n');

    assert.equal(snapshot(env.base), before);

    rmSync(env.configPath);
    const missing = cli(['validate', '--task', note], { HOME: env.home });
    assert.equal(missing.status, 3);
    assert.equal(missing.stdout, '');
    assert.equal(missing.stderr, 'refused: config-missing\n');
  });
});

test('plain node gives the same stdout and may add only its loader warning', () => {
  withEnv((env) => {
    const note = writeNote(env, 'plain.md', noteText());
    const plain = cli(['validate', '--task', note], { HOME: env.home }, []);
    assert.equal(plain.status, 0);
    assert.equal(plain.stdout, READY_PLAN_ONLY_STDOUT);
    // Node's own warning, not orchestrator output; the documented option
    // suppresses exactly this warning.
    if (plain.stderr !== '') {
      assert.match(plain.stderr, /MODULE_TYPELESS_PACKAGE_JSON/);
      assert.ok(!plain.stderr.includes('refused') && !plain.stderr.includes('verdict'));
    }
  });
});
