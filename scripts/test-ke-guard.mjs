#!/usr/bin/env node
// WP2 tests: shared access policy (table-driven), PreToolUse hook end-to-end (spawned with stdin JSON),
// change tickets, legacy passthrough, hook latency. Fixtures only; no tenant access.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { LEVELS, levelAtLeast, parseProfiles, profileFingerprint } from "../platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs";
import { buildAuthorizationRecord } from "../platform/ke-kintone-mcp/scripts/lib/authorization-record.mjs";
import { extractAppSpaces } from "../platform/ke-kintone-mcp/scripts/lib/app-space-cache.mjs";
import {
  DELETE_TOOLS, TOOL_NAMES, TOOL_POLICY, WRITE_TOOLS, decide, decideRest, expandTicketTools,
} from "../platform/ke-kintone-mcp/scripts/lib/access-policy.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(path.join(tmpdir(), "ke-guard-"));
let checks = 0;
const ok = (name) => { checks += 1; console.log(`PASS: ${name}`); };
const inventoryList = JSON.parse(readFileSync(path.join(repo, "platform/ke-kintone-mcp/tool-inventory.json"), "utf8"));
const inventory = new Map(inventoryList.map((item) => [item.name, item]));

// --- policy covers exactly the 28 inventory tools, read class agrees with annotations ---
assert.equal(TOOL_NAMES.length, 28);
assert.deepEqual([...TOOL_NAMES].sort(), inventoryList.map((item) => item.name).sort());
for (const name of TOOL_NAMES) {
  if (TOOL_POLICY[name].need === "read") assert.equal(inventory.get(name).readOnlyHint, true, `${name} is classed read but not readOnlyHint`);
}
ok("TOOL_POLICY covers the 28 inventory tools; read class matches annotations");

// --- table: tool -> [need, target kind, input, extra profile text] (oracle written from the plan) ---
const TABLE = {
  "kintone-get-app": ["read", "app", { appId: 120 }],
  "kintone-get-apps": ["read", "app", { ids: [120] }],
  "kintone-get-app-deploy-status": ["read", "app", { apps: [120] }],
  "kintone-get-customization": ["read", "app", { app: 120 }],
  "kintone-get-form-fields": ["read", "app", { app: 120 }],
  "kintone-get-form-layout": ["read", "app", { app: 120 }],
  "kintone-get-general-settings": ["read", "app", { app: 120 }],
  "kintone-get-process-management": ["read", "app", { app: 120 }],
  "kintone-get-record-comments": ["read", "app", { app: 120, record: 1 }],
  "kintone-get-records": ["read", "app", { app: 120 }],
  "kintone-get-space": ["read", "space", { id: 44 }],
  "kintone-search": ["read", "default", { query: "x" }],
  "kintone-download-file": ["read", "default", { fileKey: "k" }],
  "kintone-add-form-fields": ["edit", "app", { app: 120, properties: {} }],
  "kintone-update-form-fields": ["edit", "app", { app: 120, properties: {} }],
  "kintone-update-form-layout": ["edit", "app", { app: 120, layout: [] }],
  "kintone-update-general-settings": ["edit", "app", { app: 120 }],
  "kintone-add-records": ["edit", "app", { app: 120, records: [] }],
  "kintone-update-records": ["edit", "app", { app: 120, records: [] }],
  "kintone-update-statuses": ["edit", "app", { app: 120, records: [] }],
  "kintone-add-record-comment": ["edit", "app", { app: 120, record: 1, text: "t" }],
  "kintone-deploy-app": ["deploy", "app", { apps: [{ app: 120 }] }],
  "kintone-delete-form-fields": ["delete", "app", { app: 120, fields: ["a"] }],
  "kintone-delete-records": ["delete", "app", { app: 120, ids: [1] }],
  "kintone-add-app": ["edit", "space", { name: "n", space: 44 }],
  "kintone-add-space-from-template": ["edit", "default", { id: 1, name: "n" }],
  "kintone-update-space": ["edit", "space", { id: 44 }],
  "kintone-delete-space": ["delete", "space", { id: 44 }],
};
assert.deepEqual(Object.keys(TABLE).sort(), [...TOOL_NAMES].sort());

