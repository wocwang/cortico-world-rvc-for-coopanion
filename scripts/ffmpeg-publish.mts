/**
 * 把魔搭上的 ffmpeg 副本更新到最新（或指定）BtbN 构建。
 *
 * 用法：
 *   pnpm ffmpeg:publish                 # 取 BtbN 最新的 autobuild，下载 → 校验 → 上传魔搭 → 改常量
 *   pnpm ffmpeg:publish --build autobuild-2026-12-09-12-43
 *   pnpm ffmpeg:publish --dry-run       # 只下载与算哈希，不上传、不改代码
 *
 * 凭据解析顺序：显式参数 → 环境变量 `MODELSCOPE_API_TOKEN` → `MODELSCOPE_CREDENTIALS_PATH`
 * 下的 `git_token` → `~/.modelscope/credentials/git_token`（`modelscope login` 的落盘位置）。
 * 任何情况下都不写仓库、不打印 token；日志只说用的是环境变量还是本地登录态。
 * 上传路径与 `src/catalog.ts` 里的自有魔搭仓库一致：`ffmpeg/<zip>`。
 *
 * 本脚本不参与运行时；app 启动时不会自动调用它，只有手动执行才会更新魔搭副本。
 */
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MODELSCOPE_REPO } from '../src/catalog.ts';
import type { FfmpegPin } from '../src/ffmpeg.ts';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CONSTANTS_FILE = join(REPO_ROOT, 'src', 'ffmpeg.ts');
const GITHUB_API = 'https://api.github.com/repos/BtbN/FFmpeg-Builds';
const MODELSCOPE_ENDPOINT = 'https://www.modelscope.cn';
const ASSET_NAME = /^ffmpeg-(?<version>N-\d+-g[0-9a-f]+)-win64-gpl\.zip$/;

export interface PublishOptions {
  /** 指定 BtbN autobuild 标签；不填取最新一个。 */
  build?: string;
  /** 只下载与算哈希，不上传、不改代码。 */
  dryRun?: boolean;
  /** 显式 token；预留给将来的 `--token`，优先于环境变量与本地登录态。 */
  token?: string;
  env?: NodeJS.ProcessEnv;
  /** 用户主目录；单测注入临时目录，避免读到真实 `~/.modelscope` 凭据。 */
  homeDir?: string;
  /** 单测注入；默认全局 fetch。 */
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  /** 单测指定临时目录；默认在系统临时目录建一个。 */
  workDir?: string;
}

export interface PublishResult {
  build: string;
  pin: FfmpegPin;
  /** 上传完成才为 true；dry-run 恒为 false。 */
  uploaded: boolean;
  /** 是否改写了 `src/ffmpeg.ts`。 */
  rewritten: boolean;
}

interface ReleaseAsset { name: string; browser_download_url: string; size?: number }
interface ReleaseInfo { tag_name: string; assets?: ReleaseAsset[] }

const releaseUrl = (build?: string): string => (
  build ? `${GITHUB_API}/releases/tags/${encodeURIComponent(build)}` : `${GITHUB_API}/releases?per_page=20`
);

/** GitHub API 请求头；有 `GITHUB_TOKEN` 就带上，避免匿名限流（不打印）。 */
function githubHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'cortico-rvc-ffmpeg-publish',
  };
  const token = env.GITHUB_TOKEN?.trim();
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

/** 从 GitHub 的 release 响应里挑出 win64 gpl 整包（排除 shared）与 autobuild 标签。 */
export function pickRelease(data: ReleaseInfo | ReleaseInfo[]): { build: string; asset: ReleaseAsset } {
  const list = Array.isArray(data) ? data : [data];
  for (const release of list) {
    const build = release.tag_name;
    if (!build || !build.startsWith('autobuild-')) continue;
    const asset = (release.assets ?? []).find((item) => ASSET_NAME.test(item.name));
    if (asset) return { build, asset };
  }
  throw new Error('BtbN 的 Release 里没有 autobuild-* 的 win64-gpl 整包；可用 --build 指定某个构建');
}

