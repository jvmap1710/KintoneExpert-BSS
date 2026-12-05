import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import {
  ProfileError,
  buildChildEnv,
  parseProfiles,
  profileFingerprint,
  resolveAccess,
  selectProfile,
  serverNameForProfile,
  summarizeProfile,
  toKintoneEnv,
} from "./lib/env-profiles.mjs";
import { loadEffectiveConfig } from "./lib/kintone-rest.mjs";

const TEST_URL = "https://fixture-test.cybozu.com";
const PROD_URL = "https://fixture-prod.cybozu.com";
const base = () => ({
  KE_ENV_TEST_BASE_URL: TEST_URL,
  KE_ENV_TEST_USERNAME: "fixture-user",
  KE_ENV_TEST_PASSWORD: "FIXTURE-TEST-PW",
  KE_ENV_TEST_ROLE: "test",
  KE_ENV_PROD_BASE_URL: PROD_URL,
  KE_ENV_PROD_USERNAME: "fixture-user",
  KE_ENV_PROD_PASSWORD: "FIXTURE-PROD-PW",
  KE_ENV_PROD_ROLE: "production",
  KE_ENV_PROD_APPS: "120:deploy,121:none",
});
const err = (values, pattern) => {
  assert.throws(
    () => parseProfiles(values),
    (error) => {
      assert.ok(error instanceof ProfileError, "ProfileError expected");
      assert.match(error.message, pattern);
      assert.doesNotMatch(error.message, /FIXTURE-/u, "message must not contain secret values");
      return true;
    },
  );
};

// Legacy: unchanged.
const legacy = parseProfiles({ KINTONE_BASE_URL: TEST_URL, KINTONE_API_TOKEN: "tok" });
assert.equal(legacy.mode, "legacy");
assert.deepEqual(legacy.profiles, {});
assert.equal(parseProfiles({}).mode, "legacy");

// Valid file with 2 profiles at once; only required keys + APPS; defaults applied. No "active".
const parsed = parseProfiles(base());
assert.equal(parsed.mode, "profiles");
assert.equal(parsed.active, undefined);
assert.deepEqual(Object.keys(parsed.profiles).sort(), ["PROD", "TEST"]);
const testP = parsed.profiles.TEST;
const prodP = parsed.profiles.PROD;
assert.equal(testP.role, "test");
assert.equal(testP.origin, TEST_URL);
assert.equal(testP.auth.kind, "password");
assert.equal(testP.access.default, "deploy");
assert.equal(prodP.access.default, "read");
assert.equal(prodP.access.apps.get("120"), "deploy");
assert.equal(prodP.access.apps.get("121"), "none");
assert.equal(prodP.allowDownload, false);
assert.equal(prodP.maxWrites, 200);
assert.equal(testP.allowDownload, true);
assert.deepEqual(prodP.allowedOrigins, []);
assert.doesNotMatch(JSON.stringify(parsed), /FIXTURE-/u, "parsed profiles hold no secrets");

// Names with underscores/digits; server names.
const underscored = parseProfiles({
  KE_ENV_MY_STAGE2_BASE_URL: TEST_URL,
  KE_ENV_MY_STAGE2_API_TOKEN: "tok",
  KE_ENV_MY_STAGE2_ROLE: "test",
});
assert.equal(underscored.profiles.MY_STAGE2.auth.kind, "token");
assert.equal(serverNameForProfile("MY_STAGE2"), "kintone-my-stage2");
assert.equal(serverNameForProfile("MY_PROD"), "kintone-my-prod");
assert.equal(serverNameForProfile("PROD"), "kintone-prod");

