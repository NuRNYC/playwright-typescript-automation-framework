/**
 * Task-note parser and validator (ADR-0014, Phase 1, first offline slice).
 *
 * Pure: takes the note's bytes in memory and returns a typed result. It never
 * opens files, reads the environment, calls Git or writes anything. The file
 * checks of ADR-0014 section 12 (path form, no symlink, link count, vault
 * folder) belong to the caller and arrive in a later slice.
 *
 * The result keeps three things separate:
 * - **validity**: whether every rule below holds;
 * - **human status**: `draft` or `ready`, as the human set it;
 * - **declared path scope**: `plan-only` for `allowed_paths: []`, otherwise
 *   `paths-declared`. Declaring paths grants no approval of any kind.
 *
 * Frontmatter is a strict YAML subset (ADR-0014 section 2), parsed here with
 * no dependency: `key: value` lines with plain, single-quoted or
 * double-quoted scalars, the empty list `[]`, and block lists of `- item`.
 * Anything else (comments, tabs, anchors, other flow collections, block
 * scalars, escapes, duplicate or unknown keys) is rejected.
 *
 * Diagnostics carry a fixed code and a location (line number, field name,
 * list index or required section name) and never any text from the note.
 */

/** Largest note accepted, in bytes. */
export const MAX_NOTE_BYTES = 64 * 1024;

/** The only accepted value of `repository`. */
export const REPOSITORY_NAME = 'playwright-typescript-automation-framework';

/** Longest `task_id`, so `feat/orch-<task_id>` stays a short branch name. */
export const MAX_TASK_ID_LENGTH = 48;

export const FIELD_NAMES = [
  'task_id',
  'status',
  'repository',
  'base_branch',
  'risk',
  'allowed_paths',
  'max_repair_rounds',
] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

export const SECTION_NAMES = [
  'Objective',
  'Background',
  'Acceptance criteria',
  'Constraints',
  'Human decisions',
] as const;
export type SectionName = (typeof SECTION_NAMES)[number];

export const HUMAN_STATUSES = ['draft', 'ready'] as const;
export type HumanStatus = (typeof HUMAN_STATUSES)[number];

export const RISKS = ['normal', 'high'] as const;
export type Risk = (typeof RISKS)[number];

export type PathScope = 'plan-only' | 'paths-declared';

/**
 * Protected paths of ADR-0014 section 9. A literal `allowed_paths` entry that
 * names one of them in a `risk: normal` note gets a warning: only a
 * `risk: high` task may change a protected file.
 */
export const PROTECTED_EXACT = [
  'package.json',
  'package-lock.json',
  'CLAUDE.md',
  'eslint.config.mjs',
  'tsconfig.json',
  '.gitignore',
  '.npmrc',
] as const;
export const PROTECTED_PREFIXES = [
  '.github/',
  '.claude/',
  'docs/adr/',
  'playwright/.auth/',
] as const;
/** `.env*`: any root-level name starting with `.env`. */
export const PROTECTED_ROOT_NAME_PREFIX = '.env';

/** Body text of the existing task template, per section (placeholder warning). */
export const TEMPLATE_PLACEHOLDERS: Readonly<Record<SectionName, string>> = {
  Objective: 'What outcome do you want?',
  Background: 'Relevant project context, decisions, or links.',
  'Acceptance criteria':
    '- [ ] Observable condition that must be true\n- [ ] Required validation evidence',
  Constraints: 'What must not change? Include scope limits and prohibited actions.',
  'Human decisions': 'Questions the workflow must pause and ask you about.',
};

