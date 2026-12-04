import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { listInstalledPlugins } from "./read-app-settings.mjs";

/**
 * Guarded staging logic for App views, reports (graphs) and App plug-ins.
 * Pure helpers (validation, merge, read-back verification, guard checks) plus
 * three orchestration functions that the stage-*.mjs commands call. Nothing in
 * this module deploys an App.
 */

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

const VIEW_TYPES = new Set(["LIST", "CALENDAR", "CUSTOM"]);
const VIEW_DEVICES = new Set(["DESKTOP", "ANY"]);
const REPORT_CHART_TYPES = new Set([
  "BAR",
  "COLUMN",
  "PIE",
  "DONUT",
  "SCATTER",
  "LINE",
  "AREA",
  "SPLINE",
  "SPLINE_AREA",
  "PIVOT_TABLE",
  "TABLE",
]);
const REPORT_CHART_TYPES_WITHOUT_MODE = new Set(["PIE"]);
const REPORT_CHART_MODES =new Set(["NORMAL", "STACKED", "PERCENTAGE"]);
const REPORT_PERIODS = new Set(["YEAR", "QUARTER", "MONTH", "WEEK", "DAY", "HOUR", "MINUTE"]);
const REPORT_AGGREGATIONS = new Set(["COUNT", "SUM", "AVERAGE", "MAX", "MIN"]);
const REPORT_SORT_BY = new Set(["TOTAL", "GROUP1", "GROUP2", "GROUP3"]);
const NUMERIC_FIELD_TYPES = new Set(["NUMBER", "CALC"]);
const DATE_FIELD_TYPES = new Set(["DATE", "DATETIME", "CREATED_TIME", "UPDATED_TIME"]);
const NON_LIST_FIELD_TYPES = new Set(["SUBTABLE", "LABEL", "SPACER", "HR", "GROUP", "REFERENCE_TABLE"]);
const BUILTIN_LIST_FIELDS = new Set(["__ID__", "__REVISION__"]);
const BUILTIN_SORT_FIELDS = new Set(["$id"]);
const PLUGIN_ID_PATTERN = /^[a-z]{32}$/u;
const MAX_PLUGINS_PER_REQUEST = 100;
const MAX_CUSTOM_VIEW_HTML = 65536;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireNameKey(kind, key, entry) {
  if (!key || key.length > 64) {
    throw new Error(`Every ${kind} needs a name of 1 to 64 characters.`);
  }
  if (entry.name !== undefined && entry.name !== key) {
    throw new Error(`${kind} "${key}" has a name that differs from its key; the key is the name.`);
  }
}

function requireIndex(kind, key, entry) {
  if (!/^\d+$/u.test(String(entry.index ?? ""))) {
    throw new Error(`${kind} "${key}" needs an explicit non-negative integer index.`);
  }
  return String(Number(entry.index));
}

/** Balanced quotes/parentheses and no clauses that belong to other properties. */
export function assertQuerySanity(label, text) {
  if (typeof text !== "string") throw new Error(`${label} filterCond must be a string.`);
  if (text.length > 4096 || /[\u0000-\u001f]/u.test(text)) {
    throw new Error(`${label} filterCond is too long or contains control characters.`);
  }
  let depth = 0;
  let quote = null;
  let outside = "";
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"') {
      quote = char;
    } else {
      outside += char;
      if (char === "(") depth += 1;
      if (char === ")") depth -= 1;
      if (depth < 0) break;
    }
  }
  if (quote || depth !== 0) {
    throw new Error(`${label} filterCond has unbalanced quotes or parentheses.`);
  }
  if (/\b(order\s+by|limit|offset)\b/iu.test(outside)) {
    throw new Error(
      `${label} filterCond must be a condition only; sorting belongs in the sort property and limit/offset are not allowed.`,
    );
  }
}

function assertSortClause(label, sort, knownCodes) {
  if (typeof sort !== "string") throw new Error(`${label} sort must be a string.`);
  if (sort === "") return;
  for (const part of sort.split(",")) {
    const match = /^\s*(\S+)\s+(asc|desc)\s*$/iu.exec(part);
    if (!match) throw new Error(`${label} sort must look like "code asc, code2 desc".`);
    if (knownCodes && !knownCodes.has(match[1]) && !BUILTIN_SORT_FIELDS.has(match[1])) {
      throw new Error(`${label} sort references a field that does not exist in the pre-live App: ${match[1]}.`);
    }
  }
}

function assertNoUnknownKeys(label, entry, allowed) {
  for (const key of Object.keys(entry)) {
    if (!allowed.includes(key)) throw new Error(`${label} has an unsupported property: ${key}.`);
  }
}

