/**
 * 从上传的文件里抽取纯文本。
 *
 * 支持：纯文本 / Markdown / JSON / CSV / 代码 / HTML /
 *      DOCX / ODT / PPTX / XLSX / RTF / PDF。
 *
 * PDF 优先调用系统里的 `pdftotext`（poppler，中文效果好）；
 * 找不到时退回内置解析，并在结果里明确标注"可能不完整"。
 */
import { inflateRawSync, inflateSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonc', '.csv', '.tsv', '.log',
  '.yaml', '.yml', '.ini', '.conf', '.toml', '.xml', '.html', '.htm',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.c', '.h',
  '.cpp', '.cs', '.go', '.rs', '.sh', '.ps1', '.sql',
]);

export function extensionOf(name = '') {
  const index = String(name).lastIndexOf('.');
  return index >= 0 ? String(name).slice(index).toLowerCase() : '';
}

/** 文本是否像二进制（替换符/空字节过多）。 */
function looksBinary(text) {
  if (!text) return true;
  const replacement = (text.match(/\uFFFD/g) ?? []).length;
  if (replacement > Math.max(8, text.length * 0.02)) return true;
  return text.includes('\u0000');
}

// ── zip（docx / odt / pptx / xlsx / epub）────────────────

// 压缩包上限：几十 KB 的 docx 能解出几 GB，不设限就是给自己做一个 OOM。
const MAX_ENTRIES = 512;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/** 读中央目录，返回条目表。 */
function collectZipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66_000); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件');

  const count = buffer.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error(`压缩包条目过多（${count} > ${MAX_ENTRIES}），已拒绝解压`);
  let offset = buffer.readUInt32LE(eocd + 16);
  const entries = [];
  let totalUncompressed = 0;

  for (let index = 0; index < count; index += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    totalUncompressed += uncompressedSize;
    if (uncompressedSize > MAX_ENTRY_BYTES || totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error('压缩包解压后体积过大，已拒绝解压');
    }

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('zip 本地头损坏');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;

    entries.push({ name, method, compressedSize, dataStart });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function inflateEntry(buffer, entry) {
  const data = buffer.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
  throw new Error(`不支持的 zip 压缩方式：${entry.method}`);
}

export function listZipEntries(buffer) {
  return collectZipEntries(buffer).map((entry) => entry.name);
}

/** 取出 zip 里的一个文件（保留旧接口）。 */
export function readZipEntry(buffer, wantedName) {
  const entry = collectZipEntries(buffer).find((item) => item.name === wantedName);
  return entry ? inflateEntry(buffer, entry) : undefined;
}

export function readZipEntries(buffer, pattern) {
  return collectZipEntries(buffer)
    .filter((entry) => pattern.test(entry.name))
    .map((entry) => ({ name: entry.name, data: inflateEntry(buffer, entry) }));
}

// ── XML / HTML ──────────────────────────────────────────

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_all, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_all, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function normalizeText(text) {
  return text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** DOCX 的 document.xml → 纯文本（保留段落/换行）。 */
export function docxXmlToText(xml) {
  const withBreaks = String(xml)
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n');

  const parts = [];
  const regex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let match;
  let lastIndex = 0;
  while ((match = regex.exec(withBreaks)) !== null) {
    const between = withBreaks.slice(lastIndex, match.index);
    if (between.includes('\n')) parts.push('\n');
    parts.push(decodeXmlEntities(match[1]));
    lastIndex = regex.lastIndex;
  }
  if (lastIndex === 0) {
    return normalizeText(decodeXmlEntities(withBreaks.replace(/<[^>]+>/g, ' ')));
  }
  return normalizeText(parts.join(''));
}

export function htmlToText(html) {
  return normalizeText(
    decodeXmlEntities(
      String(html)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
        .replace(/<[^>]+>/g, ' '),
    ),
  );
}

/** ODT 的 content.xml → 文本。 */
export function odtXmlToText(xml) {
  return normalizeText(
    decodeXmlEntities(
      String(xml)
        .replace(/<text:(tab|line-break)\b[^>]*\/>/g, '\n')
        .replace(/<\/(text:p|text:h|text:list-item)>/g, '\n')
        .replace(/<[^>]+>/g, ''),
    ),
  );
}

/** PPTX：逐页提取 <a:t> 文本。 */
export function pptxToText(buffer) {
  const slides = readZipEntries(buffer, /^ppt\/slides\/slide\d+\.xml$/)
    .sort((a, b) => Number(a.name.match(/(\d+)/)?.[1] ?? 0) - Number(b.name.match(/(\d+)/)?.[1] ?? 0))
    .map((slide) => {
      const xml = slide.data.toString('utf8');
      const text = [...xml.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)]
        .map((match) => decodeXmlEntities(match[1]))
        .join(' ');
      return text.trim();
    })
    .filter(Boolean);
  return slides.map((text, index) => `第 ${index + 1} 页：${text}`).join('\n\n');
}

/** XLSX：只提取共享字符串/内联字符串里的文本，数字和公式不还原。 */
export function xlsxToText(buffer) {
  const shared = readZipEntry(buffer, 'xl/sharedStrings.xml');
  const sharedStrings = shared
    ? [...shared.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) =>
        [...match[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)]
          .map((item) => decodeXmlEntities(item[1]))
          .join(''),
      )
    : [];
  if (sharedStrings.length === 0) return '';
  return sharedStrings.filter(Boolean).join('\n');
}

