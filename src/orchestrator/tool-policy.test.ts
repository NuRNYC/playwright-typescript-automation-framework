/**
 * Unit tests for tool validation and the per-run tool directory (ADR-0014
 * section 6, section 13 "constructed PATH" items). Validation runs against
 * an in-memory fake filesystem: every path, owner, mode, ACL answer,
 * digest and lookup result is synthetic. The per-run tool directory is
 * also created in a real temporary directory under `os.tmpdir()`, with
 * symlinks pointing at the synthetic approved paths (never followed).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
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
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildChildEnvironment } from './child-env.ts';
import * as toolPolicy from './tool-policy.ts';
import {
  MAX_TOOL_PATH_LENGTH,
  STAT_KINDS,
  TOOL_CHECKS,
  TOOL_DIR_CODES,
  TOOL_DIR_KINDS,
  TOOL_DIR_LINKS,
  TOOL_DIR_MODE,
  TOOL_NAMES,
  TOOL_REFUSAL_CODE,
  createToolDirectories,
  isWithinRoot,
  planToolDirectories,
  validateToolsAtStartup,
  validateToolsBeforeChild,
  type ApprovedTool,
  type ChildCheckInput,
  type ChildCheckResult,
  type StartupInput,
  type StartupProbes,
  type StartupResult,
  type StatObservation,
  type ToolCheck,
  type ToolDirFs,
  type ToolDirKind,
  type ToolDirPlan,
  type ToolDirPlanInput,
  type ToolName,
  type ToolRecord,
} from './tool-policy.ts';

const OP = 501;
const OTHER = 502;

const APPROVED: Readonly<Record<ToolName, string>> = Object.freeze({
  git: '/usr/bin/git',
  node: '/opt/op/node/bin/node',
  npm: '/opt/op/node/lib/node_modules/npm/bin/npm-cli.js',
  claude: '/opt/op/claude/bin/claude',
});

const DIGEST: Readonly<Record<ToolName, string>> = Object.freeze({
  git: '1'.repeat(64),
  node: '2'.repeat(64),
  npm: 'a'.repeat(64),
  claude: 'f'.repeat(64),
});

const ROOTS = Object.freeze(['/work/repo', '/state/worktrees', '/state/runs/t1/r1', '/vault']);
const CALLER_PATH = '/opt/op/node/bin:/opt/op/claude/bin:/usr/bin:/bin:/canary/bin';

/** `/` and every directory down to the parent of `path`. */
function chainOf(path: string): string[] {
  const segments = path.slice(1).split('/');
  return ['/', ...segments.slice(0, -1).map((_, i) => `/${segments.slice(0, i + 1).join('/')}`)];
}

