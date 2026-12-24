import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  audioUrlOf, classifyOverlongHits, downloadAudio, extractBvid, isBvid, isOverlong, junkReason,
  normalizeBiliQuery, pickCandidates, rankHits, searchBiliWithFallback, songTitleFromBili, titleSimilarity,
  type BiliClient, type SearchHit,
} from '../src/bili.ts';

const hit = (bvid: string, title: string, extra: Partial<SearchHit> = {}): SearchHit => ({
  bvid,
  title,
  author: 'UP主',
  durationSec: 200,
  play: 1000,
  ...extra,
});

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('B 站候选打分', () => {
  it('从视频标题洗出干净曲名', () => {
    expect(songTitleFromBili('【4K】起风了 百万录音棚')).toBe('起风了');
    expect(songTitleFromBili('《晴天》官方MV 1080P')).toBe('晴天');
    expect(songTitleFromBili('起风了 - 买辣椒也用券 [MV]')).toBe('起风了 - 买辣椒也用券');
  });

  it('认 BV 号与整条链接', () => {
    expect(isBvid('BV1xx411c7mD')).toBe(true);
    expect(isBvid('bv1xx411c7mD')).toBe(false);
    expect(extractBvid('https://www.bilibili.com/video/BV1xx411c7mD?p=1')).toBe('BV1xx411c7mD');
    expect(extractBvid('没有编号')).toBeNull();
  });

  it('原唱 / 官方标题排在教程、钢琴、翻唱前面', () => {
    const ranked = rankHits([
      hit('BV0000000001', '【钢琴】起风了'),
      hit('BV0000000002', '起风了（翻唱）'),
      hit('BV0000000003', '起风了 买辣椒也用券 官方MV'),
    ], '起风了');
    expect(ranked.map((item) => item.bvid)).toEqual(['BV0000000003', 'BV0000000002', 'BV0000000001']);
    expect(ranked[0]!.score!).toBeGreaterThan(ranked[1]!.score!);
  });

  it('明确原唱时直接确定', () => {
    const pick = pickCandidates([
      hit('BV0000000003', '起风了 买辣椒也用券 官方MV', { play: 5_000_000 }),
      hit('BV0000000002', '起风了（翻唱）'),
      hit('BV0000000001', '【钢琴】起风了'),
    ], '起风了');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
    expect(pick.candidates[0]!.bvid).toBe('BV0000000003');
  });

  it('没有结果 / 标题匹配不全都返回候选，不硬挑', () => {
    const empty = pickCandidates([], '起风了');
    expect(empty.confident).toBe(false);
    expect(empty.reason).toBe('no-result');
    expect(empty.candidates).toEqual([]);

    const weak = pickCandidates([hit('BV0000000001', '起风 现场版')], '起风了');
    expect(weak.confident).toBe(false);
    expect(weak.reason).toBe('weak-match');
    expect(weak.candidates).toHaveLength(1);
  });

  it('伴奏 / 纯音乐 / 非官方翻唱 / 片段时长都算低置信', () => {
    const version = pickCandidates([hit('BV0000000001', '起风了（翻唱）')], '起风了');
    expect(version.confident).toBe(false);
    expect(version.reason).toBe('version');

    const short = pickCandidates([hit('BV0000000001', '起风了 官方MV', { durationSec: 30 })], '起风了');
    expect(short.confident).toBe(false);
    expect(short.reason).toBe('version');
  });

  it('超长合集标 blocking 且排不到正常单曲前面，正常时长不受影响', () => {
    const normal = pickCandidates([hit('BV0000000001', '起风了 官方MV', { durationSec: 310 })], '起风了');
    expect(normal.confident).toBe(true);
    expect(normal.candidates[0]!.warnings).not.toContain('overlong');

    const pick = pickCandidates([
      hit('BV0000000002', '【吉卜力经典】起风了 音频完整版（有字幕）', { durationSec: 7612, play: 9_000_000 }),
      hit('BV0000000001', '起风了 官方MV', { durationSec: 310, play: 1_000_000 }),
    ], '起风了');
    expect(pick.candidates[0]!.bvid).toBe('BV0000000001');
    const long = pick.candidates.find((candidate) => candidate.bvid === 'BV0000000002')!;
    expect(long.warnings).toContain('overlong');
    // 首选是正常单曲，所以仍可确定；只有超长候选时才降级。
    expect(pick.confident).toBe(true);

    const onlyLong = pickCandidates([
      hit('BV0000000003', '【吉卜力经典】起风了 音频完整版（有字幕）', { durationSec: 7612 }),
    ], '起风了');
    expect(onlyLong.confident).toBe(false);
    expect(onlyLong.reason).toBe('version');
    expect(onlyLong.candidates[0]!.warnings).toContain('overlong');
  });

  it('标题关键词只在本身偏长时参与判定，时长仍是硬指标', () => {
    expect(isOverlong({ title: '起风了 歌单', durationSec: 610 })).toBe(true);
    expect(isOverlong({ title: '起风了 歌单', durationSec: 400 })).toBe(false);
    expect(isOverlong({ title: '起风了 完整版', durationSec: 240 })).toBe(false);
    // 时长未知（直接 BV / 链接）时不靠标题硬判。
    expect(isOverlong({ title: '起风了 2小时循环', durationSec: 0 })).toBe(false);
    expect(isOverlong({ title: '普通标题', durationSec: 901 })).toBe(true);
  });

  it('点名版本后缀时，没带后缀的候选不进首选', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '春日影 官方MV', { play: 8_000_000, durationSec: 240 }),
      hit('BV0000000002', '🐧春日影 | 司凤版🐧', { play: 1_000_000, durationSec: 494 }),
      hit('BV0000000003', '《又三郎》司凤版'),
    ], '春日影 司凤版');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
    expect(pick.candidates.map((item) => item.bvid)).toEqual(['BV0000000002']);
  });

  it('标题党「这才是原版」不压过真正的目标', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '这才是《雨爱司凤版》原版MV', { play: 3_900_000, durationSec: 124 }),
      hit('BV0000000002', '「雨爱 (司凤版)」', { play: 9_800_000, durationSec: 140 }),
    ], '雨爱 司凤版');
    expect(pick.confident).toBe(true);
    expect(pick.candidates[0]!.bvid).toBe('BV0000000002');
  });

  it('「不是司凤版」这类否定标题直接排除', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '不是司凤版！雨爱 DJ 降调循环'),
    ], '雨爱 司凤版');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('weak-match');
  });

  it('未收录的新后缀也按附加片段处理', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '晴天 原版', { play: 5_000_000 }),
      hit('BV0000000002', '晴天 某某自定义'),
    ], '晴天 某某自定义');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
    expect(pick.candidates.map((item) => item.bvid)).toEqual(['BV0000000002']);
  });

  it('倍率后缀（0.9x版）不依赖版本词表', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '晴天 原版', { play: 5_000_000 }),
      hit('BV0000000002', '晴天 0.9x版'),
    ], '晴天 0.9x版');
    expect(pick.confident).toBe(true);
    expect(pick.candidates[0]!.bvid).toBe('BV0000000002');
  });

  it('歌手名在 UP 主字段里也算命中附加片段', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '晴天', { author: '周杰伦', play: 5_000_000 }),
      hit('BV0000000002', '晴天 翻唱', { author: '某UP' }),
    ], '晴天 周杰伦');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
    expect(pick.candidates.map((item) => item.bvid)).toEqual(['BV0000000001']);
  });

  it('团体名附加片段同样生效', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '春日影', { author: 'MyGO!!!!!' }),
      hit('BV0000000002', '春日影 原版', { author: '某UP', play: 5_000_000 }),
    ], '春日影 MyGO');
    expect(pick.confident).toBe(true);
    expect(pick.candidates[0]!.bvid).toBe('BV0000000001');
  });

  it('对任意附加片段的否定都排除', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '不是某某自定义！雨爱'),
    ], '雨爱 某某自定义');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('weak-match');
  });

  it('同一录音的不同搬运可以确定，不同演绎（现场 / MV）分数接近时列候选', () => {
    const same = pickCandidates([
      hit('BV0000000001', '起风了 高音质'),
      hit('BV0000000002', '起风了 无损'),
    ], '起风了');
    expect(same.confident).toBe(true);

    const pick = pickCandidates([
      hit('BV0000000001', '起风了 官方现场版'),
      hit('BV0000000002', '起风了 官方MV'),
    ], '起风了');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('ambiguous');
    expect(pick.candidates).toHaveLength(2);
  });

  it('每条候选都带 matchLevel 与 warnings，交给模型判断', () => {
    const pick = pickCandidates([
      hit('BV0000000001', '起风了 官方MV', { play: 5_000_000 }),
      hit('BV0000000002', '起风了（翻唱）'),
      hit('BV0000000003', '起风了 伴奏'),
      hit('BV0000000004', '起风了 官方MV', { durationSec: 30 }),
    ], '起风了');
    const byId = new Map(pick.candidates.map((candidate) => [candidate.bvid, candidate]));
    expect(byId.get('BV0000000001')?.matchLevel).toBe('suffix');
    expect(byId.get('BV0000000001')?.warnings).not.toContain('bad-title');
    expect(byId.get('BV0000000002')?.warnings).toContain('rendition-cover');
    expect(byId.get('BV0000000003')?.warnings).toContain('bad-title');
    expect(byId.get('BV0000000004')?.warnings).toContain('short');
  });

  it('partial 候选带 partial 警告，仍然只给用户看', () => {
    const pick = pickCandidates([
      hit('BV0000000001', 'Always Remember Us This Way', { play: 9_000_000 }),
    ], 'Remember');
    expect(pick.candidates[0]!.matchLevel).toBe('partial');
    expect(pick.candidates[0]!.warnings).toContain('partial');
  });

  it('不同歌手 / 不同演绎的冲突写进第一名的 warnings', () => {
    const artists = pickCandidates([
      hit('BV0000000001', '晴天 周杰伦 官方MV', { play: 9_000_000 }),
      hit('BV0000000002', '晴天 某某某 官方MV', { play: 8_000_000 }),
    ], '晴天');
    expect(artists.candidates[0]!.warnings).toContain('artist-conflict');

    const versions = pickCandidates([
      hit('BV0000000001', '起风了 官方现场版'),
      hit('BV0000000002', '起风了 官方MV'),
    ], '起风了');
    expect(versions.candidates[0]!.warnings).toContain('rendition-conflict');
  });
});

