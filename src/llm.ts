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

import { spawn } from "node:child_process";
import type { LlmCaller, LlmResult } from "./summarizer";

/** Marks a process spawned by this plugin. Hooks no-op when it is set. */
export const CHILD_ENV = "CLAUDE_HANDOFF_CHILD";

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

export function isChildProcess(): boolean {
	return !!process.env[CHILD_ENV];
}

/**
 * One non-interactive completion.
 *
 * `--max-turns 1` keeps the child to a single assistant response: the prompt
 * asks for a document, not for work, so no tool loop should start — and if the
 * model reached for a tool anyway, the turn limit stops it rather than letting
 * a background summarization edit the user's repository.
 */
export const callLlm: LlmCaller = (systemPrompt, userText, timeoutMs, abortSignal) =>
	new Promise<LlmResult>((resolve, reject) => {
		const args = ["-p", "--output-format", "text", "--max-turns", "1", "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands", "--append-system-prompt", systemPrompt];
		if (CONFIGURED_MODEL) args.push("--model", CONFIGURED_MODEL);

		const child = spawn(CLI, args, {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, [CHILD_ENV]: "1" },
		});

		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (fn: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			abortSignal?.removeEventListener("abort", onAbort);
			fn();
		};
		const kill = () => {
			try {
				child.kill("SIGKILL");
			} catch {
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
			if (abortSignal.aborted) return onAbort();
			abortSignal.addEventListener("abort", onAbort, { once: true });
		}

		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			// Bound the buffer: a chatty failure must not exhaust memory.
			stderr = (stderr + chunk).slice(-4_000);
		});
		child.on("error", (err) =>
			finish(() =>
				reject(
					new Error(
						`claude-handoff: could not run \`${CLI}\` (${(err as NodeJS.ErrnoException).code ?? err.message}); set CLAUDE_HANDOFF_CLI to its absolute path`,
					),
				),
			),
		);
		child.on("close", (code) =>
			finish(() => {
				const text = stdout.trim();
				if (code !== 0) return reject(new Error(`claude-handoff: ${CLI} exited ${code}${stderr ? `: ${stderr.trim()}` : ""}`));
				if (!text) return reject(new Error("claude-handoff: summarizer returned empty text"));
				resolve({ text, modelSource: CONFIGURED_MODEL ? `${CLI} --model ${CONFIGURED_MODEL}` : `${CLI} (default model)` });
			}),
		);

		child.stdin.on("error", () => {
			/* the close handler reports the real failure */
		});
		child.stdin.end(userText);
	});
