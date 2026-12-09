/**
 * golden-core.ts — pure, pi-independent logic for the golden-context extension.
 *
 * Testable without loading `pi`: no value imports from @earendil-works/* (only structural
 * types), so jiti/node run this file in isolation. platonic-context.ts is the ONLY place that
 * touches the real pi runtime.
 *
 * Design (user-confirmed 2026-10-10): append-only, model-committed golden prefix + the
 * DISTILL rule. When the model spends a tool call (its output was extracted into a later
 * action), eject BOTH the bulky tool result AND that call's reasoning, keeping a distilled
 * "hindsight" (the commit text) in golden. The ejection unit is a *turn triple*, supersession
 * is semantic (a later input already encodes what was needed), not size/recency.
 *
 * Payoff: a byte-stable leading prefix so beellama's prompt cache reuses KV, and slow-growing
 * `used` context (more turns before pi's prefix-busting rewrite-compaction). This is NOT a
 * runtime VRAM effect — the KV pool is fixed by --ctx-size (see findings doc §8).
 *
 * Hard constraint: NEVER delete a message. pi's transformMessages injects synthetic
 * "No result provided" results for orphaned tool calls, so we collapse a toolResult's *content*
 * in place (keeps the assistant tool_call <-> toolResult pairing valid).
 */

// ---- structural message types (mirror the real pi-ai / pi-agent-core shapes) ----
// Only fields we read are typed; kept loose so tests pass plain objects.

export interface TextContent { type: "text"; text: string; [k: string]: unknown; }
export interface ImageContent { type: "image"; data?: string; mimeType?: string; [k: string]: unknown; }
export type Content = TextContent | ImageContent;
// assistant content blocks (real pi-ai): text | thinking | toolCall — kept permissive
export interface ThinkingContent { type: "thinking"; thinking?: string; thinkingSignature?: string; redacted?: boolean; [k: string]: unknown; }
export interface ToolCallBlock { type: "toolCall"; id: string; name?: string; arguments?: unknown; [k: string]: unknown; }
export type AssistantBlock = TextContent | ThinkingContent | ToolCallBlock | { type: string; [k: string]: unknown };

export interface ToolResultLike {
  role: "toolResult"; toolCallId: string; toolName: string; content: Content[];
  isError: boolean; timestamp: number; [k: string]: unknown;
}
export interface AssistantLike { role: "assistant"; content?: AssistantBlock[]; [k: string]: unknown; }
export interface AnyMessage { role: string; content?: unknown; [k: string]: unknown; }

// block discriminators actually used by pi-ai
const REASONING_TYPES = new Set(["thinking", "reasoning", "redacted_thinking"]);
const TOOLCALL_TYPES = new Set(["toolCall", "tool_call", "functionCall", "function_call"]);

// ---- config ----

/** What a golden store is scoped to. See `scopeKeyFor` for the resolution rules. */
export type StoreScope = "session" | "cwd" | "git" | "global";

