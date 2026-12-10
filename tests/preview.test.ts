import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatAxisTime, paginate, segmentWindow, waveAxisTicks } from '../src/webui/preview.ts';
import { parseWav, sliceWav } from '../src/wav.ts';

/** 造一段 16-bit 单声道 PCM WAV，每秒一个样本值便于核对切片位置。 */
function pcm16Wav(seconds: number, sampleRate = 1000): Buffer {
  const frames = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) data.writeInt16LE(i & 0x7fff, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('段落试听的窗口', () => {
  it('默认前后各留 0.3 秒上下文', () => {
    expect(segmentWindow(20, 40, 120)).toEqual({ from: 19.7, to: 40.3 });
  });

  it('开头不越界，末尾夹到整首时长', () => {
    expect(segmentWindow(0, 20, 120)).toEqual({ from: 0, to: 20.3 });
    expect(segmentWindow(100, 120, 120)).toEqual({ from: 99.7, to: 120 });
  });

  it('时长未知时只用段落边界推窗口', () => {
    expect(segmentWindow(5, 10, 0)).toEqual({ from: 4.7, to: 10.3 });
  });

  it('比整首还长的段落不产生负窗口', () => {
    const w = segmentWindow(30, 400, 120);
    expect(w.from).toBe(29.7);
    expect(w.to).toBe(120);
  });
});

describe('波形时间轴刻度', () => {
  it('m:ss.s 两位秒、四舍五入到 0.1 秒', () => {
    expect(formatAxisTime(0)).toBe('0:00.0');
    expect(formatAxisTime(59.96)).toBe('1:00.0');
    expect(formatAxisTime(61.24)).toBe('1:01.2');
    expect(formatAxisTime(3599.9)).toBe('59:59.9');
  });

  it('默认起点 / 中点 / 终点，并与视窗范围对齐', () => {
    expect(waveAxisTicks(0, 120).map((t) => t.label)).toEqual(['0:00.0', '1:00.0', '2:00.0']);
    expect(waveAxisTicks(30, 90).map((t) => t.label)).toEqual(['0:30.0', '1:00.0', '1:30.0']);
    const ticks = waveAxisTicks(30, 90);
    expect(ticks.map((t) => t.ratio)).toEqual([0, 0.5, 1]);
    expect(ticks.map((t) => t.seconds)).toEqual([30, 60, 90]);
  });

  it('非法/空视窗退化成 1 秒窗口，且至少 3 个刻度', () => {
    expect(waveAxisTicks(Number.NaN, 10).map((t) => t.seconds)).toEqual([0, 5, 10]);
    expect(waveAxisTicks(10, 5).map((t) => t.seconds)).toEqual([10, 10.5, 11]);
    expect(waveAxisTicks(0, 60, 1)).toHaveLength(3);
  });
});

describe('列表分页', () => {
  it('0 项仍是 1 页、空列表', () => {
    expect(paginate([], 0, 12)).toEqual({ page: 0, pages: 1, items: [] });
    expect(paginate([], 5, 12).page).toBe(0);
  });

  it('12 项 1 页，13 项 2 页，边界项落在下一页', () => {
    const twelve = Array.from({ length: 12 }, (_, i) => i);
    expect(paginate(twelve, 0, 12)).toEqual({ page: 0, pages: 1, items: twelve });
    const thirteen = Array.from({ length: 13 }, (_, i) => i);
    expect(paginate(thirteen, 0, 12)).toEqual({ page: 0, pages: 2, items: thirteen.slice(0, 12) });
    expect(paginate(thirteen, 1, 12)).toEqual({ page: 1, pages: 2, items: [12] });
  });

  it('多层列表页码越界自动夹到首/尾页', () => {
    const many = Array.from({ length: 40 }, (_, i) => i);
    expect(paginate(many, 2, 12).items).toEqual([24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35]);
    expect(paginate(many, 99, 12)).toMatchObject({ page: 3, pages: 4, items: [36, 37, 38, 39] });
    expect(paginate(many, -1, 12).page).toBe(0);
  });
});

describe('试听片段切片', () => {
  it('只保留选区，修正 RIFF/data 长度', () => {
    const source = pcm16Wav(2);
    const sliced = sliceWav(source, 0.25, 1.25);
    const info = parseWav(sliced)!;
    expect(info.durationSec).toBe(1);
    expect(info.dataSize).toBe(2000);
    expect(sliced.readUInt32LE(4)).toBe(sliced.length - 8);
    // 起点 0.25 秒 = 第 250 帧，PCM16 每帧 2 字节。
    expect(sliced.readInt16LE(info.dataStart)).toBe(250);
    expect(sliced.readInt16LE(info.dataStart + 1998)).toBe(1249);
  });

  it('区间越界自动夹到文件范围，空区间原样返回', () => {
    const source = pcm16Wav(1);
    const tail = sliceWav(source, 0.8, 9);
    expect(parseWav(tail)!.durationSec).toBeCloseTo(0.2, 6);
    expect(sliceWav(source, 1.5, 2)).toBe(source);
    expect(sliceWav(Buffer.from('not wav'), 0, 1).toString()).toBe('not wav');
  });
});

describe('试听链路', () => {
  it('面板用 invokeBinary 取音频，不再按 JSON 解析 preview', () => {
    const client = readFileSync(fileURLToPath(new URL('../src/webui/client.ts', import.meta.url)), 'utf8');
    expect(client).toContain("ctx.invokeBinary('refinePreview'");
    expect(client).not.toContain("ctx.invoke<JobResult>('refinePreview'");
    expect(client).toContain('startSec: from');
    expect(client).toContain('endSec: to');
    expect(client).toContain('playWindow(0, span)');
  });
});

