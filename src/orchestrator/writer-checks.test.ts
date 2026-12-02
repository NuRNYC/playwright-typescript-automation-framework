/**
 * Unit tests for the writer checks (ADR-0014 section 9). Process, `lsof`,
 * snapshot and clock behaviour are injected fakes; inventories are synthetic,
 * with real SHA-256 digests of fake contents. Every probe call is logged so
 * the tests can show that no later probe runs after a failure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { validateInventory, type Inventory } from './change-inventory.ts';
import {
  MAX_PROBE_ITEMS,
  WRITER_BLOCK_REASON,
  WRITER_CHECK_CODES,
  runWriterChecks,
  type WriterCheckResult,
  type WriterProbes,
} from './writer-checks.ts';

type Raw = Record<string, unknown>;
type Thunk = () => unknown;

const SELF = 4242;
const ALL_PROBES = ['groupMembers', 'openFileHolders', 'snapshot', 'waitQuietInterval', 'snapshot'];

function sha(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function file(path: string, content = '', overrides: Raw = {}): Raw {
  return {
    path,
    classification: 'tracked',
    kind: 'file',
    mode: 0o644,
    size: Buffer.byteLength(content, 'utf8'),
    sha256: sha(content),
    ...overrides,
  };
}

function link(path: string, target: string): Raw {
  return {
    path,
    classification: 'tracked',
    kind: 'symlink',
    mode: 0o755,
    size: Buffer.byteLength(target, 'utf8'),
    sha256: sha(target),
    target,
  };
}

function inv(...entries: Raw[]): Inventory {
  const result = validateInventory(entries);
  if (!result.ok) {
    assert.fail(JSON.stringify(result));
  }
  return result.inventory;
}

function stable(): Inventory {
  return inv(
    file('src/app.ts', 'app'),
    file('README.md', 'readme'),
    link('src/alias.ts', 'app.ts'),
  );
}

/** Successive return values, then a failure if called again. */
function sequence(...values: Thunk[]): Thunk {
  let i = 0;
  return () => {
    const next = values[i];
    i += 1;
    return next === undefined ? raise(new Error('called too often')) : next();
  };
}

function raise(value: unknown): never {
  throw value;
}

interface Fakes {
  readonly groupMembers?: Thunk;
  readonly openFileHolders?: Thunk;
  readonly snapshot?: Thunk;
  readonly waitQuietInterval?: Thunk;
}

/** Probes that pass unless overridden; each call is appended to `log`. */
function writerProbes(fakes: Fakes = {}, log: string[] = []): WriterProbes {
  const logged =
    (name: string, fake: Thunk): Thunk =>
    () => {
      log.push(name);
      return fake();
    };
  return {
    groupMembers: logged('groupMembers', fakes.groupMembers ?? (() => [])),
    openFileHolders: logged(
      'openFileHolders',
      fakes.openFileHolders ?? (() => [{ pid: SELF, inside: true }]),
    ),
    selfPid: SELF,
    snapshot: logged('snapshot', fakes.snapshot ?? stable),
    waitQuietInterval: logged('waitQuietInterval', fakes.waitQuietInterval ?? (() => undefined)),
  } as unknown as WriterProbes;
}

function run(fakes: Fakes = {}): { result: WriterCheckResult; log: string[] } {
  const log: string[] = [];
  return { result: runWriterChecks(writerProbes(fakes, log)), log };
}

function blockedWith(check: string): WriterCheckResult {
  return { ok: false, reason: 'writer_may_be_active', check } as WriterCheckResult;
}

/** The probes called up to and including the `count`-th one. */
function upTo(count: number): string[] {
  return ALL_PROBES.slice(0, count);
}

// ---------------------------------------------------------------------------
// Constants and success
// ---------------------------------------------------------------------------

test('the block reason and check codes are fixed and frozen', () => {
  assert.equal(WRITER_BLOCK_REASON, 'writer_may_be_active');
  assert.deepEqual(WRITER_CHECK_CODES, [
    'process_group_failed',
    'process_group_member',
    'lsof_failed',
    'open_file_holder',
    'snapshot_failed',
    'quiet_wait_failed',
    'snapshot_differs',
    'probe_failed',
  ]);
  assert.ok(Object.isFrozen(WRITER_CHECK_CODES));
  assert.equal(MAX_PROBE_ITEMS, 65_536);
});

