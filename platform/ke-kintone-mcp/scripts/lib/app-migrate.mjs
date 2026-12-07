// Migrate plan (WP6): turn a dev App snapshot into a desired state for a production App by mapping App ids and user/group/org codes.
// Pure + local files only (no network, no ticket). Output has the snapshot format, so app:restore / authorize:write accept it.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { SYSTEM_FIELD_TYPES } from "./app-state-apply.mjs";
import { diffAreas, diffSummary, loadSnapshot, timestampForDir, writeSnapshotDir } from "./app-snapshot.mjs";

const ENTITY_KIND = { USER: "users", GROUP: "groups", ORGANIZATION: "orgs" };
// Built-in groups exist in every tenant: kept as they are. (Unverified list, confirm in the live drill.)
const BUILTIN_GROUPS = new Set(["everyone", "Administrators"]);
// Areas copied untouched: they hold field codes (GROUP layout elements), view/report definitions or are not restorable references.
const COPY_ONLY = new Set(["layout.json", "views.json", "reports.json", "customization.json", "plugins.json", "general-settings.json"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isSystemField = (code, property) => SYSTEM_FIELD_TYPES.includes(property?.type) || /^__/u.test(code);

/** Validate the mapping file content. -> { apps, users, groups, orgs } (plain string maps). */
export function normalizeMap(raw) {
  if (!isObject(raw)) throw new Error("Mapping file must be a JSON object { apps, users, groups, orgs }.");
  const out = {};
  for (const key of ["apps", "users", "groups", "orgs"]) {
    const part = raw[key] ?? {};
    if (!isObject(part) || !Object.values(part).every((value) => typeof value === "string" && value.trim())) throw new Error(`Mapping "${key}" must be an object of non-empty strings.`);
    out[key] = part;
  }
  if (!Object.values(out.apps).every((id) => /^[1-9]\d*$/u.test(id))) throw new Error('Mapping "apps" values must be App ids (positive integers).');
  return out;
}

/**
 * Pure. source = loadSnapshot() result of the dev App; target = optional loadSnapshot() of the latest prod snapshot (for risks).
 * -> { desired: {file: data}, blocks:[{kind, area, ...}], risks:[string], counts }
 */
export function buildMigration({ source, map, targetApp, target = null }) {
  const m = normalizeMap(map);
  const sourceApp = String(source.manifest.app);
  const blocks = [];
  const seen = new Set();
  const counts = { apps: 0, users: 0, groups: 0, orgs: 0 };
  const block = (item) => {
    const key = JSON.stringify(item);
    if (!seen.has(key)) { seen.add(key); blocks.push(item); }
  };

  const mapApp = (value, area, where) => {
    const id = String(value ?? "");
    if (!id) return value;
    if (id === sourceApp) { counts.apps += 1; return String(targetApp); }
    if (m.apps[id]) { counts.apps += 1; return m.apps[id]; }
    block({ kind: "app", area, app: id, where });
    return value;
  };
  const mapEntity = (entity, area) => {
    const kind = ENTITY_KIND[entity.type];
    if (!kind || typeof entity.code !== "string" || !entity.code) return entity;
    if (entity.type === "GROUP" && BUILTIN_GROUPS.has(entity.code)) return entity;
    const to = m[kind][entity.code];
    if (!to) { block({ kind: entity.type, area, code: entity.code }); return entity; }
    counts[kind] += 1;
    return { ...entity, code: to };
  };

  // entities=false: only App references are mapped (form fields: field codes/types look like entities).
  const walk = (value, area, entities, key = "") => {
    if (Array.isArray(value)) return value.map((item) => walk(item, area, entities, key));
    if (!isObject(value)) return value;
    const next = {};
    for (const [name, item] of Object.entries(value)) {
      if ((name === "relatedApp" || name === "destApp") && isObject(item)) {
        if (!item.app && item.code) { block({ kind: "app-by-code", area, code: item.code, where: name }); next[name] = item; }
        else next[name] = { ...item, ...(item.app ? { app: mapApp(item.app, area, name) } : {}) };
      } else {
        next[name] = walk(item, area, entities || name === "defaultValue" || name === "entities", name);
      }
    }
    return entities ? mapEntity(next, area) : next;
  };

  const desired = {};
  for (const [file, data] of Object.entries(source.data)) {
    if (file === "app.json") continue; // live-only metadata, not part of desired state
    desired[file] = COPY_ONLY.has(file) ? structuredClone(data) : walk(data, file, file !== "form-fields.json");
  }

  const risks = [];
  const unreadable = (source.manifest.unreadable ?? []).map((item) => item.area);
  if (unreadable.length) risks.push(`areas unreadable in the dev snapshot are not migrated: ${unreadable.join(", ")}.`);
  if (desired["plugins.json"]?.plugins?.length) risks.push("plug-ins are never applied by restore: install/configure them in the production App manually.");
  if (desired["general-settings.json"]?.icon?.type === "FILE") risks.push("App icon is an uploaded file: set it manually.");
  const want = desired["form-fields.json"]?.properties ?? {};
  const have = target?.data?.["form-fields.json"]?.properties;
  if (have) {
    for (const [code, property] of Object.entries(have)) {
      if (isSystemField(code, property)) continue;
      if (!(code in want)) risks.push(`field ${code} exists in production but not in the plan: restore would DELETE it (data loss, needs --allow-field-delete).`);
      else if (want[code].type !== property.type) risks.push(`field ${code}: type ${property.type} -> ${want[code].type}: blocked by restore (type change = delete + add, data loss).`);
    }
  }
  return { desired, blocks, risks, counts };
}

const blockLine = (item) => {
  if (item.kind === "app") return `App ${item.app} (${item.where}) is not in map.apps  [${item.area}]`;
  if (item.kind === "app-by-code") return `related App referenced by code "${item.code}" cannot be mapped  [${item.area}]`;
  return `${item.kind} "${item.code}" is not in the mapping  [${item.area}]`;
};

async function latestSnapshotDir(root) {
  let names;
  try { names = (await readdir(root, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort(); } catch { return null; }
  for (const name of names.reverse()) {
    try { await readFile(path.join(root, name, "manifest.json")); return path.join(root, name); } catch { /* not a snapshot */ }
  }
  return null;
}

/** privateDir from a path like <...>/projects/<slug>/private/snapshots/... */
export function privateDirOf(file) {
  const parts = path.resolve(file).split(path.sep);
  const index = parts.lastIndexOf("private");
  if (index < 2 || parts[index - 2] !== "projects") throw new Error("--from must be under projects/<slug>/private/ (or pass --project).");
  return parts.slice(0, index + 1).join(path.sep);
}

/**
 * The whole command, local only. -> { code: 0|1, lines:[string], dir?: string }
 * code 1 = blocked (nothing written); throws on bad input.
 */
export async function runMigratePlan({ from, toProfile, toApp, mapFile, privateDir, now = new Date() }) {
  if (!/^[A-Z][A-Z0-9_]{0,19}$/u.test(toProfile ?? "")) throw new Error("--to-profile must be a profile name such as PROD.");
  if (!/^[1-9]\d*$/u.test(toApp ?? "")) throw new Error("--to-app must be one positive App id.");
  const source = await loadSnapshot(path.resolve(from));
  let map;
  try { map = JSON.parse(await readFile(path.resolve(mapFile), "utf8")); } catch (error) { throw new Error(`Cannot read mapping file: ${error.message}`); }
  const targetDir = await latestSnapshotDir(path.join(privateDir, "snapshots", toProfile, toApp));
  const target = targetDir ? await loadSnapshot(targetDir) : null;
  const { desired, blocks, risks, counts } = buildMigration({ source, map, targetApp: toApp, target });
  const head = `migrate-plan: dev app ${source.manifest.app} (${source.manifest.profile ?? "legacy"} rev ${source.manifest.revision}) -> ${toProfile} app ${toApp}`;
  if (blocks.length) {
    return { code: 1, lines: [head, `BLOCKED: ${blocks.length} unmapped reference(s). Nothing was written. Add them to the mapping file and rerun:`, ...blocks.map((item) => `  - ${blockLine(item)}`)] };
  }
  const dir = path.join(privateDir, "migrations", toProfile, toApp, timestampForDir(now));
  const written = await writeSnapshotDir({
    dir, data: desired, customizationFiles: source.customizationFiles,
    manifest: {
      app: toApp, profile: toProfile, role: null, origin: null, revision: source.manifest.revision, source: "migrate",
      takenAt: new Date(now).toISOString(), unreadable: source.manifest.unreadable ?? [], skipped: [],
      from: { profile: source.manifest.profile ?? null, app: String(source.manifest.app), revision: source.manifest.revision, manifestSha256: source.manifestSha256 },
    },
  });
  let diffText;
  if (target) {
    const { "app.json": _live, ...targetData } = target.data;
    diffText = diffSummary(diffAreas(targetData, desired), `changes to apply vs latest ${toProfile} app ${toApp} snapshot (rev ${target.manifest.revision})`);
  } else {
    diffText = `no target snapshot under snapshots/${toProfile}/${toApp}/: run app:snapshot on the production App first (recommended before any restore).`;
  }
  const mapped = `apps ${counts.apps}, users ${counts.users}, groups ${counts.groups}, orgs ${counts.orgs}`;
  const riskLines = risks.length ? risks.map((risk) => `- ${risk}`) : ["- none detected from local files"];
  const report = [
    `# Migrate plan: app ${source.manifest.app} -> ${toProfile} app ${toApp}`, "",
    `- Source: ${source.manifest.profile ?? "legacy"} snapshot rev ${source.manifest.revision} (manifest sha256 ${source.manifestSha256})`,
    `- Desired state: ${path.basename(dir)} (source "migrate"), nothing applied yet`,
    `- Mapping applied: ${mapped}`, "", "## Diff", "", diffText, "", "## Risks", "", ...riskLines, "",
    "## Next", "", "Review with the user, then: authorize:write --operation app.restore --snapshot <this dir>, app:restore --snapshot <this dir> (preview), app:diff --to preview, separate app.deploy ticket.", "",
  ].join("\n");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "migrate-plan.md"), report, "utf8");
  return { code: 0, dir, lines: [head, `mapped: ${mapped}`, diffText, ...(risks.length ? ["RISKS:", ...riskLines] : []), `desired state + migrate-plan.md -> ${dir}`], written };
}
