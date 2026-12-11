/**
 * Export and import of a branch handoff (optionally with project knowledge and
 * pins), as one JSON file — for moving to another machine or handing a branch to
 * a colleague. Everything imported is re-redacted: a bundle is untrusted input.
 */

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { redact } from "./redact";
import { HandoffStore, PROJECT_SECTIONS, type ProjectSection } from "./store";

const FORMAT = "agent-handoff-bundle";
/** Bundles are host-neutral: accept the names earlier versions wrote. */
const ACCEPTED_FORMATS = new Set([FORMAT, "claude-handoff-bundle", "codex-handoff-bundle"]);
const MAX_BUNDLE_BYTES = 1024 * 1024;

export interface Bundle {
	format: typeof FORMAT;
	version: 1;
	exportedAt: string;
	project: string;
	branch: string;
	handoff: string;
	knowledge: Array<{ section: ProjectSection; statement: string }>;
	pins: string[];
}

function parseKnowledge(markdown: string): Bundle["knowledge"] {
	const out: Bundle["knowledge"] = [];
	let section: ProjectSection | null = null;
	for (const line of markdown.split("\n")) {
		const heading = /^#\s+(.+?)\s*$/.exec(line);
		if (heading) {
			section = (PROJECT_SECTIONS as readonly string[]).includes(heading[1]) ? (heading[1] as ProjectSection) : null;
		} else if (section && line.startsWith("- ")) {
			out.push({ section, statement: line.slice(2).trim() });
		}
	}
	return out;
}

export function buildBundle(store: HandoffStore, projectRoot: string, branch: string, branchOnly: boolean): Bundle {
	return {
		format: FORMAT,
		version: 1,
		exportedAt: new Date().toISOString(),
		project: basename(projectRoot),
		branch,
		handoff: redact(store.readHandoff()),
		knowledge: branchOnly ? [] : parseKnowledge(redact(store.readProjectKnowledge())),
		pins: branchOnly ? [] : store.pinnedNotes().map((p) => redact(p.replace(/^-\s*/, ""))),
	};
}

export function exportBundle(store: HandoffStore, projectRoot: string, branch: string, args: string[]): string {
	const branchOnly = args.includes("--branch-only");
	const force = args.includes("--force");
	const file = args.find((a) => !a.startsWith("--"));
	if (!HandoffStore.hasRealContent(store.readHandoff())) return "handoff: nothing to export — this branch has no handoff content yet";
	const json = `${JSON.stringify(buildBundle(store, projectRoot, branch, branchOnly), null, 2)}\n`;
	if (!file) return json.trimEnd(); // stdout, so it can be piped
	const path = resolve(file);
	if (existsSync(path) && !force) return `handoff: ${path} already exists — pass --force to overwrite`;
	writeFileSync(path, json);
	return `handoff: exported ${branchOnly ? "the branch handoff" : "the branch handoff, project knowledge and pins"} to ${path}`;
}

function parseBundle(path: string): Bundle | string {
	if (!existsSync(path)) return `handoff: ${path} not found`;
	if (statSync(path).size > MAX_BUNDLE_BYTES) return `handoff: ${path} is larger than ${MAX_BUNDLE_BYTES / 1024} KiB — not a handoff bundle`;
	let raw: any;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return `handoff: ${path} is not valid JSON`;
	}
	if (!ACCEPTED_FORMATS.has(raw?.format) || raw?.version !== 1 || typeof raw.handoff !== "string") return `handoff: ${path} is not an agent-handoff bundle (version 1)`;
	const knowledge = (Array.isArray(raw.knowledge) ? raw.knowledge : []).filter(
		(k: any) => k && (PROJECT_SECTIONS as readonly string[]).includes(k.section) && typeof k.statement === "string" && k.statement.trim(),
	);
	const pins = (Array.isArray(raw.pins) ? raw.pins : []).filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0);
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

export function importBundle(store: HandoffStore, branch: string, args: string[]): string {
	const file = args.find((a) => !a.startsWith("--"));
	if (!file) return "handoff: import needs a file, e.g. `handoff import handoff.json` (add --dry-run to preview, --branch-only to skip knowledge and pins)";
	const bundle = parseBundle(resolve(file));
	if (typeof bundle === "string") return bundle;
	const branchOnly = args.includes("--branch-only");
	const knowledge = branchOnly ? [] : bundle.knowledge;
	const pins = branchOnly ? [] : bundle.pins;
	const head = `bundle from ${bundle.project} @ ${bundle.branch} (${bundle.exportedAt || "unknown date"})`;
	const summary = `${bundle.handoff.length} chars of handoff, ${knowledge.length} knowledge fact(s), ${pins.length} pin(s)`;
	if (args.includes("--dry-run")) return `handoff: dry run — would import ${summary} from ${head} into branch ${branch}`;

	const replaced = HandoffStore.hasRealContent(store.readHandoff());
	try {
		store.writeHandoff(redact(bundle.handoff), { snapshot: true });
	} catch (err) {
		return `handoff: import failed — ${(err as Error).message}`;
	}
	let addedFacts = 0;
	for (const k of knowledge) if (store.appendProjectKnowledge(k.section, redact(k.statement))) addedFacts++;
	let addedPins = 0;
	for (const p of pins) if (store.appendPinned(redact(p))) addedPins++;
	return [
		`handoff: imported ${head} into branch ${branch}.`,
		`  handoff replaced${replaced ? " (the previous one is version 1 in `handoff history`, restore with `handoff restore 1`)" : ""}; ${addedFacts}/${knowledge.length} knowledge fact(s) and ${addedPins}/${pins.length} pin(s) added (duplicates skipped).`,
	].join("\n");
}
