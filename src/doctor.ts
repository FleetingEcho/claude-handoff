/**
 * `handoff doctor` — a self-check for the things that silently break this
 * plugin: an unwritable store, a `claude` binary hooks cannot find, hooks that
 * are missing or crash, and background refreshes that keep failing.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detectBranch, resolveProjectRoot } from "./git";
import { readPause } from "./hookstate";
import { callLlm } from "./llm";
import { pendingStats } from "./refresh";
import { describeRefresh, readRefreshStatus } from "./refreshstatus";
import { HandoffStore, storeHome, storeHomeFallback } from "./store";

type Level = "ok" | "warn" | "fail";
interface Check {
	level: Level;
	label: string;
	detail: string;
}

const REQUIRED_HOOKS = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"];
const MARK: Record<Level, string> = { ok: "✓", warn: "!", fail: "✗" };

/** dist/ lives one level below the plugin root. */
const pluginRoot = (): string => join(__dirname, "..");

function checkNode(): Check {
	const major = Number.parseInt(process.versions.node.split(".")[0], 10);
	return major >= 18
		? { level: "ok", label: "node", detail: `v${process.versions.node}` }
		: { level: "fail", label: "node", detail: `v${process.versions.node} — need >= 18` };
}

function checkVersion(): Check {
	try {
		const v = (JSON.parse(readFileSync(join(pluginRoot(), "package.json"), "utf8")) as { version?: string }).version;
		return { level: "ok", label: "plugin", detail: `claude-handoff ${v ?? "?"} at ${pluginRoot()}` };
	} catch {
		return { level: "warn", label: "plugin", detail: `cannot read package.json under ${pluginRoot()}` };
	}
}

function checkStore(): Check[] {
	const home = storeHome();
	const fb = storeHomeFallback();
	const checks: Check[] = [];
	if (fb) {
		checks.push({
			level: "fail",
			label: "store",
			detail: `${fb.wanted} is not writable (${fb.reason}); using temporary ${fb.actual}. Fix ownership/flags (\`ls -laO ${dirname(fb.wanted)}\`) or set CLAUDE_HANDOFF_DIR.`,
		});
	} else {
		try {
			accessSync(home, constants.W_OK);
			checks.push({ level: "ok", label: "store", detail: `${home} is writable` });
		} catch (err) {
			checks.push({ level: "fail", label: "store", detail: `${home}: ${(err as Error).message}` });
		}
	}
	return checks;
}

function checkClaudeCli(): Check {
	const cli = process.env.CLAUDE_HANDOFF_CLI?.trim() || "claude";
	const r = spawnSync(cli, ["--version"], { encoding: "utf8", timeout: 10_000 });
	if (r.error || r.status !== 0) {
		const why = r.error ? ((r.error as NodeJS.ErrnoException).code ?? r.error.message) : `exit ${r.status}`;
		return {
			level: "fail",
			label: "claude cli",
			detail: `\`${cli} --version\` failed (${why}). Background summaries cannot run; set CLAUDE_HANDOFF_CLI to the absolute path (\`which claude\`).`,
		};
	}
	return { level: "ok", label: "claude cli", detail: `${cli}: ${r.stdout.trim()}` };
}

function checkHooksFile(): Check {
	const path = join(pluginRoot(), "hooks", "hooks.json");
	try {
		const hooks = (JSON.parse(readFileSync(path, "utf8")) as { hooks?: Record<string, unknown> }).hooks ?? {};
		const missing = REQUIRED_HOOKS.filter((h) => !(h in hooks));
		return missing.length
			? { level: "fail", label: "hooks", detail: `hooks.json is missing: ${missing.join(", ")}` }
			: { level: "ok", label: "hooks", detail: `all ${REQUIRED_HOOKS.length} events declared in hooks.json` };
	} catch (err) {
		return { level: "fail", label: "hooks", detail: `cannot read ${path}: ${(err as Error).message}` };
	}
}

