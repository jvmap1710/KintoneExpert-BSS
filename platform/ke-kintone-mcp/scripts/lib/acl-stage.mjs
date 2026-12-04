import { isDeepStrictEqual } from "node:util";
import { assertQuerySanity, sha256Hex } from "./app-settings-stage.mjs";

/**
 * Guarded staging logic for App, field and record permissions (ACL).
 *
 * Kintone's Update ... Permissions calls REPLACE the whole `rights` array, so
 * this module always works on the pre-live baseline: it merges the desired
 * entries into it, preserves every unlisted entry unchanged, gates removals,
 * and refuses results that lock out App management or silently broaden
 * "Everyone". Pure helpers plus one orchestration function; nothing here
 * deploys an App (deploy stays on the MCP channel).
 *
 * Endpoints (no `lang` parameter):
 *   app    GET/PUT /k/v1/preview/app/acl.json     live: /k/v1/app/acl.json
 *   field  GET/PUT /k/v1/preview/field/acl.json   live: /k/v1/field/acl.json
 *   record GET/PUT /k/v1/preview/record/acl.json  live: /k/v1/record/acl.json
 *
 * Flat item model (one item per entity entry):
 *   app    { entity, appEditable, recordViewable, recordAddable, recordEditable,
 *            recordDeletable, recordImportable, recordExportable, includeSubs }
 *   field  { code, entity, accessibility READ|WRITE|NONE, includeSubs }
 *   record { filterCond, entity, viewable, editable, deletable, includeSubs }
 * The merge key is the entity (app), field code + entity (field) or
 * filterCond + entity (record). ACL order matters (first matching entry wins):
 * existing entries keep their relative order; a new entry goes where its
 * placement says (`position: "top"` / `before`), by default immediately before
 * `GROUP everyone` when that exists in the same list, else appended (a new
 * record rule is appended unless the config places it).
 */

export const ACL_KINDS = Object.freeze({
  app: {
    operation: "app-acl.stage",
    segment: "app/acl",
    entityTypes: ["USER", "GROUP", "ORGANIZATION", "CREATOR"],
    limitsList: "entities",
    limitsRemoved: "removedEntities",
  },
  field: {
    operation: "field-acl.stage",
    segment: "field/acl",
    entityTypes: ["USER", "GROUP", "ORGANIZATION", "FIELD_ENTITY"],
    limitsList: "rights",
    limitsRemoved: "removedRights",
  },
  record: {
    operation: "record-acl.stage",
    segment: "record/acl",
    entityTypes: ["USER", "GROUP", "ORGANIZATION", "FIELD_ENTITY"],
    limitsList: "rights",
    limitsRemoved: "removedRights",
  },
});

export function aclKindForOperation(operation) {
  return Object.keys(ACL_KINDS).find((kind) => ACL_KINDS[kind].operation === operation) ?? null;
}

const APP_PERMISSIONS = [
  "appEditable",
  "recordViewable",
  "recordAddable",
  "recordEditable",
  "recordDeletable",
  "recordImportable",
  "recordExportable",
];
const RECORD_PERMISSIONS = ["viewable", "editable", "deletable"];
const ACCESSIBILITY = new Set(["READ", "WRITE", "NONE"]);
const APP_BROADENING = ["appEditable", "recordEditable", "recordDeletable"];
const MAX_ITEMS = 200;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertKeys(label, value, allowed) {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length) throw new Error(`${label} has unsupported properties: ${extra.join(", ")}.`);
}

export function entityKey(entity) {
  return `${entity.type}:${entity.code ?? ""}`;
}

export function isEveryone(entity) {
  return entity?.type === "GROUP" && entity.code === "everyone";
}

function normalizeEntity(kind, label, entity) {
  if (!isPlainObject(entity)) throw new Error(`${label} needs an entity object with type and code.`);
  assertKeys(`${label} entity`, entity, ["type", "code"]);
  if (!ACL_KINDS[kind].entityTypes.includes(entity.type)) {
    throw new Error(`${label} entity type must be one of ${ACL_KINDS[kind].entityTypes.join(", ")}.`);
  }
  if (entity.type === "CREATOR") {
    if (entity.code !== undefined && entity.code !== null) {
      throw new Error(`${label} CREATOR entity must not have a code.`);
    }
    return { type: "CREATOR", code: null };
  }
  if (typeof entity.code !== "string" || !entity.code.trim() || entity.code.length > 128) {
    throw new Error(`${label} entity needs the exact user/group/organization/field code (1 to 128 characters).`);
  }
  return { type: entity.type, code: entity.code };
}

