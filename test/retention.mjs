// SPEC-v0.4 Level A — deterministic structural retention harness (NO GPU/model).
//
// Compares evidence retention at MATCHED budgets across arms. Measures the TRANSPORT
// invariant, not answer correctness (stated distinction in output).
//
//   node test/retention.mjs                 # self-test on a synthetic fixture
//   PI_REPLAY_FIXTURE=<glob> node test/retention.mjs   # recorded pi exports (HTML base64 + JSONL)
//
// Output: deterministic JSON + Markdown table in bench/RESULTS-retention.md + bench/retention.json.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { resolvePiDir } = await import("./_pi-dir.mjs");
const PI_DIR = resolvePiDir();
const jiti = require(join(PI_DIR, "node_modules/jiti"))(join(__dirname, "run.mjs"), {
  interopDefault: true, cache: false,
  alias: { "@earendil-works/pi-coding-agent": join(__dirname, "_pi-stub.mjs"), typebox: join(PI_DIR, "node_modules/typebox/build/index.mjs") },
});
const P = jiti(join(__dirname, "..", "platonic-core.ts"));
const G = jiti(join(__dirname, "..", "golden-core.ts"));

const BUDGETS = [256, 512, 1024, 2048]; // rendered-section token caps (SwaT matched-U applied to text)
const ARMS = ["no-compaction", "legacy", "platonic", "platonic+eviction"];
const cfg = P.parsePlatonicConfig({});

// ---- fixture loading: pi base64-in-HTML exports AND raw JSONL session files ----
function parseSessionText(raw) {
  const t = raw.trim();
  // base64-in-HTML pi export
  const m = /<script id="session-data" type="application\/json">(.*?)<\/script>/s.exec(raw);
  if (m) {
    try { return JSON.parse(Buffer.from(m[1].trim(), "base64").toString("utf8")); } catch { /* not base64 */ }
  }
  // JSONL session file
  if (t.startsWith("{") && !t.startsWith("{\"header\"")) {
    const lines = t.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return { header: lines[0], entries: lines.slice(1) };
  }
  try { return JSON.parse(t); } catch { return { entries: [] }; }
}

function messagesOf(session) {
  const entries = session?.entries ?? session?.messages ?? [];
  return entries
    .filter((e) => (e?.type === "message" || e?.role) && (e?.message || e?.role))
    .map((e) => e.message ?? e);
}

function glob(pattern) {
  // minimal glob: support trailing /** and * in last segment; expand a literal file.
  if (existsSync(pattern) && !pattern.includes("*")) return [pattern];
  const dir = pattern.includes("*") ? pattern.slice(0, pattern.indexOf("*")).replace(/\/$/, "") || "." : dirname(pattern);
  const want = pattern.endsWith(".html") ? ".html" : pattern.endsWith(".jsonl") ? ".jsonl" : null;
  const out = [];
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (!pattern.includes("**")) continue; walk(p); }
      else if ((!want || e.name.endsWith(want)) && !e.name.startsWith(".")) out.push(p);
    }
  };
  walk(dir.startsWith("~") ? join(homedir(), dir.slice(1)) : dir);
  return out.sort();
}

// ---- per-fixture measurement ----
function extract(messages) {
  // light, deterministic extraction of "needed evidence" + tool ids.
  const toolIds = [];
  for (const m of messages) {
    if (m.role === "toolResult" && m.toolCallId) toolIds.push(m.toolCallId);
  }
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const lastUserText = typeof lastUser?.content === "string"
    ? lastUser.content
    : (lastUser?.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join(" ");
  return { toolIds, lastUserText };
}

function synthFacts(messages) {
  return P.extractTranscriptFacts(messages, 0).facts;
}

function renderCapped(facts, budgetTokens) {
  // cap rendered section at ~4 chars/token, dropping oldest (retention measures the rest)
  const maxChars = budgetTokens * 4;
  let out = facts.map((f) => `- ${f.id} [${f.kind}] ${f.text}`).join("\n");
  if (out.length <= maxChars) return out;
  // drop oldest lines until under cap (mirrors renderPlatonic digest idea; refs in dropped cards lose render coverage)
  const lines = out.split("\n");
  let drop = 0;
  while (lines.slice(drop).join("\n").length > maxChars && drop < lines.length - 1) drop += 1;
  return lines.slice(drop).join("\n");
}

function measure(messages, arm, budgetTokens, neededToolIds) {
  const { facts, payloads } = P.extractTranscriptFacts(messages, 0);
  let keptFacts = facts;
  let rendered = "";
  let tailVerbatim = new Set();

  if (arm === "no-compaction") {
    rendered = renderCapped(facts, budgetTokens);
    // everything still verbatim in the raw tail
    for (const id of neededToolIds) tailVerbatim.add(id);
  } else if (arm === "legacy") {
    // legacy: no off-wire payload store; rendered text only; covered purge can't keep outputs recallable
    const renderedFacts = facts.filter((f) => f.kind !== "evidence"); // legacy folds outputs
    rendered = renderCapped(renderedFacts, budgetTokens);
  } else {
    // platonic: facts + off-wire payload index; recallable
    keptFacts = arm === "platonic+eviction"
      ? [...facts].sort((a, b) => (a.kind === "chatter" ? 1 : 0) - (b.kind === "chatter" ? 1 : 0)).slice(0, Math.max(1, Math.floor(facts.length * 0.8)))
      : facts;
    rendered = renderCapped(keptFacts, budgetTokens);
  }

  const hasPayload = (id) => !!payloads[id];
  let recovered = 0;
  const detail = [];
  for (const id of neededToolIds) {
    const inRenderedCard = rendered.includes(id + " returned") || rendered.includes("#" + id + " returned") || rendered.includes(id + " returned:"); // an evidence card carrying this output
    const recallable = (arm === "no-compaction" || arm.startsWith("platonic")) && hasPayload(id); // off-wire payload
    const verbatim = arm === "no-compaction" || tailVerbatim.has(id); // still verbatim in raw tail
    const ok = inRenderedCard || recallable || verbatim;
    if (ok) recovered += 1;
    detail.push({ id, inRenderedCard, recallable, verbatim });
  }
  const retention = neededToolIds.length ? recovered / neededToolIds.length : 1;
  return { retention, recovered, needed: neededToolIds.length, renderedChars: rendered.length, detail };
}

// synthetic fixture for the harness self-test (no session data shipped).
function syntheticFixture() {
  const messages = [
    { role: "user", content: [{ type: "text", text: "build and check types" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "bash", arguments: {} }], timestamp: 2 },
    { role: "toolResult", toolCallId: "t1", toolName: "bash", content: [{ type: "text", text: "BUILD OK" }], timestamp: 3 },
    { role: "assistant", content: [{ type: "toolCall", id: "t2", name: "bash", arguments: {} }], timestamp: 4 },
    { role: "toolResult", toolCallId: "t2", toolName: "bash", content: [{ type: "text", text: "TSC OK" }], timestamp: 5 },
    { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "type check and smoke test passed" }], timestamp: 6 },
  ];
  return { header: { id: "synthetic" }, entries: messages.map((m) => ({ type: "message", message: m })) };
}

