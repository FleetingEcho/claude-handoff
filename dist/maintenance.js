"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_STALE_DAYS = exports.ARCHIVE_DIR = void 0;
exports.findStaleStores = findStaleStores;
exports.archiveStores = archiveStores;
exports.mergedBranches = mergedBranches;
exports.autoMaintenanceDue = autoMaintenanceDue;
exports.markMaintenanceRun = markMaintenanceRun;
exports.suggestionNotice = suggestionNotice;
const node_child_process_1 = require("node:child_process");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const git_1 = require("./git");
const store_1 = require("./store");
exports.ARCHIVE_DIR = "_archive";
exports.DEFAULT_STALE_DAYS = 30;
const DAY_MS = 86_400_000;
const git = (cwd, args) => (0, node_child_process_1.execSync)(`git ${args}`, { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 4_000 }).trim();
/** Branch stores whose git branch is gone and that have been idle for `days`. */
function findStaleStores(projectRoot, currentBranch, days) {
    const active = (0, git_1.activeGitBranches)(projectRoot);
    if (active === null)
        return null; // git state unknown: never guess
    const { container } = (0, store_1.projectKey)(projectRoot);
    const out = [];
    let entries;
    try {
        entries = (0, node_fs_1.readdirSync)(container, { withFileTypes: true });
    }
    catch {
        return out;
    }
    for (const ent of entries) {
        if (!ent.isDirectory() || ent.name === exports.ARCHIVE_DIR)
            continue;
        const dir = (0, node_path_1.join)(container, ent.name);
        if (!(0, node_fs_1.existsSync)((0, node_path_1.join)(dir, "handoff.md")))
            continue; // not a branch store
        const branch = (0, store_1.readMetaBranch)((0, node_path_1.join)(dir, "meta.json")) ?? ent.name;
        if (branch === currentBranch || branch === "default" || branch.startsWith("detached-") || active.has(branch))
            continue;
        let newest = 0;
        for (const f of ["handoff.md", "events.jsonl", "meta.json"]) {
            try {
                newest = Math.max(newest, (0, node_fs_1.statSync)((0, node_path_1.join)(dir, f)).mtimeMs);
            }
            catch {
                /* missing file */
            }
        }
        const idleDays = Math.floor((Date.now() - newest) / DAY_MS);
        if (idleDays >= days)
            out.push({ dir, branch, idleDays });
    }
    return out;
}
/** Move stale stores into `<project>/_archive/`. Reversible: nothing is deleted. */
function archiveStores(projectRoot, stores) {
    const { container } = (0, store_1.projectKey)(projectRoot);
    const target = (0, node_path_1.join)(container, exports.ARCHIVE_DIR);
    (0, node_fs_1.mkdirSync)(target, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 10);
    const moved = [];
    for (const s of stores) {
        const dest = (0, node_path_1.join)(target, `${(0, node_path_1.basename)(s.dir)}-${stamp}`);
        try {
            if ((0, node_fs_1.existsSync)(dest))
                continue;
            (0, node_fs_1.renameSync)(s.dir, dest);
            moved.push(s.branch);
        }
        catch {
            /* leave it where it is */
        }
    }
    return moved;
}
/** Local branches already merged into the default branch (excluding it). Null when unknown. */
function mergedBranches(projectRoot) {
    try {
        let base = "";
        try {
            base = git(projectRoot, "symbolic-ref -q --short refs/remotes/origin/HEAD");
        }
        catch {
            for (const candidate of ["main", "master"]) {
                try {
                    git(projectRoot, `rev-parse --verify -q refs/heads/${candidate}`);
                    base = candidate;
                    break;
                }
                catch {
                    /* try next */
                }
            }
        }
        if (!base)
            return null;
        const baseShort = base.replace(/^origin\//, "");
        const merged = git(projectRoot, `branch --merged ${base} --format='%(refname:short)'`)
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l && l !== baseShort);
        return new Set(merged);
    }
    catch {
        return null;
    }
}
// --- once-a-day gate and review notice ---------------------------------------
const statePath = (container) => (0, node_path_1.join)(container, "maintenance.json");
function readState(container) {
    try {
        return JSON.parse((0, node_fs_1.readFileSync)(statePath(container), "utf8"));
    }
    catch {
        return {};
    }
}
function writeState(container, state) {
    try {
        (0, node_fs_1.mkdirSync)(container, { recursive: true });
        (0, node_fs_1.writeFileSync)(statePath(container), `${JSON.stringify(state)}\n`);
    }
    catch {
        /* best-effort */
    }
}
function autoMaintenanceDue(projectRoot) {
    if (process.env.CLAUDE_HANDOFF_AUTOPRUNE === "0")
        return false;
    const last = readState((0, store_1.projectKey)(projectRoot).container).lastRun ?? 0;
    return Date.now() - last > DAY_MS;
}
function markMaintenanceRun(projectRoot) {
    const { container } = (0, store_1.projectKey)(projectRoot);
    writeState(container, { ...readState(container), lastRun: Date.now() });
}
/** A one-time notice when new project-knowledge suggestions are waiting for review. */
function suggestionNotice(store, projectRoot) {
    const pending = store.readProjectCandidates().filter((c) => c.status === "suggested").length;
    const { container } = (0, store_1.projectKey)(projectRoot);
    const state = readState(container);
    if (pending === 0) {
        if (state.notifiedSuggestions)
            writeState(container, { ...state, notifiedSuggestions: 0 });
        return undefined;
    }
    if (pending <= (state.notifiedSuggestions ?? 0))
        return undefined;
    writeState(container, { ...state, notifiedSuggestions: pending });
    return `claude-handoff: ${pending} project-knowledge suggestion(s) are waiting for review — run \`/handoff project\`.`;
}
