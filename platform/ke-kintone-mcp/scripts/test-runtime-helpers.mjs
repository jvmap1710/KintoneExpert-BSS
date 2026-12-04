import assert from "node:assert/strict";
import {
  toUpdateSettings,
  verifyStagedFile,
} from "./lib/customization-verification.mjs";
import { buildKintoneAuthHeaders, resolveTenantRole } from "./lib/kintone-rest.mjs";
import {
  findRemovedWorkflowItems,
  validateFieldEntityCodes,
  validateProcessConfig,
  verifyProcessSettings,
  validateFirstStatusCreatorField,
  firstStatusFieldEntityWarning,
} from "./lib/process-management-verification.mjs";

const headers = buildKintoneAuthHeaders({
  KINTONE_USERNAME: "admin",
  KINTONE_PASSWORD: "secret",
  KINTONE_BASIC_AUTH_USERNAME: "gateway",
  KINTONE_BASIC_AUTH_PASSWORD: "front-door",
});
assert.equal(
  headers["X-Cybozu-Authorization"],
  Buffer.from("admin:secret").toString("base64"),
);
assert.equal(
  headers.Authorization,
  `Basic ${Buffer.from("gateway:front-door").toString("base64")}`,
);
assert.throws(
  () =>
    buildKintoneAuthHeaders(
      { KINTONE_API_TOKEN: "token" },
      { allowApiToken: false },
    ),
  /requires username\/password/u,
);

const before = {
  revision: "7",
  scope: "ALL",
  desktop: {
    js: [{ type: "URL", url: "https://cdn.example/existing.js" }],
    css: [],
  },
  mobile: { js: [], css: [] },
};
const pending = toUpdateSettings(before);
assert.deepEqual(pending.desktop.js, [
  { type: "URL", url: "https://cdn.example/existing.js" },
]);

const result = verifyStagedFile({
  before,
  after: {
    ...before,
    revision: "8",
    desktop: {
      ...before.desktop,
      js: [
        ...before.desktop.js,
        {
          type: "FILE",
          file: {
            fileKey: "stored-key-different-from-upload-key",
            name: "validation.js",
            contentType: "text/javascript",
            size: "123",
          },
        },
      ],
    },
  },
  target: "desktop",
  fileName: "validation.js",
  fileSize: 123,
  updateRevision: "8",
});
assert.equal(result.file.name, "validation.js");
assert.equal(result.preservedEntries, 1);

const processConfig = validateProcessConfig({
  enable: true,
  states: {
    "Not started": {
      name: "Draft",
      index: 0,
      assignee: { type: "ONE", entities: [] },
    },
    "Pending Manager": {
      name: "Pending Manager",
      index: 1,
      assignee: {
        type: "ONE",
        entities: [
          {
            entity: { type: "FIELD_ENTITY", code: "Approver" },
            includeSubs: false,
          },
        ],
      },
    },
  },
  actions: [
    {
      name: "Submit",
      from: "Draft",
      to: "Pending Manager",
      filterCond: "",
    },
  ],
});
const processResult = verifyProcessSettings({
  expected: processConfig,
  actual: {
    enable: true,
    revision: "12",
    states: {
      Draft: {
        name: "Draft",
        index: "0",
        assignee: { type: "ONE", entities: [] },
      },
      "Pending Manager": {
        name: "Pending Manager",
        index: "1",
        assignee: {
          type: "ONE",
          entities: [
            {
              entity: { type: "FIELD_ENTITY", code: "Approver" },
              includeSubs: false,
            },
          ],
        },
      },
    },
    actions: processConfig.actions,
  },
  updateRevision: "12",
});
assert.equal(processResult.states, 2);
assert.equal(processResult.actions, 1);
validateFieldEntityCodes(processConfig, { Approver: { type: "USER_SELECT" } });
assert.throws(
  () => validateFieldEntityCodes(processConfig, {}),
  /field code does not exist/u,
);
assert.deepEqual(
  findRemovedWorkflowItems(
    {
      states: {
        "Not started": {},
        "Pending Manager": {},
        Rejected: {},
      },
      actions: [
        { name: "Submit", from: "Draft", to: "Pending Manager" },
        { name: "Reject", from: "Pending Manager", to: "Rejected" },
      ],
    },
    processConfig,
  ),
  {
    states: ["Rejected"],
    actions: [
      { name: "Reject", from: "Pending Manager", to: "Rejected" },
    ],
  },
);
assert.throws(
  () =>
    validateProcessConfig({
      ...processConfig,
      actions: [{ name: "Bad", from: "Missing", to: "Draft" }],
    }),
  /unknown from\/to state/u,
);

assert.deepEqual(resolveTenantRole({}), { role: "unknown", valid: true });
assert.deepEqual(resolveTenantRole({ KINTONE_TENANT_ROLE: "  " }), { role: "unknown", valid: true });
for (const role of ["test", "production", "mixed"]) {
  assert.deepEqual(resolveTenantRole({ KINTONE_TENANT_ROLE: role.toUpperCase() }), { role, valid: true });
}
assert.deepEqual(resolveTenantRole({ KINTONE_TENANT_ROLE: "staging" }), { role: "unknown", valid: false });


// --- Read-only access probe (mocked HTTP, no network) ---
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatProbe, parseProbeArguments, probeAppAccess } from "./probe-app-access.mjs";
import { createKintoneRestClient } from "./lib/kintone-rest.mjs";

