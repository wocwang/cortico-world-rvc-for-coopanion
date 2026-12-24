import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, parse, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger, ToolOutcome, WorldHost } from 'cortico/core/types.ts';
import { RVC_DEFAULTS, clipOptions, configGroups, idleDelayMs, resolveClipMode } from '../src/config.ts';
import { RvcError, parseRequestToggles, requestTogglePayload } from '../src/engine.ts';
import { RVC_TOOL_DECLS } from '../src/tools.ts';
import { DERVERB_FILES, MELBAND_FILES, UVR_MODEL_FILE } from '../src/catalog.ts';
import { createSession, readSession, writeSession, type RefineSession } from '../src/session.ts';
import { saveToLibrary } from '../src/library.ts';
import type { SongPlayer } from '../src/player.ts';
import { parseWav, type WavInfo } from '../src/wav.ts';
import { isVoiceBarWav } from '../src/voice-bar.ts';
import { RvcWorld, assertSafeUninstallTarget, isMemoryError, resolveCoverMix, resolveRemixMix, resolveVoice } from '../src/world.ts';
import type { BiliClient, BiliPick, SearchHit } from '../src/bili.ts';

const roots: string[] = [];
const worlds: RvcWorld[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const world of worlds.splice(0)) await world.stop();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const log: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, emit: () => {},
  child: () => log,
};

/** 起一个 World：不碰网络、不装任何东西；python 路径故意指向不存在的位置，引擎会立刻报错。 */
async function makeWorld(
  overrides: Partial<typeof RVC_DEFAULTS> = {},
  createSongPlayer?: (log: Logger) => SongPlayer,
  bili?: BiliClient,
  extraHost?: Partial<WorldHost>,
): Promise<{ world: RvcWorld; invoke: (method: string, args?: unknown[]) => Promise<unknown>; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'rvc-world-'));
  roots.push(dataDir);
  const world = new RvcWorld({
    cfg: { ...RVC_DEFAULTS, enabled: true, httpApi: false, voice: '', ...overrides },
    dataDir,
    packageDir: join(dataDir, 'pkg'),
    libraryDir: join(dataDir, 'library'),
    runtimesRoot: () => join(dataDir, 'runtimes'),
    ...(createSongPlayer ? { createSongPlayer } : {}),
    // 没注入就用一个「拒网」替身：单测永远不碰真实 B 站接口。
    bili: bili ?? {
      search: async () => { throw new Error('测试未注入 B 站客户端'); },
      fetch: async () => { throw new Error('测试未注入 B 站客户端'); },
    },
  });
  worlds.push(world);
  await world.start({ log, ...extraHost } as unknown as WorldHost);
  const decl = world.webUi('zh');
  return { world, dataDir, invoke: (method, args = []) => decl.invoke!('service', method, args) };
}

/** 在已有数据目录上再起一个 World，模拟刷新页面 / 重启宿主后的读取。 */
async function reopenWorld(dataDir: string, overrides: Partial<typeof RVC_DEFAULTS> = {}): Promise<RvcWorld> {
  const world = new RvcWorld({
    cfg: { ...RVC_DEFAULTS, enabled: true, httpApi: false, voice: '', ...overrides },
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
  return world;
}

/** 面板状态里这四个高级参数开关的初值。 */
type CoverToggleDefaults = {
  defaults: { breathGuard: boolean; highGuard: boolean; highRescue: boolean; f0OctaveFix: boolean };
};

interface FakePlayer extends SongPlayer {
  cuts: number;
  files: string[];
  closed: number;
  volume: number;
  /** 模拟这一首自然播完：触发最近一次 playFile 的 onEnded。 */
  end(): void;
}

/** 假播放器：只记调用顺序，不加载原生模块、不出声。 */
function fakePlayer(): FakePlayer {
  let onEnded: (() => void) | null = null;
  const fire = (): void => {
    const end = onEnded;
    onEnded = null;
    end?.();
  };
  const state: FakePlayer = {
    cuts: 0,
    files: [],
    closed: 0,
    volume: 100,
    stop() {
      state.cuts += 1;
      fire();
    },
    playFile(path: string, hooks) {
      state.files.push(path);
      onEnded = hooks?.onEnded ?? null;
      return Promise.resolve({ durationSec: 12.5, info: {} as WavInfo });
    },
    setVolume(volume: number) { state.volume = volume; },
    close() { state.closed += 1; },
    end: fire,
  };
  return state;
}

/** 直接把 WAV 字节放进翻唱库；歌名/类型就是 `rvc_sing` 要检索的字段。 */
function seedLibrary(dataDir: string, songs: Array<{ title: string; kind: 'clean' | 'cover'; ext?: string }>): void {
  const src = join(dataDir, 'lib-src');
  mkdirSync(src, { recursive: true });
  songs.forEach((song, at) => {
    const path = join(src, `${at}${song.ext ?? '.wav'}`);
    writeFileSync(path, Buffer.alloc(128 + at));
    saveToLibrary({ root: join(dataDir, 'library'), kind: song.kind, title: song.title, sourcePath: path });
  });
}

/** 让分离模型「在位」，B 站一键翻唱的前置检查才会通过。 */
function installUvr(dataDir: string): void {
  mkdirSync(join(dataDir, 'uvr5'), { recursive: true });
  writeFileSync(join(dataDir, 'uvr5', 'UVR-MDX-NET-Inst_HQ_3.onnx'), Buffer.alloc(1024));
}

/** 造一个「看起来像」的 .pth：zip 头 + 1 MB。 */
function pth(): Buffer {
  const data = Buffer.alloc((1 << 20) + 64, 0x11);
  Buffer.from([0x50, 0x4b, 0x03, 0x04]).copy(data, 0);
  return data;
}

/** 造一个「看起来像」的 faiss 索引：IxFl 头 + 64 KB。 */
function idx(): Buffer {
  const data = Buffer.alloc((64 << 10) + 16, 0x22);
  data.write('IxFl', 0, 'ascii');
  return data;
}

interface State {
  phase: string;
  ready: boolean;
  detail: string;
  venv: { phase: string; detail: string | null };
  install: { phase: string; done: number; total: number };
  uvr: { phase: string; done: number; total: number };
  voicesDir: string;
  uvrDir: string;
  voiceCount: number;
  defaultVoice: string;
  uvr5: boolean;
  lastConvert: unknown;
  lastCover: unknown;
  job: { phase: string; error?: string } | null;
}

/** 面板现在把变声/翻唱放后台跑：等 job 进 error，把原因拿回来。 */
async function jobError(invoke: (method: string, args?: unknown[]) => Promise<unknown>, method: string, args: unknown[]): Promise<string> {
  await invoke(method, args);
  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
    const s = (await invoke('state')) as State;
    if (s.job?.phase === 'error') return s.job.error ?? '';
    if (s.job?.phase === 'done') return '';
  }
  return '';
}

/** 等后台任务把可观察状态写出来（自动翻唱是 fire-and-forget）。 */
async function waitFor(check: () => boolean, timeoutMs = 800): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('默认音色回落', () => {
  it('配置的音色文件还在就照用，不存在就回落到目录里第一个', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rvc-voice-'));
    roots.push(dir);
    expect(resolveVoice(dir, 'missing')).toBe('');
    writeFileSync(join(dir, 'b.pth'), Buffer.alloc(8));
    writeFileSync(join(dir, 'a.pth'), Buffer.alloc(8));
    expect(resolveVoice(dir, 'b')).toBe('b');
    expect(resolveVoice(dir, 'missing')).toBe('a');
    expect(resolveVoice(dir, '')).toBe('a');
  });

  it('World 状态里的默认音色也按实际文件回落', async () => {
    const { invoke, dataDir } = await makeWorld({ voice: 'mifeng_v3dn2' });
    mkdirSync(join(dataDir, 'voices'), { recursive: true });
    writeFileSync(join(dataDir, 'voices', 'a.pth'), pth());
    const state = (await invoke('state')) as State;
    expect(state.defaultVoice).toBe('a');
  });

  it('配置的音色存在时保持配置值', async () => {
    const { invoke, dataDir } = await makeWorld({ voice: 'a' });
    mkdirSync(join(dataDir, 'voices'), { recursive: true });
    writeFileSync(join(dataDir, 'voices', 'a.pth'), pth());
    const state = (await invoke('state')) as State;
    expect(state.defaultVoice).toBe('a');
  });
});

