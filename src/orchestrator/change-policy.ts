/**
 * Offline change policy (ADR-0014 sections 4 and 9, Phase 1). Pure: no
 * filesystem, no clock, no environment, no network, no child process.
 * Everything only a live filesystem can answer arrives as an injected
 * observation, and every observation fails closed.
 *
 * Inputs.
 * - Inventories issued by `validateInventory`. Anything else throws
 *   `TypeError` (through `diffInventories`) before any observation is made.
 * - The task scope `{risk, allowedPaths}` (path-policy `PathScope`), read
 *   once into a frozen copy; a malformed scope throws `TypeError`.
 * - Generated-output directories issued by `validateGeneratedOutputDirs`:
 *   repository-relative literal directory paths in inventory path syntax,
 *   with no `*`, no duplicates or case variants and no nesting. An invalid
 *   list is refused there with fixed codes at indices, and `classifyRound`
 *   accepts only an issued list (`TypeError` otherwise), so an invalid list
 *   can never be used.
 * - Observations, plain functions in an options object, each read once with
 *   `Object.getOwnPropertyDescriptor` (an accessor or a non-function throws
 *   `TypeError`) and called without a receiver:
 *   - `parentLocation(path)`: where the changed path's parent directory lies
 *     when resolved with `realpath` segment by segment, never following the
 *     changed entry itself; for a parent that no longer exists, its deepest
 *     existing ancestor;
 *   - `symlinkLocation(path)`: where a symlink entry resolves;
 *   - `directoryLocation(dir)`: where a generated-output directory resolves
 *     (the directory itself followed; when it does not exist, its deepest
 *     existing ancestor);
 *   - `rehashOutput(path)`: the lowercase hex SHA-256 of a verifier output
 *     that is still a regular file, or `null` when nothing exists at the
 *     path; it must throw for anything else.
 *   A location is `inside` or `outside` the worktree, compared segment by
 *   segment by the caller. A thrown value of any type, `unknown`, or any
 *   other return value (a Promise included) counts as unresolved.
 *
 * Checks.
 * 1. `checkBaseline(baseline, {symlinkLocation})`, before the child first
 *    runs (section 4): every baseline symlink must resolve inside the
 *    worktree. `outside` gives `symlink_outside`, unresolved gives
 *    `symlink_unresolved`; both block with `symlink_escape`. Files are not
 *    observed.
 * 2. `classifyRound({previous, afterChild, afterVerification, scope,
 *    generatedOutputDirs, probes, workLimit?})`, where `previous` is the
 *    baseline for round 0 and the previous round's accepted inventory
 *    afterwards, `afterChild` is I1 and `afterVerification` is I2.
 *    - Generated-output directories (every round, in path order): a
 *      directory that is, lies under or contains a protected path
 *      (`generated_output_protected`); one that is a symlink entry, or has a
 *      symlink entry as an ancestor, in any of the three inventories, compared
 *      with `caseKey` (`generated_output_symlink`); one that resolves outside
 *      (`generated_output_outside`) or cannot be resolved
 *      (`generated_output_unresolved`). All give `unclear_origin`.
 *    - Child changes: every difference `previous` -> I1, wherever it lies.
 *      Ignored paths and generated-output directories get no exemption. Per
 *      changed path, in UTF-8 path order:
 *      - a symlink before or after (created, changed, retargeted, deleted,
 *        or a file <-> symlink kind change) is always `symlink_change`,
 *        whatever `allowed_paths` says;
 *      - a symlink after the change is observed: `symlink_outside` or
 *        `symlink_unresolved`;
 *      - its parent is observed: `parent_outside` or `parent_unresolved`;
 *      - the path is authorized with `authorizePath` (added, deleted, and
 *        modified with any `CHANGE_FLAGS` flag, so classification-only and
 *        mode-only changes too): `plan_only_task` (empty `allowed_paths`,
 *        so every change is a violation), `protected_needs_high_risk`,
 *        `protected_needs_literal_entry`, `outside_scope`, or
 *        `match_too_complex`;
 *      - two changed paths with the same `caseKey` (for example removal of
 *        `Readme.md` plus addition of `README.md`) each get
 *        `case_collision`.
 *      A rename appears as a removal plus an addition, so both the source
 *      and the destination are authorized. A copy appears as an addition
 *      only; its unchanged source is not a change and is not checked.
 *    - Verifier side: every difference I1 -> I2. The verifier output set is
 *      exactly the regular files absent from I1, present in I2 and strictly
 *      under a generated-output directory, by exact, case-sensitive,
 *      segment-wise containment (`test-results-old/x` is not under
 *      `test-results`), each with its SHA-256. Any other difference blocks:
 *      `verifier_modified` (any flag), `verifier_deleted` (including a file
 *      the child created), `verifier_symlink` (a symlink added, or a file
 *      turned into one), `outside_generated_output`. All give
 *      `unclear_origin`.
 * 3. `checkCleanup(outputs, {rehashOutput})`, before deletion: each recorded
 *    output is re-hashed once, in path order. A different digest gives
 *    `output_changed`, `null` gives `output_missing`, anything else
 *    `output_unverifiable`; all give `unclear_origin`. Only a set issued by
 *    `classifyRound` is accepted (`TypeError` otherwise).
 *
 * Every rule that cannot be decided fails closed: an unresolved observation
 * is a finding, and a path that cannot be classified (its parent or symlink
 * cannot be resolved, or matching runs out of budget) is a violation.
 *
 * Work limit. One `WorkBudget` per `classifyRound` call, `MATCH_WORK_LIMIT`
 * units unless `workLimit` lowers it, is shared by every child change and
 * every `allowed_paths` entry. When it runs out, the path being checked gets
 * `match_too_complex` and no later path is authorized; the other checks
 * still run. A round that would otherwise pass is then blocked.
 *
 * Outcome. `{ok: true, ...}` or `{ok: false, reason, findings}`. Each finding
 * is `{path, change, rule}`: a validated repository-relative path, a change
 * type (`added`, `modified`, `deleted`, or `none` for a finding that is not
 * an inventory difference: a baseline symlink, a generated-output directory,
 * an unverifiable output) and a fixed rule code. Findings list every problem,
 * sorted by UTF-8 path order, then `CHANGE_RULES` order, then
 * `CHANGE_TYPES` order; a path carries a rule at most once. The reason is the
 * first of `CHANGE_POLICY_REASONS` (`unclear_origin`, then `symlink_escape`,
 * then `path_violation`) that any finding maps to in `RULE_REASONS`:
 * unclear origin first, because it makes every attribution unreliable; then
 * a symlink escape, because it can bypass the path checks themselves; then
 * an ordinary scope violation. Results never hold file contents, symlink
 * targets or other free text, and are deep-frozen.
 *
 * Non-claims. Observations are evidence at one moment, not proof; a parent
 * swapped after it was observed is not detected. Writer checks
 * (`writer-checks.ts`) and live collection are separate layers. Submodules
 * (gitlinks) and other unsupported entry kinds never reach this module:
 * `validateInventory` refuses them, and an inventory that cannot be
 * completed must block with `unclear_origin` in the caller. Verifier
 * outputs are not parent-observed; their containment rests on the directory
 * checks.
 *
 * Copies (section 9 change table: a copy's source and destination must both
 * be allowed; clarification of 2026-12-01). Two snapshots cannot show that
 * a file was copied: a copy leaves its source unchanged, so the diff holds
 * only the destination, which is authorized like any added file. That is
 * not source authorization, and nothing here infers copies from equal
 * content. Source checks therefore need copy provenance, supplied as
 * `copyClaims`: each claim names a destination, its source and the status
 * of the provenance record behind it. For every claim, in claim order:
 * - a malformed or duplicate claim (a path the inventory syntax refuses, a
 *   source equal to its destination, a destination claimed twice) is
 *   `copy_claim_invalid`;
 * - no source is `copy_source_missing`; no provenance record is
 *   `copy_provenance_missing`; any status other than `verified` is
 *   `copy_provenance_unverified`;
 * - a destination that is not a file added or modified by the child this
 *   round is `copy_destination_unchanged`, and a source that is not in the
 *   previous inventory is `copy_source_absent`;
 * all of which give `unclear_origin`. With verified provenance, the source
 * is authorized with `authorizePath` like a child change (findings at the
 * source, change type `copy_source`, the usual scope rules); the
 * destination already was. The result's `copySources` says what was
 * established: `not_established` when no claim was supplied (any copy had
 * only its destination checked), `claims_authorized` when every supplied
 * claim was verified and both of its paths authorized. Which component
 * records copies, and how its records are verified, is not defined: live
 * provenance is pending, and Phase 1 tests use synthetic claims only.
 */
