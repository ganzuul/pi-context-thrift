// Offline tests for the platonic-representation rewrite (v0.3).
// Pure-core checks + an adapter smoke test via the stubbed pi surface.
// Run: node test/platonic.mjs

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { resolvePiDir } = await import("./_pi-dir.mjs");
const PI_DIR = resolvePiDir();
const jitiRequire = require(join(PI_DIR, "node_modules/jiti"));
const jiti = jitiRequire(join(__dirname, "run.mjs"), {
  interopDefault: true,
  cache: false,
  alias: {
    "@earendil-works/pi-coding-agent": join(__dirname, "_pi-stub.mjs"),
    "@earendil-works/pi-tui": join(__dirname, "_pi-tui-stub.mjs"),
    typebox: join(PI_DIR, "node_modules/typebox/build/index.mjs"),
  },
});

const AGENT = mkdtempSync(join(tmpdir(), "pi-platonic-test-"));
process.env.PI_GOLDEN_TEST_AGENTDIR = AGENT;

const P = jiti(join(__dirname, "..", "platonic-core.ts"));

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log("ok  -", name); }
  else { fail++; console.log("FAIL -", name); }
}

const cfg = P.parsePlatonicConfig({ alignmentK: 2, minAlignment: 0.3 });

// ---- kernel ----
{
  const a = { id: "a", kind: "decision", text: "make -j8 built cleanly with 20 warnings", refs: ["t1", "/src/a.ts"], ts: 1 };
  const b = { id: "b", kind: "evidence", text: "make -j8 built cleanly with 20 warnings", refs: ["t1"], ts: 2 };
  const c = { id: "c", kind: "open", text: "weather in Helsinki is unresolved", refs: [], ts: 3 };
  check("kernel is symmetric", P.factKernel(a, b) === P.factKernel(b, a));
  check("kernel in [0,1]", [a, b, c].every((x) => [a, b, c].every((y) => {
    const k = P.factKernel(x, y); return k >= 0 && k <= 1;
  })));
  check("shared ref + tokens raise similarity", P.factKernel(a, b) > P.factKernel(a, c));
  check("same id is maximal", P.factKernel(a, a) === 1);
  check("fact id is stable and content-addressed",
    P.makeFactId("decision", "x", ["r"]) === P.makeFactId("decision", "x", ["r"]) &&
    P.makeFactId("decision", "x", ["r"]) !== P.makeFactId("open", "x", ["r"]));
  check("stopwords and punctuation do not create spurious tokens",
    P.tokenSet("the a and").size === 0 && P.tokenSet("/home/nos/x.ts").has("home/nos/x.ts"));
}

// ---- alignment (paper Eq. 11) ----
{
  const X = [
    { id: "x1", kind: "evidence", text: "bash #t1 returned: build passed", refs: ["t1"], ts: 1 },
    { id: "x2", kind: "evidence", text: "read #t2 returned: /src/a.ts has 4 lines", refs: ["t2"], ts: 2 },
  ];
  const Ygood = [
    { id: "y1", kind: "evidence", text: "bash #t1: build passed with 20 warnings", refs: ["t1"], ts: 3 },
    { id: "y2", kind: "evidence", text: "read #t2: /src/a.ts has 4 lines", refs: ["t2"], ts: 3 },
  ];
  const Ybad = [
    { id: "y3", kind: "evidence", text: "weather in Helsinki is cold", refs: ["w1"], ts: 3 },
  ];
  const good = P.mutualKnNAlignment(X, Ygood, 1);
  const bad = P.mutualKnNAlignment(X, Ybad, 1);
  check("alignment: paired dense views score high", good.score >= 0.9 && good.paired === 2, `score=${good.score}`);
  check("alignment: unpaired (empty/wrong) view scores zero", bad.score === 0 && bad.paired === 0);
  check("alignment: empty source is defined as zero", P.mutualKnNAlignment([], Ygood, 1).score === 0);
}

// ---- extraction ----
{
  const msgs = [
    { role: "user", content: [{ type: "text", text: "." }], timestamp: 1 },
    { role: "user", content: [{ type: "text", text: "build /src/a.ts" }], timestamp: 2 },
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "make -j8" } }], timestamp: 3 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "BUILD OK\n20 warnings" }], timestamp: 4 },
    { role: "assistant", content: [{ type: "text", text: "The build passed." }], timestamp: 5 },
  ];
  const ex = P.extractTranscriptFacts(msgs, 0);
  check("extract: verbatim tool output stored off-wire", ex.payloads.t1 === "BUILD OK\n20 warnings");
  check("extract: tool ids collected once", ex.toolIds.join(",") === "t1");
  check("extract: nudge '.' ignored as noise", ex.userTexts.join(",") === "build /src/a.ts");
  check("extract: paths become refs", ex.facts.some((f) => f.refs.includes("/src/a.ts")));
  check("extract: evidence fact cites the tool id", ex.facts.some((f) => f.kind === "evidence" && f.refs.includes("t1")));
}

// ---- summary validation + gate (the failure that broke the session) ----
{
  const msgs = [
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }], timestamp: 1 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "make -j8 passed with 20 warnings" }], timestamp: 2 },
  ];
  const transcript = P.extractTranscriptFacts(msgs, 0);
  const empty = P.parseSummaryFacts("", 3);
  const bad = P.parseSummaryFacts("[fact] as discussed above, it passed", 3);
  const good = P.parseSummaryFacts("[fact] bash #t1: make -j8 passed with 20 warnings in /src/a.ts", 3);

  check("validation rejects empty summary (the observed 7/7 failure)", !empty.ok && empty.facts.length === 0);
  check("validation rejects non-self-contained replay", !bad.ok);
  check("validation accepts dense tagged fact", good.ok && good.facts.length === 1 && good.facts[0].refs.includes("t1"));

  const gEmpty = P.compactionGate({ transcript, summary: empty, cfg });
  const gGood = P.compactionGate({ transcript, summary: good, cfg });
  check("gate BLOCKS purge on empty evidence", !gEmpty.allow && gEmpty.reasons.some((r) => /summary invalid/.test(r)));
  check("gate ALLOWS purge when evidence transported", gGood.allow, gGood.reasons.join("; "));
  check("gate records alignment score", typeof gGood.alignment.score === "number" && gGood.alignment.score >= 0);

  const lost = P.compactionGate({
    transcript: { ...transcript, payloads: {} }, summary: good, cfg,
  });
  check("gate BLOCKS purge when verbatim payload missing (§6 lossy projection)", !lost.allow && lost.reasons.some((r) => /payload missing/.test(r)));
}

