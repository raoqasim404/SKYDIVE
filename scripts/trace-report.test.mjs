import assert from "node:assert/strict";
import test from "node:test";
import { buildTraceReport, parseTraceJsonl } from "./trace-report.mjs";

test("trace report computes p50/p95 stage latency and per-tool success rate", () => {
  const input = [
    { command_id: "a", stage: "speech_end", ms: 0, outcome: "transcript_boundary" },
    { command_id: "a", stage: "tool_call_received", ms: 100, outcome: "received", tool: "click" },
    { command_id: "a", stage: "action", ms: 250, outcome: "success", tool: "click" },
    { command_id: "b", stage: "tool_call_received", ms: 300, outcome: "received", tool: "click" },
    { command_id: "b", stage: "action", ms: 450, outcome: "error", tool: "click" },
    { command_id: "c", stage: "action", ms: 900, outcome: "success", tool: "launch_app" },
  ].map((event) => JSON.stringify(event)).join("\n");

  const report = buildTraceReport(parseTraceJsonl(input));
  const action = report.stages.find((row) => row.stage === "action");
  assert.deepEqual(action, { stage: "action", samples: 3, p50_ms: 450, p95_ms: 900 });
  assert.deepEqual(report.tools, [
    { tool: "click", calls: 2, successes: 1, success_rate: 0.5 },
    { tool: "launch_app", calls: 1, successes: 1, success_rate: 1 },
  ]);
});

test("trace parser rejects malformed lines and invalid stage names", () => {
  assert.throws(() => parseTraceJsonl("{bad json}"), /line 1/);
  assert.throws(
    () => parseTraceJsonl(JSON.stringify({ command_id: "x", stage: "unknown", ms: 0, outcome: "ok" })),
    /Invalid trace event/,
  );
});
