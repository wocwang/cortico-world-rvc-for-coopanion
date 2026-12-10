/** 段落试听的播放窗口：前后各留 pad 秒上下文，并夹在整首时长内。 */
export interface PreviewWindow {
  from: number;
  to: number;
}

export function segmentWindow(start: number, end: number, duration: number, pad = 0.3): PreviewWindow {
  const limit = duration > 0 ? duration : Math.max(0, end + pad);
  const from = Math.max(0, Math.min(start, limit) - pad);
  const to = Math.min(limit, Math.max(end, from) + pad);
  return { from, to: Math.max(from, to) };
}

/** 波形时间轴：`m:ss.s`，四舍五入到 0.1 秒。 */
export function formatAxisTime(seconds: number): string {
  const tenths = Math.round(Math.max(0, Number.isFinite(seconds) ? seconds : 0) * 10);
  const minutes = Math.floor(tenths / 600);
  const secs = Math.floor((tenths % 600) / 10);
  const rest = tenths % 10;
  return `${minutes}:${secs.toString().padStart(2, '0')}.${rest}`;
}

/** 波形视窗（秒）。所有叠加层都用它换算横坐标，避免各画各的。 */
export interface WaveView {
  from: number;
  to: number;
}

/** 时间（秒）→ 画布 x。波形、音高曲线、热力条、选区与时间轴共用这一条换算。 */
export function viewX(time: number, width: number, view: WaveView): number {
  return ((time - view.from) / Math.max(1e-6, view.to - view.from)) * width;
}

/** 以指针在画布上的比例位置为锚点缩放视窗；结果夹在 [0, duration]，跨度不小于 minSpanSec。 */
export function zoomView(
  view: WaveView,
  anchorRatio: number,
  factor: number,
  duration: number,
  minSpanSec = 0.5,
): WaveView {
  const limit = duration > 0 ? duration : 0;
  if (!(limit > 0)) return { from: 0, to: 0 };
  const ratio = Math.min(1, Math.max(0, anchorRatio));
  const span0 = Math.max(0, view.to - view.from);
  const anchor = view.from + ratio * span0;
  const span = Math.min(limit, Math.max(Math.min(minSpanSec, limit), span0 * factor));
  let from = anchor - ratio * span;
  if (from < 0) from = 0;
  if (from + span > limit) from = Math.max(0, limit - span);
  return { from, to: Math.min(limit, from + span) };
}

/** 一个数据桶（第 index 个，共 count 个）在视窗里的矩形；完全在视窗外返回 null。 */
export function bucketRect(
  index: number,
  count: number,
  durationSec: number,
  width: number,
  view: WaveView,
): { x: number; width: number } | null {
  if (!(count > 0) || !(durationSec > 0) || !(width > 0)) return null;
  const bucketDur = durationSec / count;
  const x1 = viewX(index * bucketDur, width, view);
  const x2 = viewX((index + 1) * bucketDur, width, view);
  if (x2 < 0 || x1 > width) return null;
  return { x: x1, width: Math.max(1, x2 - x1) };
}

/** 滚轮事件是否落在波形区域（画布矩形）内；边界算命中。 */
export function wheelHitsWave(
  rect: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): boolean {
  return clientX >= rect.left && clientX <= rect.left + rect.width
    && clientY >= rect.top && clientY <= rect.top + rect.height;
}

/** 与波形共用 [from,to] 视窗的刻度；默认起点 / 中点 / 终点三个。 */
export function waveAxisTicks(from: number, to: number, count = 3): Array<{ ratio: number; seconds: number; label: string }> {
  const start = Number.isFinite(from) ? from : 0;
  const end = Number.isFinite(to) && to > start ? to : start + 1;
  const ticks = Math.max(3, Math.floor(count) || 3);
  return Array.from({ length: ticks }, (_, index) => {
    const ratio = index / (ticks - 1);
    const seconds = start + (end - start) * ratio;
    return { ratio, seconds, label: formatAxisTime(seconds) };
  });
}

/** 列表分页结果；页码从 0 开始，越界会自动夹到合法范围。 */
export interface PagedItems<T> {
  page: number;
  pages: number;
  items: T[];
}

/** 每页最多 `pageSize` 项；0 项时仍是 1 页、空列表。 */
export function paginate<T>(items: readonly T[], page: number, pageSize = 12): PagedItems<T> {
  const size = Math.max(1, Math.floor(pageSize) || 1);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const safe = Math.min(Math.max(0, Math.floor(page) || 0), pages - 1);
  return { page: safe, pages, items: items.slice(safe * size, safe * size + size) };
}
