/**
 * 标题匹配的通用规则：不维护具体的版本名 / 演唱者名单。
 *
 * 两类线索：
 * - **查询结构**：按空白与标点分词，第一个词当歌名，后面的词都当附加片段
 *   （「某歌 某某版」「某歌 歌手名」「某歌 0.9x版」……）。不管后缀是什么词，
 *   只要它在查询里单独成段，就按同一套权重处理。
 * - **文字形态**：常见的版本标记（xxx版、翻唱、cover、remix、live、MV、伴奏……）
 *   用来识别单个词里的版本意图，并判断两个标题之间多出来的片段是不是「版本 / 演唱者」。
 *
 * 所以未收录的新后缀也能生效：多段查询靠结构识别；连写的标题靠「xxx版」、分隔符、
 * 或紧贴歌名的人名/团体名（2-8 个汉字、首字母大写的拉丁词）识别。
 */

/** 规范化时保留的字符：Unicode 字母与数字（汉字属于 Letter）。 */
const KEEP_CHAR = /[\p{L}\p{N}]/u;
/** 分词：字母/数字之外的连续字符都算分隔。 */
const TOKEN_SPLIT = /[^\p{L}\p{N}]+/u;

/**
 * 常见繁体字 → 简体字（只用于检索比较，不改展示文案）：歌手名 / 歌名简繁混写时
 * （如「黄霄云」对「黄霄雲《此生不换》」）仍能对上。按两字一对逐个折叠，不依赖外部词典。
 */
const VARIANT_PAIRS =
  '雲云張张陳陈鄧邓劉刘黃黄華华傑杰倫伦愛爱夢梦聲声樂乐時时間间後后來来過过還还這这麼么說说誰谁對对開开關关門门問问聽听見见現现實实學学習习書书寫写電电話话語语讀读頭头臉脸淚泪傷伤難难離离別别雙双單单飛飞機机車车馬马鳥鸟魚鱼龍龙鳳凤風风紅红藍蓝綠绿銀银鐵铁錢钱買买賣卖貴贵價价輕轻長长舊旧壞坏醜丑惡恶錯错歸归嗎吗們们樣样為为會会沒没無无經经將将讓让給给從从於于與与雖虽許许應应該该須须詞词詩诗戀恋緣缘歡欢記记憶忆繼继續续結结敗败勝胜負负輸输贏赢獲获捨舍選选擇择決决變变響响藝艺體体團团队队员员師师醫医萬万億亿兩两個个隻只條条塊块點点幾几鐘钟號号碼码線线網网络络視视频频劇剧场场館馆廳厅區区縣县鄉乡镇镇國国際际亞亚歐欧東东橋桥島岛灣湾歲岁獎奖獨独環环產产異异當当盡尽監监盤盘眾众確确種种稱称穩稳窮穷競竞筆笔節节範范簡简約约級级紀纪純纯紙纸納纳細细組组終终絕绝統统絲丝維维緊紧練练編编縮缩總总織织纏缠罰罚罷罢義义聞闻聯联職职腦脑腳脚臨临舉举藥药處处虛虚蟲虫衝冲補补裝装裡里裏里製制複复襲袭規规覽览覺觉觀观觸触計计訂订認认討讨訓训議议講讲謝谢證证識识譯译護护讚赞貝贝財财貨货責责費费資资賓宾賞赏賠赔賽赛贈赠趕赶躍跃軌轨軍军軟软較较載载輔辅輛辆輪轮輯辑轉转辭辞農农運运達达違违遺遗遙遥郵邮鄰邻釋释針针鈴铃銳锐鋒锋鍵键錦锦鏡镜鑰钥閃闪閉闭閒闲閑闲陽阳陰阴陣阵階阶陸陆險险隨随隱隐霧雾靈灵靜静頁页頂顶項项順顺預预領领顏颜願愿類类顧顾顯显臺台檯台颱台飯饭飲饮飾饰餅饼養养餘余館馆饅馒駕驾騎骑騙骗驅驱驕骄驗验驚惊髮发發发鬥斗鬧闹魯鲁鮮鲜鯨鲸鴨鸭鵝鹅鶴鹤鷹鹰麥麦黨党齊齐齒齿齡龄龜龟';

const FOLD: Record<string, string> = {};
for (let i = 0; i + 1 < VARIANT_PAIRS.length; i += 2) {
  FOLD[VARIANT_PAIRS[i]!] = VARIANT_PAIRS[i + 1]!;
}