describe('B 站下载重试', () => {
  it('412 后重新取 playurl 再下一次；最终写到目标文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rvc-bili-'));
    roots.push(dir);
    const dest = join(dir, 'song.m4a');
    let playCalls = 0;
    let downloads = 0;
    const audio = Buffer.alloc(64 * 1024, 0x11);
    const respond = (body: unknown, status = 200): Response => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      arrayBuffer: async () => (body instanceof Uint8Array ? body : Buffer.concat([audio])),
    }) as unknown as Response;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/view')) {
        return respond({ code: 0, data: { cid: 42, title: '起风了', owner: { name: 'UP' }, duration: 200 } });
      }
      if (url.includes('/playurl')) {
        playCalls += 1;
        return respond({ code: 0, data: { dash: { audio: [{ baseUrl: `https://audio/${playCalls}`, mimeType: 'audio/mp4' }] } } });
      }
      downloads += 1;
      if (downloads === 1) return respond({}, 412);
      return respond(audio);
    }));

    const got = await downloadAudio('BV0000000001', dest, 10 * 1024 * 1024);
    expect(got.bytes).toBe(audio.length);
    expect(got.title).toBe('起风了');
    expect(playCalls).toBe(2);
    expect(downloads).toBe(2);
    expect(readFileSync(dest).length).toBe(audio.length);
  });
});

