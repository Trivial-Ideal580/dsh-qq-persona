/**
 * 知识库：上传文件 → 抽文本 → 切块 → 关键词索引 → 聊天时检索注入。
 *
 * 不做向量检索（那需要额外的 embedding 模型和费用）；
 * 用 CJK bigram + 英文词的 TF-IDF 检索，对"人设聊天 + 小知识库"足够好，
 * 而且完全离线、零依赖、可解释（能直接看到命中了哪段）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { extractText } from './extract.js';

const CHUNK_SIZE = 460;
const CHUNK_OVERLAP = 80;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_CHARS = 2_000_000;
const RELOAD_INTERVAL_MS = 2000;

/** 极简分词：英文/数字词 + 中文 bigram（单字查询保留单字）。 */
export function tokenize(text) {
  const value = String(text ?? '').toLowerCase();
  const tokens = [];
  for (const match of value.matchAll(/[a-z0-9_]{2,}/g)) tokens.push(match[0]);

  const cjk = value.replace(/[^\u4e00-\u9fff]+/g, ' ');
  for (const segment of cjk.split(/\s+/)) {
    if (!segment) continue;
    if (segment.length === 1) {
      tokens.push(segment);
      continue;
    }
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.push(segment.slice(i, i + 2));
    }
  }
  return tokens;
}

/** 把长文本切成带重叠的小块，尽量在段落/句号处断开。 */
export function chunkText(text, { size = CHUNK_SIZE, overlap = CHUNK_OVERLAP } = {}) {
  const clean = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return [];

  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + size);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const cut = Math.max(
        window.lastIndexOf('\n\n'),
        window.lastIndexOf('。'),
        window.lastIndexOf('！'),
        window.lastIndexOf('？'),
        window.lastIndexOf('\n'),
      );
      if (cut > size * 0.5) end = start + cut + 1;
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

function sanitizeFileName(name) {
  const base = String(name ?? 'file')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return base.slice(0, 120) || 'file';
}

