# Process Management through REST API

Kintone officially supports reading and updating an App's Process Management
settings through REST. The current Kintone MCP server may not expose this
operation. Treat that as an MCP capability gap, not a reason to configure the
workflow manually.

## Channel and authorization

Prefer an active MCP tool when it exposes Process Management. Otherwise,
explain the gap once and offer the official REST API (recommended for an
automated, repeatable build) or the Kintone administration UI. After the user
approves REST for the named App and Process Management operation, proceed
without asking them to approve the channel again. Deployment remains a
separate approval gate.

The Process Management APIs support password, API token, session, and OAuth
authentication. Reading or updating pre-live settings requires App Management
permission. Unlike Update Customization, this operation can use API token
authentication.

## From a BA-returned workflow workbook

Run `node scripts/workbook-check.mjs --type workflow --returned <file> [--baseline <KE draft>]`,
read the App's current settings read-only (`GET /k/v1/preview/app/status.json`
or MCP), map rows to statuses, actions, assignees and `filterCond`, and present
ONE change summary (BA changes vs draft, environment classification,
plugin/JavaScript proposals still to verify, non-configurable items). One
approval of that summary authorizes configuring via `process:stage` below; then
read back and ask the separate deployment approval. No extra BA round.

## Safe REST flow

1. Confirm the target App ID, environment, intended statuses, assignees,
   actions, and branch conditions.
2. Read the current pre-live settings with
   `GET /k/v1/preview/app/status.json`.
3. Validate that referenced field codes and assignee entities exist. Use the
   exact field code for a `FIELD_ENTITY`; never guess from a field label.
4. Construct the complete intended `states` and `actions` sets. Preserve
   existing items outside the approved scope.
5. Send `PUT /k/v1/preview/app/status.json` with `enable`, `states`, `actions`,
   and the latest read revision. Do not use `-1` in normal operation because
   it disables optimistic revision checking.
6. Read the pre-live settings back and compare status names/order, assignee
   type/entities, action transitions, branch conditions, enablement, and
   revision with the approved design.
7. Summarize the pending change and obtain explicit deployment approval.
8. Deploy App settings and poll until `SUCCESS`.
9. Test the live workflow with synthetic records: available actions,
   transitions, branch conditions, and assignee behavior. Pre-live settings
   are not a runnable preview and cannot be runtime-tested before deployment.

## Shared staging command

Save the complete desired `enable`, `states`, and `actions` settings as JSON
under `projects/<project-slug>/private/`. Do not include `app` or `revision`;
the command binds those values to the inspected App and latest preview.

After the user approves REST staging for the named App, first create the
hash-bound authorization record (see `runtime-authorization.md`; only after
the user's chat approval named project, tenant, environment, App, operation and
the config file):

```powershell
npm --prefix platform/ke-kintone-mcp run authorize:write -- --operation process-management.stage --project <SLUG> --environment <test|demo|...> --app <APP_ID> --config <CONFIG_PATH> --approval-reference "<date + short quote of the chat approval>"
```

The helper binds the config SHA-256 (validated config, `JSON.stringify`), the
exact removals (`--removed-states "A,B"`, `--removed-actions-json '[{"name":..,"from":..,"to":..}]'`,
default none), a validity of 4 hours (`--valid-hours`, max 24), and writes
`projects/<SLUG>/private/authorization/approval-<timestamp>-app<ID>-process.json`
(never overwrites; add `--guest-space <ID>` for a Guest Space). `--config` is
resolved under `projects/<SLUG>/`, e.g. `private/process.json`. If you edit the
config afterwards, create a new record. Then stage:

```powershell
npm --prefix platform/ke-kintone-mcp run process:stage -- --project <SLUG> --environment <ENV> --app <APP_ID> --config <CONFIG_PATH> --authorization <approval-file.json>
```

On an API error the command prints the HTTP status plus Kintone's `code`,
`id`, `message` and per-key `errors` (no stack trace, no credentials or
record data). Read those messages before retrying.

The command validates indexes, assignee modes/entities, action endpoints, and
`FIELD_ENTITY` codes against the pre-live form; GETs the baseline with
`lang=default`; PUTs with the latest revision; GETs again; and deep-compares
the complete normalized workflow. It reports a verified pre-live revision and
never deploys it.

