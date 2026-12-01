/**
 * Writer checks (ADR-0014 section 9, Phase 1). A pure decision procedure
 * over injected probes: it never reads the process table, runs `lsof`,
 * sleeps, touches the filesystem or reads the environment itself.
 *
 * `runWriterChecks(probes)` runs, in this fixed order, and stops at the
 * first failure, so no later probe is called after one:
 * 1. Process group: `groupMembers()` lists the processes still in the
 *    child's (before I1) or the verification commands' (before I2) process
 *    group. Any member, the orchestrator included, fails
 *    (`process_group_member`); a throw fails (`process_group_failed`).
 * 2. Open files: `openFileHolders()` lists processes of the operator's user
 *    with their working directory or an open file, each `{pid, inside}`,
 *    where `inside` says whether that directory or file lies inside the
 *    worktree (the `lsof` wrapper decides). A holder inside the worktree
 *    whose `pid` is not `selfPid` fails (`open_file_holder`); a throw is an
 *    `lsof` failure (`lsof_failed`). `lsof` shows only files open at that
 *    moment.
 * 3. Quiet snapshots: `snapshot()`, then `waitQuietInterval()`, then
 *    `snapshot()` again. Each snapshot must be an inventory issued by
 *    `validateInventory`; a throw fails (`snapshot_failed`), and a throwing
 *    wait fails (`quiet_wait_failed`). The two inventories' canonical JSON
 *    (RFC 8785, `canonicalize`) must be byte-identical; any difference fails
 *    (`snapshot_differs`).
 * A probe that returns malformed data fails with `probe_failed`: a
 * non-array, an array that is not an ordinary dense array of own data
 * elements or holds more than `MAX_PROBE_ITEMS` items, a `pid` that is not a
 * positive safe integer, a holder that is not a plain object with exactly
 * own data properties `pid` and `inside` (a boolean), a snapshot that was not
 * issued by `validateInventory`, or a wait that returns anything but
 * `undefined` (an asynchronous wait returns a Promise and did not wait).
 *
 * Every failure is `{ok: false, reason: 'writer_may_be_active', check}` with
 * one fixed check code and nothing else: no pid, path or probe text. Success
 * returns the second snapshot. Results are frozen.
 *
 * The probe object is read once: each of `groupMembers`, `openFileHolders`,
 * `snapshot` and `waitQuietInterval` must be an own data property holding a
 * function, and `selfPid` an own data property holding a positive safe
 * integer. Otherwise a `TypeError` is thrown before any probe is called.
 * Probes are called without a receiver; anything they throw, of any type, is
 * caught and never inspected.
 *
 * Non-claims. These checks fail closed on signs of a possible writer; they
 * are not proof that none exists (open question 11). A process that opens a
 * file after the `lsof` probe, or writes only outside the quiet interval, is
 * not detected.
 */
import { canonicalize, type CanonicalJsonValue } from './canonical-json.ts';
import { isValidatedInventory, type Inventory } from './change-inventory.ts';

/** The one block reason. */
export const WRITER_BLOCK_REASON = 'writer_may_be_active';

/** Fixed check codes, in the order the checks run. Frozen. */
export const WRITER_CHECK_CODES = Object.freeze([
  'process_group_failed',
  'process_group_member',
  'lsof_failed',
  'open_file_holder',
  'snapshot_failed',
  'quiet_wait_failed',
  'snapshot_differs',
  'probe_failed',
] as const);
export type WriterCheckCode = (typeof WRITER_CHECK_CODES)[number];

/** Items accepted from one list probe. */
export const MAX_PROBE_ITEMS = 65_536;

export interface OpenFileHolder {
  readonly pid: number;
  /** Whether its working directory or open file lies inside the worktree. */
  readonly inside: boolean;
}

export interface WriterProbes {
  /** Remaining members of the process group; throws when it cannot tell. */
  readonly groupMembers: () => readonly number[];
  /** `lsof` holders; throws when `lsof` fails. */
  readonly openFileHolders: () => readonly OpenFileHolder[];
  /** The orchestrator's own pid. */
  readonly selfPid: number;
  /** A full inventory from `validateInventory`; throws when it cannot be completed. */
  readonly snapshot: () => Inventory;
  /** Waits the operator-configured quiet interval, synchronously. */
  readonly waitQuietInterval: () => void;
}

export type WriterCheckResult =
  | { readonly ok: true; readonly inventory: Inventory }
  | {
      readonly ok: false;
      readonly reason: typeof WRITER_BLOCK_REASON;
      readonly check: WriterCheckCode;
    };

const INDEX = /^(?:0|[1-9][0-9]*)$/;
const HOLDER_KEYS = Object.freeze(['inside', 'pid']);

type Thunk = () => unknown;