import { createHash } from 'node:crypto';

import {
  compareUtf8,
  diffInventories,
  isValidatedInventory,
  validateInventory,
  type Inventory,
  type InventoryDiff,
  type InventoryEntry,
  type InventoryProblemCode,
} from './change-inventory.ts';
import {
  MATCH_WORK_LIMIT,
  PROTECTED_DIRECTORIES,
  WorkBudget,
  authorizePath,
  caseKey,
  isProtectedPath,
  type PathRefusal,
  type PathScope,
} from './path-policy.ts';
import { MAX_NOTE_BYTES, RISKS, type Risk } from './task-note.ts';

/** Block reasons in precedence order. Frozen. */
export const CHANGE_POLICY_REASONS = Object.freeze([
  'unclear_origin',
  'symlink_escape',
  'path_violation',
] as const);
export type ChangePolicyReason = (typeof CHANGE_POLICY_REASONS)[number];

/**
 * Change types in finding order; `none` marks a finding that is not a
 * difference, and `copy_source` one at a claimed copy's source. Frozen.
 */
export const CHANGE_TYPES = Object.freeze([
  'added',
  'modified',
  'deleted',
  'none',
  'copy_source',
] as const);
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** A child change type (never `none` or `copy_source`). */
export type ChildChangeType = Exclude<ChangeType, 'none' | 'copy_source'>;