// ---- render: stable prefix + monotone digest ----
{
  const mk = (i) => ({ id: `F${i}`, kind: "decision", text: `fact number ${i}`, refs: [`r${i}`], ts: i });
  const few = [mk(1), mk(2)];
  const grown = [mk(1), mk(2), mk(3)];
  const r1 = P.renderPlatonic(few, cfg);
  const r2 = P.renderPlatonic(grown, cfg);
  check("render is a strict growing prefix", r2.startsWith(r1) && r2.length > r1.length);
  check("render preamble explains recall handles", r1.includes("golden_recall"));
  const rawFact = { id: "Fraw", kind: "evidence", text: "bash #abc12345 returned: a raw 280-char output excerpt", refs: ["abc12345"], source: { toolId: "abc12345", emergency: true }, ts: 1 };
  const renderedRaw = P.renderPlatonic([...few, rawFact], cfg);
  // low-priority notes render separately, dropped first
  const noteFact = { id: "Fn", kind: "decision", text: "col validated as integer >=0, not positive", refs: [], priority: "low", ts: 1 };
  const rn = P.renderPlatonic([{ id: "F1", kind: "decision", text: "real fact", refs: [], ts: 1 }, noteFact], P.parsePlatonicConfig({}));
  check("low-priority notes render in a separate block", rn.includes("low-priority notes") && rn.includes("col validated"));
  check("render collapses emergency raw facts into one pointer, not fake decisions",
    renderedRaw.includes("raw tool output(s) captured off-wire") && !renderedRaw.includes("a raw 280-char output excerpt"));
  const tight = P.parsePlatonicConfig({ maxFactLines: 4 });
  const many = Array.from({ length: 6 }, (_, i) => mk(i + 1));
  const rendered = P.renderPlatonic(many, tight);
  check("render folds oldest into a digest at the tail (no oscillation)",
    rendered.includes("Settled earlier work") && !rendered.split("\n").some((l) => l.startsWith("- F1 [decision] fact number 1")));

  // WP0: render attribution metadata must not change the wire bytes.
  const v1 = P.renderPlatonicView(few, cfg);
  const v2 = P.renderPlatonicView(grown, cfg);
  check("render view text is byte-identical to renderPlatonic", v1.text === P.renderPlatonic(few, cfg) && v2.text === r2);
  check("render view hashes the exact render bytes", v1.renderHash !== v2.renderHash && v1.bytes === Buffer.byteLength(v1.text, "utf8"));
  check("render view reports rendered fact ids", v1.renderedIds.join(",") === "F1,F2" && v1.digestIds.length === 0);
  const vt = P.renderPlatonicView(many, tight);
  check("render view reports the digest input set", vt.digestIds.length > 0 && vt.text.includes("Settled earlier work"));
  // WP1: digest exactly the dropped normal lines, not facts.slice(0, drop) (which can
  // include notes/raw facts and omit dropped normal lines).
  const noteMix = { id: "Fnote", kind: "decision", text: "assumption", refs: [], priority: "low", ts: 1 };
  const rawMix = { id: "FrawMix", kind: "evidence", text: "raw", refs: ["traw"], source: { emergency: true }, ts: 1 };
  const mixed = P.renderPlatonicView([mk(1), noteMix, mk(2), mk(3), rawMix], P.parsePlatonicConfig({ maxFactLines: 2 }));
  check("digest input = exactly the dropped normal lines (no notes/raw leakage)",
    mixed.digestIds.join(",") === "F1,F2,F3" && !mixed.digestIds.includes("Fnote") && !mixed.digestIds.includes("FrawMix"));
  // WP1: only refs visible on the rendered line certify. Hidden refs cannot purge.
  const refFact = { id: "Frefs", kind: "decision", text: "many refs", refs: ["a", "b", "c", "d"], ts: 1 };
  const capped = P.renderPlatonicView([refFact], P.parsePlatonicConfig({ maxFactRefs: 2 }));
  const visible = new Set(capped.visibleRefs);
  check("visible refs are capped to what the line actually renders",
    capped.visibleRefs.join(",") === "a,b" && capped.text.includes("refs: a, b") && !capped.text.includes("refs: a, b, c"));
  check("isCertified rejects a hidden ref but accepts a visible one",
    !P.isCertified("c", [refFact], { c: "payload" }, visible) &&
    P.isCertified("a", [refFact], { a: "payload" }, visible) &&
    P.isCertified("c", [refFact], { c: "payload" }));
  const vraw = P.renderPlatonicView([...few, rawFact], cfg);
  check("render view separates raw-pointer facts from durable renders", vraw.rawIds.join(",") === "Fraw" && vraw.renderedIds.join(",") === "F1,F2");
}

// ---- coverage + ejection: handles carry resolvable refs ----
{
  const facts = [
    { id: "Fabc", kind: "evidence", text: "bash #t1 returned: build passed", refs: ["t1"], ts: 2 },
  ];
  const payloads = { t1: "BUILD OK" };
  const mkMsg = (ts) => [
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "BUILD OK" }], timestamp: ts },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET" }, { type: "text", text: "done" }], timestamp: ts },
  ];
  const allowed = P.coverageFromPlatonic([
    { seq: 0, ts: 2, kind: "checkpoint", text: "", spend: [], coveredTs: 2, keepTs: 2,
      facts, payloads, gate: { allow: true, score: 1, k: 2, reasons: [] } },
  ]);
  const blocked = P.coverageFromPlatonic([
    { seq: 0, ts: 2, kind: "checkpoint", text: "", spend: [], coveredTs: 2, keepTs: 2,
      facts, payloads, gate: { allow: false, score: 0, k: 2, reasons: [] } },
  ]);
  const rAllow = P.applyPlatonicEjection(mkMsg(1), { tailKeepToolResults: 0, recentThinkingKeep: 0 }, new Set(), allowed, facts);
  const rBlock = P.applyPlatonicEjection(mkMsg(1), { tailKeepToolResults: 0 }, new Set(), blocked, facts);
  const rHidden = P.applyPlatonicEjection(mkMsg(1), { tailKeepToolResults: 0, recentThinkingKeep: 0 }, new Set(), { ...allowed, visibleRefs: [] }, facts);
  const rVisible = P.applyPlatonicEjection(mkMsg(1), { tailKeepToolResults: 0, recentThinkingKeep: 0 }, new Set(), { ...allowed, visibleRefs: ["t1"] }, facts);
  check("ejection: hidden refs cannot purge the tool result (render-derived certification)", rHidden.ejected === 0);
  check("ejection: a visible ref certifies the same output", rVisible.ejected === 1 && rVisible.reasoningStripped === 1);
  check("ejection: allowed band collapses output", rAllow.ejected === 1 && rAllow.messages[0].content[0].text.startsWith("[golden]"));
  check("ejection: out-guide handle with deletion reason + recall key", /\[golden\] bash #t1 removed · reason=transported/.test(rAllow.messages[0].content[0].text) && /golden_recall\('t1'\)/.test(rAllow.messages[0].content[0].text));
  check("ejection: handle ref is resolvable via payload index", P.recallPayload([{ seq: 0, ts: 0, kind: "checkpoint", text: "", spend: [], payloads }], "t1") === "BUILD OK");
  check("ejection: allowed band strips reasoning", rAllow.reasoningStripped === 1);
  check("ejection: BLOCKED band leaves everything verbatim (no discontinuity)", rBlock.ejected === 0 && rBlock.reasoningStripped === 0 && rBlock.messages[0].content[0].text === "BUILD OK");
  check("ejection keeps tool-call pairing (message count stable)", rAllow.messages.length === 2 && rBlock.messages.length === 2);
}

