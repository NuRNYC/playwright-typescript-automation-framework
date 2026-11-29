/**
 * README health publication and explicit maintenance (ADR-0013, Phase C5E-3).
 *
 *   README_HEALTH_PUBLISH_TOKEN=… node scripts/readme-health-publish.ts \
 *     --mode publish --run-id <id> --run-attempt <n> \
 *     --prepared-on <YYYY-MM-DD> --activation <enabled|disabled>
 *
 *   README_HEALTH_PUBLISH_TOKEN=… node scripts/readme-health-publish.ts \
 *     --mode integrate-main --prepared-on <YYYY-MM-DD> --activation <enabled|disabled>
 *
 *   README_HEALTH_PUBLISH_TOKEN=… node scripts/readme-health-publish.ts \
 *     --mode preflight --activation <enabled|disabled>
 *
 * The thin shell around `src/reporting/readme-publication-cli.ts`, which
 * validates the arguments before any network access, wires the accepted
 * executor, evaluator, recorded-source renderer and transport, and returns
 * one aggregate JSON result (printed to standard output). Only
 * `--activation enabled` permits writes. The manual-only workflow passes
 * `enabled` from a job that runs only when its activation variable is set
 * (ADR-0013 sections 11 and 12). `preflight` creates unreferenced objects
 * only and never touches a ref or pull request.
 * Exit codes: 0 result printed (whatever the outcome), 1 token missing or
 * internal error, 2 usage error.
 *
 * Credential boundary (CLAUDE.md, ADR-0013 section 11): this file reads only
 * `README_HEALTH_PUBLISH_TOKEN`. The token is never accepted as an argument
 * or from a file, never printed and never persisted; error output is a
 * fixed code.
 */
import { nodeHttp } from '../src/reporting/verdict-cli.ts';
import { nodeHttpSend } from '../src/reporting/readme-publication-transport.ts';
import { runPublishCommand } from '../src/reporting/readme-publication-cli.ts';

runPublishCommand(process.argv.slice(2), process.env.README_HEALTH_PUBLISH_TOKEN, {
  http: nodeHttp,
  send: nodeHttpSend,
})
  .then((outcome) => {
    if (outcome.stdout.length > 0) process.stdout.write(outcome.stdout);
    if (outcome.stderr.length > 0) process.stderr.write(outcome.stderr);
    process.exitCode = outcome.exitCode;
  })
  .catch(() => {
    console.error('readme-health-publish: internal-error');
    process.exitCode = 1;
  });