/** Run the real hook entry point against a throwaway store, as Claude Code would. */
function checkHookSmoke(): Check {
	const entry = join(__dirname, "main.js");
	if (!existsSync(entry)) return { level: "warn", label: "hook run", detail: `${entry} not found (running from source?)` };
	const dir = mkdtempSync(join(tmpdir(), "handoff-doctor-"));
	try {
		const started = Date.now();
		const r = spawnSync(process.execPath, [entry, "hook"], {
			input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "doctor", cwd: dir, source: "startup" }),
			encoding: "utf8",
			timeout: 15_000,
			env: { ...process.env, CLAUDE_HANDOFF_DIR: dir, AGENT_HANDOFF_DIR: "", CLAUDE_HANDOFF_CHILD: "" },
		});
		const ms = Date.now() - started;
		if (r.error || r.status !== 0) return { level: "fail", label: "hook run", detail: `hook process failed: ${r.error?.message ?? `exit ${r.status}`} ${r.stderr}`.trim() };
		return ms > 3000
			? { level: "warn", label: "hook run", detail: `exits cleanly but took ${ms}ms` }
			: { level: "ok", label: "hook run", detail: `exits cleanly in ${ms}ms` };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function checkProject(cwd: string): Check[] {
	const checks: Check[] = [];
	const projectRoot = resolveProjectRoot(cwd);
	const branch = detectBranch(projectRoot);
	checks.push({ level: "ok", label: "project", detail: `${projectRoot} @ ${branch}` });
	const store = HandoffStore.forCwdAndBranch(projectRoot, branch);
	try {
		store.initSync();
	} catch (err) {
		checks.push({ level: "fail", label: "branch store", detail: `${store.root}: ${(err as Error).message}` });
		return checks;
	}
	const pause = readPause(dirname(store.root));
	checks.push(
		pause
			? { level: "warn", label: "recording", detail: `PAUSED since ${pause.pausedAt} (\`handoff resume\`)` }
			: { level: "ok", label: "recording", detail: "on" },
	);
	const pending = pendingStats(store);
	checks.push({ level: "ok", label: "pending", detail: `${pending.turns} turn(s), ~${pending.chars} chars awaiting refresh` });
	const last = readRefreshStatus(store.root);
	if (!last) checks.push({ level: "ok", label: "last refresh", detail: "none yet" });
	else checks.push({ level: last.ok ? "ok" : last.failures >= 2 ? "fail" : "warn", label: "last refresh", detail: describeRefresh(last) ?? "" });
	return checks;
}

async function checkLive(): Promise<Check> {
	try {
		const started = Date.now();
		const r = await callLlm("Reply with exactly: ok", "ping", 60_000);
		return { level: "ok", label: "live summary", detail: `${r.modelSource} answered in ${Date.now() - started}ms` };
	} catch (err) {
		return { level: "fail", label: "live summary", detail: (err as Error).message };
	}
}

export async function runDoctor(cwd: string, live: boolean): Promise<{ text: string; failed: boolean }> {
	const checks: Check[] = [checkNode(), checkVersion(), ...checkStore(), checkClaudeCli(), checkHooksFile(), checkHookSmoke(), ...checkProject(cwd)];
	checks.push(live ? await checkLive() : { level: "ok", label: "live summary", detail: "skipped (run `handoff doctor --live` to make one real model call)" });
	const width = Math.max(...checks.map((c) => c.label.length));
	const lines = checks.map((c) => `${MARK[c.level]} ${c.label.padEnd(width)}  ${c.detail}`);
	const fails = checks.filter((c) => c.level === "fail").length;
	const warns = checks.filter((c) => c.level === "warn").length;
	lines.push("", fails ? `${fails} problem(s) found.` : warns ? `No problems; ${warns} warning(s).` : "All checks passed.");
	return { text: lines.join("\n"), failed: fails > 0 };
}
