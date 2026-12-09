/**
 * Shared runtime state and status-line reporter for the pi adapter.
 * No `node:fs` here — all disk I/O lives in `./store.ts`.
 */

import { buildSessionContext, type ExtensionCommandContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { StatusBoard, type StatusSeverity } from "../status-board.ts";
import {
  collectSpentIds,
  formatTokens,
  type AnyMessage,
  type GoldenConfig,
  type GoldenEntry,
  type KvAnchor,
} from "../golden-core.ts";
import {
  coverageFromPlatonic,
  factsFromEntries,
  renderPlatonicView,
  safeUi,
  type GateResult,
  type GoldenFact,
  type PlatonicConfig,
  type RenderView,
  type TaskRecord,
} from "../platonic-core.ts";

export const GOLDEN_SECTION_NAME = "golden";

export function msgText(m: AnyMessage): string {
  const arr = Array.isArray(m.content) ? m.content : [];
  return (arr as { type?: string; text?: string }[])
    .filter((b) => b?.type === "text" && typeof b?.text === "string")
    .map((b) => b.text as string)
    .join("");
}

export interface PEntry extends GoldenEntry {
  facts?: GoldenFact[];
  payloads?: Record<string, string>;
  gate?: { allow: boolean; score: number; k: number; reasons: string[]; [k: string]: unknown };
}

export type EvidenceOutcome = "committed" | "gated" | "timeout" | "error" | "aborted";
export type AbortReason = "user_input" | "compact" | "superseded" | "shutdown" | "session" | "timeout";

export interface ActiveCkpt {
  gen: number;
  mode: "knowledge" | "emergency";
  controller: AbortController;
  abortReason?: AbortReason;
}

export interface EvidenceTotals {
  calls: number;
  byOutcome: Partial<Record<EvidenceOutcome, number>>;
  wallMs: number;
  input: number;
  output: number;
  cost: number;
  /** calls whose provider returned no usage (aborted/timed out/local server) — never shown as 0 tok */
  usageUnknown: number;
}

export function emptyEvidenceTotals(): EvidenceTotals {
  return { calls: 0, byOutcome: {}, wallMs: 0, input: 0, output: 0, cost: 0, usageUnknown: 0 };
}

export function addEvidence(
  t: EvidenceTotals,
  r: { outcome: EvidenceOutcome; wallMs: number; usageKnown: boolean; input?: number | null; output?: number | null; cost?: number | null },
): void {
  t.calls++;
  t.byOutcome[r.outcome] = (t.byOutcome[r.outcome] ?? 0) + 1;
  t.wallMs += r.wallMs;
  if (r.usageKnown) { t.input += Number(r.input ?? 0); t.output += Number(r.output ?? 0); t.cost += Number(r.cost ?? 0); }
  else t.usageUnknown++;
}

export function evidenceSummary(t: EvidenceTotals): string {
  if (!t.calls) return "";
  const oc = (["committed", "gated", "timeout", "error", "aborted"] as const)
    .filter((k) => t.byOutcome[k]).map((k) => `${t.byOutcome[k]} ${k}`).join(", ");
  const tok = t.input + t.output;
  const usage = t.usageUnknown === t.calls ? "usage unknown"
    : `${formatTokens(tok)} tok${t.usageUnknown ? ` (+${t.usageUnknown} unmetered)` : ""}${t.cost > 0 ? ` · $${t.cost.toFixed(4)}` : ""}`;
  return `${t.calls} call${t.calls === 1 ? "" : "s"} (${oc}) · ${(t.wallMs / 1000).toFixed(1)}s · ${usage}`;
}

export class EvidenceFailure extends Error {
  constructor(
    readonly outcome: "timeout" | "error" | "aborted",
    message: string,
    readonly usage?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export type EvidenceContext = {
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

export interface State {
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
  /** Set when loading the store failed with an I/O error; blocks appends so seq never restarts at 0. */
  storeReadOnly: boolean;
  loadError?: string;
  corruptLines: number;
  /** Bumped whenever the session scope changes; in-flight async work from an older epoch must not commit. */
  epoch: number;
  /** The single checkpoint currently running (if any). Identity-checked on release. */
  active?: ActiveCkpt;
  ckptGen: number;
  evidence: EvidenceTotals;
  lastCkptStatus?: string;
  lastGate?: GateResult;
  lastCompactAt?: number;
  lastEmergencyAt?: number;
  outputTruncStreak: number;
  lastStatus?: string;
  task?: TaskRecord;
  deadEnds: Set<string>;
  toolCallSigs: Map<string, string>;
  kvAnchor?: KvAnchor;
  contextEstimateFactor: number;
  contextEstimateModelKey?: string;
  pendingContextEstimate?: { modelKey: string; tokens: number };
}

type StatusUi = { setStatus?: (key: string, value?: string) => void } | undefined;

export class StatusReporter {
  readonly board = new StatusBoard();
  private lastUi: StatusUi;
  private statusTimer: ReturnType<typeof setTimeout> | undefined;

  publish(ctx?: unknown): void {
    const ui = (ctx ? safeUi(ctx as { ui?: StatusUi }) : undefined) ?? this.lastUi;
    if (!ui) return;
    this.lastUi = ui;
    try { ui.setStatus?.("golden", this.board.render()); } catch { this.lastUi = undefined; /* stale ctx */ }
    if (this.statusTimer) { clearTimeout(this.statusTimer); this.statusTimer = undefined; }
    const next = this.board.nextExpiryIn();
    if (next !== undefined) {
      this.statusTimer = setTimeout(() => { this.statusTimer = undefined; this.publish(); }, next + 5);
      (this.statusTimer as { unref?: () => void }).unref?.();
    }
  }

  say(ctx: unknown, key: string, text: string, severity: StatusSeverity = "info", ttlMs?: number): void {
    this.board.post(key, { text, severity, ttlMs });
    this.publish(ctx);
  }

  refreshScope(state: Pick<State, "persisted" | "cfg" | "sessionId">, ctx?: unknown): void {
    if (!state.persisted) {
      this.board.post("scope", { text: "store: memory-only (this session is not saved)", severity: "warn" });
    } else if (state.cfg.scope === "session" && !state.sessionId) {
      this.board.post("scope", { text: "store: shared by cwd (no session id) — context may mix across sessions", severity: "warn" });
    } else {
      this.board.clear("scope");
    }
    this.publish(ctx);
  }
}

export function reportWidget(ctx: ExtensionCommandContext, title: string, body: string): void {
  const lines = `${title}\n${body}`.split("\n");
  try { ctx.ui.setWidget("golden-report", lines); } catch { /* no widget */ }
  try { ctx.ui.notify(lines.join("\n"), "info"); } catch { /* no notify */ }
}

export function extractCtxScope(ctx: unknown): { cwd?: string; sessionId?: string; persisted?: boolean } {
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

export function resolvePersisted(persisted: boolean | undefined, _sessionId: string): boolean {
  return persisted ?? true;
}

export function liveMessages(ctx: { sessionManager: { getBranch(): SessionEntry[] } }): AnyMessage[] {
  return buildSessionContext(ctx.sessionManager.getBranch() as never).messages as unknown as AnyMessage[];
}

export interface Runtime {
  state: State;
  status: StatusReporter;
  facts: () => GoldenFact[];
  ejectionCfg: () => GoldenConfig & { recentOutputKeep: number; recentThinkingKeep: number };
  coverage: () => ReturnType<typeof coverageFromPlatonic> & { visibleRefs: string[] };
  spent: () => Set<string>;
}

export function createRuntime(cfg: GoldenConfig, pcfg: PlatonicConfig): Runtime {
  const state: State = {
    cfg, pcfg, entries: [], seq: 0,
    cwd: process.cwd(), sessionId: "", persisted: true, storeReadOnly: false, corruptLines: 0, epoch: 0, ckptGen: 0,
    evidence: emptyEvidenceTotals(),
    contextEstimateFactor: 1,
    deadEnds: new Set<string>(),
    toolCallSigs: new Map<string, string>(),
  };
  const status = new StatusReporter();
  const facts = (): GoldenFact[] => factsFromEntries(state.entries);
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
  return { state, status, facts, ejectionCfg, coverage, spent };
}

export function resetSessionRuntime(rt: Runtime, abortActive: (reason: AbortReason) => void): void {
  const { state, status } = rt;
  state.epoch++;
  status.board.clearAll();
  state.entries = []; state.seq = 0;
  state.storeReadOnly = false; state.loadError = undefined; state.corruptLines = 0;
  state.runSystemPrompt = undefined; state.runGoldenRender = undefined;
  state.wireSystem = undefined; state.wireTools = undefined; state.lastRender = undefined;
  abortActive("session");
  state.evidence = emptyEvidenceTotals();
  state.lastCkptStatus = undefined; state.lastGate = undefined;
  state.lastCompactAt = undefined; state.lastEmergencyAt = undefined;
  state.outputTruncStreak = 0; state.lastStatus = undefined;
  state.task = undefined; state.deadEnds = new Set<string>();
  state.toolCallSigs = new Map<string, string>();
  state.kvAnchor = undefined;
  state.contextEstimateFactor = 1; state.contextEstimateModelKey = undefined;
  state.pendingContextEstimate = undefined;
}
