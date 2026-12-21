import * as overfly from "../bridge/tauriOverfly";
import { PROVIDERS } from "../providers";
import type {
  ActionLogEntry,
  AgentMode,
  CapturedFrame,
  OverlayShape,
  PendingConfirmation,
  UiTreeSnapshot,
  WindowInfo,
} from "../types/overfly";
import type { AgentTurnMessage, ProviderConfig, ToolCall, ToolSchema } from "../types/provider";
import { tryInstantCommand } from "./instant";
import { classifyToolRisk, isBlockedSecuritySurface, isExplicitWindowClose, shouldCancelQueuedActions } from "./safety";
import { buildSystemPrompt, getToolsForMode } from "./tools";
import type { LocalTraceStage } from "../types/trace";
import type { TraceEventOptions } from "../trace/localTrace";
import { validateCoordinateFrame } from "./frameGuard";
import { formatNormalizedUiTree } from "./uiTreeFormat";
import { parseSnapshotElementId, findFreshSemanticMatch } from "./snapshotElement";
import { runUiAct } from "./uiAct";
import { verifyPostcondition, type Postcondition } from "../skills/postconditions";

export interface ReviewDecisionResult {
  approved: boolean;
  outcome: "approved" | "cancelled" | "stopped" | "timed_out" | "drifted";
  reason?: string | null;
}

export interface AgentRunCallbacks {
  onLog: (entry: Omit<ActionLogEntry, "id" | "timestamp">) => void;
  onFrame: (frame: CapturedFrame) => void;
  onSomPreview?: (somDataUrl: string | null, somCount: number) => void;
  onUiTree: (tree: UiTreeSnapshot) => void;
  onTraceEvent?: (stage: LocalTraceStage, options: TraceEventOptions) => void;
  onOverlayPreview: (shapes: OverlayShape[]) => void;
  onStepStatus?: (status: string | null) => void;
  requestConfirmation: (req: PendingConfirmation) => Promise<ReviewDecisionResult>;
  isAborted: () => boolean;
}

export interface AgentRunInput {
  prompt: string;
  mode: AgentMode;
  config: ProviderConfig;
  selectedWindow: WindowInfo | null;
  callbacks: AgentRunCallbacks;
  needsAiSetup?: boolean;
  onRequireSetup?: () => void;
}

/**
 * Detects when an LLM in Act mode narrates a tool call in plain English prose
 * (e.g. "First, I will call `launch_app` with the name 'OpenCode'...") instead of
 * emitting an actual structured tool call.
 *
 * Returns:
 * - the specific mentioned tool name (e.g. "launch_app") when explicitly named,
 * - "" (empty string) when promising an unexecuted desktop action before any tool ran,
 * - null for normal completed replies, questions, or refusals.
 */
export function detectNarratedToolIntent(
  rawText: string,
  allowedTools: ToolSchema[],
  hadAnyToolCall: boolean,
): string | null {
  const text = rawText.trim();
  if (!text) return null;

  const hasFutureIntent =
    /\b(i will|i'll|let me|first,|next,|going to|need to|will now|call(?:ing)?|invok(?:e|ing)|execut(?:e|ing)|us(?:e|ing)|run(?:ning)?)\b/i.test(
      text,
    );

  // 1. Explicit mention of an allowed tool name paired with future/call intent
  if (hasFutureIntent) {
    for (const tool of allowedTools) {
      if (tool.name.length < 4) continue;
      const re = new RegExp(`(?:\`|\\b)${tool.name}(?:\`|\\b)`, "i");
      if (re.test(text)) {
        return tool.name;
      }
    }
  }

  // 2. Refusal or clarifying question with no explicit tool promise -> do NOT nudge
  if (
    /\b(i cannot|i can't|unable to|cannot access|password manager|could you clarify|please clarify|which .* would you like)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  // 3. Before any tool has executed, a future-tense promise to open/launch/focus/click/type
  //    means the model described its plan instead of taking Step 1.
  if (
    !hadAnyToolCall &&
    /\b(i will|i'll|let me|first,?\s*i\s+will|i am going to|i'm going to|we will)\s+(?:now\s+)?(launch|open|focus|click|type|paste|navigate|search|start|switch|press|scroll|run)\b/i.test(
      text,
    )
  ) {
    return "";
  }

  return null;
}

/**
 * Strips prior screenshots from message history so only the most recent frame is sent
 * to the LLM (keeps multi-step turns fast and prevents token/payload bloat).
 */
function prunePriorImages(messages: AgentTurnMessage[]): AgentTurnMessage[] {
  let lastImgIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].imageDataUrl) {
      lastImgIdx = i;
      break;
    }
  }
  return messages.map((m, idx) => {
    if (!m.imageDataUrl || idx === lastImgIdx) return m;
    return {
      ...m,
      imageDataUrl: undefined,
      text: m.text ? `${m.text}\n[prior screenshot omitted]` : "[prior screenshot omitted]",
    };
  });
}

export class RepeatClickGuard {
  private lastKey = "";
  private lastPt: { x: number; y: number } | null = null;
  private streak = 0;

  check(call: ToolCall): boolean {
    if (call.name === "click" || call.name === "click_point" || call.name === "click_element") {
      if (typeof call.args.element_index === "string" || typeof call.args.element_index === "number") {
        const key = `el:${call.args.hwnd ?? ""}:${String(call.args.element_index)}`;
        this.lastPt = null;
        if (this.lastKey === key) {
          this.streak += 1;
        } else {
          this.lastKey = key;
          this.streak = 1;
        }
        return this.streak >= 4;
      }
      const x = Number(call.args.x ?? 0);
      const y = Number(call.args.y ?? 0);
      const btn = String(call.args.button ?? "left");
      const key = `pt:${btn}`;
      if (
        this.lastKey === key &&
        this.lastPt &&
        Math.abs(this.lastPt.x - x) <= 0.008 &&
        Math.abs(this.lastPt.y - y) <= 0.008
      ) {
        this.streak += 1;
      } else {
        this.lastKey = key;
        this.lastPt = { x, y };
        this.streak = 1;
      }
      return this.streak >= 4;
    }

    this.lastKey = "";
    this.lastPt = null;
    this.streak = 0;
    return false;
  }
}

/**
 * Formats UI Automation elements with normalized [0.0, 1.0] frame bounds so both vision
 * models (with Set-of-Marks `[id]` tags) and text-only models can highlight and click accurately.
 */

