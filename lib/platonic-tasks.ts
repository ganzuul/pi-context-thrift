import type { AnyMessage } from "../golden-core";
import { textBlocks, type GoldenFact, type PlatonicConfig } from "./platonic-types";
import { compactionGate, type Extracted, type GateResult, type ValidationResult } from "./platonic-gate";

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

