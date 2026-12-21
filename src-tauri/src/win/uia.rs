use crate::win::windows::{assert_window_allowed, check_point_accessible};
use crate::win::{OverflyError, PointElementInfo, UiElement, UiTreeSnapshot, WindowRect};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::sync::mpsc;
use std::time::Instant;

#[cfg(windows)]
use ::windows::core::BSTR;
#[cfg(windows)]
use ::windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, WPARAM};
#[cfg(windows)]
use ::windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
#[cfg(windows)]
use ::windows::Win32::UI::Accessibility::{
    CUIAutomation, CUIAutomation8, IUIAutomation, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern, IUIAutomationTogglePattern,
    IUIAutomationValuePattern, IUIAutomationSelectionItemPattern, UIA_SelectionItemPatternId,
    UIA_AutomationIdPropertyId, UIA_BoundingRectanglePropertyId,
    UIA_CONTROLTYPE_ID, UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId,
    UIA_InvokePatternId, UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId,
    UIA_NamePropertyId, UIA_IsPasswordPropertyId, UIA_TogglePatternId, UIA_ValuePatternId, TreeScope_Subtree,
};
#[cfg(windows)]
use ::windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, SendMessageTimeoutW, SMTO_ABORTIFHUNG, WM_GETOBJECT,
};

enum UiaCommand {
    Inspect {
        hwnd: isize,
        win_rect: WindowRect,
        max_elements: usize,
        disable_diff: bool,
        reply: mpsc::Sender<Result<UiTreeSnapshot, OverflyError>>,
    },
    Invoke {
        hwnd: isize,
        index: usize,
        expected_name: Option<String>,
        expected_control_type: Option<String>,
        force_physical: bool,
        reply: mpsc::Sender<Result<(i32, i32, bool), OverflyError>>,
    },
    SetValue {
        hwnd: isize,
        index: usize,
        value: String,
        reply: mpsc::Sender<Result<(), OverflyError>>,
    },
    ReadValue {
        hwnd: isize,
        index: usize,
        reply: mpsc::Sender<Result<String, OverflyError>>,
    },
    Locate {
        hwnd: isize,
        index: usize,
        reply: mpsc::Sender<Result<WindowRect, OverflyError>>,
    },
    InspectPoint {
        x: i32,
        y: i32,
        reply: mpsc::Sender<Result<PointElementInfo, OverflyError>>,
    },
}

static UIA_TX: Lazy<mpsc::Sender<UiaCommand>> = Lazy::new(spawn_uia_worker);
static PREV_TREES: Lazy<Mutex<HashMap<isize, Vec<String>>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

#[cfg(windows)]
fn control_type_name(id: UIA_CONTROLTYPE_ID) -> &'static str {
    match id.0 {
        50000 => "Button",
        50001 => "Calendar",
        50002 => "CheckBox",
        50003 => "ComboBox",
        50004 => "Edit",
        50005 => "Hyperlink",
        50006 => "Image",
        50007 => "ListItem",
        50008 => "List",
        50009 => "Menu",
        50010 => "MenuBar",
        50011 => "MenuItem",
        50012 => "ProgressBar",
        50013 => "RadioButton",
        50014 => "ScrollBar",
        50015 => "Slider",
        50016 => "Spinner",
        50017 => "StatusBar",
        50018 => "Tab",
        50019 => "TabItem",
        50020 => "Text",
        50021 => "ToolBar",
        50022 => "ToolTip",
        50023 => "Tree",
        50024 => "TreeItem",
        50025 => "Custom",
        50026 => "Group",
        50027 => "Thumb",
        50028 => "DataGrid",
        50029 => "DataItem",
        50030 => "Document",
        50031 => "SplitButton",
        50032 => "Window",
        50033 => "Pane",
        50034 => "Header",
        50035 => "HeaderItem",
        50036 => "Table",
        50037 => "TitleBar",
        50038 => "Separator",
        _ => "Control",
    }
}

