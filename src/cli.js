import { join } from 'node:path';
import { existsSync, writeFileSync, unlinkSync, readFileSync } from 'node:fs';

import * as claude from './adapters/claude.js';
import * as codex from './adapters/codex.js';
import { loadConfig, saveConfig, isEnabledRepo, projectId, VIBE_HOME } from './config.js';
import { repoRoot, hasRemote, currentBranch, displayName, remoteUrl } from './git.js';
import { buildRecord, ownFiles } from './presence.js';
import { readPeerRecords, ownRef, retract, sync } from './transport.js';
import { readPeers, peekEvents } from './store.js';
import { renderBoard, buildContext, sanitize } from './render.js';
import { runDaemon, ensureDaemon, daemonPid, stopDaemon } from './daemon.js';

const ADAPTERS = [claude, codex];

/**
 * Where a teammate installs from. Points at the git repo until the package is
 * published — telling someone to `npm i vibe-together` before it exists on the
 * registry sends them straight into an error on their very first command.
 */
const INSTALL_SOURCE = process.env.VIBE_INSTALL_SOURCE || 'github:regitxx/vibe-together';
const b = (s) => `\u001b[1m${s}\u001b[0m`;
const dim = (s) => `\u001b[2m${s}\u001b[0m`;
const ok = (s) => `\u001b[32m${s}\u001b[0m`;
const warn = (s) => `\u001b[33m${s}\u001b[0m`;

function log(s = '') {
  process.stdout.write(s + '\n');
}

export async function main(argv) {
  const cmd = argv[0] || 'status';
  const rest = argv.slice(1);

  switch (cmd) {
    case 'setup':
      return setup(rest);
    case 'leave':
    case 'uninstall':
      return leave(rest);
    case 'enable':
      return enable();
    case 'disable':
      return disable();
    case 'status':
      return status(rest);
    case 'sync':
      return syncNow();
    case 'doctor':
      return doctor();
    case 'daemon':
      return daemon(rest);
    case 'context':
      return showContext();
    case 'ui':
    case 'dashboard':
      return ui(rest);
    case 'privacy':
      return privacy(rest);
    case 'invite':
      return invite();
    case 'help':
    case '--help':
    case '-h':
      return help();
    case '--version':
    case '-v':
      return log(version());
    default:
      log(`vibe: unknown command "${cmd}"\n`);
      return help();
  }
}

function version() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version;
  } catch {
    return '0.0.0';
  }
}

function help() {
  log(`
${b('vibe')} — ambient teammate awareness for AI coding

  ${b('vibe setup')}      Install hooks for every AI tool found. Run once, ever.
  ${b('vibe enable')}     Turn this repo on for the team (creates .vibe, commit it).
  ${b('vibe')}            Show who is working on what, right now.
  ${b('vibe ui')}         Open the live dashboard in your browser.
  ${b('vibe invite')}     Print everything a teammate needs to join.
  ${b('vibe sync')}       Force a sync instead of waiting for the next cycle.
  ${b('vibe context')}    Print exactly what your AI is being told.
  ${b('vibe privacy')}    Show (or change) what you share.
  ${b('vibe doctor')}     Diagnose setup problems.
  ${b('vibe disable')}    Turn this repo off (removes .vibe).
  ${b('vibe leave')}      Remove all hooks and local state. Reverses setup.

Presence is metadata only — file paths, branch, timestamps. Never code,
diffs, or prompts. It travels over your own git remote; there is no server.
`);
}

/* ------------------------------------------------------------------ setup */

