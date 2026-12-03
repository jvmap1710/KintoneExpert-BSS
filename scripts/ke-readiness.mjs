#!/usr/bin/env node
// KE readiness check ("doctor"): one read-only, offline pass over everything the
// kit needs before tenant-dependent work. Never prints secret values, never
// makes a network call. Session-loaded MCP tools cannot be verified here.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadEffectiveConfig,
  resolveTenantRole,
  TENANT_ROLES,
  validateKintoneBaseUrl,
} from "../platform/ke-kintone-mcp/scripts/lib/kintone-rest.mjs";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STATUSES = Object.freeze(["READY", "MISSING", "WARN", "BLOCKED"]);
const REQUIRED_NODE_MAJOR = 22;
const TLS_FIX =
  "remove NODE_TLS_REJECT_UNAUTHORIZED from the user environment (use NODE_EXTRA_CA_CERTS for a private CA)";
const RELOAD_ASK =
  "approve project MCP servers / reload the host once after the fixes (Codex: trust project + reload; Claude Code: approve project MCP servers, check /mcp, restart)";

function item(group, label, status, detail, ask) {
  return { group, label, status, detail, ...(ask ? { ask } : {}) };
}

function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function chromeCandidates(platform, env) {
  if (platform === "win32") {
    return [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]
      .filter(Boolean)
      .map((base) => path.win32.join(base, "Google", "Chrome", "Application", "chrome.exe"));
  }
  if (platform === "darwin") {
    return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/opt/google/chrome/chrome",
  ];
}

function checkDependencies(root, items) {
  const runtimes = [
    ["platform/ke-kintone-mcp", ["@kintone/mcp-server"]],
    ["platform/ke-browser-mcp", ["@playwright/mcp", "chrome-devtools-mcp"]],
    ["platform/ke-office-cli", ["@officecli/officecli"]],
  ];
  for (const [dir, packages] of runtimes) {
    const missing = packages.filter(
      (name) => !isDirectory(path.join(root, dir, "node_modules", ...name.split("/"))),
    );
    items.push(
      missing.length
        ? item(
            "Dependencies",
            dir,
            "MISSING",
            `not installed: ${missing.join(", ")}`,
            "install runtime dependencies (`npm --prefix <runtime dir> ci`, or `npm run dev:install` in the KE source repo; installed kits: `ke upgrade`)",
          )
        : item("Dependencies", dir, "READY", "node_modules and key packages present"),
    );
  }
}

function checkHost(root, items) {
  const restoreAsk = "restore host config files with the KE installer (`ke upgrade`)";
  const codexPath = path.join(root, ".codex", "config.toml");
  if (!existsSync(codexPath)) {
    items.push(item("Host config", ".codex/config.toml", "MISSING", "file not found", restoreAsk));
  } else {
    const toml = readFileSync(codexPath, "utf8");
    const missing = ["kintone", "playwright", "chrome-devtools"].filter(
      (name) => !new RegExp(`^\\[mcp_servers\\.${name}\\]`, "mu").test(toml),
    );
    items.push(
      missing.length
        ? item("Host config", ".codex/config.toml", "MISSING", `no [mcp_servers.*] for: ${missing.join(", ")}`, restoreAsk)
        : item("Host config", ".codex/config.toml", "READY", "KE MCP servers configured (Codex)"),
    );
  }

  const mcpPath = path.join(root, ".mcp.json");
  if (!existsSync(mcpPath)) {
    items.push(item("Host config", ".mcp.json", "MISSING", "file not found (Claude Code MCP config)", restoreAsk));
  } else {
    let servers;
    try {
      servers = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers ?? {};
    } catch {
      servers = null;
    }
    const missing =
      servers === null
        ? null
        : ["kintone", "playwright", "chrome-devtools"].filter((name) => !servers[name]);
    items.push(
      missing === null
        ? item("Host config", ".mcp.json", "BLOCKED", "invalid JSON", restoreAsk)
        : missing.length
          ? item("Host config", ".mcp.json", "MISSING", `servers missing: ${missing.join(", ")}`, restoreAsk)
          : item("Host config", ".mcp.json", "READY", "kintone, playwright, chrome-devtools configured (Claude Code)"),
    );
  }

  const adapterDir = path.join(root, ".claude", "skills");
  const adapters = isDirectory(adapterDir)
    ? readdirSync(adapterDir, { withFileTypes: true }).filter(
        (entry) => entry.isDirectory() && existsSync(path.join(adapterDir, entry.name, "SKILL.md")),
      )
    : [];
  items.push(
    adapters.some((entry) => entry.name === "ke-router")
      ? item("Host config", ".claude/skills", "READY", `${adapters.length} skill adapter(s) present`)
      : item("Host config", ".claude/skills", "MISSING", "KE skill adapters not found", restoreAsk),
  );
  items.push(
    existsSync(path.join(root, "CLAUDE.md"))
      ? item("Host config", "CLAUDE.md", "READY", "present")
      : item("Host config", "CLAUDE.md", "MISSING", "file not found", restoreAsk),
  );
}

