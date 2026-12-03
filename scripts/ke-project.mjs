#!/usr/bin/env node

import { cp, lstat, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import {
  ROUTES,
  bootstrapState,
  getActiveProject,
  listProjects,
  loadState,
  projectFilePath,
  setActiveProject,
  updateProjectState,
  validateProject,
} from "./lib/project-state.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const args = process.argv.slice(2);
const command = args.shift();

function option(name, fallback) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`);
  return value;
}

function positional(index = 0) {
  return args.filter((value, position) => {
    if (position > 0 && args[position - 1].startsWith("--")) return false;
    return !value.startsWith("--");
  })[index];
}

function requiredProject() {
  const slug = option("--project");
  if (!slug) throw new Error("--project is required for project mutations");
  return slug;
}

function expectedRevisionOption() {
  const value = option("--expected-revision");
  if (value === undefined) return undefined;
  if (!/^\d+$/u.test(value)) throw new Error("--expected-revision must be a non-negative integer");
  return Number(value);
}

function requiredString(note, name) {
  if (typeof note?.[name] !== "string" || !note[name].trim()) {
    throw new Error(`Note field ${name} must be a non-empty string`);
  }
  return note[name].trim();
}

function optionalString(note, name, fallback) {
  if (note?.[name] === undefined) return fallback;
  if (typeof note[name] !== "string") throw new Error(`Note field ${name} must be a string`);
  return note[name];
}

function normalizeNoteText(value) {
  return value.replace(/\r\n|\r/gu, "\n");
}

function safeNoteText(value) {
  return normalizeNoteText(value)
    .split("\n")
    .map((line) => (/^#{1,6}\s/u.test(line) ? `\\${line}` : line))
    .join("\n");
}

function singleLine(value, name) {
  if (/[\r\n]/u.test(value)) throw new Error(`Note field ${name} must be a single line`);
  return value;
}

function addOpenNote(markdown, block) {
  const closedIndex = markdown.search(/^## Closed items\s*$/mu);
  const boundary = closedIndex < 0 ? markdown.length : closedIndex;
  const openItems = markdown.slice(0, boundary).replace(/(^|\n)No open notes\.\s*(?=\n|$)/u, "$1");
  const remainder = markdown.slice(boundary);
  return `${openItems.trimEnd()}\n\n${block.trim()}\n${remainder ? `\n${remainder.trimStart()}` : ""}`;
}

function noteIds(markdown) {
  return [...markdown.matchAll(/^## NOTE-(\d{4})-(\d+)\s*$/gmu)];
}

async function archivedNoteMarkdown(slug) {
  const historyPath = await projectFilePath(repositoryRoot, slug, "history");
  const files = await readdir(historyPath, { withFileTypes: true });
  const markdown = [];
  for (const entry of files) {
    if (!entry.name.startsWith("TEAM-NOTES-")) continue;
    if (entry.isSymbolicLink()) throw new Error(`Unsafe archived notes link: ${entry.name}`);
    if (!entry.isFile()) continue;
    const notesPath = await projectFilePath(repositoryRoot, slug, "history", entry.name);
    markdown.push(await readFile(notesPath, "utf8"));
  }
  return markdown.join("\n");
}

function appendNoteResponse(markdown, id, { author, response, status }) {
  if (!/^NOTE-\d{4}-\d{3,}$/u.test(id)) throw new Error(`Invalid note ID: ${id}`);
  const header = `## ${id}`;
  const start = markdown.indexOf(`${header}\n`);
  if (start < 0) throw new Error(`Active note not found: ${id}`);
  const afterHeader = start + header.length;
  const following = markdown.slice(afterHeader).search(/^## (?:NOTE-\d{4}-\d+|Closed items)\s*$/mu);
  const end = following < 0 ? markdown.length : afterHeader + following;
  let block = markdown.slice(start, end);
  const statusPattern = /^- Status: (.+)$/mu;
  const currentStatus = block.match(statusPattern)?.[1];
  if (!currentStatus) throw new Error(`${id}: note has no status field`);
  if (["Confirmed", "Closed", "Rejected", "Deferred"].includes(currentStatus)) {
    throw new Error(`${id}: note is already resolved (${currentStatus})`);
  }
  if (status) block = block.replace(statusPattern, `- Status: ${status}`);
  const responseHeading = /^### Response \/ Resolution\s*$/mu;
  const responseMatch = responseHeading.exec(block);
  if (!responseMatch) throw new Error(`${id}: missing response section`);
  const responseStart = responseMatch.index + responseMatch[0].length;
  const nextHeading = block.slice(responseStart).search(/^### /mu);
  const responseEnd = nextHeading < 0 ? block.length : responseStart + nextHeading;
  const currentResponse = block.slice(responseStart, responseEnd).trim();
  const stamp = new Date().toISOString();
  const responseBlock = `\n\n- [${stamp}] ${author}:\n\n${normalizeNoteText(response).split("\n").map((line) => `  ${line}`).join("\n")}\n\n`;
  const nextResponse = currentResponse === "Pending."
    ? responseBlock.trimEnd()
    : `${currentResponse}${responseBlock}`.trimEnd();
  block = `${block.slice(0, responseStart)}\n\n${nextResponse}\n\n${block.slice(responseEnd).trimStart()}`;
  return `${markdown.slice(0, start)}${block}${markdown.slice(end)}`;
}

async function addNote(slug, note, expectedRevision) {
  const required = Object.fromEntries(
    ["author", "phase", "type", "priority", "context", "item"].map((key) => [key, requiredString(note, key)]),
  );
  for (const key of ["author", "phase", "type", "priority"]) singleLine(required[key], key);
  const metadata = Object.fromEntries(
    ["targetRole", "relatedSources", "relatedArtifacts", "dueDate"].map((key) =>
      [key, singleLine(optionalString(note, key, "N/A"), key)],
    ),
  );
  if (!["Finding", "Question", "Conflict", "Assumption", "Risk", "Proposal", "Decision Request", "Handoff", "Test Finding", "Blocker"].includes(required.type)) {
    throw new Error(`Invalid note type: ${required.type}`);
  }
  if (!["Critical", "High", "Medium", "Low"].includes(required.priority)) {
    throw new Error(`Invalid note priority: ${required.priority}`);
  }
  let id;
  await updateProjectState(repositoryRoot, slug, async (state) => {
    const notesPath = await projectFilePath(repositoryRoot, slug, "TEAM-NOTES.md");
    let markdown = await readFile(notesPath, "utf8");
    const archived = await archivedNoteMarkdown(slug);
    const year = String(new Date().getFullYear());
    const allIds = [...noteIds(markdown), ...noteIds(archived)];
    const scannedNext = Math.max(
      1,
      ...allIds.filter((match) => match[1] === year).map((match) => Number(match[2]) + 1),
    );
    state.noteSequences ??= {};
    const sequence = Math.max(scannedNext, Number(state.noteSequences[year] ?? 1));
    id = `NOTE-${year}-${String(sequence).padStart(3, "0")}`;
    state.noteSequences[year] = sequence + 1;
    const stamp = new Date().toISOString();
    const block = `## ${id}\n\n- Date: ${stamp}\n- Author: ${required.author}\n- Phase: ${required.phase}\n- Type: ${required.type}\n- Priority: ${required.priority}\n- Target role: ${metadata.targetRole}\n- Status: Open\n- Related sources: ${metadata.relatedSources}\n- Related artifacts: ${metadata.relatedArtifacts}\n- Decision required by: ${metadata.dueDate}\n\n### Context\n\n${safeNoteText(required.context)}\n\n### Finding / Question\n\n${safeNoteText(required.item)}\n\n### Impact\n\n${safeNoteText(optionalString(note, "impact", "Not stated."))}\n\n### Response / Resolution\n\nPending.\n\n### Next action\n\n${safeNoteText(optionalString(note, "nextAction", "Pending owner."))}`;
    markdown = addOpenNote(markdown, block);
    return { state, teamNotesMarkdown: markdown };
  }, { expectedRevision });
  console.log(id);
}

async function updateNote(slug, id, input, resolve, expectedRevision) {
  const author = singleLine(requiredString(input, "author"), "author");
  const response = requiredString(input, resolve ? "resolution" : "response");
  const status = resolve ? requiredString(input, "status") : optionalString(input, "status", undefined);
  if (resolve && !["Answered", "Confirmed", "Closed", "Rejected", "Deferred"].includes(status)) {
    throw new Error(`Invalid resolution status: ${status}`);
  }
  if (!resolve && status !== undefined && !["In Review", "Answered"].includes(status)) {
    throw new Error(`Invalid response status: ${status}`);
  }
  await updateProjectState(repositoryRoot, slug, async (state) => {
    const notesPath = await projectFilePath(repositoryRoot, slug, "TEAM-NOTES.md");
    const markdown = await readFile(notesPath, "utf8");
    const nextMarkdown = appendNoteResponse(markdown, id, { author, response, status });
    return { state, teamNotesMarkdown: nextMarkdown };
  }, { expectedRevision });
}

const USAGE = `Usage: ke-project <command> [options]

Commands:
  create --project <slug> [--name <display name>] [--type analysis|demo|customer|assessment]
         [--route <entry-route>] [--objective <text>]
                          create projects/<slug> from projects/_template (same result as
                          scripts/init-customer-project.ps1), bootstrap state, make it active
  list                    list projects (* = active)
  use --project <slug>    set the active project
  current [--project <slug>]       print machine state as JSON
  show <slug>             print machine state of a project as JSON
  validate [--project <slug>|--all]
  bootstrap --project <slug> --type <t> --route <r> --display-name <n> --objective <o> [--force]
  transition <route> --project <slug> [--type t] [--phase p] [--gate g]
         [--gate-status pending|satisfied --evidence <e> --approver <a>] [--owner o]
         [--last-handoff h] [--next-action a] [--next-owner o] [--expected-revision n]
  note add|respond|resolve [<NOTE-ID>] --project <slug> --from <json-file> [--expected-revision n]
  help                    show this text

Entry routes: ${Object.keys(ROUTES).join(", ")}`;

const TYPE_LABELS = {
  analysis: "Analysis / Advisory",
  demo: "Demo / PoC",
  customer: "Customer implementation",
  assessment: "Existing solution assessment",
};
const TRACK_LABELS = { analysis: "Analysis", demo: "Demo / PoC", customer: "Real Project", assessment: "Assessment" };
const DEFAULT_ROUTE = { analysis: "discovery-intake", demo: "demo-fast-track", assessment: "existing-solution", customer: "project-delivery" };
const ROUTE_LABELS = {
  "discovery-intake": "Discovery Intake",
  "customer-context": "Customer Context",
  "current-state": "Current-State Assessment / As-Is Analysis",
  "future-state": "Future-State Design / To-Be Analysis",
  "demo-fast-track": "Demo / PoC Fast Track",
  "project-delivery": "Project Delivery",
  "existing-solution": "Existing Solution Assessment",
  "expert-consultation": "Expert Consultation / Expert Panel",
};
const PHASE_LABELS = {
  "discovery-intake": "Discovery Intake",
  "customer-context": "Customer Context readiness",
  "current-state": "Current-State readiness",
  "future-state": "Future-State readiness",
  "demo-fast-track": "Demo / PoC Fast Track readiness",
  "project-delivery": "Project Delivery readiness",
  "existing-solution": "Existing Solution Assessment",
  "expert-consultation": "Expert Consultation",
};
const ALLOWED_TYPES_BY_ROUTE = {
  "discovery-intake": ["analysis", "customer"],
  "customer-context": ["analysis", "customer"],
  "current-state": ["analysis", "customer", "assessment"],
  "future-state": ["analysis", "customer"],
  "demo-fast-track": ["demo"],
  "project-delivery": ["customer"],
  "existing-solution": ["assessment"],
  "expert-consultation": ["analysis"],
};

async function assertNoLinks(root) {
  const info = await lstat(root);
  if (info.isSymbolicLink()) throw new Error(`Refusing a symlink or junction inside the project template: ${root}`);
  if (!info.isDirectory()) return;
  for (const entry of await readdir(root)) await assertNoLinks(path.join(root, entry));
}

async function createProject() {
  const slug = requiredProject();
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(slug)) {
    throw new Error("--project must be a lowercase hyphenated slug (a-z, 0-9, -; max 63 characters)");
  }
  const projectType = option("--type", "customer");
  if (!TYPE_LABELS[projectType]) throw new Error(`--type must be one of: ${Object.keys(TYPE_LABELS).join(", ")}`);
  const entryRoute = option("--route", DEFAULT_ROUTE[projectType]);
  if (!ROUTE_LABELS[entryRoute]) throw new Error(`--route must be one of: ${Object.keys(ROUTE_LABELS).join(", ")}`);
  if (!ALLOWED_TYPES_BY_ROUTE[entryRoute].includes(projectType)) {
    throw new Error(`EntryRoute '${entryRoute}' is incompatible with ProjectType '${projectType}'. Allowed type(s): ${ALLOWED_TYPES_BY_ROUTE[entryRoute].join(", ")}.`);
  }
  const oneLine = (value) => value.trim().replace(/[\r\n]/gu, " ");
  const displayName = oneLine(option("--name", option("--display-name", slug)));
  const objective = oneLine(option("--objective", "Not specified"));
  if (!displayName || !objective) throw new Error("--name and --objective must not be empty");
  const projectsRoot = path.join(repositoryRoot, "projects");
  const templatePath = path.join(projectsRoot, "_template");
  const targetPath = path.join(projectsRoot, slug);
  for (const checked of [repositoryRoot, projectsRoot, templatePath]) {
    if ((await lstat(checked).catch(() => undefined))?.isSymbolicLink()) {
      throw new Error(`Refusing project initialization through a symlink or junction: ${checked}`);
    }
  }
  if (!(await stat(templatePath).catch(() => undefined))?.isDirectory()) throw new Error(`Project template not found: ${templatePath}`);
  await assertNoLinks(templatePath);
  if (await lstat(targetPath).then(() => true, () => false)) throw new Error(`Project workspace already exists: ${targetPath}`);
  try {
    await mkdir(projectsRoot, { recursive: true });
    await cp(templatePath, targetPath, { recursive: true, errorOnExist: true, force: false });
  } catch (error) {
    throw new Error(`Template copy failed; a partial workspace may remain at ${targetPath}. Inspect it before retrying. ${error.message}`);
  }
  const md = (value) => value.replaceAll("|", "\\|");
  const replacements = {
    PROJECT_SLUG: slug,
    DISPLAY_NAME: md(displayName),
    PROJECT_TYPE: TYPE_LABELS[projectType],
    OBJECTIVE: md(objective),
    ENTRY_ROUTE: ROUTE_LABELS[entryRoute],
    DELIVERY_TRACK: TRACK_LABELS[projectType],
    CURRENT_PHASE: PHASE_LABELS[entryRoute],
    CREATED_DATE: new Date().toISOString().slice(0, 10),
  };
  const projectFile = path.join(targetPath, "PROJECT.md");
  const projectContent = (await readFile(projectFile, "utf8")).replace(/\{\{([A-Z_]+)\}\}/gu, (match, key) =>
    Object.hasOwn(replacements, key) ? replacements[key] : match);
  await writeFile(projectFile, projectContent, "utf8");
  const notesFile = path.join(targetPath, "TEAM-NOTES.md");
  await writeFile(notesFile, (await readFile(notesFile, "utf8")).replaceAll("{{DISPLAY_NAME}}", md(displayName)), "utf8");
  try {
    await bootstrapState(repositoryRoot, { slug, projectType, entryRoute, displayName, objective });
  } catch (error) {
    throw new Error(`Failed to initialize project state; partial workspace remains at ${targetPath}. Inspect it before retrying. ${error.message}`);
  }
  try {
    await setActiveProject(repositoryRoot, slug);
  } catch (error) {
    throw new Error(`Failed to activate project ${slug}; initialized workspace remains at ${targetPath}. ${error.message}`);
  }
  console.log(`Created ${projectType} project workspace: ${targetPath}`);
  console.log(`Input:  ${path.join(targetPath, "input")}`);
  console.log(`Analysis: ${path.join(targetPath, "analysis")}`);
  console.log(`Output: ${path.join(targetPath, "output")}`);
  console.log(`Team notes: ${notesFile}`);
}

async function main() {
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }
  if (command === "create") {
    await createProject();
    return;
  }
  if (command === "bootstrap") {
    const slug = requiredProject();
    await bootstrapState(repositoryRoot, {
      slug,
      projectType: option("--type"),
      entryRoute: option("--route"),
      displayName: option("--display-name"),
      objective: option("--objective"),
      force: args.includes("--force"),
    });
    console.log(`Bootstrapped project state: ${slug}`);
    return;
  }
  if (command === "list") {
    const active = await getActiveProject(repositoryRoot).catch(() => undefined);
    for (const slug of await listProjects(repositoryRoot)) {
      console.log(`${slug === active ? "*" : " "} ${slug}`);
    }
    return;
  }
  if (command === "use") {
    const slug = option("--project") ?? positional(0);
    if (!slug) throw new Error("use requires --project <slug>");
    await setActiveProject(repositoryRoot, slug);
    console.log(`Active project: ${slug}`);
    return;
  }
  if (command === "current" || command === "show") {
    const slug = option("--project") ??
      (command === "show" ? positional(0) : undefined) ??
      (await getActiveProject(repositoryRoot));
    console.log(JSON.stringify(await loadState(repositoryRoot, slug), null, 2));
    return;
  }
  if (command === "validate") {
    const all = args.includes("--all");
    const slugs = all
      ? await listProjects(repositoryRoot)
      : [option("--project") ?? positional(0) ?? (await getActiveProject(repositoryRoot))];
    const errors = (await Promise.all(slugs.map((slug) => validateProject(repositoryRoot, slug)))).flat();
    if (errors.length) throw new Error(errors.join("\n"));
    console.log(`Project validation passed (${slugs.length} project(s)).`);
    return;
  }
  if (command === "transition") {
    const routeName = positional(0);
    const route = ROUTES[routeName];
    if (!route) throw new Error(`Unknown route: ${routeName}`);
    const slug = requiredProject();
    const expectedRevision = expectedRevisionOption();
    const requestedType = option("--type");
    const requestedPhase = option("--phase");
    const requestedGate = option("--gate");
    const requestedGateStatus = option("--gate-status");
    const requestedEvidence = option("--evidence");
    const requestedApprover = option("--approver");
    if (requestedGateStatus !== undefined && !["pending", "satisfied"].includes(requestedGateStatus)) {
      throw new Error("--gate-status must be pending or satisfied");
    }
    if ((requestedEvidence !== undefined || requestedApprover !== undefined) && requestedGateStatus !== "satisfied") {
      throw new Error("--evidence and --approver may only be supplied with --gate-status satisfied");
    }
    if (requestedGateStatus === "satisfied" && (!requestedEvidence?.trim() || !requestedApprover?.trim())) {
      throw new Error("A satisfied gate requires non-empty --evidence and --approver");
    }
    await updateProjectState(repositoryRoot, slug, (state) => {
      const nextType = requestedType ?? state.projectType;
      if (!route.types.includes(nextType)) {
        throw new Error(`${routeName} is incompatible with ${nextType}`);
      }
      const routeChanged = routeName !== state.entryRoute || nextType !== state.projectType;
      const nextPhase = requestedPhase ?? (routeChanged ? route.phase : state.currentPhase);
      const nextGate = requestedGate ?? (routeChanged ? route.gate : state.currentGate);
      const gateChanged = routeChanged || nextGate !== state.currentGate;
      const gateStatus = requestedGateStatus ?? (gateChanged ? "pending" : state.gateStatus);
      Object.assign(state, {
        projectType: nextType,
        entryRoute: routeName,
        deliveryTrack: route.track,
        currentPhase: nextPhase,
        currentGate: nextGate,
        gateStatus,
        gateEvidence: gateStatus === "satisfied"
          ? requestedEvidence ?? state.gateEvidence
          : gateStatus === "pending" && (gateChanged || requestedGateStatus === "pending")
            ? null
            : state.gateEvidence,
        gateApprover: gateStatus === "satisfied"
          ? requestedApprover ?? state.gateApprover
          : gateStatus === "pending" && (gateChanged || requestedGateStatus === "pending")
            ? null
            : state.gateApprover,
        gateApprovalAuthenticated: false,
        activeOwner: option("--owner", routeChanged ? "KE Router" : state.activeOwner),
        lastHandoff: option(
          "--last-handoff",
          nextPhase === state.currentPhase ? state.lastHandoff : `${state.currentPhase} -> ${nextPhase}`,
        ),
        nextAction: option(
          "--next-action",
          routeChanged ? `Complete readiness check for ${route.label}` : state.nextAction,
        ),
        nextOwner: option("--next-owner", routeChanged ? "KE Router" : state.nextOwner),
      });
      return state;
    }, { expectedRevision });
    console.log(`Transitioned ${slug} to ${route.label}`);
    return;
  }
  if (command === "note") {
    const operation = positional(0);
    const slug = requiredProject();
    const expectedRevision = expectedRevisionOption();
    const inputPath = option("--from");
    if (!inputPath) throw new Error("note commands require --from <json-file>");
    const input = JSON.parse(await readFile(inputPath, "utf8"));
    if (operation === "add") {
      await addNote(slug, input, expectedRevision);
      return;
    }
    if (operation === "respond" || operation === "resolve") {
      const id = positional(1);
      if (!id) throw new Error(`note ${operation} requires a note ID`);
      await updateNote(slug, id, input, operation === "resolve", expectedRevision);
      console.log(`${operation === "resolve" ? "Resolved" : "Responded to"} ${id}`);
      return;
    }
  }
  throw new Error(`Unknown or incomplete command: ${command}\n${USAGE}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

