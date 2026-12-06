# Production guard (Claude Code hook)

Load this only for work on a `production` profile. The order of steps (snapshot, plan, ticket, stage, deploy, rollback) is in `production-change-runbook.md`; this file is the rules and command reference. All checks run in code
(`scripts/hooks/ke-guard.mjs` + `platform/ke-kintone-mcp/scripts/lib/access-policy.mjs`);
you spend no tokens on them. Deny reasons are one line with the next step.

## Profiles and servers

- One MCP server per profile: `kintone-<name>` (e.g. `kintone-prod`). `.env` keys `KE_ENV_<NAME>_*`.
- `node scripts/env-sync.mjs` registers servers; restart the session afterwards.
- Name the profile and role in every plan, approval request and report: "PROD (production)".
- Ask which profile when the request does not say and several could apply. Never guess.
- A production write needs the user to name production (or the profile) in the approval.

## What the hook decides (Claude Code only)

| Case | Result |
| --- | --- |
| Read tool | Only the level check (App > Space > default must be >= read). Never needs a ticket. |
| Test-role write | Level check only. No ticket, no PROJECT.md check, no cap unless `MAX_WRITES` is set. |
| Production write | Level >= need, PROJECT.md agrees, valid ticket, under `MAX_WRITES`. |
| Unknown tool / unknown `kintone-*` server | Deny. |
| Session fingerprint differs from `.env` | Deny that profile: restart the session. |
| `kintone-delete-space` on production | Always deny. Do it by hand. |
| `kintone-download-file` with `ALLOW_DOWNLOAD=false` | Deny. |
| Legacy `.env` (no profiles) with server `kintone` | Allowed as in beta.2 (no guard). |

Levels: `none < read < edit < deploy < delete`. Need per tool: reads = read; add/update/comment/status
tools = edit; `kintone-deploy-app` = deploy (edit with `revert: true`); delete tools = delete.
Production `ACCESS=delete` is refused; grant delete per App in `KE_ENV_<NAME>_APPS`.

## PROJECT.md must agree (production writes)

