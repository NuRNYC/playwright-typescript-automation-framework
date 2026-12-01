/**
 * Credential scan with redaction (ADR-0014 section 10, Phase 1). Pure and
 * offline: no file system, no environment, no network, no clock and no child
 * process. It is NOT comprehensive secret detection: it finds exactly the
 * shapes below and nothing else, and it cannot see a value that is encoded,
 * split, transformed or compressed. `C2`-`C4` match shapes, not real
 * credentials, so they can report false positives and miss real ones.
 *
 * Checks. Every pattern is ASCII and is matched on bytes, so a match never
 * starts or ends inside a multi-byte UTF-8 sequence, and every offset and
 * length is in bytes.
 * - `C1`: exact byte match of the in-memory OpenAI key value, supplied by the
 *   caller as `options.key`. The key must be a `Uint8Array` of
 *   `KEY_LIMITS.minBytes` (20) to `KEY_LIMITS.maxBytes` (1024) bytes, each a
 *   printable non-space ASCII byte (0x21-0x7e). Anything else is a usage
 *   error (`RangeError`), so an empty or short key can never match
 *   everything. The module keeps no copy of the key and no reference to it
 *   after a call returns.
 * - `C2`: `sk-` at a boundary, followed by a body of at least 20 bytes from
 *   `[A-Za-z0-9_-]`.
 * - `C3`: a GitHub token prefix at a boundary, followed by a token body:
 *   - `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`: at least 20 bytes from
 *     `[A-Za-z0-9]` (GitHub's classic tokens carry 36);
 *   - `github_pat_`: at least 20 bytes from `[A-Za-z0-9_]` (fine-grained
 *     tokens carry 82).
 *   Prefixes are case-sensitive.
 * - `C4`: a PEM private key header on one line: the 11 bytes `-----BEGIN`
 *   plus one space, then zero or more bytes from `[A-Z0-9 ]` ending in
 *   `PRIVATE KEY`, then five dashes. This covers the PKCS#8, RSA, EC, DSA,
 *   OpenSSH and encrypted forms; a PGP armour line (`... PRIVATE KEY BLOCK`)
 *   is not covered.
 * The boundary rule (`C2`, `C3`): the prefix starts the scanned range, or the
 * byte before it is not an ASCII letter, ASCII digit, `_` or `-`. Every other
 * byte, every non-ASCII byte included, is a boundary, so a shape directly
 * after a non-ASCII character is still found. A `C2` or `C3` match covers the
 * prefix and the whole body run; a `C4` match covers the header through its
 * closing dashes. Matches of one check do not overlap: that check resumes
 * after the end of a match. Matches of different checks may overlap, and all
 * are reported.
 *
 * Unscanned (`U`). An input cannot be scanned, and is a `U` finding, when it
 * - is larger than its byte limit (`maxInputBytes`, or `maxDiffBytes` for the
 *   change-set diff);
 * - would take the call's running total past `maxTotalBytes`;
 * - is binary: it contains a NUL byte or is not strict UTF-8 (no overlong
 *   forms, no surrogate code points, nothing above U+10FFFF, no truncated
 *   sequence);
 * - is a diff that cannot be parsed reliably (see `scanChangeSet`);
 * - is a change-set file beyond `maxFiles`.
 * A `U` finding has line 0, offset 0 and length 0.
 *
 * Findings. A finding records only the check id, the caller-supplied path
 * label, the 1-based line, the 0-based byte offset of the match start and the
 * match length in bytes. It never records the matched text or any text around
 * it, and neither does any result, error or thrown message. Lines are counted
 * by LF (0x0a) bytes, so CRLF counts once. Every label is also scanned as
 * UTF-8 bytes with `C1`-`C4`: when a label itself matches, it is withheld
 * (`path: null`) in every finding for that input, and each label match is a
 * finding with line 0 and its offset and length within the label's bytes.
 *
 * Labels. A label is a repository-relative POSIX path or artifact name: a
 * non-empty, well-formed, NFC string of at most `LABEL_LIMITS.maxBytes` UTF-8
 * bytes and `LABEL_LIMITS.maxSegments` segments, with no control character,
 * no backslash, no leading `/` and no empty, `.` or `..` segment.
 *
 * Bounds. Each input is checked against its byte limit and the running total
 * before any content is read. Work is linear in the bytes scanned. At most
 * `maxFindings` findings are kept; when the cap stops a scan before it
 * finishes, `truncated` is true and later findings, if any, are not listed.
 * Injected limits may only lower the defaults.
 *
 * Errors. Wrong argument types, an invalid label, an unusable key and invalid
 * limits are programming errors and throw `TypeError` or `RangeError` with a
 * fixed message. A caller must treat a throw as a refusal: not sent, not
 * written, blocked. Every result is deeply frozen.
 */
