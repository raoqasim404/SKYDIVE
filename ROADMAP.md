# SKYDIVE Reliability & Product-Quality Plan

**Purpose:** turn SKYDIVE from an exciting but fragile desktop-agent prototype into a dependable, understandable, safe, and maintainable Windows assistant. This is an engineering plan, not a promise that every goal is already implemented. Cloud-provider outages and imperfect recognition cannot be eliminated; the product must fail quickly, explain itself, preserve user control, and recover safely.

## Product promise and non-goals

### Promise to earn

For supported Windows setups, SKYDIVE should make it easy to speak a request, know which voice path is active, see what the agent understood, watch it act, stop it immediately, and know whether the requested result was verified. When the network, model, permissions, or app UI prevents success, SKYDIVE should say so promptly and avoid pretending the task completed.

### Non-goals

- Never promise perfect transcription, universal app control, zero latency, or uninterrupted cloud availability.
- Never execute high-impact actions invisibly or claim success merely because a click was sent.
- Never silently send screen/audio data to a different provider as a fallback.
- Never treat a model-generated statement as proof that an action occurred.

## Principles

1. **One explicit voice path at a time.** Show Gemini Live, Gemini Audio STT, local recognition, or another provider by name and explain any transition.
2. **Fast, bounded failure.** Set operation-specific deadlines; retry only when safe and useful; expose the reason and next option.
3. **Observe → target → act → verify.** Use UI Automation/control identifiers where possible; use coordinates only with a fresh frame and a stated confidence; verify the postcondition.
4. **Preserve context and provenance.** Retain provider-required opaque metadata (such as Gemini thought signatures) without rewriting it; track tool-call and result relationships.
5. **Human control is primary.** Visible activity, a reliable stop, confirmations for consequential actions, and a clear pause/quit path.
6. **Privacy by default.** Minimize capture, disclose what leaves the device, redact logs, and never add telemetry that records raw audio/screens or prompts without informed opt-in.
7. **Evidence before claims.** A unit test is not an end-to-end Windows test. Report the exact level of validation performed.

## Workstreams and sequence

### P0 — Restore the dependable core (release blocker)

#### A. Voice routing and latency

- Make Gemini Live the clear default for a Gemini-configured user; remove/guard migrations that silently convert Live to one-shot Gemini Audio.
- Add an explicit status view: `Connecting to Gemini Live`, `Live and listening`, `Using Gemini Audio STT`, `Using local fallback`, `Stopped`, with model/backend and transition reason. Avoid calling all of these simply “voice.”
- Define a latency budget for each path. Show separate timings for capture, STT/transcript, model first response, each action, and verification. Do not combine time under a misleading “heard” label.
- For non-Live STT, impose a short configurable network deadline; abort truly when supported; on timeout/429/5xx/network error, offer or invoke only a user-authorized fallback. Never silently switch from cloud to local or vice versa. Make fallback opt-in and visible.
- Add a “test microphone / test voice path” diagnostic that records locally and shows the recognized text before execution. Include a harmless phrase challenge and mic/device selection.
- Handle empty speech, low confidence, clipped input, and ambiguous transcript by asking for repetition/confirmation rather than executing.
- Keep Gemini Live session reconnect behavior bounded, with jittered retries, explicit state, and no duplicate active sessions or tool execution after reconnect.
- Add cancel/timeout for pending audio and provider requests; ensure late responses from canceled requests cannot start actions.

**Acceptance gate:** on supported Windows test machines, 20 consecutive short test utterances on a stable connection produce visible transcripts/actions without duplicate turns; p95 time-to-visible-transcript and p95 time-to-first-action are measured and published by voice mode. On a forced provider timeout, UI reports timeout within the configured budget and does not hang or execute stale content.

#### B. Tool-call integrity and action execution

- Preserve Gemini thought signatures and any future provider-required metadata as opaque values through the entire assistant-message/tool-result round trip.
- Validate tool names, required arguments, types, bounds, and target identity before execution; reject malformed or unknown calls clearly.
- Correlate each tool call and result by stable ID. On retry/reconnect, deduplicate already executed calls where possible; never blindly replay a potentially destructive tool.
- Set per-tool timeouts and cancellation. Mark calls as pending/running/succeeded/failed/canceled; do not label a turn successful if required tools failed.
- Implement common task state as an explicit sequence: plan, inspect, confirm if needed, execute one action, observe, verify postcondition, continue or stop.
- Add narrowly scoped recovery for transient failures; do not auto-repeat non-idempotent actions (send, purchase, delete, submit, launch multiple instances) without checking state.
- End turns with an outcome summary based on tool outputs and verification evidence, not generated claims alone.

