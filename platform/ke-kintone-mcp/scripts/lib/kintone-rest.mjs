import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseEnv } from "node:util";
import { validateProject } from "../../../../scripts/lib/project-state.mjs";
import { appendAudit } from "../../../../scripts/lib/audit-log.mjs";
import {
  assertPluginsMutation,
  assertReportsMutation,
  assertViewsMutation,
} from "./app-settings-stage.mjs";
import { ProfileError, applyProfile, parseProfiles, selectProfile } from "./env-profiles.mjs";
import { MCP_CHANGE_OPERATION, decideRest } from "./access-policy.mjs";
import { appSpaceCacheFile, readAppSpaces } from "./app-space-cache.mjs";
import { ACL_KINDS, aclKindForOperation, assertAclMutation, validateAclLimits } from "./acl-stage.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../");
const packageEnvPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.env");
const CONFIG_KEYS = [
  "KINTONE_BASE_URL",
  "KINTONE_USERNAME",
  "KINTONE_PASSWORD",
  "KINTONE_API_TOKEN",
  "KINTONE_BASIC_AUTH_USERNAME",
  "KINTONE_BASIC_AUTH_PASSWORD",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "KINTONE_TENANT_ROLE",
];
export const TENANT_ROLES = Object.freeze(["test", "production", "mixed"]);
const KNOWN_ENVIRONMENTS = new Set([
  "development",
  "test",
  "demo",
  "staging",
  "production",
]);
const RETRYABLE_READ_STATUSES = new Set([408, 429, 502, 503, 504]);
const credentialHeaderNames = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-cybozu-authorization",
  "x-cybozu-api-token",
]);
const mutationContexts = new WeakMap();
// Tenant-scope operations have no App and no guest space (authorization.app/guestSpace are null).
// app.deploy binds a list of App ids in limits.apps instead of a single authorization.app.
const TENANT_OPERATIONS = new Set(["plugin.install", "app.deploy", "app.revert", MCP_CHANGE_OPERATION]);
// app.revert discards the staged (preview) changes of the listed Apps; it never deploys.
const DEPLOY_LIKE = new Set(["app.deploy", "app.revert"]);
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 10;

// KE_MAX_CONCURRENCY: default 4, at most 10. Invalid or < 1 falls back to the default.
export function resolveConcurrency(env = process.env, override) {
  const raw = override ?? env?.KE_MAX_CONCURRENCY;
  const value = Number(raw);
  if (raw === undefined || raw === "" || !Number.isInteger(value) || value < 1) return DEFAULT_CONCURRENCY;
  return Math.min(value, MAX_CONCURRENCY);
}
const MAX_AUTHORIZATION_SPAN_MS = 24 * 3600 * 1000 + 5000;

export async function loadEffectiveConfig({
  env = process.env,
  envFilePath = packageEnvPath,
  tolerateProfileErrors = false,
  profile,
  argv = process.argv,
} = {}) {
  let fileValues = Object.create(null);
  let filePresent = false;
  if (envFilePath) {
    try {
      fileValues = parseEnv(await readFile(envFilePath, "utf8"));
      filePresent = true;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const inheritedValues = { ...env };
  const conflictingKeys = CONFIG_KEYS.filter(
    (key) =>
      fileValues[key] !== undefined &&
      inheritedValues[key] !== undefined &&
      fileValues[key] !== inheritedValues[key],
  );
  const rawValues = { ...fileValues, ...inheritedValues };
  let values = rawValues;
  // Profiles mode: the active profile is mapped onto the KINTONE_* keys every consumer reads.
  // profileState holds no secrets. Invalid profiles throw unless the caller (readiness) tolerates them.
  let profileState;
  try {
    const parsed = parseProfiles(values);
    let selected = null;
    if (parsed.mode === "profiles") {
      // Without a profile name only readiness-style callers (tolerate) may proceed; nothing is mapped.
      const name = profile ?? cliFlag(argv, "profile");
      if (name || !tolerateProfileErrors) {
        selected = selectProfile(parsed, name);
        assertEnvironmentMatchesRole(selected, cliFlag(argv, "environment"));
        values = applyProfile(values, selected);
      }
    } else if (profile ?? cliFlag(argv, "profile")) {
      throw new ProfileError("--profile was given but .env has no KE_ENV_<NAME>_* profiles (legacy mode).");
    }
    profileState = { ...parsed, selected: selected?.name ?? null, error: null };
  } catch (error) {
    if (!(error instanceof ProfileError) || !tolerateProfileErrors) throw error;
    profileState = { mode: "invalid", profiles: {}, selected: null, error: error.message, incomplete: error.incomplete };
  }
  // rawValues (pre-mapping, may hold every profile's secrets) exists only for start-mcp's allowlisted child env.
  return { values, rawValues, conflictingKeys, filePresent, profileState };
}

// Value of --name <v> or --name=<v> in argv, undefined when absent.
export function cliFlag(argv, name) {
  const tokens = argv.slice(2);
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === `--${name}`) return tokens[index + 1];
    if (tokens[index].startsWith(`--${name}=`)) return tokens[index].slice(name.length + 3);
  }
  return undefined;
}

// --environment must equal the profile role (production <-> production, test <-> test).
export function assertEnvironmentMatchesRole(profile, environment) {
  if (environment === undefined) return;
  if (String(environment).trim().toLowerCase() !== profile.role) {
    throw new ProfileError(
      `--environment ${String(environment).slice(0, 20)} does not match profile ${profile.name} (role ${profile.role}). Use --environment ${profile.role} or pick the right --profile.`,
    );
  }
}

export function resolveTenantRole(values = {}) {
  const raw = String(values.KINTONE_TENANT_ROLE ?? "").trim().toLowerCase();
  if (!raw) return { role: "unknown", valid: true };
  if (TENANT_ROLES.includes(raw)) return { role: raw, valid: true };
  return { role: "unknown", valid: false };
}

export function reportConfigConflicts(config, write = console.error) {
  if (!config.conflictingKeys?.length) return;
  write(
    `Inherited environment overrides .env for: ${config.conflictingKeys.join(", ")}. ` +
      "The inherited values are being used; values are not printed.",
  );
}

export function validateKintoneBaseUrl(value) {
  if (!value) throw new Error("KINTONE_BASE_URL is required.");
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("KINTONE_BASE_URL must be an HTTPS base URL.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname)
  ) {
    throw new Error(
      "KINTONE_BASE_URL must be an HTTPS origin without credentials, path, query, or fragment.",
    );
  }
  return url;
}

