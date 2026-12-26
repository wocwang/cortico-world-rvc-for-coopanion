/**
 * 调音台 Canvas 绘制：主卷帘（半音格、琴键、频谱、不哑音域带、音符块、橙色原始虚线、
 * 白色目标线、选区、播放头、时间尺与歌词）和整首缩略图。
 * 颜色全部来自 MixerPalette（由 CSS 变量 `--rvc-mx-*` 解析，随深 / 浅色切换），
 * 只接收算好的状态，不碰 DOM 事件与网络。
 */
import type { MixerLyric } from './types.ts';
import type { DecodedSpec, MixerViewport, PlotBox, RollNote } from './view.ts';
import {
  KEY_W, LYRIC_H, MIDI_HI, MIDI_LO, RULER_H, SPEC_LUT,
  bottomMidi, clockTime, isBlackKey, midiToY, midiOf, noteName, noteOutOfRange,
  plotBox, timeGridStep, timeToX,
} from './view.ts';

export interface SpecView {
  meta: DecodedSpec;
  canvas: HTMLCanvasElement;
}

export interface Selection {
  a: number;
  b: number;
  lo: number;
  hi: number;
}

/** 调音台绘制配色：深 / 浅色各一套，字段与 style.css 的 `--rvc-mx-*` 变量一一对应。 */
export interface MixerPalette {
  bg: string;
  ruler: string;
  rowWhite: string;
  rowBlack: string;
  keyWhite: string;
  keyBlack: string;
  keyLabel: string;
  keyHot: string;
  cLine: string;
  rowLine: string;
  gridLine: string;
  divider: string;
  bandFill: string;
  bandLine: string;
  rawLine: string;
  planLine: string;
  noteFill: string;
  noteFillPicked: string;
  noteOut: string;
  noteOutPicked: string;
  noteStroke: string;
  noteStrokeOut: string;
  noteText: string;
  notePickedStroke: string;
  draft: string;
  selectionFill: string;
  selectionStroke: string;
  playhead: string;
  rulerText: string;
  tick: string;
  lyricBg: string;
  lyricInk: string;
  specAlpha: number;
  overviewBg: string;
  overviewNote: string;
  overviewOut: string;
  overviewLine: string;
  overviewSelect: string;
  overviewWindow: string;
  overviewWindowStroke: string;
}

export const DARK_PALETTE: MixerPalette = {
  bg: '#0b1020',
  ruler: '#0a0e1a',
  rowWhite: '#0e1528',
  rowBlack: '#0a0f1d',
  keyWhite: '#d9e2f2',
  keyBlack: '#1b2236',
  keyLabel: '#1b2236',
  keyHot: '#7fb8ff',
  cLine: 'rgba(255,255,255,.08)',
  rowLine: 'rgba(255,255,255,.03)',
  gridLine: 'rgba(255,255,255,.045)',
  divider: 'rgba(255,255,255,.12)',
  bandFill: 'rgba(120,190,255,.12)',
  bandLine: 'rgba(140,205,255,.6)',
  rawLine: 'rgba(255,170,90,.9)',
  planLine: '#ffffff',
  noteFill: 'rgba(62,126,224,.72)',
  noteFillPicked: 'rgba(96,168,255,.98)',
  noteOut: 'rgba(236,92,118,.72)',
  noteOutPicked: 'rgba(255,120,145,.95)',
  noteStroke: 'rgba(160,205,255,.6)',
  noteStrokeOut: 'rgba(255,170,185,.7)',
  noteText: 'rgba(255,255,255,.95)',
  notePickedStroke: '#ffffff',
  draft: '#ffd866',
  selectionFill: 'rgba(140,200,255,.10)',
  selectionStroke: 'rgba(140,200,255,.65)',
  playhead: '#ffd866',
  rulerText: 'rgba(220,230,250,.55)',
  tick: 'rgba(220,230,250,.45)',
  lyricBg: 'rgba(10,14,26,.92)',
  lyricInk: 'rgba(190,210,245,.85)',
  specAlpha: 0.82,
  overviewBg: '#0a0e1a',
  overviewNote: 'rgba(96,168,255,.75)',
  overviewOut: 'rgba(236,92,118,.75)',
  overviewLine: 'rgba(255,255,255,.5)',
  overviewSelect: 'rgba(255,216,102,.22)',
  overviewWindow: 'rgba(140,200,255,.18)',
  overviewWindowStroke: 'rgba(140,205,255,.8)',
};

