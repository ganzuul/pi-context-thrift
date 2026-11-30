/**
 * platonic-core.ts — pure, pi-independent core for the platonic-representation rewrite.
 *
 * Formal grounding: Huh et al., "The Platonic Representation Hypothesis" (arXiv:2405.07987v5).
 *
 * The writer model (before compaction) and the reader model (after compaction) are two
 * "modalities" observing the same underlying task reality Z. What must survive is not the
 * literal transcript but the RELATIONAL STRUCTURE of Z: which evidence supports which
 * decision, which paths belong to which claim, which questions are still open.
 *
 * Following the paper:
 *   - a representation f induces a kernel K(a,b) = <f(a),f(b)>; we use a deterministic
 *     lexical + shared-reference kernel (no extra model calls, works on qwen27b).
 *   - alignment is measured by mutual k-nearest-neighbour overlap over PAIRED observations
 *     (paper Eq. 11): the transcript's tool-output facts (X) and the summary's facts (Y).
 *   - §6: alignment is capped by the mutual information between the two projections when
 *     a projection is lossy. Therefore compaction is a GATE, not a blind rewrite: if the
 *     transported summary does not preserve the kernel structure, nothing is purged.
 *   - §3/§5 (task generality + caption density): facts are dense, absolute, self-contained,
 *     and optimized for many future tasks rather than for reproducing the last turn.
 *
 * Everything here is pure: no fs, no pi, no network. Tests run it with jiti.
 */

import type { AnyMessage } from "./golden-core";

// ---------------------------------------------------------------------------
// Facts — the datapoints of the task reality Z
// ---------------------------------------------------------------------------

/** Provenance / value class (v0.4 separates this from `stamp`). */
export type FactKind = "evidence" | "decision" | "entity" | "chatter";

/** Epistemic stamp, model-emitted, rendered verbatim (v0.4). */
export type Stamp = "fact" | "open" | "conflict" | "superseded";

/** Filing drawer, derived in code (v0.4). */
export type Drawer = "who" | "what" | "when";

export const FACT_KINDS: readonly FactKind[] = ["evidence", "decision", "entity", "chatter"];
export type DeletionReason =
  "transported" | "consumed" | "superseded" | "digested" | "emergency" | "uncertified" | "archived";

export const STAMPS: readonly Stamp[] = ["fact", "open", "conflict", "superseded"];

/** A single durable claim in the platonic task model. */
export interface GoldenFact {
  /** Canonical, stable id: short hash of (kind + normalized text). */
  id: string;
  kind: FactKind;
  /** v0.4 epistemic stamp (model-emitted, rendered verbatim). */
  stamp?: Stamp;
  /** v0.4 filing drawer (code-derived). */
  drawer?: Drawer;
  /** Dense, absolute, self-contained statement. Never "the above"/"this turn". */
  text: string;
  /** Common coordinate system across views: tool ids, paths, other fact ids. */
  refs: string[];
  source?: { toolId?: string; msgTs?: number; seq?: number; emergency?: boolean; memory?: boolean; subagent?: string };
  /** v0.4+ why this tenant was removed (handle + audit). */
  deletionReason?: DeletionReason;
  /** v0.4+ id of the replacement fact when superseded. */
  supersededBy?: string;
  /** v4 low-priority note-to-self (deviations/assumptions); rendered separately, dropped first. */
  priority?: "low";
  ts: number;
}

export interface PlatonicConfig {
  /** k in mutual k-NN alignment (paper Eq. 11). */
  alignmentK: number;
  /** Minimum alignment score for a compaction to be allowed to purge. */
  minAlignment: number;
  /** v0.4 signal-above-null: score − nullScore must clear this margin (§5.5). */
  minAlignmentMargin: number;
  /** Soft cap on rendered fact lines (oldest facts fold into a digest). */
  maxFactLines: number;
  /** A summary line longer than this is treated as transcript replay, not dense fact. */
  maxFactLineChars: number;
  /** Refs rendered per normal fact line; hidden refs cannot certify eviction. */
  maxFactRefs: number;
  /** Refs rendered on the digest line; hidden refs cannot certify eviction. */
  maxDigestRefs: number;
  /** Even a protected tail result is truncated to this many chars in an emergency. */
  emergencyTailResultChars: number;
  /** Safety multiplier on the chars/4 estimate: code on llama.cpp counts ~2.5–3 chars/token. */
  emergencyEstimateSafety: number;
  /** Minimum gap between model-triggered golden_compact calls (ms). */
  compactCooldownMs: number;
  /** Minimum gap between emergency folds (ms) — emergency is one-shot, not per-turn. */
  emergencyCooldownMs: number;
  /** v4 fixed-buffer: tokens reserved as the compaction working buffer (efficient = window − this). */
  workingBufferTokens: number;
  /** v4 fixed-buffer: tokens-left floor; used > window − this ⇒ EMERGENCY. */
  emergencyFloorTokens: number;
  /** staged retention (v0.4+). */ recentThinkingKeep: number; recentOutputKeep: number; emergencyOutputKeep: number; memoryKeep: number;
  /** v4 low-priority notes kept at the end of the render (newest first). */
  noteKeep: number;
  /** v0.4 eviction planner; `off` keeps v0.3 fixed-band behavior. */
  evictionMode: EvictionMode;
  /** v0.4 θ₀ in θ(p)=θ₀(1+γp²). */
  minLeaseValue: number;
  /** v0.4 γ curvature. */
  valueGamma: number;
  /** v0.4 β idle target occupancy. */
  idleOccupancyTarget: number;
}

export const DEFAULT_PLATONIC_CONFIG: PlatonicConfig = {
  alignmentK: 3,
  minAlignment: 0.5,
  minAlignmentMargin: 0.15,
  maxFactLines: 60,
  maxFactLineChars: 300,
  maxFactRefs: 6,
  maxDigestRefs: 6,
  emergencyTailResultChars: 2000,
  emergencyEstimateSafety: 2.5,
  compactCooldownMs: 15000,
  emergencyCooldownMs: 60000,
  workingBufferTokens: 16000,
  emergencyFloorTokens: 4000,
  recentThinkingKeep: 2, recentOutputKeep: 1, emergencyOutputKeep: 2, memoryKeep: 20,
  noteKeep: 8,
  evictionMode: "pressure",
  minLeaseValue: 0.35,
  valueGamma: 1.0,
  idleOccupancyTarget: 0.7,
};

