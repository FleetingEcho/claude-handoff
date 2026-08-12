"use strict";
/**
 * Side state that only the hook runner needs.
 *
 * `meta.json` is a shared, strictly-normalised document: HandoffStore rewrites
 * it with known fields only, so anything stashed there by one tool is dropped
 * by the next. Hook-only bookkeeping therefore lives in its own file next to
 * it, and is always treated as a cache — losing it costs at most one duplicated
 * or skipped transcript read, never a durable event.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.statePath = statePath;
exports.readHookState = readHookState;
exports.writeHookState = writeHookState;
exports.updateHookState = updateHookState;
exports.pausePath = pausePath;
exports.readPause = readPause;
exports.writePause = writePause;
exports.clearPause = clearPause;
exports.isPausedForSession = isPausedForSession;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
/** Bound both maps so a long-lived project store can't grow without limit. */
const MAX_TRANSCRIPTS = 20;
const MAX_INJECTED = 20;
function empty() {
    return { version: 1, transcripts: {}, injected: {} };
}
function statePath(storeRoot) {
    return (0, node_path_1.join)(storeRoot, "agent-state.json");
}
function readHookState(storeRoot) {
    try {
        const raw = JSON.parse((0, node_fs_1.readFileSync)(statePath(storeRoot), "utf8"));
        return {
            version: 1,
            transcripts: raw.transcripts && typeof raw.transcripts === "object" ? raw.transcripts : {},
            injected: raw.injected && typeof raw.injected === "object" ? raw.injected : {},
        };
    }
    catch {
        return empty();
    }
}
/** Drop the oldest entries so neither map exceeds its cap. */
function prune(state) {
    const trim = (map, max, age) => {
        const keys = Object.keys(map);
        if (keys.length <= max)
            return;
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
function writeHookState(storeRoot, state) {
    prune(state);
    const path = statePath(storeRoot);
    try {
        if (!(0, node_fs_1.existsSync)((0, node_path_1.dirname)(path)))
            (0, node_fs_1.mkdirSync)((0, node_path_1.dirname)(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        (0, node_fs_1.writeFileSync)(tmp, `${JSON.stringify(state, null, 2)}\n`);
        (0, node_fs_1.renameSync)(tmp, path);
    }
    catch {
        // Cache only — a failed write costs at most one re-read next turn.
    }
}
/** Read-modify-write helper. */
function updateHookState(storeRoot, fn) {
    const state = readHookState(storeRoot);
    fn(state);
    writeHookState(storeRoot, state);
    return state;
}
function pausePath(projectDir) {
    return (0, node_path_1.join)(projectDir, "pause.json");
}
function readPause(projectDir) {
    try {
        const raw = JSON.parse((0, node_fs_1.readFileSync)(pausePath(projectDir), "utf8"));
        return {
            pausedAt: typeof raw.pausedAt === "string" ? raw.pausedAt : new Date().toISOString(),
            sessionId: typeof raw.sessionId === "string" && raw.sessionId ? raw.sessionId : null,
        };
    }
    catch {
        return null; // absent or unreadable — not paused
    }
}
function writePause(projectDir, record) {
    try {
        if (!(0, node_fs_1.existsSync)(projectDir))
            (0, node_fs_1.mkdirSync)(projectDir, { recursive: true });
        const path = pausePath(projectDir);
        const tmp = `${path}.${process.pid}.tmp`;
        (0, node_fs_1.writeFileSync)(tmp, `${JSON.stringify(record, null, 2)}\n`);
        (0, node_fs_1.renameSync)(tmp, path);
    }
    catch {
        // Best-effort: a pause that cannot be written is reported as not paused
        // by the next read, which fails towards recording rather than silence.
    }
}
function clearPause(projectDir) {
    try {
        (0, node_fs_1.rmSync)(pausePath(projectDir), { force: true });
    }
    catch {
        // already gone
    }
}
/**
 * Is recording muted for THIS session? Adopts an unstamped pause (the CLI just
 * wrote it), honours our own, and expires one left behind by an earlier
 * session. Call once per hook invocation, before collecting anything.
 */
function isPausedForSession(projectDir, sessionId) {
    const record = readPause(projectDir);
    if (!record)
        return false;
    if (!record.sessionId) {
        // Freshly requested via the CLI: claim it for this session so it expires
        // when the session does. Without a session id we cannot stamp, but the
        // pause still holds for this invocation.
        if (sessionId)
            writePause(projectDir, { ...record, sessionId });
        return true;
    }
    if (record.sessionId === sessionId)
        return true;
    clearPause(projectDir); // the pausing session is over — recording resumes
    return false;
}
