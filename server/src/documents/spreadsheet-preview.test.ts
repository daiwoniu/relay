import test from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { parseSpreadsheetPreview } from './spreadsheet-preview.js';
import { createXlsxBuffer } from './test-documents.js';

test('Excel 返回工作表摘要、公式、合并单元格和前 50 个实际使用行', async () => {
  const preview = await parseSpreadsheetPreview(await createXlsxBuffer());
  assert.ok('type' in preview);
  if (!('type' in preview)) return;
  assert.equal(preview.type, 'spreadsheet');
  assert.deepEqual(preview.sheets.map((sheet) => [sheet.name, sheet.state]), [['数据', 'visible'], ['隐藏', 'hidden']]);
  assert.equal(preview.activeSheet.displayedRows, 50);
  assert.equal(preview.activeSheet.rowsTruncated, true);
  assert.ok(preview.activeSheet.merges.includes('A3:B3'));
  assert.equal(preview.activeSheet.rows[1].cells[2].formula, '1+1');
  assert.equal(preview.activeSheet.rows[1].cells[2].display, '2');
});

test('Excel 支持按名称读取隐藏工作表', async () => {
  const preview = await parseSpreadsheetPreview(await createXlsxBuffer(), '隐藏');
  assert.ok('sheet' in preview);
  if (!('sheet' in preview)) return;
  assert.equal(preview.sheet.name, '隐藏');
  assert.equal(preview.sheet.rows[0].cells[0].display, '不可见');
});

test('不存在的工作表返回稳定错误', async () => {
  const buffer = await createXlsxBuffer();
  await assert.rejects(() => parseSpreadsheetPreview(buffer, '不存在'), { code: 'SHEET_NOT_FOUND' });
});

test('Excel 预览支持带命名空间前缀的 XML 和绝对表格关系路径', async () => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('风险扫描维度');
  sheet.addTable({
    name: 'RiskScan',
    ref: 'A1',
    columns: [{ name: '维度' }, { name: '说明' }],
    rows: [['地址', '保留 <x:tag> 和 &']],
  });
  const zip = await JSZip.loadAsync(await workbook.xlsx.writeBuffer());
  for (const name of ['xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/tables/table1.xml']) {
    const xml = await zip.file(name)!.async('string');
    zip.file(name, xml
      .replace(/(<\/?)([\w]+)(?=[\s/>])/g, '$1x:$2')
      .replace('xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"', 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'));
  }
  const rels = 'xl/worksheets/_rels/sheet1.xml.rels';
  zip.file(rels, (await zip.file(rels)!.async('string')).replace('../tables/table1.xml', '/xl/tables/table1.xml'));
  const preview = await parseSpreadsheetPreview(await zip.generateAsync({ type: 'nodebuffer' }), '风险扫描维度');
  assert.ok('sheet' in preview);
  assert.equal(preview.sheet.totalColumns, 2);
  assert.deepEqual(preview.sheet.rows.map((row) => row.cells.map((cell) => cell.display)), [
    ['维度', '说明'],
    ['地址', '保留 <x:tag> 和 &'],
  ]);
});
