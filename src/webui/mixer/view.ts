/**
 * 调音台卷帘的纯函数：坐标换算、视口缩放/平移、音符切分、频谱解码与配色表。
 * 不碰 DOM 事件，单测直接引用。
 */
import { detectNotes } from '../../pitch.ts';
import type { MixerSpecPayload } from './types.ts';

/** 频谱与卷帘的纵轴范围：C2–C7（MIDI 36–96），每半音 3 格。 */
export const MIDI_LO = 36;
export const MIDI_HI = 96;
export const SEMITONES = MIDI_HI - MIDI_LO;

/** 时间窗最短 0.4 秒，避免无限放大后全是空白帧。 */
export const MIN_SPAN_SEC = 0.4;
const MIN_PX_PER_SEMITONE = 4;
const MAX_PX_PER_SEMITONE = 48;

/** 画布布局：顶部时间尺（有歌词时再加一行歌词），左侧琴键。 */
export const RULER_H = 24;
export const LYRIC_H = 16;
export const KEY_W = 62;

export interface PlotBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MixerViewport {
  /** 可见时间窗（秒）。 */
  t0: number;
  t1: number;
  /** 视口顶部对应的 MIDI（高音在上）。 */
  topMidi: number;
  /** 每半音多少像素。 */
  pxPerSemitone: number;
}

export interface RollNote {
  startSec: number;
  endSec: number;
  /** 中位音高（MIDI，小数）。 */
  midi: number;
  /** 量化目标（最近的半音）。 */
  targetMidi: number;
  frames: number;
}

