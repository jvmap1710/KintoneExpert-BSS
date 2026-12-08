// Shared access policy for the Kintone MCP tools (Claude Code hook) and the REST helpers.
// Pure: no file or network access. The hook supplies lazy loaders for tickets and PROJECT.md,
// so a test-role profile never touches the disk beyond .env, the session file and the inventory.
// Deny reasons are one short actionable line (<= ~200 chars).
import { createHash } from "node:crypto";
import { findTarget } from "../../../../scripts/lib/project-targets.mjs";
import { levelAtLeast, profileFingerprint, resolveAccess } from "./env-profiles.mjs";

export const MCP_CHANGE_OPERATION = "mcp.change";
export const TICKET_DEFAULT_HOURS = 8;
export const TICKET_MAX_HOURS = 24;
// Record tools that overwrite or delete data: the production ticket must carry a records backup per App.
export const BACKUP_TOOLS = Object.freeze(["kintone-update-records", "kintone-update-statuses", "kintone-delete-records"]);
const TICKET_MAX_SPAN_MS = TICKET_MAX_HOURS * 3600 * 1000 + 5000;

const ids = (value) => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);
const appOf = (entry) => (entry !== null && typeof entry === "object" ? entry.app : entry);

// need: required level. apps/spaces: raw ids from the tool input. requireApp: a write without App id is denied.
const read = (apps = () => [], extra = {}) => ({ need: "read", apps, ...extra });
const write = (need, apps, extra = {}) => ({ need, apps, requireApp: Boolean(apps), ...extra });
const byApp = (i) => [i.app];

export const TOOL_POLICY = Object.freeze({
  "kintone-get-app": read((i) => [i.appId], { requireApp: true }),
  "kintone-get-apps": read((i) => ids(i.ids), { spaces: (i) => ids(i.spaceIds) }),
  "kintone-get-app-deploy-status": read((i) => ids(i.apps).map(appOf)),
  "kintone-get-customization": read(byApp, { requireApp: true }),
  "kintone-get-form-fields": read(byApp, { requireApp: true }),
  "kintone-get-form-layout": read(byApp, { requireApp: true }),
  "kintone-get-general-settings": read(byApp, { requireApp: true }),
  "kintone-get-process-management": read(byApp, { requireApp: true }),
  "kintone-get-record-comments": read(byApp, { requireApp: true }),
  "kintone-get-records": read(byApp, { requireApp: true }),
  "kintone-get-space": read(() => [], { spaces: (i) => [i.id], requireSpace: true }),
  "kintone-search": read(),
  "kintone-download-file": read(() => [], { special: "download" }),
  "kintone-add-form-fields": write("edit", byApp),
  "kintone-update-form-fields": write("edit", byApp),
  "kintone-update-form-layout": write("edit", byApp),
  "kintone-update-general-settings": write("edit", byApp),
  "kintone-add-records": write("edit", byApp),
  "kintone-update-records": write("edit", byApp),
  "kintone-update-statuses": write("edit", byApp),
  "kintone-add-record-comment": write("edit", byApp),
  "kintone-deploy-app": write((i) => (i.revert === true ? "edit" : "deploy"), (i) => ids(i.apps).map(appOf)),
  "kintone-delete-form-fields": write("delete", byApp),
  "kintone-delete-records": write("delete", byApp),
  "kintone-add-app": { need: "edit", apps: () => [], spaces: (i) => (i.space === undefined ? [] : [i.space]), special: "create" },
  "kintone-add-space-from-template": { need: "edit", apps: () => [], special: "create" },
  "kintone-update-space": { need: "edit", apps: () => [], spaces: (i) => [i.id], requireSpace: true },
  "kintone-delete-space": { need: "delete", apps: () => [], spaces: (i) => [i.id], requireSpace: true, special: "delete-space" },
});

export const TOOL_NAMES = Object.freeze(Object.keys(TOOL_POLICY));
const needOf = (entry, input) => (typeof entry.need === "function" ? entry.need(input) : entry.need);
export const isWriteTool = (tool, input = {}) => {
  const entry = TOOL_POLICY[tool];
  return Boolean(entry) && levelAtLeast(needOf(entry, input), "edit");
};
export const DELETE_TOOLS = Object.freeze(TOOL_NAMES.filter((name) => TOOL_POLICY[name].need === "delete"));
// `--tools write`: every write tool except the delete ones (those only when listed explicitly).
export const WRITE_TOOLS = Object.freeze(
  TOOL_NAMES.filter((name) => levelAtLeast(needOf(TOOL_POLICY[name], {}), "edit") && !DELETE_TOOLS.includes(name)),
);

