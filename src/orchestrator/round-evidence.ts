/**
 * Round evidence contract (ADR-0014 section 3, high-risk round gate). Pure
 * and offline: no file system, no child process, no Git, no clock, no
 * environment, no store access.
 *
 * It defines three byte formats and their checks:
 *
 * 1. **Round instructions**, the intended content of `round-<n>.canonical.json`:
 *    the RFC 8785 canonical JSON (`canonicalize`) of
 *    - round 0: `{instructions, kind: "plan", plan_digest, round: 0, run_id,
 *      schema: "round-instructions/v1", task_input_digest}`, where
 *      `instructions` is the exact approved canonical plan text, whose
 *      SHA-256 must equal `plan_digest`;
 *    - round n >= 1: the same keys with `kind: "repair"`, the supplied repair
 *      text as `instructions`, plus `previous_round_digest`, the caller's
 *      verified digest of round n - 1.
 *    UTF-8, no byte-order mark, no trailing LF. `round_digest` is the SHA-256
 *    of exactly these bytes. Because the run id, round, plan digest, task
 *    input digest and (for repairs) the predecessor are inside the hashed
 *    bytes, a file copied to another run, round or history cannot verify.
 *
 * 2. **Changes digest** (`changes_digest`), worktree content only, with no run
 *    id or round, so it can be recomputed from the worktree alone:
 *
 *        SHA-256( TAG
 *                 || u64be(len(I)) || I
 *                 || u64be(len(D)) || D )
 *
 *    `TAG` is the 30 ASCII bytes `orchestrator-changes-digest/v1` followed by
 *    one 0x00 byte. `I` is the canonical JSON of the validated inventory
 *    entry array (`validateInventory`, sorted by UTF-8 path order). `D` is the
 *    supplied diff, opaque bytes, never decoded; an empty diff is length 0.
 *    `u64be` is the unsigned 64-bit big-endian byte length. The tag separates
 *    this hash from every other SHA-256 in the run record, and the length
 *    prefixes make the inventory/diff boundary unambiguous.
 *
 * 3. **Round evidence**: the canonical JSON of `{changes_digest, plan_digest,
 *    round, round_digest, run_id, schema: "round-evidence/v1",
 *    task_input_digest}`, UTF-8, no trailing LF.
 *
 * Verification always takes the record bytes and the caller's expected
 * context as separate inputs. The expected context (run id, pending round,
 * verified plan and task input digests, the verified predecessor digest) is
 * trusted as the caller's verified state; this module does not replay a run.
 *
 * Bounds (`ROUND_EVIDENCE_LIMITS`) are checked before decoding or hashing the
 * input they protect. Injected limits may only lower them. Every failure is
 * `round_evidence_invalid` with one fixed reason, never input text and never
 * a partial result. Byte inputs are copied once on entry; returned bytes are
 * fresh copies on each read.
 *
 * Out of scope: persistence of either file, the CLI (`show-round`,
 * `approve-round`), the `round_approved` event, and where the inventory and
 * diff come from (live inventory provenance).
 */
import { createHash } from 'node:crypto';

import { canonicalize, type CanonicalJsonValue } from './canonical-json.ts';
import { validateInventory, type InventoryLimits } from './change-inventory.ts';
import { MAX_REPAIR_ROUNDS } from './lifecycle.ts';
import { acceptPlanBytes, MAX_RAW_PLAN_BYTES, parsePlanJson } from './plan-json.ts';
import { MAX_PLAN_BYTES } from './plan.ts';

export const ROUND_INSTRUCTIONS_SCHEMA = 'round-instructions/v1';
export const ROUND_EVIDENCE_SCHEMA = 'round-evidence/v1';

/** The changes-digest domain tag, without its terminating 0x00 byte. */
export const CHANGES_DIGEST_TAG = 'orchestrator-changes-digest/v1';

export interface RoundEvidenceLimits {
  /** Bytes of a round instruction record. */
  readonly maxInstructionBytes: number;
  /** UTF-8 bytes of supplied repair text. */
  readonly maxRepairTextBytes: number;
  /** Bytes of a round evidence record. */
  readonly maxEvidenceBytes: number;
  /** Bytes of the canonical inventory. */
  readonly maxInventoryBytes: number;
  /** Bytes of the diff. */
  readonly maxDiffBytes: number;
}

