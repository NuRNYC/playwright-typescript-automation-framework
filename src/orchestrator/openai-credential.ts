/**
 * The OpenAI credential boundary (ADR-0014 section 5, Phase 2). Pure: it
 * runs no process and reads no Keychain or environment.
 *
 * - `OpenAiKey` holds the key bytes in a private field. It has no
 *   enumerable property, and `toString`, `toJSON` and Node's inspection all
 *   give a fixed placeholder, so a key passed to a log line, `JSON.stringify`
 *   or `console.log` by mistake prints no value. Only `authorizationHeader`
 *   (for the OpenAI client) and `scanBytes` (for the C1 credential search)
 *   expose it, and neither is called with output in mind.
 * - `KEYCHAIN_ITEM` names the one Keychain item (service and account) and
 *   `KEYCHAIN_COMMAND` the one command line: `/usr/bin/security` by absolute
 *   path, the value returned on standard output. Only `scripts/orchestrate.ts`
 *   runs it (CLAUDE.md), with the `security` child environment (`HOME`
 *   only), and hands the raw result to `interpretKeychainResult`.
 * - `interpretKeychainResult` turns that result into a key or one fixed
 *   refusal code. It never reads, keeps or reports standard error, and a
 *   refusal never carries any part of the output.
 *
 * `CredentialSource` is the injectable interface the planning command takes:
 * production wires the Keychain, tests a fake. It is called at most once per
 * command, and only after every check that needs no credential has passed.
 */
import { inspect } from 'node:util';

/** The Keychain item (ADR-0014 section 5). */
export const KEYCHAIN_ITEM = Object.freeze({
  service: 'openai-api-playwright-qe-orchestrator',
  account: 'OPENAI_API_KEY',
});

/** The command `scripts/orchestrate.ts` runs, with the `security` environment. */
export const KEYCHAIN_COMMAND = Object.freeze({
  file: '/usr/bin/security',
  args: Object.freeze([
    'find-generic-password',
    '-s',
    KEYCHAIN_ITEM.service,
    '-a',
    KEYCHAIN_ITEM.account,
    '-w',
  ]),
  /** Bytes of standard output accepted, the trailing LF included. */
  maxOutputBytes: 1025,
  /**
   * How long the lookup may wait. macOS can hold it on an access dialog
   * that a person must read, answer with the login keychain password and
   * allow, so this leaves room for that; a lookup still running at the
   * limit is ended and refused as `credential_unavailable`.
   */
  timeoutMs: 120_000,
});

/** `security` exit status when the item does not exist. */
const ITEM_NOT_FOUND = 44;

/** The accepted key form: 20 to 1024 printable non-space ASCII bytes. */
const MIN_KEY_BYTES = 20;
const MAX_KEY_BYTES = 1024;

const PLACEHOLDER = '[OpenAiKey]';

/** An OpenAI key held in memory only. */
export class OpenAiKey {
  readonly #bytes: Uint8Array;

  private constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  /** A key from bytes of the accepted form, or `undefined`. Copies the bytes. */
  static from(bytes: Uint8Array): OpenAiKey | undefined {
    if (!(bytes instanceof Uint8Array) || !isKeyForm(bytes)) {
      return undefined;
    }
    return new OpenAiKey(new Uint8Array(bytes));
  }

  /** The `Authorization` header value. For the OpenAI client only. */
  authorizationHeader(): string {
    return `Bearer ${new TextDecoder().decode(this.#bytes)}`;
  }

  /** A copy of the key bytes, for the C1 credential search only. */
  scanBytes(): Uint8Array {
    return new Uint8Array(this.#bytes);
  }

  toString(): string {
    return PLACEHOLDER;
  }

  toJSON(): string {
    return PLACEHOLDER;
  }

  [inspect.custom](): string {
    return PLACEHOLDER;
  }
}

export const CREDENTIAL_CODES = Object.freeze([
  /** The Keychain item does not exist. */
  'credential_missing',
  /** `security` could not run, failed, was stopped or timed out. */
  'credential_unavailable',
  /** The returned value is not a key of the accepted form. */
  'credential_invalid',
] as const);
export type CredentialCode = (typeof CREDENTIAL_CODES)[number];

export type CredentialResult =
  | { readonly ok: true; readonly key: OpenAiKey }
  | { readonly ok: false; readonly code: CredentialCode };

/** Supplies the key once; production uses the Keychain, tests a fake. */
export type CredentialSource = () => CredentialResult;

/** What running `KEYCHAIN_COMMAND` produced. Standard error is never passed. */
export interface KeychainRun {
  /** The exit status, or `null` when the process did not exit normally. */
  readonly status: number | null;
  /** Standard output, possibly truncated by the caller's bound. */
  readonly stdout: Uint8Array | undefined;
  /** Whether starting or waiting for the process failed (including a timeout). */
  readonly failed: boolean;
}

/** Interprets a Keychain run; see the module comment. */
export function interpretKeychainResult(run: KeychainRun): CredentialResult {
  if (typeof run !== 'object' || run === null || run.failed !== false) {
    return { ok: false, code: 'credential_unavailable' };
  }
  if (run.status === ITEM_NOT_FOUND) {
    return { ok: false, code: 'credential_missing' };
  }
  if (run.status !== 0 || !(run.stdout instanceof Uint8Array)) {
    return { ok: false, code: 'credential_unavailable' };
  }
  const out = run.stdout;
  if (out.length > KEYCHAIN_COMMAND.maxOutputBytes) {
    return { ok: false, code: 'credential_invalid' };
  }
  // `security -w` prints the value followed by one LF.
  const value = out.length > 0 && out[out.length - 1] === 0x0a ? out.subarray(0, -1) : out;
  const key = OpenAiKey.from(value);
  return key === undefined ? { ok: false, code: 'credential_invalid' } : { ok: true, key };
}

function isKeyForm(bytes: Uint8Array): boolean {
  if (bytes.length < MIN_KEY_BYTES || bytes.length > MAX_KEY_BYTES) {
    return false;
  }
  return bytes.every((byte) => byte >= 0x21 && byte <= 0x7e);
}
