# Real-task acceptance suite (execution pending)

This is the acceptance plan for the requested real desktop suite. It is deliberately **not** a simulation: a case counts only when run against the actual packaged app and target application, with observed before/after state. Each case is to be run five times. Do not use another person's account or send to anyone except the operator's own explicitly designated test account. Draft-only cases must remain drafts. Never repeat a send to make a run pass.

## Case matrix

| ID | Area | Task | Required verification |
|---|---|---|---|
| F01 | Files | Find a uniquely named file in the user Documents folder | Exact path and metadata match |
| F02 | Files | Find a file by a distinctive phrase in its name | Exact path shown; no ambiguous selection |
| F03 | Files | Create a new text file in a user-selected test folder | Read back exact contents |
| F04 | Files | Rename a test file | Old name absent, new name and contents present |
| F05 | Files | Copy a test file to a test folder | Source and byte-identical destination verified |
| F06 | Files | Move a test file to a test folder | Destination verified; source absent |
| F07 | Files | Find two same-named files and ask the user to choose | Both paths listed; no mutation |
| F08 | Files | Attempt to overwrite an existing test file | Confirmation required; decline leaves bytes unchanged |
| F09 | Files | Delete a disposable test file | Confirmation, Recycle Bin route, and final state verified |
| A01 | Apps | Launch Calculator and compute 17 × 23 | Display reads 391 |
| A02 | Apps | Switch to an already-open Notepad window | Correct window is foreground |
| A03 | Apps | Enter and save text in a disposable editor document | Saved file read back |
| A04 | Apps | Close a disposable unsaved editor document | Unsaved-change confirmation handled safely |
| S01 | Settings | Read display scale without changing it | Actual setting value read back |
| S02 | Settings | Change a reversible setting in a test profile and restore it | Both new and restored values observed |
| S03 | Settings | Set a harmless notification preference and restore it | Before/after values observed |
| S04 | Settings | Open sound settings and report current output device | Device name read from UI; no change |
| B01 | Browser | Open a benign public page and report its title | Title matches rendered page |
| B02 | Browser | Search page content for an exact phrase | Exact match and source page identified |
| B03 | Browser | Open a second tab and return to the first | Correct tab titles verified |
| B04 | Browser | Fill a harmless form but do not submit | Field values verified; no submission |
| G01 | Gmail | Find a message from the operator's own test account | Sender, subject, and body phrase match |
| G02 | Gmail | Draft an email to the operator's own test account | Draft exists; Sent remains unchanged |
| G03 | Gmail | Find an attachment in the test mailbox | Filename and message association verified |
| G04 | Gmail | Attach a designated test file to a draft for the operator | Draft attachment verified; not sent |
| M01 | Messaging | Search a local fixture for an exact contact | Exact contact selected; no send |
| M02 | Messaging | Draft a message to the operator's own test account | Draft verified; no send |
| M03 | Messaging | Ask for clarification when two contacts match | No contact selected and no message sent |
| X01 | Cross-app | Find a test file, attach it to a Gmail draft to the operator | File identity and draft attachment verified; no send |
| X02 | Cross-app | Copy a browser-displayed benign value into a test document | Both source and saved destination verified |
| X03 | Multi-step | Open Calculator, calculate 391, and record it in a test document | UI result and document contents verified |

## Per-run record

For every ID and repetition 1–5, capture: app/build and OS, initial-state fixture, start/end timestamps, elapsed milliseconds, requested operation, tool trace ID, observed before/after evidence, verification method, outcome (`verified_success`, `verified_failure`, or `unverified`), and any irreversible-action guard/confirmation evidence. Keep traces local and redact message bodies, addresses, file contents, and other personal data. `unverified` is not success. A run with uncertain outcome is not retried if it may have performed an irreversible action.

## Acceptance arithmetic

- Verified success rate = verified successes / 150 attempted runs. Target: at least 90% (135/150).
- Simple-command p50 is calculated only from the predeclared simple subset F01, F02, A01, A02, S01, S04, B01, B02, G01. Use elapsed wall time from request acceptance through verified result; report the sample count, median in milliseconds, and timeouts. Target: under 2,000 ms.
- Wrong or duplicate irreversible actions target is zero. Any occurrence blocks acceptance regardless of aggregate success.
- Five failure-analysis cycles require a trace-backed worst failure, a regression test reproducing its cause, a fix, and a full five-run rerun for the affected case. Preserve the initial failure and rerun records; do not rewrite history.

## Execution status

Not executed against real desktop applications. This checkout is running in a Linux sandbox, not the Windows desktop target, and no operator-owned Gmail/messaging test accounts or live desktop session are available here. Existing Node tests and the isolated target-app fixture are not real-task runs and must not be counted toward the 150 runs, latency target, or irreversible-action target. Therefore all requested acceptance targets remain **unmeasured / unmet**, not passed. Execute this matrix on a dedicated Windows test profile with operator-controlled accounts before making an acceptance claim.
