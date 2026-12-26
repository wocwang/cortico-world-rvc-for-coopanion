import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger, WorldHost } from 'cortico/core/types.ts';
import { RVC_DEFAULTS } from '../src/config.ts';
import { HOARSE_DEFAULT, HOARSE_LEN, readHoarseTable } from '../src/hoarse.ts';
import { MIXER_LAYERS, mixerLayerSources, parseLrc, resolveMixerLayer, singableRange } from '../src/mixer.ts';
import { createSession, writeSession, type RefineSession } from '../src/session.ts';
import { RvcWorld } from '../src/world.ts';
import { compose, parseOpsFile, type EditOp } from '../src/pitch-ops.ts';
import {
  DARK_PALETTE, LIGHT_PALETTE, buildSpecCanvas, readMixerPalette, renderOverview, renderRoll,
} from '../src/webui/mixer/draw.ts';
import { mixPalette, normalizeThemeMode, parseColor, resolveTheme } from '../src/webui/mixer/theme.ts';
import { decodeSpec, fitViewport, clockTime, isBlackKey, midiOf, hzOf, noteName } from '../src/webui/mixer/view.ts';
import {
  KEY_W, MIDI_HI, MIDI_LO, MIN_SPAN_SEC, SEMITONES, SPEC_LUT, backingShiftSemis, bottomMidi, clampViewport,
  midiToY, minimapTime, minimapX, noteOutOfRange, panTime, plotBox, rollNotes, timeGridStep, timeToX, xToTime,
  yToMidi, zoomPitch, zoomTime,
} from '../src/webui/mixer/view.ts';
import { f0Fingerprint } from '../src/webui/mixer/player.ts';

const roots: string[] = [];
const worlds: RvcWorld[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const world of worlds.splice(0)) await world.stop();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeContext(): {
  ctx: CanvasRenderingContext2D;
  calls: string[];
  dashes: number[][];
  texts: string[];
  fills: string[];
} {
  const calls: string[] = [];
  const dashes: number[][] = [];
  const texts: string[] = [];
  const fills: string[] = [];
  const target: Record<string, unknown> = {};
  const ctx = new Proxy(target, {
    get(obj, key) {
      if (typeof key === 'symbol') return undefined;
      if (key in obj) return obj[key];
      return (...args: unknown[]) => {
        calls.push(key);
        if (key === 'setLineDash') dashes.push(args[0] as number[]);
        if (key === 'fillText') texts.push(String(args[0]));
        if (key === 'createImageData') {
          const width = Number(args[0]);
          const height = Number(args[1]);
          return { data: new Uint8ClampedArray(width * height * 4), width, height };
        }
        if (key === 'measureText') return { width: String(args[0]).length * 6 };
        return undefined;
      };
    },
    set(obj, key, value) {
      if (typeof key !== 'symbol') obj[key] = value;
      if (key === 'fillStyle') fills.push(String(value));
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, dashes, texts, fills };
}

const log: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, emit: () => {},
  child: () => log,
};

async function makeMixerWorld(): Promise<{
  world: RvcWorld;
  invoke: (method: string, args?: unknown[]) => Promise<unknown>;
  dataDir: string;
}> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rvc-mixer-'));
  roots.push(dataDir);
  const world = new RvcWorld({
    cfg: { ...RVC_DEFAULTS, enabled: true, httpApi: false, voice: '', autoStart: false },
    dataDir,
    packageDir: join(dataDir, 'pkg'),
    libraryDir: join(dataDir, 'library'),
    runtimesRoot: () => join(dataDir, 'runtimes'),
    bili: {
      search: async () => { throw new Error('测试未注入 B 站客户端'); },
      fetch: async () => { throw new Error('测试未注入 B 站客户端'); },
    },
  });
  worlds.push(world);
  await world.start({ log } as unknown as WorldHost);
  const decl = world.webUi('zh');
  return { world, dataDir, invoke: (method, args = []) => decl.invoke!('service', method, args) };
}

function engineStub(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ready: () => true,
    state: () => ({ phase: 'ready', detail: null }),
    stop: async () => undefined,
    queue: () => 0,
    output: () => [],
    ...overrides,
  };
}

/** 看起来像 .pth 的字节：zip 头 + 1 MB。 */
function pthBytes(): Buffer {
  const data = Buffer.alloc((1 << 20) + 64, 0x11);
  Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(data, 0);
  return data;
}

/** 看起来像 faiss 索引的字节：IxFl 头 + 64 KB。 */
function idxBytes(): Buffer {
  const data = Buffer.alloc((64 << 10) + 16, 0x22);
  data.write('IxFl', 0, 'ascii');
  return data;
}

function seedSession(
  dataDir: string,
  options: {
    f0Csv?: string;
    f0EditCsv?: string;
    lyrics?: string;
    extraStems?: boolean;
    pitch?: number;
    backGain?: number;
  } = {},
): { id: string; dir: string } {
  const { id, dir } = createSession(dataDir);
  const at = new Date().toISOString();
  const record: RefineSession = {
    version: 1,
    id,
    createdAt: at,
    updatedAt: at,
    engine: { kind: 'rvc', voice: 'daifeiyu', modelSampleRate: 40000 },
    source: { durationSec: 2, inputPeak: 0.8, format: 'wav' },
    stems: {
      vocals: 'stems/vocals.wav',
      inst: 'stems/inst.wav',
      ...(options.extraStems
        ? { back: 'stems/back.wav', orig: 'stems/orig.wav', full: 'stems/full.wav', lead: 'stems/lead.wav' }
        : {}),
    },
    converted: {
      path: 'vocals/conv.wav',
      sampleRate: 44100,
      channels: 1,
      defaults: { pitch: options.pitch ?? 0, indexRate: 0.3, protect: 0.33, chunk: true },
    },
    segments: [],
    mix: {
      vocalGainDb: 0,
      instGainDb: 0,
      rmsRatio: 1,
      rmsFrozen: true,
      fadeInSec: 0,
      fadeOutSec: 0,
      peakScale: 1,
      ...(options.backGain === undefined ? {} : { backGain: options.backGain }),
    },
    outputs: [{ format: 'wav', path: 'out/mix-1.wav', at, kind: 'cover' }],
  };
  writeSession(dataDir, id, record);
  mkdirSync(join(dir, 'stems'), { recursive: true });
  mkdirSync(join(dir, 'out'), { recursive: true });
  for (const name of ['vocals', 'inst', ...(options.extraStems ? ['back', 'orig', 'full', 'lead'] : [])]) {
    writeFileSync(join(dir, 'stems', `${name}.wav`), Buffer.from('RIFF'));
  }
  if (options.f0Csv !== undefined) writeFileSync(join(dir, 'out', 'f0.csv'), options.f0Csv);
  if (options.f0EditCsv !== undefined) writeFileSync(join(dir, 'out', 'f0-edit.csv'), options.f0EditCsv);
  if (options.lyrics !== undefined) writeFileSync(join(dir, 'lyrics.lrc'), options.lyrics);
  return { id, dir };
}

