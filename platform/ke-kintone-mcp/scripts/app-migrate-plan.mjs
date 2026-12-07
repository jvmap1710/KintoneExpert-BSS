// app:migrate-plan - local only (reads snapshot dirs + mapping file, no network, no ticket). Writes a desired-state dir + migrate-plan.md.
import path from "node:path";
import { assertKnownFlags } from "./lib/cli-args.mjs";
import { privateDirOf, runMigratePlan } from "./lib/app-migrate.mjs";
import { userPath } from "./lib/app-snapshot.mjs";
import { flag, repoRoot } from "./lib/snapshot-cli.mjs";
import { reportCliError, resolveProjectFile } from "./lib/kintone-rest.mjs";

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["from", "to-profile", "to-app", "map", "project"],
    usage: "Usage: app:migrate-plan --from <dev snapshotDir> --to-profile PROD --to-app 120 --map <mapping.json> [--project <slug>]",
  });
  for (const name of ["from", "to-profile", "to-app", "map"]) if (!flag(name)) throw new Error(`--${name} is required.`);
  let privateDir;
  if (flag("project")) {
    await resolveProjectFile({ project: flag("project"), filePath: "PROJECT.md" });
    privateDir = path.join(repoRoot, "projects", flag("project"), "private");
  } else {
    privateDir = privateDirOf(userPath(flag("from")));
  }
  const result = await runMigratePlan({ from: userPath(flag("from")), toProfile: flag("to-profile"), toApp: flag("to-app"), mapFile: userPath(flag("map")), privateDir });
  for (const line of result.lines) console.log(line);
  process.exitCode = result.code;
}

main().catch((error) => reportCliError(error));
