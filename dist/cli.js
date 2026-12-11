"use strict";
/**
 * The `handoff` command line.
 *
 * pi exposed control through a registered slash command with an interactive UI.
 * A plugin command runs a shell command instead, so every operation here is
 * non-interactive and prints plain text: the slash commands and the bundled
 * skill both drive this same surface, which keeps agent-initiated and
 * user-initiated control identical.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.cmdProjectRefresh = cmdProjectRefresh;
exports.runCli = runCli;
const node_crypto_1 = require("node:crypto");
const node_path_1 = require("node:path");
const git_1 = require("./git");
const hookstate_1 = require("./hookstate");
const context_1 = require("./context");
const doctor_1 = require("./doctor");
const maintenance_1 = require("./maintenance");
const transfer_1 = require("./transfer");
const history_1 = require("./history");
const llm_1 = require("./llm");
const refreshstatus_1 = require("./refreshstatus");
const refresh_1 = require("./refresh");
const store_1 = require("./store");
const summarizer_1 = require("./summarizer");
/** Branch handoffs scanned per project-extraction model call. */
const PROJECT_SCAN_BRANCHES_PER_BATCH = 5;
function out(text) {
    process.stdout.write(`${text}\n`);
}
function openStore(cwd) {
    const projectRoot = (0, git_1.resolveProjectRoot)(cwd);
    (0, store_1.migrateProjectKey)(cwd, projectRoot);
    const branch = (0, git_1.detectBranch)(projectRoot);
    const store = store_1.HandoffStore.forCwdAndBranch(projectRoot, branch);
    store.initSync();
    return { store, projectRoot, branch };
}
// ---------------------------------------------------------------------------
// Branch handoff
// ---------------------------------------------------------------------------
/** Rough size of what the next session start will append to the context. */
function injectionTokens(store) {
    const injection = (0, context_1.buildInjection)(store);
    return injection ? `~${Math.round(injection.text.length / 4)} tokens added at each session start` : "nothing (no content yet)";
}
function cmdStatus(cwd) {
    const { store, projectRoot, branch } = openStore(cwd);
    const stats = (0, refresh_1.pendingStats)(store);
    const pending = store.readProjectCandidates().filter((c) => c.status === "suggested");
    const handoff = store.readHandoff();
    const pause = (0, hookstate_1.readPause)((0, node_path_1.dirname)(store.root));
    // Stores keyed to a subdirectory of this repo, left by launches from inside
    // it before repo-root keying. Named here rather than from a hook: a hook
    // would spend context on it every session, and nothing is ever moved.
    const orphans = (0, store_1.orphanSubdirStores)(projectRoot);
    out([
        `project:   ${projectRoot}`,
        `branch:    ${branch}`,
        `store:     ${store.root}`,
        ...((0, store_1.storeHomeFallback)()
            ? [`WARNING:   ${(0, store_1.storeHomeFallback)().wanted} is not writable (${(0, store_1.storeHomeFallback)().reason}); using a temporary store. Fix its ownership or set CLAUDE_HANDOFF_DIR.`]
            : []),
        `recording: ${pause ? `PAUSED since ${pause.pausedAt} — run \`handoff resume\` to record again` : "yes"}`,
        `handoff:   ${store_1.HandoffStore.hasRealContent(handoff) ? `${handoff.length} chars` : "empty"}`,
        `inject:    ${injectionTokens(store)}`,
        `pending:   ${stats.turns} turn(s), ~${stats.chars} chars awaiting refresh`,
        `project:   ${store.readProjectKnowledge().split("\n").filter((l) => l.startsWith("- ")).length} known fact(s), ${store.pinnedNotes().length} pinned rule(s)`,
        `review:    ${pending.length} suggestion(s) awaiting review`,
        // Token counts stay 0: a headless CLI call reports no usage back to us.
        ...((0, refreshstatus_1.describeRefresh)((0, refreshstatus_1.readRefreshStatus)(store.root)) ? [`refresh:   ${(0, refreshstatus_1.describeRefresh)((0, refreshstatus_1.readRefreshStatus)(store.root))}`] : []),
        `summaries: ${store.meta.summarizerUsage.calls} refresh call(s) so far`,
        ...(orphans.length
            ? [
                `orphaned:  ${orphans.length} older store(s) keyed to a subdirectory of this repo are not being read:`,
                ...orphans.map((path) => `             ${path}`),
                `           import anything worth keeping with \`handoff project add\`, then delete those directories under ${(0, store_1.storeHome)()}`,
            ]
            : []),
    ].join("\n"));
}
/**
 * Mute recording until this session ends.
 *
 * The pause is claimed by the first hook that sees it (the CLI has no session
 * id of its own), and expires as soon as a hook from a different session runs —
 * so it cannot outlive the conversation it was meant for. Nothing is collected
 * while it holds, so the paused stretch leaves no trace to filter out later;
 * events buffered BEFORE the pause stay durable and fold in after resume.
 */
