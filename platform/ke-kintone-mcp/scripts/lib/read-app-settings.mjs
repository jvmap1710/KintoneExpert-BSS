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

// App / field / record permissions (ACL). GET only; no authorization needed.
// Live: /k/v1/app/acl.json, /k/v1/field/acl.json, /k/v1/record/acl.json
// Pre-live: /k/v1/preview/app/acl.json, /k/v1/preview/field/acl.json, /k/v1/preview/record/acl.json (no lang parameter).
const ACL_SEGMENTS = { app: "app/acl", field: "field/acl", record: "record/acl" };

export async function readAcl({ client, kind, appId, guestSpaceId = null, preview = false }) {
  const segment = ACL_SEGMENTS[kind];
  if (!segment) throw new Error("--kind must be app, field or record.");
  if (!/^[1-9]\d*$/u.test(String(appId ?? ""))) throw new Error("App ID must be a positive integer.");
  const root = guestSpaceId ? `/k/guest/${guestSpaceId}/v1` : "/k/v1";
  const data = await client.request(`${root}/${preview ? "preview/" : ""}${segment}.json?app=${appId}`);
  const rights = data.rights ?? [];
  return {
    app: String(appId),
    guestSpace: guestSpaceId ?? null,
    kind,
    source: preview ? "preview" : "live",
    revision: data.revision === undefined ? null : String(data.revision),
    count: rights.length,
    rights,
  };
}

// Read-only identity lookup (cybozu user API, not the Kintone REST root): GET /v1/users.json | groups.json | organizations.json.
// Needs a user-management administrator; HTTP 403 is reported plainly. Only code, name and validity are returned.
const IDENTITY_TYPES = {
  user: { path: "/v1/users.json", key: "users", fields: ["name", "surName", "givenName", "localName", "code"] },
  group: { path: "/v1/groups.json", key: "groups", fields: ["name", "code"] },
  organization: { path: "/v1/organizations.json", key: "organizations", fields: ["name", "localName", "code"] },
};
const MAX_IDENTITY_PAGES = 50;
const MAX_IDENTITY_MATCHES = 20;

export async function findIdentities({ client, type = "user", name }) {
  const spec = IDENTITY_TYPES[type];
  if (!spec) throw new Error("--type must be user, group or organization.");
  const needle = String(name ?? "").trim().toLowerCase();
  if (needle.length < 2) throw new Error("--name needs at least 2 characters.");
  const matches = [];
  let scanned = 0;
  let truncated = false;
  try {
    for (let page = 0; page < MAX_IDENTITY_PAGES; page += 1) {
      const data = await client.request(`${spec.path}?size=100&offset=${page * 100}`);
      const items = data[spec.key] ?? [];
      scanned += items.length;
      for (const item of items) {
        const haystack = spec.fields.map((field) => String(item[field] ?? "")).join(" ").toLowerCase();
        if (haystack.includes(needle)) {
          matches.push({
            code: item.code,
            name: item.name ?? null,
            ...(type === "user" ? { valid: item.valid } : {}),
          });
        }
      }
      if (items.length < 100) break;
      if (page === MAX_IDENTITY_PAGES - 1) truncated = true;
    }
  } catch (error) {
    if (error?.status === 403) {
      throw new Error(
        `Looking up ${type} codes (GET ${spec.path}) was denied with HTTP 403: the cybozu user API needs a ` +
          "user-management administrator login. Ask the user for the exact user/group/organization codes " +
          "(or an administrator to export them). Do not guess codes. No write was made.",
      );
    }
    throw error;
  }
  return {
    type,
    scanned,
    count: matches.length,
    ...(truncated ? { truncated: true } : {}),
    ...(matches.length > MAX_IDENTITY_MATCHES
      ? { note: `Showing the first ${MAX_IDENTITY_MATCHES} matches; refine --name.` }
      : {}),
    matches: matches.slice(0, MAX_IDENTITY_MATCHES),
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
