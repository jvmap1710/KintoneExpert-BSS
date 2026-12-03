import { findViewIndexCollisions, validateViewsConfig } from "./app-settings-stage.mjs";
import { findStateKeyMismatches, validateNewStateKeys } from "./process-management-verification.mjs";

/**
 * Read-only baseline check run by authorize:write. Returns warning strings.
 * Process: a status key/name mismatch for a status that is new is rejected
 * (throws) when the baseline is readable; when it cannot be read, a warning is
 * returned instead because only the baseline can prove a status is new.
 * Views: index collisions with existing views are reported as warnings.
 */
export async function checkBaselineBeforeAuthorization({ kind, config, client, apiRoot, appId }) {
  const warnings = [];
  if (kind === "process") {
    const mismatches = findStateKeyMismatches(config);
    if (!mismatches.length) return warnings;
    let before = null;
    try {
      before = client ? await client.request(`${apiRoot}/preview/app/status.json?app=${appId}&lang=default`) : null;
    } catch {
      before = null;
    }
    if (before) {
      validateNewStateKeys(config, before.states); // throws on mismatch for new states
      return warnings;
    }
    warnings.push(
      `Could not read the current Process Management baseline; status key/name mismatch(es) ${mismatches
        .map((item) => `"${item.key}" -> "${item.name}"`)
        .join(", ")} will be rejected by process:stage for any status that is new (first enable: every status).`,
    );
  } else if (kind === "views") {
    let before = null;
    try {
      before = client ? await client.request(`${apiRoot}/preview/app/views.json?app=${appId}&lang=default`) : null;
    } catch {
      before = null;
    }
    if (!before) {
      warnings.push(
        'Could not read current views, so index collisions are unchecked. Enabling a workflow adds the built-in "(Assigned to me)" view at index 0; a new view at index 0 will fail in views:stage.',
      );
    } else {
      const parsed = validateViewsConfig(structuredClone(config));
      for (const hit of findViewIndexCollisions(before.views, parsed)) {
        warnings.push(
          `View "${hit.name}" uses index ${hit.index}, already occupied by "${hit.occupiedBy}"; views:stage will fail. Next free index: ${hit.nextFreeIndex}.`,
        );
      }
    }
  }
  return warnings;
}
