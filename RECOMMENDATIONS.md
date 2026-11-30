# Implementation plan — context-thrift at 64k

Status: corrected plan derived from the first `RECOMMENDATIONS.md` draft plus a
code-level review (2026-11-30). WP0 (render/cache attribution) and WP1
(render/certification consistency) are implemented; the v0.2 legacy adapter was
removed. WP2 remains gated on WP0 cache-ledger data.

Scope: the single **platonic** path (`platonic-core.ts` + `platonic-context.ts`).
Legacy (`PI_GOLDEN_MODE=legacy`) no longer exists.

How to use: land work packages in order. WP0 is measurement only; WP1 is a
correctness pass; WP2 is the structural win. Do not start WP2 before WP1 and WP0
are green, because WP2 depends on the render view and on cache attribution.

---

## Why this plan differs from the first draft

The first draft had the right philosophy but several load-bearing mechanical
claims did not match the code. These corrections drive the ordering below.

| First-draft claim | What the code/docs actually do | Consequence |
|---|---|---|
| **P0-1** tool-name protection fixes the §21 oversized-result class. | `applyPlatonicEjection` consults `protectedIds` only for `!covered && spentWithPayload` (`platonic-core.ts:826-827`). A *fresh* result is neither covered nor spent, so it returns unchanged regardless of the tail count. §21 is handled by `emergencyFold` clipping (`platonic-core.ts:1330-1337`). | P0-1 is **not** the lever for the stated failure. Defer it; see WP4. |
| **P0-1** default `["bash","read"]` is low risk. | Upstream's `neverPreserveRecentTools` default caused the fold→re-read death loop (#1198/#1277); their own remedy is to **remove `read`**. | If revisited, default `["bash"]`, keep `read` protected, and test re-reads. |
| **P0-2** "we measure nothing" about cache. | `message_end` already computes `promptTok` (`platonic-context.ts:752-753`) and per-task cached tokens (line 724). pi already accumulates session cache totals, shows `CH%`, and reports cache misses with re-billed tokens/cost. | Reframe P0-2 as *golden attribution*, not raw measurement. See WP0. |
| **P1-1** dropped render cards re-inflate the wire because coverage no longer carries them. | `coverageFromPlatonic` (`platonic-core.ts:738-750`) walks every checkpoint; it is not render-derived. `selectRenderedEntries`/`gatedCoverage` are legacy-only (`golden-core.ts:365-410`). | The premise is inverted. The real work is render/certification consistency (WP1), then persisted tiering for quality (WP2). |
| **P1-1** "append-only, rendered last" preserves the byte-stable prefix. | `renderPlatonic` drops the oldest line at the cap (`platonic-core.ts:696-699`). Verified: with `maxFactLines=4`, `renderPlatonic(6 facts)` is **not** a prefix of `renderPlatonic(7 facts)`; the common prefix ends at F3, F4 is replaced by F5, and the digest changes. | Do not promise prefix stability past the cap. WP0 must measure this; WP2 batches the drops to reduce re-prefill frequency. |
| **P2-1** model-decided timing needs a side call. | `<context-status>` already tells the main model to call `golden_compact(mode=knowledge)`, and the tool exists. The upstream side call is a *second* model; our `callEvidence` is small and uses `cacheRetention:"none"` (`platonic-context.ts:333`), not a cached prefix. | P2-1 is not planned. Tune the status note first if timing is wrong. |
| **P2-2** decompress reconstructs a range from payloads. | Payloads hold tool outputs only. User text, assistant text, and thinking are not in the golden store, so range reconstruction from payloads is impossible. | Decompress is an *exemption* over pi's original branch, not reconstruction. Research only. |

Also corrected: `nudgeGrowthTokens: 50000` is a **growth gate since the last
compression**, not a fill threshold. Their `maxContextLimit` (default 75% = 48k at
64k) forces a nudge first and bypasses the growth gate. At 64k their effective
trigger is ~48k, which is our ceiling. Do not copy the 50k constant, but do not
describe it as "78% of the window" either. Likewise, `emergencyThresholdPercent:
95%` (60.8k at 64k) truncates oversized tool outputs; it is not the only
compaction backstop. Our 60k emergency floor is close enough; no change.

---

## Design invariants (unchanged)

