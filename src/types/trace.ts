export type LocalTraceStage =
  | "speech_end"
  | "tool_call_received"
  | "safety_done"
  | "ui_inspect"
  | "action"
  | "verification"
  | "reply_audio_start";

export interface LocalTraceEvent {
  command_id: string;
  stage: LocalTraceStage;
  /** Monotonic milliseconds from the speech-end boundary for this command. */
  ms: number;
  /** Actual time spent inside a stage when it has a measurable span. */
  duration_ms?: number;
  tool?: string;
  outcome: string;
  element_count?: number;
  nodes_visited?: number;
  truncated?: boolean;
}
