/**
 * 浏览器端面板：`service`（状态 / 一键安装 / 日志尾部）、`convert`（上传 → 试听 → 落盘）、
 * `voices`（列表 / 导入 / 设为默认）。三个面板的数据都走 `ctx.invoke`，定时拉一次状态。
 *
 * 上传的音频只在浏览器与本地 World 之间走：base64 进 `convert`，回的是 `$binary`，
 * 不经 gpt-sovits、也不联网。
 */
import type { WebUiClientBundle, WebUiPanel, WebUiPanelContext, WebUi, Disposable } from 'cortico/web/shared/client-panel.ts';
import { panelText } from './text.ts';
import { mountMixer } from './mixer/panel.ts';
import { isMixerHash, mixerSessionFromHash, mixerUrl } from './mixer/route.ts';
import { abRange, abSeek, carryPosition } from './ab.ts';
import { actionNeedsSource, coverAction, coverDirty, type CoverAction, type CoverParams } from './dirty.ts';
import { pitchInputLocked, type PitchMode } from './pitch-mode.ts';
import {
  createAutoSaver,
  createCurveHistory,
  createFrameScheduler,
  curveDirty,
  hasEditedCurve,
  isTextEntryTarget,
  type SaveStatus,
} from './pitch-edit.ts';
import { bucketRect, paginate, segmentWindow, viewX, waveAxisTicks, wheelHitsWave, zoomView } from './preview.ts';
import {
  TRANSPOSE_CENTS_DRAG_STEP,
  TRANSPOSE_CENTS_MAX,
  TRANSPOSE_CENTS_MIN,
  clampTransposeCents,
  composeF0,
  detectNotes,
  paintF0,
  restoreF0Range,
  snapTransposeCents,
  transposeF0,
  type PitchAnalysis,
  type PitchNote,
} from '../pitch.ts';
import type { RvcChunkMode } from '../config.ts';
import './style.css';

/** 本地版本的 `toDisposable`：浏览器 bundle 只允许 import type 框架，运行时要自带。 */
function disposable(cleanup: () => void): Disposable {
  let done = false;
  return { dispose() { if (!done) { done = true; cleanup(); } } };
}

/** 保护清辅音：面板按 0–100% 显示，内部、配置与接口仍用 0–1。 */
function protectPercent(value: number | undefined, fallback = 0.33): number {
  return Math.round((value ?? fallback) * 100);
}
function protectValue(input: string | number): number {
  const n = Number(input);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n / 100)) : 0.33;
}

let enginePopupEl: HTMLDivElement | null = null;
let enginePopupTimer: Disposable | null = null;

/** 引擎未就绪时点按钮弹出的居中浮层小窗，像弹窗一样，不挡操作、自动淡出。 */
function showEngineStartingPopup(ctx: WebUiPanelContext, text: string): void {
  enginePopupEl?.remove();
  enginePopupTimer?.dispose();
  const el = document.createElement('div');
  el.className = 'rvc-popup';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.textContent = text;
  ctx.root.append(el);
  enginePopupEl = el;
  enginePopupTimer = ctx.timeout(() => {
    if (enginePopupEl !== el) return;
    el.classList.add('is-leaving');
    ctx.timeout(() => {
      el.remove();
      if (enginePopupEl === el) enginePopupEl = null;
    }, 220);
  }, 1500);
}

interface JobState {
  phase: 'absent' | 'working' | 'ready' | 'error';
  done?: number;
  total?: number;
  detail?: string | null;
}
interface ConvertDone {
  at: number;
  ms: number;
  bytes: number;
  savedPath: string | null;
  voice: string;
  format: string;
}
interface CoverDone extends ConvertDone {
  stages?: { separate?: number; dereverb?: number; convert?: number; mix?: number };
  peakScale?: number;
  clipMode?: 'limit' | 'scale';
  limitDb?: number;
  sessionId?: string;
  /** 这次实际用的分离档：`mel_band` 为高质量，`mdx` 为默认。 */
  separator?: 'mel_band' | 'mdx';
  /** 高质量档没跑成（下载/显存/加载失败）时回退默认档的原因。 */
  separatorNote?: string;
  /** 分离后人声的活跃占比（0..1，只提示不拦截）。 */
  activeRatio?: number;
  /** 自动定调：选了什么调、移了几个半音、伴奏怎么跟、依据的沙哑度。 */
  autoKey?: {
    applied: boolean;
    key: number;
    shift: number;
    backingShift: number;
    medianHz: number;
    score: number | null;
    notes?: number;
    tableSource?: string;
    note?: string;
    ms?: number;
  };
  /** 勾了「完成后保存到翻唱库」并成功时的结果。 */
  library?: { id: string; title: string; kind: 'clean' | 'cover'; file: string; duplicate: boolean };
  /** 勾了入库但失败的原因。 */
  libraryError?: string;
  /** 这次是否实际去了混响，以及强度 / 耗时 / 跳过原因。 */
  dereverb?: boolean;
  dereverbStrength?: number;
  dereverbMs?: number;
  dereverbNote?: string;
}
interface BiliCandidate {
  bvid: string;
  title: string;
  author: string;
  durationSec: number;
  play: number;
  score?: number;
  /** 标题与歌名的匹配级别；partial 表示标题只是包含这个词。 */
  matchLevel?: 'exact' | 'suffix' | 'partial' | 'none';
  /** 标题里认出来的歌手，用来区分同名曲。 */
  artist?: string;
  /** 候选风险标签：partial / bad-title / clickbait / short / missing-qualifier / overlong / multi-part:N 等。 */
  warnings?: string[];
  /** 多 P 合集的分 P 数；>1 时候选需要展开选分 P。 */
  partCount?: number;
  /** 分 P 列表（最多后端返回的全部；面板只展示前 20 条）。 */
  pages?: Array<{ cid: number; page: number; part: string; durationSec: number; overlong?: boolean }>;
  /** 用户选中的分 P 序号（1 起）与 cid，回传给 biliCover 只下载这一 P。 */
  p?: number;
  cid?: number;
}
interface BiliPickResp {
  confident: boolean;
  reason: string;
  candidates: BiliCandidate[];
  /** 被判定为单 P 超长、直接跳过的条数。 */
  skippedOverlong?: number;
  diag?: {
    tier: number;
    keyword: string;
    filtered: number;
    attempts: Array<{ tier: number; keyword: string; hits: number; relevant: number }>;
  };
}
interface MixDone {
  at: number;
  ms: number;
  bytes: number;
  savedPath: string | null;
  format: string;
  peakScale?: number;
  clipMode?: 'limit' | 'scale';
  limitDb?: number;
}
interface RangeDone {
  at: number;
  ms: number;
  bytes: number;
  savedPath: string | null;
  format: string;
  start: number;
  end: number;
  pitch: number;
  /** 编辑有值、但新检测判为清音、仍被强制保留的帧数；0 或缺失时不提示。 */
  forcedFrames?: number;
}
interface MasterDone extends MixDone {
  targetLufs: number;
  ceilingDb: number;
  inputLufs: number;
  inputTruePeakDb: number;
  outputLufs: number;
  outputTruePeakDb: number;
  gainDb: number;
  limitedDb: number;
}
interface SessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  bytes: number;
  durationSec: number;
  voice: string;
  outputs: number;
  source: { file: string; bytes: number; name?: string } | null;
  outputFiles: Array<{ format: string; path: string; bytes: number; at: string; kind?: 'cover' | 'clean' }>;
  edited?: boolean;
}
interface SessionMix {
  vocalGainDb: number;
  instGainDb: number;
  rmsRatio: number;
  rmsFrozen: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  peakScale: number;
  clipMode?: 'limit' | 'scale';
  withBgm?: boolean;
  backGain?: number;
  dereverbStrength?: number;
}
interface RefineSession {
  id: string;
  engine: { kind: string; voice: string; modelSampleRate: number };
  source: { durationSec: number; inputPeak: number; format: string; name?: string; file?: string; bytes?: number };
  converted: {
    path: string;
    sampleRate: number;
    channels: number;
    defaults: { pitch: number; indexRate: number; protect: number; chunkMode?: RvcChunkMode; chunk?: boolean };
  };
  segments: Array<{
    id: string;
    start: number;
    end: number;
    revision: number;
    at: string;
    kind: string;
    params: { pitch: number; indexRate: number; protect: number };
    muted?: boolean;
    backup?: string;
    reverted?: boolean;
    revertedAt?: string;
  }>;
  mix: SessionMix;
  outputs: Array<{ format: string; path: string; at: string; kind?: 'cover' | 'clean'; pitch?: number }>;
  masters?: Array<{
    format: string; path: string; at: string; targetLufs: number;
    inputLufs: number; inputTruePeakDb: number; outputLufs: number; outputTruePeakDb: number;
    pitch?: number;
  }>;
}
interface PeaksResp {
  id?: string;
  sampleRate: number;
  frames: number;
  durationSec: number;
  buckets: number;
  min: number[];
  max: number[];
}
/** 会话里登记的成品：混音（outputs）或母带（masters）。`index` 是对应数组的下标。 */
interface SessionOutputFile {
  kind: 'output' | 'master';
  index: number;
  format: string;
  path: string;
  at: string;
  bytes: number;
  targetLufs?: number;
  mediaKind?: 'cover' | 'clean';
  pitch?: number;
}
/** 翻唱库列表：条目来自 World 的 `libraryState`，试听走 `libraryFile` 的 `$file`。 */
interface LibraryEntryView {
  id: string;
  kind: 'clean' | 'cover';
  title: string;
  file: string;
  bytes: number;
  durationSec: number;
  format: string;
  createdAt: string;
  sessionId?: string;
  voice?: string;
  mastered?: boolean;
}
interface LibraryState {
  root: string;
  totalBytes: number;
  maxBytes: number;
  count: number;
  entries: LibraryEntryView[];
}
/** 入库目标：会话成品（outputs）或母带（masters），index 为其在对应数组里的下标。 */
interface LibraryTarget {
  media: 'output' | 'master';
  index: number;
  format: string;
  /** 跟随所选版本的类型；旧成品按文件名兜底。 */
  kind: 'cover' | 'clean';
}
interface RefineState {
  root: string;
  keep: boolean;
  days: number;
  maxGb: number;
  active: string | null;
  sessions: SessionSummary[];
  session: RefineSession | null;
  /** 当前会话的成品清单（混音 + 母带，时间升序）；旧版 World 没有这个字段。 */
  files?: SessionOutputFile[];
  cleaned?: number;
  freed?: number;
}
interface FfmpegState {
  phase: 'absent' | 'working' | 'ready' | 'error' | 'incomplete';
  version: string | null;
  path: string | null;
  source: 'installed' | 'runtime' | 'path' | null;
  /** 自装目录这一份从哪个下载源装上的；老版本 World 没有这个字段。 */
  origin?: 'modelscope' | 'ghfast' | 'gh-proxy' | 'github' | 'other' | null;
  missing: string[];
  detail: string | null;
  done: number;
  total: number;
}

interface PanelState {
  phase: 'stopped' | 'starting' | 'ready' | 'error';
  ready: boolean;
  device: string | null;
  model: string | null;
  startMs: number | null;
  queue: number;
  port: number | null;
  detail: string;
  tail: string[];
  uvr5: boolean;
  /** 高质量分离权重（Mel-Band RoFormer）的下载状态；默认档不需要。 */
  melband: JobState;
  /** 拆主唱权重（bs_roformer_karaoke_anvuew）的下载状态；开关关闭时不需要。 */
  karaoke: JobState;
  /** 去混响权重（dereverb_bs_roformer_anvuew_sdr_22.5050）的下载状态；开关关闭时不需要。 */
  dereverb: JobState;
  /** 配置里是否选了高质量分离档。 */
  highSeparator: boolean;
  venv: JobState;
  /** ffmpeg 三件套的检测与一键安装进度；老版本 World 没有这个字段。 */
  ffmpeg?: FfmpegState;
  uvr: JobState;
  install: JobState;
  voiceCount: number;
  defaultVoice: string;
  /** 当前播放音量 0–100；老版本 World 可能没有这个字段。 */
  volume?: number;
  /** 配置里的初始值；老版本 World 可能没有这个字段。 */
  defaults?: {
    singKind: 'clean' | 'cover';
    panelKind: 'clean' | 'cover';
    outputFormat?: 'wav' | 'mp3';
    clipMode?: 'limit' | 'scale';
    saveToLibrary: boolean;
    keepSource: boolean;
    /** 上次成功用过的推理参数；老版本 World 可能没有这三项。 */
    pitch?: number;
    indexRate?: number;
    protect?: number;
    /** 三个常用开关的全局默认；老版本 World 可能没有这三项。 */
    splitLead?: boolean;
    dereverb?: boolean;
    autoKey?: boolean;
    /** 音高控件上次拨到的模式：自动 / 手动。 */
    pitchMode?: 'auto' | 'manual';
    /** 选段重跑的音高跟踪器初值；老版本 World 没有这一项。 */
    f0Method?: 'rmvpe' | 'sw2';
    /** 翻唱页输出保护 / 高音修复的初值：上次拨动的选择优先，没有存储时是配置值；老版本 World 可能没有。 */
    breathGuard?: boolean;
    highGuard?: boolean;
    highRescue?: boolean;
    f0OctaveFix?: boolean;
    /** 长音频三态默认；老版本 World 没有这一项。 */
    chunkMode?: RvcChunkMode;
    /** 和声音量与去混响强度的全局默认；老版本 World 可能没有。 */
    backGain?: number;
    dereverbStrength?: number;
  };
  lastConvert: ConvertDone | null;
  lastCover: CoverDone | null;
  lastMix: MixDone | null;
  lastRange: RangeDone | null;
  lastMaster: MasterDone | null;
  job: { kind: 'convert' | 'cover' | 'remix' | 'range' | 'master'; at: number; phase: 'working' | 'done' | 'error'; detail: string; error?: string; ms?: number } | null;
  resultReady: boolean;
}
interface JobResult {
  mime?: string;
  base64?: string;
  savedPath?: string | null;
  ms?: number;
  error?: string;
}
interface StorageItem {
  id: string;
  bytes: number;
  shared: boolean;
}

/** base64 → Blob：后台任务的结果从 `takeResult` 拿回来，不再用 `invokeBinary`。 */
function blobFromBase64(base64: string, mime: string): Blob {
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}
interface VoiceRow {
  name: string;
  bytes: number;
  index: number | null;
  /** 权重自带的音高分箱行数；sidecar 未生成时为 null。 */
  bin?: number | null;
  /** 分箱音高上限 Hz；未知为 null。 */
  f0Max?: number | null;
  /** 自动定调表来源：实测缓存 / 内置兜底。 */
  hoarseSource?: 'measured' | 'fallback';
  /** 后台体检状态：实测 / 兜底 / 体检中 / 失败（失败时用兜底）。 */
  hoarseState?: 'measured' | 'fallback' | 'measuring' | 'failed';
  hoarseError?: string;
}

/** 权重类型标签：360 bin 权重比上游默认的 256 bin 覆盖更高音域。 */
const binTag = (v: VoiceRow): string => (v.bin ? ` · ${v.bin} bin` : '');
interface VoicesResp {
  voices: VoiceRow[];
}
interface ImportResp {
  error?: string;
  name?: string;
  voices?: VoiceRow[];
  removed?: string[];
}

