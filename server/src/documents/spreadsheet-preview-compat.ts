import type JSZip from 'jszip';
import { SaxesParser } from 'saxes';

const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PACKAGE_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const TABLE_REL_TYPE = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/table';
const SPREADSHEET_PART = /^xl\/(?:workbook|styles|sharedStrings|worksheets\/sheet\d+|tables\/table\d+)\.xml$/;
const WORKSHEET_RELS = /^xl\/worksheets\/_rels\/sheet\d+\.xml\.rels$/;

function prepareXml(xml: string, relationships: boolean): string {
  // ExcelJS compares raw element names and keys tables by worksheet-relative paths.
  // Use namespace-aware parsing to change only the affected markup, keeping cell text intact.
  const parser = new SaxesParser({ xmlns: true });
  const fragments: string[] = [];
  let copiedUntil = 0;
  function replace(start: number, end: number, value: string) {
    fragments.push(xml.slice(copiedUntil, start), value);
    copiedUntil = end;
  }

  parser.on('opentag', (tag) => {
    if (!relationships && tag.uri === SPREADSHEET_NS && tag.prefix) {
      const start = xml.lastIndexOf('<', parser.position - 1) + 1;
      replace(start, start + tag.prefix.length + 1, '');
    }
    if (relationships && tag.uri === PACKAGE_RELS_NS && tag.local === 'Relationship'
        && tag.attributes.Type?.value === TABLE_REL_TYPE && tag.attributes.TargetMode?.value !== 'External') {
      const table = /^\/xl\/tables\/(table\d+\.xml)$/.exec(tag.attributes.Target?.value ?? '');
      if (!table) return;
      const start = xml.lastIndexOf('<', parser.position - 1);
      // Consume complete quoted attributes so that Target-like text inside another value is skipped.
      const updated = xml.slice(start, parser.position).replace(
        /(\s)([^\s=]+)(\s*=\s*)(["'])(.*?)\4/gs,
        (attribute, space, name, equals, quote) =>
          name === 'Target' ? `${space}${name}${equals}${quote}../tables/${table[1]}${quote}` : attribute,
      );
      replace(start, parser.position, updated);
    }
  });
  parser.on('closetag', (tag) => {
    if (relationships || tag.isSelfClosing || tag.uri !== SPREADSHEET_NS || !tag.prefix) return;
    const start = xml.lastIndexOf('</', parser.position - 1) + 2;
    replace(start, start + tag.prefix.length + 1, '');
  });
  parser.write(xml).close();
  return fragments.length ? fragments.join('') + xml.slice(copiedUntil) : xml;
}

export async function prepareSpreadsheetForExcelJs(zip: JSZip): Promise<Buffer | undefined> {
  let changed = false;
  for (const entry of Object.values(zip.files)) {
    const name = entry.name.replace(/^\//, '');
    const relationships = WORKSHEET_RELS.test(name);
    if (entry.dir || (!relationships && !SPREADSHEET_PART.test(name))) continue;
    const xml = await entry.async('string');
    if (relationships ? !xml.includes('/xl/tables/') : !/<\/?[^\s<>/:]+:[^\s<>/]+/.test(xml)) continue;
    const updated = prepareXml(xml, relationships);
    if (updated === xml) continue;
    zip.file(entry.name, updated, { createFolders: false });
    changed = true;
  }
  return changed ? zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : undefined;
}
