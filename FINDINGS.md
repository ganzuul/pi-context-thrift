# Golden Context / In-Flight Compaction — verified findings against the installed stack

Purpose: reconcile the pasted `Lumo_golden-contex.md` + `Lumo_in-flight-compaction.md`
strategy with the inference stack that is actually installed, and record the
design the user confirmed on 2026-10-10, before committing to a `pi` plugin build.
Every "Reality" line below was checked against the live builds, not the doc text.

## Thesis (user-confirmed 2026-10-10)

This is a **compaction policy + timing** design, not a KV-storage design.

| Layer | Contents | Decided by | Timing |
|-------|----------|-----------|--------|
| **Tail** | last N turns verbatim | harness (cheap rotation) | continuously |
| **Filter** | record / summarize-as-churn / discard | **the model, while generating** | in-flight |
| **Golden** | committed decisions + summaries, **append-only** | **the model** (explicit commit signal) | when committed |
| **Load** | restore golden at session start | harness | once |

**Why it is more efficient:** a conventional compactor *rewrites* old turns into a
summary, which breaks the cached KV prefix and forces a full re-prefill. Here the
**golden block is append-only and model-committed**, so the long prefix stays warm;
only the small rolling tail plus the new decision are prefilled. Compaction never
touches bytes that are already cached. **The win is prefix-cache *stability*, not
survival across server teardown.**

**Confirmed commit mechanism:** a **structured tool call** (e.g. `commit_decision`),
observed by a harness hook — not a prose meta-tag. (Contingent on pi's tool API; see §5.)

## 0. Terminology collision (do not conflate these)

The pasted strategy and your existing `prefix_caching_runway/` docs share words
("prefix caching", "head/tail", "runway", "warm") but describe **two different
objects**:

| | `prefix_caching_runway` (existing prior art) | this strategy (pasted docs) |
|---|---|---|
| What is cached | **model weight tensors** (RAM head vs NVMe tail) | **prompt KV activations** (the append-only golden conversation prefix) |
| Mechanism | `mlock` + `madvise`/`io_uring` tiered weight streaming | prompt-cache + model-driven append-only commit |
| Status | `DESIGN_REVIEW.md` verdict: **DO NOT INTEGRATE AS-IS** (races, alignment, `cb_eval` misuse); collides with staged PR #26824 MoE hot-store | n/a |

Building in-flight compaction does **NOT** touch or reuse the runway weight-tiering
code; the runway's defects are irrelevant here. The shared vocabulary is a trap.

## 1. Per-claim verdict table (pasted doc vs. installed engines)

Engines under test:
- `beellama.cpp` v0.4.6-dev (build 11794, commit `78af83265`), fork of
  `github.com/Anbeeld/beellama.cpp` — Occamy model.
- `llama.cpp-vanilla` (nemotron-expert-padding patch) — nemotron model.

| # | Document claim | Reality on the installed stack | Verdict |
|---|---|---|---|
| A | `--cache-prompt` server flag | Present on **both** builds; **default: enabled**. Config already passes it for occamy. | ✅ real, already on |
| B | `--kv-unified` flag | Present on both builds; already set for occamy. | ✅ real, already on |
| C | `--slot-save-path=…` | Present on both builds (default disabled; not set in config). | ✅ real, unused |
| D | `POST /control/context/load` | **Does not exist.** Only routes are `GET /slots` and `POST /slots/:id_slot` (`server.cpp:286-287`). | ❌ fictional endpoint |
| E | "slot states keyed by prefix hash", saved as `golden_${SESSION}.json` | Two mechanisms conflated. Slot save/load writes **binary `<name>.bin` + `<name>.meta`** keyed by a **chosen filename** (`server-context.cpp:5485 action=="save"`, 6001-6003). Prefix-hash reuse is the *in-memory prompt cache*, not the on-disk slot file. | ❌ wrong mechanism |
| F | `n_predict:0` with empty `prompt` to "pre-warm" | An **empty** prompt caches nothing. Caching happens when the *actual* stable prefix is sent (prompt-cache runs on prefill). | ⚠️ misleading |
| G | `slot_id:42` pinning per request | Fork supports slot ids (`--kv-unified-per-slot`, `/slots/:id`), but the OpenAI `/v1/chat/completions` path pi uses does not pin a slot per turn, and llama-swap multiplexes — see §2. | ⚠️ clashes with the proxy |
| H | "reuse warm KV on tail, only prefill new decisions" | **The engine has the necessary flags present and enabled, but actual prefix-cache hits for `pi`-shaped traffic are UNVERIFIED.** `--cache-prompt` + `--cache-idle-slots` (**default on**, needs `--cache-ram 2048`, which you set) + `--kv-unified` + `--ctx-checkpoints 2` *can* retain warm prompt KV and reuse a stable prefix — but flag presence ≠ cache hit. Whether a byte-identical golden prefix in `pi` requests actually reuses KV across turns is an open empirical question (§5). No engine recompile is expected to be needed for v1, pending that measurement. | ⚠️ flags exist; cache-hit behavior for pi traffic unverified |

## 2. The llama-swap reality that bounds *persistence* (an optional hardening, not the core)

Because the efficiency win is **prefix stability while the server is alive** (§1-H),
the fork flags already deliver it. The one place llama-swap still bites is the
**golden prefix losing its warm KV on process teardown**:

- `globalTTL: 1800` → after 30 min idle the model process is torn down; with it goes
  the in-RAM prompt cache / slot KV / ctx-checkpoints.
- Switching occamy ↔ nemotron kills the server → warm KV gone; the golden text
  reloads and re-prefills on the next request.

So "golden survives a reload" = **nice-to-have hardening**, achieved only by
`--slot-save-path` + real `POST /slots/:id {action:save|load}` around teardown/startup
(binary files, not JSON), or by raising the TTL / pinning the model. It is NOT the
idea's core and does NOT require recompiling the engine.

**Verify (not yet confirmed):** whether llama-swap **proxies** the backend's native
`GET /slots` / `POST /slots/:id` through :8080, or only the OpenAI routes. This
decides whether a pi plugin can reach slot save/load at all without bypassing the
proxy — only relevant if you later opt into §2 hardening.

## 3. Fork tooling already present (don't reinvent)

- `beellama.cpp/tools/server/tests/prompt_cache_real_usage.py` — harness that
  **measures** whether the prompt cache actually hits across requests. This is the
  instrument to confirm the append-only golden prefix really keeps hitting the cache.
- `test_kv_tail_prompt_cache.py`, `test_kv_keep_only_active.py` — exercise
  `--cache-idle-slots` / checkpoint behavior (`__TEST_TAG_CACHE_IDLE_SLOTS_ENABLED__`).

## 4. Config-comment inconsistency (flag, do not silently fix)

The `nemotron-lightning` block comment says the vanilla build has
"no cache-ram/kv-unified/cache-prompt/ctx-checkpoints (beellama fork features)".
But `llama.cpp-vanilla … --help` **does** list `--kv-unified`, `--cache-prompt`,
`--cache-idle-slots`, `--slot-save-path`. Either the comment is stale or only some
of those are functional on vanilla. Confirm against vanilla `--help` for `--cache-ram`
/ `--ctx-checkpoints` / `--checkpoint-min-step` before trusting it.

## 5. Verification gates — evidence, not code, is the next step

The strategy is conceptually aligned with the user, but two assumptions are still
unproven. Do **not** write plugin code until both gates return.

### Gate A — does the engine actually reuse the golden prefix's KV for `pi` traffic?
Flag presence (§1-H) does not prove cache hits. Required experiment:
- Use the fork's `tools/server/tests/prompt_cache_real_usage.py` (or a controlled
  two-request fixture) against Occamy with the *same* flags the config uses
  (`--cache-prompt --cache-idle-slots --cache-ram 2048 --kv-unified --ctx-checkpoints 2`).
- Prefer **server-side evidence** (prompt-eval / cache-hit counts from logs or the
  harness output) over wall-clock latency, which is noisy.
- Test **both** raw `/completion` with a fixed long prompt **and**
  `/v1/chat/completions` with a fixed message list shaped like pi traffic —
  the OpenAI path may behave differently.
- ⚠️ If loading the 14.7 GB GGUF requires starting a server **outside** the running
  llama-swap process, **ask the user first** — do not disrupt the shared stack.
- Treat `--ctx-checkpoints 2` (config) vs the README/test default of 32 as a variable,
  not a defect. Do not change the shared config until the experiment justifies it.

### Gate B — does `pi` expose the needed plugin surface? **RESOLVED 2026-10-10: YES** (matrix in §7).
`pi` v0.86.1 has a supported, **jiti-loaded Extension API** (`~/.pi/agent/extensions/*.ts`;
the dir is currently empty = clean target). Every required hook exists; **no fork, no HTTP
proxy** needed. The `package.json` export `"./experimental/plugin"` is declared-but-**not
shipped** (`dist/experimental/` absent) — do not chase it; use Extensions. Only nuance:
guaranteeing *identical serialized wire bytes* (vs just identical messages) is reachable
from an external plugin via `before_provider_request` or a custom `streamSimple`.

### Known hazards the experiment must also cover
- **Tool schema stability:** if the `commit_decision` schema is dynamically rendered or
  the tool list order changes per turn, it invalidates the prefix → cache miss. Verify
  byte-stable tool rendering.
- **Canonical golden serialization:** golden may be stored JSONL, but prompt injection
  must come from an immutable canonical form. Old golden bytes must never be rewritten;
  volatile metadata (timestamp, source turn id, checksum over older entries) must NOT
  re-render committed entries — append only. Truncation for rollback is valid but
  invalidates cache from the cut point onward (expected, not a bug).
