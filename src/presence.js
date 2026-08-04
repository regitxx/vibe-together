import { relative, isAbsolute, join, dirname, basename } from 'node:path';
import { realpathSync } from 'node:fs';

import { PRESENCE_TTL_MS, IDLE_AFTER_MS, projectId, loadConfig } from './config.js';
import { repoRoot, currentBranch, headCommit, displayName } from './git.js';
import { drainEvents, peekEvents, readSession, writeSession } from './store.js';

/** Most recent files to carry in a record. Keeps refs small and output readable. */
const MAX_FILES = 8;

/**
 * The complete presence record. Deliberately small: no diffs, no prompt text,
 * no file contents. Everything here is metadata a teammate could infer from a
 * push anyway — just sooner.
 */
export function buildRecord(cwd = process.cwd(), { drain = true } = {}) {
  const root = repoRoot(cwd);
  if (!root) return null;

  const cfg = loadConfig();
  const events = drain ? drainEvents(cwd) : [];
  const prior = readSession(cwd) || { files: {}, startedAt: Date.now() };

  const files = { ...prior.files };
  let tool = prior.tool || null;
  let sessionId = prior.sessionId || null;
  let intent = prior.intent || '';

  for (const e of events) {
    if (e.file) files[e.file] = Math.max(files[e.file] || 0, e.at || Date.now());
    if (e.tool) tool = e.tool;
    if (e.sessionId) sessionId = e.sessionId;
    if (e.intent) intent = e.intent;
  }

  // Drop files we have not touched within the TTL, so a long session does not
  // accumulate a misleading list of everything ever opened.
  const now = Date.now();
  for (const [f, at] of Object.entries(files)) {
    if (now - at > PRESENCE_TTL_MS) delete files[f];
  }

  const session = { ...prior, files, tool, sessionId, intent, updatedAt: now };
  writeSession(session, cwd);

  const changedFiles = Object.entries(files)
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FILES)
    .map(([f]) => f);

  const lastEditAt = Object.values(files).length ? Math.max(...Object.values(files)) : prior.startedAt;

  return {
    v: 1,
    installId: cfg.installId,
    sessionId: sessionId || 'unknown',
    projectId: projectId(cwd),
    displayName: displayName(cwd),
    tool: tool || 'unknown',
    intent: cfg.shareIntent ? intent : '',
    branch: currentBranch(cwd),
    baseCommit: headCommit(cwd),
    changedFiles,
    lastEditAt,
    updatedAt: now,
    expiresAt: now + PRESENCE_TTL_MS,
  };
}

/**
 * Normalize a path from a hook payload to repo-relative, or null if it falls
 * outside the repo.
 *
 * Both sides are resolved through realpath first: on macOS the temp and /tmp
 * trees are symlinks (/var -> /private/var), and git reports the resolved form
 * while tools report the symlinked one. Comparing them raw silently drops
 * every edit.
 */
export function normalizeFile(filePath, cwd = process.cwd()) {
  if (!filePath || typeof filePath !== 'string') return null;
  const root = repoRoot(cwd);
  if (!root) return null;

  const abs = isAbsolute(filePath) ? filePath : join(cwd, filePath);
  const rel = relative(real(root), real(abs));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return rel;
}

/** realpath, falling back to the input for paths that do not exist yet. */
function real(p) {
  try {
    return realpathSync.native(p);
  } catch {
    // A file being created does not exist yet; resolve its parent instead.
    try {
      return join(realpathSync.native(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

/**
 * A record is only shown if it is well-formed, unexpired, from this project,
 * and not our own. Everything arriving over a ref is treated as untrusted
 * input written by someone else's machine.
 */
export function isRelevant(record, { installId, projectId: pid, now = Date.now() } = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.v !== 1) return false;
  if (typeof record.installId !== 'string') return false;
  if (record.installId === installId) return false;
  if (pid && record.projectId !== pid) return false;
  const expires = Number(record.expiresAt);
  if (!Number.isFinite(expires) || expires < now) return false;
  return true;
}

export function isIdle(record, now = Date.now()) {
  return now - Number(record.lastEditAt || 0) > IDLE_AFTER_MS;
}

/** Files both we and `record` have touched. The whole point of the tool. */
export function overlappingFiles(record, ownFiles) {
  if (!Array.isArray(record.changedFiles) || !ownFiles?.length) return [];
  const own = new Set(ownFiles);
  return record.changedFiles.filter((f) => own.has(f));
}

/**
 * Files we have touched this session — synced state plus anything still
 * queued. Reading the queue matters: an edit made seconds ago has not been
 * drained yet, and a collision warning that arrives a sync cycle late is the
 * one warning that would have been worth having.
 */
export function ownFiles(cwd = process.cwd()) {
  const files = new Set(Object.keys(readSession(cwd)?.files || {}));
  for (const e of peekEvents(cwd)) if (e.file) files.add(e.file);
  return [...files];
}