- The conservation gate remains the default fold authority. No model-controlled
  `compress`/`decompress` autonomy.
- Compaction is wire-only; pi session storage is never mutated.
- Fixed buffers, not percentages: 48k ceiling / 16k COMPACT band / <4k EMERGENCY
  at 64k.
- One rebuild point: every fold must either change the wire deliberately or be
  discarded, never silently dropped.
- Tool outputs stay recallable by id. `golden_recall` is the out-guide.
- Telemetry names only tools in `getActiveTools()`.

---

## WP0 — Cache and render attribution (P0)

**Goal:** make every later cache claim measurable, with zero behavior change.

**Problem it solves:** we can see pi's aggregate `CH%`, but we cannot see *which
golden event* caused a cliff: a model switch, an idle gap, a checkpoint commit, or
a render change at the fact cap.

### Changes

1. Add `renderPlatonicView(facts, cfg)` in `platonic-core.ts`, with
   `renderPlatonic` as a thin wrapper. Initial shape:

   ```ts
   interface PlatonicRenderView {
     text: string;
     bytes: number;
     renderedFacts: GoldenFact[];
     digestFacts: GoldenFact[];   // facts folded into the render digest
     droppedFacts: GoldenFact[];  // everything removed from the direct render
     renderHash: string;          // stable FNV-1a over `text`
   }
   ```

   WP1 will make this the single source of truth for render and coverage. WP0
   only needs the view and the hash; it must not change output bytes.

2. In `platonic-context.ts`, track the last rendered section:
   - `context` computes `const view = renderPlatonicView(facts(), state.pcfg)`.
   - Compare `view.renderHash` with `state.lastSentRenderHash`.
   - `renderChanged = state.lastSentRenderHash !== undefined && state.lastSentRenderHash !== view.renderHash`.
   - Update the stored hash after the comparison.
   - Record `view.bytes`, `view.renderedFacts.length`, `view.droppedFacts.length`.

3. Add an append-only usage sidecar, `golden.cache.jsonl`, next to the store
   (`dirname(currentStorePath())`). On each `message_end` with assistant usage,
   append one line:

   ```json
   {"ts": 1700000000000, "model": "provider/id", "input": 1200,
    "cacheRead": 48000, "cacheWrite": 0, "output": 300,
    "renderHash": "…", "renderChanged": false,
    "renderBytes": 4100, "facts": 61, "dropped": 1}
   ```

   Best-effort `try/catch`, like `golden.tasks.jsonl`. No prompt or output content.
   This survives resume and extension reload; do not rely on in-memory `State`.

4. Add `/golden-cache`:
   - Read `golden.cache.jsonl` if present; otherwise reconstruct from
     `ctx.sessionManager.getEntries()` (assistant `usage` rows).
   - Cumulative hit% = `cacheRead / (input + cacheRead + cacheWrite)`.
   - Per-turn delta and hit% for the last N turns (default 10).
   - Flag cliffs: hit% drop > 10 points, or `cacheRead` drop > 50%, annotated with
     `model-switch`, `idle > 5m`, or `golden-render-changed`.
   - Show current render stats: `render=changed (4.1KB, 61 facts, 1 digest)`.
   - Example output:

     ```
     golden-cache: turns=42 hit=91.2% (R 1.20M / P 1.32M, W 80k)
     last: hit=87.0% Δ-4.2 model=… render=changed (4.1KB, 61 facts, 1 digest)
     cliffs: t17 model-switch, t29 render-changed, t34 idle 12m
     ```

5. Correct the comments and `/golden-render` label: it is **not** append-only past
   `maxFactLines`. Print bytes and drop stats instead.

### Files

`platonic-core.ts` (view/hash), `platonic-context.ts` (State field, `message_end`
ledger, command), `test/platonic.mjs` (pure math and hash stability).

### Tests / acceptance

- Hit% math on synthetic usage rows, including `cacheWrite` in the denominator.
- Per-turn delta and model-switch flag.
- Ledger append/read is best-effort and contains no content.
- A fixture captured from the current `renderPlatonic` stays byte-identical after
  the refactor; WP0 must not change output bytes.
- On a synthetic cap overflow, `/golden-cache` shows `render=changed` and a
  `render-changed` cliff. This is the proof the original draft lacked.

### Estimate / risk

