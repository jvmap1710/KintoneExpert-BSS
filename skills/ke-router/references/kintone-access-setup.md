# Kintone access setup and permission matrix

Which credentials and Kintone permissions each kind of work needs. Credentials
live only in `platform/ke-kintone-mcp/.env`; never ask for them in chat, a
command line, or a tracked file. Having a credential is not approval: every
write still follows the Environment safety rules in `AGENTS.md`.

## Auth methods

- **Username/password** (`KINTONE_USERNAME` + `KINTONE_PASSWORD`): acts with
  that user's own Kintone permissions, including App creation and settings
  deploy when the user holds them. Needed for Space/App creation.
- **API token** (`KINTONE_API_TOKEN`, up to 9, comma-separated): issued per App
  and limited to its checked permissions (view / add / edit / delete / App
  management). It cannot create Apps or Spaces and some endpoints reject it.
- **Production:** use a dedicated integration account with the minimum Kintone permissions (only the target Apps/Spaces; App management only where deploy is needed), never a personal admin account.
- Password REST login fails when 2FA is on for the account; and a Kintone IP-restriction must allow the machine running the Kit.
- Configure exactly one method. Optional Basic auth and proxy keys are in `.env.example`.

## Permission matrix

| Activity | Required Kintone permission | Works with |
| --- | --- | --- |
| Analysis / read-only inspection | App view + record view on the target Apps | Password or token (view) |
| Record test data (test targets only) | Record add/edit/delete as the test plan needs | Password or token (add/edit/delete) |
| Build/configure an existing App | App management on that App | Password or token (App management) |
| Create a new App or Space | Tenant/Space permission to create Apps/Spaces | Password only |
| Deploy App settings | App management on that App | Password or token (App management) |
| Process management | App management on that App | Password or token (App management) |
| JavaScript/CSS customization | App management (customization may also be restricted by tenant policy) | Password or token (App management) |
| Plugin install | Tenant administrator (cybozu admin) | Password of an admin only; avoid for routine work |
| Attach an installed plugin to an App | App management on that App | Password or token (App management) |

## Recommendations

- Use a separate read-only account or token for analysis work.
- Use a build account limited to test Spaces/Apps for configuration and test data.
- Never use a tenant administrator account for routine work.
- Production writes happen only under the Environment safety rules, with named approval.
- Rotate tokens and passwords on a schedule and after any exposure.
- Keep credentials only in `platform/ke-kintone-mcp/.env`.

## How to verify

1. `node scripts/ke-readiness.mjs` - offline readiness (config keys, TLS, dependencies, host files). Asks once for all missing items and ends with one verdict
   line (READY / NEEDS INPUT / BLOCKED); `--strict` exits 1 unless READY. It also reports
   where an insecure `NODE_TLS_REJECT_UNAUTHORIZED` comes from (.env, user, machine, or
   inherited from the launching app).
   For a fresh install with unknown tenant role, `npm --prefix platform/ke-kintone-mcp run test:connection -- --read-only --approved-read-scope "<current user request>" [--app <ID>]`
   is a GET-only connection check that needs no `--environment`.
2. `npm --prefix platform/ke-kintone-mcp run access:probe -- --app <ID> --approved-read-scope "<current user request>"` -
   read-only GET probe for one App: App view, App management, record view, and
   edit/delete rights on one sample record. Add `--guest-space <ID>` when needed.
   A newly added, undeployed App returns 404 on live endpoints; the probe then reports
   "App not deployed yet - probe after first deploy".
3. Record add, App create and Space create cannot be verified read-only; they
   report `UNKNOWN`. `UNKNOWN` is not `PASS`: keep it unverified until a
   separately approved write proves it.