async function setup(args) {
  const cmdName = resolveCommand();
  log('');
  log(b('Setting up vibe'));
  log('');

  const found = ADAPTERS.filter((a) => a.detect());
  if (found.length === 0) {
    log(`  ${warn('!')} No AI coding tools found.`);
    log(dim('    Looked for Claude Code (~/.claude) and Codex (~/.codex).'));
    log(dim('    Install one, then run `vibe setup` again.'));
    log('');
    return;
  }

  const notes = [];
  for (const adapter of found) {
    const { path } = adapter.install(cmdName);
    log(`  ${ok('✓')} ${adapter.NAME} ${dim(path)}`);
    for (const n of adapter.notes) notes.push([adapter.NAME, n]);
  }

  const cfg = loadConfig();
  log('');
  log(`  ${dim('identity')}  ${displayName()} ${dim(`(install ${cfg.installId.slice(0, 8)})`)}`);
  log(`  ${dim('config')}    ${VIBE_HOME}`);

  if (notes.length) {
    log('');
    for (const [tool, n] of notes) log(`  ${warn('!')} ${tool} — ${n}`);
  }

  log('');
  if (args.includes('--no-enable')) {
    log(dim('  Next: run `vibe enable` inside a repo to turn it on for the team.'));
  } else if (repoRoot()) {
    enable({ quiet: false });
  } else {
    log(dim('  Next: cd into a repo and run `vibe enable`.'));
  }
  log('');
}

function resolveCommand() {
  // Prefer a stable global command; fall back to an absolute node invocation so
  // hooks keep working even when the package is not on PATH.
  const binPath = new URL('../bin/vibe.js', import.meta.url).pathname;
  if (process.env.VIBE_HOOK_CMD) return process.env.VIBE_HOOK_CMD;
  return `${process.execPath} ${binPath}`;
}

async function leave() {
  log('');
  let total = 0;
  for (const adapter of ADAPTERS) {
    const { path, removed } = adapter.uninstall();
    if (removed) {
      log(`  ${ok('✓')} removed ${removed} hook${removed === 1 ? '' : 's'} from ${adapter.NAME} ${dim(path)}`);
      total += removed;
    }
  }
  if (!total) log(`  ${dim('No vibe hooks were installed.')}`);

  const root = repoRoot();
  if (root && hasRemote()) {
    await retract();
    stopDaemon();
    log(`  ${ok('✓')} withdrew presence from this repo`);
  }

  log('');
  log(dim(`  Your settings backups: ~/.claude/settings.json.vibe-backup, ~/.codex/hooks.json.vibe-backup`));
  log(dim(`  Local config left at ${VIBE_HOME} — delete it to remove your install id.`));
  log('');
}

/* ------------------------------------------------------- per-repo opt-in */

function enable({ quiet = false } = {}) {
  const root = repoRoot();
  if (!root) {
    log(`  ${warn('!')} Not inside a git repository.`);
    return;
  }
  const marker = join(root, '.vibe');
  if (!existsSync(marker)) {
    writeFileSync(
      marker,
      [
        '# This repo participates in vibe (https://github.com/regitxx/vibe-together).',
        '# Commit this file so teammates are opted in automatically on clone.',
        '# Presence is metadata only: file paths, branch, timestamps.',
        'version: 1',
        '',
      ].join('\n'),
    );
  }
  // Register the MCP server at project scope so agents can actively ask
  // "is anyone already building this?" — not just receive injected context.
  // Committed alongside .vibe, so teammates inherit it on clone.
  const mcpPath = join(root, '.mcp.json');
  let mcp = {};
  try {
    mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
  } catch {
    mcp = {};
  }
  mcp.mcpServers ||= {};
  mcp.mcpServers.vibe = { command: 'vibe', args: ['mcp'] };
  writeFileSync(mcpPath, JSON.stringify(mcp, null, 2) + '\n');

  log(`  ${ok('✓')} enabled for ${b(projectLabel())}`);
  log(`  ${ok('✓')} MCP server registered ${dim('.mcp.json')}`);
  if (!hasRemote()) {
    log(`  ${warn('!')} No git remote — presence has nowhere to sync until you add one.`);
  }
  if (!quiet) {
    log('');
    log(dim('    git add .vibe .mcp.json && git commit -m "enable vibe"'));
    log(dim('    Teammates who clone are then opted in automatically.'));
    if (codex.detect()) {
      log('');
      log(dim('    Codex users: add this to ~/.codex/config.toml'));
      log(dim('      [mcp_servers.vibe]'));
      log(dim('      command = "vibe"'));
      log(dim('      args = ["mcp"]'));
    }
  }
}

function disable() {
  const root = repoRoot();
  if (!root) return log(`  ${warn('!')} Not inside a git repository.`);
  const marker = join(root, '.vibe');
  if (existsSync(marker)) unlinkSync(marker);
  stopDaemon();
  log(`  ${ok('✓')} disabled for this repo (remember to commit the deletion)`);
}