fn spawn_uia_worker() -> mpsc::Sender<UiaCommand> {
    let (tx, rx) = mpsc::channel::<UiaCommand>();
    std::thread::Builder::new()
        .name("overfly-uia-worker".into())
        .spawn(move || {
            #[cfg(windows)]
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
                let automation: Result<IUIAutomation, _> =
                    CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                        .or_else(|_| CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER));
                let Ok(uia) = automation else {
                    for cmd in rx {
                        let err = OverflyError::Win32("Failed to initialize Windows UI Automation".into());
                        match cmd {
                            UiaCommand::Inspect { reply, .. } => { let _ = reply.send(Err(err)); }
                            UiaCommand::Invoke { reply, .. } => { let _ = reply.send(Err(err)); }
                            UiaCommand::SetValue { reply, .. } => { let _ = reply.send(Err(err)); }
                            UiaCommand::ReadValue { reply, .. } => { let _ = reply.send(Err(err)); }
                            UiaCommand::Locate { reply, .. } => { let _ = reply.send(Err(err)); }
                            UiaCommand::InspectPoint { reply, .. } => { let _ = reply.send(Err(err)); }
                        }
                    }
                    return;
                };

                let mut cache: HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>> = HashMap::new();

                for cmd in rx {
                    match cmd {
                        UiaCommand::Inspect {
                            hwnd,
                            win_rect,
                            max_elements,
                            disable_diff,
                            reply,
                        } => {
                            let res = inspect_impl(&uia, hwnd, win_rect, max_elements, disable_diff, &mut cache);
                            let _ = reply.send(res);
                        }
                        UiaCommand::Invoke { hwnd, index, expected_name, expected_control_type, force_physical, reply } => {
                            let res = invoke_impl(&cache, hwnd, index, expected_name.as_deref(), expected_control_type.as_deref(), force_physical);
                            let _ = reply.send(res);
                        }
                        UiaCommand::SetValue { hwnd, index, value, reply } => {
                            let res = set_value_impl(&cache, hwnd, index, &value);
                            let _ = reply.send(res);
                        }
                        UiaCommand::ReadValue { hwnd, index, reply } => {
                            let res = read_value_impl(&cache, hwnd, index);
                            let _ = reply.send(res);
                        }
                        UiaCommand::Locate { hwnd, index, reply } => {
                            let res = locate_impl(&cache, hwnd, index);
                            let _ = reply.send(res);
                        }
                        UiaCommand::InspectPoint { x, y, reply } => {
                            let res = inspect_point_impl(&uia, x, y);
                            let _ = reply.send(res);
                        }
                    }
                }
            }
            #[cfg(not(windows))]
            {
                for cmd in rx {
                    let err = OverflyError::Win32("UIA only available on Windows".into());
                    match cmd {
                        UiaCommand::Inspect { reply, .. } => { let _ = reply.send(Err(err)); }
                        UiaCommand::Invoke { reply, .. } => { let _ = reply.send(Err(err)); }
                        UiaCommand::SetValue { reply, .. } => { let _ = reply.send(Err(err)); }
                        UiaCommand::ReadValue { reply, .. } => { let _ = reply.send(Err(err)); }
                        UiaCommand::Locate { reply, .. } => { let _ = reply.send(Err(err)); }
                        UiaCommand::InspectPoint { reply, .. } => { let _ = reply.send(Err(err)); }
                    }
                }
            }
        })
        .expect("failed to spawn UIA worker");
    tx
}

/// Wakes up lazy Chromium/Electron UI Automation trees (`Antigravity.exe`, Chrome, Edge,
/// VS Code, Discord, Spotify) by sending `WM_GETOBJECT(OBJID_CLIENT)` to the top-level
/// window and up to 16 child render host windows (`Chrome_RenderWidgetHostHWND`).
#[cfg(windows)]
unsafe fn wake_chromium_accessibility(hwnd: HWND) {
    const OBJID_CLIENT_LPARAM: LPARAM = LPARAM(-4isize);
    let _ = SendMessageTimeoutW(
        hwnd,
        WM_GETOBJECT,
        WPARAM(0),
        OBJID_CLIENT_LPARAM,
        SMTO_ABORTIFHUNG,
        90,
        None,
    );

    unsafe extern "system" fn child_cb(child: HWND, lparam: LPARAM) -> BOOL {
        let count = &mut *(lparam.0 as *mut usize);
        if *count >= 16 {
            return BOOL(0);
        }
        *count += 1;
        let _ = SendMessageTimeoutW(
            child,
            WM_GETOBJECT,
            WPARAM(0),
            LPARAM(-4isize),
            SMTO_ABORTIFHUNG,
            40,
            None,
        );
        BOOL(1)
    }

    let mut poked = 0usize;
    let _ = EnumChildWindows(hwnd, Some(child_cb), LPARAM(&mut poked as *mut usize as isize));
}