export interface GoldenConfig {
  /** master switch; when false the adapter is a no-op. */
  enabled: boolean;
  /** IDLE CHECKPOINTING: run "our compaction" automatically after the agent hands the
   *  session back to the user (agent_settled). Each run appends one checkpoint entry to
   *  golden and purges the covered range on the next request. */
  autoCheckpoint: boolean;
  /** IN-FLIGHT compaction: when the estimated request exceeds this % of the model's
   *  context window, checkpoint right inside the `context` hook (mid-run) instead of
   *  waiting for idle — "our own compatible solution for when context is full". */
  contextFullPct: number;
  /** Keep this much context capacity available for response generation. */
  contextOutputReserveTokens: number;
  /** Additional headroom for estimation error and provider-side prompt overhead. */
  contextSafetyMarginTokens: number;
  /** Take over pi's compaction entry points (session_before_compact): `/compact` and any
   *  pi trigger produce OUR golden-based compaction instead of pi's rewrite+summarizer.
   *  Set false to A/B against pi's built-in behavior (the wedge repro needs this). */
  takeoverCompaction: boolean;
  /** "with-tools": only checkpoint turns that ran at least one tool call (the evidence
   *  summary has nothing to chew on otherwise). "always": every idle turn. */
  checkpointPolicy: "with-tools" | "always";
  /** cap on the evidence-summary REPLY (the model may think beyond it; only the reply is kept). */
  summaryMaxTokens: number;
  /** soft target for the evidence summary, stated in the summary prompt. */
  summaryTargetTokens: number;
  /** per-tool-call line budget in the checkpoint's line-by-line call list. */
  callLineMaxChars: number;
  /** number of most-recent toolResults kept verbatim (ABSOLUTE — never ejected, never thinking-stripped). */
  tailKeepToolResults: number;
  /** What the store is scoped to. "session" = one isolated store per pi session ID
   *  (persisted across resumes, fresh on every new session in any directory);
   *  "cwd" = the directory pi was launched in; "git" = nearest ancestor with .git;
   *  "global" = the historic single machine-wide store. */
  scope: StoreScope;
  /** store file, resolved relative to the agent dir by the adapter. */
  goldenStoreRel: string;
}

export const DEFAULT_CONFIG: GoldenConfig = {
  enabled: true,
  autoCheckpoint: true,
  contextFullPct: 80,
  contextOutputReserveTokens: 8192,
  contextSafetyMarginTokens: 2048,
  takeoverCompaction: true,
  checkpointPolicy: "with-tools",
  summaryMaxTokens: 512,
  summaryTargetTokens: 128,
  callLineMaxChars: 160,
  tailKeepToolResults: 4,
  scope: "session",                // each pi session starts fresh (even in the same directory)
  goldenStoreRel: "golden-context/golden.jsonl",
};

function num(v: unknown, dflt: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : dflt;
}

/** Merge raw config (from JSON/env) over defaults. Never throws on bad input. */
export function parseConfig(raw: unknown): GoldenConfig {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    enabled: typeof o.enabled === "boolean" ? o.enabled : DEFAULT_CONFIG.enabled,
    autoCheckpoint: typeof o.autoCheckpoint === "boolean" ? o.autoCheckpoint : DEFAULT_CONFIG.autoCheckpoint,
    contextFullPct: Math.min(99, Math.max(10, Math.floor(num(o.contextFullPct, DEFAULT_CONFIG.contextFullPct)))),
    contextOutputReserveTokens: Math.max(0, Math.floor(num(o.contextOutputReserveTokens, DEFAULT_CONFIG.contextOutputReserveTokens))),
    contextSafetyMarginTokens: Math.max(0, Math.floor(num(o.contextSafetyMarginTokens, DEFAULT_CONFIG.contextSafetyMarginTokens))),
    takeoverCompaction: typeof o.takeoverCompaction === "boolean" ? o.takeoverCompaction : DEFAULT_CONFIG.takeoverCompaction,
    checkpointPolicy: o.checkpointPolicy === "always" || o.checkpointPolicy === "with-tools"
      ? o.checkpointPolicy : DEFAULT_CONFIG.checkpointPolicy,
    summaryMaxTokens: Math.max(16, Math.floor(num(o.summaryMaxTokens, DEFAULT_CONFIG.summaryMaxTokens))),
    summaryTargetTokens: Math.max(1, Math.floor(num(o.summaryTargetTokens, DEFAULT_CONFIG.summaryTargetTokens))),
    callLineMaxChars: Math.max(24, Math.floor(num(o.callLineMaxChars, DEFAULT_CONFIG.callLineMaxChars))),
    tailKeepToolResults: Math.max(0, Math.floor(num(o.tailKeepToolResults, DEFAULT_CONFIG.tailKeepToolResults))),
    scope: o.scope === "session" || o.scope === "cwd" || o.scope === "git" || o.scope === "global"
      ? o.scope : DEFAULT_CONFIG.scope,
    goldenStoreRel: typeof o.goldenStoreRel === "string" && o.goldenStoreRel ? o.goldenStoreRel : DEFAULT_CONFIG.goldenStoreRel,
  };
}

