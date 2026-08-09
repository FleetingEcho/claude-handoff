/**
 * Injector — builds the text handed back to Claude Code as additional context.
 *
 * The pi extension rewrote the message array on every request. A hook cannot do
 * that, so the same three documents are supplied as hook context at session
 * start (including the session Claude Code opens after a compaction) and again
 * on a prompt whenever a background refresh has changed them since.
 */

import { createHash } from "node:crypto";
import { HANDOFF_CAP_CHARS, PROJECT_KNOWLEDGE_CAP_CHARS, HandoffStore } from "./store";

export interface Injection {
	text: string;
	/** Identity of the injected documents, for "has anything changed?" checks. */
	hash: string;
}

/** Build the context block, or null when there is nothing worth injecting. */
export function buildInjection(store: HandoffStore): Injection | null {
	const handoff = store.readHandoff();
	const projectKnowledge = store.readProjectKnowledge();
	const pins = store.pinnedNotes();
	if (!HandoffStore.hasRealContent(handoff) && !HandoffStore.hasRealContent(projectKnowledge) && pins.length === 0) return null;

	const body =
		handoff.length <= HANDOFF_CAP_CHARS
			? handoff.trim()
			: handoff.slice(0, HANDOFF_CAP_CHARS) + `\n\n[...truncated by claude-handoff — full content in ${store.handoffPath}]`;

	const projectForContext =
		projectKnowledge.length <= PROJECT_KNOWLEDGE_CAP_CHARS
			? projectKnowledge
			: projectKnowledge.slice(0, PROJECT_KNOWLEDGE_CAP_CHARS) +
				`\n\n[...project knowledge truncated; full content in ${store.projectDocPath}]`;
	const project = HandoffStore.hasRealContent(projectKnowledge)
		? `\n\n<project-knowledge file="${store.projectDocPath}">\n${projectForContext}\n</project-knowledge>`
		: "";
	const pinned = pins.length ? `\n\n<pinned-rules>\n${pins.join("\n")}\n</pinned-rules>` : "";

	const text = `The branch handoff and shared project knowledge follow. The branch handoff describes current task state. Project knowledge describes durable architecture, conventions, workflows, decisions, and pitfalls shared by every branch. Pinned rules are user-managed hard constraints. Use all three as authoritative prior context; do not confuse project-wide knowledge with current branch progress.

<branch-handoff file="${store.handoffPath}">

${body}

</branch-handoff>${project}${pinned}`;

	return { text, hash: createHash("sha256").update(text).digest("hex").slice(0, 32) };
}