test('all checks pass in the fixed order and return the second snapshot', () => {
  const first = stable();
  const second = stable();
  assert.notEqual(first, second);
  const { result, log } = run({
    snapshot: sequence(
      () => first,
      () => second,
    ),
  });
  assert.deepEqual(log, ALL_PROBES);
  assert.ok(result.ok);
  assert.equal(result.inventory, second);
  assert.deepEqual(Object.keys(result), ['ok', 'inventory']);
  assert.ok(Object.isFrozen(result));
  // The same inventory twice is identical too.
  const same = stable();
  assert.ok(run({ snapshot: () => same }).result.ok);
  assert.ok(run({ snapshot: () => inv() }).result.ok);
});

test('holders that are the orchestrator itself or lie outside the worktree do not block', () => {
  const holders = [
    { pid: SELF, inside: true },
    { pid: 99, inside: false },
    Object.assign(Object.create(null) as Raw, { pid: 100, inside: false }),
  ];
  const { result, log } = run({ openFileHolders: () => holders });
  assert.ok(result.ok);
  assert.deepEqual(log, ALL_PROBES);
  assert.ok(run({ openFileHolders: () => [] }).result.ok);
});

// ---------------------------------------------------------------------------
// The five section 9 cases
// ---------------------------------------------------------------------------

test('each section 9 writer case blocks with writer_may_be_active and stops the checks', () => {
  const cases: [string, Fakes, string, number][] = [
    ['surviving process-group member', { groupMembers: () => [31337] }, 'process_group_member', 1],
    [
      'lsof holder inside the worktree',
      { openFileHolders: () => [{ pid: 31337, inside: true }] },
      'open_file_holder',
      2,
    ],
    [
      'lsof failure',
      { openFileHolders: () => raise(new Error('lsof exited 1')) },
      'lsof_failed',
      2,
    ],
    [
      'two snapshot copies that differ',
      { snapshot: sequence(stable, () => inv(file('src/app.ts', 'app'))) },
      'snapshot_differs',
      5,
    ],
    [
      'a snapshot error',
      { snapshot: () => raise(new Error('inventory incomplete')) },
      'snapshot_failed',
      3,
    ],
  ];
  for (const [label, fakes, check, calls] of cases) {
    const { result, log } = run(fakes);
    assert.deepEqual(result, blockedWith(check), label);
    assert.deepEqual(log, upTo(calls), label);
    assert.ok(Object.isFrozen(result), label);
    assert.deepEqual(Object.keys(result), ['ok', 'reason', 'check'], label);
  }
});

test('any remaining group member blocks, the orchestrator itself included', () => {
  for (const members of [[1], [SELF], [7, 8, 9], [Number.MAX_SAFE_INTEGER]]) {
    const { result, log } = run({ groupMembers: () => members });
    assert.deepEqual(result, blockedWith('process_group_member'));
    assert.deepEqual(log, upTo(1));
  }
});

test('one foreign holder inside the worktree blocks among harmless ones', () => {
  const holders = [
    { pid: SELF, inside: true },
    { pid: 12, inside: false },
    { pid: 13, inside: true },
  ];
  const { result, log } = run({ openFileHolders: () => holders });
  assert.deepEqual(result, blockedWith('open_file_holder'));
  assert.deepEqual(log, upTo(2));
});

