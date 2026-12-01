/**
 * Summary note renderer and writer (ADR-0014 section 12, Phase 1).
 *
 * `renderSummary(fields)` is pure: it renders a fixed Markdown template from
 * typed fields only, with no clock, no environment and no file system. The
 * summary is an allow-listed record, not a sanitized copy: no field carries
 * free text, and task text, plan text, round instructions, diffs, command
 * output, model output and reviewer prose have no field at all.
 *
 * Input. A plain object (prototype `Object.prototype` or `null`, not a
 * proxy) whose own properties are read once each, through their
 * descriptors, so an accessor is never invoked. Lists are plain arrays read
 * the same way, element by element, up to their cap; elements past the cap
 * are never read. A known property holding `undefined` counts as absent.
 *
 * Field types (`SummaryFields`):
 * - `task_id`, `run_id`: the run store's identifier rules (`isTaskId`,
 *   `isRunId`). Required.
 * - `status`: one of `RUN_STATES`. Required.
 * - `pause_reason`: one of `SUMMARY_PAUSE_REASONS` (the lifecycle's
 *   `PAUSE_REASONS` plus `repair_limit_reached` and `summary_collision`),
 *   only with status `paused_for_human`; or one of `SUMMARY_BLOCK_REASONS`
 *   (the lifecycle's `BLOCK_REASONS`: the section 9 violations, a possible
 *   active writer, a tool that failed validation and the npm preflight
 *   checks), only with status `blocked`. Optional.
 * - `review_verdict`: one of `REVIEW_VERDICTS`. Optional.
 * - `started_at`, `updated_at`: UTC `YYYY-MM-DDTHH:MM:SSZ` with a valid
 *   calendar day; `updated_at` not before a valid `started_at`. Required.
 * - `base_commit`: 40 lowercase hex. Optional.
 * - `branch`: exactly `feat/orch-<task_id>` for a valid `task_id`. Optional.
 * - `task_input_digest` (required), `plan_digest`, `changes_digest`
 *   (optional): 64 lowercase hex.
 * - `round_digests`: `{round, digest}` with round 0 to `MAX_REPAIR_ROUNDS`
 *   and a 64-hex digest; one per round. Optional list.
 * - `approval_command`: `{command: 'approve'}`, needing status
 *   `awaiting_plan_approval` and a valid run id and plan digest; or
 *   `{command: 'approve-round', round}`, needing status
 *   `awaiting_round_approval`, `round` equal to a valid `repair_round`, a
 *   valid run id and a `round_digests` entry for that round. Rendered from
 *   `APPROVE_TEMPLATE` or `APPROVE_ROUND_TEMPLATE`, filled only with those
 *   validated values, with the task path shown as `<note>`. Optional.
 * - `repair_round`, `max_repair_rounds`: integers 0 to `MAX_REPAIR_ROUNDS`,
 *   `repair_round` not above a valid `max_repair_rounds`. Required.
 * - `changed_paths`: `{path, change}`, `change` one of `CHANGE_TYPES`, the
 *   path a summary path (below); one entry per path, sorted by UTF-8 path
 *   order. Optional list.
 * - `findings`: `{id, path, line}`, `id` one of `FINDING_IDS` (the credential
 *   check ids and the path rule ids), `path` a summary path or `null` (shown
 *   as `path withheld`), `line` a non-negative safe integer. Optional list.
 * - `commands`: `{id, exit_code, duration_ms}`, `id` one of `COMMAND_IDS`,
 *   `exit_code` an integer 0-255, `duration_ms` an integer from 0 to
 *   `SUMMARY_LIMITS.maxDurationMs`. Optional list, in the given order.
 * - `estimated_cost`: `{provider, micro_usd}`, `provider` one of
 *   `COST_PROVIDERS`, `micro_usd` a `bigint` from 0 to
 *   `SUMMARY_LIMITS.maxMicroUsd`, rendered as US dollars with six decimals
 *   and labelled as an estimate; one per provider. Optional list.
 *
 * A summary path follows the section 9 literal path rules (non-empty, NFC,
 * well-formed, not absolute, no leading `~`, no backslash, no empty, `.` or
 * `..` segment, at most `maxPathBytes` UTF-8 bytes and `maxPathSegments`
 * segments) and in addition contains no backtick, `[`, `]`, `|` or `<`, no
 * control, format (bidirectional controls included), line or paragraph
 * separator, private-use or surrogate code point, no leading or trailing
 * space, and no credential shape (`C1`-`C4`, with the key when given). It is
 * rendered as inline code.
 *
 * Omission. A value that fails its type, a required field that is absent, a
 * list that is not a plain array, a list element that fails its type or
 * repeats a path, round or provider, each element past a list's cap, and
 * each unknown own key (a symbol key included) are left out and each counts
 * once in `omitted_fields`. A left-out value is never rendered: its line
 * shows `(omitted)`; an absent optional field shows `(none)`. An empty list
 * shows `(none)`, or `(omitted)` when every element was left out.
 *
 * `writeSummaryNote(fs, request)` renders, scans and creates the note:
 * 1. the request is validated (`request_invalid`);
 * 2. the fields are rendered; without a valid task id and run id there is no
 *    file name (`summary_identity_invalid`);
 * 3. the rendered bytes and the file name are scanned with `scanArtifact`
 *    (`C1` with the request key when given); any finding refuses creation
 *    (`summary_scan_refused`, with locations only);
 * 4. the summary folder is resolved with `resolveTaskFolder`: the vault root
 *    must be a directory owned by `uid`, and the folder must already exist
 *    and resolve, segment by segment, strictly inside the real root
 *    (`vault_root_invalid`, `summary_folder_invalid`). No directory is ever
 *    created;
 * 5. the target is `<folder>/<task_id>-<run_id>-summary.md`. When it equals
 *    the task note path (compared case-insensitively, after NFC), the result
 *    is `summary_collision` before any file-system call names it;
 * 6. the file is created with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW`, mode
 *    `0600` set exactly with `fchmod`. If anything, a symlink included,
 *    already has that name, nothing is written, renamed or retried
 *    (`summary_collision`);
 * 7. the bytes are written fully and fsynced, and the handle is closed once
 *    (`summary_write_failed` leaves the created file in place, unrepaired;
 *    the directory entry is not fsynced);
 * 8. the path must still name the created file with the written size, and
 *    the folder must keep its real path (`summary_unverified`).
 * The task note path is used only for the comparison in step 5; it is never
 * passed to the file-system adapter, which has no rename, unlink, mkdir or
 * read operation. Nothing in this module accepts any other write target.
 */
