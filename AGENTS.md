# SKYDIVE Agent Instructions

```mermaid
flowchart TD
  V[Voice] --> L[Gemini Live: intent + arguments only]
  L --> R[Tool router: validate, safety, dedupe]
  R --> S[Skills: WhatsApp, apps, sites, media]
  R --> G[Generic: act by name]
  S --> T[Targeting ladder]
  G --> T
  T --> A[Act]
  A --> C[Verify expected result]
  C --> L
```

## Targeting ladder

Use the first one that works:

1. Deep link or URL (no clicking at all).
2. Browser DOM through the extension.
3. Windows UI Automation, found by name.
4. Local Windows OCR.
5. Screenshot coordinates (last resort, never for send, delete or buy).

## Rules the whole system obeys

- The model chooses *what*. Local code chooses *where*.
- One common command = one tool call.
- Nothing is "done" until its expected result is observed.
- Ambiguous means ask. Never pick the first match.
- Never retry a send automatically.

## Latency targets

Targets to measure, not guarantees; assume the app is already open:

| Stage | Target |
| --- | ---: |
| End of speech to tool call | under 900 ms |
| Find the element | under 150 ms |
| Act and verify | under 500 ms |
| Total | under 2 s |

# Project requirements

**PROJECT:** SKYDIVE, a Windows voice desktop agent (Tauri, Rust, React, Gemini Live).

**PRIORITIES, in order:** never do the wrong irreversible action; reliability; latency (1–2 s for common commands); zero cost (free tiers and on-device only).

## For every task

1. Read the relevant code first. State what exists today with file and function names.
2. If the task description disagrees with the code, say so before changing anything.
3. Write the acceptance criteria as a checklist, then tests where possible.
4. Implement the smallest change that meets them.
5. Run: `pnpm typecheck`, `pnpm test`, `pnpm build`, `cargo test --manifest-path src-tauri/Cargo.toml`, and `cargo check --manifest-path src-tauri/Cargo.toml`.
6. Review your own diff against every criterion. Mark each PASS, FAIL, or NEEDS-USER, with evidence (command output, test name, log line).
7. Fix FAILs and recheck, at most 3 rounds. Then stop and report what still fails.
8. Append the result to `PROGRESS.md`.

## Never

- Claim something works without running it.
- Delete, skip, or weaken a test to pass.
- Add a paid service.
- Weaken a safety check.
- Log keys, message text, or screenshots.
- Treat work requiring real Windows, a microphone, or a real account as validated unless it was actually run there; mark it **NEEDS-USER** and give exact manual steps.
