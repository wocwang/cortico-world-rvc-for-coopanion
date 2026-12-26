/**
 * 自动定调：沙哑度表（HOARSE）与选调逻辑。
 *
 * 口径来自 dsh-singinglab 的 `assets/sing/prepare.py`：
 * - 从 MIDI 42 起每个半音一格，共 44 格；一格的沙哑度 = 该音上 HNR < 10 dB 的帧占比。
 * - 定调时去掉最高、最低各 5% 的音，再在 −12..+19 个候选移调里选平均沙哑度最低的；
 *   差不到 0.01 的算一样好，选离原调最近的。
 * - 伴奏按 `backing_shift()` 只移最近方向（±6 内），差整八度仍在调上。
 *
 * 每台机器的音色表由 `scripts/hoarse.mts` 测量后写到 `<dataDir>/hoarse/<音色>.json`；
 * 没有表时用内置的 dsh 大肥鱼表兜底，并在结果里注明来源。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const HOARSE_FROM = 42;
export const HOARSE_LEN = 44;
export const HNR_THRESHOLD_DB = 10;
export const EDGE_PERCENT = 5;
export const NEAR_SCORE = 0.01;
export const KEY_MIN = -12;
export const KEY_MAX = 19;
export const HOARSE_CACHE_VERSION = 1;

/** dsh-singinglab 里 plain200 的实测表；只在本机还没测过这个音色时兜底。 */
export const HOARSE_DEFAULT: readonly number[] = [
  0.68, 0.73, 0.68, 0.74, 0.57, 0.56, 0.39, 0.34, 0.24, 0.19, 0.24,
  0.14, 0.16, 0.14, 0.14, 0.17, 0.10, 0.08, 0.07, 0.08, 0.05, 0.05,
  0.05, 0.05, 0.04, 0.04, 0.04, 0.05, 0.03, 0.03, 0.04, 0.03, 0.04,
  0.07, 0.06, 0.28, 0.56, 0.83, 0.97, 0.98, 1.0, 0.99, 1.0, 1.0,
];

export interface KeyChoice {
  key: number;
  medianHz: number;
  score: number | null;
  scores: Record<string, number>;
  notes: number;
}

export interface HoarseCache {
  version: number;
  from: number;
  thresholdDb: number;
  voice: string;
  voiceFile: string;
  voiceSize: number;
  voiceMtimeMs: number;
  table: number[];
  samples: number[];
  measuredAt: string;
  source?: string;
  elapsedMs?: number;
  shifts?: unknown;
}

export interface HoarseTableView {
  table: number[];
  source: 'cache' | 'default';
  samples?: number[];
  measuredAt?: string;
}

function cleanTable(table: unknown): number[] {
  if (!Array.isArray(table) || table.length !== HOARSE_LEN) return [...HOARSE_DEFAULT];
  const values = table.map((value) => Number(value));
  if (!values.every((value) => Number.isFinite(value))) return [...HOARSE_DEFAULT];
  return values.map((value) => Math.min(1, Math.max(0, value)));
}

