/**
 * 本机播放用的 WAV 头解析：只认标准 PCM16，mp3 / float 由调用方明确拒播。
 * 解析时连数据区长度一起取出来，播放时按 `dataStart + dataSize` 顺序读，不整首进内存。
 *
 * `readWavMono` 额外支持体检用的 PCM16 与 32 位浮点分轨（stems 是 FLOAT）。
 */

export interface WavInfo {
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** `data` chunk 之后第一个字节在 buf 里的偏移。 */
  dataStart: number;
  /** `data` chunk 的字节数。 */
  dataSize: number;
  /** 按块长与采样率换算的秒数。 */
  durationSec: number;
}

/** 读 wav 头；不是 RIFF/WAVE 或找不到 fmt/data 时回 `null`。 */
export function parseWav(buf: Buffer): WavInfo | null {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let at = 12;
  let audioFormat = 0;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  while (at + 8 <= buf.length) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 24 <= buf.length) {
      audioFormat = buf.readUInt16LE(at + 8);
      channels = buf.readUInt16LE(at + 10);
      sampleRate = buf.readUInt32LE(at + 12);
      bitsPerSample = buf.readUInt16LE(at + 22);
    }
    if (id === 'data') {
      if (sampleRate <= 0 || channels <= 0) return null;
      const dataStart = at + 8;
      const dataSize = size;
      const bytesPerFrame = channels * Math.max(1, Math.round(bitsPerSample / 8));
      return {
        audioFormat,
        sampleRate,
        channels,
        bitsPerSample,
        dataStart,
        dataSize,
        durationSec: bytesPerFrame > 0 ? dataSize / bytesPerFrame / sampleRate : 0,
      };
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

export interface WavSamples {
  sampleRate: number;
  /** 多声道按算术平均混成单声道。 */
  samples: Float32Array;
}

/**
 * 读 PCM16 或 32 位浮点 WAV 成单声道 float；其他格式返回 null。
 * 只给体检统计用，不做重采样。
 */
export function readWavMono(buf: Buffer): WavSamples | null {
  const info = parseWav(buf);
  if (!info || info.channels <= 0) return null;
  const bytes = Math.max(1, Math.round(info.bitsPerSample / 8));
  const frameBytes = bytes * info.channels;
  if (frameBytes <= 0) return null;
  const frames = Math.floor(Math.min(info.dataSize, buf.length - info.dataStart) / frameBytes);
  if (frames <= 0) return null;
  const out = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    const base = info.dataStart + frame * frameBytes;
    for (let channel = 0; channel < info.channels; channel += 1) {
      const at = base + channel * bytes;
      if (info.audioFormat === 3 && info.bitsPerSample === 32) {
        sum += buf.readFloatLE(at);
      } else if (info.audioFormat === 1 && info.bitsPerSample === 16) {
        sum += buf.readInt16LE(at) / 32768;
      } else {
        return null;
      }
    }
    out[frame] = sum / info.channels;
  }
  return { sampleRate: info.sampleRate, samples: out };
}

/**
 * 按时间裁一段 WAV（保留原 fmt chunk）。试听只回选区，别把整首塞进 IPC。
 * 不是可解析的 WAV、或区间为空时原样返回；区间会自动夹到文件范围内。
 */
export function sliceWav(buf: Buffer, startSec: number, endSec: number): Buffer {
  const info = parseWav(buf);
  if (!info) return buf;
  const bytesPerSample = Math.max(1, Math.round(info.bitsPerSample / 8));
  const frameBytes = bytesPerSample * info.channels;
  if (frameBytes <= 0 || info.sampleRate <= 0) return buf;
  const totalBytes = Math.min(info.dataSize, Math.max(0, buf.length - info.dataStart));
  const totalFrames = Math.floor(totalBytes / frameBytes);
  if (totalFrames <= 0) return buf;
  const clampFrame = (sec: number): number => {
    const value = Number.isFinite(sec) ? sec : 0;
    const frame = Math.round(value * info.sampleRate);
    return Math.min(totalFrames, Math.max(0, frame));
  };
  const startFrame = clampFrame(startSec);
  const endFrame = clampFrame(endSec);
  if (endFrame <= startFrame) return buf;
  const dataSize = (endFrame - startFrame) * frameBytes;
  // 头部到 data 之前原样保留；riff/data 两处长度按裁后的字节数改写。
  const header = Buffer.from(buf.subarray(0, info.dataStart));
  header.writeUInt32LE(header.length - 8 + dataSize, 4);
  header.writeUInt32LE(dataSize, info.dataStart - 4);
  return Buffer.concat([header, buf.subarray(info.dataStart + startFrame * frameBytes, info.dataStart + endFrame * frameBytes)]);
}

/** 秒数 → `m:ss`；满一小时显示 `h:mm:ss`。 */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, '0');
  return hh > 0 ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}
