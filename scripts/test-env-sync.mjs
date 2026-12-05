import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncEnvProfiles } from "./env-sync.mjs";

const temp = mkdtempSync(path.join(os.tmpdir(), "ke-env-sync-"));
const SECRETS = ["FIXTURE-TEST-PW", "FIXTURE-PROD-PW", "FIXTURE-TOKEN"];
let counter = 0;

const legacyToml = [
  "# KE servers",
  "[mcp_servers.kintone]",
  'command = "npm.cmd"',
  'args = ["--prefix", "platform/ke-kintone-mcp", "run", "--silent", "mcp:kintone"]',
  "startup_timeout_sec = 30",
  "tool_timeout_sec = 120",
  'default_tools_approval_mode = "writes"',
  "",
  "# Primary browser channel",
  "[mcp_servers.playwright]",
  'command = "npm.cmd"',
  'args = ["--prefix", "platform/ke-browser-mcp", "run", "--silent", "mcp:playwright"]',
  "",
  "[mcp_servers.chrome-devtools]",
  'command = "npm.cmd"',
  "",
  "[mcp_servers.user-tool]",
  'command = "uvx"',
  "",
  "[[skills.config]]",
  'path = "skills/ke-router"',
  "",
].join("\n");

const legacyMcp = () => ({
  mcpServers: {
    kintone: { command: "node", args: ["platform/ke-kintone-mcp/scripts/start-mcp.mjs"] },
    playwright: { command: "node", args: ["platform/ke-browser-mcp/scripts/launch-playwright.mjs"] },
    "user-tool": { command: "uvx", args: ["x"] },
    "chrome-devtools": { command: "node", args: ["x.js"] },
  },
  topLevel: { keep: true },
});

const twoProfiles = [
  "KE_ENV_TEST_BASE_URL=https://fixture-test.example",
  "KE_ENV_TEST_USERNAME=fixture-user",
  "KE_ENV_TEST_PASSWORD=FIXTURE-TEST-PW",
  "KE_ENV_TEST_ROLE=test",
  "KE_ENV_PROD_BASE_URL=https://fixture-prod.example",
  "KE_ENV_PROD_API_TOKEN=FIXTURE-TOKEN",
  "KE_ENV_PROD_ROLE=production",
  "KE_ENV_PROD_APPS=120:deploy",
  "KE_ENV_PROD_ALLOWED_ORIGINS=https://extra.example",
  "",
].join("\n");

function makeRoot({ env = twoProfiles, mcp = legacyMcp(), toml = legacyToml, mcpRaw } = {}) {
  const root = path.join(temp, `root-${(counter += 1)}`);
  mkdirSync(path.join(root, "platform", "ke-kintone-mcp"), { recursive: true });
  mkdirSync(path.join(root, ".codex"), { recursive: true });
  if (env !== null) writeFileSync(path.join(root, "platform", "ke-kintone-mcp", ".env"), env);
  if (mcpRaw !== undefined) writeFileSync(path.join(root, ".mcp.json"), mcpRaw);
  else if (mcp !== null) writeFileSync(path.join(root, ".mcp.json"), `${JSON.stringify(mcp, null, 2)}\n`);
  if (toml !== null) writeFileSync(path.join(root, ".codex", "config.toml"), toml);
  return root;
}
const read = (root, rel) => readFileSync(path.join(root, rel), "utf8");
const readJson = (root, rel) => JSON.parse(read(root, rel));
const snapshot = (root) => ({
  mcp: existsSync(path.join(root, ".mcp.json")) ? read(root, ".mcp.json") : null,
  toml: existsSync(path.join(root, ".codex/config.toml")) ? read(root, ".codex/config.toml") : null,
  profiles: existsSync(path.join(root, ".codex/ke-env-profiles.json")) ? read(root, ".codex/ke-env-profiles.json") : null,
});
const noSecrets = (root) => {
  const all = JSON.stringify(snapshot(root));
  for (const secret of SECRETS) assert.ok(!all.includes(secret), "no secret may be written");
};