// ---------------------------------------------------------------- views

function toViewPayload(key, view) {
  const common = { index: String(Number(view.index)), type: view.type, name: key };
  if (view.type === "LIST") {
    return {
      ...common,
      fields: [...view.fields],
      filterCond: view.filterCond ?? "",
      sort: view.sort ?? "",
      ...(view.device === undefined ? {} : { device: view.device }),
    };
  }
  if (view.type === "CALENDAR") {
    return {
      ...common,
      date: view.date,
      title: view.title,
      filterCond: view.filterCond ?? "",
      sort: view.sort ?? "",
    };
  }
  return {
    ...common,
    html: view.html,
    pager: view.pager === true,
    device: view.device ?? "DESKTOP",
  };
}

/** Existing view as sent back in the PUT: the read-only `id` is dropped, nothing else. */
export function toPutView(existing) {
  const { id: _id, ...rest } = existing;
  return { ...rest, index: String(rest.index) };
}

/** Validate structure and return the normalized config used for hashing. */
export function validateViewsConfig(config) {
  if (!isPlainObject(config)) throw new Error("Views config must be a JSON object.");
  assertNoUnknownKeys("Views config", config, ["views", "removeViews"]);
  if (!isPlainObject(config.views)) {
    throw new Error("Views config needs a views object keyed by view name.");
  }
  const removeViews = config.removeViews ?? [];
  if (!Array.isArray(removeViews) || !removeViews.every((name) => typeof name === "string" && name)) {
    throw new Error("removeViews must be an array of view names.");
  }
  if (!Object.keys(config.views).length && !removeViews.length) {
    throw new Error("Views config must add/update at least one view or remove one.");
  }
  const views = {};
  const indexes = new Set();
  for (const key of Object.keys(config.views).sort()) {
    const view = config.views[key];
    if (!isPlainObject(view)) throw new Error(`View "${key}" must be an object.`);
    requireNameKey("View", key, view);
    if (!VIEW_TYPES.has(view.type)) {
      throw new Error(`View "${key}" type must be LIST, CALENDAR or CUSTOM.`);
    }
    const index = requireIndex("View", key, view);
    if (indexes.has(index)) throw new Error(`Duplicate view index ${index} in the config.`);
    indexes.add(index);
    if (view.type === "LIST") {
      assertNoUnknownKeys(`View "${key}"`, view, ["name", "index", "type", "fields", "filterCond", "sort", "device"]);
      if (
        !Array.isArray(view.fields) ||
        !view.fields.length ||
        !view.fields.every((code) => typeof code === "string" && code) ||
        new Set(view.fields).size !== view.fields.length
      ) {
        throw new Error(`View "${key}" needs a non-empty list of unique field codes.`);
      }
    } else if (view.type === "CALENDAR") {
      assertNoUnknownKeys(`View "${key}"`, view, ["name", "index", "type", "date", "title", "filterCond", "sort"]);
      if (typeof view.date !== "string" || !view.date || typeof view.title !== "string" || !view.title) {
        throw new Error(`Calendar view "${key}" needs date and title field codes.`);
      }
    } else {
      assertNoUnknownKeys(`View "${key}"`, view, ["name", "index", "type", "html", "pager", "device"]);
      if (typeof view.html !== "string" || !view.html.trim() || view.html.length > MAX_CUSTOM_VIEW_HTML) {
        throw new Error(`Custom view "${key}" needs html of at most ${MAX_CUSTOM_VIEW_HTML} characters.`);
      }
      if (view.pager !== undefined && typeof view.pager !== "boolean") {
        throw new Error(`Custom view "${key}" pager must be boolean.`);
      }
    }
    if (view.device !== undefined && !VIEW_DEVICES.has(view.device)) {
      throw new Error(`View "${key}" device must be DESKTOP or ANY.`);
    }
    if (view.type !== "CUSTOM") {
      assertQuerySanity(`View "${key}"`, view.filterCond ?? "");
      assertSortClause(`View "${key}"`, view.sort ?? "", null);
    }
    views[key] = toViewPayload(key, view);
  }
  const removed = [...new Set(removeViews)].sort();
  for (const name of removed) {
    if (name in views) throw new Error(`View "${name}" cannot be both updated and removed.`);
  }
  return { views, removeViews: removed };
}

export function viewsConfigHash(config) {
  return sha256Hex(JSON.stringify(validateViewsConfig(config)));
}

