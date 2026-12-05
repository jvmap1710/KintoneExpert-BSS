import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findTarget, parseEnvironmentTargets } from "./lib/project-targets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEADER = [
  "| Target (Space/App name) | Space ID | App ID | Classification (`test` / `production` / `unknown`) | Evidence | Confirmed by user (date) |",
  "| --- | --- | --- | --- | --- | --- |",
];
const doc = (...rows) =>
  ["# Demo", "", "## Environment targets", "", "Classify every target.", "", ...HEADER, ...rows, "", "## Baseline status", "", "| a | b |", "| --- | --- |", "| 1 | 2 |", ""].join("\n");

// Shipped template: "None registered yet" row -> [].
const template = readFileSync(path.join(root, "projects", "_template", "PROJECT.md"), "utf8");
assert.deepEqual(parseEnvironmentTargets(template), []);
assert.deepEqual(parseEnvironmentTargets(template.replace(/\n/gu, "\r\n")), []);

// Missing section / empty input.
assert.deepEqual(parseEnvironmentTargets("# nothing here\n"), []);
assert.deepEqual(parseEnvironmentTargets(""), []);
assert.deepEqual(parseEnvironmentTargets(undefined), []);

// Parsed rows, including backticks, dashes, mixed case, CRLF and stopping at the next heading.
const text = doc(
  "| Orders App | 100 | 120 | production | Customer said so in chat | 2026-12-01 |",
  "| `Dev sandbox` | 44 | 121 | Test | Space created by KE | 2026-12-02 by Anh |",
  "| Unconfirmed | — | 122 | production | guessed from name | — |",
  "| Space only | 7 | — | test | evidence | 2026-12-03 |",
);
const targets = parseEnvironmentTargets(text);
assert.equal(targets.length, 4, "the table after the next heading must not be parsed");
assert.deepEqual(targets[0], {
  target: "Orders App", space: "100", app: "120", classification: "production",
  evidence: "Customer said so in chat", confirmedBy: "2026-12-01",
});
assert.equal(targets[1].target, "Dev sandbox");
assert.equal(targets[1].classification, "test");
assert.equal(targets[2].confirmedBy, null);
assert.equal(targets[2].space, null);
assert.equal(targets[3].app, null);
assert.deepEqual(parseEnvironmentTargets(text.replace(/\n/gu, "\r\n")), targets);

// Unknown classification text and escaped pipes in cells; multiple App ids in one row.
const odd = parseEnvironmentTargets(doc(
  "| A \\| B | 1 | 10, 11 | maybe | evidence \\| more | 2026-12-01 |",
));
assert.equal(odd.length, 2);
assert.deepEqual(odd.map((row) => row.app), ["10", "11"]);
assert.equal(odd[0].classification, "unknown");
assert.equal(odd[0].target, "A | B");
assert.equal(odd[0].evidence, "evidence | more");

// Rows with too few cells are ignored rather than guessed.
assert.deepEqual(parseEnvironmentTargets(doc("| only | two |")), []);

// findTarget by app id (string or number); conflicting rows for one App are treated as unknown.
assert.equal(findTarget(targets, { app: "120" }).classification, "production");
assert.equal(findTarget(targets, { app: 121 }).target, "Dev sandbox");
assert.equal(findTarget(targets, { app: "999" }), null);
assert.equal(findTarget(targets, {}), null);
assert.equal(findTarget([], { app: "1" }), null);
const conflicting = parseEnvironmentTargets(doc(
  "| X | 1 | 50 | production | e | 2026-12-01 |",
  "| X again | 1 | 50 | test | e | 2026-12-01 |",
));
assert.equal(findTarget(conflicting, { app: "50" }).classification, "unknown");
assert.equal(findTarget(conflicting, { app: "50" }).confirmedBy, null);

console.log("Project environment-target parser tests passed.");