// "update-form-fields" | "kintone-update-form-fields" -> canonical name; "write" -> WRITE_TOOLS.
export function expandTicketTools(rawList) {
  const out = new Set();
  for (const raw of rawList) {
    const word = String(raw).trim().toLowerCase();
    if (!word) continue;
    if (word === "write") {
      for (const name of WRITE_TOOLS) out.add(name);
      continue;
    }
    const name = word.startsWith("kintone-") ? word : `kintone-${word}`;
    if (!TOOL_POLICY[name]) throw new Error(`Unknown MCP tool "${word.slice(0, 60)}" for --tools (use a tool name or "write").`);
    if (!isWriteTool(name, { revert: false })) throw new Error(`${name} is a read tool and needs no ticket.`);
    out.add(name);
  }
  if (!out.size) throw new Error("--tools needs at least one tool name or \"write\".");
  return [...out].sort();
}

const label = (profile) => `${profile.name} (${profile.role})`;
const deny = (reason, extra = {}) => ({ allow: false, reason, ...extra });

function toId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && /^[1-9]\d{0,14}$/u.test(value.trim())) return value.trim();
  return null;
}

function collect(list) {
  const out = [];
  for (const raw of list) {
    if (raw === undefined || raw === null) continue; // absent: requireApp/requireSpace reports it
    const id = toId(raw);
    if (id === null) return { error: true, ids: [] };
    if (!out.includes(id)) out.push(id);
  }
  return { ids: out };
}

// Why no ticket covers the call: nothing / expired / wrong App or tool. Pure text, one line.
function ticketHint({ profile, project, apps, tool }) {
  const short = tool.replace(/^kintone-/u, "");
  const scope = isDeleteTool(tool) ? short : "write";
  const appPart = apps.length ? ` --app ${apps.join(",")}` : "";
  const backup = BACKUP_TOOLS.includes(tool) ? ` --records-query "<query>"` : "";
  return (
    `npm --prefix platform/ke-kintone-mcp run authorize:write -- --profile ${profile.name} --project ${project}` +
    `${appPart} --tools ${scope}${backup} --approval-reference "<lời anh>"`
  );
}
/** Production tickets with record-changing tools need a records backup; fail before the ticket exists. -> error text or null. */
export function recordsBackupProblem({ role, tools, hasBackup }) {
  if (role !== "production" || hasBackup) return null;
  const needing = tools.filter((tool) => BACKUP_TOOLS.includes(tool));
  if (!needing.length) return null;
  return `Production ticket with ${needing.map((tool) => tool.replace(/^kintone-/u, "")).join(", ")} needs a records backup. Add --records-query '<query>' (e.g. '$id <= 5'; limit/offset are not allowed) or --records-backup <file> made by records:backup.`;
}
const isDeleteTool = (tool) => DELETE_TOOLS.includes(tool);

export function ticketBaseProblem(record, { profile, project, now }) {
  if (!record || typeof record !== "object") return "invalid";
  if (record.operation !== MCP_CHANGE_OPERATION) return "other";
  if (
    record.version !== 1 || record.status !== "approved" || record.taskMode !== "approved-write" ||
    record.readOnly !== false || record.revokedAt !== null
  ) return "invalid";
  const issued = Date.parse(record.issuedAt);
  const expires = Date.parse(record.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued || expires - issued > TICKET_MAX_SPAN_MS) return "invalid";
  if (issued > now) return "invalid";
  if (expires <= now) return "expired";
  if (
    record.profile !== profile.name || record.tenantOrigin !== profile.origin ||
    record.environment !== "production" || record.project !== project
  ) return "other";
  const limits = record.limits;
  if (!limits || !Array.isArray(limits.apps) || !Array.isArray(limits.tools)) return "invalid";
  return null;
}

// First ticket covering every App and the tool, or the most useful reason why none does.
export function findCoveringTicket(records, { profile, project, apps, tool, now }) {
  let sawExpired = false;
  let missing = null;
  for (const record of records) {
    const problem = ticketBaseProblem(record, { profile, project, now });
    if (problem === "expired") sawExpired = true;
    if (problem) continue;
    const lackApp = apps.find((app) => !record.limits.apps.map(String).includes(app));
    const lackTool = !record.limits.tools.includes(tool);
    const backups = record.limits.recordsBackup ?? {};
    const lackBackup = BACKUP_TOOLS.includes(tool) ? apps.find((app) => !/^[a-f0-9]{64}$/u.test(backups[app] ?? "")) : undefined;
    if (!lackApp && !lackTool && lackBackup === undefined) return { ok: true, ticket: record };
    missing = lackApp ? `app ${lackApp}` : lackTool ? `tool ${tool.replace(/^kintone-/u, "")}` : `records backup của app ${lackBackup}`;
  }
  const hint = ticketHint({ profile, project, apps, tool });
  if (missing) return { ok: false, reason: `Ticket ${profile.name} chưa gồm ${missing}. Tạo mới: ${hint}` };
  if (sawExpired) return { ok: false, reason: `Ticket ${profile.name} hết hạn. Anh duyệt lại: ${hint}` };
  return { ok: false, reason: `${profile.name} thiếu ticket. Anh duyệt rồi chạy: ${hint}` };
}

