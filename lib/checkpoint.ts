/**
 * Checkpoint & evidence-call lifecycle: bounded extraction, preemption, gate, and
 * emergency fallback.
 */

import { collectCheckpoint, formatTokens, type AnyMessage } from "../golden-core.ts";
import {
  buildEmergencyFacts,
  compactionGate,
  extractTranscriptFacts,
  parseSummaryFacts,
  payloadsFromEntries,
  refMatchesId,
  renderPlatonicView,
  safeUi,
} from "../platonic-core.ts";
import {
  EvidenceFailure,
  type AbortReason,
  type ActiveCkpt,
  type EvidenceContext,
  type PEntry,
  type Runtime,
} from "./runtime.ts";
import { commitEntry, recordEvidence } from "./store.ts";

export const PLATONIC_EVIDENCE_SYSTEM =
  // FR-7 short card-index contract (SPEC-v0.4 §5.2).
  "You are filing index cards about completed work.\n\n" +
  "Three drawers (for context; you do not emit them):\n" +
  "- WHO: people, agents, named entities, actors (with their files/tools/ids in refs)\n" +
  "- WHAT: decisions, results, claims\n" +
  "- WHEN: dates, deadlines, event order\n\n" +
  "Four stamps:\n" +
  "- fact: observed and verified\n" +
  "- open: unresolved or unverified\n" +
  "- conflict: two results disagree\n" +
  "- superseded: was true, now replaced — say by what\n\n" +
  "Write one card per tool result, plain text only (no Markdown headings, bold, or bullets), exactly:\n" +
  "  [stamp] tool #id: one short line\n\n" +
  "If you set a card aside, still name its #id so an out-guide can find it.";

function checkpointFloor(entries: PEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind === "checkpoint" && e.coveredTs !== undefined) return e.coveredTs;
  }
  return Number.NEGATIVE_INFINITY;
}

/** Detach and abort the running checkpoint (never awaits). `only` restricts to a mode. */
export function abortActive(rt: Runtime, reason: AbortReason, only?: "knowledge" | "emergency"): boolean {
  const { state, status } = rt;
  const a = state.active;
  if (!a || (only && a.mode !== only)) return false;
  a.abortReason = reason;
  state.active = undefined;           // detach first: a newer checkpoint may start immediately
  status.board.clear("work");
  try { a.controller.abort(reason); } catch { /* ignore */ }
  return true;
}

export async function callEvidence(
  rt: Runtime,
  ctx: EvidenceContext,
  input: string,
  signal: AbortSignal,
): Promise<{ text: string; usage?: Record<string, unknown> }> {
  const { state } = rt;
  const model = ctx.model;
  const registry = ctx.modelRegistry;
  if (!model || !registry) throw new EvidenceFailure("error", "no model/registry for evidence call");
  const timeoutMs = state.pcfg.evidenceTimeoutMs;
  // One wall-clock bound over auth + stream. `timeoutMs` on the provider is only an
  // HTTP-level option and getApiKeyAndHeaders takes no signal, so race both against it.
  const ctl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctl.abort();
  if (signal.aborted) ctl.abort(); else signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  const gone = new Promise<never>((_, reject) => {
    const fail = () => reject(new EvidenceFailure(timedOut ? "timeout" : "aborted", timedOut ? `evidence call timed out after ${timeoutMs}ms` : "evidence call aborted"));
    if (ctl.signal.aborted) fail(); else ctl.signal.addEventListener("abort", fail, { once: true });
  });
  gone.catch(() => { /* handled via race */ });
  try {
    const auth = await Promise.race([registry.getApiKeyAndHeaders(model), gone]);
    if (auth.ok === false) throw new EvidenceFailure("error", "no API key for evidence call");
    const stream = registry.streamSimple(model, {
      systemPrompt: PLATONIC_EVIDENCE_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }],
    } as never, {
      maxTokens: state.cfg.summaryMaxTokens,
      reasoning: "off",
      cacheRetention: "none",
      timeoutMs,
      maxRetries: 0,
      signal: ctl.signal,
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
    } as never);
    const res = await Promise.race([stream.result(), gone]) as {
      content?: { type?: string; text?: string }[]; stopReason?: string; errorMessage?: string; usage?: Record<string, unknown>;
    };
    // result() RESOLVES (does not reject) on abort/error; empty content is not "valid text".
    if (res.stopReason === "aborted") throw new EvidenceFailure(timedOut ? "timeout" : "aborted", "evidence call aborted", res.usage);
    if (res.stopReason === "error") throw new EvidenceFailure("error", res.errorMessage || "evidence call failed", res.usage);
    const text = (res.content ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n")
      .trim()
      .slice(0, 4096);
    return { text, usage: res.usage };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    ctl.abort(); // release any dangling stream
  }
}

