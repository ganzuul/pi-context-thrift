# Paths not taken

Fixes and design alternatives we have **considered but not implemented**. This is a living
document: when an option is implemented, move it to `FINDINGS.md` with evidence; when it is
rejected, record why so the next pass does not re-litigate it.

Current implementation: single platonic path (v0.4.1-alpha.1); the v0.2 A/B legacy adapter
was removed. The gated knowledge path, the emergency fold, tail telemetry and
`golden_remember` are in place. Everything below is still open.

| # | Option | Why it was not taken / when to revisit | Risk if implemented |
|---|--------|----------------------------------------|---------------------|
| 1 | **PMI kernel** (`K_PMI`, paper Eq. 5–7) instead of the deterministic lexical+ref kernel | The paper's endpoint is similarity = pointwise mutual information. The lexical kernel is a coarse proxy. Revisit if paraphrases or cross-file references are repeatedly judged unrelated by `/golden-alignment`. | Needs co-occurrence statistics over the session; PSD/smoothness conditions (paper Prop. F.1) not guaranteed for short sessions; could mis-rank facts. |
| 2 | **Embedding similarity** for the kernel | Better semantic fidelity, but adds a model dependency, latency and another failure mode on 8 GB VRAM. The user explicitly chose the deterministic kernel. | New GPU contention with llama-swap; stale embeddings after edits; harder to unit-test offline. |
| 3 | **In-place replacement** of `golden-context.ts` instead of the A/B dispatcher | **Resolved 2026-11-30:** the legacy adapter was removed; there is now one entry point (`index.ts` → `platonic-context.ts`). The old wire suite was trimmed to shared-core coverage. | A single shared entry point forced a one-time rewrite of pinned legacy assertions; higher regression risk, absorbed by the trimmed core suite. |
| 4 | **Separate content-addressed off-wire store** (`payloads/<hash>.json`) | Today payloads are deduped inside the append-only JSONL, which stopped the 30 MB fan-out. A real blob store would be cleaner but needs a migration path. | Migration of existing 30 MB stores; two files to keep consistent; undo semantics need rework. |
| 5 | ~~Model-triggered `golden_compact` tool~~ | **Implemented 2026-11-26** (see FINDINGS §24): real tool, `mode=knowledge|emergency`, idempotence guard (no new work ⇒ no-op) and a 15 s cooldown. The earlier failure — telemetry naming a nonexistent tool — is the reason it now exists. | Would need a shared cooldown with the automatic triggers; currently only model calls are rate-limited. |
| 6 | **Emergency checkpoint spam suppression** | The store still grows by one entry per request when large payloads keep arriving (100 entries in the last session). Only append when there are genuinely new payloads or durable facts; otherwise fold wire-only. | Risk of losing coverage history needed for undo; needs a test that no checkpoint is written for a repeated wire-only fold. |
| 7 | **Telemetry in the system prefix** (a `<context-status>` section alongside `<golden>`) | Rejected: it changes every turn and would bust the byte-stable prefix the KV cache depends on. The telemetry is appended to the message tail as a harness user note instead. | If pi ever strips trailing user notes, telemetry silently disappears; watch the wire dumps. |
| 8 | **Trim the rendered golden section inside `context_with_system`** during an emergency | The current `context` handler cannot alter the system message. `context_with_system` could swap a smaller golden render, but pi warns when the leading system message is removed. | Risk of dropping prompt/tool declarations from the request; needs byte-exact reconstruction. |
| 9 | **Dedicated lower emergency trigger for 8 GB local windows** | The fixed bands (`workingBufferTokens`, `emergencyFloorTokens`, `emergencyEstimateSafety`) are calibrated from one incident. A separate trigger (or a per-model calibration) may be needed. | Too low → constant folding (the permanent-emergency failure); too high → another 75k-token truncation. Needs live A/B. |
| 10 | **Scalar "free energy" instrumentation** (`/golden-energy`) | The user's original intuition was a potential that decreases under compaction. We expose alignment score, gate decision and telemetry, but not a single Lyapunov-style scalar. | A badly chosen potential would measure bytes, not usefulness; risk of optimising the metric instead of the behaviour. |
| 11 | **Promote tool outputs into durable facts automatically** after the model verifies them | `golden_remember` requires the model to decide. Automatic promotion could capture the verification result without another tool call. | Needs a reliable signal that a fact is verified; otherwise re-introduces the 197-noise-facts problem. |

## Rejected, with reasons

- **Compact by dropping messages outright.** pi injects synthetic "No result provided" tool
  results for orphaned calls; we collapse content in place to keep pairing valid. Never
  revisit without solving the pairing invariant.
- **Disable all folding and rely on pi's built-in compaction.** Its summary call has no
  timeout and wedges the session (FINDINGS §11); pi compaction is disabled by design here.

## How to add an entry

State the concrete trigger ("do this when X happens in a real session"), the cheapest
first experiment, and what evidence would promote it into an implemented fix. Avoid
options that cannot be tested offline with `node test/platonic.mjs`.