function projectMismatch(targets, apps, profile, slug) {
  for (const app of apps) {
    const entry = findTarget(targets, { app });
    let why = null;
    if (!entry) why = "chưa có trong bảng";
    else if (entry.classification === "test") why = "ghi là test";
    else if (entry.classification !== "production") why = "ghi là unknown";
    else if (!entry.confirmedBy) why = "chưa có xác nhận của user";
    if (why) {
      return `PROJECT.md (${slug}): app ${app} ${why}, nhưng ${profile.name} là production. Sửa bảng Environment targets cho khớp (anh xác nhận) rồi thử lại.`;
    }
  }
  return null;
}

/**
 * decide(): one call per MCP tool use.
 *  profile   parsed profile (env-profiles.parseProfiles)
 *  session   { fingerprint } from .tmp/ke-mcp-session-<NAME>.json, or null when missing
 *  tool      "kintone-..." (no mcp__ prefix)   input  tool_input
 *  inventory Map(name -> {readOnlyHint}) or null
 *  loadProject() -> { slug, targets } | null   loadTickets(slug) -> record[]   (lazy, production writes only)
 *  writeCount writes already counted this session for this profile
 *  appSpaces  Map(appId -> spaceId) the Kit has seen via MCP (app-space-cache.mjs); lets Space-level access apply to those Apps
 */
export function decide({ profile, session, tool, input, inventory = null, loadProject, loadTickets, writeCount = 0, now = Date.now(), appSpaces = new Map() }) {
  const entry = TOOL_POLICY[tool];
  if (!entry) return deny(`Tool lạ "${String(tool).slice(0, 60)}" (unknown tool) bị chặn. Review policy trước: platform/ke-kintone-mcp/scripts/lib/access-policy.mjs`);
  const production = profile.role === "production";
  const body = input !== null && typeof input === "object" && !Array.isArray(input) ? input : {};
  const need = needOf(entry, body);
  const writes = levelAtLeast(need, "edit");
  const result = { need, production, write: writes, apps: [], spaces: [] };
  const blocked = (reason) => ({ ...result, allow: false, reason });

  if (need === "read" && inventory?.get(tool)?.readOnlyHint === false) {
    return blocked(`${tool} đánh dấu ghi (readOnlyHint=false) nhưng policy coi là đọc: MCP đã đổi, cần review policy.`);
  }
  if (!session?.fingerprint) {
    return blocked(`Chưa thấy phiên MCP ${profile.name} (session file). Khởi động lại phiên Claude Code (restart session) rồi thử lại.`);
  }
  if (session.fingerprint !== profileFingerprint(profile)) {
    return blocked(`Phiên MCP ${profile.name} giữ cấu hình cũ (fingerprint lệch): khởi động lại phiên Claude Code (restart session).`);
  }

  const apps = collect(entry.apps(body));
  const spaces = collect(entry.spaces ? entry.spaces(body) : []);
  if (apps.error || spaces.error) return blocked(`${tool}: app/space id không hợp lệ (invalid id).`);
  if ((entry.requireApp && apps.ids.length === 0) || (entry.requireSpace && spaces.ids.length === 0)) {
    return blocked(`${tool} thiếu app/space id (missing id): bổ sung tham số rồi gọi lại.`);
  }
  result.apps = apps.ids;
  result.spaces = spaces.ids;

  if (entry.special === "delete-space" && production) {
    return blocked(`Xóa space bị cấm trên production (${profile.name}); làm thủ công trong Kintone.`);
  }
  if (entry.special === "download" && !profile.allowDownload) {
    return blocked(`Tải file bị chặn trên ${label(profile)} (ALLOW_DOWNLOAD=false). Hỏi anh nếu thật sự cần.`);
  }

  const checks = [
    ...apps.ids.map((app) => ({ what: `app ${app}`, level: resolveAccess(profile, { app, space: appSpaces.get(app) }) })),
    ...spaces.ids.map((space) => ({ what: `space ${space}`, level: resolveAccess(profile, { space }) })),
  ];
  if (!checks.length) checks.push({ what: "môi trường", level: resolveAccess(profile, {}) });
  for (const check of checks) {
    if (!levelAtLeast(check.level, need)) {
      return blocked(`${label(profile)} chỉ có quyền ${check.level} với ${check.what}, cần ${need}. Không tự nâng quyền: hỏi anh sửa KE_ENV_${profile.name}_APPS (hoặc _SPACES: chỉ áp khi Kit đã thấy App qua MCP, tạo hoặc đọc) rồi restart session.`);
    }
  }

  if (writes && profile.maxWrites !== null && writeCount >= profile.maxWrites) {
    return blocked(`${profile.name} đã ghi ${writeCount}/${profile.maxWrites} lần (MAX_WRITES) trong phiên. Hỏi anh nâng MAX_WRITES hoặc mở phiên mới.`);
  }

  let ticketSha256 = null;
  if (writes && production) {
    const project = loadProject?.() ?? null;
    if (!project?.slug) {
      return blocked(`${label(profile)}: ghi cần project active. Chạy: node scripts/ke-project.mjs use --project <slug>`);
    }
    const mismatch = projectMismatch(project.targets, apps.ids, profile, project.slug);
    if (mismatch) return blocked(mismatch);
    const verdict = findCoveringTicket(loadTickets?.(project.slug) ?? [], {
      profile, project: project.slug, apps: apps.ids, tool, now,
    });
    if (!verdict.ok) return blocked(verdict.reason);
    ticketSha256 = createHash("sha256").update(JSON.stringify(verdict.ticket)).digest("hex");
  }
  return { ...result, allow: true, reason: "ok", ...(ticketSha256 ? { ticketSha256 } : {}) };
}

