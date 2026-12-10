import { describe, expect, it } from 'vitest';
import {
  chunkToggles,
  configGroups,
  effectiveChunkMode,
  resolveChunkMode,
  RVC_DEFAULTS,
} from '../src/config.ts';
import { readConvertJob } from '../src/server.ts';
import { sessionChunkMode } from '../src/session.ts';

const body = (fields: Record<string, string>) => ({
  fields,
  file: { filename: 'a.wav', data: Buffer.from('RIFF') },
});

describe('长音频三态：互斥映射与旧值迁移', () => {
  it('三态映射到 worker 的 chunk / silenceChunk，整段时静音分片显式关闭', () => {
    expect(chunkToggles('full')).toEqual({ chunk: false, silenceChunk: false });
    expect(chunkToggles('fixed')).toEqual({ chunk: true, silenceChunk: false });
    expect(chunkToggles('silence')).toEqual({ chunk: true, silenceChunk: true });
  });

  it('旧持久化值：chunk + silenceChunk 的三种组合', () => {
    expect(resolveChunkMode(undefined, true, true)).toBe('silence');
    expect(resolveChunkMode(undefined, true, false)).toBe('fixed');
    expect(resolveChunkMode(undefined, false, true)).toBe('full');
    expect(resolveChunkMode(undefined, false, false)).toBe('full');
    // 已经有显式三态时优先，不再看旧布尔量。
    expect(resolveChunkMode('full', true, true)).toBe('full');
    expect(resolveChunkMode('fixed', true, true)).toBe('fixed');
  });

  it('配置：旧 silenceChunk 迁移；两者都没有时默认按静音切', () => {
    expect(effectiveChunkMode({})).toBe('silence');
    expect(effectiveChunkMode({ silenceChunk: true })).toBe('silence');
    expect(effectiveChunkMode({ silenceChunk: false })).toBe('fixed');
    expect(effectiveChunkMode({ chunkMode: 'full', silenceChunk: true })).toBe('full');
    // chunkMode 不写进默认值，否则旧配置的 silenceChunk 会被默认值遮住。
    expect('chunkMode' in RVC_DEFAULTS).toBe(false);
  });

  it('会话：旧 chunk 布尔量迁移，新会话直接用 chunkMode', () => {
    expect(sessionChunkMode({ chunkMode: 'silence' })).toBe('silence');
    expect(sessionChunkMode({ chunk: false })).toBe('full');
    expect(sessionChunkMode({ chunk: true }, false)).toBe('fixed');
    expect(sessionChunkMode({ chunk: true }, true)).toBe('silence');
  });

  it('HTTP 接口接受 chunkMode，旧 chunk 仍然兼容', () => {
    expect(readConvertJob(body({ chunkMode: 'full' })).chunk).toBe(false);
    expect(readConvertJob(body({ chunkMode: 'silence' })).chunk).toBe(true);
    expect(readConvertJob(body({ chunk: '0' })).chunk).toBe(false);
    expect(() => readConvertJob(body({ chunkMode: 'nope' }))).toThrow(/chunkMode/);
  });
});

describe('配置收敛：分组、默认值与被删项', () => {
  const groups = configGroups('zh');
  const props = (id: string) => groups.find((g) => g.id === id)?.schema.properties ?? {};

  it('分离档只剩翻唱页一个入口：设置页不再有 highSeparator', () => {
    const service = props('world:rvc:service');
    expect(service['worlds.rvc.highSeparator']).toBeUndefined();
    // 配置键本身还在，翻唱页的档位仍会写它。
    expect('highSeparator' in RVC_DEFAULTS).toBe(true);
  });

  it('静音点分片不再是独立项，三态只由面板控制', () => {
    const advanced = {
      ...props('world:rvc:advanced'),
      ...props('world:rvc'),
    };
    expect(advanced['worlds.rvc.silenceChunk']).toBeUndefined();
    expect(advanced['worlds.rvc.chunkMode']).toBeUndefined();
  });

  it('自动定调、拆主唱、去混响不再出现在设置页，配置键与默认值保留', () => {
    const convert = props('world:rvc');
    expect(convert['worlds.rvc.autoKey']).toBeUndefined();
    expect(convert['worlds.rvc.splitLead']).toBeUndefined();
    expect(convert['worlds.rvc.dereverb']).toBeUndefined();
    // 翻唱页的「本次覆盖」仍从配置读初始值与回落值。
    expect(RVC_DEFAULTS.autoKey).toBe(false);
    expect(RVC_DEFAULTS.splitLead).toBe(false);
    expect(RVC_DEFAULTS.dereverb).toBe(false);
  });

  it('输出保护与高音修复整组不再出现在设置页，配置键与默认值保留', () => {
    expect(groups.some((g) => g.id === 'world:rvc:protect')).toBe(false);
    expect(groups.some((g) => g.id === 'world:rvc:pitchfix')).toBe(false);
    expect(RVC_DEFAULTS.breathGuard).toBe(true);
    expect(RVC_DEFAULTS.highGuard).toBe(true);
    expect(RVC_DEFAULTS.f0OctaveFix).toBe(false);
    expect(RVC_DEFAULTS.highRescue).toBe(false);
  });
});
