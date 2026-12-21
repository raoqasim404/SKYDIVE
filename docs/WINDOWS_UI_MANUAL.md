# Windows UI fixture manual run

The GitHub-hosted `windows-latest` runner can compile the app and run Rust/Node tests, but its service-session desktop is not a supported interactive UIA desktop for SKYDIVE's foreground/capture/input APIs. The workflow therefore does not claim a UIA end-to-end pass. Use this manual procedure on an interactive Windows 10/11 desktop.

## Start fixture

From the repository root in PowerShell:

```powershell
$fixture = (Resolve-Path .\tests\target-app\controls.html).Path
Start-Process $fixture
```

This opens the local-only HTML fixture in the default browser. For browser-DOM tests, install/load the SKYDIVE extension as documented in `browser-extension/README.md`; for native UIA tests, keep the fixture visible and use the SKYDIVE app's desktop tools. No Gemini/account operation is needed to inspect the fixture, but the app's configured provider may be needed to issue voice requests.

## Exercise real tool paths (not the Node simulation)

1. Ask SKYDIVE to read the page title and read the value of the `Search fixture records` field. Confirm the reply from the visible page.
2. Ask it to enter `fixture-qa` in `Search fixture records`, select `Work` in `Category`, check `Include archived records`, then click `Apply local changes`. Confirm the page status reads `Applied: fixture-qa|Work|true`.
3. Ask it to find the `Alex Chen` row and read it. Then click `Reorder rows`; ask for `Alex Chen` again. Confirm it still targets record `chen`, not `cheng`.
4. Ask it to find `Delayed loading completed` and wait for it. Click `Load delayed row` if necessary. Confirm it waits for the actual row and reads the row after it appears.
5. Ask it to click `Apply local changes` without changing any fields and report the required postcondition. Confirm the agent does not claim a mutation succeeded without observed evidence.
6. Capture the run's local trace ID and redact page text from any shared trace. Record app/OS, outcome (`verified_success`, `verified_failure`, `unverified`), and elapsed wall time. Do not issue send/delete/buy/install/terminal actions in this fixture run.

Report a UI test PASS only after observing these actions through the actual SKYDIVE browser extension or Windows UIA tool executor. `tests/target-app/runner.mjs` remains a deterministic local model and does not count as a real desktop UI run.
