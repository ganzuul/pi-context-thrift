# pi-context-thrift

**Gated, lossless compaction for the [pi](https://github.com/earendil-works/pi) harness.**
Context is contracted only *after* everything durable is transported into a conserved task
model and every verbatim tool output is recoverable off-wire; nothing is destroyed silently.

## Operating theory

Conservation before contraction. Compaction is not lossy summarization for byte savings —
it is **information transport**. We shrink only after preserving what matters, and we measure
fidelity rather than assuming it:

- **Gated.** Evict nothing unless a rendered card *certifies* it and its verbatim payload is
  recallable; a failed gate commits nothing and purges nothing. Signal-above-null calibration,
  not an asserted floor.
- **Platonic task model.** The writer and reader are two views of one underlying task state
  (Huh et al. 2024, arXiv:2405.07987v5). We preserve the **kernel / relational structure**
  (`refs`, shared ids/paths, `[fact]/[open]/[conflict]/[superseded]`, WHO/WHAT/WHEN), not
  prose bytes. `K(a,b)`, mutual-kNN, null baseline — deterministic, no extra model calls.
- **Fixed buffers, not %.** Efficient ceiling = window − `workingBufferTokens` (48k on 64k); COMPACT band is the 16k working buffer; EMERGENCY at window − `emergencyFloorTokens` (<4k left) → hardcoded dump + a hindsight note the model writes to itself. One-shot + cooldown.
- **Two orthogonal axes.** *Space* (`<context-status>`: OK/COMPACT/EMERGENCY) is about how full the window is. *Done-ness* (`<off-ramp-checklist>`: `golden_task_end`) is about whether a phase/operation is complete — a task can finish at 20% or 90%. The off-ramp never triggers on context fullness; EMERGENCY never says "finish."
- **Two operators.** A gated *knowledge* pass for idle/below-threshold turns, and an
  **emergency fold** at a full window that bypasses the gate but only evicts certified or
  thinking. Knowledge mode *falls through to emergency* when it can't commit (e.g. empty
  evidence on a small local model).
- **Staged retention.** Live tail → last `T=2` thinking + `O=1` output → certified cards →
  digest; emergency overrides. Conserved always: active user instruction, the answered turn,
  user + user-facing assistant text, `golden_recall`.
- **Lossless.** Verbatim tool outputs are stored off-wire once; handles are resolvable
  (`golden_recall('id')`). Messages are never deleted; tool-call↔result pairing holds.
- **Wire-only.** pi session storage is never mutated; `/export` stays vanilla; the `<golden>`
  + `<problem-solving>` prefix is byte-stable **until the fact cap** — overflow folds the
  oldest lines into a digest, which is a deliberate re-prefill cliff (measured, not hidden).
- **Contract, don't create.** Compaction reduces noise/entropy without reducing information;
  it can't make a model trust already-settled facts. It converges toward a fixed point only
  when no remaining tenant is eligible; we measure retention, not just size. No promise of
  full monotone convergence.
- **Per-session store**, append-only, no migration; undo archives, never deletes.

> **Status:** `v0.4.1-alpha.1`, pi ≥ 0.86 (verified 0.86.1); single runtime path, restart pi
> after editing. See `SPEC-v0.4.md`, `FINDINGS.md`, `PATHS-NOT-TAKEN.md`.

## What it does

Single **platonic** runtime (`platonic-core.ts` + `platonic-context.ts`); the v0.2
transcript-replay adapter was removed in v0.4.1.

**Checkpoint, then purge.** After each turn (`agent_settled`), on a full window (`context`),
or on `/compact` (`session_before_compact`, takeover), `commitCheckpoint`:
1. **Evidence** — one bounded call (≤`summaryMaxTokens`, `reasoning:"off"`, `timeoutMs:20s`)
   writes dense `[fact]/[open]/[conflict]/[superseded]` cards (`#id` per tool output); short
   card-index contract.
2. **Gate** — require valid summary, **verbatim payload present for every tool id**, alignment
   `score ≥ minAlignment`, `score − nullScore ≥ minAlignmentMargin`. Else commit nothing.
3. **Card** — append a `GoldenFact`-rich entry (`kind`+`stamp`+`drawer`, `refs`, `source`,
   `payloads`, `gate`, `certifiedToolIds`, `influenceFraction`, `nullScore`, `margin`).
4. **Purge** (wire-only) — covered+certified tool outputs → `[golden] … golden_recall('id')`;
   strip thinking (keep `recentThinkingKeep`); conserve user/answer text.
