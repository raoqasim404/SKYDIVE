import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "src/agent/frameGuard.ts"), "utf8");
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", compiled)(mod, mod.exports, () => ({}));
const { validateCoordinateFrame } = mod.exports;
const frame = (id) => ({ id, origin_x: 100, origin_y: 200, logical_width: 1000, logical_height: 500 });

test("new streamed frame between observe and coordinate click rejects stale click", () => {
  const observed = frame("obs-1");
  const newStreamedFrame = frame("stream-2");
  const error = validateCoordinateFrame(observed.id, observed, newStreamedFrame.id);
  assert.match(error, /newer streamed frame/);
});

test("coordinate click remains tied to the exact image and geometry the model received", () => {
  const observed = frame("frame-7");
  assert.equal(validateCoordinateFrame("frame-7", observed, "frame-7"), null);
  const x = observed.origin_x + 0.25 * observed.logical_width;
  const y = observed.origin_y + 0.75 * observed.logical_height;
  assert.deepEqual([x, y], [350, 575]);
});

test("coordinate clicks without an observed frame id are rejected", () => {
  assert.match(validateCoordinateFrame(undefined, frame("frame-1")), /frame_id is required/);
});
