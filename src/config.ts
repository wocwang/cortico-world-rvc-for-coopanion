import type { ConfigGroup } from 'cortico/core/types.ts';
import { pick, type Language } from 'cortico/core/language.ts';

export const RVC_ID = 'rvc';

/** 推理档：沿用 gpt-sovits 的口径，`auto` 检测 NVIDIA 显卡后优先 CUDA 档运行时。 */
export type RvcTier = 'auto' | 'cuda' | 'cpu';

/** 清唱 / 翻唱；与翻唱库的 `LibraryKind` 同一口径。 */
export type RvcKind = 'clean' | 'cover';

/** 输出音频格式：wav 无损，mp3 体积小。 */
export type RvcFormat = 'wav' | 'mp3';

/** 防削波方式：limit 只压超限瞬态峰；scale 整条等比调低（旧行为）。 */
export type RvcClipMode = 'limit' | 'scale';

/** 音高跟踪器：rmvpe 与训练标签同源；sw2 用 SwiftF0 打底再叠 pm 八度守卫。 */
export type RvcF0Method = 'rmvpe' | 'sw2';

/**
 * 长音频三态：整段一次进模型 / 固定 20 秒切片 / 按能量静音点切片。
 * 三态互斥，不再有「chunk=false 时 silenceChunk 静默失效」的隐式关系。
 */
export type RvcChunkMode = 'full' | 'fixed' | 'silence';

/** config.json 的 `worlds.rvc` 段。 */
export interface RvcConfigSection {
  enabled: boolean;
  /** 随 Coopanion 启动时自动拉起引擎；关掉就等面板点「启动引擎」。 */
  autoStart: boolean;
  /**
   * 闲置多少分钟后停掉引擎子进程、释放显存/内存；0 表示不停。
   * 只回收引擎，9881 接口与面板保持不变；下一条请求会自动重新拉起。
   */
  idleMinutes: number;
  /** 翻唱后保留人声/伴奏/变声结果，供面板重新混音；默认开。 */
  keepStems: boolean;
  /** 桌宠点歌默认类型：用户没明确说清唱 / 翻唱时用它。 */
  singKind: RvcKind;
  /** 桌宠点歌只在翻唱库选取：库里没有就直说，不去 B 站搜索现做。 */
  libraryOnly: boolean;
  /** 面板翻唱与 B 站一键生成的默认类型。 */
  panelKind: RvcKind;
  /** 默认输出格式：面板翻唱 / 清唱 / 桌宠自动生成都用它；面板里仍可逐次切换。 */
  outputFormat: RvcFormat;
  /** 防削波方式：默认峰值限幅；面板混音区仍可逐次切换。 */
  clipMode: RvcClipMode;
  /** 翻唱完成后默认保存到翻唱库（面板勾选框与桌宠自动生成共用）。 */
  saveToLibrary: boolean;
  /** 默认保存原声副本，方便之后原地重跑。 */
  keepSource: boolean;
  /** 唱歌时用一句短哼带动桌宠嘴型；关掉后不再为嘴型额外调 pet_say。 */
  mouthAnimation: boolean;
  /** 桌宠唱歌 / 自动播放的音量，0..100；调了会对正在播放的歌立即生效。 */
  volume: number;
  /** 翻唱会话保留天数；0 表示不按时间清理。 */
  sessionDays: number;
  /** 翻唱会话总容量上限（GB）；0 表示不按容量清理。 */
  sessionMaxGb: number;
  /**
   * 翻唱库容量上限（GB）；0 表示不限。超过只在面板提示「容量已超」，
   * 照常保存，不拒绝也不自动删除。
   */
  libraryMaxGb: number;
  /**
   * 高质量人声分离（Mel-Band RoFormer）。默认关；开启后第一次使用才下载约 871 MB 权重。
   * CUDA 不可用 / 显存不足 / 权重缺失时自动回退默认档，不阻塞翻唱。
   */
  highSeparator: boolean;
  /** 推理档；改档后重建派生 venv 并重启引擎生效。 */
  tier: RvcTier;
  /**
   * RVC 推理代码目录。空为扩展包自带的 `vendor/rvc`（只含源码，不含权重）。
   */
  codeDir: string;
  /**
   * 模型资产目录（`hubert_base/`、`rmvpe/`）。空为插件数据目录下的 `assets`。
   * 资产约 370 MB，首次使用在面板里安装（断点续传、SHA-256 校验），不随包分发。
   */
  assetsDir: string;
  /**
   * 派生 venv 里的 `python.exe`。空为插件数据目录下的 `venv\Scripts\python.exe`。
   * 派生 venv 以 gpt-sovits 运行时为 base（`--system-site-packages`），不复制整套运行时。
   */
  pythonPath: string;
  /**
   * 借用 base 解释器的 gpt-sovits 运行时目录（含 `runtime/python.exe`）；里面的 ffmpeg 也会被复用。
   * 空为在 `<部署根>/runtimes/gpt-sovits/` 下自动挑一个可用版本。
   */
  runtimeDir: string;
  /** 音色权重目录（`.pth` 与同名 `.index`）；空为插件数据目录下的 `voices`。 */
  voicesDir: string;
  /** 默认音色：`.pth` 文件名去掉扩展名。空为 `voicesDir` 里第一个。 */
  voice: string;
  /** 变调，半音，−24..24。 */
  pitch: number;
  /** 索引率（检索特征掺入比例），0..1；该音色没有 `.index` 时忽略。 */
  indexRate: number;
  /** 保护清辅音，0..1；越高越保留原清辅音，1 为无音高帧完全使用原特征。 */
  protect: number;
  /** 静音门：把「本来没人声」的段压成数字静音，去掉分离残留被放大后的嘶声；默认开。 */
  silenceGate: boolean;
  /** 气声保护：模型在气声/轻声上会「编」出低频嗡鸣，这些帧换回干声；默认开。 */
  breathGuard: boolean;
  /** 高音幻觉保护：输出音高明显高于干声的帧换回干声（模型凭空唱出高八度噪声）；默认开。 */
  highGuard: boolean;
  /** 高音补救：整段掉八度时降到音域内重唱，再保共振峰升回去；默认关。 */
  highRescue: boolean;
  /**
   * 自动定调：按每个音色的沙哑度表，在 −12..+19 半音里选平均最不沙的调。
   * 与手动变调显式互斥：打开时面板禁用变调输入并显示实际选定的调。
   */
  autoKey: boolean;
  /**
   * 拆主唱：分离后再把 vocals 拆成 lead / back，只把 lead 送进 RVC；
   * 默认关，关闭时流程与旧版完全一致。
   */
  splitLead: boolean;
  /**
   * 去混响：在拆主唱 / rescue 之后、写 stems/vocals.wav 与进 RVC 之前对 lead 去混响；
   * splitLead 关闭时对整条 vocals 生效，清唱模式同样适用。默认关。
   */
  dereverb: boolean;
  /**
   * 长音频三态，默认按静音切。旧版的 `chunk`（请求级）与 `silenceChunk`（全局）
   * 由 `effectiveChunkMode` / `resolveChunkMode` 合并迁移，见下面的辅助函数。
   */
  chunkMode?: RvcChunkMode;
  /**
   * 旧版全局开关：静音点分片。仅用于迁移旧配置，不再出现在设置页，也不再单独生效。
   * @deprecated 用 `chunkMode`。
   */
  silenceChunk?: boolean;
  /** 八度修复：只升不降地修掉被和声拉低八度的 f0，并交给注入；默认关，只在拆主唱时有意义。 */
  f0OctaveFix: boolean;
  /** 音高跟踪器：默认 rmvpe；sw2 需要自己选。按每次请求下发，改完即时生效。 */
  f0Method: RvcF0Method;
  /** 对其他插件开放本机 HTTP 接口：只监听 127.0.0.1。 */
  httpApi: boolean;
  /** HTTP 接口端口；默认 9881。改端口要重挂扩展（重启 World）才生效。 */
  httpPort: number;
  /** HTTP 接口的访问令牌；留空不校验（接口只监听回环地址）。 */
  httpToken: string;
}