/** Rule codes in finding order. Frozen. */
export const CHANGE_RULES = Object.freeze([
  'generated_output_protected',
  'generated_output_symlink',
  'generated_output_outside',
  'generated_output_unresolved',
  'verifier_modified',
  'verifier_deleted',
  'verifier_symlink',
  'outside_generated_output',
  'output_changed',
  'output_missing',
  'output_unverifiable',
  'symlink_outside',
  'symlink_unresolved',
  'parent_outside',
  'parent_unresolved',
  'symlink_change',
  'case_collision',
  'plan_only_task',
  'protected_needs_high_risk',
  'protected_needs_literal_entry',
  'outside_scope',
  'match_too_complex',
  'copy_claim_invalid',
  'copy_source_missing',
  'copy_provenance_missing',
  'copy_provenance_unverified',
  'copy_destination_unchanged',
  'copy_source_absent',
] as const);
export type ChangeRule = (typeof CHANGE_RULES)[number];

/** The block reason of each rule. Frozen. */
export const RULE_REASONS = Object.freeze({
  generated_output_protected: 'unclear_origin',
  generated_output_symlink: 'unclear_origin',
  generated_output_outside: 'unclear_origin',
  generated_output_unresolved: 'unclear_origin',
  verifier_modified: 'unclear_origin',
  verifier_deleted: 'unclear_origin',
  verifier_symlink: 'unclear_origin',
  outside_generated_output: 'unclear_origin',
  output_changed: 'unclear_origin',
  output_missing: 'unclear_origin',
  output_unverifiable: 'unclear_origin',
  symlink_outside: 'symlink_escape',
  symlink_unresolved: 'symlink_escape',
  parent_outside: 'symlink_escape',
  parent_unresolved: 'symlink_escape',
  symlink_change: 'path_violation',
  case_collision: 'path_violation',
  plan_only_task: 'path_violation',
  protected_needs_high_risk: 'path_violation',
  protected_needs_literal_entry: 'path_violation',
  outside_scope: 'path_violation',
  match_too_complex: 'path_violation',
  copy_claim_invalid: 'unclear_origin',
  copy_source_missing: 'unclear_origin',
  copy_provenance_missing: 'unclear_origin',
  copy_provenance_unverified: 'unclear_origin',
  copy_destination_unchanged: 'unclear_origin',
  copy_source_absent: 'unclear_origin',
} as const satisfies Readonly<Record<ChangeRule, ChangePolicyReason>>);

/** `authorizePath` refusals as rule codes. */
const REFUSAL_RULES = Object.freeze({
  'plan-only-task': 'plan_only_task',
  'outside-scope': 'outside_scope',
  'protected-needs-high-risk': 'protected_needs_high_risk',
  'protected-needs-literal-entry': 'protected_needs_literal_entry',
  'match-too-complex': 'match_too_complex',
} as const satisfies Readonly<Record<PathRefusal, ChangeRule>>);

/** What a location observation may report. Frozen. */
export const RESOLVED_LOCATIONS = Object.freeze(['inside', 'outside', 'unknown'] as const);
export type ResolvedLocation = (typeof RESOLVED_LOCATIONS)[number];

/** Generated-output directories per list. */
export const MAX_GENERATED_OUTPUT_DIRS = 64;

/** Why `validateGeneratedOutputDirs` refuses a list. Frozen. */
export const GENERATED_OUTPUT_PROBLEMS = Object.freeze([
  'not-array',
  'too-many-dirs',
  'unsupported-structure',
  'sparse-array',
  'not-string',
  'path-wildcard',
  'path-invalid',
  'duplicate-dir',
  'nested-dir',
] as const);
export type GeneratedOutputProblemCode = (typeof GENERATED_OUTPUT_PROBLEMS)[number];

export interface GeneratedOutputProblem {
  readonly code: GeneratedOutputProblemCode;
  /** The element index, or `null` for the list as a whole. Never path text. */
  readonly index: number | null;
}

export interface GeneratedOutputDirs {
  /** Sorted by UTF-8 path order. */
  readonly dirs: readonly string[];
}

export type GeneratedOutputResult =
  | { readonly ok: true; readonly outputDirs: GeneratedOutputDirs }
  | { readonly ok: false; readonly problems: readonly GeneratedOutputProblem[] };

export type LocationProbe = (path: string) => ResolvedLocation;

export interface BaselineProbes {
  readonly symlinkLocation: LocationProbe;
}

export interface RoundProbes {
  readonly parentLocation: LocationProbe;
  readonly symlinkLocation: LocationProbe;
  readonly directoryLocation: LocationProbe;
}

export interface CleanupProbes {
  readonly rehashOutput: (path: string) => string | null;
}

/** The only provenance status that lets a copy claim be checked. */
export const COPY_PROVENANCE_VERIFIED = 'verified';