test('a failing probe blocks whatever it throws, and later probes are not called', () => {
  const thrown: unknown[] = [new Error('x'), new TypeError('x'), 'text', 0, null, undefined, {}];
  for (const value of thrown) {
    const group = run({ groupMembers: () => raise(value) });
    assert.deepEqual(group.result, blockedWith('process_group_failed'));
    assert.deepEqual(group.log, upTo(1));
    const lsof = run({ openFileHolders: () => raise(value) });
    assert.deepEqual(lsof.result, blockedWith('lsof_failed'));
    assert.deepEqual(lsof.log, upTo(2));
    const firstSnapshot = run({ snapshot: () => raise(value) });
    assert.deepEqual(firstSnapshot.result, blockedWith('snapshot_failed'));
    assert.deepEqual(firstSnapshot.log, upTo(3));
    const wait = run({ waitQuietInterval: () => raise(value) });
    assert.deepEqual(wait.result, blockedWith('quiet_wait_failed'));
    assert.deepEqual(wait.log, upTo(4));
    const secondSnapshot = run({ snapshot: sequence(stable, () => raise(value)) });
    assert.deepEqual(secondSnapshot.result, blockedWith('snapshot_failed'));
    assert.deepEqual(secondSnapshot.log, upTo(5));
  }
});

test('any difference between the two snapshot copies blocks', () => {
  const variants: Inventory[] = [
    inv(file('src/app.ts', 'app v2'), file('README.md', 'readme'), link('src/alias.ts', 'app.ts')),
    inv(
      file('src/app.ts', 'app', { mode: 0o755 }),
      file('README.md', 'readme'),
      link('src/alias.ts', 'app.ts'),
    ),
    inv(
      file('src/app.ts', 'app', { classification: 'ignored' }),
      file('README.md', 'readme'),
      link('src/alias.ts', 'app.ts'),
    ),
    inv(file('src/app.ts', 'app'), file('README.md', 'readme'), link('src/alias.ts', 'other.ts')),
    inv(file('src/app.ts', 'app'), file('README.md', 'readme')),
    inv(
      file('src/app.ts', 'app'),
      file('README.md', 'readme'),
      link('src/alias.ts', 'app.ts'),
      file('test-results/late.json', '{}'),
    ),
    inv(),
  ];
  for (const variant of variants) {
    const { result, log } = run({ snapshot: sequence(stable, () => variant) });
    assert.deepEqual(result, blockedWith('snapshot_differs'));
    assert.deepEqual(log, ALL_PROBES);
  }
});

test('a writer still active during the quiet interval is caught by the clock-separated copies', () => {
  const QUIET_MS = 500;
  const scenario = (writerStopsAt: number): WriterCheckResult => {
    let now = 0;
    // The fake writer appends one byte per millisecond until it stops.
    const snapshot = (): Inventory =>
      inv(file('notes.txt', 'x'.repeat(Math.min(now, writerStopsAt))));
    return run({
      snapshot,
      waitQuietInterval: () => {
        now += QUIET_MS;
      },
    }).result;
  };
  assert.deepEqual(scenario(300), blockedWith('snapshot_differs'));
  assert.deepEqual(scenario(10_000), blockedWith('snapshot_differs'));
  assert.ok(scenario(0).ok);
});

// ---------------------------------------------------------------------------
// Malformed probe data
// ---------------------------------------------------------------------------

test('malformed process-group data blocks with probe_failed before any later probe', () => {
  let read = 0;
  const accessor: unknown[] = [];
  Object.defineProperty(accessor, '0', {
    enumerable: true,
    get: () => {
      read += 1;
      return 1;
    },
  });
  const sparse: unknown[] = [];
  sparse[1] = 5;
  class Members extends Array<number> {}
  const subclass = new Members();
  const extra: unknown[] = [];
  (extra as unknown as Raw).note = 1;
  const malformed: unknown[] = [
    undefined,
    null,
    'none',
    0,
    { length: 0 },
    new Set<number>(),
    [0],
    [-1],
    [1.5],
    ['123'],
    [Number.NaN],
    [2 ** 53],
    accessor,
    sparse,
    subclass,
    extra,
    Promise.resolve([]),
    new Array<number>(MAX_PROBE_ITEMS + 1).fill(1),
  ];
  for (const value of malformed) {
    const { result, log } = run({ groupMembers: () => value });
    assert.deepEqual(result, blockedWith('probe_failed'));
    assert.deepEqual(log, upTo(1));
  }
  assert.equal(read, 0);
});

