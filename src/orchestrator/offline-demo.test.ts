/**
 * Tests for the offline Phase 1 demo (`offline-demo.ts`,
 * `scripts/orchestrator-demo.ts`). Each test uses a fresh temporary fixture;
 * nothing outside it is written, and no model, provider, network or child
 * process other than the demo script itself is used.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEMO_RUN_ID,
  DEMO_SAMPLE_NOTE,
  demoApprove,
  demoApproveRound,
  demoContinue,
  demoInspect,
  demoPaths,
  initDemo,
  runWalkthrough,
} from './offline-demo.ts';

/** Tests run from the repository root (`npm run test:unit`). */
const REPO = process.cwd();
/** Pinned: the demo is deterministic (fixed run id, clock, plan and worktree). */
const PLAN_DIGEST = 'da430662ed85d884c0b223ea9ff20839e878b4b5a80bf311b263ae950dec0d45';
const ROUND_DIGEST = '70000ef4d510c5a339b1bc2c04ba89d4130d77084d1faaeca2e9f3cb281ba2f0';
const CHANGES_DIGEST = 'dd4f693e2d43c8e66e7c3dbd922cc0e652e143f3f07f9fb6a1cc59bcbb24b0b7';

function fixture(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-demo-')));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

test('the walkthrough reaches ready_for_review and refuses the stale approval without a write', (t) => {
  const dir = fixture(t);
  const sample = sha256(readFileSync(join(REPO, DEMO_SAMPLE_NOTE)));
  const result = runWalkthrough(dir, REPO);
  assert.equal(result.exitCode, 0, result.lines.join('\n'));
  const text = result.lines.join('\n');
  assert.match(text, /RESULT: demo passed: ready_for_review; stale approval refused with no write/);
  assert.ok(!text.includes('FAILED'));
  for (const expected of [
    `plan_digest: ${PLAN_DIGEST}`,
    `round_digest: ${ROUND_DIGEST}`,
    `changes_digest: ${CHANGES_DIGEST}`,
    'refused: changes_stale',
    'round-approval: recorded',
    'state: ready_for_review',
  ]) {
    assert.ok(text.includes(expected), expected);
  }
  const paths = demoPaths(dir);
  assert.equal(sha256(readFileSync(paths.notePath)), sample);
  assert.equal(sha256(readFileSync(join(REPO, DEMO_SAMPLE_NOTE))), sample);
  assert.ok(readFileSync(join(paths.worktree, 'docs/demo-guide.md'), 'utf8').includes('Demo'));
});

test('step by step: wrong, stale and out-of-order approvals are refused and write nothing', (t) => {
  const dir = fixture(t);
  assert.equal(initDemo(dir, REPO).exitCode, 0);
  const paths = demoPaths(dir);
  const events = (): string => sha256(readFileSync(paths.eventsPath));
  // A round approval before any round is pending.
  let before = events();
  const early = demoApproveRound(dir, REPO, '0', ROUND_DIGEST);
  assert.deepEqual(early, { exitCode: 3, lines: ['refused: pending_approval_is_plan'] });
  assert.equal(events(), before);
  // A wrong plan digest.
  const wrong = demoApprove(dir, REPO, 'b'.repeat(64));
  assert.deepEqual(wrong, { exitCode: 3, lines: ['refused: plan_digest_mismatch'] });
  assert.equal(events(), before);
  assert.deepEqual(demoApprove(dir, REPO, PLAN_DIGEST), {
    exitCode: 0,
    lines: ['approval: recorded'],
  });
  assert.equal(demoContinue(dir).exitCode, 0);
  // A stale round approval: the worktree changed after the round was shown.
  before = events();
  writeFileSync(join(paths.worktree, 'README.md'), '# Changed after show-round\n');
  assert.deepEqual(demoApproveRound(dir, REPO, '0', ROUND_DIGEST), {
    exitCode: 3,
    lines: ['refused: changes_stale'],
  });
  assert.equal(events(), before);
  writeFileSync(join(paths.worktree, 'README.md'), '# Demo worktree\n');
  // A wrong round, and a partial digest.
  assert.deepEqual(demoApproveRound(dir, REPO, '1', ROUND_DIGEST), {
    exitCode: 3,
    lines: ['refused: round_not_pending'],
  });
  assert.deepEqual(demoApproveRound(dir, REPO, '0', ROUND_DIGEST.slice(0, 32)), {
    exitCode: 3,
    lines: ['refused: malformed_round_digest'],
  });
  assert.equal(events(), before);
  // A changed round file is never shown or approved.
  const roundFile = join(paths.runDir, 'round-0.canonical.json');
  const original = readFileSync(roundFile);
  writeFileSync(roundFile, Buffer.concat([original, Buffer.from(' ')]));
  const shown = demoInspect(dir, REPO, 'show-round', '0');
  assert.deepEqual(shown, { exitCode: 1, lines: ['inconsistent: round_instructions_changed'] });
  assert.deepEqual(demoApproveRound(dir, REPO, '0', ROUND_DIGEST), {
    exitCode: 3,
    lines: ['refused: round_file_changed'],
  });
  writeFileSync(roundFile, original);
  assert.equal(events(), before);
  // Then the real approval, and the run completes.
  assert.equal(demoApproveRound(dir, REPO, '0', ROUND_DIGEST).exitCode, 0);
  const done = demoContinue(dir);
  assert.equal(done.exitCode, 0, done.lines.join('\n'));
  const status = demoInspect(dir, REPO, 'status');
  assert.ok(status.lines.includes('state: ready_for_review'));
  assert.ok(status.lines.includes(`run_id: ${DEMO_RUN_ID}`));
});

test('init refuses a fixture that is not a fresh, absolute directory', (t) => {
  const dir = fixture(t);
  assert.equal(initDemo('relative/dir', REPO).exitCode, 1);
  writeFileSync(join(dir, 'existing'), 'x');
  const refused = initDemo(dir, REPO);
  assert.equal(refused.exitCode, 1);
  assert.match(refused.lines.join('\n'), /not empty/);
});

test('the copy-paste command runs with an empty environment from the repository root', (t) => {
  const dir = fixture(t);
  const script = join(REPO, 'scripts', 'orchestrator-demo.ts');
  const run = spawnSync(
    process.execPath,
    ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', script, 'walkthrough', dir],
    { cwd: REPO, env: {}, encoding: 'utf8', timeout: 60_000 },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stderr, '');
  assert.match(run.stdout, /RESULT: demo passed/);
  const usage = spawnSync(
    process.execPath,
    ['--disable-warning=MODULE_TYPELESS_PACKAGE_JSON', script],
    {
      cwd: REPO,
      env: {},
      encoding: 'utf8',
    },
  );
  assert.equal(usage.status, 2);
});