export function contextPressureThreshold(
  contextWindow: number,
  contextFullPct: number,
  outputReserveTokens: number,
  safetyMarginTokens: number,
): number {
  return Math.min(
    (contextWindow * contextFullPct) / 100,
    contextWindow - outputReserveTokens - safetyMarginTokens,
  );
}

export function applyContextEstimateCorrection(
  estimatedTokens: number,
  measuredAnchorTokens: number,
  factor: number,
): number {
  const anchor = Math.max(0, measuredAnchorTokens);
  return anchor + Math.ceil(Math.max(0, estimatedTokens - anchor) * Math.max(1, factor));
}

// ---- store scoping (pure: the fs probe is injected by the adapter) ----

/**
 * Scope key for a directory — byte-identical to pi's own per-directory session naming
 * (`--${abs.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-")}--`, pi session-manager.js:248) so a
 * store can be read against `sessions/--<same key>--/`. pi does not export this helper, so it is
 * copied deliberately; `test/run.mjs` pins it against pi's real, on-disk directory names.
 */
export function encodeCwdScope(absPath: string): string {
  return `--${absPath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/**
 * Nearest ancestor containing `.git` — as a dir OR a file, since worktrees/submodules use the
 * file form. `exists` is injected to keep this pure/testable. Returns null outside any repo.
 */
export function findGitRoot(startAbs: string, exists: (p: string) => boolean): string | null {
  let dir = startAbs.replace(/\/+$/, "") || "/";
  for (;;) {
    if (exists(`${dir}/.git`)) return dir;
    if (dir === "/") return null;
    const parent = dir.replace(/\/[^/]+$/, "");
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Sanitize a pi session ID into a single safe directory-name segment.
 * Standard UUIDv7 session IDs pass through unchanged; path separators, dots, and
 * control characters are replaced so an untrusted ID cannot traverse directories.
 */
export function encodeSessionScope(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^_+/, "");
  return safe || "unknown";
}

/**
 * The relative directory segment(s) a store lives under, or null for `scope:"global"`.
 * - "session": `sessions/<safe-sessionId>` when a session ID is present (falls back to
 *   `encodeCwdScope(cwd)` only when a stub host supplies no session ID).
 * - "git": `encodeCwdScope(gitRoot)` (falls back to `cwd` outside a git repo).
 * - "cwd": `encodeCwdScope(cwd)`.
 */
export function scopeKeyFor(
  cfg: Pick<GoldenConfig, "scope">,
  cwd: string,
  gitRoot: string | null,
  sessionId?: string | null,
): string | null {
  if (cfg.scope === "global") return null;
  if (cfg.scope === "session") {
    const id = typeof sessionId === "string" ? sessionId.trim() : "";
    if (id) return `sessions/${encodeSessionScope(id)}`;
    return encodeCwdScope(cwd);
  }
  if (cfg.scope === "git" && gitRoot) return encodeCwdScope(gitRoot);
  return encodeCwdScope(cwd);
}


// ---- golden store records ----

export type DecisionKind = "record" | "distill" | "churn" | "discard" | "checkpoint";

/** One immutable, append-only golden record. `seq` is the append index (monotonic). */
export interface GoldenEntry {
  seq: number;
  ts: number; // audit only — deliberately NOT rendered into the prompt (volatile)
  kind: DecisionKind;
  text: string; // for distill: the "hindsight"; for record: the durable decision
  spend: string[]; // toolCallIds the model declared spent by this commit (may be empty)
  /** checkpoint only: timestamp of the last message this checkpoint PURGED. The next
   *  checkpoint covers messages after it (the still-live final reply is excluded here and
   *  folded into the next checkpoint instead). */
  coveredTs?: number;
  /** checkpoint only: timestamp of the live final reply (text kept verbatim at the tail
   *  bottom, its thinking purged). Equals the purge-range end. */
  keepTs?: number;
}


/**
 * Undo for the JSONL store (HARD TRUNCATE, user-chosen 2026-10-15): drop the last n
 * non-empty lines, returning the remaining content and the removed raw lines. Pure —
 * archiving/writing are the adapter's job. Re-writing the file is what breaks
 * append-only purity here; the user weighed it against a soft-retract design and took
 * the simpler store. Single-writer-per-scope is assumed (withFileMutationQueue only
 * serializes within one process).
 */
export function truncateStoreContent(content: string, n: number): { keptText: string; removed: string[] } {
  const lines = content.split("\n").filter((l) => l.trim() !== "");
  const k = Math.min(Math.max(0, Math.floor(n)), lines.length);
  const removed = lines.slice(lines.length - k);
  const kept = lines.slice(0, lines.length - k);
  return { keptText: kept.length ? kept.map((l) => `${l}\n`).join("") : "", removed };
}

/** "/golden-undo 3 ..." -> 3; empty/garbage -> 1; an explicit "0" -> 0 (caller reports). */
export function parseUndoCount(args: string): number {
  const m = /^\s*(\d+)/.exec(args ?? "");
  if (!m) return 1;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) ? Math.max(0, n) : 1;
}

/** Set of toolCallIds declared spent across all golden entries. */
export function collectSpentIds(entries: GoldenEntry[]): Set<string> {
  const s = new Set<string>();
  for (const e of entries) for (const id of e.spend) s.add(id);
  return s;
}

// ---- shared message introspection (used by the counter and checkpoint planner) ----

function textBytes(m: { content?: unknown }): number {
  let n = 0;
  const arr = Array.isArray(m.content) ? (m.content as Content[]) : [];
  for (const c of arr) if (c && c.type === "text" && typeof c.text === "string") n += Buffer.byteLength(c.text, "utf8");
  return n;
}

function reasoningBytes(m: { content?: unknown }): number {
  let n = 0;
  const arr = Array.isArray(m.content) ? (m.content as AssistantBlock[]) : [];
  for (const b of arr) if (b && REASONING_TYPES.has(b.type) && typeof (b as ThinkingContent).thinking === "string")
    n += Buffer.byteLength((b as ThinkingContent).thinking as string, "utf8");
  return n;
}

function toolCallIdsOf(m: { content?: unknown }): string[] {
  const arr = Array.isArray(m.content) ? (m.content as AssistantBlock[]) : [];
  return arr
    .filter((b) => b && TOOLCALL_TYPES.has(b.type))
    .map((b) => (b as ToolCallBlock).id)
    .filter((x): x is string => typeof x === "string");
}

/** Hard cap on serialized evidence input (chars); middle-truncated beyond it. */
const EVIDENCE_INPUT_MAX_CHARS = 48_000;

/**
 * Rough "what the model sees" size in chars (text + reasoning + tool-call args + a small
 * per-message overhead) — divided by 4 this matches the mock harness's chars/token
 * heuristic. Used for the post-checkpoint context counter; always labeled "est".
 */
export function estimateContextChars(system: string, messages: AnyMessage[]): number {
  let n = Buffer.byteLength(system ?? "", "utf8") + 8;
  for (const m of messages) {
    n += 8;
    n += textBytes(m) + reasoningBytes(m);
    for (const b of (Array.isArray(m.content) ? (m.content as AssistantBlock[]) : [])) {
      if (b && TOOLCALL_TYPES.has(b.type)) {
        try { n += Buffer.byteLength(JSON.stringify((b as ToolCallBlock).arguments ?? ""), "utf8"); }
        catch { n += 64; }
      }
    }
  }
  return n;
}

/**
 * ENGINE-MEASURED anchor for "how full is the context": the prompt tokens that actually
 * sat in the KV cache for the last response (provider usage: input + cacheRead +
 * cacheWrite), plus the rendered system-prompt size at that point. Compaction triggers
 * must size from this instead of re-counting the raw chat window: the session store
 * intentionally keeps full message bodies that never reach the wire after a purge, and
 * pi's own threshold check falls back to chars/4 history estimates (or stale
 * pre-compaction usage) — both overestimate badly and re-trigger compaction when the
 * context is nowhere near full (findings §14).
 */
export interface KvAnchor {
  /** measured prompt tokens of the request that produced the anchor response */
  tokens: number;
  /** timestamp of that assistant message */
  ts: number;
  /** utf8 bytes of the rendered system prompt at anchor time */
  systemChars: number;
  /** serialized tool-schema bytes present in the measured request */
  toolSchemaBytes?: number;
}

/**
 * KV-anchored context size in tokens: the anchor + chars/4 of ONLY what was added since
 * (messages dated after the anchor + system-prompt growth). Never re-counts history that
 * was already measured. Falls back to the full history estimate before the first
 * measured response (cold start).
 */
export function estimateContextSize(
  system: string,
  messages: AnyMessage[],
  anchor: KvAnchor | undefined,
  toolSchemaBytes = 0,
): number {
  if (!anchor) return Math.ceil((estimateContextChars(system, messages) + toolSchemaBytes) / 4);
  let delta = Math.max(0, Buffer.byteLength(system ?? "", "utf8") - anchor.systemChars);
  delta += Math.max(0, toolSchemaBytes - (anchor.toolSchemaBytes ?? 0));
  for (const m of messages) {
    const ts = typeof m.timestamp === "number" ? m.timestamp : 0;
    if (ts > anchor.ts) delta += estimateContextChars("", [m]) - 8;
  }
  return anchor.tokens + Math.ceil(delta / 4);
}

/** 1234 -> "1.2k"; token-count formatting for counters. */
export function formatTokens(tok: number): string {
  const t = Math.max(0, Math.round(tok));
  return t >= 1000 ? `${(t / 1000).toFixed(1)}k` : String(t);
}

export interface CheckpointPiece { ts: number; text: string; }

export interface CheckpointPlan {
  /** last message ts this checkpoint purges (excludes the live reply) — next coverage floor */
  coveredTs: number;
  /** purge range end: INCLUDES the live reply (its thinking is purged, its text kept) */
  purgeThroughTs: number;
  /** the final reply to the user — stays verbatim at the tail bottom until the NEXT checkpoint */
  keepTextTs: number | undefined;
  toolCallIds: string[];
  callLines: string[];
  userTexts: CheckpointPiece[];
  replyTexts: CheckpointPiece[];
  evidenceInput: string;
  /** raw covered messages (including the keep message) for purge/snapshot use */
  coveredMessages: AnyMessage[];
  stats: { calls: number; thinkingBytes: number; outputBytes: number; textBytes: number };
}

function oneLine(v: unknown): string {
  let s: string;
  try { s = typeof v === "string" ? v : JSON.stringify(v); } catch { s = String(v); }
  return s.replace(/\s+/g, " ").trim();
}

function clampMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor((max - 24) / 2);
  return `${s.slice(0, half)}\n…[${s.length - 2 * half} chars elided]…\n${s.slice(s.length - half)}`;
}

/**
 * Plan one idle checkpoint over the messages newer than `coveredFromTs` (the previous
 * checkpoint's coveredTs, or -Infinity for the first one — which folds the whole
 * existing history, as intended for a resumed old session).
 *
 * The KEEP split: the last assistant message carrying text is the reply the user is
 * reading. It is excluded from the coveredTs boundary (so the NEXT checkpoint folds it)
 * but included in the purge range (its thinking is purged; its text stays verbatim).
 */
export function collectCheckpoint(
  messages: AnyMessage[],
  coveredFromTs: number,
  cfg: Pick<GoldenConfig, "callLineMaxChars">,
): CheckpointPlan {
  const inRange: { msg: AnyMessage; ts: number }[] = [];
  let carryTs = 0;
  for (const msg of messages) {
    const raw = msg.timestamp;
    const ts = typeof raw === "number" ? raw : carryTs;
    if (typeof raw === "number") carryTs = ts;
    if (ts > coveredFromTs) inRange.push({ msg, ts });
  }

  let keepIdx = -1;
  for (let i = inRange.length - 1; i >= 0; i--) {
    const m = inRange[i].msg;
    if (m.role === "assistant" && textBytes(m) > 0) { keepIdx = i; break; }
  }

  const toolCallIds: string[] = [];
  const callLines: string[] = [];
  const userTexts: CheckpointPiece[] = [];
  const replyTexts: CheckpointPiece[] = [];
  let thinkingBytes = 0, outputBytes = 0, textBytesTotal = 0;
  let maxAllTs = -Infinity, maxPurgedTs = -Infinity;

  for (let i = 0; i < inRange.length; i++) {
    const { msg, ts } = inRange[i];
    maxAllTs = Math.max(maxAllTs, ts);
    if (i !== keepIdx) maxPurgedTs = Math.max(maxPurgedTs, ts);
    const texts = (Array.isArray(msg.content) ? (msg.content as Content[]) : []).filter((c) => c && c.type === "text") as TextContent[];

    if (msg.role === "user" || (msg.role as string) === "compactionSummary") {
      for (const t of texts) { userTexts.push({ ts, text: t.text }); textBytesTotal += Buffer.byteLength(t.text, "utf8"); }
    } else if (msg.role === "assistant") {
      const m = msg as unknown as AssistantLike;
      thinkingBytes += reasoningBytes(m);
      for (const t of texts) {
        if (i !== keepIdx) replyTexts.push({ ts, text: t.text }); // the keep reply stays live; folded next checkpoint
        textBytesTotal += Buffer.byteLength(t.text, "utf8");
      }
      for (const id of toolCallIdsOf(m)) toolCallIds.push(id);
      for (const b of (Array.isArray(m.content) ? m.content : [])) {
        if (b && TOOLCALL_TYPES.has(b.type)) {
          const call = b as ToolCallBlock;
          const line = `- ${call.name ?? "tool"}: ${oneLine(call.arguments)}`;
          callLines.push(line.length > cfg.callLineMaxChars ? line.slice(0, cfg.callLineMaxChars - 1) + "…" : line);
        }
      }
    } else if (msg.role === "toolResult") {
      outputBytes += textBytes(msg);
    }
  }

  // the keep message's text is NOT folded into this checkpoint (it stays live at the tail)
  const keepPiece = keepIdx >= 0 ? inRange[keepIdx] : undefined;
  return {
    coveredTs: Number.isFinite(maxPurgedTs) ? maxPurgedTs : (Number.isFinite(maxAllTs) ? maxAllTs : coveredFromTs),
    purgeThroughTs: Number.isFinite(maxAllTs) ? maxAllTs : coveredFromTs,
    keepTextTs: keepPiece?.ts,
    toolCallIds,
    callLines,
    userTexts,
    replyTexts,
    evidenceInput: serializeEvidenceInput(inRange.map((x) => x.msg)),
    coveredMessages: inRange.map((x) => x.msg),
    stats: { calls: callLines.length, thinkingBytes, outputBytes, textBytes: textBytesTotal },
  };
}

/** Serialize the covered turn for the evidence-summary call (thinking + outputs included). */
function serializeEvidenceInput(messages: AnyMessage[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const arr = Array.isArray(msg.content) ? (msg.content as (Content | ThinkingContent | ToolCallBlock)[]) : [];
    for (const b of arr) {
      if (!b) continue;
      if (b.type === "text") parts.push(`[${msg.role}] ${(b as TextContent).text}`);
      else if (REASONING_TYPES.has(b.type)) parts.push(`[thinking] ${(b as ThinkingContent).thinking ?? ""}`);
      else if (TOOLCALL_TYPES.has(b.type)) {
        const call = b as ToolCallBlock;
        const tag = call.id ? ` #${call.id}` : "";
        parts.push(`[tool-call]${tag} ${call.name ?? "tool"} ${oneLine(call.arguments)}`);
      }
    }
    if (msg.role === "toolResult") {
      const tid = (msg as { toolCallId?: unknown }).toolCallId;
      const tag = typeof tid === "string" && tid ? ` #${tid}` : "";
      for (const c of (Array.isArray(msg.content) ? (msg.content as Content[]) : [])) {
        if (c && c.type === "text") parts.push(`[tool-output]${tag} ${c.text}`);
      }
    }
  }
  const joined = parts.join("\n");
  if (joined.length <= EVIDENCE_INPUT_MAX_CHARS) return joined;
  // Clamp each part individually first so every [tool-call] #id and [tool-output] #id
  // header survives instead of middle tools being deleted wholesale.
  const perPart = Math.max(240, Math.floor(EVIDENCE_INPUT_MAX_CHARS / Math.max(1, parts.length)));
  return clampMiddle(parts.map((p) => clampMiddle(p, perPart)).join("\n"), EVIDENCE_INPUT_MAX_CHARS);
}


