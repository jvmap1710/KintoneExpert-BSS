#!/usr/bin/env node
// Read-only checker for KE BA workbooks. Findings are phrased so the agent can turn them into BA questions.
// Never writes or repairs a workbook.  Usage: node scripts/workbook-check.mjs --type workflow|structure|permissions <file.xlsx> [--json] [--allow-sample] [--returned [--baseline <draft.xlsx>]]
// --returned (workflow only): BA-returned workbook; style/label/sample issues are warnings, structural problems stay errors.
// --baseline <draft.xlsx>: also lists "changes by BA" (added/removed/modified workflow rows) against the KE draft.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readXlsx, cellText, splitRef, ref, usedRange } from './lib/xlsx-reader.mjs';
import {
  SAMPLE_MARKER, hasSampleMarker, norm, findSheet, parsePermissions, parseStructure, PERM_SHEETS, PERM_MATRIX, PERM_REQUIRED,
  STRUCT_SHEETS, STRUCT_HEADERS, STRUCT_KEY_HEADERS, CODELESS_TYPES, readTable,
} from './lib/workbook-parse.mjs';

export const HEADER_FILL = 'A6511B';
export const WORKFLOW_HEADERS = [
  'Assignees', 'Status before taking action', 'Conditions to take this action', 'Action Name', 'Status After Action Taken', 'Business Rules làm rõ bổ sung',
  'Xử lý kèm theo (config bằng standard function/plugin native của Kintone)', 'Xử lý kèm theo (customize bổ sung bằng javascript)',
];
// English twin of WORKFLOW_HEADERS (KE-BA-Workflow-BusinessRules-Template-en.xlsx): same eight columns, same order.
export const WORKFLOW_HEADERS_EN = [
  'Assignees', 'Status before taking action', 'Conditions to take this action', 'Action Name', 'Status After Action Taken', 'Clarified Business Rules (additional)',
  'Accompanying processing (configure with standard Kintone functions / native plugins)', 'Accompanying processing (additional customization with JavaScript)',
];
export const WORKFLOW_HEADER_ROW = 4;
const FIRST_SIX = new Set([...WORKFLOW_HEADERS.slice(0, 6), ...WORKFLOW_HEADERS_EN.slice(0, 6)]);
const isWorkflowSheet = s => [...s.cells.values()].some(c => FIRST_SIX.has(norm(c.value)));
/** 'en' when the sheet's column F header is the English one, otherwise 'vi' (the original packaged template). */
const headerLang = s => (norm(cellText(s, ref(6, WORKFLOW_HEADER_ROW))) === WORKFLOW_HEADERS_EN[5] ? 'en' : 'vi');
export const headersFor = lang => (lang === 'en' ? WORKFLOW_HEADERS_EN : WORKFLOW_HEADERS);
// Columns G/H are matched by prefix and keyword so wording tweaks in either language still pass.
const COLUMN_MATCH = {
  vi: [/^Xử lý kèm theo/u, /standard function\/plugin native/u, /customize bổ sung bằng javascript/u],
  en: [/^Accompanying processing/u, /standard.*native plugin/iu, /javascript/iu],
};
const plain = s => String(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd');

function collector() {
  const findings = [];
  const add = (severity, code, message, sheet, cell) => findings.push({ severity, code, message, ...(sheet ? { sheet } : {}), ...(cell ? { cell } : {}) });
  return { findings, add };
}
const where = f => (f.sheet ? `${f.sheet}${f.cell ? `!${f.cell}` : ''}` : '-');

/** Checks common to all types: embedded content, formulas, hidden sheets. */
export function checkCommon(model, type, { returned = false } = {}) {
  const { findings, add } = collector();
  const strict = type === 'workflow' && !returned;
  if (model.parts.some(p => /vbaProject/iu.test(p))) add('error', 'MACROS', 'The workbook contains a VBA macro project (vbaProject). Macros are not allowed; ask the sender for a macro-free .xlsx.');
  if (model.parts.some(p => /externalLinks\//iu.test(p))) add('error', 'EXTERNAL_LINKS', 'The workbook has external links. Ask the sender to remove them; KE never refreshes external links.');
  if (model.parts.some(p => /(?:^|\/)(?:embeddings\/|oleObject)/iu.test(p))) add('error', 'EMBEDDED_OLE', 'The workbook embeds OLE objects. Ask the sender to remove them.');
  for (const s of model.sheets) {
    if (s.hidden) add(strict ? 'error' : 'warning', 'HIDDEN_SHEET', `Sheet "${s.name}" is ${s.state}. ${strict ? 'Unhide or remove it before delivery.' : 'Ask the BA whether its content is part of the design.'}`, s.name);
    const formulas = [...s.cells].filter(([, c]) => c.formula !== undefined).map(([r]) => r);
    if (formulas.length) add(strict ? 'error' : 'warning', 'FORMULA', `${formulas.length} formula cell(s), first at ${formulas.slice(0, 5).join(', ')}. Formulas are never executed; ${strict ? 'replace them with plain values.' : 'ask the BA for the intended literal values.'}`, s.name, formulas[0]);
  }
  return findings;
}

// ---------- workflow ----------
export function checkWorkflow(model, { allowSample = false, returned = false } = {}) {
  const { findings, add } = collector();
  const soft = returned ? 'warning' : 'error'; // style/label issues are only warnings on a BA-returned workbook
  let workflows = 0;
  const isWorkflow = isWorkflowSheet;
  if (!model.sheets.some(s => /huong ?dan|guide|instruction/iu.test(plain(s.name)) && !isWorkflow(s))) add(soft, 'NO_GUIDANCE_SHEET', 'The guidance sheet (for example 01_HuongDan) is missing. Copy the packaged template instead of rebuilding the workbook.');
  for (const s of model.sheets) {
    const a1 = cellText(s, 'A1'), isSample = hasSampleMarker(a1) || /vi ?du|gia ?lap|sample/iu.test(plain(s.name));
    if (!isWorkflow(s)) {
      if (/business ?rules?|quy ?tac/iu.test(plain(s.name))) add('error', 'SEPARATE_BUSINESS_RULES_SHEET', `Sheet "${s.name}" looks like a separate Business Rules sheet. Business rules belong in column F of the relevant workflow row.`, s.name);
      else if (!/huong ?dan|guide|instruction/iu.test(plain(s.name))) add('warning', 'UNRECOGNIZED_SHEET', `Sheet "${s.name}" is neither the guidance sheet nor a workflow sheet with the packaged headers. Confirm whether it belongs in this workbook.`, s.name);
      continue;
    }
    if (isSample) { add(allowSample ? 'info' : soft, 'SAMPLE_SHEET', `Synthetic sample sheet "${s.name}" is present.${allowSample ? '' : ' ' + (returned ? 'It is ignored for configuration.' : 'Remove it from the delivered workbook (or rerun with --allow-sample if guidance is intended).')}`, s.name); continue; }
    workflows++;
    const hr = WORKFLOW_HEADER_ROW;
    const lang = headerLang(s), expectedHeaders = headersFor(lang);
    const labelRow = [...s.cells].find(([, c]) => norm(c.value) === WORKFLOW_HEADERS[1]);
    if (labelRow && splitRef(labelRow[0]).row !== hr) add('error', 'HEADER_ROW_MOVED', `Workflow headers must be on row ${hr} as in the template; found at ${labelRow[0]}.`, s.name, labelRow[0]);
    expectedHeaders.forEach((expected, i) => {
      const r = ref(i + 1, hr), actual = norm(cellText(s, r));
      const ok = i < 6 ? actual === expected : COLUMN_MATCH[lang][0].test(actual) && COLUMN_MATCH[lang][i - 5].test(actual);
      if (!ok) add('error', 'HEADER_MISMATCH', `Column ${r[0]} header is "${actual || '(empty)'}"; the template expects "${expected}". Columns must keep the packaged order and meaning.`, s.name, r);
      const fill = model.fillOf(s, r);
      if (actual && fill !== HEADER_FILL) add(soft, 'HEADER_FILL', `Header ${r} fill is ${fill ?? 'none'}; the template header color is ${HEADER_FILL}.`, s.name, r);
    });
    let hasData = false;
    for (const [r, c] of s.cells) {
      const p = splitRef(r);
      if (!String(c.value).trim() || p.row < hr) continue;
      if (p.col > 8) add(returned && p.row > hr ? 'warning' : 'error', 'EXTRA_COLUMN', `Non-empty cell ${r} is outside the eight workflow columns. Business rules go in column F; do not add columns.${returned && p.row > hr ? ' It is ignored for configuration unless the BA confirms otherwise.' : ''}`, s.name, r);
      else if (p.row > hr) hasData = true;
    }
    if (!hasData) add(allowSample ? 'warning' : 'error', 'NO_DATA_ROWS', `Workflow sheet "${s.name}" has no filled rows below the header.${allowSample ? ' (warning only because --allow-sample treats the file as a template)' : ''}`, s.name);
    const top = `${a1} ${cellText(s, 'A2')}`;
    if (!/\bDraft\b/iu.test(top)) add('warning', 'NO_DRAFT_LABEL', `Sheet "${s.name}" lacks the "Draft" label ("Draft — chờ BA review" / "Draft — pending BA review") in rows 1-2. Keep it until the BA has reviewed the workbook.`, s.name, 'A1');
    if (/…|\.\.\./u.test(a1)) add('warning', 'TITLE_PLACEHOLDER', 'Title row still has placeholders (App: … | Luồng/Flow: … | Trạng thái ban đầu/Initial status: …). Fill in App, workflow name and initial status.', s.name, 'A1');
    const { maxRow } = usedRange(s);
    for (let r = hr + 1; r <= maxRow; r++) {
      const filled = Array.from({ length: 8 }, (_, i) => cellText(s, ref(i + 1, r)));
      if (!filled.some(Boolean)) continue;
      const missing = [[0, 'Assignees'], [1, 'Status before'], [3, 'Action Name'], [4, 'Status After']].filter(([i]) => !filled[i]).map(([, n]) => n);
      if (missing.length) add('warning', 'ROW_INCOMPLETE', `Row ${r} has no ${missing.join(', ')}. Mark unknown values "Chưa chốt" / "Undecided" or confirm with the BA/source.`, s.name, `A${r}`);
    }
    if (s.hasComments) add('info', 'COMMENTS', `Sheet "${s.name}" has comments; read them before relying on the sheet.`, s.name);
  }
  if (!workflows) add('error', 'NO_WORKFLOW_SHEET', 'No workflow sheet with the packaged eight headers (Vietnamese or English template) was found.');
  return findings;
}

// ---------- structure ----------
export function checkStructure(model, { allowSample = false } = {}) {
  const { findings, add } = collector();
  const parsed = parseStructure(model);
  for (const name of parsed.missingSheets) add('error', 'MISSING_SHEET', `Required sheet "${name}" is missing. Ask the BA to use the v3 structure template (${STRUCT_SHEETS.join(', ')}).`);
  for (const [name, expected] of Object.entries(STRUCT_HEADERS)) {
    const t = parsed.tables[name];
    if (!t) continue;
    const have = new Set(t.headers.map(h => h.name));
    for (const h of expected.filter(h => !have.has(h))) add((STRUCT_KEY_HEADERS[name] ?? []).includes(h) ? 'error' : 'warning', 'MISSING_HEADER', `Sheet "${name}" row 1 has no "${h}" header. Ask the BA where that information is recorded.`, name, 'A1');
  }
  const typeList = new Set((parsed.valueList.length ? parsed.valueList : []).map(x => x.toLowerCase()));
  const seen = new Map();
  for (const f of parsed.fields) {
    const cell = k => f.cells[k];
    if (!f.app) { if (f.code || f.type || f.name) add('warning', 'FIELD_NO_APP', `Database row ${f.source.row} has field data but no App.`, 'Database', cell('Field Code') ?? `A${f.source.row}`); continue; }
    const t = f.type.toLowerCase();
    if (!f.type) add('warning', 'FIELD_NO_TYPE', `Database row ${f.source.row} (App "${f.app}") has no Field Type. Ask the BA which type "${f.name || f.code}" is.`, 'Database', cell('Field Type'));
    else if (typeList.size && !typeList.has(t)) add('warning', 'UNKNOWN_FIELD_TYPE', `Field type "${f.type}" at row ${f.source.row} is not in the Value List sheet. Ask the BA to confirm the intended Kintone field type.`, 'Database', cell('Field Type'));
    if (!f.code) { if (!CODELESS_TYPES.has(t)) add('warning', 'FIELD_NO_CODE', `Database row ${f.source.row} (App "${f.app}", field "${f.name}") has no Field Code. Ask the BA for the code.`, 'Database', cell('Field Code')); continue; }
    const key = `${f.space}|${f.app}|${f.code}`;
    if (seen.has(key)) add('error', 'DUPLICATE_FIELD_CODE', `Field code "${f.code}" appears twice in App "${f.app}" (rows ${seen.get(key)} and ${f.source.row}). Ask the BA which definition is intended.`, 'Database', cell('Field Code'));
    else seen.set(key, f.source.row);
  }
  for (const b of parsed.plugins) for (const p of b.problems) add('warning', 'PLUGIN_BLOCK', `Plug-in block "${b.title}": ${p}. Ask the BA to restore the template layout or confirm that the block is unused.`, 'Plug-in', b.titleCell);
  addMergeInfo(parsed, add);
  addSampleFindings(model, add, allowSample);
  return findings;
}

// ---------- permissions ----------
export function checkPermissions(model, { allowSample = false } = {}) {
  const { findings, add } = collector();
  const p = parsePermissions(model);
  for (const name of p.missingSheets) add('error', 'MISSING_SHEET', `Required sheet "${name}" is missing (${PERM_SHEETS.join(', ')}). Ask the BA to confirm which sheet holds that information.`);
  for (const [name, required] of Object.entries(PERM_REQUIRED)) {
    const t = p.tables[name];
    if (!t) continue;
    const have = new Set(t.headers.map(h => h.name));
    for (const h of required.filter(h => !have.has(h))) add('error', 'MISSING_HEADER', `Sheet "${name}" row 1 has no "${h}" header, so it cannot be read reliably. Ask the BA which column holds it.`, name, 'A1');
  }
  // Groups: duplicates, parents, cycles.
  const codes = new Map();
  for (const g of p.groups) {
    if (!g.code) { add('warning', 'GROUP_NO_CODE', `Groups row ${g.source.row} has no Group Code.`, 'Groups', `A${g.source.row}`); continue; }
    if (codes.has(g.code)) add('error', 'DUPLICATE_GROUP_CODE', `Group code "${g.code}" is defined twice (rows ${codes.get(g.code)} and ${g.source.row}). Which one is correct?`, 'Groups', g.cells['Group Code']);
    else codes.set(g.code, g.source.row);
  }
  const parentOf = new Map(p.groups.filter(g => g.code).map(g => [g.code, g.parent]));
  for (const g of p.groups) if (g.parent && !codes.has(g.parent)) add('error', 'UNKNOWN_PARENT_GROUP', `Parent Group Code "${g.parent}" of group "${g.code}" is not defined in Groups. Should it be added, or is the code wrong?`, 'Groups', g.cells['Parent Group Code']);
  const reported = new Set();
  for (const g of p.groups) {
    const path = [];
    for (let c = g.code; c && codes.has(c) && !path.includes(c); c = parentOf.get(c)) path.push(c);
    const next = path.length ? parentOf.get(path.at(-1)) : undefined;
    if (next && path.includes(next) && !reported.has(next)) {
      path.slice(path.indexOf(next)).forEach(x => reported.add(x));
      add('error', 'GROUP_PARENT_CYCLE', `Group parents form a cycle: ${[...path.slice(path.indexOf(next)), next].join(' -> ')}. Which parent link should be removed?`, 'Groups', g.cells['Parent Group Code']);
    }
  }
  // Users: duplicates, group codes.
  const users = new Map();
  for (const u of p.users) {
    if (u.code) { if (users.has(u.code)) add('error', 'DUPLICATE_USER_CODE', `User code "${u.code}" is defined twice (rows ${users.get(u.code)} and ${u.source.row}). Which one is correct?`, 'Users', u.cells['User Code / Login Name']); else users.set(u.code, u.source.row); }
    for (const c of u.groupCodes) if (!codes.has(c)) add('error', 'UNKNOWN_GROUP_CODE', `User "${u.code || `row ${u.source.row}`}" lists group code "${c}", which is not defined in Groups. Should the group be added, or is the code wrong?`, 'Users', u.cells['Group Codes']);
  }
  // Matrix symbols.
  const allowed = new Set(p.legend);
  for (const [name, headers] of Object.entries(PERM_MATRIX)) {
    const t = p.tables[name];
    if (!t) continue;
    for (const r of t.rows) for (const h of headers) {
      const v = r.values[h], cell = r.cells[h];
      if (v && !r.cells[`${h}#inherited`] && !allowed.has(v)) add('error', 'INVALID_LEGEND_SYMBOL', `Sheet "${name}" ${cell} (${h}) contains "${v}"; the legend allows only ${[...allowed].map(x => `"${x}"`).join(', ')} or blank. What permission does it mean?`, name, cell);
    }
  }
  // Passwords never belong in the workbook.
  for (const [name, t] of Object.entries(p.tables)) for (const h of t.headers.filter(h => /password|m[aậ]t kh[aẩ]u/iu.test(plain(h.name)))) {
    for (const r of t.rows) if (r.values[h.name]) add('error', 'PASSWORD_VALUE', `Column "${h.name}" has a value at ${r.cells[h.name]}. Do not put passwords in the workbook: ask the BA to remove it and rotate that credential if it was real.`, name, r.cells[h.name]);
  }
  addMergeInfo(p, add, true);
  addSampleFindings(model, add, allowSample);
  return findings;
}

function addMergeInfo(parsed, add, permissions = false) {
  for (const meta of Object.values(parsed.sheets)) {
    if (meta.merges.length) add('info', 'MERGED_CELLS', `Sheet "${meta.name}" has ${meta.merges.length} merged range(s) (${meta.merges.slice(0, 6).join(', ')}${meta.merges.length > 6 ? ', ...' : ''}).${permissions ? ' Inspect the layout visually (see permission-workbook-intake.md); a blank cell inside a merge inherits its anchor.' : ' Inspect the layout visually.'}`, meta.name);
    if (meta.hasComments) add('info', 'COMMENTS', `Sheet "${meta.name}" has comments or notes. Read their text and anchor cells${permissions ? ' (permission-workbook-intake.md)' : ''}; do not treat a comment as an accepted rule.`, meta.name);
  }
}
function addSampleFindings(model, add, allowSample) {
  const hits = [];
  for (const s of model.sheets) for (const [r, c] of s.cells) if (hasSampleMarker(c.value)) hits.push(`${s.name}!${r}`);
  if (hits.length) add(allowSample ? 'info' : 'warning', 'SAMPLE_ROWS', `${hits.length} synthetic sample cell(s) ("${SAMPLE_MARKER}" / "SYNTHETIC EXAMPLE") remain, first at ${hits.slice(0, 4).join(', ')}. Ask the BA to remove the example rows or confirm they are not policy.`, hits[0].split('!')[0], hits[0].split('!')[1]);
}

export const CHECKS = { workflow: checkWorkflow, structure: checkStructure, permissions: checkPermissions };

export async function runCheck(file, type, options = {}) {
  let model;
  try { model = await readXlsx(file); } catch (e) { return { model: null, findings: [{ severity: 'error', code: 'INVALID_XLSX', message: e.message }] }; }
  return { model, findings: [...checkCommon(model, type, options), ...CHECKS[type](model, options)] };
}

// ---------- baseline diff (changes by BA) ----------
const rowKey = v => `${norm(v[3]).toLowerCase()}|${norm(v[1]).toLowerCase()}`;
/** Workflow rows per sheet: { sheetName: [{ row, values[8] }] } (sample and non-workflow sheets skipped). */
export function workflowRows(model) {
  const out = {};
  for (const s of model.sheets) {
    if (!isWorkflowSheet(s) || hasSampleMarker(cellText(s, 'A1')) || /vi ?du|gia ?lap|sample/iu.test(plain(s.name))) continue;
    const rows = [], { maxRow } = usedRange(s);
    for (let r = WORKFLOW_HEADER_ROW + 1; r <= maxRow; r++) {
      const values = Array.from({ length: 8 }, (_, i) => cellText(s, ref(i + 1, r)));
      if (values.some(Boolean)) rows.push({ row: r, values });
    }
    rows.lang = headerLang(s);
    out[s.name] = rows;
  }
  return out;
}
/** Compare a BA-returned model with the KE draft model. Cell refs point to the returned workbook (removed rows: the draft). */
export function diffWorkflowBaseline(returnedModel, baselineModel) {
  const now = workflowRows(returnedModel), was = workflowRows(baselineModel), changes = [];
  for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) {
    const a = was[name] ?? [], b = now[name] ?? [], headers = headersFor(b.lang ?? a.lang);
    const cellsOf = (row, values, side) => values.map((v, i) => (v ? { cell: ref(i + 1, row), column: headers[i].slice(0, 40), [side]: v } : null)).filter(Boolean);
    const keys = rows => rows.map(r => rowKey(r.values));
    const unique = ks => ks.every(k => k !== '|') && new Set(ks).size === ks.length;
    const byKey = unique(keys(a)) && unique(keys(b)), pairs = [], usedB = new Set(), lostA = [];
    a.forEach((ra, i) => {
      const j = byKey ? b.findIndex(rb => rowKey(rb.values) === rowKey(ra.values)) : (i < b.length ? i : -1);
      if (j >= 0) { pairs.push([ra, b[j]]); usedB.add(j); } else lostA.push(ra);
    });
    // Rows that lost their key because a status was renamed: pair them by action name (column D), then by position.
    const fuzzy = byKey ? lostA.slice() : [];
    for (const ra of fuzzy) {
      const act = norm(ra.values[3]).toLowerCase();
      if (!act) continue;
      const same = (arr, pred) => arr.filter(pred);
      const candidates = b.map((rb, j) => [rb, j]).filter(([rb, j]) => !usedB.has(j) && norm(rb.values[3]).toLowerCase() === act);
      const sameActionA = same(fuzzy, x => norm(x.values[3]).toLowerCase() === act && !pairs.some(([pa]) => pa === x));
      if (!candidates.length) continue;
      // With several rows sharing the action name, require the same assignee and a shared status to avoid wrong pairs.
      const best = candidates.filter(([rb]) => rb.values[0] === ra.values[0] && (rb.values[1] === ra.values[1] || rb.values[4] === ra.values[4]));
      const pick = candidates.length === 1 && sameActionA.length === 1 ? candidates[0] : best.length === 1 ? best[0] : null;
      if (!pick) continue;
      pairs.push([ra, pick[0]]); usedB.add(pick[1]); lostA.splice(lostA.indexOf(ra), 1);
    }
    for (const ra of lostA) changes.push({ sheet: name, type: 'removed', baselineRow: ra.row, align: byKey ? 'key' : 'index', cells: cellsOf(ra.row, ra.values, 'old') });
    b.forEach((rb, j) => { if (!usedB.has(j)) changes.push({ sheet: name, type: 'added', row: rb.row, align: byKey ? 'key' : 'index', cells: cellsOf(rb.row, rb.values, 'new') }); });
    // Status renames: an old status value in B/E that no longer appears anywhere in returned B/E and maps to one new value.
    const statusCols = [1, 4], nowStatuses = new Set(b.flatMap(r => statusCols.map(i => r.values[i]).filter(Boolean)));
    const mapping = new Map(), conflicts = new Set();
    for (const [ra, rb] of pairs) for (const i of statusCols) {
      const o = ra.values[i], n = rb.values[i];
      if (!o || !n || o === n) continue;
      if (mapping.has(o) && mapping.get(o) !== n) conflicts.add(o); else mapping.set(o, n);
    }
    const wasStatuses = new Set(a.flatMap(r => statusCols.map(i => r.values[i]).filter(Boolean)));
    const renames = new Map([...mapping].filter(([o, n]) => !conflicts.has(o) && !nowStatuses.has(o) && !wasStatuses.has(n)));
    const renameCells = new Map([...renames.keys()].map(o => [o, []]));
    for (const [ra, rb] of pairs) {
      const cells = [];
      for (let i = 0; i < 8; i++) {
        if (ra.values[i] === rb.values[i]) continue;
        const c = { cell: ref(i + 1, rb.row), column: headers[i].slice(0, 40), old: ra.values[i], new: rb.values[i] };
        if (statusCols.includes(i) && renames.get(ra.values[i]) === rb.values[i]) renameCells.get(ra.values[i]).push(c); else cells.push(c);
      }
      if (cells.length) changes.push({ sheet: name, type: 'modified', row: rb.row, baselineRow: ra.row, align: byKey ? 'key' : 'index', cells });
    }
    for (const [o, n] of renames) changes.push({ sheet: name, type: 'renamed', row: renameCells.get(o)[0]?.cell ? Number(renameCells.get(o)[0].cell.slice(1)) : 0, from: o, to: n, message: `status renamed ${o} -> ${n}`, cells: renameCells.get(o) });
  }
  const rank = { renamed: 0, modified: 1, added: 2, removed: 3 };
  return changes.sort((x, y) => x.sheet.localeCompare(y.sheet) || rank[x.type] - rank[y.type] || (x.row ?? x.baselineRow) - (y.row ?? y.baselineRow));
}
export function formatChanges(changes) {
  if (!changes) return '';
  if (!changes.length) return '\nChanges by BA vs draft: none.';
  const q = v => JSON.stringify(v ?? '');
  const lines = [`\nChanges by BA vs draft: ${changes.length} row change(s)`];
  for (const c of changes) {
    if (c.type === 'renamed') { lines.push(`RENAMED  [${c.sheet}] ${c.message} (${c.cells.length} cell(s): ${c.cells.map(x => x.cell).join(', ')})`); continue; }
    lines.push(`${c.type.toUpperCase().padEnd(8)} [${c.sheet} ${c.type === 'removed' ? `draft row ${c.baselineRow}` : `row ${c.row}`}]`);
    for (const x of c.cells) lines.push(c.type === 'modified' ? `    ${x.cell}: ${q(x.old)} -> ${q(x.new)}` : `    ${x.cell}: ${q(x.old ?? x.new)}`);
  }
  return lines.join('\n');
}

export function summarize(findings) {
  const count = s => findings.filter(f => f.severity === s).length;
  return { errors: count('error'), warnings: count('warning'), info: count('info') };
}

export function formatHuman(file, type, findings, changes) {
  const s = summarize(findings), order = { error: 0, warning: 1, info: 2 };
  const lines = [`workbook:check ${type}  ${path.basename(file)}`, `Result: ${s.errors ? 'FAIL' : 'PASS'} (${s.errors} errors, ${s.warnings} warnings, ${s.info} info)`];
  for (const f of [...findings].sort((a, b) => order[a.severity] - order[b.severity])) lines.push(`${f.severity.toUpperCase().padEnd(7)} [${where(f)}] ${f.code}: ${f.message}`);
  return lines.join('\n') + formatChanges(changes);
}

export const HELP = `Usage: node scripts/workbook-check.mjs --type workflow|structure|permissions <file.xlsx> [--json] [--allow-sample] [--returned [--baseline <draft.xlsx>]]

Read-only checker; never writes or repairs a workbook. Exit code 0 = pass, 1 = errors, 2 = bad usage/unreadable file.
  --type <t>        workflow (Vietnamese or English template), structure or permissions
  --json            machine-readable output (for workflow files this is the way to read the parsed rows' findings and changes)
  --allow-sample    treat the packaged template/sample sheets as acceptable
  --returned        workflow only: BA-returned workbook (style/label/sample issues are warnings)
  --baseline <xlsx> with --returned: list changes by BA against the KE draft (status renames reported once)
  -h, --help        show this help`;
export function parseArgs(argv) {
  const o = { json: false, allowSample: false, file: undefined, type: undefined, out: undefined, returned: false, baseline: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--type') o.type = argv[++i]; else if (a === '--json') o.json = true; else if (a === '--allow-sample') o.allowSample = true;
    else if (a === '--returned') o.returned = true; else if (a === '--baseline') o.baseline = argv[++i];
    else if (a === '--out') o.out = argv[++i]; else if (a.startsWith('--')) throw new Error(`Unknown option ${a}`); else o.file = a;
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) { console.log(HELP); process.exit(0); }
    if (!CHECKS[o.type] || !o.file) throw new Error('Usage: node scripts/workbook-check.mjs --type workflow|structure|permissions <file.xlsx> [--json] [--allow-sample] [--returned [--baseline <draft.xlsx>]]');
    if ((o.returned || o.baseline) && o.type !== 'workflow') throw new Error('--returned and --baseline apply to --type workflow only');
    if (o.baseline && !o.returned) throw new Error('--baseline requires --returned');
    const { model, findings } = await runCheck(o.file, o.type, { allowSample: o.allowSample, returned: o.returned });
    let changes;
    if (o.baseline && model) {
      try { changes = diffWorkflowBaseline(model, await readXlsx(o.baseline)); }
      catch (e) { findings.push({ severity: 'warning', code: 'BASELINE_UNREADABLE', message: `Baseline draft could not be read (${e.message}); changes by BA were not computed.` }); }
    }
    const s = summarize(findings);
    console.log(o.json ? JSON.stringify({ file: path.basename(o.file), type: o.type, ...(o.returned ? { returned: true } : {}), ok: !s.errors, summary: s, findings, ...(changes ? { changesByBA: changes } : {}) }, null, 2) : formatHuman(o.file, o.type, findings, changes));
    process.exitCode = s.errors ? 1 : 0;
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