import { Buffer } from 'node:buffer';

import type { ViolationReason } from './lifecycle.ts';

/** Content checks, in report order. Frozen. */
export const CONTENT_CHECKS = Object.freeze(['C1', 'C2', 'C3', 'C4'] as const);
export type ContentCheck = (typeof CONTENT_CHECKS)[number];

/** Every check id a finding can carry, in report order. Frozen. */
export const CHECK_IDS = Object.freeze([...CONTENT_CHECKS, 'U'] as const);
export type CheckId = (typeof CHECK_IDS)[number];

/** Minimum body length, in bytes, after a `C2` or `C3` prefix. */
export const MIN_TOKEN_BODY_BYTES = 20;

/** The `C3` prefixes. Frozen. */
export const GITHUB_TOKEN_PREFIXES = Object.freeze([
  'ghp_',
  'gho_',
  'ghu_',
  'ghs_',
  'ghr_',
  'github_pat_',
] as const);

export interface ScanLimits {
  /** Bytes of one artifact, outbound body, summary or change-set file. */
  readonly maxInputBytes: number;
  /** Bytes of the change-set diff. */
  readonly maxDiffBytes: number;
  /** Bytes scanned by one call, across every input. */
  readonly maxTotalBytes: number;
  /** Change-set files scanned; each further file is a `U` finding. */
  readonly maxFiles: number;
  /** Findings kept before `truncated` is set. */
  readonly maxFindings: number;
}

/**
 * Default and maximum limits, provisional until the run policy sets them:
 * 8 MiB per input, 64 MiB for the diff (the round-evidence diff limit),
 * 256 MiB per call, 200,000 files (the inventory entry limit) and 1,000
 * findings.
 */
export const SCAN_LIMITS: ScanLimits = Object.freeze({
  maxInputBytes: 8 * 1024 * 1024,
  maxDiffBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxFiles: 200_000,
  maxFindings: 1000,
});

/** Accepted `C1` key length, in bytes. */
export const KEY_LIMITS = Object.freeze({ minBytes: 20, maxBytes: 1024 });

/** Label bounds (UTF-8 bytes and `/`-separated segments). */
export const LABEL_LIMITS = Object.freeze({ maxBytes: 4096, maxSegments: 64 });

/** The label of the change-set diff in findings. */
export const DIFF_LABEL = 'diff.patch';

/** The fixed opening of a redaction marker. */
export const WITHHELD_MARKER_PREFIX = '[artifact withheld: ';

export interface Finding {
  readonly check: CheckId;
  /** The caller's label, or `null` when the label itself matched a check. */
  readonly path: string | null;
  /** 1-based line; 0 for a `U` finding and for a match inside the label. */
  readonly line: number;
  /** 0-based byte offset of the match start. */
  readonly offset: number;
  /** Match length in bytes. */
  readonly length: number;
}

export interface ScanReport {
  /** No finding and not truncated. */
  readonly clean: boolean;
  readonly findings: readonly Finding[];
  readonly truncated: boolean;
}

export interface ScanOptions {
  /** The in-memory OpenAI key for `C1`; omitted, `C1` does not run. */
  readonly key?: Uint8Array;
  readonly limits?: Partial<ScanLimits>;
}

export interface ChangeSetFile {
  /** Repository-relative path of an added, modified or untracked file. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface ChangeSet {
  readonly files: readonly ChangeSetFile[];
  /** The unified diff of the change set; may be empty. */
  readonly diff: Uint8Array;
}

export type OutboundDecision =
  | Readonly<{ send: true }>
  | Readonly<{ send: false; findings: readonly Finding[]; truncated: boolean }>;

