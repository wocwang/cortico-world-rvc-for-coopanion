/**
 * 调音台 `mixerData` / `mixerSpec` 返回值的形状（与 world.ts 对应）。
 * 只放类型，不产生运行时依赖。
 */
import type { EditOp } from '../../pitch-ops.ts';

export type MixerLayerId = 'orig' | 'inst' | 'vocals' | 'lead' | 'back' | 'dry';

export interface MixerLayerInfo {
  id: MixerLayerId;
  available: boolean;
  /** 相对会话目录的分轨路径；这一层不可用时为空串。 */
  path: string;
}

export interface MixerSingable {
  /** 会话 f0（原调）坐标里的不哑音域。 */
  lowMidi: number;
  highMidi: number;
  /** 音色实际唱出来的音域（已加 shift）。 */
  baseLowMidi?: number;
  baseHighMidi?: number;
  /** 本次翻唱实际应用的变调（半音）。 */
  shift: number;
  source: 'cache' | 'default';
}

export interface MixerLyric {
  t: number;
  text: string;
}

export interface MixerData {
  session: {
    id: string;
    voice: string;
    createdAt: string;
    updatedAt: string;
    durationSec: number;
    autoKey: { key: number; backingShift: number } | null;
    mix: Record<string, unknown>;
    engine: { kind: string; voice: string; modelSampleRate: number };
    /** 会话原声副本信息；没有副本时 file 为空串。 */
    source?: { name?: string; file?: string; format?: string } | null;
    /** 会话已应用的变声默认值：变调 / 索引率 / 保护 / 长音频模式。 */
    defaults?: { pitch?: number; indexRate?: number; protect?: number; chunkMode?: string };
    /** 当前成品（重跑覆盖这条）的 outputs 路径。 */
    workingOutput?: string;
  };
  frameRate: number;
  durationSec: number;
  f0: { raw: number[]; plan: number[] };
  edited: boolean;
  /** 已保存的音高编辑补丁（`out/f0-ops.json`），目标曲线 = compose(raw, plan, ops)。 */
  ops: EditOp[];
  layers: MixerLayerInfo[];
  singable: MixerSingable;
  lyrics: MixerLyric[];
  outputs: Array<{ format: string; path: string; at: string; kind?: string; pitch?: number; accShift?: number }>;
  masters: unknown[];
  /** 原始音高补算失败时的原因；为空表示正常。 */
  f0Note?: string;
}

export interface MixerSpecPayload {
  layer: MixerLayerId;
  from?: MixerLayerId;
  cached?: boolean;
  ms?: number;
  bins: number;
  midiLow: number;
  binsPerSemitone: number;
  frames: number;
  frameRate: number;
  durationSec: number;
  format: string;
  /** base64，行优先：bins 行（低音→高音）× frames 列。 */
  data: string;
}
