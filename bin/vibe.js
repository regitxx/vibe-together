#!/usr/bin/env node
/**
 * Entry point. Hook subcommands are dispatched before anything heavy is
 * imported, because they run on every file edit inside a live coding session.
 *
 * The contract for hooks: always exit 0, always print valid JSON (or nothing),
 * never let an error reach the host tool. A broken vibe must never break
 * someone's session.
 */

const argv = process.argv.slice(2);
const cmd = argv[0];

async function runHook(kind) {
  let result = {};
  try {
    const hooks = await import('../src/hooks.js');
    const fn = { observe: hooks.observe, context: hooks.context, 'session-end': hooks.sessionEnd }[kind];
    if (fn) result = (await fn()) || {};
  } catch {
    result = {};
  }
  try {
    if (result && Object.keys(result).length) process.stdout.write(JSON.stringify(result));
  } catch {
    /* nothing we can do, and nothing we should say */
  }
  process.exit(0);
}

if (cmd === 'hook') {
  // Guard against a hung host pipe leaving a process behind.
  const bail = setTimeout(() => process.exit(0), 8000);
  bail.unref();
  runHook(argv[1]);
} else if (cmd === 'mcp') {
  // Long-lived stdio server; nothing may be written to stdout but JSON-RPC.
  const { runMcp } = await import('../src/mcp/server.js');
  runMcp(process.cwd());
} else {
  const { main } = await import('../src/cli.js');
  main(argv).catch((err) => {
    process.stderr.write(`vibe: ${err?.message || err}\n`);
    process.exit(1);
  });
}
