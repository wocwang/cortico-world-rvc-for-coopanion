/**
 * 常驻 RVC 推理 worker（`src/python/worker.py`）的 Node 侧控制器。
 *
 * worker 是**常驻**子进程：启动时载入模型并预热一次，之后每来一条请求只读一行 JSON、
 * 写一行 JSON。这样热态 0.3 秒左右，不必每条请求都付 17 秒冷启动。
 *
 * 协议（stdin/stdout 各一行 JSON，UTF-8 无缓冲）：
 * - worker → engine：`{"type":"ready","device":"cuda:0","model":"daifeiyu","warn":"..."}`
 * - worker → engine：`{"type":"result","id":1,"ok":true,"ms":123,"sampleRate":40000}`
 * - worker → engine：`{"type":"result","id":1,"ok":false,"kind":"decode|infer","error":"..."}`
 * - engine → worker：`{"op":"convert","id":1,"input":"...","output":"...","voice":"...","pitch":0,...}`
 * - engine → worker：`{"op":"separate","id":2,"input":"...","output":"..."}`
 * - engine → worker：`{"op":"cover","id":3,"input":"...","output":"...","voice":"...","vocalGain":0,...}`
 * - engine → worker：`{"op":"remix","id":4,"vocals":"...","inst":"...","output":"..."}`
 * - engine → worker：`{"op":"shutdown"}`
 * worker 的日志一律走 stderr，stdout 只放协议行。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Logger } from 'cortico/core/types.ts';
import { chunkToggles, resolveChunkMode, type RvcChunkMode, type RvcClipMode } from './config.ts';

/** 翻唱链路里失败发生在哪一段；worker 在失败结果里回传，世界层据此写失败记录。 */
export type RvcErrorStage = 'separate' | 'convert' | 'mix';

export class RvcError extends Error {
  constructor(
    readonly kind: 'param' | 'decode' | 'infer' | 'unavailable' | 'cancelled',
    message: string,
    readonly stage?: RvcErrorStage,
  ) {
    super(message);
    this.name = 'RvcError';
  }
}

export interface EngineOptions {
  /** 派生 venv 的 python.exe。 */
  pythonPath: string;
  /** RVC 推理代码目录（包内 `vendor/rvc`，只读）。 */
  codeDir: string;
  /** 音色权重目录。 */
  voicesDir: string;
  /** 模型资产目录（`hubert_base/`、`rmvpe/`）。 */
  assetsDir: string;
  /** 人声分离模型（`UVR-MDX-NET-Inst_HQ_3.onnx`）；空表示没装。 */
  uvrModel?: string;
  /** worker.py 的绝对路径。 */
  scriptPath: string;
  /** 启动时就载入的音色（.pth 文件名去掉扩展名）；空为目录里第一个。 */
  voice?: string;
  /** base 运行时目录，只为把它的 `runtime` 放进 PATH（CUDA / ffmpeg 依赖）。 */
  runtimeDir?: string;
  /** RVC 自己装的 ffmpeg 目录；放进 worker PATH，整首歌解码就能找到 ffmpeg/ffprobe。 */
  ffmpegDir?: string;
  /** 单次转换上限；超时杀 worker 并报推理失败。 */
  timeoutMs?: number;
  /** 启动到就绪（含预热）的上限。 */
  startTimeoutMs?: number;
  /** 静音门：默认开；false 时 worker 原样输出（等于 RVC_SILENCE_GATE=0）。 */
  silenceGate?: boolean;
  /** 气声保护：默认开；false 时 worker 原样输出（等于 RVC_BREATH_GUARD=0）。 */
  breathGuard?: boolean;
  /** 高音幻觉保护：默认开；false 时 worker 原样输出（等于 RVC_HIGH_GUARD=0）。 */
  highGuard?: boolean;
  highRescue?: boolean;
  /** 静音点分片：默认关；true 时按能量静音点找切点（等于 RVC_SILENCE_CHUNK=1）。 */
  silenceChunk?: boolean;
  /** 八度修复：默认关；true 时生成只升不降的 f0 修复曲线并注入（等于 RVC_F0_OCTAVE_FIX=1）。 */
  f0OctaveFix?: boolean;
  /** 音高跟踪器：'rmvpe'（默认）/ 'sw2'。 */
  f0Method?: string;
  log?: Logger;
}

export type EnginePhase = 'stopped' | 'starting' | 'ready' | 'error';

export interface EngineState {
  phase: EnginePhase;
  device: string | null;
  model: string | null;
  pid: number | null;
  detail: string | null;
  startMs: number | null;
}

/**
 * 每次请求都可覆盖的开关。请求没带的项在 payload 里省略，由 worker 回落到启动时
 * 的环境变量兜底，因此升级前的行为不变。
 */
export interface RequestToggles {
  /** 静音门：把本来没人声的段压成数字静音。 */
  silenceGate?: boolean;
  /** 气声保护：气声/轻声帧换回干声。 */
  breathGuard?: boolean;
  /** 高音幻觉保护：凭空多出的高音帧换回干声。 */
  highGuard?: boolean;
  /** 高音补救：整段掉八度时降调重唱再升回。 */
  highRescue?: boolean;
  /** 静音点分片：按能量找静音切点。 */
  silenceChunk?: boolean;
  /** 八度修复：只升不降地修 f0。 */
  f0OctaveFix?: boolean;
  /** 音高跟踪器：rmvpe / sw2；none = 沿用现有曲线、完全跳过检测。 */
  f0Method?: string;
}

const TOGGLE_KEYS = [
  'silenceGate', 'breathGuard', 'highGuard', 'highRescue', 'silenceChunk', 'f0OctaveFix', 'f0Method',
] as const;

/** 把请求级开关转成 worker payload；undefined 的项省略，交给 worker 的环境变量兜底。 */
export function requestTogglePayload(req: RequestToggles): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of TOGGLE_KEYS) {
    const value = req[key];
    if (value !== undefined) payload[key] = value;
  }
  return payload;
}

/**
 * 面板请求里的开关：布尔项只认布尔值；`f0Method` 只认 rmvpe / sw2 / none。
 * `none` = 沿用现有曲线、完全跳过 f0 检测（必须同时带 `f0Curve`）。
 * 没带或类型不对的项不覆盖，由调用方先铺上配置默认值，再由 worker 用环境变量兜底。
 */
export function parseRequestToggles(raw: Record<string, unknown>): RequestToggles {
  const out: RequestToggles = {};
  for (const key of TOGGLE_KEYS) {
    const value = raw[key];
    if (typeof value === 'boolean') (out as Record<string, unknown>)[key] = value;
  }
  const f0Method = raw.f0Method;
  if (f0Method === 'rmvpe' || f0Method === 'sw2' || f0Method === 'none') out.f0Method = f0Method;
  return out;
}

/** 三态切片 → worker 的 chunk / silenceChunk；两种旧字段都给出了也能迁移。 */
export function chunkPayload(req: { chunkMode?: RvcChunkMode; chunk?: boolean; silenceChunk?: boolean }): {
  chunk: number;
  silenceChunk: boolean;
} {
  const { chunk, silenceChunk } = chunkToggles(resolveChunkMode(req.chunkMode, req.chunk, req.silenceChunk));
  return { chunk: chunk ? 1 : 0, silenceChunk };
}