export const LIGHT_PALETTE: MixerPalette = {
  bg: '#f3f5fa',
  ruler: '#eef2f9',
  rowWhite: '#ffffff',
  rowBlack: '#eef2f8',
  keyWhite: '#ffffff',
  keyBlack: '#3b4a63',
  keyLabel: '#334155',
  keyHot: '#2563eb',
  cLine: 'rgba(30,50,85,.12)',
  rowLine: 'rgba(30,50,85,.045)',
  gridLine: 'rgba(30,50,85,.06)',
  divider: 'rgba(30,50,85,.16)',
  bandFill: 'rgba(37,99,235,.10)',
  bandLine: 'rgba(37,99,235,.55)',
  rawLine: '#d97706',
  planLine: '#0f172a',
  noteFill: 'rgba(59,130,246,.78)',
  noteFillPicked: 'rgba(37,99,235,.95)',
  noteOut: 'rgba(225,29,72,.8)',
  noteOutPicked: 'rgba(225,29,72,.95)',
  noteStroke: 'rgba(29,78,216,.45)',
  noteStrokeOut: 'rgba(190,18,60,.45)',
  noteText: '#ffffff',
  notePickedStroke: '#0f172a',
  draft: '#b45309',
  selectionFill: 'rgba(37,99,235,.12)',
  selectionStroke: 'rgba(37,99,235,.7)',
  playhead: '#7c3aed',
  rulerText: 'rgba(30,45,70,.7)',
  tick: 'rgba(30,45,70,.5)',
  lyricBg: 'rgba(255,255,255,.94)',
  lyricInk: '#334155',
  specAlpha: 0.86,
  overviewBg: '#eef2f9',
  overviewNote: 'rgba(37,99,235,.8)',
  overviewOut: 'rgba(225,29,72,.8)',
  overviewLine: 'rgba(15,23,42,.55)',
  overviewSelect: 'rgba(217,119,6,.22)',
  overviewWindow: 'rgba(37,99,235,.12)',
  overviewWindowStroke: 'rgba(37,99,235,.75)',
};

type PaletteColorKey = Exclude<keyof MixerPalette, 'specAlpha'>;

/** 颜色字段 → style.css 里的变量名；改名时两边一起改。 */
const PALETTE_VARS: Array<[PaletteColorKey, string]> = [
  ['bg', '--rvc-mx-bg'],
  ['ruler', '--rvc-mx-ruler'],
  ['rowWhite', '--rvc-mx-row-white'],
  ['rowBlack', '--rvc-mx-row-black'],
  ['keyWhite', '--rvc-mx-key-white'],
  ['keyBlack', '--rvc-mx-key-black'],
  ['keyLabel', '--rvc-mx-key-label'],
  ['keyHot', '--rvc-mx-key-hot'],
  ['cLine', '--rvc-mx-c-line'],
  ['rowLine', '--rvc-mx-row-line'],
  ['gridLine', '--rvc-mx-grid-line'],
  ['divider', '--rvc-mx-divider'],
  ['bandFill', '--rvc-mx-band-fill'],
  ['bandLine', '--rvc-mx-band-line'],
  ['rawLine', '--rvc-mx-raw'],
  ['planLine', '--rvc-mx-plan'],
  ['noteFill', '--rvc-mx-note'],
  ['noteFillPicked', '--rvc-mx-note-picked'],
  ['noteOut', '--rvc-mx-note-out'],
  ['noteOutPicked', '--rvc-mx-note-out-picked'],
  ['noteStroke', '--rvc-mx-note-stroke'],
  ['noteStrokeOut', '--rvc-mx-note-stroke-out'],
  ['noteText', '--rvc-mx-note-text'],
  ['notePickedStroke', '--rvc-mx-note-picked-stroke'],
  ['draft', '--rvc-mx-draft'],
  ['selectionFill', '--rvc-mx-selection-fill'],
  ['selectionStroke', '--rvc-mx-selection-stroke'],
  ['playhead', '--rvc-mx-playhead'],
  ['rulerText', '--rvc-mx-ruler-ink'],
  ['tick', '--rvc-mx-tick'],
  ['lyricBg', '--rvc-mx-lyric-bg'],
  ['lyricInk', '--rvc-mx-lyric-ink'],
  ['overviewBg', '--rvc-mx-overview-bg'],
  ['overviewNote', '--rvc-mx-overview-note'],
  ['overviewOut', '--rvc-mx-overview-out'],
  ['overviewLine', '--rvc-mx-overview-line'],
  ['overviewSelect', '--rvc-mx-overview-select'],
  ['overviewWindow', '--rvc-mx-overview-window'],
  ['overviewWindowStroke', '--rvc-mx-overview-window-stroke'],
];

