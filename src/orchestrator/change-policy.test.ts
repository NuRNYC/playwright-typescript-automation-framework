/**
 * Unit tests for the offline change policy (ADR-0014 sections 4 and 9).
 * Synthetic inventories only: entries carry real SHA-256 digests of fake
 * contents, and every filesystem observation is an injected fake. Expected
 * results are written by hand from the section 9 rules.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { validateInventory, type Inventory } from './change-inventory.ts';
import { MATCH_WORK_LIMIT } from './path-policy.ts';
import {
  CHANGE_POLICY_REASONS,
  CHANGE_RULES,
  CHANGE_TYPES,
  COPY_PROVENANCE_VERIFIED,
  MAX_COPY_CLAIMS,
  GENERATED_OUTPUT_PROBLEMS,
  MAX_GENERATED_OUTPUT_DIRS,
  RESOLVED_LOCATIONS,
  RULE_REASONS,
  checkBaseline,
  checkCleanup,
  classifyRound,
  validateGeneratedOutputDirs,
  type BaselineProbes,
  type CleanupProbes,
  type GeneratedOutputDirs,
  type RoundInput,
  type CopyClaim,
  type RoundProbes,
  type RoundResult,
  type VerifierOutputSet,
} from './change-policy.ts';

type Raw = Record<string, unknown>;
type ProbeName = keyof RoundProbes;
type Fake = (path: string) => unknown;

const COMBINING_ACUTE = String.fromCharCode(0x301);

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

function link(path: string, target: string, overrides: Raw = {}): Raw {
  return {
    path,
    classification: 'tracked',
    kind: 'symlink',
    mode: 0o755,
    size: Buffer.byteLength(target, 'utf8'),
    sha256: sha(target),
    target,
    ...overrides,
  };
}

function inv(...entries: Raw[]): Inventory {
  const result = validateInventory(entries);
  if (!result.ok) {
    assert.fail(JSON.stringify(result));
  }
  return result.inventory;
}

function outputDirs(list: readonly string[]): GeneratedOutputDirs {
  const result = validateGeneratedOutputDirs(list.slice());
  if (!result.ok) {
    assert.fail(JSON.stringify(result));
  }
  return result.outputDirs;
}

const DIRS = outputDirs(['test-results', 'playwright-report']);

/** Round probes answering `inside` unless overridden; every call is logged. */
function probes(overrides: Partial<Record<ProbeName, Fake>> = {}, log: string[] = []): RoundProbes {
  const make =
    (name: ProbeName) =>
    (path: string): unknown => {
      log.push(`${name} ${path}`);
      const fake = overrides[name];
      return fake === undefined ? 'inside' : fake(path);
    };
  return {
    parentLocation: make('parentLocation'),
    symlinkLocation: make('symlinkLocation'),
    directoryLocation: make('directoryLocation'),
  } as unknown as RoundProbes;
}

/** A fake answering `value` for `path` and `inside` for everything else. */
function at(path: string, value: unknown): Fake {
  return (p) => (p === path ? value : 'inside');
}

function raise(value: unknown): never {
  throw value;
}

interface RoundOptions {
  readonly previous: Inventory;
  readonly afterChild?: Inventory;
  readonly afterVerification?: Inventory;
  readonly allowed?: readonly string[];
  readonly risk?: 'normal' | 'high';
  readonly dirs?: GeneratedOutputDirs;
  readonly probes?: RoundProbes;
  readonly workLimit?: number;
  readonly copyClaims?: readonly CopyClaim[];
}

function round(options: RoundOptions): RoundResult {
  const afterChild = options.afterChild ?? options.previous;
  return classifyRound({
    previous: options.previous,
    afterChild,
    afterVerification: options.afterVerification ?? afterChild,
    scope: { risk: options.risk ?? 'normal', allowedPaths: options.allowed ?? ['**'] },
    generatedOutputDirs: options.dirs ?? DIRS,
    probes: options.probes ?? probes(),
    ...(options.workLimit === undefined ? {} : { workLimit: options.workLimit }),
    ...(options.copyClaims === undefined ? {} : { copyClaims: options.copyClaims }),
  });
}

interface Blocked {
  readonly reason: string;
  readonly findings: string[];
}

function blocked(result: { readonly ok: boolean }): Blocked {
  const value = result as {
    ok: boolean;
    reason?: string;
    findings?: readonly { rule: string; change: string; path: string }[];
  };
  if (value.ok || value.reason === undefined || value.findings === undefined) {
    return assert.fail(`expected a block, got ${JSON.stringify(result)}`);
  }
  return {
    reason: value.reason,
    findings: value.findings.map((f) => `${f.rule} ${f.change} ${f.path}`),
  };
}

function accepted(result: RoundResult): Extract<RoundResult, { ok: true }> {
  if (!result.ok) {
    return assert.fail(JSON.stringify(result));
  }
  return result;
}

function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return true;
  }
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen);
}

/** The five ordinary change classes under `prefix`. */
function classes(prefix: string): { previous: Inventory; afterChild: Inventory } {
  return {
    previous: inv(
      file(`${prefix}/app.ts`, 'app'),
      file(`${prefix}/cls.ts`, 'cls'),
      file(`${prefix}/mode.ts`, 'mode'),
      file(`${prefix}/old.ts`, 'old'),
    ),
    afterChild: inv(
      file(`${prefix}/app.ts`, 'app v2'),
      file(`${prefix}/cls.ts`, 'cls', { classification: 'ignored' }),
      file(`${prefix}/mode.ts`, 'mode', { mode: 0o755 }),
      file(`${prefix}/new.ts`, 'new'),
    ),
  };
}

/** Fakes that must all count as unresolved. */
const UNRESOLVED_FAKES: readonly Fake[] = [
  () => 'unknown',
  () => raise(new Error('probe failed')),
  () => raise(42),
  () => raise(null),
  () => raise(undefined),
  () => 'Inside',
  () => 'inside ',
  () => true,
  () => undefined,
  () => ({ location: 'inside' }),
  () => Promise.resolve('inside'),
];

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

test('reasons, change types, rules and locations are frozen in their documented order', () => {
  assert.deepEqual(CHANGE_POLICY_REASONS, ['unclear_origin', 'symlink_escape', 'path_violation']);
  assert.deepEqual(CHANGE_TYPES, ['added', 'modified', 'deleted', 'none', 'copy_source']);
  assert.deepEqual(RESOLVED_LOCATIONS, ['inside', 'outside', 'unknown']);
  assert.equal(MAX_GENERATED_OUTPUT_DIRS, 64);
  for (const list of [
    CHANGE_POLICY_REASONS,
    CHANGE_TYPES,
    CHANGE_RULES,
    RESOLVED_LOCATIONS,
    GENERATED_OUTPUT_PROBLEMS,
    RULE_REASONS,
  ]) {
    assert.ok(Object.isFrozen(list));
  }
  assert.deepEqual(Object.keys(RULE_REASONS), [...CHANGE_RULES]);
  assert.equal(new Set(CHANGE_RULES).size, CHANGE_RULES.length);
  const reasons: readonly string[] = CHANGE_POLICY_REASONS;
  for (const rule of CHANGE_RULES) {
    assert.ok(reasons.includes(RULE_REASONS[rule]), rule);
  }
  assert.deepEqual(
    CHANGE_RULES.filter((rule) => RULE_REASONS[rule] === 'symlink_escape'),
    ['symlink_outside', 'symlink_unresolved', 'parent_outside', 'parent_unresolved'],
  );
});

