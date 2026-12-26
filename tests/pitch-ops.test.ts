import { describe, expect, it } from 'vitest';
import {
  HISTORY_LIMIT, PITCH_FPS, autoNotes, compose, createHistory, drawOpFromFrames, hzOfMidi, marksOf,
  midiOfHz, normalizeOps, notesOf, opsDirty, parseOpsFile, pushOps, redoOps, serializeOpsFile, undoOps,
  type EditOp,
} from '../src/pitch-ops.ts';

const repeat = (value: number, count: number): number[] => new Array<number>(count).fill(value);

describe('音高 ops：compose 叠加', () => {
  it('shift 只改区间内有声帧、不修改传入数组', () => {
    const raw = [...repeat(440, 10), ...repeat(0, 5), ...repeat(220, 10)];
    const snapshot = raw.slice();
    const f = compose(raw, raw, [{ a: 0, b: 7, kind: 'shift', semitones: 2 }]);
    expect(raw).toEqual(snapshot);
    const up = 440 * 2 ** (2 / 12);
    expect(f[0]).toBeCloseTo(up, 2);
    expect(f[4]).toBeCloseTo(up, 2);
    expect(f[5]).toBeCloseTo(up, 2);
    expect(f[6]).toBeCloseTo(up, 2);
    expect(f[7]).toBe(440);
    expect(f[10]).toBe(0);
    expect(f[15]).toBe(220);
  });

  it('source 写回 raw 或 plan；draw 只改原本有音的帧且 hz=0 的帧保持原样', () => {
    const raw = [...repeat(440, 6), ...repeat(0, 2), ...repeat(220, 6)];
    const plan = raw.map((value) => (value > 0 ? value * 1.5 : 0));
    const base = compose(raw, plan, []);
    expect(base[0]).toBeCloseTo(660, 3);
    expect(base[8]).toBeCloseTo(330, 3);

    const restoredRaw = compose(raw, plan, [{ a: 0, b: 6, kind: 'source', source: 'raw' }]);
    expect(restoredRaw[0]).toBe(440);
    expect(restoredRaw[1]).toBe(440);
    expect(restoredRaw[8]).toBeCloseTo(330, 3);

    const restoredPlan = compose(raw, raw, [
      { a: 0, b: 6, kind: 'shift', semitones: 12 },
      { a: 0, b: 6, kind: 'source', source: 'plan' },
    ]);
    expect(restoredPlan[0]).toBe(440);

    const drawn = compose(raw, raw, [{ a: 0, b: 14, kind: 'draw', hz: [...repeat(523.25, 6), 100, 100, ...repeat(0, 6)] }]);
    expect(drawn[0]).toBe(523.25);
    expect(drawn[5]).toBe(523.25);
    // 清音帧（第 6、7 帧）不会被画笔硬塞音高
    expect(drawn[6]).toBe(0);
    expect(drawn[7]).toBe(0);
    // hz=0 的帧保持原值
    expect(drawn[8]).toBe(220);
  });

  it('snap 把每个音挪到最近半音；tune 按 center / flatten 校正并可预览', () => {
    const sharpA = 450; // 比 A4 (440) 高约 39 音分
    const raw = repeat(sharpA, 20);
    const snapped = compose(raw, raw, [{ a: 0, b: 20, kind: 'snap' }]);
    expect(snapped.every((hz) => hz === 440)).toBe(true);

    const noteMidi = midiOfHz(sharpA);
    const half = compose(raw, raw, [{ a: 0, b: 20, kind: 'tune', center: 0.5, flatten: 0 }]);
    const expected = hzOfMidi(noteMidi + (69 - noteMidi) * 0.5);
    expect(half[0]).toBeCloseTo(expected, 2);

    // flatten=1：音内起伏全压到中位音高（center=0 时不动中心）
    const wobbly = new Array<number>(24);
    for (let i = 0; i < wobbly.length; i += 1) wobbly[i] = i % 2 ? 452 : 440;
    const flattened = compose(wobbly, wobbly, [{ a: 0, b: 24, kind: 'tune', center: 0, flatten: 1 }]);
    expect(flattened.every((hz) => Math.abs(hz - flattened[0]!) < 1e-6)).toBe(true);

    // 只作用于区间，区间外保持原样
    const partial = compose(repeat(450, 40), repeat(450, 40), [{ a: 0, b: 20, kind: 'snap' }]);
    expect(partial[19]).toBe(440);
    expect(partial[20]).toBe(450);
  });

  it('cut / join 不改音高但改变音符切分；snap/tune 按剪并后的音符处理', () => {
    const raw = repeat(440, 30);
    const cutOp: EditOp = { a: 10, b: 11, kind: 'cut' };
    expect(compose(raw, raw, [cutOp])).toEqual(raw);
    const cutNotes = notesOf(raw, marksOf([cutOp]));
    expect(cutNotes.map((note) => [note.a, note.b])).toEqual([[0, 10], [10, 30]]);

    const two = [...repeat(440, 20), ...repeat(494, 20)];
    expect(autoNotes(two).length).toBe(2);
    const joinOp: EditOp = { a: 5, b: 35, kind: 'join' };
    const joined = notesOf(two, marksOf([joinOp]));
    expect(joined.length).toBe(1);
    expect([joined[0]!.a, joined[0]!.b]).toEqual([0, 40]);
    expect(joinOp.a).toBe(5);

    // 剪刀太靠边（不足 2 帧）不切
    expect(notesOf(raw, marksOf([{ a: 1, b: 2, kind: 'cut' }])).length).toBe(1);
    // 合并只碰到一个音符时不变
    expect(notesOf(two, marksOf([{ a: 20, b: 30, kind: 'join' }])).length).toBe(2);
  });

  it('剪并标记会被后续 snap 用在音符切分上', () => {
    // 12 帧 430 Hz（MIDI 68.58 → 单独对准为 69）+ 8 帧 380 Hz（MIDI 66.49 → 单独对准为 66）
    const raw = [...repeat(430, 12), ...repeat(380, 8)];
    expect(autoNotes(raw).length).toBe(2);
    const alone = compose(raw, raw, [{ a: 0, b: 20, kind: 'snap' }]);
    expect(alone[15]).toBeCloseTo(hzOfMidi(Math.round(midiOfHz(380))), 2);

    // join 后中位音高取自 12 帧那一段（68.58），round → 69；第二段相对中心的下行被保留
    const joinOp: EditOp = { a: 0, b: 20, kind: 'join' };
    const mergedMidi = notesOf(raw, marksOf([joinOp]))[0]!.midi;
    expect(mergedMidi).toBeCloseTo(midiOfHz(430), 2);
    const after = compose(raw, raw, [joinOp, { a: 0, b: 20, kind: 'snap' }]);
    const expectedB = hzOfMidi(Math.round(mergedMidi) + midiOfHz(380) - mergedMidi);
    expect(after[15]).toBeCloseTo(expectedB, 1);
    expect(after[0]).toBeCloseTo(hzOfMidi(Math.round(mergedMidi)), 1);
  });
});