try {
  // 1. Fresh sync in profiles mode.
  {
    const root = makeRoot();
    const result = await syncEnvProfiles({ root, platform: "win32" });
    assert.equal(result.mode, "profiles");
    assert.deepEqual(result.profiles.map((p) => p.server), ["kintone-prod", "kintone-test"]);
    const mcp = readJson(root, ".mcp.json");
    assert.deepEqual(Object.keys(mcp.mcpServers), ["kintone-prod", "kintone-test", "playwright", "user-tool", "chrome-devtools"]);
    assert.deepEqual(mcp.mcpServers["kintone-test"], {
      command: "node",
      args: ["platform/ke-kintone-mcp/scripts/start-mcp.mjs", "--profile", "TEST"],
    });
    assert.deepEqual(mcp.mcpServers["kintone-prod"].args.slice(-2), ["--profile", "PROD"]);
    assert.equal(mcp.mcpServers.kintone, undefined, "legacy kintone removed in profiles mode");
    assert.deepEqual(mcp.mcpServers["user-tool"], { command: "uvx", args: ["x"] });
    assert.deepEqual(mcp.mcpServers["chrome-devtools"], { command: "node", args: ["x.js"] });
    assert.deepEqual(mcp.topLevel, { keep: true });
    assert.equal(
      mcp.mcpServers.playwright.env.KE_BROWSER_ALLOWED_ORIGINS,
      "https://extra.example,https://fixture-prod.example,https://fixture-test.example",
    );
    assert.equal(mcp.mcpServers.playwright.command, "node");

    const toml = read(root, ".codex/config.toml");
    assert.ok(!/^\[mcp_servers\.kintone\]/mu.test(toml), "legacy codex table removed");
    assert.match(toml, /# >>> KE ENV PROFILES >>>/u);
    assert.match(toml, /# <<< KE ENV PROFILES <<</u);
    assert.match(toml, /^\[mcp_servers\.kintone-test\]/mu);
    assert.match(toml, /^\[mcp_servers\.kintone-prod\]/mu);
    assert.match(toml, /"--profile", "TEST"\]/u);
    assert.match(toml, /default_tools_approval_mode = "writes"/u);
    assert.match(toml, /^\[mcp_servers\.playwright\.env\]/mu);
    assert.match(toml, /KE_BROWSER_ALLOWED_ORIGINS = "https:\/\/extra\.example,https:\/\/fixture-prod\.example,https:\/\/fixture-test\.example"/u);
    for (const keep of ["[mcp_servers.playwright]", "[mcp_servers.chrome-devtools]", "[mcp_servers.user-tool]", "[[skills.config]]", "# Primary browser channel"]) {
      assert.ok(toml.includes(keep), `${keep} must be kept`);
    }
    const profilesFile = readJson(root, ".codex/ke-env-profiles.json");
    assert.deepEqual(profilesFile.profiles, [
      { name: "PROD", server: "kintone-prod", role: "production", origin: "https://fixture-prod.example" },
      { name: "TEST", server: "kintone-test", role: "test", origin: "https://fixture-test.example" },
    ]);
    assert.ok(profilesFile.syncedAt);
    assert.ok(result.restartHint.includes("Khởi động lại phiên"));
    noSecrets(root);

    // 2. Idempotent: second run changes nothing, bytes identical.
    const before = snapshot(root);
    const again = await syncEnvProfiles({ root, platform: "win32" });
    assert.deepEqual(snapshot(root), before);
    assert.equal(again.changed, false);

    // 3. Profile removed: stale managed kintone-*, block entry and file entry go; user entries stay.
    const envPath = path.join(root, "platform", "ke-kintone-mcp", ".env");
    const mcpWithUser = readJson(root, ".mcp.json");
    mcpWithUser.mcpServers["kintone-custom"] = { command: "python", args: ["mine.py"] };
    writeFileSync(path.join(root, ".mcp.json"), JSON.stringify(mcpWithUser, null, 2) + "\n");
    writeFileSync(envPath, twoProfiles.split("\n").filter((line) => !line.startsWith("KE_ENV_PROD")).join("\n"));
    await syncEnvProfiles({ root, platform: "win32" });
    const trimmed = readJson(root, ".mcp.json");
    assert.equal(trimmed.mcpServers["kintone-prod"], undefined);
    assert.ok(trimmed.mcpServers["kintone-test"]);
    assert.deepEqual(trimmed.mcpServers["kintone-custom"], { command: "python", args: ["mine.py"] });
    assert.equal(trimmed.mcpServers.playwright.env.KE_BROWSER_ALLOWED_ORIGINS, "https://fixture-test.example");
    const trimmedToml = read(root, ".codex/config.toml");
    assert.ok(!trimmedToml.includes("kintone-prod"));
    assert.equal(trimmedToml.match(/# >>> KE ENV PROFILES >>>/gu).length, 1);
    assert.deepEqual(readJson(root, ".codex/ke-env-profiles.json").profiles.map((p) => p.name), ["TEST"]);
  }

  // 4. Dry run writes nothing but reports the plan.
  {
    const root = makeRoot();
    const before = snapshot(root);
    const result = await syncEnvProfiles({ root, dryRun: true });
    assert.deepEqual(snapshot(root), before);
    assert.equal(result.dryRun, true);
    assert.equal(result.changed, true);
    assert.deepEqual(result.files.sort(), [".codex/config.toml", ".codex/ke-env-profiles.json", ".mcp.json"]);
  }

  // 5. Fail closed: invalid .mcp.json, invalid profile, foreign kintone-<name> entry. Nothing written.
  {
    const root = makeRoot({ mcpRaw: "{ not json" });
    const before = snapshot(root);
    await assert.rejects(syncEnvProfiles({ root }), /not valid JSON/u);
    assert.deepEqual(snapshot(root), before);

    const bad = makeRoot({ env: `${twoProfiles}KE_ENV_TEST_ACCESS=root\n` });
    const badBefore = snapshot(bad);
    await assert.rejects(syncEnvProfiles({ root: bad }), /KE_ENV_TEST_ACCESS/u);
    assert.deepEqual(snapshot(bad), badBefore);

    const foreign = legacyMcp();
    foreign.mcpServers["kintone-test"] = { command: "python", args: ["mine.py"] };
    const foreignRoot = makeRoot({ mcp: foreign });
    const foreignBefore = snapshot(foreignRoot);
    await assert.rejects(syncEnvProfiles({ root: foreignRoot }), /kintone-test.*not created by KE/u);
    assert.deepEqual(snapshot(foreignRoot), foreignBefore);

    await assert.rejects(syncEnvProfiles({ root: makeRoot({ env: null }) }), /\.env/u);
  }

  // 6. CRLF config.toml keeps its line endings; missing config.toml / playwright entry are tolerated.
  {
    const root = makeRoot({ toml: legacyToml.replaceAll("\n", "\r\n") });
    await syncEnvProfiles({ root });
    const toml = read(root, ".codex/config.toml");
    assert.ok(!/(?<!\r)\n/u.test(toml), "all line endings stay CRLF");
    assert.match(toml, /# >>> KE ENV PROFILES >>>/u);
    const again = snapshot(root);
    await syncEnvProfiles({ root });
    assert.deepEqual(snapshot(root), again);

    const noToml = makeRoot({ toml: null });
    const result = await syncEnvProfiles({ root: noToml });
    assert.ok(result.warnings.some((w) => /config\.toml/u.test(w)));
    assert.ok(readJson(noToml, ".mcp.json").mcpServers["kintone-test"]);
    assert.ok(!existsSync(path.join(noToml, ".codex", "config.toml")));

    const noPlaywright = legacyMcp();
    delete noPlaywright.mcpServers.playwright;
    const root2 = makeRoot({ mcp: noPlaywright });
    await syncEnvProfiles({ root: root2 });
    assert.equal(readJson(root2, ".mcp.json").mcpServers.playwright, undefined);
  }

  // 7. Legacy .env: nothing is changed. Profiles later removed: cleanup restores the legacy entry.
  {
    const legacyEnv = "KINTONE_BASE_URL=https://fixture-legacy.example\nKINTONE_API" + "_TOKEN=FIXTURE-TOKEN\n";
    const root = makeRoot({ env: legacyEnv });
    const before = snapshot(root);
    const result = await syncEnvProfiles({ root });
    assert.equal(result.mode, "legacy");
    assert.equal(result.changed, false);
    assert.deepEqual(snapshot(root), before);

    const prof = makeRoot();
    await syncEnvProfiles({ root: prof });
    writeFileSync(path.join(prof, "platform", "ke-kintone-mcp", ".env"), legacyEnv);
    const cleaned = await syncEnvProfiles({ root: prof });
    assert.equal(cleaned.mode, "legacy");
    const mcp = readJson(prof, ".mcp.json");
    assert.deepEqual(Object.keys(mcp.mcpServers).filter((name) => name.startsWith("kintone")), ["kintone"]);
    assert.deepEqual(mcp.mcpServers.kintone.args, ["platform/ke-kintone-mcp/scripts/start-mcp.mjs"]);
    assert.equal(mcp.mcpServers.playwright.env, undefined, "managed playwright env removed");
    assert.ok(!existsSync(path.join(prof, ".codex", "ke-env-profiles.json")));
    assert.ok(!read(prof, ".codex/config.toml").includes("KE ENV PROFILES"));
    assert.ok(cleaned.warnings.some((w) => /ke upgrade/u.test(w)));
  }

  // 8. A playwright entry that already carries other env keys keeps them.
  {
    const mcp = legacyMcp();
    mcp.mcpServers.playwright.env = { OTHER: "keep" };
    const root = makeRoot({ mcp });
    await syncEnvProfiles({ root });
    const env = readJson(root, ".mcp.json").mcpServers.playwright.env;
    assert.equal(env.OTHER, "keep");
    assert.ok(env.KE_BROWSER_ALLOWED_ORIGINS);
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("env-sync tests passed.");
