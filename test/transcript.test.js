// Runs against the compiled output: `npm run build && npm test`.
const test = require("node:test");
const assert = require("node:assert");
const { mkdtempSync, writeFileSync, appendFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { collectSince } = require("../dist/transcript.js");

const line = (o) => `${JSON.stringify(o)}\n`;
const tmp = () => join(mkdtempSync(join(tmpdir(), "handoff-test-")), "t.jsonl");

const session = [
	{ type: "user", message: { role: "user", content: "fix the bug" } },
	{
		type: "assistant",
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "On it." },
				{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: "/a.ts" } },
				{ type: "tool_use", id: "t2", name: "Write", input: { file_path: "/b.ts" } },
			],
		},
	},
	{
		type: "user",
		message: {
			role: "user",
			content: [
				{ type: "tool_result", tool_use_id: "t1", content: "ok" },
				{ type: "tool_result", tool_use_id: "t2", content: "denied", is_error: true },
			],
		},
	},
];

test("collects excerpts and only successful writes as changed files", () => {
	const p = tmp();
	writeFileSync(p, session.map(line).join(""));
	const r = collectSince(p, undefined);
	assert.ok(r.turn.any);
	assert.deepStrictEqual(r.turn.changedFiles, ["/a.ts"]);
	assert.ok(r.turn.excerpts.some((e) => e.role === "user" && e.text === "fix the bug"));
	assert.ok(r.turn.excerpts.some((e) => e.role === "tool" && e.text.startsWith("[error]")));
});

test("cursor makes the next read incremental", () => {
	const p = tmp();
	writeFileSync(p, session.map(line).join(""));
	const first = collectSince(p, undefined);
	assert.strictEqual(collectSince(p, first.next).turn.any, false);
	appendFileSync(p, line({ type: "user", message: { role: "user", content: "next" } }));
	const second = collectSince(p, first.next);
	assert.deepStrictEqual(second.turn.excerpts.map((e) => e.text), ["next"]);
});

test("corrupt and partial lines do not abort or get consumed early", () => {
	const p = tmp();
	writeFileSync(p, `not json\n${line(session[0])}{"partial":`);
	const r = collectSince(p, undefined);
	assert.strictEqual(r.turn.excerpts.length, 1);
	assert.ok(r.next.offset < require("node:fs").statSync(p).size, "partial tail left for next time");
});

test("secrets are redacted before they are recorded", () => {
	const p = tmp();
	writeFileSync(p, line({ type: "user", message: { role: "user", content: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" } }));
	const r = collectSince(p, undefined);
	assert.ok(!r.turn.excerpts[0].text.includes("abcdefghijklmnopqrstuvwxyz0123456789"));
});

test("a missing transcript yields null", () => {
	assert.strictEqual(collectSince("/nonexistent/x.jsonl", undefined), null);
});
