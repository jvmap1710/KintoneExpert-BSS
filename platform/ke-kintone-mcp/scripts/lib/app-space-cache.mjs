// App -> Space cache so the network-free PreToolUse guard can apply Space-level access to Apps.
// The PostToolUse audit hook fills it from MCP results (add-app, get-app, get-apps); the guard only reads it.
// Everything here is best effort and never throws: a missing or corrupt cache means "no Space known" (no elevation).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const ID = /^[1-9]\d{0,14}$/u;
const idOf = (value) => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === "string" && ID.test(value.trim())) return value.trim();
  return null;
};

export const appSpaceCacheFile = (root, profileName) => path.join(root, ".tmp", `ke-app-spaces-${profileName}.json`);

// MCP tool_response: structuredContent, JSON text in content[].text, or the object itself.
function payloadOf(response) {
  if (response === null || typeof response !== "object") return null;
  if (response.structuredContent && typeof response.structuredContent === "object") return response.structuredContent;
  if (Array.isArray(response.content)) {
    for (const part of response.content) {
      if (typeof part?.text !== "string") continue;
      try {
        const parsed = JSON.parse(part.text);
        if (parsed !== null && typeof parsed === "object") return parsed;
      } catch { /* not JSON */ }
    }
    return null;
  }
  return response;
}

export function extractAppSpaces(tool, input, response) {
  try {
    if (response?.isError === true || response?.is_error === true) return [];
    const data = payloadOf(response);
    if (data === null) return [];
    const pairs = [];
    const add = (app, space) => {
      const a = idOf(app);
      const s = idOf(space);
      if (a && s) pairs.push({ app: a, space: s });
    };
    if (tool === "kintone-add-app") add(data.app ?? data.appId, input?.space);
    else if (tool === "kintone-get-app") add(data.appId, data.spaceId);
    else if (tool === "kintone-get-apps" && Array.isArray(data.apps)) for (const item of data.apps) add(item?.appId, item?.spaceId);
    return pairs;
  } catch {
    return [];
  }
}

export function readAppSpaces(file) {
  const map = new Map();
  try {
    const apps = JSON.parse(readFileSync(file, "utf8"))?.apps;
    if (apps === null || typeof apps !== "object" || Array.isArray(apps)) return map;
    for (const [app, space] of Object.entries(apps)) {
      const a = idOf(app);
      const s = idOf(space);
      if (a && s) map.set(a, s);
    }
  } catch { /* missing or corrupt: empty */ }
  return map;
}

export function recordAppSpaces(file, pairs) {
  try {
    if (!Array.isArray(pairs) || !pairs.length) return;
    const map = readAppSpaces(file);
    for (const { app, space } of pairs) map.set(app, space);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ apps: Object.fromEntries(map) })}\n`, "utf8");
  } catch { /* cache is best effort */ }
}
