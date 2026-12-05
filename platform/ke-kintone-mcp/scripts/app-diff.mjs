// app:diff - compare a snapshot with another snapshot or with the live App (fresh in-memory read). Writes diff.json.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { assertKnownFlags } from "./lib/cli-args.mjs";
import { diffAreas, diffSummary, loadSnapshot, readAppAreas } from "./lib/app-snapshot.mjs";
import { cliContext, flag, repoRoot } from "./lib/snapshot-cli.mjs";
import { reportCliError } from "./lib/kintone-rest.mjs";

async function main() {
  assertKnownFlags(process.argv, {
    valued: ["from", "to", "profile", "app"],
    usage: "Usage: app:diff --from <snapshotDir> --to live|<snapshotDir> [--profile NAME]",
  });
  const fromDir = path.resolve(flag("from") ?? "");
  const target = flag("to");
  if (!flag("from") || !target) throw new Error("--from <snapshotDir> and --to live|<snapshotDir> are required.");
  const from = await loadSnapshot(fromDir);
  if (flag("app") && flag("app") !== from.manifest.app) throw new Error(`--app ${flag("app")} does not match the snapshot (app ${from.manifest.app}).`);
  let toData;
  let label;
  if (target === "live") {
    const context = await cliContext();
    if ((from.manifest.profile ?? null) !== context.profile) {
      throw new Error(`Snapshot was taken on profile ${from.manifest.profile ?? "legacy"}; pass --profile ${from.manifest.profile ?? "(none)"} to compare with the same tenant.`);
    }
    if (from.manifest.origin && from.manifest.origin !== context.origin) throw new Error("Snapshot origin differs from the configured tenant.");
    toData = (await readAppAreas({ client: context.client, app: from.manifest.app, preview: from.manifest.source === "preview" })).data;
    label = `app ${from.manifest.app} rev ${from.manifest.revision} -> live`;
  } else {
    const to = await loadSnapshot(path.resolve(target));
    toData = to.data;
    label = `app ${from.manifest.app} rev ${from.manifest.revision} -> rev ${to.manifest.revision}`;
  }
  const diff = diffAreas(from.data, toData);
  const out = path.join(fromDir, "diff.json");
  await writeFile(out, `${JSON.stringify({ from: from.manifest.revision, to: target, ...diff }, null, 2)}\n`, "utf8");
  console.log(diffSummary(diff, label));
  console.log(`diff.json -> ${path.relative(repoRoot, out).split(path.sep).join("/")}`);
}

main().catch((error) => reportCliError(error));
