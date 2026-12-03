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
