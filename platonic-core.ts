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

export type FactKind = "decision" | "evidence" | "open" | "conflict" | "superseded" | "entity";

export const FACT_KINDS: readonly FactKind[] = [
  "decision", "evidence", "open", "conflict", "superseded", "entity",
];

/** A single durable claim in the platonic task model. */
export interface GoldenFact {
  /** Canonical, stable id: short hash of (kind + normalized text). */
  id: string;
  kind: FactKind;
  /** Dense, absolute, self-contained statement. Never "the above"/"this turn". */
  text: string;
  /** Common coordinate system across views: tool ids, paths, other fact ids. */
  refs: string[];
  source?: { toolId?: string; msgTs?: number; seq?: number; emergency?: boolean };
  ts: number;
}

export interface PlatonicConfig {
  /** k in mutual k-NN alignment (paper Eq. 11). */
  alignmentK: number;
  /** Minimum alignment score for a compaction to be allowed to purge. */
  minAlignment: number;
  /** Minimum number of tagged summary lines for the summary to be valid. */
  summaryMinLines: number;
  /** Soft cap on rendered fact lines (oldest facts fold into a digest). */
  maxFactLines: number;
  /** A summary line longer than this is treated as transcript replay, not dense fact. */
  maxFactLineChars: number;
  /** Emergency fold fires at this % of the window — well before the provider limit. */
  emergencyBudgetPct: number;
  /** Even a protected tail result is truncated to this many chars in an emergency. */
  emergencyTailResultChars: number;
  /** Safety multiplier on the chars/4 estimate: code on llama.cpp counts ~2.5–3 chars/token. */
  emergencyEstimateSafety: number;
  /** Minimum gap between model-triggered golden_compact calls (ms). */
  compactCooldownMs: number;
}

export const DEFAULT_PLATONIC_CONFIG: PlatonicConfig = {
  alignmentK: 3,
  minAlignment: 0.5,
  summaryMinLines: 1,
  maxFactLines: 60,
  maxFactLineChars: 300,
  emergencyBudgetPct: 50,
  emergencyTailResultChars: 2000,
  emergencyEstimateSafety: 2.5,
  compactCooldownMs: 15000,
};

