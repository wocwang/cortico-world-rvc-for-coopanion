import { describe, expect, it } from 'vitest';
import {
  PITCH_CENTS_THRESHOLD, analyzePitch, clampTransposeCents, composeF0, detectNotes, paintF0,
  parseF0Csv, restoreF0Range, semitoneCents, semitonesToCents, snapTransposeCents, transposeF0,
} from '../src/pitch.ts';
import type { F0Frame } from '../src/pitch.ts';

const RATE = 100;

function hz(midi: number, cents = 0): number {
  return 440 * 2 ** ((midi - 69) / 12) * 2 ** (cents / 1200);
}

function frames(count: number, midi: number, cents = 0, from = 0): F0Frame[] {
  return Array.from({ length: count }, (_, index) => ({
    t: Number((from + index / RATE).toFixed(3)),
    f0: hz(midi, cents),
  }));
}

describe('semitoneCents', () => {
  it('音高正好在十二平均律上时偏差为 0，偏高 40 音分就是 40', () => {
    expect(semitoneCents(440)).toBeCloseTo(0, 6);
    expect(semitoneCents(440 * 2 ** (40 / 1200))).toBeCloseTo(40, 6);
    expect(semitoneCents(440 * 2 ** (-40 / 1200))).toBeCloseTo(-40, 6);
  });

  it('无音高帧返回 0，不抛错', () => {
    expect(semitoneCents(0)).toBe(0);
    expect(semitoneCents(Number.NaN)).toBe(0);
  });
});

describe('parseF0Csv', () => {
  it('跳过表头与坏行，保留有限数值', () => {
    const rows = parseF0Csv('time,f0\n0.00,0\n0.01,440.5\nbad\n0.03,NaN\n');
    expect(rows).toEqual([{ t: 0, f0: 0 }, { t: 0.01, f0: 440.5 }]);
  });
});

describe('analyzePitch', () => {
  it('整段标准音高：没有跑调区间', () => {
    const result = analyzePitch(frames(200, 69), RATE);
    expect(result.regionCount).toBe(0);
    expect(result.inTuneRatio).toBe(1);
    expect(result.voicedRatio).toBe(1);
    expect(result.tuningOffsetCents).toBe(0);
  });

  it('中间 1 秒偏高 45 音分：定位到该区间且不被两端带偏', () => {
    const input = [...frames(100, 69), ...frames(100, 69, 45, 1), ...frames(100, 69, 0, 2)];
    const result = analyzePitch(input, RATE);
    expect(result.regionCount).toBe(1);
    const [region] = result.regions;
    expect(region.start).toBeGreaterThanOrEqual(1);
    expect(region.start).toBeLessThan(1.15);
    expect(region.end).toBeGreaterThan(1.85);
    expect(region.end).toBeLessThanOrEqual(2);
    expect(region.meanCents).toBeCloseTo(45, 0);
    expect(result.tuningOffsetCents).toBeCloseTo(0, 0);
  });

  it('整首录低了 40 音分：先扣调音偏移，不判成整首跑调', () => {
    const result = analyzePitch(frames(300, 69, -40), RATE);
    expect(result.regionCount).toBe(0);
    expect(result.inTuneRatio).toBe(1);
    expect(result.tuningOffsetCents).toBeCloseTo(-40, 1);
  });

  it('50 ms 的瞬时偏高不报：低于 80 ms 最短区间', () => {
    const input = [
      ...frames(100, 69),
      ...Array.from({ length: 5 }, (_, index) => ({ t: (100 + index) / RATE, f0: hz(69, 60) })),
      ...frames(100, 69, 0, 1.05),
    ];
    expect(analyzePitch(input, RATE).regionCount).toBe(0);
  });

  it('颤音 ±30 音分被 90 ms 中值滤波压掉，不报跑调', () => {
    const input = Array.from({ length: 400 }, (_, index) => ({
      t: index / RATE,
      f0: hz(69, 30 * Math.sin(2 * Math.PI * 6 * index / RATE)),
    }));
    const result = analyzePitch(input, RATE);
    expect(result.regionCount).toBe(0);
    expect(result.inTuneRatio).toBe(1);
  });

  it('无音高帧不计入分母，也不产生区间', () => {
    const input = Array.from({ length: 200 }, (_, index) => ({
      t: index / RATE,
      f0: index < 100 || index >= 150 ? 0 : hz(69, 50),
    }));
    const result = analyzePitch(input, RATE);
    expect(result.voicedRatio).toBeCloseTo(0.25, 2);
    expect(result.regionCount).toBe(0);
  });

  it('阈值常量与区间下限对外可见，面板展示的不是魔法数字', () => {
    const result = analyzePitch(frames(100, 69), RATE);
    expect(result.thresholds.cents).toBe(PITCH_CENTS_THRESHOLD);
    expect(result.thresholds.minRegionFrames).toBe(8);
    expect(result.thresholds.medianFrames).toBe(9);
  });

  it('曲线按桶降采样，热力条取桶内最差偏差', () => {
    const input = [...frames(100, 69), ...frames(50, 69, 50, 1)];
    const result = analyzePitch(input, RATE, 10);
    expect(result.curve.times.length).toBeLessThanOrEqual(11);
    expect(result.curve.cents.some((value) => value !== null && Math.abs(value) >= PITCH_CENTS_THRESHOLD)).toBe(true);
  });
});

