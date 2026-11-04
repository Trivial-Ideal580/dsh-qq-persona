/**
 * 语音包：上传 mp3 / wav / silk，自动转成 SILK 存本地；
 * 模型想发语音时用 [[VOICE: 关键词]] 选一条。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { toSilk } from './audio.js';

const MAX_VOICE_BYTES = 10 * 1024 * 1024;

function atomicWriteJson(file, value) {
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(temp, file);
}

function tokensOf(text) {
  return String(text ?? '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export class VoiceStore {
  constructor({ dir, logger }) {
    this.dir = resolve(dir);
    this.indexFile = join(this.dir, 'index.json');
    this.logger = logger;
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
      this.logger?.warn?.(`语音包索引读取失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  save() {
    mkdirSync(this.dir, { recursive: true });
    atomicWriteJson(this.indexFile, { version: 1, items: this.items });
  }

  list() {
    return this.items.map((item) => {
      const file = join(this.dir, item.file);
      return {
        ...item,
        size: existsSync(file) ? statSync(file).size : 0,
        path: file,
      };
    });
  }

  count() {
    return this.items.length;
  }

  pathOf(item) {
    return join(this.dir, item.file);
  }

  async add({ name, buffer, tags = [] }) {
    if (!buffer || buffer.length === 0) throw new Error('音频是空的');
    if (buffer.length > MAX_VOICE_BYTES) throw new Error('音频超过 10MB');
    const converted = await toSilk(buffer, name);
    if (converted.durationMs > 60_000) throw new Error('语音超过 60 秒，QQ 语音消息放不下');
    const id = `vc-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    const file = `${id}.silk`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, file), converted.silk);

    const stem = String(name ?? '').replace(/\.[^.]+$/, '');
    const tagList = [...new Set([...(Array.isArray(tags) ? tags : tokensOf(tags)), ...tokensOf(stem)])];
    const item = {
      id,
      name: String(name ?? '语音').slice(0, 80),
      file,
      tags: tagList,
      text: String(tags ?? ''),
      durationMs: converted.durationMs,
      createdAt: new Date().toISOString(),
      uses: 0,
    };
    this.items.push(item);
    this.save();
    return item;
  }

  remove(id) {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) throw new Error('没有这条语音');
    this.items = this.items.filter((entry) => entry.id !== id);
    rmSync(join(this.dir, item.file), { force: true });
    this.save();
    return { ok: true };
  }

  /** 按关键词选一条；没有命中就随机（聊天气泡里不追求精确）。 */
  pick(query = '') {
    if (this.items.length === 0) return undefined;
    const tokens = tokensOf(query);
    const scored = this.items.map((item) => {
      let score = 0;
      for (const token of tokens) {
        if (item.tags?.some((tag) => String(tag).includes(token) || token.includes(String(tag)))) score += 2;
        if (String(item.name).toLowerCase().includes(token)) score += 1;
      }
      return { item, score };
    });
    const best = Math.max(...scored.map((entry) => entry.score));
    const pool = best > 0 ? scored.filter((entry) => entry.score === best) : scored;
    const chosen = pool[Math.floor(Math.random() * pool.length)]?.item;
    if (chosen) chosen.uses = (chosen.uses ?? 0) + 1;
    return chosen;
  }
}
