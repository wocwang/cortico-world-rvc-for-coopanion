/**
 * 调音台的后端纯函数：六层分轨映射、「不哑音域」、歌词（LRC）解析。
 * 不碰 DOM / 文件系统，world.ts 与单测共用。
 */
import { HOARSE_FROM, HOARSE_LEN } from './hoarse.ts';

/** 频谱六层：原曲 / 伴奏 / 人声（含和声）/ 主唱 / 和声 / 干声。 */
export type MixerLayerId = 'orig' | 'inst' | 'vocals' | 'lead' | 'back' | 'dry';
export const MIXER_LAYERS: readonly MixerLayerId[] = ['orig', 'inst', 'vocals', 'lead', 'back', 'dry'];

export interface SessionStemFiles {
  vocals: string;
  inst: string;
  back?: string;
  orig?: string;
  full?: string;
  lead?: string;
}

export interface MixerLayerSource {
  id: MixerLayerId;
  /** 相对会话目录的分轨路径；旧会话没有这一层时为空串。 */
  rel: string;
  /** 这一层缺失时用哪一层顶替；没有可顶替的为 null。 */
  fallback: MixerLayerId | null;
}

/**
 * 六层与会话里实际留存的对应关系：
 * orig→orig（原曲）、inst→inst、vocals→full（人声含和声）、lead→lead（去混响前主唱）、
 * back→back（和声）、dry→vocals（干声）。
 * 旧会话没有 orig / full / lead：orig 用伴奏顶替，full / lead 用干声顶替。
 */
export function mixerLayerSources(stems: SessionStemFiles): MixerLayerSource[] {
  return [
    { id: 'orig', rel: stems.orig ?? '', fallback: stems.inst ? 'inst' : 'dry' },
    { id: 'inst', rel: stems.inst ?? '', fallback: null },
    { id: 'vocals', rel: stems.full ?? '', fallback: 'dry' },
    { id: 'lead', rel: stems.lead ?? '', fallback: 'dry' },
    { id: 'back', rel: stems.back ?? '', fallback: null },
    { id: 'dry', rel: stems.vocals ?? '', fallback: null },
  ];
}

/** 解析某一层实际要读的文件：本层不在就沿顶替链找，找到的文件必须存在。 */
export function resolveMixerLayer(
  stems: SessionStemFiles,
  layer: MixerLayerId,
  exists: (rel: string) => boolean,
): { rel: string; from: MixerLayerId } | null {
  const sources = mixerLayerSources(stems);
  const seen = new Set<MixerLayerId>();
  let current: MixerLayerId | null = layer;
  while (current && !seen.has(current)) {
    seen.add(current);
    const item = sources.find((source) => source.id === current);
    if (!item) break;
    if (item.rel && exists(item.rel)) return { rel: item.rel, from: current };
    current = item.fallback;
  }
  return null;
}

/** 「不哑」阈值：沙哑度表里 HNR<10 的帧占比不超过 10% 才算这一格不哑。 */
export const SINGABLE_MAX_HOARSE = 0.1;
/** 内置表都没匹配时的兜底音域：A#3–E5（与默认音色实测一致）。 */
const SINGABLE_FALLBACK = { lowMidi: 58, highMidi: 76 };

/**
 * 从沙哑度表（MIDI 42 起每半音一格）取最长的一段连续「不哑」半音。
 * 找不到（空表 / 全哑）时回退到内置的 A#3–E5。
 */
export function singableRange(table: readonly number[]): { lowMidi: number; highMidi: number } {
  let bestFrom = -1;
  let bestTo = -1;
  let from = -1;
  const limit = Math.min(table.length, HOARSE_LEN);
  for (let index = 0; index <= limit; index += 1) {
    const value = index < limit ? Number(table[index]) : Number.NaN;
    const clean = Number.isFinite(value) && value <= SINGABLE_MAX_HOARSE;
    if (clean) {
      if (from < 0) from = index;
      continue;
    }
    if (from >= 0) {
      if (bestFrom < 0 || index - from > bestTo - bestFrom) {
        bestFrom = from;
        bestTo = index;
      }
      from = -1;
    }
  }
  if (bestFrom < 0) return { ...SINGABLE_FALLBACK };
  return { lowMidi: HOARSE_FROM + bestFrom, highMidi: HOARSE_FROM + bestTo - 1 };
}

export interface MixerLyricLine {
  /** 秒。 */
  t: number;
  text: string;
}

/** 解析 LRC：`[mm:ss.xx]文本`，同一行多个时间标签展开成多条；坏行跳过、按时间升序。 */
export function parseLrc(source: string): MixerLyricLine[] {
  const lines: MixerLyricLine[] = [];
  const tagRe = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('[')) continue;
    const stamps: number[] = [];
    let cursor = 0;
    let match: RegExpExecArray | null;
    tagRe.lastIndex = 0;
    while ((match = tagRe.exec(line))) {
      if (match.index !== cursor) break;
      cursor = tagRe.lastIndex;
      const fracRaw = match[3] ?? '';
      const frac = fracRaw ? Number(fracRaw) / 10 ** fracRaw.length : 0;
      stamps.push(Number(match[1]) * 60 + Number(match[2]) + frac);
    }
    if (!stamps.length) continue;
    const text = line.slice(cursor).trim();
    if (!text) continue;
    for (const stamp of stamps) lines.push({ t: Number(stamp.toFixed(3)), text });
  }
  return lines.sort((a, b) => a.t - b.t);
}
