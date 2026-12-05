// WP3a + WP4 (REST part) tests: app snapshot/diff, records backup, ticket checkpoint, preview revert,
// REST limiter, GET-only retry, deploy poll backoff, REST audit. mockClient/fetch fixtures only; no tenant access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bootstrapState } from "../../../scripts/lib/project-state.mjs";
import { verifyAuditDirectory } from "../../../scripts/lib/audit-log.mjs";
import { buildAuthorizationRecord } from "./lib/authorization-record.mjs";
import { DEPLOY_TIMEOUT_MS, deployApps, revertApps } from "./lib/app-deploy.mjs";
import {
  MAX_BACKUP_RECORDS, SNAPSHOT_AREAS, checkpointForTicket, diffAreas, diffSummary, loadSnapshot, readAppAreas, readDiffTarget,
  readRecordsForBackup, snapshotLine, takeSnapshot, writeRecordsBackup,
} from "./lib/app-snapshot.mjs";
import { recordsBackupProblem } from "./lib/access-policy.mjs";
import { createKintoneRestClient, loadMutationAuthorization, resolveConcurrency } from "./lib/kintone-rest.mjs";

const origin = "https://fixture-tenant.example";
const env = { KINTONE_BASE_URL: origin, KINTONE_USERNAME: "fixture-user", KINTONE_PASSWORD: "fixture-password-not-real" };
const tmp = await mkdtemp(path.join(os.tmpdir(), "ke-snapshot-"));
let checks = 0;
const ok = (name) => { checks += 1; console.log(`PASS: ${name}`); };
const sha = (text) => createHash("sha256").update(text).digest("hex");
const reply = (status, body) => ({ ok: status < 400, status, url: `${origin}/x`, text: async () => JSON.stringify(body) });

// Routes keyed by pathname; value = [status, body] or a function(url) -> [status, body].
function mock(routes, { delay = 0, retries = 0, extra = {} } = {}) {
  const calls = [];
  const state = { inflight: 0, peak: 0 };
  const fetchImpl = async (url, init) => {
    calls.push({ method: init.method, path: `${url.pathname}${url.search}` });
    state.inflight += 1;
    state.peak = Math.max(state.peak, state.inflight);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    state.inflight -= 1;
    const hit = routes[url.pathname];
    const [status, body] = typeof hit === "function" ? hit(url, init) : hit ?? [404, {}];
    return reply(status, body);
  };
  return { client: createKintoneRestClient({ env, fetchImpl, maxReadRetries: retries, ...extra }), calls, state };
}

const fieldsV1 = { revision: "57", properties: { Title: { type: "SINGLE_LINE_TEXT", code: "Title" }, Qty: { type: "NUMBER", code: "Qty" } } };
const appRoutes = (overrides = {}) => ({
  "/k/v1/app.json": [200, { appId: "120", name: "SECRET-NAME-OK" }],
  "/k/v1/app/settings.json": [200, { revision: "57", name: "Orders" }],
  "/k/v1/app/form/fields.json": [200, fieldsV1],
  "/k/v1/app/form/layout.json": [200, { revision: "57", layout: [] }],
  "/k/v1/app/views.json": [200, { revision: "57", views: { All: { id: "1", name: "All", sort: "$id asc" } } }],
  "/k/v1/app/reports.json": [200, { revision: "57", reports: {} }],
  "/k/v1/app/status.json": [200, { revision: "57", enable: false, states: {}, actions: [] }],
  "/k/v1/app/customize.json": [200, { revision: "57", desktop: { js: [], css: [] } }],
  "/k/v1/app/acl.json": [200, { revision: "57", rights: [] }],
  "/k/v1/field/acl.json": [200, { revision: "57", rights: [] }],
  "/k/v1/record/acl.json": [200, { revision: "57", rights: [] }],
  "/k/v1/app/plugins.json": [403, { code: "CB_NO02", message: "forbidden" }],
  "/k/v1/app/notifications/general.json": [200, { revision: "57" }],
  "/k/v1/app/notifications/perRecord.json": [200, { revision: "57" }],
  "/k/v1/app/notifications/reminder.json": [200, { revision: "57" }],
  "/k/v1/app/actions.json": [200, { revision: "57", actions: {} }],
  ...overrides,
});