describe('World 面板数据面', () => {
  it('声明五个面板（含调音台），配置组交给框架', async () => {
    const { world } = await makeWorld();
    const decl = world.webUi('zh');
    expect(decl.panels?.map((p) => p.id)).toEqual(['service', 'convert', 'cover', 'mixer', 'voices']);
    expect(decl.panels?.find((p) => p.id === 'mixer')?.title).toBe('调音台');
    expect(decl.config?.map((g) => g.id)).toEqual(['world:rvc', 'world:rvc:advanced', 'world:rvc:defaults', 'world:rvc:service']);
    expect(world.webUi('en').panels?.[0]?.title).toBe('Service');
  });

  it('state 覆盖面板要的字段，初始为空目录', async () => {
    const { invoke, dataDir } = await makeWorld();
    const state = (await invoke('state')) as State;
    expect(state.ready).toBe(false);
    expect(state.venv.phase).toBe('absent');
    expect(state.install.phase).toBe('absent');
    expect(state.install.total).toBeGreaterThan(0);
    expect(state.uvr.phase).toBe('absent');
    expect(state.uvr.total).toBeGreaterThan(0);
    expect(state.voicesDir).toBe(join(dataDir, 'voices'));
    expect(state.uvrDir).toBe(join(dataDir, 'uvr5'));
    expect(state.voiceCount).toBe(0);
    expect(state.defaultVoice).toBe('');
    expect(state.uvr5).toBe(false);
    expect(state.lastConvert).toBeNull();
    expect(state.lastCover).toBeNull();
  });

  it('分离模型在位后 uvr5 才变可用', async () => {
    const { invoke, dataDir } = await makeWorld();
    mkdirSync(join(dataDir, 'uvr5'), { recursive: true });
    writeFileSync(join(dataDir, 'uvr5', 'UVR-MDX-NET-Inst_HQ_3.onnx'), Buffer.alloc(1024));
    const state = (await invoke('state')) as State;
    expect(state.uvr5).toBe(true);
  });

  it('能统计占用、卸载自己的模型；共享运行时拒绝卸载', async () => {
    const { invoke, dataDir } = await makeWorld();
    mkdirSync(join(dataDir, 'uvr5'), { recursive: true });
    writeFileSync(join(dataDir, 'uvr5', 'UVR-MDX-NET-Inst_HQ_3.onnx'), Buffer.alloc(4096));
    mkdirSync(join(dataDir, 'assets'), { recursive: true });
    writeFileSync(join(dataDir, 'assets', 'hubert.pt'), Buffer.alloc(2048));
    const store = (await invoke('storage')) as { items: Array<{ id: string; bytes: number; shared: boolean }> };
    expect(store.items.find((i) => i.id === 'uvr5')?.bytes).toBeGreaterThan(0);
    expect(store.items.find((i) => i.id === 'assets')?.bytes).toBeGreaterThan(0);
    expect(store.items.find((i) => i.id === 'runtime')?.shared).toBe(true);
    await expect(invoke('uninstall', ['runtime'])).rejects.toThrow('共用');
    await invoke('uninstall', ['uvr5']);
    expect((await invoke('state') as State).uvr5).toBe(false);
    const after = (await invoke('storage')) as { items: Array<{ id: string; bytes: number }> };
    expect(after.items.find((i) => i.id === 'uvr5')?.bytes).toBe(0);
  });

  it('默认配置下卸载 venv 只删数据目录里的 venv，不会碰当前工作目录', async () => {
    const { invoke, dataDir } = await makeWorld();
    mkdirSync(join(dataDir, 'venv', 'Scripts'), { recursive: true });
    writeFileSync(join(dataDir, 'venv', 'Scripts', 'python.exe'), Buffer.alloc(8));
    await invoke('uninstall', ['venv']);
    expect(existsSync(join(dataDir, 'venv'))).toBe(false);
    expect(existsSync(dataDir)).toBe(true);
  });

  it('卸载目标护栏：相对路径、盘根、受保护目录及其上级都拒绝', () => {
    const data = mkdtempSync(join(tmpdir(), 'rvc-uninstall-guard-'));
    try {
      const opts = { dataDir: data, packageDir: join(data, 'pkg') };
      expect(() => assertSafeUninstallTarget('', opts)).toThrow('不是绝对路径');
      expect(() => assertSafeUninstallTarget('.', opts)).toThrow('不是绝对路径');
      expect(() => assertSafeUninstallTarget(parse(resolve(data)).root, opts)).toThrow('磁盘根目录');
      expect(() => assertSafeUninstallTarget(resolve(data), opts)).toThrow('拒绝卸载');
      expect(() => assertSafeUninstallTarget(resolve(dirname(data)), opts)).toThrow('拒绝卸载');
      expect(() => assertSafeUninstallTarget(resolve(data, 'pkg'), opts)).toThrow('插件包目录');
      expect(() => assertSafeUninstallTarget(resolve(data, 'pkg', 'x'), opts)).toThrow('插件包目录');
      // 显式配置成当前工作目录也不行：CWD 永远在受保护名单里。
      expect(() => assertSafeUninstallTarget(process.cwd(), {
        ...opts, explicitDirs: [process.cwd()],
      })).toThrow('受保护目录');
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });

  it('只允许数据目录内的子目录，或用户显式配置的外部目录本身', () => {
    const data = mkdtempSync(join(tmpdir(), 'rvc-uninstall-guard-'));
    const external = mkdtempSync(join(tmpdir(), 'rvc-uninstall-ext-'));
    try {
      const opts = { dataDir: data, packageDir: join(data, 'pkg'), explicitDirs: [external] };
      expect(assertSafeUninstallTarget(join(data, 'venv'), opts)).toBe(resolve(data, 'venv'));
      expect(assertSafeUninstallTarget(external, opts)).toBe(resolve(external));
      expect(() => assertSafeUninstallTarget(join(external, 'child'), opts)).toThrow('不在插件数据目录内');
      expect(() => assertSafeUninstallTarget(join(data, '..', 'outside'), opts)).toThrow('不在插件数据目录内');
    } finally {
      rmSync(data, { recursive: true, force: true });
      rmSync(external, { recursive: true, force: true });
    }
  });

  it('卸载高质量分离只删 Mel-Band，默认模型还在', async () => {    const { invoke, dataDir } = await makeWorld();
    const uvr5 = join(dataDir, 'uvr5');
    mkdirSync(uvr5, { recursive: true });
    writeFileSync(join(uvr5, UVR_MODEL_FILE), Buffer.alloc(64));
    const high = join(uvr5, MELBAND_FILES[0]!.path);
    writeFileSync(high, Buffer.alloc(64));
    writeFileSync(`${high}.partial`, Buffer.alloc(8));

    await invoke('removeSeparator', []);
    expect(existsSync(high)).toBe(false);
    expect(existsSync(`${high}.partial`)).toBe(false);
    expect(existsSync(join(uvr5, UVR_MODEL_FILE))).toBe(true);
  });

  it('打开翻唱库找不到资源管理器时明确报错，不静默成功', async () => {
    const nope = join(tmpdir(), `no-explorer-${Date.now()}`);
    vi.stubEnv('SystemRoot', nope);
    vi.stubEnv('WINDIR', nope);
    const { invoke } = await makeWorld();
    await expect(invoke('libraryOpen', [])).rejects.toThrow('找不到资源管理器');
  });

  it('最近翻唱能打开会话目录与总目录；找不到会话时明确报错', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir);
    const nope = join(tmpdir(), `no-explorer-${Date.now()}`);
    vi.stubEnv('SystemRoot', nope);
    vi.stubEnv('WINDIR', nope);
    // 会话目录解析通过后才会去找资源管理器，所以这两条报「找不到资源管理器」= 路径已定位。
    await expect(invoke('sessionOpen', [id])).rejects.toThrow('找不到资源管理器');
    await expect(invoke('sessionsOpen', [])).rejects.toThrow('找不到资源管理器');
    await expect(invoke('sessionOpen', [''])).rejects.toThrow('找不到会话');
    await expect(invoke('sessionOpen', ['nope'])).rejects.toThrow('找不到会话');
  });

  it('按音色名成对添加 .pth/.index，可删除；重名会拒绝', async () => {
    const { invoke, dataDir } = await makeWorld();
    const add = (await invoke('addVoice', [
      'My Voice', 'whatever.pth', pth().toString('base64'), 'whatever.index', idx().toString('base64'),
    ])) as { name: string; voices: Array<{ name: string; index: number | null }> };
    expect(add.name).toBe('My Voice');
    expect(add.voices.map((v) => v.name)).toEqual(['My Voice']);
    expect(add.voices[0]?.index).toBeGreaterThan(0);
    expect(existsSync(join(dataDir, 'voices', 'My Voice.pth'))).toBe(true);
    expect(existsSync(join(dataDir, 'voices', 'My Voice.index'))).toBe(true);
    expect(((await invoke('state')) as { defaultVoice: string }).defaultVoice).toBe('My Voice');

    const dup = (await invoke('addVoice', ['My Voice', 'x.pth', pth().toString('base64')])) as { error?: string };
    expect(dup.error).toContain('已存在');

    const del = (await invoke('deleteVoice', ['My Voice'])) as { removed: string[]; voices: unknown[] };
    expect(del.voices).toEqual([]);
    expect(existsSync(join(dataDir, 'voices', 'My Voice.pth'))).toBe(false);
    expect(existsSync(join(dataDir, 'voices', 'My Voice.index'))).toBe(false);
    expect(((await invoke('state')) as { defaultVoice: string }).defaultVoice).toBe('');
  });

  it('分块上传大文件后安装音色，临时文件会清理', async () => {
    const { invoke, dataDir } = await makeWorld();
    const pthData = pth();
    const idxData = idx();
    const uploadId = 'test-upload-1234';
    const half = Math.ceil(pthData.length / 2);
    const chunks: Array<['pth' | 'index', number, number, Buffer]> = [
      ['pth', 0, 2, pthData.subarray(0, half)],
      ['pth', 1, 2, pthData.subarray(half)],
      ['index', 0, 1, idxData],
    ];
    for (const [kind, index, total, data] of chunks) {
      const res = (await invoke('uploadVoiceChunk', [uploadId, kind, index, total, data.toString('base64')])) as { error?: string };
      expect(res.error).toBeUndefined();
    }
    const done = (await invoke('finishVoice', ['Chunk Voice', uploadId, uploadId])) as {
      name: string;
      voices: Array<{ name: string; index: number | null }>;
    };
    expect(done.name).toBe('Chunk Voice');
    expect(done.voices[0]?.name).toBe('Chunk Voice');
    expect(done.voices[0]?.index).toBe(idxData.length);
    expect(existsSync(join(dataDir, 'voices', 'Chunk Voice.pth'))).toBe(true);
    expect(existsSync(join(dataDir, 'voices', 'Chunk Voice.index'))).toBe(true);
    expect(existsSync(join(dataDir, 'voices', `.upload-${uploadId}-pth`))).toBe(false);
    expect(existsSync(join(dataDir, 'voices', `.upload-${uploadId}-index`))).toBe(false);
  });

  it('导入 .pth 后出现在列表里，并成为默认音色', async () => {
    const { invoke } = await makeWorld();
    const res = (await invoke('import', ['my.pth', pth().toString('base64')])) as { name: string; voices: Array<{ name: string }> };
    expect(res.name).toBe('my.pth');
    expect(res.voices.map((v) => v.name)).toEqual(['my']);
    const state = (await invoke('state')) as State;
    expect(state.voiceCount).toBe(1);
    expect(state.defaultVoice).toBe('my');
  });

  it('导入失败回 error 而不是抛', async () => {
    const { invoke } = await makeWorld();
    const res = (await invoke('import', ['bad.zip', pth().toString('base64')])) as { error?: string };
    expect(res.error).toContain('只接受 .pth 或 .index');
    const tiny = (await invoke('import', ['tiny.pth', Buffer.alloc(16).toString('base64')])) as { error?: string };
    expect(tiny.error).toContain('不像是训练好的权重');
  });

  it('缺少参数或未知方法回 error', async () => {
    const { invoke } = await makeWorld();
    expect(await invoke('import', ['only-name.pth'])).toEqual({ error: '需要文件名与 base64 内容' });
    expect(await invoke('nope')).toEqual({ error: 'unknown method: service.nope' });
  });

  it('引擎不可用时 convert 进后台失败，不落文件', async () => {
    const { invoke, dataDir } = await makeWorld();
    const error = await jobError(invoke, 'convert', ['a.wav', pth().toString('base64'), { format: 'wav' }]);
    expect(error).toMatch(/未就绪|未启动|不存在/);
    expect((await invoke('state') as State).lastConvert).toBeNull();
    expect(dataDir).toBeTruthy();
  });

  it('convert 先过接口同一套参数校验，再问引擎', async () => {
    const { invoke } = await makeWorld();
    expect(await jobError(invoke, 'convert', ['a.txt', pth().toString('base64')])).toContain('不支持的音频扩展名');
    expect(await jobError(invoke, 'convert', ['a.wav'])).toContain('缺少音频内容');
    expect(await jobError(invoke, 'convert', ['a.wav', pth().toString('base64'), { pitch: 99 }])).toContain('pitch 必须是');
    expect(await jobError(invoke, 'convert', ['a.wav', pth().toString('base64'), { separator: 'uvr5' }])).toContain('人声分离模型未安装');
    expect(await jobError(invoke, 'convert', ['a.wav', pth().toString('base64')])).toMatch(/未就绪|未启动|不存在/);
  });

  it('翻唱要等分离模型与引擎都就绪', async () => {
    const { invoke, dataDir } = await makeWorld();
    expect(await jobError(invoke, 'cover', ['song.wav', pth().toString('base64')])).toContain('人声分离模型未安装');
    mkdirSync(join(dataDir, 'uvr5'), { recursive: true });
    writeFileSync(join(dataDir, 'uvr5', 'UVR-MDX-NET-Inst_HQ_3.onnx'), Buffer.alloc(1024));
    expect(await jobError(invoke, 'cover', ['song.wav', pth().toString('base64')])).toMatch(/未就绪|未启动|不存在/);
    expect((await invoke('state') as State).lastCover).toBeNull();
  });

  it('翻唱可直接传本机路径，不再把整首歌塞进 base64', async () => {
    const { invoke, dataDir } = await makeWorld();
    const song = join(dataDir, 'song.wav');
    writeFileSync(song, Buffer.alloc(64));
    // 到「分离模型未安装」说明路径已经读到了，而不是「缺少音频内容」。
    expect(await jobError(invoke, 'cover', ['song.wav', '', { path: song }])).toContain('人声分离模型未安装');
    expect(await jobError(invoke, 'cover', ['song.wav', '', { path: join(dataDir, 'nope.wav') }])).toContain('读取音频失败');
  });

  it('状态里带高质量分离开关与权重下载进度', async () => {
    const { invoke } = await makeWorld();
    const state = (await invoke('state')) as State & { highSeparator?: boolean; melband?: { phase: string } };
    expect(state.highSeparator).toBe(false);
    expect(state.melband?.phase).toBe('absent');
  });

  it('原地重新翻唱先查会话与分轨，不需要重新上传原声', async () => {
    const { invoke, dataDir } = await makeWorld();
    expect(await jobError(invoke, 'coverRerun', ['nope'])).toContain('找不到会话');

    const empty = seedSession(dataDir);
    expect(await jobError(invoke, 'coverRerun', [empty.id])).toContain('会话缺少 stems/vocals.wav');

    const half = seedSession(dataDir, { stems: true });
    expect(await jobError(invoke, 'coverRerun', [half.id])).toContain('会话缺少 stems/inst.wav');
    expect((await invoke('state') as State).lastCover).toBeNull();
  });

  it('关掉「随软件自动启动」后，挂载完引擎仍是 stopped', async () => {
    const { invoke } = await makeWorld({ autoStart: false });
    const state = (await invoke('state')) as State;
    expect(state.phase).toBe('stopped');
    expect(state.ready).toBe(false);
    // 手动点启动仍会尝试拉起（这里 python 不存在，最终会进 error）。
    await invoke('start');
    let s = (await invoke('state')) as State;
    for (let i = 0; i < 50 && s.phase === 'stopped'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      s = (await invoke('state')) as State;
    }
    expect(s.phase).not.toBe('stopped');
  });

  it('面板可以手动启停引擎', async () => {
    const { invoke } = await makeWorld();
    const stopped = (await invoke('stop')) as State;
    expect(stopped.phase).toBe('stopped');
    expect(stopped.ready).toBe(false);
    // 这里的 python 路径故意不存在：点启动后必然报错，但状态必须离开 stopped。
    await invoke('start');
    let s = (await invoke('state')) as State;
    for (let i = 0; i < 50 && s.phase === 'stopped'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      s = (await invoke('state')) as State;
    }
    expect(s.phase).toBe('error');
    expect(s.detail).toContain('Python 解释器不存在');
    // 再点停止：回到 stopped，且之后自动重拉不会把它顶回去（这里只看状态回落）。
    const again = (await invoke('stop')) as State;
    expect(again.phase).toBe('stopped');
  });
});

/** 造一个会话：默认是 P1 时代的老清单（没有 masters 字段），可按需登记成品与分轨。 */
function seedSession(
  dataDir: string,
  opts: {
    outputs?: string[];
    stems?: boolean;
    masters?: Array<{ path: string; at?: string; targetLufs?: number }>;
    /** 原始上传文件名；不传就是升级前的老会话。 */
    sourceName?: string;
  } = {},
): { id: string; dir: string } {
  const { id, dir } = createSession(dataDir);
  const at = new Date().toISOString();
  const rec: RefineSession = {
    version: 1,
    id,
    createdAt: at,
    updatedAt: at,
    engine: { kind: 'rvc', voice: 'daifeiyu', modelSampleRate: 40000 },
    source: {
      durationSec: 12.5,
      inputPeak: 0.8,
      format: 'wav',
      ...(opts.sourceName ? { name: opts.sourceName } : {}),
    },
    stems: { vocals: 'stems/vocals.wav', inst: 'stems/inst.wav' },
    converted: {
      path: 'vocals/conv.wav',
      sampleRate: 44100,
      channels: 1,
      defaults: { pitch: 0, indexRate: 0.3, protect: 0.33, chunk: true },
    },
    segments: [],
    mix: { vocalGainDb: 0, instGainDb: 0, rmsRatio: 1, rmsFrozen: true, fadeInSec: 0, fadeOutSec: 0, peakScale: 1 },
    outputs: (opts.outputs ?? []).map((path) => ({
      format: path.endsWith('.mp3') ? 'mp3' as const : 'wav' as const,
      path,
      at,
    })),
  };
  if (opts.masters) {
    rec.masters = opts.masters.map((item) => ({
      format: item.path.endsWith('.mp3') ? 'mp3' as const : 'wav' as const,
      path: item.path,
      at: item.at ?? at,
      targetLufs: item.targetLufs ?? -14,
      ceilingDb: -1,
      inputLufs: -18,
      inputTruePeakDb: -3,
      outputLufs: item.targetLufs ?? -14,
      outputTruePeakDb: -2,
      gainDb: 4,
      limitedDb: 0,
    }));
  }
  writeSession(dataDir, id, rec);
  if (opts.stems) writeFileSync(join(dir, 'stems', 'vocals.wav'), Buffer.alloc(1024));
  for (const path of opts.outputs ?? []) writeFileSync(join(dir, path), Buffer.alloc(2048, 0x33));
  for (const item of opts.masters ?? []) writeFileSync(join(dir, item.path), Buffer.alloc(3072, 0x55));
  return { id, dir };
}

describe('母带 / 音高 / A/B 的数据面', () => {
  it('母带只认三档预设，必须有已登记且还在的成品', async () => {
    const { invoke, dataDir } = await makeWorld();
    const empty = seedSession(dataDir);
    expect(await jobError(invoke, 'master', [empty.id, { targetLufs: -12 }])).toContain('母带只支持 -14 / -16 / -23 LUFS 三档');
    expect(await jobError(invoke, 'master', [empty.id, { targetLufs: -14 }])).toContain('这个会话还没有成品');

    const missing = seedSession(dataDir, { outputs: ['out/mix-1.wav'] });
    const rec = readSession(dataDir, missing.id)!;
    rec.outputs[0]!.path = 'out/gone.wav';
    writeSession(dataDir, missing.id, rec);
    expect(await jobError(invoke, 'master', [missing.id, { targetLufs: -16 }])).toContain('最近一次成品文件不在了');
    expect(await jobError(invoke, 'master', ['', { targetLufs: -14 }])).toContain('找不到会话');
  });

  it('A/B 只取会话里登记的成品，返回 $file 而不是塞 base64', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir, { outputs: ['out/mix-1.wav', 'out/mix-2.mp3'] });
    const first = (await invoke('refineAudio', [id, 0])) as { $file?: { mime: string; bytes: number; sha256: string } };
    expect(first.$file?.mime).toBe('audio/wav');
    expect(first.$file?.bytes).toBe(2048);
    expect(first.$file?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const second = (await invoke('refineAudio', [id, 1])) as { $file?: { mime: string } };
    expect(second.$file?.mime).toBe('audio/mpeg');
    await expect(invoke('refineAudio', [id, 2])).rejects.toThrow('成品序号无效');
    await expect(invoke('refineAudio', [id, -1])).rejects.toThrow('成品序号无效');
    await expect(invoke('refineAudio', ['nope', 0])).rejects.toThrow('找不到会话');
  });

  it('成品清单把混音与母带按时间排在一起，可取指定母带试听/另存', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir, {
      outputs: ['out/mix-1.wav'],
      masters: [{ path: 'out/master-1.wav', at: '2099-01-01T00:00:00.000Z', targetLufs: -16 }],
    });
    const state = (await invoke('refineState', [id])) as {
      files?: Array<{ kind: string; index: number; format: string; path: string; bytes: number }>;
    };
    expect(state.files?.map((f) => [f.kind, f.index, f.path, f.bytes])).toEqual([
      ['output', 0, 'out/mix-1.wav', 2048],
      ['master', 0, 'out/master-1.wav', 3072],
    ]);

    const master = (await invoke('refineAudio', [id, 0, 'master'])) as {
      $file?: { mime: string; bytes: number };
    };
    expect(master.$file?.mime).toBe('audio/wav');
    expect(master.$file?.bytes).toBe(3072);
    await expect(invoke('refineAudio', [id, 1, 'master'])).rejects.toThrow('成品序号无效');

    const saved = (await invoke('sessionFile', [id, 'master', 0])) as { ext: string; bytes: number };
    expect(saved.ext).toBe('.wav');
    expect(saved.bytes).toBe(3072);
    const first = (await invoke('sessionFile', [id, 'output', 0])) as { bytes: number };
    expect(first.bytes).toBe(2048);
    await expect(invoke('sessionFile', [id, 'master', 1])).rejects.toThrow('还没有母带');
  });

  it('音高体检缺人声分轨时报错；没有 masters 的老会话照常打开', async () => {
    const { invoke, dataDir } = await makeWorld();
    const old = seedSession(dataDir);
    await expect(invoke('refinePitch', [old.id])).rejects.toThrow('缺少人声分轨');
    await expect(invoke('refinePitch', [''])).rejects.toThrow('找不到会话');

    const state = (await invoke('refineState', [old.id])) as { session: RefineSession | null };
    expect(state.session?.id).toBe(old.id);
    expect(state.session?.masters).toBeUndefined();
    // 打开时补出 20 秒段落网格，但不会凭空写 masters。
    expect(state.session?.segments.length).toBe(1);
    expect(readSession(dataDir, old.id)?.masters).toBeUndefined();
  });

  it('没指定会话时只列清单，不自动选中最新', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir);
    const listOnly = (await invoke('refineState', ['', 'list'])) as {
      session: RefineSession | null;
      sessions: Array<{ id: string }>;
    };
    expect(listOnly.session).toBeNull();
    expect(listOnly.sessions.map((s) => s.id)).toEqual([id]);

    const selected = (await invoke('refineState', [id])) as { session: RefineSession | null };
    expect(selected.session?.id).toBe(id);
  });
});