import { Buffer } from 'node:buffer';
import { constants, fchmodSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { types } from 'node:util';

import { parseUtcSeconds } from './budget-ledger.ts';
import { compareUtf8 } from './change-inventory.ts';
import {
  CHECK_IDS,
  isUsableKey,
  scanArtifact,
  type Finding,
  type ScanReport,
} from './credential-scan.ts';
import {
  BLOCK_REASONS,
  MAX_REPAIR_ROUNDS,
  PAUSE_REASONS,
  RUN_STATES,
  type RunState,
} from './lifecycle.ts';
import { nodeReadOnlyFs, resolveTaskFolder, type FileInfo, type ReadOnlyFs } from './note-file.ts';
import { caseKey, PATH_REFUSALS } from './path-policy.ts';
import { isRunId, isTaskId } from './run-store.ts';
import { isCleanAbsolute } from './validate-cli.ts';

// ---------------------------------------------------------------------------
// Fixed values
// ---------------------------------------------------------------------------

/** Pause reasons a summary may show, only with status `paused_for_human`. Frozen. */
export const SUMMARY_PAUSE_REASONS = Object.freeze([
  ...PAUSE_REASONS,
  'repair_limit_reached',
  'summary_collision',
] as const);

/** Block reasons a summary may show, only with status `blocked`. Frozen. */
export const SUMMARY_BLOCK_REASONS = Object.freeze([...BLOCK_REASONS] as const);

export const SUMMARY_REASONS = Object.freeze([
  ...SUMMARY_PAUSE_REASONS,
  ...SUMMARY_BLOCK_REASONS,
] as const);
export type SummaryReason = (typeof SUMMARY_REASONS)[number];

export const REVIEW_VERDICTS = Object.freeze(['pass', 'changes_requested'] as const);
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** Change types of a changed path, as `diffInventories` reports them. Frozen. */
export const CHANGE_TYPES = Object.freeze(['added', 'modified', 'removed'] as const);
export type ChangeType = (typeof CHANGE_TYPES)[number];

/** Path rule ids a finding may carry: the path policy refusals and section 9 rules. */
export const FINDING_RULE_IDS = Object.freeze([
  ...PATH_REFUSALS,
  'symlink_escape',
  'unclear_origin',
] as const);

/** Every finding id: the credential check ids, then the path rule ids. Frozen. */
export const FINDING_IDS = Object.freeze([...CHECK_IDS, ...FINDING_RULE_IDS] as const);
export type FindingId = (typeof FINDING_IDS)[number];

/** Commands the orchestrator runs and reports. Frozen. */
export const COMMAND_IDS = Object.freeze(['npm_ci', 'npm_run_verify', 'npm_test'] as const);
export type CommandId = (typeof COMMAND_IDS)[number];

export const COST_PROVIDERS = Object.freeze(['openai', 'claude_code'] as const);
export type CostProvider = (typeof COST_PROVIDERS)[number];

export const APPROVAL_COMMANDS = Object.freeze(['approve', 'approve-round'] as const);
export type ApprovalCommand = (typeof APPROVAL_COMMANDS)[number];

/** The supported invocation, as documented in `scripts/orchestrate.ts`. */
export const ORCHESTRATE_INVOCATION =
  'node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/orchestrate.ts';

/** Shown in place of the task note path in an approval command. */
export const NOTE_PLACEHOLDER = '<note>';

/** The `approve` command; the `{...}` slots take validated values only. */
export const APPROVE_TEMPLATE = `${ORCHESTRATE_INVOCATION} approve --task ${NOTE_PLACEHOLDER} --run-id {run_id} --plan-digest {plan_digest}`;

/** The `approve-round` command; the `{...}` slots take validated values only. */
export const APPROVE_ROUND_TEMPLATE = `${ORCHESTRATE_INVOCATION} approve-round --task ${NOTE_PLACEHOLDER} --run-id {run_id} --round {round} --round-digest {round_digest}`;

export const SUMMARY_LIMITS = Object.freeze({
  maxChangedPaths: 500,
  maxFindings: 200,
  maxCommands: 32,
  maxPathBytes: 4096,
  maxPathSegments: 64,
  maxExitCode: 255,
  /** 24 hours. */
  maxDurationMs: 86_400_000,
  /** One million US dollars. */
  maxMicroUsd: 1_000_000_000_000n,
});

/** Input keys, in render order. Frozen. */
export const SUMMARY_FIELDS = Object.freeze([
  'task_id',
  'run_id',
  'status',
  'pause_reason',
  'review_verdict',
  'started_at',
  'updated_at',
  'base_commit',
  'branch',
  'repair_round',
  'max_repair_rounds',
  'task_input_digest',
  'plan_digest',
  'round_digests',
  'changes_digest',
  'approval_command',
  'changed_paths',
  'findings',
  'commands',
  'estimated_cost',
] as const);
export type SummaryFieldName = (typeof SUMMARY_FIELDS)[number];

export const REQUIRED_SUMMARY_FIELDS = Object.freeze([
  'task_id',
  'run_id',
  'status',
  'started_at',
  'updated_at',
  'repair_round',
  'max_repair_rounds',
  'task_input_digest',
] as const satisfies readonly SummaryFieldName[]);

export const SUMMARY_FILE_MODE = 0o600;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RoundDigestField {
  readonly round: number;
  readonly digest: string;
}

export type ApprovalCommandField =
  { readonly command: 'approve' } | { readonly command: 'approve-round'; readonly round: number };

export interface ChangedPathField {
  readonly path: string;
  readonly change: ChangeType;
}

export interface FindingField {
  readonly id: FindingId;
  readonly path: string | null;
  readonly line: number;
}

export interface CommandField {
  readonly id: CommandId;
  readonly exit_code: number;
  readonly duration_ms: number;
}

export interface CostField {
  readonly provider: CostProvider;
  readonly micro_usd: bigint;
}

/** The typed summary record (see the module comment for each type). */
export interface SummaryFields {
  readonly task_id: string;
  readonly run_id: string;
  readonly status: RunState;
  readonly pause_reason?: SummaryReason;
  readonly review_verdict?: ReviewVerdict;
  readonly started_at: string;
  readonly updated_at: string;
  readonly base_commit?: string;
  readonly branch?: string;
  readonly repair_round: number;
  readonly max_repair_rounds: number;
  readonly task_input_digest: string;
  readonly plan_digest?: string;
  readonly round_digests?: readonly RoundDigestField[];
  readonly changes_digest?: string;
  readonly approval_command?: ApprovalCommandField;
  readonly changed_paths?: readonly ChangedPathField[];
  readonly findings?: readonly FindingField[];
  readonly commands?: readonly CommandField[];
  readonly estimated_cost?: readonly CostField[];
}

export interface RenderOptions {
  /** The in-memory OpenAI key, for the `C1` check of each summary path. */
  readonly key?: Uint8Array;
}

export type RenderOutcome =
  | Readonly<{
      ok: true;
      text: string;
      omittedFields: number;
      /** `<task_id>-<run_id>-summary.md`, or `null` without both ids. */
      fileName: string | null;
    }>
  | Readonly<{ ok: false; code: 'summary_input_invalid' | 'scan_key_invalid' }>;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** Own keys a record may hold before it is refused unread. */
const MAX_RECORD_KEYS = 64;

interface RecordRead {
  /** Known keys holding a data property whose value is not `undefined`. */
  readonly values: ReadonlyMap<string, unknown>;
  /** Known keys that are accessors. */
  readonly accessors: ReadonlySet<string>;
  /** Unknown own keys, symbols included. */
  readonly unknown: number;
}

function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || types.isProxy(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Reads each own property of a plain object once, through its descriptor. */
function readRecord(value: unknown, known: readonly string[]): RecordRead | undefined {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > MAX_RECORD_KEYS) {
    return undefined;
  }
  const values = new Map<string, unknown>();
  const accessors = new Set<string>();
  let unknown = 0;
  for (const key of keys) {
    if (typeof key !== 'string' || !known.includes(key)) {
      unknown++;
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) {
      unknown++;
    } else if (!('value' in descriptor)) {
      accessors.add(key);
    } else {
      const data: unknown = descriptor.value;
      if (data !== undefined) {
        values.set(key, data);
      }
    }
  }
  return { values, accessors, unknown };
}

/** A list element record: exactly `required` keys, data properties only. */
function readElement(
  value: unknown,
  required: readonly string[],
): ReadonlyMap<string, unknown> | undefined {
  const record = readRecord(value, required);
  if (
    record === undefined ||
    record.unknown > 0 ||
    record.accessors.size > 0 ||
    record.values.size !== required.length
  ) {
    return undefined;
  }
  return record.values;
}

/** A field: a validated value, absent (`none`) or left out (`omitted`). */
type Field<T> =
  | { readonly state: 'value'; readonly value: T }
  | { readonly state: 'none' }
  | { readonly state: 'omitted' };

const NONE = Object.freeze({ state: 'none' } as const);
const OMITTED = Object.freeze({ state: 'omitted' } as const);

/** Counts left-out values; a list's own tally also counts into the summary's. */
class Tally {
  omitted = 0;
  readonly #parent: Tally | undefined;

  constructor(parent?: Tally) {
    this.#parent = parent;
  }

  omit(count = 1): typeof OMITTED {
    this.omitted += count;
    this.#parent?.omit(count);
    return OMITTED;
  }
}

function present<T>(value: T): Field<T> {
  return { state: 'value', value };
}

function scalar<T>(
  record: RecordRead,
  name: SummaryFieldName,
  parse: (value: unknown) => T | undefined,
  tally: Tally,
): Field<T> {
  if (record.accessors.has(name)) {
    return tally.omit();
  }
  if (!record.values.has(name)) {
    return (REQUIRED_SUMMARY_FIELDS as readonly string[]).includes(name) ? tally.omit() : NONE;
  }
  const parsed = parse(record.values.get(name));
  return parsed === undefined ? tally.omit() : present(parsed);
}

/**
 * A list field: absent is an empty list; a value that is not a plain array
 * is omitted. Elements are read through descriptors up to `cap`; each
 * element past it counts as omitted without being read.
 */
function list<T>(
  record: RecordRead,
  name: SummaryFieldName,
  cap: number,
  parse: (element: unknown) => T | undefined,
  tally: Tally,
): Field<T[]> {
  if (record.accessors.has(name)) {
    return tally.omit();
  }
  if (!record.values.has(name)) {
    return present([]);
  }
  const value = record.values.get(name);
  if (
    !Array.isArray(value) ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  ) {
    return tally.omit();
  }
  const length = value.length;
  const items: T[] = [];
  for (let index = 0; index < Math.min(length, cap); index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    const parsed =
      descriptor !== undefined && 'value' in descriptor
        ? parse(descriptor.value as unknown)
        : undefined;
    if (parsed === undefined) {
      tally.omit();
    } else {
      items.push(parsed);
    }
  }
  if (length > cap) {
    tally.omit(length - cap);
  }
  return present(items);
}

/** Keeps the first element for each key; each later one counts as omitted. */
function unique<T>(items: readonly T[], keyOf: (item: T) => string, tally: Tally): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) {
      tally.omit();
    } else {
      seen.add(key);
      kept.push(item);
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Value types
// ---------------------------------------------------------------------------

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const TIMESTAMP_LENGTH = 20;

/** Control, format, separator, private-use and surrogate code points; Markdown-active characters. */
const PATH_FORBIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}`[\]|<\\]/u;

/** A label for scanning one value; never rendered. */
const VALUE_LABEL = 'summary-value';

function oneOf<T extends string>(values: readonly T[]): (value: unknown) => T | undefined {
  return (value) =>
    typeof value === 'string' && (values as readonly string[]).includes(value)
      ? (value as T)
      : undefined;
}

function integerIn(min: number, max: number): (value: unknown) => number | undefined {
  return (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
      ? value
      : undefined;
}

function hex(pattern: RegExp, length: number): (value: unknown) => string | undefined {
  return (value) =>
    typeof value === 'string' && value.length === length && pattern.test(value) ? value : undefined;
}

const parseDigest = hex(HEX64, 64);
const parseCommit = hex(HEX40, 40);
const parseRound = integerIn(0, MAX_REPAIR_ROUNDS);

function parseTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length === TIMESTAMP_LENGTH &&
    parseUtcSeconds(value) !== undefined
    ? value
    : undefined;
}

/** See "summary path" in the module comment. */
function isSummaryPath(value: unknown, key: Uint8Array | undefined): value is string {
  if (typeof value !== 'string' || value === '' || value.length > SUMMARY_LIMITS.maxPathBytes) {
    return false;
  }
  if (PATH_FORBIDDEN.test(value) || value.normalize('NFC') !== value) {
    return false;
  }
  if (
    Buffer.byteLength(value, 'utf8') > SUMMARY_LIMITS.maxPathBytes ||
    value.startsWith('/') ||
    value.startsWith('~') ||
    value.startsWith(' ') ||
    value.endsWith(' ')
  ) {
    return false;
  }
  const segments = value.split('/');
  if (
    segments.length > SUMMARY_LIMITS.maxPathSegments ||
    segments.some((segment) => segment === '' || segment === '.' || segment === '..')
  ) {
    return false;
  }
  return scanArtifact(VALUE_LABEL, Buffer.from(value, 'utf8'), { key }).clean;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const INPUT_INVALID: RenderOutcome = Object.freeze({ ok: false, code: 'summary_input_invalid' });
const KEY_INVALID: RenderOutcome = Object.freeze({ ok: false, code: 'scan_key_invalid' });

const MICRO_PER_DOLLAR = 1_000_000n;

function code(value: string): string {
  return `\`${value}\``;
}

