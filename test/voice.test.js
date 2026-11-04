import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { VoiceStore } from '../src/voice.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function toneWav(seconds = 0.3, rate = 24000) {
  const samples = Math.round(rate * seconds);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(rate, 24);
  buffer.writeUInt32LE(rate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index += 1) {
    buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 300 * index) / rate) * 9000), 44 + index * 2);
  }
  return buffer;
}

test('上传语音 → 转 SILK → 按关键词选中 → 删除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-persona-voice-'));
  const store = new VoiceStore({ dir, logger: silent });
  try {
    const item = await store.add({ name: '撒娇.wav', buffer: toneWav() });
    assert.equal(store.count(), 1);
    assert.equal(item.tags.includes('撒娇'), true);

    const picked = store.pick('撒娇');
    assert.equal(picked.id, item.id);

    const file = store.pathOf(picked);
    assert.ok(file.endsWith('.silk'));

    store.remove(item.id);
    assert.equal(store.count(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空语音包 pick 返回 undefined', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-persona-voice-'));
  const store = new VoiceStore({ dir, logger: silent });
  try {
    assert.equal(store.pick('开心'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