/** Field codes referenced by desired views must exist in the pre-live form. */
export function validateViewFields(config, properties) {
  const known = new Map(Object.entries(properties ?? {}).map(([code, p]) => [code, p?.type]));
  const codes = new Set(known.keys());
  const requireField = (label, code, allowBuiltin = false) => {
    if (allowBuiltin && BUILTIN_LIST_FIELDS.has(code)) return;
    if (!known.has(code)) {
      throw new Error(`${label} references a field that does not exist in the pre-live App: ${code}.`);
    }
  };
  for (const [name, view] of Object.entries(config.views)) {
    const label = `View "${name}"`;
    if (view.type === "LIST") {
      for (const code of view.fields) {
        requireField(label, code, true);
        if (NON_LIST_FIELD_TYPES.has(known.get(code))) {
          throw new Error(`${label} cannot display ${known.get(code)} field ${code} in a list.`);
        }
      }
    }
    if (view.type === "CALENDAR") {
      requireField(label, view.date);
      requireField(label, view.title);
      if (!DATE_FIELD_TYPES.has(known.get(view.date))) {
        throw new Error(`${label} date field ${view.date} must be a date/date-time field.`);
      }
    }
    if (view.type !== "CUSTOM") assertSortClause(label, view.sort, codes);
  }
}

/**
 * Merge desired views into the existing set. Existing views not named in the
 * config are preserved untouched; only `removeViews` deletes.
 */
/** Offline/advisory: which config views collide with an existing view index (null baseline = unknown). */
export function findViewIndexCollisions(existingViews, config) {
  const existing = existingViews ?? {};
  const used = new Map();
  for (const [name, view] of Object.entries(existing)) {
    if (name in config.views || config.removeViews?.includes(name)) continue;
    used.set(String(Number(view.index)), name);
  }
  const taken = new Set([...used.keys(), ...Object.values(config.views).map((v) => String(Number(v.index)))]);
  let free = 0;
  while (taken.has(String(free))) free += 1;
  return Object.entries(config.views)
    .filter(([, view]) => used.has(String(Number(view.index))))
    .map(([name, view]) => ({ name, index: String(Number(view.index)), occupiedBy: used.get(String(Number(view.index))), nextFreeIndex: free }));
}

export function mergeViews(existingViews, config) {
  const existing = existingViews ?? {};
  const removed = [];
  for (const name of config.removeViews) {
    if (!(name in existing)) {
      throw new Error(`removeViews names a view that does not exist in the pre-live App: ${name}.`);
    }
    removed.push(name);
  }
  const merged = {};
  const added = [];
  const updated = [];
  const unchanged = [];
  const preserved = [];
  for (const [name, view] of Object.entries(existing)) {
    if (name in config.views || removed.includes(name)) continue;
    merged[name] = toPutView(view);
    preserved.push(name);
  }
  for (const [name, payload] of Object.entries(config.views)) {
    if (name in existing) {
      if (existing[name].builtinType) {
        throw new Error(`View "${name}" is a built-in view (${existing[name].builtinType}) and cannot be modified by the Kit helper.`);
      }
      (isDeepStrictEqual(toPutView(existing[name]), payload) ? unchanged : updated).push(name);
    } else {
      added.push(name);
    }
    merged[name] = payload;
  }
  const seen = new Map();
  for (const [name, view] of Object.entries(merged)) {
    if (seen.has(view.index)) {
      const used = new Set(Object.values(merged).map((item) => Number(item.index)));
      let free = 0;
      while (used.has(free)) free += 1;
      throw new Error(
        `View index ${view.index} would be used by both "${seen.get(view.index)}" and "${name}"; choose unique indexes. ` +
          `Index ${view.index} is occupied (enabling a workflow adds the built-in "(Assigned to me)" view at index 0); the next free index is ${free}.`,
      );
    }
    seen.set(view.index, name);
  }
  return { views: merged, added, updated, unchanged, preserved, removed };
}

export function verifyViews({ expectedViews, actual, updateRevision }) {
  if (String(actual.revision) !== String(updateRevision)) {
    throw new Error(`Views revision mismatch: PUT returned ${updateRevision}, GET returned ${actual.revision}.`);
  }
  const actualViews = actual.views ?? {};
  if (!isDeepStrictEqual(Object.keys(actualViews).sort(), Object.keys(expectedViews).sort())) {
    throw new Error("Views read-back has a different set of view names than requested.");
  }
  // F53: Kintone renumbers view indexes from 0 and returns server-filled fields (id, builtinType, pager,
  // device, empty filterCond/sort; no `fields` for CUSTOM). Compare by name, check relative order instead of
  // absolute index, and compare only the keys that were requested (extras are ignored), treating an absent
  // filterCond/sort as "", pager as false and device as DESKTOP (the defaults toViewPayload sends).
  const byIndex = (views) => Object.keys(views).sort((a, b) => Number(views[a].index) - Number(views[b].index));
  if (!isDeepStrictEqual(byIndex(actualViews), byIndex(expectedViews))) {
    throw new Error("Views read-back has a different view order than requested.");
  }
  const VIEW_DEFAULTS = { filterCond: "", sort: "", pager: false, device: "DESKTOP" };
  for (const [name, expected] of Object.entries(expectedViews)) {
    const actualView = actualViews[name];
    for (const [key, value] of Object.entries(expected)) {
      if (key === "index") continue;
      const got = actualView[key] ?? VIEW_DEFAULTS[key];
      if (!isDeepStrictEqual(got, value)) {
        throw new Error("Views read-back does not match the requested configuration.");
      }
    }
  }
  return { revision: String(actual.revision), views: Object.keys(actualViews).length };
}

