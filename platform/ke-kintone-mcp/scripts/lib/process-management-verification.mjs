import assert from "node:assert/strict";

const ASSIGNEE_TYPES = new Set(["ONE", "ALL", "ANY"]);
const ENTITY_TYPES = new Set([
  "USER",
  "GROUP",
  "ORGANIZATION",
  "FIELD_ENTITY",
  "CREATOR",
  "CUSTOM_FIELD",
]);

function normalizeEntity(item) {
  const type = item?.entity?.type;
  const code = type === "CREATOR" ? null : item?.entity?.code;
  return {
    entity: { type, code },
    includeSubs: Boolean(item?.includeSubs),
  };
}

function normalizeState(state) {
  return {
    name: state.name,
    index: String(state.index),
    assignee: {
      type: state.assignee?.type,
      entities: (state.assignee?.entities ?? []).map(normalizeEntity),
    },
  };
}

export function normalizeProcessSettings(settings) {
  const states = Object.values(settings.states ?? {})
    .map(normalizeState)
    .sort(
      (left, right) =>
        Number(left.index) - Number(right.index) ||
        left.name.localeCompare(right.name),
    );
  const actions = (settings.actions ?? []).map((action) => ({
    name: action.name,
    from: action.from,
    to: action.to,
    filterCond: action.filterCond ?? "",
  }));
  return {
    enable: settings.enable === true || settings.enable === "true",
    states,
    actions,
  };
}

export function validateProcessConfig(config) {
  if (typeof config !== "object" || Array.isArray(config) || config === null) {
    throw new Error("Process config must be a JSON object.");
  }
  if ("app" in config || "revision" in config) {
    throw new Error("Process config must not contain app or revision; pass App ID on the command line.");
  }
  if (typeof config.enable !== "boolean") {
    throw new Error("Process config enable must be boolean.");
  }
  if (!config.states || Array.isArray(config.states) || !Object.keys(config.states).length) {
    throw new Error("Process config must contain the complete non-empty states object.");
  }
  if (!Array.isArray(config.actions)) {
    throw new Error("Process config actions must be an array.");
  }

  const desiredNames = new Set();
  const indexes = [];
  for (const [sourceName, state] of Object.entries(config.states)) {
    if (!sourceName || !state?.name || state.name.length > 64) {
      throw new Error("Every state needs a source key and a name of at most 64 characters.");
    }
    if (desiredNames.has(state.name)) throw new Error(`Duplicate state name: ${state.name}.`);
    desiredNames.add(state.name);
    if (!/^\d+$/u.test(String(state.index))) {
      throw new Error(`State ${state.name} index must be a non-negative integer.`);
    }
    indexes.push(Number(state.index));
    if (!ASSIGNEE_TYPES.has(state.assignee?.type)) {
      throw new Error(`State ${state.name} has an invalid assignee type.`);
    }
    if (!Array.isArray(state.assignee.entities)) {
      throw new Error(`State ${state.name} assignee.entities must be an array.`);
    }
    for (const item of state.assignee.entities) {
      const type = item?.entity?.type;
      if (!ENTITY_TYPES.has(type)) {
        throw new Error(`State ${state.name} has an invalid assignee entity type.`);
      }
      if (type !== "CREATOR" && !item.entity.code) {
        throw new Error(`State ${state.name} assignee ${type} requires a code.`);
      }
    }
  }

  indexes.sort((left, right) => left - right);
  assert.deepEqual(
    indexes,
    indexes.map((_, index) => index),
    "State indexes must be contiguous and start at 0.",
  );
  const initialState = Object.values(config.states).find(
    (state) => Number(state.index) === 0,
  );
  if (initialState.assignee.type !== "ONE") {
    throw new Error("The initial state assignee type must be ONE.");
  }
  const firstEntities = initialState.assignee.entities;
  if (firstEntities.length > 0) {
    const only = firstEntities.length === 1 ? firstEntities[0] : null;
    if (only?.entity?.type === "CREATOR") {
      throw new Error(
        `The first status "${initialState.name}" must not use a CREATOR assignee entity: Kintone rejected it live ` +
          "(\"set the Created by field or leave it blank\"). Use FIELD_ENTITY with the App's Created by field code " +
          "(for example \"Creator\"), or leave the first status assignee blank.",
      );
    }
    if (!only || only.entity?.type !== "FIELD_ENTITY" || only.includeSubs === true) {
      throw new Error(
        `The first status "${initialState.name}" assignee must be blank (assignee type ONE with no entities) or exactly one ` +
          "FIELD_ENTITY entity naming the App's Created by field code. Kintone rejects any other first-status assignee.",
      );
    }
  }

  for (const action of config.actions) {
    if (!action?.name || action.name.length > 64) {
      throw new Error("Every action needs a name of at most 64 characters.");
    }
    if (!desiredNames.has(action.from) || !desiredNames.has(action.to)) {
      throw new Error(`Action ${action.name} references an unknown from/to state.`);
    }
    if (
      action.filterCond !== undefined &&
      typeof action.filterCond !== "string"
    ) {
      throw new Error(`Action ${action.name} filterCond must be a string.`);
    }
    const unquoted = (action.filterCond ?? "").replace(/"(?:[^"\\]|\\.)*"/gu, '""');
    if (/(?:^|[^\w.])(?:status|ステータス)[ \t]*(?:=|!=|<|>|in\b|not[ \t]+in\b|like\b|not[ \t]+like\b)/iu.test(unquoted)) {
      throw new Error(
        `Action ${action.name} filterCond must not use the Status field; Kintone does not allow the Status field in action conditions. Move the condition to the source status or a different field.`,
      );
    }
    if (/loginuser[ 	]*[(]/iu.test(action.filterCond ?? "")) {
      throw new Error(
        `Action ${action.name} filterCond must not use LOGINUSER(); Kintone rejects it in action conditions (GAIA_IQ04).`,
      );
    }
  }
  return config;
}