describe('歌名级匹配：标题里只是包含这个词不算翻唱目标', () => {
  it('单字 remember 只命中 Always Remember Us This Way 时列候选，不硬跑', () => {
    const pick = pickCandidates([
      hit('BV1JG4y1d7SE', '【高音质收藏向】Always Remember Us This Way,Ladygaga,一个明星的诞生,嘎嘎经典演绎。', { play: 900_000 }),
    ], 'Remember');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('partial');
    expect(pick.candidates).toHaveLength(1);
    expect(pick.candidates[0]!.matchLevel).toBe('partial');
  });

  it('同时有同名曲和只是包含这个词的标题时，选同名曲', () => {
    const pick = pickCandidates([
      hit('BV1JG4y1d7SE', '【高音质收藏向】Always Remember Us This Way,Ladygaga', { play: 9_000_000 }),
      hit('BV1oD4y1o76D', 'Remember - Innovataz', { play: 1_000_000 }),
    ], 'Remember');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
    expect(pick.candidates[0]!.bvid).toBe('BV1oD4y1o76D');
  });

  it('整名查询（多词歌名）仍然算同名', () => {
    const pick = pickCandidates([
      hit('BV1JG4y1d7SE', '【高音质收藏向】Always Remember Us This Way,Ladygaga,一个明星的诞生'),
    ], 'Always Remember Us This Way');
    expect(pick.confident).toBe(true);
    expect(pick.reason).toBe('ok');
  });

  it('中文单字只命中别的歌名时也算 partial', () => {
    const pick = pickCandidates([hit('BV1', '雨天 孙燕姿')], '雨');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('partial');
  });

  it('歌名在标题中间（歌手《歌名》/ 歌手 -《歌名》）不再被误判成 partial', () => {
    // 合集 / 录音棚类视频常见写法：歌手在前、歌名用书名号括起来、后面跟宣传语。
    const huang = pickCandidates([
      hit('BV1nv2CB3Ebm', '黄霄雲《此生不换》百万豪装录音棚大声听', { play: 2_000_000, durationSec: 244 }),
    ], '此生不换');
    expect(huang.candidates[0]!.matchLevel).toBe('suffix');
    expect(huang.candidates[0]!.warnings).not.toContain('partial');
    expect(huang.confident).toBe(true);

    const lin = pickCandidates([
      hit('BV1VL4y1n7cY', '【高清纯享】 林志炫 -《知否知否》 雨后清晨，看昨夜花开花落 「时光音乐会」', { play: 1_000_000, durationSec: 244 }),
    ], '知否知否');
    expect(lin.candidates[0]!.matchLevel).toBe('suffix');
    expect(lin.candidates[0]!.warnings).not.toContain('partial');
    expect(lin.confident).toBe(true);
  });

  it('查询带歌手前缀时按片段找歌名，简繁差异也能对上', () => {
    const pick = pickCandidates([
      hit('BV1nv2CB3Ebm', '黄霄雲《此生不换》百万豪装录音棚大声听', { durationSec: 244 }),
    ], '黄霄云 此生不换');
    expect(pick.candidates[0]!.matchLevel).toBe('suffix');
    expect(pick.candidates[0]!.warnings).not.toContain('partial');
    expect(pick.confident).toBe(true);
  });

  it('没有书名号但用分隔符 / 空格隔开歌手时也认；普通包含关系仍是 partial', () => {
    const dashed = pickCandidates([hit('BV1', '买辣椒也用券 - 起风了', { durationSec: 300 })], '起风了');
    expect(dashed.candidates[0]!.matchLevel).toBe('suffix');
    const spaced = pickCandidates([hit('BV2', '林志炫 知否知否', { durationSec: 300 })], '知否知否');
    expect(spaced.candidates[0]!.matchLevel).toBe('suffix');
    // 两词英文歌名不能把空格前那一段当成歌手，拆出 Remember 算 partial。
    const pick = pickCandidates([hit('BV3', 'Always Remember', { durationSec: 300 })], 'Remember');
    expect(pick.candidates[0]!.matchLevel).toBe('partial');
    // 多个书名号是串烧 / 歌单，不按同名单曲放行。
    const medley = pickCandidates([
      hit('BV4', '【凉凉哥】《凉凉》、《知否知否》、《梦一场》。他还有两个人的声音', { durationSec: 300 }),
    ], '知否知否');
    expect(medley.candidates[0]!.matchLevel).toBe('partial');
  });

  it('同名不同歌手：让用户按歌手选，不替他猜', () => {
    const pick = pickCandidates([
      hit('BV1', '晴天 周杰伦 官方MV', { play: 9_000_000 }),
      hit('BV2', '晴天 某某某 官方MV', { play: 8_000_000 }),
    ], '晴天');
    expect(pick.confident).toBe(false);
    expect(pick.reason).toBe('ambiguous');
    expect(pick.candidates.map((item) => item.artist)).toEqual(['周杰伦', '某某某']);
  });
});