/** Copy claims per round. */
export const MAX_COPY_CLAIMS = 4096;

/**
 * One claimed copy and the status of the provenance record behind it
 * (synthetic in Phase 1; see the module comment).
 */
export interface CopyClaim {
  readonly destination: string;
  /** Absent when the claim names no source. */
  readonly source?: string | undefined;
  /** Absent when no provenance record backs the claim. */
  readonly provenance?: string | undefined;
}

/** What a round established about copy sources (see the module comment). */
export type CopySourceStatus = 'not_established' | 'claims_authorized';

export interface RoundInput {
  /** The baseline (round 0) or the previous round's accepted inventory. */
  readonly previous: Inventory;
  /** I1: after the child, before verification. */
  readonly afterChild: Inventory;
  /** I2: after verification. */
  readonly afterVerification: Inventory;
  readonly scope: PathScope;
  readonly generatedOutputDirs: GeneratedOutputDirs;
  readonly probes: RoundProbes;
  /** Lowers the shared work budget; at most `MATCH_WORK_LIMIT` (the default). */
  readonly workLimit?: number;
  /** Copy provenance; absent or empty when none was observed. */
  readonly copyClaims?: readonly CopyClaim[];
}

export interface ChangeFinding {
  readonly path: string;
  readonly change: ChangeType;
  readonly rule: ChangeRule;
}

export interface PolicyBlock {
  readonly ok: false;
  readonly reason: ChangePolicyReason;
  readonly findings: readonly ChangeFinding[];
}

export interface ChildChange {
  readonly path: string;
  readonly change: ChildChangeType;
}

export interface VerifierOutput {
  readonly path: string;
  readonly sha256: string;
}

/** A verifier output set issued by `classifyRound`, sorted by UTF-8 path order. */
export type VerifierOutputSet = readonly VerifierOutput[];

export type BaselineResult = { readonly ok: true } | PolicyBlock;

export type RoundResult =
  | {
      readonly ok: true;
      readonly childChanges: readonly ChildChange[];
      readonly verifierOutputs: VerifierOutputSet;
      /** Never a claim that destination-only checks authorized a source. */
      readonly copySources: CopySourceStatus;
    }
  | PolicyBlock;

export type CleanupResult = { readonly ok: true } | PolicyBlock;

const OK: { readonly ok: true } = Object.freeze({ ok: true });
const DIGEST = /^[0-9a-f]{64}$/;
const INDEX = /^(?:0|[1-9][0-9]*)$/;
const EMPTY_SHA256 = createHash('sha256').digest('hex');

/** Lists issued by `validateGeneratedOutputDirs`. */
const issuedDirs = new WeakSet<GeneratedOutputDirs>();
/** Output sets issued by `classifyRound`. */
const issuedOutputs = new WeakSet<VerifierOutputSet>();

// ---------------------------------------------------------------------------
// Generated-output directories
// ---------------------------------------------------------------------------

/**
 * Validates an operator list of generated-output directories. Each element
 * must be a string without `*` that passes `validateInventory`'s path rules
 * (checked by validating it as a synthetic file entry, so the syntax is
 * exactly the inventory's). Duplicates and case variants (`duplicate-dir`,
 * at the later index) and a directory containing another (`nested-dir`, at
 * the ancestor's index) are refused. Never throws; problems never contain
 * supplied text.
 */
export function validateGeneratedOutputDirs(input: unknown): GeneratedOutputResult {
  const elements = readDense(input, MAX_GENERATED_OUTPUT_DIRS);
  if (typeof elements === 'string') {
    const code = elements === 'too-many' ? 'too-many-dirs' : elements;
    return refuseDirs([{ code, index: null }]);
  }
  const problems: GeneratedOutputProblem[] = [];
  const candidates: Record<string, unknown>[] = [];
  const origins: number[] = [];
  for (const [index, element] of elements.entries()) {
    if (typeof element !== 'string') {
      problems.push({ code: 'not-string', index });
    } else if (element.includes('*')) {
      problems.push({ code: 'path-wildcard', index });
    } else {
      candidates.push({
        path: element,
        classification: 'tracked',
        kind: 'file',
        mode: 0,
        size: 0,
        sha256: EMPTY_SHA256,
      });
      origins.push(index);
    }
  }
  const validated = validateInventory(candidates);
  if (!validated.ok) {
    for (const problem of validated.problems) {
      const index = problem.index === null ? null : (origins[problem.index] ?? null);
      problems.push({ code: dirProblem(problem.code), index });
    }
  }
  if (problems.length > 0 || !validated.ok) {
    return refuseDirs(problems);
  }
  const dirs = Object.freeze(validated.inventory.entries.map((entry) => entry.path));
  const outputDirs: GeneratedOutputDirs = Object.freeze({ dirs });
  issuedDirs.add(outputDirs);
  return Object.freeze({ ok: true, outputDirs });
}