/** Pure check applied by the mutation guard to a views PUT body. */
export function assertViewsMutation({ limits, baseline, body }) {
  if (!baseline || !isPlainObject(baseline.views) && baseline.views !== undefined) {
    throw new Error("Views update needs the current pre-live views read first (GET with lang=default).");
  }
  if (
    !isDeepStrictEqual(Object.keys(body).sort(), ["app", "revision", "views"]) ||
    String(body.revision) !== String(baseline.revision) ||
    !isPlainObject(body.views)
  ) {
    throw new Error("Views update needs the current read-back revision and exactly app, revision and views.");
  }
  const baselineViews = baseline.views ?? {};
  const names = Object.keys(body.views);
  const removed = Object.keys(baselineViews).filter((name) => !names.includes(name)).sort();
  if (!isDeepStrictEqual(removed, [...limits.removedViews].sort())) {
    throw new Error("Views update would remove views that differ from the authorized removedViews.");
  }
  const desired = {};
  for (const name of [...limits.viewNames].sort()) {
    if (!(name in body.views)) throw new Error("Views update omits a view named in the authorization.");
    desired[name] = body.views[name];
  }
  const canonical = { views: desired, removeViews: [...limits.removedViews].sort() };
  if (sha256Hex(JSON.stringify(canonical)) !== limits.configSha256) {
    throw new Error("Views settings do not match the authorized configuration hash.");
  }
  for (const [name, view] of Object.entries(body.views)) {
    if (limits.viewNames.includes(name)) continue;
    if (!(name in baselineViews) || !isDeepStrictEqual(view, toPutView(baselineViews[name]))) {
      throw new Error("Views update would add or alter a view outside the authorized view names.");
    }
  }
}

export async function stageViews({ client, apiRoot, appId, rawConfig, limits, allowRemovals = false }) {
  const config = validateViewsConfig(rawConfig);
  if (limits.configSha256 !== sha256Hex(JSON.stringify(config))) {
    throw new Error("Views configuration does not match the user-approved authorization hash.");
  }
  const viewsPath = `${apiRoot}/preview/app/views.json?app=${appId}&lang=default`;
  const before = await client.request(viewsPath);
  const form = await client.request(`${apiRoot}/preview/app/form/fields.json?app=${appId}&lang=default`);
  validateViewFields(config, form.properties);
  const plan = mergeViews(before.views, config);
  if (!isDeepStrictEqual([...plan.removed].sort(), [...limits.removedViews].sort())) {
    throw new Error("View removals do not match the exact removedViews in the authorization record.");
  }
  if (plan.removed.length && !allowRemovals) {
    throw new Error(
      "The requested change removes existing views. Refusing the write without --allow-removals. Removal details were omitted from terminal output.",
    );
  }
  const update = await client.request(`${apiRoot}/preview/app/views.json`, {
    method: "PUT",
    body: { app: appId, revision: before.revision, views: plan.views },
  });
  if (!update.revision) throw new Error("Update Views did not return revision.");
  const after = await client.request(viewsPath);
  let verification;
  try {
    verification = verifyViews({ expectedViews: plan.views, actual: after, updateRevision: update.revision });
  } catch {
    throw new Error(
      `Views read-back failed. PUT revision=${update.revision}; GET revision=${after.revision}. ` +
        "View definitions were omitted from terminal output.",
    );
  }
  return {
    verified: true,
    app: appId,
    revisionBefore: String(before.revision),
    added: plan.added,
    updated: plan.updated,
    unchanged: plan.unchanged,
    preserved: plan.preserved,
    removed: plan.removed,
    ...verification,
    note: "Views are staged in preview and have not been deployed.",
  };
}

// -------------------------------------------------------------- reports