function num(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

export function parsePlatonicConfig(raw: unknown): PlatonicConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    alignmentK: Math.max(1, Math.floor(num(o.alignmentK, DEFAULT_PLATONIC_CONFIG.alignmentK))),
    minAlignment: Math.min(1, Math.max(0, num(o.minAlignment, DEFAULT_PLATONIC_CONFIG.minAlignment))),
    summaryMinLines: Math.max(1, Math.floor(num(o.summaryMinLines, DEFAULT_PLATONIC_CONFIG.summaryMinLines))),
    maxFactLines: Math.max(2, Math.floor(num(o.maxFactLines, DEFAULT_PLATONIC_CONFIG.maxFactLines))),
    maxFactLineChars: Math.max(120, Math.floor(num(o.maxFactLineChars, DEFAULT_PLATONIC_CONFIG.maxFactLineChars))),
    emergencyBudgetPct: Math.min(90, Math.max(20, num(o.emergencyBudgetPct, DEFAULT_PLATONIC_CONFIG.emergencyBudgetPct))),
    emergencyTailResultChars: Math.max(400, Math.floor(num(o.emergencyTailResultChars, DEFAULT_PLATONIC_CONFIG.emergencyTailResultChars))),
    emergencyEstimateSafety: Math.min(4, Math.max(1, num(o.emergencyEstimateSafety, DEFAULT_PLATONIC_CONFIG.emergencyEstimateSafety))),
    compactCooldownMs: Math.max(0, Math.floor(num(o.compactCooldownMs, DEFAULT_PLATONIC_CONFIG.compactCooldownMs))),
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
  decision: ["evidence", "open", "conflict"],
  evidence: ["decision", "conflict", "superseded"],
  open: ["evidence", "decision"],
  conflict: ["evidence", "decision", "superseded"],
  superseded: ["decision", "evidence"],
  entity: ["decision", "evidence", "open", "conflict", "superseded"],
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
export function sameDatapoint(a: GoldenFact, b: GoldenFact): boolean {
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
  return { score, paired, totalSource: X.length, perFact };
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

const TAG_TO_KIND: Record<string, FactKind> = {
  fact: "decision",
  open: "open",
  conflict: "conflict",
  superseded: "superseded",
  entity: "entity",
  evidence: "evidence",
};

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
    const kind = TAG_TO_KIND[m[1].toLowerCase()];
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

  // Entity-only turns have no tool evidence; a tagged decision fact is enough.
  const noEvidence = input.transcript.toolIds.length === 0;
  if (noEvidence && !input.summary.ok) reasons.push("no evidence and no valid summary");

  return { allow: reasons.length === 0, alignment, reasons };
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
  gate?: { allow: boolean; score: number; k: number };
}

const PREAMBLE =
  "Golden task model: durable, self-contained facts about the work, not a transcript replay. " +
  "Each fact is a projection of the same task state; relations between facts (shared paths, tool ids, " +
  "and tags) are what matter. A handle like '[golden] ... recall(...)' points to verbatim tool output " +
  "still stored off-wire: use golden_recall(id) when you need the exact result. " +
  "Act on [decision]/[evidence] facts; re-check anything marked [open] or [conflict].\n";

/** Fold the oldest facts into one dense digest fact (never lose their coordinates). */
export function digestFacts(facts: GoldenFact[], ts: number): GoldenFact {
  const refs = [...new Set(facts.flatMap((f) => f.refs))].slice(0, 24);
  const lines = facts.slice(0, 60).map((f) => `${f.kind}:${f.text.slice(0, 160)}`);
  const text = `Settled earlier work (${facts.length} facts): ${lines.join(" | ").slice(0, 1200)}`;
  return { id: makeFactId("decision", text, refs), kind: "decision", text, refs, ts };
}

/**
 * Render the facts as an append-only system section. Stable prefix: committed fact lines
 * never change. Overflow folds the OLDEST lines into a digest appended at the END, so the
 * prefix survives and coverage never oscillates between "folded" and "verbatim".
 */
export function renderPlatonic(facts: GoldenFact[], cfg: PlatonicConfig): string {
  if (facts.length === 0) return "";
  // Emergency facts are raw tool-output excerpts. Rendering them as "durable decisions"
  // drowns the model in noise and destroys the point of the task model. Collapse them
  // into one pointer line instead; the full bodies stay in the off-wire payload index.
  const durable = facts.filter((f) => f.source?.emergency !== true);
  const raw = facts.filter((f) => f.source?.emergency === true);
  const lines = durable.map((f) => `- ${f.id} [${f.kind}] ${f.text.slice(0, cfg.maxFactLineChars)}${f.refs.length ? ` (refs: ${f.refs.slice(0, 6).join(", ")})` : ""}`);
  if (raw.length) lines.push(`- [golden] ${raw.length} raw tool output(s) captured off-wire; use golden_recall('<id>') for the exact body`);
  if (lines.length <= cfg.maxFactLines) return `${PREAMBLE}${lines.join("\n")}`;
  const drop = lines.length - cfg.maxFactLines + 1;
  const folded = digestFacts(facts.slice(0, drop), facts[drop - 1]?.ts ?? Date.now());
  return `${PREAMBLE}${lines.slice(drop).join("\n")}\n- ${folded.id} [decision] ${folded.text} (refs: ${folded.refs.slice(0, 6).join(", ")})`;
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
export function formatRecallHandle(toolName: string, toolId: string, facts: GoldenFact[], seq: number, bytes: number): string {
  const fact = facts.find((f) => f.refs.includes(toolId) || f.source?.toolId === toolId);
  const ref = fact ? fact.id : "unlinked";
  return `[golden] ${toolName} #${toolId.slice(0, 8)} → ${ref} (ckpt ${seq}, ${bytes}B); recall('${toolId.slice(0, 8)}')`;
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
  coverage: { bands: PCoverageBand[]; payloads: Record<string, string> },
  facts: GoldenFact[],
): PEjectionResult {
  const tailKeep = cfg.tailKeepToolResults ?? 4;
  const toolIdx: number[] = [];
  for (let i = 0; i < messages.length; i++) if (messages[i].role === "toolResult") toolIdx.push(i);
  const protectedIds = new Set<string>();
  for (let i = Math.max(0, toolIdx.length - tailKeep); i < toolIdx.length; i++) {
    const id = (messages[toolIdx[i]] as AnyMessage & { toolCallId?: string }).toolCallId;
    if (id) protectedIds.add(id);
  }

  const bandFor = (m: AnyMessage): PCoverageBand | undefined => {
    const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
    return coverage.bands.find((b) => ts > b.fromTs && ts <= b.throughTs);
  };

  let ejected = 0, reasoningStripped = 0, factRefs = 0, bytesRemoved = 0, changed = false;
  const out = messages.map((m) => {
    const band = bandFor(m);

    if (m.role === "toolResult") {
      const tr = m as AnyMessage & { toolCallId?: string; toolName?: string; content?: unknown[] };
      const id = tr.toolCallId ?? "";
      if (tr.toolName === "golden_recall") return m; // explicitly requested verbatim body
      const covered = band?.allow === true;
      const spentWithPayload = spentIds.has(id) && !!coverage.payloads[id];
      if (!covered && !spentWithPayload) return m;
      if (!covered && protectedIds.has(id)) return m;
      const imgs = (Array.isArray(tr.content) ? tr.content : []).filter((c) => c && (c as { type?: string }).type === "image");
      bytesRemoved += verbatimBytes(m);
      changed = true;
      ejected += 1;
      if (facts.some((f) => f.refs.includes(id) || f.source?.toolId === id)) factRefs += 1;
      const handle = formatRecallHandle(tr.toolName ?? "tool", id, facts, band?.seq ?? 0, verbatimBytes(m));
      return { ...m, content: [{ type: "text", text: handle }, ...imgs] } as AnyMessage;
    }

    if (m.role === "assistant" && band?.allow === true) {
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
export function factsFingerprint(facts: GoldenFact[]): string {
  return [...new Set(facts.map((f) => f.id))].sort().join("|");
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
}

/**
 * A compact, harness-authored status note appended to the TAIL of the wire messages
 * (never to the system prefix — that would bust the KV cache every turn). It gives the
 * model an explicit decision rule so it can trigger compaction or pin a verified fact
 * instead of re-deriving the same evidence for the tenth time.
 */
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
  const critical = s.window > 0 && pct >= (s.criticalPct ?? 80);
  // Name only tools that are ACTIVE in this session. A long-lived session can predate
  // a newly registered tool: its tool list is frozen while telemetry is generated live,
  // which is exactly how the model was told to call a tool it could not see.
  const canCompact = s.compactTool !== false;
  const canRemember = s.rememberTool !== false;
  const pin = canRemember ? "pin verified facts with golden_remember" : "record verified facts in your reply";
  const advise = critical
    ? canCompact
      ? "CRITICAL: call golden_compact(mode=emergency) NOW; stop re-verifying."
      : `CRITICAL: context is full — keep tool output small, ${pin}; compaction is automatic.`
    : pct >= 60
      ? canCompact
        ? `HIGH: call golden_compact(mode=knowledge), then ${pin}.`
        : `HIGH: context is filling — ${pin}; compaction is automatic.`
      : `OK: continue, and ${pin} instead of re-reading them.`;
  return [
    "<context-status harness-note='not from the user; do not reply to it directly'>",
    `window=${s.window || "?"} measured=${used} wire≈${s.wireTokens}${s.window ? ` (${pct}%)` : ""} budget≈${s.budgetTokens}`,
    `last=${s.lastSeq !== undefined ? `[${s.lastSeq}] ${s.lastKind ?? "entry"}` : "none"} off-wire=${s.payloads}`,
    `emergency-fold=${s.emergencyActive ? "active" : "idle"}`,
    advise,
    "</context-status>",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Emergency / overflow fold — a DIFFERENT operator from knowledge compaction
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
        out.push({ id: makeFactId("evidence", text, [id]), kind: "evidence", text, refs: [id], source: { toolId: id, msgTs: tsM, emergency: true }, ts: tsM });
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
          kind: m.role === "user" ? "entity" : "decision",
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
  const alwaysProtected = new Set<string>();
  for (let i = Math.max(0, toolIdx.length - 2); i < toolIdx.length; i++) {
    const id = (messages[toolIdx[i]] as AnyMessage & { toolCallId?: string }).toolCallId;
    if (id) alwaysProtected.add(id);
  }
  const protectedIdx = new Set<number>();
  for (let i = Math.max(0, messages.length - level.tailMessages); i < messages.length; i++) protectedIdx.add(i);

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
    if (m.role === "assistant" || m.role === "user") {
      const arr = Array.isArray(m.content) ? m.content : [];
      const keptReasoning = arr.filter((b) => !isReasoning(b));
      if (keptReasoning.length !== arr.length) {
        reasoningStripped += 1;
        bytesRemoved += arr.length - keptReasoning.length;
        changed = true;
      }
      let blocks = keptReasoning;
      if (!protectedIdx.has(i) && keptReasoning.some((b) => (b as { type?: string })?.type === "text")) {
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
