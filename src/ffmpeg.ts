/**
 * ffmpeg 三件套（ffmpeg / ffprobe / ffplay）的检测、下载与安装。
 *
 * 背景：播放链路要 ffplay，mp3 / 整首歌解码要 ffmpeg（附带的 ffprobe 用来读声道与采样率）。
 * 以前这些都只认宿主 PATH，缺少时只能在播放或解码阶段才报错。现在把「找」和「装」都收在这里：
 * - 查找顺序：项目运行时里的自装目录 → 共享运行时的 `runtime` 目录 → 系统 PATH；
 * - 安装目录：`<runtimesRoot>/ffmpeg/<build>/`，与 gpt-sovits 运行时同级，不写系统 PATH、
 *   不需要管理员权限，也不依赖 gpt-sovits 是否装过；
 * - 下载源：自有魔搭仓库的副本（`ffmpeg/<zip>`）优先，再回退 gh-proxy.com → ghfast.top →
 *   GitHub 直连；四家共用同一组期望值（文件名、字节数、SHA-256），任一家校验失败就删包换下一家；
 * - 解压前检查 zip 目录，拒绝 `..` / 绝对路径 / 盘符，防 zip slip。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { Logger } from 'cortico/core/types.ts';
import { msOwn } from './catalog.ts';

/**
 * BtbN 的 Windows GPL 静态包。这是 **夜间构建**（master 分支的 autobuild），不是官方稳定版：
 * 版本号 `N-129746-g840e827cc0` 里的 `N-` 就是 nightly 标识。
 *
 * 换稳定分支时改 `FFMPEG_GITHUB` 里的仓库/Release 标签（例如改用 gyan.dev 的 full/gpl 稳定包），
 * 文件名、字节数、SHA-256 与 `build` 一起改；四个下载源共用这一份期望值。
 * 构建标识、文件名、字节数与哈希只在这里定义一次。
 */
export interface FfmpegPin {
  /** BtbN 的 autobuild 标签，GitHub 直连与镜像的 URL 目录。 */
  build: string;
  /** `ffmpeg -version` 打印的版本标识（`N-` 前缀表示夜间构建）。 */
  version: string;
  file: string;
  bytes: number;
  sha256: string;
}

export const FFMPEG_PIN: FfmpegPin = {
  build: 'autobuild-2026-12-09-12-43',
  version: 'N-129746-g840e827cc0',
  file: 'ffmpeg-N-129746-g840e827cc0-win64-gpl.zip',
  // 2026-12-09 HEAD 实测：206,102,648 字节 ≈ 206.1 MB / 196.6 MiB。
  bytes: 206_102_648,
  sha256: 'f1bfd24b6396e5a0ca00d2eb6740aee2d742a63dd10b7e96eb193be449bb2d78',
};

/** 兼容旧引用：值全部来自 `FFMPEG_PIN`，不要单独改。 */
export const FFMPEG_BUILD = FFMPEG_PIN.build;
export const FFMPEG_ZIP = FFMPEG_PIN.file;
export const FFMPEG_BYTES = FFMPEG_PIN.bytes;
export const FFMPEG_SHA256 = FFMPEG_PIN.sha256;

const FFMPEG_GITHUB = 'https://github.com/BtbN/FFmpeg-Builds/releases/download';
/** 魔搭上的固定副本路径（与 `catalog.ts` 里其它资产同一仓库、同一布局）。 */
export const FFMPEG_MS_PATH = `ffmpeg/${FFMPEG_PIN.file}`;

const zipUrl = (prefix: string): string => `${prefix}${FFMPEG_GITHUB}/${FFMPEG_PIN.build}/${FFMPEG_PIN.file}`;
/**
 * 候选顺序：魔搭（resolve → 下载接口）→ gh-proxy.com → ghfast.top → GitHub 直连。
 * `ghfast.top` 目前常返回 403，排在 `gh-proxy.com` 之后（仍保留，恢复后会自动重新参与）。
 * 四个提供方共用 `FFMPEG_PIN` 里的同一份期望值；每个来源都按 Range 续传。
 */