describe('调音台分轨留存', () => {
  const coverEngine = (
    extraStems?: { orig?: boolean; full?: boolean; lead?: boolean },
    splitLead = false,
  ) => ({
    ready: () => true,
    state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
    cover: async (req: { output: string }) => {
      writeFileSync(req.output, pcm16Wav(1));
      return { ms: 1, durationSec: 1, sampleRate: 44100, splitLead, extraStems };
    },
    stop: async () => undefined,
    queue: () => 0,
    output: () => [],
  });

  const runCover = async (engine: ReturnType<typeof coverEngine>): Promise<{ dataDir: string; id: string }> => {
    const built = await makeWorld({ autoStart: false, keepStems: true, saveToLibrary: false });
    installUvr(built.dataDir);
    const input = join(built.dataDir, 'song.wav');
    writeFileSync(input, pcm16Wav(2));
    (built.world as unknown as { engine: unknown }).engine = engine;
    await built.invoke('cover', ['song.wav', '', { path: input, format: 'wav' }]);
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
      const s = (await built.invoke('state')) as State;
      if (s.job?.phase === 'done') break;
      if (s.job?.phase === 'error') throw new Error(s.job.error ?? 'cover failed');
    }
    const list = (await built.invoke('refineState', ['', 'list'])) as { sessions: Array<{ id: string }> };
    return { dataDir: built.dataDir, id: list.sessions[0]!.id };
  };

  it('worker 额外留下的 orig / full / lead 写进会话记录', async () => {
    const { dataDir, id } = await runCover(coverEngine({ orig: true, full: true, lead: true }, true));
    const rec = readSession(dataDir, id)!;
    expect(rec.stems).toEqual({
      vocals: 'stems/vocals.wav', inst: 'stems/inst.wav', back: 'stems/back.wav',
      orig: 'stems/orig.wav', full: 'stems/full.wav', lead: 'stems/lead.wav',
    });
  });

  it('旧 worker 不回 extraStems 时保持原来的分轨记录', async () => {
    const { dataDir, id } = await runCover(coverEngine(undefined, true));
    const rec = readSession(dataDir, id)!;
    expect(rec.stems).toEqual({ vocals: 'stems/vocals.wav', inst: 'stems/inst.wav', back: 'stems/back.wav' });
  });
});

describe('导出音高：原始检测与编辑曲线分开', () => {
  it('读取现有基线、缺失才现算；导出另存且不覆盖 out/f0.csv', async () => {
    const { world, invoke, dataDir } = await makeWorld();
    const { id, dir } = seedSession(dataDir, { stems: true });
    mkdirSync(join(dir, 'out'), { recursive: true });
    let calls = 0;
    const baselineCsv = 'time,f0\n0.000,110.000\n0.010,120.000\n';
    // 只替换引擎：导出路径不依赖真实 Python。
    (world as unknown as { engine: unknown }).engine = {
      ready: () => true,
      state: () => ({ detail: '' }),
      stop: async () => undefined,
      f0: async ({ output }: { output: string }) => {
        calls += 1;
        writeFileSync(output, baselineCsv);
        return { ms: 1, frames: 2, frameRate: 100, durationSec: 0.02 };
      },
    };

    // 没有基线：现算一次，明确回报 generated，并生成本次基线。
    const first = (await invoke('exportF0', [id])) as {
      name: string; csv: string; frames: number; savedPath: string; generated?: boolean;
    };
    expect(first.generated).toBe(true);
    expect(first.name).toBe('f0-rmvpe-0.03.csv');
    expect(first.frames).toBe(2);
    expect(calls).toBe(1);
    expect(readFileSync(join(dir, 'out', 'f0.csv'), 'utf8')).toBe(baselineCsv);
    expect(readFileSync(join(dir, 'out', 'f0-rmvpe-0.03.csv'), 'utf8')).toBe(baselineCsv);

    // 已有基线：只读，不再跑检测；导出副本不覆盖基线内容。
    writeFileSync(join(dir, 'out', 'f0.csv'), 'time,f0\n0.000,330.000\n');
    const second = (await invoke('exportF0', [id])) as {
      csv: string; generated?: boolean; savedPath: string;
    };
    expect(second.generated).toBe(false);
    expect(calls).toBe(1);
    expect(second.csv).toContain('330.000');
    expect(readFileSync(join(dir, 'out', 'f0.csv'), 'utf8')).toContain('330.000');
    expect(readFileSync(second.savedPath, 'utf8')).toContain('330.000');

    // 编辑曲线：没有文件时明确拒绝，存在时原样导出。
    await expect(invoke('exportF0Edit', [id])).rejects.toThrow('还没有编辑过的曲线');
    writeFileSync(join(dir, 'out', 'f0-edit.csv'), 'time,f0\n0.000,220.000\n');
    const edit = (await invoke('exportF0Edit', [id])) as { name: string; csv: string; frames: number };
    expect(edit.name).toBe('f0-edit.csv');
    expect(edit.frames).toBe(1);
    expect(edit.csv).toContain('220.000');
  });
});

describe('清唱格式与落盘文件一致', () => {
  it('按请求格式命名会话里的清唱文件，文案不再写死 WAV', () => {
    const worldSource = readFileSync(new URL('../src/world.ts', import.meta.url), 'utf8');
    expect(worldSource).toContain('`out/clean-1.${outFormat}`');
    expect(worldSource).not.toContain("'out/clean-1.wav'");
    const textSource = readFileSync(new URL('../src/webui/text.ts', import.meta.url), 'utf8');
    expect(textSource).not.toContain('清唱固定保存为 WAV');
    expect(textSource).not.toContain('Clean vocal is always saved as WAV');
    expect(textSource).toContain('清唱按所选格式保存（WAV 或 MP3）');
    expect(textSource).toContain('saved in the selected format (WAV or MP3)');
  });
});

describe('内存不足识别', () => {
  it('认得 numpy / torch 的内存分配失败，普通报错不算', () => {
    expect(isMemoryError(
      '【单次推理】状态：失败\nnumpy.core._exceptions._ArrayMemoryError: Unable to allocate 30.8 MiB for an array with shape (1314, 8, 768) and data type float32',
    )).toBe(true);
    expect(isMemoryError('torch.OutOfMemoryError: CUDA out of memory.')).toBe(true);
    expect(isMemoryError('MemoryError')).toBe(true);
    expect(isMemoryError('读不到人声分轨：vocals.wav')).toBe(false);
    expect(isMemoryError('RVC 推理超过 600 秒')).toBe(false);
  });
});

describe('另存会话文件', () => {
  it('把成品或原声读成 base64 交给浏览器保存', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id, dir } = seedSession(dataDir, { outputs: ['out/mix-1.wav'] });
    const rec = readSession(dataDir, id)!;
    rec.source = { ...rec.source, file: 'source.mp3', bytes: 4096 };
    writeSession(dataDir, id, rec);
    writeFileSync(join(dir, 'source.mp3'), Buffer.alloc(4096, 0x44));

    const out = (await invoke('sessionFile', [id, 'output'])) as {
      name: string; ext: string; bytes: number; mime: string; base64: string;
    };
    expect(out.name).toBe(`cover-${id}.wav`);
    expect(out.ext).toBe('.wav');
    expect(out.bytes).toBe(2048);
    expect(out.mime).toBe('audio/wav');
    expect(Buffer.from(out.base64, 'base64').length).toBe(2048);

    const src = (await invoke('sessionFile', [id, 'source'])) as {
      name: string; ext: string; bytes: number; mime: string;
    };
    expect(src.ext).toBe('.mp3');
    expect(src.mime).toBe('audio/mpeg');
    expect(src.bytes).toBe(4096);
  });

  it('没有原声、没有成品、会话不存在都明确报错', async () => {
    const { invoke, dataDir } = await makeWorld();
    const full = seedSession(dataDir, { outputs: ['out/mix-1.wav'] });
    await expect(invoke('sessionFile', [full.id, 'source'])).rejects.toThrow('没有原声副本');
    const empty = seedSession(dataDir);
    await expect(invoke('sessionFile', [empty.id, 'output'])).rejects.toThrow('还没有成品');
    await expect(invoke('sessionFile', ['nope', 'output'])).rejects.toThrow('找不到会话');
  });
});

describe('翻唱库入库', () => {
  it('把会话成品复制进库，歌名默认取原声文件名；重复入库按已存在处理', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir, { outputs: ['out/clean-1.wav'], sourceName: '起风了.mp3' });
    const first = (await invoke('librarySave', [id, 'output', 0, 'clean', ''])) as {
      entry: { id: string; title: string; kind: string; bytes: number; file: string; durationSec: number };
      duplicate: boolean;
    };
    expect(first.duplicate).toBe(false);
    expect(first.entry.title).toBe('起风了');
    expect(first.entry.kind).toBe('clean');
    expect(first.entry.bytes).toBe(2048);
    expect(first.entry.durationSec).toBe(12.5);
    expect(readFileSync(join(dataDir, 'library', first.entry.file)).length).toBe(2048);

    // 面板传 -1 表示最近一条成品。
    const again = (await invoke('librarySave', [id, 'output', -1, 'clean', '起风了'])) as { duplicate: boolean };
    expect(again.duplicate).toBe(true);

    const state = (await invoke('libraryState')) as {
      entries: Array<{ id: string; kind: string; title: string; durationSec: number }>;
      totalBytes: number;
      count: number;
    };
    expect(state.count).toBe(1);
    expect(state.totalBytes).toBe(2048);
    expect(state.entries.map((e) => `${e.kind}:${e.title}`)).toEqual(['clean:起风了']);
    expect(state.entries[0]?.durationSec).toBe(12.5);

    // 面板试听拿的是 $file，不是 base64；删除后占用归零。
    const file = (await invoke('libraryFile', [first.entry.id])) as {
      $file?: { mime: string; bytes: number; sha256: string };
    };
    expect(file.$file).toMatchObject({ mime: 'audio/wav', bytes: 2048 });
    expect(file.$file?.sha256).toMatch(/^[a-f0-9]{64}$/);
    const after = (await invoke('libraryDelete', [first.entry.id])) as { count: number; totalBytes: number };
    expect(after.count).toBe(0);
    expect(after.totalBytes).toBe(0);
  });

  it('上限来自配置：超了照常保存，只有统计标出已超', async () => {
    const { invoke, dataDir } = await makeWorld({ libraryMaxGb: 0.000001 });
    const { id } = seedSession(dataDir, { outputs: ['out/clean-1.wav'] });
    const cap = Math.round(0.000001 * 1024 * 1024 * 1024);
    const saved = (await invoke('librarySave', [id, 'output', 0, 'clean', ''])) as {
      stats: { totalBytes: number; maxBytes: number };
    };
    expect(saved.stats.maxBytes).toBe(cap);
    expect(saved.stats.totalBytes).toBe(2048);
    expect(saved.stats.totalBytes).toBeGreaterThan(saved.stats.maxBytes);
    const state = (await invoke('libraryState')) as { totalBytes: number; maxBytes: number; count: number };
    expect(state.count).toBe(1);
    expect(state.maxBytes).toBe(cap);
    expect(state.totalBytes).toBeGreaterThan(state.maxBytes);
  });

  it('保存对话框能列出全部版本；母带类型跟随会话', async () => {
    const { invoke, dataDir } = await makeWorld();
    const { id } = seedSession(dataDir, {
      outputs: ['out/mix-1.wav', 'out/clean-1.wav'],
      masters: [{ path: 'out/master-1.wav' }],
    });
    const rec = readSession(dataDir, id)!;
    rec.mix.withBgm = false;
    writeSession(dataDir, id, rec);
    const r = (await invoke('sessionFiles', [id])) as {
      files: Array<{ kind: string; index: number; format: string; bytes: number; mediaKind?: string }>;
    };
    expect(r.files.filter((file) => file.kind === 'output').map((file) => file.index).sort()).toEqual([0, 1]);
    expect(r.files.find((file) => file.kind === 'master')?.mediaKind).toBe('clean');
    expect(r.files.find((file) => file.kind === 'master')?.bytes).toBe(3072);

    // 会话当前是翻唱时，母带跟着标翻唱。
    rec.mix.withBgm = true;
    writeSession(dataDir, id, rec);
    const again = (await invoke('sessionFiles', [id])) as { files: Array<{ kind: string; mediaKind?: string }> };
    expect(again.files.find((file) => file.kind === 'master')?.mediaKind).toBe('cover');
  });

  it('清唱也接受 MP3；老会话没有原声歌名时用「未命名」兜底', async () => {
    const { invoke, dataDir } = await makeWorld();
    const mp3 = seedSession(dataDir, { outputs: ['out/mix-1.mp3'] });
    const clean = (await invoke('librarySave', [mp3.id, 'output', 0, 'clean', ''])) as
      { entry: { title: string; format: string } };
    expect(clean.entry.format).toBe('mp3');
    expect(clean.entry.title).toBe('未命名');
    const cover = (await invoke('librarySave', [mp3.id, 'output', 0, 'cover', ''])) as { entry: { title: string } };
    expect(cover.entry.title).toBe('未命名');
    await expect(invoke('librarySave', ['nope', 'output', 0, 'cover', ''])).rejects.toThrow('找不到会话');
    await expect(invoke('librarySave', [mp3.id, 'output', 3, 'cover', ''])).rejects.toThrow('还没有成品');
  });
});

