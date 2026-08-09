---
name: write-handoff
description: Compact the current conversation into a handoff document for another agent to pick up. Use when the user asks for a handoff, a summary to continue later, or wants to hand work to another session or agent.
---

Write a handoff document summarising the current conversation so a fresh agent can continue the work.

The claude-handoff plugin already auto-maintains one for this project — read it first. It lives **outside the project**, in a per-project, per-git-branch directory under `~/.agent/agent-handoff/`, named after the project root's absolute path (the git repo/worktree top-level, or the working directory outside git) and the current branch. Run `/handoff status` to print the exact path, then read `<store>/handoff.md`.

Do **not** overwrite that file — the plugin owns it. If the automatic document is already accurate, say so and stop; otherwise run `/handoff flush` to refresh it from the latest events, or write your manual version to a path the user chooses.

Include a "suggested skills" section in the document, listing skills a continuing agent should invoke.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs) or already present in `handoff.md` — reference them by path or URL instead.

Standing, branch-independent rules and preferences ("deploys go through ops/deploy.sh", "the staging DB is read-only") do not belong in the document at all — record them with `/handoff pin <rule>`, where they survive a clear and branch switches. Never pin task progress; the handoff document records that.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If the user passed arguments, treat them as a description of what the next session will focus on and tailor the document accordingly.
