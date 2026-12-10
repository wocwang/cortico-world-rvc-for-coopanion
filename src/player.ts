/**
 * 翻唱库的本机播放：交给外部的 ffplay 子进程，宿主进程里不加载任何原生音频模块。
 *
 * 为什么不再用 audify：Coopanion 的多个 World 跑在同一个 Electron 主进程里，RVC 与
 * GPT-SoVITS 各自带了一份 `audify.node`；第二份被 require 时，N-API 注册同一个
 * environment cleanup hook 会断言失败（`hooks.cc:181 result.second`），整个进程
 * exit 134，桌宠随即重启。播放器改成独立进程后，它自己退出也只影响这一首歌。
 *
 * mp3 等格式仍先用 ffmpeg 转成临时 PCM16 WAV；ffplay 进程起来并过了短暂观察窗口
 * 后才回执。再点歌直接 kill 旧进程，队列里没播的部分丢掉。
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import type { Logger } from 'cortico/core/types.ts';
import { clampVolume } from './config.ts';
import { resolveFfmpegBins } from './ffmpeg.ts';
import { parseWav, type WavInfo } from './wav.ts';

const STREAM_NAME = 'cortico-world-rvc';
const HEADER_BYTES = 256 * 1024;
/** ffplay 起来后先看这么久：立即非零退出（坏文件 / 没有声卡）要当场报出来。 */
const START_GRACE_MS = 250;
const STDERR_LIMIT = 4000;

/** 可注入的 spawn，单测用来避免真的调起播放器。 */
export type SpawnLike = (
  command: string,
  args: string[],
  options: { windowsHide?: boolean; stdio?: ['ignore', 'ignore', 'pipe'] },
) => ChildProcess;

export interface SongPlayer {
  /** 停下当前歌曲（关掉播放器进程）。 */
  stop(): void;
  /**
   * 从头播放一个音频；播放器进程确认启动后返回。
   * `onEnded` 在自然播完、被 stop() 或 close() 停掉时各调用一次，用来更新「播放中」状态。
   */
  playFile(
    path: string,
    hooks?: { onEnded?: () => void },
  ): Promise<{ durationSec: number; info: WavInfo }>;
  /** 调整音量 0..100；正在播放时会在原位置重开，立即生效。 */
  setVolume(volume: number): void;
  /** 停播并释放资源。 */
  close(): void;
}

export interface PlayerOptions {
  /** ffmpeg 可执行文件；显式给了就优先，否则从 `ffmpegDirs` 或 PATH 解析。 */
  ffmpeg?: string;
  /** ffplay 可执行文件；显式给了就优先，否则从 `ffmpegDirs` 或 PATH 解析。 */
  ffplay?: string;
  /** 先找这些目录里的三件套（自装目录、共享运行时 runtime），找不到再回退 PATH。 */
  ffmpegDirs?: readonly string[];
  /** 单测注入；默认 node:child_process.spawn。 */
  spawn?: SpawnLike;
  /** 启动观察窗口；默认 250 ms。 */
  startGraceMs?: number;
}

/** 把浏览器能播、ffplay 播不了的格式转成临时 WAV；用完删目录。 */
function convertToWav(input: string, output: string, ffmpeg: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      ffmpeg,
      ['-nostdin', '-y', '-i', input, '-vn', '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', output],
      { windowsHide: true, timeout: 120_000 },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
        const tail = String(stderr || err.message).trim().split(/\r?\n/).slice(-1)[0] ?? '';
        reject(new Error(missing
          ? `ffmpeg 不可用，无法把 ${extname(input) || '这个格式'} 转成 WAV；请安装 ffmpeg 并加入 PATH（见 README「ffmpeg」）`
          : `ffmpeg 转换失败：${tail}`));
      },
    );
  });
}

function removeTemp(dir: string | null, retries = 1): void {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 还在播或已删 */ }
  // Windows 上播放器可能还捏着文件句柄；下一轮再试一次，别留垃圾目录。
  if (retries > 0 && existsSync(dir)) {
    const timer = setTimeout(() => removeTemp(dir, retries - 1), 1_000);
    timer.unref?.();
  }
}

