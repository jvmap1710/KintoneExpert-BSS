// WP3b tests: snapshot of customization file bodies, restore plan, apply engine, guards and ticket. Mock fetch only; no tenant access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bootstrapState } from "../../../scripts/lib/project-state.mjs";
import { buildAuthorizationRecord } from "./lib/authorization-record.mjs";
import { applyRestore, matchesExpect, planLines, planRestore, restoreApp, RESTORE_ORDER } from "./lib/app-state-apply.mjs";
import { SNAPSHOT_AREAS, areaRoute, diffAreas, loadSnapshot, takeSnapshot, userPath } from "./lib/app-snapshot.mjs";
import { createKintoneRestClient, loadMutationAuthorization } from "./lib/kintone-rest.mjs";

const origin = "https://fixture-tenant.example";
const env = { KINTONE_BASE_URL: origin, KINTONE_USERNAME: "fixture-user", KINTONE_PASSWORD: "fixture-password-not-real" };
const tmp = await mkdtemp(path.join(os.tmpdir(), "ke-restore-"));
let checks = 0;
const ok = (name) => { checks += 1; console.log(`PASS: ${name}`); };
const sha = (value) => createHash("sha256").update(value).digest("hex");
const reply = (status, body) => ({
  ok: status < 400, status, url: `${origin}/x`,
  text: async () => JSON.stringify(body),
  arrayBuffer: async () => (Buffer.isBuffer(body) ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : new ArrayBuffer(0)),
});
const root = path.join(tmp, "kit");
const slug = "wp3b-fixture";
for (const dir of ["input", "private/authorization", "analysis", "output", "history"]) await mkdir(path.join(root, "projects", slug, dir), { recursive: true });
await writeFile(path.join(root, "projects", slug, "PROJECT.md"), "# fixture\n");
await writeFile(path.join(root, "projects", slug, "TEAM-NOTES.md"), "# notes\n");
await bootstrapState(root, { slug, projectType: "demo", entryRoute: "demo-fast-track", displayName: "WP3b fixture", objective: "fixture" });
const context = async (restore, appId = "130") => {
  const file = `restore-${Math.random().toString(36).slice(2, 8)}.json`;
  const record = buildAuthorizationRecord({ operation: "app.restore", project: slug, tenantOrigin: origin, environment: "test", appId, approvalReference: "fixture-approval", restore });
  await writeFile(path.join(root, "projects", slug, "private", "authorization", file), `${JSON.stringify(record)}\n`);
  return loadMutationAuthorization({ repositoryRoot: root, project: slug, authorizationFile: file, tenantOrigin: origin, environment: "test", appId, operation: "app.restore" });
};
const defaultContext = await context({ snapshotManifestSha256: "a".repeat(64), allowFieldDelete: false });
const bump = (revision) => String(Number(revision ?? 0) + 1);
const fileRoutes = new Map(SNAPSHOT_AREAS.map(({ file }) => [areaRoute(file).route, file]));

// A stateful fake tenant. state = preview data by snapshot file name. Records every call.
function world(initial, { liveRevision = "57", bodies = {}, failRead = [], failWrite = null, ignoreWrites = [], delay = 0, extra = {} } = {}) {
  const state = structuredClone(initial);
  const calls = [];
  const uploads = new Map();
  const flight = { now: 0, peak: 0 };
  const fetchImpl = async (url, init) => {
    const method = init.method;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ method, path: url.pathname, body });
    flight.now += 1; flight.peak = Math.max(flight.peak, flight.now);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    flight.now -= 1;
    const pathname = url.pathname;
    if (pathname === "/k/v1/file.json") {
      if (method === "GET") {
        const key = url.searchParams.get("fileKey");
        return key in bodies && bodies[key] !== null ? reply(200, bodies[key]) : reply(404, { code: "GAIA_FL01", message: "gone" });
      }
      const file = body.get("file");
      const fileKey = `new-${uploads.size + 1}`;
      uploads.set(fileKey, { name: file.name, size: file.size, type: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
      return reply(200, { fileKey });
    }
    if (pathname === "/k/v1/app/settings.json") return reply(200, { revision: liveRevision });
    if (pathname === "/k/v1/preview/app/deploy.json") return reply(200, {});
    const file = pathname.startsWith("/k/v1/preview/") ? fileRoutes.get(pathname.slice("/k/v1/preview".length)) : undefined;
    if (!file) return reply(404, {});
    if (method === "GET") return failRead.includes(file) || !(file in state) ? reply(403, { code: "CB_NO02", message: "forbidden" }) : reply(200, state[file]);
    if (failWrite?.(method, file)) return reply(500, { code: "GAIA_X", message: "boom" });
    if (ignoreWrites.includes(file)) return reply(200, { revision: "99" });
    const { app: _app, revision: _revision, ...rest } = body;
    const revision = bump(state[file]?.revision);
    if (file === "form-fields.json") {
      const properties = { ...state[file].properties };
      if (method === "DELETE") for (const code of rest.fields) delete properties[code];
      else Object.assign(properties, rest.properties);
      state[file] = { revision, properties };
    } else if (file === "customization.json") {
      const side = (area) => Object.fromEntries(["js", "css"].map((kind) => [kind, (area?.[kind] ?? []).map((entry) => (entry.type === "FILE"
        ? { type: "FILE", file: { fileKey: entry.file.fileKey, name: uploads.get(entry.file.fileKey).name, contentType: uploads.get(entry.file.fileKey).type, size: String(uploads.get(entry.file.fileKey).size) } }
        : entry))]));
      state[file] = { revision, scope: rest.scope, desktop: side(rest.desktop), mobile: side(rest.mobile) };
    } else {
      state[file] = { ...state[file], ...rest, revision };
    }
    return reply(200, { revision });
  };
  const client = createKintoneRestClient({ env, fetchImpl, mutationContext: defaultContext, allowApiToken: false, ...extra });
  return { client, calls, state, uploads, flight, writes: () => calls.filter((call) => call.method !== "GET") };
}

