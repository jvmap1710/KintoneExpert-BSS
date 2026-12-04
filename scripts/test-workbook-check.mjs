// Tests for workbook:check / workbook:read using the packaged blank assets as fixtures.
// Failing cases mutate the in-memory parsed model; no customer data and no files are written outside a temp dir.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readXlsx } from './lib/xlsx-reader.mjs';
import { checkCommon, checkWorkflow, checkStructure, checkPermissions, summarize, HEADER_FILL, diffWorkflowBaseline } from './workbook-check.mjs';
import { buildExtract, validateOutPath, writeExtract } from './workbook-read.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assets = path.join(root, 'skills/ke-document-writer/assets');
const files = { workflow: 'KE-BA-Workflow-BusinessRules-Template-vi.xlsx', structure: 'KE-BA-Structure-Template-v3.xlsx', permissions: 'KE-BA-Permissions-Template-vi.xlsx', workflowEn: 'KE-BA-Workflow-BusinessRules-Template-en.xlsx', permissionsEn: 'KE-BA-Permissions-Template-en.xlsx' };
const load = type => readXlsx(path.join(assets, files[type]));
const checkType = type => ({ workflowEn: 'workflow', permissionsEn: 'permissions' })[type] ?? type;
const sheet = (m, name) => m.sheets.find(s => s.name === name);
const put = (m, s, ref, value, styleIndex = 0) => sheet(m, s).cells.set(ref, { value, styleIndex });
const has = (findings, code, severity) => findings.some(f => f.code === code && (!severity || f.severity === severity));
const expect = (findings, code, severity, cell) => {
  const f = findings.find(x => x.code === code && x.severity === severity);
  assert(f, `Expected ${severity} ${code}; got ${findings.map(x => x.code).join(',')}`);
  if (cell) assert.equal(f.cell, cell, `${code} cell ref`);
};

// --- reader basics
const wf = await load('workflow');
assert.deepEqual(wf.sheets.map(s => s.name), ['01_HuongDan', '02_Workflow', '03_ViDu_GiaLap']);
assert.equal(sheet(wf, '02_Workflow').cells.get('A4').value, 'Assignees');
assert.equal(wf.fillOf(sheet(wf, '02_Workflow'), 'A4'), HEADER_FILL);
assert.deepEqual(sheet(wf, '02_Workflow').merges, ['A1:H1', 'A2:H2']);

// --- CLI on packaged assets
const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/workbook-check.mjs'), ...args], { encoding: 'utf8' });
for (const type of Object.keys(files)) {
  const r = cli('--type', checkType(type), path.join(assets, files[type]), '--allow-sample');
  assert.equal(r.status, 0, `${type} packaged asset must pass with --allow-sample:\n${r.stdout}${r.stderr}`);
  const j = JSON.parse(cli('--type', checkType(type), path.join(assets, files[type]), '--allow-sample', '--json').stdout);
  assert.equal(j.ok, true); assert.equal(j.summary.errors, 0);
}
assert.equal(cli('--type', 'workflow', path.join(assets, files.workflow)).status, 1, 'sample sheet and empty input are errors without --allow-sample');
assert.equal(cli('--type', 'structure', path.join(assets, files.structure)).status, 0, 'BA input types only warn on sample rows');
assert.notEqual(cli('--type', 'workflow', path.join(root, 'package.json')).status, 0, 'non-xlsx is rejected');
assert.match(cli('--type', 'permissions', path.join(assets, files.permissions)).stdout, /INFO .*MERGED_CELLS/u);