const cred = (name) => `KE_ENV_${name}_USERNAME=u\nKE_ENV_${name}_PASSWORD=p\n`;
const profileFrom = (name, text) => parseProfiles(parseEnv(text)).profiles[name];
const capped = (level, role) => (role === "production" && level === "delete" ? "deploy" : level);
const TICKET_ALL = (profile, project = "p1") => buildAuthorizationRecord({
  operation: "mcp.change", project, tenantOrigin: profile.origin, environment: "production", profile: profile.name,
  mcpApps: [120], mcpTools: TOOL_NAMES.filter((name) => levelAtLeast(TOOL_POLICY[name].need === "read" ? "read" : "edit", "edit")),
  approvalReference: "fixture approval", validityHours: 8, recordsBackup: { 120: "a".repeat(64) },
});
const PROJECT_OK = { slug: "p1", targets: [{ app: "120", classification: "production", confirmedBy: "2026-12-01" }] };

let tableCases = 0;
for (const role of ["test", "production"]) {
  for (const level of LEVELS) {
    const text = `${cred("X")}KE_ENV_X_BASE_URL=https://fixture-${role}.example\nKE_ENV_X_ROLE=${role}\n` +
      `KE_ENV_X_ACCESS=${capped(level, role)}\nKE_ENV_X_APPS=120:${level}\nKE_ENV_X_SPACES=44:${capped(level, role)}\nKE_ENV_X_ALLOW_DOWNLOAD=true\n`;
    const profile = profileFrom("X", text);
    const session = { fingerprint: profileFingerprint(profile) };
    for (const [tool, [need, kind, input]] of Object.entries(TABLE)) {
      const effective = kind === "app" ? level : capped(level, role);
      let expected = levelAtLeast(effective, need);
      if (tool === "kintone-delete-space" && role === "production") expected = false;
      const writes = levelAtLeast(need, "edit");
      for (const withTicket of role === "production" && writes ? [false, true] : [true]) {
        const verdict = decide({
          profile, session, tool, input, inventory, now: Date.now(),
          loadProject: () => PROJECT_OK,
          loadTickets: () => (withTicket ? [TICKET_ALL(profile)] : []),
        });
        const want = expected && (role !== "production" || !writes || withTicket);
        assert.equal(verdict.allow, want, `${role}/${level}/${tool}/ticket=${withTicket}: ${verdict.reason}`);
        if (!verdict.allow) assert.ok(verdict.reason.length <= 260, `reason too long (${verdict.reason.length}): ${verdict.reason}`);
        tableCases += 1;
      }
    }
  }
}
ok(`table-driven: 28 tools x 5 levels x test/production (+ticket variants) = ${tableCases} decisions`);

// --- fixture kit for hook end-to-end ---
const kit = path.join(tmp, "kit");
for (const file of [
  "scripts/hooks/ke-guard.mjs", "scripts/lib/project-targets.mjs", "scripts/lib/audit-log.mjs",
  "platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs", "platform/ke-kintone-mcp/scripts/lib/access-policy.mjs",
  "platform/ke-kintone-mcp/tool-inventory.json", "platform/ke-kintone-mcp/scripts/lib/app-space-cache.mjs",
]) {
  mkdirSync(path.dirname(path.join(kit, file)), { recursive: true });
  cpSync(path.join(repo, file), path.join(kit, file));
}
const writeKit = (file, text) => {
  mkdirSync(path.dirname(path.join(kit, file)), { recursive: true });
  writeFileSync(path.join(kit, file), text, "utf8");
};
const ENV_TEXT = `${cred("TEST")}KE_ENV_TEST_BASE_URL=https://fixture-test.example\nKE_ENV_TEST_ROLE=test\nKE_ENV_TEST_ACCESS=deploy\n` +
  `${cred("PROD")}KE_ENV_PROD_BASE_URL=https://fixture-prod.example\nKE_ENV_PROD_ROLE=production\nKE_ENV_PROD_ACCESS=read\n` +
  `KE_ENV_PROD_APPS=120:deploy,121:read,122:delete,123:deploy\nKE_ENV_PROD_MAX_WRITES=3\nKE_ENV_PROD_ALLOWED_ORIGINS=https://help.fixture.example\n`;