/**
 * Splice a grown golden render into the run's rendered system prompt for the warm
 * prefill — byte-exact against what the next real request will send.
 *
 * - first checkpoint (`oldRender` empty): the run prompt had NO golden section yet; pi
 *   joins system-prompt sections with "\n\n", so append the whole wrapped section.
 * - growth: custom sections render LAST, so the new render must extend the old as a
 *   strict prefix and splices in before the closing tag.
 * Returns null when byte-exactness cannot be guaranteed (caller skips the prefill).
 */
export function spliceGoldenSection(runPrompt: string, oldRender: string, newRender: string): string | null {
  if (!newRender) return null;
  const suffix = "\n</golden>";
  if (!oldRender) return `${runPrompt}\n\n<golden>\n${newRender}\n</golden>`;
  // the run prompt must end with exactly the old render + closing tag (golden last AND
  // content identical), and the new render must extend the old as a strict prefix
  const tail = oldRender + suffix;
  if (!runPrompt.endsWith(tail) || !newRender.startsWith(oldRender)) return null;
  return runPrompt.slice(0, -tail.length) + newRender + suffix;
}

/**
 * Marker-swap fallback for `spliceGoldenSection`: replace whatever sits between pi's own
 * `<golden>` … `</golden>` tags in the run prompt with `newRender`. Unlike the splice, this
 * does NOT require the new render to be a strict prefix of the old one — the prefix check
 * proves KV-cache continuity, but warm prefill only needs the bytes pi will actually send
 * next, and pi re-renders the section from current entries inside these same tags.
 * That is what keeps prefill alive exactly when the splice gives up: after a cap overflow
 * (`renderPlatonic` drops head lines) or a `/golden-undo` (render shrinks).
 * Returns null when the markers are absent/ambiguous (we refuse to guess).
 */
