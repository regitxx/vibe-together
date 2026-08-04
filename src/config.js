import { randomUUID, createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

import { gitDir, repoRoot, remoteUrl } from './git.js';

export const VIBE_HOME = process.env.VIBE_HOME || join(homedir(), '.vibe');
const CONFIG_PATH = join(VIBE_HOME, 'config.json');

/** Records older than this are treated as gone. */
export const PRESENCE_TTL_MS = 30 * 60 * 1000;
/** A session with no edits for this long shows as idle rather than active. */
export const IDLE_AFTER_MS = 5 * 60 * 1000;
/** How often the daemon batches and syncs. */
export const SYNC_INTERVAL_MS = 12_000;
/** Hard cap on injected context, to stay well inside the noise budget. */
export const MAX_CONTEXT_CHARS = 900;

const DEFAULTS = {
  installId: null,
  refPrefix: 'refs/vibe/live',
  // A short derived summary of the task — never the raw prompt. This is what
  // lets two agents notice they are building the same thing in different
  // files, so it is on by default; `vibe privacy --no-intent` turns it off.
  shareIntent: true,
};

let cached = null;

export function loadConfig() {
  if (cached) return cached;
  let stored = {};
  try {
    stored = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    stored = {};
  }
  cached = { ...DEFAULTS, ...stored };
  if (!cached.installId) {
    cached.installId = randomUUID().replace(/-/g, '').slice(0, 16);
    saveConfig(cached);
  }
  return cached;
}

export function saveConfig(next) {
  cached = { ...loadConfig_raw(), ...next };
  mkdirSync(VIBE_HOME, { recursive: true });
  writeFileSync(CONFIG_PATH, JSON.stringify(cached, null, 2) + '\n');
  return cached;
}

function loadConfig_raw() {
  try {
    return { ...DEFAULTS, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function isInstalled() {
  return existsSync(CONFIG_PATH);
}

/**
 * Short stable key for one agent session.
 *
 * Identity is per *session*, not per machine. One person routinely runs two
 * agents at once — Claude Code in one terminal, Codex in another, on the same
 * repo. Keyed by install alone they would share a ref, overwrite each other,
 * and each dismiss the other's record as their own.
 */
export function sessionKey(sessionId) {
  const raw = sessionId && String(sessionId).trim() ? String(sessionId) : 'default';
  return createHash('sha256').update(raw).digest('hex').slice(0, 8);
}

/** Globally unique id for one running agent: which machine, which session. */
export function agentId(sessionId, installId = loadConfig().installId) {
  return `${installId}-${sessionKey(sessionId)}`;
}

/**
 * Per-repo state lives inside .git/vibe/ — git ignores everything in .git,
 * so there is nothing to add to .gitignore and nothing can be committed by
 * accident.
 */
export function repoStateDir(cwd = process.cwd()) {
  const dir = gitDir(cwd);
  if (!dir) return null;
  const state = join(dir, 'vibe');
  try {
    mkdirSync(state, { recursive: true });
  } catch {
    return null;
  }
  return state;
}

/**
 * A repo participates only if it has a committed `.vibe` marker. This is what
 * makes one global hook safe: it stays dormant everywhere else.
 */
export function isEnabledRepo(cwd = process.cwd()) {
  const root = repoRoot(cwd);
  if (!root) return false;
  return existsSync(join(root, '.vibe'));
}

/**
 * Short stable id for the project, derived from the remote URL. Used so
 * presence from one repo never bleeds into another. Hashed so no URL
 * (which can embed a token) is ever written to disk or a ref.
 */
export function projectId(cwd = process.cwd()) {
  const url = remoteUrl(cwd);
  if (!url) return 'local';
  const normalized = url
    .replace(/\.git$/, '')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\/+$/, '')
    .toLowerCase();
  return createHash('sha256').update(normalized).digest('hex').slice(0, 12);
}