export const DIAGNOSTIC_CODES = [
  // file
  'too-large',
  'invalid-utf8',
  'byte-order-mark',
  'nul-byte',
  'mixed-line-endings',
  // frontmatter structure
  'missing-frontmatter',
  'unclosed-frontmatter',
  'tab-character',
  'comment',
  'malformed-line',
  'unknown-key',
  'duplicate-key',
  'missing-key',
  'missing-value',
  'unsupported-syntax',
  'inconsistent-indentation',
  'wrong-type',
  // field values
  'empty',
  'invalid-format',
  'too-long',
  'not-human-status',
  'repository-mismatch',
  'invalid-risk',
  'not-integer',
  'out-of-range',
  // allowed_paths entries
  'absolute-path',
  'home-path',
  'dot-segment',
  'empty-segment',
  'backslash',
  'control-character',
  'not-nfc',
  'invalid-wildcard',
  'unsupported-glob',
  'protected-literal-needs-high-risk',
  // sections
  'missing-section',
  'duplicate-section',
  'wrong-heading-level',
  'empty-section',
  'placeholder-text',
  'unclosed-code-fence',
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export type Severity = 'error' | 'warning';

export type Location =
  | { readonly kind: 'file' }
  | { readonly kind: 'line'; readonly line: number }
  | {
      readonly kind: 'field';
      readonly field: FieldName;
      readonly line?: number;
      readonly index?: number;
    }
  | { readonly kind: 'section'; readonly section: SectionName; readonly line?: number };

export interface Diagnostic {
  readonly severity: Severity;
  readonly code: DiagnosticCode;
  readonly location: Location;
}

export interface TaskNote {
  readonly taskId: string;
  readonly status: HumanStatus;
  readonly repository: string;
  readonly baseBranch: string;
  readonly risk: Risk;
  readonly allowedPaths: readonly string[];
  readonly maxRepairRounds: 0 | 1 | 2;
  /** Body of each required section, LF line endings, trimmed. */
  readonly sections: Readonly<Record<SectionName, string>>;
  /**
   * The complete Markdown body after the closing `---` line, byte for byte
   * except that line endings are normalised to LF. Includes extra sections
   * and all surrounding whitespace.
   */
  readonly body: string;
}

export type TaskNoteResult =
  | {
      readonly valid: true;
      readonly status: HumanStatus;
      readonly pathScope: PathScope;
      readonly note: TaskNote;
      /** Warnings only. */
      readonly diagnostics: readonly Diagnostic[];
    }
  | {
      readonly valid: false;
      /** At least one error, plus any warnings. */
      readonly diagnostics: readonly Diagnostic[];
    };

type FieldValue =
  | { readonly type: 'scalar'; readonly value: string; readonly line: number }
  | {
      readonly type: 'list';
      readonly items: readonly { readonly value: string; readonly line: number }[];
      readonly line: number;
    };

const FIELD_SET: ReadonlySet<string> = new Set(FIELD_NAMES);

/**
 * Validates a task note given as bytes. Never mutates `bytes`.
 */
export function validateTaskNote(bytes: Uint8Array): TaskNoteResult {
  const diagnostics: Diagnostic[] = [];
  const fail = (): TaskNoteResult => ({ valid: false, diagnostics });

  const text = decode(bytes, diagnostics);
  if (text === undefined) {
    return fail();
  }
  const lines = text.split('\n');

  if (lines[0] !== '---') {
    diagnostics.push(error('missing-frontmatter', { kind: 'line', line: 1 }));
    return fail();
  }
  const closing = lines.indexOf('---', 1);
  if (closing === -1) {
    diagnostics.push(error('unclosed-frontmatter', { kind: 'line', line: 1 }));
    return fail();
  }

  const fields = parseFrontmatter(lines.slice(1, closing), 2, diagnostics);
  const values = validateFields(fields, diagnostics);
  const sections = parseSections(lines, closing + 1, diagnostics);

  if (diagnostics.some((d) => d.severity === 'error') || !values || !sections) {
    return fail();
  }
  const body = lines.slice(closing + 1).join('\n');
  const note: TaskNote = { ...values, sections, body };
  return {
    valid: true,
    status: note.status,
    pathScope: note.allowedPaths.length === 0 ? 'plan-only' : 'paths-declared',
    note,
    diagnostics,
  };
}

/** Fixed, input-free description of one diagnostic. */
export function renderDiagnostic(d: Diagnostic): string {
  return `${d.severity} ${renderLocation(d.location)}: ${d.code}`;
}

function renderLocation(location: Location): string {
  switch (location.kind) {
    case 'file':
      return 'file';
    case 'line':
      return `line ${String(location.line)}`;
    case 'field': {
      const index = location.index === undefined ? '' : `[${String(location.index)}]`;
      const line = location.line === undefined ? '' : ` (line ${String(location.line)})`;
      return `${location.field}${index}${line}`;
    }
    case 'section': {
      const line = location.line === undefined ? '' : ` (line ${String(location.line)})`;
      return `section "${location.section}"${line}`;
    }
  }
}

function error(code: DiagnosticCode, location: Location): Diagnostic {
  return { severity: 'error', code, location };
}

function warning(code: DiagnosticCode, location: Location): Diagnostic {
  return { severity: 'warning', code, location };
}

// ---------------------------------------------------------------------------
// Bytes to text
// ---------------------------------------------------------------------------

function decode(bytes: Uint8Array, diagnostics: Diagnostic[]): string | undefined {
  const file: Location = { kind: 'file' };
  if (bytes.length > MAX_NOTE_BYTES) {
    diagnostics.push(error('too-large', file));
    return undefined;
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    diagnostics.push(error('byte-order-mark', file));
    return undefined;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    diagnostics.push(error('invalid-utf8', file));
    return undefined;
  }
  if (text.includes('\0')) {
    diagnostics.push(error('nul-byte', file));
    return undefined;
  }
  if (text.includes('\r')) {
    const crlf = (text.match(/\r\n/g) ?? []).length;
    const cr = (text.match(/\r/g) ?? []).length;
    const lf = (text.match(/\n/g) ?? []).length;
    if (crlf !== cr || crlf !== lf) {
      diagnostics.push(error('mixed-line-endings', file));
      return undefined;
    }
    text = text.replace(/\r\n/g, '\n');
  }
  return text;
}

// ---------------------------------------------------------------------------
// Frontmatter subset
// ---------------------------------------------------------------------------

const KEY_LINE = /^([A-Za-z0-9_-]+):(?:[ ](.*))?$/;
const LIST_ITEM = /^( *)- (.*)$/;

function parseFrontmatter(
  lines: readonly string[],
  firstLine: number,
  diagnostics: Diagnostic[],
): Map<FieldName, FieldValue> {
  const fields = new Map<FieldName, FieldValue>();
  const seen = new Set<string>();
  let openList:
    | {
        field: FieldName | undefined;
        items: { value: string; line: number }[];
        line: number;
        /** Indentation of the first `- ` marker; every later item must match. */
        indent: number | undefined;
      }
    | undefined;

  const closeList = (): void => {
    if (openList === undefined) {
      return;
    }
    if (openList.field !== undefined) {
      if (openList.items.length === 0) {
        diagnostics.push(
          error('missing-value', { kind: 'field', field: openList.field, line: openList.line }),
        );
      } else {
        fields.set(openList.field, { type: 'list', items: openList.items, line: openList.line });
      }
    }
    openList = undefined;
  };

  lines.forEach((raw, offset) => {
    const line = firstLine + offset;
    const at: Location = { kind: 'line', line };
    if (raw.includes('\t')) {
      diagnostics.push(error('tab-character', at));
      return;
    }
    if (raw.trim() === '') {
      return;
    }
    if (raw.trimStart().startsWith('#')) {
      diagnostics.push(error('comment', at));
      return;
    }

    const item = LIST_ITEM.exec(raw);
    if (item && openList !== undefined) {
      const indent = (item[1] ?? '').length;
      if (openList.indent === undefined) {
        openList.indent = indent;
      } else if (indent !== openList.indent) {
        if (openList.field !== undefined) {
          diagnostics.push(
            error('inconsistent-indentation', { kind: 'field', field: openList.field, line }),
          );
        }
        return;
      }
      const parsed = parseScalar(item[2] ?? '');
      if (parsed.ok) {
        openList.items.push({ value: parsed.value, line });
      } else if (openList.field !== undefined) {
        diagnostics.push(error(parsed.code, { kind: 'field', field: openList.field, line }));
      }
      return;
    }

    closeList();
    const match = KEY_LINE.exec(raw);
    if (!match) {
      diagnostics.push(error('malformed-line', at));
      return;
    }
    const key = match[1] ?? '';
    // Separator spaces after `key:` are not part of the value.
    const rest = (match[2] ?? '').replace(/^ +| +$/g, '');
    if (!FIELD_SET.has(key)) {
      diagnostics.push(error('unknown-key', at));
      // Swallow any list items under the unknown key.
      openList = rest === '' ? { field: undefined, items: [], line, indent: undefined } : undefined;
      return;
    }
    const field = key as FieldName;
    if (seen.has(key)) {
      diagnostics.push(error('duplicate-key', { kind: 'field', field, line }));
      fields.delete(field);
      openList = rest === '' ? { field: undefined, items: [], line, indent: undefined } : undefined;
      return;
    }
    seen.add(key);

    if (rest === '') {
      openList = { field, items: [], line, indent: undefined };
      return;
    }
    if (rest === '[]') {
      fields.set(field, { type: 'list', items: [], line });
      return;
    }
    const parsed = parseScalar(rest);
    if (!parsed.ok) {
      diagnostics.push(error(parsed.code, { kind: 'field', field, line }));
      return;
    }
    fields.set(field, { type: 'scalar', value: parsed.value, line });
  });
  closeList();

  // A key seen twice is never used, even though its first value parsed.
  for (const d of diagnostics) {
    if (d.code === 'duplicate-key' && d.location.kind === 'field') {
      fields.delete(d.location.field);
    }
  }
  return fields;
}

type ScalarResult =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly code: DiagnosticCode };

