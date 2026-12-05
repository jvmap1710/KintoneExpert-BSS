import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  assertSecureTls,
  loadEffectiveConfig,
  reportConfigConflicts,
  resolveTenantRole,
  TENANT_ROLES,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";
import { summarizeProfile } from "./lib/env-profiles.mjs";

const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.env");

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

// Name where an insecure NODE_TLS_REJECT_UNAUTHORIZED actually comes from.
export function describeTlsSource(processEnv, fileValues) {
  const sources = [];
  if (String(processEnv.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") {
    sources.push("the inherited process environment (user/machine variable or the launching app), not .env");
  }
  if (String(fileValues.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0") {
    sources.push(`the .env file (${envPath})`);
  }
  return sources.join(" and ") || "an unknown source";
}

async function main() {
  const config = await loadEffectiveConfig({ envFilePath: envPath, tolerateProfileErrors: true });
  const values = config.values;
  reportConfigConflicts(config);

  if (!config.filePresent) {
    return fail(`Missing ${envPath}. Copy .env.example to .env and set the required key names.`);
  }

  const state = config.profileState;
  if (state.mode === "invalid") {
    return fail(`Invalid environment profile in ${envPath}: ${state.error} Values are never printed.`);
  }
  if (state.mode === "profiles" && !state.selected) {
    // No --profile: validate and list every profile (names, roles, origins, access; never secrets).
    try {
      assertSecureTls(values);
    } catch (error) {
      return fail(`${error.message} Run \`node scripts/ke-readiness.mjs\` for details.`);
    }
    for (const profile of Object.values(state.profiles)) console.log(`  ${summarizeProfile(profile)} auth=${profile.auth.kind}`);
    console.log(`Configuration looks valid (${Object.keys(state.profiles).length} profiles). Pass --profile NAME to check one profile. No connection test was run.`);
    console.log("Run `node scripts/env-sync.mjs` after changing profiles, then restart the session once.");
    return;
  }
  let baseUrl;
  try {
    baseUrl = validateKintoneBaseUrl(values.KINTONE_BASE_URL);
    if (/your-subdomain|example/iu.test(baseUrl.hostname)) {
      throw new Error("KINTONE_BASE_URL still uses the placeholder.");
    }
  } catch (error) {
    return fail(`${error.message} Check KINTONE_BASE_URL in ${envPath}.`);
  }
  try {
    assertSecureTls(values);
  } catch (error) {
    const fileOnly = await loadEffectiveConfig({ env: {}, envFilePath: envPath });
    return fail(
      `${error.message} NODE_TLS_REJECT_UNAUTHORIZED=0 comes from ${describeTlsSource(process.env, fileOnly.values)}. ` +
        "Remove it there (for an inherited value, fully quit and restart the host app; use NODE_EXTRA_CA_CERTS for a private CA). Run `node scripts/ke-readiness.mjs` for details.",
    );
  }

  const hasPassword = Boolean(values.KINTONE_USERNAME && values.KINTONE_PASSWORD);
  const hasToken = Boolean(values.KINTONE_API_TOKEN);
  if (hasPassword === hasToken) {
    return fail(
      `Configure exactly one authentication method in ${envPath}: KINTONE_USERNAME + KINTONE_PASSWORD OR KINTONE_API_TOKEN.`,
    );
  }

  if (hasToken) {
    const tokens = values.KINTONE_API_TOKEN.split(",").map((token) => token.trim());
    if (tokens.length > 9 || tokens.some((token) => !/^[A-Za-z0-9]+$/u.test(token))) {
      return fail(`KINTONE_API_TOKEN in ${envPath} must contain 1-9 comma-separated alphanumeric tokens.`);
    }
  }

  if (Boolean(values.KINTONE_BASIC_AUTH_USERNAME) !== Boolean(values.KINTONE_BASIC_AUTH_PASSWORD)) {
    return fail(
      `Configure both KINTONE_BASIC_AUTH_USERNAME and KINTONE_BASIC_AUTH_PASSWORD, or neither, in ${envPath}.`,
    );
  }

  const tenantRole = resolveTenantRole(values);
  if (!tenantRole.valid) {
    return fail(
      `KINTONE_TENANT_ROLE in ${envPath} must be one of: ${TENANT_ROLES.join(", ")} (or unset). The value is not printed.`,
    );
  }

  console.log(
    `Configuration looks valid (${baseUrl.origin}; ${hasPassword ? "username/password" : "API token"} auth). No connection test was run.`,
  );
  console.log(`Tenant role: ${tenantRole.role} (per-App classification required for writes)`);
  if (state.mode === "profiles") console.log(`Profile ${state.selected}: ${summarizeProfile(state.profiles[state.selected])}`);
}

await main();