// --- workflow (strict)
async function filledWorkflow() {
  const m = await load('workflow');
  m.sheets = m.sheets.filter(s => s.name !== '03_ViDu_GiaLap');
  put(m, '02_Workflow', 'A1', 'WORKFLOW — App: Request | Luồng: Xử lý | Trạng thái ban đầu: Nháp | Draft — chờ BA review');
  [['Người tạo', 'Nháp', 'Đã điền', 'Gửi duyệt', 'Chờ duyệt', 'Rule']].forEach((row, i) => row.forEach((v, c) => put(m, '02_Workflow', `${'ABCDEF'[c]}${5 + i}`, v)));
  return m;
}
const runWorkflow = (m, o) => [...checkCommon(m, 'workflow'), ...checkWorkflow(m, o)];
{
  const ok = runWorkflow(await filledWorkflow());
  assert.equal(summarize(ok).errors, 0, JSON.stringify(ok));
  assert.equal(summarize(ok).warnings, 0, JSON.stringify(ok));
  const blank = runWorkflow(await load('workflow'), { allowSample: true });
  assert.equal(summarize(blank).errors, 0);
  expect(runWorkflow(await load('workflow')), 'SAMPLE_SHEET', 'error');
  let m = await filledWorkflow();
  const b4 = sheet(m, '02_Workflow').cells.get('B4'), c4 = sheet(m, '02_Workflow').cells.get('C4');
  [b4.value, c4.value] = [c4.value, b4.value];
  expect(runWorkflow(m), 'HEADER_MISMATCH', 'error', 'B4');
  m = await filledWorkflow();
  put(m, '02_Workflow', 'A4', 'Assignees', sheet(m, '02_Workflow').cells.get('A5')?.styleIndex ?? sheet(m, '01_HuongDan').cells.get('A3').styleIndex);
  expect(runWorkflow(m), 'HEADER_FILL', 'error', 'A4');
  m = await filledWorkflow(); put(m, '02_Workflow', 'I4', 'Ghi chú');
  expect(runWorkflow(m), 'EXTRA_COLUMN', 'error', 'I4');
  m = await filledWorkflow(); sheet(m, '02_Workflow').cells.get('A5').formula = 'A1';
  expect(runWorkflow(m), 'FORMULA', 'error');
  m = await filledWorkflow(); m.sheets.push({ ...sheet(m, '01_HuongDan'), name: 'Business Rules', cells: new Map(), merges: [] });
  expect(runWorkflow(m), 'SEPARATE_BUSINESS_RULES_SHEET', 'error');
  m = await filledWorkflow(); sheet(m, '02_Workflow').hidden = true;
  expect(runWorkflow(m), 'HIDDEN_SHEET', 'error');
  m = await filledWorkflow(); for (const c of 'ABCDEF') sheet(m, '02_Workflow').cells.delete(`${c}5`);
  expect(runWorkflow(m), 'NO_DATA_ROWS', 'error');
  m = await filledWorkflow(); put(m, '02_Workflow', 'A1', 'WORKFLOW — App: Request | Luồng: Xử lý');
  expect(runWorkflow(m), 'NO_DRAFT_LABEL', 'warning');
  m = await filledWorkflow(); m.sheets = m.sheets.filter(s => s.name !== '01_HuongDan');
  expect(runWorkflow(m), 'NO_GUIDANCE_SHEET', 'error');
  m = await filledWorkflow(); m.parts.push('xl/vbaProject.bin', 'xl/externalLinks/externalLink1.xml', 'xl/embeddings/oleObject1.bin');
  for (const code of ['MACROS', 'EXTERNAL_LINKS', 'EMBEDDED_OLE']) expect(runWorkflow(m), code, 'error');
  m = await filledWorkflow(); put(m, '02_Workflow', 'A6', 'Người duyệt');
  expect(runWorkflow(m), 'ROW_INCOMPLETE', 'warning', 'A6');
}

