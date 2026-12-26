/**
 * RVC 变声 World：`kind = world`，只做「音频进、音频出」。
 *
 * 挂载时拉起两样东西：
 * 1. 常驻 Python worker（`src/python/worker.py`，见 engine.ts）——载入模型并预热，之后热态 0.3 秒；
 * 2. 本机 HTTP 接口（server.ts，默认 127.0.0.1:9881）——给其他插件与面板用。
 *
 * 工具 `rvc_sing` 给桌宠 / 对话页点歌：从翻唱库按歌名或随机挑一首，写进本机声卡后回执；
 * 默认清唱，只有用户明确要翻唱 / 带伴奏才用翻唱版。
 */
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import type { Language } from 'cortico/core/language.ts';
import type { BlobInput, Logger, ToolDef, ToolOutcome, World, WorldHost, WorldLamp, WorldWebUiDecl } from 'cortico/core/types.ts';
import { clampVolume, chunkToggles, configGroups, convertDefaults as configConvertDefaults, DEFAULT_PORT, effectiveChunkMode, idleDelayMs, resolveChunkMode, resolveClipMode, RVC_DEFAULTS, RVC_ID, worldLabel, type ConvertDefaults, type RvcChunkMode, type RvcClipMode, type RvcConfigSection, type RvcF0Method, type RvcTier } from './config.ts';
import { DERVERB_FILES, KARAOKE_FILES, MELBAND_FILES, UVR_MODEL_FILE, type PinnedFile } from './catalog.ts';
import { RvcEngine, RvcError, parseRequestToggles, type AutoKeyInfo, type ConvertDone, type MixerSpecDone, type EngineState } from './engine.ts';
import { FileSetJob, hasFile, RvcInstaller } from './install.ts';
import { AUDIO_EXTENSIONS, readConvertJob, startConvertServer, type ConvertDeps, type ConvertJob, type ConvertServerHandle } from './server.ts';
import { RvcVenv } from './venv.ts';
import { RuntimeInstall, installedTiers } from './runtime.ts';
import { FfmpegInstall, type FfmpegState } from './ffmpeg.ts';
import { importVoiceFile, importVoicePair, installVoiceFiles, listVoices, voiceBaseName, deleteVoice as removeVoiceFile } from './voices.ts';
import { createSession, defaultSegments, dirBytes, gcSessions, listSessions, readSession, removeSession, sessionDir, sessionsRoot, writeSession, type RefineSession } from './session.ts';
import { activeFrameMask, analyzePitch, measurablePitchRatio, parseF0Csv } from './pitch.ts';
import {
  cutSegment, ensureSegments, mergeSegments, muteSegment, mutedRanges, readPeaks, redoSegment,
  rerunRange, rerunSession, revertRangesTo, revertSegment, type RangeOptions,
} from './refine.ts';
import { panelText } from './webui/text.ts';
import {
  backfillDurations, defaultLibraryDir, deleteLibraryEntry, libraryStats, readLibrary, resolveLibraryFile,
  safeSongName, saveToLibrary, writeLibrary, type LibraryKind,
} from './library.ts';
import { FfplayPlayer, type SongPlayer } from './player.ts';
import { findSongs, pickSong } from './sing.ts';
import { classifyOverlongHits, defaultBiliClient, isBvid, isBlockingWarning, OVERLONG_SEC, pickCandidates, searchBiliWithFallback, songTitleFromBili, type BiliClient, type BiliPage, type BiliPick, type SearchHit } from './bili.ts';
import { RVC_TOOL_DECLS } from './tools.ts';
import { HOARSE_DEFAULT, backingShift, importHoarseTable, parseHoarseImport, readHoarseTable, tableFromCounts, writeHoarseTable } from './hoarse.ts';
import { MIXER_LAYERS, parseLrc, resolveMixerLayer, singableRange, type MixerLayerId } from './mixer.ts';
import { normalizeOps, parseOpsFile, serializeOpsFile, type EditOp } from './pitch-ops.ts';
import { replaceFileSync } from './fs-retry.ts';
import { prepareVoiceBarFile, type VoiceBarPart } from './voice-bar.ts';
import { clock, parseWav, readWavMono, sliceWav } from './wav.ts';

const WORKER_SCRIPT = fileURLToPath(new URL('./python/worker.py', import.meta.url));
/** 告诉模型「怎么点歌」的环境提示词模板。 */
const ENV_PROMPT_PATH = fileURLToPath(new URL('../prompts/env.md', import.meta.url));

export interface RvcWorldOptions {
  cfg: RvcConfigSection;
  dataDir: string;
  packageDir: string;
  /** `<部署根>/runtimes`；自动找 gpt-sovits 运行时用。 */
  runtimesRoot: () => string;
  /** 翻唱库根目录；默认 `<dataDir>/../../../../extensions/rvc-library`，测试可覆盖。 */
  libraryDir?: string;
  /** 建本机播放器；单测里注入假播放器用，不传就 spawn 外部 ffplay 的真播放器。 */
  createSongPlayer?: (log: Logger) => SongPlayer;
  /** B 站搜索 / 下载；单测里注入替身，不联网。 */
  bili?: BiliClient;
  /** ffmpeg 安装任务；单测里注入本地小包，避免真下 193 MB。 */
  ffmpeg?: FfmpegInstall;
}

/** 面板/接口上次成功用过的推理参数；配置文件在数据目录里，删掉就回到配置默认值。 */
const CONVERT_DEFAULTS_FILE = 'convert-defaults.json';
/** 翻唱页「输出保护 / 高音修复」四个开关上次的选择；属于每次请求的意图，不混进「上次成功值」。 */
const COVER_TOGGLES_FILE = 'cover-toggles.json';
/** 「试听这段」单次最多回 60 秒，避免把整首 WAV 塞进面板 RPC。 */
const PREVIEW_MAX_SEC = 60;
/** 调音台频谱矩阵内存里最多留几层（按分轨路径 + 修改时间 + 大小命中）。 */
const MIXER_SPEC_CACHE_MAX = 6;

/** child 是否严格位于 parent 目录之内（不含 parent 本身）。 */
function isInsideDir(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export interface UninstallTargetOptions {
  dataDir: string;
  packageDir: string;
  /** 用户显式配置、允许删除的外部目录。 */
  explicitDirs?: string[];
}

/**
 * 卸载前护栏：目标必须是绝对路径，且只能是插件数据目录内的子目录或用户显式配置的目录本身；
 * 盘根、当前工作目录、数据目录 / 包目录 / 用户主目录本身及其上级都拒绝删除。
 */
export function assertSafeUninstallTarget(raw: string, opts: UninstallTargetOptions): string {
  const text = String(raw ?? '').trim();
  if (!text || !isAbsolute(text)) {
    throw new RvcError('param', `拒绝卸载：目标不是绝对路径（${text || '空'}）`);
  }
  const target = resolve(text);
  if (target === parse(target).root) {
    throw new RvcError('param', `拒绝卸载：不能删除磁盘根目录（${target}）`);
  }
  const dataDir = resolve(opts.dataDir);
  const explicit = (opts.explicitDirs ?? []).filter((dir) => dir.trim() !== '').map((dir) => resolve(dir));
  if (!isInsideDir(target, dataDir) && !explicit.includes(target)) {
    throw new RvcError('param', `拒绝卸载：目标不在插件数据目录内（${target}）`);
  }
  const packageDir = resolve(opts.packageDir);
  if (target === packageDir || isInsideDir(target, packageDir)) {
    throw new RvcError('param', `拒绝卸载：不能删除插件包目录（${packageDir}）`);
  }
  // 目标等于受保护目录，或是它的上级，都会连带删掉受保护目录。
  for (const guard of [dataDir, packageDir, resolve(process.cwd()), resolve(homedir())]) {
    if (target === guard || isInsideDir(guard, target)) {
      throw new RvcError('param', `拒绝卸载：目标包含受保护目录（${guard}）`);
    }
  }
  return target;
}
// 桌宠翻唱比变声贵得多：15 分钟提示、30 分钟拒绝；清唱不混音，放宽到 30 / 60 分钟。
const COVER_WARN_SEC = 15 * 60;
const COVER_MAX_SEC = 30 * 60;
const CLEAN_WARN_SEC = 30 * 60;
const CLEAN_MAX_SEC = 60 * 60;

/** 自动生成失败发生在哪一步；写进最近一次失败记录，`rvc_status` 与事件都用它。 */
export type AutoSingStage = 'download' | 'separate' | 'convert' | 'mix' | 'play';

export interface AutoSingFailure {
  at: number;
  title: string;
  stage: AutoSingStage;
  /** 原始错误的关键一行，已截断，避免整段 traceback 进事件。 */
  detail: string;
}

/** 给模型看的阶段说明：失败在哪、可能原因、下一步；模型再用用户的语言转述。 */
const AUTO_SING_STAGE: Record<AutoSingStage, { label: string; cause: string; action: string }> = {
  download: {
    label: 'download/search',
    cause: 'I could not find or download it from Bilibili.',
    action: 'Try again later, or pick another result.',
  },
  separate: {
    label: 'vocal separation',
    cause: 'The separation model may be missing, or the audio could not be decoded.',
    action: 'Open the RVC panel Service page and install or repair the vocal-separation model, then try again.',
  },
  convert: {
    label: 'voice conversion',
    cause: 'The RVC engine may have stopped, run out of GPU memory, or timed out.',
    action: 'Open the RVC panel Service page, check the engine and voice files, free GPU memory, then try again.',
  },
  mix: {
    label: 'mixdown',
    cause: 'The finished file was not produced, or ffmpeg failed while mixing.',
    action: 'Check ffmpeg and free disk space on the Service page, then try again.',
  },
  play: {
    label: 'playback',
    cause: 'The local player could not start, or the audio output device is unavailable.',
    action: 'Check the audio output device and that ffplay works, then try again.',
  },
};

/** 错误里最有信息量的一行：worker 的 traceback 取末尾异常，普通错误取整条。 */
function failureDetail(error: unknown, limit = 240): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const line = raw.split(/\r?\n/).map((part) => part.trim()).filter(Boolean).pop() ?? raw;
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
}

/** 工具回执同时给中英两版：英文给模型读，中文可直接转述给用户。 */
function both(en: string, zh: string): string {
  return `${en}\n${zh}`;
}

/** 用时说成人话，不念小数秒；几秒内不报具体数字。 */
function spokenElapsed(seconds: number): { en: string; zh: string } {
  if (!Number.isFinite(seconds) || seconds <= 0) return { en: 'a moment', zh: '一会儿' };
  if (seconds < 10) return { en: 'a few seconds', zh: '几秒钟' };
  if (seconds < 60) return { en: `about ${Math.round(seconds)} seconds`, zh: `大概 ${Math.round(seconds)} 秒` };
  const minutes = Math.max(1, Math.round(seconds / 60));
  return { en: `about ${minutes} minute${minutes === 1 ? '' : 's'}`, zh: `大概 ${minutes} 分钟` };
}

/** 文件时长用来解释限制：整分钟就报分钟，不写成 16:00 这种时间码。 */
function spokenLength(seconds: number): { en: string; zh: string } {
  if (seconds < 60) {
    const value = Math.max(1, Math.round(seconds));
    return { en: `${value} second${value === 1 ? '' : 's'}`, zh: `${value} 秒` };
  }
  const minutes = Math.round(seconds / 60);
  return { en: `${minutes} minute${minutes === 1 ? '' : 's'}`, zh: `${minutes} 分钟` };
}

/** 「用的是 X 的音色」；没指定音色时说默认音色。 */
function voicePhrase(voice: string): { en: string; zh: string } {
  return voice
    ? { en: `the ${voice} voice`, zh: `「${voice}」的音色` }
    : { en: 'your default voice', zh: '默认音色' };
}

/** 只有变调不是 0 时才顺带提一句，0 就不提。 */
function pitchPhrase(pitch: number): { en: string; zh: string } {
  if (!pitch) return { en: '', zh: '' };
  const value = Math.abs(pitch);
  const unitEn = `semitone${value === 1 ? '' : 's'}`;
  return pitch > 0
    ? { en: `I raised the pitch by ${value} ${unitEn}.`, zh: `变调升高了 ${value} 个半音。` }
    : { en: `I lowered the pitch by ${value} ${unitEn}.`, zh: `变调降低了 ${value} 个半音。` };
}

/** 候选上的风险标签翻成一句人话，别原样念 partial / multi-part:2。 */
function warningText(warning: string): string {
  if (warning === 'partial') return 'the title only contains the song name, so it may not be the same song';
  if (warning === 'bad-title') return 'the title looks like clickbait or low quality';
  if (warning === 'clickbait') return 'the title is clickbait';
  if (warning === 'short') return 'it is under a minute';
  if (warning === 'overlong') return 'it is longer than the limit';
  if (warning === 'missing-qualifier') return 'it is missing part of the version the person asked for';
  if (warning.startsWith('multi-part:')) {
    const parts = warning.slice('multi-part:'.length);
    return `it is a multi-part collection with ${parts} parts`;
  }
  if (warning === 'weak-score') return 'it is only a weak match';
  if (warning === 'artist-conflict') return 'the top results are by different artists';
  if (warning === 'rendition-conflict') return 'the top results are different renditions';
  if (warning.startsWith('rendition-')) return `it is a ${warning.slice('rendition-'.length)} rendition`;
  if (warning === 'rendition') return 'it is a different rendition';
  return warning;
}

/** 硬性拦截原因的中文口语版：模型可直接转告用户，不必自己翻。 */
function warningZh(warning: string): string {
  if (warning === 'partial') return '标题只是包含歌名，可能不是同一首歌';
  if (warning === 'bad-title') return '标题看着像伴奏、教程、片段或合集，不是原曲';
  if (warning === 'clickbait') return '标题像标题党';
  if (warning === 'short') return '视频不到一分钟，像片段';
  if (warning === 'overlong') return '视频超过 15 分钟，太长啦';
  if (warning === 'missing-qualifier') return '少了你要的歌手或版本';
  return warningText(warning);
}

/** 0..1 参数收进合法范围；缺失或非法时用配置里的默认值。 */
function clamp01(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(1, Math.max(0, number)) : fallback;
}

/** 变调收进 -24..24 的整数；缺失或非法时用 0。 */
function clampPitch(value: unknown, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(24, Math.max(-24, Math.round(number))) : fallback;
}

/** worker 已用 `stage` 标注的优先；没有标注时按错误文本兜底。 */
function classifyAutoSingError(error: unknown): AutoSingStage {
  if (error instanceof RvcError && error.stage) return error.stage;
  const text = failureDetail(error, 600);
  if (/分离|separat|uvr|解码|decode|读不到/i.test(text)) return 'separate';
  if (/混音|mix|写出|写入|输出|成品/i.test(text)) return 'mix';
  return 'convert';
}

function storedConvertDefaults(dataDir: string): ConvertDefaults | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, CONVERT_DEFAULTS_FILE), 'utf8')) as Record<string, unknown>;
    const indexRate = Number(raw.indexRate);
    const protect = Number(raw.protect);
    if (!Number.isFinite(indexRate) || !Number.isFinite(protect)) return null;
    return configConvertDefaults({ pitch: Number(raw.pitch), indexRate, protect });
  } catch {
    return null;
  }
}

/** 音高控件的自动/手动模式；不是布尔值，单独解析。 */
export type CoverPitchMode = 'auto' | 'manual';

/** 翻唱页的请求级选择；只保存用户在面板上的选择，不代表上次翻唱实际用了什么。 */
export interface CoverToggles {
  breathGuard: boolean;
  highGuard: boolean;
  highRescue: boolean;
  f0OctaveFix: boolean;
  splitLead: boolean;
  dereverb: boolean;
  pitchMode: CoverPitchMode;
  keepSource: boolean;
  saveToLibrary: boolean;
}

const COVER_BOOLEAN_KEYS = [
  'breathGuard', 'highGuard', 'highRescue', 'f0OctaveFix',
  'splitLead', 'dereverb', 'keepSource', 'saveToLibrary',
] as const;

/** 布尔项只收布尔值；音高模式只收 auto/manual。缺失、坏文件或非法值都当作没存过，由调用方回落配置值。 */
export function parseCoverToggles(raw: unknown): Partial<CoverToggles> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Partial<CoverToggles> = {};
  for (const key of COVER_BOOLEAN_KEYS) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  const pitchMode = (raw as Record<string, unknown>).pitchMode;
  if (pitchMode === 'auto' || pitchMode === 'manual') out.pitchMode = pitchMode;
  return out;
}

function storedCoverToggles(dataDir: string): Partial<CoverToggles> {
  try {
    return parseCoverToggles(JSON.parse(readFileSync(join(dataDir, COVER_TOGGLES_FILE), 'utf8')));
  } catch {
    return {};
  }
}

/** 在 `<runtimesRoot>/gpt-sovits/<版本>/<档>/runtime/python.exe` 里挑一个可用运行时。
 *  `auto`/`cuda` 优先 CUDA 档（auto 没有 CUDA 运行时则回退 CPU），`cpu` 只用 CPU 档。 */
export function findRuntimeDir(
  runtimesRoot: string,
  preferred: RvcTier = 'auto',
): { dir: string; tier: 'cuda' | 'cpu' } {
  const root = join(runtimesRoot, 'gpt-sovits');
  const fallback: { dir: string; tier: 'cuda' | 'cpu' } = { dir: '', tier: preferred === 'cpu' ? 'cpu' : 'cuda' };
  if (!existsSync(root)) return fallback;
  let versions: string[] = [];
  try { versions = readdirSync(root); } catch { return fallback; }
  const order: Array<'cuda' | 'cpu'> = preferred === 'cpu' ? ['cpu'] : ['cuda', 'cpu'];
  const ranked = versions.map((version) => {
    let time = 0;
    for (const tier of order) {
      try { time = Math.max(time, statSync(join(root, version, tier, 'cortico-runtime.json')).mtimeMs); } catch {
        try { time = Math.max(time, statSync(join(root, version, tier)).mtimeMs); } catch { /* 未装这一档 */ }
      }
    }
    return { version, time };
  }).sort((a, b) => b.time - a.time);
  for (const { version } of ranked) {
    for (const tier of order) {
      const dir = join(root, version, tier);
      if (existsSync(join(dir, 'runtime', 'python.exe'))) return { dir, tier };
    }
  }
  return fallback;
}

/** 配置里写的音色；文件不在了（删了/改名）就回落到目录里第一个可用音色。 */
export function resolveVoice(voicesDir: string, configured: string): string {
  const wanted = configured.trim();
  if (wanted && existsSync(join(voicesDir, `${wanted}.pth`))) return wanted;
  return firstVoice(voicesDir);
}

/** 音色目录里第一个 `.pth`（去掉扩展名）；没有返回空。 */
export function firstVoice(voicesDir: string): string {
  try {
    const names = readdirSync(voicesDir)
      .filter((n) => n.toLowerCase().endsWith('.pth'))
      .sort();
    return names.length ? names[0]!.slice(0, -4) : '';
  } catch {
    return '';
  }
}

/** 人声分离模型装没装：没装就把 `separator=uvr5` 与「翻唱」标成不可用。 */
export function hasUvr5(uvrDir: string): boolean {
  if (!uvrDir) return false;
  try {
    return statSync(join(uvrDir, UVR_MODEL_FILE)).size > 0;
  } catch {
    return false;
  }
}

/** 推理失败是不是内存不足（worker 堆膨胀 / 系统提交内存吃紧）。 */
export function isMemoryError(message: string): boolean {
  return /(_ArrayMemoryError|MemoryError|Unable to allocate|out of memory)/i.test(message);
}

/** 另存时交给浏览器的 MIME：按扩展名映射，未知按二进制。 */
const AUDIO_MIME: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
};

/**
 * 有没有 NVIDIA 显卡：`auto` 档要先知道装哪一档共享运行时（显卡档 4 GB，CPU 档 1 GB）。
 * 查不到就按 CPU 处理——反正装错了也只是慢，不会跑不起来。
 */
export function hasNvidia(): boolean {
  if (process.platform !== 'win32') return false;
  try {
    execFileSync('nvidia-smi', ['-L'], { stdio: 'ignore', timeout: 4000 });
    return true;
  } catch {
    return false;
  }
}

export class RvcWorld implements World {
  readonly id = RVC_ID;
  private readonly opts: RvcWorldOptions;
  private log: Logger | null = null;
  private engine: RvcEngine | null = null;
  private installer: RvcInstaller | null = null;
  private venv: RvcVenv | null = null;
  private server: ConvertServerHandle | null = null;
  private starting: Promise<void> | null = null;
  private stopped = true;
  /** 用户在面板上手动停了引擎：自动重拉（装完依赖、切档后）都要让位给这个意图。 */
  private engineHeld = false;
  /** 引擎是「闲置回收」停的（不是用户手动停）：下一条请求要能自动拉回来。 */
  private idleStopped = false;
  private idleTimer: NodeJS.Timeout | undefined;
  /** 调音台打开期间的保活租约（毫秒时间戳）；到期或收到关闭通知后恢复 idleMinutes 回收。 */
  private mixerLeaseUntil = 0;
  /** 正在执行 stop() 的那一小段：请求要等它结束再决定是否拉回。 */
  private idleSleep: Promise<void> | undefined;
  private launchDetail = '';
  private codeDir = '';
  private assetsDir = '';
  private voicesDir = '';
  private uvrDir = '';
  /** 高质量分离权重（Mel-Band RoFormer）下载任务；默认档不需要它。 */
  private melbandJob: FileSetJob | null = null;
  /** 拆主唱权重（BS-RoFormer karaoke）下载任务；开关关闭时不需要它。 */
  private karaokeJob: FileSetJob | null = null;
  /** 去混响权重（BS-RoFormer dereverb）下载任务；开关关闭时不需要它。 */
  private dereverbJob: FileSetJob | null = null;
  private pythonPath = '';
  private runtimeDir = '';
  /** 共享运行时（gpt-sovits 的运行时包）——没有就自己下一份，三个插件共用。 */
  private runtime: RuntimeInstall | null = null;
  /** ffmpeg 三件套：播放与解码共用，可随一键安装一起装。 */
  private ffmpeg: FfmpegInstall | null = null;
  private runtimesRoot = '';
  /** 实际用的运行时档（`''` 表示自备运行时，判断不了）。 */
  private runtimeTier: 'cuda' | 'cpu' | '' = '';
  /** 最近一次面板转换的结果，面板渲染用。 */
  private lastConvert: { at: number; ms: number; bytes: number; savedPath: string | null; voice: string; format: string } | null = null;
  /** 最近一次「翻唱」（整首歌）的结果，面板渲染用。 */
  private lastCover: {
    at: number; ms: number; bytes: number; savedPath: string | null; voice: string; format: string;
    stages?: { separate?: number; convert?: number; mix?: number }; peakScale?: number;
    /** 本次混音用的防削波方式与峰值限幅最大衰减（dB）。 */
    clipMode?: RvcClipMode;
    limitDb?: number;
    /** 这次翻唱留下的会话 id；没留分轨时为空。 */
    sessionId?: string;
    /** 实际用的分离档；`separatorNote` 是回退默认档的原因。 */
    separator?: 'mel_band' | 'mdx';
    separatorNote?: string;
    /** 分离后人声的活跃占比（体检提示，不拦截）。 */
    activeRatio?: number;
    /** 这次是否实际拆了主唱，以及 back 回混比例 / 能量比 / rescue 时长。 */
    splitLead?: boolean;
    backGain?: number;
    leadBackRatioDb?: number;
    leadRescueSec?: number;
    splitNote?: string;
    /** 这次是否实际做了去混响，以及强度 / 耗时 / 跳过原因。 */
    dereverb?: boolean;
    dereverbStrength?: number;
    dereverbMs?: number;
    dereverbNote?: string;
    /** 实际使用的变调（自动定调打开时是选出来的半音数）。 */
    pitch?: number;
    /** 伴奏检测：输入是否没有伴奏，以及分离后两条轨的 RMS 电平（dBFS）。 */
    noAccompaniment?: boolean;
    instRmsDb?: number;
    vocalRmsDb?: number;
    /** 自动定调结果：选了什么调、移了几个半音、伴奏怎么跟、依据的沙哑度。 */
    autoKey?: AutoKeyInfo;
    /** 勾了「完成后保存到翻唱库」并成功时的结果。 */
    library?: { id: string; title: string; kind: LibraryKind; file: string; duplicate: boolean };
    /** 勾了入库但失败的原因。 */
    libraryError?: string;
  } | null = null;
  /** 最近一次「重新混音」的结果，面板渲染用。 */
  private lastMix: { at: number; ms: number; bytes: number; savedPath: string | null; format: string; peakScale?: number; clipMode?: RvcClipMode; limitDb?: number } | null = null;
  /** 最近一次「重跑选段」的结果，面板渲染用。 */
  private lastRange: { at: number; ms: number; bytes: number; savedPath: string | null; format: string; start: number; end: number; pitch: number; forcedFrames?: number } | null = null;
  /** 最近一次「母带」的结果，面板渲染用。 */
  private lastMaster: {
    at: number; ms: number; bytes: number; savedPath: string | null; format: string;
    targetLufs: number; ceilingDb: number;
    inputLufs: number; inputTruePeakDb: number; outputLufs: number; outputTruePeakDb: number;
    gainDb: number; limitedDb: number;
  } | null = null;
  /** 当前打开/最近创建的分轨会话；清理与删除时据此保护。 */
  private activeSession: string | null = null;
  /** 调音台频谱矩阵缓存（LRU，最多 MIXER_SPEC_CACHE_MAX 层）；键含分轨路径、修改时间与大小。 */
  private readonly mixerSpecCache = new Map<string, Omit<MixerSpecDone, 'ms'>>();
  /** 最近一次调音台「她的声音」试听临时文件；下次渲染时清理，避免 tmp 堆积。 */
  private lastMixerPhraseFile: string | null = null;
  /** 翻唱库根目录（独立于会话，不随升级丢失）。 */
  private readonly libraryDir: string;
  /** 本机播放器：`rvc_sing` 把库里的歌写进它；原生模块用到才加载。 */
  private songPlayer: SongPlayer | null = null;
  /** B 站搜索 / 下载（默认走真实接口，单测注入替身）。 */
  private readonly bili: BiliClient;
  /** 点歌代次：再次点歌会自增，旧任务完成后不再抢播放条。 */
  private singGeneration = 0;
  /** 上一次 B 站搜索的候选；第二次带 bvid 调用时用来拦住 partial/教程/切片等硬风险。 */
  private lastBiliCandidates: SearchHit[] = [];
  /** 自动一键翻唱是否在跑：再次点歌时据此停引擎、让旧任务尽快结束。 */
  private autoSingBusy = false;
  /** 正在后台准备的歌名；`rvc_status` 和提示词用。 */
  private autoSingQuery = '';
  /** 最近一次自动生成失败；成功播放或用户主动停止后清掉。 */
  private lastAutoSingFailure: AutoSingFailure | null = null;
  /** 当前播放；`rvc_status`、`rvc.playback` 和环境提示词都用它。 */
  private playback: {
    id: number;
    title: string;
    /** `preview` 表示试听 B 站原声（没分离、没变声）。 */
    kind: LibraryKind | 'preview';
    durationSec: number;
    startedAt: number;
  } | null = null;
  /** 面板候选试听下载下来的临时文件；换一首 / 卸载时删掉，别堆在 tmp 里。 */
  private readonly biliPreviewFiles = new Set<string>();
  /** 播放代次：stop / 新歌会自增，旧的 onEnded 回调不再改状态。 */
  private playbackId = 0;
  /** 当前播放音量 0..100；配置默认值，桌宠/面板调了立即生效。 */
  private volume = 100;
  /** 上次成功用过的推理参数；内存缓存，首次需要时从数据目录读。 */
  private rememberedDefaults: ConvertDefaults | null = null;
  /** 翻唱页四个开关上次的选择；内存缓存，首次需要时从数据目录读。 */
  private rememberedCoverToggles: Partial<CoverToggles> | null = null;
  /** 宿主事件：播完 / 开始播放时告诉模型，不靠猜。 */
  private host: WorldHost | null = null;

  constructor(opts: RvcWorldOptions) {
    this.opts = opts;
    this.libraryDir = opts.libraryDir ?? defaultLibraryDir(opts.dataDir);
    this.bili = opts.bili ?? defaultBiliClient;
    this.volume = clampVolume(opts.cfg.volume);
  }

  envPromptVars(): Record<string, string> | null {
    const st = this.engine?.state();
    const state = st?.phase === 'ready'
      ? '就绪'
      : st?.phase === 'starting'
        ? '正在启动'
        : st?.phase === 'error'
          ? `出错：${st.detail || this.launchDetail || '未知原因'}`
          : '未启动';
    let library = '0 首';
    try {
      const entries = readLibrary(this.libraryDir).entries;
      if (entries.length) {
        const clean = entries.filter((entry) => entry.kind === 'clean').length;
        library = `${entries.length} 首（清唱 ${clean} / 翻唱 ${entries.length - clean}）`;
      }
    } catch { /* 库读不出来时按空库说 */ }
    const defaultKind = this.singKind() === 'cover' ? '翻唱（带伴奏）' : '清唱（只留人声）';
    const mouth = this.opts.cfg.mouthAnimation === false
      ? '已关闭：不要为了嘴型调用 pet_say，正常说话即可。'
      : '已开启：开唱后用 pet_say 短哼一句（如「♪～」）让嘴型动起来；不要挂长气泡，唱完或切歌后让气泡自然结束。';
    return {
      'rvc.state': state,
      'rvc.library': library,
      'rvc.defaultKind': defaultKind,
      'rvc.libraryOnly': this.libraryOnly()
        ? '仅翻唱库（库里没有就如实说明，不要许诺去学一首）'
        : '翻唱库优先，库里没有可以去找原版现做',
      'rvc.mouth': mouth,
      'rvc.playback': this.playbackStatus(),
      'rvc.volume': `${this.volume}%`,
    };
  }

