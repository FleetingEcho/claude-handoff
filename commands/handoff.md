---
description: Inspect and control the branch handoff and shared project knowledge
argument-hint: "[status | doctor | history | diff [n] | restore <n> | prune | export [file] | import <file> | show | flush | clear | pause | resume | pin <rule> | unpin <text> | project [refresh|accept|reject|add|forget]]"
allowed-tools: Bash(node:*)
---

!`node "${CLAUDE_PLUGIN_ROOT}/dist/main.js" $ARGUMENTS`

The output above is the result of the handoff command the user ran. Relay it to
the user directly. Do not re-run the command, and do not edit `handoff.md`,
`project.md`, or anything else under the store directory yourself — the plugin
owns those files.

If the output lists project-knowledge suggestions awaiting review, summarise
them and ask which to accept; apply the user's answer with
`/handoff project accept <n>` or `/handoff project reject <n>`.
