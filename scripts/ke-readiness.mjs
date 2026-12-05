#!/usr/bin/env node
// KE readiness check ("doctor"): one read-only, offline pass over everything the
// kit needs before tenant-dependent work. Never prints secret values, never
// makes a network call. Session-loaded MCP tools cannot be verified here.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  loadEffectiveConfig,
  resolveTenantRole,
  TENANT_ROLES,
  validateKintoneBaseUrl,
} from "../platform/ke-kintone-mcp/scripts/lib/kintone-rest.mjs";
import { levelAtLeast, serverNameForProfile, summarizeProfile } from "../platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs";
import { findTarget, parseEnvironmentTargets } from "./lib/project-targets.mjs";
import { checkFingerprints } from "./lib/mcp-fingerprint-check.mjs";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const STATUSES = Object.freeze(["READY", "MISSING", "WARN", "BLOCKED"]);
const REQUIRED_NODE_MAJOR = 22;
const TLS_VAR = "NODE_TLS_REJECT_UNAUTHORIZED";
const CA_HINT = "use NODE_EXTRA_CA_CERTS for a private CA instead";
const START_ERROR_FILE = path.join(".tmp", "ke-mcp-start-error.txt");
const START_ERROR_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const USER_ENV_KEY = "HKCU\\Environment";
const MACHINE_ENV_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";

// Failure-tolerant `reg query`; returns the value string or undefined. Windows only.
export function readWindowsRegistryValue(key, name) {
  try {
    const out = execFileSync("reg", ["query", key, "/v", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
    });
    const match = out.split(/\r?\n/u).map((line) => line.trim().split(/\s{2,}/u)).find((parts) => parts[0] === name);
    return match ? (match[2] ?? "") : undefined;
  } catch {
    return undefined;
  }
}

function tlsProcessFix(platform, readRegistry) {
  const isZero = (value) => String(value ?? "").trim() === "0";
  if (platform === "win32") {
    const user = readRegistry(USER_ENV_KEY, TLS_VAR);
    const machine = readRegistry(MACHINE_ENV_KEY, TLS_VAR);
    const scopes = [];
    if (user !== undefined) scopes.push("user (HKCU\\Environment)");
    if (machine !== undefined) scopes.push("machine (HKLM Session Manager\\Environment)");
    if (scopes.length) {
      const where = [user !== undefined ? "the user variable (`reg delete HKCU\\Environment /v NODE_TLS_REJECT_UNAUTHORIZED /f`)" : "", machine !== undefined ? "the machine variable (administrator rights needed)" : ""].filter(Boolean).join(" and ");
      return {
        scope: scopes.join(" and "),
        ask: `remove ${TLS_VAR} from ${where}, then fully quit and restart the host app (Claude desktop / Codex / terminal), or sign out and in if Explorer still holds it; ${CA_HINT}`,
        persistent: isZero(user) || isZero(machine),
      };
    }
    return {
      scope: "inherited from the launching process (not set in user or machine environment)",
      ask: `${TLS_VAR} is not in the user/machine environment, so it is inherited from the app that launched this session: fully quit and restart the host app (Claude desktop / Codex / terminal), or sign out and in if Explorer still holds it; ${CA_HINT}`,
      persistent: false,
    };
  }
  return {
    scope: "inherited from the launching process / shell",
    ask: `unset ${TLS_VAR} in your shell profile or launching app, then restart the host app; ${CA_HINT}`,
    persistent: false,
  };
}

