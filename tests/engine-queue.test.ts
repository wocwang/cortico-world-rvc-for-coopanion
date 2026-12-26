import { describe, expect, it } from 'vitest';
import { RvcEngine, type MixerPhraseRequest } from '../src/engine.ts';
import { PREVIEW_BUFFER_LIMIT, putPreviewBuffer, touchPreviewBuffer } from '../src/webui/mixer/player.ts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function fakeEngine(): { engine: RvcEngine; lines: Array<Record<string, unknown>>; emit: (payload: Record<string, unknown>) => void } {
  const engine = new RvcEngine({
    pythonPath: 'python', codeDir: 'code', voicesDir: 'voices', assetsDir: 'assets', scriptPath: 'worker.py',
  });
  const lines: Array<Record<string, unknown>> = [];
  const internal = engine as unknown as { st: unknown; child: unknown; onLine: (line: string) => void };
  internal.child = {
    stdin: {
      writable: true,
      write: (line: string) => {
        lines.push(JSON.parse(line) as Record<string, unknown>);
        return true;
      },
    },
  };
  internal.st = { phase: 'ready', device: 'cuda', model: 'v', pid: 1, detail: null, startMs: 0 };
  return {
    engine,
    lines,
    emit: (payload) => internal.onLine(JSON.stringify(payload)),
  };
}

function phraseReq(startSec: number): MixerPhraseRequest {
  return {
    stem: 'vocals.wav', startSec, endSec: startSec + 1, f0Curve: [440], pitch: 0, output: `out-${startSec}.wav`,
  };
}

describe('engine 最新试听覆盖旧请求', () => {
  it('新的「她的声音」请求取消在跑的旧请求并以 cancelled 拒绝；旧结果到达被丢弃', async () => {
    const { engine, lines, emit } = fakeEngine();
    const first = engine.mixerPhrase(phraseReq(1));
    await tick();
    expect(lines).toHaveLength(1);
    const firstId = lines[0]!.id as number;

    const second = engine.mixerPhrase(phraseReq(2));
    await expect(first).rejects.toMatchObject({ kind: 'cancelled' });
    await tick();
    const secondLine = lines.find((line) => line.startSec === 2);
    expect(secondLine).toBeTruthy();
    // 旧请求的迟到结果不应影响新请求
    emit({ type: 'result', id: firstId, ok: true, ms: 10, sampleRate: 44100, durationSec: 1, startSec: 1, endSec: 2 });
    const secondId = secondLine!.id as number;
    emit({ type: 'result', id: secondId, ok: true, ms: 12, sampleRate: 44100, durationSec: 1, startSec: 2, endSec: 3 });
    await expect(second).resolves.toMatchObject({ startSec: 2, endSec: 3, durationSec: 1 });
  });

  it('排队中的旧试听请求被新请求顶掉时不再下发给 worker', async () => {
    const { engine, lines, emit } = fakeEngine();
    const a = engine.mixerPhrase(phraseReq(11));
    await tick();
    const b = engine.mixerPhrase(phraseReq(22));
    const c = engine.mixerPhrase(phraseReq(33));
    await expect(a).rejects.toMatchObject({ kind: 'cancelled' });
    await expect(b).rejects.toMatchObject({ kind: 'cancelled' });
    await tick();
    await tick();
    const starts = lines.map((line) => line.startSec);
    expect(starts).toContain(11);
    expect(starts).not.toContain(22);
    expect(starts).toContain(33);
    const last = lines[lines.length - 1]!;
    expect(last.startSec).toBe(33);
    emit({ type: 'result', id: last.id, ok: true, ms: 5, sampleRate: 44100, durationSec: 1, startSec: 33, endSec: 34 });
    await expect(c).resolves.toMatchObject({ startSec: 33, endSec: 34 });
  });

  it('频谱与伴奏也按同组最新覆盖（不同操作互不取消）', async () => {
    const { engine, lines, emit } = fakeEngine();
    const spec1 = engine.mixerSpec({ path: 'a.wav' });
    const spec2 = engine.mixerSpec({ path: 'b.wav' });
    await expect(spec1).rejects.toMatchObject({ kind: 'cancelled' });
    await tick();
    const written = lines.map((line) => `${line.op}:${line.path ?? ''}`);
    expect(written).toContain('mixerSpec:b.wav');
    expect(written).not.toContain('mixerSpec:a.wav');
    const specLine = lines.find((line) => line.op === 'mixerSpec' && line.path === 'b.wav')!;
    emit({
      type: 'result', id: specLine.id, ok: true, ms: 3,
      spec: { bins: 1, midiLow: 36, binsPerSemitone: 3, frames: 1, frameRate: 50, durationSec: 1, format: 'u8', data: '' },
    });
    await expect(spec2).resolves.toMatchObject({ bins: 1 });

    const acc1 = engine.mixerAccomp({ inst: 'i', shift: 1, output: 'o1' });
    const acc2 = engine.mixerAccomp({ inst: 'i', shift: 2, output: 'o2' });
    await expect(acc1).rejects.toMatchObject({ kind: 'cancelled' });
    await tick();
    await tick();
    expect(lines.some((line) => line.op === 'mixerAccomp' && line.shift === 2)).toBe(true);
    expect(lines.some((line) => line.op === 'mixerAccomp' && line.shift === 1)).toBe(false);
    const accLine = lines.find((line) => line.op === 'mixerAccomp' && line.shift === 2)!;
    emit({ type: 'result', id: accLine.id, ok: true, ms: 2, sampleRate: 44100, durationSec: 1, shift: 2 });
    await expect(acc2).resolves.toMatchObject({ shift: 2, sampleRate: 44100 });
  });
});

describe('试听解码缓存 LRU 上限', () => {
  it('同首歌的分轨/成品/伴奏缓存最多留 PREVIEW_BUFFER_LIMIT 条，命中会刷新顺序', () => {
    const map = new Map<string, number>();
    for (let i = 0; i < PREVIEW_BUFFER_LIMIT + 3; i += 1) putPreviewBuffer(map, `k${i}`, i);
    expect(map.size).toBe(PREVIEW_BUFFER_LIMIT);
    expect(map.has('k0')).toBe(false);
    expect(map.has('k2')).toBe(false);
    expect(map.has(`k${PREVIEW_BUFFER_LIMIT + 2}`)).toBe(true);

    expect(touchPreviewBuffer(map, 'k3')).toBe(3);
    putPreviewBuffer(map, 'new', 99);
    expect(map.size).toBe(PREVIEW_BUFFER_LIMIT);
    // k3 刚被访问过，不该被淘汰；更早的 k4 被丢
    expect(map.has('k3')).toBe(true);
    expect(map.has('k4')).toBe(false);
    expect(touchPreviewBuffer(map, 'missing')).toBeUndefined();
  });
});
