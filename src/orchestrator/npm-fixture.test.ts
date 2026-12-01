/**
 * Installed-npm fixture test (ADR-0014 section 13: "npm script environment"
 * and the "constructed PATH" fixture Cases A and B). This is the only test
 * that starts npm: offline, `npm run` only, nothing installed.
 *
 * - The approved npm is located without reading the caller's `PATH`: from
 *   the real path of the running Node (`<prefix>/bin/node`), npm is
 *   `<prefix>/lib/node_modules/npm/bin/npm-cli.js`.
 * - Everything else lives in one fresh temporary directory: a run directory
 *   with the per-run npm folder and tool directory, a fixture package, a
 *   synthetic operator home whose `.npmrc` holds canary credentials, a
 *   synthetic `TMPDIR`, a caller-tools directory of symlinks to the
 *   approved tools, a caller-only canary directory and a shadow directory
 *   whose marker executables only write a marker file.
 * - The npm child environment is built by the real `buildChildEnvironment`
 *   from a synthetic caller map holding canaries. No real `HOME`, real
 *   `~/.npmrc` or real credential is used.
 *
 * Start-up validation for Cases A and B runs the real lookup over the
 * synthetic caller `PATH`, with real file identities. Owner, mode, ACL and
 * digest are a compliant synthetic view: the real values depend on how Node
 * was installed (the CI tool cache is world-writable; Node has no ACL API)
 * and are covered by the fake-filesystem tests in `tool-policy.test.ts`.
 */
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import {
  NPM_SCRIPT_ENV,
  NPM_SCRIPT_ENV_ADDED,
  buildChildEnvironment,
  type ChildEnvironment,
} from './child-env.ts';
import { checkNpmPreflight } from './npm-preflight.ts';
import {
  createToolDirectories,
  planToolDirectories,
  validateToolsAtStartup,
  validateToolsBeforeChild,
  type StartupProbes,
  type StatObservation,
  type ToolDirFs,
  type ToolName,
  type ToolRecord,
} from './tool-policy.ts';

// ---------------------------------------------------------------------------
// The approved npm, located without the caller's PATH
// ---------------------------------------------------------------------------

interface InstalledNpm {
  readonly node: string;
  readonly prefix: string;
  readonly npmRoot: string;
  readonly npmCli: string;
  readonly version: string;
  /** The `node-gyp-bin` directory `@npmcli/run-script` puts on a script's PATH. */
  readonly nodeGypBin: string;
}

const PREREQUISITE =
  'prerequisite: this test needs the npm bundled with the running Node in the standard ' +
  'layout, <prefix>/bin/node and <prefix>/lib/node_modules/npm/bin/npm-cli.js; ' +
  'it never searches the caller PATH';

function locateInstalledNpm(): InstalledNpm {
  const node = realpathSync(process.execPath);
  if (basename(dirname(node)) !== 'bin') throw new Error(PREREQUISITE);
  const prefix = dirname(dirname(node));
  let npmCli: string;
  try {
    npmCli = realpathSync(`${prefix}/lib/node_modules/npm/bin/npm-cli.js`);
  } catch {
    throw new Error(PREREQUISITE);
  }
  if (!npmCli.endsWith('/bin/npm-cli.js')) throw new Error(PREREQUISITE);
  const npmRoot = dirname(dirname(npmCli));
  const manifest: unknown = JSON.parse(readFileSync(`${npmRoot}/package.json`, 'utf8'));
  const version =
    typeof manifest === 'object' && manifest !== null && 'version' in manifest
      ? manifest.version
      : undefined;
  if (typeof version !== 'string') throw new Error(PREREQUISITE);
  const nodeGypBin = `${npmRoot}/node_modules/@npmcli/run-script/lib/node-gyp-bin`;
  let gypBinIsDirectory = false;
  try {
    gypBinIsDirectory = statSync(nodeGypBin).isDirectory();
  } catch {
    // Reported below with the prerequisite message.
  }
  if (!gypBinIsDirectory) throw new Error(PREREQUISITE);
  return { node, prefix, npmRoot, npmCli, version, nodeGypBin };
}

