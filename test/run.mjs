// Offline tests for the shared, pi-independent core (golden-core.ts).
// Uses jiti from pi's node_modules; aliases the pi package to a stub and typebox to real.
// Run: node test/run.mjs

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// pi's install dir: PI_DIR env -> `pi` on PATH -> `npm root -g` (see _pi-dir.mjs)
const { resolvePiDir } = await import("./_pi-dir.mjs");
const PI_DIR = resolvePiDir();
const jitiRequire = require(join(PI_DIR, "node_modules/jiti"));
const jiti = jitiRequire(join(__dirname, "run.mjs"), {
  interopDefault: true,
  cache: false,
  alias: {
    "@earendil-works/pi-coding-agent": join(__dirname, "_pi-stub.mjs"),
    typebox: join(PI_DIR, "node_modules/typebox/build/index.mjs"),
  },
});

const core = jiti(join(__dirname, "..", "golden-core.ts"));
const platonicCore = jiti(join(__dirname, "..", "platonic-core.ts"));

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log("ok  -", name); }
  else { fail++; console.log("FAIL -", name); }
}

// ---- KV-anchored sizing (findings §14: sizing from chat history re-fires compaction) ----
{
  const sys = "S".repeat(400);
  const oldBig = [{ role: "toolResult", timestamp: 1, content: [{ type: "text", text: "x".repeat(400000) }] }];
  const anchor = { tokens: 5000, ts: 900000, systemChars: Buffer.byteLength(sys) };
  check("no anchor -> full history estimate (cold start)", core.estimateContextSize(sys, oldBig, undefined) >= 100000);
  check("anchor ignores already-measured history", core.estimateContextSize(sys, oldBig, anchor) === 5000);
  const grown = [...oldBig, { role: "user", content: [{ type: "text", text: "new".repeat(400) }], timestamp: 900001 }];
  const s2 = core.estimateContextSize(sys, grown, anchor);
  check("anchor adds only growth since the measurement", s2 > 5000 && s2 < 5000 + 1500);
  check("system-prompt growth counts toward the size", core.estimateContextSize(sys + "GROWTH".repeat(100), oldBig, anchor) > 5000);
  check("cold estimate includes serialized tool schemas",
    core.estimateContextSize("", [], undefined, 400) === 102);
  check("measured anchor includes newly added tool schema bytes",
    core.estimateContextSize(sys, oldBig, { ...anchor, toolSchemaBytes: 100 }, 500) === 5100);
}

// ---- parseConfig ----
const d = core.parseConfig({});
check("defaults enabled with a conservative tail", d.enabled === true && d.tailKeepToolResults === 4);
check("takeover defaults on (pi's compaction replaced)", d.takeoverCompaction === true && d.contextFullPct === 80);
check("context budget reserves 8k output + 2k safety", d.contextOutputReserveTokens === 8192 && d.contextSafetyMarginTokens === 2048);
check("context threshold respects output reserve and configured percentage",
  core.contextPressureThreshold(64000, 90, 8192, 2048) === 53760
  && core.contextPressureThreshold(64000, 80, 8192, 2048) === 51200);
check("measured anchor is not multiplied by chars/token correction",
  core.applyContextEstimateCorrection(64000, 60000, 1.4) === 65600);
check("contextFullPct clamps to sane range", core.parseConfig({ contextFullPct: 5 }).contextFullPct === 10 && core.parseConfig({ contextFullPct: 500 }).contextFullPct === 99);
check("parseConfig never throws on garbage", (() => { try { core.parseConfig("x"); core.parseConfig(null); core.parseConfig(3); return true; } catch { return false; } })());
check("parseConfig override", core.parseConfig({ tailKeepToolResults: 2, scope: "global" }).tailKeepToolResults === 2);

// ---- collectSpentIds ----
const e0 = { seq: 0, ts: 1, kind: "record", text: "use --ctx-size 48000 to free VRAM", spend: [] };
const spent = core.collectSpentIds([e0, { seq: 2, ts: 9, kind: "record", text: "t", spend: ["callA", "callB"] }]);
check("collectSpentIds gathers spend ids", spent.has("callA") && spent.has("callB"));

