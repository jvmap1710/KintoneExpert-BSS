#!/usr/bin/env node
// env:sync - make the host MCP config match the profiles declared in
// platform/ke-kintone-mcp/.env: one `kintone-<name>` server per profile.
// Reads profile NAMES, roles and origins only (parseProfiles holds no secrets) and never
// writes a credential. Idempotent. Usage: node scripts/env-sync.mjs [--dry-run]
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual, parseEnv } from "node:util";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ProfileError, parseProfiles, serverNameForProfile } from "../platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const START_SCRIPT = "platform/ke-kintone-mcp/scripts/start-mcp.mjs";
const PROFILES_FILE = ".codex/ke-env-profiles.json";
const BEGIN = "# >>> KE ENV PROFILES >>>";
const END = "# <<< KE ENV PROFILES <<<";
const ORIGINS_VAR = "KE_BROWSER_ALLOWED_ORIGINS";
export const RESTART_HINT = "Khởi động lại phiên Claude Code/Codex để nạp MCP mới.";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isManaged = (entry) =>
  isObject(entry) && Array.isArray(entry.args) && entry.args.some((arg) => String(arg).endsWith("start-mcp.mjs"));
const isManagedProfileEntry = (entry) => isManaged(entry) && entry.args.includes("--profile");
const isLegacyEntry = (entry) => isManaged(entry) && !entry.args.includes("--profile");
const eolOf = (text) => (text.includes("\r\n") ? "\r\n" : "\n");
const toEol = (text, eol) => (eol === "\r\n" ? text.replace(/\r?\n/gu, "\r\n") : text);

function profileList(parsed) {
  return Object.values(parsed.profiles).map((profile) => ({
    name: profile.name,
    server: serverNameForProfile(profile.name),
    role: profile.role,
    origin: profile.origin,
    allowedOrigins: profile.allowedOrigins,
  }));
}

function originUnion(list) {
  return [...new Set(list.flatMap((entry) => [entry.origin, ...entry.allowedOrigins]))].sort().join(";");
}

// ---- .mcp.json ----
function computeMcp(currentText, list, warnings) {
  let current = { mcpServers: {} };
  let eol = "\n";
  if (currentText !== null) {
    eol = eolOf(currentText);
    try {
      current = JSON.parse(currentText.replace(/^﻿/u, ""));
    } catch (error) {
      throw new Error(`.mcp.json is not valid JSON (${error.message}). No files changed; fix or move the file, then retry.`);
    }
    if (!isObject(current) || (current.mcpServers !== undefined && !isObject(current.mcpServers))) {
      throw new Error(".mcp.json must be an object with an object \"mcpServers\". No files changed.");
    }
  }
  const servers = current.mcpServers ?? {};
  const desired = new Map(list.map((entry) => [entry.server, {
    command: "node",
    args: [START_SCRIPT, "--profile", entry.name],
  }]));
  const profilesMode = list.length > 0;
  for (const name of desired.keys()) {
    if (Object.hasOwn(servers, name) && !isManagedProfileEntry(servers[name])) {
      throw new Error(`.mcp.json server ${name} was not created by KE (it does not run start-mcp.mjs --profile). No files changed; rename your server, then retry.`);
    }
  }
  const next = {};
  let inserted = false;
  const insertAll = () => {
    if (inserted) return;
    inserted = true;
    for (const [name, entry] of desired) next[name] = entry;
  };
  for (const [key, value] of Object.entries(servers)) {
    if (key === "kintone" && isLegacyEntry(value) && profilesMode) {
      insertAll();
    } else if (key.startsWith("kintone-") && isManagedProfileEntry(value)) {
      if (desired.has(key)) insertAll();
    } else {
      next[key] = value;
    }
  }
  if (profilesMode) {
    insertAll();
    if (Object.hasOwn(servers, "kintone") && !isLegacyEntry(servers.kintone)) {
      warnings.push("Kept a custom `kintone` server in .mcp.json that KE did not create; it still uses the legacy KINTONE_* keys.");
    }
  } else if (!Object.hasOwn(next, "kintone")) {
    // Back to legacy mode: restore the shipped single-server entry in its original position.
    const restored = {};
    let placed = false;
    for (const [key, value] of Object.entries(next)) {
      if (!placed && key !== "kintone") { restored.kintone = { command: "node", args: [START_SCRIPT] }; placed = true; }
      restored[key] = value;
    }
    if (!placed) restored.kintone = { command: "node", args: [START_SCRIPT] };
    for (const key of Object.keys(next)) delete next[key];
    Object.assign(next, restored);
  }
  const playwright = next.playwright;
  if (isObject(playwright)) {
    const env = { ...(isObject(playwright.env) ? playwright.env : {}) };
    if (profilesMode) env[ORIGINS_VAR] = originUnion(list);
    else delete env[ORIGINS_VAR];
    const updated = { ...playwright };
    if (Object.keys(env).length) updated.env = env;
    else delete updated.env;
    next.playwright = updated;
  }
  const merged = { ...current, mcpServers: next };
  if (currentText !== null && isDeepStrictEqual(current, merged)) return { text: currentText, changed: false };
  return { text: toEol(`${JSON.stringify(merged, null, 2)}\n`, eol), changed: true };
}

