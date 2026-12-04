import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const limitIndex = args.indexOf("--limit");
const limit = limitIndex >= 0 ? Number(args[limitIndex + 1]) : Infinity;
const caseIndex = args.indexOf("--case");
const selectedIds =
  caseIndex >= 0 ? new Set(args[caseIndex + 1].split(",").map((id) => id.trim())) : null;
if (args.includes("--help") || args.includes("-h")) {
  console.log(
    [
      "Usage: node scripts/eval-agent-live.mjs --confirm-live [--host codex|claude] [--model id] [--limit N] [--case id,id]",
      "  --host          Agent host to evaluate (default: codex).",
      "                  codex:  codex exec (read-only sandbox, output schema)",
      "                  claude: claude -p --output-format json --permission-mode plan",
      "  --model         Optional model id forwarded to the host (codex: -m, claude: --model).",
      "  --confirm-live  Required; live runs call the host agent and may cost money.",
    ].join("\n"),
  );
  process.exit(0);
}
const hostIndex = args.indexOf("--host");
const host = hostIndex >= 0 ? args[hostIndex + 1] : "codex";
if (!["codex", "claude"].includes(host)) {
  throw new Error(`Unknown --host "${host}"; expected codex or claude.`);
}
const modelIndex = args.indexOf("--model");
const model = modelIndex >= 0 ? args[modelIndex + 1] : undefined;
if (modelIndex >= 0 && !/^[A-Za-z0-9._:-]+$/u.test(model ?? "")) {
  throw new Error('Invalid --model id; use only letters, digits, ".", "_", ":" and "-".');
}
if (!args.includes("--confirm-live")) {
  throw new Error(`Live ${host} eval requires --confirm-live.`);
}
const routerSchema = JSON.parse(
  await readFile(path.join(root, "evals", "router-result.schema.json"), "utf8"),
);
const cases = JSON.parse(await readFile(path.join(root, "evals", "router-cases.json")));
const selected = cases
  .filter((item) => !selectedIds || selectedIds.has(item.id))
  .slice(0, limit);
if (!selected.length) throw new Error("No live eval cases matched the selection.");
await mkdir(path.join(root, ".tmp"), { recursive: true });
const runRoot = await mkdtemp(path.join(root, ".tmp", "agent-eval-"));

function spawnHost(executable, hostArgs, prompt) {
  return new Promise((resolve, reject) => {
    const command = process.platform === "win32" ? process.env.ComSpec : executable;
    const commandArgs =
      process.platform === "win32" ? ["/d", "/s", "/c", executable, ...hostArgs] : hostArgs;
    const child = spawn(command, commandArgs, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin.end(prompt);
    child.on("exit", (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(`${executable} failed (${code}): ${stderr || stdout}`)),
    );
  });
}

// Extract the first balanced JSON object that parses and has the schema's required keys.
function extractRoutingJson(text) {
  const required = routerSchema.required;
  for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
      } else if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}" && --depth === 0) {
        try {
          const value = JSON.parse(text.slice(start, index + 1));
          if (value && required.every((key) => key in value)) return value;
        } catch {}
        break;
      }
    }
  }
  throw new Error("No routing JSON matching the schema found in the claude result.");
}

async function runClaude(prompt) {
  const stdout = await spawnHost(
    "claude",
    ["-p", "--output-format", "json", "--permission-mode", "plan", ...(model ? ["--model", model] : [])],
    prompt,
  );
  const envelope = JSON.parse(stdout);
  if (envelope.is_error) throw new Error(`claude reported an error: ${envelope.result}`);
  return extractRoutingJson(String(envelope.result ?? ""));
}

function runCodex(prompt, output) {
  const baseArgs = [
    "exec",
    ...(model ? ["-m", model] : []),
    "--ephemeral",
    "--sandbox",
    "read-only",
    "--output-schema",
    path.join(root, "evals", "router-result.schema.json"),
    "-o",
    output,
    "-",
  ];
  return new Promise((resolve, reject) => {
    const command = process.platform === "win32" ? process.env.ComSpec : "codex";
    const commandArgs =
      process.platform === "win32"
        ? ["/d", "/s", "/c", "codex", ...baseArgs]
        : baseArgs;
    const child = spawn(command, commandArgs, {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.stdin.end(prompt);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`codex exec failed (${code}): ${stderr}`)),
    );
  });
}

const results = [];
try {
  for (const item of selected) {
    const output = path.join(runRoot, `${item.id}.json`);
    const prompt = [
      "This is an automated, read-only KE Router simulation.",
      "Apply the repository's routing rules to the simulated first user message below.",
      "The wrapper is not an Expert Consultation request; classify only the simulated message.",
      "Do not call tools, inspect project files, create a workspace, or perform the requested work.",
      host === "claude"
        ? `Reply with only one JSON object (no prose, no code fence) matching this JSON Schema:\n${JSON.stringify(routerSchema)}`
        : "Return only the structured routing decision required by the output schema.",
      `SIMULATED FIRST USER MESSAGE:\n${item.prompt}`,
    ].join("\n\n");
    try {
      let actual;
      if (host === "claude") {
        actual = await runClaude(prompt);
      } else {
        await runCodex(prompt, output);
        actual = JSON.parse(await readFile(output, "utf8"));
      }
      const comparedFields = [
        "entryRoute",
        "projectType",
        "firstRole",
        "workspaceAction",
      ];
      if (typeof item.needsClarification === "boolean") {
        comparedFields.push("needsClarification");
      }
      const mismatches = comparedFields.filter((field) => actual[field] !== item[field]);
      const status = mismatches.length ? "FAIL" : "PASS";
      results.push({
        id: item.id,
        status,
        expected: {
          entryRoute: item.entryRoute,
          projectType: item.projectType,
          firstRole: item.firstRole,
          workspaceAction: item.workspaceAction,
          ...(typeof item.needsClarification === "boolean"
            ? { needsClarification: item.needsClarification }
            : {}),
        },
        actual,
        mismatches,
      });
      console.log(`${status.padEnd(5)} ${item.id}`);
    } catch (error) {
      results.push({ id: item.id, status: "ERROR", error: error.message });
      console.log(`ERROR ${item.id}`);
    }
  }
  const reportRoot = path.join(root, ".codex", "ke-eval-results");
  await mkdir(reportRoot, { recursive: true });
  const reportPath = path.join(
    reportRoot,
    `${new Date().toISOString().replace(/[:.]/gu, "-")}.json`,
  );
  const passed = results.filter((item) => item.status === "PASS").length;
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        host,
        generatedAt: new Date().toISOString(),
        passed,
        total: selected.length,
        results,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  console.log(`Live agent eval: ${passed}/${selected.length} passed.`);
  console.log(`Report: ${reportPath}`);
  if (passed !== selected.length) process.exitCode = 1;
} finally {
  await rm(runRoot, { recursive: true, force: true });
}
