# SPEC v0.4 — Card-index compaction, pressure-driven eviction, and matched-budget retention

**Status:** Accepted design, amended 2026-11-27 v2; v0.4.1 cleanup 2026-11-30.
**Steps 1–5 implemented (2026-11-27):** (1) schema split `kind`+`stamp`+`drawer`, `[fact]`
preserved, `deriveDrawer`; (2) `nullScore`/`minAlignmentMargin`, `certified`/`isCertified`,
`citedToolIds`/`influenceFraction`, no self-cert, `certified⇒payload`; (3) `planEviction` +
`evictionMode`, `Q`/`θ(p)`/lease-value, referee, `off` reversible, `opts.only`; (4)
`evictionMode:"pressure"` default (the v0.2 `legacy` arm was removed in v0.4.1); (5)
`test/retention.mjs` + `bench/RESULTS-retention.md`, Level-A, `PI_REPLAY_FIXTURE`.
**186 platonic + 56 shared-core + retention harness green.** See `FINDINGS.md §27`. Target
`v0.4.1-alpha.1`, single runtime path.
**Predecessor:** v0.3 platonic mode (`platonic-core.ts`, `platonic-context.ts`, `FINDINGS.md §19`–`§26`).
**External grounding:** Huh et al. 2024 (Platonic Representation Hypothesis, arXiv:2405.07987v5);
Alabdulkareem et al. 2026 (SwaT, arXiv:2610.15095v1) and Attention Matching (Zweiger et al. 2026,
arXiv:2602.16284); the card-index (*Kartei*) tradition as a physical antecedent.

---

## 1. Why this spec exists

v0.3 fixed the *catastrophic* failure: an empty evidence summary no longer purges tool output
(the gate blocks the commit). It left two softer problems:

- A summary can be well-formed yet **not carry what a tool returned** — it can name a tool id
  without transporting the result. The v0.3 gate checks only (a) a tagged line exists, (b) a
  verbatim payload exists off-wire, and (c) kernel alignment clears a hardcoded `0.5`.
- `minAlignment: 0.5` and `k: 3` are asserted, not calibrated; the same raw score is strict on a
  2-fact turn and lax on a 50-fact turn.
- The earlier draft of this spec proposed a fixed "60% of tool ids cited" rule. That is a proxy,
  not a policy: it ignores how much space is actually needed and treats every tenant alike. It is
  **superseded** by §5.4; the fraction is retained as a *reported metric* only.

Two external sources supply the missing pieces:

1. **SwaT / Attention Matching** — keep a smaller representation that *preserves the influence of
   the original*, with an explicit size/fidelity budget; evaluate at matched budgets.
2. **The card index (*Kartei*)** — a mature human system for exactly this problem: uniform small
   cards, an ordering criterion, guide cards for groups, and **file-out cards / out guides** that
   mark a removed card and say where it went. Nothing vanishes silently.

SwaT's KV transfer itself remains a non-goal (§2).

---

## 2. Goals and non-goals

### Goals

- **G1.** Make transport verifiable: a tenant is evictable only if a retained **card** certifies it
  and its verbatim payload is recallable.
- **G2.** Replace the asserted alignment floor with **signal-above-null** calibration, absolute
  floor retained as backstop.
- **G3.** Make eviction **pressure-driven and value-ranked**: free exactly what the budget requires,
  starting with the least valuable certified tenants. The model expresses "worth retaining"
  through the cards it writes, not through a lease/value schema.
- **G4.** Give the model a **small, familiar vocabulary** — three drawers (WHO/WHAT/WHEN) and four
  stamps (fact/open/conflict/superseded), borrowed from card-index practice.
- **G5.** Provide a deterministic, matched-budget retention harness with results in `bench/`.
- **G6.** Prove digest-folding (guide cards) preserves cross-references and recallability.

### Non-goals

- No KV-cache capture/transfer; pi/llama.cpp exposes no K/V tensors and context must be readable
  and exportable.
- No trained mapper, cross-family/vision/language transfer, or cache composition.
- No model-facing lease, quota, knapsack, certificate, or proposal schema — all internal.
- No change to wire-level prefix stability, warm prefill, KV anchoring, takeover, or scoping.
- No claim of SwaT-scale gains; text remains the channel.