#[cfg(windows)]
unsafe fn inspect_impl(
    uia: &IUIAutomation,
    hwnd_raw: isize,
    win_rect: WindowRect,
    max_elements: usize,
    disable_diff: bool,
    cache: &mut HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>>,
) -> Result<UiTreeSnapshot, OverflyError> {
    let started = Instant::now();
    let snapshot_id = crate::win::next_ui_tree_snapshot_id();
    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
    let root = uia
        .ElementFromHandle(hwnd)
        .map_err(|e| OverflyError::Win32(format!("UIA ElementFromHandle failed: {e}")))?;
    let control_view = uia
        .ControlViewCondition()
        .map_err(|e| OverflyError::Win32(format!("UIA ControlViewCondition failed: {e}")))?;
    let request = uia
        .CreateCacheRequest()
        .map_err(|e| OverflyError::Win32(format!("UIA CreateCacheRequest failed: {e}")))?;

    // A single UIA provider round-trip builds all requested properties and supported
    // patterns for the control-view subtree. Subsequent reads use Cached* accessors.
    for property in [
        UIA_NamePropertyId,
        UIA_ControlTypePropertyId,
        UIA_AutomationIdPropertyId,
        UIA_BoundingRectanglePropertyId,
        UIA_IsEnabledPropertyId,
        UIA_IsOffscreenPropertyId,
        UIA_IsPasswordPropertyId,
    ] {
        request
            .AddProperty(property)
            .map_err(|e| OverflyError::Win32(format!("UIA CacheRequest AddProperty failed: {e}")))?;
    }
    for pattern in [
        UIA_InvokePatternId,
        UIA_SelectionItemPatternId,
        UIA_TogglePatternId,
        UIA_ExpandCollapsePatternId,
        UIA_ValuePatternId,
    ] {
        request
            .AddPattern(pattern)
            .map_err(|e| OverflyError::Win32(format!("UIA CacheRequest AddPattern failed: {e}")))?;
    }
    let found = root
        .FindAllBuildCache(TreeScope_Subtree, &control_view, &request)
        .map_err(|e| OverflyError::Win32(format!("UIA FindAllBuildCache failed: {e}")))?;
    let raw_count = found
        .Length()
        .map_err(|e| OverflyError::Win32(format!("UIA element-array Length failed: {e}")))?
        .max(0) as usize;
    let limit = max_elements.clamp(20, 300);

    // First identify interactive entries from cached control type/pattern availability;
    // only then fetch the remaining cached display fields and construct tool indices.
    let mut candidates: Vec<(IUIAutomationElement, WindowRect, UiElement, String)> = Vec::new();
    for offset in 0..raw_count {
        let element = match found.GetElement(offset as i32) {
            Ok(element) => element,
            Err(_) => continue,
        };
        let offscreen = element.CachedIsOffscreen().map(|value| value.as_bool()).unwrap_or(true);
        if offscreen {
            continue;
        }
        let control_type = element.CachedControlType().unwrap_or(UIA_CONTROLTYPE_ID(0));
        let type_name = control_type_name(control_type);
        let mut actions = Vec::new();
        if element.GetCachedPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).is_ok() {
            actions.push("SetValue".to_string());
        }
        if element.GetCachedPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId).is_ok() {
            actions.push("Invoke".to_string());
        }
        if element.GetCachedPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId).is_ok() {
            actions.push("SelectionItem".to_string());
        }
        if element.GetCachedPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId).is_ok() {
            actions.push("Toggle".to_string());
        }
        if element.GetCachedPatternAs::<IUIAutomationExpandCollapsePattern>(UIA_ExpandCollapsePatternId).is_ok() {
            actions.push("ExpandCollapse".to_string());
        }
        let is_interactive = !actions.is_empty()
            || matches!(
                type_name,
                "Button" | "Edit" | "Hyperlink" | "MenuItem" | "TabItem" | "CheckBox"
                    | "RadioButton" | "ComboBox" | "ListItem" | "TreeItem" | "SplitButton"
                    | "Slider" | "Document"
            );
        if !is_interactive {
            continue;
        }
        let name = element
            .CachedName()
            .map(|value| value.to_string())
            .unwrap_or_default()
            .replace(['\r', '\n'], " ");
        let automation_id = element
            .CachedAutomationId()
            .ok()
            .map(|value| value.to_string())
            .filter(|value| !value.trim().is_empty());
        let rect = match element.CachedBoundingRectangle() {
            Ok(bounds) => WindowRect {
                x: bounds.left,
                y: bounds.top,
                width: (bounds.right - bounds.left).max(0),
                height: (bounds.bottom - bounds.top).max(0),
            },
            Err(_) => continue,
        };
        if rect.width <= 0 || rect.height <= 0 {
            continue;
        }
        let is_enabled = element.CachedIsEnabled().map(|value| value.as_bool()).unwrap_or(false);
        let is_password = element.CachedIsPassword().map(|value| value.as_bool()).unwrap_or(false);
        let center_x = rect.x + rect.width / 2;
        let center_y = rect.y + rect.height / 2;
        let priority_name = format!("{} {}", name, automation_id.as_deref().unwrap_or("")).to_lowercase();
        let priority = if type_name == "Edit" && ["search", "compose", "message", "chat", "input"]
            .iter().any(|needle| priority_name.contains(needle)) { 0 }
            else if type_name == "Edit" { 1 }
            else { 2 };
        let short_name = truncate(name.trim(), 70);
        let ui = UiElement {
            index: 0,
            control_type: type_name.to_string(),
            name: short_name,
            value: None,
            automation_id,
            rect,
            rel_x: center_x - win_rect.x,
            rel_y: center_y - win_rect.y,
            is_enabled,
            is_password,
            is_focused: false,
            actions,
        };
        candidates.push((element, rect, ui, priority.to_string()));
    }

    // Preserve semantic text-entry targets first when the provider returns a very large
    // subtree. All interactive entries were considered; truncation is explicitly reported.
    candidates.sort_by(|left, right| left.3.cmp(&right.3));
    let omitted_count = candidates.len().saturating_sub(limit);
    let truncated = omitted_count > 0;
    candidates.truncate(limit);
    let mut elements = Vec::with_capacity(candidates.len());
    let mut cached_handles = Vec::with_capacity(candidates.len());
    let mut lines = Vec::with_capacity(candidates.len() + usize::from(truncated));
    let mut focused_line = None;
    for (element, rect, mut ui, _) in candidates {
        ui.index = elements.len();
        let index = ui.index;
        let line = format!(
            "[{}:{index}] {} {:?} @({},{}){}",
            snapshot_id,
            ui.control_type,
            ui.name,
            ui.rel_x,
            ui.rel_y,
            if ui.is_enabled { "" } else { " *disabled*" },
        );
        lines.push(line);
        cached_handles.push((element, rect));
        elements.push(ui);
    }
    if truncated {
        lines.push(format!("TRUNCATED: {} additional interactive UIA elements omitted (limit {limit}).", omitted_count));
    }

    cache.insert(hwnd_raw, cached_handles);
    let diff_summary = if disable_diff {
        PREV_TREES.lock().insert(hwnd_raw, lines.clone());
        None
    } else {
        let mut previous = PREV_TREES.lock();
        let diff = previous.get(&hwnd_raw).map(|before| compute_tree_diff(before, &lines));
        previous.insert(hwnd_raw, lines.clone());
        diff
    };
    Ok(UiTreeSnapshot {
        snapshot_id,
        hwnd: hwnd_raw,
        elements,
        formatted_tree: lines.join("\n"),
        diff_summary,
        focused_element: focused_line,
        capture_ms: started.elapsed().as_millis() as u64,
        nodes_visited: raw_count,
        truncated,
    })
}