describe('面板搜索：查询归一化', () => {
  it('去掉括号、画质、MV、修复等噪音，保留歌名与歌手', () => {
    const plan = normalizeBiliQuery('【4K修复】周杰伦 - 晴天MV 2160P修复版');
    expect(plan.full).toBe('4K修复 周杰伦 晴天MV 2160P修复版');
    expect(plan.clean).toBe('周杰伦 晴天');
    expect(plan.tiers[0]).toBe(plan.full);
    expect(plan.tiers).toContain('周杰伦 晴天');
  });

  it('书名号里的歌名当核心，全角括号与空格也能处理', () => {
    const plan = normalizeBiliQuery('《起风了》 官方高清MV　完整版 无损');
    expect(plan.songHint).toBe('起风了');
    expect(plan.clean).toBe('起风了');
    expect(plan.tiers).toContain('起风了');
  });

  it('超长标题按「标题全串 → 歌名 + 歌手 → 歌名」拆成最多 4 级', () => {
    const plan = normalizeBiliQuery('【无损音质】《起风了》-买辣椒也用券  “起风了，也让我想起了那年夏天”');
    expect(plan.tiers.length).toBeLessThanOrEqual(4);
    expect(plan.tiers[0]).toContain('无损音质');
    expect(plan.tiers).toContain('起风了');
    expect(new Set(plan.tiers.map((tier) => tier.replace(/\s+/g, '').toLowerCase())).size).toBe(plan.tiers.length);
  });
});