// --- workflow returned mode (BA-returned workbook) and baseline diff
const runReturned = (m, o = {}) => [...checkCommon(m, 'workflow', { returned: true }), ...checkWorkflow(m, { returned: true, ...o })];
{
  const rows = async () => { const m = await filledWorkflow(); [['Người duyệt', 'Chờ duyệt', 'Đủ điều kiện', 'Duyệt', 'Đã duyệt', 'Rule 2'], ['Người duyệt', 'Chờ duyệt', '', 'Từ chối', 'Nháp', '']].forEach((row, i) => row.forEach((v, c) => put(m, '02_Workflow', `${'ABCDEF'[c]}${6 + i}`, v))); return m; };
  const ok = runReturned(await rows());
  assert.equal(summarize(ok).errors, 0, JSON.stringify(ok));
  // style issues are warnings
  let m = await rows();
  put(m, '02_Workflow', 'A4', 'Assignees', sheet(m, '01_HuongDan').cells.get('A3').styleIndex);
  put(m, '02_Workflow', 'A1', 'WORKFLOW — App: … | Luồng: …');
  m.sheets.push({ ...sheet(await load('workflow'), '03_ViDu_GiaLap') });
  m.sheets.push({ ...sheet(m, '01_HuongDan'), name: 'Ghi chu', cells: new Map(), merges: [] });
  sheet(m, '02_Workflow').cells.get('A5').formula = 'A1';
  put(m, '02_Workflow', 'J7', 'ghi chú');
  const f = runReturned(m);
  assert.equal(summarize(f).errors, 0, JSON.stringify(f));
  for (const code of ['HEADER_FILL', 'NO_DRAFT_LABEL', 'TITLE_PLACEHOLDER', 'SAMPLE_SHEET', 'UNRECOGNIZED_SHEET', 'FORMULA', 'EXTRA_COLUMN']) expect(f, code, 'warning');
  m = await rows(); sheet(m, '02_Workflow').hidden = true; expect(runReturned(m), 'HIDDEN_SHEET', 'warning');
  // structural problems stay errors
  m = await rows(); const b4 = sheet(m, '02_Workflow').cells.get('B4'), c4 = sheet(m, '02_Workflow').cells.get('C4'); [b4.value, c4.value] = [c4.value, b4.value];
  expect(runReturned(m), 'HEADER_MISMATCH', 'error', 'B4');
  m = await rows(); put(m, '02_Workflow', 'I4', 'Ghi chú'); expect(runReturned(m), 'EXTRA_COLUMN', 'error', 'I4');
  m = await rows(); m.sheets.push({ ...sheet(m, '01_HuongDan'), name: 'Business Rules', cells: new Map(), merges: [] });
  expect(runReturned(m), 'SEPARATE_BUSINESS_RULES_SHEET', 'error');
  m = await rows(); for (const r of [5, 6, 7]) for (const c of 'ABCDEF') sheet(m, '02_Workflow').cells.delete(`${c}${r}`);
  expect(runReturned(m), 'NO_DATA_ROWS', 'error');
  m = await rows(); m.parts.push('xl/vbaProject.bin'); expect(runReturned(m), 'MACROS', 'error');
  // baseline diff
  const draft = await rows(); let ret = await rows();
  assert.deepEqual(diffWorkflowBaseline(ret, draft), []);
  put(ret, '02_Workflow', 'F6', 'Rule 2 sửa'); // modified
  for (const c of 'ABCDEF') sheet(ret, '02_Workflow').cells.delete(`${c}7`); // removed (Từ chối)
  ['Người tạo', 'Chờ duyệt', '', 'Hủy', 'Đã hủy', ''].forEach((v, c) => v && put(ret, '02_Workflow', `${'ABCDEF'[c]}8`, v)); // added
  const d = diffWorkflowBaseline(ret, draft);
  assert.deepEqual(d.map(x => x.type).sort(), ['added', 'modified', 'removed']);
  const mod = d.find(x => x.type === 'modified');
  assert.deepEqual(mod.cells.map(x => [x.cell, x.old, x.new]), [['F6', 'Rule 2', 'Rule 2 sửa']]);
  assert.equal(d.find(x => x.type === 'added').row, 8);
  assert.equal(d.find(x => x.type === 'removed').baselineRow, 7);
  assert.equal(d.find(x => x.type === 'removed').cells.find(x => x.cell === 'D7').old, 'Từ chối');
}
// CLI: returned + baseline on packaged assets
{
  const wfFile = path.join(assets, files.workflow);
  const r = cli('--type', 'workflow', '--returned', '--baseline', wfFile, wfFile, '--json');
  const j = JSON.parse(r.stdout);
  assert.equal(r.status, 1, 'template has no data rows: still an error in returned mode'); assert(j.findings.some(x => x.code === 'NO_DATA_ROWS' && x.severity === 'error'));
  assert(j.findings.some(x => x.code === 'SAMPLE_SHEET' && x.severity === 'warning')); assert.deepEqual(j.changesByBA, []);
  assert.match(cli('--type', 'workflow', '--returned', '--baseline', wfFile, wfFile).stdout, /Changes by BA vs draft: none/u);
  assert.notEqual(cli('--type', 'structure', '--returned', path.join(assets, files.structure)).status, 0);
}