const base = () => ({
  "form-fields.json": { revision: "57", properties: {
    Title: { type: "SINGLE_LINE_TEXT", code: "Title", label: "Title" },
    Qty: { type: "NUMBER", code: "Qty", label: "Qty" },
    Rec: { type: "RECORD_NUMBER", code: "Rec", label: "No" },
  } },
  "layout.json": { revision: "57", layout: [] },
  "general-settings.json": { revision: "57", name: "Orders", description: "d", icon: { type: "PRESET", key: "APP1" } },
  "views.json": { revision: "57", views: { All: { id: "1", name: "All", type: "LIST", index: "0", sort: "$id asc" } } },
  "reports.json": { revision: "57", reports: {} },
  "process-management.json": { revision: "57", enable: false, states: {}, actions: [] },
  "app-acl.json": { revision: "57", rights: [] },
  "field-acl.json": { revision: "57", rights: [] },
  "record-acl.json": { revision: "57", rights: [] },
  "customization.json": { revision: "57", scope: "ALL", desktop: { js: [], css: [] }, mobile: { js: [], css: [] } },
  "notifications-general.json": { revision: "57", notifications: [], notifyToCommenter: false },
  "notifications-per-record.json": { revision: "57", notifications: [] },
  "notifications-reminder.json": { revision: "57", timezone: "Asia/Tokyo", notifications: [] },
  "actions.json": { revision: "57", actions: {} },
  "plugins.json": { revision: "57", plugins: [] },
});
const manifest = (extra = {}) => ({ app: "120", profile: "PROD", role: "production", origin, revision: "57", source: "live", unreadable: [], ...extra });
const snapshotOf = (data, extra = {}, customizationFiles = []) => ({ manifest: manifest(extra), data, customizationFiles, manifestSha256: "a".repeat(64) });
const body1 = Buffer.from("console.log('one');\n");
const file1 = (fileKey = "k1") => ({ fileKey, name: "a.js", contentType: "text/javascript", size: String(body1.length), sha256: sha(body1), path: `files/${sha(body1)}.js`, bytes: body1 });

