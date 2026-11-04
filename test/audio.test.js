import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSilkBuffer, toSilk } from '../src/audio.js';

function toneWav(seconds = 0.4, rate = 24000) {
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
    buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * index) / rate) * 12000), 44 + index * 2);
  }
  return buffer;
}

test('WAV 能转成 SILK', async () => {
  const result = await toSilk(toneWav(), 'tone.wav');
  assert.ok(result.silk.length > 100);
  assert.equal(isSilkBuffer(result.silk), true);
  assert.ok(result.durationMs >= 300);
});

test('不支持的格式明确报错', async () => {
  await assert.rejects(() => toSilk(Buffer.from('abc'), 'a.ogg'), /mp3|wav|silk/);
});
