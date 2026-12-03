import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tempParent = path.join(repositoryRoot, ".tmp");
const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const expectedDirectories = ["analysis", "history", "input", "output", "private"];
const routeCases = [
  ["discovery", "analysis", "discovery-intake", "Discovery Intake", "Analysis"],
  ["context", "analysis", "customer-context", "Customer Context", "Analysis"],
  [
    "current",
    "analysis",
    "current-state",
    "Current-State Assessment / As-Is Analysis",
    "Analysis",
  ],
  [
    "future",
    "analysis",
    "future-state",
    "Future-State Design / To-Be Analysis",
    "Analysis",
  ],
  ["demo", "demo", "demo-fast-track", "Demo / PoC Fast Track", "Demo / PoC"],
  ["delivery", "customer", "project-delivery", "Project Delivery", "Real Project"],
  [
    "assessment",
    "assessment",
    "existing-solution",
    "Existing Solution Assessment",
    "Assessment",
  ],
  [
    "consultation",
    "analysis",
    "expert-consultation",
    "Expert Consultation / Expert Panel",
    "Analysis",
  ],
];
const defaultCases = [
  ["default-analysis", "analysis", "Discovery Intake", "Analysis"],
  ["default-demo", "demo", "Demo / PoC Fast Track", "Demo / PoC"],
  ["default-customer", "customer", "Project Delivery", "Real Project"],
  [
    "default-assessment",
    "assessment",
    "Existing Solution Assessment",
    "Assessment",
  ],
];
const checks = [];

function record(name) {
  checks.push(name);
  console.log(`PASS  ${name}`);
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? repositoryRoot,
      env: process.env,
      shell: false,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code, stdout, stderr }));
  });
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function runInitializer(
  installedRoot,
  { slug, type, route, name = `Test ${slug}`, objective = `Objective ${slug}` },
) {
  const script = path.join(installedRoot, "scripts", "init-customer-project.ps1");
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
    "-ProjectSlug",
    slug,
    "-DisplayName",
    name,
    "-ProjectType",
    type,
    "-Objective",
    objective,
  ];
  if (route) args.push("-EntryRoute", route);
  return run(powershell, args, { cwd: installedRoot });
}

async function readProject(installedRoot, slug) {
  return readFile(
    path.join(installedRoot, "projects", slug, "PROJECT.md"),
    "utf8",
  );
}

function runProject(installedRoot, commandArgs) {
  return run(
    process.execPath,
    [path.join(installedRoot, "scripts", "ke-project.mjs"), ...commandArgs],
    { cwd: installedRoot },
  );
}

await mkdir(tempParent, { recursive: true });
const sandbox = await mkdtemp(path.join(tempParent, "kit-flow-"));
const resolvedTempParent = await realpath(tempParent);
const resolvedSandbox = await realpath(sandbox);
if (
  !resolvedSandbox.startsWith(
    `${resolvedTempParent}${path.sep}`,
  )
) {
  throw new Error(`Unsafe test sandbox: ${resolvedSandbox}`);
}

