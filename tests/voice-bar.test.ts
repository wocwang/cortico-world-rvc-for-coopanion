import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildVoiceBarParts, encodePcm16Wav, isVoiceBarWav, prepareVoiceBarFile, resampleMono,
} from '../src/voice-bar.ts';
import { parseWav } from '../src/wav.ts';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tone(seconds: number, sampleRate: number): Buffer {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let index = 0; index < samples.length; index += 1) {
    samples[index] = Math.sin(2 * Math.PI * 440 * index / sampleRate) * 0.2;
  }
  return encodePcm16Wav(samples, sampleRate);
}

describe('语音条 WAV 整理', () => {
  it('合规且不超限的 WAV 原样保留', () => {
    const wav = tone(0.5, 48000);
    const parts = buildVoiceBarParts(wav, 1024 * 1024)!;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.transcoded).toBe(false);
    expect(parts[0]!.wav).toBe(wav);
    expect(isVoiceBarWav(parts[0]!.wav, 1024 * 1024)).toBe(true);
  });

  it('超过上限先降到 24 kHz，再降到 16 kHz', () => {
    const wav = tone(1, 48000);
    const at24 = buildVoiceBarParts(wav, 70_000)!;
    expect(at24).toHaveLength(1);
    expect(at24[0]!.transcoded).toBe(true);
    expect(at24[0]!.sampleRate).toBe(24000);
    expect(isVoiceBarWav(at24[0]!.wav, 70_000)).toBe(true);

    const at16 = buildVoiceBarParts(wav, 40_000)!;
    expect(at16).toHaveLength(1);
    expect(at16[0]!.sampleRate).toBe(16000);
    expect(isVoiceBarWav(at16[0]!.wav, 40_000)).toBe(true);
  });

  it('最低采样率仍装不下时按 16 kHz 切成多段', () => {
    const wav = tone(1, 48000);
    const parts = buildVoiceBarParts(wav, 10_000)!;
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => isVoiceBarWav(part.wav, 10_000))).toBe(true);
    expect(parts.map((part) => part.part)).toEqual(parts.map((_, index) => index + 1));
    expect(parts.every((part) => part.parts === parts.length && part.sampleRate === 16000)).toBe(true);
    const total = parts.reduce((sum, part) => sum + part.durationSec, 0);
    expect(total).toBeGreaterThan(0.9);
    expect(total).toBeLessThan(1.1);
  });

  it('单声道重采样保持大致时长，非法字节返回 null', () => {
    const input = new Float32Array(48000).map((_, index) => Math.sin(index / 10));
    const out = resampleMono(input, 48000, 16000);
    expect(out.length).toBe(16000);
    expect(buildVoiceBarParts(Buffer.alloc(128), 1024)).toBeNull();
    expect(parseWav(encodePcm16Wav(input, 48000))?.durationSec).toBe(1);
  });

  it('文件入口：合法 WAV 直接整理，坏 WAV 与不存在的文件返回 null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rvc-voice-bar-'));
    roots.push(dir);
    const ok = join(dir, 'ok.wav');
    writeFileSync(ok, tone(1, 48000));
    const parts = await prepareVoiceBarFile(ok, { tmpDir: dir, maxBytes: 40_000 });
    expect(parts?.length).toBe(1);
    expect(parts?.[0]?.sampleRate).toBe(16000);

    const bad = join(dir, 'bad.wav');
    writeFileSync(bad, Buffer.alloc(64));
    expect(await prepareVoiceBarFile(bad, { tmpDir: dir })).toBeNull();
    expect(await prepareVoiceBarFile(join(dir, 'missing.wav'), { tmpDir: dir })).toBeNull();
  });
});
