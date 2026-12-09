/**
 * platonic-context.ts — pi adapter orchestrator for the platonic-representation
 * compaction mode (single runtime path; v0.2 replay adapter removed in v0.4.1).
 *
 * Formal grounding: Huh et al. 2024, arXiv:2405.07987v5 (Platonic Representation Hypothesis).
 */

import { buildSessionContext, getAgentDir, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  applyContextEstimateCorrection,
  contextPressureThreshold,
  estimateContextChars,
  estimateContextSize,
  formatTokens,
  replaceGoldenSection,
  resolveToolLoadout,
  spliceGoldenSection,
  toLlmMessages,
  type AnyMessage,
} from "./golden-core.ts";
import {
  applyPlatonicEjection,
  buildEmergencyFacts,
  CHUNKING_ADVICE,
  contextStatusText,
  deadEndSig,
  digestFacts,
  EMERGENCY_LEVELS,
  emergencyFold,
  fixedBands,
  isDeadEnd,
  isOutputTruncError,
  noOutputStreak,
  outputTruncSignals,
  payloadsFromEntries,
  planEviction,
  renderPlatonicView,
  safeUi,
} from "./platonic-core.ts";
import { abortActive, commitCheckpoint } from "./lib/checkpoint.ts";
import { registerCommands } from "./lib/commands.ts";
import {
  createRuntime,
  extractCtxScope,
  GOLDEN_SECTION_NAME,
  liveMessages,
  msgText,
  resetSessionRuntime,
  resolvePersisted,
  type EvidenceContext,
  type PEntry,
} from "./lib/runtime.ts";
import {
  appendCacheRecord,
  checkPiCompactionEnabled,
  commitEntry,
  currentStorePath,
  ensureDir,
  loadConfig,
  loadEvidenceTotals,
  loadStore,
} from "./lib/store.ts";
import { registerTools } from "./lib/tools.ts";