function foldChar(ch: string): string {
  return FOLD[ch] ?? ch;
}

/** 检索名规范化：只留字母与数字，统一小写并把常见繁体折叠成简体；标点、空格、表情都不参与比较。 */
export function norm(text: string): string {
  const raw = String(text || '').toLowerCase();
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = foldChar(raw[i]!);
    if (KEEP_CHAR.test(ch)) out += ch;
  }
  return out;
}

/** 规范化并记录每个字符在原文中的位置，用于判断附加片段前有没有分隔符。 */
function normWithMap(text: string): { value: string; map: number[] } {
  const raw = String(text || '').toLowerCase();
  let value = '';
  const map: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (!KEEP_CHAR.test(ch)) continue;
    value += foldChar(ch);
    map.push(i);
  }
  return { value, map };
}

/** 去掉 B 站标题里的高亮标签与 HTML 实体。 */
export function stripTags(text: string): string {
  return String(text || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

export function tokensOf(query: string): string[] {
  return String(query || '')
    .toLowerCase()
    .split(TOKEN_SPLIT)
    .map((token) => norm(token))
    .filter((token) => token.length > 0);
}

const CJK_ONLY = /^[\u3400-\u9fff]+$/;
const SPEED_MULTIPLIER = /^\d+(?:\.\d+)?x$/;

/** 拉丁词边界匹配：避免 "discover" 命中 "cover"、"alive" 命中 "live"。 */
function latinWord(text: string, words: string): boolean {
  return new RegExp(`(?:^|[^a-z])(?:${words})(?:[^a-z]|$)`).test(text);
}

/** 演绎方式分类。只有分类不同（现场 vs MV、原版 vs 翻唱）才需要问用户，同一类的不同搬运不用问。 */
const RENDITION_KINDS: Array<{ kind: string; test: (low: string) => boolean }> = [
  { kind: 'cover', test: (s) => /翻唱|翻自/.test(s) || latinWord(s, 'covers?|covered') },
  { kind: 'live', test: (s) => /现场|演唱会/.test(s) || latinWord(s, 'live') },
  { kind: 'remix', test: (s) => /加速|减速|慢速|升调|降调|变调|改编|重制|重置/.test(s) || latinWord(s, 'remix|dj|remaster(?:ed)?') },
  { kind: 'instrumental', test: (s) => /伴奏|纯音乐|消音|卡拉ok|ktv/.test(s) || latinWord(s, 'instrumental|inst|karaoke') },
  { kind: 'vocal', test: (s) => /男版|女版|男声|女声|童声|合唱|清唱/.test(s) || latinWord(s, 'acoustic') },
  { kind: 'mv', test: (s) => latinWord(s, 'mv') },
];

/** 返回演绎方式签名（排序后用 + 连接）；空串表示没有版本标记。 */
export function renditionKinds(text: string): string {
  const low = String(text || '').toLowerCase();
  return RENDITION_KINDS
    .filter((item) => item.test(low))
    .map((item) => item.kind)
    .sort()
    .join('+');
}

export function isRendition(text: string): boolean {
  return renditionKinds(text) !== '';
}

/**
 * 一个片段是否像版本 / 演唱者后缀：
 * 任何「xxx版」、加速倍率（0.9x）、常见演绎标记、feat/ft。
 * 这里只认形态，不认具体名字；人名与团体名由 {@link isAppendedSuffix} 的结构规则处理。
 */
export function isSuffixMarker(text: string): boolean {
  const raw = String(text || '').trim();
  if (!raw) return false;
  if (isRendition(raw)) return true;
  const plain = norm(raw);
  return plain.endsWith('版') || SPEED_MULTIPLIER.test(plain)
    || latinWord(raw.toLowerCase(), 'feat|ft');
}

/** 附加片段是否像版本 / 演唱者：有分隔符、有版本标记、连写的人名（2-8 汉字或首字母大写拉丁词）。 */
export function isAppendedSuffix(extra: string, boundary: boolean): boolean {
  const raw = String(extra || '').trim();
  const plain = norm(raw);
  if (!plain) return false;
  if (boundary) return true;
  if (isSuffixMarker(raw)) return true;
  if (CJK_ONLY.test(plain) && plain.length >= 2 && plain.length <= 8) return true;
  // 连写的英文人名 / 团体名：保留原始大小写，避免把 "Rainbow" 拆成 "Rain"+"bow"。
  return /^[A-Z][A-Za-z0-9.&' -]{1,15}$/.test(raw);
}

export interface AppendedSuffix {
  /** 短名在长名中的规范化位置；0 表示前缀命中。 */
  at: number;
  /** 长名比短名多出来的片段（规范化后）。 */
  extra: string;
  /** 多出来的片段是否由空白 / 括号 / 标点隔开。 */
  boundary: boolean;
  /** 这个片段是否像版本或演唱者后缀。 */
  suffix: boolean;
}

/**
 * 判断长标题是不是「短标题 + 一个附加片段」。
 * 例：「某歌」+「某歌 某某版」→ extra「某某版」、有分隔符；
 * 「雨」+「雨天」→ extra「天」，既无分隔符也不是人名，返回 `suffix=false`。
 */
export function appendedSuffix(shortText: string, longText: string): AppendedSuffix | null {
  const short = norm(shortText);
  if (!short) return null;
  const long = normWithMap(longText);
  if (short === long.value) return null;
  const at = long.value.indexOf(short);
  if (at < 0) return null;
  const end = at + short.length;
  const tail = long.value.slice(end);
  const head = long.value.slice(0, at);
  const extra = tail || head;
  if (!extra) return null;
  let boundary = false;
  if (tail) {
    const first = long.map[end];
    boundary = first !== undefined && first > 0 && !KEEP_CHAR.test(String(longText)[first - 1]!);
  } else {
    const last = long.map[at - 1];
    boundary = last !== undefined && last + 1 < String(longText).length
      && !KEEP_CHAR.test(String(longText)[last + 1]!);
  }
  return { at, extra, boundary, suffix: isAppendedSuffix(extra, boundary) };
}

/** 汉字姓名 / 团体名：2-8 个字，不带版本词。 */
const ARTIST_CJK = /^[\u3400-\u9fff]{2,8}$/;

/**
 * 去掉【】[]（）() 包裹段：画质、宣传语、版本标注常常整段写在括号里，
 * 但它们不是歌名的一部分。书名号里的歌名保留。
 */
export function stripBracketSegments(text: string): string {
  return String(text || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 标题里参与「歌名」比较的那一段：去标签、去括号段；整个歌名都在括号里时退回括号内内容。 */
export function songCoreText(title: string): string {
  const tagged = stripTags(title);
  const bare = stripBracketSegments(tagged);
  if (norm(bare)) return bare;
  return tagged.replace(/[【】\[\]（）()]/g, ' ');
}

/**
 * 歌名之后多出来的那一截，是否像「歌手 / 版本」之类的后缀。
 * 与 {@link isAppendedSuffix} 的区别：**不接受任意多词尾巴**，所以
 * 「Remember」+「Us This Way」不会被当成同名前缀，只算标题里包含这个词。
 */
export function looksLikeVersionTail(extra: string): boolean {
  const raw = String(extra || '').trim();
  if (!raw) return false;
  if (isSuffixMarker(raw)) return true;
  const parts = raw.split(/[^\p{L}\p{N}]+/u).filter((part) => part.length > 0);
  if (!parts.length || parts.length > 3) return false;
  // 纯拉丁的尾巴：只接受单个首字母大写的人名 / 团体名；两三个拉丁词多半是歌名续写
  // （Always Remember Us This Way 里的 Remember Us This Way），不能当歌手。
  const latin = parts.filter((part) => /^[A-Za-z0-9.&']+$/.test(part));
  if (latin.length > 1) return false;
  return parts.every((part) => {
    const plain = norm(part);
    if (!plain) return true;
    if (isSuffixMarker(part)) return true;
    if (ARTIST_CJK.test(plain)) return true;
    return /^[A-Z][A-Za-z0-9]{0,14}$/.test(part);
  });
}

export type SongMatchLevel = 'exact' | 'suffix' | 'partial' | 'none';

/** 标题里被书名号 / 引号整段写明的歌名，是否就是查询词（或查询词 + 版本尾巴）。 */
function quotedSongMatch(title: string, q: string): boolean {
  const raw = stripTags(title);
  // 多个书名号多半是串烧 / 歌单，不按同名单曲放行。
  if ([...raw.matchAll(/《([^》]*)》/g)].map((m) => norm(m[1] ?? '')).filter(Boolean).length > 1) return false;
  const re = /《([^》]*)》|「([^」]*)」|『([^』]*)』/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const inner = norm(m[1] ?? m[2] ?? m[3] ?? '');
    if (!inner) continue;
    if (inner === q) return true;
    if (inner.startsWith(q) && looksLikeVersionTail(inner.slice(q.length))) return true;
  }
  return false;
}

/** 歌名前面那段能不能是「歌手 / 宣传词」前缀：明确的分隔符，或空格隔开的 2–8 字汉字名。 */
function leadingPrefixOk(core: string, songStart: number, boundary: boolean): boolean {
  const headRaw = core.slice(0, songStart).trim();
  if (!norm(headRaw)) return false;
  // 「歌手 - 歌名」「歌手 | 歌名」这类明确分隔。
  if (/[-–—|｜]/.test(core.slice(Math.max(0, songStart - 3), songStart))) return true;
  // 没有强分隔符时，只认由标点 / 空格隔开的汉字歌手名，避免拆开两词英文歌名。
  return boundary && ARTIST_CJK.test(norm(headRaw));
}

/**
 * 歌名级匹配：exact 整名相同；suffix 歌名 + 歌手/版本尾巴；partial 只是标题里包含这个词
 * （如「Always Remember Us This Way」里的 remember）；none 完全没出现。
 * 歌名不在标题开头也认：「歌手《歌名》…」「歌手 - 歌名」这类合集 / 录音棚标题很常见，
 * 只要书名号整段写明歌名，或前面是隔开的歌手前缀且后面只剩版本尾巴，都算 suffix。
 * partial 永远不能自动开跑 —— 那是另一首歌。
 */
export function songMatchLevel(title: string, query: string): SongMatchLevel {
  const q = norm(query);
  if (!q) return 'none';
  const core = songCoreText(title);
  const { value: plain, map } = normWithMap(core);
  if (!plain) return 'none';
  if (plain === q) return 'exact';
  if (plain.startsWith(q)) {
    const end = map[q.length - 1];
    if (end === undefined) return 'partial';
    return looksLikeVersionTail(core.slice(end + 1)) ? 'suffix' : 'partial';
  }
  const at = plain.indexOf(q);
  if (at < 0) return 'none';
  if (quotedSongMatch(title, q)) return 'suffix';
  const start = map[at];
  const end = map[at + q.length - 1];
  if (start === undefined || end === undefined) return 'partial';
  const raw = String(core);
  const boundary = start > 0 && !KEEP_CHAR.test(raw[start - 1]!);
  if (!leadingPrefixOk(raw, start, boundary)) return 'partial';
  const tail = raw.slice(end + 1);
  return !tail.trim() || looksLikeVersionTail(tail) ? 'suffix' : 'partial';
}

/** 文本里歌名之后的原文尾巴（按规范化后的首次命中），用来猜歌手；没有命中返回空串。 */
export function tailAfter(text: string, query: string): string {
  const q = norm(query);
  if (!q) return '';
  const raw = String(text || '');
  const { value, map } = normWithMap(raw);
  const at = value.indexOf(q);
  if (at < 0) return '';
  const end = map[at + q.length - 1];
  return end === undefined ? '' : raw.slice(end + 1);
}

export interface QueryParts {
  /** 第一个词：歌名（多段查询时）。 */
  base: string;
  /** 歌名之后的词：版本 / 演唱者 / 团体等附加片段，不依赖具体词表。 */
  qualifiers: string[];
  /** 全部查询词。 */
  tokens: string[];
  /** 规范化后的完整查询。 */
  full: string;
  /** 查询本身是否带有「版本 / 演唱者」意图。 */
  suffixIntent: boolean;
}

/** 按结构拆查询：多段时后续词一律是附加片段；单段时看有没有版本形态标记。 */
export function splitQuery(query: string): QueryParts {
  const tokens = tokensOf(query);
  const qualifiers = tokens.slice(1);
  const allLatin = tokens.length > 0 && tokens.every((token) => /^[a-z0-9]+$/.test(token));
  const suffixIntent = tokens.length > 1
    ? !allLatin || qualifiers.some((token) => isSuffixMarker(token) || isAppendedSuffix(token, false))
    : tokens.length === 1 && isSuffixMarker(tokens[0]!);
  return { base: tokens[0] ?? '', qualifiers, tokens, full: norm(query), suffixIntent };
}
