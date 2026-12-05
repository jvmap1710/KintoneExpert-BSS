import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSecureTls,
  loadEffectiveConfig,
  reportConfigConflicts,
} from "./lib/kintone-rest.mjs";
import { ProfileError, buildChildEnv, profileFingerprint } from "./lib/env-profiles.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kitRoot = path.resolve(packageRoot, "..", "..");
const startErrorFile = path.join(kitRoot, ".tmp", "ke-mcp-start-error.txt");
const sessionFileFor = (name) => path.join(kitRoot, ".tmp", `ke-mcp-session-${name}.json`);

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

let config;
let refused = false;
try {
  config = await loadEffectiveConfig({
    envFilePath: path.join(packageRoot, ".env"),
  });
} catch (error) {
  if (!(error instanceof ProfileError)) throw error;
  const message =
    "Invalid environment profile: " + error.message + " Run `node scripts/ke-readiness.mjs` for the fix.";
  console.error(message);
  recordStartupRefusal(message);
  process.exitCode = 1;
  refused = true;
}

if (!refused) {
  reportConfigConflicts(config);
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
  // Profiles mode: allowlisted env holding the active profile only. Legacy mode is unchanged.
  // --profile NAME is required in profiles mode (loadEffectiveConfig refused to start without it).
  const state = config.profileState;
  const childEnv = buildChildEnv(config.rawValues, process.env, state.selected);
  if (state.mode === "profiles") {
    const active = state.profiles[state.selected];
    try {
      mkdirSync(path.dirname(sessionFileFor(active.name)), { recursive: true });
      writeFileSync(
        sessionFileFor(active.name),
        JSON.stringify(
          {
            profile: active.name,
            role: active.role,
            origin: active.origin,
            fingerprint: profileFingerprint(active),
            startedAt: new Date().toISOString(),
            pid: process.pid,
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
    } catch {
      // Best effort; the session record contains no secrets.
    }
  }
  const child = spawn(process.execPath, [serverPath], {
    cwd: packageRoot,
    env: childEnv,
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