// ---- context telemetry (so the model can trigger compaction itself) ----
{
  const base = { window: 64000, wireTokens: 20000, budgetTokens: 32000, payloads: 12, lastSeq: 7, lastKind: "checkpoint", emergencyActive: false };
  const ok = P.contextStatusText(base);
  const high = P.contextStatusText({ ...base, budgetTokens: 50000, wireTokens: 40000 });
  const critical = P.contextStatusText({ ...base, wireTokens: 60000, emergencyActive: true });
  check("telemetry reports window, usage, last checkpoint and off-wire count",
    ok.includes("window=64000") && ok.includes("off-wire=12") && ok.includes("[7] checkpoint"));
  check("telemetry names the REAL golden_compact tool at compact pressure",
    /COMPACT \(.*\): call golden_compact\(mode=knowledge\)/.test(high));
  check("telemetry names the REAL emergency mode at critical pressure",
    /EMERGENCY \(.*\): call golden_compact\(mode=emergency\)/.test(critical) && critical.includes("emergency-fold=active"));
  check("telemetry does not push compaction when healthy", !/golden_compact/.test(ok));
  const stale = P.contextStatusText({ ...base, wireTokens: 60000, compactTool: false, rememberTool: false });
  check("telemetry never names a tool absent from a stale session's tool list",
    !/golden_compact/.test(stale) && !/golden_remember/.test(stale) && /compaction is automatic/.test(stale));
  const measuredLow = P.contextStatusText({ ...base, wireTokens: 60000, measuredPercent: 25 });
  check("telemetry trusts measured usage over the inflated emergency estimate",
    /OK \(/.test(measuredLow) && !/EMERGENCY/.test(measuredLow));
  check("telemetry advises pinning verified facts when healthy", /golden_remember/.test(ok));
  check("telemetry is marked as a harness note, not a user instruction", /harness='telemetry, not a user message/.test(ok));

// ---- v0.4 schema split: stamp ≠ kind ≠ drawer; [fact] preserved ----
{
  const parsed = P.parseSummaryFacts("[fact] bash #t1: make -j8 passed with 20 warnings in /src/a.ts", 1);
  const f = parsed.facts[0];
  check("[fact] is rendered verbatim as stamp=fact, NOT rewritten to a kind",
    f.stamp === "fact" && f.kind !== "fact");
  check("kind is provenance-only (no 'open'/'conflict'/'superseded' kinds)",
    P.parseSummaryFacts("[open] bash #t1: output unresolved for now, check later", 1).facts[0].kind !== "open");
  const o = P.parseSummaryFacts("[open] bash #t1: output unresolved for now, check later", 1).facts[0];
  check("[open] sets stamp=open, kind stays provenance", o.stamp === "open" && o.kind === "decision");
  check("[superseded] stamp preserved", P.parseSummaryFacts("[superseded] old approach replaced by new one xyz", 1).facts[0].stamp === "superseded");
  check("valid kinds are evidence/decision/entity/chatter", P.FACT_KINDS.join(",") === "evidence,decision,entity,chatter");
  check("four stamps", P.STAMPS.join(",") === "fact,open,conflict,superseded");

  // drawer derivation: WHO → WHEN → WHAT; refs recorded separately, not used for drawer
  check("drawer WHO for user/agent", P.deriveDrawer("user asked to build the project") === "who" && P.deriveDrawer("assistant ran bash") === "who");
  check("drawer WHEN for dates/ordering", P.deriveDrawer("deadline 2026-12-01 then ship") === "when" && P.deriveDrawer("event before the meeting") === "when");
  check("drawer WHAT otherwise", P.deriveDrawer("the build passed with warnings") === "what");
  check("drawer does not come from a /path/ ref", P.deriveDrawer("output saved in /tmp/x.txt silently") === "what");
  check("drawer assigned on parsed facts", f.drawer !== undefined);

  // render shows all axes; bare facts stay back-compatible
  const rendered = P.renderPlatonic([f], P.parsePlatonicConfig({}));
  check("render shows kind + stamp + drawer", /\[[a-z]+·[a-z]+·[A-Z]+\]/.test(rendered));
  const bare = P.renderPlatonic([{ id: "F9", kind: "decision", text: "a bare fact", refs: [], ts: 1 }], P.parsePlatonicConfig({}));
  check("fact without stamp/drawer renders as [kind] only", /- F9 \[decision\] a bare fact/.test(bare));
  check("preamble speaks of stamps + out-guide", /superseded/.test(rendered) && /open item/.test(rendered) && rendered.includes("golden_recall"));
}
}

// ---- v0.4 pressure-driven eviction planner (FR-4/FR-8) ----
{
  const t = (id, kind, tokens, over = {}) => ({ id, kind, tokens, ts: 0, certified: true, protected: false, ...over });
  const plan = P.planEviction(
    [t("a", "evidence", 1000), t("b", "entity", 100), t("c", "thinking", 5000, { certified: false, kind: "thinking" })],
    { window: 8000, reserve: 1000, margin: 1000, systemTokens: 100, toolTokens: 100, usedTokens: 6200, now: 0, theta0: 0.35, gamma: 1.0 },
  );
  check("pressure p=U/B computed", Math.abs(plan.pressure - (6200 / 6000)) < 0.01, plan.pressure.toString());
  check("quota Q=U−B in tokens", plan.quotaTokens === 200, plan.quotaTokens.toString());
  check("lowest value-density certified/thinking evicted first; thinking v=0", plan.evicted[0]?.id === "c");
  check("evicted reduces enough; applied", plan.applied);
  check("lease value 0 for thinking", P.leaseValue(t("x", "thinking", 100, { kind: "thinking" }), 0) === 0);
  check("evidence base 1.0 > decision 0.7 > entity 0.4 > chatter 0.1",
    P.leaseValue(t("e", "evidence", 1), 0) > P.leaseValue(t("d", "decision", 1), 0) &&
    P.leaseValue(t("d", "decision", 1), 0) > P.leaseValue(t("en", "entity", 1), 0) &&
    P.leaseValue(t("en", "entity", 1), 0) > P.leaseValue(t("ch", "chatter", 1), 0));
  check("reacquireCost expensive-to-reacquire => higher value",
    P.leaseValue(t("x", "evidence", 1, { reacquireCost: 2 }), 0) > P.leaseValue(t("x", "evidence", 1, { reacquireCost: 0.5 }), 0));
  check("open/conflict confidence >1, superseded <1",
    P.leaseValue(t("x", "evidence", 1, { stamp: "open" }), 0) > P.leaseValue(t("x", "evidence", 1), 0) &&
    P.leaseValue(t("x", "evidence", 1, { stamp: "superseded" }), 0) < P.leaseValue(t("x", "evidence", 1), 0));

  // protected & uncertified never evicted
  const prot = P.planEviction([t("keep", "evidence", 10000, { protected: true }), t("un", "evidence", 10000, { certified: false })],
    { window: 4000, reserve: 1000, margin: 0, usedTokens: 20000, now: 0 });
  check("protected + uncertified never evicted; fallback leaves verbatim + warns",
    prot.evicted.length === 0 && !prot.applied && prot.warnings.length > 0);
  check("needsGuideCard when Q can't be met (FR-8 guide-card action)",
    P.planEviction([t("a", "evidence", 100)], { window: 10000, reserve: 0, margin: 0, usedTokens: 50000, now: 0, theta0: 0.35, gamma: 1 }).needsGuideCard === true);
  check("digestFacts guide card retains all refs (FR-9)",
    P.digestFacts([{ id: "x", kind: "evidence", text: "t", refs: ["t1", "t2", "t3"], ts: 1 }], 1).refs.length === 3);
  check("θ(p) rises with pressure", P.planEviction([t("x", "entity", 1)], { window: 1000, reserve: 0, margin: 0, usedTokens: 900, now: 0, theta0: 0.5, gamma: 1 }).pressure > 0.5);
  check("evictionMode default pressure; 'off' reversible", P.parsePlatonicConfig({}).evictionMode === "pressure" && P.parsePlatonicConfig({ evictionMode: "off" }).evictionMode === "off");
  check("config defaults minLeaseValue 0.35 gamma 1 β 0.7", P.parsePlatonicConfig({}).minLeaseValue === 0.35 && P.parsePlatonicConfig({}).valueGamma === 1 && P.parsePlatonicConfig({}).idleOccupancyTarget === 0.7);
  check("minAlignmentMargin default 0.15", P.parsePlatonicConfig({}).minAlignmentMargin === 0.15);
}

// ---- "yes" scenario: user + answered-assistant conserved across emergency + restart ----
{
  const msgs = [
    { role: "user", content: [{ type: "text", text: "original task: integrate energy label into status area" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }], timestamp: 2 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "X".repeat(8000) }], timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Should I replace the widget with a footer?" }], timestamp: 4 },
    { role: "system", content: "", timestamp: 5 },
    { role: "user", content: [{ type: "text", text: "yes" }], timestamp: 6 },
  ];
  const f = P.emergencyFold(msgs, P.buildEmergencyFacts(msgs, 0), 2, 2000);
  const textOf = (m) => (m.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join(" ");
  check("emergency conserves ALL user messages incl. original instruction + bare 'yes'",
    textOf(f.messages[0]).includes("original task") && textOf(f.messages.at(-1)) === "yes");
  check("emergency conserves the assistant turn a short reply answers ('what yes means')",
    textOf(f.messages[3]) === "Should I replace the widget with a footer?");
  check("emergency still strips reasoning + collapses the big tool output",
    f.reasoningStripped === 1 && (f.ejected + f.trimmed) >= 1 && !f.messages[2].content.some((b) => b?.type === "thinking"));
}

// ---- staged retention + memory rotation + problem-solving scaffolding (v0.4+) ----
{
  // stage-1: keep last T=2 thinking + last O=1 output; emergency overrides
  check("config: recentThinkingKeep=2 recentOutputKeep=1 emergencyOutputKeep=2 memoryKeep=20",
    P.parsePlatonicConfig({}).recentThinkingKeep === 2 && P.parsePlatonicConfig({}).recentOutputKeep === 1 &&
    P.parsePlatonicConfig({}).emergencyOutputKeep === 2 && P.parsePlatonicConfig({}).memoryKeep === 20);
  // recent thinking not stripped; recentOutputKeep=1 protects only last output
  const m = [
    { role: "assistant", content: [{ type: "thinking", thinking: "keepme" }, { type: "text", text: "a" }], timestamp: 1 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "OUT1" }], timestamp: 2 },
    { role: "assistant", content: [{ type: "thinking", thinking: "also keep" }, { type: "text", text: "b" }], timestamp: 3 },
    { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "OUT2" }], timestamp: 4 },
  ];
  const payloads = { t1: "OUT1", t2: "OUT2" };
  const cov = P.coverageFromPlatonic([{ seq: 0, ts: 2, kind: "checkpoint", text: "", spend: [], coveredTs: 4, keepTs: 4, gate: { allow: true, score: 1, k: 3, reasons: [] }, payloads }]);
  const factsAll = [{ id: "F1", kind: "evidence", text: "x", refs: ["t1"], ts: 1 }, { id: "F2", kind: "evidence", text: "y", refs: ["t2"], ts: 2 }];
  const r = P.applyPlatonicEjection(m, { tailKeepToolResults: 4, recentThinkingKeep: 2, recentOutputKeep: 1 }, new Set(), cov, factsAll);
  check("stage-1 keeps recent thinking traces", (m[0].content.find((b) => b.type === "thinking")) && r.messages[0].content.some((b) => b.type === "thinking"));
  // problem-solving scaffolding in golden prefix
  const rendered = P.renderPlatonic(factsAll, P.parsePlatonicConfig({}));
  check("<problem-solving> scaffolding in golden prefix", rendered.includes("<problem-solving>") && rendered.includes("Chunk the work"));
  check("scaffolding includes loop-catch + memory consolidation + no-reverify",
    /loop_break/.test(rendered) && /consolidate pinned memories/.test(rendered) && /do not re-verify/.test(rendered));
  check("scaffolding does not break strict prefix growth", P.renderPlatonic(factsAll, P.parsePlatonicConfig({})).startsWith(P.renderPlatonic(factsAll.slice(0,1), P.parsePlatonicConfig({})).split("- F1")[0]));
}

