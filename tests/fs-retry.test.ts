import { describe, expect, it } from 'vitest';
import { REPLACE_RETRY_DELAYS_MS, fileLockMessage, isFileLockError, replaceFileSync } from '../src/fs-retry.ts';

function lockError(code = 'EBUSY'): NodeJS.ErrnoException {
  const err = new Error('locked') as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('覆盖写入重试（issue #5）', () => {
  it('识别占用类错误码；其他错误不当作占用', () => {
    for (const code of ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']) expect(isFileLockError(lockError(code))).toBe(true);
    expect(isFileLockError(lockError('ENOENT'))).toBe(false);
    expect(isFileLockError(null)).toBe(false);
    expect(fileLockMessage('C:/x/out.wav')).toContain('正在播放或被其它程序占用');
  });

  it('前几次被占用时按退避重试，成功后不再删除目标', () => {
    const sleeps: number[] = [];
    let calls = 0;
    let removed = 0;
    let renamed = false;
    replaceFileSync('tmp', 'target', {
      rename: () => {
        calls += 1;
        if (calls < 3) throw lockError();
        renamed = true;
      },
      remove: () => { removed += 1; },
      sleep: (ms) => { sleeps.push(ms); },
    });
    expect(renamed).toBe(true);
    expect(calls).toBe(3);
    expect(removed).toBe(2);
    expect(sleeps).toEqual(REPLACE_RETRY_DELAYS_MS.slice(0, 2));
  });

  it('一直占用时用尽重试并给出可读的文件占用提示', () => {
    const sleeps: number[] = [];
    let calls = 0;
    expect(() => replaceFileSync('tmp', 'C:/session/vocals/conv.wav', {
      rename: () => { calls += 1; throw lockError('EPERM'); },
      remove: () => undefined,
      sleep: (ms) => { sleeps.push(ms); },
    })).toThrow(/无法写入 C:\/session\/vocals\/conv\.wav：文件可能正在播放或被其它程序占用/);
    expect(calls).toBe(REPLACE_RETRY_DELAYS_MS.length + 1);
    expect(sleeps).toEqual([...REPLACE_RETRY_DELAYS_MS]);
  });

  it('非占用错误立即抛出原错误，不浪费时间重试', () => {
    let calls = 0;
    const original = lockError('ENOENT');
    expect(() => replaceFileSync('tmp', 'target', {
      rename: () => { calls += 1; throw original; },
      remove: () => undefined,
      sleep: () => undefined,
    })).toThrow(original);
    expect(calls).toBe(1);
  });
});
