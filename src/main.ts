/**
 * Single entry point: hook runner, background refresher, and command line.
 *
 * One executable keeps the plugin manifest trivial and guarantees all three
 * surfaces resolve the same store for the same directory.
 */

import { runCli } from "./cli";
import { readStdin, runHook, type HookInput } from "./hook";
import { detectBranch, resolveProjectRoot } from "./git";
import { isChildProcess } from "./llm";
import { acquireRefreshLock, refreshNow } from "./refresh";
import { recordRefresh } from "./refreshstatus";
import { HandoffStore, migrateProjectKey } from "./store";

/** Path this process was started from; background refreshes re-enter through it. */
const ENTRY = __filename;

/** Fold pending events for one project. Runs detached, so it owns its process. */
async function internalRefresh(argv: string[]): Promise<number> {
	if (isChildProcess()) return 0;
	const cwdIndex = argv.indexOf("--cwd");
	const cwd = cwdIndex >= 0 ? argv[cwdIndex + 1] : process.cwd();
	const projectRoot = resolveProjectRoot(cwd);
	migrateProjectKey(cwd, projectRoot);
	const store = HandoffStore.forCwdAndBranch(projectRoot, detectBranch(projectRoot));
	store.initSync();

	const release = acquireRefreshLock(store);
	if (!release) return 0; // another refresh is already folding these events
	try {
		const outcome = await refreshNow(store);
		if (!outcome.skipped) recordRefresh(store.root, true);
	} catch (err) {
		recordRefresh(store.root, false, (err as Error).message);
		if (process.env.CLAUDE_HANDOFF_DEBUG) process.stderr.write(`[claude-handoff] refresh failed: ${(err as Error).message}\n`);
		return 1;
	} finally {
		release();
	}
	return 0;
}

async function main(): Promise<number> {
	const argv = process.argv.slice(2);

	if (argv[0] === "hook") {
		// A hook must never break the session it is attached to: swallow
		// everything, emit nothing, exit 0.
		try {
			const raw = await readStdin();
			const input = (raw.trim() ? JSON.parse(raw) : {}) as HookInput;
			await runHook(input, ENTRY);
		} catch (err) {
			if (process.env.CLAUDE_HANDOFF_DEBUG) process.stderr.write(`[claude-handoff] hook failed: ${(err as Error).message}\n`);
		}
		return 0;
	}

	if (argv[0] === "internal-refresh") return internalRefresh(argv);

	return runCli(argv, process.cwd());
}

main().then(
	(code) => {
		process.exitCode = code;
	},
	(err) => {
		process.stderr.write(`handoff: ${(err as Error).message}\n`);
		process.exitCode = 1;
	},
);
