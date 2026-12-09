/**
 * Disk persistence for pi-context-thrift: config, golden store, atomic undo,
 * memory rotation, task ledger, and cache/evidence attribution sidecar.
 * All `node:fs` access in the extension is confined here.
 */

import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
  findGitRoot,
  parseConfig,
  scopeKeyFor,
  truncateStoreContent,
  type GoldenConfig,
  type GoldenEntry,
} from "../golden-core.ts";
import {
  parsePlatonicConfig,
  validateConfig,
  type GoldenFact,
  type PlatonicConfig,
  type TaskRecord,
} from "../platonic-core.ts";
import {
  addEvidence,
  emptyEvidenceTotals,
  type EvidenceOutcome,
  type PEntry,
  type Runtime,
  type State,
} from "./runtime.ts";

export function resolveStorePath(cfg: GoldenConfig, cwd: string, sessionId?: string | null): string {
  const gitRoot = cfg.scope === "git" ? findGitRoot(cwd, existsSync) : null;
  const key = scopeKeyFor(cfg, cwd, gitRoot, sessionId);   // v0.3.1+ per-session scope (remote)
  const rel = cfg.goldenStoreRel;
  const base = isAbsolute(rel) ? dirname(rel) : join(getAgentDir(), dirname(rel));
  return key ? join(base, key, basename(rel)) : join(base, basename(rel));
}

export function currentStorePath(state: Pick<State, "cfg" | "cwd" | "sessionId">): string {
  return resolveStorePath(state.cfg, state.cwd, state.sessionId);
}

export function cacheLogPath(state: Pick<State, "cfg" | "cwd" | "sessionId">): string {
  return join(dirname(currentStorePath(state)), "golden.cache.jsonl");
}

export function resolveConfigPath(): string {
  return process.env.PI_GOLDEN_CONFIG || join(getAgentDir(), "golden-context", "config.json");
}

export function loadConfig(): { cfg: GoldenConfig; pcfg: PlatonicConfig; warnings: string[] } {
  const explicit = process.env.PI_GOLDEN_CONFIG;
  const candidates = explicit ? [explicit] : [join(getAgentDir(), "golden-context", "config.json")];
  let raw: unknown = {};
  const warnings: string[] = [];
  if (explicit && !existsSync(explicit)) {
    warnings.push(`config not found: ${explicit}; using defaults`);
  } else {
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      try {
        raw = JSON.parse(readFileSync(p, "utf8"));
        warnings.push(...validateConfig(raw));
      } catch (err) {
        warnings.push(`invalid JSON in ${p}: ${err instanceof Error ? err.message : String(err)}; using defaults`);
        raw = {};
      }
      break;
    }
  }
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    cfg: parseConfig(obj),
    pcfg: parsePlatonicConfig(obj.platonic ?? obj),
    warnings,
  };
}

export function savePlatonicConfig(draft: PlatonicConfig): { path: string; ok: boolean } {
  const p = resolveConfigPath();
  try {
    ensureDir(p);
    const existing = existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown> : {};
    existing.platonic = draft;
    writeFileSync(p, JSON.stringify(existing, null, 2), "utf8");
    return { path: p, ok: true };
  } catch {
    return { path: p, ok: false };
  }
}

/**
 * Inspect pi's settings.json (global + project) to see if pi's built-in compaction is
 * enabled. pi defaults `compaction.enabled` to `true`, with project overriding global.
 */
export function checkPiCompactionEnabled(agentDir: string, cwd: string): boolean {
  let enabled = true;
  for (const p of [join(agentDir, "settings.json"), join(cwd, ".pi", "settings.json")]) {
    if (!existsSync(p)) continue;
    try {
      const s = JSON.parse(readFileSync(p, "utf8")) as { compaction?: { enabled?: unknown } };
      if (typeof s?.compaction?.enabled === "boolean") enabled = s.compaction.enabled;
    } catch { /* ignore unreadable settings */ }
  }
  return enabled;
}

