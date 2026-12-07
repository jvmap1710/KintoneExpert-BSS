// App snapshot (GET only), diff and record backup. Pure helpers take a REST client; no authorization needed.
// Output lives under projects/<p>/private/{snapshots,backups}/ and holds App settings / record data: never commit.
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

/** A path the user typed: relative to the current dir, or (when npm --prefix moved the cwd) to the dir npm was run from. */
export function userPath(value) {
  const here = path.resolve(value);
  if (path.isAbsolute(value) || existsSync(here) || !process.env.INIT_CWD) return here;
  const fromInit = path.resolve(process.env.INIT_CWD, value);
  return existsSync(fromInit) ? fromInit : here;
}

export const SNAPSHOT_CONCURRENCY = 4;
export const MAX_BACKUP_RECORDS = 10_000;
export const sha = (value) => createHash("sha256").update(value).digest("hex");
const isAppId = (value) => /^[1-9]\d*$/u.test(String(value ?? ""));

// [area, file, path after /k/v1 (lang=true adds lang=default), appParam]. Preview mode prefixes /preview.
const AREAS = [
  ["app", "app.json", "/app.json", "id", { liveOnly: true }],
  ["settings", "general-settings.json", "/app/settings.json", "app"],
  ["form-fields", "form-fields.json", "/app/form/fields.json", "app"],
  ["layout", "layout.json", "/app/form/layout.json", "app"],
  ["views", "views.json", "/app/views.json", "app", { lang: true }],
  ["reports", "reports.json", "/app/reports.json", "app", { lang: true }],
  ["process", "process-management.json", "/app/status.json", "app"],
  ["customize", "customization.json", "/app/customize.json", "app"],
  ["app-acl", "app-acl.json", "/app/acl.json", "app"],
  ["field-acl", "field-acl.json", "/field/acl.json", "app"],
  ["record-acl", "record-acl.json", "/record/acl.json", "app"],
  ["plugins", "plugins.json", "/app/plugins.json", "app"],
  ["notifications-general", "notifications-general.json", "/app/notifications/general.json", "app"],
  ["notifications-per-record", "notifications-per-record.json", "/app/notifications/perRecord.json", "app"],
  ["notifications-reminder", "notifications-reminder.json", "/app/notifications/reminder.json", "app", { lang: true }],
  ["actions", "actions.json", "/app/actions.json", "app"],
];
export const SNAPSHOT_AREAS = Object.freeze(AREAS.map(([area, file]) => ({ area, file })));
/** Route (after /k/v1, no query) and whether it takes lang=default, for one snapshot file name. Used by the restore engine. */
export function areaRoute(file) {
  const entry = AREAS.find((item) => item[1] === file);
  return entry ? { area: entry[0], route: entry[2], lang: Boolean(entry[4]?.lang), liveOnly: Boolean(entry[4]?.liveOnly) } : null;
}
export const CUSTOMIZATION_FILES_INDEX = "customization-files.json";
const FILE_PATH = /^files\/[a-f0-9]{64}\.(?:js|css)$/u;