describe('调音台分轨映射、不哑音域与歌词', () => {
  it('六层与会话分轨对应；旧会话按顶替链回退', () => {
    const full = {
      vocals: 'stems/vocals.wav', inst: 'stems/inst.wav', back: 'stems/back.wav',
      orig: 'stems/orig.wav', full: 'stems/full.wav', lead: 'stems/lead.wav',
    };
    expect(mixerLayerSources(full).map((source) => [source.id, source.rel])).toEqual([
      ['orig', 'stems/orig.wav'],
      ['inst', 'stems/inst.wav'],
      ['vocals', 'stems/full.wav'],
      ['lead', 'stems/lead.wav'],
      ['back', 'stems/back.wav'],
      ['dry', 'stems/vocals.wav'],
    ]);
    const old = { vocals: 'stems/vocals.wav', inst: 'stems/inst.wav' };
    const exists = (rel: string): boolean => rel === 'stems/vocals.wav' || rel === 'stems/inst.wav';
    expect(resolveMixerLayer(old, 'orig', exists)).toEqual({ rel: 'stems/inst.wav', from: 'inst' });
    expect(resolveMixerLayer(old, 'vocals', exists)).toEqual({ rel: 'stems/vocals.wav', from: 'dry' });
    expect(resolveMixerLayer(old, 'lead', exists)).toEqual({ rel: 'stems/vocals.wav', from: 'dry' });
    expect(resolveMixerLayer(old, 'back', exists)).toBeNull();
    expect(resolveMixerLayer(old, 'orig', () => false)).toBeNull();
  });

  it('不哑音域取沙哑度表里最长的一段 ≤10% 区间，空表回退 A#3–E5', () => {
    expect(singableRange(HOARSE_DEFAULT)).toEqual({ lowMidi: 58, highMidi: 76 });
    expect(singableRange([])).toEqual({ lowMidi: 58, highMidi: 76 });
    const table = Array.from({ length: HOARSE_LEN }, () => 0.5);
    table[3] = 0.05;
    table[4] = 0.08;
    table[5] = 0.1;
    table[6] = 0.11;
    table[20] = 0.02;
    table[21] = 0.02;
    expect(singableRange(table)).toEqual({ lowMidi: 45, highMidi: 47 });
  });

  it('LRC 多时间标签展开、坏行跳过并排序', () => {
    const lines = parseLrc([
      '[ar:测试]',
      '[00:02.00][00:00.50]副歌',
      'not a lyric',
      '[00:01.00]第一句',
      '[00:03.5] 末句 ',
    ].join('\r\n'));
    expect(lines).toEqual([
      { t: 0.5, text: '副歌' },
      { t: 1, text: '第一句' },
      { t: 2, text: '副歌' },
      { t: 3.5, text: '末句' },
    ]);
  });
});