function cmdPause(cwd) {
    const { store } = openStore(cwd);
    const projectDir = (0, node_path_1.dirname)(store.root);
    if ((0, hookstate_1.readPause)(projectDir))
        return out("handoff: already paused — run `handoff resume` to record again");
    (0, hookstate_1.writePause)(projectDir, { pausedAt: new Date().toISOString(), sessionId: null });
    out("handoff: paused — this conversation is not being recorded until you run `handoff resume`. The existing handoff and project knowledge are still injected, and work buffered before now is kept. The pause ends by itself when this session does.");
}
function cmdResume(cwd) {
    const { store } = openStore(cwd);
    const projectDir = (0, node_path_1.dirname)(store.root);
    if (!(0, hookstate_1.readPause)(projectDir))
        return out("handoff: already recording");
    (0, hookstate_1.clearPause)(projectDir);
    out("handoff: recording again — nothing from the paused stretch was written.");
}
function cmdShow(cwd) {
    const { store } = openStore(cwd);
    const handoff = store.readHandoff();
    out(store_1.HandoffStore.hasRealContent(handoff) ? handoff.trim() : "(no handoff content for this branch yet)");
    const knowledge = store.readProjectKnowledge();
    if (store_1.HandoffStore.hasRealContent(knowledge))
        out(`\n--- project knowledge ---\n${knowledge.trim()}`);
    const pins = store.pinnedNotes();
    if (pins.length)
        out(`\n--- pinned rules ---\n${pins.join("\n")}`);
}
async function cmdFlush(cwd) {
    const { store } = openStore(cwd);
    const stats = (0, refresh_1.pendingStats)(store);
    if (stats.turns === 0 && stats.chars === 0)
        return out("handoff: nothing pending — handoff.md is already current");
    const release = (0, refresh_1.acquireRefreshLock)(store);
    if (!release)
        return out("handoff: a refresh is already running; it will pick up these events");
    try {
        const result = await (0, refresh_1.refreshNow)(store);
        out(result.skipped
            ? "handoff: nothing pending"
            : `handoff: refreshed via ${result.modelSource} — ${result.chars} chars${result.remaining ? " (more events remain; run flush again)" : ""}`);
    }
    finally {
        release();
    }
}
function cmdClear(cwd) {
    const { store, branch } = openStore(cwd);
    store.clearTaskState();
    out(`handoff: started a fresh handoff for branch ${branch}. Pinned rules and project knowledge are unaffected; the previous document is recoverable from events.jsonl.`);
}
function cmdPrune(cwd, args) {
    const { projectRoot, branch } = openStore(cwd);
    const daysArg = args.find((a) => a.startsWith("--days="));
    const days = daysArg ? Number.parseInt(daysArg.slice(7), 10) : maintenance_1.DEFAULT_STALE_DAYS;
    if (!Number.isInteger(days) || days < 0)
        return out("handoff: --days=<n> must be a non-negative whole number");
    const stale = (0, maintenance_1.findStaleStores)(projectRoot, branch, days);
    if (stale === null)
        return out("handoff: cannot read git branches here, so nothing was touched");
    if (stale.length === 0)
        return out(`handoff: no stale branch stores (branch gone from git and idle >= ${days} days)`);
    const list = stale.map((s) => `  ${s.branch}  (idle ${s.idleDays} days)`).join("\n");
    if (!args.includes("--apply"))
        return out(`handoff: ${stale.length} stale branch store(s) would be archived:\n${list}\n\nRun \`handoff prune --apply\` to move them to ${"_archive/"} (nothing is deleted).`);
    const moved = (0, maintenance_1.archiveStores)(projectRoot, stale);
    out(`handoff: archived ${moved.length}/${stale.length} branch store(s) into the project's _archive/ folder:\n${list}`);
}
function cmdPin(cwd, note) {
    const { store } = openStore(cwd);
    if (!note.trim())
        return out("handoff: pin needs the rule text, e.g. `pin never edit generated files`");
    out(store.appendPinned(note.trim()) ? `handoff: pinned — ${note.trim()}` : "handoff: that rule is already pinned (or pins are at their size limit)");
}
function cmdUnpin(cwd, match) {
    const { store } = openStore(cwd);
    const { removed, candidates } = store.removePinned(match);
    if (removed)
        return out(`handoff: unpinned — ${removed}`);
    out(candidates.length ? `handoff: "${match}" matches ${candidates.length} pins; be more specific:\n${candidates.join("\n")}` : `handoff: no pinned rule matches "${match}"`);
}
// ---------------------------------------------------------------------------
// Project knowledge
// ---------------------------------------------------------------------------
/**
 * Mine branch handoffs for durable, project-wide facts.
 *
 * Only handoffs that changed since the last scan are sent to the model, and
 * each batch is checkpointed on success, so an interrupted scan resumes instead
 * of re-paying for work already done.
 */
