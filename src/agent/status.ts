export type VisibleAgentState = "listening" | "thinking" | "acting" | "verifying" | "done" | "failed" | "needs_you";

/** Turn raw progress strings into the seven concise user-facing states. */
export function formatVisibleStatus(raw: string | null, fallbackStep = 0): string | null {
  if (raw === null) return null;
  const text = raw.trim();
  if (!text) return null;
  const stepMatch = /(?:Step|Batch|Live|Realtime)\s*(\d+)/i.exec(text);
  const step = stepMatch ? Number(stepMatch[1]) : fallbackStep;
  const detail = text.replace(/^(?:Step\s*\d+\s*[·:–-]\s*)/i, "").trim();
  if (/needs you|confirm|approval|permission required/i.test(text)) return `Needs you · ${detail}`;
  if (/failed|error|blocked|denied|unverified|stopped|cancelled/i.test(text)) return `Failed · ${detail}`;
  if (/\bdone\b|completed|verified goal/i.test(text)) return `Done · ${detail}`;
  if (/verif/i.test(text)) return `Verifying${step ? ` · Step ${step}` : ""}${detail ? ` · ${detail}` : ""}`;
  if (/listen|microphone|awaiting .*voice|live voice \+ screen/i.test(text)) return `Listening · ${detail}`;
  if (/think|inspect|reason|planning/i.test(text)) return `Thinking${step ? ` · Step ${step}` : ""}${detail ? ` · ${detail}` : ""}`;
  return `Acting${step ? ` · Step ${step}` : ""}${detail ? ` · ${detail}` : ""}`;
}
