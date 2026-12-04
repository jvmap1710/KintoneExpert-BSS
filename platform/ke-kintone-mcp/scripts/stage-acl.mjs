// Shared CLI for app-acl:stage, field-acl:stage, record-acl:stage (usage: node stage-acl.mjs app|field|record ...).
import { readFile } from "node:fs/promises";
import { ACL_KINDS, stageAcl } from "./lib/acl-stage.mjs";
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

async function main() {
  const kind = process.argv[2];
  if (!ACL_KINDS[kind]) throw new Error("Usage: stage-acl.mjs app|field|record --app <id> --config <file> ...");
  const appId = argument("app");
  const configPath = argument("config");
  const guestSpaceId = argument("guest-space") ?? null;
  const project = argument("project");
  const environment = argument("environment");
  const authorizationFile = argument("authorization");
  const allowRemovals = process.argv.includes("--allow-removals");
  if (!/^[1-9]\d*$/u.test(appId ?? "")) throw new Error("App ID must be a positive integer.");
  if (!configPath) throw new Error("--config is required.");
  if (guestSpaceId !== null && !/^[1-9]\d*$/u.test(guestSpaceId)) {
    throw new Error("Guest Space ID must be a positive integer.");
  }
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
    operation: ACL_KINDS[kind].operation,
  });
  const client = createKintoneRestClient({ env, allowApiToken: false, mutationContext });
  const apiRoot = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
  const result = await stageAcl({
    client,
    apiRoot,
    appId,
    kind,
    rawConfig,
    limits: mutationContext.limits,
    allowRemovals,
    actingUser: env.KINTONE_USERNAME,
  });
  console.log(JSON.stringify({ guestSpace: guestSpaceId ?? null, ...result }, null, 2));
}

main().catch((error) => reportCliError(error));
