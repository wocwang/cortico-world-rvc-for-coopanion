/**
 * 调音台主题：手动模式（自动 / 深色 / 浅色）、自动深浅色解析与主题切换时的调色板插值。
 * 纯函数不碰 DOM；读写属性与监听由 panel.ts 负责。
 */
import type { MixerPalette } from './draw.ts';

export type MixerThemeMode = 'auto' | 'dark' | 'light';
export type ResolvedTheme = 'dark' | 'light';

export const THEME_MODES: readonly MixerThemeMode[] = ['auto', 'dark', 'light'];
/** 面板局部存储键：记住上次选的配色模式，默认自动。 */
export const MIXER_THEME_MEMO_KEY = 'mixerTheme';

export function normalizeThemeMode(value: unknown): MixerThemeMode {
  return value === 'dark' || value === 'light' || value === 'auto' ? value : 'auto';
}

/**
 * 解析实际明暗：
 * 1. 手动固定深色 / 浅色时优先用它；
 * 2. 自动时先跟宿主的 `data-color-mode`（宿主 WebUI 的深浅色，含它自己的自动 / 手动设置）；
 * 3. 宿主没有标记时再跟浏览器的 `prefers-color-scheme`。
 */
export function resolveTheme(
  mode: MixerThemeMode,
  hostMode: string | null | undefined,
  prefersDark: boolean,
): ResolvedTheme {
  if (mode === 'dark' || mode === 'light') return mode;
  const host = String(hostMode ?? '').trim().toLowerCase();
  if (host === 'dark' || host === 'light') return host;
  return prefersDark ? 'dark' : 'light';
}

export type Rgba = [number, number, number, number];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 解析 `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa` / `rgb()` / `rgba()`；解析失败返回 null。 */
export function parseColor(input: string): Rgba | null {
  const text = String(input ?? '').trim();
  if (!text) return null;
  if (text.startsWith('#')) {
    const hex = text.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const parts = hex.split('').map((ch) => Number.parseInt(ch + ch, 16));
      if (parts.some((value) => Number.isNaN(value))) return null;
      return [parts[0]!, parts[1]!, parts[2]!, hex.length === 4 ? parts[3]! / 255 : 1];
    }
    if (hex.length === 6 || hex.length === 8) {
      const parts: number[] = [];
      for (let index = 0; index < hex.length; index += 2) {
        parts.push(Number.parseInt(hex.slice(index, index + 2), 16));
      }
      if (parts.some((value) => Number.isNaN(value))) return null;
      return [parts[0]!, parts[1]!, parts[2]!, hex.length === 8 ? parts[3]! / 255 : 1];
    }
    return null;
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(text);
  if (!match) return null;
  const parts = match[1]!.split(/[\s,/]+/).filter(Boolean).map((part) => Number.parseFloat(part));
  if (parts.length < 3 || parts.slice(0, 3).some((value) => !Number.isFinite(value))) return null;
  const alpha = parts.length >= 4 && Number.isFinite(parts[3]!) ? parts[3]! : 1;
  return [clamp(parts[0]!, 0, 255), clamp(parts[1]!, 0, 255), clamp(parts[2]!, 0, 255), clamp(alpha, 0, 1)];
}

export function formatColor(rgba: Rgba): string {
  const r = Math.round(clamp(rgba[0], 0, 255));
  const g = Math.round(clamp(rgba[1], 0, 255));
  const b = Math.round(clamp(rgba[2], 0, 255));
  const alpha = Math.round(clamp(rgba[3], 0, 1) * 1000) / 1000;
  return alpha >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 两套调色板按 t（0..1）插值，用于主题切换时的 Canvas 平滑过渡；无法解析的颜色直接取目标值。 */
export function mixPalette(from: MixerPalette, to: MixerPalette, t: number): MixerPalette {
  const ratio = clamp(Number.isFinite(t) ? t : 0, 0, 1);
  if (ratio <= 0) return { ...from };
  if (ratio >= 1) return { ...to };
  const out: Record<string, string | number> = { ...to };
  for (const key of Object.keys(to) as Array<keyof MixerPalette>) {
    if (key === 'specAlpha') {
      out.specAlpha = from.specAlpha + (to.specAlpha - from.specAlpha) * ratio;
      continue;
    }
    const a = parseColor(from[key] as string);
    const b = parseColor(to[key] as string);
    if (!a || !b) {
      out[key] = ratio < 0.5 ? (from[key] as string) : (to[key] as string);
      continue;
    }
    out[key] = formatColor([
      a[0] + (b[0] - a[0]) * ratio,
      a[1] + (b[1] - a[1]) * ratio,
      a[2] + (b[2] - a[2]) * ratio,
      a[3] + (b[3] - a[3]) * ratio,
    ]);
  }
  return out as unknown as MixerPalette;
}