function formatCdpSnapshot(snap: overfly.CdpPageSnapshot, maxChars = 3400): string {
  const header = `Live Chrome/Edge CDP Tab: "${snap.title}" (${snap.url}) — ${snap.elements.length} interactive DOM elements:`;
  const lines = [header];
  let total = header.length;
  for (const el of snap.elements) {
    const label = el.text || el.placeholder || el.href || el.tag;
    const hrefNote = el.href ? ` href=${JSON.stringify(el.href.slice(0, 60))}` : "";
    const line = `[cdp:${el.index}] <${el.tag}> (${el.role}) ${JSON.stringify(label)}${hrefNote}`;
    if (total + line.length + 1 > maxChars) break;
    lines.push(line);
    total += line.length + 1;
  }
  if (snap.text_excerpt) {
    lines.push(`\nPage text excerpt:\n${snap.text_excerpt.slice(0, 1200)}`);
  }
  return lines.join("\n");
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function waitForWindowAndObserve(params: {
  beforeHwnds: Set<number>;
  matchHint: string;
  callbacks: Pick<AgentRunCallbacks, "onFrame" | "onSomPreview" | "onUiTree">;
  onActiveWindowChange?: (win: WindowInfo) => void;
}): Promise<{
  focused?: WindowInfo;
  text: string;
  imageDataUrl?: string;
}> {
  const hint = params.matchHint.toLowerCase();
  let matched: WindowInfo | undefined;

  for (let attempt = 0; attempt < 12; attempt++) {
    await sleepMs(260);
    const wins = await overfly.listWindows().catch(() => []);
    const candidates = wins.filter((w) => !w.blocked_reason && !w.is_minimized);
    // 1. Prefer a brand-new window that appeared after launch
    const brandNew = candidates.find((w) => !params.beforeHwnds.has(w.hwnd));
    if (brandNew) {
      matched = brandNew;
      break;
    }
    // 2. Otherwise match by app/browser hint (e.g. chrome, notepad, calc, code)
    if (hint) {
      const byHint = candidates.find(
        (w) =>
          w.exe_name.toLowerCase().includes(hint) || w.title.toLowerCase().includes(hint),
      );
      if (byHint && attempt >= 2) {
        matched = byHint;
        break;
      }
    }
  }

  if (matched) {
    try {
      const activated = await overfly.activateWindow(matched.hwnd);
      matched = activated;
      params.onActiveWindowChange?.(activated);
    } catch {
      // keep matched info
    }
  }

  // Readiness is established by the following fresh native observation, not a blind
  // post-launch delay. Poll above until a matching/new HWND is actually present.
  let text = "";
  let imageDataUrl: string | undefined;
  try {
    const obs = await overfly.observeTarget({
      hwnd: matched?.hwnd ?? null,
      annotateSom: true,
    });
    params.callbacks.onFrame(obs.frame);
    params.callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
    imageDataUrl = obs.som_data_url ?? obs.frame.data_url;
    if (obs.active_window && !obs.active_window.blocked_reason) {
      matched = obs.active_window;
      params.onActiveWindowChange?.(obs.active_window);
    }
    if (obs.ui_tree) {
      params.callbacks.onUiTree(obs.ui_tree);
      text += `\nWindow ready: ${matched?.exe_name ?? "desktop"} "${matched?.title ?? ""}" (${obs.som_count} SoM tags).\n${formatNormalizedUiTree(obs.ui_tree, obs.frame, 3200)}`;
    }
  } catch {
    // Non-fatal
  }

  // If a CDP browser tab is live, attach its DOM snapshot automatically too
  try {
    const cdpStatus = await overfly.cdpProbe();
    if (cdpStatus.connected) {
      const snap = await overfly.cdpInspectPage();
      text += `\n\n${formatCdpSnapshot(snap, 2600)}`;
    }
  } catch {
    // CDP optional
  }

  return { focused: matched, text, imageDataUrl };
}

function asFiniteNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

const OS_INPUT_TOOLS = new Set([
  "ui_act",
  "click",
  "click_element",
  "click_point",
  "move_mouse",
  "set_element_value",
  "type_text",
  "paste",
  "paste_text",
  "press_key",
  "scroll",
  "scroll_at",
  "drag",
  "drag_points",
  "focus_window",
  "window_control",
  "open_folder",
  "open_url",
  "launch_app",
  "launch_chrome_profile",
]);

function describeToolAction(call: ToolCall): string {
  const a = call.args;
  switch (call.name) {
    case "web_act":
      return `Web ${String(a.action ?? "act")} ${String(a.name ?? "page")}...`;
    case "ui_act":
      return `UI ${String(a.action ?? "act")} ${JSON.stringify(a.name ?? "control")} in ${JSON.stringify(a.window ?? "window")}...`;
    case "observe":
      return "Observing screen & UI controls...";
    case "zoom_inspect":
      return "Magnifying target region (2-pass crop-zoom)...";
    case "list_windows":
      return "Listing open applications...";
    case "find_installed_apps":
      return `Checking installed apps${a.query ? ` for "${String(a.query)}"` : ""}...`;
    case "list_chrome_profiles":
      return "Checking Chrome profile names...";
    case "launch_chrome_profile":
      return `Opening Chrome profile ${String(a.profile_name ?? "")}...`;
    case "launch_app":
      return `Opening ${String(a.name ?? "application")} and waiting for window...`;
    case "open_folder":
      return `Opening ${String(a.folder ?? "user")} folder...`;
    case "window_control":
      return `Window action: ${String(a.action ?? "manage")}...`;
    case "open_url":
      return `Opening ${String(a.url ?? "URL")}...`;
    case "click":
    case "click_element":
    case "click_point":
      return a.element_index !== undefined
        ? `Clicking control [${a.element_index}]...`
        : "Clicking target on screen...";
    case "type_text":
    case "paste":
      return "Typing into focused field...";
    case "press_key":
      return "Sending keyboard input (key details redacted)...";
    case "scroll":
      return `Scrolling ${String(a.direction ?? "down")}...`;
    case "wait": {
      const ms = Math.max(100, Math.min(5000, asFiniteNumber(a.ms) ?? 900));
      return `Waiting ${ms}ms for UI to settle...`;
    }
    case "browser_list_tabs":
      return "Listing open browser tabs...";
    case "browser_switch_tab":
      return `Switching to browser tab ${String(a.tab_id ?? "")}...`;
    case "browser_new_tab":
      return `Opening new browser tab ${String(a.url ?? "")}...`;
    case "browser_inspect":
      return "Reading live browser DOM via CDP...";
    case "browser_read":
      return "Reading webpage text via CDP...";
    case "browser_click":
      return `Clicking web element [cdp:${String(a.index ?? 0)}]...`;
    case "browser_type":
      return `Typing into web field [cdp:${String(a.index ?? 0)}]...`;
    case "browser_navigate":
      return `Navigating browser to ${String(a.url ?? "")}...`;
    case "batch_actions": {
      const count = Array.isArray(a.steps) ? a.steps.length : 0;
      return `Running ${count}-step action batch...`;
    }
    case "run_coding_agent":
      return `Launching ${String(a.tool ?? "opencode")} coding agent...`;
    case "run_terminal":
      return "Running developer terminal command...";
    case "circle":
    case "box":
    case "arrow":
    case "label":
      return "Drawing visual guide on screen...";
    default:
      return `Running ${call.name}...`;
  }
}

const OVERLAY_TOOLS = new Set([
  "circle",
  "box",
  "arrow",
  "label",
  "clear",
  "annotate_screen",
  "highlight_overlay",
  "clear_annotations",
]);

const TERMINAL_ONLY_TOOLS = new Set(["run_terminal", "run_coding_agent"]);
const VERIFIED_ACT_TOOLS = new Set([
  "click",
  "click_element",
  "click_point",
  "type_text",
  "paste",
  "paste_text",
  "set_element_value",
  "press_key",
  "scroll",
  "scroll_at",
  "drag",
  "drag_points",
]);

export interface GuardedToolParams {
  call: ToolCall;
  mode: AgentMode;
  promptHint: string;
  confirmRiskyActions: boolean;
  selectedWindow: WindowInfo | null;
  activeWindow: WindowInfo | null;
  lastFrame: CapturedFrame | null;
  latestStreamFrameId?: string | null;
  getLatestStreamFrameId?: () => string | null;
  lastUiTree: UiTreeSnapshot | null;
  repeatGuard: RepeatClickGuard;
  turnShapes: OverlayShape[];
  generationId: number | null;
  allowTerminals?: boolean;
  stepPrefix?: string;
  logTitlePrefix?: string;
  callbacks: AgentRunCallbacks;
}

export interface GuardedToolResult {
  status: "ok" | "blocked" | "error" | "stopped" | "failed" | "ambiguous" | "unverified";
  verificationStatus?: "ok" | "failed" | "ambiguous" | "unverified";
  output: string;
  summary: string;
  imageDataUrl?: string;
  activeWindow: WindowInfo | null;
  lastFrame: CapturedFrame | null;
  lastUiTree: UiTreeSnapshot | null;
}

/**
 * Single authoritative execution & safety gate shared by both text/voice agent turns
 * (`runAgentTurn`) and real-time `GeminiLiveSession` tool calls:
 * RepeatClickGuard → UIA ElementFromPoint hard-deny/label lookup → `classifyToolRisk` →
 * Native Win32 Inline Review Bar → `captureActionBaseline` → `setTurnActive(true)` →
 * generation-fenced `executeToolCall` → `setTurnActive(false)` → `settleAndVerify`.
 */
export async function runGuardedToolCall(params: GuardedToolParams): Promise<GuardedToolResult> {
  const {
    call,
    mode,
    promptHint,
    confirmRiskyActions,
    selectedWindow,
    repeatGuard,
    turnShapes,
    generationId,
    stepPrefix,
    logTitlePrefix,
    callbacks,
  } = params;

  let activeWindow = params.activeWindow;
  let lastFrame = params.lastFrame;
  let lastUiTree = params.lastUiTree;
  const titlePrefix = logTitlePrefix ?? "";
  const safetyStartedAt = performance.now();
  let safetyRecorded = false;
  const traceSafetyDone = (outcome: string) => {
    if (safetyRecorded) return;
    safetyRecorded = true;
    callbacks.onTraceEvent?.("safety_done", {
      tool: call.name,
      outcome,
      durationMs: performance.now() - safetyStartedAt,
    });
  };
  let actionStartedAt: number | null = null;

  if ((call.name === "click" || call.name === "click_point") && call.args.element_index === undefined) {
    const frameError = validateCoordinateFrame(
      call.args.frame_id,
      lastFrame,
      params.getLatestStreamFrameId?.() ?? params.latestStreamFrameId,
    );
    if (frameError) {
      traceSafetyDone("blocked");
      callbacks.onLog({ kind: "safety", title: "Rejected stale coordinate click", detail: frameError, mode });
      return { status: "blocked", output: frameError, summary: frameError, activeWindow, lastFrame, lastUiTree };
    }
  }

  const securityWindow = `${activeWindow?.title ?? ""} ${activeWindow?.exe_name ?? ""}`;
  if (isBlockedSecuritySurface(securityWindow)) {
    traceSafetyDone("blocked");
    const message = "Security and credential dialogs are blocked; no interaction was sent.";
    callbacks.onLog({ kind: "safety", title: "Blocked security dialog interaction", detail: message, mode });
    return { status: "blocked", output: message, summary: message, activeWindow, lastFrame, lastUiTree };
  }

  if (TERMINAL_ONLY_TOOLS.has(call.name) && params.allowTerminals !== true) {
    traceSafetyDone("blocked");
    const message = "Developer terminal tools are disabled in Settings; no command was run.";
    callbacks.onLog({ kind: "safety", title: "Terminal blocked: disabled", detail: message, mode });
    return { status: "blocked", output: message, summary: message, activeWindow, lastFrame, lastUiTree };
  }

  if (callbacks.isAborted()) {
    traceSafetyDone("stopped");
    callbacks.onLog({ kind: "safety", title: "Stopped before executing next action", mode });
    return {
      status: "stopped",
      output: "Stopped by user before execution.",
      summary: "Stopped by user",
      activeWindow,
      lastFrame,
      lastUiTree,
    };
  }

  // Deterministic multi-step batch runner: executes up to 8 allowed sub-steps sequentially
  // through this exact same guarded pipeline (safety classification, Review Bar, ElementFromPoint,
  // RepeatClickGuard, generation fence, and Escape abort), eliminating multi-turn LLM round-trips.
  if (call.name === "batch_actions") {
    const rawSteps = Array.isArray(call.args.steps) ? call.args.steps : [];
    const allowedBatchActions = new Set([
      "click",
      "type_text",
      "paste",
      "press_key",
      "scroll",
      "wait",
      "focus_window",
      "open_folder",
      "browser_switch_tab",
      "browser_new_tab",
      "browser_click",
      "browser_type",
      "browser_navigate",
    ]);
    if (rawSteps.length === 0) {
      return {
        status: "error",
        output: "Error: batch_actions requires a non-empty 'steps' array.",
        summary: "Empty batch_actions",
        activeWindow,
        lastFrame,
        lastUiTree,
      };
    }

    const capped = rawSteps.slice(0, 8);
    const stepOutputs: string[] = [];
    let completedCount = 0;
    let finalImage: string | undefined;

    for (let i = 0; i < capped.length; i++) {
      const rawStep = capped[i];
      if (!rawStep || typeof rawStep !== "object") {
        stepOutputs.push(`Step ${i + 1}: skipped invalid step object`);
        continue;
      }
      const stepObj = rawStep as Record<string, unknown>;
      const subAction = String(stepObj.action ?? "").trim();
      if (!allowedBatchActions.has(subAction)) {
        const msg = `Batch aborted at step ${i + 1}: unsupported or disallowed batch action '${subAction}'.`;
        stepOutputs.push(msg);
        return {
          status: "error",
          output: stepOutputs.join("\n"),
          summary: `Batch error at step ${i + 1}/${capped.length}`,
          imageDataUrl: finalImage,
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }

      const subArgs: Record<string, unknown> = { ...stepObj };
      delete subArgs.action;
      const subCall: ToolCall = {
        id: `${call.id}_b${i + 1}`,
        name: subAction,
        args: subArgs,
      };

      const subRes = await runGuardedToolCall({
        call: subCall,
        mode,
        promptHint,
        confirmRiskyActions,
        selectedWindow,
        activeWindow,
        lastFrame,
        lastUiTree,
        repeatGuard,
        turnShapes,
        generationId,
        stepPrefix: `${stepPrefix ?? ""}Batch ${i + 1}/${capped.length} · `,
        logTitlePrefix: `${titlePrefix}Batch[${i + 1}/${capped.length}] `,
        callbacks,
      });

      activeWindow = subRes.activeWindow;
      lastFrame = subRes.lastFrame;
      lastUiTree = subRes.lastUiTree;
      if (subRes.imageDataUrl) {
        finalImage = subRes.imageDataUrl;
      }

      stepOutputs.push(`[${i + 1}/${capped.length} ${subAction}] ${subRes.status.toUpperCase()}: ${subRes.summary}`);

      if (subRes.status === "stopped") {
        return {
          status: "stopped",
          output: stepOutputs.join("\n"),
          summary: `Batch stopped at step ${i + 1}/${capped.length}`,
          imageDataUrl: finalImage,
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }
      if (subRes.status !== "ok") {
        return {
          status: subRes.status,
          output: `${stepOutputs.join("\n")}\nDetails: ${subRes.output}`,
          summary: `Batch halted at step ${i + 1}/${capped.length}: ${subRes.summary}`,
          imageDataUrl: finalImage,
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }
      completedCount++;
    }

    // Automatically refresh observation after batch so the model sees final post-batch state
    if (call.args.observe_after !== false && overfly.isTauriRuntime() && !callbacks.isAborted()) {
      try {
        const obs = await overfly.observeTarget({
          hwnd: selectedWindow?.hwnd ?? activeWindow?.hwnd ?? null,
          annotateSom: true,
        });
        lastFrame = obs.frame;
        callbacks.onFrame(obs.frame);
        callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
        finalImage = obs.som_data_url ?? obs.frame.data_url;
        if (obs.active_window && !obs.active_window.blocked_reason) {
          activeWindow = obs.active_window;
        }
        if (obs.ui_tree) {
          lastUiTree = obs.ui_tree;
          callbacks.onUiTree(obs.ui_tree);
          stepOutputs.push(
            `\nPost-batch observation (${obs.som_count} SoM tags):\n${formatNormalizedUiTree(obs.ui_tree, obs.frame, 2800)}`,
          );
        }
      } catch {
        // Non-fatal post-batch observe
      }
    }

    return {
      status: "ok",
      output: stepOutputs.join("\n"),
      summary: `Completed ${completedCount}/${capped.length} batched steps`,
      imageDataUrl: finalImage,
      activeWindow,
      lastFrame,
      lastUiTree,
    };
  }

  if (repeatGuard.check(call)) {
    traceSafetyDone("blocked");
    callbacks.onLog({
      kind: "safety",
      title: `${titlePrefix}Repeat guard blocked ${call.name}`,
      detail: "Blocked 4th consecutive identical click with no progress.",
      mode,
    });
    return {
      status: "blocked",
      output:
        "RepeatGuard: You clicked this exact target 3+ times without effect. Call observe() and choose a different approach.",
      summary: "Blocked repeated click loop",
      activeWindow,
      lastFrame,
      lastUiTree,
    };
  }

  // Resolve target control or window label BEFORE safety classification (catches destructive raw x/y clicks & window close!)
  let detectedLabel: string | undefined;
    const elementRef = (["click", "click_element", "type_text", "paste", "set_element_value"].includes(call.name)) && call.args.element_index !== undefined
    ? parseSnapshotElementId(call.args.element_index, lastUiTree)
    : null;
  if (["click", "click_element", "type_text", "paste", "set_element_value"].includes(call.name) && call.args.element_index !== undefined && !elementRef) {
    traceSafetyDone("blocked");
    const message = "Rejected element id from an old or unknown UI snapshot. Inspect the UI again and use snapshot_id:index.";
    callbacks.onLog({ kind: "safety", title: "Stale UI element id", detail: message, mode });
    return { status: "blocked", output: message, summary: message, activeWindow, lastFrame, lastUiTree };
  }
  const idxArg = elementRef?.index ?? asFiniteNumber(call.args.element_index);
  if (call.name === "window_control") {
    const requestedHwnd = asFiniteNumber(call.args.hwnd) ?? activeWindow?.hwnd;
    if (requestedHwnd !== undefined && activeWindow && activeWindow.hwnd === requestedHwnd) {
      detectedLabel = `${activeWindow.exe_name} — ${activeWindow.title}`;
    } else if (requestedHwnd !== undefined && overfly.isTauriRuntime()) {
      const wins = await overfly.listWindows().catch(() => []);
      const found = wins.find((w) => w.hwnd === requestedHwnd);
      if (found) {
        detectedLabel = `${found.exe_name} — ${found.title}`;
      }
    }
  } else if (idxArg !== undefined && lastUiTree) {
    const matched = lastUiTree.elements.find((e) => e.index === idxArg);
    if (matched?.name) {
      detectedLabel = `${matched.control_type} ${matched.name}`;
    }
  } else if (
    mode === "act" &&
    overfly.isTauriRuntime() &&
    (call.name === "click" || call.name === "click_point") &&
    asFiniteNumber(call.args.x) !== undefined &&
    asFiniteNumber(call.args.y) !== undefined
  ) {
    try {
      const sx = resolveAxisScreen(asFiniteNumber(call.args.x)!, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(call.args.y)!, lastFrame, "y");
      const ptInfo = await overfly.inspectPointElement(sx, sy);
      if (ptInfo.blocked_reason) {
        throw new Error(ptInfo.blocked_reason);
      }
      if (ptInfo.name) {
        detectedLabel = `${ptInfo.control_type} ${ptInfo.name}`;
      }
    } catch (ptErr) {
      const msg = ptErr instanceof Error ? ptErr.message : String(ptErr);
      if (/blocked|hard-denied|occluded|elevated|uipi/i.test(msg)) {
        traceSafetyDone("blocked");
        callbacks.onLog({
          kind: "safety",
          title: `${titlePrefix}Blocked ${call.name}`,
          detail: msg,
          mode,
        });
        return {
          status: "blocked",
          output: `Safety blocked: ${msg}`,
          summary: msg,
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }
    }
  }

  const risk = classifyToolRisk(call, promptHint, detectedLabel);
  const requestedCloseHwnd = asFiniteNumber(call.args.hwnd);
  const closeTargetsObservedWindow = Boolean(
    activeWindow && (requestedCloseHwnd === undefined || requestedCloseHwnd === activeWindow.hwnd),
  );
  const userExplicitlyRequestedClose =
    closeTargetsObservedWindow && isExplicitWindowClose(call, promptHint, detectedLabel);
  // The user's unambiguous voice/text instruction is the authorization to close this
  // resolved window. Do not require a second mouse-only approval; unsaved-document prompts
  // remain owned by the target application and are still surfaced normally.
  const needsReview = Boolean(risk) && !userExplicitlyRequestedClose &&
    (confirmRiskyActions || risk?.riskTier === "always-confirm");
  if (risk && needsReview) {
    const decision = await callbacks.requestConfirmation({
      ...risk,
      id: `confirm_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    });
    if (!decision.approved) {
      if (decision.outcome === "stopped") {
        traceSafetyDone("stopped");
        callbacks.onLog({
          kind: "safety",
          title: "Stopped from inline review bar",
          detail: decision.reason ?? undefined,
          mode,
        });
        return {
          status: "stopped",
          output: "Action stopped by user from inline review bar.",
          summary: "Stopped from review bar",
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }
      if (decision.outcome === "drifted") {
        traceSafetyDone("blocked");
        callbacks.onLog({
          kind: "safety",
          title: `${titlePrefix}Cancelled after screen drift: ${call.name}`,
          detail:
            decision.reason ?? "Screen pixels or active window changed before confirmation.",
          mode,
        });
        return {
          status: "blocked",
          output: `Action cancelled for safety because screen changed before confirmation (${decision.reason ?? "visual drift"}). Call observe() first.`,
          summary: "Cancelled after screen drift",
          activeWindow,
          lastFrame,
          lastUiTree,
        };
      }
      traceSafetyDone(decision.outcome === "timed_out" ? "timeout" : "blocked");
      callbacks.onLog({
        kind: "safety",
        title:
          decision.outcome === "timed_out"
            ? `${titlePrefix}Review timed out: ${call.name}`
            : `${titlePrefix}Blocked by user: ${call.name}`,
        detail: decision.reason ?? risk.reason,
        mode,
      });
      return {
        status: "blocked",
        output: "Action rejected or timed out during confirmation. Do not retry this action.",
        summary: "Rejected during confirmation",
        activeWindow,
        lastFrame,
        lastUiTree,
      };
    }
  }

  if (callbacks.isAborted()) {
    traceSafetyDone("stopped");
    return { status: "stopped", output: "Stopped before execution; no action was performed.", summary: "Stopped before execution", activeWindow, lastFrame, lastUiTree };
  }

  traceSafetyDone("allowed");
  const isOsInputTool = mode === "act" && OS_INPUT_TOOLS.has(call.name);
  const shouldVerify =
    mode === "act" && overfly.isTauriRuntime() && VERIFIED_ACT_TOOLS.has(call.name);

  const t0 = performance.now();
  const stepLabel = describeToolAction(call);
  callbacks.onStepStatus?.(stepPrefix ? `${stepPrefix}${stepLabel}` : stepLabel);
  try {
    // Capture <2ms pre-action baseline around the target coordinate for 3-signal local verification
    let baseline = null;
    let actionRoi: { x: number; y: number } | null = null;
    if (shouldVerify) {
      actionRoi = resolveActionRoi(call, activeWindow, lastFrame, lastUiTree);
      baseline = await overfly.captureActionBaseline(actionRoi.x, actionRoi.y).catch(() => null);
    }

    // Update live Skydive HUD target ring + action banner right before OS clicks/typing
    if (mode === "act" && overfly.isTauriRuntime() && lastFrame && !OVERLAY_TOOLS.has(call.name)) {
      const borderRect =
        selectedWindow && !selectedWindow.blocked_reason
          ? selectedWindow.rect
          : {
              x: lastFrame.origin_x + 3,
              y: lastFrame.origin_y + 3,
              width: Math.max(100, lastFrame.logical_width - 6),
              height: Math.max(100, lastFrame.logical_height - 6),
            };
      const liveShapes: OverlayShape[] = [
        {
          type: "box",
          x: borderRect.x,
          y: borderRect.y,
          width: borderRect.width,
          height: borderRect.height,
          color: "#38BDF8",
        },
      ];
      if (
        actionRoi &&
        (call.name === "click" || call.name === "click_element" || call.name === "click_point")
      ) {
        liveShapes.push({
          type: "circle",
          x: actionRoi.x,
          y: actionRoi.y,
          radius: 22,
          label: stepLabel.replace(/\.\.\.$/, ""),
          color: "#F59E0B",
        });
      }
      // Omit floating banner during Act mode — SKYDIVE's own command bar displays live step + Esc cleanly with zero overlap.
      await overfly
        .setOverlayShapes(liveShapes, undefined, "act")
        .catch(() => {});
    }

    // Escape may arrive during baseline/overlay work; check again immediately before OS action.
    if (callbacks.isAborted()) {
      traceSafetyDone("stopped");
      return { status: "stopped", output: "Stopped before execution; no action was performed.", summary: "Stopped before execution", activeWindow, lastFrame, lastUiTree };
    }

    // Arm low-level physical takeover hooks ONLY during actual OS actuation
    if (isOsInputTool && overfly.isTauriRuntime()) {
      await overfly.setTurnActive(true);
    }

    if ((call.name === "click" || call.name === "click_point") && call.args.element_index === undefined) {
      const frameError = validateCoordinateFrame(
        call.args.frame_id,
        lastFrame,
        params.getLatestStreamFrameId?.() ?? params.latestStreamFrameId,
      );
      if (frameError) {
        if (isOsInputTool && overfly.isTauriRuntime()) await overfly.setTurnActive(false).catch(() => {});
        traceSafetyDone("blocked");
        return { status: "blocked", output: frameError, summary: frameError, activeWindow, lastFrame, lastUiTree };
      }
    }

    actionStartedAt = performance.now();
    const exec = await executeToolCall(
      call,
      mode,
      activeWindow,
      lastFrame,
      {
        onFrame: (f) => {
          lastFrame = f;
          callbacks.onFrame(f);
        },
        onSomPreview: callbacks.onSomPreview,
        onUiTree: (t) => {
          lastUiTree = t;
          callbacks.onTraceEvent?.("ui_inspect", {
            tool: call.name,
            outcome: t.truncated ? "truncated" : "complete",
            durationMs: t.capture_ms,
            elementCount: t.elements.length,
            nodesVisited: t.nodes_visited,
            truncated: t.truncated,
          });
          callbacks.onUiTree(t);
        },
        onOverlayPreview: callbacks.onOverlayPreview,
      },
      {
        turnShapes,
        generationId,
        lastUiTree,
        isAborted: callbacks.isAborted,
        onActiveWindowChange: (w) => {
          activeWindow = w;
        },
      },
    );
    callbacks.onTraceEvent?.("action", {
      tool: call.name,
      outcome: "success",
      durationMs: actionStartedAt === null ? 0 : performance.now() - actionStartedAt,
    });

    if (isOsInputTool && overfly.isTauriRuntime()) {
      await overfly.setTurnActive(false);
    }

    let finalOutput = exec.output;
    let finalSummary = exec.summary;

    if (baseline && !callbacks.isAborted()) {
      callbacks.onStepStatus?.(`Verifying · ${call.name}`);
      const verificationStartedAt = performance.now();
      const ver = await overfly.settleAndVerify(baseline, 420).catch(() => null);
      callbacks.onTraceEvent?.("verification", {
        tool: call.name,
        outcome: ver?.verdict === "confirmed" ? "confirmed" : ver ? "no_visible_change" : "error",
        durationMs: performance.now() - verificationStartedAt,
      });
      if (ver) {
        if (ver.verdict === "confirmed") {
          const tag = `Verified (${ver.signals.join(", ")}, ${ver.settle_ms}ms)`;
          finalSummary = `${finalSummary} · ${tag}`;
          finalOutput = `${finalOutput}\n[${tag}]`;
        } else {
          const tag = `No visible UI change detected (${ver.settle_ms}ms)`;
          finalSummary = `${finalSummary} · ${tag}`;
          finalOutput = `${finalOutput}\n[Warning: ${tag}. Call observe() to check screen state.]`;
        }
      }
    } else {
      callbacks.onTraceEvent?.("verification", {
        tool: call.name,
        outcome: callbacks.isAborted() ? "stopped" : "not_applicable",
      });
    }

    callbacks.onLog({
      kind: OVERLAY_TOOLS.has(call.name) ? "overlay" : "tool",
      title: `${titlePrefix}${call.name}`,
      detail: finalSummary,
      latencyMs: Math.round(performance.now() - t0),
      mode,
    });

    const resultStatus = exec.output ? (() => {
      try {
        const parsed = JSON.parse(exec.output) as { status?: string };
        return ["failed", "ambiguous", "unverified"].includes(parsed.status ?? "")
          ? parsed.status as "failed" | "ambiguous" | "unverified"
          : "ok";
      } catch { return "ok"; }
    })() : "ok";
    return {
      status: resultStatus,
      verificationStatus: resultStatus,
      output: finalOutput,
      summary: finalSummary,
      imageDataUrl: exec.imageDataUrl,
      activeWindow,
      lastFrame,
      lastUiTree,
    };
  } catch (err) {
    if (isOsInputTool && overfly.isTauriRuntime()) {
      await overfly.setTurnActive(false);
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    if (actionStartedAt !== null) {
      callbacks.onTraceEvent?.("action", {
        tool: call.name,
        outcome: /emergency stop|physical escape|human takeover|locked|stale generation/i.test(errMsg) ? "stopped" : "error",
        durationMs: performance.now() - actionStartedAt,
      });
    }
    if (!safetyRecorded) traceSafetyDone("error");
    callbacks.onLog({
      kind: "error",
      title: `${titlePrefix}${call.name} failed`,
      detail: errMsg,
      latencyMs: Math.round(performance.now() - t0),
      mode,
    });
    const isFatalStop =
      /emergency stop|physical escape|human takeover|locked|stale generation/i.test(errMsg);
    return {
      status: isFatalStop ? "stopped" : "error",
      output: `Error: ${errMsg}`,
      summary: errMsg,
      activeWindow,
      lastFrame,
      lastUiTree,
    };
  }
}

export async function runAgentTurn(input: AgentRunInput): Promise<void> {
  const { prompt, mode, config, selectedWindow, callbacks } = input;

  // 0. Fast-path unambiguous instant local commands (<20ms, zero LLM call)
  const instant = await tryInstantCommand(prompt, mode, selectedWindow);
  if (instant.handled) {
    if (instant.summary?.toLowerCase().includes("cleared")) {
      callbacks.onOverlayPreview([]);
    }
    callbacks.onLog({
      kind: "tool",
      title: "Instant action",
      detail: instant.summary,
      latencyMs: instant.latencyMs,
      mode,
    });
    return;
  }

  // If the user has not connected Ollama or any cloud API key yet, open setup smoothly
  // instead of burning screenshot work and failing with a raw HTTP/auth error.
  if (input.needsAiSetup && input.onRequireSetup) {
    input.onRequireSetup();
    return;
  }

  const provider = PROVIDERS[config.provider];
  const compactForLocalModel =
    config.provider === "ollama" ||
    (config.provider === "custom" &&
      (config.customPreset === "lmstudio" ||
        /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(config.customBaseUrl.trim())));
  const repeatGuard = new RepeatClickGuard();

  let activeWindow: WindowInfo | null = selectedWindow;
  let lastFrame: CapturedFrame | null = null;
  let lastUiTree: UiTreeSnapshot | null = null;
  let initialImageDataUrl: string | undefined;
  let initialTreeText = "";
  let initialSomCount = 0;
  let initialCdpText = "";
  let openWindowsSummary = "";
  let matchingAppsSummary = "";
  let monitorsSummary = "";
  let cdpConnected = false;
  let osName: string | undefined;

  const messages: AgentTurnMessage[] = [];
  const turnOverlayShapes: OverlayShape[] = [];
  let turnGenerationId: number | null = null;

  try {
    callbacks.onStepStatus?.("Inspecting open apps & screen...");
    // 1. Register generation-fenced turn & restore user's target window focus (so pill never traps focus)
    if (overfly.isTauriRuntime()) {
      const [snap, plat, cdpStatus, openWins, installedApps, monitors] = await Promise.all([
        overfly.beginSessionTurn(mode),
        overfly.getPlatformInfo().catch(() => null),
        overfly.cdpProbe().catch(() => null),
        overfly.listWindows().catch(() => []),
        overfly.listInstalledApps().catch(() => []),
        overfly.listMonitors().catch(() => []),
      ]);
      turnGenerationId = snap.generation_id;
      osName = plat?.os;
      cdpConnected = Boolean(cdpStatus?.connected);
      if (monitors.length > 1) {
        monitorsSummary = monitors
          .map(
            (m) =>
              `[${m.index}] ${m.rect.width}x${m.rect.height}@(${m.rect.x},${m.rect.y}) ${Math.round(m.scale_factor * 100)}%${m.is_primary ? " primary" : ""}`,
          )
          .join(" | ");
      }

      if (mode === "act") {
        if (selectedWindow && !selectedWindow.blocked_reason) {
          const focused = await overfly.activateWindow(selectedWindow.hwnd).catch(() => null);
          if (focused) activeWindow = focused;
        } else {
          const restored = await overfly.restoreTargetFocus().catch(() => null);
          if (restored && !restored.blocked_reason) activeWindow = restored;
        }
      }

      const visibleWins = openWins
        .filter((w) => !w.blocked_reason)
        .slice(0, 14)
        .map((w) => `hwnd=${w.hwnd} ${w.exe_name} "${w.title.slice(0, 48)}"${w.is_minimized ? " [minimized]" : ""}`);
      if (visibleWins.length > 0) {
        openWindowsSummary = visibleWins.join(" | ");
      }

      // Surface installed desktop GUI apps matching words from the user's prompt so the AI
      // knows what real GUI apps exist on this laptop (e.g. OpenCode Desktop IDE, Cursor, Spotify).
      const promptTokens = Array.from(
        new Set(
          prompt
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(
              (t) =>
                t.length >= 3 &&
                ![
                  "the",
                  "and",
                  "for",
                  "with",
                  "using",
                  "open",
                  "launch",
                  "start",
                  "create",
                  "make",
                  "build",
                  "app",
                  "can",
                  "you",
                  "please",
                  "this",
                  "that",
                  "from",
                  "into",
                ].includes(t),
            ),
        ),
      );
      if (promptTokens.length > 0 && installedApps.length > 0) {
        const matchedApps = installedApps
          .filter((a) => {
            const nameLower = a.name.toLowerCase();
            return promptTokens.some((tok) => nameLower.includes(tok) || tok.includes(nameLower));
          })
          .slice(0, 12)
          .map((a) => `${a.name} (${a.source})`);
        if (matchedApps.length > 0) {
          matchingAppsSummary = matchedApps.join(", ");
        }
      }
    }

    // 2. Single-call native observation: screen capture + EVENT_SYSTEM_FOREGROUND target + UIA + Set-of-Marks
    if (overfly.isTauriRuntime()) {
      if (selectedWindow && !selectedWindow.blocked_reason && mode === "act") {
        await overfly.setOverlayShapes(
          [
            {
              type: "box",
              x: selectedWindow.rect.x,
              y: selectedWindow.rect.y,
              width: selectedWindow.rect.width,
              height: selectedWindow.rect.height,
              color: "#38BDF8",
            },
          ],
          undefined,
          "act",
        );
      }

      try {
        const obs = await overfly.observeTarget({
          hwnd: selectedWindow && !selectedWindow.blocked_reason ? selectedWindow.hwnd : null,
          annotateSom: true,
        });
        lastFrame = obs.frame;
        if (obs.active_window && !obs.active_window.blocked_reason) {
          activeWindow = obs.active_window;
        }
        callbacks.onFrame(obs.frame);
        callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
        initialImageDataUrl = obs.som_data_url ?? obs.frame.data_url;
        initialSomCount = obs.som_count;

        // Always show a crisp, 100% transparent-interior edge outline around the active screen
        // or target window during Act mode (zero screen tint!).
        if (mode === "act") {
          const borderRect =
            selectedWindow && !selectedWindow.blocked_reason
              ? selectedWindow.rect
              : {
                  x: obs.frame.origin_x + 2,
                  y: obs.frame.origin_y + 2,
                  width: Math.max(100, obs.frame.logical_width - 4),
                  height: Math.max(100, obs.frame.logical_height - 4),
                };
          await overfly
            .setOverlayShapes(
              [
                {
                  type: "box",
                  x: borderRect.x,
                  y: borderRect.y,
                  width: borderRect.width,
                  height: borderRect.height,
                  color: "#38BDF8",
                },
              ],
              undefined,
              "act",
            )
            .catch(() => {});
        }
        if (obs.ui_tree) {
          lastUiTree = obs.ui_tree;
          callbacks.onUiTree(obs.ui_tree);
          initialTreeText = formatNormalizedUiTree(obs.ui_tree, obs.frame);
        }
        if (cdpConnected) {
          const cdpSnap = await overfly.cdpInspectPage().catch(() => null);
          if (cdpSnap) {
            initialCdpText = formatCdpSnapshot(cdpSnap, 2600);
          }
        }
      } catch (e) {
        callbacks.onLog({
          kind: "error",
          title: "Initial screen observation failed",
          detail: String(e),
          mode,
        });
      }
    }

    const targetSummary = selectedWindow
      ? `Selected window: hwnd=${selectedWindow.hwnd}, app=${selectedWindow.exe_name}, title="${selectedWindow.title}", rect=(${selectedWindow.rect.x},${selectedWindow.rect.y},${selectedWindow.rect.width}x${selectedWindow.rect.height})`
      : activeWindow
        ? `Full desktop (SKYDIVE HUD excluded). Active target window: hwnd=${activeWindow.hwnd}, app=${activeWindow.exe_name}, title="${activeWindow.title}", rect=(${activeWindow.rect.x},${activeWindow.rect.y},${activeWindow.rect.width}x${activeWindow.rect.height})`
        : "Full primary desktop (SKYDIVE HUD excluded).";

    const tools = getToolsForMode(mode, {
      cdpConnected,
      allowTerminals: config.allowDeveloperTerminals,
      compactForLocalModel,
    });

    let systemPrompt = buildSystemPrompt(mode, targetSummary, initialSomCount, {
      cdpConnected,
      allowTerminals: config.allowDeveloperTerminals,
      osName,
      compactForLocalModel,
    });
    if (
      mode === "act" &&
      /chrome.{0,30}profile|profile.{0,30}chrome/i.test(prompt)
    ) {
      systemPrompt += [
        "\nExact Chrome profile selection:",
        "- Call list_chrome_profiles and match the user's requested profile to an exact display name. Never use fuzzy app matching or assume Chrome's last-used profile.",
        "- If exactly one profile matches, call launch_chrome_profile with that exact name and wait for the resulting Chrome window. If no unique exact match exists, ask which listed profile the user means; do not launch a guessed profile.",
      ].join("\n");
    }

    const userTextParts = [prompt];
    if (monitorsSummary) {
      userTextParts.push(`\nConnected displays: ${monitorsSummary}`);
    }
    if (openWindowsSummary) {
      userTextParts.push(`\nOpen windows on this computer right now: ${openWindowsSummary}`);
    }
    if (matchingAppsSummary) {
      userTextParts.push(
        `\nMatching installed desktop GUI apps on this computer (prefer focusing or calling launch_app on these!): ${matchingAppsSummary}`,
      );
    }
    if (lastFrame) {
      userTextParts.push(
        `\nObserved frame: ${lastFrame.logical_width}x${lastFrame.logical_height} at origin (${lastFrame.origin_x},${lastFrame.origin_y})${initialSomCount > 0 ? ` with ${initialSomCount} numbered [id] Set-of-Marks tags` : " (sparse OS UIA — use screenshot pixels in normalized [0,1] or launch/CDP tools)"}.`,
      );
    }
    const isActiveBrowserWithCdp =
      Boolean(initialCdpText) &&
      Boolean(activeWindow?.exe_name) &&
      /chrome|msedge|brave|firefox/i.test(activeWindow?.exe_name ?? "");
    if (initialTreeText && !isActiveBrowserWithCdp) {
      userTextParts.push(
        `\nUI Automation controls (hwnd=${activeWindow?.hwnd ?? ""}; use element_index=[id] whenever listed):\n${initialTreeText}`,
      );
    }
    if (initialCdpText) {
      userTextParts.push(
        `\n${initialCdpText}\n(Use browser_type(index=N, text="...", submit=true) or browser_click(index=N) for the [cdp:N] webpage controls above!)`,
      );
    }

    messages.push({
      role: "user",
      text: userTextParts.join("\n"),
      imageDataUrl: initialImageDataUrl,
    });

    let narrationNudges = 0;
    let executedToolCount = 0;

    for (let step = 0; step < Math.min(config.maxStepsPerTurn, 20); step++) {
      if (callbacks.isAborted()) {
        callbacks.onLog({ kind: "safety", title: "Turn halted by user", mode });
        break;
      }

      callbacks.onStepStatus?.(`Step ${step + 1} · Thinking...`);
      const res = await provider.step({
        config,
        mode,
        systemPrompt,
        messages: prunePriorImages(messages),
        tools,
        onTextDelta: (partial) => {
          const clean = partial.replace(/\s+/g, " ").trim();
          if (clean) {
            const snippet = clean.length > 76 ? `…${clean.slice(-75)}` : clean;
            callbacks.onStepStatus?.(`Step ${step + 1} · ${snippet}`);
          }
        },
      });

      messages.push({
        role: "assistant",
        text: res.text,
        reasoningContent: res.reasoningContent,
        toolCalls: res.toolCalls,
      });

      // Auto-nudge retry: if an Act-mode model (especially local 7B-8B Ollama) narrates a tool
      // call in prose ("First, I will call `launch_app`...") with 0 toolCalls, nudge it once/twice
      // to emit the real tool call instead of exiting cleanly without doing anything.
      if (mode === "act" && res.toolCalls.length === 0 && narrationNudges < 2) {
        const narratedTool = detectNarratedToolIntent(res.text, tools, executedToolCount > 0);
        if (narratedTool !== null) {
          narrationNudges += 1;
          if (res.text) {
            callbacks.onLog({
              kind: "assistant",
              title: "Reasoning",
              detail: res.text,
              latencyMs: res.latencyMs,
              mode,
            });
          }
          const nudgeText = narratedTool
            ? `You described calling \`${narratedTool}\` in text instead of executing it. Do NOT explain or write prose — invoke the \`${narratedTool}\` tool call right now.`
            : "Do NOT describe what you plan to do in text — invoke the next tool call right now to perform the action.";
          messages.push({ role: "user", text: nudgeText });
          callbacks.onStepStatus?.(
            `Step ${step + 1} · Nudging model to invoke ${narratedTool || "tool"}...`,
          );
          continue;
        }
      }

      if (res.text) {
        callbacks.onLog({
          kind: "assistant",
          title: res.toolCalls.length ? "Reasoning" : "Response",
          detail: res.text,
          latencyMs: res.latencyMs,
          mode,
        });
      }

      if (res.toolCalls.length === 0) {
        break;
      }

      executedToolCount += res.toolCalls.length;

      for (const call of res.toolCalls) {
        const guarded = await runGuardedToolCall({
          call,
          mode,
          promptHint: prompt,
          confirmRiskyActions: config.confirmRiskyActions,
          selectedWindow,
          activeWindow,
          lastFrame,
          lastUiTree,
          repeatGuard,
          turnShapes: turnOverlayShapes,
          generationId: turnGenerationId,
          allowTerminals: config.allowDeveloperTerminals,
          stepPrefix: `Step ${step + 1} · `,
          callbacks,
        });
        activeWindow = guarded.activeWindow;
        lastFrame = guarded.lastFrame;
        lastUiTree = guarded.lastUiTree;

        if (guarded.status === "stopped") {
          return;
        }
        messages.push({
          role: "tool",
          toolCallId: call.id,
          toolName: call.name,
          text: guarded.output,
          imageDataUrl: guarded.imageDataUrl,
        });
        // A denial or emergency block cancels the rest of this model-emitted queue.
        if (shouldCancelQueuedActions(guarded.status)) {
          callbacks.onStepStatus?.(`Failed · ${guarded.summary || call.name} — queued actions cancelled.`);
          return;
        }
        if (["error", "failed", "ambiguous", "unverified"].includes(guarded.status)) {
          callbacks.onStepStatus?.(`Failed · ${call.name}: ${guarded.summary}`);
        }
      }
    }
  } finally {
    callbacks.onStepStatus?.(null);
    if (overfly.isTauriRuntime()) {
      await overfly.setTurnActive(false);
      if (turnGenerationId !== null) {
        await overfly.endSessionTurn(turnGenerationId);
      }
      if (mode === "act") {
        await overfly.clearOverlay();
        callbacks.onOverlayPreview([]);
      }
    }
  }
}

function resolveActionRoi(
  call: ToolCall,
  activeWindow: WindowInfo | null,
  lastFrame: CapturedFrame | null,
  lastUiTree: UiTreeSnapshot | null,
): { x: number; y: number } {
  const idx = asFiniteNumber(call.args.element_index);
  if (idx !== undefined && lastUiTree) {
    const el = lastUiTree.elements.find((e) => e.index === idx);
    if (el) {
      return {
        x: Math.round(el.rect.x + el.rect.width * 0.5),
        y: Math.round(el.rect.y + el.rect.height * 0.5),
      };
    }
  }
  const ax = asFiniteNumber(call.args.x) ?? asFiniteNumber(call.args.to_x);
  const ay = asFiniteNumber(call.args.y) ?? asFiniteNumber(call.args.to_y);
  if (ax !== undefined && ay !== undefined) {
    return {
      x: resolveAxisScreen(ax, lastFrame, "x"),
      y: resolveAxisScreen(ay, lastFrame, "y"),
    };
  }
  if (activeWindow) {
    return {
      x: Math.round(activeWindow.rect.x + activeWindow.rect.width * 0.5),
      y: Math.round(activeWindow.rect.y + activeWindow.rect.height * 0.5),
    };
  }
  return {
    x: resolveAxisScreen(0.5, lastFrame, "x"),
    y: resolveAxisScreen(0.5, lastFrame, "y"),
  };
}

/**
 * Converts either normalized [0.0, 1.0] coordinates (preferred) OR legacy screenshot pixel
 * coordinates (> 1.0) into absolute physical screen coordinates on the observed frame.
 */
function resolveAxisScreen(
  val: number,
  frame: CapturedFrame | null,
  axis: "x" | "y",
): number {
  const origin = axis === "x" ? (frame?.origin_x ?? 0) : (frame?.origin_y ?? 0);
  const logical = axis === "x" ? (frame?.logical_width ?? 1920) : (frame?.logical_height ?? 1080);
  const captured = axis === "x" ? (frame?.width ?? logical) : (frame?.height ?? logical);

  if (val >= 0 && val <= 1) {
    return Math.round(origin + val * logical);
  }
  const ratio = captured > 0 ? logical / captured : 1;
  return Math.round(origin + val * ratio);
}

function resolveSpan(val: number, frame: CapturedFrame | null, axis: "x" | "y"): number {
  const logical = axis === "x" ? (frame?.logical_width ?? 1920) : (frame?.logical_height ?? 1080);
  const captured = axis === "x" ? (frame?.width ?? logical) : (frame?.height ?? logical);
  if (val >= 0 && val <= 1) {
    return Math.max(12, Math.round(val * logical));
  }
  const ratio = captured > 0 ? logical / captured : 1;
  return Math.max(12, Math.round(val * ratio));
}

export async function executeToolCall(
  call: ToolCall,
  mode: AgentMode,
  activeWindow: WindowInfo | null,
  lastFrame: CapturedFrame | null,
  callbacks: Pick<AgentRunCallbacks, "onFrame" | "onSomPreview" | "onUiTree" | "onOverlayPreview">,
  ctx?: {
    turnShapes?: OverlayShape[];
    generationId?: number | null;
    lastUiTree?: UiTreeSnapshot | null;
    isAborted?: () => boolean;
    onActiveWindowChange?: (win: WindowInfo) => void;
  },
): Promise<{ output: string; summary: string; imageDataUrl?: string }> {
  const a = call.args;
  const expectedGeneration = ctx?.generationId ?? null;
  const targetHwnd = asFiniteNumber(a.hwnd) ?? activeWindow?.hwnd;
  const accentColor = mode === "guide" ? "#38BDF8" : "#F59E0B";
  const bannerDefault =
    mode === "guide"
      ? "SKYDIVE GUIDE — CLICK CLEAR OR PRESS ESC×2"
      : undefined;

  const refreshSnapshotElement = async (rawId: unknown) => {
    const prior = parseSnapshotElementId(rawId, ctx?.lastUiTree ?? null);
    if (!prior) throw new Error("Rejected element id from an old UI snapshot; inspect again.");
    if (!targetHwnd) throw new Error("Cannot revalidate UI element without a target window.");
    const fresh = await overfly.getUiTree(targetHwnd, 300, true);
    const match = findFreshSemanticMatch(prior.element.name, prior.element.control_type, fresh.elements);
    if (!match) throw new Error(`UI element ${JSON.stringify(prior.element.name)} changed, is disabled/offscreen, or is ambiguous; inspect again.`);
    callbacks.onUiTree(fresh);
    return { index: match.index, element: match, snapshotId: fresh.snapshot_id };
  };

  const pushAndDrawOverlay = async (newShapes: OverlayShape[], banner?: string) => {
    const shapes = ctx?.turnShapes ? [...ctx.turnShapes, ...newShapes].slice(-12) : newShapes;
    if (ctx?.turnShapes) {
      ctx.turnShapes.length = 0;
      ctx.turnShapes.push(...shapes);
    }
    await overfly.setOverlayShapes(shapes, banner ?? bannerDefault, mode);
    callbacks.onOverlayPreview(shapes);
    return shapes.length;
  };

  switch (call.name) {
    case "list_windows": {
      const wins = await overfly.listWindows();
      const compact = wins
        .filter((w) => !w.blocked_reason)
        .map((w) => ({
          hwnd: w.hwnd,
          exe: w.exe_name,
          title: w.title,
          rect: w.rect,
        }));
      return {
        summary: `Found ${compact.length} accessible windows`,
        output: JSON.stringify(compact),
      };
    }

    case "find_installed_apps": {
      const q = String(a.query ?? "").trim().toLowerCase();
      const refresh = a.refresh === true;
      const [wins, apps, clis] = await Promise.all([
        overfly.listWindows().catch(() => []),
        overfly.listInstalledApps(refresh).catch(() => []),
        overfly.terminalProbeClis().catch(() => []),
      ]);
      const matchingWins = wins
        .filter(
          (w) =>
            !w.blocked_reason &&
            (!q || w.exe_name.toLowerCase().includes(q) || w.title.toLowerCase().includes(q)),
        )
        .slice(0, 15)
        .map((w) => ({ hwnd: w.hwnd, exe: w.exe_name, title: w.title }));
      const matchingApps = apps
        .filter((app) => !q || app.name.toLowerCase().includes(q) || app.target.toLowerCase().includes(q))
        .slice(0, 25)
        .map((app) => ({ name: app.name, source: app.source }));
      const matchingClis = clis
        .filter((c) => c.available && (!q || c.name.toLowerCase().includes(q)))
        .map((c) => c.name);
      return {
        summary: `PC inventory${q ? ` ("${q}")` : ""}: ${matchingWins.length} open, ${matchingApps.length} desktop apps, ${matchingClis.length} CLIs`,
        output: JSON.stringify({
          open_windows: matchingWins,
          installed_desktop_gui_apps: matchingApps,
          installed_clis_fallback: matchingClis,
        }),
      };
    }

    case "zoom_inspect": {
      const sx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      const radiusPx = Math.max(80, Math.min(560, Math.round(asFiniteNumber(a.radius_px) ?? 220)));
      const zoomed = await overfly.captureZoomCrop({
        x: sx,
        y: sy,
        radiusPx,
        outSize: 768,
        jpegQuality: 86,
      });
      callbacks.onFrame(zoomed);
      return {
        summary: `Zoomed ${zoomed.logical_width}×${zoomed.logical_height} region at (${sx}, ${sy}) in ${zoomed.capture_ms}ms`,
        output: `Crop-Zoom active: magnified (${zoomed.origin_x},${zoomed.origin_y}) ${zoomed.logical_width}x${zoomed.logical_height}px with 4x4 grid (lines at 0.25, 0.50, 0.75; amber center=0.50,0.50). Normalized (x, y) in your next click/circle call now maps inside this zoomed crop! Call observe() to return to full view.`,
        imageDataUrl: zoomed.data_url,
      };
    }

    case "observe": {
      const obs = await overfly.observeTarget({
        hwnd: asFiniteNumber(a.hwnd) ?? null,
        annotateSom: true,
      });
      callbacks.onFrame(obs.frame);
      callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
      if (obs.active_window && !obs.active_window.blocked_reason) {
        ctx?.onActiveWindowChange?.(obs.active_window);
      }
      let treeBlock = "";
      if (obs.ui_tree) {
        callbacks.onUiTree(obs.ui_tree);
        const formatted = formatNormalizedUiTree(obs.ui_tree, obs.frame);
        const diff = obs.ui_tree.diff_summary ? `Diff:\n${obs.ui_tree.diff_summary}\n` : "";
        treeBlock = `\nTarget (${obs.active_window?.exe_name ?? "window"}, hwnd=${obs.ui_tree.hwnd}):\n${diff}${formatted}`;
      }
      let cdpBlock = "";
      try {
        const cdpStatus = await overfly.cdpProbe();
        if (cdpStatus.connected) {
          const snap = await overfly.cdpInspectPage();
          cdpBlock = `\n\n${formatCdpSnapshot(snap, 2600)}`;
        }
      } catch {
        // CDP optional
      }
      return {
        summary: `Observed (${obs.frame.width}×${obs.frame.height}, ${obs.som_count} SoM tags${cdpBlock ? " + CDP DOM" : ""}, ${obs.frame.capture_ms}ms)`,
        output: `Observed frame_id=${obs.frame.id}: ${obs.frame.logical_width}x${obs.frame.logical_height} (${obs.som_count} numbered [id] tags). Coordinate clicks must echo this exact frame_id.${treeBlock}${cdpBlock}`,
        imageDataUrl: obs.som_data_url ?? obs.frame.data_url,
      };
    }

    case "observe_window": {
      if (!targetHwnd) throw new Error("hwnd is required for observe_window");
      const obs = await overfly.observeTarget({ hwnd: targetHwnd, annotateSom: true });
      callbacks.onFrame(obs.frame);
      callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
      if (obs.active_window) ctx?.onActiveWindowChange?.(obs.active_window);
      let treeText = "";
      if (obs.ui_tree) {
        callbacks.onUiTree(obs.ui_tree);
        const formatted = formatNormalizedUiTree(obs.ui_tree, obs.frame);
        treeText = obs.ui_tree.diff_summary ? `${obs.ui_tree.diff_summary}\n${formatted}` : formatted;
      }
      return {
        summary: `Observed hwnd ${targetHwnd} (${obs.som_count} SoM tags, ${obs.frame.capture_ms}ms)`,
        output: treeText || `Captured window ${targetHwnd}.`,
        imageDataUrl: obs.som_data_url ?? obs.frame.data_url,
      };
    }

    case "observe_desktop": {
      const obs = await overfly.observeTarget({ hwnd: null, annotateSom: true });
      callbacks.onFrame(obs.frame);
      callbacks.onSomPreview?.(obs.som_data_url ?? null, obs.som_count);
      if (obs.active_window && !obs.active_window.blocked_reason) {
        ctx?.onActiveWindowChange?.(obs.active_window);
      }
      let fgTree = "";
      if (obs.ui_tree) {
        callbacks.onUiTree(obs.ui_tree);
        fgTree = `\nForeground (${obs.active_window?.exe_name ?? ""}, hwnd=${obs.ui_tree.hwnd}):\n${formatNormalizedUiTree(obs.ui_tree, obs.frame)}`;
      }
      return {
        summary: `Captured desktop (${obs.frame.width}×${obs.frame.height}, ${obs.som_count} SoM tags, ${obs.frame.capture_ms}ms)`,
        output: `Captured primary desktop (${obs.frame.logical_width}x${obs.frame.logical_height}).${fgTree}`,
        imageDataUrl: obs.som_data_url ?? obs.frame.data_url,
      };
    }

    case "circle": {
      const idx = asFiniteNumber(a.element_index);
      let cx: number;
      let cy: number;
      let radius = Math.max(14, asFiniteNumber(a.radius_px) ?? 26);
      if (idx !== undefined && targetHwnd) {
        const rect = await overfly.locateElement(targetHwnd, idx);
        cx = Math.round(rect.x + rect.width * 0.5);
        cy = Math.round(rect.y + rect.height * 0.5);
        radius = Math.max(18, Math.min(90, Math.round(Math.max(rect.width, rect.height) * 0.55)));
      } else {
        cx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
        cy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      }
      const shape: OverlayShape = {
        type: "circle",
        x: cx,
        y: cy,
        radius,
        label: typeof a.label === "string" ? a.label : undefined,
        color: accentColor,
      };
      const total = await pushAndDrawOverlay([shape]);
      return {
        summary: `Circled ${idx !== undefined ? `element [${idx}]` : `(${cx}, ${cy})`} (${total} active)`,
        output: `Drew cyan focus ring at (${cx}, ${cy}).`,
      };
    }

    case "box": {
      const idx = asFiniteNumber(a.element_index);
      let bx: number;
      let by: number;
      let bw: number;
      let bh: number;
      if (idx !== undefined && targetHwnd) {
        const rect = await overfly.locateElement(targetHwnd, idx);
        bx = rect.x - 3;
        by = rect.y - 3;
        bw = Math.max(18, rect.width + 6);
        bh = Math.max(18, rect.height + 6);
      } else {
        bx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.4, lastFrame, "x");
        by = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.4, lastFrame, "y");
        bw = resolveSpan(asFiniteNumber(a.width) ?? 0.1, lastFrame, "x");
        bh = resolveSpan(asFiniteNumber(a.height) ?? 0.06, lastFrame, "y");
      }
      const shape: OverlayShape = {
        type: "box",
        x: bx,
        y: by,
        width: bw,
        height: bh,
        label: typeof a.label === "string" ? a.label : undefined,
        color: accentColor,
      };
      const total = await pushAndDrawOverlay([shape]);
      return {
        summary: `Highlighted box ${idx !== undefined ? `on [${idx}]` : `at (${bx}, ${by})`} (${total} active)`,
        output: `Drew highlight box (${bw}x${bh}) at (${bx}, ${by}).`,
      };
    }

    case "arrow": {
      const x1 = resolveAxisScreen(asFiniteNumber(a.from_x) ?? 0.4, lastFrame, "x");
      const y1 = resolveAxisScreen(asFiniteNumber(a.from_y) ?? 0.4, lastFrame, "y");
      const x2 = resolveAxisScreen(asFiniteNumber(a.to_x) ?? 0.5, lastFrame, "x");
      const y2 = resolveAxisScreen(asFiniteNumber(a.to_y) ?? 0.5, lastFrame, "y");
      const shape: OverlayShape = {
        type: "arrow",
        from_x: x1,
        from_y: y1,
        to_x: x2,
        to_y: y2,
        label: typeof a.label === "string" ? a.label : undefined,
        color: accentColor,
      };
      const total = await pushAndDrawOverlay([shape]);
      return {
        summary: `Drew arrow (${x1},${y1}) → (${x2},${y2}) (${total} active)`,
        output: `Drew arrow to (${x2}, ${y2}).`,
      };
    }

    case "label": {
      const lx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const ly = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      const text = String(a.text ?? a.label ?? "Here");
      const shape: OverlayShape = {
        type: "label",
        x: lx,
        y: ly,
        text,
        color: accentColor,
      };
      const total = await pushAndDrawOverlay([shape]);
      return {
        summary: `Placed label "${text.slice(0, 32)}" (${total} active)`,
        output: `Placed label "${text}" at (${lx}, ${ly}).`,
      };
    }

    case "annotate_screen":
    case "highlight_overlay": {
      const shapes: OverlayShape[] = [];
      const rawList = Array.isArray(a.shapes) ? a.shapes : Array.isArray(a.boxes) ? a.boxes : [];
      for (const item of rawList.slice(0, 12)) {
        if (!item || typeof item !== "object") continue;
        const s = item as Record<string, unknown>;
        const kind = String(s.type ?? "box").toLowerCase();
        if (kind === "circle") {
          shapes.push({
            type: "circle",
            x: resolveAxisScreen(asFiniteNumber(s.x) ?? 0.5, lastFrame, "x"),
            y: resolveAxisScreen(asFiniteNumber(s.y) ?? 0.5, lastFrame, "y"),
            radius: Math.max(10, asFiniteNumber(s.radius_px) ?? asFiniteNumber(s.radius) ?? 26),
            label: typeof s.label === "string" ? s.label : undefined,
            color: accentColor,
          });
        } else if (kind === "arrow") {
          shapes.push({
            type: "arrow",
            from_x: resolveAxisScreen(asFiniteNumber(s.from_x) ?? 0.4, lastFrame, "x"),
            from_y: resolveAxisScreen(asFiniteNumber(s.from_y) ?? 0.4, lastFrame, "y"),
            to_x: resolveAxisScreen(asFiniteNumber(s.to_x) ?? 0.5, lastFrame, "x"),
            to_y: resolveAxisScreen(asFiniteNumber(s.to_y) ?? 0.5, lastFrame, "y"),
            label: typeof s.label === "string" ? s.label : undefined,
            color: accentColor,
          });
        } else if (kind === "label") {
          shapes.push({
            type: "label",
            x: resolveAxisScreen(asFiniteNumber(s.x) ?? 0.5, lastFrame, "x"),
            y: resolveAxisScreen(asFiniteNumber(s.y) ?? 0.5, lastFrame, "y"),
            text: String(s.text ?? s.label ?? "Here"),
            color: accentColor,
          });
        } else {
          shapes.push({
            type: "box",
            x: resolveAxisScreen(asFiniteNumber(s.x) ?? 0, lastFrame, "x"),
            y: resolveAxisScreen(asFiniteNumber(s.y) ?? 0, lastFrame, "y"),
            width: resolveSpan(asFiniteNumber(s.width) ?? 0.08, lastFrame, "x"),
            height: resolveSpan(asFiniteNumber(s.height) ?? 0.05, lastFrame, "y"),
            label: typeof s.label === "string" ? s.label : undefined,
            color: accentColor,
          });
        }
      }
      const banner = typeof a.banner === "string" ? a.banner : bannerDefault;
      await pushAndDrawOverlay(shapes, banner);
      return {
        summary: `Drew ${shapes.length} vector overlay shape(s)`,
        output: `Displayed ${shapes.length} on-screen annotation(s).`,
      };
    }

    case "clear":
    case "clear_annotations": {
      if (ctx?.turnShapes) ctx.turnShapes.length = 0;
      await overfly.clearOverlay();
      callbacks.onOverlayPreview([]);
      return {
        summary: "Cleared screen annotations",
        output: "Cleared all overlays.",
      };
    }

    case "ui_act": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const postconditionType = typeof a.postcondition_type === "string" ? a.postcondition_type : undefined;
      const postconditionValue = typeof a.postcondition_value === "string" ? a.postcondition_value : "";
      let postcondition: Postcondition | undefined;
      if (postconditionType === "window_focused") postcondition = { type: "window_focused", window: postconditionValue };
      else if (postconditionType === "element_exists") postcondition = { type: "element_exists", name: postconditionValue || String(a.name ?? ""), control_type: typeof a.control_type === "string" ? a.control_type : undefined };
      else if (postconditionType === "element_value_equals") postcondition = { type: "element_value_equals", name: String(a.name ?? ""), value: postconditionValue || String(a.text ?? ""), control_type: typeof a.control_type === "string" ? a.control_type : undefined };
      else if (postconditionType === "element_gone") postcondition = { type: "element_gone", name: postconditionValue || String(a.name ?? ""), control_type: typeof a.control_type === "string" ? a.control_type : undefined };
      else if (postconditionType === "url_contains") postcondition = { type: "url_contains", value: postconditionValue };
      else if (postconditionType === "new_item_contains") postcondition = { type: "new_item_contains", value: postconditionValue };
      const result = await runUiAct({
        window: String(a.window ?? ""),
        name: String(a.name ?? ""),
        controlType: typeof a.control_type === "string" ? a.control_type : undefined,
        action: a.action as "click" | "double_click" | "right_click" | "select" | "toggle" | "expand" | "scroll_until_found" | "drag" | "type" | "clear_and_type" | "press_keys" | "read",
        text: typeof a.text === "string" ? a.text : undefined,
        keys: Array.isArray(a.keys) ? a.keys.filter((key): key is string => typeof key === "string") : undefined,
        destination: typeof a.destination === "string" ? a.destination : undefined,
        parentHint: typeof a.parent_hint === "string" ? a.parent_hint : undefined,
        postcondition,
      }, {
        listWindows: () => overfly.listWindows(),
        inspect: (hwnd) => overfly.getUiTree(hwnd, 300, true),
        click: async (hwnd, _snapshotId, index, name, controlType, button = "left", count = 1) => {
          const message = await overfly.clickElement(hwnd, index, button, count, expectedGeneration, name, controlType);
          return { message, invoked: message.startsWith("Invoked element") };
        },
        clickPhysical: (hwnd, _snapshotId, index, name, controlType) => overfly.clickElement(
          hwnd, index, "left", 1, expectedGeneration, name, controlType, true,
        ),
        setValue: (hwnd, index, text) => overfly.setElementValue(hwnd, index, text, expectedGeneration),
        focusAndType: async (hwnd, _snapshotId, index, name, controlType, text) => {
          await overfly.clickElement(hwnd, index, "left", 1, expectedGeneration, name, controlType);
          await overfly.typeText(text, hwnd, expectedGeneration);
        },
        read: (hwnd, index) => overfly.readElementValue(hwnd, index).catch(() => null),
        key: (hwnd, key) => overfly.pressKey(key, hwnd, expectedGeneration),
        scroll: (hwnd, deltaY) => overfly.scrollAt({ hwnd, x: 0, y: 0, deltaX: 0, deltaY, expectedGeneration }),
        drag: (hwnd, from, to) => overfly.dragPoints({ hwnd, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, expectedGeneration }),
        verifyPostcondition: async (condition, hwnd, before, after) => {
          const windowList = await overfly.listWindows().catch(() => []);
          const focused = windowList.find((item) => item.is_foreground);
          const elements = await Promise.all(after.elements.map(async (item) => ({
            name: item.name,
            control_type: item.control_type,
            value: condition.type === "element_value_equals" && item.name === condition.name
              ? await overfly.readElementValue(hwnd, item.index).catch(() => null)
              : null,
          })));
          const beforeKeys = new Set(before.elements.map((item) => `${item.control_type}:${item.name}`));
          const newItems = after.elements.filter((item) => !beforeKeys.has(`${item.control_type}:${item.name}`)).map((item) => item.name);
          let url: string | null = null;
          if (condition.type === "url_contains") url = (await overfly.cdpInspectPage().catch(() => null))?.url ?? null;
          if (condition.type === "new_item_contains") {
            const page = await overfly.cdpInspectPage().catch(() => null);
            if (page?.text_excerpt) newItems.push(page.text_excerpt);
          }
          return verifyPostcondition(condition, {
            focusedWindow: focused ? `${focused.title} ${focused.exe_name}` : null,
            elements,
            url,
            newItems,
          });
        },
      });
      return { summary: `${result.status}: ${result.message}`, output: JSON.stringify(result) };
    }

    case "click": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const button = (a.button as "left" | "right" | "middle") ?? "left";
      const clickCount = asFiniteNumber(a.click_count) ?? 1;
      const snapshotTarget = a.element_index !== undefined ? await refreshSnapshotElement(a.element_index) : null;
      if (snapshotTarget?.element.is_password) throw new Error("Password fields are blocked; no click was performed.");
      const idx = snapshotTarget?.index;
      const isBrowserTarget =
        Boolean(activeWindow?.exe_name) &&
        /chrome|msedge|brave|firefox/i.test(activeWindow?.exe_name ?? "");
      if (idx !== undefined && targetHwnd) {
        const uiEl = snapshotTarget?.element;
        const uiIsRootContainer =
          !uiEl || /^(document|pane|window|group)$/i.test(uiEl.control_type);
        if (isBrowserTarget && uiIsRootContainer && button === "left" && clickCount === 1) {
          const cdp = await overfly.cdpProbe().catch(() => null);
          if (cdp?.connected) {
            const msg = await overfly.cdpClick(idx, undefined, expectedGeneration);
            await sleepMs(350);
            const snap = await overfly.cdpInspectPage().catch(() => null);
            return {
              summary: msg,
              output: snap ? `${msg}\n\n${formatCdpSnapshot(snap, 2600)}` : msg,
            };
          }
        }
        const msg = await overfly.clickElement(
          targetHwnd,
          idx,
          button,
          clickCount,
          expectedGeneration,
          snapshotTarget?.element.name,
          snapshotTarget?.element.control_type,
        );
        return { summary: msg, output: msg };
      }
      const sx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      await overfly.clickPoint({
        hwnd: undefined,
        x: sx,
        y: sy,
        relativeToWindow: false,
        button,
        clickCount,
        expectedGeneration,
      });
      return {
        summary: `Clicked (${sx}, ${sy})`,
        output: `Clicked screen point (${sx}, ${sy}).`,
      };
    }

    case "click_element": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      if (!targetHwnd) throw new Error("hwnd is required for click_element");
      const snapshotTarget = await refreshSnapshotElement(a.element_index);
      const idx = snapshotTarget.index;
      const msg = await overfly.clickElement(
        targetHwnd,
        idx,
        (a.button as "left" | "right" | "middle") ?? "left",
        asFiniteNumber(a.click_count) ?? 1,
        expectedGeneration,
        snapshotTarget?.element.name,
        snapshotTarget?.element.control_type,
      );
      return { summary: msg, output: msg };
    }

    case "click_point": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const sx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      await overfly.clickPoint({
        hwnd: undefined,
        x: sx,
        y: sy,
        relativeToWindow: false,
        button: (a.button as "left" | "right" | "middle") ?? "left",
        clickCount: asFiniteNumber(a.click_count) ?? 1,
        expectedGeneration,
      });
      return {
        summary: `Clicked screen (${sx}, ${sy})`,
        output: `Clicked screen point (${sx}, ${sy}).`,
      };
    }

    case "move_mouse": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const sx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      await overfly.moveMouse({
        hwnd: undefined,
        x: sx,
        y: sy,
        relativeToWindow: false,
        expectedGeneration,
      });
      return {
        summary: `Moved pointer to (${sx}, ${sy})`,
        output: `Moved pointer to (${sx}, ${sy}).`,
      };
    }

    case "set_element_value": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      if (!targetHwnd) throw new Error("hwnd is required for set_element_value");
      const snapshotTarget = await refreshSnapshotElement(a.element_index);
      if (snapshotTarget.element.is_password) throw new Error("Password fields are blocked; no value was entered.");
      const idx = snapshotTarget.index;
      const val = String(a.value ?? "");
      await overfly.setElementValue(targetHwnd, idx, val, expectedGeneration);
      return {
        summary: `Set element [${idx}] value`,
        output: `Updated element [${idx}] value.`,
      };
    }

    case "type_text": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const text = String(a.text ?? "");
      const snapshotTarget = a.element_index !== undefined ? await refreshSnapshotElement(a.element_index) : null;
      if (snapshotTarget?.element.is_password) throw new Error("Password fields are blocked; no text was entered.");
      if (ctx?.lastUiTree?.elements.some((element) => element.is_password) && a.element_index === undefined) throw new Error("Password-entry context is blocked; no text was entered.");
      const idx = snapshotTarget?.index;
      const isBrowserTarget =
        Boolean(activeWindow?.exe_name) &&
        /chrome|msedge|brave|firefox/i.test(activeWindow?.exe_name ?? "");
      if (idx !== undefined && targetHwnd) {
        // On Chrome/Edge with CDP connected, UIA index 0 is usually the root Document/Pane
        // (clicking its center clicks empty whitespace!). Route non-editable UIA containers
        // directly to cdpType so [cdp:N] inputs are always typed accurately.
        const uiEl = snapshotTarget?.element;
        const uiIsEditable = Boolean(
          uiEl && /^(edit|combobox|searchbox|textbox)$/i.test(uiEl.control_type),
        );
        if (isBrowserTarget && !uiIsEditable) {
          const cdp = await overfly.cdpProbe().catch(() => null);
          if (cdp?.connected) {
            const submit = a.submit === true;
            const msg = await overfly.cdpType(
              idx,
              text,
              submit,
              true,
              undefined,
              expectedGeneration,
            );
            if (submit) await sleepMs(700);
            const snap = await overfly.cdpInspectPage().catch(() => null);
            const hint = submit
              ? ""
              : "\n(Note: submit=false — text was typed into the box but NOT submitted yet. Call browser_click on the submit/Add button or press_key('Return') to finish submitting.)";
            return {
              summary: msg,
              output: snap ? `${msg}${hint}\n\n${formatCdpSnapshot(snap, 2600)}` : `${msg}${hint}`,
            };
          }
        }
        try {
          await overfly.clickElement(
            targetHwnd,
            idx,
            "left",
            1,
            expectedGeneration,
            snapshotTarget?.element.name,
            snapshotTarget?.element.control_type,
          );
        } catch (locErr) {
          if (isBrowserTarget) {
            const cdp = await overfly.cdpProbe().catch(() => null);
            if (cdp?.connected) {
              const msg = await overfly.cdpType(
                idx,
                text,
                a.submit === true,
                true,
                undefined,
                expectedGeneration,
              );
              return { summary: msg, output: msg };
            }
          }
          throw locErr;
        }
      }
      // Auto-accelerate long or multi-line strings via save/restore clipboard paste (~90ms vs 7+s)
      const useFastPaste = text.length > 45 || text.includes("\n");
      if (useFastPaste) {
        await overfly.pasteRich(text, "text", targetHwnd, expectedGeneration);
      } else {
        await overfly.typeText(text, targetHwnd, expectedGeneration);
      }
      if (a.submit === true) {
        await overfly.pressKey("Return", targetHwnd, expectedGeneration);
      }
      return {
        summary: `${useFastPaste ? "Pasted" : "Typed"} ${text.length} char(s)${a.submit === true ? " + Enter" : ""}`,
        output: `${useFastPaste ? "Pasted" : "Typed"} text (${text.length} characters)${a.submit === true ? " and pressed Return" : ""}; payload omitted.`,
      };
    }

    case "paste":
    case "paste_text": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const text = String(a.text ?? "");
      const rawFmt = String(a.format ?? "text").toLowerCase();
      const fmt: "text" | "md" | "html" =
        rawFmt === "md" || rawFmt === "markdown" ? "md" : rawFmt === "html" ? "html" : "text";
      const snapshotTarget = a.element_index !== undefined ? await refreshSnapshotElement(a.element_index) : null;
      if (snapshotTarget?.element.is_password) throw new Error("Password fields are blocked; no content was pasted.");
      if (ctx?.lastUiTree?.elements.some((element) => element.is_password) && a.element_index === undefined) throw new Error("Focused password fields are blocked; no content was pasted.");
      const idx = snapshotTarget?.index;
      if (idx !== undefined && targetHwnd) {
        await overfly.clickElement(
          targetHwnd,
          idx,
          "left",
          1,
          expectedGeneration,
          snapshotTarget?.element.name,
          snapshotTarget?.element.control_type,
        );
      }
      const msg = await overfly.pasteRich(text, fmt, targetHwnd, expectedGeneration);
      return { summary: msg, output: msg };
    }

    case "press_key": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const key = String(a.key ?? "");
      if (ctx?.lastUiTree?.elements.some((element) => element.is_password)) throw new Error("Keyboard input is blocked while password fields are present in the observed UI.");
      await overfly.pressKey(key, targetHwnd, expectedGeneration);
      return {
        summary: "Sent keyboard input (key details redacted)",
        output: "Keyboard input sent." ,
      };
    }

    case "scroll": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const dir = String(a.direction ?? "down").toLowerCase();
      const amount = Math.max(1, Math.min(20, asFiniteNumber(a.amount) ?? 3));
      const deltaY = dir === "down" ? amount * 120 : dir === "up" ? -amount * 120 : 0;
      const deltaX = dir === "right" ? amount * 120 : dir === "left" ? -amount * 120 : 0;
      const sx =
        asFiniteNumber(a.x) !== undefined
          ? resolveAxisScreen(asFiniteNumber(a.x)!, lastFrame, "x")
          : activeWindow
            ? Math.round(activeWindow.rect.x + activeWindow.rect.width * 0.5)
            : resolveAxisScreen(0.5, lastFrame, "x");
      const sy =
        asFiniteNumber(a.y) !== undefined
          ? resolveAxisScreen(asFiniteNumber(a.y)!, lastFrame, "y")
          : activeWindow
            ? Math.round(activeWindow.rect.y + activeWindow.rect.height * 0.5)
            : resolveAxisScreen(0.5, lastFrame, "y");
      if (targetHwnd) {
        await overfly.activateWindow(targetHwnd, expectedGeneration);
      }
      await overfly.scrollAt({
        hwnd: undefined,
        x: sx,
        y: sy,
        deltaX,
        deltaY,
        relativeToWindow: false,
        expectedGeneration,
      });
      return {
        summary: `Scrolled ${dir} ${amount} notch(es) at (${sx}, ${sy})`,
        output: `Scrolled ${dir} (${amount} notches) at (${sx}, ${sy}).`,
      };
    }

    case "scroll_at": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const sx = resolveAxisScreen(asFiniteNumber(a.x) ?? 0.5, lastFrame, "x");
      const sy = resolveAxisScreen(asFiniteNumber(a.y) ?? 0.5, lastFrame, "y");
      await overfly.scrollAt({
        hwnd: undefined,
        x: sx,
        y: sy,
        deltaX: asFiniteNumber(a.delta_x) ?? 0,
        deltaY: asFiniteNumber(a.delta_y) ?? 120,
        relativeToWindow: false,
        expectedGeneration,
      });
      return {
        summary: `Scrolled (${a.delta_x ?? 0}, ${a.delta_y ?? 120}) at (${sx}, ${sy})`,
        output: `Scrolled at (${sx}, ${sy}).`,
      };
    }

    case "drag":
    case "drag_points": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const fx = resolveAxisScreen(asFiniteNumber(a.from_x) ?? 0.5, lastFrame, "x");
      const fy = resolveAxisScreen(asFiniteNumber(a.from_y) ?? 0.5, lastFrame, "y");
      const tx = resolveAxisScreen(asFiniteNumber(a.to_x) ?? 0.5, lastFrame, "x");
      const ty = resolveAxisScreen(asFiniteNumber(a.to_y) ?? 0.5, lastFrame, "y");
      await overfly.dragPoints({
        hwnd: undefined,
        fromX: fx,
        fromY: fy,
        toX: tx,
        toY: ty,
        relativeToWindow: false,
        expectedGeneration,
      });
      return {
        summary: `Dragged (${fx},${fy}) → (${tx},${ty})`,
        output: `Dragged from (${fx},${fy}) to (${tx},${ty}).`,
      };
    }

    case "wait": {
      const ms = Math.max(100, Math.min(5000, Math.round(asFiniteNumber(a.ms) ?? 900)));
      const started = performance.now();
      while (performance.now() - started < ms) {
        if (ctx?.isAborted?.()) {
          throw new Error("Wait cancelled by emergency stop");
        }
        await sleepMs(Math.min(50, Math.max(10, Math.round(ms - (performance.now() - started)))));
      }
      return {
        summary: `Waited ${ms}ms`,
        output: `Waited ${ms}ms for UI to settle.`,
      };
    }

    case "focus_window": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const h = asFiniteNumber(a.hwnd) ?? targetHwnd;
      if (!h) throw new Error("hwnd is required for focus_window");
      const info = await overfly.activateWindow(h, expectedGeneration);
      ctx?.onActiveWindowChange?.(info);
      return {
        summary: `Focused ${info.exe_name} — ${info.title}`,
        output: `Activated window hwnd=${info.hwnd} (${info.exe_name}: "${info.title}").`,
      };
    }

    case "window_control": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const rawAction = String(a.action ?? "").trim().toLowerCase();
      const validActions: overfly.WindowControlAction[] = [
        "minimize",
        "maximize",
        "restore",
        "snap_left",
        "snap_right",
        "close",
      ];
      if (!validActions.includes(rawAction as overfly.WindowControlAction)) {
        throw new Error(
          `Unsupported window_control action '${rawAction}'. Allowed: ${validActions.join(", ")}`,
        );
      }
      let h = asFiniteNumber(a.hwnd) ?? targetHwnd;
      if (!h) {
        const fg = await overfly.getForegroundWindow().catch(() => null);
        h = fg?.hwnd;
      }
      if (!h) throw new Error("No target window found; pass hwnd from list_windows");
      const msg = await overfly.windowControl(
        h,
        rawAction as overfly.WindowControlAction,
        expectedGeneration,
      );
      return {
        summary: msg,
        output: msg,
      };
    }

    case "open_folder": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const rawFolder = String(a.folder ?? "").trim().toLowerCase();
      const allowedFolders: overfly.StandardUserFolder[] = [
        "desktop",
        "downloads",
        "documents",
        "pictures",
        "home",
      ];
      if (!allowedFolders.includes(rawFolder as overfly.StandardUserFolder)) {
        throw new Error(
          `Unsupported folder '${rawFolder}'. Allowed: ${allowedFolders.join(", ")}`,
        );
      }
      const before = new Set((await overfly.listWindows().catch(() => [])).map((w) => w.hwnd));
      const res = await overfly.openFolder(
        rawFolder as overfly.StandardUserFolder,
        expectedGeneration,
      );
      const settled = await waitForWindowAndObserve({
        beforeHwnds: before,
        matchHint: "explorer",
        callbacks,
        onActiveWindowChange: ctx?.onActiveWindowChange,
      });
      return {
        summary: `${res}${settled.focused ? ` → focused ${settled.focused.exe_name}` : ""}`,
        output: `${res}${settled.text}`,
        imageDataUrl: settled.imageDataUrl,
      };
    }

    case "open_url": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const url = String(a.url ?? "");
      const browser = typeof a.browser === "string" && a.browser.trim() ? a.browser.trim() : undefined;
      const before = new Set((await overfly.listWindows().catch(() => [])).map((w) => w.hwnd));
      const res = await overfly.openUrl(url, browser, expectedGeneration);
      const settled = await waitForWindowAndObserve({
        beforeHwnds: before,
        matchHint: browser ?? "chrome",
        callbacks,
        onActiveWindowChange: ctx?.onActiveWindowChange,
      });
      return {
        summary: `${res}${settled.focused ? ` → focused ${settled.focused.exe_name}` : ""}`,
        output: `${res}${settled.text}`,
        imageDataUrl: settled.imageDataUrl,
      };
    }

    case "list_chrome_profiles": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const profiles = await overfly.listChromeProfiles();
      return {
        summary: `Found ${profiles.length} Chrome profile(s)`,
        output: profiles.map((profile) => `${profile.name} [${profile.directory}]`).join("\\n") || "No Chrome profiles were found.",
      };
    }

    case "launch_chrome_profile": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const profileName = String(a.profile_name ?? "").trim();
      const before = new Set((await overfly.listWindows().catch(() => [])).map((w) => w.hwnd));
      const result = await overfly.launchChromeProfile(profileName, expectedGeneration);
      const settled = await waitForWindowAndObserve({
        beforeHwnds: before,
        matchHint: "chrome",
        callbacks,
        onActiveWindowChange: ctx?.onActiveWindowChange,
      });
      return {
        summary: `${result}${settled.focused ? ` → focused ${settled.focused.exe_name}` : ""}`,
        output: `${result}${settled.text}`,
        imageDataUrl: settled.imageDataUrl,
      };
    }

    case "launch_app": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const appName = String(a.name ?? a.executable ?? "");
      const before = new Set((await overfly.listWindows().catch(() => [])).map((w) => w.hwnd));
      const res = await overfly.launchApp(appName, expectedGeneration);
      const settled = await waitForWindowAndObserve({
        beforeHwnds: before,
        matchHint: appName.replace(/\.exe$/i, ""),
        callbacks,
        onActiveWindowChange: ctx?.onActiveWindowChange,
      });
      return {
        summary: `${res}${settled.focused ? ` → focused ${settled.focused.exe_name}` : ""}`,
        output: `${res}${settled.text}`,
        imageDataUrl: settled.imageDataUrl,
      };
    }

    case "browser_list_tabs": {
      const tabs = await overfly.cdpListTabs();
      const compact = tabs.map((t) => ({
        tab_id: t.id,
        title: t.title,
        url: t.url,
      }));
      return {
        summary: `Found ${compact.length} open browser tab(s)`,
        output: JSON.stringify(compact),
      };
    }

    case "browser_switch_tab": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const tabId = String(a.tab_id ?? "").trim();
      if (!tabId) throw new Error("tab_id is required for browser_switch_tab");
      const msg = await overfly.cdpSwitchTab(tabId, expectedGeneration);
      await sleepMs(250);
      const snap = await overfly.cdpInspectPage(tabId).catch(() => null);
      return {
        summary: msg,
        output: snap ? `${msg}\n\n${formatCdpSnapshot(snap, 2800)}` : msg,
      };
    }

    case "browser_new_tab": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const url = String(a.url ?? "").trim();
      if (!url) throw new Error("url is required for browser_new_tab");
      const tab = await overfly.cdpNewTab(url, expectedGeneration);
      await sleepMs(600);
      const snap = await overfly.cdpInspectPage(tab.id).catch(() => null);
      const summary = `Opened new tab [${tab.id}]: ${tab.url}`;
      return {
        summary,
        output: snap
          ? `${summary}\n\n${formatCdpSnapshot(snap, 3000)}`
          : JSON.stringify({ tab_id: tab.id, title: tab.title, url: tab.url }),
      };
    }

    case "web_act": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      // Probe on every invocation; a previously connected extension may have disconnected.
      const status = await overfly.cdpProbe().catch(() => null);
      if (!status?.connected) throw new Error("Browser extension is disconnected. Reconnect it, then retry web_act.");
      const action = String(a.action ?? "");
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      if (action === "navigate" || action === "new_tab") {
        const url = String(a.url ?? "");
        const msg = action === "new_tab"
          ? await overfly.cdpNewTab(url, expectedGeneration).then((tab) => `Opened tab ${tab.id}: ${tab.url}`)
          : await overfly.cdpNavigate(url, tabId, expectedGeneration);
        const snap = await overfly.cdpInspectPage(action === "new_tab" ? undefined : tabId);
        return { summary: msg, output: `${msg}\\n${formatCdpSnapshot(snap, 2600)}` };
      }
      if (action === "switch_tab") {
        if (!tabId) throw new Error("switch_tab requires tab_id from browser_list_tabs");
        const msg = await overfly.cdpSwitchTab(tabId, expectedGeneration);
        return { summary: msg, output: msg };
      }
      const snap = await overfly.cdpInspectPage(tabId);
      if (["click", "type", "select", "upload", "download", "read"].includes(action)) {
        const name = String(a.name ?? "").trim().toLocaleLowerCase();
        if (!name) throw new Error(`${action} requires an accessible name`);
        const role = typeof a.role === "string" ? a.role.trim().toLocaleLowerCase() : "";
        const matching = snap.elements.filter((element) =>
          (element.text.trim().toLocaleLowerCase() === name || element.placeholder?.trim().toLocaleLowerCase() === name) &&
          (!role || element.role.toLocaleLowerCase() === role),
        );
        if (matching.length !== 1) throw new Error(matching.length ? `Ambiguous web element ${JSON.stringify(name)}; matching count ${matching.length}.` : `No web element named ${JSON.stringify(name)} with role ${JSON.stringify(role)}.`);
        const element = matching[0];
        if (action === "type" && /password|passcode|credential/i.test(element.role)) throw new Error("Password/credential fields are blocked; no text was entered.");
        if (action === "click") await overfly.cdpClick(element.index, tabId, expectedGeneration);
        else if (action === "type") {
          if (typeof a.text !== "string") throw new Error("type requires text");
          await overfly.cdpType(element.index, String(a.text), false, true, tabId, expectedGeneration);
        } else if (action === "read") return { summary: `Read ${element.role} ${element.text}`, output: `${element.text}${element.href ? `\\n${element.href}` : ""}` };
        else if (action === "select") throw new Error("select is not yet supported by the browser extension executor");
        else if (action === "upload" || action === "download") throw new Error(`${action} is not yet supported by the browser extension executor`);
        const after = await overfly.cdpInspectPage(tabId);
        return { summary: `${action} on ${element.role} ${element.text}`, output: `${action} completed; re-observed URL ${after.url} and ${after.elements.length} relevant DOM controls.` };
      }
      if (action === "scroll") {
        const direction = String(a.text ?? "down").toLowerCase();
        await overfly.pressKey(direction === "up" ? "PageUp" : "PageDown", undefined, expectedGeneration);
        const after = await overfly.cdpInspectPage(tabId);
        return { summary: `Scrolled ${direction}`, output: `Re-observed ${after.url}; ${after.elements.length} controls available.` };
      }
      throw new Error(`Unsupported web_act action ${action}`);
    }

    case "browser_inspect": {
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      const snap = await overfly.cdpInspectPage(tabId);
      return {
        summary: `CDP inspected "${snap.title.slice(0, 40)}" (${snap.elements.length} DOM elements)`,
        output: formatCdpSnapshot(snap, 3800),
      };
    }

    case "browser_read": {
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      const text = await overfly.cdpReadText(tabId);
      return {
        summary: `Read browser tab via CDP (${text.length} chars)`,
        output: text,
      };
    }

    case "browser_navigate": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const url = String(a.url ?? "");
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      const msg = await overfly.cdpNavigate(url, tabId, expectedGeneration);
      await sleepMs(900);
      const snap = await overfly.cdpInspectPage(tabId).catch(() => null);
      return {
        summary: msg,
        output: snap ? `${msg}\n\n${formatCdpSnapshot(snap, 3200)}` : msg,
      };
    }

    case "browser_click": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const idx = asFiniteNumber(a.index) ?? 0;
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      const msg = await overfly.cdpClick(idx, tabId, expectedGeneration);
      await sleepMs(350);
      const snap = await overfly.cdpInspectPage(tabId).catch(() => null);
      return {
        summary: msg,
        output: snap ? `${msg}\n\n${formatCdpSnapshot(snap, 2600)}` : msg,
      };
    }

    case "browser_type": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const idx = asFiniteNumber(a.index) ?? 0;
      const text = String(a.text ?? "");
      const submit = a.submit === true;
      const clear = a.clear !== false;
      const tabId = typeof a.tab_id === "string" && a.tab_id.trim() ? a.tab_id.trim() : undefined;
      const msg = await overfly.cdpType(idx, text, submit, clear, tabId, expectedGeneration);
      await sleepMs(submit ? 750 : 220);
      const snap = await overfly.cdpInspectPage(tabId).catch(() => null);
      const notSubmittedHint = submit
        ? ""
        : "\n(Note: submit=false — text was typed into the input box but NOT submitted yet. Call browser_click on the submit/Add button next if you want to submit!)";
      return {
        summary: msg,
        output: snap
          ? `${msg}${notSubmittedHint}\n\n${formatCdpSnapshot(snap, 2600)}`
          : `${msg}${notSubmittedHint}`,
      };
    }

    case "run_coding_agent": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const tool = String(a.tool ?? "opencode");
      const taskPrompt = String(a.prompt ?? "");
      const cwd = typeof a.cwd === "string" && a.cwd.trim() ? a.cwd.trim() : undefined;
      const visible = a.visible_terminal !== false;
      const msg = await overfly.terminalLaunchCodingCli({
        tool,
        prompt: taskPrompt,
        cwd,
        visibleTerminal: visible,
        expectedGeneration,
      });
      return { summary: msg, output: msg };
    }

    case "run_terminal": {
      if (mode !== "act") throw new Error("Action blocked in Guide mode");
      const command = String(a.command ?? "");
      const cwd = typeof a.cwd === "string" && a.cwd.trim() ? a.cwd.trim() : undefined;
      const res = await overfly.terminalRunCommand(command, cwd, 45, expectedGeneration);
      const outBlock = [
        `Exit code: ${res.exit_code} (${res.duration_ms}ms) in ${res.cwd}`,
        res.stdout.trim() ? `STDOUT:\n${res.stdout.trim()}` : "",
        res.stderr.trim() ? `STDERR:\n${res.stderr.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      return {
        summary: `Terminal exit=${res.exit_code} (${res.duration_ms}ms)`,
        output: outBlock,
      };
    }

    default:
      throw new Error(`Unknown tool '${call.name}'`);
  }
}