export interface ConvertRequest extends RequestToggles {
  input: string;
  output: string;
  /** 空为启动时载入的音色。 */
  voice?: string;
  pitch: number;
  indexRate: number;
  protect: number;
  format: 'wav' | 'mp3';
  /** 长音频三态；优先于 chunk/silenceChunk。 */
  chunkMode?: RvcChunkMode;
  /** 长音频是否切片（默认切）；关掉就整段一次进模型，快但吃显存。 */
  chunk?: boolean;
  /** 外部 f0 曲线（10 ms 一帧，Hz，0 = 清音）；给了就覆盖 RMVPE 的有声帧。 */
  f0Curve?: number[];
}

/** 整首歌：分离 → 变声 → 混回。 */
export interface CoverRequest extends RequestToggles {
  input: string;
  output: string;
  voice?: string;
  pitch: number;
  indexRate: number;
  protect: number;
  format: 'wav' | 'mp3';
  /** 人声增益，分贝；0 为按原人声电平混。 */
  vocalGain?: number;
  /** 防削波方式；默认峰值限幅。 */
  clipMode?: RvcClipMode;
  /** 长音频三态；优先于 chunk/silenceChunk。 */
  chunkMode?: RvcChunkMode;
  /** 长音频是否切片（默认切）。 */
  chunk?: boolean;
  /** 翻唱会话目录；给了就把分轨与变声结果留在里面，不给则沿用旧行为（不落盘）。 */
  sessionDir?: string;
  /** 是否带 BGM；false 时只写清唱（单声道 WAV）。默认 true。 */
  withBgm?: boolean;
  /** 分离后检测伴奏：伴奏几乎静音时把 withBgm 降级为只输出人声，并回传能量指标。 */
  detectAccompaniment?: boolean;
  /** 分离档位：high 用 Mel-Band RoFormer，缺权重/显存不足时 worker 回退 fast。 */
  sepModel?: 'fast' | 'high';
  /** 高质量权重路径（sepModel=high 时用）。 */
  melbandModel?: string;
  /** 拆主唱：把 vocals 再拆成 lead / back，只把 lead 送进 RVC。默认 false。 */
  splitLead?: boolean;
  /** 拆主唱时 back 的线性回混比例，0..1，默认 0.4。 */
  backGain?: number;
  /** 拆主唱权重路径；splitLead=true 且缺失时 worker 回退整轨人声。 */
  karaokeModel?: string;
  /** 去混响：在拆主唱/rescue 之后、写 stems/vocals.wav 与进 RVC 之前处理 lead。默认 false。 */
  dereverb?: boolean;
  /** 去混响强度（dry/wet 的 wet 比例），0..1，默认 0.6。 */
  dereverbStrength?: number;
  /** 去混响权重路径；dereverb=true 且缺失时 worker 跳过去混响。 */
  dereverbModel?: string;
  /** 自动定调：true 时按沙哑度表覆盖 pitch，并让伴奏按最近方向跟移。默认 false。 */
  autoKey?: boolean;
  /** 当前音色的 44 格沙哑度表（MIDI 42 起每半音一格）；为空时 worker 用内置兜底表。 */
  hoarseTable?: number[];
  /** 表的来源（cache / default），只用于结果说明。 */
  hoarseTableSource?: string;
  /** 外部 f0 曲线（10 ms 一帧，Hz，0 = 清音）；给了就覆盖 RMVPE 的有声帧。 */
  f0Curve?: number[];
}

/** 复用已分离的人声分轨重跑整首变声，原地替换 conv.wav。 */
export interface ReconvertRequest extends RequestToggles {
  /** 已分离的人声（44.1 kHz）。 */
  stem: string;
  /** 伴奏（44.1 kHz），只用来校准长度。 */
  inst: string;
  /** 旧变声结果，会被原地替换；替换前备份成 `conv.bak.wav`。 */
  conv: string;
  voice?: string;
  pitch: number;
  indexRate: number;
  protect: number;
  /** 长音频三态；优先于 chunk/silenceChunk。 */
  chunkMode?: RvcChunkMode;
  chunk?: boolean;
  /** 会话里记录的整首时长；分轨与它对不上就中止，不覆盖成品。 */
  expectedSec?: number;
  /** 外部 f0 曲线（10 ms 一帧，Hz，0 = 清音）；给了就覆盖 RMVPE 的有声帧。 */
  f0Curve?: number[];
}

export interface SeparateRequest {
  input: string;
  /** 人声输出路径。 */
  output: string;
  /** 伴奏输出路径；空则不写。 */
  instrumental?: string;
}

/** 只做文件级混音：读已分离好的伴奏与变声后人声，按增益/淡入淡出混成一条。 */
export interface RemixRequest {
  /** 变声后人声（44.1 kHz mono）。 */
  vocals: string;
  /** 伴奏（44.1 kHz stereo）。 */
  inst: string;
  output: string;
  format: 'wav' | 'mp3';
  /** 人声增益，分贝。 */
  vocalGain: number;
  /** 伴奏增益，分贝。 */
  instGain: number;
  fadeIn: number;
  fadeOut: number;
  /** 首次翻唱算出的 RMS 比例；冻结使用，避免局部重跑后整首电平跳变。 */
  rmsRatio: number;
  /** 防削波方式；默认峰值限幅。 */
  clipMode?: RvcClipMode;
  /** 静音段落：区间内人声乘 0，伴奏不动。 */
  mutedRanges?: Array<{ start: number; end: number }>;
  /** 拆主唱后留下的和声分轨；给了就按 backGain 回混。 */
  back?: string;
  /** 和声线性回混比例，0..1，默认 0.4；不影响走 RVC 的 lead。 */
  backGain?: number;
}

/** 只渲染清唱：读变声后人声，按 rmsRatio / vocalGain 对齐响度，输出单声道 WAV。 */
export interface VocalOnlyRequest {
  vocals: string;
  output: string;
  /** 输出格式；清唱与翻唱一样支持 wav / mp3。 */
  format: 'wav' | 'mp3';
  vocalGain: number;
  fadeIn: number;
  fadeOut: number;
  rmsRatio: number;
  mutedRanges?: Array<{ start: number; end: number }>;
  /** 拆主唱后留下的和声分轨；给了就按 backGain 回混。 */
  back?: string;
  /** 和声线性回混比例，0..1，默认 0.4。 */
  backGain?: number;
  /** 防削波方式；默认峰值限幅。 */
  clipMode?: RvcClipMode;
}

export interface EncodeRequest {
  input: string;
  output: string;
  format: 'mp3';
}

/** 自动定调结果：选了什么调、移了几个半音、伴奏怎么跟、依据的沙哑度。 */
export interface AutoKeyInfo {
  /** false 表示这次没成功应用（例如伴奏移调失败），pitch 已回退到面板值。 */
  applied: boolean;
  /** 整首移动的半音数，也是 RVC 的 pitch。 */
  key: number;
  shift: number;
  /** 伴奏实际移动的半音数（最近方向，±6 内）。 */
  backingShift: number;
  /** 原唱中位音高。 */
  medianHz: number;
  /** 选中调的平均沙哑度（0..1，越低越好）。 */
  score: number | null;
  /** 参与选调的帧数（去掉最高最低各 5% 后）。 */
  notes: number;
  /** 每个候选调的平均沙哑度。 */
  scores?: Record<string, number>;
  /** 沙哑度表来源：cache = 本机实测，default = 内置兜底。 */
  tableSource?: string;
  /** 这次自动定调用的 f0 跟踪器（与转换档一致）。 */
  f0Method?: string;
  /** 没应用时的原因。 */
  note?: string;
  /** 自动定调自身耗时：测音高 + 选调 + 伴奏/和声移调（毫秒）。 */
  ms?: number;
}

