import type { CapturedFrame, UiTreeSnapshot } from "../types/overfly";

/** Keep named text-entry targets ahead of generic controls within bounded prompt budgets. */
export function formatNormalizedUiTree(
  tree: UiTreeSnapshot,
  frame: CapturedFrame | null,
  maxChars = 4200,
): string {
  const truncationNote = tree.truncated ? "[UIA inspection truncated; only the listed interactive controls were returned.]" : "";
  if (!frame || frame.logical_width <= 0 || frame.logical_height <= 0 || tree.elements.length === 0) {
    const base = tree.formatted_tree.slice(0, maxChars);
    return truncationNote ? `${base.slice(0, Math.max(0, maxChars - truncationNote.length - 1))}\n${truncationNote}` : base;
  }
  const priority = (el: UiTreeSnapshot["elements"][number]) => {
    const label = `${el.name} ${el.automation_id ?? ""}`.toLowerCase();
    const inputControl = ["Edit", "Document"].includes(el.control_type);
    if (inputControl && ["search", "compose", "message", "chat", "type a message"].some((word) => label.includes(word))) return 0;
    if (inputControl) return 1;
    return 2;
  };
  const orderedElements = tree.elements
    .map((element, index) => ({ element, index }))
    .sort((a, b) => priority(a.element) - priority(b.element) || a.index - b.index);
  const lines: string[] = [];
  let total = 0;
  const contentBudget = truncationNote ? Math.max(0, maxChars - truncationNote.length - 1) : maxChars;
  for (const { element: el } of orderedElements) {
    const nx = Math.max(0, Math.min(1, (el.rect.x - frame.origin_x) / frame.logical_width));
    const ny = Math.max(0, Math.min(1, (el.rect.y - frame.origin_y) / frame.logical_height));
    const nw = Math.max(0.005, Math.min(1, el.rect.width / frame.logical_width));
    const nh = Math.max(0.005, Math.min(1, el.rect.height / frame.logical_height));
    const val = el.value ? ` val=${JSON.stringify(el.value.slice(0, 36))}` : "";
    const focus = el.is_focused ? " *focused*" : "";
    const line = `[${tree.snapshot_id}:${el.index}] ${el.control_type} ${JSON.stringify(el.name)}${val} box=(${nx.toFixed(3)},${ny.toFixed(3)},${nw.toFixed(3)},${nh.toFixed(3)})${focus}`;
    if (total + line.length + 1 > contentBudget) break;
    lines.push(line);
    total += line.length + 1;
  }
  if (truncationNote) lines.push(truncationNote);
  return lines.join("\n");
}
