/**
 * StatusBoard — a tiny, pi-independent model for the single `golden` status-bar line.
 *
 * Messages live in named slots. Each slot has a severity and an optional TTL:
 *   - sticky (no ttl)   : describes a standing condition, e.g. "store: memory-only".
 *                         Cleared explicitly when the condition goes away.
 *   - ephemeral (ttlMs) : describes an event, e.g. "checkpoint skipped". Expires itself.
 * Posting to an existing slot replaces it (so repeated events never stack up).
 *
 * Rendering: expired slots are dropped; the rest are ordered by severity (error > warn >
 * info) then recency, and at most `maxSegments` are joined into one line. A line is
 * undefined (status cleared) when nothing is live.
 */

export type StatusSeverity = "info" | "warn" | "error";

export interface StatusPost {
  text: string;
  severity?: StatusSeverity;
  /** ms until the message expires; omit for a sticky condition. */
  ttlMs?: number;
}

interface Slot {
  text: string;
  severity: StatusSeverity;
  postedAt: number;
  expiresAt: number; // Infinity = sticky
  order: number;
}

const RANK: Record<StatusSeverity, number> = { error: 2, warn: 1, info: 0 };
const ICON: Record<StatusSeverity, string> = { error: "✖ ", warn: "⚠ ", info: "" };

export interface StatusBoardOptions {
  now?: () => number;
  maxSegments?: number;
  maxChars?: number;
}

export class StatusBoard {
  private slots = new Map<string, Slot>();
  private order = 0;
  private readonly now: () => number;
  private readonly maxSegments: number;
  private readonly maxChars: number;

  constructor(opts: StatusBoardOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxSegments = opts.maxSegments ?? 3;
    this.maxChars = opts.maxChars ?? 140;
  }

  post(key: string, p: StatusPost): void {
    const t = this.now();
    this.slots.set(key, {
      text: p.text,
      severity: p.severity ?? "info",
      postedAt: t,
      expiresAt: p.ttlMs !== undefined && p.ttlMs > 0 ? t + p.ttlMs : Number.POSITIVE_INFINITY,
      order: this.order++,
    });
  }

  /** Append to a live slot's text without changing its expiry (e.g. "measured N tok"). */
  amend(key: string, suffix: string): boolean {
    const s = this.slots.get(key);
    if (!s || s.expiresAt <= this.now()) return false;
    s.text += suffix;
    return true;
  }

  has(key: string): boolean { this.prune(); return this.slots.has(key); }
  clear(key: string): void { this.slots.delete(key); }
  clearAll(): void { this.slots.clear(); }

  private prune(): void {
    const t = this.now();
    for (const [k, s] of this.slots) if (s.expiresAt <= t) this.slots.delete(k);
  }

  /** Milliseconds until the next ephemeral slot expires; undefined when none are pending. */
  nextExpiryIn(): number | undefined {
    this.prune();
    let min = Number.POSITIVE_INFINITY;
    for (const s of this.slots.values()) if (s.expiresAt < min) min = s.expiresAt;
    return Number.isFinite(min) ? Math.max(1, min - this.now()) : undefined;
  }

  render(): string | undefined {
    this.prune();
    if (!this.slots.size) return undefined;
    const live = [...this.slots.values()].sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.order - a.order);
    const shown = live.slice(0, this.maxSegments);
    let line = shown.map((s) => `${ICON[s.severity]}${s.text}`).join(" │ ");
    const hidden = live.length - shown.length;
    if (hidden > 0) line += ` (+${hidden})`;
    return line.length > this.maxChars ? `${line.slice(0, this.maxChars - 1)}…` : line;
  }
}
