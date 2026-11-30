/**
 * Plan schema v1, offline validation and plan digest (ADR-0014 section 3,
 * Phase 1).
 *
 * `validatePlan` checks an **already-parsed** value against plan schema v1,
 * builds a deep-frozen copy from the values it read (each property is read
 * once, through its descriptor; accessors are rejected and never invoked),
 * and canonicalizes that same copy with `canonicalize`. `plan_digest` is the
 * SHA-256 of exactly those canonical bytes (`document.sha256`); a later
 * persistence slice writes `document.bytes()` to `plan.canonical.json`
 * unchanged.
 *
 * This is validation, not acceptance: it does not parse raw provider text and
 * cannot detect duplicate keys, which `JSON.parse` silently collapses. Raw
 * acceptance, plan-versus-task path checks, approval behaviour for
 * `open_questions` and any provider JSON Schema export are separate slices.
 *
 * Problems carry a fixed code and a location built only from schema field
 * names and array indices (for example `steps[2].detail`; the empty string
 * is the plan object itself). An unknown key is reported at its enclosing
 * location without the key or any value. `unknown-key` and
 * `unsupported-structure` are each reported at most once per object.
 */
import { canonicalize, type CanonicalDocument, type CanonicalJsonValue } from './canonical-json.ts';
import { patternProblem, type DiagnosticCode } from './task-note.ts';

export const PLAN_SCHEMA_VERSION = 1;

/** Largest canonical plan accepted, in UTF-8 bytes. */
export const MAX_PLAN_BYTES = 64 * 1024;

/** Limits in UTF-16 code units (strings) and items (arrays). Frozen. */
export const PLAN_LIMITS = Object.freeze({
  summaryLength: 1000,
  stepsMin: 1,
  stepsMax: 20,
  titleLength: 200,
  detailLength: 4000,
  intendedPathsMax: 100,
  acceptanceChecksMax: 20,
  acceptanceCheckLength: 1000,
  openQuestionsMax: 10,
  openQuestionLength: 1000,
} as const);

/** Frozen. */
export const PLAN_KEYS = Object.freeze([
  'plan_schema_version',
  'summary',
  'steps',
  'intended_paths',
  'behaviour_change',
  'acceptance_checks',
  'open_questions',
] as const);

/** Frozen. */
export const STEP_KEYS = Object.freeze(['title', 'detail'] as const);

export interface PlanStep {
  readonly title: string;
  readonly detail: string;
}

/** A validated plan, with its wire keys. */
export interface Plan {
  readonly plan_schema_version: 1;
  readonly summary: string;
  readonly steps: readonly PlanStep[];
  readonly intended_paths: readonly string[];
  readonly behaviour_change: boolean;
  readonly acceptance_checks: readonly string[];
  readonly open_questions: readonly string[];
}

/** Codes the section 9 syntax check (`patternProblem`) can return. Frozen. */
export const PATH_CODES = Object.freeze([
  'empty',
  'control-character',
  'not-nfc',
  'absolute-path',
  'home-path',
  'backslash',
  'unsupported-glob',
  'empty-segment',
  'dot-segment',
  'invalid-wildcard',
] as const satisfies readonly DiagnosticCode[]);
type PathCode = (typeof PATH_CODES)[number];

function isPathCode(code: DiagnosticCode): code is PathCode {
  return (PATH_CODES as readonly DiagnosticCode[]).includes(code);
}

export type PlanProblemCode =
  | 'wrong-type'
  | 'wrong-value'
  | 'missing-key'
  | 'unknown-key'
  | 'unsupported-structure'
  | 'empty'
  | 'too-long'
  | 'too-few'
  | 'too-many'
  | 'forbidden-character'
  | 'wildcard'
  | 'duplicate-path'
  | 'too-large'
  | PathCode;

export interface PlanProblem {
  readonly code: PlanProblemCode;
  /** Schema field names and array indices only; `''` is the plan itself. */
  readonly at: string;
}

export type PlanResult =
  | { readonly ok: true; readonly plan: Plan; readonly document: CanonicalDocument }
  | { readonly ok: false; readonly problems: readonly PlanProblem[] };

/**
 * Validates an already-parsed value against plan schema v1. Not acceptance of
 * raw provider text (see the module comment).
 */
