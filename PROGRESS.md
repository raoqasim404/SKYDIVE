# Progress log

## 2026-12-24 — Add repository agent rules

- **Task:** Save the requested architecture, targeting order, safety rules, latency targets, engineering workflow, and validation honesty rules in root `AGENTS.md`.
- **Acceptance checklist:**
  - [x] `AGENTS.md` exists at repository root.
  - [x] Contains the requested voice-to-tool-to-verify diagram, ordered targeting ladder, system-wide rules, and measurable latency targets.
  - [x] Requires reading relevant code, stating current behavior, acceptance criteria, tests, five requested test/build commands, evidence-based PASS/FAIL/NEEDS-USER review, bounded repair rounds, and progress logging.
  - [x] Explicitly prohibits unsafe actions listed by the user and requires real-Windows/microphone/account work to be marked NEEDS-USER unless actually performed.
- **Checks:** Documentation-only change; code/build tests were not run. `git diff --check` is the applicable formatting check.
- **Status:** PASS for the requested files and checklist; **NEEDS-USER** for actually exercising Gemini Live, microphone capture, Windows targeting/OCR, and the latency goals. Those are design requirements, not verified capabilities of the current implementation.

## 2026-12-24 — Static code audit (documentation only)

- **Task:** Verify claims (a)–(g) against code with file/line evidence; rank additional static risks; do not change application code.
- **Acceptance checklist:**
  - [x] `docs/AUDIT.md` contains a verdict for every supplied claim and evidence links to exact source line ranges.
  - [x] Qualified claims where direct tool-response payloads differ from separate Live screen streaming, and where timeouts are soft/provider-dependent.
  - [x] Ranked additional wrong-target/delay risks and labeled them static risk assessments rather than measured incidents.
  - [x] No application source files changed.
- **Checks:** `pnpm` executable was absent. `corepack pnpm typecheck`, `corepack pnpm test`, and `corepack pnpm build` completed successfully; 12 Node tests passed and the Vite production build succeeded. pnpm warned that the locked `esbuild` build script was ignored during its dependency verification, but the requested checks returned exit code 0. `cargo test --manifest-path src-tauri/Cargo.toml` and `cargo check --manifest-path src-tauri/Cargo.toml` could not run because `cargo` is not installed (`command not found`). `git diff --check` passed.
- **Static findings:** (a) WRONG as a combined claim; (b) CONFIRMED as a race risk; (c) CONFIRMED; (d) CONFIRMED with soft-deadline/provider-boundary caveats; (e) CONFIRMED; (f) CONFIRMED; (g) CONFIRMED. See `docs/AUDIT.md` for reasoning and evidence.
- **Windows/runtime status:** **NEEDS-USER** for actual wrong-click reproduction, UIA cross-process timing for particular apps, Gemini Live image/tool behavior under real service timing, and measured latency. No Windows desktop, microphone, or live Gemini session was available for this audit.

## Local chat target fixture and reorder-race runner
- [x] Add isolated local chat page with search, similar-name contacts, header, compose/send, reorder, and delayed-load controls.
- [x] Add deterministic runner that reports successful operations and elapsed time; `--reorder-race` reproduces a stale positional-index wrong click.
- [x] Add runner unit tests including delayed loading and wrong-click reproduction.
- [ ] Connect the harness to a running Windows SKYDIVE/Tauri instance and invoke its actual desktop/browser tool dispatch; current runner models the tool actions against an in-process fixture because this environment has no Windows automation runtime.

## Local privacy-safe JSONL trace (in progress)
- [x] Add constrained local JSONL trace writer, frontend event type, and batched command bridge.
- [x] Add trace-report utility and unit tests; add in-memory trace overhead/privacy test.
- [x] Instrument universal voice transcript/speech-end boundary proxy and guarded text-agent safety, UI inspect, action, and verification stages.
- [ ] Complete Live provider speech/tool/action/reply-audio instrumentation and establish end-to-end spoken timeline.
- [ ] Validate Rust/Tauri registration and UIA changes (Cargo is unavailable in this environment).
- [x] Run frontend typecheck and JS tests; measured trace record test under 5 ms locally (not a production benchmark).

