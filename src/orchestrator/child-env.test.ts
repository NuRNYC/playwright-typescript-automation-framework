/**
 * Unit tests for the offline child-environment builder (ADR-0014 section 6,
 * section 13 environment items). Every caller map is synthetic: no real
 * environment value is read, no process is started and no file is touched
 * except this module's own source, read as text for the static check.
 * Expected maps are written by hand from the section 6 rows and constants.
 * Non-ASCII characters are built with `String.fromCharCode` so the source
 * holds no ambiguous escapes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CALLER_VARIABLES,
  CHILD_CALLER_VARIABLES,
  CHILD_ENV_REFUSALS,
  CHILD_KINDS,
  NPM_REGISTRY,
  NPM_SCRIPT_ENV,
  NPM_SCRIPT_ENV_ADDED,
  SYSTEM_PATH_SUFFIX,
  buildChildEnvironment,
  isValidRunDir,
  type CallerVariable,
  type ChildEnvResult,
  type ChildEnvironment,
  type ChildKind,
} from './child-env.ts';

const U_UMLAUT = String.fromCharCode(0xfc);
const NUL = String.fromCharCode(0);

const RUN = '/state/runs/t1/20261130T000000Z-0123abcd';
const OPERATOR_HOME = '/Users/op';
const OPERATOR_TMPDIR = '/var/folders/ab/T/';
const OPERATOR_USER = 'op';

const CALLER: Readonly<Record<string, unknown>> = Object.freeze({
  HOME: OPERATOR_HOME,
  TMPDIR: OPERATOR_TMPDIR,
  USER: OPERATOR_USER,
});

function expectedFor(kind: ChildKind, run: string = RUN): Record<string, string> {
  switch (kind) {
    case 'security':
      return { HOME: OPERATOR_HOME };
    case 'git':
      return {
        HOME: OPERATOR_HOME,
        PATH: `${run}/bin/git:/usr/bin:/bin`,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      };
    case 'npm':
      return {
        TMPDIR: OPERATOR_TMPDIR,
        PATH: `${run}/bin/npm:/usr/bin:/bin`,
        LC_ALL: 'C',
        HOME: `${run}/npm/home`,
        npm_config_userconfig: `${run}/npm/userconfig`,
        npm_config_globalconfig: `${run}/npm/globalconfig`,
        npm_config_cache: `${run}/npm/cache`,
        npm_config_registry: 'https://registry.npmjs.org/',
        npm_config_update_notifier: 'false',
        npm_config_fund: 'false',
        npm_config_audit: 'false',
      };
    case 'claude':
      return {
        HOME: OPERATOR_HOME,
        TMPDIR: OPERATOR_TMPDIR,
        USER: OPERATOR_USER,
        PATH: `${run}/bin/claude:/usr/bin:/bin`,
        LC_ALL: 'C',
      };
  }
}

const EXPECTED_KEYS: Readonly<Record<ChildKind, readonly string[]>> = {
  security: ['HOME'],
  git: ['GIT_TERMINAL_PROMPT', 'HOME', 'LC_ALL', 'PATH'],
  npm: [
    'HOME',
    'LC_ALL',
    'PATH',
    'TMPDIR',
    'npm_config_audit',
    'npm_config_cache',
    'npm_config_fund',
    'npm_config_globalconfig',
    'npm_config_registry',
    'npm_config_update_notifier',
    'npm_config_userconfig',
  ],
  claude: ['HOME', 'LC_ALL', 'PATH', 'TMPDIR', 'USER'],
};

/** Variables each kind needs; written independently of `CHILD_CALLER_VARIABLES`. */
const NEEDS: Readonly<Record<CallerVariable, readonly ChildKind[]>> = {
  HOME: ['security', 'git', 'claude'],
  TMPDIR: ['npm', 'claude'],
  USER: ['claude'],
};

function envOf(result: ChildEnvResult): ChildEnvironment {
  assert.equal(result.ok, true, `expected success, got ${JSON.stringify(result)}`);
  if (!result.ok) throw new Error('unreachable');
  return result.env;
}

