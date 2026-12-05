// records:backup - GET-only backup of the records matching a query (max 10,000). Prints the sha256 for the ticket.
import path from "node:path";
import { assertKnownFlags } from "./lib/cli-args.mjs";
import { writeRecordsBackup } from "./lib/app-snapshot.mjs";
import { cliContext, flag, repoRoot } from "./lib/snapshot-cli.mjs";
import { reportCliError } from "./lib/kintone-rest.mjs";

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["project", "profile", "app", "query", "fields"],
    usage: "Usage: records:backup --project <slug> [--profile NAME] --app 120 --query '<query>' [--fields a,b]",
  });
  if (!flag("project") || !flag("app")) throw new Error("--project and --app are required.");
  if (flag("query") === undefined) throw new Error("--query is required (use \"\" to back up every record, up to 10,000).");
  const context = await cliContext({ project: flag("project") });
  const result = await writeRecordsBackup({
    client: context.client, app: flag("app"), query: flag("query"), fields: (flag("fields") ?? "").split(",").map((f) => f.trim()).filter(Boolean),
    profile: context.label === "legacy" ? null : context.label, role: context.role, origin: context.origin,
    backupRoot: path.join(context.privateDir, "backups", context.label),
  });
  console.log(`backup app ${result.app}: ${result.count} records, sha256 ${result.sha256} -> ${path.relative(repoRoot, result.file).split(path.sep).join("/")}`);
  console.log(`Use: authorize:write ... --records-backup ${path.relative(path.join(context.privateDir, ".."), result.file).split(path.sep).join("/")}`);
}

main().catch((error) => reportCliError(error));