// --- structure (lenient BA input)
const runStructure = (m, o = {}) => [...checkCommon(m, 'structure'), ...checkStructure(m, o)];
{
  const base = runStructure(await load('structure'));
  assert.equal(summarize(base).errors, 0); expect(base, 'SAMPLE_ROWS', 'warning');
  assert(!has(runStructure(await load('structure'), { allowSample: true }), 'SAMPLE_ROWS', 'warning'));
  let m = await load('structure'); put(m, 'Database', 'B4', 'Yêu cầu mẫu'); // same App + request_code as row 2
  expect(runStructure(m), 'DUPLICATE_FIELD_CODE', 'error', 'D4');
  m = await load('structure'); put(m, 'Database', 'E3', 'Super Number');
  expect(runStructure(m), 'UNKNOWN_FIELD_TYPE', 'warning', 'E3');
  m = await load('structure'); sheet(m, 'Database').cells.delete('D3');
  expect(runStructure(m), 'FIELD_NO_CODE', 'warning', 'D3');
  m = await load('structure'); sheet(m, 'Database').cells.delete('E3');
  expect(runStructure(m), 'FIELD_NO_TYPE', 'warning', 'E3');
  m = await load('structure'); put(m, 'Plug-in', 'D2', 'Trigger');
  expect(runStructure(m), 'PLUGIN_BLOCK', 'warning');
  m = await load('structure'); m.sheets = m.sheets.filter(s => s.name !== 'Views');
  expect(runStructure(m), 'MISSING_SHEET', 'error');
  m = await load('structure'); put(m, 'Database', 'D1', 'Code');
  expect(runStructure(m), 'MISSING_HEADER', 'error');
  m = await load('structure'); sheet(m, 'Customization').cells.get('C2').formula = '1+1';
  expect(runStructure(m), 'FORMULA', 'warning');
}

// --- permissions (lenient BA input)
const runPerm = (m, o = {}) => [...checkCommon(m, 'permissions'), ...checkPermissions(m, o)];
{
  const base = runPerm(await load('permissions'));
  assert.equal(summarize(base).errors, 0); expect(base, 'SAMPLE_ROWS', 'warning'); expect(base, 'MERGED_CELLS', 'info');
  let m = await load('permissions'); put(m, 'Users', 'D3', 'demo_readers; ghost_group');
  expect(runPerm(m), 'UNKNOWN_GROUP_CODE', 'error', 'D3');
  m = await load('permissions'); put(m, 'Groups', 'C3', 'missing_parent');
  expect(runPerm(m), 'UNKNOWN_PARENT_GROUP', 'error', 'C3');
  m = await load('permissions'); put(m, 'Groups', 'C2', 'demo_processing'); // service -> processing -> service
  expect(runPerm(m), 'GROUP_PARENT_CYCLE', 'error');
  m = await load('permissions'); put(m, 'Groups', 'C2', 'demo_service'); // self parent
  expect(runPerm(m), 'GROUP_PARENT_CYCLE', 'error');
  m = await load('permissions'); put(m, 'Groups', 'A4', 'demo_service');
  expect(runPerm(m), 'DUPLICATE_GROUP_CODE', 'error', 'A4');
  m = await load('permissions'); put(m, 'Apps', 'F3', 'Y');
  expect(runPerm(m), 'INVALID_LEGEND_SYMBOL', 'error', 'F3');
  m = await load('permissions'); put(m, 'Fields', 'G3', 'o');
  expect(runPerm(m), 'INVALID_LEGEND_SYMBOL', 'error', 'G3');
  m = await load('permissions'); put(m, 'Users', 'G1', 'Mật khẩu'); put(m, 'Users', 'G2', 'S3cret-value!');
  const pw = runPerm(m); expect(pw, 'PASSWORD_VALUE', 'error', 'G2');
  assert(!JSON.stringify(pw).includes('S3cret-value'), 'password value must never be echoed');
  m = await load('permissions'); put(m, 'Users', 'G1', 'Password');
  assert(!has(runPerm(m), 'PASSWORD_VALUE'), 'empty password column is not a finding');
  m = await load('permissions'); sheet(m, 'Records').hasComments = true;
  expect(runPerm(m), 'COMMENTS', 'info');
  m = await load('permissions'); m.sheets = m.sheets.filter(s => s.name !== 'Fields');
  expect(runPerm(m), 'MISSING_SHEET', 'error');
}