**Acceptance gate:** contract tests cover multi-tool turns, malformed arguments, provider metadata round-trip, partial failure, timeout, cancellation, duplicate delivery, and a tool result that contradicts the model's claim. No action occurs for an invalid or stale request.

#### C. Stop, safety, and permissions

- Test physical Escape, UI stop, mic stop, window close, app quit, and cancellation while a provider/tool is pending. Stop must prevent queued follow-on actions, not only stop listening.
- Keep a visible persistent active/paused indicator and make hands-free status obvious. Provide a one-click pause and a reliable hard-stop path.
- Maintain risk classification and require review for destructive, external communication, financial, security, credential, or system-configuration actions. Never weaken the review gate to improve speed.
- Require target confirmation when the intended app/window/site is ambiguous. Display the target and a concise action preview before high-impact execution.
- Restrict terminal/developer access by default, validate path/command boundaries, and log the reason/approval for any allowed execution.
- Build a threat model for prompt injection from web pages, documents, OCR, extension content, and MCP/tool results. Treat observed content as data, not instructions; constrain tool permissions to the user's request.

**Acceptance gate:** safety test suite demonstrates stop during each phase (capture, model wait, tool wait, between steps); no new action starts after cancellation. Destructive-action test matrix verifies review/confirmation and safe denial behavior.

### P1 — Make desktop actions observable and recoverable

#### D. Targeting and verification

- Prefer Windows UI Automation semantic controls with stable identifiers, roles, names, bounds, enabled state, and parent context. Use image/coordinate interaction only when semantic targeting is unavailable and the image is recent.
- Before clicks/typing, capture a current target description and ensure it belongs to the expected foreground window. Re-check after focus changes, dialogs, and navigation.
- After each meaningful action, observe state and verify a specific postcondition (window appeared, title changed, text entered, toggle state changed, page loaded). Distinguish “input sent” from “result verified.”
- Add confidence thresholds and ask the user when the UI tree is incomplete, multiple targets match, or a target moved. Avoid silent coordinate guessing.
- Add reusable workflows for common safe tasks only after those workflows have robust preconditions, timeouts, and verification.
- Provide an execution trace with timestamps, target, action class, result, verification, and stop reason. Keep secrets and sensitive captured contents out of the trace.

**Acceptance gate:** run a representative app matrix (Explorer, Settings, Notepad, supported browsers, common dialogs) with repeatable success/error cases. Measure task success by verified outcomes, mis-target rate, and recovery rate—not by model response quality alone.

#### E. Partial failure and recovery

- Persist only minimal, non-sensitive turn state needed to explain a failure; do not resume a dangerous action automatically after crash/restart.
- Offer clear choices after partial completion: inspect current state, retry a safe step, continue from a verified checkpoint, or stop.
- Record an audit trail of completed vs pending actions and explain what was not done.
- Add app launch readiness checks, focus waits, and bounded retries only where action is idempotent.
- Create deterministic replay fixtures from synthetic UI trees/screenshots; keep real user screen/audio out of test fixtures unless explicitly donated and scrubbed.

**Acceptance gate:** crash, app-close, network-loss, and tool-timeout simulations do not falsely report completion or repeat dangerous actions; user can determine exactly which steps ran.

### P2 — Privacy, setup, and supportability

#### F. Privacy and account handling

- Publish a data-flow table for each provider and each feature: what is captured, where sent, retention controlled by whom, and how to disable it.
- Make screen sharing scope explicit (active window vs full desktop), show capture state, minimize frame rate/resolution, and pause capture on sensitive windows if feasible.
- Ensure API keys remain in OS-protected storage; scrub URLs, headers, error bodies, logs, crash reports, and diagnostics. Never print secrets or raw transcripts/screens by default.
- Provide a local-only / no-screen-sharing mode and a clear permission reset path.
- Keep analytics opt-in and aggregate-only; publish an inventory and retention period before shipping any telemetry.

**Acceptance gate:** automated secret-redaction tests plus manual inspection of logs/network diagnostics; a user can discover and disable every capture path without deleting the app.

#### G. Installer, update, and diagnostics

- Test installer behavior on clean Windows 10/11 VMs and the existing-user upgrade path, both with and without Node/Rust/Build Tools already installed, including F: paths with spaces and non-ASCII characters.
- Use pinned and verifiable prerequisite versions; check disk space, permissions, network, and supported OS before expensive downloads. Resume safely after interruption and avoid modifying unrelated global PATH/toolchains.
- Make update steps atomic or recoverable; preserve user config and encrypted credentials; create/update/remove the desktop shortcut consistently. Uninstall should explain what data remains and offer explicit removal options.
- Provide a copyable diagnostic bundle with app version, OS/build, active voice path, provider model identifiers, sanitized error codes, and relevant timings. Exclude API keys, prompts, transcripts, audio, screenshots, and personal paths unless user explicitly opts in.
- Replace parser-sensitive PowerShell interpolation patterns with tested functions and run PSScriptAnalyzer/PowerShell 5.1 parse checks in Windows CI.

