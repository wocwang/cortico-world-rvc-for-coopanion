/**
 * 覆盖写入文件时的重试与可读提示（issue #5）。
 *
 * Windows 上目标文件被杀毒软件扫描、资源管理器预览或正在播放的进程短暂占用时，
 * `rename` / `os.replace` 会抛 EPERM / EBUSY；这里做短间隔重试，仍失败时给出明确原因，
 * 而不是把底层 errno 直接甩给用户。
 */
import { renameSync, rmSync } from 'node:fs';

/** 每次重试前的等待毫秒数；总和约 1.3 秒，足够跨过大多数瞬时占用。 */
export const REPLACE_RETRY_DELAYS_MS: readonly number[] = [40, 80, 140, 220, 340, 500];

export interface ReplaceOptions {
  rename?: (from: string, to: string) => void;
  remove?: (path: string) => void;
  sleep?: (ms: number) => void;
}

/** 这些错误码都可能是「目标文件被短暂占用」；其它错误（如目录不存在）不重试。 */
export function isFileLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES' || code === 'ENOTEMPTY';
}

/** 写入失败时的用户可读文案。 */
export function fileLockMessage(target: string): string {
  return `无法写入 ${target}：文件可能正在播放或被其它程序占用，请停止播放 / 关闭占用后重试`;
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 环境不支持 Atomics.wait 时直接继续重试
  }
}

/**
 * 用临时文件覆盖目标文件：先 rename；遇到占用类错误时删除目标再重试（Windows 上
 * 覆盖已有文件失败常见于目标被占用），按 REPLACE_RETRY_DELAYS_MS 逐次退避。
 */
export function replaceFileSync(from: string, to: string, options: ReplaceOptions = {}): void {
  const rename = options.rename ?? renameSync;
  const remove = options.remove ?? ((path: string) => rmSync(path, { force: true }));
  const sleep = options.sleep ?? sleepSync;
  for (let attempt = 0; attempt <= REPLACE_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (!isFileLockError(err)) throw err;
      // 覆盖已有目标失败时，Windows 常常是目标文件本身被读锁定；删掉再改名。
      try {
        remove(to);
      } catch {
        // 删除也失败：继续按退避重试
      }
      const delay = REPLACE_RETRY_DELAYS_MS[Math.min(attempt, REPLACE_RETRY_DELAYS_MS.length - 1)]!;
      if (attempt < REPLACE_RETRY_DELAYS_MS.length) sleep(delay);
    }
  }
  throw new Error(fileLockMessage(to));
}