/** Preserve the platonic extensions (facts/payloads/gate) that pi's generic entry parser drops. */
export function parsePLine(line: string): PEntry | null {
  const t = line.trim();
  if (!t) return null;
  try {
    const o = JSON.parse(t) as Record<string, unknown>;
    if (typeof o.seq !== "number" || typeof o.text !== "string") return null;
    const e: PEntry = {
      seq: o.seq as number,
      ts: typeof o.ts === "number" ? o.ts : 0,
      kind: (["record", "distill", "churn", "discard", "checkpoint"].includes(String(o.kind)) ? o.kind : "record") as GoldenEntry["kind"],
      text: o.text as string,
      spend: Array.isArray(o.spend) ? (o.spend as unknown[]).filter((x): x is string => typeof x === "string") : [],
    };
    if (typeof o.coveredTs === "number") e.coveredTs = o.coveredTs;
    if (typeof o.keepTs === "number") e.keepTs = o.keepTs;
    if (Array.isArray(o.facts)) e.facts = o.facts as GoldenFact[];
    if (o.payloads && typeof o.payloads === "object") e.payloads = o.payloads as Record<string, string>;
    if (o.gate && typeof o.gate === "object") e.gate = o.gate as PEntry["gate"];
    return e;
  } catch { return null; }
}

export function pLine(e: PEntry): string {
  const ordered: Record<string, unknown> = {
    seq: e.seq, ts: e.ts, kind: e.kind, text: e.text, spend: [...e.spend].sort(),
  };
  if (e.coveredTs !== undefined) ordered.coveredTs = e.coveredTs;
  if (e.keepTs !== undefined) ordered.keepTs = e.keepTs;
  if (e.facts?.length) ordered.facts = e.facts;
  if (e.payloads && Object.keys(e.payloads).length) ordered.payloads = e.payloads;
  if (e.gate) ordered.gate = e.gate;
  return JSON.stringify(ordered);
}

function loadEntries(storePath: string): { entries: PEntry[]; seq: number; loadError?: string; corruptLines: number } {
  try {
    if (!existsSync(storePath)) return { entries: [], seq: 0, corruptLines: 0 };
    const entries: PEntry[] = [];
    let corruptLines = 0;
    for (const line of readFileSync(storePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const e = parsePLine(line);
      if (e) entries.push(e);
      else corruptLines++;
    }
    return { entries, seq: entries.reduce((m, e) => Math.max(m, e.seq + 1), 0), corruptLines };
  } catch (err) {
    return { entries: [], seq: 0, loadError: err instanceof Error ? err.message : String(err), corruptLines: 0 };
  }
}

export function loadStore(storePath: string): { entries: PEntry[]; seq: number; loadError?: string; corruptLines: number } {
  const cur = loadEntries(storePath);
  let seq = cur.seq;
  try {
    const undone = join(dirname(storePath), "golden.undone.jsonl");
    if (existsSync(undone)) {
      for (const l of readFileSync(undone, "utf8").split("\n")) {
        const e = parsePLine(l);
        if (e) seq = Math.max(seq, e.seq + 1);
      }
    }
  } catch { /* best effort */ }
  return { entries: cur.entries, seq, loadError: cur.loadError, corruptLines: cur.corruptLines };
}

export function ensureDir(p: string): void {
  const d = dirname(p);
  if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 });
}