// ---------------------------------------------------------------------------
// Generated-output directories
// ---------------------------------------------------------------------------

test('a valid generated-output list is sorted, frozen and accepted', () => {
  const result = validateGeneratedOutputDirs(['unit-results', 'test-results', 'playwright-report']);
  assert.ok(result.ok);
  assert.deepEqual(result.outputDirs.dirs, ['playwright-report', 'test-results', 'unit-results']);
  assert.ok(isDeepFrozen(result));
  const empty = validateGeneratedOutputDirs([]);
  assert.ok(empty.ok);
  assert.deepEqual(empty.outputDirs.dirs, []);
});

test('an invalid generated-output list fails closed with fixed codes at indices', () => {
  const nonNfc = `caf${'e'}${COMBINING_ACUTE}`;
  const cases: [unknown, string[]][] = [
    ['test-results', ['not-array@null']],
    [null, ['not-array@null']],
    [{ 0: 'test-results', length: 1 }, ['not-array@null']],
    [Array.from({ length: 65 }, (_, i) => `out${String(i)}`), ['too-many-dirs@null']],
    [[1], ['not-string@0']],
    [['test-results/*'], ['path-wildcard@0']],
    [['**'], ['path-wildcard@0']],
    [['/abs'], ['path-invalid@0']],
    [['a/../b'], ['path-invalid@0']],
    [['./a'], ['path-invalid@0']],
    [['a//b'], ['path-invalid@0']],
    [['a/'], ['path-invalid@0']],
    [[''], ['path-invalid@0']],
    [['a\\b'], ['path-invalid@0']],
    [['a\u0000b'], ['path-invalid@0']],
    [['a\u007fb'], ['path-invalid@0']],
    [[nonNfc], ['path-invalid@0']],
    [['\ud800'], ['path-invalid@0']],
    [['test-results', 'test-results'], ['duplicate-dir@1']],
    [['test-results', 'Test-Results'], ['duplicate-dir@1']],
    [['out/sub', 'out'], ['nested-dir@1']],
    [
      ['a', 3, 'b*', '/x'],
      ['not-string@1', 'path-wildcard@2', 'path-invalid@3'],
    ],
  ];
  for (const [input, expected] of cases) {
    const result = validateGeneratedOutputDirs(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    if (!result.ok) {
      assert.deepEqual(
        result.problems.map((p) => `${p.code}@${String(p.index)}`),
        expected,
        JSON.stringify(input),
      );
      assert.ok(isDeepFrozen(result));
      for (const problem of result.problems) {
        assert.deepEqual(Object.keys(problem), ['code', 'index']);
      }
    }
  }
});

test('generated-output lists with unusual array structure are refused without reading accessors', () => {
  let read = 0;
  const accessor: unknown[] = ['test-results'];
  Object.defineProperty(accessor, '1', {
    enumerable: true,
    get: () => {
      read += 1;
      return 'playwright-report';
    },
  });
  class Dirs extends Array<string> {}
  const subclass = new Dirs();
  subclass.push('test-results');
  const extra: unknown[] = ['test-results'];
  (extra as unknown as Raw).note = 'x';
  const sparse: unknown[] = ['a'];
  sparse[2] = 'b';
  const cases: [unknown, string][] = [
    [accessor, 'unsupported-structure'],
    [subclass, 'unsupported-structure'],
    [extra, 'unsupported-structure'],
    [sparse, 'sparse-array'],
  ];
  for (const [input, code] of cases) {
    const result = validateGeneratedOutputDirs(input);
    assert.ok(!result.ok);
    assert.deepEqual(result.problems, [{ code, index: null }]);
  }
  assert.equal(read, 0);
});

test('classifyRound accepts only an issued generated-output list', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const log: string[] = [];
  assert.throws(
    () => round({ previous, dirs: { dirs: ['test-results'] }, probes: probes({}, log) }),
    TypeError,
  );
  assert.throws(
    () => round({ previous, dirs: Object.freeze({ dirs: DIRS.dirs }), probes: probes({}, log) }),
    TypeError,
  );
  assert.deepEqual(log, []);
});

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

function baselineProbes(fake: Fake, log: string[] = []): BaselineProbes {
  return {
    symlinkLocation: (path: string): unknown => {
      log.push(path);
      return fake(path);
    },
  } as unknown as BaselineProbes;
}

test('a baseline whose symlinks resolve inside passes; only symlinks are observed', () => {
  const log: string[] = [];
  const baseline = inv(
    file('src/app.ts', 'app'),
    link('src/alias.ts', 'app.ts'),
    link('docs/current', 'adr'),
  );
  assert.deepEqual(
    checkBaseline(
      baseline,
      baselineProbes(() => 'inside', log),
    ),
    { ok: true },
  );
  assert.deepEqual(log, ['docs/current', 'src/alias.ts']);
  assert.deepEqual(
    checkBaseline(
      inv(file('a.txt')),
      baselineProbes(() => 'outside'),
    ),
    {
      ok: true,
    },
  );
  assert.deepEqual(
    checkBaseline(
      inv(),
      baselineProbes(() => 'outside'),
    ),
    { ok: true },
  );
});

test('a baseline symlink resolving outside the worktree blocks with symlink_escape', () => {
  const baseline = inv(
    file('src/app.ts', 'app'),
    link('node_modules/.bin/tool', '/opt/shared/tool'),
    link('src/alias.ts', 'app.ts'),
  );
  const result = checkBaseline(baseline, baselineProbes(at('node_modules/.bin/tool', 'outside')));
  assert.deepEqual(blocked(result), {
    reason: 'symlink_escape',
    findings: ['symlink_outside none node_modules/.bin/tool'],
  });
});

test('an unresolvable baseline symlink blocks: unknown, any throw or a malformed answer', () => {
  const baseline = inv(link('vendor/lib', '../lib'));
  for (const fake of UNRESOLVED_FAKES) {
    assert.deepEqual(blocked(checkBaseline(baseline, baselineProbes(fake))), {
      reason: 'symlink_escape',
      findings: ['symlink_unresolved none vendor/lib'],
    });
  }
});

test('checkBaseline lists every escaping symlink in path order', () => {
  const baseline = inv(link('z/link', '/z'), link('a/link', '/a'), link('m/link', 'm'));
  const result = checkBaseline(
    baseline,
    baselineProbes((path) => (path === 'm/link' ? 'inside' : path === 'z/link' ? 'x' : 'outside')),
  );
  assert.deepEqual(blocked(result).findings, [
    'symlink_outside none a/link',
    'symlink_unresolved none z/link',
  ]);
});