function num(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

export function parsePlatonicConfig(raw: unknown): PlatonicConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    alignmentK: Math.max(1, Math.floor(num(o.alignmentK, DEFAULT_PLATONIC_CONFIG.alignmentK))),
    minAlignment: Math.min(1, Math.max(0, num(o.minAlignment, DEFAULT_PLATONIC_CONFIG.minAlignment))),
    minAlignmentMargin: Math.min(1, Math.max(0, num(o.minAlignmentMargin, DEFAULT_PLATONIC_CONFIG.minAlignmentMargin))),
    maxFactLines: Math.max(2, Math.floor(num(o.maxFactLines, DEFAULT_PLATONIC_CONFIG.maxFactLines))),
    maxFactLineChars: Math.max(120, Math.floor(num(o.maxFactLineChars, DEFAULT_PLATONIC_CONFIG.maxFactLineChars))),
    maxFactRefs: Math.max(1, Math.floor(num(o.maxFactRefs, DEFAULT_PLATONIC_CONFIG.maxFactRefs))),
    maxDigestRefs: Math.max(1, Math.floor(num(o.maxDigestRefs, DEFAULT_PLATONIC_CONFIG.maxDigestRefs))),
    emergencyTailResultChars: Math.max(400, Math.floor(num(o.emergencyTailResultChars, DEFAULT_PLATONIC_CONFIG.emergencyTailResultChars))),
    emergencyEstimateSafety: Math.min(4, Math.max(1, num(o.emergencyEstimateSafety, DEFAULT_PLATONIC_CONFIG.emergencyEstimateSafety))),
    compactCooldownMs: Math.max(0, Math.floor(num(o.compactCooldownMs, DEFAULT_PLATONIC_CONFIG.compactCooldownMs))),
    emergencyCooldownMs: Math.max(0, Math.floor(num(o.emergencyCooldownMs, DEFAULT_PLATONIC_CONFIG.emergencyCooldownMs))),
    workingBufferTokens: Math.max(0, Math.floor(num(o.workingBufferTokens, DEFAULT_PLATONIC_CONFIG.workingBufferTokens))),
    emergencyFloorTokens: Math.max(0, Math.floor(num(o.emergencyFloorTokens, DEFAULT_PLATONIC_CONFIG.emergencyFloorTokens))),
    recentThinkingKeep: Math.max(0, Math.floor(num(o.recentThinkingKeep, DEFAULT_PLATONIC_CONFIG.recentThinkingKeep))),
    recentOutputKeep: Math.max(0, Math.floor(num(o.recentOutputKeep, DEFAULT_PLATONIC_CONFIG.recentOutputKeep))),
    emergencyOutputKeep: Math.max(1, Math.floor(num(o.emergencyOutputKeep, DEFAULT_PLATONIC_CONFIG.emergencyOutputKeep))),
    memoryKeep: Math.max(1, Math.floor(num(o.memoryKeep, DEFAULT_PLATONIC_CONFIG.memoryKeep))),
    noteKeep: Math.max(0, Math.floor(num(o.noteKeep, DEFAULT_PLATONIC_CONFIG.noteKeep))),
    evictionMode: o.evictionMode === "off" ? "off" : "pressure",
    minLeaseValue: num(o.minLeaseValue, DEFAULT_PLATONIC_CONFIG.minLeaseValue),
    valueGamma: num(o.valueGamma, DEFAULT_PLATONIC_CONFIG.valueGamma),
    idleOccupancyTarget: num(o.idleOccupancyTarget, DEFAULT_PLATONIC_CONFIG.idleOccupancyTarget),
  };
}

// ---------------------------------------------------------------------------
// Deterministic kernel (the paper's <f(a),f(b)>)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "is", "are", "was", "were", "be", "been",
  "to", "of", "in", "on", "at", "for", "from", "by", "with", "as", "it", "this",
  "that", "these", "those", "we", "i", "you", "they", "he", "she", "not", "no",
  "if", "then", "so", "do", "does", "did", "have", "has", "had", "can", "could",
  "should", "would", "will", "shall", "may", "might", "must", "about", "into",
  "over", "under", "out", "up", "down", "more", "most", "less", "than",
]);

/** Token set with light normalization; ids/paths are kept as first-class tokens. */
export function tokenSet(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of String(text ?? "").toLowerCase().match(/[a-z0-9_./:\\-]+/g) ?? []) {
    const t = raw.replace(/^[-.:/\\]+|[-.:/\\]+$/g, "");
    if (t.length > 1 && !STOPWORDS.has(t)) out.add(t);
  }
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

function refOverlap(a: GoldenFact, b: GoldenFact): number {
  if (!a.refs.length || !b.refs.length) return 0;
  const as = new Set(a.refs);
  let inter = 0;
  for (const r of b.refs) if (as.has(r)) inter += 1;
  return inter / Math.min(a.refs.length, b.refs.length);
}

const COMPLEMENTARY: Record<FactKind, FactKind[]> = {
  decision: ["evidence", "entity"],
  evidence: ["decision", "entity"],
  entity: ["decision", "evidence"],
  chatter: [],
};

function kindAffinity(a: FactKind, b: FactKind): number {
  if (a === b) return 1;
  return COMPLEMENTARY[a]?.includes(b) ? 0.5 : 0;
}

/**
 * Kernel K(a,b) in [0,1]: token similarity + shared-coordinate (ref) overlap +
 * structural affinity. Symmetric; only the induced ordering matters for k-NN.
 */
export function factKernel(a: GoldenFact, b: GoldenFact): number {
  if (a.id === b.id) return 1;
  const lex = jaccard(tokenSet(a.text), tokenSet(b.text));
  const ref = refOverlap(a, b);
  const aff = kindAffinity(a.kind, b.kind);
  return 0.6 * lex + 0.3 * ref + 0.1 * aff;
}

// ---------------------------------------------------------------------------
// Alignment — paper Eq. 11 (mutual k-NN over paired observations)
// ---------------------------------------------------------------------------

function nearest(facts: GoldenFact[], query: GoldenFact, k: number): GoldenFact[] {
  // The query is its own nearest neighbour in any view (paper: a point and its paired
  // observation are the same datapoint). Including it keeps m_NN defined for small
  // batches — which is the common case for a single compacted turn.
  const others = facts
    .filter((f) => f.id !== query.id)
    .map((f) => ({ f, k: factKernel(query, f) }))
    .sort((x, y) => y.k - x.k)
    .slice(0, Math.max(0, k - 1))
    .map((x) => x.f);
  return [query, ...others];
}