export async function commitCheckpoint(
  rt: Runtime,
  ctx: EvidenceContext,
  messages: AnyMessage[],
  force: boolean,
  mode: "knowledge" | "emergency" = "knowledge",
  capturedPayloads: Record<string, string> = {},
  opts: { signal?: AbortSignal; trigger?: string } = {},
): Promise<PEntry | null> {
  const { state, status, facts } = rt;
  if (!messages.length) return null;
  // A running emergency fold is never preempted; a running knowledge call blocks another
  // knowledge call but is superseded below by an emergency fold.
  if (state.active && (state.active.mode === "emergency" || mode === "knowledge")) return null;
  const plan = collectCheckpoint(messages, checkpointFloor(state.entries), state.cfg);
  if (!plan.coveredMessages.length) return null;
  // Idempotence: a repeated call over an already-covered turn must be a no-op, even
  // with force=true. Otherwise a model that retries golden_compact in a loop would
  // append a checkpoint per attempt (the 100-entry store failure).
  const last = state.entries[state.entries.length - 1];
  if (last?.kind === "checkpoint" && last.keepTs !== undefined &&
      plan.coveredMessages.every((m) => (typeof m.timestamp === "number" ? m.timestamp : 0) <= last.keepTs)) {
    return null;
  }
  if (!force && mode === "knowledge" && state.cfg.checkpointPolicy === "with-tools" && plan.toolCallIds.length === 0) return null;

  if (state.active) abortActive(rt, "superseded");   // only reachable for mode === "emergency"
  const controller = new AbortController();
  const active: ActiveCkpt = { gen: ++state.ckptGen, mode, controller };
  state.active = active;
  const trigger = opts.trigger ?? "idle";
  const epoch = state.epoch;
  const t0 = Date.now();
  const sig = opts.signal;
  if (sig) { if (sig.aborted) controller.abort(); else sig.addEventListener("abort", () => controller.abort(), { once: true }); }
  status.say(ctx, "work", mode === "emergency" ? "emergency fold…" : "checkpointing…", "info");
  try {
    const transcript = extractTranscriptFacts(plan.coveredMessages, plan.coveredTs);

    // EMERGENCY: the window is full. Do NOT run the knowledge gate here — a gate that
    // blocks compaction at exactly the moment it is needed would grow the request until
    // the provider truncates it. Build a deterministic fact skeleton, capture every
    // tool output off-wire, and let the emergency fold do the aggressive reduction.
    if (mode === "emergency") {
      const efacts = buildEmergencyFacts(plan.coveredMessages, plan.purgeThroughTs);
      const known = payloadsFromEntries(state.entries);
      const entry: PEntry = {
        seq: state.seq++, ts: Date.now(), kind: "checkpoint",
        text: `[emergency] ${efacts.length} fact(s); knowledge gate bypassed to fit the context window`,
        spend: plan.toolCallIds,
        coveredTs: plan.coveredTs, keepTs: plan.keepTextTs,
        facts: efacts,
        // Append-only payload index: each verbatim body is stored once, never copied
        // into every later checkpoint (that made the store 30 MB for 76 checkpoints).
        payloads: Object.fromEntries(
          Object.entries({ ...transcript.payloads, ...capturedPayloads }).filter(([k]) => !known[k]),
        ),
        gate: { allow: false, score: 0, k: state.pcfg.alignmentK,
          reasons: ["emergency fold: knowledge gate bypassed at the context-window boundary"], mode: "emergency" },
      };
      const committed = await commitEntry(rt, entry);
      state.lastGate = { allow: false, reasons: entry.gate?.reasons ?? [],
        alignment: { score: 0, paired: 0, totalSource: 0, perFact: [] } };
      state.lastCkptStatus = `ckpt [${committed.seq}] · EMERGENCY · facts ${efacts.length} · payloads ${Object.keys(entry.payloads ?? {}).length}`;
      status.say(ctx, "ckpt", state.lastCkptStatus, "error", 60000);
      return committed;
    }

    let evidence: string;
    let evUsage: Record<string, unknown> | undefined;
    try {
      const ev = await callEvidence(rt, ctx,
        `Turn evidence (tool outputs vs. assistant reasoning):\n\n${plan.evidenceInput}\n\n` +
        `Write dense tagged facts. Cover every tool output by tool id. Aim for ~${state.cfg.summaryTargetTokens} tokens; hard cap ${state.cfg.summaryMaxTokens}.`,
        controller.signal);
      evidence = ev.text; evUsage = ev.usage;
    } catch (err) {
      if (err instanceof EvidenceFailure && epoch === state.epoch) recordEvidence(state, trigger, err.outcome, Date.now() - t0, err.usage);
      throw err;
    }
    // Preempted (user input / compaction / new session) after the call finished: its
    // tokens were still spent, but committing now would mutate state under a live turn.
    if (epoch !== state.epoch || controller.signal.aborted) {
      if (epoch === state.epoch) recordEvidence(state, trigger, "aborted", Date.now() - t0, evUsage);
      return null;
    }
    const summary = parseSummaryFacts(evidence, plan.purgeThroughTs);
    const gate = compactionGate({ transcript, summary, cfg: state.pcfg });
    state.lastGate = gate;

    if (!gate.allow) {
      recordEvidence(state, trigger, "gated", Date.now() - t0, evUsage);
      status.say(ctx, "event", `ckpt skipped (gate): ${gate.reasons.join("; ").slice(0, 70)}`, "warn", 20000);
      try { safeUi(ctx)?.notify?.(`golden: checkpoint SKIPPED (no purge) — ${gate.reasons.join("; ").slice(0, 220)}`, "warning"); } catch { /* no UI */ }
      return null;
    }

    // Canonical text is retained for audit; the rendered prompt uses facts only.
    const text = `${plan.userTexts.map((p) => `[user] ${p.text}`).join("\n")}\n` +
      `${plan.replyTexts.map((p) => `[reply] ${p.text}`).join("\n")}\n` +
      `${plan.callLines.join("\n")}\n[evidence] ${evidence}`.trim();
    // Only refs visible in the post-commit render can certify later eviction.
    const visibleAfter = new Set(renderPlatonicView([...facts(), ...summary.facts], state.pcfg).visibleRefs);
    const entry: PEntry = {
      seq: state.seq++, ts: Date.now(), kind: "checkpoint", text,
      spend: plan.toolCallIds,
      coveredTs: plan.coveredTs, keepTs: plan.keepTextTs,
      facts: summary.facts,
      payloads: transcript.payloads,
      gate: {
        allow: true, score: gate.alignment.score, k: state.pcfg.alignmentK, reasons: [],
        nullScore: gate.alignment.nullScore, margin: (gate.alignment.nullScore !== undefined) ? gate.alignment.score - gate.alignment.nullScore : undefined,
        citedToolIds: gate.citedToolIds, uncitedToolIds: gate.uncitedToolIds,
        influenceFraction: gate.influenceFraction, certifiedToolIds: gate.certifiedToolIds.filter((id) => [...visibleAfter].some((v) => refMatchesId(v, id))),
      },
    };
    recordEvidence(state, trigger, "committed", Date.now() - t0, evUsage);
    const committed = await commitEntry(rt, entry);
    state.lastCkptStatus = `ckpt [${committed.seq}] · align ${gate.alignment.score.toFixed(2)} · facts ${summary.facts.length} · ev ${state.evidence.calls}${state.evidence.usageUnknown === state.evidence.calls ? "" : ` · ${formatTokens(state.evidence.input + state.evidence.output)} tok`}`;
    status.say(ctx, "ckpt", state.lastCkptStatus, "info", 90000);
    return committed;
  } catch (err) {
    if (err instanceof EvidenceFailure && err.outcome === "aborted") return null;   // preemption is normal: stay silent
    const msg = err instanceof Error ? err.message : String(err);
    status.say(ctx, "event", `ckpt ${err instanceof EvidenceFailure && err.outcome === "timeout" ? "timed out" : "failed"}: ${msg.slice(0, 70)}`, "warn", 20000);
    try { safeUi(ctx)?.notify?.(`golden checkpoint skipped: ${msg}`, "warning"); } catch { /* no UI */ }
    return null;
  } finally {
    if (state.active === active) {          // a preempted run must not clear a newer one
      state.active = undefined;
      status.board.clear("work");
      status.publish(ctx);
    }
  }
}