// --- 1. snapshot: customization file bodies ---
{
  const custom = { revision: "57", scope: "ALL",
    desktop: { js: [{ type: "FILE", file: { fileKey: "k1", name: "a.js", contentType: "text/javascript", size: String(body1.length) } }, { type: "URL", url: "https://cdn.example/x.js" }], css: [{ type: "FILE", file: { fileKey: "k2", name: "a.css", contentType: "text/css", size: "3" } }] },
    mobile: { js: [{ type: "FILE", file: { fileKey: "k3", name: "m.js", contentType: "text/javascript", size: "3" } }], css: [] } };
  const data = { ...base(), "customization.json": custom };
  const routes = Object.fromEntries(SNAPSHOT_AREAS.filter(({ file }) => file in data).map(({ file }) => [file, data[file]]));
  const w = world(routes, { bodies: { k1: body1, k2: Buffer.from("a{}"), k3: Buffer.from("m();") }, delay: 3 });
  // world serves preview paths; snapshot preview reads them (app.json is live-only and skipped in preview mode)
  const result = await takeSnapshot({ client: w.client, app: "120", preview: true, profile: "PROD", appRoot: path.join(tmp, "s1"), now: new Date("2026-12-05T10:00:00Z") });
  const written = JSON.parse(await readFile(path.join(result.dir, "manifest.json"), "utf8"));
  assert.deepEqual(written.skipped, []);
  const bodyKeys = Object.keys(written.files).filter((name) => name.startsWith("files/"));
  assert.equal(bodyKeys.length, 3);
  assert.ok(bodyKeys.includes(`files/${sha(body1)}.js`) && bodyKeys.some((name) => name.endsWith(".css")));
  assert.equal(written.files[`files/${sha(body1)}.js`], sha(body1));
  assert.ok("customization-files.json" in written.files);
  const index = JSON.parse(await readFile(path.join(result.dir, "customization-files.json"), "utf8"));
  assert.deepEqual(index.find((item) => item.fileKey === "k1"), { fileKey: "k1", name: "a.js", contentType: "text/javascript", size: String(body1.length), sha256: sha(body1), path: `files/${sha(body1)}.js` });
  assert.ok(w.calls.every((call) => call.method === "GET") && w.flight.peak <= 4);
  const loaded = await loadSnapshot(result.dir);
  assert.ok(!("customization-files.json" in loaded.data), "the index is not an App area");
  assert.equal(loaded.customizationFiles.length, 3);
  assert.deepEqual(loaded.customizationFiles.find((item) => item.fileKey === "k1").bytes, body1);
  await writeFile(path.join(result.dir, ...`files/${sha(body1)}.js`.split("/")), "tampered");
  await assert.rejects(loadSnapshot(result.dir), /does not match its manifest hash/u);
  ok("snapshot downloads customization JS/CSS bodies, hashes them in the manifest + index; a corrupted body fails loadSnapshot");

  const partial = world(routes, { bodies: { k1: body1, k2: null, k3: Buffer.from("m();") } });
  const half = await takeSnapshot({ client: partial.client, app: "120", preview: true, appRoot: path.join(tmp, "s2") });
  assert.deepEqual(half.unreadable, [{ area: "customization-file:a.css", status: 404 }], "a failed download is listed as unreadable");
  const halfManifest = JSON.parse(await readFile(path.join(half.dir, "manifest.json"), "utf8"));
  assert.deepEqual(halfManifest.unreadable, half.unreadable);
  assert.equal(Object.keys(halfManifest.files).filter((name) => name.startsWith("files/")).length, 2);
  ok("failed file download -> unreadable (snapshot not complete), the other bodies are kept");
}

// --- binary GET only ---
{
  const w = world({}, { bodies: { kk: Buffer.from([1, 2, 3]) } });
  assert.deepEqual(await w.client.request("/k/v1/file.json?fileKey=kk", { binary: true }), Buffer.from([1, 2, 3]));
  await assert.rejects(w.client.request("/k/v1/file.json", { method: "POST", body: { a: 1 }, binary: true }), /only supported for GET/u);
  ok("client: binary responses are GET only");
}

