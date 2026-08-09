/**
 * Hook dispatcher.
 *
 * Every handler is best-effort: a handoff plugin must never be the reason a
 * session fails, so all failures are swallowed and the process exits 0 with no
 * output. Nothing here blocks on a model call — the only expensive work is
 * handed to a detached background process.
 */

import { detectBranch, resolveProjectRoot } from "./git";
import { buildInjection } from "./context";
import { readHookState, updateHookState } from "./hookstate";
import { isChildProcess } from "./llm";
import { pendingStats, shouldAutoRefresh, spawnBackgroundRefresh } from "./refresh";
import { HandoffStore, migrateProjectKey } from "./store";
import { collectSince } from "./transcript";

/** The subset of the hook payload this plugin uses. */
export interface HookInput {
	hook_event_name?: string;
	session_id?: string;
	transcript_path?: string | null;
	cwd?: string;
	source?: string;
	trigger?: string;
	reason?: string;
}

const DEBUG = () => !!process.env.CLAUDE_HANDOFF_DEBUG;

function debug(message: string): void {
	if (DEBUG()) process.stderr.write(`[claude-handoff] ${message}\n`);
}

function openStore(cwd: string): { store: HandoffStore; projectRoot: string; branch: string } {
	const projectRoot = resolveProjectRoot(cwd);
	migrateProjectKey(cwd, projectRoot);
	const branch = detectBranch(projectRoot);
	const store = HandoffStore.forCwdAndBranch(projectRoot, branch);
	store.initSync();
	return { store, projectRoot, branch };
}

/** Emit context back to Claude Code. */
function emitContext(event: string, text: string): void {
	process.stdout.write(
		`${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })}\n`,
	);
}

/**
 * Read whatever the transcript gained since the last hook and append it as one
 * durable event. Returns true when something was recorded.
 */
function collectTurn(store: HandoffStore, input: HookInput): boolean {
	const path = input.transcript_path;
	if (!path) return false;
	const state = readHookState(store.root);
	const collected = collectSince(path, state.transcripts[path]);
	if (!collected) return false;

	// Advance the cursor even for an empty read: those bytes are accounted for.
	updateHookState(store.root, (s) => {
		s.transcripts[path] = collected.next;
	});
	if (!collected.turn.any) return false;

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

export async function runHook(input: HookInput, entry: string): Promise<void> {
	// A summarization runs inside its own Claude Code session and fires these
	// same hooks. Without this guard the plugin would record and summarize its
	// own summarizing, forever.
	if (isChildProcess()) return;

	const event = input.hook_event_name ?? "";
	const cwd = input.cwd || process.cwd();
	const { store } = openStore(cwd);

	switch (event) {
		case "SessionStart": {
			// Fires for startup, resume, /clear, and the session that continues
			// after a compaction — every point where context was just rebuilt.
			const injection = buildInjection(store);
			if (!injection) return;
			emitContext("SessionStart", injection.text);
			updateHookState(store.root, (s) => {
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
			if (readHookState(store.root).injected[key]) return;
			const injection = buildInjection(store);
			if (!injection) return;
			emitContext("UserPromptSubmit", injection.text);
			updateHookState(store.root, (s) => {
				s.injected[key] = injection.hash;
			});
			return;
		}

		case "Stop": {
			collectTurn(store, input);
			if (shouldAutoRefresh(pendingStats(store))) spawnBackgroundRefresh(cwd, entry);
			return;
		}

		case "PreCompact": {
			// Last chance to durably capture what is about to leave the context
			// window. The fold itself runs detached so compaction is not delayed.
			collectTurn(store, input);
			if (pendingStats(store).turns > 0) spawnBackgroundRefresh(cwd, entry);
			return;
		}

		case "SessionEnd": {
			// Must return fast; collecting is pure file I/O and the fold is detached.
			collectTurn(store, input);
			if (pendingStats(store).turns > 0) spawnBackgroundRefresh(cwd, entry);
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
export function readStdin(): Promise<string> {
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
			if (!data.trimStart().startsWith("{")) return;
			try {
				JSON.parse(data);
				done();
			} catch {
				// still a partial payload — keep reading
			}
		});
		process.stdin.on("end", done);
		process.stdin.on("error", done);
	});
}