export type RedactionDecision =
  | Readonly<{ status: 'clean' }>
  | Readonly<{
      status: 'withheld';
      /** Written in the artifact's place, as UTF-8, instead of its bytes. */
      marker: string;
      checks: readonly CheckId[];
      findings: readonly Finding[];
      truncated: boolean;
    }>;

export type ChangeSetDecision =
  | Readonly<{ status: 'clear'; diffPatchAllowed: true }>
  | Readonly<{
      status: 'blocked';
      reason: Extract<ViolationReason, 'credential_finding'>;
      diffPatchAllowed: false;
      findings: readonly Finding[];
      truncated: boolean;
    }>;

// ---------------------------------------------------------------------------
// Public entry points
// ---------------------------------------------------------------------------

/**
 * Scans one artifact, outbound request body or summary text, before it is
 * written or sent.
 */
export function scanArtifact(label: string, bytes: Uint8Array, options?: ScanOptions): ScanReport {
  const context = createContext(options);
  requireLabel(label);
  requireBytes(bytes);
  scanInput(label, bytes, 'text', context);
  return context.collector.report();
}

/**
 * Scans a task change set: every supplied file in full, in the given order,
 * then the added lines of the unified diff, labelled `DIFF_LABEL` and
 * reported with their line numbers in the diff.
 *
 * Diff parsing, line by line:
 * - outside a hunk, a line starting with `@@` must be a hunk header
 *   `@@ -a[,b] +c[,d] @@...`, which opens a hunk of b old and d new lines
 *   (each defaulting to 1); a line starting with `+++` is a file header and
 *   is not scanned; any other line starting with `+` is scanned as added
 *   text; a `GIT binary patch` line makes the diff unscannable; every other
 *   line is a header and is not scanned;
 * - inside a hunk, a line starting with `+` is added text and is scanned
 *   whatever follows the `+` (so content beginning `++` is not mistaken for
 *   a header); `-`, a space and an empty line count against the hunk;
 *   a `\` line is a marker; any other line, or a line its remaining old or
 *   new count does not allow, makes the diff unscannable. The hunk closes
 *   when both counts reach 0, and later lines are read as outside a hunk
 *   again;
 * - a hunk still open at the end of the diff makes it unscannable.
 * An unscannable diff is one `U` finding. Removed and context lines are not
 * scanned: they hold base content.
 */
export function scanChangeSet(changeSet: ChangeSet, options?: ScanOptions): ScanReport {
  const context = createContext(options);
  if (typeof changeSet !== 'object' || changeSet === null) {
    throw new TypeError('credential scan: invalid change set');
  }
  const files: unknown = changeSet.files;
  const diff: unknown = changeSet.diff;
  if (!Array.isArray(files) || !(diff instanceof Uint8Array)) {
    throw new TypeError('credential scan: invalid change set');
  }
  const { collector, limits } = context;
  for (let index = 0; index < files.length; index++) {
    if (collector.full) {
      collector.truncate();
      return collector.report();
    }
    const entry: unknown = files[index];
    if (typeof entry !== 'object' || entry === null) {
      throw new TypeError('credential scan: invalid change set file');
    }
    const path: unknown = (entry as { path?: unknown }).path;
    const bytes: unknown = (entry as { bytes?: unknown }).bytes;
    requireLabel(path);
    requireBytes(bytes);
    if (index >= limits.maxFiles) {
      const shown = scanLabel(path, context);
      collector.add('U', shown, 0, 0, 0);
      continue;
    }
    scanInput(path, bytes, 'text', context);
  }
  if (collector.full) {
    collector.truncate();
    return collector.report();
  }
  scanInput(DIFF_LABEL, diff, 'diff', context);
  return collector.report();
}

/** The outbound request guard: a request with any finding is not sent. */
export function guardOutbound(
  label: string,
  body: Uint8Array,
  options?: ScanOptions,
): OutboundDecision {
  const report = scanArtifact(label, body, options);
  if (report.clean) {
    return SEND;
  }
  return Object.freeze({ send: false, findings: report.findings, truncated: report.truncated });
}

/**
 * The artifact redaction helper: an artifact with any finding is not written;
 * the caller writes `marker` in its place.
 */