function dirProblem(code: InventoryProblemCode): GeneratedOutputProblemCode {
  switch (code) {
    case 'duplicate-path':
    case 'case-equivalent-path':
      return 'duplicate-dir';
    case 'leaf-has-descendant':
      return 'nested-dir';
    default:
      return 'path-invalid';
  }
}

function refuseDirs(problems: GeneratedOutputProblem[]): GeneratedOutputResult {
  const rank = (code: GeneratedOutputProblemCode): number =>
    GENERATED_OUTPUT_PROBLEMS.indexOf(code);
  const sorted = problems
    .map((problem) => Object.freeze({ code: problem.code, index: problem.index }))
    .sort((a, b) => (a.index ?? -1) - (b.index ?? -1) || rank(a.code) - rank(b.code));
  return Object.freeze({ ok: false, problems: Object.freeze(sorted) });
}

// ---------------------------------------------------------------------------
// Baseline
// ---------------------------------------------------------------------------

/**
 * Section 4: every baseline symlink must resolve inside the worktree. Throws
 * `TypeError` for an inventory not issued by `validateInventory` or a
 * malformed probe object, before any observation.
 */
export function checkBaseline(baseline: Inventory, probes: BaselineProbes): BaselineResult {
  requireIssued(baseline, 'baseline');
  const symlinkLocation = readFunction(probes, 'symlinkLocation', 'baseline probes');
  const findings: ChangeFinding[] = [];
  for (const entry of baseline.entries) {
    if (entry.kind === 'symlink') {
      observeSymlink(symlinkLocation, entry.path, 'none', findings);
    }
  }
  return settle(findings) ?? OK;
}

// ---------------------------------------------------------------------------
// Round classification
// ---------------------------------------------------------------------------

/**
 * Classifies one round (see the module comment). Throws `TypeError` for a
 * malformed input object, scope or probe object, an unissued inventory or
 * directory list, and `RangeError` for a `workLimit` that is not a safe
 * integer from 0 to `MATCH_WORK_LIMIT`; all before any observation.
 */
export function classifyRound(input: RoundInput): RoundResult {
  const what = 'round input';
  const previous = ownValue(input, 'previous', what) as Inventory;
  const afterChild = ownValue(input, 'afterChild', what) as Inventory;
  const afterVerification = ownValue(input, 'afterVerification', what) as Inventory;
  const scope = readScope(ownValue(input, 'scope', what));
  const outputDirs = ownValue(input, 'generatedOutputDirs', what) as GeneratedOutputDirs;
  if (!issuedDirs.has(outputDirs)) {
    throw new TypeError('generatedOutputDirs must come from validateGeneratedOutputDirs');
  }
  const probeObject = ownValue(input, 'probes', what);
  const probes = {
    parentLocation: readFunction(probeObject, 'parentLocation', 'round probes'),
    symlinkLocation: readFunction(probeObject, 'symlinkLocation', 'round probes'),
    directoryLocation: readFunction(probeObject, 'directoryLocation', 'round probes'),
  };
  const budget = new WorkBudget(readWorkLimit(input));
  const claims = readCopyClaims(input);
  // Both diffs throw for an unissued inventory before anything is observed.
  const childDiff = diffInventories(previous, afterChild);
  const verifierDiff = diffInventories(afterChild, afterVerification);

  const findings: ChangeFinding[] = [];
  checkOutputDirs(
    outputDirs.dirs,
    [previous, afterChild, afterVerification],
    probes.directoryLocation,
    findings,
  );
  const childChanges = checkChildChanges(childDiff, scope, budget, probes, findings);
  checkCopyClaims(claims, childChanges, previous, scope, budget, findings);
  const outputs = checkVerifierChanges(verifierDiff, outputDirs.dirs, findings);
  const block = settle(findings);
  if (block !== undefined) {
    return block;
  }
  const verifierOutputs: VerifierOutputSet = Object.freeze(outputs);
  issuedOutputs.add(verifierOutputs);
  return Object.freeze({
    ok: true,
    childChanges: Object.freeze(childChanges),
    verifierOutputs,
    copySources: claims.length === 0 ? 'not_established' : 'claims_authorized',
  });
}

/**
 * Copy claims (see the module comment), in claim order. A source is
 * authorized only for a claim with verified provenance, a source and a
 * destination this round changed.
 */