const bool = (value) => value === true;

function requireBooleans(label, entry, names) {
  for (const name of names) {
    if (entry[name] !== undefined && typeof entry[name] !== "boolean") {
      throw new Error(`${label} ${name} must be true or false.`);
    }
  }
  if (entry.includeSubs !== undefined && typeof entry.includeSubs !== "boolean") {
    throw new Error(`${label} includeSubs must be true or false.`);
  }
}

/** Normalize one flat item (config or API shape) to the canonical key order. Throws on invalid input. */
export function normalizeItem(kind, raw, label = "ACL entry", { checkQuery = true } = {}) {
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  const entity = normalizeEntity(kind, label, raw.entity);
  const includeSubs = bool(raw.includeSubs);
  if (kind === "app") {
    requireBooleans(label, raw, APP_PERMISSIONS);
    const item = { entity };
    for (const name of APP_PERMISSIONS) item[name] = bool(raw[name]);
    item.includeSubs = includeSubs;
    return item;
  }
  if (kind === "field") {
    if (typeof raw.code !== "string" || !raw.code.trim()) throw new Error(`${label} needs a field code.`);
    if (!ACCESSIBILITY.has(raw.accessibility)) {
      throw new Error(`${label} accessibility must be READ, WRITE or NONE.`);
    }
    requireBooleans(label, raw, []);
    return { code: raw.code, entity, accessibility: raw.accessibility, includeSubs };
  }
  if (typeof raw.filterCond !== "string") throw new Error(`${label} needs a filterCond string ("" for all records).`);
  if (checkQuery) assertQuerySanity(label, raw.filterCond);
  requireBooleans(label, raw, RECORD_PERMISSIONS);
  const item = { filterCond: raw.filterCond, entity };
  for (const name of RECORD_PERMISSIONS) item[name] = bool(raw[name]);
  item.includeSubs = includeSubs;
  return item;
}

export function itemKey(kind, item) {
  if (kind === "app") return entityKey(item.entity);
  if (kind === "field") return `${item.code}|${entityKey(item.entity)}`;
  return `${item.filterCond}|${entityKey(item.entity)}`;
}

function removalKey(kind, raw, label) {
  if (kind === "app") {
    return entityKey(normalizeEntity(kind, label, raw));
  }
  if (!isPlainObject(raw)) throw new Error(`${label} must be an object.`);
  assertKeys(label, raw, [kind === "field" ? "code" : "filterCond", "entity"]);
  const entity = normalizeEntity(kind, label, raw.entity);
  if (kind === "field") {
    if (typeof raw.code !== "string" || !raw.code.trim()) throw new Error(`${label} needs a field code.`);
    return `${raw.code}|${entityKey(entity)}`;
  }
  if (typeof raw.filterCond !== "string") throw new Error(`${label} needs the exact filterCond of the rule.`);
  return `${raw.filterCond}|${entityKey(entity)}`;
}

/** Flatten an API/baseline `rights` array to normalized flat items (keeps order). */
export function flattenRights(kind, rights) {
  const items = [];
  for (const right of rights ?? []) {
    if (kind === "app") {
      items.push(normalizeItem("app", right, "Existing app ACL entry"));
    } else if (kind === "field") {
      for (const sub of right.entities ?? []) {
        items.push(
          normalizeItem("field", { code: right.code, ...sub }, "Existing field ACL entry"),
        );
      }
    } else {
      for (const sub of right.entities ?? []) {
        items.push(
          normalizeItem("record", { filterCond: right.filterCond ?? "", ...sub }, "Existing record ACL entry", { checkQuery: false }),
        );
      }
    }
  }
  return items;
}