// --- 2. planRestore ---
{
  const desired = base();
  desired["form-fields.json"].properties.Notes = { type: "MULTI_LINE_TEXT", code: "Notes", label: "Notes" };
  desired["form-fields.json"].properties.Title.label = "Title v2";
  desired["form-fields.json"].properties.Rec.label = "Snapshot label";
  desired["form-fields.json"].properties.Kind = { type: "NUMBER", code: "Kind", label: "Kind" };
  const current = base();
  current["form-fields.json"].properties.Extra = { type: "SINGLE_LINE_TEXT", code: "Extra", label: "Extra" };
  current["form-fields.json"].properties.Who = { type: "CREATOR", code: "Who", label: "Creator" };
  current["form-fields.json"].properties.Kind = { type: "SINGLE_LINE_TEXT", code: "Kind", label: "Kind" };
  const plan = planRestore({ snapshot: snapshotOf(desired), current });
  assert.deepEqual(plan.steps.map((step) => `${step.method} ${Object.keys(step.body.properties ?? {}).join(",")}`), ["POST Notes", "PUT Title"]);
  assert.ok(plan.notes.some((note) => note.kind === "data-loss" && /Extra.*kept.*data loss/u.test(note.message)));
  assert.ok(plan.notes.some((note) => note.kind === "blocked" && /Kind.*type SINGLE_LINE_TEXT -> NUMBER/u.test(note.message)));
  assert.ok(!JSON.stringify(plan.steps).includes("DELETE"));
  assert.ok(!JSON.stringify(plan.steps).includes("RECORD_NUMBER") && !JSON.stringify(plan.steps).includes("Who"), "system fields are never touched");
  const withDelete = planRestore({ snapshot: snapshotOf(desired), current, allowFieldDelete: true });
  assert.deepEqual(withDelete.steps.map((step) => step.method), ["DELETE", "POST", "PUT"]);
  assert.deepEqual(withDelete.steps[0].body.fields.sort(), ["Extra", "Kind"]);
  assert.ok(Object.keys(withDelete.steps[1].body.properties).includes("Kind"));
  assert.ok(!JSON.stringify(withDelete.steps).includes("Who") && !withDelete.steps[0].body.fields.includes("Who"));
  assert.ok(withDelete.steps[0].dataLoss);
  ok("planRestore fields: add missing, update changed, keep extra with data-loss note, block type change, DELETE only with the flag, system fields untouched");

  assert.equal(planRestore({ snapshot: snapshotOf(base()), current: base() }).steps.length, 0, "unchanged areas are skipped");
  const want = base();
  const now = base();
  want["actions.json"].actions = { Go: { id: "5", name: "Go", index: "0" } };
  want["notifications-reminder.json"].notifications = [{ code: "r" }];
  want["customization.json"].desktop.js = [{ type: "URL", url: "https://cdn.example/x.js" }];
  want["views.json"].views.All.sort = "$id desc";
  want["layout.json"].layout = [{ type: "ROW", fields: [] }];
  want["general-settings.json"].description = "new";
  want["reports.json"].reports = { R: { id: "3", appId: "120", name: "R", index: "0", chartType: "BAR", periodicReport: null } };
  want["process-management.json"].enable = true;
  want["app-acl.json"].rights = [{ entity: { type: "GROUP", code: "everyone" } }];
  want["field-acl.json"].rights = [{ code: "Title" }];
  want["record-acl.json"].rights = [{ filterCond: "" }];
  want["notifications-general.json"].notifyToCommenter = true;
  want["notifications-per-record.json"].notifications = [{ x: 1 }];
  const all = planRestore({ snapshot: snapshotOf(want), current: now });
  assert.deepEqual(all.steps.map((step) => step.area), RESTORE_ORDER.filter((file) => file !== "form-fields.json"), "form -> layout -> general -> process -> views -> reports -> ACL -> customization -> notifications -> actions");
  const areas = all.steps.map((step) => step.area);
  assert.ok(areas.indexOf("process-management.json") < areas.indexOf("views.json"), "process management is staged before views (a Status filter needs it on)");
  const viewBody = all.steps.find((step) => step.area === "views.json").body;
  assert.deepEqual(Object.keys(viewBody), ["views"]);
  assert.ok(!("id" in viewBody.views.All), "read-only view id dropped");
  const reportBody = all.steps.find((step) => step.area === "reports.json").body.reports.R;
  assert.ok(!("id" in reportBody) && !("appId" in reportBody) && !("periodicReport" in reportBody));
  assert.ok(!("id" in all.steps.find((step) => step.area === "actions.json").body.actions.Go));
  assert.ok(all.steps.every((step) => !("revision" in (step.body ?? {})) && !("app" in (step.body ?? {}))));
  ok("planRestore: only changed areas, in the required order, read-only ids/revision dropped from bodies");

  const manual = base();
  manual["general-settings.json"].icon = { type: "FILE", file: { fileKey: "x", name: "i.png" } };
  manual["plugins.json"].plugins = [{ id: "p" }];
  const manualPlan = planRestore({ snapshot: snapshotOf(manual), current: base() });
  assert.equal(manualPlan.steps.length, 0, "an icon-only (FILE) difference stages nothing");
  assert.ok(manualPlan.notes.some((note) => note.kind === "manual" && /icon/u.test(note.message)));
  assert.ok(manualPlan.notes.some((note) => note.kind === "manual" && /plug-ins manually in the UI/u.test(note.message)));
  manual["general-settings.json"].description = "changed";
  const withIcon = planRestore({ snapshot: snapshotOf(manual), current: base() }).steps[0];
  assert.ok(!("icon" in withIcon.body), "a FILE icon is never sent");
  ok("planRestore: FILE icon and plug-in differences are reported as manual and never applied");

  const lost = base();
  delete lost["reports.json"];
  const skippedPlan = planRestore({ snapshot: snapshotOf(lost, { unreadable: [{ area: "reports", status: 403 }] }), current: base() });
  assert.match(skippedPlan.skipped.find((item) => item.file === "reports.json").reason, /unreadable when the snapshot was taken/u);
  const noCurrent = base(); delete noCurrent["actions.json"];
  assert.ok(planRestore({ snapshot: snapshotOf(base()), current: noCurrent }).skipped.some((item) => item.file === "actions.json"));
  const missingBody = base();
  missingBody["customization.json"].desktop.js = [{ type: "FILE", file: { fileKey: "kx", name: "gone.js", size: "1" } }];
  const blockedPlan = planRestore({ snapshot: snapshotOf(missingBody), current: base() });
  assert.ok(blockedPlan.notes.some((note) => note.kind === "blocked" && /gone\.js/u.test(note.message)) && blockedPlan.steps.length === 0);
  ok("planRestore never touches an area unreadable in the snapshot or in the current preview; missing file body blocks customization");
}