export function replaceGoldenSection(runPrompt: string, newRender: string): string | null {
  if (!newRender) return null;
  const open = "\n<golden>\n";
  const close = "\n</golden>";
  const i = runPrompt.indexOf(open);
  if (i === -1 || runPrompt.lastIndexOf(open) !== i) return null; // absent or ambiguous
  const j = runPrompt.indexOf(close, i + open.length);
  if (j === -1 || runPrompt.lastIndexOf(close) !== j) return null; // absent or ambiguous
  return runPrompt.slice(0, i + open.length) + newRender + runPrompt.slice(j);
}

/**
 * Resolve the current tool loadout from the transcript's system messages, mirroring
 * pi-ai's getCurrentTools (toolsAdded in order, toolsRemoved deletes). The warm prefill
 * must send the same `tools` as the next real request or the prefix cache cannot hit —
 * extension tools like golden_recall are only added by a LATER system message patch.
 */
export function resolveToolLoadout(messages: AnyMessage[]): unknown[] {
  const tools = new Map<string, unknown>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    const m = message as unknown as { toolsAdded?: { name?: string }[]; toolsRemoved?: { name?: string }[] };
    for (const tool of m.toolsRemoved ?? []) if (tool?.name) tools.delete(tool.name);
    for (const tool of m.toolsAdded ?? []) if (tool?.name) tools.set(tool.name, tool);
  }
  return [...tools.values()];
}

