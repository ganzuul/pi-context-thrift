# pi-context-thrift

**Gated, lossless context compaction for the [pi](https://github.com/earendil-works/pi) harness.**

Instead of lossy transcript summarization, `pi-context-thrift` extracts verified `[fact]` / `[open]` / `[conflict]` / `[superseded]` cards into a stable `<golden>` task model, keeps every verbatim tool output recoverable off-wire (`golden_recall`), and refuses to purge anything unless a deterministic alignment gate certifies it (falling back to an emergency fold only when the context window is full).

> **Status:** `v0.4.1-beta.1` · requires `pi >= 0.87` (`context_with_system` hook; loader & session-isolation E2E verified against `1.8.0`). Restart `pi` after editing extension files.

## Install

```sh
pi install git:github.com/ganzuul/pi-context-thrift
# or from a local clone:
pi install ./pi-context-thrift
```

For manual installation, copy `index.ts`, `golden-core.ts`, `platonic-core.ts`, `platonic-context.ts`, `status-board.ts`, and `lib/` into `<agentDir>/extensions/golden-context/`.

### Disable pi's built-in compaction (recommended)

In `~/.pi/agent/settings.json` (or project `.pi/settings.json`):

```json
{ "compaction": { "enabled": false } }
```

`pi`'s built-in compaction has no timeout on its summarizer and will compete with `pi-context-thrift`. At session start, `pi-context-thrift` checks `settings.json` and warns you if `compaction.enabled` is still on.

## What you'll see

- **Status line (`golden`):** Shows live state with severity and TTLs — e.g. `session <id>` (8s), `checkpointing…`, `ckpt [n] · align 0.72 · facts 4 · ev 1 · 1.2k tok · measured 18k tok`, or warnings if the store is running degraded (`store: memory-only`, `store: shared by cwd`, `store unreadable`, `config: …`, `pi compaction.enabled is on`).
- **Off-wire handles:** Covered tool outputs are replaced on the wire with `[golden] … golden_recall('id')`. The model can inspect any ejected output verbatim on demand.
- **Session isolation:** Each `pi` session gets its own store under `<agentDir>/golden-context/sessions/<sessionId>/golden.jsonl`. Switching or resuming sessions resets runtime state and aborts any in-flight idle evidence call.
- **Non-blocking checkpoints:** Idle evidence calls (`agent_settled`) run with a wall-clock timeout (`evidenceTimeoutMs`, default 20s) and are immediately aborted if you send new input. Evidence token/cost totals are tracked in `golden.cache.jsonl` and shown in `/golden-status` and `/golden-cache`.

## Configuration

Config lookup order: `PI_GOLDEN_CONFIG` → `<agentDir>/golden-context/config.json` → built-in defaults (see [`golden-context.config.json`](golden-context.config.json)). Invalid JSON, missing explicit paths, unknown keys, and wrong types are reported via a status-line warning and notification at `session_start`.

Use `/golden-config` in an interactive `pi` session to tune triggers live (buffers, cooldowns, retention, gate thresholds, eviction mode) and save to `config.json`.

**Sizing model:** `platonic` uses fixed token buffers (`workingBufferTokens: 16000` for the compaction band, `emergencyFloorTokens: 4000` for the emergency ceiling) rather than a naive percentage; `contextFullPct` (`80`), `contextOutputReserveTokens` (`8192`), and `contextSafetyMarginTokens` (`2048`) still bound the legacy pressure threshold (`min(...)`).

## Storage & privacy

- **Off-wire tool outputs:** `golden.jsonl` stores verbatim tool outputs (file reads, bash output, etc.) so `golden_recall` is lossless. If your workflow reads secrets or credentials into tool output, they are written to the store.
- **Permissions:** Store directories are created with `0700` and store/sidecar files (`golden.jsonl`, `golden.undone.jsonl`, `golden.rotated.jsonl`, `golden.tasks.jsonl`, `golden.cache.jsonl`) are written with `0600`.
- **Single-writer:** `withFileMutationQueue` serializes writes within one `pi` process; running two `pi` processes against the same session store concurrently is not supported.
- **Append-only & wire-only:** `pi` session files are never mutated (`/export` stays vanilla). `/golden-undo [n]` archives popped entries to `golden.undone.jsonl` and atomically replaces `golden.jsonl`.

## Commands & tools

| Command | Purpose |
|---|---|
| `/golden-status` | Store path, entry/fact/payload counts, last gate score, evidence call totals |
| `/golden-cache [n]` | Prompt-cache hit rates and evidence call log from `golden.cache.jsonl` |
| `/golden-render` | Exact `<golden>` bytes injected into the system prompt |
| `/golden-alignment` | Last compaction gate's mutual-kNN alignment and per-fact scores |
| `/golden-eject` | Dry-run of what the current purge would collapse |
| `/golden-config` | Interactive TUI dialog to edit and save `platonic` triggers |
| `/golden-commit [kind] <text>` | Manually commit a `[fact]`/`[open]`/`[conflict]`/`[superseded]` card |
| `/golden-undo [n]` | Atomically undo the last `n` entries (archived to `golden.undone.jsonl`) |
| `/golden-task-status` | Per-task accounting for the active `golden_task_start` span |

Model tools: `golden_recall`, `golden_remember`, `golden_compact`, `golden_note`, `golden_task_start`, `golden_task_end`, `golden_subagent_return`.

## Troubleshooting

- **`pi compaction.enabled is on`:** Add `{ "compaction": { "enabled": false } }` to `~/.pi/agent/settings.json` and restart `pi`.
- **`store: shared by cwd (no session id)`:** The host harness did not provide a session ID, so entries fall back to a cwd-scoped store.
- **`store unreadable (read-only)`:** `golden.jsonl` could not be read; writes are blocked so sequence numbers cannot restart from `0`. Fix file permissions or move the corrupt file aside.
- **Debug env vars:** `PI_GOLDEN_DUMP=1` (dump provider request bodies), `PI_GOLDEN_DEBUG=1` (trace prefill/skip decisions), `PI_GOLDEN_CONFIG=<path>`, `PI_DIR=<path>`.

## Tests

```sh
npm test                  # unit, adapter, and Level-A retention suites
./run-golden-context.sh --selfcheck   # real pi loader check
./test/scope-e2e.sh       # real pi per-session isolation E2E (mock backend)
```

## Architecture & further reading

- [SPEC-v0.4.md](SPEC-v0.4.md) — formal specification, Platonic Representation grounding (Huh et al. 2024, arXiv:2405.07987v5), staged retention, eviction planner, and render-derived certification.
- [docs/FINDINGS.md](docs/FINDINGS.md) & [docs/RECOMMENDATIONS.md](docs/RECOMMENDATIONS.md) — empirical measurements, cache attribution, and benchmark notes.
- [PATHS-NOT-TAKEN.md](PATHS-NOT-TAKEN.md) — rejected designs and why.
- [docs/FOLLOWUPS.md](docs/FOLLOWUPS.md) — pre-production checklist and remaining work.

## License

Apache-2.0 — see [LICENSE](LICENSE).