// ---- .codex/config.toml ----
function removeManagedBlock(text) {
  const start = text.indexOf(BEGIN);
  if (start < 0) return text;
  const stop = text.indexOf(END, start);
  if (stop < 0) throw new Error(".codex/config.toml has a KE ENV PROFILES start marker without an end marker. No files changed; fix the file, then retry.");
  let head = text.slice(0, start).replace(/\n+$/u, "\n");
  let tail = text.slice(stop + END.length).replace(/^\n/u, "");
  if (head.endsWith("\n") && !tail) head = head.replace(/\n+$/u, "\n");
  return head + tail;
}

function removeLegacyKintoneTable(text) {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => /^\[mcp_servers\.kintone\]\s*$/u.test(line));
  if (index < 0) return { text, removed: false };
  let end = index + 1;
  while (end < lines.length && lines[end].trim() !== "" && !/^\s*\[/u.test(lines[end])) end += 1;
  const body = lines.slice(index, end).join("\n");
  if (!body.includes("mcp:kintone") || body.includes("--profile")) return { text, removed: false };
  if (end < lines.length && lines[end].trim() === "") end += 1;
  lines.splice(index, end - index);
  return { text: lines.join("\n"), removed: true };
}

function renderBlock(list, command) {
  const lines = [
    BEGIN,
    "# Generated by `node scripts/env-sync.mjs` from platform/ke-kintone-mcp/.env. Edit .env, then re-run it.",
  ];
  for (const entry of list) {
    lines.push(
      "",
      `[mcp_servers.${entry.server}]`,
      `command = "${command}"`,
      `args = ["--prefix", "platform/ke-kintone-mcp", "run", "--silent", "mcp:kintone", "--", "--profile", "${entry.name}"]`,
      "startup_timeout_sec = 30",
      "tool_timeout_sec = 120",
      'default_tools_approval_mode = "writes"',
    );
  }
  lines.push("", "[mcp_servers.playwright.env]", `${ORIGINS_VAR} = "${originUnion(list)}"`, END);
  return lines.join("\n");
}

function computeToml(currentText, list, { platform, warnings }) {
  if (currentText === null) {
    warnings.push(".codex/config.toml not found; Codex parity block was not written (.mcp.json was still synced).");
    return { text: null, changed: false };
  }
  const eol = eolOf(currentText);
  let text = currentText.replace(/\r\n/gu, "\n");
  text = removeManagedBlock(text);
  if (list.length) {
    text = removeLegacyKintoneTable(text).text;
    const hasPlaywrightTable = /^\[mcp_servers\.playwright\]/mu.test(text);
    let block = renderBlock(list, platform === "win32" ? "npm.cmd" : "npm");
    if (!hasPlaywrightTable || /^\[mcp_servers\.playwright\.env\]/mu.test(text)) {
      if (hasPlaywrightTable) warnings.push("Your config.toml already has [mcp_servers.playwright.env]; add KE_BROWSER_ALLOWED_ORIGINS there yourself.");
      block = block.replace(/\n\n\[mcp_servers\.playwright\.env\]\n[^\n]*\n/u, "\n");
    }
    text = `${text.replace(/\n+$/u, "")}\n\n${block}\n`;
  } else if (!/^\[mcp_servers\.kintone\]/mu.test(text) && currentText.includes(BEGIN)) {
    warnings.push("Legacy [mcp_servers.kintone] is missing from .codex/config.toml; run `ke upgrade` (or restore it from the KE kit) to bring it back.");
  }
  const out = toEol(text, eol);
  return { text: out, changed: out !== currentText };
}

