/**
 * Local agent orchestrator entry point (ADR-0014, proposed). Only the
 * offline command is implemented. Supported invocation (Node 24, from the
 * repository root):
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts validate --task <note.md>
 *
 * `package.json` declares no module type, so a plain `node` invocation also
 * works but may additionally print Node's MODULE_TYPELESS_PACKAGE_JSON
 * loader warning, which includes the local repository path, on standard
 * error. The option above suppresses only that warning.
 *
 * All behaviour lives in `src/orchestrator/validate-cli.ts`. This entry point
 * supplies the arguments, `HOME` (the only environment variable it reads,
 * to locate the per-user configuration file), the user id, the working
 * directory and the read-only filesystem adapter. It makes no Keychain call,
 * no model call and no Git call, and writes no file.
 *
 * Exit status: 0 valid, 1 invalid content, 2 usage, 3 refused access.
 */
import { nodeReadOnlyFs } from '../src/orchestrator/note-file.ts';
import { runValidate } from '../src/orchestrator/validate-cli.ts';

const result = runValidate(process.argv.slice(2), {
  home: process.env.HOME,
  uid: process.getuid?.() ?? -1,
  cwd: process.cwd(),
  fs: nodeReadOnlyFs,
});
for (const line of result.stdout) {
  console.log(line);
}
for (const line of result.stderr) {
  console.error(line);
}
process.exitCode = result.exitCode;
