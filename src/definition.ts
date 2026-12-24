/** WorldDefinition：装配层按 `cortico.kind === 'world'` 认这个包。 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimesRoot } from 'cortico/paths.ts';
import type { Language } from 'cortico/core/language.ts';
import { describeTools, type WorldDefinition, type WorldDescribe } from 'cortico/world.ts';
import {
  CLIP_OPTIONS, F0_OPTIONS, FORMAT_OPTIONS, KIND_OPTIONS, RVC_DEFAULTS, RVC_ID, TIER_OPTIONS, VOICE_OPTIONS,
  clipOptions, f0Options, formatOptions, kindOptions, tierOptions, type RvcConfigSection,
} from './config.ts';
import { RvcWorld } from './world.ts';
import { RVC_TOOL_DECLS } from './tools.ts';
import { listVoices } from './voices.ts';

/** 工具 `rvc_sing` 从翻唱库点歌；事件仍不发。 */
const DESCRIBE: WorldDescribe = {
  tools: describeTools(RVC_TOOL_DECLS, {
    rvc_sing: {
      zh: '从翻唱库按歌名或随机点一首，本机外放；精确命中直接播，只有相近版本时先问；默认唱法读配置，明确要另一种时再传 kind。forQq=true 时回执或后台完成后的 rvc.playback 事件会附带 QQ 语音条 WAV 附件。网上搜歌时单 P 超长视频直接跳过并报条数；多 P 合集先返回分 P 列表，带 p 或 cid 再调一次只下载选中的那一 P。带硬性拦截（partial / 伴奏教程片段 / 标题党 / 不到一分钟 / 缺歌手或版本 / 超长）的候选不自动开做：先用大白话把原因告诉用户并询问，用户明确确认后带 confirm=true 即可直接翻唱（不要求先试听）。用户想先听一下时传 preview=true：只下载 B 站原声直接播放，不分离不变声不入库，也不需要引擎，任何候选（含被硬性拦截的）都能试听。',
      en: 'Plays a saved song from the local cover library through the speakers — by name or random; exact titles play directly, close versions are confirmed first; the default singing type comes from settings. With forQq=true, the result or the later rvc.playback event carries QQ voice-message WAV attachments. When searching online, overlong single videos are skipped and counted, while a multi-part collection returns its part list first; call again with p or cid to download just the chosen part. Results with a hard blocking warning (partial, tutorial/accompaniment/clip, clickbait, under a minute, missing artist/version, overlong) are never auto-started: explain the reason to the person in plain words and ask; if they explicitly confirm, call again with confirm=true to cover it anyway (no preview needed). With preview=true (when the person is unsure and wants to hear it first), it downloads the Bilibili original and plays it directly without separating, converting or saving, needs no engine, and accepts any candidate including blocked ones.',
    },
    rvc_find: {
      zh: '按关键词在翻唱库里找歌，空关键词列出全部；找到后把准确标题交给 rvc_sing。',
      en: 'Search the saved cover library by keywords; an empty query lists everything. Pass an exact title to rvc_sing.',
    },
    rvc_stop: {
      zh: '停止当前播放，并取消还在后台准备的翻唱。',
      en: 'Stop current playback and cancel a cover still being prepared.',
    },
    rvc_start: {
      zh: '启动本机 RVC 引擎并等到就绪；冷启动可能要几十秒。',
      en: 'Start the local RVC engine and wait until ready; a cold start can take tens of seconds.',
    },
    rvc_convert: {
      zh: '把一段现成录音换成桌宠音色；mode=voice 保留说话内容（默认），mode=cover 对本地歌曲做完整翻唱，分离后自动检测伴奏，无伴奏时只输出人声；kind 只在 cover 模式生效（清唱 / 带伴奏）。file 可给文件或目录，目录会列出最近的音频；返回保存路径、大概用时与实际走的路径，回复像人话。成功结果同时附带 QQ 语音条 WAV 附件（每段 ≤16 MiB，过大自动降采样 / 分段）；发 QQ 语音时把附件句柄交给 qq_send 的 voiceFile。',
      en: 'Converts one existing recording into the pet voice; mode=voice (default) keeps the speech, while mode=cover makes a full cover of a local song, detects the backing track after separation and skips mixing when there is none; kind only applies to cover mode (clean or with backing track). file may be a file or a folder that is listed; returns the saved path, roughly how long it took and the path actually taken, in plain language. Successful results also carry QQ voice-message WAV attachments (at most 16 MiB each; downsampled or split when too large); pass their handles to qq_send voiceFile for a QQ voice message.',
    },
    rvc_volume: {
      zh: '调整或读取播放音量 0–100；正在播放的歌会立即按新音量在原位置重开。',
      en: 'Set or read playback volume 0-100; a playing song restarts at the same position with the new volume.',
    },
    rvc_status: {
      zh: '查看是在播放、在后台准备、空闲，还是最近一次自动生成失败在哪一步、可能原因与下一步。',
      en: 'Report whether a song is playing, a cover is being prepared, the singer is idle, or why the last automatic cover failed and what to do next.',
    },
  }),
  events: [{
    type: 'rvc.playback',
    description: {
      zh: '播放状态变化：后台翻唱开始播放、自然播完、被停止，或自动生成 / 播放失败（含失败阶段与下一步）。点歌带 forQq=true 时，后台翻唱开始播放的事件附带 QQ 语音条 WAV 附件。',
      en: 'Playback status changes: a background cover starts playing, a song finishes, playback is stopped, or automatic generation/playback fails (with the failed stage and next step). When rvc_sing was called with forQq=true, the playback-start event carries QQ voice-message WAV attachments.',
    },
    trigger: 'debounce',
    tags: ['snapshot'],
  }],
};