export function validatePlan(value: unknown): PlanResult {
  const problems: PlanProblem[] = [];
  const report = (code: PlanProblemCode, at: string): undefined => {
    problems.push({ code, at });
    return undefined;
  };

  const fields = readObject(value, '', PLAN_KEYS, report);
  if (fields === undefined) {
    return { ok: false, problems };
  }

  const version = fields.plan_schema_version;
  let planVersion: 1 | undefined;
  if (version !== MISSING) {
    if (typeof version !== 'number') {
      report('wrong-type', 'plan_schema_version');
    } else if (version !== PLAN_SCHEMA_VERSION) {
      report('wrong-value', 'plan_schema_version');
    } else {
      planVersion = PLAN_SCHEMA_VERSION;
    }
  }

  const summary =
    fields.summary === MISSING
      ? undefined
      : readText(fields.summary, 'summary', PLAN_LIMITS.summaryLength, report);

  const steps =
    fields.steps === MISSING
      ? undefined
      : readList(
          fields.steps,
          'steps',
          PLAN_LIMITS.stepsMin,
          PLAN_LIMITS.stepsMax,
          (item, at) => readStep(item, at, report),
          report,
        );

  const intendedPaths =
    fields.intended_paths === MISSING ? undefined : readPaths(fields.intended_paths, report);

  const behaviour = fields.behaviour_change;
  let behaviourChange: boolean | undefined;
  if (behaviour !== MISSING) {
    if (typeof behaviour === 'boolean') {
      behaviourChange = behaviour;
    } else {
      report('wrong-type', 'behaviour_change');
    }
  }

  const acceptanceChecks =
    fields.acceptance_checks === MISSING
      ? undefined
      : readList(
          fields.acceptance_checks,
          'acceptance_checks',
          0,
          PLAN_LIMITS.acceptanceChecksMax,
          (item, at) => readText(item, at, PLAN_LIMITS.acceptanceCheckLength, report),
          report,
        );

  const openQuestions =
    fields.open_questions === MISSING
      ? undefined
      : readList(
          fields.open_questions,
          'open_questions',
          0,
          PLAN_LIMITS.openQuestionsMax,
          (item, at) => readText(item, at, PLAN_LIMITS.openQuestionLength, report),
          report,
        );

  if (
    problems.length > 0 ||
    planVersion === undefined ||
    summary === undefined ||
    steps === undefined ||
    intendedPaths === undefined ||
    behaviourChange === undefined ||
    acceptanceChecks === undefined ||
    openQuestions === undefined
  ) {
    return { ok: false, problems };
  }

  const plan: Plan = Object.freeze({
    plan_schema_version: planVersion,
    summary,
    steps: Object.freeze(steps.map((step) => Object.freeze({ ...step }))),
    intended_paths: Object.freeze([...intendedPaths]),
    behaviour_change: behaviourChange,
    acceptance_checks: Object.freeze([...acceptanceChecks]),
    open_questions: Object.freeze([...openQuestions]),
  });

  const canonical = canonicalize(plan as unknown as CanonicalJsonValue);
  if (!canonical.ok) {
    // Unreachable for a validated plan; kept fail-closed.
    return { ok: false, problems: [{ code: 'unsupported-structure', at: '' }] };
  }
  if (canonical.document.byteLength > MAX_PLAN_BYTES) {
    return { ok: false, problems: [{ code: 'too-large', at: '' }] };
  }
  return { ok: true, plan, document: canonical.document };
}

// ---------------------------------------------------------------------------
// Structure readers: each property is read once, through its descriptor
// ---------------------------------------------------------------------------

type Report = (code: PlanProblemCode, at: string) => undefined;

/** Marks a schema key that the object does not have. */
const MISSING: unique symbol = Symbol('missing');

function child(at: string, key: string): string {
  return at === '' ? key : `${at}.${key}`;
}

/**
 * Reads a plain object with exactly `keys`. Returns the values (or `MISSING`)
 * by schema key, or `undefined` when the value is not a usable object.
 */
function readObject<K extends string>(
  value: unknown,
  at: string,
  keys: readonly K[],
  report: Report,
): Record<K, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return report('wrong-type', at);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if ((proto !== Object.prototype && proto !== null) || hasSymbols(value)) {
    return report('unsupported-structure', at);
  }
  const allowed: ReadonlySet<string> = new Set(keys);
  const out = Object.fromEntries(keys.map((key) => [key, MISSING])) as Record<K, unknown>;
  // Each of these is reported at most once per object, however many
  // properties trigger it.
  let unsupported = false;
  let unknown = false;
  for (const name of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      // Accessor or hidden property: never read.
      if (!unsupported) {
        report('unsupported-structure', at);
        unsupported = true;
      }
      continue;
    }
    if (!allowed.has(name)) {
      if (!unknown) {
        report('unknown-key', at);
        unknown = true;
      }
      continue;
    }
    out[name as K] = descriptor.value as unknown;
  }
  for (const key of keys) {
    if (out[key] === MISSING) {
      report('missing-key', child(at, key));
    }
  }
  return unsupported ? undefined : out;
}

/**
 * Reads an ordinary array (prototype `Array.prototype`, only `length` and
 * element indices, no holes, no accessors) and maps each element with `item`.
 */
