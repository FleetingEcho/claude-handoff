# claude-handoff

Persistent working memory for [Claude Code](https://claude.com/claude-code): one automatically maintained handoff per git branch, plus shared project knowledge available on every branch.

The plugin records each turn, periodically folds the accumulation into concise Markdown with a background model call, and injects the result into future sessions. Nothing is written into your repository.

This is a port of [`pi-handoff`](https://github.com/FleetingEcho/pi-handoff) and uses the same on-disk format, so a handoff written by pi, OpenCode, or Codex is readable here and vice versa.

## Install

From your shell:

```bash
claude plugin marketplace add FleetingEcho/claude-handoff
claude plugin install claude-handoff@claude-handoff
```

Or from inside Claude Code, with the same two arguments:

```
/plugin marketplace add FleetingEcho/claude-handoff
/plugin install claude-handoff@claude-handoff
```

Restart Claude Code, then run `/handoff status` to confirm it is live.

There is no build step: the compiled entry point ships in the repository, so the marketplace install is everything.

**Requirements**

- Node 18 or newer, on the `PATH` that hook processes inherit.
- The `claude` CLI itself — background summaries run through `claude -p`, reusing your existing login. No API key, no extra configuration. If `claude` is not on the hooks' `PATH`, set `CLAUDE_HANDOFF_CLI` to its absolute path.

**Update**

```bash
claude plugin marketplace update claude-handoff
claude plugin update claude-handoff
```

Restart Claude Code to apply.

**Uninstall**

```bash
claude plugin uninstall claude-handoff
claude plugin marketplace remove claude-handoff
```

Your handoffs are not deleted — they live outside the plugin, under `~/.agent/agent-handoff/`. Remove that directory too if you want them gone.

**From source**

```bash
git clone git@github.com:FleetingEcho/claude-handoff.git
cd claude-handoff && npm install && npm run build
claude plugin marketplace add ./           # or the absolute path
claude plugin install claude-handoff@claude-handoff
```

## How memory is organized

Three kinds of memory with different lifetimes:

| Memory | Scope | Purpose |
|---|---|---|
| `handoff.md` | Current branch | Goal, progress, decisions, active files, and next steps |
| Project knowledge | Every branch | Reviewed architecture, conventions, workflows, reusable decisions, and pitfalls |
| Pinned rules | Every branch | Hard rules and explicit preferences that automated summaries must never rewrite |

Each git branch has an independent `handoff.md`, so `main`, `feature/auth`, and `fix/payment` never contaminate each other's task state. Switching branches switches handoffs automatically. Project knowledge and pins live in `project.md` and are injected on every branch. Outside a git repository, one `default` branch is used.

Everything lives outside the repo:

```text
~/.agent/agent-handoff/<project>/
├── project.md
├── project-candidates.json
├── project-meta.json
└── <branch>/
    ├── handoff.md
    ├── events.jsonl
    ├── meta.json
    └── agent-state.json
```

`pause.json` appears next to `project.md` while recording is paused.

The project is keyed by its git repository root, so launching from any subdirectory reaches the same store. The root is found by walking up to the nearest `.git` (a directory, or the file used by worktrees and submodules); `git rev-parse` is only a fallback, so detection still works when git is absent or refuses the directory as dubiously owned. Outside a repository the working directory itself is the key.

If older stores keyed to a subdirectory of the current repo are still on disk — from launches predating repo-root keying, or from a period when git detection was failing — `/handoff status` lists them. Nothing is moved or deleted automatically: copy anything worth keeping across with `/handoff project add`, then remove those directories yourself.

## Everyday use

Normally, just work. Every turn is recorded; a background refresh runs roughly every three turns, sooner when a large amount of material accumulates, and again before context compaction. Buffered events are durable on disk, so quitting never has to wait for a model call.

On the next session, start with "keep going" or "what's left?" — the previous branch handoff is already in context.

## Commands

```text
/handoff status                     current branch, pending events, review queue
/handoff show                       print the handoff, project knowledge, and pins
/handoff flush                      fold pending events into handoff.md now
/handoff clear                      start a fresh handoff for a new task
/handoff pause                      stop recording this session; the gap is never written
/handoff resume                     start recording again
/handoff pin <rule>                 add a hard rule summaries may never rewrite
/handoff unpin <text>               remove a pinned rule
/handoff project                    review pending project-knowledge suggestions
/handoff project refresh [--all]    mine changed branch handoffs for suggestions
/handoff project show               print reviewed project knowledge
/handoff project accept <n|id>      apply a suggestion to project.md
/handoff project reject <n|id>      discard a suggestion
/handoff project add [section] <s>  add project knowledge directly
/handoff project forget <text>      remove a project-knowledge fact
```

The same surface is available outside Claude Code as `node dist/main.js <command>`.

### Pausing

`/handoff pause` stops the plugin from recording the conversation: no turns are collected and no refresh runs, so the paused stretch leaves nothing behind — there is no gap content to filter out afterwards. Work buffered *before* the pause is kept and folds into `handoff.md` after `/handoff resume`.

Injection keeps working while paused, so the agent still reads the existing `handoff.md` and `project.md`. Pins, `project add`, and an explicit `/handoff flush` also still work — pausing suppresses automatic recording, not deliberate commands.

The pause is scoped to the current session. Because every hook runs as its own process, the flag lives in `pause.json` in the project store rather than in memory: the first hook that sees it stamps its session id, and a hook from any other session clears it. Starting a new session therefore always resumes recording, so a pause can never silently mute a project forever.

## Shared project knowledge

Run `/handoff project refresh`, then `/handoff project` to review. Refresh only calls the model for branch handoffs that changed since the last scan, works in bounded batches, and checkpoints each batch — an interrupted scan resumes instead of re-paying. Deleted and archived branch stores are skipped unless you pass `--all`.

Review shows the exact change, the evidence, the source branches, and a stable id before anything is applied. Project knowledge is never written silently; `handoff.md` is.

Sections available to `project add`: `Project Overview`, `Architecture`, `Conventions`, `Workflows`, `Decisions`, `Pitfalls`.

## Pins vs. project knowledge

Project knowledge is maintainable, ordinary project fact ("tests run with `bun test`", "auth is centralised in `lib/authz.ts`"). Pinned rules are hard constraints that no automated summary may touch ("never edit generated files", "the staging DB is read-only").

> Project knowledge is *how this project usually works*.
> Pinned rules are *what must be true regardless*.

## Configuration

All optional, read from the environment of the Claude Code process:

| Variable | Default | Effect |
|---|---|---|
| `AGENT_HANDOFF_DIR` | `~/.agent/agent-handoff` | Store root, shared with the other handoff ports |
| `CLAUDE_HANDOFF_MODEL` | `haiku` | Model used for background summaries; `default` uses the CLI's own default |
| `CLAUDE_HANDOFF_CLI` | `claude` | Absolute path to the CLI, when it is not on the hooks' `PATH` |
| `CLAUDE_HANDOFF_THRESHOLD_TURNS` | `20` | Turns of material before an automatic refresh |
| `CLAUDE_HANDOFF_THRESHOLD_CHARS` | `24000` | Character safety valve for unusually large turns |
| `CLAUDE_HANDOFF_TIMEOUT_MS` | `180000` | Timeout for one summarization call |
| `CLAUDE_HANDOFF_DEBUG` | unset | Log hook and refresh activity to stderr |

## How it works

Claude Code hooks are separate short-lived processes, so this port differs from the in-process pi extension in three places. Everything else — the store, the document contract, the summarizer prompts, the review workflow — is the original code.

**Collection.** Instead of buffering agent events in memory, the `Stop` hook reads the session transcript JSONL that Claude Code already maintains, from a byte cursor, and appends one redacted, bounded event per turn. Tool calls are matched to their results by id, so only writes that actually succeeded are recorded as changed files. A missed hook invocation is recovered on the next one rather than losing a turn.

**Summarization.** There is no session model handle to borrow, so refreshes shell out to `claude -p` with `--max-turns 1`. That reuses your existing login and follows your account, at the cost of a subprocess. The child gets `CLAUDE_HANDOFF_CHILD=1` in its environment and every hook exits immediately when it sees that, so a summarization never records or summarizes itself.

**Scheduling.** pi serialized refreshes in an in-process queue; here the queue is a lock file in the branch store with PID and age-based staleness detection. Refreshes run in a detached background process, so no hook ever blocks a turn, compaction, or quit. Events stay durable in `events.jsonl` regardless, so a skipped or failed refresh only delays a fold — it never loses material.

**Export / import.** `/handoff export [file]` writes the branch handoff, project knowledge and pins as one JSON file (stdout without a file; `--branch-only` leaves knowledge and pins out). `/handoff import <file>` loads it into the current branch, re-redacting everything; the handoff it replaces stays in `history`. `--dry-run` previews.

**Housekeeping.** `/handoff prune` lists branch stores whose git branch is gone and that have been idle 30+ days; `--apply` moves them into the project's `_archive/` folder (nothing is deleted). Once a day a background refresh also does this automatically and, for branches already merged into the default branch, scans their handoffs for project-knowledge suggestions; the next session start tells you once that suggestions await `/handoff project`. Set `CLAUDE_HANDOFF_AUTOPRUNE=0` to turn the automatic part off.

**History.** Every rewrite keeps the previous handoff. `/handoff history` lists up to 10 earlier versions, `/handoff diff [n]` shows what changed since version n, and `/handoff restore <n>` brings one back (the version it replaces is kept, so a restore can be undone). `/handoff status` also shows roughly how many tokens the next session start will inject.

**Health.** `/handoff doctor` checks the store, the `claude` binary, the hook declarations and a real hook run, and the last background refresh (`--live` also makes one real model call). A refresh that fails is recorded and shown in `/handoff status`; after two in a row a warning appears at session start.

**Store location.** If `~/.agent/agent-handoff` (or `CLAUDE_HANDOFF_DIR`) cannot be written, the plugin falls back to a private temp directory and warns at session start and in `handoff status`, instead of silently doing nothing.

**Injection.** pi rewrote the message array on every request; hook context is *appended* to the conversation permanently instead, so it must be injected sparingly. The documents are supplied at `SessionStart` — which also covers resume, `/clear`, and the session that continues after a compaction — (skipped on `resume` when the identical documents are already in that session; empty sections are stripped), and at most once more, on the first prompt, if `SessionStart` had nothing to give because the store was still empty. Re-injecting on every change was measured at ~94k tokens of duplicated context across a 60-turn session, and mid-session the model has already lived through the work the handoff summarises.

There is no status line: Claude Code has no plugin-contributed status line, and the pi extension did not use one either.

## Reliability

Carried over from pi-handoff unchanged:

- Files are replaced atomically; a partial write cannot corrupt a document.
- Short-lived file locks coordinate writers across processes.
- A refresh that lands on a document another session already updated is discarded rather than overwriting it; its events stay pending.
- The refresh cursor advances only over events actually handed to the model.
- Corrupt JSON is recovered where possible; a corrupt transcript line is skipped, not fatal.
- Secrets are filtered on write, before every model call, and again on the model's output.
- Every persisted file is capped and trimmed: `events.jsonl` at 1,000 lines or 4 MB, the handoff at 16,000 characters (compressed section by section, so "Next Steps" is never the part that gets cut).

Hooks are best-effort by construction: any failure is swallowed and the process exits 0. This plugin will never be the reason a session breaks.

## License

MIT