function normalizeReportShape(key, report) {
  const out = {
    index: String(Number(report.index)),
    name: key,
    chartType: report.chartType,
    chartMode: report.chartMode ?? "NORMAL",
    groups: (report.groups ?? []).map((group) => ({
      code: group.code,
      ...(group.per === undefined ? {} : { per: group.per }),
    })),
    aggregations: (report.aggregations ?? []).map((aggregation) => ({
      type: aggregation.type,
      ...(aggregation.code === undefined ? {} : { code: aggregation.code }),
    })),
    filterCond: report.filterCond ?? "",
    sorts: (report.sorts ?? [{ by: "TOTAL", order: "DESC" }]).map((sort) => ({
      by: sort.by,
      order: sort.order,
    })),
  };
  return out;
}

/** Existing report as sent back in the PUT: drop read-only id/appId and a null periodicReport. */
export function toPutReport(existing) {
  const { id: _id, appId: _appId, periodicReport, ...rest } = existing;
  return {
    ...rest,
    index: String(rest.index),
    ...(periodicReport === null || periodicReport === undefined ? {} : { periodicReport }),
  };
}

function comparableReport(report) {
  const { periodicReport, ...rest } = toPutReport(report);
  return { ...normalizeReportShape(rest.name, rest), ...(periodicReport === undefined ? {} : { periodicReport }) };
}

export function validateReportsConfig(config) {
  if (!isPlainObject(config)) throw new Error("Reports config must be a JSON object.");
  assertNoUnknownKeys("Reports config", config, ["reports", "removeReports"]);
  if (!isPlainObject(config.reports)) {
    throw new Error("Reports config needs a reports object keyed by report name.");
  }
  const removeReports = config.removeReports ?? [];
  if (!Array.isArray(removeReports) || !removeReports.every((name) => typeof name === "string" && name)) {
    throw new Error("removeReports must be an array of report names.");
  }
  if (!Object.keys(config.reports).length && !removeReports.length) {
    throw new Error("Reports config must add/update at least one report or remove one.");
  }
  const reports = {};
  const indexes = new Set();
  for (const key of Object.keys(config.reports).sort()) {
    const report = config.reports[key];
    if (!isPlainObject(report)) throw new Error(`Report "${key}" must be an object.`);
    requireNameKey("Report", key, report);
    assertNoUnknownKeys(`Report "${key}"`, report, [
      "name", "index", "chartType", "chartMode", "groups", "aggregations", "filterCond", "sorts",
    ]);
    const index = requireIndex("Report", key, report);
    if (indexes.has(index)) throw new Error(`Duplicate report index ${index} in the config.`);
    indexes.add(index);
    if (!REPORT_CHART_TYPES.has(report.chartType)) {
      throw new Error(`Report "${key}" chartType must be one of ${[...REPORT_CHART_TYPES].join(", ")}.`);
    }
    if (report.chartMode !== undefined && !REPORT_CHART_MODES.has(report.chartMode)) {
      throw new Error(`Report "${key}" chartMode must be NORMAL, STACKED or PERCENTAGE.`);
    }
    if (!Array.isArray(report.groups) || report.groups.length > 3) {
      throw new Error(`Report "${key}" groups must be an array of at most 3 groupings.`);
    }
    for (const group of report.groups) {
      if (!isPlainObject(group) || typeof group.code !== "string" || !group.code) {
        throw new Error(`Report "${key}" every group needs a field code.`);
      }
      assertNoUnknownKeys(`Report "${key}" group`, group, ["code", "per"]);
      if (group.per !== undefined && !REPORT_PERIODS.has(group.per)) {
        throw new Error(`Report "${key}" group per must be one of ${[...REPORT_PERIODS].join(", ")}.`);
      }
    }
    if (!Array.isArray(report.aggregations) || !report.aggregations.length) {
      throw new Error(`Report "${key}" needs at least one aggregation.`);
    }
    for (const aggregation of report.aggregations) {
      if (!isPlainObject(aggregation) || !REPORT_AGGREGATIONS.has(aggregation.type)) {
        throw new Error(`Report "${key}" aggregation type must be COUNT, SUM, AVERAGE, MAX or MIN.`);
      }
      assertNoUnknownKeys(`Report "${key}" aggregation`, aggregation, ["type", "code"]);
      if (aggregation.type !== "COUNT" && (typeof aggregation.code !== "string" || !aggregation.code)) {
        throw new Error(`Report "${key}" ${aggregation.type} aggregation needs a field code.`);
      }
      if (aggregation.type === "COUNT" && aggregation.code !== undefined) {
        throw new Error(`Report "${key}" COUNT aggregation must not have a field code.`);
      }
    }
    if (report.sorts !== undefined) {
      if (!Array.isArray(report.sorts)) throw new Error(`Report "${key}" sorts must be an array.`);
      for (const sort of report.sorts) {
        if (!REPORT_SORT_BY.has(sort?.by) || !["ASC", "DESC"].includes(sort?.order)) {
          throw new Error(`Report "${key}" sorts need by TOTAL/GROUP1-3 and order ASC/DESC.`);
        }
      }
    }
    assertQuerySanity(`Report "${key}"`, report.filterCond ?? "");
    reports[key] = normalizeReportShape(key, report);
  }
  const removed = [...new Set(removeReports)].sort();
  for (const name of removed) {
    if (name in reports) throw new Error(`Report "${name}" cannot be both updated and removed.`);
  }
  return { reports, removeReports: removed };
}

