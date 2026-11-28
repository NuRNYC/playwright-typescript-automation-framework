/**
 * Event source selection step for the README health dry run (ADR-0013 C5D).
 *
 *   node scripts/readme-health-dry-run-source.ts <event-name> <event-payload-path> <output-path>
 *
 * Reads the triggering event payload through the bounded, no-follow reader,
 * selects the run attempt to evaluate (`selectDryRunSource`) and appends only
 * fixed keys with validated values to `<output-path>` (the step's
 * `GITHUB_OUTPUT` file). Payload text is never printed or written. Reads no
 * environment variable: the workflow passes the event name and both paths as
 * arguments. Exit codes: 0 selection written (eligible or rejected), 1 the
 * payload could not be read or the output not written, 2 usage error.
 */
import { appendFileSync } from 'node:fs';

import { nodeReadReadme } from '../src/reporting/readme-dry-run.ts';
import { selectDryRunSource, selectionOutput } from '../src/reporting/dry-run-source.ts';

/** GitHub event payloads are far smaller than this. */
const MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;

function main(argv: readonly string[]): number {
  const [eventName, payloadPath, outputPath, ...rest] = argv;
  if (
    eventName === undefined ||
    payloadPath === undefined ||
    outputPath === undefined ||
    rest.length > 0 ||
    !/^[a-z_]{1,64}$/.test(eventName)
  ) {
    console.error('readme-health-dry-run-source: usage');
    return 2;
  }
  const read = nodeReadReadme(payloadPath, MAX_PAYLOAD_BYTES);
  if (read.status !== 'ok') {
    console.error('readme-health-dry-run-source: payload-unreadable');
    return 1;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(read.text);
  } catch {
    payload = undefined;
  }
  const selection = selectDryRunSource(eventName, payload);
  appendFileSync(outputPath, selectionOutput(selection));
  console.log(
    selection.ok
      ? `readme-health-dry-run-source: selected ${selection.trigger} run ${String(selection.runId)} attempt ${String(selection.runAttempt)}`
      : `readme-health-dry-run-source: rejected ${selection.reason}`,
  );
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch {
  console.error('readme-health-dry-run-source: internal-error');
  process.exitCode = 1;
}