/**
 * Default and maximum limits.
 * - Instructions: 256 KiB, equal to the strict parser's raw byte limit, so
 *   that limit can never trip first. A 64 KiB canonical plan has no raw
 *   control characters, so escaping at most doubles it (128 KiB); 32 KiB of
 *   repair text expands at most sixfold (`\u00xx`, 192 KiB). Both fit with
 *   room for the other fields.
 * - Evidence: 4 KiB, the run-record state limit; a record is about 400 bytes.
 * - Inventory and diff: 64 MiB each, provisional until the inventory policy
 *   sets them.
 */
export const ROUND_EVIDENCE_LIMITS: RoundEvidenceLimits = Object.freeze({
  maxInstructionBytes: MAX_RAW_PLAN_BYTES,
  maxRepairTextBytes: 32 * 1024,
  maxEvidenceBytes: 4 * 1024,
  maxInventoryBytes: 64 * 1024 * 1024,
  maxDiffBytes: 64 * 1024 * 1024,
});

export const ROUND_EVIDENCE_REASONS = Object.freeze([
  'invalid_input',
  'bad_context',
  'too_large',
  'invalid_utf8',
  'malformed',
  'bad_shape',
  'noncanonical',
  'plan_not_canonical',
  'repair_text_invalid',
  'inventory_invalid',
  'run_id_mismatch',
  'round_mismatch',
  'kind_mismatch',
  'plan_digest_mismatch',
  'task_input_digest_mismatch',
  'previous_round_digest_mismatch',
  'instructions_mismatch',
  'round_digest_mismatch',
  'changes_digest_mismatch',
] as const);
export type RoundEvidenceReason = (typeof ROUND_EVIDENCE_REASONS)[number];

export interface RoundEvidenceFailure {
  readonly ok: false;
  readonly code: 'round_evidence_invalid';
  readonly reason: RoundEvidenceReason;
}

/** Verified or encoded bytes and their SHA-256. */
export interface RoundBytes {
  /** Lowercase hex SHA-256 of the bytes. */
  readonly digest: string;
  readonly byteLength: number;
  /** A fresh copy on every call. */
  bytes(): Uint8Array;
}

export type RoundBytesResult =
  { readonly ok: true; readonly value: RoundBytes } | RoundEvidenceFailure;

export interface ChangesDigest {
  readonly digest: string;
  readonly inventoryByteLength: number;
  /** The canonical inventory bytes that were hashed; a fresh copy each call. */
  inventoryBytes(): Uint8Array;
}

export type ChangesDigestResult =
  { readonly ok: true; readonly value: ChangesDigest } | RoundEvidenceFailure;

/** The binding shared by every round of a run. */
export interface RoundContext {
  readonly runId: string;
  /** The pending round, 0 to `MAX_REPAIR_ROUNDS`. */
  readonly round: number;
  /** The verified plan digest. */
  readonly planDigest: string;
  /** The verified task input digest. */
  readonly taskInputDigest: string;
}

/** Round 0: the approved `plan.canonical.json` bytes. */
export interface PlanInstructionSource {
  readonly kind: 'plan';
  readonly planBytes: Uint8Array;
}

/** Round n >= 1: repair text bytes and the verified digest of round n - 1. */
export interface RepairInstructionSource {
  readonly kind: 'repair';
  readonly repairBytes: Uint8Array;
  readonly previousRoundDigest: string;
}

export type InstructionSource = PlanInstructionSource | RepairInstructionSource;

/** The values a round evidence record binds. */
export interface RoundEvidence extends RoundContext {
  readonly roundDigest: string;
  readonly changesDigest: string;
}

export type RoundEvidenceResult =
  | { readonly ok: true; readonly evidence: RoundEvidence; readonly value: RoundBytes }
  | RoundEvidenceFailure;

const DIGEST = /^[0-9a-f]{64}$/;
/**
 * The run id form (ADR-0014 section 3), the same rule as `run-store.ts`.
 * Kept local so this pure module imports nothing with file-system access,
 * and so the store can use this module without an import cycle.
 */
