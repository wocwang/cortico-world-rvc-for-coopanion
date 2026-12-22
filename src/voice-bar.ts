/**
 * 语音条 WAV 整理：把 RVC 成品变成聊天插件能直接当语音条发送的 WAV。
 *
 * QQ-final 的 qq_send voiceFile 只收 PCM / 浮点 WAV，且不超过 16 MiB。
 * 这里统一输出单声道 PCM16：已经合规且不超过上限的原样复用；过大时依次降到
 * 24 kHz / 16 kHz / 8 kHz，仍装不下就按 16 kHz 切成多段。非 WAV 输入先经 ffmpeg 解码。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseWav, readWavMono } from './wav.ts';

/** 比 QQ-final 的 16 MiB 上限留一点余量；按解码后的字节数算。 */
export const VOICE_BAR_MAX_BYTES = 15 * 1024 * 1024;
const SAMPLE_RATES = [24000, 16000, 8000] as const;
const DECODE_RATE = 24000;
const FFMPEG_TIMEOUT_MS = 120_000;

export interface VoiceBarPart {
  wav: Buffer;
  sampleRate: number;
  durationSec: number;
  /** 从 1 开始；只有一段时为 1。 */
  part: number;
  parts: number;
  /** false 表示原样复用，true 表示做过解码 / 重采样 / 分段。 */
  transcoded: boolean;
}

/** 与 qq-final 的 voice-file 检查同一口径：RIFF/WAVE、PCM/浮点、块对齐，且不超过上限。 */
export function isVoiceBarWav(bytes: Buffer, maxBytes = VOICE_BAR_MAX_BYTES): boolean {
  if (bytes.length < 44 || bytes.length > maxBytes) return false;
  if (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WAVE') return false;
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return false;
  let frame = 0;
  let data = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = bytes.toString('latin1', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    at += 8;
    if (size > bytes.length - at) return false;
    if (id === 'fmt ') {
      if (size < 16) return false;
      const format = bytes.readUInt16LE(at);
      const channels = bytes.readUInt16LE(at + 2);
      const rate = bytes.readUInt32LE(at + 4);
      const byteRate = bytes.readUInt32LE(at + 8);
      const blockAlign = bytes.readUInt16LE(at + 12);
      const bits = bytes.readUInt16LE(at + 14);
      if (![1, 3].includes(format) || !channels || !rate || ![8, 16, 24, 32, 64].includes(bits)) return false;
      frame = channels * bits / 8;
      if (frame !== blockAlign || rate * frame !== byteRate) return false;
    }
    if (id === 'data') data = size;
    at += size + (size & 1);
  }
  return frame > 0 && data > 0 && data % frame === 0;
}

/** 单声道 Float32 样本编码成 16-bit PCM WAV。 */
export function encodePcm16Wav(samples: Float32Array, sampleRate: number): Buffer {
  const dataSize = samples.length * 2;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index] ?? 0));
    out.writeInt16LE(Math.round(value * 32767), 44 + index * 2);
  }
  return out;
}