// ── RTF ─────────────────────────────────────────────────

export function rtfToText(rtf) {
  let text = String(rtf)
    .replace(/\\'([0-9a-f]{2})/gi, (_all, hex) => Buffer.from([Number.parseInt(hex, 16)]).toString('latin1'))
    .replace(/\\u(-?\d+)\??/g, (_all, code) => String.fromCharCode(((Number(code) % 65536) + 65536) % 65536))
    .replace(/\{\\\*?\\[^{}]*\}/g, '')
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\[a-z]+-?\d* ?/gi, '')
    .replace(/[{}]/g, '');
  return normalizeText(text);
}

// ── PDF ─────────────────────────────────────────────────

let pdftotextChecked = false;
let pdftotextAvailable = false;

function hasPdftotext() {
  if (pdftotextChecked) return pdftotextAvailable;
  pdftotextChecked = true;
  try {
    const result = spawnSync('pdftotext', ['-v'], { timeout: 5000, windowsHide: true });
    pdftotextAvailable = result.error?.code !== 'ENOENT';
  } catch {
    pdftotextAvailable = false;
  }
  return pdftotextAvailable;
}

function pdfWithPdftotext(buffer) {
  if (!hasPdftotext()) return undefined;
  try {
    const result = spawnSync('pdftotext', ['-enc', 'UTF-8', '-layout', '-', '-'], {
      input: buffer,
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return undefined;
    return result.stdout.toString('utf8');
  } catch {
    return undefined;
  }
}

function decodePdfString(raw) {
  return raw.replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_all, code) => {
    if (/^[0-7]+$/.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
    switch (code) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      case '(': return '(';
      case ')': return ')';
      case '\\': return '\\';
      default: return '';
    }
  });
}

function decodePdfBytes(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const copy = Buffer.from(bytes.subarray(2));
    if (copy.length % 2 === 0) return copy.swap16().toString('utf16le');
  }
  const zeros = [...bytes].filter((byte, index) => index % 2 === 0 && byte === 0).length;
  if (bytes.length >= 4 && zeros >= bytes.length / 4) {
    const copy = Buffer.from(bytes);
    if (copy.length % 2 === 0) return copy.swap16().toString('utf16le');
  }
  return bytes.toString('latin1');
}

function pdfContentToText(content) {
  let output = '';
  const regex = /\((?:\\[\s\S]|[^)\\])*\)|<[0-9A-Fa-f\s]+>|T[jJ]|T[dD]|T\*|ET|BT/g;
  let match;
  while ((match = regex.exec(content)) !== null) {
    const token = match[0];
    if (token.startsWith('(')) {
      output += decodePdfString(token.slice(1, -1));
    } else if (token.startsWith('<')) {
      const hex = token.slice(1, -1).replace(/\s+/g, '');
      if (hex.length >= 2 && hex.length % 2 === 0) {
        output += decodePdfBytes(Buffer.from(hex, 'hex'));
      }
    } else if (token === 'Td' || token === 'TD' || token === 'T*' || token === 'ET') {
      output += '\n';
    }
  }
  return output;
}