---

## 3. Terminology

### Card-index vocabulary (the model-facing metaphor)

| German | English | Role here |
|---|---|---|
| Kartei | **card index / card file / card catalog** | the golden store |
| Karteikarte | **index card** | one dense `GoldenFact` line |
| Ordnungskriterium | **ordering criterion** | `refs` + kernel; retrieval depends on the index, not prose |
| Leitkarte | **guide card / divider** | a digest fact grouping older cards |
| Fehlkarte / Fehlsignal | **file-out card / out guide** | the eject handle: marks absence and supplies a retrieval path |
| Personenkartei | **name index** | WHO drawer |
| Sachkartei | **subject index** | WHAT drawer |
| Terminkartei | **tickler file / follow-up file** | WHEN drawer |
| Archiv (Mikrofiche) | **archive** | off-wire JSONL payload store |

### Technical vocabulary (internal only)

| Term | Meaning |
|---|---|
| **Tenant** | Any resident context object: tool result, thinking block, covered text, fact. |
| **Certificate** | A retained card whose `refs` contain a tenant's tool id, plus its off-wire payload. |
| **Null alignment** | Mean kernel between deliberately *unpaired* transcript and summary facts — the chance baseline. |
| **Pressure** `p` | `U / B`, where `B = W − R − M`. |
| **Quota** `Q` | `max(0, U − B)`: **tokens** that must be freed. Computed, never chosen by the model. |
| **Lease value** `v_i` | Estimated future utility of tenant `i`, from deterministic features. |

**Stamp vs kind vs drawer — three orthogonal axes** (the v0.3 code merges `[fact]→decision`; v0.4 separates them):

- **`stamp`** — epistemic status, model-emitted, rendered verbatim: `fact` | `open` | `conflict` | `superseded`. `[fact]` is **not** rewritten to `decision`.
- **`kind`** — provenance/value class, derived in code: `evidence` | `decision` | `entity` | `chatter` (+ `open`/`conflict`/`superseded` states). `base(kind)` uses this.
- **`drawer`** — filing location, derived in code: `who` | `what` | `when`. Orthogonal to both.

---

## 4. Requirements

| ID | Requirement | Priority |
|---|---|---|
| FR-1 | Compute `citedToolIds` / `uncitedToolIds` per checkpoint; exclude self-citation. Report fraction as a metric, not a gate. | Must |
| FR-2 | Gate blocks only on: invalid summary, missing payload, or failed alignment conditions (FR-5). | Must |
| FR-3 | No tenant is evicted without a valid certificate, except thinking blocks. Certificate = a rendered card whose `refs` contain the id **and** the verbatim payload exists off-wire; no self-certification. Tool-call ↔ result pairing stays valid. | Must |
| FR-4 | Compute pressure `p`, budget `B`, quota `Q`, and lease values **in tokens**; evict lowest `v_i/s_i` certified tenants first until `Q` is met. | Must |
| FR-5 | Compute null alignment; allow only when `score >= minAlignment` **and** `score − nullScore >= minAlignmentMargin` (0.15); fall back to the absolute floor when null is undefined. Verify `score` inflation (self/pairing) against `score − nullScore`. | Must |
| FR-6 | Derive a WHO/WHAT/WHEN drawer for each card deterministically, independent of `kind`, with explicit tie-break; render drawer. Model is not asked to classify. | Must |
| FR-7 | Replace `EVIDENCE_SYSTEM_PROMPT`/`PLATONIC_EVIDENCE_SYSTEM` with the short card-index contract in §5.2; simplify the preamble and handle. | Must |
| FR-8 | Provide a deterministic internal eviction planner + referee with a safe fallback (no eviction + warning). | Must |
| FR-9 | `digestFacts` (guide cards) retains **all** refs of folded cards (no cap); a folded tool id stays recallable and pairable. | Should |
| FR-10 | Deterministic matched-budget harness (`test/retention.mjs`, `bench/retention.json`), ≥3 budgets, ≥2 arms. | Must |
| FR-11 | Optional model-backed arm documented only; no live inference in CI. | Should |
| NFR-1 | All new entry/card fields optional; v0.2/v0.3 stores load unchanged. | Must |
| NFR-2 | No new dependency; core stays pure and jiti-testable; **no new model calls on the agent path** (guide cards come from deterministic `digestFacts`, not a digest model call). | Must |
| NFR-3 | Every new behavior covered by offline tests; both existing suites remain green. | Must |