const RUN_ID = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;

function isRunId(value: unknown): value is string {
  return typeof value === 'string' && RUN_ID.test(value);
}
const BASE_INSTRUCTION_KEYS = [
  'instructions',
  'kind',
  'plan_digest',
  'round',
  'run_id',
  'schema',
  'task_input_digest',
] as const;
const REPAIR_INSTRUCTION_KEYS = [...BASE_INSTRUCTION_KEYS, 'previous_round_digest'] as const;
const EVIDENCE_KEYS = [
  'changes_digest',
  'plan_digest',
  'round',
  'round_digest',
  'run_id',
  'schema',
  'task_input_digest',
] as const;

// ---------------------------------------------------------------------------
// Round instructions
// ---------------------------------------------------------------------------

/** Encodes the canonical instruction bytes for the context's round. */
export function encodeRoundInstructions(
  context: RoundContext,
  source: InstructionSource,
  limits: Partial<RoundEvidenceLimits> = {},
): RoundBytesResult {
  const bounds = resolveLimits(limits);
  const prepared = prepareInstructions(context, source, bounds);
  if (!prepared.ok) {
    return prepared;
  }
  return { ok: true, value: issue(prepared.bytes) };
}

/**
 * Verifies `record` (supplied bytes) against the caller's expected context
 * and source. Returns the verified bytes and `round_digest`.
 */
export function verifyRoundInstructions(
  record: Uint8Array,
  context: RoundContext,
  source: InstructionSource,
  limits: Partial<RoundEvidenceLimits> = {},
): RoundBytesResult {
  const bounds = resolveLimits(limits);
  const own = takeBytes(record, bounds.maxInstructionBytes);
  if (!own.ok) {
    return own;
  }
  const expected = prepareInstructions(context, source, bounds);
  if (!expected.ok) {
    return expected;
  }
  const parsed = parseRecord(own.bytes);
  if (!parsed.ok) {
    return parsed;
  }
  const fields = parsed.fields;
  const kind = fields.get('kind');
  const schema = fields.get('schema');
  if (schema !== ROUND_INSTRUCTIONS_SCHEMA || (kind !== 'plan' && kind !== 'repair')) {
    return fail('bad_shape');
  }
  const keys = kind === 'plan' ? BASE_INSTRUCTION_KEYS : REPAIR_INSTRUCTION_KEYS;
  if (!hasExactKeys(fields, keys)) {
    return fail('bad_shape');
  }
  const round = fields.get('round');
  if (
    typeof fields.get('instructions') !== 'string' ||
    typeof fields.get('run_id') !== 'string' ||
    typeof fields.get('plan_digest') !== 'string' ||
    typeof fields.get('task_input_digest') !== 'string' ||
    (kind === 'repair' && typeof fields.get('previous_round_digest') !== 'string') ||
    typeof round !== 'number'
  ) {
    return fail('bad_shape');
  }
  if (!sameBytes(canonicalBytes(parsed.value), own.bytes)) {
    return fail('noncanonical');
  }
  const want = expected.value;
  if (fields.get('run_id') !== want.run_id) {
    return fail('run_id_mismatch');
  }
  if (round !== want.round) {
    return fail('round_mismatch');
  }
  if (kind !== kindFor(round)) {
    return fail('kind_mismatch');
  }
  if (fields.get('plan_digest') !== want.plan_digest) {
    return fail('plan_digest_mismatch');
  }
  if (fields.get('task_input_digest') !== want.task_input_digest) {
    return fail('task_input_digest_mismatch');
  }
  if (kind === 'repair' && fields.get('previous_round_digest') !== want.previous_round_digest) {
    return fail('previous_round_digest_mismatch');
  }
  if (fields.get('instructions') !== want.instructions || !sameBytes(own.bytes, expected.bytes)) {
    return fail('instructions_mismatch');
  }
  return { ok: true, value: issue(own.bytes) };
}

type Prepared =
  | {
      readonly ok: true;
      readonly value: Readonly<Record<string, CanonicalJsonValue>>;
      readonly bytes: Uint8Array;
    }
  | RoundEvidenceFailure;

