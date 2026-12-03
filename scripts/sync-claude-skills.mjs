import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillsDir = path.join(repositoryRoot, "skills");
const claudeSkillsDir = path.join(repositoryRoot, ".claude", "skills");
const marker = "KE Kit adapter";
const checkOnly = process.argv.includes("--check");

async function readIfExists(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function listDirectories(dir) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function parseFrontmatter(text, source) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0].trim() !== "---") throw new Error(`${source}: missing YAML frontmatter`);
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new Error(`${source}: unterminated YAML frontmatter`);
  const fields = {};
  for (const line of lines.slice(1, end)) {
    const match = /^(name|description):\s*(.*)$/.exec(line);
    if (match) fields[match[1]] = match[2].trim();
  }
  return fields;
}

function renderAdapter(name, description) {
  return `---
name: ${name}
description: ${description}
---

# ${name} (${marker})

This Claude Code skill is a thin adapter. Read \`skills/${name}/SKILL.md\` from the project root now and follow it completely; it is the single source of truth shared with Codex. Resolve relative links in that file (such as \`references/...\` or \`../<other-skill>/...\`) against \`skills/${name}/\`, not against this adapter directory.
`;
}

const expected = new Map();
const failures = [];

for (const dir of await listDirectories(skillsDir)) {
  const source = `skills/${dir}/SKILL.md`;
  const text = await readIfExists(path.join(skillsDir, dir, "SKILL.md"));
  if (text === null) continue;
  const { name, description } = parseFrontmatter(text, source);
  if (!name) throw new Error(`${source}: frontmatter is missing name`);
  if (!description) throw new Error(`${source}: frontmatter is missing description`);
  if (name !== dir) throw new Error(`${source}: frontmatter name "${name}" must equal folder name "${dir}"`);
  expected.set(dir, renderAdapter(name, description));
}

const stale = [];
for (const dir of await listDirectories(claudeSkillsDir)) {
  if (expected.has(dir)) continue;
  const text = await readIfExists(path.join(claudeSkillsDir, dir, "SKILL.md"));
  if (text !== null && text.includes(marker)) stale.push(dir);
}

for (const [dir, content] of expected) {
  const target = path.join(claudeSkillsDir, dir, "SKILL.md");
  const rawCurrent = await readIfExists(target);
  const current = rawCurrent === null ? null : rawCurrent.replace(/\r\n?/g, "\n");
  if (current === content) continue;
  failures.push(`${current === null ? "Missing" : "Different"}: .claude/skills/${dir}/SKILL.md`);
  if (!checkOnly) {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content, "utf8");
  }
}

for (const dir of stale) {
  failures.push(`Stale: .claude/skills/${dir}`);
  if (!checkOnly) await rm(path.join(claudeSkillsDir, dir), { recursive: true, force: true });
}

if (checkOnly) {
  if (failures.length > 0) {
    console.error(`Claude skill adapters are out of date. Run: npm run claude:sync\n${failures.join("\n")}`);
    process.exit(1);
  }
  console.log(`OK: ${expected.size} Claude skill adapters are in sync.`);
} else {
  for (const line of failures) console.log(line);
  console.log(`Synced ${expected.size} Claude skill adapters (${failures.length} change(s)).`);
}