test('checkBaseline refuses unissued inventories and malformed probes before observing', () => {
  const log: string[] = [];
  const good = baselineProbes(() => 'inside', log);
  const forged = { entries: [link('a', '/outside')] } as unknown as Inventory;
  assert.throws(() => checkBaseline(forged, good), TypeError);
  assert.throws(() => checkBaseline(null as unknown as Inventory, good), TypeError);
  const baseline = inv(link('a', 'b'));
  let read = 0;
  const accessor = {};
  Object.defineProperty(accessor, 'symlinkLocation', {
    get: () => {
      read += 1;
      return () => 'inside';
    },
  });
  for (const bad of [{}, { symlinkLocation: 'inside' }, accessor, null, [() => 'inside']]) {
    assert.throws(() => checkBaseline(baseline, bad as unknown as BaselineProbes), TypeError);
  }
  assert.equal(read, 0);
  assert.deepEqual(log, []);
});

// ---------------------------------------------------------------------------
// Child changes
// ---------------------------------------------------------------------------

test('a round without changes passes with no child changes and no outputs', () => {
  const previous = inv(file('src/app.ts', 'app'), link('src/alias.ts', 'app.ts'));
  const result = accepted(round({ previous, allowed: [] }));
  assert.deepEqual(result.childChanges, []);
  assert.deepEqual(result.verifierOutputs, []);
});

test('added, modified, mode-only, classification-only and deleted paths in scope pass', () => {
  const { previous, afterChild } = classes('src');
  const result = accepted(round({ previous, afterChild, allowed: ['src/**'] }));
  assert.deepEqual(result.childChanges, [
    { path: 'src/app.ts', change: 'modified' },
    { path: 'src/cls.ts', change: 'modified' },
    { path: 'src/mode.ts', change: 'modified' },
    { path: 'src/new.ts', change: 'added' },
    { path: 'src/old.ts', change: 'deleted' },
  ]);
});

test('every ordinary change class outside scope is a path_violation', () => {
  const { previous, afterChild } = classes('lib');
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['src/**'] })), {
    reason: 'path_violation',
    findings: [
      'outside_scope modified lib/app.ts',
      'outside_scope modified lib/cls.ts',
      'outside_scope modified lib/mode.ts',
      'outside_scope added lib/new.ts',
      'outside_scope deleted lib/old.ts',
    ],
  });
});

test('a rename is checked as a removal plus an addition: both paths must be allowed', () => {
  const previous = inv(file('src/a.ts', 'body'));
  const afterChild = inv(file('lib/a.ts', 'body'));
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['src/**'] })).findings, [
    'outside_scope added lib/a.ts',
  ]);
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['lib/**'] })).findings, [
    'outside_scope deleted src/a.ts',
  ]);
  assert.deepEqual(
    accepted(round({ previous, afterChild, allowed: ['lib/**', 'src/**'] })).childChanges,
    [
      { path: 'lib/a.ts', change: 'added' },
      { path: 'src/a.ts', change: 'deleted' },
    ],
  );
});

test('a copy is only an addition: its destination is checked, its unchanged source is not', () => {
  const previous = inv(file('src/a.ts', 'body'));
  const afterChild = inv(file('lib/a.ts', 'body'), file('src/a.ts', 'body'));
  assert.deepEqual(accepted(round({ previous, afterChild, allowed: ['lib/**'] })).childChanges, [
    { path: 'lib/a.ts', change: 'added' },
  ]);
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['src/**'] })).findings, [
    'outside_scope added lib/a.ts',
  ]);
});

test('every symlink change is a violation whatever allowed_paths says', () => {
  const previous = inv(
    file('src/f.ts', 'f'),
    link('src/gone', 'a.ts'),
    link('src/moded', 'a.ts'),
    link('src/retarget', 'a.ts'),
    link('src/tofile', 'a.ts'),
  );
  const afterChild = inv(
    link('src/f.ts', 'a.ts'),
    link('src/moded', 'a.ts', { mode: 0o700 }),
    link('src/new-link', 'a.ts'),
    link('src/retarget', 'b.ts'),
    file('src/tofile', 'x'),
  );
  const allowed = [
    '**',
    'src/**',
    'src/f.ts',
    'src/gone',
    'src/moded',
    'src/new-link',
    'src/retarget',
    'src/tofile',
  ];
  const log: string[] = [];
  const result = round({ previous, afterChild, allowed, risk: 'high', probes: probes({}, log) });
  assert.deepEqual(blocked(result), {
    reason: 'path_violation',
    findings: [
      'symlink_change modified src/f.ts',
      'symlink_change deleted src/gone',
      'symlink_change modified src/moded',
      'symlink_change added src/new-link',
      'symlink_change modified src/retarget',
      'symlink_change modified src/tofile',
    ],
  });
  assert.deepEqual(
    log.filter((line) => line.startsWith('symlinkLocation')),
    [
      'symlinkLocation src/f.ts',
      'symlinkLocation src/moded',
      'symlinkLocation src/new-link',
      'symlinkLocation src/retarget',
    ],
  );
});

test('a child symlink resolving outside, or unresolvable, is a symlink_escape', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const afterChild = inv(file('src/app.ts', 'app'), link('src/escape', '/etc'));
  const outside = round({
    previous,
    afterChild,
    allowed: ['src/**'],
    probes: probes({ symlinkLocation: () => 'outside' }),
  });
  assert.deepEqual(blocked(outside), {
    reason: 'symlink_escape',
    findings: ['symlink_outside added src/escape', 'symlink_change added src/escape'],
  });
  for (const fake of UNRESOLVED_FAKES) {
    const result = round({
      previous,
      afterChild,
      allowed: ['src/**'],
      probes: probes({ symlinkLocation: fake }),
    });
    assert.deepEqual(blocked(result), {
      reason: 'symlink_escape',
      findings: ['symlink_unresolved added src/escape', 'symlink_change added src/escape'],
    });
  }
});

test('protected paths need risk high and an exact literal entry; wildcards never authorize them', () => {
  const cases: [string, string[], 'normal' | 'high', string][] = [
    ['.github/workflows/ci.yml', ['.github/**'], 'high', 'protected_needs_literal_entry'],
    [
      '.github/workflows/ci.yml',
      ['.github/workflows/*.yml'],
      'high',
      'protected_needs_literal_entry',
    ],
    [
      '.github/workflows/ci.yml',
      ['.github/workflows/ci.yml'],
      'normal',
      'protected_needs_high_risk',
    ],
    ['.github/workflows/ci.yml', ['.github/workflows/ci.yml'], 'high', 'ok'],
    [
      '.github/workflows/ci.yml',
      ['.GitHub/workflows/ci.yml'],
      'high',
      'protected_needs_literal_entry',
    ],
    ['.GitHub/workflows/ci.yml', ['.GitHub/**'], 'high', 'protected_needs_literal_entry'],
    [
      '.GitHub/workflows/ci.yml',
      ['.GitHub/workflows/ci.yml'],
      'normal',
      'protected_needs_high_risk',
    ],
    ['package.json', ['*.json'], 'high', 'protected_needs_literal_entry'],
    ['package.json', ['**'], 'high', 'protected_needs_literal_entry'],
    ['package.json', ['package.json'], 'normal', 'protected_needs_high_risk'],
    ['package.json', ['package.json'], 'high', 'ok'],
    ['docs/adr/0099-x.md', ['docs/**'], 'normal', 'protected_needs_high_risk'],
    ['docs/adr/0099-x.md', ['docs/**'], 'high', 'protected_needs_literal_entry'],
    ['docs/adr/0099-x.md', ['docs/adr/0099-x.md'], 'high', 'ok'],
    ['.env.local', ['.env.local'], 'normal', 'protected_needs_high_risk'],
    ['.env.local', ['.env*'], 'high', 'protected_needs_literal_entry'],
    ['.npmrc', ['src/**'], 'normal', 'protected_needs_high_risk'],
    ['playwright/.auth/user.json', ['playwright/**'], 'high', 'protected_needs_literal_entry'],
    ['playwright/.auth/user.json', ['playwright/.auth/user.json'], 'high', 'ok'],
    ['docs/guide.md', ['docs/**'], 'normal', 'ok'],
    ['src/.npmrc', ['src/**'], 'normal', 'outside_scope'],
  ];
  for (const [path, allowed, risk, expected] of cases) {
    const result = round({ previous: inv(), afterChild: inv(file(path, 'x')), allowed, risk });
    const label = `${path} ${allowed.join(',')} ${risk}`;
    if (expected === 'ok') {
      assert.deepEqual(accepted(result).childChanges, [{ path, change: 'added' }], label);
    } else {
      assert.deepEqual(
        blocked(result),
        { reason: 'path_violation', findings: [`${expected} added ${path}`] },
        label,
      );
    }
  }
  const modified = round({
    previous: inv(file('package.json', '{}')),
    afterChild: inv(file('package.json', '{}', { mode: 0o600 })),
    allowed: ['package.json'],
    risk: 'normal',
  });
  assert.deepEqual(blocked(modified).findings, ['protected_needs_high_risk modified package.json']);
});

