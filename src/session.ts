/**
 * 翻唱会话：把一次翻唱的人声、伴奏、变声结果留在 `<dataDir>/sessions/<id>/`，
 * 面板之后可以只重做混音，不用重新分离/变声。
 *
 * 目录只属于 RVC：清理只动 `sessions/`，不碰用户主动保存的 `out/`。
 * `session.json` 一律原子写（先 `.tmp` 再替换），避免面板读到半截 JSON。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveChunkMode, type RvcChunkMode, type RvcClipMode } from './config.ts';
import { replaceFileSync } from './fs-retry.ts';

export const SESSION_VERSION = 1;
/** `<yyyyMMdd-HHmmss>-<4hex>`；也用于挡住 `../` 之类的路径穿越。 */
export const SESSION_ID_RE = /^\d{8}-\d{6}-[a-f0-9]{4}$/;

export interface SessionMix {
  vocalGainDb: number;
  instGainDb: number;
  rmsRatio: number;
  /** 电平比例是否已冻结；重混沿用首次翻唱的比例，避免整首音量跳变。 */
  rmsFrozen: boolean;
  fadeInSec: number;
  fadeOutSec: number;
  peakScale: number;
  /** 这次混音用的防削波方式；旧会话没有该字段，按峰值限幅处理。 */
  clipMode?: RvcClipMode;
  /** 这次成品是否带伴奏；旧会话没有该字段，按有 BGM 处理。 */
  withBgm?: boolean;
  /** 拆主唱时 back 的线性回混比例；旧会话或未拆主唱时没有。 */
  backGain?: number;
  /** 首次翻唱实际用的去混响强度（dry/wet 的 wet 比例）；旧会话或没去混响时没有。 */
  dereverbStrength?: number;
  /** 手动指定的伴奏移调（半音，-12..12）；缺省表示自动跟整首变调（backingShift）。 */
  accShift?: number;
}

export interface SessionOutput {
  format: 'wav' | 'mp3';
  path: string;
  at: string;
  /** 清唱（只有人声）或带 BGM 的翻唱；旧会话没有该字段，按翻唱处理。 */
  kind?: 'cover' | 'clean';
  /** 生成本成品时实际用的变调（半音）；旧版本生成的旧成品没有该字段。 */
  pitch?: number;
  /** 生成本成品时实际混进去的伴奏移调（半音，相对会话伴奏分轨）；旧版本生成的旧成品没有该字段。 */
  accShift?: number;
}

/** 一次母带导出：只追加，绝不覆盖上一版混音。 */
export interface SessionMaster {
  format: 'wav' | 'mp3';
  path: string;
  at: string;
  targetLufs: number;
  ceilingDb: number;
  inputLufs: number;
  inputTruePeakDb: number;
  outputLufs: number;
  outputTruePeakDb: number;
  gainDb: number;
  limitedDb: number;
  /** 母带源成品的变调（半音）；旧版本没记录。 */
  pitch?: number;
}

export interface SegmentParams {
  pitch: number;
  indexRate: number;
  protect: number;
}

/** 一次选段重跑（`range`）或一个可重做/静音/还原的逻辑段落（`segment`）。 */
export interface RefineSegment {
  id: string;
  /** 秒。 */
  start: number;
  end: number;
  params: SegmentParams;
  revision: number;
  at: string;
  kind: 'range' | 'segment';
  /** 段落是否静音；只影响混音，不改 conv.wav。 */
  muted?: boolean;
  /** 段落首次重做前的原始音频（相对会话目录）；还原用。 */
  backup?: string;
  /** `range` 记录是否已按备份还原；旧会话没有该字段，按未还原处理。 */
  reverted?: boolean;
  /** 最近一次还原的时间；仅 `range` 记录使用。 */
  revertedAt?: string;
}

/** 默认段落粒度；与 worker 的 20 秒切片对齐，段落边界正好落在交叉淡化接缝上。 */
export const SEGMENT_SECONDS = 20;

/** 会话的长音频三态；旧会话只有 `chunk`，按 chunk + 旧全局 `silenceChunk` 迁移。 */
export function sessionChunkMode(
  defaults: { chunkMode?: unknown; chunk?: unknown },
  silenceChunk?: unknown,
): RvcChunkMode {
  return resolveChunkMode(defaults.chunkMode, defaults.chunk, silenceChunk);
}

/** 按 20 秒网格切出默认段落；尾巴不足 1 秒并进上一段，免得出现看不见的碎片。 */
export function defaultSegments(
  durationSec: number,
  defaults: SegmentParams,
  at = new Date().toISOString(),
): RefineSegment[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [];
  let count = Math.max(1, Math.ceil(durationSec / SEGMENT_SECONDS));
  if (count > 1 && durationSec - (count - 1) * SEGMENT_SECONDS < 1) count -= 1;
  const segments: RefineSegment[] = [];
  for (let i = 0; i < count; i += 1) {
    segments.push({
      id: `s${i + 1}`,
      start: i * SEGMENT_SECONDS,
      end: i === count - 1 ? durationSec : (i + 1) * SEGMENT_SECONDS,
      params: { ...defaults },
      revision: 0,
      at,
      kind: 'segment',
      muted: false,
    });
  }
  return segments;
}

