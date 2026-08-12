/**
 * Side state that only the hook runner needs.
 *
 * `meta.json` is a shared, strictly-normalised document: HandoffStore rewrites
 * it with known fields only, so anything stashed there by one tool is dropped
 * by the next. Hook-only bookkeeping therefore lives in its own file next to
 * it, and is always treated as a cache — losing it costs at most one duplicated
 * or skipped transcript read, never a durable event.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

// ---------------------------------------------------------------------------
// Pause
// ---------------------------------------------------------------------------

/**
 * A user-requested mute of recording.
 *
 * pi-handoff and opencode-handoff keep this flag in memory, because their
 * plugin lives as long as the session does. Here every hook is a fresh
 * process, so the flag has to be on disk — but it must still expire with the
 * session, or a forgotten pause would silently mute the project forever.
 *
 * Hence `sessionId`: the CLI cannot know it (a slash command is just a shell
 * invocation), so `pause` writes null and the next hook — which does get a
 * session id — stamps its own. A hook from any OTHER session then sees a
 * foreign stamp and clears the record, which is what makes the pause end when
 * the session does.
 *
 * The record lives in the PROJECT directory, one level above the branch store,
 * so switching branches mid-session does not silently resume recording.
 */
export interface PauseRecord {
	pausedAt: string;
	sessionId: string | null;
}

export function pausePath(projectDir: string): string {
	return join(projectDir, "pause.json");
}

export function readPause(projectDir: string): PauseRecord | null {
	try {
		const raw = JSON.parse(readFileSync(pausePath(projectDir), "utf8")) as Partial<PauseRecord>;
		return {
			pausedAt: typeof raw.pausedAt === "string" ? raw.pausedAt : new Date().toISOString(),
			sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null,
		};
	} catch {
		return null; // absent or unreadable — not paused
	}
}

export function writePause(projectDir: string, record: PauseRecord): void {
	try {
		if (!existsSync(projectDir)) mkdirSync(projectDir, { recursive: true });
		const path = pausePath(projectDir);
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
		renameSync(tmp, path);
	} catch {
		// Best-effort: a pause that cannot be written is reported as not paused
		// by the next read, which fails towards recording rather than silence.
	}
}

export function clearPause(projectDir: string): void {
	try {
		rmSync(pausePath(projectDir), { force: true });
	} catch {
		// already gone
	}
}

/**
 * Is recording muted for THIS session? Adopts an unstamped pause (the CLI just
 * wrote it), honours our own, and expires one left behind by an earlier
 * session. Call once per hook invocation, before collecting anything.
 */
export function isPausedForSession(projectDir: string, sessionId: string | undefined): boolean {
	const record = readPause(projectDir);
	if (!record) return false;
	if (!record.sessionId) {
		// Freshly requested via the CLI: claim it for this session so it expires
		// when the session does. Without a session id we cannot stamp, but the
		// pause still holds for this invocation.
		if (sessionId) writePause(projectDir, { ...record, sessionId });
		return true;
	}
	if (record.sessionId === sessionId) return true;
	clearPause(projectDir); // the pausing session is over — recording resumes
	return false;
}