describe('detectNotes', () => {
  const values = (count: number, midi: number, cents = 0): number[] =>
    Array.from({ length: count }, () => hz(midi, cents));

  it('连续平稳的帧切成一个音符，清音处断开', () => {
    const notes = detectNotes([...values(10, 69), 0, 0, ...values(8, 71)]);
    expect(notes).toHaveLength(2);
    expect(notes[0]).toMatchObject({ startFrame: 0, endFrame: 10, frames: 10, targetMidi: 69 });
    expect(notes[1]).toMatchObject({ startFrame: 12, endFrame: 20, frames: 8, targetMidi: 71 });
  });

  it('少于 4 帧的碎片不算音符', () => {
    expect(detectNotes([...values(3, 69), 0, ...values(4, 69)])).toHaveLength(1);
  });

  it('相邻帧差到 0.8 半音就断开，颤音不会拆散音符', () => {
    expect(detectNotes([...values(5, 69), ...values(5, 70)])).toHaveLength(2);
    const vibrato = Array.from({ length: 60 }, (_, index) => hz(69, 30 * Math.sin(2 * Math.PI * 6 * index / RATE)));
    expect(detectNotes(vibrato)).toHaveLength(1);
  });
});

describe('composeF0', () => {
  it('center=1、flatten=0 时音符内全部贴到最近半音', () => {
    const input = Array.from({ length: 10 }, (_, index) => hz(69, index % 2 ? 20 : -20));
    const output = composeF0(input, detectNotes(input), { center: 1, flatten: 0 });
    for (const value of output) expect(value).toBeCloseTo(hz(69), 3);
  });

  it('flatten=0 与 flatten=1 保留的起伏不同', () => {
    const input = [...Array.from({ length: 5 }, () => hz(69, -30)), ...Array.from({ length: 5 }, () => hz(69, 30))];
    const notes = detectNotes(input);
    expect(notes).toHaveLength(1);
    const flat = composeF0(input, notes, { center: 1, flatten: 0 });
    const shape = composeF0(input, notes, { center: 1, flatten: 1 });
    const spread = (list: number[]): number => Math.max(...list) - Math.min(...list);
    expect(spread(flat)).toBeLessThan(1);
    expect(spread(shape)).toBeGreaterThan(spread(flat));
  });

  it('center 是量化强度：0.5 把 40 音分拉回一半', () => {
    const input = Array.from({ length: 8 }, () => hz(69, 40));
    const output = composeF0(input, detectNotes(input), { center: 0.5, flatten: 0 });
    expect(semitoneCents(output[0])).toBeCloseTo(20, 0);
  });

  it('center=0 时原样返回（默认 0 即不做量化）', () => {
    const input = Array.from({ length: 8 }, (_, index) => hz(69, index % 2 ? 35 : -25));
    const notes = detectNotes(input);
    expect(notes).toHaveLength(1);
    expect(composeF0(input, notes)).toEqual(input);
    expect(composeF0(input, notes, { center: 0, flatten: 1 })).toEqual(input);
  });

  it('只改选中帧范围，选区外原样', () => {
    const input = Array.from({ length: 20 }, () => hz(69, 40));
    const output = composeF0(input, detectNotes(input), { center: 1, flatten: 0, fromFrame: 10, toFrame: 20 });
    expect(semitoneCents(output[9])).toBeCloseTo(40, 1);
    expect(semitoneCents(output[10])).toBeCloseTo(0, 3);
  });
});

describe('transposeF0', () => {
  it('整段升 N 个半音（音分单位），清音帧不动', () => {
    const output = transposeF0([hz(69), 0, hz(69)], 200);
    expect(output[0]).toBeCloseTo(hz(71), 3);
    expect(output[1]).toBe(0);
    expect(output[2]).toBeCloseTo(hz(71), 3);
  });

  it('只移选中段，范围外保持原音高', () => {
    const output = transposeF0([hz(69), hz(69), hz(69)], 200, 0, 2);
    expect(output[0]).toBeCloseTo(hz(71), 3);
    expect(output[1]).toBeCloseTo(hz(71), 3);
    expect(output[2]).toBeCloseTo(hz(69), 6);
  });

  it('100 音分等于一个半音', () => {
    expect(transposeF0([hz(69)], 100)[0]).toBeCloseTo(hz(70), 3);
  });

  it('50 音分不会被先换算成半音而丢掉精度', () => {
    const output = transposeF0([hz(69)], 50)[0];
    expect(output).toBeCloseTo(hz(69, 50), 3);
    expect(output).not.toBeCloseTo(hz(69), 3);
    expect(output).not.toBeCloseTo(hz(70), 3);
  });

  it('±1200 端点精确：正好升 / 降一个八度', () => {
    expect(transposeF0([440], 1200)[0]).toBe(880);
    expect(transposeF0([440], -1200)[0]).toBe(220);
    expect(transposeF0([hz(69)], 1200)[0]).toBeCloseTo(hz(81), 3);
    expect(transposeF0([hz(69)], -1200)[0]).toBeCloseTo(hz(57), 3);
  });
});