/** 从元素（调音台 dialog）的 CSS 变量读当前配色；变量缺失时回退深色。 */
export function readMixerPalette(el: Element): MixerPalette {
  const view = el.ownerDocument?.defaultView;
  const style = view?.getComputedStyle(el);
  if (!style) return { ...DARK_PALETTE };
  const palette: MixerPalette = { ...DARK_PALETTE };
  for (const [key, cssVar] of PALETTE_VARS) {
    const value = style.getPropertyValue(cssVar).trim();
    if (value) palette[key] = value;
  }
  const alpha = Number.parseFloat(style.getPropertyValue('--rvc-mx-spec-alpha'));
  if (Number.isFinite(alpha)) palette.specAlpha = Math.min(1, Math.max(0, alpha));
  return palette;
}

/** 「未重唱」改动片段（琥珀色，和顶栏徽标一致）与「局部渲染」试听片段（淡蓝虚线框）的标记色。 */
const PENDING_FILL = 'rgba(255, 190, 80, .10)';
const PENDING_EDGE = 'rgba(255, 205, 120, .55)';
const PENDING_BAR = 'rgba(255, 196, 100, .85)';
const PENDING_TEXT = 'rgba(255, 214, 150, .92)';
const PHRASE_STROKE = 'rgba(124, 196, 255, .75)';
const PHRASE_FILL = 'rgba(124, 196, 255, .05)';
const PHRASE_TEXT = 'rgba(190, 225, 255, .95)';

export interface RollRender {
  width: number;
  height: number;
  vp: MixerViewport;
  durationSec: number;
  frameRate: number;
  rawF0: number[];
  planF0: number[];
  notes: RollNote[];
  singable: { lowMidi: number; highMidi: number; source?: 'cache' | 'default' } | null;
  lyrics: MixerLyric[];
  spec: SpecView | null;
  selection: Selection | null;
  playheadSec: number;
  hoverMidi: number | null;
  showPlayhead: boolean;
  palette: MixerPalette;
  /** 画笔正在画、尚未提交的那一笔（帧 → Hz），画成黄色线。 */
  draftCurve?: { a: number; hz: number[] } | null;
  /** 改了曲线但还没重唱写进成品的片段（秒）：琥珀色底 + 虚线边 + 时间尺横条。 */
  pendingRanges?: Array<{ a: number; b: number }>;
  /** 整首级改动（换音色 / 改变调）还没重唱。 */
  pendingWhole?: boolean;
  /** 「未重唱」文字标签（随界面语言）。 */
  pendingLabel?: string;
  /** 合成人声正在局部渲染 / 播放的片段（秒）：淡蓝虚线框。 */
  phraseRange?: { a: number; b: number } | null;
  /** 局部渲染片段标签（随界面语言）。 */
  phraseLabel?: string;
}

/** 把频谱矩阵（uint8，低音行在前）转成一张离屏画布（高音在上，magma 配色）。 */
export function buildSpecCanvas(spec: DecodedSpec): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = spec.frames;
  canvas.height = spec.bins;
  const g = canvas.getContext('2d');
  if (!g) return canvas;
  const image = g.createImageData(spec.frames, spec.bins);
  const out = image.data;
  const { bins, frames, data } = spec;
  for (let y = 0; y < bins; y += 1) {
    const sourceRow = bins - 1 - y;
    const rowOffset = sourceRow * frames;
    for (let x = 0; x < frames; x += 1) {
      const value = data[rowOffset + x]!;
      const li = value * 4;
      const oi = (y * frames + x) * 4;
      out[oi] = SPEC_LUT[li]!;
      out[oi + 1] = SPEC_LUT[li + 1]!;
      out[oi + 2] = SPEC_LUT[li + 2]!;
      out[oi + 3] = SPEC_LUT[li + 3]!;
    }
  }
  g.putImageData(image, 0, 0);
  return canvas;
}

function roundRectPath(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  g.beginPath();
  if (typeof g.roundRect === 'function') {
    g.roundRect(x, y, w, h, radius);
    return;
  }
  g.moveTo(x + radius, y);
  g.arcTo(x + w, y, x + w, y + h, radius);
  g.arcTo(x + w, y + h, x, y + h, radius);
  g.arcTo(x, y + h, x, y, radius);
  g.arcTo(x, y, x + w, y, radius);
  g.closePath();
}

