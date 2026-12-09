// Restore engine (WP3b): stage a snapshot back to an App's PREVIEW, area by area, with read-back.
// planRestore() is pure; applyRestore() only calls preview endpoints (never deploy.json); restoreApp() adds the guards.
// Kintone REST body shapes marked "unverified" in the report must be checked by the live drill.
import { isDeepStrictEqual } from "node:util";
import { toPutReport, toPutView } from "./app-settings-stage.mjs";
import { areaRoute, customizationFileEntries, diffAreas, downloadCustomizationFiles, dropFileKeys, readAppAreas, sortLookupMappings } from "./app-snapshot.mjs";

// Built-in field types and codes: never added, changed or deleted by a restore.
export const SYSTEM_FIELD_TYPES = Object.freeze([
  "RECORD_NUMBER", "CREATOR", "CREATED_TIME", "MODIFIER", "UPDATED_TIME", "STATUS", "STATUS_ASSIGNEE", "CATEGORY",
]);
// Staging order (fields first, so layout/views/ACL can refer to them; process management before views/reports,
// because Kintone rejects a view that filters on Status while process management is off; actions last).
export const RESTORE_ORDER = Object.freeze([
  "form-fields.json", "layout.json", "general-settings.json", "process-management.json", "views.json", "reports.json",
  "app-acl.json", "field-acl.json", "record-acl.json", "customization.json",
  "notifications-general.json", "notifications-per-record.json", "notifications-reminder.json", "actions.json",
]);
const FIELDS = "form-fields.json";
const isSystemField = (code, property) => SYSTEM_FIELD_TYPES.includes(property?.type) || /^__/u.test(code);
const mapValues = (object, fn) => Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [key, fn(value)]));
const withoutRevision = ({ revision: _revision, ...rest }) => rest;
const IGNORE = { "views.json": ["id", "appId", "index"], "reports.json": ["id", "appId", "index"], "actions.json": ["id"], "customization.json": ["fileKey"] };
// Request body (without `app`/`revision`) built from the snapshot area. Read-only parts the API rejects are dropped.
const BODY = {
  "views.json": (data) => ({ views: mapValues(data.views, toPutView) }),
  "reports.json": (data) => ({ reports: mapValues(data.reports, toPutReport) }),
  "actions.json": (data) => ({ actions: mapValues(data.actions, ({ id: _id, ...action }) => action) }),
};

const isChanged = (item) => (Array.isArray(item?.added) ? item.added.length || item.removed.length || item.changed.length || item.otherChanged : item?.changed);

function planFields({ desired, current, allowFieldDelete, notes }) {
  const want = sortLookupMappings(desired?.properties);
  const have = sortLookupMappings(current?.properties);
  const remove = [];
  const add = {};
  const update = {};
  for (const [code, property] of Object.entries(want)) {
    if (isSystemField(code, property)) continue;
    const existing = have[code];
    if (!existing) { add[code] = property; continue; }
    if (existing.type !== property.type) {
      if (allowFieldDelete) {
        remove.push(code);
        add[code] = property;
        notes.push({ kind: "data-loss", area: FIELDS, message: `field ${code}: type ${existing.type} -> ${property.type} is done as DELETE + ADD; all data in this field is lost.` });
      } else {
        notes.push({ kind: "blocked", area: FIELDS, message: `field ${code}: type ${existing.type} -> ${property.type} is not restored (type change needs delete+add = data loss; do it manually).` });
      }
      continue;
    }
    if (!isDeepStrictEqual(existing, property)) update[code] = property;
  }
  for (const [code, property] of Object.entries(have)) {
    if (code in want || isSystemField(code, property)) continue;
    if (allowFieldDelete) {
      remove.push(code);
      notes.push({ kind: "data-loss", area: FIELDS, message: `field ${code} is not in the snapshot: DELETE (data in this field is lost).` });
    } else {
      notes.push({ kind: "data-loss", area: FIELDS, message: `field ${code} is not in the snapshot: kept; would delete -> data loss (use --allow-field-delete to remove).` });
    }
  }
  for (const code of Object.keys(add)) {
    if (!(code in have)) notes.push({ kind: "info", area: FIELDS, message: `field ${code} is added: empty in existing records (data of an earlier field with this code is not recoverable).` });
  }
  const steps = [];
  const common = { area: FIELDS, route: "/app/form/fields.json" };
  if (remove.length) steps.push({ ...common, method: "DELETE", label: `delete fields ${remove.join(", ")}`, dataLoss: true, body: { fields: remove }, expect: { kind: "fields", absent: remove, present: {} } });
  if (Object.keys(add).length) steps.push({ ...common, method: "POST", label: `add fields ${Object.keys(add).join(", ")}`, body: { properties: add }, expect: { kind: "fields", absent: [], present: add } });
  if (Object.keys(update).length) steps.push({ ...common, method: "PUT", label: `update fields ${Object.keys(update).join(", ")}`, body: { properties: update }, expect: { kind: "fields", absent: [], present: update } });
  return steps;
}

