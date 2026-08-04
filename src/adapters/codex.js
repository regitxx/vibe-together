import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs';

export const NAME = 'Codex';
export const MARKER = 'vibe-together';

export function configDir() {
  return process.env.CODEX_HOME || join(homedir(), '.codex');
}

export function settingsPath() {
  return join(configDir(), 'hooks.json');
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
 * Codex uses the same nesting and the same response contract as Claude Code.
 * The differences that matter: its edit tool is `apply_patch`, there is no
 * `async` flag, and `additionalContextLimit` caps injected context natively.
 */
function entries(cmd) {
  return {
    SessionStart: {
      matcher: 'startup|resume|clear',
      hooks: [
        {
          type: 'command',
          command: `${cmd} hook context`,
          timeout: 5,
          statusMessage: 'Checking team activity',
          additionalContextLimit: 400,
        },
      ],
    },
    UserPromptSubmit: {
      hooks: [
        {
          type: 'command',
          command: `${cmd} hook context`,
          timeout: 5,
          additionalContextLimit: 400,
        },
      ],
    },
    PostToolUse: {
      matcher: 'apply_patch|shell',
      hooks: [{ type: 'command', command: `${cmd} hook observe`, timeout: 5 }],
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

  const config = read(path);
  config.hooks ||= {};

  for (const [event, entry] of Object.entries(entries(cmd))) {
    const list = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const kept = list.filter((e) => !isOurs(e));
    kept.push(entry);
    config.hooks[event] = kept;
  }

  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
  return { path, backup: `${path}.vibe-backup` };
}

export function uninstall() {
  const path = settingsPath();
  if (!existsSync(path)) return { path, removed: 0 };

  const config = read(path);
  if (!config.hooks) return { path, removed: 0 };

  let removed = 0;
  for (const event of Object.keys(config.hooks)) {
    const list = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const kept = list.filter((e) => {
      if (isOurs(e)) {
        removed++;
        return false;
      }
      return true;
    });
    if (kept.length) config.hooks[event] = kept;
    else delete config.hooks[event];
  }
  if (Object.keys(config.hooks).length === 0) delete config.hooks;

  writeFileSync(path, JSON.stringify(config, null, 2) + '\n');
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

/** Surfaced during setup — this step cannot be automated away. */
export const notes = ['Run /hooks inside Codex and trust "vibe" to activate them.'];