S–M (~50-70 LOC). Very low risk: read-only telemetry plus an append-only sidecar.
No wire change, no model call, no prefix risk.

---

## WP1 — Render/certification consistency (P0)

**Goal:** one render view; the digest folds exactly the facts that were removed;
a fact may certify a purge only with coordinates the render actually shows.

**Problem it solves:** the current renderer computes `drop` from `lines` but
digests `facts.slice(0, drop)`. `lines` excludes low-priority/emergency facts and
moves memory facts to the end, so the digest can cover a different set than the
lines dropped. Separately, facts render only the first 6 refs (`refs.slice(0, 6)`),
while `isCertified` checks **all** refs; a fact can certify tool results whose ids
never appear in the render. The tool-result handle still carries the id, so this is
not total blindness — but it breaks the stated "the render carries what the purge
claims" invariant and makes the digest's quality unmeasurable.

### Changes

1. Make `renderPlatonicView` authoritative:
   - Build `ordered` exactly as today: durable non-low facts, then rotated memory
     facts.
   - Build `lines: { fact, text }[]` from `ordered` **only**.
   - Keep the emergency raw pointer and the low-priority note block outside
     `maxFactLines` (they are not durable fact lines).
   - If `lines.length > cfg.maxFactLines`:
     - `drop = lines.length - cfg.maxFactLines + 1`.
     - `dropped = lines.slice(0, drop).map((l) => l.fact)`.
     - `digest = digestFacts(dropped, dropped.at(-1)?.ts ?? Date.now())`.
     - `kept = lines.slice(drop)`.
     - `text = STATIC + kept.map((l) => l.text).join("\n") + digestLine(digest)`.
   - Return `renderedFacts = kept.map(l => l.fact)`, `digestFacts = dropped`,
     `droppedFacts = dropped`.
   - This fixes the index-space bug: the digest is built from the same facts whose
     lines were removed, never from `facts.slice(0, drop)`.

2. Certification follows the render:
   - Add `maxFactRefs` for T1 (default 12) and `maxDigestRefs` for the render
     digest (default 64); T2/T3 reuse `maxDigestRefs` (WP2).
   - Build `visibleRefs` from the render view: the refs actually rendered on each
     fact line (normal facts: `refs.slice(0, maxFactRefs)`; digest/T2/T3:
     `refs.slice(0, maxDigestRefs)`).
   - Extend `isCertified(id, facts, payloads, visibleRefs?)`: when `visibleRefs` is
     provided, require `visibleRefs.has(id)`. Keep the self-only check
     (`f.source?.toolId === id && f.refs.length === 1`) on the **original** fact;
     do not truncate the fact's refs, or a multi-ref fact could be misread as
     self-only.
   - In `platonic-context.ts`, pass `visibleRefs` to `applyPlatonicEjection`
     (both the first pass and the pressure pass) and to the planner's
     `certified` computation (`platonic-context.ts:562`).
   - `formatRecallHandle` already ignores `facts` (it takes only ids), so no change
     there.
   - Result: a tool result is ejected only when a *visible* ref or a *visible*
     digest id certifies it. Unrendered refs stay verbatim. That is the honest
     trade; WP0 measures the wire cost.

3. Render update:
   - Normal fact line: render up to `maxFactRefs` refs.
   - Digest line: render up to `maxDigestRefs` (start at 64) compact ids; if there
     are more, split the digest in WP2 rather than certifying invisible ids.
   - Add a `refs=N/M` marker when truncated, so the model knows some coordinates
     are not shown.

4. Correct the documentation:
   - `renderPlatonic` comment (`platonic-core.ts:672-675`) and the README claim
     "byte-stable prefix" must say: stable **below** `maxFactLines`; at the cap the
     oldest line is replaced by a digest, which changes the prefix at that point.
   - `/golden-render` prints `bytes`, `facts`, `dropped`, `digest`, and
     `prefix-stable=false at cap`.