function checkStartError(root, now, items) {
  const target = path.join(root, START_ERROR_FILE);
  try {
    const age = now - statSync(target).mtimeMs;
    if (age > START_ERROR_MAX_AGE_MS) return;
    const lines = readFileSync(target, "utf8").split(/\r?\n/u).filter(Boolean);
    const reason = lines.slice(1).join(" ").slice(0, 400);
    const minutes = Math.max(0, Math.round(age / 60000));
    items.push(
      item(
        "Kintone config",
        "Last MCP start error",
        "WARN",
        `${reason} (recorded ${minutes} min ago by start-mcp.mjs; may already be fixed)`,
        "fix the reason above, then restart the host / reconnect the kintone MCP server",
      ),
    );
  } catch {
    // no recent start error
  }
}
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
    const synced = existsSync(path.join(root, ".codex", "ke-env-profiles.json"));
    if (synced && /^\[mcp_servers\.kintone-/mu.test(toml)) {
      const index = missing.indexOf("kintone");
      if (index >= 0) missing.splice(index, 1);
    }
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
        : ["kintone", "playwright", "chrome-devtools"].filter(
            (name) => !servers[name] && !(name === "kintone" && Object.keys(servers).some((key) => key.startsWith("kintone-"))),
          );
    items.push(
      missing === null
        ? item("Host config", ".mcp.json", "BLOCKED", "invalid JSON", restoreAsk)
        : missing.length
          ? item("Host config", ".mcp.json", "MISSING", `servers missing: ${missing.join(", ")}`, restoreAsk)
          : item("Host config", ".mcp.json", "READY", `${Object.keys(servers).filter((name) => /^(kintone(-.+)?|playwright|chrome-devtools)$/u.test(name)).join(", ")} configured (Claude Code)`),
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

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

// Active project's Environment targets (PROJECT.md). Read-only; nothing else of the project is read.
function readActiveProjectTargets(root) {
  try {
    const slug = JSON.parse(readFileSync(path.join(root, ".codex", "ke-active-project.json"), "utf8")).activeProject;
    if (typeof slug !== "string" || !SLUG_PATTERN.test(slug)) return { slug: null, targets: [] };
    const markdown = readFileSync(path.join(root, "projects", slug, "PROJECT.md"), "utf8");
    return { slug, targets: parseEnvironmentTargets(markdown) };
  } catch {
    return { slug: null, targets: [] };
  }
}

function mcpServerNames(root) {
  try {
    return Object.keys(JSON.parse(readFileSync(path.join(root, ".mcp.json"), "utf8")).mcpServers ?? {});
  } catch {
    return null;
  }
}

function checkProfiles({ root, env, state, envPath, items }) {
  const syncAsk = "run `node scripts/env-sync.mjs`, then restart the Claude Code/Codex session once to load the new MCP servers";
  const profiles = Object.values(state.profiles);
  const names = mcpServerNames(root);
  const synced = existsSync(path.join(root, ".codex", "ke-env-profiles.json"));
  for (const profile of profiles) {
    const server = serverNameForProfile(profile.name);
    const placeholder = /your-|example/iu.test(profile.origin ?? "");
    items.push(
      item(
        "Kintone profiles",
        `Profile ${profile.name}`,
        placeholder ? "MISSING" : "READY",
        `${server} role=${profile.role} ${profile.origin} auth=${profile.auth.kind}${profile.auth.basic ? "+basic" : ""} access: ${summarizeProfile(profile).split(" default=")[1]}${placeholder ? " (origin is still a placeholder)" : ""}`,
        placeholder ? `fill KE_ENV_${profile.name}_BASE_URL and credentials in ${envPath} (never paste secrets in chat)` : undefined,
      ),
    );
    if (names && !names.includes(server)) {
      items.push(item("Kintone profiles", `Sync ${profile.name}`, "WARN", `${server} is not in .mcp.json`, syncAsk));
    }
    if (profile.role === "production" && env.CLAUDECODE !== "1") {
      items.push(item("Kintone profiles", `Host ${profile.name}`, "WARN", "production profile but the host is not Claude Code; production safeguards (hooks) are not enforced on this host", "run production work in Claude Code only"));
    }
  }
  if (names) {
    const profileServers = new Set(profiles.map((profile) => serverNameForProfile(profile.name)));
    const stale = names.filter((name) => name.startsWith("kintone-") && !profileServers.has(name));
    if (stale.length) {
      items.push(item("Kintone profiles", "Stale servers", "WARN", `.mcp.json has kintone server(s) without a profile in .env: ${stale.join(", ")}`, syncAsk));
    }
    if (names.includes("kintone")) {
      items.push(item("Kintone profiles", "Legacy server", "WARN", "legacy `kintone` server still in .mcp.json next to profiles", syncAsk));
    }
  }
  if (!synced && profiles.length) {
    items.push(item("Kintone profiles", "env:sync", "WARN", ".codex/ke-env-profiles.json not found; profiles are not synced to the host", syncAsk));
  }

  // Cross-check production profiles against the active project's Environment targets.
  const production = profiles.filter((profile) => profile.role === "production");
  if (production.length) {
    const project = readActiveProjectTargets(root);
    for (const profile of production) {
      const writable = [...profile.access.apps.entries()].filter(([, level]) => levelAtLeast(level, "edit")).map(([app]) => app);
      if (levelAtLeast(profile.access.default, "edit") || [...profile.access.spaces.values()].some((level) => levelAtLeast(level, "edit"))) {
        items.push(item("Kintone profiles", `Targets ${profile.name}`, "WARN", "default or Space access >= edit covers Apps that cannot be listed here; every written App still needs a production row with confirmation in PROJECT.md", "list the writable Apps in KE_ENV_" + profile.name + "_APPS so they can be checked"));
      }
      if (!writable.length) continue;
      if (!project.slug) {
        items.push(item("Kintone profiles", `Targets ${profile.name}`, "WARN", `Apps ${writable.join(", ")} are writable but no active project exists; production writes will be denied`, "select the project with `node scripts/ke-project.mjs use --project <slug>`"));
        continue;
      }
      for (const app of writable) {
        const row = findTarget(project.targets, { app });
        if (!row || row.classification !== "production" || !row.confirmedBy) {
          const found = row ? `listed as ${row.classification}${row.confirmedBy ? "" : " without confirmation"}` : "not listed";
          items.push(item("Kintone profiles", `Target ${profile.name}/${app}`, "WARN", `App ${app} is writable (>= edit) on production profile ${profile.name} but is ${found} in projects/${project.slug}/PROJECT.md`, `record App ${app} as production with the user's confirmation in the Environment targets table of ${project.slug}, or lower its access in ${envPath}`));
        }
      }
    }
  }
}

async function checkKintone(root, env, items, { platform, readRegistry, now }) {
  const envPath = path.join(root, "platform", "ke-kintone-mcp", ".env");
  const fillAsk = `fill KINTONE_BASE_URL and one auth method (KINTONE_USERNAME + KINTONE_PASSWORD, or KINTONE_API_TOKEN) in ${envPath} (copy .env.example first if missing; never paste secrets in chat)`;
  // argv is pinned so readiness reads every profile instead of the flags of this process.
  const loadOptions = { argv: ["node", "ke-readiness"], tolerateProfileErrors: true };
  const effective = await loadEffectiveConfig({ env, envFilePath: envPath, ...loadOptions });
  const fileOnly = await loadEffectiveConfig({ env: {}, envFilePath: envPath, ...loadOptions });
  const values = effective.values;
  const state = effective.profileState;

  items.push(
    effective.filePresent
      ? item("Kintone config", ".env file", "READY", envPath)
      : item("Kintone config", ".env file", "MISSING", `not found: ${envPath}`, fillAsk),
  );

  const tlsSources = [];
  const asksTls = [];
  if (String(fileOnly.values[TLS_VAR] ?? "").trim() === "0") {
    tlsSources.push(".env");
    asksTls.push(`delete ${TLS_VAR} from ${envPath}`);
  }
  if (String(env[TLS_VAR] ?? "").trim() === "0") {
    const fix = tlsProcessFix(platform, readRegistry);
    tlsSources.push(`process environment: ${fix.scope}`);
    asksTls.push(fix.ask);
  }
  const tlsItem = tlsSources.length
    ? item(
        "Kintone config",
        "TLS verification",
        "BLOCKED",
        `${TLS_VAR}=0 from ${tlsSources.join(" and ")}; credentialed Kintone calls are refused`,
        asksTls.join("; also "),
      )
    : item("Kintone config", "TLS verification", "READY", "certificate verification not disabled");

  if (state.mode === "invalid") {
    items.push(item("Kintone config", "Environment profiles", state.incomplete ? "MISSING" : "BLOCKED", state.error, `fix the key named above in ${envPath} (key names only are shown; values are never printed); delete or comment out a profile block you do not use`));
    items.push(tlsItem);
    return;
  }
  if (state.mode === "profiles") {
    checkProfiles({ root, env, state, envPath, items });
    items.push(tlsItem);
    return;
  }
  items.push(item("Kintone config", "Environment profiles", "WARN", "legacy single-environment .env (KINTONE_* keys); production safeguards need KE_ENV_<NAME>_* profiles (see .env.example)"));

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

  items.push(tlsItem);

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
  readRegistry = readWindowsRegistryValue,
  now = Date.now(),
  mcpFingerprints,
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
  await checkKintone(root, env, items, { platform, readRegistry, now });
  checkStartError(root, now, items);
  checkOffice(root, items);
  checkChrome(platform, env, chromePaths, items);
  if (mcpFingerprints) {
    const result = await mcpFingerprints({ root });
    const detail = result.details.length ? result.details.join("; ") : "tools/list matches the Kit release";
    items.push(item("MCP integrity", "Tool fingerprints", result.status, detail, result.status === "BLOCKED" ? "MCP tools changed since the Kit release: review before use (reinstall/upgrade the Kit)" : undefined));
  }

  const asks = [...new Set(items.filter((entry) => entry.status !== "READY" && entry.ask).map((entry) => entry.ask))];
  const needsReload = asks.some((text) => !text.startsWith("install Chrome"));
  if (needsReload) asks.push(RELOAD_ASK);
  const blocking = items.some((entry) => entry.status === "MISSING" || entry.status === "BLOCKED");
  const verdict = items.some((entry) => entry.status === "BLOCKED")
    ? "BLOCKED"
    : items.some((entry) => entry.status === "MISSING")
      ? "NEEDS INPUT"
      : "READY";
  return {
    items,
    asks,
    verdict,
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
  lines.push("", `Overall: ${result.verdict}`);
  return lines.join("\n").replace(/^\n/u, "");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      [
        "Usage: node scripts/ke-readiness.mjs [--json] [--strict]",
        "  Read-only, offline KE readiness check. Prints one overall verdict: READY / NEEDS INPUT / BLOCKED.",
        "  --json    machine-readable result (includes verdict)",
        "  --strict  exit code 1 unless the verdict is READY (default exit code is always 0)",
      ].join("\n"),
    );
    process.exit(0);
  }
  const json = process.argv.includes("--json");
  const strict = process.argv.includes("--strict");
  const result = await runReadiness({ mcpFingerprints: checkFingerprints });
  console.log(json ? JSON.stringify(result, null, 2) : formatReport(result));
  process.exitCode = strict && !result.ready ? 1 : 0;
}