/** 沙哑度测量：单位音色、多组移调跑 RVC 后的按音高 HNR 统计。 */
export interface HoarseMeasureRequest {
  /** 测量用干声（优先拆主唱后的 lead）。 */
  input: string;
  voice: string;
  /** 要试的移调半音；默认 −12..+19。 */
  shifts?: number[];
  indexRate?: number;
  protect?: number;
}

export interface HoarseMeasureDone {
  ms: number;
  /** 44 格：每个音的总有声帧数。 */
  counts: number[];
  /** 44 格：其中 HNR < 10 dB 的帧数。 */
  hoarse: number[];
  frames: number;
  shifts: Array<{ shift: number; ms?: number; frames?: number; error?: string }>;
}

/** 气声 / 高音幻觉保护的逐帧替换统计；保护关闭或算不出来时各项为 0。 */
export interface GuardStats {
  /** 整段逐采样权重的平均值（0..1）。 */
  meanWeight: number;
  /** 10 ms 帧数。 */
  frames: number;
  /** 权重均值 ≥ 0.5 的帧数。 */
  framesGeHalf: number;
  /** 权重均值 ≥ 0.5 的帧占比（0..1）。 */
  frameRatioGeHalf: number;
  /** 按权重积分折算的替换秒数。 */
  replacedSec: number;
}

/** 高音补救统计：是否触发 / 采用、修复前后高音错音率、移调步数。 */
export interface RescueStats {
  enabled: boolean;
  triggered: boolean;
  applied: boolean;
  /** 修复前高音帧错音率（0..1）。 */
  badBefore: number;
  /** 修复后高音帧错音率（0..1）；没重唱时等于修复前。 */
  badAfter: number;
  totalFrames: number;
  /** 降调重唱的半音数。 */
  steps: number;
  /** 跳过 / 失败 / 无效时的原因。 */
  note?: string;
}

export interface ConvertDone {
  ms: number;
  sampleRate: number;
  /** 整首歌流程的分段耗时：分离 / 去混响 / 变声 / 混音（毫秒）。 */
  stages?: { separate?: number; dereverb?: number; convert?: number; mix?: number };
  /** 混音时为了不削波整体缩小的倍率（1 表示没缩；峰值限幅模式恒为 1）。 */
  peakScale?: number;
  /** 这次混音实际用的防削波方式。 */
  clipMode?: RvcClipMode;
  /** 峰值限幅最多压了多少 dB（0 表示没有超限、未启用）。 */
  limitDb?: number;
  /** 翻唱：分离人声的 16 kHz 峰值，后续区间重跑复现音量用。 */
  inputPeak?: number;
  /** 翻唱：分离后的人声活跃占比（100 ms RMS ≥ 95 分位 − 30 dB）。 */
  activeRatio?: number;
  /** 翻唱：RVC 模型原始输出的采样率（重采样到 44.1 kHz 之前）。 */
  modelSampleRate?: number;
  /** 翻唱：人声与变声结果的 RMS 比例，混音与重混都用它。 */
  rmsRatio?: number;
  /** 翻唱/重混：成品时长（秒）。 */
  durationSec?: number;
  /** 这次成品是否带 BGM（检测到无伴奏时会降级为 false）。 */
  withBgm?: boolean;
  /** 伴奏检测：输入是否没有伴奏（分离后伴奏几乎静音）。 */
  noAccompaniment?: boolean;
  /** 伴奏检测：分离后伴奏轨的整条 RMS 电平（dBFS）。 */
  instRmsDb?: number;
  /** 伴奏检测：分离后人声轨的整条 RMS 电平（dBFS）。 */
  vocalRmsDb?: number;
  /** 实际使用的变调（自动定调打开时是选出来的半音数）。 */
  pitch?: number;
  /** 自动定调结果；没开或没成功时为 undefined / applied=false。 */
  autoKey?: AutoKeyInfo;
  /** 沙哑度测量结果（op=hoarse）。 */
  hoarse?: HoarseMeasureDone;
  /** 实际用的分离模型：mel_band（高质量）或 mdx（默认）。 */
  separator?: 'mel_band' | 'mdx';
  /** 高质量回退等说明；为空表示没有降级。 */
  separatorNote?: string;
  /** 这次是否实际做了拆主唱（模型缺失/失败时为 false）。 */
  splitLead?: boolean;
  /** 拆主唱时 back 的实际回混比例。 */
  backGain?: number;
  /** lead 与 back 的 RMS 能量比（dB）。 */
  leadBackRatioDb?: number;
  /** lead rescue 补回的总时长（秒）。 */
  leadRescueSec?: number;
  /** 拆主唱回退原因；为空表示没有降级。 */
  splitNote?: string;
  /** 调音台额外留存的分轨（会话模式才会写）：原曲 / 含和声人声 / 去混响前主唱。 */
  extraStems?: { orig?: boolean; full?: boolean; lead?: boolean };
  /** 这次是否实际做了去混响（开关关、权重缺失或失败时为 false）。 */
  dereverb?: boolean;
  /** 去混响实际使用的强度；没处理时为 0。 */
  dereverbStrength?: number;
  /** 去混响耗时（毫秒）。 */
  dereverbMs?: number;
  /** 去混响跳过的原因；为空表示没有降级。 */
  dereverbNote?: string;
  /** 清唱输出的声道数（1）。 */
  channels?: number;
  /** 区间重跑：实际拼回的样本区间与预期长度。 */
  spliced?: { start: number; end: number; expected: number };
  /** 区间重跑：峰值补偿倍率（只衰减不放大）。 */
  peakFactor?: number;
  /** 区间重跑：这次是否新建了段落备份。 */
  backedUp?: boolean;
  /** 段落还原：实际复写的样本区间。 */
  restored?: { start: number; end: number };
  /** 波形包络：每个桶的 min/max 与总帧数。 */
  peaks?: { buckets: number; frames: number; min: number[]; max: number[] };
  /** 试听片段（op=mixerPhrase）：实际渲染区间。 */
  startSec?: number;
  endSec?: number;
  /** 调音台频谱矩阵（op=mixerSpec）。 */
  spec?: {
    bins: number;
    midiLow: number;
    binsPerSemitone: number;
    frames: number;
    frameRate: number;
    durationSec: number;
    format: 'u8';
    data: string;
  };
  /** 音高导出：帧数、帧率与时长。 */
  frames?: number;
  frameRate?: number;
  /** 母带：处理前后实测的响度与真峰值。 */
  loudness?: LoudnessReport;
  /** 气声保护的替换统计；关闭时为全 0。 */
  breathGuard?: GuardStats;
  /** 高音幻觉保护的替换统计；关闭时为全 0。 */
  highGuard?: GuardStats;
  /** 高音补救统计；关闭时为 enabled=false，其余为 0。 */
  highRescue?: RescueStats;
  /** 本次请求实际生效的音高跟踪器（便于日志与调用方核对）。 */
  f0Method?: string;
  /** 编辑有值、但新检测判为清音、仍被强制保留的帧数；「不重新追踪」时为 0。 */
  f0ForcedFrames?: number;
  /** 本次请求实际生效的静音点分片开关。 */
  silenceChunk?: boolean;
  /** 本次请求实际生效的八度修复开关。 */
  f0OctaveFix?: boolean;
}

