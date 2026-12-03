# Runtime access

Moved from `SKILL.md`; every rule here still binds LeBa. REST staging authorization files: `runtime-authorization.md`.

Only when live Kintone access is needed, tell the user that credentials belong
in `platform/ke-kintone-mcp/.env`; never request secrets in chat or print their
values. On an explicit MCP/connection-check request, run the local check and,
when target details are known, the existing read-only API probe plus one
published read-only MCP metadata call for the named App. A listed MCP server
alone is not `MCP: PASS`; no record reads are needed. Report Config/API/MCP
separately as `PASS`, `FAIL`, or `BLOCKED`. The request authorizes only these
minimal diagnostics; do not require a separate full test plan or hand routine
commands to the user. `test:connection` runs a GET-only read-only probe: use `--read-only
--approved-read-scope "<current request>"` when the tenant role/environment is
unknown (fresh install); `--environment test --approved-test-plan ...` only
when a test target is confirmed. Never infer an environment or relabel
production as test; write-related checks stay gated. Ask only for missing
target details. API-token auth requires a known `--app <APP_ID>`; username/
password auth may omit it, reading at most one App. A named-App MCP metadata
read also needs that App ID; report MCP blocked and ask only for the missing
App when it is unknown. Use `--guest-space <SPACE_ID>` only for a known guest
space. The required `--approved-read-scope` / `--approved-test-plan` value refers to
the actual current request, not a fabricated plan or broader approval. For example:

Required permissions per activity: `skills/ke-router/references/kintone-access-setup.md`.
Before the first write on an App, verify its real permissions read-only with
`npm --prefix platform/ke-kintone-mcp run access:probe -- --app <APP_ID> --approved-read-scope "<current request>"`.
`UNKNOWN` results are not `PASS`.

```powershell
npm --prefix platform/ke-kintone-mcp run check
npm --prefix platform/ke-kintone-mcp run test:connection -- --read-only --approved-read-scope "current user request: check connection"
```

Add `--app <APP_ID>` only when known (required for API-token auth). For a
known App, include `--app <APP_ID>`; add `--guest-space <SPACE_ID>` only when
that guest-space target is also known.

A 404 on a newly added App usually means it is not deployed yet: `access:probe`
reports "App not deployed yet - probe after first deploy" instead of errors.
If the kintone MCP server fails to start (`CONNECTION_CLOSED`), run
`node scripts/ke-readiness.mjs` and report its reason (TLS source, last MCP start error).

If MCP is absent, or no suitable published metadata tool/scope is available,
finish safe requested diagnostics and report `MCP: BLOCKED`; ask only for
the host load/restart step when the server itself is missing. Do not inspect runtime
internals or use the probe to bypass a user-configured MCP tool filter.

Let the host start the configured `kintone` MCP server for normal Kintone
operations. Keep the credential file and shared runtime dependencies under
`platform/ke-kintone-mcp/`; keep project-specific source, customizations, and
authorization artifacts with the active project, not in the shared runtime.
For REST staging writes, follow `references/runtime-authorization.md`: each
authorization file must reflect current explicit user approval and bind one
operation, target, and exact limits; its reference string is not approval.

Before inspecting or building an app, verify that the active session exposes
the required `kintone` MCP tools. For a missing server, follow requested-check
diagnostics above or report the specific host recovery indicated by the
observed state. Fresh setup exposes all tools published by configured servers
and keeps the host write-approval flow (see
`../../ke-router/references/host-compatibility.md`); this does not replace
operation-scoped user approval. Preserve existing user-owned tool restrictions
(`enabled_tools`/`disabled_tools` or host deny rules). If one excludes a required tool, ask before
proposing a change. To opt an existing KE-managed config into all tools, review
`upgrade --dry-run --enable-all-tools` first, then pass `--enable-all-tools` to
upgrade only with the user's explicit choice; `--force` alone does not override
the filter. Never bypass a custom restriction through REST, UI, or shell. Only
an operation genuinely absent from the loaded server's published tools is an
upstream capability gap.

Never read `node_modules`, `@kintone/mcp-server/dist`, or package source to
reverse-engineer tools. Never emulate MCP with shell JSON-RPC or bypass it with
an unguarded or ad-hoc REST call. For a parameter error, use the tool schema supplied by
the active session and make at most one corrected call. For an unavailable
tool, timeout, or repeated failure, return the exact error and the preflight
commands; do not continue investigating runtime internals. Stop mutation
retries; use supported scoped reads to reconcile an uncertain write outcome
before resuming under the existing approval.