describe('画笔笔迹与 ops 文件', () => {
  it('drawOpFromFrames：3 帧滑动平均、0.1 Hz 取整、跳过无笔迹帧', () => {
    expect(drawOpFromFrames(new Map())).toBeNull();
    const op = drawOpFromFrames(new Map([[10, 440], [11, 480], [12, 440]]));
    expect(op).toEqual({ a: 10, b: 13, kind: 'draw', hz: [460, 453.3, 460] });
    const sparse = drawOpFromFrames(new Map([[5, 330], [8, 660], [9, 0]]));
    expect(sparse).toEqual({ a: 5, b: 10, kind: 'draw', hz: [330, 0, 0, 660, 0] });
    expect(PITCH_FPS).toBe(100);
  });

  it('normalizeOps 兼容纯数组与 {ops}，丢弃坏条目、收敛数值', () => {
    const raw = [
      { a: 2.4, b: 8.6, kind: 'shift', semitones: 2 },
      { a: 0, b: 4, kind: 'shift', semitones: 99 },
      { a: 0, b: 4, kind: 'shift', semitones: 0 },
      { a: 0, b: 4, kind: 'unknown' },
      { a: 0, kind: 'shift', semitones: 1 },
      { a: 0, b: 4, kind: 'source', source: 'raw' },
      { a: 0, b: 4, kind: 'source', source: 'nope' },
      { a: 0, b: 3, kind: 'draw', hz: [440, 0, 450] },
      { a: 0, b: 4, kind: 'draw', hz: [440, 0, 450] },
      { a: 0, b: 4, kind: 'snap' },
      { a: 0, b: 4, kind: 'tune', center: 2, flatten: -1 },
      { a: 5, b: 5, kind: 'cut' },
      { a: 0, b: 0, kind: 'join' },
    ];
    const ops = normalizeOps(raw);
    expect(ops).toEqual([
      { a: 2, b: 9, kind: 'shift', semitones: 2 },
      { a: 0, b: 4, kind: 'shift', semitones: 48 },
      { a: 0, b: 4, kind: 'source', source: 'raw' },
      { a: 0, b: 3, kind: 'draw', hz: [440, 0, 450] },
      { a: 0, b: 4, kind: 'snap' },
      { a: 0, b: 4, kind: 'tune', center: 1, flatten: 0 },
      { a: 5, b: 6, kind: 'cut' },
    ]);
    expect(normalizeOps({ version: 1, ops: [{ a: 0, b: 2, kind: 'snap' }] })).toEqual([{ a: 0, b: 2, kind: 'snap' }]);
    expect(normalizeOps({ nope: true })).toEqual([]);
    expect(normalizeOps(null)).toEqual([]);
  });

  it('ops 文件序列化往返；坏 JSON 解析成空列表', () => {
    const ops: EditOp[] = [
      { a: 0, b: 10, kind: 'shift', semitones: -1 },
      { a: 10, b: 11, kind: 'cut' },
      { a: 0, b: 10, kind: 'draw', hz: repeat(440, 10) },
    ];
    expect(parseOpsFile(serializeOpsFile(ops))).toEqual(ops);
    expect(parseOpsFile('{ not json')).toEqual([]);
    expect(serializeOpsFile(ops)).toContain('"version":1');
  });
});