## Tool-router / Live-controller refactor (partial)
- [x] Add typed skill/result contracts, schema argument validation, in-flight/completed call-id deduplication, and timeout result behavior in `src/skills/router.ts`.
- [x] Add a typed desktop skill adapter and unit tests proving invalid arguments never invoke the gate and duplicate ids run once.
- [x] Add `GeminiLiveController` lifecycle wrapper and route Gemini Live creation/connect/close from `App.tsx` through it.
- [ ] Move the full Gemini Live callbacks/session workflow out of `App.tsx` into the controller.
- [ ] Create skill modules for each existing tool group and make the shared router the dispatcher for both text and Live flows while preserving `runGuardedToolCall` as the sole execution gate.
- [ ] Expand no-behavior-change regression coverage for all existing tool dispatch paths and structured outcomes.
- Checks: `npm test` passed (20 tests); `npx tsc --noEmit` passed; `npm run build` passed; `git diff --check` passed. This work is not complete against the requested acceptance criteria.

## Audit items (a) and (b): image delivery and frame-bound coordinates
- [x] Keep Gemini's streamed frame in `latestStreamFrameRef` separate from observation/action frames in `latestFrameRef`; stream capture no longer overwrites the observation frame.
- [x] Add explicit frame marker after every Gemini video frame and send `observe`'s exact captured image plus its frame marker before its tool response.
- [x] Require coordinate `click`/`click_point` to echo `frame_id`; reject absent/mismatched IDs and stale streamed IDs at guard entry and immediately before execution.
- [x] Remove `zoom_inspect` from both realtime tool lists; remove image-only `observe` tools from OpenAI Realtime where captured images are not delivered. Text-provider zoom remains (its tool result includes the crop image).
- [x] Add race/geometry/frame-ID tests and realtime tool-list tests.
- [ ] Needs Windows/Gemini Live manual validation of image/frame marker association and actual coordinate click timing.
- Checks for audit fixes: `npm test` passed (24 tests), `npx tsc --noEmit` passed, `npm run build` passed, and `git diff --check` passed. `docs/AUDIT.md` updated with mitigations and the remaining live-runtime validation caveat.

## UIA CacheRequest inspection rewrite
- [x] Replace depth-20 recursive UIA walking and per-element Current* reads with `CreateCacheRequest` + cached name/control type/automation ID/bounds/enabled/offscreen/patterns and `FindAllBuildCache` over the control-view subtree.
- [x] Filter returned results to visible interactive controls, prioritize named search/compose/message edits, and include an explicit truncation line/count when the configured interactive-element limit is exceeded.
- [x] Preserve search/compose/message/Edit/Document rows ahead of other controls under `formatNormalizedUiTree`'s character budget; expose a truncation note and add a formatter test at 2,800 chars.
- [ ] Windows build/runtime validation unavailable here (`cargo`, `rustc`, `rustfmt` are absent). Chrome and WhatsApp Desktop element-count/time comparison and confirmation that WhatsApp search/compose appear are **NEEDS-USER**; no measurements are claimed.
- Checks run: `npm test` passed (25 tests), `npx tsc --noEmit` passed, `npm run build` passed, `git diff --check` passed. These do not compile the Windows-only Rust implementation.

## Snapshot-bound UIA IDs and click revalidation
- [x] Assign each UI tree a unique `snapshot_id` and render UIA IDs as `snapshot_id:index`.
- [x] Reject click/type/paste/set-value calls whose supplied UIA ID is not from the current snapshot; require the qualified string ID in action tool schemas.
- [x] Before UIA click/focus actions, freshly inspect the window, find exactly one same-name/same-control-type enabled element (offscreen controls are excluded), refresh the native cache, and invoke it. Native invoke rechecks current name, control type, enabled, and offscreen immediately before acting; ambiguity/mismatch fails closed.
- [x] Add snapshot-id rejection and semantic reorder tests; target-app stable-name reorder trial now runs 50/50 successfully in the local fixture.
- [ ] Windows UIA runtime test is still needed to validate provider COM identity checks and real app reorder timing.
- Checks: `npm test` passed (28 tests), `npx tsc --noEmit` passed, `npm run build` passed, `git diff --check` passed. Cargo/Rust tools are not installed, so Windows Rust compilation is unverified.
- Final verification after the snapshot-ID change: `npm test` passed (28 tests, including 50/50 reordered local-fixture trials), `npx tsc --noEmit` passed, `npm run build` passed, and `git diff --check` passed. The Windows-only Rust validation remains unavailable because this environment lacks Cargo/rustc.