**Acceptance gate:** clean install, upgrade, rerun-after-failure, shortcut repair, and uninstall/retain-config scenarios pass on Windows CI; no test requires a personal API key.

### P3 — Quality gates, docs, and releases

#### H. Test strategy

- Unit tests: voice routing/migrations, timeouts, retry policy, metadata preservation, redaction, risk classification, argument validation, state transitions.
- Integration tests: mocked Gemini Live and REST behavior (success, 400 signature rejection, 429/503, socket close, timeout, malformed body); mock UI tools and browser extension.
- Windows integration tests: native microphone loopback where available, WASAPI device changes, Windows Speech/local fallback behavior, UI Automation tree, stop/cancel, installer and shortcut.
- End-to-end tests: stable scripted requests that launch a harmless app, interact with a known control, and verify state; run against a dedicated test desktop, never a user's live session.
- Add regression tests for every incident: PowerShell 5.1 parse errors, broken rustup recovery, voice mode migration, 503 fallback, Gemini thought signature, stale result after cancel.
- Release only when formatting, lint/typecheck, frontend tests, Rust tests/checks, Windows-specific CI, installer parse checks, dependency audit, and signed artifact verification pass.

#### I. User-facing product quality

- Settings should explain Gemini Live vs Gemini Audio STT in plain language, with a visible one-click return to Live and a test button.
- Show honest progress and timing; distinguish listening, transcribing, thinking, acting, verifying, and waiting on network.
- Every error should include a concise cause, whether anything already happened, and a safe next action.
- Add task templates and examples with scope boundaries; do not advertise capabilities beyond the tested app matrix.
- Maintain a public known-limitations page and changelog with regressions, fixed versions, and what remains unverified.
- Provide accessibility: keyboard-operable controls, readable contrast, captions/transcripts, screen-reader labels, and non-voice controls for start/stop.

## Release ladder

1. **R0 — Voice/actions trustworthy:** P0 A–C, tests for recent incidents, Windows manual smoke test. No marketing of broad autonomy.
2. **R1 — Everyday supervised beta:** P1 D–E and P2 F, supported-app matrix, diagnostics, documented data flow.
3. **R2 — Reliable install/release:** P2 G and P3 H release gates, repeatable signed builds, rollback/uninstall.
4. **R3 — Broader capability:** expand app workflows only after reliability metrics and user safety reviews meet targets.

Do not skip a gate to ship a feature. If a gate fails, label it a known limitation and block claims of reliability for the affected path.

## Metrics to track (opt-in, privacy-safe)

- p50/p95 time from end-of-speech to transcript; transcript to first visible model response; model response to first action; total verified task time.
- STT success / timeout / provider error rates by backend and sanitized error class.
- Verified task success, partial completion, wrong-target, duplicate-action, user-stop, and recovery rates by supported workflow.
- Installer success, prerequisite failure, rollback, and shortcut creation rates.
- Track only aggregates and versions with informed opt-in. Never upload raw audio, screen frames, transcript text, API keys, or full prompts as metrics.

## Current known status at plan creation

- A recent regression changed Gemini users from the Live path to one-shot Gemini Audio; code now includes a migration back to Live and an explicit auto default.
- Code preserves Gemini `thoughtSignature` on REST function-call replay.
- The separate Gemini Audio path has a bounded 15-second request timeout and falls back on transient failures. This fallback may be less accurate and is not a replacement for Gemini Live.
- The available JavaScript tests and TypeScript check pass in the development workspace. This is not proof of Windows end-to-end behavior or cloud-service availability.
- No Windows microphone/Gemini account acceptance run has been performed as part of authoring this plan. The next release gate is to build the pushed revision on the user's Windows setup and exercise the R0 test checklist before claiming the regression resolved.

## Immediate next actions

1. Pull and rebuild the current branch; confirm Settings/status shows **Gemini Live**, not Gemini Audio, for the normal Gemini voice path.
2. Run three benign supervised tasks: a conversational response, opening a harmless app, and one simple verified UI action. Record path label, timings, and exact sanitized errors.
3. If Live disconnects, verify bounded visible fallback and stop behavior; do not proceed to destructive tasks.
4. Capture the results in a regression checklist and use them to close R0 gaps before starting broader feature work.