describe('移调音分换算与旧半音值迁移', () => {
  it('旧版 +2 半音迁移成 +200 音分后仍在范围内，往返不被夹', () => {
    expect(semitonesToCents(2)).toBe(200);
    expect(clampTransposeCents(semitonesToCents(2))).toBe(200);
    expect(clampTransposeCents(semitonesToCents(-12))).toBe(-1200);
  });

  it('新滑杆把音分收敛到 ±1200 并取整', () => {
    expect(clampTransposeCents(200)).toBe(200);
    expect(clampTransposeCents(1201)).toBe(1200);
    expect(clampTransposeCents(-1201)).toBe(-1200);
    expect(clampTransposeCents(12.4)).toBe(12);
    expect(clampTransposeCents(Number.NaN)).toBe(0);
  });

  it('数字输入保留 1 音分精度，不被滑杆粗步进吃掉', () => {
    expect(clampTransposeCents(1)).toBe(1);
    expect(clampTransposeCents(-1)).toBe(-1);
    expect(clampTransposeCents(201)).toBe(201);
    expect(clampTransposeCents(-1199)).toBe(-1199);
  });

  it('拖动时中点附近吸附到 0，离开后保留 1 音分精度', () => {
    expect(snapTransposeCents(10)).toBe(0);
    expect(snapTransposeCents(-10)).toBe(0);
    expect(snapTransposeCents(2)).toBe(0);
    expect(snapTransposeCents(11)).toBe(11);
    expect(snapTransposeCents(-20)).toBe(-20);
  });
});

describe('paintF0', () => {
  it('把指定帧画到目标频率，hz≤0 画成清音', () => {
    const output = paintF0([hz(69), hz(69), hz(69)], 1, 3, hz(72));
    expect(output[0]).toBeCloseTo(hz(69), 3);
    expect(output[1]).toBeCloseTo(hz(72), 3);
    expect(output[2]).toBeCloseTo(hz(72), 3);
    expect(paintF0([hz(69)], 0, 1, 0)[0]).toBe(0);
  });
});

describe('restoreF0Range', () => {
  const base = [hz(69), hz(69, 20), 0, hz(71), hz(71, -15), 0, hz(72)];

  it('选区内写回原始检测值，选区外保留编辑', () => {
    const edited = base.map((value) => (value > 0 ? value * 1.12 : 0));
    const result = restoreF0Range(edited, base, 3, 5);
    expect(result.restored).toBe(2);
    expect(result.f0[3]).toBe(base[3]);
    expect(result.f0[4]).toBe(base[4]);
    expect(result.f0[0]).toBe(edited[0]);
    expect(result.f0[6]).toBe(edited[6]);
  });

  it('原始清音帧不动，也不把当前音高写成 0 Hz', () => {
    // 用户在原本清音的第 2、5 帧上画了线；还原时不能把它们抹平成 0。
    const edited = base.slice();
    edited[2] = hz(64);
    edited[5] = hz(65);
    const result = restoreF0Range(edited, base, 0, base.length);
    expect(result.f0[2]).toBe(hz(64));
    expect(result.f0[5]).toBe(hz(65));
    expect(result.f0[0]).toBe(base[0]);
  });

  it('选区切在音符中间时只还原落在区间内的帧', () => {
    // 第 3–4 帧同属一个音符，选区只框住第 4 帧。
    const edited = base.map((value) => (value > 0 ? value * 1.2 : 0));
    const result = restoreF0Range(edited, base, 4, 5);
    expect(result.restored).toBe(1);
    expect(result.f0[4]).toBe(base[4]);
    expect(result.f0[3]).toBe(edited[3]);
  });

  it('帧本来就没改过时 restored=0，由面板提示「没有改动」', () => {
    const result = restoreF0Range(base.slice(), base, 0, base.length);
    expect(result.restored).toBe(0);
    expect(result.unchanged).toBe(5);
    expect(result.f0).toEqual(base);
  });

  it('越界选区被夹在曲线长度内，不抛错', () => {
    const edited = base.map((value) => (value > 0 ? value * 1.2 : 0));
    const result = restoreF0Range(edited, base, -10, 999);
    expect(result.f0).toEqual(base);
  });
});