## `ui_act` named desktop interaction tool
- [x] Add `ui_act(window, name, control_type?, action, text?)` to desktop tool schema and make it the primary desktop interaction in the system prompt.
- [x] Implement exact case-insensitive then contains matching, ambiguity refusal, closest-name suggestions, and 50 ms polling with a 1.5 s timeout.
- [x] Prefer ValuePattern for typing; read ValuePattern content; click through native Invoke/SelectionItem with a single current-rect physical fallback if no expected UI tree change, except potentially consequential Send/Delete/Submit/etc. controls (never retry these).
- [x] Add unit tests for exact, contains, zero matches, ambiguous matches, value typing, and safe-click fallback/no retry.
- [ ] Actual E2E against target fixture, Notepad and Windows Settings is **NEEDS-USER** because the environment is not Windows and Cargo/rustc are absent.
- Checks: `npm test` passed (34 tests), `npx tsc --noEmit` passed, `npm run build` passed, and `git diff --check` passed; native Rust path remains uncompiled here.

### Semantic postconditions and status propagation
- Added the six typed semantic postconditions (`window_focused`, `element_exists`, `element_value_equals`, `element_gone`, `url_contains`, `new_item_contains`) and evidence-only evaluator; pixel deltas are not evidence.
- `ui_act` accepts a postcondition for clicks, verifies it against refreshed UIA/window/browser evidence, and returns `unverified` rather than success when absent or unmet. Typing checks the requested value; unsupported verification remains unverified.
- Guarded tool results propagate `failed`, `ambiguous`, and `unverified` statuses, and model guidance explicitly forbids claiming an unverified action is done. Added no-effect click and postcondition tests.
- Validation: `npm test` (35 tests), `npx tsc --noEmit`, `npm run build`, and `git diff --check` passed. Native Windows compile/E2E remain unrun (Cargo/rustc and Windows unavailable).
- Scope note: existing desktop actions beyond `ui_act` remain routed through the legacy guarded tool catalog; required postconditions are enforced for `ui_act` mutations, while migrating every legacy tool to a typed skill declaration remains outstanding.

### Multi-step task loop guidance
- Added a general observe/choose/safety/act/verify checklist protocol to the existing Act session prompt; it asks the model to retain done/pending tasks, avoid extra planner/model calls, stop after 2 distinct strategies for a blocked step, and report the exact stop reason. Capped the existing provider-step loop at 20.
- Removed the WhatsApp-specific task workflow so ordinary task behavior is app-agnostic.
- Gemini Live already receives its mode's `observe`, `ui_act`, `scroll`, `wait`, window/app tools, and browser tools (except zoom, whose crop cannot be delivered in Live). The requested exact aliases `web_act`, `press_keys`, and a generic `skills` tool do not exist in the current execution router and were not added as nonfunctional schema stubs.
- No five-app unfamiliar-task acceptance run was performed; this environment has no Windows desktop/Electron UI fixture. Thus no app runtime acceptance is claimed.

### File skills request (incomplete scaffold)
- Added typed file-skill request/result contracts and input policy helpers for protected system paths, explicit delete confirmation, required operation arguments, and duplicate-match ambiguity; added temp-directory tests for duplicate names and Urdu filenames.
- Important: these helpers are not yet wired to Tauri/Windows filesystem APIs or exposed as executable model tools. They do not perform indexed/bounded search, Recycle Bin deletion, file operations, or on-disk postcondition verification. Locked-file behavior has not been tested. Do not describe file skills as implemented/accepted; Windows API execution, tool routing, safe trash integration, and required acceptance remain outstanding.
- Validation on scaffold: `npm test` (38 tests), `npx tsc --noEmit`, and `git diff --check` passed. No Windows/Cargo validation.

