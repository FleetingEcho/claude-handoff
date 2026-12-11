"use strict";
/**
 * Export and import of a branch handoff (optionally with project knowledge and
 * pins), as one JSON file — for moving to another machine or handing a branch to
 * a colleague. Everything imported is re-redacted: a bundle is untrusted input.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildBundle = buildBundle;
exports.exportBundle = exportBundle;
exports.importBundle = importBundle;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const redact_1 = require("./redact");
const store_1 = require("./store");
const FORMAT = "agent-handoff-bundle";
/** Bundles are host-neutral: accept the names earlier versions wrote. */
const ACCEPTED_FORMATS = new Set([FORMAT, "claude-handoff-bundle", "codex-handoff-bundle"]);
const MAX_BUNDLE_BYTES = 1024 * 1024;
function parseKnowledge(markdown) {
    const out = [];
    let section = null;
    for (const line of markdown.split("\n")) {
        const heading = /^#\s+(.+?)\s*$/.exec(line);
        if (heading) {
            section = store_1.PROJECT_SECTIONS.includes(heading[1]) ? heading[1] : null;
        }
        else if (section && line.startsWith("- ")) {
            out.push({ section, statement: line.slice(2).trim() });
        }
    }
    return out;
}
function buildBundle(store, projectRoot, branch, branchOnly) {
    return {
        format: FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        project: (0, node_path_1.basename)(projectRoot),
        branch,
        handoff: (0, redact_1.redact)(store.readHandoff()),
        knowledge: branchOnly ? [] : parseKnowledge((0, redact_1.redact)(store.readProjectKnowledge())),
        pins: branchOnly ? [] : store.pinnedNotes().map((p) => (0, redact_1.redact)(p.replace(/^-\s*/, ""))),
    };
}
function exportBundle(store, projectRoot, branch, args) {
    const branchOnly = args.includes("--branch-only");
    const force = args.includes("--force");
    const file = args.find((a) => !a.startsWith("--"));
    if (!store_1.HandoffStore.hasRealContent(store.readHandoff()))
        return "handoff: nothing to export — this branch has no handoff content yet";
    const json = `${JSON.stringify(buildBundle(store, projectRoot, branch, branchOnly), null, 2)}\n`;
    if (!file)
        return json.trimEnd(); // stdout, so it can be piped
    const path = (0, node_path_1.resolve)(file);
    if ((0, node_fs_1.existsSync)(path) && !force)
        return `handoff: ${path} already exists — pass --force to overwrite`;
    (0, node_fs_1.writeFileSync)(path, json);
    return `handoff: exported ${branchOnly ? "the branch handoff" : "the branch handoff, project knowledge and pins"} to ${path}`;
}
function parseBundle(path) {
    if (!(0, node_fs_1.existsSync)(path))
        return `handoff: ${path} not found`;
    if ((0, node_fs_1.statSync)(path).size > MAX_BUNDLE_BYTES)
        return `handoff: ${path} is larger than ${MAX_BUNDLE_BYTES / 1024} KiB — not a handoff bundle`;
    let raw;
    try {
        raw = JSON.parse((0, node_fs_1.readFileSync)(path, "utf8"));
    }
    catch {
        return `handoff: ${path} is not valid JSON`;
    }
    if (!ACCEPTED_FORMATS.has(raw?.format) || raw?.version !== 1 || typeof raw.handoff !== "string")
        return `handoff: ${path} is not an agent-handoff bundle (version 1)`;
    const knowledge = (Array.isArray(raw.knowledge) ? raw.knowledge : []).filter((k) => k && store_1.PROJECT_SECTIONS.includes(k.section) && typeof k.statement === "string" && k.statement.trim());
    const pins = (Array.isArray(raw.pins) ? raw.pins : []).filter((p) => typeof p === "string" && p.trim().length > 0);
    return {
        format: FORMAT,
        version: 1,
        exportedAt: String(raw.exportedAt ?? ""),
        project: String(raw.project ?? "?"),
        branch: String(raw.branch ?? "?"),
        handoff: raw.handoff,
        knowledge,
        pins,
    };
}
function importBundle(store, branch, args) {
    const file = args.find((a) => !a.startsWith("--"));
    if (!file)
        return "handoff: import needs a file, e.g. `handoff import handoff.json` (add --dry-run to preview, --branch-only to skip knowledge and pins)";
    const bundle = parseBundle((0, node_path_1.resolve)(file));
    if (typeof bundle === "string")
        return bundle;
    const branchOnly = args.includes("--branch-only");
    const knowledge = branchOnly ? [] : bundle.knowledge;
    const pins = branchOnly ? [] : bundle.pins;
    const head = `bundle from ${bundle.project} @ ${bundle.branch} (${bundle.exportedAt || "unknown date"})`;
    const summary = `${bundle.handoff.length} chars of handoff, ${knowledge.length} knowledge fact(s), ${pins.length} pin(s)`;
    if (args.includes("--dry-run"))
        return `handoff: dry run — would import ${summary} from ${head} into branch ${branch}`;
    const replaced = store_1.HandoffStore.hasRealContent(store.readHandoff());
    try {
        store.writeHandoff((0, redact_1.redact)(bundle.handoff), { snapshot: true });
    }
    catch (err) {
        return `handoff: import failed — ${err.message}`;
    }
    let addedFacts = 0;
    for (const k of knowledge)
        if (store.appendProjectKnowledge(k.section, (0, redact_1.redact)(k.statement)))
            addedFacts++;
    let addedPins = 0;
    for (const p of pins)
        if (store.appendPinned((0, redact_1.redact)(p)))
            addedPins++;
    return [
        `handoff: imported ${head} into branch ${branch}.`,
        `  handoff replaced${replaced ? " (the previous one is version 1 in `handoff history`, restore with `handoff restore 1`)" : ""}; ${addedFacts}/${knowledge.length} knowledge fact(s) and ${addedPins}/${pins.length} pin(s) added (duplicates skipped).`,
    ].join("\n");
}
