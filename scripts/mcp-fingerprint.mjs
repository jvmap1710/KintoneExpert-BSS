import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFingerprints, writeFingerprints } from "./lib/mcp-fingerprint-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2];

if (mode === "--write") {
  const result = await writeFingerprints({ root });
  for (const [name, entry] of Object.entries(result)) {
    console.log(`${name} ${entry.version}: ${Object.keys(entry.tools).length} tools fingerprinted`);
  }
  console.log("Wrote platform/mcp-fingerprints.json");
} else if (mode === "--check") {
  const { status, details } = await checkFingerprints({ root });
  console.log(`MCP fingerprints: ${status}`);
  for (const line of details) console.log(`  - ${line}`);
  process.exitCode = status === "BLOCKED" ? 1 : 0;
} else {
  console.error("Usage: node scripts/mcp-fingerprint.mjs --write | --check");
  process.exitCode = 2;
}