function readList<T>(
  value: unknown,
  at: string,
  min: number,
  max: number,
  item: (element: unknown, at: string) => T | undefined,
  report: Report,
): T[] | undefined {
  if (!Array.isArray(value)) {
    return report('wrong-type', at);
  }
  // Count limits first: nothing is enumerated or copied for an array that is
  // too long or too short.
  const length = value.length;
  if (length < min) {
    return report('too-few', at);
  }
  if (length > max) {
    return report('too-many', at);
  }
  if (Object.getPrototypeOf(value) !== Array.prototype || hasSymbols(value)) {
    return report('unsupported-structure', at);
  }
  const names = Object.getOwnPropertyNames(value);
  if (!names.every((name) => name === 'length' || isIndexBelow(name, length))) {
    return report('unsupported-structure', at);
  }
  const elements: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      return report('unsupported-structure', at); // hole, accessor or hidden element
    }
    elements.push(descriptor.value as unknown);
  }
  const out: T[] = [];
  let ok = true;
  elements.forEach((element, i) => {
    const read = item(element, `${at}[${String(i)}]`);
    if (read === undefined) {
      ok = false;
    } else {
      out.push(read);
    }
  });
  return ok ? out : undefined;
}

const INDEX = /^(?:0|[1-9][0-9]*)$/;

function isIndexBelow(name: string, length: number): boolean {
  return INDEX.test(name) && Number(name) < length;
}

function hasSymbols(value: object): boolean {
  return Object.getOwnPropertySymbols(value).length > 0;
}

function readStep(value: unknown, at: string, report: Report): PlanStep | undefined {
  const fields = readObject(value, at, STEP_KEYS, report);
  if (fields === undefined) {
    return undefined;
  }
  const title =
    fields.title === MISSING
      ? undefined
      : readText(fields.title, child(at, 'title'), PLAN_LIMITS.titleLength, report);
  const detail =
    fields.detail === MISSING
      ? undefined
      : readText(fields.detail, child(at, 'detail'), PLAN_LIMITS.detailLength, report);
  return title === undefined || detail === undefined ? undefined : { title, detail };
}

// ---------------------------------------------------------------------------
// Text and paths
// ---------------------------------------------------------------------------

/**
 * True for a character plan text must not contain: C0 controls other than LF,
 * DEL, C1 controls, the bidirectional controls U+061C, U+200E, U+200F,
 * U+202A-U+202E and U+2066-U+2069, and lone surrogates.
 */
function hasForbiddenCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i++;
      continue;
    }
    if (
      (unit >= 0xdc00 && unit <= 0xdfff) ||
      (unit <= 0x1f && unit !== 0x0a) ||
      (unit >= 0x7f && unit <= 0x9f) ||
      unit === 0x061c ||
      unit === 0x200e ||
      unit === 0x200f ||
      (unit >= 0x202a && unit <= 0x202e) ||
      (unit >= 0x2066 && unit <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Prose (`summary`, step `title` and `detail`, `acceptance_checks`,
 * `open_questions`): at most `max` UTF-16 units, checked before the text is
 * scanned; allowed characters only; at least one non-whitespace character.
 */
function readText(value: unknown, at: string, max: number, report: Report): string | undefined {
  if (typeof value !== 'string') {
    return report('wrong-type', at);
  }
  if (value.length > max) {
    return report('too-long', at);
  }
  if (hasForbiddenCharacter(value)) {
    return report('forbidden-character', at);
  }
  if (!/\S/.test(value)) {
    return report('empty', at);
  }
  return value;
}

/**
 * Longest `intended_paths` entry, in UTF-16 units, that could still fit the
 * canonical limit: every unit encodes to at least one UTF-8 byte, and the
 * entry is serialized between two quotes. Longer entries are rejected before
 * path normalization; the exact byte limit is still applied after
 * serialization.
 */
export const MAX_PATH_UNITS = MAX_PLAN_BYTES - 2;

/**
 * `intended_paths`: section 9 syntax, literal (no `*`), no bidirectional
 * controls or lone surrogates, unique, order kept. The non-whitespace prose
 * rule does not apply: a path's spelling, spaces included, is kept as the
 * section 9 contract allows.
 */
function readPaths(value: unknown, report: Report): string[] | undefined {
  const at = 'intended_paths';
  const paths = readList(
    value,
    at,
    0,
    PLAN_LIMITS.intendedPathsMax,
    (element, elementAt) => {
      if (typeof element !== 'string') {
        return report('wrong-type', elementAt);
      }
      if (element.length > MAX_PATH_UNITS) {
        return report('too-long', elementAt);
      }
      const syntax = patternProblem(element);
      if (syntax !== undefined) {
        // Any code outside the known set is reported as a generic wrong value.
        return report(isPathCode(syntax) ? syntax : 'wrong-value', elementAt);
      }
      if (element.includes('*')) {
        return report('wildcard', elementAt);
      }
      if (hasForbiddenCharacter(element)) {
        return report('forbidden-character', elementAt);
      }
      return element;
    },
    report,
  );
  if (paths === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  let ok = true;
  paths.forEach((path, i) => {
    if (seen.has(path)) {
      report('duplicate-path', `${at}[${String(i)}]`);
      ok = false;
    }
    seen.add(path);
  });
  return ok ? paths : undefined;
}
