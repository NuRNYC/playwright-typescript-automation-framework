/**
 * Claude Code tool lists for the implementation child (ADR-0014 section 7,
 * Phase 1 constants; Phase 3 consumes them). Frozen data only: this module
 * imports nothing, reads no environment and starts no process.
 *
 * - `CLAUDE_TOOLS` is the explicit `--tools` set: file reading and editing,
 *   search, and the shell (needed for read-only Git commands). Web tools,
 *   sub-agents, notebooks and every other built-in tool are absent.
 * - `CLAUDE_ALLOWED_TOOLS` is the `--allowedTools` list: file editing in
 *   the working directory (the worktree, with no `--add-dir`) and read-only
 *   Git commands. It holds no npm command in any form: only the
 *   orchestrator runs npm, always in the isolated environment (section 6).
 * - `CLAUDE_DISALLOWED_TOOLS` is the `--disallowedTools` list: push, the
 *   GitHub CLI and web access, including fetching through the shell.
 *
 * With `--permission-mode dontAsk` anything not allowed is refused, so the
 * deny list is a second line, not the boundary.
 *
 * Not verified. The rule syntax (`Tool(specifier)`, the `:*` prefix form
 * and `./**` paths relative to the working directory) follows the Claude
 * Code permission documentation; whether version `2.1.332` honours each
 * rule as intended, in safe mode or restricted mode, is a Phase 3a probe
 * question (section 7, open question 1). Prefix rules match command text,
 * not intent:
 * - the allow rules accept every option of a listed subcommand, so
 *   `git diff --output=<file>` matches `Bash(git diff:*)` and writes a
 *   file (inside the worktree's reach or not), and `git log`/`git show`
 *   may start a pager or an external diff program;
 * - `git -C <dir> push` does not start with `git push`, so the deny rule
 *   misses it; it is refused only because it matches no allow rule.
 * Whether these residual forms are acceptable is a maintainer decision.
 */

/** Read-only Git subcommands the child may run. Frozen. */
export const CLAUDE_READ_ONLY_GIT_SUBCOMMANDS = Object.freeze([
  'status',
  'diff',
  'log',
  'show',
  'ls-files',
  'rev-parse',
] as const);

/** The explicit `--tools` set. Frozen. */
export const CLAUDE_TOOLS = Object.freeze([
  'Read',
  'Glob',
  'Grep',
  'Edit',
  'Write',
  'Bash',
] as const);

/** The `--allowedTools` list. Frozen. */
export const CLAUDE_ALLOWED_TOOLS = Object.freeze([
  'Read(./**)',
  'Glob',
  'Grep',
  'Edit(./**)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
  'Bash(git show:*)',
  'Bash(git ls-files:*)',
  'Bash(git rev-parse:*)',
] as const);

/** The `--disallowedTools` list. Frozen. */
export const CLAUDE_DISALLOWED_TOOLS = Object.freeze([
  'Bash(git push:*)',
  'Bash(gh:*)',
  'WebFetch',
  'WebSearch',
  'Bash(curl:*)',
  'Bash(wget:*)',
] as const);