/** 单声道重采样：降采样按窗口取均值抑制混叠，升采样线性插值。 */
export function resampleMono(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (!input.length || fromRate <= 0 || toRate <= 0 || fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const length = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(length);
  if (ratio > 1) {
    for (let index = 0; index < length; index += 1) {
      const start = index * ratio;
      const end = Math.min(input.length, (index + 1) * ratio);
      const first = Math.floor(start);
      const last = Math.min(input.length, Math.ceil(end));
      let sum = 0;
      let weight = 0;
      for (let cursor = first; cursor < last; cursor += 1) {
        const lo = Math.max(start, cursor);
        const hi = Math.min(end, cursor + 1);
        if (hi > lo) {
          sum += (input[cursor] ?? 0) * (hi - lo);
          weight += hi - lo;
        }
      }
      out[index] = weight > 0 ? sum / weight : (input[Math.min(input.length - 1, first)] ?? 0);
    }
  } else {
    for (let index = 0; index < length; index += 1) {
      const position = index * ratio;
      const at = Math.floor(position);
      const fraction = position - at;
      const left = input[Math.min(input.length - 1, at)] ?? 0;
      const right = input[Math.min(input.length - 1, at + 1)] ?? left;
      out[index] = left + (right - left) * fraction;
    }
  }
  return out;
}

/** 把一段 WAV 整理成若干段合规语音条；不是可解析的 WAV 时返回 null。 */
export function buildVoiceBarParts(wavBytes: Buffer, maxBytes = VOICE_BAR_MAX_BYTES): VoiceBarPart[] | null {
  if (isVoiceBarWav(wavBytes, maxBytes)) {
    const info = parseWav(wavBytes)!;
    return [{
      wav: wavBytes,
      sampleRate: info.sampleRate,
      durationSec: info.durationSec,
      part: 1,
      parts: 1,
      transcoded: false,
    }];
  }
  const mono = readWavMono(wavBytes);
  if (!mono || !mono.samples.length) return null;
  const rates: number[] = SAMPLE_RATES.filter((rate) => rate <= mono.sampleRate);
  if (!rates.length) rates.push(Math.max(1, Math.round(mono.sampleRate)));
  for (const rate of rates) {
    const samples = resampleMono(mono.samples, mono.sampleRate, rate);
    const wav = encodePcm16Wav(samples, rate);
    if (wav.length <= maxBytes) {
      return [{
        wav, sampleRate: rate, durationSec: samples.length / rate, part: 1, parts: 1, transcoded: true,
      }];
    }
  }
  // 单段装不下：用不高于 16 kHz 的采样率切开，每段体积都不超过上限。
  const splitRate = Math.max(1, Math.min(16000, mono.sampleRate));
  const samples = resampleMono(mono.samples, mono.sampleRate, splitRate);
  const chunkSamples = Math.max(1, Math.floor((maxBytes - 44) / 2));
  const parts = Math.max(1, Math.ceil(samples.length / chunkSamples));
  const result: VoiceBarPart[] = [];
  for (let index = 0; index < parts; index += 1) {
    const chunk = samples.subarray(index * chunkSamples, Math.min(samples.length, (index + 1) * chunkSamples));
    const wav = encodePcm16Wav(chunk, splitRate);
    if (wav.length > maxBytes) return null;
    result.push({
      wav,
      sampleRate: splitRate,
      durationSec: chunk.length / splitRate,
      part: index + 1,
      parts,
      transcoded: true,
    });
  }
  return result;
}

function decodeToWav(ffmpeg: string, source: string, target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpeg,
      [
        '-v', 'error', '-nostdin', '-y', '-i', source,
        '-vn', '-sn', '-dn', '-map_metadata', '-1',
        '-ac', '1', '-ar', String(DECODE_RATE), '-c:a', 'pcm_s16le', target,
      ],
      { windowsHide: true, timeout: FFMPEG_TIMEOUT_MS },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const tail = String(stderr || err.message).trim().split(/\r?\n/).slice(-1)[0] ?? '';
        reject(new Error((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'ffmpeg 不可用' : `ffmpeg 转换失败：${tail}`));
      },
    );
  });
}

/** 从文件准备语音条；WAV 直接整理，其他格式先解码。准备不出来返回 null。 */
export async function prepareVoiceBarFile(
  sourcePath: string,
  opts: { ffmpeg?: string; tmpDir: string; maxBytes?: number },
): Promise<VoiceBarPart[] | null> {
  if (!existsSync(sourcePath)) return null;
  let bytes: Buffer;
  try {
    bytes = readFileSync(sourcePath);
  } catch {
    return null;
  }
  if (!bytes.length) return null;
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WAVE') {
    const built = buildVoiceBarParts(bytes, opts.maxBytes);
    if (built) return built;
    // 少见编码（24-bit 等）纯 TS 读不了：交给 ffmpeg 解码后再整理。
    if (!opts.ffmpeg) return null;
  } else if (extname(sourcePath).toLowerCase() === '.wav') {
    return null;
  }
  if (!opts.ffmpeg) return null;
  const target = join(opts.tmpDir, `voicebar-${randomUUID()}.wav`);
  try {
    mkdirSync(opts.tmpDir, { recursive: true });
    await decodeToWav(opts.ffmpeg, sourcePath, target);
    if (!existsSync(target)) return null;
    return buildVoiceBarParts(readFileSync(target), opts.maxBytes);
  } catch {
    return null;
  } finally {
    rmSync(target, { force: true });
  }
}