test('an empty allowed_paths list makes every change in every class a violation', () => {
  const { previous, afterChild } = classes('src');
  const withLink = inv(...afterChild.entries.map((e) => ({ ...e })), link('src/link', 'app.ts'));
  assert.deepEqual(blocked(round({ previous, afterChild: withLink, allowed: [] })), {
    reason: 'path_violation',
    findings: [
      'plan_only_task modified src/app.ts',
      'plan_only_task modified src/cls.ts',
      'symlink_change added src/link',
      'plan_only_task added src/link',
      'plan_only_task modified src/mode.ts',
      'plan_only_task added src/new.ts',
      'plan_only_task deleted src/old.ts',
    ],
  });
});

test('child changes in ignored and generated-output paths get no exemption', () => {
  const previous = inv(
    file('src/app.ts', 'app'),
    file('node_modules/pkg/index.js', 'v1', { classification: 'ignored' }),
  );
  const afterChild = inv(
    file('src/app.ts', 'app'),
    file('node_modules/pkg/index.js', 'v2', { classification: 'ignored' }),
    file('test-results/report.json', '{}', { classification: 'ignored' }),
  );
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['src/**'] })), {
    reason: 'path_violation',
    findings: [
      'outside_scope modified node_modules/pkg/index.js',
      'outside_scope added test-results/report.json',
    ],
  });
  const allowed = ['src/**', 'test-results/**', 'node_modules/**'];
  const result = accepted(round({ previous, afterChild, allowed }));
  assert.deepEqual(result.childChanges, [
    { path: 'node_modules/pkg/index.js', change: 'modified' },
    { path: 'test-results/report.json', change: 'added' },
  ]);
  assert.deepEqual(result.verifierOutputs, []);
});

test('two changed paths with the same case key are a case_collision, even when allowed', () => {
  const previous = inv(file('docs/Readme.md', 'r'));
  const afterChild = inv(file('docs/README.md', 'r'));
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['docs/*.md'] })), {
    reason: 'path_violation',
    findings: ['case_collision added docs/README.md', 'case_collision deleted docs/Readme.md'],
  });
  const sharp = String.fromCharCode(0xdf);
  const german = round({
    previous: inv(file(`src/Stra${sharp}e.ts`, 's')),
    afterChild: inv(file('src/STRASSE.ts', 's')),
    allowed: ['src/**'],
  });
  assert.deepEqual(blocked(german).findings, [
    'case_collision added src/STRASSE.ts',
    `case_collision deleted src/Stra${sharp}e.ts`,
  ]);
});

test('a changed path whose parent resolves outside is a symlink_escape, deletions included', () => {
  const previous = inv(file('src/a.ts', 'a'), file('src/old.ts', 'o'));
  const afterChild = inv(file('src/a.ts', 'a'), file('src/escaped.ts', 'e'));
  const result = round({
    previous,
    afterChild,
    allowed: ['src/**'],
    probes: probes({ parentLocation: () => 'outside' }),
  });
  assert.deepEqual(blocked(result), {
    reason: 'symlink_escape',
    findings: ['parent_outside added src/escaped.ts', 'parent_outside deleted src/old.ts'],
  });
});

test('an unresolvable parent fails closed: unknown, any throw or a malformed answer', () => {
  const previous = inv();
  const afterChild = inv(file('src/new.ts', 'n'));
  for (const fake of UNRESOLVED_FAKES) {
    const result = round({
      previous,
      afterChild,
      allowed: ['src/**'],
      probes: probes({ parentLocation: fake }),
    });
    assert.deepEqual(blocked(result), {
      reason: 'symlink_escape',
      findings: ['parent_unresolved added src/new.ts'],
    });
  }
});

test('observations run in a fixed order: directories, then each child change in path order', () => {
  const log: string[] = [];
  const previous = inv(file('src/b.ts', 'b'), link('src/link', 'b.ts'));
  const afterChild = inv(file('src/a.ts', 'a'), link('src/link', 'a.ts'), file('src/c.ts', 'c'));
  round({ previous, afterChild, allowed: ['src/**'], probes: probes({}, log) });
  assert.deepEqual(log, [
    'directoryLocation playwright-report',
    'directoryLocation test-results',
    'parentLocation src/a.ts',
    'parentLocation src/b.ts',
    'parentLocation src/c.ts',
    'symlinkLocation src/link',
    'parentLocation src/link',
  ]);
});

// ---------------------------------------------------------------------------
// Work budget
// ---------------------------------------------------------------------------

test('one work budget is shared by every child change in a round', () => {
  // 'src/a.ts': 9 (protection) + 17 (literal match) = 26 units.
  // 'src/b.ts': 9 + 17 (no match against src/a.ts) + 17 (match) = 43 units.
  const previous = inv();
  const afterChild = inv(file('src/a.ts', 'a'), file('src/b.ts', 'b'));
  const allowed = ['src/a.ts', 'src/b.ts'];
  assert.ok(round({ previous, afterChild, allowed, workLimit: 69 }).ok);
  assert.deepEqual(blocked(round({ previous, afterChild, allowed, workLimit: 68 })), {
    reason: 'path_violation',
    findings: ['match_too_complex added src/b.ts'],
  });
  const log: string[] = [];
  const early = round({ previous, afterChild, allowed, workLimit: 25, probes: probes({}, log) });
  assert.deepEqual(blocked(early).findings, ['match_too_complex added src/a.ts']);
  // Authorization stops; the other checks still run for later paths.
  assert.ok(log.includes('parentLocation src/b.ts'));
});

