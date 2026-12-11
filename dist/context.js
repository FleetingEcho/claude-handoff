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
exports.stripEmptySections = stripEmptySections;
exports.buildInjection = buildInjection;
const node_crypto_1 = require("node:crypto");
const store_1 = require("./store");
/** Drop headings that have no body: they cost tokens and say nothing. */
function stripEmptySections(doc) {
    const lines = doc.split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        if (/^#{1,6}\s/.test(lines[i])) {
            let j = i + 1;
            while (j < lines.length && lines[j].trim() === "")
                j++;
            if (j >= lines.length || /^#{1,6}\s/.test(lines[j]))
                continue; // nothing under it
        }
        out.push(lines[i]);
    }
    return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
/** Build the context block, or null when there is nothing worth injecting. */
function buildInjection(store) {
    const handoff = stripEmptySections(store.readHandoff());
    const projectKnowledge = stripEmptySections(store.readProjectKnowledge());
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
    const text = `Prior context. Branch handoff = current task state; project knowledge = durable facts shared by all branches; pinned rules = hard constraints. Treat all as authoritative; do not confuse project knowledge with branch progress.

<branch-handoff file="${store.handoffPath}">

${body}

</branch-handoff>${project}${pinned}`;
    return { text, hash: (0, node_crypto_1.createHash)("sha256").update(text).digest("hex").slice(0, 32) };
}
