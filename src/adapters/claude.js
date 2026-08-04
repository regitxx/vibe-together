import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';

export const NAME = 'Claude Code';
export const MARKER = 'vibe-together';

export function configDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

export function settingsPath() {
  return join(configDir(), 'settings.json');
}

export function detect() {
  return existsSync(configDir());
}

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

/**
 * Hooks are keyed by our marker command so install is idempotent and uninstall
 * can find exactly what we added — never touching the user's own hooks.
 */
function entries(cmd) {
  return {
    SessionStart: {
      matcher: 'startup|resume|clear',
      hooks: [{ type: 'command', command: `${cmd} hook context`, timeout: 5 }],
    },
    UserPromptSubmit: {
      hooks: [{ type: 'command', command: `${cmd} hook context`, timeout: 5 }],
    },
    PostToolUse: {
      matcher: 'Edit|Write|MultiEdit|NotebookEdit',
      // async keeps this entirely off the critical path in Claude Code.
      hooks: [{ type: 'command', command: `${cmd} hook observe`, async: true }],
    },
    SessionEnd: {
      hooks: [{ type: 'command', command: `${cmd} hook session-end`, timeout: 3 }],
    },
  };
}

function isOurs(entry) {
  return JSON.stringify(entry ?? '').includes(MARKER);
}

export function install(cmd) {
  const path = settingsPath();
  mkdirSync(configDir(), { recursive: true });
  if (existsSync(path)) copyFileSync(path, `${path}.vibe-backup`);

  const settings = read(path);
  settings.hooks ||= {};

  for (const [event, entry] of Object.entries(entries(cmd))) {
    const list = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    const kept = list.filter((e) => !isOurs(e));
    kept.push(entry);
    settings.hooks[event] = kept;
  }

  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n');
  return { path, backup: `${path}.vibe-backup` };
}

export function uninstall() {
  const path = settingsPath();
  if (!existsSync(path)) return { path, removed: 0 };

  const settings = read(path);
  if (!settings.hooks) return { path, removed: 0 };

  let removed = 0;
  for (const event of Object.keys(settings.hooks)) {
    const list = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : [];
    const kept = list.filter((e) => {
      if (isOurs(e)) {
        removed++;
        return false;
      }
      return true;
    });
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;

  writeFileSync(path, JSON.stringify(settings, null, 2) + '\n');
  return { path, removed };
}

export function isInstalled() {
  const path = settingsPath();
  if (!existsSync(path)) return false;
  try {
    return readFileSync(path, 'utf8').includes(MARKER);
  } catch {
    return false;
  }
}

export const notes = [];
