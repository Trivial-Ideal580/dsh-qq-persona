import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractAssetRequests } from '../src/markers.js';

test('提取 VOICE / STICKER 标记并从正文移除', () => {
  const result = extractAssetRequests('哈哈\n[[VOICE: 笑]]\n你猜\n[[STICKER: 得意]]');
  assert.deepEqual(result.voice, ['笑']);
  assert.deepEqual(result.stickers, ['得意']);
  assert.equal(result.text, '哈哈\n\n你猜');
});

test('没有标记时原样返回（只规整空白）', () => {
  const result = extractAssetRequests('在的  ');
  assert.equal(result.text, '在的');
  assert.deepEqual(result.voice, []);
  assert.deepEqual(result.stickers, []);
});

test('一行里多个标记都能提取', () => {
  const result = extractAssetRequests('[[VOICE: 撒娇]] [[VOICE: 生气]] [[STICKER: 猫]]');
  assert.deepEqual(result.voice, ['撒娇', '生气']);
  assert.deepEqual(result.stickers, ['猫']);
  assert.equal(result.text, '');
});