/** Two facts are the same datapoint observed in different views if they share a coordinate. */
function sameDatapoint(a: GoldenFact, b: GoldenFact): boolean {
  if (a.id === b.id) return true;
  if (!a.refs.length || !b.refs.length) return false;
  const as = new Set(a.refs);
  return b.refs.some((r) => as.has(r));
}

export interface AlignmentResult {
  /** Mean mutual-kNN overlap over paired facts (paper m_NN, Eq. 11). */
  score: number;
  paired: number;
  totalSource: number;
  perFact: { id: string; score: number }[];
  /** Chance baseline (§5.5); undefined when no unpaired candidates. */
  nullScore?: number;
}

/**
 * m_NN(X,Y) = (1/|X|) Σ_i (1/k)|S_X(x_i) ∩ S_Y(y_i)|
 * where x_i ∈ X (transcript view), y_i ∈ Y (summary view) is the paired observation
 * and S_* returns the k nearest-neighbour ids in that view. Neighbour identity is
 * resolved through shared refs (tool ids / paths), the common coordinate system.
 */
export function mutualKnNAlignment(X: GoldenFact[], Y: GoldenFact[], k: number): AlignmentResult {
  if (X.length === 0) return { score: 0, paired: 0, totalSource: 0, perFact: [] };
  const perFact: { id: string; score: number }[] = [];
  let paired = 0;
  for (const x of X) {
    const y = Y.find((cand) => sameDatapoint(x, cand));
    if (!y) { perFact.push({ id: x.id, score: 0 }); continue; }
    paired += 1;
    const sx = nearest(X, x, k);
    const sy = nearest(Y, y, k);
    let overlap = 0;
    for (const a of sx) if (sy.some((b) => sameDatapoint(a, b))) overlap += 1;
    perFact.push({ id: x.id, score: overlap / Math.min(k, Math.max(1, sx.length)) });
  }
  const score = perFact.reduce((s, p) => s + p.score, 0) / X.length;
  return { score, paired, totalSource: X.length, perFact, nullScore: nullAlignmentScore(X, Y) };
}

/**
 * Null alignment baseline (paper-style chance level, spec §5.5): mean `factKernel` between
 * each X evidence fact and every Y fact that is NOT its paired observation (no shared ref).
 * `undefined` when one Y fact or no unpaired candidates exist → absolute floor alone applies.
 */
export function nullAlignmentScore(X: GoldenFact[], Y: GoldenFact[]): number | undefined {
  if (X.length === 0 || Y.length === 0) return undefined;
  const vals: number[] = [];
  for (const x of X) {
    const unpaired = Y.filter((y) => !sameDatapoint(x, y));
    if (unpaired.length === 0) continue;                 // no unpaired candidates for this x
    for (const y of unpaired) vals.push(factKernel(x, y));
  }
  if (vals.length === 0) return undefined;               // one Y fact, or all paired → no baseline
  return vals.reduce((s, v) => s + v, 0) / vals.length;
}

// ---------------------------------------------------------------------------
// Extraction — transcript view X and summary view Y
// ---------------------------------------------------------------------------

function shortHash(s: string): string {
  // FNV-1a — deterministic across runtimes, no node:crypto dependency in the core.
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).slice(0, 8);
}

export function makeFactId(kind: FactKind, text: string, refs: string[] = []): string {
  return `F${shortHash(`${kind}\u0000${text.trim()}\u0000${[...refs].sort().join(",")}`)}`;
}

/** Extract refs (tool ids and absolute paths) from arbitrary text. */
export function extractRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const m of String(text ?? "").match(/(?:[A-Za-z0-9_-]{2,}\/)+[A-Za-z0-9_.\/-]+|\/[A-Za-z0-9_.\/-]+/g) ?? []) {
    refs.add(m.replace(/[),.;:]+$/, ""));
  }
  for (const m of String(text ?? "").match(/#[A-Za-z0-9_-]{1,}|\b(call|tool|req)[A-Za-z0-9_-]{2,}\b/g) ?? []) {
    refs.add(m.startsWith("#") ? m.slice(1) : m);
  }
  return [...refs].slice(0, 12);
}

export interface Extracted {
  facts: GoldenFact[];
  payloads: Record<string, string>;
  toolIds: string[];
  userTexts: string[];
  replyTexts: string[];
}

function textBlocks(m: AnyMessage): string[] {
  const arr = Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]) : [];
  return arr.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
}

function toolCallIds(m: AnyMessage): string[] {
  const arr = Array.isArray(m.content) ? (m.content as { type?: string; id?: string }[]) : [];
  return arr.filter((b) => b && (b.type === "toolCall" || b.type === "tool_call") && typeof b.id === "string").map((b) => b.id as string);
}

function tsOf(m: AnyMessage, fallback: number): number {
  return typeof m.timestamp === "number" ? m.timestamp : fallback;
}

/**
 * Build the TRANSCRIPT view X: one evidence fact per tool result (with the verbatim
 * output stored off-wire in `payloads`), one entity fact per user ask, one decision
 * fact per assistant text, plus tool-call entities for calls whose result is absent.
 */
export function extractTranscriptFacts(messages: AnyMessage[], baseTs = 0): Extracted {
  const facts: GoldenFact[] = [];
  const payloads: Record<string, string> = {};
  const toolIds: string[] = [];
  const userTexts: string[] = [];
  const replyTexts: string[] = [];
  let carry = baseTs;

  for (const m of messages) {
    const ts = tsOf(m, carry);
    if (typeof m.timestamp === "number") carry = ts;
    const texts = textBlocks(m);

    if (m.role === "toolResult") {
      const tr = m as AnyMessage & { toolCallId?: string; toolName?: string };
      const id = typeof tr.toolCallId === "string" ? tr.toolCallId : "";
      if (id) toolIds.push(id);
      const verbatim = texts.join("\n").trim();
      if (id && verbatim) payloads[id] = verbatim;
      if (id && verbatim) {
        const name = typeof tr.toolName === "string" ? tr.toolName : "tool";
        const excerpt = verbatim.length > 280 ? `${verbatim.slice(0, 277)}…` : verbatim;
        const text = `${name} #${id.slice(0, 8)} returned: ${excerpt.replace(/\s+/g, " ")}`;
        facts.push({
          id: makeFactId("evidence", text, [id]),
          kind: "evidence",
          stamp: "fact",
          drawer: deriveDrawer(text),
          text,
          refs: [id],
          source: { toolId: id, msgTs: ts },
          ts,
        });
      }
      continue;
    }

    if (m.role === "user") {
      for (const t of texts) {
        const clean = t.trim();
        if (!clean || clean === ".") continue; // nudges are noise, not facts (§3 task generality)
        userTexts.push(clean);
        const refs = extractRefs(clean);
        facts.push({
          id: makeFactId("entity", clean, refs),
          kind: "entity",
          stamp: "fact",
          drawer: "who",
          text: `User asked: ${clean.length > 300 ? `${clean.slice(0, 297)}…` : clean}`,
          refs,
          source: { msgTs: ts },
          ts,
        });
      }
      continue;
    }

    if (m.role === "assistant") {
      for (const t of texts) {
        const clean = t.trim();
        if (!clean) continue;
        replyTexts.push(clean);
        const refs = extractRefs(clean);
        facts.push({
          id: makeFactId("decision", clean, refs),
          kind: "decision",
          stamp: "fact",
          drawer: deriveDrawer(clean),
          text: clean.length > 300 ? `${clean.slice(0, 297)}…` : clean,
          refs,
          source: { msgTs: ts },
          ts,
        });
      }
      for (const id of toolCallIds(m)) {
        if (toolIds.includes(id)) continue;
        const refs = [id];
        facts.push({
          id: makeFactId("entity", `tool call ${id}`, refs),
          kind: "entity",
          stamp: "fact",
          drawer: "who",
          text: `Tool call ${id.slice(0, 8)} issued.`,
          refs,
          source: { toolId: id, msgTs: ts },
          ts,
        });
      }
    }
  }
  return { facts, payloads, toolIds, userTexts, replyTexts };
}