type FakeNode = {
  kind: StatObservation['kind'];
  uid: number;
  mode: number;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

/** An in-memory filesystem view with call logging and per-call failures. */
class World {
  readonly nodes = new Map<string, FakeNode>();
  /** Overrides of the ACL answer per path; default `none`. */
  readonly acls = new Map<string, unknown>();
  /** Overrides of the digest per path; default the approved digest. */
  readonly digests = new Map<string, unknown>();
  /** Overrides of the lookup result per tool; default the approved path. */
  readonly found = new Map<string, unknown>();
  /** Calls that throw, written as in `calls`, e.g. `lstat /opt`. */
  readonly failing = new Set<string>();
  /** Raw `lstat` results per path, used instead of the node. */
  readonly rawStat = new Map<string, unknown>();
  readonly calls: string[] = [];
  afterHash: ((path: string) => void) | undefined;
  readonly operatorUid: number;

  constructor(operatorUid: number = OP) {
    this.operatorUid = operatorUid;
    let ino = 100n;
    for (const tool of TOOL_NAMES) {
      const path = APPROVED[tool];
      for (const dir of chainOf(path)) {
        if (!this.nodes.has(dir)) this.nodes.set(dir, this.dir(0, 0o755));
      }
      this.nodes.set(path, {
        kind: 'file',
        uid: tool === 'git' ? 0 : operatorUid,
        mode: 0o755,
        dev: 1n,
        ino: ino++,
        size: 4096n,
        mtimeNs: 1_700_000_000_000_000_000n,
        ctimeNs: 1_700_000_000_000_000_001n,
      });
    }
  }

  dir(uid: number, mode: number): FakeNode {
    return { kind: 'directory', uid, mode, dev: 1n, ino: 7n, size: 64n, mtimeNs: 1n, ctimeNs: 1n };
  }

  set(path: string, change: Partial<FakeNode>): void {
    const node = this.nodes.get(path);
    if (node === undefined) throw new Error(`no fake node ${path}`);
    this.nodes.set(path, { ...node, ...change });
  }

  private call(name: string): void {
    this.calls.push(name);
    if (this.failing.has(name)) throw new Error(`fake failure: ${name}`);
  }

  readonly lstat = (path: string): StatObservation | undefined => {
    this.call(`lstat ${path}`);
    if (this.rawStat.has(path)) return this.rawStat.get(path) as StatObservation | undefined;
    const node = this.nodes.get(path);
    return node === undefined ? undefined : { ...node };
  };

  readonly acl = (path: string): 'none' | 'grants_write' => {
    this.call(`acl ${path}`);
    return (this.acls.has(path) ? this.acls.get(path) : 'none') as 'none' | 'grants_write';
  };

  readonly sha256 = (path: string): string => {
    this.call(`sha256 ${path}`);
    const tool = TOOL_NAMES.find((name) => APPROVED[name] === path);
    const digest = this.digests.has(path)
      ? this.digests.get(path)
      : tool === undefined
        ? '0'.repeat(64)
        : DIGEST[tool];
    this.afterHash?.(path);
    return digest as string;
  };

  readonly lookup = (callerPath: string, tool: ToolName): string | undefined => {
    this.call(`lookup ${callerPath} ${tool}`);
    return (this.found.has(tool) ? this.found.get(tool) : APPROVED[tool]) as string | undefined;
  };

  startupProbes(): StartupProbes {
    return { lstat: this.lstat, acl: this.acl, sha256: this.sha256, lookup: this.lookup };
  }

  childProbes(): ChildCheckInput['probes'] {
    return { lstat: this.lstat, acl: this.acl };
  }
}

function approvals(): ApprovedTool[] {
  return TOOL_NAMES.map((tool) => ({ tool, path: APPROVED[tool], sha256: DIGEST[tool] }));
}

function startupInput(
  world: World,
  overrides: Readonly<Record<string, unknown>> = {},
): StartupInput {
  return {
    tools: [...TOOL_NAMES],
    approvals: approvals(),
    operatorUid: world.operatorUid,
    forbiddenRoots: [...ROOTS],
    callerPath: CALLER_PATH,
    probes: world.startupProbes(),
    ...overrides,
  };
}

function recordOf(result: StartupResult): ToolRecord {
  assert.equal(result.ok, true, `expected success, got ${JSON.stringify(result)}`);
  if (!result.ok) throw new Error('unreachable');
  return result.record;
}

function issuedRecord(
  world: World = new World(),
  tools: readonly ToolName[] = TOOL_NAMES,
): ToolRecord {
  return recordOf(validateToolsAtStartup(startupInput(world, { tools: [...tools] })));
}

function assertRefused(
  result: StartupResult | ChildCheckResult,
  tool: ToolName | null,
  check: ToolCheck,
  label = '',
): void {
  assert.deepEqual(result, { ok: false, code: TOOL_REFUSAL_CODE, tool, check }, label);
  assert.ok(Object.isFrozen(result), label);
}

/** Start-up of `npm` alone in a world changed by `change`. */
function npmStartup(change: (world: World) => void): StartupResult {
  const world = new World();
  change(world);
  return validateToolsAtStartup(startupInput(world, { tools: ['npm'] }));
}

function childInput(
  world: World,
  record: ToolRecord,
  overrides: Readonly<Record<string, unknown>> = {},
): ChildCheckInput {
  return {
    kind: 'npm',
    record,
    forbiddenRoots: [...ROOTS],
    probes: world.childProbes(),
    ...overrides,
  };
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('exported lists are frozen and exact', () => {
  assert.deepEqual([...TOOL_NAMES], ['git', 'node', 'npm', 'claude']);
  assert.equal(TOOL_REFUSAL_CODE, 'tool_path_not_approved');
  assert.deepEqual([...STAT_KINDS], ['file', 'directory', 'symlink', 'other']);
  assert.deepEqual([...TOOL_DIR_KINDS], ['npm', 'git', 'claude']);
  assert.deepEqual(
    { ...TOOL_DIR_LINKS },
    { npm: ['node', 'npm'], git: ['git'], claude: ['claude', 'git'] },
  );
  assert.equal(TOOL_DIR_MODE, 0o700);
  assert.equal(new Set(TOOL_CHECKS).size, TOOL_CHECKS.length);
  for (const check of TOOL_CHECKS) assert.match(check, /^[a-z]+(_[a-z]+)*$/);
  for (const value of [
    TOOL_NAMES,
    TOOL_CHECKS,
    STAT_KINDS,
    TOOL_DIR_KINDS,
    TOOL_DIR_LINKS,
    TOOL_DIR_CODES,
    ...TOOL_DIR_KINDS.map((kind) => TOOL_DIR_LINKS[kind]),
  ]) {
    assert.ok(Object.isFrozen(value));
  }
});

// ---------------------------------------------------------------------------
// Start-up: success
// ---------------------------------------------------------------------------

test('every approved tool passes start-up and the record is issued, exact and deeply frozen', () => {
  const world = new World();
  const result = validateToolsAtStartup(startupInput(world));
  const record = recordOf(result);
  assert.ok(isDeepFrozen(result));
  assert.equal(record.operatorUid, OP);
  assert.deepEqual(
    record.tools.map((entry) => [entry.tool, entry.path]),
    TOOL_NAMES.map((tool) => [tool, APPROVED[tool]]),
  );
  const npm = world.nodes.get(APPROVED.npm);
  assert.ok(npm !== undefined);
  assert.deepEqual(record.tools[2]?.identity, {
    dev: npm.dev.toString(),
    ino: npm.ino.toString(),
    size: npm.size.toString(),
    mtimeNs: npm.mtimeNs.toString(),
    ctimeNs: npm.ctimeNs.toString(),
  });
});

test('start-up probes run in check order: chain from /, file, hash, identity, lookup', () => {
  const world = new World();
  recordOf(validateToolsAtStartup(startupInput(world, { tools: ['npm'] })));
  const expected: string[] = [];
  for (const dir of chainOf(APPROVED.npm)) expected.push(`lstat ${dir}`, `acl ${dir}`);
  expected.push(
    `lstat ${APPROVED.npm}`,
    `acl ${APPROVED.npm}`,
    `sha256 ${APPROVED.npm}`,
    `lstat ${APPROVED.npm}`,
    `lookup ${CALLER_PATH} npm`,
  );
  assert.deepEqual(world.calls, expected);
});

test('requested tools are validated once each, in TOOL_NAMES order, and only those', () => {
  const world = new World();
  const record = recordOf(validateToolsAtStartup(startupInput(world, { tools: ['npm', 'node'] })));
  assert.deepEqual(
    record.tools.map((entry) => entry.tool),
    ['node', 'npm'],
  );
  const lookups = world.calls.filter((call) => call.startsWith('lookup '));
  assert.deepEqual(lookups, [`lookup ${CALLER_PATH} node`, `lookup ${CALLER_PATH} npm`]);
  assert.ok(!world.calls.some((call) => call.includes(APPROVED.git)));
  assert.ok(!world.calls.some((call) => call.includes(APPROVED.claude)));
});

test('root and operator ownership both pass; the operator-owned file needs only its owner bit', () => {
  const result = npmStartup((world) => {
    world.set('/opt/op', { uid: OP, mode: 0o700 });
    world.set(APPROVED.npm, { uid: OP, mode: 0o700 });
  });
  recordOf(result);
  const rootOwned = npmStartup((world) => {
    world.set(APPROVED.npm, { uid: 0, mode: 0o555 });
  });
  recordOf(rootOwned);
});

// ---------------------------------------------------------------------------
// Start-up: refusals per check
// ---------------------------------------------------------------------------

test('a tool missing from the approvals, or an unusable approvals list, is not_approved', () => {
  const world = new World();
  const withoutNpm = approvals().filter((entry) => entry.tool !== 'npm');
  assertRefused(
    validateToolsAtStartup(startupInput(world, { approvals: withoutNpm })),
    'npm',
    'not_approved',
  );
  assertRefused(
    validateToolsAtStartup(startupInput(world, { approvals: [] })),
    'git',
    'not_approved',
  );

  const getter = { tool: 'npm', path: APPROVED.npm };
  Object.defineProperty(getter, 'sha256', { enumerable: true, get: () => DIGEST.npm });
  const unusable: unknown[] = [
    'not a list',
    null,
    { 0: approvals()[0], length: 1 },
    [...approvals(), approvals()[2]],
    [{ tool: 'npx', path: APPROVED.npm, sha256: DIGEST.npm }],
    [{ tool: 'npm', path: APPROVED.npm, sha256: DIGEST.npm.toUpperCase() }],
    [{ tool: 'npm', path: APPROVED.npm, sha256: 'a'.repeat(63) }],
    [{ tool: 'npm', path: APPROVED.npm, sha256: 'a'.repeat(65) }],
    [{ tool: 'npm', path: APPROVED.npm, sha256: 'g'.repeat(64) }],
    [{ tool: 'npm', path: 42, sha256: DIGEST.npm }],
    [{ tool: 'npm', path: APPROVED.npm }],
    [{ tool: 'npm', path: APPROVED.npm, sha256: DIGEST.npm, trusted: true }],
    [getter],
    [
      new (class Entry {
        tool = 'npm';
        path = APPROVED.npm;
        sha256 = DIGEST.npm;
      })(),
    ],
    Array.from({ length: 17 }, () => approvals()[0]),
  ];
  for (const list of unusable) {
    const fresh = new World();
    assertRefused(
      validateToolsAtStartup(startupInput(fresh, { approvals: list })),
      null,
      'not_approved',
      JSON.stringify(list),
    );
    assert.deepEqual(fresh.calls, []);
  }
});

test('a relative path or a path with an empty, . or .. segment is path_form', () => {
  const bad = [
    'opt/op/node/bin/node',
    './node',
    '/',
    '',
    '//opt/node',
    '/opt//node',
    '/opt/node/',
    '/opt/./node',
    '/opt/../node',
    '/opt/node/.',
    '/opt/node/..',
    `/opt/no${String.fromCharCode(0)}de`,
    `/${'a'.repeat(MAX_TOOL_PATH_LENGTH)}`,
  ];
  for (const path of bad) {
    const world = new World();
    const list = approvals().map((entry) => (entry.tool === 'npm' ? { ...entry, path } : entry));
    assertRefused(
      validateToolsAtStartup(startupInput(world, { tools: ['npm'], approvals: list })),
      'npm',
      'path_form',
      JSON.stringify(path),
    );
    assert.deepEqual(world.calls, []);
  }
});

test('every directory in the chain must be a real, trusted, non-writable directory without ACL grants', () => {
  for (const dir of chainOf(APPROVED.npm)) {
    const cases: [string, (world: World) => void, ToolCheck][] = [
      ['symlink', (w) => w.set(dir, { kind: 'symlink' }), 'chain_symlink'],
      ['regular file', (w) => w.set(dir, { kind: 'file' }), 'chain_not_directory'],
      ['other node', (w) => w.set(dir, { kind: 'other' }), 'chain_not_directory'],
      ['missing', (w) => w.nodes.delete(dir), 'chain_missing'],
      ['other owner', (w) => w.set(dir, { uid: OTHER }), 'chain_owner'],
      ['group-writable', (w) => w.set(dir, { mode: 0o775 }), 'chain_writable'],
      ['world-writable', (w) => w.set(dir, { mode: 0o757 }), 'chain_writable'],
      ['sticky world-writable', (w) => w.set(dir, { mode: 0o1777 }), 'chain_writable'],
      ['group write only', (w) => w.set(dir, { mode: 0o720 }), 'chain_writable'],
      ['ACL write grant', (w) => w.acls.set(dir, 'grants_write'), 'chain_acl'],
      ['ACL unknown answer', (w) => w.acls.set(dir, 'unknown'), 'chain_incomplete'],
      ['ACL undefined', (w) => w.acls.set(dir, undefined), 'chain_incomplete'],
      ['ACL throws', (w) => w.failing.add(`acl ${dir}`), 'chain_incomplete'],
      ['lstat throws', (w) => w.failing.add(`lstat ${dir}`), 'chain_incomplete'],
      ['lstat malformed', (w) => w.rawStat.set(dir, { kind: 'directory' }), 'chain_incomplete'],
    ];
    for (const [label, change, check] of cases) {
      assertRefused(npmStartup(change), 'npm', check, `${dir} ${label}`);
    }
  }
});

test('the file must be a regular executable, trusted, non-writable and without ACL grants', () => {
  const path = APPROVED.npm;
  const cases: [string, (world: World) => void, ToolCheck][] = [
    ['symlink', (w) => w.set(path, { kind: 'symlink' }), 'file_symlink'],
    ['directory', (w) => w.set(path, { kind: 'directory' }), 'file_not_regular'],
    ['other node', (w) => w.set(path, { kind: 'other' }), 'file_not_regular'],
    ['missing', (w) => w.nodes.delete(path), 'file_missing'],
    ['not executable', (w) => w.set(path, { mode: 0o644 }), 'file_not_executable'],
    ['group execute only', (w) => w.set(path, { mode: 0o610 }), 'file_not_executable'],
    [
      'root-owned, no other execute',
      (w) => w.set(path, { uid: 0, mode: 0o750 }),
      'file_not_executable',
    ],
    ['other owner', (w) => w.set(path, { uid: OTHER }), 'file_owner'],
    ['group-writable', (w) => w.set(path, { mode: 0o775 }), 'file_writable'],
    ['world-writable', (w) => w.set(path, { mode: 0o757 }), 'file_writable'],
    ['ACL write grant', (w) => w.acls.set(path, 'grants_write'), 'file_acl'],
    ['ACL unknown answer', (w) => w.acls.set(path, 'maybe'), 'file_incomplete'],
    ['ACL throws', (w) => w.failing.add(`acl ${path}`), 'file_incomplete'],
    ['lstat throws', (w) => w.failing.add(`lstat ${path}`), 'file_incomplete'],
  ];
  for (const [label, change, check] of cases) {
    assertRefused(npmStartup(change), 'npm', check, label);
  }
});

test('malformed lstat observations are incomplete checks, never accepted', () => {
  const base: FakeNode = {
    kind: 'file',
    uid: OP,
    mode: 0o755,
    dev: 1n,
    ino: 9n,
    size: 1n,
    mtimeNs: 1n,
    ctimeNs: 1n,
  };
  const accessor = { ...base } as Record<string, unknown>;
  delete accessor.uid;
  Object.defineProperty(accessor, 'uid', { enumerable: true, get: () => OP });
  const malformed: unknown[] = [
    null,
    'file',
    42,
    Promise.resolve(base),
    { ...base, extra: true },
    { ...base, kind: 'link' },
    { ...base, uid: -1 },
    { ...base, uid: 1.5 },
    { ...base, uid: '501' },
    { ...base, mode: 0o10000 },
    { ...base, mode: -1 },
    { ...base, mode: '755' },
    { ...base, dev: 1 },
    { ...base, ino: -1n },
    { ...base, size: -1n },
    { ...base, mtimeNs: 1 },
    { ...base, ctimeNs: '1' },
    accessor,
    Object.assign(Object.create({ kind: 'file' }) as object, { ...base }),
    [base],
  ];
  for (const raw of malformed) {
    assertRefused(
      npmStartup((world) => world.rawStat.set(APPROVED.npm, raw)),
      'npm',
      'file_incomplete',
      String(raw),
    );
  }
});

test('an approved path inside the repository, a worktree, the run directory or the vault is location', () => {
  const inside = [
    '/work/repo/tools/npm-cli.js',
    '/state/worktrees/t1/node_modules/npm/bin/npm-cli.js',
    '/state/runs/t1/r1/bin/npm/npm-cli.js',
    '/vault/bin/npm-cli.js',
    '/WORK/Repo/tools/npm-cli.js',
    `/vault/caf${String.fromCharCode(0x65, 0x301)}/npm-cli.js`,
  ];
  const roots = [...ROOTS, `/vault/caf${String.fromCharCode(0xe9)}`];
  for (const path of inside) {
    const world = new World();
    for (const dir of chainOf(path)) world.nodes.set(dir, world.dir(0, 0o755));
    world.nodes.set(path, { ...(world.nodes.get(APPROVED.npm) as FakeNode) });
    const list = approvals().map((entry) => (entry.tool === 'npm' ? { ...entry, path } : entry));
    world.digests.set(path, DIGEST.npm);
    world.found.set('npm', path);
    assertRefused(
      validateToolsAtStartup(
        startupInput(world, { tools: ['npm'], approvals: list, forbiddenRoots: roots }),
      ),
      'npm',
      'location',
      path,
    );
    assert.ok(!world.calls.some((call) => call.startsWith('sha256 ')), path);
  }
  // Segment-wise: a shared prefix that is not a whole segment is outside.
  assert.equal(isWithinRoot('/work/repository/x', '/work/repo'), false);
  assert.equal(isWithinRoot('/work/repo', '/work/repo'), true);
  assert.equal(isWithinRoot('/anything', '/'), true);
  const root = recordOf(
    validateToolsAtStartup(
      startupInput(new World(), {
        tools: ['npm'],
        forbiddenRoots: ['/opt/op/nod', '/opt/op/node/lib/x'],
      }),
    ),
  );
  assert.equal(root.tools.length, 1);
});

test('a digest other than the approved one is hash_mismatch; a failed hash is hash_incomplete', () => {
  assertRefused(
    npmStartup((w) => w.digests.set(APPROVED.npm, 'b'.repeat(64))),
    'npm',
    'hash_mismatch',
  );
  for (const digest of ['A'.repeat(64), 'a'.repeat(63), '', 42, undefined, null]) {
    assertRefused(
      npmStartup((w) => w.digests.set(APPROVED.npm, digest)),
      'npm',
      'hash_incomplete',
      String(digest),
    );
  }
  assertRefused(
    npmStartup((w) => w.failing.add(`sha256 ${APPROVED.npm}`)),
    'npm',
    'hash_incomplete',
  );
});

test('a file that changes while it is hashed is identity_changed; a failed recheck is identity_incomplete', () => {
  const fields: (keyof FakeNode)[] = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
  for (const field of fields) {
    assertRefused(
      npmStartup((w) => {
        w.afterHash = (path) => {
          const node = w.nodes.get(path) as FakeNode;
          w.set(path, { [field]: (node[field] as bigint) + 1n });
        };
      }),
      'npm',
      'identity_changed',
      field,
    );
  }
  assertRefused(
    npmStartup((w) => {
      w.afterHash = (path) => w.set(path, { kind: 'symlink' });
    }),
    'npm',
    'identity_changed',
  );
  assertRefused(
    npmStartup((w) => {
      w.afterHash = (path) => w.nodes.delete(path);
    }),
    'npm',
    'identity_incomplete',
  );
  assertRefused(
    npmStartup((w) => {
      w.afterHash = (path) => w.failing.add(`lstat ${path}`);
    }),
    'npm',
    'identity_incomplete',
  );
});

test('a caller PATH lookup that resolves elsewhere is lookup_mismatch (fake shadowing npm placed first)', () => {
  const shadow = '/Users/op/shadow/bin/npm';
  const world = new World();
  world.found.set('npm', shadow);
  const callerPath = `/Users/op/shadow/bin:${CALLER_PATH}`;
  assertRefused(
    validateToolsAtStartup(startupInput(world, { tools: ['node', 'npm'], callerPath })),
    'npm',
    'lookup_mismatch',
  );
  assert.ok(world.calls.includes(`lookup ${callerPath} npm`));
  for (const found of [undefined, `${APPROVED.npm}/`, APPROVED.npm.toUpperCase(), '']) {
    assertRefused(
      npmStartup((w) => w.found.set('npm', found)),
      'npm',
      'lookup_mismatch',
      String(found),
    );
  }
  for (const found of [42, null, { path: APPROVED.npm }, [APPROVED.npm]]) {
    assertRefused(
      npmStartup((w) => w.found.set('npm', found)),
      'npm',
      'lookup_incomplete',
      JSON.stringify(found),
    );
  }
  assertRefused(
    npmStartup((w) => w.failing.add(`lookup ${CALLER_PATH} npm`)),
    'npm',
    'lookup_incomplete',
  );
});

test('the first failure stops every later probe call', () => {
  const world = new World();
  world.set('/opt/op', { mode: 0o777 });
  assertRefused(
    validateToolsAtStartup(startupInput(world, { tools: ['node', 'npm'] })),
    'node',
    'chain_writable',
  );
  assert.deepEqual(world.calls, ['lstat /', 'acl /', 'lstat /opt', 'acl /opt', 'lstat /opt/op']);
});

// ---------------------------------------------------------------------------
// Before a later child
// ---------------------------------------------------------------------------

test('before a child, each tool of the kind is rechecked without hash or lookup', () => {
  for (const kind of TOOL_DIR_KINDS) {
    const world = new World();
    const record = issuedRecord(world);
    world.calls.length = 0;
    const result = validateToolsBeforeChild(childInput(world, record, { kind }));
    assert.deepEqual(result, { ok: true, kind });
    assert.ok(Object.isFrozen(result));
    assert.ok(!world.calls.some((call) => /^(sha256|lookup) /.test(call)), kind);
    const files = world.calls.filter((call) =>
      TOOL_NAMES.some((t) => call === `lstat ${APPROVED[t]}`),
    );
    assert.deepEqual(
      files,
      TOOL_DIR_LINKS[kind].map((tool) => `lstat ${APPROVED[tool]}`),
    );
  }
});

test('before a child, a changed device, inode, size, mtime or ctime is identity_changed', () => {
  const fields: (keyof FakeNode)[] = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
  for (const kind of TOOL_DIR_KINDS) {
    for (const tool of TOOL_DIR_LINKS[kind]) {
      for (const field of fields) {
        const world = new World();
        const record = issuedRecord(world);
        const node = world.nodes.get(APPROVED[tool]) as FakeNode;
        world.set(APPROVED[tool], { [field]: (node[field] as bigint) + 1n });
        assertRefused(
          validateToolsBeforeChild(childInput(world, record, { kind })),
          tool,
          'identity_changed',
          `${kind} ${tool} ${field}`,
        );
      }
    }
  }
});

test('before a child, chain, file and location checks are repeated', () => {
  const cases: [string, (world: World) => void, readonly string[], ToolCheck][] = [
    [
      'chain made writable',
      (w) => w.set('/opt/op/node/lib/node_modules', { mode: 0o777 }),
      ROOTS,
      'chain_writable',
    ],
    [
      'chain symlinked',
      (w) => w.set('/opt/op/node/lib', { kind: 'symlink' }),
      ROOTS,
      'chain_symlink',
    ],
    [
      'file replaced by symlink',
      (w) => w.set(APPROVED.npm, { kind: 'symlink' }),
      ROOTS,
      'file_symlink',
    ],
    ['file chowned', (w) => w.set(APPROVED.npm, { uid: OTHER }), ROOTS, 'file_owner'],
    ['ACL added', (w) => w.acls.set(APPROVED.npm, 'grants_write'), ROOTS, 'file_acl'],
    ['probe fails', (w) => w.failing.add(`lstat ${APPROVED.npm}`), ROOTS, 'file_incomplete'],
    ['new worktree root covers it', () => undefined, [...ROOTS, '/opt/op/node/lib'], 'location'],
  ];
  for (const [label, change, roots, check] of cases) {
    const world = new World();
    const record = issuedRecord(world);
    change(world);
    assertRefused(
      validateToolsBeforeChild(childInput(world, record, { forbiddenRoots: [...roots] })),
      'npm',
      check,
      label,
    );
  }
});

test('before a child, a record not issued at start-up, or missing a tool, is not_validated', () => {
  const world = new World();
  const record = issuedRecord(world);
  const forged = JSON.parse(JSON.stringify(record)) as ToolRecord;
  assertRefused(validateToolsBeforeChild(childInput(world, forged)), null, 'not_validated');
  assertRefused(
    validateToolsBeforeChild(childInput(world, Object.freeze({ ...record }))),
    null,
    'not_validated',
  );
  const npmOnly = issuedRecord(new World(), ['node', 'npm']);
  assertRefused(
    validateToolsBeforeChild(childInput(world, npmOnly, { kind: 'git' })),
    'git',
    'not_validated',
  );
  assertRefused(
    validateToolsBeforeChild(childInput(world, npmOnly, { kind: 'claude' })),
    'claude',
    'not_validated',
  );
});

// ---------------------------------------------------------------------------
// No option, setting or warning mode
// ---------------------------------------------------------------------------

const OPTION_KEYS = [
  'skipValidation',
  'skip',
  'warn',
  'warnOnly',
  'warningMode',
  'mode',
  'override',
  'force',
  'unsafe',
  'allowUnapproved',
  'checks',
  'options',
  'settings',
  'trustCallerPath',
] as const;

test('no option, setting or warning mode skips tool validation: every extra key is refused', () => {
  const world = new World();
  const record = issuedRecord(world);
  for (const key of OPTION_KEYS) {
    for (const value of [true, false, 'warn', 0, {}]) {
      const s = new World();
      assertRefused(
        validateToolsAtStartup({ ...startupInput(s), [key]: value }),
        null,
        'input_invalid',
        `startup ${key}`,
      );
      assert.deepEqual(s.calls, [], `startup ${key} must not probe`);
      const probes = { ...s.startupProbes(), [key]: () => value };
      assertRefused(
        validateToolsAtStartup(startupInput(s, { probes })),
        null,
        'input_invalid',
        `startup probes ${key}`,
      );
      assertRefused(
        validateToolsBeforeChild({ ...childInput(world, record), [key]: value }),
        null,
        'input_invalid',
        `child ${key}`,
      );
      assert.deepEqual(
        planToolDirectories({
          record,
          runDir: '/state/runs/t1/r1',
          kinds: ['npm'],
          [key]: value,
        }),
        { ok: false, code: 'tool_dir_input_invalid' },
        `plan ${key}`,
      );
    }
  }
  // Even with a failing tool, no input shape turns the refusal into success.
  const failing = new World();
  failing.set(APPROVED.npm, { mode: 0o777 });
  for (const key of OPTION_KEYS) {
    const result = validateToolsAtStartup({
      ...startupInput(failing, { tools: ['npm'] }),
      [key]: true,
    });
    assert.equal(result.ok, false);
  }
  assertRefused(
    validateToolsAtStartup(startupInput(failing, { tools: ['npm'] })),
    'npm',
    'file_writable',
  );
});

test('the lookup probe is start-up only: a before-child probe set with lookup or sha256 is refused', () => {
  const world = new World();
  const record = issuedRecord(world);
  for (const extra of ['lookup', 'sha256']) {
    const probes = { ...world.childProbes(), [extra]: () => undefined };
    assertRefused(
      validateToolsBeforeChild(childInput(world, record, { probes })),
      null,
      'input_invalid',
      extra,
    );
  }
  for (const key of ['callerPath', 'approvals', 'tools', 'operatorUid']) {
    assertRefused(
      validateToolsBeforeChild({
        ...childInput(world, record),
        [key]: CALLER_PATH,
      }),
      null,
      'input_invalid',
      key,
    );
  }
});

test('the module exports only the documented API', () => {
  assert.deepEqual(Object.keys(toolPolicy).sort(), [
    'MAX_APPROVALS',
    'MAX_FORBIDDEN_ROOTS',
    'MAX_TOOL_PATH_LENGTH',
    'STAT_KINDS',
    'TOOL_CHECKS',
    'TOOL_DIR_CODES',
    'TOOL_DIR_KINDS',
    'TOOL_DIR_LINKS',
    'TOOL_DIR_MODE',
    'TOOL_NAMES',
    'TOOL_REFUSAL_CODE',
    'createToolDirectories',
    'isWithinRoot',
    'planToolDirectories',
    'validateToolsAtStartup',
    'validateToolsBeforeChild',
  ]);
  for (const check of TOOL_CHECKS) assert.doesNotMatch(check, /warn|skip|override|bypass/);
});

// ---------------------------------------------------------------------------
// Malformed input
// ---------------------------------------------------------------------------

test('malformed start-up input is input_invalid and nothing is probed', () => {
  const missingEach = Object.keys(startupInput(new World())).map((key) => {
    const input: Record<string, unknown> = { ...startupInput(new World()) };
    delete input[key];
    return input;
  });
  const withAccessor: Record<string, unknown> = { ...startupInput(new World()) };
  Object.defineProperty(withAccessor, 'callerPath', { enumerable: true, get: () => CALLER_PATH });
  const cases: [string, unknown][] = [
    ['null', null],
    ['string', 'input'],
    ['array', [startupInput(new World())]],
    ['class instance', Object.assign(new (class Input {})(), startupInput(new World()))],
    ['accessor', withAccessor],
    ['symbol key', { ...startupInput(new World()), [Symbol('x')]: 1 }],
    [
      'throwing proxy',
      new Proxy(startupInput(new World()), {
        ownKeys() {
          throw new Error('trap');
        },
      }),
    ],
    ...missingEach.map((input, i): [string, unknown] => [`missing ${i}`, input]),
    ['empty tools', startupInput(new World(), { tools: [] })],
    ['duplicate tools', startupInput(new World(), { tools: ['npm', 'npm'] })],
    ['unknown tool', startupInput(new World(), { tools: ['npx'] })],
    ['tools not an array', startupInput(new World(), { tools: 'npm' })],
    ['uid negative', startupInput(new World(), { operatorUid: -1 })],
    ['uid fraction', startupInput(new World(), { operatorUid: 1.5 })],
    ['uid string', startupInput(new World(), { operatorUid: '501' })],
    ['roots empty', startupInput(new World(), { forbiddenRoots: [] })],
    ['root relative', startupInput(new World(), { forbiddenRoots: ['work/repo'] })],
    ['root dotdot', startupInput(new World(), { forbiddenRoots: ['/work/../repo'] })],
    ['root trailing slash', startupInput(new World(), { forbiddenRoots: ['/work/'] })],
    ['root not string', startupInput(new World(), { forbiddenRoots: [1] })],
    ['callerPath missing value', startupInput(new World(), { callerPath: undefined })],
    ['probes missing one', startupInput(new World(), { probes: { lstat: () => undefined } })],
    [
      'probe not a function',
      startupInput(new World(), { probes: { ...new World().startupProbes(), acl: 'none' } }),
    ],
  ];
  for (const [label, input] of cases) {
    assertRefused(validateToolsAtStartup(input as StartupInput), null, 'input_invalid', label);
  }
});

test('refusals carry only the fixed code, the tool name and the check, never path text', () => {
  const marker = '/MARKER-secret-dir';
  const results: StartupResult[] = [];
  const list = approvals().map((entry) =>
    entry.tool === 'npm' ? { ...entry, path: `${marker}/../npm` } : entry,
  );
  results.push(validateToolsAtStartup(startupInput(new World(), { approvals: list })));
  results.push(npmStartup((w) => w.found.set('npm', `${marker}/npm`)));
  results.push(npmStartup((w) => w.digests.set(APPROVED.npm, 'c'.repeat(64))));
  results.push(npmStartup((w) => w.set('/opt', { uid: OTHER })));
  results.push(
    validateToolsAtStartup(startupInput(new World(), { forbiddenRoots: [`${marker}/x/`] })),
  );
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.deepEqual(Object.keys(result).sort(), ['check', 'code', 'ok', 'tool']);
    const text = JSON.stringify(result);
    for (const forbidden of ['MARKER', '/', 'npm-cli', 'c'.repeat(8)]) {
      assert.ok(!text.includes(forbidden), `${text} carries ${forbidden}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Per-run tool directory: plan
// ---------------------------------------------------------------------------

const RUN = '/state/runs/t1/20261201T000000Z-0123abcd';

test('the plan lists exactly <run>/bin/{npm,git,claude} with the section 6 symlinks', () => {
  const record = issuedRecord();
  const result = planToolDirectories({ record, runDir: RUN, kinds: ['claude', 'npm', 'git'] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(isDeepFrozen(result));
  assert.deepEqual(JSON.parse(JSON.stringify(result.plan)), {
    runDir: RUN,
    binDir: `${RUN}/bin`,
    operatorUid: OP,
    directories: [
      {
        kind: 'npm',
        path: `${RUN}/bin/npm`,
        links: [
          { name: 'node', path: `${RUN}/bin/npm/node`, target: APPROVED.node },
          { name: 'npm', path: `${RUN}/bin/npm/npm`, target: APPROVED.npm },
        ],
      },
      {
        kind: 'git',
        path: `${RUN}/bin/git`,
        links: [{ name: 'git', path: `${RUN}/bin/git/git`, target: APPROVED.git }],
      },
      {
        kind: 'claude',
        path: `${RUN}/bin/claude`,
        links: [
          { name: 'claude', path: `${RUN}/bin/claude/claude`, target: APPROVED.claude },
          { name: 'git', path: `${RUN}/bin/claude/git`, target: APPROVED.git },
        ],
      },
    ],
  });
});

test('a plan needs an issued record holding every linked tool and a valid run directory', () => {
  const record = issuedRecord();
  const npmOnly = issuedRecord(new World(), ['node', 'npm']);
  const forged = JSON.parse(JSON.stringify(record)) as ToolRecord;
  const cases: [string, unknown, string][] = [
    ['forged record', { record: forged, runDir: RUN, kinds: ['npm'] }, 'tool_dir_not_validated'],
    [
      'git not validated',
      { record: npmOnly, runDir: RUN, kinds: ['git'] },
      'tool_dir_not_validated',
    ],
    [
      'claude not validated',
      { record: npmOnly, runDir: RUN, kinds: ['npm', 'claude'] },
      'tool_dir_not_validated',
    ],
    ['relative run', { record, runDir: 'state/run', kinds: ['npm'] }, 'run_dir_invalid'],
    ['run with colon', { record, runDir: '/state/a:b', kinds: ['npm'] }, 'run_dir_invalid'],
    ['run dotdot', { record, runDir: '/state/../run', kinds: ['npm'] }, 'run_dir_invalid'],
    ['no kinds', { record, runDir: RUN, kinds: [] }, 'tool_dir_input_invalid'],
    ['duplicate kind', { record, runDir: RUN, kinds: ['npm', 'npm'] }, 'tool_dir_input_invalid'],
    ['security kind', { record, runDir: RUN, kinds: ['security'] }, 'tool_dir_input_invalid'],
    ['missing key', { record, runDir: RUN }, 'tool_dir_input_invalid'],
    ['not an object', 'plan', 'tool_dir_input_invalid'],
  ];
  for (const [label, input, code] of cases) {
    const result = planToolDirectories(input as ToolDirPlanInput);
    assert.deepEqual(result, { ok: false, code }, label);
    assert.ok(Object.isFrozen(result));
  }
  const npmPlan = planToolDirectories({ record: npmOnly, runDir: RUN, kinds: ['npm'] });
  assert.equal(npmPlan.ok, true);
});

// ---------------------------------------------------------------------------
// Per-run tool directory: creation on a real temporary directory
// ---------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/** The real adapter used by these tests. */
const realToolDirFs: ToolDirFs = {
  lstat: (path) => {
    try {
      const stats = lstatSync(path, { bigint: true });
      const kind = stats.isSymbolicLink()
        ? 'symlink'
        : stats.isFile()
          ? 'file'
          : stats.isDirectory()
            ? 'directory'
            : 'other';
      return {
        kind,
        uid: Number(stats.uid),
        mode: Number(stats.mode & 0o7777n),
        dev: stats.dev,
        ino: stats.ino,
        size: stats.size,
        mtimeNs: stats.mtimeNs,
        ctimeNs: stats.ctimeNs,
      };
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  },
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

function operatorUid(): number {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('prerequisite: a POSIX process uid is required');
  return uid;
}

function issuedPlan(world: World, runDir: string, kinds: readonly ToolDirKind[]): ToolDirPlan {
  const result = planToolDirectories({
    record: issuedRecord(world),
    runDir,
    kinds: [...kinds],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  if (!result.ok) throw new Error('unreachable');
  return result.plan;
}

test('created tool directories are exactly 0700 under any umask and hold exactly the listed symlinks', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-tool-dir-')));
  try {
    for (const [index, mask] of [0o277, 0o077, 0o022, 0o000].entries()) {
      const runDir = `${base}/run-${index}`;
      mkdirSync(runDir, { mode: 0o700 });
      chmodSync(runDir, 0o700);
      const plan = issuedPlan(new World(operatorUid()), runDir, TOOL_DIR_KINDS);
      const previous = process.umask(mask);
      let created;
      try {
        created = createToolDirectories(realToolDirFs, plan);
      } finally {
        process.umask(previous);
      }
      assert.deepEqual(created, { ok: true }, `umask ${mask.toString(8)}`);
      assert.ok(Object.isFrozen(created));

      assert.deepEqual(readdirSync(runDir), ['bin']);
      assert.equal(statSync(`${runDir}/bin`).mode & 0o7777, 0o700);
      assert.deepEqual(readdirSync(`${runDir}/bin`).sort(), ['claude', 'git', 'npm']);
      for (const kind of TOOL_DIR_KINDS) {
        const dir = `${runDir}/bin/${kind}`;
        assert.equal(lstatSync(dir).isDirectory(), true);
        assert.equal(lstatSync(dir).mode & 0o7777, 0o700, `${kind} mode at ${mask.toString(8)}`);
        assert.deepEqual(readdirSync(dir).sort(), [...TOOL_DIR_LINKS[kind]].sort());
        for (const name of TOOL_DIR_LINKS[kind]) {
          assert.equal(lstatSync(`${dir}/${name}`).isSymbolicLink(), true);
          assert.equal(readlinkSync(`${dir}/${name}`), APPROVED[name]);
        }
        // The child's constructed PATH starts with its own tool directory and
        // equals its section 6 row exactly.
        const caller = { HOME: '/Users/op', TMPDIR: '/var/folders/ab/T/', USER: 'op' };
        const built = buildChildEnvironment(kind, caller, runDir);
        assert.equal(built.ok, true);
        if (!built.ok) continue;
        assert.equal(built.env.PATH, `${runDir}/bin/${kind}:/usr/bin:/bin`);
        const first = (built.env.PATH ?? '').split(':')[0];
        assert.equal(first, dir);
        assert.equal(realpathSync(first ?? ''), dir);
      }

      // A second creation never touches the existing directory.
      assert.deepEqual(createToolDirectories(realToolDirFs, plan), {
        ok: false,
        code: 'tool_dir_exists',
      });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a umask without owner read still gives 0700 directories; macOS then fails the link read-back closed', () => {
  // macOS applies the umask to symlinks and `readlink` needs read permission
  // on the link; Linux symlinks are always 0777. Either way the directories
  // are exactly 0700, and a read-back that cannot complete is an I/O error.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-tool-dir-')));
  try {
    const runDir = `${base}/run`;
    mkdirSync(runDir, { mode: 0o700 });
    chmodSync(runDir, 0o700);
    const plan = issuedPlan(new World(operatorUid()), runDir, ['npm']);
    const previous = process.umask(0o777);
    let created;
    try {
      created = createToolDirectories(realToolDirFs, plan);
    } finally {
      process.umask(previous);
    }
    assert.deepEqual(
      created,
      process.platform === 'darwin' ? { ok: false, code: 'tool_dir_io_error' } : { ok: true },
    );
    assert.equal(statSync(`${runDir}/bin`).mode & 0o7777, 0o700);
    assert.equal(statSync(`${runDir}/bin/npm`).mode & 0o7777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('an npm-only plan creates only <run>/bin/npm with node and npm', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orch-tool-dir-')));
  try {
    const runDir = `${base}/run`;
    mkdirSync(runDir, { mode: 0o700 });
    chmodSync(runDir, 0o700);
    const world = new World(operatorUid());
    const record = issuedRecord(world, ['node', 'npm']);
    const planned = planToolDirectories({ record, runDir, kinds: ['npm'] });
    assert.equal(planned.ok, true);
    if (!planned.ok) return;
    assert.deepEqual(createToolDirectories(realToolDirFs, planned.plan), { ok: true });
    assert.deepEqual(readdirSync(`${runDir}/bin`), ['npm']);
    assert.deepEqual(readdirSync(`${runDir}/bin/npm`).sort(), ['node', 'npm']);
    assert.equal(readlinkSync(`${runDir}/bin/npm/node`), APPROVED.node);
    assert.equal(readlinkSync(`${runDir}/bin/npm/npm`), APPROVED.npm);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Per-run tool directory: creation refusals (in-memory filesystem)
// ---------------------------------------------------------------------------

type MemEntry = { kind: 'directory'; mode: number } | { kind: 'symlink'; target: string };

/** An in-memory filesystem with a fake umask of 222 and per-operation hooks. */
class MemFs {
  readonly entries = new Map<string, MemEntry>();
  readonly calls: string[] = [];
  readonly hooks: Partial<Record<keyof ToolDirFs, (...args: never[]) => unknown>> = {};
  readonly uid: number;
  constructor(uid: number, runDir: string) {
    this.uid = uid;
    this.entries.set(runDir, { kind: 'directory', mode: 0o700 });
  }

  adapter(): ToolDirFs {
    const hook = <K extends keyof ToolDirFs>(name: K, fallback: ToolDirFs[K]): ToolDirFs[K] => {
      return ((...args: unknown[]) => {
        this.calls.push(`${name} ${args.map(String).join(' ')}`);
        const override = this.hooks[name] as ((...a: unknown[]) => unknown) | undefined;
        if (override !== undefined) return override(...args);
        return (fallback as (...a: unknown[]) => unknown)(...args);
      }) as ToolDirFs[K];
    };
    return {
      lstat: hook('lstat', (path) => {
        const entry = this.entries.get(path);
        if (entry === undefined) return undefined;
        return {
          kind: entry.kind,
          uid: this.uid,
          mode: entry.kind === 'directory' ? entry.mode : 0o755,
          dev: 1n,
          ino: 1n,
          size: 0n,
          mtimeNs: 0n,
          ctimeNs: 0n,
        };
      }),
      mkdir: hook('mkdir', (path, mode) => {
        if (this.entries.has(path)) return 'exists';
        this.entries.set(path, { kind: 'directory', mode: mode & ~0o222 });
        return 'created';
      }),
      chmod: hook('chmod', (path, mode) => {
        const entry = this.entries.get(path);
        if (entry?.kind !== 'directory') throw new Error('chmod target');
        entry.mode = mode;
      }),
      symlink: hook('symlink', (target, path) => {
        if (this.entries.has(path)) throw new Error('EEXIST');
        this.entries.set(path, { kind: 'symlink', target });
      }),
      readlink: hook('readlink', (path) => {
        const entry = this.entries.get(path);
        if (entry?.kind !== 'symlink') throw new Error('EINVAL');
        return entry.target;
      }),
      readdir: hook('readdir', (path) =>
        [...this.entries.keys()]
          .filter((key) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/'))
          .map((key) => key.slice(path.length + 1)),
      ),
    };
  }
}

test('creation refusals: foreign plan, bad adapter, unsafe run directory, existing, I/O error, mismatch', () => {
  const plan = issuedPlan(new World(), RUN, ['npm']);
  const ok = new MemFs(OP, RUN);
  assert.deepEqual(createToolDirectories(ok.adapter(), plan), { ok: true });
  assert.equal(ok.entries.size, 5);

  const forged = JSON.parse(JSON.stringify(plan)) as ToolDirPlan;
  const fresh = new MemFs(OP, RUN);
  assert.deepEqual(createToolDirectories(fresh.adapter(), forged), {
    ok: false,
    code: 'tool_dir_not_validated',
  });
  assert.deepEqual(fresh.calls, []);

  const adapter = new MemFs(OP, RUN).adapter();
  const badAdapters: unknown[] = [
    null,
    { ...adapter, readdir: undefined },
    { ...adapter, force: () => true },
    (() => {
      const copy: Record<string, unknown> = { ...adapter };
      delete copy.chmod;
      return copy;
    })(),
  ];
  for (const fs of badAdapters) {
    assert.deepEqual(createToolDirectories(fs as ToolDirFs, plan), {
      ok: false,
      code: 'tool_dir_input_invalid',
    });
  }

  const cases: [string, (mem: MemFs) => void, string][] = [
    ['run dir missing', (m) => m.entries.delete(RUN), 'run_dir_unsafe'],
    [
      'run dir is a symlink',
      (m) => m.entries.set(RUN, { kind: 'symlink', target: '/x' }),
      'run_dir_unsafe',
    ],
    [
      'run dir group-readable',
      (m) => m.entries.set(RUN, { kind: 'directory', mode: 0o750 }),
      'run_dir_unsafe',
    ],
    [
      'run dir other owner',
      (m) =>
        (m.hooks.lstat = () => ({
          kind: 'directory',
          uid: OTHER,
          mode: 0o700,
          dev: 1n,
          ino: 1n,
          size: 0n,
          mtimeNs: 0n,
          ctimeNs: 0n,
        })),
      'run_dir_unsafe',
    ],
    [
      'run dir lstat throws',
      (m) =>
        (m.hooks.lstat = () => {
          throw new Error('EACCES');
        }),
      'tool_dir_io_error',
    ],
    [
      'bin exists',
      (m) => m.entries.set(`${RUN}/bin`, { kind: 'directory', mode: 0o700 }),
      'tool_dir_exists',
    ],
    [
      'kind dir exists',
      (m) => {
        m.hooks.mkdir = (path: string, mode: number) => {
          if (path.endsWith('/npm')) return 'exists';
          m.entries.set(path, { kind: 'directory', mode });
          return 'created';
        };
      },
      'tool_dir_exists',
    ],
    [
      'mkdir throws',
      (m) =>
        (m.hooks.mkdir = () => {
          throw new Error('ENOSPC');
        }),
      'tool_dir_io_error',
    ],
    ['mkdir odd answer', (m) => (m.hooks.mkdir = () => 'maybe'), 'tool_dir_io_error'],
    [
      'symlink throws',
      (m) =>
        (m.hooks.symlink = () => {
          throw new Error('EEXIST');
        }),
      'tool_dir_io_error',
    ],
    ['chmod ignored', (m) => (m.hooks.chmod = () => undefined), 'tool_dir_mismatch'],
    ['readlink differs', (m) => (m.hooks.readlink = () => '/elsewhere/npm'), 'tool_dir_mismatch'],
    ['readdir extra name', (m) => (m.hooks.readdir = () => ['npm', 'npx']), 'tool_dir_mismatch'],
    ['readdir not a list', (m) => (m.hooks.readdir = () => 'npm'), 'tool_dir_mismatch'],
  ];
  for (const [label, change, code] of cases) {
    const mem = new MemFs(OP, RUN);
    change(mem);
    const result = createToolDirectories(mem.adapter(), plan);
    assert.deepEqual(result, { ok: false, code }, label);
    assert.ok(Object.isFrozen(result));
  }
});

// ---------------------------------------------------------------------------
// Static source check
// ---------------------------------------------------------------------------

test('the module reads no environment, imports only pure siblings and starts nothing', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'orchestrator', 'tool-policy.ts'), 'utf8');
  assert.ok(!source.includes(['process', 'env'].join('.')));
  assert.doesNotMatch(source, /\bprocess\s*(\.\s*[A-Za-z_$]|\[)/);
  assert.doesNotMatch(source, /child_process|\bspawn|\bexec(File)?Sync\b/);
  assert.doesNotMatch(source, /\bglobalThis\b/);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./child-env.ts', './path-policy.ts']);
  assert.doesNotMatch(source, /from 'node:/);
});