// ---- LLM message projection (mirrors pi's core/messages.js convertToLlm) ----
// The package's `exports` map blocks importing it from an extension, and the warm prefill
// must serialize EXACTLY what the next real request sends — including how pi folds its
// custom transcript roles (compactionSummary/bashExecution/custom/branchSummary) into
// user messages. Copied verbatim; if pi changes these strings the prefill silently
// degrades to a cache miss (safe), so keep them in sync when updating pi.

export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;
export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;
export const BRANCH_SUMMARY_PREFIX = `The following is a summary of a branch that this conversation came back from:

<summary>
`;
export const BRANCH_SUMMARY_SUFFIX = `</summary>`;

function bashExecutionToText(m: Record<string, unknown>): string {
  let text = `Ran \`${m.command ?? ""}\`\n`;
  if (m.output) text += `\`\`\`\n${m.output}\n\`\`\``;
  else text += "(no output)";
  if (m.cancelled) text += "\n\n(command cancelled)";
  else if (m.exitCode !== null && m.exitCode !== undefined && m.exitCode !== 0) text += `\n\nCommand exited with code ${m.exitCode}`;
  if (m.truncated && m.fullOutputPath) text += `\n\n[Output truncated. Full output: ${m.fullOutputPath}]`;
  return text;
}

/** Project transcript messages onto the provider's LLM message shapes (never throws). */
export function toLlmMessages(messages: AnyMessage[]): AnyMessage[] {
  const out: AnyMessage[] = [];
  for (const m of messages) {
    switch (m.role) {
      case "bashExecution": {
        const x = m as unknown as Record<string, unknown>;
        if (x.excludeFromContext) continue;
        out.push({ role: "user", content: [{ type: "text", text: bashExecutionToText(x) }], timestamp: x.timestamp } as AnyMessage);
        continue;
      }
      case "custom": {
        const x = m as unknown as { content?: unknown; timestamp?: number };
        const content = typeof x.content === "string" ? [{ type: "text", text: x.content }] : (x.content ?? []);
        out.push({ role: "user", content, timestamp: x.timestamp } as AnyMessage);
        continue;
      }
      case "branchSummary": {
        const x = m as unknown as { summary?: string; timestamp?: number };
        out.push({ role: "user", content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + (x.summary ?? "") + BRANCH_SUMMARY_SUFFIX }], timestamp: x.timestamp } as AnyMessage);
        continue;
      }
      case "compactionSummary": {
        const x = m as unknown as { summary?: string; timestamp?: number };
        out.push({ role: "user", content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + (x.summary ?? "") + COMPACTION_SUMMARY_SUFFIX }], timestamp: x.timestamp } as AnyMessage);
        continue;
      }
      case "system":
      case "user":
      case "assistant":
      case "toolResult":
        out.push(m);
        continue;
      default:
        continue; // unknown roles are dropped, like pi's exhaustive default
    }
  }
  return out;
}