// --- 3. applyRestore ---
const richDesired = () => {
  const data = base();
  data["form-fields.json"].properties.Notes = { type: "MULTI_LINE_TEXT", code: "Notes", label: "Notes" };
  data["views.json"].views.All.sort = "$id desc";
  data["customization.json"].desktop.js = [
    { type: "FILE", file: { fileKey: "k1", name: "a.js", contentType: "text/javascript", size: String(body1.length) } },
    { type: "URL", url: "https://cdn.example/x.js" },
  ];
  data["actions.json"].actions = { Go: { id: "5", name: "Go", index: "0", to: "1" } };
  return data;
};
{
  const desired = richDesired();
  const w = world(base());
  const snapshot = snapshotOf(desired, {}, [file1()]);
  const plan = planRestore({ snapshot, current: w.state });
  const result = await applyRestore({ client: w.client, app: "130", steps: plan.steps });
  assert.equal(result.ok, true, JSON.stringify(result.failed));
  assert.equal(result.done.length, plan.steps.length);
  const writes = w.writes();
  assert.ok(writes.every((call) => call.path.startsWith("/k/v1/preview/") || call.path === "/k/v1/file.json"));
  assert.ok(!w.calls.some((call) => call.path.endsWith("/deploy.json")), "restore never deploys");
  assert.ok(writes.filter((call) => call.body?.app !== undefined).every((call) => call.body.app === "130" && !("revision" in call.body)), "target app id, no revision");
  const upload = writes.findIndex((call) => call.path === "/k/v1/file.json");
  const put = writes.findIndex((call) => call.path === "/k/v1/preview/app/customize.json");
  assert.ok(upload >= 0 && upload < put, "upload first, then customize PUT");
  assert.equal(writes[put].body.desktop.js[0].file.fileKey, "new-1");
  assert.deepEqual(writes[put].body.desktop.js[1], { type: "URL", url: "https://cdn.example/x.js" });
  assert.deepEqual(w.uploads.get("new-1").bytes, body1);
  assert.deepEqual(writes.map((call) => call.path.replace("/k/v1/preview/app/", "").replace("/k/v1/", "")), ["form/fields.json", "views.json", "file.json", "customize.json", "actions.json"]);
  ok("applyRestore: stages in order to preview only, target app id, uploads file bodies then PUTs the new fileKeys, reads back, never deploys");

  const failing = world(base(), { failWrite: (method, file) => file === "views.json" });
  const failPlan = planRestore({ snapshot, current: failing.state });
  const failed = await applyRestore({ client: failing.client, app: "130", steps: failPlan.steps });
  assert.equal(failed.ok, false);
  assert.equal(failed.failed.area, "views.json");
  assert.deepEqual(failed.done, [failPlan.steps[0].id], "the steps that ran are reported");
  assert.equal(failing.writes().filter((call) => call.path.includes("views")).length, 1, "a failed write is not retried");
  assert.ok(!failing.writes().some((call) => call.path.includes("customize") || call.path.includes("actions")), "stops at the first error");
  ok("applyRestore stops at the first error and lists the steps done; no retry");

  const drift = world(base(), { ignoreWrites: ["views.json"] });
  const driftPlan = planRestore({ snapshot, current: drift.state });
  const mismatch = await applyRestore({ client: drift.client, app: "130", steps: driftPlan.steps });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.failed.mismatch, true);
  assert.match(mismatch.failed.message, /read-back mismatch in views\.json/u);
  assert.deepEqual(mismatch.done.length, 2, "form fields + the views PUT ran; nothing after");
  assert.ok(!drift.writes().some((call) => call.path.includes("customize")));
  ok("applyRestore: read-back mismatch stops the run");
}