try {
  const installedRoot = path.join(sandbox, "installed");
  await mkdir(installedRoot);
  const installer = path.join(repositoryRoot, "dist", "ke-installer.mjs");
  const installResult = await run(process.execPath, [
    installer,
    "install",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
    "--chat-language",
    "Vietnamese",
    "--document-languages",
    "English, Vietnamese, English",
  ]);
  assert.equal(installResult.code, 0, installResult.stderr || installResult.stdout);
  const preferences = await readFile(
    path.join(installedRoot, ".codex", "ke-preferences.toml"),
    "utf8",
  );
  assert.match(preferences, /chat_language = "Vietnamese"/u);
  assert.match(
    preferences,
    /document_languages = \["English", "Vietnamese"\]/u,
  );
  record("installer writes and deduplicates language preferences");

  const skills = (await readdir(path.join(installedRoot, "skills"))).sort();
  assert(skills.includes("ke-sa-laude"));
  assert(skills.includes("ke-engineer-leba"));
  assert(skills.includes("karpathy-guidelines"));
  assert(!skills.includes("ke-sa-son"));
  assert(!skills.includes("ke-engineer-binh"));
  record("installer excludes retired expert identities");

  for (const required of [".mcp.json", "CLAUDE.md", "scripts/workbook-check.mjs", "scripts/workbook-read.mjs"]) {
    await access(path.join(installedRoot, required));
  }
  const frontmatterField = (text, field) =>
    text.split(/\r?\n/u).slice(1, 12).find((line) => line.startsWith(`${field}:`))?.slice(field.length + 1).trim();
  const adapterDirs = (await readdir(path.join(installedRoot, ".claude", "skills"))).sort();
  assert.equal(adapterDirs.length, 9, `expected 9 Claude adapters, found ${adapterDirs.length}`);
  for (const dir of adapterDirs) {
    const adapter = await readFile(path.join(installedRoot, ".claude", "skills", dir, "SKILL.md"), "utf8");
    const source = await readFile(path.join(repositoryRoot, "skills", dir, "SKILL.md"), "utf8");
    assert.equal(frontmatterField(adapter, "name"), dir, `${dir}: adapter name must equal folder`);
    assert.equal(frontmatterField(adapter, "description"), frontmatterField(source, "description"), `${dir}: adapter description must equal source`);
  }
  const installedGitignore = await readFile(path.join(installedRoot, ".gitignore"), "utf8");
  assert.match(installedGitignore, /^\.claude\/settings\.local\.json\s*$/mu);
  record("installer writes Claude Code layout (.mcp.json, CLAUDE.md, 9 adapters, gitignore) and workbook scripts");

  const compassSkill = await readFile(
    path.join(installedRoot, "skills", "karpathy-guidelines", "SKILL.md"),
    "utf8",
  );
  const compassSource = await readFile(
    path.join(repositoryRoot, "skills", "karpathy-guidelines", "SKILL.md"),
    "utf8",
  );
  assert.equal(compassSkill, compassSource);
  const compassMetadata = await readFile(
    path.join(
      installedRoot,
      "skills",
      "karpathy-guidelines",
      "agents",
      "openai.yaml",
    ),
    "utf8",
  );
  const compassMetadataSource = await readFile(
    path.join(
      repositoryRoot,
      "skills",
      "karpathy-guidelines",
      "agents",
      "openai.yaml",
    ),
    "utf8",
  );
  assert.equal(compassMetadata, compassMetadataSource);
  const installedConfig = await readFile(
    path.join(installedRoot, ".codex", "config.toml"),
    "utf8",
  );
  assert.equal(
    installedConfig.match(/^path = "skills\/karpathy-guidelines"$/gmu)?.length ?? 0,
    1,
  );
  record("installer packages the shared coding compass with one registration");

  const e2eRunner = path.join(installedRoot, "scripts", "run-live-e2e.mjs");
  const e2eExample = path.join(
    installedRoot,
    "e2e",
    "kintone-playwright-plan.example.json",
  );
  const e2eProjectSlug = "e2e-plan-fixture";
  const e2eProject = await runInitializer(installedRoot, {
    slug: e2eProjectSlug,
    type: "demo",
    route: "demo-fast-track",
  });
  assert.equal(e2eProject.code, 0, e2eProject.stderr || e2eProject.stdout);
  const e2ePlan = JSON.parse(await readFile(e2eExample, "utf8"));
  e2ePlan.projectSlug = e2eProjectSlug;
  const e2ePlanPath = path.join(sandbox, "e2e-plan.json");
  await writeFile(e2ePlanPath, JSON.stringify(e2ePlan), "utf8");
  const e2ePreflight = await run(
    process.execPath,
    [e2eRunner, "--plan", e2ePlanPath, "--dry-run"],
    { cwd: installedRoot },
  );
  assert.equal(e2ePreflight.code, 0, e2ePreflight.stderr);
  const preflight = JSON.parse(e2ePreflight.stdout);
  assert.equal(preflight.status, "PLAN_VALIDATION_PASS");
  assert.equal(preflight.execution, "NOT_RUN");
  assert.equal(preflight.writesPerformed, false);
  assert.equal(preflight.tenantContacted, false);
  const e2eRunRoot = path.join(
    installedRoot,
    "projects",
    e2eProjectSlug,
    "private",
    "e2e-runs",
  );
  assert.equal(await exists(e2eRunRoot), false);
  const e2eWithoutConfirmation = await run(
    process.execPath,
    [e2eRunner, "--plan", e2ePlanPath, "--confirm-live"],
    { cwd: installedRoot },
  );
  assert.notEqual(e2eWithoutConfirmation.code, 0);
  assert.match(e2eWithoutConfirmation.stderr, /Live E2E execution is disabled/u);
  assert.equal(await exists(e2eRunRoot), false);
  const productionPlan = structuredClone(e2ePlan);
  productionPlan.environment = "production";
  const productionPlanPath = path.join(sandbox, "production-e2e.json");
  await writeFile(
    productionPlanPath,
    JSON.stringify(productionPlan),
    "utf8",
  );
  const productionPreflight = await run(
    process.execPath,
    [e2eRunner, "--plan", productionPlanPath, "--dry-run"],
    { cwd: installedRoot },
  );
  assert.notEqual(productionPreflight.code, 0);
  const stringBooleanPlan = structuredClone(e2ePlan);
  stringBooleanPlan.allowSyntheticWrites = "false";
  const stringBooleanPath = path.join(sandbox, "string-boolean-e2e.json");
  await writeFile(stringBooleanPath, JSON.stringify(stringBooleanPlan), "utf8");
  const stringBooleanResult = await run(
    process.execPath,
    [e2eRunner, "--plan", stringBooleanPath, "--dry-run"],
    { cwd: installedRoot },
  );
  assert.notEqual(stringBooleanResult.code, 0);
  assert.match(stringBooleanResult.stderr, /allowSyntheticWrites must be a JSON boolean/u);
  record("live E2E preflight is offline, validates canonical projects and strict booleans, and live execution fails closed");

  const router = await readFile(
    path.join(installedRoot, "skills", "ke-router", "SKILL.md"),
    "utf8",
  );
  const entryRouting = await readFile(
    path.join(
      installedRoot,
      "skills",
      "ke-router",
      "references",
      "entry-routing.md",
    ),
    "utf8",
  );
  for (const [, , , label] of routeCases) {
    assert(router.includes(label), `Router menu missing: ${label}`);
    assert(entryRouting.includes(label), `Routing table missing: ${label}`);
  }
  record("router and routing table expose the same eight entry routes");

  for (const [id, type, route, label, track] of routeCases) {
    const slug = `route-${id}`;
    const result = await runInitializer(installedRoot, { slug, type, route });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const project = await readProject(installedRoot, slug);
    assert(project.includes(`| Entry route | ${label} |`));
    assert(project.includes(`| Delivery track | ${track} |`));
    assert(!/\{\{[A-Z_]+\}\}/u.test(project));
    const teamNotes = await readFile(
      path.join(installedRoot, "projects", slug, "TEAM-NOTES.md"),
      "utf8",
    );
    assert(teamNotes.includes(`# Test ${slug} — Team Notes`));
    const directories = (
      await readdir(path.join(installedRoot, "projects", slug), {
        withFileTypes: true,
      })
    )
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(directories, expectedDirectories);
  }
  record("all eight entry routes create coherent isolated workspaces");

  for (const [slug, type, label, track] of defaultCases) {
    const result = await runInitializer(installedRoot, { slug, type });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const project = await readProject(installedRoot, slug);
    assert(project.includes(`| Entry route | ${label} |`));
    assert(project.includes(`| Delivery track | ${track} |`));
  }
  record("all four project types select safe default routes");

  const activeResult = await runProject(installedRoot, ["current"]);
  assert.equal(activeResult.code, 0, activeResult.stderr);
  assert.equal(JSON.parse(activeResult.stdout).projectSlug, "default-assessment");
  const state = JSON.parse(
    await readFile(
      path.join(
        installedRoot,
        "projects",
        "route-discovery",
        ".ke-project.json",
      ),
      "utf8",
    ),
  );
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.entryRoute, "discovery-intake");
  record("initializer creates machine state and selects the active project");

  const useResult = await runProject(installedRoot, ["use", "route-discovery"]);
  assert.equal(useResult.code, 0, useResult.stderr);
  const validateResult = await runProject(installedRoot, ["validate"]);
  assert.equal(validateResult.code, 0, validateResult.stderr);
  const transitionResult = await runProject(installedRoot, [
    "transition",
    "--project",
    "route-discovery",
    "demo-fast-track",
    "--type",
    "demo",
    "--owner",
    "Teo",
    "--next-owner",
    "LauDe",
  ]);
  assert.equal(transitionResult.code, 0, transitionResult.stderr);
  const transitioned = JSON.parse(
    (
      await runProject(installedRoot, ["show", "route-discovery"])
    ).stdout,
  );
  assert.equal(transitioned.projectType, "demo");
  assert.equal(transitioned.entryRoute, "demo-fast-track");
  assert.equal(transitioned.activeOwner, "Teo");
  assert.equal(transitioned.nextOwner, "LauDe");
  assert(transitioned.revision >= 2);
  assert(
    (await readProject(installedRoot, "route-discovery")).includes(
      "| Entry route | Demo / PoC Fast Track |",
    ),
  );
  record("state transition atomically synchronizes JSON and PROJECT.md");

  const stateBeforeInvalidTransition = await readFile(
    path.join(
      installedRoot,
      "projects",
      "route-discovery",
      ".ke-project.json",
    ),
    "utf8",
  );
  const invalidTransition = await runProject(installedRoot, [
    "transition",
    "--project",
    "route-discovery",
    "project-delivery",
    "--type",
    "demo",
  ]);
  assert.notEqual(invalidTransition.code, 0);
  assert.equal(
    await readFile(
      path.join(
        installedRoot,
        "projects",
        "route-discovery",
        ".ke-project.json",
      ),
      "utf8",
    ),
    stateBeforeInvalidTransition,
  );
  record("invalid transition fails without a partial state write");

  const noteInputs = [];
  for (let index = 0; index < 5; index += 1) {
    const input = path.join(sandbox, `note-${index}.json`);
    await writeFile(
      input,
      JSON.stringify({
        author: "Automated regression",
        phase: "Demo",
        type: "Test Finding",
        priority: "Low",
        context: `Concurrent note ${index}`,
        item: "Verify unique note allocation.",
      }),
      "utf8",
    );
    noteInputs.push(input);
  }
  const noteResults = await Promise.all(
    noteInputs.map((input) =>
      runProject(installedRoot, [
        "note",
        "add",
        "--project",
        "route-discovery",
        "--from",
        input,
      ]),
    ),
  );
  assert(noteResults.every((result) => result.code === 0));
  const notesAfter = await readFile(
    path.join(installedRoot, "projects", "route-discovery", "TEAM-NOTES.md"),
    "utf8",
  );
  const generatedNoteIds = [
    ...notesAfter.matchAll(/## (NOTE-\d{4}-\d{3})/gu),
  ].map((match) => match[1]);
  assert.equal(new Set(generatedNoteIds).size, generatedNoteIds.length);
  assert(generatedNoteIds.length >= 5);
  record("project lock serializes concurrent note writers without lost updates");

  const collisionSlug = "placeholder-collision";
  const collisionResult = await runInitializer(installedRoot, {
    slug: collisionSlug,
    type: "analysis",
    route: "discovery-intake",
    name: "ACME | Discovery\nTeam",
    objective: "Keep literal {{ENTRY_ROUTE}} and A | B\nSecond line",
  });
  assert.equal(
    collisionResult.code,
    0,
    collisionResult.stderr || collisionResult.stdout,
  );
  const collisionProject = await readProject(installedRoot, collisionSlug);
  assert(collisionProject.includes("ACME \\| Discovery Team"));
  assert(collisionProject.includes("Keep literal {{ENTRY_ROUTE}}"));
  assert(collisionProject.includes("A \\| B Second line"));
  record("template replacement is single-pass and Markdown-safe");

  const legacyRoot = path.join(installedRoot, "projects", "legacy-customer");
  await mkdir(legacyRoot);
  const legacyProject = [
    "# Legacy Customer",
    "",
    "| Property | Value |",
    "| --- | --- |",
    "| Loại | Demo / PoC |",
    "| Tên hiển thị | Legacy Customer |",
    "| Mục tiêu | Validate migration |",
    "",
  ].join("\n");
  await writeFile(path.join(legacyRoot, "PROJECT.md"), legacyProject, "utf8");
  const oldStatePath = path.join(
    installedRoot,
    "projects",
    "route-context",
    ".ke-project.json",
  );
  const oldState = JSON.parse(await readFile(oldStatePath, "utf8"));
  oldState.schemaVersion = 1;
  await writeFile(oldStatePath, `${JSON.stringify(oldState, null, 2)}\n`, "utf8");
  const migrationScript = path.join(
    installedRoot,
    "scripts",
    "migrate-projects.mjs",
  );
  const migrationDryRun = await run(
    process.execPath,
    [migrationScript, "--root", installedRoot, "--dry-run"],
    { cwd: installedRoot },
  );
  assert.equal(migrationDryRun.code, 0, migrationDryRun.stderr);
  assert.equal(await readProject(installedRoot, "legacy-customer"), legacyProject);
  assert(!(await exists(path.join(legacyRoot, ".ke-project.json"))));
  const migration = await run(
    process.execPath,
    [migrationScript, "--root", installedRoot],
    { cwd: installedRoot },
  );
  assert.equal(migration.code, 0, migration.stderr || migration.stdout);
  const migratedState = JSON.parse(
    await readFile(path.join(legacyRoot, ".ke-project.json"), "utf8"),
  );
  assert.equal(migratedState.projectType, "demo");
  assert.equal(
    JSON.parse(await readFile(oldStatePath, "utf8")).schemaVersion,
    2,
  );
  assert(await exists(path.join(legacyRoot, "TEAM-NOTES.md")));
  assert(await exists(path.join(legacyRoot, "private")));
  assert.equal(
    (await runProject(installedRoot, ["validate", "--project", "legacy-customer"]))
      .code,
    0,
  );
  const secondMigration = await run(
    process.execPath,
    [migrationScript, "--root", installedRoot],
    { cwd: installedRoot },
  );
  assert.equal(secondMigration.code, 0, secondMigration.stderr);
  assert(
    JSON.parse(secondMigration.stdout).results.some(
      (item) => item.slug === "legacy-customer" && item.status === "current",
    ),
  );
  record("legacy migration is dry-run safe, backed up, valid, and idempotent");

  const isolatedA = path.join(
    installedRoot,
    "projects",
    "route-discovery",
    "TEAM-NOTES.md",
  );
  await appendFile(isolatedA, "\nPRIVATE-MARKER-A\n", "utf8");
  const isolatedB = await readFile(
    path.join(
      installedRoot,
      "projects",
      "route-context",
      "TEAM-NOTES.md",
    ),
    "utf8",
  );
  assert(!isolatedB.includes("PRIVATE-MARKER-A"));
  record("project context remains isolated");

  const duplicateBefore = await readProject(installedRoot, "route-discovery");
  const duplicateResult = await runInitializer(installedRoot, {
    slug: "route-discovery",
    type: "analysis",
    route: "discovery-intake",
  });
  assert.notEqual(duplicateResult.code, 0);
  assert.match(
    `${duplicateResult.stdout}\n${duplicateResult.stderr}`,
    /already exists/u,
  );
  assert.equal(
    await readProject(installedRoot, "route-discovery"),
    duplicateBefore,
  );
  record("duplicate workspace protection preserves existing content");

  const invalidSlugResult = await runInitializer(installedRoot, {
    slug: "Bad Slug",
    type: "analysis",
    route: "discovery-intake",
  });
  assert.notEqual(invalidSlugResult.code, 0);
  assert(!(await exists(path.join(installedRoot, "projects", "Bad Slug"))));
  record("invalid project slugs are rejected without residue");

  const incompatibleResult = await runInitializer(installedRoot, {
    slug: "invalid-demo-delivery",
    type: "demo",
    route: "project-delivery",
  });
  assert.notEqual(incompatibleResult.code, 0);
  assert.match(
    `${incompatibleResult.stdout}\n${incompatibleResult.stderr}`,
    /incompatible with ProjectType/u,
  );
  assert(
    !(await exists(
      path.join(installedRoot, "projects", "invalid-demo-delivery"),
    )),
  );
  record("incompatible entry-route/project-type pairs are rejected");

  const preferencesBefore = await readFile(
    path.join(installedRoot, ".codex", "ke-preferences.toml"),
    "utf8",
  );
  const reinstallResult = await run(process.execPath, [
    installer,
    "install",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
  ]);
  assert.equal(
    reinstallResult.code,
    0,
    reinstallResult.stderr || reinstallResult.stdout,
  );
  assert.equal(
    await readFile(
      path.join(installedRoot, ".codex", "ke-preferences.toml"),
      "utf8",
    ),
    preferencesBefore,
  );
  record("safe reinstall preserves existing language preferences");

  const upgradeDryRun = await run(process.execPath, [
    installer,
    "upgrade",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
    "--dry-run",
  ]);
  assert.equal(upgradeDryRun.code, 0, upgradeDryRun.stderr);
  assert.equal(JSON.parse(upgradeDryRun.stdout.slice(upgradeDryRun.stdout.indexOf("{"))).action, "upgrade");
  const upgradeResult = await run(process.execPath, [
    installer,
    "upgrade",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
  ]);
  assert.equal(upgradeResult.code, 0, upgradeResult.stderr || upgradeResult.stdout);
  const upgradedManifest = JSON.parse(
    await readFile(
      path.join(installedRoot, ".codex", "ke-kit-manifest.json"),
      "utf8",
    ),
  );
  assert.equal(upgradedManifest.schemaVersion, 2);
  assert(upgradedManifest.fileHashes["KE-HELP.md"]);
  assert(upgradedManifest.backupRoot);
  assert(await exists(path.join(installedRoot, upgradedManifest.backupRoot)));
  record("upgrade dry-run, backup, manifest hashing, and migration succeed");

  const helpFile = path.join(installedRoot, "KE-HELP.md");
  await writeFile(helpFile, "LOCAL USER CONTENT\n", "utf8");
  const conflictResult = await run(process.execPath, [
    installer,
    "upgrade",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
  ]);
  assert.notEqual(conflictResult.code, 0);
  assert.match(conflictResult.stderr, /stopped to protect existing files/u);
  assert.equal(await readFile(helpFile, "utf8"), "LOCAL USER CONTENT\n");
  record("upgrade conflict protection refuses silent overwrite");

  const forceResult = await run(process.execPath, [
    installer,
    "upgrade",
    "--directory",
    installedRoot,
    "--yes",
    "--skip-deps",
    "--force",
  ]);
  assert.equal(forceResult.code, 0, forceResult.stderr || forceResult.stdout);
  assert.notEqual(await readFile(helpFile, "utf8"), "LOCAL USER CONTENT\n");
  record("explicit force upgrades a conflicting managed installation");

  console.log(`\nKE flow test passed (${checks.length} checks).`);
} finally {
  const cleanupTarget = await realpath(sandbox).catch(() => sandbox);
  if (
    cleanupTarget === resolvedTempParent ||
    !cleanupTarget.startsWith(`${resolvedTempParent}${path.sep}`)
  ) {
    throw new Error(`Refusing unsafe cleanup: ${cleanupTarget}`);
  }
  await rm(cleanupTarget, { recursive: true, force: true });
}