/** Group flat items back to the API `rights` array (first-appearance order). */
export function groupRights(kind, items) {
  if (kind === "app") return items.map((item) => structuredClone(item));
  const groups = new Map();
  const groupKey = kind === "field" ? "code" : "filterCond";
  for (const item of items) {
    const { [groupKey]: key, ...entry } = item;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  return [...groups].map(([key, entities]) => ({ [groupKey]: key, entities }));
}

function assertUniqueKeys(kind, items, label) {
  const seen = new Set();
  for (const item of items) {
    const key = itemKey(kind, item);
    if (seen.has(key)) throw new Error(`${label} lists the same entry twice: ${key}.`);
    seen.add(key);
  }
}

/** Validate a desired-ACL config file: { rights: [...], remove: [...] }. Returns the canonical flat config. */
export function validateAclConfig(kind, config) {
  if (!ACL_KINDS[kind]) throw new Error(`Unknown ACL kind: ${kind}.`);
  if (!isPlainObject(config)) throw new Error("ACL config must be a JSON object.");
  assertKeys("ACL config", config, ["rights", "remove"]);
  const rights = config.rights ?? [];
  const remove = config.remove ?? [];
  if (!Array.isArray(rights) || !Array.isArray(remove)) {
    throw new Error("ACL config rights and remove must be arrays.");
  }
  if (!rights.length && !remove.length) throw new Error("ACL config needs at least one entry in rights or remove.");
  let items;
  const placements = [];
  const splitPlacement = (label, entry, ruleLevel) => {
    const { before, position, ...rest } = entry;
    const none = { ...rest };
    if (before === undefined && position === undefined) return { rest: none, value: null };
    if (before !== undefined && position !== undefined) {
      throw new Error(`${label} may use either before or position, not both.`);
    }
    if (position !== undefined) {
      if (position !== "top") throw new Error(`${label} position must be "top".`);
      return { rest: none, value: "top" };
    }
    if (ruleLevel) {
      if (typeof before !== "string") throw new Error(`${label} before must be the filterCond of another rule.`);
      return { rest: none, value: `before:${before}` };
    }
    return { rest: none, value: `before:${entityKey(normalizeEntity(kind, `${label} before`, before))}` };
  };
  if (kind === "app") {
    items = rights.map((raw, index) => {
      if (!isPlainObject(raw)) throw new Error(`rights[${index}] must be an object.`);
      const { rest, value } = splitPlacement(`rights[${index}]`, raw, false);
      placements.push({ entity: value, rule: null });
      return normalizeItem("app", rest, `rights[${index}]`);
    });
  } else {
    items = [];
    const groupKey = kind === "field" ? "code" : "filterCond";
    rights.forEach((group, index) => {
      const label = `rights[${index}]`;
      if (!isPlainObject(group)) throw new Error(`${label} must be an object.`);
      assertKeys(label, group, kind === "record" ? [groupKey, "entities", "before", "position"] : [groupKey, "entities"]);
      if (!Array.isArray(group.entities) || !group.entities.length) {
        throw new Error(`${label} needs a non-empty entities array.`);
      }
      const rule = kind === "record" ? splitPlacement(label, group, true).value : null;
      group.entities.forEach((raw, sub) => {
        if (!isPlainObject(raw)) throw new Error(`${label}.entities[${sub}] must be an object.`);
        const { rest, value } = splitPlacement(`${label}.entities[${sub}]`, raw, false);
        placements.push({ entity: value, rule });
        items.push(normalizeItem(kind, { [groupKey]: group[groupKey], ...rest }, `${label}.entities[${sub}]`));
      });
    });
  }
  if (items.length + remove.length > MAX_ITEMS) throw new Error(`ACL config is limited to ${MAX_ITEMS} entries.`);
  assertUniqueKeys(kind, items, "ACL config");
  const removeKeys = remove.map((entry, index) => removalKey(kind, entry, `remove[${index}]`));
  if (new Set(removeKeys).size !== removeKeys.length) throw new Error("ACL config lists the same removal twice.");
  const listed = new Set(items.map((item) => itemKey(kind, item)));
  for (const key of removeKeys) {
    if (listed.has(key)) throw new Error(`ACL config both sets and removes the same entry: ${key}.`);
  }
  return { kind, items, placements, remove: removeKeys.sort() };
}

// The hash binds the entries in config order, their placement rules (null = default, "top", or "before:<key>")
// and the sorted removals. The final order is a deterministic function of these and the baseline.
function canonicalConfig(kind, items, placements, removedKeys) {
  return { kind, rights: items, placements, remove: [...removedKeys].sort() };
}

export function aclConfigHash(kind, config) {
  const parsed = validateAclConfig(kind, config);
  return sha256Hex(JSON.stringify(canonicalConfig(kind, parsed.items, parsed.placements, parsed.remove)));
}

/** Limits object bound into the authorization record for an ACL config. */
export function buildAclLimits(kind, config, { broadenedEveryone = [] } = {}) {
  const parsed = validateAclConfig(kind, config);
  const spec = ACL_KINDS[kind];
  if (!Array.isArray(broadenedEveryone) || !broadenedEveryone.every((token) => typeof token === "string" && token)) {
    throw new Error("broadenedEveryone must be an array of strings.");
  }
  return {
    configSha256: sha256Hex(JSON.stringify(canonicalConfig(kind, parsed.items, parsed.placements, parsed.remove))),
    [spec.limitsList]: parsed.items.map((item) => itemKey(kind, item)),
    placements: parsed.placements,
    [spec.limitsRemoved]: [...parsed.remove],
    broadenedEveryone: [...broadenedEveryone].sort(),
  };
}

export function validateAclLimits(kind, limits) {
  const spec = ACL_KINDS[kind];
  const list = (value) => Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry);
  return (
    /^[a-f0-9]{64}$/u.test(limits.configSha256 ?? "") &&
    list(limits[spec.limitsList]) &&
    Array.isArray(limits.placements) &&
    limits.placements.length === limits[spec.limitsList].length &&
    limits.placements.every(
      (entry) =>
        isPlainObject(entry) &&
        [entry.entity, entry.rule].every((value) => value === null || (typeof value === "string" && value)),
    ) &&
    list(limits[spec.limitsRemoved]) &&
    list(limits.broadenedEveryone)
  );
}

