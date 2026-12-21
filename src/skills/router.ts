import type { ToolCall, ToolSchema } from "../types/provider";
import type { Postcondition } from "./postconditions";
import type { SkillDefinition, SkillResult, ToolGate } from "./types";

const DEFAULT_TIMEOUT_MS = 30_000;

/** Validate a provider call against the same schema advertised to the provider. */
export function validateToolArguments(call: ToolCall, schemas: ToolSchema[]): string | null {
  const schema = schemas.find((item) => item.name === call.name);
  if (!schema) return `Unknown tool: ${call.name}`;
  if (!call.args || typeof call.args !== "object" || Array.isArray(call.args)) return "Arguments must be an object";
  const properties = schema.parameters.properties;
  for (const key of schema.parameters.required ?? []) {
    if (!(key in call.args) || call.args[key] === null || call.args[key] === undefined) {
      return `Missing required argument: ${key}`;
    }
  }
  for (const [key, value] of Object.entries(call.args)) {
    const property = properties[key];
    if (!property) return `Unexpected argument: ${key}`;
    const expected = property.type;
    if (typeof expected === "string") {
      const valid = expected === "integer"
        ? typeof value === "number" && Number.isInteger(value)
        : expected === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : expected === "array"
            ? Array.isArray(value)
            : expected === "object"
              ? Boolean(value) && typeof value === "object" && !Array.isArray(value)
              : expected === "null" ? value === null : typeof value === expected;
      if (!valid) return `Invalid type for argument: ${key}`;
    }
    if (Array.isArray(property.enum) && !property.enum.includes(value)) return `Invalid value for argument: ${key}`;
  }
  return null;
}

/** Shared deduplicating router. The injected gate MUST be runGuardedToolCall. */
export class ToolRouter {
  private readonly inFlight = new Map<string, Promise<SkillResult>>();
  private readonly completed = new Map<string, SkillResult>();

  async dispatch(call: ToolCall, schemas: ToolSchema[], gate: ToolGate, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<SkillResult> {
    const invalid = validateToolArguments(call, schemas);
    if (invalid) return { status: "failed", message: `Rejected before execution: ${invalid}` };
    if (!call.id) return { status: "failed", message: "Tool call id is required" };
    const previous = this.completed.get(call.id);
    if (previous) return previous;
    const pending = this.inFlight.get(call.id);
    if (pending) return pending;
    const execution = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const outcome = await Promise.race([
          gate(call),
          new Promise<SkillResult>((resolve) => {
            timer = setTimeout(() => resolve({ status: "unverified", message: `Tool timed out after ${timeoutMs} ms` }), timeoutMs);
          }),
        ]);
        this.completed.set(call.id, outcome);
        return outcome;
      } catch (error) {
        const failed: SkillResult = { status: "failed", message: error instanceof Error ? error.message : String(error) };
        this.completed.set(call.id, failed);
        return failed;
      } finally {
        if (timer) clearTimeout(timer);
        this.inFlight.delete(call.id);
      }
    })();
    this.inFlight.set(call.id, execution);
    return execution;
  }
}

export function skillFromToolSchema(
  schema: ToolSchema,
  execute: SkillDefinition["execute"],
  postcondition: Postcondition | ((args: Record<string, unknown>) => Postcondition),
): SkillDefinition {
  return {
    name: schema.name,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    schema: schema.parameters,
    mutates: true,
    postcondition,
    parse: (args) => validateToolArguments({ id: "schema-check", name: schema.name, args }, [schema]) ? null : args,
    execute,
  };
}