- **Tail/golden promotion boundary:** when a tail item is committed to golden, define
  whether the verbatim tail copy is kept until natural roll-off, removed on promote,
  or replaced by a handle. Not a blocker; make it explicit before implementing.

## 6. pi plugin contract (confirmed design; API RESOLVED — see §7)

An external pi plugin must, per the confirmed thesis:

1. **Own the context layout** so the request keeps a byte-stable prefix:
   `[system][golden, append-only][rolling tail][new turn]`. If pi re-renders the
   golden block differently per turn, the prefix hash changes and the cache misses —
   defeating the entire win. The plugin must guarantee golden bytes never change once
   committed.
2. **Register a `commit_decision` tool** the model calls to promote an outcome into
   golden (record) vs summarize-as-churn vs discard.
3. **Intercept the tool call** via a hook and append to the append-only golden store
   (append-only JSONL is the natural format; enables the review/rollback the original
   doc valued).
4. **Rotate the tail** in the harness (keep last N turns verbatim); golden is
   append-only, tail is the only mutable region.
5. **(optional, later) teardown persistence** per §2 — only if the warm-prefix loss on
   TTL/model-switch reload is measured to matter.

All of items 1–5 are **reachable from an external Extension** (see §7). The plugin drops
into `~/.pi/agent/extensions/golden-context.ts`, default-exporting
`function (pi: ExtensionAPI) { pi.on(...) ; pi.registerTool(...) }`.

**Correction (verified 2026-10-10):** my earlier provisional lead that `~/.pi/context-mode/`
"hinting pi already has a context-shaping feature" was **wrong**. That dir exists on disk
but is **stale SQLite** (`.db`/`-wal` files last touched Sep 6; live agent dir is Oct 9)
with **0 references** in the shipped v0.86.1 package. It is a **legacy/abandoned artifact**,
NOT a mechanism to build on. pi's current persistence is JSONL sessions
(`~/.pi/agent/sessions/--<cwd>--/<ts>_<id>.jsonl`) + the `SessionManager` + the built-in
`compaction/` and `cache-warmer.js` subsystems (§7.1).

## 7. pi capability matrix + what pi already does

Source: `Explore` agent map of `@earendil-works/pi-coding-agent@0.86.1`, paths relative to
`.../pi-coding-agent/`. All citations verified against unbundled `dist/` (bundled chunks in
`dist/bundle/` are third-party SDK noise).

| Capability | Verdict | Mechanism (file:line) |
|---|---|---|
| Stable prefix injection | **PARTIAL** | Message-level yes: `context` event `types.d.ts:515` returns `{messages}`; leading system msg is stable across turns (section patches only, `system-prompt.js:67/150`, `session-manager.js:201`). Keep golden in `preamble`/`addendum`; **never** set `forceSystemPrompt`/return `systemPrompt` (documented cache miss). Exact *wire* bytes need provider control → `before_provider_request` `types.d.ts:518` or custom `streamSimple`. |
| Custom tool `commit_decision` | **YES** | `ExtensionAPI.registerTool(ToolDefinition)` `types.d.ts:1017+` (TypeBox params, `execute(...)`). |
| Intercept tool call before model continues | **YES** | `tool_call` event `types.d.ts:~757` (`{block,reason,terminate}`, mutable `input`); then `pi.appendEntry`/`pi.sendMessage({customType})`. |
| Session start/end hooks | **YES** | `session_start`/`session_shutdown` (`reason`, `previousSessionFile`) in `types.d.ts`. |
| Provider transport | OpenAI-compat `/v1/chat/completions`, **streaming**; NOT raw `/completion` | Built-in llama ext `dist/extensions/llama/provider.js` → `api:"openai-completions"`, baseUrl `${LLAMA_BASE_URL:-http://127.0.0.1:8080}/v1` (`client.js:103`). pi emits **no** `cache_prompt`/`/slots`/`slot_id`. |
| `~/.pi/context-mode/` | **legacy, ignore** | stale SQLite, 0 pkg refs (verified this session). |

### 7.1 What pi already does → the genuinely-new delta is narrow

pi **already ships both halves** of the golden-context idea, in different form:
- **Rewrite-based compaction**: `dist/core/compaction/` + `session_before_compact`/`session_compact`; seals old turns into a `CompactionEntry.systemMessage` checkpoint (`firstKeptEntryId`). This is exactly the approach the strategy *rejects* (it rewrites the prefix → cache miss).
- **Prompt-cache warmer**: `dist/core/cache-warmer.js` `CacheWarmer` + `cache_warming_decision` event + `PI_CACHE_RETENTION` (`short|long`), Anthropic-style `cache_control` markers (`compat.cacheControlFormat`). pi keeps a cache entry alive by re-sending with `maxTokens:1` before TTL.

**So the plugin's real contribution = replacing pi's rewrite-compaction with append-only,
model-committed golden commits, while keeping pi's stable-section prefix + cache-warming
intact.** Not building a KV system from scratch.

### 7.2 Wire mismatch — sharpens Gate A (§5)

pi's caching is **`cache_control` markers + a warmer**; beellama's is **automatic prefix
caching** (`--cache-prompt`, `--cache-idle-slots`+`--cache-ram`, `--kv-unified`), keyed on
*identical leading tokens*, ignoring `cache_control`. pi's own llama path never emits
`cache_prompt`. ⇒ Under pi→llama-swap→beellama, the golden prefix hits beellama's automatic
cache **only if the leading serialized tokens are byte-identical across turns**. Gate A must
measure exactly that (server-side prompt-eval/cache-hit counts, not latency), and check whether
pi's `maxTokens:1` warmer re-send is helpful or a wasted prefill against llama.cpp.
`--ctx-checkpoints 2` (config) vs fork default 32 is a variable in this test, not yet a defect.

## 8. STATUS 2026-10-10 — v1 skeleton built + offline-tested

Goal corrected (per user): **eject spent tool results → smaller working set → run at a lower
`--ctx-size` → free VRAM → offload more MoE experts to GPU → speed** (the "VRAM-for-experts"
chain), with append-only golden as the stable, warm-cache prefix. Layer choice: **rely on
beellama's automatic prefix cache** (no custom provider, no engine recompile for v1).

Built in `golden-context/`:
- `golden-core.ts` — pure, pi-independent logic (config, canonical golden render, ejection).
- `golden-context.ts` — thin adapter wiring verified pi hooks: `before_agent_start`→
  `systemPromptOptions.sections["golden"]` (stable prefix); `context`→ spent-toolResult
  **ejection by content-swap, never deletion** (keeps tool_call↔toolResult pairing);
  `commit_decision` `registerTool` for the model-committed signal.
- `golden-context.config.json` — conservative defaults (`autoEjectOldToolResults:false`).
- `test/run.mjs` — offline jiti test w/ stubbed pi: **26 checks pass**, incl. the two load-bearing
  invariants (render is a strict string prefix of its future self; ejection never deletes).

Still NOT done (deliberately deferred / needs consent):
- Loader smoke test against real pi (loads Occamy on shared `:8080` → needs user OK).
- **Gate A**: prove the byte-stable prefix actually reuses KV for pi traffic (`/slots` is
  NOT proxied at `:8080` — confirmed via probe; read `usage`/`timings` or backend port instead).