function mockClient(routes, env = { KINTONE_BASE_URL: "https://t.example.invalid", KINTONE_USERNAME: "u", KINTONE_PASSWORD: "p" }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ method: init.method, path: `${url.pathname}${url.search}` });
    const hit = Object.entries(routes).find(([prefix]) => url.pathname === prefix);
    const [status, body] = hit ? hit[1] : [404, {}];
    return { ok: status < 400, status, url: url.href, text: async () => JSON.stringify(body) };
  };
  return { client: createKintoneRestClient({ env, fetchImpl, maxReadRetries: 0 }), calls };
}
const byName = (outcome, name) => outcome.results.find((entry) => entry.permission === name);

{
  const { client, calls } = mockClient({
    "/k/v1/app.json": [200, { appId: "5", name: "SECRET-APP-NAME" }],
    "/k/v1/app/settings.json": [403, {}],
    "/k/v1/records.json": [200, { records: [{ $id: { value: "42" }, Secret: { value: "TOP-SECRET" } }], totalCount: "7" }],
    "/k/v1/records/acl/evaluate.json": [200, { rights: [{ id: "42", record: { viewable: true, editable: true, deletable: false } }] }],
  });
  const outcome = await probeAppAccess({ client, appId: "5" });
  assert.equal(byName(outcome, "App view").result, "YES");
  assert.equal(byName(outcome, "App management (settings/deploy)").result, "NO");
  assert.equal(byName(outcome, "Record view").result, "YES");
  assert.equal(byName(outcome, "Record edit").result, "YES");
  assert.equal(byName(outcome, "Record delete").result, "NO");
  assert.equal(byName(outcome, "Record add").result, "UNKNOWN");
  assert.equal(byName(outcome, "App create / Space create").result, "UNKNOWN");
  assert.ok(calls.every((call) => call.method === "GET"), "probe must use GET only");
  const text = formatProbe(outcome, { appId: "5", authKind: "username/password" });
  assert.doesNotMatch(text, /TOP-SECRET|SECRET-APP-NAME/u);
  assert.match(text, /7 total/u);
}

{
  const { client, calls } = mockClient({ "/k/v1/app.json": [401, {}] });
  const outcome = await probeAppAccess({ client, appId: "5" });
  assert.equal(outcome.results.length, 1);
  assert.match(outcome.results[0].detail, /authentication failed/u);
  assert.ok(outcome.aborted);
  assert.equal(calls.length, 1);
}

{
  const { client } = mockClient({
    "/k/guest/9/v1/app.json": [200, {}],
    "/k/guest/9/v1/app/settings.json": [200, {}],
    "/k/guest/9/v1/records.json": [200, { records: [], totalCount: "0" }],
  });
  const outcome = await probeAppAccess({ client, appId: "5", guestSpaceId: "9" });
  assert.equal(byName(outcome, "App management (settings/deploy)").result, "YES");
  assert.equal(byName(outcome, "Record edit").result, "UNKNOWN");
  const text = formatProbe(outcome, { appId: "5", guestSpaceId: "9", authKind: "API token" });
  assert.match(text, /limited to its checked permissions/u);
  assert.match(text, /UNKNOWN is not PASS/u);
}

{
  const { client } = mockClient({ "/k/v1/app.json": [404, {}], "/k/v1/app/settings.json": [404, {}], "/k/v1/records.json": [403, {}] });
  const outcome = await probeAppAccess({ client, appId: "5" });
  assert.match(byName(outcome, "App view").detail, /not found/u);
  assert.equal(byName(outcome, "Record view").result, "NO");
}

assert.throws(() => parseProbeArguments(["--approved-read-scope", "x"]), /--app/u);
assert.throws(() => parseProbeArguments(["--app", "5"]), /approved-read-scope/u);
assert.throws(() => parseProbeArguments(["--app", "5", "--approved-read-scope", "r", "--guest-space", "x"]), /guest-space/u);
assert.deepEqual(parseProbeArguments(["--app", "5", "--approved-read-scope", "r"]).appId, "5");
{
  const probeScript = fileURLToPath(new URL("./probe-app-access.mjs", import.meta.url));
  const refused = spawnSync(process.execPath, [probeScript, "--app", "5"], { encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /No tenant call was made/u);
}

console.log("Kintone REST runtime helper tests passed.");

// --- Kintone error-body surfacing (F10) ---
import { KintoneRestError, reportCliError, summarizeKintoneErrorBody } from "./lib/kintone-rest.mjs";
import { buildAuthorizationRecord } from "./lib/authorization-record.mjs";
import { createHash } from "node:crypto";
import { validateNewStateKeys } from "./lib/process-management-verification.mjs";

{
  const kintoneBody = {
    code: "CB_VA01",
    id: "REQ-ID-1",
    message: "Missing or invalid input.",
    errors: {
      "states.New.assignee": { messages: ["must be CREATOR or blank"] },
      "actions[0].filterCond": { messages: ["LOGINUSER() is not allowed"] },
    },
    recordSecret: "must-not-appear",
  };
  const { client } = mockClient({ "/k/v1/preview/app/status.json": [400, kintoneBody] });
  await assert.rejects(
    client.request("/k/v1/preview/app/status.json?app=1"),
    (error) => {
      assert.ok(error instanceof KintoneRestError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "CB_VA01");
      assert.equal(error.kintoneId, "REQ-ID-1");
      assert.deepEqual(error.errors["states.New.assignee"], ["must be CREATOR or blank"]);
      assert.match(error.message, /HTTP 400 \(CB_VA01\): Missing or invalid input\./u);
      assert.match(error.message, /actions\[0\]\.filterCond -> LOGINUSER\(\) is not allowed/u);
      assert.doesNotMatch(JSON.stringify(error), /must-not-appear/u);
      return true;
    },
  );
  // Non-JSON error body still yields a plain status error.
  const plain = createKintoneRestClient({
    env: { KINTONE_BASE_URL: "https://t.example.invalid", KINTONE_USERNAME: "u", KINTONE_PASSWORD: "p" },
    maxReadRetries: 0,
    fetchImpl: async (url) => ({ ok: false, status: 403, url: url.href, text: async () => "<html>no</html>" }),
  });
  await assert.rejects(plain.request("/k/v1/apps.json"), /failed with HTTP 403\./u);
  assert.equal(summarizeKintoneErrorBody({ message: "x".repeat(1000) }).message.length, 303);
  assert.match(
    summarizeKintoneErrorBody({ message: "bad Basic dXNlcjpwYXNz header" }).message,
    /Basic \[redacted\]/u,
  );
  const lines = [];
  const saved = process.exitCode;
  reportCliError(new KintoneRestError("PUT", "/k/v1/x", 400, kintoneBody), (line) => lines.push(line));
  process.exitCode = saved;
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join("\n"), /\n\s+at /u);
}

