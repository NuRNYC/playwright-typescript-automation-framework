/**
 * Unit tests for the npm preflight checks (ADR-0014 section 6, section 13
 * "npm isolation" and "npm script environment" items). Every observation
 * comes from an in-memory `lstat` fake; a spy records every property read
 * on the probe set and every call on a decoy filesystem, proving that no
 * file is ever opened or read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as preflight from './npm-preflight.ts';
import {
  NPM_ENTRY_SUFFIX,
  NPM_PREFLIGHT_CAUSES,
  NPM_PREFLIGHT_CODES,
  ancestorNodeModulesPaths,
  checkNpmPreflight,
  npmBuiltinConfigPath,
  type NpmPreflightInput,
  type NpmPreflightResult,
  type PreflightLstat,
} from './npm-preflight.ts';

const NPM_ROOT = '/opt/op/node/lib/node_modules/npm';
const NPM_PATH = `${NPM_ROOT}/bin/npm-cli.js`;
const BUILTIN = `${NPM_ROOT}/npmrc`;
const WORKTREE = '/state/worktrees/t1/run-1';
const PROJECT = `${WORKTREE}/.npmrc`;
const ANCESTORS = [
  '/state/worktrees/t1/node_modules',
  '/state/worktrees/node_modules',
  '/state/node_modules',
  '/node_modules',
];

/** Everything a real filesystem could be asked; only `lstat` is ever allowed. */
interface Decoy {
  readonly calls: string[];
  readonly present: Map<string, unknown>;
  readonly failing: Set<string>;
  readonly lstat: PreflightLstat;
}

const FORBIDDEN_OPERATIONS = [
  'open',
  'openSync',
  'read',
  'readSync',
  'readFile',
  'readFileSync',
  'readlink',
  'realpath',
  'stat',
  'statSync',
  'access',
  'createReadStream',
] as const;

/** An `lstat` fake backed by a decoy whose read-like operations fail the test if called. */
function decoy(): Decoy {
  const calls: string[] = [];
  const present = new Map<string, unknown>();
  const failing = new Set<string>();
  const fs: Record<string, (path: string) => unknown> = {};
  for (const name of FORBIDDEN_OPERATIONS) {
    fs[name] = (path: string) => {
      calls.push(`${name} ${path}`);
      throw new Error(`forbidden operation ${name}`);
    };
  }
  fs.lstat = (path: string) => {
    calls.push(`lstat ${path}`);
    if (failing.has(path)) throw new Error('EACCES');
    return present.has(path) ? present.get(path) : undefined;
  };
  const lstat = fs.lstat as PreflightLstat;
  return { calls, present, failing, lstat };
}

/** Wraps the probe set so every property access is recorded. */
function spiedProbes(lstat: PreflightLstat): {
  probes: { lstat: PreflightLstat };
  reads: string[];
} {
  const reads: string[] = [];
  const target: { lstat: PreflightLstat } = { lstat };
  const probes = new Proxy(target, {
    get(t, p, r: unknown) {
      reads.push(`get ${String(p)}`);
      return Reflect.get(t, p, r) as unknown;
    },
    getOwnPropertyDescriptor(t, p) {
      reads.push(`descriptor ${String(p)}`);
      return Reflect.getOwnPropertyDescriptor(t, p);
    },
  });
  return { probes, reads };
}

function input(fake: Decoy, overrides: Readonly<Record<string, unknown>> = {}): NpmPreflightInput {
  return {
    npmPath: NPM_PATH,
    worktree: WORKTREE,
    probes: { lstat: fake.lstat },
    ...overrides,
  };
}

const ALL_PROBED = [BUILTIN, PROJECT, ...ANCESTORS].map((path) => `lstat ${path}`);

const FILE = Object.freeze({ kind: 'file' });
const PRESENT_KINDS: readonly [string, unknown][] = [
  ['regular file', FILE],
  ['symlink', { kind: 'symlink' }],
  ['dangling symlink', { kind: 'symlink', target: '/nowhere' }],
  ['directory', { kind: 'directory' }],
  ['other node', { kind: 'other' }],
  ['empty object', {}],
];

function assertRefusal(result: NpmPreflightResult, code: string, cause: string, label = ''): void {
  assert.deepEqual(result, { ok: false, code, cause }, label);
  assert.ok(Object.isFrozen(result), label);
}

