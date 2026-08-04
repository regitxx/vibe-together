import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, writeFileSync, unlinkSync, openSync } from 'node:fs';

import { SYNC_INTERVAL_MS, PRESENCE_TTL_MS, repoStateDir, isEnabledRepo } from './config.js';
import { buildRecord } from './presence.js';
import { sync } from './transport.js';
import { hasRemote } from './git.js';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vibe.js');

function lockPath(cwd) {
  const dir = repoStateDir(cwd);
  return dir ? join(dir, 'daemon.lock') : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Returns the running daemon's pid for this repo, or null. */
export function daemonPid(cwd = process.cwd()) {
  const p = lockPath(cwd);
  if (!p || !existsSync(p)) return null;
  try {
    const { pid, at } = JSON.parse(readFileSync(p, 'utf8'));
    if (!alive(pid)) return null;
    // A lock older than the TTL with a live pid is almost certainly a reused
    // pid from an unrelated process; ignore it rather than trusting it.
    if (Date.now() - at > PRESENCE_TTL_MS * 4) return null;
    return pid;
  } catch {
    return null;
  }
}

/**
 * Start the sync daemon if it is not already running for this repo. Called
 * from hooks, so it must return immediately and never block the session.
 */
export function ensureDaemon(cwd = process.cwd()) {
  try {
    if (process.env.VIBE_NO_DAEMON) return null;
    if (!isEnabledRepo(cwd)) return null;
    const existing = daemonPid(cwd);
    if (existing) return existing;
    // Deliberately not checking for a remote here: that costs a git subprocess
    // on a path that runs after every edit. The daemon checks once, itself.

    const out = openSync('/dev/null', 'a');
    const child = spawn(process.execPath, [BIN, 'daemon', '--repo', cwd], {
      detached: true,
      stdio: ['ignore', out, out],
      cwd,
    });
    child.unref();
    return child.pid;
  } catch {
    return null;
  }
}

export function stopDaemon(cwd = process.cwd()) {
  const pid = daemonPid(cwd);
  if (!pid) return false;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  const p = lockPath(cwd);
  try {
    if (p) unlinkSync(p);
  } catch {
    /* best effort */
  }
  return true;
}

/**
 * The daemon loop. All network I/O lives here — never in a hook. Exits on its
 * own once the repo has been quiet for a full TTL, so nothing lingers.
 */
export async function runDaemon(cwd = process.cwd(), { once = false } = {}) {
  const p = lockPath(cwd);
  if (!p) return;

  if (daemonPid(cwd)) return; // someone beat us to it
  writeFileSync(p, JSON.stringify({ pid: process.pid, at: Date.now() }));

  const cleanup = () => {
    try {
      const held = JSON.parse(readFileSync(p, 'utf8'));
      if (held.pid === process.pid) unlinkSync(p);
    } catch {
      /* best effort */
    }
  };
  process.on('exit', cleanup);
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));

  let lastActivity = Date.now();

  const tick = async () => {
    if (!isEnabledRepo(cwd)) return false;
    const record = buildRecord(cwd);
    if (!record) return false;

    if (record.changedFiles.length) lastActivity = Date.now();
    await sync(record, cwd);

    // Refresh the lock timestamp so a long-lived daemon is not mistaken for stale.
    try {
      writeFileSync(p, JSON.stringify({ pid: process.pid, at: Date.now() }));
    } catch {
      /* best effort */
    }
    return true;
  };

  await tick();
  if (once) return;

  await new Promise((resolve) => {
    const timer = setInterval(async () => {
      try {
        const ok = await tick();
        if (!ok || Date.now() - lastActivity > PRESENCE_TTL_MS) {
          clearInterval(timer);
          resolve();
        }
      } catch {
        // A failed cycle is not fatal — offline is a normal state.
      }
    }, SYNC_INTERVAL_MS);
  });
}
