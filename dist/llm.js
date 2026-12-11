"use strict";
/**
 * Model access for a hook process, via Claude Code's own headless mode.
 *
 * A hook is a short-lived child process: there is no session model handle to
 * borrow and no API key to assume. `claude -p` reuses whatever login the user
 * already has, so the summarizer costs no extra configuration and follows the
 * account the user is actually working under.
 *
 * Recursion guard: the child is itself a Claude Code session and will fire this
 * plugin's hooks. `CLAUDE_HANDOFF_CHILD` is set in its environment and checked
 * first thing in hook.ts, so a summarization never collects or summarizes
 * itself.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.callLlm = exports.CHILD_ENV = void 0;
exports.isChildProcess = isChildProcess;
const node_child_process_1 = require("node:child_process");
/** Marks a process spawned by this plugin. Hooks no-op when it is set. */
exports.CHILD_ENV = "CLAUDE_HANDOFF_CHILD";
/**
 * Summaries are plain document rewrites, so a small fast model is plenty and far
 * cheaper than the session's own. Override with CLAUDE_HANDOFF_MODEL=<model>, or
 * CLAUDE_HANDOFF_MODEL=default to use whatever the CLI would pick.
 */
const DEFAULT_MODEL = "haiku";
const MODEL_ENV = process.env.CLAUDE_HANDOFF_MODEL?.trim();
const CONFIGURED_MODEL = MODEL_ENV === "default" ? undefined : MODEL_ENV || DEFAULT_MODEL;
/** Binary to invoke; override when `claude` is not on PATH for hook processes. */
const CLI = process.env.CLAUDE_HANDOFF_CLI?.trim() || "claude";
function isChildProcess() {
    return !!process.env[exports.CHILD_ENV];
}
/**
 * One non-interactive completion.
 *
 * `--max-turns 1` keeps the child to a single assistant response: the prompt
 * asks for a document, not for work, so no tool loop should start — and if the
 * model reached for a tool anyway, the turn limit stops it rather than letting
 * a background summarization edit the user's repository.
 */
const callLlm = (systemPrompt, userText, timeoutMs, abortSignal) => new Promise((resolve, reject) => {
    const args = ["-p", "--output-format", "text", "--max-turns", "1", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--append-system-prompt", systemPrompt];
    if (CONFIGURED_MODEL)
        args.push("--model", CONFIGURED_MODEL);
    const child = (0, node_child_process_1.spawn)(CLI, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, [exports.CHILD_ENV]: "1" },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn) => {
        if (settled)
            return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        fn();
    };
    const kill = () => {
        try {
            child.kill("SIGKILL");
        }
        catch {
            /* already gone */
        }
    };
    const onAbort = () => {
        kill();
        finish(() => reject(new Error("claude-handoff: summarizer aborted")));
    };
    const timer = setTimeout(() => {
        kill();
        finish(() => reject(new Error(`claude-handoff: summarizer timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    if (abortSignal) {
        if (abortSignal.aborted)
            return onAbort();
        abortSignal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
        stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
        // Bound the buffer: a chatty failure must not exhaust memory.
        stderr = (stderr + chunk).slice(-4_000);
    });
    child.on("error", (err) => finish(() => reject(new Error(`claude-handoff: could not run \`${CLI}\` (${err.code ?? err.message}); set CLAUDE_HANDOFF_CLI to its absolute path`))));
    child.on("close", (code) => finish(() => {
        const text = stdout.trim();
        if (code !== 0)
            return reject(new Error(`claude-handoff: ${CLI} exited ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
        if (!text)
            return reject(new Error("claude-handoff: summarizer returned empty text"));
        resolve({ text, modelSource: CONFIGURED_MODEL ? `${CLI} --model ${CONFIGURED_MODEL}` : `${CLI} (default model)` });
    }));
    child.stdin.on("error", () => {
        /* the close handler reports the real failure */
    });
    child.stdin.end(userText);
});
exports.callLlm = callLlm;