function fieldLine(name: string, field: Field<string | number>): string {
  if (field.state === 'value') {
    return `- ${name}: ${code(String(field.value))}`;
  }
  return `- ${name}: ${field.state === 'none' ? '(none)' : '(omitted)'}`;
}

function dollars(microUsd: bigint): string {
  const whole = microUsd / MICRO_PER_DOLLAR;
  const fraction = (microUsd % MICRO_PER_DOLLAR).toString().padStart(6, '0');
  return `${whole.toString()}.${fraction}`;
}

/** Empty or left out: `(none)` when nothing was given, else `(omitted)`. */
function emptyMark(field: Field<unknown[]>, tally: Tally): string {
  return field.state === 'value' && tally.omitted === 0 ? '(none)' : '(omitted)';
}

function listLines<T>(field: Field<T[]>, tally: Tally, render: (item: T) => string): string[] {
  return field.state === 'value' && field.value.length > 0
    ? field.value.map(render)
    : [emptyMark(field, tally)];
}

/**
 * Renders the summary. Returns `summary_input_invalid` for a value that is
 * not a plain object with at most 64 own keys, and `scan_key_invalid` for an
 * unusable key; otherwise the text, the omitted count and the file name.
 * Deterministic: the same fields give the same text whatever their key order.
 */
