import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chunkText, KnowledgeStore, tokenize } from '../src/knowledge.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'qq-persona-kb-'));
}

test('分词：中文 bigram + 英文单词', () => {
  const tokens = tokenize('番茄牛腩 38元 VPN');
  assert.ok(tokens.includes('番茄'));
  assert.ok(tokens.includes('茄牛'));
  assert.ok(tokens.includes('牛腩'));
  assert.ok(tokens.includes('38'));
  assert.ok(tokens.includes('vpn'));
});

test('切块：长文本会被切开，且每块不超过上限', () => {
  const text = '这是一句测试文本。'.repeat(200);
  const chunks = chunkText(text, { size: 200, overlap: 40 });
  assert.ok(chunks.length > 3);
  for (const chunk of chunks) assert.ok(chunk.length <= 200);
});

test('新建知识库、上传文件、检索命中', () => {
  const dir = tempDir();
  const store = new KnowledgeStore({ dir, logger: silent });
  try {
    const base = store.create('店铺资料');
    const added = store.addFile(base.id, {
      name: '菜单.md',
      buffer: Buffer.from('招牌菜是番茄牛腩，价格 38 元。\n\n营业时间早上十点到晚上十点。'),
    });
    assert.equal(added.file.name, '菜单.md');
    assert.ok(added.file.chunks >= 1);

    const hits = store.search('番茄牛腩多少钱');
    assert.ok(hits.length > 0);
    assert.equal(hits[0].file, '菜单.md');
    assert.match(hits[0].text, /38/);

    assert.deepEqual(store.search('量子力学'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('停用的知识库不参与检索', () => {
  const dir = tempDir();
  const store = new KnowledgeStore({ dir, logger: silent });
  try {
    const base = store.create('资料');
    store.addFile(base.id, { name: 'a.txt', buffer: Buffer.from('项目代号是蓝鲸。') });
    assert.ok(store.search('蓝鲸').length > 0);
    store.update(base.id, { enabled: false });
    assert.equal(store.search('蓝鲸').length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('重新打开 store 能读回索引和分块', () => {
  const dir = tempDir();
  try {
    const first = new KnowledgeStore({ dir, logger: silent });
    const base = first.create('持久化');
    first.addFile(base.id, { name: 'b.txt', buffer: Buffer.from('重启之后还能搜到这段内容。') });

    const second = new KnowledgeStore({ dir, logger: silent });
    assert.equal(second.list().length, 1);
    assert.ok(second.list()[0].chunks > 0);
    assert.ok(second.search('重启 内容').length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('删除文件会同时删掉它的分块', () => {
  const dir = tempDir();
  const store = new KnowledgeStore({ dir, logger: silent });
  try {
    const base = store.create('删除测试');
    store.addFile(base.id, { name: 'c.txt', buffer: Buffer.from('独一无二的关键词：紫水晶。') });
    assert.ok(store.search('紫水晶').length > 0);
    store.removeFile(base.id, 'c.txt');
    assert.equal(store.search('紫水晶').length, 0);
    assert.equal(store.list()[0].files.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('注入块包含来源与使用说明', () => {
  const dir = tempDir();
  const store = new KnowledgeStore({ dir, logger: silent });
  try {
    const base = store.create('手册');
    store.addFile(base.id, { name: '价格.txt', buffer: Buffer.from('标准版 99 元，专业版 199 元。') });
    const hits = store.search('专业版价格');
    const block = store.buildContextBlock(hits);
    assert.match(block, /【你了解的资料】/);
    assert.match(block, /《手册》/);
    assert.match(block, /199/);
    assert.match(block, /不要照念/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('不支持的文件给出可读错误', () => {
  const dir = tempDir();
  const store = new KnowledgeStore({ dir, logger: silent });
  try {
    const base = store.create('错误');
    assert.throws(
      () => store.addFile(base.id, { name: 'a.pdf', buffer: Buffer.from('%PDF-1.4') }),
      /PDF/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