test('codes, causes and the entry suffix are fixed and frozen', () => {
  assert.deepEqual(
    [...NPM_PREFLIGHT_CODES],
    ['npm_builtin_config_present', 'project_npmrc_present', 'npm_ancestor_bin_present'],
  );
  assert.deepEqual([...NPM_PREFLIGHT_CAUSES], ['present', 'unverifiable']);
  assert.equal(NPM_ENTRY_SUFFIX, '/bin/npm-cli.js');
  assert.ok(Object.isFrozen(NPM_PREFLIGHT_CODES));
  assert.ok(Object.isFrozen(NPM_PREFLIGHT_CAUSES));
  assert.deepEqual(Object.keys(preflight).sort(), [
    'NPM_ENTRY_SUFFIX',
    'NPM_PREFLIGHT_CAUSES',
    'NPM_PREFLIGHT_CODES',
    'ancestorNodeModulesPaths',
    'checkNpmPreflight',
    'npmBuiltinConfigPath',
  ]);
});

test('the built-in npmrc lives at the root of the approved npm package', () => {
  assert.equal(npmBuiltinConfigPath(NPM_PATH), BUILTIN);
  assert.equal(npmBuiltinConfigPath('/npm/bin/npm-cli.js'), '/npm/npmrc');
  for (const bad of [
    `${NPM_ROOT}/bin/npm`,
    `${NPM_ROOT}/bin/npx-cli.js`,
    `${NPM_ROOT}/lib/cli.js`,
    '/bin/npm-cli.js',
    'opt/npm/bin/npm-cli.js',
    `${NPM_ROOT}/../npm/bin/npm-cli.js`,
    `${NPM_ROOT}//bin/npm-cli.js`,
    `${NPM_PATH}/`,
    `/x${String.fromCharCode(0)}/bin/npm-cli.js`,
    '',
    undefined,
    42,
  ]) {
    assert.equal(npmBuiltinConfigPath(bad), undefined, String(bad));
  }
});

test('ancestor node_modules paths run from the parent up to /', () => {
  assert.deepEqual(ancestorNodeModulesPaths(WORKTREE), ANCESTORS);
  assert.deepEqual(ancestorNodeModulesPaths('/w'), ['/node_modules']);
  assert.deepEqual(ancestorNodeModulesPaths('/a/b'), ['/a/node_modules', '/node_modules']);
});

test('nothing present passes, with exactly one lstat per path and no other operation', () => {
  const fake = decoy();
  const { probes, reads } = spiedProbes(fake.lstat);
  const result = checkNpmPreflight(input(fake, { probes }));
  assert.deepEqual(result, { ok: true });
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(fake.calls, ALL_PROBED);
  // The probe set is read once, by descriptor; no getter, no other member.
  assert.deepEqual(reads, ['descriptor lstat']);
  // The worktree's own node_modules is not this check's concern.
  const own = decoy();
  own.present.set(`${WORKTREE}/node_modules`, { kind: 'directory' });
  assert.deepEqual(checkNpmPreflight(input(own)), { ok: true });
});

test('anything at the built-in npmrc blocks with npm_builtin_config_present, never opened', () => {
  for (const [label, observation] of PRESENT_KINDS) {
    const fake = decoy();
    fake.present.set(BUILTIN, observation);
    assertRefusal(checkNpmPreflight(input(fake)), 'npm_builtin_config_present', 'present', label);
    assert.deepEqual(fake.calls, [`lstat ${BUILTIN}`], label);
  }
});

test('anything at <worktree>/.npmrc, a symlink included, blocks with project_npmrc_present', () => {
  for (const [label, observation] of PRESENT_KINDS) {
    const fake = decoy();
    fake.present.set(PROJECT, observation);
    assertRefusal(checkNpmPreflight(input(fake)), 'project_npmrc_present', 'present', label);
    assert.deepEqual(fake.calls, [`lstat ${BUILTIN}`, `lstat ${PROJECT}`], label);
  }
});