#[cfg(windows)]
unsafe fn invoke_impl(
    cache: &HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>>,
    hwnd: isize,
    index: usize,
    expected_name: Option<&str>,
    expected_control_type: Option<&str>,
    force_physical: bool,
) -> Result<(i32, i32, bool), OverflyError> {
    let list = cache
        .get(&hwnd)
        .ok_or_else(|| OverflyError::InvalidInput("No cached UI tree for this window; inspect first".into()))?;
    let (el, rect) = list
        .get(index)
        .ok_or_else(|| OverflyError::InvalidInput(format!("Element index {index} out of bounds")))?;
    let live_name = el.CurrentName().map(|value| value.to_string()).unwrap_or_default();
    let live_type = control_type_name(el.CurrentControlType().unwrap_or(UIA_CONTROLTYPE_ID(0)));
    let enabled = el.CurrentIsEnabled().map(|value| value.as_bool()).unwrap_or(false);
    let offscreen = el.CurrentIsOffscreen().map(|value| value.as_bool()).unwrap_or(true);
    if !enabled || offscreen {
        return Err(OverflyError::InvalidInput("UI element is disabled or offscreen; inspect again".into()));
    }
    if expected_name.is_some_and(|expected| expected != live_name.as_str())
        || expected_control_type.is_some_and(|expected| expected != live_type)
    {
        return Err(OverflyError::InvalidInput("UI element identity changed before click; inspect and find it again by name".into()));
    }
    let live_rect = el.CurrentBoundingRectangle().map(|bounds| WindowRect {
        x: bounds.left,
        y: bounds.top,
        width: (bounds.right - bounds.left).max(0),
        height: (bounds.bottom - bounds.top).max(0),
    }).unwrap_or(*rect);
    if live_rect.width <= 0 || live_rect.height <= 0 {
        return Err(OverflyError::InvalidInput("UI element has no visible bounds; inspect again".into()));
    }
    let cx = live_rect.x + live_rect.width / 2;
    let cy = live_rect.y + live_rect.height / 2;

    if !force_physical {
    if let Ok(inv) = el.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId) {
        if inv.Invoke().is_ok() {
            return Ok((cx, cy, true));
        }
    }
    if let Ok(selection) = el.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(UIA_SelectionItemPatternId) {
        if selection.Select().is_ok() {
            return Ok((cx, cy, true));
        }
    }
    if let Ok(tog) = el.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId) {
        if tog.Toggle().is_ok() {
            return Ok((cx, cy, true));
        }
    }
    }
    // Natively focus controls (Edit, Document, ComboBox, ListItem) via UIA before mouse click fallback
    let _ = el.SetFocus();
    Ok((cx, cy, false))
}

