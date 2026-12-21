import type { ToolCall, ToolSchema } from "../types/provider";
import type { Postcondition } from "./postconditions";

export type SkillStatus = "ok" | "failed" | "ambiguous" | "unverified";
export interface SkillResult {
  status: SkillStatus;
  message: string;
  candidates?: string[];
}
interface SkillBase<Args extends Record<string, unknown>> {
  name: string;
  timeoutMs: number;
  schema: ToolSchema["parameters"];
  parse(args: Record<string, unknown>): Args | null;
  execute(args: Args): Promise<SkillResult>;
}
export type SkillDefinition<Args extends Record<string, unknown> = Record<string, unknown>> =
  | (SkillBase<Args> & { mutates: false; postcondition?: never })
  | (SkillBase<Args> & { mutates: true; postcondition: Postcondition | ((args: Args) => Postcondition) });
export type ToolGate = (call: ToolCall) => Promise<SkillResult>;