export const FFMPEG_SOURCES: readonly string[] = [
  ...msOwn(FFMPEG_MS_PATH),
  zipUrl('https://gh-proxy.com/'),
  zipUrl('https://ghfast.top/'),
  zipUrl(''),
];

/** 实际用过的下载提供方；展示在服务页，排查「装的是哪份」。 */
export type FfmpegOrigin = 'modelscope' | 'ghfast' | 'gh-proxy' | 'github' | 'other';

export function ffmpegOriginOf(url: string): FfmpegOrigin {
  let host = '';
  try { host = new URL(url).host.toLowerCase(); } catch { return 'other'; }
  if (host.endsWith('modelscope.cn')) return 'modelscope';
  if (host === 'ghfast.top') return 'ghfast';
  if (host === 'gh-proxy.com') return 'gh-proxy';
  if (host === 'github.com') return 'github';
  return 'other';
}

export interface FfmpegAsset {
  file: string;
  bytes: number;
  sha256: string;
  sources: readonly string[];
}

export const FFMPEG_ASSET: FfmpegAsset = {
  file: FFMPEG_ZIP,
  bytes: FFMPEG_BYTES,
  sha256: FFMPEG_SHA256,
  sources: FFMPEG_SOURCES,
};

export const FFMPEG_EXES = ['ffmpeg.exe', 'ffprobe.exe', 'ffplay.exe'] as const;
export type FfmpegExe = (typeof FFMPEG_EXES)[number];

export type FfmpegSource = 'installed' | 'runtime' | 'path';

export interface FfmpegCandidate {
  dir: string;
  /** installed = RVC 自己下的目录；runtime = 共享运行时（gpt-sovits / 唱歌插件）。 */
  source: 'installed' | 'runtime';
}

export interface FfmpegDetection {
  phase: 'ready' | 'absent' | 'incomplete';
  version: string | null;
  /** ffmpeg 可执行文件；PATH 来源时是命令名 `ffmpeg`。 */
  path: string | null;
  source: FfmpegSource | null;
  /** 缺哪些可执行文件（`ffplay.exe` 等），按 `FFMPEG_EXES` 顺序。 */
  missing: string[];
  detail: string | null;
}

export interface FfmpegState extends Omit<FfmpegDetection, 'phase'> {
  phase: 'ready' | 'absent' | 'incomplete' | 'working' | 'error';
  done: number;
  total: number;
  /** 自装目录这一份是从哪个下载源装上的；复用共享运行时 / PATH 时为 null。 */
  origin: FfmpegOrigin | null;
}

/** 自装目录里的来源标记（`cortico-ffmpeg.json`），重启后仍能显示是哪份包。 */
const MARKER_FILE = 'cortico-ffmpeg.json';

interface FfmpegMarker {
  build: string;
  version: string;
  file: string;
  origin: FfmpegOrigin | null;
}

function readMarker(dir: string): FfmpegMarker | null {
  try {
    const data = JSON.parse(readFileSync(join(dir, MARKER_FILE), 'utf8')) as Partial<FfmpegMarker>;
    if (typeof data.build !== 'string' || typeof data.version !== 'string' || typeof data.file !== 'string') {
      return null;
    }
    const origin = data.origin;
    return {
      build: data.build,
      version: data.version,
      file: data.file,
      origin: origin === 'modelscope' || origin === 'ghfast' || origin === 'gh-proxy'
        || origin === 'github' || origin === 'other' ? origin : null,
    };
  } catch {
    return null; // 0.5.24 装的目录没有这个文件，按未知来源处理。
  }
}

export interface FfmpegRunResult {
  ok: boolean;
  version: string | null;
  detail: string | null;
}

export type FfmpegRunner = (cmd: string) => Promise<FfmpegRunResult>;

/** `ffmpeg version 7.1-full_build ...` → `7.1-full_build`；BtbN 的 `N-128273-...` 同样取第一段。 */
export function parseFfmpegVersion(text: string): string | null {
  const match = /ff(?:mpeg|probe|play) version (\S+)/i.exec(text);
  return match ? match[1]! : null;
}

