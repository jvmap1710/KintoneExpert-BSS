import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readZip, stripNamespaces } from './lib/xlsx-reader.mjs';
export async function check(file, sheets, required, marker = 'VÍ DỤ GIẢ LẬP') {
 const b=await readFile(new URL(`../skills/ke-document-writer/assets/${file}`,import.meta.url));
 const entries=new Map([...readZip(b)].map(([name,raw])=>[name,stripNamespaces(raw.toString())]));
 const wb=entries.get('xl/workbook.xml');
 assert.deepEqual([...wb.matchAll(/<sheet\s[^>]*name="([^"]+)"/g)].map(m=>m[1]),sheets);
 const all=[...entries.values()].join('\n');
 assert(!/FFVN|FUJIFILM|INISS|NgocNM|Phiếu yêu cầu xuất NVL|Biên bản xác nhận|tc=\{|mailto:|https?:\/\/(?:demo-|[^\s<]*kintone)/iu.test(all),'No source customer material');
 for(const [name,xml] of entries) {
  assert(!/comments|threaded|persons|vbaProject|externalLinks|media\/|drawings\//i.test(name),`Unexpected part ${name}`);
  assert(!/<f(?:\s|>)/.test(xml),'No executable formulas');
 }
 for(const term of required)assert(all.includes(term),`Missing ${term}`);
 assert(all.includes(marker),'Sample label');
 console.log(`PASS: ${file}, sheet structure, synthetic content, no executable/embedded customer material`);
}
