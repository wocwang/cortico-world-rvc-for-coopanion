/**
 * 音高编辑区的交互基础设施，从 client.ts 里抽出来便于单测：
 * - 撤回栈（自动保存成功后只更新磁盘基线，不清栈；仅切换会话时 clear）；
 * - 曲线比较与脏标记（撤回后回到磁盘状态要能清掉脏标记）；
 * - 自动保存的防抖与串行写入（失败保留未保存状态，等下次编辑或手动重试）；
 * - Ctrl/Cmd+Z 的输入框判定（在文本输入里不抢快捷键）；
 * - 同一帧内多次重绘请求合并成一次（rAF）。
 */

/** 撤回栈默认深度：20 步，超出丢最早的。 */
export const PITCH_UNDO_LIMIT = 20;

export interface CurveHistory {
  /** 记录执行前的曲线快照；超出上限时丢最早的一步。 */
  push(snapshot: readonly number[]): void;
  /** 弹出最近一步并返回快照；没有可撤回的返回 null。 */
  undo(): number[] | null;
  /** 清空历史；只在切换会话/重新载入曲线时调用，自动保存不会清栈。 */
  clear(): void;
  readonly depth: number;
  readonly canUndo: boolean;
}

export function createCurveHistory(limit = PITCH_UNDO_LIMIT): CurveHistory {
  const max = Math.max(1, Math.floor(limit) || PITCH_UNDO_LIMIT);
  const stack: number[][] = [];
  return {
    push(snapshot) {
      stack.push(Array.from(snapshot));
      if (stack.length > max) stack.shift();
    },
    undo() {
      return stack.pop() ?? null;
    },
    clear() {
      stack.length = 0;
    },
    get depth() {
      return stack.length;
    },
    get canUndo() {
      return stack.length > 0;
    },
  };
}

/** 两条曲线是否一致；浮点按 1e-6 容差，与 `restoreF0Range` 的「没改过」判据一致。 */
export function sameCurve(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
  tolerance = 1e-6,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    const left = a[index];
    const right = b[index];
    if (left === right) continue;
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    if (Math.abs(left - right) > tolerance) return false;
  }
  return true;
}

/** 当前曲线相对磁盘基线是否算「有改动」；没有曲线时永远不算脏。 */
export function curveDirty(
  current: readonly number[] | null | undefined,
  disk: readonly number[] | null | undefined,
): boolean {
  if (!current) return false;
  if (!disk) return true;
  return !sameCurve(current, disk);
}

export interface EditCurveState {
  current: readonly number[] | null;
  base: readonly number[] | null;
  dirty: boolean;
  saved: boolean;
}

/**
 * 「还原曲线」前是否需要二次确认：
 * 有未保存的改动，或磁盘上存在一条与原始检测曲线不同的编辑曲线。
 * 什么都没有（`f0-edit.csv` 不存在 / 与原始一致）时不弹窗。
 */
export function hasEditedCurve(state: EditCurveState): boolean {
  if (!state.current) return false;
  if (state.dirty) return true;
  if (!state.saved) return false;
  if (!state.base) return true;
  return !sameCurve(state.current, state.base);
}

/** 自动保存状态：idle 是还没编辑过，saving 覆盖防抖等待与在途写入。 */
export type SaveStatus = 'idle' | 'saving' | 'saved' | 'failed';