// --- 4. restoreApp guards (no ticket / sha / flag / pending / profile) and dry run ---
{
  const desired = richDesired();
  const snapshot = snapshotOf(desired, {}, [file1()]);
  const target = { profile: "PROD", origin };
  const limits = { snapshotManifestSha256: snapshot.manifestSha256, allowFieldDelete: false };

  const dry = world(base());
  const dryResult = await restoreApp({ client: dry.client, app: "120", snapshot, target, dryRun: true });
  assert.equal(dryResult.result, null);
  assert.ok(dryResult.plan.steps.length > 0);
  assert.equal(dry.writes().length, 0, "--dry-run makes zero non-GET calls");
  const dryPending = world(base(), { liveRevision: "50" });
  const pendingDry = await restoreApp({ client: dryPending.client, app: "120", snapshot, target, dryRun: true });
  assert.ok(pendingDry.plan.notes.some((note) => /unreleased preview changes/u.test(note.message)) && dryPending.writes().length === 0);
  ok("dry run: plan only, zero writes, needs no ticket (pending preview only warns)");

  const none = world(base());
  await assert.rejects(restoreApp({ client: none.client, app: "120", snapshot, target }), /needs an authorization ticket/u);
  assert.equal(none.calls.length, 0, "refused before any call");
  await assert.rejects(restoreApp({ client: none.client, app: "120", snapshot, target, limits: { ...limits, snapshotManifestSha256: "b".repeat(64) } }), /different snapshot/u);
  await assert.rejects(restoreApp({ client: none.client, app: "120", snapshot, target, limits, allowFieldDelete: true }), /--allow-field-delete is not covered/u);
  await assert.rejects(restoreApp({ client: none.client, app: "120", snapshot, target: { profile: "TEST", origin }, limits }), /restore only onto the same profile/u);
  await assert.rejects(restoreApp({ client: none.client, app: "120", snapshot, target: { profile: "PROD", origin: "https://other.example" }, limits }), /origin differs/u);
  await assert.rejects(restoreApp({ client: none.client, app: "121", snapshot, target, limits }), /not --app 121/u);
  assert.equal(none.calls.length, 0);
  const pending = world(base(), { liveRevision: "50" });
  await assert.rejects(restoreApp({ client: pending.client, app: "120", snapshot, target, limits }), /revert or deploy pending preview changes first/u);
  assert.equal(pending.writes().length, 0);
  ok("restoreApp refuses: no ticket, wrong manifest sha, allow-field-delete not in ticket, profile/origin/app mismatch, pending preview changes");

  const migrate = snapshotOf(desired, { source: "migrate", profile: "TEST", app: "999" }, [file1()]);
  const moved = world(base());
  const out = await restoreApp({ client: moved.client, app: "130", snapshot: migrate, target, limits: { snapshotManifestSha256: migrate.manifestSha256, allowFieldDelete: false } });
  assert.equal(out.result.ok, true);
  ok("a migrate snapshot may target another profile/App");
}


// --- 4b. blocked items stop a real restore; customization compared by content ---
{
  const target = { profile: "PROD", origin };
  const desired = base();
  desired["form-fields.json"].properties.Qty = { type: "SINGLE_LINE_TEXT", code: "Qty", label: "Qty" }; // type change vs NUMBER
  desired["views.json"].views.All.sort = "$id desc";
  const snapshot = snapshotOf(desired);
  const limits = { snapshotManifestSha256: snapshot.manifestSha256, allowFieldDelete: false };
  const blockedRun = world(base());
  await assert.rejects(restoreApp({ client: blockedRun.client, app: "120", snapshot, target, limits }), /blocked item[\s\S]*Qty: type NUMBER -> SINGLE_LINE_TEXT[\s\S]*Resolve manually, or rerun with --allow-field-delete/u);
  assert.equal(blockedRun.writes().length, 0, "refused before any write");
  const dryBlocked = await restoreApp({ client: world(base()).client, app: "120", snapshot, target, dryRun: true });
  assert.ok(dryBlocked.plan.notes.some((note) => note.kind === "blocked"), "dry run only prints it");
  const manualOnly = base();
  manualOnly["plugins.json"].plugins = [{ id: "p" }];
  manualOnly["views.json"].views.All.sort = "$id desc";
  const manualSnap = snapshotOf(manualOnly);
  const okRun = await restoreApp({ client: world(base()).client, app: "130", snapshot: { ...manualSnap, manifest: manifest({ app: "130" }) }, target, limits: { snapshotManifestSha256: manualSnap.manifestSha256, allowFieldDelete: false } });
  assert.equal(okRun.result.ok, true, "manual notes do not block");
  ok("blocked items stop a real restore before any write (dry run just prints); manual notes do not block");

  const same = Buffer.from("console.log('AAAA');\n");
  const other = Buffer.from("console.log('BBBB');\n");
  assert.equal(same.length, other.length);
  const withFile = (key) => ({ ...base(), "customization.json": { revision: "57", scope: "ALL", desktop: { js: [{ type: "FILE", file: { fileKey: key, name: "a.js", contentType: "text/javascript", size: String(same.length) } }], css: [] }, mobile: { js: [], css: [] } } });
  const snap = snapshotOf(withFile("k1"), {}, [{ ...file1("k1"), size: String(same.length), sha256: sha(same), bytes: same }]);
  const run = (bytes) => {
    const w = world(withFile("cur1"), { bodies: { cur1: bytes } });
    return restoreApp({ client: w.client, app: "120", snapshot: snap, target, dryRun: true }).then((out) => ({ out, w }));
  };
  const differs = await run(other);
  assert.ok(differs.out.plan.steps.some((step) => step.area === "customization.json"), "same name+size, different content -> step included");
  const identical = await run(same);
  assert.ok(!identical.out.plan.steps.some((step) => step.area === "customization.json"), "identical content -> skipped");
  assert.ok(identical.w.calls.every((call) => call.method === "GET"));
  const missing = await run(null);
  assert.ok(missing.out.plan.steps.some((step) => step.area === "customization.json"), "a current file that cannot be downloaded -> step included");
  ok("customization change detection compares file content sha256 (name+size alone is not enough)");
}