function pdfBuiltin(buffer) {
  const raw = buffer.toString('latin1');
  const parts = [];
  const regex = /stream\r?\n/g;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    const start = match.index + match[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) continue;
    const dict = raw.slice(Math.max(0, match.index - 500), match.index);
    let data = Buffer.from(raw.slice(start, end).replace(/\r?\n$/, ''), 'latin1');
    if (/\/FlateDecode/.test(dict)) {
      try {
        data = inflateSync(data);
      } catch {
        regex.lastIndex = end + 9;
        continue;
      }
    }
    const text = pdfContentToText(data.toString('latin1'));
    if (text.trim()) parts.push(text);
    regex.lastIndex = end + 9;
  }
  return parts.join('\n');
}

/** 供测试：不依赖 pdftotext 的内置解析。 */
export function pdfBuiltinText(buffer) {
  return pdfBuiltin(buffer);
}

function pdfToText(buffer) {
  const viaTool = pdfWithPdftotext(buffer);
  const method = viaTool === undefined ? 'builtin' : 'pdftotext';
  const text = normalizeText(String(viaTool ?? pdfBuiltin(buffer)).replace(/\f/g, '\n\n'));
  if (!text) {
    return { text: '', warning: 'PDF 里没有提取到文字：可能是扫描版（图片型 PDF），需要先 OCR 或转成文字版' };
  }
  if (method === 'builtin') {
    return { text, method, warning: '未找到 pdftotext，使用内置解析，复杂排版/中文可能不完整' };
  }
  return { text, method };
}

// ── 入口 ────────────────────────────────────────────────

/**
 * @param {Buffer} buffer
 * @param {string} filename
 * @returns {{text: string, warning?: string, method?: string}}
 */
export function extractText(buffer, filename) {
  const ext = extensionOf(filename);
  if (!buffer || buffer.length === 0) return { text: '', warning: '文件是空的' };

  try {
    if (ext === '.pdf') return pdfToText(buffer);

    if (ext === '.docx') {
      const xml = readZipEntry(buffer, 'word/document.xml');
      if (!xml) return { text: '', warning: 'docx 里没有找到正文（word/document.xml）' };
      const text = docxXmlToText(xml.toString('utf8'));
      return text ? { text } : { text: '', warning: 'docx 正文是空的' };
    }

    if (ext === '.odt') {
      const xml = readZipEntry(buffer, 'content.xml');
      if (!xml) return { text: '', warning: 'odt 里没有找到正文（content.xml）' };
      const text = odtXmlToText(xml.toString('utf8'));
      return text ? { text } : { text: '', warning: 'odt 正文是空的' };
    }

    if (ext === '.pptx') {
      const text = normalizeText(pptxToText(buffer));
      return text ? { text } : { text: '', warning: 'pptx 里没有提取到文字' };
    }

    if (ext === '.xlsx') {
      const text = normalizeText(xlsxToText(buffer));
      return text
        ? { text, warning: 'Excel 只提取了文本单元格，数字/公式不在内' }
        : { text: '', warning: 'xlsx 里没有可提取的文本单元格' };
    }

    if (ext === '.rtf') {
      const text = rtfToText(buffer.toString('latin1'));
      return text ? { text } : { text: '', warning: 'rtf 里没有提取到文字' };
    }

    if (ext === '.doc') {
      return { text: '', warning: '旧版 .doc 不支持，请另存为 .docx 或 PDF' };
    }

    if (ext === '.html' || ext === '.htm') {
      return { text: htmlToText(buffer.toString('utf8')) };
    }

    if (TEXT_EXTENSIONS.has(ext) || ext === '') {
      const text = buffer.toString('utf8');
      if (looksBinary(text)) return { text: '', warning: '看起来是二进制文件，读不出文本' };
      return { text: text.trim() };
    }

    const text = buffer.toString('utf8');
    if (looksBinary(text)) {
      return {
        text: '',
        warning: `不支持的文件类型：${ext || '未知'}（支持 txt/md/json/csv/代码/html/docx/odt/pptx/xlsx/rtf/pdf）`,
      };
    }
    return { text: text.trim() };
  } catch (error) {
    return { text: '', warning: error instanceof Error ? error.message : String(error) };
  }
}
