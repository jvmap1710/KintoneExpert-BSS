// WP6 tests: buildMigration (pure) + runMigratePlan / CLI with fixture snapshot dirs in a temp folder. No network.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildMigration, runMigratePlan } from "./lib/app-migrate.mjs";
import { loadSnapshot, writeSnapshotDir } from "./lib/app-snapshot.mjs";

const tmp = await mkdtemp(path.join(os.tmpdir(), "ke-migrate-"));
let checks = 0;
const ok = (name) => { checks += 1; console.log(`PASS: ${name}`); };
const ent = (type, code) => ({ type, code });

const devData = () => ({
  "app.json": { appId: "1793", name: "Order" },
  "general-settings.json": { revision: "5", name: "Order", icon: { type: "PRESET", key: "APP1" } },
  "form-fields.json": { revision: "5", properties: {
    Title: { type: "SINGLE_LINE_TEXT", code: "Title" },
    Cust: { type: "NUMBER", code: "Cust", lookup: { relatedApp: { app: "1794", code: "" }, relatedKeyField: "k" } },
    Items: { type: "REFERENCE_TABLE", code: "Items", referenceTable: { relatedApp: { app: "1793", code: "" }, condition: {} } },
    Owner: { type: "USER_SELECT", code: "Owner", defaultValue: [ent("USER", "dev.user")], entities: [ent("GROUP", "g-dev")] },
    Grp: { type: "GROUP", code: "Grp" },
    Maker: { type: "CREATOR", code: "Maker" },
  } },
  "layout.json": { revision: "5", layout: [{ type: "GROUP", code: "Grp", layout: [] }] },
  "process-management.json": { revision: "5", enable: true, states: {
    A: { name: "A", index: "0", assignee: { type: "ONE", entities: [{ entity: ent("USER", "dev.user"), includeSubs: false }, { entity: ent("FIELD_ENTITY", "Owner"), includeSubs: false }, { entity: ent("CREATOR", null), includeSubs: false }] } },
  }, actions: [] },
  "app-acl.json": { revision: "5", rights: [{ entity: ent("USER", "dev.user"), appEditable: true }, { entity: ent("CREATOR", null) }, { entity: ent("GROUP", "everyone") }, { entity: ent("ORGANIZATION", "o-dev") }] },
  "field-acl.json": { revision: "5", rights: [{ code: "Title", entities: [{ accessibility: "READ", entity: ent("GROUP", "g-dev") }] }] },
  "record-acl.json": { revision: "5", rights: [{ filterCond: "", entities: [{ entity: ent("USER", "dev.user"), viewable: true }] }] },
  "notifications-general.json": { revision: "5", notifications: [{ entity: ent("USER", "dev.user"), recordAdded: true }] },
  "notifications-per-record.json": { revision: "5", notifications: [{ title: "t", targets: [{ entity: ent("GROUP", "g-dev") }] }] },
  "notifications-reminder.json": { revision: "5", timezone: "Asia/Tokyo", notifications: [{ title: "r", targets: [{ entity: ent("USER", "dev.user") }] }] },
  "actions.json": { revision: "5", actions: { Copy: { name: "Copy", destApp: { app: "1794", code: "" }, entities: [ent("USER", "dev.user")] } } },
  "plugins.json": { revision: "5", plugins: [{ id: "p1" }] },
  "customization.json": { revision: "5", scope: "ALL", desktop: { js: [], css: [] }, mobile: { js: [], css: [] } },
});
const fullMap = () => ({ apps: { 1794: "121" }, users: { "dev.user": "prod.user" }, groups: { "g-dev": "g-prod" }, orgs: { "o-dev": "o-prod" } });
const source = (data = devData(), extra = {}) => ({ manifest: { app: "1793", profile: "DEV", revision: "5", source: "live", unreadable: [], ...extra }, data, customizationFiles: [], manifestSha256: "a".repeat(64) });

