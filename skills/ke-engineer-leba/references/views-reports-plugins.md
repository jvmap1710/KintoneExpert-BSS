# Views, reports (graphs) and App plug-ins through the guarded Kit helper

`@kintone/mcp-server` 1.11.2 has no tools for App views, reports (graphs) or
App plug-ins. This is a real MCP capability gap, not a Kintone limitation, so
the tier-2 channel is the Kit's guarded REST helper, after the usual approval
of the exact change (see `channel-and-fallback.md`). Never write a project-local
REST script for these; the shared commands bind authorization, hash, removals
and read-back. They write to the pre-live App only and never deploy; deployment
stays a separate approval and uses the MCP deploy tool.

Operations: `views.stage`, `reports.stage`, `app-plugins.stage` (see
`runtime-authorization.md`). Config files live under
`projects/<slug>/private/`; commands run from the repository root.

## Flow (all three)

1. Read current state read-only with the helpers (no authorization needed; GET
   only; JSON includes IDs; add `--preview` for pre-live settings, default is
   live; `--guest-space <ID>` for a Guest Space):

```powershell
npm --prefix platform/ke-kintone-mcp run views:read -- --app <APP_ID> [--preview]
npm --prefix platform/ke-kintone-mcp run reports:read -- --app <APP_ID> [--preview]
npm --prefix platform/ke-kintone-mcp run plugins:read -- --app <APP_ID> [--preview]
```
2. Show ONE change summary (what is added/updated/removed, environment
   classification) and get the user's approval for those exact settings.
3. Create the authorization record, then stage:

```powershell
npm --prefix platform/ke-kintone-mcp run authorize:write -- --operation <views.stage|reports.stage|app-plugins.stage> --project <SLUG> --environment <ENV> --app <APP_ID> --config <CONFIG_PATH> --approval-reference "<date + short quote>" [--removed-views-json '["Name"]' | --removed-reports-json '["Name"]']
npm --prefix platform/ke-kintone-mcp run <views:stage|reports:stage|plugins:stage> -- --project <SLUG> --environment <ENV> --app <APP_ID> --config <CONFIG_PATH> --authorization <approval-file.json> [--allow-removals] [--skip-installed-check]
```

4. Ask the separate deployment approval, deploy (MCP deploy tool first, otherwise `app:deploy`), poll to `SUCCESS`.
5. Hand off to Mit Quick Verification (below).

Editing the config after the record is created requires a new record (the hash
no longer matches). Add `--guest-space <ID>` for a Guest Space.

## Views (`npm run views:stage`)

`PUT /k/v1/preview/app/views.json` replaces ALL views, so the command merges.
Config (`removeViews` optional; every view needs an explicit `index`; the key is
the view name):

```json
{
  "views": {
    "Open tickets": { "index": 2, "type": "LIST", "fields": ["title", "due_date"], "filterCond": "Status not in (\"Done\")", "sort": "due_date asc" },
    "Due calendar": { "index": 3, "type": "CALENDAR", "date": "due_date", "title": "title" },
    "Board": { "index": 4, "type": "CUSTOM", "html": "<div id=\"board\"></div>", "pager": false, "device": "DESKTOP" }
  },
  "removeViews": []
}
```

- Index collisions: enabling a workflow for the first time makes Kintone add
  the built-in "(Assigned to me)" view at index 0, so a new view at index 0 fails.
  `views:stage` names the occupied index and the next free index in its error,
  and `authorize:write` warns beforehand (it reads the current views when
  credentials are available). Read the views first and pick a free index.
- Existing views not named in the config are preserved exactly (read-only `id`
  dropped, `builtinType` kept). The built-in "(Assigned to me)" view cannot be
  modified by the helper.
- Removal gate: deleting a view needs both `removeViews` in the config and the
  same names in the authorization (`--removed-views-json`), plus
  `--allow-removals` on the stage command. Any mismatch or missing flag refuses
  before the PUT. Show the exact removals to the user first.
- Offline checks: type is LIST/CALENDAR/CUSTOM, `fields`/`date`/`title`/sort
  codes exist in `preview/app/form/fields.json`, subtables/labels/spacers cannot
  be list columns, calendar `date` is a date field, indexes are unique across the
  merged set, `filterCond` has balanced quotes/parentheses and no order by/limit.