export function reportsConfigHash(config) {
  return sha256Hex(JSON.stringify(validateReportsConfig(config)));
}

export function validateReportFields(config, properties) {
  const known = new Map(Object.entries(properties ?? {}).map(([code, p]) => [code, p?.type]));
  for (const [name, report] of Object.entries(config.reports)) {
    const label = `Report "${name}"`;
    for (const group of report.groups) {
      if (!known.has(group.code)) {
        throw new Error(`${label} groups by a field that does not exist in the pre-live App: ${group.code}.`);
      }
      if (group.per !== undefined && !DATE_FIELD_TYPES.has(known.get(group.code))) {
        throw new Error(`${label} group per is only valid for date/date-time fields (${group.code}).`);
      }
    }
    for (const aggregation of report.aggregations) {
      if (aggregation.code === undefined) continue;
      if (!known.has(aggregation.code)) {
        throw new Error(`${label} aggregates a field that does not exist in the pre-live App: ${aggregation.code}.`);
      }
      if (!NUMERIC_FIELD_TYPES.has(known.get(aggregation.code))) {
        throw new Error(`${label} ${aggregation.type} needs a NUMBER or CALC field (${aggregation.code}).`);
      }
    }
  }
}

export function mergeReports(existingReports, config) {
  const existing = existingReports ?? {};
  const removed = [];
  for (const name of config.removeReports) {
    if (!(name in existing)) {
      throw new Error(`removeReports names a report that does not exist in the pre-live App: ${name}.`);
    }
    removed.push(name);
  }
  const merged = {};
  const added = [];
  const updated = [];
  const unchanged = [];
  const preserved = [];
  for (const [name, report] of Object.entries(existing)) {
    if (name in config.reports || removed.includes(name)) continue;
    merged[name] = toPutReport(report);
    preserved.push(name);
  }
  for (const [name, payload] of Object.entries(config.reports)) {
    if (name in existing) {
      if (existing[name].periodicReport) {
        throw new Error(`Report "${name}" has a periodic report; the Kit helper cannot modify it safely. Use the Kintone UI.`);
      }
      (isDeepStrictEqual(comparableReport(existing[name]), payload) ? unchanged : updated).push(name);
    } else {
      added.push(name);
    }
    merged[name] = payload;
  }
  const seen = new Map();
  for (const [name, report] of Object.entries(merged)) {
    if (seen.has(report.index)) {
      throw new Error(
        `Report index ${report.index} would be used by both "${seen.get(report.index)}" and "${name}"; choose unique indexes.`,
      );
    }
    seen.set(report.index, name);
  }
  return { reports: merged, added, updated, unchanged, preserved, removed };
}

export function verifyReports({ expectedReports, actual, updateRevision }) {
  if (String(actual.revision) !== String(updateRevision)) {
    throw new Error(`Reports revision mismatch: PUT returned ${updateRevision}, GET returned ${actual.revision}.`);
  }
  const actualReports = actual.reports ?? {};
  if (!isDeepStrictEqual(Object.keys(actualReports).sort(), Object.keys(expectedReports).sort())) {
    throw new Error("Reports read-back has a different set of report names than requested.");
  }
  // Kintone renumbers report indexes from 0 and omits chartMode for chart types without a mode (PIE),
  // so compare by name, ignore absolute index (check relative order instead) and tolerate that chartMode gap.
  const byIndex = (reports) =>
    Object.keys(reports).sort((a, b) => Number(reports[a].index) - Number(reports[b].index));
  if (!isDeepStrictEqual(byIndex(actualReports), byIndex(expectedReports))) {
    throw new Error("Reports read-back has a different report order than requested.");
  }
  for (const [name, expected] of Object.entries(expectedReports)) {
    const { periodicReport: _expectedPeriodic, ...expectedBase } = expected;
    const { periodicReport: _actualPeriodic, ...actualBase } = comparableReport(actualReports[name]);
    const expectedShape = normalizeReportShape(name, expectedBase);
    actualBase.chartMode =
      actualReports[name].chartMode === undefined && REPORT_CHART_TYPES_WITHOUT_MODE.has(expectedShape.chartType)
        ? expectedShape.chartMode
        : actualReports[name].chartMode;
    actualBase.index = expectedShape.index;
    if (!isDeepStrictEqual(actualBase, expectedShape)) {
      throw new Error("Reports read-back does not match the requested configuration.");
    }
  }
  return { revision: String(actual.revision), reports: Object.keys(actualReports).length };
}

