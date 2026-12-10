import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { pitchInputLocked } from '../src/webui/pitch-mode.ts';

const CLIENT = fileURLToPath(new URL('../src/webui/client.ts', import.meta.url));

describe('音高数字框的禁用状态', () => {
  it('自动定调时无论忙闲都必须真正禁用，手动时只在忙时禁用', () => {
    expect(pitchInputLocked('auto', false)).toBe(true);
    expect(pitchInputLocked('auto', true)).toBe(true);
    expect(pitchInputLocked('manual', false)).toBe(false);
    expect(pitchInputLocked('manual', true)).toBe(true);
  });

  it('面板把 locked 写进原生 disabled，且轮询不会再用 busy 覆盖自动禁用', () => {
    const source = readFileSync(CLIENT, 'utf8');
    // 原生 disabled 同时拦住上下键、滚轮与直接输入。
    expect(source).toContain('pitch.disabled = locked;');
    // 轮询路径统一走 syncPitchMode，不能残留 `pitch.disabled = busy`。
    expect(source).toContain('syncPitchMode();');
    expect(source).not.toContain('pitch.disabled = busy;');
  });
});
