/**
 * 调音台配色主题（纯函数，便于单测）：
 * 都是深色系，保证频谱、目标曲线与音符在卷帘上保持足够对比度；
 * 具体颜色在 style.css 里按 `dialog.rvc-mixer[data-mixer-theme="..."]` 覆盖。
 */
export const MIXER_THEME_IDS = ['dark', 'forest', 'violet', 'sunset'] as const;

export type MixerThemeId = (typeof MIXER_THEME_IDS)[number];

export const MIXER_THEME_STORAGE_KEY = 'rvc-mixer-theme';
export const MIXER_THEME_MEMO_KEY = 'mixerTheme';

export function isMixerThemeId(value: unknown): value is MixerThemeId {
  return typeof value === 'string' && (MIXER_THEME_IDS as readonly string[]).includes(value);
}

/** 非法 / 旧值一律回落到默认深蓝主题。 */
export function normalizeMixerTheme(value: unknown): MixerThemeId {
  return isMixerThemeId(value) ? value : 'dark';
}
