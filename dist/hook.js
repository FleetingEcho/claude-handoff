"use strict";
/**
 * Hook dispatcher.
 *
 * Every handler is best-effort: a handoff plugin must never be the reason a
 * session fails, so all failures are swallowed and the process exits 0 with no
 * output. Nothing here blocks on a model call — the only expensive work is
 * handed to a detached background process.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.runHook = runHook;
exports.readStdin = readStdin;
const git_1 = require("./git");
const context_1 = require("./context");
const hookstate_1 = require("./hookstate");
const llm_1 = require("./llm");
const refresh_1 = require("./refresh");
const store_1 = require("./store");
const transcript_1 = require("./transcript");
const DEBUG = () => !!process.env.CLAUDE_HANDOFF_DEBUG;
function debug(message) {
    if (DEBUG())
        process.stderr.write(`[claude-handoff] ${message}\n`);
}
function openStore(cwd) {
    const projectRoot = (0, git_1.resolveProjectRoot)(cwd);
    (0, store_1.migrateProjectKey)(cwd, projectRoot);
    const branch = (0, git_1.detectBranch)(projectRoot);
    const store = store_1.HandoffStore.forCwdAndBranch(projectRoot, branch);
    store.initSync();
    return { store, projectRoot, branch };
}
/** Emit context back to Claude Code. */
function emitContext(event, text) {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`);
}
/**
 * Read whatever the transcript gained since the last hook and append it as one
 * durable event. Returns true when something was recorded.
 */
function collectTurn(store, input) {
    const path = input.transcript_path;
    if (!path)
        return false;
    const state = (0, hookstate_1.readHookState)(store.root);
    const collected = (0, transcript_1.collectSince)(path, state.transcripts[path]);
    if (!collected)
        return false;
    // Advance the cursor even for an empty read: those bytes are accounted for.
    (0, hookstate_1.updateHookState)(store.root, (s) => {
        s.transcripts[path] = collected.next;
    });
    if (!collected.turn.any)
        return false;
    store.appendEvent({
        sessionId: input.session_id ?? store.meta.sessionId,
        turn: store.meta.eventLineCount,
        type: "turn_end",
        excerpts: collected.turn.excerpts,
        changedFiles: collected.turn.changedFiles,
    });
    debug(`collected ${collected.turn.excerpts.length} excerpts, ${collected.turn.changedFiles.length} changed files`);
    return true;
}
async function runHook(input, entry) {
    // A summarization runs inside its own Claude Code session and fires these
    // same hooks. Without this guard the plugin would record and summarize its
    // own summarizing, forever.
    if ((0, llm_1.isChildProcess)())
        return;
    const event = input.hook_event_name ?? "";
    const cwd = input.cwd || process.cwd();
    const { store } = openStore(cwd);
    switch (event) {
        case "SessionStart": {
            // Fires for startup, resume, /clear, and the session that continues
            // after a compaction — every point where context was just rebuilt.
            const injection = (0, context_1.buildInjection)(store);
            if (!injection)
                return;
            emitContext("SessionStart", injection.text);
            (0, hookstate_1.updateHookState)(store.root, (s) => {
                s.injected[input.session_id ?? "unknown"] = injection.hash;
            });
            return;
        }
        case "UserPromptSubmit": {
            // Re-inject only when a background refresh has actually changed the
            // documents; repeating identical context on every prompt is pure cost.
            const injection = (0, context_1.buildInjection)(store);
            if (!injection)
                return;
            const key = input.session_id ?? "unknown";
            if ((0, hookstate_1.readHookState)(store.root).injected[key] === injection.hash)
                return;
            emitContext("UserPromptSubmit", injection.text);
            (0, hookstate_1.updateHookState)(store.root, (s) => {
                s.injected[key] = injection.hash;
            });
            return;
        }
        case "Stop": {
            collectTurn(store, input);
            if ((0, refresh_1.shouldAutoRefresh)((0, refresh_1.pendingStats)(store)))
                (0, refresh_1.spawnBackgroundRefresh)(cwd, entry);
            return;
        }
        case "PreCompact": {
            // Last chance to durably capture what is about to leave the context
            // window. The fold itself runs detached so compaction is not delayed.
            collectTurn(store, input);
            if ((0, refresh_1.pendingStats)(store).turns > 0)
                (0, refresh_1.spawnBackgroundRefresh)(cwd, entry);
            return;
        }
        case "SessionEnd": {
            // Must return fast; collecting is pure file I/O and the fold is detached.
            collectTurn(store, input);
            if ((0, refresh_1.pendingStats)(store).turns > 0)
                (0, refresh_1.spawnBackgroundRefresh)(cwd, entry);
            return;
        }
        default:
            return;
    }
}
/**
 * Read the hook payload from stdin.
 *
 * stdin is destroyed as soon as the payload is in hand. A host that writes the
 * JSON but leaves the pipe open would otherwise keep this process alive as an
 * active handle until its own hook timeout expired — turning a few milliseconds
 * of work into a visible stall on every single turn.
 */
function readStdin() {
    return new Promise((resolve) => {
        let data = "";
        const done = () => {
            clearTimeout(timer);
            process.stdin.destroy();
            resolve(data);
        };
        // Cap the wait, but never let the cap itself hold the event loop open.
        const timer = setTimeout(done, 5_000);
        timer.unref?.();
        process.stdin.setEncoding("utf8");
        process.stdin.on("data", (chunk) => {
            data += chunk;
            // The payload is exactly one JSON object, so a successful parse means
            // we already have all of it. Returning here instead of waiting for EOF
            // is what keeps the hook instant on a host that never closes the pipe.
            if (!data.trimStart().startsWith("{"))
                return;
            try {
                JSON.parse(data);
                done();
            }
            catch {
                // still a partial payload — keep reading
            }
        });
        process.stdin.on("end", done);
        process.stdin.on("error", done);
    });
}