The active project's "Environment targets" table must list every written App as `production` with a
user confirmation. Missing row, `test`, `unknown`, no confirmation, or no active project means deny.
Fix the table (with the user's confirmation), never the hook. Select the project with
`node scripts/ke-project.mjs use --project <slug>`.

## One ticket per change (operation `mcp.change`)

After the user approves the change in chat (naming production), create ONE ticket for the whole change:

```
npm --prefix platform/ke-kintone-mcp run authorize:write -- --profile PROD --project <slug> \
  --app 120,121 --tools update-form-fields,update-form-layout,deploy-app \
  --approval-reference "<date + short user quote>"
```

- `--tools write` means every non-delete write tool. Delete tools only when listed explicitly.
- `--operation mcp.change` is implied by `--tools`. Default validity 8h, max 24h (`--valid-hours`).
- Stored under `projects/<slug>/private/authorization/`. It binds profile, tenant origin, project, Apps, tools.
- Many calls, many Apps, many tools: still one approval. Do not hand-write or edit ticket files.
- On production the same command also runs the checkpoint (below); test profiles skip it.
- A call outside the ticket (other App or tool, or expired) is denied; ask the user to approve a new one.
- REST helpers (`*:stage`, `app:deploy`) use the same level and role policy; their authorization record is the ticket.

## Checkpoint, backup, revert (commands print one line per App; full data goes to files)

Run every command below from the Kit root as `npm --prefix platform/ke-kintone-mcp run <name> -- <flags>` (no root package.json in an installed Kit).

- **Snapshot (automatic):** `authorize:write` on a production profile first runs `app:snapshot` for every `--app` and stores
  `snapshots: {app: {dir, manifestSha256, revision}}` in the ticket. Unreadable areas (e.g. plug-ins 403) are listed and the
  ticket is still created: the snapshot is then INCOMPLETE; customization JS/CSS bodies are saved under files/ (a failed download is listed as unreadable); plug-in settings are UI-only.
  Manual: `npm --prefix platform/ke-kintone-mcp run app:snapshot -- --project S --profile P --app 120 [--preview]`.
  Files: `projects/S/private/snapshots/<PROFILE>/<app>/<ts>-rev<N>/` + `manifest.json` (sha256 per file). GET only, <= 4 parallel.
- **Diff:** `app:diff -- --from <snapshotDir> --to live|preview|<snapshotDir> --profile P` prints counts (and the changed keys per area), writes `diff.json`.
  The automatic snapshot is `source: live`: after a preview (staged) change check it with `--from <auto snapshot> --to preview`; after deploy use `--to live`.
- **Records backup:** `update-records`, `update-statuses`, `delete-records` on production need `recordsBackup: {app: sha256}` in the ticket,
  or the hook denies. Add `--records-query '<query>'` (e.g. `'$id <= 5'`; `limit`/`offset` are refused) to `authorize:write` (auto-runs `records:backup`) or pass one or more
  `--records-backup <file>` made by `records:backup -- --project S --profile P --app 120 --query "<q>"` (max 10,000 records, else refused).
  `add-records`, `add-record-comment` and settings tools need no backup. Backups hold record data: private/, never commit or print.
- **Revert staged changes (not deployed yet):** two commands, same `npm --prefix platform/ke-kintone-mcp run` prefix:
  `authorize:write -- --operation app.revert --environment production --profile P --project S --app 120 --approval-reference "<date + short user quote>"`
  (prints the ticket file name), then
  `app:deploy -- --project S --environment production --profile P --authorization <file name> --app 120 --revert`.
  It only discards preview changes; it cannot deploy.
- **Restore a snapshot to preview (never deploys).** Every command uses the `npm --prefix platform/ke-kintone-mcp run` prefix:
  1. Dry run (no ticket, no writes): `app:restore -- --project S --environment production --profile P --snapshot <dir> --app 120 --dry-run`.
     It lists steps, data-loss warnings (extra fields are kept), blocked type changes and manual items (plug-ins, FILE icon). Refuses when preview has unreleased changes: revert or deploy first.
  2. Ticket: `authorize:write -- --operation app.restore --environment production --profile P --project S --app 120 --snapshot <dir> --approval-reference "<date + short user quote>"`
     (add `--allow-field-delete` only if the user approved deleting fields; production then also needs `delete` on that App). It binds the snapshot manifest hash and first takes a before-restore checkpoint.
  3. Restore: same flags as the dry run plus `--authorization <file>`. Each area is read back; the first error or mismatch stops it and lists the steps done. Writes are never retried.
  4. Release: `authorize:write -- --operation app.deploy ... --app 120`, then `app:deploy -- ... --authorization <file> --app 120`, then `app:diff -- --from <snapshotDir> --to live --profile P`.
  Restore never restores plug-ins, a FILE icon, record data or deleted-field data; do those by hand. Snapshot and target profile/origin must match (migrate snapshots excepted).

## Audit

- Hash-chained JSONL: `projects/<active>/private/audit/YYYY-MM-DD.jsonl` (else `.tmp/audit/`). Hooks log every production call and every
  deny/write (test-profile reads are skipped); REST helpers log mutations. Lines hold operator, profile, tool, App ids, decision, ticket
  hash, input hash, result. Never record values, passwords or tokens. Check with `node scripts/audit-verify.mjs` (exit 1 names the broken line).
- Limits: REST max 4 in flight (`KE_MAX_CONCURRENCY` <= 10), GET retried on 429/503, writes never retried; deploy poll times out at 5 min
  and a timeout is NOT success: read the status before retrying. MCP failures may log no result line (hook sees the call, not the error).

## Browser

- Navigation is limited to the union of profile origins, `KE_ENV_<NAME>_ALLOWED_ORIGINS` and `about:blank`.
- On production, `/k/admin/...` App settings pages need edit on that App.
- Limit: clicks and typing inside a page cannot be checked per App. Writes by UI follow the same approval.

## Write cap and files

- `MAX_WRITES` counts allowed write calls per session and profile in `.tmp/ke-write-count-<session>.json`
  (best effort; parallel calls can race). Test profiles are uncapped unless set.
- `.claude/settings.json` denies Read/Edit of `.env*` (not `.env.example`; deny beats allow, so
  the rules list exact `.env.*` names) and Edit of the session files, ticket files, hook and policy files.
  Bash deny rules are best-effort only.

## If the hook blocks you

Read the one-line reason, run the command it names or report it to the user. Never try another channel
(REST, browser, shell) to get around a deny.