export function renderSummary(input: unknown, options: RenderOptions = {}): RenderOutcome {
  const suppliedKey: unknown = options.key;
  if (suppliedKey !== undefined && !isUsableKey(suppliedKey)) {
    return KEY_INVALID;
  }
  const key: Uint8Array | undefined = suppliedKey;
  const record = readRecord(input, SUMMARY_FIELDS);
  if (record === undefined) {
    return INPUT_INVALID;
  }
  const tally = new Tally();
  tally.omit(record.unknown);

  const taskId = scalar(record, 'task_id', (v) => (isTaskId(v) ? v : undefined), tally);
  const runId = scalar(record, 'run_id', (v) => (isRunId(v) ? v : undefined), tally);
  const status = scalar(record, 'status', oneOf(RUN_STATES), tally);
  const pauseReason = scalar(
    record,
    'pause_reason',
    (v) => {
      const reason = oneOf(SUMMARY_REASONS)(v);
      if (reason === undefined || status.state !== 'value') {
        return undefined;
      }
      const isPause = (SUMMARY_PAUSE_REASONS as readonly string[]).includes(reason);
      const expected: RunState = isPause ? 'paused_for_human' : 'blocked';
      return status.value === expected ? reason : undefined;
    },
    tally,
  );
  const reviewVerdict = scalar(record, 'review_verdict', oneOf(REVIEW_VERDICTS), tally);
  const startedAt = scalar(record, 'started_at', parseTimestamp, tally);
  const updatedAt = scalar(
    record,
    'updated_at',
    (v) => {
      const stamp = parseTimestamp(v);
      if (stamp === undefined || startedAt.state !== 'value') {
        return stamp;
      }
      return (parseUtcSeconds(stamp) ?? -1) >= (parseUtcSeconds(startedAt.value) ?? 0)
        ? stamp
        : undefined;
    },
    tally,
  );
  const baseCommit = scalar(record, 'base_commit', parseCommit, tally);
  const branch = scalar(
    record,
    'branch',
    (v) =>
      taskId.state === 'value' && typeof v === 'string' && v === `feat/orch-${taskId.value}`
        ? v
        : undefined,
    tally,
  );
  const maxRepairRounds = scalar(record, 'max_repair_rounds', parseRound, tally);
  const repairRound = scalar(
    record,
    'repair_round',
    (v) => {
      const round = parseRound(v);
      return round !== undefined &&
        maxRepairRounds.state === 'value' &&
        round > maxRepairRounds.value
        ? undefined
        : round;
    },
    tally,
  );
  const taskInputDigest = scalar(record, 'task_input_digest', parseDigest, tally);
  const planDigest = scalar(record, 'plan_digest', parseDigest, tally);
  const roundTally = new Tally(tally);
  const roundList = list(
    record,
    'round_digests',
    MAX_REPAIR_ROUNDS + 1,
    (element) => {
      const values = readElement(element, ['round', 'digest']);
      const round = parseRound(values?.get('round'));
      const digest = parseDigest(values?.get('digest'));
      return round === undefined || digest === undefined ? undefined : { round, digest };
    },
    roundTally,
  );
  const roundDigests =
    roundList.state === 'value'
      ? present(
          unique(roundList.value, (item) => String(item.round), roundTally).sort(
            (a, b) => a.round - b.round,
          ),
        )
      : roundList;
  const changesDigest = scalar(record, 'changes_digest', parseDigest, tally);
  const approval = scalar(
    record,
    'approval_command',
    (v) =>
      approvalCommand(v, {
        runId,
        status,
        planDigest,
        repairRound,
        roundDigests,
      }),
    tally,
  );

  const pathTally = new Tally(tally);
  const pathList = list(
    record,
    'changed_paths',
    SUMMARY_LIMITS.maxChangedPaths,
    (element) => {
      const values = readElement(element, ['path', 'change']);
      const path = values?.get('path');
      const change = oneOf(CHANGE_TYPES)(values?.get('change'));
      return change !== undefined && isSummaryPath(path, key) ? { path, change } : undefined;
    },
    pathTally,
  );
  const changedPaths =
    pathList.state === 'value'
      ? present(
          unique(pathList.value, (item) => item.path, pathTally).sort((a, b) =>
            compareUtf8(a.path, b.path),
          ),
        )
      : pathList;
  const findingTally = new Tally(tally);
  const findings = list(
    record,
    'findings',
    SUMMARY_LIMITS.maxFindings,
    (element) => {
      const values = readElement(element, ['id', 'path', 'line']);
      const id = oneOf(FINDING_IDS)(values?.get('id'));
      const path = values?.get('path');
      const line = integerIn(0, Number.MAX_SAFE_INTEGER)(values?.get('line'));
      if (id === undefined || line === undefined) {
        return undefined;
      }
      if (path === null) {
        return { id, path: null, line };
      }
      return isSummaryPath(path, key) ? { id, path, line } : undefined;
    },
    findingTally,
  );
  const commandTally = new Tally(tally);
  const commands = list(
    record,
    'commands',
    SUMMARY_LIMITS.maxCommands,
    (element) => {
      const values = readElement(element, ['id', 'exit_code', 'duration_ms']);
      const id = oneOf(COMMAND_IDS)(values?.get('id'));
      const exitCode = integerIn(0, SUMMARY_LIMITS.maxExitCode)(values?.get('exit_code'));
      const duration = integerIn(0, SUMMARY_LIMITS.maxDurationMs)(values?.get('duration_ms'));
      return id === undefined || exitCode === undefined || duration === undefined
        ? undefined
        : { id, exitCode, duration };
    },
    commandTally,
  );
  const costTally = new Tally(tally);
  const costList = list(
    record,
    'estimated_cost',
    COST_PROVIDERS.length,
    (element) => {
      const values = readElement(element, ['provider', 'micro_usd']);
      const provider = oneOf(COST_PROVIDERS)(values?.get('provider'));
      const micro = values?.get('micro_usd');
      return provider !== undefined &&
        typeof micro === 'bigint' &&
        micro >= 0n &&
        micro <= SUMMARY_LIMITS.maxMicroUsd
        ? { provider, micro }
        : undefined;
    },
    costTally,
  );
  const costs =
    costList.state === 'value'
      ? present(
          unique(costList.value, (item) => item.provider, costTally).sort(
            (a, b) => COST_PROVIDERS.indexOf(a.provider) - COST_PROVIDERS.indexOf(b.provider),
          ),
        )
      : costList;

  const lines: string[] = [
    '# Orchestrator run summary',
    '',
    'Rendered by the local agent orchestrator from typed run fields only (ADR-0014 section 12).',
    'It never holds task text, plan text, round instructions, diffs, command output or model output.',
    '',
    '## Run',
    '',
    fieldLine('task_id', taskId),
    fieldLine('run_id', runId),
    fieldLine('status', status),
    fieldLine('pause_reason', pauseReason),
    fieldLine('review_verdict', reviewVerdict),
    fieldLine('started_at', startedAt),
    fieldLine('updated_at', updatedAt),
    fieldLine('base_commit', baseCommit),
    fieldLine('branch', branch),
    fieldLine('repair_round', repairRound),
    fieldLine('max_repair_rounds', maxRepairRounds),
    `- omitted_fields: ${code(String(tally.omitted))}`,
    '',
    '## Digests',
    '',
    fieldLine('task_input_digest', taskInputDigest),
    fieldLine('plan_digest', planDigest),
    ...(roundDigests.state === 'value' && roundDigests.value.length > 0
      ? roundDigests.value.map(
          (item) => `- round_digest round ${code(String(item.round))}: ${code(item.digest)}`,
        )
      : [`- round_digest: ${emptyMark(roundDigests, roundTally)}`]),
    fieldLine('changes_digest', changesDigest),
    '',
    '## Approval',
    '',
    ...(approval.state === 'value'
      ? [
          '- approval_command:',
          '',
          '```sh',
          approval.value,
          '```',
          '',
          `Replace ${code(NOTE_PLACEHOLDER)} with the task note path before running the command.`,
        ]
      : [fieldLine('approval_command', approval)]),
    '',
    '## Changed paths',
    '',
    ...listLines(changedPaths, pathTally, (item) => `- ${code(item.change)} ${code(item.path)}`),
    '',
    '## Findings',
    '',
    ...listLines(
      findings,
      findingTally,
      (item) =>
        `- ${code(item.id)} ${item.path === null ? 'path withheld' : code(item.path)} line ${code(String(item.line))}`,
    ),
    '',
    '## Commands',
    '',
    ...listLines(
      commands,
      commandTally,
      (item) =>
        `- ${code(item.id)} exit_code ${code(String(item.exitCode))} duration_ms ${code(String(item.duration))}`,
    ),
    '',
    '## Estimated cost',
    '',
    'Estimated totals per provider from the run budget ledger. These are estimates, not provider charges.',
    '',
    ...listLines(
      costs,
      costTally,
      (item) => `- ${code(item.provider)} estimated_usd ${code(dollars(item.micro))}`,
    ),
    '',
  ];
  // Every field and list was resolved above, so the `omitted_fields` line
  // already shows the final tally.
  const text = lines.join('\n');
  const fileName =
    taskId.state === 'value' && runId.state === 'value'
      ? `${taskId.value}-${runId.value}-summary.md`
      : null;
  return Object.freeze({ ok: true, text, omittedFields: tally.omitted, fileName });
}