describe('面板搜索：相似度重排', () => {
  it('容忍标点、括号与语序差异', () => {
    const exact = titleSimilarity('周杰伦 晴天', '【4K修复】周杰伦 - 晴天MV 2160P修复版');
    const swapped = titleSimilarity('晴天 周杰伦', '周杰伦 - 晴天 MV');
    const other = titleSimilarity('周杰伦 晴天', '周杰伦 - 稻香 MV');
    expect(exact).toBeGreaterThan(0.6);
    expect(swapped).toBeGreaterThan(0.6);
    expect(other).toBeLessThan(0.5);
    expect(exact).toBeGreaterThan(other);
  });

  it('同一首歌的不同版本（现场 / MV）主体相似度接近，供演绎冲突判断', () => {
    const live = titleSimilarity('起风了', '起风了 官方现场版');
    const mv = titleSimilarity('起风了', '起风了 官方MV');
    expect(Math.abs(live - mv)).toBeLessThan(0.1);
  });
});

describe('面板搜索：过滤非翻唱素材', () => {
  const junk = (title: string, extra: Partial<SearchHit> = {}): SearchHit => hit('BV1', title, extra);

  it('直播 / 合集 / 教程 / 器乐 / 切片 / 短视频都过滤', () => {
    expect(junkReason(junk('起风了 直播回放', { durationSec: 300 }))).toBe('live');
    expect(junkReason(junk('起风了 合集 20首', { durationSec: 300 }))).toBe('collection');
    expect(junkReason(junk('起风了 钢琴教学', { durationSec: 300 }))).toBe('tutorial');
    expect(junkReason(junk('起风了 纯音乐 伴奏', { durationSec: 300 }))).toBe('instrumental');
    expect(junkReason(junk('起风了 片段', { durationSec: 30 }))).toBe('clip');
    expect(junkReason(junk('起风了 官方MV', { durationSec: 20 }))).toBe('short');
  });

  it('带人声的钢琴弹唱不按器乐误杀', () => {
    expect(junkReason(junk('起风了 钢琴弹唱 翻唱', { durationSec: 240 }))).toBeNull();
    expect(junkReason(junk('起风了 官方MV', { durationSec: 240, typename: '音乐' }))).toBeNull();
  });
});