// --- workbook:read extraction
{
  const p = buildExtract(await load('permissions'), 'permissions', 'x/permissions.xlsx');
  assert.equal(p.file, 'permissions.xlsx');
  assert.deepEqual([p.groups.length, p.users.length, p.apps.length, p.records.length, p.fields.length], [3, 2, 2, 2, 2]);
  assert.deepEqual(p.users[0].groupCodes, ['demo_processing', 'demo_readers']);
  assert.deepEqual(p.users[0].source, { sheet: 'Users', row: 2 });
  assert.equal(p.users[0].cells['Group Codes'], 'D2');
  assert.equal(p.apps[0].permissions['Delete records'], 'X');
  assert.deepEqual(p.sheets.find(s => s.name === 'Apps').merges, ['A6:G6']);
  assert.equal(p.sheets[0].hasComments, false);
  assert.equal(p.notes.Apps[0].ref, 'A6');
  assert(p.findings.length && p.summary.errors === 0);
  const s = buildExtract(await load('structure'), 'structure', 'structure.xlsx');
  assert.equal(s.fields.length, 3); assert.equal(s.fields[0].code, 'request_code'); assert.equal(s.fields[0].cells['Field Code'], 'D2');
  assert.equal(s.plugins.length, 9); assert.equal(s.plugins[0].rows[0].values['Setting Name'], 'Ví dụ copy mã');
  assert(s.valueList.includes('Table')); assert.equal(s.customizations.length, 2);
  // merge-anchor inheritance: blank cell inside a merge takes the anchor value.
  const m = await load('permissions'); sheet(m, 'Apps').merges.push('B2:B3'); sheet(m, 'Apps').cells.delete('B3');
  const merged = buildExtract(m, 'permissions').apps[1];
  assert.equal(merged.app, 'Yêu cầu mẫu'); assert.equal(merged.cells['App#inherited'], true);
}