describe('rvc_sing 桌宠点歌', () => {
  const call = async (world: RvcWorld, args: Record<string, unknown>): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === 'rvc_sing');
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  it('注册为 speak 工具，类型只有清唱 / 翻唱且默认不传', async () => {
    const { world } = await makeWorld();
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    expect(tool.tags).toEqual(['speak']);
    const schema = tool.parameters as {
      properties: { kind: { enum: string[] }; song: { type: string }; source: { enum: string[] } };
      required: string[];
    };
    expect(schema.properties.kind.enum).toEqual(['clean', 'cover']);
    expect(schema.properties.source.enum).toEqual(['library', 'bilibili']);
    expect(schema.required).toEqual([]);
  });

  it('按歌名点清唱；再点明确翻唱时先停上一首', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [
      { title: '起风了', kind: 'cover' },
      { title: '起风了', kind: 'clean' },
    ]);
    const clean = await call(world, { song: '《起风了》' });
    expect(clean.failed).toBeUndefined();
    expect(clean.text).toContain('起风了');
    expect(clean.text).toContain('clean vocal');
    expect(clean.text).toContain('0:13');
    expect(player.files[0]).toContain('清唱cover');

    const cuts = player.cuts;
    const cover = await call(world, { song: '起风了', kind: 'cover' });
    expect(player.cuts).toBe(cuts + 1);
    expect(player.files[1]).toContain('翻唱cover');
    expect(cover.text).toContain('with backing track');
  });

  it('不给歌名时随机清唱；库为空只回文本，不算失败', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    const empty = await call(world, {});
    expect(empty.failed).toBeUndefined();
    expect(empty.text).toContain('empty');
    expect(player.files).toHaveLength(0);

    seedLibrary(dataDir, [{ title: '晴天', kind: 'clean' }]);
    const random = await call(world, {});
    expect(random.failed).toBeUndefined();
    expect(random.text).toContain('晴天');
    expect(player.files[0]).toContain('清唱cover');
  });

  it('只有翻唱版时，清唱请求走自动生成（不偷放翻唱）；明确要翻唱才播', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [{ title: '稻香', kind: 'cover' }]);
    const clean = await call(world, { song: '稻香' });
    // 不再把翻唱版当清唱偷放；测试环境没有 B 站客户端，明确回失败。
    expect(clean.failed).toBe(true);
    expect(clean.text).toContain('vocal-separation model is not installed');
    expect(player.files).toHaveLength(0);

    const cover = await call(world, { song: '稻香', kind: 'cover' });
    expect(cover.failed).toBeUndefined();
    expect(player.files[0]).toContain('翻唱cover');
  });

  it('mp3 成品交给播放器转码，不再直接拒播', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [{ title: '七里香', kind: 'cover', ext: '.mp3' }]);
    const out = await call(world, { song: '七里香', kind: 'cover' });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('七里香');
    expect(player.files[0]).toMatch(/\.mp3$/);
  });

  it('转码 / 出声失败时如实回失败与原因', async () => {
    const player = fakePlayer();
    player.playFile = () => Promise.reject(new Error('ffmpeg 不可用，无法把 .mp3 转成 WAV'));
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [{ title: '七里香', kind: 'cover', ext: '.mp3' }]);
    const out = await call(world, { song: '七里香', kind: 'cover' });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('ffmpeg 不可用');
  });

  it('只有相近版本时先问，不直接播；确认完整标题后才播', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [{ title: '雨爱 司凤版', kind: 'clean' }]);

    const ask = await call(world, { song: '雨爱' });
    expect(ask.failed).toBeUndefined();
    expect(ask.text).toContain("isn't an exact title");
    expect(ask.text).toContain('雨爱 司凤版');
    expect(ask.text).toContain('source "bilibili"');
    expect(player.files).toHaveLength(0);

    const yes = await call(world, { song: '雨爱 司凤版' });
    expect(yes.failed).toBeUndefined();
    expect(yes.text).toContain('Playing');
    expect(player.files[0]).toContain('清唱cover');
  });

  it('候选选定后才拉起引擎；启动失败直接回原因', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const { world, invoke, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => [{ bvid: 'BV0000000001', title: '起风了 官方MV', author: 'UP', durationSec: 200, play: 1_000_000 }],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    });
    installUvr(dataDir);
    // 第一次调用只搜候选，不碰引擎。
    const list = await call(world, { song: '起风了' });
    expect(list.failed).toBeUndefined();
    expect(list.text).toContain('BV0000000001');
    expect(fetched).toBe(0);
    // 选定候选后才拉起引擎；失败时把原因直接回给模型。
    const out = await call(world, { song: '起风了', bvid: 'BV0000000001' });
    expect(out.failed).toBe(true);
    expect(out.text).toContain("couldn't start the RVC engine");
    expect(out.text).toContain('Python 解释器不存在');
    expect(fetched).toBe(0);
    expect(((await invoke('state')) as { phase: string }).phase).toBe('error');
  });

  it('手动停引擎后，选定候选也不会偷偷拉起', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const { world, invoke, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => [{ bvid: 'BV0000000001', title: '起风了 官方MV', author: 'UP', durationSec: 200, play: 1_000_000 }],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    });
    installUvr(dataDir);
    await invoke('stop');
    const list = await call(world, { song: '起风了' });
    expect(list.failed).toBeUndefined();
    expect(list.text).toContain('BV0000000001');
    const out = await call(world, { song: '起风了', bvid: 'BV0000000001' });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('stopped manually');
    expect(fetched).toBe(0);
    expect(((await invoke('state')) as { phase: string }).phase).toBe('stopped');
  });

  it('用户拒绝相近版本后，source=bilibili 跳过库里那一版', async () => {
    const player = fakePlayer();
    const queries: string[] = [];
    const { world, dataDir } = await makeWorld({}, () => player, {
      search: async (keyword) => { queries.push(keyword); return []; },
      fetch: async () => { throw new Error('不该下载'); },
    });
    installUvr(dataDir);
    seedLibrary(dataDir, [{ title: '雨爱 司凤版', kind: 'clean' }]);

    const out = await call(world, { song: '雨爱', source: 'bilibili' });
    expect(queries).toEqual(['雨爱']);
    expect(out.text).toContain("couldn't find anything");
    expect(player.files).toHaveLength(0);
  });
});

describe('rvc_find / rvc_status / rvc_stop', () => {
  const call = async (world: RvcWorld, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === name);
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  it('rvc_find 空关键词列出全部，关键词只回匹配，可按类型过滤', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [
      { title: '起风了', kind: 'clean' },
      { title: '起风了 现场版', kind: 'cover' },
      { title: '晴天', kind: 'clean' },
    ]);
    const all = await call(world, 'rvc_find');
    expect(all.failed).toBeUndefined();
    expect(all.text).toContain("I've got 3 saved songs:");
    expect(all.text).toContain('起风了 现场版');

    const hit = await call(world, 'rvc_find', { query: '起风' });
    expect(hit.text).toContain('Here\'s what matches "起风" (2):');
    expect(hit.text).not.toContain('晴天');

    const cover = await call(world, 'rvc_find', { query: '起风', kind: 'cover' });
    expect(cover.text).toContain('(1)');
    expect(cover.text).toContain('起风了 现场版');

    const none = await call(world, 'rvc_find', { query: '不存在的歌' });
    expect(none.failed).toBeUndefined();
    expect(none.text).toContain("don't have anything saved that matches");
  });

  it('rvc_status 播放中显示歌名，rvc_stop 能停并清空状态', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    seedLibrary(dataDir, [{ title: '晴天', kind: 'clean' }]);
    const play = await call(world, 'rvc_sing', { song: '晴天' });
    expect(play.text).toContain('Playing');

    expect(world.envPromptVars()!['rvc.playback']).toContain('currently playing "晴天"');
    const status = await call(world, 'rvc_status');
    expect(status.text).toContain('playing "晴天"');
    expect(status.text).toContain('of 0:13');

    const cuts = player.cuts;
    const stop = await call(world, 'rvc_stop');
    expect(stop.text).toBe('Stopped "晴天".');
    expect(player.cuts).toBe(cuts + 1);
    expect(world.envPromptVars()!['rvc.playback']).toBe('nothing is playing');
    expect((await call(world, 'rvc_status')).text).toContain('Nothing is playing');
  });

  it('rvc_sing forQq=true 命中翻唱库时回执附带 QQ 语音条 WAV 附件', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player);
    const src = join(dataDir, 'seed.wav');
    writeFileSync(src, pcm16Wav(1));
    saveToLibrary({ root: join(dataDir, 'library'), kind: 'cover', title: '晴天', sourcePath: src });
    const play = await call(world, 'rvc_sing', { song: '晴天', kind: 'cover', forQq: true });
    expect(play.text).toContain('Playing "晴天"');
    expect(play.blobs?.length).toBe(1);
    const blob = play.blobs![0] as { bytes: Uint8Array; mime: string; name?: string; fallbackText: string };
    expect(blob.mime).toBe('audio/wav');
    expect(blob.name).toMatch(/\.wav$/);
    expect(blob.fallbackText).toContain('qq_send');
    expect(isVoiceBarWav(Buffer.from(blob.bytes))).toBe(true);

    const local = await call(world, 'rvc_sing', { song: '晴天', kind: 'cover' });
    expect(local.blobs).toBeUndefined();
  });

  it('自然播完后播放状态回到 nothing，并推一条完成事件给宿主', async () => {
    const player = fakePlayer();
    const events: Array<{ text: string; type: string }> = [];
    const { world, dataDir } = await makeWorld({}, () => player, undefined, {
      pushEvent: (async (e: { text: string; type: string }) => {
        events.push(e);
        return e;
      }) as unknown as WorldHost['pushEvent'],
    });
    seedLibrary(dataDir, [{ title: '晴天', kind: 'clean' }]);
    await call(world, 'rvc_sing', { song: '晴天' });
    expect(world.envPromptVars()!['rvc.playback']).toContain('currently playing');
    player.end();
    expect(world.envPromptVars()!['rvc.playback']).toBe('nothing is playing');
    expect(events.map((e) => e.text)).toContain('[RVC] Playback finished: "晴天".');
  });

  it('没在播时 rvc_stop 如实说没有可停的', async () => {
    const { world } = await makeWorld();
    const out = await call(world, 'rvc_stop');
    expect(out.text).toBe('Nothing was playing.');
  });
});

describe('rvc_start / rvc_volume', () => {
  const call = async (world: RvcWorld, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === name);
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  it('rvc_volume 支持绝对值、相对值，并立即写进播放器', async () => {
    const player = fakePlayer();
    const { world, invoke } = await makeWorld({}, () => player);
    const absolute = await call(world, 'rvc_volume', { level: 60 });
    expect(absolute.text).toContain('60%');
    expect(player.volume).toBe(60);
    expect(world.envPromptVars()!['rvc.volume']).toBe('60%');

    const relative = await call(world, 'rvc_volume', { delta: 15 });
    expect(relative.text).toContain('75%');
    expect(player.volume).toBe(75);
    const read = await call(world, 'rvc_volume');
    expect(read.text).toContain('75%');

    const state = (await invoke('state')) as { volume: number };
    expect(state.volume).toBe(75);
  });

  it('rvc_start 在引擎起不来时如实回原因，并清掉手动停止的印记', async () => {
    const { world, invoke } = await makeWorld({ autoStart: false });
    await invoke('stop');
    const out = await call(world, 'rvc_start');
    expect(out.failed).toBe(true);
    expect(out.text).toContain("didn't start");
    expect(out.text).not.toContain('stopped manually');
  });
});

describe('B 站一键翻唱', () => {
  const biliHit = (bvid: string, title: string): SearchHit => ({
    bvid, title, author: 'UP主', durationSec: 200, play: 1000,
  });

  it('biliSearch 低置信时回候选，不下载', async () => {
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [biliHit('BV0000000001', '起风了 官方现场版'), biliHit('BV0000000002', '起风了 官方MV')],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    };
    const { invoke, dataDir } = await makeWorld({}, undefined, bili);
    installUvr(dataDir);
    const pick = (await invoke('biliSearch', ['起风了'])) as BiliPick;
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('ambiguous');
    expect(pick.candidates.map((item) => item.bvid)).toEqual(['BV0000000001', 'BV0000000002']);
    expect(fetched).toBe(0);
  });

  it('biliSearch 直接识别 BV 号与链接，不走搜索', async () => {
    let searched = 0;
    const bili: BiliClient = {
      search: async () => { searched += 1; return []; },
      fetch: async () => { throw new Error('不该下载'); },
    };
    const { invoke, dataDir } = await makeWorld({}, undefined, bili);
    installUvr(dataDir);
    const byId = (await invoke('biliSearch', ['BV1d4411N7zD'])) as BiliPick;
    expect(byId.confident).toBe(true);
    expect(byId.candidates.map((item) => item.bvid)).toEqual(['BV1d4411N7zD']);
    expect(byId.diag?.tier).toBe(0);
    const byLink = (await invoke('biliSearch', ['https://www.bilibili.com/video/BV1DJ4m1n75P?p=1'])) as BiliPick;
    expect(byLink.candidates[0]?.bvid).toBe('BV1DJ4m1n75P');
    expect(searched).toBe(0);
  });

  it('桌宠点歌库未命中 + 低置信：回候选，不下载也不播放', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [biliHit('BV0000000001', '起风了 官方现场版'), biliHit('BV0000000002', '起风了 官方MV')],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    };
    const { world, dataDir } = await makeWorld({}, () => player, bili);
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.text).toContain('Bilibili results');
    expect(out.text).toContain('起风了 官方现场版');
    expect(out.text).toContain('Script hint: ambiguous');
    expect(fetched).toBe(0);
    expect(player.files).toHaveLength(0);
  });

  it('桌宠点歌库未命中 + 高置信：也先回排序候选，由模型选定后再生成', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [biliHit('BV0000000001', '起风了 原版')],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    };
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, bili);
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('Bilibili results');
    expect(out.text).toContain('BV0000000001');
    expect(out.text).toContain('bvid');
    expect(fetched).toBe(0);
    expect(player.files).toHaveLength(0);
  });

  it('只有教程 / 切片类候选时，不把它们交给自动开始', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [
        { bvid: 'BV0000000001', title: '起风了 伴奏', author: 'UP', durationSec: 200, play: 1000 },
        { bvid: 'BV0000000002', title: '起风了 官方MV', author: 'UP', durationSec: 30, play: 1000 },
      ],
      fetch: async () => { fetched += 1; throw new Error('不该下载'); },
    };
    const { world, dataDir } = await makeWorld({}, () => player, bili);
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.text).toContain('is a partial clip, tutorial');
    expect(out.text).toContain('do not auto-start');
    expect(out.text).toContain('clickbait or low quality');
    expect(out.text).toContain('under a minute');
    const bypass = await tool.handler({ song: '起风了', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(bypass.text).toContain("isn't safe to auto-start");
    expect(fetched).toBe(0);
    expect(player.files).toHaveLength(0);
  });

  it('桌宠点歌设为只在翻唱库时，库里没有就直说，不搜索也不现做', async () => {
    const player = fakePlayer();
    let searches = 0;
    const { world, dataDir } = await makeWorld({ libraryOnly: true }, () => player, {
      search: async () => { searches += 1; return []; },
      fetch: async () => { throw new Error('不该下载'); },
    });
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('library only');
    // 显式指定 BV 号也遵守这个开关。
    const forced = await tool.handler({ song: '起风了', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(forced.text).toContain('library only');
    expect(searches).toBe(0);
    expect(player.files).toHaveLength(0);
  });

  it('只在翻唱库时，库里已有的歌照常播放', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({ libraryOnly: true }, () => player, {
      search: async () => { throw new Error('不该搜索'); },
      fetch: async () => { throw new Error('不该下载'); },
    });
    seedLibrary(dataDir, [{ title: '起风了', kind: 'clean' }]);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('Playing');
    expect(player.files[0]).toContain('清唱cover');
  });

  it('桌宠点歌库未命中 + 分离模型未装：明确说明先安装', async () => {
    const player = fakePlayer();
    const { world } = await makeWorld({}, () => player, {
      search: async () => [biliHit('BV0000000001', '起风了 官方MV')],
      fetch: async () => { throw new Error('不该下载'); },
    });
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.failed).toBe(true);
    expect(out.text).toContain('separation model');
    expect(player.files).toHaveLength(0);
  });

  it('低置信时也不把候选当歌单播；库里已有的歌仍直接播', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({}, () => player, {
      search: async () => { throw new Error('不该搜索'); },
      fetch: async () => { throw new Error('不该下载'); },
    });
    seedLibrary(dataDir, [{ title: '起风了', kind: 'clean' }]);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '《起风了》' }, {} as never) as ToolOutcome;
    expect(out.text).toContain('Playing');
    expect(player.files[0]).toContain('清唱cover');
  });

  it('默认类型读配置：设为翻唱时不传 kind 也唱翻唱版', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({ singKind: 'cover' }, () => player);
    seedLibrary(dataDir, [
      { title: '起风了', kind: 'clean' },
      { title: '起风了', kind: 'cover' },
    ]);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('cover, with backing track');
    expect(player.files[0]).toContain('翻唱cover');
  });

  it('bvid 指定候选后直接使用，不再重新搜索', async () => {
    const player = fakePlayer();
    let searches = 0;
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => { searches += 1; return []; },
      fetch: async () => { throw new Error('不该下载'); },
    });
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '晴天', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(out.failed).toBe(true);
    expect(out.text).toContain("couldn't start the RVC engine");
    expect(searches).toBe(0);
    expect(player.files).toHaveLength(0);
  });
});