export function assertReportsMutation({ limits, baseline, body }) {
  if (!baseline || (!isPlainObject(baseline.reports) && baseline.reports !== undefined)) {
    throw new Error("Reports update needs the current pre-live reports read first (GET with lang=default).");
  }
  if (
    !isDeepStrictEqual(Object.keys(body).sort(), ["app", "reports", "revision"]) ||
    String(body.revision) !== String(baseline.revision) ||
    !isPlainObject(body.reports)
  ) {
    throw new Error("Reports update needs the current read-back revision and exactly app, revision and reports.");
  }
  const baselineReports = baseline.reports ?? {};
  const names = Object.keys(body.reports);
  const removed = Object.keys(baselineReports).filter((name) => !names.includes(name)).sort();
  if (!isDeepStrictEqual(removed, [...limits.removedReports].sort())) {
    throw new Error("Reports update would remove reports that differ from the authorized removedReports.");
  }
  const desired = {};
  for (const name of [...limits.reportNames].sort()) {
    if (!(name in body.reports)) throw new Error("Reports update omits a report named in the authorization.");
    desired[name] = normalizeReportShape(name, body.reports[name]);
    if (!isDeepStrictEqual(desired[name], body.reports[name])) {
      throw new Error("Reports update contains properties outside the supported report shape.");
    }
  }
  const canonical = { reports: desired, removeReports: [...limits.removedReports].sort() };
  if (sha256Hex(JSON.stringify(canonical)) !== limits.configSha256) {
    throw new Error("Report settings do not match the authorized configuration hash.");
  }
  for (const [name, report] of Object.entries(body.reports)) {
    if (limits.reportNames.includes(name)) continue;
    if (!(name in baselineReports) || !isDeepStrictEqual(report, toPutReport(baselineReports[name]))) {
      throw new Error("Reports update would add or alter a report outside the authorized report names.");
    }
  }
}

export async function stageReports({ client, apiRoot, appId, rawConfig, limits, allowRemovals = false }) {
  const config = validateReportsConfig(rawConfig);
  if (limits.configSha256 !== sha256Hex(JSON.stringify(config))) {
    throw new Error("Reports configuration does not match the user-approved authorization hash.");
  }
  const reportsPath = `${apiRoot}/preview/app/reports.json?app=${appId}&lang=default`;
  const before = await client.request(reportsPath);
  const form = await client.request(`${apiRoot}/preview/app/form/fields.json?app=${appId}&lang=default`);
  validateReportFields(config, form.properties);
  const plan = mergeReports(before.reports, config);
  if (!isDeepStrictEqual([...plan.removed].sort(), [...limits.removedReports].sort())) {
    throw new Error("Report removals do not match the exact removedReports in the authorization record.");
  }
  if (plan.removed.length && !allowRemovals) {
    throw new Error(
      "The requested change removes existing reports. Refusing the write without --allow-removals. Removal details were omitted from terminal output.",
    );
  }
  const update = await client.request(`${apiRoot}/preview/app/reports.json`, {
    method: "PUT",
    body: { app: appId, revision: before.revision, reports: plan.reports },
  });
  if (!update.revision) throw new Error("Update Reports did not return revision.");
  const after = await client.request(reportsPath);
  let verification;
  try {
    verification = verifyReports({ expectedReports: plan.reports, actual: after, updateRevision: update.revision });
  } catch {
    throw new Error(
      `Reports read-back failed. PUT revision=${update.revision}; GET revision=${after.revision}. ` +
        "Report definitions were omitted from terminal output.",
    );
  }
  return {
    verified: true,
    app: appId,
    revisionBefore: String(before.revision),
    added: plan.added,
    updated: plan.updated,
    unchanged: plan.unchanged,
    preserved: plan.preserved,
    removed: plan.removed,
    ...verification,
    note: "Reports are staged in preview and have not been deployed.",
  };
}

// -------------------------------------------------------------- plug-ins