describe('面板搜索：分级降级与直接 BV', () => {
  it('输入 BV 号直接解析，不走搜索', async () => {
    let calls = 0;
    const client: Pick<BiliClient, 'search'> = {
      search: async () => { calls += 1; return []; },
    };
    const pick = await searchBiliWithFallback(client, 'BV1d4411N7zD');
    expect(calls).toBe(0);
    expect(pick.confident).toBe(true);
    expect(pick.candidates.map((item) => item.bvid)).toEqual(['BV1d4411N7zD']);
    expect(pick.diag?.tier).toBe(0);
  });

  it('输入 bilibili 链接直接解析，不走搜索', async () => {
    let calls = 0;
    const client: Pick<BiliClient, 'search'> = {
      search: async () => { calls += 1; return []; },
    };
    const pick = await searchBiliWithFallback(client, 'https://www.bilibili.com/video/BV1DJ4m1n75P?p=1');
    expect(calls).toBe(0);
    expect(pick.candidates[0]?.bvid).toBe('BV1DJ4m1n75P');
    expect(pick.diag?.tier).toBe(0);
  });

  it('标题全串搜不到时逐级缩词；记录命中的级别与关键词', async () => {
    const seen: string[] = [];
    const client: Pick<BiliClient, 'search'> = {
      search: async (keyword) => {
        seen.push(keyword);
        if (keyword === '起风了 买辣椒也用券') return [hit('BV0000000001', '【无损】起风了 买辣椒也用券')];
        return [];
      },
    };
    const pick = await searchBiliWithFallback(client, '起风了 买辣椒也用券 官方MV');
    expect(seen).toEqual(['起风了 买辣椒也用券 官方MV', '起风了 买辣椒也用券']);
    expect(pick.confident).toBe(true);
    expect(pick.candidates[0]?.bvid).toBe('BV0000000001');
    expect(pick.diag?.tier).toBe(2);
    expect(pick.diag?.keyword).toBe('起风了 买辣椒也用券');
    expect(pick.diag?.attempts.map((item) => item.relevant)).toEqual([0, 1]);
  });

  it('相似度重排把目标排到播放量更高的无关视频前面，并统计过滤条数', async () => {
    const client: Pick<BiliClient, 'search'> = {
      search: async () => [
        hit('BV0LIVE', '晴天 直播回放', { durationSec: 300 }),
        hit('BV0CLIP', '晴天 片段', { durationSec: 30 }),
        hit('BV0HOT', '周杰伦 稻香 官方MV', { play: 9_000_000 }),
        hit('BV0TARGET', '晴天 周杰伦 官方MV', { play: 1000 }),
      ],
    };
    const pick = await searchBiliWithFallback(client, '晴天 周杰伦');
    expect(pick.candidates[0]?.bvid).toBe('BV0TARGET');
    expect(pick.confident).toBe(true);
    expect(pick.diag?.filtered).toBe(2);
    expect(pick.diag?.filteredReasons).toMatchObject({ live: 1, clip: 1 });
  });

  it('全都不相关时不误报命中', async () => {
    const client: Pick<BiliClient, 'search'> = {
      search: async () => [hit('BV0OTHER', '周杰伦 稻香 官方MV')],
    };
    const pick = await searchBiliWithFallback(client, '根本不存在的歌曲 XYZQWERTY');
    expect(pick.confident).toBe(false);
    expect(pick.reason === 'weak-match' || pick.reason === 'partial').toBe(true);
  });
});

