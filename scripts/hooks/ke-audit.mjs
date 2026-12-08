#!/usr/bin/env node
// Claude Code PostToolUse hook: records the RESULT of Kintone MCP writes and production calls in the audit log.
// Always silent and exit 0: auditing must never block or alter a tool call. No secrets, no record data (see audit-log.mjs).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readText = (file) => { try { return readFileSync(file, "utf8"); } catch { return null; } };
const readJson = (file) => { const text = readText(file); try { return text === null ? null : JSON.parse(text); } catch { return null; } };
const lib = (relative) => import(pathToFileURL(path.join(root, relative)).href);

async function main() {
  let event;
  try { event = JSON.parse(readFileSync(0, "utf8")); } catch { return; }
  const match = /^mcp__(.+?)__(.+)$/u.exec(String(event?.tool_name ?? ""));
  if (!match) return;
  const [, server, tool] = match;
  const isKintone = server.startsWith("kintone-");
  const isBrowser = server === "playwright" || server === "chrome-devtools";
  if (!isKintone && !isBrowser) return;
  const policy = await lib("platform/ke-kintone-mcp/scripts/lib/access-policy.mjs");
  if (isBrowser && !policy.BROWSER_NAVIGATE_TOOLS.includes(tool)) return;
  const { parseProfiles, serverNameForProfile } = await lib("platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs");
  const envText = readText(path.join(root, "platform", "ke-kintone-mcp", ".env"));
  const parsed = parseProfiles({ ...(envText === null ? {} : parseEnv(envText)), ...process.env });
  const input = event.tool_input ?? {};

  let profile;
  let origin = null;
  if (isBrowser) {
    try { origin = new URL(String(input.url)).origin; } catch { return; }
    profile = Object.values(parsed.profiles).find((item) => item.origin === origin);
  } else {
    const registry = readJson(path.join(root, ".codex", "ke-env-profiles.json"));
    const name = registry?.profiles?.find?.((item) => item?.server === server)?.name
      ?? Object.keys(parsed.profiles).find((candidate) => serverNameForProfile(candidate) === server);
    profile = name ? parsed.profiles[name] : undefined;
  }
  const production = profile?.role === "production";
  const write = isKintone && policy.isWriteTool(tool, input);
  const response = event.tool_response;
  if (isKintone && profile) {
    const cache = await lib("platform/ke-kintone-mcp/scripts/lib/app-space-cache.mjs");
    cache.recordAppSpaces(cache.appSpaceCacheFile(root, profile.name), cache.extractAppSpaces(tool, input, response));
  }
  if (!production && !write) return; // test-profile reads are not logged
  const failed = response?.isError === true || response?.is_error === true || response?.success === false;
  const info = policy.TOOL_POLICY[tool];
  let apps = [];
  try { apps = (info?.apps?.(input) ?? []).filter((id) => id !== undefined && id !== null); } catch { /* ignore */ }
  const records = input.records;
  (await lib("scripts/lib/audit-log.mjs")).appendAudit({
    phase: "post", host: "claude", channel: isBrowser ? "browser" : "mcp", tool, profile: profile?.name, role: profile?.role,
    origin: profile?.origin ?? origin, apps, decision: "allow", reason: failed ? "tool reported an error" : "executed",
    result: failed ? "error" : "ok", input, ...(Array.isArray(records) ? { recordCount: records.length } : {}),
  });
}

main().catch(() => {}).finally(() => { process.exitCode = 0; });
