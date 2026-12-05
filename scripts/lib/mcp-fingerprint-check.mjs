import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const FINGERPRINT_FILE = path.join("platform", "mcp-fingerprints.json");
const BLOCK_MESSAGE = "MCP changed since the Kit release, review before use";

export function canonicalJson(value) {
  if (value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashTool(tool) {
  const subject = {
    name: tool.name,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema ?? null,
    annotations: tool.annotations ?? null,
  };
  return createHash("sha256").update(canonicalJson(subject)).digest("hex");
}

// Fixture env only: no real tenant, no network. Fake credentials are placeholders.
export function defaultServers(root) {
  const browser = path.join(root, "platform", "ke-browser-mcp", "node_modules");
  const outDir = mkdtempSync(path.join(os.tmpdir(), "ke-fp-out-"));
  const baseEnv = {
    PATH: process.env.PATH ?? "",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    HOME: os.tmpdir(),
    USERPROFILE: os.tmpdir(),
    CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1",
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1",
  };
  return {
    cleanup: () => { try { rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* child may still hold the cwd on Windows; temp dir is harmless */ } },
    servers: {
      "kintone": {
        command: process.execPath,
        args: [path.join(root, "platform", "ke-kintone-mcp", "node_modules", "@kintone", "mcp-server", "dist", "index.js")],
        cwd: path.join(root, "platform", "ke-kintone-mcp"),
        env: {
          ...baseEnv,
          KINTONE_BASE_URL: "https://fixture-tenant.example",
          KINTONE_USERNAME: "fixture-user",
          KINTONE_PASSWORD: "fixture-password",
        },
      },
      "playwright": {
        command: process.execPath,
        args: [path.join(browser, "@playwright", "mcp", "cli.js"), "--isolated", "--output-dir", outDir],
        cwd: outDir,
        env: baseEnv,
      },
      "chrome-devtools": {
        command: process.execPath,
        args: [
          path.join(browser, "chrome-devtools-mcp", "build", "src", "bin", "chrome-devtools-mcp.js"),
          "--isolated",
          "--no-usage-statistics",
          "--no-performance-crux",
          "--redact-network-headers",
        ],
        cwd: outDir,
        env: baseEnv,
      },
    },
  };
}

// Minimal newline-delimited JSON-RPC client: initialize + tools/list, then kill the server.
export function listTools({ command, args = [], env = process.env, cwd, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    let child;
    let settled = false;
    let buffer = "";
    let version = null;
    const tools = [];
    const pending = new Map();
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch { /* already gone */ }
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const request = (method, params) => new Promise((res, rej) => {
      const id = pending.size + 1 + Math.floor(Math.random() * 1e6);
      pending.set(id, { res, rej });
      send({ id, method, params });
    });
    try {
      child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      finish(error);
      return;
    }
    child.on("error", (error) => finish(error));
    child.on("exit", (code) => finish(new Error(`server exited early (code ${code})`)));
    child.stdin.on("error", () => {});
    child.stderr.on("data", () => {});
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const waiter = pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.error) waiter.rej(new Error(message.error.message ?? "JSON-RPC error"));
        else waiter.res(message.result);
      }
    });
    (async () => {
      const init = await request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "ke-mcp-fingerprint", version: "1.0.0" },
      });
      version = init?.serverInfo?.version ?? null;
      send({ method: "notifications/initialized" });
      let cursor;
      do {
        const page = await request("tools/list", cursor ? { cursor } : {});
        tools.push(...(page?.tools ?? []));
        cursor = page?.nextCursor;
      } while (cursor);
    })().then(() => finish(null, { version, tools }), (error) => finish(error));
  });
}

async function collect(servers, timeoutMs) {
  const result = {};
  const failures = {};
  for (const [name, spec] of Object.entries(servers)) {
    try {
      const { version, tools } = await listTools({ ...spec, timeoutMs });
      const hashes = {};
      for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) hashes[tool.name] = hashTool(tool);
      result[name] = { version, tools: hashes };
    } catch (error) {
      failures[name] = error.message;
    }
  }
  return { result, failures };
}

function withServers(root, servers) {
  if (servers) return { servers, cleanup: () => {} };
  return defaultServers(root);
}

export async function writeFingerprints({ root, servers, timeoutMs = 60000 } = {}) {
  const { servers: defs, cleanup } = withServers(root, servers);
  try {
    const { result, failures } = await collect(defs, timeoutMs);
    const failed = Object.entries(failures);
    if (failed.length) throw new Error(`Cannot write fingerprints; server(s) failed: ${failed.map(([n, m]) => `${n}: ${m}`).join("; ")}`);
    const target = path.join(root, FINGERPRINT_FILE);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    return result;
  } finally {
    cleanup();
  }
}

export async function checkFingerprints({ root, servers, timeoutMs = 60000 } = {}) {
  const details = [];
  let status = "READY";
  const raise = (level) => {
    if (level === "BLOCKED" || (level === "WARN" && status === "READY")) status = level;
  };
  let expected;
  try {
    expected = JSON.parse(readFileSync(path.join(root, FINGERPRINT_FILE), "utf8"));
  } catch {
    return { status: "WARN", details: [`${FINGERPRINT_FILE} is missing or unreadable; tool fingerprints were not checked.`] };
  }
  const { servers: defs, cleanup } = withServers(root, servers);
  try {
    const { result, failures } = await collect(defs, timeoutMs);
    for (const name of Object.keys(defs)) {
      if (failures[name]) {
        raise("WARN");
        details.push(`${name}: server could not start for fingerprint check (${failures[name]}); not verified.`);
        continue;
      }
      const baseline = expected[name];
      if (!baseline) {
        raise("BLOCKED");
        details.push(`${name}: no baseline fingerprint in ${FINGERPRINT_FILE}. ${BLOCK_MESSAGE}.`);
        continue;
      }
      const actual = result[name];
      for (const tool of Object.keys(actual.tools)) {
        if (!(tool in baseline.tools)) {
          raise("BLOCKED");
          details.push(`${name}: tool ${tool} added. ${BLOCK_MESSAGE}.`);
        } else if (baseline.tools[tool] !== actual.tools[tool]) {
          raise("BLOCKED");
          details.push(`${name}: tool ${tool} changed. ${BLOCK_MESSAGE}.`);
        }
      }
      for (const tool of Object.keys(baseline.tools)) {
        if (!(tool in actual.tools)) {
          raise("BLOCKED");
          details.push(`${name}: tool ${tool} removed. ${BLOCK_MESSAGE}.`);
        }
      }
      if (baseline.version !== actual.version) {
        details.push(`${name}: version ${baseline.version} -> ${actual.version} (tool fingerprints unchanged).`);
      }
    }
    for (const name of Object.keys(expected)) {
      if (!(name in defs)) details.push(`${name}: baseline present but server not checked.`);
    }
  } finally {
    cleanup();
  }
  return { status, details };
}
