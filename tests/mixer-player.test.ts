import { describe, expect, it } from 'vitest';
import { clampPreviewAccGain, MixerPreview, PREVIEW_ACCOMP_GAIN_DEFAULT, PREVIEW_ACCOMP_GAIN_MAX, PREVIEW_CROSSFADE_SEC } from '../src/webui/mixer/player.ts';

/** 极简 AudioContext 替身：只记录跨模式切换需要的节点 / 增益自动化调用。 */
function fakeAudio(): {
  ctx: AudioContext;
  setTime: (time: number) => void;
  logs: string[];
  sources: Array<{ start: (at: number, offset?: number) => void; stop: (at?: number) => void; onended: (() => void) | null }>;
} {
  const logs: string[] = [];
  const sources: Array<{ start: (at: number, offset?: number) => void; stop: (at?: number) => void; onended: (() => void) | null }> = [];
  let gainId = 0;
  const makeParam = (name: string) => ({
    value: 1,
    cancelScheduledValues: (t: number) => logs.push(`${name}.cancel:${t}`),
    setValueAtTime: (v: number, t: number) => logs.push(`${name}.set:${v}:${t}`),
    linearRampToValueAtTime: (v: number, t: number) => logs.push(`${name}.ramp:${v}:${t}`),
    setTargetAtTime: (v: number, t: number) => logs.push(`${name}.target:${v}:${t}`),
  });
  const node = (extra: Record<string, unknown>) => ({
    connect: (dest: unknown) => dest,
    disconnect: () => logs.push('disconnect'),
    ...extra,
  });
  const ctx = {
    currentTime: 1,
    state: 'running',
    destination: {},
    resume: async () => {},
    close: async () => {},
    createGain: () => {
      gainId += 1;
      return node({ gain: makeParam(`g${gainId}`) });
    },
    createBufferSource: () => {
      const src = node({
        buffer: null,
        onended: null as (() => void) | null,
        start: (at: number, offset?: number) => logs.push(`src.start:${at}:${offset ?? 0}`),
        stop: (at?: number) => logs.push(at === undefined ? 'src.stopNow' : `src.stop:${at}`),
      });
      sources.push(src as unknown as (typeof sources)[number]);
      return src;
    },
    createOscillator: () => node({
      frequency: makeParam('freq'),
      onended: null as (() => void) | null,
      setPeriodicWave: () => {},
      start: () => logs.push('osc.start'),
      stop: () => logs.push('osc.stop'),
    }),
    createPeriodicWave: () => ({}),
  };
  return {
    ctx: ctx as unknown as AudioContext,
    setTime: (time: number) => { ctx.currentTime = time; },
    logs,
    sources,
  };
}