export interface AutoSaveHost {
  /** 真正落盘；失败时 reject，状态切到 failed，未保存的曲线留在内存里。 */
  write: () => Promise<void>;
  /** 状态变化回调；只有 failed 会带上错误对象。 */
  onStatus?: (status: SaveStatus, error?: unknown) => void;
  /** 防抖间隔（毫秒），默认 250。 */
  delay?: number;
  /** 注入定时器，单测用假时钟。 */
  setTimer?: (callback: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
}

export interface AutoSaver {
  /** 编辑后调用：重新计时，停顿 delay 后写一次；期间状态显示「保存中」。 */
  request(): void;
  /** 立刻写（失败后点重试也走这里）；返回本次写入完成的 Promise。 */
  flush(): Promise<void>;
  /** 取消尚未触发的写入（切换会话/卸载）；在途写入的结果不再回写状态。 */
  cancel(): void;
  readonly status: SaveStatus;
  readonly pending: boolean;
}

/**
 * 防抖 + 串行写入：连续编辑只落一次盘；写入期间再有编辑会排队，
 * 等当前写入结束后立刻用最新曲线再写一次。失败后不自动重试，
 * 保留「未保存」状态，等下一次编辑或 `flush()`（状态点重试）再写。
 */
export function createAutoSaver(host: AutoSaveHost): AutoSaver {
  const delay = Math.max(0, Math.floor(host.delay ?? 250));
  const setTimer = host.setTimer
    ?? ((callback: () => void, ms: number) => setTimeout(callback, ms) as unknown as number);
  const clearTimer = host.clearTimer
    ?? ((handle: number) => { clearTimeout(handle as unknown as ReturnType<typeof setTimeout>); });
  let timer: number | null = null;
  let active: Promise<void> | null = null;
  let queued = false;
  let status: SaveStatus = 'idle';
  let generation = 0;

  function setStatus(next: SaveStatus, error?: unknown): void {
    if (status === next) return;
    status = next;
    host.onStatus?.(next, error);
  }

  function stopTimer(): void {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  }

  async function run(): Promise<void> {
    const token = generation;
    setStatus('saving');
    try {
      await host.write();
      if (token !== generation) return;
      setStatus('saved');
    } catch (error) {
      if (token !== generation) return;
      setStatus('failed', error);
    }
  }

  function start(): Promise<void> {
    if (active) {
      queued = true;
      return active;
    }
    stopTimer();
    active = (async () => {
      await run();
      active = null;
      if (queued) {
        queued = false;
        await start();
      }
    })();
    return active;
  }

  return {
    request() {
      // 一有改动就显示「保存中…」，防抖等待期间也能看见还没落盘。
      setStatus('saving');
      stopTimer();
      timer = setTimer(() => {
        timer = null;
        void start();
      }, delay);
      if (active) queued = true;
    },
    flush() {
      stopTimer();
      return start();
    },
    cancel() {
      stopTimer();
      queued = false;
      generation += 1;
      setStatus('idle');
    },
    get status() {
      return status;
    },
    get pending() {
      return timer !== null || active !== null || queued;
    },
  };
}

export interface KeyTargetLike {
  tagName?: string;
  type?: string;
  isContentEditable?: boolean;
}

/** 文本输入类控件：Ctrl/Cmd+Z 交给它们自己处理，不能拿去撤回曲线。 */
const TEXT_INPUT_TYPES = new Set([
  'text', 'search', 'email', 'url', 'tel', 'password', 'number',
  'date', 'datetime-local', 'month', 'week', 'time',
]);

export function isTextEntryTarget(target: KeyTargetLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = String(target.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag !== 'INPUT') return false;
  return TEXT_INPUT_TYPES.has(String(target.type ?? 'text').toLowerCase());
}

export interface FrameScheduler {
  /** 请求下一帧重绘；同一帧里重复调用只画一次。 */
  schedule(): void;
  /** 取消尚未执行的重绘（例如组件卸载）。 */
  cancel(): void;
  readonly pending: boolean;
}

export interface FrameSchedulerHost {
  request?: (callback: () => void) => number;
  cancel?: (handle: number) => void;
}

/** 用 rAF 合并同一帧的多次重绘请求；宿主可注入假的 request/cancel 做单测。 */
export function createFrameScheduler(draw: () => void, host: FrameSchedulerHost = {}): FrameScheduler {
  const request = host.request ?? ((callback: () => void) => requestAnimationFrame(callback));
  const cancel = host.cancel ?? ((handle: number) => cancelAnimationFrame(handle));
  let handle: number | null = null;
  return {
    schedule() {
      if (handle !== null) return;
      handle = request(() => {
        handle = null;
        draw();
      });
    },
    cancel() {
      if (handle === null) return;
      cancel(handle);
      handle = null;
    },
    get pending() {
      return handle !== null;
    },
  };
}
