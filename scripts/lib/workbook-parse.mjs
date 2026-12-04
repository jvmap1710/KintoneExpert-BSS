// Normalizes the Structure and Permissions BA workbooks into plain objects with source refs.
// Pure functions over a model returned by readXlsx(); nothing is written or evaluated.
import { cellText, splitRef, ref, usedRange } from './xlsx-reader.mjs';

export const SAMPLE_MARKER = 'VÍ DỤ GIẢ LẬP';
// English twins of the sample label (English Permissions template: "SYNTHETIC EXAMPLE"; English Workflow template: "SYNTHETIC SAMPLE").
export const SAMPLE_MARKERS = [SAMPLE_MARKER, 'SYNTHETIC EXAMPLE', 'SYNTHETIC SAMPLE'];
export const hasSampleMarker = text => SAMPLE_MARKERS.some(marker => String(text).includes(marker));
export const norm = s => String(s ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
export const findSheet = (model, name) => model.sheets.find(s => norm(s.name).toLowerCase() === name.toLowerCase());

export function parseRange(text) {
  const m = /^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/u.exec(text ?? '');
  if (!m) return null;
  const a = splitRef(m[1] + m[2]), b = m[3] ? splitRef(m[3] + m[4]) : a;
  return { c1: a.col, r1: a.row, c2: b.col, r2: b.row };
}

/**
 * Reads a header-row table. Merge anchors are inherited inside their bounds.
 * Note rows sit inside the data area of the packaged Permissions template (legend/guidance row below the sample rows)
 * and are skipped explicitly, never read as data: (1) a one-row merge that starts in column A and spans several columns;
 * (2) after unmerging, a long text whose only filled cell is in column A (a data row always has more than the first column).
 * Skipped rows are returned in `notes`.
 */
export function readTable(sheet, headerRow = 1) {
  const headers = [];
  for (const [r, c] of sheet.cells) {
    const p = splitRef(r);
    if (p.row === headerRow && String(c.value).trim()) headers.push({ name: norm(c.value), col: p.col, ref: r });
  }
  headers.sort((a, b) => a.col - b.col);
  const merges = sheet.merges.map(parseRange).filter(Boolean);
  const rows = [], notes = [];
  const lastRow = usedRange(sheet).maxRow;
  for (let row = headerRow + 1; row <= lastRow; row++) {
    const note = merges.find(m => m.r1 === row && m.r2 === row && m.c1 === 1 && m.c2 > 1);
    if (note && cellText(sheet, ref(1, row))) { notes.push({ ref: ref(1, row), text: cellText(sheet, ref(1, row)) }); continue; }
    const filled = [...sheet.cells].filter(([r, c]) => splitRef(r).row === row && String(c.value).trim());
    if (filled.length === 1 && splitRef(filled[0][0]).col === 1 && String(filled[0][1].value).trim().length >= 40) {
      notes.push({ ref: filled[0][0], text: cellText(sheet, filled[0][0]) });
      continue;
    }
    const values = {}, cells = {};
    let own = false;
    for (const h of headers) {
      const r = ref(h.col, row);
      let value = cellText(sheet, r), inherited = false;
      if (value) own = true;
      else {
        const m = merges.find(x => h.col >= x.c1 && h.col <= x.c2 && row >= x.r1 && row <= x.r2 && !(x.c1 === h.col && x.r1 === row));
        if (m) { value = cellText(sheet, ref(m.c1, m.r1)); inherited = Boolean(value); }
      }
      if (!(h.name in values)) { values[h.name] = value; cells[h.name] = r; if (inherited) cells[`${h.name}#inherited`] = true; }
    }
    if (own) rows.push({ row, values, cells });
  }
  return { headers, rows, notes };
}

const entry = (sheet, r) => ({ source: { sheet: sheet.name, row: r.row }, cells: r.cells });
const sheetMeta = s => s && ({ name: s.name, hidden: s.hidden, merges: s.merges, hasComments: s.hasComments });

// ---------- Permissions ----------
export const PERM_SHEETS = ['Groups', 'Users', 'Apps', 'Records', 'Fields'];
export const PERM_MATRIX = {
  Apps: ['View records', 'Add records', 'Edit records', 'Delete records', 'Manage app', 'Import from file', 'Export to file'],
  Records: ['View', 'Edit', 'Delete'],
  Fields: ['View', 'Edit'],
};
export const PERM_REQUIRED = {
  Groups: ['Group Code', 'Parent Group Code'], Users: ['User Code / Login Name', 'Group Codes'],
  Apps: ['App', ...PERM_MATRIX.Apps], Records: ['App', ...PERM_MATRIX.Records], Fields: ['App', 'Field', ...PERM_MATRIX.Fields],
};
export const splitCodes = v => String(v ?? '').split(';').map(norm).filter(Boolean);

export function readLegend(model) {
  const symbols = new Set();
  for (const s of model.sheets) for (const c of s.cells.values()) {
    const found = [...String(c.value).matchAll(/(?:^|[\s:;,(])(\S)\s*=\s/gu)].map(m => m[1]);
    if (found.length >= 2) found.forEach(x => symbols.add(x));
  }
  return symbols.size ? [...symbols] : ['O', 'X'];
}

export function parsePermissions(model) {
  const out = { sheets: {}, tables: {}, legend: readLegend(model), missingSheets: [] };
  for (const name of PERM_SHEETS) {
    const sheet = findSheet(model, name);
    if (!sheet) { out.missingSheets.push(name); continue; }
    out.sheets[name] = sheetMeta(sheet);
    out.tables[name] = { sheet, ...readTable(sheet) };
  }
  const pick = (name, fn) => (out.tables[name]?.rows ?? []).map(r => ({ ...fn(r.values), ...entry(out.tables[name].sheet, r) }));
  const matrix = (name, v) => Object.fromEntries(PERM_MATRIX[name].map(h => [h, v[h] ?? '']));
  out.groups = pick('Groups', v => ({ code: v['Group Code'], name: v['Group Name'], parent: v['Parent Group Code'], description: v.Description, requestedOperation: v['Requested Operation'], note: v.Note }));
  out.users = pick('Users', v => ({ code: v['User Code / Login Name'], displayName: v['Display Name'], email: v.Email, groupCodes: splitCodes(v['Group Codes']), requestedOperation: v['Requested Operation'], note: v.Note }));
  out.apps = pick('Apps', v => ({ space: v.Space, app: v.App, type: v.Type, principal: v['User, Group, or Department'], permissions: matrix('Apps', v) }));
  out.records = pick('Records', v => ({ space: v.Space, app: v.App, priority: v.Priority, condition: v['Target Records / Condition'], type: v.Type, principal: v['User, Group, or Department'], permissions: matrix('Records', v) }));
  out.fields = pick('Fields', v => ({ space: v.Space, app: v.App, type: v.Type, principal: v['User, Group, or Department'], field: v.Field, permissions: matrix('Fields', v) }));
  return out;
}

// ---------- Structure ----------
export const STRUCT_SHEETS = ['Danh sách app', 'Database', 'Plug-in', 'Views', 'Customization', 'Value List'];
export const STRUCT_HEADERS = {
  'Danh sách app': ['Space', 'App', 'Có workflow'],
  Database: ['Space', 'App', 'Field Name', 'Field Code', 'Field Type', 'Field Group or Table', 'Required (x) or not?', 'Appearance Condition', 'Default Value', 'Value List', 'Formula', 'Key?', 'Config', 'Note', 'Customization'],
  Views: ['App', 'View No.', 'View Name', 'View type', 'Visible fields and column order', 'Filter', 'Sort by', 'Ascending/Descending'],
  Customization: ['App', 'Subject', 'Customization Description'],
  'Value List': ['Field Type'],
};
export const STRUCT_KEY_HEADERS = { Database: ['App', 'Field Code', 'Field Type'] };
export const PLUGIN_BLOCKS = [
  ['Data Transfer Plug-in', ['App', 'Plug-in Name', 'Setting Name', 'Trigger Conditions', 'Process action', 'Destination app', 'Field in destination (match)', 'Operator', 'Field in this app (match)', 'Destination app field', 'Field in this app', 'Add new if not found']],
  ['Conditional Display Plug-in', ['STT', 'App', 'Condition', 'Output']],
  ['Table Numbering Plug-in', ['App', 'Number field']],
  ['Advanced Lookup Plug-in', ['App', 'Lookup field', 'Datasource app field', 'Condition', 'In-app field']],
  ['Table Lookup Plug-in', ['App', 'The Lookup field', 'Allow editing of table lookup values', 'Run all lookup fields automatically', 'Datasource table', 'Endpoint table', 'Datasource table field', 'Endpoint table field']],
  ['Related Records Auto-Calculation Plug-in', ['Apps', 'When Should Calculation Occur?', 'Related Record Field', 'Field in Related Record', 'Calculation Type', 'Output Field']],
  ['Calculate and Fill Plug-in', ['App', 'Settings', 'Trigger Events', 'Trigger Conditions', 'Field to Fill', 'Value']],
  ['Conditional Table Summation Plug-in', ['App', 'Table', 'Table Column Fields', 'Condition', 'Value', 'Output']],
  ['Process Management History Plug-in', ['App', 'Process Management History Table', 'Datetime', 'Status Before', 'Status After', 'Action', 'Assignee', 'Elapsed Time (Min)']],
];
// Field types without a field code in Kintone.
export const CODELESS_TYPES = new Set(['label', 'border', 'blank space']);

export function parsePluginBlocks(sheet) {
  const blocks = [];
  for (const [title, expected] of PLUGIN_BLOCKS) {
    const at = [...sheet.cells].find(([, c]) => norm(c.value) === title);
    if (!at) { blocks.push({ title, found: false, expected, headers: [], rows: [], problems: ['block title not found'] }); continue; }
    const p = splitRef(at[0]), hr = p.row + 1;
    const headers = [];
    for (let c = p.col; cellText(sheet, ref(c, hr)); c++) headers.push({ name: norm(cellText(sheet, ref(c, hr))), col: c });
    const problems = [];
    if (headers.map(h => h.name).join('|') !== expected.join('|')) problems.push(`headers under "${title}" (row ${hr}) differ from the template`);
    const rows = [];
    for (let r = hr + 1; headers.some(h => cellText(sheet, ref(h.col, r))); r++) {
      const values = {}, cells = {};
      headers.forEach(h => { values[h.name] = cellText(sheet, ref(h.col, r)); cells[h.name] = ref(h.col, r); });
      rows.push({ row: r, values, cells, source: { sheet: sheet.name, row: r } });
    }
    blocks.push({ title, found: true, titleCell: at[0], headerRow: hr, expected, headers: headers.map(h => h.name), rows, problems });
  }
  return blocks;
}

export function parseStructure(model) {
  const out = { sheets: {}, missingSheets: [], tables: {} };
  for (const name of STRUCT_SHEETS) {
    const sheet = findSheet(model, name);
    if (!sheet) { out.missingSheets.push(name); continue; }
    out.sheets[name] = sheetMeta(sheet);
    if (name !== 'Plug-in') out.tables[name] = { sheet, ...readTable(sheet) };
  }
  const rowsOf = (name, fn) => (out.tables[name]?.rows ?? []).map(r => ({ ...fn(r.values), ...entry(out.tables[name].sheet, r) }));
  out.apps = rowsOf('Danh sách app', v => ({ space: v.Space, app: v.App, hasWorkflow: v['Có workflow'] }));
  out.fields = rowsOf('Database', v => ({ space: v.Space, app: v.App, name: v['Field Name'], code: v['Field Code'], type: v['Field Type'], group: v['Field Group or Table'], required: v['Required (x) or not?'], appearanceCondition: v['Appearance Condition'], defaultValue: v['Default Value'], valueList: v['Value List'], formula: v.Formula, key: v['Key?'], config: v.Config, note: v.Note, customization: v.Customization }));
  out.plugins = out.sheets['Plug-in'] ? parsePluginBlocks(findSheet(model, 'Plug-in')) : [];
  out.views = rowsOf('Views', v => ({ app: v.App, no: v['View No.'], name: v['View Name'], type: v['View type'], fields: v['Visible fields and column order'], filter: v.Filter, sortBy: v['Sort by'], order: v['Ascending/Descending'] }));
  out.customizations = rowsOf('Customization', v => ({ app: v.App, subject: v.Subject, description: v['Customization Description'] }));
  out.valueList = (out.tables['Value List']?.rows ?? []).map(r => r.values['Field Type']).filter(Boolean);
  return out;
}