/**
 * Plain, single-quoted or double-quoted scalar on one line; no escapes.
 * Leading separator spaces and trailing spaces are not part of the value;
 * spaces inside quotes are kept.
 */
function parseScalar(raw: string): ScalarResult {
  const value = raw.replace(/^ +| +$/g, '');
  if (value === '') {
    return { ok: false, code: 'missing-value' };
  }
  const first = value[0] ?? '';
  if (first === '"' || first === "'") {
    if (value.length < 2 || !value.endsWith(first)) {
      return { ok: false, code: 'unsupported-syntax' };
    }
    const inner = value.slice(1, -1);
    if (inner.includes(first) || (first === '"' && inner.includes('\\'))) {
      return { ok: false, code: 'unsupported-syntax' };
    }
    return { ok: true, value: inner };
  }
  // Indicators that would start a flow collection, anchor, alias, tag, block
  // scalar, directive, mapping key or reserved token in YAML.
  if ('[]{}&*!|>%@`,#?:'.includes(first) || value === '-' || value.startsWith('- ')) {
    return { ok: false, code: 'unsupported-syntax' };
  }
  if (value.includes(': ') || value.includes(' #') || value.endsWith(':')) {
    return { ok: false, code: 'unsupported-syntax' };
  }
  return { ok: true, value };
}

