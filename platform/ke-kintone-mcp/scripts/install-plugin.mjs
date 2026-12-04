// plugins:install - guarded tenant plug-in install (Upload File + Install Plug-in). Never updates or uninstalls.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { installPlugin } from "./lib/plugin-install.mjs";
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
  const project = argument("project");
  const environment = argument("environment");
  const authorizationFile = argument("authorization");
  const zipPath = argument("zip");
  if (!zipPath) throw new Error("--zip is required (project-relative path to the plug-in ZIP).");
  const absoluteZip = await resolveProjectFile({ project, filePath: zipPath });
  const zipBytes = await readFile(absoluteZip);
  const effectiveConfig = await loadEffectiveConfig();
  reportConfigConflicts(effectiveConfig);
  const env = effectiveConfig.values;
  const tenant = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
  const mutationContext = await loadMutationAuthorization({
    project,
    authorizationFile,
    tenantOrigin: tenant.origin,
    environment,
    operation: "plugin.install",
  });
  const client = createKintoneRestClient({ env, allowApiToken: false, mutationContext });
  const result = await installPlugin({ client, zipBytes, fileName: path.basename(absoluteZip) });
  console.log(JSON.stringify(result, null, 2));
  if (result.status === "already-installed") process.exitCode = 2;
}

main().catch((error) => reportCliError(error));