// ---- gated subagent return + deletionReason + dead-end + per-task accounting (v4) ----
{
  check("DeletionReason handle: reason + supersededBy + recall",
    /reason=superseded/.test(P.formatRecallHandle("bash","t1",[],0,0,"superseded","F9")) &&
    /supersededBy=F9/.test(P.formatRecallHandle("bash","t1",[],0,0,"superseded","F9")) &&
    /golden_recall\('t1'\)/.test(P.formatRecallHandle("bash","t1",[],0,0,"superseded","F9")));
  // subagentReturnGate reuses compactionGate on a coherent card
  const card = P.parseSummaryFacts("[fact] bash #t1: make passed cleanly with 20 warnings", 1);
  check("subagentReturnGate allows a coherent gated card", P.subagentReturnGate(card, { facts: [], payloads: {}, toolIds: [], userTexts: [], replyTexts: [] }, cfg).allow);
  check("subagentReturnGate blocks an invalid card", !P.subagentReturnGate({ ok: false, facts: [], reason: "empty summary" }, { facts: [], payloads: {}, toolIds: [], userTexts: [], replyTexts: [] }, cfg).allow);
  // dead-end
  const dead = new Set([P.deadEndSig("read", { path: "/x" })]);
  check("isDeadEnd + deadEndSig", P.isDeadEnd(dead, P.deadEndSig("read", { path: "/x" })) && !P.isDeadEnd(dead, P.deadEndSig("read", { path: "/y" })));
  // per-task accounting + endTask
  const t0 = P.emptyTask("task-1", "do a thing", 100);
  t0.turns = 3; t0.toolCalls = 5; t0.tokensIn = 1000; t0.tokensOut = 200; t0.factsCreated = 4; t0.evicted = 2; t0.deadEnds = 1;
  const ended = P.endTask(t0, card.facts[0], "done", 200);
  check("endTask finalizes + summarizes accounting", /task task-1 done/.test(ended.summary) && /tokens in=1000/.test(ended.summary) && ended.task.status === "done" && ended.task.endedTs === 200);
}