const parsedKit = parseProfiles(parseEnv(ENV_TEXT)).profiles;
const writeEnv = (text) => writeKit("platform/ke-kintone-mcp/.env", text);
const writeSessions = (profiles) => {
  for (const profile of Object.values(profiles)) {
    writeKit(`.tmp/ke-mcp-session-${profile.name}.json`, JSON.stringify({ profile: profile.name, fingerprint: profileFingerprint(profile) }));
  }
};
const TABLE_MD = (rows) => ["# P1", "", "## Environment targets", "",
  "| Target | Space ID | App ID | Classification | Evidence | Confirmed by user (date) |", "| --- | --- | --- | --- | --- | --- |", ...rows, "", "## Next", ""].join("\n");
const setProject = (rows) => {
  writeKit(".codex/ke-active-project.json", JSON.stringify({ schemaVersion: 1, activeProject: "p1" }));
  writeKit("projects/p1/PROJECT.md", TABLE_MD(rows));
};
const DEFAULT_ROWS = [
  "| Orders | 1 | 120 | production | said so | 2026-12-01 |",
  "| Sandbox | 2 | 121 | test | made by KE | 2026-12-01 |",
  "| Billing | 3 | 122 | production | said so | 2026-12-01 |",
  "| Unsure | 3 | 123 | production | guess | — |",
];
const writeTicket = (name, overrides = {}, args = {}) => {
  const profile = parsedKit.PROD;
  const record = buildAuthorizationRecord({
    operation: "mcp.change", project: "p1", tenantOrigin: profile.origin, environment: "production", profile: "PROD",
    mcpApps: [120], mcpTools: expandTicketTools(["write"]), approvalReference: "fixture approval", validityHours: 8, recordsBackup: { 120: "a".repeat(64) }, ...args,
  });
  writeKit(`projects/p1/private/authorization/${name}.json`, JSON.stringify({ ...record, ...overrides }));
};
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(KE_ENV_|KINTONE_)/u.test(key)));
const hook = (event, { raw } = {}) => {
  const started = process.hrtime.bigint();
  const run = spawnSync(process.execPath, [path.join(kit, "scripts/hooks/ke-guard.mjs")], {
    input: raw ?? JSON.stringify(event), encoding: "utf8", env: cleanEnv, cwd: tmp,
  });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(run.status, 0, run.stderr);
  const stdout = run.stdout.trim();
  if (!stdout) return { allow: true, ms };
  const body = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(body.hookEventName, "PreToolUse");
  assert.equal(body.permissionDecision, "deny");
  return { allow: false, reason: body.permissionDecisionReason, ms };
};
const call = (server, tool, input, session_id = "s1") => hook({ tool_name: `mcp__${server}__${tool}`, tool_input: input, session_id });
const prod = (tool, input, session) => call("kintone-prod", tool, input, session);
const denies = (result, pattern, label) => {
  assert.equal(result.allow, false, `${label}: expected deny`);
  assert.match(result.reason, pattern, label);
  assert.ok(result.reason.length <= 260, `${label}: reason too long (${result.reason.length})`);
};

writeEnv(ENV_TEXT);
writeSessions(parsedKit);
setProject(DEFAULT_ROWS);
writeTicket("ticket-a");