/** 频谱叠到卷帘上：只画视口内与矩阵重叠的部分。 */
function drawSpec(
  g: CanvasRenderingContext2D,
  input: RollRender,
  plot: PlotBox,
  low: number,
): void {
  const spec = input.spec;
  if (!spec) return;
  const meta = spec.meta;
  const { vp, palette } = input;
  const specHigh = meta.midiLow + meta.bins / meta.binsPerSemitone;
  const specTop = Math.min(vp.topMidi, specHigh);
  const specBottom = Math.max(low, meta.midiLow);
  const col0 = Math.max(0, vp.t0 * meta.frameRate);
  const col1 = Math.min(meta.frames, vp.t1 * meta.frameRate);
  if (!(specTop > specBottom) || !(col1 > col0)) return;
  const sy = (specHigh - specTop) * meta.binsPerSemitone;
  const sh = (specTop - specBottom) * meta.binsPerSemitone;
  const x0 = timeToX(col0 / meta.frameRate, vp, plot);
  const x1 = timeToX(col1 / meta.frameRate, vp, plot);
  const y0 = midiToY(specTop, vp, plot);
  const y1 = midiToY(specBottom, vp, plot);
  g.save();
  g.beginPath();
  g.rect(plot.x, plot.y, plot.w, plot.h);
  g.clip();
  g.globalAlpha = palette.specAlpha;
  g.imageSmoothingEnabled = true;
  g.drawImage(spec.canvas, col0, sy, col1 - col0, sh, x0, y0, x1 - x0, y1 - y0);
  g.restore();
}

