# Static implementation audit

**Scope:** source inspection only; no code was changed for this audit. Findings describe the checked-out source at the time of audit. A static finding does not establish that a particular failure happened on a user's Windows machine; those cases are marked as timing-dependent/NEEDS-USER.

## Requested claims

### a) Gemini Live tool responses send text only; tool screenshots never reach the model.

**Verdict: Mitigated in code; requires manual Gemini Live validation.** Tool results remain text-only. Image-producing tools are now handled explicitly by provider path.

- Gemini Live stream frames are stored separately from observation/action frames. Stream frames are sent with an adjacent opaque frame marker; `observe` sends its exact captured frame and marker before the text tool response. The model is told the corresponding frame ID, and coordinate actions must echo it.
- `zoom_inspect` is excluded from both realtime tool lists because Live function responses do not carry the crop image. Text-provider calls retain it because their tool result includes the crop image.
- OpenAI Realtime excludes screenshot-producing observe tools because that path does not upload their images.
- Automated checks verify the tool-list constraints. The actual Live transport ordering/model association still needs Windows/Gemini manual validation.

### b) `latestFrameRef` is overwritten by both the stream timer and tool captures, so normalized clicks can map onto a different image from the one the model saw.

**Verdict: Mitigated by frame identity checks; runtime wrong-click prevention still requires manual Windows/Gemini validation.**

- Stream capture updates `latestStreamFrameRef`; it no longer writes the observation/action `latestFrameRef`.
- Every Gemini streamed frame and explicit `observe` frame is sent with a frame marker. `observe` tool output also includes the observed frame ID.
- Coordinate `click`/`click_point` calls must include the ID matching the exact frame whose geometry is used. Guarded dispatch rejects missing or mismatched IDs, and rechecks the current stream ID immediately before executing the click. A newer streamed frame invalidates the old coordinate decision.
- Automated tests exercise the observe → newer frame → rejected click case and confirm exact-frame coordinate geometry. These are unit tests of the guard, not a live model/OS end-to-end test.

### c) UIA element indices are positional per window and can go stale.

**Verdict: CONFIRMED.**

