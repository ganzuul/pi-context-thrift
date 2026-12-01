/**
 * platonic-context.ts — pi adapter for the platonic-representation compaction mode.
 *
 * Single runtime path (the v0.2 transcript-replay adapter was removed in v0.4.1).
 * All wire-level machinery (KV anchoring, takeover, warm prefill, scoping) is reused
 * from golden-core.ts; the semantics are:
 *
 *   - the golden section is a dense, append-only TASK MODEL (facts), not transcript replay
 *   - tool outputs are stored verbatim off-wire and handles carry recall references
 *   - compaction is a GATE: a failed alignment/information-transport check purges nothing
 *
 * Formal grounding: Huh et al. 2024, arXiv:2405.07987v5 (Platonic Representation Hypothesis).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Type } from "typebox";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type Focusable } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { buildSessionContext, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import {
  applyContextEstimateCorrection,
  collectCheckpoint,
  collectSpentIds,
  contextPressureThreshold,
  estimateContextChars,
  estimateContextSize,
  findGitRoot,
  formatTokens,
  parseConfig,
  parseUndoCount,
  replaceGoldenSection,
  resolveToolLoadout,
  scopeKeyFor,
  spliceGoldenSection,
  toLlmMessages,
  truncateStoreContent,
  type AnyMessage,
  type GoldenConfig,
  type GoldenEntry,
  type KvAnchor,
} from "./golden-core.ts";

import {
  applyPlatonicEjection,
  buildEmergencyFacts,
  compactionGate,
  contextStatusText,
  fixedBands,
  planEviction,
  noOutputStreak,
  outputTruncSignals,
  isOutputTruncError,
  CHUNKING_ADVICE,
  coverageFromPlatonic,
  subagentReturnGate,
  isDeadEnd,
  deadEndSig,
  emptyTask,
  endTask,
  type TaskRecord,
  type DeletionReason,
  digestFacts,
  EMERGENCY_LEVELS,
  emergencyFold,
  extractTranscriptFacts,
  factsFromEntries,
  parsePlatonicConfig,
  payloadsFromEntries,
  parseSummaryFacts,
  recallPayload,
  renderPlatonic,
  renderPlatonicView,
  type GateResult,
  type GoldenFact,
  type PlatonicConfig,
  type RenderView,
} from "./platonic-core.ts";

function msgText(m: AnyMessage): string {
  const arr = Array.isArray(m.content) ? m.content : [];
  return (arr as { type?: string; text?: string }[]).filter((b) => b?.type === "text" && typeof b?.text === "string").map((b) => b.text as string).join("");
}

const GOLDEN_SECTION_NAME = "golden";

interface PEntry extends GoldenEntry {
  facts?: GoldenFact[];
  payloads?: Record<string, string>;
  gate?: { allow: boolean; score: number; k: number; reasons: string[]; [k: string]: unknown };
}

interface State {
  cfg: GoldenConfig;
  pcfg: PlatonicConfig;
  entries: PEntry[];
  seq: number;
  cwd: string;
  sessionId: string;
  persisted: boolean;
  runSystemPrompt?: string;
  runGoldenRender?: string;
  wireSystem?: string;
  wireTools?: unknown[];
  lastRender?: RenderView;
  ckptInFlight: boolean;
  ckptPromise?: Promise<void>;
  lastCkptStatus?: string;
  lastGate?: GateResult;
  lastCompactAt?: number;
  lastEmergencyAt?: number;
  outputTruncStreak: number;
  lastStatus?: string;
  task?: TaskRecord;
  deadEnds: Set<string>;
  kvAnchor?: KvAnchor;
  contextEstimateFactor: number;
  contextEstimateModelKey?: string;
  pendingContextEstimate?: { modelKey: string; tokens: number };
}

function resolveStorePath(cfg: GoldenConfig, cwd: string, sessionId?: string | null): string {
  const gitRoot = cfg.scope === "git" ? findGitRoot(cwd, existsSync) : null;
  const key = scopeKeyFor(cfg, cwd, gitRoot, sessionId);   // v0.3.1+ per-session scope (remote)
  const rel = cfg.goldenStoreRel;
  const base = isAbsolute(rel) ? dirname(rel) : join(getAgentDir(), dirname(rel));
  return key ? join(base, key, basename(rel)) : join(base, basename(rel));
}

function extractCtxScope(ctx: unknown): { cwd?: string; sessionId?: string; persisted?: boolean } {
  const c = ctx as { cwd?: unknown; sessionManager?: { getCwd?: () => unknown; getSessionId?: () => unknown; getSessionFile?: () => unknown } } | undefined;
  const sm = c?.sessionManager;
  const smCwd = typeof sm?.getCwd === "function" ? sm.getCwd() : undefined;
  const rawCwd = typeof smCwd === "string" && smCwd ? smCwd : c?.cwd;
  const cwd = typeof rawCwd === "string" && rawCwd ? rawCwd : undefined;
  const rawSid = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  const sessionId = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : undefined;
  const persisted = typeof sm?.getSessionFile === "function" ? Boolean(sm.getSessionFile()) : undefined;
  return { cwd, sessionId, persisted };
}

function loadConfig(): { cfg: GoldenConfig; pcfg: PlatonicConfig } {
  const explicit = process.env.PI_GOLDEN_CONFIG;
  const candidates = explicit ? [explicit] : [join(getAgentDir(), "golden-context", "config.json")];
  let raw: Record<string, unknown> = {};
  for (const p of candidates) {
    try {
      if (existsSync(p)) { raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>; break; }
    } catch { /* fall through */ }
  }
  return {
    cfg: parseConfig(raw),
    pcfg: parsePlatonicConfig(raw.platonic ?? raw),
  };
}

/** Preserve the platonic extensions (facts/payloads/gate) that pi's generic entry parser drops. */
function parsePLine(line: string): PEntry | null {
  const t = line.trim();
  if (!t) return null;
  try {
    const o = JSON.parse(t) as Record<string, unknown>;
    if (typeof o.seq !== "number" || typeof o.text !== "string") return null;
    const e: PEntry = {
      seq: o.seq as number,
      ts: typeof o.ts === "number" ? o.ts : 0,
      kind: (["record", "distill", "churn", "discard", "checkpoint"].includes(String(o.kind)) ? o.kind : "record") as GoldenEntry["kind"],
      text: o.text as string,
      spend: Array.isArray(o.spend) ? (o.spend as unknown[]).filter((x): x is string => typeof x === "string") : [],
    };
    if (typeof o.coveredTs === "number") e.coveredTs = o.coveredTs;
    if (typeof o.keepTs === "number") e.keepTs = o.keepTs;
    if (Array.isArray(o.facts)) e.facts = o.facts as GoldenFact[];
    if (o.payloads && typeof o.payloads === "object") e.payloads = o.payloads as Record<string, string>;
    if (o.gate && typeof o.gate === "object") e.gate = o.gate as PEntry["gate"];
    return e;
  } catch { return null; }
}