/** Crash-safe replace: write a temp file in the same dir, fsync, then rename over the target. */
export function writeFileAtomic(target: string, data: string): void {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeSync(fd, data, undefined, "utf8");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(tmp, target);
  } catch (err) {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

export async function appendLine(storePath: string, line: string): Promise<void> {
  await withFileMutationQueue(storePath, async () => {
    await appendFile(storePath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
  });
}

export async function commitEntry(rt: Runtime, e: PEntry, expectedEpoch?: number): Promise<PEntry> {
  const { state } = rt;
  if (expectedEpoch !== undefined && expectedEpoch !== state.epoch) {
    throw new Error("session changed before commit");
  }
  if (state.storeReadOnly) {
    throw new Error(`store is read-only (${state.loadError ?? "load error"})`);
  }
  if (state.task) {
    state.task.factsCreated += e.facts?.length ?? 0;
    if (e.kind === "checkpoint") state.task.checkpoints += 1;
    state.task.payloadsStored += Object.keys(e.payloads ?? {}).length;
    state.task.payloadBytes += Object.values(e.payloads ?? {}).reduce((n, v) => n + Buffer.byteLength(v, "utf8"), 0);
  }
  const p = currentStorePath(state);
  ensureDir(p);
  if (!state.persisted) { state.entries.push(e); return e; }
  await appendLine(p, pLine(e));
  state.entries.push(e);
  return e;
}

/** WP0: render/cache attribution sidecar, next to the session store. */
export function appendCacheRecord(state: Pick<State, "cfg" | "cwd" | "sessionId">, record: Record<string, unknown>): void {
  try {
    const p = cacheLogPath(state);
    ensureDir(p);
    appendFileSync(p, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* best effort: telemetry must never break a turn */ }
}

/** Append an evidence-call record to the sidecar and fold it into the session totals. */
export function recordEvidence(
  state: State,
  trigger: string,
  outcome: EvidenceOutcome,
  wallMs: number,
  usage: Record<string, unknown> | undefined,
): void {
  const input = typeof usage?.input === "number" ? usage.input : null;
  const output = typeof usage?.output === "number" ? usage.output : null;
  const usageKnown = (input ?? 0) + (output ?? 0) > 0;   // 0/0 on abort ≠ free
  const costObj = usage?.cost as { total?: unknown } | undefined;
  const cost = typeof costObj?.total === "number" ? costObj.total : null;
  const rec = {
    kind: "evidence", ts: Date.now(), session: state.sessionId || null,
    trigger, outcome, wallMs: Math.round(wallMs), usageKnown,
    input: usageKnown ? input : null, output: usageKnown ? output : null,
    cacheRead: usageKnown && typeof usage?.cacheRead === "number" ? usage.cacheRead : null,
    cost: usageKnown ? cost : null,
  };
  addEvidence(state.evidence, { outcome, wallMs, usageKnown, input, output, cost });
  appendCacheRecord(state, rec);
}

export function loadEvidenceTotals(state: State): void {
  state.evidence = emptyEvidenceTotals();
  try {
    const p = cacheLogPath(state);
    if (!state.persisted || !existsSync(p)) return;
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line) continue;
      let r: Record<string, unknown>;
      try { r = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (r.kind !== "evidence" || (r.session ?? null) !== (state.sessionId || null)) continue;
      addEvidence(state.evidence, {
        outcome: r.outcome as EvidenceOutcome, wallMs: Number(r.wallMs ?? 0), usageKnown: r.usageKnown === true,
        input: r.input as number | null, output: r.output as number | null, cost: r.cost as number | null,
      });
    }
  } catch { /* best effort */ }
}

export function readCacheRecords(state: Pick<State, "cfg" | "cwd" | "sessionId">): { path: string; exists: boolean; records: Record<string, unknown>[] } {
  const p = cacheLogPath(state);
  if (!existsSync(p)) return { path: p, exists: false, records: [] };
  const records = readFileSync(p, "utf8").split("\n").filter(Boolean).map((line) => {
    try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  }).filter((r): r is Record<string, unknown> => r !== null);
  return { path: p, exists: true, records };
}

export function rotateMemories(rt: Runtime): void {
  const { state } = rt;
  try {
    const store = currentStorePath(state);
    const rotated = join(dirname(store), "golden.rotated.jsonl");
    const memories = state.entries.filter((e) => e.facts?.some((f) => f.source.memory));
    if (memories.length > state.pcfg.memoryKeep) {
      const overflow = memories.slice(0, memories.length - state.pcfg.memoryKeep);
      ensureDir(rotated);
      for (const e of overflow) appendFileSync(rotated, `${JSON.stringify(e)}\n`, { encoding: "utf8", mode: 0o600 });
    }
  } catch { /* rotation is best-effort */ }
}

export function appendTaskRecord(state: Pick<State, "cfg" | "cwd" | "sessionId" | "storeReadOnly">, task: TaskRecord): void {
  if (state.storeReadOnly) return;
  try {
    const p = join(dirname(currentStorePath(state)), "golden.tasks.jsonl");
    ensureDir(p);
    appendFileSync(p, `${JSON.stringify(task)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch { /* best-effort */ }
}

export async function undoEntries(rt: Runtime, n: number): Promise<{ exists: boolean; undonePath: string; removed: PEntry[] }> {
  const { state } = rt;
  const p = currentStorePath(state);
  const undonePath = join(dirname(p), "golden.undone.jsonl");
  if (!existsSync(p)) return { exists: false, undonePath, removed: [] };
  let removed: PEntry[] = [];
  await withFileMutationQueue(p, async () => {
    const cut = truncateStoreContent(readFileSync(p, "utf8"), n);
    if (!cut.removed.length) return;
    // Order matters for crash safety: archive first (worst case a line exists in both
    // files), then atomically swap the store. The store is never half-written.
    appendFileSync(undonePath, cut.removed.map((l) => `${l}\n`).join(""), { encoding: "utf8", mode: 0o600 });
    writeFileAtomic(p, cut.keptText);
    removed = cut.removed.map(parsePLine).filter((e): e is PEntry => e !== null);
  });
  if (removed.length) {
    const loadedStore = loadStore(p);
    state.entries = loadedStore.entries;
    state.seq = Math.max(state.seq, loadedStore.seq);
  }
  return { exists: true, undonePath, removed };
}