// --- Network-failure hint (sandbox) ---
{
  const env = { KINTONE_BASE_URL: "https://t.example.invalid", KINTONE_USERNAME: "u", KINTONE_PASSWORD: "p" };
  const netClient = createKintoneRestClient({
    env,
    maxReadRetries: 0,
    fetchImpl: async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    },
  });
  await assert.rejects(netClient.request("/k/v1/apps.json"), (error) => {
    assert.match(error.message, /failed before receiving a response/u);
    assert.match(error.message, /Hint: no network reached the tenant/u);
    assert.doesNotMatch(error.message, /Basic |dTpw/u);
    return true;
  });
  const httpClient = createKintoneRestClient({
    env,
    maxReadRetries: 0,
    fetchImpl: async (url) => ({ ok: false, status: 500, url: url.href, text: async () => "{}" }),
  });
  await assert.rejects(httpClient.request("/k/v1/apps.json"), (error) => {
    assert.doesNotMatch(error.message, /Hint:/u);
    return true;
  });
}

// --- Process rules rejected offline (F20) and first-enable keys (F11) ---
{
  const base = {
    enable: true,
    states: {
      New: { name: "New", index: 0, assignee: { type: "ONE", entities: [] } },
      Done: { name: "Done", index: 1, assignee: { type: "ONE", entities: [] } },
    },
    actions: [{ name: "Finish", from: "New", to: "Done", filterCond: "" }],
  };
  validateProcessConfig(base);
  // F36/F50 resolved: first status = blank or one FIELD_ENTITY on the Created by field; CREATOR refused.
  const withFirst = (entities) => ({
    ...base,
    states: { ...base.states, New: { ...base.states.New, assignee: { type: "ONE", entities } } },
  });
  validateProcessConfig(withFirst([{ entity: { type: "FIELD_ENTITY", code: "Creator" }, includeSubs: false }]));
  assert.throws(
    () => validateProcessConfig(withFirst([{ entity: { type: "CREATOR" }, includeSubs: false }])),
    /must not use a CREATOR[\s\S]*FIELD_ENTITY with the App's Created by field code/u,
  );
  const creatorProps = { Creator: { type: "CREATOR" }, Title: { type: "SINGLE_LINE_TEXT" } };
  validateFirstStatusCreatorField(withFirst([{ entity: { type: "FIELD_ENTITY", code: "Creator" }, includeSubs: false }]), creatorProps);
  validateFirstStatusCreatorField(base, creatorProps);
  assert.throws(
    () => validateFirstStatusCreatorField(withFirst([{ entity: { type: "FIELD_ENTITY", code: "Title" }, includeSubs: false }]), creatorProps),
    /not the App's Created by/u,
  );
  assert.match(
    firstStatusFieldEntityWarning(withFirst([{ entity: { type: "FIELD_ENTITY", code: "Creator" }, includeSubs: false }])),
    /checked at stage time/u,
  );
  // a later status may still use CREATOR
  validateProcessConfig({
    ...base,
    states: {
      ...base.states,
      Done: { ...base.states.Done, assignee: { type: "ONE", entities: [{ entity: { type: "CREATOR" }, includeSubs: false }] } },
    },
  });
  assert.throws(
    () =>
      validateProcessConfig({
        ...base,
        states: {
          ...base.states,
          New: {
            ...base.states.New,
            assignee: { type: "ONE", entities: [{ entity: { type: "USER", code: "a" }, includeSubs: false }] },
          },
        },
      }),
    /first status "New" assignee must be blank/u,
  );
  assert.throws(
    () =>
      validateProcessConfig({
        ...base,
        actions: [{ name: "Finish", from: "New", to: "Done", filterCond: "Assignee in (LOGINUSER())" }],
      }),
    /LOGINUSER/u,
  );
  // never-enabled App: states is null, every status is new so key must equal name
  validateNewStateKeys(base, null);
  assert.throws(
    () => validateNewStateKeys({ states: { "Not started": { name: "New" } } }, null),
    /must equal its name/u,
  );
  validateNewStateKeys({ states: { "Not started": { name: "New" } } }, { "Not started": {} });
  assert.deepEqual(findRemovedWorkflowItems({ states: null, actions: null, enable: false }, base), {
    states: [],
    actions: [],
  });
}

// --- Authorization helper hash (F9) ---
{
  const config = {
    enable: true,
    states: { New: { name: "New", index: 0, assignee: { type: "ONE", entities: [] } } },
    actions: [],
  };
  const record = buildAuthorizationRecord({
    operation: "process-management.stage",
    project: "demo",
    tenantOrigin: "https://t.example.invalid",
    environment: "test",
    appId: "5",
    approvalReference: "chat approval",
    processConfig: config,
    now: Date.parse("2026-12-03T00:00:00Z"),
  });
  assert.equal(record.limits.configSha256, createHash("sha256").update(JSON.stringify(config)).digest("hex"));
  assert.deepEqual(record.limits.removedStates, []);
  assert.equal(record.app, "5");
  assert.equal(record.guestSpace, null);
  assert.equal(record.expiresAt, "2026-12-03T04:00:00.000Z");
  assert.throws(
    () => buildAuthorizationRecord({ operation: "process-management.stage", processConfig: config, validityHours: 99 }),
    /at most 24 hours/u,
  );
  assert.throws(
    () => buildAuthorizationRecord({ operation: "unknown" }),
    /--operation must be/u,
  );
}

