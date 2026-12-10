import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { publishFfmpeg, resolveToken, rewritePin, versionOf } from '../scripts/ffmpeg-publish.mts';
import { FFMPEG_PIN } from '../src/ffmpeg.ts';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'rvc-ffmpeg-publish-'));
  roots.push(dir);
  return dir;
};

/** 在临时目录里造一个 `.../.modelscope/credentials/git_token`，绝不碰真实用户凭据。 */
function writeHomeToken(home: string, content: string): void {
  const dir = join(home, '.modelscope', 'credentials');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'git_token'), content);
}

/** 模拟 `MODELSCOPE_CREDENTIALS_PATH` 指向的目录。 */
function writePathToken(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'git_token'), content);
}

interface Call { method: string; url: string }

/** 假 fetch：Release 元数据 + zip 下载；任何写请求都记下来，dry-run 测试据此断言。 */
function fakeFetch(zip: Buffer, calls: Call[]): typeof fetch {
  const build = 'autobuild-2026-12-10-01-02';
  const name = 'ffmpeg-N-999999-g0123abcd-win64-gpl.zip';
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ method: init?.method ?? 'GET', url });
    if (url.includes('/releases/tags/')) {
      return new Response(JSON.stringify({
        tag_name: build,
        assets: [{ name, browser_download_url: `https://github.com/BtbN/FFmpeg-Builds/releases/download/${build}/${name}`, size: zip.length }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.endsWith(`/${name}`)) {
      return new Response(Uint8Array.from(zip), { status: 200, headers: { 'content-length': String(zip.length) } });
    }
    return new Response('unexpected', { status: 500 });
  };
  return impl as typeof fetch;
}

describe('ffmpeg:publish', () => {
  it('--dry-run 只下载与算哈希，不写远端、不改代码', async () => {
    const zip = Buffer.from('fake-ffmpeg-zip');
    const calls: Call[] = [];
    const result = await publishFfmpeg({
      build: 'autobuild-2026-12-10-01-02',
      dryRun: true,
      // 环境变量与本地登录态都没有：dry-run 不需要凭据，照样能跑。
      env: { MODELSCOPE_CREDENTIALS_PATH: tempDir() },
      homeDir: tempDir(),
      fetchImpl: fakeFetch(zip, calls),
      workDir: tempDir(),
      log: () => {},
    });
    expect(result.uploaded).toBe(false);
    expect(result.rewritten).toBe(false);
    expect(result.pin).toMatchObject({
      build: 'autobuild-2026-12-10-01-02',
      version: 'N-999999-g0123abcd',
      file: 'ffmpeg-N-999999-g0123abcd-win64-gpl.zip',
      bytes: zip.length,
      sha256: createHash('sha256').update(zip).digest('hex'),
    });
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);
    expect(calls.every((call) => call.url.startsWith('https://'))).toBe(true);
  });

  it('非 dry-run 两条凭据路径都没有时才报错，且不发起下载', async () => {
    const calls: Call[] = [];
    await expect(publishFfmpeg({
      build: 'autobuild-2026-12-10-01-02',
      env: { MODELSCOPE_CREDENTIALS_PATH: tempDir() },
      homeDir: tempDir(),
      fetchImpl: fakeFetch(Buffer.from('zip'), calls),
      workDir: tempDir(),
      log: () => {},
    })).rejects.toThrow(/MODELSCOPE_API_TOKEN[\s\S]*modelscope login/);
    expect(calls).toHaveLength(0);
  });

  it('从文件名取版本号，并只改写 FFMPEG_PIN 块', () => {
    expect(versionOf('ffmpeg-N-129746-g840e827cc0-win64-gpl.zip')).toBe('N-129746-g840e827cc0');
    const source = [
      'export const FFMPEG_PIN: FfmpegPin = {',
      "  build: 'old-build',",
      "  version: 'N-1',",
      "  file: 'old.zip',",
      '  bytes: 1,',
      "  sha256: 'old',",
      '};',
      '',
      "const OTHER = 'unchanged';",
    ].join('\n');
    const next = rewritePin(source, {
      build: 'autobuild-2026-12-10-01-02',
      version: 'N-999999-g0123abcd',
      file: 'ffmpeg-N-999999-g0123abcd-win64-gpl.zip',
      bytes: 206_102_648,
      sha256: 'abc123',
    });
    expect(next).toContain("build: 'autobuild-2026-12-10-01-02'");
    expect(next).toContain("version: 'N-999999-g0123abcd'");
    expect(next).toContain("file: 'ffmpeg-N-999999-g0123abcd-win64-gpl.zip'");
    expect(next).toContain('bytes: 206_102_648');
    expect(next).toContain("sha256: 'abc123'");
    expect(next).toContain("const OTHER = 'unchanged';");
    // 仓库里的钉值仍是完整哈希：发布脚本不会把常量块改坏。
    expect(FFMPEG_PIN.sha256).toHaveLength(64);
  });
});

describe('魔搭凭据解析（只读临时目录，不碰真实用户凭据）', () => {
  it('显式参数优先，其次是环境变量（压过本地文件）', () => {
    const pathDir = tempDir();
    writePathToken(pathDir, 'path-token');
    const home = tempDir();
    writeHomeToken(home, 'home-token');
    const env = { MODELSCOPE_API_TOKEN: ' env-token\n', MODELSCOPE_CREDENTIALS_PATH: pathDir };

    expect(resolveToken({ explicit: 'explicit-token', env, homeDir: home }))
      .toMatchObject({ token: 'explicit-token', source: 'argument' });
    expect(resolveToken({ env, homeDir: home }))
      .toMatchObject({ token: 'env-token', source: 'env' });
  });

  it('环境变量缺失时读 MODELSCOPE_CREDENTIALS_PATH 下的 git_token', () => {
    const pathDir = tempDir();
    writePathToken(pathDir, 'path-token\n');
    const home = tempDir();
    writeHomeToken(home, 'home-token');

    expect(resolveToken({ env: { MODELSCOPE_CREDENTIALS_PATH: pathDir }, homeDir: home }))
      .toMatchObject({ token: 'path-token', source: 'credentials-path' });
  });

  it('没有 MODELSCOPE_CREDENTIALS_PATH 时读默认的 ~/.modelscope/credentials/git_token', () => {
    const home = tempDir();
    writeHomeToken(home, 'home-token');

    expect(resolveToken({ env: {}, homeDir: home }))
      .toMatchObject({ token: 'home-token', source: 'login' });
  });

  it('空文件视为没有，继续回退；全都为空才返回 null', () => {
    const pathDir = tempDir();
    writePathToken(pathDir, '  \n');
    const home = tempDir();
    writeHomeToken(home, 'home-token');
    expect(resolveToken({ env: { MODELSCOPE_CREDENTIALS_PATH: pathDir }, homeDir: home }))
      .toMatchObject({ token: 'home-token', source: 'login' });

    expect(resolveToken({
      env: { MODELSCOPE_CREDENTIALS_PATH: tempDir() },
      homeDir: tempDir(),
    })).toBeNull();
  });
});
