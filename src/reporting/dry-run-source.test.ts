/**
 * Unit tests for dry-run event source selection (ADR-0013, Phase C5D).
 * Synthetic payloads only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SOURCE_POLICY,
  SOURCE_REJECTIONS,
  selectDryRunSource,
  selectionOutput,
} from './dry-run-source.ts';
import { TRUST_POLICY } from './verdict-cli.ts';

const CANARY = 'PAYLOAD<script>CANARY\n$(touch /tmp/x)';

function completedRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'completed',
    workflow_run: {
      id: 46175243257,
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      event: 'push',
      head_branch: 'main',
      head_sha: '44de40f660530e90bdee8002a90b46354413a6e3',
      workflow_id: 403933494,
      path: '.github/workflows/tests.yml',
      name: 'Playwright UI Tests',
      display_title: CANARY,
      repository: {
        id: 1442287399,
        full_name: 'NuRNYC/playwright-typescript-automation-framework',
      },
      head_repository: {
        id: 1442287399,
        full_name: 'NuRNYC/playwright-typescript-automation-framework',
      },
      head_commit: { message: CANARY },
      ...overrides,
    },
  };
}

function rejection(eventName: string, payload: unknown): string {
  const result = selectDryRunSource(eventName, payload);
  assert.equal(result.ok, false, JSON.stringify(result));
  return result.ok ? '' : result.reason;
}

test('the source policy is the ADR-0010 trust policy, not a second copy', () => {
  assert.equal(SOURCE_POLICY.repositoryId, TRUST_POLICY.repositoryId);
  assert.equal(SOURCE_POLICY.repositoryFullName, TRUST_POLICY.repositoryFullName);
  assert.equal(SOURCE_POLICY.workflowId, TRUST_POLICY.workflowId);
  assert.equal(SOURCE_POLICY.workflowPath, TRUST_POLICY.workflowPath);
  assert.equal(SOURCE_POLICY.trustedBranch, TRUST_POLICY.trustedBranch);
});

/* ------------------------------------------------------------------ *
 * workflow_dispatch
 * ------------------------------------------------------------------ */

test('dispatch: validated decimal inputs select that run attempt', () => {
  assert.deepEqual(
    selectDryRunSource('workflow_dispatch', {
      inputs: { run_id: '46174454906', run_attempt: '2' },
    }),
    { ok: true, trigger: 'workflow_dispatch', runId: 46174454906, runAttempt: 2 },
  );
});

test('dispatch: invalid inputs are rejected before any request', () => {
  for (const inputs of [
    { run_id: 'abc', run_attempt: '1' },
    { run_id: '0', run_attempt: '1' },
    { run_id: '01', run_attempt: '1' },
    { run_id: '1', run_attempt: '' },
    { run_id: 1, run_attempt: '1' },
    { run_id: '1 ', run_attempt: '1' },
    { run_id: '99999999999999999999', run_attempt: '1' },
    { run_attempt: '1' },
  ]) {
    assert.equal(
      rejection('workflow_dispatch', { inputs }),
      'dispatch-inputs-invalid',
      JSON.stringify(inputs),
    );
  }
  assert.equal(rejection('workflow_dispatch', {}), 'dispatch-inputs-invalid');
});

/* ------------------------------------------------------------------ *
 * workflow_run
 * ------------------------------------------------------------------ */

test('workflow_run: an eligible completion selects its exact run id and attempt', () => {
  assert.deepEqual(selectDryRunSource('workflow_run', completedRun()), {
    ok: true,
    trigger: 'workflow_run',
    runId: 46175243257,
    runAttempt: 1,
  });
  // The completed attempt is kept exactly, never switched to another one.
  assert.deepEqual(selectDryRunSource('workflow_run', completedRun({ run_attempt: 3 })), {
    ok: true,
    trigger: 'workflow_run',
    runId: 46175243257,
    runAttempt: 3,
  });
});