// ---- idle checkpointing: collect/plan ----
{
  const ck = core.parseConfig({});
  const turn = [
    { role: "user", content: [{ type: "text", text: "build the project" }], timestamp: 100 },
    { role: "assistant", content: [
      { type: "thinking", thinking: "let me run make and see" },
      { type: "toolCall", id: "t1", name: "bash", arguments: { command: "make -j8" } } ], timestamp: 101 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", isError: false, timestamp: 102,
      content: [{ type: "text", text: "BUILD OK\n".repeat(20) }] },
    { role: "assistant", content: [
      { type: "thinking", thinking: "it worked" },
      { type: "text", text: "Build succeeded." } ], timestamp: 103 },
  ];
  const plan = core.collectCheckpoint(turn, Number.NEGATIVE_INFINITY, ck);
  check("collect: keepTextTs = final reply ts (stays verbatim)", plan.keepTextTs === 103);
  check("collect: coveredTs excludes the live reply", plan.coveredTs === 102 && plan.purgeThroughTs === 103);
  check("collect: tool call ids + line-by-line call lines", plan.toolCallIds.join(",") === "t1" && plan.callLines.length === 1 && /^- bash: /.test(plan.callLines[0]));
  check("collect: user texts kept, keep-reply NOT folded yet", plan.userTexts.length === 1 && plan.replyTexts.length === 0);
  check("collect: evidence input carries outputs + thinking", plan.evidenceInput.includes("[tool-output]") && plan.evidenceInput.includes("[thinking]"));

  // second checkpoint folds the previous reply (the "checkpoint grows" semantics)
  const turn2 = [
    ...turn,
    { role: "user", content: [{ type: "text", text: "now test it" }], timestamp: 200 },
    { role: "assistant", content: [{ type: "text", text: "All 51 tests pass." }], timestamp: 201 },
  ];
  const plan2 = core.collectCheckpoint(turn2, plan.coveredTs, ck);
  check("collect: next range starts after previous coveredTs", plan2.userTexts.length === 1 && plan2.userTexts[0].text === "now test it");
  check("collect: previous reply folds into the next checkpoint", plan2.replyTexts.length === 1 && plan2.replyTexts[0].text === "Build succeeded.");
  check("collect: keep moves to the new reply", plan2.keepTextTs === 201 && plan2.coveredTs === 200);

  // call line truncation
  const big = [{ role: "assistant", content: [{ type: "toolCall", id: "t9", name: "write", arguments: { path: "/f", content: "z".repeat(500) } }], timestamp: 5 }];
  const p3 = core.collectCheckpoint(big, Number.NEGATIVE_INFINITY, core.parseConfig({ callLineMaxChars: 40 }));
  check("collect: call lines honor callLineMaxChars", p3.callLines[0].length <= 40 && p3.callLines[0].endsWith("…"));

  // prefill splice: byte-exact warm system prompt
  const base = "- [0] (record) use --ctx-size 48000 to free VRAM";
  const withCk = `${base}\n- [1] (checkpoint) build the project; make -j8 built cleanly`;
  check("splice: first checkpoint appends the wrapped section",
    core.spliceGoldenSection("BASE", "", withCk) === `BASE\n\n<golden>\n${withCk}\n</golden>`);
  check("splice: growth splices before the closing tag",
    core.spliceGoldenSection(`BASE\n\n<golden>\n${base}\n</golden>`, base, withCk) === `BASE\n\n<golden>\n${withCk}\n</golden>`);
  check("splice: refuses when the prefix invariant broke", core.spliceGoldenSection("BASE\n\n<golden>\nOTHER\n</golden>", base, withCk) === null);
  check("splice: refuses when golden is not the last section", core.spliceGoldenSection(`BASE\n<golden>\n${base}\n</golden>\nTAIL`, base, withCk) === null);
  check("splice: empty render -> null", core.spliceGoldenSection("BASE", "", "") === null);

  // LLM projection mirrors pi's convertToLlm (byte-exact prefill depends on it)
  const proj = core.toLlmMessages([
    { role: "compactionSummary", summary: "S", timestamp: 5 },
    { role: "bashExecution", command: "ls", output: "ok", exitCode: 0, timestamp: 6 },
    { role: "custom", content: "hello", timestamp: 7 },
    { role: "user", content: [{ type: "text", text: "plain" }], timestamp: 8 },
    { role: "weird-future-role", timestamp: 9 },
  ]);
  check("toLlm: compactionSummary -> user with pi's exact wrapping",
    proj[0].role === "user" && proj[0].content[0].text === core.COMPACTION_SUMMARY_PREFIX + "S" + core.COMPACTION_SUMMARY_SUFFIX);
  check("toLlm: bashExecution/custom -> user", proj[1].role === "user" && /Ran `ls`/.test(proj[1].content[0].text) && proj[2].role === "user");
  check("toLlm: standard roles pass through, unknown dropped", proj[3].role === "user" && proj.length === 4);

  // context counter helpers
  check("formatTokens formats token counts", core.formatTokens(1234) === "1.2k" && core.formatTokens(999) === "999");
}