/** 只重跑一段时间：读会话人声分轨的窗口，换参数重渲后拼回 conv。 */
export interface RangeConvertRequest extends RequestToggles {
  /** 分离人声（44.1 kHz）。 */
  stem: string;
  /** 变声结果（44.1 kHz mono），原地改写。 */
  conv: string;
  startSec: number;
  endSec: number;
  /** 窗口上下文（秒，默认 0.5）；只用于给模型听感，不写回。 */
  contextSec?: number;
  /** 选区边缘交叉淡化（秒，默认 0.3），在选区内部完成。 */
  seamSec?: number;
  outSr?: number;
  voice?: string;
  pitch: number;
  indexRate: number;
  protect: number;
  /** 首次翻唱的整轨输入峰值；用于复现同样的音量。 */
  inputPeak: number;
  /** 段落首次重做前写一份原始音频到这里；已存在则不覆盖。 */
  backupPath?: string;
  /** 整首时间轴的外部 f0 曲线（10 ms 一帧）；worker 会按窗口起点自行切片。 */
  f0Curve?: number[];
}

/** 用段落备份逐样本还原 conv 的一段（不做淡化、不跑模型）。 */
export interface RestoreRangeRequest {
  conv: string;
  backup: string;
  /** 整数样本。 */
  start: number;
  end: number;
}

export interface PeaksRequest {
  path: string;
  /** 包络桶数（默认 1200）。 */
  buckets?: number;
}

export interface PeaksDone {
  sampleRate: number;
  frames: number;
  durationSec: number;
  buckets: number;
  min: number[];
  max: number[];
}

/** 只读导出音高：对分离人声跑一次 RMVPE，写 `time,f0` CSV。 */
export interface F0Request {
  input: string;
  output: string;
  /** 静音阈值（默认 0.03，与 run_vc 的 RMVPE 提取一致）。 */
  threshold?: number;
}

export interface F0Done {
  ms: number;
  frames: number;
  frameRate: number;
  durationSec: number;
}

/** 调音台频谱：对一条分轨算 MIDI 36–96、每半音 3 格的 CQT 矩阵（uint8，base64）。 */
export interface MixerSpecRequest {
  path: string;
  /** 矩阵列数上限（默认 12000）；超过时 worker 自动降低时间分辨率。 */
  maxFrames?: number;
}

export interface MixerSpecDone {
  ms: number;
  bins: number;
  midiLow: number;
  binsPerSemitone: number;
  frames: number;
  /** 列/秒（长音频会低于 50）。 */
  frameRate: number;
  durationSec: number;
  format: 'u8';
  /** base64，行优先：bins 行（低音→高音）× frames 列。 */
  data: string;
}

/** 调音台伴奏：inst（可选叠加 back×backGain）按半音移调，写 WAV 缓存文件。 */
export interface MixerAccompRequest {
  inst: string;
  back?: string;
  backGain?: number;
  shift: number;
  output: string;
}

export interface MixerAccompDone {
  ms: number;
  sampleRate: number;
  durationSec: number;
  shift: number;
}

/** 调音台「她的声音」试听：对干声窗口按 f0 曲线局部渲染并混伴奏，写临时 WAV。 */
export interface MixerPhraseRequest extends RequestToggles {
  stem: string;
  inst?: string;
  back?: string;
  backGain?: number;
  voice?: string;
  startSec: number;
  endSec: number;
  /** 整首 10 ms 一帧的目标 f0（Hz，0 = 清音）。 */
  f0Curve: number[];
  /** RVC 应用的变调（半音）。 */
  pitch: number;
  indexRate?: number;
  protect?: number;
  /** 伴奏相对当前已移调 inst 分轨还要再移的半音数。 */
  accShift?: number;
  /** 只输出合成人声、不混伴奏（调音台「合成人声」在浏览器端单独叠加伴奏并实时调音量）。 */
  vocOnly?: boolean;
  output: string;
}

export interface MixerPhraseDone {
  ms: number;
  sampleRate: number;
  durationSec: number;
  startSec: number;
  endSec: number;
}

/** 母带：按目标响度整体增益 + 真峰值限幅；只读文件，不跑模型。 */
export interface MasterRequest {
  /** 输入混音（任意采样率/声道，worker 会解码成 44.1 kHz 立体声）。 */
  input: string;
  /** 另存路径；不会覆盖输入。 */
  output: string;
  format: 'wav' | 'mp3';
  /** 目标积分响度，只接受 -14 / -16 / -23。 */
  targetLufs: number;
  /** 真峰值上限（默认 -1 dBTP）。 */
  ceilingDb?: number;
}

/** 母带实测：处理前后的 LUFS 与 4 倍过采样真峰值。 */
export interface LoudnessReport {
  targetLufs: number;
  ceilingDb: number;
  inputLufs: number;
  inputTruePeakDb: number;
  outputLufs: number;
  outputTruePeakDb: number;
  gainDb: number;
  limitedDb: number;
}

export interface MasterDone extends ConvertDone {
  loudness: LoudnessReport;
}

/** 长音频会切片（每 20 秒一片），5 分钟的音频在 CPU 上也可能几分钟，给足上限。 */
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_START_TIMEOUT_MS = 180_000;
/** 分离一首歌要跑完整条 MDX 流（4 分钟约 2 分钟 CPU），单独给长上限。 */
const SEPARATE_TIMEOUT_MS = 900_000;
/** 分离 + 变声 + 混音：一首 4 分钟的歌约 5 分钟，给足余量。 */
const COVER_TIMEOUT_MS = 1_800_000;
/** 重混只读文件、不跑模型；长音频也在秒级到分钟级。 */
const REMIX_TIMEOUT_MS = 300_000;
/** 区间重跑至少给 2 分钟，再按窗口时长加；20 秒窗口不必等 10 分钟。 */
const RANGE_BASE_TIMEOUT_MS = 120_000;
const RANGE_PER_SECOND_MS = 4_000;
/** 波形包络只读文件。 */
const PEAKS_TIMEOUT_MS = 60_000;
/** 段落还原只读备份、写回一段，不跑模型。 */
const RESTORE_TIMEOUT_MS = 120_000;
/** 音高导出要载入 RMVPE（首次约几秒）再跑一遍，给足余量。 */
const F0_TIMEOUT_MS = 300_000;
/** 母带要整首读进内存并做多轮 4 倍过采样，长音频按分钟计。 */
const MASTER_TIMEOUT_MS = 600_000;
/** 沙哑度测量要跑几十次短音频推理，给足上限（离线工具，一次性）。 */
const HOARSE_TIMEOUT_MS = 3_600_000;
/** 调音台频谱 CQT 与伴奏移调都只读分轨、不跑模型；长音频按分钟计。 */
const MIXER_TIMEOUT_MS = 300_000;
/** 调音台「她的声音」试听：局部跑一次 RVC，片段最长 30 秒。 */
const PHRASE_TIMEOUT_MS = 180_000;
const TAIL_LINES = 40;