export interface RefineSession {
  version: number;
  id: string;
  createdAt: string;
  updatedAt: string;
  engine: { kind: string; voice: string; modelSampleRate: number };
  /**
   * `file` / `bytes` 是翻唱时留在会话目录里的原声副本（`source.<ext>`）；
   * `name` 是用户上传时的原始文件名（含扩展名），用于翻唱库命名；
   * 老会话没有这些字段，菜单显示「原声未保存」或「未命名」。
   */
  source: {
    durationSec: number;
    inputPeak: number;
    format: string;
    name?: string;
    file?: string;
    bytes?: number;
  };
  /**
   * `vocals` 是去混响后的干声（进 RVC 的轨，调音台称 dry）；`back` 只在拆主唱开启时存在。
   * `orig` / `full` / `lead` 是调音台六层频谱的额外留存（原曲 / 含和声人声 / 去混响前主唱），
   * 旧会话没有这几个字段。
   */
  stems: { vocals: string; inst: string; back?: string; orig?: string; full?: string; lead?: string };
  converted: {
    path: string;
    sampleRate: number;
    channels: number;
    /** `chunkMode` 是三态；旧会话只有布尔 `chunk`，读取时经 `sessionChunkMode` 迁移。 */
    defaults: { pitch: number; indexRate: number; protect: number; chunkMode?: RvcChunkMode; chunk?: boolean };
  };
  /** 自动定调这次实际移动的半音数；伴奏/和声也按 backingShift 存在同一调上。 */
  autoKey?: { key: number; backingShift: number };
  /** 选区重跑记录；P2 起承载段落参数与静音状态。 */
  segments: RefineSegment[];
  mix: SessionMix;
  outputs: SessionOutput[];
  /** 当前成品（重跑/重混/选段重跑覆盖这条）的 `outputs[].path`；旧会话没有该字段，按最新一条成品处理。 */
  workingOutput?: string;
  /** 母带导出历史；旧会话没有这个字段，读取时按空数组处理。 */
  masters?: SessionMaster[];
}

/** 原声副本的摘要：老会话没有副本时为 null。 */
export interface SessionSourceSummary {
  file: string;
  bytes: number;
  /** 原始上传文件名；老会话没有。 */
  name?: string;
}

/** 会话里一份成品文件的实际体积；菜单显示「翻唱文件」用。 */
export interface SessionFileSummary {
  format: 'wav' | 'mp3';
  path: string;
  bytes: number;
  at: string;
  /** 清唱 / 翻唱；旧会话没有该字段。 */
  kind?: 'cover' | 'clean';
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  updatedAt: string;
  bytes: number;
  durationSec: number;
  voice: string;
  outputs: number;
  /** 原声副本；老会话为 null（面板显示「原声未保存」）。 */
  source: SessionSourceSummary | null;
  /** 成品逐文件体积；文件被删时 bytes 为 0。 */
  outputFiles: SessionFileSummary[];
  /** 这个会话是否保存过音高编辑（out/f0-ops.json 或 out/f0-edit.csv 存在）。 */
  edited: boolean;
}

export interface GcOptions {
  /** 保留天数；0 表示不按时间清理。 */
  days: number;
  /** 总容量上限（GB）；0 表示不按容量清理。 */
  maxGb: number;
  /** 正在使用的 session，任何规则都不删。 */
  keep?: string[];
}

export interface GcResult {
  removed: string[];
  freed: number;
}

export function sessionsRoot(dataDir: string): string {
  return join(dataDir, 'sessions');
}

/** 新建一个空会话目录（stems / vocals / out 一次建好）。 */
export function createSession(dataDir: string): { id: string; dir: string } {
  const root = sessionsRoot(dataDir);
  mkdirSync(root, { recursive: true });
  const id = `${stamp()}-${randomBytes(2).toString('hex')}`;
  const dir = join(root, id);
  mkdirSync(join(dir, 'stems'), { recursive: true });
  mkdirSync(join(dir, 'vocals'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  return { id, dir };
}

/** id 不合法或目录不存在时返回 null；不抛。 */
export function sessionDir(dataDir: string, id: string): string | null {
  if (!SESSION_ID_RE.test(id)) return null;
  const dir = join(sessionsRoot(dataDir), id);
  return existsSync(dir) ? dir : null;
}

export function readSession(dataDir: string, id: string): RefineSession | null {
  const dir = sessionDir(dataDir, id);
  if (!dir) return null;
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'session.json'), 'utf8')) as RefineSession;
    if (!raw || raw.version !== SESSION_VERSION || raw.id !== id) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 原子写：先写 `.tmp`，再替换 `session.json`；Windows 下替换失败时退化成先删再改名。 */
