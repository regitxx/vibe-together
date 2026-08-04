import { createServer } from 'node:http';
import { execFile } from 'node:child_process';

import { PAGE } from './page.js';
import { isEnabledRepo } from '../config.js';
import { repoRoot, remoteUrl } from '../git.js';
import { buildRecords, ownFiles, isIdle, overlappingFiles } from '../presence.js';
import { readPeerRecords } from '../transport.js';
import { peekEvents } from '../store.js';
import { sanitize } from '../render.js';
import { ensureDaemon } from '../daemon.js';

const REFRESH_MS = 3000;

function projectLabel(cwd) {
  const url = remoteUrl(cwd);
  const m = url?.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
  if (m) return m[1];
  const root = repoRoot(cwd);
  return root ? root.split('/').pop() : 'this repo';
}

/**
 * Build the view model. Every string that came off a peer ref is sanitized
 * here, before it can reach a browser — the page inserts values with
 * textContent only, and this is the second layer.
 */
export function snapshot(cwd = process.cwd()) {
  const now = Date.now();

  // Local agent sessions first: everything running on this machine is "you",
  // even when that is two agents at once.
  const locals = buildRecords(cwd, { drain: false });
  const localIds = new Set(locals.map((r) => r.agentId));
  const peers = readPeerRecords(cwd).filter((p) => !localIds.has(p.agentId));
  const mineList = ownFiles(cwd);

  const people = locals.map((self) => ({
    id: self.agentId,
    self: true,
    name: locals.length > 1 ? `You (${sanitize(self.tool, 16)})` : 'You',
    tool: sanitize(self.tool, 16),
    branch: sanitize(self.branch, 48),
    intent: sanitize(self.intent, 120),
    files: self.changedFiles.map((f) => sanitize(f, 120)),
    collides: [],
    lastEditAt: self.lastEditAt,
    idle: isIdle(self, now),
  }));

  const collisions = [];
  for (const p of peers) {
    const overlap = overlappingFiles(p, mineList).map((f) => sanitize(f, 120));
    const name = sanitize(p.displayName, 40) || 'a teammate';
    if (overlap.length) collisions.push({ who: name, files: overlap });
    people.push({
      id: sanitize(p.agentId, 40),
      self: false,
      name,
      tool: sanitize(p.tool, 16),
      branch: sanitize(p.branch, 48),
      intent: sanitize(p.intent, 120),
      files: (Array.isArray(p.changedFiles) ? p.changedFiles : []).slice(0, 5).map((f) => sanitize(f, 120)),
      collides: overlap,
      lastEditAt: Number(p.lastEditAt) || now,
      idle: isIdle(p, now),
    });
  }

  // Mark colliding files on our own rows too, so the pairing is visible.
  const contested = new Set(collisions.flatMap((c) => c.files));
  for (const me of people) {
    if (me.self) me.collides = me.files.filter((f) => contested.has(f));
  }

  people.sort((a, b) => (a.self ? -1 : b.self ? 1 : b.lastEditAt - a.lastEditAt));

  return { now, repo: projectLabel(cwd), people, collisions };
}

function open(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  execFile(cmd, [url], () => {});
}

/** Always returns a promise, so setup failures surface as rejections. */
export async function serve({ cwd = process.cwd(), port = 4300, autoOpen = true } = {}) {
  if (!repoRoot(cwd)) throw new Error('not inside a git repository');
  if (!isEnabledRepo(cwd)) throw new Error('vibe is not enabled here — run `vibe enable`');

  ensureDaemon(cwd);

  const clients = new Set();

  const server = createServer((req, res) => {
    // Bound to loopback, but a browser page on any origin could still poke it;
    // presence is not secret, yet there is no reason to hand it out.
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.url === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      const send = () => {
        try {
          res.write(`data: ${JSON.stringify(snapshot(cwd))}\n\n`);
        } catch {
          /* client vanished */
        }
      };
      send();
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (req.url === '/' || req.url === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(PAGE);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  const timer = setInterval(() => {
    if (clients.size === 0) return;
    const payload = `data: ${JSON.stringify(snapshot(cwd))}\n\n`;
    for (const res of clients) {
      try {
        res.write(payload);
      } catch {
        clients.delete(res);
      }
    }
  }, REFRESH_MS);
  timer.unref?.();

  return new Promise((resolve, reject) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`port ${port} is in use — try \`vibe ui --port ${port + 1}\``));
      } else reject(err);
    });
    server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}`;
      if (autoOpen) open(url);
      resolve({ url, server, close: () => { clearInterval(timer); server.close(); } });
    });
  });
}
