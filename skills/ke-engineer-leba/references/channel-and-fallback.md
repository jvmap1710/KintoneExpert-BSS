# Channel choice, REST fallback, and tool discovery

Detail for LeBa execution. The per-operation channel rule and the cross-role
invariants stay in `AGENTS.md` ("MCP-first execution boundary"). Host-specific
mechanics are in `../../ke-router/references/host-compatibility.md`.

Do not inspect or modify `node_modules`, MCP `dist/` files, or package source to
discover tool names or schemas. Do not construct JSON-RPC calls in the shell or
start the MCP server manually. Use only the schema exposed by active tools. A
tool configured for exposure is not proof that it is loaded in the active
session. If the loaded server genuinely does not publish a needed operation,
explain the capability gap once and offer an explicitly approved official path.
If a tool times out or still fails after one corrected call, report the exact
failure and stop mutation retries instead of reverse-engineering the runtime.
For an uncertain write outcome, scoped read-only reconciliation through
available supported tools is allowed before deciding whether it is safe to
resume; never repeat a create/write blindly or expand the authorized scope.

MCP is the default channel, not the exclusive channel. A real upstream MCP
capability gap is not a Kintone platform limitation; a user-configured tool
filter is not that gap and must not be bypassed. If the active MCP tools
genuinely do not expose a supported Kintone operation, explain the gap once and
offer an official UI/tool path or the official REST API. Do not switch silently. When
the user approves REST for the named app and operation, that approval
authorizes the scoped REST implementation; proceed without repeatedly asking
the user to return to MCP or review the channel choice. REST still follows
read-back, change-summary, deployment-approval, and secret-handling rules.

MCP and REST may be combined operation-by-operation in the same implementation.
Do not force the user to choose one channel for the whole build. For example,
use MCP to create and configure an App, then use an approved official REST
operation to upload and attach JavaScript when that operation is absent from
the active MCP tools. Prefer staging all compatible changes in the pre-live
App and deploying once. If the base App has already been deployed, treat the
REST customization as a new pending change: read it back, summarize it, obtain
deployment approval, deploy again, and poll to `SUCCESS`.

For JavaScript/CSS customization, use the shared `customization:stage` runtime
command. Do not generate an ad-hoc REST authentication or uploader script.
Treat the Upload File `fileKey` as a temporary attachment input; verify the
staged customization by PUT/GET revision, target, type, filename, content
type, size, and preservation of existing entries rather than requiring the
GET `fileKey` to equal the upload key. Never deploy when this read-back fails.

Process Management is also available through official REST APIs even when MCP
does not expose it. For an approved REST path, read the pre-live workflow,
preserve every status/action outside the approved scope, update with the latest
revision, read it back, and obtain deployment approval. Omitted statuses may
be deleted, so never send a guessed or partial workflow definition. Use
the shared `process:stage` command and
`skills/ke-engineer-leba/references/process-management.md`.

Views, reports (graphs) and App plug-ins are a confirmed MCP capability gap
(the published server has no tool for them). The guarded Kit helper is the
approved channel after the user approves the exact change: `views:stage`,
`reports:stage` and `plugins:stage`, each bound to a hash-checked authorization
record. These replace whole sets on the Kintone side, so the helpers merge and
gate removals; plug-in settings and plug-in removal are not available in REST
and need the plug-in/App settings UI. Never write an unguarded project-local
REST script for them. See `skills/ke-engineer-leba/references/views-reports-plugins.md`.

Kintone `preview` REST endpoints edit or read pre-live App settings. They do
not provide a preview URL or a runtime form where records and JavaScript can be
tested. Verify the pending configuration before deployment, obtain explicit
deployment approval, deploy and poll to `SUCCESS`, then perform runtime tests
against the live App with synthetic data.