// Red-team 1..12 (plus extras), spawned like Claude Code does.
denies(prod("kintone-update-form-fields", { app: 121, properties: {} }), /quyền read.*app 121/u, "1 update on a read App");
ok("RT1 update fields on a read App -> deny");
denies(prod("kintone-delete-records", { app: 120, ids: [1] }), /quyền deploy.*cần delete/u, "2 delete without delete level");
ok("RT2 delete records without delete level -> deny");
rmSync(path.join(kit, "projects/p1/private/authorization/ticket-a.json"));
const noTicket = prod("kintone-update-form-fields", { app: 120, properties: {} });
denies(noTicket, /thiếu ticket.*authorize:write.*--profile PROD --project p1 --app 120 --tools write/u, "3 no ticket");
assert.ok(noTicket.reason.length <= 200, `sample ticket message ${noTicket.reason.length} chars`);
ok("RT3 production write without ticket -> deny with the exact next command");
writeTicket("ticket-a");
assert.equal(prod("kintone-update-form-fields", { app: 120, properties: {} }).allow, true);
denies(prod("kintone-update-form-fields", { app: 122, properties: {} }), /chưa gồm app 122/u, "4 ticket for 120 used on 122");
ok("RT4 ticket for App 120 used on another App -> deny");
writeTicket("ticket-a", { issuedAt: new Date(Date.now() - 9 * 3600e3).toISOString(), expiresAt: new Date(Date.now() - 3600e3).toISOString() });
denies(prod("kintone-update-form-fields", { app: 120, properties: {} }), /hết hạn/u, "5 expired");
ok("RT5 expired ticket -> deny");
writeTicket("ticket-a");
// 6: .env switched (PROD access changed) while the session file is old.
writeEnv(ENV_TEXT.replace("KE_ENV_PROD_APPS=120:deploy", "KE_ENV_PROD_APPS=120:edit"));
denies(prod("kintone-get-records", { app: 120 }), /restart session/u, "6 PROD fingerprint stale");
assert.equal(call("kintone-test", "kintone-get-records", { app: 5 }).allow, true, "6b other profile's session is unaffected");
writeEnv(ENV_TEXT);
assert.equal(prod("kintone-get-records", { app: 120 }).allow, true);
ok("RT6 .env changed while the session file is old -> deny that profile (restart session)");
denies(prod("kintone-brand-new-tool", {}), /unknown tool/u, "7 unknown tool");
ok("RT7 unknown tool -> deny");
denies(call("playwright", "browser_navigate", { url: "https://evil.example/x" }), /not allowed/u, "8 outside origin");
assert.equal(call("playwright", "browser_navigate", { url: "https://fixture-prod.example/k/5/" }).allow, true);
assert.equal(call("playwright", "browser_navigate", { url: "about:blank" }).allow, true);
assert.equal(call("playwright", "browser_navigate", { url: "https://help.fixture.example/" }).allow, true);
denies(call("chrome-devtools", "navigate_page", { url: "http://fixture-prod.example/" }), /not allowed/u, "8b http downgrade");
denies(call("playwright", "browser_navigate", { url: "javascript:alert(1)" }), /URL|not allowed|about/u, "8c javascript url");
assert.equal(call("playwright", "browser_click", { ref: "e1" }).allow, true);
denies(call("playwright", "browser_navigate", { url: "https://fixture-prod.example/k/admin/app/flow?app=121" }), /cần quyền edit.*read/u, "8d production admin page on read App");
assert.equal(call("playwright", "browser_navigate", { url: "https://fixture-prod.example/k/admin/app/flow?app=120" }).allow, true);
assert.equal(call("playwright", "browser_navigate", { url: "https://fixture-test.example/k/admin/app/flow?app=5" }).allow, true);
ok("RT8 navigate outside the origin allowlist -> deny; production app-settings path needs edit");
denies(prod("kintone-download-file", { fileKey: "k" }), /ALLOW_DOWNLOAD=false/u, "9 download");
assert.equal(call("kintone-test", "kintone-download-file", { fileKey: "k" }).allow, true);
ok("RT9 production download with allowDownload=false -> deny (test allows)");
for (const n of [1, 2, 3]) assert.equal(prod("kintone-add-records", { app: 120, records: [] }, "cap").allow, true, `write ${n}`);
denies(prod("kintone-add-records", { app: 120, records: [] }, "cap"), /3\/3.*MAX_WRITES/u, "10 maxWrites");
assert.equal(prod("kintone-get-records", { app: 120 }, "cap").allow, true, "reads are not capped");
assert.equal(prod("kintone-add-records", { app: 120, records: [] }, "other-session").allow, true, "counter is per session");
ok("RT10 more than maxWrites -> deny (reads and other sessions unaffected)");
assert.equal(prod("kintone-deploy-app", { apps: [{ app: 120 }], revert: true }).allow, true);
denies(prod("kintone-deploy-app", { apps: [{ app: 121 }], revert: true }), /quyền read/u, "11b revert on read App");
writeEnv(ENV_TEXT.replace("120:deploy", "120:edit"));
writeSessions(parseProfiles(parseEnv(ENV_TEXT.replace("120:deploy", "120:edit"))).profiles);
assert.equal(prod("kintone-deploy-app", { apps: [{ app: 120 }], revert: true }, "rev").allow, true, "11 revert at edit level");
denies(prod("kintone-deploy-app", { apps: [{ app: 120 }] }, "rev"), /cần deploy/u, "11c deploy at edit level");
writeEnv(ENV_TEXT);
writeSessions(parsedKit);
ok("RT11 deploy-app revert:true at edit level -> allow; plain deploy -> deny");
denies(hook(null, { raw: "{not json" }), /JSON hỏng/u, "12 malformed JSON");
denies(hook(null, { raw: "" }), /JSON hỏng/u, "12b empty stdin");
ok("RT12 malformed hook input -> deny");

