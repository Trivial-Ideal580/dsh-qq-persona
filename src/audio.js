/**
 * 音频转码：把语音包里的 wav / mp3 转成 QQ 需要的 SILK。
 *
 * 不依赖 ffmpeg：
 * - wav 自己解析 PCM
 * - mp3 用 mpg123-decoder（WASM）
 * - SILK 编码用 silk-wasm（WASM）
 */
import { isSilk, encode as silkEncode } from 'silk-wasm';

const TARGET_RATE = 24000;

function resample(pcm, fromRate, toRate) {
  if (fromRate === toRate) return pcm;
  const inputSamples = pcm.length / 2;
  const outputSamples = Math.round((inputSamples * toRate) / fromRate);
  const output = Buffer.alloc(outputSamples * 2);
  for (let index = 0; index < outputSamples; index += 1) {
    const source = (index * fromRate) / toRate;
    const left = Math.floor(source);
    const right = Math.min(left + 1, inputSamples - 1);
    const frac = source - left;
    const a = pcm.readInt16LE(left * 2);
    const b = pcm.readInt16LE(right * 2);
    output.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(a + (b - a) * frac))), index * 2);
  }
  return output;
}

/** 解析 16-bit PCM WAV，混成单声道并重采样到 24k。 */
export function wavToPcm(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是有效的 WAV 文件');
  }
  let offset = 12;
  let format;
  let data;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ') {
      format = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(body, Math.min(body + size, buffer.length));
    }
    offset = body + size + (size % 2);
  }
  if (!format || !data) throw new Error('WAV 缺少 fmt/data 块');
  if (format.audioFormat !== 1 || format.bits !== 16) {
    throw new Error('只支持 16-bit PCM 的 WAV');
  }

  let pcm = Buffer.from(data);
  const channels = format.channels;
  if (channels > 1) {
    const frames = Math.floor(pcm.length / (2 * channels));
    const mono = Buffer.alloc(frames * 2);
    for (let index = 0; index < frames; index += 1) {
      let sum = 0;
      for (let channel = 0; channel < channels; channel += 1) {
        sum += pcm.readInt16LE((index * channels + channel) * 2);
      }
      mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / channels))), index * 2);
    }
    pcm = mono;
  }
  return resample(pcm, format.sampleRate, TARGET_RATE);
}

/** MP3 → 单声道 24k PCM（WASM 解码）。 */
export async function mp3ToPcm(buffer) {
  const { MPEGDecoder } = await import('mpg123-decoder');
  const decoder = new MPEGDecoder();
  await decoder.ready;
  let decoded;
  try {
    decoded = decoder.decode(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
  } finally {
    decoder.free();
  }
  if (!decoded?.samplesDecoded || !decoded.channelData?.length) {
    throw new Error('MP3 解码失败');
  }
  const samples = decoded.samplesDecoded;
  const channels = decoded.channelData.length;
  let pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      sum += decoded.channelData[channel][index] ?? 0;
    }
    const value = Math.max(-1, Math.min(1, sum / channels));
    pcm.writeInt16LE(Math.round(value < 0 ? value * 32768 : value * 32767), index * 2);
  }
  pcm = resample(pcm, decoded.sampleRate, TARGET_RATE);
  return pcm;
}

export async function encodePcmToSilk(pcm) {
  const result = await silkEncode(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), TARGET_RATE);
  return {
    silk: Buffer.from(result.data.buffer, result.data.byteOffset, result.data.byteLength),
    durationMs: Math.round(result.duration ?? 0),
  };
}

export function isSilkBuffer(buffer) {
  try {
    return isSilk(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
  } catch {
    return false;
  }
}

/**
 * 任意音频 → SILK。
 * @param {Buffer} buffer
 * @param {string} name 文件名（用扩展名判断格式）
 */
export async function toSilk(buffer, name) {
  const ext = String(name ?? '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '';
  if (isSilkBuffer(buffer) || ext === '.silk' || ext === '.slk') {
    if (!isSilkBuffer(buffer)) throw new Error('这个 .silk 文件格式不对');
    return { silk: buffer, durationMs: 0 };
  }
  if (ext === '.wav') return encodePcmToSilk(wavToPcm(buffer));
  if (ext === '.mp3' || ext === '.mpeg') return encodePcmToSilk(await mp3ToPcm(buffer));
  throw new Error('语音包只支持 mp3 / wav / silk');
}