test('exhausting the default budget fails closed and authorizes nothing further', () => {
  const entries = Array.from({ length: 400 }, (_, i) =>
    file(`lib/f${String(i).padStart(4, '0')}.ts`, String(i)),
  );
  const allowed = Array.from({ length: 300 }, (_, i) => `src/e${String(i).padStart(3, '0')}.ts`);
  const log: string[] = [];
  const result = round({
    previous: inv(),
    afterChild: inv(...entries),
    allowed,
    probes: probes({}, log),
  });
  const { reason, findings } = blocked(result);
  assert.equal(reason, 'path_violation');
  const last = findings[findings.length - 1] ?? '';
  assert.match(last, /^match_too_complex added lib\/f\d{4}\.ts$/);
  assert.ok(findings.slice(0, -1).every((line) => line.startsWith('outside_scope added ')));
  assert.ok(findings.length > 1 && findings.length < 400);
  assert.equal(log.filter((line) => line.startsWith('parentLocation')).length, 400);
});

test('workLimit must be a safe integer from 0 to MATCH_WORK_LIMIT', () => {
  const previous = inv(file('a.txt'));
  for (const workLimit of [-1, 1.5, MATCH_WORK_LIMIT + 1, Number.NaN, Infinity]) {
    assert.throws(() => round({ previous, workLimit }), RangeError);
  }
  assert.throws(
    () =>
      classifyRound({
        previous,
        afterChild: previous,
        afterVerification: previous,
        scope: { risk: 'normal', allowedPaths: ['**'] },
        generatedOutputDirs: DIRS,
        probes: probes(),
        workLimit: '10',
      } as unknown as RoundInput),
    RangeError,
  );
  assert.ok(round({ previous, workLimit: 0 }).ok);
  assert.ok(round({ previous, workLimit: MATCH_WORK_LIMIT }).ok);
  // A zero budget refuses any change that needs matching.
  const changed = round({ previous, afterChild: inv(file('a.txt', 'x')), workLimit: 0 });
  assert.deepEqual(blocked(changed).findings, ['match_too_complex modified a.txt']);
});

// ---------------------------------------------------------------------------
// Verifier side
// ---------------------------------------------------------------------------

test('the verifier output set is exactly the new files under generated-output directories', () => {
  const previous = inv(file('src/app.ts', 'app'), file('test-results/kept.json', 'kept'));
  const afterVerification = inv(
    file('src/app.ts', 'app'),
    file('test-results/kept.json', 'kept'),
    file('test-results/a.json', 'a', { classification: 'ignored' }),
    file('test-results/sub/b.json', 'b', { classification: 'untracked' }),
    file('playwright-report/index.html', '<html>'),
  );
  const result = accepted(round({ previous, afterVerification, allowed: ['src/**'] }));
  assert.deepEqual(result.childChanges, []);
  assert.deepEqual(result.verifierOutputs, [
    { path: 'playwright-report/index.html', sha256: sha('<html>') },
    { path: 'test-results/a.json', sha256: sha('a') },
    { path: 'test-results/sub/b.json', sha256: sha('b') },
  ]);
  assert.ok(isDeepFrozen(result));
});

test('generated-output containment is exact and segment-wise, not a string prefix', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const afterVerification = inv(
    file('src/app.ts', 'app'),
    file('Test-Results/x.json', 'x'),
    file('coverage/lcov.info', 'c'),
    file('test-results-old/x.json', 'x'),
  );
  assert.deepEqual(blocked(round({ previous, afterVerification, allowed: ['src/**'] })), {
    reason: 'unclear_origin',
    findings: [
      'outside_generated_output added Test-Results/x.json',
      'outside_generated_output added coverage/lcov.info',
      'outside_generated_output added test-results-old/x.json',
    ],
  });
  // A file at the directory's own path is not under it.
  const asFile = inv(file('src/app.ts', 'app'), file('test-results', 'not a directory'));
  assert.deepEqual(blocked(round({ previous, afterVerification: asFile })).findings, [
    'outside_generated_output added test-results',
  ]);
  const none = outputDirs([]);
  const onlyOutput = inv(file('src/app.ts', 'app'), file('test-results/a.json', 'a'));
  assert.deepEqual(
    blocked(round({ previous, afterVerification: onlyOutput, dirs: none, allowed: ['src/**'] }))
      .findings,
    ['outside_generated_output added test-results/a.json'],
  );
});

test('a verifier modification or deletion blocks with unclear_origin, child-created files too', () => {
  const previous = inv(
    file('README.md', 'readme'),
    file('src/app.ts', 'app'),
    file('src/cls.ts', 'cls'),
    file('src/mode.ts', 'mode'),
  );
  const afterChild = inv(
    file('README.md', 'readme'),
    file('src/app.ts', 'app'),
    file('src/cls.ts', 'cls'),
    file('src/mode.ts', 'mode'),
    file('test-results/child-a.json', 'a'),
    file('test-results/child-b.json', 'b'),
  );
  const afterVerification = inv(
    file('src/app.ts', 'app v2'),
    file('src/cls.ts', 'cls', { classification: 'ignored' }),
    file('src/mode.ts', 'mode', { mode: 0o600 }),
    file('test-results/child-a.json', 'a changed'),
  );
  const allowed = ['README.md', 'src/**', 'test-results/**'];
  assert.deepEqual(blocked(round({ previous, afterChild, afterVerification, allowed })), {
    reason: 'unclear_origin',
    findings: [
      'verifier_deleted deleted README.md',
      'verifier_modified modified src/app.ts',
      'verifier_modified modified src/cls.ts',
      'verifier_modified modified src/mode.ts',
      'verifier_modified modified test-results/child-a.json',
      'verifier_deleted deleted test-results/child-b.json',
    ],
  });
});

test('a verifier-created symlink blocks even under a generated-output directory', () => {
  const previous = inv(file('test-results/a.json', 'a'));
  const afterVerification = inv(
    link('test-results/a.json', 'b.json'),
    link('test-results/latest', 'a.json'),
    link('outside-link', '/tmp'),
  );
  assert.deepEqual(blocked(round({ previous, afterVerification, allowed: ['test-results/**'] })), {
    reason: 'unclear_origin',
    findings: [
      'verifier_symlink added outside-link',
      'outside_generated_output added outside-link',
      'verifier_modified modified test-results/a.json',
      'verifier_symlink modified test-results/a.json',
      'verifier_symlink added test-results/latest',
    ],
  });
});

// ---------------------------------------------------------------------------
// Generated-output directory checks
// ---------------------------------------------------------------------------

test('a generated-output directory that is, or lies under, a symlink entry blocks', () => {
  const asLink = inv(file('src/app.ts', 'app'), link('test-results', 'build/results'));
  assert.deepEqual(blocked(round({ previous: asLink, allowed: ['src/**'] })), {
    reason: 'unclear_origin',
    findings: ['generated_output_symlink none test-results'],
  });
  const caseVariant = inv(link('Test-Results', 'build/results'));
  assert.deepEqual(blocked(round({ previous: caseVariant })).findings, [
    'generated_output_symlink none test-results',
  ]);
  const nested = outputDirs(['out/test-results']);
  const ancestor = inv(file('src/app.ts', 'app'), link('out', 'build'));
  assert.deepEqual(blocked(round({ previous: ancestor, dirs: nested })).findings, [
    'generated_output_symlink none out/test-results',
  ]);
  // Seen in any of the three inventories: here only in I2.
  const previous = inv(file('src/app.ts', 'app'));
  const afterVerification = inv(file('src/app.ts', 'app'), link('out', '/elsewhere'));
  assert.deepEqual(blocked(round({ previous, afterVerification, dirs: nested })).findings, [
    'verifier_symlink added out',
    'outside_generated_output added out',
    'generated_output_symlink none out/test-results',
  ]);
});

