import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSecureTls,
  loadEffectiveConfig,
  reportConfigConflicts,
} from "./lib/kintone-rest.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kitRoot = path.resolve(packageRoot, "..", "..");
const startErrorFile = path.join(kitRoot, ".tmp", "ke-mcp-start-error.txt");

// Claude Code only shows CONNECTION_CLOSED for a server that exits at startup.
// Leave the (secret-free) reason where `node scripts/ke-readiness.mjs` can print it.
function recordStartupRefusal(message) {
  try {
    mkdirSync(path.dirname(startErrorFile), { recursive: true });
    writeFileSync(startErrorFile, `${new Date().toISOString()}
${message}
`, "utf8");
  } catch {
    // Best effort only; the stderr message above still applies.
  }
}

const config = await loadEffectiveConfig({
  envFilePath: path.join(packageRoot, ".env"),
});
reportConfigConflicts(config);
let refused = false;
try {
  assertSecureTls(config.values);
  rmSync(startErrorFile, { force: true });
} catch (error) {
  const fromProcess = String(process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? "").trim() === "0";
  const message =
    `${error.message} Source: ${fromProcess ? "inherited process environment (launching host app, user or machine variable)" : ".env file"}. ` +
    "Run `node scripts/ke-readiness.mjs` for the fix.";
  console.error(message);
  recordStartupRefusal(message);
  process.exitCode = 1;
  refused = true;
}

if (!refused) {
  const serverPath = path.join(
    packageRoot,
    "node_modules",
    "@kintone",
    "mcp-server",
    "dist",
    "index.js",
  );
  const child = spawn(process.execPath, [serverPath], {
    cwd: packageRoot,
    env: config.values,
    stdio: "inherit",
  });

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (error) => {
    const message = `Unable to start the Kintone MCP server: ${error.message}`;
    console.error(message);
    recordStartupRefusal(message);
    process.exitCode = 1;
  });
  child.on("close", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
}
