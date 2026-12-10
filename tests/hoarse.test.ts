import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HOARSE_DEFAULT, HOARSE_FROM, HOARSE_LEN, backingShift, chooseKey, readHoarseTable, tableFromCounts, writeHoarseTable,
} from '../src/hoarse.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'rvc-hoarse-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('backingShift', () => {
  it('只移最近方向，差整八度仍旧算同一个调', () => {
    expect(backingShift(0)).toBe(0);
    expect(backingShift(3)).toBe(3);
    expect(backingShift(6)).toBe(-6);
    expect(backingShift(7)).toBe(-5);
    expect(backingShift(17)).toBe(5);
    expect(backingShift(19)).toBe(-5);
    expect(backingShift(-3)).toBe(-3);
    expect(backingShift(-7)).toBe(5);
  });
});

describe('chooseKey', () => {
  it('选沙哑度最低的移调', () => {
    const table = new Array<number>(HOARSE_LEN).fill(1);
    table[20] = 0;
    // MIDI 60 + 2 正好落在第 20 格。
    const choice = chooseKey([261.63], table);
    expect(choice.key).toBe(2);
    expect(choice.score).toBe(0);
  });

  it('一样好时选离原调最近的', () => {
    const table = new Array<number>(HOARSE_LEN).fill(1);
    table[20] = 0;
    table[24] = 0;
    // +2 与 +6 同分，+2 更近。
    expect(chooseKey([261.63], table).key).toBe(2);
  });

  it('正负一样近时按 dsh 的顺序取负数', () => {
    const table = new Array<number>(HOARSE_LEN).fill(1);
    table[16] = 0; // key = -2
    table[20] = 0; // key = +2
    expect(chooseKey([261.63], table).key).toBe(-2);
  });

  it('没有可测音高时回到原调', () => {
    const choice = chooseKey([0, Number.NaN, -1]);
    expect(choice.key).toBe(0);
    expect(choice.score).toBeNull();
  });

  it('内置表长度与起点符合 dsh', () => {
    expect(HOARSE_DEFAULT).toHaveLength(HOARSE_LEN);
    expect(HOARSE_FROM).toBe(42);
  });
});

describe('tableFromCounts', () => {
  it('算占比并补样本不足的格', () => {
    const counts = new Array<number>(HOARSE_LEN).fill(100);
    const hoarse = new Array<number>(HOARSE_LEN).fill(10);
    counts[7] = 2;
    hoarse[7] = 2;
    const { table, samples } = tableFromCounts(counts, hoarse, 20);
    expect(table[7]).toBeCloseTo(0.1, 3);
    expect(samples[7]).toBe(100);
    expect(table[8]).toBeCloseTo(0.1, 3);
  });
});

describe('沙哑度表缓存', () => {
  it('写入后能读回，音色权重变了就失效', () => {
    const data = tempDir();
    const voices = join(data, 'voices');
    mkdirSync(voices, { recursive: true });
    const voiceFile = join(voices, 'demo.pth');
    writeFileSync(voiceFile, 'demo');
    const table = new Array<number>(HOARSE_LEN).fill(0.25);
    writeHoarseTable(data, 'demo', voices, table, { samples: new Array(HOARSE_LEN).fill(50) });
    const cached = readHoarseTable(data, 'demo', voices);
    expect(cached.source).toBe('cache');
    expect(cached.table[0]).toBeCloseTo(0.25, 3);

    utimesSync(voiceFile, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    const stale = readHoarseTable(data, 'demo', voices);
    expect(stale.source).toBe('default');
    expect(stale.table).toEqual([...HOARSE_DEFAULT]);
  });
});
