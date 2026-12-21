import type { ToolSchema } from "../types/provider";
import type { Postcondition } from "./postconditions";
import type { SkillDefinition, SkillResult } from "./types";

/** Desktop mutations require an explicit semantic postcondition at registration time. */
export function desktopSkill(
  schema: ToolSchema,
  execute: SkillDefinition["execute"],
  postcondition: Postcondition | ((args: Record<string, unknown>) => Postcondition),
): SkillDefinition {
  return {
    name: schema.name,
    timeoutMs: 30_000,
    schema: schema.parameters,
    mutates: true,
    postcondition,
    parse: (args) => args,
    execute: async (args): Promise<SkillResult> => execute(args),
  };
}
