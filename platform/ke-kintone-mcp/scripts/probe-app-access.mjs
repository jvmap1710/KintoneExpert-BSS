#!/usr/bin/env node
// Read-only permission probe for ONE named Kintone App. GET endpoints only.
// Never prints record contents (counts/ids only) or credentials.
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  assertSecureTls,
  createKintoneRestClient,
  KintoneRestError,
  loadEffectiveConfig,
  reportConfigConflicts,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";

export const RESULT = Object.freeze({ YES: "YES", NO: "NO", UNKNOWN: "UNKNOWN", ERROR: "ERROR" });

export function describeHttpError(error) {
  if (error instanceof KintoneRestError) {
    switch (error.status) {
      case 401:
        return { kind: "auth", text: "authentication failed (HTTP 401): credentials or auth method rejected" };
      case 403:
        return { kind: "denied", text: "permission denied (HTTP 403): the account/token lacks this permission" };
      case 404:
        return { kind: "notfound", text: "not found (HTTP 404): App/endpoint does not exist or is hidden from this account" };
      case 400:
        return { kind: "rejected", text: "request rejected (HTTP 400): parameters or API support (e.g. API token not supported by this endpoint)" };
      default:
        return { kind: "other", text: `Kintone returned HTTP ${error.status}; cause not determined` };
    }
  }
  return { kind: "other", text: `request failed: ${error.message}` };
}

async function attempt(client, endpoint) {
  try {
    return { ok: true, data: await client.request(endpoint) };
  } catch (error) {
    return { ok: false, error: describeHttpError(error) };
  }
}

function fromFailure(permission, failure) {
  if (failure.kind === "denied") return { permission, result: RESULT.NO, detail: failure.text };
  return { permission, result: RESULT.ERROR, detail: failure.text };
}

export async function probeAppAccess({ client, appId, guestSpaceId }) {
  const root = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
  const results = [];
  let authFailed = false;

  const info = await attempt(client, `${root}/app.json?id=${appId}`);
  if (info.ok) {
    results.push({ permission: "App view", result: RESULT.YES, detail: "app info readable" });
  } else if (info.error.kind === "notfound") {
    // A newly added App has no live (deployed) copy: every live endpoint 404s.
    const preview = await attempt(client, `${root}/preview/app/settings.json?app=${appId}`);
    if (preview.ok) {
      return {
        results: [
          {
            permission: "App deployment",
            result: RESULT.UNKNOWN,
            detail:
              "App not deployed yet - probe after first deploy (live endpoints return 404; the preview/pre-live settings are readable)",
          },
        ],
        aborted: null,
        notDeployed: true,
      };
    }
    results.push(fromFailure("App view", info.error));
  } else {
    results.push(fromFailure("App view", info.error));
    authFailed = info.error.kind === "auth";
  }

  if (authFailed) {
    return { results, aborted: "Authentication failed; remaining checks skipped." };
  }

  const settings = await attempt(client, `${root}/app/settings.json?app=${appId}`);
  results.push(
    settings.ok
      ? { permission: "App management (settings/deploy)", result: RESULT.YES, detail: "app settings readable" }
      : fromFailure("App management (settings/deploy)", settings.error),
  );

  const records = await attempt(
    client,
    `${root}/records.json?app=${appId}&fields%5B0%5D=%24id&totalCount=true&query=${encodeURIComponent("limit 1")}`,
  );
  let recordId = null;
  if (records.ok) {
    const list = Array.isArray(records.data.records) ? records.data.records : [];
    recordId = list[0]?.$id?.value ?? null;
    const total = records.data.totalCount;
    results.push({
      permission: "Record view",
      result: RESULT.YES,
      detail: `records readable (${total === undefined || total === null ? `${list.length} returned` : `${total} total`})`,
    });
  } else {
    results.push(fromFailure("Record view", records.error));
  }

  if (recordId !== null && /^\d+$/u.test(String(recordId))) {
    const evaluation = await attempt(client, `${root}/records/acl/evaluate.json?app=${appId}&ids=${recordId}`);
    if (evaluation.ok) {
      const right = Array.isArray(evaluation.data.rights)
        ? evaluation.data.rights.find((entry) => String(entry.id) === String(recordId)) ?? evaluation.data.rights[0]
        : undefined;
      const flag = (value) => (typeof value === "boolean" ? (value ? RESULT.YES : RESULT.NO) : RESULT.UNKNOWN);
      const rec = right?.record ?? {};
      results.push({ permission: "Record edit", result: flag(rec.editable), detail: `evaluated on record id ${recordId} only` });
      results.push({ permission: "Record delete", result: flag(rec.deletable), detail: `evaluated on record id ${recordId} only` });
    } else {
      results.push(fromFailure("Record edit", evaluation.error));
      results.push(fromFailure("Record delete", evaluation.error));
    }
  } else {
    const reason = records.ok
      ? "no record available to evaluate"
      : "record view not available, nothing to evaluate";
    results.push({ permission: "Record edit", result: RESULT.UNKNOWN, detail: reason });
    results.push({ permission: "Record delete", result: RESULT.UNKNOWN, detail: reason });
  }

  results.push({
    permission: "Record add",
    result: RESULT.UNKNOWN,
    detail: "cannot be verified read-only; nothing inferred",
  });
  results.push({
    permission: "App create / Space create",
    result: RESULT.UNKNOWN,
    detail: "cannot be verified read-only; needs tenant/Space permission",
  });
  return { results, aborted: null };
}

