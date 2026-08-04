/**
 * Hook handlers. These run inside someone's coding session, so the contract is
 * absolute: never throw, never block, never take longer than a few tens of
 * milliseconds, and never write anything to stdout except valid JSON.
 *
 * Claude Code and Codex share the same payload and response shape, so one
 * implementation serves both.
 */

// Only the modules the hot path needs are imported eagerly. `render` is pulled
// in lazily by context() so an edit hook never pays to load it.
import { isEnabledRepo, MAX_CONTEXT_CHARS, sessionKey, agentId } from './config.js';
import { appendEvent, clearSession, readPeers } from './store.js';
import { normalizeFile, ownFiles, ownIntent } from './presence.js';
import { ensureDaemon } from './daemon.js';

/** Cheap expiry check so a stale cache never surfaces a departed agent. */
function isExpired(record, now = Date.now()) {
  const t = Number(record?.expiresAt);
  return !Number.isFinite(t) || t < now;
}

/** Read stdin fully with a hard timeout so a stalled pipe can never hang a session. */
export function readStdin(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let data = '';
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve(data);
      }
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      data += c;
      if (data.length > 1_000_000) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function parse(raw) {
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

/**
 * Pull an edited file path out of a payload. Claude Code reports Edit/Write
 * with tool_input.file_path; Codex reports apply_patch, whose shape varies by
 * version, so several plausible locations are checked before giving up.
 */
export function extractFiles(payload) {
  const input = payload?.tool_input ?? payload?.toolInput ?? {};
  const found = new Set();

  const push = (v) => {
    if (typeof v === 'string' && v.trim() && !v.includes('\n')) found.add(v.trim());
  };

  push(input.file_path);
  push(input.filePath);
  push(input.path);
  push(payload?.file_path);

  for (const key of ['files', 'paths', 'file_paths']) {
    const val = input[key];
    if (Array.isArray(val)) {
      for (const v of val) {
        if (typeof v === 'string') push(v);
        else if (v && typeof v === 'object') push(v.path ?? v.file_path);
      }
    } else if (val && typeof val === 'object') {
      for (const k of Object.keys(val)) push(k);
    }
  }

  // Codex apply_patch sometimes carries a unified diff; read the target paths.
  const patch = input.patch ?? input.input ?? input.diff;
  if (typeof patch === 'string' && patch.length < 200_000) {
    for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) push(m[1]);
    for (const m of patch.matchAll(/^\+\+\+ b\/(.+)$/gm)) push(m[1]);
  }

  return [...found];
}

/** PostToolUse. Records the edit and exits. Must stay on the order of tens of ms. */
export async function observe({ cwd = process.cwd() } = {}) {
  const payload = parse(await readStdin());
  const dir = payload.cwd || cwd;

  if (!isEnabledRepo(dir)) return {};

  const files = extractFiles(payload);
  const at = Date.now();
  const tool = detectTool(payload);

  for (const f of files) {
    const rel = normalizeFile(f, dir);
    if (rel) appendEvent({ file: rel, at, tool, sessionId: payload.session_id }, dir);
  }

  // If nothing parsed as a file we still record liveness, so a teammate shows
  // as present rather than vanishing because of an unrecognised tool shape.
  if (files.length === 0) {
    appendEvent({ at, tool, sessionId: payload.session_id }, dir);
  }

  ensureDaemon(dir);
  return {};
}

/** SessionStart / UserPromptSubmit. Emits teammate context, or nothing. */
export async function context({ cwd = process.cwd() } = {}) {
  const payload = parse(await readStdin());
  const dir = payload.cwd || cwd;
  const event = payload.hook_event_name || 'UserPromptSubmit';

  if (!isEnabledRepo(dir)) return {};

  const session = payload.session_id;

  // Starting a session means a fresh agent context; drop stale file history.
  if (event === 'SessionStart') clearSession(sessionKey(session), dir);

  // Record what this agent has been asked to do, so other agents can notice
  // they are building the same thing even in different files.
  let myIntent = '';
  if (typeof payload.prompt === 'string' && payload.prompt.trim()) {
    const { loadConfig } = await import('./config.js');
    if (loadConfig().shareIntent) {
      const { deriveIntent } = await import('./intent.js');
      myIntent = deriveIntent(payload.prompt);
      if (myIntent) appendEvent({ at: Date.now(), intent: myIntent, sessionId: session }, dir);
    }
  }

  ensureDaemon(dir);

  // Read the cache, not the refs: this runs before every prompt, and walking
  // refs costs several git subprocesses. The cache holds every agent including
  // local sessions, so filtering by our own agentId here is what lets a second
  // agent on this same machine stay visible.
  const { buildContext } = await import('./render.js');
  const me = agentId(session);
  const peers = readPeers(dir).filter((p) => p && p.agentId !== me && !isExpired(p));
  const text = buildContext(peers, ownFiles(dir, session), Date.now(), {
    myIntent: myIntent || ownIntent(dir, session),
  });
  if (!text) return {};

  return {
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: text.slice(0, MAX_CONTEXT_CHARS),
    },
  };
}

/** SessionEnd. Drops our local session state; the ref expires on its own. */
export async function sessionEnd({ cwd = process.cwd() } = {}) {
  const payload = parse(await readStdin());
  const dir = payload.cwd || cwd;
  if (isEnabledRepo(dir)) clearSession(sessionKey(payload.session_id), dir);
  return {};
}

/**
 * Which tool produced this payload. Checked in order of reliability: an
 * explicit field, then the model name, then the tool name (each product has
 * its own edit tool), then environment markers.
 */
function detectTool(payload) {
  if (typeof payload?.tool === 'string') return payload.tool;

  const model = String(payload?.model || '').toLowerCase();
  if (model.includes('claude')) return 'claude-code';
  if (model.includes('gpt') || model.includes('codex') || model.startsWith('o1') || model.startsWith('o3')) return 'codex';

  const toolName = String(payload?.tool_name || '');
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(toolName)) return 'claude-code';
  if (toolName === 'apply_patch') return 'codex';

  if (process.env.CLAUDE_PROJECT_DIR || process.env.CLAUDE_CONFIG_DIR) return 'claude-code';
  if (process.env.CODEX_HOME || process.env.CODEX_SANDBOX) return 'codex';
  return 'unknown';
}