function checkCopyClaims(
  claims: readonly ReadClaim[],
  childChanges: readonly ChildChange[],
  previous: Inventory,
  scope: PathScope,
  budget: WorkBudget,
  findings: ChangeFinding[],
): void {
  const changed = new Map(childChanges.map((change) => [change.path, change.change]));
  const before = new Set(previous.entries.map((entry) => entry.path));
  const seen = new Set<string>();
  for (const claim of claims) {
    const { destination, source, provenance } = claim;
    const destinationChange = changed.get(destination);
    const destinationType: ChangeType =
      destinationChange === 'added' || destinationChange === 'modified'
        ? destinationChange
        : 'none';
    if (
      !isInventoryPath(destination) ||
      (source !== undefined && (!isInventoryPath(source) || source === destination)) ||
      seen.has(destination)
    ) {
      findings.push(finding(destination, destinationType, 'copy_claim_invalid'));
      continue;
    }
    seen.add(destination);
    let usable = true;
    if (source === undefined) {
      findings.push(finding(destination, destinationType, 'copy_source_missing'));
      usable = false;
    }
    if (provenance === undefined) {
      findings.push(finding(destination, destinationType, 'copy_provenance_missing'));
      usable = false;
    } else if (provenance !== COPY_PROVENANCE_VERIFIED) {
      findings.push(finding(destination, destinationType, 'copy_provenance_unverified'));
      usable = false;
    }
    if (destinationType === 'none') {
      findings.push(finding(destination, 'none', 'copy_destination_unchanged'));
      usable = false;
    }
    if (source === undefined) {
      continue;
    }
    if (!before.has(source)) {
      findings.push(finding(source, 'copy_source', 'copy_source_absent'));
      usable = false;
    }
    if (!usable) {
      continue;
    }
    const decision = authorizePath(source, scope, budget);
    if (!decision.ok) {
      findings.push(finding(source, 'copy_source', REFUSAL_RULES[decision.code]));
    }
  }
}

/** A claim read once into checked fields. */
interface ReadClaim {
  readonly destination: string;
  readonly source: string | undefined;
  readonly provenance: string | undefined;
}

/**
 * The claims of a round input, each field read once. Absent or empty means
 * none. A structure that is not a dense array of plain objects with string
 * fields is a caller mistake (`TypeError`); path syntax and provenance are
 * judged by `checkCopyClaims`, so a bad claim blocks rather than throws.
 */
function readCopyClaims(input: unknown): readonly ReadClaim[] {
  const descriptor =
    typeof input === 'object' && input !== null
      ? Object.getOwnPropertyDescriptor(input, 'copyClaims')
      : undefined;
  if (descriptor === undefined) {
    return [];
  }
  if (!('value' in descriptor)) {
    throw new TypeError('copyClaims must be an own data property');
  }
  if (descriptor.value === undefined) {
    return [];
  }
  const items = readDense(descriptor.value, MAX_COPY_CLAIMS);
  if (!Array.isArray(items)) {
    throw new TypeError('copyClaims must be a dense array of at most MAX_COPY_CLAIMS claims');
  }
  return items.map((item) => {
    const destination = ownValue(item, 'destination', 'copy claim');
    const source = optionalOwn(item, 'source');
    const provenance = optionalOwn(item, 'provenance');
    const keys = Object.keys(item as object);
    if (
      typeof destination !== 'string' ||
      (source !== undefined && typeof source !== 'string') ||
      (provenance !== undefined && typeof provenance !== 'string') ||
      keys.some((key) => key !== 'destination' && key !== 'source' && key !== 'provenance')
    ) {
      throw new TypeError('copy claim fields must be strings, with no other keys');
    }
    return Object.freeze({ destination, source, provenance });
  });
}

/** An optional own data property; `undefined` when absent. Accessors throw. */
function optionalOwn(source: unknown, name: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, name);
  if (descriptor === undefined) {
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new TypeError(`copy claim ${name} must be a data property`);
  }
  return descriptor.value as unknown;
}

/** Whether `path` passes the inventory path rules (validated as a synthetic entry). */
function isInventoryPath(path: string): boolean {
  return validateInventory([
    { path, classification: 'tracked', kind: 'file', mode: 0, size: 0, sha256: EMPTY_SHA256 },
  ]).ok;
}

function checkOutputDirs(
  dirs: readonly string[],
  inventories: readonly Inventory[],
  directoryLocation: Probe,
  findings: ChangeFinding[],
): void {
  const symlinkKeys = new Set<string>();
  for (const inventory of inventories) {
    for (const entry of inventory.entries) {
      if (entry.kind === 'symlink') {
        symlinkKeys.add(caseKey(entry.path));
      }
    }
  }
  for (const dir of dirs) {
    if (isProtectedPath(dir) || containsProtectedDirectory(dir)) {
      findings.push(finding(dir, 'none', 'generated_output_protected'));
    }
    if (selfAndAncestorKeys(dir).some((key) => symlinkKeys.has(key))) {
      findings.push(finding(dir, 'none', 'generated_output_symlink'));
    }
    const where = observe(directoryLocation, dir);
    if (where !== 'inside') {
      const rule = where === 'outside' ? 'generated_output_outside' : 'generated_output_unresolved';
      findings.push(finding(dir, 'none', rule));
    }
  }
}

/** A protected directory strictly under `dir`, compared with `caseKey`. */
function containsProtectedDirectory(dir: string): boolean {
  const prefix = `${caseKey(dir)}/`;
  return PROTECTED_DIRECTORIES.some((protectedDir) => caseKey(protectedDir).startsWith(prefix));
}

/** Case keys of `path` and of each of its ancestors. */
function selfAndAncestorKeys(path: string): string[] {
  const segments = path.split('/');
  return segments.map((_, i) => caseKey(segments.slice(0, i + 1).join('/')));
}