async function cmdProjectRefresh(cwd, includeArchived, only) {
    const { store, projectRoot, branch } = openStore(cwd);
    const storedDocs = (0, store_1.listBranchDocs)(projectRoot);
    const active = includeArchived ? null : (0, git_1.activeGitBranches)(projectRoot);
    const allDocs = active === null ? storedDocs : storedDocs.filter((doc) => doc.branch === branch || doc.branch === "default" || active.has(doc.branch));
    if (allDocs.length === 0)
        return out("handoff project: no branch handoff has durable content yet");
    const oldHashes = store.projectScanHashes();
    const nextHashes = { ...oldHashes };
    const hashOf = (doc) => (0, node_crypto_1.createHash)("sha256").update(doc).digest("hex");
    const changed = allDocs.filter((doc) => (!only || only.has(doc.branch)) && oldHashes[doc.branch] !== hashOf(doc.doc));
    if (changed.length === 0)
        return out("handoff project: all branch handoffs already scanned");
    let candidates = store.readProjectCandidates();
    const currentKnowledge = store.readProjectKnowledge().split("\n").filter((line) => line.startsWith("- "));
    const protectedPins = store.pinnedNotes();
    const considered = new Set(candidates.map((c) => c.statement));
    let added = 0;
    let invalidated = 0;
    let modelSource = "unknown model";
    for (let offset = 0; offset < changed.length; offset += PROJECT_SCAN_BRANCHES_PER_BATCH) {
        const batch = changed.slice(offset, offset + PROJECT_SCAN_BRANCHES_PER_BATCH);
        const res = await (0, summarizer_1.runProjectExtraction)(batch, currentKnowledge, [...considered], protectedPins, llm_1.callLlm, refresh_1.REFRESH_TIMEOUT_MS);
        modelSource = res.modelSource;
        const byId = new Map(candidates.map((c) => [c.id, c]));
        for (const c of res.candidates) {
            if (c.action === "invalidate") {
                // Withdraw an unreviewed suggestion the newer evidence contradicts.
                const target = c.target?.toLowerCase();
                const prior = candidates.find((candidate) => candidate.status === "suggested" && candidate.statement.toLowerCase() === target);
                if (prior) {
                    prior.status = "rejected";
                    byId.set(prior.id, prior);
                    invalidated++;
                }
                continue;
            }
            const id = (0, node_crypto_1.createHash)("sha256")
                .update(`${c.action}\0${c.target ?? ""}\0${c.statement}`.trim().toLowerCase())
                .digest("hex")
                .slice(0, 16);
            if (byId.has(id))
                continue;
            byId.set(id, { ...c, action: c.action, id, createdAt: new Date().toISOString(), status: "suggested" });
            considered.add(c.statement);
            added++;
        }
        candidates = [...byId.values()];
        store.saveProjectCandidates(candidates);
        // Checkpoint only after extraction AND persistence succeeded, so a later
        // batch failure leaves its branches retryable rather than silently skipped.
        for (const doc of batch)
            nextHashes[doc.branch] = hashOf(doc.doc);
        store.saveProjectScanHashes(nextHashes);
    }
    const archived = storedDocs.length - allDocs.length;
    out(`handoff project: scanned ${changed.length} changed handoff(s) in ${Math.ceil(changed.length / PROJECT_SCAN_BRANCHES_PER_BATCH)} batch(es) via ${modelSource}; ${added} new suggestion(s)${invalidated ? `, ${invalidated} conflicting unreviewed suggestion(s) withdrawn` : ""}${archived ? `; ${archived} archived/deleted branch store(s) skipped` : ""}`);
}
function describe(c, index) {
    const action = c.action ?? "add";
    const change = action === "replace"
        ? `${c.target} → ${c.statement}`
        : action === "remove"
            ? `remove: ${c.target ?? c.statement}`
            : c.statement;
    return `${index + 1}. [${action}/${c.section}] ${change}\n   id: ${c.id}\n   evidence: ${c.evidence}\n   branches: ${c.branches.join(", ") || "—"}`;
}
function cmdProjectReview(cwd) {
    const { store } = openStore(cwd);
    const pending = store.readProjectCandidates().filter((c) => c.status === "suggested");
    if (pending.length === 0)
        return out("handoff project: no suggestions awaiting review");
    out(`${pending.length} suggestion(s) awaiting review. Accept with \`accept <n|id>\`, reject with \`reject <n|id>\`.\n\n${pending.map(describe).join("\n\n")}`);
}
function cmdProjectShow(cwd) {
    const { store } = openStore(cwd);
    const knowledge = store.readProjectKnowledge();
    out(store_1.HandoffStore.hasRealContent(knowledge) ? knowledge.trim() : "(no reviewed project knowledge yet)");
    const pins = store.pinnedNotes();
    if (pins.length)
        out(`\n--- pinned rules ---\n${pins.join("\n")}`);
}
/** Resolve a user's reference: 1-based position, id prefix, or unique substring. */
function findCandidate(pending, ref) {
    const trimmed = ref.trim();
    if (!trimmed)
        return { error: "which suggestion? pass a number, id, or a distinctive phrase" };
    const index = Number.parseInt(trimmed, 10);
    if (String(index) === trimmed) {
        const hit = pending[index - 1];
        return hit ?? { error: `there is no suggestion ${index} (${pending.length} pending)` };
    }
    const byId = pending.filter((c) => c.id.startsWith(trimmed.toLowerCase()));
    if (byId.length === 1)
        return byId[0];
    const needle = trimmed.toLowerCase();
    const bySubstring = pending.filter((c) => c.statement.toLowerCase().includes(needle) || (c.target ?? "").toLowerCase().includes(needle));
    if (bySubstring.length === 1)
        return bySubstring[0];
    if (bySubstring.length > 1)
        return { error: `"${trimmed}" matches ${bySubstring.length} suggestions; use the number or id` };
    return { error: `no pending suggestion matches "${trimmed}"` };
}
function cmdProjectDecide(cwd, ref, accept) {
    const { store } = openStore(cwd);
    const candidates = store.readProjectCandidates();
    const pending = candidates.filter((c) => c.status === "suggested");
    if (pending.length === 0)
        return out("handoff project: no suggestions awaiting review");
    const found = findCandidate(pending, ref);
    if ("error" in found)
        return out(`handoff project: ${found.error}`);
    if (!accept) {
        found.status = "rejected";
        store.saveProjectCandidates(candidates);
        return out(`handoff project: rejected — ${found.statement}`);
    }
    const { applied, reason } = store.applyProjectCandidate(found);
    if (!applied)
        return out(`handoff project: could not apply — ${reason ?? "unknown reason"}`);
    found.status = "accepted";
    store.saveProjectCandidates(candidates);
    out(`handoff project: accepted — ${found.statement}`);
}
function cmdProjectAdd(cwd, args) {
    const { store } = openStore(cwd);
    // Optional leading section: `add Architecture <statement>`.
    const section = store_1.PROJECT_SECTIONS.find((s) => s.toLowerCase() === args[0]?.toLowerCase());
    const statement = (section ? args.slice(1) : args).join(" ").trim();
    if (!statement)
        return out(`handoff project: add needs a statement. Sections: ${store_1.PROJECT_SECTIONS.join(", ")}`);
    out(store.appendProjectKnowledge(section ?? "Conventions", statement)
        ? `handoff project: added to ${section ?? "Conventions"} — ${statement}`
        : "handoff project: already present, or project knowledge is at its size limit");
}
function cmdProjectForget(cwd, match) {
    const { store } = openStore(cwd);
    const { removed, candidates } = store.removeProjectKnowledge(match);
    if (removed)
        return out(`handoff project: removed — ${removed}`);
    out(candidates.length ? `handoff project: "${match}" matches ${candidates.length} facts; be more specific:\n${candidates.join("\n")}` : `handoff project: nothing matches "${match}"`);
}
// ---------------------------------------------------------------------------
const USAGE = `handoff — persistent branch handoffs and reviewed project knowledge

  status                     current branch, pending events, review queue
  show                       print the current handoff, project knowledge, and pins
  flush                      fold pending events into handoff.md now
  clear                      start a fresh handoff for a new task
  pause                      stop recording this session; the gap is never written
  resume                     start recording again
  pin <rule>                 add a hard rule the summarizer may never rewrite
  unpin <text>               remove a pinned rule
  history                    list earlier versions of this branch handoff
  diff [n]                   what changed since version n (default 1)
  restore <n>                bring back version n (the replaced one is kept)
  export [file] [--branch-only] [--force]   write this branch handoff (+ knowledge, pins) as JSON; stdout if no file
  import <file> [--dry-run] [--branch-only] load a bundle into this branch (old handoff is kept in history)
  prune [--days=30] [--apply]  archive stores of deleted branches (preview unless --apply; nothing is deleted)
  doctor [--live]            self-check: store, claude CLI, hooks, last refresh
  project                    review pending project-knowledge suggestions
  project refresh [--all]    mine changed branch handoffs for suggestions
  project show               print reviewed project knowledge
  project accept <n|id>      apply a suggestion to project.md
  project reject <n|id>      discard a suggestion
  project add [section] <s>  add project knowledge directly
  project forget <text>      remove a project-knowledge fact`;