export function redactArtifact(
  label: string,
  bytes: Uint8Array,
  options?: ScanOptions,
): RedactionDecision {
  const report = scanArtifact(label, bytes, options);
  if (report.clean) {
    return CLEAN_ARTIFACT;
  }
  const checks = orderedChecks(report.findings.map((finding) => finding.check));
  return Object.freeze({
    status: 'withheld',
    marker: withheldMarker(checks),
    checks,
    findings: report.findings,
    truncated: report.truncated,
  });
}

/**
 * The fixed marker naming only check ids, deduplicated and in `CHECK_IDS`
 * order: `[artifact withheld: C2]`, `[artifact withheld: C1, U]`. Throws
 * `RangeError` for an empty list or an unknown id.
 */
export function withheldMarker(checks: readonly CheckId[]): string {
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new RangeError('credential scan: marker needs check ids');
  }
  for (const check of checks as readonly unknown[]) {
    if (!(CHECK_IDS as readonly unknown[]).includes(check)) {
      throw new RangeError('credential scan: unknown check id');
    }
  }
  return `${WITHHELD_MARKER_PREFIX}${orderedChecks(checks).join(', ')}]`;
}

/**
 * The change-set decision: any finding blocks the run with
 * `credential_finding`, and `diff.patch` must not be written.
 */
export function decideChangeSet(changeSet: ChangeSet, options?: ScanOptions): ChangeSetDecision {
  const report = scanChangeSet(changeSet, options);
  if (report.clean) {
    return CLEAR;
  }
  return Object.freeze({
    status: 'blocked',
    reason: 'credential_finding',
    diffPatchAllowed: false,
    findings: report.findings,
    truncated: report.truncated,
  });
}

/** Whether `key` is usable for `C1` (see the module comment). */
export function isUsableKey(key: unknown): key is Uint8Array {
  if (
    !(key instanceof Uint8Array) ||
    key.byteLength < KEY_LIMITS.minBytes ||
    key.byteLength > KEY_LIMITS.maxBytes
  ) {
    return false;
  }
  for (const byte of key) {
    if (byte < 0x21 || byte > 0x7e) {
      return false;
    }
  }
  return true;
}

/** Whether `label` is an acceptable finding label (see the module comment). */
export function isScanLabel(label: unknown): label is string {
  if (typeof label !== 'string' || label === '' || label.length > LABEL_LIMITS.maxBytes) {
    return false;
  }
  if (LABEL_FORBIDDEN.test(label) || Buffer.byteLength(label, 'utf8') > LABEL_LIMITS.maxBytes) {
    return false;
  }
  if (label.normalize('NFC') !== label || label.startsWith('/') || label.includes('\\')) {
    return false;
  }
  const segments = label.split('/');
  return (
    segments.length <= LABEL_LIMITS.maxSegments &&
    segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..')
  );
}

// ---------------------------------------------------------------------------
// Context, limits and findings
// ---------------------------------------------------------------------------

const SEND: OutboundDecision = Object.freeze({ send: true });
const CLEAN_ARTIFACT: RedactionDecision = Object.freeze({ status: 'clean' });
const CLEAR: ChangeSetDecision = Object.freeze({ status: 'clear', diffPatchAllowed: true });

/** C0 controls, DEL, C1 controls and lone surrogates. */
const LABEL_FORBIDDEN = /[\p{Cc}\p{Cs}]/u;

const LIMIT_NAMES = Object.freeze([
  'maxInputBytes',
  'maxDiffBytes',
  'maxTotalBytes',
  'maxFiles',
  'maxFindings',
] as const satisfies readonly (keyof ScanLimits)[]);

const CHECK_RANK: Readonly<Record<CheckId, number>> = Object.freeze({
  C1: 0,
  C2: 1,
  C3: 2,
  C4: 3,
  U: 4,
});

interface Context {
  readonly key: Uint8Array | undefined;
  readonly limits: ScanLimits;
  readonly collector: Collector;
  /** Bytes the call may still scan. */
  remaining: number;
}

class Collector {
  readonly #max: number;
  readonly #items: Finding[] = [];
  #truncated = false;

  constructor(max: number) {
    this.#max = max;
  }

  get room(): number {
    return this.#max - this.#items.length;
  }

