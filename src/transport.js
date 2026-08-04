import { loadConfig, projectId, agentId } from './config.js';
import { gitAsync, commitBlob, readBlobAt, listRefs, updateRef, repoRoot } from './git.js';
import { isRelevant, buildRecords } from './presence.js';
import { writePeers } from './store.js';

/**
 * One ref per running agent session, not per machine. Nobody ever writes
 * anyone else's ref, so concurrent pushes cannot race — including the two
 * agents one person is running side by side.
 */
export function refFor(record) {
  return `${loadConfig().refPrefix}/${record.agentId}`;
}

export function ownRef(cwd = process.cwd(), session) {
  return `${loadConfig().refPrefix}/${agentId(session)}`;
}

export function refGlob() {
  return `${loadConfig().refPrefix}/*`;
}

/** Publish one record. Returns true if the push landed. */
export async function publish(record, cwd = process.cwd()) {
  if (!record) return false;
  const ref = refFor(record);

  const sha = commitBlob(JSON.stringify(record), { cwd, message: 'vibe presence' });
  if (!sha) return false;
  if (!updateRef(ref, sha, cwd)) return false;

  // Force-push our own ref: presence is ephemeral state, not history.
  const res = await gitAsync(['push', '--quiet', 'origin', `+${ref}:${ref}`], { cwd });
  return res !== null;
}

/** Fetch everyone's refs, pruning ones that vanished upstream. */
export async function fetchPeers(cwd = process.cwd()) {
  const glob = refGlob();
  const res = await gitAsync(['fetch', '--quiet', '--prune', 'origin', `+${glob}:${glob}`], { cwd });
  return res !== null;
}

/**
 * Every valid, unexpired, same-project record belonging to an agent other than
 * `session`. Passing no session returns every peer, for the dashboard.
 */
export function readPeerRecords(cwd = process.cwd(), session) {
  if (!repoRoot(cwd)) return [];
  const pid = projectId(cwd);
  const now = Date.now();

  // With a session we exclude exactly that agent, so a second agent on this
  // same machine still shows up. Without one — a caller that does not know
  // which session it is — fall back to excluding everything from this install,
  // which is the safe direction: never mistake your own work for a teammate's.
  const mine = session === undefined || session === null ? null : agentId(session);
  const myInstall = mine ? null : loadConfig().installId;

  const records = [];
  for (const { ref } of listRefs(refGlob(), cwd)) {
    const raw = readBlobAt(ref, { cwd });
    if (!raw || raw.length > 16_384) continue; // ignore implausibly large records
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRelevant(record, { agentId: mine, projectId: pid, now })) continue;
    if (myInstall && record.installId === myInstall) continue;
    records.push(record);
  }
  records.sort((a, b) => Number(b.lastEditAt || 0) - Number(a.lastEditAt || 0));
  return records;
}

/** Local agent sessions, so the dashboard can show "you" separately. */
export function localAgentIds(cwd = process.cwd()) {
  return new Set(buildRecords(cwd, { drain: false }).map((r) => r.agentId));
}

/**
 * One sync cycle: publish every local agent session, fetch everyone else's,
 * and cache the result for the context hook to read without touching network.
 */
export async function sync(cwd = process.cwd()) {
  const records = buildRecords(cwd);
  let pushed = records.length === 0;
  for (const record of records) {
    if (await publish(record, cwd)) pushed = true;
  }

  const fetched = await fetchPeers(cwd);

  // The cache holds *every* agent, local sessions included. Readers filter out
  // their own agentId in memory. Keeping local sessions out of the cache would
  // force the context hook to re-read refs — several git subprocesses on a path
  // that runs before every prompt.
  const seen = new Set(records.map((r) => r.agentId));
  const all = [...records];
  for (const p of readPeerRecords(cwd)) {
    if (!seen.has(p.agentId)) all.push(p);
  }
  writePeers(all, cwd);

  const peers = all.filter((p) => !seen.has(p.agentId));
  return { pushed, fetched, peers, published: records.length };
}

/** Remove our refs locally and upstream. Used by `vibe leave`. */
export async function retract(cwd = process.cwd()) {
  for (const { ref } of listRefs(refGlob(), cwd)) {
    const raw = readBlobAt(ref, { cwd });
    let record;
    try {
      record = JSON.parse(raw || '');
    } catch {
      continue;
    }
    if (record?.installId !== loadConfig().installId) continue;
    await gitAsync(['update-ref', '-d', ref], { cwd });
    await gitAsync(['push', '--quiet', 'origin', `:${ref}`], { cwd });
  }
}
