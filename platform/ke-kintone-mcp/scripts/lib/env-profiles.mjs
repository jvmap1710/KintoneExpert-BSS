// Environment profiles: KE_ENV_<NAME>_* keys in .env. Every profile is usable at once;
// each Kintone MCP server (start-mcp.mjs --profile NAME) gets only that profile's credentials.
// Errors name keys only, never values. Profile objects hold no secrets.
import { createHash } from "node:crypto";

export class ProfileError extends Error {
  // incomplete = a required value is simply not filled in yet (readiness reports "needs input", not "blocked").
  constructor(message, { incomplete = false } = {}) {
    super(message);
    this.name = "ProfileError";
    this.incomplete = incomplete;
  }
}

export const LEVELS = Object.freeze(["none", "read", "edit", "deploy", "delete"]);
export const PROFILE_ROLES = Object.freeze(["test", "production"]);
const NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,19}$/u;
const SUFFIXES = [
  "BASE_URL",
  "USERNAME",
  "PASSWORD",
  "API_TOKEN",
  "BASIC_AUTH_USERNAME",
  "BASIC_AUTH_PASSWORD",
  "ROLE",
  "ACCESS",
  "SPACES",
  "APPS",
  "ALLOWED_ORIGINS",
  "ALLOW_DOWNLOAD",
  "MAX_WRITES",
];
const KEY_PATTERN = new RegExp(`^KE_ENV_([A-Z][A-Z0-9_]*)_(${SUFFIXES.join("|")})$`, "u");
const LEGACY_KEYS = [
  "KINTONE_BASE_URL",
  "KINTONE_USERNAME",
  "KINTONE_PASSWORD",
  "KINTONE_API_TOKEN",
  "KINTONE_BASIC_AUTH_USERNAME",
  "KINTONE_BASIC_AUTH_PASSWORD",
  "KINTONE_TENANT_ROLE",
];
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "SystemRoot",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HTTPS_PROXY",
  "https_proxy",
  "NODE_EXTRA_CA_CERTS",
  "KINTONE_ATTACHMENTS_DIR",
];

const text = (values, key) => {
  const raw = values[key];
  return raw === undefined || raw === null ? "" : String(raw).trim();
};
const levelRank = (level) => LEVELS.indexOf(level);

export function levelAtLeast(level, minimum) {
  return levelRank(level) >= levelRank(minimum);
}

function parseLevel(raw, key) {
  const level = raw.toLowerCase();
  if (!LEVELS.includes(level)) {
    throw new ProfileError(`${key} must be one of: ${LEVELS.join(", ")}.`);
  }
  return level;
}

function parseLevelMap(raw, key) {
  const map = new Map();
  if (!raw) return map;
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const match = /^(\d+)\s*:\s*([A-Za-z]+)$/u.exec(entry);
    if (!match) throw new ProfileError(`${key} must look like 100:edit,101:read (numeric id, colon, level).`);
    map.set(match[1], parseLevel(match[2], key));
  }
  return map;
}

function parseHttpsOrigin(raw, key) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ProfileError(`${key} must be an HTTPS origin.`);
  }
  if (
    url.protocol !== "https:" || !url.hostname || url.username || url.password ||
    url.search || url.hash || !["", "/"].includes(url.pathname)
  ) {
    throw new ProfileError(`${key} must be an HTTPS origin without credentials, path, query, or fragment.`);
  }
  return url.origin;
}

function parseBoolean(raw, key, fallback) {
  if (!raw) return fallback;
  const value = raw.toLowerCase();
  if (["true", "1", "yes"].includes(value)) return true;
  if (["false", "0", "no"].includes(value)) return false;
  throw new ProfileError(`${key} must be true or false.`);
}