// REST helpers share the level rules. The authorization record is the production ticket there.
// app.restore stages to preview (edit); deleting fields during a restore is a separate delete-level check.
const REST_NEED = { "app.deploy": "deploy", "plugin.install": "deploy", "app.restore-delete": "delete" };
const roleOfEnvironment = (environment) => (environment === "production" ? "production" : "test");

export function decideRest({ profile, operation, environment, app = null, apps = [], appSpaces = new Map() }) {
  if (!profile) return { allow: true, reason: "legacy" };
  if (roleOfEnvironment(environment) !== profile.role) {
    return deny(`Môi trường ${String(environment).slice(0, 20)} không khớp profile ${label(profile)}: dùng đúng --profile/--environment.`);
  }
  const need = REST_NEED[operation] ?? "edit";
  const targets = [...(app === null || app === undefined ? [] : [app]), ...apps].map(String);
  const checks = targets.length
    ? targets.map((id) => ({ what: `app ${id}`, level: resolveAccess(profile, { app: id, space: appSpaces.get(id) }) }))
    : [{ what: "môi trường", level: resolveAccess(profile, {}) }];
  for (const check of checks) {
    if (!levelAtLeast(check.level, need)) {
      return deny(`${label(profile)} chỉ có quyền ${check.level} với ${check.what}, cần ${need} cho ${operation}. Hỏi anh nếu cần nâng quyền.`);
    }
  }
  return { allow: true, reason: "ok" };
}

// Browser: App settings pages (/k/admin/...) on production need edit on that App.
export function decideBrowserUrl({ profiles, url }) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    return deny("URL không hợp lệ (invalid URL): trình duyệt chỉ mở origin Kintone đã khai báo.");
  }
  if (parsed.protocol === "about:") {
    return String(url) === "about:blank" ? { allow: true, reason: "ok" } : deny("Chỉ cho phép about:blank.");
  }
  const owner = profiles.find((profile) => profile.origin === parsed.origin);
  const allowed = profiles.some((profile) => profile.origin === parsed.origin || profile.allowedOrigins.includes(parsed.origin));
  if (!allowed) {
    return deny(`Origin ${parsed.origin.slice(0, 80)} ngoài danh sách cho phép (not allowed). Thêm vào KE_ENV_<TÊN>_ALLOWED_ORIGINS nếu anh đồng ý.`);
  }
  if (owner?.role === "production" && /^\/k\/(guest\/\d+\/)?admin(\/|$)/u.test(parsed.pathname)) {
    const app = toId(parsed.searchParams.get("app"));
    const level = resolveAccess(owner, { app });
    if (!levelAtLeast(level, "edit")) {
      return deny(`${label(owner)}: trang cài đặt app ${app ?? "(không rõ app)"} cần quyền edit, hiện ${level}. Hỏi anh nếu cần nâng quyền.`);
    }
  }
  return { allow: true, reason: "ok" };
}

export const BROWSER_NAVIGATE_TOOLS = Object.freeze(["browser_navigate", "navigate_page", "new_page"]);
