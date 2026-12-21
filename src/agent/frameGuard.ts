import type { CapturedFrame } from "../types/overfly";

export function validateCoordinateFrame(
  expectedFrameId: unknown,
  observedFrame: CapturedFrame | null,
  latestStreamFrameId?: string | null,
): string | null {
  if (typeof expectedFrameId !== "string" || !expectedFrameId) return "Coordinate click rejected: frame_id is required. Observe the screen again and use its frame_id.";
  if (!observedFrame || expectedFrameId !== observedFrame.id) return "Coordinate click rejected: frame_id is stale or was not observed. Observe the screen again.";
  if (latestStreamFrameId && latestStreamFrameId !== expectedFrameId) return "Coordinate click rejected: a newer streamed frame arrived after observation. Observe again before clicking.";
  return null;
}