test('a generated-output directory resolving outside, or unresolvable, blocks without outputs', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const outside = round({
    previous,
    probes: probes({ directoryLocation: at('test-results', 'outside') }),
  });
  assert.deepEqual(blocked(outside), {
    reason: 'unclear_origin',
    findings: ['generated_output_outside none test-results'],
  });
  for (const fake of UNRESOLVED_FAKES) {
    const result = round({ previous, probes: probes({ directoryLocation: fake }) });
    assert.deepEqual(blocked(result).findings, [
      'generated_output_unresolved none playwright-report',
      'generated_output_unresolved none test-results',
    ]);
  }
});

test('a generated-output directory that is, lies under or contains a protected path blocks', () => {
  const protectedDirs = [
    '.github/out',
    '.claude',
    'docs/adr/out',
    'Docs/ADR/x',
    '.env-output',
    'docs',
    'playwright',
    'Playwright',
  ];
  for (const dir of protectedDirs) {
    const result = round({ previous: inv(), dirs: outputDirs([dir]) });
    assert.deepEqual(
      blocked(result),
      { reason: 'unclear_origin', findings: [`generated_output_protected none ${dir}`] },
      dir,
    );
  }
  for (const dir of ['docs-site', 'out/.env', 'playwright-report', 'adr']) {
    assert.ok(round({ previous: inv(), dirs: outputDirs([dir]) }).ok, dir);
  }
});

// ---------------------------------------------------------------------------
// Precedence and determinism
// ---------------------------------------------------------------------------

test('the reason follows the fixed precedence unclear_origin, symlink_escape, path_violation', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const afterChild = inv(file('src/app.ts', 'app'), file('lib/x.ts', 'x'));
  const escape = probes({ parentLocation: () => 'outside' });
  assert.equal(
    blocked(round({ previous, afterChild, allowed: ['src/**'] })).reason,
    'path_violation',
  );
  assert.deepEqual(blocked(round({ previous, afterChild, allowed: ['src/**'], probes: escape })), {
    reason: 'symlink_escape',
    findings: ['parent_outside added lib/x.ts', 'outside_scope added lib/x.ts'],
  });
  const afterVerification = inv(file('src/app.ts', 'app v2'), file('lib/x.ts', 'x'));
  const all = round({
    previous,
    afterChild,
    afterVerification,
    allowed: ['src/**'],
    probes: escape,
  });
  assert.deepEqual(blocked(all), {
    reason: 'unclear_origin',
    findings: [
      'parent_outside added lib/x.ts',
      'outside_scope added lib/x.ts',
      'verifier_modified modified src/app.ts',
    ],
  });
});

test('findings are complete and in a deterministic order', () => {
  const baseline = [
    file('README.md', 'readme'),
    file('src/app.ts', 'app'),
    link('src/link', 'app.ts'),
    file('test-results/old.json', 'old', { classification: 'ignored' }),
    file('docs/Guide.md', 'guide'),
  ];
  const child = [
    file('README.md', 'readme'),
    file('src/app.ts', 'app v2'),
    link('src/link', 'other.ts'),
    file('test-results/old.json', 'old', { classification: 'ignored' }),
    file('docs/GUIDE.md', 'guide'),
    file('lib/out.ts', 'x'),
  ];
  const verified = [
    file('README.md', 'readme v2'),
    file('src/app.ts', 'app v2'),
    link('src/link', 'other.ts'),
    file('docs/GUIDE.md', 'guide'),
    file('lib/out.ts', 'x'),
    file('test-results/new.json', 'new'),
    file('coverage/lcov.info', 'lcov'),
  ];
  const expected = {
    reason: 'unclear_origin',
    findings: [
      'verifier_modified modified README.md',
      'outside_generated_output added coverage/lcov.info',
      'case_collision added docs/GUIDE.md',
      'outside_scope added docs/GUIDE.md',
      'case_collision deleted docs/Guide.md',
      'outside_scope deleted docs/Guide.md',
      'parent_outside added lib/out.ts',
      'outside_scope added lib/out.ts',
      'symlink_outside modified src/link',
      'symlink_change modified src/link',
      'verifier_deleted deleted test-results/old.json',
    ],
  };
  const run = (order: (list: Raw[]) => Raw[]): { blocked: Blocked; log: string[] } => {
    const log: string[] = [];
    const result = round({
      previous: inv(...order(baseline)),
      afterChild: inv(...order(child)),
      afterVerification: inv(...order(verified)),
      allowed: ['src/**'],
      probes: probes(
        { parentLocation: at('lib/out.ts', 'outside'), symlinkLocation: () => 'outside' },
        log,
      ),
    });
    return { blocked: blocked(result), log };
  };
  const forward = run((list) => list);
  const reversed = run((list) => list.slice().reverse());
  assert.deepEqual(forward.blocked, expected);
  assert.deepEqual(reversed, forward);
});

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

function outputSet(): VerifierOutputSet {
  const previous = inv(file('src/app.ts', 'app'));
  const afterVerification = inv(
    file('src/app.ts', 'app'),
    file('test-results/b.json', 'b'),
    file('test-results/a.json', 'a'),
    file('playwright-report/index.html', '<html>'),
  );
  return accepted(round({ previous, afterVerification })).verifierOutputs;
}

function cleanupProbes(answers: Record<string, () => unknown>, log: string[] = []): CleanupProbes {
  return {
    rehashOutput: (path: string): unknown => {
      log.push(path);
      const answer = answers[path];
      return answer === undefined ? raise(new Error('unexpected path')) : answer();
    },
  } as unknown as CleanupProbes;
}

const UNCHANGED: Record<string, () => unknown> = {
  'playwright-report/index.html': () => sha('<html>'),
  'test-results/a.json': () => sha('a'),
  'test-results/b.json': () => sha('b'),
};

test('cleanup passes when every output re-hashes to its recorded digest', () => {
  const log: string[] = [];
  assert.deepEqual(checkCleanup(outputSet(), cleanupProbes(UNCHANGED, log)), { ok: true });
  assert.deepEqual(log, [
    'playwright-report/index.html',
    'test-results/a.json',
    'test-results/b.json',
  ]);
  const empty = accepted(round({ previous: inv(file('a.txt')) })).verifierOutputs;
  const none: string[] = [];
  assert.deepEqual(checkCleanup(empty, cleanupProbes({}, none)), { ok: true });
  assert.deepEqual(none, []);
});