// --- snapshot: files, manifest hashes, unreadable on 403, GET only, concurrency <= 4, preview paths ---
{
  const { client, calls, state } = mock(appRoutes(), { delay: 5 });
  const appRoot = path.join(tmp, "snap", "PROD", "120");
  const result = await takeSnapshot({ client, app: "120", profile: "PROD", role: "production", origin, appRoot, now: new Date("2026-12-05T10:15:00Z") });
  assert.match(path.basename(result.dir), /^20261205-101500-rev57$/u);
  const manifest = JSON.parse(await readFile(path.join(result.dir, "manifest.json"), "utf8"));
  assert.equal(manifest.source, "live");
  assert.equal(manifest.revision, "57");
  assert.deepEqual(manifest.unreadable, [{ area: "plugins", status: 403 }]);
  assert.ok(manifest.skipped.includes("customization-file-bodies"), "never claim completeness");
  assert.equal(Object.keys(manifest.files).length, SNAPSHOT_AREAS.length - 1);
  for (const [file, hash] of Object.entries(manifest.files)) assert.equal(sha(await readFile(path.join(result.dir, file), "utf8")), hash, file);
  assert.equal(result.manifestSha256, sha(await readFile(path.join(result.dir, "manifest.json"), "utf8")));
  assert.ok(calls.every((call) => call.method === "GET"), "snapshot is GET only");
  assert.ok(state.peak <= 4, `concurrency peak ${state.peak}`);
  assert.ok(state.peak >= 2, "areas are read in parallel");
  assert.match(snapshotLine(result, tmp), /^snapshot app 120 rev 57: 15\/16 areas ok, unreadable: plugins\(403\) -> snap\/PROD\/120\/20261205-101500-rev57$/u);
  // preview: preview paths, no app.json
  const preview = mock(appRoutes());
  const previewRoutes = Object.fromEntries(Object.entries(appRoutes()).map(([p, v]) => [p.replace("/k/v1/", "/k/v1/preview/"), v]));
  const pv = mock(previewRoutes);
  const pvResult = await takeSnapshot({ client: pv.client, app: "120", preview: true, appRoot: path.join(tmp, "snap", "PROD", "120") });
  assert.ok(pv.calls.every((call) => call.path.startsWith("/k/v1/preview/")));
  assert.equal(JSON.parse(await readFile(path.join(pvResult.dir, "manifest.json"), "utf8")).source, "preview");
  assert.equal(preview.calls.length, 0);
  ok("snapshot: files + sha256 manifest + unreadable(403) + GET only + concurrency <= 4 + preview paths + summary line");

  // loadSnapshot verifies hashes
  const loaded = await loadSnapshot(result.dir);
  assert.equal(loaded.manifest.app, "120");
  await writeFile(path.join(result.dir, "layout.json"), "{}\n");
  await assert.rejects(loadSnapshot(result.dir), /does not match its manifest hash/u);
  ok("loadSnapshot detects a changed file");
}

// --- readAppAreas rethrows non-HTTP errors that are not transport errors; unknown app id rejected ---
await assert.rejects(readAppAreas({ client: mock({}).client, app: "x" }), /positive integer/u);

// --- diff ---
{
  const base = (await readAppAreas({ client: mock(appRoutes()).client, app: "120" })).data;
  const next = structuredClone(base);
  next["form-fields.json"].revision = "58";
  next["form-fields.json"].properties.Notes = { type: "MULTI_LINE_TEXT", code: "Notes" };
  delete next["form-fields.json"].properties.Qty;
  next["form-fields.json"].properties.Title.label = "Changed";
  next["views.json"].views.All.sort = "$id desc";
  next["layout.json"].layout = [{ type: "ROW", fields: [] }];
  const diff = diffAreas(base, next);
  assert.deepEqual(diff.areas["form-fields.json"], { added: ["Notes"], removed: ["Qty"], changed: ["Title"] });
  assert.deepEqual(diff.areas["views.json"], { added: [], removed: [], changed: ["All"] });
  assert.deepEqual(diff.areas["layout.json"], { changed: true, changedKeys: ["layout"] });
  assert.deepEqual(diff.areas["reports.json"], { added: [], removed: [], changed: [] });
  assert.deepEqual(diff.areas["process-management.json"], { changed: false });
  const summary = diffSummary(diff, "app 120 rev 57 -> live");
  assert.match(summary, /^app 120 rev 57 -> live: 3 area\(s\) changed/u);
  assert.match(summary, /form-fields: \+1 \(Notes\) -1 \(Qty\) ~1 \(Title\)/u);
  assert.equal(diffSummary(diffAreas(base, structuredClone(base)), "x").split("\n")[0], "x: no difference");
  const missing = structuredClone(next);
  delete missing["plugins.json"];
  assert.ok(diffAreas({ ...base, "plugins.json": {} }, missing).skipped.includes("plugins.json"));
  ok("diff: field add/remove/change, views change, layout change, revision ignored, unreadable area skipped");
}