// ---- main ----
function readIfExists(file) {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function writeAtomic(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.ke-sync-${process.pid}.tmp`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, file);
}

export async function syncEnvProfiles({ root = defaultRoot, dryRun = false, platform = process.platform, now = Date.now() } = {}) {
  const envPath = path.join(root, "platform", "ke-kintone-mcp", ".env");
  const envText = readIfExists(envPath);
  if (envText === null) {
    throw new Error(`Missing ${envPath}. Copy platform/ke-kintone-mcp/.env.example to .env and fill in your profiles first.`);
  }
  const parsed = parseProfiles(parseEnv(envText));
  const list = parsed.mode === "profiles" ? profileList(parsed) : [];
  const warnings = [];
  const profilesPath = path.join(root, PROFILES_FILE);
  const previousProfilesText = readIfExists(profilesPath);

  if (parsed.mode === "legacy" && previousProfilesText === null) {
    return { mode: "legacy", profiles: [], changed: false, dryRun, files: [], warnings, restartHint: null, message: "Chưa khai báo profile KE_ENV_<TÊN>_* trong .env (chế độ cũ 1 môi trường): không có gì để đồng bộ." };
  }

  const mcpPath = path.join(root, ".mcp.json");
  const tomlPath = path.join(root, ".codex", "config.toml");
  const mcp = computeMcp(readIfExists(mcpPath), list, warnings);
  const toml = computeToml(readIfExists(tomlPath), list, { platform, warnings });

  let profilesText = null;
  let profilesChanged = false;
  const publicProfiles = list.map(({ name, server, role, origin }) => ({ name, server, role, origin }));
  if (list.length) {
    let syncedAt = new Date(now).toISOString();
    if (previousProfilesText !== null) {
      try {
        const previous = JSON.parse(previousProfilesText);
        if (isDeepStrictEqual(previous.profiles, publicProfiles) && previous.syncedAt) syncedAt = previous.syncedAt;
      } catch {
        // rewritten below
      }
    }
    profilesText = `${JSON.stringify({ profiles: publicProfiles, syncedAt }, null, 2)}\n`;
    profilesChanged = profilesText !== previousProfilesText;
  } else {
    profilesChanged = previousProfilesText !== null;
  }

  const files = [];
  if (mcp.changed) files.push(".mcp.json");
  if (toml.changed) files.push(".codex/config.toml");
  if (profilesChanged) files.push(PROFILES_FILE);
  if (!dryRun) {
    // All content was computed (and validated) before the first write.
    if (mcp.changed) writeAtomic(mcpPath, mcp.text);
    if (toml.changed) writeAtomic(tomlPath, toml.text);
    if (profilesChanged) {
      if (profilesText === null) rmSync(profilesPath, { force: true });
      else writeAtomic(profilesPath, profilesText);
    }
  }
  return {
    mode: parsed.mode,
    profiles: publicProfiles,
    changed: files.length > 0,
    dryRun,
    files,
    warnings,
    restartHint: files.length ? RESTART_HINT : null,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: node scripts/env-sync.mjs [--dry-run]\n  Đồng bộ các profile KE_ENV_<TÊN>_* trong .env thành MCP server kintone-<tên> (.mcp.json + .codex/config.toml).");
    process.exit(0);
  }
  const unknown = args.filter((arg) => arg !== "--dry-run");
  if (unknown.length) {
    console.error(`Unknown argument ${unknown[0].slice(0, 40)}. Usage: node scripts/env-sync.mjs [--dry-run]`);
    process.exit(1);
  }
  try {
    const result = await syncEnvProfiles({ dryRun: args.includes("--dry-run") });
    if (result.message) console.log(result.message);
    for (const profile of result.profiles) console.log(`  ${profile.server.padEnd(18)} ${profile.name} (${profile.role}) ${profile.origin}`);
    for (const warning of result.warnings) console.log(`WARN: ${warning}`);
    if (result.files.length) {
      console.log(`${result.dryRun ? "Sẽ cập nhật (dry-run, chưa ghi)" : "Đã cập nhật"}: ${result.files.join(", ")}`);
      if (!result.dryRun && result.restartHint) console.log(result.restartHint);
    } else if (!result.message) {
      console.log("Đã đồng bộ sẵn, không có thay đổi.");
    }
  } catch (error) {
    console.error(error instanceof ProfileError ? `Profile không hợp lệ: ${error.message}` : error.message);
    process.exitCode = 1;
  }
}