export default function platonicContextExtension(pi: ExtensionAPI): void {
  const initial = loadConfig();
  const rt = createRuntime(initial.cfg, initial.pcfg);
  const { state, status, facts, ejectionCfg, coverage, spent } = rt;

  // pi freezes the tool list at session start. A long-running session can predate a
  // newly registered tool, so telemetry must check the ACTIVE list before naming one.
  const availableTool = (name: string): boolean => {
    const fn = (pi as unknown as { getActiveTools?: () => string[] }).getActiveTools;
    return typeof fn === "function" ? fn.call(pi).includes(name) : true; // stub → assume registered
  };

  function applyLoadedStore(loadedStore: ReturnType<typeof loadStore>, ctx: unknown): void {
    state.entries = loadedStore.entries;
    state.seq = loadedStore.seq;
    state.storeReadOnly = !!loadedStore.loadError;
    state.loadError = loadedStore.loadError;
    state.corruptLines = loadedStore.corruptLines;
    if (loadedStore.loadError) {
      status.say(ctx, "store", `store unreadable (read-only): ${loadedStore.loadError.slice(0, 60)}`, "error");
      try { safeUi(ctx)?.notify?.(`golden-context: store unreadable — writes disabled (${loadedStore.loadError})`, "error"); } catch { /* no UI */ }
    } else if (loadedStore.corruptLines > 0) {
      status.say(ctx, "store", `store: ${loadedStore.corruptLines} corrupt line(s) skipped`, "warn", 30_000);
    } else {
      status.board.clear("store");
      status.publish(ctx);
    }
  }

  function adoptScope(ctx: unknown): void {
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    const nextCwd = cwd ?? state.cwd;
    const nextSid = sessionId ?? state.sessionId;
    const nextPersisted = resolvePersisted(persisted, nextSid);
    const changed = nextCwd !== state.cwd || nextSid !== state.sessionId || nextPersisted !== state.persisted;
    if (!changed) return;
    const sessionChanged = nextCwd !== state.cwd || nextSid !== state.sessionId;
    state.cwd = nextCwd; state.sessionId = nextSid; state.persisted = nextPersisted;
    if (sessionChanged) resetSessionRuntime(rt, (r) => abortActive(rt, r));
    status.refreshScope(state, ctx);
    if (!state.persisted) { state.entries = []; state.seq = 0; return; }
    const p = currentStorePath(state);
    ensureDir(p);
    applyLoadedStore(loadStore(p), ctx);
    loadEvidenceTotals(state);
  }

  // ---- hooks ----
  pi.on("session_start", async (_e, ctx) => {
    const l = loadConfig();
    state.cfg = l.cfg; state.pcfg = l.pcfg;
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    resetSessionRuntime(rt, (r) => abortActive(rt, r));
    state.cwd = cwd ?? process.cwd();
    state.sessionId = sessionId ?? "";
    state.persisted = resolvePersisted(persisted, state.sessionId);
    status.refreshScope(state, ctx);
    if (l.warnings.length) {
      const head = l.warnings[0];
      const extra = l.warnings.length > 1 ? ` (+${l.warnings.length - 1})` : "";
      status.say(ctx, "config", `config: ${head}${extra}`, "warn");
      try { safeUi(ctx)?.notify?.(`golden-context config warning: ${l.warnings.join("; ").slice(0, 220)}`, "warning"); } catch { /* no UI */ }
    }
    if (state.cfg.enabled && checkPiCompactionEnabled(getAgentDir(), state.cwd)) {
      status.say(ctx, "pi-compaction", "pi compaction.enabled is on — disable in settings.json", "warn", 45_000);
      try { safeUi(ctx)?.notify?.("golden-context: pi's built-in compaction.enabled is on. Set { \"compaction\": { \"enabled\": false } } in settings.json to avoid competing compaction.", "warning"); } catch { /* no UI */ }
    }
    if (state.sessionId) status.say(ctx, "session", `session ${state.sessionId.slice(0, 8)}`, "info", 8000);
    const p = currentStorePath(state);
    if (state.persisted) ensureDir(p);
    applyLoadedStore(state.persisted ? loadStore(p) : { entries: [] as PEntry[], seq: 0, corruptLines: 0 }, ctx);
    loadEvidenceTotals(state);
  });

  pi.on("before_agent_start", (event, ctx) => {
    adoptScope(ctx);
    state.runSystemPrompt = event.systemPrompt;
    const view = renderPlatonicView(facts(), state.pcfg);
    state.lastRender = view;
    state.runGoldenRender = view.text;
    if (view.text) event.systemPromptOptions.sections[GOLDEN_SECTION_NAME] = view.text;
  });

  pi.on("context", async (event, ctx) => {
    if (!state.cfg.enabled) return;
    adoptScope(ctx);
    const messages = (event as { messages?: AnyMessage[] }).messages ?? [];
    const projected = toLlmMessages(messages);
    const tools = resolveToolLoadout(messages);
    const toolBytes = Buffer.byteLength(JSON.stringify(tools.length ? tools : (state.wireTools ?? [])), "utf8");
    const renderView = renderPlatonicView(facts(), state.pcfg);
    state.lastRender = renderView;
    const render = renderView.text;
    const system = state.wireSystem
      ? replaceGoldenSection(state.wireSystem, render) ?? state.wireSystem
      : spliceGoldenSection(state.runSystemPrompt ?? "", state.runGoldenRender ?? "", render) ?? state.runSystemPrompt ?? "";

    const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (modelKey !== state.contextEstimateModelKey) {
      state.contextEstimateModelKey = modelKey;
      state.contextEstimateFactor = 1;
      state.kvAnchor = undefined;
      state.pendingContextEstimate = undefined;
    }

    const cov = coverage();
    let res = applyPlatonicEjection(messages, ejectionCfg(), spent(), cov, facts());
    const estimate = estimateContextSize(system, toLlmMessages(res.messages), state.kvAnchor, toolBytes);
    applyContextEstimateCorrection(estimate, state.kvAnchor?.tokens ?? 0, state.contextEstimateFactor);
    const window = ctx.model?.contextWindow ?? 0;
    if (window) {
      contextPressureThreshold(window, state.cfg.contextFullPct, state.cfg.contextOutputReserveTokens, state.cfg.contextSafetyMarginTokens);
    }
    // v4 FIXED-BUFFER bands (not %): efficient = window − workingBuffer; emergency at
    // window − emergencyFloor (e.g. 48k / 60k on 64k).
    const bands = fixedBands(window, state.pcfg);
    const emergencyBudget = window ? bands.emergencyFloor : Infinity;
    const safetyFactor = Math.max(state.pcfg.emergencyEstimateSafety, state.contextEstimateFactor);
    const rawWire = (estimateContextChars(system, toLlmMessages(res.messages)) + toolBytes) / 4;
    const fullWireTokens = rawWire * safetyFactor;   // used for status + conservative cold start
    const measured = state.kvAnchor?.tokens ?? 0;
    const emergencyPressure = measured > 0 ? measured : fullWireTokens; // cold start conservative once
    const nowMs = Date.now();
    const cooledDown = state.lastEmergencyAt === undefined || (nowMs - state.lastEmergencyAt) >= (state.pcfg.emergencyCooldownMs ?? 60000);
    let emergencyFolded = false;
    if (state.cfg.autoCheckpoint && emergencyPressure >= emergencyBudget && cooledDown) {
      emergencyFolded = true;
      state.lastEmergencyAt = nowMs;
      const allFacts = [...facts(), ...buildEmergencyFacts(messages, Date.now())];
      let chosen = emergencyFold(messages, allFacts, 0, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
      for (let level = 0; level < EMERGENCY_LEVELS.length; level++) {
        const attempt = emergencyFold(messages, allFacts, level, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
        chosen = attempt;
        const wireTokens = ((estimateContextChars(system, toLlmMessages(attempt.messages)) + toolBytes) / 4) * safetyFactor;
        if (wireTokens < emergencyBudget) break;
      }
      const known = payloadsFromEntries(state.entries);
      const freshPayloads = Object.fromEntries(Object.entries(chosen.payloads).filter(([k]) => !known[k]));
      await commitCheckpoint(rt, ctx as EvidenceContext, projected, true, "emergency", freshPayloads);
      res = {
        messages: chosen.messages,
        ejected: chosen.ejected,
        reasoningStripped: chosen.reasoningStripped,
        factRefs: chosen.ejected + chosen.trimmed,
        bytesRemoved: chosen.bytesRemoved,
      };
    }

    // v0.4 pressure-driven eviction planner (FR-4/FR-8)
    if (!emergencyFolded && state.pcfg.evictionMode === "pressure" && window > 0) {
      const pressureRes = applyPlatonicEjection(messages, ejectionCfg(), spent(), cov, facts());
      const usedTokens = Math.round((estimateContextChars(system, toLlmMessages(pressureRes.messages)) + toolBytes) / 4);
      const fset = facts();
      const protectedTail = Math.max(0, state.cfg.tailKeepToolResults ?? 4);
      const toolResults = messages.filter((m) => m.role === "toolResult");
      const tenants = toolResults.map((m, idx) => {
        const id = (m as { toolCallId?: string }).toolCallId ?? "";
        return {
          id, kind: "evidence" as const,
          tokens: Math.max(1, Math.round(Buffer.byteLength(JSON.stringify(m.content ?? ""), "utf8") / 4)),
          ts: typeof m.timestamp === "number" ? m.timestamp : Date.now(),
          certified: fset.some((f) => f.refs.includes(id)) && !fset.some((f) => f.source?.toolId === id && f.refs.length === 1),
          protected: idx >= toolResults.length - protectedTail, // recent tail + pairing
        };
      });
      const plan = planEviction(tenants, {
        window, reserve: state.cfg.contextOutputReserveTokens, margin: state.cfg.contextSafetyMarginTokens,
        systemTokens: Math.round(Buffer.byteLength(system, "utf8") / 4) + Math.round(toolBytes / 4),
        usedTokens, idle: false, theta0: state.pcfg.minLeaseValue, gamma: state.pcfg.valueGamma, now: Date.now(),
      });
      if (plan.applied) {
        const only = new Set(plan.evicted.map((e) => e.id));
        res = applyPlatonicEjection(messages, ejectionCfg(), spent(), cov, facts(), { only });
      }
      if (plan.needsGuideCard && !plan.applied) {
        const cluster = fset.filter((f) => f.source?.emergency !== true).slice(0, 24);
        if (cluster.length >= 2) {
          const guide = digestFacts(cluster, Date.now());
          await commitEntry(rt, {
            seq: state.seq++, ts: Date.now(), kind: "record", text: guide.text, spend: [],
            facts: [guide], gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["guide card"] },
          });
        }
      }
    }

    const wireEst = Math.ceil((estimateContextChars(system, toLlmMessages(res.messages)) + toolBytes) / 4);
    state.pendingContextEstimate = { modelKey, tokens: wireEst };

    const last = state.entries[state.entries.length - 1];
    const usage = ctx.getContextUsage?.();
    const payloadsCount = Object.keys(payloadsFromEntries(state.entries)).length;
    const wireNow = Math.round(state.kvAnchor?.tokens ?? wireEst);
    const shouldEmitStatus =
      emergencyFolded ||
      payloadsCount > 0 ||
      (window > 0 && wireNow > bands.efficientCeiling * 0.75) ||
      (typeof usage?.percent === "number" && usage.percent >= 50);
    state.lastStatus = shouldEmitStatus
      ? contextStatusText({
          window,
          measuredTokens: state.kvAnchor?.tokens,
          measuredPercent: usage?.percent ?? undefined,
          wireTokens: wireNow,
          budgetTokens: window > 0
            ? window - state.cfg.contextOutputReserveTokens - state.cfg.contextSafetyMarginTokens
            : 0,
          lastSeq: last?.seq,
          lastKind: last?.kind,
          payloads: payloadsCount,
          emergencyActive: emergencyFolded,
          efficientCeiling: window ? bands.efficientCeiling : undefined,
          emergencyFloor: window ? bands.emergencyFloor : undefined,
          compactTool: availableTool("golden_compact"),
          rememberTool: availableTool("golden_remember"),
        })
      : undefined;
    {
      if (emergencyFolded) status.say(ctx, "pressure", "context EMERGENCY — older output folded", "error", 60000);
      else if (window && wireNow > bands.efficientCeiling) status.say(ctx, "pressure", `context ${Math.round((wireNow / window) * 100)}% — compaction due`, "warn", 30000);
      else if (status.board.has("pressure")) { status.board.clear("pressure"); status.publish(ctx); }
    }
    return { messages: res.messages as never };
  });

  pi.on("context_with_system", (event, _ctx) => {
    if (!state.cfg.enabled) return;
    const inMsgs = (event as { messages?: AnyMessage[] }).messages ?? [];
    const out: AnyMessage[] = [...inMsgs];
    const streak = noOutputStreak(inMsgs);
    const breakRequested = inMsgs.some((m) => m.role === "assistant" && msgText(m).includes("<loop_break/>"));
    const LOOP_LIMIT = 5;
    if (streak >= LOOP_LIMIT || breakRequested) {
      out.push({
        role: "system",
        content: "<loop-catch>Turn-finishing hook: " +
          (breakRequested ? "you emitted <loop_break/>; " : "no output (no write/edit/answer progress) for " + streak + " turns; ") +
          "STOP re-verifying. Finish the turn with a file edit/write or final answer; do not re-verify or add golden_* notes. " +
          "This hook never counts as output.</loop-catch>",
        timestamp: Date.now(),
      });
    }
    const repeats: string[] = [];
    for (const m of inMsgs) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const b of m.content as { type?: string; name?: string; arguments?: unknown }[]) {
        if (b?.type !== "toolCall") continue;
        const sig = deadEndSig(b.name ?? "tool", b.arguments ?? "");
        if (isDeadEnd(state.deadEnds, sig)) repeats.push(sig);
      }
    }
    if (repeats.length) {
      out.push({ role: "system", content: `<loop-catch>re-entering a recorded dead-end (${repeats.slice(0, 3).join("; ")}); it is marked [conflict]/[superseded]/[open]/failed with a reason — recall it, don't retry.</loop-catch>`, timestamp: Date.now() });
    }
    if (state.outputTruncStreak >= 2) {
      out.push({ role: "system", content: CHUNKING_ADVICE, timestamp: Date.now() });
    }
    if (state.lastStatus) out.push({ role: "system", content: state.lastStatus, timestamp: Date.now() });
    return { messages: out as never };
  });

  pi.on("agent_settled", (_e, ctx) => {
    if (!state.cfg.enabled || !state.cfg.autoCheckpoint || state.active) return;
    const messages = liveMessages(ctx);
    const epoch = state.epoch;
    void commitCheckpoint(rt, ctx as EvidenceContext, messages, false, "knowledge", {}, { trigger: "idle" })
      .then(async (entry) => {
        if (entry || epoch !== state.epoch || state.active) return;
        const win = (ctx as { model?: { contextWindow?: number } }).model?.contextWindow ?? 0;
        const bands = fixedBands(win, state.pcfg);
        const measured = state.kvAnchor?.tokens ?? 0;
        if (win > 0 && measured >= bands.efficientCeiling) {
          const ef = emergencyFold(
            messages,
            [...facts(), ...buildEmergencyFacts(messages, Date.now())],
            EMERGENCY_LEVELS.length - 1,
            state.pcfg.emergencyTailResultChars,
            state.seq,
            state.pcfg.emergencyOutputKeep,
          );
          await commitCheckpoint(rt, ctx as EvidenceContext, messages, true, "emergency", ef.payloads);
        }
      });
  });

  const abortIdle = () => { abortActive(rt, "user_input", "knowledge"); };
  pi.on("input", () => { abortIdle(); });
  pi.on("before_agent_start", () => { abortIdle(); });   // also covers sendMessage({ triggerTurn })
  pi.on("session_shutdown", () => { abortActive(rt, "shutdown"); });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!state.cfg.enabled || !state.cfg.takeoverCompaction) return;
    abortActive(rt, "compact", "knowledge");
    const csig = (event as { signal?: AbortSignal }).signal;
    const overflow = (event as { reason?: string }).reason === "overflow";
    const branch = (event as { branchEntries?: SessionEntry[] }).branchEntries ?? ctx.sessionManager.getBranch();
    const branchMessages = buildSessionContext(branch as never).messages as unknown as AnyMessage[];
    let entry = overflow ? null
      : await commitCheckpoint(rt, ctx as EvidenceContext, toLlmMessages(branchMessages), true, "knowledge", {}, { signal: csig, trigger: "compact" });
    if (csig?.aborted) return { cancel: true };
    if (!entry) {
      const ef = emergencyFold(
        branchMessages,
        [...facts(), ...buildEmergencyFacts(branchMessages, Date.now())],
        EMERGENCY_LEVELS.length - 1,
        state.pcfg.emergencyTailResultChars,
        state.seq,
        state.pcfg.emergencyOutputKeep,
      );
      entry = await commitCheckpoint(rt, ctx as EvidenceContext, toLlmMessages(branchMessages), true, "emergency", ef.payloads);
      if (!entry) return { cancel: true };
    }
    let firstKeptEntryId: string | undefined;
    for (let i = branch.length - 1; i >= 0; i--) {
      const e = branch[i] as { id?: string; message?: { role?: string; timestamp?: number } };
      if (e.message?.role === "assistant" && e.id && (entry.keepTs === undefined || e.message.timestamp === entry.keepTs)) {
        firstKeptEntryId = e.id; break;
      }
    }
    if (!firstKeptEntryId) return { cancel: true };
    return {
      compaction: {
        summary: `Golden${entry.gate?.allow === false ? " EMERGENCY" : ""} checkpoint [${entry.seq}]: folded into the <golden> task model; verbatim tool outputs remain off-wire and are reachable via golden_recall.`,
        firstKeptEntryId,
        tokensBefore: (event as { preparation?: { tokensBefore?: number } }).preparation?.tokensBefore ?? 0,
        usage: undefined,
        details: { readFiles: [], modifiedFiles: [] },
      },
    };
  });

  pi.on("message_end", (event, ctx) => {
    if (!state.cfg.enabled) return;
    const m = event.message as { role?: string; timestamp?: number; usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number };
      content?: { type?: string; name?: string; arguments?: unknown; id?: string }[]; };
    if (m.role === "assistant") {
      const calls = Array.isArray(m.content) ? m.content.filter((b) => b?.type === "toolCall") : [];
      for (const c of calls) {
        if (c.id) state.toolCallSigs.set(c.id, deadEndSig(c.name ?? "tool", c.arguments ?? ""));
      }
      if (state.task) {
        const t = state.task;
        t.turns += 1;
        t.toolCalls += calls.length;
        t.tokensOut += m.usage?.output ?? 0;
        t.tokensIn += m.usage?.input ?? 0;
        t.cachedTokens += (m.usage?.cacheRead ?? 0) + (m.usage?.cacheWrite ?? 0);
      }
    }
    const tr = m as unknown as { role?: string; isError?: boolean; toolName?: string; toolCallId?: string; content?: unknown };
    if (m.role === "toolResult") {
      const txt = (Array.isArray(tr.content) ? tr.content : []).map((c) => (c as { text?: string })?.text ?? "").join(" ");
      if (tr.isError) {
        const sig = (tr.toolCallId && state.toolCallSigs.get(tr.toolCallId)) || deadEndSig(tr.toolName ?? "tool", tr.toolCallId ?? "");
        state.deadEnds.add(sig);
        if (state.task) state.task.deadEnds += 1;
      }
      if (isOutputTruncError(txt)) state.outputTruncStreak += 1;
      if (tr.toolName === "golden_recall" && state.task) state.task.recalled += 1;
    }
    if (m.role === "assistant") {
      const think = (Array.isArray(m.content) ? m.content : []).map((b) => (b as { thinking?: string })?.thinking ?? "").join(" ");
      const stop = (m as { stopReason?: string }).stopReason;
      if (stop === "length" || outputTruncSignals(think)) state.outputTruncStreak += 1;
      else if (stop === "stop") state.outputTruncStreak = 0;
    }
    const promptTok = m.role === "assistant" && m.usage
      ? (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0) : 0;
    if (promptTok > 0) {
      const key = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      const pending = state.pendingContextEstimate;
      if (pending && pending.modelKey === key && pending.tokens > 0) {
        state.contextEstimateFactor = Math.max(state.contextEstimateFactor, Math.min(2, promptTok / pending.tokens));
      }
      state.pendingContextEstimate = undefined;
      state.kvAnchor = {
        tokens: promptTok, ts: m.timestamp ?? Date.now(),
        systemChars: Buffer.byteLength(state.wireSystem ?? state.runSystemPrompt ?? "", "utf8"),
        toolSchemaBytes: Buffer.byteLength(JSON.stringify(state.wireTools ?? []), "utf8"),
      };
      const view = state.lastRender ?? renderPlatonicView(facts(), state.pcfg);
      const cacheRead = m.usage?.cacheRead ?? 0;
      appendCacheRecord(state, {
        ts: m.timestamp ?? Date.now(),
        session: state.sessionId || null,
        model: key || null,
        renderHash: view.renderHash,
        renderBytes: view.bytes,
        rendered: view.renderedIds.length,
        digested: view.digestIds.length,
        dropped: view.droppedIds.length,
        raw: view.rawIds.length,
        input: m.usage?.input ?? 0,
        cacheRead,
        cacheWrite: m.usage?.cacheWrite ?? 0,
        output: m.usage?.output ?? 0,
        prompt: promptTok,
        cacheHitRate: promptTok > 0 ? +(cacheRead / promptTok).toFixed(4) : null,
      });
    }
    if (state.lastCkptStatus && !state.lastCkptStatus.includes("measured") && promptTok > 0) {
      const suffix = ` · measured ${formatTokens(promptTok)} tok`;
      state.lastCkptStatus = `${state.lastCkptStatus}${suffix}`;
      if (status.board.amend("ckpt", suffix)) status.publish(ctx);
    }
  });

  pi.on("before_provider_request", (event) => {
    const p = event.payload as { messages?: { role?: string; content?: unknown }[]; tools?: unknown[] } | undefined;
    if (Array.isArray(p?.tools)) state.wireTools = p.tools;
    const first = p?.messages?.[0];
    if (first && (first.role === "system" || first.role === "developer")
      && typeof first.content === "string" && first.content && Array.isArray(p?.tools) && p.tools.length) {
      state.wireSystem = first.content;
    }
  });

  registerTools(pi, rt);
  registerCommands(pi, rt);
}