// 1. mapping applied everywhere, untouched types kept
{
  const { desired, blocks, risks, counts } = buildMigration({ source: source(), map: fullMap(), targetApp: "120" });
  assert.deepEqual(blocks, []);
  const f = desired["form-fields.json"].properties;
  assert.equal(f.Cust.lookup.relatedApp.app, "121");
  assert.equal(f.Items.referenceTable.relatedApp.app, "120", "self reference -> target app");
  assert.deepEqual(f.Owner.defaultValue, [ent("USER", "prod.user")]);
  assert.deepEqual(f.Owner.entities, [ent("GROUP", "g-prod")]);
  assert.deepEqual(f.Grp, { type: "GROUP", code: "Grp" }, "field group is not an entity");
  assert.deepEqual(desired["layout.json"], devData()["layout.json"]);
  const assignees = desired["process-management.json"].states.A.assignee.entities.map((item) => item.entity);
  assert.deepEqual(assignees, [ent("USER", "prod.user"), ent("FIELD_ENTITY", "Owner"), ent("CREATOR", null)]);
  assert.deepEqual(desired["app-acl.json"].rights.map((r) => r.entity), [ent("USER", "prod.user"), ent("CREATOR", null), ent("GROUP", "everyone"), ent("ORGANIZATION", "o-prod")]);
  assert.equal(desired["field-acl.json"].rights[0].entities[0].entity.code, "g-prod");
  assert.equal(desired["record-acl.json"].rights[0].entities[0].entity.code, "prod.user");
  assert.equal(desired["notifications-general.json"].notifications[0].entity.code, "prod.user");
  assert.equal(desired["notifications-per-record.json"].notifications[0].targets[0].entity.code, "g-prod");
  assert.equal(desired["notifications-reminder.json"].notifications[0].targets[0].entity.code, "prod.user");
  assert.equal(desired["actions.json"].actions.Copy.destApp.app, "121");
  assert.deepEqual(desired["actions.json"].actions.Copy.entities, [ent("USER", "prod.user")]);
  assert.ok(!("app.json" in desired));
  assert.ok(risks.some((risk) => /plug-ins/u.test(risk)));
  assert.ok(counts.apps >= 3 && counts.users >= 5);
  assert.equal(devData()["app-acl.json"].rights[0].entity.code, "dev.user", "input not mutated");
  ok("buildMigration maps App ids, users, groups, orgs; CREATOR/FIELD_ENTITY/everyone/field GROUP untouched");
}

// 2. unmapped -> BLOCK
{
  const map = { apps: {}, users: {}, groups: { "g-dev": "g-prod" }, orgs: {} };
  const { blocks } = buildMigration({ source: source(), map, targetApp: "120" });
  assert.ok(blocks.some((b) => b.kind === "app" && b.app === "1794"));
  assert.ok(blocks.some((b) => b.kind === "USER" && b.code === "dev.user" && b.area === "app-acl.json"));
  assert.ok(blocks.some((b) => b.kind === "ORGANIZATION" && b.code === "o-dev"));
  assert.ok(!blocks.some((b) => b.kind === "GROUP"));
  assert.equal(new Set(blocks.map((b) => JSON.stringify(b))).size, blocks.length, "no duplicates");
  ok("unmapped App/user/org are blocks (with area), mapped group is not");
}

// 3. risks against the target snapshot
{
  const target = { data: { "form-fields.json": { properties: { Title: { type: "SINGLE_LINE_TEXT" }, Extra: { type: "NUMBER" }, Cust: { type: "SINGLE_LINE_TEXT" }, Rec: { type: "RECORD_NUMBER" } } } } };
  const { risks } = buildMigration({ source: source(), map: fullMap(), targetApp: "120", target });
  assert.ok(risks.some((r) => /field Extra .*DELETE.*--allow-field-delete/u.test(r)));
  assert.ok(risks.some((r) => /field Cust: type SINGLE_LINE_TEXT -> NUMBER/u.test(r)));
  assert.ok(!risks.some((r) => /Rec/u.test(r)), "system field ignored");
  ok("risks list field deletions and type changes");
}