5. Tests:
   - `renderPlatonicView(6 facts)` vs `(7 facts)` with `maxFactLines=4`: assert the
     common prefix ends at the first dropped line, **not** that the render is a
     growing prefix. Rename the existing test to "below cap, render grows as a
     strict prefix."
   - Digest input equals exactly the removed lines. Add a case with an early memory
     fact and later normal facts; the digest must not include the memory fact.
   - A fact with 8 refs and `maxFactRefs=6`, inside a covered band: only the 6
     rendered ids eject; the other 2 results stay verbatim.
   - Emergency/low-priority facts are not digested as durable decisions.
   - A synthetic 141-fact store: for every ejected tool id, certification comes
     from a visible ref rendered on some fact line; an id present only in a
     truncated ref list is **not** ejected.

### Files

`platonic-core.ts` (`renderPlatonicView`, `digestFacts` call site,
`isCertified`/`visibleRefs`, comment), `platonic-context.ts` (ejection/planner
calls, `/golden-render`), `test/platonic.mjs` (render and certification tests).

### Estimate / risk

M (~80-120 LOC). Medium risk: reducing certification can increase wire size
because unrendered refs no longer purge. That is the correct direction (the
alternative is invisible claims), but it must be measured with WP0. No model call.

---

## WP2 — Persisted hierarchical digest (T1 → T2 → T3) (P1)

**Goal:** keep the render bounded **and** keep the dropped knowledge faithful,
with lineage and recall; reduce cap churn by batching drops.

**Problem it solves:** the render-time digest is ephemeral, capped at 60 facts /
1200 chars (so facts beyond the first 60 lose their text), and recomputed on every
overflow (so the prefix changes frequently). A persisted T2 card carries a batch of
T1 facts as a stable, rendered, reference-complete card; T3 folds T2 cards when the
T2 list itself grows.

This is a **quality/lineage** enhancement, not a re-inflation fix. The first draft's
"dropped text re-inflates the wire" diagnosis was wrong; the real costs are lost
summary text and render churn.

### Changes

1. Extend `GoldenFact.source`:

   ```ts
   source?: {
     // existing fields…
     tier?: 1 | 2 | 3;
     covers?: string[];   // fact ids folded into this card
   };
   ```

2. Config (new `PlatonicConfig` keys, all optional with defaults):
   - `renderDropBatch` (default 8): number of T1 facts folded per T2 card.
   - `maxT2Cards` (default 8): visible T2 cards before folding into T3.
   - `maxT3Cards` (default 2): visible T3 cards; a T3 may fold T3s into one rollup.
   - `maxFactRefs` (T1, default 12) and `maxDigestRefs` (T2/T3, default 64).
   - `maxFactLines` caps visible **T1** facts; total rendered fact lines are
     bounded by `maxFactLines + maxT2Cards + maxT3Cards`.
   - Add the keys to the interface, `DEFAULT_PLATONIC_CONFIG`, and
     `parsePlatonicConfig`.

3. Add `maybeDistillOverflow()` in `platonic-context.ts`:
   - Called after a successful checkpoint commit, and after `golden_remember` /
     `golden_commit` that adds facts. It must not run recursively.
   - Compute `visible = factsFromEntries(state.entries).filter(not covered by any T2/T3)`.
   - T2 batches exclude `source.memory` and `priority:"low"` facts; those rotate or
     drop independently and must not be promoted into durable tiers.
   - While the T1 count exceeds `maxFactLines`:
     - Take the oldest `renderDropBatch` T1 facts.
     - `digest = digestFacts(batch, maxTs)`.
     - Set `digest.source = { tier: 2, covers: batch.map(f => f.id) }`.
     - Commit as `kind:"record"` with `text: digest.text`, `facts:[digest]`,
       `spend: []`, `gate:{allow:true, score:1, k, reasons:["tier2"]}`.
   - While visible T2 count exceeds `maxT2Cards`:
     - Fold the oldest `renderDropBatch` T2s into a T3 fact with
       `source: { tier: 3, covers: t2Ids }`, commit as a record.
   - While visible T3 count exceeds `maxT3Cards`:
     - Fold the oldest T3s into one T3 rollup (tier 3 can cover T3 ids); commit.
   - Each commit is append-only. Old facts are never mutated; `covers` is the
     derived hide-set.

