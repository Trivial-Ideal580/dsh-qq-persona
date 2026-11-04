import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StickerStore } from '../src/stickers.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

test('收藏表情包：去重、按标签选、删除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-persona-stickers-'));
  const store = new StickerStore({ dir, logger: silent });
  try {
    const first = store.addImage(PNG, { tags: '开心 猫猫' });
    assert.ok(first);
    const second = store.addImage(PNG, { tags: '重复' });
    assert.equal(second.id, first.id, '同样的图只存一次');
    assert.equal(store.count(), 1);

    const picked = store.pick('猫猫');
    assert.equal(picked.id, first.id);
    assert.ok(picked.tags.includes('猫猫'));

    store.remove(first.id);
    assert.equal(store.count(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('非图片不会被收藏', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-persona-stickers-'));
  const store = new StickerStore({ dir, logger: silent });
  try {
    assert.equal(store.addImage(Buffer.from('not an image'), {}), undefined);
    assert.equal(store.count(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('从消息里自动收藏图片', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-persona-stickers-'));
  const store = new StickerStore({
    dir,
    logger: silent,
    fetchImpl: async () => ({
      ok: true,
      headers: { get: () => String(PNG.length) },
      arrayBuffer: async () => PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength),
    }),
  });
  try {
    const added = await store.collectFromMessage({
      senderName: '阿伟',
      attachments: [{ content_type: 'image/png', url: 'https://x.test/a.png' }],
    }, { tags: '开心' });
    assert.equal(added, 1);
    assert.equal(store.count(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
