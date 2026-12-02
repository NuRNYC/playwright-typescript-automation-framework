/**
 * Offline Phase 1 demo of the local agent orchestrator (ADR-0014, proposed).
 * Run from the repository root with Node 24:
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrator-demo.ts walkthrough "$(mktemp -d)"
 *
 * Phase 2 planning with a synthetic credential and a fake transport (no
 * Keychain, no network; `src/orchestrator/planning-demo.ts`):
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrator-demo.ts plan-walkthrough "$(mktemp -d)"
 *
 * Step by step, in one fixture directory (`<fixture>` must be absolute):
 *
 *   ... orchestrator-demo.ts init <fixture>
 *   ... orchestrator-demo.ts status <fixture>
 *   ... orchestrator-demo.ts show-plan <fixture>
 *   ... orchestrator-demo.ts approve <fixture> <plan-digest>
 *   ... orchestrator-demo.ts continue <fixture>
 *   ... orchestrator-demo.ts show-round <fixture> <round>
 *   ... orchestrator-demo.ts approve-round <fixture> <round> <round-digest>
 *
 * All behaviour lives in `src/orchestrator/offline-demo.ts`, which uses the
 * real offline orchestration, store and approval code with fake model
 * clients. This script reads no environment variable, makes no model,
 * Keychain or network call, starts no child process and writes only below
 * the fixture directory. The repository root is derived from this file's
 * own location. Exit status: 0 success, 1 demo failure, 2 usage; the
 * approval and inspection commands keep the real commands' statuses.
 */
import { dirname } from 'node:path';

import {
  demoApprove,
  demoApproveRound,
  demoContinue,
  demoInspect,
  initDemo,
  runWalkthrough,
  type DemoOutput,
} from '../src/orchestrator/offline-demo.ts';
import { runPlanWalkthrough } from '../src/orchestrator/planning-demo.ts';

const USAGE = [
  'usage: orchestrator-demo.ts walkthrough <fixture-dir>',
  '       orchestrator-demo.ts plan-walkthrough <fixture-dir>',
  '       orchestrator-demo.ts init|status|show-plan|continue <fixture-dir>',
  '       orchestrator-demo.ts approve <fixture-dir> <plan-digest>',
  '       orchestrator-demo.ts show-round <fixture-dir> <round>',
  '       orchestrator-demo.ts approve-round <fixture-dir> <round> <round-digest>',
];

const [command, fixture = '', ...rest] = process.argv.slice(2);
const repositoryRoot = dirname(dirname(process.argv[1] ?? ''));

function run(): DemoOutput {
  switch (command) {
    case 'walkthrough':
      return rest.length === 0 ? runWalkthrough(fixture, repositoryRoot) : usage();
    case 'init':
      return rest.length === 0 ? initDemo(fixture, repositoryRoot) : usage();
    case 'status':
    case 'show-plan':
      return rest.length === 0 ? demoInspect(fixture, repositoryRoot, command) : usage();
    case 'continue':
      return rest.length === 0 ? demoContinue(fixture) : usage();
    case 'approve':
      return rest.length === 1 ? demoApprove(fixture, repositoryRoot, rest[0] ?? '') : usage();
    case 'show-round':
      return rest.length === 1
        ? demoInspect(fixture, repositoryRoot, 'show-round', rest[0])
        : usage();
    case 'approve-round':
      return rest.length === 2
        ? demoApproveRound(fixture, repositoryRoot, rest[0] ?? '', rest[1] ?? '')
        : usage();
    default:
      return usage();
  }
}

function usage(): DemoOutput {
  return { exitCode: 2, lines: USAGE };
}

function print(result: DemoOutput): void {
  for (const line of result.lines) {
    console.log(line);
  }
  process.exitCode = result.exitCode;
}

if (command === 'plan-walkthrough' && fixture !== '' && rest.length === 0) {
  void runPlanWalkthrough(fixture, repositoryRoot).then(print, () => {
    console.log('demo error: outcome unknown');
    process.exitCode = 1;
  });
} else {
  print(fixture === '' && command !== undefined ? usage() : run());
}