// Entry by entry (same order): does any FILE body differ from the current preview body? An undownloadable current file counts as different.
function customizationContentDiffers({ desired, now, snapshot, currentFileSha }) {
  const shaOf = new Map(snapshot.customizationFiles.map((item) => [item.fileKey, item.sha256]));
  return ["desktop", "mobile"].some((target) => ["js", "css"].some((kind) => {
    const want = desired?.[target]?.[kind] ?? [];
    const have = now?.[target]?.[kind] ?? [];
    return want.some((entry, index) => entry?.type === "FILE" && (shaOf.get(entry.file?.fileKey) === undefined || shaOf.get(entry.file.fileKey) !== currentFileSha.get(have[index]?.file?.fileKey)));
  }));
}

/**
 * Pure. snapshot = loadSnapshot() result; current = area data of the target's PREVIEW (readAppAreas().data).
 * -> { steps, notes:[{kind: info|warn|data-loss|blocked|manual, area, message}], skipped:[{file, reason}] }
 */
export function planRestore({ snapshot, current, allowFieldDelete = false, currentFileSha = null }) {
  const notes = [];
  const skipped = [];
  const steps = [];
  const unreadableInSnapshot = new Set((snapshot.manifest?.unreadable ?? []).map((item) => item.area));
  for (const file of RESTORE_ORDER) {
    const route = areaRoute(file);
    if (!(file in snapshot.data)) {
      skipped.push({ file, reason: unreadableInSnapshot.has(route.area) ? "unreadable when the snapshot was taken: not touched" : "not in the snapshot: not touched" });
      continue;
    }
    if (!(file in current)) { skipped.push({ file, reason: "current preview state is unreadable: not touched" }); continue; }
    let desired = snapshot.data[file];
    let now = current[file];
    if (file === "general-settings.json" && desired?.icon?.type === "FILE") {
      // A FILE icon cannot be re-uploaded from the snapshot: leave the icon alone and say so.
      if (!isDeepStrictEqual(dropFileKeys(desired.icon), dropFileKeys(now?.icon))) notes.push({ kind: "manual", area: file, message: "general settings icon is an uploaded file: set the icon manually." });
      const { icon: _a, ...rest } = desired;
      const { icon: _b, ...currentRest } = now ?? {};
      desired = rest;
      now = currentRest;
    }
    let changed = isChanged(diffAreas({ [file]: desired }, { [file]: now }).areas[file]);
    // Same names and sizes are not proof: compare the file contents (sha256) when the snapshot holds the bodies.
    if (!changed && file === "customization.json" && currentFileSha && snapshot.customizationFiles?.length) changed = customizationContentDiffers({ desired, now, snapshot, currentFileSha });
    if (!changed) continue;
    if (file === "views.json" || file === "reports.json") {
      const kind = file === "views.json" ? "views" : "reports";
      const dropped = Object.keys(now?.[kind] ?? {}).filter((name) => !(name in (desired?.[kind] ?? {})));
      if (dropped.length) notes.push({ kind: "removes", area: file, message: `${kind} not in the snapshot are removed: ${dropped.join(", ")}.` });
    }
    if (file === FIELDS) { steps.push(...planFields({ desired, current: now, allowFieldDelete, notes })); continue; }
    if (file === "customization.json") {
      const bodies = new Map(snapshot.customizationFiles?.map((item) => [item.fileKey, item]) ?? []);
      const missing = customizationFileEntries(desired).filter((entry) => !bodies.has(entry.fileKey));
      if (missing.length) {
        notes.push({ kind: "blocked", area: file, message: `customization not restored: file body missing in the snapshot for ${missing.map((item) => item.name || item.fileKey).join(", ")}.` });
        continue;
      }
      steps.push({ area: file, route: "/app/customize.json", method: "PUT", label: "customization (upload files, then set)", kind: "customize", desired, files: bodies, expect: { kind: "subset", value: withoutRevision(desired), ignore: IGNORE[file] } });
      continue;
    }
    const body = (BODY[file] ?? withoutRevision)(desired);
    steps.push({ area: file, route: areaRoute(file).route, method: "PUT", label: `set ${file.replace(/\.json$/u, "")}`, body, expect: { kind: "subset", value: withoutRevision(desired), ignore: IGNORE[file] ?? [] } });
  }
  if ("plugins.json" in snapshot.data && "plugins.json" in current && !isDeepStrictEqual(snapshot.data["plugins.json"]?.plugins, current["plugins.json"]?.plugins)) {
    notes.push({ kind: "manual", area: "plugins.json", message: "plug-ins differ from the snapshot: configure plug-ins manually in the UI (never applied by restore)." });
  }
  steps.forEach((step, index) => { step.id = `${index + 1}:${step.area.replace(/\.json$/u, "")}:${step.method}`; });
  return { steps, notes, skipped };
}

