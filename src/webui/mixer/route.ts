/**
 * 调音台在宿主 WebUI 里的路由：`#/provider/world%3A<id>/mixer?session=<会话编号>`。
 * 纯函数，不依赖 DOM 与样式，单测直接引用。
 */
import { RVC_ID } from '../../config.ts';

const PROVIDER_ROUTE = 'provider';
const worldPage = (): string => encodeURIComponent(`world:${RVC_ID}`);
const rvcPath = (panel: string): string => `#/${PROVIDER_ROUTE}/${worldPage()}/${encodeURIComponent(panel)}`;

/** 调音台面板的 hash 路由（带会话编号）。 */
export function mixerPanelHash(sessionId: string): string {
  return `${rvcPath('mixer')}?session=${encodeURIComponent(sessionId)}`;
}

/** 打开调音台的完整地址：用宿主当前的 origin / 路径拼上 hash 路由。 */
export function mixerUrl(loc: { origin: string; pathname: string; search: string }, sessionId: string): string {
  return `${loc.origin}${loc.pathname}${loc.search}${mixerPanelHash(sessionId)}`;
}

/** 从 location.hash 里取会话编号；没有或为空返回空串。 */
export function sessionFromHash(hash: string): string {
  const start = hash.indexOf('?');
  if (start < 0) return '';
  try {
    return new URLSearchParams(hash.slice(start + 1)).get('session')?.trim() ?? '';
  } catch {
    return '';
  }
}

/** RVC 翻唱页的 hash 路由：调音台里的「返回」在标签页关不掉时退回这里。 */
export function rvcCoverHash(): string {
  return rvcPath('cover');
}