function sortedKeys(record: object): string[] {
  return Object.keys(record).sort();
}

/** A caller with `overrides` applied; a `null` override removes the key. */
function callerWith(overrides: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const caller: Record<string, unknown> = { ...CALLER };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete caller[key];
    else caller[key] = value;
  }
  return caller;
}

type Recording = { caller: Record<string, unknown>; log: string[] };

/** Wraps `target` in a proxy that records every trap it sees. */
function recording(target: Record<string, unknown>): Recording {
  const log: string[] = [];
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(t, p, r: unknown) {
      log.push(`get ${String(p)}`);
      return Reflect.get(t, p, r) as unknown;
    },
    has(t, p) {
      log.push(`has ${String(p)}`);
      return Reflect.has(t, p);
    },
    getOwnPropertyDescriptor(t, p) {
      log.push(`getOwnPropertyDescriptor ${String(p)}`);
      return Reflect.getOwnPropertyDescriptor(t, p);
    },
    ownKeys(t) {
      log.push('ownKeys');
      return Reflect.ownKeys(t);
    },
    getPrototypeOf(t) {
      log.push('getPrototypeOf');
      return Reflect.getPrototypeOf(t);
    },
    set(t, p, v: unknown, r: unknown) {
      log.push(`set ${String(p)}`);
      return Reflect.set(t, p, v, r);
    },
    defineProperty(t, p, d) {
      log.push(`defineProperty ${String(p)}`);
      return Reflect.defineProperty(t, p, d);
    },
    deleteProperty(t, p) {
      log.push(`deleteProperty ${String(p)}`);
      return Reflect.deleteProperty(t, p);
    },
    isExtensible(t) {
      log.push('isExtensible');
      return Reflect.isExtensible(t);
    },
    preventExtensions(t) {
      log.push('preventExtensions');
      return Reflect.preventExtensions(t);
    },
    setPrototypeOf(t, v) {
      log.push('setPrototypeOf');
      return Reflect.setPrototypeOf(t, v);
    },
  };
  return { caller: new Proxy(target, handler), log };
}

/** Defines an accessor whose getter counts calls and throws if invoked. */
function defineTrapGetter(target: object, name: string, calls: { count: number }): void {
  Object.defineProperty(target, name, {
    enumerable: true,
    configurable: true,
    get() {
      calls.count += 1;
      throw new Error(`getter invoked: ${name}`);
    },
  });
}

/** Synthetic canaries: every value is a unique marker, never a real value. */
const CANARY_PATH = '/usr/bin:/bin:/opt/tools/bin:/canary/bin';
const CANARIES: Readonly<Record<string, string>> = {
  PATH: CANARY_PATH,
  OPENAI_API_KEY: 'CANARY-OPENAI',
  ANTHROPIC_API_KEY: 'CANARY-ANTHROPIC',
  ANTHROPIC_BASE_URL: 'CANARY-ANTHROPIC-BASE-URL',
  CLAUDE_CODE_USE_BEDROCK: 'CANARY-BEDROCK',
  GITHUB_TOKEN: 'CANARY-GITHUB-TOKEN',
  GH_TOKEN: 'CANARY-GH-TOKEN',
  QUALITY_VERDICT_GITHUB_TOKEN: 'CANARY-QUALITY-VERDICT',
  README_HEALTH_PUBLISH_TOKEN: 'CANARY-README-HEALTH',
  NODE_OPTIONS: 'CANARY-NODE-OPTIONS',
  npm_config_registry: 'CANARY-NPM-REGISTRY',
  NPM_CONFIG_USERCONFIG: 'CANARY-NPM-USERCONFIG',
  npm_config_cache: 'CANARY-NPM-CACHE',
  SSH_AUTH_SOCK: 'CANARY-SSH-AUTH-SOCK',
  GIT_DIR: 'CANARY-GIT-DIR',
  GIT_CONFIG_GLOBAL: 'CANARY-GIT-CONFIG-GLOBAL',
  GIT_TERMINAL_PROMPT: 'CANARY-GIT-TERMINAL-PROMPT',
  LC_ALL: 'en_US.UTF-8',
  LANG: 'CANARY-LANG',
  SHELL: 'CANARY-SHELL',
  EDITOR: 'CANARY-EDITOR',
  INIT_CWD: 'CANARY-INIT-CWD',
  home: 'CANARY-lowercase-home',
  path: 'CANARY-lowercase-path',
};