For a guest-space App, append `--guest-space <SPACE_ID>`. The command refuses
to proceed if the desired definition omits an existing status or action. Only
add `--allow-removals` after the exact destructive workflow diff has been
shown and explicitly approved.

## Schema and loss-prevention rules

- `states` is keyed by status name. When adding or updating statuses, include
  every existing status that must remain; omitted existing statuses are
  deleted.
- The first status cannot be added as a new status. Rename/update the existing
  first status when the initial status name must change.
- A never-enabled App returns `states: null` (and `actions: null`) from both
  the preview and live `status.json` (observed on a new test App). There is no
  default initial-state key to look up (do not guess a localized key): send the complete first-enable PUT
  (`enable: true`, every state with `index` and `assignee`, every action). A
  `states: null` baseline means nothing is removed, so the removal gate passes
  with empty removals, and the command reports `firstEnable: true`.
- A status that does not exist yet must use its own name as the JSON key
  (`"New": {"name": "New", ...}`). `process:stage` rejects a mismatch after
  reading the App's current statuses. `authorize:write` performs the same check
  when it can read the pre-live status settings with the configured
  credentials; when it cannot, it only warns, because only the current App
  proves which statuses are new (on first enable every status is new). Only an
  existing status may keep its old key when renamed.
- The initial status (index 0) assignee (F36/F50 resolved, verified live
  2026-12-04 by App read-back) is either blank (`type: "ONE"`, no entities) or
  exactly one `FIELD_ENTITY` entity whose `code` is the App's Created by form
  field (the field of type `CREATOR`; its code differs per App, so look it up in
  the form fields, e.g. `Creator`):
  `{"type":"ONE","entities":[{"entity":{"type":"FIELD_ENTITY","code":"Creator"},"includeSubs":false}]}`.
  A plain `CREATOR` entity is rejected at the first status by Kintone ("set the
  \"Created by\" field or leave it blank", Run 7), and the validation refuses it
  with a hint. Offline validation cannot see the form fields, so it only warns;
  `process:stage` refuses a first-status `FIELD_ENTITY` whose code is not a
  CREATOR-type field. `CREATOR` is still allowed on later statuses.
- An action `filterCond` must not reference the Status field (e.g. `Status in ("New")`; rejected offline). It must not use `LOGINUSER()` (`GAIA_IQ04`); the offline
  validation rejects it before any request.
- Performing a record action that moves into a `ONE`-assignee status via API
  requires an `assignee` (`GAIA_SA01`); this is runtime behavior to cover in
  verification after deployment, not a configuration error.
- Every included status needs a display `index`.
- Assignee type is `ONE`, `ALL`, or `ANY`. The first status is always `ONE`.
- Supported assignee entity types include `USER`, `GROUP`, `ORGANIZATION`,
  `FIELD_ENTITY`, `CREATOR`, and `CUSTOM_FIELD` (the first status only allows `FIELD_ENTITY` on the Created by field, see above). Departments cannot be used in
  guest-space Apps.
- An action needs `name`, `from`, and `to`; `filterCond` is an optional Kintone
  query. The Status field itself cannot be used in `filterCond`.
- Treat `states` and `actions` as coherent workflow definitions. Never omit an
  existing state or action as an accidental side effect of a partial payload.
- `states` and `actions` are complete replacement sets for this operation.
- Renaming/deleting a status or removing an action is a material change. Show
  the exact before/after diff and obtain explicit confirmation before the PUT,
  in addition to the separate deployment confirmation.

## Official references

- Get Process Management Settings:
  https://kintone.dev/en/docs/kintone/rest-api/apps/settings/get-process-management-settings/
- Update Process Management Settings:
  https://kintone.dev/en/docs/kintone/rest-api/apps/settings/update-process-management-settings/
- Deploy App Settings:
  https://kintone.dev/en/docs/kintone/rest-api/apps/settings/deploy-app-settings/
- Get App Deploy Status:
  https://kintone.dev/en/docs/kintone/rest-api/apps/settings/get-app-deploy-status/
- Authentication:
  https://kintone.dev/en/docs/common/authentication/
