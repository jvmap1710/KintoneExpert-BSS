#!/usr/bin/env node
// Claude Code PreToolUse hook: access guard for Kintone MCP + browser tools.
// Contract: stdin {tool_name, tool_input, session_id}. Deny = stdout JSON
// {hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason}} + exit 0.
// Allow = no output, exit 0 (normal permission flow continues). No network, no spawning; modules load lazily
// inside try so a broken install fails closed for Kintone/navigation tools.
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readText = (file) => {
  try { return readFileSync(file, "utf8"); } catch { return null; }
};
const readJson = (file) => {
  const text = readText(file);
  if (text === null) return null;
  try { return JSON.parse(text); } catch { return null; }
};
const out = (reason) => {
  process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `KE guard: ${reason}` } })}\n`);
};
const lib = (relative) => import(pathToFileURL(path.join(root, relative)).href);

async function main() {
  let event;
  try { event = JSON.parse(readFileSync(0, "utf8")); } catch { return out("hook nhận JSON hỏng (malformed input), chặn để an toàn."); }
  const toolName = String(event?.tool_name ?? "");
  const match = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  if (!match) return undefined;
  const [, server, tool] = match;
  const isKintone = server === "kintone" || server.startsWith("kintone-");
  const isBrowser = server === "playwright" || server === "chrome-devtools";
  if (!isKintone && !isBrowser) return undefined;
  let policy;
  if (isBrowser) {
    policy = await lib("platform/ke-kintone-mcp/scripts/lib/access-policy.mjs");
    if (!policy.BROWSER_NAVIGATE_TOOLS.includes(tool)) return undefined;
  }

  const { parseProfiles, profileFingerprint, serverNameForProfile } = await lib("platform/ke-kintone-mcp/scripts/lib/env-profiles.mjs");
  policy ??= await lib("platform/ke-kintone-mcp/scripts/lib/access-policy.mjs");
  const envText = readText(path.join(root, "platform", "ke-kintone-mcp", ".env"));
  // Same overlay as start-mcp.mjs, so the fingerprint matches what the MCP server computed.
  const parsed = parseProfiles({ ...(envText === null ? {} : parseEnv(envText)), ...process.env });
  // Audit: every production call and every deny/write; plain reads on test profiles are skipped to stay light.
  const finish = async (verdict, profile, extra = {}) => {
    if (profile?.role === "production" || !verdict.allow || verdict.write) {
      try {
        const records = event.tool_input?.records;
        (await lib("scripts/lib/audit-log.mjs")).appendAudit({
          phase: "pre", host: "claude", channel: isBrowser ? "browser" : "mcp", tool, profile: profile?.name, role: profile?.role, origin: profile?.origin,
          apps: verdict.apps, decision: verdict.allow ? "allow" : "deny", reason: verdict.reason, ticketSha256: verdict.ticketSha256,
          input: event.tool_input, ...(Array.isArray(records) ? { recordCount: records.length } : {}), ...extra,
        });
      } catch { /* audit is best effort */ }
    }
    if (!verdict.allow) out(verdict.reason);
  };

  if (isBrowser) {
    if (parsed.mode === "legacy") return undefined;
    const url = event.tool_input?.url;
    if (url === undefined || url === null || url === "") return undefined;
    let origin = null;
    try { origin = new URL(String(url)).origin; } catch { /* decideBrowserUrl denies it */ }
    const owner = Object.values(parsed.profiles).find((item) => item.origin === origin);
    return finish(policy.decideBrowserUrl({ profiles: Object.values(parsed.profiles), url }), owner, { origin });
  }

  if (server === "kintone") {
    if (parsed.mode === "legacy") return undefined; // beta.2 behaviour
    return finish({ allow: false, reason: "server `kintone` cũ nhưng .env dùng profile: chạy `node scripts/env-sync.mjs` rồi restart session." }, undefined);
  }
  const registry = readJson(path.join(root, ".codex", "ke-env-profiles.json"));
  const listed = registry?.profiles?.find?.((item) => item?.server === server)?.name;
  const name = listed ?? Object.keys(parsed.profiles).find((candidate) => serverNameForProfile(candidate) === server);
  const profile = name ? parsed.profiles[name] : undefined;
  if (!profile || serverNameForProfile(profile.name) !== server) {
    return finish({ allow: false, reason: `server "${server.slice(0, 40)}" không có profile trong .env (unknown server). Chạy: node scripts/env-sync.mjs` }, undefined);
  }

  const inventoryList = readJson(path.join(root, "platform", "ke-kintone-mcp", "tool-inventory.json"));
  const inventory = Array.isArray(inventoryList) ? new Map(inventoryList.map((item) => [item.name, item])) : null;
  const session = readJson(path.join(root, ".tmp", `ke-mcp-session-${profile.name}.json`));
  const sessionId = String(event.session_id ?? "").replace(/[^A-Za-z0-9_-]/gu, "").slice(0, 80) || "unknown";
  const counterFile = path.join(root, ".tmp", `ke-write-count-${sessionId}.json`);
  const counts = profile.maxWrites === null ? {} : readJson(counterFile)?.counts ?? {};
  const { parseEnvironmentTargets } = await lib("scripts/lib/project-targets.mjs");
  const { appSpaceCacheFile, readAppSpaces } = await lib("platform/ke-kintone-mcp/scripts/lib/app-space-cache.mjs");
  const verdict = policy.decide({
    profile, session, tool, input: event.tool_input, inventory,
    appSpaces: readAppSpaces(appSpaceCacheFile(root, profile.name)),
    writeCount: Number(counts[profile.name]) || 0,
    loadProject: () => {
      const slug = readJson(path.join(root, ".codex", "ke-active-project.json"))?.activeProject;
      if (typeof slug !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(slug)) return null;
      const text = readText(path.join(root, "projects", slug, "PROJECT.md"));
      if (text === null) return null;
      return { slug, targets: parseEnvironmentTargets(text) };
    },
    loadTickets: (slug) => {
      const dir = path.join(root, "projects", slug, "private", "authorization");
      let names;
      try { names = readdirSync(dir, { withFileTypes: true }).filter((item) => item.isFile() && item.name.endsWith(".json")).map((item) => item.name); } catch { return []; }
      return names.map((file) => readJson(path.join(dir, file))).filter(Boolean);
    },
  });
  if (verdict.allow && verdict.write && profile.maxWrites !== null) {
    try {
      mkdirSync(path.dirname(counterFile), { recursive: true });
      writeFileSync(counterFile, `${JSON.stringify({ counts: { ...counts, [profile.name]: (Number(counts[profile.name]) || 0) + 1 } })}\n`, "utf8");
    } catch { /* cap is best effort */ }
  }
  return finish(verdict, profile);
}

main().catch((error) => {
  // Any internal error on a guarded tool means deny (fail closed).
  const reason = `lỗi nội bộ (internal error: ${String(error?.message ?? error).slice(0, 80)}), chặn để an toàn.`;
  out(reason);
  return lib("scripts/lib/audit-log.mjs").then((audit) => audit.appendAudit({ phase: "pre", host: "claude", tool: "(internal error)", decision: "deny", reason })).catch(() => {});
}).finally(() => { process.exitCode = 0; });
