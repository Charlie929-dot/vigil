// XML decoder adapted from T3 Code apps/web/src/components/files/officeArchive.ts (MIT, see LICENSE.txt).
import { boundedZip, ARCHIVE_ENTRY_MAX_BYTES } from './boundedZip';

export function officeXmlDecoder(bytes: Uint8Array) {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0x3c && bytes[1] === 0))
    return new TextDecoder("utf-16le");
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0 && bytes[1] === 0x3c))
    return new TextDecoder("utf-16be");
  const declaration = new TextDecoder().decode(bytes.subarray(0, 256));
  return new TextDecoder(/^<\?xml\s[^?]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(declaration)?.[1]);
}

function elements(root: Document | Element, tag: string) {
  return Array.from(root.getElementsByTagNameNS('*', tag));
}

export async function archivePreview(file: File, signal: AbortSignal) {
  const files = await boundedZip(await file.arrayBuffer(), ARCHIVE_ENTRY_MAX_BYTES, {
    signal, markupLimit: 100_000, xmlLimit: 4 * 1024 * 1024,
  });
  const names = [...files.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  function xml(name: string) {
    signal.throwIfAborted();
    const bytes = files.get(name)?.bytes;
    if (!bytes) throw new Error('缺少文档内容。');
    const source = officeXmlDecoder(bytes).decode(bytes);
    if (/<!DOCTYPE|<!ENTITY/i.test(source)) throw new Error('文档包含不支持的声明。');
    const doc = new DOMParser().parseFromString(source, 'application/xml');
    if (elements(doc, 'parsererror').length) throw new Error('文档格式不正确。');
    return doc;
  }
  const lines: string[] = [];
  let length = 0;
  function append(line: string) {
    length += line.length + 1;
    if (length > 256 * 1024) throw new Error('文档文字超出预览上限。');
    lines.push(line);
  }
  if (/\.xlsx$/i.test(file.name)) {
    const strings = files.has('xl/sharedStrings.xml')
      ? elements(xml('xl/sharedStrings.xml'), 'si').map(el => el.textContent ?? '') : [];
    for (const name of names.filter(n => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))) {
      append('工作表 ' + name.match(/\d+/)?.[0]);
      for (const row of elements(xml(name), 'row')) {
        const values: string[] = [];
        let rowSize = 0;
        for (const cell of elements(row, 'c')) {
          const raw = elements(cell, 'v')[0]?.textContent ?? cell.textContent ?? '';
          const value = cell.getAttribute('t') === 's' ? strings[Number(raw)] ?? '' : raw;
          rowSize += value.length + 1;
          if (rowSize > 256 * 1024) throw new Error('工作表超出预览上限。');
          values.push(value);
        }
        append(values.join('\t'));
      }
    }
  } else if (/\.(docx|pptx|odt|odp|ods)$/i.test(file.name)) {
    for (const name of names.filter(n => /^(word\/document|ppt\/slides\/slide\d+|content)\.xml$/.test(n))) {
      if (name.startsWith('ppt/')) append('幻灯片 ' + name.match(/\d+/)?.[0]);
      for (const paragraph of elements(xml(name), 'p')) append(paragraph.textContent ?? '');
    }
  } else {
    for (const name of names) append(name);
  }
  return lines.join('\n') || '没有可显示的内容';
}