/** 主卷帘整帧绘制（CSS 像素坐标；调用方已设好 DPR 变换）。 */
export function renderRoll(g: CanvasRenderingContext2D, input: RollRender): void {
  const { width, height, vp, notes, singable, selection, playheadSec, lyrics, palette } = input;
  const hasLyrics = lyrics.length > 0;
  const plot = plotBox(width, height, hasLyrics);
  const px = vp.pxPerSemitone;
  const low = bottomMidi(vp, plot);

  g.clearRect(0, 0, width, height);
  g.fillStyle = palette.bg;
  g.fillRect(0, 0, width, height);

  const mFirst = Math.max(MIDI_LO, Math.floor(low));
  const mLast = Math.min(MIDI_HI - 1, Math.ceil(vp.topMidi) - 1);

  // 半音行底色：黑键音那一行更深
  for (let m = mFirst; m <= mLast; m += 1) {
    const yTop = midiToY(m + 0.5, vp, plot);
    g.fillStyle = isBlackKey(m) ? palette.rowBlack : palette.rowWhite;
    g.fillRect(plot.x, yTop, plot.w, px + 1);
  }

  // 不哑音域带：实测表用蓝带；还没体检的兜底表用中性灰带，避免把内置参考当成实测结论
  const reliableBand = Boolean(singable && singable.source !== 'default');
  if (singable) {
    const bandTop = midiToY(singable.highMidi + 0.5, vp, plot);
    const bandBottom = midiToY(singable.lowMidi - 0.5, vp, plot);
    g.fillStyle = reliableBand ? palette.bandFill : 'rgba(158, 172, 196, .06)';
    g.fillRect(plot.x, bandTop, plot.w, bandBottom - bandTop);
  }

  drawSpec(g, input, plot, low);

  // 网格：C 线、半音缝、时间竖线（都裁在卷帘区域里）
  g.save();
  g.beginPath();
  g.rect(plot.x, plot.y, plot.w, plot.h);
  g.clip();
  if (px >= 8) {
    g.fillStyle = palette.rowLine;
    for (let m = Math.floor(low) - 1; m <= Math.ceil(vp.topMidi) + 1; m += 1) {
      const y = Math.round(midiToY(m + 0.5, vp, plot));
      if (y < plot.y || y > plot.y + plot.h) continue;
      g.fillRect(plot.x, y, plot.w, 1);
    }
  }
  g.fillStyle = palette.cLine;
  for (let m = Math.ceil(low / 12) * 12; m <= vp.topMidi; m += 12) {
    const y = Math.round(midiToY(m + 0.5, vp, plot));
    if (y < plot.y || y > plot.y + plot.h) continue;
    g.fillRect(plot.x, y, plot.w, 1);
  }
  const step = timeGridStep(vp.t1 - vp.t0, plot.w);
  g.fillStyle = palette.gridLine;
  for (let s = Math.ceil(vp.t0 / step - 1e-9) * step; s <= vp.t1 + 1e-9; s += step) {
    const x = Math.round(timeToX(s, vp, plot));
    if (x < plot.x || x > plot.x + plot.w) continue;
    g.fillRect(x, plot.y, 1, plot.h);
  }

  if (singable) {
    g.strokeStyle = reliableBand ? palette.bandLine : 'rgba(168, 180, 204, .38)';
    g.lineWidth = 1;
    g.setLineDash([4, 4]);
    g.beginPath();
    for (const midi of [singable.highMidi + 0.5, singable.lowMidi - 0.5]) {
      const y = Math.round(midiToY(midi, vp, plot)) + 0.5;
      if (y < plot.y || y > plot.y + plot.h) continue;
      g.moveTo(plot.x, y);
      g.lineTo(plot.x + plot.w, y);
    }
    g.stroke();
    g.setLineDash([]);
  }

  // 未重唱片段：曲线改了还没重跑写进成品的时间段（琥珀色底 + 虚线边 + 左上角标签）
  const pending = input.pendingRanges ?? [];
  for (const range of pending) {
    const left = Math.max(plot.x, timeToX(range.a, vp, plot));
    const right = Math.min(plot.x + plot.w, timeToX(range.b, vp, plot));
    if (right - left < 0.5) continue;
    g.fillStyle = PENDING_FILL;
    g.fillRect(left, plot.y, right - left, plot.h);
    g.fillStyle = PENDING_BAR;
    g.fillRect(left, plot.y, right - left, 3);
    g.strokeStyle = PENDING_EDGE;
    g.lineWidth = 1;
    g.setLineDash([4, 3]);
    g.beginPath();
    for (const x of [left, right]) {
      if (x <= plot.x + 0.5 || x >= plot.x + plot.w - 0.5) continue;
      const px0 = Math.round(x) + 0.5;
      g.moveTo(px0, plot.y);
      g.lineTo(px0, plot.y + plot.h);
    }
    g.stroke();
    g.setLineDash([]);
    if (input.pendingLabel && right - left >= 46) {
      g.fillStyle = PENDING_TEXT;
      g.font = '600 10px system-ui, sans-serif';
      g.textBaseline = 'top';
      g.fillText(input.pendingLabel, left + 5, plot.y + 7);
    }
  }
  if (input.pendingWhole && input.pendingLabel && !pending.length) {
    // 整首级改动（换音色 / 改变调）没有局部片段时在左上角标一下，配合顶栏「未重唱」
    g.fillStyle = PENDING_TEXT;
    g.font = '600 10px system-ui, sans-serif';
    g.textBaseline = 'top';
    g.fillText(input.pendingLabel, plot.x + 6, plot.y + 7);
  }
  // 局部渲染：合成人声当前正在播放的片段（淡蓝虚线框 + 底部标签）
  if (input.phraseRange) {
    const left = Math.max(plot.x, timeToX(input.phraseRange.a, vp, plot));
    const right = Math.min(plot.x + plot.w, timeToX(input.phraseRange.b, vp, plot));
    if (right - left >= 0.5) {
      g.fillStyle = PHRASE_FILL;
      g.fillRect(left, plot.y, right - left, plot.h);
      g.strokeStyle = PHRASE_STROKE;
      g.lineWidth = 1.5;
      g.setLineDash([6, 4]);
      const rx = Math.round(left) + 0.5;
      const rw = Math.max(1, Math.round(right - left) - 1);
      g.strokeRect(rx, plot.y + 1.5, rw, Math.max(1, plot.h - 3));
      g.setLineDash([]);
      if (input.phraseLabel && right - left >= 76) {
        g.fillStyle = PHRASE_TEXT;
        g.font = '600 10px system-ui, sans-serif';
        g.textBaseline = 'bottom';
        g.fillText(input.phraseLabel, left + 6, plot.y + plot.h - 8);
      }
    }
  }

  // 选区（时间 × 音高）
  if (selection) {
    const xa = timeToX(Math.min(selection.a, selection.b), vp, plot);
    const xb = timeToX(Math.max(selection.a, selection.b), vp, plot);
    const yHi = midiToY(Math.max(selection.lo, selection.hi) + 0.5, vp, plot);
    const yLo = midiToY(Math.min(selection.lo, selection.hi) - 0.5, vp, plot);
    g.fillStyle = palette.selectionFill;
    g.fillRect(xa, yHi, Math.max(1, xb - xa), Math.max(1, yLo - yHi));
    g.strokeStyle = palette.selectionStroke;
    g.lineWidth = 1;
    g.strokeRect(
      Math.round(xa) + 0.5, Math.round(yHi) + 0.5,
      Math.max(1, Math.round(xb - xa)), Math.max(1, Math.round(yLo - yHi)),
    );
  }
  g.restore();

  // 音符块（按目标 f0 切，越界标红）
  const selA = selection ? Math.min(selection.a, selection.b) : Number.NaN;
  const selB = selection ? Math.max(selection.a, selection.b) : Number.NaN;
  g.save();
  g.beginPath();
  g.rect(plot.x, plot.y, plot.w, plot.h);
  g.clip();
  g.textBaseline = 'middle';
  g.font = '600 10px system-ui, sans-serif';
  for (const note of notes) {
    if (note.endSec < vp.t0 || note.startSec > vp.t1) continue;
    const row = Math.round(note.midi);
    if (row + 0.5 < low || row - 0.5 > vp.topMidi) continue;
    const out = noteOutOfRange(note.midi, reliableBand ? singable : null);
    const picked = selection ? note.startSec < selB && note.endSec > selA : false;
    const nx = timeToX(note.startSec, vp, plot);
    const nw = Math.max(3, timeToX(note.endSec, vp, plot) - nx - 1);
    const ny = midiToY(row, vp, plot) - px * 0.46;
    const nh = Math.max(3, px * 0.92);
    g.fillStyle = out
      ? (picked ? palette.noteOutPicked : palette.noteOut)
      : (picked ? palette.noteFillPicked : palette.noteFill);
    roundRectPath(g, nx, ny, nw, nh, 3);
    g.fill();
    g.lineWidth = picked ? 1.6 : 1;
    g.strokeStyle = picked ? palette.notePickedStroke : out ? palette.noteStrokeOut : palette.noteStroke;
    g.stroke();
    if (nw > 30 && px >= 10) {
      g.fillStyle = palette.noteText;
      g.fillText(noteName(row), nx + 4, midiToY(row, vp, plot) + 0.5);
    }
  }
  g.restore();

  // 两条 f0 曲线：橙色虚线 = 原始检测（与目标差超过半个半音才画），白色实线 = 目标曲线
  const frameRate = input.frameRate > 0 ? input.frameRate : 100;
  const raw = input.rawF0;
  const plan = input.planF0;
  const total = Math.max(raw.length, plan.length);
  const a0 = Math.max(0, Math.floor(vp.t0 * frameRate) - 1);
  const a1 = Math.min(total, Math.ceil(vp.t1 * frameRate) + 1);
  const planAt = (i: number): number => (i < plan.length ? plan[i]! : (i < raw.length ? raw[i]! : 0));
  g.save();
  g.beginPath();
  g.rect(plot.x, plot.y, plot.w, plot.h);
  g.clip();
  g.strokeStyle = palette.rawLine;
  g.lineWidth = 1.5;
  g.setLineDash([4, 3]);
  g.beginPath();
  let pen = false;
  for (let i = a0; i < a1; i += 1) {
    const r = i < raw.length ? raw[i]! : 0;
    const p = planAt(i);
    const differs = r > 0 && (p <= 0 || Math.abs(midiOf(r) - midiOf(p)) > 0.5);
    if (!differs) { pen = false; continue; }
    const x = timeToX(i / frameRate, vp, plot);
    const y = midiToY(midiOf(r), vp, plot);
    if (pen) g.lineTo(x, y);
    else g.moveTo(x, y);
    pen = true;
  }
  g.stroke();
  g.setLineDash([]);
  g.strokeStyle = palette.planLine;
  g.lineWidth = 1.6;
  g.beginPath();
  pen = false;
  for (let i = a0; i < a1; i += 1) {
    const p = planAt(i);
    if (!(p > 0)) { pen = false; continue; }
    const x = timeToX(i / frameRate, vp, plot);
    const y = midiToY(midiOf(p), vp, plot);
    if (pen) g.lineTo(x, y);
    else g.moveTo(x, y);
    pen = true;
  }
  g.stroke();
  // 画笔草稿：正在画、还没松手的那一笔
  if (input.draftCurve && input.draftCurve.hz.length) {
    const draft = input.draftCurve;
    g.strokeStyle = palette.draft;
    g.lineWidth = 2.2;
    g.beginPath();
    let draftPen = false;
    for (let k = 0; k < draft.hz.length; k += 1) {
      const hz = draft.hz[k]!;
      if (!(hz > 0)) { draftPen = false; continue; }
      const x = timeToX((draft.a + k) / frameRate, vp, plot);
      const y = midiToY(midiOf(hz), vp, plot);
      if (draftPen) g.lineTo(x, y);
      else g.moveTo(x, y);
      draftPen = true;
    }
    g.stroke();
  }
  g.restore();

  // 琴键（左）：白键浅色、黑键短而深，鼠标所在的音高亮；C 标音名
  g.fillStyle = palette.ruler;
  g.fillRect(0, plot.y, KEY_W, plot.h);
  for (let m = mFirst; m <= mLast; m += 1) {
    const yTop = midiToY(m + 0.5, vp, plot);
    const black = isBlackKey(m);
    g.fillStyle = input.hoverMidi === m ? palette.keyHot : black ? palette.keyBlack : palette.keyWhite;
    g.fillRect(0, yTop + 0.5, black ? KEY_W * 0.62 : KEY_W - 1, Math.max(1, px - 1));
    if (m % 12 === 0 && px >= 8) {
      g.fillStyle = palette.keyLabel;
      g.font = '10px system-ui, sans-serif';
      g.textBaseline = 'middle';
      g.fillText(noteName(m), 4, midiToY(m, vp, plot));
    }
  }
  g.fillStyle = palette.divider;
  g.fillRect(KEY_W - 1, plot.y, 1, plot.h);

  // 顶部时间尺
  g.fillStyle = palette.ruler;
  g.fillRect(0, 0, width, plot.y);
  g.fillStyle = palette.rulerText;
  g.font = '10px system-ui, sans-serif';
  g.textBaseline = 'top';
  const fine = step < 1;
  for (let s = Math.ceil(vp.t0 / step - 1e-9) * step; s <= vp.t1 + 1e-9; s += step) {
    const x = Math.round(timeToX(s, vp, plot));
    if (x < plot.x - 1 || x > plot.x + plot.w) continue;
    g.fillStyle = palette.tick;
    g.fillRect(x, RULER_H - 5, 1, 5);
    g.fillText(clockTime(s, fine), x + 3, 4);
  }
  // 时间尺底部同步标出未重唱片段（缩放 / 滚动后依然看得到）
  for (const range of input.pendingRanges ?? []) {
    const xa = Math.max(plot.x, timeToX(range.a, vp, plot));
    const xb = Math.min(plot.x + plot.w, timeToX(range.b, vp, plot));
    if (xb - xa < 0.5) continue;
    g.fillStyle = PENDING_BAR;
    g.fillRect(xa, RULER_H - 4, xb - xa, 3);
  }
  g.fillStyle = palette.divider;
  g.fillRect(0, RULER_H - 1, width, 1);

  // 歌词带（只有会话目录提供 lyrics.lrc 时才有）
  if (hasLyrics) {
    g.fillStyle = palette.lyricBg;
    g.fillRect(0, RULER_H, width, LYRIC_H);
    g.save();
    g.beginPath();
    g.rect(KEY_W, RULER_H, Math.max(1, width - KEY_W), LYRIC_H);
    g.clip();
    g.fillStyle = palette.lyricInk;
    g.font = '11px system-ui, sans-serif';
    g.textBaseline = 'middle';
    const entries: Array<{ x: number; text: string }> = [];
    let current: MixerLyric | null = null;
    for (const line of lyrics) {
      if (line.t <= vp.t0) current = line;
      else if (line.t <= vp.t1) entries.push({ x: Math.max(KEY_W + 2, timeToX(line.t, vp, plot) + 2), text: line.text });
      else break;
    }
    if (current) entries.unshift({ x: KEY_W + 2, text: current.text });
    let lastRight = -Infinity;
    for (const entry of entries) {
      const advance = g.measureText(entry.text).width + 16;
      const x = Math.max(entry.x, lastRight);
      if (x > width) break;
      g.fillText(entry.text, x, RULER_H + LYRIC_H / 2);
      lastRight = x + advance;
    }
    g.restore();
    g.fillStyle = palette.divider;
    g.fillRect(0, RULER_H + LYRIC_H - 1, width, 1);
  }

  // 播放头（最后画，压在音符与曲线上）
  if (input.showPlayhead && playheadSec >= vp.t0 && playheadSec <= vp.t1) {
    const x = Math.round(timeToX(playheadSec, vp, plot)) + 0.5;
    g.strokeStyle = palette.playhead;
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(x, RULER_H);
    g.lineTo(x, plot.y + plot.h);
    g.stroke();
    g.fillStyle = palette.playhead;
    g.beginPath();
    g.moveTo(x - 4, RULER_H - 7);
    g.lineTo(x + 4, RULER_H - 7);
    g.lineTo(x, RULER_H);
    g.closePath();
    g.fill();
  }
}

