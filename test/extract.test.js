import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  docxXmlToText,
  extractText,
  htmlToText,
  odtXmlToText,
  pdfBuiltinText,
  readZipEntry,
  rtfToText,
} from '../src/extract.js';

/** 造一个不压缩的 zip（够 docx 测试用）。 */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const [name, content] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(content, 'utf8');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralDir, eocd]);
}

test('纯文本按原样读出', () => {
  const result = extractText(Buffer.from('你好\n世界'), 'a.txt');
  assert.equal(result.text, '你好\n世界');
});

test('HTML 去标签、保留换行', () => {
  assert.equal(
    htmlToText('<p>第一段</p><p>第二段<br>换行</p>'),
    '第一段\n第二段\n换行',
  );
});

test('DOCX：读 zip 里的 document.xml 并转文本', () => {
  const xml =
    '<w:document><w:body>' +
    '<w:p><w:r><w:t>第一段</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>第二段</w:t></w:r><w:r><w:t xml:space="preserve"> 继续</w:t></w:r></w:p>' +
    '</w:body></w:document>';
  const zip = makeZip([['word/document.xml', xml]]);
  const entry = readZipEntry(zip, 'word/document.xml');
  assert.ok(entry);
  assert.equal(docxXmlToText(entry.toString('utf8')), '第一段\n第二段 继续');

  const extracted = extractText(zip, '说明书.docx');
  assert.equal(extracted.text, '第一段\n第二段 继续');
});

test('未知二进制返回提示而不是乱码', () => {
  const binary = Buffer.from([0, 1, 2, 3, 0, 255, 254]);
  const result = extractText(binary, 'x.bin');
  assert.equal(result.text, '');
  assert.match(result.warning, /不支持|二进制/);
});

test('PDF / 旧 doc 明确提示不支持', () => {
  assert.match(extractText(Buffer.from('%PDF-1.4'), 'a.pdf').warning, /PDF/);
  assert.match(extractText(Buffer.from('abc'), 'a.doc').warning, /doc/);
});

test('PDF：内置解析能读出文本', () => {
  const content = 'BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET';
  const pdf = Buffer.from(
    `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj
4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj
5 0 obj << /Length ${content.length} >>
stream
${content}
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF`,
    'latin1',
  );

  assert.match(pdfBuiltinText(pdf), /Hello PDF/);
  const extracted = extractText(pdf, 'a.pdf');
  assert.match(extracted.text, /Hello PDF/);
});

test('RTF：去掉控制字，保留段落', () => {
  const text = rtfToText('{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Arial;}} Hello\\par World\\par}');
  assert.match(text, /Hello/);
  assert.match(text, /World/);
});

test('ODT：读 content.xml', () => {
  assert.equal(odtXmlToText('<text:p>第一段</text:p><text:p>第二段</text:p>'), '第一段\n第二段');
  const zip = makeZip([
    ['content.xml', '<office:document-content><text:p>第一段</text:p><text:p>第二段</text:p></office:document-content>'],
  ]);
  assert.equal(extractText(zip, 'a.odt').text, '第一段\n第二段');
});

test('PPTX：逐页提取文字', () => {
  const zip = makeZip([
    ['ppt/slides/slide1.xml', '<p:sld><a:t>标题</a:t><a:t>正文</a:t></p:sld>'],
    ['ppt/slides/slide2.xml', '<p:sld><a:t>第二页</a:t></p:sld>'],
  ]);
  const text = extractText(zip, 'a.pptx').text;
  assert.match(text, /第 1 页：标题 正文/);
  assert.match(text, /第 2 页：第二页/);
});

test('XLSX：提取共享字符串并给出提示', () => {
  const zip = makeZip([
    ['xl/sharedStrings.xml', '<sst><si><t>苹果</t></si><si><t>香蕉</t></si></sst>'],
  ]);
  const result = extractText(zip, 'a.xlsx');
  assert.equal(result.text, '苹果\n香蕉');
  assert.match(result.warning, /文本单元格/);
});