// Error cases (key names only, never values).
err({ ...base(), KE_ACTIVE_ENV: "TEST" }, /KE_ACTIVE_ENV is no longer used/u);
err({ ...base(), KE_ENV_TEST_ROLE: undefined }, /KE_ENV_TEST_ROLE/u);
err({ ...base(), KE_ENV_TEST_ROLE: "staging" }, /KE_ENV_TEST_ROLE/u);
err({ ...base(), KE_ENV_TEST_ACCESS: "root" }, /KE_ENV_TEST_ACCESS/u);
err({ ...base(), KE_ENV_PROD_APPS: "120:superuser" }, /KE_ENV_PROD_APPS/u);
err({ ...base(), KE_ENV_PROD_APPS: "abc:edit" }, /KE_ENV_PROD_APPS/u);
err({ ...base(), KE_ENV_PROD_SPACES: "100" }, /KE_ENV_PROD_SPACES/u);
err({ ...base(), KE_ENV_PROD_ACCESS: "delete" }, /KE_ENV_PROD_ACCESS.*delete/u);
err({ ...base(), KE_ENV_PROD_SPACES: "100:delete" }, /KE_ENV_PROD_SPACES.*delete/u);
err({ ...base(), KINTONE_BASE_URL: PROD_URL }, /KINTONE_BASE_URL/u);
err({ ...base(), KE_ENV_TEST_PASWORD: "x" }, /KE_ENV_TEST_PASWORD/u);
err({ ...base(), KE_ENV_TEST_BASE_URL: "http://insecure.example" }, /KE_ENV_TEST_BASE_URL/u);
err({ ...base(), KE_ENV_TEST_BASE_URL: undefined }, /KE_ENV_TEST_BASE_URL/u);
err({ ...base(), KE_ENV_TEST_PASSWORD: undefined }, /KE_ENV_TEST_/u);
err({ ...base(), KE_ENV_TEST_USERNAME: undefined, KE_ENV_TEST_PASSWORD: undefined }, /No auth/u);
err({ ...base(), KE_ENV_TEST_API_TOKEN: "tok" }, /exactly one/u);
err({ ...base(), KE_ENV_TEST_BASIC_AUTH_USERNAME: "u" }, /BASIC_AUTH/u);
err({ ...base(), KE_ENV_PROD_MAX_WRITES: "-1" }, /KE_ENV_PROD_MAX_WRITES/u);
err({ ...base(), KE_ENV_PROD_ALLOW_DOWNLOAD: "maybe" }, /KE_ENV_PROD_ALLOW_DOWNLOAD/u);
err({ ...base(), KE_ENV_PROD_ALLOWED_ORIGINS: "http://x.example" }, /KE_ENV_PROD_ALLOWED_ORIGINS/u);
// delete on production is allowed only per App.
assert.equal(parseProfiles({ ...base(), KE_ENV_PROD_APPS: "120:delete" }).profiles.PROD.access.apps.get("120"), "delete");
// Optional keys parse.
const opt = parseProfiles({
  ...base(),
  KE_ENV_PROD_ACCESS: "edit",
  KE_ENV_PROD_SPACES: "100:read, 101:edit",
  KE_ENV_PROD_ALLOWED_ORIGINS: "https://a.example,https://b.example",
  KE_ENV_PROD_ALLOW_DOWNLOAD: "true",
  KE_ENV_PROD_MAX_WRITES: "50",
}).profiles.PROD;
assert.equal(opt.access.default, "edit");
assert.equal(opt.access.spaces.get("101"), "edit");
assert.deepEqual(opt.allowedOrigins, ["https://a.example", "https://b.example"]);
assert.equal(opt.allowDownload, true);
assert.equal(opt.maxWrites, 50);

// selectProfile: required in profiles mode, unknown refused, legacy returns null.
assert.equal(selectProfile(parsed, "PROD").name, "PROD");
assert.throws(() => selectProfile(parsed, undefined), /--profile NAME is required.*PROD, TEST/u);
assert.throws(() => selectProfile(parsed, "NOPE"), /Unknown profile "NOPE"/u);
assert.equal(selectProfile(legacy, undefined), null);

// resolveAccess precedence: app > space > default.
assert.equal(resolveAccess(prodP, {}), "read");
assert.equal(resolveAccess(prodP, { app: "120" }), "deploy");
assert.equal(resolveAccess(prodP, { app: "121" }), "none");
assert.equal(resolveAccess(prodP, { app: "999" }), "read");
assert.equal(resolveAccess(opt, { space: "100" }), "read");
assert.equal(resolveAccess(opt, { space: "101" }), "edit");
assert.equal(resolveAccess(opt, { space: "100", app: "120" }), "deploy");
assert.equal(resolveAccess(testP, { app: 5 }), "deploy");

