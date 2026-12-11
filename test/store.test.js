const test = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const run = (env, code) =>
	JSON.parse(execFileSync(process.execPath, ["-e", code], { env: { ...process.env, ...env }, encoding: "utf8" }));
const probe = `const s=require("./dist/store.js");const h=s.storeHome();console.log(JSON.stringify({h,fb:s.storeHomeFallback()}))`;

test("uses the requested directory when it is writable", () => {
	const dir = join(mkdtempSync(join(tmpdir(), "handoff-home-")), "store");
	const r = run({ CLAUDE_HANDOFF_DIR: dir, AGENT_HANDOFF_DIR: "" }, probe);
	assert.strictEqual(r.h, dir);
	assert.strictEqual(r.fb, null);
});

test("falls back to a writable directory when the requested one is not", () => {
	const r = run({ CLAUDE_HANDOFF_DIR: "/dev/null/nope", AGENT_HANDOFF_DIR: "" }, probe);
	assert.notStrictEqual(r.h, "/dev/null/nope");
	assert.strictEqual(r.fb.wanted, "/dev/null/nope");
	assert.ok(r.fb.reason);
});

test("stripEmptySections drops bodiless headings only", () => {
	const { stripEmptySections } = require("../dist/context.js");
	const out = stripEmptySections("# A\n\n# B\n- x\n\n# C\n");
	assert.strictEqual(out.trim(), "# B\n- x");
});

test("refresh status records consecutive failures and resets on success", () => {
	const { recordRefresh, readRefreshStatus } = require("../dist/refreshstatus.js");
	const dir = mkdtempSync(join(tmpdir(), "handoff-rs-"));
	assert.strictEqual(readRefreshStatus(dir), null);
	recordRefresh(dir, false, "boom");
	recordRefresh(dir, false, "boom2");
	assert.deepStrictEqual([readRefreshStatus(dir).failures, readRefreshStatus(dir).error], [2, "boom2"]);
	recordRefresh(dir, true);
	assert.strictEqual(readRefreshStatus(dir).failures, 0);
});

test("doctor reports a broken claude CLI and exits non-zero", () => {
	const r = require("node:child_process").spawnSync(process.execPath, ["dist/main.js", "doctor"], {
		encoding: "utf8",
		env: { ...process.env, CLAUDE_HANDOFF_CLI: "/nonexistent/claude" },
	});
	assert.strictEqual(r.status, 1);
	assert.match(r.stdout, /✗ claude cli/);
});

test("lineDiff shows only changed lines with context", () => {
	const { lineDiff } = require("../dist/history.js");
	const d = lineDiff("a\nb\nc\nd\ne\nf", "a\nb\nX\nd\ne\nf", 1);
	assert.strictEqual(d, "  b\n- c\n+ X\n  d");
});

test("history lists snapshots, diff compares, restore is undoable", () => {
	const { HandoffStore } = require("../dist/store.js");
	const { describeHistory, describeDiff, restoreVersion } = require("../dist/history.js");
	const dir = mkdtempSync(join(tmpdir(), "handoff-hist-"));
	const prev = process.env.CLAUDE_HANDOFF_DIR;
	process.env.CLAUDE_HANDOFF_DIR = dir;
	try {
		const store = HandoffStore.forCwdAndBranch(dir, "main");
		store.initSync();
		assert.match(describeHistory(store), /no earlier versions/);
		store.writeHandoff("# Current Goal\n- first version of the plan", { snapshot: true });
		store.writeHandoff("# Current Goal\n- second version of the plan", { snapshot: true });
		assert.match(describeHistory(store), /1 earlier version/);
		assert.match(describeDiff(store, "1"), /- - first version of the plan\n\+ - second version of the plan/);
		restoreVersion(store, "1");
		assert.match(store.readHandoff(), /first/);
		assert.match(describeDiff(store, "1"), /- - second version of the plan\n\+ - first version of the plan/);
		assert.match(describeDiff(store, "9"), /no version/);
	} finally {
		prev === undefined ? delete process.env.CLAUDE_HANDOFF_DIR : (process.env.CLAUDE_HANDOFF_DIR = prev);
	}
});

