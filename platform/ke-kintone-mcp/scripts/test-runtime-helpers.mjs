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