describe('调音台视口、卷帘与频谱解码纯函数', () => {
  it('音名、黑键、时钟换算', () => {
    expect(midiOf(hzOf(69))).toBeCloseTo(69);
    expect(noteName(60)).toBe('C4');
    expect(noteName(58)).toBe('A#3');
    expect(isBlackKey(61)).toBe(true);
    expect(isBlackKey(60)).toBe(false);
    expect(clockTime(75.4)).toBe('1:15');
    expect(clockTime(75.4, true)).toBe('1:15.4');
    expect(clockTime(0, true)).toBe('0:00.0');
  });

  it('默认视口铺满全曲与 C2–C7；缩放锚点不动、最短 0.4 秒、平移有边界', () => {
    const vp = fitViewport(200, 600);
    expect(vp).toMatchObject({ t0: 0, t1: 200, topMidi: MIDI_HI });
    expect(vp.pxPerSemitone).toBeCloseTo(10);
    const plot = plotBox(1000, 600, false);
    expect(plot.x).toBe(KEY_W);
    expect(plot.w).toBe(1000 - KEY_W);

    const zoomed = zoomTime(vp, 2, 50, 200, plot.h);
    expect(zoomed.t1 - zoomed.t0).toBeCloseTo(100);
    expect(timeToX(50, zoomed, plot)).toBeCloseTo(timeToX(50, vp, plot));

    const tooFar = zoomTime(zoomed, 1e6, 60, 200, plot.h);
    expect(tooFar.t1 - tooFar.t0).toBeCloseTo(MIN_SPAN_SEC);

    expect(panTime(zoomed, -1000, 200, plot.h).t0).toBe(0);
    expect(panTime(zoomed, 1000, 200, plot.h).t1).toBe(200);

    const pitchZoomed = zoomPitch(vp, 2, 60, 200, plot.h);
    expect(midiToY(60, pitchZoomed, plot)).toBeCloseTo(midiToY(60, vp, plot));
    expect(pitchZoomed.topMidi).toBeLessThanOrEqual(MIDI_HI);
    expect(bottomMidi(pitchZoomed, plot)).toBeGreaterThanOrEqual(MIDI_LO - 1e-6);

    expect(xToTime(timeToX(33.3, zoomed, plot), zoomed, plot)).toBeCloseTo(33.3);
    expect(yToMidi(midiToY(61.2, pitchZoomed, plot), pitchZoomed, plot)).toBeCloseTo(61.2);

    const out = clampViewport({ ...vp, topMidi: 10, pxPerSemitone: 1 }, 200, plot.h);
    expect(out.topMidi).toBe(MIDI_HI);
    expect(out.pxPerSemitone).toBeGreaterThanOrEqual(plot.h / SEMITONES);
    expect(plotBox(1000, 600, true).y).toBeGreaterThan(plot.y);
  });

  it('逐帧 f0 切成音符块，越界判定按四舍五入后的半音', () => {
    const f0 = [...Array(20).fill(440), ...Array(10).fill(0), ...Array(20).fill(220)];
    const notes = rollNotes(f0, 100);
    expect(notes.length).toBe(2);
    expect(notes[0]).toMatchObject({ midi: 69, targetMidi: 69, frames: 20 });
    expect(notes[1]!.midi).toBeCloseTo(57, 5);
    expect(notes[1]!.startSec).toBeCloseTo(0.3);
    expect(noteOutOfRange(69, { lowMidi: 58, highMidi: 76 })).toBe(false);
    expect(noteOutOfRange(80, { lowMidi: 58, highMidi: 76 })).toBe(true);
    expect(noteOutOfRange(80, null)).toBe(false);
    expect(rollNotes([], 100)).toEqual([]);
  });

  it('频谱矩阵解码校验尺寸，配色表与缩略图映射正确', () => {
    const bytes = Uint8Array.from([0, 1, 2, 255]);
    const payload = {
      layer: 'dry' as const,
      bins: 2,
      midiLow: 36,
      binsPerSemitone: 3,
      frames: 2,
      frameRate: 50,
      durationSec: 0.04,
      format: 'u8',
      data: Buffer.from(bytes).toString('base64'),
    };
    const decoded = decodeSpec(payload);
    expect(Array.from(decoded.data)).toEqual([0, 1, 2, 255]);
    expect(decoded.midiLow).toBe(36);
    expect(() => decodeSpec({ ...payload, frames: 3 })).toThrow('频谱数据长度不符');
    expect(SPEC_LUT.length).toBe(256 * 4);
    expect(SPEC_LUT[0 * 4 + 3]).toBe(0);
    expect(SPEC_LUT[255 * 4 + 3]).toBe(255);
    expect(timeGridStep(200, 1200)).toBe(15);
    expect(minimapX(50, 200, 1000)).toBe(250);
    expect(minimapTime(250, 200, 1000)).toBe(50);
  });

  it('Canvas 绘制冒烟：频谱离屏画布、主卷帘与缩略图都走通且画出原始虚线与歌词', () => {
    const offscreen = fakeContext();
    vi.stubGlobal('document', {
      createElement: () => ({ width: 0, height: 0, getContext: () => offscreen.ctx }),
    });
    const meta = decodeSpec({
      layer: 'dry', bins: 180, midiLow: 36, binsPerSemitone: 3, frames: 20, frameRate: 50,
      durationSec: 0.4, format: 'u8', data: Buffer.alloc(180 * 20, 128).toString('base64'),
    });
    const specCanvas = buildSpecCanvas(meta);
    expect(specCanvas.width).toBe(20);
    expect(specCanvas.height).toBe(180);
    expect(offscreen.calls).toContain('putImageData');

    const main = fakeContext();
    const raw = new Array(200).fill(440);
    const plan = raw.slice();
    plan[50] = 523.25;
    renderRoll(main.ctx, {
      width: 900,
      height: 460,
      vp: fitViewport(2, 400),
      durationSec: 2,
      frameRate: 100,
      rawF0: raw,
      planF0: plan,
      notes: rollNotes(plan, 100),
      singable: { lowMidi: 58, highMidi: 76 },
      lyrics: [{ t: 0.5, text: '第一句' }],
      spec: { meta, canvas: specCanvas },
      selection: { a: 0.2, b: 0.6, lo: 55, hi: 80 },
      playheadSec: 0.5,
      hoverMidi: 69,
      showPlayhead: true,
      palette: DARK_PALETTE,
    });
    expect(main.calls).toContain('drawImage');
    expect(main.calls).toContain('fillText');
    expect(main.dashes).toContainEqual([4, 3]);
    expect(main.texts.some((text) => text.includes('第一句'))).toBe(true);

    const overview = fakeContext();
    renderOverview(overview.ctx, {
      width: 900,
      height: 58,
      durationSec: 2,
      frameRate: 100,
      planF0: plan,
      notes: rollNotes(plan, 100),
      singable: { lowMidi: 58, highMidi: 76 },
      t0: 0.2,
      t1: 1.2,
      selection: { a: 0.3, b: 0.7 },
      playheadSec: 0.5,
      showPlayhead: true,
      palette: DARK_PALETTE,
    });
    expect(overview.calls).toContain('stroke');
    expect(overview.calls).toContain('fillRect');
  });

  it('未体检音域带用中性灰虚线且不把越界音符标红；实测表才画蓝带并标红', () => {
    const render = (source: 'cache' | 'default') => {
      const g = fakeContext();
      const plan = new Array(60).fill(1568); // G6，明显高于不哑音域
      renderRoll(g.ctx, {
        width: 900,
        height: 460,
        vp: fitViewport(1, 400),
        durationSec: 1,
        frameRate: 100,
        rawF0: plan,
        planF0: plan,
        notes: rollNotes(plan, 100),
        singable: { lowMidi: 58, highMidi: 76, source },
        lyrics: [],
        spec: null,
        selection: null,
        playheadSec: 0,
        hoverMidi: null,
        showPlayhead: false,
        palette: DARK_PALETTE,
      });
      return g.fills;
    };
    const fallback = render('default');
    expect(fallback).toContain('rgba(158, 172, 196, .06)');
    expect(fallback).not.toContain(DARK_PALETTE.bandFill);
    expect(fallback).not.toContain(DARK_PALETTE.noteOut);
    const measured = render('cache');
    expect(measured).toContain(DARK_PALETTE.bandFill);
    expect(measured).toContain(DARK_PALETTE.noteOut);
  });

  it('0.6.41：未重唱改动片段在卷帘 / 时间尺 / 缩略图用琥珀色标出，局部渲染片段画淡蓝虚线框', () => {
    const g = fakeContext();
    const plan = new Array(400).fill(440);
    renderRoll(g.ctx, {
      width: 900,
      height: 460,
      vp: fitViewport(4, 400),
      durationSec: 4,
      frameRate: 100,
      rawF0: plan,
      planF0: plan,
      notes: rollNotes(plan, 100),
      singable: { lowMidi: 58, highMidi: 76, source: 'cache' },
      lyrics: [],
      spec: null,
      selection: null,
      playheadSec: 0,
      hoverMidi: null,
      showPlayhead: false,
      palette: DARK_PALETTE,
      pendingRanges: [{ a: 0.5, b: 1.5 }],
      pendingWhole: false,
      pendingLabel: '未重唱',
      phraseRange: { a: 2, b: 3 },
      phraseLabel: '局部渲染',
    });
    // 未重唱片段：琥珀底 + 琥珀横条 + [4,3] 虚线边；局部渲染段：[6,4] 淡蓝虚线框
    expect(g.fills).toContain('rgba(255, 190, 80, .10)');
    expect(g.fills).toContain('rgba(255, 196, 100, .85)');
    expect(g.dashes).toContainEqual([4, 3]);
    expect(g.dashes).toContainEqual([6, 4]);
    expect(g.texts.some((text) => text.includes('未重唱'))).toBe(true);
    expect(g.texts.some((text) => text.includes('局部渲染'))).toBe(true);

    const og = fakeContext();
    renderOverview(og.ctx, {
      width: 900,
      height: 58,
      durationSec: 4,
      frameRate: 100,
      planF0: plan,
      notes: rollNotes(plan, 100),
      singable: { lowMidi: 58, highMidi: 76, source: 'cache' },
      t0: 0,
      t1: 4,
      selection: null,
      playheadSec: 0,
      showPlayhead: false,
      palette: DARK_PALETTE,
      pendingRanges: [{ a: 0.5, b: 1.5 }],
      pendingWhole: true,
    });
    expect(og.fills).toContain('rgba(255, 190, 80, .10)');
    expect(og.fills).toContain('rgba(255, 196, 100, .85)');
  });

  it('主题解析：手动优先，自动先跟宿主 data-color-mode 再跟 prefers-color-scheme', () => {
    expect(normalizeThemeMode('light')).toBe('light');
    expect(normalizeThemeMode('dark')).toBe('dark');
    expect(normalizeThemeMode('auto')).toBe('auto');
    expect(normalizeThemeMode(null)).toBe('auto');
    expect(normalizeThemeMode('neon')).toBe('auto');

    // 手动固定覆盖宿主与系统
    expect(resolveTheme('dark', 'light', false)).toBe('dark');
    expect(resolveTheme('light', 'dark', true)).toBe('light');
    // 自动：宿主明确标注时优先宿主
    expect(resolveTheme('auto', 'light', true)).toBe('light');
    expect(resolveTheme('auto', ' Dark ', false)).toBe('dark');
    // 自动：宿主没有标记（或值不认识）时跟系统
    expect(resolveTheme('auto', null, true)).toBe('dark');
    expect(resolveTheme('auto', '', false)).toBe('light');
    expect(resolveTheme('auto', 'mint', false)).toBe('light');
  });

  it('调音台配色从 CSS 变量读取，缺省回退深色表，数值 alpha 收敛到 0..1', () => {
    const values: Record<string, string> = {
      '--rvc-mx-bg': ' #f3f5fa ',
      '--rvc-mx-plan': '#0f172a',
      '--rvc-mx-spec-alpha': '0.9',
    };
    const el = {
      ownerDocument: { defaultView: { getComputedStyle: () => ({ getPropertyValue: (name: string) => values[name] ?? '' }) } },
    } as unknown as Element;
    const palette = readMixerPalette(el);
    expect(palette.bg).toBe('#f3f5fa');
    expect(palette.planLine).toBe('#0f172a');
    expect(palette.specAlpha).toBe(0.9);
    expect(palette.rawLine).toBe(DARK_PALETTE.rawLine);

    values['--rvc-mx-spec-alpha'] = '3';
    expect(readMixerPalette(el).specAlpha).toBe(1);
    expect(LIGHT_PALETTE.bg).not.toBe(DARK_PALETTE.bg);
    expect(LIGHT_PALETTE.planLine).not.toBe(DARK_PALETTE.planLine);
  });

  it('主题切换插值：解析 hex / rgba，调色板按 t 平滑过渡', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255, 1]);
    expect(parseColor('#ff000080')).toEqual([255, 0, 0, 128 / 255]);
    expect(parseColor('rgba(10, 20, 30, .5)')).toEqual([10, 20, 30, 0.5]);
    expect(parseColor('rgb(10 20 30)')).toEqual([10, 20, 30, 1]);
    expect(parseColor('nope')).toBeNull();

    expect(mixPalette(DARK_PALETTE, LIGHT_PALETTE, 0).bg).toBe(DARK_PALETTE.bg);
    expect(mixPalette(DARK_PALETTE, LIGHT_PALETTE, 1).bg).toBe(LIGHT_PALETTE.bg);
    const mid = mixPalette(DARK_PALETTE, LIGHT_PALETTE, 0.5);
    expect(mid.specAlpha).toBeCloseTo((DARK_PALETTE.specAlpha + LIGHT_PALETTE.specAlpha) / 2);
    expect(mid.bg).toMatch(/^rgba?\(/);
    const dark = parseColor(DARK_PALETTE.bg)!;
    const light = parseColor(LIGHT_PALETTE.bg)!;
    const middle = parseColor(mid.bg)!;
    expect(middle[0]).toBeCloseTo((dark[0] + light[0]) / 2, 0);
  });
});