// ---- store scoping (per pi session by default, with cwd/git/global opt-ins) ----
{
  const s = core.parseConfig({});
  check("default scope is session (fresh context per pi session)", s.scope === "session");
  check("scope:cwd / scope:global / scope:git honored",
    core.parseConfig({ scope: "cwd" }).scope === "cwd"
    && core.parseConfig({ scope: "global" }).scope === "global"
    && core.parseConfig({ scope: "git" }).scope === "git");
  check("invalid scope falls back to session", core.parseConfig({ scope: "nonsense" }).scope === "session");

  // must match pi's OWN per-directory session naming, not an invention of ours
  check("encodeCwdScope: posix path", core.encodeCwdScope("/srv/users/dev/projects/alpha") === "--srv-users-dev-projects-alpha--");
  check("encodeCwdScope: strips leading slash, maps : and \\ to -",
    core.encodeCwdScope("/C:/Users/me/proj") === "--C--Users-me-proj--");
  check("encodeSessionScope: keeps UUID intact and neutralizes traversal/slashes",
    core.encodeSessionScope("01a18e86-3b66-751b-973e-77b30e7eaf99") === "01a18e86-3b66-751b-973e-77b30e7eaf99"
    && !core.encodeSessionScope("../evil/path").includes("/")
    && !core.encodeSessionScope("../evil/path").includes("..")
    && core.encodeSessionScope("..") === "unknown");

  const dirs = new Set(["/repo/.git", "/repo/sub/other"]);
  check("findGitRoot: nearest ancestor with .git", core.findGitRoot("/repo/sub/pkg", (p) => dirs.has(p)) === "/repo");
  check("findGitRoot: worktree/submodule (.git FILE)", core.findGitRoot("/repo/x", (p) => p === "/repo/.git") === "/repo");
  check("findGitRoot: null outside a repo", core.findGitRoot("/a/b", () => false) === null);

  check("scopeKeyFor: session uses sessions/<id> regardless of cwd",
    core.scopeKeyFor({ scope: "session" }, "/x/y", "/x", "sess-123") === "sessions/sess-123");
  check("scopeKeyFor: session falls back to cwd only when sessionId is missing",
    core.scopeKeyFor({ scope: "session" }, "/x/y", null, "") === "--x-y--");
  check("scopeKeyFor: global -> null (historic single store)",
    core.scopeKeyFor({ scope: "global" }, "/x/y", null, "sess-123") === null);
  check("scopeKeyFor: git uses the repo root",
    core.scopeKeyFor({ scope: "git" }, "/repo/sub", "/repo", "sess-123") === "--repo--");
  check("scopeKeyFor: git degrades to cwd when not a repo",
    core.scopeKeyFor({ scope: "git" }, "/loose/dir", null, "sess-123") === "--loose-dir--");
  check("scopeKeyFor: cwd ignores the git root and sessionId",
    core.scopeKeyFor({ scope: "cwd" }, "/repo/sub", "/repo", "sess-123") === "--repo-sub--");
}

// ---- undo helpers (pure) ----
{
  const t = core.truncateStoreContent("a\nb\nc\n", 1);
  check("truncateStoreContent drops exactly the last line", t.keptText === "a\nb\n" && t.removed.length === 1 && t.removed[0] === "c");
  check("truncateStoreContent n>lines empties the file", core.truncateStoreContent("a\nb\n", 9).keptText === "");
  const t0 = core.truncateStoreContent("a\nb\n", 0);
  check("truncateStoreContent n=0 is a no-op", t0.keptText === "a\nb\n" && t0.removed.length === 0);
  check("truncateStoreContent skips blank lines", core.truncateStoreContent("a\n\nb\n\n", 1).keptText === "a\n");
  check("parseUndoCount: default/garbage/explicit", core.parseUndoCount("") === 1 && core.parseUndoCount("two") === 1
    && core.parseUndoCount("3 x") === 3 && core.parseUndoCount("0") === 0);
}

// ---- marker-swap fallback (keeps prefill alive when splice's prefix proof dies) ----
{
  const runP = "HEAD\n\n<golden>\nPREAMBLE\n- [0] (record) dropped-by-cap\n- [1] (record) kept\n</golden>\nTAIL";
  const swapped = core.replaceGoldenSection(runP, "PREAMBLE\n- [1] (record) kept\n- [2] (record) new");
  check("replaceGoldenSection swaps between pi's own tags, byte-preserving outside",
    swapped === "HEAD\n\n<golden>\nPREAMBLE\n- [1] (record) kept\n- [2] (record) new\n</golden>\nTAIL");
  check("replaceGoldenSection works on SHRUNK renders (undo) where splice refuses",
    core.spliceGoldenSection(runP, "PREAMBLE\n- [0] (record) dropped-by-cap\n- [1] (record) kept", "PREAMBLE\n- [1] (record) kept") === null
    && (core.replaceGoldenSection(runP, "PREAMBLE\n- [1] (record) kept") ?? "").includes("- [1] (record) kept\n</golden>"));
  check("replaceGoldenSection refuses without markers or with ambiguous ones",
    core.replaceGoldenSection("no tags here", "x") === null
    && core.replaceGoldenSection("a\n<golden>\n1\n</golden>\nb\n<golden>\n2\n</golden>", "x") === null
    && core.replaceGoldenSection("a\n<golden>\n1\n</golden>\n", "") === null);
}

console.log(`\ncore: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);

// ---- safeUi: a stale ctx (getter throws) must not crash async checkpoint work ----
{
  const stale = {
    get ui() {
      throw new Error("This extension ctx is stale after session replacement or reload.");
    },
  };
  check("safeUi returns undefined for a stale ctx instead of throwing",
    platonicCore.safeUi(stale) === undefined);
  check("safeUi passes through a live ui",
    platonicCore.safeUi({ ui: { setStatus() {} } }) !== undefined);
  check("safeUi tolerates a missing ctx",
    platonicCore.safeUi(undefined) === undefined);
}
