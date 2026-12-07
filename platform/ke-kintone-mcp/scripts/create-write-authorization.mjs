import { createHash } from "node:crypto";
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
import { MCP_CHANGE_OPERATION, TICKET_DEFAULT_HOURS, expandTicketTools, recordsBackupProblem } from "./lib/access-policy.mjs";
import { appendAudit } from "../../../scripts/lib/audit-log.mjs";
import { checkpointForTicket, loadSnapshot, snapshotLine, userPath } from "./lib/app-snapshot.mjs";

const DEPLOY_LIKE = ["app.deploy", "app.revert"];

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  assertKnownFlags(process.argv, {
    valued: [
      "operation", "project", "environment", "profile", "app", "tools", "guest-space", "approval-reference", "valid-hours", "target",
      "config", "file", "zip", "name", "removed-states", "removed-actions-json", "removed-views-json",
      "removed-reports-json", "broaden-everyone-json", "records-query", "records-backup", "snapshot",
    ],
    boolean: ["replace-existing", "allow-field-delete"],
  });
  if (argument("name") !== undefined) assertAuthorizationFileName(argument("name"));
  // `--tools` without `--operation` means one production change ticket (mcp.change).
  const operation = argument("operation") ?? (argument("tools") !== undefined ? MCP_CHANGE_OPERATION : undefined);
  const project = argument("project");
  let environment = argument("environment");
  const profile = argument("profile") ?? null;
  const appId = argument("app");
  const guestSpaceId = argument("guest-space") ?? null;
  const approvalReference = argument("approval-reference");
  const validityHours = Number(argument("valid-hours") ?? (operation === MCP_CHANGE_OPERATION ? TICKET_DEFAULT_HOURS : 4));
  const target = argument("target") ?? "desktop";
  if (!approvalReference?.trim()) {
    throw new Error(
      "--approval-reference is required: cite the user's current chat approval (date + short quote). " +
        "Only create this file after the user approved this exact project/tenant/environment/App/operation.",
    );
  }
  const deployApps = DEPLOY_LIKE.includes(operation) || operation === MCP_CHANGE_OPERATION ? argumentList(process.argv, "app") : [];
  const tenantScope = operation === "plugin.install" || DEPLOY_LIKE.includes(operation) || operation === MCP_CHANGE_OPERATION;
  if (operation === MCP_CHANGE_OPERATION) {
    if (guestSpaceId !== null) throw new Error("mcp.change does not support --guest-space.");
  } else if (DEPLOY_LIKE.includes(operation)) {
    if (!deployApps.length) throw new Error(`--app is required for ${operation} (one or more App ids: --app 12 --app 13 or --app 12,13).`);
    if (guestSpaceId !== null) throw new Error(`${operation} does not support --guest-space.`);
  } else if (tenantScope) {
    if (appId !== undefined || guestSpaceId !== null) {
      throw new Error("plugin.install is tenant-scope: do not pass --app or --guest-space.");
    }
  } else if (!/^[1-9]\d*$/u.test(appId ?? "")) throw new Error("App ID must be a positive integer.");

  const effective = await loadEffectiveConfig();
  if (operation === MCP_CHANGE_OPERATION) {
    const selected = effective.profileState.profiles?.[effective.profileState.selected];
    if (!selected) throw new Error("mcp.change needs --profile NAME (a profile defined in .env).");
    environment ??= selected.role;
  }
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
  let checkpoint = null;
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
  } else if (operation === MCP_CHANGE_OPERATION) {
    const selected = effective.profileState.profiles?.[effective.profileState.selected];
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const profileLabel = selected?.name ?? "legacy";
    let recordsBackup = {};
    const mcpTools = expandTicketTools(String(argument("tools") ?? "").split(","));
    const backupProblem = recordsBackupProblem({
      role: selected?.role, tools: mcpTools,
      hasBackup: argument("records-query") !== undefined || argumentList(process.argv, "records-backup").length > 0,
    });
    if (backupProblem) throw new Error(backupProblem);
    // Automatic checkpoint on production: snapshot every listed App (and back up records when --records-query is given).
    if (selected?.role === "production" && deployApps.length) {
      await resolveProjectFile({ project, filePath: "PROJECT.md" }); // validates the project workspace
      const privateDir = path.join(repoRoot, "projects", project, "private");
      checkpoint = await checkpointForTicket({
        client: createKintoneRestClient({ env: effective.values }), apps: deployApps,
        snapshotRoot: path.join(privateDir, "snapshots", profileLabel), backupRoot: path.join(privateDir, "backups", profileLabel),
        recordsQuery: argument("records-query"), profile: profileLabel, role: selected.role, origin: tenant.origin, relativeTo: repoRoot,
      });
      recordsBackup = { ...checkpoint.recordsBackup };
    } else if (argument("records-query") !== undefined) {
      console.error("NOTE: --records-query ignored (test profile or no App listed): no backup is needed.");
    }
    for (const file of argumentList(process.argv, "records-backup")) {
      const absolute = await resolveProjectFile({ project, filePath: file });
      const bytes = await readFile(absolute);
      const backup = JSON.parse(bytes.toString("utf8"));
      if (backup.profile !== profileLabel || !deployApps.includes(String(backup.app))) {
        throw new Error(`--records-backup ${path.basename(absolute)} was taken for another profile or an App not listed in --app.`);
      }
      recordsBackup[String(backup.app)] = createHash("sha256").update(bytes).digest("hex");
    }
    record = buildAuthorizationRecord({
      ...common,
      mcpApps: deployApps,
      mcpTools,
      snapshots: checkpoint?.snapshots,
      recordsBackup,
    });
  } else if (operation === "app.restore") {
    // Binds the exact snapshot (manifest sha256). On production, first checkpoint the live App so the restore can be undone.
    if (!argument("snapshot")) throw new Error("--snapshot <dir> is required for app.restore.");
    const snapshot = await loadSnapshot(userPath(argument("snapshot"))); // throws when a file hash does not match
    if (snapshot.manifest.source !== "migrate" && String(snapshot.manifest.app) !== String(appId)) {
      throw new Error(`Snapshot is for App ${snapshot.manifest.app}, not --app ${appId}.`);
    }
    const selected = effective.profileState.profiles?.[effective.profileState.selected];
    if (selected?.role === "production") {
      const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
      await resolveProjectFile({ project, filePath: "PROJECT.md" });
      const privateDir = path.join(repoRoot, "projects", project, "private");
      checkpoint = await checkpointForTicket({
        client: createKintoneRestClient({ env: effective.values }), apps: [appId],
        snapshotRoot: path.join(privateDir, "snapshots", selected.name), backupRoot: path.join(privateDir, "backups", selected.name),
        profile: selected.name, role: selected.role, origin: tenant.origin, relativeTo: repoRoot,
      });
      for (const result of checkpoint.results) console.error(`before-restore checkpoint: ${snapshotLine(result, repoRoot)}`);
    }
    record = buildAuthorizationRecord({
      ...common, restore: { snapshotManifestSha256: snapshot.manifestSha256, allowFieldDelete: process.argv.includes("--allow-field-delete") },
    });
  } else if (DEPLOY_LIKE.includes(operation)) {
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
      "--operation must be mcp.change (or give --tools), app.restore, process-management.stage, app-customization.stage, views.stage, reports.stage, app-plugins.stage, plugin.install, app.deploy, app-acl.stage, field-acl.stage or record-acl.stage.",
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
  const stamp = new Date().toISOString().replace(/[-:]/gu, "").slice(0, operation === MCP_CHANGE_OPERATION ? 15 : 13).toLowerCase();
  const fileName =
    argument("name") ??
    `approval-${stamp}-${DEPLOY_LIKE.includes(operation) ? `apps${deployApps.join("_")}`.slice(0, 40) : operation === MCP_CHANGE_OPERATION ? String(profile).toLowerCase() : tenantScope ? "tenant" : `app${appId}`}-${operation === "app.restore" ? "restore" : operation.split(".")[0]}.json`;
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
  appendAudit({
    phase: "post", host: "cli", channel: "rest", tool: `authorize:write ${operation}`, profile, origin: tenant.origin,
    role: environment === "production" ? "production" : "test", apps: record.limits.apps ?? (appId ? [appId] : []),
    decision: "allow", result: "ok", reason: "authorization record created", ticketSha256: createHash("sha256").update(await readFile(recordPath)).digest("hex"),
  }, { project });
  if (operation === MCP_CHANGE_OPERATION) {
    // Compact summary; the full limits are in the ticket file.
    const apps = record.limits.apps.join(",") || "-";
    console.log(`ticket ${profile} (${environment}): projects/${project}/private/authorization/${fileName}`);
    console.log(`  apps ${apps} | tools ${record.limits.tools.length} | expires ${record.expiresAt}${record.limits.recordsBackup ? ` | records backup: app ${Object.keys(record.limits.recordsBackup).join(",")}` : ""}`);
    for (const result of checkpoint?.results ?? []) console.log(`  ${snapshotLine(result, path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."))}`);
    for (const backup of checkpoint?.backups ?? []) console.log(`  backup app ${backup.app}: ${backup.count} records, sha256 ${backup.sha256.slice(0, 12)}...`);
    if (checkpoint?.results.some((item) => item.unreadable.length)) console.log("  WARNING: some areas were unreadable; the snapshot is incomplete (see above).");
    if (checkpoint === null && environment === "production") console.log("  no checkpoint taken (no App listed).");
    return;
  }
  console.log(
    JSON.stringify(
      {
        created: `projects/${project}/private/authorization/${fileName}`,
        operation,
        app: tenantScope ? null : appId,
        ...(DEPLOY_LIKE.includes(operation) ? { apps: record.limits.apps } : {}),
        ...(operation === MCP_CHANGE_OPERATION ? { tools: record.limits.tools } : {}),
        expiresAt: record.expiresAt,
        limits: record.limits,
        ...(warnings.length ? { warnings } : {}),
        next: operation === MCP_CHANGE_OPERATION
          ? `One ticket for this whole change: the MCP hook now allows these tools on these Apps until expiresAt. No --authorization flag is needed.`
          : tenantScope
          ? `Pass --authorization ${fileName} to ${DEPLOY_LIKE.includes(operation) ? "app:deploy (add --revert for app.revert)" : "plugins:install"}.`
          : operation === "app.restore"
          ? `Pass --authorization ${fileName} to app:restore (it stages to preview only; deploy needs a separate app.deploy ticket).`
          : `Pass --authorization ${fileName} to the stage command.`,
      },
      null,
      2,
    ),
  );
}

main().catch((error) => reportCliError(error));