describe('调音台面板数据接口', () => {
  it('mixerData 返回原始 / 目标 f0、六层可用性、按变调换算的音域带与歌词', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id } = seedSession(dataDir, {
      extraStems: true,
      pitch: 2,
      f0Csv: 'time,f0\n0.000,220.000\n0.010,440.000\n0.020,0.000\n',
      f0EditCsv: 'time,f0\n0.000,221.000\n0.010,440.000\n0.020,0.000\n',
      lyrics: '[00:00.50]第一句\n[00:01.00][00:02.00]重复\n',
    });
    let f0Calls = 0;
    (world as unknown as { engine: unknown }).engine = engineStub({
      f0: async () => {
        f0Calls += 1;
        return { ms: 1, frames: 0, frameRate: 100, durationSec: 0 };
      },
    });
    const data = (await invoke('mixerData', [id])) as {
      session: {
        id: string; voice: string;
        source?: { name?: string; file?: string; format?: string };
        defaults?: { pitch?: number; indexRate?: number; protect?: number };
      };
      frameRate: number;
      durationSec: number;
      f0: { raw: number[]; plan: number[] };
      edited: boolean;
      ops: unknown;
      layers: Array<{ id: string; available: boolean; path: string }>;
      singable: { lowMidi: number; highMidi: number; baseLowMidi: number; baseHighMidi: number; shift: number; source: string };
      lyrics: Array<{ t: number; text: string }>;
      outputs: unknown[];
      f0Note: string;
    };
    expect(f0Calls).toBe(0);
    expect(data.session.id).toBe(id);
    expect(data.session.source).toEqual({ name: '', file: '', format: 'wav' });
    expect(data.session.defaults).toMatchObject({ pitch: 2, indexRate: 0.3, protect: 0.33 });
    expect(data.frameRate).toBe(100);
    expect(data.f0.raw).toEqual([220, 440, 0]);
    expect(data.f0.plan).toEqual([221, 440, 0]);
    expect(data.edited).toBe(true);
    expect(data.ops).toEqual([]);
    expect(data.layers.map((item) => [item.id, item.available])).toEqual(MIXER_LAYERS.map((layer) => [layer, true]));
    expect(data.layers.find((item) => item.id === 'vocals')!.path).toBe('stems/full.wav');
    expect(data.layers.find((item) => item.id === 'dry')!.path).toBe('stems/vocals.wav');
    expect(data.singable).toMatchObject({
      lowMidi: 56, highMidi: 74, baseLowMidi: 58, baseHighMidi: 76, shift: 2, source: 'default',
    });
    expect(data.lyrics).toEqual([
      { t: 0.5, text: '第一句' },
      { t: 1, text: '重复' },
      { t: 2, text: '重复' },
    ]);
    expect(data.outputs).toHaveLength(1);
    expect(data.f0Note).toBe('');
  });

  it('saveF0Edit 同时落盘 ops 与合成曲线；mixerData 读回 ops 时把 raw 当基准，清空删两份文件', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, {
      f0Csv: 'time,f0\n0.000,440.000\n0.010,440.000\n0.020,0.000\n',
    });
    const ops: EditOp[] = [{ a: 0, b: 2, kind: 'shift', semitones: 1 }];
    const shifted = Number((440 * 2 ** (1 / 12)).toFixed(3));
    const saved = (await invoke('saveF0Edit', [id, { f0: [shifted, shifted, 0], ops }])) as {
      frames: number; ops?: number; savedPath: string;
    };
    expect(saved.frames).toBe(3);
    expect(saved.ops).toBe(1);
    expect(saved.savedPath).toBe(join(dir, 'out', 'f0-edit.csv'));
    expect(existsSync(join(dir, 'out', 'f0-ops.json'))).toBe(true);
    expect(readFileSync(join(dir, 'out', 'f0-edit.csv'), 'utf8')).toContain(`${shifted.toFixed(3)}`);
    expect(parseOpsFile(readFileSync(join(dir, 'out', 'f0-ops.json'), 'utf8'))).toEqual(ops);

    const data = (await invoke('mixerData', [id])) as {
      f0: { raw: number[]; plan: number[] };
      edited: boolean;
      ops: EditOp[];
    };
    expect(data.ops).toEqual(ops);
    expect(data.f0.raw).toEqual([440, 440, 0]);
    // ops 存在时基准回到 raw，前端 compose 一次就是目标曲线，不会重复叠加
    expect(data.f0.plan).toEqual([440, 440, 0]);
    expect(data.edited).toBe(true);
    const target = compose(data.f0.raw, data.f0.plan, data.ops);
    expect(target[0]).toBeCloseTo(shifted, 3);

    // ops 传空数组：删掉旧 ops 记录，f0-edit.csv 成为旧式编辑曲线
    await invoke('saveF0Edit', [id, { f0: [450, 450, 0], ops: [] }]);
    expect(existsSync(join(dir, 'out', 'f0-ops.json'))).toBe(false);
    const legacy = (await invoke('mixerData', [id])) as {
      f0: { raw: number[]; plan: number[] }; edited: boolean; ops: EditOp[];
    };
    expect(legacy.ops).toEqual([]);
    expect(legacy.f0.plan).toEqual([450, 450, 0]);
    expect(legacy.edited).toBe(true);

    // clear：两份文件都删，回到没有编辑的状态
    const cleared = (await invoke('saveF0Edit', [id, { clear: true }])) as { cleared: boolean };
    expect(cleared.cleared).toBe(true);
    expect(existsSync(join(dir, 'out', 'f0-edit.csv'))).toBe(false);
    expect(existsSync(join(dir, 'out', 'f0-ops.json'))).toBe(false);
    const clean = (await invoke('mixerData', [id])) as {
      f0: { raw: number[]; plan: number[] }; edited: boolean; ops: EditOp[];
    };
    expect(clean.ops).toEqual([]);
    expect(clean.edited).toBe(false);
    expect(clean.f0.plan).toEqual([440, 440, 0]);

    // 坏 ops 文件不会让整页读取失败
    writeFileSync(join(dir, 'out', 'f0-ops.json'), '{broken');
    const broken = (await invoke('mixerData', [id])) as { ops: EditOp[]; f0: { plan: number[] } };
    expect(broken.ops).toEqual([]);
    expect(broken.f0.plan).toEqual([440, 440, 0]);
  });

  it('老会话缺 orig / full / lead / back 时按顶替关系标可用性；没有 f0 且引擎不可用时带回原因', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id } = seedSession(dataDir);
    const data = (await invoke('mixerData', [id])) as {
      f0: { raw: number[]; plan: number[] };
      f0Note: string;
      layers: Array<{ id: string; available: boolean; path: string }>;
      singable: { shift: number };
    };
    expect(data.f0.raw).toEqual([]);
    expect(data.f0.plan).toEqual([]);
    expect(data.f0Note).toBeTruthy();
    expect(data.singable.shift).toBe(0);
    const byId = new Map(data.layers.map((item) => [item.id, item]));
    expect(byId.get('orig')).toMatchObject({ available: true, path: 'stems/inst.wav' });
    expect(byId.get('vocals')).toMatchObject({ available: true, path: 'stems/vocals.wav' });
    expect(byId.get('lead')).toMatchObject({ available: true, path: 'stems/vocals.wav' });
    expect(byId.get('back')).toMatchObject({ available: false });
    await expect(invoke('mixerData', ['nope'])).rejects.toThrow('找不到会话');
  });

  it('mixerSpec 按层取分轨、缓存命中不重复算、未知层与缺层报错', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, { extraStems: true });
    const paths: string[] = [];
    const data64 = Buffer.from([1, 2, 3, 4]).toString('base64');
    (world as unknown as { engine: unknown }).engine = engineStub({
      mixerSpec: async ({ path }: { path: string }) => {
        paths.push(path);
        return {
          ms: 5, bins: 2, midiLow: 36, binsPerSemitone: 3, frames: 2, frameRate: 50,
          durationSec: 0.04, format: 'u8', data: data64,
        };
      },
    });
    const first = (await invoke('mixerSpec', [id, 'lead'])) as Record<string, unknown>;
    expect(first).toMatchObject({ layer: 'lead', from: 'lead', cached: false, ms: 5, bins: 2, frames: 2, data: data64 });
    expect(paths[0]).toBe(join(dir, 'stems', 'lead.wav'));
    const second = (await invoke('mixerSpec', [id, 'lead'])) as Record<string, unknown>;
    expect(second.cached).toBe(true);
    expect(second.ms).toBe(0);
    expect(paths.length).toBe(1);
    await invoke('mixerSpec', [id, 'vocals']);
    expect(paths[1]).toBe(join(dir, 'stems', 'full.wav'));
    await expect(invoke('mixerSpec', [id, 'nope'])).rejects.toThrow('未知的频谱图层');
    await expect(invoke('mixerSpec', ['nope', 'dry'])).rejects.toThrow('找不到会话');

    const old = seedSession(dataDir);
    const fallback = (await invoke('mixerSpec', [old.id, 'orig'])) as Record<string, unknown>;
    expect(fallback.from).toBe('inst');
    expect(paths[paths.length - 1]).toBe(join(old.dir, 'stems', 'inst.wav'));
    await expect(invoke('mixerSpec', [old.id, 'back'])).rejects.toThrow('这个会话没有「back」这一轨');
  });

  it('mixerAccomp 按半音移调并缓存文件，结果走 \$file；缺伴奏报错', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, { extraStems: true, backGain: 0.25 });
    const calls: Array<Record<string, unknown>> = [];
    (world as unknown as { engine: unknown }).engine = engineStub({
      mixerAccomp: async (req: { output: string; shift: number }) => {
        calls.push(req as unknown as Record<string, unknown>);
        writeFileSync(req.output, Buffer.from('RIFF-accomp'));
        return { ms: 4, sampleRate: 44100, durationSec: 2, shift: req.shift };
      },
    });
    const first = (await invoke('mixerAccomp', [id, { shift: -3 }])) as {
      shift: number; cached: boolean; $file: { path: string; mime: string; bytes: number; sha256: string };
    };
    expect(first.shift).toBe(-3);
    expect(first.cached).toBe(false);
    expect(first.$file.path).toBe(join(dir, 'out', 'mixer-accomp-m3-g25.wav'));
    expect(first.$file.mime).toBe('audio/wav');
    expect(first.$file.bytes).toBe(11);
    expect(first.$file.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(calls[0]).toMatchObject({
      inst: join(dir, 'stems', 'inst.wav'),
      back: join(dir, 'stems', 'back.wav'),
      backGain: 0.25,
      shift: -3,
      output: join(dir, 'out', 'mixer-accomp-m3-g25.wav'),
    });
    const again = (await invoke('mixerAccomp', [id, { shift: -3 }])) as { cached: boolean };
    expect(again.cached).toBe(true);
    expect(calls.length).toBe(1);

    const clamped = (await invoke('mixerAccomp', [id, 99])) as {
      shift: number; $file: { path: string };
    };
    expect(clamped.shift).toBe(12);
    expect(clamped.$file.path).toBe(join(dir, 'out', 'mixer-accomp-p12-g25.wav'));
    await expect(invoke('mixerAccomp', ['nope', 0])).rejects.toThrow('找不到会话');

    const noInst = seedSession(dataDir);
    rmSync(join(noInst.dir, 'stems', 'inst.wav'));
    await expect(invoke('mixerAccomp', [noInst.id, 0])).rejects.toThrow('缺少伴奏分轨');
  });

  it('试听纯函数：伴奏移调方向与后端一致；f0 指纹随编辑变化', () => {
    expect(backingShiftSemis(0)).toBe(0);
    expect(backingShiftSemis(2)).toBe(2);
    expect(backingShiftSemis(-3)).toBe(-3);
    expect(backingShiftSemis(17)).toBe(5);
    expect(backingShiftSemis(19)).toBe(-5);
    expect(backingShiftSemis(12)).toBe(0);
    expect(backingShiftSemis(Number.NaN)).toBe(0);

    const a = f0Fingerprint([440, 0, 220]);
    expect(f0Fingerprint([440, 0, 220])).toBe(a);
    expect(f0Fingerprint([440, 0, 0])).not.toBe(a);
    expect(f0Fingerprint([220])).not.toBe(a);
    // 0 与负值都按清音处理
    expect(f0Fingerprint([0, -1])).toBe(f0Fingerprint([0, 0]));
  });

  it('mixerStem 按层取实际分轨文件（旧会话走顶替链）', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, { extraStems: true });
    const full = (await invoke('mixerStem', [id, 'vocals'])) as {
      layer: string; from: string; $file: { path: string; mime: string; bytes: number };
    };
    expect(full.layer).toBe('vocals');
    expect(full.from).toBe('vocals');
    expect(full.$file.path).toBe(join(dir, 'stems', 'full.wav'));
    expect(full.$file.mime).toBe('audio/wav');
    expect(full.$file.bytes).toBe(4);
    const dry = (await invoke('mixerStem', [id, 'dry'])) as { from: string; $file: { path: string } };
    expect(dry.from).toBe('dry');
    expect(dry.$file.path).toBe(join(dir, 'stems', 'vocals.wav'));

    const old = seedSession(dataDir);
    const orig = (await invoke('mixerStem', [old.id, 'orig'])) as { from: string; $file: { path: string } };
    expect(orig.from).toBe('inst');
    expect(orig.$file.path).toBe(join(old.dir, 'stems', 'inst.wav'));

    await expect(invoke('mixerStem', [id, 'nope'])).rejects.toThrow('未知的分轨');
    await expect(invoke('mixerStem', ['nope', 'dry'])).rejects.toThrow('找不到会话');
    await expect(invoke('mixerStem', [old.id, 'back'])).rejects.toThrow('这个会话没有「back」这一轨');
  });

  it('mixerPhrase 用当前 f0 曲线局部渲染并清理上一段临时文件；参数非法报错', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, {
      extraStems: true,
      pitch: 2,
      backGain: 0.25,
      f0Csv: 'time,f0\n0.000,440.000\n0.010,440.000\n0.020,0.000\n',
    });
    const calls: Array<Record<string, unknown>> = [];
    (world as unknown as { engine: unknown }).engine = engineStub({
      mixerPhrase: async (req: { output: string; startSec: number; endSec: number }) => {
        calls.push(req as unknown as Record<string, unknown>);
        writeFileSync(req.output, Buffer.from('RIFF-phrase'));
        return {
          ms: 3, sampleRate: 44100, durationSec: Number((req.endSec - req.startSec).toFixed(3)),
          startSec: req.startSec, endSec: req.endSec,
        };
      },
    });
    const f0Curve = [440, 440, 0];
    const first = (await invoke('mixerPhrase', [id, {
      start: 0.2, end: 1.4, key: 2, f0Curve,
    }])) as {
      start: number; end: number; key: number; accShift: number;
      $file: { path: string; mime: string; bytes: number; sha256: string };
    };
    expect(first.start).toBe(0.2);
    expect(first.end).toBe(1.4);
    expect(first.key).toBe(2);
    // 伴奏移调：backingShift(2)=2；会话没有 autoKey，曾移调 0
    expect(first.accShift).toBe(2);
    expect(first.$file.mime).toBe('audio/wav');
    expect(first.$file.bytes).toBe(11);
    expect(first.$file.path.startsWith(join(dataDir, 'tmp', 'mixer-phrase-'))).toBe(true);
    expect(existsSync(first.$file.path)).toBe(true);
    expect(calls[0]).toMatchObject({
      stem: join(dir, 'stems', 'vocals.wav'),
      inst: join(dir, 'stems', 'inst.wav'),
      back: join(dir, 'stems', 'back.wav'),
      backGain: 0.25,
      startSec: 0.2,
      endSec: 1.4,
      f0Curve,
      pitch: 2,
      indexRate: 0.3,
      protect: 0.33,
      accShift: 2,
      voice: 'daifeiyu',
      // 0.6.40：试听只渲染合成人声，伴奏由浏览器单独叠加并实时调音量
      vocOnly: true,
    });

    // 第二段：第一段的临时文件被清掉，新的还在
    const second = (await invoke('mixerPhrase', [id, { start: 0.5, end: 1.0 }])) as {
      start: number; end: number; key: number; $file: { path: string };
    };
    expect(existsSync(first.$file.path)).toBe(false);
    expect(existsSync(second.$file.path)).toBe(true);
    expect(second.start).toBe(0.5);
    expect(second.end).toBe(1);
    // 没传 key 时取会话已应用的变调（seed pitch=2）；没传 f0Curve 时退回 out/f0.csv
    expect(second.key).toBe(2);
    expect(calls[1]?.f0Curve).toEqual([440, 440, 0]);

    // 指定 voice 时按它试听（切换权重后未重新翻唱也能先听新音色）
    await invoke('mixerPhrase', [id, { start: 0.2, end: 1.2, f0Curve, voice: 'xll' }]);
    expect(calls[calls.length - 1]?.voice).toBe('xll');

    // 区间越界被夹到会话时长（seed 2 秒）内；超过 20 秒的片段截到 20 秒
    const clamped = (await invoke('mixerPhrase', [id, { start: 0.1, end: 99, f0Curve }])) as { start: number; end: number };
    expect(clamped.start).toBe(0.1);
    expect(clamped.end).toBe(2);

    await expect(invoke('mixerPhrase', [id, { start: 'x', end: 1 }])).rejects.toThrow('试听区间无效');
    await expect(invoke('mixerPhrase', [id, { start: 1, end: 1 }])).rejects.toThrow('试听区间至少 0.1 秒');
    await expect(invoke('mixerPhrase', ['nope', { start: 0, end: 1 }])).rejects.toThrow('找不到会话');

    const noStem = seedSession(dataDir, { f0Csv: 'time,f0\n' });
    rmSync(join(noStem.dir, 'stems', 'vocals.wav'));
    await expect(invoke('mixerPhrase', [noStem.id, { start: 0, end: 1 }])).rejects.toThrow('缺少干声分轨');

    // 渲染失败时清掉临时文件并抛错
    (world as unknown as { engine: unknown }).engine = engineStub({
      mixerPhrase: async (req: { output: string }) => {
        writeFileSync(req.output, Buffer.from('partial'));
        throw new Error('CUDA out of memory');
      },
    });
    await expect(invoke('mixerPhrase', [id, { start: 0, end: 1, f0Curve }])).rejects.toThrow('CUDA out of memory');
  });

  it('mixerRange 按指定音色的沙哑度表算蓝色不哑音域，并按会话变调换算', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id } = seedSession(dataDir, { pitch: 2 });
    const byVoice = (await invoke('mixerRange', [id, 'xll'])) as {
      voice: string;
      singable: { lowMidi: number; highMidi: number; baseLowMidi: number; baseHighMidi: number; shift: number; source: string };
    };
    expect(byVoice.voice).toBe('xll');
    // 没有实测表时回退内置表 A#3–E5（58–76），再按 shift=2 换算到原调坐标
    expect(byVoice.singable).toMatchObject({
      lowMidi: 56, highMidi: 74, baseLowMidi: 58, baseHighMidi: 76, shift: 2,
    });
    expect(['cache', 'default']).toContain(byVoice.singable.source);

    // 不传音色：用会话音色
    const bySession = (await invoke('mixerRange', [id])) as { voice: string; singable: { lowMidi: number; highMidi: number } };
    expect(bySession.voice).toBe('daifeiyu');
    expect(bySession.singable.lowMidi).toBe(56);
    await expect(invoke('mixerRange', ['nope'])).rejects.toThrow('找不到会话');
  });
});

