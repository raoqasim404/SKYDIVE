import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/snapshotElement.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));
const { parseSnapshotElementId, findFreshSemanticMatch } = mod.exports;
const makeTree = (snapshot_id, names) => ({ snapshot_id, elements: names.map(([name, control_type = "Button"], index) => ({ index, name, control_type, is_enabled: true })) });

test("rejects element IDs minted by an older snapshot", () => {
  const oldTree = makeTree("s1", [["Search", "Edit"]]);
  const freshTree = makeTree("s2", [["Compose", "Edit"], ["Search", "Edit"]]);
  assert.equal(parseSnapshotElementId("s1:0", freshTree), null);
  assert.equal(parseSnapshotElementId("0", freshTree), null);
  assert.equal(parseSnapshotElementId("s2:1", freshTree).element.name, "Search");
  assert.equal(parseSnapshotElementId("s2:99", freshTree), null);
  assert.ok(parseSnapshotElementId("s1:0", oldTree));
});

test("reordered element is re-found by unique semantic name and type in 50/50 trials", () => {
  for (let trial = 0; trial < 50; trial++) {
    const old = makeTree(`before${trial}`, [["Search", "Edit"], ["Compose", "Edit"], ["Send", "Button"]]);
    const sourceRef = parseSnapshotElementId(`${old.snapshot_id}:0`, old);
    const order = trial % 2
      ? [["Send", "Button"], ["Compose", "Edit"], ["Search", "Edit"]]
      : [["Compose", "Edit"], ["Search", "Edit"], ["Send", "Button"]];
    const refreshed = makeTree(`after${trial}`, order);
    const match = findFreshSemanticMatch(sourceRef.element.name, sourceRef.element.control_type, refreshed.elements);
    assert.ok(match, `trial ${trial} should find the same Search control`);
    assert.equal(match.name, "Search");
    assert.equal(match.control_type, "Edit");
    assert.equal(match.index, order.findIndex(([name]) => name === "Search"));
  }
});

test("ambiguous, disabled, or missing semantic matches fail closed", () => {
  assert.equal(findFreshSemanticMatch("Search", "Edit", [
    { name: "Search", control_type: "Edit", is_enabled: true },
    { name: "Search", control_type: "Edit", is_enabled: true },
  ]), null);
  assert.equal(findFreshSemanticMatch("Search", "Edit", [{ name: "Search", control_type: "Edit", is_enabled: false }]), null);
  assert.equal(findFreshSemanticMatch("Search", "Edit", []), null);
});