/** Field codes of field ACL entries must exist in the pre-live form. */
export function validateAclFields(config, properties) {
  const known = new Set(Object.keys(properties ?? {}));
  const insideTable = new Map();
  for (const [tableCode, property] of Object.entries(properties ?? {})) {
    if (property?.type === "SUBTABLE") {
      for (const innerCode of Object.keys(property.fields ?? {})) insideTable.set(innerCode, tableCode);
    }
  }
  for (const item of config.items) {
    if (item.code !== undefined && !known.has(item.code) && insideTable.has(item.code)) {
      throw new Error(
        `Field "${item.code}" is inside the table "${insideTable.get(item.code)}". Kintone field permissions do not support fields inside a table, so no field permission was written. ` +
          "Remove it from the field permission config, or move the field out of the table, or control access with record or App permissions.",
      );
    }
    if (item.code !== undefined && !known.has(item.code)) {
      throw new Error(`Field ACL references a field that does not exist in the pre-live App: ${item.code}.`);
    }
  }
}

/**
 * Merge desired items into the baseline. Kintone evaluates ACL entries in order
 * (the first matching entry wins), so position matters:
 * - unlisted baseline items are preserved unchanged and keep their relative order;
 * - listed existing items are replaced in place (a placement on them is an error);
 * - a NEW entry goes where its placement says: \`position: "top"\` (top of its
 *   list), \`before\` (an entity, or for a new record rule a filterCond), or, by
 *   default, immediately before \`GROUP everyone\` when that entry exists in the
 *   same list (a restrictive entry below Everyone would never apply), else
 *   appended. A new record rule is appended unless the config places it;
 * - \`remove\` keys are deleted.
 * "List" = the App ACL, the entities of one field, or the entities of one record rule.
 */