function pLine(e: PEntry): string {
  const ordered: Record<string, unknown> = {
    seq: e.seq, ts: e.ts, kind: e.kind, text: e.text, spend: [...e.spend].sort(),
  };
  if (e.coveredTs !== undefined) ordered.coveredTs = e.coveredTs;
  if (e.keepTs !== undefined) ordered.keepTs = e.keepTs;
  if (e.facts?.length) ordered.facts = e.facts;
  if (e.payloads && Object.keys(e.payloads).length) ordered.payloads = e.payloads;
  if (e.gate) ordered.gate = e.gate;
  return JSON.stringify(ordered);
}

function loadEntries(storePath: string): { entries: PEntry[]; seq: number } {
  try {
    if (!existsSync(storePath)) return { entries: [], seq: 0 };
    const entries = readFileSync(storePath, "utf8").split("\n").map(parsePLine).filter((e): e is PEntry => e !== null);
    return { entries, seq: entries.reduce((m, e) => Math.max(m, e.seq + 1), 0) };
  } catch { return { entries: [], seq: 0 }; }
}

function loadStore(storePath: string): { entries: PEntry[]; seq: number } {
  const cur = loadEntries(storePath);
  let seq = cur.seq;
  try {
    const undone = join(dirname(storePath), "golden.undone.jsonl");
    if (existsSync(undone)) {
      for (const l of readFileSync(undone, "utf8").split("\n")) {
        const e = parsePLine(l);
        if (e) seq = Math.max(seq, e.seq + 1);
      }
    }
  } catch { /* best effort */ }
  return { entries: cur.entries, seq };
}

