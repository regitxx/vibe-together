import { loadConfig, projectId } from './config.js';
import { gitAsync, commitBlob, readBlobAt, listRefs, updateRef, repoRoot } from './git.js';
import { isRelevant } from './presence.js';
import { writePeers } from './store.js';

/**
 * Each participant owns exactly one ref, named by their install id. Nobody
 * ever writes anyone else's ref, so concurrent pushes cannot race — the
 * failure mode that makes a single shared ref unworkable.
 */
export function ownRef(cwd = process.cwd()) {
  const cfg = loadConfig();
  return `${cfg.refPrefix}/${cfg.installId}`;
}

export function refGlob() {
  return `${loadConfig().refPrefix}/*`;
}

/** Publish our record locally, then push. Returns true if the push landed. */
export async function publish(record, cwd = process.cwd()) {
  if (!record) return false;
  const ref = ownRef(cwd);

  const sha = commitBlob(JSON.stringify(record), { cwd, message: 'vibe presence' });
  if (!sha) return false;
  if (!updateRef(ref, sha, cwd)) return false;

  // Force-push our own ref: presence is ephemeral state, not history.
  const res = await gitAsync(['push', '--quiet', 'origin', `+${ref}:${ref}`], { cwd });
  return res !== null;
}

/** Fetch everyone's refs, prune ones that vanished upstream. */
export async function fetchPeers(cwd = process.cwd()) {
  const glob = refGlob();
  const res = await gitAsync(['fetch', '--quiet', '--prune', 'origin', `+${glob}:${glob}`], { cwd });
  return res !== null;
}

/**
 * Read every peer ref present locally and return the valid, unexpired,
 * same-project records belonging to other people.
 */
export function readPeerRecords(cwd = process.cwd()) {
  if (!repoRoot(cwd)) return [];
  const cfg = loadConfig();
  const pid = projectId(cwd);
  const now = Date.now();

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
    if (isRelevant(record, { installId: cfg.installId, projectId: pid, now })) {
      records.push(record);
    }
  }
  records.sort((a, b) => Number(b.lastEditAt || 0) - Number(a.lastEditAt || 0));
  return records;
}

/**
 * One sync cycle: publish ours, fetch theirs, cache the result for the
 * context hook to read without touching the network.
 */
export async function sync(record, cwd = process.cwd()) {
  const pushed = await publish(record, cwd);
  const fetched = await fetchPeers(cwd);
  const peers = readPeerRecords(cwd);
  writePeers(peers, cwd);
  return { pushed, fetched, peers };
}

/** Remove our ref locally and upstream. Used by `vibe leave`. */
export async function retract(cwd = process.cwd()) {
  const ref = ownRef(cwd);
  await gitAsync(['update-ref', '-d', ref], { cwd });
  await gitAsync(['push', '--quiet', 'origin', `:${ref}`], { cwd });
}
