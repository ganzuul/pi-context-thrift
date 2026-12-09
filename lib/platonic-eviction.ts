import type { AnyMessage, GoldenConfig } from "../golden-core";
import {
  deriveDrawer, extractRefs, makeFactId, payloadsFromEntries, textBlocks, tsOf,
  type EvictionDecision, type EvictionItem, type EvictionPlan, type EvictionReason,
  type GoldenFact, type PlatonicConfig, type PlatonicEntryLike, type Stamp,
} from "./platonic-types";
import { isCertified } from "./platonic-gate";

// ---------------------------------------------------------------------------
// Coverage + ejection (gated, referential-integrity-preserving)
// ---------------------------------------------------------------------------

export interface PCoverageBand {
  fromTs: number;
  throughTs: number;
  seq: number;
  allow: boolean;
}

export function coverageFromPlatonic(entries: PlatonicEntryLike[]): { bands: PCoverageBand[]; payloads: Record<string, string> } {
  const bands: PCoverageBand[] = [];
  let floor = Number.NEGATIVE_INFINITY;
  for (const e of entries) {
    if (e.kind !== "checkpoint") continue;
    const through = e.keepTs ?? e.coveredTs;
    if (through === undefined) continue;
    bands.push({ fromTs: floor, throughTs: through, seq: e.seq, allow: e.gate?.allow === true });
    floor = through;
  }
  return { bands, payloads: payloadsFromEntries(entries) };
}

export interface PEjectionResult {
  messages: AnyMessage[];
  ejected: number;
  reasoningStripped: number;
  factRefs: number;
  bytesRemoved: number;
}

function verbatimBytes(m: AnyMessage): number {
  let n = 0;
  for (const t of textBlocks(m)) n += Buffer.byteLength(t, "utf8");
  return n;
}

/** Handle with a resolvable referent: the tool id and the fact that consumed it. */
export function formatRecallHandle(
  toolName: string, toolId: string, facts: GoldenFact[], seq: number, bytes: number,
  reason: DeletionReason = "transported", supersededBy?: string,
): string {
  // FR-7 + deletion-reason: what happened + why + where it went + how to recover.
  void facts; void bytes;
  const sup = supersededBy ? ` · supersededBy=${supersededBy}` : "";
  const ckpt = seq ? ` · ckpt ${seq}` : "";
  return `[golden] ${toolName} #${toolId.slice(0, 8)} removed · reason=${reason}${sup}${ckpt}; golden_recall('${toolId.slice(0, 8)}')`;
}

/**
 * Apply the platonic purge. Only tool results inside an ALLOWED band (or explicitly spent
 * with a payload present) are collapsed; thinking is stripped only inside allowed bands.
 * Every collapse emits a handle carrying a fact id and a recall key.
 */