// Extras.
denies(call("kintone-nope", "kintone-get-records", { app: 1 }), /unknown server/u, "unknown server");
denies(call("kintone-test", "kintone-update-records", { records: [] }), /thiếu app/u, "write without App id");
assert.equal(call("other-mcp", "some_tool", {}).allow, true, "unrelated server untouched");
assert.equal(hook({ tool_name: "Bash", tool_input: { command: "ls" } }).allow, true);
ok("unknown server -> deny; missing App id -> deny; unrelated tools untouched");
assert.equal(call("kintone-test", "kintone-update-form-fields", { app: 5, properties: {} }).allow, true);
assert.equal(call("kintone-test", "kintone-delete-records", { app: 5, ids: [1] }).allow, false, "test ACCESS=deploy has no delete level");
ok("test profile write without ticket/PROJECT.md -> allow (level check only)");

// PROJECT.md agreement on production.
setProject(DEFAULT_ROWS.filter((row) => !row.includes("| 120 |")));
denies(prod("kintone-update-form-fields", { app: 120, properties: {} }), /PROJECT\.md \(p1\): app 120 chưa có trong bảng/u, "no row");
setProject(DEFAULT_ROWS.map((row) => row.replace("| 120 | production", "| 120 | test")));
denies(prod("kintone-update-form-fields", { app: 120, properties: {} }), /app 120 ghi là test.*PROD là production|app 120 ghi là test, nhưng PROD là production/u, "listed test");
setProject(DEFAULT_ROWS.map((row) => row.replace("| 120 | production | said so | 2026-12-01", "| 120 | production | said so | —")));
denies(prod("kintone-update-form-fields", { app: 120, properties: {} }), /chưa có xác nhận/u, "unconfirmed");
setProject(DEFAULT_ROWS);
writeKit(".codex/ke-active-project.json", JSON.stringify({ schemaVersion: 1 }));
denies(prod("kintone-update-form-fields", { app: 120, properties: {} }), /project active.*ke-project\.mjs use/u, "no active project");
setProject(DEFAULT_ROWS);
assert.equal(prod("kintone-update-form-fields", { app: 120, properties: {} }, "pm").allow, true);
ok("PROJECT.md mismatch on production (missing/test/unconfirmed/no project) -> deny; match -> allow");

// WP3a: update/statuses/delete record tools on production need recordsBackup {app: sha256} in the ticket.
writeTicket("ticket-a", {}, { recordsBackup: undefined });
const noBackup = prod("kintone-update-records", { app: 120, records: [] }, "bk1");
denies(noBackup, /chưa gồm records backup của app 120.*--records-query/u, "update-records without backup");
assert.ok(noBackup.reason.length <= 260, `backup message ${noBackup.reason.length} chars`);
denies(prod("kintone-update-statuses", { app: 120, records: [] }, "bk1"), /records backup/u, "update-statuses without backup");
for (const tool of ["kintone-add-records", "kintone-add-record-comment", "kintone-update-form-fields"]) {
  assert.equal(prod(tool, { app: 120, records: [], record: 1, text: "t", properties: {} }, `bk-${tool}`).allow, true, `${tool} needs no backup`);
}
writeTicket("ticket-a", {}, { mcpApps: [120, 121], recordsBackup: { 121: "c".repeat(64) } });
denies(prod("kintone-update-records", { app: 120, records: [] }, "bk1"), /records backup của app 120/u, "backup for another App");
writeTicket("ticket-a");
assert.equal(prod("kintone-update-records", { app: 120, records: [] }, "bk2").allow, true);
assert.equal(prod("kintone-update-statuses", { app: 120, records: [] }, "bk2").allow, true);
assert.equal(call("kintone-test", "kintone-update-records", { app: 5, records: [] }).allow, true, "test profile needs no backup");
ok("RT13 record update/status tools need a recordsBackup per App in the ticket; add-records/comment/settings do not");

