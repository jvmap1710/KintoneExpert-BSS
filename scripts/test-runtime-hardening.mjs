import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapState,
  validateProject,
} from "./lib/project-state.mjs";
import {
  assertSecureTls,
  buildConnectionProbe,
  createKintoneRestClient,
  KintoneTransportError,
  loadEffectiveConfig,
  loadMutationAuthorization,
  reportConfigConflicts,
  resolveProjectFile,
  validateKintoneBaseUrl,
} from "../platform/ke-kintone-mcp/scripts/lib/kintone-rest.mjs";
import { buildAuthorizationRecord } from "../platform/ke-kintone-mcp/scripts/lib/authorization-record.mjs";
import { toUpdateSettings } from "../platform/ke-kintone-mcp/scripts/lib/customization-verification.mjs";
import {
  buildPlaywrightArgs,
  browserProcessEnv,
  getBrowserBinding,
  resolveBrowserPaths,
  resolveIsolatedBrowserPaths,
} from "../platform/ke-browser-mcp/scripts/launch-playwright.mjs";

const tenantOrigin = "https://fixture-tenant.example";
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appId = "47";
const environment = "test";
const authorizationFile = "fixture-approval.json";
const projectSlug = "runtime-fixture";
const testRoot = await mkdtemp(path.join(os.tmpdir(), "ke-runtime-hardening-"));
const projectPath = path.join(testRoot, "projects", projectSlug);
const authorizationPath = path.join(
  projectPath,
  "private",
  "authorization",
  authorizationFile,
);
const env = {
  KINTONE_BASE_URL: tenantOrigin,
  KINTONE_USERNAME: "fixture-user",
  KINTONE_PASSWORD: "fixture-password-not-real",
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function response(body, { status = 200, url = `${tenantOrigin}/k/v1/fixture.json` } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    text: async () => JSON.stringify(body),
  };
}

const processSettings = {
  enable: true,
  states: {
    Draft: {
      name: "Draft",
      index: 0,
      assignee: { type: "ONE", entities: [] },
    },
  },
  actions: [],
};

function approvalRecord({
  operation = "process-management.stage",
  guestSpace = null,
  revokedAt = null,
  issuedAt = new Date(Date.now() - 60_000).toISOString(),
  expiresAt = new Date(Date.now() + 60_000).toISOString(),
  limits = operation === "process-management.stage"
    ? {
        configSha256: sha256(JSON.stringify(processSettings)),
        removedStates: [],
        removedActions: [],
      }
    : {
        fileName: "validation.js",
        target: "desktop",
        sha256: sha256("fixture customization bytes"),
        maxFileBytes: 1024,
        replaceExisting: false,
      },
} = {}) {
  return {
    version: 1,
    status: "approved",
    taskMode: "approved-write",
    readOnly: false,
    revokedAt,
    issuedAt,
    expiresAt,
    project: projectSlug,
    tenantOrigin,
    environment,
    app: appId,
    guestSpace,
    operation,
    approvalReference: "fixture-only-test-plan-approval",
    limits,
  };
}