// --- workbook:read --out validation (extracted data is customer data)
{
  const base = await mkdtemp(path.join(tmpdir(), 'ke-wbread-'));
  for (const bad of [path.join(base, 'out.json'), path.join(base, 'projects/acme/output/out.json'), path.join(base, 'projects/acme/out.json'),
    path.join(base, 'projects/_template/private/out.json'), path.join(base, 'projects/acme/private/../out.json'), path.join(base, '..', 'out.json'), path.join(base, 'projects/private/out.json')]) {
    assert.throws(() => validateOutPath(bad, base), /projects\/<slug>\/private/u, bad);
  }
  const good = path.join(base, 'projects/acme/private/out.json');
  assert.equal(validateOutPath(good, base), good);
  await writeExtract(good, '{"a":1}', base);
  assert.equal(await readFile(good, 'utf8'), '{"a":1}');
  await assert.rejects(() => writeExtract(good, '{"a":2}', base), /Refusing to overwrite/u);
  assert.equal(await readFile(good, 'utf8'), '{"a":1}', 'existing file untouched');
  const read = spawnSync(process.execPath, [path.join(root, 'scripts/workbook-read.mjs'), '--type', 'permissions', path.join(assets, files.permissions), '--out', path.join(base, 'elsewhere.json')], { encoding: 'utf8' });
  assert.notEqual(read.status, 0); assert.match(read.stderr, /private/u);
  await assert.rejects(() => stat(path.join(base, 'elsewhere.json')), { code: 'ENOENT' });
  const stdout = spawnSync(process.execPath, [path.join(root, 'scripts/workbook-read.mjs'), '--type', 'structure', path.join(assets, files.structure)], { encoding: 'utf8' });
  assert.equal(stdout.status, 0); assert.equal(JSON.parse(stdout.stdout).type, 'structure');
}
// --- English Permissions template and in-data-area note rows
{
  const en = await load('permissionsEn'), vi = await load('permissions');
  assert.deepEqual(en.sheets.map(s => s.name), vi.sheets.map(s => s.name), 'same sheets and same (English) headers in both languages');
  const headersOf = m => m.sheets.map(s => [...s.cells].filter(([r]) => /^[A-Z]+1$/u.test(r)).map(([, c]) => c.value).join('|'));
  assert.deepEqual(headersOf(en), headersOf(vi), 'identical header sets are accepted for both languages');
  const enFindings = runPerm(en);
  assert.equal(summarize(enFindings).errors, 0, JSON.stringify(enFindings));
  expect(enFindings, 'SAMPLE_ROWS', 'warning'); // the English marker "SYNTHETIC EXAMPLE" is recognised as sample content
  assert.equal(has(runPerm(en, { allowSample: true }), 'SAMPLE_ROWS', 'info'), true);
  const x = buildExtract(en, 'permissions', 'en.xlsx');
  assert.deepEqual([x.groups.length, x.users.length, x.apps.length, x.records.length, x.fields.length], [3, 2, 2, 2, 2]);
  assert.equal(x.apps[0].principal, 'Sample processing group');
  assert.equal(x.records[0].condition, 'Status = Draft');

  // The merged note rows (Groups/Users row 7, Apps/Records/Fields row 6) sit inside the data area: skipped explicitly, never data rows.
  for (const model of [vi, en]) {
    const e = buildExtract(model, 'permissions', 'x.xlsx');
    assert.deepEqual(['Groups', 'Users', 'Apps', 'Records', 'Fields'].map(n => e.notes[n]?.length), [1, 1, 1, 1, 1]);
    assert.deepEqual(['Groups', 'Users', 'Apps', 'Records', 'Fields'].map(n => e.notes[n][0].ref), ['A7', 'A7', 'A6', 'A6', 'A6']);
    assert.equal(e.apps.length, 2); assert.equal(e.fields.length, 2); assert.equal(e.groups.length, 3);
  }
  // Rows added by the BA below a note row are still read; the note row itself is not.
  const added = await load('permissionsEn');
  put(added, 'Apps', 'A7', 'Demo'); put(added, 'Apps', 'B7', 'Sample Request'); put(added, 'Apps', 'C7', 'Group'); put(added, 'Apps', 'D7', 'Sample readers group'); put(added, 'Apps', 'E7', 'O');
  const addedExtract = buildExtract(added, 'permissions', 'added.xlsx');
  assert.equal(addedExtract.apps.length, 3); assert.equal(addedExtract.apps[2].source.row, 7); assert.equal(addedExtract.notes.Apps.length, 1);
  // A BA who unmerges the note keeps working: a lone long text in column A is still a note, not a data row or a legend error.
  const unmerged = await load('permissionsEn');
  sheet(unmerged, 'Apps').merges = []; sheet(unmerged, 'Groups').merges = [];
  const unmergedExtract = buildExtract(unmerged, 'permissions', 'unmerged.xlsx');
  assert.equal(unmergedExtract.apps.length, 2); assert.equal(unmergedExtract.groups.length, 3);
  assert.equal(unmergedExtract.notes.Apps[0].ref, 'A6'); assert.equal(unmergedExtract.notes.Groups[0].ref, 'A7');
  const unmergedFindings = runPerm(unmerged);
  assert.equal(summarize(unmergedFindings).errors, 0, JSON.stringify(unmergedFindings));
  // A short lone value in column A is still data (not mistaken for a note).
  const shortRow = await load('permissionsEn'); put(shortRow, 'Apps', 'A8', 'Demo');
  assert.equal(buildExtract(shortRow, 'permissions', 's.xlsx').apps.length, 3);
}

console.log('PASS: workbook:check (workflow strict; structure/permissions lenient) and workbook:read extraction, merge inheritance and private/ output guard.');

