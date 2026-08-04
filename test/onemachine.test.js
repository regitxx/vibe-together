/**
 * One person, two agents, one machine.
 *
 * The most common way anyone actually tries this: Claude Code open in one
 * terminal, Codex in another, both pointed at the same repo. Identity keyed
 * per install would make them share a ref, overwrite each other, and each
 * dismiss the other's record as its own — so identity is keyed per session.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vibe.js');
let root, repo, home;

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
}

const env = () => ({ ...process.env, VIBE_HOME: home, VIBE_NO_DAEMON: '1', NO_COLOR: '1' });

function cli(args) {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: env(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function hook(kind, payload) {
  const out = execFileSync(process.execPath, [BIN, 'hook', kind], {
    cwd: repo,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: env(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return out.trim() ? JSON.parse(out) : {};
}

function mcp(requests) {
  const out = execFileSync(process.execPath, [BIN, 'mcp'], {
    cwd: repo,
    input: requests.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    env: env(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'vibe-onebox-'));
  home = join(root, 'home');
  repo = join(root, 'w');
  mkdirSync(home, { recursive: true });

  const remote = join(root, 'remote.git');
  git(['init', '--quiet', '--bare', remote], root);
  mkdirSync(repo);
  git(['init', '--quiet'], repo);
  git(['config', 'user.email', 'me@t.local'], repo);
  git(['config', 'user.name', 'Me'], repo);
  writeFileSync(join(repo, 'auth.js'), 'x\n');
  writeFileSync(join(repo, 'gateway.js'), 'x\n');
  writeFileSync(join(repo, '.vibe'), 'version: 1\n');
  git(['add', '-A'], repo);
  git(['commit', '--quiet', '-m', 'seed'], repo);
  git(['remote', 'add', 'origin', remote], repo);
  git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], repo);
});

after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

test('the two agents publish to separate refs', () => {
  hook('context', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-session',
    cwd: repo,
    model: 'gpt-5-codex',
    prompt: 'add rate limiting to the login endpoint',
  });
  hook('observe', {
    hook_event_name: 'PostToolUse',
    session_id: 'codex-session',
    cwd: repo,
    model: 'gpt-5-codex',
    tool_name: 'apply_patch',
    tool_input: { patch: '*** Begin Patch\n*** Update File: auth.js\n@@\n+x\n*** End Patch' },
  });

  hook('context', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'claude-session',
    cwd: repo,
    model: 'claude-fable-5',
    prompt: 'implement a rate limiter for the gateway',
  });
  hook('observe', {
    hook_event_name: 'PostToolUse',
    session_id: 'claude-session',
    cwd: repo,
    model: 'claude-fable-5',
    tool_name: 'Edit',
    tool_input: { file_path: join(repo, 'gateway.js') },
  });

  cli(['sync']);

  const refs = execFileSync('git', ['for-each-ref', '--format=%(refname)', 'refs/vibe'], {
    cwd: repo,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .filter(Boolean);

  assert.equal(refs.length, 2, `expected one ref per agent session, got ${refs.length}`);
});

test('THE CASE: the second agent is told what the first is doing', () => {
  const res = hook('context', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'claude-session',
    cwd: repo,
    model: 'claude-fable-5',
    prompt: 'implement a rate limiter for the gateway',
  });

  const injected = res?.hookSpecificOutput?.additionalContext || '';
  assert.ok(injected, 'the other agent on this machine was invisible');
  assert.match(injected, /rate limiting/i, "the other agent's task was not reported");
  assert.match(injected, /DUPLICATE WORK/i, 'duplicate work between local agents not flagged');
});

test('neither agent is shown its own work', () => {
  const res = hook('context', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'codex-session',
    cwd: repo,
    model: 'gpt-5-codex',
  });
  const injected = res?.hookSpecificOutput?.additionalContext || '';
  // codex-session touched auth.js; it should hear about gateway.js, not auth.js.
  assert.ok(!/auth\.js/.test(injected), 'an agent was shown its own file');
  assert.match(injected, /gateway\.js/, "the other agent's file was missing");
});

test('over MCP, each agent sees the other one on this machine but not itself', () => {
  cli(['sync']);

  // Asking as Claude Code: it should learn about the Codex session next to it,
  // and must not be handed back its own work.
  const asClaude = mcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'claude-code' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whats_happening', arguments: {} } },
  ]);
  const claudeView = JSON.parse(asClaude[1].result.content[0].text);
  const claudeFiles = claudeView.agents.flatMap((a) => a.files);
  assert.ok(claudeFiles.includes('auth.js'), 'the Codex session was invisible');
  assert.ok(!claudeFiles.includes('gateway.js'), 'Claude was shown its own file');
  assert.ok(claudeView.agents.every((a) => a.sameMachine), 'local agents not flagged as same-machine');

  // And the mirror image, asking as Codex.
  const asCodex = mcp([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'whats_happening', arguments: {} } },
  ]);
  const codexFiles = JSON.parse(asCodex[1].result.content[0].text).agents.flatMap((a) => a.files);
  assert.ok(codexFiles.includes('gateway.js'), 'the Claude session was invisible');
  assert.ok(!codexFiles.includes('auth.js'), 'Codex was shown its own file');
});

test('the board shows both local agents, labelled by tool', () => {
  const out = cli(['status']);
  assert.match(out, /You \(codex\)/, 'codex row missing');
  assert.match(out, /You \(claude-code\)/, 'claude row missing');
});

test('leave withdraws every local agent ref', async () => {
  cli(['leave']);
  const refs = execFileSync('git', ['ls-remote', 'origin'], { cwd: repo, encoding: 'utf8' });
  assert.ok(!refs.includes('refs/vibe/'), 'presence refs survived leave');
});
