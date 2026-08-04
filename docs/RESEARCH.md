# Multi-human, multi-AI coding collaboration — research & architecture

_Research date: 2026-08-03_

## 1. The problem is real and independently validated

The strongest confirmation comes from GitHub Next. Maggie Appleton's talk **"One Developer, Two Dozen Agents, Zero Alignment"** reports that developers using agents ship ~5 features/day versus ~0.5 before — roughly 10x individual output — while teams drown in *duplicate effort, wasted work, and context-free code review*.

Her framing is the one that matters:

> The bottleneck has shifted from implementation to alignment. The hard question is no longer *how* to build something, but *whether it should be built at all* — and whether someone else is already building it.

Every current agent tool optimizes the wrong variable. They make one person faster. The cost lands on everyone else.

This matches your description exactly: communication happens via PRs, MD files, and manually re-pasted messages, none of which are live.

## 2. Landscape — what already exists

| Tool | What it does | Why it doesn't solve your problem |
|---|---|---|
| **ACE** (GitHub Next) | Multiplayer chat-driven workspace; humans + agents share cloud microVMs | Research prototype. Requires the whole team to migrate into GitHub's cloud environment. Not bring-your-own-agent, not bring-your-own-machine. |
| **swarm-protocol** ([phuryn](https://github.com/phuryn/swarm-protocol)) | **Closest prior art.** MCP server, 19 tools: intents, claims, signals, conflict checks, context packages. Explicitly targets multi-human teams. | No git integration at all. Polling only, no real-time. Advisory-only. No UI ("No UI. No sprints. No Jira."). Trust-based auth. **Critically: depends on the agent voluntarily calling `claim_work`.** |
| **Conductor / Forge / Intent / Multica** | 1 human, N agents, worktree isolation, dashboard | Single-player. No cross-human layer. |
| **Claude Code Agent Teams** | Shared task list, P2P messaging, file locking | All inside *one* Claude Code session on *one* machine. Not cross-human, not cross-vendor. |
| **grit** ([rtk-ai](https://github.com/rtk-ai/grit)) | AST/function-level locking, worktrees, SQLite registry | Explicitly "designed exclusively for AI agents, not human developers." |
| **wit** ([amaar-mc](https://github.com/amaar-mc/wit)) | Symbol-level locking via tree-sitter WASM, 12 JSON-RPC methods | A locking protocol only. No team, human, or git layer. |
| **mex / memctl** | Shared team memory layer for coding agents | Memory sync only. No work coordination, no presence. |
| **Treehouse** | Worktree manager + MCP | Single-machine worktree management. |

### The honest summary

**swarm-protocol already staked your claim.** Its README says outright:

> Every existing tool solves: "I'm one developer running 3-5 agents in parallel, how do I prevent collisions?" Nobody is solving: "We're a team of 8 humans, each working through agents, across the same codebase."

Read it before you write a line. Either build on it or learn from it. But it has four gaps that are exactly where the actual product lives.

## 3. The gap — four things nobody has combined

1. **Automatic capture.** swarm-protocol, wit, and grit all require the agent to *remember* to call a coordination tool. Agents forget. Under pressure, mid-task, they skip it. Any protocol that depends on agent goodwill silently degrades to nothing — and a coordination system that's *sometimes* right is worse than none, because people trust it.
2. **Git as substrate.** You said it yourself: everything eventually goes to git. None of these treat git as the source of truth. swarm-protocol has *no* git integration.
3. **The return path.** Every tool above is write-only telemetry into a dashboard a human has to go look at. Nobody pushes team context *back into the agent's reasoning loop*.
4. **Zero-migration onboarding.** ACE requires moving to a new environment. That's why it's still a prototype. Your requirement — "easy for new people to join with their own AI" — rules out anything that asks people to change tools.

## 4. The core design insight

Both Claude Code and Codex CLI expose the **same five lifecycle hook events**:

```
SessionStart · UserPromptSubmit · PreToolUse · PostToolUse · Stop
```

- **Claude Code** — 30+ events in `.claude/settings.json`; JSON on stdin; can inject `additionalContext`; can block.
- **Codex CLI** — those 5 events in `.codex/hooks.json`; JSON on stdin, JSON on stdout; layered user / project / workspace.

That intersection is the portable substrate. It makes a **closed loop that requires zero cooperation from the AI**:

```
        ┌─────────────── PUSH (automatic, no agent involvement) ───────────────┐
        │                                                                       │
   Ali's Claude Code                                                            │
   PostToolUse(Edit|Write) ──▶ hook captures: file, branch, diff summary ──▶ ───┤
   Stop ──────────────────────▶ hook captures: what was accomplished ──▶ ───────┤
        │                                                                       ▼
        │                                                            ┌──────────────────┐
        │                                                            │  Coordination    │
        │                                                            │  state           │
        │                                                            │  (git refs +     │
        │                                                            │   live relay)    │
        │                                                            └──────────────────┘
        │                                                                       │
        └─────────────── PULL (injected, agent reads it as context) ────────────┘
                                                                                │
   Bea's Codex CLI                                                              │
   SessionStart ◀── additionalContext: "Ali is refactoring auth/*. Cem  ◀───────┘
   UserPromptSubmit ◀──  landed the v2 API contract 20m ago."
```

**The push half** means participation is not optional and costs nothing. Nobody types a status update. Nobody remembers to claim a file. It's captured because they edited a file.

**The pull half is the actual product.** Bea asks her Codex "add rate limiting to the login endpoint," and before Codex sees that prompt, a hook has already appended: *"Heads up — Ali's agent has been editing `auth/login.ts` for the last 25 minutes on branch `ali/auth-refactor`, and Cem changed the middleware signature 20 minutes ago."* Codex now plans around live team state, and Bea never knew it happened.

That is what "vibe coding together" actually means: **teammate awareness that arrives in-band, without interrupting anyone.** It's not a chat app. It's ambient context.

Nobody has shipped this. There's an open Claude Code feature request (anthropics/claude-code#24505) asking for teammate identity in hook input, which tells you people are reaching for it and the primitives aren't quite there yet inside one vendor — let alone across two.

## 5. Architecture

### 5.1 Transport: git-first, relay-accelerated

The key call. Split state by volatility:

**Durable state → git refs** (`refs/vibe/*`, outside `refs/heads`, so it never touches anyone's working tree or causes a merge conflict):
- intents ("Ali is building the payment webhook handler")
- completions, decisions, handoffs
- the append-only activity log

This is proven — [git-bug](https://github.com/git-bug/git-bug) and git-issue store entire issue trackers this way. Issues are append-only event logs; git is a distributed append-only content-addressable database. You inherit atomic ref updates, three-way merge, efficient transfer, SSH/HTTPS auth, and offline-first for free. **Zero servers. Works on GitHub, GitLab, self-hosted, anything.**

**Ephemeral state → optional relay** (WebSocket):
- presence ("Bea is online, agent is mid-task")
- live file cursors, heartbeats
- instant conflict warnings

The relay is a *cache*, never the source of truth. Kill it and you degrade to git-only with ~15s latency instead of ~100ms. Nothing is lost. This matters enormously for adoption: **v1 ships with no backend at all.**

It also defuses the biggest objection you'll hit — "I'm not routing my team's dev activity through your server." With git-first, they don't have to.

### 5.2 Coordination unit: intent, not files

File-level locking is the obvious move and it's wrong as the primary abstraction. The complaints from Appleton's research — duplicate work, context-free review — are *intent-level* problems. Two people editing different functions in one file is fine and common. Two people independently building the same feature is the disaster.

So:
- **Automatically captured:** file touches (from `PostToolUse`), branch, timing. Free, requires nothing from anyone.
- **Inferred, then confirmed:** the system proposes "looks like you're working on the payment webhook" from the file cluster + prompt text, and the human confirms or corrects with one keystroke. This is the only interaction the product ever demands.
- **Advisory, never blocking.** You explicitly said "without interrupting each coder." Warnings surface as injected context to the *agent*, which is the least disruptive possible channel — the agent decides whether to raise it.

Symbol-level granularity (tree-sitter, as `wit` and `grit` do) is a v2 refinement. Don't build it first.

### 5.3 Components

```
vibe/
├── hooks/          # tiny, fast (<50ms), fail-open shell+node scripts
│                   #   emitted into .claude/settings.json and .codex/hooks.json
├── core/           # state machine, intent inference, conflict detection
├── git-store/      # read/write refs/vibe/*, sync via fetch/push
├── relay/          # OPTIONAL WebSocket server for presence
├── mcp/            # MCP server: gives the agent explicit tools when it wants them
│                   #   (whats_happening, claim_intent, ask_teammate)
└── ui/
    ├── web/        # dashboard: live board of who/what/where
    └── statusline/ # Claude Code statusLine: teammate activity without leaving terminal
```

**Both an MCP server and hooks.** Hooks are the involuntary nervous system — always on, no agent cooperation. MCP is the voluntary muscle — when the agent *wants* to ask "is anyone else touching this?", it can. Most tools pick one. You need both, and the hooks are what make it trustworthy.

### 5.4 Onboarding — the part that decides whether this lives or dies

Every tool in the table above dies here. Target: **one command, under 30 seconds, no account required.**

```bash
npx vibe join
```

1. Detects installed agents (`~/.claude`, `~/.codex`, `.cursor/`).
2. Writes hooks into **project-local** config (`.claude/settings.json`, `.codex/hooks.json`) — never global. Scoped, reversible, visible in the diff.
3. Picks up identity from `git config user.name`. No signup.
4. Done. They keep using Claude Code / Codex exactly as before, with zero behavioral change.

Because hook config is committed to the repo, the second person onward gets it from `git clone`. You can even make a committed `SessionStart` hook self-bootstrap: it notices `vibe` isn't installed, prints one line, and offers to set it up.

`npx vibe leave` removes every trace. Say so loudly in the README — reversibility is what gets teams to try it.

## 6. Build plan

**Phase 1 — prove the loop (1–2 weeks).** Two people, two machines, one repo, git-only, no server, no UI.
- `PostToolUse` hook writes file-touch events to `refs/vibe/activity`.
- Background sync: fetch/push that ref every ~15s.
- `SessionStart` + `UserPromptSubmit` hooks inject a teammate-activity summary.
- Success test: Bea's Codex spontaneously says *"note: Ali is currently editing that file"* without Bea doing anything.

**If Phase 1 doesn't feel magical, stop.** Everything else is decoration on this one loop.

**Phase 2 — make it visible.** Web dashboard (live board), Claude Code statusline, intent inference + one-key confirm.

**Phase 3 — make it real-time.** Optional relay, presence, instant conflict warnings, `ask_teammate` message passing between agents.

**Phase 4 — depth.** Symbol-level conflict detection (tree-sitter), work handoff packages, PR/review context enrichment, VS Code panel.

## 7. Hard problems — be honest about these

1. **Privacy.** Hooks see prompts and diffs. Default to metadata only (file paths, timestamps, branch). Full prompt text must be explicit opt-in, per person. Get this wrong once and the project is dead.
2. **Prompt injection.** You are injecting teammate-authored text into an agent's context. A malicious or careless intent description could steer someone's agent. Sanitize, length-cap, and clearly delimit injected content as untrusted data. This is a genuine attack surface and current agent-protocol threat-modeling literature flags shared memory as exactly this risk.
3. **Noise.** Injecting too much context every prompt degrades agent output and burns tokens. Hard budget: **under ~200 tokens** of injected context, relevance-ranked against the files the user is actually near.
4. **Hook latency.** Hooks are synchronous in both CLIs. Anything slow makes every tool call sluggish and people will rip it out. Write to a local queue, sync in a detached background process, and **fail open always** — a broken hook must never break someone's session.
5. **Identity.** swarm-protocol's trust-based identity strings are a known weakness. Sign events with the same SSH key already used to push to git. No new credential.
6. **Vendor drift.** Codex's hook surface is narrower than Claude Code's and both are moving. Build a thin adapter over the 5 common events; treat anything vendor-specific as an enhancement.

## 8. Recommendation

The idea is sound and the timing is good — the problem is now openly acknowledged by GitHub Next, and both major CLIs shipped the hook primitives that make it possible without asking anyone to change tools.

The differentiated wedge is not "a dashboard for AI coding teams." It's:

> **Ambient teammate awareness, captured automatically and delivered into the AI's context, with git as the source of truth and no server required to start.**

Build Phase 1 first and judge it on one question: does a teammate's AI start accounting for your work without either of you doing anything?

---

### Sources

- [One Developer, Two Dozen Agents, Zero Alignment — Maggie Appleton, GitHub Next](https://maggieappleton.com/zero-alignment) · [talk page](https://githubnext.com/talks/one-developer-two-dozen-agents-zero-alignment/)
- [The Code Agent Orchestra — Addy Osmani](https://addyosmani.com/blog/code-agent-orchestra/)
- [swarm-protocol](https://github.com/phuryn/swarm-protocol) · [wit](https://github.com/amaar-mc/wit) · [grit](https://github.com/rtk-ai/grit) · [git-bug](https://github.com/git-bug/git-bug)
- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks) · [Codex CLI hooks](https://developers.openai.com/codex/hooks) · [Codex config](https://github.com/openai/codex/blob/main/docs/config.md)
- [Multi-agent development — VS Code](https://code.visualstudio.com/blogs/2026/02/05/multi-agent-development)
- [Awesome agent orchestrators](https://github.com/andyrewlee/awesome-agent-orchestrators)
- [Git's database internals IV: distributed synchronization — GitHub Blog](https://github.blog/open-source/git/gits-database-internals-iv-distributed-synchronization/)
- [Security Threat Modeling for Emerging AI-Agent Protocols (MCP, A2A, Agora, ANP)](https://arxiv.org/pdf/2602.11327)