// toKintoneEnv contains only the chosen profile.
const kenv = toKintoneEnv(testP, base());
assert.equal(kenv.KINTONE_BASE_URL, TEST_URL);
assert.equal(kenv.KINTONE_USERNAME, "fixture-user");
assert.equal(kenv.KINTONE_PASSWORD, "FIXTURE-TEST-PW");
assert.equal(kenv.KINTONE_TENANT_ROLE, "test");
assert.doesNotMatch(JSON.stringify(kenv), /FIXTURE-PROD-PW|fixture-prod/u);
assert.ok(!Object.keys(kenv).some((key) => key.startsWith("KE_")));
const tokenEnv = toKintoneEnv(underscored.profiles.MY_STAGE2, { KE_ENV_MY_STAGE2_API_TOKEN: "tok" });
assert.equal(tokenEnv.KINTONE_API_TOKEN, "tok");
assert.equal(tokenEnv.KINTONE_PASSWORD, undefined);

// Fingerprint: stable, secret-free, sensitive to policy.
const fp = profileFingerprint(prodP);
assert.match(fp, /^[0-9a-f]{64}$/u);
assert.equal(profileFingerprint(parseProfiles(base()).profiles.PROD), fp);
assert.notEqual(profileFingerprint(parseProfiles({ ...base(), KE_ENV_PROD_APPS: "120:edit" }).profiles.PROD), fp);
assert.equal(profileFingerprint(parseProfiles({ ...base(), KE_ENV_PROD_PASSWORD: "OTHER" }).profiles.PROD), fp);

// Launcher child env is an allowlist holding ONE profile.
const inherited = { PATH: "/bin", SystemRoot: "C:\\Windows", HTTPS_PROXY: "http://p", SECRET_OTHER: "x" };
const all = { ...base(), ...inherited };
const testChild = buildChildEnv(all, inherited, "TEST");
assert.equal(testChild.KINTONE_PASSWORD, "FIXTURE-TEST-PW");
assert.equal(testChild.PATH, "/bin");
assert.equal(testChild.HTTPS_PROXY, "http://p");
assert.equal(testChild.SECRET_OTHER, undefined);
assert.ok(!Object.values(testChild).some((value) => /FIXTURE-PROD-PW|fixture-prod/u.test(value)));
assert.ok(!Object.keys(testChild).some((key) => key.startsWith("KE_")));
const prodChild = buildChildEnv(all, inherited, "PROD");
assert.equal(prodChild.KINTONE_PASSWORD, "FIXTURE-PROD-PW");
assert.equal(prodChild.KINTONE_TENANT_ROLE, "production");
assert.ok(!Object.values(prodChild).some((value) => /FIXTURE-TEST-PW|fixture-test/u.test(value)));
assert.throws(() => buildChildEnv(all, inherited), /--profile NAME is required/u);
// Legacy mode child env stays unchanged (no --profile needed).
const legacyValues = { KINTONE_BASE_URL: TEST_URL, KINTONE_API_TOKEN: "tok", ANY: "kept" };
assert.deepEqual(buildChildEnv(legacyValues, {}), legacyValues);

// Summary has no secrets.
const summary = summarizeProfile(prodP);
assert.match(summary, /production/u);
assert.match(summary, /fixture-prod.cybozu.com/u);
assert.doesNotMatch(summary, /FIXTURE-/u);

