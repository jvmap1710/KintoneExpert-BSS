// Shared CLI for views:read, reports:read, plugins:read. Read-only GETs; never prints credentials.
import { findIdentities, readAcl, readAppSettings, readInstalledPlugins } from "./lib/read-app-settings.mjs";
import {
  createKintoneRestClient,
  loadEffectiveConfig,
  reportCliError,
  reportConfigConflicts,
} from "./lib/kintone-rest.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  const kind = process.argv[2];
  if (kind === "installed-plugins") {
    const installedConfig = await loadEffectiveConfig();
    reportConfigConflicts(installedConfig);
    const installedClient = createKintoneRestClient({ env: installedConfig.values });
    console.log(JSON.stringify(await readInstalledPlugins({ client: installedClient }), null, 2));
    return;
  }
  if (kind === "users-find") {
    const identityConfig = await loadEffectiveConfig();
    reportConfigConflicts(identityConfig);
    const identityClient = createKintoneRestClient({ env: identityConfig.values, allowApiToken: false });
    console.log(
      JSON.stringify(
        await findIdentities({ client: identityClient, type: argument("type") ?? "user", name: argument("name") }),
        null,
        2,
      ),
    );
    return;
  }
  const appId = argument("app");
  const guestSpaceId = argument("guest-space") ?? null;
  if (!/^[1-9]\d*$/u.test(appId ?? "")) throw new Error("--app must be a positive integer.");
  if (guestSpaceId !== null && !/^[1-9]\d*$/u.test(guestSpaceId)) {
    throw new Error("--guest-space must be a positive integer.");
  }
  const config = await loadEffectiveConfig();
  reportConfigConflicts(config);
  const client = createKintoneRestClient({ env: config.values });
  if (kind === "acl") {
    console.log(
      JSON.stringify(
        await readAcl({ client, kind: argument("kind"), appId, guestSpaceId, preview: process.argv.includes("--preview") }),
        null,
        2,
      ),
    );
    return;
  }
  const result = await readAppSettings({
    client,
    kind,
    appId,
    guestSpaceId,
    preview: process.argv.includes("--preview"),
  });
  console.log(JSON.stringify(result, null, 2));
}

main().catch((error) => reportCliError(error));