const isDefault = (value) => value === undefined || value === null || value === "" || value === false || value === "DESKTOP" ||
  (Array.isArray(value) && !value.length) || (typeof value === "object" && !Array.isArray(value) && !Object.keys(value).length);
function subset(expected, actual, ignore) {
  if (Array.isArray(expected)) return Array.isArray(actual) && expected.length === actual.length && expected.every((item, index) => subset(item, actual[index], ignore));
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object") return isDefault(expected);
    return Object.entries(expected).every(([key, value]) => ignore.includes(key) || subset(value, actual[key], ignore));
  }
  if (actual === undefined || actual === null) return isDefault(expected);
  return String(expected) === String(actual);
}
/** Does the freshly read preview area satisfy what the step staged? (lenient on server-filled defaults/ids/indexes) */
export function matchesExpect(expect, actual) {
  if (expect.kind === "fields") {
    const properties = sortLookupMappings(actual?.properties);
    return expect.absent.every((code) => !(code in properties)) &&
      Object.entries(sortLookupMappings(expect.present)).every(([code, property]) => code in properties && subset(property, properties[code], []));
  }
  return subset(expect.value, actual, expect.ignore ?? []);
}

async function customizeBody(client, step) {
  const keys = new Map();
  for (const entry of customizationFileEntries(step.desired)) {
    const file = step.files.get(entry.fileKey);
    const form = new FormData();
    form.append("file", new Blob([file.bytes], { type: file.contentType || "application/octet-stream" }), file.name || `${file.sha256}.${entry.ext}`);
    const upload = await client.request("/k/v1/file.json", { method: "POST", body: form });
    if (!upload?.fileKey) throw new Error(`Upload of ${file.name} did not return a fileKey.`);
    keys.set(entry.fileKey, upload.fileKey);
  }
  const list = (entries) => (entries ?? []).map((entry) => (entry.type === "FILE" ? { type: "FILE", file: { fileKey: keys.get(entry.file.fileKey) } } : { type: "URL", url: entry.url }));
  const side = (area) => ({ js: list(area?.js), css: list(area?.css) });
  return { ...(step.desired.scope === undefined ? {} : { scope: step.desired.scope }), desktop: side(step.desired.desktop), mobile: side(step.desired.mobile) };
}

/**
 * Stage the steps to PREVIEW, read each area back, stop at the first error or mismatch (writes are never retried).
 * There is no deploy call in this module. -> { ok, done:[stepId], failed: null | {step, area, message, mismatch?} }
 */
export async function applyRestore({ client, app, steps, readBack = true }) {
  const done = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    try {
      const body = step.kind === "customize" ? await customizeBody(client, step) : step.body;
      await client.request(`/k/v1/preview${step.route}`, { method: step.method, body: { app: String(app), ...body } });
    } catch (error) {
      return { ok: false, done, failed: { step: step.id, area: step.area, message: String(error?.message ?? error).slice(0, 400) } };
    }
    done.push(step.id);
    if (!readBack || steps[index + 1]?.area === step.area) continue;
    const { lang } = areaRoute(step.area);
    let actual;
    try {
      actual = await client.request(`/k/v1/preview${step.route}?app=${app}${lang ? "&lang=default" : ""}`);
    } catch (error) {
      return { ok: false, done, failed: { step: step.id, area: step.area, message: `read-back failed: ${String(error?.message ?? error).slice(0, 300)}`, mismatch: true } };
    }
    if (!steps.filter((item) => item.area === step.area).every((item) => matchesExpect(item.expect, actual))) {
      return { ok: false, done, failed: { step: step.id, area: step.area, message: `read-back mismatch in ${step.area}: the preview does not hold what was staged. Stopped; check with app:diff --to preview.`, mismatch: true } };
    }
  }
  return { ok: true, done, failed: null };
}