export function applyPlatonicEjection(
  messages: AnyMessage[],
  cfg: { tailKeepToolResults?: number },
  spentIds: Set<string>,
  coverage: { bands: PCoverageBand[]; payloads: Record<string, string>; visibleRefs?: string[] },
  facts: GoldenFact[],
  opts?: { only?: Set<string>; maxEvict?: number },
): PEjectionResult {
  const tailKeep = (cfg as { tailKeepToolResults?: number }).tailKeepToolResults ?? 4;
  // WP1: certification is render-derived when the caller supplies the render's visible
  // refs. A fact may hold refs that are trimmed off the line; those cannot purge.
  const visible = coverage.visibleRefs ? new Set(coverage.visibleRefs) : undefined;
  // stage-1 output retention: `recentOutputKeep` (e.g. O=1) overrides; falls back to tailKeep.
  const recentOutputKeep = (cfg as { recentOutputKeep?: number }).recentOutputKeep ?? tailKeep;
  const recentThinkingKeep = (cfg as { recentThinkingKeep?: number }).recentThinkingKeep ?? 2;   // stage-1 (T=2)
  const effectiveTailKeep = recentOutputKeep;
  const toolIdx: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i].role === "toolResult") toolIdx.push(i);
  const protectedIds = new Set<string>();
  for (let i = Math.max(0, toolIdx.length - effectiveTailKeep); i < toolIdx.length; i++) {
    const id = (messages[toolIdx[i]] as AnyMessage & { toolCallId?: string }).toolCallId;
    if (id) protectedIds.add(id);
  }

  const bandFor = (m: AnyMessage): PCoverageBand | undefined => {
    const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
    return coverage.bands.find((b) => ts > b.fromTs && ts <= b.throughTs);
  };
  // stage-1 retention: never strip thinking from the most recent N assistant turns
  const asstIdx: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i].role === "assistant") asstIdx.push(i);
  const protectedThinkingIdx = new Set<number>();
  for (let i = Math.max(0, asstIdx.length - recentThinkingKeep); i < asstIdx.length; i++) protectedThinkingIdx.add(asstIdx[i]);

  let ejected = 0, reasoningStripped = 0, factRefs = 0, bytesRemoved = 0, changed = false;
  const out = messages.map((m, i) => {
    const band = bandFor(m);

    if (m.role === "toolResult") {
      const tr = m as AnyMessage & { toolCallId?: string; toolName?: string; content?: unknown[] };
      const id = tr.toolCallId ?? "";
      if (tr.toolName === "golden_recall") return m; // explicitly requested verbatim body
      // v0.4 FR-3: no eviction without a valid certificate. Covered bands were gated on
      // summary validity + payload; per-tenant we still require a rendered card referencing
      // this id and an off-wire verbatim payload, with no self-only certification.
      const covered = band?.allow === true && isCertified(id, facts, coverage.payloads, visible);
      const spentWithPayload = spentIds.has(id) && !!coverage.payloads[id] && isCertified(id, facts, coverage.payloads, visible);
      if (!covered && !spentWithPayload) return m;
      if (!covered && protectedIds.has(id)) return m;
      // v0.4 pressure planner: restrict tool-result eviction to the planned ids / quota.
      if (opts?.only && !opts.only.has(id)) return m;
      if (opts?.maxEvict !== undefined && ejected >= opts.maxEvict) return m;
      const imgs = (Array.isArray(tr.content) ? tr.content : []).filter((c) => c && (c as { type?: string }).type === "image");
      bytesRemoved += verbatimBytes(m);
      changed = true;
      ejected += 1;
      if (visible ? visible.has(id) : facts.some((f) => f.refs.includes(id) || f.source?.toolId === id)) factRefs += 1;
      const handle = formatRecallHandle(tr.toolName ?? "tool", id, facts, band?.seq ?? 0, verbatimBytes(m), covered ? "transported" : "consumed");
      return { ...m, content: [{ type: "text", text: handle }, ...imgs], deletionReason: covered ? "transported" : "consumed" } as AnyMessage;
    }

    if (m.role === "assistant" && band?.allow === true && !protectedThinkingIdx.has(i)) {
      const arr = Array.isArray(m.content) ? m.content : [];
      const kept = arr.filter((b) => !b || !(["thinking", "reasoning", "redacted_thinking"].includes(String((b as { type?: string }).type))));
      if (kept.length !== arr.length) {
        bytesRemoved += arr.length - kept.length;
        changed = true;
        reasoningStripped += 1;
        return { ...m, content: kept } as AnyMessage;
      }
    }
    return m;
  });

  return { messages: changed ? out : messages, ejected, reasoningStripped, factRefs, bytesRemoved };
}

/** T(T(C)) = T(C): a second pass over an already-platonic store adds no facts. */


// ---------------------------------------------------------------------------
// Pressure-driven eviction planner (v0.4 FR-4/FR-8) — internal only
// ---------------------------------------------------------------------------


const BASE_VALUE: Record<string, number> = { evidence: 1.0, decision: 0.7, entity: 0.4, chatter: 0.1 };

function clamp(x: number, lo: number, hi: number): number { return Math.min(hi, Math.max(lo, x)); }

function confidenceForStamp(stamp?: Stamp): number {
  if (stamp === "open" || stamp === "conflict") return 1.5;
  if (stamp === "superseded") return 0.3;
  return 1;
}

/** Deterministic lease value `v_i`. */
export function leaseValue(t: Tenant, now: number, tauMs = 30 * 60_000, alpha = 1): number {
  const base = t.kind === "thinking" ? 0 : (BASE_VALUE[t.kind] ?? 0.1);
  if (base === 0) return 0;
  const decay = Math.exp(-Math.max(0, now - t.ts) / Math.max(1, tauMs));
  return base * decay * clamp(t.uniqueness ?? 1, 0.2, 1) * clamp(t.reacquireCost ?? 1, 0.5, 2)
    * (1 + alpha * (t.citations ?? 0)) * (t.confidence ?? confidenceForStamp(t.stamp));
}