test('workflow_run: failed and cancelled completions are still selected for an explicit decision', () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', null]) {
    const r = selectDryRunSource('workflow_run', completedRun({ conclusion }));
    assert.equal(r.ok, true, String(conclusion));
  }
});

test('workflow_run: non-push, non-main, foreign and wrong-workflow upstream runs are rejected', () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ event: 'pull_request' }, 'upstream-not-push'],
    [{ event: 'workflow_dispatch' }, 'upstream-not-push'],
    [{ head_branch: 'feature' }, 'upstream-not-main'],
    [{ head_branch: null }, 'upstream-not-main'],
    [
      { repository: { id: 1, full_name: 'NuRNYC/playwright-typescript-automation-framework' } },
      'upstream-foreign-repository',
    ],
    [{ repository: { id: 1442287399, full_name: 'someone/fork' } }, 'upstream-foreign-repository'],
    [{ repository: null }, 'upstream-foreign-repository'],
    [
      { head_repository: { full_name: 'attacker/playwright-typescript-automation-framework' } },
      'upstream-foreign-head-repository',
    ],
    [{ head_repository: null }, 'upstream-foreign-head-repository'],
    [
      { head_repository: { full_name: 'NuRNYC/playwright-typescript-automation-framework' } },
      'upstream-foreign-head-repository',
    ],
    [
      {
        head_repository: {
          id: 999,
          full_name: 'NuRNYC/playwright-typescript-automation-framework',
        },
      },
      'upstream-foreign-head-repository',
    ],
    [
      {
        head_repository: {
          id: '1442287399',
          full_name: 'NuRNYC/playwright-typescript-automation-framework',
        },
      },
      'upstream-foreign-head-repository',
    ],
    [{ workflow_id: 1 }, 'upstream-wrong-workflow'],
    [{ path: '.github/workflows/readme-health-dry-run.yml' }, 'upstream-wrong-workflow'],
    [{ status: 'in_progress' }, 'upstream-not-completed'],
    [{ id: 0 }, 'upstream-identity-invalid'],
    [{ id: '46175243257' }, 'upstream-identity-invalid'],
    [{ run_attempt: 0 }, 'upstream-identity-invalid'],
    [{ run_attempt: 1.5 }, 'upstream-identity-invalid'],
  ];
  for (const [overrides, reason] of cases) {
    assert.equal(
      rejection('workflow_run', completedRun(overrides)),
      reason,
      JSON.stringify(overrides),
    );
  }
  assert.equal(
    rejection('workflow_run', { ...completedRun(), action: 'requested' }),
    'upstream-not-completed',
  );
  assert.equal(rejection('workflow_run', { action: 'completed' }), 'payload-invalid');
});

test('other events and malformed payloads are rejected', () => {
  for (const name of ['push', 'pull_request', 'pull_request_target', 'schedule', '']) {
    assert.equal(rejection(name, completedRun()), 'unsupported-event', name);
  }
  for (const payload of [null, undefined, [], 'text', 7]) {
    assert.equal(rejection('workflow_run', payload), 'payload-invalid', String(payload));
  }
});

/* ------------------------------------------------------------------ *
 * Step outputs
 * ------------------------------------------------------------------ */

test('step outputs carry only fixed keys and validated values, never payload text', () => {
  const selected = selectionOutput(selectDryRunSource('workflow_run', completedRun()));
  assert.equal(
    selected,
    'eligible=true\ntrigger=workflow_run\nrun_id=46175243257\nrun_attempt=1\n',
  );
  const rejected = selectionOutput(
    selectDryRunSource('workflow_run', completedRun({ event: CANARY })),
  );
  assert.equal(rejected, 'eligible=false\nreason=upstream-not-push\n');
  for (const reason of SOURCE_REJECTIONS) {
    const text = selectionOutput({ ok: false, reason });
    assert.match(text, /^eligible=false\nreason=[a-z-]+\n$/);
  }
  assert.ok(!selected.includes('CANARY') && !rejected.includes('CANARY'));
});
