/**
 * Tests for the Phase 2 planning walkthrough (`planning-demo.ts`): a fresh
 * fixture, a synthetic credential and a fake transport. No Keychain, no
 * network, no real credential.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runPlanWalkthrough } from './planning-demo.ts';

const REPO = process.cwd();

test('the planning walkthrough passes every operator check with fakes', async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-plan-demo-')));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const result = await runPlanWalkthrough(dir, REPO);
  const text = result.lines.join('\n');
  assert.equal(result.exitCode, 0, text);
  assert.ok(!text.includes('FAILED'));
  for (const expected of [
    'state: awaiting_plan_approval',
    'check: exactly one outbound attempt, to the reviewed destination https://api.openai.com/v1/responses: OK',
    'refused: expected_endpoint_mismatch',
    'check: mismatched destination refused: 0 credential reads, 0 requests, no run: OK',
    'check: reported output_tokens 350 <= max_output_tokens 2000: OK',
    'check: independent search: key absent from run files, note and output: OK',
    'RESULT: planning walkthrough passed with fakes',
  ]) {
    assert.ok(text.includes(expected), expected);
  }
  // The synthetic key's distinctive run never appears in the output.
  assert.ok(!text.includes('W'.repeat(20)));
});

test('the walkthrough refuses a fixture that is not fresh, and runs from the script', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orch-plan-demo-')));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'existing'), 'x');
  return runPlanWalkthrough(dir, REPO).then((refused) => {
    assert.equal(refused.exitCode, 1);
    const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'orch-plan-demo-')));
    t.after(() => {
      rmSync(fresh, { recursive: true, force: true });
    });
    const run = spawnSync(
      process.execPath,
      [
        '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON',
        join(REPO, 'scripts', 'orchestrator-demo.ts'),
        'plan-walkthrough',
        fresh,
      ],
      { cwd: REPO, env: {}, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /RESULT: planning walkthrough passed with fakes/);
  });
});