const VALID_RUN_DIRS = [
  RUN,
  '/a',
  `/a b/${U_UMLAUT}`,
  '/.hidden/run',
  '/a/...',
  '/a/..b/.c',
  `${OPERATOR_HOME}/.state/runs/t1/r`,
] as const;

const INVALID_RUN_DIRS: readonly unknown[] = [
  '',
  'state/runs/t1',
  './state',
  '/',
  '//',
  '/state/',
  `${RUN}/`,
  '//a',
  '/a//b',
  '/a/./b',
  '/a/../b',
  '/.',
  '/..',
  '/a/.',
  '/a/..',
  '/a:b',
  `/a${NUL}b`,
  undefined,
  null,
  42,
  ['/a'],
];

test('exported lists and the npm script list are frozen', () => {
  assert.deepEqual([...CHILD_KINDS], ['security', 'git', 'npm', 'claude']);
  assert.deepEqual([...CALLER_VARIABLES], ['HOME', 'TMPDIR', 'USER']);
  assert.deepEqual(
    [...CHILD_ENV_REFUSALS],
    ['caller_variable_missing', 'caller_variable_invalid', 'run_dir_invalid'],
  );
  assert.equal(SYSTEM_PATH_SUFFIX, '/usr/bin:/bin');
  assert.equal(NPM_REGISTRY, 'https://registry.npmjs.org/');
  for (const value of [
    CHILD_KINDS,
    CALLER_VARIABLES,
    CHILD_ENV_REFUSALS,
    CHILD_CALLER_VARIABLES,
    NPM_SCRIPT_ENV,
    NPM_SCRIPT_ENV.names,
    NPM_SCRIPT_ENV.prefixes,
    ...CHILD_KINDS.map((kind) => CHILD_CALLER_VARIABLES[kind]),
  ]) {
    assert.ok(Object.isFrozen(value));
  }
  for (const kind of CHILD_KINDS) {
    assert.deepEqual(
      [...CHILD_CALLER_VARIABLES[kind]].sort(),
      CALLER_VARIABLES.filter((name) => NEEDS[name].includes(kind)).sort(),
    );
  }
});

test('each child environment equals its section 6 row exactly', () => {
  for (const kind of CHILD_KINDS) {
    const result = buildChildEnvironment(kind, CALLER, RUN);
    assert.ok(Object.isFrozen(result));
    const env = envOf(result);
    assert.ok(Object.isFrozen(env));
    assert.deepEqual(env, expectedFor(kind));
    assert.deepEqual(sortedKeys(env), [...EXPECTED_KEYS[kind]].sort());
    assert.deepEqual(sortedKeys(result), ['env', 'ok']);
    for (const value of Object.values(env)) assert.equal(typeof value, 'string');
  }
});

test('constructed PATH values are exact and security has none', () => {
  const paths: Record<string, string | undefined> = {};
  for (const kind of CHILD_KINDS) {
    paths[kind] = envOf(buildChildEnvironment(kind, CALLER, RUN)).PATH;
  }
  assert.deepEqual(paths, {
    security: undefined,
    git: `${RUN}/bin/git:/usr/bin:/bin`,
    npm: `${RUN}/bin/npm:/usr/bin:/bin`,
    claude: `${RUN}/bin/claude:/usr/bin:/bin`,
  });
  const securityEnv = envOf(buildChildEnvironment('security', CALLER, RUN));
  assert.equal(Object.hasOwn(securityEnv, 'PATH'), false);
});