/** 跑一次 `-version`：退出码 0 就算可执行；版本行可能在 stdout 也可能在 stderr。 */
export function runFfmpeg(cmd: string, timeoutMs = 5_000): Promise<FfmpegRunResult> {
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: FfmpegRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    const child = spawn(cmd, ['-version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出 */ }
      finish({ ok: false, version: null, detail: `${timeoutMs} ms 内没有响应` });
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, version: null, detail: err.code === 'ENOENT' ? '找不到命令' : err.message });
    });
    child.once('close', (code) => {
      const text = `${stdout}\n${stderr}`;
      finish({
        ok: code === 0,
        version: parseFfmpegVersion(text),
        detail: code === 0 ? null : text.trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 300) || `退出码 ${code}`,
      });
    });
  });
}

/** 同步解析播放/解码要用的可执行文件：运行时目录里有的优先，其余回退系统 PATH。 */
export function resolveFfmpegBins(runtimeDirs: readonly string[]): {
  ffmpeg: string;
  ffprobe: string;
  ffplay: string;
  dir: string | null;
  source: 'runtime' | 'path';
} {
  const pick = (name: FfmpegExe): string => {
    for (const dir of runtimeDirs) {
      if (!dir) continue;
      const path = join(dir, name);
      if (existsSync(path)) return path;
    }
    return name.replace(/\.exe$/i, '');
  };
  const ffmpeg = pick('ffmpeg.exe');
  const ffprobe = pick('ffprobe.exe');
  const ffplay = pick('ffplay.exe');
  const dir = runtimeDirs.find((candidate) =>
    !!candidate && FFMPEG_EXES.every((name) => existsSync(join(candidate, name))),
  ) ?? null;
  return {
    ffmpeg,
    ffprobe,
    ffplay,
    dir,
    source: ffmpeg === 'ffmpeg' && ffprobe === 'ffprobe' && ffplay === 'ffplay' ? 'path' : 'runtime',
  };
}

/**
 * 检测三件套。项目运行时目录优先（自装目录 → 共享运行时），
 * 任一位置完整可用即算已安装；都不完整时再看系统 PATH。
 */
export async function detectFfmpeg(
  candidates: readonly FfmpegCandidate[],
  run: FfmpegRunner = runFfmpeg,
): Promise<FfmpegDetection> {
  let incomplete: FfmpegDetection | null = null;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const dir = candidate.dir;
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const missing = FFMPEG_EXES.filter((name) => !existsSync(join(dir, name)));
    if (missing.length === FFMPEG_EXES.length) continue; // 整个目录都没有 → 未安装，不算「不完整」
    if (missing.length) {
      const present = FFMPEG_EXES.find((name) => !missing.includes(name));
      incomplete ??= {
        phase: 'incomplete',
        version: null,
        path: present ? join(dir, present) : null,
        source: candidate.source,
        missing: [...missing],
        detail: `缺少 ${missing.join(' / ')}`,
      };
      continue;
    }
    const results = await Promise.all(FFMPEG_EXES.map((name) => run(join(dir, name))));
    const failed = FFMPEG_EXES.filter((_name, index) => !results[index]!.ok);
    if (failed.length) {
      incomplete ??= {
        phase: 'incomplete',
        version: results[0]!.version,
        path: join(dir, 'ffmpeg.exe'),
        source: candidate.source,
        missing: [...failed],
        detail: `无法执行 ${failed.join(' / ')}`,
      };
      continue;
    }
    return {
      phase: 'ready',
      version: results[0]!.version,
      path: join(dir, 'ffmpeg.exe'),
      source: candidate.source,
      missing: [],
      detail: null,
    };
  }

  const ffmpeg = await run('ffmpeg');
  if (ffmpeg.ok) {
    const probes = await Promise.all([run('ffprobe'), run('ffplay')]);
    const missing = ['ffprobe.exe', 'ffplay.exe'].filter((_name, index) => !probes[index]!.ok);
    if (!missing.length) {
      return {
        phase: 'ready',
        version: ffmpeg.version,
        path: 'ffmpeg',
        source: 'path',
        missing: [],
        detail: null,
      };
    }
    incomplete ??= {
      phase: 'incomplete',
      version: ffmpeg.version,
      path: 'ffmpeg',
      source: 'path',
      missing,
      detail: `缺少 ${missing.join(' / ')}`,
    };
  }

  return incomplete ?? {
    phase: 'absent',
    version: null,
    path: null,
    source: null,
    missing: [...FFMPEG_EXES],
    detail: '没有找到 ffmpeg',
  };
}

