# How people integrate — the simple version

## The one sentence

> **Git already tells you what everyone *did*. This tells you what everyone is *doing right now*. That's the only thing it adds.**

Everything below follows from refusing to add anything else.

## What I cut, and why

| Cut | Why it was unnecessary |
|---|---|
| Per-repo install | Install once per person, ever. Global hook that no-ops unless the repo opted in. |
| Accounts / signup / invites | **Push access to the repo IS membership.** Git already decided who's on the team. |
| "Intents" as a new concept | Branch names are intents. `ali/auth-refactor` already says it. |
| Task board / kanban / claims | Nobody claims anything. You just work; others see it. |
| Relay server | Git refs only. No backend, no hosting, no trust ask. |
| MCP server | Hooks already do it. MCP is a v2 fallback for other tools. |
| Daemon | Fire-and-forget background process. Nothing to install or supervise. |
| Intent confirmation UX | Zero prompts. Zero keystrokes. If it needs input, it's wrong. |

## The whole thing, for a user

**Once, ever:**
```bash
npx vibe setup
```
Detects Claude Code / Codex / Cursor, writes one global hook per tool, takes your name from `git config`. ~15 seconds. Never run again.

**Per project: nothing.**
```bash
git clone <repo>
```
The repo has a `.vibe` file committed. Your global hook sees it and switches on. You're in. If you can push, you're on the team.

**Then just work.** Open Claude Code, or Codex, or Cursor. Nothing changes. No new app, no new tab, no new habit.

## What people actually experience

**Their AI just knows.** Bea asks Codex to add rate limiting. Before Codex sees her prompt, one line got injected:

```
[team] Ali is editing auth/login.ts right now (25m, branch ali/auth-refactor)
```

Codex plans around it. Bea never typed anything, never opened anything, never knew.

**And one screen when they want it** — `vibe` in any terminal:

```
  repo: acme/api                                    3 online

  ● Ali      auth/login.ts, auth/session.ts         25m   ali/auth-refactor
  ● Bea      api/ratelimit.ts                        4m   bea/ratelimit
  ○ Cem      —                                      idle  (pushed 20m ago: middleware sig change)

  ⚠  you and Ali are both in auth/session.ts
```

That's the entire UI. No columns, no cards, no statuses to drag. If it grows a second screen, something went wrong.

## How it works underneath

Two files, one ref.

**`observe`** — fires when the AI edits a file. Appends `{who, file, branch, time}` to a local log and exits. Metadata only: no code, no diffs, no prompts. Costs nothing (`async: true` on Claude Code; detached process elsewhere).

**`context`** — fires on session start and on each prompt. Reads a local cache, emits one or two lines. Never touches the network.

**`refs/vibe/live`** — a single git ref, pushed and fetched every ~15s by a background process. Lives outside `refs/heads`, so it never touches anyone's working tree and never causes a merge conflict. Entries expire after 30 minutes.

No server. No database. No account. Your git remote — GitHub, GitLab, self-hosted, whatever you already use — is the entire backend.

## On "join from the accounts where they use AI"

You don't want to link Claude or OpenAI accounts, even though that's the intuitive read. Three reasons:

1. **It doesn't buy anything.** Their AI runs on their machine and the hooks already see everything needed.
2. **It's a hard sell.** "Connect your Anthropic account" is exactly the moment people close the tab.
3. **Git identity is already better.** Everyone on the team has one, it's already the permission boundary for the repo, and it's already how they push.

So: **your git identity is your identity, and the repo is the team.** There is no second account system. That's simpler than what you asked for, and it's the same outcome — people join from wherever they already work, and it all converges on the one git.

## Someone with no AI at all

They show up on the board anyway. The background process watches the working tree, so a person typing Go by hand appears next to the agent users. Nothing to install beyond `npx vibe setup`.

## The one unavoidable friction

Codex won't run hooks until you trust them via its `/hooks` command. Security default, can't be designed away. So say it out loud instead of letting people hit a silent no-op:

```
✓ Claude Code ready
✓ Cursor ready
! Codex — run /hooks in Codex and trust "vibe" to finish
```

Claude Code and Cursor have no equivalent step.

## Rules that keep it simple

1. **Zero prompts.** The product never asks anyone anything. If a feature needs user input, cut the feature.
2. **Fail open, silently.** Broken hook, dead network, stale cache → emit nothing, session unaffected. Never break someone's flow to report a coordination problem.
3. **Nothing wrong, ever.** Stale data is worse than no data. Someone burned once by a bad warning uninstalls.
4. **One screen.** If it needs a second screen, you've rebuilt Jira.