#[cfg(windows)]
unsafe fn set_value_impl(
    cache: &HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>>,
    hwnd: isize,
    index: usize,
    value: &str,
) -> Result<(), OverflyError> {
    let list = cache
        .get(&hwnd)
        .ok_or_else(|| OverflyError::InvalidInput("No cached UI tree for this window; inspect first".into()))?;
    let (el, _) = list
        .get(index)
        .ok_or_else(|| OverflyError::InvalidInput(format!("Element index {index} out of bounds")))?;
    let vp = el
        .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        .map_err(|_| OverflyError::InvalidInput(format!("Element {index} does not support ValuePattern")))?;
    vp.SetValue(&BSTR::from(value))
        .map_err(|e| OverflyError::Win32(format!("SetValue failed: {e}")))
}

fn truncate(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

/// Normalizes a formatted UIA line into a stable structural signature by stripping the
/// transient `[index]` prefix and `@(x,y)` coordinates, so inserting one new element at the
/// top of a window does not explode the diff across every shifted sibling.
fn normalize_diff_signature(line: &str) -> String {
    let trimmed = line.trim();
    let without_idx = if let Some(rest) = trimmed.strip_prefix('[') {
        if let Some(close) = rest.find(']') {
            rest[close + 1..].trim_start()
        } else {
            trimmed
        }
    } else {
        trimmed
    };

    // Strip ` @(x,y)` coordinate tag while preserving trailing `*focused*` marker
    if let Some(at_pos) = without_idx.rfind(" @(") {
        let after_at = &without_idx[at_pos + 3..];
        if let Some(paren_end) = after_at.find(')') {
            let suffix = &after_at[paren_end + 1..];
            return format!("{}{}", &without_idx[..at_pos], suffix);
        }
    }
    without_idx.to_string()
}

pub fn compute_tree_diff(prev: &[String], curr: &[String]) -> String {
    let mut prev_counts: HashMap<String, usize> = HashMap::new();
    for line in prev {
        *prev_counts.entry(normalize_diff_signature(line)).or_insert(0) += 1;
    }
    let mut curr_counts: HashMap<String, usize> = HashMap::new();
    for line in curr {
        *curr_counts.entry(normalize_diff_signature(line)).or_insert(0) += 1;
    }

    let mut out = Vec::new();
    let mut prev_remaining = curr_counts.clone();
    for line in prev {
        let sig = normalize_diff_signature(line);
        if let Some(c) = prev_remaining.get_mut(&sig) {
            if *c > 0 {
                *c -= 1;
                continue;
            }
        }
        out.push(format!("- {}", line.trim()));
    }

    let mut curr_remaining = prev_counts;
    for line in curr {
        let sig = normalize_diff_signature(line);
        if let Some(c) = curr_remaining.get_mut(&sig) {
            if *c > 0 {
                *c -= 1;
                continue;
            }
        }
        out.push(format!("+ {}", line.trim()));
    }

    if out.is_empty() {
        "No UI tree changes.".to_string()
    } else {
        out.join("\n")
    }
}

pub fn get_ui_tree(
    hwnd: isize,
    max_elements: usize,
    disable_diff: bool,
) -> Result<UiTreeSnapshot, OverflyError> {
    let info = assert_window_allowed(hwnd)?;
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX
        .send(UiaCommand::Inspect {
            hwnd,
            win_rect: info.rect,
            max_elements,
            disable_diff,
            reply: reply_tx,
        })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx
        .recv_timeout(std::time::Duration::from_secs(6))
        .map_err(|_| OverflyError::Win32("UIA inspection timed out".into()))?
}

/// Attempts direct UIA Invoke/Toggle; returns `(screen_x, screen_y, invoked_natively)`.
pub fn invoke_or_locate_element(hwnd: isize, index: usize) -> Result<(i32, i32, bool), OverflyError> {
    invoke_or_locate_element_checked(hwnd, index, None, None, false)
}

pub fn invoke_or_locate_element_checked(
    hwnd: isize,
    index: usize,
    expected_name: Option<String>,
    expected_control_type: Option<String>,
    force_physical: bool,
) -> Result<(i32, i32, bool), OverflyError> {
    let _ = assert_window_allowed(hwnd)?;
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX
        .send(UiaCommand::Invoke {
            hwnd,
            index,
            expected_name,
            expected_control_type,
            force_physical,
            reply: reply_tx,
        })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx
        .recv_timeout(std::time::Duration::from_secs(4))
        .map_err(|_| OverflyError::Win32("UIA invoke timed out".into()))?
}

#[cfg(windows)]
unsafe fn read_value_impl(
    cache: &HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>>,
    hwnd: isize,
    index: usize,
) -> Result<String, OverflyError> {
    let list = cache.get(&hwnd).ok_or_else(|| OverflyError::InvalidInput("No cached UI tree for this window; inspect first".into()))?;
    let (element, _) = list.get(index).ok_or_else(|| OverflyError::InvalidInput(format!("Element index {index} out of bounds")))?;
    let pattern = element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
        .map_err(|_| OverflyError::InvalidInput("Element does not expose ValuePattern".into()))?;
    let value = pattern.CurrentValue().map_err(|error| OverflyError::Win32(format!("Read UIA ValuePattern failed: {error}")))?;
    Ok(value.to_string())
}

#[cfg(windows)]
unsafe fn locate_impl(
    cache: &HashMap<isize, Vec<(IUIAutomationElement, WindowRect)>>,
    hwnd: isize,
    index: usize,
) -> Result<WindowRect, OverflyError> {
    let list = cache
        .get(&hwnd)
        .ok_or_else(|| OverflyError::InvalidInput("No cached UI tree for this window; inspect first".into()))?;
    let (el, cached_rect) = list
        .get(index)
        .ok_or_else(|| OverflyError::InvalidInput(format!("Element index {index} out of bounds")))?;
    if let Ok(br) = el.CurrentBoundingRectangle() {
        let w = (br.right - br.left).max(0);
        let h = (br.bottom - br.top).max(0);
        if w > 0 && h > 0 {
            return Ok(WindowRect {
                x: br.left,
                y: br.top,
                width: w,
                height: h,
            });
        }
    }
    Ok(*cached_rect)
}

#[cfg(windows)]
unsafe fn inspect_point_impl(
    uia: &IUIAutomation,
    x: i32,
    y: i32,
) -> Result<PointElementInfo, OverflyError> {
    let _dpi = crate::win::dpi::PhysicalPixelsGuard::enter();
    let win_info = check_point_accessible(None, x, y)?;
    let el = uia
        .ElementFromPoint(POINT { x, y })
        .map_err(|e| OverflyError::Win32(format!("UIA ElementFromPoint({x},{y}) failed: {e}")))?;
    let ctrl_id = el.CurrentControlType().unwrap_or(UIA_CONTROLTYPE_ID(0));
    let control_type = control_type_name(ctrl_id).to_string();
    let name = el
        .CurrentName()
        .map(|b| b.to_string())
        .unwrap_or_default()
        .replace(['\r', '\n'], " ");
    let automation_id = el
        .CurrentAutomationId()
        .ok()
        .map(|b| b.to_string())
        .filter(|s| !s.trim().is_empty());
    let rect = el
        .CurrentBoundingRectangle()
        .map(|br| WindowRect {
            x: br.left,
            y: br.top,
            width: (br.right - br.left).max(1),
            height: (br.bottom - br.top).max(1),
        })
        .unwrap_or(WindowRect {
            x,
            y,
            width: 1,
            height: 1,
        });
    Ok(PointElementInfo {
        control_type,
        name: truncate(name.trim(), 90),
        automation_id,
        rect,
        hwnd: win_info.as_ref().map(|w| w.hwnd).unwrap_or(0),
        exe_name: win_info.as_ref().map(|w| w.exe_name.clone()).unwrap_or_default(),
        window_title: win_info.as_ref().map(|w| w.title.clone()).unwrap_or_default(),
        blocked_reason: win_info.and_then(|w| w.blocked_reason),
    })
}

pub fn locate_cached_element(hwnd: isize, index: usize) -> Result<WindowRect, OverflyError> {
    let _ = assert_window_allowed(hwnd)?;
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX
        .send(UiaCommand::Locate {
            hwnd,
            index,
            reply: reply_tx,
        })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx
        .recv_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| OverflyError::Win32("UIA locate timed out".into()))?
}