const fixturesArg = process.env.PI_REPLAY_FIXTURE;
let fixtures;
if (fixturesArg) {
  fixtures = glob(fixturesArg).map((p) => ({ name: p, session: parseSessionText(readFileSync(p, "utf8")) })).filter((f) => messagesOf(f.session).length);
} else {
  fixtures = [{ name: "synthetic", session: syntheticFixture() }];
}

const rows = [];
for (const fx of fixtures) {
  const messages = messagesOf(fx.session);
  const { toolIds, lastUserText } = extract(messages);
  // needed evidence: tool ids cited in the final answer (deterministic heuristic; fuzzy, stated).
  const lastText = [...messages].reverse().map((m) => typeof m.content === "string" ? m.content : (m.content ?? []).filter((b) => b?.type === "text").map((b) => b.text).join(" ")).find(Boolean) ?? "";
  const needed = toolIds.filter((id) => lastText.includes(id.slice(0, 8)) || lastText.includes(id));
  const neededToolIds = needed.length ? needed : toolIds; // fall back to all covered tool ids
  for (const arm of ARMS) {
    for (const budgetTokens of BUDGETS) {
      const m = measure(messages, arm, budgetTokens, neededToolIds);
      rows.push({ fixture: fx.name, arm, budgetTokens, retention: +m.retention.toFixed(4), recovered: m.recovered, needed: m.needed, renderedChars: m.renderedChars, lastUser: lastUserText.slice(0, 60) });
    }
  }
}

// ---- acceptance checks ----
const failures = [];
function retentionOf(arm, budget) {
  const r = rows.filter((x) => x.arm === arm && x.budgetTokens === budget);
  return r.length ? r.reduce((s, x) => s + x.retention, 0) / r.length : 0;
}
for (const budget of BUDGETS) {
  const ev = retentionOf("platonic+eviction", budget), pl = retentionOf("platonic", budget), lg = retentionOf("legacy", budget);
  if (!(ev >= pl - 1e-9 && pl >= lg - 1e-9)) failures.push(`budget ${budget}: ${ev.toFixed(3)} !>= ${pl.toFixed(3)} !>= ${lg.toFixed(3)}`);
}

const result = { generatedAt: "1970-01-01T00:00:00Z", note: "Level A: transport invariant, not answer correctness.", fixtures: fixtures.length, budgets: BUDGETS, arms: ARMS, rows, acceptance: { pass: failures.length === 0, failures } };

mkdirSync(join(__dirname, "..", "bench"), { recursive: true });
writeFileSync(join(__dirname, "..", "bench", "retention.json"), JSON.stringify(result, null, 2));

let md = `# Retention harness (Level A) — deterministic structural retention\n\n`;
md += `Generated by \`test/retention.mjs\`. **Transport invariant, not answer correctness.** No GPU/model.\n\n`;
md += `Fixtures: ${fixtures.length}. Budgets (rendered-section tokens): ${BUDGETS.join("/")}. Arms: ${ARMS.join(", ")}.\n\n`;
md += `| arm | ${BUDGETS.join(" | ")} |\n|---|${BUDGETS.map(() => "---").join("|")}|\n`;
for (const arm of ARMS) md += `| ${arm} | ${BUDGETS.map((b) => retentionOf(arm, b).toFixed(3)).join(" | ")} |\n`;
md += `\n**Acceptance:** ${failures.length === 0 ? "PASS" : "FAIL — " + failures.join("; ")}\n`;
md += `\n_Needed-evidence ground truth is inferred from the final answer's tool-id citations; the heuristic is deterministic but fuzzy._\n`;
writeFileSync(join(__dirname, "..", "bench", "RESULTS-retention.md"), md);

console.log(md);
console.log(`wrote bench/retention.json + bench/RESULTS-retention.md`);
console.log(`acceptance: ${failures.length === 0 ? "PASS" : "FAIL"}`);
if (failures.length) { console.error(failures.join("\n")); process.exitCode = 1; }
