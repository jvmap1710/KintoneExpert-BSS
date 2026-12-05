// app:deploy - guarded REST deploy of pre-live App settings (MCP deploy is preferred when available).
// With --revert (operation app.revert, level edit) it only discards the staged preview changes; it never deploys.
import { argumentList, assertKnownFlags } from "./lib/cli-args.mjs";
import { deployApps, revertApps } from "./lib/app-deploy.mjs";
import {
  createKintoneRestClient,
  loadEffectiveConfig,
  loadMutationAuthorization,
  reportCliError,
  reportConfigConflicts,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["project", "environment", "profile", "authorization", "app", "timeout-seconds"],
    boolean: ["revert"],
    usage: "Usage: app:deploy --project <slug> --environment <env> --authorization <file>.json --app <id>[,<id>...] [--revert]",
  });
  const apps = argumentList(process.argv, "app");
  if (!apps.length) throw new Error("--app is required (one or more App ids: --app 12 --app 13 or --app 12,13).");
  const revert = process.argv.includes("--revert");
  const operation = revert ? "app.revert" : "app.deploy";
  const timeoutSeconds = Number(argument("timeout-seconds") ?? 300);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 600) {
    throw new Error("--timeout-seconds must be between 1 and 600.");
  }
  const effectiveConfig = await loadEffectiveConfig();
  reportConfigConflicts(effectiveConfig);
  const env = effectiveConfig.values;
  const tenant = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
  const mutationContext = await loadMutationAuthorization({
    project: argument("project"),
    authorizationFile: argument("authorization"),
    tenantOrigin: tenant.origin,
    environment: argument("environment"),
    operation,
  });
  const bound = new Set(mutationContext.limits.apps);
  const outside = apps.filter((id) => !bound.has(id));
  if (outside.length) {
    throw new Error(
      `App ${outside.join(", ")} is not bound in the authorization (bound Apps: ${[...bound].join(", ")}). Nothing was deployed; create a new authorization that names it.`,
    );
  }
  const client = createKintoneRestClient({ env, allowApiToken: false, mutationContext });
  try {
    const result = await (revert ? revertApps : deployApps)({ client, apps, timeoutMs: timeoutSeconds * 1000 });
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    if (error.results) console.log(JSON.stringify({ ok: false, results: error.results }, null, 2));
    throw error;
  }
}

main().catch((error) => reportCliError(error));
