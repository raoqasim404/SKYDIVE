import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/skills/fileSkills.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", compiled)(mod, mod.exports);
const { isBlockedSystemPath, resolveFileAction } = mod.exports;

test("file skill validation blocks protected roots and requires explicit delete confirmation", () => {
  assert.equal(isBlockedSystemPath("C:\\Windows\\System32\\drivers\\etc\\hosts"), true);
  assert.equal(isBlockedSystemPath("C:\\Users\\Public\\notes.txt"), false);
  assert.equal(resolveFileAction({ action: "delete", path: "C:\\Users\\Public\\notes.txt" }).status, "failed");
  assert.equal(resolveFileAction({ action: "delete", path: "C:\\Windows\\x", confirmed: true }).status, "failed");
  assert.equal(resolveFileAction({ action: "find" }, 2).status, "ambiguous");
});

test("temporary fixture preserves Unicode paths and detects duplicate names", async () => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "skydive-files-"));
  try {
    const urdu = path.join(dir, "رپورٹ.txt");
    await fs.promises.writeFile(urdu, "fixture");
    await fs.promises.mkdir(path.join(dir, "a"));
    await fs.promises.mkdir(path.join(dir, "b"));
    await fs.promises.writeFile(path.join(dir, "a", "duplicate.txt"), "a");
    await fs.promises.writeFile(path.join(dir, "b", "duplicate.txt"), "b");
    assert.equal(await fs.promises.readFile(urdu, "utf8"), "fixture");
    const found = [];
    for (const sub of ["a", "b"]) found.push(path.join(dir, sub, "duplicate.txt"));
    assert.equal(resolveFileAction({ action: "find", name: "duplicate.txt" }, found.length).status, "ambiguous");
  } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
});
