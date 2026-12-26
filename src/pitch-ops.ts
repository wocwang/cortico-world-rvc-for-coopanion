/**
 * 调音台音高编辑的纯函数：ops（shift / source / draw / snap / tune / cut / join）
 * 叠加到原始检测与基准曲线上得到目标 f0，按剪口合并关系切音符，以及撤销 / 重做栈。
 *
 * 移植自 dsh-singinglab 的 `src/pitch.ts` / `src/editor.ts` 语义：
 * - raw 是 RMVPE 原始检测（Hz，0 = 清音）；plan 是基准曲线（没有自动修音时与 raw 相同）；
 * - ops 按顺序叠加在 plan 上，`compose` 永不修改传入数组；
 * - 帧率固定 100 fps（与 `out/f0.csv` / `out/f0-edit.csv` 一致）。
 */
export const PITCH_FPS = 100;

/** 一次改动：一段帧区间（10 ms 一帧）里的音高怎么处理。 */
export type EditOp =
  | { a: number; b: number; kind: 'shift'; semitones: number }
  | { a: number; b: number; kind: 'source'; source: 'raw' | 'plan' }
  /** 手画的音高线：从第 a 帧起每帧的 Hz（0 表示这一帧不改），只改原本有音的帧。 */
  | { a: number; b: number; kind: 'draw'; hz: number[] }
  /** 对准：这一段里每个音整体挪到最近的半音（颤音、滑音都留着）。 */
  | { a: number; b: number; kind: 'snap' }
  /** 音高校正：每个音的中心往最近的半音挪 center，音里的起伏压平 flatten。 */
  | { a: number; b: number; kind: 'tune'; center: number; flatten: number }
  /** 剪刀：在第 a 帧把音符剪成两个（b = a + 1），只改切分，不改音高。 */
  | { a: number; b: number; kind: 'cut' }
  /** 合并：这一段里碰到的音符并成一个。 */
  | { a: number; b: number; kind: 'join' };

/** 剪刀与合并：只改「哪些帧算一个音」，不改音高。 */
export type EditMark = { kind: 'cut'; a: number } | { kind: 'join'; a: number; b: number };

/** 帧区间里的一个音符（下标从 0 起，结束不含）。 */
export interface EditNote {
  a: number;
  b: number;
  /** 各帧 MIDI 的中位数（带小数）。 */
  midi: number;
}

export function midiOfHz(hz: number): number {
  return 69 + 12 * Math.log2(hz / 440);
}

