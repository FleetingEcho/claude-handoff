"use strict";
/**
 * Refresh scheduling.
 *
 * pi serialised refreshes in an in-process queue. Hooks have no shared process,
 * so the queue becomes a lock file in the branch store: whoever creates it runs
 * the refresh, everyone else returns immediately. Events stay durable in
 * events.jsonl either way, so a skipped attempt only ever delays a fold — it
 * never loses material.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.REFRESH_TIMEOUT_MS = exports.CHAR_THRESHOLD = exports.TURN_THRESHOLD = void 0;
exports.pendingStats = pendingStats;
exports.shouldAutoRefresh = shouldAutoRefresh;
exports.acquireRefreshLock = acquireRefreshLock;
exports.refreshNow = refreshNow;
exports.spawnBackgroundRefresh = spawnBackgroundRefresh;
const node_child_process_1 = require("node:child_process");
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const llm_1 = require("./llm");
const summarizer_1 = require("./summarizer");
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
exports.TURN_THRESHOLD = (() => {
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
exports.CHAR_THRESHOLD = (() => {
    const n = Number.parseInt(process.env.CLAUDE_HANDOFF_THRESHOLD_CHARS ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : 24_000;
})();
exports.REFRESH_TIMEOUT_MS = (() => {
    const n = Number.parseInt(process.env.CLAUDE_HANDOFF_TIMEOUT_MS ?? "", 10);
    return Number.isFinite(n) && n > 10_000 ? n : 180_000;
})();
/** A lock older than this is assumed abandoned even if a PID happens to match. */
const LOCK_MAX_AGE_MS = 15 * 60_000;
/** How much material is waiting to be folded into this branch's handoff. */
function pendingStats(store) {
    const pending = store.readEventsSince(store.meta.lastRefreshedSeq);
    let turns = 0;
    let chars = 0;
    for (const event of pending) {
        if (event.type === "turn_end")
            turns++;
        for (const excerpt of event.excerpts ?? [])
            chars += excerpt.text.length;
        if (event.type === "pin")
            chars += event.note?.length ?? 0;
    }
    return { turns, chars };
}
function shouldAutoRefresh(stats) {
    return stats.turns >= exports.TURN_THRESHOLD || stats.chars >= exports.CHAR_THRESHOLD;
}
function isPidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0)
        return false;
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (err) {
        // EPERM means the process exists but belongs to another user.
        return err.code === "EPERM";
    }
}
function lockPath(store) {
    return (0, node_path_1.join)(store.root, "refresh.lock");
}
/**
 * Try to become the one process refreshing this branch.
 * Returns a release function, or null when another refresh is already running.
 */
function acquireRefreshLock(store) {
    const path = lockPath(store);
    const claim = () => {
        try {
            // "wx" fails if the file exists — that atomicity is the whole lock.
            const fd = (0, node_fs_1.openSync)(path, "wx");
            try {
                (0, node_fs_1.writeFileSync)(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
            }
            finally {
                (0, node_fs_1.closeSync)(fd);
            }
            return true;
        }
        catch {
            return false;
        }
    };
    if (claim())
        return () => releaseRefreshLock(store);
    // Someone holds it. Break it only if the holder is provably gone or ancient.
    try {
        const held = JSON.parse((0, node_fs_1.readFileSync)(path, "utf8"));
        const fresh = typeof held.startedAt === "number" && Date.now() - held.startedAt < LOCK_MAX_AGE_MS;
        if (fresh && isPidAlive(held.pid ?? -1))
            return null;
    }
    catch {
        // Unreadable lock: treat as stale rather than deadlocking forever.
    }
    try {
        (0, node_fs_1.rmSync)(path, { force: true });
    }
    catch {
        return null;
    }
    return claim() ? () => releaseRefreshLock(store) : null;
}
function releaseRefreshLock(store) {
    try {
        (0, node_fs_1.rmSync)(lockPath(store), { force: true });
    }
    catch {
        /* a stale lock is reclaimed by age on the next attempt */
    }
}
/**
 * Fold pending events into handoff.md, repeating while whole batches remain.
 * Caller must already hold the refresh lock.
 */
async function refreshNow(store, maxBatches = 4) {
    let last = { skipped: true };
    for (let i = 0; i < maxBatches; i++) {
        last = await (0, summarizer_1.runRefresh)(store, llm_1.callLlm, exports.REFRESH_TIMEOUT_MS);
        if (last.skipped || !last.remaining)
            break;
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
function spawnBackgroundRefresh(cwd, entry) {
    try {
        const child = (0, node_child_process_1.spawn)(process.execPath, [entry, "internal-refresh", "--cwd", cwd], {
            cwd,
            detached: true,
            stdio: "ignore",
            env: process.env,
        });
        child.unref();
    }
    catch {
        // Nothing to recover: events remain pending and fold on a later turn.
    }
}
