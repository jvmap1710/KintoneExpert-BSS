import { readFile } from "node:fs/promises";
import { stageAppPlugins } from "./lib/app-settings-stage.mjs";
import {
  createKintoneRestClient,
  loadEffectiveConfig,
  loadMutationAuthorization,
  reportCliError,
  reportConfigConflicts,
  resolveProjectFile,
  validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

const appId = argument("app");
const configPath = argument("config");
const guestSpaceId = argument("guest-space") ?? null;
const project = argument("project");
const environment = argument("environment");
const authorizationFile = argument("authorization");
const skipInstalledCheck = process.argv.includes("--skip-installed-check");
if (!/^[1-9]\d*$/u.test(appId ?? "")) {
  console.error("App ID must be a positive integer.");
  process.exit(1);
}
if (!configPath) {
  console.error("--config is required.");
  process.exit(1);
}
if (guestSpaceId !== null && !/^[1-9]\d*$/u.test(guestSpaceId)) {
  console.error("Guest Space ID must be a positive integer.");
  process.exit(1);
}

async function main() {
  const absoluteConfigPath = await resolveProjectFile({ project, filePath: configPath });
  const rawConfig = JSON.parse(await readFile(absoluteConfigPath, "utf8"));
  const effectiveConfig = await loadEffectiveConfig();
  reportConfigConflicts(effectiveConfig);
  const env = effectiveConfig.values;
  const tenant = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
  const mutationContext = await loadMutationAuthorization({
    project,
    authorizationFile,
    tenantOrigin: tenant.origin,
    environment,
    appId,
    guestSpaceId,
    operation: "app-plugins.stage",
  });
  const client = createKintoneRestClient({ env, allowApiToken: false, mutationContext });
  const apiRoot = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
  const result = await stageAppPlugins({
    client,
    apiRoot,
    appId,
    rawConfig,
    limits: mutationContext.limits,
    skipInstalledCheck,
  });
  console.log(JSON.stringify({ guestSpace: guestSpaceId ?? null, ...result }, null, 2));
}

main().catch((error) => reportCliError(error));
