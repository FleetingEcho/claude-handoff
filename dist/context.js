"use strict";
/**
 * Injector — builds the text handed back to Claude Code as additional context.
 *
 * The pi extension rewrote the message array on every request. A hook cannot do
 * that, so the same three documents are supplied as hook context at session
 * start (including the session Claude Code opens after a compaction) and again
 * on a prompt whenever a background refresh has changed them since.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildInjection = buildInjection;
const node_crypto_1 = require("node:crypto");
const store_1 = require("./store");
/** Build the context block, or null when there is nothing worth injecting. */
function buildInjection(store) {
    const handoff = store.readHandoff();
    const projectKnowledge = store.readProjectKnowledge();
    const pins = store.pinnedNotes();
    if (!store_1.HandoffStore.hasRealContent(handoff) && !store_1.HandoffStore.hasRealContent(projectKnowledge) && pins.length === 0)
        return null;
    const body = handoff.length <= store_1.HANDOFF_CAP_CHARS
        ? handoff.trim()
        : handoff.slice(0, store_1.HANDOFF_CAP_CHARS) + `\n\n[...truncated by claude-handoff — full content in ${store.handoffPath}]`;
    const projectForContext = projectKnowledge.length <= store_1.PROJECT_KNOWLEDGE_CAP_CHARS
        ? projectKnowledge
        : projectKnowledge.slice(0, store_1.PROJECT_KNOWLEDGE_CAP_CHARS) +
            `\n\n[...project knowledge truncated; full content in ${store.projectDocPath}]`;
    const project = store_1.HandoffStore.hasRealContent(projectKnowledge)
        ? `\n\n<project-knowledge file="${store.projectDocPath}">\n${projectForContext}\n</project-knowledge>`
        : "";
    const pinned = pins.length ? `\n\n<pinned-rules>\n${pins.join("\n")}\n</pinned-rules>` : "";
    const text = `The branch handoff and shared project knowledge follow. The branch handoff describes current task state. Project knowledge describes durable architecture, conventions, workflows, decisions, and pitfalls shared by every branch. Pinned rules are user-managed hard constraints. Use all three as authoritative prior context; do not confuse project-wide knowledge with current branch progress.

<branch-handoff file="${store.handoffPath}">

${body}

</branch-handoff>${project}${pinned}`;
    return { text, hash: (0, node_crypto_1.createHash)("sha256").update(text).digest("hex").slice(0, 32) };
}