test('no synthetic caller canary reaches any child', () => {
  const caller = { ...CANARIES, ...CALLER };
  for (const kind of CHILD_KINDS) {
    const env = envOf(buildChildEnvironment(kind, caller, RUN));
    assert.deepEqual(env, expectedFor(kind));
    for (const [key, value] of Object.entries(env)) {
      assert.ok(!value.includes('CANARY'), `${kind}.${key} carries a canary`);
      assert.ok(!value.includes('/canary/bin'), `${kind}.${key} carries the canary directory`);
      assert.ok(!value.includes('/opt/tools/bin'), `${kind}.${key} carries a caller directory`);
      assert.notEqual(value, CANARY_PATH);
    }
    if (Object.hasOwn(env, 'LC_ALL')) assert.equal(env.LC_ALL, 'C');
    for (const key of Object.keys(env)) {
      assert.ok(!['home', 'path'].includes(key), `${kind} has a lowercase caller key ${key}`);
    }
  }
});

test('only the required own properties of the selected child are read, by descriptor', () => {
  for (const kind of CHILD_KINDS) {
    const getterCalls = { count: 0 };
    const target: Record<string, unknown> = { ...CALLER };
    for (const name of Object.keys(CANARIES)) defineTrapGetter(target, name, getterCalls);
    const { caller, log } = recording(target);

    const env = envOf(buildChildEnvironment(kind, caller, RUN));

    assert.deepEqual(env, expectedFor(kind));
    assert.deepEqual(
      log,
      CHILD_CALLER_VARIABLES[kind].map((name) => `getOwnPropertyDescriptor ${name}`),
    );
    assert.equal(getterCalls.count, 0);
  }
});

test('the run directory is checked before any caller read', () => {
  for (const kind of CHILD_KINDS) {
    const { caller, log } = recording({});
    assert.deepEqual(buildChildEnvironment(kind, caller, '/a/../b'), {
      ok: false,
      code: 'run_dir_invalid',
      variable: null,
    });
    assert.deepEqual(log, []);
  }
});

test('reading stops at the first refusal', () => {
  const { caller, log } = recording(callerWith({ HOME: null, TMPDIR: '', USER: '' }));
  assert.deepEqual(buildChildEnvironment('claude', caller, RUN), {
    ok: false,
    code: 'caller_variable_missing',
    variable: 'HOME',
  });
  assert.deepEqual(log, ['getOwnPropertyDescriptor HOME']);

  const second = recording(callerWith({ TMPDIR: 'relative', USER: '' }));
  assert.deepEqual(buildChildEnvironment('claude', second.caller, RUN), {
    ok: false,
    code: 'caller_variable_invalid',
    variable: 'TMPDIR',
  });
  assert.deepEqual(second.log, [
    'getOwnPropertyDescriptor HOME',
    'getOwnPropertyDescriptor TMPDIR',
  ]);
});

type Boundary = Readonly<{
  label: string;
  caller: () => Record<string, unknown>;
  code: 'caller_variable_missing' | 'caller_variable_invalid';
}>;

/** Missing and invalid forms of one variable; `extra` adds variable-specific cases. */
function boundaries(name: CallerVariable, extra: readonly Boundary[]): Boundary[] {
  return [
    {
      label: 'absent',
      caller: () => callerWith({ [name]: null }),
      code: 'caller_variable_missing',
    },
    {
      label: 'inherited through the prototype',
      caller: () => {
        const proto = Object.freeze({ [name]: name === 'USER' ? OPERATOR_USER : '/inherited' });
        const caller = Object.create(proto) as Record<string, unknown>;
        for (const other of CALLER_VARIABLES) {
          if (other !== name) caller[other] = CALLER[other];
        }
        return caller;
      },
      code: 'caller_variable_missing',
    },
    {
      label: 'empty',
      caller: () => callerWith({ [name]: '' }),
      code: 'caller_variable_invalid',
    },
    {
      label: 'NUL inside',
      caller: () => callerWith({ [name]: `/x${NUL}y` }),
      code: 'caller_variable_invalid',
    },
    {
      label: 'a number',
      caller: () => callerWith({ [name]: 42 }),
      code: 'caller_variable_invalid',
    },
    {
      label: 'an own undefined value',
      caller: () => callerWith({ [name]: undefined }),
      code: 'caller_variable_invalid',
    },
    {
      label: 'a String object',
      caller: () => callerWith({ [name]: new String('/Users/op') }),
      code: 'caller_variable_invalid',
    },
    ...extra,
  ];
}