// --- Views / reports / plug-ins staging (mocked client, no network) ---
import {
  mergeReports,
  mergeViews,
  stageAppPlugins,
  stageReports,
  stageViews,
  validatePluginsConfig,
  validateReportsConfig,
  verifyReports,
  verifyViews,
  validateViewFields,
  validateViewsConfig,
  sha256Hex as stageSha,
} from "./lib/app-settings-stage.mjs";

{
  const apiRoot = "/k/v1";
  const props = {
    title: { type: "SINGLE_LINE_TEXT" },
    due: { type: "DATE" },
    amount: { type: "NUMBER" },
    rows: { type: "SUBTABLE" },
  };
  const existingViews = {
    "(Assigned to me)": { id: "1", index: "0", type: "LIST", name: "(Assigned to me)", builtinType: "ASSIGNEE", fields: ["title"], filterCond: "", sort: "" },
    Keep: { id: "2", index: "1", type: "LIST", name: "Keep", fields: ["title"], filterCond: "", sort: "due asc" },
  };
  const viewsRaw = { views: { Mine: { index: 2, type: "LIST", fields: ["title", "due"], filterCond: 'title like "a"', sort: "due desc" } } };
  const viewsLimits = (raw, removed = []) => {
    const config = validateViewsConfig(raw);
    return {
      configSha256: stageSha(JSON.stringify(config)),
      viewNames: Object.keys(config.views),
      removedViews: removed,
    };
  };
  // fake preview store implementing GET/PUT with revision bump
  function fakeStore({ views = existingViews, reports = {}, plugins = [], corrupt = false, installed403 = false } = {}) {
    const state = { revision: 10, views: structuredClone(views), reports: structuredClone(reports), plugins: structuredClone(plugins), calls: [] };
    const withId = (map) => Object.fromEntries(Object.entries(map).map(([k, v], i) => [k, { id: String(100 + i), ...v }]));
    return {
      state,
      async request(path, { method = "GET", body } = {}) {
        state.calls.push(`${method} ${path.split("?")[0]}`);
        if (path.includes("form/fields.json")) return { properties: props };
        if (path.startsWith("/k/v1/plugins.json")) {
          if (installed403) throw new KintoneRestError("GET", "/k/v1/plugins.json", 403, { code: "CB_NO02", message: "No privilege." });
          return { plugins: [{ id: "a".repeat(32), name: "A" }, { id: "b".repeat(32), name: "B" }] };
        }
        if (method === "GET" && path.includes("views.json")) return { revision: String(state.revision), views: withId(state.views) };
        if (method === "GET" && path.includes("reports.json")) return { revision: String(state.revision), reports: withId(state.reports) };
        if (method === "GET" && path.includes("app/plugins.json")) return { revision: String(state.revision), plugins: state.plugins };
        if (method === "PUT" && path.endsWith("views.json")) { state.views = structuredClone(body.views); state.revision += 1; if (corrupt) state.views.Mine = { ...state.views.Mine, fields: ["title"] }; return { revision: String(state.revision) }; }
        if (method === "PUT" && path.endsWith("reports.json")) { state.reports = structuredClone(body.reports); state.revision += 1; return { revision: String(state.revision) }; }
        if (method === "POST" && path.endsWith("plugins.json")) { state.plugins.push(...body.ids.map((id) => ({ id, name: id, enabled: true }))); state.revision += 1; return { revision: String(state.revision) }; }
        throw new Error(`unexpected ${method} ${path}`);
      },
    };
  }

  // merge preserves existing views (builtin keeps builtinType, id dropped)
  const merged = mergeViews(existingViews, validateViewsConfig(viewsRaw));
  assert.deepEqual(merged.added, ["Mine"]);
  assert.deepEqual(merged.preserved.sort(), ["(Assigned to me)", "Keep"]);
  assert.equal(merged.views["(Assigned to me)"].builtinType, "ASSIGNEE");
  assert.equal("id" in merged.views.Keep, false);
  assert.throws(() => mergeViews(existingViews, validateViewsConfig({ views: { X: { index: 1, type: "LIST", fields: ["title"] } } })), /index 1 would be used/u);
  assert.throws(() => mergeViews(existingViews, validateViewsConfig({ views: { "(Assigned to me)": { index: 0, type: "LIST", fields: ["title"] } } })), /built-in view/u);
  assert.throws(() => mergeViews(existingViews, validateViewsConfig({ views: { Mine: { index: 2, type: "LIST", fields: ["title"] } }, removeViews: ["Nope"] })), /does not exist/u);

  // offline validation
  assert.throws(() => validateViewsConfig({ views: { A: { index: 1, type: "GANTT" } } }), /LIST, CALENDAR or CUSTOM/u);
  assert.throws(() => validateViewsConfig({ views: { A: { type: "LIST", fields: ["x"] } } }), /explicit non-negative integer index/u);
  assert.throws(() => validateViewsConfig({ views: { A: { index: 1, type: "LIST", fields: ["x"], filterCond: "a = (1" } } }), /unbalanced/u);
  assert.throws(() => validateViewsConfig({ views: { A: { index: 1, type: "LIST", fields: ["x"], filterCond: "a = 1 order by a" } } }), /condition only/u);
  assert.throws(() => validateViewFields(validateViewsConfig({ views: { A: { index: 1, type: "LIST", fields: ["ghost"] } } }), props), /does not exist/u);
  assert.throws(() => validateViewFields(validateViewsConfig({ views: { A: { index: 1, type: "LIST", fields: ["rows"] } } }), props), /cannot display SUBTABLE/u);
  assert.throws(() => validateViewFields(validateViewsConfig({ views: { A: { index: 1, type: "CALENDAR", date: "title", title: "title" } } }), props), /date\/date-time/u);
  validateViewFields(validateViewsConfig({ views: { A: { index: 1, type: "CALENDAR", date: "due", title: "title" }, B: { index: 2, type: "CUSTOM", html: "<div></div>" } } }), props);

  // stageViews: happy path, preservation, removal gate, hash mismatch, read-back failure
  {
    const store = fakeStore();
    const result = await stageViews({ client: store, apiRoot, appId: "5", rawConfig: viewsRaw, limits: viewsLimits(viewsRaw) });
    assert.equal(result.verified, true);
    assert.deepEqual(Object.keys(store.state.views).sort(), ["(Assigned to me)", "Keep", "Mine"]);
    assert.ok(!store.state.calls.some((c) => c.startsWith("POST")));
  }
  {
    const store = fakeStore();
    await assert.rejects(
      stageViews({ client: store, apiRoot, appId: "5", rawConfig: viewsRaw, limits: { ...viewsLimits(viewsRaw), configSha256: "0".repeat(64) } }),
      /does not match the user-approved authorization hash/u,
    );
    assert.equal(store.state.calls.length, 0);
  }
  {
    const removing = { views: viewsRaw.views, removeViews: ["Keep"] };
    for (const [limits, allow, pattern] of [
      [viewsLimits(removing, []), true, /removals do not match/u],
      [viewsLimits(removing, ["Keep"]), false, /--allow-removals/u],
    ]) {
      const store = fakeStore();
      await assert.rejects(stageViews({ client: store, apiRoot, appId: "5", rawConfig: removing, limits, allowRemovals: allow }), pattern);
      assert.ok(!store.state.calls.some((c) => c.startsWith("PUT")), "no write when the removal gate refuses");
    }
    const store = fakeStore();
    const ok = await stageViews({ client: store, apiRoot, appId: "5", rawConfig: removing, limits: viewsLimits(removing, ["Keep"]), allowRemovals: true });
    assert.deepEqual(ok.removed, ["Keep"]);
    assert.equal("Keep" in store.state.views, false);
  }
  {
    const store = fakeStore({ corrupt: true });
    await assert.rejects(
      stageViews({ client: store, apiRoot, appId: "5", rawConfig: viewsRaw, limits: viewsLimits(viewsRaw) }),
      /Views read-back failed\. PUT revision=11; GET revision=11\./u,
    );
  }

  // reports
  const reportRaw = { reports: { ByDue: { index: 1, chartType: "COLUMN", groups: [{ code: "due", per: "MONTH" }], aggregations: [{ type: "SUM", code: "amount" }] } } };
  const existingReports = { Old: { id: "9", index: "0", name: "Old", chartType: "BAR", chartMode: "NORMAL", groups: [{ code: "title" }], aggregations: [{ type: "COUNT" }], filterCond: "", sorts: [{ by: "TOTAL", order: "DESC" }], periodicReport: null } };
  assert.throws(() => validateReportsConfig({ reports: { R: { index: 0, chartType: "RADAR", groups: [], aggregations: [{ type: "COUNT" }] } } }), /chartType/u);
  assert.throws(() => validateReportsConfig({ reports: { R: { index: 0, chartType: "BAR", groups: [], aggregations: [{ type: "SUM" }] } } }), /needs a field code/u);
  {
    const merged = mergeReports(existingReports, validateReportsConfig(reportRaw));
    assert.deepEqual(merged.preserved, ["Old"]);
    assert.equal("periodicReport" in merged.reports.Old, false);
    const cfg = validateReportsConfig(reportRaw);
    const limits = { configSha256: stageSha(JSON.stringify(cfg)), reportNames: ["ByDue"], removedReports: [] };
    const store = fakeStore({ reports: existingReports });
    const result = await stageReports({ client: store, apiRoot, appId: "5", rawConfig: reportRaw, limits });
    assert.equal(result.verified, true);
    assert.deepEqual(Object.keys(store.state.reports).sort(), ["ByDue", "Old"]);
    const bad = { reports: { R: { index: 3, chartType: "PIE", groups: [{ code: "ghost" }], aggregations: [{ type: "COUNT" }] } } };
    const badCfg = validateReportsConfig(bad);
    await assert.rejects(
      stageReports({ client: fakeStore(), apiRoot, appId: "5", rawConfig: bad, limits: { configSha256: stageSha(JSON.stringify(badCfg)), reportNames: ["R"], removedReports: [] } }),
      /does not exist/u,
    );
    const rm = { ...reportRaw, removeReports: ["Old"] };
    const rmCfg = validateReportsConfig(rm);
    const rmLimits = { configSha256: stageSha(JSON.stringify(rmCfg)), reportNames: ["ByDue"], removedReports: ["Old"] };
    const rmStore = fakeStore({ reports: existingReports });
    await assert.rejects(stageReports({ client: rmStore, apiRoot, appId: "5", rawConfig: rm, limits: rmLimits }), /--allow-removals/u);
    assert.ok(!rmStore.state.calls.some((c) => c.startsWith("PUT")));
  }
  // F52: Kintone renumbers indexes from 0 and omits chartMode for PIE
  {
    const mk = (index, name, chartType, extra = {}) => ({ index: String(index), name, chartType, chartMode: "NORMAL", groups: [{ code: "title" }], aggregations: [{ type: "COUNT" }], filterCond: "", sorts: [{ by: "TOTAL", order: "DESC" }], ...extra });
    const expected = { A: mk(1, "A", "COLUMN"), P: mk(2, "P", "PIE") };
    const server = (over = {}) => {
      const { chartMode: _m, ...pie } = mk(1, "P", "PIE");
      return { revision: "11", reports: { A: { id: "1", ...mk(0, "A", "COLUMN") }, P: { id: "2", ...pie }, ...over } };
    };
    assert.equal(verifyReports({ expectedReports: expected, actual: server(), updateRevision: "11" }).reports, 2);
    const bad = (over) => () => verifyReports({ expectedReports: expected, actual: server(over), updateRevision: "11" });
    assert.throws(bad({ A: { id: "1", ...mk(0, "A", "COLUMN", { groups: [{ code: "other" }] }) } }), /does not match/u);
    assert.throws(bad({ A: { id: "1", ...mk(0, "A", "COLUMN", { aggregations: [{ type: "SUM", code: "x" }] }) } }), /does not match/u);
    assert.throws(bad({ A: { id: "1", ...mk(0, "A", "COLUMN", { chartMode: undefined }) } }), /does not match/u);
    assert.throws(bad({ A: { id: "1", ...mk(5, "A", "COLUMN") } }), /order/u);
    const missing = server(); delete missing.reports.P;
    assert.throws(() => verifyReports({ expectedReports: expected, actual: missing, updateRevision: "11" }), /different set/u);
  }

  // F53: views read-back tolerates renumbered indexes and server-filled fields
  {
    const list = (index, over = {}) => ({ index: String(index), type: "LIST", name: "L", fields: ["title"], filterCond: 'title like "a"', sort: "due desc", ...over });
    const custom = (index) => ({ index: String(index), type: "CUSTOM", name: "C", html: "<div></div>", pager: false, device: "DESKTOP" });
    const expected = { L: list(1), C: custom(2) };
    const server = (over = {}) => ({
      revision: "11",
      views: {
        L: { id: "1", ...list(0), device: "DESKTOP" },
        C: { id: "2", ...custom(1), builtinType: undefined, fields: undefined, filterCond: "", sort: "" },
        ...over,
      },
    });
    assert.equal(verifyViews({ expectedViews: expected, actual: server(), updateRevision: "11" }).views, 2);
    const bad = (over) => () => verifyViews({ expectedViews: expected, actual: server(over), updateRevision: "11" });
    assert.throws(bad({ L: { id: "1", ...list(0, { fields: ["other"] }) } }), /does not match/u);
    assert.throws(bad({ L: { id: "1", ...list(0, { sort: "" }) } }), /does not match/u);
    assert.throws(bad({ C: { id: "2", ...custom(1), html: "<p></p>" } }), /does not match/u);
    assert.throws(bad({ L: { id: "1", ...list(5) } }), /order/u);
    const missing = server(); delete missing.views.C;
    assert.throws(() => verifyViews({ expectedViews: expected, actual: missing, updateRevision: "11" }), /different set/u);
  }

  // plug-ins
  {
    const A = "a".repeat(32);
    const B = "b".repeat(32);
    const C = "c".repeat(32);
    assert.throws(() => validatePluginsConfig({ add: ["short"] }), /32-letter/u);
    const limits = (ids) => ({ configSha256: stageSha(JSON.stringify(validatePluginsConfig({ add: ids }))), pluginIds: [...ids].sort() });
    const store = fakeStore({ plugins: [{ id: A, name: "A", enabled: true }] });
    const result = await stageAppPlugins({ client: store, apiRoot, appId: "5", rawConfig: { add: [A, B] }, limits: limits([A, B]) });
    assert.deepEqual(result.added, [B]);
    assert.deepEqual(result.alreadyAdded, [A]);
    const noop = await stageAppPlugins({ client: fakeStore({ plugins: [{ id: A }, { id: B }] }), apiRoot, appId: "5", rawConfig: { add: [A, B] }, limits: limits([A, B]) });
    assert.equal(noop.noChange, true);
    await assert.rejects(
      stageAppPlugins({ client: fakeStore(), apiRoot, appId: "5", rawConfig: { add: [C] }, limits: limits([C]) }),
      /not installed/u,
    );
    const denied = fakeStore({ installed403: true });
    await assert.rejects(
      stageAppPlugins({ client: denied, apiRoot, appId: "5", rawConfig: { add: [B] }, limits: limits([B]) }),
      /HTTP 403[\s\S]*administrator[\s\S]*--skip-installed-check/u,
    );
    assert.ok(!denied.state.calls.some((c) => c.startsWith("POST")));
    const skipped = await stageAppPlugins({ client: denied, apiRoot, appId: "5", rawConfig: { add: [B] }, limits: limits([B]), skipInstalledCheck: true });
    assert.equal(skipped.installedCheck, "skipped");
    // read-back failure: store that drops the new plug-in
    const lossy = fakeStore();
    const realRequest = lossy.request.bind(lossy);
    lossy.request = async (path, options) => {
      const data = await realRequest(path, options);
      return options?.method === "POST" ? data : data;
    };
    lossy.state.plugins = [];
    const original = lossy.request;
    lossy.request = async (path, options = {}) => {
      const out = await original(path, options);
      if (options.method === "POST") lossy.state.plugins = [];
      return out;
    };
    await assert.rejects(
      stageAppPlugins({ client: lossy, apiRoot, appId: "5", rawConfig: { add: [B] }, limits: limits([B]) }),
      /Plug-in read-back failed/u,
    );
  }

  // authorization record binding
  {
    const cfg = validateViewsConfig(viewsRaw);
    const record = buildAuthorizationRecord({
      operation: "views.stage", project: "demo", tenantOrigin: "https://t.example.invalid", environment: "test",
      appId: "5", approvalReference: "chat", viewsConfig: viewsRaw, removedViews: [], now: Date.parse("2026-12-03T00:00:00Z"),
    });
    assert.equal(record.operation, "views.stage");
    assert.equal(record.limits.configSha256, stageSha(JSON.stringify(cfg)));
    assert.deepEqual(record.limits.viewNames, ["Mine"]);
    const pr = buildAuthorizationRecord({
      operation: "app-plugins.stage", project: "demo", tenantOrigin: "https://t.example.invalid", environment: "test",
      appId: "5", approvalReference: "chat", pluginsConfig: { add: ["b".repeat(32), "a".repeat(32)] },
    });
    assert.deepEqual(pr.limits.pluginIds, ["a".repeat(32), "b".repeat(32)]);
    const rr = buildAuthorizationRecord({
      operation: "reports.stage", project: "demo", tenantOrigin: "https://t.example.invalid", environment: "test",
      appId: "5", approvalReference: "chat", reportsConfig: reportRaw, removedReports: ["Old"],
    });
    assert.deepEqual(rr.limits.reportNames, ["ByDue"]);
    assert.deepEqual(rr.limits.removedReports, ["Old"]);
  }
  console.log("Views/reports/plug-ins staging helper tests passed.");
}

