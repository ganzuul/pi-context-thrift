/**
 * Slash commands registered by pi-context-thrift (`/golden-*`).
 * No `node:fs` here — persistence goes through `./store.ts`.
 */

import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { parseUndoCount } from "../golden-core.ts";
import { applyPlatonicEjection, parseSummaryFacts, renderPlatonic } from "../platonic-core.ts";
import { ConfigOverlay } from "./config-ui.ts";
import { evidenceSummary, reportWidget, type PEntry, type Runtime } from "./runtime.ts";
import { commitEntry, currentStorePath, readCacheRecords, savePlatonicConfig, undoEntries } from "./store.ts";

export function registerCommands(pi: ExtensionAPI, rt: Runtime): void {
  const { state, status, facts, ejectionCfg, coverage, spent } = rt;

  pi.registerCommand("golden-task-status", {
    description: "Per-task context accounting for the current/last task",
    handler: async (_args, ctx) => {
      const t = state.task;
      if (!t) { reportWidget(ctx, "golden-task-status", "no active task (golden_task_start …)"); return; }
      reportWidget(ctx, "golden-task-status", [
        `task ${t.taskId} ${t.status}${t.parent ? ` (parent ${t.parent})` : ""}: ${t.goal}`,
        `turns=${t.turns} toolCalls=${t.toolCalls} tokens in=${t.tokensIn}/out=${t.tokensOut}/cached=${t.cachedTokens}`,
        `facts=${t.factsCreated} cards=${t.cardsReturned} payloads=${t.payloadsStored}/${t.payloadBytes}B checkpoints=${t.checkpoints}`,
        `evicted=${t.evicted} recalled=${t.recalled} deadEnds=${t.deadEnds} deletionReasons=${JSON.stringify(t.deletionReasons)}`,
      ].join("\n"));
    },
  });

  pi.registerCommand("golden-config", {
    description: "Open the config dialog (conditional triggers: buffers, cooldowns, retention, gate, eviction)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) { reportWidget(ctx, "golden-config", "config dialog needs an interactive UI (TUI/RPC)"); return; }
      await ctx.ui.custom(
        (_tui, theme, _kb, done) => new ConfigOverlay(theme, state.pcfg, (updated) => {
          state.pcfg = updated;
          savePlatonicConfig(updated);
        }, done),
        { overlay: true },
      );
    },
  });

  pi.registerCommand("golden-status", {
    description: "Show platonic golden state: store, alignment gate, facts, payloads",
    handler: async (_args, ctx) => {
      const g = state.lastGate;
      reportWidget(ctx, "golden-status", [
        `mode: platonic (single path)`,
        `store: ${currentStorePath(state)}`,
        `entries: ${state.entries.length}, seq: ${state.seq}, facts: ${facts().length}`,
        `payloads: ${Object.keys(coverage().payloads).length}`,
        `gate: ${g ? `${g.allow ? "allow" : "block"} · align ${g.alignment.score.toFixed(2)} (${g.alignment.paired}/${g.alignment.totalSource} paired)` : "none yet"}`,
        `evidence calls: ${evidenceSummary(state.evidence) || "none this session"}`,
        state.lastCkptStatus ?? "",
      ].filter(Boolean).join("\n"));
    },
  });

  pi.registerCommand("golden-cache", {
    description: "Show render/cache attribution from golden.cache.jsonl (compact; full log path printed)",
    handler: async (args, ctx) => {
      const log = readCacheRecords(state);
      if (!log.exists) { reportWidget(ctx, "golden-cache", `no attribution log yet: ${log.path}`); return; }
      // Widget height is limited: default to a short tail and keep each line narrow.
      const n = Math.max(1, Math.min(20, Number.parseInt(args ?? "", 10) || 5));
      const isEv = (r: Record<string, unknown>) => r.kind === "evidence";
      const turnRecs = log.records.filter((r) => !isEv(r));     // missing kind = legacy turn record
      const evRecs = log.records.filter(isEv);
      const recent = turnRecs.slice(-n);
      const withPrompt = recent.filter((r) => Number(r.prompt ?? 0) > 0);
      const avgHit = withPrompt.length
        ? withPrompt.reduce((s, r) => s + Number(r.cacheHitRate ?? 0), 0) / withPrompt.length
        : 0;
      const lines = [
        `${turnRecs.length} turn records · showing ${recent.length} · avg hit ${(avgHit * 100).toFixed(0)}%`,
        `evidence (this session): ${evidenceSummary(state.evidence) || "none"}`,
        ...recent.map((r) => {
          const time = typeof r.ts === "number" ? new Date(r.ts).toISOString().slice(11, 19) : "?";
          const hit = r.cacheHitRate === null || r.cacheHitRate === undefined ? "?" : `${(Number(r.cacheHitRate) * 100).toFixed(0)}%`;
          const model = String(r.model ?? "?").replace(/^.*\//, "");
          return `${time} ${model} p=${Number(r.prompt ?? 0)} c=${Number(r.cacheRead ?? 0)} h=${hit} ` +
            `r=${String(r.renderHash ?? "?").slice(0, 8)} ${Number(r.rendered ?? 0)}r/${Number(r.digested ?? 0)}d/${Number(r.dropped ?? 0)}x`;
        }),
        ...evRecs.slice(-3).map((r) => {
          const time = typeof r.ts === "number" ? new Date(r.ts).toISOString().slice(11, 19) : "?";
          const tok = r.usageKnown === true ? `${Number(r.input ?? 0) + Number(r.output ?? 0)} tok` : "usage ?";
          return `${time} ev ${String(r.trigger ?? "?")} ${String(r.outcome ?? "?")} ${Number(r.wallMs ?? 0)}ms ${tok}`;
        }),
        `full: ${log.path}`,
      ];
      reportWidget(ctx, "golden-cache", lines.join("\n"));
    },
  });

  pi.registerCommand("golden-alignment", {
    description: "Show the last compaction gate's mutual-kNN alignment and paired facts",
    handler: async (_args, ctx) => {
      const g = state.lastGate;
      if (!g) { reportWidget(ctx, "golden-alignment", "no checkpoint yet"); return; }
      reportWidget(ctx, "golden-alignment", [
        `score: ${g.alignment.score.toFixed(3)} (k=${state.pcfg.alignmentK}, floor=${state.pcfg.minAlignment})`,
        `paired: ${g.alignment.paired}/${g.alignment.totalSource}`,
        `decision: ${g.allow ? "compaction allowed" : "compaction blocked — nothing purged"}`,
        ...g.alignment.perFact.map((p) => `  ${p.id}: ${p.score.toFixed(2)}`),
      ].join("\n"));
    },
  });

  pi.registerCommand("golden-render", {
    description: "Show the exact <golden> bytes injected into the system prompt",
    handler: async (_args, ctx) => {
      const section = renderPlatonic(facts(), state.pcfg);
      reportWidget(ctx, "golden-render", section
        ? `${Buffer.byteLength(section, "utf8")} bytes (append-only)\n\n${section}`
        : "(empty — no facts yet)");
    },
  });

  pi.registerCommand("golden-eject", {
    description: "Dry-run: what the platonic purge would change right now",
    handler: async (_args, ctx) => {
      const entries = ctx.sessionManager.getBranch()
        .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
        .map((e) => e.message as never);
      const res = applyPlatonicEjection(entries, ejectionCfg(), spent(), coverage(), facts());
      reportWidget(ctx, "golden-eject",
        `would eject ${res.ejected} tool result(s), strip ${res.reasoningStripped} reasoning block(s), ` +
        `~${res.bytesRemoved}B removed, ${res.factRefs} handle(s) with resolvable fact refs`);
    },
  });

  pi.registerCommand("golden-commit", {
    description: "Commit a fact by hand: /golden-commit <kind> <text> (kind = fact|open|conflict|superseded)",
    async handler(args, ctx) {
      const epoch = state.epoch;
      const m = /^\s*(fact|open|conflict|superseded|evidence|entity)?\s*(.+)$/i.exec(args ?? "");
      if (!m || !m[2]) { reportWidget(ctx, "golden-commit", "usage: /golden-commit <kind> <text>"); return; }
      const parsed = parseSummaryFacts(`[${(m[1] ?? "fact").toLowerCase()}] ${m[2]}`, Date.now());
      if (!parsed.ok) { reportWidget(ctx, "golden-commit", `rejected: ${parsed.reason}`); return; }
      const entry: PEntry = {
        seq: state.seq++, ts: Date.now(), kind: "record", text: m[2], spend: [],
        facts: parsed.facts, gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: [] },
      };
      await commitEntry(rt, entry, epoch);
      reportWidget(ctx, "golden-commit", `Committed [${entry.seq}] fact ${parsed.facts[0]?.id}`);
    },
  });

  pi.registerCommand("golden-undo", {
    description: "Undo golden entries: /golden-undo [n] (default 1); popped lines are archived",
    handler: async (args, ctx) => {
      if (!state.cfg.enabled) { ctx.ui.notify("golden-undo: disabled", "warning"); return; }
      const n = parseUndoCount(args ?? "");
      if (n === 0) { ctx.ui.notify("golden-undo: nothing to undo", "info"); return; }
      const res = await undoEntries(rt, n);
      if (!res.exists) { ctx.ui.notify("golden-undo: no store yet", "info"); return; }
      if (!res.removed.length) return;
      status.say(ctx, "event", `undo −${res.removed.length}`, "info", 10000);
      ctx.ui.notify(`golden-undo: removed ${res.removed.length} entr${res.removed.length === 1 ? "y" : "ies"}; archived to ${res.undonePath}`, "info");
    },
  });
}