4. Render:
   - Compute `hidden = union(f.source.covers)` over all T2/T3 facts.
   - `visible = facts.filter(f => !hidden.has(f.id))`.
   - Pinned memory facts are never covered by a T2/T3 card; they rotate
     independently under `memoryKeep` and stay out of the distill batches.
   - Render order: T3 cards, T2 cards, T1 facts (oldest → newest), then memory
     rotation for T1.
   - T2/T3 lines: `- id [tier2·decision] <text> (refs: …)`. Render all certifying
     refs up to `maxDigestRefs`; if `covers.length > maxDigestRefs`, split the
     batch (T2) or render a compact `#id` list (T3).
   - The renderer must be deterministic across reloads; no timestamps in the text
     beyond the stable fact `ts`.

5. Coverage/certification:
   - Use the WP1 `visibleRefs` over the visible facts.
   - T2/T3 `refs` include all tool ids from their covered facts (`digestFacts`
     already unions refs). A purged tool result is certified by a visible T2/T3
     card, not by an invisible T1 fact.
   - T1 facts covered by a T2 are hidden from the render and no longer certify;
     the T2 card is the carrier.

6. Prefix/cache:
   - A T2 commit hides a batch of T1 facts and inserts a T2 line at the oldest
     hidden position. This changes bytes and can force a re-prefill.
   - Batching reduces the frequency from "every fact past the cap" to "every
     `renderDropBatch` facts."
   - Do **not** claim append-only. `/golden-cache` must show `tier2-commit` as a
     cliff cause.

7. Retention harness:
   - The current `test/retention.mjs` does not exercise `renderPlatonic`; its
     platonic arm uses `renderCapped` (`retention.mjs:91-101`) and `recallable` is
     true whenever a payload exists (line 130), so retention saturates.
   - Add arms:
     - `platonic-render`: uses `renderPlatonicView` and the represented facts.
     - `platonic-render+tier2`: runs the T2 folding derivation (pure helper) before
       rendering.
   - Add a `factTextRetained` measure: a needed fact counts as retained if its text
     (or a T2/T3 card covering it) appears in the rendered output. Keep the existing
     payload-recall measure separate.
   - Acceptance: at matched budgets, `platonic-render+tier2` ≥ `platonic-render`
     on fact-text retention; render bytes stay within the cap; every original tool
     id still has a recall path.

### Files

`platonic-core.ts` (`GoldenFact.source`, config, render view, pure T2/T3 helper),
`platonic-context.ts` (`maybeDistillOverflow`, commit path, `/golden-status`),
`test/platonic.mjs`, `test/retention.mjs`, `bench/` results.

### Tests / acceptance

- 141 T1 facts, batch 8: every dropped T1 id appears in exactly one T2 `covers`;
  every T2 card renders a dense batch summary; render bytes are bounded.
- T2 overflow creates T3; T3 rollup keeps every tool id recallable.
- Reload the store from disk: render is byte-identical (deterministic).
- A T2-covered tool result is still certified by the visible T2 card; a tool id
  only present in an invisible T1 fact is not certified.
- `platonic-render+tier2` retention ≥ `platonic-render` at matched budgets.

### Estimate / risk

L (~200-300 LOC + tests). Medium-high risk: it touches the render/coverage single
source of truth and introduces batched re-prefill. WP0's cache ledger is the guard;
WP1's render view is the prerequisite.

**Trigger:** WP0 shows repeated `render-changed` cliffs or lost fact text past
`maxFactLines`. Do not build this before WP1 is green.

---

## WP3 — Content search / recall (P1)

**Goal:** a model that half-remembers an output can find it, without adding a
second retrieval primitive.

**Decision:** extend `golden_recall` with an optional `query` parameter rather than
registering `golden_search`. One tool means every returned tool id is recallable by
the same tool, and the tool count/schema stays stable. Note: any new parameter
changes the frozen tool schema, so a fresh session is required — the same as a new
tool (§25). Mention that in the command help, not in telemetry.

### Changes

1. `golden_recall` parameters:

   ```ts
   Type.Object({
     id: Type.Optional(Type.String({ description: "tool-call id or 8-char prefix" })),
     query: Type.Optional(Type.String({ description: "keyword search over facts and stored outputs" })),
     limit: Type.Optional(Type.Number({ description: "max matches (default 8, max 20)" })),
   })
   ```

   Exactly one of `id` / `query` is required. Keep the current exact/prefix id
   behavior unchanged.

