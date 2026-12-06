// app:snapshot - GET-only checkpoint of one or more Apps. Output is under projects/<p>/private/snapshots/ (never commit).
import path from "node:path";
import { assertKnownFlags, argumentList } from "./lib/cli-args.mjs";
import { snapshotLine, takeSnapshot } from "./lib/app-snapshot.mjs";
import { cliContext, flag, repoRoot } from "./lib/snapshot-cli.mjs";
import { reportCliError } from "./lib/kintone-rest.mjs";

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["project", "profile", "app"], boolean: ["preview"],
    usage: "Usage: app:snapshot --project <slug> [--profile NAME] --app 120[,121] [--preview]",
  });
  const apps = argumentList(process.argv, "app");
  if (!apps.length) throw new Error("--app is required (one or more App ids).");
  if (!flag("project")) throw new Error("--project <slug> is required.");
  const context = await cliContext({ project: flag("project") });
  let incomplete = false;
  for (const app of apps) {
    const result = await takeSnapshot({
      client: context.client, app, preview: process.argv.includes("--preview"), profile: context.profile, role: context.role,
      origin: context.origin, appRoot: path.join(context.privateDir, "snapshots", context.label, app),
    });
    if (result.unreadable.length) incomplete = true;
    console.log(snapshotLine(result, repoRoot));
  }
  if (incomplete) console.log("WARNING: snapshot is INCOMPLETE for the areas listed as unreadable (customization file bodies that failed to download appear as customization-file:*).");
}

main().catch((error) => reportCliError(error));