- The provenance "spent" rule and any engine/`--ctx-size` tuning ("set up plugin first, then
  tune rules/engine" — user directive).

## 9. The DISTILL rule (user-provided 2026-10-10) — implemented + verified-feasible

User's rule: rewrite `⟨thinking_i, tool_output_i⟩ → ⟨tool_input_{i+1}, hindsight_i⟩` — once the
next action encodes what was extracted, eject reasoning + raw output, keep a distilled "hindsight".
Unit of ejection is a **turn triple**; supersession is semantic, not size/recency. Goal: slow
growth of *used* context (more turns before full compaction), less clutter; (hypothesis) less drift.

Verified feasible against the real pi serializer (`transform-messages.js`): `ThinkingContent` is a
strippable assistant block (pi-ai `types.d.ts:247–355`); llama compat does NOT set
`requiresReasoningContentOnAssistantMessages` → stripping reasoning is safe; pi injects synthetic
results for orphaned calls → confirms collapse-in-place, never delete.

Implemented: `applyEjection` strips `ThinkingContent` from any assistant turn that emitted a spent,
non-protected `toolCallId` (gated by `stripThinkingOnSpend`, default true; auto-eject never strips
reasoning); added `distill` to `DecisionKind`; `context` handler fires on `reasoningStripped>0` too.
Offline suite **33/33**, incl. explicit DISTILL tests (strip, absolute-tail protects reasoning,
`stripThinkingOnSpend=false` fallback, `distill` round-trip).

Honest caveat: "reduces drift" is a model-behavior hypothesis needing task-quality eval, not token
counts. See `golden-context/README.md` §2 for the isolated self-test.

## 10. The pi hang (2026-10-10) — root cause, and golden-context was NOT in it

A pi session run in this repo froze (`01a12612…`, 13:48:33Z→13:57:50Z, exported as the repo's
`pi-session-*.html`). Final entry is the fingerprint:

```
usage{input:3771, cacheRead:18754, total:22526, output:1}  stopReason:"length"  rawStopReason:"length"
content:[{type:"thinking", thinking:"The", thinkingSignature:"reasoning_content"}]
provider:"llamacpp"  model:"strata-coder"
```

### 10.1 The extension was not loaded in that run — three independent proofs

1. `~/.pi/agent/extensions/` is **empty** (dir mtime Sep 12) → nothing to auto-discover.
2. `~/.pi/agent/golden-context/` **does not exist**, but our `session_start` calls `ensureStoreDir`
   → any load would have created it.
3. The session's stored system message sections are `preamble, tools, rules, docs, cwd` — **no
   `golden` key** — and `commit_decision` appears nowhere in the session as a tool call. The file
   also lives in the **live** agent dir (`sessions/--home-nos-labware-pi-ctx--/`), so
   `PI_CODING_AGENT_DIR` was unset: this was plain `pi`, not `run-golden-context.sh` (whose sandbox
   has no `sessions/` dir at all).

So the hang cannot be attributed to our ejection loop: that code never executed.

### 10.2 The mechanism: pi floors `max_tokens` to 1 near the window edge

`pi-ai/dist/api/simple-options.js:3-9`:

```js
const CONTEXT_SAFETY_TOKENS = 4096;
const MIN_MAX_TOKENS = 1;
clampMaxTokensToContext(model, ctx, maxTokens) =
    Math.min(maxTokens, Math.max(1, model.contextWindow - estimateContextTokens(ctx).tokens - 4096));
```

`strata-coder` declares `contextWindow: 24000` in `~/.pi/agent/models.json` (written 16:47 local —
one minute before that run) and the Strata engine is configured `--max-context 24000`, so the two
agree. The floor therefore bites at `24000 - 4096 - 1 = 19903`: past it pi requests **exactly one
token**, the model emits one reasoning token (`"The"`), and the turn yields no text and no tool call.

pi cannot self-diagnose this (`pi-ai/dist/utils/overflow.js:131-158`): Case 2 (silent overflow)
requires `stopReason === "stop"` (we have `"length"`); Case 3 (server-truncated) requires
`usage.output === 0` (we have `1`). Neither fires, so it is never classified as overflow.
`isRecoverableLength(msg, model.maxTokens)` **is** true (`1 < 8192`) → `willRetry` → pi spends its
single compact-and-retry; a second such reply emits *"Truncated response recovery failed after one
compact-and-retry attempt."*

### 10.3 Why pi's own compaction cannot rescue a 24k window

Defaults (`compaction/compaction.js:76-80`): `reserveTokens 16384`, `keepRecentTokens 20000`;
`shouldCompact` fires at `tokens > 24000 - 16384 = 7616`. The arithmetic problem is the *retain*
side: after compacting, pi keeps `keepRecentTokens = 20000` verbatim, but a 24000 window minus
pi's own 4096 safety reserve leaves ~11712 for everything else. Compaction can therefore free
almost nothing, `max_tokens` stays clamped, and no amount of retrying makes progress.

### 10.4 GPU-free reproduction + A/B (`golden-context/test/mock-backend.mjs`, `ab-cliff.sh`)

`mock-backend.mjs` is a dependency-free OpenAI-compatible backend that logs each request
(`max_tokens`, msg roles, prefix hash/bytes, on-the-wire ejection-handle count) and is deliberately
*honest*: asked for ≤8 tokens it returns one token + `finish_reason:"length"` — the signature above.
`ab-cliff.sh` runs the identical prompt per arm against a fresh server (`contextWindow 24000`,
`maxTokens 8192`, 5 bash rounds × 20 000 chars):

| arm | est trajectory | after compaction | last `max_tokens` | verdict |
|---|---|---|---|---|
| `inert` (ext `enabled:false`, pi defaults) | 1806→6882→11959→17035 | **17831** | **2330** | compaction frees ~0 → keeps decaying |
| `budgetfix` (`reserveTokens 4096, keepRecentTokens 6000`) | 1806→…→17035 | **7678** | **8192** | recovers full response budget |
| `autoeject` (golden-context `autoEjectOldToolResults:true, tailKeepToolResults:2`) | 1806→…→**12052** (`handles=1`) | **12847** | **7314** | ejection holds it clear of the clamp |

`handles=1` at turn 4 is the proof the `context` hook rewrote a spent 20 000-char result *before*
pi serialized it: est 12052 vs 17035 for the same conversation position (≈4983 tokens, i.e. exactly
one 20 000-char result collapsed to a handle). An 8-round variant reached `max_tokens=1` and
`pi -p` exited with **0 bytes on stdout** — the empty/no-progress answer the user sees as a freeze.

Fix on the live stack (pi-side; keys must be exact `provider/modelId`, per `docs/settings.md:144,164`):

```json
{ "compaction": { "modelOverrides": { "llamacpp/strata-coder": { "reserveTokens": 4096, "keepRecentTokens": 6000 } } } }
```

### 10.5 What the same experiment PROVED about golden-context (closes §8/§9 "open" items)

All three links observed on **real pi**, no model load, no llama-swap request:

1. **Loader + registration**: `commit_decision` present in `tools[]` of every agent request
   (`['bash','commit_decision','edit','read','write']`) → user-dir `extensions/golden-context/index.ts`
   importing a sibling `./golden-core.ts` resolves under pi's jiti loader. `LOADER: PASS` re-confirmed.
2. **Commit + store**: `execute` wrote `golden.jsonl` —
   `{"seq":0,"ts":…,"kind":"distill","text":"…","spend":["call_mock_bash_1"]}`.
3. **Append-only golden injected as a stable section**: a **fresh** session seeded with one entry
   sent it inside the system prompt, pi XML-wrapped, verbatim:
   `… the live message tail.\n- [0] (distill) INJECT-CANARY-7731 durable decision line\n</golden>`.
4. **Gate A on genuine pi payloads (leading prefix)**: `prefixBytes=7082` with identical
   `prefixHash=1a056137be` across every agent-loop turn of a session (only the separate
   compaction-summary request differs). pi's system+tools serialization is byte-stable turn to
   turn — the assumption the append-only design rests on.

### 10.6 Real-engine prefix-cache evidence from the hung session (side result)

That session's usage table shows `cacheRead` ≈ the previous turn's `totalTokens` every turn
(1591→1880→2721→9880→10588→13437→14318→15750→17391→18754): strata-coder reused the whole leading
prefix each turn (~83 % of the final 22526-token request served from cache). Genuine pi traffic
does hit automatic prefix caching. The mock's `cached_tokens` is synthetic and is **not** engine
evidence.

### 10.7 Not proven / still open

* **Where those last minutes actually went.** Proven: pi requested 1 token and got an empty turn.
  Not proven: the freeze itself. The session writes **no** `compaction` entry, and there is no
  request/response timeout anywhere in pi's path (`timeoutMs` never set in `agent-session.js`; no
  `setTimeout` in the openai-completions API), so the most consistent explanation is pi waiting on
  an in-flight request the engine never completed. That is an engine-side question, not a
  plugin-side one.
* Whether the Strata engine hard-stalls when its 24000 pool is full while `--prompt-cache 2`
  retains older prefix copies — needs a look at that server, not a guess.
* DISTILL with a **real** model: the mock proves pi's plumbing, not whether a model spontaneously
  calls `commit_decision` and writes useful hindsight.
* "Reduces drift" still needs task-quality eval, not token counts.

## 11. The compaction wedge (2026-10-11) — reproduced, and it is NOT the plugin

Trigger: interactive use of the plugin reported "when compaction triggers, some of pi's essential
features become unresponsive — /export stopped functioning after our in-flight compaction
triggered". Investigated with two new GPU-free harnesses driving **real pi 0.86.1** over its JSONL
RPC protocol (`test/replay.mjs` + `test/replay.sh`) and its real TUI over a PTY
(`test/tui-probe.py`), replaying the COPIED live session
`test/fixtures/session-01a12612.jsonl` (the §10 session, 30 messages / 22.5k tokens).

### 11.1 Root cause of "features become unresponsive": a hung summarization request wedges compaction forever

pi's compaction summary call (`compaction/compaction.js` `completeSummarization` →
`streamFn`/`completeSimple`) has **no timeout** and `compact()` awaits it directly. If the engine
never completes that request (the §10.7 stall class, llama-swap teardown mid-request, backend
hang), then:

* `AgentSession.isCompacting` stays `true` forever (the controller is only cleared in
  `_runAutoCompaction`'s `finally`);
* the TUI shows `Auto-compacting... (escape to cancel)` and **queues every non-extension-command
  input** into `compactionQueuedMessages` (`interactive-mode.js` submit + followUp paths) —
  effectively the whole input pipeline is dead;
* `session.prompt()` throws *"Cannot submit a prompt while compaction is in progress"*.

Reproduced deterministically with `MOCK_HANG_SUMMARY=1` (mock stalls exactly the summarization
request; matched on the `<conversation>`/summarizer-prompt content — note pi serializes system
prompts as role `developer`, not `system`): `replay.sh plugin-hang` reports
`prompt-1:TIMEOUT compact:TIMEOUT isCompacting STUCK`; the TUI probe shows the same spinner
frame for the rest of the run.

**Escape hatch that already exists:** Esc aborts the stuck compaction
(`onEscape → session.abortCompaction()`), which fires `compaction_end` and drains the queued
input. Extension-registered commands also run *during* the wedge (pi routes them before the
isCompacting queue) — see §11.3.

### 11.2 /export is NOT part of the wedge (both engines of evidence)

Screen-level evidence from the real TUI during a stuck auto-compaction: `/export` printed
`Session exported to: pi-session-tui-session.html` *between* `Auto-compacting` spinner frames,
and the file is a complete, valid 408 KB HTML. Same via RPC (`export_html` answers while
`isCompacting=true`). pi dispatches slash commands *before* the compaction queue check
(`interactive-mode.js` submit handler), and `exportSessionToHtml` is defensive about custom
tools (try/catch → template fallback). So the reported "/export stopped functioning" is **not
explained** by compaction + this plugin so far; likely candidates are a transient status-toast
being covered by the compaction indicator, or a different failure mode. Repro question for the
user: exact symptom (error text vs. silence vs. "Queued message for after compaction").

### 11.3 Discrete commands added (the human-triggerable seam)

`registerCommand` now exposes: `/golden-status`, `/golden-render`,
`/golden-commit [kind] [spend:ids] <text>` (model-independent commit — drives DISTILL ejection
by hand), `/golden-eject` (dry-run of what the `context` hook would prune). These execute even
while compaction is wedged, so they double as live diagnostics ("find where the trouble starts").
Offline suite: 51/51. In the `plugin-eject` arm the dry-run on the old session reports
`would change 12 message(s) … ~54943B removed` — "our compaction" applied to a real transcript.

### 11.4 Harness traps found along the way (documented so they don't bite again)

* **Session files must not live directly in the agent dir**: pi's startup migration ("migrate
  sessions from `<agentDir>/*.jsonl` to proper session directories") *moves* such files into
  `sessions/--<cwd>--/`, and `--session <path>` then silently starts a **fresh** session at the
  old path. Keep replay copies outside `PI_CODING_AGENT_DIR`.
* pi's default `compaction.keepRecentTokens=20000` makes `prepareCompaction` find nothing to cut
  in a 22.5k-token session → *"Nothing to compact (session too small)"*. The replay sandbox sets
  `compaction.modelOverrides["mock/tinyclip"] = {reserveTokens: 4096, keepRecentTokens: 6000}` —
  the same shape as the live fix from §10.4.
* A shell-var-expanded env prefix (`MOCK_ENV=1 node …` with `$MOCK_ENV` from a variable) is
  parsed as a *command*, not an assignment — the hang arm's mock silently never started until
  this was switched to an explicit `env …` invocation.

### 11.5 Open after this session

* The exact /export symptom (see §11.2) — needs the user's observation.
* Whether golden-context should **take over compaction** via `session_before_compact` (return a
  golden-derived summary instead of letting pi call the model) — this removes the wedge
  by construction (no model call in the compaction path) and is the natural home for "our
  compaction rule". Not implemented; a design decision.
* Real-engine runs (Occamy): llama-swap vs `~/scripts/run_occamy.sh` — the replay harness is
  engine-agnostic (mock by default); pointing it at the real stack needs the user's call on
  stopping the llama-swap service.

## 12. Idle checkpointing v2 (2026-10-11) — user spec, implemented + wire-verified

User spec (confirmed while the wedge work of §11 was landing): in-flight compaction runs
**automatically after the agent hands the session back to the user**, so compaction is
underway while waiting. Per idle turn: (1) the model summarizes tool-call outputs as
empirical evidence against the thinking trace — short, max 512 tokens, target 128;
thinking allowed on that call but only the reply is kept; (2) thinking + tool outputs are
purged and the tool calls are listed line-by-line followed by the summary; (3) that block
goes above the last message for the user (the assistant's final reply text stays verbatim);
(4) the old-context checkpoint is appended (tool-call + summary + user message) — "the
checkpoint IS the golden context", it grows — and a prefill runs again so the session is
already getting ready while waiting for the user.

Implemented in `golden-core.ts` + `golden-context.ts` (offline suite 91/91):
`collectCheckpoint` (coverage split: coveredTs excludes the live reply, keepTs = its ts),
`buildCheckpointText`, evidence call via `ctx.modelRegistry.streamSimple` (capped 512,
text-only result), append-only `checkpoint` golden entries (coveredTs/keepTs recorded for
cross-reload purge continuity), coverage-aware `applyEjection` (purges covered outputs +
ALL covered thinking; folds covered text losslessly; keep-reply verbatim; overrides
tailKeep only for the covered range), and the warm prefill.

**Wire verification (replay.sh plugin-ckpt, PROMPTS=2 GAP_MS=3500, MOCK_FULL=1):** the
prefill body is a **strict prefix of the next real request — 21573/21574 chars identical**
(divergence only at the trailing new user message); system text and tools[] byte-identical
(mock prefixHash equal). Three fidelity traps were found and fixed by that experiment:

1. **tools**: extension tools (commit_decision) arrive via a LATER system-message patch —
   the loadout must be resolved across all system messages (`resolveToolLoadout`, mirrors
   pi-ai getCurrentTools) or the warm request misses the cache after the system text.
2. **pipeline order**: pi applies `transformContext` (our purge) to RAW transcript roles
   and only then projects custom roles to user messages (convertToLlm). Folding after
   projection diverges (compaction summaries would fold where the real request keeps them).
   Mirrored by `toLlmMessages` (copied verbatim — the package `exports` map blocks
   importing pi's).
3. **first checkpoint**: the run prompt has no golden section yet (empty store) — the
   splice must append the whole wrapped section (`\n\n<golden>…</golden>`, pi joins
   sections with "\n\n"), not grow an existing one. `spliceGoldenSection` handles both and
   returns null unless byte-exactness is provable (prefill then skips).

Also fixed this session: the runner's `rm -rf $SBX` destroyed sessions/golden store
(sandbox now persistent at ~/.local/state/pi-golden-sandbox; `--fresh` opts into wiping),
and the compaction wedge of §11 is reproducible via `replay.sh plugin-hang`.

Open: real-model behavior on Occamy 96k (does the model keep calling tools usefully after
purge? does the evidence summary stay ~128 tok?); DISTILL's "reduces drift" still needs
task-quality eval; run the plugin-ckpt flow against the live stack (run_occamy.sh,
llama-swap stopped — user-approved) and compare prefill-vs-next request prefixHash there.

## 13. Compaction takeover (2026-11) — golden-context owns compaction; pi's is disabled

Direction (user): "Instead we should have our own compatible solution for when context is
full and disable Pi's built-in compaction." Implemented — three triggers, one machinery
(`commitCheckpoint`):

1. **In-flight (context-full)**: the `context` hook measures the request against
   `contextFullPct` (default 80) of the model's window and folds the covered history into
   a checkpoint *before the request goes out* — mid-run (`toolUse` turns included). This
   is the "compatible solution for when context is full" and replaces pi's overflow
   recovery.
2. **Idle** (`agent_settled`): the proactive per-turn pass + warm prefill + context
   counter (unchanged).
3. **Takeover** (`session_before_compact`): `/compact` and any pi trigger run OUR
   compaction — a golden checkpoint plus a short pointer summary, `firstKeptEntryId` =
   the live reply's entry. pi's rewrite+summarizer (the untimeouted wedge path, §11) is
   never invoked. `takeoverCompaction:false` A/Bs back to pi's behavior (the §11 wedge
   repro arm needs it). When nothing new is foldable the hook cancels — `/compact` right
   after a checkpoint reports "Compaction cancelled" rather than summarizing empty history.

pi's auto-compaction is additionally disabled at the runner level
(`run-golden-context.sh` writes `{compaction:{enabled:false}}` into the sandbox — no
`packages` key, which would trigger pi's npm install). The takeover hook is the safety
net for installs without that settings file. Evidence calls are time-bounded
(`timeoutMs: 20000`) so the takeover can never recreate the §11 wedge from our side.

Verified: offline 110/110; replay matrix green (plugin arms' `compact` step produced
`compaction` entries with `fromHook:true` + our pointer summary + correct
`firstKeptEntryId`; `plugin-hang` still wedges pi's summarizer on demand); loader PASS.

## 14. Compaction-hierarchy sizing bug: chat history instead of KV (2026-10-11)

**Symptom (user report):** "Pi is reading context size from the chat window history
instead of from the KV cache. The result is that Pi thinks context is full when it isn't
and keeps triggering compaction."

### Where pi sizes the context (0.86.1)

| path | sizing input | verdict |
|---|---|---|
| `calculateContextTokens(usage)` (`dist/core/compaction/compaction.js`) | `usage.totalTokens \|\| input+output+cacheRead+cacheWrite`. Their `llamacpp` provider (`api: "openai-completions"`) computes `input = prompt − cached − write` per response, so `totalTokens = prompt + completion` — the KV truth **for that response**. | correct |
| `estimateContextTokens(messages)` | anchors on the last assistant usage **found in the message list**, plus `estimateTokens` (chars/4, self-described *"conservative (overestimates)"*) for everything after it; **with no usable anchor it sums chars/4 over the entire chat window**. | history-based fallback |
| `_checkCompaction` (`agent-session.js:1752`, threshold case) | direct usage when valid; falls back to `estimateContextTokens` on `stopReason === "error"` / zero usage — and **has** a stale-usage guard: *"Kept pre-compaction messages have stale usage reflecting the old (larger) context and would falsely trigger compaction right after one just finished."* | guarded |
| `_compactBeforeNextAssistantResponse` (`agent-session.js:282`), installed as the per-turn `prepareNextTurn` refresh — runs **before every assistant response** | `shouldCompact(estimateContextTokens(context.messages)…)` **unconditionally: no direct-usage path, no stale guard**, evaluated over RAW session messages (pre-purge). | **the bug** |

Reproduced against pi's own exports (`node` + `dist/core/compaction/index.js`, window
96 000, reserve 16 384):

- **stale anchor**: kept reply with `usage.totalTokens = 84000` (measured pre-compaction)
  + 2k trailing estimate → `estimateContextTokens = 86000` → `shouldCompact = true`,
  while the real KV prompt after our purge is ≈ **6 000**.
- **no usable usage** (error/zero-usage sessions): pure history estimate of two large
  tool outputs → `200 002` → `shouldCompact = true` regardless of what the KV holds.

So the hierarchy fired from *stored conversation size*, not *measured cache occupancy* —
"full" whenever history was big, repeatedly, since raw history never shrinks (our purge
keeps it in the store by design; pi's compaction keeps kept entries too).

### Our side had the same defect

The in-flight trigger sized `estimateContextChars(runSystemPrompt, rawMessages)/4` —
exactly the raw chat window — so a checkpointed session (huge store, tiny wire) read
"full" at `contextFullPct` and force-checkpointed in a loop. Same disease, ours.

### Fix (golden-context)

1. **`KvAnchor`** — on every `message_end`, record the **measured prompt tokens of that
   response's request** (`input + cacheRead + cacheWrite` — what actually sat in the KV
   cache) + the assistant message ts + the rendered system-prompt byte size.
2. **`estimateContextSize(system, messages, anchor)`** (golden-core) = anchor + chars/4
   of **only messages dated after the anchor** + system-prompt growth. Cold start (no
   measurement yet) falls back to the full history estimate — once, until the first
   response lands.
3. **In-flight trigger** sizes from the anchored number instead of the whole window.
4. **Takeover gate**: `session_before_compact` with `reason: "threshold"` re-checks the
   anchored size first — below `contextFullPct` → `{cancel: true}` (pi's false positive
   neutralized with zero model calls). `reason: "manual"` (`/compact`) and `"overflow"`
   (the engine itself refused) always proceed.
5. The footer counter is unchanged: display-only and honestly labeled `est`.

**Verified:** offline **118/118** (new: anchor/core sizing, threshold-gate cancel with no
evidence call, suppression against 400k chars of already-measured history,
manual-below-threshold proceeds, fires-when-measured-high); replay matrix green (all arms
as designed; auto-threshold cancels cleanly, `plugin-hang` wedge intact); loader PASS.

## 15. Store scope bug (2026-10-13) — the golden log was machine-global, not per-project

**Symptom (user report):** starting pi in a different directory was expected to give a fresh
context, but the plugin carried one global context everywhere. Confirmed as a live defect.

### Root cause

`resolveStorePath()` returned `join(getAgentDir(), cfg.goldenStoreRel)` with
`goldenStoreRel = "golden-context/golden.jsonl"`. The agent dir honors `PI_CODING_AGENT_DIR`
but **never varies with the launch directory**, so every pi process on the machine read and wrote
one file: `session_start` loaded it and `before_agent_start` rendered all of it into every new
session's `<golden>` section.

The first machine this shipped on had accumulated 48 entries spanning several unrelated projects,
including pure noise (test prompts, duplicated entries). The cost goes beyond clutter: the render
is append-only by design (prefix-cache stability), so a global store grows monotonically no matter
where you work — one project's history permanently inflates every other project's system prompt,
and it is injected as authoritative ("Do not re-derive or restate them"), which inverts the
"less clutter / less drift" goal. `GoldenEntry` recorded no cwd, so a mixed store is not even
attributable after the fact.

### Fix: `scope` config key, default per-launch-directory

| `scope` | store | effect |
|---|---|---|
| `"cwd"` (**default**) | `<agentDir>/golden-context/<encoded-cwd>/golden.jsonl` | a new directory starts fresh |
| `"git"` | keyed by the nearest `.git` ancestor (dir **or** file, so worktrees/submodules count) | subdirs of one repo share memory; falls back to `cwd` outside a repo |
| `"global"` | no key segment — exactly the historic path | old behavior, deliberately preserved |

`encodeCwdScope()` is byte-identical to pi's own per-directory session naming
(`--${resolvedCwd.replace(/^[/\\]/,"").replace(/[/\\:]/g,"-")}--`, `session-manager.js:248`) so a
store can be lined up against `sessions/--<same key>--/`. pi does not export that helper
(`index.d.ts` exposes `getAgentDir`, `buildSessionContext`, `SessionManager`, no encoder), so it is
copied intentionally and pinned by tests rather than trusted. The helpers are pure with the fs
probe injected (`encodeCwdScope`, `findGitRoot`, `scopeKeyFor`), so they unit-test without pi.

Scope is adopted at `session_start` from `ExtensionContext.cwd` — verified genuinely delivered,
since the runner's generic `emit()` does `handler(event, ctx)` (`runner.js:651-656`);
`process.cwd()` is only a fallback for a host that supplies no context. `adoptScope()` re-points
defensively on `before_agent_start`/`context`: pi fixes `cwd` per session (`setCwd` exists only
for the footer display), so that guard is belt-and-braces, not a live requirement. `seq` restarts
per store, which is correct — each store is its own monotonic append log. Config stays global by
design (behavior settings, not data); only the store is scoped.

### Verification — including proof the tests can fail

- Offline `test/run.mjs`: **135 passed, 0 failed** (was 118). New: default scope is `cwd`;
  `global`/`git` honored; invalid → `cwd`; `encodeCwdScope` posix + drive-letter form;
  `findGitRoot` nearest-ancestor / `.git`-file / null outside a repo; `scopeKeyFor` all four
  cases; plus an adapter **isolation** case — a session in dir A commits, a session in dir B
  renders none of A's text, B's commit writes only B's store, A's store line count is unchanged,
  and the two stores are sibling scope dirs.
- `test/scope-e2e.sh` drives **real pi with no GPU** against `test/mock-backend.mjs`: dir A
  commits → the store lands in A's scope dir; A again → the committed line IS in the system
  prompt it sends; dir B → it is **NOT**. Exit 0.
- **Negative control**, because a passing test that cannot fail proves nothing:
  `SCOPE_OVERRIDE=global ./test/scope-e2e.sh` returns the store to the unscoped path and fails
  the isolation assertion (`found=1 want=0`), exit 1.
- Two harness bugs were found while writing this and fixed: the first draft asserted against
  filenames it never wrote, so the key assertion passed **vacuously** on a missing file (`want()`
  now fails on an empty capture, plus a positive sanity assertion that the payload was captured);
  and an external `MOCK_COMMIT_TEXT` override desynced from the script's own canary, producing a
  false FAIL (the script now derives one from the other).

### Migration note

Existing global stores are not auto-migrated: the new code simply reads a different path, leaving
an old `<agentDir>/golden-context/golden.jsonl` in place, un-read. Entries carry no cwd, so a
mixed store cannot be split reliably after the fact — rename it (e.g.
`golden.jsonl.pre-scope-global`) rather than deleting it if you want to keep the history.

## 16. Gemma4 triage + undo/prefill decisions (2026-10-15)

**Q: "does the model not work quite right with Gemma4-class models — is that even possible?"**

- **Real loading path, resolved:** pi installs `git:` packages under
  `~/.pi/agent/git/<host>/<owner>/<repo>` (not the `npm/` tree). On the reporter's machine the
  installed `golden-{core,context}.ts` were byte-identical to the shipped commit, and per-directory
  golden stores with real checkpoint content exist for several launch dirs — the §15 scoping is
  observably live in everyday use.
- **Gemma-class failures isolated to the engine side:** a session with a Gemma-architecture MoE
  showed, in ~40 assistant turns, mostly healthy completions plus **2× "Stream ended without
  finish_reason" and 1× "upstream command exited prematurely"**, with this plugin loaded and
  checkpointing normally throughout. Both strings are transport-level: pi-ai's
  `openai-completions.js:484` throws the first when an SSE completes with no `finish_reason`
  chunk; the second is llama-swap reporting the backend process died/disconnected — and
  llama-swap's own journal recorded repeated upstream-disconnection recoveries for that model in
  the same time window. Extension hooks rewrite message bytes; they cannot close a stream — the
  plugin is therefore not the **proximate** cause, though an indirect contribution (payload
  shape/size provoking an engine fault) is not excluded; an A/B with `enabled:false` on the same
  workload would settle it. Treat as an engine/transport robustness question for now.
- **Config mismatch found en route:** the model entry declared `reasoning: false` while the engine
  ran `--jinja --reasoning-preserve --reasoning-budget …` and emitted thinking on every reply.
  Harmless for parsing — pi-ai's response-side `reasoning_content` handling is *ungated*
  (`openai-completions.js:395-413`; the `model.reasoning` flag only gates request-side thinking
  options) — but pi then records thinking without exposing thinking-level control. Recommended:
  `reasoning: true` + a `thinkingLevelMap` on such entries. Provider config edits remain the
  operator's call.

**Decision — `/golden-undo` (hard truncate chosen over soft-retract):** rewrite the scoped store
without its last N lines (default 1), archiving popped lines to `golden.undone.jsonl`; nothing is
destroyed. Because ejection/coverage is recomputed from entries on every request, undoing a
checkpoint **lifts its purge coverage** — content still in the live branch reappears on the next
wire; messages pi already sealed via takeover compaction into a CompactionEntry stay sealed (undo
is not a time machine for pi-side rewrites). `loadStoreWithWatermark` takes the seq high-water
mark from the store AND the archive, so undone numbers are never reused, even after a restart
(mutation-proven: reverting the watermark fails exactly the restart check). Accepted tradeoffs:
the store is no longer strictly append-only, the turn after an undo re-prefills from the render
cut point, and truncate-writes can race a **concurrent same-scope session** — single writer per
scope dir assumed (`withFileMutationQueue` serializes only within one process). Guarded while a
checkpoint is in flight. *2026-10-16 follow-up:* first TUI use reported the undo confirmation
**lingering in the chat window** — the success path had gone through `report()`, which pins the
persistent `golden-report` widget (by design for long reports only); switched to a transient
`ctx.ui.notify(...)`, the same surface `/golden-commit`'s success uses, with a regression check
asserting undo leaves no widget.

**Decision — prefill (two answers, same day):** the user first kept after-checkpoint-only and
asked for reliability verification; live replay found the feature **inert** (offline stubs report
`isIdle() === true` and had masked it: warm requests were built, none sent). Three root causes
fixed, each with a test: prefill now rebuilds on the *observed wire* system prompt captured at
`before_provider_request` (`event.systemPrompt` is the pre-mutation render, no golden block);
`replaceGoldenSection` marker-swap keeps byte prediction alive when cap-overflow or undo breaks
the strict-prefix proof; `attemptWarm` defers one 3s re-check instead of dropping on busy. The
user then **widened the policy: every settle warms, folded or not** — byte-dedup makes the folded
case a no-op re-entry, and the compacted turn's settle is exactly what covers post-takeover.
**Live firing proven** at last: replay `plugin-ckpt` logged one `max_tokens=1` request after the
takeover's agent turn (one, not more — dedup). `prefillAfterCheckpoint` keeps its key name, now
meaning "warm on settle".

Offline suite: **152 passed, 0 failed** (undo incl. a mutation-proven restart watermark check and
a no-persistent-panel regression check; marker-swap prediction; warm-on-nothing-folded + dedup;
live replay confirms firing).

## 17. Retention gate (2026-10-16) — the purge may only claim what the render carries

**The hole:** purge coverage was a single cumulative frontier (newest checkpoint's `throughTs`),
hollowing every older message — while `renderGoldenSection` drops the OLDEST lines past
`maxGoldenSectionBytes`, and the checkpoint floor records each message's text in exactly ONE
entry. Once the cap ate a checkpoint, the messages it recorded were hollowed from the tail *and*
absent from golden: visible nowhere. Observed on two real operator stores: the first rendered only
its newest of 8 checkpoints (14/14 `[user]` lines lost); the second dropped 4 of 8 (3/8 lost).
Fold handles also pointed at the newest checkpoint regardless of which entry recorded the text —
misdirection in the prompt itself.

**The fix — banded, render-derived purge:**
- `selectRenderedEntries(entries, cfg)` — the cap loop extracted verbatim; single source of truth
  for "rendered", shared by renderer, gate, and `/golden-status` (drift impossible by construction).
- `CheckpointCoverage` is now `{ hollowText, bands }` — one band per RENDERED checkpoint over the
  range it recorded, `(previousCheckpoint.coveredTs, own.coveredTs]`; the floor advances past
  dropped checkpoints, so a dropped range is inside NO band. `gatedCoverage` returns `undefined`
  when nothing renders. The final band extends to the newest checkpoint's `keepTs` with a
  `keepTextTs` exemption that applies to TEXT folding only — so the §12 semantic (live reply's
  thinking purged, its text verbatim) survives exactly.
- Fold labels now name the checkpoint that actually carries the text.
- Spend lists are gated to rendered entries too: a spend recorded by a dropped entry no longer
  keeps its tool result ejected (the justification text is invisible — same invariant).

**Costs, stated:** dropped-range text re-inflates the wire (the honesty trade), advancing takeover
compaction pressure — takeover sizing is KV-anchored (§14), so no checkpoint loop; and the turn on
which an entry crosses the cap pays one re-prefill (the cap already busts the prefix by design; the
gate inherits that cost, never adds a new class). `/golden-status` now prints
`render: newest K/T lines fit the cap; N dropped — ... (retention gate)` — silent drops are gone.

**Verification:** offline **165 passed, 0 failed** (13 new checks incl. gated==legacy when nothing
drops). Mutation-proven: replacing `selectRenderedEntries` with "all entries" inside the gate makes
exactly the 6 gate-behavior checks fail; restore byte-identical. Live acceptance: the real
`gatedCoverage` over the two polluted stores now protects 18/22 and 3/8 `[user]` lines respectively
(outside every band ⇒ verbatim). Export parity: `replay.sh` decodes pi's base64 export payload and
asserts payload==storage entry counts and zero fold-label leakage — green in all four arms
(pi-only/plugin/plugin-eject/plugin-ckpt).

**Invariant (policy):** golden-context never mutates session storage; all folding is wire-only;
`/export` parity is structural, not emergent. Any future size fix must stay wire-side.

## 18. Near-full response headroom (2026-11-22)

**Symptom:** a 64k-context run reported a checkpoint estimate of `45.9k` after folding but
`62.7k` measured on the following request, then ended with "Response was truncated before
completion." The estimate left far less room for generation than intended.

The old in-flight estimate counted system/message text but omitted tool schemas, while the
chars/4 estimate can still diverge from provider token usage. The exact contribution of each
source in this run is unverified; `PI_GOLDEN_DUMP` plus the next measured usage is the way to
attribute the remaining gap.

**Fix:** the preflight now includes serialized tool-schema bytes, uses a measured correction
factor learned per model from the prior request (bounded at 2x), and fires at the earlier of
`contextFullPct` or the input-budget boundary. Defaults reserve 8,192 tokens for generation
plus 2,048 tokens of safety margin. At a 64k window and the default 80% threshold, compaction
starts at 51.2k estimated input (the 80% threshold is stricter than the 53,760-token reserve
boundary). The takeover threshold gate uses the same budget. If the post-fold estimate still
exceeds the input budget, the extension surfaces a warning rather than implying the fold made
enough room.

**Verification:** offline regression coverage includes the reported 45.9k→62.7k undercount,
large tool schemas, output reserve math, and the existing stale-history suppression. The
estimate remains a preflight, not a provider-side tokenization guarantee; inspect the exact
wire payload and actual usage when a provider still diverges.

## 19. Context discontinuity, and the platonic-representation rewrite (2026-11-26)

**Symptom.** In `pi-session-2026-11-26T09-44-37-712Z_…html` the local model (qwen27b via
llama-swap) repeatedly reported that tool output was "ejected into golden" and that it could
not see the result, and that golden checkpoints had "corrupted the context". It re-ran the
same weather search and re-listed `~/labware` several times. The user's framing: compaction
was supposed to do knowledge work (more processing → more clarity), but the compacted
context behaved like a non-convergent thermodynamic system.

**Root cause (verified, not a hypothesis).** Decoded the export's base64 session payload and
cross-checked the on-disk golden store for that session
(`~/.pi/agent/golden-context/sessions/01a2173e-…/golden.jsonl`):
- **7/7 checkpoints have an empty `[evidence]` body.** `callEvidenceSummary()` merely slices
  the summary text and never validates it; `commitCheckpoint()` only rejects a completely
  empty `text`, which never happens because user/reply lines are present. The evidence call
  on the small local model returned no text and the failure was silent.
- **No checkpoint stores any tool output.** `buildCheckpointText()` keeps user text, reply
  text, tool-call lines and the summary — never `[tool-output]`. Coverage purge therefore
  destroyed every tool result with zero information transported into the visible golden.
- The handle template (`"consumed into later work"`) named no checkpoint, fact or recall path.
- Checkpoints were timestamp bands, not turns: the Helsinki weather reply was folded into
  checkpoint `[1]` about Anthropic data centres, and repeated user nudges (`[user] .`) were
  replayed verbatim. The preamble called this "authoritative decisions; do not re-derive",
  which the model correctly distrusted.
- Across other stores, ~30–50 % of checkpoints have empty summaries; the failure is systemic
  for the local model, not a one-off.

Empty evidence means **zero mutual information** between the writer's observation of a tool
result and the reader's projection of it — the discontinuity is an information-transport
failure, not a token-budget failure. The uncommitted sizing work (§18) was unrelated.

**Formal grounding.** Huh et al., *The Platonic Representation Hypothesis*
([arXiv:2405.07987v5](https://arxiv.org/html/2405.07987v5)): a representation is characterised
by its kernel `K(a,b)=⟨f(a),f(b)⟩`, alignment by mutual k-nearest-neighbour overlap over paired
observations (their Eq. 11), and converged representations are projections of one underlying
reality `P(Z)` rather than copies of one another. §6 caps alignment by the mutual information
between projections when either is lossy; §3/§5 favour task-general, information-dense
representations (their Fig. 9: denser captions → higher alignment). Applied here: the writer
and reader are two modalities observing the same task state; the golden must preserve the
*relational structure* of that state, and compaction must be gated on successful transport.

**Rewrite (v0.3.0-alpha.1, A/B via `PI_GOLDEN_MODE`).**
- `platonic-core.ts`: facts with canonical ids/refs; deterministic lexical+ref kernel;
  mutual-kNN alignment (Eq. 11); strict summary validation; a compaction gate that blocks
  purge unless (a) the summary is dense/tagged, (b) every tool result has a verbatim off-wire
  payload, and (c) alignment clears the floor; append-only fact render with a tail digest;
  recall-bearing handles; an idempotent fact fingerprint.
- `platonic-context.ts`: adapter reusing the §14/§17/§18 wire machinery; evidence call with
  `reasoning:"off"`; stores `facts`/`payloads`/`gate` per checkpoint; `golden_recall` tool and
  `/golden-alignment` command. Legacy path is untouched (`PI_GOLDEN_MODE=legacy`).
- `index.ts` is now the package entry and dispatches between the two modes.

**Verification:** `node test/platonic.mjs` — **41 passed, 0 failed**, including kernel
properties, Eq. 11 alignment on paired vs unpaired observations, gate blocking of empty
evidence and missing payloads, stable-prefix render/digest, resolvable handles, and an
end-to-end adapter turn proving empty evidence writes no store line while a dense summary
commits facts + verbatim payload + gate result. `node test/run.mjs` — **176 passed, 0 failed**
(legacy behaviour preserved).

**Open:** the alignment floor (`minAlignment: 0.5`) and `k=3` are principled defaults, not
empirically tuned; the real local-model evidence call still needs a live replay to confirm
`reasoning:"off"` reliably yields tagged text on qwen27b. The paper's PMI kernel
(`K_PMI`, Eq. 5–7) is the natural next refinement if the lexical kernel proves too coarse.

## 20. Two-tier compaction: the knowledge gate is wrong at a full window (2026-11-26)

**Symptom.** `pi-session-2026-11-26T13-31-36-966Z_…html` (cwd `/home/nos/labware/energy-label`)
ends at entry #39 with a single backtick — a truncated assistant turn. The scoped store
directory `~/.pi/agent/golden-context/--home-nos-labware-energy-label--/` was created but
contains **no `golden.jsonl`**: not one checkpoint was ever committed in the whole session.

**Root cause.** Both the in-flight `context` hook and the `session_before_compact` takeover
called the SAME conservative `commitCheckpoint`. Its gate blocks on empty/invalid evidence;
with qwen27b returning no summary text there was nothing to commit, so:
- no checkpoint → no coverage → no tool-result purge;
- `session_before_compact` returned `{ cancel: true }` on a null entry — cancelling the only
  compaction path available (pi's own is disabled in settings);
- the wire kept growing until the provider truncated the response.

Conservatism is correct when there is room to think, but at the window boundary it is a
failure: a gate that refuses to compact exactly when compaction is required guarantees
overflow. Coding harnesses switch operators there.

**Fix — two distinct operators.**
- **Knowledge compaction** (idle / below threshold): unchanged gated path — dense tagged
  facts, mutual-kNN alignment, verbatim payload transport. Skipping it is safe.
- **Emergency compaction** (preflight ≥ pressure threshold, or takeover after a gate block):
  a separate, aggressive operator. It runs no evidence call and no gate; `buildEmergencyFacts`
  deterministically extracts the turn's skeleton; `emergencyFold` captures *every* tool output
  verbatim off-wire, strips ALL reasoning, collapses tool results outside the protected tail
  to recall handles, and folds old dialogue text. Three progressive levels
  (`{tailTools:2,tailMessages:8} → {1,4} → {0,2}`) escalate until the wire estimate clears
  the budget. The emergency checkpoint records `gate.allow:false` with an explicit reason, so
  knowledge and emergency entries are distinguishable in the store and `/golden-status`.
- The emergency commit also records spend + payloads, so on later requests the normal spend
  path keeps those results collapsed — the fold self-stabilises instead of re-expanding.
- Takeover no longer cancels merely because the knowledge gate blocked; it falls through to
  the emergency operator.

**Verification.** `node test/platonic.mjs` — **70 passed, 0 failed**, including: emergency
facts without a model call; every output captured off-wire; all reasoning stripped (including
the live reply); level 0 keeps the last two tool results, level 2 collapses all of them;
escalation removes strictly more bytes; and an end-to-end context-hook turn with a tiny window
and empty evidence that nonetheless returns folded messages and commits an emergency
checkpoint with verbatim payload and deterministic facts. `node test/run.mjs` — **176 passed,
0 failed**; loader probe — 0 errors.

**Open:** the emergency thresholds are the existing `contextFullPct`/reserve values; whether
a dedicated (lower) emergency trigger is needed on 8 GB local windows is a live-tuning
question. The user tests manually, so no replay was run for this fix.

## 21. Why §20's emergency fold still let a 75k-token request through (2026-11-26)

**Symptom.** After §20 was installed, the same project still produced
`request (75154 tokens) exceeds the available context size (64000 tokens)`, alongside the
knowledge-gate warning. The store for the scope had **24 emergency checkpoints** — so the
emergency operator *was* firing; it simply was not effective.

**Root causes (three, all verified against the re-exported session and store):**
1. **Oversized protected results.** Emergency level 0 keeps the last two tool results
   verbatim. In this session those were **51,294 and 30,285 chars** (~20k tokens alone).
   With a 37.8k-char rendered golden section (141 facts from those 24 checkpoints) plus
   system/tool schemas, the "folded" request was still ~50k–75k tokens. A fixed tail count
   cannot bound a request when one result is 51k chars.
2. **Anchor-hidden pressure + wrong escalation metric.** Level selection used
   `estimateContextSize` (anchor + delta since anchor). The anchor can make a huge
   transcript look small; the loop therefore stopped at level 0. The chars/4 estimate
   undercounted this code-heavy traffic by ~3× (16.5k estimated vs 75k reported).
3. **The fold result was discarded.** `context` only returned `{messages}` when
   `ejected > 0 || reasoningStripped > 0`. Clipping an oversized *protected* result is
   counted as `trimmed`, not `ejected`, and there were no thinking blocks left — so pi
   received `undefined` and sent the original 51k-char body.

**Fix.**
- `emergencyFold` now clips any protected tail result longer than
  `emergencyTailResultChars` (default 2000) to a head/tail excerpt with a `golden_recall`
  pointer; the complete body is already in `payloads`. New `trimmed` counter.
- Emergency trigger uses `max(anchor-based preflight, full-wire chars/4 × safety)`.
  New `emergencyEstimateSafety` (default **2.5**, from the observed ~3× undercount) and
  `emergencyBudgetPct` (default **50** of the window, i.e. 32k on a 64k model) fire well
  before the provider limit. Level escalation is now sized from the **full wire**, not
  the anchor delta.
- Render defaults tightened: `maxFactLines 120→60`, `maxFactLineChars 600→300` (the 24
  emergency checkpoints otherwise rendered a 37.8k-char section that grew without bound).
- `context` returns folded messages whenever an emergency fold ran, regardless of which
  counter changed — so a clip can never be silently dropped again.

**Verification.** `node test/platonic.mjs` — **78 passed, 0 failed**, including a 51k-char
result on a 64k window: clipped to <2.2k chars with a recall pointer, full 51k text stored
off-wire, estimated wire under half the window, and an emergency checkpoint committed.
`node test/run.mjs` — **176 passed, 0 failed**; loader probe — 0 errors.

**Open:** `emergencyEstimateSafety: 2.5` is calibrated from one local-model incident; the
user tests manually, so the live 64k session needs a re-run to confirm the request now fits.

## 22. Emergency became permanent — the agent went blind (2026-11-26, same session)

**Symptom.** The next export ends with the model in a verification spiral: "tool outputs are
coming back as golden handles… the actual output isn't showing", `golden_recall` returns
short/odd text, and it keeps re-checking the same pi API signatures. The tools stopped
helping rather than overflowing the window.

**Verified state.** The scope store had **76 emergency checkpoints in ~2 hours**, each
covering ~1 new message and repeating the accumulated payload index (30 MB on disk). The
`<golden>` section carried 197 "facts" that were mostly raw tool-output excerpts, rendered
as if they were durable decisions. Handles read `ckpt 0` / `unlinked`.

**Root causes.**
1. **Permanent emergency.** The trigger used `max(anchor preflight, full-wire estimate)`.
   The anchor recorded past prompts of ~50k tokens, so `preflight` alone cleared the
   emergency budget on *every subsequent request* — the fold never switched off.
2. **All recent outputs folded.** The most aggressive emergency level (`tailTools: 0`)
   collapsed *every* tool result, including the model's own freshest ones; the `context`
   hook then returned those handles to the agent. A model that cannot see its own tool
   results cannot work, so it re-verified the same facts indefinitely.
3. **Noise masquerading as knowledge.** `buildEmergencyFacts` produced "facts" from every
   user/chatter/tool line and marked them as durable; 197 of them filled the rendered
   section without carrying decisions.
4. **`golden_recall` was unusable in practice.** It capped replies at 30k chars (the test
   payload was 51k), matched by loose prefix (returning an old 551-char body for
   `EagnySlc`), and its own output was then clipped by the emergency fold.

**Fix.**
- Emergency trigger uses **current full-wire estimate only**; the KV anchor no longer
  latches it on. Emergency is a recovery, not a mode.
- The newest two tool results are **always** kept visible at every level; only bodies over
  `emergencyTailResultChars` are clipped (head/tail + recall pointer), and a
  `golden_recall` result is never clipped or collapsed at all. Handles now carry the real
  checkpoint seq and resolve to fresh facts instead of `unlinked`.
- Every emergency-derived fact is marked `source.emergency`; `renderPlatonic` collapses them
  into one pointer line ("N raw tool output(s) captured off-wire") rather than rendering
  them as durable decisions.
- Payloads are stored **once** in the append-only index (deduped against already-known
  ids) instead of being copied into every checkpoint — stops the 30 MB fan-out.
- `golden_recall` prefers exact id, then unambiguous prefixes, returns a clear header with
  the full body (cap raised to 200k chars), and its tool result is exempt from folding.

**Verification.** `node test/platonic.mjs` — **81 passed, 0 failed**, including: freshest
two tool results stay verbatim even at the most aggressive level; older results still get
resolvable handles with the real seq; emergency facts render as one pointer line; a 51k-char
payload round-trips through `golden_recall` with a clear header and no clipping.
`node test/run.mjs` — **176 passed, 0 failed**.

**Open:** the user tests manually; the real 64k session should be resumed to confirm the
agent can now see its own outputs and stops re-verifying.

## 23. Self-regulation: telemetry + explicit memory (2026-11-26)

**Observation.** The next export (398 turns) confirmed the recall/handle fixes: `golden_recall`
returned clear headers and full bodies (1,222 and 30,057 chars), and the "everything is a
handle" complaint disappeared. The model still looped re-verifying the same `ExtensionAPI`
and `ExtensionUIContext` declarations (#375–392) and ended with `stop=length` on a
one-character response (#397). Cause: the durable golden section was nearly empty (all
emergency facts are raw and collapsed to one pointer line), so nothing told the model what
it had already settled — and nothing told it where it was in the context window.

**Implemented (user chose options 1 and 2).**
- `contextStatusText` (pure, in `platonic-core.ts`) builds a compact `<context-status>`
  note: window, measured usage, estimated wire tokens and percent, last checkpoint,
  off-wire payload count, emergency state, and an explicit decision rule (compact when
  high/critical; pin verified facts with `golden_remember` when healthy). It is appended
  as a harness-authored **user note at the message tail** in the `context` hook, never
  as a system section — a changing system prefix would bust the KV cache every turn.
- `golden_remember` tool: validates a dense, self-contained `[fact]/[open]/[conflict]/
  [superseded]` line and commits it as a durable fact, returned with its fact id. This
  gives the model a way to stop re-deriving verified API details.

**Paths not taken.** Considered but deliberately unimplemented options are recorded in
[PATHS-NOT-TAKEN.md](PATHS-NOT-TAKEN.md) — notably the PMI/embedding kernels, a model-triggered
`golden_compact` tool, emergency-checkpoint spam suppression, and a scalar
"free-energy" metric. Each entry states its trigger and risk.

**Correction (same day).** The first telemetry draft told the model to "call
`golden_compact`" — a tool that lives only in `PATHS-NOT-TAKEN.md`. The model tried to call
it, failed, and spent a turn saying *"Since I can't call the non-existent golden_compact
tool, I'll proceed with the work"* — exactly the wasted turn warned about. The instruction
now names only tools that exist: compaction is automatic; the model should stop re-verifying
and pin facts with `golden_remember`. Tests assert the telemetry never mentions
`golden_compact`.

**Verification.** `node test/platonic.mjs` — **90 passed, 0 failed** at this stage,
including telemetry thresholds (OK/HIGH/CRITICAL), tail-note injection through the real
hook, and `golden_remember` committing a durable fact. `node test/run.mjs` — **176 passed,
0 failed**.

## 24. `golden_compact`: make the tool real instead of removing the instruction (2026-11-26)

**Decision.** The model's *"Since I can't call the non-existent golden_compact tool…"*
line showed the mismatch was caused by our prompt, not by the model. Rather than deleting
the instruction, the user chose to implement the tool: if the harness tells the model to
call something, that something must exist.

**Implementation.**
- Registered `golden_compact` with `mode=knowledge|emergency` (default knowledge).
  Knowledge runs the gated evidence pass and reports the gate decision; emergency runs the
  aggressive fold with no evidence call. Both report seq, fact count and payload count.
- **Idempotence:** `commitCheckpoint` returns null when every message in the plan is
  already covered by the newest checkpoint's `keepTs` — a repeated call appends nothing.
- **Cooldown:** `compactCooldownMs` (default 15,000) prevents one checkpoint per retry;
  in-flight checkpoints also return a no-op. No-op responses state the reason.
- Telemetry again names `golden_compact(mode=knowledge|emergency)` at HIGH/CRITICAL — now
  guaranteed to resolve to a registered tool. Healthy turns continue to advise only
  `golden_remember`.

**Verification.** `node test/platonic.mjs` — **97 passed, 0 failed**, including tool
registration, knowledge mode committing a checkpoint, cooldown no-op on an immediate
second call, emergency mode succeeding with an empty evidence call, and an emergency
checkpoint carrying the gate marker and verbatim payload. `node test/run.mjs` — **176
passed, 0 failed**; pi loader — 0 errors.

**Open:** the cooldown is per-adapter, not shared with the automatic in-flight trigger;
a live session may still call the tool and auto-fold in the same turn. The user tests
manually.

## 25. "It's not in my tool list" — frozen tool sets in long-lived sessions (2026-11-26)

**Symptom.** After `golden_compact` was implemented, the model reported that it was
"usable" but absent from its tool list — another prompt/tool mismatch.

**Verified.** pi's real loader registers all three tools from `index.ts`
(`golden_recall`, `golden_remember`, `golden_compact`) with zero load errors. The exported
session's tool snapshot, however, contains **only `golden_recall`** — that session began
before the other two tools were added. pi fixes the tool list at session/agent start;
telemetry is generated live on every request. So the tail note could name a tool the
session had never seen.

**Fix.** Telemetry now consults `pi.getActiveTools()` and only names tools in the active
list. For a stale session it falls back to "compaction is automatic; record verified facts
in your reply" and never names `golden_compact`/`golden_remember`. The practical remedy for
the user is to **start a fresh session** (restart pi), not resume the old one — otherwise
the new tools cannot be called regardless of what the telemetry says.

**Verification.** `node test/platonic.mjs` — **99 passed, 0 failed** at this stage,
including a stubbed stale session (`getActiveTools()` returns only `golden_recall`)
whose telemetry names neither new tool. `node test/run.mjs` — **176 passed, 0 failed**.

## 26. False CRITICAL at 25% usage — telemetry used the emergency estimate (2026-11-26)

**Symptom.** The next export (430 turns) has all three tools available, and the model
calls `golden_compact(mode=emergency)` four times in three minutes (#418, #420, #425,
#427) because the telemetry note says CRITICAL. Each call returns "0 fact(s), 0
payload(s)" and a fresh checkpoint seq. The user's own status bar shows usage under 30%.

**Root cause.** `contextStatusText` declared CRITICAL when `wireTokens >= budgetTokens`,
where `wireTokens = wireEst × 2.5` (the emergency safety factor) and `budgetTokens = 50%
of window`. That pair is deliberately conservative for *provider-overflow triggering* —
it is not a measurement of how full the context is. At ~25% measured usage it produced
`2.5 × 25% = 62.5%` of the window, above the 50% emergency budget, so the note lied to
the model and the model obeyed it.

**Fix.**
- Telemetry now bases its verdict on **real usage**: `getContextUsage().percent` (or
  measured prompt tokens), falling back to the raw chars/4 estimate only when no
  measurement exists. HIGH is 60% of window, CRITICAL is 80% (`criticalPct`). The
  inflated estimate and the emergency budget are gone from the note's decision.
- `golden_compact(mode=emergency)` refuses when measured usage is under 50% and returns
  a no-op with the real percentage — a second guard against the loop even if telemetry
  is ever wrong again.

**Verification.** `node test/platonic.mjs` — **101 passed, 0 failed**, including a case
with an inflated 60k estimate but 25% measured usage that reports OK, and a tool call at
25% usage that no-ops with reason `not-full`. `node test/run.mjs` — **176 passed, 0 failed**.

**Open:** `getContextUsage()` is provider-reported and can itself lag; the telemetry
shows both measured percent and the raw wire estimate so the model can see a disagreement.

## 27. SPEC-v0.4 implemented: steps 1–5 (2026-11-27)

**Step 1 — schema split.** `GoldenFact` now carries three orthogonal axes: `kind`
(provenance `evidence|decision|entity|chatter`), `stamp` (epistemic `fact|open|conflict|
superseded`, model-emitted, rendered verbatim, `[fact]` no longer rewritten to `decision`),
and `drawer` (`who|what|when`, code-derived `deriveDrawer`, WHO→WHEN→WHAT, `refs` recorded
separately). Back-compatible; bare facts render `[kind]`.

**Step 2 — signal-above-null + certification.** `nullAlignmentScore` (chance baseline; undefined
when no unpaired candidates) + `minAlignmentMargin` (0.15); gate keeps absolute `minAlignment`
backstop. `citedToolIds`/`uncitedToolIds`/`influenceFraction` computed and reported, never
gated. `certifiedToolIds` + `isCertified` (rendered card + off-wire payload, **no
self-certification**; `[open]` with an id counts); purge tightened: `covered`/`spent` both
require `isCertified`. `certified ⇒ payloadPresent`. Gate schema widened; `quotaTokens` renamed.

**Step 3 — `planEviction`.** Pure deterministic constrained-knapsack. `B=W−R−M`, `U`, `p=U/B`,
`Q` in tokens; `θ(p)=θ₀(1+γp²)`; lease value `v_i = base·exp(−Δt/τ)·uniqueness·reacquireCost·
(1+α·citations)·confidence` (`base` evidence1.0>decision.7>entity.4>chatter.1, thinking=0;
`reacquireCost` expensive→retained; `[open]/[conflict]`1.5, superseded0.3); evict lowest
`v_i/s_i` first; **protected** (keep reply, protected tail, active instruction, uncertified)
never evicted; `certified OR thinking` hard filter; referee; `applied` only if Q met; else
no eviction + warn + `needsGuideCard`; guide cards from `digestFacts` (no model call).
`applyPlatonicEjection` gains `opts.only`/`maxEvict`. Config `evictionMode`/`minLeaseValue`/
`valueGamma`/`idleOccupancyTarget`. **Wired** into `context` hook (compute Q, restrict to
approved ids when applied; not applied in emergency).

**Step 4 — flip `evictionMode` default `"pressure"`.** `evictionMode:"off"` = v0.3; legacy
`PI_GOLDEN_MODE=legacy`. (digest no-cap `slice(0,24)` removed; `stamp`/`drawer` rendered.)

**Step 5 — Level-A harness.** `test/retention.mjs` + `bench/retention.json` +
`bench/RESULTS-retention.md`. Parses pi base64-in-HTML + JSONL fixtures (`PI_REPLAY_FIXTURE`
glob); arms `no-compaction|legacy|platonic|platonic+eviction`; budgets 256/512/1024/2048
tokens; measures needed-tool-id evidence retention (rendered card / recallable / verbatim
tail); states **transport-invariant, not answer correctness**; deterministic; synthetic
self-test passes (`no-compaction=1, legacy=0, platonic=1, platonic+eviction=1`); acceptance
`platonic+eviction ≥ platonic ≥ legacy`. Level B documented only. No live inference in CI.

**Verification.** `node test/platonic.mjs` **135 passed, 0 failed**; `node test/run.mjs`
**191 passed, 0 failed**; `node test/retention.mjs` PASS; loader probe 0 errors. **This
implementation does not commit or push.**

**Open:** `score` inflation vs `nullScore` (verified numerically in tests but k-NN self/pair
inclusion remains a calibration note); `needed-evidence` ground truth heuristic fuzzy;
`θ0/γ/minLeaseValue/τ/α` are conservative defaults pending harness tuning; PMI kernel +
embeddings remain deferred (`PATHS-NOT-TAKEN.md`); `Φ` convergence is intuition + test, not
a proof; `<context-status>` kept orthogonal. Steps marked in `SPEC-v0.4.md` §8/§11.