describe('面板搜索：与桌宠共用歌名匹配规则', () => {
  it('「歌手《歌名》…」类标题在面板里也判 suffix，不再误报 partial', async () => {
    const lin: Pick<BiliClient, 'search'> = {
      search: async () => [
        hit('BV1VL4y1n7cY', '【高清纯享】 林志炫 -《知否知否》 雨后清晨，看昨夜花开花落 「时光音乐会」', { durationSec: 244 }),
      ],
    };
    const pick = await searchBiliWithFallback(lin, '知否知否 林志炫');
    expect(pick.candidates[0]!.matchLevel).toBe('suffix');
    expect(pick.candidates[0]!.warnings).not.toContain('partial');
    expect(pick.confident).toBe(true);

    const huang: Pick<BiliClient, 'search'> = {
      search: async () => [
        hit('BV1nv2CB3Ebm', '黄霄雲《此生不换》百万豪装录音棚大声听', { durationSec: 244 }),
      ],
    };
    const pick2 = await searchBiliWithFallback(huang, '此生不换');
    expect(pick2.candidates[0]!.matchLevel).toBe('suffix');
    expect(pick2.candidates[0]!.warnings).not.toContain('partial');
  });

  it('普通包含关系（Remember 之于 Always Remember Us This Way）在面板里仍是 partial', async () => {
    const client: Pick<BiliClient, 'search'> = {
      search: async () => [hit('BV1JG4y1d7SE', 'Always Remember Us This Way', { durationSec: 200 })],
    };
    const pick = await searchBiliWithFallback(client, 'Remember');
    expect(pick.candidates[0]!.matchLevel).toBe('partial');
    expect(pick.candidates[0]!.warnings).toContain('partial');
    expect(pick.confident).toBe(false);
  });

  it('粘贴整条视频标题仍能命中（去括号段后同名算 exact）', async () => {
    const client: Pick<BiliClient, 'search'> = {
      search: async () => [hit('BV1xx411c7mD', '【全曲翻唱】整个KTV最拼命的春日影', { durationSec: 200 })],
    };
    const pick = await searchBiliWithFallback(client, '【全曲翻唱】整个KTV最拼命的春日影');
    expect(pick.candidates[0]!.matchLevel).toBe('exact');
    expect(pick.confident).toBe(true);
  });
});