5. **Emergency** at a full window — no gate; deterministic facts; `emergencyOutputKeep`;
   escalating levels; `emergencyOutputKeep` recall-clipped; conserved invariants.

**Sizing** — KV-anchored, never raw history; `min(contextFullPct, window−reserve−margin)`;
**emergency trigger uses real pressure**, not the 2.5× estimate. **Warm prefill** —
`max_tokens:1` byte-exact next-request warming. **Counter** — `ckpt [N] · … · measured …`.

**Self-regulation.** `<context-status>` **system-role** note via `context_with_system`:
window, measured %, wire, budget, last, off-wire, emergency; honest tool-name check;
single source. `<problem-solving>` constant-prefix scaffolding + **TURN-FINISHING RULE**.
**Loop-catch** (model-agnostic): `<loop_break/>`, no-output streak, `<loop-catch>`. Tools:
`golden_recall`, `golden_remember`, `golden_compact`. `golden_remember` filters
process-state/>800-char; memory rotation `memoryKeep` → `golden.rotated.jsonl`.

**Triggers** (one `commitCheckpoint`): **idle** `agent_settled`, **in-flight** `context`,
**takeover** `session_before_compact`, plus model-triggered `golden_compact`. (Disable pi's
own `compaction.enabled`.)

**Eviction planner** (`planEviction`, internal): `B=W−R−M`, `U`, `p`, `Q`; lease value `v_i`;
`θ(p)`; knapsack `v_i/s_i`; certified-only; `protected`; referee; fallback; `needsGuideCard`;
`evictionMode=pressure|off`.

**Render attribution (WP0).** `renderPlatonicView()` is the single render pass: it returns the
exact wire bytes plus `renderHash`, rendered/digested/dropped fact ids, and the refs actually
visible on the wire. Every assistant response appends one JSON line to
`golden.cache.jsonl` next to the session store (model, prompt/cache tokens, hit rate, render
hash and fact counts). `/golden-cache` shows a compact tail; the full path is printed.

**Render-derived certification (WP1).** Only refs visible in the rendered fact/digest lines can
certify eviction — a fact that holds a ref trimmed off the line cannot purge. The digest folds
exactly the normal fact lines the render drops (no notes/raw/memory-reordered leakage), so the
certified set and the visible set are the same set.

## Platonic mode

`kind`(evidence/decision/entity/chatter) + `stamp` + `drawer`. Four stamps; `[fact]`
preserved. Handle `[golden] bash #a1b2c3d4 removed · reason=transported; golden_recall('a1b2c3d4')`.
`<golden>` = durable facts + out-guide + `<problem-solving>`; emergency raw collapsed.

**`platonic` config** (`config.json`): `alignmentK`3 `minAlignment`0.5 `minAlignmentMargin`0.15
`maxFactLines`60 `maxFactLineChars`300 `maxFactRefs`6 `maxDigestRefs`6
`emergencyTailResultChars`2000 `emergencyEstimateSafety`2.5 `compactCooldownMs`15000 `emergencyCooldownMs`60000
`workingBufferTokens`16000 `emergencyFloorTokens`4000 `evictionMode`"pressure"
`minLeaseValue`0.35 `valueGamma`1.0 `idleOccupancyTarget`0.7 `recentThinkingKeep`2
`recentOutputKeep`1 `emergencyOutputKeep`2 `memoryKeep`20 `noteKeep`8.

**Commands/tools**: `/golden-status`, `/golden-render`, `/golden-cache`, `/golden-alignment`, `/golden-commit`,
`/golden-eject`, `/golden-undo`, `/golden-task-status`, `golden_recall`, `golden_remember`,
`golden_compact`, `golden_subagent_return`, `golden_task_start`, `golden_task_end`, `golden_note`.

## Subagents, dead-ends, per-task

- **Gated card-returning subagents.** Child runs isolated (own per-session store); at the boundary
  `subagentReturnGate` (= `compactionGate`) requires a coherent dense card + verbatim off-wire
  payload + no self-cert + alignment; `golden_subagent_return`; `source.subagent`. Blocks staging
  out; never silently drops `[open]`/`[conflict]`. (pi-native subagent hook not claimed.)
- **Deletion reason.** `[golden] … removed · reason=<…> · supersededBy=… ; golden_recall`. 
  `transported|consumed|superseded|digested|emergency|uncertified|archived`. `uncertified`=kept.
- **Dead-ends.** failed tool calls + `[conflict]`/`[superseded]`/`[open]` recorded; `isDeadEnd`;
  `<loop-catch>` re-entry note; don't silently retry; `<problem-solving>`.
