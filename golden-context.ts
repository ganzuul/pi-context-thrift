/**
 * golden-context.ts — pi Extension adapter for in-flight golden context.
 *
 * This file is intentionally THIN: all real logic lives in golden-core.ts (unit-tested
 * without pi). Here we only wire pi's Extension API to those pure functions.
 *
 * Mechanism (see findings-golden-context.md):
 *   - golden (append-only, model-committed durable decisions) is injected as a
 *     *system-prompt section* (`sections.golden`) so pi keeps the leading prefix stable
 *     and only patches the section when it grows -> warm KV on a byte-identical prefix.
 *   - spent tool results are pruned, and (DISTILL) superseded reasoning is stripped, from the
 *     live message tail in the `context` event (before every LLM call). This slows the growth of
 *     *used* context -> more turns before a full compaction, less clutter. (It is NOT a runtime
 *     VRAM effect: the KV pool is fixed by --ctx-size; a smaller --ctx-size is a separate lever.)
 *   - commit_decision is a registered TOOL (the user-chosen structured signal).
 *
 * Discrete commands (the human-triggerable seam — also usable while pi is compacting,
 * when every non-command input is queued):
 *   /golden-status                  — store, config, spent ids, context usage
 *   /golden-render                  — the exact <golden> bytes the model sees
 *   /golden-commit [kind] [spend:ids] <text> — model-independent commit (triggers ejection)
 *   /golden-eject                   — dry-run: what would be ejected/stripped right now
 *
 * Install (isolated first): see README.md. Do NOT drop into the live ~/.pi/agent/extensions
 * until Gate A (cache-hit proof) is done.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Type } from "typebox";
// value imports — these are what the isolated test stubs out
import { buildSessionContext, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
// type-only imports — erased at runtime, so they need no stub
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";

import {
  applyContextEstimateCorrection,
  applyEjection,
  buildCheckpointText,
  buildEvidencePrompt,
  collectCheckpoint,
  collectSpentIds,
  contextPressureThreshold,
  describeEjection,
  EVIDENCE_SYSTEM_PROMPT,
  entryToJsonLine,
  estimateContextChars,
  estimateContextSize,
  filterEntriesForFork,
  findGitRoot,
  formatStatus,
  formatTokens,
  gatedCoverage,
  parseCommitArgs,
  parseConfig,
  parseGoldenLine,
  parseUndoCount,
  renderGoldenSection,
  replaceGoldenSection,
  resolveToolLoadout,
  scopeKeyFor,
  selectRenderedEntries,
  spliceGoldenSection,
  toLlmMessages,
  truncateStoreContent,
  type AnyMessage,
  type CheckpointCoverage,
  type CheckpointPlan,
  type DecisionKind,
  type GoldenConfig,
  type GoldenEntry,
  type KvAnchor,
} from "./golden-core.ts";

const GOLDEN_SECTION_NAME = "golden"; // systemPromptOptions.sections key

const CommitParams = Type.Object({
  decision: Type.Union(
    [Type.Literal("record"), Type.Literal("distill"), Type.Literal("churn"), Type.Literal("discard")],
    { description:
      "distill = replace a superseded turn's thinking+tool_output with this hindsight line (the core rule); " +
      "record = promote a durable decision; churn = note repeated no-progress; discard = drop noise." },
  ),
  text: Type.String({ description: "The distilled, self-contained hindsight/decision to persist in golden. Keep it short and re-derivable-free." }),
  spendToolCallIds: Type.Optional(
    Type.Array(Type.String(), { description: "toolCallIds whose thinking + output are now spent (extracted into `text` / superseded by a later action) and may be pruned from context." }),
  ),
});

/**
 * State is per pi process. A session-scoped store file keyed under the agent dir keeps the
 * golden log durable across reloads; cross-session portability (the whole point of golden)
 * lives in that file, read at session_start and appended on every commit.
 */
interface LiveState {
  cfg: GoldenConfig;
  entries: GoldenEntry[];
  seq: number;
  /** launch dir of the active session (used by `cwd`/`git` scopes and legacy fallbacks) */
  cwd: string;
  /** active pi session ID (used by default `session` scope) */
  sessionId: string;
  /** false when running under `--no-session` (in-memory SessionManager; skip disk store writes) */
  persisted: boolean;
  /** rendered system prompt of the active run (golden section included) — the prefill splice base */
  runSystemPrompt?: string | undefined;
  /** the golden section text as injected for the active run (strict prefix of any later render) */
  runGoldenRender?: string | undefined;
  /** ground truth from the last real provider request: the exact system bytes the engine
   *  received (the tools set already has its own resolver). The warm prefill rebuilds on
   *  THESE bytes — live replay proved `event.systemPrompt` is the pre-section-mutation
   *  render and contains no <golden> block, so reconstructing from it silently no-oped. */
  wireSystem?: string | undefined;
  /** one deferred warm-prefill re-check after a busy skip (see attemptWarm) */
  warmRetry?: ReturnType<typeof setTimeout> | undefined;
  /** bytes key of the last request we warmed — re-warming identical bytes is a no-op */
  lastWarmKey?: string | undefined;
  /** idle checkpointing is a background task; guard against overlap */
  ckptInFlight: boolean;
  /** the in-flight checkpoint run (session_before_compact waits on it to serialize) */
  ckptPromise?: Promise<void> | undefined;
  /** footer counter line for the last checkpoint (est, then measured) */
  lastCkptStatus?: string | undefined;
  lastCkptMeasured?: boolean;
  /** KV-anchored size: measured prompt tokens of the last response + its context —
   *  the authoritative "how full is the window" input for ALL compaction triggers
   *  (findings §14: sizing from raw chat history re-fires compaction falsely) */
  kvAnchor?: KvAnchor | undefined;
  /** monotonic generation bumped on reset/shutdown so background work stops on session swap */
  epoch: number;
  /** true once session_shutdown tears down this runtime */
  disposed: boolean;
  wireTools?: unknown[] | undefined;
  pendingContextEstimate?: { modelKey: string; tokens: number } | undefined;
  contextEstimateModelKey?: string | undefined;
  contextEstimateFactor: number;
  lastContextBudgetWarningModelKey?: string | undefined;
}

/**
 * Golden store path, scoped by `cfg.scope` (default `"session"`).
 *
 * - `"session"` -> `<agentDir>/golden-context/sessions/<safe-sessionId>/golden.jsonl`
 *   (falls back to `<--cwd-->` only when a stub host provides no session ID)
 * - `"cwd"` / `"git"` -> `<agentDir>/golden-context/<--dir-->/golden.jsonl`
 * - `"global"` -> `<agentDir>/golden-context/golden.jsonl`
 */
function resolveStorePath(cfg: GoldenConfig, cwd: string, sessionId?: string): string {
  const gitRoot = cfg.scope === "git" ? findGitRoot(cwd, existsSync) : null;
  const key = scopeKeyFor(cfg, cwd, gitRoot, sessionId);
  const rel = cfg.goldenStoreRel;
  const base = isAbsolute(rel) ? dirname(rel) : join(getAgentDir(), dirname(rel));
  return key ? join(base, key, basename(rel)) : join(base, basename(rel));
}