describe('多 P 合集与单 P 超长', () => {
  const long = (bvid: string, title: string, durationSec = 7200): SearchHit =>
    hit(bvid, title, { durationSec });

  it('多 P 保留并列出分 P，单 P 超长跳过，正常时长不查 view', async () => {
    const calls: string[] = [];
    const view = async (bvid: string) => {
      calls.push(bvid);
      if (bvid === 'BVMULTI') {
        return {
          title: '华语金曲合集',
          durationSec: 7200,
          pages: [
            { cid: 111, page: 1, part: '第一首', durationSec: 240 },
            { cid: 222, page: 2, part: '第二首', durationSec: 260 },
          ],
        };
      }
      return { title: '超长单曲', durationSec: 7200, pages: [{ cid: 333, page: 1, part: '超长单曲', durationSec: 7200 }] };
    };
    const result = await classifyOverlongHits([
      long('BVMULTI', '华语金曲合集'),
      long('BVSINGLE', '超长单曲'),
      hit('BVNORMAL', '起风了 官方MV', { durationSec: 240 }),
    ], view);
    expect(result.hits.map((item) => item.bvid)).toEqual(['BVMULTI', 'BVNORMAL']);
    expect(result.hits[0]!.partCount).toBe(2);
    expect(result.hits[0]!.pages?.map((page) => page.cid)).toEqual([111, 222]);
    expect(result.hits[0]!.pages?.[1]!.overlong).toBe(false);
    expect(result.skipped.map((item) => item.bvid)).toEqual(['BVSINGLE']);
    // 只对超长的那两条查 view。
    expect(calls.sort()).toEqual(['BVMULTI', 'BVSINGLE']);
  });

  it('view 失败按单 P 超长跳过，不放行两小时音频', async () => {
    const result = await classifyOverlongHits([long('BVFAIL', '超长视频')], async () => {
      throw new Error('HTTP 412');
    });
    expect(result.hits).toHaveLength(0);
    expect(result.skipped.map((item) => item.bvid)).toEqual(['BVFAIL']);
  });

  it('没有 view 的替身保持原行为，不误判', async () => {
    const hits = [long('BVOLD', '超长视频')];
    const result = await classifyOverlongHits(hits, undefined);
    expect(result.hits).toEqual(hits);
    expect(result.skipped).toEqual([]);
  });

  it('keepOverlong 保留单 P 超长候选（试听用），view 失败也保留', async () => {
    const view = async () => ({
      title: '超长单曲',
      durationSec: 7200,
      pages: [{ cid: 333, page: 1, part: '超长单曲', durationSec: 7200 }],
    });
    const result = await classifyOverlongHits([long('BVSINGLE', '超长单曲')], view, { keepOverlong: true });
    expect(result.hits.map((item) => item.bvid)).toEqual(['BVSINGLE']);
    expect(result.skipped).toEqual([]);
    const failed = await classifyOverlongHits([long('BVFAIL', '超长视频')], async () => {
      throw new Error('HTTP 412');
    }, { keepOverlong: true });
    expect(failed.hits.map((item) => item.bvid)).toEqual(['BVFAIL']);
  });

  it('多 P 不因「合集」被标 bad-title / overlong，但仍提示 multi-part', () => {
    const pick = pickCandidates([{
      ...long('BVMULTI', '华语金曲合集'),
      partCount: 40,
      pages: [{ cid: 1, page: 1, part: '第一首', durationSec: 240 }],
    }], '华语金曲');
    expect(pick.candidates[0]!.warnings).not.toContain('overlong');
    expect(pick.candidates[0]!.warnings).not.toContain('bad-title');
    expect(pick.candidates[0]!.warnings).toContain('multi-part:40');
    // 需要用户先选分 P，不能当成一首歌直接开跑。
    expect(pick.confident).toBe(false);
  });

  it('面板搜索跳过单 P 超长并统计条数，多 P 带分 P 列表', async () => {
    const client: Pick<BiliClient, 'search' | 'view'> = {
      search: async () => [
        long('BVSINGLE', '晴天 完整版', 7200),
        long('BVMULTI', '晴天 合集', 7200),
        hit('BVNORMAL', '晴天 官方MV', { durationSec: 240 }),
      ],
      view: async (bvid) => bvid === 'BVMULTI'
        ? {
          title: '晴天 合集',
          durationSec: 7200,
          pages: [
            { cid: 11, page: 1, part: '晴天 第一版', durationSec: 240 },
            { cid: 22, page: 2, part: '晴天 第二版', durationSec: 250 },
          ],
        }
        : { title: '晴天 完整版', durationSec: 7200, pages: [{ cid: 33, page: 1, part: '晴天 完整版', durationSec: 7200 }] },
    };
    const pick = await searchBiliWithFallback(client, '晴天');
    expect(pick.skippedOverlong).toBe(1);
    expect(pick.diag?.skippedOverlong).toBe(1);
    expect(pick.candidates.map((item) => item.bvid)).not.toContain('BVSINGLE');
    const multi = pick.candidates.find((item) => item.bvid === 'BVMULTI')!;
    expect(multi.partCount).toBe(2);
    expect(multi.pages?.map((page) => page.part)).toEqual(['晴天 第一版', '晴天 第二版']);
  });
});

describe('分 P 下载带 cid', () => {
  const respond = (body: unknown): Response => ({
    ok: true,
    status: 200,
    json: async () => body,
    arrayBuffer: async () => new Uint8Array(),
  }) as unknown as Response;

  it('playurl 用选中的 cid，标题与时长取分 P 的', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('/view')) {
        return respond({
          code: 0,
          data: {
            cid: 111,
            title: '华语金曲合集',
            duration: 7200,
            pages: [
              { cid: 111, page: 1, part: '第一首', duration: 240 },
              { cid: 222, page: 2, part: '第二首', duration: 260 },
            ],
          },
        });
      }
      return respond({ code: 0, data: { dash: { audio: [{ baseUrl: 'https://audio/x', mimeType: 'audio/mp4', bandwidth: 128000 }] } } });
    }));
    const info = await audioUrlOf('BVMULTI', 222);
    expect(urls.some((url) => url.includes('/playurl') && url.includes('cid=222'))).toBe(true);
    expect(info.title).toBe('第二首');
    expect(info.durationSec).toBe(260);
  });
});
