// Minimal stdio MCP server used only by tests (newline-delimited JSON-RPC).
// FAKE_MCP_DESCRIPTION / FAKE_MCP_EXTRA_TOOL / FAKE_MCP_DROP_TOOL tweak the tool list.
import readline from "node:readline";

const description = process.env.FAKE_MCP_DESCRIPTION ?? "Reads a record.";
const tools = [
  {
    name: "fake-get",
    description,
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  { name: "fake-put", description: "Writes a record.", inputSchema: { type: "object", properties: {} } },
];
if (process.env.FAKE_MCP_EXTRA_TOOL) tools.push({ name: "fake-extra", description: "x", inputSchema: { type: "object" } });
const visible = process.env.FAKE_MCP_DROP_TOOL ? tools.filter((tool) => tool.name !== "fake-put") : tools;

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result = {};
  if (message.method === "initialize") {
    result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "9.9.9" } };
  } else if (message.method === "tools/list") {
    result = { tools: visible };
  }
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
});
