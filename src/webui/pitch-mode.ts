/** 音高数字框：手动且不在忙时可用；自动定调时必须真正禁用（原生 disabled 拦上下键与输入）。 */
export type PitchMode = 'manual' | 'auto';

export function pitchInputLocked(mode: PitchMode, busy: boolean): boolean {
  return busy || mode === 'auto';
}
