/**
 * Contract checks for the manual-only README health publication workflow
 * (ADR-0013 C5E-3) and its separation from the read-only dry run.
 *
 * Text-level assertions over the committed workflow files, with comment
 * lines removed so prose cannot satisfy or break a check.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const code = (path: string): string =>
  readFileSync(resolve(path), 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
const PUBLISH = code('.github/workflows/readme-health-publish.yml');
const DRY_RUN = code('.github/workflows/readme-health-dry-run.yml');

test('publication is manual-only: workflow_dispatch with mode, run, attempt and publish inputs', () => {
  const on = /^on:\n([\s\S]*?)\n\S/m.exec(PUBLISH)?.[1] ?? '';
  assert.deepEqual(on.match(/^ {2}[a-z_]+:/gm), ['  workflow_dispatch:']);
  assert.deepEqual(on.match(/^ {6}[a-z_]+:$/gm), [
    '      mode:',
    '      run_id:',
    '      run_attempt:',
    '      publish:',
  ]);
  assert.match(on, /publish:\n(?: {8}.*\n)*? {8}type: boolean\n {8}default: false/);
  assert.match(on, /- publish\n {10}- integrate-main\n {10}- preflight/);
  for (const trigger of [
    'workflow_run',
    'pull_request',
    'push:',
    'schedule',
    'repository_dispatch',
  ]) {
    assert.ok(!PUBLISH.includes(trigger), trigger);
  }
});

test('the job is gated on main, the explicit input and the activation variable', () => {
  assert.match(
    PUBLISH,
    /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' && github\.event_name == 'workflow_dispatch' && inputs\.publish == true && vars\.README_HEALTH_PUBLISH == 'enabled' \}\}$/m,
  );
  assert.equal(PUBLISH.match(/^ {2}[a-z-]+:$/gm)?.length, 1, 'exactly one job');
});

test('only the publish job may write; the workflow level stays read-only', () => {
  const workflowLevel = /^permissions:\n((?: {2}.*\n)+)/m.exec(PUBLISH)?.[1] ?? '';
  assert.equal(workflowLevel, '  actions: read\n  contents: read\n');
  const jobLevel = /^ {4}permissions:\n((?: {6}.*\n)+)/m.exec(PUBLISH)?.[1] ?? '';
  assert.equal(
    jobLevel,
    '      actions: read\n      contents: write\n      pull-requests: write\n',
  );
  const grants = PUBLISH.match(/^\s+[a-z-]+: (read|write|none)$/gm) ?? [];
  assert.deepEqual(grants.map((g) => g.trim()).sort(), [
    'actions: read',
    'actions: read',
    'contents: read',
    'contents: write',
    'pull-requests: write',
  ]);
  assert.ok(!/write-all|id-token|packages:|workflows:/.test(PUBLISH));
});

test('the job invokes the script enabled, once, behind the unchanged gate', () => {
  assert.deepEqual(PUBLISH.match(/--activation \w+/g), ['--activation enabled']);
  assert.match(PUBLISH, /"\$@" --activation enabled > "\$out\/result\.json"/);
  assert.match(PUBLISH, /preflight\)\n\s+set -- --mode preflight ;;/);
  assert.match(PUBLISH, /\*\)\n\s+echo "publication: unknown mode"; exit 2 ;;/);
});

test('one non-cancelling concurrency group serializes publication and maintenance', () => {
  assert.match(
    PUBLISH,
    /^concurrency:\n {2}group: readme-health-publication\n {2}cancel-in-progress: false$/m,
  );
});

test('the checkout is trusted main, pinned, without persisted credentials, and confirmed', () => {
  assert.match(
    PUBLISH,
    /uses: actions\/checkout@v7[\s\S]*?ref: \$\{\{ github\.sha \}\}\n\s+persist-credentials: false/,
  );
  assert.match(PUBLISH, /name: Confirm the trusted checkout/);
  for (const forbidden of [
    'npm ci',
    'npm install',
    'download-artifact',
    'github.event.workflow_run',
    'readme-health-dry-run',
  ]) {
    assert.ok(!PUBLISH.includes(forbidden), forbidden);
  }
});

test('the token is mapped once, to the documented variable, in the publish step only', () => {
  assert.deepEqual(PUBLISH.match(/\$\{\{ github\.token \}\}/g), ['${{ github.token }}']);
  assert.match(
    PUBLISH,
    /- id: publish[\s\S]*?README_HEALTH_PUBLISH_TOKEN: \$\{\{ github\.token \}\}/,
  );
  assert.ok(!PUBLISH.includes('QUALITY_VERDICT_GITHUB_TOKEN'));
  assert.ok(!PUBLISH.includes('secrets.'));
});

test('inputs reach the shell through the environment, never by interpolation', () => {
  const runBlocks = PUBLISH.split(/\n\s+run: /).slice(1);
  for (const block of runBlocks) {
    const body = block.split(/\n {6}- /)[0] ?? '';
    assert.ok(!body.includes('${{'), body.slice(0, 80));
  }
  assert.match(PUBLISH, /MODE: \$\{\{ inputs\.mode \}\}/);
});

test('the read-only dry run stays separate: no publication, no write, no maintenance', () => {
  for (const forbidden of [
    'readme-health-publish',
    'README_HEALTH_PUBLISH',
    'integrate-main',
    'write',
  ]) {
    assert.ok(!DRY_RUN.includes(forbidden), forbidden);
  }
  assert.match(DRY_RUN, /workflow_run:/);
});

test('an absent or invalid result never claims that nothing was written', () => {
  assert.match(
    PUBLISH,
    /echo "No valid publication result is available; repository write status is unconfirmed\." >> "\$GITHUB_STEP_SUMMARY"/,
  );
  assert.ok(!/Nothing was written|nothing was written/.test(PUBLISH));
  // The summary is appended only after the strict parser succeeded.
  assert.match(
    PUBLISH,
    /scripts\/readme-health-publish-summary\.ts "\$result" > "\$summary"; then\n\s+cat "\$summary" >> "\$GITHUB_STEP_SUMMARY"/,
  );
});
