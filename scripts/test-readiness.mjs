import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatReport, runReadiness } from "./ke-readiness.mjs";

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
  const fromEnv = await runReadiness({ root: full, env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, ...noChrome });
  assert.equal(find(fromEnv, "TLS verification").status, "BLOCKED");
  assert.match(find(fromEnv, "TLS verification").detail, /process environment/u);
  assert.ok(fromEnv.asks.some((text) => /remove NODE_TLS_REJECT_UNAUTHORIZED/u.test(text)));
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

  // Old Node.
  assert.equal(find(await runReadiness({ root: full, env: {}, nodeVersion: "20.11.0", ...noChrome }), "Node.js").status, "BLOCKED");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("KE readiness tests passed.");