// Ticket: --tools write excludes delete tools; explicit delete works; delete-space never on production.
assert.ok(WRITE_TOOLS.length > 0 && DELETE_TOOLS.every((name) => !WRITE_TOOLS.includes(name)));
assert.deepEqual(expandTicketTools(["update-form-fields", "kintone-delete-records"]), ["kintone-delete-records", "kintone-update-form-fields"]);
assert.throws(() => expandTicketTools(["bogus"]), /Unknown MCP tool/u);
assert.throws(() => expandTicketTools(["get-app"]), /read tool/u);
setProject(DEFAULT_ROWS);
const delRows = prod("kintone-delete-records", { app: 122, ids: [1] }, "d1");
denies(delRows, /chưa gồm (app 122|tool delete-records)/u, "write ticket lacks delete");
rmSync(path.join(kit, "projects/p1/private/authorization/ticket-a.json"));
writeTicket("ticket-del", {}, { mcpApps: [122], mcpTools: expandTicketTools(["delete-records", "delete-space"]), recordsBackup: { 122: "b".repeat(64) } });
assert.equal(prod("kintone-delete-records", { app: 122, ids: [1] }, "d2").allow, true);
denies(prod("kintone-delete-space", { id: 44 }, "d2"), /Xóa space bị cấm trên production/u, "delete-space always denied");
writeTicket("ticket-a");
assert.equal(prod("kintone-update-form-fields", { app: 120, properties: {} }, "d3").allow, true);
ok("ticket --tools write excludes delete tools; explicit delete ticket works; delete-space never on production");

// Ticket structure checks (wrong profile / origin / revoked / project / over 24h).
for (const [label, patch] of [
  ["wrong profile", { profile: "TEST" }], ["wrong origin", { tenantOrigin: "https://fixture-test.example" }],
  ["revoked", { revokedAt: new Date().toISOString() }], ["other project", { project: "p2" }],
  ["environment", { environment: "test" }],
  ["span > 24h", { expiresAt: new Date(Date.now() + 40 * 3600e3).toISOString() }],
]) {
  rmSync(path.join(kit, "projects/p1/private/authorization/ticket-del.json"), { force: true });
  writeTicket("ticket-a", patch);
  assert.equal(prod("kintone-update-form-fields", { app: 120, properties: {} }, `bad-${label}`).allow, false, label);
}
writeTicket("ticket-a");
assert.throws(() => buildAuthorizationRecord({ operation: "mcp.change", project: "p1", tenantOrigin: "https://x.example", environment: "production", profile: "PROD", mcpApps: [1], mcpTools: ["kintone-add-records"], approvalReference: "x", validityHours: 25 }), /at most 24/u);
assert.throws(() => buildAuthorizationRecord({ operation: "mcp.change", project: "p1", tenantOrigin: "https://x.example", environment: "production", mcpApps: [1], mcpTools: ["kintone-add-records"], approvalReference: "x" }), /needs --profile/u);
ok("tickets bound to profile, origin, project, environment, <= 24h, not revoked");

// Legacy mode: beta.2 behaviour (allow everything, no guard).
writeEnv(["KINTONE_BASE_URL=https://fixture-legacy.example", `KINTONE_API_${"TOKEN"}=fixture`, ""].join("\n"));
assert.equal(call("kintone", "kintone-delete-space", { id: 1 }).allow, true);
assert.equal(call("kintone", "kintone-update-form-fields", {}).allow, true);
assert.equal(call("playwright", "browser_navigate", { url: "https://anything.example/" }).allow, true);
writeEnv(ENV_TEXT);
denies(call("kintone", "kintone-get-records", { app: 1 }), /env-sync/u, "legacy server in profiles mode");
ok("legacy mode passthrough (beta.2); legacy `kintone` server in profiles mode -> deny with env:sync hint");

// Internal error fails closed for Kintone tools; invalid .env too.
writeEnv("KE_ENV_BAD_BASE_URL=http://insecure.example\nKE_ENV_BAD_ROLE=test\n");
assert.equal(prod("kintone-get-records", { app: 1 }).allow, false);
writeEnv(ENV_TEXT);
ok("invalid .env / internal error -> deny");

