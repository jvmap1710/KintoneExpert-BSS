# KE Kit 1.0.24-beta.1

Date: 2026-12-03

Supervised beta for authorized dev/test use only; not production-ready until a
live tenant/browser acceptance run passes on both hosts.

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
  supports `--host claude`.

## Verification and limits

`npm test` passes: build, validation (incl. `.mcp.json`/Codex parity, adapter
sync), kit flow, installer hardening (incl. `.mcp.json`/`CLAUDE.md` merge,
collision, rollback), template and workbook checks, project state, routing
corpus and runtime suites. Live routing eval, live tenant and browser runs were
not executed for this release.

## Install or upgrade

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 install
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.1 upgrade
```