/**
 * Greedy constrained-knapsack eviction. Evict lowest `v_i/s_i` first among eligible
 * (certified-or-thinking, not protected, below θ(p)) tenants until freed tokens >= Q.
 * Never evicts protected or uncertified. Referee validates the plan; if Q can't be met
 * the plan is NOT applied (fall back to no eviction + warning) and a guide card is flagged.
 */
export function planEviction(tenants: Tenant[], cfg: EvictionCfg): EvictionPlan {
  const theta0 = cfg.theta0 ?? 0.35, gamma = cfg.gamma ?? 1.0, tauMs = cfg.tauMs ?? 30 * 60_000, alpha = cfg.alpha ?? 1;
  const beta = cfg.idleOccupancyTarget ?? 0.7, now = cfg.now ?? Date.now();
  const budgetTokens = Math.max(0, cfg.window - cfg.reserve - cfg.margin);
  const usedTokens = cfg.usedTokens ?? (cfg.systemTokens ?? 0) + (cfg.toolTokens ?? 0) + tenants.reduce((s, t) => s + t.tokens, 0);
  const pressure = budgetTokens > 0 ? usedTokens / budgetTokens : Infinity;
  const quotaTokens = Math.max(0, cfg.idle ? usedTokens - beta * budgetTokens : usedTokens - budgetTokens);
  const theta = theta0 * (1 + gamma * pressure * pressure);

  const value = new Map(tenants.map((t) => [t.id, leaseValue(t, now, tauMs, alpha)]));
  const density = (t: Tenant) => (value.get(t.id) ?? 0) / Math.max(1, t.tokens);
  const eligible = tenants.filter((t) =>
    !t.protected && (t.certified || t.kind === "thinking") && (value.get(t.id) ?? 0) < theta);
  const sorted = [...eligible].sort((a, b) => density(a) - density(b));

  let freed = 0;
  const evicted: EvictedItem[] = [];
  for (const t of sorted) {
    if (freed >= quotaTokens) break;
    evicted.push({ id: t.id, valueDensity: density(t) });
    freed += t.tokens;
  }

  // Referee.
  const warnings: string[] = [];
  for (const e of evicted) {
    const t = tenants.find((x) => x.id === e.id)!;
    if (t.protected) warnings.push(`protected tenant ${e.id} would be evicted`);
    if (!t.certified && t.kind !== "thinking") warnings.push(`uncertified tenant ${e.id} would be evicted`);
  }
  const retained = tenants.filter((t) => !evicted.some((e) => e.id === t.id)).map((t) => t.id);
  const applied = warnings.length === 0 && freed >= quotaTokens;
  if (!applied) warnings.push(`cannot meet quota ${quotaTokens}; freed ${freed} — left verbatim + warn`);  // honest growth
  const needsGuideCard = !applied && eligible.length > 0 && quotaTokens > 0;

  return {
    mode: "pressure",
    pressure, budgetTokens, usedTokens, quotaTokens,
    evicted: applied ? evicted : [], retained, applied, needsGuideCard, warnings,
  };
}

// ---------------------------------------------------------------------------
// Emergency / overflow fold — a DIFFERENT operator from knowledge compaction
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
//
// The gate above is deliberately conservative: it protects information transfer when
// there is room to think. At the context-window boundary that conservatism is the wrong
// policy — refusing to purge leaves the request growing until the provider truncates it.
// Coding harnesses switch to an aggressive fold there: strip all reasoning, collapse all
// but a tiny tail of tool results, and fold old dialogue text. We still capture every
// tool output verbatim off-wire first, so the aggressive fold remains recoverable even
// though its summary was never validated by the knowledge gate.

export interface EmergencyLevel {
  tailTools: number;
  tailMessages: number;
}

/** Progressive fallback: try the gentlest level that clears the budget, then escalate. */
export const EMERGENCY_LEVELS: readonly EmergencyLevel[] = [
  { tailTools: 2, tailMessages: 8 },
  { tailTools: 1, tailMessages: 4 },
  { tailTools: 0, tailMessages: 2 },
];

export interface EmergencyResult {
  messages: AnyMessage[];
  /** Verbatim text of EVERY tool result seen, keyed by tool call id — nothing is lost. */
  payloads: Record<string, string>;
  ejected: number;
  reasoningStripped: number;
  textFolded: number;
  /** Protected tail results whose oversized body was clipped (full text kept in payloads). */
  trimmed: number;
  bytesRemoved: number;
  level: EmergencyLevel;
}