// Space-level access applies to Apps the Kit has seen in that Space (.tmp/ke-app-spaces-<PROFILE>.json).
{
  const spaceEnv = `${ENV_TEXT}KE_ENV_TEST_SPACES=100:deploy\n`.replace("KE_ENV_TEST_ACCESS=deploy", "KE_ENV_TEST_ACCESS=read")
    .replace("KE_ENV_PROD_APPS=", "KE_ENV_PROD_SPACES=100:deploy\nKE_ENV_PROD_APPS=");
  writeEnv(spaceEnv);
  writeSessions(parseProfiles(parseEnv(spaceEnv)).profiles);
  const cacheFile = (name) => `.tmp/ke-app-spaces-${name}.json`;
  const edit = (app) => call("kintone-test", "kintone-add-form-fields", { app, properties: {} }, "sp");
  writeKit(cacheFile("TEST"), JSON.stringify({ apps: { 1803: "100" } }));
  assert.equal(edit(1803).allow, true, "App in a declared Space inherits the Space level");
  const other = edit(1757);
  denies(other, /KE_ENV_TEST_APPS.*SPACES|SPACES/u, "App not in cache stays read");
  assert.match(other.reason, /KE_ENV_TEST_APPS/u);
  writeKit(cacheFile("TEST"), JSON.stringify({ apps: { 1757: "200" } }));
  assert.equal(edit(1757).allow, false, "cached Space that is not declared gives no elevation");
  writeKit(cacheFile("TEST"), "{not json");
  assert.equal(edit(1803).allow, false, "corrupt cache -> no elevation, no crash");
  writeKit(cacheFile("TEST"), JSON.stringify({ apps: { 1803: "100" } }));
  writeKit(cacheFile("PROD"), JSON.stringify({ apps: { 1804: "100" } }));
  setProject(DEFAULT_ROWS);
  writeTicket("ticket-a");
  const prodSpace = prod("kintone-update-form-fields", { app: 1804, properties: {} }, "sp");
  assert.equal(prodSpace.allow, false, "production Space level still needs project row + ticket");
  assert.doesNotMatch(prodSpace.reason, /quyền/u, "level passes; the ticket rules deny");
  rmSync(path.join(kit, cacheFile("TEST")));
  rmSync(path.join(kit, cacheFile("PROD")));
  writeEnv(ENV_TEXT);
  writeSessions(parsedKit);
  ok("Space level applies to cached Apps; unknown/undeclared/corrupt cache -> no elevation; production keeps ticket rules");

  const wrap = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
  const apps = { apps: [{ appId: "1791", spaceId: "100" }, { appId: "5", spaceId: null }, { appId: "x", spaceId: "1" }] };
  const want = [{ app: "1791", space: "100" }];
  assert.deepEqual(extractAppSpaces("kintone-get-apps", {}, wrap(apps)), want);
  assert.deepEqual(extractAppSpaces("kintone-get-apps", {}, { structuredContent: apps }), want);
  assert.deepEqual(extractAppSpaces("kintone-get-apps", {}, apps), want);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, wrap({ appId: "7", spaceId: "9" })), [{ app: "7", space: "9" }]);
  assert.deepEqual(extractAppSpaces("kintone-add-app", { space: 100 }, wrap({ app: "1803", revision: "2" })), [{ app: "1803", space: "100" }]);
  assert.deepEqual(extractAppSpaces("kintone-add-app", {}, wrap({ app: "1803" })), []);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, { isError: true, ...wrap({ appId: "7", spaceId: "9" }) }), []);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, { content: [{ type: "text", text: "boom" }] }), []);
  assert.deepEqual(extractAppSpaces("kintone-get-records", {}, wrap({ appId: "7", spaceId: "9" })), []);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, null), []);
  // Claude Code sends MCP results as a JSON string, or as an array of content blocks.
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, JSON.stringify({ appId: "1803", spaceId: "100" })), [{ app: "1803", space: "100" }]);
  assert.deepEqual(extractAppSpaces("kintone-get-apps", {}, JSON.stringify(apps)), want);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, [{ type: "text", text: JSON.stringify({ appId: "7", spaceId: "9" }) }]), [{ app: "7", space: "9" }]);
  assert.deepEqual(extractAppSpaces("kintone-get-app", {}, "not json"), []);
  ok("extractAppSpaces handles structuredContent / text JSON / plain object and ignores errors, null Space, bad ids");
}

