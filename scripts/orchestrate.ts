/**
 * Local agent orchestrator entry point (ADR-0014, proposed). Only the
 * offline commands are implemented. Supported invocation (Node 24, from the
 * repository root):
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts validate --task <note.md>
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts approve --task <note.md> --run-id <run_id> --plan-digest <64-hex>
 *
 * `package.json` declares no module type, so a plain `node` invocation also
 * works but may additionally print Node's MODULE_TYPELESS_PACKAGE_JSON
 * loader warning, which includes the local repository path, on standard
 * error. The option above suppresses only that warning.
 *
 * All behaviour lives in `src/orchestrator/validate-cli.ts` and
 * `src/orchestrator/approve-cli.ts`. This entry point supplies the
 * arguments, `HOME` (the only environment variable it reads, to locate the
 * per-user configuration file and, for `approve`, the run store beside it),
 * the user id, the working directory, the repository root (derived from
 * this file's own location, never from the working directory), the clock
 * and the filesystem adapters. It makes no Keychain call, no model call and
 * no Git call. `validate` writes no file; `approve` writes only through the
 * run store.
 *
 * Exit status, `validate`: 0 valid, 1 invalid content, 2 usage, 3 refused
 * access. `approve`: 0 recorded, 2 usage, 3 refused, 4 recorded with the
 * final sync unconfirmed, 5 outcome unknown, 6 lock release failed.
 */
import { dirname } from 'node:path';

import { runApprove } from '../src/orchestrator/approve-cli.ts';
import { nodeReadOnlyFs } from '../src/orchestrator/note-file.ts';
import { nodeRunStoreFs } from '../src/orchestrator/run-store.ts';
import { runValidate } from '../src/orchestrator/validate-cli.ts';

const argv = process.argv.slice(2);
const home = process.env.HOME;
const uid = process.getuid?.() ?? -1;
const cwd = process.cwd();

const result =
  argv[0] === 'approve'
    ? runApprove(argv, {
        home,
        uid,
        cwd,
        fs: nodeRunStoreFs,
        // `process.argv[1]` is Node's absolute path of this script, so the
        // repository root does not depend on the working directory. The
        // approve command resolves it with `realpath` before comparing.
        repositoryRoot: dirname(dirname(process.argv[1] ?? '')),
        now: () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      })
    : runValidate(argv, { home, uid, cwd, fs: nodeReadOnlyFs });
for (const line of result.stdout) {
  console.log(line);
}
for (const line of result.stderr) {
  console.error(line);
}
process.exitCode = result.exitCode;
