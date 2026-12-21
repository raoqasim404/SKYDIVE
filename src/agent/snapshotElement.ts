import type { UiTreeSnapshot } from "../types/overfly";

export interface SnapshotElementRef {
  snapshotId: string;
  index: number;
  element: UiTreeSnapshot["elements"][number];
}

export function parseSnapshotElementId(value: unknown, tree: UiTreeSnapshot | null): SnapshotElementRef | null {
  if (typeof value !== "string" || !tree) return null;
  const separator = value.lastIndexOf(":");
  if (separator <= 0 || value.slice(0, separator) !== tree.snapshot_id) return null;
  const rawIndex = value.slice(separator + 1);
  if (!/^\d+$/.test(rawIndex)) return null;
  const index = Number(rawIndex);
  const element = tree.elements.find((candidate) => candidate.index === index);
  if (!element) return null;
  return { snapshotId: tree.snapshot_id, index, element };
}

/** Find a unique, enabled control by its exact accessible name and control type. */
export function findFreshSemanticMatch(
  name: string,
  controlType: string,
  elements: UiTreeSnapshot["elements"],
): UiTreeSnapshot["elements"][number] | null {
  const matches = elements.filter((element) => element.name === name && element.control_type === controlType);
  return matches.length === 1 && matches[0].is_enabled ? matches[0] : null;
}