// --- English workflow template: same structure, accepted by checker, parser and diff
{
  const en = await load('workflowEn');
  assert.deepEqual(en.sheets.map(s => s.name), ['01_Guide', '02_Workflow', '03_Sample_Synthetic']);
  assert.equal(en.fillOf(sheet(en, '02_Workflow'), 'F4'), HEADER_FILL);
  assert.deepEqual(sheet(en, '02_Workflow').merges, ['A1:H1', 'A2:H2']);
  const enRows = async () => {
    const m = await load('workflowEn');
    m.sheets = m.sheets.filter(s => s.name !== '03_Sample_Synthetic');
    put(m, '02_Workflow', 'A1', 'WORKFLOW — App: Request | Flow: Handling | Initial status: Draft | Draft — pending BA review');
    [['Creator', 'Draft', 'Filled', 'Submit', 'Pending', 'Rule'], ['Approver', 'Pending', '', 'Approve', 'Approved', '']].forEach((row, i) => row.forEach((v, c) => put(m, '02_Workflow', `${'ABCDEF'[c]}${5 + i}`, v)));
    return m;
  };
  const ok = runWorkflow(await enRows());
  assert.equal(summarize(ok).errors, 0, JSON.stringify(ok));
  assert.equal(summarize(ok).warnings, 0, JSON.stringify(ok));
  let m = await enRows(); put(m, '02_Workflow', 'G4', 'Something else');
  expect(runWorkflow(m), 'HEADER_MISMATCH', 'error', 'G4');
  m = await enRows(); put(m, '02_Workflow', 'F4', 'Business Rules');
  expect(runWorkflow(m), 'HEADER_MISMATCH', 'error');
  // Vietnamese headers inside an English-labelled column F are not mixed in silently
  m = await enRows(); put(m, '02_Workflow', 'H4', 'Xử lý kèm theo (customize bổ sung bằng javascript)');
  expect(runWorkflow(m), 'HEADER_MISMATCH', 'error', 'H4');
  const r = JSON.parse(spawnSync(process.execPath, [path.join(root, 'scripts/workbook-read.mjs'), '--type', 'workflow', path.join(assets, files.workflowEn)], { encoding: 'utf8' }).stdout);
  assert.equal(r.workflows[0].language, 'en'); assert.equal(r.workflows[0].headers.length, 8);
}

// --- F17: a status rename is one change, not 1 modified + 2 added + 2 removed
{
  const mk = async (rows) => {
    const m = await filledWorkflow();
    for (const c of 'ABCDEF') sheet(m, '02_Workflow').cells.delete(`${c}5`);
    rows.forEach((row, i) => row.forEach((v, c) => v && put(m, '02_Workflow', `${'ABCDEF'[c]}${5 + i}`, v)));
    return m;
  };
  const base = [
    ['Creator', 'Draft', 'ok', 'Submit', 'Pending', ''],
    ['Approver', 'Pending', '', 'Approve', 'Approved', ''],
    ['Approver', 'Pending', '', 'Reject', 'Draft', ''],
    ['Creator', 'Draft', '', 'Cancel', 'Cancelled', ''],
  ];
  const renamed = base.map(r => r.map(v => (v === 'Pending' ? 'Waiting approval' : v)));
  const d = diffWorkflowBaseline(await mk(renamed), await mk(base));
  assert.deepEqual(d.map(x => x.type), ['renamed'], JSON.stringify(d));
  assert.equal(d[0].message, 'status renamed Pending -> Waiting approval');
  assert.equal(d[0].cells.length, 3);
  // rename plus a real edit still reports the edit separately
  const both = renamed.map(r => r.slice()); both[3][5] = 'Withdraw rule';
  const d2 = diffWorkflowBaseline(await mk(both), await mk(base));
  assert.deepEqual(d2.map(x => x.type).sort(), ['modified', 'renamed']);
  assert.equal(d2.find(x => x.type === 'modified').cells[0].new, 'Withdraw rule');
  // a one-off edit of a status that still exists elsewhere is a plain modification
  const edit = base.map(r => r.slice()); edit[1][4] = 'Draft';
  assert.deepEqual(diffWorkflowBaseline(await mk(edit), await mk(base)).map(x => x.type), ['modified']);
}

// --- F19: --help works for both CLIs
{
  for (const script of ['workbook-check.mjs', 'workbook-read.mjs']) {
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', script), '--help'], { encoding: 'utf8' });
    assert.equal(r.status, 0, script); assert.match(r.stdout, /Usage:/u); assert.match(r.stdout, /workflow/u);
  }
}