interface ApprovalContext {
  readonly runId: Field<string>;
  readonly status: Field<RunState>;
  readonly planDigest: Field<string>;
  readonly repairRound: Field<number>;
  readonly roundDigests: Field<readonly RoundDigestField[]>;
}

/** The filled approval command, or `undefined` when any input fails. */
function approvalCommand(value: unknown, context: ApprovalContext): string | undefined {
  const record = readRecord(value, ['command', 'round']);
  if (record === undefined || record.unknown > 0 || record.accessors.size > 0) {
    return undefined;
  }
  const command = oneOf(APPROVAL_COMMANDS)(record.values.get('command'));
  const { runId, status } = context;
  if (command === undefined || runId.state !== 'value' || status.state !== 'value') {
    return undefined;
  }
  if (command === 'approve') {
    if (
      record.values.size !== 1 ||
      status.value !== 'awaiting_plan_approval' ||
      context.planDigest.state !== 'value'
    ) {
      return undefined;
    }
    return APPROVE_TEMPLATE.replace('{run_id}', runId.value).replace(
      '{plan_digest}',
      context.planDigest.value,
    );
  }
  const round = parseRound(record.values.get('round'));
  const { repairRound, roundDigests } = context;
  if (
    record.values.size !== 2 ||
    round === undefined ||
    status.value !== 'awaiting_round_approval' ||
    repairRound.state !== 'value' ||
    repairRound.value !== round ||
    roundDigests.state !== 'value'
  ) {
    return undefined;
  }
  const entry = roundDigests.value.find((item) => item.round === round);
  if (entry === undefined) {
    return undefined;
  }
  return APPROVE_ROUND_TEMPLATE.replace('{run_id}', runId.value)
    .replace('{round}', String(round))
    .replace('{round_digest}', entry.digest);
}

