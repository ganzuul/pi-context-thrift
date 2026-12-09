# Review: pi-context-thrift as used during the status-manager rework

Reviewer: the coding agent running the session (pi, local model).
Scope of observation: one long, bug-heavy rework of `/home/nos/labware/status-manager`
(≈20.6 h of wall-clock across several sessions, 17 smoke-test groups, ~1900 lines of
TypeScript written/rewritten, plus a crash fix in this repository).
Evidence: the live `<golden>` block and `<context-status>` telemetry in context, plus the
per-scope store at `~/.pi/agent/golden-context/--home-nos-labware-energy-label--/golden.jsonl`
(232 entries, 29.5 MB, 225 checkpoints + 7 records).

## Verdict

Worth keeping on. It carried the session: the work involved re-reading the same handful of
files (`grid.ts`, `footer.ts`, `status-api.ts`, `config.ts`) across many turns, and the
pinned facts meant most of those reads did not happen twice. One crash was severe enough to
kill the app, and it was in this plugin, not in the code under test — that is the main
black mark. Pruning was correct in the "nothing was lost" sense and questionable in the
"gated" sense: the gate never certified anything in this scope, so every contraction came
from the emergency path.

## Did it help?

Yes, concretely:

- **Pinned facts replaced re-reading.** Facts like the `grid.ts` export surface
  (`CellAddr`, `resolveGrid`, `renderGrid`, `columnWidths`), the `pi` settings encoding
  (`{"source": …}` vs `"extensions": ["-"]`), and the host-provided `peerDependencies`
  rule were stated once and then used for the rest of the session. Several files were
  never re-opened after the fact landed.
- **Dead ends stayed dead.** The `TransitionTracker` decision (delete, not re-verify) and
  the "row claiming was the wrong model" correction were recorded as decisions with
  reasons, which stopped me from drifting back to a design we had already rejected.
- **Telemetry was honest about pressure.** `<context-status>` reporting ~30% of a 1 MB
  window let me keep working without compaction theatre; the emergency fold never fired
  spuriously in this session.
- **Cards were a good unit.** One dense card per phase (line table → grid → contest →
  vanilla consumption → `/status`) matched how the work was actually chunked.

## Friction

Low overall, with two sharp edges.

**Low:**

- `golden_remember` was the right granularity — one fact per call, no ceremony.
- `golden_recall('id')` recovered ejected tool output verbatim when I needed an exact
  signature; that saved at least two re-runs of `rg`.
- Nothing in the workflow required me to think about the store, the scope key, or the
  config; it was genuinely in the background.

**High (one incident):**

- **Stale-context crash.** Switching sessions while golden prefill was running crashed pi:
  `commitCheckpoint` (platonic-context.ts:364) is async, outlived its event context, and
  the `finally` block read `ctx.ui` unguarded — `assertActive` threw and the exception
  escaped into the run loop. Severity: app-killing. Frequency: one occurrence, but it
  happened during ordinary use (session switch), not under stress. The fix (`safeUi()` in
  `platonic-core.ts`, applied to every UI touch in the checkpoint path) is small and the
  pattern should be the default everywhere a captured ctx can outlive an await.

**Minor:**

- `golden_task_end` returned `no active task` once after the task had already been ended by
  a previous card; harmless, but it is a dead-end message that reads like a failure.
- Two overlapping turn-shaping hooks (`<loop-catch>` and the `<problem-solving>` block both
  tell the model when to stop and produce output). They did not conflict in practice, but
  they are redundant instructions in a context-constrained harness, which is the opposite
  of this plugin's purpose.

## Confusing or clarifying?

Mostly clarifying. The stamp vocabulary (`[fact]` / `[open]` / `[conflict]` /
`[superseded]`, with WHO / WHAT / WHEN drawers) was understandable from the first card and
never needed re-derivation — the "filed under WHO/WHAT/WHEN" line in the block did a lot
of work. `[superseded]` in particular is the right primitive: it records a replaced design
without deleting the reason it was replaced.

Two things were confusing:

1. **The gate's silence.** The store shows 225 checkpoints with `allow: false`, `score: 0`
   and no `nullScore` in this scope, with reasons like
   `emergency fold: knowledge gate bypassed at the context-window boundary`. From the
   model's side this is invisible: the block just gets smaller. I could not tell whether
   the knowledge pass had declined, failed, or was never eligible. A one-line runtime
   notice (behind `PI_GOLDEN_DEBUG`) when the gate has no null baseline would have made
   the behaviour legible.
2. **Card vs phase vs task.** `golden_task_start` / `golden_task_end` vs the phase cards
   was not obviously different at first; the distinction (task accounting staged out, only
   pinned facts + card carry forward) only became clear after the first end-of-task card.

## Did it prune spent information correctly?

Split answer, because the two claims in the README behave differently here.

**Losslessness: held.** No verbatim tool output was lost. `golden_recall` resolved handles
to full bodies; the store retains payloads per checkpoint (up to 152 payloads in one entry,
largest single entry 544 KB). Nothing was silently destroyed, and the `<golden>` prefix was
byte-stable until the fact cap.

**Gated pruning: did not engage in this scope.** Every one of the 225 checkpoints in this
scope has `allow: false` with `score: 0` and `nullScore` undefined; the contractions that
did happen are recorded as emergency folds that bypass the gate at the window boundary. So
the "evict nothing unless a rendered card certifies it" property was never exercised here —
what kept the window healthy was the emergency path plus the fact cap, not the gate. That
is consistent with the documented fall-through ("knowledge mode falls through to emergency
when it can't commit"), but it means the headline guarantee is untested on this workload,
and a reader of the store would reasonably conclude the gate is broken rather than
uncalibrated.

**Retention of spent information: good.** Superseded designs (row claiming, the tracker,
the `pi` manifest) stayed as `[superseded]`/`[decision]` facts with reasons instead of
being re-litigated, and genuinely spent detail (old file contents, superseded configs) fell
out of the live tail without leaving dangling references. The failure mode I would expect
from a lossy summarizer — confidently restating a stale API — did not occur.

**Cost:** 29.5 MB for one scope over ~20 h, with a 544 KB worst-case entry. Append-only and
per-scope is a defensible choice, but verbatim payloads at that size are the reason; a
per-entry byte cap or compression would make the store cheaper without touching the
losslessness claim.

## Recommendations

1. Keep `safeUi()` as the required pattern for any captured ctx that crosses an await, and
   mention it in the README's failure table.
2. Emit a one-shot debug line when the gate has no null baseline, so "uncalibrated" is
   distinguishable from "refused".
3. Collapse the two turn-shaping hook blocks into one; the duplication costs context.
4. Cap or compress per-entry payloads; keep the verbatim guarantee.
5. Make the `golden_task_end` already-ended path silent rather than a dead-end message.