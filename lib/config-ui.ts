/**
 * Interactive TUI overlay for `/golden-config` (exposes conditional triggers).
 * No `node:fs` here — persistence is delegated to the `onSave` callback.
 */

import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type Focusable } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { PlatonicConfig } from "../platonic-core.ts";

export interface ConfigRow {
  key: string;
  label: string;
  kind: "int" | "enum" | "bool";
  step?: number;
  min?: number;
  max?: number;
  options?: string[];
}

export const CONFIG_ROWS: ConfigRow[] = [
  { key: "workingBufferTokens", label: "working buffer (efficient = win − this)", kind: "int", step: 1000, min: 0 },
  { key: "emergencyFloorTokens", label: "emergency floor (used > win − this)", kind: "int", step: 500, min: 0 },
  { key: "emergencyCooldownMs", label: "emergency cooldown (ms, one-shot)", kind: "int", step: 5000, min: 0 },
  { key: "compactCooldownMs", label: "golden_compact cooldown (ms)", kind: "int", step: 1000, min: 0 },
  { key: "evidenceTimeoutMs", label: "evidence call timeout (ms)", kind: "int", step: 5000, min: 1000 },
  { key: "recentThinkingKeep", label: "stage-1 thinking traces kept", kind: "int", step: 1, min: 0 },
  { key: "recentOutputKeep", label: "stage-1 tool outputs kept", kind: "int", step: 1, min: 0 },
  { key: "emergencyOutputKeep", label: "emergency outputs kept", kind: "int", step: 1, min: 1 },
  { key: "memoryKeep", label: "pinned memories rendered", kind: "int", step: 5, min: 1 },
  { key: "minAlignment", label: "gate min alignment", kind: "int", step: 5, min: 0, max: 100 },
  { key: "minAlignmentMargin", label: "gate signal-above-null", kind: "int", step: 5, min: 0, max: 100 },
  { key: "alignmentK", label: "mutual-kNN k", kind: "int", step: 1, min: 1 },
  { key: "maxFactLines", label: "rendered fact lines", kind: "int", step: 10, min: 2 },
  { key: "maxFactRefs", label: "refs per fact line", kind: "int", step: 1, min: 1 },
  { key: "maxDigestRefs", label: "refs on digest line", kind: "int", step: 1, min: 1 },
  { key: "evictionMode", label: "eviction planner", kind: "enum", options: ["pressure", "off"] },
  { key: "scaffolding", label: "render <problem-solving> rules", kind: "bool" },
  { key: "taskTools", label: "register golden_task_* tools", kind: "bool" },
  { key: "noteTool", label: "register golden_note tool", kind: "bool" },
];

type Draft = Record<string, number | string | boolean>;
// stored as fractions (0.5) but shown/edited as percent (50) for alignment keys
const PCT_KEYS = new Set(["minAlignment", "minAlignmentMargin"]);

export class ConfigOverlay implements Component, Focusable {
  focused = true;
  private draft: Draft;
  private sel = 0;

  constructor(
    private theme: Theme,
    private pcfg: PlatonicConfig,
    private onSave: (updated: PlatonicConfig) => void,
    private done: (r: unknown) => void,
  ) {
    this.draft = {};
    for (const r of CONFIG_ROWS) {
      const v = (pcfg as unknown as Record<string, unknown>)[r.key];
      this.draft[r.key] = PCT_KEYS.has(r.key) ? Math.round(Number(v) * 100) : (v as number | string);
    }
  }

  invalidate(): void {}

  private applyDraft(): PlatonicConfig {
    for (const r of CONFIG_ROWS) {
      let v = this.draft[r.key];
      if (PCT_KEYS.has(r.key)) v = Number(v) / 100;
      (this.pcfg as unknown as Record<string, unknown>)[r.key] = v;
    }
    return this.pcfg;
  }

  private fmt(key: string, v: number | string | boolean): string {
    if (PCT_KEYS.has(key)) return `${v}%`;
    if (typeof v === "number" && v >= 1000) return `${v}`;
    return String(v);
  }

  private adjust(delta: number): void {
    const r = CONFIG_ROWS[this.sel];
    if (r.kind === "enum") {
      const opts = r.options ?? [];
      const i = opts.indexOf(String(this.draft[r.key]));
      this.draft[r.key] = opts[(i + delta + opts.length) % opts.length];
    } else if (r.kind === "bool") {
      this.draft[r.key] = !this.draft[r.key];
    } else {
      const n = Number(this.draft[r.key]) + delta * (r.step ?? 1);
      this.draft[r.key] = Math.max(r.min ?? 0, r.max !== undefined ? Math.min(r.max, n) : n);
    }
  }

  render(width: number): string[] {
    const innerW = Math.max(24, width - 2);
    const border = (s: string) => this.theme.fg("border", s);
    const out = [border(`╭${"─".repeat(innerW)}╮`)];
    const push = (t: string, st?: (s: string) => string) => {
      for (const w of wrapTextWithAnsi(t, innerW - 1)) {
        const s = st ? st(w) : w;
        out.push(border("│") + " " + s + " ".repeat(Math.max(0, innerW - 1 - visibleWidth(s))) + border("│"));
      }
    };
    push("golden config — conditional triggers", (s) => this.theme.fg("accent", s));
    push("↑/↓ select · ←/→ adjust · Enter save · Esc cancel", (s) => this.theme.fg("dim", s));
    push("─".repeat(innerW - 1), border);
    CONFIG_ROWS.forEach((r, i) => {
      const mark = i === this.sel ? "▸" : " ";
      push(`${mark} ${r.label}: ${this.fmt(r.key, this.draft[r.key])}`, i === this.sel ? (s) => this.theme.fg("accent", s) : undefined);
    });
    push("─".repeat(innerW - 1), border);
    push("Enter saves to config.json (restart not required)", (s) => this.theme.fg("dim", s));
    out.push(border(`╰${"─".repeat(innerW)}╯`));
    return out;
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape")) { this.done(undefined); return; }
    if (matchesKey(data, "enter")) { this.onSave(this.applyDraft()); this.done(this.draft); return; }
    if (matchesKey(data, "up")) { this.sel = (this.sel - 1 + CONFIG_ROWS.length) % CONFIG_ROWS.length; return; }
    if (matchesKey(data, "down")) { this.sel = (this.sel + 1) % CONFIG_ROWS.length; return; }
    if (matchesKey(data, "left")) { this.adjust(-1); return; }
    if (matchesKey(data, "right")) { this.adjust(1); return; }
  }
}