/* ----------------------------------------------------------------- status */

function projectLabel() {
  const url = remoteUrl();
  if (url) {
    const m = url.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
    if (m) return m[1];
  }
  const root = repoRoot();
  return root ? root.split('/').pop() : 'this repo';
}

async function status(args) {
  const root = repoRoot();
  if (!root) {
    log(`\n  ${warn('!')} Not inside a git repository.\n`);
    return;
  }
  if (!isEnabledRepo()) {
    log(`\n  ${dim('vibe is not enabled here.')} Run ${b('vibe enable')} to turn it on.\n`);
    return;
  }

  if (args.includes('--sync')) await syncNow({ quiet: true });
  else ensureDaemon();

  // Prefer freshly-read refs over the cache so `vibe` is never stale.
  const peers = readPeerRecords();
  const self = buildRecord(process.cwd(), { drain: false });
  if (self) {
    const pending = peekEvents();
    const files = new Set(self.changedFiles);
    for (const e of pending) if (e.file) files.add(e.file);
    self.changedFiles = [...files].slice(0, 8);
    if (pending.length) self.lastEditAt = Math.max(self.lastEditAt, ...pending.map((e) => e.at || 0));
  }

  log(
    renderBoard({
      peers,
      self,
      projectLabel: projectLabel(),
      useColor: process.stdout.isTTY && !process.env.NO_COLOR,
    }),
  );

  // An empty board is the most common first experience. Say what to do next
  // rather than leaving someone staring at their own name.
  if (peers.length === 0) {
    log(`  ${dim('Nobody else here yet.')} Run ${b('vibe invite')} to get a teammate set up.`);
    log('');
  }

  if (!daemonPid()) log(dim('  (sync daemon not running — start a coding session or run `vibe sync`)\n'));
}

async function syncNow({ quiet = false } = {}) {
  if (!repoRoot()) return log(`  ${warn('!')} Not inside a git repository.`);
  if (!isEnabledRepo()) return log(`  ${dim('vibe is not enabled here. Run `vibe enable`.')}`);
  if (!hasRemote()) return log(`  ${warn('!')} No git remote to sync with.`);

  const record = buildRecord();
  const { pushed, fetched, peers } = await sync(record);
  if (quiet) return;
  log('');
  log(`  ${pushed ? ok('✓') : warn('!')} published presence ${dim(ownRef())}`);
  log(`  ${fetched ? ok('✓') : warn('!')} fetched teammates`);
  log(`  ${dim(`${peers.length} active teammate${peers.length === 1 ? '' : 's'}`)}`);
  log('');
}

function showContext() {
  if (!isEnabledRepo()) return log(dim('  vibe is not enabled in this repo.'));
  const text = buildContext(readPeers(), ownFiles());
  log('');
  if (!text) {
    log(dim('  Nothing would be injected right now — no active teammates.'));
  } else {
    log(dim('  Your AI receives exactly this:'));
    log('');
    for (const line of text.split('\n')) log(`    ${line}`);
  }
  log('');
}

/* ----------------------------------------------------------------- doctor */

async function doctor() {
  const rows = [];
  const add = (label, good, detail) => rows.push({ label, good, detail });

  add('git available', !!repoRoot() || true, '');
  const root = repoRoot();
  add('inside a git repo', !!root, root || 'run vibe from inside a repository');
  add('repo enabled (.vibe present)', isEnabledRepo(), isEnabledRepo() ? '' : 'run `vibe enable`');
  add('git remote configured', hasRemote(), remoteUrl() ? sanitize(remoteUrl(), 60) : 'add a remote to sync');

  for (const a of ADAPTERS) {
    if (a.detect()) add(`${a.NAME} hooks installed`, a.isInstalled(), a.isInstalled() ? a.settingsPath() : 'run `vibe setup`');
    else add(`${a.NAME} present`, false, 'not installed on this machine');
  }

  const cfg = loadConfig();
  add('install id', !!cfg.installId, cfg.installId);
  add('sync daemon running', !!daemonPid(), daemonPid() ? `pid ${daemonPid()}` : 'starts automatically during a session');

  if (root && isEnabledRepo() && hasRemote()) {
    const pushed = await sync(buildRecord());
    add('push/fetch round-trip', pushed.pushed && pushed.fetched, pushed.pushed ? '' : 'check remote permissions');
  }

  log('');
  for (const r of rows) {
    const mark = r.good ? ok('✓') : warn('!');
    log(`  ${mark} ${r.label.padEnd(30)} ${dim(r.detail || '')}`);
  }
  log('');
}

