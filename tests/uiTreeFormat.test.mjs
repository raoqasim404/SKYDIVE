import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/uiTreeFormat.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));
const rect = { x: 0, y: 0, width: 100, height: 24 };
const element = (index, control_type, name) => ({ index, control_type, name, value: null, automation_id: null, rect, rel_x: 0, rel_y: 0, is_enabled: true, is_focused: false, actions: [] });

test("small UI-tree text cap preserves search and compose inputs and reports truncation", () => {
  const elements = Array.from({ length: 200 }, (_, index) => element(index, "Button", `Unrelated control ${index}`));
  elements.push(element(200, "Edit", "Search contacts"), element(201, "Edit", "Compose message"));
  const formatted_tree = elements.map((item) => `[${item.index}] ${item.name}`).join("\n");
  const tree = { elements, formatted_tree, truncated: true };
  const frame = { logical_width: 1000, logical_height: 700, origin_x: 0, origin_y: 0 };
  const result = mod.exports.formatNormalizedUiTree(tree, frame, 2800);
  assert.match(result, /Search contacts/);
  assert.match(result, /Compose message/);
  assert.match(result, /inspection truncated/);
  assert.ok(result.length <= 2800);
});