export interface DecodedSpec {
  bins: number;
  midiLow: number;
  binsPerSemitone: number;
  frames: number;
  frameRate: number;
  durationSec: number;
  data: Uint8Array;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export function midiOf(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function hzOf(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

/** MIDI → 音名（如 C4、A#3）；小数先四舍五入。 */
export function noteName(midi: number): string {
  const rounded = Math.round(midi);
  const octave = Math.floor(rounded / 12) - 1;
  return `${NOTE_NAMES[((rounded % 12) + 12) % 12]}${octave}`;
}

/** 伴奏相对原调要移的半音数：只移不到八度的最近方向（与后端 backingShift 一致，避免 import node:fs）。 */
export function backingShiftSemis(key: number): number {
  const value = Number.isFinite(key) ? Math.trunc(key) : 0;
  return ((((value + 6) % 12) + 12) % 12) - 6;
}

export function isBlackKey(midi: number): boolean {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return pc === 1 || pc === 3 || pc === 6 || pc === 8 || pc === 10;
}

/** 时间尺文字：`m:ss`（无小数）或 `m:ss.d`（放大到 1 秒以内时）。 */
export function clockTime(seconds: number, fine = false): string {
  const total = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  if (fine) {
    const tenths = Math.round(total * 10);
    const minutes = Math.floor(tenths / 600);
    const rest = (tenths % 600) / 10;
    return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`;
  }
  const whole = Math.round(total);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** 曲目开始时的默认视口：整首横向铺满，纵向铺满 C2–C7。 */
export function fitViewport(durationSec: number, plotHeight: number): MixerViewport {
  const duration = Math.max(0.1, durationSec);
  const minPx = Math.max(MIN_PX_PER_SEMITONE, plotHeight / SEMITONES);
  const pxPerSemitone = Math.min(MAX_PX_PER_SEMITONE, minPx);
  return { t0: 0, t1: duration, topMidi: MIDI_HI, pxPerSemitone };
}

/** 视口收敛：时间窗不出 [0, duration]、不短于 MIN_SPAN_SEC；音高窗不越出 C2–C7。 */
export function clampViewport(
  vp: MixerViewport,
  durationSec: number,
  plotHeight: number,
): MixerViewport {
  const duration = Math.max(0.1, durationSec);
  const span = Math.min(duration, Math.max(MIN_SPAN_SEC, vp.t1 - vp.t0));
  const t0 = Math.min(Math.max(0, vp.t0), Math.max(0, duration - span));
  const minPx = Math.max(MIN_PX_PER_SEMITONE, plotHeight / SEMITONES);
  const pxPerSemitone = Math.min(MAX_PX_PER_SEMITONE, Math.max(minPx, vp.pxPerSemitone));
  const visibleSemis = plotHeight / pxPerSemitone;
  let topMidi = vp.topMidi;
  if (visibleSemis >= SEMITONES) topMidi = MIDI_HI;
  else topMidi = Math.min(MIDI_HI, Math.max(MIDI_LO + visibleSemis, topMidi));
  return { t0, t1: t0 + span, topMidi, pxPerSemitone };
}

export function timeToX(t: number, vp: MixerViewport, plot: PlotBox): number {
  return plot.x + ((t - vp.t0) / (vp.t1 - vp.t0)) * plot.w;
}

export function xToTime(x: number, vp: MixerViewport, plot: PlotBox): number {
  return vp.t0 + ((x - plot.x) / plot.w) * (vp.t1 - vp.t0);
}

export function midiToY(midi: number, vp: MixerViewport, plot: PlotBox): number {
  return plot.y + (vp.topMidi - midi) * vp.pxPerSemitone;
}

export function yToMidi(y: number, vp: MixerViewport, plot: PlotBox): number {
  return vp.topMidi - (y - plot.y) / vp.pxPerSemitone;
}

/** 视口底部对应的 MIDI（最低可见音高）。 */
export function bottomMidi(vp: MixerViewport, plot: PlotBox): number {
  return vp.topMidi - plot.h / vp.pxPerSemitone;
}

/** 以 anchorSec 为锚点缩放时间窗：factor > 1 放大（窗口变窄）。 */
export function zoomTime(
  vp: MixerViewport,
  factor: number,
  anchorSec: number,
  durationSec: number,
  plotHeight: number,
): MixerViewport {
  if (!Number.isFinite(factor) || factor <= 0) return vp;
  const span = vp.t1 - vp.t0;
  const duration = Math.max(0.1, durationSec);
  const nextSpan = Math.min(duration, Math.max(MIN_SPAN_SEC, span / factor));
  const ratio = Math.min(1, Math.max(0, (anchorSec - vp.t0) / span));
  const t0 = anchorSec - ratio * nextSpan;
  return clampViewport({ ...vp, t0, t1: t0 + nextSpan }, duration, plotHeight);
}

/** 左右平移时间窗（秒）。 */
export function panTime(
  vp: MixerViewport,
  deltaSec: number,
  durationSec: number,
  plotHeight: number,
): MixerViewport {
  return clampViewport({ ...vp, t0: vp.t0 + deltaSec, t1: vp.t1 + deltaSec }, durationSec, plotHeight);
}

/** 以 anchorMidi 为锚点缩放音高轴：factor > 1 放大（每半音更高）。 */
export function zoomPitch(
  vp: MixerViewport,
  factor: number,
  anchorMidi: number,
  durationSec: number,
  plotHeight: number,
): MixerViewport {
  if (!Number.isFinite(factor) || factor <= 0) return vp;
  const minPx = Math.max(MIN_PX_PER_SEMITONE, plotHeight / SEMITONES);
  const nextPx = Math.min(MAX_PX_PER_SEMITONE, Math.max(minPx, vp.pxPerSemitone * factor));
  const ratio = ((vp.topMidi - anchorMidi) * vp.pxPerSemitone) / Math.max(1, plotHeight);
  const topMidi = anchorMidi + ratio * (plotHeight / nextPx);
  return clampViewport({ ...vp, pxPerSemitone: nextPx, topMidi }, durationSec, plotHeight);
}

/** 上下平移音高窗（正数把视口往上挪、看到更高的音）。 */
export function panPitch(
  vp: MixerViewport,
  deltaSemitones: number,
  durationSec: number,
  plotHeight: number,
): MixerViewport {
  return clampViewport({ ...vp, topMidi: vp.topMidi + deltaSemitones }, durationSec, plotHeight);
}

/** 时间网格间隔：相邻刻度至少隔约 64 px，返回秒。 */
export function timeGridStep(spanSec: number, plotWidth: number): number {
  const pps = Math.max(1, plotWidth) / Math.max(1e-6, spanSec);
  const steps = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  for (const step of steps) if (step * pps >= 64) return step;
  return steps[steps.length - 1]!;
}

/** 逐帧 f0（Hz）→ 音符块（连续有声、相邻帧差 < 0.8 半音、至少 4 帧）。 */
export function rollNotes(f0: number[], frameRate = 100): RollNote[] {
  if (!f0.length) return [];
  const rate = frameRate > 0 ? frameRate : 100;
  return detectNotes(f0).map((note) => ({
    startSec: note.startFrame / rate,
    endSec: note.endFrame / rate,
    midi: note.medianMidi,
    targetMidi: note.targetMidi,
    frames: note.frames,
  }));
}

/** 音符是否落在不哑音域之外（越界音符画红）。 */
export function noteOutOfRange(
  midi: number,
  singable: { lowMidi: number; highMidi: number } | null,
): boolean {
  if (!singable) return false;
  const row = Math.round(midi);
  return row < singable.lowMidi || row > singable.highMidi;
}

/** base64 → 字节数组（频谱矩阵）。 */
export function decodeBase64(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

/** 把 worker 回的 base64 矩阵解成可绘制的结构，并校验尺寸。 */
export function decodeSpec(payload: MixerSpecPayload): DecodedSpec {
  const bins = Math.round(Number(payload.bins));
  const frames = Math.round(Number(payload.frames));
  const frameRate = Number(payload.frameRate);
  const binsPerSemitone = Math.round(Number(payload.binsPerSemitone));
  if (!(bins > 0) || !(frames > 0) || !(frameRate > 0) || !(binsPerSemitone > 0)) {
    throw new Error('频谱参数不完整');
  }
  const data = decodeBase64(payload.data ?? '');
  if (data.length !== bins * frames) {
    throw new Error(`频谱数据长度不符：${data.length} ≠ ${bins}×${frames}`);
  }
  return {
    bins,
    midiLow: Number(payload.midiLow) || MIDI_LO,
    binsPerSemitone,
    frames,
    frameRate,
    durationSec: Number(payload.durationSec) || 0,
    data,
  };
}

/** 频谱热力表（magma 近似）：值 0..255 → RGBA，安静处透明，叠在深色底上。 */
const MAGMA_STOPS: Array<[number, number, number, number]> = [
  [0, 0, 0, 4],
  [0.15, 20, 14, 54],
  [0.3, 60, 15, 110],
  [0.45, 103, 30, 138],
  [0.6, 150, 45, 135],
  [0.72, 200, 55, 110],
  [0.85, 245, 100, 80],
  [0.95, 253, 175, 110],
  [1, 252, 253, 191],
];

function buildSpecLut(): Uint8ClampedArray {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i += 1) {
    const v = i / 255;
    let k = 0;
    while (k < MAGMA_STOPS.length - 2 && v > MAGMA_STOPS[k + 1]![0]) k += 1;
    const a = MAGMA_STOPS[k]!;
    const b = MAGMA_STOPS[k + 1]!;
    const f = Math.min(1, Math.max(0, (v - a[0]) / Math.max(1e-6, b[0] - a[0])));
    lut[i * 4] = a[1] + (b[1] - a[1]) * f;
    lut[i * 4 + 1] = a[2] + (b[2] - a[2]) * f;
    lut[i * 4 + 2] = a[3] + (b[3] - a[3]) * f;
    lut[i * 4 + 3] = Math.round(255 * Math.pow(v, 0.9));
  }
  return lut;
}

export const SPEC_LUT: Uint8ClampedArray = buildSpecLut();

/** 整首缩略图：时间 → 横向像素。 */
export function minimapX(sec: number, durationSec: number, width: number): number {
  const duration = Math.max(0.1, durationSec);
  return (Math.min(duration, Math.max(0, sec)) / duration) * Math.max(1, width);
}

/** 整首缩略图：横向像素 → 时间。 */
export function minimapTime(x: number, durationSec: number, width: number): number {
  const duration = Math.max(0.1, durationSec);
  return Math.min(duration, Math.max(0, (x / Math.max(1, width)) * duration));
}

export function plotBox(width: number, height: number, hasLyrics: boolean): PlotBox {
  const top = RULER_H + (hasLyrics ? LYRIC_H : 0);
  return { x: KEY_W, y: top, w: Math.max(10, width - KEY_W), h: Math.max(10, height - top) };
}