function loadConfig(): GoldenConfig {
  // Optional config file next to the store, or PI_GOLDEN_CONFIG path. Defaults are safe.
  const explicit = process.env.PI_GOLDEN_CONFIG;
  const candidates = explicit ? [explicit] : [join(getAgentDir(), "golden-context", "config.json")];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return parseConfig(JSON.parse(readFileSync(p, "utf8")));
    } catch {
      /* ignore malformed config, fall through to defaults */
    }
  }
  return parseConfig({});
}

function loadEntries(storePath: string): { entries: GoldenEntry[]; seq: number } {
  try {
    if (!existsSync(storePath)) return { entries: [], seq: 0 };
    const lines = readFileSync(storePath, "utf8").split("\n");
    const entries = lines.map(parseGoldenLine).filter((e): e is GoldenEntry => e !== null);
    const seq = entries.reduce((m, e) => Math.max(m, e.seq + 1), 0);
    return { entries, seq };
  } catch {
    return { entries: [], seq: 0 };
  }
}

/**
 * Reload a store, but compute the next `seq` from the HIGH-WATER MARK of BOTH the live
 * store and the undo archive (`golden.undone.jsonl` beside it). After /golden-undo pops
 * the top entry, a plain reload would rewind seq and let a new commit reuse a number the
 * archive already references — breaking "seq numbers never get reused" across restarts.
 */
function loadStoreWithWatermark(storePath: string): { entries: GoldenEntry[]; seq: number } {
  const cur = loadEntries(storePath);
  let seq = cur.seq;
  try {
    const undonePath = join(dirname(storePath), "golden.undone.jsonl");
    if (existsSync(undonePath)) {
      for (const l of readFileSync(undonePath, "utf8").split("\n")) {
        const e = parseGoldenLine(l);
        if (e) seq = Math.max(seq, e.seq + 1);
      }
    }
  } catch { /* watermark is best-effort; the store itself already loaded */ }
  return { entries: cur.entries, seq };
}

async function appendLine(storePath: string, line: string): Promise<void> {
  await withFileMutationQueue(storePath, async () => {
    await appendFile(storePath, line + "\n", "utf8");
  });
}