const tailOf = (text: string): string =>
  String(text || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join(' ').slice(0, 400);

/** ffplay 子进程播放器：一个进程一首歌，stop() 直接杀掉。 */
export class FfplayPlayer implements SongPlayer {
  private generation = 0;
  private child: ChildProcess | null = null;
  /** mp3 等转出来的临时 WAV 目录；停播或播完时删。 */
  private tempDir: string | null = null;
  /** 当前这一首结束时通知 World；自然播完、stop()/close() 都会调用一次。 */
  private endHandler: (() => void) | null = null;
  /** 播放音量 0..100；ffplay 启动参数，改音量时在原位置重开。 */
  private volume = 100;
  /** 音量滑杆连续变化时只重开一次。 */
  private volumeTimer: NodeJS.Timeout | undefined;
  /** 正在播的这首歌：路径、已播时长、起点与总时长，音量变化时据此恢复。 */
  private current: { path: string; offsetSec: number; startedAt: number; durationSec: number } | null = null;

  constructor(
    private readonly log: Logger,
    private readonly opts: PlayerOptions = {},
  ) {}

  /** 每次播放现解析：一键安装把 ffmpeg 装进运行时目录后，不用重建播放器。 */
  private bins(): { ffmpeg: string; ffplay: string } {
    const resolved = resolveFfmpegBins(this.opts.ffmpegDirs ?? []);
    return {
      ffmpeg: this.opts.ffmpeg ?? resolved.ffmpeg,
      ffplay: this.opts.ffplay ?? resolved.ffplay,
    };
  }

  stop(): void {
    this.generation += 1;
    if (this.volumeTimer) {
      clearTimeout(this.volumeTimer);
      this.volumeTimer = undefined;
    }
    this.current = null;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.kill(); } catch { /* 已经退出 */ }
    }
    const temp = this.tempDir;
    this.tempDir = null;
    removeTemp(temp);
    const end = this.endHandler;
    this.endHandler = null;
    end?.();
  }

  close(): void {
    this.stop();
  }

  /** 音量立即生效：正在播时在原位置重开一版（约 0.2–0.5 秒），不打断播放状态。 */
  setVolume(volume: number): void {
    const next = clampVolume(volume);
    if (next === this.volume) return;
    this.volume = next;
    if (!this.current || !this.child) return;
    if (this.volumeTimer) clearTimeout(this.volumeTimer);
    this.volumeTimer = setTimeout(() => {
      this.volumeTimer = undefined;
      void this.restartAtCurrent();
    }, 120);
    this.volumeTimer.unref?.();
  }

  /** 把当前歌从已播位置重新拉起来，带上新音量；旧进程的 exit 不再上报结束。 */
  private async restartAtCurrent(): Promise<void> {
    const current = this.current;
    if (!current || !this.child) return;
    const elapsed = current.offsetSec + (Date.now() - current.startedAt) / 1000;
    if (elapsed >= current.durationSec) return;
    const old = this.child;
    this.child = null;
    try { old.kill(); } catch { /* 已经退出 */ }
    const stderr = { text: '' };
    let child: ChildProcess;
    try {
      child = await this.start(current.path, stderr, elapsed);
    } catch (err) {
      this.log.warn('RVC 播放音量调整失败', { err: err instanceof Error ? err.message : String(err) });
      this.current = null;
      const end = this.endHandler;
      this.endHandler = null;
      end?.();
      return;
    }
    if (this.current !== current) {
      try { child.kill(); } catch { /* 已经退出 */ }
      return;
    }
    this.child = child;
    current.offsetSec = elapsed;
    current.startedAt = Date.now();
    this.wireExit(child, stderr);
  }

  async playFile(
    path: string,
    hooks: { onEnded?: () => void } = {},
  ): Promise<{ durationSec: number; info: WavInfo }> {
    this.stop();
    const generation = this.generation;
    // 库里的翻唱一般是 mp3：先用 ffmpeg 转成临时 WAV，播完/停播时删掉临时目录。
    let playPath = path;
    let tempDir: string | null = null;
    if (extname(path).toLowerCase() !== '.wav') {
      tempDir = mkdtempSync(join(tmpdir(), 'rvc-play-'));
      playPath = join(tempDir, 'song.wav');
      try {
        await convertToWav(path, playPath, this.bins().ffmpeg);
      } catch (err) {
        removeTemp(tempDir);
        throw err;
      }
      if (generation !== this.generation) {
        removeTemp(tempDir);
        throw new Error('播放已取消');
      }
    }
    const size = statSync(playPath).size;
    const fd = openSync(playPath, 'r');
    let info: WavInfo | null = null;
    try {
      const head = Buffer.alloc(Math.min(HEADER_BYTES, size));
      readSync(fd, head, 0, head.length, 0);
      info = parseWav(head);
    } catch (err) {
      closeSync(fd);
      removeTemp(tempDir);
      throw err;
    }
    closeSync(fd);
    if (!info || info.dataStart > size) {
      removeTemp(tempDir);
      throw new Error('不是合法的 WAV 文件');
    }
    if (info.audioFormat !== 1 || info.bitsPerSample !== 16) {
      removeTemp(tempDir);
      throw new Error('只支持 16-bit PCM WAV');
    }
    if (info.channels !== 1 && info.channels !== 2) {
      removeTemp(tempDir);
      throw new Error(`只支持 1 / 2 声道，这个文件是 ${info.channels} 声道`);
    }

    const stderr = { text: '' };
    let child: ChildProcess;
    try {
      child = await this.start(playPath, stderr);
    } catch (err) {
      removeTemp(tempDir);
      throw err;
    }
    if (generation !== this.generation) {
      try { child.kill(); } catch { /* 已经退出 */ }
      removeTemp(tempDir);
      throw new Error('播放已取消');
    }
    this.child = child;
    this.tempDir = tempDir;
    this.endHandler = hooks.onEnded ?? null;
    this.current = { path: playPath, offsetSec: 0, startedAt: Date.now(), durationSec: info.durationSec };
    this.wireExit(child, stderr);
    return { durationSec: info.durationSec, info };
  }

  /** 当前这一首的进程退出：清临时目录并通知 World；被新歌/重开顶掉的旧进程不再上报。 */
  private wireExit(child: ChildProcess, stderr: { text: string }): void {
    child.once('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const temp = this.tempDir;
      this.tempDir = null;
      this.current = null;
      removeTemp(temp);
      if (code !== null && code !== 0) {
        this.log.warn('RVC 翻唱播放中断', { code, signal, err: tailOf(stderr.text) });
      }
      const end = this.endHandler;
      this.endHandler = null;
      end?.();
    });
  }

  /** 调起 ffplay 并等它确认启动；坏文件 / 没声卡会在观察窗口内直接报错。 */
  private start(file: string, stderr: { text: string }, offsetSec = 0): Promise<ChildProcess> {
    const spawnFn: SpawnLike = this.opts.spawn ?? (spawn as SpawnLike);
    const bin = this.bins().ffplay;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nodisp', '-autoexit',
      '-volume', String(this.volume),
    ];
    // 音量变化时从已播位置重开；-ss 放在 -i 前是输入 seek，WAV 上很快。
    if (offsetSec > 0) args.push('-ss', offsetSec.toFixed(3));
    args.push('-i', file);
    const child = spawnFn(
      bin,
      args,
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.text.length < STDERR_LIMIT) stderr.text += String(chunk);
    });
    child.on('error', (err: Error) => {
      // 启动阶段的错误由下面的 Promise 回执；运行期再出错只记日志，别往外抛。
      if (this.child === child) this.log.warn('RVC 播放器出错', { err: err.message });
    });
    return new Promise<ChildProcess>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(child);
      };
      child.once('error', (err: NodeJS.ErrnoException) => {
        const missing = err.code === 'ENOENT';
        finish(new Error(missing
          ? `ffplay 不可用（找不到 ${bin}），无法播放；请安装完整版 ffmpeg（含 ffplay）并加入 PATH（见 README「ffmpeg」）`
          : `启动 ${STREAM_NAME} 播放器失败：${err.message}`));
      });
      child.once('spawn', () => {
        const timer = setTimeout(() => {
          if (settled) return;
          const code = child.exitCode;
          if (code !== null && code !== 0) {
            finish(new Error(`ffplay 启动后立即退出（code ${code}）：${tailOf(stderr.text) || '没有输出'}`));
            return;
          }
          finish();
        }, Math.max(0, this.opts.startGraceMs ?? START_GRACE_MS));
        timer.unref?.();
      });
    });
  }
}

/** 兼容旧名字：World 里一直叫 BackgroundSongPlayer。 */
export const BackgroundSongPlayer = FfplayPlayer;