class VerifyError extends Error {}

const sizeOf = (file: string): number => {
  try { return statSync(file).size; } catch { return 0; }
};

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** `fetch failed` 本身没信息量；把 cause 里的真正原因带出来。 */
function describe(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message) return `${err.message}（${cause.message}）`;
  if (typeof cause === 'string' && cause) return `${err.message}（${cause}）`;
  return err.message;
}

const IDLE_TIMEOUT_MS = 45_000;

/** 单连接下载到 `dest`；`existing` 是断点，服务器不支持 Range 时整段重下。 */
async function pull(
  url: string,
  dest: string,
  existing: number,
  onBytes: (bytes: number) => void,
  signal: AbortSignal,
): Promise<void> {
  const header = existing > 0 ? `bytes=${existing}-` : undefined;
  const idle = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  const arm = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), IDLE_TIMEOUT_MS);
  };
  try {
    arm();
    const res = await fetch(url, {
      signal: AbortSignal.any([signal, idle.signal]),
      redirect: 'follow',
      headers: header ? { range: header } : undefined,
    });
    arm();
    if (res.status === 416 && existing > 0) { await res.body?.cancel(); return; }
    if (!res.ok || !res.body) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
    const append = existing > 0 && res.status === 206;
    if (!append && existing > 0) rmSync(dest, { force: true });
    const out = createWriteStream(dest, { flags: append ? 'a' : 'w' });
    let written = append ? existing : 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        const buf = Buffer.from(chunk);
        if (!out.write(buf)) {
          if (timer) { clearTimeout(timer); timer = null; }
          await once(out, 'drain');
        }
        arm();
        written += buf.length;
        onBytes(written);
      }
    } catch (err) {
      out.destroy();
      throw err;
    }
    await new Promise<void>((done, fail) => {
      out.once('error', fail);
      out.end(() => done());
    });
  } catch (err) {
    if (idle.signal.aborted && !signal.aborted) {
      throw new Error(`连接 ${IDLE_TIMEOUT_MS / 1000} 秒没有数据，已断开重试`);
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 按来源顺序下载；网络中断保留归档续传，校验失败则删掉换下一个来源。
 * 返回实际命中的下载提供方，供服务页显示；每次回退都写一条 warn 说明原因。
 */
export async function downloadFfmpeg(
  asset: FfmpegAsset,
  archive: string,
  onBytes: (bytes: number) => void,
  signal: AbortSignal,
  log?: Logger,
): Promise<FfmpegOrigin> {
  const errors: string[] = [];
  for (const url of asset.sources) {
    if (signal.aborted) throw new Error('已取消');
    const origin = ffmpegOriginOf(url);
    let existing = sizeOf(archive);
    if (existing > asset.bytes) { rmSync(archive, { force: true }); existing = 0; }
    try {
      await pull(url, archive, existing, onBytes, signal);
      const size = sizeOf(archive);
      if (size !== asset.bytes) throw new VerifyError(`大小 ${size}，应为 ${asset.bytes}`);
      if (await sha256File(archive) !== asset.sha256) throw new VerifyError('SHA-256 不符');
      log?.info('ffmpeg 下载完成', { source: origin, file: asset.file });
      return origin;
    } catch (err) {
      if (signal.aborted) throw err;
      const verify = err instanceof VerifyError;
      if (verify) rmSync(archive, { force: true });
      const reason = describe(err);
      errors.push(`${origin}：${reason}`);
      if (asset.sources.length > 1) {
        log?.warn('ffmpeg 来源不可用，回退下一个', {
          source: origin,
          reason: verify ? `${reason}（校验失败）` : reason,
        });
      }
    }
  }
  throw new Error(`ffmpeg 下载失败：${errors.join('；') || '没有下载来源'}（可重试）`);
}

/** 一条 zip 中央目录项的名字是否允许解压。 */
function assertSafeEntry(name: string): void {
  const normalized = name.replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) throw new Error('压缩包里有非法文件名');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`压缩包里有绝对路径：${name.slice(0, 120)}`);
  }
  if (normalized.split('/').some((part) => part === '..')) {
    throw new Error(`压缩包里有路径穿越：${name.slice(0, 120)}`);
  }
}