function buildProfile(name, values) {
  const key = (suffix) => `KE_ENV_${name}_${suffix}`;
  const role = text(values, key("ROLE")).toLowerCase();
  if (!role) throw new ProfileError(`${key("ROLE")} is required (test or production).`);
  if (!PROFILE_ROLES.includes(role)) throw new ProfileError(`${key("ROLE")} must be test or production.`);

  const baseRaw = text(values, key("BASE_URL"));
  let origin = null;
  if (baseRaw) origin = parseHttpsOrigin(baseRaw, key("BASE_URL"));
  else throw new ProfileError(`${key("BASE_URL")} is required.`, { incomplete: true });

  const hasUser = Boolean(text(values, key("USERNAME")));
  const hasPassword = Boolean(text(values, key("PASSWORD")));
  const hasToken = Boolean(text(values, key("API_TOKEN")));
  if (hasUser !== hasPassword) {
    throw new ProfileError(`Set both ${key("USERNAME")} and ${key("PASSWORD")}, or neither.`);
  }
  if (hasUser && hasToken) {
    throw new ProfileError(`Configure exactly one auth method for ${name}: ${key("USERNAME")}+${key("PASSWORD")} OR ${key("API_TOKEN")}.`);
  }
  if (Boolean(text(values, key("BASIC_AUTH_USERNAME"))) !== Boolean(text(values, key("BASIC_AUTH_PASSWORD")))) {
    throw new ProfileError(`Set both ${key("BASIC_AUTH_USERNAME")} and ${key("BASIC_AUTH_PASSWORD")}, or neither.`);
  }
  let auth = null;
  if (hasUser) auth = { kind: "password" };
  else if (hasToken) auth = { kind: "token" };
  else {
    throw new ProfileError(`No auth: set ${key("USERNAME")}+${key("PASSWORD")} or ${key("API_TOKEN")}.`, { incomplete: true });
  }
  if (auth && text(values, key("BASIC_AUTH_USERNAME"))) auth.basic = true;

  const accessRaw = text(values, key("ACCESS"));
  const defaultLevel = accessRaw
    ? parseLevel(accessRaw, key("ACCESS"))
    : role === "production" ? "read" : "deploy";
  const spaces = parseLevelMap(text(values, key("SPACES")), key("SPACES"));
  const apps = parseLevelMap(text(values, key("APPS")), key("APPS"));
  if (role === "production") {
    if (defaultLevel === "delete") {
      throw new ProfileError(`${key("ACCESS")}=delete is refused on a production profile; declare delete per App in ${key("APPS")}.`);
    }
    for (const level of spaces.values()) {
      if (level === "delete") {
        throw new ProfileError(`${key("SPACES")} may not grant delete on a production profile; declare delete per App in ${key("APPS")}.`);
      }
    }
  }

  const allowedOrigins = text(values, key("ALLOWED_ORIGINS"))
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => parseHttpsOrigin(part, key("ALLOWED_ORIGINS")));

  const allowDownload = parseBoolean(text(values, key("ALLOW_DOWNLOAD")), key("ALLOW_DOWNLOAD"), role !== "production");
  const maxRaw = text(values, key("MAX_WRITES"));
  let maxWrites = role === "production" ? 200 : null; // null = no per-session cap (test default)
  if (maxRaw) {
    if (!/^\d+$/u.test(maxRaw)) throw new ProfileError(`${key("MAX_WRITES")} must be a non-negative integer.`);
    maxWrites = Number.parseInt(maxRaw, 10);
  }

  return {
    name,
    role,
    origin,
    auth,
    access: { default: defaultLevel, spaces, apps },
    allowedOrigins,
    allowDownload,
    maxWrites,
  };
}

export function parseProfiles(values = {}) {
  const names = new Set();
  for (const key of Object.keys(values)) {
    if (values[key] === undefined) continue;
    if (key === "KE_ACTIVE_ENV") {
      throw new ProfileError("KE_ACTIVE_ENV is no longer used: every profile is available at once. Delete it, then run `node scripts/env-sync.mjs` and restart the session.");
    }
    if (!key.startsWith("KE_ENV_")) continue;
    const match = KEY_PATTERN.exec(key);
    if (!match) throw new ProfileError(`Unknown profile key ${key}; check the spelling (expected KE_ENV_<NAME>_<${SUFFIXES.join("|")}>).`);
    if (!NAME_PATTERN.test(match[1])) throw new ProfileError(`Profile name in ${key} must match [A-Z][A-Z0-9_]{0,19}.`);
    names.add(match[1]);
  }
  if (names.size === 0) return { mode: "legacy", profiles: {} };
  if (text(values, "KINTONE_BASE_URL")) {
    throw new ProfileError("KE_ENV_<NAME>_* profiles and KINTONE_BASE_URL are both set (ambiguous); use profiles OR the legacy KINTONE_* keys, not both.");
  }
  const profiles = {};
  for (const name of [...names].sort()) profiles[name] = buildProfile(name, values);
  return { mode: "profiles", profiles };
}