/**
 * Deterministic facts for an emergency checkpoint — no model call, no alignment gate.
 * These are the "platonic skeleton" of the turn: tool outputs (with ids), user asks,
 * and decisions. They are marked as emergency facts in the store, not knowledge facts.
 */
export function buildEmergencyFacts(messages: AnyMessage[], ts: number): GoldenFact[] {
  const out: GoldenFact[] = [];
  for (const m of messages) {
    const tsM = typeof m.timestamp === "number" ? m.timestamp : ts;
    const texts = textBlocks(m);
    if (m.role === "toolResult") {
      const id = (m as AnyMessage & { toolCallId?: string }).toolCallId ?? "";
      const verbatim = texts.join("\n").trim();
      if (id && verbatim) {
        const excerpt = verbatim.length > 280 ? `${verbatim.slice(0, 277)}…` : verbatim;
        const name = (m as AnyMessage & { toolName?: string }).toolName ?? "tool";
        const text = `${name} #${id.slice(0, 8)} returned: ${excerpt.replace(/\s+/g, " ")}`;
        out.push({ id: makeFactId("evidence", text, [id]), kind: "evidence", stamp: "fact", drawer: deriveDrawer(text), text, refs: [id], source: { toolId: id, msgTs: tsM, emergency: true }, ts: tsM });
      }
      continue;
    }
    if (m.role === "user" || m.role === "assistant") {
      for (const t of texts) {
        const clean = t.trim();
        if (!clean || clean === ".") continue;
        const body = clean.length > 300 ? `${clean.slice(0, 297)}…` : clean;
        const refs = extractRefs(body);
        out.push({
          id: makeFactId(m.role === "user" ? "entity" : "decision", body, refs),
          kind: m.role === "user" ? "entity" : "decision", stamp: "fact", drawer: m.role === "user" ? "who" : deriveDrawer(body),
          text: m.role === "user" ? `User asked: ${body}` : body,
          refs, source: { msgTs: tsM, emergency: true }, ts: tsM,
        });
      }
    }
  }
  return out;
}

/**
 * Aggressive fold for a full context window. Captures every tool output verbatim, strips
 * ALL reasoning, collapses tool results outside the protected tail to recall handles,
 * and folds old user/assistant text. Never deletes a message, so tool-call pairing stays
 * valid. Escalate `levelIndex` (0→2) until the wire estimate clears the budget.
 */