describe('试听模式无缝切换（WebAudio 交叉淡化）', () => {
  it('试听伴奏增益默认 0.6，夹在 0 ~ 1.5，非法值回落默认', () => {
    expect(clampPreviewAccGain(undefined)).toBe(PREVIEW_ACCOMP_GAIN_DEFAULT);
    expect(clampPreviewAccGain('nope')).toBe(PREVIEW_ACCOMP_GAIN_DEFAULT);
    expect(clampPreviewAccGain(-1)).toBe(0);
    expect(clampPreviewAccGain(99)).toBe(PREVIEW_ACCOMP_GAIN_MAX);
    expect(clampPreviewAccGain(0.35)).toBe(0.35);
  });

  it('正在播放时切模式：旧音频淡出不停播，新音频从当前时间轴位置淡入，进度连续', () => {
    const { ctx, setTime, logs, sources } = fakeAudio();
    const preview = new MixerPreview(ctx);
    const buffer = { duration: 10 } as AudioBuffer;
    preview.playBuffer(buffer, { from: 1, bufferStart: 0, mode: 'mix' });
    expect(preview.mode).toBe('mix');
    expect(preview.playing).toBe(true);
    expect(sources).toHaveLength(1);

    setTime(2.5);
    expect(preview.time).toBeCloseTo(2.47, 5);
    // 切到分轨：不 stop() 旧源，而是淡出并把新源排到当前时间之后一帧开始
    preview.playBuffer(buffer, { from: preview.time, bufferStart: 0, mode: 'stem' });
    expect(preview.mode).toBe('stem');
    expect(preview.playing).toBe(true);
    expect(sources).toHaveLength(2);
    expect(logs.some((line) => line.startsWith('src.stopNow'))).toBe(false);
    expect(logs.some((line) => line.startsWith('src.stop:'))).toBe(true);
    expect(logs.some((line) => line.includes(`ramp:0:${2.5 + PREVIEW_CROSSFADE_SEC}`))).toBe(true);
    // 新音频从当前位置（约 2.47s）开始，0.03s 后起播，音量从 0 淡入 1
    const startLine = logs.find((line) => line.startsWith('src.start:2.53:'));
    expect(startLine).toBeTruthy();
    expect(Number(startLine!.split(':')[2])).toBeCloseTo(2.47, 5);
    const fadeInLine = logs.find((line) => line.includes('ramp:1:'));
    expect(fadeInLine).toBeTruthy();
    expect(Number(fadeInLine!.split(':')[2])).toBeCloseTo(2.59, 5);

    // 旧源在淡出期间结束不应触发 onEnded；只有新源自然结束才通知面板
    let ended = 0;
    preview.onEnded = () => { ended += 1; };
    sources[0]!.onended?.();
    expect(ended).toBe(0);
    expect(preview.playing).toBe(true);
    sources[1]!.onended?.();
    expect(ended).toBe(1);
    expect(preview.playing).toBe(false);
  });

  it('合成人声：伴奏单独成轨按整首时间轴对齐，播放中可实时改伴奏增益（不重建音源）', () => {
    const { ctx, setTime, logs, sources } = fakeAudio();
    const preview = new MixerPreview(ctx);
    const voc = { duration: 8 } as AudioBuffer;
    const acc = { duration: 60 } as AudioBuffer;
    preview.playBuffer(voc, {
      from: 12, bufferStart: 12, to: 20, mode: 'her', accompaniment: acc, accompanimentGain: 0.6,
    });
    expect(preview.mode).toBe('her');
    expect(sources).toHaveLength(2);
    // 人声从片段开头播（offset = from - bufferStart = 0），伴奏按整首时间轴 offset = 12 起播
    expect(logs).toContain('src.start:1.03:0');
    expect(logs).toContain('src.start:1.03:12');

    // 播放中拖滑杆：只调增益节点，不新建音源、不重启
    setTime(2);
    preview.setAccompanimentGain(1.2);
    expect(logs.some((line) => line.endsWith('.target:1.2:2'))).toBe(true);
    expect(sources).toHaveLength(2);
    // 越界夹到 0 ~ 1.5
    preview.setAccompanimentGain(-3);
    expect(logs.some((line) => line.endsWith('.target:0:2'))).toBe(true);
    preview.setAccompanimentGain(99);
    expect(logs.some((line) => line.endsWith('.target:1.5:2'))).toBe(true);
    // stop() 同时停掉人声与伴奏两路
    preview.stop();
    expect(logs.filter((line) => line === 'src.stopNow').length).toBeGreaterThanOrEqual(2);

    // 没有伴奏轨时（成品 / 分轨 / 乐器音）调用实时调增益是安全的空操作
    preview.playBuffer(voc, { from: 0, bufferStart: 0, mode: 'her' });
    expect(() => preview.setAccompanimentGain(1)).not.toThrow();
  });

  it('乐器音模式也能淡入切换；stop() 立即停掉当前和淡出中的会话', () => {
    const { ctx, logs, sources } = fakeAudio();
    const preview = new MixerPreview(ctx);
    const buffer = { duration: 10 } as AudioBuffer;
    preview.playBuffer(buffer, { from: 3, bufferStart: 0, mode: 'mix' });
    preview.playSynth({ f0: [440, 440, 440], key: 0, from: 4, to: 5, accompaniment: buffer });
    expect(preview.mode).toBe('synth');
    // 原成品源 + 伴奏源（振荡器单独记在 logs 里）
    expect(sources.length).toBeGreaterThanOrEqual(2);
    expect(logs).toContain('osc.start');
    expect(logs.some((line) => line.includes(`ramp:0:${1 + PREVIEW_CROSSFADE_SEC}`))).toBe(true);
    preview.stop();
    expect(preview.playing).toBe(false);
    expect(logs.filter((line) => line === 'src.stopNow').length).toBeGreaterThanOrEqual(1);
    expect(logs).toContain('osc.stop');
  });
});
