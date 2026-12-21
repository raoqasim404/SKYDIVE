export type Postcondition =
  | { type: "window_focused"; window: string }
  | { type: "element_exists"; name: string; control_type?: string }
  | { type: "element_value_equals"; name: string; value: string; control_type?: string }
  | { type: "element_gone"; name: string; control_type?: string }
  | { type: "url_contains"; value: string }
  | { type: "new_item_contains"; value: string };

export interface PostconditionEvidence {
  focusedWindow?: string | null;
  elements?: Array<{ name: string; control_type: string; value?: string | null }>;
  url?: string | null;
  newItems?: string[];
}

const normalized = (value: string) => value.trim().toLocaleLowerCase();

/** Evaluate semantic evidence only. Pixel/frame deltas are intentionally not accepted here. */
export function verifyPostcondition(condition: Postcondition, evidence: PostconditionEvidence): boolean {
  switch (condition.type) {
    case "window_focused":
      return Boolean(evidence.focusedWindow && normalized(evidence.focusedWindow).includes(normalized(condition.window)));
    case "element_exists":
      return Boolean(evidence.elements?.some((element) =>
        normalized(element.name) === normalized(condition.name) &&
        (!condition.control_type || normalized(element.control_type) === normalized(condition.control_type)),
      ));
    case "element_value_equals":
      return Boolean(evidence.elements?.some((element) =>
        normalized(element.name) === normalized(condition.name) &&
        element.value === condition.value &&
        (!condition.control_type || normalized(element.control_type) === normalized(condition.control_type)),
      ));
    case "element_gone":
      return !evidence.elements?.some((element) =>
        normalized(element.name) === normalized(condition.name) &&
        (!condition.control_type || normalized(element.control_type) === normalized(condition.control_type)),
      );
    case "url_contains":
      return Boolean(evidence.url?.toLocaleLowerCase().includes(condition.value.toLocaleLowerCase()));
    case "new_item_contains":
      return Boolean(evidence.newItems?.some((item) => item.toLocaleLowerCase().includes(condition.value.toLocaleLowerCase())));
  }
}
