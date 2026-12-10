import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Logger, WorldHost } from 'cortico/core/types.ts';
import { RVC_DEFAULTS } from '../src/config.ts';
import {
  detectFfmpeg, FFMPEG_ASSET, FFMPEG_EXES, FFMPEG_MS_PATH, FFMPEG_PIN, FFMPEG_SOURCES,
  ffmpegInstallDir, ffmpegOriginOf, FfmpegInstall, parseFfmpegVersion,
  resolveFfmpegBins, type FfmpegAsset, type FfmpegRunner,
} from '../src/ffmpeg.ts';
import { RvcWorld } from '../src/world.ts';

const roots: string[] = [];
const servers: Array<() => Promise<void>> = [];
const worlds: RvcWorld[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.stop();
  for (const close of servers.splice(0)) await close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'rvc-ffmpeg-'));
  roots.push(dir);
  return dir;
};

const sha = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

function crc32(data: Buffer): number {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ -1) >>> 0;
}

/** 存储（不压缩）zip：够跑通下载→校验→解压→落位。 */
function zipStore(entries: Array<{ name: string; payload: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.payload);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.payload.length, 18);
    local.writeUInt32LE(entry.payload.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.payload.length, 20);
    central.writeUInt32LE(entry.payload.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(Buffer.concat([local, name, entry.payload]));
    centrals.push(Buffer.concat([central, name]));
    offset += local.length + name.length + entry.payload.length;
  }
  const centralSize = centrals.reduce((n, part) => n + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

const ffmpegZip = (): Buffer => zipStore([
  { name: 'ffmpeg-N-test-win64-gpl/bin/ffmpeg.exe', payload: Buffer.from('ffmpeg') },
  { name: 'ffmpeg-N-test-win64-gpl/bin/ffprobe.exe', payload: Buffer.from('ffprobe') },
  { name: 'ffmpeg-N-test-win64-gpl/bin/ffplay.exe', payload: Buffer.from('ffplay') },
]);

interface Hit { path: string }

async function serve(files: Record<string, Buffer>): Promise<{ base: string; hits: Hit[] }> {
  const hits: Hit[] = [];
  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const path = (req.url ?? '/').split('?')[0]!;
    hits.push({ path });
    const body = files[path];
    if (!body) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
  };
  const server = createServer(handler);
  servers.push(() => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  return { base: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`, hits };
}

/** 假 runner：只有绝对路径（运行时目录）算可用，PATH 上的命令名一律找不到。 */
const localRunner: FfmpegRunner = async (cmd) => (
  /[\\/]/.test(cmd)
    ? { ok: true, version: 'N-test', detail: null }
    : { ok: false, version: null, detail: '找不到命令' }
);

const assetOf = (zip: Buffer, source: string, sha256 = sha(zip)): FfmpegAsset => ({
  file: 'ffmpeg.zip', bytes: zip.length, sha256, sources: [source],
});

const assetOfSources = (zip: Buffer, sources: readonly string[], sha256 = sha(zip)): FfmpegAsset => ({
  file: 'ffmpeg.zip', bytes: zip.length, sha256, sources,
});

/** 收集 warn：确认回退时把原因写进了日志。 */
function captureLog(): { log: Logger; warnings: Array<{ message: string; detail: unknown }> } {
  const warnings: Array<{ message: string; detail: unknown }> = [];
  const log: Logger = {
    trace: () => {}, debug: () => {}, info: () => {}, error: () => {}, emit: () => {},
    warn: (message, detail) => { warnings.push({ message, detail }); },
    child: () => log,
  };
  return { log, warnings };
}

function touchExes(dir: string, names: readonly string[] = FFMPEG_EXES): void {
  mkdirSync(dir, { recursive: true });
  for (const name of names) writeFileSync(join(dir, name), Buffer.from(name));
}

const log: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, emit: () => {},
  child: () => log,
};

describe('ffmpeg 解析与探测', () => {
  it('版本行从 stdout / stderr 都能取到', () => {
    expect(parseFfmpegVersion('ffmpeg version 7.1-full_build-www.gyan.dev Copyright')).toBe('7.1-full_build-www.gyan.dev');
    expect(parseFfmpegVersion('ffmpeg version N-128273-g836436cfb9-win64-gpl')).toBe('N-128273-g836436cfb9-win64-gpl');
    expect(parseFfmpegVersion('ffprobe version N-129746-g840e827cc0')).toBe('N-129746-g840e827cc0');
    expect(parseFfmpegVersion('ffplay version 9.0.2-full_build')).toBe('9.0.2-full_build');
    expect(parseFfmpegVersion('not ffmpeg')).toBeNull();
  });

  it('运行时目录优先，缺的 exe 回退 PATH', () => {
    const dir = tempDir();
    touchExes(dir, ['ffmpeg.exe', 'ffprobe.exe']);
    const bins = resolveFfmpegBins([dir, join(dir, 'missing')]);
    expect(bins.ffmpeg).toBe(join(dir, 'ffmpeg.exe'));
    expect(bins.ffprobe).toBe(join(dir, 'ffprobe.exe'));
    expect(bins.ffplay).toBe('ffplay');
    expect(bins.source).toBe('runtime');
    expect(resolveFfmpegBins([''])).toMatchObject({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', ffplay: 'ffplay', source: 'path' });
  });

  it('三件套齐全且都能 -version：已安装，来源是运行时目录', async () => {
    const dir = tempDir();
    touchExes(dir);
    const result = await detectFfmpeg([{ dir, source: 'installed' }], async () => ({ ok: true, version: 'N-test', detail: null }));
    expect(result).toMatchObject({ phase: 'ready', source: 'installed', version: 'N-test', missing: [] });
    expect(result.path).toBe(join(dir, 'ffmpeg.exe'));
  });

  it('缺 ffplay 判为版本不完整，并列出缺哪个', async () => {
    const dir = tempDir();
    touchExes(dir, ['ffmpeg.exe', 'ffprobe.exe']);
    const result = await detectFfmpeg([{ dir, source: 'installed' }], async () => ({ ok: false, version: null, detail: '找不到命令' }));
    expect(result.phase).toBe('incomplete');
    expect(result.missing).toContain('ffplay.exe');
  });

  it('运行时目录不完整但 PATH 完整时，按 PATH 算已安装', async () => {
    const dir = tempDir();
    touchExes(dir, ['ffmpeg.exe']);
    const run: FfmpegRunner = async (cmd) => (
      cmd === 'ffmpeg' || cmd === 'ffprobe' || cmd === 'ffplay'
        ? { ok: true, version: 'PATH-test', detail: null }
        : { ok: false, version: null, detail: '找不到命令' }
    );
    const result = await detectFfmpeg([{ dir, source: 'installed' }], run);
    expect(result).toMatchObject({ phase: 'ready', source: 'path', path: 'ffmpeg', version: 'PATH-test' });
  });

  it('哪里都没有：未安装', async () => {
    const dir = tempDir();
    const result = await detectFfmpeg([{ dir, source: 'installed' }], async () => ({ ok: false, version: null, detail: '找不到命令' }));
    expect(result.phase).toBe('absent');
  });
});

describe('ffmpeg 下载与安装', () => {
  it('下载 zip、校验、解压三件套到运行时目录；已装好不重复下载', async () => {
    const root = tempDir();
    const zip = ffmpegZip();
    const { base, hits } = await serve({ '/ffmpeg.zip': zip });
    const job = new FfmpegInstall({ root, run: localRunner, asset: assetOf(zip, `${base}/ffmpeg.zip`) });
    expect(await job.ensure()).toBe(true);
    const dir = ffmpegInstallDir(root);
    for (const name of FFMPEG_EXES) expect(existsSync(join(dir, name))).toBe(true);
    expect(job.status().phase).toBe('ready');
    expect(hits).toHaveLength(1);
    expect(await job.ensure()).toBe(true);
    expect(hits).toHaveLength(1);
  });

  it('已有三件套且 -version 通过时直接跳过，不发请求', async () => {
    const root = tempDir();
    const dir = ffmpegInstallDir(root);
    touchExes(dir);
    const zip = ffmpegZip();
    const { base, hits } = await serve({ '/ffmpeg.zip': zip });
    const job = new FfmpegInstall({ root, run: localRunner, asset: assetOf(zip, `${base}/ffmpeg.zip`) });
    expect(await job.ensure()).toBe(true);
    expect(hits).toEqual([]);
  });

  it('SHA-256 不符时报错，不落下半成品目录，可重试', async () => {
    const root = tempDir();
    const zip = ffmpegZip();
    const { base } = await serve({ '/ffmpeg.zip': zip });
    const job = new FfmpegInstall({ root, run: localRunner, asset: assetOf(zip, `${base}/ffmpeg.zip`, 'deadbeef') });
    expect(await job.ensure()).toBe(false);
    expect(job.status().phase).toBe('error');
    expect(job.status().detail).toContain('SHA-256');
    expect(existsSync(ffmpegInstallDir(root))).toBe(false);
  });

  it('拒绝 zip slip：带 .. 的压缩包不落任何文件', async () => {
    const root = tempDir();
    const zip = zipStore([
      { name: '../evil.txt', payload: Buffer.from('evil') },
      ...FFMPEG_EXES.map((name) => ({ name: `pkg/bin/${name}`, payload: Buffer.from(name) })),
    ]);
    const { base } = await serve({ '/ffmpeg.zip': zip });
    const job = new FfmpegInstall({ root, run: localRunner, asset: assetOf(zip, `${base}/ffmpeg.zip`) });
    expect(await job.ensure()).toBe(false);
    expect(job.status().detail).toContain('路径穿越');
    expect(existsSync(join(root, 'evil.txt'))).toBe(false);
    expect(existsSync(ffmpegInstallDir(root))).toBe(false);
  });
});

describe('魔搭优先与来源回退', () => {
  it('四个提供方共用 FFMPEG_PIN 的同一份期望值，魔搭排在最前', () => {
    expect(FFMPEG_ASSET).toMatchObject({
      file: FFMPEG_PIN.file, bytes: FFMPEG_PIN.bytes, sha256: FFMPEG_PIN.sha256, sources: FFMPEG_SOURCES,
    });
    expect(FFMPEG_SOURCES[0]).toBe(
      `https://www.modelscope.cn/models/wocwang/rvc-for-coopanion/resolve/master/${FFMPEG_MS_PATH}`,
    );
    expect(FFMPEG_SOURCES[1]).toContain('/api/v1/models/wocwang/rvc-for-coopanion/repo');
    expect(ffmpegOriginOf(FFMPEG_SOURCES[0]!)).toBe('modelscope');
    expect(FFMPEG_SOURCES.slice(2).map((url) => ffmpegOriginOf(url))).toEqual(['gh-proxy', 'ghfast', 'github']);
    // 四家都指向同一个文件名；校验值来自同一个 asset，不会各说各话。
    for (const url of FFMPEG_SOURCES) expect(url.endsWith(`/${FFMPEG_PIN.file}`)).toBe(true);
  });

  it('魔搭可用时只用魔搭，不再请求后面的镜像', async () => {
    const root = tempDir();
    const zip = ffmpegZip();
    const { base, hits } = await serve({
      '/ms/ffmpeg.zip': zip,
      '/ghfast/ffmpeg.zip': zip,
      '/github/ffmpeg.zip': zip,
    });
    const job = new FfmpegInstall({
      root, run: localRunner,
      asset: assetOfSources(zip, [
        `${base}/ms/ffmpeg.zip`, `${base}/ghfast/ffmpeg.zip`, `${base}/github/ffmpeg.zip`,
      ]),
    });
    expect(await job.ensure()).toBe(true);
    expect(hits.map((hit) => hit.path)).toEqual(['/ms/ffmpeg.zip']);
  });

  it('魔搭 404 时回退到下一个源，并记录原因', async () => {
    const root = tempDir();
    const zip = ffmpegZip();
    const { base, hits } = await serve({ '/ghfast/ffmpeg.zip': zip });
    const { log, warnings } = captureLog();
    const job = new FfmpegInstall({
      root, run: localRunner, log,
      asset: assetOfSources(zip, [`${base}/ms/ffmpeg.zip`, `${base}/ghfast/ffmpeg.zip`]),
    });
    expect(await job.ensure()).toBe(true);
    expect(hits.map((hit) => hit.path)).toEqual(['/ms/ffmpeg.zip', '/ghfast/ffmpeg.zip']);
    expect(warnings.some((item) => item.message.includes('回退'))).toBe(true);
  });

  it('魔搭内容大小 / 哈希不符时删包回退，后面的源仍能被接受', async () => {
    const root = tempDir();
    const zip = ffmpegZip();
    // 同长度但内容不同：触发 SHA-256 校验失败（不是大小失败）。
    const corrupt = Buffer.from(zip);
    corrupt[corrupt.length - 1] = (corrupt[corrupt.length - 1]! + 1) % 256;
    const { base, hits } = await serve({
      '/ms/ffmpeg.zip': corrupt,
      '/ghfast/ffmpeg.zip': zip,
    });
    const { log, warnings } = captureLog();
    const job = new FfmpegInstall({
      root, run: localRunner, log,
      asset: assetOfSources(zip, [`${base}/ms/ffmpeg.zip`, `${base}/ghfast/ffmpeg.zip`]),
    });
    expect(await job.ensure()).toBe(true);
    expect(hits.map((hit) => hit.path)).toEqual(['/ms/ffmpeg.zip', '/ghfast/ffmpeg.zip']);
    expect(warnings.some((item) => JSON.stringify(item.detail).includes('SHA-256'))).toBe(true);
    // 装好后标记文件记的是最终命中的来源，便于服务页排查。
    expect(existsSync(join(ffmpegInstallDir(root), 'cortico-ffmpeg.json'))).toBe(true);
  });
});