describe('试听 B 站原声（preview）', () => {
  it('试听只下载并播放原声，不需要分离模型和引擎，播完清理临时文件', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [],
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '林志炫 -《知否知否》', author: 'UP', durationSec: 244, bytes: 64 };
      },
    };
    // 没有 installUvr、autoStart=false：试听不该被分离模型或引擎拦住。
    const { world } = await makeWorld({ autoStart: false }, () => player, bili);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '知否知否', bvid: 'BV1VL4y1n7cY', preview: true }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('preview');
    expect(out.text).toContain('not a cover');
    expect(fetched).toBe(1);
    expect(player.files).toHaveLength(1);
    const played = player.files[0]!;
    expect(existsSync(played)).toBe(true);
    player.end();
    expect(existsSync(played)).toBe(false);
    const statusTool = world.tools().find((item) => item.name === 'rvc_status')!;
    const status = await statusTool.handler({}, {} as never) as ToolOutcome;
    expect(status.text).toContain('Nothing is playing');
  });

  it('试听允许 partial 候选，正常点歌仍被硬风险拦住', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [{ bvid: 'BV0000000001', title: 'Always Remember Us This Way', author: 'UP', durationSec: 200, play: 1000 }],
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: 'Always Remember Us This Way', author: 'UP', durationSec: 200, bytes: 64 };
      },
    };
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, bili);
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const search = await tool.handler({ song: 'Remember', preview: true }, {} as never) as ToolOutcome;
    expect(search.text).toContain('preview listen');
    expect(search.text).toContain('BV0000000001');
    expect(fetched).toBe(0);
    // 不做试听时，partial 候选借 bvid 仍然被拦。
    const blocked = await tool.handler({ song: 'Remember', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(blocked.text).toContain("isn't safe to auto-start");
    expect(fetched).toBe(0);
    // 试听模式下可以下载并播放这条拿不准的候选。
    const out = await tool.handler({ song: 'Remember', bvid: 'BV0000000001', preview: true }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(fetched).toBe(1);
    expect(player.files).toHaveLength(1);
  });

  it('试听多 P 合集先回分 P 列表并提示带上 preview=true，选定分 P 只下一 P', async () => {
    const player = fakePlayer();
    let fetchedCid: number | undefined;
    const bili: BiliClient = {
      search: async () => [],
      view: async () => ({
        title: '时光音乐会合集',
        durationSec: 7200,
        pages: [
          { cid: 11, page: 1, part: '知否知否', durationSec: 244 },
          { cid: 22, page: 2, part: '另一首', durationSec: 250 },
        ],
      }),
      fetch: async (_bvid, dest, _max, opts) => {
        fetchedCid = opts?.cid;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '知否知否', author: 'UP', durationSec: 244, bytes: 64 };
      },
    };
    const { world } = await makeWorld({ autoStart: false }, () => player, bili);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const list = await tool.handler({ song: '知否知否', bvid: 'BV1VL4y1n7cY', preview: true }, {} as never) as ToolOutcome;
    expect(list.text).toContain('a collection with 2 parts');
    expect(list.text).toContain('preview=true');
    expect(player.files).toHaveLength(0);
    const out = await tool.handler({ song: '知否知否', bvid: 'BV1VL4y1n7cY', p: 1, preview: true }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(fetchedCid).toBe(11);
    expect(player.files).toHaveLength(1);
  });

  it('硬性拦截会说明原因（含中文口语），用户二次确认 confirm=true 后仍可翻唱', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [{ bvid: 'BV0000000001', title: '起风了 伴奏', author: 'UP', durationSec: 200, play: 1000 }],
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了', author: 'UP', durationSec: 200, bytes: 64 };
      },
    };
    const { world, dataDir } = await makeWorld(
      { autoStart: false, saveToLibrary: false, keepStems: false },
      () => player,
      bili,
    );
    installUvr(dataDir);
    (world as unknown as { engine: unknown }).engine = {
      ready: () => true,
      state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
      cover: async (req: { output: string }) => {
        writeFileSync(req.output, pcm16Wav(1));
        return { ms: 1, durationSec: 1, sampleRate: 44100 };
      },
      stop: async () => undefined,
    };
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const search = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    expect(search.text).toContain('do not auto-start');
    expect(search.text).toContain('标题看着像伴奏');
    expect(search.text).toContain('confirm=true');
    const blocked = await tool.handler({ song: '起风了', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(blocked.text).toContain("isn't safe to auto-start");
    expect(blocked.text).toContain('标题看着像伴奏');
    expect(fetched).toBe(0);
    const confirmed = await tool.handler({ song: '起风了', bvid: 'BV0000000001', confirm: true }, {} as never) as ToolOutcome;
    expect(confirmed.failed).toBeUndefined();
    expect(confirmed.text).toContain("I haven't sung");
    expect(fetched).toBe(1);
    await waitFor(() => player.files.length > 0, 2_000);
  });

  it('其他硬性拦截（不到一分钟等）也能试听，不被拦截挡住', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [{ bvid: 'BV0000000001', title: '起风了 官方MV', author: 'UP', durationSec: 30, play: 1000 }],
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了', author: 'UP', durationSec: 30, bytes: 64 };
      },
    };
    const { world } = await makeWorld({ autoStart: false }, () => player, bili);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const search = await tool.handler({ song: '起风了', preview: true }, {} as never) as ToolOutcome;
    expect(search.text).toContain('BV0000000001');
    expect(search.text).toContain('视频不到一分钟');
    const out = await tool.handler({ song: '起风了', bvid: 'BV0000000001', preview: true }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(fetched).toBe(1);
    expect(player.files).toHaveLength(1);
  });

  it('试听搜索保留超长单 P 候选，可先听再决定', async () => {
    const player = fakePlayer();
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [{ bvid: 'BV0000000001', title: '起风了 完整版', author: 'UP', durationSec: 7200, play: 1000 }],
      view: async () => ({
        title: '起风了 完整版',
        durationSec: 7200,
        pages: [{ cid: 33, page: 1, part: '起风了 完整版', durationSec: 7200 }],
      }),
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(64));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了', author: 'UP', durationSec: 7200, bytes: 64 };
      },
    };
    const { world } = await makeWorld({ autoStart: false }, () => player, bili);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const search = await tool.handler({ song: '起风了', preview: true }, {} as never) as ToolOutcome;
    expect(search.text).toContain('BV0000000001');
    expect(search.text).toContain('视频超过 15 分钟');
    const out = await tool.handler({ song: '起风了', bvid: 'BV0000000001', preview: true }, {} as never) as ToolOutcome;
    expect(out.failed).toBeUndefined();
    expect(fetched).toBe(1);
    expect(player.files).toHaveLength(1);
  });

  it('面板 biliPreview 下载候选回 $file 句柄，换一首时清掉旧临时文件', async () => {
    let fetched = 0;
    const bili: BiliClient = {
      search: async () => [],
      fetch: async (_bvid, dest) => {
        fetched += 1;
        writeFileSync(dest, Buffer.alloc(128, fetched));
        return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了', author: 'UP', durationSec: 200, bytes: 128 };
      },
    };
    const { invoke } = await makeWorld({ autoStart: false }, undefined, bili);
    const first = (await invoke('biliPreview', [{ bvid: 'BV0000000001', title: '起风了', cid: 11 }])) as {
      $file: { mime: string; path: string; bytes: number; sha256: string };
    };
    expect(first.$file.mime).toBe('audio/mp4');
    expect(first.$file.bytes).toBe(128);
    expect(first.$file.sha256).toHaveLength(64);
    expect(existsSync(first.$file.path)).toBe(true);
    const second = (await invoke('biliPreview', [{ bvid: 'BV0000000002', title: '晴天' }])) as {
      $file: { path: string };
    };
    expect(fetched).toBe(2);
    expect(existsSync(first.$file.path)).toBe(false);
    expect(existsSync(second.$file.path)).toBe(true);
  });
});

describe('B 站多 P 与单 P 超长', () => {
  const multiHit = (bvid: string, title: string, durationSec: number): SearchHit => ({
    bvid, title, author: 'UP主', durationSec, play: 1000,
  });

  const multiBili = (fetched: { count: number; cid?: number }): BiliClient => ({
    search: async () => [
      multiHit('BV0000000001', '起风了 完整版', 7200),
      multiHit('BV0000000002', '起风了 合集', 7200),
    ],
    view: async (bvid) => (bvid === 'BV0000000002'
      ? {
        title: '起风了 合集',
        durationSec: 7200,
        pages: [
          { cid: 11, page: 1, part: '起风了 第一版', durationSec: 240 },
          { cid: 22, page: 2, part: '起风了 第二版（超长）', durationSec: 1000 },
        ],
      }
      : { title: '起风了 完整版', durationSec: 7200, pages: [{ cid: 33, page: 1, part: '起风了 完整版', durationSec: 7200 }] }),
    fetch: async (_bvid, dest, _max, opts) => {
      fetched.count += 1;
      fetched.cid = opts?.cid;
      writeFileSync(dest, Buffer.alloc(64));
      return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了 第一版', author: 'UP', durationSec: 240, bytes: 64 };
    },
  });

  it('单 P 超长作为硬拦截候选列出（不下载、可确认后直接翻唱），多 P 保留为候选', async () => {
    const player = fakePlayer();
    const fetched = { count: 0 as number, cid: undefined as number | undefined };
    const { world, dataDir } = await makeWorld({}, () => player, multiBili(fetched));
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    const out = await tool.handler({ song: '起风了' }, {} as never) as ToolOutcome;
    // 超长单 P 不静默消失：带「太长啦」原因列出，需用户确认（confirm=true）或先试听，模型不得自行确认。
    expect(out.text).toContain('BV0000000001');
    expect(out.text).toContain('视频超过 15 分钟');
    expect(out.text).toContain('confirm=true');
    expect(out.text).not.toContain('I left out');
    expect(out.text).toContain('BV0000000002');
    expect(out.text).toContain('multi-part collection with 2 parts');
    expect(fetched.count).toBe(0);
    expect(player.files).toHaveLength(0);
    // 没确认前带 bvid 重试仍被拦；确认后直接下载，不要求先试听。
    const blocked = await tool.handler({ song: '起风了', bvid: 'BV0000000001' }, {} as never) as ToolOutcome;
    expect(blocked.text).toContain("isn't safe to auto-start");
    expect(blocked.text).toContain('do NOT need to listen first');
    expect(fetched.count).toBe(0);
  });

  it('选定多 P 合集不带 p 时先返回分 P 列表（最多 20 条）', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, multiBili({ count: 0 }));
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    // 先搜一次，把多 P 候选记进 lastBiliCandidates。
    await tool.handler({ song: '起风了' }, {} as never);
    const out = await tool.handler({ song: '起风了', bvid: 'BV0000000002' }, {} as never) as ToolOutcome;
    expect(out.text).toContain('a collection with 2 parts');
    expect(out.text).toContain('1. "起风了 第一版"');
    expect(out.text).toContain('2. "起风了 第二版（超长）"');
    expect(out.text).toContain('cid 22');
    expect(out.text).toContain('是一个合集');
    expect(player.files).toHaveLength(0);
  });

  it('选中的分 P 自己超长时直接拦下，不下载', async () => {
    const player = fakePlayer();
    const fetched = { count: 0 as number, cid: undefined as number | undefined };
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, multiBili(fetched));
    installUvr(dataDir);
    const tool = world.tools().find((item) => item.name === 'rvc_sing')!;
    await tool.handler({ song: '起风了' }, {} as never);
    const out = await tool.handler({ song: '起风了', bvid: 'BV0000000002', p: 2 }, {} as never) as ToolOutcome;
    expect(out.text).toContain('超过 15 分钟上限');
    expect(out.text).toContain('所以没有开始');
    expect(fetched.count).toBe(0);
    expect(player.files).toHaveLength(0);
  });

  it('面板 biliSearch 同步跳过单 P 超长并回条数，多 P 带分 P', async () => {
    const bili: BiliClient = {
      search: async () => [
        multiHit('BV0000000001', '晴天 完整版', 7200),
        multiHit('BV0000000002', '晴天 合集', 7200),
      ],
      view: async (bvid) => (bvid === 'BV0000000002'
        ? {
          title: '晴天 合集',
          durationSec: 7200,
          pages: [
            { cid: 11, page: 1, part: '晴天 第一版', durationSec: 240 },
            { cid: 22, page: 2, part: '晴天 第二版', durationSec: 250 },
          ],
        }
        : { title: '晴天 完整版', durationSec: 7200, pages: [{ cid: 33, page: 1, part: '晴天 完整版', durationSec: 7200 }] }),
      fetch: async () => { throw new Error('不该下载'); },
    };
    const { invoke, dataDir } = await makeWorld({}, undefined, bili);
    installUvr(dataDir);
    const pick = (await invoke('biliSearch', ['晴天'])) as BiliPick;
    expect(pick.skippedOverlong).toBe(1);
    expect(pick.candidates.map((item) => item.bvid)).not.toContain('BV0000000001');
    const multi = pick.candidates.find((item) => item.bvid === 'BV0000000002')!;
    expect(multi.partCount).toBe(2);
    expect(multi.pages?.map((page) => page.part)).toEqual(['晴天 第一版', '晴天 第二版']);
  });
});