async function checkKintone(root, env, items) {
  const envPath = path.join(root, "platform", "ke-kintone-mcp", ".env");
  const fillAsk = `fill KINTONE_BASE_URL and one auth method (KINTONE_USERNAME + KINTONE_PASSWORD, or KINTONE_API_TOKEN) in ${envPath} (copy .env.example first if missing; never paste secrets in chat)`;
  const effective = await loadEffectiveConfig({ env, envFilePath: envPath });
  const fileOnly = await loadEffectiveConfig({ env: {}, envFilePath: envPath });
  const values = effective.values;

  items.push(
    effective.filePresent
      ? item("Kintone config", ".env file", "READY", envPath)
      : item("Kintone config", ".env file", "MISSING", `not found: ${envPath}`, fillAsk),
  );

  let baseStatus;
  try {
    const url = validateKintoneBaseUrl(values.KINTONE_BASE_URL);
    baseStatus = /your-subdomain|example/iu.test(url.hostname)
      ? item("Kintone config", "KINTONE_BASE_URL", "MISSING", "still the placeholder", fillAsk)
      : item("Kintone config", "KINTONE_BASE_URL", "READY", `set (${url.origin})`);
  } catch (error) {
    baseStatus = values.KINTONE_BASE_URL
      ? item("Kintone config", "KINTONE_BASE_URL", "BLOCKED", error.message, `fix KINTONE_BASE_URL in ${envPath} (HTTPS origin only)`)
      : item("Kintone config", "KINTONE_BASE_URL", "MISSING", "key not set", fillAsk);
  }
  items.push(baseStatus);

  const hasPassword = Boolean(values.KINTONE_USERNAME && values.KINTONE_PASSWORD);
  const hasToken = Boolean(values.KINTONE_API_TOKEN);
  if (hasPassword && hasToken) {
    items.push(item("Kintone config", "Auth method", "BLOCKED", "both username/password and API token are set", `keep exactly one auth method in ${envPath}`));
  } else if (hasPassword || hasToken) {
    items.push(item("Kintone config", "Auth method", "READY", hasPassword ? "username/password (user's own Kintone permissions)" : "API token (per-App, checked permissions only)"));
  } else {
    items.push(item("Kintone config", "Auth method", "MISSING", "no KINTONE_USERNAME+KINTONE_PASSWORD or KINTONE_API_TOKEN", fillAsk));
  }
  if (Boolean(values.KINTONE_BASIC_AUTH_USERNAME) !== Boolean(values.KINTONE_BASIC_AUTH_PASSWORD)) {
    items.push(item("Kintone config", "Basic auth", "WARN", "only one of KINTONE_BASIC_AUTH_USERNAME/PASSWORD is set", `set both or neither basic-auth keys in ${envPath}`));
  }

  const tlsSources = [];
  if (String(fileOnly.values.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") tlsSources.push(".env");
  if (String(env.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") {
    tlsSources.push("process environment (e.g. Windows user/system variable)");
  }
  items.push(
    tlsSources.length
      ? item(
          "Kintone config",
          "TLS verification",
          "BLOCKED",
          `NODE_TLS_REJECT_UNAUTHORIZED=0 from ${tlsSources.join(" and ")}; credentialed Kintone calls are refused`,
          tlsSources.includes(".env")
            ? `${TLS_FIX}; also delete the line from ${envPath}`
            : TLS_FIX,
        )
      : item("Kintone config", "TLS verification", "READY", "certificate verification not disabled"),
  );

  const role = resolveTenantRole(values);
  items.push(
    role.valid
      ? item("Kintone config", "Tenant role", "READY", `${role.role}${role.role === "unknown" ? " (treated as production; per-App classification still decides writes)" : ""}`)
      : item("Kintone config", "Tenant role", "WARN", `KINTONE_TENANT_ROLE must be one of ${TENANT_ROLES.join(", ")} or unset`, `fix or unset KINTONE_TENANT_ROLE in ${envPath}`),
  );
}

function checkOffice(root, items) {
  const vendor = path.join(root, "platform", "ke-office-cli", "node_modules", "@officecli", "officecli", "vendor");
  let present = false;
  try {
    present = readdirSync(vendor).length > 0;
  } catch {
    present = false;
  }
  items.push(
    present
      ? item("Runtimes", "OfficeCLI binary", "READY", "vendor binary present (version not executed)")
      : item("Runtimes", "OfficeCLI binary", "MISSING", "vendor binary not found", "install OfficeCLI runtime (`npm --prefix platform/ke-office-cli ci`, then `npm run office:check`)"),
  );
}

function checkChrome(platform, env, extra, items) {
  const candidates = extra ?? chromeCandidates(platform, env);
  const found = candidates.find((candidate) => existsSync(candidate));
  items.push(
    found
      ? item("Runtimes", "Chrome stable", "READY", "found (best-effort path check)")
      : item("Runtimes", "Chrome stable", "WARN", "not found in standard paths; Playwright browser evidence needs Chrome stable", "install Chrome stable only if browser evidence/UI verification is needed"),
  );
}

export async function runReadiness({
  root = defaultRoot,
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
  chromePaths,
} = {}) {
  const items = [];
  const major = Number.parseInt(String(nodeVersion).split(".")[0], 10);
  items.push(
    major >= REQUIRED_NODE_MAJOR
      ? item("Environment", "Node.js", "READY", `v${nodeVersion} (>= ${REQUIRED_NODE_MAJOR})`)
      : item("Environment", "Node.js", "BLOCKED", `v${nodeVersion}; >= ${REQUIRED_NODE_MAJOR} required`, `install Node.js ${REQUIRED_NODE_MAJOR} or newer`),
  );
  checkDependencies(root, items);
  checkHost(root, items);
  await checkKintone(root, env, items);
  checkOffice(root, items);
  checkChrome(platform, env, chromePaths, items);

  const asks = [...new Set(items.filter((entry) => entry.status !== "READY" && entry.ask).map((entry) => entry.ask))];
  const needsReload = asks.some((text) => !text.startsWith("install Chrome"));
  if (needsReload) asks.push(RELOAD_ASK);
  const blocking = items.some((entry) => entry.status === "MISSING" || entry.status === "BLOCKED");
  return {
    items,
    asks,
    ready: !blocking,
    note: "Session-loaded MCP tools cannot be verified from a script; compare this result with the tools actually exposed in your session.",
  };
}

export function formatReport(result) {
  const lines = [];
  const labelWidth = Math.max(...result.items.map((entry) => entry.label.length));
  let group = "";
  for (const entry of result.items) {
    if (entry.group !== group) {
      group = entry.group;
      lines.push("", `${group}`);
    }
    lines.push(`  ${entry.status.padEnd(7)} ${entry.label.padEnd(labelWidth)}  ${entry.detail}`);
  }
  lines.push("");
  if (result.asks.length) {
    lines.push("Ask the user once for:");
    result.asks.forEach((text, index) => lines.push(`  ${index + 1}. ${text}`));
  } else {
    lines.push("Nothing to ask the user: all required items are ready.");
  }
  lines.push("", `Note: ${result.note}`);
  return lines.join("\n").replace(/^\n/u, "");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const json = process.argv.includes("--json");
  const strict = process.argv.includes("--strict");
  const result = await runReadiness();
  console.log(json ? JSON.stringify(result, null, 2) : formatReport(result));
  process.exit(strict && !result.ready ? 1 : 0);
}
