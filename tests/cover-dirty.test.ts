import { describe, expect, it } from 'vitest';
import { actionNeedsSource, coverAction, coverDirty, type CoverParams } from '../src/webui/dirty.ts';

const base: CoverParams = {
  pitch: 0,
  indexRate: 0.3,
  protect: 0.33,
  chunkMode: 'silence',
  autoKey: false,
  voice: 'daifeiyu',
  vocalGainDb: 0,
  instGainDb: 0,
  fadeInSec: 0,
  fadeOutSec: 0,
  format: 'wav',
};

const with_ = (patch: Partial<CoverParams>): CoverParams => ({ ...base, ...patch });

describe('翻唱按钮的 dirty 判定', () => {
  it('没改动时两组都不脏，动作是完整重跑', () => {
    expect(coverDirty(base, base)).toEqual({ inference: false, mix: false });
    expect(coverAction(coverDirty(base, base), true)).toBe('rerun');
  });

  it('变调/索引率/保护/长音频/音色都会让推理组变脏', () => {
    for (const patch of [
      { pitch: 12 },
      { indexRate: 0.6 },
      { protect: 0.5 },
      { chunkMode: 'full' },
      { autoKey: true },
      { voice: 'xll' },
    ] satisfies Array<Partial<CoverParams>>) {
      expect(coverDirty(with_(patch), base).inference).toBe(true);
      expect(coverDirty(with_(patch), base).mix).toBe(false);
    }
  });

  it('输出保护 / 高音修复开关只让推理组变脏，省略等价于各自默认', () => {
    for (const patch of [
      { breathGuard: false },
      { highGuard: false },
      { f0OctaveFix: true },
      { highRescue: true },
    ] satisfies Array<Partial<CoverParams>>) {
      expect(coverDirty(with_(patch), base).inference).toBe(true);
      expect(coverDirty(with_(patch), base).mix).toBe(false);
    }
    // 缺省：气声/高音幻觉保护开，八度修复/高音补救关。
    expect(coverDirty(with_({
      breathGuard: true, highGuard: true, f0OctaveFix: false, highRescue: false,
    }), base)).toEqual({ inference: false, mix: false });
  });

  it('增益/淡入淡出/格式只让混音组变脏', () => {
    for (const patch of [
      { vocalGainDb: 3 },
      { instGainDb: -2 },
      { fadeInSec: 1.5 },
      { fadeOutSec: 2 },
      { format: 'mp3' },
      { clipMode: 'scale' },
      { withBgm: false },
      { backGain: 0.6 },
    ] satisfies Array<Partial<CoverParams>>) {
      expect(coverDirty(with_(patch), base)).toEqual({ inference: false, mix: true });
    }
  });

  it('防削波方式只算混音改动，缺省等价于峰值限幅', () => {
    expect(coverDirty(with_({ clipMode: 'limit' }), base)).toEqual({ inference: false, mix: false });
    expect(coverDirty(with_({ clipMode: 'scale' }), with_({ clipMode: 'limit' }))).toEqual({ inference: false, mix: true });
  });

  it('和声音量默认 0.4：省略与显式 0.4 等价，去混响强度不算混音改动', () => {
    expect(coverDirty(with_({ backGain: 0.4 }), base)).toEqual({ inference: false, mix: false });
    expect(coverDirty(with_({ dereverbStrength: 0.9 }), base)).toEqual({ inference: false, mix: false });
  });

  it('自动定调时禁用的变调数字不参与比较；自动/手动切换才算改动', () => {
    const auto = with_({ autoKey: true, pitch: 0 });
    expect(coverDirty(with_({ autoKey: true, pitch: 7 }), auto).inference).toBe(false);
    expect(coverDirty(with_({ autoKey: false, pitch: 0 }), auto).inference).toBe(true);
    expect(coverDirty(with_({ autoKey: false, pitch: 7 }), with_({ autoKey: false, pitch: 0 })).inference).toBe(true);
  });

  it('BGM 开关只算混音改动；显式 true 与省略等价', () => {
    expect(coverDirty(with_({ withBgm: true }), base)).toEqual({ inference: false, mix: false });
    expect(coverDirty(with_({ withBgm: false }), with_({ withBgm: true })).mix).toBe(true);
    expect(coverDirty(with_({ withBgm: false }), base).inference).toBe(false);
  });

  it('改了又改回去不算改动', () => {
    const applied = with_({ pitch: 5, indexRate: 0.5, vocalGainDb: 2, format: 'mp3' });
    const edited = with_({ pitch: 12, indexRate: 0.2, vocalGainDb: -4, format: 'wav' });
    expect(coverDirty(edited, applied)).toEqual({ inference: true, mix: true });
    expect(coverDirty(applied, applied)).toEqual({ inference: false, mix: false });
    // 浮点滑杆的等值按容差比较，0.1+0.2 这种误差不算改动。
    expect(coverDirty(with_({ indexRate: 0.30000000000000004 }), base).inference).toBe(false);
  });

  it('没有结果时永远是「开始翻唱」；有结果后按改动选动作', () => {
    expect(coverAction({ inference: true, mix: true }, false)).toBe('cover');
    expect(coverAction({ inference: false, mix: true }, true)).toBe('remix');
    expect(coverAction({ inference: true, mix: false }, true)).toBe('rerun');
    expect(coverAction({ inference: true, mix: true }, true)).toBe('rerunMix');
  });

  it('只有重新翻唱/重新翻唱混音需要原声，重新混音不需要', () => {
    expect(actionNeedsSource('remix')).toBe(false);
    expect(actionNeedsSource('rerun')).toBe(true);
    expect(actionNeedsSource('rerunMix')).toBe(true);
    // 首次翻唱走的是新上传文件，门槛由文件输入负责，不是「会话原声」。
    expect(actionNeedsSource('cover')).toBe(false);
  });
});