describe('一键安装把 ffmpeg 纳入', () => {
  async function makeWorld(dataDir: string, ffmpeg: FfmpegInstall): Promise<{ world: RvcWorld; invoke: (method: string, args?: unknown[]) => Promise<unknown> }> {
    const world = new RvcWorld({
      cfg: {
        ...RVC_DEFAULTS, enabled: true, httpApi: false, autoStart: false, voice: '',
        // 非空即跳过共享运行时下载；这个目录故意没有 runtime/python.exe，venv 会很快报缺运行时。
        runtimeDir: join(dataDir, 'own-runtime'),
      },
      dataDir,
      packageDir: join(dataDir, 'pkg'),
      libraryDir: join(dataDir, 'library'),
      runtimesRoot: () => join(dataDir, 'runtimes'),
      bili: {
        search: async () => { throw new Error('测试不联网'); },
        fetch: async () => { throw new Error('测试不联网'); },
      },
      ffmpeg,
    });
    worlds.push(world);
    await world.start({ log } as unknown as WorldHost);
    const decl = world.webUi('zh');
    return { world, invoke: (method, args = []) => decl.invoke!('service', method, args) };
  }

  const waitFor = async (predicate: () => Promise<boolean>, ms = 4_000): Promise<boolean> => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };

  it('点一键安装会下载并装好 ffmpeg，状态行显示已安装', async () => {
    const dataDir = tempDir();
    const zip = ffmpegZip();
    const { base } = await serve({ '/ffmpeg.zip': zip });
    const ffmpeg = new FfmpegInstall({
      root: join(dataDir, 'runtimes'), run: localRunner, asset: assetOf(zip, `${base}/ffmpeg.zip`),
    });
    const { invoke } = await makeWorld(dataDir, ffmpeg);
    await invoke('install');
    expect(await waitFor(async () => ((await invoke('state')) as { ffmpeg: { phase: string } }).ffmpeg.phase === 'ready')).toBe(true);
    const state = (await invoke('state')) as { ffmpeg: { phase: string; source: string; version: string } };
    expect(state.ffmpeg).toMatchObject({ phase: 'ready', source: 'installed', version: 'N-test' });
    for (const name of FFMPEG_EXES) expect(existsSync(join(ffmpegInstallDir(join(dataDir, 'runtimes')), name))).toBe(true);
  });

  it('ffmpeg 失败只报在这一行，不会把整个一键安装标成失败', async () => {
    const dataDir = tempDir();
    const zip = ffmpegZip();
    const { base } = await serve({ '/ffmpeg.zip': zip });
    const ffmpeg = new FfmpegInstall({
      root: join(dataDir, 'runtimes'), run: localRunner,
      asset: assetOf(zip, `${base}/ffmpeg.zip`, 'deadbeef'),
    });
    const { invoke } = await makeWorld(dataDir, ffmpeg);
    await invoke('install');
    expect(await waitFor(async () => ((await invoke('state')) as { ffmpeg: { phase: string } }).ffmpeg.phase === 'error')).toBe(true);
    const state = (await invoke('state')) as { ffmpeg: { phase: string; detail: string }; install: { phase: string } };
    expect(state.ffmpeg.phase).toBe('error');
    expect(state.ffmpeg.detail).toContain('SHA-256');
    // 权重/分离模型仍是它们自己的状态，没有被 ffmpeg 的失败拖成 error。
    expect(state.install.phase).toBe('absent');
  });
});
