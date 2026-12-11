"use strict";
/**
 * Outcome of the most recent background refresh.
 *
 * Refreshes run detached with no terminal, so a failure used to vanish. This
 * small file keeps the last result where `handoff status`, `handoff doctor` and
 * the SessionStart hook can report it. It is a cache: losing it loses a hint,
 * never data. It has its own file so it cannot race the transcript cursors.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.refreshStatusPath = void 0;
exports.readRefreshStatus = readRefreshStatus;
exports.recordRefresh = recordRefresh;
exports.describeRefresh = describeRefresh;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const refreshStatusPath = (storeRoot) => (0, node_path_1.join)(storeRoot, "last-refresh.json");
exports.refreshStatusPath = refreshStatusPath;
function readRefreshStatus(storeRoot) {
    try {
        const raw = JSON.parse((0, node_fs_1.readFileSync)((0, exports.refreshStatusPath)(storeRoot), "utf8"));
        if (typeof raw.at !== "string" || typeof raw.ok !== "boolean")
            return null;
        return {
            at: raw.at,
            ok: raw.ok,
            error: typeof raw.error === "string" ? raw.error : undefined,
            failures: typeof raw.failures === "number" ? raw.failures : raw.ok ? 0 : 1,
        };
    }
    catch {
        return null;
    }
}
function recordRefresh(storeRoot, ok, error) {
    const prev = readRefreshStatus(storeRoot);
    const status = {
        at: new Date().toISOString(),
        ok,
        failures: ok ? 0 : (prev?.failures ?? 0) + 1,
        ...(ok ? {} : { error: (error ?? "unknown error").slice(0, 500) }),
    };
    try {
        const path = (0, exports.refreshStatusPath)(storeRoot);
        (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        (0, node_fs_1.writeFileSync)(tmp, `${JSON.stringify(status, null, 2)}\n`);
        (0, node_fs_1.renameSync)(tmp, path);
    }
    catch {
        /* best-effort */
    }
}
/** One line describing the last refresh, or null when none has run. */
function describeRefresh(status) {
    if (!status)
        return null;
    return status.ok
        ? `ok at ${status.at}`
        : `FAILED ${status.failures}x, last at ${status.at}: ${status.error ?? "unknown error"}`;
}