export function emergencyFold(
  messages: AnyMessage[],
  facts: GoldenFact[],
  levelIndex = 0,
  maxTailResultChars = 2000,
  seq = 0,
  emergencyOutputKeep = 2,
  minKeep = 1,
): EmergencyResult {
  const level = EMERGENCY_LEVELS[Math.min(Math.max(0, levelIndex), EMERGENCY_LEVELS.length - 1)];
  const payloads: Record<string, string> = {};
  const toolIdx: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role !== "toolResult") continue;
    toolIdx.push(i);
    const tr = messages[i] as AnyMessage & { toolCallId?: string };
    const id = tr.toolCallId ?? "";
    const verbatim = textBlocks(messages[i]).join("\n").trim();
    if (id && verbatim && !payloads[id]) payloads[id] = verbatim;
  }
  const protectedIds = new Set<string>();
  for (let i = Math.max(0, toolIdx.length - level.tailTools); i < toolIdx.length; i++) {
    const id = (messages[toolIdx[i]] as AnyMessage & { toolCallId?: string }).toolCallId;
    if (id) protectedIds.add(id);
  }
  // The model must always see its OWN freshest tool results — even at the most
  // aggressive level. Folding them is what made the agent blind and sent it into a
  // re-verification spiral. Only oversized bodies are clipped, never replaced wholesale.
  // Emergency OVERRIDES stage-1 retention; it has its own O_em (default 2).
  const alwaysProtected = new Set<string>();
  const keepN = Math.max(emergencyOutputKeep, minKeep);
  for (let i = Math.max(0, toolIdx.length - keepN); i < toolIdx.length; i++) {
    const id = (messages[toolIdx[i]] as AnyMessage & { toolCallId?: string }).toolCallId;
    if (id) alwaysProtected.add(id);
  }
  const protectedIdx = new Set<number>();
  for (let i = Math.max(0, messages.length - level.tailMessages); i < messages.length; i++) protectedIdx.add(i);
  // v0.4 FR-3/protected: the ACTIVE user instruction (most recent user message) is never
  // folded, even at the most aggressive level — folding it makes the user's message empty.
  let activeInstruction = -1;
  for (let i = messages.length - 1; i >= 0; i--) { if (messages[i].role === "user") { activeInstruction = i; break; } }
  // The assistant message immediately before the active instruction holds what the user's
  // short reply (e.g. "yes") answers — conserve it verbatim (non-thinking), too. Otherwise a
  // folded question + a bare "yes" leaves the model guessing. Same for system boundaries.
  let assistantBeforeActive = -1;
  if (activeInstruction >= 0) {
    for (let i = activeInstruction - 1; i >= 0; i--) { if (messages[i].role === "assistant") { assistantBeforeActive = i; break; } }
  }
  // Original v0.2 invariant: USER messages are conserved; only their ordering with system
  // messages shifts. Emergency strips reasoning + collapses tool output, never user text.

  const isReasoning = (b: unknown): boolean => {
    const t = (b as { type?: string } | null)?.type;
    return t === "thinking" || t === "reasoning" || t === "redacted_thinking";
  };

  let ejected = 0, reasoningStripped = 0, textFolded = 0, trimmed = 0, bytesRemoved = 0, changed = false;
  const out = messages.map((m, i) => {
    if (m.role === "toolResult") {
      const tr = m as AnyMessage & { toolCallId?: string; toolName?: string; content?: unknown[] };
      const id = tr.toolCallId ?? "";
      // A recall the model explicitly asked for must be delivered intact, however large.
      if (tr.toolName === "golden_recall") return m;
      if (alwaysProtected.has(id) || (level.tailTools > 0 && (protectedIdx.has(i) || protectedIds.has(id)))) {
        const verbatim = payloads[id] ?? "";
        if (verbatim.length <= maxTailResultChars) return m;
        // A single 50k-char tool result can fill the window by itself. Keep a head/tail
        // excerpt plus a recall pointer; the complete text is already in `payloads`.
        const half = Math.max(0, Math.floor((maxTailResultChars - 96) / 2));
        const clipped = `${verbatim.slice(0, half)}\n…[${verbatim.length - 2 * half} chars elided; golden_recall('${id.slice(0, 8)}')]…\n${verbatim.slice(-half)}`;
        const imgs = (Array.isArray(tr.content) ? tr.content : []).filter((c) => c && (c as { type?: string }).type === "image");
        bytesRemoved += Math.max(0, verbatim.length - clipped.length);
        trimmed += 1; changed = true;
        return { ...m, content: [{ type: "text", text: clipped }, ...imgs] } as AnyMessage;
      }
      const imgs = (Array.isArray(tr.content) ? tr.content : []).filter((c) => c && (c as { type?: string }).type === "image");
      bytesRemoved += verbatimBytes(m);
      changed = true; ejected += 1;
      const handle = formatRecallHandle(tr.toolName ?? "tool", id || "unknown", facts, seq, verbatimBytes(m));
      return { ...m, content: [{ type: "text", text: handle }, ...imgs] } as AnyMessage;
    }
    if (m.role === "user" && i === activeInstruction) return m; // keep the current task verbatim

    if (m.role === "assistant" || m.role === "user") {
      const arr = Array.isArray(m.content) ? m.content : [];
      const keptReasoning = arr.filter((b) => !isReasoning(b));
      if (keptReasoning.length !== arr.length) {
        reasoningStripped += 1;
        bytesRemoved += arr.length - keptReasoning.length;
        changed = true;
      }
      let blocks = keptReasoning;
      // Conserve USER messages and non-thinking USER-FACING assistant text; only strip
      // reasoning + collapse tool output. Fold assistant text ONLY outside every protected
      // slot AND not the turn answering the active instruction. (Regression fix.)
      const isActive = i === activeInstruction;
      const isAnswer = i === assistantBeforeActive;
      if (m.role === "assistant" && !protectedIdx.has(i) && !isAnswer && !isActive && keptReasoning.some((b) => (b as { type?: string })?.type === "text")) {
        blocks = keptReasoning.filter((b) => (b as { type?: string })?.type !== "text");
        blocks = [{ type: "text", text: `[golden] ${m.role} text folded (emergency)` }, ...blocks];
        bytesRemoved += verbatimBytes(m);
        textFolded += 1;
        changed = true;
      }
      if (blocks === arr) return m;
      return { ...m, content: blocks } as AnyMessage;
    }
    return m;
  });

  return { messages: changed ? out : messages, payloads, ejected, reasoningStripped, textFolded, trimmed, bytesRemoved, level };
}