/**
 * 解压前先读 zip 的中央目录，拒绝 `..`、绝对路径与盘符（zip slip）。
 * 只支持普通 zip64 以下的包；FFmpeg 的静态包约 193 MB，用不到 zip64。
 */
export function assertZipSafe(file: string): void {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const tailSize = Math.min(size, 22 + 0xffff);
    if (tailSize < 22) throw new Error('不是有效的 zip：文件太小');
    const tail = Buffer.alloc(tailSize);
    readSync(fd, tail, 0, tailSize, size - tailSize);
    let eocd = -1;
    for (let at = tail.length - 22; at >= 0; at -= 1) {
      if (tail.readUInt32LE(at) === 0x06054b50) { eocd = at; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip：找不到目录结尾');
    if (eocd + 22 + tail.readUInt16LE(eocd + 20) !== tail.length) {
      throw new Error('不是有效的 zip：目录结尾后面还有数据');
    }
    const entries = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    if (entries === 0xffff || dirOffset === 0xffffffff || dirSize === 0xffffffff) {
      throw new Error('压缩包是 zip64，当前安装器不支持');
    }
    if (dirOffset + dirSize > size) throw new Error('不是有效的 zip：中央目录越界');
    const directory = Buffer.alloc(dirSize);
    readSync(fd, directory, 0, dirSize, dirOffset);
    let at = 0;
    for (let index = 0; index < entries; index += 1) {
      if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) {
        throw new Error('不是有效的 zip：中央目录项损坏');
      }
      const nameLength = directory.readUInt16LE(at + 28);
      const extraLength = directory.readUInt16LE(at + 30);
      const commentLength = directory.readUInt16LE(at + 32);
      if (at + 46 + nameLength > directory.length) throw new Error('不是有效的 zip：文件名越界');
      const name = directory.subarray(at + 46, at + 46 + nameLength).toString('utf8');
      assertSafeEntry(name);
      at += 46 + nameLength + extraLength + commentLength;
    }
  } finally {
    closeSync(fd);
  }
}

/** Windows 10 起自带 bsdtar，能解 zip；PATH 上靠前的 Git tar 不认 zip，所以写全路径。 */
function extract(archive: string, into: string): Promise<void> {
  const tar = process.platform === 'win32'
    ? resolve(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
  return new Promise((done, fail) => {
    const child = spawn(tar, ['-xf', archive, '-C', into], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString(); });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(`tar 退出码 ${code}：${err.trim().slice(0, 300)}`))));
  });
}

/** 递归找三件套；压缩包里通常在 `<包名>/bin/` 下。 */
function findExes(dir: string, found: Partial<Record<FfmpegExe, string>> = {}): Partial<Record<FfmpegExe, string>> {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`压缩包里有符号链接：${entry}`);
    if (stat.isDirectory()) {
      findExes(path, found);
      continue;
    }
    const lower = entry.toLowerCase();
    if ((FFMPEG_EXES as readonly string[]).includes(lower)) found[lower as FfmpegExe] = path;
  }
  return found;
}

