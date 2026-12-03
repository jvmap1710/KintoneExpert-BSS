// Small read-only XLSX reader (Node built-ins only). Never executes formulas or macros.
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import path from 'node:path';

export function readZip(bytes) {
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('ZIP central directory not found');
  let offset = bytes.readUInt32LE(end + 16);
  const entries = new Map();
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Corrupt ZIP central directory');
    const method = bytes.readUInt16LE(offset + 10), size = bytes.readUInt32LE(offset + 20);
    const nameLen = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLen).toString();
    const local = bytes.readUInt32LE(offset + 42);
    // Sizes come from the central directory, so data-descriptor archives work.
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(start, start + size);
    if (![0, 8].includes(method)) throw new Error(`Unsupported ZIP compression ${method} for ${name}`);
    entries.set(name, method === 8 ? inflateRawSync(raw) : raw);
    offset += 46 + nameLen + extra + comment;
  }
  return entries;
}

export const stripNamespaces = text => text.replace(/(<\/?)[A-Za-z_][\w.-]*:/gu, '$1');
const unescapeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/giu, (_, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1));
  return { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[e.toLowerCase()];
});
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}="([^"]*)"`, 'u')); return m ? unescapeXml(m[1]) : undefined; };
const textOf = xml => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gu)].map(m => unescapeXml(m[1])).join('');

export function colToIndex(letters) { let n = 0; for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64; return n; }
export function indexToCol(n) { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s; return s; }
export function splitRef(ref) { const m = /^([A-Z]+)(\d+)$/u.exec(ref); return m && { col: colToIndex(m[1]), row: +m[2] }; }
export const ref = (col, row) => `${indexToCol(col)}${row}`;

function parseStyles(xml) {
  const fills = [...(xml.match(/<fills\b[\s\S]*?<\/fills>/u)?.[0] ?? '').matchAll(/<fill\b[\s\S]*?<\/fill>/gu)]
    .map(m => m[0].match(/<fgColor\b[^>]*\brgb="([^"]+)"/u)?.[1]?.toUpperCase().slice(-6) ?? null);
  const xfs = xml.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/u)?.[0] ?? '';
  return [...xfs.matchAll(/<xf\b[^>]*>/gu)].map(m => fills[+(attr(m[0], 'fillId') ?? 0)] ?? null);
}

function parseSheet(xml, sharedStrings) {
  const cells = new Map();
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
    const r = attr(m[1], 'r'); if (!r) continue;
    const type = attr(m[1], 't'), body = m[2] ?? '';
    const v = body.match(/<v>([\s\S]*?)<\/v>/u)?.[1];
    const formula = body.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>|<f\b[^>]*\/>/u);
    let value = '';
    if (type === 's') value = sharedStrings[+v] ?? '';
    else if (type === 'inlineStr') value = textOf(body.match(/<is>([\s\S]*?)<\/is>/u)?.[1] ?? '');
    else if (v !== undefined) value = unescapeXml(v);
    const cell = { value, styleIndex: +(attr(m[1], 's') ?? 0) };
    if (formula) cell.formula = unescapeXml(formula[1] ?? '');
    cells.set(r, cell);
  }
  return cells;
}

export async function readXlsx(file) {
  let entries;
  try { entries = readZip(await readFile(file)); } catch (e) { throw new Error(`Not a valid xlsx: ${e.message}`); }
  const xml = name => entries.has(name) ? stripNamespaces(entries.get(name).toString()) : null;
  const wb = xml('xl/workbook.xml');
  if (!wb) throw new Error('Not a valid xlsx: xl/workbook.xml missing');
  const rels = new Map([...(xml('xl/_rels/workbook.xml.rels') ?? '').matchAll(/<Relationship\b[^>]*>/gu)]
    .map(m => [attr(m[0], 'Id'), attr(m[0], 'Target')]));
  const sharedStrings = [...(xml('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/gu)].map(m => textOf(m[1] ?? ''));
  const styles = parseStyles(xml('xl/styles.xml') ?? '');
  const sheets = [...wb.matchAll(/<sheet\b[^>]*>/gu)].map(m => {
    const target = rels.get(attr(m[0], 'id') ?? attr(m[0], 'r:id')) ?? '';
    const sheetPath = target.startsWith('/') ? target.slice(1) : path.posix.normalize(`xl/${target}`);
    const sx = xml(sheetPath) ?? '';
    const relsXml = xml(`${path.posix.dirname(sheetPath)}/_rels/${path.posix.basename(sheetPath)}.rels`) ?? '';
    return {
      name: attr(m[0], 'name'), state: attr(m[0], 'state') ?? 'visible', hidden: /^(?:hidden|veryHidden)$/u.test(attr(m[0], 'state') ?? ''),
      path: sheetPath, cells: parseSheet(sx, sharedStrings),
      merges: [...sx.matchAll(/<mergeCell\b[^>]*>/gu)].map(x => attr(x[0], 'ref')),
      hasComments: /relationships\/(?:comments|threadedComment)/iu.test(relsXml) || /<legacyDrawing\b/u.test(sx),
      dataValidations: [...sx.matchAll(/<dataValidation\b([^>]*?)(?:\/>|>([\s\S]*?)<\/dataValidation>)/gu)]
        .map(x => ({ sqref: attr(x[1], 'sqref'), type: attr(x[1], 'type'), formula1: unescapeXml(x[2]?.match(/<formula1>([\s\S]*?)<\/formula1>/u)?.[1] ?? '') })),
    };
  });
  return { sheets, sharedStrings, styles, parts: [...entries.keys()], fillOf: (sheet, r) => styles[sheet.cells.get(r)?.styleIndex] ?? null };
}

// Helpers shared by checks.
export const cellText = (sheet, r) => String(sheet.cells.get(r)?.value ?? '').trim();
export function usedRange(sheet) {
  let maxRow = 0, maxCol = 0;
  for (const [r, c] of sheet.cells) { if (String(c.value).trim() === '') continue; const p = splitRef(r); maxRow = Math.max(maxRow, p.row); maxCol = Math.max(maxCol, p.col); }
  return { maxRow, maxCol };
}