  get full(): boolean {
    return this.#items.length >= this.#max;
  }

  add(check: CheckId, path: string | null, line: number, offset: number, length: number): void {
    if (this.full) {
      this.#truncated = true;
      return;
    }
    this.#items.push(Object.freeze({ check, path, line, offset, length }));
  }

  truncate(): void {
    this.#truncated = true;
  }

  report(): ScanReport {
    const findings = Object.freeze(this.#items.slice());
    return Object.freeze({
      clean: findings.length === 0 && !this.#truncated,
      findings,
      truncated: this.#truncated,
    });
  }
}

function createContext(options: unknown): Context {
  if (options !== undefined && (typeof options !== 'object' || options === null)) {
    throw new TypeError('credential scan: invalid options');
  }
  const key: unknown = (options as ScanOptions | undefined)?.key;
  const limits: unknown = (options as ScanOptions | undefined)?.limits;
  if (key !== undefined && !isUsableKey(key)) {
    throw new RangeError('credential scan: unusable key');
  }
  const resolved = resolveLimits(limits);
  return {
    key,
    limits: resolved,
    collector: new Collector(resolved.maxFindings),
    remaining: resolved.maxTotalBytes,
  };
}

function resolveLimits(limits: unknown): ScanLimits {
  if (limits === undefined) {
    return SCAN_LIMITS;
  }
  if (typeof limits !== 'object' || limits === null) {
    throw new RangeError('credential scan: invalid limit');
  }
  const names = Object.keys(limits);
  if (names.some((name) => !(LIMIT_NAMES as readonly string[]).includes(name))) {
    throw new RangeError('credential scan: invalid limit');
  }
  const resolved: Record<keyof ScanLimits, number> = { ...SCAN_LIMITS };
  for (const name of LIMIT_NAMES) {
    const value: unknown = (limits as Partial<Record<keyof ScanLimits, unknown>>)[name];
    if (value === undefined) {
      continue;
    }
    if (
      !Number.isSafeInteger(value) ||
      (value as number) < 1 ||
      (value as number) > SCAN_LIMITS[name]
    ) {
      throw new RangeError('credential scan: invalid limit');
    }
    resolved[name] = value as number;
  }
  return Object.freeze(resolved);
}

function requireLabel(label: unknown): asserts label is string {
  if (!isScanLabel(label)) {
    throw new TypeError('credential scan: invalid label');
  }
}

function requireBytes(bytes: unknown): asserts bytes is Uint8Array {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('credential scan: input must be a Uint8Array');
  }
}

function orderedChecks(checks: readonly CheckId[]): readonly CheckId[] {
  return Object.freeze(CHECK_IDS.filter((check) => checks.includes(check)));
}

// ---------------------------------------------------------------------------
// Input scanning
// ---------------------------------------------------------------------------

/**
 * Scans a label's UTF-8 bytes; records each match with line 0 and returns
 * the label to show in findings (`null` when it matched).
 */
function scanLabel(label: string, context: Context): string | null {
  if (context.collector.full) {
    // Nothing more can be recorded; withhold the label rather than show an
    // unscanned one.
    context.collector.truncate();
    return null;
  }
  const bytes = Buffer.from(label, 'utf8');
  const matches = collectMatches(bytes, 0, bytes.length, context);
  if (matches.length === 0) {
    return label;
  }
  for (const match of matches) {
    context.collector.add(match.check, null, 0, match.offset, match.length);
  }
  return null;
}

function scanInput(
  label: string,
  bytes: Uint8Array,
  kind: 'text' | 'diff',
  context: Context,
): void {
  const { collector, limits } = context;
  const shown = scanLabel(label, context);
  if (collector.full) {
    collector.truncate();
    return;
  }
  const limit = kind === 'diff' ? limits.maxDiffBytes : limits.maxInputBytes;
  if (bytes.byteLength > limit || bytes.byteLength > context.remaining) {
    collector.add('U', shown, 0, 0, 0);
    return;
  }
  context.remaining -= bytes.byteLength;
  if (!isText(bytes)) {
    collector.add('U', shown, 0, 0, 0);
    return;
  }
  if (kind === 'diff') {
    scanDiff(bytes, shown, context);
    return;
  }
  const matches = collectMatches(bytes, 0, bytes.length, context);
  const lines = { line: 1, position: 0 };
  for (const match of matches) {
    collector.add(
      match.check,
      shown,
      lineOf(bytes, match.offset, lines),
      match.offset,
      match.length,
    );
  }
}