async function runCli(argv, cwd) {
    const [command, ...rest] = argv;
    switch (command) {
        case undefined:
        case "help":
        case "--help":
            out(USAGE);
            return 0;
        case "status":
            cmdStatus(cwd);
            return 0;
        case "doctor": {
            const { text, failed } = await (0, doctor_1.runDoctor)(cwd, rest.includes("--live"));
            out(text);
            return failed ? 1 : 0;
        }
        case "export": {
            const { store, projectRoot, branch } = openStore(cwd);
            out((0, transfer_1.exportBundle)(store, projectRoot, branch, rest));
            return 0;
        }
        case "import": {
            const { store, branch } = openStore(cwd);
            const msg = (0, transfer_1.importBundle)(store, branch, rest);
            out(msg);
            return msg.startsWith("handoff: imported") || msg.startsWith("handoff: dry run") ? 0 : 1;
        }
        case "prune":
            cmdPrune(cwd, rest);
            return 0;
        case "history":
            out((0, history_1.describeHistory)(openStore(cwd).store));
            return 0;
        case "diff":
            out((0, history_1.describeDiff)(openStore(cwd).store, rest[0] ?? ""));
            return 0;
        case "restore":
            out((0, history_1.restoreVersion)(openStore(cwd).store, rest[0] ?? ""));
            return 0;
        case "show":
            cmdShow(cwd);
            return 0;
        case "flush":
            await cmdFlush(cwd);
            return 0;
        case "clear":
            cmdClear(cwd);
            return 0;
        case "pause":
            cmdPause(cwd);
            return 0;
        case "resume":
            cmdResume(cwd);
            return 0;
        case "pin":
            cmdPin(cwd, rest.join(" "));
            return 0;
        case "unpin":
            cmdUnpin(cwd, rest.join(" "));
            return 0;
        case "project": {
            const [sub, ...args] = rest;
            switch (sub) {
                case undefined:
                case "review":
                    cmdProjectReview(cwd);
                    return 0;
                case "refresh":
                    await cmdProjectRefresh(cwd, args.includes("--all"));
                    return 0;
                case "show":
                    cmdProjectShow(cwd);
                    return 0;
                case "accept":
                    cmdProjectDecide(cwd, args.join(" "), true);
                    return 0;
                case "reject":
                    cmdProjectDecide(cwd, args.join(" "), false);
                    return 0;
                case "add":
                    cmdProjectAdd(cwd, args);
                    return 0;
                case "forget":
                    cmdProjectForget(cwd, args.join(" "));
                    return 0;
                default:
                    out(`handoff: unknown project subcommand "${sub}"\n\n${USAGE}`);
                    return 1;
            }
        }
        default:
            out(`handoff: unknown command "${command}"\n\n${USAGE}`);
            return 1;
    }
}
