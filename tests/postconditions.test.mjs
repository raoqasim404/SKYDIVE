import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/skills/postconditions.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", compiled)(mod, mod.exports);
const { verifyPostcondition } = mod.exports;

test("semantic postconditions verify only matching evidence; pixel change is not evidence", () => {
  const evidence = {
    focusedWindow: "Notepad - Notes",
    elements: [{ name: "Search", control_type: "Edit", value: "hello" }],
    url: "https://example.test/inbox",
    newItems: ["Message sent to Alex"],
  };
  assert.equal(verifyPostcondition({ type: "window_focused", window: "Notepad" }, evidence), true);
  assert.equal(verifyPostcondition({ type: "element_exists", name: "search" }, evidence), true);
  assert.equal(verifyPostcondition({ type: "element_value_equals", name: "Search", value: "hello" }, evidence), true);
  assert.equal(verifyPostcondition({ type: "element_gone", name: "Search" }, evidence), false);
  assert.equal(verifyPostcondition({ type: "url_contains", value: "/inbox" }, evidence), true);
  assert.equal(verifyPostcondition({ type: "new_item_contains", value: "sent to alex" }, evidence), true);
  assert.equal(verifyPostcondition({ type: "element_exists", name: "Absent" }, { pixelChanged: true }), false);
});