// 4. runMigratePlan: writes a snapshot-format dir that loads, plus migrate-plan.md
const privateDir = path.join(tmp, "projects", "demo", "private");
const devDir = path.join(privateDir, "snapshots", "DEV", "1793", "20261201-000000-rev5");
await writeSnapshotDir({ dir: devDir, data: devData(), manifest: { app: "1793", profile: "DEV", role: "test", origin: "https://x.example", revision: "5", source: "live", unreadable: [], skipped: [] } });
const mapFile = path.join(tmp, "map.json");
await writeFile(mapFile, JSON.stringify(fullMap()));
{
  const first = await runMigratePlan({ from: devDir, toProfile: "PROD", toApp: "120", mapFile, privateDir, now: new Date("2026-12-06T01:02:03Z") });
  assert.equal(first.code, 0);
  assert.ok(first.dir.includes(path.join("migrations", "PROD", "120", "20261206-010203")));
  const loaded = await loadSnapshot(first.dir);
  assert.equal(loaded.manifest.source, "migrate");
  assert.equal(loaded.manifest.profile, "PROD");
  assert.equal(loaded.manifest.app, "120");
  assert.equal(loaded.manifest.from.app, "1793");
  assert.equal(loaded.manifest.from.profile, "DEV");
  assert.ok(!("app.json" in loaded.data));
  assert.match(await readFile(path.join(first.dir, "migrate-plan.md"), "utf8"), /no target snapshot[\s\S]*app:snapshot/u);
  // with a prod snapshot: diff + risks in the md
  await writeSnapshotDir({ dir: path.join(privateDir, "snapshots", "PROD", "120", "20261205-000000-rev9"), data: { "form-fields.json": { revision: "9", properties: { Old: { type: "NUMBER", code: "Old" }, Cust: { type: "SINGLE_LINE_TEXT", code: "Cust" } } } }, manifest: { app: "120", profile: "PROD", revision: "9", source: "live", unreadable: [], skipped: [] } });
  const second = await runMigratePlan({ from: devDir, toProfile: "PROD", toApp: "120", mapFile, privateDir, now: new Date("2026-12-06T01:02:04Z") });
  const md = await readFile(path.join(second.dir, "migrate-plan.md"), "utf8");
  assert.match(md, /field Old .*DELETE/u);
  assert.match(md, /field Cust: type SINGLE_LINE_TEXT -> NUMBER/u);
  assert.match(md, /Mapping applied: apps \d+, users \d+/u);
  assert.match(md, /changes to apply vs latest PROD app 120[\s\S]*form-fields: \+5 \([^)]*\) -1 \(Old\)/u, "diff direction: production snapshot -> desired (Old is removed)");
  ok("desired dir loads with loadSnapshot (source migrate, from, hashes) and migrate-plan.md has diff + risks");
}

// 5. blocks -> nothing written, exit code 1 (library and real CLI)
{
  const badMap = path.join(tmp, "bad.json");
  await writeFile(badMap, JSON.stringify({ apps: {}, users: {}, groups: {}, orgs: {} }));
  const before = await readdir(path.join(privateDir, "migrations", "PROD", "120"));
  const lib = await runMigratePlan({ from: devDir, toProfile: "PROD", toApp: "120", mapFile: badMap, privateDir });
  assert.equal(lib.code, 1);
  assert.match(lib.lines.join("\n"), /BLOCKED[\s\S]*dev\.user/u);
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL("./app-migrate-plan.mjs", import.meta.url)), "--from", devDir, "--to-profile", "PROD", "--to-app", "120", "--map", badMap], { encoding: "utf8" });
  assert.equal(cli.status, 1);
  assert.match(cli.stdout, /BLOCKED/u);
  assert.deepEqual(await readdir(path.join(privateDir, "migrations", "PROD", "120")), before);
  await assert.rejects(runMigratePlan({ from: devDir, toProfile: "prod", toApp: "120", mapFile, privateDir }), /--to-profile/u);
  ok("blocked plan writes nothing and exits 1");
}

// 6. customization bodies are carried over
{
  const bytes = Buffer.from("console.log(1);");
  const hash = (await import("node:crypto")).createHash("sha256").update(bytes).digest("hex");
  const dir = path.join(privateDir, "snapshots", "DEV", "1793", "20261202-000000-rev5");
  const data = devData();
  data["customization.json"].desktop.js = [{ type: "FILE", file: { fileKey: "k1", name: "a.js", contentType: "text/javascript", size: String(bytes.length) } }];
  await writeSnapshotDir({ dir, data, customizationFiles: [{ fileKey: "k1", name: "a.js", contentType: "text/javascript", size: String(bytes.length), sha256: hash, path: `files/${hash}.js`, bytes }], manifest: { app: "1793", profile: "DEV", revision: "5", source: "live", unreadable: [], skipped: [] } });
  const result = await runMigratePlan({ from: dir, toProfile: "PROD", toApp: "120", mapFile, privateDir, now: new Date("2026-12-06T02:00:00Z") });
  const loaded = await loadSnapshot(result.dir);
  assert.equal(loaded.customizationFiles.length, 1);
  assert.deepEqual(loaded.customizationFiles[0].bytes, bytes);
  ok("customization file bodies are carried into the desired state");
}

await rm(tmp, { recursive: true, force: true });
console.log(`Migrate-plan tests: ${checks} groups passed.`);