export function writeSession(dataDir: string, id: string, data: RefineSession): void {
  const dir = sessionDir(dataDir, id);
  if (!dir) throw new Error(`session 不存在：${id}`);
  const target = join(dir, 'session.json');
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  // 目标被短暂占用时短重试并给出可读提示（见 fs-retry.ts）。
  replaceFileSync(tmp, target);
}

/** 按最近修改倒序；读不懂的目录直接跳过，不影响其它会话。 */
export function listSessions(dataDir: string): SessionSummary[] {
  const root = sessionsRoot(dataDir);
  let entries: string[];
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const out: SessionSummary[] = [];
  for (const id of entries) {
    if (!SESSION_ID_RE.test(id)) continue;
    const s = readSession(dataDir, id);
    if (!s) continue;
    const dir = join(root, id);
    const edited = existsSync(join(dir, 'out', 'f0-ops.json')) || existsSync(join(dir, 'out', 'f0-edit.csv'));
    out.push({
      id: s.id,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      bytes: dirBytes(dir),
      durationSec: s.source.durationSec,
      voice: s.engine.voice,
      outputs: s.outputs.length,
      source: sourceSummary(dir, s),
      edited,
      outputFiles: s.outputs.map((item) => ({
        format: item.format,
        path: item.path,
        at: item.at,
        bytes: fileBytes(join(root, id, item.path)),
        kind: item.kind,
      })),
    });
  }
  out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return out;
}

/** 原声副本还在才算「已保存」；清单里有记录但文件被删，按未保存处理。 */
function sourceSummary(dir: string, session: RefineSession): SessionSourceSummary | null {
  const file = session.source.file;
  if (!file) return null;
  const bytes = fileBytes(join(dir, file));
  return bytes > 0 ? { file, bytes, ...(session.source.name ? { name: session.source.name } : {}) } : null;
}

function fileBytes(path: string): number {
  try {
    const st = statSync(path);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export function removeSession(dataDir: string, id: string): boolean {
  const dir = sessionDir(dataDir, id);
  if (!dir) return false;
  rmSync(dir, { recursive: true, force: true });
  return true;
}

/**
 * 双阈值清理：先按天数删，再按总容量从旧到新删，直到不超过上限。
 * 只处理 `sessions/`；10 分钟内更新过的会话视为「可能正在用」，一律跳过。
 */
export function gcSessions(dataDir: string, opts: GcOptions): GcResult {
  const root = sessionsRoot(dataDir);
  const all = listSessions(dataDir);
  const keep = new Set(opts.keep ?? []);
  const now = Date.now();
  const guardMs = 10 * 60 * 1000;
  const removed: string[] = [];
  let freed = 0;

  const deletable = all.filter((s) => !keep.has(s.id) && now - Date.parse(s.updatedAt) > guardMs);
  const drop = (s: SessionSummary): void => {
    try {
      rmSync(join(root, s.id), { recursive: true, force: true });
      removed.push(s.id);
      freed += s.bytes;
    } catch {
      // 删不掉（被占用）就留到下次
    }
  };

  if (opts.days > 0) {
    const cutoff = now - opts.days * 86_400_000;
    for (const s of deletable) {
      if (Date.parse(s.updatedAt) < cutoff) drop(s);
    }
  }

  if (opts.maxGb > 0) {
    let total = all.reduce((sum, s) => sum + s.bytes, 0) - freed;
    const rest = deletable
      .filter((s) => !removed.includes(s.id))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    for (const s of rest) {
      if (total <= opts.maxGb * 1_000_000_000) break;
      drop(s);
      total -= s.bytes;
    }
  }

  for (const s of all) {
    if (!removed.includes(s.id)) purgeStaleTmp(join(root, s.id));
  }
  return { removed, freed };
}

/** 递归统计目录字节数；读不到的文件跳过，不抛。 */
export function dirBytes(path: string): number {
  try {
    const st = statSync(path);
    if (!st.isDirectory()) return st.size;
  } catch {
    return 0;
  }
  let total = 0;
  const stack = [path];
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += statSync(full).size;
        } catch {
          // 正在写/已删就不计入
        }
      }
    }
  }
  return total;
}

/** 上次异常退出留下的混音临时件：超过 10 分钟就删。 */
function purgeStaleTmp(dir: string): void {
  const out = join(dir, 'out');
  let names: string[];
  try {
    names = readdirSync(out);
  } catch {
    return;
  }
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const name of names) {
    if (!name.endsWith('.tmp.wav')) continue;
    const full = join(out, name);
    try {
      if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true });
    } catch {
      // 忽略
    }
  }
}

/** `20261109-221501`。 */
function stamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
