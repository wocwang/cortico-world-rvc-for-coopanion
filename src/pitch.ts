/**
 * 只读音高分析：把 worker 导出的 `time,f0` 帧序列变成「叠加曲线 + 跑调区间」。
 *
 * 判据（面板与文档用的是同一组常量，不用魔法数字）：
 * 1. 每帧先算它离**最近十二平均律音**的音分偏差（A4 = 440 Hz）；
 * 2. 用所有有声音帧的中位数当整首歌的调音偏移，先减掉它——录成 432 Hz 或
 *    磁带轻微变调的素材不该整首被判跑调；
 * 3. 对偏差做 90 ms 中值滤波（9 帧 @100 fps），压掉颤音造成的锯齿；
 *    颤音通常 ±20–50 音分、5–7 Hz，中值滤波后只剩音符中心；
 * 4. 滤波后连续 ≥ 8 帧（80 ms）偏差绝对值 ≥ 35 音分，才算一个跑调区间。
 *    35 音分约为三分之一半音，是「能明显听出来、但还没到换音」的保守阈值。
 *
 * 这里只做判断，不改 f0、不生成 f0 文件、不碰 vendor/rvc。
 */

/** 跑调阈值：离音符中心 35 音分（≈1/3 半音）。 */
export const PITCH_CENTS_THRESHOLD = 35;
/** 最短跑调区间：8 帧，10 ms 一帧即 80 ms。 */
export const PITCH_MIN_REGION_FRAMES = 8;
/** 中值滤波窗：9 帧，90 ms。 */
export const PITCH_MEDIAN_FRAMES = 9;
/** 相邻跑调帧允许的断点数；断 3 帧以上算两段。 */
const PITCH_MAX_GAP_FRAMES = 2;
/** 面板曲线最多返回的点数，避免三分钟的歌把 JSON 撑大。 */
const DEFAULT_MAX_CURVE_POINTS = 2400;

/** 人声活跃帧：100 ms 一格。 */
export const ACTIVE_FRAME_SECONDS = 0.1;
/** 活跃阈值：该轨 RMS 95 分位 − 30 dB。 */
export const ACTIVE_DB_BELOW_P95 = 30;
/** 可测音高统计：10 个 10 ms f0 帧并成 100 ms 一格。 */
export const PITCH_FRAMES_PER_BIN = 10;
/** 一格里有音高的帧过半才算「测到」。 */
export const PITCH_BIN_MAJORITY = 0.5;

export interface F0Frame {
  /** 秒。 */
  t: number;
  /** Hz；0 表示这一帧没检测到人声。 */
  f0: number;
}

export interface PitchThresholds {
  cents: number;
  minRegionFrames: number;
  medianFrames: number;
}

export interface PitchRegion {
  /** 秒。 */
  start: number;
  end: number;
  /** 区间内滤波后偏差的均值（正=偏高）。 */
  meanCents: number;
  /** 区间内绝对值最大的偏差。 */
  maxCents: number;
  frames: number;
}

export interface PitchCurve {
  times: number[];
  /** 该桶的有声音高中位数；0 表示整桶都无音高。 */
  f0: number[];
  /** 该桶里绝对值最大的滤波后偏差；无音高为 null。 */
  cents: Array<number | null>;
}

export interface PitchAnalysis {
  frames: number;
  frameRate: number;
  durationSec: number;
  /** 有音高帧占比。 */
  voicedRatio: number;
  /** 活跃帧里「测到音高」的 100 ms 格占比；没有 vocals 分轨时缺省。 */
  measurableRatio?: number;
  /** 有音高帧中，偏差在阈值内的占比。 */
  inTuneRatio: number;
  /** 整首歌估计的调音偏移（音分）；判跑调前已经减掉。 */
  tuningOffsetCents: number;
  thresholds: PitchThresholds;
  curve: PitchCurve;
  regions: PitchRegion[];
  /** 全部跑调区间数；`regions` 最多保留前 200 个。 */
  regionCount: number;
}

/**
 * 从单声道波形算 100 ms 活跃帧：RMS ≥ 该轨 95 分位 − 30 dB 记 1。
 * 阈值全部来自上方常量，不写死数值；`sampleRate` 由调用方给。
 */