/** Runs the writer checks in order; see the module comment. */
export function runWriterChecks(probes: WriterProbes): WriterCheckResult {
  const groupMembers = readFunction(probes, 'groupMembers');
  const openFileHolders = readFunction(probes, 'openFileHolders');
  const snapshot = readFunction(probes, 'snapshot');
  const waitQuietInterval = readFunction(probes, 'waitQuietInterval');
  const selfPid = ownValue(probes, 'selfPid');
  if (!isPid(selfPid)) {
    throw new TypeError('probes.selfPid must be a positive safe integer');
  }

  const members = call(groupMembers);
  if (!members.ok) {
    return block('process_group_failed');
  }
  const pids = readDense(members.value);
  if (pids === undefined || !pids.every(isPid)) {
    return block('probe_failed');
  }
  if (pids.length > 0) {
    return block('process_group_member');
  }

  const listed = call(openFileHolders);
  if (!listed.ok) {
    return block('lsof_failed');
  }
  const holders = readHolders(listed.value);
  if (holders === undefined) {
    return block('probe_failed');
  }
  if (holders.some((holder) => holder.inside && holder.pid !== selfPid)) {
    return block('open_file_holder');
  }

  const first = call(snapshot);
  if (!first.ok) {
    return block('snapshot_failed');
  }
  const firstText = canonicalText(first.value);
  if (firstText === undefined) {
    return block('probe_failed');
  }
  const waited = call(waitQuietInterval);
  if (!waited.ok) {
    return block('quiet_wait_failed');
  }
  if (waited.value !== undefined) {
    return block('probe_failed');
  }
  const second = call(snapshot);
  if (!second.ok) {
    return block('snapshot_failed');
  }
  const secondText = canonicalText(second.value);
  if (secondText === undefined) {
    return block('probe_failed');
  }
  if (firstText !== secondText) {
    return block('snapshot_differs');
  }
  return Object.freeze({ ok: true, inventory: second.value as Inventory });
}

function block(check: WriterCheckCode): WriterCheckResult {
  return Object.freeze({ ok: false, reason: WRITER_BLOCK_REASON, check });
}

/** Calls a probe without a receiver; any thrown value is caught, never inspected. */
function call(
  probe: Thunk,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: probe() };
  } catch {
    return { ok: false };
  }
}

/**
 * The canonical JSON text of an issued inventory's entries, or `undefined`
 * for anything `validateInventory` did not issue. Equal text means equal
 * UTF-8 bytes, so comparing it compares the canonical bytes.
 */
function canonicalText(value: unknown): string | undefined {
  if (!isValidatedInventory(value)) {
    return undefined;
  }
  const result = canonicalize(value.entries as unknown as CanonicalJsonValue);
  return result.ok ? result.document.text : undefined;
}

function isPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readHolders(value: unknown): OpenFileHolder[] | undefined {
  const items = readDense(value);
  if (items === undefined) {
    return undefined;
  }
  const holders: OpenFileHolder[] = [];
  for (const item of items) {
    const fields = readFields(item);
    if (
      fields === undefined ||
      fields.size !== HOLDER_KEYS.length ||
      !HOLDER_KEYS.every((key) => fields.has(key))
    ) {
      return undefined;
    }
    const pid = fields.get('pid');
    const inside = fields.get('inside');
    if (!isPid(pid) || typeof inside !== 'boolean') {
      return undefined;
    }
    holders.push({ pid, inside });
  }
  return holders;
}

/**
 * Own enumerable data properties of a plain object, each read once; no
 * getter runs. `undefined` for anything else.
 */
function readFields(value: unknown): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (
    (proto !== Object.prototype && proto !== null) ||
    Object.getOwnPropertySymbols(value).length > 0
  ) {
    return undefined;
  }
  const fields = new Map<string, unknown>();
  for (const name of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return undefined;
    }
    fields.set(name, descriptor.value as unknown);
  }
  return fields;
}

/**
 * An ordinary dense array of own enumerable data elements with at most
 * `MAX_PROBE_ITEMS` elements, its length checked before any element is
 * read, or `undefined`.
 */
function readDense(input: unknown): unknown[] | undefined {
  if (!Array.isArray(input)) {
    return undefined;
  }
  const length = input.length;
  if (
    length > MAX_PROBE_ITEMS ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    Object.getOwnPropertySymbols(input).length > 0
  ) {
    return undefined;
  }
  const names = Object.getOwnPropertyNames(input);
  if (
    names.length - 1 !== length ||
    !names.every((name) => name === 'length' || (INDEX.test(name) && Number(name) < length))
  ) {
    return undefined;
  }
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return undefined;
    }
    out.push(descriptor.value as unknown);
  }
  return out;
}

/** One own data property of the probe object, read once; no getter runs. */
function ownValue(source: unknown, name: string): unknown {
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    throw new TypeError('probes must be an object');
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, name);
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new TypeError(`probes.${name} must be an own data property`);
  }
  return descriptor.value as unknown;
}

function readFunction(source: unknown, name: string): Thunk {
  const value = ownValue(source, name);
  if (typeof value !== 'function') {
    throw new TypeError(`probes.${name} must be a function`);
  }
  return value as Thunk;
}
