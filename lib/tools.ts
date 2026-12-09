/**
 * Model-callable tools registered by pi-context-thrift:
 * `golden_recall`, `golden_remember`, `golden_compact`, `golden_note`,
 * `golden_task_start`, `golden_task_step`? (task_start/end + subagent_return).
 * No `node:fs` here — persistence goes through `./store.ts`.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { toLlmMessages } from "../golden-core.ts";
import {
  buildEmergencyFacts,
  EMERGENCY_LEVELS,
  emergencyFold,
  emptyTask,
  endTask,
  extractTranscriptFacts,
  factKernel,
  parseSummaryFacts,
  payloadsFromEntries,
  subagentReturnGate,
  type GoldenFact,
} from "../platonic-core.ts";
import { commitCheckpoint } from "./checkpoint.ts";
import { liveMessages, type EvidenceContext, type PEntry, type Runtime } from "./runtime.ts";
import { appendTaskRecord, commitEntry, rotateMemories } from "./store.ts";

export function registerTools(pi: ExtensionAPI, rt: Runtime): void {
  const { state, status, facts } = rt;

  pi.registerTool({
    name: "golden_recall",
    label: "Recall verbatim tool output from golden",
    description: "Retrieve the verbatim output of an ejected tool result by its short tool-call id. Use when a [golden] ... recall('id') handle needs the exact result.",
    promptSnippet: "Recall the verbatim output of an ejected tool result.",
    parameters: Type.Object({ id: Type.String({ description: "tool-call id or its first 8 characters" }) }),
    async execute(_id, params) {
      const id = String(params.id ?? "");
      const index = payloadsFromEntries(state.entries);
      const keys = Object.keys(index);
      // Exact id first, then unambiguous prefix — never a coincidental first match.
      const key = keys.find((k) => k === id)
        ?? keys.find((k) => k.startsWith(id))
        ?? keys.find((k) => k.slice(0, 8) === id || id.startsWith(k.slice(0, 8)));
      const text = key ? index[key] : undefined;
      return {
        content: [{ type: "text", text: text
          ? `golden_recall('${id}') → ${key}\n${text.length} chars of verbatim output:\n\n${text.slice(0, 200000)}`
          : `No verbatim payload found for '${id}'. Provide the full tool-call id or its 8-char prefix from the handle.` }],
        details: { found: !!text, key },
      } as never;
    },
  });

  pi.registerTool({
    name: "golden_remember",
    label: "Pin a verified fact into the golden task model",
    description:
      "Last-resort pin for non-obvious runtime constraints or dead-ends NOT in repo files/README/git " +
      "that must survive compaction. Do NOT call on short/healthy tasks or duplicate file contents or your final reply.",
    promptSnippet: "Pin an unwritten constraint or dead-end ONLY when needed across compaction (not repo/README facts).",
    parameters: Type.Object({
      text: Type.String({ description: "Dense, absolute, self-contained fact — name files, symbols, line numbers, values." }),
      kind: Type.Optional(Type.Union([
        Type.Literal("fact"), Type.Literal("open"), Type.Literal("conflict"), Type.Literal("superseded"),
      ], { description: "fact (default) = settled; open = unverified; conflict = contradicted; superseded = no longer true" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const epoch = state.epoch;
      const kind = String(params.kind ?? "fact");
      const text = String(params.text ?? "").trim();
      if (!text) return { content: [{ type: "text", text: "golden_remember: empty fact rejected." }], details: { ok: false } } as never;
      // Quality filter: pin DURABLE, self-contained facts — not ephemeral task/process state
      // or trivia-length dumps. A process note ("TASK in progress... DONE...") isn't a fact.
      const PROCESS_RE = /\b(in progress|done\b|todo|to do|pending|next step|will |going to|i'll|let me|waiting|remaining)\b/i;
      if (PROCESS_RE.test(text)) {
        return { content: [{ type: "text", text: "golden_remember rejected: that's process status, not a durable fact. Pin a stable claim (path, signature, verified result)." }], details: { ok: false, reason: "process-state" } } as never;
      }
      if (text.length > 800) {
        return { content: [{ type: "text", text: `golden_remember rejected: ${text.length} chars is a dump, not one dense card (~≤800). Summarise it.` }], details: { ok: false, reason: "too-long" } } as never;
      }
      const parsed = parseSummaryFacts(`[${kind}] ${text}`, Date.now());
      if (!parsed.ok) {
        return { content: [{ type: "text", text: `golden_remember rejected: ${parsed.reason ?? "invalid fact"}` }], details: { ok: false } } as never;
      }
      const candidate = parsed.facts[0];
      const existing = facts();
      if (candidate && existing.some((f) => f.id === candidate.id || factKernel(candidate, f) >= 0.85)) {
        return { content: [{ type: "text", text: `golden_remember: already covered (${candidate.id}).` }], details: { ok: true, noop: true, reason: "duplicate", id: candidate.id } } as never;
      }
      const entry: PEntry = {
        seq: state.seq++, ts: Date.now(), kind: "record", text, spend: [],
        facts: parsed.facts.map((f) => ({ ...f, source: { ...(f.source ?? {}), memory: true } })), // tag explicit memory for rotation
        gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: [] },
      };
      await commitEntry(rt, entry, epoch);
      rotateMemories(rt);
      status.say(ctx, "event", `pinned [${entry.seq}]`, "info", 8000);
      return {
        content: [{ type: "text", text: `golden_remember: pinned [${entry.seq}] ${parsed.facts[0]?.id} — ${text.slice(0, 200)}` }],
        details: { ok: true, seq: entry.seq, id: parsed.facts[0]?.id },
      } as never;
    },
  });

  pi.registerTool({
    name: "golden_compact",
    label: "Compact the current context on demand",
    description:
      "Run golden compaction ONLY when <context-status> says COMPACT or EMERGENCY (never on healthy turns). " +
      "mode=knowledge (default) does the gated evidence pass; mode=emergency is the " +
      "aggressive full-window fold. Idempotent: repeated calls within the cooldown, or " +
      "with no new work since the last checkpoint, do nothing.",
    promptSnippet: "Compact context ONLY when <context-status> says COMPACT or EMERGENCY.",
    parameters: Type.Object({
      mode: Type.Optional(Type.Union([Type.Literal("knowledge"), Type.Literal("emergency")],
        { description: "knowledge = gated evidence pass; emergency = aggressive overflow fold" })),
    }),
    async execute(_id, params, toolSignal, _onUpdate, ctx) {
      const now = Date.now();
      const since = state.lastCompactAt === undefined ? Infinity : now - state.lastCompactAt;
      if (since < state.pcfg.compactCooldownMs) {
        return {
          content: [{ type: "text", text: `golden_compact: no-op — last compact was ${Math.round(since)}ms ago (cooldown ${state.pcfg.compactCooldownMs}ms).` }],
          details: { ok: true, noop: true, reason: "cooldown" },
        } as never;
      }
      if (state.active && params.mode !== "emergency") {
        return {
          content: [{ type: "text", text: "golden_compact: no-op — a checkpoint is already in flight." }],
          details: { ok: true, noop: true, reason: "in-flight" },
        } as never;
      }
      const mode = params.mode === "emergency" ? "emergency" : "knowledge";
      if (mode === "emergency") {
        const p = ctx.getContextUsage?.()?.percent;
        if (typeof p === "number" && p < 50) {
          return {
            content: [{ type: "text", text: `golden_compact: no-op — measured context usage is ${p.toFixed(0)}%, not a full window. Use mode=knowledge for a normal checkpoint.` }],
            details: { ok: true, noop: true, reason: "not-full" },
          } as never;
        }
      }
      state.lastCompactAt = now;
      const messages = toLlmMessages(liveMessages(ctx));
      let entry: PEntry | null = null;
      let note = "";
      if (mode === "emergency") {
        const allFacts = [...facts(), ...buildEmergencyFacts(messages, now)];
        const ef = emergencyFold(messages, allFacts, EMERGENCY_LEVELS.length - 1, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
        entry = await commitCheckpoint(rt, ctx as EvidenceContext, messages, true, "emergency", ef.payloads);
        note = `emergency fold: ${ef.ejected} result(s) collapsed, ${ef.trimmed} clipped, ${ef.reasoningStripped} reasoning block(s) stripped.`;
      } else {
        entry = await commitCheckpoint(rt, ctx as EvidenceContext, messages, true, "knowledge", {}, { signal: toolSignal, trigger: "tool" });
        const g = state.lastGate;
        if (!entry) {
          // Knowledge can't commit (e.g. empty model summary on a small local model).
          // Don't make the model retry in a loop: fall through to the emergency operator.
          const ef = emergencyFold(messages, [...facts(), ...buildEmergencyFacts(messages, now)], EMERGENCY_LEVELS.length - 1, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
          const known = payloadsFromEntries(state.entries);
          const fresh = Object.fromEntries(Object.entries(ef.payloads).filter(([k]) => !known[k]));
          entry = await commitCheckpoint(rt, ctx as EvidenceContext, messages, true, "emergency", fresh);
          note = `knowledge gate blocked${g ? ` (${g.reasons.join("; ").slice(0, 140)})` : ""}; fell through to emergency`;
        }
      }
      if (!entry) {
        return {
          content: [{ type: "text", text: `golden_compact: no-op — ${note || "nothing new to compact since the last checkpoint"}.` }],
          details: { ok: true, noop: true, reason: note || "no-new-work" },
        } as never;
      }
      const status = `golden_compact [${entry.seq}] ${mode}: ${entry.facts?.length ?? 0} fact(s), ${Object.keys(entry.payloads ?? {}).length} payload(s). ${note}`.trim();
      return { content: [{ type: "text", text: status }], details: { ok: true, seq: entry.seq, mode } } as never;
    },
  });

  if (state.pcfg.noteTool) pi.registerTool({
    name: "golden_note",
    label: "Low-priority note to self",
    description: "Record a deviation, assumption, or caveat (e.g. 'col validated as integer ≥0, not positive') at LOW priority. Notes carry forward in a compact low-priority block, never as durable facts, and are dropped first under render pressure.",
    promptSnippet: "Record a low-priority deviation/assumption note.",
    parameters: Type.Object({ text: Type.String({ description: "one short, self-contained caveat/deviation/assumption" }) }),
    async execute(_id, params) {
      const epoch = state.epoch;
      const text = String(params.text ?? "").trim();
      if (text.length < 8) return { content: [{ type: "text", text: "golden_note: too short" }], details: { ok: false } } as never;
      const parsed = parseSummaryFacts(`[fact] ${text}`, Date.now());
      const fact = { ...parsed.facts[0], priority: "low" as const };
      await commitEntry(rt, {
        seq: state.seq++, ts: Date.now(), kind: "record", text, spend: [],
        facts: [fact], gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["note"] } as never,
      }, epoch);
      return { content: [{ type: "text", text: `golden_note: low-priority note [${fact.id}] recorded` }], details: { ok: true, id: fact.id } } as never;
    },
  });

  if (state.pcfg.taskTools) pi.registerTool({
    name: "golden_task_start",
    label: "Start a per-task accounting span",
    description: "Begin a task; per-task context accounting starts. Returns taskId.",
    parameters: Type.Object({ taskId: Type.String(), goal: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      state.task = emptyTask(String(params.taskId), String(params.goal ?? ""), Date.now());
      return { content: [{ type: "text", text: `golden_task_start ${state.task.taskId}` }], details: { ok: true } } as never;
    },
  });

  if (state.pcfg.taskTools) pi.registerTool({
    name: "golden_task_end",
    label: "End a task; stage out task context, keep only its card",
    description: "Finish the current task. Optionally return a coherent gated card (dense [stamp] line + refs). Task accounting is finalized; task-scoped context is staged out; only pinned + card carry forward; ledger appended to golden.tasks.jsonl.",
    parameters: Type.Object({
      status: Type.Optional(Type.Union([Type.Literal("done"), Type.Literal("failed")])),
      text: Type.Optional(Type.String({ description: "one coherent durable card for what was accomplished/learned" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!state.task) return { content: [{ type: "text", text: "golden_task_end: no active task" }], details: { ok: false } } as never;
      const epoch = state.epoch;
      const taskStatus = params.status === "failed" ? "failed" : "done";
      let result: GoldenFact | undefined;
      if (params.text && params.text.trim().length >= 12) {
        const parsed = parseSummaryFacts(`[${taskStatus === "done" ? "fact" : "conflict"}] ${params.text.trim()}`, Date.now());
        if (parsed.ok) result = { ...parsed.facts[0], source: { ...(parsed.facts[0].source ?? {}) } };
      }
      const { task, summary } = endTask(state.task, result, taskStatus, Date.now());
      await commitEntry(rt, {
        seq: state.seq++, ts: Date.now(), kind: "record", text: summary, spend: [],
        facts: result ? [{ ...result, source: { ...(result.source ?? {}), memory: true } }] : [],
        gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["task-end"], kind: "task-end" } as never,
      }, epoch);
      if (epoch === state.epoch) {
        appendTaskRecord(state, task);
        state.task = undefined; // clear task context; pinned + card carry forward
        status.say(ctx, "event", `task ${taskStatus}`, "info", 10_000);
      }
      return { content: [{ type: "text", text: summary }], details: { ok: true, task } } as never;
    },
  });

  if (state.pcfg.taskTools) pi.registerTool({
    name: "golden_subagent_return",
    label: "Return a coherent gated card from a subagent",
    description: "A subagent returns one coherent dense card ([stamp] + absolute text + refs + #ids). A return-gate validates it before parent stages it out; verbatim payloads stay off-wire. Mark conflict/open/superseded; don't drop dead-ends.",
    parameters: Type.Object({
      text: Type.String({ description: "one coherent dense [fact]/[open]/[conflict]/[superseded] card" }),
      subagent: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      const epoch = state.epoch;
      const sub = params.subagent ? String(params.subagent) : undefined;
      const parsed = parseSummaryFacts(String(params.text ?? ""), Date.now());
      const transcript = extractTranscriptFacts([], 0);
      const gate = subagentReturnGate(parsed, transcript, state.pcfg);
      if (!gate.allow) {
        return { content: [{ type: "text", text: `subagent card blocked: ${gate.reasons.join("; ").slice(0, 200)}` }], details: { ok: false, reasons: gate.reasons } } as never;
      }
      const fact = { ...parsed.facts[0], source: { ...(parsed.facts[0].source ?? {}), subagent: sub } };
      await commitEntry(rt, {
        seq: state.seq++, ts: Date.now(), kind: "record", text: fact.text, spend: [],
        facts: [fact], gate: { allow: true, score: gate.alignment.score, k: state.pcfg.alignmentK, reasons: [], ...(sub ? { subagent: sub } : {}) } as never,
      }, epoch);
      return { content: [{ type: "text", text: `subagent card staged in: ${fact.id}` }], details: { ok: true, id: fact.id } } as never;
    },
  });
}
