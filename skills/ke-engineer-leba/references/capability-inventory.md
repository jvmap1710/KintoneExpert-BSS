# Complete capability inventory and approved loading

Moved from `SKILL.md`; every rule here still binds LeBa.

After reviewing the design, inventory tools for the whole intended build,
not only the first write. Use the capability table in
`references/build-and-deploy-template.md` before requesting configuration
approval. Cover applicable operations: Space inspection/creation and App
placement; App creation; fields/layout/views; lookups/related records/actions;
workflow/permissions; JavaScript/CSS attachment; read-back; deployment/status;
browser runtime verification and Mit's scoped tests. Mark excluded operations
`N/A` with a reason instead of using them outside the task. Fresh KE
configuration exposes all tools published by configured servers; this does not
authorize out-of-scope operations. App-write readiness alone does not establish
Space or browser readiness.

Include the read-only access-probe result for each target App
(`access:probe`; see `skills/ke-router/references/kintone-access-setup.md`);
`UNKNOWN` permissions are unverified, not available.

For each operation, list the exact server/tool name and published schema when
available, proposed channel, target/environment, read/write effect, policy
status, local dependency/config status, session-loaded status, approval, and
verification evidence. Never invent a tool name from an operation label. Use
active published schemas or a trusted upstream tool declaration to identify
an exact candidate; otherwise mark it `UNRESOLVED` and explain the discovery
blocker without reverse-engineering runtime internals. An upstream declaration
is not proof that a tool is loaded in this session.

Gather all known missing dependencies/servers into one reviewable configuration
proposal. Include Playwright up front when Space UI work or runtime evidence
requires it; DevTools remains diagnostic, not an automatic replacement.
Preserve user-owned tool filters on upgrade. If a required tool is excluded,
explain the limitation and ask before proposing a config change. Separate
approval to install/configure/load tools from authority to perform tenant
writes, deploy, delete, or create test records. Project creation or general
plan approval alone does not approve security/config changes. Do not install
dependencies or edit config silently.

Once setup is authorized, apply the approved configuration and setup using the
existing Kit tooling, preserving unrelated and user-owned settings. Keep
the host's write-approval flow (see
`../../ke-router/references/host-compatibility.md`); tool exposure is not
tenant authorization. Plan one consolidated host load/restart step after all
dependencies, configuration, and required local credentials are ready. Do not
request stage-driven reloads or claim the agent can hot-load tools. If the host
still fails, diagnose the observed issue and follow its required recovery.
Resume by checking the entire inventory against tools actually exposed by the
new session. Keep
`INSTALLED`, `CONFIGURED`, `SESSION LOADED`, and `VERIFIED` distinct. Verify
with safe schema/local checks and authorized scoped reads; do not issue dummy
writes to test readiness. A loaded write tool is not an executed write PASS.

Before the first dependent write, report remaining blockers and do not label
the whole build ready while a required capability is unavailable. An approved,
independent subset may proceed only with the remainder explicitly blocked.
If scope changes, update the inventory and seek approval only for the new
configuration/operation delta. Do not toggle tool filters for ordinary tasks;
preserve any custom filter unless the user explicitly approves changing it.

## Known MCP capability gaps with a guarded Kit helper

The published Kintone MCP (1.11.2) does not expose these; the guarded Kit REST
helper is the approved channel once the user approves the exact change. Mark
them with this channel in the inventory instead of `UNRESOLVED`:

| Operation | Channel | Command / operation | Reference |
| --- | --- | --- | --- |
| App views (list/calendar/custom) | Kit REST helper | `views:stage` / `views.stage` | `views-reports-plugins.md` |
| Reports (graphs) | Kit REST helper | `reports:stage` / `reports.stage` | `views-reports-plugins.md` |
| Add App plug-ins | Kit REST helper | `plugins:stage` / `app-plugins.stage` | `views-reports-plugins.md` |
| Read views / reports / App plug-ins (IDs, order) | Kit REST helper, read-only, no authorization | `views:read`, `reports:read`, `plugins:read` (`--preview` for pre-live) | `views-reports-plugins.md` |
| Plug-in needed for a requirement | `plugins:installed` check, then `plugins:stage` + browser configuration; if not installed, the approved-plan download/install flow (ask the user for form details and consent) | `plugins:installed`, `plugins:stage` | `plugin-installation.md`, `native-plugin-configuration.md` |
| Plug-in settings, plug-in removal | Plug-in settings UI via Playwright, user-approved | none (REST cannot do it) | `views-reports-plugins.md` |
