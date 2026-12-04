# Browser evidence and diagnostics

Channel priority per operation is MCP, then official REST, then Playwright.
Do not use browser settings pages to perform a read/write that MCP or the Kit's
guarded REST helpers already support. Before switching to the browser, state
the exact operation that neither MCP nor REST can do (for example plug-in
settings pages or UI-only features). A missing/unloaded MCP, authentication
failure, timeout or user-disabled tool is not permission to substitute
Playwright. Diagnose the cause and report the affected operation blocked.
Visual rendering, browser event behavior and screenshots are separate evidence
requirements that metadata/record APIs cannot satisfy; Playwright is the
channel for those. Browser writes follow the same approval scope as MCP/REST
writes (AGENTS.md).

Playwright MCP is KE's primary browser channel for every expert. Use it when a
claim depends on what a user can actually see or do in Kintone: form content,
labels, layout, validation, lookup behavior, action visibility, workflow,
runtime JavaScript, responsive behavior, or a final deployed result.

## Browser retry budget

After 3 failed attempts to locate or operate a control or page (element not
found, click had no effect, navigation or evaluate returning nothing useful),
stop. Take one screenshot of the current state and report BLOCKED with what was
tried (page, selectors/snapshot refs, outcome of each attempt) and what is
needed to continue. Do not loop navigate/evaluate/retry beyond the budget, and
do not switch to another channel to work around the block. A new, different
user instruction resets the budget.

## Playwright operating contract

1. Confirm the target project, environment, App ID/link, account role, and
   intended evidence before opening or changing anything.
2. By default, start an isolated browser session with no shared persisted
   login. A valid explicit `KE_PROJECT_SLUG` plus `KE_BROWSER_IDENTITY` binding
   opts into the project/role persistent profile; partial or invalid bindings
   fail closed. Ask the user to sign in manually when authentication is needed;
   never read, request, type, expose, or store a password, cookie, token, or
   browser storage value. Before switching project, account, or role, close the
   browser context and sign in again. Never reuse a customer session across
   projects.
3. Prefer accessibility and DOM evidence for text, values, controls, and
   state. Add a screenshot when visual layout, color, spacing, or presentation
   is material.
4. Browser writes follow the same scope and approval rules as MCP/REST.
   Read-only inspection is allowed for the active task. A smoke-test request
   authorizes only its bounded synthetic records and workflow actions.
5. Keep navigation within the configured customer tenant and links required by
   the task. Do not inspect unrelated open tabs or browser-profile data.
6. The isolated default stages artifacts in the ignored
   `.tmp/browser-output/session-*` directory, which is also the Playwright
   process working directory. Save screenshots/snapshots with a **bare
   filename** (e.g. `form-new.png`): they land in that session directory,
   never in the Kit root. Do not pass absolute or `..` paths in isolated mode;
   Playwright restricts named files to that directory. In bound mode
   (`KE_PROJECT_SLUG` + `KE_BROWSER_IDENTITY`) the working directory is
   `projects/<slug>/private/browser-evidence/<identity>/`, so bare filenames
   are saved there directly. Before project reporting, validate the project and save or move raw screenshots,
   traces, and browser logs to
   `projects/<project-slug>/private/browser-evidence/<run-id>/`. Reports under
   `output/` contain redacted evidence IDs, not secrets or customer data; never
   report a staging path as project evidence.
7. Record evidence with: evidence ID, timestamp, page URL/App ID, account role,
   action, expected result, actual result, and artifact path when applicable.
8. If Playwright cannot execute a required runtime check, mark it `BLOCKED`.
   API, configuration, or unit evidence is not a substitute for browser
   runtime evidence.

## Plug-in settings via browser

For configuring App plug-in settings (a REST/MCP gap), follow "Configure
settings in the browser" in
[plugin-installation.md](../../ke-engineer-leba/references/plugin-installation.md);
that procedure uses the evidence rules above.

## Chrome DevTools escalation

Chrome DevTools MCP is KE's diagnostic microscope, not the default click path.
Use it only after Playwright reproduces or observes one of these conditions:

- a JavaScript exception, missing source map, or unexpected console message;
- a failed, slow, duplicated, or malformed network request/response;
- a DOM class, event, computed-style, or script-loading discrepancy;
- a material page-load or interaction performance problem.

Diagnostic flow:

1. Reproduce with Playwright and capture the exact URL, timestamp, action, and
   visible symptom.
2. Open the same scenario with Chrome DevTools MCP. Inspect only the relevant
   console entries, requests, DOM/style state, or performance trace.
3. Redact authorization headers, cookies, payload personal data, and unrelated
   requests. The runtime is configured to redact sensitive network headers,
   disable usage statistics, and avoid CrUX URL sharing.
4. Return the root cause or the narrowest supported hypothesis, linked to the
   Playwright evidence ID. Hand code/configuration fixes to LeBa and
   requirement ambiguity to Tèo.
5. Re-run the user-visible path with Playwright after a fix. A clean console
   alone is not proof that the business flow works.

Example: if the OT-hours field does not turn red, Playwright proves the visible
failure and captures the screenshot. Chrome DevTools then checks whether the
customization file returned 200/404, whether a console exception stopped it,
and whether the expected class and computed style reached the field. After the
fix, Playwright repeats the same case and supplies the acceptance evidence.