describe('撤销 / 重做栈（20 步）与 dirty', () => {
  it('提交压栈、撤销重做互逆，超出 20 步丢最早的，提交后清空重做栈', () => {
    let history = createHistory([]);
    expect(undoOps(history)).toBe(history);
    expect(redoOps(history)).toBe(history);
    expect(opsDirty([], history.present)).toBe(false);

    const stepOps = (step: number): EditOp[] => Array.from(
      { length: step },
      () => ({ a: 0, b: 1, kind: 'snap' as const }),
    );
    for (let step = 1; step <= 25; step += 1) {
      history = pushOps(history, stepOps(step));
    }
    expect(history.past.length).toBe(HISTORY_LIMIT);
    expect(history.present).toEqual(stepOps(25));
    expect(history.future).toEqual([]);

    // 撤销 20 次到最早保留的那一步（第 5 步的 ops）
    for (let i = 0; i < HISTORY_LIMIT; i += 1) history = undoOps(history);
    expect(history.present).toEqual(stepOps(5));
    expect(history.past).toEqual([]);
    expect(history.future.length).toBe(HISTORY_LIMIT);
    expect(undoOps(history)).toBe(history);

    history = redoOps(history);
    expect(history.present).toEqual(stepOps(6));
    expect(history.future.length).toBe(HISTORY_LIMIT - 1);

    history = pushOps(history, [{ a: 0, b: 2, kind: 'snap' }]);
    expect(history.future).toEqual([]);
    expect(history.present).toEqual([{ a: 0, b: 2, kind: 'snap' }]);

    expect(opsDirty([{ a: 0, b: 2, kind: 'snap' }], history.present)).toBe(false);
    expect(opsDirty([], history.present)).toBe(true);
  });
});
