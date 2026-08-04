import { relative, isAbsolute, join, dirname, basename } from 'node:path';
import { realpathSync } from 'node:fs';

import { PRESENCE_TTL_MS, IDLE_AFTER_MS, projectId, loadConfig, sessionKey, agentId } from './config.js';
import { repoRoot, currentBranch, headCommit, displayName } from './git.js';
import { drainEvents, peekEvents, readSession, writeSession, listSessions } from './store.js';

/** Most recent files to carry in a record. Keeps refs small and output readable. */
const MAX_FILES = 8;

/**
 * Build one presence record per *agent session* active in this repo.
 *
 * Not one per machine: a single person routinely runs Claude Code and Codex at
 * the same time on the same repo, and those two agents need to see each other
 * exactly as if they were on different laptops.
 */
export function buildRecords(cwd = process.cwd(), { drain = true } = {}) {
  const root = repoRoot(cwd);
  if (!root) return [];

  const cfg = loadConfig();
  const now = Date.now();

  // Fold new events into whichever session produced them.
  const events = drain ? drainEvents(cwd) : peekEvents(cwd);
  const touched = new Set(listSessions(cwd));

  const byKey = new Map();
  for (const e of events) {
    const key = sessionKey(e.sessionId);
    touched.add(key);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(e);
  }

  const records = [];
  for (const key of touched) {
    const prior = readSession(key, cwd) || { files: {}, startedAt: now };
    const files = { ...prior.files };
    let tool = prior.tool || null;
    let sessionId = prior.sessionId || null;
    let intent = prior.intent || '';

    for (const e of byKey.get(key) || []) {
      if (e.file) files[e.file] = Math.max(files[e.file] || 0, e.at || now);
      if (e.tool) tool = e.tool;
      if (e.sessionId) sessionId = e.sessionId;
      if (e.intent) intent = e.intent;
    }

    for (const [f, at] of Object.entries(files)) {
      if (now - at > PRESENCE_TTL_MS) delete files[f];
    }

    const lastEditAt = Object.values(files).length
      ? Math.max(...Object.values(files))
      : prior.lastEditAt || prior.startedAt || now;

    // A session with nothing recent left is finished; stop publishing it.
    if (now - lastEditAt > PRESENCE_TTL_MS) continue;

    if (drain) writeSession(key, { ...prior, files, tool, sessionId, intent, lastEditAt, updatedAt: now }, cwd);

    records.push({
      v: 1,
      agentId: agentId(sessionId, cfg.installId),
      installId: cfg.installId,
      sessionId: sessionId || 'unknown',
      projectId: projectId(cwd),
      displayName: displayName(cwd),
      tool: tool || 'unknown',
      intent: cfg.shareIntent ? intent : '',
      branch: currentBranch(cwd),
      baseCommit: headCommit(cwd),
      changedFiles: Object.entries(files)
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_FILES)
        .map(([f]) => f),
      lastEditAt,
      updatedAt: now,
      expiresAt: now + PRESENCE_TTL_MS,
    });
  }

  return records;
}

/** The record for one specific session, or the most recent one. */
export function buildRecord(cwd = process.cwd(), opts = {}) {
  const { session, ...rest } = opts;
  const records = buildRecords(cwd, rest);
  if (!records.length) return null;
  if (session) {
    const key = sessionKey(session);
    return records.find((r) => r.agentId.endsWith(`-${key}`)) || null;
  }
  return records.sort((a, b) => b.lastEditAt - a.lastEditAt)[0];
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
    try {
      return join(realpathSync.native(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
}

/**
 * A record is shown only if it is well-formed, unexpired, from this project,
 * and belongs to a *different agent session* — which is what lets two agents on
 * one machine see each other.
 */
export function isRelevant(record, { agentId: mine, projectId: pid, now = Date.now() } = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.v !== 1) return false;
  if (typeof record.agentId !== 'string') return false;
  if (mine && record.agentId === mine) return false;
  if (pid && record.projectId !== pid) return false;
  const expires = Number(record.expiresAt);
  if (!Number.isFinite(expires) || expires < now) return false;
  return true;
}

export function isIdle(record, now = Date.now()) {
  return now - Number(record.lastEditAt || 0) > IDLE_AFTER_MS;
}

/** Files both we and `record` have touched. */
export function overlappingFiles(record, ownFiles) {
  if (!Array.isArray(record.changedFiles) || !ownFiles?.length) return [];
  const own = new Set(ownFiles);
  return record.changedFiles.filter((f) => own.has(f));
}

/**
 * Files this session has touched — synced state plus anything still queued.
 * Reading the queue matters: an edit made seconds ago has not been drained yet,
 * and a collision warning that arrives a cycle late is the one that mattered.
 */
export function ownFiles(cwd = process.cwd(), session) {
  const key = session === undefined ? null : sessionKey(session);
  const files = new Set();

  for (const k of listSessions(cwd)) {
    if (key && k !== key) continue;
    for (const f of Object.keys(readSession(k, cwd)?.files || {})) files.add(f);
  }
  for (const e of peekEvents(cwd)) {
    if (!e.file) continue;
    if (key && sessionKey(e.sessionId) !== key) continue;
    files.add(e.file);
  }
  return [...files];
}

/** Latest intent for a session, including anything not yet drained. */
export function ownIntent(cwd = process.cwd(), session) {
  const key = sessionKey(session);
  let intent = readSession(key, cwd)?.intent || '';
  for (const e of peekEvents(cwd)) {
    if (e.intent && sessionKey(e.sessionId) === key) intent = e.intent;
  }
  return intent;
}
