/**
 * 翻唱面板的「上次生效值」比对：变调/索引率/保护/长音频/音色需要重跑变声，
 * 增益/淡入淡出/格式只影响混音。改了又改回去不算改动。
 */

import type { RvcChunkMode } from '../config.ts';

export interface CoverParams {
  pitch: number;
  indexRate: number;
  protect: number;
  /** 长音频三态：整段 / 固定 20 秒 / 按静音切。 */
  chunkMode: RvcChunkMode;
  /** 自动定调与手动变调显式互斥；切换要重跑变声。 */
  autoKey?: boolean;
  voice: string;
  vocalGainDb: number;
  instGainDb: number;
  fadeInSec: number;
  fadeOutSec: number;
  format: string;
  /** 防削波方式：limit / scale；只影响混音。 */
  clipMode?: string;
  /** 是否有 BGM；不传按 true。 */
  withBgm?: boolean;
  /** 和声回混比例；只在拆主唱时有意义。 */
  backGain?: number;
  /** 去混响强度；在 vocals.wav 之前处理，重混不会改变它。 */
  dereverbStrength?: number;
  /** 输出保护：气声保护；省略按默认开。 */
  breathGuard?: boolean;
  /** 输出保护：高音幻觉保护；省略按默认开。 */
  highGuard?: boolean;
  /** 高音修复：八度修复；省略按默认关。 */
  f0OctaveFix?: boolean;
  /** 高音修复：高音补救；省略按默认关。 */
  highRescue?: boolean;
}

export interface CoverDirty {
  inference: boolean;
  mix: boolean;
}

/** 第一次翻唱；出结果后按改动决定只重混还是重跑变声。 */
export type CoverAction = 'cover' | 'rerun' | 'remix' | 'rerunMix';

const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;

export function coverDirty(current: CoverParams, applied: CoverParams): CoverDirty {
  return {
    inference:
      // 自动定调时数字输入被禁用，面板里的 pitch 不参与比较；只看自动/手动是否切换。
      (current.autoKey !== true && current.pitch !== applied.pitch) ||
      !same(current.indexRate, applied.indexRate) ||
      !same(current.protect, applied.protect) ||
      current.chunkMode !== applied.chunkMode ||
      (current.autoKey === true) !== (applied.autoKey === true) ||
      (current.breathGuard !== false) !== (applied.breathGuard !== false) ||
      (current.highGuard !== false) !== (applied.highGuard !== false) ||
      (current.highRescue === true) !== (applied.highRescue === true) ||
      (current.f0OctaveFix === true) !== (applied.f0OctaveFix === true) ||
      current.voice !== applied.voice,
    mix:
      !same(current.vocalGainDb, applied.vocalGainDb) ||
      !same(current.instGainDb, applied.instGainDb) ||
      !same(current.fadeInSec, applied.fadeInSec) ||
      !same(current.fadeOutSec, applied.fadeOutSec) ||
      current.format !== applied.format ||
      (current.clipMode ?? 'limit') !== (applied.clipMode ?? 'limit') ||
      (current.withBgm !== false) !== (applied.withBgm !== false) ||
      !same(current.backGain ?? 0.4, applied.backGain ?? 0.4),
  };
}

/** 有结果时：只改混音 → 重新混音；改了变声参数 → 重新翻唱（两组都改则先变声再重混）。 */
export function coverAction(dirty: CoverDirty, hasResult: boolean): CoverAction {
  if (!hasResult) return 'cover';
  if (dirty.inference) return dirty.mix ? 'rerunMix' : 'rerun';
  return dirty.mix ? 'remix' : 'rerun';
}

/**
 * 哪几种动作必须有原声：重新翻唱要用分轨重跑变声，没原声就得让用户先补一份。
 * 「重新混音」只读会话里的 conv.wav + 伴奏，不碰原声，所以不在此列。
 */
export function actionNeedsSource(action: CoverAction): boolean {
  return action === 'rerun' || action === 'rerunMix';
}