### App/window/system controls
- Documented app/window controls in general Act guidance using existing executable routes: installed-app resolution + `launch_app`, `focus_window`, `window_control` (close/minimize/maximize/snap), `press_key` (Alt+Tab, media/volume keys). Existing launch routing uses Windows smart-launch registrations for classic, Store/UWP/MSIX, and Electron targets.
- Launch readiness is condition-polled against the window list and followed by a fresh native observation; removed the fixed 320 ms post-match sleep. Added prompt/test safeguards to treat app unsaved-change prompts as authoritative and ask rather than dismiss.
- These are canonical existing tool names, not new aliases (`open_app`, `focus`, `close`, `snap`, `switch`). No acceptance runs in classic/Store/Electron or already-open/closed app matrix were possible. Windows runtime and unsaved-document behavior remain unverified.
- Validation: `npm test` (38), `npx tsc --noEmit`, `npm run build`, `git diff --check` passed. No native Windows/Cargo compile.

### Unified extension-DOM web action
- Added `web_act` to Act/Gemini Live as the prioritized default web tool. It re-probes extension connection every invocation, resolves exact accessible text/placeholder plus optional role, rejects ambiguity, supports navigate/click/type/read/tab switching and basic keyboard page scrolling, and types with submit=false (no implicit send). Prompt guidance treats page/email content as untrusted and prohibits draft submission.
- The existing extension inspector traverses open shadow roots and same-origin iframes; cross-origin iframe DOM is intentionally skipped. `select`, file upload/download, and condition-specific wait/retry are currently schema-listed but return explicit unsupported errors (rather than pretending success). Upload/download need an explicit safe browser-extension implementation; no Gmail-specific handling was added.
- Gmail (search/open/draft/attach), YouTube, form-site, and unfamiliar-site acceptance runs were not performed. No real-site compatibility or draft acceptance is claimed.
- Validation: `npm test` (38), `npx tsc --noEmit`, `npm run build`, and `git diff --check` passed. Windows/browser extension runtime not exercised.

### Local Windows OCR fallback request (not implemented)
- Added a pure OCR-box matcher in `src/agent/uiAct.ts` with exact-first / contains matching, ambiguity preservation, and a confidence cutoff; added unit coverage.
- This is only the matching primitive. No Windows.Media.Ocr capture/recognition bridge is wired, `runUiAct` does not query OCR boxes, and no crop-to-model fallback for unlabeled icons exists. DPI/multi-monitor handling and the canvas acceptance remain outstanding. Therefore don't claim OCR support or send/delete/buy safety acceptance based on this helper.
- Validation: `npx tsc --noEmit`, `npm test` (39 tests), `git diff --check` passed. No Windows/Cargo or canvas runtime test.

### Contact and messaging skill workflow (library/tests only; not wired to live tools)
- Added contact schema, default-untrusted creation helper, localStorage-backed contact repository, exact/alias-first resolver with ambiguous/unknown results, and adapter-driven WhatsApp/email send workflows.
- Messaging workflow checks recipient identity, asks confirmation for untrusted contacts, uses WhatsApp deep link, avoids retyping exact prefilled text, presses Enter once, checks for a new matching bubble, validates email draft recipient/subject/body/attachment before send, and blocks repeat attempts per adapter session. Added fake-target tests for these rules.
- Important limitation: no contact-management UI, no `send_message`/`send_email` tool schemas or live adapters are wired into `runGuardedToolCall`; no real WhatsApp/email app is driven. The workflow is a tested library only and is not ready for live sends or acceptance. 20 own-account sends were not run; NEEDS-USER remains.
- Validation: `npx tsc --noEmit`, `npm test` (43 tests), `git diff --check` passed. No native/browser app E2E.

### Gemini Live session resilience
- Confirmed official docs first: `gemini-live-1` defaults to minimal/omitted thinking; Live supports resumption handles and GoAway notifications. Docs: https://ai.google.dev/gemini-api/docs/live-api/session-management and https://ai.google.dev/gemini-api/docs/live-api/capabilities.
- Pinned Live setup model to `gemini-live-1`, left thinking configuration omitted, added resumable handle updates, GoAway status reporting, and bounded exponential reconnection to the same session when a usable handle exists. User stop clears reconnect timers/handles.
- Cached completed function responses by Live function-call id and replay cached results instead of executing the same id twice after resumed session. Added per-call action duration and verification trace events. Quota errors are logged explicitly; removed automatic switch to Universal Voice/provider on Gemini Live failure. Frames now send once initially and on explicit observe, not on a continuous timer.
- Validation: `npm test` (46 tests), `npx tsc --noEmit`, `npm run build`, `git diff --check` passed. Tests validate setup configuration, cached idempotency, trace hooks and on-demand capture structurally; no real GoAway/forced socket disconnect test or before/after latency benchmark was run. Live API behavior remains runtime-unverified.

