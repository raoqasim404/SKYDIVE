import { appendLocalTrace } from "../bridge/tauriOverfly";
import type { LocalTraceEvent, LocalTraceStage } from "../types/trace";

export interface TraceEventOptions {
  durationMs?: number;
  tool?: string;
  outcome: string;
  elementCount?: number;
  nodesVisited?: number;
  truncated?: boolean;
}

function newCommandId(): string {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

/** In-memory only while a command runs; flush once, asynchronously, after its turn completes. */
export class LocalCommandTrace {
  readonly commandId: string;
  private readonly startedAt: number;
  private readonly events: LocalTraceEvent[] = [];
  private recordOverheadMs = 0;
  private flushed = false;

  constructor(
    commandId = newCommandId(),
    clock: () => number = () => performance.now(),
    private readonly writer: (events: LocalTraceEvent[]) => Promise<void> = appendLocalTrace,
  ) {
    this.commandId = commandId;
    this.startedAt = clock();
    this.clock = clock;
  }

  private readonly clock: () => number;

  record(stage: LocalTraceStage, options: TraceEventOptions): void {
    const t0 = this.clock();
    const event: LocalTraceEvent = {
      command_id: this.commandId,
      stage,
      ms: Math.max(0, Math.round(t0 - this.startedAt)),
      outcome: options.outcome,
    };
    if (options.durationMs !== undefined) event.duration_ms = Math.max(0, Math.round(options.durationMs));
    if (options.tool) event.tool = options.tool;
    if (options.elementCount !== undefined) event.element_count = Math.max(0, options.elementCount);
    if (options.nodesVisited !== undefined) event.nodes_visited = Math.max(0, options.nodesVisited);
    if (options.truncated !== undefined) event.truncated = options.truncated;
    this.events.push(event);
    this.recordOverheadMs += Math.max(0, this.clock() - t0);
  }

  get synchronousRecordingOverheadMs(): number {
    return this.recordOverheadMs;
  }

  get eventCount(): number {
    return this.events.length;
  }

  async flush(): Promise<void> {
    if (this.flushed || this.events.length === 0) return;
    this.flushed = true;
    const batch = this.events.splice(0, this.events.length);
    await this.writer(batch);
  }
}
