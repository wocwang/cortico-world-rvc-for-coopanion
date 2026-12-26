/**
 * 调音台在宿主 WebUI 里的路由：`#/provider/world%3A<id>/cover?mixer=<会话编号>`。
 * 调音台不单独占面板页签（避免 RVC 页多出一栏），由翻唱面板在 hash 带 `mixer` 时挂载全屏调音台。
 * 纯函数，不依赖 DOM 与样式，单测直接引用。
 */
import { RVC_ID } from '../../config.ts';

const PROVIDER_ROUTE = 'provider';
const worldPage = (): string => encodeURIComponent(`world:${RVC_ID}`);
const rvcPath = (panel: string): string => `#/${PROVIDER_ROUTE}/${worldPage()}/${encodeURIComponent(panel)}`;

/** 调音台 hash 路由（挂在翻唱面板上，带会话编号）。 */
export function mixerPanelHash(sessionId: string): string {
  return `${rvcPath('cover')}?mixer=${encodeURIComponent(sessionId)}`;
}

/**
 * 打开调音台的完整地址。
 * Coopanion 的 Electron 窗口对同源 127.0.0.1 地址的 window.open 会另开 Electron 子窗口；
 * 改写成 localhost 并落到根 WebUI（`/`），Coopanion 会交给 shell.openExternal，在系统默认浏览器里打开。
 * 普通浏览器里已经是 localhost 或别的地址时保持原主机。
 */
export function mixerUrl(loc: { protocol: string; hostname: string; port: string }, sessionId: string): string {
  const host = loc.hostname === '127.0.0.1' ? 'localhost' : loc.hostname;
  const port = loc.port ? `:${loc.port}` : '';
  return `${loc.protocol}//${host}${port}/${mixerPanelHash(sessionId)}`;
}

/** 从 location.hash 里取调音台的会话编号；没有返回空串。 */
export function mixerSessionFromHash(hash: string): string {
  const start = hash.indexOf('?');
  if (start < 0) return '';
  try {
    return new URLSearchParams(hash.slice(start + 1)).get('mixer')?.trim() ?? '';
  } catch {
    return '';
  }
}

/** hash 里是否带了 mixer 参数（`?mixer=` 空值也算，表示打开调音台但默认空选）。 */
export function isMixerHash(hash: string): boolean {
  const start = hash.indexOf('?');
  if (start < 0) return false;
  try {
    return new URLSearchParams(hash.slice(start + 1)).has('mixer');
  } catch {
    return false;
  }
}

/** RVC 翻唱页的 hash 路由（不带 mixer 参数，回到普通翻唱面板）。 */
export function rvcCoverHash(): string {
  return rvcPath('cover');
}