export function versionOf(file: string): string {
  const match = ASSET_NAME.exec(file);
  if (!match?.groups?.version) throw new Error(`文件名不像 BtbN 的 win64-gpl 包：${file}`);
  return match.groups.version;
}

const formatBytes = (bytes: number): string => bytes.toLocaleString('en-US').replace(/,/g, '_');
const byteLabel = (bytes: number): string => `${bytes.toLocaleString('en-US')} 字节 ≈ ${(bytes / 1e6).toFixed(1)} MB`;

async function download(asset: ReleaseAsset, dest: string, fetchImpl: typeof fetch): Promise<{ bytes: number; sha256: string }> {
  const res = await fetchImpl(asset.browser_download_url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载 ${asset.name} 失败：HTTP ${res.status}`);
  const expected = Number(res.headers.get('content-length') ?? asset.size ?? 0);
  const hash = createHash('sha256');
  const out = createWriteStream(dest);
  let bytes = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      const buf = Buffer.from(chunk);
      if (!out.write(buf)) await once(out, 'drain');
      hash.update(buf);
      bytes += buf.length;
    }
  } catch (err) {
    out.destroy();
    throw err;
  }
  await new Promise<void>((done, fail) => {
    out.once('error', fail);
    out.end(() => done());
  });
  if (expected && bytes !== expected) throw new Error(`下载不完整：${bytes} / ${expected} 字节`);
  return { bytes, sha256: hash.digest('hex') };
}

/** 把新的钉值写回 `src/ffmpeg.ts` 的 `FFMPEG_PIN` 块；返回改写后的全文。 */
export function rewritePin(source: string, pin: FfmpegPin): string {
  const block = /(export const FFMPEG_PIN: FfmpegPin = \{[\s\S]*?\n\};)/.exec(source);
  if (!block) throw new Error('src/ffmpeg.ts 里找不到 FFMPEG_PIN 定义块');
  const next = block[1]!
    .replace(/^(\s*)build: .*$/m, (_line, indent: string) => `${indent}build: '${pin.build}',`)
    .replace(/^(\s*)version: .*$/m, (_line, indent: string) => `${indent}version: '${pin.version}',`)
    .replace(/^(\s*)file: .*$/m, (_line, indent: string) => `${indent}file: '${pin.file}',`)
    .replace(/^(\s*)bytes: .*$/m, (_line, indent: string) => `${indent}bytes: ${formatBytes(pin.bytes)},`)
    .replace(/^(\s*)sha256: .*$/m, (_line, indent: string) => `${indent}sha256: '${pin.sha256}',`);
  return source.replace(block[1]!, next);
}

export type TokenSource = 'argument' | 'env' | 'credentials-path' | 'login';

export interface ResolvedToken {
  token: string;
  source: TokenSource;
  /** 只用于日志的说明，不含 token 本身。 */
  label: string;
}

const readTokenFile = (dir: string): string => {
  try { return readFileSync(join(dir, 'git_token'), 'utf8').trim(); } catch { return ''; }
};

/**
 * 按官方优先级解析魔搭写入凭据：显式参数 → `MODELSCOPE_API_TOKEN` →
 * `MODELSCOPE_CREDENTIALS_PATH/git_token` → `~/.modelscope/credentials/git_token`。
 * 文件读出来 `trim()`，空文件视为没有。找不到返回 null；返回值只给调用方，不打印。
 */
export function resolveToken(opts: {
  explicit?: string;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
}): ResolvedToken | null {
  const explicit = opts.explicit?.trim();
  if (explicit) return { token: explicit, source: 'argument', label: '显式参数' };

  const fromEnv = opts.env.MODELSCOPE_API_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: 'env', label: '环境变量 MODELSCOPE_API_TOKEN' };

  const customDir = opts.env.MODELSCOPE_CREDENTIALS_PATH?.trim();
  if (customDir) {
    const token = readTokenFile(customDir);
    if (token) return { token, source: 'credentials-path', label: '本地登录态 MODELSCOPE_CREDENTIALS_PATH' };
  }

  const token = readTokenFile(join(opts.homeDir ?? homedir(), '.modelscope', 'credentials'));
  if (token) return { token, source: 'login', label: '本地登录态 ~/.modelscope/credentials/git_token' };
  return null;
}

interface LfsBatchResponse {
  objects?: Array<{ oid?: string; actions?: { upload?: { href?: string } } }>;
}

/** 魔搭两种身份写法都带上（新版认 Bearer，老接口认 `m_session_id` cookie）；只在内存里，不打印。 */
const authHeaders = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  cookie: `m_session_id=${token}`,
});

const errorText = async (res: Response): Promise<string> => {
  const text = (await res.text()).slice(0, 300);
  return text ? `：${text}` : '';
};

/**
 * 魔搭现在的写入流程（与 modelscope_hub 一致，旧的 `PUT /repo?FilePath=` 会被 CSRF 校验拒掉）：
 * 1. LFS batch 协商，拿到预签名上传地址（内容已存在时没有 href，跳过第 2 步）；
 * 2. 把文件流 PUT 到预签名地址；
 * 3. 提交 commit，把 `ffmpeg/<zip>` 指向这个 blob。
 */
async function upload(
  file: string,
  remotePath: string,
  token: string,
  sha256: string,
  size: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  const batch = await fetchImpl(`${MODELSCOPE_ENDPOINT}/api/v1/repos/models/${MODELSCOPE_REPO}/info/lfs/objects/batch`, {
    method: 'POST',
    headers: {
      ...authHeaders(token),
      'content-type': 'application/json',
      accept: 'application/vnd.git-lfs+json',
      'x-request-id': randomUUID().replace(/-/g, ''),
    },
    body: JSON.stringify({ operation: 'upload', objects: [{ oid: sha256, size }] }),
  });
  if (!batch.ok) throw new Error(`魔搭 LFS 协商失败：HTTP ${batch.status}${await errorText(batch)}`);
  const payload = (await batch.json()) as { Data?: LfsBatchResponse } & LfsBatchResponse;
  const data = payload.Data ?? payload;
  const href = (data.objects ?? []).find((item) => item.oid === sha256)?.actions?.upload?.href;

  if (href) {
    const put = await fetchImpl(href, {
      method: 'PUT',
      headers: {
        ...authHeaders(token),
        'content-length': String(size),
        'x-request-id': randomUUID().replace(/-/g, ''),
      },
      body: createReadStream(file),
      duplex: 'half',
    } as unknown as RequestInit);
    if (!put.ok) throw new Error(`上传魔搭失败：HTTP ${put.status}${await errorText(put)}`);
  }

  const commit = await fetchImpl(`${MODELSCOPE_ENDPOINT}/api/v1/repos/models/${MODELSCOPE_REPO}/commit/master`, {
    method: 'POST',
    headers: { ...authHeaders(token), 'content-type': 'application/json' },
    body: JSON.stringify({
      commit_message: `Upload ${remotePath}`,
      actions: [{ action: 'create', path: remotePath, type: 'lfs', size, sha256, content: '', encoding: '' }],
    }),
  });
  const text = await commit.text();
  let body: { Success?: boolean; success?: boolean } | null = null;
  try { body = JSON.parse(text) as { Success?: boolean; success?: boolean }; } catch { body = null; }
  if (!commit.ok || body?.Success === false || body?.success === false) {
    throw new Error(`提交魔搭失败：HTTP ${commit.status}${text ? `：${text.slice(0, 300)}` : ''}`);
  }
}

function parseArgs(argv: string[]): { build?: string; dryRun: boolean; help: boolean } {
  const result: { build?: string; dryRun: boolean; help: boolean } = { dryRun: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') result.dryRun = true;
    else if (arg === '--help' || arg === '-h') result.help = true;
    else if (arg === '--build') {
      const value = argv[index + 1];
      if (!value) throw new Error('--build 后面要跟一个 autobuild 标签');
      result.build = value;
      index += 1;
    } else if (arg?.startsWith('--build=')) result.build = arg.slice('--build='.length);
    else throw new Error(`不认识的参数：${arg}`);
  }
  return result;
}

const HELP = `把魔搭上的 ffmpeg 副本更新到最新（或指定）BtbN 构建。

用法：
  pnpm ffmpeg:publish [--build <autobuild-...>] [--dry-run]

  --build   指定 BtbN autobuild 标签；不填取最新一个
  --dry-run 只下载与算 SHA-256，不上传、不改代码

凭据：显式参数 → MODELSCOPE_API_TOKEN → MODELSCOPE_CREDENTIALS_PATH/git_token
      → ~/.modelscope/credentials/git_token（modelscope login 的落盘位置）；
      不写入仓库、不打印 token，日志只说明用的是环境变量还是本地登录态。`;

export async function publishFfmpeg(opts: PublishOptions = {}): Promise<PublishResult> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const log = opts.log ?? ((line: string) => console.log(line));
  const dryRun = opts.dryRun === true;

  // dry-run 本来就不上传，完全不解析凭据：本机没登录也能跑。
  const auth = dryRun ? null : resolveToken({ explicit: opts.token, env, homeDir: opts.homeDir });
  if (!dryRun && !auth) {
    throw new Error('缺少魔搭写入凭据：设置环境变量 MODELSCOPE_API_TOKEN，或先运行一次 `modelscope login`（凭据写到 ~/.modelscope/credentials/git_token）；只想下载与校验可加 --dry-run');
  }
  if (auth) log(`凭据：使用${auth.label}`); // 只说明来源，不打印 token

  log(`查询 BtbN 构建：${opts.build ?? '最新 autobuild'}`);
  const releaseRes = await fetchImpl(releaseUrl(opts.build), { headers: githubHeaders(env) });
  if (!releaseRes.ok) throw new Error(`查询 GitHub Release 失败：HTTP ${releaseRes.status}`);
  const release = pickRelease(await releaseRes.json() as ReleaseInfo | ReleaseInfo[]);
  log(`使用构建 ${release.build} / ${release.asset.name}`);

  const work = opts.workDir ?? mkdtempSync(join(tmpdir(), 'rvc-ffmpeg-publish-'));
  const ownWork = !opts.workDir;
  const archive = join(work, release.asset.name);
  try {
    log('正在下载并计算 SHA-256…');
    const { bytes, sha256 } = await download(release.asset, archive, fetchImpl);
    const pin: FfmpegPin = {
      build: release.build,
      version: versionOf(release.asset.name),
      file: release.asset.name,
      bytes,
      sha256,
    };
    log(`文件：${pin.file}`);
    log(`版本：${pin.version}`);
    log(`大小：${byteLabel(pin.bytes)}`);
    log(`SHA-256：${pin.sha256}`);

    if (dryRun) {
      log('dry-run：已下载并校验，不上传、不改代码。');
      return { build: release.build, pin, uploaded: false, rewritten: false };
    }

    const remotePath = `ffmpeg/${pin.file}`;
    log(`正在上传魔搭：${MODELSCOPE_REPO}/${remotePath}`);
    await upload(archive, remotePath, auth!.token, pin.sha256, pin.bytes, fetchImpl);

    const source = readFileSync(CONSTANTS_FILE, 'utf8');
    writeFileSync(CONSTANTS_FILE, rewritePin(source, pin));
    log('已更新 src/ffmpeg.ts 的 FFMPEG_PIN，请连同这个新文件一起提交。');
    return { build: release.build, pin, uploaded: true, rewritten: true };
  } finally {
    if (ownWork) rmSync(work, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(HELP); return; }
  await publishFfmpeg({ build: args.build, dryRun: args.dryRun });
}

const invoked = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href === import.meta.url : false;
if (invoked) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

export type { FfmpegPin };