// loadEffectiveConfig maps the chosen profile; --environment must equal the role.
const dir = mkdtempSync(path.join(os.tmpdir(), "ke-profiles-"));
try {
  const file = path.join(dir, ".env");
  const text = Object.entries(base()).map(([k, v]) => `${k}=${v}`).join("\n");
  writeFileSync(file, text);
  const argv = (...flags) => ["node", "script", ...flags];
  const cfg = await loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv("--profile", "TEST") });
  assert.equal(cfg.values.KINTONE_BASE_URL, TEST_URL);
  assert.equal(cfg.values.KINTONE_PASSWORD, "FIXTURE-TEST-PW");
  assert.equal(cfg.profileState.mode, "profiles");
  assert.equal(cfg.profileState.selected, "TEST");
  assert.doesNotMatch(JSON.stringify(cfg.profileState), /FIXTURE-/u);
  assert.ok(!Object.keys(cfg.values).some((key) => key.startsWith("KE_ENV_")), "mapped values hold no profile keys");
  assert.doesNotMatch(JSON.stringify(cfg.values), /FIXTURE-PROD-PW/u);
  const prodCfg = await loadEffectiveConfig({ env: {}, envFilePath: file, profile: "PROD" });
  assert.equal(prodCfg.values.KINTONE_BASE_URL, PROD_URL);
  assert.equal(prodCfg.values.KINTONE_TENANT_ROLE, "production");
  // missing / unknown profile: refused by default (REST helpers), tolerated by readiness.
  await assert.rejects(loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv() }), /--profile NAME is required/u);
  await assert.rejects(loadEffectiveConfig({ env: {}, envFilePath: file, profile: "NOPE" }), ProfileError);
  const listed = await loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv(), tolerateProfileErrors: true });
  assert.equal(listed.profileState.selected, null);
  assert.equal(Object.keys(listed.profileState.profiles).length, 2);
  assert.equal(listed.values.KINTONE_BASE_URL, undefined);
  // --environment must equal the role.
  await assert.rejects(
    loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv("--profile", "PROD", "--environment", "test") }),
    /does not match profile PROD \(role production\)/u,
  );
  await assert.rejects(
    loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv("--profile=TEST", "--environment=production") }),
    ProfileError,
  );
  const okEnv = await loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv("--profile", "PROD", "--environment", "production") });
  assert.equal(okEnv.profileState.selected, "PROD");
  // invalid profile file: throws by default, tolerated for readiness.
  writeFileSync(file, `${text}\nKE_ENV_TEST_ACCESS=root\n`);
  await assert.rejects(loadEffectiveConfig({ env: {}, envFilePath: file, profile: "TEST" }), ProfileError);
  const tolerated = await loadEffectiveConfig({ env: {}, envFilePath: file, tolerateProfileErrors: true });
  assert.match(tolerated.profileState.error, /KE_ENV_TEST_ACCESS/u);
  // legacy file unchanged; --profile without profiles is refused.
  writeFileSync(file, `KINTONE_BASE_URL=${TEST_URL}\nKINTONE_API${"_TOKEN"}=tok\n`);
  const leg = await loadEffectiveConfig({ env: {}, envFilePath: file, argv: argv() });
  assert.equal(leg.profileState.mode, "legacy");
  assert.equal(leg.values.KINTONE_BASE_URL, TEST_URL);
  await assert.rejects(loadEffectiveConfig({ env: {}, envFilePath: file, profile: "TEST" }), /legacy mode/u);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// start-mcp.mjs end to end in a temp kit copy with a stub MCP server (fixtures only).
{
  const here = path.dirname(fileURLToPath(import.meta.url));
  const kit = mkdtempSync(path.join(os.tmpdir(), "ke-launcher-"));
  try {
    const pkg = path.join(kit, "platform", "ke-kintone-mcp");
    cpSync(here, path.join(pkg, "scripts"), { recursive: true });
    cpSync(path.join(here, "..", "..", "..", "scripts", "lib"), path.join(kit, "scripts", "lib"), { recursive: true });
    const stubDir = path.join(pkg, "node_modules", "@kintone", "mcp-server", "dist");
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      path.join(stubDir, "index.js"),
      'require("node:fs").writeFileSync(process.env.TEMP + "/ke-stub-env.json", JSON.stringify(process.env));',
    );
    writeFileSync(path.join(pkg, "package.json"), "{}");
    writeFileSync(
      path.join(pkg, ".env"),
      Object.entries(base()).map(([k, v]) => k + "=" + v).join("\n") + "\nUNRELATED_SECRET=FIXTURE-UNRELATED\n",
    );
    const launcher = path.join(pkg, "scripts", "start-mcp.mjs");
    const run = (...args) =>
      spawnSync(process.execPath, [launcher, ...args], {
        cwd: pkg,
        encoding: "utf8",
        env: { ...process.env, TEMP: kit, TMP: kit },
      });
    const noProfile = run();
    assert.equal(noProfile.status, 1);
    assert.match(noProfile.stderr, /--profile NAME is required/u);
    assert.doesNotMatch(noProfile.stderr, /FIXTURE-/u);
    assert.match(readFileSync(path.join(kit, ".tmp", "ke-mcp-start-error.txt"), "utf8"), /--profile NAME is required/u);
    const unknown = run("--profile", "NOPE");
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown profile "NOPE"/u);
    const ok = run("--profile", "TEST");
    assert.equal(ok.status, 0, ok.stderr);
    const seen = JSON.parse(readFileSync(path.join(kit, "ke-stub-env.json"), "utf8"));
    assert.equal(seen.KINTONE_PASSWORD, "FIXTURE-TEST-PW");
    assert.equal(seen.KINTONE_BASE_URL, TEST_URL);
    assert.ok(!JSON.stringify(seen).includes("FIXTURE-PROD-PW"), "PROD secret must not reach the TEST server");
    assert.ok(!JSON.stringify(seen).includes("FIXTURE-UNRELATED"), "unrelated .env keys must not reach the child");
    const session = JSON.parse(readFileSync(path.join(kit, ".tmp", "ke-mcp-session-TEST.json"), "utf8"));
    assert.equal(session.profile, "TEST");
    assert.equal(session.role, "test");
    assert.match(session.fingerprint, /^[0-9a-f]{64}$/u);
    assert.ok(!existsSync(path.join(kit, ".tmp", "ke-mcp-session-PROD.json")));
    assert.doesNotMatch(JSON.stringify(session), /FIXTURE-/u);
    const prod = run("--profile", "PROD");
    assert.equal(prod.status, 0, prod.stderr);
    const seenProd = JSON.parse(readFileSync(path.join(kit, "ke-stub-env.json"), "utf8"));
    assert.equal(seenProd.KINTONE_PASSWORD, "FIXTURE-PROD-PW");
    assert.ok(!JSON.stringify(seenProd).includes("FIXTURE-TEST-PW"));
    assert.ok(existsSync(path.join(kit, ".tmp", "ke-mcp-session-PROD.json")));
    // check-config: lists every profile without --profile; checks one with it; never prints secrets.
    const check = (...args) =>
      spawnSync(process.execPath, [path.join(pkg, "scripts", "check-config.mjs"), ...args], { cwd: pkg, encoding: "utf8", env: { ...process.env, TEMP: kit, TMP: kit } });
    const listAll = check();
    assert.equal(listAll.status, 0, listAll.stderr);
    assert.match(listAll.stdout, /2 profiles/u);
    assert.match(listAll.stdout, /PROD role=production/u);
    assert.match(listAll.stdout, /TEST role=test/u);
    const checkProd = check("--profile", "PROD");
    assert.equal(checkProd.status, 0, checkProd.stderr);
    assert.match(checkProd.stdout, /Profile PROD: PROD role=production/u);
    assert.equal(check("--profile", "NOPE").status, 1);
    for (const output of [listAll, checkProd, noProfile, unknown]) {
      assert.doesNotMatch(output.stdout + output.stderr, /FIXTURE-/u);
    }
    // Legacy .env: no --profile needed, child env unchanged (existing behaviour).
    writeFileSync(path.join(pkg, ".env"), "KINTONE_BASE_URL=" + TEST_URL + "\nKINTONE_API" + "_TOKEN=FIXTURE-TOKEN\n");
    const legacyRun = run();
    assert.equal(legacyRun.status, 0, legacyRun.stderr);
    assert.equal(JSON.parse(readFileSync(path.join(kit, "ke-stub-env.json"), "utf8")).KINTONE_API_TOKEN, "FIXTURE-TOKEN");
    assert.equal(run("--profile", "TEST").status, 1);
  } finally {
    rmSync(kit, { recursive: true, force: true });
  }
}

console.log("Environment profile tests passed.");