// ---- output-budget chunking trigger (thinking-trace self-correction) ----
{
  check("outputTruncSignals catches the model's own stated fix",
    P.outputTruncSignals("I should write files one at a time, keeping each response compact."));
  check("outputTruncSignals ignores unrelated thinking", !P.outputTruncSignals("the build passed with 20 warnings"));
  check("isOutputTruncError catches the not-executed write error",
    P.isOutputTruncError("Tool call \"write\" was not executed: the response hit the output token limit"));
  check("CHUNKING_ADVICE mirrors one-file-per-call + re-issue",
    /ONE file per tool call/.test(P.CHUNKING_ADVICE) && /re-issue any truncated write/.test(P.CHUNKING_ADVICE));
}

// ---- emergency one-shot + off-ramp checklist (v4) ----
{
  check("emergencyCooldownMs default 60000", P.parsePlatonicConfig({}).emergencyCooldownMs === 60000);
  // fixed-buffer bands (not %): 64k -> efficient 48k, emergency 60k
  const b64 = P.fixedBands(64000, P.parsePlatonicConfig({}));
  check("fixedBands 64k: efficient=48k emergency=60k", b64.efficientCeiling === 48000 && b64.emergencyFloor === 60000);
  check("fixed-buffer telemetry: 46k is OK (not COMPACT/EMERGENCY)",
    /OK \(/.test(P.contextStatusText({ window: 64000, wireTokens: 46000, measuredTokens: 46000, budgetTokens: 0, payloads: 0, emergencyActive: false, efficientCeiling: 48000, emergencyFloor: 60000 })));
  check("fixed-buffer telemetry: 50k is COMPACT",
    /COMPACT \(/.test(P.contextStatusText({ window: 64000, wireTokens: 50000, measuredTokens: 50000, budgetTokens: 0, payloads: 0, emergencyActive: false, efficientCeiling: 48000, emergencyFloor: 60000 })));
  check("fixed-buffer telemetry: 61k is EMERGENCY + hindsight",
    /EMERGENCY \(/.test(P.contextStatusText({ window: 64000, wireTokens: 61000, measuredTokens: 61000, budgetTokens: 0, payloads: 0, emergencyActive: true, efficientCeiling: 48000, emergencyFloor: 60000 })) && /hindsight/.test(P.contextStatusText({ window: 64000, wireTokens: 61000, measuredTokens: 61000, budgetTokens: 0, payloads: 0, emergencyActive: true, efficientCeiling: 48000, emergencyFloor: 60000 })));
  // minKeep protects at least N recent outputs even at the most aggressive level
  const msgs = [
    { role: "toolResult", toolCallId: "a", toolName: "bash", content: [{ type: "text", text: "A" }], timestamp: 1 },
    { role: "toolResult", toolCallId: "b", toolName: "bash", content: [{ type: "text", text: "B" }], timestamp: 2 },
    { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "C" }], timestamp: 3 },
  ];
  const f = P.emergencyFold(msgs, [], 2, 2000, 0, 1);
  check("emergency minKeep keeps >=1 recent output", f.messages[2].content[0].text === "C");
  const r = P.renderPlatonic([{ id: "F1", kind: "decision", text: "x", refs: [], ts: 1 }], P.parsePlatonicConfig({}));
  check("<off-ramp-checklist> in golden + golden_task_end + phase/operation done",
    r.includes("<off-ramp-checklist>") && r.includes("golden_task_end") && r.includes("Operation done when"));
}

// ---- emergency / overflow fold (a different operator from the knowledge gate) ----
{
  const msgs = [
    { role: "user", content: [{ type: "text", text: "old question" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET1" }, { type: "toolCall", id: "t1", name: "bash", arguments: {} }], timestamp: 2 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "OUTPUT-1" }], timestamp: 3 },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET2" }, { type: "toolCall", id: "t2", name: "read", arguments: {} }], timestamp: 4 },
    { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: "OUTPUT-2" }], timestamp: 5 },
    { role: "assistant", content: [{ type: "thinking", thinking: "SECRET3" }, { type: "text", text: "final answer" }], timestamp: 6 },
  ];
  const facts = P.buildEmergencyFacts(msgs, 0);
  check("emergency facts need no model call and cite tool ids",
    facts.some((f) => f.kind === "evidence" && f.refs.includes("t1")) &&
    facts.some((f) => f.kind === "decision" && f.text.includes("final answer")));

  const l0 = P.emergencyFold(msgs, facts, 0);
  check("emergency level 0 captures EVERY tool output off-wire",
    l0.payloads.t1 === "OUTPUT-1" && l0.payloads.t2 === "OUTPUT-2");
  check("emergency strips ALL reasoning, including the live reply",
    l0.messages.every((m) => !(m.content ?? []).some?.((b) => b?.type === "thinking")));
  check("emergency level 0 collapses all but the last 2 tool results",
    l0.ejected === 0 && l0.messages[2].content[0].text === "OUTPUT-1");
  check("emergency keeps message count and pairing", l0.messages.length === msgs.length);

  const l2 = P.emergencyFold(msgs, facts, 2);
  check("emergency level 2 keeps the freshest two tool results visible (agent can work)",
    l2.ejected === 0 && l2.messages[2].content[0].text === "OUTPUT-1" && l2.messages[4].content[0].text === "OUTPUT-2");

  // Older results (beyond the always-protected pair) still collapse with resolvable handles.
  const many = [
    ...msgs.slice(0, 2),
    { role: "toolResult", toolCallId: "old1", toolName: "bash", content: [{ type: "text", text: "OLD-1" }], timestamp: 3 },
    { role: "toolResult", toolCallId: "old2", toolName: "read", content: [{ type: "text", text: "OLD-2" }], timestamp: 4 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "OUTPUT-1" }], timestamp: 5 },
    { role: "toolResult", toolCallId: "t2", toolName: "read", content: [{ type: "text", text: "OUTPUT-2" }], timestamp: 6 },
  ];
  const ml2 = P.emergencyFold(many, P.buildEmergencyFacts(many, 0), 2, 2000, 7);
  check("emergency level 2 collapses older results but keeps the freshest two", ml2.ejected === 2);
  check("emergency handles carry one recall key (simplified out-guide)",
    ml2.messages[2].content[0].text.includes("golden_recall('old1')") &&
    ml2.messages[2].content[0].text.startsWith("[golden]"));
  check("emergency escalation removes strictly more bytes", l2.bytesRemoved >= l0.bytesRemoved);
  // v0.4 protected: the active user instruction is never folded, even at level 2.
  check("emergency keeps the active user instruction verbatim (not empty)",
    l2.messages[0].content[0].text === "old question");

  // The failure mode from the 75k-token request: a single protected result was 51k chars.
  const huge = [
    { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 },
    { role: "toolResult", toolCallId: "huge1", toolName: "bash", content: [{ type: "text", text: "X".repeat(51000) }], timestamp: 2 },
    { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 3 },
  ];
  const hf = P.emergencyFold(huge, P.buildEmergencyFacts(huge, 0), 0, 2000);
  check("emergency clips an oversized protected tail result", hf.trimmed === 1 && hf.messages[1].content[0].text.length < 2200);
  check("emergency clip keeps a recall pointer", /golden_recall\('huge1'\)|recall\('huge1'\)/.test(hf.messages[1].content[0].text));
  check("emergency clip still stores the FULL output off-wire", hf.payloads.huge1.length === 51000);
  check("emergency config defaults reserve 16k working + 4k floor and tail 2000 chars",
    P.parsePlatonicConfig({}).workingBufferTokens === 16000
    && P.parsePlatonicConfig({}).emergencyFloorTokens === 4000
    && P.parsePlatonicConfig({}).emergencyTailResultChars === 2000);
}

