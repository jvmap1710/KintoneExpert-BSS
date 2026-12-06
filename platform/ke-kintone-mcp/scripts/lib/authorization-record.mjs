import { createHash } from "node:crypto";
import path from "node:path";
import { firstStatusFieldEntityWarning, validateProcessConfig } from "./process-management-verification.mjs";
import {
  sha256Hex as stageSha256,
  validatePluginsConfig,
  validateReportsConfig,
  validateViewsConfig,
} from "./app-settings-stage.mjs";
import { aclKindForOperation, buildAclLimits } from "./acl-stage.mjs";
import { MCP_CHANGE_OPERATION, TOOL_POLICY } from "./access-policy.mjs";

const MAX_VALIDITY_HOURS = 24;

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Build an approval record in the exact shape loadMutationAuthorization
 * validates. The caller must only use this after the user's current chat
 * approval named the project, tenant, environment, App, operation and limits.
 */
export function buildAuthorizationRecord({
  operation,
  project,
  tenantOrigin,
  environment,
  profile = null,
  appId = null,
  guestSpaceId = null,
  approvalReference,
  validityHours = 4,
  now = Date.now(),
  processConfig,
  removedStates = [],
  removedActions = [],
  customization,
  viewsConfig,
  removedViews = [],
  reportsConfig,
  removedReports = [],
  pluginsConfig,
  pluginInstall,
  deployApps,
  mcpApps,
  mcpTools,
  snapshots,
  recordsBackup,
  aclConfig,
  broadenedEveryone = [],
  restore,
}) {
  if (!Number.isFinite(validityHours) || validityHours <= 0 || validityHours > MAX_VALIDITY_HOURS) {
    throw new Error(`Validity must be greater than 0 and at most ${MAX_VALIDITY_HOURS} hours.`);
  }
  let limits;
  if (operation === "process-management.stage") {
    // Same normalization the stage command uses: validate, then hash JSON.stringify(config).
    const config = validateProcessConfig(structuredClone(processConfig));
    const warning = firstStatusFieldEntityWarning(config);
    if (warning) console.error(warning);
    limits = {
      configSha256: sha256Hex(JSON.stringify(config)),
      removedStates: [...removedStates],
      removedActions: removedActions.map(({ name, from, to }) => ({ name, from, to })),
    };
  } else if (operation === "app-customization.stage") {
    const { filePath, bytes, target = "desktop", replaceExisting = false } = customization ?? {};
    limits = {
      fileName: path.basename(filePath),
      target,
      sha256: sha256Hex(bytes),
      maxFileBytes: bytes.byteLength,
      replaceExisting,
    };
  } else if (operation === "views.stage") {
    const config = validateViewsConfig(structuredClone(viewsConfig));
    limits = {
      configSha256: stageSha256(JSON.stringify(config)),
      viewNames: Object.keys(config.views),
      removedViews: [...removedViews],
    };
  } else if (operation === "reports.stage") {
    const config = validateReportsConfig(structuredClone(reportsConfig));
    limits = {
      configSha256: stageSha256(JSON.stringify(config)),
      reportNames: Object.keys(config.reports),
      removedReports: [...removedReports],
    };
  } else if (operation === "app-plugins.stage") {
    const config = validatePluginsConfig(structuredClone(pluginsConfig));
    limits = {
      configSha256: stageSha256(JSON.stringify(config)),
      pluginIds: [...config.add],
    };
  } else if (operation === "plugin.install") {
    // Tenant scope: no App, no guest space. The ZIP hash is bound as configSha256.
    const { filePath, bytes } = pluginInstall ?? {};
    if (!filePath || !bytes?.byteLength) throw new Error("plugin.install needs the plug-in ZIP path and bytes.");
    if (appId !== null && appId !== undefined) throw new Error("plugin.install is tenant-scope: do not pass an App ID.");
    if (guestSpaceId !== null) throw new Error("plugin.install is tenant-scope: do not pass a guest space.");
    limits = {
      fileName: path.basename(filePath),
      configSha256: sha256Hex(bytes),
      maxFileBytes: bytes.byteLength,
    };
  } else if (operation === "app.deploy" || operation === "app.revert") {
    // Multi-App scope: no single App on the record; limits.apps is the exact bound list.
    if (appId !== null && appId !== undefined) throw new Error(`${operation} binds Apps through --app list, not a single App ID.`);
    if (guestSpaceId !== null) throw new Error(`${operation} does not support guest spaces; use MCP or the admin UI for guest-space Apps.`);
    const apps = [...new Set((deployApps ?? []).map(String))];
    if (!apps.length || apps.length > 50 || !apps.every((id) => /^[1-9]\d*$/u.test(id))) {
      throw new Error(`${operation} needs one or more distinct positive App ids (--app 12 --app 13 or --app 12,13).`);
    }
    limits = { apps: apps.sort((a, b) => Number(a) - Number(b)) };
  } else if (operation === "app.restore") {
    // Single App; binds the exact snapshot (manifest hash) and whether fields may be deleted.
    if (!/^[1-9]\d*$/u.test(String(appId ?? ""))) throw new Error("app.restore needs --app (one App id).");
    if (guestSpaceId !== null) throw new Error("app.restore does not support guest spaces.");
    if (!/^[a-f0-9]{64}$/u.test(restore?.snapshotManifestSha256 ?? "")) throw new Error("app.restore needs the snapshot manifest sha256.");
    limits = { snapshotManifestSha256: restore.snapshotManifestSha256, allowFieldDelete: restore.allowFieldDelete === true };
  } else if (operation === MCP_CHANGE_OPERATION) {
    // One production change ticket: many Apps x many MCP write tools (the hook enforces it).
    if (appId !== null && appId !== undefined) throw new Error("mcp.change binds Apps through the --app list, not a single App ID.");
    if (guestSpaceId !== null) throw new Error("mcp.change does not support guest spaces.");
    if (!profile) throw new Error("mcp.change needs --profile (the production profile name).");
    const apps = [...new Set((mcpApps ?? []).map(String))];
    if (apps.length > 50 || !apps.every((id) => /^[1-9]\d*$/u.test(id))) throw new Error("mcp.change --app must be up to 50 distinct positive App ids.");
    const tools = [...new Set(mcpTools ?? [])].sort();
    if (!tools.length || !tools.every((name) => TOOL_POLICY[name])) throw new Error("mcp.change needs known MCP tools (--tools write or tool names).");
    limits = { apps: apps.sort((a, b) => Number(a) - Number(b)), tools };
    // Checkpoint evidence (not enforced by the hook): per App snapshot dir + manifest hash + revision.
    if (snapshots && Object.keys(snapshots).length) {
      limits.snapshots = {};
      for (const [id, item] of Object.entries(snapshots)) {
        if (!limits.apps.includes(id) || !/^[a-f0-9]{64}$/u.test(item?.manifestSha256 ?? "") || typeof item.dir !== "string") {
          throw new Error("mcp.change snapshots must be {app: {dir, manifestSha256, revision}} for listed Apps.");
        }
        limits.snapshots[id] = { dir: item.dir, manifestSha256: item.manifestSha256, revision: String(item.revision ?? "unknown") };
      }
    }
    // Records backup per App (enforced by the hook for update/statuses/delete record tools).
    if (recordsBackup && Object.keys(recordsBackup).length) {
      limits.recordsBackup = {};
      for (const [id, hash] of Object.entries(recordsBackup)) {
        if (!limits.apps.includes(id) || !/^[a-f0-9]{64}$/u.test(hash ?? "")) throw new Error("mcp.change recordsBackup must be {app: sha256} for listed Apps.");
        limits.recordsBackup[id] = hash;
      }
    }
  } else if (aclKindForOperation(operation)) {
    limits = buildAclLimits(aclKindForOperation(operation), structuredClone(aclConfig), { broadenedEveryone });
  } else {
    throw new Error(
      "--operation must be mcp.change, app.revert, app.restore, process-management.stage, app-customization.stage, views.stage, reports.stage, app-plugins.stage, plugin.install, app.deploy, app-acl.stage, field-acl.stage or record-acl.stage.",
    );
  }
  const issuedAt = new Date(now - 1000);
  const expiresAt = new Date(now + validityHours * 3600 * 1000);
  return {
    version: 1,
    status: "approved",
    taskMode: "approved-write",
    readOnly: false,
    revokedAt: null,
    issuedAt: issuedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    project,
    tenantOrigin,
    environment,
    ...(profile ? { profile } : {}),
    app: appId === null || appId === undefined ? null : String(appId),
    guestSpace: guestSpaceId === null ? null : String(guestSpaceId),
    operation,
    approvalReference,
    limits,
  };
}
