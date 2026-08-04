#!/usr/bin/env node
/**
 * Hook latency guard.
 *
 * Hooks run synchronously inside a live coding session on every file edit. The
 * number that matters is not wall-clock — that is dominated by Node's own cold
 * start, which we cannot control — but how much *we* add on top of it.
 *
 * Fails the build if our own overhead regresses past the budget.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUDGET_MS = 25; // our overhead above a bare `node -e 0`
const RUNS = 30;

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vibe.js');
const root = mkdtempSync(join(tmpdir(), 'vibe-bench-'));
const repo = join(root, 'repo');
const home = join(root, 'home');

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function percentile(xs, p) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(s.length * p) - 1)];
}

function timeIt(fn) {
  const t = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t) / 1e6;
}

try {
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  git(['init', '--quiet'], repo);
  git(['config', 'user.email', 'bench@example.com'], repo);
  git(['config', 'user.name', 'Bench'], repo);
  writeFileSync(join(repo, 'f.ts'), 'export const x = 1;\n');
  writeFileSync(join(repo, '.vibe'), 'version: 1\n');
  git(['add', '-A'], repo);
  git(['commit', '--quiet', '-m', 'bench'], repo);

  const env = { ...process.env, VIBE_HOME: home, VIBE_NO_DAEMON: '1' };

  const payloads = {
    observe: JSON.stringify({
      hook_event_name: 'PostToolUse',
      cwd: repo,
      tool_name: 'Edit',
      tool_input: { file_path: join(repo, 'f.ts') },
    }),
    context: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: repo }),
  };

  // Warm the filesystem cache so the first run does not skew the median.
  for (const [kind, input] of Object.entries(payloads)) {
    spawnSync(process.execPath, [BIN, 'hook', kind], { input, env, cwd: repo });
  }

  const baseline = [];
  for (let i = 0; i < RUNS; i++) {
    baseline.push(timeIt(() => spawnSync(process.execPath, ['-e', '0'])));
  }
  const base = median(baseline);

  console.log(`node cold start (baseline): ${base.toFixed(1)}ms\n`);

  let failed = false;
  for (const [kind, input] of Object.entries(payloads)) {
    const times = [];
    for (let i = 0; i < RUNS; i++) {
      times.push(timeIt(() => spawnSync(process.execPath, [BIN, 'hook', kind], { input, env, cwd: repo })));
    }
    const med = median(times);
    const p95 = percentile(times, 0.95);
    const overhead = med - base;
    const ok = overhead <= BUDGET_MS;
    if (!ok) failed = true;

    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${kind.padEnd(8)} median ${med.toFixed(1)}ms  p95 ${p95.toFixed(1)}ms  ` +
        `overhead ${overhead.toFixed(1)}ms / ${BUDGET_MS}ms budget`,
    );
  }

  if (failed) {
    console.error(`\nHook overhead exceeded ${BUDGET_MS}ms. Hooks run on every edit; this is a regression.`);
    process.exit(1);
  }
  console.log('\nWithin budget.');
} finally {
  rmSync(root, { recursive: true, force: true });
}
