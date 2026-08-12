/**
 * Refresh scheduling.
 *
 * pi serialised refreshes in an in-process queue. Hooks have no shared process,
 * so the queue becomes a lock file in the branch store: whoever creates it runs
 * the refresh, everyone else returns immediately. Events stay durable in
 * events.jsonl either way, so a skipped attempt only ever delays a fold — it
 * never loses material.
 */

import { spawn } from "node:child_process";
import { openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { callLlm } from "./llm";
import { HandoffStore } from "./store";
import { runRefresh, type OpOutcome } from "./summarizer";

/**
 * Turns of accumulated material before a fold is worth its cost.
 *
 * A fold's cost is almost entirely fixed — it re-reads the handoff and rewrites
 * the whole document — so batching more turns into one call is close to a
 * straight saving. Measured over ~1500 real turns, a batch of 3 folded far more
 * often than it needed to; 20 roughly halves the call count. The ceiling is
 * NEW_EVENTS_CAP_CHARS: past ~29 turns a batch splits into two model calls and
 * the saving stops.
 */
export const TURN_THRESHOLD = (() => {
	const n = Number.parseInt(process.env.CLAUDE_HANDOFF_THRESHOLD_TURNS ?? "", 10);
	return Number.isFinite(n) && n > 0 ? n : 20;
})();

/**
 * Safety valve for unusually large turns: fold early rather than at turn 20.
 *
 * This is an OR with the turn threshold, so it must scale with it — left at
 * 8000 it would trip at ~8 average turns and the turn threshold above would
 * never be reached.
 */
export const CHAR_THRESHOLD = (() => {
	const n = Number.parseInt(process.env.CLAUDE_HANDOFF_THRESHOLD_CHARS ?? "", 10);
	return Number.isFinite(n) && n > 0 ? n : 24_000;
})();

export const REFRESH_TIMEOUT_MS = (() => {
	const n = Number.parseInt(process.env.CLAUDE_HANDOFF_TIMEOUT_MS ?? "", 10);
	return Number.isFinite(n) && n > 10_000 ? n : 180_000;
})();

/** A lock older than this is assumed abandoned even if a PID happens to match. */
const LOCK_MAX_AGE_MS = 15 * 60_000;

export interface PendingStats {
	turns: number;
	chars: number;
}

/** How much material is waiting to be folded into this branch's handoff. */
export function pendingStats(store: HandoffStore): PendingStats {
	const pending = store.readEventsSince(store.meta.lastRefreshedSeq);
	let turns = 0;
	let chars = 0;
	for (const event of pending) {
		if (event.type === "turn_end") turns++;
		for (const excerpt of event.excerpts ?? []) chars += excerpt.text.length;
		if (event.type === "pin") chars += event.note?.length ?? 0;
	}
	return { turns, chars };
}

export function shouldAutoRefresh(stats: PendingStats): boolean {
	return stats.turns >= TURN_THRESHOLD || stats.chars >= CHAR_THRESHOLD;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		// EPERM means the process exists but belongs to another user.
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

function lockPath(store: HandoffStore): string {
	return join(store.root, "refresh.lock");
}

/**
 * Try to become the one process refreshing this branch.
 * Returns a release function, or null when another refresh is already running.
 */
export function acquireRefreshLock(store: HandoffStore): (() => void) | null {
	const path = lockPath(store);
	const claim = () => {
		try {
			// "wx" fails if the file exists — that atomicity is the whole lock.
			const fd = openSync(path, "wx");
			try {
				writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
			} finally {
				closeSync(fd);
			}
			return true;
		} catch {
			return false;
		}
	};

	if (claim()) return () => releaseRefreshLock(store);

	// Someone holds it. Break it only if the holder is provably gone or ancient.
	try {
		const held = JSON.parse(readFileSync(path, "utf8")) as { pid?: number; startedAt?: number };
		const fresh = typeof held.startedAt === "number" && Date.now() - held.startedAt < LOCK_MAX_AGE_MS;
		if (fresh && isPidAlive(held.pid ?? -1)) return null;
	} catch {
		// Unreadable lock: treat as stale rather than deadlocking forever.
	}
	try {
		rmSync(path, { force: true });
	} catch {
		return null;
	}
	return claim() ? () => releaseRefreshLock(store) : null;
}

function releaseRefreshLock(store: HandoffStore): void {
	try {
		rmSync(lockPath(store), { force: true });
	} catch {
		/* a stale lock is reclaimed by age on the next attempt */
	}
}

/**
 * Fold pending events into handoff.md, repeating while whole batches remain.
 * Caller must already hold the refresh lock.
 */
export async function refreshNow(store: HandoffStore, maxBatches = 4): Promise<OpOutcome> {
	let last: OpOutcome = { skipped: true };
	for (let i = 0; i < maxBatches; i++) {
		last = await runRefresh(store, callLlm, REFRESH_TIMEOUT_MS);
		if (last.skipped || !last.remaining) break;
	}
	return last;
}

/**
 * Hand the refresh to a detached background process and return at once.
 *
 * A hook must not hold up the agent for a model call, and must not be killed
 * with it: `detached` + `unref` lets the fold outlive the turn that triggered
 * it, which is what makes "refresh before compaction" and "refresh at session
 * end" possible without a blocking wait.
 */
export function spawnBackgroundRefresh(cwd: string, entry: string): void {
	try {
		const child = spawn(process.execPath, [entry, "internal-refresh", "--cwd", cwd], {
			cwd,
			detached: true,
			stdio: "ignore",
			env: process.env,
		});
		child.unref();
	} catch {
		// Nothing to recover: events remain pending and fold on a later turn.
	}
}