function removeDirSafe(dir: string): void {
  if (!existsSync(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EBUSY') {
      throw new Error('替换 ffmpeg 目录失败：文件被占用。先关掉正在播放的歌再重试。');
    }
    throw err;
  }
}

export function ffmpegInstallDir(runtimesRoot: string): string {
  return join(runtimesRoot, 'ffmpeg', FFMPEG_BUILD);
}

export interface FfmpegInstallOptions {
  /** `<部署根>/runtimes`。 */
  root: string;
  /** 共享运行时的目录序列（通常 `<runtimeDir>/runtime`，再退 `<runtimeDir>`）。 */
  sharedDirs?: () => readonly string[];
  log?: Logger;
  /** 单测注入小 zip；默认 BtbN 包。 */
  asset?: FfmpegAsset;
  /** 单测注入 `-version`；默认真的 spawn。 */
  run?: FfmpegRunner;
}

/** 一次 ffmpeg 安装任务；状态与 RuntimeInstall 同形态，可单独失败、单独重试。 */
export class FfmpegInstall {
  private detected: FfmpegDetection = {
    phase: 'absent', version: null, path: null, source: null, missing: [...FFMPEG_EXES], detail: '尚未检测',
  };
  private done = 0;
  private detail: string | null = null;
  private error: string | null = null;
  private running: Promise<boolean> | null = null;
  private abort: AbortController | null = null;
  private checkedAt = 0;
  private refreshing: Promise<void> | null = null;
  /** 这一份自装 ffmpeg 的下载来源；从标记文件读回，重启后仍可显示。 */
  private origin: FfmpegOrigin | null = null;
  private readonly asset: FfmpegAsset;
  private readonly run: FfmpegRunner;

  constructor(private readonly opts: FfmpegInstallOptions) {
    this.asset = opts.asset ?? FFMPEG_ASSET;
    this.run = opts.run ?? runFfmpeg;
  }

  dir(): string {
    return ffmpegInstallDir(this.opts.root);
  }

  candidates(): FfmpegCandidate[] {
    const list: FfmpegCandidate[] = [{ dir: this.dir(), source: 'installed' }];
    for (const dir of this.opts.sharedDirs?.() ?? []) {
      if (dir) list.push({ dir, source: 'runtime' });
    }
    return list;
  }

  /** 播放/解码用的同步解析结果（不跑 `-version`）。 */
  bins(): ReturnType<typeof resolveFfmpegBins> {
    return resolveFfmpegBins(this.candidates().map((candidate) => candidate.dir));
  }

  status(): FfmpegState {
    if (this.running) {
      return {
        ...this.detected,
        origin: this.origin,
        phase: 'working',
        done: this.done,
        total: this.asset.bytes,
        detail: this.detail ?? this.asset.file,
      };
    }
    if (this.detected.phase === 'ready') {
      return { ...this.detected, origin: this.origin, done: this.asset.bytes, total: this.asset.bytes };
    }
    if (this.error) {
      return { ...this.detected, origin: this.origin, phase: 'error', detail: this.error, done: 0, total: this.asset.bytes };
    }
    return { ...this.detected, origin: this.origin, done: 0, total: this.asset.bytes };
  }

  ready(): boolean {
    return this.detected.phase === 'ready';
  }

  /** 重新探测；`force=false` 时 3 秒内复用上次结果，避免面板每秒轮询都 spawn 三次。 */
  async refresh(force = false): Promise<FfmpegState> {
    if (this.running) return this.status();
    if (!force && Date.now() - this.checkedAt < 3_000) return this.status();
    if (this.refreshing) {
      await this.refreshing;
      return this.status();
    }
    this.refreshing = this.detectNow().then(() => undefined).finally(() => { this.refreshing = null; });
    await this.refreshing;
    return this.status();
  }