test('malformed lsof data blocks with probe_failed before any snapshot', () => {
  let read = 0;
  const accessorPid = { inside: true };
  Object.defineProperty(accessorPid, 'pid', {
    enumerable: true,
    get: () => {
      read += 1;
      return SELF;
    },
  });
  class Holder {
    pid = 13;
    inside = false;
  }
  const malformed: unknown[] = [
    undefined,
    null,
    { pid: 13, inside: true },
    [null],
    [[13, true]],
    [{ pid: 13 }],
    [{ inside: false }],
    [{ pid: 13, inside: 'no' }],
    [{ pid: 13, inside: 0 }],
    [{ pid: 0, inside: false }],
    [{ pid: '13', inside: false }],
    [{ pid: 13, inside: false, cwd: '/somewhere' }],
    [accessorPid],
    [new Holder()],
    Promise.resolve([]),
  ];
  for (const [index, value] of malformed.entries()) {
    const { result, log } = run({ openFileHolders: () => value });
    assert.deepEqual(result, blockedWith('probe_failed'), `case ${String(index)}`);
    assert.deepEqual(log, upTo(2));
  }
  assert.equal(read, 0);
});

test('a snapshot that validateInventory did not issue blocks with probe_failed', () => {
  const real = stable();
  const forged: unknown[] = [
    undefined,
    null,
    { entries: [] },
    { entries: real.entries },
    { ...real },
    real.entries,
    Promise.resolve(real),
  ];
  for (const value of forged) {
    const first = run({ snapshot: () => value });
    assert.deepEqual(first.result, blockedWith('probe_failed'));
    assert.deepEqual(first.log, upTo(3));
    const second = run({
      snapshot: sequence(
        () => real,
        () => value,
      ),
    });
    assert.deepEqual(second.result, blockedWith('probe_failed'));
    assert.deepEqual(second.log, upTo(5));
  }
});

test('a quiet-interval wait that returns a value did not wait synchronously and blocks', () => {
  for (const value of [Promise.resolve(), 0, null, false, 'done']) {
    const { result, log } = run({ waitQuietInterval: () => value });
    assert.deepEqual(result, blockedWith('probe_failed'));
    assert.deepEqual(log, upTo(4));
  }
});

// ---------------------------------------------------------------------------
// Probe object
// ---------------------------------------------------------------------------

test('a malformed probe object throws TypeError before any probe is called', () => {
  const log: string[] = [];
  const good = (): Raw => ({ ...(writerProbes({}, log) as unknown as Raw) });
  let read = 0;
  const accessor = good();
  Object.defineProperty(accessor, 'snapshot', {
    get: () => {
      read += 1;
      return stable;
    },
  });
  const missing = good();
  delete missing.waitQuietInterval;
  const inherited = Object.create(good()) as Raw;
  const bad: unknown[] = [
    null,
    undefined,
    'probes',
    [],
    missing,
    inherited,
    accessor,
    { ...good(), groupMembers: [] },
    { ...good(), selfPid: 0 },
    { ...good(), selfPid: -1 },
    { ...good(), selfPid: 1.5 },
    { ...good(), selfPid: '4242' },
    { ...good(), selfPid: undefined },
  ];
  for (const probes of bad) {
    assert.throws(() => runWriterChecks(probes as WriterProbes), TypeError);
  }
  assert.equal(read, 0);
  assert.deepEqual(log, []);
});

test('no result passes unless every check passed', () => {
  // Each single misbehaviour, one at a time, must block.
  const single: Fakes[] = [
    { groupMembers: () => [1] },
    { groupMembers: () => raise('x') },
    { groupMembers: () => ({}) },
    { openFileHolders: () => [{ pid: 1, inside: true }] },
    { openFileHolders: () => raise('x') },
    { openFileHolders: () => [{}] },
    { snapshot: () => raise('x') },
    { snapshot: () => ({ entries: [] }) },
    { snapshot: sequence(stable, () => inv()) },
    { waitQuietInterval: () => raise('x') },
    { waitQuietInterval: () => Promise.resolve() },
  ];
  for (const fakes of single) {
    const { result } = run(fakes);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, WRITER_BLOCK_REASON);
      assert.ok((WRITER_CHECK_CODES as readonly string[]).includes(result.check));
    }
  }
});
