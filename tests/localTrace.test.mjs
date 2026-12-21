import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = path.join(root, "src/trace/localTrace.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const writes = [];
const moduleObject = { exports: {} };
const customRequire = (specifier) => {
  if (specifier === "../bridge/tauriOverfly") {
    return { appendLocalTrace: async (events) => writes.push(events) };
  }
  throw new Error(`Unexpected import ${specifier}`);
};
new Function("module", "exports", "require", outputText)(moduleObject, moduleObject.exports, customRequire);
const { LocalCommandTrace } = moduleObject.exports;

test("local command trace batches privacy-safe JSONL events with under 5ms synchronous overhead", async () => {
  writes.length = 0;
  const trace = new LocalCommandTrace("123e4567-e89b-12d3-a456-426614174000");
  const started = performance.now();
  trace.record("speech_end", { outcome: "transcript_boundary_proxy" });
  trace.record("tool_call_received", { tool: "click_element", outcome: "received" });
  trace.record("safety_done", { tool: "click_element", outcome: "allowed", durationMs: 1 });
  trace.record("ui_inspect", { tool: "click_element", outcome: "complete", elementCount: 3, nodesVisited: 8, truncated: false });
  trace.record("action", { tool: "click_element", outcome: "success", durationMs: 2 });
  trace.record("verification", { tool: "click_element", outcome: "confirmed", durationMs: 1 });
  trace.record("reply_audio_start", { outcome: "started" });
  const synchronousMs = performance.now() - started;

  assert.equal(trace.eventCount, 7);
  assert.ok(synchronousMs < 5, `in-memory recording took ${synchronousMs.toFixed(3)} ms`);
  assert.ok(trace.synchronousRecordingOverheadMs < 5);
  await trace.flush();
  await trace.flush();
  assert.equal(writes.length, 1, "flush persists one batch exactly once");
  assert.equal(writes[0].length, 7);
  assert.deepEqual(writes[0][3].nodes_visited, 8);
  assert.deepEqual(writes[0][3].truncated, false);
  for (const event of writes[0]) {
    assert.deepEqual(Object.keys(event).filter((key) => ["text", "transcript", "key", "screenshot"].includes(key)), []);
    assert.equal(event.command_id, "123e4567-e89b-12d3-a456-426614174000");
  }
});
