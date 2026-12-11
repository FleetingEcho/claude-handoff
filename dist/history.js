"use strict";
/**
 * Handoff history: list, diff and restore earlier versions of handoff.md.
 *
 * The versions already exist — every refresh and `clear` snapshots the old
 * document into the event log — so this only exposes them. Newest first, so
 * `1` is "the version before the latest rewrite".
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.lineDiff = lineDiff;
exports.describeHistory = describeHistory;
exports.describeDiff = describeDiff;
exports.restoreVersion = restoreVersion;
/** Minimal LCS line diff: changed lines only, with `context` unchanged lines around them. */
function lineDiff(before, after, context = 1) {
    const a = before.split("\n");
    const b = after.split("\n");
    const n = a.length;
    const m = b.length;
    // Documents are capped at ~16k chars, so the quadratic table stays small.
    const lcs = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--)
        for (let j = m - 1; j >= 0; j--)
            lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    const ops = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j])
            ops.push({ tag: " ", text: a[i++] }), j++;
        else if (lcs[i + 1][j] >= lcs[i][j + 1])
            ops.push({ tag: "-", text: a[i++] });
        else
            ops.push({ tag: "+", text: b[j++] });
    }
    while (i < n)
        ops.push({ tag: "-", text: a[i++] });
    while (j < m)
        ops.push({ tag: "+", text: b[j++] });
    const keep = new Array(ops.length).fill(false);
    ops.forEach((op, idx) => {
        if (op.tag === " ")
            return;
        for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++)
            keep[k] = true;
    });
    const out = [];
    let gap = false;
    ops.forEach((op, idx) => {
        if (!keep[idx])
            return void (gap = out.length > 0);
        if (gap)
            out.push("  …");
        gap = false;
        out.push(`${op.tag} ${op.text}`);
    });
    return out.join("\n");
}
function describeHistory(store) {
    const snaps = store.readSnapshots(10);
    if (!snaps.length)
        return "handoff: no earlier versions yet — one is saved each time the handoff is rewritten";
    const rows = snaps.map((s, idx) => {
        const heading = s.doc.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim().slice(0, 60) ?? "";
        return `  ${idx + 1}. ${s.timestamp}  ${String(s.doc.length).padStart(5)} chars  ${heading}`;
    });
    return [`handoff: ${snaps.length} earlier version(s), newest first`, ...rows, "", "`handoff diff <n>` shows what changed since version n; `handoff restore <n>` brings it back."].join("\n");
}
function pick(store, arg) {
    const n = Number.parseInt(arg || "1", 10);
    const snaps = store.readSnapshots(10);
    if (!Number.isInteger(n) || n < 1 || n > snaps.length)
        return `handoff: no version "${arg || "1"}" — run \`handoff history\` (${snaps.length} available)`;
    return snaps[n - 1];
}
function describeDiff(store, arg) {
    const snap = pick(store, arg);
    if (typeof snap === "string")
        return snap;
    const diff = lineDiff(snap.doc.trimEnd(), store.readHandoff().trimEnd());
    return diff.includes("\n") || /^[+-] /.test(diff) ? `--- version ${arg || 1} (${snap.timestamp})\n+++ current\n${diff}` : "handoff: identical to the current handoff";
}
function restoreVersion(store, arg) {
    const snap = pick(store, arg);
    if (typeof snap === "string")
        return snap;
    // snapshot:true keeps the version being replaced, so a restore is itself undoable.
    store.writeHandoff(snap.doc, { snapshot: true });
    return `handoff: restored the version from ${snap.timestamp}. The replaced version is now version 1. Events not yet folded in will be applied on top at the next refresh.`;
}