export function mergeAcl(kind, baselineRights, config) {
  const baseline = flattenRights(kind, baselineRights);
  assertUniqueKeys(kind, baseline, "The pre-live ACL");
  const baselineKeys = new Set(baseline.map((item) => itemKey(kind, item)));
  for (const key of config.remove) {
    if (!baselineKeys.has(key)) throw new Error(`remove names an ACL entry that does not exist in the pre-live App: ${key}.`);
  }
  const placements = config.placements ?? config.items.map(() => ({ entity: null, rule: null }));
  const groupName = (item) => (kind === "app" ? "" : kind === "field" ? item.code : item.filterCond);
  const desired = new Map(config.items.map((item, index) => [itemKey(kind, item), { item, placement: placements[index] }]));
  const removed = new Set(config.remove);
  const groups = [];
  const findGroup = (name) => groups.find((group) => group.name === name);
  const added = [];
  const updated = [];
  const unchanged = [];
  const preserved = [];
  const placed = [];
  for (const item of baseline) {
    const key = itemKey(kind, item);
    if (removed.has(key)) continue;
    let group = findGroup(groupName(item));
    if (!group) {
      group = { name: groupName(item), items: [] };
      groups.push(group);
    }
    if (desired.has(key)) {
      const { item: next, placement } = desired.get(key);
      if (placement.entity || placement.rule) {
        throw new Error(`before/position only apply to new entries; ${key} already exists and keeps its position.`);
      }
      (isDeepStrictEqual(item, next) ? unchanged : updated).push(key);
      group.items.push(next);
    } else {
      preserved.push(key);
      group.items.push(item);
    }
  }
  const newGroups = new Set();
  const topCount = new Map();
  let ruleTop = 0;
  config.items.forEach((item, index) => {
    const key = itemKey(kind, item);
    if (baselineKeys.has(key)) return;
    const { entity, rule } = placements[index];
    const name = groupName(item);
    let group = findGroup(name);
    if (!group) {
      group = { name, items: [] };
      let at = groups.length;
      if (rule === "top") {
        at = ruleTop;
        ruleTop += 1;
      } else if (rule?.startsWith("before:")) {
        at = groups.findIndex((candidate) => candidate.name === rule.slice(7));
        if (at < 0) throw new Error(`New rule "${name}" is placed before a rule that does not exist: ${rule.slice(7)}.`);
      }
      groups.splice(at, 0, group);
      newGroups.add(name);
    } else if (rule && !newGroups.has(name)) {
      throw new Error(`Rule placement only applies to a new rule; "${name}" already exists and keeps its position.`);
    }
    let at;
    let how;
    if (entity === "top") {
      at = topCount.get(name) ?? 0;
      topCount.set(name, at + 1);
      how = "top";
    } else if (entity?.startsWith("before:")) {
      at = group.items.findIndex((candidate) => entityKey(candidate.entity) === entity.slice(7));
      if (at < 0) throw new Error(`Entry ${key} is placed before an entity that is not in the same list: ${entity.slice(7)}.`);
      how = entity;
    } else {
      const everyoneAt = group.items.findIndex((candidate) => isEveryone(candidate.entity));
      if (everyoneAt >= 0 && !isEveryone(item.entity)) {
        at = everyoneAt;
        how = "default: immediately before GROUP everyone";
      } else {
        at = group.items.length;
        how = "default: appended";
      }
    }
    group.items.splice(at, 0, item);
    added.push(key);
    placed.push({ key, placement: how });
  });
  const merged = groups.flatMap((group) => group.items);
  return {
    items: merged,
    rights: groupRights(kind, merged),
    added,
    updated,
    unchanged,
    preserved,
    removed: [...config.remove],
    placed,
    finalOrder: merged.map((item) => itemKey(kind, item)),
  };
}

/**
 * The result must keep App management. With a known running account (login
 * name = user code): if the baseline gave it a direct management entry, that
 * entry must stay. Otherwise (access through a group/organization/creator, or
 * the code is unknown) at least one existing management entry must be kept.
 */
export function assertAppManagement({ baselineItems, resultItems, actingUser }) {
  const managing = (items) => items.filter((item) => item.appEditable);
  if (!managing(resultItems).length) {
    throw new Error(
      "The resulting App ACL leaves no entity with App management (appEditable); refusing to lock everyone out of App settings.",
    );
  }
  const me = typeof actingUser === "string" ? actingUser.trim().toLowerCase() : "";
  const direct = (item) => me && item.entity.type === "USER" && String(item.entity.code).toLowerCase() === me;
  const baselineDirect = baselineItems.find((item) => direct(item) && item.appEditable);
  if (baselineDirect) {
    if (!resultItems.some((item) => direct(item) && item.appEditable)) {
      throw new Error(
        "The resulting App ACL drops App management for the running account; refusing to remove the access this change is staged with.",
      );
    }
    return;
  }
  const baselineManagers = new Set(managing(baselineItems).map((item) => entityKey(item.entity)));
  if (
    baselineManagers.size &&
    !managing(resultItems).some((item) => baselineManagers.has(entityKey(item.entity)))
  ) {
    throw new Error(
      "The resulting App ACL removes every existing App-management entry, so the running account's management cannot be confirmed; keep at least one existing management entry.",
    );
  }
}