interface ChangeItem {
  readonly path: string;
  readonly change: ChildChangeType;
  readonly before: InventoryEntry | undefined;
  readonly after: InventoryEntry | undefined;
}

function changeItems(diff: InventoryDiff): ChangeItem[] {
  const items: ChangeItem[] = [
    ...diff.added.map((after) => ({
      path: after.path,
      change: 'added' as const,
      before: undefined,
      after,
    })),
    ...diff.removed.map((before) => ({
      path: before.path,
      change: 'deleted' as const,
      before,
      after: undefined,
    })),
    ...diff.modified.map((item) => ({
      path: item.path,
      change: 'modified' as const,
      before: item.before,
      after: item.after,
    })),
  ];
  return items.sort((a, b) => compareUtf8(a.path, b.path));
}

function checkChildChanges(
  diff: InventoryDiff,
  scope: PathScope,
  budget: WorkBudget,
  probes: { readonly parentLocation: Probe; readonly symlinkLocation: Probe },
  findings: ChangeFinding[],
): ChildChange[] {
  const items = changeItems(diff);
  const byKey = new Map<string, ChangeItem[]>();
  let exhausted = false;
  for (const item of items) {
    if (item.before?.kind === 'symlink' || item.after?.kind === 'symlink') {
      findings.push(finding(item.path, item.change, 'symlink_change'));
    }
    if (item.after?.kind === 'symlink') {
      observeSymlink(probes.symlinkLocation, item.path, item.change, findings);
    }
    const parent = observe(probes.parentLocation, item.path);
    if (parent !== 'inside') {
      const rule = parent === 'outside' ? 'parent_outside' : 'parent_unresolved';
      findings.push(finding(item.path, item.change, rule));
    }
    if (!exhausted) {
      const decision = authorizePath(item.path, scope, budget);
      if (!decision.ok) {
        findings.push(finding(item.path, item.change, REFUSAL_RULES[decision.code]));
        exhausted = decision.code === 'match-too-complex';
      }
    }
    const key = caseKey(item.path);
    const group = byKey.get(key);
    if (group === undefined) {
      byKey.set(key, [item]);
    } else {
      group.push(item);
    }
  }
  for (const group of byKey.values()) {
    if (group.length > 1) {
      for (const item of group) {
        findings.push(finding(item.path, item.change, 'case_collision'));
      }
    }
  }
  return items.map((item) => Object.freeze({ path: item.path, change: item.change }));
}

function checkVerifierChanges(
  diff: InventoryDiff,
  dirs: readonly string[],
  findings: ChangeFinding[],
): VerifierOutput[] {
  const outputs: VerifierOutput[] = [];
  for (const entry of diff.added) {
    let accepted = true;
    if (entry.kind === 'symlink') {
      findings.push(finding(entry.path, 'added', 'verifier_symlink'));
      accepted = false;
    }
    if (!dirs.some((dir) => entry.path.startsWith(`${dir}/`))) {
      findings.push(finding(entry.path, 'added', 'outside_generated_output'));
      accepted = false;
    }
    if (accepted) {
      outputs.push(Object.freeze({ path: entry.path, sha256: entry.sha256 }));
    }
  }
  for (const entry of diff.removed) {
    findings.push(finding(entry.path, 'deleted', 'verifier_deleted'));
  }
  for (const item of diff.modified) {
    findings.push(finding(item.path, 'modified', 'verifier_modified'));
    if (item.after.kind === 'symlink') {
      findings.push(finding(item.path, 'modified', 'verifier_symlink'));
    }
  }
  return outputs;
}

// ---------------------------------------------------------------------------
// Cleanup
// ---------------------------------------------------------------------------

/**
 * Re-hashes each recorded verifier output before deletion. Throws
 * `TypeError` for a set not issued by `classifyRound` or a malformed probe
 * object, before any observation.
 */
export function checkCleanup(outputs: VerifierOutputSet, probes: CleanupProbes): CleanupResult {
  if (!issuedOutputs.has(outputs)) {
    throw new TypeError('checkCleanup accepts only a verifier output set from classifyRound');
  }
  const rehashOutput = readFunction(probes, 'rehashOutput', 'cleanup probes');
  const findings: ChangeFinding[] = [];
  for (const output of outputs) {
    let value: unknown;
    try {
      value = rehashOutput(output.path);
    } catch {
      value = undefined;
    }
    if (value === null) {
      findings.push(finding(output.path, 'deleted', 'output_missing'));
    } else if (typeof value !== 'string' || !DIGEST.test(value)) {
      findings.push(finding(output.path, 'none', 'output_unverifiable'));
    } else if (value !== output.sha256) {
      findings.push(finding(output.path, 'modified', 'output_changed'));
    }
  }
  return settle(findings) ?? OK;
}

// ---------------------------------------------------------------------------
// Findings and outcome
// ---------------------------------------------------------------------------