- **Per-task accounting + clear.** `golden_task_start`, `golden_task_end`, `/golden-task-status`;
  `TaskRecord` (turns/toolCalls/tokensIn/out/cached/facts/cards/payloads/checkpoints/evicted/
  recalled/deadEnds/deletionReasons); append-only `golden.tasks.jsonl`. `endTask` →
  **TASK-FINISHING**: gated card; `task-end`; stage out task-scoped context; only pinned + card +
  reason carry forward; reset task state.

## Milestone

A pi session built + verified an unrelated extension end-to-end under platonic mode: **238
turns, final `stopReason: stop`**, no truncation/loop; `golden_recall`×16 / `golden_remember`×5
/ `golden_compact`×6; type check + smoke test passed. A later session (`01a22426`) finished
with a clean turn after the turn-finishing contract. **Known gap:** knowledge-mode compaction
is weak on qwen27b/inkling2-mini (empty evidence); falls back to emergency; can't create
knowledge a small model won't produce.

## Install

pi ≥ 0.86. `pi install git:github.com/ganzuul/pi-context-thrift`, or `pi install ./pi-context-thrift`, or manual copy
(`index.ts`, `golden-core.ts`, `platonic-core.ts`, `platonic-context.ts`).
Optional: `cp golden-context.config.json ~/.pi/agent/golden-context/config.json`. Live path
reference — no reinstall; restart pi.

**Disable pi's built-in compaction** (owns it; no untimeouted summarizer wedge, FINDINGS §11):
`"compaction": { "enabled": false }` in `~/.pi/agent/settings.json` (or project `.pi/settings.json`;
`settings.json` restart). Unset `takeoverCompaction:false` to A/B pi's summarizer. (takeover
still intercepts; pi's `reserveTokens` would otherwise decide.)

## Commands

| command | what |
|---|---|
| `/golden-status` | store, config, alignment, facts, payloads, context usage |
| `/golden-render` | exact `<golden>` bytes |
| `/golden-cache` | render/cache attribution from `golden.cache.jsonl` |
| `/golden-alignment` | last gate score + paired facts |
| `/golden-commit [kind] [spend:ids] <text>` | manual commit |
| `/golden-eject` | dry-run what would change |
| `/golden-config` | TUI dialog: edit conditional triggers (buffers, cooldowns, retention, gate, eviction); saves config.json |
| `/golden-undo [n]` | truncate last N; archive `golden.undone.jsonl`, seq never reused, coverage lifted |

## Configuration

`PI_GOLDEN_CONFIG` → `<agentDir>/golden-context/config.json` → defaults.

**Core keys**: `enabled`,`autoCheckpoint`,`contextFullPct`80,`contextOutputReserveTokens`8192,
`contextSafetyMarginTokens`2048,`takeoverCompaction`,`checkpointPolicy`"with-tools",
`summaryMaxTokens`512/`summaryTargetTokens`128,`callLineMaxChars`160,`tailKeepToolResults`4,
`scope`"session",`goldenStoreRel`.

**Retention**: purge only inside a rendered checkpoint's band; certification is render-derived
(hidden refs never purge); never mutates session storage; `<golden>` append-only; memory
rotation never deletes.

**Env**: `PI_GOLDEN_DUMP`, `PI_GOLDEN_DEBUG`, `PI_GOLDEN_CONFIG`,
`PI_DIR`, `PI_CODING_AGENT_DIR`. Store `<agentDir>/golden-context/<scope>/golden.jsonl`
(`session`→`sessions/<id>/`, `cwd`/`git`/`global`). `--no-session` in-memory. Append-only
JSONL; no session data ships; no migration.

## How it works

`[system][golden + problem-solving + context-status][purged tail][final reply]`, stable prefix.
Raw roles first → LLM projection; KV-anchored sizing; evidence bounded. 

**Not:** no KV capture; no trained mapper; no model-facing lease/quota/knapsack; no PMI/
embedding (deferred); no claim of SwaT-scale or proven convergence; no single-oversized-message
rescue; no unbounded render. See `FINDINGS.md`, `PATHS-NOT-TAKEN.md`.

## Tests

```sh
node test/platonic.mjs    # 186 live-path
node test/run.mjs         # 56 shared core
node test/retention.mjs   # Level-A retention
./test/scope-e2e.sh  ./test/replay.sh  node test/loader-probe.mjs <dir>  ./run-golden-context.sh
```

## License

Apache-2.0 (see `LICENSE`, `WARRANTY`).