// ---------------------------------------------------------------------------
// Field rules (ADR-0014 sections 2 and 9)
// ---------------------------------------------------------------------------

const TASK_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const CANONICAL_INTEGER = /^(?:0|[1-9][0-9]*)$/;

type FieldValues = Omit<TaskNote, 'sections' | 'body'>;

function validateFields(
  fields: Map<FieldName, FieldValue>,
  diagnostics: Diagnostic[],
): FieldValues | undefined {
  const errorsBefore = countErrors(diagnostics);
  const scalar = (field: FieldName): { value: string; line: number } | undefined => {
    const entry = fields.get(field);
    if (entry === undefined) {
      if (!hasFieldDiagnostic(diagnostics, field)) {
        diagnostics.push(error('missing-key', { kind: 'field', field }));
      }
      return undefined;
    }
    if (entry.type !== 'scalar') {
      diagnostics.push(error('wrong-type', { kind: 'field', field, line: entry.line }));
      return undefined;
    }
    return entry;
  };

  const taskId = scalar('task_id');
  if (taskId) {
    const at: Location = { kind: 'field', field: 'task_id', line: taskId.line };
    if (taskId.value === '') {
      diagnostics.push(error('empty', at));
    } else if (taskId.value.length > MAX_TASK_ID_LENGTH) {
      diagnostics.push(error('too-long', at));
    } else if (!TASK_ID.test(taskId.value)) {
      diagnostics.push(error('invalid-format', at));
    }
  }

  const status = scalar('status');
  if (status && !isOneOf(HUMAN_STATUSES, status.value)) {
    diagnostics.push(
      error('not-human-status', { kind: 'field', field: 'status', line: status.line }),
    );
  }

  const repository = scalar('repository');
  if (repository && repository.value !== REPOSITORY_NAME) {
    diagnostics.push(
      error(repository.value === '' ? 'empty' : 'repository-mismatch', {
        kind: 'field',
        field: 'repository',
        line: repository.line,
      }),
    );
  }

  const baseBranch = scalar('base_branch');
  if (baseBranch) {
    const at: Location = { kind: 'field', field: 'base_branch', line: baseBranch.line };
    if (baseBranch.value === '') {
      diagnostics.push(error('empty', at));
    } else if (!isValidBranchName(baseBranch.value)) {
      diagnostics.push(error('invalid-format', at));
    }
  }

  const risk = scalar('risk');
  if (risk && !isOneOf(RISKS, risk.value)) {
    diagnostics.push(error('invalid-risk', { kind: 'field', field: 'risk', line: risk.line }));
  }

  const rounds = scalar('max_repair_rounds');
  let maxRepairRounds: 0 | 1 | 2 | undefined;
  if (rounds) {
    const at: Location = { kind: 'field', field: 'max_repair_rounds', line: rounds.line };
    if (!CANONICAL_INTEGER.test(rounds.value)) {
      diagnostics.push(error('not-integer', at));
    } else {
      const n = Number(rounds.value);
      if (n === 0 || n === 1 || n === 2) {
        maxRepairRounds = n;
      } else {
        diagnostics.push(error('out-of-range', at));
      }
    }
  }

  const allowed = fields.get('allowed_paths');
  let allowedPaths: string[] | undefined;
  if (allowed === undefined) {
    if (!hasFieldDiagnostic(diagnostics, 'allowed_paths')) {
      diagnostics.push(error('missing-key', { kind: 'field', field: 'allowed_paths' }));
    }
  } else if (allowed.type !== 'list') {
    diagnostics.push(
      error('wrong-type', { kind: 'field', field: 'allowed_paths', line: allowed.line }),
    );
  } else {
    allowedPaths = allowed.items.map((item) => item.value);
    const isNormalRisk = risk?.value === 'normal';
    allowed.items.forEach((item, index) => {
      const at: Location = { kind: 'field', field: 'allowed_paths', index, line: item.line };
      const problem = patternProblem(item.value);
      if (problem !== undefined) {
        diagnostics.push(error(problem, at));
      } else if (isNormalRisk && isProtectedLiteral(item.value)) {
        diagnostics.push(warning('protected-literal-needs-high-risk', at));
      }
    });
  }

  if (
    countErrors(diagnostics) > errorsBefore ||
    !taskId ||
    !status ||
    !repository ||
    !baseBranch ||
    !risk ||
    maxRepairRounds === undefined ||
    allowedPaths === undefined
  ) {
    return undefined;
  }
  return {
    taskId: taskId.value,
    status: status.value as HumanStatus,
    repository: repository.value,
    baseBranch: baseBranch.value,
    risk: risk.value as Risk,
    allowedPaths,
    maxRepairRounds,
  };
}

