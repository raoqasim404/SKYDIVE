import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/tools.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));

test("Gemini Live has no zoom tool without crop delivery; OpenAI Realtime has no screenshot claims and ui_act is primary", () => {
  const gemini = mod.exports.getGeminiLiveToolsForMode("act");
  const openai = mod.exports.getOpenAiRealtimeToolsForMode("act");
  assert.equal(gemini.some((tool) => tool.name === "zoom_inspect"), false);
  assert.ok(gemini.some((tool) => tool.name === "ui_act"));
  const webAct = gemini.find((tool) => tool.name === "web_act");
  assert.ok(webAct, "Gemini Live exposes unified extension DOM web_act");
  assert.deepEqual(webAct.parameters.properties.action.enum, ["navigate", "click", "type", "select", "upload", "download", "scroll", "read", "switch_tab", "new_tab"]);
  const loopSource = fs.readFileSync(path.join(root, "src/agent/loop.ts"), "utf8");
  const webCase = loopSource.slice(loopSource.indexOf('case "web_act": {'), loopSource.indexOf('case "browser_inspect": {'));
  assert.match(webCase, /cdpProbe\(\)/);
  assert.match(webCase, /Ambiguous web element/);
  assert.match(webCase, /cdpType\(element\.index, String\(a\.text\), false, true/);
  for (const required of ["observe", "scroll", "wait", "focus_window", "window_control", "launch_app", "open_url"]) {
    assert.ok(gemini.some((tool) => tool.name === required), `Gemini Live should expose ${required}`);
  }
  const actPrompt = mod.exports.buildSystemPrompt("act");
  assert.match(actPrompt, /GENERAL TASK LOOP/);
  assert.match(actPrompt, /unsaved-changes prompt/);
  assert.match(actPrompt, /volume_up\/down/);
  assert.match(loopSource, /for \(let attempt = 0; attempt < 12; attempt\+\+\)/);
  assert.doesNotMatch(loopSource, /await sleepMs\(320\);\s*let text/);
  assert.match(fs.readFileSync(path.join(root, "src/agent/loop.ts"), "utf8"), /Math\.min\(config\.maxStepsPerTurn, 20\)/);
  assert.match(mod.exports.buildSystemPrompt("act"), /PRIMARY desktop interaction: use ui_act/);
  for (const unsupported of ["zoom_inspect", "observe", "observe_window"]) {
    assert.equal(openai.some((tool) => tool.name === unsupported), false, `OpenAI Realtime must omit ${unsupported}`);
  }
  assert.equal(mod.exports.getToolsForMode("act").some((tool) => tool.name === "zoom_inspect"), true, "text path still delivers crop image with its tool result");
});
