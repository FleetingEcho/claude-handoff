/**
 * Outcome of the most recent background refresh.
 *
 * Refreshes run detached with no terminal, so a failure used to vanish. This
 * small file keeps the last result where `handoff status`, `handoff doctor` and
 * the SessionStart hook can report it. It is a cache: losing it loses a hint,
 * never data. It has its own file so it cannot race the transcript cursors.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface RefreshStatus {
	at: string;
	ok: boolean;
	error?: string;
	/** Consecutive failures up to and including this one; 0 after a success. */
	failures: number;
}

export const refreshStatusPath = (storeRoot: string): string => join(storeRoot, "last-refresh.json");

export function readRefreshStatus(storeRoot: string): RefreshStatus | null {
	try {
		const raw = JSON.parse(readFileSync(refreshStatusPath(storeRoot), "utf8")) as Partial<RefreshStatus>;
		if (typeof raw.at !== "string" || typeof raw.ok !== "boolean") return null;
		return {
			at: raw.at,
			ok: raw.ok,
			error: typeof raw.error === "string" ? raw.error : undefined,
			failures: typeof raw.failures === "number" ? raw.failures : raw.ok ? 0 : 1,
		};
	} catch {
		return null;
	}
}

export function recordRefresh(storeRoot: string, ok: boolean, error?: string): void {
	const prev = readRefreshStatus(storeRoot);
	const status: RefreshStatus = {
		at: new Date().toISOString(),
		ok,
		failures: ok ? 0 : (prev?.failures ?? 0) + 1,
		...(ok ? {} : { error: (error ?? "unknown error").slice(0, 500) }),
	};
	try {
		const path = refreshStatusPath(storeRoot);
		mkdirSync(dirname(path), { recursive: true });
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, `${JSON.stringify(status, null, 2)}\n`);
		renameSync(tmp, path);
	} catch {
		/* best-effort */
	}
}

/** One line describing the last refresh, or null when none has run. */
export function describeRefresh(status: RefreshStatus | null): string | null {
	if (!status) return null;
	return status.ok
		? `ok at ${status.at}`
		: `FAILED ${status.failures}x, last at ${status.at}: ${status.error ?? "unknown error"}`;
}