describe('自动生成失败上报', () => {
  const call = async (world: RvcWorld, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === name);
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  const fakeEngine = (cover: (req: { output: string }) => Promise<unknown>) => ({
    ready: () => true,
    state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
    cover,
    stop: async () => undefined,
  });

  const withAudio = (): BiliClient => ({
    search: async () => [],
    fetch: async (_bvid, dest) => {
      writeFileSync(dest, Buffer.alloc(64));
      return { url: 'https://example.invalid/a', mime: 'audio/mp4', title: '起风了', author: 'UP', durationSec: 200, bytes: 64 };
    },
  });

  const eventHost = (events: Array<{ text: string }>): Partial<WorldHost> => ({
    pushEvent: (async (event: { text: string }) => {
      events.push(event);
      return event;
    }) as unknown as WorldHost['pushEvent'],
  });

  it('分离 / 变声 / 混音失败各上报对应阶段，rvc_status 不再只说 nothing', async () => {
    const stages = [
      ['separate', 'vocal separation'],
      ['convert', 'voice conversion'],
      ['mix', 'mixdown'],
    ] as const;
    for (const [stage, label] of stages) {
      const player = fakePlayer();
      const events: Array<{ text: string }> = [];
      const { world, dataDir } = await makeWorld(
        { autoStart: false, saveToLibrary: false, keepStems: false },
        () => player,
        withAudio(),
        eventHost(events),
      );
      installUvr(dataDir);
      (world as unknown as { engine: ReturnType<typeof fakeEngine> }).engine = fakeEngine(async () => {
        throw new RvcError('infer', `${label} blew up`, stage);
      });
      const out = await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001' });
      expect(out.failed).toBeUndefined();
      await waitFor(() => events.some((event) => event.text.includes(`failed at ${label}`)));
      const status = await call(world, 'rvc_status');
      expect(status.text).toContain(`failed at ${label}`);
      expect(status.text).toContain('then try again');
      expect(events.map((event) => event.text).join('\n')).toContain(`failed at ${label}`);
      expect(world.envPromptVars()!['rvc.playback']).toContain(`failed at ${label}`);
    }
  });

  it('下载失败上报 download 阶段', async () => {
    const player = fakePlayer();
    const events: Array<{ text: string }> = [];
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => [],
      fetch: async () => { throw new Error('HTTP 412'); },
    }, eventHost(events));
    installUvr(dataDir);
    (world as unknown as { engine: ReturnType<typeof fakeEngine> }).engine = fakeEngine(async () => {
      throw new Error('不应走到变声');
    });
    const out = await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001' });
    expect(out.failed).toBe(true);
    const status = await call(world, 'rvc_status');
    expect(status.text).toContain('failed at download/search');
    expect(status.text).toContain('HTTP 412');
    expect(events.map((event) => event.text).join('\n')).toContain('failed at download/search');
  });

  it('成品播放失败上报 playback 阶段', async () => {
    const player = fakePlayer();
    let tries = 0;
    player.playFile = () => {
      tries += 1;
      return Promise.reject(new Error('ffplay 打不开输出设备'));
    };
    const events: Array<{ text: string }> = [];
    const { world, dataDir } = await makeWorld(
      { autoStart: false, saveToLibrary: false, keepStems: false },
      () => player,
      withAudio(),
      eventHost(events),
    );
    installUvr(dataDir);
    (world as unknown as { engine: ReturnType<typeof fakeEngine> }).engine = fakeEngine(async (req) => {
      writeFileSync(req.output, pcm16Wav(1));
      return { ms: 1, durationSec: 1, sampleRate: 44100 };
    });
    await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001' });
    await waitFor(() => events.some((event) => event.text.includes('failed at playback')));
    const status = await call(world, 'rvc_status');
    expect(status.text).toContain('failed at playback');
    expect(status.text).toContain('ffplay 打不开输出设备');
    expect(tries).toBe(1);
  });

  it('成功播放或用户主动停止后清掉失败记录', async () => {
    const player = fakePlayer();
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => [],
      fetch: async () => { throw new Error('HTTP 412'); },
    });
    installUvr(dataDir);
    (world as unknown as { engine: ReturnType<typeof fakeEngine> }).engine = fakeEngine(async () => {
      throw new Error('不应走到变声');
    });
    await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001' });
    expect((await call(world, 'rvc_status')).text).toContain('failed at download/search');

    seedLibrary(dataDir, [{ title: '晴天', kind: 'clean' }]);
    const play = await call(world, 'rvc_sing', { song: '晴天' });
    expect(play.text).toContain('Playing');
    expect((await call(world, 'rvc_status')).text).not.toContain('failed at');
    expect(world.envPromptVars()!['rvc.playback']).not.toContain('failed at');

    await call(world, 'rvc_stop');
    expect((await call(world, 'rvc_status')).text).not.toContain('failed at');
  });

  it('rvc_sing forQq=true 后台翻唱开始时播放事件附带语音条附件', async () => {
    const player = fakePlayer();
    const events: Array<{ text: string; blobs?: unknown[] }> = [];
    const { world, dataDir } = await makeWorld(
      { autoStart: false, saveToLibrary: false, keepStems: false },
      () => player,
      withAudio(),
      eventHost(events),
    );
    installUvr(dataDir);
    (world as unknown as { engine: ReturnType<typeof fakeEngine> }).engine = fakeEngine(async (req) => {
      writeFileSync(req.output, pcm16Wav(1));
      return { ms: 1, durationSec: 1, sampleRate: 44100 };
    });
    const out = await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001', forQq: true });
    expect(out.failed).toBeUndefined();
    await waitFor(() => events.some((event) => event.text.includes('Started playing') && (event.blobs?.length ?? 0) > 0));
    const started = events.find((event) => event.text.includes('Started playing'));
    expect(started?.blobs?.length).toBe(1);
    const blob = started!.blobs![0] as { bytes: Uint8Array; mime: string };
    expect(blob.mime).toBe('audio/wav');
    expect(isVoiceBarWav(Buffer.from(blob.bytes))).toBe(true);
  });

  it('引擎起不来时走现有代码路径也能上报，不需要动宿主', async () => {
    const player = fakePlayer();
    const events: Array<{ text: string }> = [];
    let fetched = 0;
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => player, {
      search: async () => [],
      fetch: async () => { fetched += 1; throw new Error('不应下载'); },
    }, eventHost(events));
    installUvr(dataDir);
    // 不注入假引擎：默认 python 路径不存在，ensureReadyForTool 会真实失败。
    const out = await call(world, 'rvc_sing', { song: '起风了', bvid: 'BV0000000001' });
    expect(out.failed).toBe(true);
    expect(fetched).toBe(0);
    const status = await call(world, 'rvc_status');
    expect(status.text).toContain('failed at voice conversion');
    expect(status.text).toContain('Python 解释器不存在');
    expect(events.map((event) => event.text).join('\n')).toContain('failed at voice conversion');
  });
});

