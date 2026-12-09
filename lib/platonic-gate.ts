import type { AnyMessage } from "../golden-core";
import {
  deriveDrawer, extractRefs, makeFactId, refMatchesId, textBlocks, toolCallIds, tsOf,
  type FactKind, type GoldenFact, type PlatonicConfig, type Stamp,
} from "./platonic-types";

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
  return b.refs.some((r) => a.refs.some((ar) => refMatchesId(ar, r)));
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
      const verbatim = texts.join("\n").trim();
      if (id) {
        toolIds.push(id);
        payloads[id] = verbatim || "(empty)";
      }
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


export function parseSummaryFacts(text: string, ts: number): ValidationResult {
  const facts: GoldenFact[] = [];
  const problems: string[] = [];
  const lines = String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  for (const rawLine of lines) {
    if (/^```/.test(rawLine) || /^#{1,6}\s+/.test(rawLine) || /^[-*_]{3,}$/.test(rawLine)) continue;
    const line = rawLine
      .replace(/^(?:[-*•]\s+|\d+[.)]\s+)/, "")
      .replace(/^(?:\*\*|__|[*_`])+(?=\[)/, "");
    const m = /^\[(fact|open|conflict|superseded|entity|evidence)\](?:\*\*|__|[*_`])*\s*(.+)$/i.exec(line);
    if (!m) { problems.push(`untagged line: ${line.slice(0, 60)}`); continue; }
    const { stamp, kind } = TAG_TO_STAMP_KIND[m[1].toLowerCase()];
    const body = m[2].replace(/\*\*|__/g, "").trim();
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
    const refs = citing.some((f) => f.refs.some((r) => refMatchesId(r, id)));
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
  if (visibleRefs && ![...visibleRefs].some((r) => refMatchesId(r, id))) return false;
  return facts.some((f) => f.refs.some((r) => refMatchesId(r, id))) && !facts.some((f) => f.source?.toolId === id && f.refs.length === 1);
}

