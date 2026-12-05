const TERMINAL = new Set(["SUCCESS", "FAIL", "CANCEL"]);
export const DEPLOY_TIMEOUT_MS = 300_000;
const POLL_MAX_MS = 10_000;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readRevision(client, path) {
  const data = await client.request(path);
  return data?.revision === undefined || data?.revision === null ? null : String(data.revision);
}

/**
 * Guarded deploy of pre-live App settings to the live App.
 * Reads each App's current preview revision first and deploys exactly that revision, so a
 * concurrent change makes Kintone refuse the deploy instead of releasing something unreviewed.
 * Never sends `revert` (that would discard the staged changes). `client` must be created with
 * the app.deploy mutation context.
 */
export async function deployApps({
  client,
  apps,
  pollIntervalMs = 1000,
  timeoutMs = DEPLOY_TIMEOUT_MS,
  wait = sleep,
  now = Date.now,
}) {
  const ids = [...new Set(apps.map(String))];
  if (!ids.length || !ids.every((id) => /^[1-9]\d*$/u.test(id))) {
    throw new Error("Deploy needs one or more positive App ids.");
  }
  const entries = [];
  for (const id of ids) {
    const preview = await readRevision(client, `/k/v1/preview/app/settings.json?app=${id}`);
    if (preview === null) throw new Error(`Could not read the pre-live revision of App ${id}; nothing was deployed.`);
    // Best effort: the live App may not exist yet or the read may be refused; this is informational only.
    const live = await readRevision(client, `/k/v1/app/settings.json?app=${id}`).catch(() => null);
    entries.push({ app: id, previewRevision: preview, liveRevision: live });
  }
  await client.request("/k/v1/preview/app/deploy.json", {
    method: "POST",
    body: { apps: entries.map(({ app, previewRevision }) => ({ app, revision: previewRevision })) },
  });
  const statuses = await pollDeployStatus({ client, ids, entries, pollIntervalMs, timeoutMs, wait, now });
  const results = entries.map((entry) => ({ ...entry, status: statuses.get(entry.app) }));
  return { ok: results.every((item) => item.status === "SUCCESS"), results };
}

/**
 * Preview revert: discards the staged (not yet deployed) changes of the listed Apps. Never deploys.
 * `client` must be created with an app.revert mutation context (the guard only allows this exact body).
 */
export async function revertApps({ client, apps, pollIntervalMs = 1000, timeoutMs = DEPLOY_TIMEOUT_MS, wait = sleep, now = Date.now }) {
  const ids = [...new Set(apps.map(String))];
  if (!ids.length || !ids.every((id) => /^[1-9]\d*$/u.test(id))) throw new Error("Revert needs one or more positive App ids.");
  await client.request("/k/v1/preview/app/deploy.json", { method: "POST", body: { apps: ids.map((app) => ({ app })), revert: true } });
  const entries = ids.map((app) => ({ app }));
  const statuses = await pollDeployStatus({ client, ids, entries, pollIntervalMs, timeoutMs, wait, now });
  const results = entries.map((entry) => ({ ...entry, status: statuses.get(entry.app) }));
  return { ok: results.every((item) => item.status === "SUCCESS"), results };
}

// Poll deploy.json until every App is final. Backoff pollIntervalMs x2 up to 10 s; a timeout is NOT success.
async function pollDeployStatus({ client, ids, entries, pollIntervalMs, timeoutMs, wait, now }) {
  const query = ids.map((id, index) => `apps[${index}]=${id}`).join("&");
  const deadline = now() + timeoutMs;
  let statuses = new Map();
  for (let attempt = 0; ; attempt += 1) {
    const data = await client.request(`/k/v1/preview/app/deploy.json?${query}`);
    statuses = new Map((data?.apps ?? []).map((item) => [String(item.app), String(item.status)]));
    if (ids.every((id) => TERMINAL.has(statuses.get(id)))) return statuses;
    if (now() >= deadline) {
      const pending = ids.filter((id) => !TERMINAL.has(statuses.get(id)));
      const error = new Error(
        `Deploy status for App ${pending.join(", ")} was still not final after ${Math.round(timeoutMs / 1000)} seconds. ` +
          "The deploy may still be running: read the status again (GET /k/v1/preview/app/deploy.json) or check the App in Kintone before any retry.",
      );
      error.code = "DEPLOY_TIMEOUT";
      error.results = entries.map((entry) => ({ ...entry, status: statuses.get(entry.app) ?? "UNKNOWN" }));
      throw error;
    }
    await wait(Math.min(POLL_MAX_MS, pollIntervalMs * 2 ** attempt));
  }
}