// stamp → provenance kind + epistemic stamp. `[fact]` is rendered verbatim; kind set in code.
const TAG_TO_STAMP_KIND: Record<string, { stamp: Stamp; kind: FactKind }> = {
  fact: { stamp: "fact", kind: "decision" },
  open: { stamp: "open", kind: "decision" },
  conflict: { stamp: "conflict", kind: "decision" },
  superseded: { stamp: "superseded", kind: "decision" },
  entity: { stamp: "fact", kind: "entity" },
  evidence: { stamp: "fact", kind: "evidence" },
};

const ORDERING_RE = /\b(before|after|deadline|due|then|next|previously|earlier|later|on or before|by\s+\d{4})\b/i;
const ISO_DATE_RE = /\b\d{4}-\d{2}-\d{2}\b/;
const MONTH_RE = /\b(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(t|tember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i;
const WHO_RE = /\b(user|assistant|agent|bot|model|you|person|people|named|@[a-z0-9_-]+)\b/i;

/** Deterministic drawer derivation (v0.4 FR-6). Tie-break order: WHO → WHEN → WHAT. `refs` recorded separately. */
export function deriveDrawer(text: string): Drawer {
  if (WHO_RE.test(text)) return "who";
  if (ORDERING_RE.test(text) || ISO_DATE_RE.test(text) || MONTH_RE.test(text)) return "when";
  return "what";
}

/**
 * Build the SUMMARY view Y from the model's tagged evidence lines. A line must carry
 * an explicit tag and be dense/self-contained; transcript replay is rejected.
 */
export function parseSummaryFacts(text: string, ts: number): ValidationResult {
  const facts: GoldenFact[] = [];
  const problems: string[] = [];
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const m = /^\[(fact|open|conflict|superseded|entity|evidence)\]\s*(.+)$/i.exec(line);
    if (!m) { problems.push(`untagged line: ${line.slice(0, 60)}`); continue; }
    const { stamp, kind } = TAG_TO_STAMP_KIND[m[1].toLowerCase()];
    const body = m[2].trim();
    if (body.length < 12) { problems.push(`too-short line: ${body}`); continue; }
    if (/\b(the above|the user above|this turn|the plan|the evidence above|as discussed)\b/i.test(body)) {
      problems.push(`non-self-contained line: ${body.slice(0, 60)}`);
      continue;
    }
    const refs = extractRefs(body);
    facts.push({
      id: makeFactId(kind, body, refs),
      kind,
      stamp,                       // v0.4: epistemic stamp rendered verbatim; `[fact]` NOT rewritten
      drawer: deriveDrawer(body),  // v0.4: WHO → WHEN → WHAT, code-derived
      text: body,
      refs,
      source: { msgTs: ts },
      ts,
    });
  }
  return {
    ok: facts.length > 0 && problems.length === 0,
    reason: problems.length ? problems.join("; ").slice(0, 400) : facts.length ? undefined : "empty summary",
    facts,
  };
}

export interface ValidationResult {
  ok: boolean;
  reason?: string;
  facts: GoldenFact[];
}

/** Gate input: summary validity + information transport + alignment. */
export interface GateInput {
  transcript: Extracted;
  summary: ValidationResult;
  cfg: PlatonicConfig;
}

export interface GateResult {
  allow: boolean;
  alignment: AlignmentResult;
  reasons: string[];
  /** v0.4 FR-1 reported metric (not gated). */
  citedToolIds: string[];
  uncitedToolIds: string[];
  influenceFraction: number;
  /** v0.4 FR-3 certified tenants. */
  certifiedToolIds: string[];
}

/**
 * The compaction gate. Purge is permitted only when:
 *   1. the summary is a valid, dense, tagged set of facts (non-empty), AND
 *   2. every tool result has a verbatim payload stored off-wire (§6 lossless projection), AND
 *   3. mutual-kNN alignment between transcript view X and summary view Y clears the floor.
 * This is the convergence condition: information is transported before it is evicted.
 */
export function compactionGate(input: GateInput): GateResult {
  const reasons: string[] = [];
  if (!input.summary.ok) reasons.push(`summary invalid: ${input.summary.reason ?? "unknown"}`);

  const missing = input.transcript.toolIds.filter((id) => !input.transcript.payloads[id]);
  if (missing.length) reasons.push(`verbatim payload missing for ${missing.length} tool result(s): ${missing.slice(0, 3).join(",")}`);

  // Paired observations (paper Fig. 1): X = the empirical evidence that MUST be
  // transported (tool outputs, identified by tool id); Y = the summary's facts about it.
  // User asks / final replies need not be restated verbatim — they are chatter relative
  // to the evidence channel, and counting them as unpaired would penalise a good summary.
  const X = input.transcript.facts.filter((f) => f.kind === "evidence" && f.refs.length > 0);
  const alignment = X.length
    ? mutualKnNAlignment(X, input.summary.facts, input.cfg.alignmentK)
    : { score: 1, paired: 0, totalSource: 0, perFact: [] as { id: string; score: number }[] };
  if (X.length > 0 && alignment.paired === 0) reasons.push("no paired facts between transcript and summary (alignment undefined)");
  else if (alignment.score < input.cfg.minAlignment) {
    reasons.push(`alignment ${alignment.score.toFixed(2)} < ${input.cfg.minAlignment.toFixed(2)}`);
  }
  // v0.4 FR-5 signal-above-null: a high absolute score isn't enough if it's no above chance.
  if (X.length > 0 && alignment.nullScore !== undefined &&
      alignment.score - alignment.nullScore < input.cfg.minAlignmentMargin) {
    reasons.push(`score−null ${(alignment.score - alignment.nullScore).toFixed(2)} < margin ${input.cfg.minAlignmentMargin.toFixed(2)}`);
  }

  // Entity-only turns have no tool evidence; a tagged decision fact is enough.
  const noEvidence = input.transcript.toolIds.length === 0;
  if (noEvidence && !input.summary.ok) reasons.push("no evidence and no valid summary");

  // v0.4 FR-1/FR-3 influence + certification.
  const cited = citedToolIds(input.transcript, input.summary);
  const payloadPresent = (id: string) => !!input.transcript.payloads[id];
  const certifiedToolIds = [...cited.cited].filter((id) => payloadPresent(id)); // certified ⇒ payloadPresent
  return {
    allow: reasons.length === 0, alignment, reasons,
    citedToolIds: [...cited.cited],
    uncitedToolIds: [...cited.uncited],
    influenceFraction: input.transcript.toolIds.length
      ? cited.cited.size / input.transcript.toolIds.length : 0,
    certifiedToolIds,
  };
}

/**
 * v0.4 FR-1/FR-3. `citingFacts = summary.facts ∪ transcript.facts.filter(kind∈{decision,entity})`.
 * A tool id is cited iff some citing fact `refs` it. **Self-certification blocked**: a fact
 * whose ONLY ref is its own `source.toolId` can't certify that id. `[open]` with an id counts.
 * (certified ⇒ verbatim payload present is applied by the caller.)
 */
export function citedToolIds(
  transcript: Extracted,
  summary: ValidationResult,
): { cited: Set<string>; uncited: Set<string> } {
  const citing = [
    ...summary.facts,
    ...transcript.facts.filter((f) => f.kind === "decision" || f.kind === "entity"),
  ];
  const ids = transcript.toolIds.length ? transcript.toolIds : [...transcript.payloads ? Object.keys(transcript.payloads) : []];
  const cited = new Set<string>(), uncited = new Set<string>();
  for (const id of ids) {
    const refs = citing.some((f) => f.refs.includes(id));
    const selfOnly = citing.some((f) => f.source?.toolId === id && f.refs.length === 1);
    (refs && !selfOnly ? cited : uncited).add(id);
  }
  return { cited, uncited };
}

/** v0.4 FR-3 reconciliation: is `id` certified (rendered card + off-wire payload, no self-only)?
 *  When `visibleRefs` is supplied, only refs actually visible on the wire can certify. */
export function isCertified(
  id: string,
  facts: GoldenFact[],
  payloads: Record<string, string>,
  visibleRefs?: ReadonlySet<string>,
): boolean {
  if (!payloads[id]) return false;
  if (visibleRefs && !visibleRefs.has(id)) return false;
  return facts.some((f) => f.refs.includes(id)) && !facts.some((f) => f.source?.toolId === id && f.refs.length === 1);
}

// ---------------------------------------------------------------------------
// Rendering — the platonic world model injected as the <golden> section
// ---------------------------------------------------------------------------

export interface PlatonicEntryLike {
  seq: number;
  kind: string;
  text?: string;
  coveredTs?: number;
  keepTs?: number;
  facts?: GoldenFact[];
  payloads?: Record<string, string>;
  gate?: { allow: boolean; score: number; k: number; [k: string]: unknown };
}

const PREAMBLE =
  "Notes from earlier work. Each line is a fact, an open item, a conflict, or a superseded item, filed under WHO, WHAT, or WHEN.\n" +
  "A \"[golden] ... golden_recall('id')\" handle is an out-guide: the full result is stored — call golden_recall('id') when you need it.\n";

const PROBLEM_SOLVING =
  "<problem-solving>\n" +
  "Chunk the work: break the task into independently checkable steps; you do not need everything in context before starting. " +
  "Research then produce a concrete artifact; do not re-verify facts already marked in <golden>. " +
  "TURN-FINISHING RULE: end a turn with exactly one of (a) a user-facing answer or produced artifact, (b) a single tool call, or (c) a golden_* call. " +
  "Name the deliverable and definition of done. Producing output beats another re-verification. " +
  "<context-status>, <golden>, <problem-solving>, <loop_break/> and the loop-catch hook are NOT outputs and never finish a turn. " +
  "If you are repeating without progress, produce output or emit `<loop_break/>` once; the hook reinforces it. " +
  "LOW-PRIORITY NOTES: record deviations, assumptions, and caveats (e.g. \"col validated as integer ≥0, not positive\") with golden_note — they carry forward at low priority, never as durable facts. " +
  "If the task is not done, consolidate pinned memories: merge duplicates, drop stale/process-state, keep only durable facts. " +
"OFF-RAMP (finish a phase / the operation): when a phase is complete, call golden_task_end(status=done, text=<one gated card>) — do not keep re-verifying. " +
"When the whole operation is done, call golden_task_end(status=done) with a final card and stop; a phase is done when its deliverable exists and its checks pass.\n" +
"TASK-FINISHING: end a task with one gated coherent card; task context is staged out; only pinned + the card + a deletion reason carry forward. " +
"DEAD-ENDS: a [conflict]/[superseded]/[open] or failed attempt is a recorded card with a reason — do not silently return to it; recall it instead.\n" +
  "</problem-solving>";

const CHECKLIST =
  "<off-ramp-checklist>\n" +
  "Phase done when: deliverable exists AND its checks pass (typecheck/tests/smoke). Then: golden_task_end(status=done, text=<card>).\n" +
  "Operation done when: all phases done AND final verification passes. Then: golden_task_end(status=done) with a final card; stop.\n" +
  "Do not re-verify a settled fact; recall it. Do not re-read a removed source; golden_recall it.\n" +
  "</off-ramp-checklist>";
const STATIC = PREAMBLE + "\n\n" + PROBLEM_SOLVING + "\n\n" + CHECKLIST + "\n";

/** Fold the oldest facts into one dense digest fact (never lose their coordinates). */
export function digestFacts(facts: GoldenFact[], ts: number): GoldenFact {
  const refs = [...new Set(facts.flatMap((f) => f.refs))];  // v0.4: retain ALL refs, no cap
  const lines = facts.slice(0, 60).map((f) => `${f.kind}:${f.text.slice(0, 160)}`);
  const text = `Settled earlier work (${facts.length} facts): ${lines.join(" | ").slice(0, 1200)}`;
  return { id: makeFactId("decision", text, refs), kind: "decision", stamp: "fact", drawer: "what", text, refs, ts };
}

/** Render label: kind, plus stamp + drawer when present. `[kind]` when bare (back-compat). */
function factLabel(f: GoldenFact): string {
  const parts: string[] = [f.kind];
  if (f.stamp) parts.push(f.stamp);
  if (f.drawer) parts.push(f.drawer.toUpperCase());
  return parts.join("·");
}

/**
 * WP0: one render pass, with enough provenance to attribute cache hits/misses to the
 * exact bytes and fact set that were sent. `text` is byte-identical to the historic
 * `renderPlatonic` output; the metadata is additive and does not affect the wire.
 */
export interface RenderView {
  text: string;
  bytes: number;
  /** durable facts rendered as normal fact lines. */
  renderedIds: string[];
  /** facts whose text was folded into the digest (current renderer's input set). */
  digestIds: string[];
  /** low-priority notes rendered in the note block. */
  noteIds: string[];
  /** emergency tool-output facts represented by the single pointer line. */
  rawIds: string[];
  /** facts not rendered, digested, noted, or pointer-covered. */
  droppedIds: string[];
  /** refs actually visible in rendered fact/digest lines; the only refs that certify. */
  visibleRefs: string[];
  renderHash: string;
}

function renderHash(text: string): string {
  // Short content-addressed key for the sidecar; not a security boundary.
  let h1 = 0x811c9dc5, h2 = 0x1000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function renderPlatonicView(facts: GoldenFact[], cfg: PlatonicConfig): RenderView {
  if (facts.length === 0) {
    return { text: "", bytes: 0, renderedIds: [], digestIds: [], noteIds: [], rawIds: [], droppedIds: [], visibleRefs: [], renderHash: renderHash("") };
  }
  // Emergency facts are raw tool-output excerpts. Rendering them as "durable decisions"
  // drowns the model in noise and destroys the point of the task model. Collapse them
  // into one pointer line instead; the full bodies stay in the off-wire payload index.
  const durable = facts.filter((f) => f.source?.emergency !== true);
  const raw = facts.filter((f) => f.source?.emergency === true);
  const rawIds = raw.map((f) => f.id);
  // Low-priority notes-to-self (deviations/assumptions) render LAST, capped hard, dropped first.
  const noteKeep = (cfg as { noteKeep?: number }).noteKeep ?? 8;
  const notes = durable.filter((f) => f.priority === "low").slice(-noteKeep);
  const normal = durable.filter((f) => f.priority !== "low");
  // Memory rotation: render at most `memoryKeep` explicitly-pinned memories (source.memory);
  // older ones rotate out of the render (archived, never deleted). Consolidate if not done.
  const memKeep = (cfg as { memoryKeep?: number }).memoryKeep ?? 20;
  const memoryLines = normal.filter((f) => f.source?.memory === true).slice(-memKeep);
  const ordered = [...normal.filter((f) => f.source?.memory !== true), ...memoryLines];
  const maxFactRefs = (cfg as { maxFactRefs?: number }).maxFactRefs ?? 6;
  const maxDigestRefs = (cfg as { maxDigestRefs?: number }).maxDigestRefs ?? 6;
  const refsSuffix = (f: GoldenFact, cap: number): string =>
    f.refs.length ? ` (refs: ${f.refs.slice(0, cap).join(", ")})` : "";
  const lines = ordered.map((f) => `- ${f.id} [${factLabel(f)}] ${f.text.slice(0, cfg.maxFactLineChars)}${refsSuffix(f, maxFactRefs)}`);
  if (raw.length) lines.push(`- [golden] ${raw.length} raw tool output(s) captured off-wire; use golden_recall('<id>') for the exact body`);
  const noteBlock = notes.length ? `\n- [golden] low-priority notes (deviations/assumptions):\n` + notes.map((f) => `  - ${f.text.slice(0, cfg.maxFactLineChars)}`).join("\n") : "";
  const noteIds = notes.map((f) => f.id);
  let text: string;
  let renderedIds: string[];
  let digestIds: string[] = [];
  let visibleRefs: string[];
  if (lines.length <= cfg.maxFactLines) {
    text = `${STATIC}${lines.join("\n")}${noteBlock}`;
    renderedIds = ordered.map((f) => f.id);
    visibleRefs = ordered.flatMap((f) => f.refs.slice(0, maxFactRefs));
  } else {
    const drop = lines.length - cfg.maxFactLines + 1;
    // Digest EXACTLY the normal fact lines this render drops. The old code indexed
    // `facts.slice(0, drop)`, which can include notes/raw/memory-reordered facts and
    // omit dropped normal lines — certification then covered a different set than the
    // wire. Keep the digest input and the dropped-line set identical.
    const digestSource = ordered.slice(0, Math.min(drop, ordered.length));
    const folded = digestFacts(digestSource, digestSource[digestSource.length - 1]?.ts ?? Date.now());
    text = `${STATIC}${lines.slice(drop).join("\n")}\n- ${folded.id} [${factLabel(folded)}] ${folded.text}${refsSuffix(folded, maxDigestRefs)}${noteBlock}`;
    renderedIds = ordered.slice(Math.min(drop, ordered.length)).map((f) => f.id);
    digestIds = digestSource.map((f) => f.id);
    visibleRefs = [
      ...ordered.slice(Math.min(drop, ordered.length)).flatMap((f) => f.refs.slice(0, maxFactRefs)),
      ...folded.refs.slice(0, maxDigestRefs),
    ];
  }
  const covered = new Set([...renderedIds, ...digestIds, ...noteIds, ...rawIds]);
  const droppedIds = facts.map((f) => f.id).filter((id) => !covered.has(id));
  return {
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    renderedIds,
    digestIds,
    noteIds,
    rawIds,
    droppedIds,
    visibleRefs: [...new Set(visibleRefs)],
    renderHash: renderHash(text),
  };
}

/**
 * Render the facts as an append-only system section. Stable prefix: committed fact lines
 * never change. Overflow folds the OLDEST lines into a digest appended at the END, so the
 * prefix survives and coverage never oscillates between "folded" and "verbatim".
 */
export function renderPlatonic(facts: GoldenFact[], cfg: PlatonicConfig): string {
  return renderPlatonicView(facts, cfg).text;
}

/** All facts in store order, oldest first. */
export function factsFromEntries(entries: PlatonicEntryLike[]): GoldenFact[] {
  const out: GoldenFact[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    for (const f of e.facts ?? []) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      out.push(f);
    }
  }
  return out;
}

/** Verbatim payload index (tool id → output text), newest wins. */
export function payloadsFromEntries(entries: PlatonicEntryLike[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries) Object.assign(out, e.payloads ?? {});
  return out;
}

export function recallPayload(entries: PlatonicEntryLike[], toolId: string): string | undefined {
  return payloadsFromEntries(entries)[toolId];
}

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
// Subagent return gate (v4) — gate a coherent card before staging out
// ---------------------------------------------------------------------------

/**
 * Same invariant as `compactionGate`, applied to a subagent's RETURN. The subagent's
 * whole working context is staged out; parent receives a gated, coherent CARD. Blocks
 * staging if invalid summary / missing verbatim payload / failed alignment / not certified.
 * A `[conflict]`/`[open]`/`[superseded]` card must be explicitly tagged, not silently
 * dropped; `[open]` counts as influence, not progress.
 */
export function subagentReturnGate(card: ValidationResult, transcript: Extracted, cfg: PlatonicConfig): GateResult {
  return compactionGate({ transcript, summary: card, cfg });
}

/** Was this signature already a recorded dead-end? (failed tool call / contradiction / [conflict]/[superseded]). */
export function isDeadEnd(deadEnds: Set<string>, sig: string): boolean { return deadEnds.has(sig); }

/** Signature for re-entry blocking: tool + normalized args, or claim id. */
export function deadEndSig(name: string, argsOrText: unknown): string {
  let s: string;
  try { s = typeof argsOrText === "string" ? argsOrText : JSON.stringify(argsOrText); } catch { s = String(argsOrText); }
  return `${name}::${s.replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

// ---------------------------------------------------------------------------
// Per-task accounting + boundary (v4)
// ---------------------------------------------------------------------------

export interface TaskRecord {
  taskId: string;
  parent?: string;
  goal: string;
  startedTs: number;
  endedTs?: number;
  turns: number;
  toolCalls: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  estTokensAdded: number;
  factsCreated: number;
  cardsReturned: number;
  payloadsStored: number;
  payloadBytes: number;
  checkpoints: number;
  evicted: number;
  recalled: number;
  deadEnds: number;
  deletionReasons: Record<string, number>;
  status: "running" | "done" | "failed";
  result?: GoldenFact;
}

export function emptyTask(taskId: string, goal: string, ts: number, parent?: string): TaskRecord {
  return {
    taskId, parent, goal, startedTs: ts,
    turns: 0, toolCalls: 0, tokensIn: 0, tokensOut: 0, cachedTokens: 0, estTokensAdded: 0,
    factsCreated: 0, cardsReturned: 0, payloadsStored: 0, payloadBytes: 0, checkpoints: 0,
    evicted: 0, recalled: 0, deadEnds: 0, deletionReasons: {}, status: "running",
  };
}

/**
 * TASK-FINISHING. End a task with a gated coherent card; accounting is finalized; a
 * `kind:"task-end"` boundary is appended; task-scoped context is staged out (not pinned
 * + cross-task + `[card]` carry forward); ledger is returned for `golden.tasks.jsonl`.
 */
export function endTask(task: TaskRecord, result: GoldenFact | undefined, status: "done" | "failed", ts: number): { task: TaskRecord; summary: string } {
  const ended: TaskRecord = { ...task, endedTs: ts, status, result };
  const summary =
    `task ${ended.taskId} ${status}: ${ended.turns} turns, ${ended.toolCalls} tool calls, ` +
    `tokens in=${ended.tokensIn}/out=${ended.tokensOut}/cached=${ended.cachedTokens}, ` +
    `facts=${ended.factsCreated}, cards=${ended.cardsReturned}, payloads=${ended.payloadsStored}/${ended.payloadBytes}B, ` +
    `evicted=${ended.evicted}, recalled=${ended.recalled}, deadEnds=${ended.deadEnds}, checkpoints=${ended.checkpoints}`;
  return { task: ended, summary };
}

// ---------------------------------------------------------------------------
// Context telemetry — tell the model where it is so it can self-regulate
// ---------------------------------------------------------------------------

export interface ContextStatusInput {
  window: number;
  measuredTokens?: number;
  measuredPercent?: number;
  wireTokens: number;
  budgetTokens: number;
  lastSeq?: number;
  lastKind?: string;
  payloads: number;
  emergencyActive: boolean;
  /** Only name tools that are actually in this session's active tool list. */
  compactTool?: boolean;
  rememberTool?: boolean;
  /** Percent of the window at which the note says CRITICAL (default 80). */
  criticalPct?: number;
  /** v4 fixed-buffer: efficient ceiling + emergency floor (tokens used). */
  efficientCeiling?: number;
  emergencyFloor?: number;
}

/**
 * A compact, harness-authored status note appended to the TAIL of the wire messages
 * (never to the system prefix — that would bust the KV cache every turn). It gives the
 * model an explicit decision rule so it can trigger compaction or pin a verified fact
 * instead of re-deriving the same evidence for the tenth time.
 */
/** Fixed-token bands (v4): efficient ceiling + emergency floor, scaled to the window. */
export function fixedBands(window: number, cfg: Pick<PlatonicConfig, "workingBufferTokens" | "emergencyFloorTokens">): { efficientCeiling: number; emergencyFloor: number } {
  const w = window > 0 ? window : 0;
  return {
    efficientCeiling: Math.max(0, w - cfg.workingBufferTokens),
    emergencyFloor: Math.max(0, w - cfg.emergencyFloorTokens),
  };
}

export function contextStatusText(s: ContextStatusInput): string {
  // Base the verdict on REAL usage. The emergency trigger deliberately inflates the
  // wire estimate (safety factor) and uses a 50% budget — those numbers belong to a
  // provider-overflow guard, not to a statement about how full the context is. Feeding
  // them to the model produced "CRITICAL" at 25% measured usage and a compaction loop.
  const realPercent = s.measuredPercent !== undefined && Number.isFinite(s.measuredPercent)
    ? s.measuredPercent
    : s.window > 0 && s.measuredTokens ? (s.measuredTokens / s.window) * 100
      : undefined;
  const pct = realPercent !== undefined ? Math.round(realPercent) : (s.window > 0 ? Math.round((s.wireTokens / s.window) * 100) : 0);
  const used = realPercent !== undefined ? `${realPercent.toFixed(0)}%` : s.wireTokens ? `~${s.wireTokens} tok` : "n/a";
  // v4 fixed-buffer bands take priority over percentages.
  const usedTok = s.measuredTokens ?? s.wireTokens;
  const effCeil = s.efficientCeiling;
  const emFloor = s.emergencyFloor;
  const critical = emFloor !== undefined ? usedTok >= emFloor : (s.window > 0 && pct >= (s.criticalPct ?? 80));
  const compacting = effCeil !== undefined ? (usedTok >= effCeil && !critical) : (pct >= 60 && !critical);
  // Name only tools that are ACTIVE in this session. A long-lived session can predate
  // a newly registered tool: its tool list is frozen while telemetry is generated live,
  // which is exactly how the model was told to call a tool it could not see.
  const canCompact = s.compactTool !== false;
  const canRemember = s.rememberTool !== false;
  const pin = canRemember ? "pin verified facts with golden_remember" : "record verified facts in your reply";
  const advise = critical
    ? canCompact
      ? `EMERGENCY (${usedTok}/${s.window} tok, <${s.window - usedTok} left): call golden_compact(mode=emergency) NOW, then write a hindsight note to yourself (golden_remember kind=open) on what to do earlier next time; stop re-verifying.`
      : `EMERGENCY: context nearly full — keep output small, ${pin}; compaction is automatic.`
    : compacting
      ? canCompact
        ? `COMPACT (${usedTok}/${s.window} tok): call golden_compact(mode=knowledge), then ${pin}.`
        : `COMPACT: context filling — ${pin}; compaction is automatic.`
      : `OK (${usedTok}/${s.window} tok): continue, and ${pin} instead of re-reading them.`;
  return [
    "<context-status harness='telemetry, not a user message and not a turn; it needs no reply; finish the turn on the real task' role='note'>",
    `window=${s.window || "?"} measured=${used} wire≈${s.wireTokens}${s.window ? ` (${pct}%)` : ""} budget≈${s.budgetTokens}`,
    `last=${s.lastSeq !== undefined ? `[${s.lastSeq}] ${s.lastKind ?? "entry"}` : "none"} off-wire=${s.payloads}`,
    `emergency-fold=${s.emergencyActive ? "active" : "idle"}`,
    advise,
    "</context-status>",
  ].join("\n");
}

/** Thinking-trace self-correction phrases: the model already knows the fix but drifts. */
const OUTPUT_TRUNC_RE = /\b(one at a time|one file per|smaller increment|smaller (?:writes?|chunks?|files?)|keep (?:each|the) (?:response|write|file) (?:small|compact|short)|be more careful|re-?issue[^.]*complet|fewer files per|compact(?:er)? response|write[^.]*one[^.]*per)\b/i;

/** Did this thinking trace contain output-budget self-correction? */
export function outputTruncSignals(text: string): boolean {
  return OUTPUT_TRUNC_RE.test(String(text ?? ""));
}

/** A tool result that reports an output-token-limit / not-executed truncation. */
export function isOutputTruncError(text: string): boolean {
  return /output token limit|not executed|may be truncated|hit the output|response hit the output/i.test(String(text ?? ""));
}

/** Harness instruction mirroring the model's own stated fix, for the chunking trigger. */
export const CHUNKING_ADVICE =
  "<output-budget hook> You hit the output-token limit (stop=length / a write was not executed). " +
  "You already noted the fix: write ONE file per tool call, keep each response compact, and re-issue any truncated write with complete arguments. " +
  "Do exactly that now; do not batch many files into one response.</output-budget>";

/**
 * Trailing no-output streak (v4 hook): consecutive trailing assistant turns with no
 * write/edit and no plain-text answer. NOT counting a turn that itself emitted
 * `<loop_break/>`. Resets after any output or user turn.
 */
export function noOutputStreak(messages: AnyMessage[]): number {
  const assist: AnyMessage[] = messages.filter((m) => m.role === "assistant");
  let n = 0;
  for (let i = assist.length - 1; i >= 0; i--) {
    const arr = Array.isArray(assist[i].content) ? assist[i].content : [];
    const texts = (arr as { type?: string; text?: string }[]).filter((b) => b?.type === "text" && typeof b?.text === "string").map((b) => b.text as string).join("");
    const names = (arr as { type?: string; name?: string }[]).filter((b) => b?.type === "toolCall").map((b) => b?.name ?? "");
    const madeOutput = names.includes("write") || names.includes("edit") || names.includes("golden_remember"); // a progress/pin turn isn't no-output
    const hasAnswer = texts.trim() !== "" && names.length === 0;
    const emittedBreak = texts.includes("<loop_break/>");
    if (madeOutput || hasAnswer || emittedBreak) break;
    n += 1;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Pressure-driven eviction planner (v0.4 FR-4/FR-8) — internal only
// ---------------------------------------------------------------------------

export type EvictionMode = "off" | "pressure";

export interface Tenant {
  id: string;
  kind: FactKind | "thinking" | "chatter";
  /** size in tokens */
  tokens: number;
  /** last relevant timestamp (ms) */
  ts: number;
  /** v0.4 certified (rendered card + payload, no self-only) */
  certified: boolean;
  /** keep reply, protected tail, active instruction, uncertified — never evicted */
  protected: boolean;
  citations?: number;
  reacquireCost?: number;   // [0.5,2]; expensive-to-reacquire => retained
  uniqueness?: number;      // [0.2,1]
  confidence?: number;      // multiplier; [open]/[conflict] >1
  stamp?: Stamp;
}

export interface EvictionCfg {
  window: number;
  reserve: number;
  margin: number;
  systemTokens?: number;
  toolTokens?: number;
  /** override total used U */
  usedTokens?: number;
  idle?: boolean;
  theta0?: number;
  gamma?: number;
  tauMs?: number;
  alpha?: number;
  idleOccupancyTarget?: number;
  now?: number;
}

export interface EvictedItem { id: string; valueDensity: number; certificate?: string; }

export interface EvictionPlan {
  mode: EvictionMode;
  pressure: number;
  budgetTokens: number;
  usedTokens: number;
  quotaTokens: number;
  evicted: EvictedItem[];
  retained: string[];
  applied: boolean;
  /** when no candidate set can meet Q, a guide card should be emitted */
  needsGuideCard: boolean;
  warnings: string[];
}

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
