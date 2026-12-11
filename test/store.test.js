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
