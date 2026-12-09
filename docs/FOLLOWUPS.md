# Follow-ups (from the pre-production critique)

Status as of 2026-12-09. Items are in suggested order.

## Done
- Atomic `/golden-undo` (archive first, then temp-file + fsync + rename).
- Session isolation: `resetSessionRuntime()` + `epoch` guard against in-flight checkpoints
  committing into a different session.
- Status board (`status-board.ts`): severity + TTL slots; degraded-scope warnings.
- `npm test`, CI workflow, peer dependencies (`@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-tui`, `typebox`), corrected package description, updated
  version requirement (`pi >= 0.87`, loader + scope-e2e verified against `1.8.0`).
- Non-blocking evidence calls (`evidenceTimeoutMs` wall-clock bound over auth + stream,
  `input`/`before_agent_start`/`session_before_compact`/`session_shutdown` preemption,
  emergency fold precedence, `kind: "evidence"` cost/outcome tracking in
  `golden.cache.jsonl` + `/golden-status` + `/golden-cache`).
- Config validation on load (`validateConfig`) + `session_start` warning when pi's
  `compaction.enabled` is on.
- Split `platonic-core.ts` and `platonic-context.ts` into focused modules under `lib/`
  (all `node:fs` confined to `lib/store.ts`; `platonic-core.ts` kept as a re-export barrel).
- Store safety & perms: `loadStore` surfaces I/O errors (read-only mode) and corrupt lines
  on `StatusBoard`; `0700` dirs / `0600` store & sidecar files; `epoch` checks on
  `golden_remember`, `golden_note`, `golden_task_end`, `golden_subagent_return`, `/golden-commit`;
  status events on `golden_remember` and `golden_task_end`.
- Docs cleanup: moved `FINDINGS.md` and `RECOMMENDATIONS.md` to `docs/`, removed `WARRANTY`,
  restructured `README.md` with install, troubleshooting, single-writer & privacy notes.

## Open — deferred / nice-to-have
- **Missing session id fallback:** Currently surfaced as a sticky `store: shared by cwd`
  warning (intentional visibility for degraded harnesses).
- **Cross-process locking / store GC:** Single-writer documented in README; add lockfile or
  size-cap GC if multi-process or unbounded sessions become common.
- **Gate quality:** measure false-reject / false-accept rates on real sessions.
- **Status-line polish:** configurable TTLs/wording; share pressure computation with
  `<context-status>`.
- **Config cleanup:** reconcile `contextFullPct` with fixed-buffer sizing.