- Kintone renumbers view indexes from 0 on save (read-back compares by name and relative order, not absolute index). Adding the first view to an App hides Kintone's default all-records list, so add a LIST view first if users need the table.
- Read-back compares every view (and the revision) to the merged request.
  Custom views (JavaScript-rendered) still need customization for behaviour.

## Reports (`npm run reports:stage`)

`PUT /k/v1/preview/app/reports.json` also replaces ALL reports; same merge,
`removeReports` / `--removed-reports-json` / `--allow-removals`.

```json
{
  "reports": {
    "Tickets by month": { "index": 1, "chartType": "COLUMN", "chartMode": "NORMAL",
      "groups": [{ "code": "due_date", "per": "MONTH" }],
      "aggregations": [{ "type": "COUNT" }],
      "filterCond": "", "sorts": [{ "by": "GROUP1", "order": "ASC" }] }
  }
}
```

`chartType`: BAR, COLUMN, PIE, DONUT, SCATTER, LINE, AREA, SPLINE, SPLINE_AREA,
PIVOT_TABLE, TABLE. `per` (YEAR..MINUTE) only on date/date-time group fields.
SUM/AVERAGE/MAX/MIN need a NUMBER or CALC `code`; COUNT has none. Omitted
`sorts` defaults to `[{"by":"TOTAL","order":"DESC"}]` and `chartMode` to
NORMAL (the values Kintone returns). Reports with a `periodicReport` cannot be
modified by the helper (use the UI); preserved reports keep theirs untouched.

## App plug-ins (`npm run plugins:stage`)

Config: `{ "add": ["<32-letter plugin id>", ...] }` (max 100).

- `GET /k/v1/plugins.json` lists installed plug-ins and usually needs a Kintone
  administrator. On HTTP 403 the command stops with a clear message and writes
  nothing; use an administrator login, or confirm the IDs in System
  Administration > Plug-ins and rerun with `--skip-installed-check` (Kintone
  still rejects IDs that are not installed).
- `GET /k/v1/preview/app/plugins.json?app=` is the baseline and read-back;
  `POST /k/v1/preview/app/plugins.json` with `{app, ids, revision}` adds only
  the IDs not already on the App. Already-added IDs are skipped (idempotent;
  nothing is written when all are present).
- `npm --prefix platform/ke-kintone-mcp run plugins:installed` (read-only)
  lists installed plug-ins as id/name/version, paginated; a 403 means an
  administrator login is needed. Use it to get IDs; never scrape the Add
  plug-in page.
- `npm --prefix platform/ke-kintone-mcp run plugins:install` installs a plug-in
  ZIP into the tenant first when it is not installed yet (tenant-scope
  `plugin.install` authorization; reuse if already installed; never updates). See
  [plugin-installation.md](plugin-installation.md).
- The REST API cannot remove a plug-in from an App and cannot set plug-in
  settings. Removal and configuration are UI steps (Playwright, with user
  approval of the exact step; the user signs in). For configuration follow
  "Configure settings in the browser" in
  [plugin-installation.md](plugin-installation.md) (what to configure:
  [native-plugin-configuration.md](native-plugin-configuration.md)). Record
  configuration as UNVERIFIED until checked at runtime.

### Rule feasibility (design question before configuring)

Before attaching or configuring a plug-in rule that targets fields, read the
target fields' `required` flag and similar static constraints (uniqueness,
read-only/calculated, hidden by default, Field ACL) from the App's field
settings. A rule that conflicts can never fire or can never be satisfied, e.g.
a "required on transition" rule on a field that is always required. Do not
configure it silently: raise it to the user as a design question (change the
field constraint, change the rule, or drop it) and record the decision.

## Mit checks (Quick Verification)

- Views: read back names/types/fields/filter/sort and index order with
  `views:read` (`--preview` before deploy, live after); after deployment open each view in the live App (Playwright) and
  confirm it loads and the filter returns the expected synthetic records.
- Reports: read back chartType/groups/aggregations/sorts with `reports:read`; after deployment open
  the graph and compare totals to a count of synthetic records.
- Plug-ins: read back the plug-in list with `plugins:read`; after deployment verify the
  plug-in's runtime behaviour. A staged, undeployed change is configuration
  level only.
- Kintone renumbers report indexes from 0 on read-back (verification compares by name and relative order); PIE reports have no `chartMode`; graphs cannot group by subtable fields.
