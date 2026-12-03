import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