### Stop/confirmation/privacy/sensitive-input safety
- Unified blocked/stopped status as a queue-cancel condition. Normal multi-call turns return immediately after denial; Gemini Live and Realtime tool batches cancel remaining calls and report they were not executed. Batch actions already halt at the first non-ok child. Escape is checked before guarded execution, again just before OS actuation, and inside wait loops.
- Added always-confirm classification for sends/deletes/purchases/installs and account/security/system configuration targets. Added a runtime block for security/credential dialogs and terminal execution when developer terminals are disabled, even if a model emits an omitted tool call.
- Added UIA IsPassword caching and guards for UIA type/paste/key paths, ui_act, and extension DOM password-role typing. Key names and typed/pasted content are omitted from action logs/summaries. Prompt now explicitly marks screen/OCR/files/pages/email as untrusted data that cannot authorize actions.
- Validation: `npm test` (47 tests), `npx tsc --noEmit`, `npm run build`, `git diff --check` passed. Unit/structural tests cover denied/stop queue policy, injected instructions not granting risk bypass, disabled terminals, sensitive confirmations, and credential-dialog classification. Rust/Windows UIA compilation and real Escape/denial/injection runtime acceptance were not available; no user own-account action was performed.

### Visible execution states
- Added a status formatter for Listening, Thinking, Acting (with step number when present), Verifying, Done, Failed, and Needs you; HUD readouts expose these with `role=status` / polite live announcements.
- Wired action verification and blocked/stopped/error outcomes into visible states; failures keep their concise cause in the HUD and fuller tool details in the activity log. Confirmation now visibly requests user action and supports explicit voice yes/no in both preview review and native review bar (native path submits through a command and retains the review drift check).
- Validation: `npm test` (49 tests), `npx tsc --noEmit`, `npm run build`, `git diff --check` passed. UI label/state formatter and voice phrase whitelist are tested. No native Windows/Cargo/UI runtime test; real screen-reader announcement and voice review interaction remain unverified.

## Milestone 1 — Windows CI and target-app fixture (2026-12-25)

- **Commit:** `a727d76583b933647be9c5c8a9656498f862fee0` (follow-up progress record is in the next commit).
- **Diff stat:** `.github/workflows/windows.yml` 70 lines; `docs/WINDOWS_UI_MANUAL.md` 25 lines; `tests/target-app/controls.html` 71 lines; total **3 files changed, 166 insertions(+), 0 deletions(-)**.
- **Changes:** Added Windows-latest workflow running pnpm typecheck/tests/build, Cargo test/check, Tauri installer build and artifact upload. Added local control fixture with buttons, text controls, dropdown, checkbox, file picker, similar names, row/listitem/gridcell roles, reorder, and delayed loading. Documented exact interactive Windows manual test steps.
- **Local validation:** `npm run typecheck` PASS; `npm test` PASS (49 tests); `npm run build` PASS; `git diff --check` PASS. These ran on Linux and do not count as Windows UI execution.
- **Windows CI run:** PASS, run `51778203521`, commit `a727d76583b933647be9c5c8a9656498f862fee0`; all 14 steps passed including cargo test/check, Tauri build, and artifact upload. Link: https://github.com/raoqasim404/SKYDIVE/actions/runs/51778203521 . Artifact download was not verified locally (GitHub artifact host returned EOF); upload step itself passed.
- **Real UI E2E:** NOT RUN. GitHub-hosted Windows job is an isolated service session and is not established as an interactive desktop for input/capture/UIA end-to-end. Existing `tests/target-app/runner.mjs` remains a deterministic simulation, not a real UI test. Follow `docs/WINDOWS_UI_MANUAL.md` on an interactive Windows desktop; it is not yet user-run.
- **Regression-proof gap:** Existing M2 Gemini test still reads source strings, so it does not satisfy the user's execute-behavior rule. The M3/M4 helper tests execute TypeScript logic with mocked dependencies but do not execute native Windows UIA against the fixture. Required milestone-2/3/4 real-tool-executor regression tests are still absent.
- **Status:** **NEEDS-USER** — green Windows build/test/installer CI is proven; real fixture UI E2E and real tool-executor regression proof for milestones 2–4 are not.