- `inspect_impl` constructs a fresh vector and `walk_uia` assigns each reported element `index = elements.len()` before appending in traversal order: [`src-tauri/src/win/uia.rs:245-249`](../src-tauri/src/win/uia.rs#L245-L249), [`src-tauri/src/win/uia.rs:413-459`](../src-tauri/src/win/uia.rs#L413-L459).
- The native cache is keyed by HWND and overwritten after inspection: [`src-tauri/src/win/uia.rs:231-232`](../src-tauri/src/win/uia.rs#L231-L232), [`src-tauri/src/win/uia.rs:297`](../src-tauri/src/win/uia.rs#L297).
- `invoke_impl` resolves `index` with `list.get(index)` and does not revalidate a model-supplied expected name/AutomationId before invoking/focusing: [`src-tauri/src/win/uia.rs:493-519`](../src-tauri/src/win/uia.rs#L493-L519). `set_value_impl` uses the same positional lookup: [`src-tauri/src/win/uia.rs:522-539`](../src-tauri/src/win/uia.rs#L522-L539).
- The source's own test shows inserting an element shifts sibling indices: [`src-tauri/src/win/uia.rs:794-810`](../src-tauri/src/win/uia.rs#L794-L810). After a UI change/refresh, a stale index can be out of range or refer to a different cached control.

### d) `inspect_impl` has a 380 ms deadline, depth 20 and visit/element limits, and reads properties one cross-process call at a time.

**Verdict: CONFIRMED, with caveats about what the deadline means.**

- The output limit is clamped to 20–300; the initial deadline is 380 ms; and traversal starts with max depth 20: [`src-tauri/src/win/uia.rs:245-266`](../src-tauri/src/win/uia.rs#L245-L266).
- `walk_uia` stops at max depth, element limit, or 1,200 visited nodes: [`src-tauri/src/win/uia.rs:335-340`](../src-tauri/src/win/uia.rs#L335-L340). It checks the deadline periodically (every 32 visits at entry) and during sibling traversal: [`src-tauri/src/win/uia.rs:339-340`](../src-tauri/src/win/uia.rs#L339-L340), [`src-tauri/src/win/uia.rs:481-487`](../src-tauri/src/win/uia.rs#L481-L487). This is not a hard timeout around each synchronous provider call.
- Sparse Chromium/Electron trees trigger a wake-up, 75 ms sleep, and second walk with a fresh 350 ms deadline: [`src-tauri/src/win/uia.rs:268-293`](../src-tauri/src/win/uia.rs#L268-L293). Total inspection can exceed 380 ms.
- For each element, current offscreen/type/name/automation ID/enabled/focused properties and patterns/value are queried sequentially: [`src-tauri/src/win/uia.rs:343-385`](../src-tauri/src/win/uia.rs#L343-L385). No UIA CacheRequest/bulk-property read is used in this path. These are synchronous COM property/pattern calls; when the app's UIA provider is out of process, those calls cross that process boundary individually. Whether a particular app's provider is out of process is provider-dependent.

### e) The WhatsApp workflow prompt and `tryInstantCommand` run only in the text agent loop, not in Gemini Live.

**Verdict: CONFIRMED.**

- `runAgentTurn` calls `tryInstantCommand` at entry: [`src/agent/loop.ts:952-968`](../src/agent/loop.ts#L952-L968).
- The WhatsApp-specific prompt additions are also inside `runAgentTurn`: [`src/agent/loop.ts:1204-1216`](../src/agent/loop.ts#L1204-L1216).
- Gemini Live is selected and started separately in `handleToggleVoice`: [`src/App.tsx:914-928`](../src/App.tsx#L914-L928), [`src/App.tsx:1057-1060`](../src/App.tsx#L1057-L1060). That path builds a Live prompt and dispatches Live tool calls straight to `runGuardedToolCall`: [`src/App.tsx:1090-1110`](../src/App.tsx#L1090-L1110), [`src/App.tsx:1190-1229`](../src/App.tsx#L1190-L1229). It does not call `runAgentTurn`/`tryInstantCommand`, and the WhatsApp-specific block is not applied there.

### f) `settle_and_verify` accepts any focus, title or pixel change as confirmation.

**Verdict: CONFIRMED.**

- The three signals are documented as foreground-window switch, title change, or click-ROI pixel change: [`src-tauri/src/win/verify.rs:103-106`](../src-tauri/src/win/verify.rs#L103-L106).
- The function adds a signal on changed foreground HWND (or changed title for the same HWND), and separately on any changed ROI hash: [`src-tauri/src/win/verify.rs:119-133`](../src-tauri/src/win/verify.rs#L119-L133).
- Any nonempty signal list returns `verdict: "confirmed"`; it does not compare the requested expected result: [`src-tauri/src/win/verify.rs:135-143`](../src-tauri/src/win/verify.rs#L135-L143). The caller labels that “Verified”: [`src/agent/loop.ts:895-905`](../src/agent/loop.ts#L895-L905).
- This confirms a visible change, not the intended postcondition; unrelated animation, notification, focus steal, or title/pixel change can count.

### g) The Live WebSocket puts the API key in the URL.

**Verdict: CONFIRMED.**

- `GeminiLiveSession.connect` embeds the encoded key as the `key` URL query parameter and passes the URL to `new WebSocket`: [`src/providers/gemini.ts:203-213`](../src/providers/gemini.ts#L203-L213).

## Other likely wrong-click or delay causes, ranked

This is a static severity/exposure ranking, **not** a measured frequency ranking.

1. **Stale positional UIA index can invoke the wrong element — very high wrong-action impact.** Indices come from vector order and calls resolve the cache by index without rechecking semantic identity: [`src-tauri/src/win/uia.rs:413-459`](../src-tauri/src/win/uia.rs#L413-L459), [`src-tauri/src/win/uia.rs:493-519`](../src-tauri/src/win/uia.rs#L493-L519). This is claim (c)'s direct failure mechanism.
2. **Coordinate safety does not require a semantic match to the intended target — high wrong-click impact.** The guard checks for `blocked_reason` and optionally records a label, but does not require a label or compare it to the model's intended element: [`src/agent/loop.ts:690-725`](../src/agent/loop.ts#L690-L725). The `click_point` executor then sends the resolved point: [`src/agent/loop.ts:1851-1867`](../src/agent/loop.ts#L1851-L1867).
3. **Typing may go to whichever field has focus — high wrong-destination impact.** The tool description permits no `element_index` and says it types into the currently focused field: [`src/agent/tools.ts:255-265`](../src/agent/tools.ts#L255-L265). With no index, the action falls through to type/paste without first resolving a semantic target and may press Return: [`src/agent/loop.ts:1899-1906`](../src/agent/loop.ts#L1899-L1906), [`src/agent/loop.ts:1966-1978`](../src/agent/loop.ts#L1966-L1978).
4. **Verification is not postcondition verification — high false-success impact.** Any one visual/focus/title signal becomes “confirmed,” even if the requested result did not occur: [`src-tauri/src/win/verify.rs:119-143`](../src-tauri/src/win/verify.rs#L119-L143), [`src/agent/loop.ts:895-905`](../src/agent/loop.ts#L895-L905). The guarded tool result still returns `status: "ok"` after adding a no-visible-change warning: [`src/agent/loop.ts:918-926`](../src/agent/loop.ts#L918-L926).
5. **Live screen observations can be one second apart by default and are not tied to action coordinates.** The default `liveFps` is 1: [`src/types/provider.ts:64-72`](../src/types/provider.ts#L64-L72). Capture runs on `max(250 ms, 1000/liveFps)` and sends only changed frames: [`src/App.tsx:1074-1080`](../src/App.tsx#L1074-L1080), [`src/App.tsx:1255-1260`](../src/App.tsx#L1255-L1260). Fast UI changes may therefore be absent from the model's context or arrive after a tool call begins.
6. **Multiple Live tool calls serialize and wait for the whole batch before returning results.** The `for` loop awaits each `runGuardedToolCall`; `sendToolResponse` occurs after the loop: [`src/App.tsx:1190-1242`](../src/App.tsx#L1190-L1242). One slow action delays later calls and the model's next turn.
7. **UIA inspection's deadline is soft, and per-element COM calls are sequential.** The periodic check does not interrupt a stuck Current* call: [`src-tauri/src/win/uia.rs:335-361`](../src-tauri/src/win/uia.rs#L335-L361), [`src-tauri/src/win/uia.rs:365-385`](../src-tauri/src/win/uia.rs#L365-L385). The sparse-tree path adds another walk: [`src-tauri/src/win/uia.rs:268-293`](../src-tauri/src/win/uia.rs#L268-L293).
8. **Native UIA command error timeouts exceed the project element-finding latency goal.** Cached locate waits up to 3 seconds; point inspection up to 2 seconds; SetValue up to 4 seconds: [`src-tauri/src/win/uia.rs:733-777`](../src-tauri/src/win/uia.rs#L733-L777). These are upper error waits, not typical measured latency, but a blocked provider can greatly exceed 150 ms.
9. **`batch_actions` trades fewer model round trips for a chain of up to eight dependent actions.** Substeps run sequentially and stop on failure, followed by optional observation: [`src/agent/loop.ts:484-650`](../src/agent/loop.ts#L484-L650). If the UI changes between substeps, a later target assumption may be stale.
10. **Large UIA trees cost serial property calls and may be truncated.** Reads occur per element and the output is capped at 300: [`src-tauri/src/win/uia.rs:245-250`](../src-tauri/src/win/uia.rs#L245-L250), [`src-tauri/src/win/uia.rs:343-385`](../src-tauri/src/win/uia.rs#L343-L385). A relevant control can be omitted or traversal can be dominated by a slow provider.

## Audit summary

The strongest confirmed correctness risks are positional UIA identity, the mutable frame used to interpret coordinates, coordinate actions without a required semantic identity check, and a verifier that treats any unrelated change as success. Strong delay risks include 1 FPS default screen observation, serial Live tool handling, sequential UIA property calls, and long UIA error waits. These are source-level findings; reproducing a wrong click or measuring latency needs real Windows apps, a microphone, and a real Live session (**NEEDS-USER**).