/** Message when the App has unreleased preview changes, else null. */
export async function pendingPreviewProblem({ client, app }) {
  const preview = (await client.request(`/k/v1/preview/app/settings.json?app=${app}`))?.revision;
  const live = (await client.request(`/k/v1/app/settings.json?app=${app}`))?.revision;
  if (preview === undefined || live === undefined) throw new Error(`Could not read the preview/live revision of App ${app}.`);
  return String(preview) === String(live) ? null : `App ${app} has unreleased preview changes (preview revision ${preview}, live ${live}): revert or deploy pending preview changes first.`;
}

/** Snapshot/ticket/target guards. Throws one actionable line. limits = ticket limits (null in a dry run). */
export function assertRestoreAllowed({ snapshot, app, target, limits, allowFieldDelete, dryRun }) {
  const { manifest } = snapshot;
  const migrate = manifest.source === "migrate";
  if (!migrate && String(manifest.app) !== String(app)) throw new Error(`Snapshot is for App ${manifest.app}, not --app ${app}.`);
  if (!migrate) {
    if ((manifest.profile ?? null) !== (target.profile ?? null)) throw new Error(`Snapshot was taken on profile ${manifest.profile ?? "legacy"}, target is ${target.profile ?? "legacy"}: restore only onto the same profile (migrate snapshots excepted).`);
    if (manifest.origin && manifest.origin !== target.origin) throw new Error("Snapshot origin differs from the configured tenant.");
  }
  if (dryRun) return;
  if (!limits) throw new Error("app.restore needs an authorization ticket (operation app.restore bound to this snapshot); nothing was written.");
  if (limits.snapshotManifestSha256 !== snapshot.manifestSha256) throw new Error("The authorization was issued for a different snapshot (manifest sha256 differs); nothing was written.");
  if (allowFieldDelete && limits.allowFieldDelete !== true) throw new Error("--allow-field-delete is not covered by the authorization (create it with --allow-field-delete); nothing was written.");
}

/** Whole restore: guards -> pending-preview check -> read current preview -> plan -> (dry run stops) -> apply. */
export async function restoreApp({ client, app, snapshot, target, limits = null, allowFieldDelete = false, dryRun = false }) {
  assertRestoreAllowed({ snapshot, app, target, limits, allowFieldDelete, dryRun });
  const pending = await pendingPreviewProblem({ client, app });
  if (pending && !dryRun) throw new Error(pending);
  const { data: current } = await readAppAreas({ client, app, preview: true });
  // Content check of the current preview customization files (GET, <= 4 parallel) only when the snapshot has bodies.
  const downloaded = snapshot.customizationFiles?.length && current["customization.json"]
    ? await downloadCustomizationFiles({ client, customization: current["customization.json"] })
    : null;
  const currentFileSha = downloaded ? new Map(downloaded.bodies.map((body) => [body.fileKey, body.sha256])) : null;
  const plan = planRestore({ snapshot, current, allowFieldDelete, currentFileSha });
  if (pending) plan.notes.unshift({ kind: "warn", area: "app", message: pending });
  if (dryRun) return { plan, result: null };
  const blocked = plan.notes.filter((note) => note.kind === "blocked");
  if (blocked.length) {
    const list = blocked.map((note) => `  - ${note.message}`).join("\n");
    throw new Error(`Restore refused, ${blocked.length} blocked item(s); nothing was written:\n${list}\nResolve manually, or rerun with --allow-field-delete (for field type changes) where applicable.`);
  }
  return { plan, result: await applyRestore({ client, app, steps: plan.steps }) };
}

/** Text lines for the plan (CLI output). */
export function planLines(plan) {
  const lines = plan.steps.length ? plan.steps.map((step) => `  ${step.id}  ${step.method} preview${step.route}  ${step.label}${step.dataLoss ? "  [DATA LOSS]" : ""}`) : ["  (no change needed)"];
  for (const note of plan.notes) lines.push(`  ${note.kind.toUpperCase()}: ${note.message}`);
  for (const item of plan.skipped) lines.push(`  skipped ${item.file.replace(/\.json$/u, "")}: ${item.reason}`);
  return lines;
}
