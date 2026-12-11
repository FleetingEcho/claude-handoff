"use strict";
/**
 * Git identity of "the project" and "the branch".
 *
 * Ported unchanged in behaviour from pi-handoff so that all agents resolve the
 * same store directory for the same checkout and can read each other's work.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveProjectRoot = resolveProjectRoot;
exports.detectBranch = detectBranch;
exports.activeGitBranches = activeGitBranches;
const node_child_process_1 = require("node:child_process");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
/**
 * Nearest ancestor of `cwd` (inclusive) containing a `.git` entry, or null.
 *
 * `.git` may be a directory (ordinary clone) or a FILE holding `gitdir: …`
 * (linked worktree, submodule); either way the directory holding it is that
 * checkout's top level, which is what we key the store on. Pure filesystem —
 * no subprocess, and unaffected by git's safe.directory refusal or a missing
 * git binary, both of which silently downgrade `git rev-parse` to a per-
 * subdirectory store.
 */
function findGitRoot(cwd) {
    let dir = (0, node_path_1.resolve)(cwd);
    // Stop at the filesystem root: dirname("/") === "/" (and "C:\\" on Windows).
    for (;;) {
        if ((0, node_fs_1.existsSync)((0, node_path_1.join)(dir, ".git")))
            return dir;
        const parent = (0, node_path_1.dirname)(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
/** cwd -> project root cache: repo membership of a directory doesn't change mid-process. */
const projectRootCache = new Map();
/**
 * The identity of "the project": the git repo/worktree top-level when `cwd`
 * is inside one, else `cwd` itself. Opening the agent from a SUBDIRECTORY of
 * the repo must not mint a second project with its own handoffs and pins —
 * the repo is the project, wherever inside it you stood when you launched.
 *
 * The `.git` walk decides it whenever one is found; `git rev-parse` is only a
 * fallback for the exotic cases the walk can't see (GIT_DIR / GIT_WORK_TREE
 * pointing elsewhere). Doing it in that order also spares the common case a
 * subprocess.
 */
function resolveProjectRoot(cwd) {
    const hit = projectRootCache.get(cwd);
    if (hit)
        return hit;
    const gitRoot = findGitRoot(cwd);
    let root = gitRoot ?? cwd;
    if (!gitRoot) {
        try {
            const top = (0, node_child_process_1.execSync)("git rev-parse --show-toplevel", {
                cwd,
                stdio: ["ignore", "pipe", "ignore"],
                encoding: "utf8",
                timeout: 2000,
            }).trim();
            if (top)
                root = top;
        }
        catch {
            // not a repo — the working directory itself is the project
        }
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
function detectBranch(cwd, fallback = "default") {
    const run = (args) => (0, node_child_process_1.execSync)(args, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 2000 }).trim();
    try {
        // symbolic-ref exits non-zero on a detached HEAD — that is the normal
        // case, not an error, so it gets its own try.
        let ref = "";
        try {
            ref = run("git symbolic-ref -q HEAD");
        }
        catch {
            // detached
        }
        if (ref.startsWith("refs/heads/"))
            return ref.slice("refs/heads/".length);
        if (ref)
            return ref.replace(/^refs\//g, ""); // exotic ref — still deterministic
        try {
            const sha = run("git rev-parse --short HEAD");
            return sha ? `detached-${sha}` : fallback;
        }
        catch {
            return fallback;
        }
    }
    catch {
        return fallback;
    }
}
/**
 * Current local and remote branch names. Null means detection failed, so
 * callers must not filter durable stores on uncertain evidence.
 */
function activeGitBranches(cwd) {
    try {
        const refs = (0, node_child_process_1.execSync)("git for-each-ref --format='%(refname)' refs/heads refs/remotes", {
            cwd,
            stdio: ["ignore", "pipe", "ignore"],
            encoding: "utf8",
            timeout: 3_000,
        });
        const branches = new Set();
        for (const ref of refs.split("\n").map((line) => line.trim()).filter(Boolean)) {
            if (ref.startsWith("refs/heads/"))
                branches.add(ref.slice("refs/heads/".length));
            else if (ref.startsWith("refs/remotes/")) {
                const name = ref.slice("refs/remotes/".length).replace(/^[^/]+\//, "");
                if (name && name !== "HEAD")
                    branches.add(name);
            }
        }
        return branches;
    }
    catch {
        return null;
    }
}
