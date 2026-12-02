/**
 * Unit tests for the Claude Code tool lists (ADR-0014 section 7 and the
 * section 13 item "the Claude Code allow list contains no npm command").
 * Pure data checks; nothing is run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import * as claudeTools from './claude-tools.ts';
import {
  CLAUDE_ALLOWED_TOOLS,
  CLAUDE_DISALLOWED_TOOLS,
  CLAUDE_READ_ONLY_GIT_SUBCOMMANDS,
  CLAUDE_TOOLS,
} from './claude-tools.ts';

/** Letters and digits only, lower case: `N.P-M`, `n p m` and `NPM` all become `npm`. */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The tool name of a rule: `Bash(git log:*)` gives `Bash`. */
function toolOf(rule: string): string {
  const open = rule.indexOf('(');
  return open === -1 ? rule : rule.slice(0, open);
}

/** The specifier of a rule, or `undefined`: `Bash(git log:*)` gives `git log:*`. */
function specifierOf(rule: string): string | undefined {
  const open = rule.indexOf('(');
  if (open === -1) return undefined;
  assert.ok(rule.endsWith(')'), rule);
  return rule.slice(open + 1, -1);
}

test('the lists are frozen and exact', () => {
  for (const list of [
    CLAUDE_TOOLS,
    CLAUDE_ALLOWED_TOOLS,
    CLAUDE_DISALLOWED_TOOLS,
    CLAUDE_READ_ONLY_GIT_SUBCOMMANDS,
  ]) {
    assert.ok(Object.isFrozen(list));
    assert.equal(new Set(list).size, list.length);
  }
  assert.deepEqual([...CLAUDE_TOOLS], ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']);
  assert.deepEqual(
    [...CLAUDE_READ_ONLY_GIT_SUBCOMMANDS],
    ['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse'],
  );
  assert.deepEqual(
    [...CLAUDE_ALLOWED_TOOLS],
    [
      'Read(./**)',
      'Glob',
      'Grep',
      'Edit(./**)',
      ...CLAUDE_READ_ONLY_GIT_SUBCOMMANDS.map((sub) => `Bash(git ${sub}:*)`),
    ],
  );
  assert.deepEqual(
    [...CLAUDE_DISALLOWED_TOOLS],
    ['Bash(git push:*)', 'Bash(gh:*)', 'WebFetch', 'WebSearch', 'Bash(curl:*)', 'Bash(wget:*)'],
  );
  assert.deepEqual(Object.keys(claudeTools).sort(), [
    'CLAUDE_ALLOWED_TOOLS',
    'CLAUDE_DISALLOWED_TOOLS',
    'CLAUDE_READ_ONLY_GIT_SUBCOMMANDS',
    'CLAUDE_TOOLS',
  ]);
});

test('the allow list contains no npm or npx command in any spelling or position', () => {
  const runners = ['npm', 'npx', 'pnpm', 'yarn', 'corepack', 'node'];
  for (const rule of CLAUDE_ALLOWED_TOOLS) {
    const squashed = squash(rule);
    for (const runner of runners) {
      assert.ok(!squashed.includes(runner), `${rule} mentions ${runner}`);
    }
    assert.doesNotMatch(rule, /n\W*p\W*[mx]/i, rule);
  }
  // Whole-list check too, so no split across entries hides one.
  assert.ok(!squash(CLAUDE_ALLOWED_TOOLS.join('')).includes('npm'));
  assert.ok(!squash(CLAUDE_ALLOWED_TOOLS.join('')).includes('npx'));
  // The squash catches separators and case.
  assert.ok(squash('Bash(N.P-M run verify)').includes('npm'));
  assert.ok(squash('Bash(/usr/local/bin/NPX tsc)').includes('npx'));
});

test('allowed shell commands are read-only Git subcommands only', () => {
  for (const rule of CLAUDE_ALLOWED_TOOLS) {
    if (toolOf(rule) !== 'Bash') continue;
    const specifier = specifierOf(rule) ?? '';
    const match = /^git ([a-z-]+):\*$/.exec(specifier);
    assert.ok(match !== null, rule);
    assert.ok(
      (CLAUDE_READ_ONLY_GIT_SUBCOMMANDS as readonly string[]).includes(match[1] ?? ''),
      rule,
    );
  }
  for (const sub of ['push', 'commit', 'add', 'checkout', 'reset', 'merge', 'rebase', 'fetch']) {
    assert.ok(!CLAUDE_ALLOWED_TOOLS.some((rule) => rule.includes(`git ${sub}`)), sub);
  }
  // A bare Bash rule would allow every command.
  assert.ok(!(CLAUDE_ALLOWED_TOOLS as readonly string[]).includes('Bash'));
});

test('file editing is limited to the working directory', () => {
  for (const rule of CLAUDE_ALLOWED_TOOLS) {
    const tool = toolOf(rule);
    if (tool === 'Read' || tool === 'Edit') assert.equal(specifierOf(rule), './**', rule);
  }
  assert.ok(!(CLAUDE_ALLOWED_TOOLS as readonly string[]).includes('Edit'));
  assert.ok(!(CLAUDE_ALLOWED_TOOLS as readonly string[]).includes('Write'));
});

test('push, the GitHub CLI and web access are denied, and nothing is both allowed and denied', () => {
  const deny: readonly string[] = CLAUDE_DISALLOWED_TOOLS;
  for (const rule of ['Bash(git push:*)', 'Bash(gh:*)', 'WebFetch', 'WebSearch']) {
    assert.ok(deny.includes(rule), rule);
  }
  for (const rule of CLAUDE_ALLOWED_TOOLS) assert.ok(!deny.includes(rule), rule);
  const tools: readonly string[] = CLAUDE_TOOLS;
  for (const tool of ['WebFetch', 'WebSearch', 'Agent', 'Task', 'NotebookEdit', 'MultiEdit']) {
    assert.ok(!tools.includes(tool), tool);
  }
  // Every allowed rule names a tool from the explicit set.
  for (const rule of CLAUDE_ALLOWED_TOOLS) assert.ok(tools.includes(toolOf(rule)), rule);
});

test('the module is data only', () => {
  const source = readFileSync(
    join(process.cwd(), 'src', 'orchestrator', 'claude-tools.ts'),
    'utf8',
  );
  assert.doesNotMatch(source, /^\s*import\s/m);
  assert.doesNotMatch(source, /\brequire\s*\(/);
  assert.doesNotMatch(source, /\bprocess\s*(\.\s*[A-Za-z_$]|\[)/);
  assert.doesNotMatch(source, /^export (async )?function/m);
});