function countErrors(diagnostics: readonly Diagnostic[]): number {
  return diagnostics.filter((d) => d.severity === 'error').length;
}

function hasFieldDiagnostic(diagnostics: readonly Diagnostic[], field: FieldName): boolean {
  return diagnostics.some((d) => d.location.kind === 'field' && d.location.field === field);
}

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

/**
 * Offline branch-name check, a strict subset of `git check-ref-format`:
 * ASCII letters, digits, `.`, `_`, `-` and `/`; segments separated by single
 * `/`; no segment empty, starting with `.` or `-`, or ending with `.` or
 * `.lock`; no `..` anywhere; and not the reserved name `HEAD`.
 */
export function isValidBranchName(name: string): boolean {
  if (name === 'HEAD' || !/^[A-Za-z0-9._/-]+$/.test(name) || name.includes('..')) {
    return false;
  }
  return name
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        !segment.startsWith('.') &&
        !segment.startsWith('-') &&
        !segment.endsWith('.') &&
        !segment.endsWith('.lock'),
    );
}

/** First rule an `allowed_paths` entry breaks (ADR-0014 section 9), if any. */
export function patternProblem(pattern: string): DiagnosticCode | undefined {
  if (pattern === '') {
    return 'empty';
  }
  if (hasControlCharacter(pattern)) {
    return 'control-character';
  }
  if (pattern.normalize('NFC') !== pattern) {
    return 'not-nfc';
  }
  if (pattern.startsWith('/')) {
    return 'absolute-path';
  }
  if (pattern.startsWith('~')) {
    return 'home-path';
  }
  if (pattern.includes('\\')) {
    return 'backslash';
  }
  if (/[[\]{}?]/.test(pattern) || pattern.startsWith('!') || /[?*+@!]\(/.test(pattern)) {
    return 'unsupported-glob';
  }
  for (const segment of pattern.split('/')) {
    if (segment === '') {
      return 'empty-segment';
    }
    if (segment === '.' || segment === '..') {
      return 'dot-segment';
    }
    if (segment.includes('**') && segment !== '**') {
      return 'invalid-wildcard';
    }
  }
  return undefined;
}

/** C0 controls, DEL and C1 controls. */
function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** A literal (wildcard-free) entry naming a protected path. */
export function isProtectedLiteral(pattern: string): boolean {
  if (pattern.includes('*')) {
    return false;
  }
  if ((PROTECTED_EXACT as readonly string[]).includes(pattern)) {
    return true;
  }
  if (PROTECTED_PREFIXES.some((prefix) => pattern.startsWith(prefix))) {
    return true;
  }
  return !pattern.includes('/') && pattern.startsWith(PROTECTED_ROOT_NAME_PREFIX);
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ ]+(.*?))?(?:[ ]+#+)?[ ]*$/;

function parseSections(
  lines: readonly string[],
  start: number,
  diagnostics: Diagnostic[],
): Record<SectionName, string> | undefined {
  interface Heading {
    readonly level: number;
    readonly text: string;
    readonly index: number;
  }
  const headings: Heading[] = [];
  let fence: { char: string; length: number; line: number } | undefined;

  for (let index = start; index < lines.length; index++) {
    const raw = lines[index] ?? '';
    const fenceMatch = FENCE.exec(raw);
    if (fence !== undefined) {
      const marker = fenceMatch?.[1];
      if (
        marker !== undefined &&
        marker[0] === fence.char &&
        marker.length >= fence.length &&
        raw.trim() === marker
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? '';
      fence = { char: marker[0] ?? '`', length: marker.length, line: index + 1 };
      continue;
    }
    const heading = ATX_HEADING.exec(raw);
    if (heading) {
      headings.push({ level: (heading[1] ?? '').length, text: (heading[2] ?? '').trim(), index });
    }
  }
  if (fence !== undefined) {
    diagnostics.push(error('unclosed-code-fence', { kind: 'line', line: fence.line }));
  }

  const result: Partial<Record<SectionName, string>> = {};
  let ok = fence === undefined;
  for (const name of SECTION_NAMES) {
    const matches = headings.filter((h) => h.text === name);
    const levelOne = matches.filter((h) => h.level === 1);
    if (levelOne.length === 0) {
      ok = false;
      const misplaced = matches[0];
      diagnostics.push(
        misplaced === undefined
          ? error('missing-section', { kind: 'section', section: name })
          : error('wrong-heading-level', {
              kind: 'section',
              section: name,
              line: misplaced.index + 1,
            }),
      );
      continue;
    }
    if (levelOne.length > 1) {
      ok = false;
      const second = levelOne[1];
      diagnostics.push(
        error('duplicate-section', {
          kind: 'section',
          section: name,
          line: (second?.index ?? 0) + 1,
        }),
      );
      continue;
    }
    const heading = levelOne[0];
    if (heading === undefined) {
      continue;
    }
    const next = headings.find((h) => h.index > heading.index && h.level === 1);
    const body = lines
      .slice(heading.index + 1, next === undefined ? lines.length : next.index)
      .join('\n')
      .trim();
    const at: Location = { kind: 'section', section: name, line: heading.index + 1 };
    if (body === '') {
      ok = false;
      diagnostics.push(error('empty-section', at));
      continue;
    }
    if (collapse(body) === collapse(TEMPLATE_PLACEHOLDERS[name])) {
      diagnostics.push(warning('placeholder-text', at));
    }
    result[name] = body;
  }
  return ok ? (result as Record<SectionName, string>) : undefined;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
