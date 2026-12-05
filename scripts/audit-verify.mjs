#!/usr/bin/env node
// audit:verify - check the hash chain of the audit log. Usage: audit-verify.mjs [--project <slug>] [--dir <path>]
// Default: .tmp/audit and every projects/*/private/audit. Exit 1 when any line is broken.
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyAuditDirectory } from "./lib/audit-log.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const dirs = [];
if (flag("dir")) dirs.push(path.resolve(flag("dir")));
else if (flag("project")) dirs.push(path.join(root, "projects", flag("project"), "private", "audit"));
else {
  dirs.push(path.join(root, ".tmp", "audit"));
  const projects = path.join(root, "projects");
  if (existsSync(projects)) for (const name of readdirSync(projects)) dirs.push(path.join(projects, name, "private", "audit"));
}
let bad = 0;
let seen = 0;
for (const dir of dirs.filter(existsSync)) {
  const result = verifyAuditDirectory(dir);
  seen += 1;
  const rel = path.relative(root, dir) || dir;
  if (result.ok) console.log(`OK    ${rel}: ${result.lines} lines in ${result.files} file(s), chain intact`);
  else {
    bad += 1;
    console.log(`BROKEN ${rel}: ${result.broken.length} problem(s)`);
    for (const item of result.broken.slice(0, 10)) console.log(`  ${item.file}:${item.line} ${item.problem}`);
  }
}
if (!seen) console.log("No audit logs found (nothing written yet).");
process.exitCode = bad ? 1 : 0;