  tools(): ToolDef[] {
    const [sing, find, status, stop, start, convert, volume] = RVC_TOOL_DECLS;
    return [
      { ...sing!, handler: (args) => this.rvcSing(args) },
      { ...find!, handler: async (args) => this.findLibrarySongs(args) },
      { ...status!, handler: async () => this.playbackState() },
      { ...stop!, handler: () => this.stopSinging() },
      { ...start!, handler: () => this.startEngineForTool() },
      { ...convert!, handler: (args) => this.convertFileTool(args) },
      { ...volume!, handler: async (args) => this.setVolumeTool(args) },
    ];
  }

  webUi(language: Language = 'zh'): WorldWebUiDecl {
    const st = this.engine?.state();
    const t = panelText(language);
    const lamp: WorldLamp = {
      label: 'RVC',
      state: st?.phase === 'ready' ? 'online' : st?.phase === 'starting' ? 'loading' : st?.phase === 'error' ? 'error' : 'offline',
      hint: this.launchDetail || st?.detail || undefined,
    };
    return {
      label: worldLabel(language),
      lamps: [lamp],
      panels: [
        { id: 'service', title: t.serviceTitle, description: t.serviceHint, getMethods: ['state'] },
        { id: 'convert', title: t.convertTitle, description: t.convertHint, getMethods: ['state'] },
        { id: 'cover', title: t.coverTitle, description: t.coverHint, getMethods: ['state', 'refineState', 'libraryState'] },
        { id: 'voices', title: t.voicesTitle, description: t.voicesHint, getMethods: ['state', 'voices'] },
      ],
      invoke: async (panel, method, args) => this.invoke(panel, method, args),
      // 给模型的点歌写法：按歌名或随机、默认类型读配置、再点先停上一首。
      promptDocs: [{
        key: `worlds.${RVC_ID}.envPrompt`,
        title: `${worldLabel(language)} · 环境提示词`,
        description: '桌宠点歌：rvc_sing 按歌名从翻唱库取歌，省略 song 随机；不传 kind 时用配置里的默认类型，明确要另一种才传 kind；被硬性拦截的候选先说原因，用户明确确认后传 confirm=true 仍可翻唱；拿不准版本时传 preview=true 先下载 B 站原声试听（任何候选都可试听）；发 QQ 语音时传 forQq 并把附件句柄交给 qq_send voiceFile。',
        path: ENV_PROMPT_PATH,
        role: 'envPrompt',
        vars: [
          { name: 'rvc.state', description: 'RVC 引擎此刻的状态（就绪 / 启动中 / 出错 / 未启动）。' },
          { name: 'rvc.library', description: '翻唱库里保存的歌曲数量与清唱 / 翻唱分布。' },
          { name: 'rvc.defaultKind', description: '配置里的桌宠点歌默认类型（清唱 / 翻唱）。' },
          { name: 'rvc.mouth', description: '唱歌时是否用 pet_say 带动嘴型（读配置里的「唱歌时让嘴型动起来」）。' },
          { name: 'rvc.playback', description: '当前播放状态：正在播 / 正在后台准备 / 最近一次自动生成失败在哪一步 / 没在播。' },
          { name: 'rvc.volume', description: '当前播放音量（0–100%）；rvc_volume 改的就是它。' },
        ],
      }],
      // 配置组交给框架自带的配置视图，不各占一个面板。
      config: configGroups(language),
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.log = host.log;
    this.stopped = false;
    this.setup();
    this.songPlayer = this.opts.createSongPlayer
      ? this.opts.createSongPlayer(host.log)
      : new FfplayPlayer(host.log, { ffmpegDirs: this.ffmpegDirs() });
    this.songPlayer.setVolume(this.volume);
    // 「随软件自动启动」只决定启动时是否预热；桌宠 / 面板 / 9881 的按需请求仍会拉起。
    // 只有用户在服务页点「停止引擎」才记成 engineHeld，之后不自动覆盖这个意图。
    this.engineHeld = false;
    this.launchDetail = '';
    // 启动时顺手清一次旧会话：只动 sessions，失败不影响启动。
    try { this.gcSessions(); } catch { /* 清理失败留到下次 */ }
    // 就绪可能要十几秒；先让 World 挂上，接口立刻能答 `ready=false`。
    if (this.opts.cfg.autoStart !== false) this.bootEngine();
    // 已有的派生 venv 不必等用户点安装：后台探一次，面板直接显示就绪。
    void this.venv?.check();
    void this.refreshFfmpeg(true);
    if (this.opts.cfg.httpApi) void this.startHttp();
  }

  /** 按当前配置解析路径并（重）建 installer / venv / engine；改推理档后重启引擎会再走一遍。 */
  private setup(): void {
    const paths = this.paths();
    this.codeDir = paths.codeDir;
    this.assetsDir = paths.assetsDir;
    this.voicesDir = paths.voicesDir;
    this.uvrDir = paths.uvrDir;
    this.pythonPath = paths.pythonPath;
    this.runtimeDir = paths.runtimeDir;
    this.runtimeTier = paths.runtimeTier;
    this.runtimesRoot = paths.runtimesRoot;
    this.runtime = new RuntimeInstall({ root: paths.runtimesRoot, tier: this.wantedTier(), log: this.log ?? undefined });
    const ffmpeg = this.opts.ffmpeg ?? new FfmpegInstall({
      root: paths.runtimesRoot,
      sharedDirs: () => (paths.runtimeDir ? [join(paths.runtimeDir, 'runtime')] : []),
      log: this.log ?? undefined,
    });
    this.ffmpeg = ffmpeg;
    this.installer = new RvcInstaller(paths.assetsDir, paths.voicesDir, paths.uvrDir);
    this.melbandJob = new FileSetJob(paths.uvrDir, MELBAND_FILES);
    this.karaokeJob = new FileSetJob(paths.uvrDir, KARAOKE_FILES);
    this.dereverbJob = new FileSetJob(paths.uvrDir, DERVERB_FILES);
    this.venv = new RvcVenv({
      pythonPath: paths.pythonPath,
      basePython: paths.runtimeDir ? join(paths.runtimeDir, 'runtime', 'python.exe') : '',
      gpu: paths.runtimeTier === 'cuda',
      log: this.log ?? undefined,
    });
    this.engine = new RvcEngine({
      pythonPath: paths.pythonPath,
      codeDir: paths.codeDir,
      voicesDir: paths.voicesDir,
      assetsDir: paths.assetsDir,
      uvrModel: join(paths.uvrDir, UVR_MODEL_FILE),
      scriptPath: WORKER_SCRIPT,
      voice: resolveVoice(paths.voicesDir, this.opts.cfg.voice),
      runtimeDir: paths.runtimeDir || undefined,
      ffmpegDir: ffmpeg.dir(),
      silenceGate: this.opts.cfg.silenceGate !== false,
      breathGuard: this.opts.cfg.breathGuard !== false,
      highGuard: this.opts.cfg.highGuard !== false,
      highRescue: this.opts.cfg.highRescue !== false,
      silenceChunk: chunkToggles(effectiveChunkMode(this.opts.cfg)).silenceChunk,
      f0OctaveFix: this.opts.cfg.f0OctaveFix === true,
      f0Method: this.opts.cfg.f0Method,
      log: this.log ?? undefined,
    });
  }

  /** 播放器/状态行按同一顺序找 ffmpeg：自装目录 → 共享运行时 runtime → 系统 PATH。 */
  private ffmpegDirs(): string[] {
    return this.ffmpeg?.candidates().map((candidate) => candidate.dir)
      ?? (this.runtimeDir ? [join(this.runtimeDir, 'runtime')] : []);
  }

  private async refreshFfmpeg(force = false): Promise<void> {
    await this.ffmpeg?.refresh(force);
  }

  /**
   * 每次下发请求时现读配置里这七个开关。启动时的 engine 选项只作为请求没带时的兜底，
   * 这样设置页改完、下一次转换/翻唱就生效，不必重启引擎。
   */
  private requestToggles(): {
    silenceGate: boolean; breathGuard: boolean; highGuard: boolean; highRescue: boolean;
    silenceChunk: boolean; f0OctaveFix: boolean; f0Method: RvcF0Method;
  } {
    const cfg = this.opts.cfg;
    return {
      silenceGate: cfg.silenceGate !== false,
      breathGuard: cfg.breathGuard !== false,
      highGuard: cfg.highGuard !== false,
      highRescue: cfg.highRescue !== false,
      silenceChunk: chunkToggles(effectiveChunkMode(cfg)).silenceChunk,
      f0OctaveFix: cfg.f0OctaveFix === true,
      f0Method: cfg.f0Method === 'sw2' ? 'sw2' : 'rmvpe',
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.singGeneration += 1;
    this.autoSingBusy = false;
    this.autoSingQuery = '';
    this.playback = null;
    this.playbackId += 1;
    this.mixerLeaseUntil = 0;
    this.cancelIdle();
    if (this.lastMixerPhraseFile) {
      rmSync(this.lastMixerPhraseFile, { force: true });
      this.lastMixerPhraseFile = null;
    }
    this.songPlayer?.close();
    this.songPlayer = null;
    this.dropBiliPreviewFiles();
    this.ffmpeg?.cancel();
    this.installer?.cancel();
    this.venv?.cancel();
    const server = this.server;
    this.server = null;
    await server?.close();
    await this.engine?.stop();
    this.engine = null;
    await this.starting?.catch(() => undefined);
    this.starting = null;
    this.host = null;
  }

  /** 拉起/重拉引擎；失败原因进 `launchDetail`，面板与接口据此解释。`auto=false` 用于「重启引擎」这类明确动作。 */
  private bootEngine(auto = true): void {
    const engine = this.engine;
    if (!engine) return;
    if (auto && this.engineHeld) return;
    this.starting = engine.start()
      .then(() => {
        this.launchDetail = '';
        this.idleStopped = false;
        this.armIdle();
      })
      .catch((err: unknown) => {
        this.launchDetail = err instanceof Error ? err.message : String(err);
        this.log?.warn('RVC 引擎启动失败', { err: this.launchDetail });
      });
    void this.starting;
  }

  /** 闲置回收：到点停掉引擎子进程。手动停过（`engineHeld`）或 World 已卸载时不排期。 */
  private armIdle(): void {
    this.cancelIdle();
    const delayMs = idleDelayMs(this.opts.cfg.idleMinutes);
    if (!delayMs || this.stopped || this.engineHeld) return;
    const engine = this.engine;
    if (!engine?.ready()) return;
    if (this.job?.phase === 'working') return;
    if (engine.queue() > 0) return;
    const now = Date.now();
    if (this.mixerLeaseUntil > now) {
      // 调音台打开期间保活：只在租约到期时再检查一次（心跳会不断续租；页面被杀则租约到期后恢复回收）。
      this.idleTimer = setTimeout(() => {
        this.idleTimer = undefined;
        this.armIdle();
      }, Math.max(1000, this.mixerLeaseUntil - now));
      this.idleTimer.unref?.();
      return;
    }
    this.idleTimer = setTimeout(() => { void this.sleepIdle(); }, delayMs);
    this.idleTimer.unref?.();
  }

  private cancelIdle(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  /** 定时器到点：再确认一次没有活，才真正停引擎；停完不设 `engineHeld`，下一条请求可以自动拉回。 */
  private async sleepIdle(): Promise<void> {
    this.idleTimer = undefined;
    if (this.stopped || this.engineHeld) return;
    const engine = this.engine;
    if (!engine?.ready() || engine.queue() > 0 || this.job?.phase === 'working' || this.mixerLeaseUntil > Date.now()) {
      this.armIdle();
      return;
    }
    const done = (async (): Promise<void> => {
      await engine.stop();
      this.idleStopped = true;
      this.launchDetail = '引擎已闲置停止，下一条请求会自动启动';
      this.log?.info('RVC 引擎闲置回收', { idleMinutes: this.opts.cfg.idleMinutes });
    })();
    this.idleSleep = done;
    try {
      await done;
    } finally {
      this.idleSleep = undefined;
    }
  }

  /**
   * 按需拉回：闲置回收、内存不足停掉、或启动时没预热（`autoStart=false`）都能拉起。
   * 手动停止（`engineHeld`）和上次启动失败（phase=error）保持原样，不在这里偷偷重试——
   * 前者是用户意图，后者会把真正的错误原因留给调用方。
   */
  async ensureReady(timeoutMs = 0): Promise<void> {
    if (this.stopped || this.engineHeld) return;
    const engine = this.engine;
    if (!engine || engine.ready()) return;
    // 正在执行闲置回收：等 stop() 结束（期间请求排队，不吃 409）。
    if (this.idleSleep) await this.idleSleep.catch(() => undefined);
    // 已经在启动中（自动启动或别的请求触发）：一起等，避免并发请求被 409 打回。
    if (this.starting) await this.waitStarting(timeoutMs);
    if (engine.ready()) return;
    if (engine.state().phase !== 'stopped') return;
    this.idleStopped = false;
    this.bootEngine(false);
    await this.waitStarting(timeoutMs);
  }

  /** 等引擎启动完成；`timeoutMs>0` 时超时返回错误，后台启动本身继续（下次请求可能已就绪）。 */
  private async waitStarting(timeoutMs: number): Promise<void> {
    const starting = this.starting;
    if (!starting) return;
    if (timeoutMs <= 0) {
      await starting.catch(() => undefined);
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        starting.catch(() => undefined),
        new Promise<void>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`引擎启动超过 ${Math.round(timeoutMs / 1000)} 秒`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * 桌宠/接口这类调用前的「先拉起再执行」：返回可用性 + 直接可读的原因。
   * 引擎已就绪立刻返回；停止/闲置/未预热则启动并最多等 `timeoutMs`；手动停与启动失败不重试。
   */
  async ensureReadyForTool(timeoutMs = 90_000): Promise<{ ok: boolean; reason?: string }> {
    if (this.stopped) return { ok: false, reason: 'the RVC world is stopped' };
    if (this.engineHeld) return { ok: false, reason: 'the engine was stopped manually; start it on the Service page first' };
    const engine = this.engine;
    if (!engine) return { ok: false, reason: 'the RVC engine is not initialized' };
    if (engine.ready()) return { ok: true };
    let timeout = '';
    try {
      await this.ensureReady(timeoutMs);
    } catch (err) {
      timeout = err instanceof Error ? err.message : String(err);
    }
    if (engine.ready()) return { ok: true };
    const detail = engine.state().detail || this.launchDetail || timeout;
    return { ok: false, reason: detail || '引擎没有就绪' };
  }

  /** 面板/接口共用：此刻引擎状态。 */
  health(): { ready: boolean; device: string | null; model: string | null } {
    const st = this.engine?.state();
    return { ready: !!this.engine?.ready(), device: st?.device ?? null, model: st?.model ?? null };
  }

  private paths(): { codeDir: string; pythonPath: string; runtimeDir: string; runtimeTier: 'cuda' | 'cpu' | ''; voicesDir: string; assetsDir: string; uvrDir: string; runtimesRoot: string } {
    const dataDir = this.opts.dataDir;
    const runtimesRoot = this.opts.runtimesRoot();
    // 自备运行时判断不了档位；托管运行时按配置的推理档挑（auto 优先 CUDA）。
    const own = this.opts.cfg.runtimeDir.trim();
    const picked = own
      ? { dir: own, tier: '' as const }
      : findRuntimeDir(runtimesRoot, this.opts.cfg.tier);
    return {
      runtimesRoot,
      // 代码随包走（vendor/rvc，只读）；权重与音色在数据目录。
      codeDir: this.opts.cfg.codeDir.trim() || join(this.opts.packageDir, 'vendor', 'rvc'),
      assetsDir: this.opts.cfg.assetsDir.trim() || join(dataDir, 'assets'),
      pythonPath: this.opts.cfg.pythonPath.trim() || join(dataDir, 'venv', 'Scripts', 'python.exe'),
      runtimeDir: picked.dir,
      runtimeTier: picked.tier,
      voicesDir: this.opts.cfg.voicesDir.trim() || join(dataDir, 'voices'),
      // 分离模型不放 assets：那是 RVC 自己的权重目录，分离是另一个模型。
      uvrDir: join(dataDir, 'uvr5'),
    };
  }

  /** 要装哪一档运行时：显式选 CPU 就 CPU；auto / cuda 看有没有 NVIDIA（没显卡就装 CPU 档）。 */
  private wantedTier(): 'cuda' | 'cpu' {
    if (this.opts.cfg.tier === 'cpu') return 'cpu';
    return hasNvidia() ? 'cuda' : 'cpu';
  }

  private async startHttp(): Promise<void> {
    const deps: ConvertDeps = {
      ready: () => !!this.engine?.ready(),
      ensureReady: () => this.ensureReady(),
      stateText: () => this.engine?.state().detail ?? (this.launchDetail || 'RVC 引擎启动中'),
      health: () => this.health(),
      uvr5: () => hasUvr5(this.uvrDir),
      convert: (job) => this.convert(job),
      log: this.log ?? silentLogger,
    };
    try {
      const handle = await startConvertServer({
        port: this.opts.cfg.httpPort || DEFAULT_PORT,
        token: this.opts.cfg.httpToken,
        deps,
        // 每次请求现取：面板上跑过一次后，接口的默认值也跟着变。
        defaults: () => this.convertDefaults(),
      });
      if (this.stopped) { await handle.close(); return; }
      this.server = handle;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.log?.warn('RVC 接口没能监听', { port: this.opts.cfg.httpPort, err: why });
      this.launchDetail = `接口监听失败（${this.opts.cfg.httpPort}）：${why}`;
    }
  }

  /** 实际生效的推理默认值：上次成功用过的优先，其次配置里的出厂值。 */
  private convertDefaults(): ConvertDefaults {
    if (!this.rememberedDefaults) {
      this.rememberedDefaults = storedConvertDefaults(this.opts.dataDir) ?? configConvertDefaults(this.opts.cfg);
    }
    return this.rememberedDefaults;
  }

  /** 记下这次实际用的参数，作为下次的默认值；写盘失败不影响本次转换。 */
  private rememberConvertDefaults(job: ConvertJob): void {
    const last = this.convertDefaults();
    this.rememberedDefaults = { pitch: job.pitch, indexRate: job.indexRate, protect: job.protect };
    if (job.pitch === last.pitch && job.indexRate === last.indexRate && job.protect === last.protect) return;
    try {
      mkdirSync(this.opts.dataDir, { recursive: true });
      writeFileSync(
        join(this.opts.dataDir, CONVERT_DEFAULTS_FILE),
        `${JSON.stringify(this.rememberedDefaults)}\n`,
        'utf8',
      );
    } catch (err) {
      this.log?.warn('推理默认值没能写入数据目录', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 翻唱页请求级选择的实际初值：上次在面板上拨过的选择优先，没存过才用配置里的当前值。
   * 这样老用户首次升级时显示与 0.5.16 一致，之后刷新能记住自己的选择。
   */
  private coverToggles(): CoverToggles {
    if (!this.rememberedCoverToggles) {
      this.rememberedCoverToggles = storedCoverToggles(this.opts.dataDir);
    }
    const saved = this.rememberedCoverToggles;
    const cfg = this.opts.cfg;
    return {
      breathGuard: saved.breathGuard ?? (cfg.breathGuard !== false),
      highGuard: saved.highGuard ?? (cfg.highGuard !== false),
      highRescue: saved.highRescue ?? (cfg.highRescue === true),
      f0OctaveFix: saved.f0OctaveFix ?? (cfg.f0OctaveFix === true),
      splitLead: saved.splitLead ?? (cfg.splitLead === true),
      dereverb: saved.dereverb ?? (cfg.dereverb === true),
      pitchMode: saved.pitchMode ?? (cfg.autoKey === true ? 'auto' : 'manual'),
      keepSource: saved.keepSource ?? (cfg.keepSource !== false),
      saveToLibrary: saved.saveToLibrary ?? (cfg.saveToLibrary !== false),
    };
  }

  /** 面板拨动这些选择时立刻落盘；只写这份单独的文件，不碰 convert-defaults.json。 */
  private rememberCoverToggles(raw: unknown): { ok: true } & CoverToggles {
    const patch = parseCoverToggles(raw);
    if (!Object.keys(patch).length) throw new RvcError('param', '没有可保存的开关值');
    const merged = { ...this.coverToggles(), ...patch };
    this.rememberedCoverToggles = merged;
    try {
      mkdirSync(this.opts.dataDir, { recursive: true });
      writeFileSync(join(this.opts.dataDir, COVER_TOGGLES_FILE), `${JSON.stringify(merged)}\n`, 'utf8');
    } catch (err) {
      this.log?.warn('翻唱页开关没能写入数据目录', { err: err instanceof Error ? err.message : String(err) });
    }
    return { ok: true, ...merged };
  }

  /** 一次转换：临时文件进、临时文件出；`save=1` 时另存到 `<dataDir>/out`。
   *  `separator=uvr5` 时先分离人声再变声，回的是变声后的人声（伴奏不混）。 */
  private async convert(job: ConvertJob): Promise<{ audio: Buffer; savedPath?: string }> {
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    // 闲置回收进行中/已停：等回收结束再拉回来，别在 stop() 中间硬塞转换。
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    if (job.separator === 'uvr5' && !hasUvr5(this.uvrDir)) {
      throw new RvcError('param', '人声分离模型未安装；请先在服务页点「一键安装」（约 64 MB）');
    }
    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const id = randomUUID();
    const ext = extname(job.filename).toLowerCase() || '.wav';
    const input = join(tmpDir, `${id}${ext}`);
    const vocals = join(tmpDir, `${id}.vocals.wav`);
    const output = join(tmpDir, `${id}.${job.format}`);
    writeFileSync(input, job.file);
    this.cancelIdle();
    const at = Date.now();
    try {
      let done;
      if (job.separator === 'uvr5') {
        await engine.separate({ input, output: vocals });
        done = await engine.convert({
          input: vocals,
          output,
          voice: job.voice,
          pitch: job.pitch,
          indexRate: job.indexRate,
          protect: job.protect,
          format: job.format,
          chunk: job.chunk,
          ...this.requestToggles(),
        });
      } else {
        done = await engine.convert({
          input,
          output,
          voice: job.voice,
          pitch: job.pitch,
          indexRate: job.indexRate,
          protect: job.protect,
          format: job.format,
          chunk: job.chunk,
          ...this.requestToggles(),
        });
      }
      const audio = readFileSync(output);
      let savedPath: string | undefined;
      if (job.save) {
        const outDir = join(this.opts.dataDir, 'out');
        mkdirSync(outDir, { recursive: true });
        savedPath = join(outDir, `rvc-${stamp()}.${job.format}`);
        writeFileSync(savedPath, audio);
      }
      this.lastConvert = {
        at, ms: done.ms, bytes: audio.length, savedPath: savedPath ?? null,
        voice: job.voice || engine.state().model || '', format: job.format,
      };
      this.rememberConvertDefaults(job);
      return { audio, savedPath };
    } finally {
      rmSync(input, { force: true });
      rmSync(vocals, { force: true });
      rmSync(output, { force: true });
      this.armIdle();
    }
  }

  /** 面板「翻唱」：整首歌进，整首歌唱完的出声（分离 → 变声 → 混音）。 */
  private async coverFromPanel(args: unknown[]): Promise<unknown> {
    const fileName = typeof args[0] === 'string' ? args[0] : '';
    const base64 = typeof args[1] === 'string' ? args[1] : '';
    const raw = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as Record<string, unknown>;
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    // 面板改成宿主文件框传路径：整首歌几十 MB，base64 进 invoke 会撞请求体上限（413）。
    const sourcePath = typeof raw.path === 'string' ? raw.path.trim() : '';
    // 调音台「重新分离并翻唱」不重新选文件时，直接复用会话里保存的原声副本。
    const sourceSessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : '';
    let data: Buffer;
    let name = fileName;
    if (sourcePath) {
      try {
        if (!statSync(sourcePath).isFile()) throw new Error('不是文件');
        data = readFileSync(sourcePath);
        name = basename(sourcePath);
      } catch (err) {
        throw new RvcError('param', `读取音频失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (sourceSessionId) {
      const dir = sessionDir(this.opts.dataDir, sourceSessionId);
      const prev = dir ? readSession(this.opts.dataDir, sourceSessionId) : null;
      const rel = prev?.source.file || '';
      const full = dir && rel ? join(dir, rel) : '';
      if (!prev || !full || !existsSync(full)) {
        throw new RvcError('param', '这个会话没有保存原声副本；请先在「输入」里选择原声文件');
      }
      data = readFileSync(full);
      name = prev.source.name || fileName || basename(full);
      if (!extname(name)) name = `${name}.${prev.source.format || 'wav'}`;
    } else {
      if (!base64) throw new RvcError('param', '缺少音频内容');
      data = Buffer.from(base64, 'base64');
    }
    if (!hasUvr5(this.uvrDir)) {
      throw new RvcError('param', '人声分离模型未安装；请先在服务页点「一键安装」（约 64 MB）');
    }
    const fields: Record<string, string> = {};
    for (const key of ['voice', 'pitch', 'indexRate', 'protect', 'format', 'chunk', 'chunkMode']) {
      const value = raw[key];
      if (value !== undefined && value !== null && value !== '') fields[key] = String(value);
    }
    // 本次翻唱的三个开关：只认 boolean；缺省或类型不对时回落到设置页的全局默认。
    const overrides: { splitLead?: boolean; dereverb?: boolean; autoKey?: boolean } = {};
    for (const key of ['splitLead', 'dereverb', 'autoKey'] as const) {
      const value = raw[key];
      if (typeof value === 'boolean') overrides[key] = value;
    }
    let job: ConvertJob;
    try {
      job = readConvertJob({ fields, file: { filename: name || 'song.wav', data } }, {
        uvr5: true,
        defaults: this.convertDefaults(),
      });
    } catch (err) {
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    const chunkMode = job.chunkMode ?? resolveChunkMode(undefined, job.chunk, this.opts.cfg.silenceChunk);
    const vocalGain = Number(raw.vocalGain ?? 0);
    if (!Number.isFinite(vocalGain) || vocalGain < -12 || vocalGain > 12) {
      throw new RvcError('param', '人声增益必须在 -12..12 分贝');
    }
    const clipMode = resolveClipMode(raw.clipMode, this.clipMode());
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }

    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const id = randomUUID();
    const ext = extname(name).toLowerCase() || '.wav';
    const withBgm = raw.withBgm !== false;
    // 清唱也支持 mp3：worker 的 cover 会按同一个格式写盘。
    const outFormat: 'wav' | 'mp3' = job.format;
    const input = join(tmpDir, `${id}${ext}`);
    const output = join(tmpDir, `${id}.${outFormat}`);
    writeFileSync(input, job.file);
    this.cancelIdle();
    const at = Date.now();
    const keepStems = this.opts.cfg.keepStems !== false;
    const session = keepStems ? createSession(this.opts.dataDir) : null;
    if (session) this.activeSession = session.id;
    let sessionWritten = false;
    try {
      const wantHigh = this.opts.cfg.highSeparator === true;
      const melbandFile = MELBAND_FILES[0]!;
      let highReady = hasFile(this.uvrDir, melbandFile);
      let sepNote = '';
      // 选了高质量才下载权重；等待期间前台仍能看进度（state.melband）。失败就回退默认档。
      if (wantHigh && !highReady && this.melbandJob) {
        await this.melbandJob.install();
        highReady = hasFile(this.uvrDir, melbandFile);
        if (!highReady) {
          // 只回原因，前端按界面语言拼提示。
          sepNote = this.melbandJob.status().detail || 'download failed';
        }
      }
      const sepModel = wantHigh && highReady ? 'high' : 'fast';
      if (wantHigh && !highReady && !sepNote) sepNote = '高质量分离权重还没下载，这次用默认档。';
      const wantSplit = overrides.splitLead ?? (this.opts.cfg.splitLead === true);
      const karaokeFile = KARAOKE_FILES[0]!;
      let karaokeReady = hasFile(this.uvrDir, karaokeFile);
      let splitNote = '';
      // 拆主唱默认关；只有开关打开才下载/加载，关闭时这条链路完全不碰。
      if (wantSplit && !karaokeReady && this.karaokeJob) {
        await this.karaokeJob.install();
        karaokeReady = hasFile(this.uvrDir, karaokeFile);
        if (!karaokeReady) splitNote = this.karaokeJob.status().detail || 'download failed';
      }
      if (wantSplit && !karaokeReady && !splitNote) splitNote = '拆主唱权重还没下载，这次用整轨人声。';
      const splitLead = wantSplit && karaokeReady;
      const mixOverrides = resolveCoverMix(raw);
      const backGain = mixOverrides.backGain;
      const wantDereverb = overrides.dereverb ?? (this.opts.cfg.dereverb === true);
      const dereverbFile = DERVERB_FILES[0]!;
      let dereverbReady = hasFile(this.uvrDir, dereverbFile);
      let dereverbNote = '';
      // 去混响默认关；只有开关打开才下载/加载，关闭时这条链路完全不碰。
      if (wantDereverb && !dereverbReady && this.dereverbJob) {
        await this.dereverbJob.install();
        dereverbReady = hasFile(this.uvrDir, dereverbFile);
        if (!dereverbReady) dereverbNote = this.dereverbJob.status().detail || 'download failed';
      }
      if (wantDereverb && !dereverbReady && !dereverbNote) dereverbNote = '去混响权重还没下载，这次跳过。';
      const dereverb = wantDereverb && dereverbReady;
      const dereverbStrength = mixOverrides.dereverbStrength;
      const coverVoice = job.voice || engine.state().model || '';
      // 自动定调：本次请求给了值就用请求值，否则实时读当前配置。
      const wantAutoKey = overrides.autoKey ?? (this.opts.cfg.autoKey === true);
      // 自动定调只在打开时读表；关闭时连表都不读，pitch 完全沿用面板值。
      const hoarse = wantAutoKey
        ? readHoarseTable(this.opts.dataDir, coverVoice, this.voicesDir)
        : null;
      if (hoarse) {
        this.log?.info('自动定调使用沙哑度表', {
          voice: coverVoice, source: hoarse.source, samples: hoarse.samples?.length ?? 0,
        });
      }
      const done = await engine.cover({
        input,
        output,
        voice: job.voice,
        pitch: job.pitch,
        indexRate: job.indexRate,
        protect: job.protect,
        format: outFormat,
        vocalGain,
        clipMode,
        chunkMode,
        sessionDir: session?.dir,
        withBgm,
        // 只有桌宠 rvc_convert 的 cover 模式会打开；面板与 rvc_sing 不传，行为不变。
        detectAccompaniment: raw.detectAccompaniment === true,
        sepModel,
        melbandModel: highReady ? join(this.uvrDir, melbandFile.path) : '',
        splitLead,
        backGain,
        karaokeModel: karaokeReady ? join(this.uvrDir, karaokeFile.path) : '',
        dereverb,
        dereverbStrength,
        dereverbModel: dereverbReady ? join(this.uvrDir, dereverbFile.path) : '',
        autoKey: wantAutoKey,
        hoarseTable: wantAutoKey ? (hoarse?.table ?? [...HOARSE_DEFAULT]) : undefined,
        hoarseTableSource: hoarse?.source ?? (wantAutoKey ? 'default' : ''),
        ...this.requestToggles(),
        // 面板「高级参数」里的输出保护 / 高音修复按请求覆盖；没带才回落到配置。
        ...parseRequestToggles(raw),
      });
      const audio = readFileSync(output);
      this.rememberConvertDefaults(job);
      // 输入没有伴奏时 worker 把 withBgm 降级为 false：文件名、会话与入库类型都按实际路径记。
      const actualWithBgm = done.noAccompaniment === true ? false : withBgm;
      const outDir = join(this.opts.dataDir, 'out');
      mkdirSync(outDir, { recursive: true });
      const savedPath = join(outDir, `${actualWithBgm ? 'cover' : 'clean'}-${stamp()}.${outFormat}`);
      writeFileSync(savedPath, audio);
      if (session) {
        const now = new Date().toISOString();
        // 清唱也按请求格式落盘：文件名必须和真实字节一致，否则 mp3 会被记成 .wav。
        const rel = actualWithBgm ? `out/mix-1.${outFormat}` : `out/clean-1.${outFormat}`;
        writeFileSync(join(session.dir, rel), audio);
        // 原声副本：勾了「保存原声副本」才复制；之后「重新翻唱」直接用它，不必再让用户选文件。
        // 写不进去不影响这次翻唱，只是菜单里会显示「原声未保存」。
        let sourceFile = '';
        if (raw.keepSource !== false) {
          try {
            sourceFile = `source${/^\.[a-z0-9]{1,5}$/.test(ext) ? ext : '.bin'}`;
            writeFileSync(join(session.dir, sourceFile), job.file);
          } catch {
            sourceFile = '';
            this.log?.warn('写原声副本失败，本次会话不保存原声', { id: session.id });
          }
        }
        const sessionPitch = done.autoKey?.applied ? done.autoKey.key : job.pitch;
        const record: RefineSession = {
          version: 1,
          id: session.id,
          createdAt: now,
          updatedAt: now,
          engine: { kind: 'rvc', voice: job.voice || engine.state().model || '', modelSampleRate: done.modelSampleRate ?? done.sampleRate ?? 0 },          source: {
            durationSec: done.durationSec ?? 0,
            inputPeak: done.inputPeak ?? 0,
            // 原声副本保留原文件字节，格式按上传文件的扩展名记。
            format: ext.replace(/^\./, '') || 'wav',
            ...(fileName ? { name: fileName } : {}),
            ...(sourceFile ? { file: sourceFile, bytes: job.file.length } : {}),
          },
          stems: {
            vocals: 'stems/vocals.wav',
            inst: 'stems/inst.wav',
            ...(done.splitLead ? { back: 'stems/back.wav' } : {}),
            ...(done.extraStems?.orig ? { orig: 'stems/orig.wav' } : {}),
            ...(done.extraStems?.full ? { full: 'stems/full.wav' } : {}),
            ...(done.extraStems?.lead ? { lead: 'stems/lead.wav' } : {}),
          },
          converted: {
            path: 'vocals/conv.wav',
            sampleRate: 44100,
            channels: 1,
            defaults: { pitch: sessionPitch, indexRate: job.indexRate, protect: job.protect, chunkMode },
          },
          ...(done.autoKey?.applied
            ? { autoKey: { key: done.autoKey.key, backingShift: done.autoKey.backingShift } }
            : {}),
          // 默认 20 秒网格：与 worker 切片对齐，段落边界落在既有交叉淡化接缝上。
          segments: defaultSegments(done.durationSec ?? 0, {
            pitch: sessionPitch, indexRate: job.indexRate, protect: job.protect,
          }),
          mix: {
            vocalGainDb: vocalGain,
            instGainDb: 0,
            rmsRatio: done.rmsRatio ?? 1,
            rmsFrozen: true,
            fadeInSec: 0,
            fadeOutSec: 0,
            peakScale: done.peakScale ?? 1,
            clipMode: done.clipMode ?? clipMode,
            withBgm: actualWithBgm,
            ...(done.splitLead ? { backGain: done.backGain ?? backGain } : {}),
            ...(done.dereverb ? { dereverbStrength: done.dereverbStrength ?? dereverbStrength } : {}),
          },
          outputs: [{
            format: outFormat, path: rel, at: now, kind: actualWithBgm ? 'cover' : 'clean',
            pitch: Math.round(sessionPitch),
          }],
          workingOutput: rel,
        };
        writeSession(this.opts.dataDir, session.id, record);
        sessionWritten = true;
        this.gcSessions();
      }
      // 「完成后保存到翻唱库」：勾了就训完直接入库，省得再去最近翻唱里点。
      // 入库失败不影响这次成品，只把原因带回面板。
      let library: { id: string; title: string; kind: LibraryKind; file: string; duplicate: boolean } | undefined;
      let libraryError = '';
      if (raw.toLibrary === true) {
        const fallbackTitle = name.replace(/\.[a-z0-9]{1,5}$/i, '') || '未命名';
        const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : fallbackTitle;
        try {
          const result = saveToLibrary({
            root: this.libraryDir,
            kind: actualWithBgm ? 'cover' : 'clean',
            title,
            sourcePath: savedPath,
            sessionId: session?.id,
            voice: job.voice || engine.state().model || '',
            durationSec: done.durationSec ?? 0,
            maxBytes: this.libraryMaxBytes(),
          });
          library = {
            id: result.entry.id,
            title: result.entry.title,
            kind: actualWithBgm ? 'cover' : 'clean',
            file: result.entry.file,
            duplicate: result.duplicate,
          };
          this.log?.info('翻唱完成直接入库', { id: session?.id, kind: library.kind, title: library.title, duplicate: result.duplicate });
        } catch (err) {
          libraryError = err instanceof Error ? err.message : String(err);
          this.log?.warn('翻唱完成自动入库失败', { id: session?.id, err: libraryError });
        }
      }
      this.lastCover = {
        at, ms: done.ms, bytes: audio.length, savedPath,
        voice: job.voice || engine.state().model || '', format: outFormat,
        stages: done.stages, peakScale: done.peakScale,
        clipMode: done.clipMode ?? clipMode, limitDb: done.limitDb,
        sessionId: session?.id,
        separator: done.separator ?? 'mdx',
        // 拆主唱回退也并进现有的 separatorNote，复用设置页已有的降级提示。
        separatorNote: [done.separatorNote ?? sepNote, done.splitNote ?? splitNote]
          .filter(Boolean).join('；') || undefined,
        activeRatio: done.activeRatio,
        splitLead: done.splitLead ?? splitLead,
        backGain: done.splitLead ? (done.backGain ?? backGain) : undefined,
        leadBackRatioDb: done.leadBackRatioDb,
        leadRescueSec: done.leadRescueSec,
        splitNote: done.splitNote ?? splitNote,
        dereverb: done.dereverb ?? false,
        dereverbStrength: done.dereverb ? (done.dereverbStrength ?? dereverbStrength) : undefined,
        dereverbMs: done.dereverbMs,
        dereverbNote: done.dereverbNote ?? dereverbNote,
        pitch: done.pitch,
        ...(done.noAccompaniment === true ? { noAccompaniment: true } : {}),
        ...(done.instRmsDb === undefined ? {} : { instRmsDb: done.instRmsDb }),
        ...(done.vocalRmsDb === undefined ? {} : { vocalRmsDb: done.vocalRmsDb }),
        ...(done.autoKey ? { autoKey: done.autoKey } : {}),
        ...(library ? { library } : {}),
        ...(libraryError ? { libraryError } : {}),
      };
      return {
        $binary: { mime: outFormat === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') },
        savedPath,
        ...(done.activeRatio === undefined ? {} : { activeRatio: done.activeRatio }),
        ...(done.pitch === undefined ? {} : { pitch: done.pitch }),
        ...(done.noAccompaniment === true ? { noAccompaniment: true } : {}),
        ...(done.instRmsDb === undefined ? {} : { instRmsDb: done.instRmsDb }),
        ...(done.vocalRmsDb === undefined ? {} : { vocalRmsDb: done.vocalRmsDb }),
        ...(done.autoKey ? { autoKey: done.autoKey } : {}),
        ...(library ? { library } : {}),
        ...(libraryError ? { libraryError } : {}),
      };
    } finally {
      // 没写成功就清掉空会话，别在 sessions 里留垃圾。
      if (session && !sessionWritten) {
        rmSync(session.dir, { recursive: true, force: true });
        if (this.activeSession === session.id) this.activeSession = null;
      }
      rmSync(input, { force: true });
      rmSync(output, { force: true });
      this.armIdle();
    }
  }

  /** 面板「B 站搜索」：只搜不下载，返回全部候选（按相似度排序）交给用户挑。 */
  private async biliSearch(args: unknown[]): Promise<BiliPick> {
    const query = typeof args[0] === 'string' ? args[0].trim() : '';
    if (!query) throw new RvcError('param', '先填歌名');
    if (!this.biliReady()) throw new RvcError('param', '人声分离模型还没装，先去「服务」页点「一键安装」。');
    try {
      // 直接 BV/链接会跳过搜索；否则按「标题全串 → 歌名 + 歌手 → 歌名」分级降级。
      return await searchBiliWithFallback(this.bili, query, { perTier: 30, candidateLimit: 20 });
    } catch (err) {
      throw new RvcError('param', `B 站搜索失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 自动一键翻唱的前提：分离模型在位（引擎可以在后面等）。 */
  private biliReady(): boolean {
    return hasUvr5(this.uvrDir);
  }

  /**
   * 面板「B 站一键生成翻唱」：按候选顺序下载，成功后走现有按路径翻唱。
   * 勾了「完成后保存到翻唱库」就顺带入库。
   */
  private async biliCoverFromPanel(args: unknown[]): Promise<unknown> {
    const query = typeof args[0] === 'string' ? args[0].trim() : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    if (!query) throw new RvcError('param', '先填歌名');
    if (!this.biliReady()) throw new RvcError('param', '人声分离模型还没装，先去「服务」页点「一键安装」。');

    let candidates = parseBiliCandidates(raw.candidates);
    if (!candidates.length) {
      const decision = await this.biliSearch([query]);
      if (!decision.confident) {
        throw new RvcError('param', `没找到足够确定的版本：${decision.reason}。请从候选里手动选一首。`);
      }
      candidates = decision.candidates;
    }

    // 分 P（或单 P）时长本身超阈值：直接拦，不下载整段两小时音频。
    const overlong = candidates.find((candidate) => candidate.durationSec > OVERLONG_SEC);
    if (overlong) {
      throw new RvcError('param',
        `选中的视频 / 分 P 时长 ${clock(overlong.durationSec)}，超过 ${Math.round(OVERLONG_SEC / 60)} 分钟上限，已跳过；请换一首或选更短的分 P。`);
    }
    const download = await this.downloadBiliCandidates(candidates, query);
    if (!download.source) {
      throw new RvcError('param', `B 站音频下载失败：${download.failures.slice(-1)[0] ?? '没有可用候选'}`);
    }
    try {
      const name = `${safeSongName(download.title)}.m4a`;
      return await this.coverFromPanel([name, '', {
        ...raw,
        path: download.source,
        title: download.title,
        toLibrary: raw.toLibrary === true,
      }]);
    } finally {
      rmSync(download.source, { force: true });
    }
  }

  /** 面板候选「试听」：下载选中那条的原声到临时文件，交给浏览器播放；不分离也不变声。 */
  private async biliPreviewFromPanel(args: unknown[]): Promise<Record<string, unknown>> {
    const raw = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
    const [candidate] = parseBiliCandidates([raw]);
    if (!candidate) throw new RvcError('param', '缺少有效的 BV 号');
    if (candidate.durationSec > OVERLONG_SEC) {
      throw new RvcError('param',
        `选中的视频 / 分 P 时长 ${clock(candidate.durationSec)}，超过 ${Math.round(OVERLONG_SEC / 60)} 分钟上限，不适合试听。`);
    }
    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const dest = join(tmpDir, `bili-preview-${randomUUID()}.m4a`);
    try {
      await this.bili.fetch(candidate.bvid, dest, MAX_BILI_BYTES, candidate.cid ? { cid: candidate.cid } : {});
    } catch (err) {
      rmSync(dest, { force: true });
      throw new RvcError('param', `B 站音频下载失败：${err instanceof Error ? err.message : String(err)}`);
    }
    this.dropBiliPreviewFiles();
    this.biliPreviewFiles.add(dest);
    return this.fileDescriptor(dest, 'audio/mp4');
  }

  /** 换下一首试听时删掉上一次的临时文件。 */
  private dropBiliPreviewFiles(): void {
    for (const path of this.biliPreviewFiles) rmSync(path, { force: true });
    this.biliPreviewFiles.clear();
  }

  /** 给面板流式读取的 `$file` 句柄（与 libraryFile 同一套字段）。 */
  private async fileDescriptor(fullPath: string, mime?: string): Promise<Record<string, unknown>> {
    const ext = extname(fullPath).toLowerCase();
    const bytes = statSync(fullPath).size;
    const sha256 = await new Promise<string>((resolve, reject) => {
      const hash = createHash('sha256');
      createReadStream(fullPath)
        .on('data', (chunk) => { hash.update(chunk); })
        .on('end', () => resolve(hash.digest('hex')))
        .on('error', reject);
    });
    return {
      $file: {
        mime: mime ?? AUDIO_MIME[ext] ?? 'application/octet-stream',
        path: fullPath,
        bytes,
        sha256,
      },
    };
  }

  /** 按候选顺序下载：一条失效/412 就换下一条；返回临时文件与展示名。 */
  private async downloadBiliCandidates(
    candidates: SearchHit[],
    query: string,
  ): Promise<{ source: string; title: string; failures: string[] }> {
    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const failures: string[] = [];
    for (const candidate of candidates.slice(0, 5)) {
      if (!isBvid(candidate.bvid)) continue;
      const dest = join(tmpDir, `bili-${randomUUID()}.m4a`);
      try {
        // 分 P 候选带上 cid，只下选中的那一 P；整条视频不带时行为不变。
        const audio = await this.bili.fetch(candidate.bvid, dest, MAX_BILI_BYTES,
          candidate.cid ? { cid: candidate.cid } : {});
        const title = songTitleFromBili(audio.title || candidate.title) || songTitleFromBili(query) || query;
        return { source: dest, title, failures };
      } catch (err) {
        failures.push(`${candidate.title || candidate.bvid}: ${err instanceof Error ? err.message : String(err)}`);
        rmSync(dest, { force: true });
      }
    }
    return { source: '', title: songTitleFromBili(query) || query, failures };
  }

  /**
   * 面板「重新翻唱」：复用会话里已有的分轨，只重跑变声再重混，更新同一会话目录。
   * 不重新分离、不新建会话；段落参数 / 静音 / 成品历史 / 母带记录都保留。
   */
  private async rerunFromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    for (const rel of [session.stems.vocals, session.stems.inst, session.converted.path]) {
      if (!existsSync(join(dir, rel))) {
        throw new RvcError('param', `会话缺少 ${rel}，无法原地重跑；请重新上传原声翻唱一次`);
      }
    }
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }

    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    const f0Curve = raw.f0Edit === true ? this.editF0Curve(id, dir) : undefined;
    let result;
    try {
      result = await rerunSession(this.opts.dataDir, engine, id, {
        pitch: raw.pitch === undefined ? undefined : Number(raw.pitch),
        indexRate: raw.indexRate === undefined ? undefined : Number(raw.indexRate),
        protect: raw.protect === undefined ? undefined : Number(raw.protect),
        chunkMode: typeof raw.chunkMode === 'string' ? raw.chunkMode as RvcChunkMode : undefined,
        chunk: raw.chunk === undefined ? undefined : raw.chunk === true || raw.chunk === 'true',
        voice: typeof raw.voice === 'string' ? raw.voice : undefined,
        ...(f0Curve ? { f0Curve } : {}),
        ...this.requestToggles(),
        ...parseRequestToggles(raw),
      });
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    this.activeSession = id;
    const withBgm = raw.withBgm === undefined ? result.session.mix.withBgm !== false : raw.withBgm !== false;
    const outFormat = format;
    const mixOverride = resolveRemixMix(raw, result.session);
    const clipMode = resolveClipMode(raw.clipMode, result.session.mix.clipMode ?? this.clipMode());
    const { audio, done, path } = await this.mixSession(id, result.session, {
      format,
      vocalGainDb: clampNumber(raw.vocalGainDb, -24, 24, result.session.mix.vocalGainDb),
      instGainDb: clampNumber(raw.instGainDb, -24, 24, result.session.mix.instGainDb),
      fadeInSec: clampNumber(raw.fadeInSec, 0, 30, result.session.mix.fadeInSec),
      fadeOutSec: clampNumber(raw.fadeOutSec, 0, 30, result.session.mix.fadeOutSec),
      withBgm, clipMode,
      // 重跑后的实际变调以这份会话默认值为准，成品记录跟着更新（不能停在上一条记录的旧值）。
      pitch: Math.round(Number(result.session.converted.defaults.pitch) || 0),
      ...mixOverride,
    }, true);
    this.lastCover = {
      at: Date.now(), ms: result.done.ms + done.ms, bytes: audio.length, savedPath: path,
      voice: result.session.engine.voice, format: outFormat,
      stages: { convert: result.done.ms, mix: done.ms },
      peakScale: done.peakScale,
      clipMode: done.clipMode ?? clipMode, limitDb: done.limitDb,
      sessionId: id,
      ...(result.session.stems.back
        ? { splitLead: true, backGain: result.session.mix.backGain }
        : {}),
    };
    this.log?.info('RVC 原地重新翻唱完成', {
      id, pitch: result.session.converted.defaults.pitch, ms: result.done.ms, format: outFormat,
    });
    return { $binary: { mime: outFormat === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') } };
  }

  /** 面板「重新混音」：只读会话里的分轨与变声结果，重做混音后落盘，不跑模型。 */
  private async remixFromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');

    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    const vocalGainDb = clampNumber(raw.vocalGainDb, -24, 24, 0);
    const instGainDb = clampNumber(raw.instGainDb, -24, 24, 0);
    const fadeInSec = clampNumber(raw.fadeInSec, 0, 30, 0);
    const fadeOutSec = clampNumber(raw.fadeOutSec, 0, 30, 0);
    const withBgm = raw.withBgm === undefined ? session.mix.withBgm !== false : raw.withBgm !== false;
    // 请求里带了这两个值就覆盖会话里的冻结值，否则沿用会话值；
    // 和声比例会真正改变这次混音，去混响强度只更新记录（去混响在 vocals.wav 之前，重混不重跑）。
    const mixOverride = resolveRemixMix(raw, session);

    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }

    const clipMode = resolveClipMode(raw.clipMode, session.mix.clipMode ?? this.clipMode());
    const { audio, done, path } = await this.mixSession(id, session, {
      format, vocalGainDb, instGainDb, fadeInSec, fadeOutSec, withBgm, clipMode,
      // 重新混音只重混不变声：当前 conv.wav 的变调以会话默认值为准，成品记录跟着更新。
      pitch: Math.round(Number(session.converted.defaults.pitch) || 0),
      ...mixOverride,
    }, true);
    this.lastMix = {
      at: Date.now(), ms: done.ms, bytes: audio.length, savedPath: path,
      format, peakScale: done.peakScale,
      clipMode: done.clipMode ?? clipMode, limitDb: done.limitDb,
    };
    this.log?.info('RVC 重新混音完成', { id, format, ms: done.ms });
    return { $binary: { mime: format === 'wav' ? 'audio/wav' : 'audio/mpeg', base64: audio.toString('base64') } };
  }

  /**
   * 用会话里的 conv + inst 混一次。`record` 为真时写成 `out/mix-<n>` 并记进
   * `session.outputs`（最多留 3 个）；为假时只写固定名 `out/preview.<fmt>` 供试听。
   */
  private async mixSession(
    id: string,
    session: RefineSession,
    opts: {
      format: 'wav' | 'mp3'; vocalGainDb: number; instGainDb: number;
      fadeInSec: number; fadeOutSec: number; withBgm: boolean;
      /** 防削波方式：峰值限幅 / 整体缩放。 */
      clipMode: RvcClipMode;
      /** 本次重新混音请求里带的覆盖值；没带就沿用会话里冻结的值。 */
      backGain?: number; dereverbStrength?: number;
      /** 本成品对应的变调（半音）；没带就按会话当前 defaults.pitch 记录。 */
      pitch?: number;
    },
    record: boolean,
  ): Promise<{ audio: Buffer; done: ConvertDone; path: string }> {
    const dir = sessionDir(this.opts.dataDir, id);
    const engine = this.engine;
    if (!dir || !engine) throw new RvcError('unavailable', '会话或引擎不可用');
    const vocals = join(dir, session.converted.path);
    const inst = join(dir, session.stems.inst);
    const backFile = session.stems.back ? join(dir, session.stems.back) : '';
    const back = backFile && existsSync(backFile) ? backFile : '';
    if (backFile && !back) throw new Error(`和声分轨丢失：${backFile}`);
    if (!existsSync(vocals)) {
      throw new RvcError('param', '会话缺少人声文件，请重新翻唱一次');
    }
    if (opts.withBgm && !existsSync(inst)) {
      throw new RvcError('param', '会话缺少伴奏文件，请重新翻唱一次');
    }
    const format = opts.format;
    const working = workingOutputPath(session);
    const workingEntry = working ? session.outputs.find((item) => item.path === working) : undefined;
    const oldFormat = workingEntry?.format ?? format;
    // 这一条成品对应的变调：显式传了用传入的，否则沿用当前成品记录，再落到会话默认变调。
    const mixPitch = Math.round(
      Number.isFinite(Number(opts.pitch))
        ? Number(opts.pitch)
        : (workingEntry && typeof workingEntry.pitch === 'number' && Number.isFinite(workingEntry.pitch)
          ? workingEntry.pitch
          : Number(session.converted.defaults.pitch) || 0),
    );
    let output: string;
    let rel: string | null = null;
    let renderPath: string;
    if (record) {
      if (workingEntry) {
        // 覆盖当前成品：编号与文件名主干不变（换格式只换扩展名），先渲到临时文件再替换。
        rel = `${outputBase(workingEntry.path)}.${format}`;
        output = join(dir, rel);
        renderPath = join(dir, 'out', `.render-${Date.now().toString(36)}.${format}`);
      } else {
        // 没有当前成品（新会话或成品都被删了）：按已有最大编号 +1 新建一条（mix / clean 共用一套编号避免 #N 重复）。
        const prefix = opts.withBgm ? 'mix' : 'clean';
        const next = session.outputs.reduce((max, item) => {
          const match = /^out\/(?:mix|clean)-(\d+)\./.exec(item.path);
          return match ? Math.max(max, Number(match[1])) : max;
        }, 0) + 1;
        rel = `out/${prefix}-${next}.${format}`;
        output = join(dir, rel);
        renderPath = output;
      }
    } else {
      output = join(dir, 'out', opts.withBgm ? `preview.${format}` : `preview-clean.${format}`);
      renderPath = output;
    }
    this.cancelIdle();
    // 请求里带了和声比例就用请求值；否则沿用会话里首次翻唱冻结的值。
    const backGain = opts.backGain ?? session.mix.backGain ?? 0.4;
    // 整首变调时伴奏也要跟着移调（与试听「乐器音 / 合成人声」同一套口径，抵消 autoKey 已烤进分轨的移调）；
    // 复用调音台的伴奏移调缓存，存在就直接读。
    let mixInst = inst;
    let mixBack = back;
    let mixBackGain = backGain;
    /** 这次混音实际用的伴奏移调（记进成品条目，用来判断「伴奏移调」是否还没重混）。 */
    let appliedAccShift = 0;
    if (opts.withBgm) {
      // 伴奏整首跟调：以会话 conv.wav 的整体变调为准（不取单段/单条记录的变调，避免选段改调把整首伴奏带偏）；
      // 会话里带了手动伴奏移调（mix.accShift）就用它，否则按 backingShift 自动匹配。
      const overallPitch = Math.round(Number(session.converted.defaults.pitch) || 0);
      const manualAcc = typeof session.mix.accShift === 'number' && Number.isFinite(session.mix.accShift)
        ? Math.max(-12, Math.min(12, Math.round(session.mix.accShift)))
        : null;
      const accShift = manualAcc !== null ? manualAcc : backingShift(overallPitch) - (session.autoKey?.backingShift ?? 0);
      appliedAccShift = accShift;
      if (accShift !== 0) {
        const gainTag = Math.round(Math.min(1, Math.max(0, backGain)) * 100);
        const accOutput = join(dir, 'out', `mixer-accomp-${accShift >= 0 ? `p${accShift}` : `m${-accShift}`}-g${gainTag}.wav`);
        if (!existsSync(accOutput)) {
          mkdirSync(join(dir, 'out'), { recursive: true });
          try {
            await engine.mixerAccomp({ inst, back, backGain, shift: accShift, output: accOutput });
          } catch (err) {
            throw new RvcError('infer', `伴奏移调失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
        mixInst = accOutput;
        mixBack = '';
        mixBackGain = 0;
      }
    }
    const done = opts.withBgm ? await engine.remix({
      vocals, inst: mixInst, output: renderPath, format,
      vocalGain: opts.vocalGainDb, instGain: opts.instGainDb,
      fadeIn: opts.fadeInSec, fadeOut: opts.fadeOutSec,
      rmsRatio: session.mix.rmsRatio,
      clipMode: opts.clipMode,
      mutedRanges: mutedRanges(session.segments),
      back: mixBack, backGain: mixBackGain,
    }) : await engine.vocalOnly({
      vocals, output: renderPath, format,
      vocalGain: opts.vocalGainDb,
      fadeIn: opts.fadeInSec, fadeOut: opts.fadeOutSec,
      rmsRatio: session.mix.rmsRatio,
      clipMode: opts.clipMode,
      mutedRanges: mutedRanges(session.segments),
      back, backGain,
    });
    if (record && rel && renderPath !== output) {
      // 覆盖前把旧当前成品留作上一版（.prev.<旧格式>），上一版的曲线快照也一起备份；只留一代。
      const base = outputBase(workingEntry!.path);
      const oldFull = join(dir, workingEntry!.path);
      try {
        if (existsSync(oldFull)) {
          for (const ext of ['wav', 'mp3']) {
            if (ext !== oldFormat) rmSync(join(dir, `${base}.prev.${ext}`), { force: true });
          }
          copyFileSync(oldFull, join(dir, `${base}.prev.${oldFormat}`));
        }
      } catch { /* 备份失败不拦覆盖 */ }
      try {
        const oldOps = join(dir, `${base}.ops.json`);
        const prevOps = join(dir, `${base}.prev.ops.json`);
        if (existsSync(oldOps)) copyFileSync(oldOps, prevOps);
        else rmSync(prevOps, { force: true });
      } catch { /* 曲线备份失败不影响成品 */ }
      replaceFileSync(renderPath, output);
      if (workingEntry!.path !== rel) {
        // 换格式导致扩展名变了：旧文件已经备份成 .prev，主文件删掉避免同一成品占两份。
        try { rmSync(oldFull, { force: true }); } catch { /* 被占用时留着，不影响新成品 */ }
      }
    }
    const audio = readFileSync(output);
    if (record && rel) {
      const at = new Date().toISOString();
      const pitch = Math.round(
        Number.isFinite(Number(opts.pitch))
          ? Number(opts.pitch)
          : (workingEntry && typeof workingEntry.pitch === 'number' && Number.isFinite(workingEntry.pitch)
            ? workingEntry.pitch
            : Number(session.converted.defaults.pitch) || 0),
      );
      // 记下这条成品生成时用的音高编辑补丁快照（out/mix-7.ops.json）；没编辑也写空列表，
      // 用来区分「原调曲线」与没有快照的旧版本成品。
      try {
        const opsFile = join(dir, 'out', 'f0-ops.json');
        const opsText = existsSync(opsFile)
          ? serializeOpsFile(parseOpsFile(readFileSync(opsFile, 'utf8')))
          : serializeOpsFile([]);
        writeFileSync(join(dir, `${outputBase(rel)}.ops.json`), opsText, 'utf8');
      } catch { /* 快照写失败不影响成品生成 */ }
      session.mix = {
        ...session.mix,
        vocalGainDb: opts.vocalGainDb, instGainDb: opts.instGainDb,
        fadeInSec: opts.fadeInSec, fadeOutSec: opts.fadeOutSec,
        peakScale: done.peakScale ?? 1, clipMode: done.clipMode ?? opts.clipMode, withBgm: opts.withBgm,
        ...(opts.backGain !== undefined && session.stems.back ? { backGain: opts.backGain } : {}),
        ...(opts.dereverbStrength !== undefined ? { dereverbStrength: opts.dereverbStrength } : {}),
      };
      session.updatedAt = at;
      if (workingEntry) {
        // 覆盖当前成品：原地更新这条记录，编号不变、不新增条目。
        workingEntry.format = format;
        workingEntry.path = rel;
        workingEntry.at = at;
        workingEntry.kind = opts.withBgm ? 'cover' : 'clean';
        workingEntry.pitch = pitch;
        workingEntry.accShift = appliedAccShift;
      } else {
        session.outputs.push({ format, path: rel, at, kind: opts.withBgm ? 'cover' : 'clean', pitch, accShift: appliedAccShift });
      }
      session.workingOutput = rel;
      writeSession(this.opts.dataDir, id, session);
    }
    this.activeSession = id;
    return { audio, done, path: output };
  }

  /** 面板「重跑这一段」：只重渲选区拼回 conv，再按当前混音参数出一条成品。 */
  private async rangeFromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    const options: RangeOptions = {
      startSec: Number(raw.startSec),
      endSec: Number(raw.endSec),
      pitch: raw.pitch === undefined ? undefined : Number(raw.pitch),
      indexRate: raw.indexRate === undefined ? undefined : Number(raw.indexRate),
      protect: raw.protect === undefined ? undefined : Number(raw.protect),
      ...this.requestToggles(),
      ...parseRequestToggles(raw),
    };
    // f0Edit：带编辑曲线重跑（编辑优先，检测器只补未编辑的帧）；
    // f0Method='none'：沿用已编辑的曲线、完全跳过 f0 检测，因此必须真有编辑曲线。
    const noRetrack = raw.f0Method === 'none';
    if (noRetrack || raw.f0Edit === true) {
      const dir = sessionDir(this.opts.dataDir, id);
      const f0Curve = dir ? this.editF0Curve(id, dir) : undefined;
      if (f0Curve) options.f0Curve = f0Curve;
      else if (noRetrack) {
        throw new RvcError('param', '还没有编辑过曲线，请先编辑音高或改用其它检测方式');
      }
    }
    let result;
    try {
      result = await rerunRange(this.opts.dataDir, engine, id, options);
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    this.log?.info('RVC 选段重跑完成', {
      id, start: result.segment.start, end: result.segment.end,
      ms: result.done.ms, peakFactor: result.done.peakFactor,
    });
    this.activeSession = id;
    const withBgm = result.session.mix.withBgm !== false;
    const outFormat = format;
    const { audio, done, path } = await this.mixSession(id, result.session, {
      format,
      vocalGainDb: result.session.mix.vocalGainDb,
      instGainDb: result.session.mix.instGainDb,
      fadeInSec: result.session.mix.fadeInSec,
      fadeOutSec: result.session.mix.fadeOutSec,
      withBgm,
      clipMode: resolveClipMode(raw.clipMode, result.session.mix.clipMode ?? this.clipMode()),
      // 成品的整体变调记录的是 conv.wav 的变调（单段重跑改调只作用在该段，不代表整首调性）。
      pitch: Math.round(Number(result.session.converted.defaults.pitch) || 0),
    }, true);
    this.lastRange = {
      at: Date.now(), ms: result.done.ms + done.ms, bytes: audio.length, savedPath: path,
      format: outFormat, start: result.segment.start, end: result.segment.end, pitch: result.segment.params.pitch,
      ...(typeof result.done.f0ForcedFrames === 'number' ? { forcedFrames: result.done.f0ForcedFrames } : {}),
    };
    return { $binary: { mime: outFormat === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') } };
  }

  /** 面板「试听这段」：按当前滑杆参数出一条临时成品，只回选区那一小段，不写 outputs、不改会话。 */
  private async previewSession(id: string, raw: Record<string, unknown>): Promise<unknown> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    const withBgm = raw.withBgm === undefined ? session.mix.withBgm !== false : raw.withBgm !== false;
    const duration = session.source.durationSec > 0 ? session.source.durationSec : PREVIEW_MAX_SEC;
    const startSec = clampNumber(raw.startSec, 0, duration, 0);
    const endSec = clampNumber(raw.endSec, startSec, duration, Math.min(duration, startSec + PREVIEW_MAX_SEC));
    if (endSec - startSec < 0.05) {
      throw new RvcError('param', '试听选区太短，请重新拖一段');
    }
    if (endSec - startSec > PREVIEW_MAX_SEC) {
      throw new RvcError('param', `试听选区最多 ${PREVIEW_MAX_SEC} 秒，请缩短后再试`);
    }
    const { audio } = await this.mixSession(id, session, {
      format,
      vocalGainDb: clampNumber(raw.vocalGainDb, -24, 24, session.mix.vocalGainDb),
      instGainDb: clampNumber(raw.instGainDb, -24, 24, session.mix.instGainDb),
      fadeInSec: clampNumber(raw.fadeInSec, 0, 30, session.mix.fadeInSec),
      fadeOutSec: clampNumber(raw.fadeOutSec, 0, 30, session.mix.fadeOutSec),
      withBgm,
      clipMode: resolveClipMode(raw.clipMode, session.mix.clipMode ?? this.clipMode()),
      ...(raw.backGain === undefined ? {} : { backGain: clampNumber(raw.backGain, 0, 1, session.mix.backGain ?? 0.4) }),
    }, false);
    // 只回选区：整首混音仍按会话走（保证衔接/响度一致），但 IPC 里只带这一小段。
    // mp3 不能直接切片，退回原格式请求（面板的试听固定用 wav）。
    const clipped = format === 'wav' && endSec > startSec ? sliceWav(audio, startSec, endSec) : audio;
    return {
      $binary: {
        mime: format === 'wav' ? 'audio/wav' : 'audio/mpeg',
        base64: clipped.toString('base64'),
      },
    };
  }

  /**
   * 面板「导出原始检测」：读现有的 `out/f0.csv`（音高体检 / 还原选中段的基线）；
   * 只有基线不存在时才现算一次。导出写到 `out/f0-rmvpe-0.03.csv`，绝不覆盖基线。
   */
  private async f0FromPanel(id: string): Promise<Record<string, unknown>> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const baseline = join(dir, 'out', 'f0.csv');
    let generated = false;
    let csv = '';
    if (existsSync(baseline)) {
      csv = readFileSync(baseline, 'utf8');
    } else {
      const stem = join(dir, session.stems.vocals);
      if (!existsSync(stem)) throw new RvcError('param', '会话缺少人声分轨，请重新翻唱一次');
      const engine = this.engine;
      if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
      if (!engine.ready()) {
        await this.ensureReady();
        if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
      }
      try {
        // 现算的这一次顺便写成基线，后续音高体检 / 还原选中段复用同一份。
        await engine.f0({ input: stem, output: baseline });
      } catch (err) {
        if (err instanceof RvcError) throw err;
        throw new RvcError('infer', err instanceof Error ? err.message : String(err));
      }
      csv = readFileSync(baseline, 'utf8');
      generated = true;
    }
    // 导出副本用检测器 + 阈值命名，和基线分开，文件名能看出是哪个检测器的结果。
    const name = 'f0-rmvpe-0.03.csv';
    const exportPath = join(dir, 'out', name);
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(exportPath, csv);
    const frames = parseF0Csv(csv).length;
    this.log?.info('RVC 原始音高已导出', { id, frames, generated });
    return {
      name, csv, frames, frameRate: 100, durationSec: Number((frames / 100).toFixed(3)),
      savedPath: exportPath, generated,
    };
  }

  /** 面板「导出编辑曲线」：只导出 `out/f0-edit.csv`；没编辑过就明确报错。 */
  private f0EditFromPanel(id: string): Record<string, unknown> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const target = join(dir, 'out', 'f0-edit.csv');
    if (!existsSync(target)) throw new RvcError('param', '还没有编辑过的曲线');
    const csv = readFileSync(target, 'utf8');
    const frames = parseF0Csv(csv).length;
    if (!frames) throw new RvcError('param', '还没有编辑过的曲线');
    this.log?.info('RVC 编辑音高已导出', { id, frames });
    return {
      name: 'f0-edit.csv', csv, frames, frameRate: 100,
      durationSec: Number((frames / 100).toFixed(3)), savedPath: target,
    };
  }

  /**
   * 面板「一键母带」：以最近一条成品为源，按 -14 / -16 / -23 LUFS 另存一条。
   * 不覆盖任何已有文件；`session.masters` 只追加，最多留 3 条。
   */
  private async masterFromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    const targetLufs = Number(raw.targetLufs);
    if (![-14, -16, -23].includes(targetLufs)) {
      throw new RvcError('param', '母带只支持 -14 / -16 / -23 LUFS 三档');
    }
    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    const working = workingOutputPath(session);
    const source = session.outputs.find((item) => item.path === working) ?? session.outputs[session.outputs.length - 1];
    if (!source) throw new RvcError('param', '这个会话还没有成品，先混一次再母带');
    const input = join(dir, source.path);
    if (!existsSync(input)) throw new RvcError('param', '最近一次成品文件不在了，请重新混音');

    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }

    // 编号取已有最大值 +1：母带全部保留后，也不会覆盖同名文件。
    const next = (session.masters ?? []).reduce((max, item) => {
      const match = /^out\/master-(\d+)\./.exec(item.path);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0) + 1;
    const rel = `out/master-${next}.${format}`;
    const output = join(dir, rel);
    this.cancelIdle();
    let done;
    try {
      done = await engine.master({ input, output, format, targetLufs, ceilingDb: -1 });
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('infer', err instanceof Error ? err.message : String(err));
    }
    const audio = readFileSync(output);
    const now = new Date().toISOString();
    // 母带沿用源成品的曲线快照，点选母带时曲线与它来自的那条成品一致。
    try {
      const srcOps = join(dir, source.path.replace(/\.[a-z0-9]+$/i, '') + '.ops.json');
      if (existsSync(srcOps)) {
        writeFileSync(join(dir, rel.replace(/\.[a-z0-9]+$/i, '') + '.ops.json'), readFileSync(srcOps, 'utf8'), 'utf8');
      }
    } catch { /* 快照复制失败不影响母带 */ }
    session.masters = [...(session.masters ?? []), {
      format, path: rel, at: now, ...done.loudness,
      ...(typeof source.pitch === 'number' ? { pitch: source.pitch } : {}),
    }];
    // 母带也全部保留，供结果编辑里逐条对比。
    session.updatedAt = now;
    writeSession(this.opts.dataDir, id, session);
    this.activeSession = id;
    this.lastMaster = {
      at: Date.now(), ms: done.ms, bytes: audio.length, savedPath: output, format,
      ...done.loudness,
    };
    this.log?.info('RVC 母带完成', { id, targetLufs, outputLufs: done.loudness.outputLufs, ms: done.ms });
    return { $binary: { mime: format === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') } };
  }

  /** 会话的 `out/f0.csv`：没有或比分轨旧就重跑一次 RMVPE；只读、不改 conv。 */
  private async ensureF0Csv(
    dir: string,
    session: RefineSession,
  ): Promise<{ path: string; cached: boolean }> {
    const stem = join(dir, session.stems.vocals);
    if (!existsSync(stem)) throw new RvcError('param', '会话缺少人声分轨，请重新翻唱一次');
    const csv = join(dir, 'out', 'f0.csv');
    let cached = false;
    try {
      cached = existsSync(csv) && statSync(csv).mtimeMs >= statSync(stem).mtimeMs;
    } catch {
      cached = false;
    }
    if (cached) return { path: csv, cached };
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    try {
      await engine.f0({ input: stem, output: csv });
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('infer', err instanceof Error ? err.message : String(err));
    }
    return { path: csv, cached: false };
  }

  /** 调音面板的编辑曲线（`out/f0-edit.csv`）；没有或为空返回 undefined。 */
  private editF0Curve(_id: string, dir: string): number[] | undefined {
    const path = join(dir, 'out', 'f0-edit.csv');
    try {
      if (!existsSync(path)) return undefined;
      const frames = parseF0Csv(readFileSync(path, 'utf8'));
      return frames.length ? frames.map((frame) => frame.f0) : undefined;
    } catch {
      return undefined;
    }
  }

  /** 面板「音高编辑」：返回逐帧 f0；编辑过就返回编辑版，没有则返回原始分析。 */
  private async editF0FromPanel(id: string): Promise<Record<string, unknown>> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const { path } = await this.ensureF0Csv(dir, session);
    const frames = parseF0Csv(readFileSync(path, 'utf8'));
    const base = frames.map((frame) => frame.f0);
    const edited = this.editF0Curve(id, dir);
    const values = edited ?? base;
    return {
      frameRate: 100,
      durationSec: Number((values.length / 100).toFixed(3)),
      f0: values,
      // 原始检测曲线（未编辑的 out/f0.csv）：面板「还原选中段」按帧写回它。
      base,
      edited: Boolean(edited),
      savedPath: edited ? join(dir, 'out', 'f0-edit.csv') : '',
    };
  }

  /** 面板自动保存的编辑曲线：写到 `out/f0-edit.csv`；`clear` 只删这份编辑文件。 */
  private saveF0EditFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const target = join(dir, 'out', 'f0-edit.csv');
    const opsTarget = join(dir, 'out', 'f0-ops.json');
    // 自动保存时（snapshot: true）同步写进「当前成品」的曲线快照 .ops.json：
    // 每个成品的曲线互相独立，切走再切回来时未重跑的编辑也还在。
    const snapTarget = (() => {
      if (raw.snapshot !== true) return '';
      const working = workingOutputPath(session);
      return working ? join(dir, working.replace(/\.[a-z0-9]+$/i, '') + '.ops.json') : '';
    })();
    const writeSnap = (payload: string): void => {
      if (!snapTarget) return;
      mkdirSync(join(dir, 'out'), { recursive: true });
      const snapTmp = `${snapTarget}.tmp`;
      writeFileSync(snapTmp, payload, 'utf8');
      replaceFileSync(snapTmp, snapTarget);
    };
    if (raw.clear === true) {
      rmSync(target, { force: true });
      rmSync(opsTarget, { force: true });
      // 清空编辑时当前成品快照也写成空列表，避免之后切回来又带回旧曲线。
      writeSnap(serializeOpsFile([]));
      this.log?.info('RVC 音高编辑已还原', { id });
      return { savedPath: '', frames: 0, cleared: true };
    }
    const list = Array.isArray(raw.f0) ? raw.f0 : [];
    if (!list.length) throw new RvcError('param', '没有可保存的 f0 曲线');
    if (list.length > 100 * 60 * 60) throw new RvcError('param', 'f0 曲线太长');
    mkdirSync(join(dir, 'out'), { recursive: true });
    // 调音台的 ops 记录（补丁列表）；空列表视作没有补丁，删掉旧记录，避免下次打开把编辑曲线当基准。
    let opsCount: number | undefined;
    if (Array.isArray(raw.ops)) {
      const ops = normalizeOps(raw.ops);
      opsCount = ops.length;
      if (ops.length) {
        const payload = serializeOpsFile(ops);
        if (payload.length > 8 * 1024 * 1024) throw new RvcError('param', 'ops 记录太长');
        const opsTmp = `${opsTarget}.tmp`;
        writeFileSync(opsTmp, payload, 'utf8');
        replaceFileSync(opsTmp, opsTarget);
        writeSnap(payload);
      } else {
        rmSync(opsTarget, { force: true });
        writeSnap(serializeOpsFile([]));
      }
    }
    const tmp = `${target}.tmp.csv`;
    const lines = ['time,f0'];
    for (let index = 0; index < list.length; index += 1) {
      const value = Number(list[index]);
      lines.push(`${(index / 100).toFixed(3)},${(Number.isFinite(value) && value > 0 ? value : 0).toFixed(3)}`);
    }
    writeFileSync(tmp, `${lines.join('\n')}\n`, 'utf8');
    replaceFileSync(tmp, target);
    this.log?.info('RVC 音高编辑已保存', { id, frames: list.length, ops: opsCount });
    return { savedPath: target, frames: list.length, ...(opsCount === undefined ? {} : { ops: opsCount }) };
  }

  /**
   * 面板「音高体检」：复用 `out/f0.csv`（没有或比分轨旧才重跑 RMVPE），
   * 返回叠加曲线与跑调区间。只读，不改 conv、不改 f0。
   */
  private async pitchFromPanel(id: string): Promise<Record<string, unknown>> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const stem = join(dir, session.stems.vocals);
    const { path: csv, cached } = await this.ensureF0Csv(dir, session);
    const frames = parseF0Csv(readFileSync(csv, 'utf8'));
    const analysis = analyzePitch(frames, 100);
    // 可测音高比例复用同一份 f0.csv 和 stems/vocals.wav，不额外跑 RMVPE；
    // 分轨缺失或格式不支持时静默跳过，不影响原有体检字段。
    let measurableRatio: number | undefined;
    try {
      const wav = readWavMono(readFileSync(stem));
      if (wav) {
        const ratio = measurablePitchRatio(frames, activeFrameMask(wav.samples, wav.sampleRate), 100);
        if (ratio !== null) measurableRatio = Number(ratio.toFixed(3));
      }
    } catch {
      measurableRatio = undefined;
    }
    this.log?.info('RVC 音高体检完成', {
      id, frames: analysis.frames, cached, regions: analysis.regionCount, inTune: analysis.inTuneRatio,
      measurableRatio,
    });
    return { ...analysis, ...(measurableRatio === undefined ? {} : { measurableRatio }), cached, savedPath: csv };
  }

  /** 歌词（LRC）：会话目录或 out 下有就解析，没有或坏了返回空数组，不影响调音。 */
  private sessionLyrics(dir: string): Array<{ t: number; text: string }> {
    for (const rel of ['lyrics.lrc', join('out', 'lyrics.lrc')]) {
      try {
        const path = join(dir, rel);
        if (!existsSync(path)) continue;
        const lines = parseLrc(readFileSync(path, 'utf8'));
        if (lines.length) return lines;
      } catch {
        // 歌词文件坏了只是不显示歌词。
      }
    }
    return [];
  }

  /** 成品生成时记录的音高编辑补丁快照；旧版本成品没有快照返回 null。 */
  private outputOpsFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const rel = typeof args[1] === 'string' ? args[1] : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const known = new Set<string>([
      ...(session.outputs ?? []).map((item) => item.path),
      ...(session.masters ?? []).map((item) => item.path),
    ]);
    if (!rel || !known.has(rel)) throw new RvcError('param', '成品路径无效');
    const snapshot = join(dir, rel.replace(/\.[a-z0-9]+$/i, '') + '.ops.json');
    if (!existsSync(snapshot)) return { ops: null };
    try {
      return { ops: parseOpsFile(readFileSync(snapshot, 'utf8')) };
    } catch {
      return { ops: null };
    }
  }

  /** 调音台数据：会话、时长、原始 / 目标 f0、ops、六层分轨可用性、不哑音域与歌词。 */
  private async mixerDataFromPanel(id: string): Promise<Record<string, unknown>> {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);

    const stem = join(dir, session.stems.vocals);
    const csv = join(dir, 'out', 'f0.csv');
    let fresh = false;
    try {
      fresh = existsSync(csv) && !(existsSync(stem) && statSync(stem).mtimeMs > statSync(csv).mtimeMs);
    } catch {
      fresh = false;
    }
    // 没有或过期的原始曲线才让引擎补算；引擎不可用不拦整页，调音台先画空曲线并带回原因。
    let f0Note = '';
    if (!fresh) {
      try {
        await this.ensureF0Csv(dir, session);
      } catch (err) {
        f0Note = err instanceof Error ? err.message : String(err);
      }
    }
    let raw: number[] = [];
    try {
      if (existsSync(csv)) raw = parseF0Csv(readFileSync(csv, 'utf8')).map((frame) => frame.f0);
    } catch {
      raw = [];
    }
    const edited = this.editF0Curve(id, dir);
    const hasEdit = Boolean(edited && edited.length);
    // ops 文件存在且有补丁时，基准曲线回到 raw（前端用 compose(raw, plan, ops) 重算目标，
    // 避免把已经合成的 f0-edit.csv 再叠一次 ops）；没有 ops 的旧会话仍把编辑曲线当基准。
    let ops: EditOp[] = [];
    try {
      const opsPath = join(dir, 'out', 'f0-ops.json');
      if (existsSync(opsPath)) ops = parseOpsFile(readFileSync(opsPath, 'utf8'));
    } catch {
      ops = [];
    }
    const basePlan = ops.length ? raw : (hasEdit ? edited! : raw);
    const editedNow = ops.length > 0 || hasEdit;
    const frames = Math.max(raw.length, basePlan.length);
    const pad = (values: number[]) => (values.length === frames
      ? values
      : Array.from({ length: frames }, (_, index) => values[index] ?? 0));
    const rawOut = pad(raw);
    const planOut = pad(basePlan);
    const durationSec = Math.max(Number(session.source.durationSec) || 0, frames / 100);

    const existsIn = (rel: string) => Boolean(rel) && existsSync(join(dir, rel));
    const layers = MIXER_LAYERS.map((layer) => {
      const resolved = resolveMixerLayer(session.stems, layer, existsIn);
      return { id: layer, available: Boolean(resolved), path: resolved?.rel ?? '' };
    });

    const voice = session.engine.voice || this.opts.cfg.voice || '';
    const tableView = voice
      ? readHoarseTable(this.opts.dataDir, voice, this.voicesDir)
      : { table: [...HOARSE_DEFAULT], source: 'default' as const };
    const range = singableRange(tableView.table);
    // 音域带是音色实际唱出来的 MIDI（结果音高）；会话 f0 是原调，按已应用的变调换算回去。
    const shift = Math.round(Number(session.converted.defaults.pitch) || 0);

    return {
      session: {
        id: session.id,
        voice,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        durationSec,
        autoKey: session.autoKey ?? null,
        mix: session.mix,
        engine: session.engine,
        source: {
          name: session.source.name ?? '',
          file: session.source.file ?? '',
          format: session.source.format ?? '',
        },
        defaults: session.converted.defaults,
        workingOutput: workingOutputPath(session),
      },
      frameRate: 100,
      durationSec,
      f0: { raw: rawOut, plan: planOut },
      edited: editedNow,
      ops,
      layers,
      singable: {
        lowMidi: range.lowMidi - shift,
        highMidi: range.highMidi - shift,
        baseLowMidi: range.lowMidi,
        baseHighMidi: range.highMidi,
        shift,
        source: tableView.source,
      },
      lyrics: this.sessionLyrics(dir),
      outputs: session.outputs,
      masters: session.masters ?? [],
      f0Note,
    };
  }

  /** 记住一份频谱矩阵；超过上限丢掉最早的一层。 */
  private rememberMixerSpec(key: string, spec: Omit<MixerSpecDone, 'ms'>): void {
    this.mixerSpecCache.set(key, spec);
    while (this.mixerSpecCache.size > MIXER_SPEC_CACHE_MAX) {
      const oldest = this.mixerSpecCache.keys().next().value;
      if (oldest === undefined) break;
      this.mixerSpecCache.delete(oldest);
    }
  }

  /**
   * 调音台频谱：`layer` 是六层之一（orig / inst / vocals / lead / back / dry），
   * 旧会话缺层按 src/mixer.ts 的顶替关系回退；矩阵按分轨指纹缓存在内存里。
   */
  private async mixerSpecFromPanel(args: unknown[]): Promise<Record<string, unknown>> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const requested = typeof args[1] === 'string' ? args[1] : '';
    const layer = (MIXER_LAYERS as readonly string[]).includes(requested) ? requested as MixerLayerId : null;
    if (!layer) throw new RvcError('param', `未知的频谱图层：${requested || '(空)'}`);
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const resolved = resolveMixerLayer(session.stems, layer, (rel) => existsSync(join(dir, rel)));
    if (!resolved) throw new RvcError('param', `这个会话没有「${layer}」这一轨`);
    const full = join(dir, resolved.rel);
    let key = '';
    try {
      const info = statSync(full);
      key = `${full}|${Math.round(info.mtimeMs)}|${info.size}`;
    } catch {
      throw new RvcError('param', `分轨文件不存在：${resolved.rel}`);
    }
    const cached = this.mixerSpecCache.get(key);
    if (cached) {
      // 命中后挪到队尾，保持 LRU 顺序。
      this.mixerSpecCache.delete(key);
      this.mixerSpecCache.set(key, cached);
      return { layer, from: resolved.from, cached: true, ms: 0, ...cached };
    }
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    let done: MixerSpecDone;
    try {
      done = await engine.mixerSpec({ path: full });
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('infer', err instanceof Error ? err.message : String(err));
    }
    const spec = {
      bins: done.bins,
      midiLow: done.midiLow,
      binsPerSemitone: done.binsPerSemitone,
      frames: done.frames,
      frameRate: done.frameRate,
      durationSec: done.durationSec,
      format: done.format,
      data: done.data,
    };
    this.rememberMixerSpec(key, spec);
    this.log?.info('RVC 调音台频谱完成', { id, layer, from: resolved.from, frames: done.frames, ms: done.ms });
    return { layer, from: resolved.from, cached: false, ms: done.ms, ...spec };
  }

  /**
   * 调音台伴奏：把会话的伴奏（叠加和声×backGain）按 shift 个半音移调并缓存成
   * `<会话>/out/mixer-accomp-p<shift>.wav` / `m<shift>.wav`；同一移调重复请求直接回同一份文件。
   */
  private async mixerAccompFromPanel(args: unknown[]): Promise<Record<string, unknown>> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const requested = args[1] !== null && typeof args[1] === 'object' ? Number(raw.shift) : Number(args[1]);
    const shift = Number.isFinite(requested) ? Math.min(12, Math.max(-12, Math.round(requested))) : 0;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const instRel = session.stems.inst ?? '';
    const inst = instRel ? join(dir, instRel) : '';
    if (!inst || !existsSync(inst)) throw new RvcError('param', '这个会话缺少伴奏分轨，无法移调伴奏');
    const backRel = session.stems.back ?? '';
    const back = backRel && existsSync(join(dir, backRel)) ? join(dir, backRel) : '';
    const backGain = session.mix.backGain ?? 0.4;
    const gainTag = Math.round(Math.min(1, Math.max(0, backGain)) * 100);
    const output = join(dir, 'out', `mixer-accomp-${shift >= 0 ? `p${shift}` : `m${-shift}`}-g${gainTag}.wav`);
    const cached = existsSync(output);
    if (!cached) {
      const engine = this.engine;
      if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
      if (!engine.ready()) {
        await this.ensureReady();
        if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
      }
      mkdirSync(join(dir, 'out'), { recursive: true });
      try {
        await engine.mixerAccomp({
          inst,
          back,
          backGain,
          shift,
          output,
        });
      } catch (err) {
        if (err instanceof RvcError) throw err;
        throw new RvcError('infer', err instanceof Error ? err.message : String(err));
      }
    }
    const data = readFileSync(output);
    this.log?.info('RVC 调音台伴奏移调', { id, shift, cached });
    return {
      shift,
      cached,
      $file: {
        mime: 'audio/wav',
        path: output,
        bytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      },
    };
  }

  /**
   * 调音台手动伴奏移调：把 `accShift`（半音，-12..12）写进会话 `mix.accShift`，
   * 试听（合成人声 / 乐器音）与后续重跑 / 重新混音都按它移伴奏；传 null 表示恢复自动匹配（删掉该字段）。
   */
  private mixerAccShiftFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const value = raw.accShift;
    if (value === null || value === undefined || value === 'auto') {
      delete session.mix.accShift;
    } else {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new RvcError('param', '伴奏移调必须是数字');
      session.mix.accShift = Math.max(-12, Math.min(12, Math.round(n)));
    }
    session.updatedAt = new Date().toISOString();
    writeSession(this.opts.dataDir, id, session);
    return { ok: true, accShift: session.mix.accShift ?? null };
  }

  /** 调音台「听分轨」：把某一层（按顶替链解析后的实际文件）以 `$file` 交给浏览器解码试听。 */
  private mixerStemFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const requested = typeof args[1] === 'string' ? args[1] : '';
    const layer = (MIXER_LAYERS as readonly string[]).includes(requested) ? requested as MixerLayerId : null;
    if (!layer) throw new RvcError('param', `未知的分轨：${requested || '(空)'}`);
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const resolved = resolveMixerLayer(session.stems, layer, (rel) => existsSync(join(dir, rel)));
    if (!resolved) throw new RvcError('param', `这个会话没有「${layer}」这一轨`);
    const full = join(dir, resolved.rel);
    const data = readFileSync(full);
    return {
      layer,
      from: resolved.from,
      $file: {
        mime: 'audio/wav',
        path: full,
        bytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      },
    };
  }

  /**
   * 调音台「合成人声」试听：按当前目标 f0 曲线局部渲染一段合成人声（vocOnly，不混伴奏），
   * 写 `tmp/` 临时 WAV，不改会话、不进成品清单；返回 `$file` 交给浏览器解码播放，
   * 伴奏由浏览器播放层单独叠加并实时调音量。
   */
  private async mixerPhraseFromPanel(args: unknown[]): Promise<Record<string, unknown>> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const stem = join(dir, session.stems.vocals);
    if (!existsSync(stem)) throw new RvcError('param', '这个会话缺少干声分轨，无法渲染试听');
    const duration = Number(session.source.durationSec) || 0;
    const rawStart = Number(raw.start);
    const rawEnd = Number(raw.end);
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) throw new RvcError('param', '试听区间无效');
    const start = Math.max(0, Math.min(rawStart, duration));
    let end = Math.max(start, Math.min(rawEnd, duration));
    if (end - start < 0.1) throw new RvcError('param', '试听区间至少 0.1 秒');
    if (end - start > 20) end = start + 20;
    const key = raw.key === undefined
      ? Math.round(Number(session.converted.defaults.pitch) || 0)
      : Math.round(Number(raw.key) || 0);
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    // f0 曲线优先用前端传来的目标曲线（含未落盘改动）；没有时退回编辑曲线 / 原始检测。
    let curve: number[] = [];
    if (Array.isArray(raw.f0Curve) && raw.f0Curve.length) {
      curve = raw.f0Curve.slice(0, 100 * 60 * 60).map((value) => {
        const hz = Number(value);
        return Number.isFinite(hz) && hz > 0 ? hz : 0;
      });
    } else {
      const edited = this.editF0Curve(id, dir);
      if (edited && edited.length) curve = edited;
      else {
        try {
          const csv = join(dir, 'out', 'f0.csv');
          if (existsSync(csv)) curve = parseF0Csv(readFileSync(csv, 'utf8')).map((frame) => frame.f0);
        } catch {
          curve = [];
        }
      }
    }
    const inst = join(dir, session.stems.inst);
    const back = session.stems.back ? join(dir, session.stems.back) : '';
    const manualAcc = typeof session.mix.accShift === 'number' && Number.isFinite(session.mix.accShift)
      ? Math.max(-12, Math.min(12, Math.round(session.mix.accShift)))
      : null;
    const accShift = manualAcc !== null ? manualAcc : backingShift(key) - (session.autoKey?.backingShift ?? 0);
    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const output = join(tmpDir, `mixer-phrase-${randomUUID()}.wav`);
    const defaults = session.converted.defaults;
    const requestedVoice = typeof raw.voice === 'string' ? raw.voice.trim() : '';
    try {
      await engine.mixerPhrase({
        stem,
        inst: existsSync(inst) ? inst : '',
        back: back && existsSync(back) ? back : '',
        backGain: session.mix.backGain ?? 0.4,
        // 试听可以先用调音台里当前选中的音色（未重新翻唱前也能听效果）
        voice: requestedVoice || session.engine.voice || this.opts.cfg.voice || '',
        startSec: start,
        endSec: end,
        f0Curve: curve,
        pitch: key,
        indexRate: defaults.indexRate,
        protect: defaults.protect,
        accShift,
        // 只渲染合成人声；伴奏由调音台浏览器播放层单独叠加，便于播放中实时调伴奏音量。
        vocOnly: true,
        output,
        ...this.requestToggles(),
      });
    } catch (err) {
      rmSync(output, { force: true });
      if (err instanceof RvcError) throw err;
      throw new RvcError('infer', err instanceof Error ? err.message : String(err));
    }
    if (this.lastMixerPhraseFile && this.lastMixerPhraseFile !== output) {
      rmSync(this.lastMixerPhraseFile, { force: true });
    }
    this.lastMixerPhraseFile = output;
    const bytes = readFileSync(output);
    this.log?.info('RVC 调音台试听渲染', {
      id, start: Number(start.toFixed(2)), end: Number(end.toFixed(2)), key, accShift, bytes: bytes.length,
    });
    return {
      start: Number(start.toFixed(3)),
      end: Number(end.toFixed(3)),
      key,
      accShift,
      $file: {
        mime: 'audio/wav',
        path: output,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    };
  }

  /** 调音台左侧栏：只读列出会话摘要（最近翻唱），不改 activeSession。 */
  private mixerSessionsFromPanel(): Record<string, unknown> {
    return { sessions: listSessions(this.opts.dataDir) };
  }

  /**
   * 调音台保活：只在引擎已经就绪且未被手动停止时续约，不主动拉起引擎。
   * 调音台页面每 45 秒续一次（租约 90 秒）；关闭时传 false 立即恢复 idleMinutes 回收。
   */
  private mixerKeepAliveFromPanel(args: unknown[]): Record<string, unknown> {
    const active = args[1] !== false;
    if (!active) {
      this.mixerLeaseUntil = 0;
      this.armIdle();
      return { ok: true, holding: false };
    }
    const engine = this.engine;
    if (!engine?.ready() || this.engineHeld || this.stopped) {
      return { ok: true, holding: false };
    }
    this.mixerLeaseUntil = Date.now() + 90_000;
    this.armIdle();
    return { ok: true, holding: true, until: this.mixerLeaseUntil };
  }

  /**
   * 调音台「不哑音域」：按指定音色（缺省用会话音色）的沙哑度表算连续不哑音域，
   * 并按会话已应用的变调换算到原调 f0 坐标；调音台切换权重时用它刷新蓝色音域带。
   */
  private mixerRangeFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const requested = typeof args[1] === 'string' ? args[1].trim() : '';
    const voice = requested || session.engine.voice || this.opts.cfg.voice || '';
    const view = voice
      ? readHoarseTable(this.opts.dataDir, voice, this.voicesDir)
      : { table: [...HOARSE_DEFAULT], source: 'default' as const };
    const range = singableRange(view.table);
    const shift = Math.round(Number(session.converted.defaults.pitch) || 0);
    return {
      voice,
      singable: {
        lowMidi: range.lowMidi - shift,
        highMidi: range.highMidi - shift,
        baseLowMidi: range.lowMidi,
        baseHighMidi: range.highMidi,
        shift,
        source: view.source,
      },
    };
  }

  /**
   * 面板 A/B：按 `session.outputs` / `session.masters` 下标把成品交给浏览器
   * （`$file` 由宿主校验并流式返回，不在 JSON 里塞 base64）。只允许读本会话已登记的文件。
   */
  private audioFromPanel(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const index = Number(args[1]);
    const kind = args[2] === 'master' ? 'master' : args[2] === 'prev' ? 'prev' : 'output';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const list = kind === 'master' ? session.masters ?? [] : session.outputs;
    const output = Number.isInteger(index) ? list[index] : undefined;
    if (!output) throw new RvcError('param', `成品序号无效：${String(args[1] ?? '')}`);
    let rel = output.path;
    if (kind === 'prev') {
      // 上一版（覆盖前备份）：.prev.<格式>，只留一代；格式变了按扩展名找。
      const base = outputBase(output.path);
      rel = ['wav', 'mp3'].map((ext) => `${base}.prev.${ext}`).find((item) => existsSync(join(dir, item))) ?? '';
      if (!rel) throw new RvcError('param', '这一条还没有上一版可对比');
    }
    const full = join(dir, rel);
    if (!existsSync(full)) throw new RvcError('param', '成品文件不存在，可能已被清理');
    const data = readFileSync(full);
    return {
      $file: {
        mime: rel.toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav',
        path: full,
        bytes: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
      },
    };
  }

  private async outputMp3FromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const index = Number(args[1]);
    const kind = args[2] === 'master' ? 'master' : 'output';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const list = kind === 'master' ? session.masters ?? [] : session.outputs;
    const output = Number.isInteger(index) ? list[index] : undefined;
    if (!output) throw new RvcError('param', `成品序号无效：${String(args[1] ?? '')}`);
    const full = join(dir, output.path);
    if (!existsSync(full)) throw new RvcError('param', '成品文件不存在，可能已被清理');
    if (output.format === 'mp3') {
      const data = readFileSync(full);
      return { $binary: { mime: 'audio/mpeg', base64: data.toString('base64') } };
    }
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const tmpDir = join(this.opts.dataDir, 'tmp');
    mkdirSync(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `mp3-${randomUUID()}.mp3`);
    try {
      await engine.encode({ input: full, output: tmp, format: 'mp3' });
      const data = readFileSync(tmp);
      return { $binary: { mime: 'audio/mpeg', base64: data.toString('base64') } };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private async peaksFromPanel(id: string): Promise<unknown> {
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    try {
      return await readPeaks(this.opts.dataDir, engine, id);
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
  }

  /** 面板「重做/还原段落」：都跑一次模型并混出新成品，只是音频来源不同。 */
  private async segmentFromPanel(args: unknown[], mode: 'redo' | 'revert'): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const segmentId = typeof raw.segmentId === 'string' ? raw.segmentId : '';
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    let session: RefineSession;
    let segment;
    let modelMs = 0;
    try {
      if (mode === 'redo') {
        const result = await redoSegment(this.opts.dataDir, engine, id, segmentId, {
          pitch: raw.pitch === undefined ? undefined : Number(raw.pitch),
          indexRate: raw.indexRate === undefined ? undefined : Number(raw.indexRate),
          protect: raw.protect === undefined ? undefined : Number(raw.protect),
          ...this.requestToggles(),
          ...parseRequestToggles(raw),
        });
        session = result.session;
        segment = result.segment;
        modelMs = result.done.ms;
      } else {
        const result = await revertSegment(this.opts.dataDir, engine, id, segmentId, this.requestToggles());
        session = result.session;
        segment = result.segment;
      }
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    this.activeSession = id;
    const { audio, done, path } = await this.mixSession(id, session, {
      format,
      vocalGainDb: session.mix.vocalGainDb,
      instGainDb: session.mix.instGainDb,
      fadeInSec: session.mix.fadeInSec,
      fadeOutSec: session.mix.fadeOutSec,
      withBgm: session.mix.withBgm !== false,
      clipMode: session.mix.clipMode ?? this.clipMode(),
      // 同选段重跑：成品变调记整首 conv.wav 的变调，段落自己的变调留在 segment.params 里。
      pitch: Math.round(Number(session.converted.defaults.pitch) || 0),
    }, true);
    this.lastRange = {
      at: Date.now(), ms: modelMs + done.ms, bytes: audio.length, savedPath: path,
      format, start: segment.start, end: segment.end, pitch: segment.params.pitch,
    };
    this.log?.info(mode === 'redo' ? 'RVC 段落重做完成' : 'RVC 段落还原完成', {
      id, segment: segment.id, ms: modelMs,
    });
    return { $binary: { mime: format === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') } };
  }

  /**
   * 面板「回到这次之前」：把选中的这次选段重跑及之后的所有重跑，
   * 按时间倒序逐条按备份写回，再混一次音交给面板。
   */
  private async rangeRevertToFromPanel(args: unknown[]): Promise<unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const segmentId = typeof raw.segmentId === 'string' ? raw.segmentId : '';
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const format = raw.format === 'mp3' ? 'mp3' : 'wav';
    let session: RefineSession;
    let restored: string[] = [];
    let skipped: string[] = [];
    try {
      const result = await revertRangesTo(this.opts.dataDir, engine, id, segmentId);
      session = result.session;
      restored = result.restored;
      skipped = result.skipped;
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    this.activeSession = id;
    const { audio, done, path } = await this.mixSession(id, session, {
      format,
      vocalGainDb: session.mix.vocalGainDb,
      instGainDb: session.mix.instGainDb,
      fadeInSec: session.mix.fadeInSec,
      fadeOutSec: session.mix.fadeOutSec,
      withBgm: session.mix.withBgm !== false,
      clipMode: session.mix.clipMode ?? this.clipMode(),
      pitch: Math.round(Number(session.converted.defaults.pitch) || 0),
    }, true);
    this.lastRange = {
      at: Date.now(), ms: done.ms, bytes: audio.length, savedPath: path,
      format, start: 0, end: session.source.durationSec, pitch: session.converted.defaults.pitch,
    };
    this.log?.info('RVC 重跑历史已还原', { id, restored: restored.length, skipped: skipped.length });
    return { $binary: { mime: format === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: audio.toString('base64') } };
  }

  /** 段落级元数据操作（静音/切分/合并）：只改 session.json，不碰音频。 */
  private segmentEdit(method: string, args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
    const segmentId = typeof raw.segmentId === 'string' ? raw.segmentId : '';
    try {
      if (method === 'segmentMute') muteSegment(this.opts.dataDir, id, segmentId, Boolean(raw.muted));
      else if (method === 'segmentCut') cutSegment(this.opts.dataDir, id, segmentId, Number(raw.atSec));
      else mergeSegments(this.opts.dataDir, id, segmentId);
    } catch (err) {
      if (err instanceof RvcError) throw err;
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    this.activeSession = id || this.activeSession;
    return this.refineState(id);
  }

  /**
   * 面板「结果编辑」：会话列表 + 当前会话的混音参数。
   * `files` 把成品（混音 + 母带）按时间排成一份清单，面板据此做成品选择。
   */
  private refineState(id = '', listOnly = false): Record<string, unknown> {
    const sessions = listSessions(this.opts.dataDir);
    const has = (value: string): boolean => sessions.some((s) => s.id === value);
    const wanted = listOnly
      ? ''
      : id && has(id)
        ? id
        : this.activeSession && has(this.activeSession) ? this.activeSession : sessions[0]?.id ?? '';
    // 面板选中的会话就是「正在用的」：清理时跳过它，避免刚调好参数就被删。
    this.activeSession = wanted || null;
    const session = wanted ? readSession(this.opts.dataDir, wanted) : null;
    // 老会话（P1 只存过 range 记录）在这里补一次段落网格；写失败不影响展示。
    if (session && ensureSegments(session)) {
      try { writeSession(this.opts.dataDir, wanted, session); } catch { /* 只读展示 */ }
    }
    return {
      root: sessionsRoot(this.opts.dataDir),
      keep: this.opts.cfg.keepStems !== false,
      days: this.opts.cfg.sessionDays,
      maxGb: this.opts.cfg.sessionMaxGb,
      active: this.activeSession,
      sessions,
      session,
      files: session && wanted ? this.outputFiles(wanted, session) : [],
    };
  }

  /** 成品清单：混音与母带合在一起按时间升序；`index` 是各自数组里的下标，`num` 取文件名里的稳定编号。 */
  private outputFiles(id: string, session: RefineSession): Array<{
    kind: 'output' | 'master';
    index: number;
    num: number;
    format: string;
    path: string;
    at: string;
    bytes: number;
    mediaKind?: 'cover' | 'clean';
    targetLufs?: number;
    pitch?: number;
    working?: boolean;
    prev?: boolean;
  }> {
    const dir = sessionDir(this.opts.dataDir, id);
    if (!dir) return [];
    const size = (rel: string): number => {
      const full = join(dir, rel);
      try { return existsSync(full) ? statSync(full).size : 0; } catch { return 0; }
    };
    const numOf = (rel: string, fallback: number): number => {
      const match = /(?:^|\/)[a-z]+-(\d+)\.[a-z0-9]+$/i.exec(rel);
      return match ? Number(match[1]) : fallback;
    };
    const hasPrev = (rel: string): boolean => {
      const base = outputBase(rel);
      return existsSync(join(dir, `${base}.prev.wav`)) || existsSync(join(dir, `${base}.prev.mp3`));
    };
    const working = workingOutputPath(session);
    const files = [
      ...session.outputs.map((item, index) => ({
        kind: 'output' as const, index, num: numOf(item.path, index + 1),
        format: item.format, path: item.path, at: item.at, bytes: size(item.path),
        mediaKind: item.kind,
        ...(item.path === working ? { working: true } : {}),
        ...(hasPrev(item.path) ? { prev: true } : {}),
        ...(typeof item.pitch === 'number' && Number.isFinite(item.pitch) ? { pitch: Math.round(item.pitch) } : {}),
      })),
      ...(session.masters ?? []).map((item, index) => ({
        kind: 'master' as const, index, num: numOf(item.path, index + 1), format: item.format, path: item.path, at: item.at,
        bytes: size(item.path), targetLufs: item.targetLufs,
        // 母带跟随会话当前的成品类型，清唱会话的母带不该标成翻唱。
        mediaKind: (session.mix.withBgm === false ? 'clean' : 'cover') as 'clean' | 'cover',
        ...(typeof item.pitch === 'number' && Number.isFinite(item.pitch) ? { pitch: Math.round(item.pitch) } : {}),
      })),
    ];
    files.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.path.localeCompare(b.path));
    return files;
  }

  /** 切换「当前成品」：之后重跑 / 混音 / 选段重跑覆盖这条；只接受已登记的混音成品路径。 */
  private outputWorking(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const rel = typeof args[1] === 'string' ? args[1] : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    if (!session.outputs.some((item) => item.path === rel)) throw new RvcError('param', '成品不存在或已被删除');
    session.workingOutput = rel;
    session.updatedAt = new Date().toISOString();
    writeSession(this.opts.dataDir, id, session);
    return { session, files: this.outputFiles(id, session) };
  }

  /**
   * 「另存为成品」：把当前成品复制成新编号（当前指针切到新副本），原来的成品保留成冻结快照。
   * 后续重跑 / 重混覆盖的是新副本，不会再动到原版。
   */
  private outputSaveAs(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const working = workingOutputPath(session);
    const source = session.outputs.find((item) => item.path === working);
    if (!source) throw new RvcError('param', '这个会话还没有成品，先重跑改动或重新混音一次');
    const srcFull = join(dir, source.path);
    if (!existsSync(srcFull)) throw new RvcError('param', '当前成品文件不在了，请重新生成一次');
    const prefix = source.kind === 'clean' ? 'clean' : 'mix';
    const next = session.outputs.reduce((max, item) => {
      const match = /^out\/(?:mix|clean)-(\d+)\./.exec(item.path);
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0) + 1;
    const rel = `out/${prefix}-${next}.${source.format}`;
    copyFileSync(srcFull, join(dir, rel));
    // 曲线快照跟着复制一份，新副本选中时曲线与原版一致；.prev 不复制（新副本还没有上一版）。
    try {
      const srcOps = join(dir, `${outputBase(source.path)}.ops.json`);
      if (existsSync(srcOps)) copyFileSync(srcOps, join(dir, `${outputBase(rel)}.ops.json`));
    } catch { /* 快照复制失败不影响成品 */ }
    const at = new Date().toISOString();
    session.outputs.push({
      format: source.format, path: rel, at, kind: source.kind,
      ...(typeof source.pitch === 'number' ? { pitch: source.pitch } : {}),
      ...(typeof source.accShift === 'number' ? { accShift: source.accShift } : {}),
    });
    session.workingOutput = rel;
    session.updatedAt = at;
    writeSession(this.opts.dataDir, id, session);
    this.activeSession = id;
    this.log?.info('RVC 成品另存', { id, from: source.path, to: rel });
    return { session, files: this.outputFiles(id, session) };
  }

  /**
   * 删除一条会话成品（混音或母带）：删音频、曲线快照、上一版备份，再从 session.json 移除。
   * 删的是当前成品时，把当前指针切到剩下成品里最新的一条（都删完则为空，下次重跑新建）。
   */
  private outputDelete(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const kind = args[1] === 'master' ? 'master' : 'output';
    const rel = typeof args[2] === 'string' ? args[2] : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const removeFiles = (path: string): void => {
      const base = outputBase(path);
      for (const name of [path, `${base}.ops.json`, `${base}.prev.ops.json`, `${base}.prev.wav`, `${base}.prev.mp3`]) {
        try { rmSync(join(dir, name), { force: true }); } catch { /* 被占用时留着，不影响记录移除 */ }
      }
    };
    if (kind === 'master') {
      const index = (session.masters ?? []).findIndex((item) => item.path === rel);
      if (index < 0) throw new RvcError('param', '成品不存在或已被删除');
      removeFiles(session.masters![index]!.path);
      session.masters = (session.masters ?? []).filter((_, i) => i !== index);
    } else {
      const index = session.outputs.findIndex((item) => item.path === rel);
      if (index < 0) throw new RvcError('param', '成品不存在或已被删除');
      removeFiles(session.outputs[index]!.path);
      session.outputs = session.outputs.filter((_, i) => i !== index);
      const stillValid = session.outputs.some((entry) => entry.path === session.workingOutput);
      if (!stillValid) {
        const rest = [...session.outputs].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
        session.workingOutput = rest[0]?.path ?? '';
      }
    }
    session.updatedAt = new Date().toISOString();
    writeSession(this.opts.dataDir, id, session);
    this.log?.info('RVC 成品已删除', { id, kind, path: rel });
    return { session, files: this.outputFiles(id, session) };
  }

  /** 保存一份会话成品到翻唱库；面板把歌名/类型传进来，文件复制在后端完成。 */
  private librarySave(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const media = args[1] === 'master' ? 'master' : 'output';
    const index = Number(args[2]);
    const libraryKind: LibraryKind = args[3] === 'clean' ? 'clean' : 'cover';
    const titleArg = typeof args[4] === 'string' ? args[4].trim() : '';
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    const list = media === 'master' ? session.masters ?? [] : session.outputs;
    // 面板传 -1 表示「最近一条」，老版本没传序号时也按最近一条兜底。
    const item = Number.isInteger(index) && index >= 0 ? list[index] : list[list.length - 1];
    if (!item) throw new RvcError('param', media === 'master' ? '这个会话还没有母带' : '这个会话还没有成品');
    const source = join(dir, item.path);
    if (!existsSync(source)) throw new RvcError('param', `文件不在了：${item.path}`);
    const fallback = session.source.name ? session.source.name.replace(/\.[a-z0-9]{1,5}$/i, '') : '未命名';
    const title = titleArg || fallback;
    try {
      const result = saveToLibrary({
        root: this.libraryDir,
        kind: libraryKind,
        title,
        sourcePath: source,
        sessionId: id,
        voice: session.engine.voice,
        mastered: media === 'master',
        durationSec: session.source.durationSec,
        maxBytes: this.libraryMaxBytes(),
      });
      this.log?.info('保存到 RVC 翻唱库', { id, kind: libraryKind, title, duplicate: result.duplicate });
      return { ...result };
    } catch (err) {
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
  }

  private libraryState(): Record<string, unknown> {
    const index = readLibrary(this.libraryDir);
    // 配置是上限的唯一来源：旧索引/旧配置缺字段时按 2 GB 兜底，0 表示不限。
    index.maxBytes = this.libraryMaxBytes();
    // 老索引没有时长：从 WAV 头补一次并写回，面板列表不用每次再算。
    if (backfillDurations(this.libraryDir, index)) writeLibrary(this.libraryDir, index);
    return {
      ...libraryStats(this.libraryDir, index),
      entries: index.entries.map(({ sourceHash: _hash, ...item }) => item),
    };
  }

  /** 翻唱库上限（字节）：配置页与面板同一份 `libraryMaxGb`；0 表示不限。 */
  private libraryMaxBytes(): number {
    const raw = this.opts.cfg.libraryMaxGb;
    const gb = raw === undefined || raw === null ? RVC_DEFAULTS.libraryMaxGb : Number(raw);
    if (!Number.isFinite(gb) || gb <= 0) return 0;
    return Math.round(gb * 1024 * 1024 * 1024);
  }

  /** 列出某个会话的全部成品（混音 + 母带），保存到库时选版本用；不改当前会话。 */
  private sessionFiles(id: string): { files: unknown[] } {
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    return { files: this.outputFiles(id, session) };
  }

  /** 试听：把库里的文件交给浏览器流式读取（`$file`），不用 base64 塞整首；sha256 边读边算。 */
  private async libraryFile(id: string): Promise<Record<string, unknown>> {
    const entry = resolveLibraryFile(this.libraryDir, id);
    return this.fileDescriptor(entry.fullPath);
  }

  /**
   * 在资源管理器里打开一个目录（不新增 HTTP 路由）。
   *
   * 之前用 `execFile('explorer.exe', …)` 且把回调里的错误吞了：宿主进程的 PATH 被裁过或
   * 资源管理器启动失败时，面板只会显示「已打开」，实际什么都不发生。这里改用
   * `%SystemRoot%\explorer.exe` 的绝对路径，并把 spawn 失败抛回面板。
   */
  private openDir(dir: string, what: string): Promise<{ dir: string }> {
    if (process.platform !== 'win32') {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      return new Promise((resolve, reject) => {
        execFile(opener, [dir], (err) => {
          if (err) reject(new RvcError('param', `打开文件夹失败：${err.message}`));
          else resolve({ dir });
        });
      });
    }
    const explorer = join(process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows', 'explorer.exe');
    if (!existsSync(explorer)) throw new RvcError('param', `找不到资源管理器：${explorer}`);
    return new Promise((resolve, reject) => {
      let settled = false;
      const child = spawn(explorer, [dir], { detached: true, stdio: 'ignore', windowsHide: false });
      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new RvcError('param', `打开资源管理器失败：${err.message}`));
        } else {
          this.log?.warn(`${what}打开后资源管理器报错`, { err: err.message });
        }
      });
      child.once('spawn', () => {
        settled = true;
        child.unref();
        this.log?.info(`打开${what}`, { dir });
        resolve({ dir });
      });
    });
  }

  /** 打开翻唱库所在文件夹。 */
  private libraryOpen(): Promise<{ dir: string }> {
    mkdirSync(this.libraryDir, { recursive: true });
    return this.openDir(this.libraryDir, '翻唱库');
  }

  /** 打开某个翻唱会话的文件夹（最近翻唱列表里每行的「打开文件夹」）。 */
  private sessionOpen(id: string): Promise<{ dir: string }> {
    const dir = sessionDir(this.opts.dataDir, id);
    if (!dir || !readSession(this.opts.dataDir, id)) {
      throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    }
    return this.openDir(dir, '翻唱会话');
  }

  /** 打开最近翻唱的总目录（所有会话都在这里）。 */
  private sessionsOpen(): Promise<{ dir: string }> {
    const root = sessionsRoot(this.opts.dataDir);
    mkdirSync(root, { recursive: true });
    return this.openDir(root, '最近翻唱目录');
  }

  /** 可选分离权重任务：melband（默认）/ karaoke / dereverb。 */
  private modelJob(id: string): { job: FileSetJob | null; files: readonly PinnedFile[]; label: string } {
    if (id === 'karaoke') return { job: this.karaokeJob, files: KARAOKE_FILES, label: '拆主唱' };
    if (id === 'dereverb') return { job: this.dereverbJob, files: DERVERB_FILES, label: '去混响' };
    return { job: this.melbandJob, files: MELBAND_FILES, label: '高质量分离' };
  }

  /** 开始下载可选分离权重（面板点「下载」或切到对应档时调用）；进度走 state。<id>。 */
  private downloadSeparator(id = 'melband'): Record<string, unknown> {
    void this.modelJob(id).job?.install();
    return this.status();
  }

  private cancelSeparator(id = 'melband'): Record<string, unknown> {
    this.modelJob(id).job?.cancel();
    return this.status();
  }

  /** 卸载可选分离权重；只删这一档，不动默认 Inst_HQ_3。 */
  private removeSeparator(id = 'melband'): Record<string, unknown> {
    const { job, files, label } = this.modelJob(id);
    if (job?.status().phase === 'working') {
      throw new RvcError('param', `正在下载${label}权重，先点「取消」再卸载`);
    }
    for (const file of files) {
      for (const target of [join(this.uvrDir, file.path), join(this.uvrDir, `${file.path}.partial`)]) {
        if (existsSync(target)) rmSync(target, { force: true });
      }
    }
    this.log?.info('卸载分离权重', { id, dir: this.uvrDir });
    return this.status();
  }

  private libraryDelete(id: string): Record<string, unknown> {
    try {
      deleteLibraryEntry(this.libraryDir, id);
      return this.libraryState();
    } catch (err) {
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
  }

  /** 失败记录的完整说明：阶段 + 可能原因 + 下一步；事件与 `rvc_status` 共用。 */
  private autoSingFailureLine(failure: AutoSingFailure): string {
    const info = AUTO_SING_STAGE[failure.stage];
    const details = failure.detail ? ` Details: ${failure.detail}` : '';
    return `I couldn't finish the cover of "${failure.title}" — it failed at ${info.label} step. ${info.cause} ${info.action}${details}`;
  }

  /** 记下最近一次自动生成失败，并推一条播放事件；调用方负责只在当前代次上报。 */
  private recordAutoSingFailure(stage: AutoSingStage, title: string, error: unknown): void {
    const failure: AutoSingFailure = {
      at: Date.now(),
      title: title || this.autoSingQuery || 'a song',
      stage,
      detail: failureDetail(error),
    };
    this.lastAutoSingFailure = failure;
    this.log?.warn('桌宠点歌：自动生成失败', { stage: failure.stage, title: failure.title, err: failure.detail });
    this.pushPlayback(this.autoSingFailureLine(failure), 'debounce');
  }

  /** 播放状态给模型看：正在播 / 正在准备 / 最近一次自动生成失败 / 没在播。 */
  private playbackStatus(): string {
    const current = this.playback;
    if (current) {
      const elapsed = Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000));
      const total = current.durationSec > 0 ? ` of ${clock(current.durationSec)}` : '';
      const label = this.playbackLabel(current.kind);
      return `currently playing "${current.title}" (${label}), ${clock(elapsed)}${total} elapsed`;
    }
    if (this.autoSingBusy) {
      return `preparing "${this.autoSingQuery || 'a song'}" in the background; nothing is playing yet`;
    }
    if (this.lastAutoSingFailure) return this.autoSingFailureLine(this.lastAutoSingFailure);
    return 'nothing is playing';
  }

  /** 语音条附件：把成品整理成聊天插件可直接语音条发送的 WAV；准备失败只记日志。 */
  private async voiceBarBlobs(sourcePath: string, label: string): Promise<BlobInput[]> {
    let parts: VoiceBarPart[] | null = null;
    try {
      parts = await prepareVoiceBarFile(sourcePath, {
        ffmpeg: this.ffmpeg?.bins().ffmpeg ?? 'ffmpeg',
        tmpDir: join(this.opts.dataDir, 'tmp'),
      });
    } catch (err) {
      this.log?.warn('语音条附件准备失败', { path: sourcePath, err: err instanceof Error ? err.message : String(err) });
      return [];
    }
    if (!parts?.length) return [];
    const total = parts.length;
    const name = safeSongName(label).slice(0, 60) || 'rvc-song';
    const blobs: BlobInput[] = parts.map((part) => ({
      bytes: part.wav,
      mime: 'audio/wav',
      name: total > 1 ? `${name}-${part.part}.wav` : `${name}.wav`,
      fallbackText: total > 1
        ? `QQ voice message WAV part ${part.part}/${total} (mono PCM16, within the size limit). When the person asks to send this to QQ as a voice message, pass every part in order to qq_send's voiceFile parameter; keep it as a voice message, not text or a file.`
        : "QQ voice message WAV (within the size limit). When the person asks to send this to QQ as a voice message, pass this handle to qq_send's voiceFile parameter; keep it as a voice message, not text or a file.",
    }));
    this.log?.info('已准备语音条附件', { parts: total, bytes: parts.reduce((sum, part) => sum + part.wav.length, 0), sampleRate: parts[0]?.sampleRate });
    return blobs;
  }

  /** 只在有宿主事件能力时投递；单测的假宿主没有 pushEvent，直接跳过。 */
  private pushPlayback(text: string, trigger: 'debounce' | 'piggyback', blobs?: BlobInput[]): void {
    const host = this.host;
    if (!host || typeof host.pushEvent !== 'function') return;
    void host.pushEvent({
      type: 'rvc.playback',
      source: RVC_ID,
      senderKey: 'rvc.playback',
      ts: new Date().toISOString(),
      text: `[RVC] ${text}`,
      origin: 'internal',
      tags: ['snapshot'],
      ...(blobs?.length ? { blobs } : {}),
    }, { trigger }).catch((err: unknown) => {
      this.log?.warn('RVC 播放状态事件没有送出', { err: err instanceof Error ? err.message : String(err) });
    });
  }

  private playbackLabel(kind: LibraryKind | 'preview'): string {
    return kind === 'clean' ? 'clean vocal' : kind === 'preview' ? 'original preview, not converted' : 'cover';
  }

  /** 记下开始播放；返回代次，结束回调据此决定是否还改状态。 */
  private beginPlayback(title: string, kind: LibraryKind | 'preview', notify: boolean, blobs?: BlobInput[]): number {
    const id = ++this.playbackId;
    this.playback = { id, title, kind, durationSec: 0, startedAt: Date.now() };
    // 成功开播就算这次失败已经翻篇，别让旧原因一直挂在 rvc_status 上。
    this.lastAutoSingFailure = null;
    if (notify) {
      const label = this.playbackLabel(kind);
      this.pushPlayback(`Started playing "${title}" (${label}).`, 'debounce', blobs);
    }
    return id;
  }

  private updatePlaybackDuration(id: number, durationSec: number): void {
    if (this.playback?.id === id) this.playback.durationSec = durationSec;
  }

  private finishPlayback(id: number, reason = 'finished', notify = true): void {
    const current = this.playback;
    if (!current || current.id !== id) return;
    this.playback = null;
    if (notify) this.pushPlayback(`Playback ${reason}: "${current.title}".`, 'debounce');
  }

  /** 新点歌 / 显式停止：先清状态再杀进程，旧 onEnded 不会重复上报。 */
  private stopPlayback(notify: boolean): void {
    const current = this.playback;
    this.playback = null;
    this.playbackId += 1;
    this.songPlayer?.stop();
    if (current && notify) this.pushPlayback(`Stopped "${current.title}".`, 'debounce');
  }

  /** 桌宠点歌：库优先；库里没有就按歌名跑一次 B 站一键翻唱（默认类型读配置），完成后直接播放。 */
  private async rvcSing(args: Record<string, unknown>): Promise<ToolOutcome> {
    const song = typeof args.song === 'string' ? args.song.trim() : '';
    // 显式传了 kind 就以调用为准；没传才用配置里的桌宠默认类型。
    const kind: LibraryKind = args.kind === 'cover' ? 'cover' : args.kind === 'clean' ? 'clean' : this.singKind();
    // source=bilibili 表示用户已经否掉了库里的相近版本，明确要去找原版。
    const source = args.source === 'bilibili' ? 'bilibili' : 'library';
    // 回执 / 播放完成事件附带可直接发 QQ 语音条的 WAV 附件；本机外放默认不生成。
    const forQq = args.forQq === true;
    // 试听：下载 B 站原声直接播放，不分离、不变声、不入库；用户拿不准版本时先听再决定。
    const preview = args.preview === true;
    // 二次确认：已把硬性拦截原因如实告诉用户、用户仍明确要做这一条时传 true。
    const confirm = args.confirm === true;
    // 用户在候选表里点了具体一条：按 BV 号直接下载，不再重新搜索、不再换一首。
    const bvid = typeof args.bvid === 'string' && isBvid(args.bvid.trim()) ? args.bvid.trim() : '';
    // 多 P 合集的分 P：p 从 1 开始，cid 是分 P 的 cid；两者都传时以 cid 为准。
    const rawCid = typeof args.cid === 'number' ? Math.trunc(args.cid) : Number.NaN;
    const rawPage = typeof args.p === 'number' ? Math.trunc(args.p) : Number.NaN;
    const requestedCid = Number.isFinite(rawCid) && rawCid > 0 ? rawCid : 0;
    const requestedPage = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 0;
    // 模型自己定的曲名（看过候选、或用户明确说了怎么叫）：优先于视频标题的自动清洗。
    // 不传就沿用自动清洗结果，所以这里只在模型主动给名字时生效。
    const wantedTitle = typeof args.title === 'string'
      ? args.title.replace(/\s+/g, ' ').trim().slice(0, 80).trim()
      : '';
    const player = this.songPlayer;
    // 再点歌先停上一首与上一次自动翻唱；旧任务的结果不再抢播放条。
    this.singGeneration += 1;
    const generation = this.singGeneration;
    this.stopPlayback(false);
    if (this.autoSingBusy) await this.interruptAutoSing();
    if (!player) return { text: 'Nothing played: the local player is not ready.', failed: true };

    if (!preview && !bvid && source === 'library') {
      const pick = pickSong(this.libraryDir, { song, kind });
      if ('entry' in pick) {
        const full = join(this.libraryDir, pick.entry.file);
        if (!existsSync(full)) {
          return { text: `Found "${pick.entry.title}" in the library, but its file is missing. Save it again from the RVC panel.`, failed: true };
        }
        const id = this.beginPlayback(pick.entry.title, kind, false);
        try {
          const playback = player.playFile(full, { onEnded: () => this.finishPlayback(id) });
          const blobs = forQq ? this.voiceBarBlobs(full, pick.entry.title) : Promise.resolve([]);
          const [{ durationSec }, voiceBlobs] = await Promise.all([playback, blobs]);
          this.updatePlaybackDuration(id, durationSec);
          this.log?.info('桌宠点歌', { title: pick.entry.title, kind, file: pick.entry.file, seconds: durationSec });
          const label = kind === 'clean' ? 'clean vocal, no backing track' : 'cover, with backing track';
          return {
            text: `Playing "${pick.entry.title}" now — ${label}, ${clock(durationSec)} long.`,
            ...(voiceBlobs.length ? { blobs: voiceBlobs } : {}),
          };
        } catch (err) {
          this.finishPlayback(id, 'failed');
          return {
            text: `I found "${pick.entry.title}", but it wouldn't play on this computer: ${err instanceof Error ? err.message : String(err)}.`,
            failed: true,
          };
        }
      }
      // 只是包含关系 / 版本后缀不同：先问清楚，别直接播成另一个版本。
      if ('ambiguous' in pick) return { text: pick.ambiguous.message };
      // 没给歌名就只能说明；给了歌名继续走 B 站兜底。
      if (!song) return { text: pick.issue.message };
    } else if (!bvid && !song) {
      return { text: 'To look for the original on Bilibili, pass the song name in "song".' };
    }
    // 设成「只在翻唱库选取」时，库里没有就到此为止：不搜索、不拉引擎、也不现做一首。
    if (this.libraryOnly()) {
      const name = song || bvid;
      return {
        text: name
          ? `"${name}" is not in the cover library. Pet song requests are set to library only, so I will not search online or make a new cover. Tell the person they can add it in the RVC panel, or turn off "Only pick songs from the cover library" in the RVC settings.`
          : 'Pet song requests are set to library only. Tell the person to save a song in the RVC panel first, or turn off "Only pick songs from the cover library" in the RVC settings.',
      };
    }
    if (!preview && this.job?.phase === 'working') {
      return { text: 'The RVC panel is busy with another conversion. Wait for it to finish, or stop it, then ask again.' };
    }
    if (!preview && !this.biliReady()) {
      this.recordAutoSingFailure('separate', song || bvid, new Error('the vocal-separation model is not installed'));
      return { text: `I cannot make "${song}" automatically: the vocal-separation model is not installed. Ask the person to open the RVC panel and click "install" on the Service page.`, failed: true };
    }
    const query = song.replace(/[《》「」『』]/g, '').trim() || bvid;
    // 没指定 BV 号：只搜索并返回按相似度排序的候选，由模型挑或问用户，不在这里硬挑一条直接开做。
    if (!bvid) {
      let hits: SearchHit[];
      try {
        hits = await this.bili.search(query, 20);
      } catch (err) {
        this.recordAutoSingFailure('download', query, err);
        return { text: `Bilibili search for "${query}" failed: ${err instanceof Error ? err.message : String(err)}. Try again later.`, failed: true };
      }
      if (generation !== this.singGeneration) return { text: 'Cancelled: another song was requested.' };
      // 只对超长候选现查 view：多 P 合集保留可选分 P；单 P 超长也保留为硬拦截候选
      // （标「太长啦」，先问用户：确认后 confirm=true 直接翻唱，不必先试听；想先听就 preview=true）。
      const classified = await classifyOverlongHits(hits, this.bili.view, { keepOverlong: true });
      if (generation !== this.singGeneration) return { text: 'Cancelled: another song was requested.' };
      const skipped = classified.skipped.length;
      const skippedNote = skipped
        ? `\n${both(
          `I left out ${skipped} result${skipped === 1 ? '' : 's'} that ${skipped === 1 ? 'is' : 'are'} too long to use.`,
          `另有 ${skipped} 条超长视频，我没有算进来。`,
        )}`
        : '';
      const decision = pickCandidates(classified.hits, query, 8);
      this.lastBiliCandidates = decision.candidates;
      if (!decision.candidates.length) {
        return { text: `I couldn't find anything for "${query}" on Bilibili. Try another song name later.${skippedNote}` };
      }
      const hint = decision.confident ? '' : `\nScript hint: ${decision.reason}; treat it as a hint, not a decision.`;
      // 试听模式：拿不准 / 被硬性拦截的候选（partial / 教程 / 切片 / 超长等）都可以听，原样全部列出。
      if (preview) {
        return {
          text: `Here are the Bilibili results for "${query}", best match first, for a preview listen (no cover is made):\n${candidateLines(decision.candidates)}${skippedNote}${hint}\nDecide with the person which one they want to hear; any result can be auditioned, including ones marked with blocking warnings such as partial, tutorial/accompaniment/clip, under a minute or too long. Then call rvc_sing again with the same song, preview=true and bvid set to it. If the result is a multi-part collection, call with preview=true and that bvid but no p first to get its part list, then with p (1-based) or cid. I will download the original audio and play it through the speakers without separating or converting.`,
        };
      }
      // 硬风险的候选必须由人确认：说明原因 + 问用户；确认后带 confirm=true，或先 preview=true 试听。
      const safe = decision.candidates.filter((hit) =>
        !(hit.warnings ?? []).some((warning) => isBlockingWarning(warning)));
      if (!safe.length) {
        return {
          text: `Everything I found for "${query}" is a partial clip, tutorial, accompaniment or otherwise not the song itself, so I didn't pick one.${skippedNote}\nResults (do not auto-start any of these):\n${candidateLines(decision.candidates)}\nEach note explains what is wrong and includes the exact plain phrase to say to the person. Tell the person the reason in friendly everyday words, then ask whether they still want it. Only after they explicitly confirm they still want it, call rvc_sing again with the same song, that bvid and confirm=true to make the cover — they do NOT need to listen first. Listening is optional: if they want to hear the original first, call again with that bvid and preview=true (no cover, plays the original). Never start one of these without the person's confirmation.`,
        };
      }
      return {
        text: `Here are the Bilibili results for "${query}", best match first. Each line says how well the title matches and what to watch out for:\n${candidateLines(decision.candidates)}${skippedNote}${hint}\nDecide from the person's request and the conversation. A result with a blocking warning (partial, bad-title, clickbait, short, missing-qualifier or overlong) must never be auto-started: explain the reason to the person in plain, friendly words first (for example "标题只是包含歌名，可能不是同一首歌" / "标题看着像伴奏、教程或片段" / "标题像标题党" / "视频不到一分钟，像片段" / "太长啦" / "少了你要的歌手或版本"), then ask whether they still want it. Only if they explicitly confirm they still want it, call rvc_sing again with that bvid and confirm=true — that is enough, they do NOT need to listen first. Listening is optional: if they want to hear the original first, call again with that bvid and preview=true. If one result is clearly the song they meant and has no blocking warning, call rvc_sing again with that bvid right away. If several versions or artists could fit, show 2-4 numbered options and ask which one. If a result is described as a multi-part collection, call rvc_sing again with the same bvid but no p to get its part list, then call once more with bvid and p (1-based) or cid to download just that part.`,
      };
    }
    // 已经选定了具体一条：按 BV 号直接下载，不再重新搜索。
    // 上一次搜索里标了硬风险的候选（partial / 教程 / 切片等）不允许借 bvid 绕过；
    // 试听只下载原声、二次确认（confirm）是用户明确点头，这两种情况都不拦。
    const known = this.lastBiliCandidates.find((hit) => hit.bvid === bvid);
    const blocked = preview || confirm
      ? []
      : (known?.warnings ?? []).filter((warning) => isBlockingWarning(warning));
    if (blocked.length) {
      const reasons = blocked
        .map((warning) => `${warning}: ${warningText(warning)}; say to the person: "${warningZh(warning)}"`)
        .join(' | ');
      const extra = requestedPage ? ` and p ${requestedPage}` : '';
      return {
        text: `That Bilibili result is marked ${blocked.join(', ')}, so it isn't safe to auto-start (${reasons}). Tell the person why in plain, friendly words and ask whether they still want it. Only if they explicitly confirm they still want it, call rvc_sing again with the same song, bvid ${bvid}${extra} and confirm=true — that is enough, they do NOT need to listen first. Listening is optional: if they would like to hear the original first, call again with bvid ${bvid} and preview=true.`,
      };
    }
    // 多 P 合集：先拿分 P 列表。优先用上次搜索缓存的，没有再查一次 view；
    // 查不到（网络 / 限流）时按单 P 继续，不阻断用户明确选定的 bvid。
    let pages: BiliPage[] | undefined = known?.pages;
    if (!pages?.length && this.bili.view) {
      try {
        pages = (await this.bili.view(bvid)).pages;
      } catch {
        pages = undefined;
      }
    }
    let chosenCid = requestedCid;
    let chosenPage: BiliPage | undefined;
    if (!chosenCid && !requestedPage && (pages?.length ?? 0) > 1) {
      return { text: multiPartPrompt(song || bvid, bvid, pages!, preview, confirm) };
    }
    if (!chosenCid && requestedPage) {
      if (!pages?.length) {
        return {
          text: both(
            `I couldn't read the part list for ${bvid}, so I can't tell which part p=${requestedPage} means. Try again later, or pass the part's cid directly.`,
            `没读到 ${bvid} 的分 P 列表，不知道 p=${requestedPage} 对应哪一 P。稍后再试，或者直接传那一 P 的 cid。`,
          ),
        };
      }
      chosenPage = pages.find((page) => page.page === requestedPage);
      if (!chosenPage) {
        return {
          text: both(
            `That video only has ${pages.length} part${pages.length === 1 ? '' : 's'}, so there is no part ${requestedPage}.`,
            `这个视频只有 ${pages.length} 个分 P，没有第 ${requestedPage} P。`,
          ),
        };
      }
      chosenCid = chosenPage.cid;
    }
    if (!chosenPage && chosenCid) chosenPage = pages?.find((page) => page.cid === chosenCid);
    if (chosenPage && chosenPage.durationSec > OVERLONG_SEC && !preview && !confirm) {
      return { text: partTooLongText(chosenPage) };
    }
    // 生成链路需要引擎：停着就先拉起并等就绪，最多 90 秒；拉不起来把原因直接回给模型。
    // 试听只下载原声并播放，不分离也不变声，不需要引擎。
    if (!preview) {
      const ready = await this.ensureReadyForTool();
      if (!ready.ok) {
        this.recordAutoSingFailure('convert', query, new Error(`the RVC engine did not start: ${ready.reason}`));
        return { text: `I couldn't start the RVC engine, so I can't make "${query}" right now: ${ready.reason}.`, failed: true };
      }
    }
    // 先把音频下下来：下载失败要当场回原因，别让用户等几分钟后才发现没下成。
    const download = await this.downloadBiliCandidates(
      [{
        bvid,
        title: song || bvid,
        author: '',
        durationSec: chosenPage?.durationSec ?? 0,
        play: 0,
        ...(chosenCid ? { cid: chosenCid } : {}),
        ...(chosenPage ? { p: chosenPage.page } : {}),
      }],
      query,
    );
    if (!download.source) {
      this.recordAutoSingFailure('download', query, new Error(download.failures.slice(-1)[0] ?? 'no usable candidate'));
      return {
        text: `The Bilibili audio download for "${query}" failed: ${download.failures.slice(-1)[0] ?? 'no usable candidate'}. Try again later.`,
        failed: true,
      };
    }
    if (generation !== this.singGeneration) {
      rmSync(download.source, { force: true });
      return { text: 'Cancelled: another song was requested.' };
    }
    const displayTitle = wantedTitle || download.title || query;
    if (preview) {
      const id = this.beginPlayback(displayTitle, 'preview', false);
      try {
        const { durationSec } = await player.playFile(download.source, {
          onEnded: () => {
            rmSync(download.source, { force: true });
            this.finishPlayback(id);
          },
        });
        this.updatePlaybackDuration(id, durationSec);
        this.log?.info('桌宠试听：播放 B 站原声', { title: displayTitle, seconds: durationSec, bvid });
        const part = chosenPage ? ` and p ${chosenPage.page}` : '';
        return {
          text: `Playing a preview of the original "${displayTitle}" from Bilibili — not a cover, nothing was saved, ${clock(durationSec)} long. Ask the person whether this is the version they want; if so, call rvc_sing again with the same song and bvid ${bvid}${part} (without preview) to make a cover.`,
        };
      } catch (err) {
        rmSync(download.source, { force: true });
        this.finishPlayback(id, 'failed to start', false);
        return {
          text: `I downloaded "${displayTitle}" but it wouldn't play on this computer: ${err instanceof Error ? err.message : String(err)}.`,
          failed: true,
        };
      }
    }
    this.startAutoSing(generation, displayTitle, kind, download.source, player, forQq);
    const spoken = displayTitle;
    return {
      text: `I haven't sung "${spoken}" before, so I'm making it now. It usually takes a few minutes and starts playing on its own — say another song if you change your mind.`,
    };
  }

  /** 桌宠自己找歌：关键词匹配库里的标题，不要求用户先报完整歌名。 */
  private findLibrarySongs(args: Record<string, unknown>): ToolOutcome {
    const query = typeof args.query === 'string' ? args.query.trim() : '';
    const kind = args.kind === 'cover' ? 'cover' : args.kind === 'clean' ? 'clean' : undefined;
    const rawLimit = typeof args.limit === 'number' ? args.limit : 20;
    const limit = Math.min(50, Math.max(1, Math.round(rawLimit)));
    let result: ReturnType<typeof findSongs>;
    try {
      result = findSongs(this.libraryDir, query, kind, limit);
    } catch (err) {
      return { text: `Could not read the cover library: ${err instanceof Error ? err.message : String(err)}.`, failed: true };
    }
    if (!result.matches.length) {
      return {
        text: query
          ? `I don't have anything saved that matches "${query}". ${result.total ? `There are ${result.total} song${result.total === 1 ? '' : 's'} in the library; ask the person for a title, or ask me to list them all.` : 'The cover library is empty.'}`
          : "I don't have any cover songs saved yet.",
      };
    }
    const lines = result.matches.map((entry, at) => {
      const label = entry.kind === 'clean' ? 'just the vocals' : 'a cover with the backing track';
      return `${at + 1}. "${entry.title}" — ${label}, ${clock(entry.durationSec)}`;
    });
    const heading = query
      ? `Here's what matches "${query}" (${result.total}):`
      : `I've got ${result.total} saved song${result.total === 1 ? '' : 's'}:`;
    return {
      text: `${heading}\n${lines.join('\n')}\nIf you want one, call rvc_sing with its exact title; ask the person if several could fit.`,
    };
  }

  /** 当前播放 / 准备状态；模型不用靠猜。 */
  private playbackState(): ToolOutcome {
    const engine = this.engine?.state();
    const engineText = engine?.phase === 'ready'
      ? 'The engine is ready.'
      : engine?.phase === 'starting'
        ? 'The engine is still starting.'
        : engine?.phase === 'error'
          ? `The engine hit an error (${engine.detail || this.launchDetail || 'unknown'}).`
          : 'The engine is stopped.';
    const suffix = ` ${engineText} The volume is at ${this.volume}%.`;
    const current = this.playback;
    if (current) {
      const elapsed = Math.max(0, Math.floor((Date.now() - current.startedAt) / 1000));
      const label = current.kind === 'clean' ? 'clean vocal' : 'cover';
      const progress = current.durationSec > 0
        ? `, ${clock(elapsed)} of ${clock(current.durationSec)} in`
        : `, ${clock(elapsed)} in`;
      return {
        text: `I'm playing "${current.title}" right now — ${label}${progress}. Say stop if you want me to stop it.${suffix}`,
      };
    }
    if (this.autoSingBusy) {
      return { text: `I'm still putting "${this.autoSingQuery || 'a song'}" together in the background; nothing is playing yet.${suffix}` };
    }
    if (this.lastAutoSingFailure) {
      return { text: `${this.autoSingFailureLine(this.lastAutoSingFailure)}${suffix}` };
    }
    return { text: `Nothing is playing right now.${suffix}` };
  }

  /** 桌宠点名的「启动 RVC」：清掉手动停止的印记，拉起引擎并等到就绪。 */
  private async startEngineForTool(): Promise<ToolOutcome> {
    if (this.stopped) return { text: 'RVC is not mounted right now.', failed: true };
    if (this.engine?.ready()) return { text: `RVC is already running. The volume is at ${this.volume}%.` };
    this.engineHeld = false;
    this.idleStopped = false;
    this.launchDetail = '';
    if (!this.engine) this.setup();
    const ready = await this.ensureReadyForTool(90_000);
    if (ready.ok) return { text: `RVC is ready. The volume is at ${this.volume}%.` };
    return {
      text: `RVC didn't start: ${ready.reason}. Ask the person to check the Service page in the RVC panel, then try again.`,
      failed: true,
    };
  }

  /**
   * 桌宠单文件变声：复用 `POST /convert` 背后的同一条 `convert()` 链路，不另写推理。
   * 传文件就直接换；传目录只列出最近的音频让模型选，不猜「刚才那段」。
   */
  private async convertFileTool(args: Record<string, unknown>): Promise<ToolOutcome> {
    const rawFile = typeof args.file === 'string' ? args.file.trim() : '';
    if (!rawFile) {
      return {
        text: both(
          'I need an audio file to work with. Give me the path to one file (wav, flac, mp3, ogg or m4a), or a folder and I will list the audio inside it.',
          '我需要一个音频文件。请给出一个文件的路径（wav、flac、mp3、ogg 或 m4a），或者给一个目录，我来列出里面的音频。',
        ),
        failed: true,
      };
    }
    const target = resolve(rawFile);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(target);
    } catch {
      return {
        text: both(
          `I couldn't find that file: ${target}. Ask the person for the exact path, or give me a folder and I will list the audio files in it.`,
          `找不到这个文件：${target}。请向用户确认准确路径，或者给一个目录，我来列出里面的音频。`,
        ),
        failed: true,
      };
    }
    if (stat.isDirectory()) return this.listAudioFolder(target);
    if (!stat.isFile()) {
      return {
        text: both(`${target} isn't a regular file.`, `${target} 不是普通文件。`),
        failed: true,
      };
    }
    const ext = extname(target).toLowerCase();
    if (!AUDIO_EXTENSIONS.includes(ext)) {
      return {
        text: both(
          `I can't use ${target} — it isn't an audio file. I can take ${AUDIO_EXTENSIONS.join(', ')}.`,
          `这个文件我用不了：${target} 不是音频。支持的格式有 ${AUDIO_EXTENSIONS.join('、')}。`,
        ),
        failed: true,
      };
    }

    const defaults = this.convertDefaults();
    const pitch = clampPitch(args.pitch, 0);
    const indexRate = clamp01(args.indexRate, defaults.indexRate);
    const protect = clamp01(args.protect, defaults.protect);
    const format: 'wav' | 'mp3' = args.format === 'mp3' ? 'mp3' : 'wav';
    const mode: 'voice' | 'cover' = args.mode === 'cover' ? 'cover' : 'voice';
    const kind: 'clean' | 'cover' = args.kind === 'clean' ? 'clean' : 'cover';
    // cover 模式默认分离（翻唱本来就要先分离）；显式 separator=off 时按「输入已是人声」处理。
    const separator: 'off' | 'uvr5' = mode === 'cover'
      ? (args.separator === 'off' ? 'off' : 'uvr5')
      : (args.separator === 'uvr5' ? 'uvr5' : 'off');

    // 音色：显式传了先核对是否存在；不传就沿用配置默认（与面板 / 9881 接口同一口径）。
    let voice = resolveVoice(this.voicesDir, this.opts.cfg.voice);
    if (typeof args.voice === 'string' && args.voice.trim()) {
      const wanted = args.voice.trim().replace(/\.(pth|index)$/i, '');
      const installed = listVoices(this.voicesDir);
      const match = installed.find((item) => item.name.toLowerCase() === wanted.toLowerCase());
      if (!match) {
        const names = installed.map((item) => item.name);
        return {
          text: both(
            names.length
              ? `I don't have a voice called "${wanted}". The installed voices are ${names.join(', ')}. Ask the person which one they want, then call rvc_convert again with that name.`
              : `I don't have a voice called "${wanted}", and no voices are installed yet. Tell the person to add one on the Voices page first.`,
            names.length
              ? `没有叫「${wanted}」的音色。现在装好的有 ${names.join('、')}。请让用户选一个，再用那个名字调一次 rvc_convert。`
              : `没有叫「${wanted}」的音色，而且现在一个音色都还没装。请让用户先在音色页添加一个音色。`,
          ),
        };
      }
      voice = match.name;
    }

    if (separator === 'uvr5' && !hasUvr5(this.uvrDir)) {
      return {
        text: both(
          'The vocal-separation model is not installed, so I cannot separate this file. Ask the person to install it on the Service page in the RVC panel, or tell me to work with the file as it is.',
          '人声分离模型还没安装，这次没法分离。请让用户到 RVC 面板「服务」页安装，或者告诉我直接按现成的音频处理。',
        ),
        failed: true,
      };
    }

    // 翻唱比变声贵得多：超过 15 分钟先提示，超过 30 分钟直接拒绝；
    // 清唱不做混音，上限放宽到 30 / 60 分钟。wav 直接读头，其它格式走 ffprobe；
    // 探不到时长（例如 ffprobe 不可用）就不在这里拦，避免误拒正常文件。
    let durationNote = { en: '', zh: '' };
    if (mode === 'cover' && separator === 'uvr5') {
      const duration = await this.probeAudioDuration(target);
      if (duration !== null) {
        const warnSec = kind === 'clean' ? CLEAN_WARN_SEC : COVER_WARN_SEC;
        const maxSec = kind === 'clean' ? CLEAN_MAX_SEC : COVER_MAX_SEC;
        if (duration > maxSec) {
          const limit = spokenLength(maxSec);
          const actual = spokenLength(duration);
          return {
            text: both(
              `This file is ${actual.en} long, and ${kind === 'clean' ? 'clean-vocal' : 'cover'} mode won't take anything over ${limit.en} because ${kind === 'clean' ? 'long clean renders still run a full conversion' : 'separating, converting and mixing cost far more than a plain voice change'}. Trim it first, or ask me to only change the voice if that is all you need.`,
              `这个文件有 ${actual.zh}，${kind === 'clean' ? '清唱' : '翻唱'}模式不接受超过 ${limit.zh} 的音频：${kind === 'clean' ? '长音频清唱仍然要跑完整变声' : '分离、变声和混音都比普通变声贵得多'}。请先剪短，或者只需要换音色时让我改用普通变声。`,
            ),
            failed: true,
          };
        }
        if (duration > warnSec) {
          const actual = spokenLength(duration);
          durationNote = {
            en: `Heads-up: this file is ${actual.en} long; ${kind === 'clean' ? 'the clean render' : 'separation and conversion'} may take a while.`,
            zh: `提示：这个文件有 ${actual.zh}，${kind === 'clean' ? '清唱渲染' : '分离和变声'}可能要跑一阵子。`,
          };
        }
      }
    }

    // 冷启动要等，但必须有上限；仍在启动时如实说「还在准备」，不当成失败。
    const ready = await this.ensureReadyForTool(90_000);
    if (!ready.ok) {
      if (this.engine?.state().phase === 'starting') {
        return {
          text: both(
            'The RVC engine is still preparing (cold start), so the conversion has not begun yet. Try again in a little while.',
            'RVC 引擎还在准备（冷启动中），这次还没开始变声。请稍等一会儿再试。',
          ),
        };
      }
      return {
        text: both(
          `The RVC engine is not ready: ${ready.reason}. Ask the person to check the Service page in the RVC panel, then try again.`,
          `RVC 引擎没有就绪：${ready.reason}。请让用户到 RVC 面板「服务」页检查后再试。`,
        ),
        failed: true,
      };
    }

    const chunkMode = effectiveChunkMode(this.opts.cfg);
    const at = Date.now();
    const noteEn = durationNote.en ? `\n${durationNote.en}` : '';
    const noteZh = durationNote.zh ? `\n${durationNote.zh}` : '';
    try {
      if (mode === 'cover' && separator === 'uvr5') {
        // 复用面板「翻唱」链路：分离 → 变声 → 混音；检测到无伴奏时 worker 自动跳过混音。
        const result = await this.coverFromPanel([basename(target), '', {
          path: target,
          voice,
          pitch,
          indexRate,
          protect,
          format,
          withBgm: kind === 'cover',
          detectAccompaniment: true,
          keepSource: false,
          toLibrary: false,
          vocalGain: 0,
        }]) as {
          savedPath?: string;
          noAccompaniment?: boolean;
          instRmsDb?: number;
          vocalRmsDb?: number;
        };
        const elapsed = (Date.now() - at) / 1000;
        const savedPath = result.savedPath ?? target;
        const usedVoice = voice || this.engine?.state().model || '';
        const noAccompaniment = result.noAccompaniment === true;
        const took = spokenElapsed(elapsed);
        const voiceText = voicePhrase(usedVoice);
        const pitchText = pitchPhrase(pitch);
        // 伴奏检测的技术数值只进日志，不进回执：用户不需要 dBFS / RMS。
        const levelGapDb = result.instRmsDb === undefined || result.vocalRmsDb === undefined
          ? undefined
          : Number((result.vocalRmsDb - result.instRmsDb).toFixed(1));
        const outcomeEn = kind === 'clean'
          ? (noAccompaniment
            ? "This input had no backing track to begin with, so what you're getting is just the converted vocals."
            : 'I kept only the converted vocals and left the backing track out.')
          : (noAccompaniment
            ? "This one didn't have a backing track, so I only did the vocals."
            : 'I mixed the converted vocals back with the backing track.');
        const outcomeZh = kind === 'clean'
          ? (noAccompaniment
            ? '这段音频本来就没有伴奏，所以只有变声后的人声。'
            : '我只保留了变声后的人声，伴奏去掉了。')
          : (noAccompaniment
            ? '这首歌本来就没有伴奏，所以我只做了人声，没加伴奏部分。'
            : '我把变声后的人声和伴奏混在一起了。');
        this.log?.info('桌宠单文件翻唱', {
          file: target, voice: usedVoice, ms: Math.round(elapsed * 1000), format,
          pitch, indexRate, protect, separator, kind, noAccompaniment,
          instRmsDb: result.instRmsDb, vocalRmsDb: result.vocalRmsDb, levelGapDb,
        });
        const voiceBlobs = await this.voiceBarBlobs(savedPath, basename(target));
        return {
          text: both(
            `All done — I made a cover of "${basename(target)}" in ${took.en}.${noteEn}\nSaved to: ${savedPath}\nI used ${voiceText.en}.${pitchText.en ? ` ${pitchText.en}` : ''}\n${outcomeEn}`,
            `弄好了：「${basename(target)}」翻唱完成，用时${took.zh}。${noteZh}\n文件：${savedPath}\n用的是${voiceText.zh}。${pitchText.zh}\n${outcomeZh}`,
          ),
          ...(voiceBlobs.length ? { blobs: voiceBlobs } : {}),
        };
      }

      // voice 模式，或 cover + separator=off：按「输入已是人声」走现有变声链路，不做检测。
      let data: Buffer;
      try {
        data = readFileSync(target);
      } catch (err) {
        return {
          text: both(
            `I couldn't read that file: ${target} (${err instanceof Error ? err.message : String(err)}).`,
            `读不了这个文件：${target}（${err instanceof Error ? err.message : String(err)}）。`,
          ),
          failed: true,
        };
      }
      const out = await this.convert({
        file: data,
        filename: basename(target),
        voice,
        pitch,
        indexRate,
        protect,
        separator,
        format,
        save: true,
        chunk: chunkMode !== 'full',
        chunkMode,
      });
      const elapsed = (Date.now() - at) / 1000;
      const savedPath = out.savedPath ?? target;
      const usedVoice = voice || this.engine?.state().model || '';
      const took = spokenElapsed(elapsed);
      const voiceText = voicePhrase(usedVoice);
      const pitchText = pitchPhrase(pitch);
      this.log?.info(mode === 'cover' ? '桌宠单文件翻唱（未分离）' : '桌宠单文件变声', {
        file: target, voice: usedVoice, ms: Math.round(elapsed * 1000), format,
        pitch, indexRate, protect, separator,
      });
      const voiceBlobs = await this.voiceBarBlobs(savedPath, basename(target));
      const attachments = voiceBlobs.length ? { blobs: voiceBlobs } : {};
      if (mode === 'cover') {
        return {
          text: both(
            `All done — I changed the voice in "${basename(target)}" to ${voiceText.en}. It took ${took.en}.${noteEn}\nSaved to: ${savedPath}${pitchText.en ? `\n${pitchText.en}` : ''}\nYou said to treat the file as already just vocals, so I didn't separate or mix anything — the output is the converted vocal only.`,
            `弄好了：「${basename(target)}」已经换成${voiceText.zh}，用时${took.zh}。${noteZh}\n文件：${savedPath}${pitchText.zh ? `\n${pitchText.zh}` : ''}\n这次按「输入本来就是人声」处理，没有分离也没有混音，输出只有变声后的人声。`,
          ),
          ...attachments,
        };
      }
      return {
        text: both(
          `All done — I changed the voice in "${basename(target)}" to ${voiceText.en}. It took ${took.en}.${noteEn}\nSaved to: ${savedPath}${pitchText.en ? `\n${pitchText.en}` : ''}`,
          `弄好了：「${basename(target)}」已经换成${voiceText.zh}，用时${took.zh}。${noteZh}\n文件：${savedPath}${pitchText.zh ? `\n${pitchText.zh}` : ''}`,
        ),
        ...attachments,
      };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      const actionEn = mode === 'cover' ? "Making the cover" : 'The voice change';
      const actionZh = mode === 'cover' ? '翻唱' : '变声';
      return {
        text: both(
          `${actionEn} didn't work: ${why}. Check that the file plays normally and that the engine is healthy on the Service page, then try again.`,
          `${actionZh}没成功：${why}。请确认文件能正常播放，并在「服务」页检查引擎后再试。`,
        ),
        failed: true,
      };
    }
  }

  /** 目录列举：只按修改时间倒序取前 10 个音频，让模型去问，不替用户猜。 */
  private async listAudioFolder(dir: string): Promise<ToolOutcome> {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      return {
        text: both(
          `I couldn't read the folder ${dir}: ${err instanceof Error ? err.message : String(err)}.`,
          `我读不了这个目录：${dir}（${err instanceof Error ? err.message : String(err)}）。`,
        ),
        failed: true,
      };
    }
    const files: Array<{ name: string; full: string; mtime: number }> = [];
    for (const name of names) {
      if (!AUDIO_EXTENSIONS.includes(extname(name).toLowerCase())) continue;
      const full = join(dir, name);
      try {
        const stat = statSync(full);
        if (stat.isFile()) files.push({ name, full, mtime: stat.mtimeMs });
      } catch { /* 并发删除等，跳过 */ }
    }
    files.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
    const picked = files.slice(0, 10);
    if (!picked.length) {
      return {
        text: both(
          `There are no audio files (${AUDIO_EXTENSIONS.join(', ')}) in ${dir}. Give me the exact path to one audio file instead.`,
          `这个目录里没有音频文件（${AUDIO_EXTENSIONS.join('、')}）：${dir}。请改为给我一个音频文件的准确路径。`,
        ),
        failed: true,
      };
    }
    const durations = await Promise.all(picked.map((file) => this.probeAudioDuration(file.full)));
    const lines = picked.map((file, index) => {
      const duration = durations[index] === null ? 'unknown duration' : clock(durations[index]!);
      return `${index + 1}. ${file.full} — ${duration}`;
    });
    const rest = files.length - picked.length;
    const more = rest > 0 ? `\n(plus ${rest} more I didn't list)` : '';
    return {
      text: both(
        `Audio files in ${dir} (newest first, up to 10):\n${lines.join('\n')}${more}\nAsk the person which one they mean, then call rvc_convert again with that file's full path.`,
        `目录 ${dir} 里的音频文件（按修改时间倒序，最多 10 个）：\n${lines.join('\n')}${rest > 0 ? `\n（还有 ${rest} 个没列出来）` : ''}\n请让用户选一个，再用该文件的完整路径调一次 rvc_convert。`,
      ),
    };
  }

  /** 列举用时长：wav 直接读头，其它格式用 ffprobe；读不到返回 null。 */
  private probeAudioDuration(file: string): Promise<number | null> {
    if (extname(file).toLowerCase() === '.wav') {
      let fd: number | null = null;
      try {
        fd = openSync(file, 'r');
        const head = Buffer.alloc(64 * 1024);
        const got = readSync(fd, head, 0, head.length, 0);
        const info = parseWav(head.subarray(0, got));
        return Promise.resolve(info && info.durationSec > 0 ? info.durationSec : null);
      } catch {
        return Promise.resolve(null);
      } finally {
        if (fd !== null) { try { closeSync(fd); } catch { /* 已关闭 */ } }
      }
    }
    const ffprobe = this.ffmpeg?.bins().ffprobe ?? 'ffprobe';
    return new Promise((done) => {
      execFile(
        ffprobe,
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
        { windowsHide: true, timeout: 5_000 },
        (err, stdout) => {
          const value = Number(String(stdout).trim());
          done(!err && Number.isFinite(value) && value > 0 ? value : null);
        },
      );
    });
  }

  /** 桌宠调音量：level 绝对值优先，其次 delta 相对当前值；都不传就报当前音量。 */
  private setVolumeTool(args: Record<string, unknown>): ToolOutcome {
    const level = typeof args.level === 'number' ? args.level : Number.NaN;
    const delta = typeof args.delta === 'number' ? args.delta : Number.NaN;
    if (!Number.isFinite(level) && !Number.isFinite(delta)) {
      return { text: `The volume is at ${this.volume}%.` };
    }
    const next = this.applyVolume(Number.isFinite(level) ? level : this.volume + delta);
    return { text: `The volume is now ${next}%.` };
  }

  /** 面板/桌宠共用：写回配置的活引用，并让正在播的歌立即换音量。 */
  private applyVolume(value: number): number {
    const next = clampVolume(value);
    this.volume = next;
    this.opts.cfg.volume = next;
    this.songPlayer?.setVolume(next);
    return next;
  }

  /** 停止当前播放，并取消还在后台准备的翻唱。 */
  private async stopSinging(): Promise<ToolOutcome> {
    const wasPlaying = this.playback?.title ?? '';
    const wasPreparing = this.autoSingBusy;
    this.singGeneration += 1;
    this.autoSingBusy = false;
    this.autoSingQuery = '';
    // 用户主动停止：最近一次失败也一并清掉，不再挂着旧原因。
    this.lastAutoSingFailure = null;
    this.stopPlayback(true);
    if (wasPreparing) await this.interruptAutoSing();
    if (wasPlaying) return { text: `Stopped "${wasPlaying}".` };
    if (wasPreparing) return { text: 'Cancelled the cover that was being prepared.' };
    return { text: 'Nothing was playing.' };
  }

  /** 再次点歌时打断上一次自动翻唱：停掉 worker，别让新歌排在几分钟的推理后面。 */
  private async interruptAutoSing(): Promise<void> {
    this.autoSingBusy = false;
    const engine = this.engine;
    if (!engine) return;
    try { await engine.stop(); } catch { /* 已经停了 */ }
    if (this.stopped || this.engineHeld) return;
    // 下一条请求需要能自动拉起引擎；这里主动重启，避免第一次等待更久。
    this.idleStopped = false;
    this.bootEngine(false);
  }

  /** 后台跑一次自动翻唱：下载候选 → 现有翻唱链路 → 入库 → 播放。失败会记录阶段并上报。 */
  private startAutoSing(
    generation: number,
    title: string,
    kind: LibraryKind,
    source: string,
    player: SongPlayer,
    forQq = false,
  ): void {
    this.autoSingBusy = true;
    this.autoSingQuery = title;
    // 新一次生成开始，旧失败不再代表当前状态；真失败会在下面重新记录。
    this.lastAutoSingFailure = null;
    const bgm = kind === 'cover';
    const task = (async () => {
      const defaults = this.convertDefaults();
      try {
        const result = await this.coverFromPanel([`${safeSongName(title)}.m4a`, '', {
          path: source,
          voice: '',
          pitch: 0,
          indexRate: defaults.indexRate,
          protect: defaults.protect,
          vocalGain: 0,
          format: this.outputFormat(),
          chunkMode: effectiveChunkMode(this.opts.cfg),
          keepSource: this.keepSourceByDefault(),
          withBgm: bgm,
          // 配置里关掉「默认入库」时仍照常播放，只是不写翻唱库。
          toLibrary: this.saveToLibraryByDefault(),
          title,
        }]) as { library?: { file: string; title: string }; libraryError?: string; savedPath?: string };
        if (generation !== this.singGeneration) return;
        const target = result.library?.file ? join(this.libraryDir, result.library.file) : result.savedPath;
        if (!target) {
          this.recordAutoSingFailure('mix', title, new Error(result.libraryError || 'cover finished but produced no playable file'));
          return;
        }
        const playTitle = result.library?.title ?? title;
        const voiceBlobs = forQq ? await this.voiceBarBlobs(target, playTitle) : [];
        const id = this.beginPlayback(playTitle, kind, true, voiceBlobs);
        try {
          const { durationSec } = await player.playFile(target, { onEnded: () => this.finishPlayback(id) });
          this.updatePlaybackDuration(id, durationSec);
          this.log?.info('桌宠点歌：自动翻唱后播放', {
            title: playTitle, seconds: durationSec, savedToLibrary: !!result.library,
          });
        } catch (err) {
          this.finishPlayback(id, 'failed to start', false);
          this.recordAutoSingFailure('play', playTitle, err);
        }
      } finally {
        rmSync(source, { force: true });
      }
    })();
    void task.catch((err: unknown) => {
      if (generation === this.singGeneration) {
        this.recordAutoSingFailure(classifyAutoSingError(err), title, err);
      }
    }).finally(() => {
      if (generation !== this.singGeneration) return;
      this.autoSingBusy = false;
      this.autoSingQuery = '';
    });
  }

  private deleteSession(id: string): Record<string, unknown> {
    if (this.job?.phase === 'working') throw new RvcError('param', '有任务在跑，等它结束再删会话');
    if (!removeSession(this.opts.dataDir, id)) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    if (this.activeSession === id) this.activeSession = null;
    this.log?.info('删除 RVC 翻唱会话', { id });
    return this.refineState();
  }

  private cleanupSessions(): Record<string, unknown> {
    if (this.job?.phase === 'working') throw new RvcError('param', '有任务在跑，等它结束再清理');
    const result = this.gcSessions();
    return { ...this.refineState(), cleaned: result.removed.length, freed: result.freed };
  }

  /**
   * 面板「另存」：把成品（混音或母带）或原声读成 base64 交给浏览器保存
   * （原生保存框或下载），不经过 PowerShell。`args[2]` 是成品序号，省略则取最近一条。
   */
  private sessionFile(args: unknown[]): Record<string, unknown> {
    const id = typeof args[0] === 'string' ? args[0] : '';
    const requested = args[1] === 'source' ? 'source' : args[1] === 'master' ? 'master' : 'output';
    const index = Number(args[2]);
    const dir = sessionDir(this.opts.dataDir, id);
    const session = dir ? readSession(this.opts.dataDir, id) : null;
    if (!dir || !session) throw new RvcError('param', `找不到会话：${id || '(空)'}`);
    let rel: string | undefined;
    if (requested === 'source') {
      rel = session.source.file;
    } else {
      const list = requested === 'master' ? session.masters ?? [] : session.outputs;
      const item = Number.isInteger(index) ? list[index] : list[list.length - 1];
      rel = item?.path;
    }
    if (!rel) {
      throw new RvcError('param', requested === 'source'
        ? '这个会话没有原声副本'
        : requested === 'master' ? '这个会话还没有母带' : '这个会话还没有成品');
    }
    const source = join(dir, rel);
    if (!existsSync(source)) throw new RvcError('param', `文件不在了：${rel}`);
    const ext = extname(rel).toLowerCase() || '.wav';
    const bytes = readFileSync(source);
    return {
      name: `cover-${id}${ext}`,
      ext,
      bytes: bytes.length,
      mime: AUDIO_MIME[ext] ?? 'application/octet-stream',
      base64: bytes.toString('base64'),
    };
  }

  /** 双阈值清理：只动 `sessions/`，正在用的会话永远跳过。 */
  private gcSessions(): { removed: string[]; freed: number } {
    const result = gcSessions(this.opts.dataDir, {
      days: Math.max(0, Math.floor(Number(this.opts.cfg.sessionDays) || 0)),
      maxGb: Math.max(0, Number(this.opts.cfg.sessionMaxGb) || 0),
      keep: this.activeSession ? [this.activeSession] : [],
    });
    if (result.removed.length) this.log?.info('清理 RVC 翻唱会话', result);
    return result;
  }

  /** 面板发起的变声/翻唱：后台跑，面板立刻返回，用户可以切到别的页；结果用 `takeResult` 取。 */
  private job: { kind: 'convert' | 'cover' | 'remix' | 'range' | 'master'; at: number; phase: 'working' | 'done' | 'error'; detail: string; error?: string; ms?: number } | null = null;
  private jobResult: { mime: string; base64: string; savedPath: string | null; ms: number } | null = null;
  /** 音色沙哑度后台体检：按音色记状态，由导入 / 手动体检触发；同时只跑一个测量。 */
  private hoarseChecks = new Map<string, { phase: 'working' | 'error'; error?: string; at: number }>();
  private hoarseQueue: Promise<void> = Promise.resolve();

  private async invoke(panel: string, method: string, args: unknown[] = []): Promise<unknown> {
    if (method === 'state' || method === 'install' || method === 'cancel' || method === 'restart' || method === 'start' || method === 'stop' || method === 'takeResult' || method === 'setVolume') {
      if (method === 'install') this.startSetup();
      else if (method === 'state') await this.refreshFfmpeg(false);
      else if (method === 'cancel') { this.runtime?.cancel(); this.ffmpeg?.cancel(); this.installer?.cancel(); this.venv?.cancel(); }
      else if (method === 'restart') void this.restartEngine();
      else if (method === 'start') this.startEngine();
      else if (method === 'stop') await this.stopEngine();
      else if (method === 'setVolume') this.applyVolume(Number(args[0]));
      else if (method === 'takeResult') {
        // discard=true 只清掉结果（调音台完成后刷新会话，不需要再把整首 base64 传一遍）。
        if (args[0] === true || args[0] === 'discard') {
          this.jobResult = null;
          return { ok: true };
        }
        const result = this.jobResult;
        this.jobResult = null;
        return result ?? { error: '没有可取的结果' };
      }
      return this.status();
    }
    if (method === 'convert' || method === 'cover' || method === 'remix' || method === 'master') {
      this.beginJob(method, args);
      return this.status();
    }
    if (method === 'coverRerun') {
      this.beginJob('cover', args, 'coverRerun');
      return this.status();
    }
    if (method === 'biliCover') {
      this.beginJob('cover', args, 'biliCover');
      return this.status();
    }
    if (method === 'biliSearch') return this.biliSearch(args);
    if (method === 'biliPreview') return this.biliPreviewFromPanel(args);
    if (method === 'rangeConvert') {
      this.beginJob('range', args);
      return this.status();
    }
    if (method === 'segmentRedo' || method === 'segmentRevert') {
      this.beginJob('range', args, method);
      return this.status();
    }
    if (method === 'rangeRevertTo') {
      this.beginJob('range', args, 'rangeRevertTo');
      return this.status();
    }
    if (method === 'segmentMute' || method === 'segmentCut' || method === 'segmentMerge') {
      return this.segmentEdit(method, args);
    }
    if (method === 'coverToggles') return this.rememberCoverToggles(args[0]);
    if (method === 'refineState') return this.refineState(String(args[0] ?? ''), args[1] === 'list');
    if (method === 'refinePeaks') return this.peaksFromPanel(String(args[0] ?? ''));
    if (method === 'exportF0') return this.f0FromPanel(String(args[0] ?? ''));
    if (method === 'exportF0Edit') return this.f0EditFromPanel(String(args[0] ?? ''));
    if (method === 'refinePitch') return this.pitchFromPanel(String(args[0] ?? ''));
    if (method === 'refineF0Edit') return this.editF0FromPanel(String(args[0] ?? ''));
    if (method === 'saveF0Edit') return this.saveF0EditFromPanel(args);
    if (method === 'mixerData') return this.mixerDataFromPanel(String(args[0] ?? ''));
    if (method === 'outputOps') return this.outputOpsFromPanel(args);
    if (method === 'outputSaveAs') return this.outputSaveAs(args);
    if (method === 'outputWorking') return this.outputWorking(args);
    if (method === 'outputDelete') return this.outputDelete(args);
    if (method === 'mixerSpec') return this.mixerSpecFromPanel(args);
    if (method === 'mixerAccomp') return this.mixerAccompFromPanel(args);
    if (method === 'mixerAccShift') return this.mixerAccShiftFromPanel(args);
    if (method === 'mixerStem') return this.mixerStemFromPanel(args);
    if (method === 'mixerPhrase') return this.mixerPhraseFromPanel(args);
    if (method === 'mixerRange') return this.mixerRangeFromPanel(args);
    if (method === 'mixerKeepAlive') return this.mixerKeepAliveFromPanel(args);
    if (method === 'mixerSessions') return this.mixerSessionsFromPanel();
    if (method === 'refineAudio') return this.audioFromPanel(args);
    if (method === 'outputMp3') return this.outputMp3FromPanel(args);
    if (method === 'refinePreview') {
      const raw = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
      return this.previewSession(String(args[0] ?? ''), raw);
    }
    if (method === 'sessionDelete') return this.deleteSession(String(args[0] ?? ''));
    if (method === 'sessionFiles') return this.sessionFiles(String(args[0] ?? ''));
    if (method === 'sessionOpen') return this.sessionOpen(String(args[0] ?? ''));
    if (method === 'sessionsOpen') return this.sessionsOpen();
    if (method === 'sessionFile') return this.sessionFile(args);
    if (method === 'librarySave') return this.librarySave(args);
    if (method === 'libraryState') return this.libraryState();
    if (method === 'libraryOpen') return this.libraryOpen();
    if (method === 'downloadSeparator') return this.downloadSeparator(typeof args[0] === 'string' ? args[0] : 'melband');
    if (method === 'cancelSeparator') return this.cancelSeparator(typeof args[0] === 'string' ? args[0] : 'melband');
    if (method === 'removeSeparator') return this.removeSeparator(typeof args[0] === 'string' ? args[0] : 'melband');
    if (method === 'libraryFile') return this.libraryFile(String(args[0] ?? ''));
    if (method === 'libraryDelete') return this.libraryDelete(String(args[0] ?? ''));
    if (method === 'cleanupSessions') return this.cleanupSessions();
    if (method === 'storage') return { items: this.storage() };
    if (method === 'uninstall') return this.uninstall(String(args[0] ?? ''));
    if (method === 'voices') return { voices: this.voiceRows() };
    if (method === 'hoarseCheck') return this.startHoarseCheck(args);
    if (method === 'import') {
      const fileName = typeof args[0] === 'string' ? args[0] : '';
      const base64 = typeof args[1] === 'string' ? args[1] : '';
      if (!fileName || !base64) return { error: '需要文件名与 base64 内容' };
      try {
        const done = importVoiceFile(this.voicesDir, fileName, Buffer.from(base64, 'base64'));
        this.log?.info('导入 RVC 音色', done);
        return { ...done, voices: this.voiceRows() };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (method === 'addVoice') return this.addVoice(args);
    if (method === 'deleteVoice') return this.removeVoice(args);
    if (method === 'uploadVoiceChunk') return this.uploadVoiceChunk(args);
    if (method === 'finishVoice') return this.finishVoice(args);
    if (method === 'cancelVoiceUpload') return this.cancelVoiceUpload(args);
    return { error: `unknown method: ${panel}.${method}` };
  }

  /** 大文件分块上传的临时路径；放在 voices 目录里，装完后可同盘 rename。 */
  private uploadPath(id: string, kind: 'pth' | 'index'): string {
    const safe = /^[a-z0-9-]{8,64}$/i.test(id) ? id : '';
    if (!safe) throw new RvcError('param', '上传编号不合法');
    return join(this.voicesDir, `.upload-${safe}-${kind}`);
  }

  /** 音色文件分块上传：每块 base64，index=0 时覆盖旧临时文件，之后追加。 */
  private uploadVoiceChunk(args: unknown[]): Record<string, unknown> {
    const id = String(args[0] ?? '');
    const kind = args[1];
    const index = Number(args[2]);
    const total = Number(args[3]);
    const b64 = typeof args[4] === 'string' ? args[4] : '';
    if (kind !== 'pth' && kind !== 'index') return { error: '文件类型不合法' };
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || total > 4096 || index < 0 || index >= total) {
      return { error: '分块参数不合法' };
    }
    if (!b64) return { error: '分块内容为空' };
    try {
      const path = this.uploadPath(id, kind);
      if (index > 0 && !existsSync(path)) return { error: '分块顺序断了，请重新选择文件' };
      const buf = Buffer.from(b64, 'base64');
      if (buf.length > 8 * 1024 * 1024) return { error: '单个分块太大' };
      mkdirSync(this.voicesDir, { recursive: true });
      if (index === 0) writeFileSync(path, buf);
      else appendFileSync(path, buf);
      return { received: index + 1, total };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 分块传完后安装音色；校验头与大小后改名为 `<name>.pth` / `<name>.index`。 */
  private finishVoice(args: unknown[]): Record<string, unknown> {
    const name = typeof args[0] === 'string' ? args[0].trim() : '';
    const pthId = String(args[1] ?? '');
    const idxId = args[2] ? String(args[2]) : '';
    const hoarseB64 = typeof args[3] === 'string' ? args[3] : '';
    if (!name) return { error: '请填写音色名称' };
    let pthPath = '';
    let idxPath: string | null = null;
    try {
      pthPath = this.uploadPath(pthId, 'pth');
      idxPath = idxId ? this.uploadPath(idxId, 'index') : null;
      if (!existsSync(pthPath)) return { error: '没有收到 .pth 文件，请重新选择文件' };
      if (idxPath && !existsSync(idxPath)) return { error: '没有收到 .index 文件，请重新选择文件' };
      const hoarseText = hoarseB64 ? Buffer.from(hoarseB64, 'base64').toString('utf8') : '';
      if (hoarseText) {
        try {
          parseHoarseImport(hoarseText);
        } catch (err) {
          return { error: `沙哑度表 JSON 无法使用：${err instanceof Error ? err.message : String(err)}` };
        }
      }
      const base = voiceBaseName(name);
      if (listVoices(this.voicesDir).some((voice) => voice.name.toLowerCase() === base.toLowerCase())) {
        return { error: `音色 ${base} 已存在；先删除再导入` };
      }
      const done = installVoiceFiles(this.voicesDir, base, pthPath, idxPath);
      this.opts.cfg.voice = done.name;
      if (hoarseText) {
        try {
          importHoarseTable(this.opts.dataDir, done.name, this.voicesDir, hoarseText);
        } catch (err) {
          this.log?.warn('导入音色沙哑度表失败', { name: done.name, err: err instanceof Error ? err.message : String(err) });
        }
      }
      this.scheduleHoarseCheck(done.name);
      this.log?.info('添加 RVC 音色', { name: done.name, bytes: done.bytes, index: done.index, hoarseJson: Boolean(hoarseText) });
      return { ...done, voices: this.voiceRows() };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (pthPath) rmSync(pthPath, { force: true });
      if (idxPath) rmSync(idxPath, { force: true });
    }
  }

  /** 取消分块上传：删掉两个临时文件。 */
  private cancelVoiceUpload(args: unknown[]): Record<string, unknown> {
    const id = String(args[0] ?? '');
    try {
      for (const kind of ['pth', 'index'] as const) rmSync(this.uploadPath(id, kind), { force: true });
      return { ok: true };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 添加音色：`.pth` 必填、`.index` 可选；按音色名统一命名，保证两者同名配对。 */
  private addVoice(args: unknown[]): Record<string, unknown> {
    const name = typeof args[0] === 'string' ? args[0].trim() : '';
    const pthB64 = typeof args[2] === 'string' ? args[2] : '';
    const idxB64 = typeof args[4] === 'string' ? args[4] : '';
    const hoarseB64 = typeof args[5] === 'string' ? args[5] : '';
    if (!name) return { error: '请填写音色名称' };
    if (!pthB64) return { error: '请选择 .pth 模型文件' };
    try {
      const hoarseText = hoarseB64 ? Buffer.from(hoarseB64, 'base64').toString('utf8') : '';
      if (hoarseText) {
        try {
          parseHoarseImport(hoarseText);
        } catch (err) {
          return { error: `沙哑度表 JSON 无法使用：${err instanceof Error ? err.message : String(err)}` };
        }
      }
      const base = voiceBaseName(name);
      if (listVoices(this.voicesDir).some((voice) => voice.name.toLowerCase() === base.toLowerCase())) {
        return { error: `音色 ${base} 已存在；先删除再导入` };
      }
      const done = importVoicePair(
        this.voicesDir,
        base,
        Buffer.from(pthB64, 'base64'),
        idxB64 ? Buffer.from(idxB64, 'base64') : null,
      );
      // 与 GPT-SoVITS 的「添加音色」一致：新音色直接设为当前默认。
      this.opts.cfg.voice = done.name;
      if (hoarseText) {
        try {
          importHoarseTable(this.opts.dataDir, done.name, this.voicesDir, hoarseText);
        } catch (err) {
          this.log?.warn('导入音色沙哑度表失败', { name: done.name, err: err instanceof Error ? err.message : String(err) });
        }
      }
      this.scheduleHoarseCheck(done.name);
      this.log?.info('添加 RVC 音色', { name: done.name, bytes: done.bytes, index: done.index, hoarseJson: Boolean(hoarseText) });
      return { ...done, voices: this.voiceRows() };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 音色列表（带沙哑度表状态）：供音色页与各导入接口回包共用。 */
  private voiceRows(): Array<Record<string, unknown>> {
    return listVoices(this.voicesDir).map((voice) => {
      const source = readHoarseTable(this.opts.dataDir, voice.name, this.voicesDir).source === 'cache'
        ? 'measured'
        : 'fallback';
      const check = this.hoarseChecks.get(voice.name);
      const hoarseState = check?.phase === 'working' ? 'measuring'
        : check?.phase === 'error' ? 'failed'
          : source;
      return {
        ...voice,
        hoarseSource: source,
        hoarseState,
        ...(check?.phase === 'error' && check.error ? { hoarseError: check.error } : {}),
      };
    });
  }

  /** 音色页手动点「体检」：没有实测表时排队测量；已有表时直接返回。 */
  private startHoarseCheck(args: unknown[]): Record<string, unknown> {
    const name = typeof args[0] === 'string' ? args[0].trim() : '';
    const force = args[1] === true;
    let base = '';
    try {
      base = voiceBaseName(name);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const voice = listVoices(this.voicesDir).find((item) => item.name.toLowerCase() === base.toLowerCase());
    if (!voice) return { error: `找不到音色：${base}` };
    if (this.hoarseChecks.get(voice.name)?.phase === 'working') return { ok: true, state: 'measuring' };
    if (!force && readHoarseTable(this.opts.dataDir, voice.name, this.voicesDir).source === 'cache') {
      return { ok: true, state: 'measured' };
    }
    this.scheduleHoarseCheck(voice.name, force);
    return { ok: true, state: 'measuring' };
  }

  /** 队列式后台体检：一个音色一次，跑完写 `<dataDir>/hoarse/<音色>.json`；没有实测表才自动排。 */
  private scheduleHoarseCheck(voice: string, force = false): void {
    if (this.stopped) return;
    if (this.hoarseChecks.get(voice)?.phase === 'working') return;
    if (!force && readHoarseTable(this.opts.dataDir, voice, this.voicesDir).source === 'cache') return;
    this.hoarseChecks.set(voice, { phase: 'working', at: Date.now() });
    this.hoarseQueue = this.hoarseQueue.then(() => this.runHoarseCheck(voice)).catch(() => undefined);
  }

  /** 最近一个带干声的会话里的 vocals / lead 作为体检源；没有就不体检并留下原因。 */
  private hoarseMeasureSource(): string {
    for (const session of listSessions(this.opts.dataDir)) {
      const dir = sessionDir(this.opts.dataDir, session.id);
      if (!dir) continue;
      for (const rel of ['stems/lead.wav', 'stems/vocals.wav']) {
        const path = join(dir, rel);
        if (existsSync(path)) return path;
      }
    }
    return '';
  }

  private async runHoarseCheck(voice: string): Promise<void> {
    try {
      if (this.stopped) throw new Error('RVC 服务已停止');
      if (this.engineHeld) throw new Error('引擎已手动停止，未自动体检；启动引擎后可在音色页点「体检」');
      const source = this.hoarseMeasureSource();
      if (!source) throw new Error('没有可用于体检的干声（先完成一次翻唱，或导入沙哑度表 JSON）');
      await this.ensureReady();
      const engine = this.engine;
      if (!engine?.ready()) {
        throw new Error(engine?.state().detail || this.launchDetail || '引擎没有就绪');
      }
      const shifts = Array.from({ length: 32 }, (_, index) => index - 12);
      const measured = await engine.hoarse({
        input: source, voice, shifts, indexRate: 0.3, protect: 0.33,
      });
      const { table, samples } = tableFromCounts(measured.counts, measured.hoarse);
      writeHoarseTable(this.opts.dataDir, voice, this.voicesDir, table, {
        samples, source, elapsedMs: measured.ms, shifts: measured.shifts,
      });
      this.hoarseChecks.delete(voice);
      this.log?.info('RVC 音色沙哑度体检完成', { voice, ms: measured.ms, frames: measured.frames });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.hoarseChecks.set(voice, { phase: 'error', error: message, at: Date.now() });
      this.log?.info('RVC 音色沙哑度体检未完成', { voice, error: message });
    } finally {
      this.armIdle();
    }
  }

  /** 删除音色：`.pth` 与同名 `.index` 一起删；删的是当前默认音色时回退到目录里第一个。 */
  private removeVoice(args: unknown[]): Record<string, unknown> {
    const name = typeof args[0] === 'string' ? args[0] : '';
    try {
      const done = removeVoiceFile(this.voicesDir, name);
      if (this.opts.cfg.voice.trim() === done.name) this.opts.cfg.voice = '';
      this.log?.info('删除 RVC 音色', done);
      return { ...done, voices: this.voiceRows() };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** 占用统计：只报 id 与字节数，名字由面板翻。`shared` 的项不归 RVC 管，不能在这里删。 */
  private storage(): Array<{ id: string; bytes: number; shared: boolean }> {
    return [
      { id: 'runtime', bytes: this.runtimeDir ? dirBytes(this.runtimeDir) : 0, shared: true },
      { id: 'venv', bytes: dirBytes(dirname(dirname(this.pythonPath))), shared: false },
      { id: 'assets', bytes: dirBytes(this.assetsDir), shared: false },
      { id: 'voices', bytes: dirBytes(this.voicesDir), shared: false },
      { id: 'uvr5', bytes: dirBytes(this.uvrDir), shared: false },
      { id: 'sessions', bytes: dirBytes(sessionsRoot(this.opts.dataDir)), shared: false },
    ];
  }

  /** 面板「卸载」：停引擎后删掉 RVC 自己的文件；共享运行时属于 gpt-sovits，不在这里动。 */
  private async uninstall(id: string): Promise<Record<string, unknown>> {
    if (this.job?.phase === 'working') throw new RvcError('param', '有任务在跑，等它结束再卸载');
    if (id === 'runtime') throw new RvcError('param', '共享运行时由 gpt-sovits / 唱歌插件共用，不能在 RVC 里卸载');
    const targets: Record<string, string> = {
      venv: dirname(dirname(this.pythonPath)),
      assets: this.assetsDir,
      voices: this.voicesDir,
      uvr5: this.uvrDir,
      sessions: sessionsRoot(this.opts.dataDir),
    };
    const rawTarget = targets[id];
    if (!rawTarget) throw new RvcError('param', `未知的模型：${id}`);
    // 用户在配置里显式指定的外部目录才允许删；默认目录必须落在数据目录内。
    const cfg = this.opts.cfg;
    const explicitDirs: string[] = [];
    if (cfg.pythonPath.trim()) explicitDirs.push(dirname(dirname(this.pythonPath)));
    if (cfg.assetsDir.trim()) explicitDirs.push(this.assetsDir);
    if (cfg.voicesDir.trim()) explicitDirs.push(this.voicesDir);
    const target = assertSafeUninstallTarget(rawTarget, {
      dataDir: this.opts.dataDir,
      packageDir: this.opts.packageDir,
      explicitDirs,
    });
    await this.engine?.stop();
    rmSync(target, { recursive: true, force: true });
    if (id === 'venv') this.venv?.reset();
    if (id === 'sessions') this.activeSession = null;
    this.launchDetail = '已卸载，点「一键安装」可重新装回';
    this.log?.info('卸载 RVC 数据', { id, path: target });
    return { ...this.status(), storage: this.storage() };
  }

  /** 把变声/翻唱/选段重跑/段落重做放到后台跑：面板拿到的是即时状态，不用在页面上等。 */
  private beginJob(
    kind: 'convert' | 'cover' | 'remix' | 'range' | 'master',
    args: unknown[],
    action: 'convert' | 'cover' | 'coverRerun' | 'biliCover' | 'remix' | 'range' | 'master' | 'segmentRedo' | 'segmentRevert' | 'rangeRevertTo' = kind,
  ): void {
    if (this.job?.phase === 'working') throw new RvcError('param', '已有任务在跑，等它结束再试');
    if (this.autoSingBusy) throw new RvcError('param', '正在按歌名自动生成翻唱，等它结束或再点一首取消后再试');
    const at = Date.now();
    const detail = action === 'cover' ? '分离人声'
      : action === 'coverRerun' ? '重跑变声并混音'
        : action === 'biliCover' ? '下载并生成翻唱'
      : action === 'range' ? '重跑选段'
        : action === 'segmentRedo' ? '重做段落'
          : action === 'segmentRevert' ? '还原段落'
            : action === 'rangeRevertTo' ? '还原重跑历史'
            : action === 'remix' ? '重新混音'
              : action === 'master' ? '母带处理' : '变声';
    this.job = { kind, at, phase: 'working', detail };
    this.jobResult = null;
    const task = action === 'cover'
      ? this.coverFromPanel(args)
      : action === 'biliCover'
        ? this.biliCoverFromPanel(args)
        : action === 'coverRerun'
        ? this.rerunFromPanel(args)
        : action === 'range'
        ? this.rangeFromPanel(args)
        : action === 'segmentRedo'
          ? this.segmentFromPanel(args, 'redo')
          : action === 'segmentRevert'
            ? this.segmentFromPanel(args, 'revert')
            : action === 'rangeRevertTo'
              ? this.rangeRevertToFromPanel(args)
              : action === 'remix'
              ? this.remixFromPanel(args)
              : action === 'master'
                ? this.masterFromPanel(args)
                : this.convertFromPanel(args);
    task.then((res) => {
      const bin = (res as { $binary?: { mime: string; base64: string } }).$binary;
      const last = kind === 'cover' ? this.lastCover
        : kind === 'range' ? this.lastRange
          : kind === 'remix' ? this.lastMix
            : kind === 'master' ? this.lastMaster
              : this.lastConvert;
      if (bin) {
        this.jobResult = { mime: bin.mime, base64: bin.base64, savedPath: last?.savedPath ?? null, ms: last?.ms ?? 0 };
        this.job = { kind, at, phase: 'done', detail: '完成', ms: last?.ms ?? 0 };
      } else {
        this.job = { kind, at, phase: 'error', detail: '失败', error: '没有拿到音频' };
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      if (isMemoryError(message)) {
        // 提交内存被 worker 自己越吃越多时，30 MB 的分配也会失败。把 worker 停掉把内存还给系统，
        // 下一次请求会自动拉起新进程；不设 engineHeld，用户不需要再手动点「启动引擎」。
        void this.engine?.stop().catch(() => undefined);
        this.job = {
          kind, at, phase: 'error', detail: '失败',
          error: `${message}\n\n内存不足：已停止 RVC 引擎释放内存。关掉占内存的程序后再点一次，引擎会自动重新启动。`,
        };
        return;
      }
      this.job = { kind, at, phase: 'error', detail: '失败', error: message };
    }).finally(() => {
      // 任务结束后再排期：`armIdle()` 在 job 还是 working 时会直接返回。
      this.armIdle();
    });
  }

  /** 配置里的桌宠默认类型；老配置没有这个字段时按清唱。 */
  private singKind(): LibraryKind {
    return this.opts.cfg.singKind === 'cover' ? 'cover' : 'clean';
  }

  /** 桌宠点歌是否只能在翻唱库里选；关掉才会去 B 站搜索现做。 */
  private libraryOnly(): boolean {
    return this.opts.cfg.libraryOnly === true;
  }

  /** 配置里的面板默认类型；老配置没有这个字段时按翻唱。 */
  private panelKind(): LibraryKind {
    return this.opts.cfg.panelKind === 'clean' ? 'clean' : 'cover';
  }

  /** 默认输出格式；老配置没有这个字段时按 WAV。 */
  private outputFormat(): 'wav' | 'mp3' {
    return this.opts.cfg.outputFormat === 'mp3' ? 'mp3' : 'wav';
  }

  /** 默认防削波方式；老配置没有这个字段时按峰值限幅。 */
  private clipMode(): RvcClipMode {
    return this.opts.cfg.clipMode === 'scale' ? 'scale' : 'limit';
  }

  /** 翻唱完成后默认是否入库；老配置没有这个字段时保持旧行为（入库）。 */
  private saveToLibraryByDefault(): boolean {
    return this.opts.cfg.saveToLibrary !== false;
  }

  /** 默认是否保留原声副本；老配置没有这个字段时保持旧行为（保留）。 */
  private keepSourceByDefault(): boolean {
    return this.opts.cfg.keepSource !== false;
  }

  /** 面板与状态行看到的一切。 */
  private status(): Record<string, unknown> {
    const st: EngineState | null = this.engine ? this.engine.state() : null;
    const voices = listVoices(this.voicesDir);
    return {
      phase: st?.phase ?? 'stopped',
      ready: this.health().ready,
      tier: this.opts.cfg.tier,
      runtimeTier: this.runtimeTier,
      runtime: this.runtime?.status() ?? null,
      runtimeTiers: installedTiers(this.runtimesRoot),
      device: st?.device ?? null,
      model: st?.model ?? null,
      startMs: st?.startMs ?? null,
      queue: this.engine?.queue() ?? 0,
      port: this.server?.port ?? (this.opts.cfg.httpApi ? this.opts.cfg.httpPort : null),
      detail: st?.detail ?? this.launchDetail,
      tail: this.engine?.output() ?? [],
      codeDir: this.codeDir,
      assetsDir: this.assetsDir,
      voicesDir: this.voicesDir,
      uvrDir: this.uvrDir,
      pythonPath: this.pythonPath,
      runtimeDir: this.runtimeDir,
      uvr5: hasUvr5(this.uvrDir),
      ffmpeg: (this.ffmpeg?.status() ?? {
        phase: 'absent', version: null, path: null, source: null, origin: null,
        missing: [], detail: 'World 未启动', done: 0, total: 0,
      }) as FfmpegState,
      uvr: this.installer?.uvr.status() ?? { phase: 'absent', done: 0, total: 0, detail: 'World 未启动' },
      melband: this.melbandJob?.status() ?? { phase: 'absent', done: 0, total: 0, detail: 'World 未启动' },
      karaoke: this.karaokeJob?.status() ?? { phase: 'absent', done: 0, total: 0, detail: 'World 未启动' },
      dereverb: this.dereverbJob?.status() ?? { phase: 'absent', done: 0, total: 0, detail: 'World 未启动' },
      highSeparator: this.opts.cfg.highSeparator === true,
      splitLead: this.opts.cfg.splitLead === true,
      dereverbEnabled: this.opts.cfg.dereverb === true,
      dereverbStrength: 0.6,
      backGain: 0.4,
      venv: this.venv?.state() ?? { phase: 'absent', detail: 'World 未启动' },
      install: this.installer?.state() ?? { phase: 'absent', done: 0, total: 0, detail: 'World 未启动' },
      voiceCount: voices.length,
      defaultVoice: this.defaultVoice(voices),
      volume: this.volume,
      defaults: {
        singKind: this.singKind(),
        panelKind: this.panelKind(),
        outputFormat: this.outputFormat(),
        clipMode: this.clipMode(),
        // 翻唱页「高级参数」与主表单复选的初始状态：上次拨过的选择优先，没存过才等于配置值。
        autoKey: this.opts.cfg.autoKey === true,
        f0Method: this.opts.cfg.f0Method === 'sw2' ? 'sw2' : 'rmvpe',
        ...this.coverToggles(),
        backGain: 0.4,
        dereverbStrength: 0.6,
        chunkMode: effectiveChunkMode(this.opts.cfg),
        ...this.convertDefaults(),
      },
      lastConvert: this.lastConvert,
      lastCover: this.lastCover,
      lastMix: this.lastMix,
      lastRange: this.lastRange,
      lastMaster: this.lastMaster,
      job: this.job,
      resultReady: this.jobResult !== null,
    };
  }

  /** 默认音色：配置里写的且文件还在；否则用目录里第一个。 */
  private defaultVoice(voices: ReturnType<typeof listVoices>): string {
    const wanted = this.opts.cfg.voice.trim();
    return voices.some((voice) => voice.name === wanted) ? wanted : voices[0]?.name || '';
  }

  /** 面板点「一键安装」：先停引擎，再（缺的话）下共享运行时、建派生 venv、补依赖、下权重，装完自动重拉引擎。 */
  private startSetup(): void {
    const installer = this.installer;
    const venv = this.venv;
    if (!installer || !venv) return;
    if (this.ffmpeg?.status().phase === 'working' || venv.state().phase === 'working' || installer.state().phase === 'working') return;
    void (async () => {
      try {
        // worker 在跑时会占住 venv 里的 .pyd/.dll，pip 覆盖不了这些文件；先停掉再装。
        await this.engine?.stop();
        if (this.stopped) return;
        // ffmpeg 与权重/运行时相互独立：先装它，失败只记在这一行，后面的安装照常继续。
        const ffmpeg = this.ffmpeg;
        if (ffmpeg && ffmpeg.status().phase !== 'ready') {
          const ok = await ffmpeg.ensure();
          if (this.stopped) return;
          if (!ok) this.log?.warn('ffmpeg 没装成，其余安装继续', { detail: ffmpeg.status().detail });
        }
        // 没用自备运行时、部署里也没有 gpt-sovits 运行时：自己下一份（CPU 档约 1 GB / 显卡档约 4 GB），
        // 布局和 gpt-sovits 装的一模一样，三个插件共用同一份，谁先装都一样。
        const runtime = this.runtime;
        if (runtime && !runtime.ready() && !this.opts.cfg.runtimeDir.trim()) {
          const ok = await runtime.ensure();
          if (this.stopped) return;
          if (!ok) {
            this.log?.warn('共享运行时没装成，先不建派生 venv', { detail: runtime.status().detail });
            return;
          }
          this.setup();
        }
        await this.venv?.ensure();
        if (this.stopped) return;
        if (this.venv?.state().phase !== 'ready') {
          this.log?.warn('RVC 依赖没装好，先不下载权重', { detail: this.venv?.state().detail });
          return;
        }
        await installer.install();
        if (this.stopped) return;
        const state = installer.state();
        this.log?.info('RVC 资产安装结束', { phase: state.phase, detail: state.detail });
        if (state.phase === 'ready' && !this.engine?.ready()) this.bootEngine();
      } finally {
        void this.refreshFfmpeg(true);
      }
    })();
  }

  private async restartEngine(): Promise<void> {
    // 「重启」是明确的启动意图：手动停过的印记在这里清掉。
    this.engineHeld = false;
    this.idleStopped = false;
    this.cancelIdle();
    await this.engine?.stop();
    if (this.stopped) return;
    // 可能改过推理档/运行时：按当前配置重建 venv 与引擎（venv 的 base 变了会自动重建）。
    this.setup();
    const venv = this.venv;
    if (!venv) return;
    await venv.check();
    if (this.stopped) return;
    if (venv.state().phase === 'ready') {
      this.bootEngine(false);
      return;
    }
    // 切了推理档或依赖没装：重建派生 venv，装完再拉起引擎，面板能看到「安装中」。
    void venv.ensure().then(() => {
      if (!this.stopped && venv.state().phase === 'ready') this.bootEngine(false);
    });
  }

  /** 面板「启动引擎」：清掉手动停止的印记，按当前配置重拉。 */
  private startEngine(): void {
    this.engineHeld = false;
    this.idleStopped = false;
    this.launchDetail = '';
    if (!this.engine) this.setup();
    this.bootEngine(false);
  }

  /** 面板「停止引擎」：立刻释放显存/内存；之后装依赖、切档都不会再把引擎拉起来，直到用户再点启动。 */
  private async stopEngine(): Promise<void> {
    this.engineHeld = true;
    this.idleStopped = false;
    this.cancelIdle();
    this.launchDetail = '';
    await this.engine?.stop();
  }

  /** 面板上传一条音频：走和 HTTP 接口同一套校验与本机文件转换，回二进制。 */
  private async convertFromPanel(args: unknown[]): Promise<unknown> {
    const fileName = typeof args[0] === 'string' ? args[0] : '';
    const base64 = typeof args[1] === 'string' ? args[1] : '';
    const raw = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as Record<string, unknown>;
    const engine = this.engine;
    if (!engine) throw new RvcError('unavailable', 'RVC 引擎未启动');
    if (!base64) throw new RvcError('param', '缺少音频内容');
    const fields: Record<string, string> = { save: '1' };
    for (const key of ['voice', 'pitch', 'indexRate', 'protect', 'format', 'separator', 'chunk']) {
      const value = raw[key];
      if (value !== undefined && value !== null && value !== '') fields[key] = String(value);
    }
    // 先按接口同一套规则校验参数，再问引擎：填错了立刻能看到原因。
    let job: ConvertJob;
    try {
      job = readConvertJob({ fields, file: { filename: fileName || 'input.wav', data: Buffer.from(base64, 'base64') } }, {
        uvr5: hasUvr5(this.uvrDir),
        defaults: this.convertDefaults(),
      });
    } catch (err) {
      throw new RvcError('param', err instanceof Error ? err.message : String(err));
    }
    if (!engine.ready()) {
      await this.ensureReady();
      if (!engine.ready()) throw new RvcError('unavailable', engine.state().detail ?? 'RVC 引擎未就绪');
    }
    const out = await this.convert(job);
    return { $binary: { mime: job.format === 'mp3' ? 'audio/mpeg' : 'audio/wav', base64: out.audio.toString('base64') } };
  }
}

/** B 站音频上限：一首歌通常 3–8 MB，200 MB 足够挡住异常大的视频。 */
const MAX_BILI_BYTES = 200 * 1024 * 1024;

/** 给模型看候选：一句人话说明标题匹配程度和要注意的地方，保留 BV 号供下一次调用。 */
function candidateLines(candidates: SearchHit[]): string {
  if (!candidates.length) return '(no candidates)';
  return candidates.slice(0, 8).map((hit, at) => {
    const notes: string[] = [];
    if (hit.matchLevel === 'exact') notes.push('the title matches exactly');
    else if (hit.matchLevel === 'suffix') notes.push('the title is the song plus a version or artist tag');
    for (const warning of hit.warnings ?? []) {
      // 硬性拦截再附一句可直接转告用户的中文原因。
      notes.push(isBlockingWarning(warning)
        ? `${warningText(warning)} — say to the person: "${warningZh(warning)}"`
        : warningText(warning));
    }
    const blocked = (hit.warnings ?? []).some((warning) => isBlockingWarning(warning));
    if (blocked) notes.push('needs the person\'s confirmation: call again with this bvid and confirm=true (no listening needed), or preview=true to listen first');
    if (hit.artist) notes.push(`the artist is ${hit.artist}`);
    const detail = notes.join('; ');
    const note = detail ? `. ${detail.charAt(0).toUpperCase()}${detail.slice(1)}.` : '.';
    return `${at + 1}. "${hit.title}" by ${hit.author || 'an unknown uploader'} — ${clock(hit.durationSec)}, ${hit.bvid}${note}`;
  }).join('\n');
}

/** 分 P 列表：序号 / 标题 / 时长，最多 20 条，超出提示还有多少（模型可据此选 p 或 cid）。 */
function partLines(pages: BiliPage[]): string {
  const lines = pages.slice(0, 20).map((page) => {
    const overlong = page.durationSec > OVERLONG_SEC ? ', too long and will be skipped' : '';
    return `${page.page}. "${page.part || '(untitled)'}" — ${clock(page.durationSec)}${overlong} (cid ${page.cid})`;
  });
  const rest = pages.length - lines.length;
  if (rest > 0) lines.push(`...and ${rest} more part(s).`);
  return lines.join('\n');
}

/** 选定多 P 合集但还没选分 P：返回分 P 列表，要求带 p / cid 再调一次。 */
function multiPartPrompt(query: string, bvid: string, pages: BiliPage[], preview = false, confirm = false): string {
  const extra = preview ? ' and preview=true' : confirm ? ' and confirm=true' : '';
  const extraZh = preview ? '，并带上 preview=true' : confirm ? '，并带上 confirm=true' : '';
  return both(
    `"${query}" is a collection with ${pages.length} parts. Tell the person which part they want, then call rvc_sing again with bvid ${bvid}${extra} and the part number (1-${pages.length}) or its cid. I will download only that part.\nParts:\n${partLines(pages)}`,
    `「${query}」是一个合集，共 ${pages.length} 个分 P。请让用户选一个分 P，再带同一个 bvid（${bvid}）${extraZh}和分 P 序号（1-${pages.length}）或 cid 调一次 rvc_sing，我只下载选中的那一 P。分 P 列表：\n${partLines(pages)}`,
  );
}

/** 选中的分 P 自身超长：拦下并说明，不下载；告诉用户后仍想要可带 confirm=true 或 preview=true。 */
function partTooLongText(page: BiliPage): string {
  const minutes = Math.round(OVERLONG_SEC / 60);
  return both(
    `Part ${page.page} ("${page.part}") is ${clock(page.durationSec)} long, over the ${minutes}-minute limit, so I didn't start it. Tell the person this part is too long in plain words. If they still want it, call rvc_sing again with the same bvid, p ${page.page} and confirm=true (no listening needed); if they want to listen first, use preview=true. Or pick a shorter part or another song.`,
    `第 ${page.page} P「${page.part}」有 ${clock(page.durationSec)}，超过 ${minutes} 分钟上限，所以没有开始。先用大白话告诉用户这一分 P 太长啦；用户仍然想要的话，带同一个 bvid、p ${page.page} 和 confirm=true 再调一次；想先听一下就用 preview=true。也可以换一个更短的分 P，或者另一首歌。`,
  );
}

/** 面板回传的候选：只收合法 BV 号，其余忽略。 */
function parseBiliCandidates(raw: unknown): SearchHit[] {
  if (!Array.isArray(raw)) return [];
  const out: SearchHit[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const bvid = typeof row.bvid === 'string' ? row.bvid.trim() : '';
    if (!isBvid(bvid)) continue;
    const cid = Number(row.cid);
    const p = Number(row.p);
    out.push({
      bvid,
      title: typeof row.title === 'string' ? row.title : '',
      author: typeof row.author === 'string' ? row.author : '',
      durationSec: Number(row.durationSec) || 0,
      play: Number(row.play) || 0,
      ...(typeof row.score === 'number' ? { score: row.score } : {}),
      ...(Number.isInteger(cid) && cid > 0 ? { cid } : {}),
      ...(Number.isInteger(p) && p > 0 ? { p } : {}),
    });
  }
  return out;
}

/** `20261027-193000`。 */
function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 面板传进来的数字：非有限值回落到默认值，再夹到区间内。 */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 首次翻唱的请求值：请求带了就用请求值，没带回落面板/worker 的出厂值 0.4 / 0.6。 */
export function resolveCoverMix(
  raw: Record<string, unknown>,
): { backGain: number; dereverbStrength: number } {
  return {
    backGain: clampNumber(raw.backGain, 0, 1, 0.4),
    dereverbStrength: clampNumber(raw.dereverbStrength, 0, 1, 0.6),
  };
}

/** 「重新混音」的和声/去混响请求值：只回带请求里显式给了的项，没给返回空。 */
export function resolveRemixMix(
  raw: Record<string, unknown>,
  session: RefineSession,
): { backGain?: number; dereverbStrength?: number } {
  const out: { backGain?: number; dereverbStrength?: number } = {};
  if (raw.backGain !== undefined) {
    out.backGain = clampNumber(raw.backGain, 0, 1, session.mix.backGain ?? 0.4);
  }
  if (raw.dereverbStrength !== undefined) {
    out.dereverbStrength = clampNumber(raw.dereverbStrength, 0, 1, session.mix.dereverbStrength ?? 0.6);
  }
  return out;
}

/** 成品路径去掉扩展名（out/mix-3.wav → out/mix-3），配套的 .ops / .prev 文件按它命名。 */
function outputBase(rel: string): string {
  return rel.replace(/\.[a-z0-9]+$/i, '');
}

/** 当前成品路径：session.workingOutput 合法就用它，否则把最新一条成品当作当前（旧会话没有该字段）。 */
function workingOutputPath(session: RefineSession): string {
  const list = session.outputs ?? [];
  if (session.workingOutput && list.some((item) => item.path === session.workingOutput)) return session.workingOutput;
  return list.length ? list[list.length - 1]!.path : '';
}

const silentLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, emit: () => {},
  child: () => silentLogger,
};
