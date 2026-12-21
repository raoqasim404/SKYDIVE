import fs from "node:fs";

const VALID_STAGES = new Set([
  "speech_end",
  "tool_call_received",
  "safety_done",
  "ui_inspect",
  "action",
  "verification",
  "reply_audio_start",
]);

export function parseTraceJsonl(text) {
  const events = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (!raw.trim()) continue;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new Error(`Invalid JSON on trace line ${index + 1}`);
    }
    if (
      !event ||
      typeof event.command_id !== "string" ||
      !VALID_STAGES.has(event.stage) ||
      !Number.isFinite(event.ms) ||
      event.ms < 0 ||
      typeof event.outcome !== "string"
    ) {
      throw new Error(`Invalid trace event on line ${index + 1}`);
    }
    events.push(event);
  }
  return events;
}

function percentile(values, quantile) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.max(0, Math.ceil(quantile * sorted.length) - 1);
  return sorted[index];
}

export function buildTraceReport(events) {
  const byStage = new Map();
  const byTool = new Map();
  for (const event of events) {
    const times = byStage.get(event.stage) ?? [];
    times.push(Number.isFinite(event.duration_ms) ? event.duration_ms : event.ms);
    byStage.set(event.stage, times);
    if (event.stage === "action" && event.tool) {
      const stats = byTool.get(event.tool) ?? { total: 0, successes: 0 };
      stats.total++;
      if (event.outcome === "success") stats.successes++;
      byTool.set(event.tool, stats);
    }
  }
  return {
    stages: [...byStage.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([stage, values]) => ({
        stage,
        samples: values.length,
        p50_ms: percentile(values, 0.5),
        p95_ms: percentile(values, 0.95),
      })),
    tools: [...byTool.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tool, stats]) => ({
        tool,
        calls: stats.total,
        successes: stats.successes,
        success_rate: stats.total ? stats.successes / stats.total : 0,
      })),
  };
}

export function formatTraceReport(report) {
  const lines = ["Stage duration (ms; p50/p95; falls back to command-relative event time when duration is unavailable)"];
  if (report.stages.length === 0) lines.push("  No stage events found.");
  for (const row of report.stages) {
    lines.push(`  ${row.stage.padEnd(22)} n=${String(row.samples).padStart(4)} p50=${String(row.p50_ms).padStart(6)} p95=${String(row.p95_ms).padStart(6)}`);
  }
  lines.push("Tool success rate");
  if (report.tools.length === 0) lines.push("  No action events found.");
  for (const row of report.tools) {
    lines.push(`  ${row.tool.padEnd(28)} ${row.successes}/${row.calls} (${(row.success_rate * 100).toFixed(1)}%)`);
  }
  return lines.join("\n");
}

export function main(args = process.argv.slice(2)) {
  const input = args[0];
  if (!input || input === "--help" || input === "-h") {
    console.log("Usage: scripts/trace-report <path-to-trace.jsonl>");
    console.log("Reads local stage timings and prints p50/p95 latency plus action success rates.");
    return input ? 0 : 2;
  }
  try {
    const events = parseTraceJsonl(fs.readFileSync(input, "utf8"));
    console.log(formatTraceReport(buildTraceReport(events)));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