test("export then import moves handoff, knowledge and pins; bad bundles are rejected", () => {
	const { HandoffStore } = require("../dist/store.js");
	const { exportBundle, importBundle } = require("../dist/transfer.js");
	const fs = require("node:fs");
	const prev = process.env.CLAUDE_HANDOFF_DIR;
	const mk = (name) => {
		const dir = mkdtempSync(join(tmpdir(), `handoff-${name}-`));
		process.env.CLAUDE_HANDOFF_DIR = dir;
		const store = HandoffStore.forCwdAndBranch(dir, "main");
		store.initSync();
		return { dir, store };
	};
	try {
		const a = mk("a");
		a.store.writeHandoff("# Current Goal\n- ship the export feature today", { snapshot: true });
		a.store.appendProjectKnowledge("Conventions", "use tabs for indentation");
		a.store.appendPinned("never edit dist by hand");
		const file = join(a.dir, "bundle.json");
		assert.match(exportBundle(a.store, a.dir, "main", [file]), /exported/);
		assert.match(exportBundle(a.store, a.dir, "main", [file]), /already exists/);

		const b = mk("b");
		assert.match(importBundle(b.store, "main", [file, "--dry-run"]), /dry run/);
		assert.match(importBundle(b.store, "main", [file]), /imported/);
		assert.match(b.store.readHandoff(), /ship the export feature/);
		assert.ok(b.store.readProjectKnowledge().includes("use tabs for indentation"));
		assert.ok(b.store.pinnedNotes().some((p) => p.includes("never edit dist by hand")));

		const bad = join(b.dir, "bad.json");
		fs.writeFileSync(bad, '{"format":"nope"}');
		assert.match(importBundle(b.store, "main", [bad]), /not an agent-handoff bundle/);
		assert.match(importBundle(b.store, "main", [join(b.dir, "missing.json")]), /not found/);
	} finally {
		prev === undefined ? delete process.env.CLAUDE_HANDOFF_DIR : (process.env.CLAUDE_HANDOFF_DIR = prev);
	}
});

test("prune archives only stores of deleted, idle branches; merged branches are detected", () => {
	const { execSync } = require("node:child_process");
	const fs = require("node:fs");
	const { HandoffStore } = require("../dist/store.js");
	const { findStaleStores, archiveStores, mergedBranches } = require("../dist/maintenance.js");
	const prev = process.env.CLAUDE_HANDOFF_DIR;
	const home = mkdtempSync(join(tmpdir(), "handoff-prune-home-"));
	const repo = mkdtempSync(join(tmpdir(), "handoff-prune-repo-"));
	process.env.CLAUDE_HANDOFF_DIR = home;
	const sh = (c) => execSync(c, { cwd: repo, stdio: "ignore" });
	try {
		sh("git init -q -b main && git config user.email a@b.c && git config user.name t && git commit -q --allow-empty -m init");
		sh("git branch feature-done && git branch feature-live");
		const body = "# Current Goal\n- real content that is long enough to count";
		const gone = HandoffStore.forCwdAndBranch(repo, "deleted-branch");
		gone.initSync();
		gone.writeHandoff(body, { snapshot: false });
		const live = HandoffStore.forCwdAndBranch(repo, "feature-live");
		live.initSync();
		live.writeHandoff(body, { snapshot: false });

		assert.deepStrictEqual(findStaleStores(repo, "main", 30), [], "recent stores are kept");
		const stale = findStaleStores(repo, "main", 0);
		assert.deepStrictEqual(stale.map((s) => s.branch), ["deleted-branch"]);
		assert.deepStrictEqual(archiveStores(repo, stale), ["deleted-branch"]);
		assert.ok(!fs.existsSync(gone.root), "moved out of the scanned location");
		assert.ok(fs.existsSync(live.root), "branch still in git is untouched");

		const merged = mergedBranches(repo);
		assert.ok(merged.has("feature-done") && !merged.has("main"));
	} finally {
		prev === undefined ? delete process.env.CLAUDE_HANDOFF_DIR : (process.env.CLAUDE_HANDOFF_DIR = prev);
	}
});
