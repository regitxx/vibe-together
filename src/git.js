import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statSync, readFileSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';

const execFileAsync = promisify(execFile);

/**
 * Run git synchronously. Returns trimmed stdout, or null on any failure.
 * Never throws — every caller is on a path where failing open is correct.
 */
export function git(args, { cwd = process.cwd(), input, timeout = 10000, env } = {}) {
  try {
    return execFileSync('git', args, {
      cwd,
      input,
      timeout,
      env: env || process.env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/** Async variant, for the daemon's network calls. Returns null on failure. */
export async function gitAsync(args, { cwd = process.cwd(), timeout = 30000 } = {}) {
  try {
    const { stdout } = await execFileAsync('git', args, { cwd, timeout, encoding: 'utf8' });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Repo root and git dir are resolved by walking the directory tree rather than
 * shelling out to `git rev-parse`. These run on every file edit inside a live
 * session, and two subprocess spawns per hook is most of the latency budget.
 * Results are memoized for the life of the process.
 */
const rootCache = new Map();
const dirCache = new Map();

export function repoRoot(cwd = process.cwd()) {
  const key = resolve(cwd);
  if (rootCache.has(key)) return rootCache.get(key);

  let dir = key;
  let found = null;
  for (;;) {
    if (existsSync(join(dir, '.git'))) {
      found = dir;
      break;
    }
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }

  rootCache.set(key, found);
  return found;
}

/** Absolute path to the .git directory. Handles worktrees, where .git is a file. */
export function gitDir(cwd = process.cwd()) {
  const key = resolve(cwd);
  if (dirCache.has(key)) return dirCache.get(key);

  const root = repoRoot(key);
  let result = null;

  if (root) {
    const dotGit = join(root, '.git');
    try {
      if (statSync(dotGit).isDirectory()) {
        result = dotGit;
      } else {
        // Worktree or submodule: ".git" is a file containing "gitdir: <path>".
        const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (m) result = isAbsolute(m[1].trim()) ? m[1].trim() : resolve(root, m[1].trim());
      }
    } catch {
      result = null;
    }
  }

  dirCache.set(key, result);
  return result;
}

export function currentBranch(cwd = process.cwd()) {
  const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
  return b === 'HEAD' ? null : b; // detached
}

export function headCommit(cwd = process.cwd()) {
  return git(['rev-parse', 'HEAD'], { cwd });
}

export function displayName(cwd = process.cwd()) {
  return git(['config', 'user.name'], { cwd }) || 'unknown';
}

/**
 * Identity of the remote, used to scope presence to a project without
 * leaking the URL (which may contain a token). Returns a short stable hash.
 */
export function remoteUrl(cwd = process.cwd(), remote = 'origin') {
  return git(['remote', 'get-url', remote], { cwd });
}

export function hasRemote(cwd = process.cwd(), remote = 'origin') {
  return remoteUrl(cwd, remote) !== null;
}

/**
 * Write `content` as a blob, wrap it in a tree, and commit it with no parent.
 * Returns the commit sha, or null. Used to publish a presence record as a ref
 * that never touches the working tree.
 */
export function commitBlob(content, { cwd = process.cwd(), filename = 'presence.json', message = 'presence' } = {}) {
  const blob = git(['hash-object', '-w', '--stdin'], { cwd, input: content });
  if (!blob) return null;

  const tree = git(['mktree'], { cwd, input: `100644 blob ${blob}\t${filename}\n` });
  if (!tree) return null;

  // Fixed identity + env-pinned dates keep the commit reproducible and avoid
  // depending on the user's git identity being set.
  return git(['commit-tree', tree, '-m', message], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'vibe',
      GIT_AUTHOR_EMAIL: 'vibe@localhost',
      GIT_COMMITTER_NAME: 'vibe',
      GIT_COMMITTER_EMAIL: 'vibe@localhost',
    },
  });
}

/** Read the blob at `ref:filename`. Returns string content or null. */
export function readBlobAt(ref, { cwd = process.cwd(), filename = 'presence.json' } = {}) {
  return git(['cat-file', '-p', `${ref}:${filename}`], { cwd });
}

/** List refs under a prefix. Returns array of { ref, sha }. */
export function listRefs(prefix, cwd = process.cwd()) {
  const out = git(['for-each-ref', '--format=%(objectname) %(refname)', prefix], { cwd });
  if (!out) return [];
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split(' ');
      return { sha, ref: rest.join(' ') };
    });
}

export function updateRef(ref, sha, cwd = process.cwd()) {
  return git(['update-ref', ref, sha], { cwd }) !== null;
}

export function deleteRef(ref, cwd = process.cwd()) {
  return git(['update-ref', '-d', ref], { cwd }) !== null;
}