export interface OverviewRender {
  width: number;
  height: number;
  durationSec: number;
  frameRate: number;
  planF0: number[];
  notes: RollNote[];
  singable: { lowMidi: number; highMidi: number; source?: 'cache' | 'default' } | null;
  t0: number;
  t1: number;
  selection: { a: number; b: number } | null;
  playheadSec: number;
  showPlayhead: boolean;
  palette: MixerPalette;
  /** 未重唱的改动片段（秒）与整首待重唱标记。 */
  pendingRanges?: Array<{ a: number; b: number }>;
  pendingWhole?: boolean;
}

/** 整首缩略图：全曲音符 / 目标曲线、当前视口窗口、选区与播放头。 */
export function renderOverview(g: CanvasRenderingContext2D, input: OverviewRender): void {
  const { width, height, durationSec, planF0, notes, palette } = input;
  g.clearRect(0, 0, width, height);
  g.fillStyle = palette.overviewBg;
  g.fillRect(0, 0, width, height);
  const duration = Math.max(0.1, durationSec);
  const xOf = (sec: number): number => (Math.max(0, Math.min(duration, sec)) / duration) * width;
  const yOfMidi = (m: number): number => 4 + Math.min(height - 12, Math.max(0, ((MIDI_HI - m) / (MIDI_HI - MIDI_LO)) * (height - 14)));

  for (const note of notes) {
    const x = xOf(note.startSec);
    const w = Math.max(1, xOf(note.endSec) - x);
    const reliableBand = Boolean(input.singable && input.singable.source !== 'default');
    g.fillStyle = noteOutOfRange(note.midi, reliableBand ? input.singable : null) ? palette.overviewOut : palette.overviewNote;
    g.fillRect(x, yOfMidi(Math.round(note.midi)), w, 4);
  }

  if (planF0.length) {
    const rate = input.frameRate > 0 ? input.frameRate : 100;
    g.strokeStyle = palette.overviewLine;
    g.lineWidth = 1;
    g.beginPath();
    let pen = false;
    for (let x = 0; x < width; x += 1) {
      const frame = Math.min(planF0.length - 1, Math.floor((x / Math.max(1, width)) * duration * rate));
      const hz = planF0[Math.max(0, frame)] ?? 0;
      if (!(hz > 0)) { pen = false; continue; }
      const y = yOfMidi(midiOf(hz)) + 2;
      if (pen) g.lineTo(x + 0.5, y);
      else g.moveTo(x + 0.5, y);
      pen = true;
    }
    g.stroke();
  }

  if (input.selection) {
    const xa = xOf(Math.min(input.selection.a, input.selection.b));
    const xb = xOf(Math.max(input.selection.a, input.selection.b));
    g.fillStyle = palette.overviewSelect;
    g.fillRect(xa, 0, Math.max(1, xb - xa), height);
  }

  const wx = xOf(input.t0);
  const ww = Math.max(2, xOf(input.t1) - wx);
  g.fillStyle = palette.overviewWindow;
  g.fillRect(wx, 0, ww, height);
  g.strokeStyle = palette.overviewWindowStroke;
  g.lineWidth = 1;
  g.strokeRect(Math.round(wx) + 0.5, 0.5, Math.max(1, Math.round(ww)), height - 1);

  // 未重唱的改动片段：整首缩略图同步标成琥珀色（底部横条 + 淡色覆盖）
  for (const range of input.pendingRanges ?? []) {
    const xa = xOf(range.a);
    const xb = xOf(range.b);
    if (xb - xa < 0.5) continue;
    g.fillStyle = PENDING_FILL;
    g.fillRect(xa, 0, Math.max(1, xb - xa), height);
    g.fillStyle = PENDING_BAR;
    g.fillRect(xa, Math.max(0, height - 4), Math.max(1, xb - xa), 4);
  }
  if (input.pendingWhole) {
    g.fillStyle = PENDING_BAR;
    g.fillRect(0, Math.max(0, height - 4), width, 4);
  }

  if (input.showPlayhead) {
    const px = Math.round(xOf(input.playheadSec)) + 0.5;
    g.strokeStyle = palette.playhead;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(px, 0);
    g.lineTo(px, height);
    g.stroke();
  }
}