export function validatePluginsConfig(config) {
  if (!isPlainObject(config)) throw new Error("Plug-ins config must be a JSON object.");
  assertNoUnknownKeys("Plug-ins config", config, ["add"]);
  if (!Array.isArray(config.add) || !config.add.length || config.add.length > MAX_PLUGINS_PER_REQUEST) {
    throw new Error(`Plug-ins config needs an add array of 1 to ${MAX_PLUGINS_PER_REQUEST} plug-in IDs.`);
  }
  for (const id of config.add) {
    if (typeof id !== "string" || !PLUGIN_ID_PATTERN.test(id)) {
      throw new Error("Every plug-in ID must be the 32-letter lowercase ID shown in the plug-in list.");
    }
  }
  if (new Set(config.add).size !== config.add.length) throw new Error("Duplicate plug-in ID in the config.");
  return { add: [...config.add].sort() };
}

export function pluginsConfigHash(config) {
  return sha256Hex(JSON.stringify(validatePluginsConfig(config)));
}

export function assertPluginsMutation({ limits, body }) {
  if (
    !isDeepStrictEqual(Object.keys(body).sort(), ["app", "ids", "revision"]) ||
    !Array.isArray(body.ids) ||
    !body.ids.length ||
    new Set(body.ids).size !== body.ids.length ||
    body.revision === undefined
  ) {
    throw new Error("Plug-in update needs exactly app, ids (unique, non-empty) and revision.");
  }
  if (!body.ids.every((id) => limits.pluginIds.includes(id))) {
    throw new Error("Plug-in update would add a plug-in outside the authorized plug-in IDs.");
  }
}

export async function stageAppPlugins({
  client,
  apiRoot,
  appId,
  rawConfig,
  limits,
  skipInstalledCheck = false,
}) {
  const config = validatePluginsConfig(rawConfig);
  if (limits.configSha256 !== sha256Hex(JSON.stringify(config))) {
    throw new Error("Plug-ins configuration does not match the user-approved authorization hash.");
  }
  let installedCheck = "skipped";
  if (!skipInstalledCheck) {
    let installed;
    try {
      installed = await listInstalledPlugins(client);
    } catch (error) {
      if (error?.status === 403) {
        throw new Error(
          "Listing installed plug-ins (GET /k/v1/plugins.json) was denied with HTTP 403: it needs a Kintone " +
            "administrator. Use an administrator login, or confirm the IDs in System Administration > Plug-ins " +
            "and rerun with --skip-installed-check; Kintone still rejects IDs that are not installed. No write was made.",
        );
      }
      throw error;
    }
    const installedIds = new Set(installed.map((plugin) => plugin.id));
    if (!config.add.every((id) => installedIds.has(id))) {
      throw new Error("At least one requested plug-in ID is not installed in this Kintone environment. No write was made.");
    }
    installedCheck = "passed";
  }
  const pluginsPath = `${apiRoot}/preview/app/plugins.json?app=${appId}`;
  const before = await client.request(pluginsPath);
  const beforeIds = (before.plugins ?? []).map((plugin) => plugin.id);
  const toAdd = config.add.filter((id) => !beforeIds.includes(id));
  if (!toAdd.length) {
    return {
      verified: true,
      app: appId,
      noChange: true,
      alreadyAdded: config.add,
      installedCheck,
      note: "All requested plug-ins are already on the pre-live App; nothing was written.",
    };
  }
  const update = await client.request(`${apiRoot}/preview/app/plugins.json`, {
    method: "POST",
    body: { app: appId, ids: toAdd, revision: before.revision },
  });
  if (!update.revision) throw new Error("Add Plug-ins did not return revision.");
  const after = await client.request(pluginsPath);
  const afterIds = (after.plugins ?? []).map((plugin) => plugin.id);
  const expectedIds = [...beforeIds, ...toAdd].sort();
  if (
    String(after.revision) !== String(update.revision) ||
    !isDeepStrictEqual([...afterIds].sort(), expectedIds)
  ) {
    throw new Error(
      `Plug-in read-back failed. POST revision=${update.revision}; GET revision=${after.revision}. ` +
        "Plug-in lists were omitted from terminal output.",
    );
  }
  return {
    verified: true,
    app: appId,
    revisionBefore: String(before.revision),
    revision: String(after.revision),
    added: toAdd,
    alreadyAdded: config.add.filter((id) => beforeIds.includes(id)),
    totalPlugins: afterIds.length,
    installedCheck,
    note:
      "Plug-ins are staged in preview and have not been deployed. The REST API cannot set plug-in " +
      "settings or remove a plug-in; configure it in the plug-in's settings UI and remove it in the App settings UI.",
  };
}