export const PITCH_MIN = -24;
export const PITCH_MAX = 24;
export const PROTECT_MAX = 1;
export const DEFAULT_PORT = 9881;
export const VOLUME_MIN = 0;
export const VOLUME_MAX = 100;

/** 请求里没指定时的推理默认值；面板初始值、9881 接口与桌宠点歌共用这份。 */
export interface ConvertDefaults {
  pitch: number;
  indexRate: number;
  protect: number;
}

function withinRange(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

/** 把配置里的这三个数收进合法范围；缺失或非法时回落到出厂值。 */
export function convertDefaults(
  cfg: Partial<Pick<RvcConfigSection, 'pitch' | 'indexRate' | 'protect'>>,
): ConvertDefaults {
  return {
    pitch: Math.round(withinRange(cfg.pitch, PITCH_MIN, PITCH_MAX, RVC_DEFAULTS.pitch)),
    indexRate: withinRange(cfg.indexRate, 0, 1, RVC_DEFAULTS.indexRate),
    protect: withinRange(cfg.protect, 0, PROTECT_MAX, RVC_DEFAULTS.protect),
  };
}

/** 播放音量归一到 0..100 的整数；非法值按 100 处理。 */
export function clampVolume(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(VOLUME_MAX, Math.max(VOLUME_MIN, Math.round(number))) : 100;
}

/** 闲置分钟转毫秒：支持小数（0.5 = 30 秒），0 / 非法值表示不回收。 */
export function idleDelayMs(minutes: unknown): number {
  const value = Number(minutes);
  return Number.isFinite(value) && value > 0 ? Math.round(value * 60_000) : 0;
}

/** 三态切片 → worker 的两个布尔量；整段时显式关掉静音分片，不再有隐式失效。 */
export function chunkToggles(mode: RvcChunkMode): { chunk: boolean; silenceChunk: boolean } {
  return {
    chunk: mode !== 'full',
    silenceChunk: mode === 'silence',
  };
}

function isChunkMode(value: unknown): value is RvcChunkMode {
  return value === 'full' || value === 'fixed' || value === 'silence';
}

/**
 * 配置里的有效三态。旧配置只有 `silenceChunk`：开 → 按静音切，关 → 固定 20 秒；
 * 两者都没有时用新默认「按静音切」。写下 `chunkMode` 后以它为准。
 */
export function effectiveChunkMode(cfg: { chunkMode?: unknown; silenceChunk?: unknown }): RvcChunkMode {
  if (isChunkMode(cfg.chunkMode)) return cfg.chunkMode;
  if (cfg.silenceChunk !== undefined) return cfg.silenceChunk === true ? 'silence' : 'fixed';
  return 'silence';
}

/**
 * 旧持久化值迁移：`chunk` 来自会话/请求的布尔值，`silenceChunk` 来自旧全局开关。
 * 映射表：true+true → silence；true+关 → fixed；false → full。
 * 已经有 `chunkMode` 时直接用。
 */
export function resolveChunkMode(
  mode: unknown,
  chunk?: unknown,
  silenceChunk?: unknown,
): RvcChunkMode {
  if (isChunkMode(mode)) return mode;
  if (chunk === false) return 'full';
  if (chunk === true) return silenceChunk === true ? 'silence' : 'fixed';
  return 'silence';
}

export const RVC_DEFAULTS: RvcConfigSection = {
  enabled: false,
  autoStart: true,
  // 保持旧行为：升级后引擎照旧常驻，想要回收的用户自己开。
  idleMinutes: 0,
  // 默认开：不留分轨就没有可精修的素材；用 7 天 / 8 GB 兜住磁盘。
  keepStems: true,
  // 保持原有行为：桌宠默认清唱，面板一键翻唱默认带伴奏，训完默认入库、默认留原声。
  singKind: 'clean',
  panelKind: 'cover',
  outputFormat: 'wav',
  // 默认峰值限幅：只压超限瞬态峰，伴奏不再被整首压小（旧行为「整体缩放」仍可切回）。
  clipMode: 'limit',
  // 默认保持旧行为：库里没有就让桌宠去 B 站现学一首。
  libraryOnly: false,
  saveToLibrary: true,
  keepSource: true,
  mouthAnimation: true,
  volume: 100,
  sessionDays: 7,
  sessionMaxGb: 8,
  libraryMaxGb: 2,
  highSeparator: false,
  tier: 'auto',
  codeDir: '',
  assetsDir: '',
  pythonPath: '',
  runtimeDir: '',
  voicesDir: '',
  voice: '',
  // 推理默认值的出厂值：面板初始值、9881 接口、桌宠点歌共用（见 convertDefaults）。
  // 面板改过并成功跑过一次后，实际默认值记在 <数据目录>/convert-defaults.json，下次沿用。
  pitch: 0,
  indexRate: 0.3,
  protect: 0.33,
  silenceGate: true,
  breathGuard: true,
  highGuard: true,
  highRescue: false,
  autoKey: false,
  splitLead: false,
  dereverb: false,
  // chunkMode 不写进默认值：旧配置要能靠残留的 silenceChunk 迁移；缺省由 effectiveChunkMode 返回「按静音切」。
  // 八度修复默认关：只在拆主唱开启时才有意义。
  f0OctaveFix: false,
  // 跟踪器默认与训练侧标签同源。
  f0Method: 'rmvpe',
  httpApi: true,
  httpPort: DEFAULT_PORT,
  httpToken: '',
};

const K = `worlds.${RVC_ID}`;

/** `x-options` 的选项源，由定义的 `configOptions` 给出。 */
export const TIER_OPTIONS = `${RVC_ID}:tier`;
export const KIND_OPTIONS = `${RVC_ID}:kind`;
/** 输出格式下拉：wav / mp3。 */
export const FORMAT_OPTIONS = `${RVC_ID}:format`;
/** 防削波方式下拉：limit / scale。 */
export const CLIP_OPTIONS = `${RVC_ID}:clip`;
/** 默认音色下拉：选项由 `listVoices` 扫音色目录现算。 */
export const VOICE_OPTIONS = `${RVC_ID}:voice`;
/** 音高跟踪器下拉：rmvpe / sw2。 */
export const F0_OPTIONS = `${RVC_ID}:f0method`;

const TEXT = {
  zh: {
    title: 'RVC 变声',
    groupConvert: { title: '变声参数', description: '推理档、默认音色与静音门。自动定调、拆主唱、去混响，以及输出保护（气声保护 / 高音幻觉保护）与高音修复（八度修复 / 高音补救）都在翻唱页「高级参数」里按每次请求设置，配置值只作为请求没带时的缺省回落；音高跟踪器在「高级选项」。变调、索引率、保护清辅音在面板里按每次设置；面板初始值、9881 接口与桌宠点歌共用同一份默认值——首次取配置文件里的 pitch / indexRate / protect，之后沿用上一次成功跑过的参数（出厂值 0 / 0.3 / 0.33）。' },
    groupProtect: { title: '输出保护', description: '两个保护都只把异常帧换回原干声，正常演唱段不动；默认都开。合并成一并集 mask 后，先分别判断气声与高音幻觉，再统一换回干声。' },
    groupPitchFix: { title: '高音修复', description: '八度修复与高音补救都默认关，只在拆主唱开启、确实存在第二个声部时才有明确收益。高音幻觉保护不属于这里，在「输出保护」里。' },
    groupAdvanced: { title: '高级选项', description: '音高跟踪器。按每次转换/翻唱即时生效，改完无需重启引擎。' },
    groupDefaults: { title: '点歌与翻唱默认值', description: '桌宠点歌、面板翻唱和两个勾选项的初始值；只影响没明确指定的情况，面板里仍可逐次改。' },
    groupService: { title: '运行与接口', description: '推理代码、派生 venv 与音色目录，以及给其他插件用的本机 HTTP 接口。' },
    autoStart: { title: '随软件自动启动', description: '开启后 Coopanion 启动时就预热 RVC 引擎（约 0.7 GB 显存 / 2.5 GB 内存）；关闭后启动时不预热，但桌宠点歌、面板生成和 9881 请求仍会按需拉起。手动点「停止引擎」后不会被自动拉起。' },
    idleMinutes: { title: '闲置回收（分钟）', description: '多久没有变声/翻唱就停掉引擎子进程、释放显存与内存；支持小数，例如 0.5 = 30 秒，按秒计时。0 表示不回收（默认，保持旧行为）。只回收引擎，9881 接口照常监听，下一条请求会自动重新拉起；桌宠按需拉起的引擎也照此回收。手动点「停止引擎」后不会自动重启，也不会被桌宠拉起。' },
    keepStems: { title: '保留分轨（可精修）', description: '翻唱后把人声、伴奏和变声结果留在插件数据目录的 sessions 下，面板可以只重做混音，不用重新分离和变声。每首 4 分钟的歌约占 250 MB；默认 7 天 / 8 GB 自动清理，只清 sessions，不动 out。关闭后与旧版一样不落盘。' },
    singKind: { title: '桌宠点歌默认类型', description: '用户没明确说「清唱」或「翻唱」时，rvc_sing 用这个类型；也决定 B 站自动生成时带不带伴奏。' },
    libraryOnly: { title: '桌宠点歌只在翻唱库选取', description: '开启后桌宠只播放翻唱库里已有的歌；库里没有就如实说明，不会去 B 站搜索并现做一首。面板里的「B 站搜索」不受影响。' },
    panelKind: { title: '面板翻唱默认类型', description: '翻唱页 BGM 下拉与 B 站一键生成的初始选项；面板里仍可逐次切换。' },
    outputFormat: { title: '默认输出格式', description: '面板翻唱、清唱、母带和桌宠自动生成的默认输出格式。WAV 无损但文件大；MP3 体积小、分享方便。面板里仍可逐次切换。' },
    clipMode: { title: '防削波方式', description: '混音峰值超过 0.99 时怎么处理。峰值限幅（默认）只压超限的那几毫秒峰值，其余样本不动：人声增益按设置生效，伴奏不会再被整首压小。整体缩放是旧行为：整条人声与伴奏一起等比调低，伴奏也跟着变小。面板混音区仍可逐次切换。' },
    saveToLibrary: { title: '完成后默认保存到翻唱库', description: '翻唱页「完成后保存到翻唱库」的初始勾选；桌宠自动生成也按它决定是否入库。关闭后桌宠仍会播放生成结果，只是不入库。' },
    keepSource: { title: '默认保存原声副本', description: '翻唱页「保存原声副本」的初始勾选；保存后可以在「最近翻唱」里原地重跑，不必重新选文件。' },
    mouthAnimation: { title: '唱歌时让嘴型动起来', description: '开启后，提示模型在开唱后用一句短哼（如「♪～」）带动桌宠的 pet_say 气泡，嘴型会跟着动；唱完或切歌后气泡结束、嘴自然闭上。关闭后不再为嘴型额外调 pet_say。桌面宠物的嘴只跟气泡走，所以这是插件侧能做到的动画，不是逐字音频口型。' },
    volume: { title: '播放音量', description: '桌宠唱歌和自动播放的音量，0–100，默认 100。调了会对正在播放的歌立即生效：播放器会在原位置重开一下（约 0.2–0.5 秒），之后的新歌也用这个音量。面板服务页也能直接调。' },
    kindClean: '清唱（只留人声）',
    kindCover: '翻唱（带伴奏）',
    sessionDays: { title: '会话保留天数', description: '超过这么多天的翻唱会话会被清理；0 表示不按时间清理（仍受容量上限约束）。' },
    sessionMaxGb: { title: '会话容量上限（GB）', description: 'sessions 总占用超过这个值时，从最久未用的会话开始删；0 表示不限。只影响 sessions，不动 out。' },
    libraryMaxGb: { title: '翻唱库容量上限（GB）', description: '翻唱库总占用超过这个值时，面板只提示「容量已超」，仍照常保存，不拒绝也不自动删除；0 表示不限。' },
    tier: { title: '推理档', description: '自动：检测到 NVIDIA 显卡就用显卡档，否则 CPU 档。显卡档的派生 venv 基于 CUDA 运行时，变声快很多（约 0.6–0.8 GB 显存）；CPU 档约 1–2 GB 内存。改档后在面板点「重启引擎」生效，切档会自动重建 venv。' },
    tierAuto: '自动',
    tierCuda: '显卡（NVIDIA）',
    tierCpu: 'CPU',
    voice: { title: '默认音色', description: '从音色目录里的 .pth 下拉选择；选「自动（第一个）」或留空时用目录里第一个。导入新音色后重新打开配置即可看到。同名 .index 有则自动带上。' },
    pitch: { title: '变调（半音）', description: '0 为原调；男声转女声一般 +12 左右。' },
    indexRate: { title: '索引率', description: '0..1，越高越贴近音色、但可能带出素材口音；该音色没有 .index 时忽略。' },
    protect: { title: '保护清辅音', description: '保护强度 0–100%，越高越保留原清辅音：无音高帧（齿音、吸气声、气声）越接近原干声。100% 等于这些帧完全用原特征，听感接近不变声；0% 完全不保护。默认 33%。注意迁移：旧版 0.33 因内部 f0 插值实际从未生效，本版会真正开始保护，默认输出在清辅音/气声帧会变；旧版 ≥0.5 也等于关闭，升级后会真正保护；旧版 0–0.33 是越小保护越强，升级后按新语义反向。' },
    breathGuard: { title: '气声保护（轻声不被改成低音）', description: '遇到气声、轻声、只有气息没有音高的帧，模型会自己「编」出一段低频嗡鸣，听起来像被压低喉咙唱出来。开启后这些帧换回原干声，正常演唱段不动。实测整曲约 4.5% 帧、正常段 0%。保存后下一次转换即生效，无需重启引擎；RVC_BREATH_GUARD=0 仅作为请求没带时的兜底。' },
    highGuard: { title: '高音幻觉保护（凭空多出的高音）', description: '干声里本来没有高音内容时，模型偶尔会自己「唱」出一个高八度的音（1300–1600 Hz 的窄带噪声），听起来像突然尖叫或整句移调。开启后，凡是输出音高比干声（按当前变调折算）高出 5 个半音以上、且本身超过 800 Hz 的帧，换回原干声；正常高音不动。保存后下一次转换即生效，无需重启引擎；RVC_HIGH_GUARD=0 仅作为请求没带时的兜底。' },
    highRescue: { title: '高音补救（整段掉八度时）', description: '模型在超出自己音域的乐句上会整段掉八度或者跑到别的音上。开启后，每次转换完先检查高音段（≥800 Hz）的音高是否对得上干声：错音超过 15% 就自动降 3 个半音重唱一遍，再用 ffmpeg rubberband（formant=preserved）升回去；只有确实变好才替换，否则保留原输出。代价：整轨替换，可能接近双倍耗时，气声会变重。默认关，配合拆主唱使用才划算；需要 ffmpeg 带 rubberband，RVC_HIGH_RESCUE=0 仅作为请求没带时的兜底。' },
    autoKey: { title: '自动定调（按沙哑度）', description: '用当前音色的沙哑度表，在 −12..+19 个半音里试整首移调，去掉最高、最低各 5% 的极端音后取平均沙哑度最低的调；差不到 0.01 的算一样好，选离原调最近的。与手动变调显式互斥：打开时面板禁用变调输入，并显示这次实际选定的调；关掉后完全沿用面板变调。选中后伴奏按最近方向跟着移（±6 内，差整八度仍在调上）。默认关。可以用 scripts/hoarse.mts 把本机音色测好并缓存；没有表的音色用内置大肥鱼表兜底并在结果里注明。保存后下一次翻唱即生效，无需重启引擎。' },
    splitLead: { title: '拆主唱（lead / 和声）', description: '在人声分离之后再用 BS-RoFormer karaoke 权重把 vocals 拆成主唱 lead 与和声 back：只把 lead 送进 RVC，back 不经过模型、原样回混。首次开启后第一次翻唱才下载约 195 MB 权重（anvuew/karaoke_bs_roformer，GPL-3.0，不随包分发）。默认关闭；关闭时流程与旧版完全一致，不加载模型、不增加耗时。需要 CUDA 且剩余显存 ≥ 2 GB，失败会自动回退整轨人声并提示。' },
    dereverb: { title: '去混响（房间声/回声）', description: '在拆主唱与 rescue 之后、写 stems/vocals.wav 与送进 RVC 之前，用 BS-RoFormer dereverb 权重对人声去混响；拆主唱关闭时对整条人声生效，清唱模式同样适用。首次开启后第一次翻唱才按需下载约 195 MB 权重（来自 ModelScope 镜像 pymss-project/pymss-models，不随包分发）。默认关，关闭时不下载、不加载、不计算，流程与旧版完全一致。需要 CUDA 且剩余显存 ≥ 2 GB，权重缺失/显存不足/推理异常会自动跳过去混响继续出成品，并在结果里说明原因。保存后下一次翻唱即生效，无需重启引擎。' },
    silenceGate: { title: '静音门（去掉非人声段的嘶声）', description: '按原干声的包络，把本来没人声的段（前奏、间奏、尾音）压成数字静音。RVC 会把分离残留放大 20 dB 以上，听起来就是沙沙声；关掉则原样输出。保存后下一次转换即生效，无需重启引擎。' },
    f0OctaveFix: { title: '八度修复（只升不降）', description: '人声里几个人差一个八度一起唱时，RMVPE 可能被拉到低八度。开启后按 dsh-singinglab 的四条规则（窗口内跳变、重复段 DTW 对照、短时掉八度、边界防拆断）生成只升不降的 f0 修复曲线，再交给 f0 注入使用；不会降八度。只在拆主唱开启、确实存在第二个声部时才有意义：单声部素材上它可能把本来正确的主唱误升八度。默认关。保存后下一次转换即生效，无需重启引擎；RVC_F0_OCTAVE_FIX=1 仅作为请求没带时的兜底。' },
    f0Method: { title: '音高跟踪器', description: 'rmvpe 与训练标签同源，真实人声最稳；sw2 用 SwiftF0 打底，适合纯音、器乐、口哨、弱谐波高音等素材，真实高音人声可能向上翻八度。默认 rmvpe。保存后下一次转换即生效，无需重启引擎；RVC_F0_METHOD=sw2 仅作为请求没带时的兜底。' },
    codeDir: { title: '推理代码目录', description: 'RVC 源码目录；留空用扩展包自带的 vendor/rvc（只含代码，不含权重）。' },
    assetsDir: { title: '模型资产目录', description: 'hubert_base 与 rmvpe 所在目录；留空为插件数据目录下的 assets。约 370 MB，首次使用在面板里安装，不随包分发。' },
    pythonPath: { title: '派生 venv 的 python.exe', description: '留空为插件数据目录下的 venv\\Scripts\\python.exe。派生 venv 以 gpt-sovits 运行时为 base，不复制整套运行时。' },
    runtimeDir: { title: 'gpt-sovits 运行时目录', description: '派生 venv 的 base；其 runtime 目录里的 ffmpeg 会优先复用，留空自动挑部署里最新的一个。' },
    voicesDir: { title: '音色目录', description: '放 .pth 与同名 .index；留空为插件数据目录下的 voices。' },
    httpApi: { title: '开放本机变声接口', description: '给其他插件用：POST /convert 上传音频，拿回变声后的音频。只监听 127.0.0.1。' },
    httpPort: { title: '接口端口', description: '默认 9881；与别的程序冲突时换一个。' },
    httpToken: { title: '接口令牌', description: '留空不校验（只监听本机回环地址）。填了以后请求要带 Authorization: Bearer 或 ?token=。' },
  },
  en: {
    title: 'RVC Voice Changer',
    groupConvert: { title: 'Conversion', description: 'Inference tier, default voice and silence gate. Auto key, lead splitting, dereverb, output protection (breath guard / high-note hallucination guard) and high-note repair (octave fix / high-note rescue) are set per request under Advanced parameters on the cover page; the config values are only the fallback when a request does not carry them. The pitch tracker is under Advanced options. Pitch, index rate and protect are set per upload in the Voice change panel; when left alone, the panel initial values, the HTTP API and pet song requests share one set of defaults — the config values first, then the parameters of the last successful run (factory values 0 / 0.3 / 0.33).' },
    groupProtect: { title: 'Output protection', description: 'Both guards only replace abnormal frames with the dry vocal; normal singing is untouched. On by default. They are combined into one union mask: breath and high-note hallucination are evaluated separately, then replaced with the dry vocal together.' },
    groupPitchFix: { title: 'High-note repair', description: 'Octave fix and high-note rescue are off by default and only pay off when lead splitting is on and a second voice really exists. The high-note hallucination guard is not here; it lives under Output protection.' },
    groupAdvanced: { title: 'Advanced options', description: 'Pitch tracker. These settings apply to each conversion/cover immediately and need no engine restart.' },
    groupDefaults: { title: 'Singing defaults', description: 'Starting values for pet song requests, panel covers and the two checkboxes; they only apply when nothing is specified and can still be changed per run.' },
    groupService: { title: 'Runtime and API', description: 'Inference code, derived venv, voices folder, and the loopback HTTP endpoint for other plugins.' },
    autoStart: { title: 'Warm up on launch', description: 'When on, the RVC engine is warmed up when Coopanion launches (about 0.7 GB VRAM / 2.5 GB RAM). When off, it is not warmed up, but pet song requests, panel generations and 9881 requests still start it on demand. A manual Stop engine is never overridden.' },
    idleMinutes: { title: 'Idle shutdown (minutes)', description: 'Stop the engine process and free VRAM/RAM after this many idle minutes; decimals work (0.5 = 30 seconds) and the timer is accurate to the second. 0 keeps it running (default, same as before). Only the engine is recycled — the 9881 API keeps listening and the next request starts it again; an engine started by the pet is recycled the same way. A manual Stop engine is never restarted, including by the pet.' },
    keepStems: { title: 'Keep stems for refinement', description: 'After a cover, keep the separated vocals, instrumental and converted vocal under sessions in the plugin data folder, so the panel can remix without separating or converting again. About 250 MB per 4-minute song; 7 days / 8 GB auto-cleanup by default, and only sessions is touched. Off restores the old behavior (nothing kept).' },
    singKind: { title: 'Default pet singing type', description: 'Used by rvc_sing when the person does not explicitly ask for clean vocals or a cover; also decides whether Bilibili auto generation keeps the backing track.' },
    libraryOnly: { title: 'Pet songs: library only', description: 'On means the pet only plays songs already saved in the cover library. If a song is missing, it says so instead of searching Bilibili and making a new cover. The Bilibili search in the panel is not affected.' },
    panelKind: { title: 'Default panel cover type', description: 'Starting value for the BGM selector and Bilibili one-click generation; still switchable per run in the panel.' },
    outputFormat: { title: 'Default output format', description: 'Default output for panel covers, clean vocals, mastering and pet auto generation. WAV is lossless but large; MP3 is small and easy to share. Still switchable per run in the panel.' },
    clipMode: { title: 'Anti-clipping mode', description: 'What to do when the mix peak goes above 0.99. Peak limiting (default) only lowers the peak for a few milliseconds, leaving the rest untouched: vocal gain applies as set and the instrumental is no longer pulled down as a whole. Whole-track scaling is the old behavior: the entire mix is scaled down together, so the instrumental shrinks too. Still switchable per run in the panel mix area.' },
    saveToLibrary: { title: 'Save finished covers to the library by default', description: 'Starting state of the "save to cover library" checkbox and whether pet auto generation is saved. When off, the pet still plays the generated result, it just is not added to the library.' },
    keepSource: { title: 'Keep the source audio by default', description: 'Starting state of the "keep source copy" checkbox; keeping it lets you rerun a cover in place from Recent covers without picking the file again.' },
    mouthAnimation: { title: 'Move the mouth while singing', description: 'On tells the model to start a short hum (for example "♪～") through a pet_say bubble when a song begins, so the pet mouth moves; after the song ends or switches, the bubble ends and the mouth closes. Off stops the extra pet_say call used only for mouth movement. The desktop pet mouth follows bubbles only, so this is plugin-side motion, not per-word audio lip sync.' },
    volume: { title: 'Playback volume', description: 'Volume for pet singing and auto-play, 0-100, default 100. Changes apply to the current song immediately by restarting it at the same position (about 0.2-0.5 s); later songs use the new volume. The Service page has the same control.' },
    kindClean: 'Clean vocals (no backing track)',
    kindCover: 'Cover (with backing track)',
    sessionDays: { title: 'Session retention (days)', description: 'Cover sessions older than this are cleaned up; 0 disables the age rule (the size cap still applies).' },
    sessionMaxGb: { title: 'Session size cap (GB)', description: 'When sessions exceed this size, the least recently used ones are removed first; 0 means no cap. Only sessions is touched, never out.' },
    libraryMaxGb: { title: 'Cover library size cap (GB)', description: 'When the cover library exceeds this size, the panel only shows an "over capacity" hint and still saves. Nothing is rejected or deleted; 0 means no cap.' },
    tier: { title: 'Inference tier', description: 'Auto uses the GPU tier when an NVIDIA GPU is detected, otherwise CPU. The GPU tier builds the derived venv on the CUDA runtime and is much faster (about 0.6–0.8 GB VRAM); the CPU tier uses about 1–2 GB RAM. After changing this, click Restart engine — switching tiers rebuilds the venv automatically.' },
    tierAuto: 'Auto',
    tierCuda: 'GPU (NVIDIA)',
    tierCpu: 'CPU',
    voice: { title: 'Default voice', description: 'Pick a .pth from the voices folder; "Auto (first)" or empty uses the first one. Reopen settings after importing a voice to see it. A matching .index is picked up automatically.' },
    pitch: { title: 'Pitch (semitones)', description: '0 keeps the original key; a male voice to female is usually around +12.' },
    indexRate: { title: 'Index rate', description: '0..1; higher sticks closer to the voice but may leak the source accent. Ignored when the voice has no .index.' },
    protect: { title: 'Protect voiceless consonants', description: 'Protection strength 0-100%. Higher keeps more of the original voiceless consonants: unvoiced frames (sibilants, breaths, whispers) stay closer to the dry vocal. 100% uses the original features entirely for those frames and sounds close to no conversion; 0% means no protection. Default 33%. Migration: on older versions 0.33 never actually took effect because f0 was interpolated before the protect blend; this version now protects for real, so the default output changes on voiceless/breath frames. Old values at 0.5 or above were also effectively off and will now protect; old values below 0.33 meant stronger protection (smaller = stronger) and are reversed under the new scale.' },
    breathGuard: { title: 'Breath guard (whispers stay whispers)', description: 'On breathy or whispered frames with no clear pitch the model invents a low buzz, which sounds like being sung down an octave. With this on, those frames are replaced by the original dry vocal; normal singing is untouched (about 4.5% of frames in a full song, 0% in sung parts). Applies to the next conversion immediately, with no engine restart; RVC_BREATH_GUARD=0 is only the fallback when the request does not carry it.' },
    highGuard: { title: 'High-note hallucination guard', description: 'When the dry vocal has no high content, the model sometimes sings an octave above it (a narrow 1300-1600 Hz noise band), which sounds like a sudden squeal or a shifted phrase. With this on, frames whose output pitch is more than 5 semitones above the dry pitch (after the current pitch shift) and above 800 Hz are replaced by the original dry vocal; real high notes are untouched. Applies to the next conversion immediately, with no engine restart; RVC_HIGH_GUARD=0 is only the fallback when the request does not carry it.' },
    highRescue: { title: 'High-note rescue (whole-pass octave drop)', description: 'On phrases above its range the model sometimes drops a whole octave or lands on another note. When this is on, every conversion is checked against the dry vocal: if more than 15% of the high frames (>=800 Hz) have the wrong pitch, the take is re-sung 3 semitones lower and shifted back up with ffmpeg rubberband (formant=preserved). The replacement is kept only if it is measurably better. Cost: it replaces the whole track, can take close to twice as long, and the voice becomes breathier. Off by default; it is mainly worth it together with lead splitting. Needs an ffmpeg build with rubberband; RVC_HIGH_RESCUE=0 is only the fallback when the request does not carry it.' },
    autoKey: { title: 'Auto key (by hoarseness)', description: 'Uses the current voice\'s hoarseness table to try every whole-song shift from -12 to +19 semitones, drops the top and bottom 5% of notes, and picks the key with the lowest average hoarseness; scores within 0.01 count as tied, and the closest key to the original wins. It is explicitly mutually exclusive with manual pitch: when on, the panel disables the pitch input and shows the key actually chosen; when off, the panel pitch is used unchanged. The backing track then moves by the nearest direction (+/-6 semitones, octave-equivalent). Off by default. Use scripts/hoarse.mts to measure and cache the local voices; voices without a table use the built-in DaFeiyu table with a note in the result. Applies to the next cover immediately, with no engine restart.' },
    splitLead: { title: 'Split lead / backing vocals', description: 'After vocal separation, a BS-RoFormer karaoke model splits vocals into lead and back: only lead goes through RVC, while back is mixed back untouched. About 195 MB of weights (anvuew/karaoke_bs_roformer, GPL-3.0, not shipped with the package) are downloaded on the first cover after enabling. Off by default; when off the pipeline is identical to the old version, with no model load and no extra time. Needs CUDA with at least 2 GB free; on failure it falls back to the whole vocal track with a note.' },
    dereverb: { title: 'Dereverb (room / echo)', description: 'After lead splitting and rescue, before stems/vocals.wav is written and the lead enters RVC, remove reverb with a BS-RoFormer dereverb model; when lead splitting is off it applies to the whole vocal, and clean-vocal mode works the same. The first cover after enabling downloads about 195 MB from the ModelScope mirror pymss-project/pymss-models (not shipped). Off by default: nothing is downloaded, loaded or computed and the flow is identical to the old version. Needs CUDA with at least 2 GB free VRAM; a missing weight, low VRAM or inference failure skips dereverb and still produces the cover, with the reason in the result. Applies to the next cover immediately, with no engine restart.' },
    silenceGate: { title: 'Silence gate (remove hiss from non-vocal parts)', description: 'Uses the source envelope to zero out stretches where nobody is singing (intro, interludes, tails). RVC lifts separation residue by 20+ dB, which is heard as hiss; turn it off to keep the raw output. Applies to the next conversion immediately, with no engine restart.' },
    f0OctaveFix: { title: 'Octave fix (raise only)', description: 'When several voices an octave apart sing together, RMVPE can be pulled an octave low. With this on, the four rules from dsh-singinglab (in-window jumps, repeated-pass DTW comparison, short octave drops, boundary break guard) build a raise-only f0 plan and feed it to f0 injection; it never lowers an octave. It only makes sense when lead splitting is on and a second voice really exists: on single-voice material it can wrongly push the real lead up an octave. Off by default. Applies to the next conversion immediately, with no engine restart; RVC_F0_OCTAVE_FIX=1 is only the fallback when the request does not carry it.' },
    f0Method: { title: 'Pitch tracker', description: 'rmvpe matches the training labels and is the steadiest on real singing; sw2 (SwiftF0 base) suits pure tones, instruments, whistles and weak-harmonic high notes, but may jump an octave up on real high vocals. Default rmvpe. Applies to the next conversion immediately, with no engine restart; RVC_F0_METHOD=sw2 is only the fallback when the request does not carry it.' },
    codeDir: { title: 'Inference code folder', description: 'RVC source folder; empty uses the bundled vendor/rvc (code only, no weights).' },
    assetsDir: { title: 'Model assets folder', description: 'Where hubert_base and rmvpe live; empty uses assets under the plugin data folder. About 370 MB, installed from the panel on first use; not shipped in the package.' },
    pythonPath: { title: 'Derived venv python.exe', description: 'Empty uses venv\\Scripts\\python.exe under the plugin data folder. The venv is based on the gpt-sovits runtime instead of copying it.' },
    runtimeDir: { title: 'gpt-sovits runtime folder', description: 'Base of the derived venv; an ffmpeg found in its runtime folder is reused first. Empty picks the newest one in the deployment.' },
    voicesDir: { title: 'Voices folder', description: 'Holds .pth files and matching .index files; empty uses voices under the plugin data folder.' },
    httpApi: { title: 'Serve the local conversion API', description: 'For other plugins: POST /convert with audio and get converted audio back. Loopback only.' },
    httpPort: { title: 'API port', description: 'Defaults to 9881; change it if something else uses that port.' },
    httpToken: { title: 'API token', description: 'Empty means no check (loopback only). When set, callers must send Authorization: Bearer or ?token=.' },
  },
};

export function configGroups(language: Language): ConfigGroup[] {
  const t = pick(language, TEXT);
  const owner = `world:${RVC_ID}`;
  return [
    {
      id: owner,
      owner,
      schema: {
        type: 'object',
        title: t.groupConvert.title,
        description: t.groupConvert.description,
        properties: {
          [`${K}.tier`]: { type: 'string', title: t.tier.title, description: t.tier.description, 'x-options': TIER_OPTIONS, 'x-hot': true },
          [`${K}.voice`]: { type: 'string', title: t.voice.title, description: t.voice.description, 'x-options': VOICE_OPTIONS, 'x-hot': true },
          [`${K}.silenceGate`]: { type: 'boolean', title: t.silenceGate.title, description: t.silenceGate.description, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:advanced`,
      owner,
      schema: {
        type: 'object',
        title: t.groupAdvanced.title,
        description: t.groupAdvanced.description,
        properties: {
          [`${K}.f0Method`]: { type: 'string', title: t.f0Method.title, description: t.f0Method.description, 'x-options': F0_OPTIONS, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:defaults`,
      owner,
      schema: {
        type: 'object',
        title: t.groupDefaults.title,
        description: t.groupDefaults.description,
        properties: {
          [`${K}.singKind`]: { type: 'string', title: t.singKind.title, description: t.singKind.description, 'x-options': KIND_OPTIONS, 'x-hot': true },
          [`${K}.libraryOnly`]: { type: 'boolean', title: t.libraryOnly.title, description: t.libraryOnly.description, 'x-hot': true },
          [`${K}.panelKind`]: { type: 'string', title: t.panelKind.title, description: t.panelKind.description, 'x-options': KIND_OPTIONS, 'x-hot': true },
          [`${K}.outputFormat`]: { type: 'string', title: t.outputFormat.title, description: t.outputFormat.description, 'x-options': FORMAT_OPTIONS, 'x-hot': true },
          [`${K}.clipMode`]: { type: 'string', title: t.clipMode.title, description: t.clipMode.description, 'x-options': CLIP_OPTIONS, 'x-hot': true },
          [`${K}.saveToLibrary`]: { type: 'boolean', title: t.saveToLibrary.title, description: t.saveToLibrary.description, 'x-hot': true },
          [`${K}.keepSource`]: { type: 'boolean', title: t.keepSource.title, description: t.keepSource.description, 'x-hot': true },
          [`${K}.mouthAnimation`]: { type: 'boolean', title: t.mouthAnimation.title, description: t.mouthAnimation.description, 'x-hot': true },
          [`${K}.volume`]: { type: 'number', title: t.volume.title, description: t.volume.description, minimum: VOLUME_MIN, maximum: VOLUME_MAX, multipleOf: 1, 'x-hot': true },
        },
      },
    },
    {
      id: `${owner}:service`,
      owner,
      schema: {
        type: 'object',
        title: t.groupService.title,
        description: t.groupService.description,
        properties: {
          [`${K}.autoStart`]: { type: 'boolean', title: t.autoStart.title, description: t.autoStart.description, 'x-hot': true },
          [`${K}.idleMinutes`]: { type: 'number', title: t.idleMinutes.title, description: t.idleMinutes.description, minimum: 0, maximum: 1440, 'x-hot': true },
          [`${K}.keepStems`]: { type: 'boolean', title: t.keepStems.title, description: t.keepStems.description, 'x-hot': true },
          [`${K}.sessionDays`]: { type: 'number', title: t.sessionDays.title, description: t.sessionDays.description, minimum: 0, maximum: 365, multipleOf: 1, 'x-hot': true },
          [`${K}.sessionMaxGb`]: { type: 'number', title: t.sessionMaxGb.title, description: t.sessionMaxGb.description, minimum: 0, maximum: 1000, multipleOf: 1, 'x-hot': true },
          [`${K}.libraryMaxGb`]: { type: 'number', title: t.libraryMaxGb.title, description: t.libraryMaxGb.description, minimum: 0, maximum: 1000, multipleOf: 1, 'x-hot': true },
          [`${K}.codeDir`]: { type: 'string', title: t.codeDir.title, description: t.codeDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.assetsDir`]: { type: 'string', title: t.assetsDir.title, description: t.assetsDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.pythonPath`]: { type: 'string', title: t.pythonPath.title, description: t.pythonPath.description, 'x-path': { kind: 'file', extensions: ['.exe'] }, 'x-hot': true },
          [`${K}.runtimeDir`]: { type: 'string', title: t.runtimeDir.title, description: t.runtimeDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.voicesDir`]: { type: 'string', title: t.voicesDir.title, description: t.voicesDir.description, 'x-path': { kind: 'directory' }, 'x-hot': true },
          [`${K}.httpApi`]: { type: 'boolean', title: t.httpApi.title, description: t.httpApi.description, 'x-hot': true },
          [`${K}.httpPort`]: { type: 'number', title: t.httpPort.title, description: t.httpPort.description, minimum: 1, maximum: 65535, multipleOf: 1, 'x-hot': true },
          [`${K}.httpToken`]: { type: 'string', title: t.httpToken.title, description: t.httpToken.description, 'x-hot': true },
        },
      },
    },
  ];
}

export function worldLabel(language: Language): string {
  return pick(language, TEXT).title;
}

/** 推理档下拉的选项；与 gpt-sovits 的「自动 / 显卡 / CPU」同一个口径。 */
export function tierOptions(language: Language): Array<{ value: RvcTier; label: string }> {
  const t = pick(language, TEXT);
  return [
    { value: 'auto', label: t.tierAuto },
    { value: 'cuda', label: t.tierCuda },
    { value: 'cpu', label: t.tierCpu },
  ];
}

/** 清唱 / 翻唱下拉的选项。 */
export function kindOptions(language: Language): Array<{ value: RvcKind; label: string }> {
  const t = pick(language, TEXT);
  return [
    { value: 'clean', label: t.kindClean },
    { value: 'cover', label: t.kindCover },
  ];
}

/** 防削波方式下拉的选项。 */
export function clipOptions(language: Language): Array<{ value: RvcClipMode; label: string }> {
  return language === 'zh'
    ? [{ value: 'limit', label: '峰值限幅（默认，只压超限瞬态峰）' }, { value: 'scale', label: '整体缩放（整首等比调低）' }]
    : [{ value: 'limit', label: 'Peak limiting (default, only clamps overs)' }, { value: 'scale', label: 'Whole-track scaling (old behavior)' }];
}

/** 请求里的防削波方式；没带或非法时回落到给定默认值。 */
export function resolveClipMode(value: unknown, fallback: RvcClipMode = 'limit'): RvcClipMode {
  return value === 'limit' || value === 'scale' ? value : fallback;
}

/** 输出格式下拉的选项。 */
export function formatOptions(language: Language): Array<{ value: RvcFormat; label: string }> {
  return language === 'zh'
    ? [{ value: 'wav', label: 'WAV（无损，文件大）' }, { value: 'mp3', label: 'MP3（体积小，方便分享）' }]
    : [{ value: 'wav', label: 'WAV (lossless, large)' }, { value: 'mp3', label: 'MP3 (small, easy to share)' }];
}

/** 音高跟踪器下拉的选项。 */
export function f0Options(language: Language): Array<{ value: RvcF0Method; label: string }> {
  return language === 'zh'
    ? [{ value: 'rmvpe', label: 'RMVPE（默认，与训练标签同源）' }, { value: 'sw2', label: 'sw2（SwiftF0 + pm 守卫，高音更稳）' }]
    : [{ value: 'rmvpe', label: 'RMVPE (default, same as training labels)' }, { value: 'sw2', label: 'sw2 (SwiftF0 + pm guard, steadier on high notes)' }];
}