// --- 5. ticket (app.restore) with the real REST guard ---
{
  const snapshot = snapshotOf(richDesired(), {}, [file1()]);
  const sha1 = snapshot.manifestSha256;
  assert.throws(() => buildAuthorizationRecord({ operation: "app.restore", project: slug, tenantOrigin: origin, environment: "test", appId: "130", approvalReference: "r", restore: { snapshotManifestSha256: "x" } }), /manifest sha256/u);
  const ctx = await context({ snapshotManifestSha256: sha1, allowFieldDelete: false });
  assert.deepEqual({ ...ctx.limits }, { snapshotManifestSha256: sha1, allowFieldDelete: false });

  const w = world(base(), { extra: { mutationContext: ctx, allowApiToken: false } });
  const migrate = { ...snapshot, manifest: manifest({ source: "migrate", app: "120", profile: "OTHER" }) };
  const run = await restoreApp({ client: w.client, app: "130", snapshot: migrate, target: { profile: "PROD", origin }, limits: { ...ctx.limits, snapshotManifestSha256: migrate.manifestSha256 } });
  assert.equal(run.result.ok, true, JSON.stringify(run.result.failed));
  ok("app.restore ticket loads; a guarded client stages the whole plan to preview");

  const guard = world(base(), { extra: { mutationContext: ctx, allowApiToken: false } }).client;
  await assert.rejects(guard.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "130", revision: "1" }] } }), /app\.restore only stages/u);
  await assert.rejects(guard.request("/k/v1/preview/app/views.json", { method: "PUT", body: { app: "131", views: {} } }), /app\.restore only stages/u);
  await assert.rejects(guard.request("/k/v1/app/views.json", { method: "PUT", body: { app: "130", views: {} } }), /app\.restore only stages/u);
  await assert.rejects(guard.request("/k/v1/preview/app/form/fields.json", { method: "DELETE", body: { app: "130", fields: ["Title"] } }), /not allowed by the restore authorization/u);
  await assert.rejects(guard.request("/k/v1/preview/app/customize.json", { method: "PUT", body: { app: "130", desktop: { js: [{ type: "FILE", file: { fileKey: "never-uploaded" } }], css: [] }, mobile: { js: [], css: [] } } }), /uploaded in this run/u);
  await assert.rejects(guard.request("/k/v1/preview/app/views.json", { method: "PUT", body: { app: "130", views: {} }, binary: true }), /only supported for GET/u);
  ok("app.restore guard: no deploy, no other App, no live endpoints, no field DELETE without allowFieldDelete, no unknown fileKey");

  const deleteCtx = await context({ snapshotManifestSha256: sha1, allowFieldDelete: true });
  const del = world(base(), { extra: { mutationContext: deleteCtx, allowApiToken: false } });
  await del.client.request("/k/v1/preview/app/form/fields.json", { method: "DELETE", body: { app: "130", fields: ["Title"] } });
  await assert.rejects(del.client.request("/k/v1/preview/app/form/fields.json", { method: "DELETE", body: { app: "130", fields: ["Title"], revision: "1" } }), /exactly app and fields/u);
  ok("app.restore with allowFieldDelete in the ticket may DELETE fields (exact body only)");

  const bare = createKintoneRestClient({ env, fetchImpl: async () => reply(200, {}) });
  await assert.rejects(bare.request("/k/v1/preview/app/views.json", { method: "PUT", body: { app: "130" } }), /read-only by default/u);
  ok("without a ticket the REST client cannot write");
}

