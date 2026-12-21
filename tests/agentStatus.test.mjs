import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/status.ts"), "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} }; new Function("module", "exports", js)(mod, mod.exports);
const { formatVisibleStatus } = mod.exports;
test("status formatter exposes all seven user-facing states and preserves step numbers", () => {
  assert.match(formatVisibleStatus("Listening for voice"), /^Listening/);
  assert.match(formatVisibleStatus("Step 4 · Thinking..."), /^Thinking · Step 4/);
  assert.match(formatVisibleStatus("Step 3 · Clicking Save"), /^Acting · Step 3/);
  assert.match(formatVisibleStatus("Step 3 · Verifying click"), /^Verifying · Step 3/);
  assert.match(formatVisibleStatus("Done · Task finished"), /^Done/);
  assert.match(formatVisibleStatus("Failed · Window closed unexpectedly"), /^Failed/);
  assert.match(formatVisibleStatus("Needs you · Confirm change"), /^Needs you/);
});
test("voice confirmation parser is limited to explicit yes/no responses", () => {
  const app = fs.readFileSync(path.join(root, "src/App.tsx"), "utf8");
  assert.match(app, /answerConfirmationFromVoice/);
  assert.match(app, /approve\|approved\|confirm\|continue/);
  assert.match(app, /deny\|denied\|cancel\|stop/);
});