// --- F23-F27 regression tests ---
{
  const { validateProcessConfig, findStateKeyMismatches } = await import("./lib/process-management-verification.mjs");
  const { readAppSettings } = await import("./lib/read-app-settings.mjs");
  const { findViewIndexCollisions, mergeViews: mergeV, validateViewsConfig: validateV } = await import("./lib/app-settings-stage.mjs");
  const { checkBaselineBeforeAuthorization } = await import("./lib/authorization-preflight.mjs");
  const mk = (filterCond, key = "New") => ({
    enable: true,
    states: {
      [key]: { name: "New", index: 0, assignee: { type: "ONE", entities: [] } },
      Done: { name: "Done", index: 1, assignee: { type: "ONE", entities: [{ entity: { type: "USER", code: "u" } }] } },
    },
    actions: [{ name: "Finish", from: "New", to: "Done", filterCond }],
  });

  // F23: Status field in an action condition is rejected offline; status names in quotes and other fields are fine
  assert.throws(() => validateProcessConfig(mk('Status in ("New")')), /must not use the Status field/u);
  assert.throws(() => validateProcessConfig(mk('priority = "High" and Status = "New"')), /Status field/u);
  validateProcessConfig(mk('priority = "Status in (x)"'));
  validateProcessConfig(mk('Ticket_Status = "New"'));
  validateProcessConfig(mk(""));

  // F27: key/name mismatch detection + authorize preflight
  assert.deepEqual(findStateKeyMismatches(mk("", "Not started")), [{ key: "Not started", name: "New" }]);
  assert.deepEqual(await checkBaselineBeforeAuthorization({ kind: "process", config: mk(""), client: null }), []);
  const mismatched = mk("", "Not started");
  const processClient = (states) => ({ request: async () => ({ states }) });
  await assert.rejects(
    checkBaselineBeforeAuthorization({ kind: "process", config: mismatched, client: processClient(null), apiRoot: "/k/v1", appId: "5" }),
    /must equal its name/u,
  );
  assert.deepEqual(
    await checkBaselineBeforeAuthorization({ kind: "process", config: mismatched, client: processClient({ "Not started": {} }), apiRoot: "/k/v1", appId: "5" }),
    [],
  );
  const unreadable = await checkBaselineBeforeAuthorization({ kind: "process", config: mismatched, client: null });
  assert.match(unreadable[0], /process:stage/u);

  // F26: occupied index named with next free index; authorize warns
  const existing = { "(Assigned to me)": { id: "1", index: "0", type: "LIST", name: "(Assigned to me)", builtinType: "ASSIGNEE", fields: ["a"] } };
  const cfg = validateV({ views: { New: { index: 0, type: "LIST", fields: ["a"] } } });
  assert.throws(() => mergeV(existing, cfg), /Index 0 is occupied.*next free index is 1/u);
  assert.deepEqual(findViewIndexCollisions(existing, cfg), [{ name: "New", index: "0", occupiedBy: "(Assigned to me)", nextFreeIndex: 1 }]);
  const warned = await checkBaselineBeforeAuthorization({
    kind: "views", config: { views: { New: { index: 0, type: "LIST", fields: ["a"] } } },
    client: { request: async () => ({ views: existing }) }, apiRoot: "/k/v1", appId: "5",
  });
  assert.match(warned[0], /index 0, already occupied by "\(Assigned to me\)".*Next free index: 1/u);
  const unread = await checkBaselineBeforeAuthorization({ kind: "views", config: { views: { New: { index: 1, type: "LIST", fields: ["a"] } } }, client: null });
  assert.match(unread[0], /index collisions are unchecked/u);

  // F25: read-only helpers, mocked client
  const calls = [];
  const fake = (payload) => ({ request: async (path, options) => { calls.push({ path, options }); return payload; } });
  const v = await readAppSettings({ client: fake({ revision: "7", views: { B: { id: "2", index: "1" }, A: { id: "1", index: "0" } } }), kind: "views", appId: "5" });
  assert.equal(calls.at(-1).path, "/k/v1/app/views.json?app=5&lang=default");
  assert.equal(calls.at(-1).options, undefined);
  assert.deepEqual(v.views.map((x) => [x.name, x.id]), [["A", "1"], ["B", "2"]]);
  assert.equal(v.source, "live");
  const r = await readAppSettings({ client: fake({ revision: 3, reports: { R: { id: "9", index: "0" } } }), kind: "reports", appId: "5", preview: true, guestSpaceId: "2" });
  assert.equal(calls.at(-1).path, "/k/guest/2/v1/preview/app/reports.json?app=5&lang=default");
  assert.equal(r.source, "preview");
  assert.equal(r.reports[0].id, "9");
  const pl = await readAppSettings({ client: fake({ revision: "1", plugins: [{ id: "x", name: "P", enabled: true }] }), kind: "plugins", appId: "5" });
  assert.equal(calls.at(-1).path, "/k/v1/app/plugins.json?app=5");
  assert.equal(pl.plugins[0].id, "x");
  await assert.rejects(readAppSettings({ client: fake({}), kind: "views", appId: "x" }), /positive integer/u);
  // F33: installed plug-ins list (mocked fetch/client), pagination and 403
  const { readInstalledPlugins } = await import("./lib/read-app-settings.mjs");
  const pagePaths = [];
  const bigPage = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, name: `N${i}`, version: i }));
  const pager = { request: async (path) => { pagePaths.push(path); return pagePaths.length === 1 ? { plugins: bigPage } : { plugins: [{ id: "last", name: "L", version: "1.2" }] }; } };
  const installedResult = await readInstalledPlugins({ client: pager });
  assert.deepEqual(pagePaths, ["/k/v1/plugins.json?limit=100&offset=0", "/k/v1/plugins.json?limit=100&offset=100"]);
  assert.equal(installedResult.count, 101);
  assert.deepEqual(installedResult.plugins.at(-1), { id: "last", name: "L", version: "1.2" });
  assert.equal(installedResult.plugins[3].version, "3");
  await assert.rejects(
    readInstalledPlugins({ client: { request: async () => { throw Object.assign(new Error("denied"), { status: 403 }); } } }),
    /HTTP 403.*administrator/u,
  );
  console.log("F23-F27 helper tests passed.");
}