export function hzOfMidi(midi: number): number {
  return 440 * 2 ** ((midi - 69) / 12);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function voicedMidi(f: ArrayLike<number>, from: number, to: number): number[] {
  const values: number[] = [];
  for (let i = from; i < to; i += 1) {
    const hz = f[i];
    if (hz !== undefined && hz > 0 && Number.isFinite(hz)) values.push(midiOfHz(hz));
  }
  return values;
}

function medianMidi(f: ArrayLike<number>, a: number, b: number): number {
  const values = voicedMidi(f, a, b).sort((x, y) => x - y);
  return values.length ? values[values.length >> 1]! : 0;
}

export function marksOf(ops: EditOp[]): EditMark[] {
  return ops.flatMap((op): EditMark[] => {
    if (op.kind === 'cut') return [{ kind: 'cut', a: op.a }];
    if (op.kind === 'join') return [{ kind: 'join', a: op.a, b: op.b }];
    return [];
  });
}

/** 连着唱、相邻帧音高差不到 0.8 半音、至少 4 帧的一串帧算一个音符。 */
export function autoNotes(f: ArrayLike<number>): EditNote[] {
  const out: EditNote[] = [];
  let a = -1;
  const push = (b: number): void => {
    if (a >= 0 && b - a >= 4) out.push({ a, b, midi: medianMidi(f, a, b) });
  };
  for (let i = 0; i <= f.length; i += 1) {
    const voiced = i < f.length && Number.isFinite(f[i]) && f[i]! > 0;
    if (!voiced) {
      push(i);
      a = -1;
      continue;
    }
    if (a < 0) {
      a = i;
      continue;
    }
    const previous = f[i - 1]!;
    if (Number.isFinite(previous) && previous > 0 && Math.abs(midiOfHz(f[i]!) - midiOfHz(previous)) > 0.8) {
      push(i);
      a = i;
    }
  }
  return out;
}

/**
 * 先自动切音符，再按顺序做剪刀和合并。`f` 可以是整首切片（0 起）或一段切片；
 * `marks` / `offset` 用整首的帧下标（参考实现里 compose 会传切片起点当 offset）。
 */
export function notesOf(f: ArrayLike<number>, marks: EditMark[] = [], offset = 0): EditNote[] {
  let out = autoNotes(f);
  for (const mark of marks) {
    if (mark.kind === 'cut') {
      const cut = mark.a - offset;
      out = out.flatMap((note) => (cut - note.a >= 2 && note.b - cut >= 2
        ? [
          { a: note.a, b: cut, midi: medianMidi(f, note.a, cut) },
          { a: cut, b: note.b, midi: medianMidi(f, cut, note.b) },
        ]
        : [note]));
    } else {
      const from = mark.a - offset;
      const to = mark.b - offset;
      const hit = out.filter((note) => note.a < to && note.b > from);
      if (hit.length < 2) continue;
      const lo = Math.min(...hit.map((note) => note.a));
      const hi = Math.max(...hit.map((note) => note.b));
      out = [
        ...out.filter((note) => !hit.includes(note)),
        { a: lo, b: hi, midi: medianMidi(f, lo, hi) },
      ].sort((x, y) => x.a - y.a);
    }
  }
  return out;
}

/**
 * 把 ops 按顺序叠加到 plan（缺省用 raw）上得到目标 f0。返回新数组，不改传入值。
 * - shift：区间内所有有声帧乘同一个频率比；
 * - source：区间内逐帧写回 raw 或 plan（恢复自动 / 用测到的）；
 * - draw：区间内原本有音的帧改成 op.hz 里对应的 Hz（0 表示不改）；
 * - snap / tune：按当前剪并后的音符切分，把每个音中心对准半音并可选压平起伏。
 */
export function compose(raw: number[], plan: number[] | null, ops: EditOp[]): number[] {
  const base = plan ?? raw;
  const length = Math.max(raw.length, base.length);
  const baseAt = (index: number): number => {
    if (index < base.length) return base[index] ?? 0;
    if (index < raw.length) return raw[index] ?? 0;
    return 0;
  };
  const clean = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
  const f: number[] = new Array<number>(length);
  for (let i = 0; i < length; i += 1) f[i] = clean(baseAt(i));

  for (let k = 0; k < ops.length; k += 1) {
    const op = ops[k]!;
    if (op.kind === 'cut' || op.kind === 'join') continue;
    const a = Math.max(0, Math.min(length, Math.trunc(op.a)));
    const b = Math.max(a, Math.min(length, Math.trunc(op.b)));
    if (a === b) continue;
    if (op.kind === 'snap' || op.kind === 'tune') {
      const center = op.kind === 'snap' ? 1 : clamp01(op.center);
      const flatten = op.kind === 'snap' ? 0 : clamp01(op.flatten);
      const marks = marksOf(ops.slice(0, k));
      for (const note of notesOf(f.slice(a, b), marks, a)) {
        const target = note.midi + (Math.round(note.midi) - note.midi) * center;
        for (let i = a + note.a; i < a + note.b && i < length; i += 1) {
          const value = f[i]!;
          if (!(value > 0)) continue;
          const moved = target + (midiOfHz(value) - note.midi) * (1 - flatten);
          f[i] = Number(hzOfMidi(moved).toFixed(3));
        }
      }
      continue;
    }
    for (let i = a; i < b; i += 1) {
      if (op.kind === 'source') {
        f[i] = clean(op.source === 'raw' ? (raw[i] ?? 0) : baseAt(i));
      } else if (op.kind === 'draw') {
        const hz = op.hz[i - op.a];
        if (f[i]! > 0 && hz !== undefined && Number.isFinite(hz) && hz > 0) f[i] = hz;
      } else if (f[i]! > 0) {
        f[i] = Number((f[i]! * 2 ** (op.semitones / 12)).toFixed(3));
      }
    }
  }
  return f;
}

/** 画笔笔迹（帧 → Hz）→ draw op：3 帧滑动平均抹平手抖，存到 0.1 Hz；只保留有声帧上的笔迹。 */
export function drawOpFromFrames(frames: Map<number, number>): Extract<EditOp, { kind: 'draw' }> | null {
  const keys = [...frames.keys()].filter((key) => Number.isFinite(key) && key >= 0).map((key) => Math.round(key));
  if (!keys.length) return null;
  const a = Math.min(...keys);
  const b = Math.max(...keys) + 1;
  const hz = new Array<number>(b - a).fill(0);
  for (let k = 0; k < b - a; k += 1) {
    const i = a + k;
    const own = frames.get(i);
    if (own === undefined || !(own > 0)) continue;
    let sum = 0;
    let count = 0;
    for (let j = -1; j <= 1; j += 1) {
      const value = frames.get(i + j);
      if (value !== undefined && Number.isFinite(value) && value > 0) {
        sum += value;
        count += 1;
      }
    }
    if (count > 0) hz[k] = Math.round((sum / count) * 10) / 10;
  }
  return { a, b, kind: 'draw', hz };
}

/** 读入 / 落盘的 ops 文件：版本号 + ops 数组。 */
export interface OpsFile {
  version: 1;
  ops: EditOp[];
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 把未知来源的数据（`out/f0-ops.json`、前端状态）收敛成合法 ops：
 * 兼容旧的纯数组格式，丢弃坏条目；任何字段不合法就跳过那一条，不抛错。
 */
export function normalizeOps(value: unknown): EditOp[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === 'object' && Array.isArray((value as { ops?: unknown }).ops)
      ? (value as { ops: unknown[] }).ops
      : [];
  const out: EditOp[] = [];
  for (const item of list) {
    if (out.length >= 10000) break;
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    const kind = raw.kind;
    const rawA = finiteNumber(raw.a);
    const rawB = finiteNumber(raw.b);
    if (rawA === null || rawB === null) continue;
    const a = Math.max(0, Math.round(rawA));
    const b = Math.max(a, Math.round(rawB));
    if (kind === 'shift') {
      const semitones = finiteNumber(raw.semitones);
      if (semitones === null || semitones === 0 || b <= a) continue;
      out.push({ a, b, kind: 'shift', semitones: Math.max(-48, Math.min(48, semitones)) });
    } else if (kind === 'source') {
      if (raw.source !== 'raw' && raw.source !== 'plan') continue;
      if (b <= a) continue;
      out.push({ a, b, kind: 'source', source: raw.source });
    } else if (kind === 'snap') {
      if (b <= a) continue;
      out.push({ a, b, kind: 'snap' });
    } else if (kind === 'tune') {
      if (b <= a) continue;
      out.push({
        a,
        b,
        kind: 'tune',
        center: clamp01(finiteNumber(raw.center) ?? 0),
        flatten: clamp01(finiteNumber(raw.flatten) ?? 0),
      });
    } else if (kind === 'draw') {
      if (!Array.isArray(raw.hz) || b <= a) continue;
      const width = b - a;
      const hz: number[] = new Array<number>(width);
      let valid = true;
      for (let i = 0; i < width; i += 1) {
        const value = finiteNumber(raw.hz[i]);
        if (value === null) { valid = false; break; }
        hz[i] = value > 0 ? value : 0;
      }
      if (!valid) continue;
      out.push({ a, b, kind: 'draw', hz });
    } else if (kind === 'cut') {
      out.push({ a, b: a + 1, kind: 'cut' });
    } else if (kind === 'join') {
      if (b <= a) continue;
      out.push({ a, b, kind: 'join' });
    }
  }
  return out;
}

export function parseOpsFile(text: string): EditOp[] {
  try {
    return normalizeOps(JSON.parse(text) as unknown);
  } catch {
    return [];
  }
}

export function serializeOpsFile(ops: EditOp[]): string {
  const file: OpsFile = { version: 1, ops };
  return `${JSON.stringify(file)}\n`;
}

/** 撤销 / 重做：保留最近 HISTORY_LIMIT 步。 */
export const HISTORY_LIMIT = 20;

export interface OpsHistory {
  past: EditOp[][];
  present: EditOp[];
  future: EditOp[][];
}

export function createHistory(initial: EditOp[] = []): OpsHistory {
  return { past: [], present: initial, future: [] };
}

/** 提交新的一步：压入历史（超出 20 步丢最早）、清空重做栈。 */
export function pushOps(history: OpsHistory, next: EditOp[]): OpsHistory {
  const past = [...history.past, history.present];
  while (past.length > HISTORY_LIMIT) past.shift();
  return { past, present: next, future: [] };
}

export function undoOps(history: OpsHistory): OpsHistory {
  if (!history.past.length) return history;
  const present = history.past[history.past.length - 1]!;
  return {
    past: history.past.slice(0, -1),
    present,
    future: [history.present, ...history.future],
  };
}

export function redoOps(history: OpsHistory): OpsHistory {
  if (!history.future.length) return history;
  const [present, ...future] = history.future;
  const past = [...history.past, history.present];
  while (past.length > HISTORY_LIMIT) past.shift();
  return { past, present: present!, future };
}

/** 当前 ops 与上次保存的是否不同。 */
export function opsDirty(saved: EditOp[], current: EditOp[]): boolean {
  return JSON.stringify(saved) !== JSON.stringify(current);
}
