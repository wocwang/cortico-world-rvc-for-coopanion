/**
 * B 站：搜索 → 相关度打分 → 取音频流 → 下载。
 *
 * 移植自 `FXYXL/cortico-world-fish-sing` 的 `src/bili.ts`，按本仓库的需要补了
 * 置信度判断、候选列表、412/失效重试与「换下一条候选」。原实现是 MIT 许可：
 *
 * MIT License
 * Copyright (c) 2026 大肥鱼
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * 这套接口实测（2026-10-27）：搜索**不需要 wbi 签名**，带 `buvid3` cookie + 普通 UA
 * 就能 `code:0`；`x/player/playurl?...&fnval=16` 的 `dash.audio[*].baseUrl` 直接能下载
 * （内容一般是 audio/mp4）。不需要登录。
 */
import { writeFile } from 'node:fs/promises';
import {
  isRendition, isSuffixMarker, norm, renditionKinds, songCoreText, songMatchLevel, splitQuery, stripTags, tailAfter, tokensOf,
  type SongMatchLevel,
} from './match.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

/** 一个分 P（`/x/web-interface/view` 的 `pages[]`）。 */
export interface BiliPage {
  cid: number;
  /** 从 1 开始的分 P 序号。 */
  page: number;
  /** 分 P 标题。 */
  part: string;
  durationSec: number;
  /** 这一 P 自己是否也超过 `OVERLONG_SEC`；由 `classifyOverlongHits` 补上。 */
  overlong?: boolean;
}

/** `view` 接口里与选 P 有关的部分。 */
export interface BiliVideoInfo {
  title: string;
  durationSec: number;
  pages: BiliPage[];
}

export interface SearchHit {
  bvid: string;
  title: string;
  author: string;
  durationSec: number;
  play: number;
  score?: number;
  /** 标题与歌名的匹配级别：partial 只表示「标题里包含这个词」，不是同一首歌。 */
  matchLevel?: SongMatchLevel;
  /** 标题里的歌手 / 团体名（从歌名之后的尾巴里认）；认不出就是空串。 */
  artist?: string;
  /**
   * 给模型看的风险标签：partial / bad-title / clickbait / short / missing-qualifier
   * 是硬风险，不应该自动开始；weak-score / rendition-* / artist-conflict /
   * rendition-conflict 是提示，由模型结合对话判断。
   */
  warnings?: string[];
  /** B 站分区名（如「音乐」「演奏」「直播」），用来判断直播 / 器乐。 */
  typename?: string;
  /** 直播状态；>0 多半是直播间。 */
  liveStatus?: number;
  /** 合集 / 多 P 的集数；>1 说明是合集分 P，不是单曲。 */
  episodeCount?: number;
  /**
   * 多 P 合集的分 P 列表。搜索接口不返回分 P 信息，只有时长超阈值的候选才会现查
   * `view` 补齐；`pages.length > 1` 才是分 P 合集。
   */
  pages?: BiliPage[];
  /** 分 P 数（`pages.length`）；仅 >1 时写入。 */
  partCount?: number;
  /** 已选定的分 P 序号（从 1 开始）与对应的 `cid`。 */
  p?: number;
  cid?: number;
  /** 面板搜索用：这条候选是第几级 query 搜出来的（1 起；0 表示直接 BV）。 */
  sourceTier?: number;
}

/** 面板搜索的可排障信息：哪一级命中、用了什么关键词、过滤了多少条。 */
export interface BiliSearchDiag {
  /** 命中的 query 级别：0 = 直接 BV / 链接，1 起 = 分级搜索。 */
  tier: number;
  /** 命中时实际用的搜索词。 */
  keyword: string;
  /** 每一级尝试过的关键词与命中条数，排障用。 */
  attempts: Array<{ tier: number; keyword: string; hits: number; relevant: number }>;
  /** 过滤掉的条数与原因计数。 */
  filtered: number;
  filteredReasons: Record<string, number>;
  /** 被判定为单 P 超长、直接跳过的条数（多 P 合集不计入）。 */
  skippedOverlong?: number;
}

/** 这些警告的候选不允许桌宠自动开始；其余警告只提示模型结合对话判断。 */
const BLOCKING_WARNINGS = new Set(['partial', 'bad-title', 'clickbait', 'short', 'missing-qualifier', 'overlong']);
export function isBlockingWarning(warning: string): boolean {
  return BLOCKING_WARNINGS.has(warning);
}

/**
 * 超过这个时长基本不是单曲，而是合集 / 循环 / 整张专辑。15 分钟比正常流行歌
 * （实测 2.5–7 分钟）宽很多；实测合集与直播回放从 20 分钟起跳，15 分钟能覆盖
 * 2 小时的「音频完整版」，代价是多乐章古典录音（16–18 分钟）也会被标成超长。
 * 这类器乐本来就不适合做翻唱源，面板仍可手动选它。
 */
export const OVERLONG_SEC = 900;
/** 合集 / 完整专辑类标题；只有时长也不短时才当超长信号，避免误伤普通「完整版」。 */
const COLLECTION_TITLE = /合集|合辑|串烧|联唱|歌单|精选|完整版|全集|一小时|\d+\s*小时|整张专辑|全收录|循环/;

/** 时长是硬指标；标题关键词只在本身已经偏长（≥10 分钟）时作为补充信号。 */
export function isOverlong(hit: Pick<SearchHit, 'title' | 'durationSec' | 'partCount'>): boolean {
  // 多 P 合集的总时长是各 P 之和；单 P 是否超长由选择分 P 时逐 P 检查。
  if ((hit.partCount ?? 0) > 1) return false;
  const duration = Number(hit.durationSec) || 0;
  if (duration <= 0) return false;
  if (duration > OVERLONG_SEC) return true;
  return duration >= 600 && COLLECTION_TITLE.test(String(hit.title || ''));
}

/** 标题里出现就重罚的词：教程、伴奏、直播回放……（合集类词单独处理，多 P 合集要用到）。 */
const BAD_TITLE_BASE =
  /教程|教学|谱|翻弹|指弹|钢琴|吉他|架子鼓|纯音乐|伴奏|消音|卡拉ok|ktv|直播|录播|reaction|解说|舞蹈|手书|试听|片段|切片|音频预览/;
/** 合集类词：单 P 超长时是坏信号，多 P 合集里反而是正常描述。 */
const BAD_TITLE_COLLECTION = /合集|串烧|一小时|10小时|循环/;
const BAD_TITLE = new RegExp(`${BAD_TITLE_BASE.source}|${BAD_TITLE_COLLECTION.source}`);