function prepareInstructions(
  context: unknown,
  source: unknown,
  bounds: RoundEvidenceLimits,
): Prepared {
  const ctx = readContext(context);
  if (ctx === undefined) {
    return fail('bad_context');
  }
  const src = readFields(source);
  if (src === undefined) {
    return fail('bad_context');
  }
  const kind = kindFor(ctx.round);
  if (src.kind !== kind) {
    return fail('bad_context');
  }
  const value: Record<string, CanonicalJsonValue> = {
    kind,
    plan_digest: ctx.planDigest,
    round: ctx.round,
    run_id: ctx.runId,
    schema: ROUND_INSTRUCTIONS_SCHEMA,
    task_input_digest: ctx.taskInputDigest,
  };
  if (kind === 'plan') {
    const plan = takeBytes(src.planBytes, MAX_PLAN_BYTES);
    if (!plan.ok) {
      return plan;
    }
    if (sha256(plan.bytes) !== ctx.planDigest) {
      return fail('plan_digest_mismatch');
    }
    const accepted = acceptPlanBytes(plan.bytes);
    if (!accepted.ok || !sameBytes(accepted.document.bytes(), plan.bytes)) {
      return fail('plan_not_canonical');
    }
    value.instructions = accepted.document.text;
  } else {
    const previous = src.previousRoundDigest;
    if (typeof previous !== 'string' || !DIGEST.test(previous)) {
      return fail('bad_context');
    }
    const repair = takeBytes(src.repairBytes, bounds.maxRepairTextBytes);
    if (!repair.ok) {
      return repair;
    }
    if (repair.bytes.length === 0) {
      return fail('repair_text_invalid');
    }
    const text = decodeUtf8(repair.bytes);
    if (text === undefined) {
      return fail('invalid_utf8');
    }
    value.instructions = text;
    value.previous_round_digest = previous;
  }
  const bytes = canonicalBytes(value);
  if (bytes === undefined) {
    return fail('bad_context');
  }
  if (bytes.length > bounds.maxInstructionBytes) {
    return fail('too_large');
  }
  return { ok: true, value: Object.freeze(value), bytes };
}

// ---------------------------------------------------------------------------
// Changes digest
// ---------------------------------------------------------------------------

/**
 * Validates `inventory` (an entry array, see `validateInventory`) and
 * computes the framed changes digest over its canonical bytes and the opaque
 * `diff` bytes.
 */
export function computeChangesDigest(
  inventory: unknown,
  diff: Uint8Array,
  limits: Partial<RoundEvidenceLimits> = {},
  inventoryLimits: Partial<InventoryLimits> = {},
): ChangesDigestResult {
  const bounds = resolveLimits(limits);
  const ownDiff = takeBytes(diff, bounds.maxDiffBytes);
  if (!ownDiff.ok) {
    return ownDiff;
  }
  const validated = validateInventory(inventory, inventoryLimits);
  if (!validated.ok) {
    return fail('inventory_invalid');
  }
  const inventoryBytes = canonicalBytes(validated.inventory.entries);
  if (inventoryBytes === undefined) {
    return fail('inventory_invalid');
  }
  if (inventoryBytes.length > bounds.maxInventoryBytes) {
    return fail('too_large');
  }
  const digest = createHash('sha256')
    .update(TAG_BYTES)
    .update(u64be(inventoryBytes.length))
    .update(inventoryBytes)
    .update(u64be(ownDiff.bytes.length))
    .update(ownDiff.bytes)
    .digest('hex');
  return {
    ok: true,
    value: Object.freeze({
      digest,
      inventoryByteLength: inventoryBytes.length,
      inventoryBytes: () => inventoryBytes.slice(),
    }),
  };
}

/** Module-private; never returned, so never exposed to mutation. */
const TAG_BYTES: Uint8Array = new TextEncoder().encode(`${CHANGES_DIGEST_TAG}\u0000`);

/** Unsigned 64-bit big-endian. `n` is a byte length, so a safe integer. */
function u64be(n: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n), false);
  return out;
}

