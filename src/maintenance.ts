/**
 * Housekeeping that keeps a project's store tidy without being asked:
 *
 *  - stale branch stores (branch deleted from git, untouched for a while) are
 *    ARCHIVED — moved aside, never deleted — so they stop being scanned;
 *  - branches already merged into the default branch are the natural moment to
 *    mine their handoff for project knowledge (see `mergedBranches`).
 *
 * Both are conservative: any uncertainty about git state means "do nothing".
 */

import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { activeGitBranches } from "./git";
import { HandoffStore, projectKey, readMetaBranch } from "./store";

export const ARCHIVE_DIR = "_archive";
export const DEFAULT_STALE_DAYS = 30;
const DAY_MS = 86_400_000;

const git = (cwd: string, args: string): string =>
	execSync(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 4_000 }).trim();

export interface StaleStore {
	dir: string;
	branch: string;
	idleDays: number;
}

/** Branch stores whose git branch is gone and that have been idle for `days`. */
export function findStaleStores(projectRoot: string, currentBranch: string, days: number): StaleStore[] | null {
	const active = activeGitBranches(projectRoot);
	if (active === null) return null; // git state unknown: never guess
	const { container } = projectKey(projectRoot);
	const out: StaleStore[] = [];
	let entries;
	try {
		entries = readdirSync(container, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const ent of entries) {
		if (!ent.isDirectory() || ent.name === ARCHIVE_DIR) continue;
		const dir = join(container, ent.name);
		if (!existsSync(join(dir, "handoff.md"))) continue; // not a branch store
		const branch = readMetaBranch(join(dir, "meta.json")) ?? ent.name;
		if (branch === currentBranch || branch === "default" || branch.startsWith("detached-") || active.has(branch)) continue;
		let newest = 0;
		for (const f of ["handoff.md", "events.jsonl", "meta.json"]) {
			try {
				newest = Math.max(newest, statSync(join(dir, f)).mtimeMs);
			} catch {
				/* missing file */
			}
		}
		const idleDays = Math.floor((Date.now() - newest) / DAY_MS);
		if (idleDays >= days) out.push({ dir, branch, idleDays });
	}
	return out;
}

/** Move stale stores into `<project>/_archive/`. Reversible: nothing is deleted. */
export function archiveStores(projectRoot: string, stores: StaleStore[]): string[] {
	const { container } = projectKey(projectRoot);
	const target = join(container, ARCHIVE_DIR);
	mkdirSync(target, { recursive: true });
	const stamp = new Date().toISOString().slice(0, 10);
	const moved: string[] = [];
	for (const s of stores) {
		const dest = join(target, `${basename(s.dir)}-${stamp}`);
		try {
			if (existsSync(dest)) continue;
			renameSync(s.dir, dest);
			moved.push(s.branch);
		} catch {
			/* leave it where it is */
		}
	}
	return moved;
}

/** Local branches already merged into the default branch (excluding it). Null when unknown. */
export function mergedBranches(projectRoot: string): Set<string> | null {
	try {
		let base = "";
		try {
			base = git(projectRoot, "symbolic-ref -q --short refs/remotes/origin/HEAD");
		} catch {
			for (const candidate of ["main", "master"]) {
				try {
					git(projectRoot, `rev-parse --verify -q refs/heads/${candidate}`);
					base = candidate;
					break;
				} catch {
					/* try next */
				}
			}
		}
		if (!base) return null;
		const baseShort = base.replace(/^origin\//, "");
		const merged = git(projectRoot, `branch --merged ${base} --format='%(refname:short)'`)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l && l !== baseShort);
		return new Set(merged);
	} catch {
		return null;
	}
}

// --- once-a-day gate and review notice ---------------------------------------

const statePath = (container: string): string => join(container, "maintenance.json");

interface MaintenanceState {
	lastRun?: number;
	notifiedSuggestions?: number;
}

function readState(container: string): MaintenanceState {
	try {
		return JSON.parse(readFileSync(statePath(container), "utf8")) as MaintenanceState;
	} catch {
		return {};
	}
}

function writeState(container: string, state: MaintenanceState): void {
	try {
		mkdirSync(container, { recursive: true });
		writeFileSync(statePath(container), `${JSON.stringify(state)}\n`);
	} catch {
		/* best-effort */
	}
}

export function autoMaintenanceDue(projectRoot: string): boolean {
	if (process.env.CLAUDE_HANDOFF_AUTOPRUNE === "0") return false;
	const last = readState(projectKey(projectRoot).container).lastRun ?? 0;
	return Date.now() - last > DAY_MS;
}

export function markMaintenanceRun(projectRoot: string): void {
	const { container } = projectKey(projectRoot);
	writeState(container, { ...readState(container), lastRun: Date.now() });
}

/** A one-time notice when new project-knowledge suggestions are waiting for review. */
export function suggestionNotice(store: HandoffStore, projectRoot: string): string | undefined {
	const pending = store.readProjectCandidates().filter((c) => c.status === "suggested").length;
	const { container } = projectKey(projectRoot);
	const state = readState(container);
	if (pending === 0) {
		if (state.notifiedSuggestions) writeState(container, { ...state, notifiedSuggestions: 0 });
		return undefined;
	}
	if (pending <= (state.notifiedSuggestions ?? 0)) return undefined;
	writeState(container, { ...state, notifiedSuggestions: pending });
	return `claude-handoff: ${pending} project-knowledge suggestion(s) are waiting for review — run \`/handoff project\`.`;
}
