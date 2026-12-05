// Append-only, hash-chained audit log (JSONL, one file per day). Synchronous and fast: it runs inside hooks.
// Never stores record data, passwords, tokens or the full tool input: only a whitelist of fields,
// a sha256 of the input, App ids and counts. Failures never throw (audit must not break the tool call).
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const GENESIS_HASH = "0".repeat(64);
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const TAIL_BYTES = 16384;

export const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function scrub(text, limit = 300) {
  return String(text ?? "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/giu, "$1 [redacted]")
    .replace(/((?:password|passwd|token|secret|authorization)\s*[=:]\s*)\S+/giu, "$1[redacted]")
    .slice(0, limit);
}

const readText = (file) => {
  try { return readFileSync(file, "utf8"); } catch { return null; }
};

function gitUserName(root) {
  for (const file of [path.join(root, ".git", "config"), path.join(os.homedir(), ".gitconfig")]) {
    const match = /\[user\][^\[]*?\bname\s*=\s*([^\r\n]+)/u.exec(readText(file) ?? "");
    if (match) return scrub(match[1].trim(), 80);
  }
  return null;
}

function osUser() {
  try { return scrub(os.userInfo().username, 80); } catch { return null; }
}

// projects/<project>/private/audit when that project exists (explicit or active), else .tmp/audit.
export function auditDirectory({ root = defaultRoot, project } = {}) {
  let slug = project;
  if (slug === undefined) {
    try { slug = JSON.parse(readText(path.join(root, ".codex", "ke-active-project.json")) ?? "null")?.activeProject; } catch { slug = null; }
  }
  if (typeof slug === "string" && SLUG.test(slug) && existsSync(path.join(root, "projects", slug))) {
    return path.join(root, "projects", slug, "private", "audit");
  }
  return path.join(root, ".tmp", "audit");
}

function lastLine(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (!size) return null;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n").filter(Boolean);
    return lines.length ? lines[lines.length - 1] : null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

function previousLine(directory, today) {
  let names = [];
  try { names = readdirSync(directory).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name) && name < today).sort(); } catch { return null; }
  for (let index = names.length - 1; index >= 0; index -= 1) {
    const line = lastLine(path.join(directory, names[index]));
    if (line) return line;
  }
  return null;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withLock(lockFile, fn) {
  const deadline = Date.now() + 1500;
  for (;;) {
    try { closeSync(openSync(lockFile, "wx")); break; } catch (error) {
      // Windows reports a lock that is being deleted as EPERM/EACCES/EBUSY: that is contention too.
      if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      try { if (Date.now() - statSync(lockFile).mtimeMs > 3000) rmSync(lockFile, { force: true }); } catch { /* raced */ }
      if (Date.now() > deadline) throw new Error("audit lock timeout");
      sleepSync(5);
    }
  }
  try { return fn(); } finally { rmSync(lockFile, { force: true }); }
}

function normalize(entry, root, now) {
  const apps = Array.isArray(entry.apps) ? [...new Set(entry.apps.map(String).filter((id) => /^[1-9]\d{0,14}$/u.test(id)))].slice(0, 50) : [];
  const out = {
    ts: new Date(now).toISOString(),
    phase: ["pre", "post"].includes(entry.phase) ? entry.phase : "pre",
    operator: { os: osUser(), git: gitUserName(root) },
    host: ["claude", "cli"].includes(entry.host) ? entry.host : "claude",
    profile: entry.profile ? scrub(entry.profile, 40) : null,
    role: entry.role === "production" || entry.role === "test" ? entry.role : null,
    origin: entry.origin ? scrub(entry.origin, 120) : null,
    channel: ["mcp", "rest", "browser"].includes(entry.channel) ? entry.channel : "mcp",
    tool: scrub(entry.tool, 120),
    apps,
    decision: entry.decision === "deny" || entry.allow === false ? "deny" : "allow",
    reason: scrub(entry.reason, 300),
    ticketSha256: /^[a-f0-9]{64}$/u.test(entry.ticketSha256 ?? "") ? entry.ticketSha256 : null,
    inputSha256: entry.inputSha256 ?? (entry.input === undefined ? null : sha256(JSON.stringify(entry.input) ?? "")),
    result: ["ok", "error", "unknown"].includes(entry.result) ? entry.result : "unknown",
  };
  if (Number.isSafeInteger(entry.recordCount)) out.recordCount = entry.recordCount;
  return out;
}

/** Append one line. Returns the written object, or null when the append failed (never throws). */
export function appendAudit(entry, { root = defaultRoot, project, now = Date.now() } = {}) {
  try {
    if (!entry || typeof entry !== "object") return null;
    const base = normalize(entry, root, now);
    const directory = auditDirectory({ root, project });
    mkdirSync(directory, { recursive: true });
    const day = base.ts.slice(0, 10);
    const file = path.join(directory, `${day}.jsonl`);
    return withLock(`${file}.lock`, () => {
      let previous = lastLine(file);
      if (previous === null) previous = previousLine(directory, `${day}.jsonl`);
      let seq = 1;
      let prevHash = GENESIS_HASH;
      if (previous !== null) {
        prevHash = sha256(previous);
        try { seq = (Number(JSON.parse(previous).seq) || 0) + 1; } catch { seq = 1; }
      }
      const line = { ts: base.ts, seq, prevHash, ...base };
      const fd = openSync(file, "a");
      try { writeSync(fd, `${JSON.stringify(line)}\n`); } finally { closeSync(fd); }
      return line;
    });
  } catch {
    return null;
  }
}

/** Verify every *.jsonl in a directory in date order. -> {files, lines, ok, broken:[{file,line,problem}]} */
export function verifyAuditDirectory(directory) {
  const result = { directory, files: 0, lines: 0, ok: true, broken: [] };
  let names = [];
  try { names = readdirSync(directory).filter((name) => /^\d{4}-\d{2}-\d{2}\.jsonl$/u.test(name)).sort(); } catch { return result; }
  let prevHash = null; // null until the first line of the first file
  let seq = 0;
  for (const name of names) {
    result.files += 1;
    const lines = (readText(path.join(directory, name)) ?? "").split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    for (let index = 0; index < lines.length; index += 1) {
      const where = { file: name, line: index + 1 };
      result.lines += 1;
      let parsed;
      try { parsed = JSON.parse(lines[index]); } catch { result.broken.push({ ...where, problem: "not JSON" }); prevHash = sha256(lines[index]); seq = 0; continue; }
      let problem = null;
      if (prevHash === null) {
        if (parsed.prevHash !== GENESIS_HASH) problem = "first line does not start the chain";
      } else if (parsed.prevHash !== prevHash) problem = "prevHash mismatch (line altered, removed or inserted before this one)";
      else if (seq && parsed.seq !== seq + 1) problem = `seq ${parsed.seq} after ${seq}`;
      if (problem) result.broken.push({ ...where, problem });
      prevHash = sha256(lines[index]);
      seq = Number(parsed.seq) || 0;
    }
  }
  result.ok = result.broken.length === 0;
  return result;
}