// ---------------------------------------------------------------------------
// Writer
// ---------------------------------------------------------------------------

/**
 * The only file-system operations the writer performs. There is no rename,
 * unlink, mkdir or read. Every method may throw.
 */
export interface SummaryFs {
  /** `undefined` when nothing exists at the path. Never follows a final symlink. */
  readonly lstat: (path: string) => FileInfo | undefined;
  readonly realpath: (path: string) => string;
  /**
   * Creates a new file with `O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW` and `mode`.
   * `exists` when any entry, a symlink included, already has the name.
   */
  readonly createExclusive: (
    path: string,
    mode: number,
  ) =>
    { readonly ok: true; readonly fd: number } | { readonly ok: false; readonly reason: 'exists' };
  readonly fchmod: (fd: number, mode: number) => void;
  readonly fstat: (fd: number) => FileInfo;
  /** Writes from `bytes` at `offset`; returns the byte count written. */
  readonly write: (fd: number, bytes: Uint8Array, offset: number, length: number) => number;
  readonly fsync: (fd: number) => void;
  readonly close: (fd: number) => void;
}

export interface SummaryWriteRequest {
  /** Absolute vault root from the operator configuration (resolved with `realpath`). */
  readonly vaultRoot: string;
  /** The summary folder, relative to the vault root (ADR-0014 open question 5). */
  readonly summaryFolder: string;
  /** The operator's uid; the vault root must be owned by it. */
  readonly uid: number;
  /** The validated task note path; compared only, never opened or passed to the adapter. */
  readonly taskNotePath: string;
  /** The typed summary record (`SummaryFields`). */
  readonly summary: unknown;
  /** The in-memory OpenAI key for `C1`. */
  readonly key?: Uint8Array;
}