---

## 5. Design

### 5.1 Card-index mapping

```
golden store        → card index (table of structurally identical cards)
GoldenFact          → index card: one dense, absolute line + refs
digest fact         → guide card: groups older cards by subject
eject handle        → file-out card / out guide: "card removed, recall here"
off-wire JSONL      → archive: verbatim payloads
WHO / WHAT / WHEN   → name / subject / tickler drawers
fact/open/conflict/superseded → four stamps on a card
```

**WHO/WHAT/WHEN drawers** are named entities and filing locations; **kind** (`evidence`/`decision`/
`entity`/`chatter`) is provenance. A card has **one drawer + one kind + one stamp**, all assigned
in code. Drawer definitions (model reads, does not emit):
- **WHO**: people, agents, named entities, and the *actors* a fact concerns (and where known, the
  files/tools/ids they acted on — recorded in `refs`, not as the drawer);
- **WHAT**: decisions, results, claims, facts;
- **WHEN**: dates, deadlines, event order, time-sensitive items.

Derivation (deterministic, no ref-vs-time collision; `kind` and `refs` are set independently):
```
named entity in text / actor present            → WHO
else if text has a date or ordering word         → WHEN   ("before","after","deadline", ISO date)
else                                             → WHAT
```
**Tie-break order is WHO → WHEN → WHAT**, documented. `refs` (paths/tool ids) are recorded
separately in `refs`, **not** used as the drawer. `GoldenFact` gains optional `drawer`; old facts
without it render unchanged. **Render** shows `stamp`, `kind`, `drawer`, `id`, text, `refs`.

### 5.2 Model-facing contract (the only instructions the model sees)

**Evidence call** (short, concrete, familiar categories):

```
You are filing index cards about completed work.

Three drawers (for context; you do not emit them):
- WHO: people, agents, named entities, actors (with their files/tools/ids in `refs`)
- WHAT: decisions, results, claims
- WHEN: dates, deadlines, event order

Four stamps:
- fact: observed and verified
- open: unresolved or unverified
- conflict: two results disagree
- superseded: was true, now replaced — say by what

Write one card per tool result, exactly:
  [stamp] tool #id: one short line

If you set a card aside, still name its #id so an out-guide can find it.
```

`parseSummaryFacts` keeps recognizing the four stamps; no new tag vocabulary. **A stamp is not a
kind**: `[fact]` is rendered verbatim; `kind` (`evidence`/`decision`/`entity`/`chatter`) and
`drawer` are set independently in code. An unverified inference is `[open]`, not `[fact]`.

**Golden preamble** (two sentences; no kernel/gate theory):

```
Notes from earlier work. Each line is a fact, an open item, a conflict, or a superseded item, filed under WHO, WHAT, or WHEN.
A "[golden] ... golden_recall('id')" handle is an out-guide: the full result is stored — call golden_recall('id') when you need it.
```

**Handle** (one key; metadata stays in the audit line):

```
[golden] bash #a1b2c3d4 ejected; golden_recall('a1b2c3d4')
```

**Guide cards are produced in code**, not by an optional digest model call (NFR-2). `digestFacts`
(§5.7) constructs one line preserving useful detail and **all** refs (`#id`s); code verifies ref
coverage. A model-written line would need a separate documented exception to NFR-2, not agent-path.

**Model-facing contract is satisfied by the model's own cards**: a card naming `#id` is the
structural certificate that makes a tenant evictable; a digest card certifies a whole group. The
model never sees leases, quotas, value numbers, knapsack inputs, or proposal schemas. This is
about `<golden>`; the orthogonal **`<context-status>`** tail note (context usage telemetry) is
separate, simple, and exposes no eviction `Q`/`v_i`.