export function assertSecureTls(env = process.env) {
  if (String(env.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") {
    throw new Error(
      "NODE_TLS_REJECT_UNAUTHORIZED disables certificate verification; refusing credentialed Kintone operations.",
    );
  }
}

function encode(value) {
  return Buffer.from(value, "utf8").toString("base64");
}

export function buildKintoneAuthHeaders(
  env = process.env,
  { allowApiToken = true } = {},
) {
  const hasPassword = Boolean(env.KINTONE_USERNAME && env.KINTONE_PASSWORD);
  const hasApiToken = Boolean(env.KINTONE_API_TOKEN);

  if (hasPassword === hasApiToken) {
    throw new Error(
      "Configure exactly one Kintone authentication method: username/password OR API token.",
    );
  }
  if (hasApiToken && !allowApiToken) {
    throw new Error(
      "This Kintone REST operation requires username/password, session, or OAuth.",
    );
  }

  const headers = hasPassword
    ? {
        "X-Cybozu-Authorization": encode(
          `${env.KINTONE_USERNAME}:${env.KINTONE_PASSWORD}`,
        ),
      }
    : { "X-Cybozu-API-Token": env.KINTONE_API_TOKEN };

  const hasBasicUsername = Boolean(env.KINTONE_BASIC_AUTH_USERNAME);
  const hasBasicPassword = Boolean(env.KINTONE_BASIC_AUTH_PASSWORD);
  if (hasBasicUsername !== hasBasicPassword) {
    throw new Error(
      "Configure both KINTONE_BASIC_AUTH_USERNAME and KINTONE_BASIC_AUTH_PASSWORD, or neither.",
    );
  }
  if (hasBasicUsername) {
    headers.Authorization = `Basic ${encode(
      `${env.KINTONE_BASIC_AUTH_USERNAME}:${env.KINTONE_BASIC_AUTH_PASSWORD}`,
    )}`;
  }

  return headers;
}

function isPositiveInteger(value) {
  return /^[1-9]\d*$/u.test(String(value ?? ""));
}

export function buildConnectionProbe({ env, appId, guestSpaceId } = {}) {
  const hasPassword = Boolean(env?.KINTONE_USERNAME && env?.KINTONE_PASSWORD);
  const hasApiToken = Boolean(env?.KINTONE_API_TOKEN);
  if (hasPassword === hasApiToken) {
    throw new Error(
      "Configure exactly one Kintone authentication method: username/password OR API token.",
    );
  }
  if (appId !== undefined && !isPositiveInteger(appId)) {
    throw new Error("App ID must be a positive integer.");
  }
  if (guestSpaceId !== undefined && !isPositiveInteger(guestSpaceId)) {
    throw new Error("Guest Space ID must be a positive integer.");
  }
  if (guestSpaceId !== undefined && appId === undefined) {
    throw new Error("--guest-space requires an explicit --app scope.");
  }
  if (hasApiToken && appId === undefined) {
    throw new Error(
      "API-token authentication requires --app because Get Apps does not support API tokens. Use Get App with an explicit App ID.",
    );
  }

  const apiRoot = guestSpaceId
    ? `/k/guest/${guestSpaceId}/v1`
    : "/k/v1";
  if (appId !== undefined) {
    return {
      authKind: hasPassword ? "username/password" : "API token",
      path: `${apiRoot}/app.json?id=${encodeURIComponent(appId)}`,
      appId: String(appId),
      guestSpaceId: guestSpaceId === undefined ? null : String(guestSpaceId),
    };
  }
  return {
    authKind: "username/password",
    path: "/k/v1/apps.json?limit=1",
    appId: null,
    guestSpaceId: null,
  };
}

function pathEquals(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function pathIsWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative))
  );
}

async function requireCanonicalDirectory(target, description) {
  const info = await lstat(target).catch(() => null);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`${description} must be an existing non-symlink directory.`);
  }
  const canonical = await realpath(target);
  if (!pathEquals(canonical, target)) {
    throw new Error(`${description} must resolve to its canonical path.`);
  }
  return canonical;
}

export async function resolveProjectFile({
  repositoryRoot: root = repositoryRoot,
  project,
  filePath,
} = {}) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(project ?? "")) {
    throw new Error("--project must be a valid explicit project slug.");
  }
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("An explicit file path under the bound project workspace is required.");
  }

  const canonicalRepositoryRoot = await realpath(root);
  const canonicalProjectsPath = await requireCanonicalDirectory(
    path.join(canonicalRepositoryRoot, "projects"),
    "projects/",
  );
  const projectPath = path.join(canonicalProjectsPath, project);
  const canonicalProjectPath = await requireCanonicalDirectory(
    projectPath,
    `Project ${project}`,
  );
  if (
    !pathEquals(path.dirname(canonicalProjectPath), canonicalProjectsPath) ||
    path.basename(canonicalProjectPath) !== project
  ) {
    throw new Error("Project path does not match the explicit project slug.");
  }
  const projectErrors = await validateProject(canonicalRepositoryRoot, project);
  if (projectErrors.length) {
    throw new Error(`Project ${project} is not valid: ${projectErrors.join("; ")}`);
  }
  // Relative paths: under projects/<slug>/ first; a Kit-root path (projects/<slug>/...) is accepted too.
  const fromProject = path.resolve(canonicalProjectPath, filePath);
  const fromRoot = path.resolve(canonicalRepositoryRoot, filePath);
  const candidatePath = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : !(await lstat(fromProject).catch(() => null)) && pathIsWithin(canonicalProjectPath, fromRoot) ? fromRoot : fromProject;
  if (!pathIsWithin(canonicalProjectPath, candidatePath)) {
    throw new Error("Input/config files must be under the bound project's canonical workspace.");
  }
  const info = await lstat(candidatePath).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink()) {
    throw new Error(`Input/config file must be an existing regular, non-symlink file (looked for ${path.relative(canonicalRepositoryRoot, candidatePath).split(path.sep).join("/")}; relative paths start at projects/${project}/ or the Kit root).`);
  }
  const canonicalFilePath = await realpath(candidatePath);
  if (
    !pathEquals(canonicalFilePath, candidatePath) ||
    !pathIsWithin(canonicalProjectPath, canonicalFilePath)
  ) {
    throw new Error("Input/config file must resolve under the bound project's canonical workspace.");
  }
  return canonicalFilePath;
}

function scopeId(value) {
  return value === null || value === undefined ? null : String(value);
}

