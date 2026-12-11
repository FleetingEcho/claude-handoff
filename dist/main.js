#!/usr/bin/env node
"use strict";
/**
 * Single entry point: hook runner, background refresher, and command line.
 *
 * One executable keeps the plugin manifest trivial and guarantees all three
 * surfaces resolve the same store for the same directory.
 */
Object.defineProperty(exports, "__esModule", { value: true });
const cli_1 = require("./cli");
const maintenance_1 = require("./maintenance");
const hook_1 = require("./hook");
const git_1 = require("./git");
const llm_1 = require("./llm");
const refresh_1 = require("./refresh");
const refreshstatus_1 = require("./refreshstatus");
const store_1 = require("./store");
/** Path this process was started from; background refreshes re-enter through it. */
const ENTRY = __filename;
/** Fold pending events for one project. Runs detached, so it owns its process. */
async function internalRefresh(argv) {
    if ((0, llm_1.isChildProcess)())
        return 0;
    const cwdIndex = argv.indexOf("--cwd");
    const cwd = cwdIndex >= 0 ? argv[cwdIndex + 1] : process.cwd();
    const projectRoot = (0, git_1.resolveProjectRoot)(cwd);
    (0, store_1.migrateProjectKey)(cwd, projectRoot);
    const store = store_1.HandoffStore.forCwdAndBranch(projectRoot, (0, git_1.detectBranch)(projectRoot));
    store.initSync();
    // Daily housekeeping, before the refresh lock so a slow model call below
    // cannot starve it. Every step is best-effort and reversible.
    if ((0, maintenance_1.autoMaintenanceDue)(projectRoot)) {
        (0, maintenance_1.markMaintenanceRun)(projectRoot);
        try {
            const merged = (0, maintenance_1.mergedBranches)(projectRoot);
            if (merged && merged.size > 0)
                await (0, cli_1.cmdProjectRefresh)(cwd, false, merged);
            const stale = (0, maintenance_1.findStaleStores)(projectRoot, store.branch, maintenance_1.DEFAULT_STALE_DAYS);
            if (stale && stale.length > 0)
                (0, maintenance_1.archiveStores)(projectRoot, stale);
        }
        catch (err) {
            if (process.env.CLAUDE_HANDOFF_DEBUG)
                process.stderr.write(`[claude-handoff] maintenance failed: ${err.message}\n`);
        }
    }
    const release = (0, refresh_1.acquireRefreshLock)(store);
    if (!release)
        return 0; // another refresh is already folding these events
    try {
        const outcome = await (0, refresh_1.refreshNow)(store);
        if (!outcome.skipped)
            (0, refreshstatus_1.recordRefresh)(store.root, true);
    }
    catch (err) {
        (0, refreshstatus_1.recordRefresh)(store.root, false, err.message);
        if (process.env.CLAUDE_HANDOFF_DEBUG)
            process.stderr.write(`[claude-handoff] refresh failed: ${err.message}\n`);
        return 1;
    }
    finally {
        release();
    }
    return 0;
}
async function main() {
    const argv = process.argv.slice(2);
    if (argv[0] === "hook") {
        // A hook must never break the session it is attached to: swallow
        // everything, emit nothing, exit 0.
        try {
            const raw = await (0, hook_1.readStdin)();
            const input = (raw.trim() ? JSON.parse(raw) : {});
            await (0, hook_1.runHook)(input, ENTRY);
        }
        catch (err) {
            if (process.env.CLAUDE_HANDOFF_DEBUG)
                process.stderr.write(`[claude-handoff] hook failed: ${err.message}\n`);
        }
        return 0;
    }
    if (argv[0] === "internal-refresh")
        return internalRefresh(argv);
    return (0, cli_1.runCli)(argv, process.cwd());
}
main().then((code) => {
    process.exitCode = code;
}, (err) => {
    process.stderr.write(`handoff: ${err.message}\n`);
    process.exitCode = 1;
});
