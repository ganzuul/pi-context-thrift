import {
  makeFactId, shortHash,
  type FactKind, type GoldenFact, type PlatonicConfig, type Stamp,
} from "./platonic-types";

// ---------------------------------------------------------------------------
// Rendering — the platonic world model injected as the <golden> section
// ---------------------------------------------------------------------------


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
const STATIC_BASE = PREAMBLE + "\n";
const STATIC_SCAFFOLDING = PREAMBLE + "\n\n" + PROBLEM_SOLVING + "\n\n" + CHECKLIST + "\n";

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
  const header = cfg.scaffolding ? STATIC_SCAFFOLDING : STATIC_BASE;
  let text: string;
  let renderedIds: string[];
  let digestIds: string[] = [];
  let visibleRefs: string[];
  if (lines.length <= cfg.maxFactLines) {
    text = `${header}${lines.join("\n")}${noteBlock}`;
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
    text = `${header}${lines.slice(drop).join("\n")}\n- ${folded.id} [${factLabel(folded)}] ${folded.text}${refsSuffix(folded, maxDigestRefs)}${noteBlock}`;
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