/** Tokens describing where the result broadens Everyone (GROUP everyone) relative to the baseline. */
export function findEveryoneBroadening(kind, baselineItems, resultItems) {
  const tokens = [];
  const pick = (items, predicate) => items.filter((item) => isEveryone(item.entity) && predicate(item));
  if (kind === "app") {
    const before = baselineItems.find((item) => isEveryone(item.entity));
    for (const item of pick(resultItems, () => true)) {
      for (const name of APP_BROADENING) if (item[name] && !before?.[name]) tokens.push(name);
    }
  } else if (kind === "field") {
    for (const item of pick(resultItems, (entry) => entry.accessibility === "WRITE")) {
      const before = baselineItems.find((entry) => isEveryone(entry.entity) && entry.code === item.code);
      if (before?.accessibility !== "WRITE") tokens.push(`${item.code}:WRITE`);
    }
  } else {
    for (const item of pick(resultItems, () => true)) {
      const before = baselineItems.find(
        (entry) => isEveryone(entry.entity) && entry.filterCond === item.filterCond,
      );
      for (const name of ["editable", "deletable"]) {
        if (item[name] && !before?.[name]) tokens.push(`${item.filterCond}:${name}`);
      }
    }
  }
  return [...new Set(tokens)].sort();
}

export function assertEveryoneBroadening({ kind, baselineItems, resultItems, limits }) {
  const allowed = new Set(limits.broadenedEveryone ?? []);
  const unlisted = findEveryoneBroadening(kind, baselineItems, resultItems).filter((token) => !allowed.has(token));
  if (unlisted.length) {
    throw new Error(
      `The change would broaden Everyone (GROUP everyone) to edit/delete/manage (${unlisted.join(", ")}) without that being listed in the authorization limits (broadenedEveryone). No write was made.`,
    );
  }
}

/** Pure check applied by the mutation guard to an ACL PUT body. */
export function assertAclMutation({ kind, limits, baseline, body, actingUser }) {
  const spec = ACL_KINDS[kind];
  if (!baseline || !Array.isArray(baseline.rights)) {
    throw new Error(`${kind[0].toUpperCase()}${kind.slice(1)} ACL update needs the current pre-live ${kind} ACL read first (GET without lang).`);
  }
  if (
    !isDeepStrictEqual(Object.keys(body).sort(), ["app", "revision", "rights"]) ||
    String(body.revision) !== String(baseline.revision) ||
    !Array.isArray(body.rights)
  ) {
    throw new Error("ACL update needs the current read-back revision and exactly app, revision and rights.");
  }
  const baselineItems = flattenRights(kind, baseline.rights);
  const resultItems = flattenRights(kind, body.rights);
  assertUniqueKeys(kind, baselineItems, "The pre-live ACL");
  assertUniqueKeys(kind, resultItems, "The ACL update");
  const baselineByKey = new Map(baselineItems.map((item) => [itemKey(kind, item), item]));
  const resultByKey = new Map(resultItems.map((item) => [itemKey(kind, item), item]));

  const removed = [...baselineByKey.keys()].filter((key) => !resultByKey.has(key)).sort();
  if (!isDeepStrictEqual(removed, [...limits[spec.limitsRemoved]].sort())) {
    throw new Error(`ACL update would remove entries that differ from the authorized ${spec.limitsRemoved}.`);
  }
  const listed = limits[spec.limitsList];
  const desired = [];
  for (const key of listed) {
    if (!resultByKey.has(key)) throw new Error("ACL update omits an entry named in the authorization.");
    desired.push(resultByKey.get(key));
  }
  const canonical = canonicalConfig(kind, desired, limits.placements, limits[spec.limitsRemoved]);
  if (sha256Hex(JSON.stringify(canonical)) !== limits.configSha256) {
    throw new Error("ACL settings do not match the authorized configuration hash.");
  }
  const listedSet = new Set(listed);
  for (const [key, item] of resultByKey) {
    if (listedSet.has(key)) continue;
    if (!baselineByKey.has(key) || !isDeepStrictEqual(item, baselineByKey.get(key))) {
      throw new Error("ACL update would add or alter an entry outside the authorized entries.");
    }
  }
  // Order is meaningful: the body must be exactly the baseline merged with the authorized entries
  // (existing entries keep their relative order; new ones sit where the authorized placement rules put them).
  const expected = mergeAcl(kind, baseline.rights, {
    items: desired,
    placements: limits.placements,
    remove: [...limits[spec.limitsRemoved]].sort(),
  });
  if (!isDeepStrictEqual(groupRights(kind, resultItems), expected.rights)) {
    throw new Error("ACL update does not equal the baseline merged with the authorized entries; order or grouping differs.");
  }
  if (kind === "app") assertAppManagement({ baselineItems, resultItems, actingUser });
  assertEveryoneBroadening({ kind, baselineItems, resultItems, limits });
}