export function formatProbe({ results, aborted, notDeployed }, { appId, guestSpaceId, authKind }) {
  const width = Math.max(...results.map((entry) => entry.permission.length));
  const lines = [
    `Access probe for App ${appId}${guestSpaceId ? ` (guest space ${guestSpaceId})` : ""} - read-only GET requests`,
    `Auth method: ${authKind}`,
  ];
  if (authKind === "API token") {
    lines.push("Note: an API token is limited to its checked permissions and the Apps it is issued for.");
  }
  lines.push("");
  for (const entry of results) {
    lines.push(`  ${entry.result.padEnd(7)} ${entry.permission.padEnd(width)}  ${entry.detail}`);
  }
  if (aborted) lines.push("", aborted);
  if (notDeployed) {
    lines.push("", "App not deployed yet - probe after first deploy. Live permissions cannot be evaluated before then.");
  }
  lines.push("", "UNKNOWN is not PASS: do not assume the permission; record it as unverified.");
  return lines.join("\n");
}

function argument(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  const prefix = `--${name}=`;
  return argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

export function parseProbeArguments(argv) {
  const appId = argument(argv, "app");
  const scope = argument(argv, "approved-read-scope");
  const guestSpaceId = argument(argv, "guest-space");
  if (!/^[1-9]\d*$/u.test(String(appId ?? ""))) {
    throw new Error("--app <APP_ID> (positive integer) is required. No tenant call was made.");
  }
  if (!scope?.trim() || scope.startsWith("--")) {
    throw new Error(
      'No tenant call was made. Pass --approved-read-scope "<current user request>" quoting the request that authorizes this read-only probe.',
    );
  }
  if (guestSpaceId !== undefined && !/^[1-9]\d*$/u.test(String(guestSpaceId))) {
    throw new Error("--guest-space must be a positive integer.");
  }
  return { appId, guestSpaceId, scope };
}

async function main() {
  let parsed;
  try {
    parsed = parseProbeArguments(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const config = await loadEffectiveConfig();
  reportConfigConflicts(config);
  const env = config.values;
  try {
    const baseUrl = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
    if (/your-subdomain|example/iu.test(baseUrl.hostname)) {
      throw new Error("KINTONE_BASE_URL still uses the placeholder.");
    }
    assertSecureTls(env);
    const authKind = env.KINTONE_API_TOKEN && !(env.KINTONE_USERNAME && env.KINTONE_PASSWORD)
      ? "API token"
      : "username/password";
    const client = createKintoneRestClient({ env });
    const outcome = await probeAppAccess({ client, appId: parsed.appId, guestSpaceId: parsed.guestSpaceId });
    console.log(formatProbe(outcome, { ...parsed, authKind }));
  } catch (error) {
    console.error(`Access probe could not run: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