test('a changed, missing or unverifiable output before cleanup blocks with unclear_origin', () => {
  const answers = {
    ...UNCHANGED,
    'playwright-report/index.html': () => sha('<html> tampered'),
    'test-results/a.json': () => null,
  };
  assert.deepEqual(blocked(checkCleanup(outputSet(), cleanupProbes(answers))), {
    reason: 'unclear_origin',
    findings: [
      'output_changed modified playwright-report/index.html',
      'output_missing deleted test-results/a.json',
    ],
  });
  const malformed: (() => unknown)[] = [
    () => raise(new Error('read failed')),
    () => raise('not an error'),
    () => sha('b').toUpperCase(),
    () => sha('b').slice(1),
    () => undefined,
    () => 0,
    () => ({ sha256: sha('b') }),
    () => Promise.resolve(sha('b')),
  ];
  for (const answer of malformed) {
    const result = checkCleanup(
      outputSet(),
      cleanupProbes({ ...UNCHANGED, 'test-results/b.json': answer }),
    );
    assert.deepEqual(blocked(result), {
      reason: 'unclear_origin',
      findings: ['output_unverifiable none test-results/b.json'],
    });
  }
});

test('checkCleanup accepts only an output set issued by classifyRound', () => {
  const log: string[] = [];
  const issued = outputSet();
  const copies: unknown[] = [
    issued.slice(),
    Object.freeze(issued.map((o) => ({ ...o }))),
    [{ path: 'test-results/a.json', sha256: sha('a') }],
    null,
  ];
  for (const copy of copies) {
    assert.throws(
      () => checkCleanup(copy as VerifierOutputSet, cleanupProbes(UNCHANGED, log)),
      TypeError,
    );
  }
  assert.throws(() => checkCleanup(issued, {} as CleanupProbes), TypeError);
  assert.deepEqual(log, []);
});

// ---------------------------------------------------------------------------
// Results and inputs
// ---------------------------------------------------------------------------

test('every result is deep-frozen', () => {
  const previous = inv(file('src/app.ts', 'app'), link('src/link', '/outside'));
  const results: unknown[] = [
    checkBaseline(
      previous,
      baselineProbes(() => 'inside'),
    ),
    checkBaseline(
      previous,
      baselineProbes(() => 'outside'),
    ),
    round({ previous }),
    round({ previous, afterChild: inv(file('src/app.ts', 'v2')), allowed: [] }),
    checkCleanup(outputSet(), cleanupProbes(UNCHANGED)),
    checkCleanup(outputSet(), cleanupProbes({ ...UNCHANGED, 'test-results/a.json': () => null })),
    round({
      previous,
      afterVerification: inv(
        ...previous.entries.map((e) => ({ ...e })),
        file('test-results/x', 'x'),
      ),
    }),
    validateGeneratedOutputDirs(['a']),
    validateGeneratedOutputDirs(['a*']),
  ];
  for (const result of results) {
    assert.ok(isDeepFrozen(result), JSON.stringify(result));
  }
  assert.deepEqual(
    results.map((result) => (result as { ok: boolean }).ok),
    [true, false, true, false, true, false, true, true, false],
  );
});

test('results carry no file contents, symlink targets or other free text', () => {
  const canaryTarget = '/Users/someone/canary-target-7f3a';
  const canaryContent = 'canary-content-91c2';
  const previous = inv(file('src/app.ts', canaryContent), link('vendor/tool', canaryTarget));
  const afterChild = inv(
    file('src/app.ts', `${canaryContent} v2`),
    link('vendor/tool', canaryTarget),
    link('src/new-link', canaryTarget),
  );
  const afterVerification = inv(
    file('src/app.ts', `${canaryContent} v3`),
    link('vendor/tool', canaryTarget),
    link('src/new-link', canaryTarget),
    file('test-results/out.txt', canaryContent),
  );
  const results: unknown[] = [
    checkBaseline(
      previous,
      baselineProbes(() => 'outside'),
    ),
    round({
      previous,
      afterChild,
      afterVerification,
      allowed: [],
      probes: probes({ symlinkLocation: () => canaryTarget, parentLocation: () => 'outside' }),
    }),
    round({
      previous,
      afterChild: previous,
      afterVerification: inv(
        ...previous.entries.map((e) => ({ ...e })),
        file('test-results/out.txt', canaryContent),
      ),
    }),
  ];
  for (const result of results) {
    const text = JSON.stringify(result);
    assert.ok(!text.includes('canary'), text);
    const findings = (result as { findings?: readonly object[] }).findings ?? [];
    for (const item of findings) {
      assert.deepEqual(Object.keys(item), ['path', 'change', 'rule']);
    }
  }
  const outputs = (results[2] as Extract<RoundResult, { ok: true }>).verifierOutputs;
  assert.deepEqual(outputs, [{ path: 'test-results/out.txt', sha256: sha(canaryContent) }]);
});

test('classifyRound refuses unissued inventories and malformed inputs before observing', () => {
  const previous = inv(file('src/app.ts', 'app'));
  const forged = { entries: previous.entries } as unknown as Inventory;
  const log: string[] = [];
  const good = (): Record<string, unknown> => ({
    previous,
    afterChild: previous,
    afterVerification: previous,
    scope: { risk: 'normal', allowedPaths: ['src/**'] },
    generatedOutputDirs: DIRS,
    probes: probes({}, log),
  });
  let read = 0;
  const accessorInput = good();
  Object.defineProperty(accessorInput, 'previous', {
    enumerable: true,
    get: () => {
      read += 1;
      return previous;
    },
  });
  const accessorWorkLimit = good();
  Object.defineProperty(accessorWorkLimit, 'workLimit', {
    enumerable: true,
    get: () => {
      read += 1;
      return 10;
    },
  });
  const sparse: unknown[] = ['src/**'];
  sparse[2] = 'lib/**';
  const bad: Record<string, unknown>[] = [
    { ...good(), previous: forged },
    { ...good(), afterChild: forged },
    { ...good(), afterVerification: forged },
    { ...good(), afterVerification: undefined },
    { ...good(), scope: { risk: 'low', allowedPaths: [] } },
    { ...good(), scope: { risk: 'normal' } },
    { ...good(), scope: { risk: 'normal', allowedPaths: 'src/**' } },
    { ...good(), scope: { risk: 'normal', allowedPaths: ['src/**', 1] } },
    { ...good(), scope: { risk: 'normal', allowedPaths: sparse } },
    { ...good(), scope: null },
    { ...good(), probes: { parentLocation: () => 'inside', symlinkLocation: () => 'inside' } },
    { ...good(), probes: { ...probes(), directoryLocation: 'inside' } },
    accessorInput,
    accessorWorkLimit,
  ];
  for (const input of bad) {
    assert.throws(() => classifyRound(input as unknown as RoundInput), TypeError);
  }
  assert.throws(() => classifyRound(null as unknown as RoundInput), TypeError);
  assert.equal(read, 0);
  assert.deepEqual(log, []);
  const frozenScope = Object.freeze({
    risk: 'normal',
    allowedPaths: Object.freeze(['src/**']),
  });
  assert.ok(classifyRound({ ...good(), scope: frozenScope } as unknown as RoundInput).ok);
});

// ---------------------------------------------------------------------------
// Copies: source and destination, with synthetic provenance
// ---------------------------------------------------------------------------