async function saveApproval(record) {
  await writeFile(authorizationPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

async function loadApproval(record, { now } = {}) {
  await saveApproval(record);
  return loadMutationAuthorization({
    repositoryRoot: testRoot,
    project: projectSlug,
    authorizationFile,
    tenantOrigin,
    environment,
    appId,
    guestSpaceId: record.guestSpace,
    operation: record.operation,
    now,
  });
}

async function createFixtureProject(slug) {
  const targetProjectPath = path.join(testRoot, "projects", slug);
  await mkdir(path.join(testRoot, "projects"), { recursive: true });
  for (const directory of ["input", "private", "analysis", "output", "history"]) {
    await mkdir(path.join(targetProjectPath, directory), { recursive: true });
  }
  await mkdir(path.join(targetProjectPath, "private", "authorization"), {
    recursive: true,
  });
  await writeFile(path.join(targetProjectPath, "PROJECT.md"), "# Runtime fixture\n", "utf8");
  await writeFile(path.join(targetProjectPath, "TEAM-NOTES.md"), "# Fixture notes\n", "utf8");
  await bootstrapState(testRoot, {
    slug,
    projectType: "demo",
    entryRoute: "demo-fast-track",
    displayName: "Runtime Fixture",
    objective: "Synthetic local runtime regression fixture",
  });
  assert.deepEqual(await validateProject(testRoot, slug), []);
  return targetProjectPath;
}

await createFixtureProject(projectSlug);

try {
  const envFilePath = path.join(testRoot, ".env.fixture");
  await writeFile(
    envFilePath,
    `${"KINTONE_BASE_URL"}=https://file-tenant.example\n${"KINTONE" + "_PASSWORD"}=file-password\n`,
    "utf8",
  );
  const effective = await loadEffectiveConfig({
    env: {
      KINTONE_BASE_URL: tenantOrigin,
      KINTONE_PASSWORD: "inherited-password",
    },
    envFilePath,
  });
  assert.equal(effective.values.KINTONE_BASE_URL, tenantOrigin);
  assert.equal(effective.values.KINTONE_PASSWORD, "inherited-password");
  assert.deepEqual(effective.conflictingKeys, ["KINTONE_BASE_URL", "KINTONE_PASSWORD"]);
  let conflictMessage = "";
  reportConfigConflicts(effective, (message) => (conflictMessage += message));
  assert.match(conflictMessage, /KINTONE_BASE_URL, KINTONE_PASSWORD/u);
  assert.doesNotMatch(conflictMessage, /inherited-password|file-password/u);

  assert.equal(validateKintoneBaseUrl(tenantOrigin).origin, tenantOrigin);
  for (const unsafeUrl of [
    "http://fixture-tenant.example",
    "https://user:pass@fixture-tenant.example",
    "https://fixture-tenant.example/k",
    "https://fixture-tenant.example/?token=secret",
    "https://fixture-tenant.example/#credential",
  ]) {
    assert.throws(() => validateKintoneBaseUrl(unsafeUrl));
  }
  assert.throws(() => assertSecureTls({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), /certificate verification/u);

  assert.throws(
    () => buildConnectionProbe({ env: { KINTONE_API_TOKEN: "fixture-token" } }),
    /requires --app/u,
  );
  assert.throws(
    () =>
      buildConnectionProbe({
        env: { KINTONE_USERNAME: "fixture-user", KINTONE_PASSWORD: "fixture-password" },
        guestSpaceId: "15",
      }),
    /requires an explicit --app scope/u,
  );
  assert.deepEqual(
    buildConnectionProbe({
      env: { KINTONE_API_TOKEN: "fixture-token" },
      appId: "47",
      guestSpaceId: "15",
    }),
    {
      authKind: "API token",
      path: "/k/guest/15/v1/app.json?id=47",
      appId: "47",
      guestSpaceId: "15",
    },
  );
  const connectionScript = path.join(
    repositoryRoot,
    "platform",
    "ke-kintone-mcp",
    "scripts",
    "test-connection.mjs",
  );
  const gatedConnection = spawnSync(
    process.execPath,
    [connectionScript, "--environment", "test"],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        WINDIR: process.env.WINDIR,
      },
    },
  );
  assert.equal(gatedConnection.status, 1);
  assert.match(gatedConnection.stderr, /No tenant call was made/u);

  assert.equal(getBrowserBinding({}), null);
  for (const invalid of [{ KE_PROJECT_SLUG: projectSlug }, { KE_BROWSER_IDENTITY: "engineer" },
    { KE_PROJECT_SLUG: "", KE_BROWSER_IDENTITY: "" },
    { KE_PROJECT_SLUG: "../escape", KE_BROWSER_IDENTITY: "engineer" }]) {
    assert.throws(() => getBrowserBinding(invalid));
  }
  const isolated = await resolveIsolatedBrowserPaths({ repositoryRoot: testRoot });
  const isolatedSecond = await resolveIsolatedBrowserPaths({ repositoryRoot: testRoot });
  assert.notEqual(isolated.evidenceDirectory, isolatedSecond.evidenceDirectory);
  assert.equal(path.dirname(isolated.evidenceDirectory), await realpath(path.join(testRoot, ".tmp", "browser-output")));
  assert(buildPlaywrightArgs(isolated).includes("--isolated"));
  assert(!buildPlaywrightArgs(isolated).includes("--user-data-dir"));
  assert.deepEqual(browserProcessEnv({ PATH: "fixture-path", PLAYWRIGHT_MCP_STORAGE_STATE: "secret", PLAYWRIGHT_MCP_CDP_ENDPOINT: "foreign", playwright_mcp_user_data_dir: "other-profile" }), { PATH: "fixture-path" });
  const freshBrowserRoot = path.join(testRoot, "fresh-browser-install");
  await mkdir(freshBrowserRoot);
  const freshBrowser = await resolveIsolatedBrowserPaths({ repositoryRoot: freshBrowserRoot });
  assert(buildPlaywrightArgs(freshBrowser).includes("--isolated"));
  await assert.rejects(readFile(path.join(freshBrowserRoot, ".codex", "ke-active-project.json")), { code: "ENOENT" });
  const unsafeRoot = path.join(testRoot, "unsafe-browser-root");
  await mkdir(unsafeRoot);
  await symlink(path.join(testRoot, ".tmp"), path.join(unsafeRoot, ".tmp"), process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(resolveIsolatedBrowserPaths({ repositoryRoot: unsafeRoot }), /non-symlink|canonical/u);
  assert.deepEqual(
    getBrowserBinding({
      KE_PROJECT_SLUG: projectSlug,
      KE_BROWSER_IDENTITY: "project-analyst",
    }),
    { projectSlug, identity: "project-analyst" },
  );
  const secondProjectSlug = "runtime-fixture-two";
  await createFixtureProject(secondProjectSlug);
  const browserPaths = await Promise.all([
    resolveBrowserPaths({
      repositoryRoot: testRoot,
      projectSlug,
      identity: "project-analyst",
    }),
    resolveBrowserPaths({
      repositoryRoot: testRoot,
      projectSlug,
      identity: "project-reviewer",
    }),
    resolveBrowserPaths({
      repositoryRoot: testRoot,
      projectSlug: secondProjectSlug,
      identity: "project-analyst",
    }),
  ]);
  assert.equal(new Set(browserPaths.map((item) => item.profileDirectory)).size, 3);
  assert.equal(new Set(browserPaths.map((item) => item.evidenceDirectory)).size, 3);
  assert(browserPaths[0].profileDirectory.includes(`${projectSlug}${path.sep}private`));
  assert(browserPaths[2].profileDirectory.includes(`${secondProjectSlug}${path.sep}private`));
  assert(buildPlaywrightArgs(browserPaths[0]).includes(browserPaths[0].profileDirectory));
  assert(buildPlaywrightArgs(browserPaths[0]).includes(browserPaths[0].evidenceDirectory));
  const linkedProfilePath = path.join(
    projectPath,
    "private",
    "browser-profiles",
    "project-linked",
  );
  const externalProfilePath = path.join(testRoot, "external-browser-profile");
  await mkdir(externalProfilePath, { recursive: true });
  await symlink(
    externalProfilePath,
    linkedProfilePath,
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(
    resolveBrowserPaths({
      repositoryRoot: testRoot,
      projectSlug,
      identity: "project-linked",
    }),
    /must not use symlinks/u,
  );
  await assert.rejects(
    readFile(path.join(testRoot, ".codex", "ke-active-project.json")),
    { code: "ENOENT" },
  );

  const codexConfig = await readFile(
    path.join(repositoryRoot, ".codex", "config.toml"),
    "utf8",
  );
  const kintoneConfig = codexConfig.match(
    /\[mcp_servers\.kintone\]([\s\S]*?)(?=\n\[|$)/u,
  )?.[1];
  assert(kintoneConfig, "Kintone MCP server config must be present");
  assert.doesNotMatch(kintoneConfig, /^\s*(?:enabled_tools|disabled_tools)\s*=/mu,
    "Fresh Kintone config exposes upstream tools without staged allowlist changes");
  assert.match(kintoneConfig, /default_tools_approval_mode\s*=\s*"writes"/u);
  assert.match(kintoneConfig, /not per-App\/account enforcement/u);
  for (const server of ["kintone", "playwright", "chrome-devtools"]) {
    const section = codexConfig.match(new RegExp(`\\[mcp_servers\\.${server}\\]([\\s\\S]*?)(?=\\n\\[|$)`, "u"))?.[1];
    assert(section, `${server} must be configured from the initial installation`);
    assert.match(section, /default_tools_approval_mode\s*=\s*"writes"/u);
    assert.doesNotMatch(section, /^\s*(?:enabled_tools|disabled_tools)\s*=/mu);
  }

  let fetchCalls = [];
  const readonlyClient = createKintoneRestClient({
    env,
    fetchImpl: async (url, options) => {
      fetchCalls.push({ url: String(url), options });
      return response({ appId });
    },
    maxReadRetries: 0,
  });
  await assert.rejects(
    readonlyClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: { app: appId },
    }),
    /read-only by default/u,
  );
  await assert.rejects(readonlyClient.request("https://other.example/k/v1/apps.json"), /origin-relative/u);
  await assert.rejects(
    readonlyClient.request("/k/v1/apps.json", {
      headers: { "X-Cybozu-API-Token": "override" },
    }),
    /Caller-supplied .* header is forbidden/u,
  );
  assert.equal(fetchCalls.length, 0);

  const redirectClient = createKintoneRestClient({
    env,
    fetchImpl: async (_url, options) => {
      fetchCalls.push({ options });
      return response({ message: "fixture secret echo" }, { url: "https://other.example/redirect" });
    },
    maxReadRetries: 0,
  });
  await assert.rejects(
    redirectClient.request("/k/v1/apps.json"),
    (error) =>
      error instanceof KintoneTransportError &&
      /changed origin/u.test(error.message) &&
      !error.message.includes("fixture secret echo"),
  );
  assert.equal(fetchCalls.at(-1).options.redirect, "error");

  let readAttempts = 0;
  const retryClient = createKintoneRestClient({
    env,
    fetchImpl: async () => {
      readAttempts += 1;
      return readAttempts === 1
        ? response({}, { status: 503 })
        : response({ apps: [{ appId }] });
    },
    maxReadRetries: 1,
    retryDelayMs: 1,
  });
  assert.deepEqual(await retryClient.request("/k/v1/apps.json?limit=1"), {
    apps: [{ appId }],
  });
  assert.equal(readAttempts, 2);

  const bodyTimeoutClient = createKintoneRestClient({
    env,
    timeoutMs: 15,
    maxReadRetries: 0,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: `${tenantOrigin}/k/v1/apps.json`,
      text: () => new Promise(() => {}),
    }),
  });
  await assert.rejects(
    bodyTimeoutClient.request("/k/v1/apps.json"),
    (error) => error instanceof KintoneTransportError && error.code === "ETIMEDOUT",
  );

  const processRecord = approvalRecord();
  const processContext = await loadApproval(processRecord);
  assert.equal(Object.isFrozen(processContext.limits), true);
  assert.equal(Object.isFrozen(processContext.limits.removedStates), true);
  assert.equal(Object.isFrozen(processContext.limits.removedActions), true);
  assert.throws(() => processContext.limits.removedStates.push("Injected"), TypeError);
  let processWriteCount = 0;
  const processClient = createKintoneRestClient({
    env,
    mutationContext: processContext,
    maxReadRetries: 0,
    fetchImpl: async (_url, options) => {
      processWriteCount += 1;
      assert.equal(options.method, "PUT");
      assert.equal(options.redirect, "error");
      return response({ revision: "4" });
    },
  });
  const processBody = { app: appId, revision: "3", ...processSettings };
  assert.deepEqual(
    await processClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: processBody,
    }),
    { revision: "4" },
  );
  assert.equal(processWriteCount, 1);

  // Helper-generated record loads under the same checks and carries the stage hash.
  const { buildAuthorizationRecord } = await import(
    "../platform/ke-kintone-mcp/scripts/lib/authorization-record.mjs"
  );
  const helperRecord = buildAuthorizationRecord({
    operation: "process-management.stage",
    project: projectSlug,
    tenantOrigin,
    environment,
    appId,
    approvalReference: "fixture-only-helper-approval",
    processConfig: processSettings,
  });
  const helperContext = await loadApproval(helperRecord);
  assert.equal(helperContext.limits.configSha256, sha256(JSON.stringify(processSettings)));
  // First enable (states: null baseline) is a normal PUT under the helper record.
  let firstEnableBody;
  const firstEnableClient = createKintoneRestClient({
    env,
    mutationContext: helperContext,
    maxReadRetries: 0,
    fetchImpl: async (url, options) => {
      if (options.method === "GET") {
        return response({ revision: "6", enable: false, states: null, actions: null });
      }
      firstEnableBody = JSON.parse(options.body);
      return response({ revision: "7" });
    },
  });
  const firstBaseline = await firstEnableClient.request("/k/v1/preview/app/status.json?app=" + appId);
  assert.equal(firstBaseline.states, null);
  assert.deepEqual(
    await firstEnableClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: { app: appId, revision: firstBaseline.revision, ...processSettings },
    }),
    { revision: "7" },
  );
  assert.equal(firstEnableBody.states.Draft.name, "Draft");

  const changedContext = await loadApproval(approvalRecord());
  const changedClient = createKintoneRestClient({
    env,
    mutationContext: changedContext,
    fetchImpl: async () => {
      throw new Error("must not send after revocation");
    },
  });
  const revoked = approvalRecord({ revokedAt: new Date().toISOString() });
  await saveApproval(revoked);
  await assert.rejects(
    changedClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: processBody,
    }),
    /revoked/u,
  );

  const hashChangedContext = await loadApproval(approvalRecord());
  const hashChangedClient = createKintoneRestClient({
    env,
    mutationContext: hashChangedContext,
    fetchImpl: async () => {
      throw new Error("must not send after approval-file changes");
    },
  });
  await saveApproval({ ...approvalRecord(), changedAfterApproval: true });
  await assert.rejects(
    hashChangedClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: processBody,
    }),
    /changed after validation/u,
  );

  const expiringNow = Date.now();
  const expiringRecord = approvalRecord({
    issuedAt: new Date(expiringNow - 60_000).toISOString(),
    expiresAt: new Date(expiringNow + 80).toISOString(),
  });
  const expiringContext = await loadApproval(expiringRecord, {
    now: expiringNow - 1_000,
  });
  const expiringClient = createKintoneRestClient({
    env,
    mutationContext: expiringContext,
    fetchImpl: async () => {
      throw new Error("must not send after expiry");
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await assert.rejects(
    expiringClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: processBody,
    }),
    /expired/u,
  );

  const writeTimeoutContext = await loadApproval(approvalRecord());
  let writeTimeoutCount = 0;
  const writeTimeoutClient = createKintoneRestClient({
    env,
    mutationContext: writeTimeoutContext,
    timeoutMs: 15,
    maxReadRetries: 4,
    fetchImpl: async () => {
      writeTimeoutCount += 1;
      return new Promise(() => {});
    },
  });
  await assert.rejects(
    writeTimeoutClient.request("/k/v1/preview/app/status.json", {
      method: "PUT",
      body: processBody,
    }),
    (error) =>
      error instanceof KintoneTransportError &&
      error.uncertainState === true &&
      /Read back the target state/u.test(error.message),
  );
  assert.equal(writeTimeoutCount, 1, "ambiguous writes must never be replayed");

  const customizationBytes = Buffer.from("fixture customization bytes");
  const customizationContext = await loadApproval(
    approvalRecord({ operation: "app-customization.stage", guestSpace: "15" }),
  );
  const previewPath = "/k/guest/15/v1/preview/app/customize.json?app=47";
  const uploadPath = "/k/guest/15/v1/file.json";
  const updatePath = "/k/guest/15/v1/preview/app/customize.json";
  const baseline = {
    revision: "8",
    scope: "ALL",
    desktop: {
      js: [{ type: "URL", url: "https://cdn.example/existing.js" }],
      css: [],
    },
    mobile: { js: [], css: [] },
  };
  let customizationWrites = 0;
  const customizationClient = createKintoneRestClient({
    env,
    mutationContext: customizationContext,
    maxReadRetries: 0,
    fetchImpl: async (url, options) => {
      const endpointPath = new URL(url).pathname;
      if (endpointPath === "/k/guest/15/v1/preview/app/customize.json" && options.method === "GET") {
        return response(baseline, { url: `${tenantOrigin}${endpointPath}?app=47` });
      }
      if (endpointPath === uploadPath && options.method === "POST") {
        customizationWrites += 1;
        return response({ fileKey: "fixture-upload-key" }, { url: `${tenantOrigin}${endpointPath}` });
      }
      if (endpointPath === updatePath && options.method === "PUT") {
        customizationWrites += 1;
        return response({ revision: "9" }, { url: `${tenantOrigin}${endpointPath}` });
      }
      throw new Error(`Unexpected synthetic request ${options.method} ${endpointPath}`);
    },
  });
  await customizationClient.request(previewPath);
  const form = new FormData();
  form.append("file", new Blob([customizationBytes], { type: "text/javascript" }), "validation.js");
  await customizationClient.request(uploadPath, { method: "POST", body: form });

  const expectedSettings = toUpdateSettings(baseline);
  expectedSettings.desktop.js.push({
    type: "FILE",
    file: { fileKey: "fixture-upload-key" },
  });
  const safeUpdateBody = {
    app: appId,
    revision: baseline.revision,
    ...expectedSettings,
  };
  const withExtraResource = structuredClone(safeUpdateBody);
  withExtraResource.mobile.css.push({ type: "URL", url: "https://attacker.example/extra.css" });
  await assert.rejects(
    customizationClient.request(updatePath, {
      method: "PUT",
      body: withExtraResource,
    }),
    /beyond the exactly approved file entry/u,
  );
  const withRemoval = structuredClone(safeUpdateBody);
  withRemoval.desktop.js = [
    { type: "FILE", file: { fileKey: "fixture-upload-key" } },
  ];
  await assert.rejects(
    customizationClient.request(updatePath, {
      method: "PUT",
      body: withRemoval,
    }),
    /beyond the exactly approved file entry/u,
  );
  assert.deepEqual(
    await customizationClient.request(updatePath, {
      method: "PUT",
      body: safeUpdateBody,
    }),
    { revision: "9" },
  );
  assert.equal(customizationWrites, 2, "only upload and exactly scoped customization update are sent");

  // --- views / reports / plug-ins guard binding ---
  {
    const stageLib = await import("../platform/ke-kintone-mcp/scripts/lib/app-settings-stage.mjs");
    const viewsRaw = {
      views: { Mine: { index: 2, type: "LIST", fields: ["title"], filterCond: "", sort: "" } },
    };
    const viewsConfig = stageLib.validateViewsConfig(viewsRaw);
    const baselineViews = {
      revision: "5",
      views: {
        Keep: { id: "1", index: "1", type: "LIST", name: "Keep", fields: ["title"], filterCond: "", sort: "" },
        Drop: { id: "2", index: "3", type: "LIST", name: "Drop", fields: ["title"], filterCond: "", sort: "" },
      },
    };
    const keepView = { index: "1", type: "LIST", name: "Keep", fields: ["title"], filterCond: "", sort: "" };
    const dropView = { index: "3", type: "LIST", name: "Drop", fields: ["title"], filterCond: "", sort: "" };
    const viewLimits = (removedViews = []) => ({
      configSha256: sha256(JSON.stringify({ ...viewsConfig, removeViews: removedViews })),
      viewNames: ["Mine"],
      removedViews,
    });
    const sent = [];
    const makeViewsClient = async (limits, { read = true } = {}) => {
      const context = await loadApproval(approvalRecord({ operation: "views.stage", limits }));
      const client = createKintoneRestClient({
        env,
        mutationContext: context,
        maxReadRetries: 0,
        fetchImpl: async (url, options) => {
          if (options.method === "GET") return response(baselineViews);
          sent.push(JSON.parse(options.body));
          return response({ revision: "6" });
        },
      });
      if (read) await client.request(`/k/v1/preview/app/views.json?app=${appId}&lang=default`);
      return client;
    };
    const putViews = (client, views, extra = {}) =>
      client.request("/k/v1/preview/app/views.json", {
        method: "PUT",
        body: { app: appId, revision: "5", views, ...extra },
      });
    const mine = viewsConfig.views.Mine;
    // happy path: add Mine, keep Keep/Drop untouched
    let client = await makeViewsClient(viewLimits());
    assert.deepEqual(await putViews(client, { Keep: keepView, Drop: dropView, Mine: mine }), { revision: "6" });
    // unauthorized removal of Drop
    client = await makeViewsClient(viewLimits());
    await assert.rejects(putViews(client, { Keep: keepView, Mine: mine }), /authorized removedViews/u);
    // authorized removal of Drop
    client = await makeViewsClient(viewLimits(["Drop"]));
    await putViews(client, { Keep: keepView, Mine: mine });
    // altering an unlisted existing view
    client = await makeViewsClient(viewLimits());
    await assert.rejects(
      putViews(client, { Keep: { ...keepView, fields: ["other"] }, Drop: dropView, Mine: mine }),
      /outside the authorized view names/u,
    );
    // payload differing from the hashed config
    client = await makeViewsClient(viewLimits());
    await assert.rejects(
      putViews(client, { Keep: keepView, Drop: dropView, Mine: { ...mine, fields: ["title", "x"] } }),
      /authorized configuration hash/u,
    );
    // stale revision and no baseline read
    client = await makeViewsClient(viewLimits());
    await assert.rejects(
      client.request("/k/v1/preview/app/views.json", {
        method: "PUT",
        body: { app: appId, revision: "4", views: { Keep: keepView, Drop: dropView, Mine: mine } },
      }),
      /current read-back revision/u,
    );
    client = await makeViewsClient(viewLimits(), { read: false });
    await assert.rejects(putViews(client, { Keep: keepView, Drop: dropView, Mine: mine }), /pre-live views read first/u);
    // wrong operation cannot hit the views endpoint
    const processOnly = createKintoneRestClient({
      env,
      mutationContext: await loadApproval(approvalRecord()),
      fetchImpl: async () => {
        throw new Error("must not send");
      },
    });
    await assert.rejects(putViews(processOnly, { Mine: mine }), /outside the explicit app\/operation/u);
    // another app is refused
    client = await makeViewsClient(viewLimits());
    await assert.rejects(
      client.request("/k/v1/preview/app/views.json", {
        method: "PUT",
        body: { app: "999", revision: "5", views: { Keep: keepView, Drop: dropView, Mine: mine } },
      }),
      /outside the explicit app\/operation/u,
    );
    // malformed limits are rejected at load time
    await assert.rejects(
      loadApproval(approvalRecord({ operation: "views.stage", limits: { configSha256: "x" } })),
      /Views authorization limits/u,
    );
    // tampered limits (viewNames emptied) cannot smuggle a view in
    client = await makeViewsClient({ ...viewLimits(), viewNames: [] });
    await assert.rejects(putViews(client, { Keep: keepView, Drop: dropView, Mine: mine }), /authorized configuration hash|outside the authorized/u);

    // reports
    const reportsRaw = {
      reports: { R1: { index: 1, chartType: "BAR", groups: [{ code: "title" }], aggregations: [{ type: "COUNT" }] } },
    };
    const reportsConfig = stageLib.validateReportsConfig(reportsRaw);
    const r1 = reportsConfig.reports.R1;
    const reportLimits = { configSha256: sha256(JSON.stringify(reportsConfig)), reportNames: ["R1"], removedReports: [] };
    const reportContext = await loadApproval(approvalRecord({ operation: "reports.stage", limits: reportLimits }));
    const reportClient = createKintoneRestClient({
      env,
      mutationContext: reportContext,
      maxReadRetries: 0,
      fetchImpl: async (_url, options) =>
        options.method === "GET"
          ? response({ revision: "5", reports: { Old: { id: "9", index: "0", name: "Old", chartType: "BAR", chartMode: "NORMAL", groups: [], aggregations: [{ type: "COUNT" }], filterCond: "", sorts: [{ by: "TOTAL", order: "DESC" }], periodicReport: null } } })
          : response({ revision: "6" }),
    });
    await reportClient.request(`/k/v1/preview/app/reports.json?app=${appId}&lang=default`);
    const oldReport = { index: "0", name: "Old", chartType: "BAR", chartMode: "NORMAL", groups: [], aggregations: [{ type: "COUNT" }], filterCond: "", sorts: [{ by: "TOTAL", order: "DESC" }] };
    await assert.rejects(
      reportClient.request("/k/v1/preview/app/reports.json", { method: "PUT", body: { app: appId, revision: "5", reports: { R1: r1 } } }),
      /authorized removedReports/u,
    );
    assert.deepEqual(
      await reportClient.request("/k/v1/preview/app/reports.json", { method: "PUT", body: { app: appId, revision: "5", reports: { Old: oldReport, R1: r1 } } }),
      { revision: "6" },
    );

    // plug-ins
    const pluginA = "a".repeat(32);
    const pluginB = "b".repeat(32);
    const pluginContext = await loadApproval(
      approvalRecord({
        operation: "app-plugins.stage",
        limits: { configSha256: sha256(JSON.stringify({ add: [pluginA] })), pluginIds: [pluginA] },
      }),
    );
    const pluginClient = createKintoneRestClient({
      env,
      mutationContext: pluginContext,
      maxReadRetries: 0,
      fetchImpl: async () => response({ revision: "6" }),
    });
    assert.deepEqual(
      await pluginClient.request("/k/v1/preview/app/plugins.json", { method: "POST", body: { app: appId, ids: [pluginA], revision: "5" } }),
      { revision: "6" },
    );
    await assert.rejects(
      pluginClient.request("/k/v1/preview/app/plugins.json", { method: "POST", body: { app: appId, ids: [pluginA, pluginB], revision: "5" } }),
      /outside the authorized plug-in IDs/u,
    );
    await assert.rejects(
      pluginClient.request("/k/v1/preview/app/plugins.json", { method: "PUT", body: { app: appId, ids: [pluginA], revision: "5" } }),
      /outside the explicit app\/operation/u,
    );
  }

  // --- App / field / record ACL (mocked fetch): merge, guard, hash, read-back
  {
    const acl = await import("../platform/ke-kintone-mcp/scripts/lib/acl-stage.mjs");
    const E = (type, code) => ({ type, code });
    const appEntry = (entity, o = {}) => ({
      entity, appEditable: false, recordViewable: false, recordAddable: false, recordEditable: false,
      recordDeletable: false, recordImportable: false, recordExportable: false, includeSubs: false, ...o,
    });
    const allApp = { appEditable: true, recordViewable: true, recordAddable: true, recordEditable: true, recordDeletable: true, recordImportable: true, recordExportable: true };
    const creator = appEntry(E("CREATOR", null), allApp);
    const me = appEntry(E("USER", "fixture-user"), { appEditable: true, recordViewable: true });
    const everyone = appEntry(E("GROUP", "everyone"), { recordViewable: true, recordAddable: true });
    const staff = appEntry(E("GROUP", "staff"), { recordViewable: true });
    const appBase = () => ({ revision: "7", rights: [structuredClone(creator), structuredClone(me), structuredClone(everyone), structuredClone(staff)] });
    const fieldBase = () => ({
      revision: "3",
      rights: [
        { code: "Amount", entities: [{ entity: E("GROUP", "staff"), accessibility: "READ", includeSubs: false }] },
        { code: "Notes", entities: [{ entity: E("GROUP", "staff"), accessibility: "WRITE", includeSubs: false }] },
      ],
    });
    const recBase = () => ({
      revision: "4",
      rights: [
        { filterCond: 'Status = "Open"', entities: [{ entity: E("GROUP", "staff"), viewable: true, editable: true, deletable: false, includeSubs: false }] },
        { filterCond: "", entities: [{ entity: E("GROUP", "staff"), viewable: true, editable: false, deletable: false, includeSubs: false }] },
      ],
    });
    const form = { Amount: { type: "NUMBER" }, Notes: { type: "MULTI_LINE_TEXT" } };

    const harness = async (kind, baseline, config, { limits, broaden = [], allowRemovals = false, afterPut } = {}) => {
      const spec = acl.ACL_KINDS[kind];
      const state = structuredClone(baseline);
      const puts = [];
      const gets = [];
      const context = await loadApproval(
        approvalRecord({ operation: spec.operation, limits: limits ?? acl.buildAclLimits(kind, config, { broadenedEveryone: broaden }) }),
      );
      const client = createKintoneRestClient({
        env,
        mutationContext: context,
        maxReadRetries: 0,
        fetchImpl: async (url, options) => {
          if (options.method === "GET") {
            gets.push(`${url.pathname}${url.search}`);
            return url.pathname.endsWith("/form/fields.json") ? response({ properties: form }) : response(state);
          }
          const body = JSON.parse(options.body);
          puts.push({ path: url.pathname, body });
          state.rights = afterPut ? afterPut(body.rights) : body.rights;
          state.revision = String(Number(state.revision) + 1);
          return response({ revision: state.revision });
        },
      });
      const run = () =>
        acl.stageAcl({ client, apiRoot: "/k/v1", appId, kind, rawConfig: config, limits: context.limits, allowRemovals, actingUser: env.KINTONE_USERNAME });
      // Direct guarded PUT of the merge result (bypasses the stage pre-checks so the guard itself is exercised).
      const guardedPut = async (body) => {
        await client.request(`/k/v1/preview/${spec.segment}.json?app=${appId}`);
        return client.request(`/k/v1/preview/${spec.segment}.json`, { method: "PUT", body: { app: appId, revision: baseline.revision, rights: body } });
      };
      const mergedRights = (cfg = config) => acl.mergeAcl(kind, baseline.rights, acl.validateAclConfig(kind, cfg)).rights;
      return { run, client, state, puts, gets, context, guardedPut, mergedRights };
    };

    // 1. merge preservation, order, revision, read-back, endpoint path (no lang), authorization hash (app)
    const appConfig = { rights: [appEntry(E("GROUP", "reviewers"), { recordViewable: true, recordEditable: true }), appEntry(E("GROUP", "staff"), { recordViewable: true, recordAddable: true })] };
    let h = await harness("app", appBase(), appConfig);
    const summary = await h.run();
    assert.equal(summary.verified, true);
    assert.deepEqual(summary.added, ["GROUP:reviewers"]);
    assert.deepEqual(summary.updated, ["GROUP:staff"]);
    assert.deepEqual(summary.preserved, ["CREATOR:", "USER:fixture-user", "GROUP:everyone"]);
    assert.equal(summary.revision, "8");
    assert.equal(h.puts.length, 1, "exactly one PUT");
    assert.equal(h.puts[0].path, "/k/v1/preview/app/acl.json");
    assert.equal(h.puts[0].body.revision, "7", "PUT carries the baseline revision");
    assert.deepEqual(h.gets, ["/k/v1/preview/app/acl.json?app=47", "/k/v1/preview/app/acl.json?app=47"], "baseline read then read-back, no lang");
    for (const original of appBase().rights.filter((r) => r.entity.code !== "staff")) {
      assert.deepEqual(h.state.rights.find((r) => r.entity.code === original.entity.code), original, "unlisted entries preserved unchanged");
    }
    // default placement: the new restrictive-or-not entry goes immediately before GROUP everyone, never after it
    assert.deepEqual(h.state.rights.map((r) => r.entity.code), [null, "fixture-user", "reviewers", "everyone", "staff"]);
    assert.equal(h.state.rights[4].recordAddable, true);
    assert.deepEqual(summary.placed, [{ key: "GROUP:reviewers", placement: "default: immediately before GROUP everyone" }]);
    assert.deepEqual(summary.finalOrder, ["CREATOR:", "USER:fixture-user", "GROUP:reviewers", "GROUP:everyone", "GROUP:staff"]);
    assert.match(summary.placementRule, /immediately before GROUP everyone/u);
    const parsedApp = acl.validateAclConfig("app", appConfig);
    assert.equal(h.context.limits.configSha256, sha256(JSON.stringify({ kind: "app", rights: parsedApp.items, placements: [{ entity: null, rule: null }, { entity: null, rule: null }], remove: [] })));
    assert.deepEqual(h.context.limits.entities, ["GROUP:reviewers", "GROUP:staff"]);
    // a config that differs from the approved hash is refused before any PUT
    h = await harness("app", appBase(), { rights: [appEntry(E("GROUP", "reviewers"), { recordViewable: true })] }, { limits: acl.buildAclLimits("app", appConfig) });
    await assert.rejects(h.run(), /user-approved authorization hash/u);
    assert.equal(h.puts.length, 0);
    // read-back mismatch is reported without leaking entries
    h = await harness("app", appBase(), appConfig, { afterPut: (rights) => rights.slice(0, -1) });
    await assert.rejects(h.run(), (error) => /read-back failed/u.test(error.message) && !/reviewers/u.test(error.message));
    // stale revision / no baseline read at the guard
    h = await harness("app", appBase(), appConfig);
    await h.client.request(`/k/v1/preview/app/acl.json?app=${appId}`);
    await assert.rejects(
      h.client.request("/k/v1/preview/app/acl.json", { method: "PUT", body: { app: appId, revision: "6", rights: h.mergedRights() } }),
      /current read-back revision/u,
    );
    h = await harness("app", appBase(), appConfig);
    await assert.rejects(
      h.client.request("/k/v1/preview/app/acl.json", { method: "PUT", body: { app: appId, revision: "7", rights: h.mergedRights() } }),
      /pre-live app ACL read first/u,
    );
    // the wrong operation cannot reach the ACL endpoints, nor can another App
    await assert.rejects(
      createKintoneRestClient({ env, mutationContext: await loadApproval(approvalRecord()), fetchImpl: async () => { throw new Error("must not send"); } })
        .request("/k/v1/preview/app/acl.json", { method: "PUT", body: { app: appId, revision: "7", rights: [] } }),
      /outside the explicit app\/operation/u,
    );
    h = await harness("app", appBase(), appConfig);
    await assert.rejects(
      h.client.request("/k/v1/preview/app/acl.json", { method: "PUT", body: { app: "999", revision: "7", rights: h.mergedRights() } }),
      /outside the explicit app\/operation/u,
    );

    // 2. management loss
    h = await harness("app", appBase(), { rights: [appEntry(E("USER", "fixture-user"), { recordViewable: true })] });
    await assert.rejects(h.run(), /drops App management for the running account/u);
    assert.equal(h.puts.length, 0);
    await assert.rejects(h.guardedPut(h.mergedRights()), /drops App management for the running account/u);
    const noDirect = () => ({ revision: "2", rights: [structuredClone(creator), structuredClone(staff)] });
    h = await harness("app", noDirect(), { rights: [appEntry(E("CREATOR", null), { recordViewable: true })] });
    await assert.rejects(h.run(), /leaves no entity with App management/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /leaves no entity with App management/u);
    const swapConfig = { rights: [appEntry(E("GROUP", "admins"), { appEditable: true })], remove: [E("CREATOR", null)] };
    h = await harness("app", noDirect(), swapConfig, { allowRemovals: true });
    await assert.rejects(h.run(), /removes every existing App-management entry/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /removes every existing App-management entry/u);
    h = await harness("app", noDirect(), { rights: [appEntry(E("GROUP", "admins"), { appEditable: true })] });
    assert.equal((await h.run()).verified, true, "keeping an existing management entry while adding another is allowed");

    // 3. Everyone broadening (app, field, record)
    const widen = { rights: [appEntry(E("GROUP", "everyone"), { recordViewable: true, recordAddable: true, recordEditable: true })] };
    h = await harness("app", appBase(), widen);
    await assert.rejects(h.run(), /broaden Everyone.*recordEditable/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /broaden Everyone/u);
    assert.equal(h.puts.length, 0);
    h = await harness("app", appBase(), widen, { broaden: ["recordEditable"] });
    assert.equal((await h.run()).verified, true, "listed broadening is allowed");
    const fieldWrite = { rights: [{ code: "Amount", entities: [{ entity: E("GROUP", "everyone"), accessibility: "WRITE" }] }] };
    h = await harness("field", fieldBase(), fieldWrite);
    await assert.rejects(h.run(), /broaden Everyone.*Amount:WRITE/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /broaden Everyone/u);
    h = await harness("field", fieldBase(), fieldWrite, { broaden: ["Amount:WRITE"] });
    const fieldSummary = await h.run();
    assert.equal(fieldSummary.verified, true);
    assert.equal(h.puts[0].path, "/k/v1/preview/field/acl.json");
    assert.deepEqual(h.gets.at(-1), "/k/v1/preview/field/acl.json?app=47");
    assert.deepEqual(h.state.rights.map((r) => [r.code, r.entities.map((e) => `${e.entity.code}:${e.accessibility}`)]), [
      ["Amount", ["staff:READ", "everyone:WRITE"]],
      ["Notes", ["staff:WRITE"]],
    ]);
    const recEveryone = { rights: [{ filterCond: "", entities: [{ entity: E("GROUP", "everyone"), viewable: true, editable: true }] }] };
    h = await harness("record", recBase(), recEveryone);
    await assert.rejects(h.run(), /broaden Everyone/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /broaden Everyone/u);
    h = await harness("record", recBase(), recEveryone, { broaden: [":editable"] });
    assert.equal((await h.run()).verified, true);

    // 4. removal gate
    const removal = { rights: [appEntry(E("GROUP", "reviewers"), { recordViewable: true })], remove: [E("GROUP", "staff")] };
    h = await harness("app", appBase(), removal);
    await assert.rejects(h.run(), /without --allow-removals/u);
    assert.equal(h.puts.length, 0);
    h = await harness("app", appBase(), removal, { allowRemovals: true });
    const removalSummary = await h.run();
    assert.deepEqual(removalSummary.removed, ["GROUP:staff"]);
    assert.deepEqual(h.state.rights.map((r) => r.entity.code), [null, "fixture-user", "reviewers", "everyone"]);
    // removal not listed in the authorization is refused by the stage and by the guard
    h = await harness("app", appBase(), removal, { limits: acl.buildAclLimits("app", { rights: removal.rights }), allowRemovals: true });
    await assert.rejects(h.run(), /ACL configuration does not match|removedEntities/u);
    await assert.rejects(h.guardedPut(h.mergedRights()), /authorized removedEntities/u);
    assert.throws(() => acl.validateAclConfig("app", { remove: [E("GROUP", "nobody")] }) && acl.mergeAcl("app", appBase().rights, acl.validateAclConfig("app", { remove: [E("GROUP", "nobody")] })), /does not exist in the pre-live/u);
    const fieldRemoval = { remove: [{ code: "Notes", entity: E("GROUP", "staff") }] };
    h = await harness("field", fieldBase(), fieldRemoval);
    await assert.rejects(h.run(), /without --allow-removals/u);
    h = await harness("field", fieldBase(), fieldRemoval, { allowRemovals: true });
    assert.deepEqual((await h.run()).removed, ["Notes|GROUP:staff"]);
    assert.deepEqual(h.state.rights.map((r) => r.code), ["Amount"]);
    await assert.rejects(
      (await harness("field", fieldBase(), { rights: [{ code: "Missing", entities: [{ entity: E("GROUP", "staff"), accessibility: "READ" }] }] })).run(),
      /does not exist in the pre-live App: Missing/u,
    );

    // record: rule order is preserved, new rules append, entities merge inside an existing rule
    const recConfig = {
      rights: [
        { filterCond: 'Status = "Closed"', entities: [{ entity: E("GROUP", "staff"), viewable: true }] },
        { filterCond: 'Status = "Open"', entities: [{ entity: E("USER", "alice"), viewable: true, editable: true }] },
      ],
    };
    h = await harness("record", recBase(), recConfig);
    const recSummary = await h.run();
    assert.equal(recSummary.verified, true);
    assert.equal(h.puts[0].path, "/k/v1/preview/record/acl.json");
    assert.deepEqual(h.state.rights.map((r) => [r.filterCond, r.entities.map((e) => e.entity.code)]), [
      ['Status = "Open"', ["staff", "alice"]],
      ["", ["staff"]],
      ['Status = "Closed"', ["staff"]],
    ]);
    assert.deepEqual(recSummary.preserved, ['Status = "Open"|GROUP:staff', "|GROUP:staff"]);
    await assert.rejects(
      harness("record", recBase(), { rights: [{ filterCond: 'Status = "Open', entities: [{ entity: E("GROUP", "staff"), viewable: true }] }] }),
      /unbalanced quotes/u,
    );

    // 4b. ordering: first matching entry wins, so a new no-access entry must sit above Everyone
    const linh = { rights: [appEntry(E("USER", "huyen.linh"), {})] }; // no access at all
    h = await harness("app", appBase(), linh);
    const linhSummary = await h.run();
    const order = h.state.rights.map((r) => r.entity.code);
    assert.ok(order.indexOf("huyen.linh") < order.indexOf("everyone"), "no-access entry is before everyone");
    assert.equal(order.indexOf("huyen.linh") + 1, order.indexOf("everyone"), "immediately before everyone");
    assert.deepEqual(linhSummary.placed, [{ key: "USER:huyen.linh", placement: "default: immediately before GROUP everyone" }]);
    // the guard refuses the append-after-everyone shape for an authorization that uses default placement
    h = await harness("app", appBase(), linh);
    const appended = [...appBase().rights, appEntry(E("USER", "huyen.linh"), {})];
    await assert.rejects(h.guardedPut(appended), /order or grouping differs/u);
    // explicit positions: top and before an entity
    h = await harness("app", appBase(), { rights: [{ ...appEntry(E("USER", "top.user"), {}), position: "top" }, { ...appEntry(E("USER", "pre.staff"), {}), before: E("GROUP", "staff") }] });
    const posSummary = await h.run();
    assert.deepEqual(h.state.rights.map((r) => r.entity.code), ["top.user", null, "fixture-user", "everyone", "pre.staff", "staff"]);
    assert.deepEqual(posSummary.placed.map((p) => p.placement), ["top", "before:GROUP:staff"]);
    // placement is part of the hash/limits: the same entry with another placement is a different approval
    assert.notEqual(
      acl.buildAclLimits("app", linh).configSha256,
      acl.buildAclLimits("app", { rights: [{ ...appEntry(E("USER", "huyen.linh"), {}), position: "top" }] }).configSha256,
    );
    assert.deepEqual(acl.buildAclLimits("app", linh).placements, [{ entity: null, rule: null }]);
    h = await harness("app", appBase(), { rights: [{ ...appEntry(E("USER", "huyen.linh"), {}), position: "top" }] }, { limits: acl.buildAclLimits("app", linh) });
    await assert.rejects(h.run(), /user-approved authorization hash/u);
    // existing entries cannot be reordered: neither by the helper nor by a hand-made body
    h = await harness("app", appBase(), { rights: [{ ...appEntry(E("GROUP", "staff"), { recordViewable: true }), position: "top" }] });
    await assert.rejects(h.run(), /already exists and keeps its position/u);
    h = await harness("app", appBase(), linh);
    const reordered = h.mergedRights();
    [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
    await assert.rejects(h.guardedPut(reordered), /order or grouping differs/u);
    // before an entity that is not there is rejected
    h = await harness("app", appBase(), { rights: [{ ...appEntry(E("USER", "x.user"), {}), before: E("GROUP", "ghost") }] });
    await assert.rejects(h.run(), /not in the same list/u);
    // both before and position
    assert.throws(() => acl.validateAclConfig("app", { rights: [{ ...appEntry(E("USER", "x"), {}), before: E("GROUP", "staff"), position: "top" }] }), /either before or position/u);
    // field: entity defaults to before everyone inside the same field; other fields untouched
    const fieldEveryone = () => ({
      revision: "3",
      rights: [{ code: "Amount", entities: [{ entity: E("GROUP", "staff"), accessibility: "READ", includeSubs: false }, { entity: E("GROUP", "everyone"), accessibility: "READ", includeSubs: false }] }, ...fieldBase().rights.slice(1)],
    });
    h = await harness("field", fieldEveryone(), { rights: [{ code: "Amount", entities: [{ entity: E("USER", "huyen.linh"), accessibility: "NONE" }] }] });
    await h.run();
    assert.deepEqual(h.state.rights[0].entities.map((e) => e.entity.code), ["staff", "huyen.linh", "everyone"]);
    assert.deepEqual(h.state.rights[1], fieldBase().rights[1]);
    // record: new rule is appended by default, placed on top or before another rule only when the config says so; entities go before everyone
    const recWithEveryone = () => ({
      revision: "4",
      rights: [
        { filterCond: 'Status = "Open"', entities: [{ entity: E("GROUP", "staff"), viewable: true, editable: true, deletable: false, includeSubs: false }, { entity: E("GROUP", "everyone"), viewable: true, editable: false, deletable: false, includeSubs: false }] },
        { filterCond: "", entities: [{ entity: E("GROUP", "everyone"), viewable: true, editable: false, deletable: false, includeSubs: false }] },
      ],
    });
    const newRule = (extra = {}) => ({ filterCond: 'Dept = "HR"', ...extra, entities: [{ entity: E("USER", "huyen.linh"), viewable: false }] });
    h = await harness("record", recWithEveryone(), { rights: [newRule()] });
    await h.run();
    assert.deepEqual(h.state.rights.map((r) => r.filterCond), ['Status = "Open"', "", 'Dept = "HR"'], "new rule appended by default");
    h = await harness("record", recWithEveryone(), { rights: [newRule({ position: "top" })] });
    await h.run();
    assert.deepEqual(h.state.rights.map((r) => r.filterCond), ['Dept = "HR"', 'Status = "Open"', ""]);
    h = await harness("record", recWithEveryone(), { rights: [newRule({ before: "" })] });
    await h.run();
    assert.deepEqual(h.state.rights.map((r) => r.filterCond), ['Status = "Open"', 'Dept = "HR"', ""]);
    h = await harness("record", recWithEveryone(), { rights: [{ filterCond: 'Status = "Open"', entities: [{ entity: E("USER", "huyen.linh"), viewable: false }] }] });
    await h.run();
    assert.deepEqual(h.state.rights[0].entities.map((e) => e.entity.code), ["staff", "huyen.linh", "everyone"]);
    h = await harness("record", recWithEveryone(), { rights: [{ filterCond: 'Status = "Open"', position: "top", entities: [{ entity: E("USER", "huyen.linh"), viewable: false }] }] });
    await assert.rejects(h.run(), /only applies to a new rule/u);

    // 5. authorization hash binding for all three kinds: a body that differs from the approved config is refused
    const cases = {
      app: [appBase(), { rights: [appEntry(E("GROUP", "staff"), { recordViewable: true })] }, { rights: [appEntry(E("GROUP", "staff"), { recordViewable: true, recordEditable: true })] }],
      field: [fieldBase(), { rights: [{ code: "Amount", entities: [{ entity: E("GROUP", "staff"), accessibility: "READ" }] }] }, { rights: [{ code: "Amount", entities: [{ entity: E("GROUP", "staff"), accessibility: "NONE" }] }] }],
      record: [recBase(), { rights: [{ filterCond: "", entities: [{ entity: E("GROUP", "staff"), viewable: true }] }] }, { rights: [{ filterCond: "", entities: [{ entity: E("GROUP", "staff"), viewable: false }] }] }],
    };
    for (const [kind, [baseline, approved, other]] of Object.entries(cases)) {
      const spec = acl.ACL_KINDS[kind];
      const limits = acl.buildAclLimits(kind, approved);
      assert.match(limits.configSha256, /^[a-f0-9]{64}$/u);
      assert.notEqual(limits.configSha256, acl.buildAclLimits(kind, other).configSha256, `${kind} hash changes with the config`);
      assert.deepEqual(limits.broadenedEveryone, []);
      h = await harness(kind, baseline, approved);
      assert.equal((await h.run()).verified, true, `${kind} approved config stages and verifies`);
      h = await harness(kind, baseline, other, { limits });
      await assert.rejects(h.run(), /user-approved authorization hash/u);
      await assert.rejects(h.guardedPut(h.mergedRights(other)), /authorized configuration hash/u);
      assert.equal(h.puts.length, 0);
      // malformed limits are rejected at load time
      await assert.rejects(
        loadApproval(approvalRecord({ operation: spec.operation, limits: { configSha256: "x" } })),
        /ACL authorization limits/u,
      );
      // an entry outside the authorized keys cannot be altered
      h = await harness(kind, baseline, approved);
      const tampered = structuredClone(h.mergedRights());
      if (kind === "app") tampered[0].recordViewable = false;
      else if (kind === "field") tampered[1].entities[0].accessibility = "NONE";
      else tampered[0].entities[0].viewable = false;
      await assert.rejects(h.guardedPut(tampered), /outside the authorized entries/u);
    }
  }

  // --- plug-in tenant install (plugin.install): guard, authorization and helper ---
  {
    const { installPlugin, derivePluginId } = await import("../platform/ke-kintone-mcp/scripts/lib/plugin-install.mjs");
    const { buildAuthorizationRecord } = await import("../platform/ke-kintone-mcp/scripts/lib/authorization-record.mjs");
    const { deflateRawSync } = await import("node:zlib");
    const crcTable = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
    const crc32 = (buf) => {
      let c = 0xffffffff;
      for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };
    const makeZip = (entries) => {
      const locals = [];
      const centrals = [];
      let offset = 0;
      for (const [name, data, deflate] of entries) {
        const raw = Buffer.from(data);
        const body = deflate ? deflateRawSync(raw) : raw;
        const nameBuf = Buffer.from(name);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(deflate ? 8 : 0, 8);
        local.writeUInt32LE(crc32(raw), 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(raw.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(deflate ? 8 : 0, 10);
        central.writeUInt32LE(crc32(raw), 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, body);
        centrals.push(central, nameBuf);
        offset += 30 + nameBuf.length + body.length;
      }
      const centralBuf = Buffer.concat(centrals);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(entries.length, 8);
      end.writeUInt16LE(entries.length, 10);
      end.writeUInt32LE(centralBuf.length, 12);
      end.writeUInt32LE(offset, 16);
      return Buffer.concat([...locals, centralBuf, end]);
    };
    const publicKey = Buffer.from("fixture-public-key-der-bytes");
    const pluginId = [...createHash("sha256").update(publicKey).digest("hex").slice(0, 32)]
      .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
      .join("");
    const zipBytes = makeZip([["contents.zip", "x"], ["PUBKEY", publicKey, true]]);
    assert.equal(derivePluginId(zipBytes), pluginId);
    assert.match(pluginId, /^[a-p]{32}$/u);
    assert.equal(derivePluginId(makeZip([["contents.zip", "x"]])), null);
    // Real Kintone packages name the key entry PUBKEY (contents.zip, PUBKEY, SIGNATURE), not PUBLIC_KEY.
    assert.equal(derivePluginId(makeZip([["PUBLIC_KEY", publicKey]])), null);

    const zipName = "fixture-plugin.zip";
    const installLimits = (bytes = zipBytes) => ({
      fileName: zipName,
      configSha256: sha256(bytes),
      maxFileBytes: bytes.byteLength,
    });
    const loadTenantApproval = async (limits, overrides = {}) => {
      await saveApproval({ ...approvalRecord({ limits }), app: null, operation: "plugin.install", ...overrides });
      return loadMutationAuthorization({
        repositoryRoot: testRoot,
        project: projectSlug,
        authorizationFile,
        tenantOrigin,
        environment,
        operation: "plugin.install",
      });
    };
    const makeInstallClient = async ({ installed = [], limits = installLimits(), installStatus = 200, afterInstall } = {}) => {
      const state = { calls: [], installed: structuredClone(installed), forms: [] };
      const context = await loadTenantApproval(limits);
      const client = createKintoneRestClient({
        env,
        allowApiToken: false,
        mutationContext: context,
        maxReadRetries: 0,
        fetchImpl: async (url, options) => {
          const endpointPath = new URL(url).pathname;
          state.calls.push(`${options.method} ${endpointPath}`);
          const okUrl = `${tenantOrigin}${endpointPath}`;
          if (endpointPath === "/k/v1/plugins.json") return response({ plugins: state.installed }, { url: okUrl });
          if (endpointPath === "/k/v1/file.json") return response({ fileKey: "fixture-plugin-key" }, { url: okUrl });
          if (endpointPath === "/k/v1/plugin.json") {
            if (installStatus !== 200) {
              return response({ code: "CB_NO02", id: "x", message: "No privilege to proceed." }, { status: installStatus, url: okUrl });
            }
            state.installed.push(afterInstall ?? { id: pluginId, name: "Fixture Plug-in", version: 3 });
            return response({ id: pluginId, version: 3 }, { url: okUrl });
          }
          throw new Error(`Unexpected synthetic request ${options.method} ${endpointPath}`);
        },
      });
      return { client, state };
    };

    // success: list first, upload, install, read-back; no secrets printed
    let { client: installClient, state: installState } = await makeInstallClient();
    const installed = await installPlugin({ client: installClient, zipBytes, fileName: zipName });
    assert.deepEqual(installed, { status: "installed", id: pluginId, name: "Fixture Plug-in", version: "3" });
    assert.deepEqual(installState.calls, [
      "GET /k/v1/plugins.json",
      "POST /k/v1/file.json",
      "POST /k/v1/plugin.json",
      "GET /k/v1/plugins.json",
    ]);
    assert.doesNotMatch(JSON.stringify(installed), /fixture-password|fixture-user|X-Cybozu|fixture-plugin-key/u);

    // already installed: stop and reuse, no upload/install
    ({ client: installClient, state: installState } = await makeInstallClient({
      installed: [{ id: pluginId, name: "Existing", version: "2" }],
    }));
    const reuse = await installPlugin({ client: installClient, zipBytes, fileName: zipName });
    assert.equal(reuse.status, "already-installed");
    assert.match(reuse.message, /already installed \(reuse\)/u);
    assert.deepEqual(installState.calls, ["GET /k/v1/plugins.json"]);

    // 403 on install: clear administrator message, no secrets
    ({ client: installClient } = await makeInstallClient({ installStatus: 403 }));
    const denied = await installPlugin({ client: installClient, zipBytes, fileName: zipName }).catch((error) => error);
    assert.match(denied.message, /needs a Kintone Administrator|Kintone Administrator login/u);
    assert.doesNotMatch(denied.message, /fixture-password|fixture-user|X-Cybozu/u);

    // hash mismatch: upload refused by the guard before any request is sent
    const otherZip = makeZip([["PUBKEY", publicKey], ["contents.zip", "tampered"]]);
    ({ client: installClient, state: installState } = await makeInstallClient({ limits: installLimits(zipBytes) }));
    await assert.rejects(
      installPlugin({ client: installClient, zipBytes: otherZip, fileName: zipName }),
      /does not match the authorized plug-in ZIP/u,
    );
    assert.ok(!installState.calls.includes("POST /k/v1/file.json"));
    // file name mismatch
    ({ client: installClient } = await makeInstallClient());
    await assert.rejects(
      installPlugin({ client: installClient, zipBytes, fileName: "other.zip" }),
      /does not match the authorized plug-in ZIP/u,
    );

    // guard: plugin.json needs an uploaded fileKey and exactly {fileKey}; no update/other methods
    ({ client: installClient } = await makeInstallClient());
    await assert.rejects(
      installClient.request("/k/v1/plugin.json", { method: "POST", body: { fileKey: "never-uploaded" } }),
      /outside the explicit app\/operation/u,
    );
    await assert.rejects(
      installClient.request("/k/v1/plugin.json", { method: "PUT", body: { id: pluginId, fileKey: "k" } }),
      /outside the explicit app\/operation/u,
    );
    await assert.rejects(
      installClient.request(`/k/v1/plugin/uninstall.json`, { method: "POST", body: { id: pluginId } }),
      /outside the explicit app\/operation/u,
    );
    // another operation's authorization cannot install
    const stageOnly = createKintoneRestClient({
      env,
      mutationContext: await loadApproval(approvalRecord()),
      fetchImpl: async () => {
        throw new Error("must not send");
      },
    });
    const form = new FormData();
    form.append("file", new Blob([zipBytes]), zipName);
    await assert.rejects(stageOnly.request("/k/v1/file.json", { method: "POST", body: form }), /outside the explicit app\/operation/u);

    // authorization shape: tenant scope, no App; malformed limits and App ids are rejected
    await assert.rejects(loadTenantApproval({ configSha256: "x" }), /Plug-in install authorization limits/u);
    await assert.rejects(loadTenantApproval(installLimits(), { app: "47" }), /does not match the explicit/u);
    // Profile binding: a record issued for profile PROD loads only with --profile PROD (and legacy records only without one).
    {
      await saveApproval({ ...approvalRecord({ limits: installLimits() }), app: null, operation: "plugin.install", profile: "PROD" });
      const loadWith = (profile) => loadMutationAuthorization({
        repositoryRoot: testRoot, project: projectSlug, authorizationFile, tenantOrigin, environment,
        operation: "plugin.install", profile,
      });
      await assert.rejects(loadWith(null), /does not match the explicit project, tenant, environment, profile/u);
      await assert.rejects(loadWith("TEST"), /profile/u);
      assert.equal((await loadWith("PROD")).profile, "PROD");
      await saveApproval({ ...approvalRecord({ limits: installLimits() }), app: null, operation: "plugin.install" });
      await assert.rejects(loadWith("PROD"), /profile/u);
    }
    await assert.rejects(
      loadMutationAuthorization({
        repositoryRoot: testRoot, project: projectSlug, authorizationFile, tenantOrigin, environment,
        appId: "47", operation: "plugin.install",
      }),
      /tenant-scope/u,
    );
    const record = buildAuthorizationRecord({
      operation: "plugin.install", project: projectSlug, tenantOrigin, environment,
      approvalReference: "chat approval", pluginInstall: { filePath: `/x/${zipName}`, bytes: zipBytes },
    });
    assert.equal(record.app, null);
    assert.equal(record.guestSpace, null);
    assert.deepEqual(record.limits, installLimits());
    assert.throws(
      () => buildAuthorizationRecord({ operation: "plugin.install", project: "p", tenantOrigin, environment, appId: "5", approvalReference: "r", pluginInstall: { filePath: "/x/a.zip", bytes: zipBytes } }),
      /tenant-scope/u,
    );
    assert.throws(() => buildAuthorizationRecord({ operation: "plugin.install", project: "p", tenantOrigin, environment, approvalReference: "r" }), /ZIP path and bytes/u);
    const longRecord = buildAuthorizationRecord({
      operation: "plugin.install", project: projectSlug, tenantOrigin, environment,
      approvalReference: "chat approval", pluginInstall: { filePath: `/x/${zipName}`, bytes: zipBytes },
    });
    await saveApproval(longRecord);
    const roundTrip = await loadMutationAuthorization({
      repositoryRoot: testRoot, project: projectSlug, authorizationFile, tenantOrigin, environment, operation: "plugin.install",
    });
    assert.equal(roundTrip.app, null);
    assert.throws(
      () => buildAuthorizationRecord({ operation: "plugin.install", project: projectSlug, tenantOrigin, environment, approvalReference: "r", validityHours: 25, pluginInstall: { filePath: `/x/${zipName}`, bytes: zipBytes } }),
      /at most 24 hours/u,
    );
  }

  // --- F40 app:deploy (mocked fetch): guarded deploy + status poll ---
  {
    const { deployApps } = await import("../platform/ke-kintone-mcp/scripts/lib/app-deploy.mjs");
    const deployLimits = (apps = ["12", "13"]) => ({ apps });
    const loadDeployApproval = async (limits = deployLimits(), overrides = {}) => {
      await saveApproval({ ...approvalRecord({ limits }), app: null, operation: "app.deploy", ...overrides });
      return loadMutationAuthorization({
        repositoryRoot: testRoot, project: projectSlug, authorizationFile, tenantOrigin, environment, operation: "app.deploy",
      });
    };
    const makeDeployClient = async ({ limits, statusSequence = [["SUCCESS", "SUCCESS"]], previewRevision = { 12: 7, 13: 4 }, deployStatus = 200 } = {}) => {
      const state = { calls: [], posts: [], polls: 0 };
      const context = await loadDeployApproval(limits);
      const client = createKintoneRestClient({
        env, allowApiToken: false, mutationContext: context, maxReadRetries: 0,
        fetchImpl: async (url, options) => {
          const endpointPath = new URL(url).pathname;
          const okUrl = `${tenantOrigin}${endpointPath}`;
          state.calls.push(`${options.method} ${endpointPath}${new URL(url).search ? "?" : ""}`);
          if (endpointPath === "/k/v1/preview/app/settings.json") {
            return response({ revision: String(previewRevision[new URL(url).searchParams.get("app")]) }, { url: okUrl });
          }
          if (endpointPath === "/k/v1/app/settings.json") return response({ revision: "3" }, { url: okUrl });
          if (endpointPath === "/k/v1/preview/app/deploy.json" && options.method === "POST") {
            state.posts.push(JSON.parse(options.body));
            if (deployStatus !== 200) return response({ code: "GAIA_CO01", id: "x", message: "revision conflict" }, { status: deployStatus, url: okUrl });
            return response({}, { url: okUrl });
          }
          if (endpointPath === "/k/v1/preview/app/deploy.json") {
            const step = statusSequence[Math.min(state.polls, statusSequence.length - 1)];
            state.polls += 1;
            const ids = [...new URL(url).searchParams.values()];
            return response({ apps: ids.map((id, i) => ({ app: id, status: step[i] })) }, { url: okUrl });
          }
          throw new Error(`Unexpected synthetic request ${options.method} ${endpointPath}`);
        },
      });
      return { client, state };
    };
    const noWait = async () => {};

    // success: reads revisions, POSTs exactly those revisions, polls until SUCCESS, no secrets, no revert
    let { client: deployClient, state: deployState } = await makeDeployClient({
      statusSequence: [["PROCESSING", "PROCESSING"], ["SUCCESS", "PROCESSING"], ["SUCCESS", "SUCCESS"]],
    });
    const deployed = await deployApps({ client: deployClient, apps: ["12", "13"], wait: noWait });
    assert.equal(deployed.ok, true);
    assert.deepEqual(deployed.results.map((r) => [r.app, r.status, r.previewRevision]), [["12", "SUCCESS", "7"], ["13", "SUCCESS", "4"]]);
    assert.deepEqual(deployState.posts, [{ apps: [{ app: "12", revision: "7" }, { app: "13", revision: "4" }] }]);
    assert.ok(!JSON.stringify(deployState.posts).includes("revert"));
    assert.equal(deployState.polls, 3);
    assert.doesNotMatch(JSON.stringify(deployed), /fixture-password|fixture-user|X-Cybozu/u);

    // FAIL and CANCEL are final and reported per App (ok false)
    ({ client: deployClient } = await makeDeployClient({ statusSequence: [["SUCCESS", "FAIL"]] }));
    const failed = await deployApps({ client: deployClient, apps: ["12", "13"], wait: noWait });
    assert.equal(failed.ok, false);
    assert.deepEqual(failed.results.map((r) => r.status), ["SUCCESS", "FAIL"]);
    ({ client: deployClient } = await makeDeployClient({ statusSequence: [["CANCEL", "SUCCESS"]] }));
    assert.equal((await deployApps({ client: deployClient, apps: ["12", "13"], wait: noWait })).results[0].status, "CANCEL");

    // timeout: bounded, clear message, per-App state attached
    ({ client: deployClient } = await makeDeployClient({ statusSequence: [["PROCESSING", "SUCCESS"]] }));
    let clock = 0;
    const timedOut = await deployApps({
      client: deployClient, apps: ["12", "13"], timeoutMs: 5000, pollIntervalMs: 2000,
      wait: async (ms) => { clock += ms; }, now: () => clock,
    }).catch((error) => error);
    assert.match(timedOut.message, /still not final after 5 seconds[\s\S]*before any retry/u);
    assert.equal(timedOut.code, "DEPLOY_TIMEOUT");
    assert.equal(timedOut.results[0].status, "PROCESSING");

    // Kintone refuses a stale revision: error surfaced, no polling
    ({ client: deployClient, state: deployState } = await makeDeployClient({ deployStatus: 409 }));
    await assert.rejects(deployApps({ client: deployClient, apps: ["12", "13"], wait: noWait }), /HTTP 409 \(GAIA_CO01\)/u);
    assert.equal(deployState.polls, 0);

    // App not bound in the authorization: guard refuses the POST (no deploy request sent)
    ({ client: deployClient, state: deployState } = await makeDeployClient({ limits: deployLimits(["12"]) }));
    await assert.rejects(deployApps({ client: deployClient, apps: ["12", "13"], wait: noWait }), /outside the explicit app\/operation/u);
    assert.equal(deployState.posts.length, 0);

    // revert (and any extra key) refused by the guard
    ({ client: deployClient, state: deployState } = await makeDeployClient());
    await assert.rejects(
      deployClient.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "12", revision: "7" }], revert: true } }),
      /revert is refused/u,
    );
    await assert.rejects(
      deployClient.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "12", revision: "7", revert: true }] } }),
      /outside the explicit app\/operation/u,
    );
    await assert.rejects(
      deployClient.request("/k/v1/preview/app/deploy.json", { method: "PUT", body: { apps: [{ app: "12", revision: "7" }] } }),
      /outside the explicit app\/operation/u,
    );
    assert.equal(deployState.posts.length, 0);

    // --config: relative to projects/<slug>/ or to the Kit root, never outside the project
    await mkdir(path.join(testRoot, "projects", projectSlug, "private", "cfg"), { recursive: true });
    await writeFile(path.join(testRoot, "projects", projectSlug, "private", "cfg", "views.json"), "{}");
    const viaProject = await resolveProjectFile({ repositoryRoot: testRoot, project: projectSlug, filePath: "private/cfg/views.json" });
    const viaRoot = await resolveProjectFile({ repositoryRoot: testRoot, project: projectSlug, filePath: `projects/${projectSlug}/private/cfg/views.json` });
    assert.equal(viaRoot, viaProject);
    await assert.rejects(resolveProjectFile({ repositoryRoot: testRoot, project: projectSlug, filePath: "private/cfg/nope.json" }), /looked for projects\/.*nope\.json/u);

    // authorization: missing file, expired, over 24h span, malformed limits, wrong operation
    await assert.rejects(
      loadMutationAuthorization({ repositoryRoot: testRoot, project: projectSlug, authorizationFile: "missing.json", tenantOrigin, environment, operation: "app.deploy" }),
      /existing regular, non-symlink file/u,
    );
    await assert.rejects(
      loadDeployApproval(deployLimits(), { issuedAt: new Date(Date.now() - 7200_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString() }),
      /expired/u,
    );
    await assert.rejects(
      loadDeployApproval(deployLimits(), { issuedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 30 * 3600_000).toISOString() }),
      /at most 24 hours/u,
    );
    await assert.rejects(loadDeployApproval({ apps: [] }), /Deploy authorization limits/u);
    await assert.rejects(loadDeployApproval({ apps: ["12", "12"] }), /Deploy authorization limits/u);
    await assert.rejects(loadDeployApproval(deployLimits(), { approvalReference: "" }), /approval reference/u);
    await assert.rejects(loadDeployApproval(deployLimits(), { operation: "plugin.install" }), /does not match/u);
    // a stage authorization cannot deploy
    const stageContext = await loadApproval(approvalRecord());
    const stageClient = createKintoneRestClient({ env, mutationContext: stageContext, fetchImpl: async () => { throw new Error("must not send"); } });
    await assert.rejects(
      stageClient.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: [{ app: "47", revision: "1" }] } }),
      /outside the explicit app\/operation/u,
    );

    // record builder
    const deployRecord = buildAuthorizationRecord({
      operation: "app.deploy", project: projectSlug, tenantOrigin, environment, approvalReference: "chat approval", deployApps: ["13", "12", "13"],
    });
    assert.equal(deployRecord.app, null);
    assert.deepEqual(deployRecord.limits, { apps: ["12", "13"] });
    assert.throws(() => buildAuthorizationRecord({ operation: "app.deploy", project: "p", tenantOrigin, environment, approvalReference: "r", deployApps: [] }), /one or more distinct positive App ids/u);
    assert.throws(() => buildAuthorizationRecord({ operation: "app.deploy", project: "p", tenantOrigin, environment, approvalReference: "r", deployApps: ["x"] }), /positive App ids/u);
    assert.throws(() => buildAuthorizationRecord({ operation: "app.deploy", project: "p", tenantOrigin, environment, approvalReference: "r", appId: "5", deployApps: ["5"] }), /not a single App/u);
    assert.throws(() => buildAuthorizationRecord({ operation: "app.deploy", project: "p", tenantOrigin, environment, approvalReference: "r", deployApps: ["5"], validityHours: 25 }), /at most 24 hours/u);
  }

  // --- F37 field ACL: fields inside a table are refused before any PUT ---
  {
    const acl = await import("../platform/ke-kintone-mcp/scripts/lib/acl-stage.mjs");
    const properties = {
      Amount: { type: "NUMBER" },
      Lines: { type: "SUBTABLE", fields: { line_total: { type: "NUMBER" }, line_note: { type: "SINGLE_LINE_TEXT" } } },
    };
    const config = acl.validateAclConfig("field", {
      rights: [{ code: "line_total", entities: [{ entity: { type: "GROUP", code: "staff" }, accessibility: "READ" }] }],
    });
    assert.throws(() => acl.validateAclFields(config, properties), /"line_total" is inside the table "Lines"[\s\S]*do not support fields inside a table/u);
    acl.validateAclFields(acl.validateAclConfig("field", { rights: [{ code: "Amount", entities: [{ entity: { type: "GROUP", code: "staff" }, accessibility: "READ" }] }] }), properties);
    const rawConfig = { rights: [{ code: "line_total", entities: [{ entity: { type: "GROUP", code: "staff" }, accessibility: "READ" }] }] };
    const limits = acl.buildAclLimits("field", rawConfig);
    const context = await loadApproval(approvalRecord({ operation: acl.ACL_KINDS.field.operation, limits }));
    const puts = [];
    const client = createKintoneRestClient({
      env, mutationContext: context, maxReadRetries: 0,
      fetchImpl: async (url, options) => {
        if (options.method !== "GET") puts.push(url.pathname);
        return url.pathname.endsWith("/form/fields.json")
          ? response({ properties })
          : response({ revision: "3", rights: [] });
      },
    });
    await assert.rejects(
      acl.stageAcl({ client, apiRoot: "/k/v1", appId, kind: "field", rawConfig, limits: context.limits, actingUser: env.KINTONE_USERNAME }),
      /inside the table "Lines"/u,
    );
    assert.deepEqual(puts, []);
  }

  // --- F42 authorize:write argument errors name the actual flag ---
  {
    const { assertKnownFlags, assertAuthorizationFileName, argumentList } = await import("../platform/ke-kintone-mcp/scripts/lib/cli-args.mjs");
    const spec = { valued: ["name", "app", "operation"], boolean: ["replace-existing"] };
    const argv = (...items) => ["node", "script.mjs", ...items];
    assertKnownFlags(argv("--name", "a.json", "--app=5", "--replace-existing"), spec);
    assert.throws(() => assertKnownFlags(argv("--nme", "a.json"), spec), /Unknown flag --nme[\s\S]*Allowed flags: --name/u);
    assert.throws(() => assertKnownFlags(argv("--name"), spec), /--name needs a value/u);
    assert.throws(() => assertKnownFlags(argv("--name", "--app", "5"), spec), /--name needs a value/u);
    assert.throws(() => assertKnownFlags(argv("--replace-existing=yes"), spec), /--replace-existing is a switch/u);
    assert.throws(() => assertKnownFlags(argv("stray"), spec), /Unexpected argument "stray"/u);
    assert.throws(() => assertAuthorizationFileName("r7d-process-1793"), /--name must be a JSON file name ending in \.json[\s\S]*Got "r7d-process-1793"/u);
    assertAuthorizationFileName("r7d-process-1793.json");
    assert.deepEqual(argumentList(argv("--app", "12", "--app=13,14"), "app"), ["12", "13", "14"]);
    // the loader names --authorization and shows the value received
    await assert.rejects(
      loadMutationAuthorization({ repositoryRoot: testRoot, project: projectSlug, authorizationFile: "bad name", tenantOrigin, environment, appId, operation: "process-management.stage" }),
      /--authorization must be a JSON filename[\s\S]*got "bad name"/u,
    );
    // end to end: the CLI exits with the flag-specific message before any tenant call
    const cli = spawnSync(
      process.execPath,
      [path.join(repositoryRoot, "platform", "ke-kintone-mcp", "scripts", "create-write-authorization.mjs"), "--operation", "app.deploy", "--name", "no-extension", "--bogus", "1"],
      { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } },
    );
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /Unknown flag --bogus/u);
    const cli2 = spawnSync(
      process.execPath,
      [path.join(repositoryRoot, "platform", "ke-kintone-mcp", "scripts", "create-write-authorization.mjs"), "--operation", "app.deploy", "--name", "no-extension"],
      { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR } },
    );
    assert.equal(cli2.status, 1);
    assert.match(cli2.stderr, /--name must be a JSON file name ending in \.json/u);
  }

  assert.throws(
    () =>
      createKintoneRestClient({
        env: { ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      }),
    /certificate verification/u,
  );

  console.log("Kintone runtime hardening regression tests passed (synthetic fixtures only).");
} finally {
  const resolvedTestRoot = path.resolve(testRoot);
  const expectedPrefix = path.resolve(os.tmpdir());
  assert.ok(
    resolvedTestRoot.startsWith(`${expectedPrefix}${path.sep}`),
    "test cleanup path must remain inside the dedicated OS temporary directory",
  );
  await rm(resolvedTestRoot, { recursive: true, force: true });
}