// ---------------------------------------------------------------------------
// Fixture layout
// ---------------------------------------------------------------------------

interface Fixture {
  readonly npm: InstalledNpm;
  readonly token: string;
  readonly base: string;
  readonly runDir: string;
  readonly npmFolder: string;
  readonly pkg: string;
  readonly out: string;
  readonly operatorHome: string;
  readonly syntheticTmp: string;
  readonly callerTools: string;
  readonly canaryBin: string;
  readonly shadowBin: string;
  readonly markers: string;
  readonly canaries: readonly string[];
  readonly caller: Readonly<Record<string, string>>;
}

let fixture: Fixture | undefined;
let npmSpawns = 0;

function current(): Fixture {
  if (fixture === undefined) throw new Error('setup error: fixture not created');
  return fixture;
}

function mkdir700(path: string): void {
  mkdirSync(path, { mode: 0o700 });
  chmodSync(path, 0o700);
}

function quoteForSh(path: string): string {
  if (path.includes("'")) throw new Error('setup error: temporary path holds a quote');
  return `'${path}'`;
}

/** An executable that only writes `<markers>/<name>` when run. */
function writeMarkerExecutable(dir: string, name: string, markers: string): void {
  const path = `${dir}/${name}`;
  writeFileSync(path, `#!/bin/sh\n: > ${quoteForSh(`${markers}/${name}`)}\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
}

/**
 * Names whose values the recorder writes: the direct npm child names, the
 * npm-created names, and the source-scoped added names. Every
 * other name is recorded by name only, and fails the name check.
 */
const VALUE_NAMES: readonly string[] = [
  'HOME',
  'TMPDIR',
  'LC_ALL',
  'PATH',
  ...NPM_SCRIPT_ENV.names,
  ...NPM_SCRIPT_ENV_ADDED.npm,
  ...NPM_SCRIPT_ENV_ADDED.shell.darwin,
  ...NPM_SCRIPT_ENV_ADDED.shell.linux,
  ...NPM_SCRIPT_ENV_ADDED.platform.darwin,
  ...NPM_SCRIPT_ENV_ADDED.platform.linux,
];

const RECORDER = (token: string): string => `'use strict';
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const label = process.argv[2];
const env = process.env;
const names = Object.keys(env).sort();
const valueNames = new Set(${JSON.stringify(VALUE_NAMES)});
const values = {};
for (const name of names) {
  if (valueNames.has(name) || name.toLowerCase().startsWith('npm_config_')) values[name] = env[name];
}
const token = ${JSON.stringify(token)};
const canaryHits = names.filter((name) => String(env[name]).includes(token) || name.includes(token));
writeFileSync(join(__dirname, 'out', label + '.json'), JSON.stringify({ names, values, canaryHits }));
`;

before(() => {
  const npm = locateInstalledNpm();
  const token = `ocanary${randomBytes(8).toString('hex')}`;
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-npm-fixture-')));
  chmodSync(base, 0o700);
  const runDir = `${base}/run`;
  const npmFolder = `${runDir}/npm`;
  const pkg = `${base}/pkg`;
  const out = `${pkg}/out`;
  const operatorHome = `${base}/operator-home-${token}`;
  const syntheticTmp = `${base}/tmp`;
  const callerTools = `${base}/caller-tools`;
  const canaryBin = `${base}/canary-bin`;
  const shadowBin = `${base}/shadow-bin`;
  const markers = `${base}/markers`;

  for (const dir of [runDir, npmFolder, `${npmFolder}/home`, `${npmFolder}/cache`]) mkdir700(dir);
  for (const file of ['userconfig', 'globalconfig']) {
    writeFileSync(`${npmFolder}/${file}`, '', { mode: 0o600 });
    chmodSync(`${npmFolder}/${file}`, 0o600);
  }

  for (const dir of [
    pkg,
    out,
    operatorHome,
    syntheticTmp,
    callerTools,
    canaryBin,
    shadowBin,
    markers,
  ]) {
    mkdir700(dir);
  }
  writeFileSync(
    `${pkg}/package.json`,
    `${JSON.stringify(
      {
        name: 'orchestrator-npm-fixture',
        version: '1.0.0',
        private: true,
        scripts: {
          record: 'node recorder.cjs outer && npm run nested',
          nested: 'node recorder.cjs nested',
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(`${pkg}/recorder.cjs`, RECORDER(token));

  const canaries = [
    `sk-${token}-openai`,
    `ghp_${token}github`,
    `--title=${token}-node-options`,
    `https://${token}.invalid/`,
    `${token}-scoped-authtoken`,
    `${token}-authtoken`,
    `${token}-proxy-password`,
    `fixture-operator-${token}`,
    operatorHome,
  ];
  writeFileSync(
    `${operatorHome}/.npmrc`,
    [
      `//registry.npmjs.org/:_authToken=${token}-scoped-authtoken`,
      `_authToken=${token}-authtoken`,
      `https-proxy=http://fixture:${token}-proxy-password@proxy.invalid:9/`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  symlinkSync(npm.node, `${callerTools}/node`);
  symlinkSync(npm.npmCli, `${callerTools}/npm`);
  for (const name of ['sh', 'env', 'tsc']) writeMarkerExecutable(canaryBin, name, markers);
  writeMarkerExecutable(shadowBin, 'npm', markers);

  const caller: Record<string, string> = {
    HOME: operatorHome,
    TMPDIR: syntheticTmp,
    USER: `fixture-operator-${token}`,
    PATH: [callerTools, '/usr/bin', '/bin', canaryBin].join(':'),
    OPENAI_API_KEY: `sk-${token}-openai`,
    GITHUB_TOKEN: `ghp_${token}github`,
    NODE_OPTIONS: `--title=${token}-node-options`,
    NPM_CONFIG_USERCONFIG: `${operatorHome}/.npmrc`,
    npm_config_registry: `https://${token}.invalid/`,
  };

  fixture = {
    npm,
    token,
    base,
    runDir,
    npmFolder,
    pkg,
    out,
    operatorHome,
    syntheticTmp,
    callerTools,
    canaryBin,
    shadowBin,
    markers,
    canaries,
    caller,
  };
});

after(() => {
  if (fixture !== undefined) rmSync(fixture.base, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function realLstat(path: string): StatObservation | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    return {
      kind: stats.isSymbolicLink()
        ? 'symlink'
        : stats.isFile()
          ? 'file'
          : stats.isDirectory()
            ? 'directory'
            : 'other',
      uid: Number(stats.uid),
      mode: Number(stats.mode & 0o7777n),
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
    };
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Real `execvp`-style lookup over a supplied PATH value; resolves every symlink. */
function realLookup(callerPath: string, tool: string): string | undefined {
  for (const dir of callerPath.split(':')) {
    if (!dir.startsWith('/')) throw new Error('relative PATH entry');
    const candidate = `${dir}/${tool}`;
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    return realpathSync(candidate);
  }
  return undefined;
}

const SYNTHETIC_DIGEST = 'e'.repeat(64);

function operatorUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('prerequisite: a POSIX process uid is required');
  return uid;
}

/**
 * A compliant owner/mode view over the approved tools: root-owned `0755`
 * chain directories and operator-owned `0755` files, with the files' real
 * kind and identity. Any other path is reported absent.
 */
function compliantLstat(
  approved: readonly string[],
): (path: string) => StatObservation | undefined {
  const chains = new Set<string>();
  for (const path of approved) {
    const segments = path.slice(1).split('/');
    chains.add('/');
    for (let i = 1; i < segments.length; i += 1) chains.add(`/${segments.slice(0, i).join('/')}`);
  }
  return (path) => {
    if (approved.includes(path)) {
      const real = realLstat(path);
      return real === undefined ? undefined : { ...real, uid: operatorUid(), mode: 0o755 };
    }
    if (chains.has(path)) {
      return {
        kind: 'directory',
        uid: 0,
        mode: 0o755,
        dev: 1n,
        ino: 1n,
        size: 0n,
        mtimeNs: 0n,
        ctimeNs: 0n,
      };
    }
    return undefined;
  };
}

function startupProbes(f: Fixture): StartupProbes {
  return {
    lstat: compliantLstat([f.npm.node, f.npm.npmCli]),
    acl: () => 'none',
    sha256: () => SYNTHETIC_DIGEST,
    lookup: (callerPath: string, tool: ToolName) => realLookup(callerPath, tool),
  };
}

function approvals(f: Fixture): { tool: ToolName; path: string; sha256: string }[] {
  return [
    { tool: 'node', path: f.npm.node, sha256: SYNTHETIC_DIGEST },
    { tool: 'npm', path: f.npm.npmCli, sha256: SYNTHETIC_DIGEST },
  ];
}

function forbiddenRoots(f: Fixture): string[] {
  return [f.pkg, f.runDir, `${f.base}/vault`];
}

const realToolDirFs: ToolDirFs = {
  lstat: realLstat,
  mkdir: (path, mode) => {
    try {
      mkdirSync(path, { mode });
      return 'created';
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return 'exists';
      throw error;
    }
  },
  chmod: (path, mode) => {
    chmodSync(path, mode);
  },
  symlink: (target, path) => {
    symlinkSync(target, path);
  },
  readlink: (path) => readlinkSync(path),
  readdir: (path) => readdirSync(path),
};

// ---------------------------------------------------------------------------
// Recording helpers
// ---------------------------------------------------------------------------

interface Recorded {
  readonly names: readonly string[];
  readonly values: Readonly<Record<string, string>>;
  readonly canaryHits: readonly string[];
}

interface Observation {
  readonly env: ChildEnvironment;
  readonly outer: Recorded;
  readonly nested: Recorded;
  readonly stdout: string;
  readonly stderr: string;
}

let observation: Observation | undefined;

function observed(): Observation {
  if (observation === undefined) throw new Error('setup error: npm did not run');
  return observation;
}

function readRecorded(f: Fixture, label: string): Recorded {
  return JSON.parse(readFileSync(`${f.out}/${label}.json`, 'utf8')) as Recorded;
}

/** Every regular file below `dir`, depth first. */
function filesBelow(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = `${dir}/${name}`;
    if (lstatSync(path).isDirectory()) files.push(...filesBelow(path));
    else files.push(path);
  }
  return files;
}

/** `<d>/node_modules/.bin` for `dir` and every ancestor up to `/`, in npm's order. */
function binChain(dir: string): string[] {
  const chain: string[] = [];
  for (let current = dir; ; current = dirname(current)) {
    chain.push(current === '/' ? '/node_modules/.bin' : `${current}/node_modules/.bin`);
    if (current === '/') return chain;
  }
}

function isNpmCreated(name: string): boolean {
  const names: readonly string[] = NPM_SCRIPT_ENV.names;
  return names.includes(name) || NPM_SCRIPT_ENV.prefixes.some((prefix) => name.startsWith(prefix));
}

function isNpmConfigName(name: string): boolean {
  return name.toLowerCase().startsWith('npm_config_');
}

/** The platform keys `NPM_SCRIPT_ENV_ADDED` scopes names by. */
type ScopedPlatform = keyof typeof NPM_SCRIPT_ENV_ADDED.observed;

function scopedPlatform(): ScopedPlatform {
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`prerequisite: the npm fixture runs on darwin or linux, not ${platform}`);
  }
  return platform;
}

/**
 * Names outside the direct-child, npm-created and `npm_config_*` lists that
 * the running platform's scripts may hold (ADR-0014 section 6, parts 2 and
 * 4): npm's `EDITOR` default, then the shell's and the platform's names for
 * this platform only. On an observed platform each must be present; on a
 * provisional one (Linux, until CI observes it) any subset is accepted, and
 * every other name still fails.
 */
function addedNames(platform: ScopedPlatform): readonly string[] {
  return [
    ...NPM_SCRIPT_ENV_ADDED.npm,
    ...NPM_SCRIPT_ENV_ADDED.shell[platform],
    ...NPM_SCRIPT_ENV_ADDED.platform[platform],
  ];
}

function scrub(f: Fixture, text: string): string {
  return text
    .split(f.base)
    .join('<tmp>')
    .split(realpathSync(tmpdir()))
    .join('<os-tmpdir>')
    .split(f.npm.prefix)
    .join('<node-prefix>');
}

function expectedNpmConfig(f: Fixture): Record<string, string> {
  const { npm, npmFolder } = f;
  return {
    // Direct constants (section 6).
    npm_config_userconfig: `${npmFolder}/userconfig`,
    npm_config_globalconfig: `${npmFolder}/globalconfig`,
    npm_config_cache: `${npmFolder}/cache`,
    npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
    // npm-created, listed in NPM_SCRIPT_ENV: npm's own paths and version.
    npm_config_node_gyp: `${npm.npmRoot}/node_modules/node-gyp/bin/node-gyp.js`,
    npm_config_global_prefix: npm.prefix,
    npm_config_local_prefix: f.pkg,
    npm_config_npm_version: npm.version,
    // NPM_SCRIPT_ENV_ADDED.npmConfig (section 6 part 2): a per-run path,
    // npm's own prefix and constants.
    npm_config_allow_scripts: '',
    npm_config_init_module: `${npmFolder}/home/.npm-init.js`,
    npm_config_noproxy: '',
    npm_config_prefix: npm.prefix,
    npm_config_user_agent: `npm/${npm.version} node/${process.version} ${process.platform} ${process.arch} workspaces/false`,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('the approved npm is located from the running Node, never from the caller PATH', (t: TestContext) => {
  const f = current();
  assert.equal(f.npm.npmCli, `${f.npm.npmRoot}/bin/npm-cli.js`);
  assert.equal(statSync(f.npm.npmCli).isFile(), true);
  assert.match(f.npm.version, /^\d+\.\d+\.\d+/);
  t.diagnostic(
    `npm ${f.npm.version}, node ${process.version}, ${process.platform} ${process.arch}`,
  );
});

test('Case A: a fake npm placed first in the caller PATH is refused at the lookup check before npm starts', () => {
  const f = current();
  const callerPath = [f.shadowBin, f.callerTools, '/usr/bin', '/bin'].join(':');
  // The lookup really resolves to the fake.
  assert.equal(realLookup(callerPath, 'npm'), realpathSync(`${f.shadowBin}/npm`));
  const result = validateToolsAtStartup({
    tools: ['node', 'npm'],
    approvals: approvals(f),
    operatorUid: operatorUid(),
    forbiddenRoots: forbiddenRoots(f),
    callerPath,
    probes: startupProbes(f),
  });
  assert.deepEqual(result, {
    ok: false,
    code: 'tool_path_not_approved',
    tool: 'npm',
    check: 'lookup_mismatch',
  });
  assert.equal(npmSpawns, 0);
  assert.equal(existsSync(`${f.markers}/npm`), false);
  assert.deepEqual(readdirSync(f.markers), []);
  assert.equal(existsSync(`${f.runDir}/bin`), false);
});

test('Case B: start-up succeeds, the tool directory and environment are exact, and npm runs the fixture', () => {
  const f = current();

  // The canary directory follows the tool entries and holds no approved
  // tool name, so the start-up lookup is unaffected.
  const startup = validateToolsAtStartup({
    tools: ['node', 'npm'],
    approvals: approvals(f),
    operatorUid: operatorUid(),
    forbiddenRoots: forbiddenRoots(f),
    callerPath: f.caller.PATH ?? '',
    probes: startupProbes(f),
  });
  assert.equal(startup.ok, true, JSON.stringify(startup));
  if (!startup.ok) return;
  const record: ToolRecord = startup.record;

  // Per-run tool directory: exactly <run>/bin/npm/{node,npm}.
  const planned = planToolDirectories({ record, runDir: f.runDir, kinds: ['npm'] });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  if (!planned.ok) return;
  assert.deepEqual(createToolDirectories(realToolDirFs, planned.plan), { ok: true });
  assert.deepEqual(readdirSync(`${f.runDir}/bin`), ['npm']);
  assert.deepEqual(readdirSync(`${f.runDir}/bin/npm`).sort(), ['node', 'npm']);
  assert.equal(readlinkSync(`${f.runDir}/bin/npm/node`), f.npm.node);
  assert.equal(readlinkSync(`${f.runDir}/bin/npm/npm`), f.npm.npmCli);

  // The direct npm child environment, from the real builder.
  const built = buildChildEnvironment('npm', f.caller, f.runDir);
  assert.equal(built.ok, true, JSON.stringify(built));
  if (!built.ok) return;
  const env: ChildEnvironment = built.env;
  assert.deepEqual(
    { ...env },
    {
      TMPDIR: f.syntheticTmp,
      PATH: `${f.runDir}/bin/npm:/usr/bin:/bin`,
      LC_ALL: 'C',
      HOME: `${f.npmFolder}/home`,
      npm_config_userconfig: `${f.npmFolder}/userconfig`,
      npm_config_globalconfig: `${f.npmFolder}/globalconfig`,
      npm_config_cache: `${f.npmFolder}/cache`,
      npm_config_registry: 'https://registry.npmjs.org/',
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
      npm_config_audit: 'false',
    },
  );
  for (const value of Object.values(env)) {
    assert.ok(!value.includes(f.token), 'the direct npm environment carries a canary');
  }

  // Before npm starts: no node_modules in any ancestor of the fixture, no
  // built-in npmrc, no project .npmrc. A refusal here is a setup error.
  const preflight = checkNpmPreflight({
    npmPath: f.npm.npmCli,
    worktree: f.pkg,
    probes: { lstat: realLstat },
  });
  if (!preflight.ok) {
    throw new Error(`setup error: npm preflight refused (${preflight.code}, ${preflight.cause})`);
  }
  const beforeChild = validateToolsBeforeChild({
    kind: 'npm',
    record,
    forbiddenRoots: forbiddenRoots(f),
    probes: { lstat: compliantLstat([f.npm.node, f.npm.npmCli]), acl: () => 'none' },
  });
  assert.deepEqual(beforeChild, { ok: true, kind: 'npm' });

  npmSpawns += 1;
  const run = spawnSync(`${f.runDir}/bin/npm/npm`, ['run', 'record'], {
    cwd: f.pkg,
    env,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  assert.equal(run.error, undefined, String(run.error));
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, scrub(f, `${run.stdout}\n${run.stderr}`));
  observation = {
    env,
    outer: readRecorded(f, 'outer'),
    nested: readRecorded(f, 'nested'),
    stdout: run.stdout,
    stderr: run.stderr,
  };
});

test('every recorded name is a direct-child, npm-created or source-scoped added name; nothing else', (t: TestContext) => {
  const f = current();
  const { env, outer, nested } = observed();
  const direct = Object.keys(env);
  const npmConfig = Object.keys(expectedNpmConfig(f));
  for (const [label, recorded] of [
    ['outer', outer],
    ['nested', nested],
  ] as const) {
    t.diagnostic(`${label} names: ${recorded.names.join(' ')}`);
    const outside = recorded.names.filter(
      (name) => !direct.includes(name) && !isNpmCreated(name) && !npmConfig.includes(name),
    );
    const platform = scopedPlatform();
    const allowed = addedNames(platform);
    const unknown = outside.filter((name) => !allowed.includes(name));
    assert.deepEqual(unknown, [], `${label}: unknown names`);
    if (NPM_SCRIPT_ENV_ADDED.observed[platform]) {
      // An observed platform: exactly these names, by source.
      assert.deepEqual([...outside].sort(), [...allowed].sort(), `${label}: added names`);
    } else {
      // Provisional (Linux): npm's own name is still required.
      for (const name of NPM_SCRIPT_ENV_ADDED.npm) {
        assert.ok(outside.includes(name), `${label}: ${name}`);
      }
      t.diagnostic(`${label}: ${platform} shell and platform names are provisional`);
    }
    const shown = outside.map((name) => `${name}=${scrub(f, recorded.values[name] ?? '')}`);
    t.diagnostic(`${label} ${platform} added names: ${shown.join(' ')}`);
    // Every npm_config name, any case, is one of the exact expected names.
    const configNames = recorded.names.filter(isNpmConfigName).sort();
    assert.deepEqual(configNames, [...npmConfig].sort(), `${label}: npm_config names`);
    // Every direct-child name reaches the script.
    for (const name of direct) assert.ok(recorded.names.includes(name), `${label}: ${name}`);
  }
  assert.deepEqual(outer.names, nested.names);
  for (const name of NPM_SCRIPT_ENV_ADDED.npmConfig) {
    assert.ok(!(NPM_SCRIPT_ENV.names as readonly string[]).includes(name), name);
  }
  // The expected re-exports are exactly the shared list.
  const reexported = Object.keys(expectedNpmConfig(f)).filter(
    (name) =>
      !Object.hasOwn(env, name) && !(NPM_SCRIPT_ENV.names as readonly string[]).includes(name),
  );
  assert.deepEqual(reexported.sort(), [...NPM_SCRIPT_ENV_ADDED.npmConfig].sort());
});

test('recorded values are exact: per-run paths, npm and Node paths, and constants', () => {
  const f = current();
  const { outer, nested } = observed();
  const config = expectedNpmConfig(f);
  const scripts: Readonly<Record<string, string>> = {
    outer: 'node recorder.cjs outer && npm run nested',
    nested: 'node recorder.cjs nested',
  };
  for (const [label, recorded, event] of [
    ['outer', outer, 'record'],
    ['nested', nested, 'nested'],
  ] as const) {
    const values = recorded.values;
    for (const [name, value] of Object.entries(config)) {
      assert.equal(values[name], value, `${label}: ${name}`);
    }
    for (const [name, value] of Object.entries(values)) {
      if (!isNpmConfigName(name)) continue;
      assert.ok(!value.includes(f.operatorHome), `${label}: ${name} names the operator home`);
      assert.ok(!value.endsWith('.npmrc'), `${label}: ${name} names an .npmrc`);
    }
    const expected: Record<string, string> = {
      HOME: `${f.npmFolder}/home`,
      TMPDIR: f.syntheticTmp,
      LC_ALL: 'C',
      npm_lifecycle_event: event,
      npm_lifecycle_script: scripts[label] ?? '',
      npm_command: 'run',
      npm_package_json: `${f.pkg}/package.json`,
      npm_package_name: 'orchestrator-npm-fixture',
      npm_package_version: '1.0.0',
      npm_execpath: f.npm.npmCli,
      npm_node_execpath: f.npm.node,
      NODE: f.npm.node,
      INIT_CWD: f.pkg,
      COLOR: '0',
    };
    for (const [name, value] of Object.entries(expected)) {
      assert.equal(values[name], value, `${label}: ${name}`);
    }
    // Section 6 parts 2 and 4: the exact observed values. On a provisional
    // platform a name may be absent, but a present one must match.
    const uidHex = (process.getuid?.() ?? -1).toString(16).toUpperCase();
    const exact: Record<string, (value: string) => boolean> = {
      EDITOR: (value) => value === 'vi',
      PWD: (value) => value === f.pkg,
      SHLVL: (value) =>
        scopedPlatform() === 'darwin'
          ? value === (label === 'outer' ? '1' : '2')
          : /^[1-9][0-9]?$/.test(value),
      _: (value) => value === `${f.runDir}/bin/npm/node`,
      __CF_USER_TEXT_ENCODING: (value) =>
        new RegExp(`^0x${uidHex}:0x[0-9A-F]+:0x[0-9A-F]+$`).test(value),
    };
    for (const [name, accepts] of Object.entries(exact)) {
      const value = values[name];
      if (value !== undefined) assert.ok(accepts(value), `${label}: ${name}`);
    }
  }
});

test('the outer and nested PATH are exactly npm additions then <run>/bin/npm:/usr/bin:/bin', (t: TestContext) => {
  const f = current();
  const { outer, nested } = observed();
  const additions = [...binChain(f.pkg), f.npm.nodeGypBin];
  const outerPath = [...additions, `${f.runDir}/bin/npm`, '/usr/bin', '/bin'].join(':');
  const nestedPath = [...additions, outerPath].join(':');
  assert.equal(outer.values.PATH, outerPath);
  assert.equal(nested.values.PATH, nestedPath);
  for (const value of [outer.values.PATH, nested.values.PATH]) {
    assert.ok(!(value ?? '').split(':').includes(f.canaryBin), 'PATH holds the canary directory');
    assert.ok(!(value ?? '').split(':').includes(f.callerTools), 'PATH holds a caller directory');
    assert.notEqual(value, f.caller.PATH);
  }
  t.diagnostic(`outer PATH: ${scrub(f, outerPath)}`);
  t.diagnostic(`node-gyp-bin: ${scrub(f, f.npm.nodeGypBin)}`);
});

test('no canary reaches a script, npm output or the per-run npm folder, and no marker ran', () => {
  const f = current();
  const { outer, nested, stdout, stderr } = observed();
  const texts: [string, string][] = [
    ['outer record', JSON.stringify(outer)],
    ['nested record', JSON.stringify(nested)],
    ['stdout', stdout],
    ['stderr', stderr],
    ...filesBelow(f.npmFolder).map((path): [string, string] => [
      scrub(f, path),
      readFileSync(path, 'latin1'),
    ]),
  ];
  for (const [label, text] of texts) {
    assert.ok(!text.includes(f.token), `${label} carries the canary token`);
    for (const canary of f.canaries) assert.ok(!text.includes(canary), `${label} carries a canary`);
  }
  assert.deepEqual(outer.canaryHits, []);
  assert.deepEqual(nested.canaryHits, []);
  // The per-run configuration files are still empty.
  assert.equal(readFileSync(`${f.npmFolder}/userconfig`, 'utf8'), '');
  assert.equal(readFileSync(`${f.npmFolder}/globalconfig`, 'utf8'), '');
  assert.deepEqual(readdirSync(`${f.npmFolder}/home`), []);
  assert.deepEqual(readdirSync(f.markers), []);
  assert.equal(npmSpawns, 1);
});

test('the per-run npm folder holds only npm logs besides the empty configuration', (t: TestContext) => {
  const f = current();
  const files = filesBelow(f.npmFolder).map((path) => path.slice(f.npmFolder.length + 1));
  t.diagnostic(
    `per-run npm files: ${files.map((name) => name.replace(/[0-9TZ_-]{10,}/, '<time>')).join(' ')}`,
  );
  for (const name of files) {
    assert.ok(
      name === 'userconfig' || name === 'globalconfig' || /^cache\/_logs\/[^/]+\.log$/.test(name),
      `unexpected per-run npm file ${name.replace(/[0-9TZ_-]{10,}/, '<time>')}`,
    );
  }
});
