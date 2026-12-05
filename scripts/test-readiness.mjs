import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, runReadiness } from "./ke-readiness.mjs";
import { formatProbe, probeAppAccess } from "../platform/ke-kintone-mcp/scripts/probe-app-access.mjs";
import { KintoneRestError } from "../platform/ke-kintone-mcp/scripts/lib/kintone-rest.mjs";

const temp = mkdtempSync(path.join(os.tmpdir(), "ke-readiness-"));
const write = (root, relative, content = "") => {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
};
const find = (result, label) => result.items.find((entry) => entry.label === label);
const envLines = (...pairs) => pairs.map(([key, value]) => [key, value].join("=")).join(String.fromCharCode(10)) + String.fromCharCode(10);
const noChrome = { chromePaths: [] };

try {
  // Empty workspace: everything missing.
  const empty = path.join(temp, "empty");
  mkdirSync(empty);
  const bare = await runReadiness({ root: empty, env: {}, ...noChrome });
  assert.equal(find(bare, "platform/ke-kintone-mcp").status, "MISSING");
  assert.equal(find(bare, ".mcp.json").status, "MISSING");
  assert.equal(find(bare, ".env file").status, "MISSING");
  assert.equal(find(bare, "Auth method").status, "MISSING");
  assert.equal(find(bare, "Chrome stable").status, "WARN");
  assert.equal(bare.ready, false);
  assert.ok(bare.asks.some((text) => /KINTONE_BASE_URL and one auth method/u.test(text)));
  assert.equal(bare.asks.filter((text) => /KINTONE_BASE_URL and one auth method/u.test(text)).length, 1);
  assert.match(formatReport(bare), /Ask the user once for:/u);
  assert.match(formatReport(bare), /cannot be verified from a script/u);

  // Fully configured workspace with TLS flag only in .env, secrets must not leak.
  const full = path.join(temp, "full");
  write(full, ".codex/config.toml", "[mcp_servers.kintone]\n[mcp_servers.playwright]\n[mcp_servers.chrome-devtools]\n");
  write(full, ".mcp.json", JSON.stringify({ mcpServers: { kintone: {}, playwright: {}, "chrome-devtools": {} } }));
  write(full, ".claude/skills/ke-router/SKILL.md", "x");
  write(full, "CLAUDE.md", "@AGENTS.md");
  for (const pkg of [
    "platform/ke-kintone-mcp/node_modules/@kintone/mcp-server",
    "platform/ke-browser-mcp/node_modules/@playwright/mcp",
    "platform/ke-browser-mcp/node_modules/chrome-devtools-mcp",
    "platform/ke-office-cli/node_modules/@officecli/officecli/vendor",
  ]) write(full, `${pkg}/.keep`);
  const envFile = "platform/ke-kintone-mcp/.env";
  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_API_TOKEN", "SECRETTOKEN123"], ["KINTONE_TENANT_ROLE", "test"]));
  const good = await runReadiness({ root: full, env: {}, chromePaths: [process.execPath] });
  assert.equal(good.ready, true);
  assert.equal(find(good, "Auth method").status, "READY");
  assert.match(find(good, "Auth method").detail, /API token/u);
  assert.equal(find(good, "Tenant role").detail, "test");
  assert.equal(good.asks.length, 0);
  assert.doesNotMatch(JSON.stringify(good), /SECRETTOKEN123/u);

  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_USERNAME", "u"], ["KINTONE_PASSWORD", "SECRETPW"], ["NODE_TLS_REJECT_UNAUTHORIZED", "0"]));
  const fromFile = await runReadiness({ root: full, env: {}, ...noChrome });
  assert.equal(find(fromFile, "TLS verification").status, "BLOCKED");
  assert.match(find(fromFile, "TLS verification").detail, /from \.env/u);
  assert.doesNotMatch(find(fromFile, "TLS verification").detail, /process environment/u);
  assert.doesNotMatch(JSON.stringify(fromFile), /SECRETPW/u);

  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_USERNAME", "u"], ["KINTONE_PASSWORD", "p"]));
  const fromEnv = await runReadiness({ root: full, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, readRegistry: () => undefined, ...noChrome });
  assert.equal(find(fromEnv, "TLS verification").status, "BLOCKED");
  assert.match(find(fromEnv, "TLS verification").detail, /process environment/u);
  assert.ok(fromEnv.asks.some((text) => /NODE_TLS_REJECT_UNAUTHORIZED.*(restart|unset)/u.test(text)));
  assert.equal(fromEnv.ready, false);

  // Missing auth keys / placeholder base URL / both auth methods.
  write(full, envFile, "KINTONE_BASE_URL=https://your-subdomain.cybozu.com\n");
  const placeholder = await runReadiness({ root: full, env: {}, ...noChrome });
  assert.equal(find(placeholder, "KINTONE_BASE_URL").status, "MISSING");
  assert.equal(find(placeholder, "Auth method").status, "MISSING");
  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_USERNAME", "u"], ["KINTONE_PASSWORD", "p"], ["KINTONE_API_TOKEN", "t"]));
  assert.equal(find(await runReadiness({ root: full, env: {}, ...noChrome }), "Auth method").status, "BLOCKED");

  // .mcp.json missing or invalid.
  rmSync(path.join(full, ".mcp.json"));
  assert.equal(find(await runReadiness({ root: full, env: {}, ...noChrome }), ".mcp.json").status, "MISSING");
  write(full, ".mcp.json", "{ not json");
  assert.equal(find(await runReadiness({ root: full, env: {}, ...noChrome }), ".mcp.json").status, "BLOCKED");

  // Windows TLS scope reporting (registry reader injected) and overall verdict.
  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_USERNAME", "u"], ["KINTONE_PASSWORD", "p"]));
  const tlsEnv = { NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  const win = (readRegistry) => runReadiness({ root: full, env: tlsEnv, platform: "win32", readRegistry, ...noChrome });
  const inherited = await win(() => undefined);
  assert.match(find(inherited, "TLS verification").detail, /inherited from the launching process/u);
  assert.ok(inherited.asks.some((t) => /fully quit and restart the host app/u.test(t) && /NODE_EXTRA_CA_CERTS/u.test(t) && /Explorer/u.test(t)));
  const userScope = await win((key) => (key.startsWith("HKCU") ? "0" : undefined));
  assert.match(find(userScope, "TLS verification").detail, /user \(HKCU/u);
  assert.ok(userScope.asks.some((t) => /reg delete HKCU/u.test(t)));
  const machineScope = await win((key) => (key.startsWith("HKLM") ? "0" : undefined));
  assert.match(find(machineScope, "TLS verification").detail, /machine/u);
  assert.equal(inherited.verdict, "BLOCKED");
  assert.match(formatReport(inherited), /Overall: BLOCKED/u);
  assert.equal(bare.verdict, "NEEDS INPUT");
  assert.equal(good.verdict, "READY");

  // Recent MCP start error file is surfaced; old one is not.
  write(full, ".tmp/ke-mcp-start-error.txt", ["2026-12-03T00:00:00.000Z", "refusing credentialed Kintone operations (test reason).", ""].join(String.fromCharCode(10)));
  const withError = await runReadiness({ root: full, env: {}, ...noChrome });
  assert.match(find(withError, "Last MCP start error").detail, /test reason/u);
  const later = await runReadiness({ root: full, env: {}, now: Date.now() + 48 * 3600 * 1000, ...noChrome });
  assert.equal(find(later, "Last MCP start error"), undefined);
  rmSync(path.join(full, ".tmp"), { recursive: true, force: true });

  // --- Environment profiles (all profiles live at once) ---
  const profileEnv = (...extra) => envLines(
    ["KE_ENV_TEST_BASE_URL", "https://fixture-test.cybozu.com"], ["KE_ENV_TEST_USERNAME", "u"], ["KE_ENV_TEST_PASSWORD", "SECRETPW-TEST"], ["KE_ENV_TEST_ROLE", "test"],
    ["KE_ENV_PROD_BASE_URL", "https://fixture-prod.cybozu.com"], ["KE_ENV_PROD_API_TOKEN", "SECRETTOKEN-PROD"], ["KE_ENV_PROD_ROLE", "production"],
    ["KE_ENV_PROD_APPS", "120:deploy,121:read"], ...extra,
  );
  const mcpWith = (...servers) => JSON.stringify({ mcpServers: Object.fromEntries(["playwright", "chrome-devtools", ...servers].map((name) => [name, {}])) });
  const labels = (result) => result.items.filter((entry) => entry.group === "Kintone profiles");
  const claude = { CLAUDECODE: "1" };

  // Legacy .env: one WARN item, no new ask, readiness unchanged.
  write(full, envFile, envLines(["KINTONE_BASE_URL", "https://acme.cybozu.com"], ["KINTONE_USERNAME", "u"], ["KINTONE_PASSWORD", "p"]));
  write(full, ".mcp.json", JSON.stringify({ mcpServers: { kintone: {}, playwright: {}, "chrome-devtools": {} } }));
  const legacyRun = await runReadiness({ root: full, env: {}, chromePaths: [process.execPath] });
  assert.equal(find(legacyRun, "Environment profiles").status, "WARN");
  assert.match(find(legacyRun, "Environment profiles").detail, /legacy/u);
  assert.equal(legacyRun.asks.length, 0);
  assert.equal(legacyRun.ready, true);

  // Two profiles, synced: both listed, secrets never printed, host warning only outside Claude Code.
  write(full, envFile, profileEnv());
  write(full, ".mcp.json", mcpWith("kintone-prod", "kintone-test"));
  write(full, ".codex/ke-env-profiles.json", "{}");
  write(full, ".codex/config.toml", "[mcp_servers.kintone-prod]\n[mcp_servers.kintone-test]\n[mcp_servers.playwright]\n[mcp_servers.chrome-devtools]\n");
  const twoProfiles = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.equal(twoProfiles.ready, true);
  assert.equal(find(twoProfiles, "Profile TEST").status, "READY");
  assert.match(find(twoProfiles, "Profile TEST").detail, /kintone-test role=test https:\/\/fixture-test.cybozu.com auth=password/u);
  assert.match(find(twoProfiles, "Profile PROD").detail, /role=production .*auth=token.*apps=120:deploy,121:read/u);
  assert.equal(find(twoProfiles, "Host PROD"), undefined);
  assert.equal(find(twoProfiles, ".mcp.json").status, "READY");
  assert.match(find(twoProfiles, ".mcp.json").detail, /kintone-prod, kintone-test/u);
  assert.doesNotMatch(find(twoProfiles, ".mcp.json").detail, /^kintone, /u);
  assert.equal(find(twoProfiles, ".codex/config.toml").status, "READY");
  assert.equal(find(twoProfiles, "Auth method"), undefined);
  assert.doesNotMatch(JSON.stringify(twoProfiles), /SECRETPW-TEST|SECRETTOKEN-PROD/u);
  assert.match(formatReport(twoProfiles), /Profile PROD/u);
  const noClaude = await runReadiness({ root: full, env: {}, ...noChrome });
  assert.equal(find(noClaude, "Host PROD").status, "WARN");
  assert.equal(find(noClaude, "Host TEST"), undefined);

  // Unsynced profile and stale server are flagged with the env:sync ask.
  write(full, ".mcp.json", mcpWith("kintone-test", "kintone-old", "kintone"));
  const unsynced = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.equal(find(unsynced, "Sync PROD").status, "WARN");
  assert.equal(find(unsynced, "Sync TEST"), undefined);
  assert.match(find(unsynced, "Stale servers").detail, /kintone-old/u);
  assert.equal(find(unsynced, "Legacy server").status, "WARN");
  assert.ok(unsynced.asks.some((text) => /node scripts\/env-sync\.mjs/u.test(text) && /restart/u.test(text)));
  rmSync(path.join(full, ".codex", "ke-env-profiles.json"));
  assert.equal(find(await runReadiness({ root: full, env: claude, ...noChrome }), "env:sync").status, "WARN");
  write(full, ".mcp.json", mcpWith("kintone-prod", "kintone-test"));
  write(full, ".codex/ke-env-profiles.json", "{}");

  // Invalid profile: BLOCKED, names the key only.
  write(full, envFile, profileEnv(["KE_ENV_TEST_ACCESS", "root"]));
  const invalid = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.equal(find(invalid, "Environment profiles").status, "BLOCKED");
  assert.match(find(invalid, "Environment profiles").detail, /KE_ENV_TEST_ACCESS/u);
  assert.equal(invalid.verdict, "BLOCKED");
  assert.doesNotMatch(JSON.stringify(invalid), /SECRETPW-TEST|SECRETTOKEN-PROD/u);
  write(full, envFile, profileEnv(["KE_ACTIVE_ENV", "TEST"]));
  assert.match(find(await runReadiness({ root: full, env: claude, ...noChrome }), "Environment profiles").detail, /KE_ACTIVE_ENV is no longer used/u);

  // Fresh copy of .env.example: blank credentials are "needs input", not "blocked".
  write(full, envFile, readFileSync(new URL("../platform/ke-kintone-mcp/.env.example", import.meta.url), "utf8"));
  const fresh = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.equal(find(fresh, "Environment profiles").status, "MISSING");
  assert.equal(fresh.verdict, "NEEDS INPUT");

  // TLS still blocks in profiles mode.
  write(full, envFile, profileEnv(["NODE_TLS_REJECT_UNAUTHORIZED", "0"]));
  assert.equal(find(await runReadiness({ root: full, env: claude, ...noChrome }), "TLS verification").status, "BLOCKED");

  // Production Apps writable (>= edit) must be production + confirmed in the active project's PROJECT.md.
  write(full, envFile, profileEnv());
  const noProject = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.match(find(noProject, "Targets PROD").detail, /no active project.*production writes will be denied/u);
  write(full, ".codex/ke-active-project.json", JSON.stringify({ schemaVersion: 1, activeProject: "demo" }));
  const tableHead = "## Environment targets\n\n| Target | Space ID | App ID | Classification | Evidence | Confirmed |\n| --- | --- | --- | --- | --- | --- |\n";
  write(full, "projects/demo/PROJECT.md", `${tableHead}| None registered yet | — | — | unknown | — | — |\n`);
  const notListed = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.match(find(notListed, "Target PROD/120").detail, /App 120 is writable.*not listed in projects\/demo\/PROJECT\.md/u);
  assert.equal(find(notListed, "Target PROD/121"), undefined, "read-only App is not flagged");
  write(full, "projects/demo/PROJECT.md", `${tableHead}| Orders | 10 | 120 | test | e | 2026-12-01 |\n`);
  assert.match(find(await runReadiness({ root: full, env: claude, ...noChrome }), "Target PROD/120").detail, /listed as test/u);
  write(full, "projects/demo/PROJECT.md", `${tableHead}| Orders | 10 | 120 | production | e | — |\n`);
  assert.match(find(await runReadiness({ root: full, env: claude, ...noChrome }), "Target PROD/120").detail, /without confirmation/u);
  write(full, "projects/demo/PROJECT.md", `${tableHead}| Orders | 10 | 120 | production | e | 2026-12-01 |\n`);
  const confirmed = await runReadiness({ root: full, env: claude, ...noChrome });
  assert.equal(find(confirmed, "Target PROD/120"), undefined);
  assert.equal(labels(confirmed).filter((entry) => entry.label.startsWith("Target")).length, 0);
  // Default access >= edit cannot be enumerated: flagged.
  write(full, envFile, profileEnv(["KE_ENV_PROD_ACCESS", "edit"]));
  assert.match(find(await runReadiness({ root: full, env: claude, ...noChrome }), "Targets PROD").detail, /cannot be listed/u);
  rmSync(path.join(full, ".codex", "ke-active-project.json"));
  rmSync(path.join(full, "projects"), { recursive: true, force: true });
  rmSync(path.join(full, ".codex", "ke-env-profiles.json"));

  // Probe: undeployed App (live 404, preview 200) vs nonexistent App (both 404).
  const fakeClient = (routes) => ({
    async request(endpoint) {
      for (const [needle, status] of routes) {
        if (endpoint.includes(needle)) {
          if (status === 200) return {};
          throw new KintoneRestError("GET", endpoint, status);
        }
      }
      throw new KintoneRestError("GET", endpoint, 404);
    },
  });
  const undeployed = await probeAppAccess({ client: fakeClient([["preview/app/settings.json", 200]]), appId: "5" });
  assert.equal(undeployed.notDeployed, true);
  assert.equal(undeployed.results.length, 1);
  assert.match(formatProbe(undeployed, { appId: "5", authKind: "username/password" }), /App not deployed yet/u);
  assert.doesNotMatch(JSON.stringify(undeployed), /ERROR/u);
  const missing = await probeAppAccess({ client: fakeClient([]), appId: "5" });
  assert.ok(!missing.notDeployed);
  assert.equal(missing.results[0].result, "ERROR");

  // Old Node.
  assert.equal(find(await runReadiness({ root: full, env: {}, nodeVersion: "20.11.0", ...noChrome }), "Node.js").status, "BLOCKED");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("KE readiness tests passed.");
