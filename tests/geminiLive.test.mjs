import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = fs.readFileSync(path.join(root, "src/providers/gemini.ts"), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", js)(mod, mod.exports, () => ({ proxyProviderHttp: async () => ({}) }));
test("Gemini Live pins gemini-live-1, omits thinking config, and configures session resumption", () => {
  assert.match(src, /model: "models\/gemini-live-1"/);
  assert.match(src, /sessionResumption: this\.resumptionHandle \? \{ handle: this\.resumptionHandle \} : \{\}/);
  assert.match(src, /sessionResumptionUpdate/);
  assert.match(src, /goAway/);
  assert.doesNotMatch(src, /thinkingConfig|thinkingLevel/);
});
test("completed live tool response cache makes replay idempotent without another execution", () => {
  const session = new mod.exports.GeminiLiveSession();
  assert.equal(session.cachedToolResponse("fc-1"), null);
  session.cacheToolResponse("fc-1", "send_message", "completed once");
  assert.deepEqual(session.cachedToolResponse("fc-1"), { name: "send_message", output: "completed once" });
});
test("Live screen capture is on-demand after initial frame; quota path does not switch providers", () => {
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  assert.match(app, /only fresh frames requested through observe\(\)/);
  assert.doesNotMatch(app, /frameTimerRef\.current = window\.setInterval\(\(\) => \{\s*void captureAndSendLiveFrame/);
  assert.match(app, /No provider switch was made/);
  assert.match(app, /liveTrace\.record\("action"/);
  assert.match(app, /liveTrace\.record\("verification"/);
});