export const SUMMARY_WRITE_CODES = Object.freeze([
  'summary_created',
  'request_invalid',
  'summary_input_invalid',
  'summary_identity_invalid',
  'summary_scan_refused',
  'vault_root_invalid',
  'summary_folder_invalid',
  'summary_collision',
  'summary_create_failed',
  'summary_write_failed',
  'summary_unverified',
] as const);
export type SummaryWriteCode = (typeof SUMMARY_WRITE_CODES)[number];

export type SummaryWriteOutcome =
  | Readonly<{ ok: true; code: 'summary_created'; fileName: string; omittedFields: number }>
  | Readonly<{
      ok: false;
      code: 'summary_scan_refused';
      findings: readonly Finding[];
      truncated: boolean;
    }>
  | Readonly<{
      ok: false;
      code: Exclude<SummaryWriteCode, 'summary_created' | 'summary_scan_refused'>;
    }>;

const MAX_FOLDER_LENGTH = 1024;
const FOLDER_FORBIDDEN = /[\p{Cc}\p{Cs}\\]/u;

function refusal(
  code: Exclude<SummaryWriteCode, 'summary_created' | 'summary_scan_refused'>,
): SummaryWriteOutcome {
  return Object.freeze({ ok: false, code });
}

/** A relative path with at least one segment and no empty, `.` or `..` segment. */
function isCleanFolder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value.length <= MAX_FOLDER_LENGTH &&
    !FOLDER_FORBIDDEN.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

/**
 * The adapter seen by `resolveTaskFolder`, which needs only `lstat` and
 * `realpath`. Every read operation fails closed.
 */
function folderResolver(fs: SummaryFs): ReadOnlyFs {
  const unavailable = (): never => {
    throw new Error('summary writer: no read access');
  };
  return {
    lstat: (path) => fs.lstat(path),
    realpath: (path) => fs.realpath(path),
    open: () => ({ ok: false, reason: 'other' }),
    fstat: unavailable,
    read: unavailable,
    close: unavailable,
  };
}

function samePath(a: string, b: string): boolean {
  return caseKey(a.normalize('NFC')) === caseKey(b.normalize('NFC'));
}

function writeAll(fs: SummaryFs, fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = fs.write(fd, bytes, offset, bytes.length - offset);
    if (!Number.isSafeInteger(written) || written <= 0 || written > bytes.length - offset) {
      throw new Error('summary writer: write made no progress');
    }
    offset += written;
  }
}

/**
 * Renders, scans and creates the summary note (see the module comment for
 * the order and every outcome). Never throws; never overwrites, renames,
 * retries or removes anything; never touches the task note.
 */