### 5.3 Certificate / influence computation (internal)

```
citingFacts = summary.facts ∪ transcript.facts.filter(kind ∈ {"decision","entity"})

for each toolId:
    certified = citingFacts.some(f => f.refs.includes(toolId))
             && !(citingFacts.some(f => f.source?.toolId === toolId && f.refs.length === 1))
```

The second clause blocks self-certification. `[open] tool #a1b2c3d4: unverified` counts as
certified — it records influence even when unresolved (the AM analogue). `influenceFraction` is
written to `gate` for `/golden-status`, never used as a gate condition.

**Reconciliation with v0.3 purge.** v0.3 evicts when `covered.allow` OR `spent && payload`.
v0.4 **tightens** this: `certified(i) ⇒ payloadPresent(i)`. Eviction requires *both* a rendered
certifying card and an off-wire verbatim payload. A spent id with no rendered card must not purge
(cf. my v0.3 `applyPlatonicEjection`, which checks `spentWithPayload`; v0.4 adds the
rendered-card requirement). **Emergency-mode facts** (raw `refs:[id], source.toolId=id`) are
transport, not self-certification: either exclude them from `citingFacts`, or relax the
self-block so an emergency fact can't certify its own tool id. And in v0.3 emergency the purge
channel is spend + payload, not `certified()` — keep those paths distinct.

**Protected tenants** are never evicted regardless of value: `keep reply`, `protected tail`
(recent turns + last tool results), `uncertified`, `thinking`-exempt notwithstanding, and —
**added** — the **active user instruction** (the current task/latest unresolved user request).
The v0.3 emergency fold once hid the original "bug hunt…" instruction; do not let the planner
recreate that.

### 5.4 Pressure-driven eviction planner (internal)

**Budget and quota** (arithmetic):

```
B = W − R − M                          (tokens; W window, R output reserve, M safety margin)
U = Σ tenant tokens + system + tools   (tokens; normalized via a chars/token estimate + measured correction)
p = U / B
Q = max(0, U − B)                      (tokens; in-flight); idle target: free down to β·B, β < 1
```
**Units are tokens throughout** (`W,R,M,U,Q,s_i`, `freed`, §6.1 budgets). `s_i` is a tenant's
token size; bytes are converted.

**Lease value** (deterministic features; no model estimate). Higher `v_i` ⇒ retained; **evict
lowest `v_i / s_i`.**

```
v_i = base(kind) · exp(−Δt/τ) · uniqueness_i · reacquireCost_i · (1 + α·citations_i) · confidence_i
```

Defaults (conservative; measured in harness):
- `base`: evidence=1.0 > decision=0.7 > entity=0.4 > chatter=0.1; **thinking=0**; `Δt`=age in ms; `τ`=30 min;
- `uniqueness_i ∈ [0.2,1]`: lower when several cards already substitute for it;
- `reacquireCost_i ∈ [0.5,2]`: **expensive-to-reacquire ⇒ higher value ⇒ retained** (web search/long
  build=2, `ls`=0.5);
- `α=1`, `citations_i` = count of cards/replies naming its id;
- `confidence_i`: `[open]`/`[conflict]` multiplier 1.5 (>1; unresolved is valuable); verified=1; superseded=0.3.

**Eligibility threshold** (this is how "how much space it needs" enters):

```
θ(p) = θ₀ · (1 + γ·p²)
```

θ rising with `p` makes **more certified** tenants eligible as pressure grows; it can never make
**uncertified** tenants eligible — `certified OR thinking` remains a hard filter. (At low pressure
only already-certified covered tenants are eligible; `thinking` always is.)

**Protected** (never evicted regardless of `v_i`): `keep reply`, `protected tail`, `uncertified`,
`active user instruction`, tool-call ↔ result pairing.

**Selection** — constrained knapsack; greedy by value density `v_i / s_i` (ascending) is the
default, exact 0/1 knapsack optional:

```
maximize   Σ_{i retained} v_i
subject to Σ freed tokens ≥ Q
           retained ⊇ {keep reply, protected tail, active instruction, all uncertified tenants}
           ∀i evicted: certified(i) or kind(i) == thinking
           tool-call ↔ result pairing intact
```

**Guide-card action** — when no candidate set can meet `Q`, the planner clusters low-value
certified tenants by kernel similarity and emits a one-line guide card whose `refs` cover **all**
clustered refs. **Produced by `digestFacts` in code** (no model call; NFR-2); code verifies ref
coverage. (A model-written line is not part of this path.)

**Referee** — every plan is checked before application: `Q` arithmetic, certificate validity, ref
coverage of digests, protected tenants untouched, pairing intact, new cards pass §5.2 validation.
On rejection: fall back to deterministic greedy; if even that cannot meet `Q`, leave tenants
verbatim and warn. Honest growth beats silent loss.

**Relationship to v0.3 emergency.** The pressure planner is the *idle/below-window* path. At a
hard full-window boundary, keep v0.3's separate **emergency operator** on top: it must still
bypass the knowledge gate (a blocked gate can't cancel compaction) **but may only evict
`certified` or `thinking`** — it never weakens the transport invariant. A model-triggered
`golden_compact(mode=emergency)` is a hint, not a bypass.

### 5.5 Gate changes (`compactionGate`)

Current checks (summary valid, payload present, absolute alignment floor) remain. Add the null
margin; drop any fraction-based block:

```
if (!summary.ok) → block
if (any toolId lacks verbatim payload) → block
if (score < minAlignment) → block
if (nullScore !== undefined && score − nullScore < minAlignmentMargin) → block
```

Null alignment = mean `factKernel` between each X evidence fact and every Y fact that is *not*
its paired observation (no shared ref). With one Y fact or no unpaired candidates, `nullScore` is
undefined and the absolute floor alone applies. No embeddings, no extra model call.

**Convergence (intuition, not a proven theorem).** Suggestive potential `Φ = Σ retained v_i − λ·U`.
A certified eviction lowers `U` without lowering `Σ v`, but `v_i` is recomputed each pass (decay,
new citations, new tenants), so `Φ` is **not automatically** monotone. With decaying leases and no
new input, repeated compaction reaches a fixed point once no remaining tenant is both eligible and
certified. **Require a test**, don't assert monotonicity.

**`score` inflation caveat.** v0.3 `nearest()` includes self + the paired observation, inflating
`score`. `nullScore` is computed separately, so `score − nullScore ≥ minAlignmentMargin` is the
real check; **verify `score` isn't inflated artificially** (and that `score` can't exceed null by
construction) with a numerical test.

### 5.6 Data format and config

`PlatonicEntry.gate` gains optional fields (old 4-field gates stay valid):

```json
"gate": {
  "allow": true,
  "score": 0.78,
  "nullScore": 0.21,
  "margin": 0.57,
  "k": 3,
  "citedToolIds": ["a1b2c3d4"],
  "uncitedToolIds": ["e5f6a7b8"],
  "influenceFraction": 0.5,
  "pressure": 0.82,
  "quotaTokens": 1024,
  "evicted": [{ "id": "e5f6a7b8", "valueDensity": 0.12, "certificate": "F1x..." }],
  "reasons": []
}
```

`GoldenFact` gains optional `drawer`. `parsePLine`/`pLine` already pass unknown `gate` subfields
through; only the types need widening.

New keys under `platonic` in `config.json`:

| key | default | meaning |
|---|---|---|
| `evictionMode` | `"pressure"` | internal planner; `"off"` = v0.3 fixed-band behavior for A/B |
| `minLeaseValue` | `0.35` | `θ₀` in the eligibility threshold |
| `valueGamma` | `1.0` | curvature of `θ(p)` |
| `minAlignmentMargin` | `0.15` | required signal above the null baseline |
| `idleOccupancyTarget` | `0.7` | `β` for idle checkpoints |

Removed from the config surface: `influenceMode`, `influenceMinFraction` (now a metric only).
No change to `goldenStoreRel`, `scope`, or pi hooks.

### 5.7 Guide-card cross-dependency (FR-9)

