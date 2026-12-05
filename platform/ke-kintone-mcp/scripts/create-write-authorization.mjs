import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildAuthorizationRecord } from "./lib/authorization-record.mjs";
import {
  createKintoneRestClient,
  loadEffectiveConfig,
  loadMutationAuthorization,
  reportCliError,
  resolveProjectFile,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";
import { fileURLToPath } from "node:url";
import { aclKindForOperation } from "./lib/acl-stage.mjs";
import { checkBaselineBeforeAuthorization } from "./lib/authorization-preflight.mjs";
import { argumentList, assertAuthorizationFileName, assertKnownFlags } from "./lib/cli-args.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  assertKnownFlags(process.argv, {
    valued: [
      "operation", "project", "environment", "profile", "app", "guest-space", "approval-reference", "valid-hours", "target",
      "config", "file", "zip", "name", "removed-states", "removed-actions-json", "removed-views-json",
      "removed-reports-json", "broaden-everyone-json",
    ],
    boolean: ["replace-existing"],
  });
  if (argument("name") !== undefined) assertAuthorizationFileName(argument("name"));
  const operation = argument("operation");
  const project = argument("project");
  const environment = argument("environment");
  const profile = argument("profile") ?? null;
  const appId = argument("app");
  const guestSpaceId = argument("guest-space") ?? null;
  const approvalReference = argument("approval-reference");
  const validityHours = Number(argument("valid-hours") ?? 4);
  const target = argument("target") ?? "desktop";
  if (!approvalReference?.trim()) {
    throw new Error(
      "--approval-reference is required: cite the user's current chat approval (date + short quote). " +
        "Only create this file after the user approved this exact project/tenant/environment/App/operation.",
    );
  }
  const deployApps = operation === "app.deploy" ? argumentList(process.argv, "app") : [];
  const tenantScope = operation === "plugin.install" || operation === "app.deploy";
  if (operation === "app.deploy") {
    if (!deployApps.length) throw new Error("--app is required for app.deploy (one or more App ids: --app 12 --app 13 or --app 12,13).");
    if (guestSpaceId !== null) throw new Error("app.deploy does not support --guest-space.");
  } else if (tenantScope) {
    if (appId !== undefined || guestSpaceId !== null) {
      throw new Error("plugin.install is tenant-scope: do not pass --app or --guest-space.");
    }
  } else if (!/^[1-9]\d*$/u.test(appId ?? "")) throw new Error("App ID must be a positive integer.");

  const effective = await loadEffectiveConfig();
  const tenant = validateKintoneBaseUrl(effective.values.KINTONE_BASE_URL);
  const common = {
    operation,
    project,
    tenantOrigin: tenant.origin,
    environment,
    profile,
    appId: tenantScope ? null : appId,
    guestSpaceId,
    approvalReference,
    validityHours,
  };
  let record;
  let preflight = null;
  if (aclKindForOperation(operation)) {
    const configPath = argument("config");
    if (!configPath) throw new Error(`--config is required for ${operation}.`);
    const absolute = await resolveProjectFile({ project, filePath: configPath });
    const broadenedEveryone = JSON.parse(argument("broaden-everyone-json") ?? "[]");
    record = buildAuthorizationRecord({
      ...common,
      aclConfig: JSON.parse(await readFile(absolute, "utf8")),
      broadenedEveryone,
    });
  } else if (operation === "process-management.stage") {
    const configPath = argument("config");
    if (!configPath) throw new Error("--config is required for process-management.stage.");
    const absolute = await resolveProjectFile({ project, filePath: configPath });
    const removedStates = (argument("removed-states") ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const removedActions = JSON.parse(argument("removed-actions-json") ?? "[]");
    record = buildAuthorizationRecord({
      ...common,
      processConfig: JSON.parse(await readFile(absolute, "utf8")),
      removedStates,
      removedActions,
    });
    preflight = { kind: "process", config: JSON.parse(await readFile(absolute, "utf8")) };
  } else if (operation === "app.deploy") {
    record = buildAuthorizationRecord({ ...common, deployApps });
  } else if (operation === "plugin.install") {
    const zipPath = argument("zip");
    if (!zipPath) throw new Error("--zip is required for plugin.install (project-relative path to the plug-in ZIP).");
    const absolute = await resolveProjectFile({ project, filePath: zipPath });
    record = buildAuthorizationRecord({
      ...common,
      pluginInstall: { filePath: absolute, bytes: await readFile(absolute) },
    });
  } else if (operation === "app-customization.stage") {
    const filePath = argument("file");
    if (!filePath) throw new Error("--file is required for app-customization.stage.");
    const absolute = await resolveProjectFile({ project, filePath });
    record = buildAuthorizationRecord({
      ...common,
      customization: {
        filePath: absolute,
        bytes: await readFile(absolute),
        target,
        replaceExisting: process.argv.includes("--replace-existing"),
      },
    });
  } else if (["views.stage", "reports.stage", "app-plugins.stage"].includes(operation)) {
    const configPath = argument("config");
    if (!configPath) throw new Error(`--config is required for ${operation}.`);
    const absolute = await resolveProjectFile({ project, filePath: configPath });
    const parsed = JSON.parse(await readFile(absolute, "utf8"));
    const removed = JSON.parse(
      argument(operation === "views.stage" ? "removed-views-json" : "removed-reports-json") ?? "[]",
    );
    if (operation === "views.stage") {
      record = buildAuthorizationRecord({ ...common, viewsConfig: parsed, removedViews: removed });
      preflight = { kind: "views", config: parsed };
    } else if (operation === "reports.stage") {
      record = buildAuthorizationRecord({ ...common, reportsConfig: parsed, removedReports: removed });
    } else {
      record = buildAuthorizationRecord({ ...common, pluginsConfig: parsed });
    }
  } else {
    throw new Error(
      "--operation must be process-management.stage, app-customization.stage, views.stage, reports.stage, app-plugins.stage, plugin.install, app.deploy, app-acl.stage, field-acl.stage or record-acl.stage.",
    );
  }

  const warnings = [];
  if (preflight) {
    // Best-effort read-only GET of the current pre-live baseline; offline when unreachable.
    let client = null;
    try {
      client = createKintoneRestClient({ env: effective.values, allowApiToken: false });
    } catch {
      client = null;
    }
    const apiRoot = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
    warnings.push(...(await checkBaselineBeforeAuthorization({ ...preflight, client, apiRoot, appId })));
  }
  for (const warning of warnings) console.error(`WARNING: ${warning}`);

  const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const directory = path.join(repositoryRoot, "projects", project, "private", "authorization");
  await resolveProjectFile({ project, filePath: "PROJECT.md" }); // validates the project slug/workspace
  await mkdir(directory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/gu, "").slice(0, 13).toLowerCase();
  const fileName =
    argument("name") ??
    `approval-${stamp}-${operation === "app.deploy" ? `apps${deployApps.join("_")}`.slice(0, 40) : tenantScope ? "tenant" : `app${appId}`}-${operation.split(".")[0]}.json`;
  const recordPath = path.join(directory, fileName);
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, {
    flag: "wx",
  });
  // Prove the record loads under the same checks the stage commands apply.
  try {
    await loadMutationAuthorization({
      project,
      authorizationFile: fileName,
      tenantOrigin: tenant.origin,
      environment,
      profile,
      appId: tenantScope ? null : appId,
      guestSpaceId,
      operation,
    });
  } catch (error) {
    await rm(recordPath, { force: true });
    throw error;
  }
  console.log(
    JSON.stringify(
      {
        created: `projects/${project}/private/authorization/${fileName}`,
        operation,
        app: tenantScope ? null : appId,
        ...(operation === "app.deploy" ? { apps: record.limits.apps } : {}),
        expiresAt: record.expiresAt,
        limits: record.limits,
        ...(warnings.length ? { warnings } : {}),
        next: tenantScope
          ? `Pass --authorization ${fileName} to ${operation === "app.deploy" ? "app:deploy" : "plugins:install"}.`
          : `Pass --authorization ${fileName} to the stage command.`,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => reportCliError(error));
