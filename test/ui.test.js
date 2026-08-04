import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'vibe.js');
const ESC = String.fromCharCode(27);

let root, remote, ali, bea;

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
}

function run(person, args) {
  return execFileSync(process.execPath, [BIN, ...args], {
    cwd: person.repo,
    encoding: 'utf8',
    env: { ...process.env, VIBE_HOME: person.home, VIBE_NO_DAEMON: '1', NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function hook(person, kind, payload) {
  execFileSync(process.execPath, [BIN, 'hook', kind], {
    cwd: person.repo,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, VIBE_HOME: person.home, VIBE_NO_DAEMON: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function person(name, display) {
  const home = join(root, `${name}-home`);
  const repo = join(root, name);
  mkdirSync(home, { recursive: true });
  git(['clone', '--quiet', remote, repo], root);
  git(['config', 'user.email', `${name}@t.local`], repo);
  git(['config', 'user.name', display], repo);
  return { name, home, repo };
}

before(() => {
  root = mkdtempSync(join(tmpdir(), 'vibe-ui-'));
  remote = join(root, 'remote.git');
  git(['init', '--quiet', '--bare', remote], root);

  const seed = join(root, 'seed');
  mkdirSync(seed);
  git(['init', '--quiet'], seed);
  git(['config', 'user.email', 's@t.local'], seed);
  git(['config', 'user.name', 'Seed'], seed);
  mkdirSync(join(seed, 'auth'), { recursive: true });
  writeFileSync(join(seed, 'auth', 'login.ts'), 'x\n');
  writeFileSync(join(seed, 'other.ts'), 'x\n');
  writeFileSync(join(seed, '.vibe'), 'version: 1\n');
  git(['add', '-A'], seed);
  git(['commit', '--quiet', '-m', 'seed'], seed);
  git(['remote', 'add', 'origin', remote], seed);
  git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], seed);

  // Ali's display name is hostile on purpose.
  ali = person('ali', `${ESC}[31m<img src=x onerror=alert(1)>Ali`);
  bea = person('bea', 'Bea');
});

after(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

async function snapshotFor(p) {
  const prev = process.env.VIBE_HOME;
  process.env.VIBE_HOME = p.home;
  try {
    // Fresh import per call: config caches the install id per process.
    const mod = await import(`../src/ui/server.js?t=${Math.random()}`);
    return mod.snapshot(p.repo);
  } finally {
    if (prev === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = prev;
  }
}

test('snapshot reports an empty repo without throwing', async () => {
  const snap = await snapshotFor(bea);
  assert.ok(snap.repo);
  assert.ok(Array.isArray(snap.people));
  assert.deepEqual(snap.collisions, []);
});

test('snapshot surfaces a teammate and marks the collision', async () => {
  git(['checkout', '--quiet', '-b', 'ali/auth'], ali.repo);
  hook(ali, 'observe', {
    hook_event_name: 'PostToolUse',
    cwd: ali.repo,
    model: 'claude-opus-5',
    tool_name: 'Edit',
    tool_input: { file_path: join(ali.repo, 'auth', 'login.ts') },
  });
  run(ali, ['sync']);

  hook(bea, 'observe', {
    hook_event_name: 'PostToolUse',
    cwd: bea.repo,
    model: 'gpt-5-codex',
    tool_name: 'apply_patch',
    tool_input: { patch: '*** Begin Patch\n*** Update File: auth/login.ts\n@@\n+x\n*** End Patch' },
  });
  run(bea, ['sync']);

  const snap = await snapshotFor(bea);
  const them = snap.people.find((p) => !p.self);

  assert.ok(them, 'teammate missing from snapshot');
  assert.ok(them.files.includes('auth/login.ts'));
  assert.equal(them.branch, 'ali/auth');
  assert.equal(them.tool, 'claude-code');
  assert.equal(snap.collisions.length, 1);
  assert.deepEqual(snap.collisions[0].files, ['auth/login.ts']);

  const me = snap.people.find((p) => p.self);
  assert.ok(me.collides.includes('auth/login.ts'), 'own row not marked as colliding');
});

test('hostile display names are neutralised before reaching the browser', async () => {
  const snap = await snapshotFor(bea);
  const them = snap.people.find((p) => !p.self);
  const serialized = JSON.stringify(snap);

  assert.ok(!serialized.includes(ESC), 'ANSI escape survived into the payload');
  assert.ok(!them.name.includes('<'), 'angle bracket survived');
  assert.ok(!them.name.includes('>'), 'angle bracket survived');
  assert.ok(!serialized.includes('<img'), 'markup survived into the payload');
  assert.ok(them.name.includes('Ali'), 'legible part of the name was lost');
});

test('the page never interpolates record data into HTML', async () => {
  const { PAGE } = await import('../src/ui/page.js');
  // Guard against a future edit reintroducing innerHTML on untrusted values.
  assert.ok(!/\.innerHTML\s*=/.test(PAGE), 'page assigns innerHTML somewhere');
  assert.ok(!/insertAdjacentHTML/.test(PAGE), 'page uses insertAdjacentHTML');
  assert.ok(/textContent/.test(PAGE), 'page should build nodes with textContent');
});

test('the server refuses to start outside an enabled repo', async () => {
  const plain = join(root, 'plain');
  git(['clone', '--quiet', remote, plain], root);
  execFileSync('rm', [join(plain, '.vibe')]);

  const { serve } = await import('../src/ui/server.js');
  await assert.rejects(() => serve({ cwd: plain, port: 4399, autoOpen: false }), /not enabled/);
});

test('the server binds loopback only and serves the page and event stream', async () => {
  const prev = process.env.VIBE_HOME;
  process.env.VIBE_HOME = bea.home;
  const { serve } = await import(`../src/ui/server.js?t=${Math.random()}`);
  const { url, close } = await serve({ cwd: bea.repo, port: 4398, autoOpen: false });
  try {
    assert.match(url, /^http:\/\/127\.0\.0\.1:4398$/);

    const page = await fetch(url).then((r) => r.text());
    assert.match(page, /<title>vibe<\/title>/);

    const res = await fetch(`${url}/events`);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body.getReader();
    const { value } = await reader.read();
    const chunk = new TextDecoder().decode(value);
    assert.match(chunk, /^data: \{/);
    const payload = JSON.parse(chunk.replace(/^data: /, '').trim());
    assert.ok(Array.isArray(payload.people));
    await reader.cancel();

    assert.equal((await fetch(`${url}/nope`)).status, 404);
  } finally {
    close();
    if (prev === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = prev;
  }
});
