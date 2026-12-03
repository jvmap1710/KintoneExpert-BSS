import {
  assertSecureTls,
  buildConnectionProbe,
  createKintoneRestClient,
  KintoneRestError,
  loadEffectiveConfig,
  reportConfigConflicts,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

// Never call process.exit() here: after a failed request Node may still be closing
// sockets, and a forced exit can abort with "UV_HANDLE_CLOSING" on Windows.
async function main() {
  const readOnly = process.argv.includes("--read-only");
  const environment = argument("environment");
  const testPlanApproval = argument("approved-test-plan");
  const readScope = argument("approved-read-scope");
  const appId = argument("app");
  const guestSpaceId = argument("guest-space");

  if (readOnly) {
    // Minimal GET-only probe: works while the tenant role is still unknown. It never writes.
    if (!readScope?.trim() || readScope.startsWith("--")) {
      return fail(
        'No tenant call was made. Pass --approved-read-scope "<current user request>" quoting the request that authorizes this read-only check.',
      );
    }
  } else {
    if (environment !== "test") {
      return fail(
        "Connection checks require --environment test, or --read-only (GET-only; use it when the tenant role is unknown).",
      );
    }
    if (!testPlanApproval?.trim()) {
      return fail(
        "No tenant call was made. Show the named test plan and obtain user approval first; then pass --approved-test-plan <approval-reference>.",
      );
    }
  }

  const effectiveConfig = await loadEffectiveConfig();
  reportConfigConflicts(effectiveConfig);
  const env = effectiveConfig.values;
  try {
    const baseUrl = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
    if (/your-subdomain|example/iu.test(baseUrl.hostname)) {
      throw new Error("KINTONE_BASE_URL still uses the placeholder.");
    }
    assertSecureTls(env);
    const probe = buildConnectionProbe({ env, appId, guestSpaceId });
    const client = createKintoneRestClient({ env });
    const body = await client.request(probe.path);
    const resultCount = Array.isArray(body.apps) ? body.apps.length : body.appId ? 1 : 0;
    console.log(
      `Kintone ${readOnly ? "read-only" : "test"} connection succeeded with ${probe.authKind} auth; ` +
        `read access confirmed for ${probe.guestSpaceId ? `guest space ${probe.guestSpaceId}, ` : ""}` +
        `${probe.appId ? `App ${probe.appId}` : `${resultCount} app(s) returned by the broad password-auth probe`}.` +
        (readOnly ? " GET request only; nothing was written and no environment was inferred." : ""),
    );
  } catch (error) {
    if (error instanceof KintoneRestError && error.status === 401) {
      fail(
        "Kintone rejected the configured authentication (HTTP 401). Check the credentials and supported authentication method; no credential values were printed.",
      );
    } else if (error instanceof KintoneRestError && error.status === 403) {
      fail(
        "Kintone denied access to the requested API or App (HTTP 403). Check App/guest-space permissions; no credential values were printed.",
      );
    } else if (error instanceof KintoneRestError && error.status === 404) {
      fail(
        "Kintone returned HTTP 404: the App ID does not exist, is hidden from this account, or is a newly added App that is not deployed yet. No credential values were printed.",
      );
    } else {
      fail(`Kintone test connection failed: ${error.message}`);
    }
  }
}

await main();