/** Relative forms, invalid for `HOME` and `TMPDIR` only. */
function relativePathCases(name: CallerVariable): Boundary[] {
  return [
    {
      label: 'relative',
      caller: () => callerWith({ [name]: 'Users/op' }),
      code: 'caller_variable_invalid',
    },
    {
      label: 'dot-relative',
      caller: () => callerWith({ [name]: './tmp' }),
      code: 'caller_variable_invalid',
    },
  ];
}

for (const name of CALLER_VARIABLES) {
  test(`${name} boundaries refuse only the children that need it`, () => {
    const cases = boundaries(name, name === 'USER' ? [] : relativePathCases(name));
    for (const boundary of cases) {
      for (const kind of CHILD_KINDS) {
        const result = buildChildEnvironment(kind, boundary.caller(), RUN);
        if (NEEDS[name].includes(kind)) {
          assert.deepEqual(
            result,
            { ok: false, code: boundary.code, variable: name },
            `${name} ${boundary.label} for ${kind}`,
          );
          assert.ok(Object.isFrozen(result));
        } else {
          assert.deepEqual(
            envOf(result),
            expectedFor(kind),
            `${name} ${boundary.label} for ${kind}`,
          );
        }
      }
    }
  });

  test(`an accessor ${name} is invalid and its getter is never invoked`, () => {
    const calls = { count: 0 };
    const caller = callerWith({ [name]: null });
    defineTrapGetter(caller, name, calls);
    for (const kind of NEEDS[name]) {
      assert.deepEqual(buildChildEnvironment(kind, caller, RUN), {
        ok: false,
        code: 'caller_variable_invalid',
        variable: name,
      });
    }
    for (const kind of CHILD_KINDS.filter((k) => !NEEDS[name].includes(k))) {
      assert.deepEqual(envOf(buildChildEnvironment(kind, caller, RUN)), expectedFor(kind));
    }
    assert.equal(calls.count, 0);

    const setterOnly = callerWith({ [name]: null });
    Object.defineProperty(setterOnly, name, { enumerable: true, set: () => undefined });
    for (const kind of NEEDS[name]) {
      assert.deepEqual(buildChildEnvironment(kind, setterOnly, RUN), {
        ok: false,
        code: 'caller_variable_invalid',
        variable: name,
      });
    }
  });
}

test('HOME and TMPDIR values are copied verbatim, TMPDIR trailing slash included', () => {
  const home = `/Users/o p/${U_UMLAUT}`;
  const caller = callerWith({ HOME: home, TMPDIR: '/tmp', USER: `o p${U_UMLAUT}` });
  assert.equal(envOf(buildChildEnvironment('security', caller, RUN)).HOME, home);
  assert.equal(envOf(buildChildEnvironment('git', caller, RUN)).HOME, home);
  assert.equal(envOf(buildChildEnvironment('npm', caller, RUN)).TMPDIR, '/tmp');
  assert.deepEqual(envOf(buildChildEnvironment('claude', caller, RUN)), {
    HOME: home,
    TMPDIR: '/tmp',
    USER: `o p${U_UMLAUT}`,
    PATH: `${RUN}/bin/claude:/usr/bin:/bin`,
    LC_ALL: 'C',
  });
  assert.equal(OPERATOR_TMPDIR, '/var/folders/ab/T/');
  assert.equal(envOf(buildChildEnvironment('npm', CALLER, RUN)).TMPDIR, OPERATOR_TMPDIR);
  assert.equal(envOf(buildChildEnvironment('claude', CALLER, RUN)).TMPDIR, OPERATOR_TMPDIR);
});

test('USER and TMPDIR appear only in their rows', () => {
  for (const kind of CHILD_KINDS) {
    const env = envOf(buildChildEnvironment(kind, CALLER, RUN));
    assert.equal(Object.hasOwn(env, 'USER'), kind === 'claude', `USER in ${kind}`);
    assert.equal(Object.hasOwn(env, 'TMPDIR'), NEEDS.TMPDIR.includes(kind), `TMPDIR in ${kind}`);
    assert.equal(Object.hasOwn(env, 'HOME'), true, `HOME in ${kind}`);
  }
});