// --- ACL read helpers, identity lookup and authorization records (mocked client, no network) ---
{
  const { readAcl, findIdentities } = await import("./lib/read-app-settings.mjs");
  const calls = [];
  const fake = (payload) => ({ request: async (path, options) => { calls.push({ path, options }); return payload; } });
  const live = await readAcl({ client: fake({ revision: 5, rights: [{ entity: { type: "CREATOR", code: null } }] }), kind: "app", appId: "5" });
  assert.equal(calls.at(-1).path, "/k/v1/app/acl.json?app=5");
  assert.equal(calls.at(-1).options, undefined);
  assert.deepEqual([live.source, live.revision, live.count], ["live", "5", 1]);
  await readAcl({ client: fake({ revision: "1", rights: [] }), kind: "field", appId: "5", preview: true });
  assert.equal(calls.at(-1).path, "/k/v1/preview/field/acl.json?app=5");
  await readAcl({ client: fake({ revision: "1", rights: [] }), kind: "record", appId: "5", preview: true, guestSpaceId: "2" });
  assert.equal(calls.at(-1).path, "/k/guest/2/v1/preview/record/acl.json?app=5");
  await assert.rejects(readAcl({ client: fake({}), kind: "nope", appId: "5" }), /--kind/u);
  await assert.rejects(readAcl({ client: fake({}), kind: "app", appId: "x" }), /positive integer/u);

  const users = [
    { code: "a.nguyen", name: "An Nguyen", valid: true, email: "secret@example.invalid" },
    { code: "b.tran", name: "Binh Tran", valid: false },
  ];
  const found = await findIdentities({ client: fake({ users }), name: "nguyen" });
  assert.deepEqual(found.matches, [{ code: "a.nguyen", name: "An Nguyen", valid: true }]);
  assert.doesNotMatch(JSON.stringify(found), /secret@example/u);
  assert.match(calls.at(-1).path, /^\/v1\/users\.json\?size=100&offset=0$/u);
  assert.equal((await findIdentities({ client: fake({ groups: [{ code: "ops", name: "Operations" }] }), type: "group", name: "ops" })).matches[0].code, "ops");
  await assert.rejects(findIdentities({ client: fake({}), name: "a" }), /at least 2 characters/u);
  await assert.rejects(
    findIdentities({ client: { request: async () => { throw Object.assign(new Error("denied"), { status: 403 }); } }, name: "an" }),
    /HTTP 403.*administrator.*Ask the user/u,
  );

  const record = buildAuthorizationRecord({
    operation: "field-acl.stage", project: "p", tenantOrigin: "https://t.example.invalid", environment: "test", appId: "5",
    approvalReference: "ref", aclConfig: { rights: [{ code: "Amount", entities: [{ entity: { type: "GROUP", code: "staff" }, accessibility: "READ" }] }] },
    broadenedEveryone: ["Amount:WRITE"],
  });
  assert.equal(record.operation, "field-acl.stage");
  assert.deepEqual(record.limits.rights, ["Amount|GROUP:staff"]);
  assert.deepEqual(record.limits.removedRights, []);
  assert.deepEqual(record.limits.broadenedEveryone, ["Amount:WRITE"]);
  assert.match(record.limits.configSha256, /^[a-f0-9]{64}$/u);
  assert.throws(() => buildAuthorizationRecord({ operation: "acl.stage", project: "p", tenantOrigin: "https://t.example.invalid", environment: "test", appId: "5", approvalReference: "r" }), /app-acl\.stage/u);
  console.log("ACL read/identity/authorization helper tests passed.");
}
