"use strict";
/**
 * `handoff doctor` — a self-check for the things that silently break this
 * plugin: an unwritable store, a `claude` binary hooks cannot find, hooks that
 * are missing or crash, and background refreshes that keep failing.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.runDoctor = runDoctor;
const node_child_process_1 = require("node:child_process");
const node_fs_1 = require("node:fs");
const node_os_1 = require("node:os");
const node_path_1 = require("node:path");
const git_1 = require("./git");
const hookstate_1 = require("./hookstate");
const llm_1 = require("./llm");
const refresh_1 = require("./refresh");
const refreshstatus_1 = require("./refreshstatus");
const store_1 = require("./store");
const REQUIRED_HOOKS = ["SessionStart", "UserPromptSubmit", "Stop", "PreCompact", "SessionEnd"];
const MARK = { ok: "✓", warn: "!", fail: "✗" };
/** dist/ lives one level below the plugin root. */
const pluginRoot = () => (0, node_path_1.join)(__dirname, "..");
function checkNode() {
    const major = Number.parseInt(process.versions.node.split(".")[0], 10);
    return major >= 18
        ? { level: "ok", label: "node", detail: `v${process.versions.node}` }
        : { level: "fail", label: "node", detail: `v${process.versions.node} — need >= 18` };
}
function checkVersion() {
    try {
        const v = JSON.parse((0, node_fs_1.readFileSync)((0, node_path_1.join)(pluginRoot(), "package.json"), "utf8")).version;
        return { level: "ok", label: "plugin", detail: `claude-handoff ${v ?? "?"} at ${pluginRoot()}` };
    }
    catch {
        return { level: "warn", label: "plugin", detail: `cannot read package.json under ${pluginRoot()}` };
    }
}
function checkStore() {
    const home = (0, store_1.storeHome)();
    const fb = (0, store_1.storeHomeFallback)();
    const checks = [];
    if (fb) {
        checks.push({
            level: "fail",
            label: "store",
            detail: `${fb.wanted} is not writable (${fb.reason}); using temporary ${fb.actual}. Fix ownership/flags (\`ls -laO ${(0, node_path_1.dirname)(fb.wanted)}\`) or set CLAUDE_HANDOFF_DIR.`,
        });
    }
    else {
        try {
            (0, node_fs_1.accessSync)(home, node_fs_1.constants.W_OK);
            checks.push({ level: "ok", label: "store", detail: `${home} is writable` });
        }
        catch (err) {
            checks.push({ level: "fail", label: "store", detail: `${home}: ${err.message}` });
        }
    }
    return checks;
}
function checkClaudeCli() {
    const cli = process.env.CLAUDE_HANDOFF_CLI?.trim() || "claude";
    const r = (0, node_child_process_1.spawnSync)(cli, ["--version"], { encoding: "utf8", timeout: 10_000 });
    if (r.error || r.status !== 0) {
        const why = r.error ? (r.error.code ?? r.error.message) : `exit ${r.status}`;
        return {
            level: "fail",
            label: "claude cli",
            detail: `\`${cli} --version\` failed (${why}). Background summaries cannot run; set CLAUDE_HANDOFF_CLI to the absolute path (\`which claude\`).`,
        };
    }
    return { level: "ok", label: "claude cli", detail: `${cli}: ${r.stdout.trim()}` };
}
function checkHooksFile() {
    const path = (0, node_path_1.join)(pluginRoot(), "hooks", "hooks.json");
    try {
        const hooks = JSON.parse((0, node_fs_1.readFileSync)(path, "utf8")).hooks ?? {};
        const missing = REQUIRED_HOOKS.filter((h) => !(h in hooks));
        return missing.length
            ? { level: "fail", label: "hooks", detail: `hooks.json is missing: ${missing.join(", ")}` }
            : { level: "ok", label: "hooks", detail: `all ${REQUIRED_HOOKS.length} events declared in hooks.json` };
    }
    catch (err) {
        return { level: "fail", label: "hooks", detail: `cannot read ${path}: ${err.message}` };
    }
}
/** Run the real hook entry point against a throwaway store, as Claude Code would. */
function checkHookSmoke() {
    const entry = (0, node_path_1.join)(__dirname, "main.js");
    if (!(0, node_fs_1.existsSync)(entry))
        return { level: "warn", label: "hook run", detail: `${entry} not found (running from source?)` };
    const dir = (0, node_fs_1.mkdtempSync)((0, node_path_1.join)((0, node_os_1.tmpdir)(), "handoff-doctor-"));
    try {
        const started = Date.now();
        const r = (0, node_child_process_1.spawnSync)(process.execPath, [entry, "hook"], {
            input: JSON.stringify({ hook_event_name: "SessionStart", session_id: "doctor", cwd: dir, source: "startup" }),
            encoding: "utf8",
            timeout: 15_000,
            env: { ...process.env, CLAUDE_HANDOFF_DIR: dir, AGENT_HANDOFF_DIR: "", CLAUDE_HANDOFF_CHILD: "" },
        });
        const ms = Date.now() - started;
        if (r.error || r.status !== 0)
            return { level: "fail", label: "hook run", detail: `hook process failed: ${r.error?.message ?? `exit ${r.status}`} ${r.stderr}`.trim() };
        return ms > 3000
            ? { level: "warn", label: "hook run", detail: `exits cleanly but took ${ms}ms` }
            : { level: "ok", label: "hook run", detail: `exits cleanly in ${ms}ms` };
    }
    finally {
        (0, node_fs_1.rmSync)(dir, { recursive: true, force: true });
    }
}
function checkProject(cwd) {
    const checks = [];
    const projectRoot = (0, git_1.resolveProjectRoot)(cwd);
    const branch = (0, git_1.detectBranch)(projectRoot);
    checks.push({ level: "ok", label: "project", detail: `${projectRoot} @ ${branch}` });
    const store = store_1.HandoffStore.forCwdAndBranch(projectRoot, branch);
    try {
        store.initSync();
    }
    catch (err) {
        checks.push({ level: "fail", label: "branch store", detail: `${store.root}: ${err.message}` });
        return checks;
    }
    const pause = (0, hookstate_1.readPause)((0, node_path_1.dirname)(store.root));
    checks.push(pause
        ? { level: "warn", label: "recording", detail: `PAUSED since ${pause.pausedAt} (\`handoff resume\`)` }
        : { level: "ok", label: "recording", detail: "on" });
    const pending = (0, refresh_1.pendingStats)(store);
    checks.push({ level: "ok", label: "pending", detail: `${pending.turns} turn(s), ~${pending.chars} chars awaiting refresh` });
    const last = (0, refreshstatus_1.readRefreshStatus)(store.root);
    if (!last)
        checks.push({ level: "ok", label: "last refresh", detail: "none yet" });
    else
        checks.push({ level: last.ok ? "ok" : last.failures >= 2 ? "fail" : "warn", label: "last refresh", detail: (0, refreshstatus_1.describeRefresh)(last) ?? "" });
    return checks;
}
async function checkLive() {
    try {
        const started = Date.now();
        const r = await (0, llm_1.callLlm)("Reply with exactly: ok", "ping", 60_000);
        return { level: "ok", label: "live summary", detail: `${r.modelSource} answered in ${Date.now() - started}ms` };
    }
    catch (err) {
        return { level: "fail", label: "live summary", detail: err.message };
    }
}
async function runDoctor(cwd, live) {
    const checks = [checkNode(), checkVersion(), ...checkStore(), checkClaudeCli(), checkHooksFile(), checkHookSmoke(), ...checkProject(cwd)];
    checks.push(live ? await checkLive() : { level: "ok", label: "live summary", detail: "skipped (run `handoff doctor --live` to make one real model call)" });
    const width = Math.max(...checks.map((c) => c.label.length));
    const lines = checks.map((c) => `${MARK[c.level]} ${c.label.padEnd(width)}  ${c.detail}`);
    const fails = checks.filter((c) => c.level === "fail").length;
    const warns = checks.filter((c) => c.level === "warn").length;
    lines.push("", fails ? `${fails} problem(s) found.` : warns ? `No problems; ${warns} warning(s).` : "All checks passed.");
    return { text: lines.join("\n"), failed: fails > 0 };
}