2. Query path:
   - `facts = factsFromEntries(state.entries)`,
     `payloads = payloadsFromEntries(state.entries)`.
   - Normalize with the existing `tokenSet`; score facts by Jaccard over
     `text + refs`, payloads by Jaccard + substring boost.
   - Return top `limit` matches:
     ```
     golden_recall(query='…') → 3 matches
     - tool a1b2c3d4 (bash) score 0.82: <120-char snippet>
       golden_recall('a1b2c3d4') for the full body
     - fact Fxyz (decision) score 0.61: <160-char text> [tool refs: t1, t2]
     ```
   - Cap total output at ~4 KB; cap each snippet.
   - If a fact has no tool ref, say it is a fact match and give its text; do not
     claim it is recallable by id.

3. Tests: ranking, substring, no-match message, id path unchanged, limit cap,
   fact-without-refs case, output size bound.

### Files

`platonic-context.ts` (`golden_recall`), `platonic-core.ts` (scoring helper if
extracted), `test/platonic.mjs`.

### Estimate / risk

S–M (~50-80 LOC). Low risk: read-only over the existing store; no wire change
beyond the tool schema. Tool output size is the only real risk; cap it.

---

## WP4 — Tool-name-aware protection (deferred, not planned)

The original P0-1. **Do not implement as written.**

Why not:
- `protectedIds` only matters for spent-but-uncovered results
  (`platonic-core.ts:826-827`). Fresh results are not eligible for ejection at all
  (no band covers them); the tail count is not what protects them.
- §21's 51k result is handled by `emergencyFold` clipping
  (`platonic-core.ts:1330-1337`); the newest two results are deliberately always
  visible after §22.