test('node_modules in any ancestor of the worktree, / included, blocks with npm_ancestor_bin_present', () => {
  for (const [index, ancestor] of ANCESTORS.entries()) {
    for (const [label, observation] of PRESENT_KINDS) {
      const fake = decoy();
      fake.present.set(ancestor, observation);
      assertRefusal(
        checkNpmPreflight(input(fake)),
        'npm_ancestor_bin_present',
        'present',
        `${ancestor} ${label}`,
      );
      assert.deepEqual(fake.calls, ALL_PROBED.slice(0, 2 + index + 1));
    }
  }
});

test('a probe that throws or answers oddly fails closed with that check code, cause unverifiable', () => {
  const odd: unknown[] = [null, 'present', 1, true, Promise.resolve(FILE)];
  const stages: [string, string][] = [
    [BUILTIN, 'npm_builtin_config_present'],
    [PROJECT, 'project_npmrc_present'],
    ...ANCESTORS.map((path): [string, string] => [path, 'npm_ancestor_bin_present']),
  ];
  for (const [path, code] of stages) {
    const throwing = decoy();
    throwing.failing.add(path);
    assertRefusal(checkNpmPreflight(input(throwing)), code, 'unverifiable', `${path} throws`);
    for (const answer of odd) {
      const fake = decoy();
      fake.present.set(path, answer);
      assertRefusal(
        checkNpmPreflight(input(fake)),
        code,
        'unverifiable',
        `${path} ${String(answer)}`,
      );
    }
  }
});

test('an approved npm path of another form cannot locate the built-in file: unverifiable, no probe', () => {
  for (const npmPath of [`${NPM_ROOT}/bin/npm`, `${NPM_ROOT}/index.js`, 'npm', 42, null]) {
    const fake = decoy();
    assertRefusal(
      checkNpmPreflight(input(fake, { npmPath })),
      'npm_builtin_config_present',
      'unverifiable',
      String(npmPath),
    );
    assert.deepEqual(fake.calls, []);
  }
});

test('malformed input is a programming error with a fixed message, before any probe', () => {
  const fake = decoy();
  const accessor: Record<string, unknown> = { npmPath: NPM_PATH, probes: { lstat: fake.lstat } };
  Object.defineProperty(accessor, 'worktree', { enumerable: true, get: () => WORKTREE });
  const invalidInput: unknown[] = [
    null,
    'input',
    [],
    accessor,
    { npmPath: NPM_PATH, worktree: WORKTREE },
    { ...input(fake), skipBuiltinCheck: true },
    { ...input(fake), warnOnly: true },
    Object.assign(new (class Input {})(), input(fake)),
  ];
  for (const value of invalidInput) {
    assert.throws(() => checkNpmPreflight(value as NpmPreflightInput), {
      name: 'TypeError',
      message: 'npm-preflight: invalid input',
    });
  }
  for (const probes of [{}, { lstat: 'lstat' }, { lstat: fake.lstat, open: () => 0 }, null]) {
    assert.throws(() => checkNpmPreflight(input(fake, { probes })), {
      name: 'TypeError',
      message: 'npm-preflight: invalid probes',
    });
  }
  for (const worktree of ['/', '', 'state/w', '/state/w/', '/state/../w', '/a//b', 42]) {
    assert.throws(() => checkNpmPreflight(input(fake, { worktree })), {
      name: 'TypeError',
      message: 'npm-preflight: worktree must be a canonical absolute path',
    });
  }
  assert.deepEqual(fake.calls, []);
});

test('refusals carry only the fixed code and cause, never a path', () => {
  const worktree = '/MARKER/secret/w';
  const fake = decoy();
  fake.present.set('/MARKER/node_modules', FILE);
  const result = checkNpmPreflight(input(fake, { worktree }));
  assert.deepEqual(Object.keys(result).sort(), ['cause', 'code', 'ok']);
  const text = JSON.stringify(result);
  assert.ok(!text.includes('MARKER') && !text.includes('/'), text);
});

test('the module imports nothing, reads no environment and opens no file', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'orchestrator', 'npm-preflight.ts'),
    'utf8',
  );
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.ok(!source.includes(['process', 'env'].join('.')));
  assert.doesNotMatch(source, /\bprocess\s*(\.\s*[A-Za-z_$]|\[)/);
  assert.doesNotMatch(source, /\b(openSync|readFileSync|readSync|createReadStream)\b/);
});