// ---------------------------------------------------------------------------
// Round evidence
// ---------------------------------------------------------------------------

/** Encodes the canonical evidence record. */
export function encodeRoundEvidence(
  evidence: RoundEvidence,
  limits: Partial<RoundEvidenceLimits> = {},
): RoundBytesResult {
  const bounds = resolveLimits(limits);
  const prepared = prepareEvidence(evidence, bounds);
  if (!prepared.ok) {
    return prepared;
  }
  return { ok: true, value: issue(prepared.bytes) };
}

/** Verifies `record` (supplied bytes) against the caller's expected evidence. */
export function verifyRoundEvidence(
  record: Uint8Array,
  expected: RoundEvidence,
  limits: Partial<RoundEvidenceLimits> = {},
): RoundEvidenceResult {
  const bounds = resolveLimits(limits);
  const own = takeBytes(record, bounds.maxEvidenceBytes);
  if (!own.ok) {
    return own;
  }
  const prepared = prepareEvidence(expected, bounds);
  if (!prepared.ok) {
    return prepared;
  }
  const parsed = parseRecord(own.bytes);
  if (!parsed.ok) {
    return parsed;
  }
  const fields = parsed.fields;
  if (fields.get('schema') !== ROUND_EVIDENCE_SCHEMA || !hasExactKeys(fields, EVIDENCE_KEYS)) {
    return fail('bad_shape');
  }
  const round = fields.get('round');
  if (
    typeof round !== 'number' ||
    EVIDENCE_KEYS.some((key) => key !== 'round' && typeof fields.get(key) !== 'string')
  ) {
    return fail('bad_shape');
  }
  if (!sameBytes(canonicalBytes(parsed.value), own.bytes)) {
    return fail('noncanonical');
  }
  const want = prepared.value;
  const checks = [
    ['run_id', 'run_id_mismatch'],
    ['round', 'round_mismatch'],
    ['plan_digest', 'plan_digest_mismatch'],
    ['task_input_digest', 'task_input_digest_mismatch'],
    ['round_digest', 'round_digest_mismatch'],
    ['changes_digest', 'changes_digest_mismatch'],
  ] as const;
  for (const [key, reason] of checks) {
    if (fields.get(key) !== want[key]) {
      return fail(reason);
    }
  }
  if (!sameBytes(own.bytes, prepared.bytes)) {
    return fail('noncanonical');
  }
  return { ok: true, evidence: prepared.evidence, value: issue(own.bytes) };
}

type PreparedEvidence =
  | {
      readonly ok: true;
      readonly value: Readonly<Record<string, CanonicalJsonValue>>;
      readonly evidence: RoundEvidence;
      readonly bytes: Uint8Array;
    }
  | RoundEvidenceFailure;

