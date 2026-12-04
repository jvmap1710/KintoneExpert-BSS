import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { listInstalledPlugins } from "./read-app-settings.mjs";

const ADMIN_MESSAGE =
  "Installing a plug-in (Upload File + POST /k/v1/plugin.json) was denied with HTTP 403: it needs a Kintone " +
  "Administrator login with password/session authentication (API tokens are not allowed). No plug-in was installed " +
  "by this call. Use an administrator account or fall back to the approved administration UI.";

/** Read one entry from a ZIP buffer via the central directory (stored or deflate). Returns Buffer or null. */
export function readZipEntry(bytes, wantedName) {
  const buffer = Buffer.from(bytes);
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("The file is not a valid ZIP archive.");
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error("The ZIP central directory is corrupt.");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (name === wantedName) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const data = buffer.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      throw new Error(`Unsupported ZIP compression method ${method}.`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

/**
 * Kintone plug-in ID: the first 32 hex characters of SHA-256 over the DER
 * public key (PUBKEY entry of the package), each hex digit mapped 0-f -> a-p.
 * Returns null when the ZIP has no PUBKEY entry.
 */
export function derivePluginId(zipBytes) {
  const key = readZipEntry(zipBytes, "PUBKEY");
  if (!key?.length) return null;
  const hex = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return [...hex].map((digit) => String.fromCharCode("a".charCodeAt(0) + Number.parseInt(digit, 16))).join("");
}

function adminDenied(error) {
  return error?.status === 403 ? new Error(ADMIN_MESSAGE) : error;
}

/**
 * Guarded tenant install: read installed list first, stop (never update) when the
 * ZIP's plug-in ID is already installed, upload, install, read back.
 * `client` must be a Kintone REST client created with the plugin.install mutation context.
 */
export async function installPlugin({ client, zipBytes, fileName }) {
  const zipId = derivePluginId(zipBytes);
  if (!zipId) {
    throw new Error(
      "Cannot determine the plug-in ID: the ZIP has no PUBKEY entry. Refusing to install an unidentifiable package.",
    );
  }
  let before;
  try {
    before = await listInstalledPlugins(client);
  } catch (error) {
    throw adminDenied(error);
  }
  const existing = before.find((plugin) => plugin.id === zipId);
  if (existing) {
    return {
      status: "already-installed",
      message: "already installed (reuse). No upload, no update was made.",
      id: existing.id,
      name: existing.name ?? null,
      version: existing.version === undefined ? null : String(existing.version),
    };
  }
  const form = new FormData();
  form.append("file", new Blob([zipBytes], { type: "application/zip" }), fileName);
  let fileKey;
  let installResponse;
  try {
    ({ fileKey } = await client.request("/k/v1/file.json", { method: "POST", body: form }));
    if (typeof fileKey !== "string" || !fileKey) throw new Error("Upload File did not return a fileKey.");
    installResponse = await client.request("/k/v1/plugin.json", { method: "POST", body: { fileKey } });
  } catch (error) {
    throw adminDenied(error);
  }
  const id = typeof installResponse?.id === "string" && installResponse.id ? installResponse.id : zipId;
  if (id !== zipId) {
    throw new Error(`Kintone returned plug-in ID ${id}, which differs from the ID derived from the ZIP (${zipId}). Read back the tenant plug-in list before any retry.`);
  }
  const after = await listInstalledPlugins(client);
  const installed = after.find((plugin) => plugin.id === id);
  if (!installed) {
    throw new Error(`Plug-in read-back failed: ${id} is not in the installed plug-in list after install. Check System Administration > Plug-ins before any retry.`);
  }
  return {
    status: "installed",
    id,
    name: installed.name ?? null,
    version: installed.version === undefined ? null : String(installed.version),
  };
}