/// Inspects the real Windows accessibility control directly beneath screen point `(x, y)`
/// so pre-click safety checks can catch destructive buttons even on raw coordinate clicks.
pub fn inspect_point_element(x: i32, y: i32) -> Result<PointElementInfo, OverflyError> {
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX
        .send(UiaCommand::InspectPoint {
            x,
            y,
            reply: reply_tx,
        })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|_| OverflyError::Win32("UIA inspect_point timed out".into()))?
}

pub fn read_element_value(hwnd: isize, index: usize) -> Result<String, OverflyError> {
    let _ = assert_window_allowed(hwnd)?;
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX.send(UiaCommand::ReadValue { hwnd, index, reply: reply_tx })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx.recv_timeout(std::time::Duration::from_secs(4))
        .map_err(|_| OverflyError::Win32("UIA read value timed out".into()))?
}

pub fn set_element_value(hwnd: isize, index: usize, value: String) -> Result<(), OverflyError> {
    let _ = assert_window_allowed(hwnd)?;
    let (reply_tx, reply_rx) = mpsc::channel();
    UIA_TX
        .send(UiaCommand::SetValue {
            hwnd,
            index,
            value,
            reply: reply_tx,
        })
        .map_err(|_| OverflyError::Win32("UIA worker channel closed".into()))?;
    reply_rx
        .recv_timeout(std::time::Duration::from_secs(4))
        .map_err(|_| OverflyError::Win32("UIA set_value timed out".into()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_clean_tree_diff() {
        let a = vec!["[0] Button \"Save\"".into(), "[1] Text \"Draft\"".into()];
        let b = vec!["[0] Button \"Save\"".into(), "[1] Text \"Saved\"".into()];
        let diff = compute_tree_diff(&a, &b);
        assert!(diff.contains("- [1] Text \"Draft\""));
        assert!(diff.contains("+ [1] Text \"Saved\""));
        assert!(!diff.contains("Save\""));
    }

    #[test]
    fn structural_tree_diff_survives_index_shift() {
        let before = vec![
            "[0] Button \"File\" @(20,10)".into(),
            "[1] Button \"Edit\" @(60,10)".into(),
            "[2] Button \"Save\" @(100,10)".into(),
        ];
        // Insert one banner at [0], shifting all sibling indices and Y coords by +24px
        let after = vec![
            "[0] Text \"Update available\" @(200,12)".into(),
            "[1] Button \"File\" @(20,34)".into(),
            "[2] Button \"Edit\" @(60,34)".into(),
            "[3] Button \"Save\" @(100,34)".into(),
        ];
        let diff = compute_tree_diff(&before, &after);
        assert_eq!(diff.lines().count(), 1, "expected 1-line diff, got:\n{diff}");
        assert!(diff.contains("+ [0] Text \"Update available\""));
    }
}