async function pool(items, limit, worker) {
  const out = new Array(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return out;
}

/** Read every area of one App. -> { data: {file: object}, unreadable: [{area,status}] } (never throws on per-area HTTP errors). */
export async function readAppAreas({ client, app, preview = false }) {
  if (!isAppId(app)) throw new Error("App ID must be a positive integer.");
  const list = AREAS.filter((entry) => !(preview && entry[4]?.liveOnly));
  const results = await pool(list, SNAPSHOT_CONCURRENCY, async ([area, file, route, param, opts]) => {
    const query = `${param}=${app}${opts?.lang ? "&lang=default" : ""}`;
    const url = `/k/v1${preview ? "/preview" : ""}${route}?${query}`;
    try {
      return { area, file, data: await client.request(url) };
    } catch (error) {
      const status = typeof error?.status === "number" ? error.status : null;
      if (status === null && !/^E/u.test(String(error?.code ?? ""))) throw error;
      return { area, file, unreadable: { area, status: status ?? String(error.code) } };
    }
  });
  const data = {};
  const unreadable = [];
  for (const item of results) {
    if (item.unreadable) unreadable.push(item.unreadable);
    else data[item.file] = item.data;
  }
  return { data, unreadable, areaCount: list.length };
}

/** FILE entries of customization.json (desktop/mobile x js/css), de-duplicated by fileKey. -> [{fileKey, name, contentType, size, ext}] */
export function customizationFileEntries(customization) {
  const seen = new Map();
  for (const target of ["desktop", "mobile"]) {
    for (const ext of ["js", "css"]) {
      for (const entry of customization?.[target]?.[ext] ?? []) {
        const file = entry?.type === "FILE" ? entry.file : null;
        if (!file?.fileKey || seen.has(file.fileKey)) continue;
        seen.set(file.fileKey, { fileKey: file.fileKey, name: file.name ?? "", contentType: file.contentType ?? "", size: file.size ?? null, ext });
      }
    }
  }
  return [...seen.values()];
}

/** Download every customization FILE body (GET file.json, <= 4 parallel). A failed download is listed, never thrown. */
export async function downloadCustomizationFiles({ client, customization }) {
  const entries = customizationFileEntries(customization);
  const results = await pool(entries, SNAPSHOT_CONCURRENCY, async (entry) => {
    try {
      const bytes = await client.request(`/k/v1/file.json?fileKey=${encodeURIComponent(entry.fileKey)}`, { binary: true });
      return { entry, bytes };
    } catch (error) {
      const status = typeof error?.status === "number" ? error.status : null;
      if (status === null && !/^E/u.test(String(error?.code ?? ""))) throw error;
      return { entry, unreadable: { area: `customization-file:${entry.name || entry.fileKey}`, status: status ?? String(error.code) } };
    }
  });
  return {
    bodies: results.filter((item) => item.bytes).map(({ entry, bytes }) => ({ ...entry, bytes, sha256: sha(bytes) })),
    unreadable: results.filter((item) => item.unreadable).map((item) => item.unreadable),
  };
}

const pad = (n) => String(n).padStart(2, "0");
export function timestampForDir(now = new Date()) {
  const d = new Date(now);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function revisionOf(data) {
  for (const file of ["general-settings.json", "form-fields.json", "views.json", "layout.json"]) {
    const revision = data[file]?.revision;
    if (revision !== undefined && revision !== null) return String(revision);
  }
  return "unknown";
}

/**
 * Snapshot one App into <appRoot>/<ts>-rev<N>/ with one file per area plus manifest.json.
 * appRoot = projects/<p>/private/snapshots/<PROFILE|legacy>/<app>. Returns the summary (no data).
 */
export async function takeSnapshot({ client, app, preview = false, profile = null, role = null, origin = null, appRoot, now = new Date() }) {
  const read = await readAppAreas({ client, app, preview });
  const revision = revisionOf(read.data);
  let dir = path.join(appRoot, `${timestampForDir(now)}-rev${revision}`);
  for (let n = 2; ; n += 1) {
    try { await mkdir(dir, { recursive: false }); break; } catch (error) {
      if (error.code === "ENOENT") { await mkdir(path.dirname(dir), { recursive: true }); continue; }
      if (error.code !== "EEXIST") throw error;
      dir = path.join(appRoot, `${timestampForDir(now)}-rev${revision}-${n}`);
    }
  }
  const files = {};
  for (const [file, data] of Object.entries(read.data).sort(([a], [b]) => a.localeCompare(b))) {
    const text = `${JSON.stringify(data, null, 2)}\n`;
    await writeFile(path.join(dir, file), text, "utf8");
    files[file] = sha(text);
  }
  // Customization JS/CSS bodies: files/<sha256>.<ext> + customization-files.json index (all hashed in the manifest).
  const downloaded = await downloadCustomizationFiles({ client, customization: read.data["customization.json"] });
  const unreadable = [...read.unreadable, ...downloaded.unreadable];
  if (downloaded.bodies.length) {
    await mkdir(path.join(dir, "files"), { recursive: true });
    const index = [];
    for (const body of downloaded.bodies) {
      const relative = `files/${body.sha256}.${body.ext}`;
      await writeFile(path.join(dir, relative), body.bytes);
      files[relative] = body.sha256;
      index.push({ fileKey: body.fileKey, name: body.name, contentType: body.contentType, size: body.size ?? body.bytes.length, sha256: body.sha256, path: relative });
    }
    const indexText = `${JSON.stringify(index, null, 2)}\n`;
    await writeFile(path.join(dir, CUSTOMIZATION_FILES_INDEX), indexText, "utf8");
    files[CUSTOMIZATION_FILES_INDEX] = sha(indexText);
  }
  const manifest = {
    app: String(app), profile, role, origin, revision, source: preview ? "preview" : "live",
    takenAt: new Date(now).toISOString(), files, unreadable, skipped: [],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(path.join(dir, "manifest.json"), manifestText, "utf8");
  return {
    app: String(app), dir, revision, manifestSha256: sha(manifestText),
    ok: Object.keys(read.data).length, total: read.areaCount, unreadable,
  };
}

/**
 * Write area data (+ optional customization file bodies from loadSnapshot) as a snapshot-format directory with a hashed manifest.
 * Used by app:migrate-plan so app:restore / authorize:write read it like a snapshot. -> { dir, manifest, manifestSha256 }
 */
export async function writeSnapshotDir({ dir, data, customizationFiles = [], manifest }) {
  await mkdir(dir, { recursive: true });
  const files = {};
  for (const [file, value] of Object.entries(data).sort(([a], [b]) => a.localeCompare(b))) {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await writeFile(path.join(dir, file), text, "utf8");
    files[file] = sha(text);
  }
  if (customizationFiles.length) {
    await mkdir(path.join(dir, "files"), { recursive: true });
    for (const body of customizationFiles) {
      await writeFile(path.join(dir, body.path), body.bytes);
      files[body.path] = sha(body.bytes);
    }
    const indexText = `${JSON.stringify(customizationFiles.map(({ bytes: _bytes, ...item }) => item), null, 2)}\n`;
    await writeFile(path.join(dir, CUSTOMIZATION_FILES_INDEX), indexText, "utf8");
    files[CUSTOMIZATION_FILES_INDEX] = sha(indexText);
  }
  const full = { ...manifest, files };
  const manifestText = `${JSON.stringify(full, null, 2)}\n`;
  await writeFile(path.join(dir, "manifest.json"), manifestText, "utf8");
  return { dir, manifest: full, manifestSha256: sha(manifestText) };
}

export function snapshotLine(result, relativeTo) {
  const dir = relativeTo ? path.relative(relativeTo, result.dir).split(path.sep).join("/") : result.dir;
  const bad = result.unreadable.length ? `, unreadable: ${result.unreadable.map((item) => `${item.area}(${item.status})`).join(" ")}` : "";
  return `snapshot app ${result.app} rev ${result.revision}: ${result.ok}/${result.total} areas ok${bad} -> ${dir}`;
}

/** Load a snapshot dir and verify every file hash against manifest.json (tampered or missing -> throw). */
export async function loadSnapshot(dir) {
  let manifestText;
  try { manifestText = await readFile(path.join(dir, "manifest.json"), "utf8"); } catch { throw new Error(`${path.basename(dir)}: no manifest.json (not a snapshot directory).`); }
  const manifest = JSON.parse(manifestText);
  const data = {};
  const bodies = new Map();
  for (const [file, expected] of Object.entries(manifest.files ?? {})) {
    const isBody = file.includes("/");
    if (isBody && !FILE_PATH.test(file)) throw new Error(`Snapshot file ${file} has an unexpected path.`);
    let content;
    try { content = await readFile(path.join(dir, ...(isBody ? file.split("/") : [path.basename(file)])), isBody ? undefined : "utf8"); } catch { throw new Error(`Snapshot file ${file} is missing.`); }
    if (sha(content) !== expected) throw new Error(`Snapshot file ${file} does not match its manifest hash (changed after the snapshot).`);
    if (isBody) bodies.set(file, content);
    else data[file] = JSON.parse(content);
  }
  // The index is not an App area: keep it out of `data` (diff/restore compare areas only) and attach the bodies.
  const index = data[CUSTOMIZATION_FILES_INDEX] ?? [];
  delete data[CUSTOMIZATION_FILES_INDEX];
  const customizationFiles = index.map((item) => {
    const bytes = bodies.get(item.path);
    if (!bytes) throw new Error(`Snapshot file ${item.path} is listed in the index but missing from the manifest.`);
    return { ...item, bytes };
  });
  return { manifest, data, customizationFiles, manifestSha256: sha(manifestText) };
}

const KEYED = { "form-fields.json": "properties", "views.json": "views", "reports.json": "reports" };
// fileKey of uploaded files (customization and FILE icons) differs between live and preview reads; it is not a real change.
export const dropFileKeys = (value) => {
  if (Array.isArray(value)) return value.map(dropFileKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "fileKey").map(([key, item]) => [key, dropFileKeys(item)]));
};
/** Kintone does not keep the order of lookup fieldMappings: sort them by field (also inside SUBTABLE) before comparing. */
export function sortLookupMappings(properties) {
  const result = {};
  for (const [code, property] of Object.entries(properties ?? {})) {
    let next = property;
    if (Array.isArray(property?.lookup?.fieldMappings)) {
      next = { ...next, lookup: { ...property.lookup, fieldMappings: [...property.lookup.fieldMappings].sort((a, b) => String(a?.field).localeCompare(String(b?.field))) } };
    }
    if (property?.fields && typeof property.fields === "object") next = { ...next, fields: sortLookupMappings(property.fields) };
    result[code] = next;
  }
  return result;
}
const strip = (value, file) => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { revision: _revision, ...rest } = value;
  if (file === "form-fields.json" && rest.properties) return { ...rest, properties: sortLookupMappings(rest.properties) };
  // View/report ids are assigned by Kintone per App and change on every PUT: entries are keyed by name, so ids are not a change.
  if ((file === "views.json" || file === "reports.json") && rest[KEYED[file]]) {
    return { ...rest, [KEYED[file]]: Object.fromEntries(Object.entries(rest[KEYED[file]]).map(([name, { id: _id, ...item }]) => [name, item])) };
  }
  // Every deploy stamps modifiedAt/modifier on app.json: not a setting change.
  if (file === "app.json") { const { modifiedAt: _at, modifier: _by, ...app } = rest; return app; }
  return file === "customization.json" || file === "general-settings.json" ? dropFileKeys(rest) : rest;
};
const MAX_CHANGED_KEYS = 10;

/** Fresh in-memory read of one App for app:diff --to live|preview. -> area data. */
export async function readDiffTarget({ client, app, target }) {
  if (target !== "live" && target !== "preview") throw new Error("--to must be live, preview or a snapshot directory.");
  return (await readAppAreas({ client, app, preview: target === "preview" })).data;
}

/** Per-area diff of two sets of area data. -> { areas: {file: {added,removed,changed}|{changed:bool}}, skipped:[file] } */
export function diffAreas(from, to) {
  const areas = {};
  const skipped = [];
  for (const file of new Set([...Object.keys(from), ...Object.keys(to)])) {
    // app.json is read from live only (no preview API, not in migrate dirs): nothing to report when one side lacks it.
    if (!(file in from) || !(file in to)) { if (file !== "app.json") skipped.push(file); continue; }
    const a = strip(from[file], file);
    const b = strip(to[file], file);
    const key = KEYED[file];
    if (key) {
      const left = a?.[key] ?? {};
      const right = b?.[key] ?? {};
      const added = Object.keys(right).filter((name) => !(name in left));
      const removed = Object.keys(left).filter((name) => !(name in right));
      const changed = Object.keys(right).filter((name) => name in left && !isDeepStrictEqual(left[name], right[name]));
      const otherEqual = isDeepStrictEqual({ ...a, [key]: null }, { ...b, [key]: null });
      areas[file] = { added, removed, changed, ...(otherEqual ? {} : { otherChanged: true }) };
    } else {
      const changed = !isDeepStrictEqual(a, b);
      const isObject = (item) => item !== null && typeof item === "object" && !Array.isArray(item);
      const keys = changed && isObject(a) && isObject(b)
        ? [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((name) => !isDeepStrictEqual(a[name], b[name]))
        : [];
      areas[file] = { changed, ...(keys.length ? { changedKeys: keys.slice(0, MAX_CHANGED_KEYS) } : {}) };
    }
  }
  return { areas, skipped };
}

export function diffSummary(diff, label) {
  const lines = [];
  let changedAreas = 0;
  for (const [file, item] of Object.entries(diff.areas)) {
    const name = file.replace(/\.json$/u, "");
    if (Array.isArray(item.added)) {
      if (!item.added.length && !item.removed.length && !item.changed.length && !item.otherChanged) continue;
      changedAreas += 1;
      const names = (list) => (list.length ? ` (${list.slice(0, 5).join(", ")}${list.length > 5 ? ", ..." : ""})` : "");
      lines.push(`  ${name}: +${item.added.length}${names(item.added)} -${item.removed.length}${names(item.removed)} ~${item.changed.length}${names(item.changed)}${item.otherChanged ? " other settings changed" : ""}`);
    } else if (item.changed) {
      changedAreas += 1;
      lines.push(`  ${name}: changed${item.changedKeys?.length ? ` (${item.changedKeys.join(", ")})` : ""}`);
    }
  }
  const skipped = diff.skipped.length ? `; not compared (unreadable on one side): ${diff.skipped.map((f) => f.replace(/\.json$/u, "")).join(", ")}` : "";
  return `${label}: ${changedAreas ? `${changedAreas} area(s) changed` : "no difference"}${skipped}${lines.length ? `\n${lines.join("\n")}` : ""}`;
}

/** Back up records matching a query (GET only). Refuses more than MAX_BACKUP_RECORDS. -> { records, count } */
export async function readRecordsForBackup({ client, app, query = "", fields = [] }) {
  if (!isAppId(app)) throw new Error("App ID must be a positive integer.");
  const base = String(query ?? "").trim();
  if (/\b(limit|offset)\b/iu.test(base)) throw new Error("--query must not contain limit/offset (the backup pages by itself). Use a filter such as '$id <= 5'.");
  const fieldQuery = fields.map((field, index) => `&fields[${index}]=${encodeURIComponent(field)}`).join("");
  const url = (suffix) => `/k/v1/records.json?app=${app}&query=${encodeURIComponent(`${base} ${suffix}`.trim())}${fieldQuery}&totalCount=true`;
  const head = await client.request(url("limit 1"));
  const total = Number(head.totalCount);
  if (!Number.isFinite(total)) throw new Error("Kintone did not return totalCount; cannot size the backup.");
  if (total > MAX_BACKUP_RECORDS) {
    throw new Error(`Backup refused: ${total} records match (max ${MAX_BACKUP_RECORDS}). Narrow --query.`);
  }
  const records = [];
  for (let offset = 0; offset < total; offset += 500) {
    const page = await client.request(url(`limit 500 offset ${offset}`));
    records.push(...(page.records ?? []));
  }
  return { records, count: records.length };
}

/** Write a records backup file. -> { file, sha256, count } */
export async function writeRecordsBackup({ client, app, query, fields, profile, role, origin, backupRoot, now = new Date() }) {
  const { records, count } = await readRecordsForBackup({ client, app, query, fields });
  const dir = path.join(backupRoot, String(app));
  await mkdir(dir, { recursive: true });
  const text = `${JSON.stringify({ app: String(app), profile, role, origin, query: query ?? "", fields: fields ?? [], takenAt: new Date(now).toISOString(), count, records }, null, 2)}\n`;
  let file = path.join(dir, `${timestampForDir(now)}.json`);
  const existing = new Set(await readdir(dir));
  for (let n = 2; existing.has(path.basename(file)); n += 1) file = path.join(dir, `${timestampForDir(now)}-${n}.json`);
  await writeFile(file, text, "utf8");
  return { file, sha256: sha(text), count, app: String(app) };
}

/**
 * Production ticket checkpoint: snapshot every App (and optionally back up records) and return what the
 * ticket stores. Unreadable areas never stop it; they are returned for the caller to print.
 */
export async function checkpointForTicket({ client, apps, snapshotRoot, backupRoot, recordsQuery, profile, role, origin, relativeTo, now = new Date() }) {
  const rel = (target) => (relativeTo ? path.relative(relativeTo, target).split(path.sep).join("/") : target);
  const snapshots = {};
  const results = [];
  for (const app of apps) {
    const result = await takeSnapshot({ client, app, profile, role, origin, appRoot: path.join(snapshotRoot, String(app)), now });
    snapshots[app] = { dir: rel(result.dir), manifestSha256: result.manifestSha256, revision: result.revision };
    results.push(result);
  }
  const recordsBackup = {};
  const backups = [];
  if (recordsQuery) {
    for (const app of apps) {
      const backup = await writeRecordsBackup({ client, app, query: recordsQuery, profile, role, origin, backupRoot, now });
      recordsBackup[app] = backup.sha256;
      backups.push(backup);
    }
  }
  return { snapshots, results, recordsBackup, backups };
}
