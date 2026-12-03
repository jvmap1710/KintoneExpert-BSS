#!/usr/bin/env node
// Read-only extractor: emits normalized JSON of a BA Structure/Permissions workbook plus workbook-check findings.
// Output is customer data: with --out it must land in projects/<slug>/private/ and never overwrites a file.
// Usage: node scripts/workbook-read.mjs --type structure|permissions|workflow <file.xlsx> [--out <path>] [--help]
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readXlsx } from './lib/xlsx-reader.mjs';
import { parsePermissions, parseStructure } from './lib/workbook-parse.mjs';
import { CHECKS, checkCommon, summarize, parseArgs, workflowRows, headersFor } from './workbook-check.mjs';

export const HELP = `Usage: node scripts/workbook-read.mjs --type structure|permissions|workflow <file.xlsx> [--out projects/<slug>/private/<name>.json]

Read-only extractor that prints normalized JSON (plus findings). --type workflow returns each workflow sheet's rows keyed by the eight column headers (Vietnamese or English template); workbook-check.mjs --type workflow <file> --json gives the checker findings only.
  --out <path>  write the JSON (customer data) to projects/<slug>/private/ only; never overwrites
  -h, --help    show this help`;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildExtract(model, type, file = '') {
  const findings = [...checkCommon(model, type), ...CHECKS[type](model, { allowSample: false })];
  const sheets = o => Object.values(o.sheets);
  if (type === 'structure') {
    const s = parseStructure(model);
    return { file: path.basename(file), type, sheets: sheets(s), missingSheets: s.missingSheets, apps: s.apps, fields: s.fields,
      plugins: s.plugins.map(b => ({ title: b.title, found: b.found, titleCell: b.titleCell, headerRow: b.headerRow, headers: b.headers, rows: b.rows, problems: b.problems })),
      views: s.views, customizations: s.customizations, valueList: s.valueList, summary: summarize(findings), findings };
  }
  if (type === 'workflow') {
    const rows = workflowRows(model);
    const workflows = Object.entries(rows).map(([name, list]) => ({ sheet: name, language: list.lang, headers: headersFor(list.lang), rows: list.map(r => ({ row: r.row, values: Object.fromEntries(headersFor(list.lang).map((h, i) => [h, r.values[i]])) })) }));
    return { file: path.basename(file), type, workflows, summary: summarize(findings), findings };
  }
  const p = parsePermissions(model);
  return { file: path.basename(file), type, sheets: sheets(p), missingSheets: p.missingSheets, legend: p.legend,
    groups: p.groups, users: p.users, apps: p.apps, records: p.records, fields: p.fields,
    notes: Object.fromEntries(Object.entries(p.tables).map(([k, t]) => [k, t.notes])), summary: summarize(findings), findings };
}

/** Returns the resolved path only if it is <base>/projects/<slug>/private/<file>. */
export function validateOutPath(out, base = root) {
  const target = path.resolve(out), rel = path.relative(path.join(base, 'projects'), target).split(path.sep);
  if (rel[0] === '..' || path.isAbsolute(path.relative(path.join(base, 'projects'), target))) throw new Error('--out must be inside projects/<slug>/private/ (extracted data is customer data)');
  if (rel.length < 3 || rel[1] !== 'private' || !/^[\w][\w.-]*$/u.test(rel[0]) || rel[0] === '_template' || rel.includes('..')) throw new Error('--out must be inside projects/<slug>/private/ (extracted data is customer data)');
  return target;
}

export async function writeExtract(out, json, base = root) {
  const target = validateOutPath(out, base);
  await mkdir(path.dirname(target), { recursive: true });
  try { await writeFile(target, json, { flag: 'wx' }); }
  catch (e) { throw new Error(e.code === 'EEXIST' ? `Refusing to overwrite existing file ${target}` : e.message); }
  return target;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) { console.log(HELP); process.exit(0); }
    if (!['structure', 'permissions', 'workflow'].includes(o.type) || !o.file) throw new Error(HELP);
    if (o.out) validateOutPath(o.out); // fail before reading anything
    const json = JSON.stringify(buildExtract(await readXlsx(o.file), o.type, o.file), null, 2);
    if (o.out) console.log(`Wrote ${await writeExtract(o.out, json)}`); else console.log(json);
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