export function activeFrameMask(samples: Float32Array, sampleRate: number): boolean[] {
  const win = Math.max(1, Math.round(ACTIVE_FRAME_SECONDS * sampleRate));
  const count = Math.floor(samples.length / win);
  if (count < 2) return [];
  const rms = new Float64Array(count);
  for (let frame = 0; frame < count; frame += 1) {
    let sum = 0;
    const from = frame * win;
    for (let i = from; i < from + win; i += 1) sum += samples[i] * samples[i];
    rms[frame] = Math.sqrt(sum / win + 1e-12);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const position = ((sorted.length - 1) * 95) / 100;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const reference = sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
  if (!(reference > 0)) return [];
  const threshold = reference * 10 ** (-ACTIVE_DB_BELOW_P95 / 20);
  return Array.from(rms, (value) => value >= threshold);
}

/**
 * 可测音高比例：只在活跃的 100 ms 格里统计，某格过半 f0 帧 > 0 即算测到。
 * `active` 来自 `activeFrameMask`；没有活跃格或没有帧时返回 null（静默跳过）。
 */
export function measurablePitchRatio(
  frames: F0Frame[],
  active: boolean[],
  frameRate = 100,
): number | null {
  const perBin = Math.max(1, Math.round(ACTIVE_FRAME_SECONDS * frameRate));
  let activeBins = 0;
  let measured = 0;
  for (let bin = 0; bin < active.length; bin += 1) {
    if (!active[bin]) continue;
    const from = bin * perBin;
    const to = Math.min(frames.length, from + perBin);
    if (to <= from) continue;
    activeBins += 1;
    let voiced = 0;
    for (let i = from; i < to; i += 1) if (frames[i].f0 > 0 && Number.isFinite(frames[i].f0)) voiced += 1;
    if (voiced / (to - from) > PITCH_BIN_MAJORITY) measured += 1;
  }
  return activeBins ? measured / activeBins : null;
}

/** 解析 worker 写的 CSV；坏行跳过，不抛。 */export function parseF0Csv(text: string): F0Frame[] {
  const frames: F0Frame[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('time,')) continue;
    const comma = line.indexOf(',');
    if (comma <= 0) continue;
    const t = Number(line.slice(0, comma));
    const f0 = Number(line.slice(comma + 1));
    if (!Number.isFinite(t) || !Number.isFinite(f0)) continue;
    frames.push({ t, f0 });
  }
  return frames;
}

