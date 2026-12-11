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
const node_path_1 = require("node:path");
const git_1 = require("./git");
const context_1 = require("./context");
const hookstate_1 = require("./hookstate");
const llm_1 = require("./llm");
const refresh_1 = require("./refresh");
const maintenance_1 = require("./maintenance");
const refreshstatus_1 = require("./refreshstatus");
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
function emitContext(event, text, systemMessage) {
    process.stdout.write(`${JSON.stringify({ ...(systemMessage ? { systemMessage } : {}), hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`);
}
/** One-line user-facing warning when the store root had to fall back. */
function fallbackWarning(store, projectRoot) {
    return [startupWarning(store), (0, maintenance_1.suggestionNotice)(store, projectRoot)].filter(Boolean).join(" ") || undefined;
}
function startupWarning(store) {
    const last = (0, refreshstatus_1.readRefreshStatus)(store.root);
    const refresh = last && !last.ok && last.failures >= 2
        ? `claude-handoff: the last ${last.failures} background refreshes failed (${last.error}). Run \`/handoff doctor\`.`
        : undefined;
    const fb = (0, store_1.storeHomeFallback)();
    if (!fb)
        return refresh;
    const fbText = `claude-handoff: cannot write ${fb.wanted} (${fb.reason}); using ${fb.actual} instead — handoffs may not survive a reboot. Fix the directory's ownership or set CLAUDE_HANDOFF_DIR to a writable path.`;
    return [refresh, fbText].filter(Boolean).join(" ");
}
/**
 * Read whatever the transcript gained since the last hook and append it as one
 * durable event. Returns true when something was recorded.
 *
 * `discard` still reads and still advances the cursor, but records nothing —
 * that is how a pause works here. Leaving the cursor behind instead would mean
 * the first hook after `resume` reads the whole paused stretch back in, which
 * is exactly the content the user asked to leave out.
 */
function collectTurn(store, input, discard = false) {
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
    if (discard || !collected.turn.any)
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
    const { store, projectRoot } = openStore(cwd);
    // A user-requested pause mutes RECORDING only. Injection still runs below,
    // so the agent keeps reading the documents it must not currently write.
    const paused = (0, hookstate_1.isPausedForSession)((0, node_path_1.dirname)(store.root), input.session_id);
    switch (event) {
        case "SessionStart": {
            // Fires for startup, resume, /clear, and the session that continues
            // after a compaction — every point where context was just rebuilt.
            const injection = (0, context_1.buildInjection)(store);
            // A resumed session already carries the identical documents in its
            // transcript; appending them again is pure duplicate context.
            const prior = (0, hookstate_1.readHookState)(store.root).injected[input.session_id ?? "unknown"];
            if (input.source === "resume" && injection && prior === injection.hash)
                return;
            const warning = fallbackWarning(store, projectRoot);
            if (!injection) {
                // Nothing to inject, but a degraded store must still be visible.
                if (warning)
                    process.stdout.write(`${JSON.stringify({ systemMessage: warning })}\n`);
                return;
            }
            emitContext("SessionStart", injection.text, warning);
            (0, hookstate_1.updateHookState)(store.root, (s) => {
                s.injected[input.session_id ?? "unknown"] = injection.hash;
            });
            return;
        }
        case "UserPromptSubmit": {
            // Inject at most ONCE per session here, and only when SessionStart had
            // nothing to give (a store that was still empty then, or a hook that
            // did not fire).
            //
            // Deliberately NOT "re-inject whenever the documents changed": hook
            // context is appended to the conversation permanently, unlike pi's
            // per-request message rewrite. Since a refresh lands every few turns,
            // change-triggered injection re-appends the whole handoff ~20 times in
            // a 60-turn session — measured at ~94k tokens of duplicated context,
            // which then forces the compaction that triggers further refreshes.
            // Mid-session the model already lived through the work the handoff
            // summarises, so the copy buys nothing.
            const key = input.session_id ?? "unknown";
            if ((0, hookstate_1.readHookState)(store.root).injected[key])
                return;
            const injection = (0, context_1.buildInjection)(store);
            if (!injection)
                return;
            emitContext("UserPromptSubmit", injection.text);
            (0, hookstate_1.updateHookState)(store.root, (s) => {
                s.injected[key] = injection.hash;
            });
            return;
        }
        case "Stop": {
            // Paused: read the turn only to move the cursor past it, and fold
            // nothing. Events buffered before the pause stay durable in
            // events.jsonl and fold in once recording resumes.
            collectTurn(store, input, paused);
            if (!paused && (0, refresh_1.shouldAutoRefresh)((0, refresh_1.pendingStats)(store)))
                (0, refresh_1.spawnBackgroundRefresh)(cwd, entry);
            return;
        }
        case "PreCompact": {
            // Last chance to durably capture what is about to leave the context
            // window. The fold itself runs detached so compaction is not delayed.
            collectTurn(store, input, paused);
            if (!paused && (0, refresh_1.pendingStats)(store).turns > 0)
                (0, refresh_1.spawnBackgroundRefresh)(cwd, entry);
            return;
        }
        case "SessionEnd": {
            // Must return fast; collecting is pure file I/O and the fold is detached.
            collectTurn(store, input, paused);
            if (!paused && (0, refresh_1.pendingStats)(store).turns > 0)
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
