/**
 * Collector — turns the Claude Code session transcript into redacted, bounded
 * turn records.
 *
 * The pi extension buffered agent events in memory. Hooks are separate
 * short-lived processes with no memory between turns, so the transcript JSONL
 * that Claude Code already maintains is the event source instead: each `Stop`
 * reads only the bytes appended since the previous cursor. That is strictly
 * more robust — a missed hook invocation is recovered on the next one rather
 * than losing a turn.
 *
 * Performs NO semantic judgment: deciding what is worth remembering is the
 * summarizer's job. Everything here is deterministic.
 */

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { redact } from "./redact";
import type { HandoffEvent } from "./store";
import type { TranscriptCursor } from "./hookstate";

const USER_EXCERPT_MAX = 2_000;
const ASSISTANT_EXCERPT_MAX = 2_000;
const TOOL_EXCERPT_MAX = 500;
const TOOL_ARGS_DIGEST_MAX = 160;
/** One turn may contain hundreds of tool results. Bound the durable record so a
 * single pathological turn never relies on prompt-level head/tail loss. */
const TURN_EXCERPTS_MAX = 12_000;
const CHANGED_FILES_MAX = 200;
/** Never read more than this much transcript in one pass. */
const MAX_READ_BYTES = 8 * 1024 * 1024;

/** Tools whose successful use means a file on disk changed. */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

type Excerpt = NonNullable<HandoffEvent["excerpts"]>[number];

export interface CollectedTurn {
	excerpts: Excerpt[];
	changedFiles: string[];
	/** True when at least one transcript entry was consumed. */
	any: boolean;
}

function truncate(text: string, max: number): string {
	if (text.length <= max) return text;
	return text.slice(0, max) + `… [+${text.length - max} chars]`;
}

/** Flatten Anthropic content blocks to plain text, skipping images and thinking. */
function textParts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	const out: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && (part as any).type === "text" && typeof (part as any).text === "string") {
			out.push((part as any).text);
		}
	}
	return out;
}

/**
 * Read the bytes appended since `cursor`, returning whole JSONL lines only.
 *
 * A file that shrank (or whose recorded size no longer matches) is treated as
 * a new file and read from the start: re-reading is cheap and safe, whereas
 * trusting a stale offset would splice unrelated bytes.
 */
function readNewLines(path: string, cursor: TranscriptCursor | undefined): { lines: string[]; next: TranscriptCursor } | null {
	let size: number;
	try {
		size = statSync(path).size;
	} catch {
		return null;
	}
	let start = cursor && cursor.offset <= size && cursor.size <= size ? cursor.offset : 0;
	if (size - start > MAX_READ_BYTES) start = size - MAX_READ_BYTES;
	if (start >= size) return { lines: [], next: { offset: size, size, seenAt: Date.now() } };

	let fd: number | null = null;
	let buf: Buffer;
	try {
		fd = openSync(path, "r");
		buf = Buffer.allocUnsafe(size - start);
		const read = readSync(fd, buf, 0, buf.length, start);
		buf = buf.subarray(0, read);
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}

	// Keep only complete lines; a partially-written tail is left for next time.
	const lastNewline = buf.lastIndexOf(0x0a);
	if (lastNewline < 0) return { lines: [], next: cursor ?? { offset: start, size, seenAt: Date.now() } };
	const consumed = lastNewline + 1;
	const text = buf.subarray(0, consumed).toString("utf8");
	// A mid-read truncation would have split a multi-byte char; `start` only ever
	// lands on a newline boundary, so that cannot happen here.
	return {
		lines: text.split("\n").filter((line) => line.trim().length > 0),
		next: { offset: start + consumed, size, seenAt: Date.now() },
	};
}

/**
 * Parse new transcript lines into one turn record.
 *
 * Tool calls are matched to their results by `tool_use_id` so that only writes
 * that actually succeeded are reported as changed files.
 */
export function collectSince(
	transcriptPath: string,
	cursor: TranscriptCursor | undefined,
): { turn: CollectedTurn; next: TranscriptCursor } | null {
	const read = readNewLines(transcriptPath, cursor);
	if (!read) return null;

	const excerpts: Excerpt[] = [];
	const pendingWrites = new Map<string, string>(); // tool_use_id -> file path
	const toolNames = new Map<string, string>(); // tool_use_id -> tool name
	const changed = new Set<string>();

	for (const line of read.lines) {
		let entry: any;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // a corrupt line must not abort the whole turn
		}
		const message = entry?.message;
		const role = message?.role ?? entry?.type;

		if (role === "user") {
			const content = message?.content ?? entry?.content;
			// A user entry carries either a real prompt or the results of the
			// assistant's tool calls; both are interesting, for different reasons.
			for (const part of Array.isArray(content) ? content : []) {
				if (!part || typeof part !== "object" || part.type !== "tool_result") continue;
				const flat = (typeof part.content === "string" ? part.content : textParts(part.content).join("\n")).trim();
				const body = truncate(redact(flat || "(no text output)"), TOOL_EXCERPT_MAX);
				excerpts.push({
					role: "tool",
					toolName: toolNames.get(part.tool_use_id) ?? "tool",
					text: part.is_error ? `[error] ${body}` : body,
				});
				const path = pendingWrites.get(part.tool_use_id);
				if (path && !part.is_error) changed.add(path);
				pendingWrites.delete(part.tool_use_id);
				toolNames.delete(part.tool_use_id);
			}
			const prompt = redact(textParts(content).join("\n").trim());
			if (prompt) excerpts.push({ role: "user", text: truncate(prompt, USER_EXCERPT_MAX) });
			continue;
		}

		if (role !== "assistant") continue;
		for (const t of textParts(message?.content)) {
			const red = redact(t.trim());
			if (red) excerpts.push({ role: "assistant", text: truncate(red, ASSISTANT_EXCERPT_MAX) });
		}
		for (const part of Array.isArray(message?.content) ? message.content : []) {
			if (!part || typeof part !== "object" || part.type !== "tool_use" || typeof part.name !== "string") continue;
			let args = "";
			try {
				args = truncate(redact(JSON.stringify(part.input ?? {})), TOOL_ARGS_DIGEST_MAX);
			} catch {
				args = "(unserializable args)";
			}
			excerpts.push({ role: "assistant", text: `→ ${part.name} ${args}` });
			if (part.id) toolNames.set(part.id, part.name);
			const path = part.input?.file_path ?? part.input?.notebook_path;
			if (WRITE_TOOLS.has(part.name) && typeof path === "string" && part.id) pendingWrites.set(part.id, path);
		}
	}

	// Bound the durable record itself, not just the prompt built from it.
	let kept = 0;
	const bounded: Excerpt[] = [];
	for (const excerpt of excerpts) {
		const remaining = TURN_EXCERPTS_MAX - kept;
		if (remaining <= 0) break;
		const marker = "… [turn excerpt capped]";
		const text =
			excerpt.text.length <= remaining
				? excerpt.text
				: remaining > marker.length
					? excerpt.text.slice(0, remaining - marker.length) + marker
					: excerpt.text.slice(0, remaining);
		bounded.push({ ...excerpt, text });
		kept += text.length;
	}
	if (bounded.length < excerpts.length) {
		bounded.push({
			role: "tool",
			toolName: "claude-handoff",
			text: `[${excerpts.length - bounded.length} additional excerpts omitted from this turn]`,
		});
	}

	return {
		turn: { excerpts: bounded, changedFiles: [...changed].slice(0, CHANGED_FILES_MAX), any: bounded.length > 0 },
		next: read.next,
	};
}
