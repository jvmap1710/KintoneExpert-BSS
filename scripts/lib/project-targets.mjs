// Parser for the "## Environment targets" table of a project's PROJECT.md
// (columns as in projects/_template/PROJECT.md). Pure text in, rows out; no file access.
const CLASSIFICATIONS = new Set(["test", "production", "unknown"]);

function splitRow(line) {
  const cells = [];
  let cell = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (character === "\\" && line[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (character === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += character;
    }
  }
  cells.push(cell);
  // A row starts and ends with a pipe: drop the empty edge cells.
  if (cells[0].trim() === "") cells.shift();
  if (cells.length && cells[cells.length - 1].trim() === "") cells.pop();
  return cells.map((value) => value.trim());
}

function clean(value) {
  const stripped = String(value ?? "").replace(/`/gu, "").trim();
  return stripped === "" || /^[—–-]+$/u.test(stripped) ? null : stripped;
}

/**
 * Rows of the Environment targets table as
 * [{ target, space, app, classification, evidence, confirmedBy }].
 * "None registered yet" and malformed rows yield nothing. A row naming several
 * App ids ("10, 11") becomes one entry per App. Unknown classification text is `unknown`.
 */
export function parseEnvironmentTargets(markdownText) {
  const lines = String(markdownText ?? "").split(/\r?\n/u);
  const start = lines.findIndex((line) => /^##\s+Environment targets\s*$/iu.test(line.trim()));
  if (start < 0) return [];
  const rows = [];
  let headerSeen = false;
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    if (/^#{1,6}\s/u.test(trimmed)) break;
    if (!trimmed.startsWith("|")) continue;
    const cells = splitRow(trimmed);
    if (cells.every((cell) => /^:?-{3,}:?$/u.test(cell))) {
      headerSeen = true;
      continue;
    }
    if (!headerSeen) continue; // the header row itself
    if (cells.length < 6) continue;
    const target = clean(cells[0]);
    if (!target || /^none registered yet$/iu.test(target)) continue;
    const classificationRaw = (clean(cells[3]) ?? "unknown").toLowerCase();
    const classification = CLASSIFICATIONS.has(classificationRaw) ? classificationRaw : "unknown";
    const apps = (clean(cells[2]) ?? "").split(/[,\s]+/u).filter(Boolean);
    const base = {
      target,
      space: clean(cells[1]),
      classification,
      evidence: clean(cells[4]),
      confirmedBy: clean(cells[5]),
    };
    if (!apps.length) rows.push({ ...base, app: null });
    for (const app of apps) rows.push({ ...base, app });
  }
  return rows.map(({ target, space, app, classification, evidence, confirmedBy }) => ({
    target, space, app, classification, evidence, confirmedBy,
  }));
}

/**
 * Entry for an App id. No match -> null. Rows that disagree about the same App are
 * reported as `unknown` with no confirmation (fail safe: unknown is treated as production).
 */
export function findTarget(targets, { app } = {}) {
  if (app === undefined || app === null || app === "") return null;
  const wanted = String(app);
  const matches = (targets ?? []).filter((entry) => entry.app === wanted);
  if (!matches.length) return null;
  const classes = new Set(matches.map((entry) => entry.classification));
  if (classes.size > 1) return { ...matches[0], classification: "unknown", confirmedBy: null };
  return matches[0];
}