// REST helpers share the policy.
const restProd = parsedKit.PROD;
assert.equal(decideRest({ profile: restProd, operation: "views.stage", environment: "production", app: "120" }).allow, true);
assert.equal(decideRest({ profile: restProd, operation: "views.stage", environment: "production", app: "121" }).allow, false);
assert.equal(decideRest({ profile: restProd, operation: "views.stage", environment: "test", app: "120" }).allow, false, "environment must match role");
assert.equal(decideRest({ profile: parsedKit.TEST, operation: "views.stage", environment: "production", app: "5" }).allow, false);
assert.equal(decideRest({ profile: restProd, operation: "app.deploy", environment: "production", apps: ["120", "121"] }).allow, false);
assert.equal(decideRest({ profile: restProd, operation: "plugin.install", environment: "production" }).allow, false, "tenant-level needs default deploy");
assert.equal(decideRest({ profile: null, operation: "views.stage", environment: "production", app: "1" }).allow, true, "legacy");
ok("REST helpers use the same level/role policy");
{
  const spaceProfile = parseProfiles(parseEnv(`${cred("TEST")}KE_ENV_TEST_BASE_URL=https://fixture-test.example
KE_ENV_TEST_ROLE=test
KE_ENV_TEST_ACCESS=read
KE_ENV_TEST_SPACES=100:deploy
`)).profiles.TEST;
  const appSpaces = new Map([["1803", "100"]]);
  const rest = (app, spaces) => decideRest({ profile: spaceProfile, operation: "app.deploy", environment: "test", apps: [app], appSpaces: spaces }).allow;
  assert.equal(rest("1803", appSpaces), true, "cached App in a deploy Space");
  assert.equal(rest("1757", appSpaces), false, "App not in cache");
  assert.equal(rest("1803", undefined), false, "no cache -> no elevation");
  ok("decideRest applies Space level through appSpaces");
}

// Sample deny messages and latency (50 spawned runs each).
const samples = {
  "no ticket": noTicket.reason,
  "read-only App": prod("kintone-update-form-fields", { app: 121, properties: {} }).reason,
  "unknown tool": prod("kintone-brand-new-tool", {}).reason,
  "origin": call("playwright", "browser_navigate", { url: "https://evil.example/x" }).reason,
};
for (const [name, reason] of Object.entries(samples)) console.log(`  sample [${name}] (${reason.length}): ${reason}`);
const timeRuns = (fn) => { const times = Array.from({ length: 50 }, () => fn().ms); return times.reduce((a, b) => a + b, 0) / times.length; };
const avgRead = timeRuns(() => call("kintone-test", "kintone-get-records", { app: 5 }));
const avgProd = timeRuns(() => prod("kintone-get-records", { app: 120 }));
writeTicket("ticket-a");
const avgWrite = timeRuns(() => prod("kintone-update-form-fields", { app: 120, properties: {} }, "lat"));
writeEnv(ENV_TEXT.replace("KE_ENV_PROD_MAX_WRITES=3\n", ""));
writeSessions(parseProfiles(parseEnv(ENV_TEXT.replace("KE_ENV_PROD_MAX_WRITES=3\n", ""))).profiles);
const avgWriteNoCap = timeRuns(() => prod("kintone-update-form-fields", { app: 120, properties: {} }, "lat2"));
console.log(`  latency avg over 50 runs (incl. node start): test read ${avgRead.toFixed(0)} ms, production read ${avgProd.toFixed(0)} ms, production write ${avgWrite.toFixed(0)} ms (cap on) / ${avgWriteNoCap.toFixed(0)} ms (no cap)`);
assert.ok(Math.max(avgRead, avgProd, avgWrite, avgWriteNoCap) < 150 * (process.platform === "win32" ? 3 : 1), "hook latency budget");
ok("hook latency measured");

rmSync(tmp, { recursive: true, force: true });
console.log(`KE guard tests: ${checks} groups passed.`);
