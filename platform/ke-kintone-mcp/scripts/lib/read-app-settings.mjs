// Read-only readers for App views, reports and plug-ins (GET only; no authorization needed).
const KINDS = {
  views: { file: "views.json", key: "views", lang: true },
  reports: { file: "reports.json", key: "reports", lang: true },
  plugins: { file: "plugins.json", key: "plugins", lang: false },
};

export async function readAppSettings({ client, kind, appId, guestSpaceId = null, preview = false }) {
  const spec = KINDS[kind];
  if (!spec) throw new Error(`Unknown settings kind: ${kind}.`);
  if (!/^[1-9]\d*$/u.test(String(appId ?? ""))) throw new Error("App ID must be a positive integer.");
  const root = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
  const scope = preview ? "preview/app" : "app";
  const query = `app=${appId}${spec.lang ? "&lang=default" : ""}`;
  const data = await client.request(`${root}/${scope}/${spec.file}?${query}`);
  const raw = data[spec.key] ?? (kind === "plugins" ? [] : {});
  let items;
  if (Array.isArray(raw)) {
    items = raw;
  } else {
    items = Object.entries(raw).map(([name, value]) => ({ name, ...value }));
    items.sort((left, right) => Number(left.index) - Number(right.index));
  }
  return {
    app: String(appId),
    guestSpace: guestSpaceId ?? null,
    source: preview ? "preview" : "live",
    revision: data.revision === undefined ? null : String(data.revision),
    count: items.length,
    [spec.key]: items,
  };
}

// Installed plug-ins (tenant level): GET /k/v1/plugins.json, paginated. Usually needs a Kintone administrator.
export async function listInstalledPlugins(client) {
  const installed = [];
  for (let offset = 0; ; offset += 100) {
    const page = await client.request(`/k/v1/plugins.json?limit=100&offset=${offset}`);
    const plugins = page.plugins ?? [];
    installed.push(...plugins);
    if (plugins.length < 100) return installed;
  }
}

export async function readInstalledPlugins({ client }) {
  let plugins;
  try {
    plugins = await listInstalledPlugins(client);
  } catch (error) {
    if (error?.status === 403) {
      throw new Error(
        "Listing installed plug-ins (GET /k/v1/plugins.json) was denied with HTTP 403: it needs a Kintone " +
          "administrator login. Use an administrator account or ask an administrator for the plug-in IDs " +
          "(System Administration > Plug-ins). Do not scrape the Add plug-in page. No write was made.",
      );
    }
    throw error;
  }
  const items = plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name ?? null,
    version: plugin.version === undefined ? null : String(plugin.version),
    ...(plugin.isMarketPlace === undefined ? {} : { isMarketPlace: plugin.isMarketPlace }),
  }));
  return { source: "tenant", count: items.length, plugins: items };
}