// --- records backup ---
{
  const records = Array.from({ length: 1200 }, (_, index) => ({ $id: { value: String(index + 1) }, Title: { value: `T${index}` } }));
  const routes = {
    "/k/v1/records.json": (url) => {
      const query = url.searchParams.get("query");
      const limit = /limit (\d+)/u.exec(query)[1];
      const offset = Number(/offset (\d+)/u.exec(query)?.[1] ?? 0);
      return [200, { totalCount: String(records.length), records: records.slice(offset, offset + Number(limit)) }];
    },
  };
  const { client, calls } = mock(routes);
  const out = await writeRecordsBackup({ client, app: "120", query: 'Status in ("Open")', fields: ["Title"], profile: "PROD", role: "production", origin, backupRoot: path.join(tmp, "backups", "PROD") });
  assert.equal(out.count, 1200);
  const text = await readFile(out.file, "utf8");
  assert.equal(out.sha256, sha(text));
  assert.equal(JSON.parse(text).records.length, 1200);
  assert.ok(calls.every((call) => call.method === "GET"));
  assert.ok(calls.some((call) => /fields%5B0%5D=Title|fields\[0\]=Title/u.test(call.path)));
  assert.equal(calls.length, 4, "1 size probe + 3 pages of 500");
  await assert.rejects(readRecordsForBackup({ client: mock({ "/k/v1/records.json": [200, { totalCount: String(MAX_BACKUP_RECORDS + 1), records: [] }] }).client, app: "120" }), /Backup refused: 10001 records/u);
  await assert.rejects(readRecordsForBackup({ client, app: "120", query: "a = 1 limit 5" }), /limit\/offset/u);
  ok("records:backup pages, writes a hashed file, refuses > 10,000 records");
}

// --- ticket checkpoint: snapshots + records backup stored in limits ---
{
  const routes = { ...appRoutes(), "/k/v1/records.json": [200, { totalCount: "1", records: [{ $id: { value: "1" } }] }] };
  const { client } = mock(routes);
  const cp = await checkpointForTicket({
    client, apps: ["120", "121"], snapshotRoot: path.join(tmp, "p", "snapshots", "PROD"), backupRoot: path.join(tmp, "p", "backups", "PROD"),
    recordsQuery: "Status = \"Open\"", profile: "PROD", role: "production", origin, relativeTo: tmp,
  });
  assert.deepEqual(Object.keys(cp.snapshots), ["120", "121"]);
  assert.match(cp.snapshots["120"].dir, /^p\/snapshots\/PROD\/120\/\d{8}-\d{6}-rev57$/u);
  assert.match(cp.snapshots["120"].manifestSha256, /^[a-f0-9]{64}$/u);
  assert.equal(cp.snapshots["120"].revision, "57");
  assert.match(cp.recordsBackup["121"], /^[a-f0-9]{64}$/u);
  assert.equal(cp.results[0].unreadable[0].area, "plugins", "unreadable areas are reported, not fatal");
  const record = buildAuthorizationRecord({
    operation: "mcp.change", project: "p", tenantOrigin: origin, environment: "production", profile: "PROD", mcpApps: ["120", "121"],
    mcpTools: ["kintone-update-records"], approvalReference: "fixture", snapshots: cp.snapshots, recordsBackup: cp.recordsBackup,
  });
  assert.deepEqual(record.limits.snapshots["121"], cp.snapshots["121"]);
  assert.deepEqual(record.limits.recordsBackup, cp.recordsBackup);
  const base = { operation: "mcp.change", project: "p", tenantOrigin: origin, environment: "production", profile: "PROD", mcpApps: ["120"], mcpTools: ["kintone-update-records"], approvalReference: "x" };
  assert.throws(() => buildAuthorizationRecord({ ...base, recordsBackup: { 999: "a".repeat(64) } }), /listed Apps/u);
  assert.throws(() => buildAuthorizationRecord({ ...base, recordsBackup: { 120: "nothash" } }), /sha256/u);
  assert.throws(() => buildAuthorizationRecord({ ...base, snapshots: { 120: { dir: "x", manifestSha256: "bad" } } }), /snapshots must be/u);
  ok("ticket checkpoint: per-App snapshot {dir, manifestSha256, revision} + recordsBackup stored in limits; bad shapes rejected");
}

