// Shared setup for app:snapshot, app:diff and records:backup (read-only commands).
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createKintoneRestClient, loadEffectiveConfig, reportConfigConflicts, resolveProjectFile, validateKintoneBaseUrl,
} from "./kintone-rest.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

export function flag(name) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) return process.argv[index + 1];
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

/** Config + client for the selected profile (or legacy), plus the project's private directory (project optional for diff). */
export async function cliContext({ project } = {}) {
  const effective = await loadEffectiveConfig();
  reportConfigConflicts(effective);
  const selected = effective.profileState.profiles?.[effective.profileState.selected] ?? null;
  const origin = validateKintoneBaseUrl(effective.values.KINTONE_BASE_URL).origin;
  let privateDir = null;
  if (project) {
    await resolveProjectFile({ project, filePath: "PROJECT.md" }); // validates slug + workspace
    privateDir = path.join(repoRoot, "projects", project, "private");
  }
  return {
    client: createKintoneRestClient({ env: effective.values }),
    profile: selected?.name ?? null,
    label: selected?.name ?? "legacy",
    role: selected?.role ?? null,
    origin,
    privateDir,
  };
}
