/**
 * Side state that only the hook runner needs.
 *
 * `meta.json` is a shared, strictly-normalised document: HandoffStore rewrites
 * it with known fields only, so anything stashed there by one tool is dropped
 * by the next. Hook-only bookkeeping therefore lives in its own file next to
 * it, and is always treated as a cache — losing it costs at most one duplicated
 * or skipped transcript read, never a durable event.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Per-transcript read cursor. `size` guards against a rotated/replaced file. */
export interface TranscriptCursor {
	offset: number;
	size: number;
	seenAt: number;
}

export interface HookState {
	version: 1;
	transcripts: Record<string, TranscriptCursor>;
	/** Hash of the handoff+project text last injected into this session. */
	injected: Record<string, string>;
}

/** Bound both maps so a long-lived project store can't grow without limit. */
const MAX_TRANSCRIPTS = 20;
const MAX_INJECTED = 20;

function empty(): HookState {
	return { version: 1, transcripts: {}, injected: {} };
}

export function statePath(storeRoot: string): string {
	return join(storeRoot, "agent-state.json");
}

export function readHookState(storeRoot: string): HookState {
	try {
		const raw = JSON.parse(readFileSync(statePath(storeRoot), "utf8")) as Partial<HookState>;
		return {
			version: 1,
			transcripts: raw.transcripts && typeof raw.transcripts === "object" ? raw.transcripts : {},
			injected: raw.injected && typeof raw.injected === "object" ? raw.injected : {},
		};
	} catch {
		return empty();
	}
}

/** Drop the oldest entries so neither map exceeds its cap. */
function prune(state: HookState): void {
	const trim = <T>(map: Record<string, T>, max: number, age: (v: T) => number) => {
		const keys = Object.keys(map);
		if (keys.length <= max) return;
		keys
			.sort((a, b) => age(map[a]) - age(map[b]))
			.slice(0, keys.length - max)
			.forEach((k) => delete map[k]);
	};
	trim(state.transcripts, MAX_TRANSCRIPTS, (v) => v.seenAt);
	// `injected` has no timestamps; keep insertion order, drop from the front.
	const injectedKeys = Object.keys(state.injected);
	if (injectedKeys.length > MAX_INJECTED) {
		injectedKeys.slice(0, injectedKeys.length - MAX_INJECTED).forEach((k) => delete state.injected[k]);
	}
}

export function writeHookState(storeRoot: string, state: HookState): void {
	prune(state);
	const path = statePath(storeRoot);
	try {
		if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
		renameSync(tmp, path);
	} catch {
		// Cache only — a failed write costs at most one re-read next turn.
	}
}

/** Read-modify-write helper. */
export function updateHookState(storeRoot: string, fn: (state: HookState) => void): HookState {
	const state = readHookState(storeRoot);
	fn(state);
	writeHookState(storeRoot, state);
	return state;
}