// --- fixture project for mutation contexts (revert, REST audit) ---
const root = path.join(tmp, "kit");
const slug = "wp3-fixture";
for (const dir of ["input", "private/authorization", "analysis", "output", "history"]) await mkdir(path.join(root, "projects", slug, dir), { recursive: true });
await writeFile(path.join(root, "projects", slug, "PROJECT.md"), "# fixture\n");
await writeFile(path.join(root, "projects", slug, "TEAM-NOTES.md"), "# notes\n");
await bootstrapState(root, { slug, projectType: "demo", entryRoute: "demo-fast-track", displayName: "WP3 fixture", objective: "fixture" });
async function revertContext(apps = ["12", "13"], operation = "app.revert") {
  const file = `${operation.replace(".", "-")}-${apps.join("_")}-${Math.random().toString(36).slice(2, 7)}.json`;
  const approvalPath = path.join(root, "projects", slug, "private", "authorization", file);
  const record = {
    ...buildAuthorizationRecord({ operation, project: slug, tenantOrigin: origin, environment: "test", approvalReference: "fixture-approval", deployApps: apps }),
  };
  await writeFile(approvalPath, `${JSON.stringify(record)}\n`);
  return loadMutationAuthorization({ repositoryRoot: root, project: slug, authorizationFile: file, tenantOrigin: origin, environment: "test", operation });
}

// --- preview revert ---
{
  const posts = [];
  const routes = {
    "/k/v1/preview/app/deploy.json": (url, init) => {
      if (init.method === "POST") { posts.push(JSON.parse(init.body)); return [200, {}]; }
      return [200, { apps: [...url.searchParams.values()].map((app) => ({ app, status: "SUCCESS" })) }];
    },
  };
  const context = await revertContext();
  const { client } = mock(routes, { extra: { mutationContext: context, allowApiToken: false } });
  const result = await revertApps({ client, apps: ["12", "13"], wait: async () => {} });
  assert.equal(result.ok, true);
  assert.deepEqual(posts, [{ apps: [{ app: "12" }, { app: "13" }], revert: true }]);
  // the guard only allows that exact body
  const bad = [
    { apps: [{ app: "12" }] },
    { apps: [{ app: "12" }], revert: true, extra: 1 },
    { apps: [{ app: "99" }], revert: true },
    { apps: [{ app: "12", revision: "3" }], revert: true },
    { apps: [{ app: "12" }], revert: false },
  ];
  for (const body of bad) await assert.rejects(client.request("/k/v1/preview/app/deploy.json", { method: "POST", body }), /app\.revert only allows/u);
  await assert.rejects(client.request("/k/v1/preview/app/views.json", { method: "PUT", body: { app: "12" } }), /app\.revert only allows/u);
  assert.equal(posts.length, 1, "no refused body reached the network");
  // an app.deploy authorization still refuses revert; a revert authorization cannot deploy
  const deployContext = await revertContext(["12"], "app.deploy");
  const deployClient = mock(routes, { extra: { mutationContext: deployContext, allowApiToken: false } }).client;
  await assert.rejects(deployClient.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "12" }], revert: true } }), /Deploy with revert is refused/u);
  await assert.rejects(client.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "12", revision: "1" }] } }), /app\.revert only allows/u);
  ok("preview revert: only POST deploy.json {apps:[{app}],revert:true} under app.revert; app.deploy still refuses revert");

  // --- REST audit: mutation logged (allow ok + deny), no secrets, no body, chain verifies ---
  const auditDir = path.join(root, "projects", slug, "private", "audit");
  const files = await readdir(auditDir);
  assert.equal(files.length, 1);
  const lines = (await readFile(path.join(auditDir, files[0]), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.decision === "allow" && line.result === "ok" && line.channel === "rest" && line.tool === "POST /k/v1/preview/app/deploy.json"));
  assert.ok(lines.some((line) => line.decision === "deny"));
  assert.deepEqual(lines[0].apps, ["12", "13"]);
  assert.match(lines[0].ticketSha256, /^[a-f0-9]{64}$/u);
  const raw = await readFile(path.join(auditDir, files[0]), "utf8");
  assert.doesNotMatch(raw, /fixture-password|fixture-user|X-Cybozu|"revert"/u);
  assert.equal(verifyAuditDirectory(auditDir).ok, true);
  ok("REST mutations are audited (allow/deny), no secrets or bodies, hash chain verifies");
}