- Upstream's `neverPreserveRecentTools` default caused the fold→re-read loop
  (#1198/#1277); their remedy is to remove `read` from the exclusion list.

If a real 64k session shows a **spent/uncovered** oversized `bash` result being
retained, revisit with:
- `neverPreserveTools` in `PlatonicConfig`, explicitly passed through
  `ejectionCfg()` (it merges `state.cfg`, not `state.pcfg`).
- Default `["bash"]`; keep `read` protected.
- Apply the filter to the pressure planner's `protected` flag
  (`platonic-context.ts:554-564`) and, if needed, `emergencyFold`'s
  `alwaysProtected` — not just `protectedIds`.
- A regression test for the fold→re-read loop; watch `golden_recall` counts.

---

## WP5 — Decompress/exemption (P2 research)

**Goal:** restore a folded range verbatim when exact detail is needed again,
beyond per-id recall.

**Correction:** payloads are tool outputs only. Do not reconstruct a range from
them. pi's branch still has the original messages; the plugin only needs to stop
folding a range.

### Sketch

- Add an append-only `kind:"exempt"` entry:
  `{ fromTs, throughTs, untilSeq, reason }`.
- `coverageFromPlatonic` skips bands overlapping an active exemption.
- `applyPlatonicEjection` returns the original messages for the exempt range (they
  already come from pi's `context` event).
- The exemption expires at the next checkpoint (`seq > untilSeq`) or on a command.
- A tool/command to request it; a range handle is an open question (tool ids are
  available from handles, but assistant text has no id). Options: `fromTs`/`toTs`
  from the model, or a `/golden-decompress <fromSeq> <toSeq>` command.
- Risks: restoring a range changes the prefix and forces a re-prefill; exemption
  lifetime; undo interplay; stale entries after a crash. Do not build until a real
  session needs it and WP0 shows the cache cost.

---

## WP6 — Model-decided nudge timing (P2, not planned)

The main model already decides timing:
`<context-status>` says "COMPACT: call `golden_compact(mode=knowledge)`", and the
tool exists. Upstream's `nudgeModelDecided` is a *second* model making a side call
over the cached prefix; our evidence call is small and
`cacheRetention:"none"` (`platonic-context.ts:333`). A full-prefix side call is a
new latency/VRAM class on an 8GB local model.

If WP0 shows folds at healthy usage with no model action, first tune the status
thresholds / add a defer signal. A side call is a last resort and must be bounded
(short prompt, hard timeout, no full-prefix duplicate).

---

## Sequencing

```
WP0 (instrument; no behavior change)
  ├─ WP1 (render/certification consistency)
  │    └─ WP2 (persisted T1→T2→T3)
  ├─ WP3 (search; independent after WP0)
  └─ WP5 (research, only with a real trigger)
WP4 deferred; WP6 not planned
```

First PR: **WP0 only**. It is measurement, reversible, and proves or disproves the
cache claims.
Second PR: **WP1**. It is the correctness pass; expect a wire-size trade-off.
Third PR: **WP2**. It is the structural win; gate it on WP0's cache ledger and the
updated retention harness.
WP3 can run in parallel with WP1/WP2 if the tool-schema change is acceptable.

---

## Adjacent fix (opportunistic)

`emergencyFold` accepts `emergencyOutputKeep` and `minKeep`, but every call site in
`platonic-context.ts` (lines 527, 529, 682, 907, 916) stops at `seq` and silently
uses the default `emergencyOutputKeep = 2`. A user who sets the config key gets the
default anyway. Pass `state.pcfg.emergencyOutputKeep` (and `minKeep` if used) when
touching that path. This is not a work package; fold it into WP1/WP4 if either
touches emergency folding.

---

## Verification

Run for every PR that touches the core:

```sh
node test/platonic.mjs
node test/run.mjs
node test/retention.mjs
node test/loader-probe.mjs   # or the project's loader probe
```

New tests to add:

- `golden-cache` hit% math, per-turn delta, model-switch and render-change flags.
- `renderPlatonicView` digest input equals the removed lines; memory/low-priority
  facts are not digested as durable decisions.
- Certification follows rendered refs; unrendered refs never certify.
- At the cap, the render is **not** a strict prefix; below the cap, it is.
- T2/T3 coverage: every dropped T1 fact is in exactly one T2 `covers`; T2 cards
  fold into T3 without losing ids; every tool id that is purged is present in a
  visible T2/T3 ref; unpurged results stay verbatim.
- Retention harness: `platonic-render+tier2` ≥ `platonic-render` on fact-text
  retention at matched budgets.

Live acceptance (manual, 64k knowledge session):

1. Record `/golden-cache` baseline before WP1/WP2.
2. Run a session past `maxFactLines` and confirm `/golden-cache` attributes the
   render change; no request exceeds the window.
3. After WP2, confirm the T2 cards are visible, every handle resolves, and the
   cache ledger shows batched (not per-fact) render cliffs.
4. Record the evidence in `FINDINGS.md`; move the item from this plan only when the
   evidence is in.

---

## Expected complexity summary

| WP | Tier | Size | Risk | New model call? | Wire/prefix impact |
|---|---|---|---|---|---|
| WP0 cache/render attribution | P0 | S–M | Very low | No | None (sidecar only) |
| WP1 render/certification consistency | P0 | M | Medium | No | May increase wire (honest refs); fixes digest |
| WP2 T1→T2→T3 distillation | P1 | L | Medium-high | No | Batched re-prefill on T2 creation; bounded render |
| WP3 search/recall | P1 | S–M | Low | No | Tool schema only |
| WP4 tool-name protection | Deferred | — | — | No | — |
| WP5 decompress/exemption | P2 | M–L | Medium-high | No | Re-prefill on restore |
| WP6 model-decided nudge | Not planned | — | — | Yes | Hot-path side call |

---

## Open decisions

1. **Ref visibility:** render all refs (longer lines, exact certification) vs
   render `maxFactRefs` and stop certifying the rest (shorter lines, more verbatim
   results). Recommendation: render 12 for T1, 64 for T2/T3, and certify only what
   is rendered.
2. **`renderDropBatch`:** 8 is a starting point. Measure the cache-churn reduction
   against the sudden loss of 8 old fact lines. If 8 is too aggressive, 4.
3. **T2/T3 caps:** `maxT2Cards=8`, `maxT3Cards=2` are starting points. The goal is a
   bounded render, not a perfect hierarchy.
4. **Search shape:** `golden_recall(query)` vs a separate `golden_search`. The
   former is the plan; switch only if model testing shows the optional parameter is
   not discovered.
5. **Decompress range handle:** tool ids are easy but exclude assistant text;
   timestamps are general but the model does not know them. This is the main reason
   WP5 stays research.

## Non-goals

- No proxy/transport rewrite.
- No change to the conservation gate as the default fold authority.
- No flat 50k nudge constant.
- No threshold re-tuning (`emergencyEstimateSafety`, `emergencyBudgetPct`) in this
  plan; that remains a separate live-A/B question.