describe('音色沙哑度表：导入 JSON 与后台自动体检', () => {
  const sampleTable = (): number[] => Array.from({ length: HOARSE_LEN }, (_, index) => (index === 20 ? 0.05 : 0.3));

  it('导入音色可选带沙哑度表 JSON：合法表按权重指纹落盘，训练 config.json 被拒绝且不安装音色', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const trainingConfig = JSON.stringify({ data: { sampling_rate: 40000, f0: true }, model: { inter_channels: 192 } });
    const bad = (await invoke('addVoice', [
      'TrainCfg', 'train.pth', pthBytes().toString('base64'), '', '',
      Buffer.from(trainingConfig).toString('base64'),
    ])) as { error?: string };
    expect(bad.error).toContain('不是沙哑度表');
    expect(existsSync(join(dataDir, 'voices', 'TrainCfg.pth'))).toBe(false);

    const payload = JSON.stringify({
      version: 1, from: 42, voice: 'old', table: sampleTable(),
      samples: new Array(HOARSE_LEN).fill(50), measuredAt: '2026-01-02T03:04:05.000Z',
    });
    const validB64 = Buffer.from(payload).toString('base64');
    const ok = (await invoke('addVoice', [
      'Imported', 'imp.pth', pthBytes().toString('base64'), '', '', validB64,
    ])) as { error?: string; name?: string; voices: Array<{ name: string; hoarseSource?: string; hoarseState?: string }> };
    expect(ok.error).toBeUndefined();
    expect(ok.name).toBe('Imported');
    expect(ok.voices.find((voice) => voice.name === 'Imported')).toMatchObject({
      hoarseSource: 'measured', hoarseState: 'measured',
    });
    const cache = JSON.parse(readFileSync(join(dataDir, 'hoarse', 'Imported.json'), 'utf8')) as {
      voice: string; voiceFile: string; table: number[]; measuredAt: string; source: string;
    };
    expect(cache.voice).toBe('Imported');
    expect(cache.voiceFile).toBe('Imported.pth');
    expect(cache.table).toEqual(sampleTable());
    expect(cache.measuredAt).toBe('2026-01-02T03:04:05.000Z');
    expect(cache.source).toBe('imported:old');

    // 分块上传路径（音色页实际走的接口）同样支持可选 JSON，非法时不会留下半成品音色
    const uploadId = 'hoarse-upload-1234';
    await invoke('uploadVoiceChunk', [uploadId, 'pth', 0, 1, pthBytes().toString('base64')]);
    const rejected = (await invoke('finishVoice', [
      'ChunkCfg', uploadId, '', Buffer.from(trainingConfig).toString('base64'),
    ])) as { error?: string };
    expect(rejected.error).toContain('不是沙哑度表');
    expect(existsSync(join(dataDir, 'voices', 'ChunkCfg.pth'))).toBe(false);
    await invoke('uploadVoiceChunk', [uploadId, 'pth', 0, 1, pthBytes().toString('base64')]);
    const chunkOk = (await invoke('finishVoice', ['ChunkOk', uploadId, '', validB64])) as { error?: string; name?: string };
    expect(chunkOk.error).toBeUndefined();
    expect(chunkOk.name).toBe('ChunkOk');
    expect(existsSync(join(dataDir, 'hoarse', 'ChunkOk.json'))).toBe(true);
  });

  it('导入音色不带 JSON 时后台自动体检，用最近会话干声补齐实测表', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    seedSession(dataDir);
    let hoarseArgs: unknown = null;
    (world as unknown as { engine: unknown }).engine = engineStub({
      hoarse: async (req: unknown) => {
        hoarseArgs = req;
        const counts = new Array<number>(HOARSE_LEN).fill(100);
        const hoarse = new Array<number>(HOARSE_LEN).fill(10);
        hoarse[20] = 0;
        return { ms: 123, counts, hoarse, frames: 100, shifts: [] };
      },
    });
    const res = (await invoke('addVoice', ['Auto', 'auto.pth', pthBytes().toString('base64')])) as { error?: string };
    expect(res.error).toBeUndefined();
    let measured = false;
    for (let i = 0; i < 100; i += 1) {
      const rows = (await invoke('voices')) as { voices: Array<{ name: string; hoarseSource?: string; hoarseState?: string }> };
      const row = rows.voices.find((voice) => voice.name === 'Auto');
      if (row?.hoarseState === 'measured') { measured = true; break; }
      if (row?.hoarseState === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(measured).toBe(true);
    expect(hoarseArgs).toMatchObject({ voice: 'Auto' });
    const inputPath = (hoarseArgs as { input: string }).input;
    expect(inputPath.startsWith(join(dataDir, 'sessions'))).toBe(true);
    expect(inputPath.endsWith('stems\\vocals.wav') || inputPath.endsWith('stems/vocals.wav')).toBe(true);
    const read = readHoarseTable(dataDir, 'Auto', join(dataDir, 'voices'));
    expect(read.source).toBe('cache');
    expect(read.table[20]).toBeCloseTo(0, 3);
    expect(read.table[0]).toBeCloseTo(0.1, 3);
  });

  it('手动体检：缺干声失败并保留原因，补上干声后可重试；已有实测表时不重复测量', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    let calls = 0;
    (world as unknown as { engine: unknown }).engine = engineStub({
      hoarse: async () => {
        calls += 1;
        return {
          ms: 10,
          counts: new Array<number>(HOARSE_LEN).fill(100),
          hoarse: new Array<number>(HOARSE_LEN).fill(5),
          frames: 100,
          shifts: [],
        };
      },
    });
    const added = (await invoke('addVoice', ['Later', 'later.pth', pthBytes().toString('base64')])) as { error?: string };
    expect(added.error).toBeUndefined();
    let failed: { hoarseState?: string; hoarseError?: string } | undefined;
    for (let i = 0; i < 100; i += 1) {
      const rows = (await invoke('voices')) as { voices: Array<{ name: string; hoarseState?: string; hoarseError?: string }> };
      const row = rows.voices.find((voice) => voice.name === 'Later');
      if (row?.hoarseState === 'failed') { failed = row; break; }
      if (row?.hoarseState === 'measured') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(failed?.hoarseError).toContain('干声');
    expect(calls).toBe(0);

    seedSession(dataDir);
    const retry = (await invoke('hoarseCheck', ['Later'])) as { ok?: boolean; state?: string };
    expect(retry).toMatchObject({ ok: true, state: 'measuring' });
    let measured = false;
    for (let i = 0; i < 100; i += 1) {
      const rows = (await invoke('voices')) as { voices: Array<{ name: string; hoarseSource?: string; hoarseState?: string }> };
      const row = rows.voices.find((voice) => voice.name === 'Later');
      if (row?.hoarseSource === 'measured') { measured = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(measured).toBe(true);
    expect(calls).toBe(1);
    expect(await invoke('hoarseCheck', ['Later'])).toEqual({ ok: true, state: 'measured' });
    expect(calls).toBe(1);
    expect(await invoke('hoarseCheck', ['Nope'])).toMatchObject({ error: expect.stringContaining('找不到音色') });
  });
});

describe('调音台保活租约（步骤 6）', () => {
  it('只在引擎已就绪且未手动停止时续约；关闭即清零；不拉起未就绪 / 手动停止的引擎', async () => {
    const { world, invoke } = await makeMixerWorld();
    let starts = 0;
    let ready = false;
    (world as unknown as { engine: unknown }).engine = engineStub({
      ready: () => ready,
      start: async () => { starts += 1; },
    });
    expect(await invoke('mixerKeepAlive', ['20261225-000000-abcd', true])).toMatchObject({ ok: true, holding: false });
    expect(starts).toBe(0);

    ready = true;
    const held = (await invoke('mixerKeepAlive', ['20261225-000000-abcd', true])) as { ok: boolean; holding: boolean; until?: number };
    expect(held.holding).toBe(true);
    expect(held.until).toBeGreaterThan(Date.now());
    expect((world as unknown as { mixerLeaseUntil: number }).mixerLeaseUntil).toBeGreaterThan(Date.now());

    expect(await invoke('mixerKeepAlive', ['20261225-000000-abcd', false])).toMatchObject({ ok: true, holding: false });
    expect((world as unknown as { mixerLeaseUntil: number }).mixerLeaseUntil).toBe(0);

    (world as unknown as { engineHeld: boolean }).engineHeld = true;
    expect(await invoke('mixerKeepAlive', ['20261225-000000-abcd', true])).toMatchObject({ holding: false });
    expect((world as unknown as { mixerLeaseUntil: number }).mixerLeaseUntil).toBe(0);
    expect(starts).toBe(0);
  });
});

describe('调音台成品：当前成品覆盖 / 上一版 / 另存 / 删除（0.6.33）', () => {
  interface FileRow {
    kind: 'output' | 'master'; index: number; num?: number; path: string; at: string; pitch?: number;
    working?: boolean; prev?: boolean;
  }
  it('重跑覆盖当前成品：编号不变、不新增条目；覆盖前留一代 .prev 与上一版曲线快照', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir);
    mkdirSync(join(dir, 'vocals'), { recursive: true });
    writeFileSync(join(dir, 'vocals', 'conv.wav'), Buffer.from('CONV'));
    writeFileSync(join(dir, 'out', 'mix-1.wav'), Buffer.from('OLD1'));
    const oldOps = '{"version":1,"ops":[]}\n';
    writeFileSync(join(dir, 'out', 'mix-1.ops.json'), oldOps);
    const newOps: EditOp[] = [{ a: 0, b: 2, kind: 'shift', semitones: 2 }];
    writeFileSync(join(dir, 'out', 'f0-ops.json'), `${JSON.stringify({ version: 1, ops: newOps })}\n`);
    (world as unknown as { engine: unknown }).engine = engineStub({
      remix: async (req: { output: string }) => {
        writeFileSync(req.output, Buffer.from('NEW1'));
        return { ms: 3, peakScale: 1, clipMode: 'limit', limitDb: 0 };
      },
    });
    // 旧会话没有 workingOutput：最新一条成品自动当当前成品
    const before = (await invoke('refineState', [id])) as { files: FileRow[]; session: RefineSession };
    expect(before.files.filter((f) => f.kind === 'output').map((f) => [f.path, Boolean(f.working), f.num, Boolean(f.prev)])).toEqual([
      ['out/mix-1.wav', true, 1, false],
    ]);
    await (world as unknown as { remixFromPanel: (args: unknown[]) => Promise<unknown> }).remixFromPanel([
      id, { format: 'wav', withBgm: true, vocalGainDb: 0, instGainDb: 0, fadeInSec: 0, fadeOutSec: 0 },
    ]);
    const after = (await invoke('refineState', [id])) as { files: FileRow[]; session: RefineSession };
    expect(after.session.outputs).toHaveLength(1);
    expect(after.session.outputs[0]!.path).toBe('out/mix-1.wav');
    expect(after.session.workingOutput).toBe('out/mix-1.wav');
    expect(readFileSync(join(dir, 'out', 'mix-1.wav'), 'utf8')).toBe('NEW1');
    // 覆盖前上一版音频 + 上一版曲线快照都留了一代；当前快照换成这次用的曲线
    expect(readFileSync(join(dir, 'out', 'mix-1.prev.wav'), 'utf8')).toBe('OLD1');
    expect(readFileSync(join(dir, 'out', 'mix-1.prev.ops.json'), 'utf8')).toBe(oldOps);
    expect(parseOpsFile(readFileSync(join(dir, 'out', 'mix-1.ops.json'), 'utf8'))).toEqual(newOps);
    expect(after.files.filter((f) => f.kind === 'output').map((f) => [f.path, Boolean(f.working), f.num, Boolean(f.prev)])).toEqual([
      ['out/mix-1.wav', true, 1, true],
    ]);
    const prevAudio = (await invoke('refineAudio', [id, 0, 'prev'])) as { $file?: { path: string; bytes: number } };
    expect(prevAudio.$file?.path.endsWith('mix-1.prev.wav')).toBe(true);
    expect(prevAudio.$file?.bytes).toBe(4);
  });

  it('另存为成品切到新副本、原版保留；任意成品（含当前 / 最后一条）可删并清理附带文件', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir);
    writeFileSync(join(dir, 'out', 'mix-1.wav'), Buffer.from('ONE'));
    writeFileSync(join(dir, 'out', 'mix-1.ops.json'), '{"version":1,"ops":[]}\n');
    writeFileSync(join(dir, 'out', 'mix-1.prev.wav'), Buffer.from('PREV'));
    writeFileSync(join(dir, 'out', 'mix-1.prev.ops.json'), '{"version":1,"ops":[]}\n');
    const saved = (await invoke('outputSaveAs', [id])) as { session: RefineSession; files: FileRow[] };
    expect(saved.session.outputs.map((item) => item.path)).toEqual(['out/mix-1.wav', 'out/mix-2.wav']);
    expect(saved.session.workingOutput).toBe('out/mix-2.wav');
    expect(readFileSync(join(dir, 'out', 'mix-2.wav'), 'utf8')).toBe('ONE');
    expect(existsSync(join(dir, 'out', 'mix-2.ops.json'))).toBe(true);
    expect(saved.files.filter((f) => f.kind === 'output').map((f) => [f.path, f.num, Boolean(f.working), Boolean(f.prev)])).toEqual([
      ['out/mix-1.wav', 1, false, true],
      ['out/mix-2.wav', 2, true, false],
    ]);
    // 点旧成品可切为当前成品（之后重跑覆盖它）
    const switched = (await invoke('outputWorking', [id, 'out/mix-1.wav'])) as { session: RefineSession; files: FileRow[] };
    expect(switched.session.workingOutput).toBe('out/mix-1.wav');
    expect(switched.files.find((f) => f.path === 'out/mix-1.wav')?.working).toBe(true);
    // 删除当前成品：切到剩下最新的一条，音频 / 快照 / 上一版一起删
    const deleted = (await invoke('outputDelete', [id, 'output', 'out/mix-1.wav'])) as { session: RefineSession; files: FileRow[] };
    expect(deleted.session.outputs.map((item) => item.path)).toEqual(['out/mix-2.wav']);
    expect(deleted.session.workingOutput).toBe('out/mix-2.wav');
    for (const name of ['mix-1.wav', 'mix-1.ops.json', 'mix-1.prev.wav', 'mix-1.prev.ops.json']) {
      expect(existsSync(join(dir, 'out', name))).toBe(false);
    }
    // 编号不重排：删掉 #1 后 #2 仍显示 #2
    expect(deleted.files.find((f) => f.path === 'out/mix-2.wav')?.num).toBe(2);
    // 允许删最后一条：删光后当前成品为空，重跑才会新建
    const empty = (await invoke('outputDelete', [id, 'output', 'out/mix-2.wav'])) as { session: RefineSession; files: FileRow[] };
    expect(empty.session.outputs).toEqual([]);
    expect(empty.session.workingOutput).toBe('');
    expect(empty.files).toEqual([]);
    await expect(invoke('outputDelete', [id, 'output', 'out/mix-2.wav'])).rejects.toThrow('成品不存在');
    await expect(invoke('outputWorking', [id, 'out/mix-2.wav'])).rejects.toThrow('成品不存在');
    await expect(invoke('outputSaveAs', [id])).rejects.toThrow('还没有成品');
  });

  it('整首重跑：成品变调记录跟着更新，伴奏按新变调移调（与试听同一套口径）', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, { pitch: 0 });
    mkdirSync(join(dir, 'vocals'), { recursive: true });
    writeFileSync(join(dir, 'vocals', 'conv.wav'), Buffer.from('CONV'));
    writeFileSync(join(dir, 'out', 'mix-1.wav'), Buffer.from('OLD1'));
    writeFileSync(join(dir, 'out', 'mix-1.ops.json'), '{"version":1,"ops":[]}\n');
    const accCalls: number[] = [];
    const remixCalls: Array<{ inst?: string; back?: string; output?: string }> = [];
    (world as unknown as { engine: unknown }).engine = engineStub({
      reconvert: async (req: { pitch?: number }) => {
        expect(req.pitch).toBe(6);
        return { ms: 5, modelSampleRate: 40000, rmsRatio: 0.8 };
      },
      mixerAccomp: async (req: { shift: number; output: string }) => {
        accCalls.push(req.shift);
        writeFileSync(req.output, Buffer.from('ACC6'));
        return { ms: 1 };
      },
      remix: async (req: { inst?: string; back?: string; output?: string }) => {
        remixCalls.push(req);
        writeFileSync(req.output!, Buffer.from('MIX6'));
        return { ms: 2, peakScale: 1, clipMode: 'limit', limitDb: 0 };
      },
    });
    await (world as unknown as { rerunFromPanel: (args: unknown[]) => Promise<unknown> }).rerunFromPanel([
      id, { pitch: 6, f0Edit: false },
    ]);
    const after = (await invoke('refineState', [id])) as { session: RefineSession; files: FileRow[] };
    // 成品记录不再停在最初的 0，而是这次重跑用的 +6
    expect(after.session.outputs[0]!.pitch).toBe(6);
    expect(after.files.find((f) => f.kind === 'output')?.pitch).toBe(6);
    // 伴奏跟着移到新调（与试听同一口径：key +6 按最近方向取 -6，音级等价），混音用的就是移调后的伴奏
    expect(accCalls).toEqual([-6]);
    expect(remixCalls[0]?.inst?.endsWith('mixer-accomp-m6-g40.wav')).toBe(true);
    expect(remixCalls[0]?.back).toBe('');
    expect(readFileSync(join(dir, 'out', 'mix-1.wav'), 'utf8')).toBe('MIX6');
    expect(readFileSync(join(dir, 'out', 'mix-1.prev.wav'), 'utf8')).toBe('OLD1');
  });

  it('0.6.37：saveF0Edit 带 snapshot:true 同步写当前成品曲线快照，clear 写成空列表而非旧曲线', async () => {
    const { invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, {
      f0Csv: 'time,f0\n0.000,440.000\n0.010,440.000\n0.020,0.000\n',
    });
    mkdirSync(join(dir, 'out'), { recursive: true });
    writeFileSync(join(dir, 'out', 'mix-1.ops.json'), '{"version":1,"ops":[]}\n');
    await invoke('outputWorking', [id, 'out/mix-1.wav']);
    const ops: EditOp[] = [{ a: 0, b: 2, kind: 'shift', semitones: 2 }];
    await invoke('saveF0Edit', [id, { f0: [494, 494, 0], ops, snapshot: true }]);
    const after = (await invoke('outputOps', [id, 'out/mix-1.wav'])) as { ops: EditOp[] | null };
    expect(after.ops).toEqual(ops);
    await invoke('saveF0Edit', [id, { clear: true, snapshot: true }]);
    const cleared = (await invoke('outputOps', [id, 'out/mix-1.wav'])) as { ops: EditOp[] | null };
    expect(cleared.ops).toEqual([]);
  });

  it('0.6.42：手动伴奏移调写进会话并用于混音 / 成品记录；恢复自动后回到 backingShift 自动匹配', async () => {
    const { world, invoke, dataDir } = await makeMixerWorld();
    const { id, dir } = seedSession(dataDir, { pitch: 0, backGain: 0.25 });
    mkdirSync(join(dir, 'vocals'), { recursive: true });
    writeFileSync(join(dir, 'vocals', 'conv.wav'), Buffer.from('CONV'));
    writeFileSync(join(dir, 'out', 'mix-1.wav'), Buffer.from('OLD1'));
    writeFileSync(join(dir, 'out', 'mix-1.ops.json'), '{"version":1,"ops":[]}\n');
    const accCalls: number[] = [];
    const remixCalls: Array<{ inst?: string }> = [];
    (world as unknown as { engine: unknown }).engine = engineStub({
      mixerAccomp: async (req: { shift: number; output: string }) => {
        accCalls.push(req.shift);
        writeFileSync(req.output, Buffer.from(`ACC${req.shift}`));
        return { ms: 1 };
      },
      remix: async (req: { inst?: string; output?: string }) => {
        remixCalls.push(req);
        writeFileSync(req.output!, Buffer.from('MIX'));
        return { ms: 2, peakScale: 1, clipMode: 'limit', limitDb: 0 };
      },
    });
    // 手动设成 +5：写进 session.mix.accShift，mixerData 能读回
    const set = (await invoke('mixerAccShift', [id, { accShift: 5 }])) as { ok: boolean; accShift: number };
    expect(set).toMatchObject({ ok: true, accShift: 5 });
    const data = (await invoke('mixerData', [id])) as { session: { mix: Record<string, unknown> } };
    expect(data.session.mix.accShift).toBe(5);
    // 重新混音按手动 +5 移伴奏（不走自动 0），成品条目记下 accShift=5
    await (world as unknown as { remixFromPanel: (args: unknown[]) => Promise<unknown> }).remixFromPanel([
      id, { format: 'wav', withBgm: true, vocalGainDb: 0, instGainDb: 0, fadeInSec: 0, fadeOutSec: 0 },
    ]);
    expect(accCalls).toEqual([5]);
    expect(remixCalls[0]?.inst?.endsWith('mixer-accomp-p5-g25.wav')).toBe(true);
    const afterManual = (await invoke('refineState', [id])) as { session: RefineSession };
    expect(afterManual.session.outputs[0]!.accShift).toBe(5);
    // 越界夹到 ±12；传 null 恢复自动（删掉字段）
    expect(await invoke('mixerAccShift', [id, { accShift: -99 }])).toMatchObject({ accShift: -12 });
    expect(await invoke('mixerAccShift', [id, { accShift: null }])).toEqual({ ok: true, accShift: null });
    expect(((await invoke('refineState', [id])) as { session: RefineSession }).session.mix.accShift).toBeUndefined();
    // 自动匹配：pitch 0 → 伴奏移调 0，直接用原伴奏（不再调 mixerAccomp），成品记 accShift=0
    await (world as unknown as { remixFromPanel: (args: unknown[]) => Promise<unknown> }).remixFromPanel([
      id, { format: 'wav', withBgm: true, vocalGainDb: 0, instGainDb: 0, fadeInSec: 0, fadeOutSec: 0 },
    ]);
    expect(accCalls).toEqual([5]);
    expect(remixCalls[1]?.inst).toBe(join(dir, 'stems', 'inst.wav'));
    const afterAuto = (await invoke('refineState', [id])) as { session: RefineSession };
    expect(afterAuto.session.outputs[0]!.accShift).toBe(0);
    await expect(invoke('mixerAccShift', ['20261225-000000-ffff', { accShift: 1 }])).rejects.toThrow('找不到会话');
  });
});