`digestFacts` already collects refs. **Retain ALL refs of folded cards** — remove v0.3's
`.slice(0, 24)` cap, and ensure `lines`/`text` truncation can't drop a `ref`. Add a check that for
each folded card its refs appear in the guide card's `refs`, and `recallPayload(entries, ref)`
still resolves after folding. No format change — guide cards are ordinary `GoldenFact`s.

---

## 6. Evaluation harness

### 6.1 Level A — deterministic structural retention (must)

`test/retention.mjs` + `bench/retention.json`:

- **Fixtures:** recorded pi session exports via `PI_REPLAY_FIXTURE=<glob>` (no session data ships
  with the repo). **Harness must parse both** pi base64-in-HTML exports and JSONL. Derive the last
  user question, the tool ids cited by the final answer ("needed evidence"), and existing checkpoint
  boundaries. **"Needed evidence" ground truth is itself fuzzy** (it's inferred from the final
  answer); state the heuristic and keep it deterministic.
- **Arms:** `no-compaction`, `platonic` (`evictionMode: off`), `platonic+eviction` (new defaults).
  (The `legacy` arm was removed with the v0.2 adapter in v0.4.1.) Same fixture, same checkpoint positions.
- **Budgets:** cap the rendered `<golden>` section at 256 / 512 / 1024 / 2048 tokens via
  `maxFactLines` / `maxFactRefs` — SwaT's matched-`U` idea applied to text.
- **Metric — evidence retention:** for each needed tool id, is it (a) in a rendered card, (b)
  recallable via `golden_recall`, or (c) still verbatim in the tail? Score = fraction recoverable.
  Also report: gate block rate, `influenceFraction`, pressure/quota, value density of evicted
  tenants, empty-evidence count, dangling out-guide count, rendered bytes, and `score − nullScore`.
- **Output:** deterministic JSON + a short Markdown table in `bench/RESULTS-retention.md`.
- **Acceptance:** `platonic+eviction` ≥ `platonic` at every budget; zero empty-evidence
  checkpoints and zero dangling out-guides in both platonic arms.

Level A needs no GPU/model and measures the *transport invariant*, not answer correctness — state
that distinction in the report.

### 6.2 Level B — model-backed answer retention (documented only)

Same fixtures/budgets, replay through a model, score the final answer against the recorded one;
report mean difference and 95% bootstrap CI over fixtures (SwaT §4.3). Document the command; do
not wire live inference into CI.

---

## 7. Test plan

| Area | New checks (`test/platonic.mjs`) |
|---|---|
| Cards | drawer derivation (path → WHO, date → WHEN, else WHAT); four stamps parse; short contract output parses |
| Certificates | self-certification rejected; `[open]` with an id counts; fraction reported, not gated |
| Gate | invalid summary blocks; missing payload blocks; null margin blocks a high-absolute/low-signal case; fraction below 0.6 does **not** block |
| Eviction | quota arithmetic; lowest `v_i/s_i` certified tenant evicted first; uncertified tenant never evicted; protected tail/keep reply untouched; pairing intact |
| Referee | over-quota proposal rejected; uncertified eviction rejected; fallback leaves context verbatim + warns |
| Pressure | `θ(p)` rises with `p`; more tenants eligible at high pressure |
| Calibration | null score undefined with one Y fact → absolute floor applies |
| Guide cards | folded refs preserved; recall resolves after folding |
| Backward compat | old 4-field `gate`, card without `drawer` parse; core suite green |
| Harness | `test/retention.mjs` self-test on a synthetic fixture with a known uncertified tool id |

```sh
node test/platonic.mjs      # live-path checks
node test/run.mjs           # shared-core regression
node test/retention.mjs     # Level A, requires PI_REPLAY_FIXTURE
```

---

## 8. Rollout and A/B

1. Implement the model-facing contract and deterministic drawers first — verify no gate regressions.
2. Implement the internal planner behind `evictionMode: "off"` (v0.3 behavior) — verify both suites.
3. Flip the default to `"pressure"` (the v0.2 A/B legacy mode was removed in v0.4.1).
4. Run Level A on recorded sessions; publish `bench/RESULTS-retention.md`.
5. Only then tune `minLeaseValue`, `valueGamma`, `minAlignment`, `minAlignmentMargin`.

