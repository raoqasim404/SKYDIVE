import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/uiAct.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));
const { matchNamedElement, matchOcrBoxes, runUiAct } = mod.exports;
const elements = [
  { name: "Search", control_type: "Edit", index: 0, is_enabled: true },
  { name: "Search in settings", control_type: "Edit", index: 1, is_enabled: true },
  { name: "Search", control_type: "Button", index: 2, is_enabled: true },
];
const windowNotepad = [{ hwnd: 7, title: "Untitled - Notepad", exe_name: "notepad.exe" }];
const baseDeps = (overrides = {}) => ({
  listWindows: async () => windowNotepad,
  inspect: async () => ({ snapshot_id: "snap", elements }),
  click: async () => ({ message: "Invoked", invoked: true }),
  clickPhysical: async () => "Clicked physically",
  setValue: async () => {}, focusAndType: async () => {}, read: async () => null,
  verifyPostcondition: async () => false,
  now: () => 0, sleep: async () => {},
  ...overrides,
});

test("OCR text uses the same exact-first ambiguity rules and ignores low confidence", () => {
  const boxes = [
    { text: "Save", rect: { x: 10, y: 20, width: 30, height: 12 }, confidence: 0.9 },
    { text: "Save As", rect: { x: 50, y: 20, width: 40, height: 12 }, confidence: 0.8 },
    { text: "Save", rect: { x: 80, y: 20, width: 30, height: 12 }, confidence: 0.2 },
  ];
  assert.equal(matchOcrBoxes(boxes, "SAVE").kind, "exact");
  assert.equal(matchOcrBoxes(boxes, "ave").matches.length, 2);
  assert.equal(matchOcrBoxes(boxes, "missing").kind, "none");
});

test("UIA name matcher prioritizes exact case-insensitive match", () => {
  const result = matchNamedElement(elements, "sEaRcH", "Edit");
  assert.equal(result.kind, "exact");
  assert.deepEqual(result.matches.map((e) => e.index), [0]);
});

test("UIA name matcher falls back to contains and honors optional control type", () => {
  const result = matchNamedElement(elements, "settings", "edit");
  assert.equal(result.kind, "contains");
  assert.deepEqual(result.matches.map((e) => e.index), [1]);
});

test("zero matches return closest names without acting", async () => {
  let acted = false;
  const result = await runUiAct({ window: "Notepad", name: "Composs", action: "click" }, baseDeps({
    inspect: async () => ({ snapshot_id: "snap", elements: [{ ...elements[0], name: "Compose" }] }),
    click: async () => { acted = true; return { message: "clicked", invoked: true }; },
    clickPhysical: async () => { acted = true; return "clicked"; },
    now: (() => { let n = 0; return () => n += 200; })(),
  }));
  assert.equal(result.status, "failed");
  assert.ok(result.candidates.includes("Compose"));
  assert.equal(acted, false);
});

test("two contains matches return ambiguous and never act", async () => {
  let acted = false;
  const result = await runUiAct({ window: "Settings", name: "search", action: "click" }, baseDeps({
    listWindows: async () => [{ hwnd: 8, title: "Settings", exe_name: "SystemSettings.exe" }],
    inspect: async () => ({ snapshot_id: "snap", elements: [
      { name: "Search panel", control_type: "Edit", index: 0, is_enabled: true },
      { name: "Search options", control_type: "Edit", index: 1, is_enabled: true },
    ] }),
    click: async () => { acted = true; return { message: "clicked", invoked: true }; },
    clickPhysical: async () => { acted = true; return "clicked"; },
  }));
  assert.equal(result.status, "ambiguous");
  assert.equal(acted, false);
  assert.equal(result.candidates.length, 2);
});

test("verified ValuePattern type does not perform an extra click", async () => {
  let value = "";
  let physicalClicks = 0;
  const result = await runUiAct({ window: "Notepad", name: "Search", controlType: "Edit", action: "type", text: "hello" }, baseDeps({
    setValue: async (_hwnd, _index, text) => { value = text; },
    focusAndType: async () => { throw new Error("should not fallback"); },
    read: async () => value,
    clickPhysical: async () => { physicalClicks++; return "clicked"; },
  }));
  assert.equal(result.status, "ok");
  assert.equal(value, "hello");
  assert.equal(physicalClicks, 0);
});

test("a click with no effect returns unverified rather than success", async () => {
  const result = await runUiAct({
    window: "Notepad", name: "Search", controlType: "Edit", action: "click",
    postcondition: { type: "element_gone", name: "Search", control_type: "Edit" },
  }, baseDeps({
    inspect: async () => ({ snapshot_id: "snap", elements }),
    clickPhysical: async () => "Clicked physically",
    verifyPostcondition: async () => false,
  }));
  assert.equal(result.status, "unverified");
});

test("no-change Invoke falls back to one real click for safe controls, but never retries Send", async () => {
  let physicalClicks = 0;
  const result = await runUiAct({ window: "Notepad", name: "Search", controlType: "Edit", action: "click", postcondition: { type: "element_exists", name: "Search", control_type: "Edit" } }, baseDeps({
    clickPhysical: async () => { physicalClicks++; return "Clicked physically"; },
  }));
  assert.equal(result.status, "unverified");
  assert.equal(physicalClicks, 1);

  physicalClicks = 0;
  const sendResult = await runUiAct({ window: "Notepad", name: "Send", action: "click" }, baseDeps({
    inspect: async () => ({ snapshot_id: "snap", elements: [{ name: "Send", control_type: "Button", index: 0, is_enabled: true }] }),
    clickPhysical: async () => { physicalClicks++; return "Clicked physically"; },
  }));
  assert.equal(sendResult.status, "unverified");
  assert.equal(physicalClicks, 0);
});