/**
 * Everything a teammate needs, in one paste. Getting a second person in is the
 * step every tool like this dies on, so it is a first-class command rather
 * than a paragraph in a README nobody opens.
 */
function invite() {
  const root = repoRoot();
  if (!root) return log(`\n  ${warn('!')} Not inside a git repository.\n`);
  if (!isEnabledRepo()) {
    log(`\n  ${dim('vibe is not enabled here yet.')} Run ${b('vibe enable')} first.\n`);
    return;
  }

  const url = remoteUrl();
  const clone = url ? url.replace(/^git@([^:]+):/, 'https://$1/') : '<your repo url>';
  const dir = clone.split('/').pop()?.replace(/\.git$/, '') || 'repo';
  const rule = '─'.repeat(52);

  log('');
  log(`  ${b('Send this to whoever you want to code with:')}`);
  log(`  ${dim(rule)}`);
  log('');
  log(`  Join me on ${b(projectLabel())} — our AI agents will see each other's work.`);
  log('');
  log(`    npm i -g ${INSTALL_SOURCE}`);
  log(`    vibe setup`);
  log(`    git clone ${clone}`);
  log(`    cd ${dir} && vibe`);
  log('');
  log(`  Using Codex? Also run /hooks inside Codex and trust "vibe".`);
  log('');
  log(`  ${dim(rule)}`);
  log('');
  log(dim("  They need push access to the repo — that's the whole membership check."));
  log('');
}

function privacy(args) {
  const cfg = loadConfig();
  if (args.includes('--no-intent')) saveConfig({ shareIntent: false });
  else if (args.includes('--intent')) saveConfig({ shareIntent: true });

  const on = loadConfig().shareIntent;
  log('');
  log(`  ${b('What you share')}`);
  log('');
  log(`  ${ok('✓')} file paths you edit, branch, timestamps  ${dim('(always)')}`);
  log(
    on
      ? `  ${ok('✓')} a short summary of your current task    ${dim('(derived from your prompt, capped at 120 chars)')}`
      : `  ${dim('✗ a short summary of your current task    (off)')}`,
  );
  log(`  ${dim('✗ your code, diffs, file contents')}`);
  log(`  ${dim('✗ your raw prompts or AI responses')}`);
  log(`  ${dim('✗ anything to any server — it travels over your own git remote')}`);
  log('');
  if (on) {
    log(dim('  Task summaries are what let two agents notice they are building the'));
    log(dim('  same thing in different files. Turn off with: vibe privacy --no-intent'));
  } else {
    log(dim('  Duplicate-work detection is disabled while this is off.'));
    log(dim('  Turn back on with: vibe privacy --intent'));
  }
  log(dim(`  See exactly what is sent right now: ${b('vibe context')}`));
  log('');
}

async function ui(args) {
  const portArg = args.indexOf('--port');
  const port = portArg >= 0 ? Number(args[portArg + 1]) : 4300;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return log(`  ${warn('!')} invalid --port`);
  }

  const { serve } = await import('./ui/server.js');
  try {
    const { url } = await serve({ port, autoOpen: !args.includes('--no-open') });
    log('');
    log(`  ${ok('●')} dashboard running at ${b(url)}`);
    log(dim('    live-updating, served from your machine. ctrl-c to stop.'));
    log('');
  } catch (err) {
    log('');
    log(`  ${warn('!')} ${err.message}`);
    log('');
    process.exit(1);
  }
}

async function daemon(args) {
  const i = args.indexOf('--repo');
  const cwd = i >= 0 ? args[i + 1] : process.cwd();
  await runDaemon(cwd, { once: args.includes('--once') });
}