export function serverNameForProfile(name) {
  return `kintone-${name.toLowerCase().replaceAll("_", "-")}`;
}

export function selectProfile(parsed, name) {
  if (parsed.mode !== "profiles") return null;
  const wanted = String(name ?? "").trim();
  const names = Object.keys(parsed.profiles);
  if (!wanted) {
    throw new ProfileError(`--profile NAME is required because .env defines profiles (${names.join(", ")}).`);
  }
  if (!parsed.profiles[wanted]) {
    throw new ProfileError(`Unknown profile "${wanted}" (defined: ${names.join(", ")}).`);
  }
  return parsed.profiles[wanted];
}

// app > space > default.
export function resolveAccess(profile, { app, space } = {}) {
  if (app !== undefined && app !== null && profile.access.apps.has(String(app))) {
    return profile.access.apps.get(String(app));
  }
  if (space !== undefined && space !== null && profile.access.spaces.has(String(space))) {
    return profile.access.spaces.get(String(space));
  }
  return profile.access.default;
}

export function toKintoneEnv(profile, values = {}) {
  const key = (suffix) => `KE_ENV_${profile.name}_${suffix}`;
  const out = { KINTONE_BASE_URL: profile.origin, KINTONE_TENANT_ROLE: profile.role };
  const pairs = [
    ["USERNAME", "KINTONE_USERNAME"],
    ["PASSWORD", "KINTONE_PASSWORD"],
    ["API_TOKEN", "KINTONE_API_TOKEN"],
    ["BASIC_AUTH_USERNAME", "KINTONE_BASIC_AUTH_USERNAME"],
    ["BASIC_AUTH_PASSWORD", "KINTONE_BASIC_AUTH_PASSWORD"],
  ];
  for (const [suffix, target] of pairs) {
    const value = text(values, key(suffix));
    if (value) out[target] = value;
  }
  return out;
}

const mapToSorted = (map) => [...map.entries()].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }));

export function profileFingerprint(profile) {
  const canonical = JSON.stringify({
    name: profile.name,
    role: profile.role,
    origin: profile.origin,
    access: {
      default: profile.access.default,
      spaces: mapToSorted(profile.access.spaces),
      apps: mapToSorted(profile.access.apps),
    },
    allowedOrigins: [...profile.allowedOrigins].sort(),
    allowDownload: profile.allowDownload,
    maxWrites: profile.maxWrites,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export function summarizeProfile(profile) {
  const list = (map) => (map.size ? mapToSorted(map).map(([id, level]) => `${id}:${level}`).join(",") : "-");
  return (
    `${profile.name} role=${profile.role} origin=${profile.origin ?? "(not set)"} ` +
    `default=${profile.access.default} spaces=${list(profile.access.spaces)} apps=${list(profile.access.apps)} ` +
    `download=${profile.allowDownload ? "allowed" : "blocked"} maxWrites=${profile.maxWrites ?? "unlimited"}`
  );
}

// Allowlisted child environment holding ONE profile. Legacy mode is unchanged.
export function buildChildEnv(values, inheritedEnv = process.env, profileName) {
  const parsed = parseProfiles(values);
  if (parsed.mode === "legacy") return { ...values };
  const profile = selectProfile(parsed, profileName);
  const source = { ...inheritedEnv, ...values };
  const child = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    if (source[name] !== undefined && source[name] !== "") child[name] = String(source[name]);
  }
  return { ...child, ...toKintoneEnv(profile, values) };
}

// Values for KINTONE_* consumers: drop legacy keys, overlay the chosen profile.
export function applyProfile(values, profile) {
  const next = { ...values };
  for (const key of LEGACY_KEYS) delete next[key];
  for (const key of Object.keys(next)) if (key.startsWith("KE_ENV_")) delete next[key];
  return { ...next, ...toKintoneEnv(profile, values) };
}