test('without copy provenance only the destination is checked, and no source is established', () => {
  // A copy of docs/a.md to docs/b.md looks exactly like an added file.
  const previous = inv(file('docs/a.md', 'same'), file('src/secret.ts', 'same'));
  const afterChild = inv(
    file('docs/a.md', 'same'),
    file('src/secret.ts', 'same'),
    file('docs/b.md', 'same'),
  );
  const result = accepted(round({ previous, afterChild, allowed: ['docs/**'] }));
  assert.deepEqual(result.childChanges, [{ path: 'docs/b.md', change: 'added' }]);
  assert.equal(result.copySources, 'not_established');
  // An empty claim list establishes nothing either.
  assert.equal(
    accepted(round({ previous, afterChild, allowed: ['docs/**'], copyClaims: [] })).copySources,
    'not_established',
  );
});

test('a verified copy claim authorizes both its source and its destination', () => {
  const previous = inv(file('docs/a.md', 'same'), file('src/secret.ts', 'same'));
  const afterChild = inv(
    file('docs/a.md', 'same'),
    file('src/secret.ts', 'same'),
    file('docs/b.md', 'same'),
  );
  const ok = accepted(
    round({
      previous,
      afterChild,
      allowed: ['docs/**'],
      copyClaims: [
        { destination: 'docs/b.md', source: 'docs/a.md', provenance: COPY_PROVENANCE_VERIFIED },
      ],
    }),
  );
  assert.equal(ok.copySources, 'claims_authorized');
  // The same destination copied from a source outside allowed_paths is refused,
  // although the destination alone is allowed.
  const outside = blocked(
    round({
      previous,
      afterChild,
      allowed: ['docs/**'],
      copyClaims: [{ destination: 'docs/b.md', source: 'src/secret.ts', provenance: 'verified' }],
    }),
  );
  assert.deepEqual(outside, {
    reason: 'path_violation',
    findings: ['outside_scope copy_source src/secret.ts'],
  });
  // A protected source needs high risk and a literal entry, like any change.
  const withPackage = inv(file('docs/a.md', 'same'), file('package.json', '{}'));
  const copied = inv(
    file('docs/a.md', 'same'),
    file('package.json', '{}'),
    file('docs/pkg.json', '{}'),
  );
  const protectedSource = blocked(
    round({
      previous: withPackage,
      afterChild: copied,
      allowed: ['docs/**', '**'],
      copyClaims: [
        { destination: 'docs/pkg.json', source: 'package.json', provenance: 'verified' },
      ],
    }),
  );
  assert.deepEqual(protectedSource.findings, [
    'protected_needs_high_risk copy_source package.json',
  ]);
  // With an empty allowed_paths, the destination and the source both fail.
  const planOnly = blocked(
    round({
      previous,
      afterChild,
      allowed: [],
      copyClaims: [{ destination: 'docs/b.md', source: 'docs/a.md', provenance: 'verified' }],
    }),
  );
  assert.deepEqual(planOnly.findings, [
    'plan_only_task copy_source docs/a.md',
    'plan_only_task added docs/b.md',
  ]);
});

test('missing or unverified provenance for a claimed copy blocks as unclear origin', () => {
  const previous = inv(file('docs/a.md', 'same'));
  const afterChild = inv(file('docs/a.md', 'same'), file('docs/b.md', 'same'));
  const claim = (fields: Partial<CopyClaim>): CopyClaim => ({
    destination: 'docs/b.md',
    ...fields,
  });
  const cases: [CopyClaim, string[]][] = [
    [claim({ source: 'docs/a.md' }), ['copy_provenance_missing added docs/b.md']],
    [
      claim({ source: 'docs/a.md', provenance: 'unverified' }),
      ['copy_provenance_unverified added docs/b.md'],
    ],
    [
      claim({ source: 'docs/a.md', provenance: 'Verified' }),
      ['copy_provenance_unverified added docs/b.md'],
    ],
    [
      claim({ source: 'docs/a.md', provenance: '' }),
      ['copy_provenance_unverified added docs/b.md'],
    ],
    [claim({ provenance: 'verified' }), ['copy_source_missing added docs/b.md']],
    [claim({}), ['copy_source_missing added docs/b.md', 'copy_provenance_missing added docs/b.md']],
    [
      claim({ source: 'docs/gone.md', provenance: 'verified' }),
      ['copy_source_absent copy_source docs/gone.md'],
    ],
    [
      { destination: 'docs/a.md', source: 'docs/b.md', provenance: 'verified' },
      ['copy_destination_unchanged none docs/a.md', 'copy_source_absent copy_source docs/b.md'],
    ],
    [
      claim({ source: '../outside', provenance: 'verified' }),
      ['copy_claim_invalid added docs/b.md'],
    ],
    [
      claim({ source: 'docs/b.md', provenance: 'verified' }),
      ['copy_claim_invalid added docs/b.md'],
    ],
    [
      { destination: '/abs', source: 'docs/a.md', provenance: 'verified' },
      ['copy_claim_invalid none /abs'],
    ],
  ];
  for (const [copyClaim, findings] of cases) {
    const result = blocked(
      round({ previous, afterChild, allowed: ['docs/**'], copyClaims: [copyClaim] }),
    );
    assert.equal(result.reason, 'unclear_origin', JSON.stringify(copyClaim));
    assert.deepEqual([...result.findings].sort(), [...findings].sort(), JSON.stringify(copyClaim));
  }
  // A destination claimed twice is refused at the second claim.
  const twice = blocked(
    round({
      previous,
      afterChild,
      allowed: ['docs/**'],
      copyClaims: [
        { destination: 'docs/b.md', source: 'docs/a.md', provenance: 'verified' },
        { destination: 'docs/b.md', source: 'docs/a.md', provenance: 'verified' },
      ],
    }),
  );
  assert.deepEqual(twice.findings, ['copy_claim_invalid added docs/b.md']);
  // Unclear provenance outranks a scope violation elsewhere in the round.
  const mixed = blocked(
    round({
      previous,
      afterChild: inv(file('docs/a.md', 'same'), file('docs/b.md', 'same'), file('src/x.ts')),
      allowed: ['docs/**'],
      copyClaims: [claim({ source: 'docs/a.md' })],
    }),
  );
  assert.equal(mixed.reason, 'unclear_origin');
});

test('malformed copy claim structures are caller mistakes and throw before any probe', () => {
  const previous = inv(file('docs/a.md', 'same'));
  const afterChild = inv(file('docs/a.md', 'same'), file('docs/b.md', 'same'));
  const log: string[] = [];
  const bad: unknown[] = [
    'docs/b.md',
    [null],
    [{ destination: 1 }],
    [{ destination: 'docs/b.md', source: 2 }],
    [{ destination: 'docs/b.md', provenance: true }],
    [{ destination: 'docs/b.md', extra: 'x' }],
    [
      Object.defineProperty({}, 'destination', {
        get: () => 'docs/b.md',
        enumerable: true,
      }),
    ],
    Array.from({ length: MAX_COPY_CLAIMS + 1 }, () => ({ destination: 'docs/b.md' })),
  ];
  for (const copyClaims of bad) {
    assert.throws(
      () =>
        round({
          previous,
          afterChild,
          probes: probes({}, log),
          copyClaims: copyClaims as readonly CopyClaim[],
        }),
      TypeError,
    );
  }
  assert.deepEqual(log, []);
});