function ensureDir(p: string): void {
  const d = dirname(p);
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

async function appendLine(storePath: string, line: string): Promise<void> {
  await withFileMutationQueue(storePath, async () => {
    await appendFile(storePath, `${line}\n`, "utf8");
  });
}

function report(ctx: ExtensionCommandContext, title: string, body: string): void {
  const lines = `${title}\n${body}`.split("\n");
  try { ctx.ui.setWidget("golden-report", lines); } catch { /* no widget */ }
  try { ctx.ui.notify(lines.join("\n"), "info"); } catch { /* no notify */ }
}

/** Evidence prompt grounded in §3/§5 of the paper: dense, absolute, relation-preserving. */
const PLATONIC_EVIDENCE_SYSTEM =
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
  "Write one card per tool result, exactly:\n" +
  "  [stamp] tool #id: one short line\n\n" +
  "If you set a card aside, still name its #id so an out-guide can find it.";

export default function platonicContextExtension(pi: ExtensionAPI): void {
  const loaded = loadConfig();
  const state: State = {
    cfg: loaded.cfg, pcfg: loaded.pcfg, entries: [], seq: 0,
    cwd: process.cwd(), sessionId: "", persisted: true, ckptInFlight: false, contextEstimateFactor: 1,
    deadEnds: new Set<string>(),
    outputTruncStreak: 0,
  };

  // pi freezes the tool list at session start. A long-running session can predate a
  // newly registered tool, so telemetry must check the ACTIVE list before naming one.
  const availableTool = (name: string): boolean => {
    const fn = (pi as unknown as { getActiveTools?: () => string[] }).getActiveTools;
    return typeof fn === "function" ? fn.call(pi).includes(name) : true; // stub → assume registered
  };

  const facts = (): GoldenFact[] => factsFromEntries(state.entries);
  /** merge golden cfg + staged-retention pcfg keys for applyPlatonicEjection. */
  const ejectionCfg = () => ({
    ...state.cfg,
    recentOutputKeep: state.pcfg.recentOutputKeep,
    recentThinkingKeep: state.pcfg.recentThinkingKeep,
  });
  const coverage = () => ({
    ...coverageFromPlatonic(state.entries),
    visibleRefs: renderPlatonicView(facts(), state.pcfg).visibleRefs,
  });
  const spent = (): Set<string> => collectSpentIds(state.entries as GoldenEntry[]);

  function liveMessages(ctx: { sessionManager: { getBranch(): SessionEntry[] } }): AnyMessage[] {
    return buildSessionContext(ctx.sessionManager.getBranch() as never).messages as unknown as AnyMessage[];
  }

  function currentStorePath(): string { return resolveStorePath(state.cfg, state.cwd, state.sessionId); }

  /** WP0: render/cache attribution sidecar, next to the session store. */
  function cacheLogPath(): string { return join(dirname(currentStorePath()), "golden.cache.jsonl"); }

  function appendCacheRecord(record: Record<string, unknown>): void {
    try {
      const p = cacheLogPath();
      ensureDir(p);
      appendFileSync(p, `${JSON.stringify(record)}\n`, "utf8");
    } catch { /* best effort: telemetry must never break a turn */ }
  }

  function adoptScope(ctx: unknown): void {
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    const changed = (cwd && cwd !== state.cwd) || (sessionId && sessionId !== state.sessionId) ||
      (persisted !== undefined && persisted !== state.persisted);
    if (cwd) state.cwd = cwd;
    if (sessionId) state.sessionId = sessionId;
    if (persisted !== undefined) state.persisted = persisted;
    if (!changed) return;
    const p = currentStorePath();
    ensureDir(p);
    const loadedStore = loadStore(p);
    state.entries = loadedStore.entries;
    state.seq = loadedStore.seq;
  }

  async function commitEntry(e: PEntry): Promise<PEntry> {
    if (state.task) {
      state.task.factsCreated += e.facts?.length ?? 0;
      if (e.kind === "checkpoint") state.task.checkpoints += 1;
      state.task.payloadsStored += Object.keys(e.payloads ?? {}).length;
      state.task.payloadBytes += Object.values(e.payloads ?? {}).reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0);
    }
    const p = currentStorePath();
    ensureDir(p);
    if (!state.persisted) { state.entries.push(e); return e; }
    await appendLine(p, pLine(e));
    state.entries.push(e);
    return e;
  }

  function checkpointFloor(): number {
    for (let i = state.entries.length - 1; i >= 0; i--) {
      const e = state.entries[i];
      if (e.kind === "checkpoint" && e.coveredTs !== undefined) return e.coveredTs;
    }
    return Number.NEGATIVE_INFINITY;
  }

  // ---- evidence call (reasoning OFF; the task is extraction, not thinking) ----
  async function callEvidence(ctx: EvidenceContext, input: string): Promise<string> {
    const model = ctx.model;
    const registry = ctx.modelRegistry;
    if (!model || !registry) throw new Error("no model/registry for evidence call");
    const auth = await registry.getApiKeyAndHeaders(model);
    if (auth.ok === false) throw new Error("no API key for evidence call");
    const stream = registry.streamSimple(model, {
      systemPrompt: PLATONIC_EVIDENCE_SYSTEM,
      messages: [{ role: "user", content: [{ type: "text", text: input }], timestamp: Date.now() }],
    } as never, {
      maxTokens: state.cfg.summaryMaxTokens,
      reasoning: "off",
      cacheRetention: "none",
      timeoutMs: 20_000,
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
    } as never);
    const res = await stream.result();
    return (res.content ?? [])
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text as string)
      .join("\n")
      .trim()
      .slice(0, 4096);
  }

  async function commitCheckpoint(
    ctx: EvidenceContext,
    messages: AnyMessage[],
    force: boolean,
    mode: "knowledge" | "emergency" = "knowledge",
    capturedPayloads: Record<string, string> = {},
  ): Promise<PEntry | null> {
    if (state.ckptInFlight || !messages.length) return null;
    const plan = collectCheckpoint(messages, checkpointFloor(), state.cfg);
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

    state.ckptInFlight = true;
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
        const committed = await commitEntry(entry);
        state.lastGate = { allow: false, reasons: entry.gate?.reasons ?? [],
          alignment: { score: 0, paired: 0, totalSource: 0, perFact: [] } };
        state.lastCkptStatus = `ckpt [${committed.seq}] · EMERGENCY · facts ${efacts.length} · payloads ${Object.keys(entry.payloads ?? {}).length}`;
        ctx.ui?.setStatus?.("golden", state.lastCkptStatus);
        return committed;
      }

      const evidence = await callEvidence(ctx,
        `Turn evidence (tool outputs vs. assistant reasoning):\n\n${plan.evidenceInput}\n\n` +
        `Write dense tagged facts. Cover every tool output by tool id. Aim for ~${state.cfg.summaryTargetTokens} tokens; hard cap ${state.cfg.summaryMaxTokens}.`,
      );
      const summary = parseSummaryFacts(evidence, plan.purgeThroughTs);
      const gate = compactionGate({ transcript, summary, cfg: state.pcfg });
      state.lastGate = gate;

      if (!gate.allow) {
        try { ctx.ui?.notify?.(`golden: checkpoint SKIPPED (no purge) — ${gate.reasons.join("; ").slice(0, 220)}`, "warning"); } catch { /* no UI */ }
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
          influenceFraction: gate.influenceFraction, certifiedToolIds: gate.certifiedToolIds.filter((id) => visibleAfter.has(id)),
        },
      };
      const committed = await commitEntry(entry);
      state.lastCkptStatus = `ckpt [${committed.seq}] · align ${gate.alignment.score.toFixed(2)} · facts ${summary.facts.length}`;
      ctx.ui?.setStatus?.("golden", state.lastCkptStatus);
      return committed;
    } catch (err) {
      try { ctx.ui?.notify?.(`golden checkpoint skipped: ${err instanceof Error ? err.message : String(err)}`, "warning"); } catch { /* no UI */ }
      return null;
    } finally {
      state.ckptInFlight = false;
      ctx.ui?.setStatus?.("golden", undefined);
    }
  }

  // ---- hooks ----
  pi.on("session_start", async (_e, ctx) => {
    const l = loadConfig();
    state.cfg = l.cfg; state.pcfg = l.pcfg;
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    state.cwd = cwd ?? process.cwd();
    state.sessionId = sessionId ?? "";
    state.persisted = persisted ?? true;
    const p = currentStorePath();
    ensureDir(p);
    const loadedStore = state.persisted ? loadStore(p) : { entries: [] as PEntry[], seq: 0 };
    state.entries = loadedStore.entries;
    state.seq = loadedStore.seq;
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

    let cov = coverage();
    let res = applyPlatonicEjection(messages, ejectionCfg(), spent(), cov, facts());
    const estimate = estimateContextSize(system, toLlmMessages(res.messages), state.kvAnchor, toolBytes);
    const preflight = applyContextEstimateCorrection(estimate, state.kvAnchor?.tokens ?? 0, state.contextEstimateFactor);
    const window = ctx.model?.contextWindow ?? 0;
    const threshold = window
      ? contextPressureThreshold(window, state.cfg.contextFullPct, state.cfg.contextOutputReserveTokens, state.cfg.contextSafetyMarginTokens)
      : Infinity;
    // v4 FIXED-BUFFER bands (not %): efficient = window − workingBuffer; emergency at
    // window − emergencyFloor (e.g. 48k / 60k on 64k). The 16k working buffer is the
    // room compaction uses; <4k left is a hardcoded emergency.
    const bands = fixedBands(window, state.pcfg);
    const emergencyBudget = window ? bands.emergencyFloor : Infinity;
    // Emergency is a ONE-SHOT RECOVERY, not a permanent mode. The anchor records a past
    // request (in this project ~50k tokens) and would re-trigger the fold on every
    // subsequent turn — making the agent permanently blind to its own tool outputs.
    // Use only the CURRENT full-wire estimate here; the anchor still drives the ordinary
    // knowledge trigger above.
    const safetyFactor = Math.max(state.pcfg.emergencyEstimateSafety, state.contextEstimateFactor);
    const rawWire = (estimateContextChars(system, toLlmMessages(res.messages)) + toolBytes) / 4;
    const fullWireTokens = rawWire * safetyFactor;   // used for status + conservative cold start
    // Emergency trigger uses REAL pressure: the measured last prompt (KV anchor) and the
    // current raw wire — NOT the 2.5x-inflated estimate. Otherwise it fires at ~17-20%
    // measured usage (the false-CRITICAL regression), separately from the telemetry fix.
    const measured = state.kvAnchor?.tokens ?? 0;
    // EMERGENCY IS A ONE-SHOT, not per-turn. rawWire re-triggers it every request (the
    // 236-all-emergency-checkpoint loop). Trigger on MEASURED usage only; cold start uses
    // the conservative estimate once. A cooldown prevents back-to-back folds.
    const emergencyPressure = measured > 0 ? measured : fullWireTokens; // cold start conservative once
    const nowMs = Date.now();
    const cooledDown = state.lastEmergencyAt === undefined || (nowMs - state.lastEmergencyAt) >= (state.pcfg.emergencyCooldownMs ?? 60000);
    let emergencyFolded = false;
    if (state.cfg.autoCheckpoint && emergencyPressure >= emergencyBudget && cooledDown) {
      emergencyFolded = true;
      state.lastEmergencyAt = nowMs;
      // Budget-based escalation: size the FULL wire (system + folded messages + tools),
      // never the anchor-based delta. A safety factor covers tokenizer variance (code is
      // often ~3 chars/token here, not 4). Escalate levels until the whole request fits.
      // Include the NEW turn's facts so handles resolve instead of saying "unlinked".
      const allFacts = [...facts(), ...buildEmergencyFacts(messages, Date.now())];
      let chosen = emergencyFold(messages, allFacts, 0, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
      for (let level = 0; level < EMERGENCY_LEVELS.length; level++) {
        const attempt = emergencyFold(messages, allFacts, level, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
        chosen = attempt;
        const wireTokens = ((estimateContextChars(system, toLlmMessages(attempt.messages)) + toolBytes) / 4) * safetyFactor;
        if (wireTokens < emergencyBudget) break;
      }
      // Store each verbatim payload ONCE, not a full cumulative copy per checkpoint.
      const known = payloadsFromEntries(state.entries);
      const freshPayloads = Object.fromEntries(Object.entries(chosen.payloads).filter(([k]) => !known[k]));
      await commitCheckpoint(ctx as EvidenceContext, projected, true, "emergency", freshPayloads);
      res = {
        messages: chosen.messages,
        ejected: chosen.ejected,
        reasoningStripped: chosen.reasoningStripped,
        factRefs: chosen.ejected + chosen.trimmed,
        bytesRemoved: chosen.bytesRemoved,
      };
    }

    // v0.4 pressure-driven eviction planner (FR-4/FR-8), only when not already in
    // emergency. Compute Q; restrict tool-result eviction to planner-approved ids.
    let eviction: unknown;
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
      eviction = { pressure: plan.pressure, quotaTokens: plan.quotaTokens, applied: plan.applied, evicted: plan.evicted.length, needsGuideCard: plan.needsGuideCard };
      if (plan.applied && plan.evicted.length) {
        const only = new Set(plan.evicted.map((e) => e.id));
        res = applyPlatonicEjection(messages, ejectionCfg(), spent(), cov, facts(), { only });
      }
      // FR-8 guide-card action: can't meet Q otherwise → fold a low-value certified cluster
      // into one guide card (digestFacts, code-made, no model call; all refs kept recallable).
      if (plan.needsGuideCard && !plan.applied) {
        const cluster = fset.filter((f) => f.source?.emergency !== true).slice(0, 24);
        if (cluster.length >= 2) {
          const guide = digestFacts(cluster, Date.now());
          await commitEntry({
            seq: state.seq++, ts: Date.now(), kind: "record", text: guide.text, spend: [],
            facts: [guide], gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["guide card"] },
          });
        }
      }
    }

    const wireEst = Math.ceil((estimateContextChars(system, toLlmMessages(res.messages)) + toolBytes) / 4);
    state.pendingContextEstimate = { modelKey, tokens: wireEst };

    // Telemetry goes at the TAIL as a harness-authored user note, never in the system
    // prefix — the golden section must stay byte-stable for the prompt cache. It gives
    // the model an explicit decision rule (compact now / pin what it already verified)
    // instead of letting it re-derive settled facts until the response truncates.
    const last = state.entries[state.entries.length - 1];
    const usage = ctx.getContextUsage?.();
    const status = contextStatusText({
      window,
      measuredTokens: state.kvAnchor?.tokens,
      measuredPercent: usage?.percent ?? undefined,
      // Real measured prompt usage when available — never the inflated emergency
      // estimate (that caused false CRITICAL notes at ~25% actual usage).
      wireTokens: Math.round(state.kvAnchor?.tokens ?? wireEst),
      budgetTokens: window > 0
        ? window - state.cfg.contextOutputReserveTokens - state.cfg.contextSafetyMarginTokens
        : 0,
      lastSeq: last?.seq,
      lastKind: last?.kind,
      payloads: Object.keys(payloadsFromEntries(state.entries)).length,
      emergencyActive: emergencyFolded,
      efficientCeiling: window ? bands.efficientCeiling : undefined,
      emergencyFloor: window ? bands.emergencyFloor : undefined,
      compactTool: availableTool("golden_compact"),
      rememberTool: availableTool("golden_remember"),
    });
    // Telemetry is NOT a user turn. Stash it; a model-agnostic `context_with_system`
    // hook injects it as a SYSTEM-role note appended last (pi preserves the leading
    // system message). Keeps golden prefix byte-stable + doesn't look like user intent.
    state.lastStatus = status;
    // A clipped tail result counts as a change too: otherwise pi discards the fold and
    // sends the original 51k-char body (the exact 75k-token failure).
    return { messages: res.messages as never };
  });

  pi.on("context_with_system", (event, _ctx) => {
    if (!state.cfg.enabled) return;
    const inMsgs = (event as { messages?: AnyMessage[] }).messages ?? [];
    const out: AnyMessage[] = [...inMsgs];
    // Pi-side, model-agnostic no-progress loop-catch (not a chat-template hook).
    const streak = noOutputStreak(inMsgs);
    const breakRequested = inMsgs.some((m) => m.role === "assistant" && msgText(m).includes("<loop_break/>"));
    const LOOP_LIMIT = 5;
    if (streak >= LOOP_LIMIT || breakRequested) {
      out.push({
        role: "system",
        content: "<loop-catch>Turn-finishing hook: " +
          (breakRequested ? "you emitted <loop_break/>; " : "no output (no write/edit/answer/golden_* progress) for " + streak + " turns; ") +
          "STOP re-verifying. Finish the turn with one output (answer / tool call / golden_*). Do not repeat. " +
          "This hook never counts as output.</loop-catch>",
        timestamp: Date.now(),
      });
    }
    // dead-end re-entry check: model is repeating a recorded failed/contradicted approach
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
    // output-budget chunking: the model's own thinking already states the fix — mirror it back
    if (state.outputTruncStreak >= 2) {
      out.push({ role: "system", content: CHUNKING_ADVICE, timestamp: Date.now() });
    }
    if (state.lastStatus) out.push({ role: "system", content: state.lastStatus, timestamp: Date.now() });
    return { messages: out as never };
  });

  pi.on("agent_settled", (_e, ctx) => {
    if (!state.cfg.enabled || !state.cfg.autoCheckpoint || state.ckptInFlight) return;
    const messages = liveMessages(ctx);
    state.ckptPromise = commitCheckpoint(ctx as EvidenceContext, messages, false)
      .finally(() => { state.ckptPromise = undefined; });
  });

  pi.on("session_before_compact", async (event, ctx) => {
    if (!state.cfg.enabled || !state.cfg.takeoverCompaction) return;
    if (state.ckptPromise) await Promise.race([state.ckptPromise, new Promise((r) => setTimeout(r, 10_000))]);
    const branch = (event as { branchEntries?: SessionEntry[] }).branchEntries ?? ctx.sessionManager.getBranch();
    const branchMessages = buildSessionContext(branch as never).messages as unknown as AnyMessage[];
    let entry = await commitCheckpoint(ctx as EvidenceContext, toLlmMessages(branchMessages), true);
    if (!entry) {
      // The knowledge gate blocked — but compaction at a full window must still happen.
      // Fall through to the emergency operator instead of cancelling the request.
      const ef = emergencyFold(
        branchMessages,
        [...facts(), ...buildEmergencyFacts(branchMessages, Date.now())],
        EMERGENCY_LEVELS.length - 1,
        state.pcfg.emergencyTailResultChars,
        state.seq,
        state.pcfg.emergencyOutputKeep,
      );
      entry = await commitCheckpoint(ctx as EvidenceContext, toLlmMessages(branchMessages), true, "emergency", ef.payloads);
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
    // per-task accounting
    if (state.task) {
      const t = state.task;
      if (m.role === "assistant") {
        t.turns += 1;
        const calls = Array.isArray(m.content) ? m.content.filter((b) => b?.type === "toolCall") : [];
        t.toolCalls += calls.length;
        t.tokensOut += m.usage?.output ?? 0;
        t.tokensIn += m.usage?.input ?? 0;
        t.cachedTokens += (m.usage?.cacheRead ?? 0) + (m.usage?.cacheWrite ?? 0);
        // dead-end tracking: failed + contradicted approaches are recorded, never silently retried
        for (const c of calls) {
          const sig = deadEndSig(c.name ?? "tool", c.arguments ?? "");
          // note issued; a matching error result below marks it a dead end
        }
      }
    }
    // dead-end tracking on failed tool results; recall accounting
    const tr = m as unknown as { role?: string; isError?: boolean; toolName?: string; toolCallId?: string; content?: unknown };
    if (m.role === "toolResult") {
      const txt = (Array.isArray(tr.content) ? tr.content : []).map((c) => (c as { text?: string })?.text ?? "").join(" ");
      if (tr.isError) {
        const sig = deadEndSig(tr.toolName ?? "tool", tr.toolCallId ?? "");
        state.deadEnds.add(sig);
        if (state.task) state.task.deadEnds += 1;
      }
      // output-budget truncation: a write that hit the output token limit
      if (isOutputTruncError(txt)) state.outputTruncStreak += 1;
      if (tr.toolName === "golden_recall" && state.task) state.task.recalled += 1;
    }
    // output-budget: stop=length turn, or thinking that already states the chunking fix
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
      // WP0: tie this response's cache accounting to the exact render that was sent.
      const view = state.lastRender ?? renderPlatonicView(facts(), state.pcfg);
      const cacheRead = m.usage?.cacheRead ?? 0;
      appendCacheRecord({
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
      state.lastCkptStatus = `${state.lastCkptStatus} · measured ${formatTokens(promptTok)} tok`;
      ctx.ui?.setStatus?.("golden", state.lastCkptStatus);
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

  // ---- recall tool: makes every eject handle resolvable ----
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
      "Store a fact you have already verified so you do not have to re-derive it later. " +
      "Use for confirmed API signatures, paths, decisions, and settled results. " +
      "Facts are rendered in the <golden> task model on every future turn.",
    promptSnippet: "Pin an already-verified fact into durable golden context.",
    parameters: Type.Object({
      text: Type.String({ description: "Dense, absolute, self-contained fact — name files, symbols, line numbers, values." }),
      kind: Type.Optional(Type.Union([
        Type.Literal("fact"), Type.Literal("open"), Type.Literal("conflict"), Type.Literal("superseded"),
      ], { description: "fact (default) = settled; open = unverified; conflict = contradicted; superseded = no longer true" })),
    }),
    async execute(_id, params) {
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
      const entry: PEntry = {
        seq: state.seq++, ts: Date.now(), kind: "record", text, spend: [],
        facts: parsed.facts.map((f) => ({ ...f, source: { ...(f.source ?? {}), memory: true } })), // tag explicit memory for rotation
        gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: [] },
      };
      await commitEntry(entry);
      // Memory log rotation: when pinned memories exceed memoryKeep, archive the oldest
      // to golden.rotated.jsonl (append-only, never deleted) and drop it from the render.
      try {
        const store = currentStorePath();
        const rotated = join(dirname(store), "golden.rotated.jsonl");
        const memories = state.entries.filter((e) => e.kind === "record");
        if (memories.length > state.pcfg.memoryKeep) {
          const overflow = memories.slice(0, memories.length - state.pcfg.memoryKeep);
          for (const e of overflow) appendFileSync(rotated, `${JSON.stringify(e)}\n`, "utf8");
        }
      } catch { /* rotation is best-effort */ }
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
      "Run golden compaction now. Use when context telemetry says HIGH or CRITICAL. " +
      "mode=knowledge (default) does the gated evidence pass; mode=emergency is the " +
      "aggressive full-window fold. Idempotent: repeated calls within the cooldown, or " +
      "with no new work since the last checkpoint, do nothing.",
    promptSnippet: "Compact context now (knowledge or emergency mode).",
    parameters: Type.Object({
      mode: Type.Optional(Type.Union([Type.Literal("knowledge"), Type.Literal("emergency")],
        { description: "knowledge = gated evidence pass; emergency = aggressive overflow fold" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const now = Date.now();
      const since = state.lastCompactAt === undefined ? Infinity : now - state.lastCompactAt;
      if (since < state.pcfg.compactCooldownMs) {
        return {
          content: [{ type: "text", text: `golden_compact: no-op — last compact was ${Math.round(since)}ms ago (cooldown ${state.pcfg.compactCooldownMs}ms).` }],
          details: { ok: true, noop: true, reason: "cooldown" },
        } as never;
      }
      if (state.ckptInFlight || state.ckptPromise) {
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
        entry = await commitCheckpoint(ctx as EvidenceContext, messages, true, "emergency", ef.payloads);
        note = `emergency fold: ${ef.ejected} result(s) collapsed, ${ef.trimmed} clipped, ${ef.reasoningStripped} reasoning block(s) stripped. HINDSIGHT: write a golden_remember(kind=open) note on what to do earlier next time to avoid this emergency.`;
      } else {
        entry = await commitCheckpoint(ctx as EvidenceContext, messages, true, "knowledge");
        const g = state.lastGate;
        if (!entry) {
          // Knowledge can't commit (e.g. empty model summary on a small local model).
          // Don't make the model retry in a loop: fall through to the emergency operator.
          const ef = emergencyFold(messages, [...facts(), ...buildEmergencyFacts(messages, now)], EMERGENCY_LEVELS.length - 1, state.pcfg.emergencyTailResultChars, state.seq, state.pcfg.emergencyOutputKeep);
          const known = payloadsFromEntries(state.entries);
          const fresh = Object.fromEntries(Object.entries(ef.payloads).filter(([k]) => !known[k]));
          entry = await commitCheckpoint(ctx as EvidenceContext, messages, true, "emergency", fresh);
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

  pi.registerTool({
    name: "golden_note",
    label: "Low-priority note to self",
    description: "Record a deviation, assumption, or caveat (e.g. 'col validated as integer ≥0, not positive') at LOW priority. Notes carry forward in a compact low-priority block, never as durable facts, and are dropped first under render pressure.",
    promptSnippet: "Record a low-priority deviation/assumption note.",
    parameters: Type.Object({ text: Type.String({ description: "one short, self-contained caveat/deviation/assumption" }) }),
    async execute(_id, params) {
      const text = String(params.text ?? "").trim();
      if (text.length < 8) return { content: [{ type: "text", text: "golden_note: too short" }], details: { ok: false } } as never;
      const parsed = parseSummaryFacts(`[fact] ${text}`, Date.now());
      const fact = { ...parsed.facts[0], priority: "low" as const };
      await commitEntry({
        seq: state.seq++, ts: Date.now(), kind: "record", text, spend: [],
        facts: [fact], gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["note"] } as never,
      });
      return { content: [{ type: "text", text: `golden_note: low-priority note [${fact.id}] recorded` }], details: { ok: true, id: fact.id } } as never;
    },
  });

  pi.registerTool({
    name: "golden_task_start",
    label: "Start a per-task accounting span",
    description: "Begin a task; per-task context accounting starts. Returns taskId.",
    parameters: Type.Object({ taskId: Type.String(), goal: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      state.task = emptyTask(String(params.taskId), String(params.goal ?? ""), Date.now());
      return { content: [{ type: "text", text: `golden_task_start ${state.task.taskId}` }], details: { ok: true } } as never;
    },
  });

  pi.registerTool({
    name: "golden_task_end",
    label: "End a task; stage out task context, keep only its card",
    description: "Finish the current task. Optionally return a coherent gated card (dense [stamp] line + refs). Task accounting is finalized; task-scoped context is staged out; only pinned + card carry forward; ledger appended to golden.tasks.jsonl.",
    parameters: Type.Object({
      status: Type.Optional(Type.Union([Type.Literal("done"), Type.Literal("failed")])),
      text: Type.Optional(Type.String({ description: "one coherent durable card for what was accomplished/learned" })),
    }),
    async execute(_id, params) {
      if (!state.task) return { content: [{ type: "text", text: "golden_task_end: no active task" }], details: { ok: false } } as never;
      const status = params.status === "failed" ? "failed" : "done";
      let result: GoldenFact | undefined;
      if (params.text && params.text.trim().length >= 12) {
        const parsed = parseSummaryFacts(`[${status === "done" ? "fact" : "conflict"}] ${params.text.trim()}`, Date.now());
        if (parsed.ok) result = { ...parsed.facts[0], source: { ...(parsed.facts[0].source ?? {}), ...(state.task?.taskId ? {} : {}) } };
      }
      const { task, summary } = endTask(state.task, result, status, Date.now());
      // append to golden.tasks.jsonl + a task-end boundary in the golden store
      try {
        const store = currentStorePath();
        appendFileSync(join(dirname(store), "golden.tasks.jsonl"), `${JSON.stringify(task)}\n`, "utf8");
      } catch { /* best-effort */ }
      await commitEntry({
        seq: state.seq++, ts: Date.now(), kind: "record", text: summary, spend: [],
        facts: result ? [{ ...result, source: { ...(result.source ?? {}), memory: true } }] : [],
        gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: ["task-end"], kind: "task-end" } as never,
      });
      state.task = undefined; // clear task context; pinned + card carry forward
      return { content: [{ type: "text", text: summary }], details: { ok: true, task } } as never;
    },
  });

  pi.registerTool({
    name: "golden_subagent_return",
    label: "Return a coherent gated card from a subagent",
    description: "A subagent returns one coherent dense card ([stamp] + absolute text + refs + #ids). A return-gate validates it before parent stages it out; verbatim payloads stay off-wire. Mark conflict/open/superseded; don't drop dead-ends.",
    parameters: Type.Object({
      text: Type.String({ description: "one coherent dense [fact]/[open]/[conflict]/[superseded] card" }),
      subagent: Type.Optional(Type.String()),
    }),
    async execute(_id, params) {
      const sub = params.subagent ? String(params.subagent) : undefined;
      const parsed = parseSummaryFacts(String(params.text ?? ""), Date.now());
      const transcript = extractTranscriptFacts([], 0);
      const gate = subagentReturnGate(parsed, transcript, state.pcfg);
      if (!gate.allow) {
        return { content: [{ type: "text", text: `subagent card blocked: ${gate.reasons.join("; ").slice(0, 200)}` }], details: { ok: false, reasons: gate.reasons } } as never;
      }
      const fact = { ...parsed.facts[0], source: { ...(parsed.facts[0].source ?? {}), subagent: sub } };
      await commitEntry({
        seq: state.seq++, ts: Date.now(), kind: "record", text: fact.text, spend: [],
        facts: [fact], gate: { allow: true, score: gate.alignment.score, k: state.pcfg.alignmentK, reasons: [], ...(sub ? { subagent: sub } : {}) } as never,
      });
      return { content: [{ type: "text", text: `subagent card staged in: ${fact.id}` }], details: { ok: true, id: fact.id } } as never;
    },
  });

  pi.registerCommand("golden-task-status", {
    description: "Per-task context accounting for the current/last task",
    handler: async (_args, ctx) => {
      const t = state.task;
      if (!t) { report(ctx, "golden-task-status", "no active task (golden_task_start …)"); return; }
      report(ctx, "golden-task-status", [
        `task ${t.taskId} ${t.status}${t.parent ? ` (parent ${t.parent})` : ""}: ${t.goal}`,
        `turns=${t.turns} toolCalls=${t.toolCalls} tokens in=${t.tokensIn}/out=${t.tokensOut}/cached=${t.cachedTokens}`,
        `facts=${t.factsCreated} cards=${t.cardsReturned} payloads=${t.payloadsStored}/${t.payloadBytes}B checkpoints=${t.checkpoints}`,
        `evicted=${t.evicted} recalled=${t.recalled} deadEnds=${t.deadEnds} deletionReasons=${JSON.stringify(t.deletionReasons)}`,
      ].join("\n"));
    },
  });

  // ---- commands ----
  // ---- config dialog (TUI object exposing the conditional triggers) ----
  type Draft = Record<string, number | string | boolean>;
  const CONFIG_ROWS: { key: string; label: string; kind: "int" | "enum" | "bool"; step?: number; min?: number; max?: number; options?: string[] }[] = [
    { key: "workingBufferTokens", label: "working buffer (efficient = win − this)", kind: "int", step: 1000, min: 0 },
    { key: "emergencyFloorTokens", label: "emergency floor (used > win − this)", kind: "int", step: 500, min: 0 },
    { key: "emergencyCooldownMs", label: "emergency cooldown (ms, one-shot)", kind: "int", step: 5000, min: 0 },
    { key: "compactCooldownMs", label: "golden_compact cooldown (ms)", kind: "int", step: 1000, min: 0 },
    { key: "recentThinkingKeep", label: "stage-1 thinking traces kept", kind: "int", step: 1, min: 0 },
    { key: "recentOutputKeep", label: "stage-1 tool outputs kept", kind: "int", step: 1, min: 0 },
    { key: "emergencyOutputKeep", label: "emergency outputs kept", kind: "int", step: 1, min: 1 },
    { key: "memoryKeep", label: "pinned memories rendered", kind: "int", step: 5, min: 1 },
    { key: "minAlignment", label: "gate min alignment", kind: "int", step: 5, min: 0, max: 100 },
    { key: "minAlignmentMargin", label: "gate signal-above-null", kind: "int", step: 5, min: 0, max: 100 },
    { key: "alignmentK", label: "mutual-kNN k", kind: "int", step: 1, min: 1 },
    { key: "maxFactLines", label: "rendered fact lines", kind: "int", step: 10, min: 2 },
    { key: "maxFactRefs", label: "refs per fact line", kind: "int", step: 1, min: 1 },
    { key: "maxDigestRefs", label: "refs on digest line", kind: "int", step: 1, min: 1 },
    { key: "evictionMode", label: "eviction planner", kind: "enum", options: ["pressure", "off"] },
  ];
  // stored as fractions (0.5) but shown/edited as percent (50) for alignment keys
  const PCT_KEYS = new Set(["minAlignment", "minAlignmentMargin"]);
  const toDraft = (): Draft => {
    const d: Draft = {};
    for (const r of CONFIG_ROWS) {
      const v = (state.pcfg as unknown as Record<string, unknown>)[r.key];
      d[r.key] = PCT_KEYS.has(r.key) ? Math.round(Number(v) * 100) : (v as number | string);
    }
    return d;
  };
  const applyDraft = (d: Draft): void => {
    for (const r of CONFIG_ROWS) {
      let v = d[r.key];
      if (PCT_KEYS.has(r.key)) v = Number(v) / 100;
      (state.pcfg as unknown as Record<string, unknown>)[r.key] = v;
    }
  };
  const saveDraft = (d: Draft): void => {
    applyDraft(d);
    try {
      const p = process.env.PI_GOLDEN_CONFIG ?? join(getAgentDir(), "golden-context", "config.json");
      ensureDir(p);
      const existing = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown> : {};
      const plat = { ...(existing.platonic as Record<string, unknown> ?? {}) };
      for (const r of CONFIG_ROWS) plat[r.key] = (state.pcfg as unknown as Record<string, unknown>)[r.key];
      existing.platonic = plat;
      writeFileSync(p, JSON.stringify(existing, null, 2), "utf8");
    } catch { /* best-effort */ }
  };

  class ConfigOverlay implements Component, Focusable {
    focused = true;
    private draft: Draft = toDraft();
    private sel = 0;
    constructor(private theme: Theme, private done: (r: unknown) => void) {}
    invalidate(): void {}
    private fmt(key: string, v: number | string | boolean): string {
      if (PCT_KEYS.has(key)) return `${v}%`;
      if (typeof v === "number" && v >= 1000) return `${v}`;
      return String(v);
    }
    private adjust(delta: number): void {
      const r = CONFIG_ROWS[this.sel];
      if (r.kind === "enum") {
        const opts = r.options ?? [];
        const i = opts.indexOf(String(this.draft[r.key]));
        this.draft[r.key] = opts[(i + delta + opts.length) % opts.length];
      } else if (r.kind === "bool") {
        this.draft[r.key] = !this.draft[r.key];
      } else {
        const n = Number(this.draft[r.key]) + delta * (r.step ?? 1);
        this.draft[r.key] = Math.max(r.min ?? 0, r.max !== undefined ? Math.min(r.max, n) : n);
      }
    }
    render(width: number): string[] {
      const innerW = Math.max(24, width - 2);
      const border = (s: string) => this.theme.fg("border", s);
      const out = [border(`╭${"─".repeat(innerW)}╮`)];
      const push = (t: string, st?: (s: string) => string) => {
        for (const w of wrapTextWithAnsi(t, innerW - 1)) {
          const s = st ? st(w) : w;
          out.push(border("│") + " " + s + " ".repeat(Math.max(0, innerW - 1 - visibleWidth(s))) + border("│"));
        }
      };
      push("golden config — conditional triggers", (s) => this.theme.fg("accent", s));
      push("↑/↓ select · ←/→ adjust · Enter save · Esc cancel", (s) => this.theme.fg("dim", s));
      push("─".repeat(innerW - 1), border);
      CONFIG_ROWS.forEach((r, i) => {
        const mark = i === this.sel ? "▸" : " ";
        push(`${mark} ${r.label}: ${this.fmt(r.key, this.draft[r.key])}`, i === this.sel ? (s) => this.theme.fg("accent", s) : undefined);
      });
      push("─".repeat(innerW - 1), border);
      push("Enter saves to config.json (restart not required)", (s) => this.theme.fg("dim", s));
      out.push(border(`╰${"─".repeat(innerW)}╯`));
      return out;
    }
    handleInput(data: string): void {
      if (matchesKey(data, "escape")) { this.done(undefined); return; }
      if (matchesKey(data, "enter")) { saveDraft(this.draft); this.done(this.draft); return; }
      if (matchesKey(data, "up")) { this.sel = (this.sel - 1 + CONFIG_ROWS.length) % CONFIG_ROWS.length; return; }
      if (matchesKey(data, "down")) { this.sel = (this.sel + 1) % CONFIG_ROWS.length; return; }
      if (matchesKey(data, "left")) { this.adjust(-1); return; }
      if (matchesKey(data, "right")) { this.adjust(1); return; }
    }
  }

  pi.registerCommand("golden-config", {
    description: "Open the config dialog (conditional triggers: buffers, cooldowns, retention, gate, eviction)",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) { report(ctx, "golden-config", "config dialog needs an interactive UI (TUI/RPC)"); return; }
      await ctx.ui.custom((_tui, theme, _kb, done) => new ConfigOverlay(theme, done), { overlay: true });
    },
  });

  pi.registerCommand("golden-status", {
    description: "Show platonic golden state: store, alignment gate, facts, payloads",
    handler: async (_args, ctx) => {
      const g = state.lastGate;
      report(ctx, "golden-status", [
        `mode: platonic (single path)`,
        `store: ${currentStorePath()}`,
        `entries: ${state.entries.length}, seq: ${state.seq}, facts: ${facts().length}`,
        `payloads: ${Object.keys(coverage().payloads).length}`,
        `gate: ${g ? `${g.allow ? "allow" : "block"} · align ${g.alignment.score.toFixed(2)} (${g.alignment.paired}/${g.alignment.totalSource} paired)` : "none yet"}`,
        state.lastCkptStatus ?? "",
      ].filter(Boolean).join("\n"));
    },
  });

  pi.registerCommand("golden-cache", {
    description: "Show render/cache attribution from golden.cache.jsonl (compact; full log path printed)",
    handler: async (args, ctx) => {
      const p = cacheLogPath();
      if (!existsSync(p)) { report(ctx, "golden-cache", `no attribution log yet: ${p}`); return; }
      // Widget height is limited: default to a short tail and keep each line narrow.
      const n = Math.max(1, Math.min(20, Number.parseInt(args ?? "", 10) || 5));
      const recs = readFileSync(p, "utf8").split("\n").filter(Boolean).map((line) => {
        try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; }
      }).filter((r): r is Record<string, unknown> => r !== null);
      const recent = recs.slice(-n);
      const withPrompt = recent.filter((r) => Number(r.prompt ?? 0) > 0);
      const avgHit = withPrompt.length
        ? withPrompt.reduce((s, r) => s + Number(r.cacheHitRate ?? 0), 0) / withPrompt.length
        : 0;
      const lines = [
        `${recs.length} records · showing ${recent.length} · avg hit ${(avgHit * 100).toFixed(0)}%`,
        ...recent.map((r) => {
          const time = typeof r.ts === "number" ? new Date(r.ts).toISOString().slice(11, 19) : "?";
          const hit = r.cacheHitRate === null || r.cacheHitRate === undefined ? "?" : `${(Number(r.cacheHitRate) * 100).toFixed(0)}%`;
          const model = String(r.model ?? "?").replace(/^.*\//, "");
          return `${time} ${model} p=${Number(r.prompt ?? 0)} c=${Number(r.cacheRead ?? 0)} h=${hit} ` +
            `r=${String(r.renderHash ?? "?").slice(0, 8)} ${Number(r.rendered ?? 0)}r/${Number(r.digested ?? 0)}d/${Number(r.dropped ?? 0)}x`;
        }),
        `full: ${p}`,
      ];
      report(ctx, "golden-cache", lines.join("\n"));
    },
  });

  pi.registerCommand("golden-alignment", {
    description: "Show the last compaction gate's mutual-kNN alignment and paired facts",
    handler: async (_args, ctx) => {
      const g = state.lastGate;
      if (!g) { report(ctx, "golden-alignment", "no checkpoint yet"); return; }
      report(ctx, "golden-alignment", [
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
      report(ctx, "golden-render", section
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
      report(ctx, "golden-eject",
        `would eject ${res.ejected} tool result(s), strip ${res.reasoningStripped} reasoning block(s), ` +
        `~${res.bytesRemoved}B removed, ${res.factRefs} handle(s) with resolvable fact refs`);
    },
  });

  pi.registerCommand("golden-commit", {
    description: "Commit a fact by hand: /golden-commit <kind> <text> (kind = fact|open|conflict|superseded)",
    handler: async (args, ctx) => {
      const m = /^\s*(fact|open|conflict|superseded|evidence|entity)?\s*(.+)$/i.exec(args ?? "");
      if (!m || !m[2]) { report(ctx, "golden-commit", "usage: /golden-commit <kind> <text>"); return; }
      const parsed = parseSummaryFacts(`[${(m[1] ?? "fact").toLowerCase()}] ${m[2]}`, Date.now());
      if (!parsed.ok) { report(ctx, "golden-commit", `rejected: ${parsed.reason}`); return; }
      const entry: PEntry = {
        seq: state.seq++, ts: Date.now(), kind: "record", text: m[2], spend: [],
        facts: parsed.facts, gate: { allow: true, score: 1, k: state.pcfg.alignmentK, reasons: [] },
      };
      await commitEntry(entry);
      report(ctx, "golden-commit", `Committed [${entry.seq}] fact ${parsed.facts[0]?.id}`);
    },
  });

  pi.registerCommand("golden-undo", {
    description: "Undo golden entries: /golden-undo [n] (default 1); popped lines are archived",
    handler: async (args, ctx) => {
      if (!state.cfg.enabled) { ctx.ui.notify("golden-undo: disabled", "warning"); return; }
      const n = parseUndoCount(args ?? "");
      if (n === 0) { ctx.ui.notify("golden-undo: nothing to undo", "info"); return; }
      const p = currentStorePath();
      if (!existsSync(p)) { ctx.ui.notify("golden-undo: no store yet", "info"); return; }
      const undone = join(dirname(p), "golden.undone.jsonl");
      let removed: PEntry[] = [];
      await withFileMutationQueue(p, async () => {
        const cut = truncateStoreContent(readFileSync(p, "utf8"), n);
        if (!cut.removed.length) return;
        appendFileSync(undone, cut.removed.map((l) => `${l}\n`).join(""), "utf8");
        writeFileSync(p, cut.keptText, "utf8");
        removed = cut.removed.map(parsePLine).filter((e): e is PEntry => e !== null);
      });
      if (!removed.length) return;
      const loadedStore = loadStore(p);
      state.entries = loadedStore.entries;
      state.seq = Math.max(state.seq, loadedStore.seq);
      ctx.ui.notify(`golden-undo: removed ${removed.length} entr${removed.length === 1 ? "y" : "ies"}; archived to ${undone}`, "info");
    },
  });
}

type EvidenceContext = {
  model?: unknown;
  modelRegistry?: {
    getApiKeyAndHeaders(model: unknown): Promise<{ ok?: boolean; apiKey?: string; headers?: unknown; env?: unknown }>;
    streamSimple(model: unknown, context: unknown, options: unknown): {
      result(): Promise<{ content?: { type?: string; text?: string }[] }>;
    };
  };
  ui?: {
    notify?: (message: string, kind?: string) => void;
    setStatus?: (key: string, value?: string) => void;
  };
};