// --- limiter ---
{
  assert.equal(resolveConcurrency({}), 4);
  assert.equal(resolveConcurrency({ KE_MAX_CONCURRENCY: "7" }), 7);
  assert.equal(resolveConcurrency({ KE_MAX_CONCURRENCY: "50" }), 10);
  assert.equal(resolveConcurrency({ KE_MAX_CONCURRENCY: "0" }), 4);
  assert.equal(resolveConcurrency({ KE_MAX_CONCURRENCY: "abc" }), 4);
  for (const [limit, expected] of [[undefined, 4], [2, 2], [50, 10]]) {
    const { client, state } = mock({ "/k/v1/app.json": [200, {}] }, { delay: 8, extra: limit === undefined ? {} : { maxConcurrency: limit } });
    await Promise.all(Array.from({ length: 25 }, () => client.request("/k/v1/app.json?id=1")));
    assert.ok(state.peak <= expected, `limit ${expected}: peak ${state.peak}`);
    assert.ok(state.peak >= Math.min(expected, 2), `limit ${expected}: peak ${state.peak} too low`);
  }
  ok("REST limiter never exceeds N (default 4, KE_MAX_CONCURRENCY clamped to 10)");
}

// --- GET-only retry with backoff 500ms -> 1s -> 2s ---
{
  const sleeps = [];
  let attempts = 0;
  const { client, calls } = mock({ "/k/v1/app.json": () => { attempts += 1; return attempts < 4 ? [429, { code: "GAIA_TM12", message: "slow down" }] : [200, { appId: "1" }]; } }, { retries: 3, extra: { sleep: async (ms) => { sleeps.push(ms); }, retryDelayMs: 500 } });
  assert.deepEqual(await client.request("/k/v1/app.json?id=1"), { appId: "1" });
  assert.deepEqual(sleeps, [500, 1000, 2000]);
  assert.equal(calls.length, 4);
  // default policy: 3 retries on 503
  const sleeps2 = [];
  const always503 = mock({ "/k/v1/app.json": [503, {}] }, { retries: undefined, extra: { sleep: async (ms) => { sleeps2.push(ms); } } });
  const failing = createKintoneRestClient({ env, fetchImpl: async () => reply(503, {}), sleep: async (ms) => { sleeps2.push(ms); } });
  await assert.rejects(failing.request("/k/v1/app.json?id=1"), /HTTP 503/u);
  assert.deepEqual(sleeps2, [500, 1000, 2000], "defaults: 500ms doubling, 3 retries");
  assert.equal(always503.calls.length, 0);
  // writes are never auto-retried
  let posts = 0;
  const context = await revertContext();
  const writer = createKintoneRestClient({
    env, allowApiToken: false, mutationContext: context, sleep: async () => {},
    fetchImpl: async () => { posts += 1; return reply(429, {}); },
  });
  await assert.rejects(writer.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "12" }], revert: true } }), /HTTP 429/u);
  assert.equal(posts, 1, "POST is not retried");
  ok("GET retried on 429/503 (500ms, 1s, 2s); POST never retried");
}