function prepareEvidence(supplied: unknown, bounds: RoundEvidenceLimits): PreparedEvidence {
  const ctx = readContext(supplied);
  const fields = readFields(supplied);
  if (ctx === undefined || fields === undefined) {
    return fail('bad_context');
  }
  const { roundDigest, changesDigest } = fields;
  if (
    typeof roundDigest !== 'string' ||
    !DIGEST.test(roundDigest) ||
    typeof changesDigest !== 'string' ||
    !DIGEST.test(changesDigest)
  ) {
    return fail('bad_context');
  }
  const value: Readonly<Record<string, CanonicalJsonValue>> = Object.freeze({
    changes_digest: changesDigest,
    plan_digest: ctx.planDigest,
    round: ctx.round,
    round_digest: roundDigest,
    run_id: ctx.runId,
    schema: ROUND_EVIDENCE_SCHEMA,
    task_input_digest: ctx.taskInputDigest,
  });
  const bytes = canonicalBytes(value);
  if (bytes === undefined) {
    return fail('bad_context');
  }
  if (bytes.length > bounds.maxEvidenceBytes) {
    return fail('too_large');
  }
  const evidence: RoundEvidence = Object.freeze({ ...ctx, roundDigest, changesDigest });
  return { ok: true, value, evidence, bytes };
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function fail(reason: RoundEvidenceReason): RoundEvidenceFailure {
  return Object.freeze({ ok: false, code: 'round_evidence_invalid', reason });
}

function kindFor(round: number): 'plan' | 'repair' {
  return round === 0 ? 'plan' : 'repair';
}

function resolveLimits(limits: Partial<RoundEvidenceLimits>): RoundEvidenceLimits {
  const out = { ...ROUND_EVIDENCE_LIMITS };
  for (const key of Object.keys(ROUND_EVIDENCE_LIMITS) as (keyof RoundEvidenceLimits)[]) {
    const value = limits[key];
    if (value === undefined) {
      continue;
    }
    if (!Number.isSafeInteger(value) || value < 0 || value > ROUND_EVIDENCE_LIMITS[key]) {
      throw new RangeError(`${key} must be a safe integer from 0 to its default`);
    }
    out[key] = value;
  }
  return out;
}

/**
 * Size-checks then copies a supplied byte array. `new Uint8Array(source)`
 * copies element by element, so a `Buffer` view is never kept.
 */
function takeBytes(
  supplied: unknown,
  max: number,
): { readonly ok: true; readonly bytes: Uint8Array } | RoundEvidenceFailure {
  if (!(supplied instanceof Uint8Array)) {
    return fail('invalid_input');
  }
  if (supplied.length > max) {
    return fail('too_large');
  }
  const bytes = new Uint8Array(supplied);
  if (bytes.length > max) {
    return fail('too_large');
  }
  return { ok: true, bytes };
}

/** Strict UTF-8 without a byte-order mark, or `undefined`. */
function decodeUtf8(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return undefined;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

type ParsedRecord =
  | {
      readonly ok: true;
      readonly value: unknown;
      readonly fields: ReadonlyMap<string, unknown>;
    }
  | RoundEvidenceFailure;

/** Strict UTF-8 decode and strict JSON parse of an already size-checked record. */
function parseRecord(bytes: Uint8Array): ParsedRecord {
  const text = decodeUtf8(bytes);
  if (text === undefined) {
    return fail('invalid_utf8');
  }
  const parsed = parsePlanJson(text);
  if (!parsed.ok) {
    return fail(parsed.problem.code === 'too-large' ? 'too_large' : 'malformed');
  }
  const value = parsed.value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('bad_shape');
  }
  // The parser creates ordinary own data properties only.
  const fields = new Map<string, unknown>(Object.entries(value));
  return { ok: true, value, fields };
}

function hasExactKeys(fields: ReadonlyMap<string, unknown>, keys: readonly string[]): boolean {
  return fields.size === keys.length && keys.every((key) => fields.has(key));
}

/** Canonical bytes of a value, or `undefined` if it cannot be canonicalized. */
function canonicalBytes(value: unknown): Uint8Array | undefined {
  const result = canonicalize(value as CanonicalJsonValue);
  return result.ok ? result.document.bytes() : undefined;
}

function sameBytes(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (a === undefined || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function issue(source: Uint8Array): RoundBytes {
  const own = source.slice();
  const digest = sha256(own);
  return Object.freeze({
    digest,
    byteLength: own.length,
    bytes: () => own.slice(),
  });
}

/**
 * Reads each own enumerable data property of a plain object once. Accessors,
 * hidden properties and non-plain objects give `undefined`; no getter runs.
 */
function readFields(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const name of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return undefined;
    }
    out[name] = descriptor.value as unknown;
  }
  return Object.freeze(out);
}

function readContext(value: unknown): RoundContext | undefined {
  const fields = readFields(value);
  if (fields === undefined) {
    return undefined;
  }
  const { runId, round, planDigest, taskInputDigest } = fields;
  if (
    !isRunId(runId) ||
    typeof round !== 'number' ||
    !Number.isSafeInteger(round) ||
    Object.is(round, -0) ||
    round < 0 ||
    round > MAX_REPAIR_ROUNDS ||
    typeof planDigest !== 'string' ||
    !DIGEST.test(planDigest) ||
    typeof taskInputDigest !== 'string' ||
    !DIGEST.test(taskInputDigest)
  ) {
    return undefined;
  }
  return Object.freeze({ runId, round, planDigest, taskInputDigest });
}