// Live drill 2026-12-07: Kintone returns lookup fieldMappings in another order than staged.
{
  const lookupField = (order) => ({ Lines: { type: "SUBTABLE", code: "Lines", fields: { Code: { type: "SINGLE_LINE_TEXT", code: "Code", lookup: {
    relatedApp: { app: "1793" }, relatedKeyField: "code", lookupPickerFields: ["code", "name"],
    fieldMappings: order.map((field) => ({ field, relatedField: `src_${field}` })) } } } } });
  const staged = lookupField(["name", "category", "price"]);
  const readBack = lookupField(["category", "price", "name"]);
  assert.ok(matchesExpect({ kind: "fields", absent: [], present: staged }, { properties: readBack }), "read-back with reordered fieldMappings matches");
  const changed = lookupField(["name", "category"]);
  assert.ok(!matchesExpect({ kind: "fields", absent: [], present: staged }, { properties: changed }), "a missing mapping is still a mismatch");
  const snapshotFields = (properties) => ({ "form-fields.json": { revision: "3", properties } });
  assert.equal(diffAreas(snapshotFields(staged), snapshotFields(readBack)).areas["form-fields.json"].changed.length, 0, "app:diff ignores fieldMappings order");
  assert.equal(planRestore({ snapshot: snapshotOf(snapshotFields(staged)), current: snapshotFields(readBack) }).steps.length, 0, "no update step for reordered mappings");
  ok("lookup fieldMappings order is ignored by read-back, diff and plan");
}
// Live drill 2026-12-07: views/reports get new ids in the target App; only real setting changes count.
{
  const views = (id, filterCond) => ({ "views.json": { revision: "4", views: { All: { id, name: "All", index: "0", type: "LIST", fields: ["A"], filterCond } } } });
  assert.equal(diffAreas(views("100", ""), views("900", "")).areas["views.json"].changed.length, 0, "id-only change is no difference");
  assert.equal(diffAreas(views("100", ""), views("900", "A = \"x\"")).areas["views.json"].changed.length, 1, "a real view change still shows");
  const app = (at) => ({ "app.json": { appId: "1", name: "N", modifiedAt: at, modifier: { code: "u" } } });
  assert.equal(diffAreas(app("2026-01-01"), app("2026-12-07")).areas["app.json"].changed, false, "deploy timestamp is no difference");
  assert.ok(!diffAreas({ "views.json": { views: {} } }, { ...app("x"), "views.json": { views: {} } }).skipped.includes("app.json"), "missing app.json is not reported");
  const plan = planRestore({ snapshot: snapshotOf(views("100", "")), current: { "views.json": { revision: "5", views: { ...views("100", "")["views.json"].views, Extra: { id: "7", name: "Extra", index: "1", type: "LIST", fields: ["A"] } } } } });
  assert.match(planLines(plan).join("\n"), /REMOVES: views not in the snapshot are removed: Extra\./u, "dry run names the view that will go");
  ok("app:diff ignores Kintone-assigned view/report ids and app.json timestamps");
}
// Live drill: Kintone returns a different fileKey for the same uploaded icon in live vs preview reads.
{
  const gs = (fileKey, name) => ({ "general-settings.json": { revision: "9", name: "N", icon: { type: "FILE", file: { fileKey, name, contentType: "image/png", size: "10" } } } });
  assert.equal(diffAreas(gs("k1", "i.png"), gs("k2", "i.png")).areas["general-settings.json"].changed, false, "icon fileKey-only change is no difference");
  const real = diffAreas(gs("k1", "i.png"), gs("k2", "other.png")).areas["general-settings.json"];
  assert.equal(real.changed, true, "a different icon file name still shows");
  assert.ok(real.changedKeys.includes("icon"));
  const same = planRestore({ snapshot: snapshotOf(gs("k1", "i.png")), current: gs("k2", "i.png") });
  assert.ok(!same.notes.some((note) => /set the icon manually/u.test(note.message)), "no manual icon note for a fileKey-only difference");
  assert.ok(!same.steps.some((step) => step.area === "general-settings.json"));
  const differ = planRestore({ snapshot: snapshotOf(gs("k1", "i.png")), current: gs("k2", "other.png") });
  assert.ok(differ.notes.some((note) => note.kind === "manual" && /set the icon manually/u.test(note.message)), "different icon file still gets the manual note");
  ok("FILE icon: fileKey is ignored by app:diff and planRestore, real icon changes still reported");
}
// userPath: relative paths work after npm --prefix moved the cwd (INIT_CWD = where npm was run).
{
  const saved = process.env.INIT_CWD;
  const base = path.join(tmp, "init-cwd");
  await mkdir(path.join(base, "projects", "x"), { recursive: true });
  process.env.INIT_CWD = base;
  assert.equal(userPath(path.join("projects", "x")), path.join(base, "projects", "x"));
  assert.equal(userPath(path.join(tmp, "abs")), path.join(tmp, "abs"), "absolute path is kept");
  if (saved === undefined) delete process.env.INIT_CWD; else process.env.INIT_CWD = saved;
  ok("userPath resolves relative --snapshot/--from against INIT_CWD when not found in cwd");
}

await rm(tmp, { recursive: true, force: true });
console.log(`Restore tests: ${checks} groups passed.`);
