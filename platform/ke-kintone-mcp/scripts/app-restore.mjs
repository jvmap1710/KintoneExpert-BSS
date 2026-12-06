// app:restore - stage a snapshot back to an App's PREVIEW (never deploys). Needs an app.restore ticket unless --dry-run.
// Next step after success: app:deploy with a separate app.deploy ticket, then app:diff --to live.
import path from "node:path";
import { assertKnownFlags } from "./lib/cli-args.mjs";
import { loadSnapshot } from "./lib/app-snapshot.mjs";
import { planLines, restoreApp } from "./lib/app-state-apply.mjs";
import {
  createKintoneRestClient, loadEffectiveConfig, loadMutationAuthorization, reportCliError, reportConfigConflicts, validateKintoneBaseUrl,
} from "./lib/kintone-rest.mjs";

function argument(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["project", "environment", "profile", "authorization", "snapshot", "app"],
    boolean: ["allow-field-delete", "dry-run"],
    usage: "Usage: app:restore --project <slug> --environment <test|production> --profile P --authorization <file>.json --snapshot <dir> --app <id> [--allow-field-delete] [--dry-run]",
  });
  const app = argument("app");
  if (!/^[1-9]\d*$/u.test(app ?? "")) throw new Error("--app must be one positive App id.");
  if (!argument("snapshot")) throw new Error("--snapshot <dir> is required.");
  const dryRun = process.argv.includes("--dry-run");
  const allowFieldDelete = process.argv.includes("--allow-field-delete");
  const snapshot = await loadSnapshot(path.resolve(argument("snapshot")));
  const effective = await loadEffectiveConfig();
  reportConfigConflicts(effective);
  const env = effective.values;
  const tenant = validateKintoneBaseUrl(env.KINTONE_BASE_URL);
  const selected = effective.profileState.profiles?.[effective.profileState.selected] ?? null;
  const target = { profile: selected?.name ?? null, origin: tenant.origin };

  let client;
  let limits = null;
  if (dryRun) {
    client = createKintoneRestClient({ env });
  } else {
    const mutationContext = await loadMutationAuthorization({
      project: argument("project"), authorizationFile: argument("authorization"), tenantOrigin: tenant.origin,
      environment: argument("environment"), appId: app, operation: "app.restore",
    });
    limits = mutationContext.limits;
    client = createKintoneRestClient({ env, allowApiToken: false, mutationContext });
  }
  const { plan, result } = await restoreApp({ client, app, snapshot, target, limits, allowFieldDelete, dryRun });
  console.log(`${dryRun ? "restore plan (dry run, nothing written)" : "restore"} app ${app} from snapshot rev ${snapshot.manifest.revision} (${snapshot.manifest.source ?? "?"}) -> PREVIEW:`);
  for (const line of planLines(plan)) console.log(line);
  if (dryRun) return;
  if (!result.ok) {
    console.log(`STOPPED at ${result.failed.step}: ${result.failed.message}`);
    console.log(`steps applied before the stop: ${result.done.length ? result.done.join(", ") : "none"}. Writes are not retried; check app:diff --to preview, or revert with app:deploy --revert.`);
    process.exitCode = 1;
    return;
  }
  console.log(`staged ${result.done.length} step(s) to preview and read them back: OK.${plan.notes.some((note) => note.kind === "blocked" || note.kind === "manual") ? " Blocked/manual items above were NOT restored." : ""}`);
  console.log(`NOT deployed. Next: app:deploy with a separate app.deploy ticket (--app ${app}), then app:diff --from <snapshot> --to live.`);
}

main().catch((error) => reportCliError(error));