function atomicWriteJson(file, value) {
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

export class KnowledgeStore {
  constructor({ dir, logger }) {
    this.dir = resolve(dir);
    this.indexFile = join(this.dir, 'index.json');
    this.logger = logger;
    this.bases = [];
    /** @type {Map<string, {text: string, file: string, terms: string[]}[]>} */
    this.chunks = new Map();
    this.lastCheck = 0;
    this.lastMtime = 0;
    this.load();
  }

  ensureDir() {
    mkdirSync(this.dir, { recursive: true });
  }

  load() {
    this.bases = [];
    this.chunks.clear();
    try {
      if (existsSync(this.indexFile)) {
        const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8'));
        if (Array.isArray(parsed?.bases)) this.bases = parsed.bases;
        this.lastMtime = statSync(this.indexFile).mtimeMs;
      }
    } catch (error) {
      this.logger?.warn?.(`知识库索引读取失败：${error instanceof Error ? error.message : String(error)}`);
    }

    for (const base of this.bases) {
      this.loadChunks(base.id);
    }
    return this;
  }

  loadChunks(id) {
    const file = join(this.dir, id, 'chunks.json');
    try {
      if (!existsSync(file)) {
        this.chunks.set(id, []);
        return;
      }
      const list = JSON.parse(readFileSync(file, 'utf8'));
      this.chunks.set(
        id,
        (Array.isArray(list) ? list : []).map((item) => ({
          text: String(item.text ?? ''),
          file: String(item.file ?? ''),
          terms: [...new Set(tokenize(`${item.text ?? ''} ${item.file ?? ''}`))],
        })),
      );
    } catch (error) {
      this.chunks.set(id, []);
      this.logger?.warn?.(`知识库 ${id} 分块读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 别的进程（工作台）改了文件时重新加载，最多 2 秒检查一次。 */
  maybeReload() {
    const now = Date.now();
    if (now - this.lastCheck < RELOAD_INTERVAL_MS) return;
    this.lastCheck = now;
    try {
      if (!existsSync(this.indexFile)) return;
      const mtime = statSync(this.indexFile).mtimeMs;
      if (mtime !== this.lastMtime) {
        this.logger?.info?.('知识库有更新，重新加载');
        this.load();
      }
    } catch {
      // 忽略
    }
  }

  saveIndex() {
    this.ensureDir();
    atomicWriteJson(this.indexFile, { version: 1, bases: this.bases });
    this.lastMtime = statSync(this.indexFile).mtimeMs;
  }

  saveChunks(id) {
    const dir = join(this.dir, id);
    mkdirSync(dir, { recursive: true });
    const list = (this.chunks.get(id) ?? []).map((item) => ({ text: item.text, file: item.file }));
    atomicWriteJson(join(dir, 'chunks.json'), list);
  }

  list() {
    this.maybeReload();
    return this.bases.map((base) => ({
      ...base,
      chunks: (this.chunks.get(base.id) ?? []).length,
    }));
  }

  get(id) {
    this.maybeReload();
    return this.bases.find((base) => base.id === id);
  }

  create(name) {
    const clean = String(name ?? '').trim() || `知识库 ${this.bases.length + 1}`;
    const base = {
      id: `kb-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`,
      name: clean.slice(0, 60),
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      files: [],
    };
    this.bases.push(base);
    this.chunks.set(base.id, []);
    mkdirSync(join(this.dir, base.id, 'files'), { recursive: true });
    this.saveIndex();
    return base;
  }

  update(id, patch = {}) {
    const base = this.get(id);
    if (!base) throw new Error(`没有这个知识库：${id}`);
    if (patch.name !== undefined) base.name = String(patch.name).trim().slice(0, 60) || base.name;
    if (patch.enabled !== undefined) base.enabled = Boolean(patch.enabled);
    base.updatedAt = new Date().toISOString();
    this.saveIndex();
    return base;
  }

  remove(id) {
    const base = this.get(id);
    if (!base) throw new Error(`没有这个知识库：${id}`);
    this.bases = this.bases.filter((item) => item.id !== id);
    this.chunks.delete(id);
    this.saveIndex();
    rmSync(join(this.dir, id), { recursive: true, force: true });
    return { ok: true };
  }

  addFile(id, { name, buffer }) {
    const base = this.get(id);
    if (!base) throw new Error(`没有这个知识库：${id}`);
    if (!buffer || buffer.length === 0) throw new Error('文件是空的');
    if (buffer.length > MAX_FILE_BYTES) {
      throw new Error(`文件太大（${Math.round(buffer.length / 1024 / 1024)}MB），上限 10MB`);
    }

    let fileName = sanitizeFileName(name);
    const existing = new Set(base.files.map((file) => file.name));
    if (existing.has(fileName)) {
      const dot = fileName.lastIndexOf('.');
      const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
      const ext = dot > 0 ? fileName.slice(dot) : '';
      let index = 2;
      while (existing.has(`${stem}-${index}${ext}`)) index += 1;
      fileName = `${stem}-${index}${ext}`;
    }

    const extracted = extractText(buffer, fileName);
    if (!extracted.text && extracted.warning) throw new Error(extracted.warning);
    const text = extracted.text.slice(0, MAX_TEXT_CHARS);
    const warning = extracted.text.length > MAX_TEXT_CHARS ? '文件太长，只索引了前 200 万字' : extracted.warning;

    const pieces = chunkText(text).map((piece) => ({
      text: piece,
      file: fileName,
      terms: [...new Set(tokenize(`${piece} ${fileName}`))],
    }));

    const filesDir = join(this.dir, id, 'files');
    mkdirSync(filesDir, { recursive: true });
    writeFileSync(join(filesDir, fileName), buffer);

    base.files = base.files.filter((file) => file.name !== fileName);
    base.files.push({
      name: fileName,
      size: buffer.length,
      chars: text.length,
      chunks: pieces.length,
      method: extracted.method ?? null,
      addedAt: new Date().toISOString(),
      warning: warning ?? null,
    });
    base.updatedAt = new Date().toISOString();
    this.chunks.set(id, [...(this.chunks.get(id) ?? []), ...pieces]);
    this.saveChunks(id);
    this.saveIndex();
    return { file: base.files[base.files.length - 1], warning };
  }

  removeFile(id, name) {
    const base = this.get(id);
    if (!base) throw new Error(`没有这个知识库：${id}`);
    const fileName = sanitizeFileName(name);
    base.files = base.files.filter((file) => file.name !== fileName);
    base.updatedAt = new Date().toISOString();
    this.chunks.set(id, (this.chunks.get(id) ?? []).filter((chunk) => chunk.file !== fileName));
    try {
      rmSync(join(this.dir, id, 'files', fileName), { force: true });
    } catch {
      // 忽略
    }
    this.saveChunks(id);
    this.saveIndex();
    return { ok: true };
  }

  /**
   * 检索最相关的片段。
   * @returns {{text: string, file: string, base: string, score: number}[]}
   */
  search(query, { ids, limit = 4, maxChars = 1200 } = {}) {
    this.maybeReload();
    const queryTerms = [...new Set(tokenize(query))];
    if (queryTerms.length === 0) return [];

    const candidates = [];
    for (const base of this.bases) {
      if (base.enabled === false) continue;
      if (Array.isArray(ids) && ids.length > 0 && !ids.includes(base.id)) continue;
      for (const chunk of this.chunks.get(base.id) ?? []) {
        candidates.push({ chunk, base });
      }
    }
    if (candidates.length === 0) return [];

    // document frequency
    const df = new Map();
    for (const term of queryTerms) {
      let count = 0;
      for (const { chunk } of candidates) {
        if (chunk.terms.includes(term)) count += 1;
      }
      df.set(term, count);
    }

    const total = candidates.length;
    const scored = [];
    for (const { chunk, base } of candidates) {
      let score = 0;
      let matched = 0;
      for (const term of queryTerms) {
        if (!chunk.terms.includes(term)) continue;
        matched += 1;
        const idf = Math.log((total + 1) / ((df.get(term) ?? 0) + 1)) + 1;
        score += idf;
      }
      if (score <= 0) continue;
      // 文件名命中额外加权
      const fileTerms = new Set(tokenize(chunk.file));
      if (queryTerms.some((term) => fileTerms.has(term))) score += 1.5;
      score *= 1 + matched / queryTerms.length;
      scored.push({ text: chunk.text, file: chunk.file, base: base.name, score });
    }

    scored.sort((a, b) => b.score - a.score);

    const picked = [];
    let used = 0;
    for (const item of scored) {
      if (picked.length >= limit) break;
      if (used + item.text.length > maxChars && picked.length > 0) break;
      picked.push(item);
      used += item.text.length;
    }
    return picked;
  }

  /** 给聊天注入的上下文块；没有命中返回空字符串。 */
  buildContextBlock(results) {
    if (!results || results.length === 0) return '';
    const lines = results.map((item, index) => `【${index + 1}】来源《${item.base}》${item.file}\n${item.text}`);
    return `【你了解的资料】\n${lines.join('\n\n')}\n（这些是背景资料：只在和当前话题相关时自然使用，不要照念，也不要提到“资料”这两个字。）`;
  }

  stats() {
    const bases = this.list();
    return {
      bases: bases.length,
      enabled: bases.filter((base) => base.enabled).length,
      files: bases.reduce((sum, base) => sum + base.files.length, 0),
      chunks: bases.reduce((sum, base) => sum + base.chunks, 0),
    };
  }
}