function finding(path: string, change: ChangeType, rule: ChangeRule): ChangeFinding {
  return Object.freeze({ path, change, rule });
}

function compareFindings(a: ChangeFinding, b: ChangeFinding): number {
  return (
    compareUtf8(a.path, b.path) ||
    CHANGE_RULES.indexOf(a.rule) - CHANGE_RULES.indexOf(b.rule) ||
    CHANGE_TYPES.indexOf(a.change) - CHANGE_TYPES.indexOf(b.change)
  );
}

/** A frozen block for any findings, or `undefined` when there are none. */
function settle(findings: ChangeFinding[]): PolicyBlock | undefined {
  if (findings.length === 0) {
    return undefined;
  }
  const sorted = Object.freeze(findings.slice().sort(compareFindings));
  const reason =
    CHANGE_POLICY_REASONS.find((candidate) =>
      sorted.some((item) => RULE_REASONS[item.rule] === candidate),
    ) ?? 'unclear_origin';
  return Object.freeze({ ok: false, reason, findings: sorted });
}

// ---------------------------------------------------------------------------
// Observations
// ---------------------------------------------------------------------------

type Probe = (path: string) => unknown;

/** One observation; a throw or any value but `inside`/`outside` is `unknown`. */
function observe(probe: Probe, path: string): ResolvedLocation {
  let value: unknown;
  try {
    value = probe(path);
  } catch {
    return 'unknown';
  }
  return value === 'inside' || value === 'outside' ? value : 'unknown';
}

function observeSymlink(
  probe: Probe,
  path: string,
  change: ChangeType,
  findings: ChangeFinding[],
): void {
  const where = observe(probe, path);
  if (where !== 'inside') {
    const rule = where === 'outside' ? 'symlink_outside' : 'symlink_unresolved';
    findings.push(finding(path, change, rule));
  }
}

// ---------------------------------------------------------------------------
// Input reading
// ---------------------------------------------------------------------------

function requireIssued(inventory: Inventory, name: string): void {
  if (!isValidatedInventory(inventory)) {
    throw new TypeError(`${name} must be an inventory issued by validateInventory`);
  }
}

/** One own data property of an object, read once; no getter runs. */
function ownValue(source: unknown, name: string, what: string): unknown {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new TypeError(`${what} must be an object`);
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, name);
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new TypeError(`${what}.${name} must be an own data property`);
  }
  return descriptor.value as unknown;
}

function readFunction(source: unknown, name: string, what: string): Probe {
  const value = ownValue(source, name, what);
  if (typeof value !== 'function') {
    throw new TypeError(`${what}.${name} must be a function`);
  }
  return value as Probe;
}

function readScope(value: unknown): PathScope {
  const risk = ownValue(value, 'risk', 'scope');
  if (typeof risk !== 'string' || !(RISKS as readonly string[]).includes(risk)) {
    throw new TypeError('scope.risk must be a task risk');
  }
  const elements = readDense(ownValue(value, 'allowedPaths', 'scope'), MAX_NOTE_BYTES);
  if (typeof elements === 'string' || !elements.every((entry) => typeof entry === 'string')) {
    throw new TypeError('scope.allowedPaths must be a dense array of strings');
  }
  return Object.freeze({ risk: risk as Risk, allowedPaths: Object.freeze(elements) });
}

function readWorkLimit(input: unknown): number {
  const descriptor = Object.getOwnPropertyDescriptor(input, 'workLimit');
  if (descriptor === undefined) {
    return MATCH_WORK_LIMIT;
  }
  if (!('value' in descriptor)) {
    throw new TypeError('round input.workLimit must be an own data property');
  }
  const value: unknown = descriptor.value;
  if (value === undefined) {
    return MATCH_WORK_LIMIT;
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MATCH_WORK_LIMIT
  ) {
    throw new RangeError('workLimit must be a safe integer from 0 to MATCH_WORK_LIMIT');
  }
  return value;
}

/**
 * An ordinary dense array of own enumerable data elements, its length
 * checked before any element is read, or a fixed reason.
 */
function readDense(
  input: unknown,
  max: number,
): unknown[] | 'not-array' | 'too-many' | 'unsupported-structure' | 'sparse-array' {
  if (!Array.isArray(input)) {
    return 'not-array';
  }
  const length = input.length;
  if (length > max) {
    return 'too-many';
  }
  if (
    Object.getPrototypeOf(input) !== Array.prototype ||
    Object.getOwnPropertySymbols(input).length > 0
  ) {
    return 'unsupported-structure';
  }
  const names = Object.getOwnPropertyNames(input);
  if (!names.every((name) => name === 'length' || (INDEX.test(name) && Number(name) < length))) {
    return 'unsupported-structure';
  }
  if (names.length - 1 < length) {
    return 'sparse-array';
  }
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
    if (descriptor === undefined) {
      return 'sparse-array';
    }
    if (!('value' in descriptor) || descriptor.enumerable !== true) {
      return 'unsupported-structure';
    }
    out.push(descriptor.value as unknown);
  }
  return out;
}