/**
 * Offline signal that a config is clearly a first-enable (or otherwise has only
 * new statuses): none can be proven offline, so this only reports key/name
 * mismatches so the caller can warn or reject once the baseline is known.
 */
export function findStateKeyMismatches(config) {
  return Object.entries(config.states ?? {})
    .filter(([key, state]) => key !== state.name)
    .map(([key, state]) => ({ key, name: state.name }));
}

/**
 * Kintone requires a status that does not exist yet to use its own name as the
 * JSON key. Existing statuses (present in the pre-live settings) may be
 * renamed by keeping their old key. A never-enabled App has states: null, so
 * every status is new and key must equal name.
 */
export function validateNewStateKeys(config, beforeStates) {
  const existingKeys = new Set(Object.keys(beforeStates ?? {}));
  for (const [key, state] of Object.entries(config.states ?? {})) {
    if (!existingKeys.has(key) && key !== state.name) {
      throw new Error(
        `New status key "${key}" must equal its name "${state.name}". Only an existing status may keep its old key when renamed.`,
      );
    }
  }
}

function actionIdentity(action) {
  return `${action.name}\u0000${action.from}\u0000${action.to}`;
}

export function findRemovedWorkflowItems(before, expected) {
  const expectedStateKeys = new Set(Object.keys(expected.states ?? {}));
  const expectedActions = new Set((expected.actions ?? []).map(actionIdentity));
  return {
    states: Object.keys(before.states ?? {}).filter(
      (name) => !expectedStateKeys.has(name),
    ),
    actions: (before.actions ?? [])
      .filter((action) => !expectedActions.has(actionIdentity(action)))
      .map((action) => ({
        name: action.name,
        from: action.from,
        to: action.to,
      })),
  };
}

/**
 * Offline note: the first-status FIELD_ENTITY code cannot be proven to be the
 * Created by field without the App's form fields; it is checked at stage time.
 */
export function firstStatusFieldEntityWarning(config) {
  const first = Object.values(config.states ?? {}).find((state) => Number(state.index) === 0);
  const entity = first?.assignee?.entities?.[0]?.entity;
  return entity?.type === "FIELD_ENTITY"
    ? `Warning: first status assignee field code "${entity.code}" is not verified offline; it must be the App's Created by (CREATOR) field and is checked at stage time.`
    : null;
}

/** Stage-time check: the first-status FIELD_ENTITY must be a CREATOR-type form field. */
export function validateFirstStatusCreatorField(config, properties) {
  const first = Object.values(config.states ?? {}).find((state) => Number(state.index) === 0);
  for (const item of first?.assignee?.entities ?? []) {
    if (item.entity?.type !== "FIELD_ENTITY") continue;
    if (properties?.[item.entity.code]?.type !== "CREATOR") {
      throw new Error(
        `First status assignee field ${item.entity.code} is not the App's Created by (CREATOR) field. ` +
          "Use FIELD_ENTITY with the code of the App's Created by field, or leave the first status blank.",
      );
    }
  }
}

export function validateFieldEntityCodes(config, properties) {
  const knownCodes = new Set(Object.keys(properties ?? {}));
  for (const state of Object.values(config.states ?? {})) {
    for (const item of state.assignee?.entities ?? []) {
      if (
        item.entity?.type === "FIELD_ENTITY" &&
        !knownCodes.has(item.entity.code)
      ) {
        throw new Error(
          `Assignee field code does not exist in the pre-live App: ${item.entity.code}.`,
        );
      }
    }
  }
}

export function verifyProcessSettings({ expected, actual, updateRevision }) {
  if (String(actual.revision) !== String(updateRevision)) {
    throw new Error(
      `Process revision mismatch: PUT returned ${updateRevision}, GET returned ${actual.revision}.`,
    );
  }
  assert.deepEqual(
    normalizeProcessSettings(actual),
    normalizeProcessSettings(expected),
    "Process Management read-back does not match the requested configuration.",
  );
  return {
    revision: String(actual.revision),
    enable: Boolean(actual.enable),
    states: Object.keys(actual.states ?? {}).length,
    actions: (actual.actions ?? []).length,
  };
}