test('npm never receives the operator HOME, even with the run under it', () => {
  const run = `${OPERATOR_HOME}/.state/runs/t1/20261130T000000Z-0123abcd`;
  const env = envOf(buildChildEnvironment('npm', CALLER, run));
  assert.deepEqual(env, expectedFor('npm', run));
  assert.equal(env.HOME, `${run}/npm/home`);
  for (const value of Object.values(env)) assert.notEqual(value, OPERATOR_HOME);
  // A missing operator HOME does not affect npm.
  assert.deepEqual(
    envOf(buildChildEnvironment('npm', callerWith({ HOME: null }), RUN)),
    expectedFor('npm'),
  );
});

/** Matches `npm_config_*` and `NPM_CONFIG_*` in any case. */
function isNpmConfigName(key: string): boolean {
  return key.toLowerCase().startsWith('npm_config_');
}

test('npm_config keys exist only in npm, as exactly the seven constants', () => {
  const constants = [
    'npm_config_audit',
    'npm_config_cache',
    'npm_config_fund',
    'npm_config_globalconfig',
    'npm_config_registry',
    'npm_config_update_notifier',
    'npm_config_userconfig',
  ];
  for (const kind of CHILD_KINDS) {
    const env = envOf(buildChildEnvironment(kind, { ...CANARIES, ...CALLER }, RUN));
    const npmKeys = Object.keys(env).filter(isNpmConfigName);
    assert.deepEqual(npmKeys.sort(), kind === 'npm' ? constants : []);
  }
});

test('the npm script list is separate from every direct environment', () => {
  const names: readonly string[] = NPM_SCRIPT_ENV.names;
  const prefixes: readonly string[] = NPM_SCRIPT_ENV.prefixes;
  assert.equal(new Set(names).size, names.length);
  assert.ok(!names.includes('EDITOR'));
  assert.ok(!names.includes('NODE_OPTIONS'));
  for (const kind of CHILD_KINDS) {
    const env = envOf(buildChildEnvironment(kind, CALLER, RUN));
    assert.notEqual(env, NPM_SCRIPT_ENV);
    for (const key of Object.keys(env)) {
      assert.ok(!names.includes(key), `${kind} holds npm-created ${key}`);
      for (const prefix of prefixes) {
        assert.ok(!key.startsWith(prefix), `${kind} holds npm-created prefix ${prefix}`);
      }
    }
  }
});

test('run directory boundaries apply to every kind', () => {
  for (const runDir of INVALID_RUN_DIRS) {
    assert.equal(isValidRunDir(runDir), false, JSON.stringify(runDir));
    for (const kind of CHILD_KINDS) {
      const result = buildChildEnvironment(kind, CALLER, runDir as string);
      assert.deepEqual(
        result,
        { ok: false, code: 'run_dir_invalid', variable: null },
        `${kind} ${JSON.stringify(runDir)}`,
      );
      assert.ok(Object.isFrozen(result));
    }
  }
  // An invalid run directory wins over a missing variable.
  assert.deepEqual(buildChildEnvironment('claude', {}, '/a/'), {
    ok: false,
    code: 'run_dir_invalid',
    variable: null,
  });
});

test('valid run directories, spaces and non-ASCII included, are kept verbatim', () => {
  for (const runDir of VALID_RUN_DIRS) {
    assert.equal(isValidRunDir(runDir), true, runDir);
    for (const kind of CHILD_KINDS) {
      const env = envOf(buildChildEnvironment(kind, CALLER, runDir));
      assert.deepEqual(env, expectedFor(kind, runDir));
    }
  }
});

