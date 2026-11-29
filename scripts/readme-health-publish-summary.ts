/**
 * Job-summary renderer for one README health publication result (ADR-0013
 * section 11).
 *
 *   node scripts/readme-health-publish-summary.ts <result.json>
 *
 * Reads the result through the bounded, no-follow reader, re-validates it
 * strictly (`parsePublicationResult`, or `parsePreflightResult` for the
 * object-only preflight) and prints the Markdown summary to
 * standard output. The result is data: nothing from it is executed or
 * interpolated into shell code. Reads no environment variable. Exit codes:
 * 0 summary printed, 1 result missing or invalid, 2 usage error.
 */
import { nodeReadReadme } from '../src/reporting/readme-dry-run.ts';
import {
  MAX_RESULT_BYTES,
  parsePreflightResult,
  parsePublicationResult,
  renderPreflightSummary,
  renderPublicationSummary,
} from '../src/reporting/readme-publication-cli.ts';

function main(argv: readonly string[]): number {
  const [path, ...rest] = argv;
  if (path === undefined || rest.length > 0 || path.length === 0 || path.length > 4096) {
    console.error('readme-health-publish-summary: usage');
    return 2;
  }
  const read = nodeReadReadme(path, MAX_RESULT_BYTES);
  const text = read.status === 'ok' ? read.text : undefined;
  const result = text === undefined ? undefined : parsePublicationResult(text);
  const preflight = text === undefined ? undefined : parsePreflightResult(text);
  if (result !== undefined) {
    process.stdout.write(renderPublicationSummary(result));
    return 0;
  }
  if (preflight !== undefined) {
    process.stdout.write(renderPreflightSummary(preflight));
    return 0;
  }
  console.error('readme-health-publish-summary: result-invalid');
  return 1;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch {
  console.error('readme-health-publish-summary: internal-error');
  process.exitCode = 1;
}