/** 造一段 16-bit 单声道 PCM WAV（1 秒 1000 样本），用来验证试听切片。 */
function pcm16Wav(seconds: number, sampleRate = 1000): Buffer {
  const frames = Math.round(seconds * sampleRate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1) data.writeInt16LE(i & 0x7fff, i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('试听接口只回选区', () => {
  async function worldWithFakeMix(wav: Buffer) {
    const built = await makeWorld({ autoStart: false });
    const { id, dir } = seedSession(built.dataDir, { stems: true });
    // 试听上限按整首时长算；把会话时长拉长到 2 分钟才能测到 60 秒边界。
    const rec = readSession(built.dataDir, id)!;
    rec.source.durationSec = 120;
    writeSession(built.dataDir, id, rec);
    mkdirSync(join(dir, 'vocals'), { recursive: true });
    writeFileSync(join(dir, 'vocals', 'conv.wav'), Buffer.alloc(64));
    writeFileSync(join(dir, 'stems', 'inst.wav'), Buffer.alloc(64));
    const remix = async (args: { output: string }) => {
      writeFileSync(args.output, wav);
      return { peakScale: 1, ms: 1 };
    };
    (built.world as unknown as {
      engine: {
        ready: () => boolean;
        stop: () => Promise<void>;
        remix: typeof remix;
        vocalOnly: typeof remix;
      };
    }).engine = { ready: () => true, stop: async () => undefined, remix, vocalOnly: remix };
    return { ...built, id };
  }

  it('返回的 WAV 只有选区长度，且是二进制而不是 JSON', async () => {
    const { world, id } = await worldWithFakeMix(pcm16Wav(3));
    const out = await (world as unknown as {
      previewSession: (id: string, raw: Record<string, unknown>) => Promise<{ $binary: { mime: string; base64: string } }>;
    }).previewSession(id, { startSec: 0.5, endSec: 1.5, format: 'wav' });
    expect(out.$binary.mime).toBe('audio/wav');
    const audio = Buffer.from(out.$binary.base64, 'base64');
    expect(audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(parseWav(audio)?.durationSec).toBe(1);
  });

  it('超过 60 秒或空选区直接报错，避免把整首塞进 RPC', async () => {
    const { world, id } = await worldWithFakeMix(pcm16Wav(3));
    const preview = (raw: Record<string, unknown>) => (world as unknown as {
      previewSession: (id: string, raw: Record<string, unknown>) => Promise<unknown>;
    }).previewSession(id, raw);
    await expect(preview({ startSec: 0, endSec: 61, format: 'wav' })).rejects.toThrow(/最多 60 秒/);
    await expect(preview({ startSec: 1, endSec: 1.01, format: 'wav' })).rejects.toThrow(/选区太短/);
  });
});

describe('闲置回收配置', () => {
  it('默认输出格式：出厂 WAV，配置分组里有 wav / mp3 选项', () => {
    expect(RVC_DEFAULTS.outputFormat).toBe('wav');
    const group = configGroups('zh').find((g) => g.id.endsWith(':defaults'));
    const prop = group?.schema.properties?.['worlds.rvc.outputFormat'] as
      { type?: string; 'x-options'?: string } | undefined;
    expect(prop?.type).toBe('string');
    expect(prop?.['x-options']).toBe('rvc:format');
  });

  it('防削波方式：默认峰值限幅，配置分组里有 峰值限幅 / 整体缩放 两项', () => {
    expect(RVC_DEFAULTS.clipMode).toBe('limit');
    const group = configGroups('zh').find((g) => g.id.endsWith(':defaults'));
    const prop = group?.schema.properties?.['worlds.rvc.clipMode'] as
      { type?: string; 'x-options'?: string } | undefined;
    expect(prop?.type).toBe('string');
    expect(prop?.['x-options']).toBe('rvc:clip');
    expect(clipOptions('zh').map((o) => o.value)).toEqual(['limit', 'scale']);
    expect(clipOptions('en').map((o) => o.value)).toEqual(['limit', 'scale']);
    expect(resolveClipMode(undefined)).toBe('limit');
    expect(resolveClipMode('scale')).toBe('scale');
    expect(resolveClipMode('bogus', 'scale')).toBe('scale');
  });

  it('桌宠点歌只在翻唱库选取：默认关，配置分组里有开关', () => {
    expect(RVC_DEFAULTS.libraryOnly).toBe(false);
    const group = configGroups('zh').find((g) => g.id.endsWith(':defaults'));
    const prop = group?.schema.properties?.['worlds.rvc.libraryOnly'] as { type?: string } | undefined;
    expect(prop?.type).toBe('boolean');
  });

  it('默认 0 分钟：升级后引擎照旧常驻', () => {
    expect(RVC_DEFAULTS.idleMinutes).toBe(0);
  });

  it('服务分组里能改，最小 0（0 表示不回收），支持小数到秒', () => {
    const group = configGroups('zh').find((g) => g.id.endsWith(':service'));
    const prop = group?.schema.properties?.['worlds.rvc.idleMinutes'] as {
      type?: string; minimum?: number; multipleOf?: number;
    } | undefined;
    expect(prop?.type).toBe('number');
    expect(prop?.minimum).toBe(0);
    expect(prop?.multipleOf).toBeUndefined();
    expect(idleDelayMs(0.5)).toBe(30_000);
    expect(idleDelayMs(0.02)).toBe(1_200);
    expect(idleDelayMs(0)).toBe(0);
  });
});

describe('点歌与翻唱默认值配置', () => {
  it('默认值保持原有行为', () => {
    expect(RVC_DEFAULTS.singKind).toBe('clean');
    expect(RVC_DEFAULTS.panelKind).toBe('cover');
    expect(RVC_DEFAULTS.saveToLibrary).toBe(true);
    expect(RVC_DEFAULTS.keepSource).toBe(true);
    expect(RVC_DEFAULTS.mouthAnimation).toBe(true);
  });

  it('默认值分组里四项都可改', () => {
    const group = configGroups('zh').find((g) => g.id.endsWith(':defaults'));
    const props = group?.schema.properties ?? {};
    expect(props['worlds.rvc.singKind']).toMatchObject({ type: 'string', 'x-options': 'rvc:kind' });
    expect(props['worlds.rvc.panelKind']).toMatchObject({ type: 'string', 'x-options': 'rvc:kind' });
    expect(props['worlds.rvc.saveToLibrary']).toMatchObject({ type: 'boolean' });
    expect(props['worlds.rvc.keepSource']).toMatchObject({ type: 'boolean' });
    expect(props['worlds.rvc.mouthAnimation']).toMatchObject({ type: 'boolean' });
    const convert = configGroups('zh').find((g) => g.id === 'world:rvc');
    expect(convert?.schema.properties?.['worlds.rvc.voice']).toMatchObject({ 'x-options': 'rvc:voice' });
  });

  it('面板状态带回配置默认值', async () => {
    const { invoke } = await makeWorld({
      singKind: 'cover', panelKind: 'clean', outputFormat: 'mp3', clipMode: 'scale',
      saveToLibrary: false, keepSource: false,
      pitch: 2, indexRate: 0.42, protect: 0.2,
    });
    const state = await invoke('state') as {
      defaults: {
        singKind: string; panelKind: string; outputFormat: string; clipMode: string;
        saveToLibrary: boolean; keepSource: boolean;
        splitLead: boolean; dereverb: boolean; autoKey: boolean;
        breathGuard: boolean; highGuard: boolean; highRescue: boolean; f0OctaveFix: boolean;
        backGain: number; dereverbStrength: number;
        pitch: number; indexRate: number; protect: number;
      };
    };
    expect(state.defaults).toEqual({
      singKind: 'cover', panelKind: 'clean', outputFormat: 'mp3', clipMode: 'scale',
      saveToLibrary: false, keepSource: false,
      splitLead: false, dereverb: false, autoKey: false,
      pitchMode: 'manual', f0Method: 'rmvpe',
      breathGuard: true, highGuard: true, highRescue: false, f0OctaveFix: false,
      backGain: 0.4, dereverbStrength: 0.6, chunkMode: 'silence',
      pitch: 2, indexRate: 0.42, protect: 0.2,
    });
  });

  it('数据目录里上次成功用过的参数压过配置默认值', async () => {
    const { invoke, dataDir } = await makeWorld({ pitch: 2, indexRate: 0.42, protect: 0.2 });
    writeFileSync(join(dataDir, 'convert-defaults.json'), '{"pitch":-3,"indexRate":0.6,"protect":0.11}\n');
    const state = await invoke('state') as {
      defaults: { pitch: number; indexRate: number; protect: number };
    };
    expect(state.defaults).toMatchObject({ pitch: -3, indexRate: 0.6, protect: 0.11 });
  });

  it('坏掉的 convert-defaults.json 不影响状态，回落到配置默认值', async () => {
    const { invoke, dataDir } = await makeWorld({ pitch: 4, indexRate: 0.5, protect: 0.25 });
    writeFileSync(join(dataDir, 'convert-defaults.json'), '{"indexRate":"what"');
    const state = await invoke('state') as {
      defaults: { pitch: number; indexRate: number; protect: number };
    };
    expect(state.defaults).toMatchObject({ pitch: 4, indexRate: 0.5, protect: 0.25 });
  });

  it('四个高级参数开关拨动后立即落盘，并按新值渲染', async () => {
    const { invoke, dataDir } = await makeWorld();
    await invoke('coverToggles', [{
      breathGuard: false, highGuard: false, f0OctaveFix: true, highRescue: true,
    }]);
    expect(JSON.parse(readFileSync(join(dataDir, 'cover-toggles.json'), 'utf8'))).toEqual({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
      splitLead: false, dereverb: false, pitchMode: 'manual', keepSource: true, saveToLibrary: true,
    });
    const state = await invoke('state') as CoverToggleDefaults;
    expect(state.defaults).toMatchObject({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
    });
  });

  it('刷新后（新 World 读同一数据目录）按上次选择恢复四个开关', async () => {
    const { invoke, dataDir } = await makeWorld();
    await invoke('coverToggles', [{
      breathGuard: false, highGuard: false, f0OctaveFix: true, highRescue: true,
    }]);
    const reopened = await reopenWorld(dataDir);
    const state = await reopened.webUi('zh').invoke!('service', 'state', []) as CoverToggleDefaults;
    expect(state.defaults).toMatchObject({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
    });
  });

  it('首次没有存储时四个开关回落到配置当前值（升级兼容）', async () => {
    const { invoke } = await makeWorld({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
    });
    const state = await invoke('state') as CoverToggleDefaults;
    expect(state.defaults).toMatchObject({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
    });
  });

  it('坏掉或字段非法的 cover-toggles.json 不影响启动，回落到配置值', async () => {
    const { invoke, dataDir } = await makeWorld({
      breathGuard: false, highGuard: true, highRescue: true, f0OctaveFix: false,
    });
    writeFileSync(join(dataDir, 'cover-toggles.json'), '{"breathGuard":"no","highGuard":0}');
    const state = await invoke('state') as CoverToggleDefaults;
    expect(state.defaults).toMatchObject({
      breathGuard: false, highGuard: true, highRescue: true, f0OctaveFix: false,
    });
  });

  it('拆主唱/去混响/音高模式/保留原声/入库复选往返落盘，刷新后恢复', async () => {
    const { invoke, dataDir } = await makeWorld();
    await invoke('coverToggles', [{
      splitLead: true,
      dereverb: true,
      pitchMode: 'auto',
      keepSource: false,
      saveToLibrary: false,
    }]);
    expect(JSON.parse(readFileSync(join(dataDir, 'cover-toggles.json'), 'utf8'))).toMatchObject({
      splitLead: true, dereverb: true, pitchMode: 'auto', keepSource: false, saveToLibrary: false,
    });
    const reopened = await reopenWorld(dataDir);
    const state = await reopened.webUi('zh').invoke!('service', 'state', []) as {
      defaults: Record<string, unknown>;
    };
    expect(state.defaults).toMatchObject({
      splitLead: true, dereverb: true, pitchMode: 'auto', keepSource: false, saveToLibrary: false,
    });
  });

  it('旧版 cover-toggles.json 缺少新字段时按配置回落，不影响启动', async () => {
    const { invoke, dataDir } = await makeWorld({
      splitLead: true, dereverb: true, autoKey: true, keepSource: false, saveToLibrary: false,
    });
    // 0.5.16 的文件只有四个布尔开关。
    writeFileSync(join(dataDir, 'cover-toggles.json'), '{"breathGuard":false,"highGuard":false,"highRescue":true,"f0OctaveFix":true}\n');
    const state = await invoke('state') as { defaults: Record<string, unknown> };
    expect(state.defaults).toMatchObject({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
      splitLead: true, dereverb: true, pitchMode: 'auto', keepSource: false, saveToLibrary: false,
    });
  });

  it('音高模式与新增复选字段非法时逐项丢弃，各自回落配置', async () => {
    const { invoke, dataDir } = await makeWorld({
      splitLead: true, dereverb: false, autoKey: false, keepSource: true, saveToLibrary: false,
    });
    writeFileSync(join(dataDir, 'cover-toggles.json'), JSON.stringify({
      splitLead: 'yes', dereverb: true, pitchMode: 'sometimes', keepSource: 0, saveToLibrary: false,
    }));
    const state = await invoke('state') as { defaults: Record<string, unknown> };
    expect(state.defaults).toMatchObject({
      splitLead: true, dereverb: true, pitchMode: 'manual', keepSource: true, saveToLibrary: false,
    });
  });

  it('嘴型开关写进环境变量', async () => {
    const off = await makeWorld({ mouthAnimation: false });
    expect(off.world!.envPromptVars()!['rvc.mouth']).toContain('已关闭');
    const on = await makeWorld();
    expect(on.world!.envPromptVars()!['rvc.mouth']).toContain('已开启');
  });
});
describe('去混响', () => {
  it('默认关闭；强度与和声音量只在面板/请求级，不再有全局数字项', () => {
    expect(RVC_DEFAULTS.dereverb).toBe(false);
    expect('dereverbStrength' in RVC_DEFAULTS).toBe(false);
    expect('backGain' in RVC_DEFAULTS).toBe(false);
    const zh = configGroups('zh').find((g) => g.id === 'world:rvc')?.schema.properties ?? {};
    const zhAdvanced = configGroups('zh').find((g) => g.id === 'world:rvc:advanced')?.schema.properties ?? {};
    expect(zh['worlds.rvc.dereverb']).toBeUndefined();
    expect(zhAdvanced['worlds.rvc.dereverbStrength']).toBeUndefined();
    const en = configGroups('en').find((g) => g.id === 'world:rvc')?.schema.properties ?? {};
    const enAdvanced = configGroups('en').find((g) => g.id === 'world:rvc:advanced')?.schema.properties ?? {};
    expect(en['worlds.rvc.dereverb']).toBeUndefined();
    expect(enAdvanced['worlds.rvc.dereverbStrength']).toBeUndefined();
  });

  it('权重按 pin 的字节数与 sha256 注册，来源指向 ModelScope 镜像', () => {
    expect(DERVERB_FILES[0]).toMatchObject({
      path: 'dereverb_bs_roformer_anvuew_sdr_22.5050.ckpt',
      bytes: 204496717,
      sha256: 'b4dfa4c4aa251c0afc303e5d512d904a1c2255e51d8d0dbfbddb18d740563d42',
    });
    expect(DERVERB_FILES[1]).toMatchObject({
      path: 'dereverb_bs_roformer_anvuew_sdr_22.5050.yaml',
      bytes: 1626,
      sha256: '3e2e8ec6b33384b089e5a6d9c80e858d7f10cfa8febbfe28d808d963df56365d',
    });
    expect(DERVERB_FILES[0]!.sources[0]).toContain('pymss-project/pymss-models');
    expect(DERVERB_FILES[0]!.sources[0]).toContain('reverb_echo_control/dereverb');
  });

  it('状态里能看到下载任务与当前开关/强度，默认未下载、关闭', async () => {
    const { invoke } = await makeWorld();
    const state = (await invoke('state')) as State & {
      dereverb: { phase: string };
      dereverbEnabled: boolean;
      dereverbStrength: number;
    };
    expect(state.dereverb.phase).toBe('absent');
    expect(state.dereverbEnabled).toBe(false);
    expect(state.dereverbStrength).toBe(0.6);
  });
});

describe('和声/去混响请求级覆盖', () => {
  it('首次翻唱：请求带了用请求值，没带回落 worker 缺省 0.4 / 0.6，越界夹到 0..1', () => {
    expect(resolveCoverMix({})).toEqual({ backGain: 0.4, dereverbStrength: 0.6 });
    expect(resolveCoverMix({ backGain: 0.9, dereverbStrength: '0.1' })).toEqual({
      backGain: 0.9, dereverbStrength: 0.1,
    });
    expect(resolveCoverMix({ backGain: 2, dereverbStrength: -1 })).toEqual({
      backGain: 1, dereverbStrength: 0,
    });
    // NaN / 非数字字符串按没带处理，仍回落 0.4 / 0.6。
    expect(resolveCoverMix({ backGain: Number.NaN, dereverbStrength: 'oops' })).toEqual({
      backGain: 0.4, dereverbStrength: 0.6,
    });
  });

  it('重新混音：只覆盖请求里显式给了的项，其余沿用会话冻结值', () => {
    const session = { mix: { backGain: 0.3, dereverbStrength: 0.4 } } as RefineSession;
    expect(resolveRemixMix({}, session)).toEqual({});
    expect(resolveRemixMix({ backGain: 0.8 }, session)).toEqual({ backGain: 0.8 });
    expect(resolveRemixMix({ dereverbStrength: 0.9 }, session)).toEqual({ dereverbStrength: 0.9 });
    expect(resolveRemixMix({ backGain: 0.8, dereverbStrength: 0.9 }, session)).toEqual({
      backGain: 0.8, dereverbStrength: 0.9,
    });
    // 会话里没有旧值（老会话）时，非法值回落到默认 0.4 / 0.6。
    expect(resolveRemixMix({ backGain: 'x', dereverbStrength: 'y' }, { mix: {} } as RefineSession)).toEqual({
      backGain: 0.4, dereverbStrength: 0.6,
    });
  });
});

describe('静音门、高音保护与高级选项', () => {
  it('常用开关留在主分组，输出保护与高音修复各自成组', () => {
    expect(RVC_DEFAULTS.silenceGate).toBe(true);
    expect(RVC_DEFAULTS.breathGuard).toBe(true);
    expect(RVC_DEFAULTS.highGuard).toBe(true);
    expect(RVC_DEFAULTS.highRescue).toBe(false);
    const zh = configGroups('zh').find((g) => g.id === 'world:rvc')?.schema.properties ?? {};
    const zhAdvanced = configGroups('zh').find((g) => g.id === 'world:rvc:advanced')?.schema.properties ?? {};
    expect(zh['worlds.rvc.silenceGate']).toMatchObject({ type: 'boolean' });
    // 输出保护与高音修复搬到翻唱页：设置页不再有它们的 schema 分组。
    expect(zh['worlds.rvc.highGuard']).toBeUndefined();
    expect(zh['worlds.rvc.breathGuard']).toBeUndefined();
    expect(configGroups('zh').some((g) => g.id === 'world:rvc:protect')).toBe(false);
    expect(configGroups('zh').some((g) => g.id === 'world:rvc:pitchfix')).toBe(false);
    expect(zhAdvanced['worlds.rvc.f0Method']).toMatchObject({ type: 'string' });
    const en = configGroups('en').find((g) => g.id === 'world:rvc')?.schema.properties ?? {};
    expect(en['worlds.rvc.highGuard']).toBeUndefined();
    expect(configGroups('en').some((g) => g.id === 'world:rvc:protect')).toBe(false);
    expect(configGroups('en').some((g) => g.id === 'world:rvc:pitchfix')).toBe(false);
  });

  it('高级字段保留类型与默认值，旧配置仍可解析', () => {
    expect(RVC_DEFAULTS.highRescue).toBe(false);
    expect(RVC_DEFAULTS.breathGuard).toBe(true);
    expect(RVC_DEFAULTS.f0Method).toBe('rmvpe');
    // 已删除的 f0Inject / octaveAlign 不再出现在默认值与 schema 里；
    // schema 仍是开放对象，旧配置里残留的同名字段会被忽略、不影响解析。
    expect('f0Inject' in RVC_DEFAULTS).toBe(false);
    expect('octaveAlign' in RVC_DEFAULTS).toBe(false);
    for (const group of configGroups('zh')) {
      const schema = group.schema as { additionalProperties?: unknown; properties?: Record<string, unknown> };
      expect(schema.additionalProperties).toBeUndefined();
      expect(schema.properties?.['worlds.rvc.f0Inject']).toBeUndefined();
      expect(schema.properties?.['worlds.rvc.octaveAlign']).toBeUndefined();
    }
  });
});

describe('请求级开关', () => {
  it('请求带了的项原样下发，没带的项省略，交给 worker 的环境变量兜底', () => {
    expect(requestTogglePayload({ silenceGate: false, f0Method: 'sw2' })).toEqual({
      silenceGate: false,
      f0Method: 'sw2',
    });
    expect(requestTogglePayload({
      breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
    })).toEqual({ breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true });
    expect(requestTogglePayload({})).toEqual({});
  });

  it('七个开关：请求值覆盖配置默认，没带的项回落配置', () => {
    const config = {
      silenceGate: true, breathGuard: true, highGuard: true, highRescue: false,
      silenceChunk: true, f0OctaveFix: false, f0Method: 'rmvpe',
    };
    const merged = {
      ...config,
      ...parseRequestToggles({
        breathGuard: false, highGuard: false, highRescue: true, f0OctaveFix: true,
      }),
    };
    expect(merged).toEqual({
      silenceGate: true, breathGuard: false, highGuard: false, highRescue: true,
      silenceChunk: true, f0OctaveFix: true, f0Method: 'rmvpe',
    });
    // 请求没带这些键时完全等于配置值（旧接口与桌宠点歌的行为不变）。
    expect({ ...config, ...parseRequestToggles({}) }).toEqual(config);
    // 非布尔值不当作覆盖。
    expect(parseRequestToggles({ breathGuard: '0', highRescue: 1 })).toEqual({});
  });

  it('f0Method 只接受 rmvpe / sw2 / none，非法值与缺省都回落调用方的配置值', () => {
    expect(parseRequestToggles({ f0Method: 'sw2' })).toEqual({ f0Method: 'sw2' });
    expect(parseRequestToggles({ f0Method: 'rmvpe' })).toEqual({ f0Method: 'rmvpe' });
    // none = 沿用现有曲线、完全跳过检测；它不会回落到任何检测器默认值。
    expect(parseRequestToggles({ f0Method: 'none' })).toEqual({ f0Method: 'none' });
    expect(parseRequestToggles({ f0Method: 'pm' })).toEqual({});
    expect(parseRequestToggles({ f0Method: 2 })).toEqual({});
    expect(parseRequestToggles({})).toEqual({});
  });
});

describe('rvc_convert 桌宠单文件变声', () => {
  const call = async (world: RvcWorld, args: Record<string, unknown>): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === 'rvc_convert');
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  /** 音色只按文件名与字节数列出，不需要真的权重内容。 */
  const seedVoice = (dataDir: string, name: string): void => {
    const dir = join(dataDir, 'voices');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.pth`), Buffer.alloc(16));
  };

  const fakeConvertEngine = (opts: {
    ready?: boolean;
    phase?: string;
    detail?: string | null;
  } = {}) => {
    const seen: Array<Record<string, unknown>> = [];
    const engine = {
      ready: () => opts.ready !== false,
      state: () => ({ phase: opts.phase ?? 'ready', model: 'daifeiyu', detail: opts.detail ?? null }),
      convert: async (req: { output: string } & Record<string, unknown>) => {
        seen.push(req);
        writeFileSync(req.output, pcm16Wav(1));
        return { ms: 5, sampleRate: 44100, durationSec: 1 };
      },
      separate: async () => { throw new Error('没要求分离时不应调用'); },
      stop: async () => undefined,
      queue: () => 0,
    };
    return { engine, seen };
  };

  it('正常转换：复用 convert 链路，另存到 out 并回报实际参数', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false }, () => fakePlayer());
    seedVoice(dataDir, 'daifeiyu');
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(2));
    const { engine, seen } = fakeConvertEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, {
      file: input, voice: 'daifeiyu', pitch: 2, indexRate: 0.5, protect: 0.2, format: 'mp3',
    });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('Saved to:');
    expect(out.text).toContain('the daifeiyu voice');
    expect(out.text).toContain('I raised the pitch by 2 semitones.');
    expect(out.text).not.toContain('Index rate');
    expect(out.text).not.toContain('Protect:');
    expect(out.text).not.toContain('Format:');
    expect(out.text).toContain('「speech.wav」已经换成「daifeiyu」的音色');
    const saved = /Saved to: (.+)/.exec(out.text)![1]!.trim();
    expect(saved.startsWith(join(dataDir, 'out'))).toBe(true);
    expect(saved.endsWith('.mp3')).toBe(true);
    expect(existsSync(saved)).toBe(true);
    expect(seen[0]).toMatchObject({
      voice: 'daifeiyu', pitch: 2, indexRate: 0.5, protect: 0.2, format: 'mp3',
    });
    expect(String(seen[0]!.input)).toContain(join(dataDir, 'tmp'));
  });

  it('文件不存在 / 不是音频时回可读错误与下一步', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    const missing = await call(world, { file: join(dataDir, 'nope.wav') });
    expect(missing.failed).toBe(true);
    expect(missing.text).toContain("couldn't find that file");
    expect(missing.text).toContain('找不到这个文件');

    const textFile = join(dataDir, 'notes.txt');
    writeFileSync(textFile, 'hello');
    const wrong = await call(world, { file: textFile });
    expect(wrong.failed).toBe(true);
    expect(wrong.text).toContain("isn't an audio file");
    expect(wrong.text).toContain('.wav');
  });

  it('目录列举：按修改时间倒序、只留音频、最多 10 个并带时长', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    const dir = join(dataDir, 'clips');
    mkdirSync(dir, { recursive: true });
    for (let index = 1; index <= 12; index += 1) {
      const file = join(dir, `f${String(index).padStart(2, '0')}.wav`);
      writeFileSync(file, pcm16Wav(1));
      const at = new Date(index * 1_000);
      utimesSync(file, at, at);
    }
    writeFileSync(join(dir, 'notes.txt'), 'skip me');
    const mp3 = join(dir, 'song.mp3');
    writeFileSync(mp3, Buffer.alloc(32));
    const newest = new Date(50_000);
    utimesSync(mp3, newest, newest);

    const out = await call(world, { file: dir });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('newest first, up to 10');
    expect(out.text).toContain('按修改时间倒序，最多 10 个');
    expect(out.text.indexOf('song.mp3')).toBeLessThan(out.text.indexOf('f12.wav'));
    expect(out.text.indexOf('f12.wav')).toBeLessThan(out.text.indexOf('f11.wav'));
    expect(out.text).not.toContain('notes.txt');
    expect(out.text).not.toContain('f03.wav');
    expect(out.text).not.toContain('f01.wav');
    expect(out.text).toContain("plus 3 more I didn't list");
    expect(out.text).toContain('0:01');
    expect(out.text).toContain('unknown duration');
  });

  it('音色不存在时列出可选音色，让模型重选', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    seedVoice(dataDir, 'a');
    seedVoice(dataDir, 'b');
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(1));
    const out = await call(world, { file: input, voice: 'nope' });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('The installed voices are a, b');
    expect(out.text).toContain('没有叫「nope」的音色');
    expect(out.text).toContain('rvc_convert');
  });

  it('参数越界夹紧：pitch 到 ±24，indexRate / protect 到 0..1', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(1));
    const { engine, seen } = fakeConvertEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;
    const out = await call(world, { file: input, pitch: 99, indexRate: 5, protect: -3 });
    expect(out.failed).toBeUndefined();
    expect(seen[0]).toMatchObject({ pitch: 24, indexRate: 1, protect: 0 });
    expect(out.text).toContain('I raised the pitch by 24 semitones.');
    expect(out.text).not.toContain('Index rate');
    expect(out.text).not.toContain('Protect:');
  });

  it('引擎还在冷启动时回「还在准备」而不是失败', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(1));
    const { engine, seen } = fakeConvertEngine({ ready: false, phase: 'starting' });
    (world as unknown as { engine: typeof engine }).engine = engine;
    const out = await call(world, { file: input });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('still preparing');
    expect(out.text).toContain('还在准备');
    expect(seen).toHaveLength(0);
  });

  it('引擎起不来时给明确原因与下一步', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false });
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(1));
    const { engine } = fakeConvertEngine({ ready: false, phase: 'error', detail: 'Python 解释器不存在' });
    (world as unknown as { engine: typeof engine }).engine = engine;
    const out = await call(world, { file: input });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('Python 解释器不存在');
    expect(out.text).toContain('Service page');
  });

  it('工具描述与 describe.json 一致（自描述已重新生成）', () => {
    const describe = JSON.parse(
      readFileSync(new URL('../describe.json', import.meta.url), 'utf8'),
    ) as {
      tools: Array<{
        name: string; description: string; parameters: unknown; tags: string[];
        summary: { zh: string; en: string };
      }>;
    };
    expect(describe.tools.map((tool) => tool.name)).toEqual(RVC_TOOL_DECLS.map((tool) => tool.name));
    const decl = RVC_TOOL_DECLS.find((tool) => tool.name === 'rvc_convert')!;
    const entry = describe.tools.find((tool) => tool.name === 'rvc_convert')!;
    expect(entry.description).toBe(decl.description);
    expect(entry.parameters).toEqual(decl.parameters);
    expect(entry.tags).toEqual([...decl.tags]);
    expect(entry.summary.zh).toContain('音色');
    expect(entry.summary.en).toContain('mode=cover');
  });
});

describe('rvc_convert 翻唱模式与伴奏检测', () => {
  const call = async (world: RvcWorld, args: Record<string, unknown>): Promise<ToolOutcome> => {
    const tool = world.tools().find((item) => item.name === 'rvc_convert');
    expect(tool).toBeTruthy();
    return await tool!.handler(args, {} as never) as ToolOutcome;
  };

  const seedVoice = (dataDir: string, name: string): void => {
    const dir = join(dataDir, 'voices');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${name}.pth`), Buffer.alloc(16));
  };

  /** 假 cover 引擎：把 worker 的伴奏检测结果按参数回放，用来验证四种组合的接线。 */
  const fakeCoverEngine = (opts: {
    noAccompaniment?: boolean;
    instRmsDb?: number;
    vocalRmsDb?: number;
  } = {}) => {
    const seen: Array<Record<string, unknown>> = [];
    const engine = {
      ready: () => true,
      state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
      cover: async (req: { output: string } & Record<string, unknown>) => {
        seen.push(req);
        writeFileSync(req.output, pcm16Wav(1));
        return {
          ms: 7,
          sampleRate: 44100,
          durationSec: 1,
          withBgm: req.withBgm !== false && opts.noAccompaniment !== true,
          noAccompaniment: opts.noAccompaniment === true,
          instRmsDb: opts.instRmsDb ?? (opts.noAccompaniment ? -78.2 : -18.5),
          vocalRmsDb: opts.vocalRmsDb ?? -18.1,
        };
      },
      convert: async () => { throw new Error('cover 链路不应调用 convert'); },
      separate: async () => { throw new Error('coverFromPanel 直接走 engine.cover'); },
      stop: async () => undefined,
      queue: () => 0,
    };
    return { engine, seen };
  };

  const prepare = async (overrides: Partial<typeof RVC_DEFAULTS> = {}) => {
    const built = await makeWorld({ autoStart: false, keepStems: false, ...overrides });
    seedVoice(built.dataDir, 'daifeiyu');
    installUvr(built.dataDir);
    const input = join(built.dataDir, 'song.wav');
    writeFileSync(input, pcm16Wav(2));
    return { ...built, input };
  };

  it('有伴奏 + kind=cover：走完整翻唱、说明带伴奏并附带 QQ 语音条附件', async () => {
    const { world, dataDir, input } = await prepare();
    const { engine, seen } = fakeCoverEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover', voice: 'daifeiyu' });
    expect(out.failed).toBeUndefined();
    expect(seen[0]).toMatchObject({ withBgm: true, detectAccompaniment: true });
    expect(out.text).toContain('made a cover of');
    expect(out.text).toContain('I mixed the converted vocals back with the backing track.');
    expect(out.text).toContain('我把变声后的人声和伴奏混在一起了');
    const saved = /Saved to: (.+)/.exec(out.text)![1]!.trim();
    expect(saved.startsWith(join(dataDir, 'out'))).toBe(true);
    expect(saved).toMatch(/cover-[\d-]+\.wav$/);
    expect(existsSync(saved)).toBe(true);
    expect(out.blobs?.length).toBe(1);
    const blob = out.blobs![0] as { bytes: Uint8Array; mime: string; fallbackText: string };
    expect(blob.mime).toBe('audio/wav');
    expect(blob.fallbackText).toContain('qq_send');
    expect(isVoiceBarWav(Buffer.from(blob.bytes))).toBe(true);
  });

  it('有伴奏 + kind=clean：只输出变声人声并丢弃伴奏', async () => {
    const { world, dataDir, input } = await prepare();
    const { engine, seen } = fakeCoverEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover', kind: 'clean' });
    expect(out.failed).toBeUndefined();
    expect(seen[0]).toMatchObject({ withBgm: false, detectAccompaniment: true });
    expect(out.text).toContain('I kept only the converted vocals');
    expect(out.text).toContain('我只保留了变声后的人声');
    const saved = /Saved to: (.+)/.exec(out.text)![1]!.trim();
    expect(saved.startsWith(join(dataDir, 'out'))).toBe(true);
    expect(saved).toMatch(/clean-[\d-]+\.wav$/);
  });

  it('无伴奏 + kind=cover：跳过混音，只输出人声并说明输入没有伴奏', async () => {
    const { world, dataDir, input } = await prepare();
    const { engine } = fakeCoverEngine({ noAccompaniment: true });
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover', kind: 'cover' });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain("This one didn't have a backing track, so I only did the vocals.");
    expect(out.text).toContain('这首歌本来就没有伴奏，所以我只做了人声');
    expect(out.text).not.toContain('dBFS');
    expect(out.text).not.toContain('RMS');
    const saved = /Saved to: (.+)/.exec(out.text)![1]!.trim();
    expect(saved).toMatch(/clean-[\d-]+\.wav$/);
  });

  it('无伴奏 + kind=clean：只输出人声，路径仍是清唱', async () => {
    const { world, dataDir, input } = await prepare();
    const { engine, seen } = fakeCoverEngine({ noAccompaniment: true });
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover', kind: 'clean' });
    expect(out.failed).toBeUndefined();
    expect(seen[0]).toMatchObject({ withBgm: false, detectAccompaniment: true });
    expect(out.text).toContain('这段音频本来就没有伴奏');
    const saved = /Saved to: (.+)/.exec(out.text)![1]!.trim();
    expect(saved).toMatch(/clean-[\d-]+\.wav$/);
  });

  it('mode 默认 voice，kind 不会把变声变成翻唱', async () => {
    const { world, dataDir } = await prepare();
    const input = join(dataDir, 'speech.wav');
    writeFileSync(input, pcm16Wav(1));
    const seen: Array<Record<string, unknown>> = [];
    const engine = {
      ready: () => true,
      state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
      convert: async (req: { output: string } & Record<string, unknown>) => {
        seen.push(req);
        writeFileSync(req.output, pcm16Wav(1));
        return { ms: 5, sampleRate: 44100, durationSec: 1 };
      },
      cover: async () => { throw new Error('默认 mode 不应走 cover'); },
      separate: async () => { throw new Error('默认 mode 不应分离'); },
      stop: async () => undefined,
      queue: () => 0,
    };
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, kind: 'clean' });
    expect(out.failed).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(out.text).toContain('the daifeiyu voice');
    expect(out.text).not.toContain('made a cover of');
  });

  it('cover + separator=off：按输入已是人声处理，不检测也不混音', async () => {
    const { world, dataDir } = await prepare();
    const input = join(dataDir, 'dry.wav');
    writeFileSync(input, pcm16Wav(1));
    const seen: Array<Record<string, unknown>> = [];
    const engine = {
      ready: () => true,
      state: () => ({ phase: 'ready', model: 'daifeiyu', detail: null }),
      convert: async (req: { output: string } & Record<string, unknown>) => {
        seen.push(req);
        writeFileSync(req.output, pcm16Wav(1));
        return { ms: 5, sampleRate: 44100, durationSec: 1 };
      },
      cover: async () => { throw new Error('separator=off 不应走 cover'); },
      separate: async () => { throw new Error('separator=off 不应分离'); },
      stop: async () => undefined,
      queue: () => 0,
    };
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover', separator: 'off' });
    expect(out.failed).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(out.text).toContain('You said to treat the file as already just vocals');
    expect(out.text).toContain('没有分离也没有混音');
  });

  it('cover 模式分离模型缺失时在开跑前提示安装', async () => {
    const { world, dataDir } = await makeWorld({ autoStart: false, keepStems: false });
    const input = join(dataDir, 'song.wav');
    writeFileSync(input, pcm16Wav(1));
    const { engine, seen } = fakeCoverEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover' });
    expect(out.failed).toBe(true);
    expect(out.text).toContain('人声分离模型还没安装');
    expect(out.text).toContain('「服务」页安装');
    expect(seen).toHaveLength(0);
  });

  it('cover 超过 30 分钟直接拒绝；清唱放宽到 60 分钟', async () => {
    const { world, dataDir } = await prepare();
    const long = join(dataDir, 'long.wav');
    writeFileSync(long, pcm16Wav(31 * 60));
    const { engine, seen } = fakeCoverEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const rejected = await call(world, { file: long, mode: 'cover' });
    expect(rejected.failed).toBe(true);
    expect(rejected.text).toContain('over 30 minutes');
    expect(rejected.text).toContain('超过 30 分钟');
    expect(seen).toHaveLength(0);

    const clean = await call(world, { file: long, mode: 'cover', kind: 'clean' });
    expect(clean.failed).toBeUndefined();
    expect(clean.text).toContain('Heads-up');
    expect(clean.text).toContain('提示：');
    expect(seen).toHaveLength(1);
  });

  it('cover 超过 15 分钟会提示但仍继续', async () => {
    const { world, dataDir } = await prepare();
    const input = join(dataDir, 'sixteen.wav');
    writeFileSync(input, pcm16Wav(16 * 60));
    const { engine } = fakeCoverEngine();
    (world as unknown as { engine: typeof engine }).engine = engine;

    const out = await call(world, { file: input, mode: 'cover' });
    expect(out.failed).toBeUndefined();
    expect(out.text).toContain('this file is 16 minutes');
    expect(out.text).toContain('提示：这个文件有 16 分钟');
  });
});