function ensureStoreDir(storePath: string): void {
  const dir = dirname(storePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/**
 * Request inspector: PI_GOLDEN_DUMP=1 (or =/path/to.jsonl) records the ACTUAL provider
 * request body — the exact bytes the model sees (system prompt, tools, post-purge
 * messages) — for every request: agent turns (via pi's before_provider_request hook),
 * plus our own evidence-summary and warm-prefill calls. Off by default; never mutates
 * the payload. This is the ground truth for "is the rewritten context what we expect".
 */
function dumpRequest(source: "agent" | "evidence" | "prefill", payload: unknown): void {
  const target = process.env.PI_GOLDEN_DUMP;
  if (!target) return;
  try {
    const path = target === "1" || target === "true" ? join(getAgentDir(), "golden-context", "requests.jsonl") : target;
    ensureStoreDir(path);
    void appendLine(path, JSON.stringify({ ts: Date.now(), source, payload })).catch(() => { /* best-effort */ });
  } catch {
    /* best-effort */
  }
}

export default function goldenContextExtension(pi: ExtensionAPI): void {
  const state: LiveState = {
    cfg: loadConfig(),
    entries: [],
    seq: 0,
    cwd: process.cwd(),
    sessionId: "",
    persisted: true,
    ckptInFlight: false,
    epoch: 0,
    disposed: false,
    contextEstimateFactor: 1,
  };

  /** Spent ids that the RENDERED golden can still justify: a spend recorded by an entry the
   *  byte cap dropped must not keep that tool result ejected (retention gate, findings §17). */
  const refresh = (): Set<string> => collectSpentIds(selectRenderedEntries(state.entries, state.cfg));

  function isStaleCtxError(err: unknown): boolean {
    return err instanceof Error && /ctx is stale|session replacement or reload/i.test(err.message);
  }

  function isCtxActive(ctx: ExtensionContext | undefined, epoch?: number): boolean {
    if (!ctx || state.disposed) return false;
    if (epoch !== undefined && epoch !== state.epoch) return false;
    try {
      // Probe getters wrapped by pi's ExtensionRunner.assertActive() before async/timer continuations.
      void ctx.sessionManager;
      void ctx.ui;
      return true;
    } catch (err) {
      if (isStaleCtxError(err)) return false;
      throw err;
    }
  }

  function resetTransientState(): void {
    state.epoch += 1;
    state.ckptInFlight = false;
    state.ckptPromise = undefined;
    if (state.warmRetry) {
      clearTimeout(state.warmRetry);
      state.warmRetry = undefined;
    }
    state.runSystemPrompt = undefined;
    state.runGoldenRender = undefined;
    state.wireSystem = undefined;
    state.lastWarmKey = undefined;
    state.lastCkptStatus = undefined;
    state.lastCkptMeasured = false;
    state.kvAnchor = undefined;
  }

  function extractCtxScope(ctx: unknown): { cwd?: string; sessionId?: string; persisted?: boolean } {
    const c = ctx as {
      cwd?: unknown;
      sessionManager?: {
        getCwd?: () => unknown;
        getSessionId?: () => unknown;
        getSessionFile?: () => unknown;
      };
    } | undefined;
    const sm = c?.sessionManager;
    const smCwd = typeof sm?.getCwd === "function" ? sm.getCwd() : undefined;
    const rawCwd = typeof smCwd === "string" && smCwd ? smCwd : c?.cwd;
    const cwd = typeof rawCwd === "string" && rawCwd ? rawCwd : undefined;
    const rawSid = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
    const sessionId = typeof rawSid === "string" && rawSid.trim() ? rawSid.trim() : undefined;
    const persisted = typeof sm?.getSessionFile === "function" ? Boolean(sm.getSessionFile()) : undefined;
    return { cwd, sessionId, persisted };
  }

  function currentStorePath(): string {
    return resolveStorePath(state.cfg, state.cwd, state.sessionId);
  }

  function reloadActiveStore(): void {
    if (!state.persisted) {
      state.entries = [];
      state.seq = 0;
      return;
    }
    const storePath = currentStorePath();
    ensureStoreDir(storePath);
    const { entries, seq } = loadStoreWithWatermark(storePath);
    state.entries = entries;
    state.seq = seq;
  }

  /**
   * When a new session is forked from an existing persisted session, seed its store
   * once with the parent's pre-fork entries (up to the branch timestamp) so compacted
   * checkpoints already referenced in the branched history stay available in `<golden>`.
   */
  function seedForkedStoreIfNeeded(event: unknown, ctx: unknown): void {
    if (state.cfg.scope !== "session" || !state.persisted || !state.sessionId) return;
    const storePath = currentStorePath();
    if (existsSync(storePath)) return;
    const c = ctx as {
      sessionManager?: {
        getHeader?: () => { parentSession?: unknown } | null;
        getBranch?: () => SessionEntry[];
      };
    } | undefined;
    const ev = event as { reason?: unknown; previousSessionFile?: unknown } | undefined;
    const headerParent = c?.sessionManager?.getHeader?.()?.parentSession;
    const parentFile =
      typeof headerParent === "string" && headerParent
        ? headerParent
        : ev?.reason === "fork" && typeof ev?.previousSessionFile === "string" && ev.previousSessionFile
          ? ev.previousSessionFile
          : undefined;
    if (!parentFile || !existsSync(parentFile)) return;
    try {
      const firstLine = readFileSync(parentFile, "utf8").split("\n", 1)[0];
      if (!firstLine) return;
      const parentHdr = JSON.parse(firstLine) as { type?: string; id?: string; cwd?: string };
      if (parentHdr.type !== "session" || typeof parentHdr.id !== "string" || !parentHdr.id) return;
      const parentStorePath = resolveStorePath(state.cfg, parentHdr.cwd || state.cwd, parentHdr.id);
      if (parentStorePath === storePath || !existsSync(parentStorePath)) return;

      const branch = typeof c?.sessionManager?.getBranch === "function" ? c.sessionManager.getBranch() : [];
      let maxBranchTs = Number.NEGATIVE_INFINITY;
      for (const e of branch) {
        const entry = e as { timestamp?: unknown; message?: { timestamp?: unknown } };
        if (typeof entry.message?.timestamp === "number") {
          maxBranchTs = Math.max(maxBranchTs, entry.message.timestamp);
        }
        if (typeof entry.timestamp === "string") {
          const parsed = Date.parse(entry.timestamp);
          if (Number.isFinite(parsed)) maxBranchTs = Math.max(maxBranchTs, parsed);
        }
      }
      const { entries: parentEntries } = loadStoreWithWatermark(parentStorePath);
      const kept = filterEntriesForFork(parentEntries, maxBranchTs);
      if (kept.length === 0) return;
      ensureStoreDir(storePath);
      writeFileSync(storePath, kept.map(entryToJsonLine).join("\n") + "\n", "utf8");
    } catch {
      /* best-effort fork seeding; never block session_start */
    }
  }

  /**
   * Adopt the active session/dir scope when hooks observe a change without a fresh
   * session_start (or when a host updates ctx between calls). Never drops an active
   * sessionId when a minimal caller omits sessionManager.
   */
  function adoptScope(ctx: unknown): boolean {
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    const prevKey = scopeKeyFor(state.cfg, state.cwd, null, state.sessionId);
    let nextCwd = state.cwd;
    let nextSessionId = state.sessionId;
    let nextPersisted = state.persisted;

    if (persisted !== undefined && persisted !== state.persisted) {
      nextPersisted = persisted;
    }
    if (state.cfg.scope === "session") {
      if (sessionId) {
        nextSessionId = sessionId;
        if (cwd) nextCwd = cwd;
      } else if (!state.sessionId && cwd) {
        nextCwd = cwd;
      }
    } else if (cwd && cwd !== state.cwd) {
      nextCwd = cwd;
    }

    const nextKey = scopeKeyFor(state.cfg, nextCwd, null, nextSessionId);
    const gitChanged = state.cfg.scope === "git" && nextCwd !== state.cwd;
    if (nextKey === prevKey && !gitChanged && nextPersisted === state.persisted) {
      if (cwd) state.cwd = cwd;
      return false;
    }

    state.cwd = nextCwd;
    state.sessionId = nextSessionId;
    state.persisted = nextPersisted;
    resetTransientState();
    reloadActiveStore();
    return true;
  }

  /** Shared commit path for the `commit_decision` tool, `/golden-commit`, and idle checkpoints. */
  async function commitEntry(kind: DecisionKind, text: string, spend: string[], coveredTs?: number, keepTs?: number): Promise<GoldenEntry> {
    const entry: GoldenEntry = {
      seq: state.seq++,
      ts: Date.now(),
      kind,
      text: text.trim(),
      spend: Array.isArray(spend) ? [...spend] : [],
      ...(coveredTs !== undefined ? { coveredTs } : {}),
      ...(keepTs !== undefined ? { keepTs } : {}),
    };
    if (state.persisted) {
      const storePath = currentStorePath();
      ensureStoreDir(storePath);
      await appendLine(storePath, entryToJsonLine(entry));
    }
    state.entries.push(entry);
    return entry;
  }

  /** Coverage floor of the newest checkpoint entry (cross-reload safe; -Infinity when none). */
  function checkpointFloor(): number {
    for (let i = state.entries.length - 1; i >= 0; i--) {
      const e = state.entries[i];
      if (e.kind === "checkpoint" && e.coveredTs !== undefined) return e.coveredTs;
    }
    return Number.NEGATIVE_INFINITY;
  }

  /** Purge coverage for the `context` hook, RETENTION-GATED: bands only for checkpoints the
   *  render currently keeps. Dropped checkpoints' ranges stay verbatim in the tail (§17). */
  function currentCoverage(): CheckpointCoverage | undefined {
    return gatedCoverage(state.entries, state.cfg);
  }

  /**
   * The LLM-visible message list for the live branch — pi's compaction-aware
   * `buildSessionContext` (the exact source of `agent.state.messages`), NOT raw entries:
   * when pi's own compaction ran, the raw entries would diverge from the real request.
   */
  function liveMessages(ctx: ExtensionContext): AnyMessage[] {
    return buildSessionContext(ctx.sessionManager.getBranch() as never).messages as unknown as AnyMessage[];
  }

  /**
   * Report output for commands. TUI gets a persistent panel via setWidget (long reports
   * like /golden-render don't fit a toast); every mode also gets a notify line, which is
   * what the headless RPC replay harness captures.
   */
  function report(ctx: ExtensionCommandContext, title: string, body: string): void {
    const lines = `${title}\n${body}`.split("\n");
    try {
      ctx.ui.setWidget("golden-report", lines);
    } catch {
      /* non-TUI modes have no widget surface */
    }
    try {
      ctx.ui.notify(lines.join("\n"), "info");
    } catch {
      /* output is best-effort */
    }
  }

  pi.on("session_start", async (event, ctx) => {
    state.disposed = false;
    state.cfg = loadConfig();
    const { cwd, sessionId, persisted } = extractCtxScope(ctx);
    const nextCwd = cwd ?? process.cwd();
    const nextSessionId = sessionId ?? "";
    const nextPersisted = persisted ?? true;
    const reason = (event as { reason?: unknown } | undefined)?.reason;
    const scopeChanged =
      nextCwd !== state.cwd ||
      nextSessionId !== state.sessionId ||
      nextPersisted !== state.persisted;
    if (scopeChanged || reason !== "reload") {
      resetTransientState();
    }
    state.cwd = nextCwd;
    state.sessionId = nextSessionId;
    state.persisted = nextPersisted;
    seedForkedStoreIfNeeded(event, ctx);
    reloadActiveStore();
  });

  pi.on("session_shutdown", () => {
    state.disposed = true;
    resetTransientState();
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (!state.cfg.enabled) return;
    adoptScope(ctx); // re-point if session/scope shifted without session_start
    // Capture the exact rendered prompt for the idle prefill FIRST (even when no golden
    // section exists yet — the FIRST checkpoint appends the whole wrapped section).
    state.runSystemPrompt = event.systemPrompt;
    const section = renderGoldenSection(state.entries, state.cfg);
    if (section) {
      // Mutate the *sections* map, not event.systemPrompt (a full replace = cache miss).
      event.systemPromptOptions.sections[GOLDEN_SECTION_NAME] = section;
      state.runGoldenRender = section;
    } else {
      state.runGoldenRender = "";
    }
  });

  pi.on("context", async (event, ctx: ExtensionContext) => {
    if (!state.cfg.enabled) return;
    adoptScope(ctx);
    const epoch = state.epoch;
    // IN-FLIGHT compaction — size from the KV-anchored, reserve-aware estimate (measured
    // last prompt + growth since), NOT the raw chat window: the store keeps full message
    // bodies that the purge keeps off the wire, so a history-based size would read "full"
    // while the KV cache is mostly empty and force checkpoints in a loop (findings §14).
    const sourceMessages = event.messages as AnyMessage[];
    const projected = toLlmMessages(sourceMessages);
    const tools = resolveToolLoadout(sourceMessages);
    const toolsForEstimate = tools.length ? tools : (state.wireTools ?? []);
    const toolSchemaBytes = Buffer.byteLength(JSON.stringify(toolsForEstimate), "utf8");
    const currentRender = renderGoldenSection(state.entries, state.cfg);
    const system = state.wireSystem
      ? replaceGoldenSection(state.wireSystem, currentRender) ?? state.wireSystem
      : spliceGoldenSection(state.runSystemPrompt ?? "", state.runGoldenRender ?? "", currentRender)
        ?? state.runSystemPrompt ?? "";
    const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
    if (state.contextEstimateModelKey !== modelKey) {
      state.contextEstimateModelKey = modelKey;
      state.contextEstimateFactor = 1;
      state.kvAnchor = undefined;
      state.pendingContextEstimate = undefined;
      state.lastContextBudgetWarningModelKey = undefined;
    }

    let spent = refresh();
    let coverage = currentCoverage();
    let res = applyEjection(sourceMessages, state.cfg, spent, coverage);
    const rawPreflightTok = estimateContextSize(system, toLlmMessages(res.messages), state.kvAnchor, toolSchemaBytes);
    const preflightTok = applyContextEstimateCorrection(
      rawPreflightTok,
      state.kvAnchor?.tokens ?? 0,
      state.contextEstimateFactor,
    );
    // Include the prompt's tool schemas and preserve room for response generation. The KV
    // anchor avoids recounting already-measured transcript; the measured correction factor
    // learns any persistent chars/token or provider-overhead gap from the last real request.
    let attemptedCheckpoint = false;
    let didCheckpoint = false;
    let pressureThreshold: number | undefined;
    if (state.cfg.autoCheckpoint && ctx.model?.contextWindow && ctx.model.contextWindow > 0) {
      const window = ctx.model.contextWindow;
      pressureThreshold = contextPressureThreshold(
        window,
        state.cfg.contextFullPct,
        state.cfg.contextOutputReserveTokens,
        state.cfg.contextSafetyMarginTokens,
      );
      if (preflightTok >= pressureThreshold) {
        attemptedCheckpoint = true;
        didCheckpoint = (await commitCheckpoint(ctx, projected, {
          prefill: false, requireCompletedTurn: false, force: true,
        }, epoch)) !== null;
        if (!isCtxActive(ctx, epoch)) return; // session swapped/shut down mid-await
        spent = refresh();
        coverage = currentCoverage();
        res = applyEjection(sourceMessages, state.cfg, spent, coverage);
      }
    }
    const purgedMessages = toLlmMessages(res.messages);
    const fullWireEstimate = Math.ceil((estimateContextChars(system, purgedMessages) + toolSchemaBytes) / 4);
    const anchoredWireEstimate = estimateContextSize(system, purgedMessages, state.kvAnchor, toolSchemaBytes);
    const wireEstimate = didCheckpoint
      ? applyContextEstimateCorrection(fullWireEstimate, 0, state.contextEstimateFactor)
      : Math.max(
        applyContextEstimateCorrection(fullWireEstimate, 0, state.contextEstimateFactor),
        applyContextEstimateCorrection(anchoredWireEstimate, state.kvAnchor?.tokens ?? 0, state.contextEstimateFactor),
      );
    if (modelKey && wireEstimate > 0) state.pendingContextEstimate = { modelKey, tokens: wireEstimate };
    if (attemptedCheckpoint && pressureThreshold !== undefined && wireEstimate >= pressureThreshold) {
      if (state.lastContextBudgetWarningModelKey !== modelKey) {
        try {
          ctx.ui.notify(
            `golden: post-checkpoint estimate ${formatTokens(wireEstimate)} tok still exceeds the ` +
            `${formatTokens(pressureThreshold)}-token input budget; this request may truncate`,
            "warning",
          );
        } catch { /* UI unavailable; the measured status remains available */ }
        state.lastContextBudgetWarningModelKey = modelKey;
      }
    } else {
      state.lastContextBudgetWarningModelKey = undefined;
    }
    // fire on any axis: collapsed outputs (ejected), stripped reasoning (DISTILL), or folded text
    if (res.ejected > 0 || res.reasoningStripped > 0 || res.textFolded > 0) return { messages: res.messages as never };
    // nothing changed this call
  });

  // ---- idle checkpointing: "our compaction" runs while the user reads ----
  //
  // The heavy work is deliberately fire-and-forget: pi awaits extension handlers inside
  // _emitAgentSettled() before the session reports idle, so awaiting the summary call here
  // would keep the session "busy" and the user's next prompt would queue instead of send.

  async function callEvidenceSummary(ctx: ExtensionContext, plan: CheckpointPlan): Promise<string> {
    const model = ctx.model;
    if (!model) throw new Error("no model selected");
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (auth.ok === false) throw new Error("no API key for the summary call");
    const stream = ctx.modelRegistry.streamSimple(model, {
      systemPrompt: EVIDENCE_SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content: [{ type: "text", text: buildEvidencePrompt(plan, state.cfg) }],
        timestamp: Date.now(),
      }],
    } as never, {
      maxTokens: state.cfg.summaryMaxTokens,
      reasoning: ctx.thinkingLevel ?? "low",
      cacheRetention: "none",
      timeoutMs: 20_000, // bounded: this call can run inside session_before_compact / the
                         // context hook — never reproduce pi's untimeouted-summarizer wedge
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      onPayload: (payload: unknown) => { dumpRequest("evidence", payload); },
    } as never);
    const res = await stream.result();
    // "the model can think for the summary but its reply should be capped, and only the
    // reply is kept, not that final thinking" — text blocks only, hard safety clamp.
    const text = (res.content ?? [])
      .filter((b) => b && b.type === "text")
      .map((b) => (b as { text?: string }).text ?? "")
      .join("\n")
      .trim();
    return text.slice(0, 4096);
  }

  /** Build the exact next-request body (system + post-purge messages + tools), or null
   *  when byte-exactness cannot be guaranteed. Also the source of the ctx counter. */
  function buildWarmRequest(ctx: ExtensionContext, epoch?: number): { system: string; messages: unknown[]; tools: unknown[] } | null {
    if (!isCtxActive(ctx, epoch)) return null;
    const cfg = state.cfg;
    const newRender = renderGoldenSection(state.entries, cfg); // includes the fresh checkpoint
    // PRIMARY base: the bytes the engine actually received last (wire capture). Swap the
    // golden block in place — pi re-renders it from the same entries between the same tags,
    // so swapped bytes = predicted bytes even after cap-overflow drops or undo shrink.
    // A wire prompt without a golden block yet gets the block appended (pi's wrap form).
    // FALLBACK base: pre-mutation runSystemPrompt via strict splice, then marker swap.
    // Everything refusing -> null -> no warm request (best-effort, never guess).
    const wireSys = state.wireSystem;
    let warmSystem: string | null =
      typeof wireSys === "string" && wireSys
        ? replaceGoldenSection(wireSys, newRender)
          ?? (wireSys.includes("<golden>") ? null : `${wireSys}\n\n<golden>\n${newRender}\n</golden>`)
        : null;
    if (!warmSystem) {
      warmSystem = spliceGoldenSection(state.runSystemPrompt ?? "", state.runGoldenRender ?? "", newRender)
        ?? replaceGoldenSection(state.runSystemPrompt ?? "", newRender);
    }
    if (!warmSystem) {
      if (process.env.PI_GOLDEN_DEBUG && isCtxActive(ctx, epoch)) {
        try { (ctx as { ui?: { notify?: (m: string, t?: string) => void } }).ui?.notify?.("golden prefill: skip: next bytes unproducible", "info"); } catch { /* no UI */ }
      }
      return null; // bytes not predictable -> skip
    }
    // purge exactly what the next real request will purge — in the REAL pipeline order:
    // pi runs our `context` hook on the raw transcript roles and only THEN projects
    // custom roles (compactionSummary etc.) to user messages via convertToLlm. Folding
    // after projection would fold compaction summaries the real request keeps verbatim.
    const all = liveMessages(ctx);
    const coverage = currentCoverage();
    const purged = applyEjection(all.filter((m) => m.role !== "system") as never, cfg, refresh(), coverage);
    const messages = toLlmMessages(purged.messages as never[]);

    // the tool loadout must serialize identically to the next request (resolve like pi-ai's
    // getCurrentTools — extension tools arrive via later system-message patches)
    const tools = resolveToolLoadout(all);
    if (tools.length === 0) return null;
    return { system: warmSystem, messages, tools };
  }

  /** Best-effort warm prefill of the post-checkpoint prefix while the user reads. */
  async function warmPrefill(
    ctx: ExtensionContext,
    req: { system: string; messages: unknown[]; tools: unknown[] },
    epoch?: number,
  ): Promise<void> {
    if (!isCtxActive(ctx, epoch)) return;
    const dbg = (why: string) => {
      if (process.env.PI_GOLDEN_DEBUG && isCtxActive(ctx, epoch)) {
        try { ctx.ui.notify(`golden prefill: ${why}`, "info"); } catch { /* best-effort */ }
      }
    };
    const model = ctx.model;
    if (!model) { dbg("skip: no model"); return; }
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!isCtxActive(ctx, epoch)) return;
    if (auth.ok === false) { dbg("skip: no api key"); return; }
    const stream = ctx.modelRegistry.streamSimple(model, {
      messages: [
        { role: "system", content: req.system, toolsAdded: req.tools, timestamp: Date.now() },
        ...(req.messages as never[]),
      ],
    } as never, {
      maxTokens: 1,
      cacheRetention: "none",
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      onPayload: (payload: unknown) => { dumpRequest("prefill", payload); },
    } as never);
    await stream.result(); // one-token reply; we only wanted the prefill side effect
    dbg("warm prefill sent");
  }

  /** Warm now, or once, deferred 3s. Dedup: identical predicted bytes are never re-warmed.
   *  The deferral exists because the settle checkpoint is fire-and-forget: by the time the
   *  evidence await lands, a scripted/automated driver may have made the session busy again
   *  (live replay proved the pre-fix version simply never fired). */
  async function attemptWarm(
    ctx: ExtensionContext,
    req: { system: string; messages: unknown[]; tools: unknown[] },
    epoch?: number,
  ): Promise<void> {
    if (!state.cfg.enabled || !state.cfg.prefillAfterCheckpoint) return;
    if (!isCtxActive(ctx, epoch)) return;
    const key = warmBytesKey(req);
    if (key === state.lastWarmKey) return;
    if (ctx.isIdle()) {
      state.lastWarmKey = key;
      await warmPrefill(ctx, req, epoch);
      return;
    }
    if (process.env.PI_GOLDEN_DEBUG && isCtxActive(ctx, epoch)) {
      try { ctx.ui.notify("golden prefill: deferred (busy), retry in 3s", "info"); } catch { /* no UI */ }
    }
    if (state.warmRetry) clearTimeout(state.warmRetry);
    state.warmRetry = setTimeout(() => {
      state.warmRetry = undefined;
      try {
        if (!state.cfg.enabled || !state.cfg.prefillAfterCheckpoint) return;
        if (!isCtxActive(ctx, epoch)) return;
        if (!ctx.isIdle()) {
          if (process.env.PI_GOLDEN_DEBUG && isCtxActive(ctx, epoch)) {
            try { ctx.ui.notify("golden prefill: skip: still busy", "info"); } catch { /* no UI */ }
          }
          return;
        }
        state.lastWarmKey = warmBytesKey(req);
        void warmPrefill(ctx, req, epoch).catch(() => { /* best-effort */ });
      } catch (err) {
        if (!isStaleCtxError(err) && process.env.PI_GOLDEN_DEBUG) {
          try { ctx.ui.notify(`golden prefill timer error: ${err instanceof Error ? err.message : String(err)}`, "warning"); } catch { /* best-effort */ }
        }
      }
    }, 3000);
  }

  function warmBytesKey(req: { system: string; messages: unknown[]; tools: unknown[] }): string {
    const stringify = (v: unknown) => { try { return JSON.stringify(v) ?? ""; } catch { return String(v); } };
    const s = req.system + "\u0000" + stringify(req.messages) + "\u0000" + stringify(req.tools);
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return `${s.length}:${h}`;
  }

  /**
   * Widened policy (user, 2026-10-15): EVERY settle warms the predicted next-request bytes,
   * whether or not a checkpoint folded. This is also how post-takeover compaction gets warmed:
   * the settle of the compacted turn has nothing left to fold, and attemptWarm's byte-dedup
   * keeps already-warmed bytes from being re-sent.
   */
  async function warmAtSettle(ctx: ExtensionContext, epoch?: number): Promise<void> {
    if (state.ckptInFlight || !isCtxActive(ctx, epoch)) return;
    const warmReq = buildWarmRequest(ctx, epoch);
    if (!warmReq) return; // buildWarmRequest already traced the reason under PI_GOLDEN_DEBUG
    await attemptWarm(ctx, warmReq, epoch);
  }

  /**
   * Commit one checkpoint over `messages` (LLM-projected). Shared by all three triggers:
   *  - idle (agent_settled): the proactive pass, prefill on,
   *  - in-flight (context hook, context-full): compacts THIS request before it goes out,
   *  - takeover (session_before_compact): what /compact and any pi trigger run.
   * Returns the committed entry, or null when there was nothing worth folding.
   */
  async function commitCheckpoint(
    ctx: ExtensionContext,
    messages: AnyMessage[],
    opts: { prefill: boolean; requireCompletedTurn: boolean; force: boolean },
    epoch?: number,
  ): Promise<GoldenEntry | null> {
    const cfg = state.cfg;
    const myEpoch = epoch ?? state.epoch;
    if (state.ckptInFlight || !isCtxActive(ctx, myEpoch)) return null;
    try {
      if (!ctx.model) return null;
      if (messages.length === 0) return null;
      // idle path never checkpoints an unfinished turn (error/aborted/length turns are
      // not evidence); the in-flight path MUST compact mid-run (toolUse is the norm there)
      if (opts.requireCompletedTurn) {
        const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant") as { stopReason?: string } | undefined;
        if (lastAssistant?.stopReason && lastAssistant.stopReason !== "stop") return null;
      }

      const plan = collectCheckpoint(messages, checkpointFloor(), cfg);
      if (plan.coveredMessages.length === 0) return null;
      if (!opts.force) {
        if (cfg.checkpointPolicy === "with-tools" && plan.toolCallIds.length === 0) return null;
      } else if (plan.stats.outputBytes + plan.stats.thinkingBytes + plan.stats.textBytes < 512) {
        return null; // forced (context-full / manual): only when folding actually saves
      }

      state.ckptInFlight = true;
      try {
        ctx.ui.setStatus?.("golden", "checkpointing…");
        const evidence = await callEvidenceSummary(ctx, plan);
        if (!isCtxActive(ctx, myEpoch)) return null; // session swapped/shut down mid-call: do not mutate new session
        const text = buildCheckpointText(plan, evidence);
        if (!text.trim()) return null;
        const entry = await commitEntry("checkpoint", text, plan.toolCallIds, plan.coveredTs, plan.keepTextTs);
        if (!isCtxActive(ctx, myEpoch)) return entry;
        // Context counter: the projected request size before/after the purge ("est"),
        // pushed to the footer the moment the checkpoint lands — pi's own counter stays
        // usage-anchored on the pre-purge request until the next response. When that
        // response arrives, message_end replaces the estimate with the MEASURED size.
        const warmReq = buildWarmRequest(ctx, myEpoch);
        if (warmReq) {
          const toolBytes = Buffer.byteLength(JSON.stringify(warmReq.tools), "utf8");
          const preChars = estimateContextChars(state.runSystemPrompt ?? "", toLlmMessages(liveMessages(ctx).filter((m) => m.role !== "system"))) + toolBytes;
          const postChars = estimateContextChars(warmReq.system, warmReq.messages as never[]) + toolBytes;
          const preTok = Math.ceil((preChars / 4) * state.contextEstimateFactor);
          const postTok = Math.ceil((postChars / 4) * state.contextEstimateFactor);
          state.lastCkptStatus = `ckpt [${entry.seq}] · est ${formatTokens(preTok)}→${formatTokens(postTok)} tok`;
          state.lastCkptMeasured = false;
          ctx.ui.setStatus?.("golden", state.lastCkptStatus);
          if (opts.prefill) await attemptWarm(ctx, warmReq, myEpoch);
        } else {
          state.lastCkptStatus = `ckpt [${entry.seq}] committed`;
          state.lastCkptMeasured = false;
          ctx.ui.setStatus?.("golden", state.lastCkptStatus);
        }
        return entry;
      } finally {
        if (myEpoch === state.epoch) state.ckptInFlight = false;
        if (isCtxActive(ctx, myEpoch)) {
          try { ctx.ui.setStatus?.("golden", undefined); } catch { /* stale ctx */ }
        }
      }
    } catch (err) {
      if (isStaleCtxError(err) || !isCtxActive(ctx, myEpoch)) return null;
      const message = err instanceof Error ? err.message : String(err);
      try { ctx.ui.notify(`golden checkpoint skipped: ${message}`, "warning"); } catch { /* best-effort */ }
      return null;
    }
  }

  async function runCheckpoint(ctx: ExtensionContext, epoch: number): Promise<void> {
    if (!isCtxActive(ctx, epoch) || !ctx.isIdle()) return; // pi is compacting/streaming or session closed
    const messages = toLlmMessages(liveMessages(ctx));
    const entry = await commitCheckpoint(ctx, messages, { prefill: true, requireCompletedTurn: true, force: false }, epoch);
    if (!isCtxActive(ctx, epoch)) return;
    // widened policy: a settle that folded NOTHING still warms (attemptWarm dedups identical
    // bytes, so the folded case above — which already warmed — is not re-warmed here)
    if (!entry) await warmAtSettle(ctx, epoch);
  }

  pi.on("agent_settled", (_event, ctx: ExtensionContext) => {
    if (!state.cfg.enabled || !state.cfg.autoCheckpoint) return;
    adoptScope(ctx);
    if (state.ckptInFlight) return;
    const epoch = state.epoch;
    const p = runCheckpoint(ctx, epoch)
      .catch((err) => {
        if (isStaleCtxError(err) || !isCtxActive(ctx, epoch)) return;
        const message = err instanceof Error ? err.message : String(err);
        try { ctx.ui.notify(`golden checkpoint skipped: ${message}`, "warning"); } catch { /* best-effort */ }
      })
      .finally(() => { if (state.ckptPromise === p) state.ckptPromise = undefined; }); // fire-and-forget on purpose (see note above)
    state.ckptPromise = p;
  });

  /**
   * Takeover of pi's compaction entry points (`/compact`, threshold, overflow — whatever
   * reaches session_before_compact): instead of pi's rewrite + untimeouted summarizer,
   * run OUR compaction. The result keeps pi's machinery happy (CompactionEntry + kept
   * entries) while the content lives in golden: the summary is a short pointer to the
   * `<golden>` section, and only the live reply is kept verbatim. When an idle checkpoint
   * just covered everything, there is nothing to fold — cancel instead of summarizing
   * empty history. Set takeoverCompaction:false to A/B against pi's built-in behavior.
   */
  pi.on("session_before_compact", async (event, ctx: ExtensionContext) => {
    if (!state.cfg.enabled || !state.cfg.takeoverCompaction) return; // pi's compaction runs as-is
    adoptScope(ctx);
    const epoch = state.epoch;
    const inflight = state.ckptPromise;
    if (inflight) {
      await Promise.race([inflight, new Promise((r) => setTimeout(r, 10_000))]);
    }
    if (!isCtxActive(ctx, epoch)) return { cancel: true };
    const branchEntries = (event as { branchEntries?: SessionEntry[] }).branchEntries ?? ctx.sessionManager.getBranch();
    const branchMessages = buildSessionContext(branchEntries as never).messages as unknown as AnyMessage[];
    const messages = toLlmMessages(branchMessages);

    // pi's "threshold" reason is produced by its history-based sizing: stale
    // pre-compaction usage on kept entries, or chars/4 over the raw chat window when
    // usage is missing/errored (findings §14 — reproduced: 86k "tokens" while the real
    // KV prompt was ~6k). Before force-folding anything, re-check against the
    // KV-anchored size; if the window isn't actually near full, cancel instead of
    // compounding pi's false positive with checkpoint spam. "manual" (/compact) and
    // "overflow" (the engine itself refused) always proceed — real intent, real need.
    if ((event as { reason?: string }).reason === "threshold") {
      const window = ctx.model?.contextWindow ?? 0;
      const tools = resolveToolLoadout(branchMessages);
      const toolsForEstimate = tools.length ? tools : (state.wireTools ?? []);
      const toolSchemaBytes = Buffer.byteLength(JSON.stringify(toolsForEstimate), "utf8");
      const currentRender = renderGoldenSection(state.entries, state.cfg);
      const system = state.wireSystem
        ? replaceGoldenSection(state.wireSystem, currentRender) ?? state.wireSystem
        : state.runSystemPrompt ?? "";
      const anchored = applyContextEstimateCorrection(
        estimateContextSize(system, messages, state.kvAnchor, toolSchemaBytes),
        state.kvAnchor?.tokens ?? 0,
        state.contextEstimateFactor,
      );
      const threshold = contextPressureThreshold(
        window,
        state.cfg.contextFullPct,
        state.cfg.contextOutputReserveTokens,
        state.cfg.contextSafetyMarginTokens,
      );
      if (window > 0 && anchored < threshold) {
        if (process.env.PI_GOLDEN_DEBUG) {
          try { ctx.ui.notify(`golden: cancelled pi threshold compaction — KV-anchored ${Math.round(anchored)} tok < ${Math.round(threshold)}-token budget threshold`, "info"); } catch { /* UI absent */ }
        }
        return { cancel: true };
      }
    }

    const entry = await commitCheckpoint(ctx, messages, { prefill: false, requireCompletedTurn: false, force: true }, epoch);
    if (!entry || !isCtxActive(ctx, epoch)) return { cancel: true };

    // pi keeps entries from firstKeptEntryId onward verbatim -> the live reply entry.
    let firstKeptEntryId: string | undefined;
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      const e = branchEntries[i] as { id?: string; type?: string; message?: { role?: string; timestamp?: number } };
      if (e.type === "message" && e.message?.role === "assistant" && e.id &&
          (entry.keepTs === undefined || e.message.timestamp === entry.keepTs)) {
        firstKeptEntryId = e.id;
        break;
      }
    }
    if (!firstKeptEntryId) {
      for (let i = branchEntries.length - 1; i >= 0; i--) {
        const id = (branchEntries[i] as { id?: string }).id;
        if (id) { firstKeptEntryId = id; break; }
      }
    }
    if (!firstKeptEntryId) return { cancel: true };

    const tokensBefore = (event as { preparation?: { tokensBefore?: number } }).preparation?.tokensBefore ?? 0;
    return {
      compaction: {
        summary:
          `Golden checkpoint [${entry.seq}]: this history was folded into the <golden> system-prompt section ` +
          `(tool calls line-by-line + evidence summary preserved there, full text in the golden store).`,
        firstKeptEntryId,
        tokensBefore,
        usage: undefined,
        details: { readFiles: [], modifiedFiles: [] },
      },
    };
  });

  // Context counter, measured: once the next response lands, its usage is the engine's
  // real prompt count for the purged request — replace the estimate with that number.
  pi.on("message_end", (event, ctx: ExtensionContext) => {
    if (!state.cfg.enabled) return;
    const m = event.message as {
      role?: string; timestamp?: number;
      usage?: { input?: number; cacheRead?: number; cacheWrite?: number };
    };
    // KV anchor: prompt tokens of THIS response's request = what actually sat in the KV
    // cache (input + cached read/write). Recorded before the counter gate — it feeds the
    // compaction triggers on every response, checkpoint or not.
    const promptTok = m.role === "assistant" && m.usage
      ? (m.usage.input ?? 0) + (m.usage.cacheRead ?? 0) + (m.usage.cacheWrite ?? 0)
      : 0;
    if (promptTok > 0) {
      const modelKey = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      const pending = state.pendingContextEstimate;
      if (pending && pending.modelKey === modelKey && pending.tokens > 0) {
        const observedFactor = promptTok / pending.tokens;
        // Bound adaptation so one anomalous usage report cannot permanently over-trigger compaction.
        state.contextEstimateFactor = Math.max(state.contextEstimateFactor, Math.min(2, observedFactor));
      }
      state.pendingContextEstimate = undefined;
      state.kvAnchor = {
        tokens: promptTok,
        ts: m.timestamp ?? Date.now(),
        systemChars: Buffer.byteLength(state.wireSystem ?? state.runSystemPrompt ?? "", "utf8"),
        toolSchemaBytes: Buffer.byteLength(JSON.stringify(state.wireTools ?? []), "utf8"),
      };
    }
    if (!state.lastCkptStatus || state.lastCkptMeasured) return;
    if (promptTok <= 0) return;
    state.lastCkptMeasured = true;
    state.lastCkptStatus = `${state.lastCkptStatus} · measured ${formatTokens(promptTok)} tok`;
    ctx.ui.setStatus?.("golden", state.lastCkptStatus);
  });

  // request inspector (PI_GOLDEN_DUMP): observe, never mutate. Also captures the WIRE ground
  // truth (system bytes + tools of the last real agent request) for the warm prefill.
  pi.on("before_provider_request", (event) => {
    dumpRequest("agent", event.payload);
    const p = event.payload as { messages?: { role?: string; content?: unknown }[]; tools?: unknown[] } | undefined;
    if (Array.isArray(p?.tools)) state.wireTools = p.tools;
    const first = p?.messages?.[0];
    if (first && (first.role === "system" || first.role === "developer")
      && typeof first.content === "string" && first.content
      && Array.isArray(p?.tools) && p.tools.length > 0) {
      state.wireSystem = first.content;
    }
  });

  pi.registerTool({
    name: "commit_decision",
    label: "Commit decision to golden",
    description:
      "Record a durable decision/fact into append-only golden context, mark churn, or discard noise. " +
      "Optionally list toolCallIds whose output is now spent and can be pruned from context. " +
      "Use sparingly — only information that must survive the compaction filter.",
    promptSnippet: "Persist a durable decision or spend tool output into golden context.",
    parameters: CommitParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx): Promise<never> {
      adoptScope(ctx);
      const kind: DecisionKind = params.decision;
      const entry = await commitEntry(
        kind,
        params.text ?? "",
        Array.isArray(params.spendToolCallIds) ? params.spendToolCallIds : [],
      );
      const spentNote = entry.spend.length ? ` Marked ${entry.spend.length} tool output(s) spent.` : "";
      return {
        content: [{ type: "text", text: `Golden committed [${entry.seq}] ${entry.kind}. Takes effect next turn.${spentNote}` }],
        details: { seq: entry.seq, kind: entry.kind, spend: entry.spend },
      } as never;
    },
  });

  // ---- discrete commands (human-triggerable seam) ----

  pi.registerCommand("golden-status", {
    description: "Show golden-context state (store, config, spent toolCallIds, context usage)",
    handler: async (_args, ctx) => {
      adoptScope(ctx);
      const storePath = state.persisted ? currentStorePath() : `in-memory (${state.sessionId || "no-session"})`;
      const usage = ctx.getContextUsage();
      const rendered = selectRenderedEntries(state.entries, state.cfg);
      report(ctx, "golden-status", formatStatus({
        enabled: state.cfg.enabled,
        storePath,
        entryCount: state.entries.length,
        seq: state.seq,
        spentIds: [...refresh()],
        lastEntry: state.entries[state.entries.length - 1],
        cfg: state.cfg,
        ckptLine: state.lastCkptStatus,
        renderKept: rendered.length,
        renderTotal: state.entries.filter((e) => e.kind !== "discard").length,
        usageLine: usage
          ? `${usage.tokens ?? "?"}/${usage.contextWindow} (${usage.percent !== null && usage.percent !== undefined ? usage.percent.toFixed(1) + "%" : "n/a"})`
          : undefined,
      }));
    },
  });

  pi.registerCommand("golden-render", {
    description: "Show the exact <golden> section bytes injected into the system prompt",
    handler: async (_args, ctx) => {
      adoptScope(ctx);
      const section = renderGoldenSection(state.entries, state.cfg);
      const body = section
        ? `${Buffer.byteLength(section, "utf8")} bytes (append-only: committed lines never change)\n\n${section}`
        : "(empty — no entries yet)";
      report(ctx, "golden-render", body);
    },
  });

  pi.registerCommand("golden-commit", {
    description: "Commit a golden entry by hand: /golden-commit [record|distill|churn|discard] [spend:id1,id2] <text>",
    handler: async (args, ctx) => {
      adoptScope(ctx);
      const { kind, text, spend } = parseCommitArgs(args);
      if (!text) {
        report(ctx, "golden-commit", "usage: /golden-commit [record|distill|churn|discard] [spend:id1,id2] <text>");
        return;
      }
      const entry = await commitEntry(kind, text, spend);
      const spentNote = entry.spend.length ? ` — ${entry.spend.length} tool output(s) now spent (ejected on next request)` : "";
      ctx.ui.notify(`Golden committed [${entry.seq}] ${entry.kind}${spentNote}`, "info");
    },
  });

  pi.registerCommand("golden-eject", {
    description: "Dry-run: report what would be ejected/stripped/folded from the transcript right now",
    handler: async (_args, ctx) => {
      adoptScope(ctx);
      // Transcript view of the live branch: message entries in order (the `context` hook
      // sees the same messages just before each LLM call; this never modifies anything).
      const entries: SessionEntry[] = ctx.sessionManager.getBranch();
      const messages = entries
        .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message")
        .map((e) => e.message as never);
      const plan = describeEjection(messages, state.cfg, refresh(), currentCoverage());
      if (plan.items.length === 0) {
        report(ctx, "golden-eject", "nothing to do — no spent toolCallIds outside the protected tail" +
          ` (autoEject=${state.cfg.autoEjectOldToolResults}, tailKeep=${state.cfg.tailKeepToolResults})`);
        return;
      }
      const lines = plan.items.map((it) =>
        `#${it.index} ${it.action} ${it.toolName ?? ""}${it.toolCallId ? " " + it.toolCallId.slice(0, 8) : ""} (~${it.bytes}B)`);
      report(ctx, "golden-eject",
        `would change ${plan.items.length} message(s): ${plan.ejected} result(s) ejected, ` +
        `${plan.reasoningStripped} reasoning block(s) stripped, ${plan.textFolded} text block(s) folded, ~${plan.bytesRemoved}B removed\n` + lines.join("\n"));
    },
  });

  /**
   * Hard-truncate undo (user-chosen over soft-retract, 2026-10-15): rewrite the store
   * without its last N lines; the popped lines are ARCHIVED to golden.undone.jsonl
   * (nothing is ever destroyed). Because ejection/coverage is recomputed from entries
   * on every request, popping a checkpoint makes everything it purged reappear on the
   * next wire — that is the actual "undo" the user sees. Seq never rewinds: a later
   * commit cannot reuse an undone number (the archive references them).
   */
  pi.registerCommand("golden-undo", {
    description: "Undo golden entries: /golden-undo [n] (default 1). Store is truncated; popped lines go to golden.undone.jsonl. Popping a checkpoint restores its purged content next request.",
    handler: async (args, ctx) => {
      adoptScope(ctx);
      if (!state.cfg.enabled) { ctx.ui.notify("golden-undo: extension disabled", "warning"); return; }
      const n = parseUndoCount(args ?? "");
      if (n === 0) { ctx.ui.notify("golden-undo: nothing to undo (n=0)", "info"); return; }
      if (state.ckptInFlight || state.ckptPromise) {
        ctx.ui.notify("golden-undo: a checkpoint is being committed — retry after it lands", "warning");
        return;
      }
      if (!state.persisted) {
        const k = Math.min(n, state.entries.length);
        if (k === 0) { ctx.ui.notify("golden-undo: nothing to undo (store empty)", "info"); return; }
        const removed = state.entries.slice(state.entries.length - k);
        state.entries = state.entries.slice(0, state.entries.length - k);
        const what = removed.map((e) => `[${e.seq}] ${e.kind}`).join(", ");
        const restoreNote = removed.some((e) => e.kind === "checkpoint")
          ? " — purge coverage lifted; messages still in the live branch reappear next request"
            + " (entries pi already sealed into a compaction stay sealed)"
          : "";
        ctx.ui.notify(`golden-undo: Undid ${removed.length} entr${removed.length === 1 ? "y" : "ies"}: ${what}${restoreNote} (in-memory session; no disk archive)`, "info");
        return;
      }
      const storePath = currentStorePath();
      if (!existsSync(storePath)) { ctx.ui.notify("golden-undo: nothing to undo (no store yet)", "info"); return; }
      const undonePath = join(dirname(storePath), "golden.undone.jsonl");
      let removed: GoldenEntry[] = [];
      await withFileMutationQueue(storePath, async () => {
        const cut = truncateStoreContent(readFileSync(storePath, "utf8"), n);
        if (cut.removed.length === 0) return;
        appendFileSync(undonePath, cut.removed.map((l) => `${l}\n`).join(""), "utf8");
        writeFileSync(storePath, cut.keptText, "utf8");
        removed = cut.removed.map(parseGoldenLine).filter((e): e is GoldenEntry => e !== null);
      });
      if (removed.length === 0) { ctx.ui.notify("golden-undo: nothing to undo (store empty)", "info"); return; }
      const { entries, seq } = loadStoreWithWatermark(storePath);
      state.entries = entries;
      state.seq = Math.max(state.seq, seq); // monotonic across undos + restarts (archive watermark)
      const what = removed.map((e) => `[${e.seq}] ${e.kind}`).join(", ");
      const restoreNote = removed.some((e) => e.kind === "checkpoint")
        ? " — purge coverage lifted; messages still in the live branch reappear next request"
          + " (entries pi already sealed into a compaction stay sealed)"
        : "";
      // Transient notify, NOT report(): report() pins its text into the persistent
      // "golden-report" panel (intended for long reports like /golden-render; nothing clears
      // it until the next report). A one-shot confirmation belongs beside /golden-commit's.
      ctx.ui.notify(`golden-undo: Undid ${removed.length} entr${removed.length === 1 ? "y" : "ies"}: ${what}${restoreNote} — archived to ${undonePath}`, "info");
    },
  });
}