/** Advances a forward-only line cursor to `offset` and returns its 1-based line. */
function lineOf(
  bytes: Uint8Array,
  offset: number,
  cursor: { line: number; position: number },
): number {
  for (;;) {
    const newline = bytes.indexOf(LF, cursor.position);
    if (newline === -1 || newline >= offset) {
      return cursor.line;
    }
    cursor.line++;
    cursor.position = newline + 1;
  }
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** No NUL byte, and strict UTF-8. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.indexOf(0) !== -1) {
    return false;
  }
  try {
    STRICT_UTF8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

const LF = 0x0a;
const SPACE = 0x20;
const PLUS = 0x2b;
const MINUS = 0x2d;
const AT = 0x40;
const COMMA = 0x2c;
const BACKSLASH = 0x5c;

function scanDiff(bytes: Uint8Array, shown: string | null, context: Context): void {
  const { collector } = context;
  const end = bytes.length;
  let position = 0;
  let line = 0;
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  let parsable = true;
  while (parsable && position < end) {
    if (collector.full) {
      collector.truncate();
      return;
    }
    const newline = bytes.indexOf(LF, position);
    const stop = newline === -1 ? end : newline;
    line++;
    const first = stop > position ? (bytes[position] ?? -1) : -1;
    if (inHunk) {
      if (first === PLUS && newLeft > 0) {
        newLeft--;
        addLineMatches(bytes, position + 1, stop, line, shown, context);
      } else if (first === MINUS && oldLeft > 0) {
        oldLeft--;
      } else if ((first === SPACE || first === -1) && oldLeft > 0 && newLeft > 0) {
        oldLeft--;
        newLeft--;
      } else if (first !== BACKSLASH) {
        parsable = false;
      }
      inHunk = oldLeft > 0 || newLeft > 0;
    } else if (first === AT) {
      const counts = parseHunkHeader(bytes, position, stop);
      if (counts === undefined) {
        parsable = false;
      } else {
        oldLeft = counts.old;
        newLeft = counts.new;
        inHunk = oldLeft > 0 || newLeft > 0;
      }
    } else if (first === PLUS) {
      if (!startsWith(bytes, position, stop, FILE_HEADER)) {
        addLineMatches(bytes, position + 1, stop, line, shown, context);
      }
    } else if (startsWith(bytes, position, stop, BINARY_PATCH)) {
      parsable = false;
    }
    position = stop + 1;
  }
  if (!parsable || inHunk) {
    collector.add('U', shown, 0, 0, 0);
  }
}

function addLineMatches(
  bytes: Uint8Array,
  start: number,
  end: number,
  line: number,
  shown: string | null,
  context: Context,
): void {
  for (const match of collectMatches(bytes, start, end, context)) {
    context.collector.add(match.check, shown, line, match.offset, match.length);
  }
}

const HUNK_OPEN = ascii('@@ -');
const HUNK_NEW = ascii(' +');
const HUNK_CLOSE = ascii(' @@');
const FILE_HEADER = ascii('+++');
const BINARY_PATCH = ascii('GIT binary patch');
const MAX_COUNT_DIGITS = 9;

/** Parses `@@ -a[,b] +c[,d] @@...` into the old and new line counts. */
function parseHunkHeader(
  bytes: Uint8Array,
  start: number,
  end: number,
): { readonly old: number; readonly new: number } | undefined {
  if (!startsWith(bytes, start, end, HUNK_OPEN)) {
    return undefined;
  }
  const old = parseRange(bytes, start + HUNK_OPEN.length, end);
  if (old === undefined || !startsWith(bytes, old.next, end, HUNK_NEW)) {
    return undefined;
  }
  const added = parseRange(bytes, old.next + HUNK_NEW.length, end);
  if (added === undefined || !startsWith(bytes, added.next, end, HUNK_CLOSE)) {
    return undefined;
  }
  return { old: old.count, new: added.count };
}

/** `start[,count]`; the count defaults to 1. */
function parseRange(
  bytes: Uint8Array,
  at: number,
  end: number,
): { readonly count: number; readonly next: number } | undefined {
  const first = parseNumber(bytes, at, end);
  if (first === undefined) {
    return undefined;
  }
  if (first.next >= end || bytes[first.next] !== COMMA) {
    return { count: 1, next: first.next };
  }
  const second = parseNumber(bytes, first.next + 1, end);
  return second === undefined ? undefined : { count: second.value, next: second.next };
}

function parseNumber(
  bytes: Uint8Array,
  at: number,
  end: number,
): { readonly value: number; readonly next: number } | undefined {
  let value = 0;
  let next = at;
  while (next < end && next - at < MAX_COUNT_DIGITS + 1) {
    const byte = bytes[next] ?? -1;
    if (byte < 0x30 || byte > 0x39) {
      break;
    }
    value = value * 10 + (byte - 0x30);
    next++;
  }
  const digits = next - at;
  return digits === 0 || digits > MAX_COUNT_DIGITS ? undefined : { value, next };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

interface RawMatch {
  readonly check: ContentCheck;
  readonly offset: number;
  readonly length: number;
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

function byteClass(...ranges: readonly (readonly [number, number])[]): Uint8Array {
  const table = new Uint8Array(256);
  for (const [from, to] of ranges) {
    table.fill(1, from, to + 1);
  }
  return table;
}

const DIGIT_RANGE = [0x30, 0x39] as const;
const UPPER_RANGE = [0x41, 0x5a] as const;
const LOWER_RANGE = [0x61, 0x7a] as const;
const UNDERSCORE_RANGE = [0x5f, 0x5f] as const;
const DASH_RANGE = [0x2d, 0x2d] as const;
const SPACE_RANGE = [0x20, 0x20] as const;

/** `[A-Za-z0-9_-]`: the `C2` body and the boundary rule. */
const WORD = byteClass(DIGIT_RANGE, UPPER_RANGE, LOWER_RANGE, UNDERSCORE_RANGE, DASH_RANGE);
/** `[A-Za-z0-9]`: the classic GitHub token body. */
const ALNUM = byteClass(DIGIT_RANGE, UPPER_RANGE, LOWER_RANGE);
/** `[A-Za-z0-9_]`: the fine-grained GitHub token body. */
const PAT_BODY = byteClass(DIGIT_RANGE, UPPER_RANGE, LOWER_RANGE, UNDERSCORE_RANGE);
/** `[A-Z0-9 ]`: a PEM label. */
const PEM_LABEL = byteClass(DIGIT_RANGE, UPPER_RANGE, SPACE_RANGE);

const OPENAI_PREFIX = ascii('sk-');
const GITHUB_PREFIXES = GITHUB_TOKEN_PREFIXES.map((prefix) => ({
  bytes: ascii(prefix),
  body: prefix === 'github_pat_' ? PAT_BODY : ALNUM,
}));
const PEM_BEGIN = ascii('-----BEGIN ');
const PEM_KEY = ascii('PRIVATE KEY');
const PEM_DASHES = ascii('-----');

const LOWER_S = 0x73;
const LOWER_G = 0x67;

function startsWith(bytes: Uint8Array, at: number, end: number, pattern: Uint8Array): boolean {
  if (at < 0 || at + pattern.length > end) {
    return false;
  }
  for (let k = 0; k < pattern.length; k++) {
    if (bytes[at + k] !== pattern[k]) {
      return false;
    }
  }
  return true;
}

function runEnd(bytes: Uint8Array, from: number, end: number, table: Uint8Array): number {
  let at = from;
  while (at < end && table[bytes[at] ?? 256] === 1) {
    at++;
  }
  return at;
}

function atBoundary(bytes: Uint8Array, start: number, at: number): boolean {
  return at === start || WORD[bytes[at - 1] ?? 256] !== 1;
}

function matchOpenAiShape(bytes: Uint8Array, start: number, end: number, at: number): number {
  if (!startsWith(bytes, at, end, OPENAI_PREFIX) || !atBoundary(bytes, start, at)) {
    return 0;
  }
  const bodyStart = at + OPENAI_PREFIX.length;
  const stop = runEnd(bytes, bodyStart, end, WORD);
  return stop - bodyStart >= MIN_TOKEN_BODY_BYTES ? stop - at : 0;
}

function matchGithubShape(bytes: Uint8Array, start: number, end: number, at: number): number {
  if (!atBoundary(bytes, start, at)) {
    return 0;
  }
  for (const prefix of GITHUB_PREFIXES) {
    if (startsWith(bytes, at, end, prefix.bytes)) {
      const bodyStart = at + prefix.bytes.length;
      const stop = runEnd(bytes, bodyStart, end, prefix.body);
      return stop - bodyStart >= MIN_TOKEN_BODY_BYTES ? stop - at : 0;
    }
  }
  return 0;
}

function matchPemShape(bytes: Uint8Array, end: number, at: number): number {
  if (!startsWith(bytes, at, end, PEM_BEGIN)) {
    return 0;
  }
  const labelStart = at + PEM_BEGIN.length;
  const stop = runEnd(bytes, labelStart, end, PEM_LABEL);
  if (
    stop - labelStart < PEM_KEY.length ||
    !startsWith(bytes, stop - PEM_KEY.length, end, PEM_KEY) ||
    !startsWith(bytes, stop, end, PEM_DASHES)
  ) {
    return 0;
  }
  return stop + PEM_DASHES.length - at;
}

/**
 * `C2`-`C4` over `[start, end)`, in offset order, stopping after `max`
 * matches. Each check keeps its own resume position, so its matches never
 * overlap while matches of different checks can. Linear: every rejected
 * candidate costs a bounded amount, and every accepted one moves that check
 * past its match. A `C4` label run contains no `-`, so no later `C4`
 * candidate rescans it.
 */
function matchShapes(
  bytes: Uint8Array,
  start: number,
  end: number,
  max: number,
  out: RawMatch[],
): void {
  let nextOpenAi = start;
  let nextGithub = start;
  let nextPem = start;
  for (let at = start; at < end && out.length < max; at++) {
    const byte = bytes[at];
    if (byte === LOWER_S && at >= nextOpenAi) {
      const length = matchOpenAiShape(bytes, start, end, at);
      if (length > 0) {
        out.push({ check: 'C2', offset: at, length });
        nextOpenAi = at + length;
      }
    } else if (byte === LOWER_G && at >= nextGithub) {
      const length = matchGithubShape(bytes, start, end, at);
      if (length > 0) {
        out.push({ check: 'C3', offset: at, length });
        nextGithub = at + length;
      }
    } else if (byte === MINUS && at >= nextPem) {
      const length = matchPemShape(bytes, end, at);
      if (length > 0) {
        out.push({ check: 'C4', offset: at, length });
        nextPem = at + length;
      }
    }
  }
}

/** Non-overlapping exact matches of `key` in `[start, end)`, at most `max`. */
function matchKey(
  bytes: Uint8Array,
  start: number,
  end: number,
  key: Uint8Array,
  max: number,
  out: RawMatch[],
): void {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start);
  let from = 0;
  while (out.length < max) {
    const found = view.indexOf(key, from);
    if (found === -1) {
      return;
    }
    out.push({ check: 'C1', offset: start + found, length: key.byteLength });
    from = found + key.byteLength;
  }
}

/**
 * Every check over `[start, end)`, sorted by offset then check order, cut to
 * the collector's room. Each check list stops one past the room, so a cut is
 * seen and marks the report truncated.
 */
function collectMatches(
  bytes: Uint8Array,
  start: number,
  end: number,
  context: Context,
): readonly RawMatch[] {
  const room = context.collector.room;
  if (room <= 0 || start >= end) {
    return [];
  }
  const keyMatches: RawMatch[] = [];
  if (context.key !== undefined) {
    matchKey(bytes, start, end, context.key, room + 1, keyMatches);
  }
  const shapeMatches: RawMatch[] = [];
  matchShapes(bytes, start, end, room + 1, shapeMatches);
  const all = keyMatches
    .concat(shapeMatches)
    .sort((a, b) => a.offset - b.offset || CHECK_RANK[a.check] - CHECK_RANK[b.check]);
  if (all.length > room) {
    context.collector.truncate();
    return all.slice(0, room);
  }
  return all;
}
