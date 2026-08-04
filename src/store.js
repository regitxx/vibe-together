import { join } from 'node:path';
import { appendFileSync, readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, mkdirSync, readdirSync } from 'node:fs';

import { repoStateDir } from './config.js';

const EVENTS = 'events.jsonl';
const PEERS = 'peers.json';


/** Keep the hot-path log bounded even if the daemon never runs. */
const MAX_EVENT_BYTES = 512 * 1024;

function path(name, cwd) {
  const dir = repoStateDir(cwd);
  return dir ? join(dir, name) : null;
}

/**
 * Append one edit event. This is the hot path — called from a hook on every
 * file write — so it does exactly one syscall and never reads or parses.
 */
export function appendEvent(event, cwd = process.cwd()) {
  const p = path(EVENTS, cwd);
  if (!p) return false;
  try {
    appendFileSync(p, JSON.stringify(event) + '\n');
    return true;
  } catch {
    return false;
  }
}

/** Read and clear the event log atomically enough for a single writer per repo. */
export function drainEvents(cwd = process.cwd()) {
  const p = path(EVENTS, cwd);
  if (!p || !existsSync(p)) return [];

  const tmp = `${p}.draining`;
  try {
    renameSync(p, tmp);
  } catch {
    return [];
  }

  let lines = [];
  try {
    lines = readFileSync(tmp, 'utf8').split('\n').filter(Boolean);
  } catch {
    lines = [];
  }
  try {
    unlinkSync(tmp);
  } catch {
    /* best effort */
  }

  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      /* skip malformed line rather than losing the whole batch */
    }
  }
  return events;
}

/** Non-destructive read, used by `vibe` when no daemon has drained yet. */
export function peekEvents(cwd = process.cwd()) {
  const p = path(EVENTS, cwd);
  if (!p || !existsSync(p)) return [];
  try {
    if (readFileSync(p).length > MAX_EVENT_BYTES) {
      writeFileSync(p, '');
      return [];
    }
    return readFileSync(p, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Peer presence cache. Written by the daemon, read by the context hook. */
export function readPeers(cwd = process.cwd()) {
  const p = path(PEERS, cwd);
  if (!p || !existsSync(p)) return [];
  try {
    const data = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

export function writePeers(peers, cwd = process.cwd()) {
  const p = path(PEERS, cwd);
  if (!p) return false;
  try {
    const tmp = `${p}.tmp`;
    writeFileSync(tmp, JSON.stringify(peers));
    renameSync(tmp, p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Per-session state: which files this agent has touched and what it is doing.
 * Stored one file per session, because two agents can be running in this same
 * repo at the same time and must not overwrite each other.
 */
function sessionPath(key, cwd) {
  const dir = repoStateDir(cwd);
  if (!dir) return null;
  const sub = join(dir, 'sessions');
  try {
    mkdirSync(sub, { recursive: true });
  } catch {
    return null;
  }
  return join(sub, `${key}.json`);
}

export function readSession(key, cwd = process.cwd()) {
  const p = sessionPath(key, cwd);
  if (!p || !existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

export function writeSession(key, session, cwd = process.cwd()) {
  const p = sessionPath(key, cwd);
  if (!p) return false;
  try {
    writeFileSync(p, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

export function clearSession(key, cwd = process.cwd()) {
  const p = sessionPath(key, cwd);
  if (!p) return;
  try {
    unlinkSync(p);
  } catch {
    /* already gone */
  }
}

/** Every session key with local state in this repo. */
export function listSessions(cwd = process.cwd()) {
  const dir = repoStateDir(cwd);
  if (!dir) return [];
  try {
    return readdirSync(join(dir, 'sessions'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => f.slice(0, -5));
  } catch {
    return [];
  }
}
