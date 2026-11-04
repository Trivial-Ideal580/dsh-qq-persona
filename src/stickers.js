/**
 * 表情包库：自动收集群聊里的图片，需要时按关键词挑一张发出去。
 *
 * 只存图片、去重（sha256）、有数量上限；不存聊天记录。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { kindOf } from './media.js';

const MAX_STICKER_BYTES = 5 * 1024 * 1024;
const MAX_STICKERS = 300;

function atomicWriteJson(file, value) {
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

function extensionOfBuffer(buffer) {
  if (buffer.length > 8 && buffer.readUInt32BE(0) === 0x89504e47) return '.png';
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
  if (buffer.length > 6 && buffer.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return undefined;
}

function tokensOf(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export class StickerStore {
  constructor({ dir, logger, fetchImpl }) {
    this.dir = resolve(dir);
    this.indexFile = join(this.dir, 'index.json');
    this.logger = logger;
    this.fetch = fetchImpl ?? globalThis.fetch;
    this.items = [];
    this.load();
  }

  load() {
    this.items = [];
    try {
      if (existsSync(this.indexFile)) {
        const parsed = JSON.parse(readFileSync(this.indexFile, 'utf8'));
        if (Array.isArray(parsed?.items)) this.items = parsed.items;
      }
    } catch (error) {
      this.logger?.warn?.(`表情包索引读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  save() {
    mkdirSync(this.dir, { recursive: true });
    atomicWriteJson(this.indexFile, { version: 1, items: this.items });
  }

  count() {
    return this.items.length;
  }

  list() {
    return this.items.map((item) => ({
      ...item,
      path: join(this.dir, item.file),
      size: existsSync(join(this.dir, item.file)) ? statSync(join(this.dir, item.file)).size : 0,
    }));
  }

  pathOf(item) {
    return join(this.dir, item.file);
  }

  addImage(buffer, { tags = [], source = '' } = {}) {
    if (!buffer || buffer.length === 0) return undefined;
    if (buffer.length > MAX_STICKER_BYTES) return undefined;
    const ext = extensionOfBuffer(buffer);
    if (!ext) return undefined;

    const hash = createHash('sha256').update(buffer).digest('hex');
    const existing = this.items.find((item) => item.hash === hash);
    if (existing) return existing;
    if (this.items.length >= MAX_STICKERS) {
      const oldest = this.items.shift();
      if (oldest) rmSync(join(this.dir, oldest.file), { force: true });
    }

    const id = `st-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const file = `${id}${ext}`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, file), buffer);

    const tagList = [...new Set([...(Array.isArray(tags) ? tags : tokensOf(tags)), ...tokensOf(source)])].slice(0, 30);
    const item = {
      id,
      file,
      hash,
      tags: tagList,
      source: String(source).slice(0, 200),
      createdAt: new Date().toISOString(),
      uses: 0,
    };
    this.items.push(item);
    this.save();
    return item;
  }

  remove(id) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) throw new Error('没有这个表情包');
    this.items = this.items.filter((entry) => entry.id !== id);
    rmSync(join(this.dir, item.file), { force: true });
    this.save();
    return { ok: true };
  }

  clear() {
    for (const item of this.items) rmSync(join(this.dir, item.file), { force: true });
    this.items = [];
    this.save();
    return { ok: true };
  }

  /** 关键词选图；没命中随机一张。 */
  pick(query = '') {
    if (this.items.length === 0) return undefined;
    const tokens = tokensOf(query);
    const scored = this.items.map((item) => {
      let score = 0;
      for (const token of tokens) {
        if (item.tags?.some((tag) => String(tag).includes(token) || token.includes(String(tag)))) score += 2;
      }
      return { item, score };
    });
    const best = Math.max(...scored.map((entry) => entry.score));
    const pool = best > 0 ? scored.filter((entry) => entry.score === best) : scored;
    const chosen = pool[Math.floor(Math.random() * pool.length)]?.item;
    if (chosen) chosen.uses = (chosen.uses ?? 0) + 1;
    return chosen;
  }

  /** 把一条群消息里的图片收进表情包库（同样的图只存一次）。 */
  async collectFromMessage(msg, { tags = '' } = {}) {
    const attachments = (msg.attachments ?? []).filter((item) => kindOf(item) === 'image');
    let added = 0;
    for (const attachment of attachments) {
      const url = attachment?.url;
      if (!url) continue;
      try {
        const response = await this.fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!response.ok) continue;
        const length = Number(response.headers?.get?.('content-length') ?? 0);
        if (length > MAX_STICKER_BYTES) continue;
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length > MAX_STICKER_BYTES) continue;
        if (this.addImage(buffer, { tags, source: msg.senderName ?? '' })) added += 1;
      } catch (error) {
        this.logger?.debug?.(`收藏表情包失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return added;
  }
}