  /** 绕过 `running` 守卫的探测；安装结束后要在任务还没结束时校验结果。 */
  private async detectNow(): Promise<FfmpegDetection> {
    try {
      this.detected = await detectFfmpeg(this.candidates(), this.run);
      if (this.detected.phase === 'ready') this.error = null;
      // 只有自装目录才有「从哪个下载源装的」；共享运行时 / PATH 不是这次装的。
      this.origin = this.detected.source === 'installed' ? readMarker(this.dir())?.origin ?? null : null;
    } catch (err) {
      this.detected = {
        phase: 'absent', version: null, path: null, source: null,
        missing: [...FFMPEG_EXES], detail: err instanceof Error ? err.message : String(err),
      };
    }
    this.checkedAt = Date.now();
    return this.detected;
  }

  cancel(): void {
    this.abort?.abort();
  }

  /** 已完整可用就直接返回 true；否则下载、解压、跑一次 `-version` 校验。 */
  ensure(): Promise<boolean> {
    if (this.running) return this.running;
    this.error = null;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.running = (async () => {
      await this.refresh(true);
      if (this.detected.phase === 'ready') return true;
      await this.work(signal);
      const after = await this.detectNow();
      if (after.phase !== 'ready') {
        const why = after.detail ?? after.missing.join(' / ');
        throw new Error(`ffmpeg 装好了但校验没通过：${why}`);
      }
      this.opts.log?.info('ffmpeg 已装好', { dir: this.dir(), version: this.detected.version, origin: this.origin });
      return true;
    })().catch((err: unknown) => {
      this.error = signal.aborted ? '已取消' : err instanceof Error ? err.message : String(err);
      return false;
    }).finally(() => {
      this.running = null;
      this.abort = null;
    });
    return this.running;
  }

  private async work(signal: AbortSignal): Promise<void> {
    const target = this.dir();
    const parent = dirname(target);
    const partial = join(parent, `${basename(target)}.partial`);
    const extractDir = join(partial, 'extract');
    const staging = join(parent, `${basename(target)}.staging`);
    mkdirSync(partial, { recursive: true });
    rmSync(extractDir, { recursive: true, force: true });
    mkdirSync(extractDir, { recursive: true });
    rmSync(staging, { recursive: true, force: true });
    const archive = join(partial, this.asset.file);
    try {
      this.detail = '正在下载 ffmpeg';
      this.done = Math.min(sizeOf(archive), this.asset.bytes);
      this.origin = await downloadFfmpeg(
        this.asset, archive, (bytes) => { this.done = bytes; }, signal, this.opts.log,
      );

      if (signal.aborted) throw new Error('已取消');
      this.detail = '正在校验压缩包';
      assertZipSafe(archive);

      this.detail = '正在解压';
      await extract(archive, extractDir);
      const found = findExes(extractDir);
      const missing = FFMPEG_EXES.filter((name) => !found[name]);
      if (missing.length) throw new Error(`压缩包里缺少 ${missing.join(' / ')}`);

      this.detail = '正在校验可执行文件';
      for (const name of FFMPEG_EXES) {
        const result = await this.run(found[name]!);
        if (!result.ok) throw new Error(`${name} 无法执行：${result.detail ?? '未知原因'}`);
      }

      // 解压目录里的路径必须落在临时目录内（双保险，正常 zip 不会触发）。
      const root = resolve(extractDir) + sep;
      for (const name of FFMPEG_EXES) {
        if (!resolve(found[name]!).startsWith(root)) throw new Error(`压缩包解出的 ${name} 不在临时目录内`);
      }
      this.detail = '正在安装';
      mkdirSync(staging, { recursive: true });
      for (const name of FFMPEG_EXES) {
        const dest = join(staging, name);
        rmSync(dest, { force: true });
        renameSync(found[name]!, dest);
      }
      const marker: FfmpegMarker = {
        build: FFMPEG_PIN.build,
        version: FFMPEG_PIN.version,
        file: this.asset.file,
        origin: this.origin,
      };
      writeFileSync(join(staging, MARKER_FILE), JSON.stringify(marker, null, 2));
      removeDirSafe(target);
      mkdirSync(parent, { recursive: true });
      renameSync(staging, target);
      rmSync(partial, { recursive: true, force: true });
    } catch (err) {
      rmSync(extractDir, { recursive: true, force: true });
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }
}
