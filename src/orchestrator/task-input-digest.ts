/**
 * Task-input digest (ADR-0014 section 3, Phase 1 slice 3).
 *
 * `task_input_digest` is the SHA-256 of the canonical JSON (see
 * `canonical-json.ts`) of the **version 1 projection** below, built only from
 * a note that `validateTaskNote` accepted. Pure: no I/O.
 *
 * Version 1 projection, with snake_case wire keys:
 *
 *   digest_version     1
 *   task_id            validated frontmatter value
 *   repository         validated frontmatter value
 *   base_branch        validated frontmatter value
 *   risk               validated frontmatter value
 *   allowed_paths      validated array, in the written order, duplicates kept
 *   max_repair_rounds  validated integer
 *   body               the parser's complete `note.body`: everything after the
 *                      closing `---`, line endings normalized to LF and nothing
 *                      else (whitespace and Unicode representation preserved,
 *                      extra sections and text before the first heading kept)
 *
 * Excluded: `status` (ADR-0014 section 3) and every derived parser field
 * (`sections`, `pathScope`, diagnostics).
 *
 * Any change to this projection or to its serialization is a new format and
 * must deliberately bump `TASK_INPUT_DIGEST_VERSION`; version 1 digests are
 * never reinterpreted.
 */
import { canonicalize, type CanonicalDocument, type CanonicalJsonValue } from './canonical-json.ts';
import type { TaskNote, TaskNoteResult } from './task-note.ts';

export const TASK_INPUT_DIGEST_VERSION = 1;

/** The version 1 projection of a validated note. */
export function taskInputProjection(note: TaskNote): CanonicalJsonValue {
  return {
    digest_version: TASK_INPUT_DIGEST_VERSION,
    task_id: note.taskId,
    repository: note.repository,
    base_branch: note.baseBranch,
    risk: note.risk,
    allowed_paths: [...note.allowedPaths],
    max_repair_rounds: note.maxRepairRounds,
    body: note.body,
  };
}

/**
 * The canonical task-input document of a validated note. A validated note
 * always canonicalizes: its strings come from strict UTF-8 decoding, so they
 * hold no lone surrogates, and its only number is 0, 1 or 2.
 */
export function taskInputDocument(note: TaskNote): CanonicalDocument {
  const result = canonicalize(taskInputProjection(note));
  if (!result.ok) {
    throw new Error(`task input could not be canonicalized: ${result.code}`);
  }
  return result.document;
}

/**
 * The parser-to-digest flow: a document for a valid parser result, and
 * `undefined` for an invalid one. An invalid note never produces a digest.
 */
export function taskInputDocumentFor(result: TaskNoteResult): CanonicalDocument | undefined {
  return result.valid ? taskInputDocument(result.note) : undefined;
}