/** 离最近十二平均律音的音分偏差，范围 (-50, +50]。 */
export function semitoneCents(f0: number): number {
  if (!(f0 > 0) || !Number.isFinite(f0)) return 0;
  const midi = Math.round(69 + 12 * Math.log2(f0 / 440));
  const reference = 440 * 2 ** ((midi - 69) / 12);
  return 1200 * Math.log2(f0 / reference);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** 对「有声音帧」序列做中值滤波；窗宽是帧数，边界处用可用帧。 */
function medianFilter(values: number[], width: number): number[] {
  const half = Math.max(1, Math.floor(width / 2));
  return values.map((_, index) => {
    const from = Math.max(0, index - half);
    const to = Math.min(values.length, index + half + 1);
    return median(values.slice(from, to));
  });
}

/**
 * 分析整首音高。
 * @param frames worker 导出的帧序列（10 ms 一帧）
 * @param frameRate 帧率，默认 100
 */
export function analyzePitch(
  frames: F0Frame[],
  frameRate = 100,
  maxCurvePoints = DEFAULT_MAX_CURVE_POINTS,
): PitchAnalysis {
  const total = frames.length;
  const thresholds: PitchThresholds = {
    cents: PITCH_CENTS_THRESHOLD,
    minRegionFrames: PITCH_MIN_REGION_FRAMES,
    medianFrames: PITCH_MEDIAN_FRAMES,
  };
  const empty: PitchAnalysis = {
    frames: total,
    frameRate,
    durationSec: total / frameRate,
    voicedRatio: 0,
    inTuneRatio: 0,
    tuningOffsetCents: 0,
    thresholds,
    curve: { times: [], f0: [], cents: [] },
    regions: [],
    regionCount: 0,
  };
  if (!total) return empty;

  const voicedIndex: number[] = [];
  const raw: number[] = [];
  for (let i = 0; i < total; i += 1) {
    const f0 = frames[i].f0;
    if (f0 > 0 && Number.isFinite(f0)) {
      voicedIndex.push(i);
      raw.push(semitoneCents(f0));
    }
  }
  if (!voicedIndex.length) return empty;

  const tuningOffsetCents = Number(median(raw).toFixed(2));
  const centered = raw.map((value) => value - tuningOffsetCents);
  const filtered = medianFilter(centered, PITCH_MEDIAN_FRAMES);

  // 逐帧标记，再按「断点 ≤ 2 帧」聚成区间。
  const flagged = filtered.map((value) => Math.abs(value) >= PITCH_CENTS_THRESHOLD);
  const regions: PitchRegion[] = [];
  let startPos = -1;
  let lastPos = -1;
  const flush = (): void => {
    if (startPos < 0) return;
    const count = lastPos - startPos + 1;
    if (count >= PITCH_MIN_REGION_FRAMES) {
      const values = filtered.slice(startPos, lastPos + 1);
      const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
      let maxCents = values[0];
      for (const value of values) if (Math.abs(value) > Math.abs(maxCents)) maxCents = value;
      const first = voicedIndex[startPos];
      const last = voicedIndex[lastPos];
      regions.push({
        start: Number(frames[first].t.toFixed(3)),
        end: Number(frames[last].t.toFixed(3)),
        meanCents: Number(mean.toFixed(1)),
        maxCents: Number(maxCents.toFixed(1)),
        frames: count,
      });
    }
    startPos = -1;
    lastPos = -1;
  };
  for (let pos = 0; pos < flagged.length; pos += 1) {
    if (!flagged[pos]) continue;
    if (startPos < 0) {
      startPos = pos;
      lastPos = pos;
      continue;
    }
    const gap = voicedIndex[pos] - voicedIndex[lastPos] - 1;
    if (gap > PITCH_MAX_GAP_FRAMES) {
      flush();
      startPos = pos;
    }
    lastPos = pos;
  }
  flush();

  // 曲线按桶降采样；热力条用桶内最差偏差，能保留短促的跑调。
  const bucketSize = Math.max(1, Math.ceil(total / Math.max(1, maxCurvePoints)));
  const times: number[] = [];
  const curveF0: number[] = [];
  const curveCents: Array<number | null> = [];
  const positionByFrame = new Map<number, number>();
  voicedIndex.forEach((frame, pos) => positionByFrame.set(frame, pos));
  for (let from = 0; from < total; from += bucketSize) {
    const to = Math.min(total, from + bucketSize);
    const hz: number[] = [];
    let worst: number | null = null;
    for (let frame = from; frame < to; frame += 1) {
      const pos = positionByFrame.get(frame);
      if (pos === undefined) continue;
      const f0 = frames[frame].f0;
      if (f0 > 0) hz.push(f0);
      const value = filtered[pos];
      if (worst === null || Math.abs(value) > Math.abs(worst)) worst = value;
    }
    times.push(Number(frames[from].t.toFixed(2)));
    curveF0.push(hz.length ? Number(median(hz).toFixed(1)) : 0);
    curveCents.push(worst === null ? null : Number(worst.toFixed(1)));
  }

  let inTune = 0;
  for (const value of filtered) if (Math.abs(value) < PITCH_CENTS_THRESHOLD) inTune += 1;

  return {
    frames: total,
    frameRate,
    durationSec: total / frameRate,
    voicedRatio: Number((voicedIndex.length / total).toFixed(3)),
    inTuneRatio: Number((inTune / filtered.length).toFixed(3)),
    tuningOffsetCents,
    thresholds,
    curve: { times, f0: curveF0, cents: curveCents },
    regions: regions.slice(0, 200),
    regionCount: regions.length,
  };
}

// ---------------------------------------------------------------------------
// 音高编辑（只算曲线，不写文件）
//
// 面板拿到的是一帧一 Hz 的数组（10 ms 一帧，0 表示清音）。这里的函数都不改
// `out/f0.csv`，只把「自动切音符 → 按音符量化 → 选中段移调 → 手动画线」算成
// 一条新曲线，交给重跑时作为 `f0Curve` 透传给推理。
// ---------------------------------------------------------------------------

/** 音符至少要有几帧：40 ms，短于这个的抖动多半是换气或辅音。 */
export const NOTE_MIN_FRAMES = 4;
/** 相邻帧音高差达到多少半音就当成换音。 */
export const NOTE_MAX_STEP_SEMITONES = 0.8;

/** 一段连续、音高平稳的有声帧。 */
export interface PitchNote {
  /** 起始帧下标（含）。 */
  startFrame: number;
  /** 结束帧下标（不含）。 */
  endFrame: number;
  frames: number;
  /** 音符内各帧 MIDI 的中位数。 */
  medianMidi: number;
  /** 量化目标：离中位数最近的十二平均律半音。 */
  targetMidi: number;
}

export interface NoteDetectOptions {
  /** 至少多少帧才算音符；默认 `NOTE_MIN_FRAMES`。 */
  minFrames?: number;
  /** 相邻帧音高差超过多少半音就断开；默认 `NOTE_MAX_STEP_SEMITONES`。 */
  maxStepSemitones?: number;
}

export interface ComposeOptions {
  /**
   * 量化强度 0..1：0 不动，1 完全贴到音符中心。
   * 中间值把原曲线按比例拉向目标半音。
   */
  center?: number;
  /**
   * 保留多少音符内的原始起伏 0..1：0 拉成直线，1 原样保留原来的轮廓。
   */
  flatten?: number;
  /** 只处理 [fromFrame, toFrame)；省略时整首。 */
  fromFrame?: number;
  toFrame?: number;
}

function midiOf(f0: number): number {
  return 69 + 12 * Math.log2(f0 / 440);
}

function hzOf(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function selectionRange(
  length: number,
  fromFrame?: number,
  toFrame?: number,
): { from: number; to: number } {
  const from = Math.max(0, Math.floor(fromFrame ?? 0));
  const to = Math.min(length, Math.ceil(toFrame ?? length));
  return { from, to };
}

/**
 * 自动切音符：连续有音高、且相邻帧 MIDI 差 < `maxStepSemitones` 的帧算一个音符；
 * 少于 `minFrames` 帧的片段丢弃（换气、辅音、检测抖动）。
 */
export function detectNotes(f0: number[], options: NoteDetectOptions = {}): PitchNote[] {
  const minFrames = Math.max(1, Math.round(options.minFrames ?? NOTE_MIN_FRAMES));
  const maxStep = options.maxStepSemitones ?? NOTE_MAX_STEP_SEMITONES;
  const notes: PitchNote[] = [];
  let start = -1;
  let previous = Number.NaN;
  let values: number[] = [];

  const flush = (end: number): void => {
    if (start >= 0 && values.length >= minFrames) {
      const medianMidi = median(values);
      notes.push({
        startFrame: start,
        endFrame: end,
        frames: values.length,
        medianMidi: Number(medianMidi.toFixed(4)),
        targetMidi: Math.round(medianMidi),
      });
    }
    start = -1;
    values = [];
  };

  for (let index = 0; index < f0.length; index += 1) {
    const value = f0[index];
    if (!(value > 0) || !Number.isFinite(value)) {
      flush(index);
      previous = Number.NaN;
      continue;
    }
    const midi = midiOf(value);
    if (start >= 0 && Math.abs(midi - previous) >= maxStep) flush(index);
    if (start < 0) start = index;
    values.push(midi);
    previous = midi;
  }
  flush(f0.length);
  return notes;
}

/**
 * 按音符量化：每个音符以「中位 MIDI 四舍五入到最近半音」为目标，
 * `flatten` 决定音符内保留多少原始偏差（0 拉平、1 原样保形），
 * `center` 决定这条目标曲线作用到原曲线的强度（0 不动、1 全贴）。
 * 音符之外的帧与清音帧保持原样。
 */
export function composeF0(f0: number[], notes: PitchNote[], options: ComposeOptions = {}): number[] {
  // 缺省不做量化：center 从 0 起，用户主动拉大强度后才改曲线。
  const center = clamp01(options.center ?? 0);
  const flatten = clamp01(options.flatten ?? 0);
  const { from, to } = selectionRange(f0.length, options.fromFrame, options.toFrame);
  const out = f0.map((value) => (value > 0 && Number.isFinite(value) ? value : 0));
  // center=0 是明确的 no-op：原样返回，避免 hz→midi→hz 的往返带来尾数变化。
  if (center === 0 || to <= from) return out;
  for (const note of notes) {
    const begin = Math.max(from, note.startFrame);
    const end = Math.min(to, note.endFrame);
    for (let index = begin; index < end; index += 1) {
      const value = f0[index];
      if (!(value > 0) || !Number.isFinite(value)) continue;
      const midi = midiOf(value);
      const shaped = note.targetMidi + flatten * (midi - note.medianMidi);
      const moved = midi + center * (shaped - midi);
      out[index] = Number(hzOf(moved).toFixed(3));
    }
  }
  return out;
}

/** 移调滑块范围：±1200 音分（±12 个半音，正好一个八度），单位直接是音分，不经过半音。 */
export const TRANSPOSE_CENTS_MIN = -1200;
export const TRANSPOSE_CENTS_MAX = 1200;
/** 滑块拖动的粗步进；数字输入框仍精确到 1 音分（见 clampTransposeCents）。 */
export const TRANSPOSE_CENTS_DRAG_STEP = 10;
/**
 * 拖到中点附近多少音分内吸附到 0；键盘/数字输入不受影响。
 * ±2 在 ±1200 的轨道上不到一个像素，拖动时几乎碰不到；取 ±10（0.1 个半音），
 * 大约是一像素的拖动量，既能让 0 好回中，又不会把 ±20 以上的目标抢走。
 */
export const TRANSPOSE_CENTS_SNAP = 10;

/** 旧版「移调（半音）」整半音值 → 音分：+2 → +200，不会误读成 +2 音分。 */
export function semitonesToCents(semitones: number): number {
  return Number.isFinite(semitones) ? semitones * 100 : 0;
}

/** 音分收敛到滑杆范围并取整；用于键盘、数字输入与提交。 */
export function clampTransposeCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0;
  const rounded = Math.round(cents);
  return Math.min(TRANSPOSE_CENTS_MAX, Math.max(TRANSPOSE_CENTS_MIN, rounded));
}

/** 拖动时吸附中点：±10 音分内归零，其余仍在 ±1200 内取整。 */
export function snapTransposeCents(cents: number): number {
  if (!Number.isFinite(cents)) return 0;
  const rounded = Math.round(cents);
  return Math.abs(rounded) <= TRANSPOSE_CENTS_SNAP ? 0 : clampTransposeCents(rounded);
}

/** 选中段整体移调：所有有音高的帧乘同一个频率比，清音帧不动。单位是音分。 */
export function transposeF0(
  f0: number[],
  cents: number,
  fromFrame?: number,
  toFrame?: number,
): number[] {
  const out = f0.slice();
  const ratio = 2 ** (Number.isFinite(cents) ? cents / 1200 : 0);
  const { from, to } = selectionRange(out.length, fromFrame, toFrame);
  if (ratio === 1) return out;
  for (let index = from; index < to; index += 1) {
    const value = out[index];
    if (value > 0 && Number.isFinite(value)) out[index] = Number((value * ratio).toFixed(3));
  }
  return out;
}

/** 手动画线：把 [fromFrame, toFrame) 内的 f0 统一画到某个 Hz；返回新数组。 */
export function paintF0(f0: number[], fromFrame: number, toFrame: number, hz: number): number[] {
  const out = f0.slice();
  const { from, to } = selectionRange(out.length, fromFrame, toFrame);
  const value = Number.isFinite(hz) && hz > 0 ? Number(hz.toFixed(3)) : 0;
  for (let index = from; index < to; index += 1) out[index] = value;
  return out;
}

/** 还原选中段的结果：新曲线与实际写回 / 未改动的帧数。 */
export interface RestoreF0Result {
  f0: number[];
  /** 实际写回原始检测值的帧数。 */
  restored: number;
  /** 选区内原始有声、但当前值已经与原始值一致的帧数。 */
  unchanged: number;
}

/**
 * 还原选中段：只把 [fromFrame, toFrame) 内、**原始检测有声**的帧写回 `base[index]`。
 * - 选区外一帧不动；
 * - 原始清音帧（base ≤ 0 / 非法）跳过，绝不把当前的音高写成 0 Hz；
 * - 按帧处理而不是按音符整体处理，选区切在音符中间时只还原落在区间内的帧。
 *
 * `base` 来自未编辑的 `out/f0.csv`；当前值与原始值在 1e-6 内视为没改过。
 */
export function restoreF0Range(
  f0: number[],
  base: number[],
  fromFrame?: number,
  toFrame?: number,
): RestoreF0Result {
  const out = f0.slice();
  const { from, to } = selectionRange(out.length, fromFrame, toFrame);
  let restored = 0;
  let unchanged = 0;
  for (let index = from; index < to; index += 1) {
    const original = base[index];
    if (!(original > 0) || !Number.isFinite(original)) continue;
    const current = out[index];
    if (Number.isFinite(current) && Math.abs(current - original) < 1e-6) {
      unchanged += 1;
      continue;
    }
    out[index] = original;
    restored += 1;
  }
  return { f0: out, restored, unchanged };
}