interface Pending {
  resolve: (done: ConvertDone) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class RvcEngine {
  private child: ChildProcess | null = null;
  private st: EngineState = { phase: 'stopped', device: null, model: null, pid: null, detail: null, startMs: null };
  private tail: string[] = [];
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private seq = 0;
  private readonly pending = new Map<number, Pending>();
  /** 就绪前的启动等待者。 */
  private readyWaiters: { resolve: () => void; reject: (err: Error) => void } | null = null;
  /** 最近的 worker 输出行，失败时给操作者看。 */
  private buf = '';
  /** 串行链：一次只让 worker 转一条。 */
  private tailChain: Promise<unknown> = Promise.resolve();
  /** 最新优先的试听组：同 key 新请求会取消同组旧请求（排队的不再下发，在跑的提前拒绝并丢弃结果）。 */
  private readonly latestSeq = new Map<string, number>();
  private readonly latestWaiters = new Map<string, Set<() => void>>();

  constructor(private readonly opts: EngineOptions) {}

  state(): EngineState {
    return { ...this.st };
  }

  /** 最近一行输出，面板/日志用。 */
  output(): string[] {
    return [...this.tail];
  }

  ready(): boolean {
    return this.st.phase === 'ready' && this.child !== null;
  }

  /** 正在处理的请求数（含排队）。 */
  queue(): number {
    return this.pending.size;
  }

  start(): Promise<void> {
    if (this.starting) return this.starting;
    if (this.st.phase === 'ready') return Promise.resolve();
    this.starting = (async () => {
      if (this.stopping) await this.stopping;
      await this.launch();
    })().finally(() => { this.starting = null; });
    return this.starting;
  }

  async stop(): Promise<void> {
    this.readyWaiters?.reject(new RvcError('unavailable', 'RVC 引擎已停止'));
    this.readyWaiters = null;
    this.failPending(new RvcError('unavailable', 'RVC 引擎已停止'));
    const child = this.child;
    this.child = null;
    this.st = { phase: 'stopped', device: null, model: null, pid: null, detail: null, startMs: null };
    if (!child?.pid || child.exitCode !== null) return;
    const done = new Promise<void>((finish) => {
      child.once('exit', () => finish());
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGTERM');
      setTimeout(finish, 5000).unref();
    });
    this.stopping = done;
    try {
      await done;
    } finally {
      if (this.stopping === done) this.stopping = null;
    }
  }

  /** 转一条；引擎未就绪时抛 `unavailable`，worker 报解码失败为 `decode`，其余为 `infer`。 */
  async convert(req: ConvertRequest): Promise<ConvertDone> {
    return this.run('convert', {
      input: req.input, output: req.output, voice: req.voice ?? '',
      pitch: req.pitch, indexRate: req.indexRate, protect: req.protect, format: req.format,
      f0Curve: req.f0Curve ?? [],
      ...requestTogglePayload(req),
      ...chunkPayload(req),
    }, this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  }

  /** 只分离（`POST /convert?separator=uvr5` 的第一段）。 */
  async separate(req: SeparateRequest): Promise<ConvertDone> {
    return this.run('separate', {
      input: req.input, output: req.output, instrumental: req.instrumental ?? '',
    }, SEPARATE_TIMEOUT_MS);
  }

  /** 整首歌：分离 → 变声 → 混回。 */
  async cover(req: CoverRequest): Promise<ConvertDone> {
    return this.run('cover', {
      input: req.input, output: req.output, voice: req.voice ?? '',
      pitch: req.pitch, indexRate: req.indexRate, protect: req.protect,
      format: req.format, vocalGain: req.vocalGain ?? 0,
      clipMode: req.clipMode ?? 'limit',
      sessionDir: req.sessionDir ?? '', withBgm: req.withBgm === false ? 0 : 1,
      detectAccompaniment: req.detectAccompaniment === true ? 1 : 0,
      sepModel: req.sepModel ?? 'fast', melbandModel: req.melbandModel ?? '',
      splitLead: req.splitLead === true ? 1 : 0, backGain: req.backGain ?? 0.4,
      karaokeModel: req.karaokeModel ?? '',
      dereverb: req.dereverb === true ? 1 : 0,
      dereverbStrength: req.dereverbStrength ?? 0.6,
      dereverbModel: req.dereverbModel ?? '',
      autoKey: req.autoKey === true ? 1 : 0,
      hoarseTable: req.hoarseTable ?? [],
      hoarseTableSource: req.hoarseTableSource ?? '',
      f0Curve: req.f0Curve ?? [],
      ...requestTogglePayload(req),
      ...chunkPayload(req),
    }, COVER_TIMEOUT_MS);
  }

  /** 测量一个音色的沙哑度表（离线工具用；不进翻唱流程）。 */
  async hoarse(req: HoarseMeasureRequest): Promise<HoarseMeasureDone> {
    const done = await this.run('hoarse', {
      input: req.input, voice: req.voice, shifts: req.shifts ?? [],
      indexRate: req.indexRate ?? 0.3, protect: req.protect ?? 0.33,
    }, HOARSE_TIMEOUT_MS);
    if (!done.hoarse) throw new RvcError('infer', 'RVC 没有返回沙哑度统计');
    return done.hoarse;
  }

  /** 复用会话分轨重跑整首变声（跳过分离），原地替换 conv.wav。 */
  async reconvert(req: ReconvertRequest): Promise<ConvertDone> {
    return this.run('reconvert', {
      stem: req.stem, inst: req.inst, conv: req.conv, voice: req.voice ?? '',
      pitch: req.pitch, indexRate: req.indexRate, protect: req.protect,
      expectedSec: req.expectedSec ?? 0,
      f0Curve: req.f0Curve ?? [],
      ...requestTogglePayload(req),
      ...chunkPayload(req),
    }, COVER_TIMEOUT_MS);
  }

  /** 只重做混音：不重新分离、不变声。 */
  async remix(req: RemixRequest): Promise<ConvertDone> {
    return this.run('remix', {
      vocals: req.vocals, inst: req.inst, output: req.output, format: req.format,
      vocalGain: req.vocalGain, instGain: req.instGain,
      fadeIn: req.fadeIn, fadeOut: req.fadeOut, rmsRatio: req.rmsRatio,
      clipMode: req.clipMode ?? 'limit',
      mutedRanges: req.mutedRanges ?? [],
      back: req.back ?? '', backGain: req.backGain ?? 0.4,
    }, REMIX_TIMEOUT_MS);
  }

  /** 只渲染清唱：不重跑模型，输出单声道 WAV。 */
  async vocalOnly(req: VocalOnlyRequest): Promise<ConvertDone> {
    return this.run('vocalOnly', {
      vocals: req.vocals, output: req.output, format: req.format,
      vocalGain: req.vocalGain, fadeIn: req.fadeIn, fadeOut: req.fadeOut,
      rmsRatio: req.rmsRatio, clipMode: req.clipMode ?? 'limit',
      mutedRanges: req.mutedRanges ?? [],
      back: req.back ?? '', backGain: req.backGain ?? 0.4,
    }, REMIX_TIMEOUT_MS);
  }

  /** 把已有的 WAV 成品转成 MP3（面板「以 MP3 保存」用）。 */
  async encode(req: EncodeRequest): Promise<ConvertDone> {
    return this.run('encode', {
      input: req.input, output: req.output, format: req.format,
    }, REMIX_TIMEOUT_MS);
  }

  /** 只重跑一段时间并拼回 conv；超时按窗口时长给，不按整首给。 */
  async convertRange(req: RangeConvertRequest): Promise<ConvertDone> {
    const span = Math.max(0, req.endSec - req.startSec);
    const timeout = Math.min(
      COVER_TIMEOUT_MS,
      RANGE_BASE_TIMEOUT_MS + Math.ceil(span * RANGE_PER_SECOND_MS),
    );
    return this.run('convertRange', {
      stem: req.stem, conv: req.conv, startSec: req.startSec, endSec: req.endSec,
      contextSec: req.contextSec ?? 0.5, seamSec: req.seamSec ?? 0.3,
      outSr: req.outSr ?? 44100, voice: req.voice ?? '',
      pitch: req.pitch, indexRate: req.indexRate, protect: req.protect,
      inputPeak: req.inputPeak, backupPath: req.backupPath ?? '',
      f0Curve: req.f0Curve ?? [],
      ...requestTogglePayload(req),
    }, timeout);
  }

  /** 用段落备份还原一段 conv（样本级一致，不跑模型）。 */
  async restoreRange(req: RestoreRangeRequest): Promise<ConvertDone> {
    return this.run('restoreRange', {
      conv: req.conv, backup: req.backup, start: req.start, end: req.end,
    }, RESTORE_TIMEOUT_MS);
  }

  /** 波形包络（min/max），面板拖选用。 */
  async peaks(req: PeaksRequest): Promise<PeaksDone> {
    const done = await this.run('peaks', { path: req.path, buckets: req.buckets ?? 1200 }, PEAKS_TIMEOUT_MS);
    const peaks = done.peaks;
    if (!peaks) throw new RvcError('infer', 'RVC 没有返回波形数据');
    return {
      sampleRate: done.sampleRate,
      frames: peaks.frames,
      durationSec: done.durationSec ?? 0,
      buckets: peaks.buckets,
      min: peaks.min,
      max: peaks.max,
    };
  }

  /** 只读导出音高曲线（CSV），不碰 conv.wav。 */
  async f0(req: F0Request): Promise<F0Done> {
    const done = await this.run('f0', {
      input: req.input, output: req.output, threshold: req.threshold ?? 0.03,
    }, F0_TIMEOUT_MS);
    return {
      ms: done.ms,
      frames: done.frames ?? 0,
      frameRate: done.frameRate ?? 100,
      durationSec: done.durationSec ?? 0,
    };
  }

  /** 调音台频谱矩阵（只读音频，不写文件）；连续切图层时只保留最新请求。 */
  async mixerSpec(req: MixerSpecRequest): Promise<MixerSpecDone> {
    const done = await this.run('mixerSpec', { path: req.path, maxFrames: req.maxFrames ?? 12000 }, MIXER_TIMEOUT_MS, 'mixerSpec');
    const spec = done.spec;
    if (!spec) throw new RvcError('infer', 'RVC 没有返回频谱数据');
    return { ms: done.ms, ...spec };
  }

  /** 调音台伴奏移调：按半音移调 inst（叠加 back×backGain），写 WAV 缓存；只保留最新移调。 */
  async mixerAccomp(req: MixerAccompRequest): Promise<MixerAccompDone> {
    const done = await this.run('mixerAccomp', {
      inst: req.inst, back: req.back ?? '', backGain: req.backGain ?? 0.4, shift: req.shift, output: req.output,
    }, MIXER_TIMEOUT_MS, 'mixerAccomp');
    return { ms: done.ms, sampleRate: done.sampleRate, durationSec: done.durationSec ?? 0, shift: req.shift };
  }

  /** 调音台「她的声音」试听：局部渲染一段到临时 WAV（不落会话）；只保留最新试听请求。 */
  async mixerPhrase(req: MixerPhraseRequest): Promise<MixerPhraseDone> {
    const done = await this.run('mixerPhrase', {
      stem: req.stem, inst: req.inst ?? '', back: req.back ?? '', backGain: req.backGain ?? 0.4,
      voice: req.voice ?? '', startSec: req.startSec, endSec: req.endSec, f0Curve: req.f0Curve ?? [],
      pitch: req.pitch, indexRate: req.indexRate ?? 0.3, protect: req.protect ?? 0.33,
      accShift: req.accShift ?? 0, vocOnly: req.vocOnly === true, output: req.output,
      ...requestTogglePayload(req),
    }, PHRASE_TIMEOUT_MS, 'mixerPhrase');
    return {
      ms: done.ms,
      sampleRate: done.sampleRate,
      durationSec: done.durationSec ?? 0,
      startSec: done.startSec ?? req.startSec,
      endSec: done.endSec ?? req.endSec,
    };
  }

  /** 母带：响度归一化 + 真峰值限幅，输出另存。 */
  async master(req: MasterRequest): Promise<MasterDone> {
    const done = await this.run('master', {
      input: req.input, output: req.output, format: req.format,
      targetLufs: req.targetLufs, ceilingDb: req.ceilingDb ?? -1,
    }, MASTER_TIMEOUT_MS);
    if (!done.loudness) throw new RvcError('infer', 'RVC 没有返回响度数据');
    return { ...done, loudness: done.loudness };
  }

  /** 新请求顶替同组旧请求：序号 +1，并调用旧请求的取消回调（排队未发的标记作废，在跑的提前拒绝并丢结果）。 */
  private supersedeLatest(key: string): number {
    const token = (this.latestSeq.get(key) ?? 0) + 1;
    this.latestSeq.set(key, token);
    const old = this.latestWaiters.get(key);
    if (old) {
      this.latestWaiters.delete(key);
      for (const cancel of [...old]) cancel();
    }
    return token;
  }

  private async run(
    op: 'convert' | 'separate' | 'cover' | 'reconvert' | 'remix' | 'vocalOnly' | 'encode' | 'convertRange'
      | 'restoreRange' | 'peaks' | 'f0' | 'master' | 'hoarse' | 'mixerSpec' | 'mixerAccomp' | 'mixerPhrase',
    payload: Record<string, unknown>,
    timeoutMs: number,
    latestKey?: string,
  ): Promise<ConvertDone> {
    if (!this.ready()) throw new RvcError('unavailable', this.st.detail ?? 'RVC 引擎未就绪');
    const id = ++this.seq;
    const token = latestKey ? this.supersedeLatest(latestKey) : 0;
    let startRequest = (): void => {};
    const request = new Promise<ConvertDone>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        if (!latestKey) return;
        const set = this.latestWaiters.get(latestKey);
        set?.delete(cancel);
        if (set && set.size === 0) this.latestWaiters.delete(latestKey);
      };
      const finish = (err: Error | null, value?: ConvertDone): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value!);
      };
      // 取消：排队中的不再下发；在跑的从 pending 摘掉（之后旧 id 的结果会被 onLine 丢弃），调用方立刻得到 cancelled。
      const cancel = (): void => {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        finish(new RvcError('cancelled', '已被更新的试听请求取代'));
      };
      if (latestKey) {
        const set = this.latestWaiters.get(latestKey) ?? new Set<() => void>();
        set.add(cancel);
        this.latestWaiters.set(latestKey, set);
      }
      startRequest = () => {
        if (settled) return;
        if (latestKey && this.latestSeq.get(latestKey) !== token) {
          finish(new RvcError('cancelled', '已被更新的试听请求取代'));
          return;
        }
        const child = this.child;
        if (!child?.stdin?.writable) {
          finish(new RvcError('unavailable', 'RVC worker 已退出'));
          return;
        }
        const timer = setTimeout(() => {
          if (this.pending.get(id)?.timer !== timer) return;
          this.pending.delete(id);
          void this.stop();
          finish(new RvcError('infer', `RVC 推理超过 ${Math.round(timeoutMs / 1000)} 秒`));
        }, timeoutMs);
        timer.unref();
        this.pending.set(id, {
          timer,
          resolve: (done) => finish(null, done),
          reject: (err) => finish(err),
        });
        try {
          child.stdin.write(`${JSON.stringify({ op, id, ...payload })}\n`);
        } catch (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          finish(new RvcError('infer', err instanceof Error ? err.message : String(err)));
        }
      };
    });
    const previous = this.tailChain;
    this.tailChain = previous.then(() => {
      startRequest();
      return request.then(() => undefined, () => undefined);
    }).catch(() => undefined);
    return request;
  }

  private async launch(): Promise<void> {
    const started = Date.now();
    this.tail = [];
    this.buf = '';
    this.st = { phase: 'starting', device: null, model: null, pid: null, detail: null, startMs: null };
    const python = this.opts.pythonPath;
    const script = this.opts.scriptPath;
    const fail = (msg: string): never => {
      this.st = { ...this.st, phase: 'error', detail: msg };
      throw new RvcError('unavailable', msg);
    };
    // spawn 的 ENOENT 也可能只是 cwd 不存在（Node 不区分），先把三个前提逐一说清楚。
    if (!existsSync(python)) fail(`Python 解释器不存在：${python}（在面板点「一键安装」重建依赖）`);
    if (!existsSync(script)) fail(`worker.py 不存在：${script}（重装 RVC 插件）`);
    if (!existsSync(this.opts.codeDir)) fail(`推理代码目录不存在：${this.opts.codeDir}（重装 RVC 插件）`);
    const child = spawn(python, [script, this.opts.codeDir, this.opts.voicesDir, this.opts.assetsDir], {
      cwd: this.opts.codeDir,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        // 代码目录在扩展包里，别在里面写 __pycache__。
        PYTHONDONTWRITEBYTECODE: '1',
        RVC_DEFAULT_VOICE: this.opts.voice ?? '',
        RVC_UVR_MODEL: this.opts.uvrModel ?? '',
        // CUDA Graph 按输入长度缓存；静音点分片会把每片切成不同长度，实测每片都要重新
        // 捕获：3 分 17 秒的歌转换从 39 秒涨到 63 秒，显存还多占 3 GB，12 GB 卡会 OOM。
        // 默认关；需要时用 RVC_CUDA_GRAPH=1 打开（vendor 侧已限制缓存大小，不会再累积）。
        RVC_CUDA_GRAPH: process.env.RVC_CUDA_GRAPH ?? '0',
        // f0 跟踪器：默认 rmvpe（与训练侧默认一致，标签同源）；
        // RVC_F0_METHOD=sw2 / swift / hy2 / pm 可切换。
        RVC_F0_METHOD: process.env.RVC_F0_METHOD ?? (this.opts.f0Method === 'sw2' ? 'sw2' : 'rmvpe'),
        // 静音门：默认把「本来没人声」的段压成静音（分离残留/气口不再变成嘶声）；RVC_SILENCE_GATE=0 关闭。
        RVC_SILENCE_GATE: process.env.RVC_SILENCE_GATE ?? (this.opts.silenceGate === false ? '0' : '1'),
        // 气声保护：气声/轻声段换回干声，避免模型「编」出低频嗡鸣；RVC_BREATH_GUARD=0 关闭。
        RVC_BREATH_GUARD: process.env.RVC_BREATH_GUARD ?? (this.opts.breathGuard === false ? '0' : '1'),
        // 高音幻觉保护：输出音高远高于干声的帧换回干声（模型凭空唱高八度）；RVC_HIGH_GUARD=0 关闭。
        RVC_HIGH_GUARD: process.env.RVC_HIGH_GUARD ?? (this.opts.highGuard === false ? '0' : '1'),
        // 高音补救：整段掉八度时降 3 半音重唱、再用 rubberband 保共振峰升回；RVC_HIGH_RESCUE=0 关闭。
        RVC_HIGH_RESCUE: process.env.RVC_HIGH_RESCUE ?? (this.opts.highRescue === false ? '0' : '1'),
        // A 组三项：默认关闭，与旧版输出一致；对应设置里勾选后为 1。
        RVC_SILENCE_CHUNK: process.env.RVC_SILENCE_CHUNK ?? (this.opts.silenceChunk === true ? '1' : '0'),
        RVC_F0_OCTAVE_FIX: process.env.RVC_F0_OCTAVE_FIX ?? (this.opts.f0OctaveFix === true ? '1' : '0'),
        PATH: this.searchPath(),
      },
    });
    this.child = child;
    this.st = { phase: 'starting', device: null, model: null, pid: child.pid ?? null, detail: null, startMs: null };
    child.stdout!.on('data', (chunk: Buffer) => this.onStdout(chunk));
    child.stderr!.on('data', (chunk: Buffer) => this.onStderr(chunk));
    child.on('error', (err) => this.onExit(child, `启动失败：${err.message}`));
    child.on('exit', (code) => this.onExit(child, `RVC worker 退出（${code}）`));

    const ready = new Promise<void>((resolve, reject) => {
      this.readyWaiters = { resolve, reject };
      const timer = setTimeout(() => {
        if (this.child !== child || this.st.phase !== 'starting') return;
        reject(new RvcError('unavailable', `RVC worker ${Math.round((this.opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS) / 1000)} 秒内没有就绪`));
        void this.stop();
      }, this.opts.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);
      timer.unref();
    });
    try {
      await ready;
      this.st = { ...this.st, phase: 'ready', startMs: Date.now() - started };
      this.opts.log?.info('RVC 引擎就绪', { device: this.st.device, model: this.st.model, ms: this.st.startMs });
    } catch (err) {
      this.st = { ...this.st, phase: 'error', detail: err instanceof Error ? err.message : String(err) };
      this.opts.log?.warn('RVC 引擎没能就绪', { err: this.st.detail, tail: this.tail.slice(-5) });
      throw err;
    }
  }

  private searchPath(): string {
    const dirs = [dirname(this.opts.pythonPath)];
    // 与播放器/状态行一致：自装 ffmpeg 优先，再共享运行时，最后宿主 PATH。
    if (this.opts.ffmpegDir) dirs.push(this.opts.ffmpegDir);
    if (this.opts.runtimeDir) {
      dirs.push(join(this.opts.runtimeDir, 'runtime'));
      // onnxruntime-gpu 需要的 CUDA / cuDNN DLL 在共享运行时的 torch\lib 与 onnxruntime\capi 里；
      // Python 3.8+ 扩展模块加载不再只看 PATH，worker 启动时还会用 os.add_dll_directory 挂一遍。
      const site = join(this.opts.runtimeDir, 'runtime', 'Lib', 'site-packages');
      dirs.push(join(site, 'torch', 'lib'));
      dirs.push(join(site, 'onnxruntime', 'capi'));
      dirs.push(join(this.opts.runtimeDir, 'runtime', 'Library', 'bin'));
    }
    const venvRoot = dirname(dirname(this.opts.pythonPath));
    const venvSite = join(venvRoot, 'Lib', 'site-packages');
    dirs.push(join(venvSite, 'torch', 'lib'));
    dirs.push(join(venvSite, 'onnxruntime', 'capi'));
    const present = dirs.filter((dir) => existsSync(dir));
    return [...present, process.env.PATH ?? ''].join(';');
  }

  private onStdout(chunk: Buffer): void {
    this.buf += chunk.toString('utf8');
    let at = this.buf.indexOf('\n');
    while (at >= 0) {
      const line = this.buf.slice(0, at).trim();
      this.buf = this.buf.slice(at + 1);
      if (line) this.onLine(line);
      at = this.buf.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.pushTail(line);
      return;
    }
    if (msg.type === 'ready') {
      this.st = {
        ...this.st,
        device: typeof msg.device === 'string' ? msg.device : null,
        model: typeof msg.model === 'string' && msg.model ? msg.model : null,
      };
      if (msg.warn) this.opts.log?.warn('RVC 预热未完成，先按就绪处理', { warn: msg.warn });
      const waiter = this.readyWaiters;
      this.readyWaiters = null;
      waiter?.resolve();
      return;
    }
    if (msg.type === 'fatal') {
      // worker 启动即失败（代码或资产缺失）：立刻报错，不等到超时。
      const why = typeof msg.error === 'string' && msg.error ? msg.error : 'RVC worker 启动失败';
      this.st = { ...this.st, phase: 'error', detail: why };
      const waiter = this.readyWaiters;
      this.readyWaiters = null;
      waiter?.reject(new RvcError('unavailable', why));
      return;
    }
    if (msg.type === 'result') {
      const id = typeof msg.id === 'number' ? msg.id : -1;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve({
          ms: typeof msg.ms === 'number' ? msg.ms : 0,
          sampleRate: typeof msg.sampleRate === 'number' ? msg.sampleRate : 0,
          stages: msg.stages && typeof msg.stages === 'object' ? msg.stages as ConvertDone['stages'] : undefined,
          peakScale: typeof msg.peakScale === 'number' ? msg.peakScale : undefined,
          inputPeak: typeof msg.inputPeak === 'number' ? msg.inputPeak : undefined,
          activeRatio: typeof msg.activeRatio === 'number' ? msg.activeRatio : undefined,
          modelSampleRate: typeof msg.modelSampleRate === 'number' ? msg.modelSampleRate : undefined,
          rmsRatio: typeof msg.rmsRatio === 'number' ? msg.rmsRatio : undefined,
          durationSec: typeof msg.durationSec === 'number' ? msg.durationSec : undefined,
          withBgm: typeof msg.withBgm === 'boolean' ? msg.withBgm : undefined,
          noAccompaniment: msg.noAccompaniment === true,
          instRmsDb: typeof msg.instRmsDb === 'number' ? msg.instRmsDb : undefined,
          vocalRmsDb: typeof msg.vocalRmsDb === 'number' ? msg.vocalRmsDb : undefined,
          pitch: typeof msg.pitch === 'number' ? msg.pitch : undefined,
          autoKey: msg.autoKey && typeof msg.autoKey === 'object' ? msg.autoKey as AutoKeyInfo : undefined,
          hoarse: msg.hoarse && typeof msg.hoarse === 'object' ? msg.hoarse as HoarseMeasureDone : undefined,
          separator: msg.separator === 'mel_band' || msg.separator === 'mdx' ? msg.separator : undefined,
          separatorNote: typeof msg.separatorNote === 'string' && msg.separatorNote ? msg.separatorNote : undefined,
          splitLead: msg.splitLead === true,
          backGain: typeof msg.backGain === 'number' ? msg.backGain : undefined,
          leadBackRatioDb: typeof msg.leadBackRatioDb === 'number' ? msg.leadBackRatioDb : undefined,
          leadRescueSec: typeof msg.leadRescueSec === 'number' ? msg.leadRescueSec : undefined,
          splitNote: typeof msg.splitNote === 'string' && msg.splitNote ? msg.splitNote : undefined,
          extraStems: msg.extraStems && typeof msg.extraStems === 'object'
            ? {
              orig: (msg.extraStems as Record<string, unknown>).orig === true,
              full: (msg.extraStems as Record<string, unknown>).full === true,
              lead: (msg.extraStems as Record<string, unknown>).lead === true,
            }
            : undefined,
          dereverb: msg.dereverb === true,
          dereverbStrength: typeof msg.dereverbStrength === 'number' ? msg.dereverbStrength : undefined,
          dereverbMs: typeof msg.dereverbMs === 'number' ? msg.dereverbMs : undefined,
          dereverbNote: typeof msg.dereverbNote === 'string' && msg.dereverbNote ? msg.dereverbNote : undefined,
          f0Method: typeof msg.f0Method === 'string' ? msg.f0Method : undefined,
          f0ForcedFrames: typeof msg.f0ForcedFrames === 'number' ? msg.f0ForcedFrames : undefined,
          silenceChunk: msg.silenceChunk === true,
          f0OctaveFix: msg.f0OctaveFix === true,
          channels: typeof msg.channels === 'number' ? msg.channels : undefined,
          spliced: msg.spliced && typeof msg.spliced === 'object' ? msg.spliced as ConvertDone['spliced'] : undefined,
          peakFactor: typeof msg.peakFactor === 'number' ? msg.peakFactor : undefined,
          backedUp: msg.backedUp === true,
          restored: msg.restored && typeof msg.restored === 'object' ? msg.restored as ConvertDone['restored'] : undefined,
          peaks: msg.peaks && typeof msg.peaks === 'object' ? msg.peaks as ConvertDone['peaks'] : undefined,
          spec: msg.spec && typeof msg.spec === 'object' ? msg.spec as ConvertDone['spec'] : undefined,
          frames: typeof msg.frames === 'number' ? msg.frames : undefined,
          frameRate: typeof msg.frameRate === 'number' ? msg.frameRate : undefined,
          startSec: typeof msg.startSec === 'number' ? msg.startSec : undefined,
          endSec: typeof msg.endSec === 'number' ? msg.endSec : undefined,
          loudness: msg.loudness && typeof msg.loudness === 'object' ? msg.loudness as LoudnessReport : undefined,
        });
      } else {
        const kind = msg.kind === 'decode' ? 'decode' : msg.kind === 'param' ? 'param' : 'infer';
        const stage = msg.stage === 'separate' || msg.stage === 'convert' || msg.stage === 'mix'
          ? msg.stage : undefined;
        pending.reject(new RvcError(
          kind,
          typeof msg.error === 'string' && msg.error ? msg.error : 'RVC 推理失败',
          stage,
        ));
      }
      return;
    }
    this.pushTail(line);
  }

  private onStderr(chunk: Buffer): void {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (line.trim()) this.pushTail(line.trim());
    }
  }

  private pushTail(line: string): void {
    this.tail.push(line.slice(0, 300));
    if (this.tail.length > TAIL_LINES) this.tail.shift();
    this.opts.log?.debug('rvc worker', { line: line.slice(0, 300) });
  }

  private onExit(child: ChildProcess, detail: string): void {
    if (this.child !== child) return;
    this.child = null;
    const reason = this.st.detail ? `（${this.st.detail}）` : '';
    const err = new RvcError('unavailable', `${detail}${reason}：${this.tail.slice(-3).join(' | ') || '无输出'}`);
    if (this.st.phase === 'starting') {
      this.st = { ...this.st, phase: 'error', detail: err.message };
      const waiter = this.readyWaiters;
      this.readyWaiters = null;
      waiter?.reject(err);
    } else {
      this.st = { ...this.st, phase: 'error', detail: err.message };
    }
    this.failPending(err);
  }

  private failPending(err: RvcError): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