export function verifyAcl({ kind, expectedRights, actual, updateRevision }) {
  if (String(actual.revision) !== String(updateRevision)) {
    throw new Error(`ACL revision mismatch: PUT returned ${updateRevision}, GET returned ${actual.revision}.`);
  }
  const expectedItems = flattenRights(kind, expectedRights);
  const actualItems = flattenRights(kind, actual.rights);
  if (!isDeepStrictEqual(actualItems, expectedItems)) {
    throw new Error("ACL read-back does not match the requested configuration.");
  }
  return { revision: String(actual.revision), entries: actualItems.length };
}

export async function stageAcl({
  client,
  apiRoot,
  appId,
  kind,
  rawConfig,
  limits,
  allowRemovals = false,
  actingUser,
}) {
  const spec = ACL_KINDS[kind];
  if (!spec) throw new Error(`Unknown ACL kind: ${kind}.`);
  const config = validateAclConfig(kind, rawConfig);
  const expected = buildAclLimits(kind, rawConfig);
  if (
    limits.configSha256 !== expected.configSha256 ||
    !isDeepStrictEqual(limits[spec.limitsList], expected[spec.limitsList]) ||
    !isDeepStrictEqual(limits.placements, expected.placements)
  ) {
    throw new Error("ACL configuration does not match the user-approved authorization hash.");
  }
  const aclPath = `${apiRoot}/preview/${spec.segment}.json?app=${appId}`;
  const before = await client.request(aclPath);
  if (kind === "field") {
    const form = await client.request(`${apiRoot}/preview/app/form/fields.json?app=${appId}&lang=default`);
    validateAclFields(config, form.properties);
  }
  const plan = mergeAcl(kind, before.rights, config);
  if (!isDeepStrictEqual([...plan.removed].sort(), [...limits[spec.limitsRemoved]].sort())) {
    throw new Error(`ACL removals do not match the exact ${spec.limitsRemoved} in the authorization record.`);
  }
  if (plan.removed.length && !allowRemovals) {
    throw new Error(
      "The requested change removes existing ACL entries. Refusing the write without --allow-removals. Removal details were omitted from terminal output.",
    );
  }
  const baselineItems = flattenRights(kind, before.rights);
  if (kind === "app") assertAppManagement({ baselineItems, resultItems: plan.items, actingUser });
  assertEveryoneBroadening({ kind, baselineItems, resultItems: plan.items, limits });
  const update = await client.request(`${apiRoot}/preview/${spec.segment}.json`, {
    method: "PUT",
    body: { app: appId, revision: before.revision, rights: plan.rights },
  });
  if (!update.revision) throw new Error("Update ACL did not return revision.");
  const after = await client.request(aclPath);
  let verification;
  try {
    verification = verifyAcl({ kind, expectedRights: plan.rights, actual: after, updateRevision: update.revision });
  } catch {
    throw new Error(
      `ACL read-back failed. PUT revision=${update.revision}; GET revision=${after.revision}. ` +
        "ACL entries were omitted from terminal output.",
    );
  }
  return {
    verified: true,
    app: appId,
    kind,
    revisionBefore: String(before.revision),
    added: plan.added,
    updated: plan.updated,
    unchanged: plan.unchanged,
    preserved: plan.preserved,
    removed: plan.removed,
    placed: plan.placed,
    finalOrder: plan.finalOrder,
    placementRule:
      "New entries without before/position are inserted immediately before GROUP everyone when it exists in the same list, otherwise appended; existing entries keep their relative order.",
    ...verification,
    note: "Permissions are staged in preview and have not been deployed. Deploy through the Kintone MCP after approval.",
  };
}