function percentile(sorted: number[], percent: number): number {
  if (!sorted.length) return 0;
  const at = ((sorted.length - 1) * percent) / 100;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return sorted[low]! + (sorted[high]! - sorted[low]!) * (at - low);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 按沙哑度表选整首移动的半音数；没有可测音高时返回 key=0。 */
export function chooseKey(f0: ArrayLike<number>, table: ArrayLike<number> = HOARSE_DEFAULT): KeyChoice {
  const values = cleanTable(table);
  const sung = Array.from(f0).filter((hz) => Number.isFinite(hz) && hz > 0);
  if (!sung.length) return { key: 0, medianHz: 0, score: null, scores: {}, notes: 0 };

  const notes = sung.map((hz) => 12 * Math.log2(hz / 440) + 69);
  const sorted = [...notes].sort((a, b) => a - b);
  const low = percentile(sorted, EDGE_PERCENT);
  const high = percentile(sorted, 100 - EDGE_PERCENT);
  const body = notes.filter((note) => note >= low && note <= high);
  const rounded = (body.length ? body : notes).map((note) => Math.round(note));

  const scores: Record<string, number> = {};
  const rawScores: Record<string, number> = {};
  let best = Number.POSITIVE_INFINITY;
  for (let key = KEY_MIN; key <= KEY_MAX; key += 1) {
    let total = 0;
    for (const note of rounded) {
      const cell = Math.min(HOARSE_LEN - 1, Math.max(0, note + key - HOARSE_FROM));
      total += values[cell]!;
    }
    const score = total / Math.max(1, rounded.length);
    rawScores[String(key)] = score;
    scores[String(key)] = Number(score.toFixed(4));
    if (score < best) best = score;
  }
  const near: number[] = [];
  for (let candidate = KEY_MIN; candidate <= KEY_MAX; candidate += 1) {
    if ((rawScores[String(candidate)] ?? Number.POSITIVE_INFINITY) <= best + NEAR_SCORE) near.push(candidate);
  }
  let key = near[0] ?? 0;
  for (const candidate of near) {
    if (Math.abs(candidate) < Math.abs(key)) key = candidate;
  }
  return {
    key,
    medianHz: median(sung),
    score: scores[String(key)] ?? null,
    scores,
    notes: rounded.length,
  };
}

/** 伴奏只移不到八度的那部分，挑移得少的方向（+17 → +5，+19 → -5，-3 → -3）。 */
export function backingShift(key: number): number {
  return ((((Math.trunc(key) + 6) % 12) + 12) % 12) - 6;
}

/** 把每格 HNR<10 的占比算成表；样本太少的格用最近的可靠格补。 */
export function tableFromCounts(
  counts: ArrayLike<number>,
  hoarse: ArrayLike<number>,
  minSamples = 20,
): { table: number[]; samples: number[] } {
  const total = Array.from(counts, (value) => Number(value));
  const bad = Array.from(hoarse, (value) => Number(value));
  if (total.length !== HOARSE_LEN || bad.length !== HOARSE_LEN) {
    return { table: [...HOARSE_DEFAULT], samples: new Array(HOARSE_LEN).fill(0) };
  }
  const usable = total.map((value) => value >= Math.max(1, minSamples));
  if (!usable.some(Boolean)) {
    for (let index = 0; index < HOARSE_LEN; index += 1) usable[index] = total[index]! > 0;
  }
  const good = usable.map((ok, index) => (ok ? index : -1)).filter((index) => index >= 0);
  if (!good.length) return { table: [...HOARSE_DEFAULT], samples: new Array(HOARSE_LEN).fill(0) };

  const raw = total.map((value, index) => (value > 0 ? bad[index]! / value : Number.NaN));
  const table = new Array<number>(HOARSE_LEN);
  const samples = new Array<number>(HOARSE_LEN);
  for (let index = 0; index < HOARSE_LEN; index += 1) {
    if (usable[index]) {
      table[index] = raw[index]!;
      samples[index] = total[index]!;
    } else {
      let nearest = good[0]!;
      for (const cell of good) {
        if (Math.abs(cell - index) < Math.abs(nearest - index)) nearest = cell;
      }
      table[index] = raw[nearest]!;
      samples[index] = total[nearest]!;
    }
  }
  return {
    table: table.map((value) => Number(Math.min(1, Math.max(0, value)).toFixed(4))),
    samples,
  };
}

function safeName(voice: string): string {
  return voice.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'voice';
}

export function hoarseCachePath(dataDir: string, voice: string): string {
  return join(dataDir, 'hoarse', `${safeName(voice)}.json`);
}

function voiceFingerprint(voicesDir: string, voice: string): { file: string; size: number; mtimeMs: number } | null {
  const name = voice.toLowerCase().endsWith('.pth') ? voice : `${voice}.pth`;
  const file = join(voicesDir, name);
  if (!existsSync(file)) return null;
  try {
    const stat = statSync(file);
    return { file: name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
  } catch {
    return null;
  }
}

/** 读本机音色表；缓存不存在、版本不符或音色权重变了都回退内置表。 */
export function readHoarseTable(dataDir: string, voice: string, voicesDir: string): HoarseTableView {
  const file = hoarseCachePath(dataDir, voice);
  if (!existsSync(file)) return { table: [...HOARSE_DEFAULT], source: 'default' };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<HoarseCache>;
    if (raw.version !== HOARSE_CACHE_VERSION || raw.from !== HOARSE_FROM) {
      return { table: [...HOARSE_DEFAULT], source: 'default' };
    }
    if (!Array.isArray(raw.table) || raw.table.length !== HOARSE_LEN) {
      return { table: [...HOARSE_DEFAULT], source: 'default' };
    }
    const current = voiceFingerprint(voicesDir, voice);
    if (!current || raw.voiceSize !== current.size || raw.voiceMtimeMs !== current.mtimeMs) {
      return { table: [...HOARSE_DEFAULT], source: 'default' };
    }
    return {
      table: cleanTable(raw.table),
      source: 'cache',
      ...(Array.isArray(raw.samples) ? { samples: raw.samples.map(Number) } : {}),
      ...(typeof raw.measuredAt === 'string' ? { measuredAt: raw.measuredAt } : {}),
    };
  } catch {
    return { table: [...HOARSE_DEFAULT], source: 'default' };
  }
}

/** 保存测量结果；音色文件指纹一起写入，权重换掉后旧表自动失效。 */
export function writeHoarseTable(
  dataDir: string,
  voice: string,
  voicesDir: string,
  table: number[],
  options: { samples?: number[]; source?: string; elapsedMs?: number; shifts?: unknown; measuredAt?: string } = {},
): HoarseCache {
  const fingerprint = voiceFingerprint(voicesDir, voice);
  if (!fingerprint) throw new Error(`找不到音色文件：${join(voicesDir, `${voice}.pth`)}`);
  const values = cleanTable(table);
  const record: HoarseCache = {
    version: HOARSE_CACHE_VERSION,
    from: HOARSE_FROM,
    thresholdDb: HNR_THRESHOLD_DB,
    voice,
    voiceFile: fingerprint.file,
    voiceSize: fingerprint.size,
    voiceMtimeMs: fingerprint.mtimeMs,
    table: values,
    samples: options.samples ?? new Array(HOARSE_LEN).fill(0),
    measuredAt: options.measuredAt ?? new Date().toISOString(),
    ...(options.source ? { source: options.source } : {}),
    ...(options.elapsedMs !== undefined ? { elapsedMs: options.elapsedMs } : {}),
    ...(options.shifts !== undefined ? { shifts: options.shifts } : {}),
  };
  const file = hoarseCachePath(dataDir, voice);
  mkdirSync(join(dataDir, 'hoarse'), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return record;
}

export interface ImportedHoarseTable {
  table: number[];
  samples?: number[];
  measuredAt?: string;
  voice?: string;
}

/**
 * 解析用户导入的沙哑度表 JSON。
 * 接受本插件导出的缓存格式（`{version:1, from:42, table:[44], ...}`）、`{table:[44]}` 或直接 44 个数的数组；
 * RVC 训练目录里的 config.json（训练参数）不是沙哑度表，会给出明确提示。
 */
export function parseHoarseImport(text: string): ImportedHoarseTable {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('不是合法的 JSON 文件');
  }
  const obj = Array.isArray(raw)
    ? { table: raw }
    : raw && typeof raw === 'object'
      ? (raw as Record<string, unknown>)
      : null;
  if (!obj) throw new Error('JSON 里没有沙哑度表');
  if ('version' in obj && Number(obj.version) !== HOARSE_CACHE_VERSION) {
    throw new Error(`沙哑度表版本不支持（需要 version=${HOARSE_CACHE_VERSION}）`);
  }
  if ('from' in obj && Number(obj.from) !== HOARSE_FROM) {
    throw new Error(`沙哑度表起点不支持（需要 from=${HOARSE_FROM}）`);
  }
  const rawTable = obj.table;
  if (!Array.isArray(rawTable) || rawTable.length !== HOARSE_LEN) {
    throw new Error(`不是沙哑度表：需要 ${HOARSE_LEN} 个数的 table 数组（RVC 训练目录里的 config.json 是训练参数，不是沙哑度表）`);
  }
  const table = rawTable.map((value) => Number(value));
  if (!table.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw new Error('沙哑度表数值无效：每格应为 0 到 1 之间的数');
  }
  let samples: number[] | undefined;
  if (Array.isArray(obj.samples) && obj.samples.length === HOARSE_LEN) {
    const values = obj.samples.map((value) => Number(value));
    if (values.every((value) => Number.isFinite(value) && value >= 0)) samples = values;
  }
  const measuredAt = typeof obj.measuredAt === 'string' && obj.measuredAt.trim() ? obj.measuredAt : undefined;
  const voice = typeof obj.voice === 'string' && obj.voice.trim() ? obj.voice : undefined;
  return {
    table,
    ...(samples ? { samples } : {}),
    ...(measuredAt ? { measuredAt } : {}),
    ...(voice ? { voice } : {}),
  };
}

/** 导入沙哑度表并按当前权重指纹落盘；返回写入的记录。 */
export function importHoarseTable(
  dataDir: string,
  voice: string,
  voicesDir: string,
  text: string,
): HoarseCache {
  const parsed = parseHoarseImport(text);
  return writeHoarseTable(dataDir, voice, voicesDir, parsed.table, {
    ...(parsed.samples ? { samples: parsed.samples } : {}),
    ...(parsed.measuredAt ? { measuredAt: parsed.measuredAt } : {}),
    source: parsed.voice ? `imported:${parsed.voice}` : 'imported',
  });
}
