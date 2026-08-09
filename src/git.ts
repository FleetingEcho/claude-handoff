/**
 * Git identity of "the project" and "the branch".
 *
 * Ported unchanged in behaviour from pi-handoff so that all agents resolve the
 * same store directory for the same checkout and can read each other's work.
 */

import { execSync } from "node:child_process";

/** cwd -> project root cache: repo membership of a directory doesn't change mid-process. */
const projectRootCache = new Map<string, string>();

/**
 * The identity of "the project": the git repo/worktree top-level when `cwd`
 * is inside one, else `cwd` itself. Opening the agent from a SUBDIRECTORY of
 * the repo must not mint a second project with its own handoffs and pins —
 * the repo is the project, wherever inside it you stood when you launched.
 */
export function resolveProjectRoot(cwd: string): string {
	const hit = projectRootCache.get(cwd);
	if (hit) return hit;
	let root = cwd;
	try {
		const top = execSync("git rev-parse --show-toplevel", {
			cwd,
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
			timeout: 2000,
		}).trim();
		if (top) root = top;
	} catch {
		// not a repo — the working directory itself is the project
	}
	projectRootCache.set(cwd, root);
	return root;
}

/**
 * Best-effort current git branch of `cwd`. Returns "default" when not in a repo
 * or on any error, and "detached-<short-sha>" for detached HEAD.
 *
 * The name comes from the FULL symbolic ref on purpose: `rev-parse --abbrev-ref`
 * and `symbolic-ref --short` both apply git's ref-shortening rules, which answer
 * "heads/<name>" whenever the short name is ambiguous (a tag sharing the
 * branch's name) and revert to the bare name once the ambiguity disappears —
 * flipping one branch between two store dirs and making its handoff look blank.
 * `refs/heads/<name>` is identical in both states, so we strip the prefix here.
 */
export function detectBranch(cwd: string, fallback = "default"): string {
	const run = (args: string) =>
		execSync(args, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 2000 }).trim();
	try {
		// symbolic-ref exits non-zero on a detached HEAD — that is the normal
		// case, not an error, so it gets its own try.
		let ref = "";
		try {
			ref = run("git symbolic-ref -q HEAD");
		} catch {
			// detached
		}
		if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
		if (ref) return ref.replace(/^refs\//g, ""); // exotic ref — still deterministic
		try {
			const sha = run("git rev-parse --short HEAD");
			return sha ? `detached-${sha}` : fallback;
		} catch {
			return fallback;
		}
	} catch {
		return fallback;
	}
}

/**
 * Current local and remote branch names. Null means detection failed, so
 * callers must not filter durable stores on uncertain evidence.
 */
export function activeGitBranches(cwd: string): Set<string> | null {
	try {
		const refs = execSync("git for-each-ref --format=%(refname) refs/heads refs/remotes", {
			cwd,
			stdio: ["ignore", "pipe", "ignore"],
			encoding: "utf8",
			timeout: 3_000,
		});
		const branches = new Set<string>();
		for (const ref of refs.split("\n").map((line) => line.trim()).filter(Boolean)) {
			if (ref.startsWith("refs/heads/")) branches.add(ref.slice("refs/heads/".length));
			else if (ref.startsWith("refs/remotes/")) {
				const name = ref.slice("refs/remotes/".length).replace(/^[^/]+\//, "");
				if (name && name !== "HEAD") branches.add(name);
			}
		}
		return branches;
	} catch {
		return null;
	}
}
