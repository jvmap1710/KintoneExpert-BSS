# KE Kit 1.0.24-beta.2

Date: 2026-12-04

Patch release from the end-user install test of `1.0.24-beta.1`. Supervised
beta for authorized dev/test use only; not production-ready.

## Changes

- Dependencies: `platform/ke-kintone-mcp` lockfile updated (`npm audit fix`, no
  `--force`): `cross-spawn` 7.0.6 to 7.1.2 (critical, Windows command
  injection fixed). `qs` is pinned exactly by `@kintone/rest-api-client`, so an
  `overrides` entry pins `qs` 6.17.1 (same major, moderate DoS advisories
  fixed). Direct dependency `@kintone/mcp-server` is unchanged (1.11.2).
  `npm audit` reports 0 vulnerabilities in all three `platform/*` packages.
- Quieter install: platform dependencies install with `--no-audit --no-fund`
  (errors stay visible). `@officecli/officecli` postinstall is pre-approved
  with the documented npm `allowScripts` entry (pinned to 1.0.143) in
  `platform/ke-office-cli/package.json`; scripts are not disabled.
- Success message is now short Vietnamese next steps (readiness check, host
  MCP approval and `/mcp`, first chat, write-approval reminder). The tenant
  test-plan command is removed from the message (it stays in the docs). A fresh
  install shows the resolved language defaults instead of "preserved".
- `install`/`upgrade` without `--yes` and without an interactive terminal (or
  when the prompt reads EOF) now prints "Không có terminal tương tác để xác
  nhận. Chạy lại với --yes." and exits 1 instead of exiting 0 silently.

## Verification

`npm test`, `node scripts/validate-kit.mjs` and
`node scripts/sync-claude-skills.mjs --check` pass. A local install from the
built installer with `--yes` prints no audit/vulnerability lines and no
allow-scripts warning; `npm audit` in `platform/ke-kintone-mcp` finds 0
vulnerabilities; the non-TTY case exits 1 with the message. No tenant calls.

## Install or upgrade

```powershell
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.2 install
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.2 upgrade --dry-run
npx github:jvmap1710/KintoneExpert-BSS#v1.0.24-beta.2 upgrade
```

Non-interactive shells (CI, scripts) must add `--yes`.