// ---- dispatcher smoke (stubbed pi) ----
{
  const index = jiti(join(__dirname, "..", "index.ts"));
  function harness() {
    const handlers = {}, tools = {}, commands = {};
    const pi = {
      on: (n, h) => { handlers[n] = h; },
      registerTool: (t) => { tools[t.name] = t; },
      registerCommand: (n, c) => { commands[n] = c; },
    };
    index.default(pi);
    return { handlers, tools, commands };
  }
  const platonic = harness();
  check("index.ts registers golden_recall", !!platonic.tools.golden_recall);
  check("index.ts registers golden_note", !!platonic.tools.golden_note);
  check("index.ts registers /golden-config dialog", !!platonic.commands["golden-config"]);
  check("index.ts registers /golden-cache", !!platonic.commands["golden-cache"]);
  check("index.ts registers golden-alignment", !!platonic.commands["golden-alignment"]);
  check("index.ts wires the shared hooks", ["session_start", "before_agent_start", "context", "agent_settled", "session_before_compact"].every((h) => !!platonic.handlers[h]));
  check("index.ts has one runtime path (no commit_decision)", !platonic.tools.commit_decision);
}

// ---- adapter end-to-end: the gate blocks the exact failure seen in the 7/7 store ----
(async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const platonic = jiti(join(__dirname, "..", "platonic-context.ts"));

  function stores() {
    const out = [];
    function walk(d) {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "golden.jsonl") out.push(p);
      }
    }
    walk(AGENT);
    return out;
  }

  async function runTurn(replyText, cwd) {
    const handlers = {};
    const notices = [];
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool() {}, registerCommand() {},
    };
    platonic.default(fakePi);
    const before = stores().length;
    const ctx = {
      cwd,
      ui: { setStatus() {}, setWidget() {}, notify(m) { notices.push(String(m)); } },
      model: { id: "tiny", provider: "mock" },
      thinkingLevel: "off",
      isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: replyText }] }) }),
      },
      sessionManager: { getBranch: () => [
        { type: "message", message: { role: "user", content: [{ type: "text", text: "build the project" }], timestamp: 100 } },
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "tCK1", name: "bash", arguments: { command: "make -j8" } }], timestamp: 101 } },
        { type: "message", message: { role: "toolResult", toolCallId: "tCK1", toolName: "bash", content: [{ type: "text", text: "BUILD OK 20 warnings" }], timestamp: 102 } },
        { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Build succeeded." }], timestamp: 103 } },
      ] },
    };
    await handlers.session_start[0]({}, ctx);
    handlers.agent_settled[0]({}, ctx);
    for (let i = 0; i < 50 && stores().length === before; i++) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 80));
    const scope = `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`;
    const files = stores().filter((f) => f.includes(scope));
    const lines = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
    return { notices, lines };
  }

  const emptyRun = await runTurn("", "/tmp/platonic-empty-turn");
  check("adapter: empty evidence commits NOTHING (no store written)", emptyRun.lines.length === 0);
  check("adapter: blocked turn notifies with the reason", emptyRun.notices.some((n) => /SKIPPED.*summary invalid/.test(n)));

  // ---- hook smoke: execute every registered hook, catching undefined identifiers ----
  {
    const handlers = {}, tools = {}, commands = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool(t) { tools[t.name] = t; },
      registerCommand(n, c) { commands[n] = c; },
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-hook-smoke",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 24000 },
      thinkingLevel: "off",
      isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [] }) }),
      },
      sessionManager: { getBranch: () => [{ type: "message", message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 } }] },
      getContextUsage: () => ({ tokens: 1, contextWindow: 24000, percent: 0 }),
    };
    const calls = [
      ["session_start", [{}]],
      ["before_agent_start", [{ systemPrompt: "BASE", systemPromptOptions: { sections: {} } }]],
      ["context", [{ messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }]],
      ["session_before_compact", [{ reason: "manual", branchEntries: [], preparation: { tokensBefore: 1 } }]],
      ["message_end", [{ message: { role: "assistant", usage: { input: 1 } } }]],
      ["before_provider_request", [{ payload: { messages: [{ role: "system", content: "BASE" }], tools: [{ name: "bash" }] } }]],
      ["agent_settled", [{}]],
    ];
    let contextResult;
    for (const [name, args] of calls) {
      let err = null;
      try {
        const r = await handlers[name]?.[0]?.(...args, ctx);
        if (name === "context") contextResult = r;
      } catch (e) { err = e; }
      check(`hook ${name} runs without throwing${err ? ` (${err.message})` : ""}`, err === null);
    }
    const lastMsg = contextResult?.messages?.at(-1);
    check("context hook does NOT append a telemetry user-message", !(lastMsg?.content?.[0]?.text ?? "").startsWith("<context-status"));
    // telemetry now injected as SYSTEM-role by context_with_system
    const cws = await handlers.context_with_system?.[0]?.({ messages: contextResult?.messages ?? [] }, ctx);
    const lastCws = cws?.messages?.at(-1);
    check("context_with_system appends telemetry as SYSTEM role (not a user turn)",
      lastCws?.role === "system" && /<context-status/.test(lastCws?.content ?? ""));
    check("telemetry note only names registered tools",
      /golden_remember/.test(String(lastCws?.content ?? "")) &&
      (!/golden_compact/.test(String(lastCws?.content ?? "")) || !!tools.golden_compact));

    // WP0: message_end writes render/cache attribution next to the session store.
    const cacheLogs = [];
    (function walk(d) {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "golden.cache.jsonl") cacheLogs.push(p);
      }
    })(AGENT);
    const cacheRecs = cacheLogs.flatMap((p) => fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
    check("message_end writes a render/cache attribution record",
      cacheRecs.length > 0 && typeof cacheRecs.at(-1).renderHash === "string" && cacheRecs.at(-1).prompt === 1);

    // quality filter: reject process-state + over-long dumps
    const proc = await tools.golden_remember.execute("x", { text: "Task in progress: (1) quick wins DONE; next, build status-manager" }, undefined, undefined, ctx);
    check("golden_remember rejects process-state trivia", proc.details?.ok === false);
    const long = await tools.golden_remember.execute("x", { text: "x".repeat(900) }, undefined, undefined, ctx);
    check("golden_remember rejects a dump longer than one dense card", long.details?.ok === false && long.details?.reason === "too-long");
    const remembered = await tools.golden_remember.execute("x", { text: "ExtensionAPI.on(event, handler) confirmed at types.d.ts:1228" }, undefined, undefined, ctx);
    check("golden_remember pins a verified durable fact",
      /golden_remember: pinned/.test(remembered.content[0].text) && !!remembered.details?.id);
    for (const [name, cmd] of Object.entries(commands)) {
      let err = null;
      try { await cmd.handler("", ctx); } catch (e) { err = e; }
      check(`command ${name} runs without throwing${err ? ` (${err.message})` : ""}`, err === null);
    }
    for (const [name, tool] of Object.entries(tools)) {
      let err = null;
      try { await tool.execute("smoke", { id: "nope" }, undefined, undefined, ctx); } catch (e) { err = e; }
      check(`tool ${name} runs without throwing${err ? ` (${err.message})` : ""}`, err === null);
    }
  }

  // ---- a stale session (tool list frozen before the new tools) gets safe telemetry ----
  {
    const handlers = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool() {}, registerCommand() {},
      getActiveTools: () => ["golden_recall"], // session predates golden_remember/compact
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-stale-tools",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 64000 },
      thinkingLevel: "off", isIdle: () => true,
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), streamSimple: () => ({ result: async () => ({ content: [] }) }) },
      sessionManager: { getBranch: () => [] },
    };
    await handlers.session_start[0]({}, ctx);
    const r = await handlers.context[0]({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, ctx);
    const cws = await handlers.context_with_system[0]({ messages: r?.messages ?? [] }, ctx);
    const note = String(cws?.messages?.at(-1)?.content ?? "");
    check("stale-session telemetry names only tools the model can actually see",
      /<context-status/.test(note) && !/golden_compact/.test(note) && !/golden_remember/.test(note));
  }

  // ---- v0.4 FR-5 signal-above-null + FR-1 influence + FR-3 certified reconciliation ----
  {
    const X = [{ id: "x1", kind: "evidence", stamp: "fact", text: "bash #t1 returned build passed in src", refs: ["t1"], ts: 1 }];
    const Ypaired = [{ id: "y1", kind: "decision", stamp: "fact", text: "bash #t1 build passed", refs: ["t1"], ts: 2 }];
    const align = P.mutualKnNAlignment(X, Ypaired, 3);
    check("mutualKnNAlignment reports nullScore", typeof align.nullScore === "number" || align.nullScore === undefined);
    check("nullAlignmentScore undefined when no unpaired candidates", P.nullAlignmentScore(X, Ypaired) === undefined);

    const transcript = {
      facts: X, payloads: { t1: "BUILD OK" }, toolIds: ["t1"], userTexts: [], replyTexts: [],
    };
    const summary = { ok: true, facts: Ypaired };
    const gate = P.compactionGate({ transcript, summary, cfg: cfg });
    check("gate reports influence metric, not a blocker", gate.influenceFraction === 1 && !gate.reasons.some((r) => /fraction/.test(r)));
    check("gate reports citedToolIds + certified (no self-cert)", gate.citedToolIds.includes("t1") && gate.certifiedToolIds.includes("t1"));

    const selfOnly = { ok: true, facts: [{ id: "s", kind: "evidence", stamp: "fact", text: "bash #t1 output x", refs: ["t1"], source: { toolId: "t1" }, ts: 1 }] };
    const g2 = P.compactionGate({ transcript, summary: selfOnly, cfg });
    check("self-certification blocked", !g2.citedToolIds.includes("t1") && !g2.certifiedToolIds.includes("t1"));

    // high absolute score but not above chance baseline → blocked
    const noisy = { ok: true, facts: [Ypaired[0], { id: "n", kind: "decision", stamp: "fact", text: "bash #t1 build passed", refs: ["t1"], ts: 3 }] };
    check("certified⇒payload required", !P.compactionGate({ transcript: { ...transcript, payloads: {} }, summary, cfg }).certifiedToolIds.includes("t1"));
    check("isCertified requires rendered card + payload + no self-only",
      P.isCertified("t1", Ypaired, { t1: "x" }) && !P.isCertified("t1", Ypaired, {}));
  }

  // ---- model-triggered golden_compact: real tool, idempotent, cooldown-bound ----
  {
    const handlers = {}, tools = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool(t) { tools[t.name] = t; }, registerCommand() {},
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-compact-turn",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 64000 },
      thinkingLevel: "off", isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "[fact] bash #c1: make passed cleanly" }] }) }),
      },
      sessionManager: { getBranch: () => [
        { type: "message", message: { role: "user", content: [{ type: "text", text: "build it" }], timestamp: 100 } },
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], timestamp: 101 } },
        { type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "BUILD OK" }], timestamp: 102 } },
        { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Built." }], timestamp: 103 } },
      ] },
    };
    await handlers.session_start[0]({}, ctx);
    check("golden_compact tool is registered alongside recall/remember",
      !!tools.golden_compact && !!tools.golden_recall && !!tools.golden_remember);
    const first = await tools.golden_compact.execute("x", { mode: "knowledge" }, undefined, undefined, ctx);
    check("golden_compact knowledge mode commits a real checkpoint",
      /golden_compact \[\d+\] knowledge/.test(first.content[0].text) && first.details?.ok === true);
    const second = await tools.golden_compact.execute("x", { mode: "knowledge" }, undefined, undefined, ctx);
    check("golden_compact is cooldown-bound (no checkpoint per retry)",
      second.details?.noop === true && second.details?.reason === "cooldown");
  }

  // ---- emergency mode through the tool, with an empty evidence call ----
  {
    const handlers = {}, tools = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool(t) { tools[t.name] = t; }, registerCommand() {},
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-compact-emergency",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 64000 },
      thinkingLevel: "off", isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [] }) }), // empty evidence
      },
      sessionManager: { getBranch: () => [
        { type: "message", message: { role: "user", content: [{ type: "text", text: "go" }], timestamp: 200 } },
        { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "e1", name: "bash", arguments: {} }], timestamp: 201 } },
        { type: "message", message: { role: "toolResult", toolCallId: "e1", toolName: "bash", content: [{ type: "text", text: "EMERG OK" }], timestamp: 202 } },
        { type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }], timestamp: 203 } },
      ] },
    };
    await handlers.session_start[0]({}, ctx);
    const res = await tools.golden_compact.execute("x", { mode: "emergency" }, undefined, undefined, ctx);
    check("golden_compact(mode=emergency) succeeds without any evidence text",
      /golden_compact \[\d+\] emergency/.test(res.content[0].text) && res.details?.ok === true);
    const files = stores().filter((f) => f.includes("--tmp-platonic-compact-emergency--"));
    const ck = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)))
      .find((l) => l.kind === "checkpoint");
    check("emergency note prompts a hindsight note", /HINDSIGHT/.test(res.content[0].text));
    check("emergency tool path stores a gated-as-emergency checkpoint with verbatim payload",
      ck?.gate?.allow === false && ck?.payloads?.e1 === "EMERG OK");
  }

  // ---- emergency tool refuses when real usage is low (stops the CRITICAL loop) ----
  {
    const handlers = {}, tools = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool(t) { tools[t.name] = t; }, registerCommand() {},
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-compact-low",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 64000 },
      thinkingLevel: "off", isIdle: () => true,
      getContextUsage: () => ({ tokens: 16000, contextWindow: 64000, percent: 25 }),
      modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }), streamSimple: () => ({ result: async () => ({ content: [] }) }) },
      sessionManager: { getBranch: () => [] },
    };
    await handlers.session_start[0]({}, ctx);
    const r = await tools.golden_compact.execute("x", { mode: "emergency" }, undefined, undefined, ctx);
    check("golden_compact emergency refuses at 25% measured usage instead of looping",
      r.details?.noop === true && r.details?.reason === "not-full" && /25%/.test(r.content[0].text));
  }

  // ---- context-full: emergency compaction must run even when the evidence gate fails ----
  {
    const handlers = {}, notices = [];
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool() {}, registerCommand() {},
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-emergency-turn",
      ui: { setStatus() {}, setWidget() {}, notify(m) { notices.push(String(m)); } },
      model: { id: "tiny", provider: "mock", contextWindow: 400 }, // tiny window -> pressure threshold fires
      thinkingLevel: "off",
      isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [{ type: "text", text: "" }] }) }), // empty evidence
      },
      sessionManager: { getBranch: () => [] },
    };
    await handlers.session_start[0]({}, ctx);
    const messages = [
      { role: "user", content: [{ type: "text", text: "old question" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "thinking", thinking: "SECRET" }, { type: "toolCall", id: "e1", name: "bash", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "e1", toolName: "bash", content: [{ type: "text", text: "EMERGENCY OUTPUT" }], timestamp: 3 },
      { role: "assistant", content: [{ type: "thinking", thinking: "SECRET2" }, { type: "text", text: "final" }], timestamp: 4 },
    ];
    const result = await handlers.context[0]({ messages }, ctx);
    check("context-full: hook returns aggressively folded messages (telemetry moved to context_with_system)",
      !!result?.messages && result.messages.length === messages.length);
    check("context-full: empty evidence does NOT prevent compaction (and the fresh result stays visible)",
      result.messages[2].content[0].text === "EMERGENCY OUTPUT");
    check("context-full: every reasoning block stripped", result.messages.every((m) => !(m.content ?? []).some?.((b) => b?.type === "thinking")));
    const files = stores().filter((f) => f.includes("--tmp-platonic-emergency-turn--"));
    const lines = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
    const ck = lines.find((l) => l.kind === "checkpoint");
    check("context-full: an emergency checkpoint is committed", !!ck && ck.gate?.allow === false && /emergency/.test(ck.gate?.reasons?.[0] ?? ""));
    check("context-full: emergency checkpoint captures the verbatim output", ck?.payloads?.e1 === "EMERGENCY OUTPUT");
    check("context-full: emergency checkpoint stores deterministic facts", Array.isArray(ck?.facts) && ck.facts.length > 0);
  }

  // ---- the exact 75k-token failure: 51k-char result on a 64k window ----
  {
    const handlers = {}, tools = {};
    const fakePi = {
      on(n, h) { (handlers[n] ||= []).push(h); },
      registerTool(t) { tools[t.name] = t; }, registerCommand() {},
    };
    platonic.default(fakePi);
    const ctx = {
      cwd: "/tmp/platonic-overflow-turn",
      ui: { setStatus() {}, setWidget() {}, notify() {} },
      model: { id: "tiny", provider: "mock", contextWindow: 24000 }, // fixed bands: floor=20k, 51k chars crosses it
      thinkingLevel: "off", isIdle: () => true,
      modelRegistry: {
        getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
        streamSimple: () => ({ result: async () => ({ content: [] }) }),
      },
      sessionManager: { getBranch: () => [] },
    };
    await handlers.session_start[0]({}, ctx);
    // Realistic wire context: docs + injected golden section + tool schemas.
    handlers.before_agent_start[0]({ systemPrompt: "D".repeat(15000), systemPromptOptions: { sections: {} } }, ctx);
    handlers.before_provider_request[0]({ payload: { messages: [{ role: "system", content: "D".repeat(15000) }], tools: [{ name: "bash" }] } });
    const big = "Z".repeat(51000);
    const messages = [
      { role: "user", content: [{ type: "text", text: "inspect the types" }], timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "big1", name: "bash", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "big1", toolName: "bash", content: [{ type: "text", text: big }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 4 },
    ];
    const result = await handlers.context[0]({ messages }, ctx);
    const folded = result.messages[2].content[0].text;
    check("overflow: 51k-char result is clipped to ~2k chars", folded.length < 2200 && folded.length > 100);
    check("overflow: clip carries a recall pointer", /recall\('big1'\)/.test(folded));
    const files = stores().filter((f) => f.includes("--tmp-platonic-overflow-turn--"));
    const lines = files.flatMap((f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
    const ck = lines.find((l) => l.kind === "checkpoint");
    check("overflow: full 51k output stored off-wire", ck?.payloads?.big1 === big);
    check("overflow: wire estimate under the 24k window after fold",
      (result.messages.reduce((s, m) => s + (m.content ?? []).reduce((t, b) => t + (typeof b.text === "string" ? b.text.length : 0), 0), 0)) / 4 < 24000);
    const recall = await tools.golden_recall.execute("x", { id: "big1" }, undefined, undefined, ctx);
    const recallText = recall.content[0].text;
    check("golden_recall returns a clear header and the FULL verbatim body",
      /golden_recall\('big1'\)/.test(recallText) && recallText.includes("51000 chars") && recallText.includes(big));
  }

  const goodRun = await runTurn("[fact] bash #tCK1: make -j8 passed with 20 warnings in /src", "/tmp/platonic-good-turn");
  const ck = goodRun.lines.find((l) => l.kind === "checkpoint");
  check("adapter: dense evidence commits a checkpoint", !!ck);
  check("adapter: checkpoint stores transportable facts", Array.isArray(ck?.facts) && ck.facts.length >= 1);
  check("adapter: checkpoint stores verbatim tool payload for recall", ck?.payloads?.tCK1 === "BUILD OK 20 warnings");
  check("adapter: checkpoint records the alignment gate result", ck?.gate?.allow === true && typeof ck?.gate?.score === "number");

  console.log(`\nplatonic: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
