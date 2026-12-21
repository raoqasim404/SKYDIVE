import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/skills/router.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));
const { ToolRouter, validateToolArguments } = mod.exports;
const schemas = [{ name: "click", description: "click", parameters: { type: "object", properties: { element_index: { type: "integer" } }, required: ["element_index"] } }];

test("invalid tool arguments are rejected before invoking the execution gate", async () => {
  let invoked = false;
  const router = new ToolRouter();
  const result = await router.dispatch({ id: "invalid", name: "click", args: { element_index: "1" } }, schemas, async () => { invoked = true; return { status: "ok", message: "ran" }; });
  assert.equal(result.status, "failed");
  assert.equal(invoked, false);
  assert.match(result.message, /Invalid type/);
  assert.match(validateToolArguments({ id: "x", name: "unknown", args: {} }, schemas), /Unknown tool/);
});

test("duplicate call id while in flight executes the guarded gate once", async () => {
  let invoked = 0;
  const router = new ToolRouter();
  let release;
  const gate = async () => { invoked++; await new Promise((resolve) => { release = resolve; }); return { status: "ok", message: "done" }; };
  const call = { id: "same", name: "click", args: { element_index: 1 } };
  const first = router.dispatch(call, schemas, gate);
  const second = router.dispatch(call, schemas, gate);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(invoked, 1);
  release();
  assert.deepEqual(await second, await first);
  await router.dispatch(call, schemas, gate);
  assert.equal(invoked, 1);
});