No store migration, no undo-format change, no settings.json change. The installed pi uses a live
path reference to this tree, so edits take effect without reinstalling.

---

## 9. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Pressure planner evicts too aggressively | Quota is arithmetic; only certified tenants are candidates; referee + no-eviction fallback |
| Model writes cards that don't actually carry results | Verbatim payload stays off-wire; certificate is structural; no claim of semantic entailment |
| Value features misrank tenants | Start with conservative `base`/`reacquireCost` tables; measure value density in the harness |
| Guide cards drift from their cluster | Ref coverage is checked deterministically; payloads remain recallable |
| Null baseline noisy for tiny fact sets | Fall back to absolute floor when unpaired candidates are absent |
| Model confused by classification dimensions | Drawers + kind are read-only context; model emits only one **stamp** per card |
| Card-index metaphor hides abstract principles | Document the mapping (ordering criterion = projection; out-guide = influence + conservation) in FINDINGS |

---

## 10. Decisions (resolved / superseded)

1. **Influence policy:** the earlier `fraction / 0.6` gate is **superseded** by the internal
   pressure-driven eviction planner (§5.4). The fraction is reported, not enforced.
2. **Default margin:** `minAlignmentMargin: 0.15`, absolute floor as backstop.
3. **Fixture source:** `PI_REPLAY_FIXTURE` points at recorded HTML/JSONL exports; harness parses them.
4. **Level B:** documented only — no live inference in CI.
5. **Model-facing vocabulary:** card index — WHO/WHAT/WHEN drawers, four stamps, out-guides;
   no lease/quota/proposal schema exposed to the model.

## Revisions after review (v0.4 v2, 2026-11-27)

Resolutions for the issues raised on the first draft:

1. **Stamp ≠ kind ≠ drawer** — three orthogonal axes; `[fact]` no longer rewritten to `decision`.
2. **Units normalized to tokens** (`B,W,R,M,U,Q,s_i,freed`); `quotaBytes`→`quotaTokens`.
3. **`θ(p)` cannot surface uncertified**; `certified OR thinking` is a hard filter.
4. **No optional digest model call** (NFR-2); deterministic `digestFacts`.
5. **FR-9 retains ALL refs**; removes v0.3 `slice(0,24)`.
6. **`certified` reconciled**: rendered card + off-wire payload, no self-cert; `spent`-vs-`certified`
   paths distinguished; emergency facts can't self-certify; purge tightened.
7. **`Φ` convergence** softened to intuition + test; `score` inflation caveat added.
8. **Emergency preserved** on top of the planner, certified-only.
9. **FINDINGS renumbered** to §27 (repo at §26); predecessor corrected.
10. **Drawer rule** reconciled (WHO redefined; no ref→WHO; WHO→WHEN→WHAT; kind/refs separate;
    render drawer + kind + stamp); **WHO block** in contract aligned.
11. **Concrete feature defaults** for `v_i`; **`reacquireCost` direction**; `confidence` values.
12. **`<context-status>`** kept orthogonal to "no model-facing quota".
13. **Protected active user instruction** added (`retained ⊇ … active instruction`).
14. **Harness** parses both HTML + JSONL; `PI_REPLAY_FIXTURE`; "needed evidence" fuzziness noted.
15. **`quotaBytes`→`quotaTokens`** in `gate` schema.

---

## 11. Acceptance criteria for v0.4

- FR-1…FR-8, FR-10, NFR-1…NFR-3 implemented and covered by tests (FR-9/FR-11 may follow).
- `node test/platonic.mjs` and `node test/run.mjs` green.
- `bench/RESULTS-retention.md` published with ≥3 budgets, ≥2 arms, zero empty-evidence and zero
  dangling out-guides in the platonic arms.
- `FINDINGS.md` gains **§27** (not §20 — the repo is already at §26) recording measured retention,
  the superseded fraction rule, the stamp/kind/drawer separation, and any threshold changes.