test('refusals carry only a fixed code and a variable name', () => {
  const homeMarker = 'relative-HOME-MARKER';
  const tmpMarker = 'relative-TMPDIR-MARKER';
  const userMarker = `USER-MARKER${NUL}`;
  const runMarker = '/RUN-MARKER:dir';
  const caller = { ...CANARIES, HOME: homeMarker, TMPDIR: tmpMarker, USER: userMarker };
  const refusals: ChildEnvResult[] = [];
  for (const kind of CHILD_KINDS) {
    refusals.push(buildChildEnvironment(kind, caller, RUN));
    refusals.push(buildChildEnvironment(kind, caller, runMarker));
    refusals.push(buildChildEnvironment(kind, callerWith({ USER: userMarker }), RUN));
  }
  const markers = [homeMarker, tmpMarker, 'USER-MARKER', 'RUN-MARKER', RUN];
  markers.push(...Object.values(CANARIES));
  let refused = 0;
  for (const result of refusals) {
    if (result.ok) continue;
    refused += 1;
    assert.deepEqual(sortedKeys(result), ['code', 'ok', 'variable']);
    assert.ok((CHILD_ENV_REFUSALS as readonly string[]).includes(result.code));
    assert.ok(result.variable === null || CALLER_VARIABLES.includes(result.variable));
    const text = JSON.stringify(result);
    for (const marker of markers) assert.ok(!text.includes(marker), `${text} leaks ${marker}`);
  }
  // Every kind refuses the bad caller and the bad run directory; only claude
  // refuses the USER-only case.
  assert.equal(refused, CHILD_KINDS.length * 2 + 1);
});

test('unknown kinds and non-object callers are programming errors', () => {
  for (const kind of ['ssh', '', 'SECURITY', 'Git', '__proto__', 'toString', undefined, 1]) {
    assert.throws(() => buildChildEnvironment(kind as ChildKind, CALLER, RUN), {
      name: 'TypeError',
      message: 'child-env: unknown child kind',
    });
  }
  for (const value of [null, undefined, '/Users/op', 1]) {
    const caller = value as unknown as Record<string, unknown>;
    assert.throws(() => buildChildEnvironment('git', caller, RUN), {
      name: 'TypeError',
      message: 'child-env: caller must be an object',
    });
  }
});

test('results are independent and the caller is not modified', () => {
  const caller = Object.freeze({ ...CALLER });
  const first = buildChildEnvironment('npm', caller, RUN);
  const second = buildChildEnvironment('npm', caller, RUN);
  assert.notEqual(first, second);
  assert.deepEqual(first, second);
  assert.deepEqual(caller, CALLER);
  const env = envOf(first);
  assert.throws(() => {
    (env as Record<string, string>).PATH = '/x';
  }, TypeError);
});

test('the module source reads no process environment and imports nothing', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'orchestrator', 'child-env.ts'), 'utf8');
  const processEnv = ['process', 'env'].join('.');
  assert.ok(!source.includes(processEnv));
  assert.doesNotMatch(source, /\bprocess\s*(\.\s*env\b|\[)/);
  assert.doesNotMatch(source, /\bglobalThis\b/);
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
});

test('the observed script-environment additions are frozen, disjoint and never direct', () => {
  const added = NPM_SCRIPT_ENV_ADDED;
  const lists: (readonly string[])[] = [
    added.npmConfig,
    added.npm,
    added.shell.darwin,
    added.shell.linux,
    added.platform.darwin,
    added.platform.linux,
  ];
  for (const value of [added, added.shell, added.platform, added.observed, ...lists]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.deepEqual(added.observed, { darwin: true, linux: false });
  // Sources are disjoint from each other and from the modeled npm list.
  const bySource = [
    added.npmConfig,
    added.npm,
    [...new Set([...added.shell.darwin, ...added.shell.linux])],
    [...new Set([...added.platform.darwin, ...added.platform.linux])],
    NPM_SCRIPT_ENV.names,
  ];
  const all = bySource.flat();
  assert.equal(new Set(all).size, all.length);
  // None of them is ever in a direct child environment.
  const caller = { HOME: '/Users/operator', TMPDIR: '/tmp/', USER: 'operator' };
  for (const kind of CHILD_KINDS) {
    const result = buildChildEnvironment(kind, caller, '/state/runs/task/run');
    assert.ok(result.ok);
    for (const name of all) {
      assert.ok(!Object.hasOwn(result.env, name), `${kind}: ${name}`);
    }
  }
});
