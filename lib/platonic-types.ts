import { DEFAULT_CONFIG, type AnyMessage, type GoldenConfig } from "../golden-core";

// ---------------------------------------------------------------------------
// Facts — the datapoints of the task reality Z
// ---------------------------------------------------------------------------

/** Provenance / value class (v0.4 separates this from `stamp`). */
/**
 * Reading `ctx.ui` throws once a context is stale (session replaced, forked or
 * reloaded). Async work (checkpoints) outlives the event that started it, so
 * every UI touch must tolerate a dead context instead of crashing the app.
 */
export function safeUi<T>(ctx: { ui?: T } | undefined): T | undefined {
  try {
    return ctx?.ui;
  } catch {
    return undefined;
  }
}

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
  /** hard wall-clock bound (ms) on one evidence call, auth included. */
  evidenceTimeoutMs: number;
  /** v0.4 eviction planner; `off` keeps v0.3 fixed-band behavior. */
  evictionMode: EvictionMode;
  /** v0.4 θ₀ in θ(p)=θ₀(1+γp²). */
  minLeaseValue: number;
  /** v0.4 γ curvature. */
  valueGamma: number;
  /** v0.4 β idle target occupancy. */
  idleOccupancyTarget: number;
  /** Opt-in: include <problem-solving> + <off-ramp-checklist> scaffolding in <golden>. */
  scaffolding: boolean;
  /** Opt-in: register golden_task_start, golden_task_end, golden_subagent_return. */
  taskTools: boolean;
  /** Opt-in: register golden_note. */
  noteTool: boolean;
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
  evidenceTimeoutMs: 90000,
  evictionMode: "pressure",
  minLeaseValue: 0.35,
  valueGamma: 1.0,
  idleOccupancyTarget: 0.7,
  scaffolding: false,
  taskTools: false,
  noteTool: false,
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
    evidenceTimeoutMs: Math.min(300000, Math.max(1000, Math.floor(num(o.evidenceTimeoutMs, DEFAULT_PLATONIC_CONFIG.evidenceTimeoutMs)))),
    evictionMode: o.evictionMode === "off" ? "off" : "pressure",
    minLeaseValue: num(o.minLeaseValue, DEFAULT_PLATONIC_CONFIG.minLeaseValue),
    valueGamma: num(o.valueGamma, DEFAULT_PLATONIC_CONFIG.valueGamma),
    idleOccupancyTarget: num(o.idleOccupancyTarget, DEFAULT_PLATONIC_CONFIG.idleOccupancyTarget),
    scaffolding: typeof o.scaffolding === "boolean" ? o.scaffolding : DEFAULT_PLATONIC_CONFIG.scaffolding,
    taskTools: typeof o.taskTools === "boolean" ? o.taskTools : DEFAULT_PLATONIC_CONFIG.taskTools,
    noteTool: typeof o.noteTool === "boolean" ? o.noteTool : DEFAULT_PLATONIC_CONFIG.noteTool,
  };
}

/** Validate a raw parsed config object against GoldenConfig + PlatonicConfig schemas. */
export function validateConfig(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ["config root must be a JSON object"];
  }
  const o = raw as Record<string, unknown>;
  const warnings: string[] = [];
  const checkPlatonicField = (k: string, v: unknown) => {
    if (v === undefined) return;
    if (k === "evictionMode") {
      if (v !== "pressure" && v !== "off") warnings.push(`invalid platonic.evictionMode "${String(v)}" (expected "pressure" | "off")`);
    } else if (typeof DEFAULT_PLATONIC_CONFIG[k as keyof PlatonicConfig] === "boolean") {
      if (typeof v !== "boolean") warnings.push(`invalid platonic.${k} (expected boolean)`);
    } else if (typeof v !== "number" || !Number.isFinite(v)) {
      warnings.push(`invalid platonic.${k} (expected finite number)`);
    }
  };
  for (const [k, v] of Object.entries(o)) {
    if (k === "platonic") {
      if (v === undefined) continue;
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        warnings.push("platonic must be a JSON object");
        continue;
      }
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        if (!(pk in DEFAULT_PLATONIC_CONFIG)) warnings.push(`unknown platonic key "${pk}"`);
        else checkPlatonicField(pk, pv);
      }
      continue;
    }
    if (k in DEFAULT_CONFIG) {
      if (v === undefined) continue;
      if (k === "checkpointPolicy") {
        if (v !== "always" && v !== "with-tools") warnings.push(`invalid checkpointPolicy "${String(v)}" (expected "always" | "with-tools")`);
      } else if (k === "scope") {
        if (v !== "session" && v !== "cwd" && v !== "git" && v !== "global") {
          warnings.push(`invalid scope "${String(v)}" (expected "session" | "cwd" | "git" | "global")`);
        }
      } else if (k === "goldenStoreRel") {
        if (typeof v !== "string" || !v.trim()) warnings.push("invalid goldenStoreRel (expected non-empty string)");
      } else {
        const dflt = DEFAULT_CONFIG[k as keyof GoldenConfig];
        if (typeof dflt === "boolean" && typeof v !== "boolean") warnings.push(`invalid ${k} (expected boolean)`);
        else if (typeof dflt === "number" && (typeof v !== "number" || !Number.isFinite(v))) warnings.push(`invalid ${k} (expected finite number)`);
      }
      continue;
    }
    if (!("platonic" in o) && k in DEFAULT_PLATONIC_CONFIG) {
      checkPlatonicField(k, v);
      continue;
    }
    warnings.push(`unknown config key "${k}"`);
  }
  return warnings;
}


export function shortHash(s: string): string {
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
  for (const m of String(text ?? "").match(/#[^\s,;)\]]+|\b(call|tool|req)[A-Za-z0-9_.:-]{2,}\b/g) ?? []) {
    const clean = (m.startsWith("#") ? m.slice(1) : m).replace(/[.,;:!?)*_`]+$/, "");
    if (clean) refs.add(clean);
  }
  return [...refs].slice(0, 12);
}

/** Match a ref against a toolCallId (exact, or 8+-char prefix in either direction). */
export function refMatchesId(ref: string, id: string): boolean {
  if (ref === id) return true;
  return (ref.length >= 8 && id.startsWith(ref)) || (id.length >= 8 && ref.startsWith(id));
}

export interface Extracted {
  facts: GoldenFact[];
  payloads: Record<string, string>;
  toolIds: string[];
  userTexts: string[];
  replyTexts: string[];
}

export function textBlocks(m: AnyMessage): string[] {
  const arr = Array.isArray(m.content) ? (m.content as { type?: string; text?: string }[]) : [];
  return arr.filter((b) => b && b.type === "text" && typeof b.text === "string").map((b) => b.text as string);
}

export function toolCallIds(m: AnyMessage): string[] {
  const arr = Array.isArray(m.content) ? (m.content as { type?: string; id?: string }[]) : [];
  return arr.filter((b) => b && (b.type === "toolCall" || b.type === "tool_call") && typeof b.id === "string").map((b) => b.id as string);
}

export function tsOf(m: AnyMessage, fallback: number): number {
  return typeof m.timestamp === "number" ? m.timestamp : fallback;
}

/**
 * Build the TRANSCRIPT view X: one evidence fact per tool result (with the verbatim
 * output stored off-wire in `payloads`), one entity fact per user ask, one decision
 * fact per assistant text, plus tool-call entities for calls whose result is absent.
 */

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

