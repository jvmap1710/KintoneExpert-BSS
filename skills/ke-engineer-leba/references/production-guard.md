# Production guard (Claude Code hook)

Load this only for work on a `production` profile. All checks run in code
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
- A call outside the ticket (other App or tool, or expired) is denied; ask the user to approve a new one.
- REST helpers (`*:stage`, `app:deploy`) use the same level and role policy; their authorization record is the ticket.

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