// --- deploy poll backoff + timeout is not success ---
{
  const routes = (statusFor) => ({
    "/k/v1/preview/app/settings.json": [200, { revision: "3" }],
    "/k/v1/app/settings.json": [200, { revision: "2" }],
    "/k/v1/preview/app/deploy.json": (url, init) => (init.method === "POST" ? [200, {}] : [200, { apps: [...url.searchParams.values()].map((app) => ({ app, status: statusFor() })) }]),
  });
  const deployContext = await revertContext(["12"], "app.deploy");
  const waits = [];
  let polls = 0;
  const { client } = mock(routes(() => (++polls >= 7 ? "SUCCESS" : "PROCESSING")), { extra: { mutationContext: deployContext, allowApiToken: false } });
  const done = await deployApps({ client, apps: ["12"], wait: async (ms) => { waits.push(ms); } });
  assert.equal(done.ok, true);
  assert.deepEqual(waits, [1000, 2000, 4000, 8000, 10000, 10000]);
  assert.equal(DEPLOY_TIMEOUT_MS, 300_000, "5 minute default timeout");
  let clock = 0;
  const stuck = mock(routes(() => "PROCESSING"), { extra: { mutationContext: deployContext, allowApiToken: false } }).client;
  const timedOut = await deployApps({ client: stuck, apps: ["12"], wait: async (ms) => { clock += ms; }, now: () => clock }).catch((error) => error);
  assert.equal(timedOut.code, "DEPLOY_TIMEOUT");
  assert.match(timedOut.message, /still not final after 300 seconds/u);
  assert.equal(timedOut.results[0].status, "PROCESSING", "timeout is not success");
  ok("deploy poll backs off 1s,2s,4s,8s,10s,10s; 5 minute timeout is an error, not success");
}

// --- F5 fileKey noise, changed keys; F6 --to preview; F7 records backup on production tickets ---
{
  const custom = (fileKey) => ({ revision: "1", desktop: { js: [{ type: "FILE", file: { fileKey, name: "a.js", contentType: "text/javascript", size: "10" } }, { type: "URL", url: "https://x.example/a.js" }], css: [] } });
  const same = diffAreas({ "customization.json": custom("key-live") }, { "customization.json": custom("key-preview") });
  assert.equal(same.areas["customization.json"].changed, false, "fileKey-only difference is not a change");
  assert.equal(diffSummary(same, "x").split("\n")[0], "x: no difference");
  const realSize = custom("k"); realSize.desktop.js[0].file.size = "11";
  assert.equal(diffAreas({ "customization.json": custom("k") }, { "customization.json": realSize }).areas["customization.json"].changed, true);
  const description = diffAreas({ "general-settings.json": { revision: "1", name: "A", description: "old" } }, { "general-settings.json": { revision: "2", name: "A", description: "new" } });
  assert.deepEqual(description.areas["general-settings.json"], { changed: true, changedKeys: ["description"] });
  assert.match(diffSummary(description, "x"), /general-settings: changed \(description\)/u);
  const many = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i]));
  assert.equal(diffAreas({ "a.json": {} }, { "a.json": many }).areas["a.json"].changedKeys.length, 10);
  ok("F5 fileKey is ignored in diff; real changes list their top-level keys (max 10)");

  const { client, calls } = mock(appRoutes());
  await readDiffTarget({ client, app: "120", target: "preview" });
  assert.ok(calls.length > 0 && calls.every((call) => call.method === "GET" && call.path.startsWith("/k/v1/preview/")), "preview target reads /preview/ only");
  const live = mock(appRoutes());
  await readDiffTarget({ client: live.client, app: "120", target: "live" });
  assert.ok(live.calls.every((call) => !call.path.includes("/preview/")));
  await assert.rejects(readDiffTarget({ client, app: "120", target: "later" }), /--to must be live, preview/u);
  ok("F6 app:diff --to preview reads preview settings in memory (GET only); live stays live");

  const tools = ["kintone-update-records", "kintone-update-form-fields"];
  assert.match(recordsBackupProblem({ role: "production", tools, hasBackup: false }), /--records-query '<query>' \(e\.g\. '\$id <= 5'/u);
  assert.equal(recordsBackupProblem({ role: "production", tools, hasBackup: true }), null);
  assert.equal(recordsBackupProblem({ role: "test", tools, hasBackup: false }), null);
  assert.equal(recordsBackupProblem({ role: "production", tools: ["kintone-update-form-fields"], hasBackup: false }), null);
  await assert.rejects(readRecordsForBackup({ client: mock({}).client, app: "120", query: "limit 5" }), /\$id <= 5/u);
  ok("F7 production ticket with update-records needs a records backup (test profile and other tools unaffected)");
}

await rm(tmp, { recursive: true, force: true });
console.log(`Snapshot/diff/backup/revert/limiter tests: ${checks} groups passed.`);