/**
 * 扩展自己的包目录：宿主的 `ctx.packageDir` 指向加载它的 bot 包（Coopanion 里是
 * `resources/app/build/cortico/bots/<bot>`），不是这个扩展的安装目录，拿它拼 `vendor/rvc` 会指到不存在的路径。
 * 与 gpt-sovits 一样用 `import.meta.url`：这个文件就在 `<包根>/src/definition.ts`。
 */
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** 最近一次 create 的配置与数据目录：配置下拉的选项由框架在打开设置时现问。 */
let live: { cfg: RvcConfigSection; dataDir: string } | null = null;

function voiceOptions(language: Language): Array<{ value: string; label: string }> {
  const auto = language === 'zh' ? '自动（第一个）' : 'Auto (first)';
  let voices: Array<{ name: string; bin: number | null }> = [];
  if (live) {
    const dir = live.cfg.voicesDir.trim() || join(live.dataDir, 'voices');
    voices = listVoices(dir).map((voice) => ({ name: voice.name, bin: voice.bin }));
  }
  return [
    { value: '', label: auto },
    ...voices.map((v) => ({ value: v.name, label: v.bin ? `${v.name}（${v.bin} bin）` : v.name })),
  ];
}

export const RVC: WorldDefinition<RvcConfigSection> = {
  id: RVC_ID,
  label: 'rvc变声与翻唱',
  defaults: () => structuredClone(RVC_DEFAULTS),
  configOptions(kind, language) {
    if (kind === TIER_OPTIONS) return tierOptions(language);
    if (kind === KIND_OPTIONS) return kindOptions(language);
    if (kind === FORMAT_OPTIONS) return formatOptions(language);
    if (kind === CLIP_OPTIONS) return clipOptions(language);
    if (kind === VOICE_OPTIONS) return voiceOptions(language);
    if (kind === F0_OPTIONS) return f0Options(language);
    return [];
  },
  // ctx.cfg 是 `worlds.rvc` 的活引用：http 开关、参数改了现读即生效
  create: (ctx) => {
    const dataDir = join(ctx.dataDir, 'rvc');
    live = { cfg: ctx.cfg, dataDir };
    return new RvcWorld({
      cfg: ctx.cfg,
      dataDir,
      packageDir: PACKAGE_DIR,
      runtimesRoot,
    });
  },
  describe: DESCRIBE,
};