/** 多 P 合集不因标题里的「合集 / 串烧 / 循环」被判成坏标题，但器乐 / 教程等仍然算。 */
function badTitleRe(hit: Pick<SearchHit, 'title' | 'partCount'>): RegExp {
  return (hit.partCount ?? 0) > 1 ? BAD_TITLE_BASE : BAD_TITLE;
}
const GOOD_TITLE = /官方|mv|原唱|原版|纯享|收藏级|高音质|无损|完整版|歌词|无损音质|hi-?res/i;
/** 标题党：自称「这才是原版」的搬运，不能靠 GOOD_TITLE 加分压过真目标。 */
const CLICKBAIT_TITLE = /这才是|不是原版|伪原版|盗版|搬运|补档|全网首发|震惊/;

export type BiliReason = 'ok' | 'no-result' | 'weak-match' | 'partial' | 'version' | 'ambiguous';

export interface BiliPick {
  /**
   * 面板「一键翻唱」用的脚本建议。桌宠 `rvc_sing` 只把它当提示，
   * 最终是否开始由模型结合对话和候选上的 `warnings` 判断。
   */
  confident: boolean;
  reason: BiliReason;
  /** 按相关度倒序的候选（最多 `limit` 条），每条带 `matchLevel` 与 `warnings`。 */
  candidates: SearchHit[];
  /** 面板搜索的排障信息；老调用方不传也不影响。 */
  diag?: BiliSearchDiag;
  /** 被判定为单 P 超长、直接跳过的条数（多 P 合集不计入）。 */
  skippedOverlong?: number;
}

export interface BiliAudio {
  url: string;
  mime: string;
  title: string;
  author: string;
  durationSec: number;
}

export interface DownloadedAudio extends BiliAudio {
  bytes: number;
}

/** 真实实现与测试替身共用的一套接口。 */
export interface BiliClient {
  search(keyword: string, limit?: number): Promise<SearchHit[]>;
  /** 下载到 `dest`；内部会重取 playurl、对 412/失效做重试。传 `cid` 只下那一分 P。 */
  fetch(bvid: string, dest: string, maxBytes: number, opts?: { cid?: number }): Promise<DownloadedAudio>;
  /** 取分 P 信息；测试替身可以不实现，此时不区分多 P / 单 P。 */
  view?(bvid: string): Promise<BiliVideoInfo>;
}

export function isBvid(text: string): boolean {
  return /^BV[0-9A-Za-z]{10}$/.test(text.trim());
}

/** 从任意文本里抠 BV 号（支持整条链接）。 */
export function extractBvid(text: string): string | null {
  const m = /(BV[0-9A-Za-z]{10})/.exec(text || '');
  return m ? m[1] : null;
}