type Tone = 'on' | 'off' | 'warn' | 'bad';

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 大块二进制转 base64：分块拼，别把整个文件塞进一次调用。 */
function toBase64(buf: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 面板里选过的音色；刷新/切页后仍然保留。空串表示「默认」。 */
const PANEL_VOICE_KEY = 'rvc.panel.voice';
function savedPanelVoice(): string | null {
  try { return localStorage.getItem(PANEL_VOICE_KEY); } catch { return null; }
}
function savePanelVoice(value: string): void {
  try { localStorage.setItem(PANEL_VOICE_KEY, value); } catch { /* 隐私模式等忽略 */ }
}

const toneOf = (phase: string): Tone =>
  phase === 'ready' ? 'on' : phase === 'working' || phase === 'starting' ? 'warn' : phase === 'error' ? 'bad' : 'off';

/** Fisher–Yates：翻唱库的「随机」只洗一次，轮询刷新不重排。 */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** 相位 → 通用文案键；未知值按「未安装」显示。 */
type PhaseKey = 'ready' | 'starting' | 'stopped' | 'error' | 'absent' | 'working';
const phaseKey = (phase: string): PhaseKey =>
  phase === 'ready' || phase === 'starting' || phase === 'stopped' || phase === 'error' || phase === 'working' ? phase : 'absent';

/** 状态行：名字 + 标签 + 说明 + 操作。 */
function row(host: HTMLElement, ui: WebUi, name: string): { pill: HTMLSpanElement; detail: HTMLElement; acts: HTMLElement } {
  const line = ui.h('div', 'rvc-row');
  const label = ui.h('span', 'rvc-name', name);
  const pill = ui.pill('', 'plain');
  const detail = ui.h('span', 'rvc-detail');
  const acts = ui.h('span', 'rvc-acts');
  line.append(label, pill, detail, acts);
  host.append(line);
  return { pill, detail, acts };
}

function setPill(el: HTMLSpanElement, text: string, tone: Tone): void {
  el.textContent = text;
  el.dataset.tone = tone;
}

/** 按 value 重建下拉；值没变时不动，避免每次轮询把用户的选择重置。 */
function fillSelect(ui: WebUi, select: HTMLSelectElement, items: Array<{ value: string; label: string }>): void {
  const same = select.options.length === items.length && items.every((o, i) => {
    const option = select.options[i];
    return option?.value === o.value && option?.textContent === o.label;
  });
  if (same) return;
  const keep = select.value;
  select.textContent = '';
  for (const item of items) {
    const opt = ui.h('option', null, item.label);
    opt.value = item.value;
    select.append(opt);
  }
  if (items.some((o) => o.value === keep)) select.value = keep;
}

/**
 * 自定义滑杆轨道：把已填充比例写成 CSS 变量。
 * 原生 accent-color 在 100% 时滑块右侧还会留一截灰色轨道，看起来「没顶满」；
 * 自己画轨道就能让填充一直铺到右端。
 */
function syncSliderFill(input: HTMLInputElement): void {
  const min = Number(input.min) || 0;
  const max = Number(input.max) || 100;
  const value = Math.max(min, Math.min(max, Number(input.value) || 0));
  input.style.setProperty('--rvc-fill', `${max > min ? ((value - min) / (max - min)) * 100 : 0}%`);
}

// ---------------------------------------------------------------------------
// 服务
// ---------------------------------------------------------------------------

const servicePanel: WebUiPanel = {
  mount(ctx) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    let state: PanelState | null = null;
    let expanded = false;

    const call = async (method: string, args?: unknown[]): Promise<void> => {
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        render(await ctx.invoke<PanelState>(method, args));
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    };

    const sheet = ui.section(t.serviceTitle, t.serviceHint);
    const engineRow = row(sheet, ui, t.rowEngine);
    const depsRow = row(sheet, ui, t.rowDeps);
    const ffmpegRow = row(sheet, ui, t.rowFfmpeg);
    const weightsRow = row(sheet, ui, t.rowWeights);
    const uvrRow = row(sheet, ui, t.rowUvr);
    const melbandRow = row(sheet, ui, t.rowMelband);
    const karaokeRow = row(sheet, ui, t.rowKaraoke);
    const dereverbRow = row(sheet, ui, t.rowDereverb);
    const voiceRow = row(sheet, ui, t.rowVoice);
    const apiRow = row(sheet, ui, t.rowApi);

    // 播放音量：滑杆直接调 World，正在播的歌会在原位置按新音量重开。
    const volumeWrap = ui.h('div', 'rvc-slider');
    const volumeInput = ui.input({ value: '100' });
    volumeInput.type = 'range';
    volumeInput.min = '0';
    volumeInput.max = '100';
    volumeInput.step = '1';
    const volumeReadout = ui.h('span', 'rvc-slider-value', '100');
    volumeWrap.append(volumeInput, volumeReadout);
    syncSliderFill(volumeInput);
    const volumeField = ui.field(t.rowVolume, volumeWrap);
    sheet.append(volumeField);
    let volumeTimer: Disposable | null = null;
    volumeInput.addEventListener('input', () => {
      volumeReadout.textContent = volumeInput.value;
      syncSliderFill(volumeInput);
      volumeTimer?.dispose();
      volumeTimer = ctx.timeout(() => {
        volumeTimer = null;
        void (async () => {
          try {
            render(await ctx.invoke<PanelState>('setVolume', [Number(volumeInput.value)]));
          } catch (err) {
            msg.textContent = errText(err);
            msg.classList.add('bad');
          }
        })();
      }, 150);
    });

    // 可选分离档（高质量 / 拆主唱 / 去混响）：各自有下载、取消、卸载与进度。
    function weightControls(
      id: 'melband' | 'karaoke' | 'dereverb',
      uninstallLabel: string,
    ): { download: HTMLButtonElement; cancel: HTMLButtonElement; remove: HTMLButtonElement; disarm: () => void } {
      let armed = false;
      const download = ui.button(t.sepDownload, { size: 'sm', onClick: () => void call('downloadSeparator', [id]) });
      const cancel = ui.button(t.cancel, { size: 'sm', onClick: () => void call('cancelSeparator', [id]) });
      const remove = ui.button(uninstallLabel, {
        size: 'sm',
        onClick: () => {
          void (async () => {
            if (!armed) {
              armed = true;
              msg.textContent = t.storeConfirmHint;
              msg.classList.remove('bad');
              remove.textContent = t.storeConfirm;
              return;
            }
            armed = false;
            remove.textContent = uninstallLabel;
            try {
              render(await ctx.invoke<PanelState>('removeSeparator', [id]));
              msg.textContent = t.storeRemoved;
            } catch (err) {
              msg.textContent = errText(err);
              msg.classList.add('bad');
            }
          })();
        },
      });
      return { download, cancel, remove, disarm: () => { armed = false; remove.textContent = uninstallLabel; } };
    }
    const melbandActs = weightControls('melband', t.melbandUninstall);
    melbandRow.acts.append(melbandActs.download, melbandActs.cancel, melbandActs.remove);
    const karaokeActs = weightControls('karaoke', t.melbandUninstall);
    karaokeRow.acts.append(karaokeActs.download, karaokeActs.cancel, karaokeActs.remove);
    const dereverbActs = weightControls('dereverb', t.melbandUninstall);
    dereverbRow.acts.append(dereverbActs.download, dereverbActs.cancel, dereverbActs.remove);
    const sepBar = ui.progress({ tone: 'warn' });
    sepBar.el.hidden = true;
    const karaokeBar = ui.progress({ tone: 'warn' });
    karaokeBar.el.hidden = true;
    const dereverbBar = ui.progress({ tone: 'warn' });
    dereverbBar.el.hidden = true;

    const uvr5Warn = ui.msgline(t.uvr5Off, true);
    const bar = ui.progress({ tone: 'warn' });
    bar.el.hidden = true;
    sheet.append(sepBar.el, karaokeBar.el, dereverbBar.el, bar.el, uvr5Warn, ui.h('div', 'rvc-detail', t.sepHint), ui.h('div', 'rvc-detail', t.voiceNotice));

    const installBtn = ui.button(t.install, { variant: 'primary', size: 'sm', onClick: () => void call('install') });
    const cancelBtn = ui.button(t.cancel, { size: 'sm', onClick: () => void call('cancel') });
    const restartBtn = ui.button(t.restart, { size: 'sm', onClick: () => void call('restart') });
    const startBtn = ui.button(t.startEngine, { variant: 'primary', size: 'sm', onClick: () => void call('start') });
    const stopBtn = ui.button(t.stopEngine, { size: 'sm', onClick: () => void call('stop') });
    const acts = ui.actions();
    acts.append(installBtn, cancelBtn, restartBtn, startBtn, stopBtn);

    const log = ui.h('pre', 'rvc-log');
    log.hidden = true;
    const logToggle = ui.button(t.showLog, {
      size: 'sm',
      onClick: () => {
        expanded = !expanded;
        logToggle.textContent = expanded ? t.hideLog : t.showLog;
        log.hidden = !expanded;
        if (expanded && state) log.textContent = state.tail.join('\n');
      },
    });

    // 占用与清理：列 RVC 自己的文件与可释放空间；共享运行时只显示、不提供卸载。
    const store = ui.section(t.storageTitle, t.storageHint);
    const storeList = ui.h('div');
    const storeTotal = ui.h('div', 'rvc-detail');
    store.append(storeList, storeTotal);

    let armed: string | null = null;
    const storeNames: Record<string, string> = {
      runtime: t.storeRuntime,
      venv: t.storeVenv,
      assets: t.storeAssets,
      voices: t.storeVoices,
      uvr5: t.storeUvr,
      sessions: t.storeSessions,
    };

    function renderStorage(items: StorageItem[]): void {
      storeList.textContent = '';
      let free = 0;
      for (const item of items) {
        const line = row(storeList, ui, storeNames[item.id] ?? item.id);
        setPill(line.pill, ui.fmt.bytes(item.bytes), item.shared ? 'warn' : 'off');
        if (item.shared) {
          line.detail.textContent = t.storeShared;
          continue;
        }
        free += item.bytes;
        const btn = ui.button(armed === item.id ? t.storeConfirm : t.storeUninstall, {
          size: 'sm',
          onClick: () => void remove(item.id),
        });
        line.acts.append(btn);
      }
      storeTotal.textContent = `${t.storeFree} ${ui.fmt.bytes(free)}`;
    }

    async function loadStorage(): Promise<void> {
      try {
        const res = await ctx.invoke<{ items: StorageItem[] }>('storage');
        renderStorage(res.items ?? []);
      } catch (err) {
        storeTotal.textContent = errText(err);
      }
    }

    /** 两段式卸载：第一次点只进入「确认」，再点一次才真的删。 */
    async function remove(id: string): Promise<void> {
      if (armed !== id) {
        armed = id;
        msg.textContent = t.storeConfirmHint;
        msg.classList.remove('bad');
        await loadStorage();
        return;
      }
      armed = null;
      msg.textContent = '';
      try {
        const res = await ctx.invoke<PanelState & { storage?: StorageItem[] }>('uninstall', [id]);
        render(res);
        if (res.storage) renderStorage(res.storage);
        msg.textContent = t.storeRemoved;
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
      await loadStorage();
    }

    ctx.root.append(sheet, acts, logToggle, log, store, msg);
    void loadStorage();

    /** 可选分离权重行：标签、进度、按钮显隐都按任务状态更新。 */
    function renderWeight(
      target: { pill: HTMLSpanElement; detail: HTMLElement },
      job: JobState,
      actions: { download: HTMLButtonElement; cancel: HTMLButtonElement; remove: HTMLButtonElement; disarm: () => void },
      progress: { el: HTMLElement; setValue: (done: number, total: number) => void },
      line: (downloaded: boolean) => string,
    ): void {
      const ready = job.phase === 'ready';
      setPill(
        target.pill,
        job.phase === 'working'
          ? `${t.working} ${job.total ? `${Math.round((job.done ?? 0) / job.total * 100)}%` : ''}`
          : t[phaseKey(job.phase)],
        toneOf(job.phase),
      );
      target.detail.textContent = job.detail
        ?? (job.phase === 'working'
          ? `${ui.fmt.bytes(job.done)} / ${ui.fmt.bytes(job.total)}`
          : line(ready));
      actions.download.hidden = job.phase === 'working' || ready;
      actions.cancel.hidden = job.phase !== 'working';
      actions.remove.hidden = !ready;
      if (!ready) actions.disarm();
      progress.el.hidden = job.phase !== 'working';
      if (job.phase === 'working') progress.setValue(job.done ?? 0, job.total || 1);
    }

    function render(s: PanelState): void {
      state = s;
      if (s.volume != null && document.activeElement !== volumeInput) {
        volumeInput.value = String(s.volume);
        volumeReadout.textContent = String(s.volume);
        syncSliderFill(volumeInput);
      }
      const busy = s.venv.phase === 'working' || s.install.phase === 'working' || s.ffmpeg?.phase === 'working';
      // 引擎
      const running = s.phase === 'ready' || s.phase === 'starting';
      setPill(engineRow.pill, t[phaseKey(s.phase)], toneOf(s.phase));
      const who = [s.device, s.model].filter(Boolean).join(' · ');
      const started = s.phase === 'ready' && s.startMs ? t.startedIn(Math.round(s.startMs / 1000)) : '';
      engineRow.detail.textContent = [who || s.detail, started].filter(Boolean).join(' · ');
      restartBtn.disabled = s.phase === 'starting' || busy;
      // 未跑着（或启动中）时给「启动」；跑着时给「停止」——用户自行启停，装依赖期间不让点。
      startBtn.hidden = running;
      startBtn.disabled = busy;
      stopBtn.hidden = !running;
      // 依赖（派生 venv）
      setPill(depsRow.pill, t[phaseKey(s.venv.phase)], toneOf(s.venv.phase));
      depsRow.detail.textContent = s.venv.detail ?? (s.venv.phase === 'ready' ? '' : t.depsAbsent);
      // ffmpeg：必装项，检测覆盖项目运行时目录与系统 PATH；一键安装会把它一起装好。
      const ff = s.ffmpeg;
      const ffSource = ff?.source === 'installed' ? t.ffmpegSourceInstalled
        : ff?.source === 'runtime' ? t.ffmpegSourceRuntime
          : ff?.source === 'path' ? t.ffmpegSourcePath : '';
      // 自装时再标一个下载来源（魔搭优先），复用共享运行时 / PATH 时没有这一项。
      const ffOrigin = ff?.origin === 'modelscope' ? t.ffmpegOriginModelscope
        : ff?.origin === 'ghfast' ? t.ffmpegOriginGhfast
          : ff?.origin === 'gh-proxy' ? t.ffmpegOriginGhProxy
            : ff?.origin === 'github' ? t.ffmpegOriginGithub
              : ff?.origin === 'other' ? t.ffmpegOriginOther : '';
      if (!ff || ff.phase === 'absent') {
        setPill(ffmpegRow.pill, t.absent, 'off');
        ffmpegRow.detail.textContent = ff?.detail ?? t.ffmpegAbsentHint;
      } else if (ff.phase === 'working') {
        setPill(
          ffmpegRow.pill,
          `${t.working} ${ff.total ? `${Math.round((ff.done ?? 0) / ff.total * 100)}%` : ''}`,
          'warn',
        );
        ffmpegRow.detail.textContent = ff.detail ?? `${ui.fmt.bytes(ff.done ?? 0)} / ${ui.fmt.bytes(ff.total)}`;
      } else if (ff.phase === 'incomplete') {
        setPill(ffmpegRow.pill, t.incomplete, 'warn');
        ffmpegRow.detail.textContent = [t.ffmpegMissing(ff.missing), ffSource, ffOrigin, ff.path]
          .filter(Boolean).join(' · ');
      } else if (ff.phase === 'error') {
        setPill(ffmpegRow.pill, t.error, 'bad');
        ffmpegRow.detail.textContent = ff.detail ?? t.ffmpegAbsentHint;
      } else {
        setPill(ffmpegRow.pill, t.ready, 'on');
        ffmpegRow.detail.textContent = [ff.version, ffSource, ffOrigin, ff.path].filter(Boolean).join(' · ');
      }
      // 权重
      setPill(
        weightsRow.pill,
        s.install.phase === 'working' ? `${t.working} ${s.install.total ? `${Math.round((s.install.done ?? 0) / s.install.total * 100)}%` : ''}` : t[phaseKey(s.install.phase)],
        toneOf(s.install.phase),
      );
      weightsRow.detail.textContent = s.install.detail ?? `${ui.fmt.bytes(s.install.done)} / ${ui.fmt.bytes(s.install.total)}`;
      bar.el.hidden = s.install.phase !== 'working';
      if (s.install.phase === 'working') bar.setValue(s.install.done ?? 0, s.install.total || 1);
      // 分离模型：默认 Inst_HQ_3 + 可选的高质量 Mel-Band；两个都在位时状态写「两个」。
      const defaultReady = s.uvr.phase === 'ready';
      const highReady = s.melband.phase === 'ready';
      const bothReady = defaultReady && highReady;
      setPill(
        uvrRow.pill,
        bothReady
          ? t.sepBoth
          : s.uvr.phase === 'working' ? `${t.working} ${s.uvr.total ? `${Math.round((s.uvr.done ?? 0) / s.uvr.total * 100)}%` : ''}` : t[phaseKey(s.uvr.phase)],
        bothReady ? 'on' : toneOf(s.uvr.phase),
      );
      uvrRow.detail.textContent = bothReady
        ? t.sepBothDetail
        : s.uvr.detail ?? `${ui.fmt.bytes(s.uvr.done)} / ${ui.fmt.bytes(s.uvr.total)}`;
      renderWeight(melbandRow, s.melband, melbandActs, sepBar,
        (downloaded) => t.weightLine(downloaded, '871 MB', 'HuggingFace KimberleyJSN/melbandroformer'));
      renderWeight(karaokeRow, s.karaoke, karaokeActs, karaokeBar,
        (downloaded) => t.weightLine(downloaded, '195 MB', 'HuggingFace anvuew/karaoke_bs_roformer'));
      renderWeight(dereverbRow, s.dereverb, dereverbActs, dereverbBar,
        (downloaded) => t.weightLine(downloaded, '195 MB', 'ModelScope pymss-project'));
      const allReady = s.venv.phase === 'ready' && s.install.phase === 'ready' && s.ffmpeg?.phase === 'ready';
      installBtn.textContent = allReady ? t.install : t.installSize(ui.fmt.bytes(s.install.total ?? 0));
      installBtn.disabled = busy || allReady;
      cancelBtn.hidden = !busy;
      // 音色
      setPill(voiceRow.pill, s.voiceCount ? t.voicesCount(s.voiceCount) : t.noVoice, s.voiceCount ? 'on' : 'off');
      voiceRow.detail.textContent = s.voiceCount ? t.voiceLabel(s.defaultVoice) : t.noVoiceHint;
      // 接口
      setPill(apiRow.pill, s.port ? t.apiOn(s.port) : t.apiOff, s.port ? 'on' : 'off');
      apiRow.detail.textContent = s.queue ? t.queueText(s.queue) : '';
      uvr5Warn.hidden = s.uvr5;
      if (expanded) log.textContent = s.tail.join('\n');
    }

    const refresh = async (): Promise<void> => {
      try { render(await ctx.invoke<PanelState>('state')); } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    ctx.interval(() => void refresh(), 1000);
  },
};

// ---------------------------------------------------------------------------
// 变声
// ---------------------------------------------------------------------------

const convertPanel: WebUiPanel = {
  mount(ctx) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    let state: PanelState | null = null;
    let file: File | null = null;
    let url: string | null = null;
    /** 推理三参数只在首帧套一次默认值，之后跟随用户在面板上的修改。 */
    let paramsInitialized = false;
    /** 面板选过的音色；首次渲染时套用，之后不覆盖用户当前选择。 */
    let voiceInitialized = false;
    /** 配置里的默认输出格式只在首帧套一次。 */
    let formatInitialized = false;
    const preferredVoice = savedPanelVoice();
    ctx.own(disposable(() => { if (url) URL.revokeObjectURL(url); }));

    const sheet = ui.section(t.convertTitle, t.convertHint);
    const fileInput = ui.input({});
    fileInput.type = 'file';
    fileInput.accept = 'audio/*,.wav,.flac,.mp3,.ogg,.m4a';
    const voiceSelect = ui.select({ options: [] });
    voiceSelect.addEventListener('change', () => savePanelVoice(voiceSelect.value));

    const pitch = ui.input({ type: 'number', value: '0' });
    pitch.min = '-24';
    pitch.max = '24';
    pitch.step = '1';
    const indexRate = ui.input({ type: 'number', value: '0.3' });
    indexRate.min = '0';
    indexRate.max = '1';
    indexRate.step = '0.05';
    const protect = ui.input({ type: 'number', value: '33' });
    protect.min = '0';
    protect.max = '100';
    protect.step = '1';
    const format = ui.select({ value: 'wav', options: [{ value: 'wav' }, { value: 'mp3' }] });
    const chunk = ui.select({
      value: 'silence',
      options: [
        { value: 'silence', label: t.chunkSilence },
        { value: 'fixed', label: t.chunkFixed },
        { value: 'full', label: t.chunkFull },
      ],
      // 三态是同一个设置：改了就写回配置，下次打开仍按这次的选择；旧 silenceChunk 不再读取。
      onChange: (value) => void ctx.setConfig('world:rvc:advanced', { 'worlds.rvc.chunkMode': value }),
    });

    const knobs = ui.h('div', 'rvc-grid');
    knobs.append(
      ui.field(t.pitch, pitch),
      ui.field(t.indexRate, indexRate),
      ui.field(t.protect, protect),
      ui.field(t.format, format),
      ui.field(t.chunkMode, chunk),
    );

    const paramHint = ui.h('div', 'rvc-detail');
    paramHint.hidden = true;
    const convertBtn = ui.button(t.convert, { variant: 'primary', size: 'sm', onClick: () => void run() });
    const acts = ui.actions();
    acts.append(convertBtn);

    sheet.append(
      ui.field(t.file, fileInput),
      ui.h('div', 'rvc-detail', t.fileHint),
      ui.field(t.voice, voiceSelect),
      knobs,
      paramHint,
      acts,
    );

    const audio = ui.h('audio', 'rvc-audio');
    audio.controls = true;
    audio.hidden = true;
    const resultLine = ui.h('div', 'rvc-detail');
    const dl = ui.h('a', 'btn sm', t.download);
    dl.hidden = true;

    ctx.root.append(sheet, audio, resultLine, dl, msg);

    fileInput.addEventListener('change', () => {
      file = fileInput.files?.[0] ?? null;
      msg.textContent = '';
      msg.classList.remove('bad');
      if (file) resultLine.textContent = `${file.name} · ${ui.fmt.bytes(file.size)}`;
    });

    function render(s: PanelState, voices: VoiceRow[]): void {
      state = s;
      // 「默认」是跟随配置/目录第一个的动态项，把实际音色带上，免得和下面的显式项看起来一样。
      const fallback = s.defaultVoice ? `${t.defaultVoice}（${t.voiceLabel(s.defaultVoice)}）` : t.defaultVoice;
      fillSelect(ui, voiceSelect, [{ value: '', label: fallback }, ...voices.map((v) => ({ value: v.name, label: t.voiceLabel(v.name) + binTag(v) }))]);
      if (!voiceInitialized) {
        voiceInitialized = true;
        voiceSelect.value = preferredVoice != null && (preferredVoice === '' || voices.some((v) => v.name === preferredVoice))
          ? preferredVoice
          : '';
      } else if (voiceSelect.value !== '' && !voices.some((v) => v.name === voiceSelect.value)) {
        voiceSelect.value = '';
      }
      if (!paramsInitialized) {
        paramsInitialized = true;
        const d = s.defaults;
        pitch.value = String(d?.pitch ?? 0);
        indexRate.value = String(d?.indexRate ?? 0.3);
        protect.value = String(protectPercent(d?.protect));
      }
      if (!formatInitialized && s.defaults?.outputFormat) {
        formatInitialized = true;
        format.value = s.defaults.outputFormat;
      }
      paramHint.hidden = !s.defaults;
      if (s.defaults) {
        paramHint.textContent = t.paramDefaults(
          s.defaults.pitch ?? 0,
          s.defaults.indexRate ?? 0.3,
          s.defaults.protect ?? 0.33,
        );
      }
      convertBtn.disabled = s.job?.phase === 'working';
      if (!s.ready && s.detail) msg.textContent = s.detail;
    }

    let tookResult = false;

    /** 引擎没开也能点：弹出「正在启动引擎」并拉起引擎，后面的请求会等它就绪。 */
    function startEngineIfNeeded(): void {
      if (state?.ready) return;
      showEngineStartingPopup(ctx, t.engineStarting);
      void ctx.invoke('start').catch(() => undefined);
    }

    async function run(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!file) { msg.textContent = t.pickFileFirst; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      tookResult = false;
      msg.textContent = t.converting;
      convertBtn.disabled = true;
      try {
        const base64 = toBase64(new Uint8Array(await file.arrayBuffer()));
        // 后台跑：这里立刻返回，用户可以切到别的页；结果由定时刷新取回。
        await ctx.invoke('convert', [file.name, base64, {
          voice: voiceSelect.value,
          pitch: Number(pitch.value),
          indexRate: Number(indexRate.value),
          protect: protectValue(protect.value),
          format: format.value,
          chunkMode: chunk.value as RvcChunkMode,
        }]);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
        convertBtn.disabled = state?.job?.phase === 'working';
      }
    }

    /** 轮询状态时把后台任务收尾：出错显示原因，完成就把音频取回来。 */
    async function settle(s: PanelState): Promise<void> {
      const job = s.job;
      if (!job || job.kind !== 'convert') return;
      if (job.phase === 'working') {
        msg.textContent = job.detail || t.converting;
        msg.classList.remove('bad');
        return;
      }
      if (tookResult) return;
      tookResult = true;
      if (job.phase === 'error') {
        msg.textContent = job.error || '转换失败';
        msg.classList.add('bad');
        return;
      }
      if (!s.resultReady) return;
      const r = await ctx.invoke<JobResult>('takeResult');
      if (r.error || !r.base64) {
        msg.textContent = r.error ?? '没有拿到音频';
        msg.classList.add('bad');
        return;
      }
      msg.textContent = '';
      const blob = blobFromBase64(r.base64, r.mime ?? 'audio/wav');
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      audio.src = url;
      audio.hidden = false;
      dl.href = url;
      dl.download = `rvc.${format.value}`;
      dl.hidden = false;
      const done = s.lastConvert;
      resultLine.textContent = done
        ? [t.convertDone(ui.fmt.duration(done.ms), ui.fmt.bytes(done.bytes)), done.savedPath ? t.saved(done.savedPath) : ''].filter(Boolean).join(' · ')
        : '';
    }

    const refresh = async (): Promise<void> => {
      try {
        const [s, v] = await Promise.all([ctx.invoke<PanelState>('state'), ctx.invoke<VoicesResp>('voices')]);
        render(s, v.voices ?? []);
        await settle(s);
      } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    ctx.interval(() => void refresh(), 3000);
  },
};

// ---------------------------------------------------------------------------
// 翻唱（整首歌）
// ---------------------------------------------------------------------------

const coverPanel: WebUiPanel = {
  mount(ctx) {
    // 调音台不占单独面板页签：宿主把带 `?mixer=<会话>` 的翻唱页挂到这里，直接呈现全屏调音台。
    const mixerSession = mixerSessionFromHash(window.location.hash);
    // 空选打开时 hash 是 `?mixer=`（参数存在、值为空），也必须挂调音台，否则会落回普通翻唱页。
    if (isMixerHash(window.location.hash)) {
      mountMixer(ctx, mixerSession);
      return;
    }
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    const rootHost: HTMLElement = ctx.root;
    let state: PanelState | null = null;
    /** 配置里的默认值只在第一次拿到状态时套用，之后保留用户本次的手动选择。 */
    let defaultsApplied = false;
    let pickedPath: string | null = null;
    let pickedName = '';
    let url: string | null = null;
    ctx.own(disposable(() => { if (url) URL.revokeObjectURL(url); }));

    const sheet = ui.section(t.coverTitle, t.coverHint);
    // 主表单是一个 .sectionhead；它自带的 margin 简写会盖掉宿主的自动水平边距，
    // 加个类把它拉回居中，见 style.css。
    sheet.classList.add('rvc-cover-main');
    // 整首歌几十 MB，走浏览器上传会撞到 World 的请求体上限（HTTP 413）。
    // 这里直接让宿主弹本机文件框，只把路径交给后端读取。
    const fileShell = ui.h('div', 'rvc-file');
    fileShell.tabIndex = 0;
    const fileBadge = ui.h('span', 'rvc-file-badge');
    const fileName = ui.h('span', 'rvc-file-name');
    const fileMeta = ui.h('span', 'rvc-file-meta');
    fileShell.append(fileBadge, fileName, fileMeta);
    fileShell.addEventListener('click', () => void chooseNative());
    fileShell.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        void chooseNative();
      }
    });
    const keepSource = ui.h('input') as HTMLInputElement;
    keepSource.type = 'checkbox';
    keepSource.checked = true;
    // 训完直接入库，省得再去「最近翻唱」里点保存；默认勾上。
    const toLibrary = ui.h('input') as HTMLInputElement;
    toLibrary.type = 'checkbox';
    toLibrary.checked = true;
    const sourceLine = ui.h('div', 'rvc-detail');
    const voiceSelect = ui.select({ options: [] });
    voiceSelect.addEventListener('change', () => savePanelVoice(voiceSelect.value));

    // B 站一键生成：歌名 → 搜索 → 下载 → 走现有按路径翻唱。
    const biliQuery = ui.input({ value: '' });
    biliQuery.type = 'search';
    biliQuery.placeholder = t.biliSongPlaceholder;
    const biliKind = ui.select({
      value: 'cover',
      options: [{ value: 'cover', label: t.biliKindCover }, { value: 'clean', label: t.biliKindClean }],
    });
    const biliBtn = ui.button(t.biliGenerate, { variant: 'primary', size: 'sm', onClick: () => void runBili() });
    const biliLine = ui.h('div', 'rvc-detail');
    const biliCandidates = ui.h('div', 'rvc-library');
    const biliRow = ui.h('div', 'rvc-grid');
    biliRow.append(ui.field(t.biliSong, biliQuery), ui.field(t.biliKind, biliKind));
    const biliActs = ui.actions();
    biliActs.append(biliBtn);
    // 候选「试听」：单独一个 audio，播放 B 站下载下来的原声；切歌 / 重搜前先停。
    const biliAudio = document.createElement('audio');
    biliAudio.hidden = true;
    let biliPreviewing = '';
    let biliAudioUrl = '';
    let biliPreviewSeq = 0;
    let lastBiliPick: BiliPickResp | null = null;
    biliAudio.addEventListener('ended', () => {
      stopBiliPreview();
      biliLine.textContent = '';
      if (lastBiliPick) renderBiliCandidates(lastBiliPick);
    });

    // 第一组：会重跑变声的参数。
    const pitch = ui.input({ type: 'number', value: '0' });
    pitch.min = '-24';
    pitch.max = '24';
    pitch.step = '1';
    // 自动定调与手动变调合成一个「音高」控件：两者显式互斥，自动时禁用数字输入。
    const pitchMode = ui.select({
      value: 'manual',
      options: [{ value: 'manual', label: t.pitchModeManual }, { value: 'auto', label: t.pitchModeAuto }],
      onChange: () => syncPitchMode(),
    });
    const pitchRow = ui.h('div', 'rvc-pitch-row');
    pitchRow.append(pitch, pitchMode);
    const pitchModeHint = ui.h('div', 'rvc-detail');
    const syncPitchMode = (): void => {
      const auto = pitchMode.value === 'auto';
      const busy = state?.job?.phase === 'working';
      // 原生 disabled 同时拦住上下键、滚轮与直接输入；class 只负责视觉。
      const locked = pitchInputLocked(pitchMode.value as PitchMode, busy);
      pitch.disabled = locked;
      pitch.classList.toggle('is-disabled', locked);
      const appliedAuto = state?.lastCover?.autoKey;
      pitchModeHint.textContent = auto
        ? appliedAuto?.applied
          ? t.autoKeyLine(appliedAuto.key, appliedAuto.backingShift, appliedAuto.score)
          : t.pitchAutoPending
        : t.pitchManualPending;
    };
    const indexRate = ui.input({ type: 'number', value: '0.3' });
    indexRate.min = '0';
    indexRate.max = '1';
    indexRate.step = '0.05';
    const protect = ui.input({ type: 'number', value: '33' });
    protect.min = '0';
    protect.max = '100';
    protect.step = '1';
    const chunk = ui.select({
      value: 'silence',
      options: [
        { value: 'silence', label: t.chunkSilence },
        { value: 'fixed', label: t.chunkFixed },
        { value: 'full', label: t.chunkFull },
      ],
      // 三态是同一个设置：改了就写回配置，下次打开仍按这次的选择；旧 silenceChunk 不再读取。
      onChange: (value) => void ctx.setConfig('world:rvc:advanced', { 'worlds.rvc.chunkMode': value }),
    });
    // 和声音量与去混响强度：本次请求级覆盖；首次翻唱写进 session.mix，重新混音可按请求再覆盖。
    const backGain = slider(t.coverBackGain, 0, 1, 0.05);
    const dereverbStrength = slider(t.coverDereverbStrength, 0, 1, 0.05);
    setSlider(backGain, 0.4);
    setSlider(dereverbStrength, 0.6);
    const inferKnobs = ui.h('div', 'rvc-grid');
    inferKnobs.append(
      ui.field(t.pitchModeLabel, pitchRow),
      ui.field(t.indexRate, indexRate),
      ui.field(t.protect, protect),
      backGain.field,
      dereverbStrength.field,
    );
    // 长音频收进「高级」折叠卡，主参数行只留每次都要调的变调/索引率/保护。
    const advancedSheet = ui.foldSheet('rvc-cover-advanced', {
      title: t.coverAdvancedTitle,
      desc: t.coverAdvancedHint,
      defaultOpen: false,
    });
    advancedSheet.body.append(ui.field(t.chunkMode, chunk));
    const paramHint = ui.h('div', 'rvc-detail');
    paramHint.hidden = true;

    // 第二组：只影响混音。首次出结果前隐藏，但仍参与「上次生效值」比对。
    const vocalGainDb = slider(t.vocalGain, -12, 12, 1);
    const instGainDb = slider(t.instGain, -12, 12, 1);
    const fadeIn = slider(t.fadeIn, 0, 10, 0.5);
    const fadeOut = slider(t.fadeOut, 0, 10, 0.5);
    const mixFormat = ui.select({ value: 'wav', options: [{ value: 'wav' }, { value: 'mp3' }] });
    const clipMode = ui.select({
      value: 'limit',
      options: [{ value: 'limit', label: t.clipLimit }, { value: 'scale', label: t.clipScale }],
    });
    const bgmMode = ui.select({
      value: 'bgm',
      options: [{ value: 'bgm', label: t.bgmWith }, { value: 'clean', label: t.bgmWithout }],
    });
    // 分离档：默认 Inst_HQ_3；选高质量才下 Mel-Band 权重，失败自动回退。
    const sepTier = ui.select({
      value: 'fast',
      options: [{ value: 'fast', label: t.sepFast }, { value: 'high', label: t.sepHigh }],
      onChange: (value) => void setSepTier(value),
    });
    const sepLine = ui.h('div', 'rvc-detail');
    sepLine.hidden = true;
    // 两个常用开关的「本次翻唱」覆盖值；设置页里的同名项是全局默认。
    const splitLead = ui.h('input') as HTMLInputElement;
    splitLead.type = 'checkbox';
    const dereverb = ui.h('input') as HTMLInputElement;
    dereverb.type = 'checkbox';
    /** 胶囊开关：整块 label 都是点击区域，原生 checkbox 透明铺满并负责键盘操作。 */
    const coverSwitch = (label: string, input: HTMLInputElement) => {
      const item = ui.h('label', 'rvc-switch');
      item.append(input, ui.h('span', 'rvc-switch-knob'), ui.h('span', 'rvc-switch-text', label));
      return item;
    };
    const coverSwitches = ui.h('div', 'rvc-switches');
    coverSwitches.append(
      coverSwitch(t.coverSplitLead, splitLead),
      coverSwitch(t.coverDereverb, dereverb),
    );
    splitLead.addEventListener('change', updateCoverButton);
    dereverb.addEventListener('change', updateCoverButton);
    // 从设置页搬来的两组请求级开关：初始值取配置，配置只作为请求没带时的缺省回落。
    const breathGuard = ui.h('input') as HTMLInputElement;
    breathGuard.type = 'checkbox';
    const highGuard = ui.h('input') as HTMLInputElement;
    highGuard.type = 'checkbox';
    const f0OctaveFix = ui.h('input') as HTMLInputElement;
    f0OctaveFix.type = 'checkbox';
    const highRescue = ui.h('input') as HTMLInputElement;
    highRescue.type = 'checkbox';
    const protectSwitches = ui.h('div', 'rvc-switches');
    protectSwitches.append(
      coverSwitch(t.coverBreathGuard, breathGuard),
      coverSwitch(t.coverHighGuard, highGuard),
    );
    const repairSwitches = ui.h('div', 'rvc-switches');
    repairSwitches.append(
      coverSwitch(t.coverF0OctaveFix, f0OctaveFix),
      coverSwitch(t.coverHighRescue, highRescue),
    );
    advancedSheet.body.append(
      ui.field(t.coverProtectGroup, protectSwitches),
      ui.field(t.coverPitchFixGroup, repairSwitches),
      ui.h('div', 'rvc-detail', t.coverGuardHint),
    );
    // 拨动即落盘：这些是「每次请求的意图」，单独存，刷新后按上次选择渲染。
    const persistCoverToggles = (): void => {
      void ctx.invoke('coverToggles', [{
        breathGuard: breathGuard.checked,
        highGuard: highGuard.checked,
        f0OctaveFix: f0OctaveFix.checked,
        highRescue: highRescue.checked,
        splitLead: splitLead.checked,
        dereverb: dereverb.checked,
        pitchMode: pitchMode.value === 'auto' ? 'auto' : 'manual',
        keepSource: keepSource.checked,
        saveToLibrary: toLibrary.checked,
      }]).catch(() => undefined);
    };
    for (const input of [breathGuard, highGuard, f0OctaveFix, highRescue]) {
      input.addEventListener('change', () => {
        updateCoverButton();
        persistCoverToggles();
      });
    }
    for (const input of [splitLead, dereverb, keepSource, toLibrary]) {
      input.addEventListener('change', persistCoverToggles);
    }
    pitchMode.addEventListener('change', persistCoverToggles);
    const mixKnobs = ui.h('div', 'rvc-grid');
    mixKnobs.append(vocalGainDb.field, instGainDb.field, fadeIn.field, fadeOut.field, ui.field(t.clipMode, clipMode), ui.field(t.format, mixFormat));

    const coverBtn = ui.button(t.cover, { variant: 'primary', size: 'sm', onClick: () => void onCoverClick() });
    const acts = ui.actions();
    acts.append(coverBtn);
    const dirtyLine = ui.h('div', 'rvc-detail');
    const mixBlock = ui.h('div', 'rvc-mix');
    mixBlock.append(ui.h('div', 'rvc-detail', t.coverMixHint), mixKnobs);
    mixBlock.hidden = true;

    sheet.append(
      ui.h('div', 'rvc-detail', t.biliHint),
      biliRow,
      biliActs,
      biliLine,
      biliCandidates,
      ui.h('div', 'rvc-detail', t.coverStagesHint),
      ui.field(t.file, fileShell),
      ui.h('div', 'rvc-detail', t.fileHint),
      sourceLine,
      ui.field(t.keepSource, keepSource),
      ui.h('div', 'rvc-detail', t.keepSourceHint),
      ui.field(t.saveToLibrary, toLibrary),
      ui.h('div', 'rvc-detail', t.saveToLibraryHint),
      ui.field(t.voice, voiceSelect),
      ui.field(t.bgmMode, bgmMode),
      ui.h('div', 'rvc-detail', t.bgmHint),
      ui.field(t.sepModel, sepTier),
      ui.h('div', 'rvc-detail', t.sepHint),
      sepLine,
      coverSwitches,
      ui.h('div', 'rvc-detail', t.coverSwitchHint),
      ui.h('div', 'rvc-detail', t.coverInferHint),
      inferKnobs,
      pitchModeHint,
      ui.h('div', 'rvc-detail', t.coverMixControlHint),
      paramHint,
      ui.h('div', 'rvc-detail', t.inferHint),
      advancedSheet.el,
      acts,
      dirtyLine,
      mixBlock,
    );

    const audio = ui.h('audio', 'rvc-audio');
    audio.controls = true;
    audio.hidden = true;
    const resultLine = ui.h('div', 'rvc-detail');
    const dl = ui.h('a', 'btn sm', t.download);
    dl.hidden = true;
    const dlMp3 = ui.button(t.saveMp3, { size: 'sm', onClick: () => void saveAsMp3() });
    dlMp3.hidden = true;
    const dlRow = ui.h('div', 'rvc-dlrow');
    dlRow.append(dl, dlMp3);

    // 结果编辑：只列会话元数据，不读音频；选中的会话决定「重新混音」的素材。
    let selectedId = '';
    /** 面板选过的音色；首次渲染时套用，之后不覆盖用户当前选择。 */
    let voiceInitialized = false;
    const preferredVoice = savedPanelVoice();
    let mixKey = '';
    let settledKey = '';
    /** 最近一次未还原的选段重跑：选段卡片里的「还原」退回到它之前。 */
    let lastRangeSegId = '';
    /** 上次生效的翻唱参数与它对应的会话：按钮文案与动作都按这两组的 dirty 决定。 */
    let applied: CoverParams | null = null;
    let appliedSessionId = '';
    let pendingApplied: CoverParams | null = null;
    /** 最近一次 refineState 的会话摘要；菜单「另存」要知道原声副本在不在。 */
    let summaries: SessionSummary[] = [];
    /** 结果编辑的成品清单与当前选择；用文件相对路径做稳定键（下标会随裁剪前移）。 */
    let outputFiles: SessionOutputFile[] = [];
    let pickedOutput = '';
    let outputLoadKey = '';
    let outputSeq = 0;
    let outputsSessionId = '';
    /** 当前「下载」对应的会话成品；格式是 WAV 时额外提供「以 MP3 保存」。 */
    let mp3Source: { sessionId: string; kind: 'output' | 'master'; index: number } | null = null;
    /** 只有刚跑完一次成品才自动选最新一条；切会话/换原声一律不自动亮播放条。 */
    let autoPickOutput = false;
    let currentSession: RefineSession | null = null;
    /** 只让最后一次 refineState 请求落地，避免切会话时被慢响应弹回去。 */
    let refineSeq = 0;
    /** 波形包络与当前拖选（秒）。 */
    let peaks: PeaksResp | null = null;
    let peaksKey = '';
    let peaksSeq = 0;
    let selStart = 0;
    let selEnd = 0;
    let rangeParamsKey = '';
    let previewTimer = 0;
    /** 段落列表的渲染键：数据没变就不重建 DOM，避免轮询打断正在编辑的参数。 */
    let segKey = '';
    /** 两个列表各自的分页状态；只有数据变化时才回到第 1 页。 */
    let segmentPage = 0;
    /** 音高体检数据（源人声不变，按会话缓存）与请求序号。 */
    let pitchData: PitchAnalysis | null = null;
    let pitchKey = '';
    let pitchSeq = 0;
    let pitchPage = 0;
    /** 音高编辑：逐帧 f0、未编辑的原始检测曲线、自动切出的音符、是否已保存/有改动，以及画线状态。 */
    let editF0: number[] | null = null;
    /** 原始检测曲线（`out/f0.csv`）：只用于「还原选中段」，编辑过程不覆盖它。 */
    let editBase: number[] | null = null;
    /** 磁盘上的基线：没保存过就是原始检测曲线，保存过就是编辑曲线；脏标记按它比较。 */
    let editDisk: number[] | null = null;
    let editNotes: PitchNote[] = [];
    let editSaved = false;
    let editDirty = false;
    let editSeq = 0;
    /** 自动保存状态：saving 覆盖 250ms 防抖等待与在途写入，failed 时状态可点重试。 */
    let editSaveState: SaveStatus = 'idle';
    let editSaveError: unknown = null;
    /** 下一次写盘是「还原曲线」的 clear 还是普通保存。 */
    let pendingClear = false;
    /** 编辑操作栈：最多 20 步；自动保存成功后只更新磁盘基线，不清栈。 */
    const undoStack = createCurveHistory();
    let drawMode = false;
    let painting = false;
    /** 拖动选区/画线时可能一帧内触发多次重绘，用 rAF 合并。 */
    let waveFullPending = false;
    let waveRegionPending: { x1: number; x2: number } | null = null;
    let waveBaseForced = false;
    const waveScheduler = createFrameScheduler(() => flushWaveDraw());
    /** 波形视窗（秒）；0..0 表示整首，画线模式下滚轮可缩放，退出时恢复整首。 */
    let viewStart = 0;
    let viewEnd = 0;
    /** 波形静态层缓存：拖动选区时只合成底图 + 选区，不重画几百根竖条与音高曲线。 */
    let waveBase: HTMLCanvasElement | null = null;
    let waveBaseKey = '';
    /** A/B：当前音轨、正在载入的成品对、两个 object URL 与循环计时器。 */
    let abActive: 'A' | 'B' = 'A';
    let abKey = '';
    let abToken = 0;
    let abTimer = 0;
    let abUrlA: string | null = null;
    let abUrlB: string | null = null;
    let abLoaded = false;
    let abLabelA = '';
    let abLabelB = '';

    // 后期工具收进折叠卡：主卡上只留一次翻唱要用的东西，编辑/重跑/母带按需展开。
    const refineSheet = ui.foldSheet('rvc-post-refine', { title: t.refineTitle, desc: t.refineHint, defaultOpen: true });
    const sessionSelect = ui.select({
      options: [],
      onChange: (value) => chooseSession(value),
    });
    // 成品选择：一个会话可能有多条混音/母带，A/B、试听、下载与另存都跟着它走。
    const outputSelect = ui.select({
      options: [],
      onChange: (value) => chooseOutput(value),
    });
    const outputRow = ui.field(t.output, outputSelect);
    const outputLine = ui.h('div', 'rvc-detail', t.outputHint);
    outputRow.hidden = true;
    outputLine.hidden = true;

    // 选段重跑：波形上拖出 [a,b)，只重渲这一段，区间外样本保持不变。
    const waveSheet = ui.foldSheet('rvc-post-range', { title: t.rangeTitle, desc: t.rangeHint, defaultOpen: false });
    const canvas = ui.h('canvas', 'rvc-wave');
    const waveAxis = ui.h('div', 'rvc-wave-axis');
    waveAxis.hidden = true;
    const rangeLine = ui.h('div', 'rvc-detail');
    const rangePitch = ui.input({ value: '0' });
    rangePitch.type = 'number';
    rangePitch.min = '-24';
    rangePitch.max = '24';
    rangePitch.step = '1';
    const rangeIndex = ui.input({ value: '0.3' });
    rangeIndex.type = 'number';
    rangeIndex.min = '0';
    rangeIndex.max = '1';
    rangeIndex.step = '0.05';
    const rangeProtect = ui.input({ value: '33' });
    rangeProtect.type = 'number';
    rangeProtect.min = '0';
    rangeProtect.max = '100';
    rangeProtect.step = '1';
    // 选段重跑的追踪器是请求级覆盖：默认跟随配置，只在这一次重跑里生效。
    // 「不重新追踪」直接沿用当前编辑曲线，连检测器都不跑；没有编辑曲线时禁用。
    const rangeF0 = ui.select({
      value: 'rmvpe',
      options: [
        { value: 'rmvpe', label: t.f0TrackerRmvpe },
        { value: 'sw2', label: t.f0TrackerSw2 },
        { value: 'none', label: t.f0TrackerNone },
      ],
    });
    const rangeF0None = rangeF0.querySelector?.('option[value="none"]') as HTMLOptionElement | null;
    if (rangeF0None) {
      rangeF0None.disabled = true;
      rangeF0None.title = t.f0TrackerNoCurve;
    }
    const rangeTrackerLine = ui.h('div', 'rvc-detail', t.f0TrackerHint);
    const rangeKnobs = ui.h('div', 'rvc-grid');
    rangeKnobs.append(
      ui.field(t.pitch, rangePitch),
      ui.field(t.indexRate, rangeIndex),
      ui.field(t.protect, rangeProtect),
      ui.field(t.f0Tracker, rangeF0),
    );
    const rerunRangeBtn = ui.button(t.rangeRerun, { variant: 'primary', size: 'sm', onClick: () => void runRange() });
    const rangeRevertBtn = ui.button(t.rangeRevert, { size: 'sm', onClick: () => void revertLastRange() });
    rangeRevertBtn.disabled = true;
    // 「还原选中段」只把选区内音高写回原始检测曲线；和下面的「还原曲线」整条丢弃区分开。
    const restoreSelBtn = ui.button(t.pitchRestoreSelection, { size: 'sm', onClick: () => void restoreSelection() });
    restoreSelBtn.disabled = true;
    restoreSelBtn.title = t.pitchRestoreNeedSelection;
    const auditionBtn = ui.button(t.rangeAudition, { size: 'sm', onClick: () => void auditionRange() });
    const f0Btn = ui.button(t.exportF0Raw, { size: 'sm', onClick: () => void exportF0() });
    const f0EditBtn = ui.button(t.exportF0Edit, { size: 'sm', onClick: () => void exportF0Edit() });
    f0EditBtn.disabled = true;
    f0EditBtn.title = t.exportF0EditNone;
    const rangeActs = ui.actions();
    rangeActs.append(rerunRangeBtn, rangeRevertBtn, restoreSelBtn, auditionBtn, f0Btn, f0EditBtn);
    // 音高体检：曲线与热力条画在同一个波形画布上，下面只列跑调区间。
    const pitchLine = ui.h('div', 'rvc-detail', t.pitchHint);
    const pitchList = ui.h('div', 'rvc-pitch-regions');
    // 跑调区间默认收起：展开时它会占掉波形高度，动滑杆时就看不到上面的曲线了。
    const pitchRegionsSheet = ui.foldSheet('rvc-pitch-regions', {
      title: t.pitchRegions,
      defaultOpen: false,
    });
    pitchRegionsSheet.body.append(pitchList);
    // 音高编辑：自动切音符、按音符量化、选中段移调、手动画线；只保存编辑曲线。
    const noteSelect = ui.select({ options: [], onChange: (value) => selectNote(Number(value)) });
    const noteRow = ui.field(t.pitchNoteSelect, noteSelect);
    // 三条都用翻唱页「和声音量 / 去混响强度」那套 .rvc-slider：
    // 自绘轨道 + --rvc-fill，填充一直铺到两端，不再在 0 / 100 处留灰色空档。
    const editCenter = slider(t.pitchCenter, 0, 1, 0.05, t.pitchPercentValue);
    const editFlatten = slider(t.pitchFlatten, 0, 1, 0.05, t.pitchPercentValue);
    setSlider(editCenter, 0);
    setSlider(editFlatten, 0);
    // 滑杆粗调（10 音分），旁边的数字框精确到 1 音分。
    const editTranspose = slider(
      t.pitchTranspose,
      TRANSPOSE_CENTS_MIN,
      TRANSPOSE_CENTS_MAX,
      TRANSPOSE_CENTS_DRAG_STEP,
      t.pitchCentsValue,
    );
    const editTransposeNumber = ui.input({ value: '0', cls: 'mono' });
    editTransposeNumber.type = 'number';
    editTransposeNumber.min = String(TRANSPOSE_CENTS_MIN);
    editTransposeNumber.max = String(TRANSPOSE_CENTS_MAX);
    editTransposeNumber.step = '1';
    editTransposeNumber.setAttribute('aria-label', t.pitchCentsExact);
    editTranspose.wrap.append(editTransposeNumber);
    setSlider(editTranspose, 0);
    // 读数用精确值覆盖：range 的 value 会按 10 音分步进取整，数字框输入 201 时也要显示 201。
    const showTransposeCents = (value: number): void => {
      editTranspose.input.value = String(value);
      editTranspose.readout.textContent = t.pitchCentsValue(value);
      syncSliderFill(editTranspose.input);
    };
    // 中点标记由 CSS 画在 50%；拖动经过中点附近时吸附到 0，键盘/数字输入仍可落到 1 音分。
    editTranspose.input.classList.add('rvc-slider-center');
    let transposeDragging = false;
    const releaseTransposeDrag = (): void => { transposeDragging = false; };
    editTranspose.input.addEventListener('pointerdown', () => { transposeDragging = true; });
    editTranspose.input.addEventListener('pointerup', releaseTransposeDrag);
    editTranspose.input.addEventListener('pointercancel', releaseTransposeDrag);
    editTranspose.input.addEventListener('change', releaseTransposeDrag);
    editTranspose.input.addEventListener('input', () => {
      const raw = Number(editTranspose.input.value);
      const next = transposeDragging ? snapTransposeCents(raw) : clampTransposeCents(raw);
      showTransposeCents(next);
      editTransposeNumber.value = String(next);
    });
    editTransposeNumber.addEventListener('input', () => {
      const text = editTransposeNumber.value.trim();
      if (!text || text === '-' || text === '+') return;
      const value = Number(text);
      if (!Number.isFinite(value)) return;
      showTransposeCents(clampTransposeCents(value));
    });
    editTransposeNumber.addEventListener('change', () => {
      const next = clampTransposeCents(Number(editTransposeNumber.value));
      editTransposeNumber.value = String(next);
      showTransposeCents(next);
    });
    const editGrid = ui.h('div', 'rvc-grid');
    const controlWithHint = (field: HTMLElement, hint: string): HTMLElement => {
      const box = ui.h('div', 'rvc-pitch-control');
      box.append(field, ui.h('div', 'rvc-slider-hint', hint));
      return box;
    };
    const transposeControl = controlWithHint(editTranspose.field, t.pitchTransposeHint);
    // 移调一条占满整行：滑杆、音分/半音读数、精确数字框排在一起不挤。
    transposeControl.classList.add('rvc-pitch-wide');
    editGrid.append(
      controlWithHint(editCenter.field, t.pitchCenterHint),
      controlWithHint(editFlatten.field, t.pitchFlattenHint),
      transposeControl,
    );
    const quantBtn = ui.button(t.pitchQuantize, { size: 'sm', onClick: () => void quantizeSelection() });
    const transposeBtn = ui.button(t.pitchTransposeApply, { size: 'sm', onClick: () => void transposeSelection() });
    const paintBtn = ui.button(t.pitchPaint, { size: 'sm', onClick: () => togglePaint() });
    paintBtn.classList.add('rvc-paint-btn');
    paintBtn.setAttribute('aria-pressed', 'false');
    // 撤回：剪辑软件常见的 ↶，放在编辑操作行最左，紧凑但一眼能找到。
    const undoBtn = ui.button('↶', { size: 'sm', onClick: () => undoEdit() });
    undoBtn.classList.add('rvc-undo-btn');
    undoBtn.setAttribute('aria-label', t.pitchUndo);
    undoBtn.title = t.pitchUndoEmpty;
    undoBtn.disabled = true;
    // 自动保存状态：小字次要色，固定宽度（CSS 超长省略）避免状态切换时推挤旁边的按钮。
    // 失败时整块可点，点击立即重试；其余状态只是提示。
    const editSaveStatus = ui.h('span', 'rvc-save-status');
    editSaveStatus.setAttribute('role', 'status');
    editSaveStatus.setAttribute('aria-live', 'polite');
    editSaveStatus.addEventListener('click', () => {
      if (editSaveState !== 'failed') return;
      void editSaver.flush();
    });
    editSaveStatus.addEventListener('keydown', (event) => {
      if (editSaveState !== 'failed') return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      void editSaver.flush();
    });
    // 手动「保存曲线」已取消：每次编辑后防抖自动写盘，历史仍可一路撤回。
    const editResetBtn = ui.button(t.pitchReset, { size: 'sm', onClick: () => void resetEditCurve() });
    editResetBtn.title = t.pitchResetHint;
    const editActs = ui.actions();
    editActs.append(editSaveStatus, undoBtn, quantBtn, transposeBtn, paintBtn, editResetBtn);
    /** 自动保存：写盘走异步 invoke，不阻塞画线与选区重绘；成功后只更新磁盘基线，不清撤回栈。 */
    const editSaver = createAutoSaver({
      delay: 250,
      onStatus: (status, error) => {
        editSaveState = status;
        editSaveError = error ?? null;
        // 失败时把编辑行也切成「未保存」，别让下面还写着「正在自动保存」。
        if (status === 'failed') refreshEditLine();
        else refreshSaveStatus();
      },
      write: async () => {
        const id = selectedId;
        if (!id || !editF0) return;
        const clear = pendingClear;
        const snapshot = editF0.slice();
        await ctx.invoke('saveF0Edit', [id, clear ? { clear: true } : { f0: snapshot }]);
        // 写盘期间切了会话：不改新会话的磁盘基线，也不覆盖状态。
        if (selectedId !== id) return;
        pendingClear = false;
        if (clear) {
          editSaved = false;
          editDisk = editBase ? editBase.slice() : null;
        } else {
          editSaved = true;
          // 写盘成功只更新磁盘基线；撤回栈保留，可以继续一路往回撤。
          editDisk = snapshot;
        }
        editDirty = curveDirty(editF0, editDisk);
        refreshEditLine();
      },
    });
    ctx.own(disposable(() => editSaver.cancel()));
    const editLine = ui.h('div', 'rvc-detail');
    const editHint = ui.h('div', 'rvc-detail', t.pitchEditHint);
    // 键盘快捷键只在这块编辑区（含波形画布）内生效，不抢页面其它地方的 Ctrl+Z。
    const editArea = ui.h('div', 'rvc-pitch-edit');
    editArea.append(canvas, waveAxis, rangeLine, pitchLine, pitchRegionsSheet.el, editHint, noteRow, editGrid, editActs, editLine);
    // 画布默认不可聚焦；给 tabIndex 后点一下波形就能用 Ctrl+Z 撤回。
    canvas.tabIndex = 0;
    editArea.addEventListener('keydown', (event) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'z') return;
      if (isTextEntryTarget(event.target instanceof HTMLElement ? event.target : null)) return;
      event.preventDefault();
      undoEdit();
    });
    waveSheet.body.append(editArea, rangeKnobs, rangeTrackerLine, rangeActs);

    // 一键母带：另存，不覆盖最近一次混音。
    const masterSheet = ui.foldSheet('rvc-post-master', { title: t.masterTitle, desc: t.masterHint, defaultOpen: false });
    const masterPreset = ui.select({
      value: '-14',
      options: [
        { value: '-14', label: '-14 LUFS' },
        { value: '-16', label: '-16 LUFS' },
        { value: '-23', label: '-23 LUFS' },
      ],
    });
    const masterFormat = ui.select({ value: 'wav', options: [{ value: 'wav' }, { value: 'mp3' }] });
    const masterBtn = ui.button(t.master, { variant: 'primary', size: 'sm', onClick: () => void runMaster() });
    const masterActs = ui.actions();
    masterActs.append(masterBtn);
    const masterLine = ui.h('div', 'rvc-detail');
    masterSheet.body.append(ui.field(t.masterPreset, masterPreset), ui.field(t.format, masterFormat), masterActs, masterLine);

    // 「重新混音」已经并到上面的主按钮（按 dirty 决定只重混还是先重跑变声），这里只留会话与清理。
    const deleteBtn = ui.button(t.sessionDelete, { size: 'sm', onClick: () => void deleteCurrent() });
    const cleanupBtn = ui.button(t.sessionCleanup, { size: 'sm', onClick: () => void cleanup() });
    const mixerBtn = ui.button(t.mixerOpen, { variant: 'primary', size: 'sm', onClick: () => openMixer() });
    mixerBtn.title = t.mixerOpenTitle;
    const refineActs = ui.actions();
    refineActs.append(deleteBtn, cleanupBtn);
    // 入口放在「结果编辑」卡片下方作为单独一行按钮，而不是混在卡片内部的会话操作里。
    const mixerRow = ui.actions();
    mixerRow.classList.add('rvc-mixer-row');
    mixerRow.append(mixerBtn);

    /** 在系统浏览器的新标签页打开全屏调音台（宿主 WebUI 根页的翻唱面板 + mixer 参数）。 */
    function openMixer(): void {
      // 每次打开调音台都默认空选：不带会话编号，进去后在左侧「最近翻唱」里选。
      // 必须在点击回调里同步调用 window.open，异步之后再开会触发弹窗拦截。
      const opened = window.open(mixerUrl(window.location, ''), '_blank');
      if (!opened) {
        msg.textContent = /Electron|Coopanion/i.test(navigator.userAgent) ? t.mixerOpeningExternal : t.mixerOpenBlocked;
        msg.classList.toggle('bad', !/Electron|Coopanion/i.test(navigator.userAgent));
        return;
      }
      try { opened.opener = null; } catch { /* 跨站策略可能不允许改 */ }
      msg.textContent = '';
      msg.classList.remove('bad');
    }

    const refineDisk = ui.h('div', 'rvc-detail');
    const refineLine = ui.h('div', 'rvc-detail');
    const mixLine = ui.h('div', 'rvc-detail');
    // 重跑历史：按时间倒序列出每次选段重跑，单条还原或「回到这次之前」。
    // 放在默认展开的结果编辑卡里，不塞进折叠的二级菜单。
    const rangeHistoryTitle = ui.h('strong', '', t.rangeHistoryTitle);
    const rangeHistoryLine = ui.h('div', 'rvc-detail', t.rangeHistoryEmpty);
    const rangeHistoryList = ui.h('div', 'rvc-segments');
    refineSheet.body.append(
      ui.field(t.session, sessionSelect),
      outputRow,
      outputLine,
      refineActs,
      refineDisk,
      refineLine,
      mixLine,
      rangeHistoryTitle,
      rangeHistoryLine,
      rangeHistoryList,
    );

    // 顶部「最近翻唱」：原声/成品、体积、时间、时长、音色，以及继续编辑 / 另存 / 删除与保留策略。
    const recentSheet = ui.foldSheet('rvc-cover-recent', { title: t.recentTitle, desc: t.recentHint });
    const recentList = ui.h('div');    const daysInput = ui.input({ type: 'number', value: '7' });
    daysInput.min = '0';
    daysInput.max = '365';
    daysInput.step = '1';
    const gbInput = ui.input({ type: 'number', value: '8' });
    gbInput.min = '0';
    gbInput.max = '1000';
    gbInput.step = '1';
    const retentionSave = ui.button(t.retentionSave, {
      size: 'sm', onClick: () => void saveRetention(),
    });
    const retentionLine = ui.h('div', 'rvc-detail');
    // 「打开最近翻唱目录」：所有会话都在这个目录下，方便手动找文件 / 备份。
    const recentOpenLine = ui.h('div', 'rvc-detail');
    const recentOpenActs = ui.actions();
    recentOpenActs.append(ui.button(t.recentOpenFolder, {
      size: 'sm',
      onClick: () => {
        void (async () => {
          try {
            const r = await ctx.invoke<{ dir: string }>('sessionsOpen');
            recentOpenLine.textContent = t.recentOpenDone(r.dir);
            recentOpenLine.classList.remove('bad');
          } catch (err) {
            recentOpenLine.textContent = errText(err);
            recentOpenLine.classList.add('bad');
          }
        })();
      },
    }));
    const retentionRow = ui.h('div', 'rvc-grid');
    retentionRow.append(ui.field(t.retentionDays, daysInput), ui.field(t.retentionGb, gbInput));
    const retentionActs = ui.actions();
    retentionActs.append(retentionSave);
    recentSheet.body.append(
      recentList,
      recentOpenActs,
      recentOpenLine,
      ui.h('div', 'rvc-detail', t.retentionHint),
      retentionRow,
      retentionActs,
      retentionLine,
    );

    // 翻唱库：独立于会话的成品副本；列表、试听、删除、总占用与可调上限。
    const librarySheet = ui.foldSheet('rvc-cover-library', { title: t.libraryPanelTitle, desc: t.libraryPanelHint });
    const librarySummary = ui.h('div', 'rvc-detail');
    const libraryLine = ui.h('div', 'rvc-detail');
    const libraryList = ui.h('div', 'rvc-library');
    const libraryCapInput = ui.input({ type: 'number', value: '2' });
    libraryCapInput.min = '0';
    libraryCapInput.max = '1000';
    libraryCapInput.step = '1';
    const libraryCapSave = ui.button(t.libraryMaxSave, { size: 'sm', onClick: () => void saveLibraryCap() });
    const libraryRefreshBtn = ui.button(t.libraryRefresh, { size: 'sm', onClick: () => void loadLibrary(true) });
    const libraryOpenBtn = ui.button(t.libraryOpenFolder, {
      size: 'sm',
      onClick: () => {
        void (async () => {
          try {
            const r = await ctx.invoke<{ dir: string }>('libraryOpen');
            libraryLine.textContent = t.libraryOpenDone(r.dir);
          } catch (err) {
            libraryLine.textContent = errText(err);
            libraryLine.classList.add('bad');
          }
        })();
      },
    });
    const libraryCapRow = ui.h('div', 'rvc-grid');
    libraryCapRow.append(ui.field(t.libraryMaxGb, libraryCapInput));
    const libraryActs = ui.actions();
    libraryActs.append(libraryCapSave, libraryRefreshBtn, libraryOpenBtn);

    // 排序：最近 / 名字 / 随机；分类筛选：全部 / 清唱 / 翻唱；每页 5 首。
    const libSortBar = ui.h('div', 'rvc-sortbar');
    const libFilterSel = ui.select({
      value: 'all',
      options: [
        { value: 'all', label: t.libraryFilterAll },
        { value: 'clean', label: t.libraryFilterClean },
        { value: 'cover', label: t.libraryFilterCover },
      ],
    });
    const sortBtn = (label: string, sort: 'recent' | 'name' | 'random'): HTMLButtonElement => {
      const btn = ui.button(label, { size: 'sm', onClick: () => setLibrarySort(sort) });
      btn.dataset.sort = sort;
      libSortBar.append(btn);
      return btn;
    };
    sortBtn(t.librarySortRecent, 'recent');
    sortBtn(t.librarySortName, 'name');
    sortBtn(t.librarySortRandom, 'random');
    const libFilterRow = ui.h('div', 'rvc-grid');
    libFilterRow.append(ui.field(t.libraryFilter, libFilterSel));
    const libPageRow = ui.actions();
    const libPrev = ui.button(t.libraryPrev, { size: 'sm', onClick: () => { libPage = Math.max(0, libPage - 1); renderLibrary(libState, true); } });
    const libPageLine = ui.h('span', 'rvc-detail');
    const libNext = ui.button(t.libraryNext, { size: 'sm', onClick: () => { libPage += 1; renderLibrary(libState, true); } });
    libPageRow.append(libPrev, libPageLine, libNext);
    libFilterSel.addEventListener('change', () => {
      libFilter = libFilterSel.value as 'all' | 'clean' | 'cover';
      libPage = 0;
      renderLibrary(libState, true);
    });
    librarySheet.body.append(
      librarySummary,
      libraryCapRow,
      libraryActs,
      libSortBar,
      libFilterRow,
      libraryLine,
      libraryList,
      libPageRow,
    );
    const libraryAudio = document.createElement('audio');
    libraryAudio.hidden = true;
    libraryAudio.addEventListener('ended', () => {
      libPlaying = '';
      libraryLine.textContent = '';
      renderLibrary(libState, true);
    });

    // 段落级参数：默认 20 秒网格，每段独立重做/静音/还原/切分/合并。
    const segmentSheet = ui.foldSheet('rvc-post-segment', { title: t.segmentTitle, desc: t.segmentHint, defaultOpen: false });
    const segmentList = ui.h('div', 'rvc-segments');
    const segmentLine = ui.h('div', 'rvc-detail', t.segmentCutHint);
    segmentSheet.body.append(segmentList, segmentLine);

    // A/B 试听：两个隐藏 audio，各自持有一条成品；切换只搬 currentTime。
    const abSheet = ui.foldSheet('rvc-post-ab', { title: t.abTitle, desc: t.abHint, defaultOpen: false });
    const abLine = ui.h('div', 'rvc-detail', t.abNeedTwo);
    const abABtn = ui.button('A', { size: 'sm', onClick: () => void abPlay('A') });
    const abBBtn = ui.button('B', { variant: 'primary', size: 'sm', onClick: () => void abPlay('B') });
    const abSwitchBtn = ui.button(t.abSwitch, { size: 'sm', onClick: () => void abPlay(abActive === 'A' ? 'B' : 'A') });
    const abStopBtn = ui.button(t.abStop, { size: 'sm', onClick: () => stopAB() });
    const abActs = ui.actions();
    abActs.append(abABtn, abBBtn, abSwitchBtn, abStopBtn);
    const abAudioA = document.createElement('audio');
    const abAudioB = document.createElement('audio');
    abAudioA.hidden = true;
    abAudioB.hidden = true;
    abSheet.body.append(abActs, abLine);

    // 翻唱页只保留：最近翻唱、基础翻唱、基础成品试听/下载、打开调音台入口、翻唱库。
    // 结果编辑 / 波形选段 / 母带 / 段落 / A/B 试听已收进调音台，不再挂到翻唱页；
    // 相关节点仍保留在内存里供既有逻辑引用，只是不显示。
    rootHost.append(
      recentSheet.el, sheet, audio, resultLine, dlRow,
      mixerRow, librarySheet.el,
      libraryAudio, biliAudio, msg,
    );
    ctx.own(disposable(() => {
      stopPreview();
      stopAB();
      stopLibraryPreview();
      stopBiliPreview();
      if (previewCtx) void previewCtx.close();
      if (abUrlA) URL.revokeObjectURL(abUrlA);
      if (abUrlB) URL.revokeObjectURL(abUrlB);
    }));

    bindSource();

    /** 宿主原生文件框：只拿路径，不把整首歌塞进 invoke 请求体。 */
    async function chooseNative(): Promise<void> {
      try {
        const path = await ctx.pickPath({ kind: 'file', title: t.filePick });
        if (!path) return;
        pickedPath = path;
        pickedName = path.split(/[\\/]/).pop() || path;
        // 换原声等于重新加载一个工程：旧成品不该继续挂在播放条上。
        autoPickOutput = false;
        pickedOutput = '';
        outputLoadKey = '';
        outputSeq += 1;
        clearOutputPlayer();
        outputSelect.value = '';
        msg.textContent = '';
        msg.classList.remove('bad');
        bindSource();
        updateCoverButton();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    // 任一参数变动都重算「本次会做什么」；改回去就恢复原样，不靠手点。
    for (const el of [pitch, indexRate, protect, vocalGainDb.input, instGainDb.input, fadeIn.input, fadeOut.input]) {
      el.addEventListener('input', updateCoverButton);
    }
    for (const el of [chunk, voiceSelect, mixFormat, clipMode]) el.addEventListener('change', updateCoverButton);

    /** 一条 0..N 的滑杆，右侧显示当前值；`format` 可把内部值换成更易读的读数。 */
    function slider(
      label: string,
      min: number,
      max: number,
      step: number,
      format: (value: number) => string = (value) => String(value),
    ): {
      input: HTMLInputElement;
      field: HTMLLabelElement;
      update: () => void;
      wrap: HTMLDivElement;
      readout: HTMLSpanElement;
    } {
      const input = ui.input({ value: '0' });
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      const readout = ui.h('span', 'rvc-slider-value');
      const wrap = ui.h('div', 'rvc-slider');
      wrap.append(input, readout);
      const update = (): void => {
        readout.textContent = format(Number(input.value));
        syncSliderFill(input);
      };
      input.addEventListener('input', update);
      update();
      return { input, field: ui.field(label, wrap), update, wrap, readout };
    }

    function setSlider(s: { input: HTMLInputElement; update: () => void }, value: number): void {
      s.input.value = String(value);
      s.update();
    }

    // ---- 翻唱按钮的语义与「最近翻唱」 -------------------------------------
    let recentKey = '';
    let exportForm: HTMLElement | null = null;
    let libraryForm: HTMLElement | null = null;
    /** 翻唱库列表与试听状态；试听复用同一个 audio，切歌先停上一首。 */
    let libState: LibraryState | null = null;
    let libKey = '';
    let libSeq = 0;
    let libPlaying = '';
    let libUrl: string | null = null;
    let libSort: 'recent' | 'name' | 'random' = 'recent';
    let libFilter: 'all' | 'clean' | 'cover' = 'all';
    let libPage = 0;
    let libShuffle: string[] = [];

    function currentParams(): CoverParams {
      return {
        pitch: Number(pitch.value),
        indexRate: Number(indexRate.value),
        protect: protectValue(protect.value),
        chunkMode: chunk.value as RvcChunkMode,
        autoKey: pitchMode.value === 'auto',
        voice: voiceSelect.value || state?.defaultVoice || '',
        vocalGainDb: Number(vocalGainDb.input.value),
        instGainDb: Number(instGainDb.input.value),
        fadeInSec: Number(fadeIn.input.value),
        fadeOutSec: Number(fadeOut.input.value),
        format: mixFormat.value,
        clipMode: clipMode.value,
        withBgm: bgmMode.value !== 'clean',
        backGain: Number(backGain.input.value),
        dereverbStrength: Number(dereverbStrength.input.value),
        breathGuard: breathGuard.checked,
        highGuard: highGuard.checked,
        f0OctaveFix: f0OctaveFix.checked,
        highRescue: highRescue.checked,
      };
    }

    function lastFormatOf(session: RefineSession): string {
      return session.outputs.length ? session.outputs[session.outputs.length - 1]!.format : 'wav';
    }

    function appliedFromSession(session: RefineSession): CoverParams {
      const defaults = session.converted.defaults;
      return {
        pitch: defaults.pitch,
        indexRate: defaults.indexRate,
        protect: defaults.protect,
        chunkMode: defaults.chunkMode ?? (defaults.chunk === false ? 'full' : 'fixed'),
        autoKey: state?.defaults?.pitchMode
          ? state.defaults.pitchMode === 'auto'
          : state?.defaults?.autoKey === true,
        voice: voiceSelect.value || state?.defaultVoice || session.engine.voice,
        vocalGainDb: session.mix.vocalGainDb,
        instGainDb: session.mix.instGainDb,
        fadeInSec: session.mix.fadeInSec,
        fadeOutSec: session.mix.fadeOutSec,
        format: lastFormatOf(session),
        clipMode: session.mix.clipMode ?? state?.defaults?.clipMode ?? 'limit',
        withBgm: session.mix.withBgm !== false,
        backGain: session.mix.backGain ?? state?.defaults?.backGain ?? 0.4,
        dereverbStrength: session.mix.dereverbStrength ?? state?.defaults?.dereverbStrength ?? 0.6,
        breathGuard: state?.defaults?.breathGuard !== false,
        highGuard: state?.defaults?.highGuard !== false,
        f0OctaveFix: state?.defaults?.f0OctaveFix === true,
        highRescue: state?.defaults?.highRescue === true,
      };
    }

    function actionOf(): CoverAction {
      // 新选的文件优先：那是另一首歌，点按钮会新建一次翻唱，不走原地重跑。
      if (pickedPath) return 'cover';
      if (!selectedId || !applied) return 'cover';
      return coverAction(coverDirty(currentParams(), applied), true);
    }

    /** 音频输入与下方「当前音源」：新选的文件优先，其次会话原声，最后提示未选。 */
    function bindSource(): void {
      let mode: 'session' | 'picked' | 'empty' = 'empty';
      let badge = t.fileBadgeNone;
      let name = t.filePick;
      let meta = t.fileEmptyNote;
      if (pickedPath) {
        mode = 'picked';
        badge = t.fileBadgeNew;
        name = pickedName;
        meta = t.filePathNote;
        sourceLine.textContent = t.sourcePicked(pickedName, t.filePathNote);
      } else {
        const summary = selectedId ? summaries.find((s) => s.id === selectedId) : undefined;
        if (summary?.source) {
          mode = 'session';
          badge = t.fileBadgeSession;
          name = summary.source.file;
          meta = `${ui.fmt.bytes(summary.source.bytes)} · ${ui.fmt.duration(summary.durationSec * 1000)} · ${t.fileReuseNote}`;
          sourceLine.textContent = t.sourceFromSession(summary.source.file, ui.fmt.bytes(summary.source.bytes));
        } else {
          sourceLine.textContent = selectedId ? t.sourceMissing : '';
        }
      }
      fileShell.dataset.state = mode;
      fileBadge.textContent = badge;
      fileName.textContent = name;
      fileName.title = name;
      fileMeta.textContent = meta;
      fileShell.setAttribute('aria-label', mode === 'empty' ? t.filePick : `${t.file}：${badge} ${name}`);
    }

    // ---- 结果编辑的成品选择 ------------------------------------------------
    function outputKindLabel(item: SessionOutputFile): string {
      return item.kind === 'master' ? t.outputKindMaster : t.outputKindMix;
    }

    function outputLabel(item: SessionOutputFile): string {
      const time = new Date(item.at).toLocaleTimeString();
      return t.outputOption(time, item.format.toUpperCase(), ui.fmt.bytes(item.bytes), outputKindLabel(item));
    }

    /** 把所选成品载入顶部播放器与下载链接；切换会话/成品时都走这里。 */
    async function loadOutput(key: string): Promise<void> {
      const item = outputFiles.find((f) => f.path === key);
      if (!item || !selectedId) return;
      const token = ++outputSeq;
      try {
        const blob = await ctx.invokeBinary('refineAudio', [selectedId, item.index, item.kind]);
        if (token !== outputSeq) return;
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        audio.src = url;
        audio.hidden = false;
        dl.href = url;
        dl.download = `${item.kind === 'master' ? 'master' : 'cover'}-${selectedId}.${item.format}`;
        dl.hidden = false;
        mp3Source = { sessionId: selectedId, kind: item.kind, index: item.index };
        dlMp3.hidden = item.format !== 'wav';
      } catch (err) {
        if (token !== outputSeq) return;
        outputLoadKey = '';
        clearOutputPlayer();
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    /** 清空顶部播放器与下载链接，避免切会话/文件被删后还指着上一个文件。 */
    function clearOutputPlayer(): void {
      stopPreview();
      audio.pause();
      audio.removeAttribute('src');
      audio.hidden = true;
      dl.removeAttribute('href');
      dl.hidden = true;
      mp3Source = null;
      dlMp3.hidden = true;
      if (url) {
        URL.revokeObjectURL(url);
        url = null;
      }
    }

    /** 把当前下载的 WAV 成品转成 MP3 并保存；失败时在面板底部说明。 */
    async function saveAsMp3(): Promise<void> {
      const src = mp3Source;
      if (!src) return;
      dlMp3.disabled = true;
      dlMp3.textContent = t.mp3Saving;
      try {
        const blob = await ctx.invokeBinary('outputMp3', [src.sessionId, src.index, src.kind]);
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = `${src.kind === 'master' ? 'master' : 'cover'}-${src.sessionId}.mp3`;
        rootHost.append(a);
        a.click();
        a.remove();
        ctx.timeout(() => URL.revokeObjectURL(href), 5000);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        dlMp3.disabled = false;
        dlMp3.textContent = t.saveMp3;
      }
    }

    /** 选了哪条成品：播放器、下载、另存与 A/B 的「改动后」一侧都指向它。 */
    function chooseOutput(key: string): void {
      pickedOutput = key;
      outputLoadKey = '';
      abKey = '';
      stopPreview();
      if (!key) {
        clearOutputPlayer();
        return;
      }
      void loadOutput(key);
      if (currentSession) renderAB(currentSession, state?.job?.phase === 'working');
    }

    /** 按 refineState 的 `files` 重建下拉；默认最近一条，用户选过的路径还在就保留。 */
    function renderOutputs(r: RefineState, busy: boolean): void {
      const files = r.files ?? [];
      if ((r.session?.id ?? '') !== outputsSessionId) {
        outputsSessionId = r.session?.id ?? '';
        pickedOutput = '';
        outputLoadKey = '';
        outputSeq += 1;
        // 不清 autoPickOutput：刚跑完任务时 settle() 会把它置 true，随后这里要落到最新成品。
        // 手动切会话时 chooseSession() 已经置 false，不会误选。
        clearOutputPlayer();
      }
      outputFiles = files;
      if (!files.some((f) => f.path === pickedOutput)) {
        // 切工程时只清空，不自动挑一条；只有刚跑完成品时才落到最新一条。
        pickedOutput = autoPickOutput && files.length ? files[files.length - 1]!.path : '';
        if (!pickedOutput) clearOutputPlayer();
        outputLoadKey = '';
      }
      autoPickOutput = false;
      const options = files.length ? [{ value: '', label: t.outputPick }, ...files.map((f) => ({ value: f.path, label: outputLabel(f) }))] : [];
      fillSelect(ui, outputSelect, options);
      outputSelect.value = pickedOutput;
      outputSelect.disabled = busy || !files.length;
      outputRow.hidden = !files.length;
      outputLine.hidden = !r.session;
      outputLine.textContent = files.length ? t.outputHint : t.outputNone;
      if (pickedOutput && outputLoadKey !== pickedOutput) {
        outputLoadKey = pickedOutput;
        void loadOutput(pickedOutput);
      }
    }

    /** 引擎没开也能点：弹出「正在启动引擎」并拉起引擎，后面的请求会等它就绪。 */
    function startEngineIfNeeded(): void {
      if (state?.ready) return;
      showEngineStartingPopup(ctx, t.engineStarting);
      void ctx.invoke('start').catch(() => undefined);
    }

    /** 主按钮在「开始翻唱 / 重新翻唱 / 重新混音 / 重新翻唱混音」之间切换，并说明本次会做什么。 */
    function updateCoverButton(): void {
      const action = actionOf();
      coverBtn.textContent =
        action === 'cover' ? t.cover
          : action === 'remix' ? t.remix
            : action === 'rerunMix' ? t.coverRerunMix
              : t.coverRerun;
      mixBlock.hidden = !selectedId;
      const dirty = selectedId && applied
        ? coverDirty(currentParams(), applied)
        : { inference: false, mix: false };
      const summary = selectedId ? summaries.find((s) => s.id === selectedId) : undefined;
      // 原地重跑必须有可用源：会话里有原声副本，或用户刚选了一个新文件；重混不需要。
      const needSource = actionNeedsSource(action) && !summary?.source;
      dirtyLine.textContent = needSource ? t.needSource
        : !selectedId ? ''
          : dirty.inference && dirty.mix ? t.coverDirtyBoth
            : dirty.inference ? t.coverDirtyInfer
              : dirty.mix ? t.coverDirtyMix
                : '';
      const busy = state?.job?.phase === 'working';
      coverBtn.disabled = busy || (action === 'cover' && !state?.uvr5) || needSource;
      biliBtn.disabled = busy || !state?.uvr5;
      biliQuery.disabled = busy;
      biliKind.disabled = busy;
      // 和声只在拆主唱时有意义；去混响强度在关闭时无效，且纯重混路径不参与。
      backGain.input.disabled = busy || !splitLead.checked;
      backGain.field.title = splitLead.checked ? '' : t.coverBackGainOff;
      dereverbStrength.input.disabled = busy || !dereverb.checked;
      dereverbStrength.field.title = dereverb.checked ? '' : t.coverDereverbOff;
      dereverbStrength.field.hidden = action === 'remix';
    }

    function biliKey(cand: BiliCandidate): string {
      return `${cand.bvid}:${cand.cid ?? 0}:${cand.p ?? 0}`;
    }

    function stopBiliPreview(): void {
      biliPreviewSeq += 1;
      biliAudio.pause();
      biliAudio.removeAttribute('src');
      if (biliAudioUrl) {
        URL.revokeObjectURL(biliAudioUrl);
        biliAudioUrl = '';
      }
      biliPreviewing = '';
    }

    /** 试听候选原声：后端下载 B 站音频，回来用面板里的 audio 直接放；再点一次停。 */
    async function previewBiliCandidate(cand: BiliCandidate): Promise<void> {
      const key = biliKey(cand);
      if (biliPreviewing === key) {
        stopBiliPreview();
        biliLine.textContent = '';
        biliLine.classList.remove('bad');
        if (lastBiliPick) renderBiliCandidates(lastBiliPick);
        return;
      }
      stopBiliPreview();
      const seq = biliPreviewSeq;
      biliLine.classList.remove('bad');
      biliLine.textContent = t.biliPreviewLoading(cand.title);
      try {
        const blob = await ctx.invokeBinary('biliPreview', [cand]);
        if (seq !== biliPreviewSeq) return;
        if (biliAudioUrl) URL.revokeObjectURL(biliAudioUrl);
        biliAudioUrl = URL.createObjectURL(blob);
        biliAudio.src = biliAudioUrl;
        biliPreviewing = key;
        biliLine.textContent = t.biliPreviewing(cand.title);
        if (lastBiliPick) renderBiliCandidates(lastBiliPick);
        await biliAudio.play();
      } catch (err) {
        if (seq !== biliPreviewSeq) return;
        stopBiliPreview();
        biliLine.textContent = errText(err);
        biliLine.classList.add('bad');
        if (lastBiliPick) renderBiliCandidates(lastBiliPick);
      }
    }

    /** 每次搜索都列候选：按相似度排序，用户点哪首就只跑哪首。 */
    function renderBiliCandidates(pick: BiliPickResp): void {
      lastBiliPick = pick;
      biliCandidates.textContent = '';
      for (const [index, cand] of pick.candidates.entries()) {
        const row = ui.h('div', 'rvc-library-row');
        const head = ui.h('div', 'rvc-library-head');
        head.append(
          ui.h('strong', '', cand.title),
          ui.pill(cand.durationSec > 0 ? ui.fmt.duration(cand.durationSec * 1000) : '—', 'plain'),
        );
        const meta = ui.h('div', 'rvc-detail', t.biliCandidateMeta(
          cand.author || '—',
          Math.max(0, cand.play).toLocaleString(),
          cand.artist || '',
        ));
        if (cand.matchLevel === 'partial') {
          meta.append(ui.h('div', 'rvc-detail', t.biliPartialTag));
        }
        if (cand.warnings?.includes('overlong')) {
          meta.append(ui.h('div', 'rvc-detail bad', t.biliOverlongTag));
        }
        const parts = cand.pages ?? [];
        const multi = (cand.partCount ?? parts.length) > 1;
        const acts = ui.actions();
        if (multi && parts.length) {
          // 多 P 合集：不提供整条下载，展开后按分 P 选；超长的分 P 直接禁用。
          meta.append(ui.h('div', 'rvc-detail', t.biliMultiPartTag(parts.length)));
          const partBox = ui.h('div', 'rvc-detail');
          partBox.hidden = true;
          const toggle = ui.button(t.biliShowParts(parts.length), {
            size: 'sm',
            onClick: () => {
              partBox.hidden = !partBox.hidden;
              toggle.textContent = partBox.hidden ? t.biliShowParts(parts.length) : t.biliHideParts;
            },
          });
          acts.append(toggle);
          for (const part of parts.slice(0, 20)) {
            const chosen: BiliCandidate = {
              ...cand,
              title: part.part ? `${cand.title} · ${part.part}` : `${cand.title} · P${part.page}`,
              durationSec: part.durationSec,
              p: part.page,
              cid: part.cid,
            };
            const partBtn = ui.button(
              `${part.page}. ${part.part || '—'} · ${ui.fmt.duration(part.durationSec * 1000)}`,
              {
                size: 'sm',
                onClick: () => {
                  if (part.overlong) return;
                  void runBili([chosen]);
                },
              },
            );
            const listenBtn = ui.button(
              biliPreviewing === biliKey(chosen) ? t.biliPreviewStop : t.biliPreview,
              { size: 'sm', onClick: () => void previewBiliCandidate(chosen) },
            );
            if (part.overlong) {
              partBtn.disabled = true;
              partBtn.title = t.biliPartOverlongTag;
              listenBtn.disabled = true;
              listenBtn.title = t.biliPartOverlongTag;
            }
            const partRow = ui.actions();
            partRow.append(partBtn, listenBtn);
            partBox.append(partRow);
          }
          const rest = parts.length - 20;
          if (rest > 0) partBox.append(ui.h('div', 'rvc-detail', `…+${rest}`));
          row.append(head, meta, acts, partBox);
          biliCandidates.append(row);
          continue;
        }
        // 拿不准版本时先听原声；带上后面的候选：用户选的那条失效/412 时还能自动换下一条。
        acts.append(
          ui.button(biliPreviewing === biliKey(cand) ? t.biliPreviewStop : t.biliPreview, {
            size: 'sm', onClick: () => void previewBiliCandidate(cand),
          }),
          ui.button(t.biliUse, { size: 'sm', onClick: () => void runBili(pick.candidates.slice(index)) }),
        );
        row.append(head, meta, acts);
        biliCandidates.append(row);
      }
    }

    /** 面板「B 站搜索」：搜索后总是列出按相似度排序的候选，用户点一首再生成。 */
    async function runBili(chosen?: BiliCandidate[]): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      biliLine.classList.remove('bad');
      stopBiliPreview();
      const query = biliQuery.value.trim();
      if (!query) { msg.textContent = t.biliNeedSong; msg.classList.add('bad'); return; }
      if (!state?.uvr5) { msg.textContent = t.coverNeedsUvr; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      biliCandidates.textContent = '';
      let picked = chosen;
      if (!picked) {
        biliBtn.disabled = true;
        biliLine.textContent = t.biliSearching;
        try {
          const r = await ctx.invoke<BiliPickResp>('biliSearch', [query]);
          if (!r.candidates.length) {
            const skipped = r.skippedOverlong ? ` ${t.biliSkippedOverlong(r.skippedOverlong)}` : '';
            biliLine.textContent = `${t.biliNoResult}${skipped}`;
            biliLine.classList.add('bad');
            return;
          }
          // 每次搜索都列候选（按相似度排序），不再自动挑第一条直接跑几分钟。
          const diag = r.diag ? ` ${t.biliDiag({ tier: r.diag.tier, keyword: r.diag.keyword, filtered: r.diag.filtered })}` : '';
          const skipped = r.skippedOverlong ? ` ${t.biliSkippedOverlong(r.skippedOverlong)}` : '';
          biliLine.textContent = `${r.confident ? t.biliPickOne : t.biliLowConfidence(r.reason)}${diag}${skipped}`;
          biliLine.classList.toggle('bad', !r.confident);
          renderBiliCandidates(r);
          biliBtn.disabled = false;
          return;
        } catch (err) {
          biliLine.textContent = errText(err);
          biliLine.classList.add('bad');
          return;
        }
      }
      const best = picked[0]!;
      // 让面板上的 BGM 选择跟着这次的类型走，之后「重新混音」保持同一档。
      bgmMode.value = biliKind.value === 'clean' ? 'clean' : 'bgm';
      const params = currentParams();
      settledKey = '';
      msg.textContent = t.covering;
      biliLine.textContent = t.biliGenerating(best.title);
      try {
        await ctx.invoke('biliCover', [query, {
          withBgm: params.withBgm,
          voice: params.voice,
          pitch: params.pitch,
          indexRate: params.indexRate,
          protect: params.protect,
          vocalGain: params.vocalGainDb,
          format: params.format,
          clipMode: params.clipMode,
          chunkMode: params.chunkMode,
          keepSource: keepSource.checked,
          toLibrary: toLibrary.checked,
          candidates: picked.slice(0, 5),
          splitLead: splitLead.checked,
          dereverb: dereverb.checked,
          autoKey: pitchMode.value === 'auto',
          backGain: Number(backGain.input.value),
          dereverbStrength: Number(dereverbStrength.input.value),
          breathGuard: breathGuard.checked,
          highGuard: highGuard.checked,
          f0OctaveFix: f0OctaveFix.checked,
          highRescue: highRescue.checked,
        }]);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
        biliLine.textContent = '';
        biliBtn.disabled = false;
      }
    }

    async function onCoverClick(): Promise<void> {
      const action = actionOf();
      if (action === 'remix') return runRemix();
      if (action === 'rerun' || action === 'rerunMix') return rerunCover();
      return run();
    }

    function chooseSession(id: string): void {
      selectedId = id;
      sessionSelect.value = id;
      // 切工程时丢掉上一次选的新文件，音频输入改显示这个会话的原声（没有就提示未选）。
      pickedPath = null;
      pickedName = '';
      bindSource();
      // 成品选择也回到这个会话的最近一条。
      outputsSessionId = '';
      pickedOutput = '';
      outputLoadKey = '';
      outputSeq += 1;
      // 选中老工程时不自动把某条成品塞进播放器；等用户在「成品」里选。
      autoPickOutput = false;
      clearOutputPlayer();
      outputSelect.value = '';
      mixKey = '';
      rangeParamsKey = '';
      peaks = null;
      peaksKey = '';
      selStart = 0;
      selEnd = 0;
      pitchData = null;
      pitchKey = '';
      pitchList.textContent = '';
      pitchLine.textContent = t.pitchHint;
      abKey = '';
      abLoaded = false;
      stopAB();
      updateRangeLine();
      drawWave();
      // 顶部参数等 refineState 回来再按会话回填（置空强制走一次回填）。
      appliedSessionId = '';
      void loadRefine(id);
    }

    /** 会话里的「歌名」：优先原始上传 / B 站视频标题；老会话的 source.* 不算名字。 */
    function songName(s: SessionSummary): string {
      const base = s.source?.name ?? '';
      if (base && !/^source\.[^.]+$/i.test(base)) return base.replace(/\.[^.]+$/, '');
      const copy = s.source?.file ?? '';
      return copy && !/^source\.[^.]+$/i.test(copy) ? copy.replace(/\.[^.]+$/, '') : t.unnamed;
    }

    function renderRecent(r: RefineState): void {
      const key = JSON.stringify(r.sessions.map((s) => [
        s.id, s.updatedAt, s.bytes, s.voice, s.source, s.outputFiles,
      ]));
      if (key === recentKey) return;
      recentKey = key;
      exportForm = null;
      libraryForm = null;
      recentList.textContent = '';
      if (!r.sessions.length) {
        recentList.append(ui.h('div', 'rvc-detail', t.recentEmpty));
        return;
      }
      for (const s of r.sessions) {
        const row = ui.h('div', 'rvc-recent');
        const head = ui.h('div', 'rvc-recent-head');
        head.append(
          ui.h('strong', '', songName(s)),
          ui.h('span', '', [
            s.voice ? t.voiceLabel(s.voice) : '',
            t.recentMeta(new Date(s.updatedAt).toLocaleString(), ui.fmt.duration(s.durationSec * 1000), ''),
          ].filter(Boolean).join(' · ')),
        );
        const source = ui.h('div', 'rvc-detail', s.source
          ? t.recentSource(s.source.file, ui.fmt.bytes(s.source.bytes))
          : t.recentNoSource);
        const last = s.outputFiles[s.outputFiles.length - 1];
        const output = ui.h('div', 'rvc-detail', last
          ? t.recentOutput(last.path.replace(/^out\//, ''), ui.fmt.bytes(last.bytes))
          : t.recentNoOutput);
        const acts = ui.actions();
        // 「打开文件夹」：直接在资源管理器里打开这个会话目录（原声、分轨、成品都在里面）。
        let rowOpenLine: HTMLElement | null = null;
        const resumeBtn = ui.button(t.recentResume, {
          size: 'sm',
          onClick: () => {
            chooseSession(s.id);
            // 「继续编辑」直接在新标签页打开该会话的全屏调音台（带着会话号，打开即选中对应会话）。
            window.open(mixerUrl(window.location, s.id), '_blank');
          },
        });
        resumeBtn.title = t.recentResumeTitle;
        acts.append(
          resumeBtn,
          ui.button(t.recentExport, { size: 'sm', onClick: () => toggleExport(row, s) }),
          ui.button(t.librarySave, { size: 'sm', onClick: () => toggleLibrary(row, s) }),
          ui.button(t.recentRowOpen, {
            size: 'sm',
            onClick: () => {
              void (async () => {
                rowOpenLine ??= ui.h('div', 'rvc-detail');
                if (!rowOpenLine.isConnected) row.append(rowOpenLine);
                try {
                  const r = await ctx.invoke<{ dir: string }>('sessionOpen', [s.id]);
                  rowOpenLine.textContent = t.recentRowOpenDone(r.dir);
                  rowOpenLine.classList.remove('bad');
                } catch (err) {
                  rowOpenLine.textContent = errText(err);
                  rowOpenLine.classList.add('bad');
                }
              })();
            },
          }),
          ui.button(t.sessionDelete, { size: 'sm', onClick: () => void deleteById(s.id) }),
        );
        if (s.id === selectedId) {
          head.prepend(ui.pill(t.using, 'on'));
        }
        row.append(head, source, output, acts);
        recentList.append(row);
      }
    }

    /** 另存：先调浏览器原生保存框（File System Access），不支持或拒绝时退回下载，全程不碰 PowerShell。 */
    function toggleExport(row: HTMLElement, s: SessionSummary): void {
      if (exportForm) {
        exportForm.remove();
        exportForm = null;
      }
      const form = ui.h('div', 'rvc-recent-form');
      const name = ui.input({ value: `cover-${songName(s)}` });
      // 当前会话有选中的成品时，另存默认就存它；其它会话仍按最新混音。
      const picked = s.id === selectedId ? outputFiles.find((f) => f.path === pickedOutput) : undefined;
      const which = ui.select({
        value: picked ? 'current' : 'output',
        options: [
          ...(picked ? [{
            value: 'current',
            label: t.exportCurrent(outputKindLabel(picked), picked.format.toUpperCase()),
          }] : []),
          { value: 'output', label: t.exportOutput },
          ...(s.source ? [{ value: 'source', label: t.exportSource }] : []),
        ],
      });
      const line = ui.h('div', 'rvc-detail', t.exportHint);
      const grid = ui.h('div', 'rvc-grid');
      grid.append(ui.field(t.exportName, name), ui.field(t.exportWhich, which));
      const acts = ui.actions();
      const save = ui.button(t.exportPick, {
        variant: 'primary', size: 'sm', onClick: () => void doExport(s, name, which, line),
      });
      const cancel = ui.button(t.exportCancel, {
        size: 'sm',
        onClick: () => {
          form.remove();
          if (exportForm === form) exportForm = null;
        },
      });
      acts.append(save, cancel);
      form.append(grid, acts, line);
      row.after(form);
      exportForm = form;
    }

    function targetOf(file: SessionOutputFile): LibraryTarget {
      // 老会话没有 mediaKind，按文件名兜底（清唱文件固定 clean-*）。
      const kind: 'clean' | 'cover' = file.mediaKind ?? (file.path.includes('clean-') ? 'clean' : 'cover');
      return { media: file.kind, index: file.index, format: file.format, kind };
    }

    function toggleLibrary(row: HTMLElement, s: SessionSummary): void {
      if (libraryForm) {
        libraryForm.remove();
        libraryForm = null;
      }
      const form = ui.h('div', 'rvc-recent-form');
      const name = ui.input({ value: songName(s) });
      const version = ui.select({ value: '', options: [{ value: '', label: t.libraryLoading }] });
      const line = ui.h('div', 'rvc-detail', t.libraryHint);
      let target: LibraryTarget | undefined;
      const save = ui.button(t.libraryConfirm, {
        variant: 'primary', size: 'sm', onClick: () => void doLibrarySave(s, target, name, line),
      });
      const cancel = ui.button(t.libraryCancel, {
        size: 'sm',
        onClick: () => {
          form.remove();
          if (libraryForm === form) libraryForm = null;
        },
      });
      const acts = ui.actions();
      acts.append(save, cancel);
      const grid = ui.h('div', 'rvc-grid');
      grid.append(ui.field(t.libraryName, name), ui.field(t.libraryVersion, version));
      form.append(grid, acts, line);
      row.after(form);
      libraryForm = form;

      // 列出这个会话的全部成品（混音 + 母带），默认最近一条；类型跟着所选版本走。
      void (async () => {
        try {
          const r = await ctx.invoke<{ files: SessionOutputFile[] }>('sessionFiles', [s.id]);
          if (!r.files.length) {
            version.textContent = '';
            const empty = ui.h('option', null, t.exportNeedOutput);
            empty.value = '';
            version.append(empty);
            save.disabled = true;
            return;
          }
          fillSelect(ui, version, r.files.map((file, at) => ({
            value: String(at),
            label: t.libraryVersionOption(
              new Date(file.at).toLocaleTimeString(),
              file.format.toUpperCase(),
              file.mediaKind === 'clean' || (!file.mediaKind && file.path.includes('clean-'))
                ? t.libraryKindClean
                : t.libraryKindCover,
              ui.fmt.bytes(file.bytes),
            ),
          })));
          const pick = (): void => {
            target = targetOf(r.files[Number(version.value)] ?? r.files[r.files.length - 1]!);
            line.classList.remove('bad');
            line.textContent = t.libraryHint;
          };
          version.value = String(r.files.length - 1);
          version.addEventListener('change', pick);
          pick();
        } catch (err) {
          line.textContent = errText(err);
          line.classList.add('bad');
          save.disabled = true;
        }
      })();
    }

    async function doLibrarySave(
      s: SessionSummary,
      target: LibraryTarget | undefined,
      name: HTMLInputElement,
      line: HTMLElement,
    ): Promise<void> {
      line.classList.remove('bad');
      if (!target) {
        line.textContent = t.exportNeedOutput;
        line.classList.add('bad');
        return;
      }
      line.textContent = t.librarySaving;
      try {
        const r = await ctx.invoke<{
          entry: { title: string; bytes: number }; duplicate: boolean;
          stats: { totalBytes: number; maxBytes: number };
        }>('librarySave', [s.id, target.media, target.index, target.kind, name.value.trim()]);
        const over = r.stats.maxBytes > 0 && r.stats.totalBytes > r.stats.maxBytes;
        let text = r.duplicate
          ? t.libraryDuplicate(r.entry.title)
          : t.librarySaved(`${r.entry.title}_${target.kind === 'clean' ? '清唱' : '翻唱'}cover`, ui.fmt.bytes(r.entry.bytes));
        if (over) text = `${text} · ${t.libraryOver}`;
        line.textContent = text;
        line.classList.toggle('bad', over);
        ui.toast(text);
        void loadLibrary(true);
      } catch (err) {
        line.textContent = errText(err);
        line.classList.add('bad');
      }
    }

    // ---- 翻唱库面板 ---------------------------------------------------------

    function libKind(entry: LibraryEntryView): string {
      return entry.kind === 'clean' ? t.libraryKindClean : t.libraryKindCover;
    }

    function setLibrarySort(sort: 'recent' | 'name' | 'random'): void {
      libSort = sort;
      libPage = 0;
      if (sort === 'random') libShuffle = shuffled((libState?.entries ?? []).map((entry) => entry.id));
      renderLibrary(libState, true);
    }

    function renderLibrary(data: LibraryState | null, force = false): void {
      libState = data;
      if (!data) return;
      const key = JSON.stringify([data.maxBytes, data.entries.map((entry) => [
        entry.id, entry.title, entry.kind, entry.bytes, entry.durationSec, entry.createdAt,
      ])]);
      if (!force && key === libKey) return;
      libKey = key;
      const over = data.maxBytes > 0 && data.totalBytes > data.maxBytes;
      librarySummary.textContent = `${t.libraryUsage(
        data.count,
        ui.fmt.bytes(data.totalBytes),
        data.maxBytes > 0 ? ui.fmt.bytes(data.maxBytes) : t.libraryUnlimited,
      )}${over ? ` · ${t.libraryOver}` : ''}`;
      librarySummary.classList.toggle('bad', over);
      if (document.activeElement !== libraryCapInput) {
        libraryCapInput.value = String(Math.round(data.maxBytes / (1024 * 1024 * 1024)));
      }
      for (const btn of libSortBar.querySelectorAll('button')) {
        btn.dataset.on = btn.dataset.sort === libSort ? '1' : '0';
      }
      libraryList.textContent = '';
      const filtered = data.entries.filter((entry) => libFilter === 'all' || entry.kind === libFilter);
      let sorted: LibraryEntryView[];
      if (libSort === 'name') {
        sorted = [...filtered].sort((a, b) =>
          a.title.localeCompare(b.title, 'zh') || Date.parse(b.createdAt) - Date.parse(a.createdAt));
      } else if (libSort === 'random') {
        if (!libShuffle.length) libShuffle = shuffled(data.entries.map((entry) => entry.id));
        const rank = new Map(libShuffle.map((id, at) => [id, at]));
        sorted = [...filtered].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
      } else {
        sorted = [...filtered].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      }
      const pages = Math.max(1, Math.ceil(sorted.length / 5));
      libPage = Math.min(libPage, pages - 1);
      const pageItems = sorted.slice(libPage * 5, libPage * 5 + 5);
      libPageLine.textContent = t.libraryPage(libPage + 1, pages, sorted.length);
      libPrev.disabled = libPage <= 0;
      libNext.disabled = libPage >= pages - 1;
      if (!pageItems.length) {
        libraryList.append(ui.h('div', 'rvc-detail', data.entries.length ? t.libraryEmptyFilter : t.libraryEmpty));
        return;
      }
      for (const entry of pageItems) {
        const row = ui.h('div', 'rvc-library-row');
        const head = ui.h('div', 'rvc-library-head');
        head.append(
          ui.h('strong', '', entry.title),
          ui.pill(entry.kind === 'clean' ? t.libraryKindClean : t.libraryKindCover, entry.kind === 'clean' ? 'on' : 'plain'),
        );
        const duration = entry.durationSec > 0 ? ui.fmt.duration(entry.durationSec * 1000) : '—';
        const meta = ui.h('div', 'rvc-detail', t.libraryMeta(
          libKind(entry),
          duration,
          `${ui.fmt.bytes(entry.bytes)} · ${entry.format.toUpperCase()}`,
        ));
        const source = ui.h('div', 'rvc-detail', entry.sessionId
          ? t.librarySource(`${entry.sessionId.slice(0, 12)}…`)
          : t.libraryNoSource);
        const acts = ui.actions();
        acts.append(
          ui.button(libPlaying === entry.id ? t.libraryStopListen : t.libraryListen, {
            size: 'sm', onClick: () => void previewLibrary(entry),
          }),
          ui.button(t.libraryDelete, { size: 'sm', onClick: () => void deleteLibrary(entry) }),
        );
        row.append(head, meta, source, acts);
        libraryList.append(row);
      }
    }

    function stopLibraryPreview(): void {
      libraryAudio.pause();
      libraryAudio.removeAttribute('src');
      if (libUrl) {
        URL.revokeObjectURL(libUrl);
        libUrl = null;
      }
      libPlaying = '';
      libraryLine.textContent = '';
    }

    async function saveLibraryCap(): Promise<void> {
      libraryLine.classList.remove('bad');
      const gb = Math.max(0, Math.min(1000, Math.round(Number(libraryCapInput.value) || 0)));
      libraryCapInput.value = String(gb);
      try {
        await ctx.setConfig('world:rvc:service', { 'worlds.rvc.libraryMaxGb': gb });
        libraryLine.textContent = t.libraryMaxSaved(gb);
        // 配置已热更新：重读一次，让库面板与配置页同源。
        await loadLibrary(true);
      } catch (err) {
        libraryLine.textContent = errText(err);
        libraryLine.classList.add('bad');
      }
    }

    async function loadLibrary(force = false): Promise<void> {
      const seq = ++libSeq;
      try {
        const data = await ctx.invoke<LibraryState>('libraryState');
        if (seq !== libSeq) return;
        if (libPlaying && !data.entries.some((entry) => entry.id === libPlaying)) stopLibraryPreview();
        renderLibrary(data, force);
      } catch (err) {
        if (seq === libSeq) {
          libraryLine.textContent = errText(err);
          libraryLine.classList.add('bad');
        }
      }
    }

    async function previewLibrary(entry: LibraryEntryView): Promise<void> {
      libraryLine.textContent = '';
      libraryLine.classList.remove('bad');
      if (libPlaying === entry.id) {
        stopLibraryPreview();
        renderLibrary(libState, true);
        return;
      }
      try {
        const blob = await ctx.invokeBinary('libraryFile', [entry.id]);
        if (libUrl) URL.revokeObjectURL(libUrl);
        libUrl = URL.createObjectURL(blob);
        libraryAudio.src = libUrl;
        libPlaying = entry.id;
        libraryLine.textContent = t.libraryPlaying(entry.title);
        renderLibrary(libState, true);
        await libraryAudio.play();
      } catch (err) {
        libPlaying = '';
        libraryLine.textContent = errText(err);
        libraryLine.classList.add('bad');
        renderLibrary(libState, true);
      }
    }

    async function deleteLibrary(entry: LibraryEntryView): Promise<void> {
      const ok = await ui.confirm({
        title: t.libraryDelete,
        body: t.libraryDeleteConfirm(entry.title),
        danger: true,
      });
      if (!ok) return;
      libraryLine.textContent = '';
      libraryLine.classList.remove('bad');
      try {
        if (libPlaying === entry.id) stopLibraryPreview();
        const data = await ctx.invoke<LibraryState>('libraryDelete', [entry.id]);
        libKey = '';
        renderLibrary(data);
        libraryLine.textContent = t.libraryDeleted(entry.title);
      } catch (err) {
        libraryLine.textContent = errText(err);
        libraryLine.classList.add('bad');
      }
    }

    function extOf(file: string): string {
      const match = /\.[a-z0-9]{1,5}$/i.exec(file);
      return match ? match[0].toLowerCase() : '.wav';
    }

    interface SaveHandle {
      name: string;
      createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
    }
    type SavePicker = (options: { suggestedName?: string }) => Promise<SaveHandle>;

    function savePicker(): SavePicker | null {
      const host = window as unknown as { showSaveFilePicker?: SavePicker };
      return typeof host.showSaveFilePicker === 'function' ? host.showSaveFilePicker.bind(window) : null;
    }

    async function doExport(
      s: SessionSummary,
      name: HTMLInputElement,
      which: HTMLSelectElement,
      line: HTMLElement,
    ): Promise<void> {
      line.textContent = t.exportHint;
      line.classList.remove('bad');
      const picked = which.value === 'current'
        ? outputFiles.find((f) => f.path === pickedOutput)
        : undefined;
      const ext = which.value === 'source'
        ? extOf(s.source?.file ?? '')
        : picked ? `.${picked.format}` : `.${s.outputFiles[s.outputFiles.length - 1]?.format ?? 'wav'}`;
      const base = (name.value.trim() || `cover-${songName(s)}`)
        .replace(/\.(wav|mp3|flac|ogg|m4a)$/i, '')
        .replace(/[\\/:*?"<>|]/g, ' ')
        .trim() || `cover-${songName(s)}`;
      const suggested = `${base}${ext}`;
      // 原生保存框必须在点击的同一拍里调起，所以先开框、再取字节。
      let handle: SaveHandle | null = null;
      const picker = savePicker();
      if (picker) {
        try {
          handle = await picker({ suggestedName: suggested });
        } catch (err) {
          // 用户取消就什么都不做；不安全上下文/被策略禁用则退回下载。
          if ((err as { name?: string } | null)?.name === 'AbortError') return;
        }
      }
      try {
        const args = picked ? [s.id, picked.kind, picked.index] : [s.id, which.value];
        const r = await ctx.invoke<{
          name: string; ext: string; bytes: number; mime: string; base64: string;
        }>('sessionFile', args);
        const blob = blobFromBase64(r.base64, r.mime);
        if (handle) {
          const writable = await handle.createWritable();
          await writable.write(blob);
          await writable.close();
          line.textContent = t.exportDone(handle.name, ui.fmt.bytes(blob.size));
          ui.toast(line.textContent);
        } else {
          const href = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = href;
          link.download = suggested;
          link.click();
          ctx.timeout(() => URL.revokeObjectURL(href), 30_000);
          line.textContent = t.exportDownloaded(suggested);
          ui.toast(line.textContent);
        }
      } catch (err) {
        line.textContent = errText(err);
        line.classList.add('bad');
      }
    }

    async function saveRetention(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      retentionLine.classList.remove('bad');
      const days = Math.max(0, Math.floor(Number(daysInput.value) || 0));
      const gb = Math.max(0, Number(gbInput.value) || 0);
      try {
        await ctx.setConfig('world:rvc:service', {
          'worlds.rvc.sessionDays': days,
          'worlds.rvc.sessionMaxGb': gb,
        });
        retentionLine.textContent = t.retentionSaved(days, gb);
        // 配置已经热更新，重读一次让 days/maxGb 与配置页保持同源。
        await loadRefine(selectedId);
      } catch (err) {
        retentionLine.textContent = errText(err);
        retentionLine.classList.add('bad');
      }
    }

    function renderRefine(r: RefineState): void {
      fillSelect(ui, sessionSelect, [
        { value: '', label: t.sessionPick },
        ...r.sessions.map((s) => ({
          value: s.id,
          label: [s.id, s.voice ? t.voiceLabel(s.voice) : '', t.sessionLine(ui.fmt.duration(s.durationSec * 1000), ui.fmt.bytes(s.bytes), s.outputs)]
            .filter(Boolean)
            .join(' · '),
        })),
      ]);
      const session = r.session;
      summaries = r.sessions;
      selectedId = session?.id ?? '';
      // 选段重跑留下的 range 段带着「重跑前」备份：把它接到卡片里的「还原」上。
      // `reverted` 持久在 session.json 里，刷新/重启后仍然知道哪条已经还原过。
      const revertible = (session?.segments ?? []).filter(
        (item) => item.kind === 'range' && item.backup && item.reverted !== true,
      );
      lastRangeSegId = revertible.length ? revertible[revertible.length - 1].id : '';
      rangeRevertBtn.disabled = !lastRangeSegId;
      renderRangeHistory(session, state?.job?.phase === 'working');
      // 先定 selectedId 再刷音源，避免轮询时控件还停在上一个会话。
      bindSource();
      sessionSelect.value = selectedId;
      // 换会话时把顶部参数按会话回填（「继续编辑」也走这里），之后不再覆盖用户正在改的值。
      if (session && session.id !== appliedSessionId) {
        appliedSessionId = session.id;
        const defaults = session.converted.defaults;
        pitch.value = String(defaults.pitch);
        indexRate.value = String(defaults.indexRate);
        protect.value = String(protectPercent(defaults.protect));
        chunk.value = defaults.chunkMode ?? (defaults.chunk === false ? 'full' : 'fixed');
        voiceSelect.value = session.engine.voice || '';
        setSlider(vocalGainDb, session.mix.vocalGainDb);
        setSlider(instGainDb, session.mix.instGainDb);
        setSlider(fadeIn, session.mix.fadeInSec);
        setSlider(fadeOut, session.mix.fadeOutSec);
        setSlider(backGain, session.mix.backGain ?? state?.defaults?.backGain ?? 0.4);
        setSlider(dereverbStrength, session.mix.dereverbStrength ?? state?.defaults?.dereverbStrength ?? 0.6);
        mixFormat.value = lastFormatOf(session);
        clipMode.value = session.mix.clipMode ?? (state?.defaults?.clipMode === 'scale' ? 'scale' : 'limit');
        bgmMode.value = session.mix.withBgm === false ? 'clean' : 'bgm';
        applied = appliedFromSession(session);
        mixKey = `${session.id}:${JSON.stringify(session.mix)}`;
      }
      if (session) {
        // 只在会话或混音参数真的变了时才回填滑杆，避免轮询把用户正在拖的值弹回去。
        const key = `${session.id}:${JSON.stringify(session.mix)}`;
        if (key !== mixKey) {
          mixKey = key;
          setSlider(vocalGainDb, session.mix.vocalGainDb);
          setSlider(instGainDb, session.mix.instGainDb);
          setSlider(fadeIn, session.mix.fadeInSec);
          setSlider(fadeOut, session.mix.fadeOutSec);
          setSlider(backGain, session.mix.backGain ?? state?.defaults?.backGain ?? 0.4);
          setSlider(dereverbStrength, session.mix.dereverbStrength ?? state?.defaults?.dereverbStrength ?? 0.6);
          clipMode.value = session.mix.clipMode ?? (state?.defaults?.clipMode === 'scale' ? 'scale' : 'limit');
          bgmMode.value = session.mix.withBgm === false ? 'clean' : 'bgm';
        }
      }
      if (session) {
        const defaults = session.converted.defaults;
        const pk = `${session.id}:${defaults.pitch}:${defaults.indexRate}:${defaults.protect}`;
        if (pk !== rangeParamsKey) {
          rangeParamsKey = pk;
          rangePitch.value = String(defaults.pitch);
          rangeIndex.value = String(defaults.indexRate);
          rangeProtect.value = String(protectPercent(defaults.protect));
        }
      }
      if (selectedId && peaksKey !== selectedId) void loadPeaks(selectedId);
      if (selectedId && pitchKey !== selectedId) {
        // 换会话先清掉上一个会话的曲线与母带读数，别让旧数据叠在新波形上。
        pitchData = null;
        pitchKey = '';
        pitchLine.textContent = state?.ready ? t.pitchLoading : t.pitchNeedsReady;
        pitchList.textContent = '';
        masterLine.textContent = '';
        editSeq += 1;
        editF0 = null;
        editBase = null;
        editDisk = null;
        editNotes = [];
        editSaved = false;
        editDirty = false;
        editSaver.cancel();
        editSaveState = 'idle';
        editSaveError = null;
        pendingClear = false;
        undoStack.clear();
        drawMode = false;
        painting = false;
        viewStart = 0;
        viewEnd = 0;
        paintBtn.textContent = t.pitchPaint;
        paintBtn.classList.remove('is-active');
        paintBtn.setAttribute('aria-pressed', 'false');
        editHint.textContent = t.pitchEditHint;
        canvas.style.cursor = '';
        editLine.textContent = state?.ready ? t.pitchLoading : t.pitchNeedsReady;
        drawWave();
        if (state?.ready) void loadPitch(selectedId);
      }
      if (!selectedId) {
        peaks = null;
        peaksKey = '';
        selStart = 0;
        selEnd = 0;
        editSeq += 1;
        editF0 = null;
        editBase = null;
        editDisk = null;
        editNotes = [];
        editSaved = false;
        editDirty = false;
        editSaver.cancel();
        editSaveState = 'idle';
        editSaveError = null;
        pendingClear = false;
        undoStack.clear();
        drawMode = false;
        painting = false;
        viewStart = 0;
        viewEnd = 0;
        paintBtn.textContent = t.pitchPaint;
        paintBtn.classList.remove('is-active');
        paintBtn.setAttribute('aria-pressed', 'false');
        editHint.textContent = t.pitchEditHint;
        canvas.style.cursor = '';
        refreshEditLine();
        updateRangeLine();
        drawWave();
      }
      const busy = state?.job?.phase === 'working';
      sessionSelect.disabled = busy || !r.sessions.length;
      vocalGainDb.input.disabled = busy || !session;
      instGainDb.input.disabled = busy || !session;
      fadeIn.input.disabled = busy || !session;
      fadeOut.input.disabled = busy || !session;
      mixFormat.disabled = busy || !session;
      clipMode.disabled = busy || !session;
      rangePitch.disabled = busy || !session;
      rangeIndex.disabled = busy || !session;
      rangeProtect.disabled = busy || !session;
      rerunRangeBtn.disabled = busy || !session;
      auditionBtn.disabled = busy || !session;
      f0Btn.disabled = busy || !session;
      f0EditBtn.disabled = busy || !session || !(editSaved || editDirty);
      const editDisabled = busy || !session || !state?.ready || !editF0;
      noteSelect.disabled = editDisabled;
      editCenter.input.disabled = editDisabled;
      editFlatten.input.disabled = editDisabled;
      editTranspose.input.disabled = editDisabled;
      editTransposeNumber.disabled = editDisabled;
      quantBtn.disabled = editDisabled || !editNotes.length;
      transposeBtn.disabled = editDisabled;
      paintBtn.disabled = editDisabled;
      syncUndoBtn();
      editResetBtn.disabled = editDisabled || (!editSaved && !editDirty);
      syncRestoreSelectionBtn();
      // 音高框由自动/手动与忙闲共同决定；每次轮询都重算，避免把自动禁用覆盖掉。
      syncPitchMode();
      indexRate.disabled = busy;
      protect.disabled = busy;
      chunk.disabled = busy;
      backGain.input.disabled = busy;
      dereverbStrength.input.disabled = busy;
      voiceSelect.disabled = busy;
      masterPreset.disabled = busy || !session;
      masterFormat.disabled = busy || !session;
      masterBtn.disabled = busy || !session || !session.outputs.length;
      deleteBtn.disabled = busy || !session;
      cleanupBtn.disabled = busy;
      mixerBtn.disabled = false;
      if (!selectedId) {
        pitchData = null;
        pitchKey = '';
        pitchLine.textContent = t.pitchHint;
        pitchList.textContent = '';
        masterLine.textContent = '';
      } else if (!state?.ready && !pitchData) {
        pitchLine.textContent = t.pitchNeedsReady;
      }
      currentSession = session;
      renderOutputs(r, busy);
      renderAB(session, busy);
      refineDisk.textContent = t.refineDisk(r.days, r.maxGb);
      // 保留策略与配置页同一份设置：轮询时刷新，正在输入的框不抢。
      if (document.activeElement !== daysInput) daysInput.value = String(r.days);
      if (document.activeElement !== gbInput) gbInput.value = String(r.maxGb);
      refineLine.textContent = session
        ? [
            session.engine.kind,
            session.engine.voice ? t.voiceLabel(session.engine.voice) : '',
            session.engine.modelSampleRate ? `${session.engine.modelSampleRate} Hz` : '',
            t.rangeSegments(session.segments.filter((item) => item.kind === 'range').length),
          ].filter(Boolean).join(' · ')
        : t.noSession;
      renderRecent(r);
      renderSegments(session, busy);
      updateCoverButton();
    }

    /** 上一页 / 页码 / 下一页；两个列表共用。 */
    function pagerRow(
      page: number,
      pages: number,
      total: number,
      label: (page: number, pages: number, total: number) => string,
      go: (page: number) => void,
    ): HTMLElement {
      const acts = ui.actions();
      const prev = ui.button(t.libraryPrev, { size: 'sm', onClick: () => go(page - 1) });
      prev.disabled = page <= 0;
      const next = ui.button(t.libraryNext, { size: 'sm', onClick: () => go(page + 1) });
      next.disabled = page >= pages - 1;
      acts.append(prev, ui.h('span', 'rvc-detail', label(page + 1, pages, total)), next);
      return acts;
    }

    /** 重跑历史：按时间倒序；每条可单独还原，也可「回到这次之前」。 */
    function renderRangeHistory(session: RefineSession | null, busy: boolean): void {
      const ranges = (session?.segments ?? [])
        .map((segment, index) => ({ segment, index }))
        .filter(({ segment }) => segment.kind === 'range')
        .sort((a, b) => Date.parse(b.segment.at) - Date.parse(a.segment.at) || b.index - a.index);
      rangeHistoryList.textContent = '';
      if (!ranges.length) {
        rangeHistoryLine.textContent = session ? t.rangeHistoryEmpty : t.noSession;
        return;
      }
      rangeHistoryLine.textContent = t.rangeHistoryCount(ranges.length);
      for (const { segment } of ranges) {
        const head = ui.h('div', 'rvc-seg-head');
        head.append(
          ui.h('strong', '', segment.at ? new Date(segment.at).toLocaleString() : '—'),
          ui.h('span', '', t.rangeHistorySpan(fmtSeconds(segment.start), fmtSeconds(segment.end))),
        );
        const status = ui.h('div', 'rvc-detail', segment.reverted
          ? t.rangeHistoryReverted
          : segment.backup ? t.rangeHistoryPending : t.rangeHistoryNoBackup);
        const one = ui.button(t.rangeHistoryRevertOne, {
          size: 'sm', onClick: () => void revertRangeEntry(segment.id),
        });
        const to = ui.button(t.rangeHistoryRevertTo, {
          size: 'sm', onClick: () => void revertRangesToEntry(segment.id),
        });
        to.title = t.rangeHistoryRevertToHint;
        const canRestore = Boolean(segment.backup) && !busy;
        one.disabled = !canRestore;
        to.disabled = !canRestore;
        const acts = ui.actions();
        acts.append(one, to);
        const row = ui.h('div', 'rvc-seg');
        row.append(head, status, acts);
        rangeHistoryList.append(row);
      }
    }

    /** 渲染 20 秒段落列表；每页 12 段，每段带独立参数与重做/静音/还原/切分/合并。 */
    function renderSegments(session: RefineSession | null, busy: boolean, force = false): void {
      const segments = (session?.segments ?? []).filter((item) => item.kind === 'segment');
      const key = session
        ? `${session.id}:${JSON.stringify(segments.map((item) => [
            item.id, item.start, item.end, item.revision, item.params, item.muted, item.backup,
          ]))}`
        : '';
      if (key === segKey && !force) {
        // 数据没变，只同步禁用状态（引擎就绪、任务进行中会变）。
        for (const el of Array.from(segmentList.querySelectorAll<HTMLButtonElement>('button[data-need-model]'))) {
          el.disabled = busy;
        }
        return;
      }
      // 数据变了才回到第 1 页；手动翻页或轮询重渲染都保留当前页。
      if (key !== segKey) segmentPage = 0;
      segKey = key;
      segmentList.textContent = '';
      if (!segments.length) {
        segmentLine.textContent = `${t.segmentCutHint} ${t.segmentEmpty}`;
        return;
      }
      segmentLine.textContent = t.segmentCutHint;
      const paged = paginate(segments, segmentPage, 12);
      segmentPage = paged.page;
      for (const segment of paged.items) {
        const head = ui.h('div', 'rvc-seg-head');
        head.append(
          ui.h('strong', '', segment.id),
          ui.h('span', '', t.segmentLine(fmtSeconds(segment.start), fmtSeconds(segment.end))),
        );

        const rowPitch = ui.input({ value: String(segment.params.pitch) });
        rowPitch.type = 'number';
        rowPitch.min = '-24';
        rowPitch.max = '24';
        rowPitch.step = '1';
        const rowIndex = ui.input({ value: String(segment.params.indexRate) });
        rowIndex.type = 'number';
        rowIndex.min = '0';
        rowIndex.max = '1';
        rowIndex.step = '0.05';
        const rowProtect = ui.input({ value: String(protectPercent(segment.params.protect)) });
        rowProtect.type = 'number';
        rowProtect.min = '0';
        rowProtect.max = '100';
        rowProtect.step = '1';
        const rowKnobs = ui.h('div', 'rvc-grid');
        rowKnobs.append(ui.field(t.pitch, rowPitch), ui.field(t.indexRate, rowIndex), ui.field(t.protect, rowProtect));

        const redoBtn = ui.button(t.segmentRedo, {
          variant: 'primary', size: 'sm',
          onClick: () => void segmentAction('segmentRedo', segment, {
            pitch: Number(rowPitch.value), indexRate: Number(rowIndex.value), protect: protectValue(rowProtect.value),
          }),
        });
        redoBtn.dataset.needModel = '1';
        const muteBtn = ui.button(segment.muted ? t.segmentUnmute : t.segmentMute, {
          size: 'sm',
          onClick: () => void segmentAction('segmentMute', segment, { muted: !segment.muted }),
        });
        const revertBtn = ui.button(t.segmentRevert, {
          size: 'sm', onClick: () => void segmentAction('segmentRevert', segment),
        });
        revertBtn.dataset.needModel = '1';
        const cutBtn = ui.button(t.segmentCut, {
          size: 'sm', onClick: () => void segmentAction('segmentCut', segment),
        });
        const mergeBtn = ui.button(t.segmentMerge, {
          size: 'sm', onClick: () => void segmentAction('segmentMerge', segment),
        });
        const auditionBtn = ui.button(t.segmentAudition, {
          size: 'sm', onClick: () => void auditionSegment(segment),
        });
        auditionBtn.dataset.needModel = '1';
        const rowActs = ui.actions();
        rowActs.append(auditionBtn, redoBtn, muteBtn, revertBtn, cutBtn, mergeBtn);

        const status = ui.h('div', 'rvc-detail', t.segmentState(segment.revision, Boolean(segment.muted), Boolean(segment.backup)));
        const row = ui.h('div', 'rvc-seg');
        row.append(head, rowKnobs, rowActs, status);
        segmentList.append(row);
        redoBtn.disabled = busy;
        revertBtn.disabled = busy;
        auditionBtn.disabled = busy;
        muteBtn.disabled = busy;
        cutBtn.disabled = busy;
        mergeBtn.disabled = busy;
      }
      segmentList.append(pagerRow(paged.page, paged.pages, segments.length, t.segmentPage, (page) => {
        segmentPage = page;
        renderSegments(currentSession, busy, true);
      }));
    }

    /** 音高体检：首次要跑 RMVPE（几秒）；源人声不变，按会话缓存，不随重做失效。 */
    async function loadPitch(id: string): Promise<void> {
      const seq = ++pitchSeq;
      pitchLine.textContent = t.pitchLoading;
      pitchList.textContent = '';
      try {
        const r = await ctx.invoke<PitchAnalysis>('refinePitch', [id]);
        if (seq !== pitchSeq) return;
        pitchData = r;
        pitchKey = id;
        pitchPage = 0;
        if (r.voicedRatio <= 0) pitchLine.textContent = t.pitchNoVoice;
        else {
          pitchLine.textContent = [
            t.pitchSummary(Math.round(r.inTuneRatio * 100), r.regionCount),
            t.pitchMeta(r.tuningOffsetCents, r.thresholds.cents, Math.round((r.thresholds.minRegionFrames / r.frameRate) * 1000)),
            ...(typeof r.measurableRatio === 'number'
              ? [t.pitchMeasurable(Math.round(r.voicedRatio * 100), Math.round(r.measurableRatio * 100))]
              : []),
          ].join(' · ');
        }
        renderPitchRegions();
        drawWave();
        void loadEditCurve(id);
      } catch (err) {
        if (seq !== pitchSeq) return;
        pitchData = null;
        pitchPage = 0;
        // 记住失败的会话，别让 3 秒轮询反复打同一个错误。
        pitchKey = id;
        pitchLine.textContent = t.pitchFailed(errText(err));
        pitchList.textContent = '';
        drawWave();
      }
    }

    function renderPitchRegions(): void {
      pitchList.textContent = '';
      if (!pitchData || !pitchData.regions.length) {
        if (pitchData) pitchList.append(ui.h('div', 'rvc-detail', t.pitchEmpty));
        return;
      }
      const paged = paginate(pitchData.regions, pitchPage, 12);
      pitchPage = paged.page;
      for (const region of paged.items) {
        const row = ui.h('div', 'rvc-pitch-row');
        row.append(
          ui.h('span', '', t.pitchRegion(fmtSeconds(region.start), fmtSeconds(region.end), region.meanCents.toFixed(0))),
          ui.button(t.pitchSelect, { size: 'sm', onClick: () => selectRegion(region) }),
        );
        pitchList.append(row);
      }
      pitchList.append(pagerRow(paged.page, paged.pages, pitchData.regions.length, t.pitchPage, (page) => {
        pitchPage = page;
        renderPitchRegions();
      }));
      // 体检只保留前 200 个区间；超出的部分没有数据可翻，沿用原来的「还有 N 处」提示。
      if (pitchData.regionCount > pitchData.regions.length) {
        pitchList.append(ui.h('div', 'rvc-detail', t.pitchMore(pitchData.regionCount - pitchData.regions.length)));
      }
    }

    /** 点跑调区间 → 选中并滚回「重跑这一段」，参数留给用户自己改。 */
    function selectRegion(region: PitchAnalysis['regions'][number]): void {
      if (!peaks) return;
      selStart = Math.max(0, Math.min(peaks.durationSec, region.start));
      selEnd = Math.max(selStart, Math.min(peaks.durationSec, region.end + 0.05));
      updateRangeLine();
      drawWave();
      msg.textContent = t.pitchJump;
      // 折叠卡默认收起：只展开，不滚动页面；选中区间时保持当前滚动位置。
      (waveSheet.el as HTMLDetailsElement).open = true;
    }

    /** 编辑范围：有波形选区就按选区，没选区就整首。 */
    function editRange(): { from: number; to: number } {
      const length = editF0?.length ?? 0;
      if (!length) return { from: 0, to: 0 };
      if (!peaks || selEnd - selStart < 0.05) return { from: 0, to: length };
      return {
        from: Math.max(0, Math.floor(selStart * 100)),
        to: Math.min(length, Math.ceil(selEnd * 100)),
      };
    }

    /** 波形上是否有可用的选区；「还原选中段」没有选区时必须禁用，不能退回整首。 */
    function hasWaveSelection(): boolean {
      return Boolean(peaks && selEnd - selStart >= 0.05);
    }

    /** 曲线改过之后重切音符，避免下一次量化把移调/画线结果按旧目标抹掉。 */
    function syncNotes(): void {
      if (editF0) editNotes = detectNotes(editF0);
    }

    /** 撤回按钮可用性：栈里还有操作、且当前不在跑任务。 */
    function syncUndoBtn(): void {
      undoBtn.disabled = !undoStack.canUndo || state?.job?.phase === 'working';
      undoBtn.title = undoStack.canUndo ? t.pitchUndoHint : t.pitchUndoEmpty;
    }

    /** 把「操作前」的曲线记进撤回栈；自动保存不再清栈，可一路撤回。 */
    function pushEditSnapshot(): void {
      if (!editF0) return;
      undoStack.push(editF0);
      syncUndoBtn();
    }

    /**
     * 编辑后统一收尾：脏标记按「当前曲线 vs 磁盘基线」重算，所以撤回回到磁盘状态时
     * 会自然清掉脏标记；再刷新按钮与曲线，并请求一次防抖写入。
     * `selectionOnly` 用于量化/移调/还原选中段这类只改选区内的操作，只合成选区那一段；
     * `clearOnSave` 只给「还原曲线」用：下一次写盘走 clear，删掉 f0-edit.csv。
     */
    function markCurveChanged(selectionOnly = false, clearOnSave = false): void {
      pendingClear = clearOnSave;
      editDirty = curveDirty(editF0, editDisk);
      refreshEditLine();
      syncUndoBtn();
      editSaver.request();
      if (selectionOnly) scheduleSelectionDraw();
      else drawWave();
    }

    /** 只重绘当前波形选区（CSS px）；没有选区或拿不到宽度时退化为整层重绘。 */
    function scheduleSelectionDraw(): void {
      if (!peaks || !hasWaveSelection()) {
        drawWave();
        return;
      }
      const width = canvas.getBoundingClientRect().width;
      if (!(width > 0)) {
        drawWave();
        return;
      }
      const view = currentView();
      // 编辑范围按帧取整，最多会比选区边界多一帧；按当前缩放的每帧像素数补边，
      // 保证缩放很深时边界那一帧也能重绘到。
      const pxPerFrame = width / Math.max(1e-6, (view.to - view.from) * 100);
      const pad = Math.max(2, pxPerFrame * 2 + 2);
      scheduleWaveRegion(viewX(selStart, width, view) - pad, viewX(selEnd, width, view) + pad);
    }

    /** 撤回上一个编辑操作；自动保存不清栈，可以连续撤回多步，每一步都会重新落盘。 */
    function undoEdit(): void {
      if (state?.job?.phase === 'working') return;
      const previous = undoStack.undo();
      if (!previous) {
        syncUndoBtn();
        return;
      }
      editF0 = previous;
      syncNotes();
      markCurveChanged();
      syncRestoreSelectionBtn();
      msg.textContent = t.pitchUndoDone;
      msg.classList.remove('bad');
    }

    /** 自动保存状态三态：保存中… / 已保存 / 保存失败，点此重试；失败时附带错误原因。 */
    function refreshSaveStatus(): void {
      editSaveStatus.classList.toggle('is-failed', editSaveState === 'failed');
      editSaveStatus.classList.toggle('is-saving', editSaveState === 'saving');
      editSaveStatus.textContent = editSaveState === 'saving'
        ? t.pitchSaveSaving
        : editSaveState === 'failed'
          ? t.pitchSaveFailed
          : editSaveState === 'saved'
            ? t.pitchSaveSaved
            : '';
      const retryable = editSaveState === 'failed';
      editSaveStatus.tabIndex = retryable ? 0 : -1;
      editSaveStatus.title = retryable
        ? `${t.pitchSaveFailedHint}${editSaveError ? `（${errText(editSaveError)}）` : ''}`
        : editSaveState === 'saving'
          ? t.pitchSaveSavingHint
          : '';
    }

    function refreshEditLine(): void {
      const has = Boolean(editF0 && editF0.length);
      if (has && editNotes.length) {        fillSelect(ui, noteSelect, editNotes.map((note, index) => ({
          value: String(index),
          label: t.pitchNoteLabel(fmtSeconds(note.startFrame / 100), fmtSeconds(note.endFrame / 100), note.targetMidi),
        })));
      } else {
        fillSelect(ui, noteSelect, []);
      }
      if (!has) editLine.textContent = t.pitchEditNoData;
      else if (editDirty) editLine.textContent = editSaveState === 'failed' ? t.pitchEditUnsaved : t.pitchEditDirty;
      else editLine.textContent = t.pitchEditLoaded(editNotes.length, editSaved);
      editLine.classList.toggle('bad', has && editDirty);
      // 编辑优先：有编辑曲线时，换检测器也不会丢手动编辑，检测只补未编辑的帧；
      // 「不重新追踪」需要一条可沿用的曲线，没有就禁用这个选项。
      const hasCurve = editSaved || editDirty;
      if (rangeF0None) rangeF0None.disabled = !hasCurve;
      if (!hasCurve && rangeF0.value === 'none') rangeF0.value = 'rmvpe';
      rangeF0.disabled = false;
      rangeTrackerLine.textContent = hasCurve ? t.f0TrackerCurveHint : t.f0TrackerHint;
      // 「导出编辑曲线」只在真的编辑过时可用；编辑/还原后立即生效，不等下一次轮询。
      f0EditBtn.disabled = !(selectedId && state?.job?.phase !== 'working' && hasCurve);
      f0EditBtn.title = hasCurve ? t.exportF0EditHint : t.exportF0EditNone;
      // 撤回/还原会立即改动脏标记；这里同步还原按钮与保存状态，避免要等下一次轮询。
      const locked = state?.job?.phase === 'working' || !selectedId || !has;
      editResetBtn.disabled = locked || (!editSaved && !editDirty);
      syncUndoBtn();
      refreshSaveStatus();
    }

    /**
     * 「还原选中段」的可用性：引擎就绪、已经载入原始检测曲线，且波形上真的有选区。
     * 没有选区时保持禁用并通过 title 提示先选一段，避免悄悄退回整首。
     */
    function syncRestoreSelectionBtn(): void {
      const busy = state?.job?.phase === 'working';
      const hasSel = hasWaveSelection();
      restoreSelBtn.disabled = !(selectedId && editF0 && editBase && !busy && hasSel);
      restoreSelBtn.title = hasSel ? t.pitchRestoreHint : t.pitchRestoreNeedSelection;
    }

    /** 载入逐帧 f0（编辑过就是编辑版）与未编辑的原始检测曲线；不重建体检结果。 */
    async function loadEditCurve(id: string): Promise<void> {
      const seq = ++editSeq;
      try {
        const r = await ctx.invoke<{ frameRate: number; durationSec: number; f0: number[]; base?: number[]; edited: boolean }>('refineF0Edit', [id]);
        if (seq !== editSeq) return;
        editF0 = Array.isArray(r.f0) ? r.f0.slice() : [];
        editBase = Array.isArray(r.base) ? r.base.slice() : editF0.slice();
        editNotes = detectNotes(editF0);
        editSaved = r.edited === true;
        editDirty = false;
        // 磁盘基线：保存过就是编辑曲线，否则是原始检测曲线；撤回后的脏标记按它比较。
        editDisk = editSaved ? editF0.slice() : editBase.slice();
        editSaveState = 'idle';
        editSaveError = null;
        pendingClear = false;
        undoStack.clear();
        refreshEditLine();
        syncRestoreSelectionBtn();
        drawWave();
      } catch (err) {
        if (seq !== editSeq) return;
        editF0 = null;
        editBase = null;
        editDisk = null;
        editNotes = [];
        editSaved = false;
        editDirty = false;
        editSaveState = 'idle';
        editSaveError = null;
        pendingClear = false;
        undoStack.clear();
        editLine.textContent = t.pitchFailed(errText(err));
        editLine.classList.add('bad');
        syncUndoBtn();
        refreshSaveStatus();
        syncRestoreSelectionBtn();
        drawWave();
      }
    }

    function selectNote(index: number): void {
      const note = editNotes[index];
      if (!note || !peaks) return;
      selStart = Math.max(0, Math.min(peaks.durationSec, note.startFrame / 100));
      selEnd = Math.max(selStart, Math.min(peaks.durationSec, note.endFrame / 100));
      updateRangeLine();
      drawWave();
      (waveSheet.el as HTMLDetailsElement).open = true;
    }

    function quantizeSelection(): void {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!editF0 || !editNotes.length) { msg.textContent = t.pitchEditNoData; msg.classList.add('bad'); return; }
      // 量化强度 0 是默认值：明确告诉用户这次不会改动，而不是点了没反应。
      const centerValue = Number(editCenter.input.value);
      if (!(centerValue > 0)) { msg.textContent = t.pitchCenterZero; return; }
      const { from, to } = editRange();
      const next = composeF0(editF0, editNotes, {
        center: centerValue,
        flatten: Number(editFlatten.input.value),
        fromFrame: from,
        toFrame: to,
      });
      pushEditSnapshot();
      editF0 = next;
      syncNotes();
      markCurveChanged(true);
    }

    function transposeSelection(): void {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!editF0) { msg.textContent = t.pitchEditNoData; msg.classList.add('bad'); return; }
      // 数字框是精确值来源；滑杆只负责粗调，二者已双向同步。
      const shift = clampTransposeCents(Number(editTransposeNumber.value));
      if (shift === 0) return;
      const { from, to } = editRange();
      const next = transposeF0(editF0, shift, from, to);
      pushEditSnapshot();
      editF0 = next;
      syncNotes();
      markCurveChanged(true);
    }

    function togglePaint(): void {
      if (!editF0) return;
      drawMode = !drawMode;
      paintBtn.textContent = drawMode ? t.pitchPaintOn : t.pitchPaint;
      paintBtn.classList.toggle('is-active', drawMode);
      paintBtn.setAttribute('aria-pressed', drawMode ? 'true' : 'false');
      canvas.style.cursor = drawMode ? 'crosshair' : '';
      editHint.textContent = drawMode ? t.pitchPaintActiveHint : t.pitchEditHint;
      if (drawMode) {
        (waveSheet.el as HTMLDetailsElement).open = true;
      } else {
        // 退出画线恢复整首视窗，避免缩放后没有明显的复位入口。
        painting = false;
        viewStart = 0;
        viewEnd = 0;
        drawWave(true);
      }
    }

    /**
     * 还原曲线：丢弃整条编辑曲线（所有段落）。有编辑时先二次确认；
     * 磁盘上和本地都没有改动时直接提示，不弹窗。还原本身也进撤回栈，
     * 确认后立即把内存曲线换回原始检测版，清空写盘由自动保存防抖完成。
     */
    async function resetEditCurve(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) return;
      if (!editF0) { msg.textContent = t.pitchEditNoData; msg.classList.add('bad'); return; }
      const edited = hasEditedCurve({
        current: editF0,
        base: editBase,
        dirty: editDirty,
        saved: editSaved,
      });
      if (!edited) {
        msg.textContent = t.pitchResetNothing;
        return;
      }
      const ok = await ui.confirm({
        title: t.pitchResetConfirm,
        body: t.pitchResetConfirmBody,
        danger: true,
      });
      if (!ok) return;
      pushEditSnapshot();
      editF0 = editBase ? editBase.slice() : editF0.map(() => 0);
      editSaved = false;
      syncNotes();
      // 下一次自动保存走 clear：删掉 f0-edit.csv；写盘成功后磁盘基线才回到原始曲线。
      markCurveChanged(false, true);
      syncRestoreSelectionBtn();
      msg.textContent = t.pitchResetDone;
    }

    /**
     * 还原选中段：按帧把选区内的音高写回原始检测曲线（`out/f0.csv`），
     * 选区外与清音帧都保持原样。改完由自动保存落盘，但仍要重跑才生效。
     */
    function restoreSelection(): void {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!editF0 || !editBase) { msg.textContent = t.pitchEditNoData; msg.classList.add('bad'); return; }
      if (!hasWaveSelection()) { msg.textContent = t.pitchRestoreNeedSelection; return; }
      const { from, to } = editRange();
      // 「这段没有改动过」始终对比磁盘上的原始检测曲线（editBase），
      // 不是刚被自动保存更新过的 editDisk；否则每次都会误判成没改过。
      const result = restoreF0Range(editF0, editBase, from, to);
      if (!result.restored) { msg.textContent = t.pitchRestoreUnchanged; return; }
      pushEditSnapshot();
      editF0 = result.f0;
      syncNotes();
      markCurveChanged(true);
      msg.textContent = t.pitchRestoreDone(result.restored);
    }

    /** 画线：把指针位置映射回 10 ms 帧与对数频率轴（与 drawPitch 同一套视窗坐标）。 */
    function paintAt(event: PointerEvent): void {
      if (!editF0 || !peaks) return;
      const rect = canvas.getBoundingClientRect();
      const duration = peaks.durationSec;
      if (rect.width <= 0 || duration <= 0) return;
      const view = currentView();
      const time = Math.min(view.to, Math.max(view.from, timeAt(event)));
      const frame = Math.round(time * 100);
      const top = Math.max(1, rect.height * 0.86 - 8);
      const ratio = Math.min(1, Math.max(0, (event.clientY - rect.top - 4) / top));
      const lo = Math.log2(70);
      const hi = Math.log2(1200);
      const hz = 2 ** (lo + (1 - ratio) * (hi - lo));
      editF0 = paintF0(editF0, frame - 1, frame + 2, hz);
      // 画线只改这 3 帧：脏标记先置位（松手时再与磁盘基线精确比较），
      // 重绘只合成底图里这一小段，不再每帧重建整块底图。
      editDirty = true;
      pendingClear = false;
      // 每次移动都重置 250ms 防抖：拖动过程不每帧写盘，停顿或松手后才落盘。
      editSaver.request();
      const x1 = viewX((frame - 3) / 100, rect.width, view);
      const x2 = viewX((frame + 4) / 100, rect.width, view);
      scheduleWaveRegion(Math.min(x1, x2) - 2, Math.max(x1, x2) + 2);
    }

    // ---- A/B 试听 ----------------------------------------------------------
    function abEl(which: 'A' | 'B'): HTMLAudioElement {
      return which === 'A' ? abAudioA : abAudioB;
    }

    function abCurrent(): HTMLAudioElement {
      return abEl(abActive);
    }

    function abDuration(): number {
      const a = Number.isFinite(abAudioA.duration) && abAudioA.duration > 0 ? abAudioA.duration : 0;
      const b = Number.isFinite(abAudioB.duration) && abAudioB.duration > 0 ? abAudioB.duration : 0;
      if (a && b) return Math.min(a, b);
      return a || b || 0;
    }

    function abLoopRange(): { start: number; end: number } {
      return abRange(selStart, selEnd, abDuration() || peaks?.durationSec || 0);
    }

    function updateABLine(): void {
      if (!abLoaded) return;
      const range = abLoopRange();
      abLine.textContent = [
        t.abLoaded(abLabelA, abLabelB),
        t.abRange(fmtSeconds(range.start), fmtSeconds(range.end)),
        t.abPosition(abActive, fmtSeconds(abCurrent().currentTime)),
      ].join(' · ');
    }

    function stopABTimer(): void {
      if (abTimer) {
        cancelAnimationFrame(abTimer);
        abTimer = 0;
      }
    }

    function startABTimer(): void {
      stopABTimer();
      const tick = (): void => {
        const el = abCurrent();
        if (el.paused) {
          abTimer = 0;
          updateABLine();
          return;
        }
        const range = abLoopRange();
        // 只在越过终点时跳回起点；每帧无脑写 currentTime 会反复 seek，播起来像慢放。
        const seek = abSeek(el.currentTime, range.start, range.end);
        if (seek !== null) el.currentTime = seek;
        updateABLine();
        abTimer = requestAnimationFrame(tick);
      };
      abTimer = requestAnimationFrame(tick);
    }

    function stopAB(): void {
      stopABTimer();
      abAudioA.pause();
      abAudioB.pause();
      updateABLine();
    }

    /** 切到 A 或 B：先搬 currentTime，再决定是否继续播。 */
    async function abPlay(which: 'A' | 'B'): Promise<void> {
      if (!abLoaded) return;
      // 互斥：A/B 一开声就停掉试听，避免两个播放器叠在一起。
      stopPreview();
      const from = abCurrent();
      const to = abEl(which);
      const playing = !from.paused;
      const range = abLoopRange();
      if (which !== abActive) {
        carryPosition(from, to, abDuration());
        from.pause();
        abActive = which;
      }
      if (!playing && (to.currentTime < range.start || to.currentTime >= range.end)) {
        to.currentTime = range.start;
      }
      await to.play().catch(() => undefined);
      startABTimer();
      updateABLine();
    }

    function waitMeta(el: HTMLAudioElement): Promise<void> {
      if (el.readyState >= 1) return Promise.resolve();
      return new Promise((resolve) => {
        el.addEventListener('loadedmetadata', () => resolve(), { once: true });
        el.addEventListener('error', () => resolve(), { once: true });
      });
    }

    function clockOf(at: string | undefined): string {
      if (!at) return '';
      const date = new Date(at);
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleTimeString();
    }

    function abSideLabel(item: SessionOutputFile | undefined): string {
      if (!item) return '';
      return [clockOf(item.at), item.kind === 'master' ? t.masterTag : ''].filter(Boolean).join(' ');
    }

    /** 载入 A/B 两条：A = 所选成品的上一条，B = 所选成品；保留当前播放位置。 */
    async function loadAB(a: SessionOutputFile, b: SessionOutputFile): Promise<void> {
      if (!selectedId) return;
      const token = ++abToken;
      abLoaded = false;
      abLine.textContent = t.abLoading;
      try {
        const [blobA, blobB] = await Promise.all([
          ctx.invokeBinary('refineAudio', [selectedId, a.index, a.kind]),
          ctx.invokeBinary('refineAudio', [selectedId, b.index, b.kind]),
        ]);
        if (token !== abToken) return;
        const wasPlaying = !abCurrent().paused;
        const position = abCurrent().currentTime;
        if (abUrlA) URL.revokeObjectURL(abUrlA);
        if (abUrlB) URL.revokeObjectURL(abUrlB);
        abUrlA = URL.createObjectURL(blobA);
        abUrlB = URL.createObjectURL(blobB);
        abAudioA.src = abUrlA;
        abAudioB.src = abUrlB;
        await Promise.all([waitMeta(abAudioA), waitMeta(abAudioB)]);
        if (token !== abToken) return;
        const duration = abDuration();
        const at = Number.isFinite(position) && position > 0 && position < duration ? position : 0;
        abAudioA.currentTime = at;
        abAudioB.currentTime = at;
        abLabelA = abSideLabel(a);
        abLabelB = abSideLabel(b);
        abABtn.textContent = t.abA(abLabelA ? ` · ${abLabelA}` : '');
        abBBtn.textContent = t.abB(abLabelB ? ` · ${abLabelB}` : '');
        abLoaded = true;
        if (wasPlaying) void abCurrent().play().catch(() => undefined);
        updateABLine();
        if (wasPlaying) startABTimer();
      } catch (err) {
        if (token !== abToken) return;
        abLoaded = false;
        abLine.textContent = `${t.abFailed}：${errText(err)}`;
      }
    }

    function renderAB(session: RefineSession | null, busy: boolean): void {
      const index = outputFiles.findIndex((f) => f.path === pickedOutput);
      const b = index >= 0 ? outputFiles[index] : outputFiles[outputFiles.length - 1];
      const a = index > 0 ? outputFiles[index - 1] : outputFiles.find((f) => f.path !== b?.path);
      const key = session && a && b ? `${session.id}:${a.path}|${b.path}` : '';
      if (key !== abKey) {
        abKey = key;
        if (!session || !a || !b) {
          abToken += 1;
          abLoaded = false;
          stopAB();
          abAudioA.removeAttribute('src');
          abAudioB.removeAttribute('src');
          abLine.textContent = t.abNeedTwo;
        } else {
          void loadAB(a, b);
        }
      }
      const ready = abLoaded && !busy;
      abABtn.disabled = !ready;
      abBBtn.disabled = !ready;
      abSwitchBtn.disabled = !ready;
      abStopBtn.disabled = !ready;
    }

    /** 段落动作：重做/还原走后台（会跑模型），静音/切分/合并只改 session.json。 */
    async function segmentAction(
      method: string,
      segment: RefineSession['segments'][number],
      extra: Record<string, unknown> = {},
    ): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      if (method === 'segmentRedo' || method === 'segmentRevert') startEngineIfNeeded();
      const payload: Record<string, unknown> = { segmentId: segment.id, format: mixFormat.value, ...extra };
      if (method === 'segmentCut') {
        // 选区中点落在段落内就切在那里，否则切段落中点。
        const middle = (selStart + selEnd) / 2;
        const inside = selEnd - selStart > 0.05 && middle > segment.start + 0.05 && middle < segment.end - 0.05;
        payload.atSec = inside ? middle : (segment.start + segment.end) / 2;
      }
      if (method === 'segmentRedo' || method === 'segmentRevert') {
        settledKey = '';
        mixLine.textContent = '';
        msg.textContent = method === 'segmentRedo' ? t.segmentRedo : t.segmentRevert;
        try {
          await ctx.invoke(method, [selectedId, payload]);
        } catch (err) {
          msg.textContent = errText(err);
          msg.classList.add('bad');
        }
        return;
      }
      try {
        const r = await ctx.invoke<RefineState>(method, [selectedId, payload]);
        refineSeq += 1;
        renderRefine(r);
        if (method === 'segmentMute') {
          msg.textContent = segment.muted ? t.segmentUnmuted(segment.id) : t.segmentMuted(segment.id);
        } else if (method === 'segmentCut') {
          msg.textContent = t.segmentCutDone(segment.id);
        } else {
          msg.textContent = t.segmentMerged(segment.id);
        }
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function loadRefine(id = selectedId): Promise<void> {
      const seq = ++refineSeq;
      try {
        // 没选会话时只列清单，不自动挑最新一条：刷新 / 从别的页面进来时原声保持为空。
        const r = await ctx.invoke<RefineState>('refineState', id ? [id] : ['', 'list']);
        if (seq === refineSeq) renderRefine(r);
      } catch (err) {
        if (seq === refineSeq) refineLine.textContent = errText(err);
      }
    }

    function render(s: PanelState, voices: VoiceRow[]): void {
      state = s;
      if (!defaultsApplied && s.defaults) {
        defaultsApplied = true;
        keepSource.checked = s.defaults.keepSource;
        toLibrary.checked = s.defaults.saveToLibrary;
        splitLead.checked = s.defaults.splitLead === true;
        dereverb.checked = s.defaults.dereverb === true;
        pitchMode.value = s.defaults.pitchMode === 'auto' || s.defaults.pitchMode === 'manual'
          ? s.defaults.pitchMode
          : s.defaults.autoKey === true ? 'auto' : 'manual';
        rangeF0.value = s.defaults.f0Method === 'sw2' ? 'sw2' : 'rmvpe';
        breathGuard.checked = s.defaults.breathGuard !== false;
        highGuard.checked = s.defaults.highGuard !== false;
        f0OctaveFix.checked = s.defaults.f0OctaveFix === true;
        highRescue.checked = s.defaults.highRescue === true;
        syncPitchMode();
        chunk.value = s.defaults.chunkMode ?? 'silence';
        setSlider(backGain, s.defaults.backGain ?? 0.4);
        setSlider(dereverbStrength, s.defaults.dereverbStrength ?? 0.6);
        biliKind.value = s.defaults.panelKind;
        bgmMode.value = s.defaults.panelKind === 'clean' ? 'clean' : 'bgm';
        if (s.defaults.outputFormat) {
          mixFormat.value = s.defaults.outputFormat;
          masterFormat.value = s.defaults.outputFormat;
        }
        clipMode.value = s.defaults.clipMode === 'scale' ? 'scale' : 'limit';
        pitch.value = String(s.defaults.pitch ?? 0);
        indexRate.value = String(s.defaults.indexRate ?? 0.3);
        protect.value = String(protectPercent(s.defaults.protect));
      }
      paramHint.hidden = !s.defaults;
      if (s.defaults) {
        paramHint.textContent = t.paramDefaults(
          s.defaults.pitch ?? 0,
          s.defaults.indexRate ?? 0.3,
          s.defaults.protect ?? 0.33,
        );
      }
      const fallback = s.defaultVoice ? `${t.defaultVoice}（${t.voiceLabel(s.defaultVoice)}）` : t.defaultVoice;
      fillSelect(ui, voiceSelect, [{ value: '', label: fallback }, ...voices.map((v) => ({ value: v.name, label: t.voiceLabel(v.name) + binTag(v) }))]);
      if (!voiceInitialized) {
        voiceInitialized = true;
        voiceSelect.value = preferredVoice != null && (preferredVoice === '' || voices.some((v) => v.name === preferredVoice))
          ? preferredVoice
          : '';
      } else if (voiceSelect.value !== '' && !voices.some((v) => v.name === voiceSelect.value)) {
        voiceSelect.value = '';
      }
      updateCoverButton();
      sepTier.value = s.highSeparator ? 'high' : 'fast';
      const mb = s.melband;
      if (mb?.phase === 'working') {
        const percent = mb.total ? Math.min(99, Math.floor(((mb.done ?? 0) / mb.total) * 100)) : 0;
        sepLine.hidden = false;
        sepLine.textContent = t.sepDownloading(percent);
      } else if (mb?.phase === 'error' && s.highSeparator) {
        sepLine.hidden = false;
        sepLine.textContent = t.sepDownloadFailed(mb.detail || '');
      } else {
        sepLine.hidden = true;
        sepLine.textContent = '';
      }
      if (!s.ready && s.detail) msg.textContent = s.detail;
      else if (!s.uvr5) msg.textContent = t.coverNeedsUvr;
    }

    /** 切分离档：写配置；选高质量时顺手开始下权重（已装好会立即返回）。 */
    async function setSepTier(value: string): Promise<void> {
      const high = value === 'high';
      try {
        await ctx.setConfig('world:rvc:service', { 'worlds.rvc.highSeparator': high });
        if (state) state.highSeparator = high;
        if (high) {
          sepLine.hidden = false;
          sepLine.textContent = t.sepDownloading(0);
          await ctx.invoke<unknown>('downloadSeparator');
        } else {
          sepLine.hidden = true;
          sepLine.textContent = '';
        }
      } catch (err) {
        sepTier.value = high ? 'fast' : 'high';
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function run(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!pickedPath) { msg.textContent = t.pickFileFirst; msg.classList.add('bad'); return; }
      if (!state?.uvr5) { msg.textContent = t.coverNeedsUvr; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      settledKey = '';
      msg.textContent = t.covering;
      pendingApplied = currentParams();
      coverBtn.disabled = true;
      try {
        // 只传路径：整首歌可能几十 MB，base64 进 invoke 会触发 413。
        await ctx.invoke('cover', [pickedName, '', {
          path: pickedPath,
          voice: voiceSelect.value,
          pitch: Number(pitch.value),
          indexRate: Number(indexRate.value),
          protect: protectValue(protect.value),
          vocalGain: Number(vocalGainDb.input.value),
          format: mixFormat.value,
          clipMode: clipMode.value,
          chunkMode: chunk.value as RvcChunkMode,
          keepSource: keepSource.checked,
          toLibrary: toLibrary.checked,
          withBgm: bgmMode.value !== 'clean',
          splitLead: splitLead.checked,
          dereverb: dereverb.checked,
          autoKey: pitchMode.value === 'auto',
          backGain: Number(backGain.input.value),
          dereverbStrength: Number(dereverbStrength.input.value),
          breathGuard: breathGuard.checked,
          highGuard: highGuard.checked,
          f0OctaveFix: f0OctaveFix.checked,
          highRescue: highRescue.checked,
        }]);
      } catch (err) {
        pendingApplied = null;
        msg.textContent = errText(err);
        msg.classList.add('bad');
        updateCoverButton();
      }
    }

    /** 原地重新翻唱：复用会话里的分轨与原声副本，更新同一个会话目录。 */
    async function rerunCover(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      const summary = summaries.find((s) => s.id === selectedId);
      if (!summary?.source) {
        // 老会话没有原声副本：只能让用户重新选原声，另起一次翻唱。
        if (!pickedPath) { msg.textContent = t.rerunNeedSource; msg.classList.add('bad'); return; }
        return run();
      }
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.covering;
      pendingApplied = currentParams();
      coverBtn.disabled = true;
      startEngineIfNeeded();
      try {
        await ctx.invoke('coverRerun', [selectedId, { ...pendingApplied, f0Edit: editSaved }]);
      } catch (err) {
        pendingApplied = null;
        msg.textContent = errText(err);
        msg.classList.add('bad');
        updateCoverButton();
      }
    }

    async function runRemix(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.remixing;
      pendingApplied = currentParams();
      coverBtn.disabled = true;
      startEngineIfNeeded();
      try {
        await ctx.invoke('remix', [selectedId, {
          vocalGainDb: Number(vocalGainDb.input.value),
          instGainDb: Number(instGainDb.input.value),
          fadeInSec: Number(fadeIn.input.value),
          fadeOutSec: Number(fadeOut.input.value),
          format: mixFormat.value,
          clipMode: clipMode.value,
          withBgm: bgmMode.value !== 'clean',
          backGain: Number(backGain.input.value),
          dereverbStrength: Number(dereverbStrength.input.value),
        }]);
      } catch (err) {
        pendingApplied = null;
        msg.textContent = errText(err);
        msg.classList.add('bad');
        updateCoverButton();
      }
    }

    async function deleteById(id: string): Promise<void> {
      if (!id) return;
      const ok = await ui.confirm({ title: t.sessionDelete, body: t.sessionDeleteConfirm, danger: true });
      if (!ok) return;
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        const r = await ctx.invoke<RefineState>('sessionDelete', [id]);
        refineSeq += 1;
        mixKey = '';
        appliedSessionId = '';
        if (selectedId === id) { selectedId = ''; applied = null; }
        renderRefine(r);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function deleteCurrent(): Promise<void> {
      await deleteById(selectedId);
    }

    async function cleanup(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      try {
        const r = await ctx.invoke<RefineState>('cleanupSessions');
        refineSeq += 1;
        mixKey = '';
        renderRefine(r);
        msg.textContent = t.sessionCleaned(r.cleaned ?? 0);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    function fmtSeconds(value: number): string {
      return `${value.toFixed(2)}s`;
    }

    function stopPreviewTimer(): void {
      if (previewTimer) {
        cancelAnimationFrame(previewTimer);
        previewTimer = 0;
      }
    }

    /** 当前波形视窗（秒）；未缩放时就是整首。 */
    function currentView(): { from: number; to: number } {
      const duration = peaks?.durationSec ?? 0;
      if (!(duration > 0)) return { from: 0, to: 1 };
      if (!(viewEnd > viewStart)) return { from: 0, to: duration };
      const from = Math.max(0, Math.min(duration, viewStart));
      const to = Math.max(from + 0.05, Math.min(duration, viewEnd));
      return { from, to };
    }

    /** 波形下方的时间轴；拖动选区时只改这三行文字，不重绘 canvas。 */
    function updateWaveAxis(view: { from: number; to: number }): void {
      if (!peaks || !(peaks.durationSec > 0)) {
        waveAxis.hidden = true;
        waveAxis.textContent = '';
        return;
      }
      waveAxis.hidden = false;
      const ticks = waveAxisTicks(view.from, view.to, 3);
      waveAxis.textContent = '';
      for (const tick of ticks) waveAxis.append(ui.h('span', '', tick.label));
    }

    /** 请求一次重绘；同一帧里的多次调用由 rAF 合并，只画一次。 */
    function drawWave(forceBase = false): void {
      if (forceBase) waveBaseForced = true;
      waveFullPending = true;
      waveRegionPending = null;
      waveScheduler.schedule();
    }

    /** 只重绘一段横向区域（CSS px）；结构性变化时自动退化为整幅重绘。 */
    function scheduleWaveRegion(x1: number, x2: number): void {
      if (waveFullPending || waveBaseForced) {
        waveScheduler.schedule();
        return;
      }
      waveRegionPending = waveRegionPending
        ? { x1: Math.min(waveRegionPending.x1, x1), x2: Math.max(waveRegionPending.x2, x2) }
        : { x1, x2 };
      waveScheduler.schedule();
    }

    function flushWaveDraw(): void {
      const forceBase = waveBaseForced;
      waveBaseForced = false;
      const full = waveFullPending;
      const region = full ? null : waveRegionPending;
      waveFullPending = false;
      waveRegionPending = null;
      drawWaveNow(forceBase, region);
    }

    /** 选区半透明块；整幅重绘与局部重绘共用。 */
    function drawSelection(
      paint: CanvasRenderingContext2D,
      width: number,
      height: number,
      view: { from: number; to: number },
    ): void {
      if (!(peaks && peaks.durationSec > 0 && selEnd - selStart > 0.001)) return;
      const x1 = viewX(selStart, width, view);
      const x2 = viewX(selEnd, width, view);
      paint.fillStyle = 'rgba(255,196,84,.28)';
      paint.fillRect(x1, 0, Math.max(1, x2 - x1), height);
      paint.strokeStyle = 'rgba(255,196,84,.9)';
      paint.strokeRect(x1 + 0.5, 0.5, Math.max(1, x2 - x1 - 1), height - 1);
    }

    /**
     * 编辑后的橙色曲线：从底图缓存里拆出来单独画，改曲线不再重建底图。
     * `region`（设备像素）存在时只遍历这一段的帧，画线时是局部重绘的关键。
     */
    function drawEditCurve(
      paint: CanvasRenderingContext2D,
      width: number,
      height: number,
      view: { from: number; to: number },
      region: { x1: number; x2: number } | null,
    ): void {
      if (!editF0 || !editF0.length || !(editDirty || editSaved)) return;
      const stripTop = height * 0.86;
      const lo = Math.log2(70);
      const hi = Math.log2(1200);
      const yOf = (hz: number): number => {
        const v = Math.log2(Math.max(70, Math.min(1200, hz)));
        return (1 - (v - lo) / (hi - lo)) * (stripTop - 8) + 4;
      };
      let from = 0;
      let to = editF0.length;
      if (region) {
        const span = Math.max(1e-6, view.to - view.from);
        const t1 = view.from + (region.x1 / Math.max(1, width)) * span;
        const t2 = view.from + (region.x2 / Math.max(1, width)) * span;
        from = Math.max(0, Math.floor(t1 * 100) - 3);
        to = Math.min(editF0.length, Math.ceil(t2 * 100) + 3);
      }
      paint.strokeStyle = 'rgba(255,158,92,.95)';
      paint.lineWidth = Math.max(1, window.devicePixelRatio || 1);
      paint.beginPath();
      let pen = false;
      for (let index = from; index < to; index += 1) {
        const value = editF0[index];
        if (!(value > 0) || !Number.isFinite(value)) {
          pen = false;
          continue;
        }
        const x = viewX(index / 100, width, view);
        if (x < 0 || x > width) {
          pen = false;
          continue;
        }
        const y = yOf(value);
        if (pen) paint.lineTo(x, y);
        else paint.moveTo(x, y);
        pen = true;
      }
      paint.stroke();
      paint.lineWidth = 1;
    }

    /**
     * 合成一帧：底图缓存 + 选区 + 编辑曲线。
     * 底图只在波形 / 体检 / 视窗 / 尺寸变化时重建；编辑与拖选只做合成，
     * 画线时再进一步只合成变化的那一小段。
     */
    function drawWaveNow(forceBase: boolean, region: { x1: number; x2: number } | null): void {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round((rect.width || 600) * dpr));
      const height = Math.max(1, Math.round((rect.height || 96) * dpr));
      const resized = canvas.width !== width || canvas.height !== height;
      if (resized) {
        canvas.width = width;
        canvas.height = height;
      }
      const paint = canvas.getContext('2d');
      if (!paint) return;
      const view = currentView();
      // 底图只依赖波形、体检、视窗与尺寸，不再把编辑曲线算进 key；
      // 否则每次改动都要重画整首的竖条、热力条与两条曲线。
      const key = [
        `${width}x${height}`, peaksKey, pitchKey,
        `${view.from.toFixed(3)}:${view.to.toFixed(3)}`,
        `${peaks?.durationSec ?? 0}:${peaks?.max.length ?? 0}`,
      ].join('|');
      if (!waveBase) waveBase = document.createElement('canvas');
      if (waveBase.width !== width) waveBase.width = width;
      if (waveBase.height !== height) waveBase.height = height;
      const needBase = forceBase || resized || key !== waveBaseKey;
      if (needBase) {
        waveBaseKey = key;
        const base = waveBase.getContext('2d');
        if (base) {
          base.clearRect(0, 0, width, height);
          const mid = height / 2;
          base.strokeStyle = 'rgba(127,127,127,.35)';
          base.beginPath();
          base.moveTo(0, mid);
          base.lineTo(width, mid);
          base.stroke();
          if (peaks && peaks.max.length) {
            const count = peaks.max.length;
            base.fillStyle = 'rgba(120,170,255,.75)';
            for (let i = 0; i < count; i += 1) {
              // 逐桶按当前视窗换算：缩放后波形与音高、热力条共用同一套 x。
              const slot = bucketRect(i, count, peaks.durationSec, width, view);
              if (!slot) continue;
              const high = Math.max(0, Math.min(1, peaks.max[i]));
              const low = Math.max(-1, Math.min(0, peaks.min[i]));
              const top = mid - high * mid * 0.92;
              const bottom = mid - low * mid * 0.92;
              base.fillRect(slot.x, top, Math.max(1, slot.width * 0.9), Math.max(1, bottom - top));
            }
            drawPitch(base, width, height, view);
          }
        }
      }
      const regionPx = region
        ? { x1: region.x1 * dpr, x2: region.x2 * dpr }
        : null;
      if (regionPx && !needBase) {
        const x1 = Math.max(0, Math.floor(regionPx.x1) - 1);
        const x2 = Math.min(width, Math.ceil(regionPx.x2) + 1);
        if (x2 <= x1) {
          updateWaveAxis(view);
          return;
        }
        const w = x2 - x1;
        paint.clearRect(x1, 0, w, height);
        paint.drawImage(waveBase, x1, 0, w, height, x1, 0, w, height);
        paint.save();
        paint.beginPath();
        paint.rect(x1, 0, w, height);
        paint.clip();
        drawSelection(paint, width, height, view);
        drawEditCurve(paint, width, height, view, regionPx);
        paint.restore();
      } else {
        paint.clearRect(0, 0, width, height);
        paint.drawImage(waveBase, 0, 0);
        drawSelection(paint, width, height, view);
        drawEditCurve(paint, width, height, view, null);
      }
      updateWaveAxis(view);
    }

    /**
     * 在波形上叠音高曲线（对数频率轴 70–1200 Hz）和底部偏差热力条。
     * 热力条颜色：|偏差| <15 绿、15–35 黄、≥35 红；跑调区间再盖一层红框。
     */
    function drawPitch(
      paint: CanvasRenderingContext2D,
      width: number,
      height: number,
      view: { from: number; to: number },
    ): void {
      if (!pitchData || !pitchData.curve.times.length) return;
      const { times, f0, cents } = pitchData.curve;
      const count = times.length;
      const stripTop = height * 0.86;
      const stripHeight = Math.max(2, height * 0.11);
      for (let i = 0; i < count; i += 1) {
        const value = cents[i];
        if (value === null) continue;
        // 色块覆盖 [times[i], times[i+1])，两端都走 viewX：
        // 缩放后位置与宽度一起伸缩，和波形、曲线、选区对齐。
        const x1 = viewX(times[i], width, view);
        const x2 = viewX(i + 1 < count ? times[i + 1] : pitchData.durationSec, width, view);
        if (x2 < 0 || x1 > width) continue;
        const abs = Math.abs(value);
        paint.fillStyle = abs < 15 ? 'rgba(94,214,139,.55)' : abs < pitchData.thresholds.cents ? 'rgba(255,196,84,.6)' : 'rgba(255,96,96,.72)';
        paint.fillRect(x1, stripTop, Math.max(1, x2 - x1), stripHeight);
      }

      const lo = Math.log2(70);
      const hi = Math.log2(1200);
      const yOf = (hz: number): number => {
        const v = Math.log2(Math.max(70, Math.min(1200, hz)));
        return (1 - (v - lo) / (hi - lo)) * (stripTop - 8) + 4;
      };
      paint.strokeStyle = 'rgba(126,231,255,.9)';
      paint.lineWidth = Math.max(1, window.devicePixelRatio || 1);
      paint.beginPath();
      let pen = false;
      for (let i = 0; i < count; i += 1) {
        if (!(f0[i] > 0)) {
          pen = false;
          continue;
        }
        const x = viewX(times[i], width, view);
        if (x < 0 || x > width) {
          pen = false;
          continue;
        }
        const y = yOf(f0[i]);
        if (pen) paint.lineTo(x, y);
        else paint.moveTo(x, y);
        pen = true;
      }
      paint.stroke();

      for (const region of pitchData.regions) {
        const x1 = Math.max(0, Math.min(width, viewX(region.start, width, view)));
        const x2 = Math.max(0, Math.min(width, viewX(region.end, width, view)));
        if (x2 - x1 < 0.5) continue;
        paint.fillStyle = 'rgba(255,96,96,.13)';
        paint.fillRect(x1, 0, x2 - x1, height);
        paint.fillStyle = 'rgba(255,96,96,.95)';
        paint.fillRect(x1, 0, Math.max(1, x2 - x1), Math.max(2, height * 0.03));
      }
      paint.lineWidth = 1;
    }

    function updateRangeLine(): void {
      // 拖选会改选区，顺便刷新「还原选中段」的禁用状态与提示。
      syncRestoreSelectionBtn();
      if (!selectedId) {
        rangeLine.textContent = t.rangeNoSession;
        return;
      }
      if (!peaks) {
        rangeLine.textContent = t.rangeLoading;
        return;
      }
      if (selEnd - selStart < 0.05) {
        rangeLine.textContent = t.rangeNoSelection;
        return;
      }
      rangeLine.textContent = t.rangeSelection(fmtSeconds(selStart), fmtSeconds(selEnd), fmtSeconds(selEnd - selStart));
    }

    async function loadPeaks(id: string): Promise<void> {
      const seq = ++peaksSeq;
      try {
        const r = await ctx.invoke<PeaksResp>('refinePeaks', [id]);
        if (seq !== peaksSeq) return;
        peaks = r;
        peaksKey = id;
        if (selEnd > r.durationSec) {
          selEnd = r.durationSec;
          if (selStart > selEnd) selStart = 0;
        }
        updateRangeLine();
        drawWave();
      } catch (err) {
        if (seq !== peaksSeq) return;
        peaks = null;
        // 记住这次 id，别让 3 秒轮询反复重试同一个失败请求；切会话或重跑后会重新拉。
        peaksKey = id;
        rangeLine.textContent = errText(err);
        drawWave();
      }
    }

    function timeAt(event: PointerEvent): number {
      const rect = canvas.getBoundingClientRect();
      const view = currentView();
      if (rect.width <= 0) return view.from;
      const ratio = (event.clientX - rect.left) / rect.width;
      return Math.min(view.to, Math.max(view.from, view.from + ratio * (view.to - view.from)));
    }

    let dragging = false;
    let dragAnchor = 0;
    canvas.addEventListener('pointerdown', (event) => {
      if (!peaks) return;
      // 让画布拿到焦点，Ctrl+Z 才能落在这块编辑区里。
      canvas.focus({ preventScroll: true });
      if (drawMode && editF0) {
        painting = true;
        // 一次拖动算一步：在下笔前记快照，pointermove 不再重复入栈。
        pushEditSnapshot();
        canvas.setPointerCapture(event.pointerId);
        paintAt(event);
        event.preventDefault();
        return;
      }
      dragging = true;
      dragAnchor = timeAt(event);
      selStart = dragAnchor;
      selEnd = dragAnchor;
      canvas.setPointerCapture(event.pointerId);
      updateRangeLine();
      drawWave();
    });
    canvas.addEventListener('pointermove', (event) => {
      if (painting) {
        paintAt(event);
        return;
      }
      if (!dragging) return;
      const now = timeAt(event);
      selStart = Math.min(dragAnchor, now);
      selEnd = Math.max(dragAnchor, now);
      updateRangeLine();
      drawWave();
    });
    canvas.addEventListener('pointerup', (event) => {
      if (painting) {
        painting = false;
        // 松手后才重切音符并精确比较脏标记；拖动过程只做局部重绘。
        syncNotes();
        markCurveChanged();
        return;
      }
      if (!dragging) return;
      dragging = false;
      const now = timeAt(event);
      selStart = Math.min(dragAnchor, now);
      selEnd = Math.max(dragAnchor, now);
      // 单击给 0.5 秒默认选区，省得「点了没反应」。
      if (peaks && selEnd - selStart < 0.05) selEnd = Math.min(peaks.durationSec, selStart + 0.5);
      updateRangeLine();
      drawWave();
    });
    canvas.addEventListener('pointercancel', () => {
      const wasPainting = painting;
      dragging = false;
      painting = false;
      if (wasPainting) {
        syncNotes();
        markCurveChanged();
      }
    });
    // 滚轮只在指针位于波形区域内时接管：以指针为中心横向缩放，任何模式都能用；
    // 指针离开画布就交还页面滚动（监听挂在画布上，不会抢页面其他区域的滚轮）。
    canvas.addEventListener('wheel', (event) => {
      if (!peaks) return;
      const rect = canvas.getBoundingClientRect();
      const duration = peaks.durationSec;
      if (rect.width <= 0 || duration <= 0) return;
      if (!wheelHitsWave(rect, event.clientX, event.clientY)) return;
      event.preventDefault();
      const ratio = (event.clientX - rect.left) / rect.width;
      const next = zoomView(currentView(), ratio, event.deltaY < 0 ? 0.8 : 1.25, duration);
      viewStart = next.from;
      viewEnd = next.to;
      drawWave(true);
    }, { passive: false });
    canvas.addEventListener('contextmenu', (event) => {
      if (!drawMode) return;
      event.preventDefault();
      if (painting) painting = false;
      togglePaint();
    });
    const onWaveResize = (): void => drawWave();
    window.addEventListener('resize', onWaveResize);
    ctx.own(disposable(() => { window.removeEventListener('resize', onWaveResize); }));

    /** 重跑历史里单独还原一条：走既有的 segmentRevert（后端按备份逐样本写回）。 */
    async function revertRangeEntry(segmentId: string): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.rangeRevert;
      try {
        await ctx.invoke('segmentRevert', [selectedId, { segmentId, format: mixFormat.value }]);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    /** 「回到这次之前」：后端按时间倒序依次还原该次及之后的所有重跑。 */
    async function revertRangesToEntry(segmentId: string): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.rangeHistoryRevertingTo;
      try {
        await ctx.invoke('rangeRevertTo', [selectedId, { segmentId, format: mixFormat.value }]);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    /** 还原上一次选段重跑：有备份就逐样本写回，没有就提示先重跑。 */
    async function revertLastRange(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      if (!lastRangeSegId) { msg.textContent = t.rangeRevertNone; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.rangeRevert;
      rangeRevertBtn.disabled = true;
      try {
        await ctx.invoke('segmentRevert', [selectedId, { segmentId: lastRangeSegId, format: mixFormat.value }]);
        // 还原状态由后端写进 session.json，下一次轮询 / loadRefine 会把它标成「已还原」。
        lastRangeSegId = '';
        msg.textContent = t.rangeRevert;
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
        rangeRevertBtn.disabled = !lastRangeSegId;
      }
    }

    async function runRange(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      if (!peaks || selEnd - selStart < 0.05) { msg.textContent = t.rangeSelectFirst; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      const noRetrack = rangeF0.value === 'none';
      if (noRetrack && !(editSaved || editDirty)) {
        msg.textContent = t.f0TrackerNoCurve;
        msg.classList.add('bad');
        return;
      }
      settledKey = '';
      mixLine.textContent = '';
      msg.textContent = t.rangeRunning;
      rerunRangeBtn.disabled = true;
      rangeRevertBtn.disabled = true;
      try {
        // 沿用/保留编辑曲线时先把 250ms 防抖里的未写盘修改落盘，避免「内存里看着有、重跑却没用上」。
        if (editDirty) {
          await editSaver.flush();
          if (editSaver.status === 'failed') {
            msg.textContent = t.pitchSaveFailedHint;
            msg.classList.add('bad');
            rerunRangeBtn.disabled = !selectedId;
            return;
          }
        }
        const useEditCurve = noRetrack || editSaved;
        const f0Method = rangeF0.value === 'sw2' ? 'sw2' : noRetrack ? 'none' : 'rmvpe';
        await ctx.invoke('rangeConvert', [selectedId, {
          startSec: selStart,
          endSec: selEnd,
          pitch: Number(rangePitch.value),
          indexRate: Number(rangeIndex.value),
          protect: protectValue(rangeProtect.value),
          format: mixFormat.value,
          f0Edit: useEditCurve,
          f0Method,
          breathGuard: breathGuard.checked,
          highGuard: highGuard.checked,
          f0OctaveFix: f0OctaveFix.checked,
          highRescue: highRescue.checked,
        }]);
        // 任务跑完后 settle() 会重读会话，届时这一段带 backup，「还原」自动亮起。
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
        rerunRangeBtn.disabled = !selectedId;
      }
    }

    /** 试听播放层的 40 ms 淡出：只作用在播放上，不写进文件，避免段边界「啪」一声。 */
    const PREVIEW_FADE_SEC = 0.04;
    let previewGain: GainNode | null = null;
    let previewCtx: AudioContext | null = null;

    function previewGainNode(): GainNode | null {
      if (previewGain) return previewGain;
      const Ctor = window.AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      try {
        previewCtx = new Ctor();
        previewGain = previewCtx.createGain();
        previewCtx.createMediaElementSource(audio).connect(previewGain).connect(previewCtx.destination);
      } catch {
        previewGain = null;
        return null;
      }
      return previewGain;
    }

    /** 互斥：试听一开始就停掉 A/B，两个播放器不再同时出声。 */
    function stopPreview(): void {
      stopPreviewTimer();
      audio.pause();
      if (previewGain) previewGain.gain.value = 1;
    }

    /** 在同一个 audio 元素上只播 [from,to)，末尾 40 ms 线性淡出。 */
    function playWindow(from: number, to: number): void {
      stopAB();
      const gain = previewGainNode();
      if (gain && previewCtx) {
        gain.gain.cancelScheduledValues(previewCtx.currentTime);
        gain.gain.setValueAtTime(1, previewCtx.currentTime);
      }
      if (previewCtx) void previewCtx.resume().catch(() => undefined);
      audio.currentTime = Math.max(0, from);
      void audio.play().catch(() => undefined);
      stopPreviewTimer();
      const tick = (): void => {
        if (audio.paused) {
          if (gain) gain.gain.value = 1;
          previewTimer = 0;
          return;
        }
        const remain = to - audio.currentTime;
        if (gain) gain.gain.value = remain <= PREVIEW_FADE_SEC ? Math.max(0, remain / PREVIEW_FADE_SEC) : 1;
        if (remain <= 0) {
          audio.pause();
          audio.currentTime = Math.max(0, from);
          if (gain) gain.gain.value = 1;
          previewTimer = 0;
          return;
        }
        previewTimer = requestAnimationFrame(tick);
      };
      previewTimer = requestAnimationFrame(tick);
    }

    /** 用当前滑杆参数混一条临时成品，只播放选区；后端只回选区那一小段 WAV。 */
    async function auditionPreview(from: number, to: number): Promise<void> {
      msg.textContent = t.previewing;
      // 这条接口回的是音频二进制（$binary），必须走 invokeBinary；按 JSON 解析会读到 RIFF 头。
      const blob = await ctx.invokeBinary('refinePreview', [selectedId, {
        startSec: from,
        endSec: to,
        vocalGainDb: Number(vocalGainDb.input.value),
        instGainDb: Number(instGainDb.input.value),
        fadeInSec: Number(fadeIn.input.value),
        fadeOutSec: Number(fadeOut.input.value),
        backGain: Number(backGain.input.value),
        format: 'wav',
        clipMode: clipMode.value,
      }]);
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      audio.src = url;
      audio.hidden = false;
      msg.textContent = '';
      const span = Math.max(0.05, to - from);
      if (audio.readyState >= 1) playWindow(0, span);
      else audio.addEventListener('loadedmetadata', () => playWindow(0, span), { once: true });
    }

    /** 用当前滑杆参数混出临时成品，只播放选区那一段。 */
    async function auditionRange(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      if (!peaks || selEnd - selStart < 0.05) { msg.textContent = t.rangeSelectFirst; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      const from = selStart;
      const to = selEnd;
      auditionBtn.disabled = true;
      try {
        await auditionPreview(from, to);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        auditionBtn.disabled = !selectedId;
      }
    }

    /** 段落试听：前后各留 0.3 秒上下文，播放层 40 ms 淡出，不写 outputs。 */
    async function auditionSegment(segment: RefineSession['segments'][number]): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      const { from, to } = segmentWindow(segment.start, segment.end, peaks?.durationSec ?? 0);
      // 选区跟着这一段走，波形高亮与 A/B 循环都落到同一个窗口。
      selStart = from;
      selEnd = to;
      updateRangeLine();
      drawWave();
      try {
        await auditionPreview(from, to);
        msg.textContent = t.segmentAuditionLine(fmtSeconds(segment.start), fmtSeconds(segment.end));
      } catch (err) {
        msg.textContent = `${t.segmentAuditionFailed}：${errText(err)}`;
        msg.classList.add('bad');
      }
    }

    /**
     * 导出原始检测：读现有基线 `out/f0.csv`（不存在才现算），另存为
     * `f0-rmvpe-0.03.csv` 交给浏览器；不会覆盖基线。
     */
    async function exportF0(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      msg.textContent = t.f0Running;
      f0Btn.disabled = true;
      try {
        const r = await ctx.invoke<{
          name: string; csv: string; frames: number; frameRate: number; durationSec: number; savedPath: string;
          generated?: boolean;
        }>('exportF0', [selectedId]);
        downloadCsv(r.csv, r.name || 'f0-rmvpe-0.03.csv');
        msg.textContent = r.generated
          ? t.f0RawGenerated(r.frames, r.frameRate, r.savedPath)
          : t.f0RawDone(r.frames, r.frameRate, r.savedPath);
        ui.toast(msg.textContent);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        f0Btn.disabled = !selectedId;
      }
    }

    /** 导出编辑曲线：只导出 `out/f0-edit.csv`；没编辑过时按钮禁用并提示。 */
    async function exportF0Edit(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      if (!(editSaved || editDirty)) { msg.textContent = t.exportF0EditNone; msg.classList.add('bad'); return; }
      f0EditBtn.disabled = true;
      try {
        // 防抖里还没写盘的编辑先落盘，导出才是用户眼前这条曲线。
        if (editDirty) {
          await editSaver.flush();
          if (editSaver.status === 'failed') {
            msg.textContent = t.pitchSaveFailedHint;
            msg.classList.add('bad');
            return;
          }
        }
        const r = await ctx.invoke<{
          name: string; csv: string; frames: number; frameRate: number; durationSec: number; savedPath: string;
        }>('exportF0Edit', [selectedId]);
        downloadCsv(r.csv, r.name || 'f0-edit.csv');
        msg.textContent = t.f0EditDone(r.frames, r.frameRate, r.savedPath);
        ui.toast(msg.textContent);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        f0EditBtn.disabled = !(selectedId && (editSaved || editDirty));
      }
    }

    /** CSV 内容直接给浏览器下载，不经过临时文件。 */
    function downloadCsv(csv: string, name: string): void {
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      dl.href = url;
      dl.download = name;
      dl.hidden = false;
    }

    /** 一键母带：源永远是最新成品，结果另存；处理完由 settle 接音频。 */
    async function runMaster(): Promise<void> {
      msg.textContent = '';
      msg.classList.remove('bad');
      if (!selectedId) { msg.textContent = t.noSession; msg.classList.add('bad'); return; }
      startEngineIfNeeded();
      settledKey = '';
      masterLine.textContent = '';
      msg.textContent = t.mastering;
      masterBtn.disabled = true;
      try {
        await ctx.invoke('master', [selectedId, {
          targetLufs: Number(masterPreset.value),
          format: masterFormat.value,
        }]);
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        masterBtn.disabled = !selectedId;
      }
    }

    /** 混音结果的防削波提示：限幅报最大衰减，整体缩放报「已整体调低」。 */
    function clipNote(done: { clipMode?: string; limitDb?: number; peakScale?: number } | null | undefined): string {
      if (!done) return '';
      if (done.clipMode === 'limit') {
        return typeof done.limitDb === 'number' && done.limitDb > 0.05 ? t.peakLimited(done.limitDb.toFixed(1)) : '';
      }
      // 老版本 World 不带 clipMode，按整体缩放的老提示处理。
      return done.peakScale !== undefined && done.peakScale < 1 ? t.peakScaled : '';
    }

    async function settle(s: PanelState): Promise<void> {
      const job = s.job;
      if (!job || (job.kind !== 'cover' && job.kind !== 'remix' && job.kind !== 'range' && job.kind !== 'master')) return;
      if (job.phase === 'working') {
        msg.textContent = job.detail || (job.kind === 'range' ? t.rangeRunning : job.kind === 'remix' ? t.remixing : job.kind === 'master' ? t.mastering : t.covering);
        msg.classList.remove('bad');
        return;
      }
      const key = `${job.kind}:${job.phase}:${job.at}`;
      if (job.phase === 'error') {
        if (settledKey !== key) {
          settledKey = key;
          pendingApplied = null;
          msg.textContent = job.error || (job.kind === 'range' ? '选段重跑失败' : job.kind === 'remix' ? '重新混音失败' : job.kind === 'master' ? t.masterFailed : '翻唱失败');
          msg.classList.add('bad');
          biliLine.textContent = '';
          biliBtn.disabled = false;
        }
        return;
      }
      if (!s.resultReady || settledKey === key) return;
      settledKey = key;
      // 结果先挂在播放器上；等 refineState 回来选中成品后，再决定要不要显示「以 MP3 保存」。
      mp3Source = null;
      dlMp3.hidden = true;
      // 这次任务多半新增了一条成品：让选择器回到最新一条，播放器/下载随选择器重载。
      autoPickOutput = true;
      pickedOutput = '';
      outputLoadKey = '';
      // 任务真的跑完了才算「生效」：改了又改回去的判定从这里重新起步。
      if (pendingApplied && (job.kind === 'cover' || job.kind === 'remix')) {
        applied = pendingApplied;
        pendingApplied = null;
        updateCoverButton();
      }
      const r = await ctx.invoke<JobResult>('takeResult');
      if (r.error || !r.base64) {
        msg.textContent = r.error ?? '没有拿到音频';
        msg.classList.add('bad');
        biliLine.textContent = '';
        biliBtn.disabled = false;
        return;
      }
      msg.textContent = '';
      const blob = blobFromBase64(r.base64, r.mime ?? 'audio/wav');
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      audio.src = url;
      audio.hidden = false;
      if (job.kind === 'range') {
        const done = s.lastRange;
        dl.href = url;
        dl.download = done
          ? `refine-${done.start.toFixed(1)}-${done.end.toFixed(1)}.${done.format}`
          : `refine.${mixFormat.value}`;
        dl.hidden = false;
        const forced = done?.forcedFrames ?? 0;
        mixLine.textContent = done
          ? `${t.rangeDone(
              ui.fmt.duration(done.ms),
              ui.fmt.bytes(done.bytes),
              fmtSeconds(done.start),
              fmtSeconds(done.end),
              done.savedPath ?? r.savedPath ?? '',
            )}${forced > 0 ? ` · ${t.rangeForcedKept(forced)}` : ''}`
          : '';
        // conv.wav 已经换过一段，波形要重新拉；选区保留，方便连续微调。
        peaksKey = '';
        void loadPeaks(selectedId);
        // 段落参数/备份状态也变了，重读一次 session。
        void loadRefine(selectedId);
        return;
      }
      if (job.kind === 'remix') {
        const done = s.lastMix;
        dl.href = url;
        dl.download = `remix.${done?.format ?? mixFormat.value}`;
        dl.hidden = false;
        const note = clipNote(done);
        mixLine.textContent = done
          ? `${t.remixDone(ui.fmt.duration(done.ms), ui.fmt.bytes(done.bytes), done.savedPath ?? r.savedPath ?? '')}${note ? ` · ${note}` : ''}`
          : '';
        return;
      }
      if (job.kind === 'master') {
        const done = s.lastMaster;
        dl.href = url;
        dl.download = `master-${done?.targetLufs ?? masterPreset.value}.${done?.format ?? masterFormat.value}`;
        dl.hidden = false;
        masterLine.textContent = done
          ? `${t.masterDone(
              done.inputLufs.toFixed(1),
              done.outputLufs.toFixed(1),
              done.outputTruePeakDb.toFixed(2),
              done.savedPath ?? '',
            )} · ${t.masterLimit(done.gainDb.toFixed(1), done.limitedDb.toFixed(1))}`
          : '';
        // 母带记到 session.masters，重读一次把历史补齐。
        void loadRefine(selectedId);
        return;
      }
      dl.href = url;
      dl.download = `cover.${mixFormat.value}`;
      dl.hidden = false;
      biliLine.textContent = '';
      const done = s.lastCover;
      if (done) {
        const stages = done.stages
          ? t.coverStages(
              ui.fmt.duration(done.stages.separate ?? 0),
              done.dereverb ? ui.fmt.duration(done.stages.dereverb ?? 0) : '',
              ui.fmt.duration(done.stages.convert ?? 0),
              ui.fmt.duration(done.stages.mix ?? 0),
            )
          : '';
        resultLine.textContent = [
          t.coverDone(ui.fmt.duration(done.ms), ui.fmt.bytes(done.bytes), stages),
          done.separator === 'mel_band' ? t.sepUsedHigh : '',
          done.separatorNote ? t.sepFallback(done.separatorNote) : '',
          typeof done.activeRatio === 'number' ? t.coverActive(Math.round(done.activeRatio * 100)) : '',
          done.autoKey?.applied
            ? t.autoKeyLine(done.autoKey.key, done.autoKey.backingShift, done.autoKey.score)
            : '',
          done.autoKey?.note ? t.autoKeyFailed(done.autoKey.note) : '',
          done.dereverb ? t.dereverbUsed(done.dereverbStrength ?? 0.6, ui.fmt.duration(done.dereverbMs ?? 0)) : '',
          done.dereverbNote ? t.dereverbFallback(done.dereverbNote) : '',
          clipNote(done),
          done.library ? (done.library.duplicate
            ? t.libraryDuplicate(done.library.title)
            : t.libraryAutoSaved(done.library.title)) : '',
          done.libraryError ? t.libraryAutoFailed(done.libraryError) : '',
          done.savedPath ? t.saved(done.savedPath) : '',
        ].filter(Boolean).join(' · ');
        if (done.sessionId) selectedId = done.sessionId;
        // 这次上传已经进（或按勾选没进）会话；清掉文件输入，音频处改显示当前工程的原声。
        pickedPath = null;
        pickedName = '';
        bindSource();
      }
    }

    const refresh = async (): Promise<void> => {
      try {
        const [s, v] = await Promise.all([ctx.invoke<PanelState>('state'), ctx.invoke<VoicesResp>('voices')]);
        render(s, v.voices ?? []);
        await settle(s);
        await Promise.all([loadRefine(selectedId), loadLibrary()]);
      } catch (err) { if (!state) msg.textContent = errText(err); }
    };
    void refresh();
    ctx.interval(() => void refresh(), 3000);
  },
};

// ---------------------------------------------------------------------------
// 音色
// ---------------------------------------------------------------------------

const voicesPanel: WebUiPanel = {
  mount(ctx) {
    const { ui } = ctx;
    const t = panelText(ctx.language);
    const msg = ui.msgline();
    let voices: VoiceRow[] = [];
    let defaultVoice = '';
    let armedDelete = '';

    const sheet = ui.section(t.voicesTitle, t.voicesHint);
    const list = ui.h('div');
    const addBtn = ui.button(t.addVoice, { variant: 'primary', size: 'sm', onClick: () => openForm() });
    const refreshBtn = ui.button(t.voiceRefresh, { size: 'sm', onClick: () => void load() });
    const acts = ui.actions();
    acts.append(addBtn, refreshBtn);

    const form = ui.h('div');
    form.hidden = true;
    const fName = ui.input({ placeholder: t.voiceNamePh });
    const fPth = ui.input({});
    fPth.type = 'file';
    fPth.accept = '.pth';
    const fIndex = ui.input({});
    fIndex.type = 'file';
    fIndex.accept = '.index';
    const fHoarse = ui.input({});
    fHoarse.type = 'file';
    fHoarse.accept = '.json,application/json';
    fHoarse.title = t.voiceTableHint;
    const saveBtn = ui.button(t.saveVoice, { variant: 'primary', size: 'sm', onClick: () => void save() });
    const cancelBtn = ui.button(t.cancelAdd, { size: 'sm', onClick: () => closeForm() });
    const formActs = ui.actions();
    formActs.append(saveBtn, cancelBtn);
    form.append(
      ui.h('div', 'rvc-detail', t.voiceFormHint),
      ui.field(t.voiceName, fName),
      ui.field(t.pthFile, fPth),
      ui.field(t.indexFile, fIndex),
      ui.field(t.voiceHoarseFile, fHoarse),
      formActs,
    );

    sheet.append(list, acts, ui.h('div', 'rvc-detail', t.voiceHint), form);
    ctx.root.append(sheet, msg);

    function openForm(): void {
      fName.value = '';
      fPth.value = '';
      fIndex.value = '';
      fHoarse.value = '';
      form.hidden = false;
      addBtn.hidden = true;
      msg.textContent = '';
      msg.classList.remove('bad');
    }

    function closeForm(): void {
      form.hidden = true;
      addBtn.hidden = false;
      fPth.value = '';
      fIndex.value = '';
      fHoarse.value = '';
      msg.textContent = '';
      msg.classList.remove('bad');
    }

    /** 大索引不能一次 btoa：按 4 MB 分块传到临时文件，最后再改名为正式音色。 */
    async function uploadVoiceFile(
      file: File,
      kind: 'pth' | 'index',
      uploadId: string,
      onProgress?: (done: number, total: number) => void,
    ): Promise<void> {
      if (!file.size) throw new Error(`${file.name} 是空文件`);
      const chunkSize = 4 * 1024 * 1024;
      const total = Math.max(1, Math.ceil(file.size / chunkSize));
      for (let index = 0; index < total; index += 1) {
        const slice = file.slice(index * chunkSize, (index + 1) * chunkSize);
        const b64 = toBase64(new Uint8Array(await slice.arrayBuffer()));
        const res = await ctx.invoke<{ error?: string }>('uploadVoiceChunk', [uploadId, kind, index, total, b64]);
        if (res.error) throw new Error(res.error);
        onProgress?.(index + 1, total);
      }
    }

    async function save(): Promise<void> {
      const name = fName.value.trim();
      const pth = fPth.files?.[0];
      if (!name || !pth) {
        msg.textContent = t.voiceFormHint;
        msg.classList.add('bad');
        return;
      }
      const normalized = name.replace(/\.(pth|index)$/i, '').trim().toLowerCase();
      if (voices.some((voice) => voice.name.toLowerCase() === normalized)) {
        msg.textContent = t.voiceExists;
        msg.classList.add('bad');
        return;
      }
      msg.textContent = '';
      msg.classList.remove('bad');
      const busy = ui.busy(t.saveVoice, name);
      const uploadId = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        await uploadVoiceFile(pth, 'pth', uploadId, (done, total) => {
          msg.textContent = `${pth.name} ${Math.round((done / total) * 100)}%`;
        });
        const index = fIndex.files?.[0];
        if (index) {
          await uploadVoiceFile(index, 'index', uploadId, (done, total) => {
            msg.textContent = `${index.name} ${Math.round((done / total) * 100)}%`;
          });
        }
        const hoarse = fHoarse.files?.[0];
        let hoarseB64 = '';
        if (hoarse) {
          if (hoarse.size > 512 * 1024) throw new Error(t.voiceHoarseTooBig);
          hoarseB64 = toBase64(new Uint8Array(await hoarse.arrayBuffer()));
        }
        const res = await ctx.invoke<ImportResp>('finishVoice', [name, uploadId, index ? uploadId : '', hoarseB64]);
        if (res.error) throw new Error(res.error);
        ui.toast(t.importOk(res.name ?? name));
        closeForm();
        await load();
      } catch (err) {
        await ctx.invoke('cancelVoiceUpload', [uploadId]).catch(() => undefined);
        msg.textContent = errText(err);
        msg.classList.add('bad');
      } finally {
        busy.dispose();
      }
    }

    async function useVoice(name: string): Promise<void> {
      try {
        await ctx.setConfig('world:rvc', { 'worlds.rvc.voice': name });
        ui.toast(name);
        await load();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function remove(name: string): Promise<void> {
      if (armedDelete !== name) {
        armedDelete = name;
        msg.textContent = t.confirmDelete;
        msg.classList.remove('bad');
        render();
        return;
      }
      armedDelete = '';
      try {
        const res = await ctx.invoke<ImportResp>('deleteVoice', [name]);
        if (res.error) throw new Error(res.error);
        ui.toast(t.voiceDeleted(res.name ?? name));
        await load();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    async function check(name: string): Promise<void> {
      try {
        const res = await ctx.invoke<ImportResp & { state?: string }>('hoarseCheck', [name]);
        if (res.error) throw new Error(res.error);
        msg.classList.remove('bad');
        await load();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    function render(): void {
      list.textContent = '';
      if (!voices.length) { list.append(ui.h('div', 'rvc-detail', t.noVoiceHint)); return; }
      for (const v of voices) {
        const line = row(list, ui, t.voiceLabel(v.name) + binTag(v));
        const using = v.name === defaultVoice;
        setPill(line.pill, using ? t.using : '', using ? 'on' : 'off');
        const binText = v.bin
          ? `${t.binLabel} ${v.bin} bin${v.f0Max ? ` · ≤${Math.round(v.f0Max)} Hz` : ''}`
          : t.binUnknown;
        const tableText = `${t.voicesTable}：${
          v.hoarseState === 'measuring'
            ? t.voicesTableMeasuring
            : v.hoarseState === 'failed'
              ? t.voicesTableFailed
              : v.hoarseSource === 'measured' ? t.voicesTableMeasured : t.voicesTableFallback
        }`;
        line.detail.textContent = [binText, tableText, ui.fmt.bytes(v.bytes), v.index ? t.indexHas(ui.fmt.bytes(v.index)) : t.indexNone].join(' · ');
        if (v.hoarseError) line.detail.title = v.hoarseError;
        if (v.hoarseSource !== 'measured' && v.hoarseState !== 'measuring') {
          line.acts.append(ui.button(t.voiceCheck, { size: 'sm', onClick: () => void check(v.name) }));
        }
        if (!using) line.acts.append(ui.button(t.setDefault, { size: 'sm', onClick: () => void useVoice(v.name) }));
        line.acts.append(ui.button(armedDelete === v.name ? t.confirmDelete : t.deleteVoice, {
          size: 'sm',
          onClick: () => void remove(v.name),
        }));
      }
    }

    async function load(): Promise<void> {
      try {
        const [s, v] = await Promise.all([ctx.invoke<PanelState>('state'), ctx.invoke<VoicesResp>('voices')]);
        voices = v.voices ?? [];
        defaultVoice = s.defaultVoice;
        render();
      } catch (err) {
        msg.textContent = errText(err);
        msg.classList.add('bad');
      }
    }

    void load();
    ctx.interval(() => void load(), 5000);
  },
};

const bundle: WebUiClientBundle = {
  panels: {
    cover: coverPanel,
    convert: convertPanel,
    voices: voicesPanel,
    service: servicePanel,
  },
};
export default bundle;