function parseTimestamp(value, label) {
  if (typeof value !== "string" || !value.endsWith("Z")) {
    throw new Error(`Authorization ${label} must be an ISO UTC timestamp.`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Authorization ${label} must be an ISO UTC timestamp.`);
  }
  return parsed;
}

function validateLimits(authorization, expectedOperation) {
  const limits = authorization.limits;
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw new Error("Authorization limits must be a JSON object.");
  }
  if (expectedOperation === "app-customization.stage") {
    if (
      typeof limits.fileName !== "string" ||
      path.basename(limits.fileName) !== limits.fileName ||
      !["desktop", "mobile"].includes(limits.target) ||
      !/^[a-f0-9]{64}$/u.test(limits.sha256 ?? "") ||
      !Number.isSafeInteger(limits.maxFileBytes) ||
      limits.maxFileBytes < 1 ||
      typeof limits.replaceExisting !== "boolean"
    ) {
      throw new Error(
        "Customization authorization limits must bind fileName, target, sha256, maxFileBytes, and replaceExisting.",
      );
    }
  } else if (expectedOperation === "process-management.stage") {
    if (
      !/^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") ||
      !Array.isArray(limits.removedStates) ||
      !limits.removedStates.every((name) => typeof name === "string") ||
      !Array.isArray(limits.removedActions) ||
      !limits.removedActions.every(
        (action) =>
          action &&
          typeof action.name === "string" &&
          typeof action.from === "string" &&
          typeof action.to === "string",
      )
    ) {
      throw new Error(
        "Process authorization limits must bind configSha256, removedStates, and removedActions.",
      );
    }
  } else if (expectedOperation === "views.stage") {
    const nameList = (value) =>
      Array.isArray(value) && value.every((name) => typeof name === "string" && name);
    if (
      !/^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") ||
      !nameList(limits.viewNames) ||
      !nameList(limits.removedViews)
    ) {
      throw new Error("Views authorization limits must bind configSha256, viewNames, and removedViews.");
    }
  } else if (expectedOperation === "reports.stage") {
    const nameList = (value) =>
      Array.isArray(value) && value.every((name) => typeof name === "string" && name);
    if (
      !/^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") ||
      !nameList(limits.reportNames) ||
      !nameList(limits.removedReports)
    ) {
      throw new Error("Reports authorization limits must bind configSha256, reportNames, and removedReports.");
    }
  } else if (expectedOperation === "app-plugins.stage") {
    if (
      !/^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") ||
      !Array.isArray(limits.pluginIds) ||
      !limits.pluginIds.length ||
      !limits.pluginIds.every((id) => /^[a-z]{32}$/u.test(id))
    ) {
      throw new Error("Plug-in authorization limits must bind configSha256 and pluginIds.");
    }
  } else if (expectedOperation === "plugin.install") {
    if (
      typeof limits.fileName !== "string" ||
      path.basename(limits.fileName) !== limits.fileName ||
      !/\.zip$/iu.test(limits.fileName) ||
      !/^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") ||
      !Number.isSafeInteger(limits.maxFileBytes) ||
      limits.maxFileBytes < 1
    ) {
      throw new Error("Plug-in install authorization limits must bind fileName (.zip), configSha256 and maxFileBytes.");
    }
  } else if (expectedOperation === "app.restore") {
    if (!/^[a-f0-9]{64}$/u.test(limits.snapshotManifestSha256 ?? "") || typeof limits.allowFieldDelete !== "boolean") {
      throw new Error("Restore authorization limits must bind snapshotManifestSha256 and allowFieldDelete.");
    }
  } else if (DEPLOY_LIKE.has(expectedOperation)) {
    if (
      !Array.isArray(limits.apps) ||
      !limits.apps.length ||
      limits.apps.length > 50 ||
      !limits.apps.every((id) => typeof id === "string" && /^[1-9]\d*$/u.test(id)) ||
      new Set(limits.apps).size !== limits.apps.length
    ) {
      throw new Error("Deploy authorization limits must bind apps: a non-empty list of distinct App ids.");
    }
  } else if (expectedOperation === MCP_CHANGE_OPERATION) {
    if (
      !Array.isArray(limits.apps) ||
      limits.apps.length > 50 ||
      !limits.apps.every((id) => typeof id === "string" && /^[1-9]\d*$/u.test(id)) ||
      new Set(limits.apps).size !== limits.apps.length ||
      !Array.isArray(limits.tools) ||
      !limits.tools.length ||
      !limits.tools.every((name) => typeof name === "string" && /^kintone-[a-z-]+$/u.test(name))
    ) {
      throw new Error("MCP change authorization limits must bind apps (distinct App ids) and tools (kintone-* names).");
    }
    for (const key of ["snapshots", "recordsBackup"]) {
      if (limits[key] === undefined) continue;
      const entries = limits[key] && typeof limits[key] === "object" && !Array.isArray(limits[key]) ? Object.entries(limits[key]) : null;
      const valid = (value) => (key === "recordsBackup" ? /^[a-f0-9]{64}$/u.test(value ?? "") : /^[a-f0-9]{64}$/u.test(value?.manifestSha256 ?? "") && typeof value.dir === "string");
      if (!entries || !entries.every(([id, value]) => limits.apps.includes(id) && valid(value))) {
        throw new Error(`MCP change authorization limits.${key} must map listed App ids to ${key === "recordsBackup" ? "sha256" : "{dir, manifestSha256, revision}"}.`);
      }
    }
  } else if (aclKindForOperation(expectedOperation)) {
    const kind = aclKindForOperation(expectedOperation);
    if (!validateAclLimits(kind, limits)) {
      throw new Error(
        `${kind[0].toUpperCase()}${kind.slice(1)} ACL authorization limits must bind configSha256, ${ACL_KINDS[kind].limitsList}, ${ACL_KINDS[kind].limitsRemoved} and broadenedEveryone.`,
      );
    }
  } else {
    throw new Error("Unsupported mutation operation.");
  }
  return structuredClone(limits);
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function assertActiveAuthorizationRecord(authorization, now = Date.now()) {
  if (
    authorization?.version !== 1 ||
    authorization.status !== "approved" ||
    authorization.taskMode !== "approved-write" ||
    authorization.readOnly !== false ||
    authorization.revokedAt !== null
  ) {
    throw new Error("Authorization is revoked or no longer an active approved write context.");
  }
  const issuedAt = parseTimestamp(authorization.issuedAt, "issuedAt");
  const expiresAt = parseTimestamp(authorization.expiresAt, "expiresAt");
  if (issuedAt > now || expiresAt <= issuedAt || expiresAt <= now) {
    throw new Error("Authorization is expired or has an invalid validity period.");
  }
  return { issuedAt, expiresAt };
}

export async function loadMutationAuthorization({
  repositoryRoot: root = repositoryRoot,
  project,
  authorizationFile,
  tenantOrigin,
  environment,
  appId = null,
  guestSpaceId = null,
  operation,
  profile = cliFlag(process.argv, "profile") ?? null,
  envFilePath,
  now = Date.now(),
} = {}) {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(project ?? "")) {
    throw new Error("--project must be a valid explicit project slug.");
  }
  if (
    typeof authorizationFile !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,80}\.json$/u.test(authorizationFile) ||
    authorizationFile.includes("..")
  ) {
    throw new Error(
      "--authorization must be a JSON filename (ending in .json, letters/digits/dot/dash/underscore, no folders) stored under projects/<project>/private/authorization/" +
        (typeof authorizationFile === "string" && authorizationFile
          ? `; got "${authorizationFile.slice(0, 90)}".`
          : "; no value was given (pass --authorization <file>.json)."),
    );
  }
  if (!KNOWN_ENVIRONMENTS.has(environment)) {
    throw new Error(
      "--environment must be development, test, demo, staging, or production.",
    );
  }
  const tenantScope = TENANT_OPERATIONS.has(operation);
  if (tenantScope) {
    if ((appId ?? null) !== null || (guestSpaceId ?? null) !== null) {
      throw new Error(`${operation} is tenant-scope: do not pass an App ID or guest space.`);
    }
    appId = null;
    guestSpaceId = null;
  } else {
    if (!isPositiveInteger(appId)) throw new Error("App ID must be a positive integer.");
    if (guestSpaceId !== null && !isPositiveInteger(guestSpaceId)) {
      throw new Error("Guest Space ID must be a positive integer.");
    }
  }
  const expectedTenant = validateKintoneBaseUrl(tenantOrigin);
  if (expectedTenant.origin !== tenantOrigin) {
    throw new Error("Authorization tenantOrigin must be a canonical HTTPS origin.");
  }

  const canonicalRepositoryRoot = await realpath(root);
  const projectsPath = path.join(canonicalRepositoryRoot, "projects");
  const canonicalProjectsPath = await requireCanonicalDirectory(
    projectsPath,
    "projects/",
  );
  const projectPath = path.join(canonicalProjectsPath, project);
  const canonicalProjectPath = await requireCanonicalDirectory(
    projectPath,
    `Project ${project}`,
  );
  if (
    !pathEquals(path.dirname(canonicalProjectPath), canonicalProjectsPath) ||
    path.basename(canonicalProjectPath) !== project
  ) {
    throw new Error("Project path does not match the explicit project slug.");
  }
  const projectErrors = await validateProject(canonicalRepositoryRoot, project);
  if (projectErrors.length) {
    throw new Error(`Project ${project} is not valid: ${projectErrors.join("; ")}`);
  }

  const privatePath = path.join(canonicalProjectPath, "private");
  const canonicalPrivatePath = await requireCanonicalDirectory(
    privatePath,
    "Project private/",
  );
  if (!pathIsWithin(canonicalProjectPath, canonicalPrivatePath)) {
    throw new Error("Project private/ resolves outside the validated project.");
  }
  const authorizationPath = path.join(canonicalPrivatePath, "authorization");
  const canonicalAuthorizationPath = await requireCanonicalDirectory(
    authorizationPath,
    "Project private/authorization/",
  );
  if (!pathIsWithin(canonicalPrivatePath, canonicalAuthorizationPath)) {
    throw new Error("Authorization directory resolves outside project private/.");
  }
  const filePath = path.join(canonicalAuthorizationPath, authorizationFile);
  const fileInfo = await lstat(filePath).catch(() => null);
  if (!fileInfo?.isFile() || fileInfo.isSymbolicLink()) {
    throw new Error("Authorization file must be an existing regular, non-symlink file.");
  }
  const canonicalFilePath = await realpath(filePath);
  if (
    !pathIsWithin(canonicalAuthorizationPath, canonicalFilePath) ||
    !pathEquals(canonicalFilePath, filePath)
  ) {
    throw new Error("Authorization file must remain under project private/authorization/.");
  }

  let authorization;
  let authorizationBytes;
  try {
    authorizationBytes = await readFile(canonicalFilePath);
    authorization = JSON.parse(authorizationBytes.toString("utf8"));
  } catch {
    throw new Error("Authorization file is not valid JSON.");
  }
  const { issuedAt: recordIssuedAt, expiresAt: recordExpiresAt } = assertActiveAuthorizationRecord(authorization, now);
  if ((DEPLOY_LIKE.has(operation) || operation === MCP_CHANGE_OPERATION) && recordExpiresAt - recordIssuedAt > MAX_AUTHORIZATION_SPAN_MS) {
    throw new Error("Deploy authorization validity must be at most 24 hours; create a new one with authorize:write.");
  }
  if (
    authorization.project !== project ||
    authorization.tenantOrigin !== expectedTenant.origin ||
    authorization.environment !== environment ||
    (authorization.profile ?? null) !== (profile ?? null) ||
    scopeId(authorization.app) !== scopeId(appId) ||
    scopeId(authorization.guestSpace) !== scopeId(guestSpaceId) ||
    authorization.operation !== operation
  ) {
    throw new Error(
      "Authorization does not match the explicit project, tenant, environment, profile, App/guest-space, or operation.",
    );
  }
  if (
    typeof authorization.approvalReference !== "string" ||
    !authorization.approvalReference.trim() ||
    authorization.approvalReference.length > 512 ||
    /[\r\n\u0000-\u001f]/u.test(authorization.approvalReference)
  ) {
    throw new Error("Authorization needs a valid user approval reference.");
  }
  const limits = deepFreeze(validateLimits(authorization, operation));
  // Same access policy as the MCP hook: the profile (from .env) must match the environment and hold the level.
  const accessProfile = await loadAccessProfile({ root, envFilePath, profile });
  const appSpaces = accessProfile ? readAppSpaces(appSpaceCacheFile(canonicalRepositoryRoot, accessProfile.name)) : undefined;
  if (operation !== MCP_CHANGE_OPERATION) {
    const access = decideRest({
      profile: accessProfile, operation, environment, app: appId, apps: DEPLOY_LIKE.has(operation) ? limits.apps : [], appSpaces,
    });
    if (!access.allow) throw new Error(access.reason);
  }
  if (operation === "app.restore" && limits.allowFieldDelete && environment === "production") {
    // Deleting fields is a delete-level action: the profile must hold `delete` on that App.
    const access = decideRest({ profile: accessProfile, operation: "app.restore-delete", environment, app: appId, appSpaces });
    if (!access.allow) throw new Error(access.reason);
  }
  const context = Object.freeze({
    operation,
    project,
    environment,
    profile: profile ?? null,
    tenantOrigin: expectedTenant.origin,
    app: scopeId(appId),
    guestSpace: scopeId(guestSpaceId),
    approvalReference: authorization.approvalReference,
    limits,
  });
  mutationContexts.set(context, {
    root: canonicalRepositoryRoot,
    authorizationPath: canonicalFilePath,
    authorizationDirectory: canonicalAuthorizationPath,
    authorizationHash: sha256(authorizationBytes),
    accessProfile,
    uploadedFileKeys: new Set(),
    customizationBaseline: null,
    settingsBaseline: null,
  });
  return context;
}

// Profile object for the named profile, or null in legacy mode / without a profile name (no per-App levels).
async function loadAccessProfile({ root, envFilePath, profile }) {
  if (!profile) return null;
  const file = envFilePath ?? (root === repositoryRoot ? packageEnvPath : path.join(root, "platform", "ke-kintone-mcp", ".env"));
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  const parsed = parseProfiles({ ...parseEnv(text), ...process.env });
  if (parsed.mode !== "profiles") return null;
  return selectProfile(parsed, profile);
}

async function assertCurrentMutationAuthorization(context, state) {
  const authorizationDirectory = await realpath(state.authorizationDirectory).catch(() => null);
  if (!authorizationDirectory || !pathEquals(authorizationDirectory, state.authorizationDirectory)) {
    throw new Error("Authorization directory changed or is no longer canonical.");
  }
  const fileInfo = await lstat(state.authorizationPath).catch(() => null);
  if (!fileInfo?.isFile() || fileInfo.isSymbolicLink()) {
    throw new Error("Authorization file changed or is no longer a regular, non-symlink file.");
  }
  const canonicalFile = await realpath(state.authorizationPath);
  if (
    !pathEquals(canonicalFile, state.authorizationPath) ||
    !pathIsWithin(authorizationDirectory, canonicalFile)
  ) {
    throw new Error("Authorization file no longer resolves inside project private/authorization/.");
  }

  const bytes = await readFile(canonicalFile);
  let authorization;
  try {
    authorization = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Authorization file changed and is no longer valid JSON.");
  }
  assertActiveAuthorizationRecord(authorization);
  if (sha256(bytes) !== state.authorizationHash) {
    throw new Error("Authorization file changed after validation; reload and re-approve the exact operation.");
  }
  if (
    authorization.project !== context.project ||
    authorization.tenantOrigin !== context.tenantOrigin ||
    authorization.environment !== context.environment ||
    (authorization.profile ?? null) !== context.profile ||
    scopeId(authorization.app) !== context.app ||
    scopeId(authorization.guestSpace) !== context.guestSpace ||
    authorization.operation !== context.operation
  ) {
    throw new Error("Authorization scope no longer matches the active mutation context.");
  }
}

function sanitizeErrorText(value, limit = 300) {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/giu, "$1 [redacted]")
    .trim();
  return cleaned.length > limit ? `${cleaned.slice(0, limit)}...` : cleaned;
}

/**
 * Reduce a Kintone error body to code, id, message and per-key validation
 * messages. Only the documented error fields are kept, sanitized and
 * size-limited; nothing else from the body (or request) is copied.
 */
export function summarizeKintoneErrorBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const summary = {};
  const code = sanitizeErrorText(body.code, 100);
  const id = sanitizeErrorText(body.id, 100);
  const message = sanitizeErrorText(body.message);
  if (code) summary.code = code;
  if (id) summary.id = id;
  if (message) summary.message = message;
  if (body.errors && typeof body.errors === "object" && !Array.isArray(body.errors)) {
    const errors = {};
    for (const [key, detail] of Object.entries(body.errors).slice(0, 20)) {
      const messages = Array.isArray(detail?.messages)
        ? detail.messages
        : typeof detail === "string"
          ? [detail]
          : [];
      errors[sanitizeErrorText(key, 200)] = messages
        .slice(0, 5)
        .map((item) => sanitizeErrorText(String(item), 200))
        .filter(Boolean);
    }
    if (Object.keys(errors).length) summary.errors = errors;
  }
  return Object.keys(summary).length ? summary : null;
}

export class KintoneRestError extends Error {
  constructor(method, endpointPath, status, body = null) {
    const detail = summarizeKintoneErrorBody(body);
    super(
      `Kintone REST ${method} ${endpointPath} failed with HTTP ${status}` +
        (detail?.code ? ` (${detail.code})` : "") +
        (detail?.message ? `: ${detail.message}` : ".") +
        (detail?.errors
          ? ` Errors: ${Object.entries(detail.errors)
              .map(([key, messages]) => `${key} -> ${messages.join(" / ") || "(no message)"}`)
              .join("; ")}.`
          : ""),
    );
    this.name = "KintoneRestError";
    this.method = method;
    this.endpointPath = endpointPath;
    this.status = status;
    this.code = detail?.code ?? null;
    this.kintoneId = detail?.id ?? null;
    this.kintoneMessage = detail?.message ?? null;
    this.errors = detail?.errors ?? null;
  }
}

/** Print an expected error without a stack trace and set a non-zero exit code. */
export function reportCliError(error, write = console.error) {
  write(error instanceof Error ? error.message : String(error));
  if (error instanceof KintoneRestError) {
    write(
      JSON.stringify({
        status: error.status,
        code: error.code,
        id: error.kintoneId,
        message: error.kintoneMessage,
        errors: error.errors,
      }),
    );
  }
  process.exitCode = 1;
}

export class KintoneTransportError extends Error {
  constructor(method, endpointPath, message, code, uncertainState = false) {
    super(message);
    this.name = "KintoneTransportError";
    this.method = method;
    this.endpointPath = endpointPath;
    this.code = code;
    this.uncertainState = uncertainState;
  }
}

function resolveEndpoint(pathInput, baseUrl) {
  if (
    typeof pathInput !== "string" ||
    !pathInput.startsWith("/") ||
    pathInput.startsWith("//") ||
    pathInput.includes("\\") ||
    pathInput.includes("#") ||
    /[\r\n\u0000]/u.test(pathInput) ||
    /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/iu.test(pathInput.split(/[?#]/u, 1)[0])
  ) {
    throw new Error("Kintone REST endpoint must be an origin-relative API path.");
  }
  const endpoint = new URL(pathInput, baseUrl);
  if (
    endpoint.origin !== baseUrl.origin ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash
  ) {
    throw new Error("Kintone REST endpoint must remain on the configured HTTPS origin.");
  }
  return endpoint;
}

function safeEndpointPath(endpoint) {
  return endpoint.pathname;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function customizationUpdateEntry(entry) {
  if (entry?.type === "URL" && entry.url) {
    return { type: "URL", url: entry.url };
  }
  if (entry?.type === "FILE" && entry.file?.fileKey) {
    return { type: "FILE", file: { fileKey: entry.file.fileKey } };
  }
  throw new Error("Existing customization contains an unsupported entry shape.");
}

function customizationUpdateSettings(settings) {
  const convert = (entries) => (entries ?? []).map(customizationUpdateEntry);
  return {
    scope: settings.scope,
    desktop: {
      js: convert(settings.desktop?.js),
      css: convert(settings.desktop?.css),
    },
    mobile: {
      js: convert(settings.mobile?.js),
      css: convert(settings.mobile?.css),
    },
  };
}

function expectedCustomizationUpdate({ context, state, body }) {
  const baseline = state.customizationBaseline;
  const allowedKeys = ["app", "revision", "scope", "desktop", "mobile"];
  if (
    !baseline ||
    String(body.revision) !== String(baseline.data.revision) ||
    !isDeepStrictEqual(Object.keys(body).sort(), [...allowedKeys].sort())
  ) {
    throw new Error(
      "Customization update needs the current read-back revision and the exact supported settings fields.",
    );
  }

  const settings = customizationUpdateSettings(baseline.data);
  const targetEntries = settings[context.limits.target].js;
  const originalEntries = baseline.data[context.limits.target]?.js ?? [];
  const matchingIndexes = originalEntries.flatMap((entry, index) =>
    entry?.type === "FILE" && entry.file?.name === context.limits.fileName
      ? [index]
      : [],
  );
  if (
    (context.limits.replaceExisting && matchingIndexes.length !== 1) ||
    (!context.limits.replaceExisting && matchingIndexes.length !== 0)
  ) {
    throw new Error(
      "Current customization does not match the exactly approved add-versus-replace mode; no settings were changed.",
    );
  }

  const newEntry = body[context.limits.target]?.js?.find(
    (entry) =>
      entry?.type === "FILE" &&
      typeof entry.file?.fileKey === "string" &&
      state.uploadedFileKeys.has(entry.file.fileKey),
  );
  if (!newEntry) {
    throw new Error(
      "Customization update must attach the exact file uploaded under this authorization context.",
    );
  }
  if (matchingIndexes.length === 1) {
    targetEntries.splice(matchingIndexes[0], 1, {
      type: "FILE",
      file: { fileKey: newEntry.file.fileKey },
    });
  } else {
    targetEntries.push({
      type: "FILE",
      file: { fileKey: newEntry.file.fileKey },
    });
  }
  if (!isDeepStrictEqual(body.scope === undefined ? undefined : {
    scope: body.scope,
    desktop: body.desktop,
    mobile: body.mobile,
  }, settings)) {
    throw new Error(
      "Customization update would add, remove, or alter settings beyond the exactly approved file entry.",
    );
  }
}

async function authorizeMutation({ context, endpoint, method, body, actingUser }) {
  const state = context && mutationContexts.get(context);
  if (!state) {
    throw new Error(
      "Kintone REST client is read-only by default; load a current, operation-scoped authorization record before staging writes.",
    );
  }
  if (
    endpoint.origin !== context.tenantOrigin ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error("Mutation target does not match the authorized canonical tenant origin.");
  }
  await assertCurrentMutationAuthorization(context, state);
  const access = decideRest({
    profile: state.accessProfile,
    operation: context.operation,
    environment: context.environment,
    app: context.app,
    apps: DEPLOY_LIKE.has(context.operation) ? context.limits.apps : [],
    appSpaces: state.accessProfile ? readAppSpaces(appSpaceCacheFile(state.root, state.accessProfile.name)) : undefined,
  });
  if (!access.allow) throw new Error(access.reason);
  const apiRoot = context.guestSpace
    ? `/k/guest/${context.guestSpace}/v1`
    : "/k/v1";

  if (context.operation === "plugin.install") {
    const limits = context.limits;
    if (method === "POST" && endpoint.pathname === "/k/v1/file.json") {
      if (!(body instanceof FormData)) {
        throw new Error("Authorized plug-in upload must use the multipart file endpoint.");
      }
      const file = body.get("file");
      if (
        !file ||
        file.name !== limits.fileName ||
        file.size > limits.maxFileBytes ||
        sha256(Buffer.from(await file.arrayBuffer())) !== limits.configSha256
      ) {
        throw new Error("Upload file does not match the authorized plug-in ZIP name, hash, or byte limit.");
      }
      return { state, upload: true };
    }
    if (
      method === "POST" &&
      endpoint.pathname === "/k/v1/plugin.json" &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).length === 1 &&
      typeof body.fileKey === "string" &&
      state.uploadedFileKeys.has(body.fileKey)
    ) {
      return { state, upload: false };
    }
  }

  if (context.operation === "app.deploy") {
    // Only POST /k/v1/preview/app/deploy.json with {apps:[{app, revision}]} for bound Apps.
    // Any other key (notably revert: true, which discards the staged changes) is refused.
    const deployable =
      method === "POST" &&
      endpoint.pathname === "/k/v1/preview/app/deploy.json" &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      Object.keys(body).length === 1 &&
      Array.isArray(body.apps) &&
      body.apps.length > 0 &&
      body.apps.every(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          Object.keys(entry).every((key) => key === "app" || key === "revision") &&
          context.limits.apps.includes(String(entry.app)) &&
          (entry.revision === undefined || /^\d+$/u.test(String(entry.revision))),
      );
    if (deployable) return { state, upload: false };
    if (body && typeof body === "object" && "revert" in body) {
      throw new Error("Deploy with revert is refused: it would discard the staged changes. app:deploy only deploys.");
    }
  }

  if (context.operation === "app.revert") {
    // Only POST /k/v1/preview/app/deploy.json with exactly {apps:[{app}], revert:true} for bound Apps.
    const revertible =
      method === "POST" &&
      endpoint.pathname === "/k/v1/preview/app/deploy.json" &&
      body && typeof body === "object" && !Array.isArray(body) &&
      Object.keys(body).sort().join() === "apps,revert" &&
      body.revert === true &&
      Array.isArray(body.apps) && body.apps.length > 0 &&
      body.apps.every(
        (entry) => entry && typeof entry === "object" && Object.keys(entry).join() === "app" && context.limits.apps.includes(String(entry.app)),
      );
    if (revertible) return { state, upload: false };
    throw new Error("app.revert only allows POST deploy.json with {apps:[{app}], revert:true} for the bound Apps.");
  }

  if (context.operation === "app.restore") {
    // Stage a snapshot to PREVIEW of the bound App only: never deploy.json, never another App.
    const restorable = new Set([
      "app/form/fields", "app/form/layout", "app/settings", "app/views", "app/reports", "app/status", "app/acl", "field/acl",
      "record/acl", "app/customize", "app/notifications/general", "app/notifications/perRecord", "app/notifications/reminder", "app/actions",
    ]);
    if (method === "POST" && endpoint.pathname === `${apiRoot}/file.json`) {
      if (!(body instanceof FormData) || !body.get("file")) throw new Error("Authorized restore upload must use the multipart file endpoint.");
      return { state, upload: true };
    }
    const prefix = `${apiRoot}/preview/`;
    const segment = endpoint.pathname.startsWith(prefix) && endpoint.pathname.endsWith(".json") ? endpoint.pathname.slice(prefix.length, -5) : null;
    if (segment && restorable.has(segment) && body && typeof body === "object" && !Array.isArray(body) && String(body.app) === context.app) {
      const fields = segment === "app/form/fields";
      if (fields ? ["POST", "PUT", "DELETE"].includes(method) : method === "PUT") {
        if (method === "DELETE") {
          if (context.limits.allowFieldDelete !== true) throw new Error("Field deletion is not allowed by the restore authorization (allowFieldDelete is false).");
          if (Object.keys(body).sort().join() !== "app,fields") throw new Error("Field deletion must send exactly app and fields.");
        }
        if (segment === "app/customize") {
          for (const area of [body.desktop, body.mobile]) {
            for (const entry of [...(area?.js ?? []), ...(area?.css ?? [])]) {
              if (entry?.type === "FILE" && !state.uploadedFileKeys.has(entry.file?.fileKey)) {
                throw new Error("Restore customization may only reference files uploaded in this run.");
              }
            }
          }
        }
        return { state, upload: false };
      }
    }
    throw new Error("app.restore only stages App settings of the bound App to preview; deploy is a separate ticket.");
  }

  if (context.operation === "app-customization.stage") {
    const limits = context.limits;
    if (method === "POST" && endpoint.pathname === `${apiRoot}/file.json`) {
      if (!(body instanceof FormData)) {
        throw new Error("Authorized customization upload must use the multipart file endpoint.");
      }
      const file = body.get("file");
      if (
        !file ||
        file.name !== limits.fileName ||
        file.size > limits.maxFileBytes ||
        sha256(Buffer.from(await file.arrayBuffer())) !== limits.sha256
      ) {
        throw new Error("Upload file does not match the authorized name, hash, or byte limit.");
      }
      return { state, upload: true };
    }
    if (
      method === "PUT" &&
      endpoint.pathname === `${apiRoot}/preview/app/customize.json` &&
      body?.app !== undefined &&
      String(body.app) === context.app
    ) {
      expectedCustomizationUpdate({ context, state, body });
      return { state, upload: false };
    }
  }

  if (
    context.operation === "process-management.stage" &&
    method === "PUT" &&
    endpoint.pathname === `${apiRoot}/preview/app/status.json` &&
    body?.app !== undefined &&
    String(body.app) === context.app
  ) {
    const { app: _app, revision: _revision, ...config } = body;
    if (sha256(JSON.stringify(config)) !== context.limits.configSha256) {
      throw new Error("Process settings do not match the authorized configuration hash.");
    }
    return { state, upload: false };
  }

  const settingsEndpoint = {
    "views.stage": ["PUT", "app/views", assertViewsMutation],
    "reports.stage": ["PUT", "app/reports", assertReportsMutation],
    "app-plugins.stage": ["POST", "app/plugins", assertPluginsMutation],
    ...Object.fromEntries(
      Object.entries(ACL_KINDS).map(([kind, spec]) => [
        spec.operation,
        ["PUT", spec.segment, (args) => assertAclMutation({ kind, actingUser, ...args })],
      ]),
    ),
  }[context.operation];
  if (
    settingsEndpoint &&
    method === settingsEndpoint[0] &&
    endpoint.pathname === `${apiRoot}/preview/${settingsEndpoint[1]}.json` &&
    body?.app !== undefined &&
    String(body.app) === context.app
  ) {
    settingsEndpoint[2]({
      limits: context.limits,
      baseline: state.settingsBaseline?.data,
      body,
    });
    return { state, upload: false };
  }

  throw new Error(
    "Mutation method or endpoint is outside the explicit app/operation authorization scope.",
  );
}

async function parseResponse(response, method, endpointPath, readOnly) {
  if (!response.ok) {
    let errorBody = null;
    try {
      errorBody = JSON.parse((await response.text()).slice(0, 65536));
    } catch {
      errorBody = null;
    }
    throw new KintoneRestError(method, endpointPath, response.status, errorBody);
  }
  let text;
  try {
    text = await response.text();
  } catch {
    throw new KintoneTransportError(
      method,
      endpointPath,
      `Kintone REST ${method} ${endpointPath} response body could not be read` +
        (readOnly
          ? "."
          : "; write outcome is uncertain. Read back the target state before any retry."),
      "ENETWORK",
      !readOnly,
    );
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    if (!readOnly) {
      throw new KintoneTransportError(
        method,
        endpointPath,
        `Kintone REST ${method} ${endpointPath} returned an unreadable response; write outcome is uncertain. Read back the target state before any retry.`,
        "EPROTOCOL",
        true,
      );
    }
    throw new Error(`Kintone REST ${method} ${endpointPath} returned a non-JSON response.`);
  }
}

function isReadRetryable(error) {
  return (
    (error instanceof KintoneRestError &&
      RETRYABLE_READ_STATUSES.has(error.status)) ||
    (error instanceof KintoneTransportError &&
      ["ETIMEDOUT", "ENETWORK"].includes(error.code))
  );
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function createKintoneRestClient({
  env = process.env,
  fetchImpl = fetch,
  allowApiToken = true,
  mutationContext,
  timeoutMs = 15_000,
  maxReadRetries = 3,
  retryDelayMs = 500,
  maxConcurrency,
  sleep = wait,
} = {}) {
  const baseUrl = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
  assertSecureTls(env);
  const authHeaders = buildKintoneAuthHeaders(env, { allowApiToken });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("timeoutMs must be a positive integer.");
  }
  if (!Number.isSafeInteger(maxReadRetries) || maxReadRetries < 0 || maxReadRetries > 5) {
    throw new Error("maxReadRetries must be an integer from 0 to 5.");
  }

  // Concurrency limiter: at most N requests in flight (default 4, KE_MAX_CONCURRENCY <= 10).
  const limit = resolveConcurrency(env, maxConcurrency);
  let active = 0;
  const waiting = [];
  const acquire = () => (active < limit ? (active += 1, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve)));
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  return {
    maxConcurrency: limit,
    async request(pathInput, options) {
      await acquire();
      try {
        return await doRequest(pathInput, options);
      } finally {
        release();
      }
    },
  };

  async function doRequest(pathInput, { method = "GET", body, headers = {}, binary = false } = {}) {
      const normalizedMethod = String(method).toUpperCase();
      const endpoint = resolveEndpoint(pathInput, baseUrl);
      const endpointPath = safeEndpointPath(endpoint);
      const readOnly =
        ["GET", "HEAD"].includes(normalizedMethod) && body === undefined;
      const auditRest = (decision, result, reason) => {
        const state = mutationContext && mutationContexts.get(mutationContext);
        if (!state) return;
        appendAudit({
          phase: "post", host: "cli", channel: "rest", tool: `${normalizedMethod} ${endpointPath}`,
          profile: mutationContext.profile, role: state.accessProfile?.role ?? (mutationContext.environment === "production" ? "production" : "test"),
          origin: mutationContext.tenantOrigin, apps: mutationContext.app ? [mutationContext.app] : mutationContext.limits.apps ?? [],
          decision, result, reason: reason ?? mutationContext.operation, ticketSha256: state.authorizationHash,
          ...(body === undefined || body instanceof FormData ? {} : { input: body }),
        }, { root: state.root, project: mutationContext.project });
      };
      if (binary && !readOnly) throw new Error("binary responses are only supported for GET requests.");
      let mutation = null;
      if (!readOnly) {
        try {
          mutation = await authorizeMutation({
            context: mutationContext,
            endpoint,
            method: normalizedMethod,
            body,
            actingUser: env.KINTONE_USERNAME,
          });
        } catch (error) {
          auditRest("deny", "unknown", error.message);
          throw error;
        }
      }

      for (const [name] of Object.entries(headers)) {
        if (credentialHeaderNames.has(name.toLowerCase())) {
          throw new Error(
            `Caller-supplied ${name} header is forbidden; authentication headers are controlled by the runtime.`,
          );
        }
      }

      const requestHeaders = { ...authHeaders, ...headers };
      const isFormData = typeof FormData !== "undefined" && body instanceof FormData;
      let requestBody = body;
      if (body !== undefined && !isFormData) {
        requestHeaders["Content-Type"] ??= "application/json";
        requestBody = typeof body === "string" ? body : JSON.stringify(body);
      }

      const safeReadRetry =
        normalizedMethod === "GET" && body === undefined;
      const attempts = safeReadRetry ? maxReadRetries + 1 : 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        // Authorization file I/O is deliberately outside the transport timeout/catch:
        // a local revocation or expiry means no request was sent and must not be
        // reported as an uncertain remote write.
        if (mutation) {
          await assertCurrentMutationAuthorization(mutationContext, mutation.state);
        }
        const controller = new AbortController();
        let timeoutHandle;
        let timedOut = false;
        const timeoutPromise = new Promise((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            controller.abort();
            reject(
              new KintoneTransportError(
                normalizedMethod,
                endpointPath,
                `Kintone REST ${normalizedMethod} ${endpointPath} timed out after ${timeoutMs} ms` +
                  (readOnly
                    ? "."
                    : "; write outcome is uncertain. Read back the target state before any retry."),
                "ETIMEDOUT",
                !readOnly,
              ),
            );
          }, timeoutMs);
        });

        const operationPromise = (async () => {
          let response;
          try {
            response = await fetchImpl(endpoint, {
              method: normalizedMethod,
              headers: requestHeaders,
              body: requestBody,
              signal: controller.signal,
              redirect: "error",
            });
          } catch (fetchError) {
            const networkText = `${fetchError?.code ?? ""} ${fetchError?.cause?.code ?? ""} ${fetchError?.message ?? ""}`;
            const networkHint = /ENOTFOUND|ECONNREFUSED|EACCES|EAI_AGAIN|ECONNRESET|ENETUNREACH|EHOSTUNREACH|fetch failed/iu.test(networkText)
              ? " Hint: no network reached the tenant. If this ran inside a host sandbox (e.g. Codex), approve running the command outside the sandbox or run it in a normal terminal."
              : "";
            throw new KintoneTransportError(
              normalizedMethod,
              endpointPath,
              `Kintone REST ${normalizedMethod} ${endpointPath} failed before receiving a response` +
                (readOnly
                  ? "."
                  : "; write outcome is uncertain. Read back the target state before any retry.") +
                networkHint,
              "ENETWORK",
              !readOnly,
            );
          }

          if (response.url) {
            let responseUrl;
            try {
              responseUrl = new URL(response.url);
            } catch {
              throw new KintoneTransportError(
                normalizedMethod,
                endpointPath,
                "Kintone REST response URL is invalid; refusing credential-bearing redirects" +
                  (readOnly
                    ? "."
                    : "; write outcome is uncertain. Read back the target state before any retry."),
                "EPROTOCOL",
                !readOnly,
              );
            }
            if (responseUrl.origin !== baseUrl.origin) {
              throw new KintoneTransportError(
                normalizedMethod,
                endpointPath,
                "Kintone REST response changed origin; credential-bearing redirects are rejected" +
                  (readOnly
                    ? "."
                    : "; write outcome is uncertain. Read back the target state before any retry."),
                "EPROTOCOL",
                !readOnly,
              );
            }
          }
          const data = binary && response.ok
            ? await response.arrayBuffer().then(
                (buffer) => Buffer.from(buffer),
                () => {
                  throw new KintoneTransportError(normalizedMethod, endpointPath, `Kintone REST ${normalizedMethod} ${endpointPath} response body could not be read.`, "ENETWORK", false);
                },
              )
            : await parseResponse(response, normalizedMethod, endpointPath, readOnly);
          if (
            mutation?.upload &&
            typeof data.fileKey === "string" &&
            data.fileKey.length > 0
          ) {
            mutation.state.uploadedFileKeys.add(data.fileKey);
          }
          if (
            normalizedMethod === "GET" &&
            mutationContext &&
            endpoint.pathname ===
              `${mutationContext.guestSpace ? `/k/guest/${mutationContext.guestSpace}/v1` : "/k/v1"}/preview/app/customize.json` &&
            endpoint.searchParams.getAll("app").length === 1 &&
            endpoint.searchParams.get("app") === mutationContext.app &&
            [...endpoint.searchParams.keys()].every((key) => key === "app")
          ) {
            const state = mutationContexts.get(mutationContext);
            if (state && mutationContext.operation === "app-customization.stage") {
              state.customizationBaseline = {
                requestPath: endpoint.pathname,
                data: structuredClone(data),
              };
            }
          }
          const aclSpec = ACL_KINDS[aclKindForOperation(mutationContext?.operation)];
          const settingsFile = aclSpec
            ? { segment: aclSpec.segment, lang: false }
            : (() => {
                const name = { "views.stage": "views", "reports.stage": "reports" }[mutationContext?.operation];
                return name ? { segment: `app/${name}`, lang: true } : null;
              })();
          if (
            normalizedMethod === "GET" &&
            settingsFile &&
            endpoint.pathname ===
              `${mutationContext.guestSpace ? `/k/guest/${mutationContext.guestSpace}/v1` : "/k/v1"}/preview/${settingsFile.segment}.json` &&
            endpoint.searchParams.getAll("app").length === 1 &&
            endpoint.searchParams.get("app") === mutationContext.app &&
            (settingsFile.lang ? endpoint.searchParams.get("lang") === "default" : !endpoint.searchParams.has("lang")) &&
            [...endpoint.searchParams.keys()].every((key) => key === "app" || key === "lang")
          ) {
            const state = mutationContexts.get(mutationContext);
            if (state) {
              state.settingsBaseline = { requestPath: endpoint.pathname, data: structuredClone(data) };
            }
          }
          return data;
        })();

        try {
          const value = await Promise.race([operationPromise, timeoutPromise]);
          if (mutation) auditRest("allow", "ok");
          return value;
        } catch (error) {
          if (mutation) auditRest("allow", "error", String(error?.message ?? error));
          if (timedOut) {
            if (!readOnly) error.uncertainState = true;
            if (safeReadRetry && attempt + 1 < attempts && isReadRetryable(error)) {
              await sleep(retryDelayMs * 2 ** attempt);
              continue;
            }
            throw error;
          }
          if (safeReadRetry && attempt + 1 < attempts && isReadRetryable(error)) {
            await sleep(retryDelayMs * 2 ** attempt);
            continue;
          }
          if (!readOnly && error instanceof KintoneTransportError) {
            error.uncertainState = true;
            if (!error.message.includes("write outcome is uncertain")) {
              error.message += "; write outcome is uncertain. Read back the target state before any retry.";
            }
          }
          if (!readOnly && error instanceof KintoneRestError && error.status >= 500) {
            error.uncertainState = true;
            error.message += "; write outcome may be uncertain. Read back the target state before any retry.";
          }
          throw error;
        } finally {
          clearTimeout(timeoutHandle);
        }
      }
      throw new Error("Kintone REST request ended without a result.");
  }
}