export function writeSummaryNote(fs: SummaryFs, request: SummaryWriteRequest): SummaryWriteOutcome {
  if (typeof request !== 'object' || request === null) {
    return refusal('request_invalid');
  }
  const vaultRoot: unknown = request.vaultRoot;
  const summaryFolder: unknown = request.summaryFolder;
  const uid: unknown = request.uid;
  const taskNotePath: unknown = request.taskNotePath;
  const summary: unknown = request.summary;
  const suppliedKey: unknown = request.key;
  if (
    typeof vaultRoot !== 'string' ||
    !isCleanAbsolute(vaultRoot) ||
    !isCleanFolder(summaryFolder) ||
    typeof uid !== 'number' ||
    !Number.isSafeInteger(uid) ||
    uid < 0 ||
    typeof taskNotePath !== 'string' ||
    !isCleanAbsolute(taskNotePath) ||
    (suppliedKey !== undefined && !isUsableKey(suppliedKey))
  ) {
    return refusal('request_invalid');
  }
  const key: Uint8Array | undefined = suppliedKey;

  let rendered: RenderOutcome;
  try {
    rendered = renderSummary(summary, { key });
  } catch {
    return refusal('summary_input_invalid');
  }
  if (!rendered.ok) {
    return refusal(rendered.code === 'scan_key_invalid' ? 'request_invalid' : rendered.code);
  }
  const { fileName } = rendered;
  if (fileName === null) {
    return refusal('summary_identity_invalid');
  }

  const bytes = Buffer.from(rendered.text, 'utf8');
  let scan: ScanReport;
  try {
    scan = scanArtifact(fileName, bytes, { key });
  } catch {
    // The key was checked above, so only the file name, used as the scan
    // label, can make the scan throw. Nothing is written either way.
    return refusal('summary_identity_invalid');
  }
  if (!scan.clean) {
    return Object.freeze({
      ok: false,
      code: 'summary_scan_refused',
      findings: scan.findings,
      truncated: scan.truncated,
    });
  }

  let folder: string;
  try {
    const resolved = resolveTaskFolder(folderResolver(fs), vaultRoot, summaryFolder, uid);
    if (!resolved.ok) {
      return refusal(
        resolved.code === 'vault-root-invalid' ? 'vault_root_invalid' : 'summary_folder_invalid',
      );
    }
    folder = resolved.taskDir;
  } catch {
    return refusal('summary_folder_invalid');
  }

  const target = `${folder}/${fileName}`;
  if (samePath(target, taskNotePath)) {
    return refusal('summary_collision');
  }

  let created: ReturnType<SummaryFs['createExclusive']>;
  try {
    created = fs.createExclusive(target, SUMMARY_FILE_MODE);
  } catch {
    return refusal('summary_create_failed');
  }
  if (!created.ok) {
    return refusal('summary_collision');
  }

  const { fd } = created;
  let identity: string | undefined;
  try {
    fs.fchmod(fd, SUMMARY_FILE_MODE);
    const info = fs.fstat(fd);
    if (
      info.kind === 'file' &&
      info.nlink === 1 &&
      info.size === 0 &&
      (info.mode & 0o777) === SUMMARY_FILE_MODE
    ) {
      writeAll(fs, fd, bytes);
      fs.fsync(fd);
      identity = info.identity;
    }
  } catch {
    identity = undefined;
  }
  let closed = true;
  try {
    fs.close(fd);
  } catch {
    closed = false;
  }
  if (identity === undefined || !closed) {
    return refusal('summary_write_failed');
  }

  try {
    const now = fs.lstat(target);
    if (
      now?.kind !== 'file' ||
      now.identity !== identity ||
      now.size !== bytes.length ||
      now.nlink !== 1 ||
      fs.realpath(folder) !== folder
    ) {
      return refusal('summary_unverified');
    }
  } catch {
    return refusal('summary_unverified');
  }
  return Object.freeze({
    ok: true,
    code: 'summary_created',
    fileName,
    omittedFields: rendered.omittedFields,
  });
}

// ---------------------------------------------------------------------------
// Real Node adapter
// ---------------------------------------------------------------------------

const O_NOFOLLOW: number | undefined = (constants as { O_NOFOLLOW?: number }).O_NOFOLLOW;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

/** The real adapter: `nodeReadOnlyFs` lookups plus one exclusive create. */
export const nodeSummaryFs: SummaryFs = Object.freeze({
  lstat: nodeReadOnlyFs.lstat,
  realpath: nodeReadOnlyFs.realpath,
  createExclusive: (path: string, mode: number) => {
    if (O_NOFOLLOW === undefined) {
      throw new Error('summary writer: O_NOFOLLOW unavailable');
    }
    try {
      const fd = openSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
        mode,
      );
      return { ok: true, fd } as const;
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        return { ok: false, reason: 'exists' } as const;
      }
      throw error;
    }
  },
  fchmod: (fd: number, mode: number) => {
    fchmodSync(fd, mode);
  },
  fstat: nodeReadOnlyFs.fstat,
  write: (fd: number, bytes: Uint8Array, offset: number, length: number) =>
    writeSync(fd, bytes, offset, length, null),
  fsync: (fd: number) => {
    fsyncSync(fd);
  },
  close: nodeReadOnlyFs.close,
});
