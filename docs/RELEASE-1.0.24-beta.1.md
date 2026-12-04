# KE Kit 1.0.24-beta.1

Date: 2026-12-04

Supervised beta for authorized dev/test use only; not production-ready.

## Changes

- Claude Code support side by side with Codex: `.mcp.json`, `CLAUDE.md`
  (imports `AGENTS.md`) and generated `.claude/skills/` adapters that load the
  shared `skills/<name>/SKILL.md`. Installer merges `.mcp.json` per KE server,
  preserves user servers and keys, fails closed on collisions and invalid JSON,
  and manages a `CLAUDE.md` block. Build refuses stale adapters.
- Host-neutral wording with `skills/ke-router/references/host-compatibility.md`.
- One canonical routing table in `skills/ke-router/references/entry-routing.md`;
  broad Existing Solution Assessment now consistently starts with Tí.
  Compact close allowed for ad-hoc single-role answers.
- Always-loaded `AGENTS.md` and the LeBa skill are slimmer; channel fallback,
  capability inventory, runtime access and app build details moved to LeBa
  references without changing rules.
- Environment safety: per-App `test`/`production` classification in the project
  Environment targets table; unknown targets are treated as production; test
  data and smoke tests only on confirmed test targets. Optional
  `KINTONE_TENANT_ROLE` hint is validated and reported by the config check.
- BA workbooks: `scripts/workbook-check.mjs` (strict for KE-filled Workflow,
  intake findings for BA-filled Structure/Permissions) and
  `scripts/workbook-read.mjs` (JSON with cell refs, output only to stdout or a
  project `private/` folder). Shared XLSX reader replaces duplicated parsers.
- BA-returned Workflow workbook goes straight to LeBa: `--returned` check
  (BA style edits are warnings) with `--baseline` diff against the KE draft,
  then one change-summary approval before configuring; deploy stays separate.
- Readiness: `node scripts/ke-readiness.mjs` checks Node, dependencies, host
  config for both hosts, `.env` key names, TLS (incl. inherited environment),
  tenant role, OfficeCLI and Chrome, and lists everything to ask the user once.
- Access: `skills/ke-router/references/kintone-access-setup.md` maps work to
  required Kintone permissions and auth method; read-only App probe
  `npm --prefix platform/ke-kintone-mcp run access:probe` reports App view/
  management and record view/edit/delete (`UNKNOWN` is never PASS).
- Routing corpus grows from 14 to 29 cases (adds `DocumentWriter`); live eval
  supports `--host claude` and an optional `--model <id>`.
- Guarded REST helpers: `plugins:install` (tenant scope, separate approval) and
  `app:deploy`; plus staging helpers for views, reports, plug-in links and
  App/field/record ACL, and read helpers for settings and installed plug-ins.
- Fixes F36-F53, one line per group:
  - Errors and auth: readable Kintone errors, clearer write-authorization
    errors, TLS source reporting, MCP start-error file, Windows exit codes.
  - Process management: first-enable keys, first-status assignee rule
    (`Created by` as FIELD_ENTITY), status filter rule, index and status-key
    preflight.
  - Staging read-back: views compare by name and relative order; reports
    compare relative order and PIE has no chartMode; subtable field-ACL guard.
  - Routing and docs: plug-in routing and browser settings flow, channel
    priority MCP, then REST, then Playwright; Stage Visualizer prerequisites.
- REST network failures inside a host sandbox now end with a hint to approve
  running outside the sandbox. Codex trust and sandbox-network guidance added
  to the README and host compatibility guide.

## Verification and limits

`npm test` passes: build, validation (incl. `.mcp.json`/Codex parity, adapter
sync), kit flow, installer hardening (incl. `.mcp.json`/`CLAUDE.md` merge,
collision, rollback), template and workbook checks, project state, routing
corpus and runtime suites.

Live results (synthetic data, test tenant only):

- Claude Code: PASS. In an existing test Space, Apps 1793/1794 were
  built and verified end to end through MCP, guarded REST helpers and browser
  evidence.
- Codex: login PASS; upgrade from `1.0.23-beta.4` PASS. MCP on the Codex app is
  not verified live in this release. Guarded REST helpers were blocked by the
  default sandbox having no network access (approve running outside the
  sandbox). Live routing eval passed 3 of 6 cases on a small model; three
  mismatches are being reviewed as eval-expectation issues, not rule changes.

Not covered: full 29-case live routing eval, production tenants, Codex MCP.

## Install or upgrade

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 install
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 upgrade
```
