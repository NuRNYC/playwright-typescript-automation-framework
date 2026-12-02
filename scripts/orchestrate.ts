/**
 * Local agent orchestrator entry point (ADR-0014, proposed). Only the
 * offline commands are implemented. Supported invocation (Node 24, from the
 * repository root):
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts validate --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve --task <note.md> --run-id <run_id> --plan-digest <64-hex>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts status --run-id <run_id>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts status --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts show-plan --run-id <run_id>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts show-round --run-id <run_id> --round <n>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve-round --task <note.md> --run-id <run_id> --round <n> --round-digest <64-hex>
 *
 * `package.json` declares no module type, so a plain `node` invocation also
 * works but may additionally print Node's MODULE_TYPELESS_PACKAGE_JSON
 * loader warning, which includes the local repository path, on standard
 * error. The option above suppresses only that warning.
 *
 * All behaviour lives in `src/orchestrator/validate-cli.ts`,
 * `src/orchestrator/approve-cli.ts`, `src/orchestrator/approve-round.ts` and
 * `src/orchestrator/inspect-cli.ts`.
 * This entry point supplies the arguments, `HOME` (the only environment
 * variable it reads, to locate the per-user configuration file and, for
 * `approve`, `approve-round`, `status`, `show-plan` and `show-round`, the
 * run store beside it), the user
 * id, the working directory, the repository root (derived from this file's
 * own location, never from the working directory), the clock and the
 * filesystem adapters. It makes no Keychain call, no model call and no Git
 * call. `validate`, `status`, `show-plan` and `show-round` write no file and
 * take no lock; `approve` and `approve-round` write only through the run
 * store. Phase 1 has no worktree integration, so the changes observer given
 * to `approve-round` reports the worktree as unobservable and every
 * `approve-round` is refused with `changes_unobservable` after its other
 * checks; live worktree observation belongs to Phase 3b.
 *
 * Exit status, `validate`: 0 valid, 1 invalid content, 2 usage, 3 refused
 * access. `approve` and `approve-round`: 0 recorded, 2 usage, 3 refused,
 * 4 recorded with the final sync unconfirmed, 5 outcome unknown, 6 lock
 * release failed. `status`, `show-plan` and `show-round`: 0 shown, 1 run
 * record inconsistent, 2 usage, 3 refused.
 */
import { dirname } from 'node:path';

import { runApprove } from '../src/orchestrator/approve-cli.ts';
import { runApproveRound } from '../src/orchestrator/approve-round.ts';
import { isInspectCommand, runInspect } from '../src/orchestrator/inspect-cli.ts';
import { nodeReadOnlyFs } from '../src/orchestrator/note-file.ts';
import { nodeRunStoreFs } from '../src/orchestrator/run-store.ts';
import { runValidate } from '../src/orchestrator/validate-cli.ts';

const argv = process.argv.slice(2);
const home = process.env.HOME;
const uid = process.getuid?.() ?? -1;
const cwd = process.cwd();
// `process.argv[1]` is Node's absolute path of this script, so the
// repository root does not depend on the working directory. The approve
// and inspection commands resolve it with `realpath` before comparing.
const repositoryRoot = dirname(dirname(process.argv[1] ?? ''));

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

const result =
  argv[0] === 'approve'
    ? runApprove(argv, { home, uid, cwd, fs: nodeRunStoreFs, repositoryRoot, now })
    : argv[0] === 'approve-round'
      ? runApproveRound(argv, {
          home,
          uid,
          cwd,
          fs: nodeRunStoreFs,
          repositoryRoot,
          now,
          // Phase 1: no worktree integration, so changes are unobservable.
          observeChanges: () => ({ ok: false }),
        })
      : isInspectCommand(argv[0])
        ? runInspect(argv, { home, uid, cwd, fs: nodeRunStoreFs, repositoryRoot })
        : runValidate(argv, { home, uid, cwd, fs: nodeReadOnlyFs });
for (const line of result.stdout) {
  console.log(line);
}
for (const line of result.stderr) {
  console.error(line);
}
process.exitCode = result.exitCode;