function durationToSec(text: string): number {
  const parts = String(text || '').split(':').map((x) => Number(x) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

/** 视频标题里与曲名无关的制作 / 画质 / 宣传词；保留翻唱、现场、伴奏这类版本信息。 */
const TITLE_NOISE =
  /(?:百万录音棚|顶级录音棚|专业录音棚|录音棚|官方版|官方|动态歌词|歌词版|完整版|纯享|收藏级|超清画质|超清|高清|画质|音质|中文字幕|双语字幕|字幕|附歌词|带歌词|4k修复|ai修复|修复版|重制版|母带|正版|无损音质|无损|高音质|60帧|120帧)|\b(?:4k|8k|1080p?|720p?|2160p?|hdr|hi-?res|mv|music\s*video|60fps|120fps)\b/gi;

/**
 * 把 B 站视频标题洗成可当曲名 / 入库标题的名字：
 * 去掉【】（）里的画质与宣传词、书名号、话题标签和常见的制作词，保留歌名、歌手与版本。
 */
export function songTitleFromBili(title: string): string {
  let text = stripTags(title)
    .replace(/[【\[（(]/g, ' ')
    .replace(/[】\]）)]/g, ' ')
    .replace(/[《》「」『』]/g, '')
    .replace(/#[^\s#]+/g, ' ')
    .replace(TITLE_NOISE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  text = text.replace(/^[\s\-–—·|｜:：,，、_]+|[\s\-–—·|｜:：,，、_]+$/g, '').trim();
  return text.replace(/(?:\s*[-–—·|｜:：,，、_]\s*){2,}/g, ' ').replace(/\s+/g, ' ').trim();
}

async function jsonGet<T>(url: string, extra: Record<string, string> = {}): Promise<T> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...extra },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

export type SearchOrder = 'default' | 'click' | 'pubdate';

/** B 站的排序参数：默认综合；找冷门女声翻唱时「按播放」往往比综合靠谱。 */
const ORDER_PARAM: Record<SearchOrder, string> = {
  default: 'totalrank',
  click: 'click',
  pubdate: 'pubdate',
};

/** `buvid3` 进程内缓存 30 分钟：搜索接口带上它风控轻一些。 */
let buvidCache: { value: string; at: number } | null = null;

async function buvid3(): Promise<string> {
  if (buvidCache && Date.now() - buvidCache.at < 30 * 60_000) return buvidCache.value;
  try {
    const spi = await jsonGet<{ data?: { b_3?: string } }>('https://api.bilibili.com/x/frontend/finger/spi');
    const value = spi?.data?.b_3 ?? '';
    if (value) buvidCache = { value, at: Date.now() };
    return value;
  } catch {
    // 拿不到就裸搜，风控会更凶，但不是硬失败。
    return '';
  }
}

export async function searchBili(
  keyword: string,
  limit = 20,
  order: SearchOrder = 'default',
): Promise<SearchHit[]> {
  const want = keyword.trim();
  if (!want) return [];
  const buvid = await buvid3();
  const ord = ORDER_PARAM[order] ?? ORDER_PARAM.default;
  const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&page=1&order=${ord}&keyword=${encodeURIComponent(want)}`;
  const data = await jsonGet<{ code: number; message?: string; data?: { result?: unknown[] } }>(
    url,
    buvid ? { Cookie: `buvid3=${buvid}` } : {},
  );
  if (data.code !== 0) throw new Error(`B 站搜索返回 code=${data.code} ${data.message ?? ''}`.trim());
  const rows = (data.data?.result ?? []) as Record<string, unknown>[];
  return rows
    .filter((r) => typeof r.bvid === 'string')
    .slice(0, limit)
    .map((r) => {
      const typename = typeof r.typename === 'string' ? r.typename : undefined;
      const episodeCount = Number.parseInt(String(r.episode_count_text ?? ''), 10);
      return {
        bvid: String(r.bvid),
        title: stripTags(String(r.title ?? '')),
        author: String((r.author as string) ?? ''),
        durationSec: durationToSec(String(r.duration ?? '')),
        play: Number(r.play ?? 0) || 0,
        ...(typename ? { typename } : {}),
        ...(Number(r.live_status) > 0 ? { liveStatus: Number(r.live_status) } : {}),
        ...(Number.isFinite(episodeCount) && episodeCount > 1 ? { episodeCount } : {}),
      };
    });
}

/** 取视频信息与分 P 列表（`/x/web-interface/view`）。 */
export async function videoInfoOf(bvid: string): Promise<BiliVideoInfo> {
  const view = await jsonGet<{
    code: number;
    message?: string;
    data?: {
      title?: string;
      duration?: number;
      pages?: Array<{ cid?: number; page?: number; part?: string; duration?: number }>;
    };
  }>(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  if (view.code !== 0 || !view.data) throw new Error(`取视频信息失败 code=${view.code} ${view.message ?? ''}`.trim());
  const pages = (view.data.pages ?? [])
    .filter((page) => Number(page.cid) > 0)
    .map((page) => ({
      cid: Number(page.cid),
      page: Number(page.page) || 0,
      part: String(page.part ?? ''),
      durationSec: Number(page.duration) || 0,
    }));
  return {
    title: String(view.data.title ?? ''),
    durationSec: Number(view.data.duration) || 0,
    pages,
  };
}

/** 查 `view` 的并发数与间隔：只查超长候选，几条而已，别把风控惹毛。 */
const VIEW_CONCURRENCY = 3;
const VIEW_SPACING_MS = 250;

/**
 * 只对超长候选批量查 `view`，区分「多 P 合集」与「单 P 超长」：
 * - `pages.length > 1`：多 P 合集，保留并带上分 P 列表（每 P 标 `overlong`）；
 * - 单 P 或 `view` 查不到（限流 / 网络失败）：按单 P 超长跳过，不计入候选。
 * 查不到时跳过而不是按多 P 放行：下载两小时音频的代价太大，宁可让用户换一条。
 * 没有提供 `view` 的替身（老调用方 / 单测）保持原行为，全部原样返回。
 */
export async function classifyOverlongHits(
  hits: SearchHit[],
  view: BiliClient['view'],
  opts: { keepOverlong?: boolean } = {},
): Promise<{ hits: SearchHit[]; skipped: SearchHit[] }> {
  if (!view) return { hits, skipped: [] };
  const targets = hits.filter((hit) => isOverlong(hit));
  if (!targets.length) return { hits, skipped: [] };
  const results = new Map<string, BiliVideoInfo | Error>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < targets.length) {
      const hit = targets[cursor++]!;
      try {
        results.set(hit.bvid, await view(hit.bvid));
      } catch (err) {
        results.set(hit.bvid, err instanceof Error ? err : new Error(String(err)));
      }
      if (cursor < targets.length) await wait(VIEW_SPACING_MS);
    }
  };
  await Promise.all(Array.from({ length: Math.min(VIEW_CONCURRENCY, targets.length) }, worker));
  const kept: SearchHit[] = [];
  const skipped: SearchHit[] = [];
  for (const hit of hits) {
    const info = results.get(hit.bvid);
    if (!info) { kept.push(hit); continue; }
    if (info instanceof Error) {
      // 试听模式保留超长候选（只下载原声听一下，不做分离 / 变声），让用户自己决定。
      if (opts.keepOverlong) kept.push(hit);
      else skipped.push(hit);
      continue;
    }
    const pages = info.pages ?? [];
    if (pages.length > 1) {
      kept.push({
        ...hit,
        durationSec: info.durationSec || hit.durationSec,
        pages: pages.map((page) => ({ ...page, overlong: page.durationSec > OVERLONG_SEC })),
        partCount: pages.length,
      });
    } else if (opts.keepOverlong) {
      kept.push({ ...hit, durationSec: info.durationSec || hit.durationSec });
    } else {
      skipped.push(hit);
    }
  }
  return { hits: kept, skipped };
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 标题 + UP 主名：附加片段可以是歌名后的人名 / 团体名，所以作者也参与匹配。 */
function corpusOf(hit: SearchHit): string {
  return `${norm(hit.title)}\u0000${norm(hit.author)}`;
}

/** 歌手名里不该出现的词：画质、音质、版本、演绎标记。 */
const ARTIST_NOISE =
  /画质|音质|高清|超清|无损|完整|纯享|收藏|字幕|修复|母带|正版|原版|官方|录音棚|动态|歌词|hi-?res|4k|8k|1080p?|720p?|60帧|120帧|original|mix|remix|instrumental|inst|karaoke|cover|live|acoustic|feat|ft|mv|demo|ver/i;

/**
 * 从标题里猜歌手：歌名之后第一个像人名的片段（2-8 个汉字，或单个首字母大写的拉丁词）。
 * 用来在「同名不同歌手」时让用户靠歌手区分；认不出就是空串，绝不用 UP 主名冒充。
 */
export function artistOf(title: string, base: string, query = ''): string {
  const tail = tailAfter(title, base);
  if (!tail) return '';
  const queryPlain = norm(query);
  // 引号里多半是歌词 / 专辑名，不是歌手，整段丢掉。
  const plainTail = tail.replace(/“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|《[^》]*》/gu, ' ');
  const parts = plainTail.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0);
  for (const part of parts) {
    const plain = norm(part);
    if (!plain || plain.length < 2 || isSuffixMarker(part) || ARTIST_NOISE.test(part)) continue;
    // 查询本身的词不算歌手：查「Always Remember Us This Way」时尾巴里的 Remember 是歌名。
    if (queryPlain.includes(plain)) continue;
    if (/^[\u3400-\u9fff]{2,8}$/.test(plain)) return part;
    if (/^[A-Z][A-Za-z0-9]{2,14}$/.test(part)) return part;
  }
  return '';
}

/**
 * 相关性打分。为什么需要：只看第一条经常挑到教程、合集、伴奏、甚至不是那首歌的翻弹。
 *
 * 搜索结果本身是 B 站搜索接口的原始顺序（综合排序），这里再重排；原始名次只当
 * 很轻的同分决胜。查询里的附加片段（歌名之后的任何词，如「xxx版」「某某翻唱」
 * 「歌手名」「团体名」）不依赖预置词表：命中 +10、缺失 -14，标题里「不是 xxx」
 * 这类否定直接重罚；完整关键词短语再 +12。播放量仍封顶 4，避免大 UP 的无关
 * 视频靠粉数压过准确度。
 */
const LEVEL_RANK: Record<SongMatchLevel, number> = { exact: 3, suffix: 2, partial: 1, none: 0 };

/**
 * 歌名级匹配取「对歌名」「对整条查询」以及查询里各片段中更好的那个：整名查询（Remember me）
 * 也要算同名；查询是「歌手 + 歌名」时（如「黄霄云 此生不换」）第一段是歌手，真正对得上标题的
 * 是后面的歌名片段。歌名部分也一起返回：猜歌手时要用真正命中的那一段，否则
 * 「Always Remember Us This Way」会从歌名后面的 Remember 里猜出个假歌手。
 */
function matchOf(
  title: string,
  base: string,
  full: string,
  tokens: string[] = [],
): { level: SongMatchLevel; name: string } {
  const queries = [...new Set([base, full, ...tokens].filter((q) => q))];
  let level: SongMatchLevel = 'none';
  let name = base;
  for (const q of queries) {
    const next = songMatchLevel(title, q);
    if (LEVEL_RANK[next] > LEVEL_RANK[level]) {
      level = next;
      name = q;
    }
  }
  return { level, name };
}

/** 歌名级命中才有歌手；只是包含某个词的行不要显示假歌手。 */
function songLevel(level: SongMatchLevel): boolean {
  return level === 'exact' || level === 'suffix';
}

export function rankHits(hits: SearchHit[], keyword: string, excludeWords = ''): SearchHit[] {
  const { tokens, qualifiers, full: fullPhrase, suffixIntent, base } = splitQuery(keyword);
  const extraBad = excludeWords
    .split(/[,，、]+/)
    .map((w) => w.trim().toLowerCase())
    .filter((w) => w.length > 0);
  return hits
    .map((hit, index) => {
      const low = hit.title.toLowerCase();
      const plain = norm(hit.title);
      const author = norm(hit.author);
      const corpus = corpusOf(hit);
      const match = matchOf(hit.title, base, fullPhrase, tokens);
      const level = match.level;
      let score = 0;
      let hitCount = 0;
      for (const t of tokens) {
        if (corpus.includes(t)) hitCount += 1;
      }
      score += hitCount * 8 - (tokens.length - hitCount) * 10;
      // 整名相同才算短语命中；「标题里包含这个词」是另一首歌，反而要扣分。
      if (fullPhrase && (level === 'exact' || level === 'suffix')
        && (plain.includes(fullPhrase) || author.includes(fullPhrase))) score += 12;
      if (level === 'partial') score -= 6;
      if (qualifiers.length) {
        const have = qualifiers.filter((t) => corpus.includes(t)).length;
        score += have * 10 - (qualifiers.length - have) * 14;
        for (const t of qualifiers) {
          if (new RegExp(`(?:不是|并非|非|没有|无)${escapeRe(t)}`).test(plain)) score -= 30;
        }
      }
      if (badTitleRe(hit).test(low)) score -= 20;
      if (CLICKBAIT_TITLE.test(low)) score -= 8;
      // 非版本查询才把「现场 / 翻唱」当减分项；用户点名要某个版本时不该反过来扣它。
      if (!suffixIntent && isRendition(low) && !GOOD_TITLE.test(low)) score -= 6;
      if (GOOD_TITLE.test(low)) score += 2;
      for (const w of extraBad) if (low.includes(w)) score -= 10;
      score += Math.min(4, (hit.play || 0) / 500_000);
      // 原始名次只做很轻的决胜，避免完全无视 B 站的相关度。
      score += Math.max(0, 1 - index * 0.05);
      if (hit.durationSec >= 90 && hit.durationSec <= 600) score += 2;
      // 超长合集 / 循环视频即使标题匹配也不能排到正常单曲前面。
      if (isOverlong(hit)) score -= 10;
      // 多 P 合集可选分 P，但整条仍比正常单曲重，稍微降一点让单曲优先。
      else if ((hit.partCount ?? 0) > 1) score -= 6;
      const artist = songLevel(level) ? artistOf(hit.title, match.name, fullPhrase || base) : '';
      return { ...hit, score: Math.round(score * 10) / 10, matchLevel: level, artist };
    })
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
}

/**
 * 选歌：先看有没有「标题/作者含全部关键词」的命中；查询带附加片段时，只把带该片段的
 * 候选放进首选。`confident` 只给面板「一键翻唱」用；桌宠 `rvc_sing` 读取每条候选的
 * `matchLevel` / `warnings`，由模型结合对话决定，不在这里硬挑。
 */
export function pickCandidates(hits: SearchHit[], keyword: string, limit = 6): BiliPick {
  const ranked = rankHits(hits, keyword);
  const { tokens, qualifiers, full: fullPhrase, suffixIntent, base } = splitQuery(keyword);
  const levelOf = (hit: SearchHit): SongMatchLevel => hit.matchLevel ?? matchOf(hit.title, base, fullPhrase, tokens).level;
  const hasAll = (hit: SearchHit, want: string[]): boolean => {
    const corpus = corpusOf(hit);
    return want.length > 0 && want.every((t) => corpus.includes(t));
  };
  const negatesQualifier = (hit: SearchHit): boolean => qualifiers.some((t) =>
    new RegExp(`(?:不是|并非|非|没有|无)${escapeRe(t)}`).test(norm(hit.title)));
  /** 给每条候选标风险，并给第一名标“和后面的版本冲突”。 */
  const annotate = (list: SearchHit[]): SearchHit[] => {
    const out = list.slice(0, limit).map((hit) => {
      const level = levelOf(hit);
      const low = hit.title.toLowerCase();
      const warnings: string[] = [];
      if (level === 'partial' || level === 'none') warnings.push('partial');
      if (badTitleRe(hit).test(low)) warnings.push('bad-title');
      if (CLICKBAIT_TITLE.test(low)) warnings.push('clickbait');
      if (hit.durationSec > 0 && hit.durationSec < 60) warnings.push('short');
      if (isOverlong(hit)) warnings.push('overlong');
      if ((hit.partCount ?? 0) > 1) warnings.push(`multi-part:${hit.partCount}`);
      if (qualifiers.length > 0 && !hasAll(hit, qualifiers)) warnings.push('missing-qualifier');
      if (!suffixIntent && isRendition(low) && !GOOD_TITLE.test(low)) {
        const kinds = renditionKinds(low);
        warnings.push(kinds ? `rendition-${kinds}` : 'rendition');
      }
      const hasFull = fullPhrase !== '' && corpusOf(hit).includes(fullPhrase);
      if ((hit.score ?? 0) < 8 && !hasFull) warnings.push('weak-score');
      return { ...hit, warnings: [...new Set(warnings)] };
    });
    const topHit = out[0];
    const secondHit = out[1];
    if (topHit && secondHit && !badTitleRe(secondHit).test(secondHit.title.toLowerCase())) {
      const gap = (topHit.score ?? 0) - (secondHit.score ?? 0);
      const topArtist = topHit.artist ?? artistOf(topHit.title, base, fullPhrase || base);
      const secondArtist = secondHit.artist ?? artistOf(secondHit.title, base, fullPhrase || base);
      const extra: string[] = [];
      if (topArtist && secondArtist && topArtist !== secondArtist) extra.push('artist-conflict');
      if (gap < 3 && renditionKinds(topHit.title) !== renditionKinds(secondHit.title)) extra.push('rendition-conflict');
      if (extra.length) topHit.warnings = [...new Set([...(topHit.warnings ?? []), ...extra])];
    }
    return out;
  };
  // 只有歌名级命中（同名，或同名 + 歌手/版本尾巴）才可能是用户点的那首。只是标题里
  // 包含这个词（Remember 之于 Always Remember Us This Way）是另一首歌，绝不自动开跑。
  const matched = ranked.filter((hit) => {
    const level = levelOf(hit);
    return (level === 'exact' || level === 'suffix') && hasAll(hit, tokens) && !negatesQualifier(hit);
  });
  // 一条都没匹配到：把最接近的几条列出来，让用户自己判断。
  if (!matched.length) {
    if (!ranked.length) return { confident: false, reason: 'no-result', candidates: [] };
    const partial = ranked.some((hit) => levelOf(hit) === 'partial' && !negatesQualifier(hit));
    return { confident: false, reason: partial ? 'partial' : 'weak-match', candidates: annotate(ranked) };
  }
  // 附加片段是硬条件：有带片段的候选时，明显不符的候选不进首选。
  const strict = qualifiers.length ? matched.filter((hit) => hasAll(hit, qualifiers)) : matched;
  const pool = strict.length ? strict : matched;
  const top = pool[0]!;
  const second = pool[1];
  const low = top.title.toLowerCase();
  const duration = top.durationSec;
  const short = duration > 0 && duration < 60;
  const overlong = isOverlong(top);
  const missingQualifier = qualifiers.length > 0 && !hasAll(top, qualifiers);
  const topFull = fullPhrase !== '' && corpusOf(top).includes(fullPhrase);
  const renditionOnly = !suffixIntent && isRendition(low) && !GOOD_TITLE.test(low);
  // 坏词、标题党、明显不是一首歌的时长、点名片段却没带上、只有翻唱/现场标记：都交给用户。
  if (badTitleRe(top).test(low) || CLICKBAIT_TITLE.test(low) || short || overlong || missingQualifier || renditionOnly) {
    return { confident: false, reason: 'version', candidates: annotate(pool) };
  }
  // 多 P 合集要用户先选分 P，不能当成一首歌直接开跑。
  if ((top.partCount ?? 0) > 1) {
    return { confident: false, reason: 'version', candidates: annotate(pool) };
  }
  if ((top.score ?? 0) < 8 && !topFull) {
    return { confident: false, reason: 'weak-match', candidates: annotate(pool) };
  }
  // 同名曲的多个版本：同一录音的不同搬运（原版 / 无损 / Hi-res）可以确定；
  // 不同歌手、或不同演绎（现场 / 翻唱 / remix）要问用户。
  if (second && !badTitleRe(second).test(second.title.toLowerCase())) {
    const gap = (top.score ?? 0) - (second.score ?? 0);
    const topArtist = top.artist ?? artistOf(top.title, base, fullPhrase || base);
    const secondArtist = second.artist ?? artistOf(second.title, base, fullPhrase || base);
    if (topArtist && secondArtist && topArtist !== secondArtist) {
      return { confident: false, reason: 'ambiguous', candidates: annotate(pool) };
    }
    if (gap < 3 && renditionKinds(top.title) !== renditionKinds(second.title)) {
      return { confident: false, reason: 'ambiguous', candidates: annotate(pool) };
    }
  }
  return { confident: true, reason: 'ok', candidates: annotate(pool) };
}

/* ------------------------------------------------------------------------------------------------
 * 面板搜索：查询归一化 → 分级降级 → 相似度重排 → 过滤
 *
 * 背景（2026-12-08 实测）：B 站搜索不认「整串视频标题」——带【】的完整标题
 * `【全曲翻唱】整个KTV最拼命的春日影` 搜出来 20 条里没有目标，去掉方括号换成空格后
 * 目标排在第 19 位。旧实现既没做归一化，又拿 `splitQuery` 的第一个词当歌名，
 * 而 `songCoreText` 会把方括号段整段删掉，于是像「4K修复」「无损音质」这种
 * 括号噪音被当成歌名，所有候选都被判成 partial/none，面板永远「没找到足够确定」。
 * 这里改成：先用「标题全串」（只去括号壳与标点）保召回；不相关再逐级缩到
 * 「歌名 + 歌手」「歌名」；候选按与原始查询的相似度排序，并滤掉直播/合集/切片/器乐。
 * ---------------------------------------------------------------------------------------------- */

/** 全角 ASCII → 半角；表意空格 → 普通空格。 */
function toHalfWidth(text: string): string {
  return String(text || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ');
}

/** 标题全串的轻归一化：去 HTML、全半角、括号只去壳保留内容、标点/表情换空格。 */
function lightCleanBiliQuery(input: string): string {
  return toHalfWidth(stripTags(String(input || '')))
    .replace(/[《》「」『』【】\[\]（）()]/g, ' ')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 画质 / 宣传 / 版本类噪音词（中文，子串匹配）。第一级「标题全串」保留它们保召回，降级时才删。 */
const ZH_NOISE =
  /官方版|官方|高清|超清|极清|蓝光|画质|无损音质|无损|高音质|音质|完整版|全集|纯享|收藏级|收藏向|修复版|修复|重制版|重制|动态歌词|歌词版|附歌词|带歌词|中文字幕|双语字幕|字幕|翻唱/g;
/** 拉丁噪音词（按 token 精确匹配）。 */
const LATIN_NOISE = new Set([
  'mv', 'live', 'cover', 'feat', 'ft', 'hi', 'res', 'hires', 'official', 'video', 'music', 'inst',
  'instrumental', 'karaoke',
]);
/** 4K / 1080P / 60fps 这类纯画质 token。 */
const QUALITY_TOKEN = /^(?:\d{3,4}p|\d+k|\d{2,3}fps)$/;

/** 在汉字与拉丁 / 数字之间插空格，避免「晴天MV」「官方MV」粘成一个词。 */
function splitScripts(text: string): string {
  return String(text || '')
    .replace(/([\u3400-\u9fff])([A-Za-z0-9])/g, '$1 $2')
    .replace(/([A-Za-z0-9])([\u3400-\u9fff])/g, '$1 $2');
}

function termsOf(text: string): string[] {
  const out: string[] = [];
  for (const part of splitScripts(text).replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/)) {
    const token = norm(part);
    if (!token || LATIN_NOISE.has(token) || QUALITY_TOKEN.test(token) || out.includes(token)) continue;
    out.push(token);
  }
  return out;
}

/** 归一化后的查询计划：`full` 用于第一级检索与相似度基准，`clean`/`tiers` 用于降级。 */
export interface BiliQueryPlan {
  raw: string;
  /** 标题全串：只去括号壳、标点与全半角，保留噪音词以保召回。 */
  full: string;
  /** 去噪音词后的「歌名 + 歌手」。 */
  clean: string;
  /** 去噪音后的词。 */
  terms: string[];
  /** 书名号 / 「」里的歌名（若认出）。 */
  songHint: string;
  /** 分级检索词，从长到短，去重后最多 4 条。 */
  tiers: string[];
}

function bookTitleOf(raw: string): string {
  const m = /《([^》]+)》/.exec(raw) || /「([^」]+)」/.exec(raw) || /『([^』]+)』/.exec(raw);
  return norm(m?.[1] ?? '');
}

/** 把用户输入拆成分级检索词：标题全串 → 歌名 + 歌手 → 歌名。 */
export function normalizeBiliQuery(input: string): BiliQueryPlan {
  const raw = String(input || '').trim();
  const full = lightCleanBiliQuery(raw);
  const songHint = bookTitleOf(raw);
  const stripped = toHalfWidth(stripTags(raw))
    .replace(/[《》「」『』【】\[\]（）()]/g, ' ')
    .replace(ZH_NOISE, ' ');
  const terms = termsOf(stripped);
  const clean = terms.join(' ');
  const tiers: string[] = [];
  const add = (text: string): void => {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (!value || tiers.some((item) => norm(item) === norm(value))) return;
    tiers.push(value);
  };
  add(full);
  add(clean);
  add(songHint);
  if (terms.length >= 2) add(terms.slice(0, 2).join(' '));
  if (terms.length >= 1) add(terms[0]!);
  if (terms.length >= 2) add(terms[terms.length - 1]!);
  return { raw, full, clean, terms, songHint, tiers: tiers.slice(0, 4) };
}

function bigramSet(text: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i + 1 < text.length; i += 1) set.add(text.slice(i, i + 2));
  return set;
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a.includes(b) || b.includes(a) ? 1 : 0;
  const left = bigramSet(a);
  const right = bigramSet(b);
  let overlap = 0;
  for (const gram of left) if (right.has(gram)) overlap += 1;
  return (2 * overlap) / (left.size + right.size);
}

/** 标题里「像不像同一首歌」的那部分：去括号段、画质词与演绎后缀（现场 / MV / 翻唱…）后的词。 */
function identityTerms(text: string): string[] {
  const core = songCoreText(String(text || ''));
  const stripped = splitScripts(toHalfWidth(stripTags(core)))
    .replace(/[《》「」『』【】\[\]（）()]/g, ' ')
    .replace(ZH_NOISE, ' ');
  return termsOf(stripped).filter((token) => !isSuffixMarker(token));
}

function identityText(text: string): string {
  const identity = identityTerms(text).join('');
  return identity || norm(lightCleanBiliQuery(text));
}

/**
 * 标题相似度（0–1）：主体相似度（剥掉画质 / 版本 / 演绎后缀后，用字符二元组 Dice
 * 系数 + 查询词覆盖率比较「歌名 + 歌手」，容忍标点、括号、语序）占七成，
 * 原句相似度（保留画质 / 版本词，鼓励直接命中用户粘贴的那条标题）占三成。
 * 这样同名不同版本都能排上来，但用户贴的精确标题会排在同名前排。
 */
export function titleSimilarity(query: string, title: string, author = ''): number {
  const q = identityText(query);
  const t = identityText(title);
  if (!q || !t) return 0;
  const qVerbatim = norm(lightCleanBiliQuery(query));
  const tVerbatim = norm(lightCleanBiliQuery(title));
  let body = 1;
  if (t !== q) {
    const dice = diceSimilarity(q, t);
    const qTokens = identityTerms(query);
    const hay = `${t}${norm(author)}`;
    const covered = qTokens.length ? qTokens.filter((token) => hay.includes(token)).length / qTokens.length : 0;
    body = 0.55 * dice + 0.35 * covered;
    if (t.includes(q)) body += 0.1;
    else if (q.length >= 4 && q.includes(t) && t.length >= Math.ceil(q.length * 0.5)) body += 0.1;
    body = Math.max(0, Math.min(1, body));
  }
  const verbatim = diceSimilarity(qVerbatim, tVerbatim);
  return Math.max(0, Math.min(1, 0.7 * body + 0.3 * verbatim));
}

export type BiliJunkReason = 'live' | 'collection' | 'tutorial' | 'instrumental' | 'short' | 'clip';

const JUNK_TITLE = {
  live: /直播|录播|回放|直播间|live\s*room/i,
  collection: /合集|合辑|串烧|联唱|歌单|一小时|\d+\s*小时|整张专辑|全收录|分p/i,
  tutorial: /教学|教程|课堂|课程|讲解|技巧|lesson|tutorial/i,
  clip: /切片|片段|试听|预览|\bcut\b/i,
};
const INSTRUMENTAL_STRONG = /伴奏|纯音乐|消音|无人声|instrumental|karaoke|off\s*vocal/i;
const INSTRUMENTAL_HINT = /钢琴|吉他|指弹|演奏|器乐|piano|guitar/i;
const VOCAL_HINT = /翻唱|弹唱|演唱|人声|vocal/i;

/**
 * 判断一条结果是不是「不是翻唱素材」：直播 / 合集分P / 教程 / 器乐无人声 / 短视频切片。
 * 只认强信号，宁可漏过滤也别误杀：带「弹唱 / 翻唱」的钢琴、吉他视频不按器乐处理。
 */
export function junkReason(
  hit: Pick<SearchHit, 'title' | 'durationSec' | 'typename' | 'liveStatus' | 'episodeCount' | 'partCount'>,
): BiliJunkReason | null {
  const title = String(hit.title || '');
  if ((hit.liveStatus ?? 0) > 0 || hit.typename === '直播' || JUNK_TITLE.live.test(title)) return 'live';
  // view 已确认是多 P 合集：合计时长长但每 P 可选，不按合集垃圾过滤。
  if ((hit.partCount ?? 0) <= 1 && ((hit.episodeCount ?? 0) > 1 || JUNK_TITLE.collection.test(title))) return 'collection';
  if (JUNK_TITLE.tutorial.test(title)) return 'tutorial';
  if (JUNK_TITLE.clip.test(title)) return 'clip';
  if (INSTRUMENTAL_STRONG.test(title)) return 'instrumental';
  if ((hit.typename === '演奏' || INSTRUMENTAL_HINT.test(title)) && !VOCAL_HINT.test(title)) return 'instrumental';
  if (hit.durationSec > 0 && hit.durationSec < 60) return 'short';
  return null;
}

interface ScoredHit {
  hit: SearchHit;
  /** 与 `plan.full` 的相似度。 */
  sim: number;
  tier: number;
  keyword: string;
  order: number;
  junk: BiliJunkReason | null;
}

export interface BiliSearchOptions {
  /** 每一级向接口要多少条，默认 30。 */
  perTier?: number;
  /** 返回给面板的候选上限，默认 20。 */
  candidateLimit?: number;
  /** 最多试几级，默认 4。 */
  maxTiers?: number;
  /** 相似度到这个值就认为「这一级已经命中」，不再往下缩，默认 0.6。 */
  stopAt?: number;
}

/** 面板搜索主链路：直接 BV/链接 → 分级搜索 → 相似度重排 + 过滤。 */
export async function searchBiliWithFallback(
  client: Pick<BiliClient, 'search' | 'view'>,
  input: string,
  opts: BiliSearchOptions = {},
): Promise<BiliPick> {
  const raw = String(input || '').trim();
  const perTier = Math.max(5, opts.perTier ?? 30);
  const candidateLimit = Math.max(1, opts.candidateLimit ?? 20);
  const maxTiers = Math.max(1, opts.maxTiers ?? 4);
  const stopAt = opts.stopAt ?? 0.6;

  // 输入里含 BV 号或 bilibili 链接：直接解析，不再搜索。
  const directBvid = extractBvid(raw);
  if (directBvid) {
    const hit: SearchHit = {
      bvid: directBvid,
      title: raw,
      author: '',
      durationSec: 0,
      play: 0,
      score: 1,
      matchLevel: 'exact',
      sourceTier: 0,
    };
    return {
      confident: true,
      reason: 'ok',
      candidates: [hit],
      diag: { tier: 0, keyword: directBvid, attempts: [], filtered: 0, filteredReasons: {} },
    };
  }

  const plan = normalizeBiliQuery(raw);
  const tiers = plan.tiers.slice(0, maxTiers);
  const baseline = plan.full || plan.clean;
  if (!tiers.length || !baseline) {
    return {
      confident: false,
      reason: 'no-result',
      candidates: [],
      diag: { tier: 0, keyword: '', attempts: [], filtered: 0, filteredReasons: {} },
    };
  }

  const scored = new Map<string, ScoredHit>();
  const attempts: BiliSearchDiag['attempts'] = [];
  let order = 0;
  let lastKeyword = tiers[tiers.length - 1]!;
  let lastTier = tiers.length;

  for (let i = 0; i < tiers.length; i += 1) {
    const keyword = tiers[i]!;
    lastKeyword = keyword;
    lastTier = i + 1;
    let hits: SearchHit[] = [];
    try {
      hits = await client.search(keyword, perTier);
    } catch (err) {
      attempts.push({ tier: i + 1, keyword, hits: 0, relevant: 0 });
      // 已经有候选就不要再因为「降级那一级网络失败」把结果丢掉；一条都没有才报错。
      if (scored.size > 0) break;
      if (i === tiers.length - 1) throw err;
      continue;
    }
    let relevant = 0;
    let bestSim = 0;
    for (const hit of hits) {
      if (!hit?.bvid) continue;
      const sim = titleSimilarity(baseline, hit.title, hit.author);
      const junk = junkReason(hit);
      if (!junk && sim >= 0.35) relevant += 1;
      if (!junk) bestSim = Math.max(bestSim, sim);
      const prev = scored.get(hit.bvid);
      if (!prev) {
        scored.set(hit.bvid, {
          hit: { ...hit, sourceTier: i + 1 },
          sim,
          tier: i + 1,
          keyword,
          order: order++,
          junk,
        });
      } else if (sim > prev.sim) {
        prev.sim = sim;
      }
    }
    attempts.push({ tier: i + 1, keyword, hits: hits.length, relevant });
    if (bestSim >= stopAt) break;
  }

  // 搜索接口不返回分 P；只对超长候选批量查 view。多 P 合集保留并带上分 P 列表，
  // 单 P 超长（含 view 失败）直接移除，用 skippedOverlong 告诉调用方跳过了几条。
  let skippedOverlong = 0;
  const allHits = [...scored.values()];
  if (client.view && allHits.some((item) => isOverlong(item.hit))) {
    const classified = await classifyOverlongHits(allHits.map((item) => item.hit), client.view);
    const skippedIds = new Set(classified.skipped.map((hit) => hit.bvid));
    skippedOverlong = skippedIds.size;
    for (const id of skippedIds) scored.delete(id);
    const updated = new Map(classified.hits.map((hit) => [hit.bvid, hit]));
    for (const item of scored.values()) {
      const next = updated.get(item.hit.bvid);
      if (next) item.hit = next;
      item.junk = junkReason(item.hit);
    }
  }

  const { candidates, filteredReasons, confident, reason } = pickPanelCandidates(
    [...scored.values()], plan, candidateLimit,
  );
  const filtered = Object.values(filteredReasons).reduce((sum, n) => sum + n, 0);
  const topTier = candidates[0]?.sourceTier;
  const diag: BiliSearchDiag = {
    tier: topTier && topTier > 0 ? topTier
      : (candidates.length ? lastTier : 0),
    keyword: topTier === 0 ? candidates[0]!.bvid
      : (attempts.find((item) => item.tier === topTier)?.keyword ?? lastKeyword),
    attempts,
    filtered,
    filteredReasons,
    ...(skippedOverlong ? { skippedOverlong } : {}),
  };
  return { confident, reason, candidates, diag, ...(skippedOverlong ? { skippedOverlong } : {}) };
}

/** 把聚合后的候选按相似度重排、标注匹配级别与风险，并给出面板可用的置信度。 */
function pickPanelCandidates(
  scored: ScoredHit[],
  plan: BiliQueryPlan,
  limit: number,
): { candidates: SearchHit[]; filteredReasons: Record<string, number>; confident: boolean; reason: BiliReason } {
  const filteredReasons: Record<string, number> = {};
  for (const item of scored) {
    if (item.junk) filteredReasons[item.junk] = (filteredReasons[item.junk] ?? 0) + 1;
  }
  // 全部被过滤时退回原始候选：宁可给用户看带警告的结果，也不要一句「没搜到」。
  const kept = scored.filter((item) => !item.junk);
  const pool = (kept.length ? kept : scored)
    .slice()
    .sort((a, b) => {
      const diff = b.sim - a.sim;
      // 相似度差不到 0.1 视为同档，按播放量与接口原顺序决胜，避免细微差别打乱稳定顺序。
      if (Math.abs(diff) >= 0.1) return diff;
      return (b.hit.play || 0) - (a.hit.play || 0) || a.order - b.order;
    });
  // 歌名级匹配与桌宠点歌共用 match.ts 的同一套规则（不再用工整的相似度阈值硬切档）：
  // 「歌手《歌名》…」「歌手 - 歌名」这类标题在面板里也应是 suffix，不再误报成「只是包含这个词」。
  // 面板输入还可能是整条粘贴的视频标题，所以把原文、去噪声后的串与各片段都拿来试一遍。
  const parsed = splitQuery(plan.raw);
  const rawCore = songCoreText(plan.raw);
  const cleanCore = songCoreText(plan.clean);
  const fallbackName = parsed.base || plan.songHint || plan.clean || plan.full;
  const queries = [...new Set([
    parsed.base, parsed.full, ...parsed.tokens,
    plan.songHint, plan.clean, rawCore, cleanCore,
    ...tokensOf(rawCore), ...tokensOf(plan.clean),
  ].map((q) => q.trim()).filter(Boolean))];
  const panelMatch = (title: string, author: string): { level: SongMatchLevel; name: string } => {
    const corpus = `${norm(title)}\u0000${norm(author)}`;
    const termsOk = plan.terms.length === 0 || plan.terms.every((term) => corpus.includes(term));
    let level: SongMatchLevel = 'none';
    let name = fallbackName;
    for (const q of queries) {
      const next = songMatchLevel(title, q);
      if (LEVEL_RANK[next] > LEVEL_RANK[level]) {
        level = next;
        name = q;
      }
    }
    // 歌名对上了、但查询里点名的歌手 / 版本词在标题和 UP 主里都找不到：不能算同名命中。
    if ((level === 'exact' || level === 'suffix') && !termsOk) level = 'partial';
    return { level, name };
  };
  const candidates = pool.slice(0, limit).map((item) => {
    const match = panelMatch(item.hit.title, item.hit.author);
    const level = match.level;
    const warnings: string[] = [];
    if (level === 'partial' || level === 'none') warnings.push('partial');
    if (item.junk === 'short' || (item.hit.durationSec > 0 && item.hit.durationSec < 60)) warnings.push('short');
    if (isOverlong(item.hit)) warnings.push('overlong');
    if (item.junk && item.junk !== 'short') warnings.push('bad-title');
    return {
      ...item.hit,
      score: Math.round(item.sim * 100) / 100,
      matchLevel: level,
      warnings: [...new Set(warnings)],
      artist: artistOf(item.hit.title, match.name, plan.full),
    };
  });

  if (!pool.length) return { candidates, filteredReasons, confident: false, reason: 'no-result' };
  const top = pool[0]!;
  const second = pool[1];
  const strong = candidates.find((item) => item.matchLevel === 'exact' || item.matchLevel === 'suffix');
  if (!strong) {
    // 没有一条歌名级命中：按相似度区分「完全不相关」和「只是包含 / 弱匹配」。
    return { candidates, filteredReasons, confident: false, reason: top.sim < 0.35 ? 'weak-match' : 'partial' };
  }
  const blocking = (strong.warnings ?? []).some((warning) => isBlockingWarning(warning));
  if (blocking) return { candidates, filteredReasons, confident: false, reason: 'version' };
  // 多 P 合集要用户先展开选一个分 P，不能当整条视频直接生成。
  if ((strong.partCount ?? 0) > 1) {
    return { candidates, filteredReasons, confident: false, reason: 'version' };
  }
  if (second && !second.junk
    && Math.abs(top.sim - second.sim) < 0.08
    && renditionKinds(top.hit.title) !== renditionKinds(second.hit.title)) {
    return { candidates, filteredReasons, confident: false, reason: 'ambiguous' };
  }
  return { candidates, filteredReasons, confident: true, reason: 'ok' };
}

/**
 * 视频信息 + 音频流地址（dash 里码率最高那轨：分离与变声都吃音质，多几 MB 值得）。
 * 传了 `cid` 就只取那一分 P 的音频；标题与时长也换成该分 P 的，方便入库。
 */
export async function audioUrlOf(bvid: string, cid?: number): Promise<BiliAudio> {
  const view = await jsonGet<{
    code: number;
    data?: {
      cid?: number;
      title?: string;
      owner?: { name?: string };
      duration?: number;
      pages?: Array<{ cid?: number; page?: number; part?: string; duration?: number }>;
    };
  }>(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
  if (view.code !== 0 || !view.data?.cid) throw new Error(`取视频信息失败 code=${view.code}`);
  const pages = view.data.pages ?? [];
  const explicit = Number.isInteger(cid) && (cid ?? 0) > 0;
  const wanted = explicit ? cid! : view.data.cid;
  const page = explicit ? pages.find((item) => Number(item.cid) === wanted) : undefined;
  const play = await jsonGet<{
    code: number;
    message?: string;
    data?: { dash?: { audio?: { baseUrl?: string; mimeType?: string; bandwidth?: number }[] } };
  }>(`https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=${wanted}&fnval=16&fnver=0&fourk=1`);
  if (play.code !== 0) throw new Error(`取播放地址失败 code=${play.code} ${play.message ?? ''}`.trim());
  const list = play.data?.dash?.audio ?? [];
  if (!list.length) throw new Error('这个视频没有独立音频轨（可能是直播/番剧，需要登录）');
  const best = [...list].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0))[0];
  if (!best?.baseUrl) throw new Error('音频地址为空');
  return {
    url: best.baseUrl,
    mime: best.mimeType ?? 'audio/mp4',
    title: String(page?.part ?? view.data.title ?? ''),
    author: String(view.data.owner?.name ?? ''),
    durationSec: Number(page?.duration ?? view.data.duration ?? 0) || 0,
  };
}

/** 单次下载：412/403 由外层换 playurl 重试。 */
async function downloadOnce(url: string, dest: string, maxBytes: number): Promise<number> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`音频下载 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error(`音频 ${(buf.length / 1048576).toFixed(1)}MB 超过上限`);
  if (buf.length < 32 * 1024) throw new Error(`音频只有 ${buf.length} 字节，像是失效或风控页面`);
  await writeFile(dest, buf);
  return buf.length;
}

const wait = (ms: number): Promise<void> => (ms > 0 ? new Promise((done) => setTimeout(done, ms)) : Promise.resolve());

/**
 * 下载一条候选：最多三次，每次重新取 playurl（旧地址 412/过期时自然换新），
 * 退避 0.8s → 1.6s。
 */
export async function downloadAudio(
  bvid: string,
  dest: string,
  maxBytes = 200 * 1024 * 1024,
  opts: { attempts?: number; cid?: number } = {},
): Promise<DownloadedAudio> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const info = await audioUrlOf(bvid, opts.cid);
      const bytes = await downloadOnce(info.url, dest, maxBytes);
      return { ...info, bytes };
    } catch (err) {
      last = err;
      if (attempt + 1 < attempts) await wait(800 * 2 ** attempt);
    }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

/** 默认客户端：搜索 + 下载；测试注入替身，不走网络。 */
export const defaultBiliClient: BiliClient = {
  search: (keyword, limit) => searchBili(keyword, limit),
  fetch: (bvid, dest, maxBytes, opts) => downloadAudio(bvid, dest, maxBytes, opts),
  view: (bvid) => videoInfoOf(bvid),
};
