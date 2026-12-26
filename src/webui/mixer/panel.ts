/**
 * 调音台面板（步骤 3：音高编辑 ops 模型 + 交互 + 自动保存）。
 * 由翻唱面板在宿主路由带 `?mixer=<会话编号>` 时挂载，不是独立的宿主面板页签；
 * 以模态 dialog 进入浏览器 top layer 铺满视口，只通过 `ctx.invoke` 调 world 的面板方法。
 * 目标曲线 = compose(raw, plan, ops)；界面只维护 ops 补丁列表，保存时同时写
 * `out/f0-ops.json` 与合成后的 `out/f0-edit.csv`，保持结果编辑 / 重跑链路兼容。
 */
import type { WebUiPanelContext, Disposable } from 'cortico/web/shared/client-panel.ts';
import { panelText } from '../text.ts';
import { mixerPanelHash, rvcCoverHash } from './route.ts';
import type { MixerData, MixerLayerId, MixerSpecPayload } from './types.ts';
import {
  KEY_W, MIDI_HI, MIDI_LO, backingShiftSemis, clampViewport, clockTime, decodeSpec, fitViewport, hzOf,
  noteName, panPitch, panTime, plotBox, xToTime, yToMidi, zoomPitch, zoomTime,
  type MixerViewport, type PlotBox, type RollNote,
} from './view.ts';
import { abRange } from '../ab.ts';
import { MixerPreview, f0Fingerprint, clampPreviewAccGain, PREVIEW_ACCOMP_GAIN_DEFAULT, PREVIEW_ACCOMP_GAIN_MAX, type MixerMode } from './player.ts';
import {
  DARK_PALETTE, buildSpecCanvas, readMixerPalette, renderOverview, renderRoll,
  type MixerPalette, type Selection, type SpecView,
} from './draw.ts';
import {
  compose, createHistory, drawOpFromFrames, marksOf, normalizeOps, notesOf, opsDirty, pushOps,
  redoOps, undoOps, type EditNote, type EditOp, type OpsHistory,
} from '../../pitch-ops.ts';
import {
  createMixerResults, type MixerResultFile, type MixerResultSession, type MixerResultsController,
} from './results.ts';
import {
  MIXER_THEME_IDS, MIXER_THEME_MEMO_KEY, MIXER_THEME_STORAGE_KEY,
  normalizeMixerTheme, type MixerThemeId,
} from './themes.ts';

type Tool = 'select' | 'draw' | 'cut';
type SaveState = 'saved' | 'saving' | 'dirty' | 'failed';
/** 一次音高修改的指纹与帧区间（用于对比哪些改动还没重跑）。 */
interface AppliedSpan {
  h: string;
  a: number;
  b: number;
}
interface PendingChanges {
  ranges: Array<{ a: number; b: number }>;
  voiceChanged: boolean;
  keyChanged: boolean;
  /** 当前生效的伴奏移调与当前成品里混进去的不一致（只需重新混音，不重跑模型）。 */
  accChanged: boolean;
  opsPending: boolean;
  hasAny: boolean;
}

export function mountMixer(ctx: WebUiPanelContext, initialSessionId: string): void {
  /** 当前会话编号：左侧栏切换会话时更新，所有面板调用都跟着它走。 */
  let sessionId = initialSessionId;
  const t = panelText(ctx.language);
  const { ui } = ctx;
  /** 当前配色主题（默认深蓝，可选墨绿 / 紫夜 / 暖夜）；选择会被本地记住。 */
  function loadTheme(): MixerThemeId {
    try {
      const stored = window.localStorage.getItem(MIXER_THEME_STORAGE_KEY);
      if (stored) return normalizeMixerTheme(stored);
    } catch {
      // 本地存储不可用时继续用 memo / 默认值
    }
    return normalizeMixerTheme(ctx.memo.get(MIXER_THEME_MEMO_KEY, 'dark'));
  }
  let theme: MixerThemeId = loadTheme();
  // 用模态 dialog 进入浏览器 top layer：宿主 WebUI 的侧栏 / 页头无论 z-index 或 transform 都盖不住它，
  // 视觉上只剩 RVC 调音台占满整个视口。
  const root = ui.h('dialog', 'rvc-mixer');
  root.setAttribute('aria-label', t.mixerTitle);

  const bar = ui.h('div', 'rvc-mixer-bar');
  const title = ui.h('strong', 'rvc-mixer-title', t.mixerTitle);
  const sub = ui.h('span', 'rvc-mixer-sub', sessionId ? t.mixerSessionLabel(sessionId) : '');
  const hint = ui.h('span', 'rvc-mixer-hint');
  // 变调步进器：点 ± 调整整首变调，试听 / 音域带立即跟着变，重跑时写进成品。
  const keyBox = ui.h('div', 'rvc-mixer-key');
  keyBox.hidden = true;
  keyBox.title = t.mixerKeyHint;
  const keyDown = ui.button('－', { size: 'sm', onClick: () => nudgeKey(-1) });
  keyDown.title = t.mixerShiftDown;
  keyDown.setAttribute('aria-label', t.mixerShiftDown);
  const keyUp = ui.button('＋', { size: 'sm', onClick: () => nudgeKey(1) });
  keyUp.title = t.mixerShiftUp;
  keyUp.setAttribute('aria-label', t.mixerShiftUp);
  const keyVal = ui.h('span', 'rvc-mixer-key-val');
  const keyNum = ui.h('b');
  const keyCaption = ui.h('em', null, t.mixerKeyCaption);
  keyVal.append(keyNum, keyCaption);
  keyBox.append(keyDown, keyVal, keyUp);
  // 伴奏移调（放在变调步进器旁）：默认只显示自动匹配的数值，鼠标移上去浮出「手动移调」按钮；
  // 点击后解锁手动 ±1 半音调整（只改伴奏，不改人声），点「自动」恢复自动匹配。
  const accBox = ui.h('div', 'rvc-mixer-key rvc-mixer-acc');
  accBox.hidden = true;
  const accDown = ui.button('－', { size: 'sm', onClick: () => nudgeAcc(-1) });
  accDown.classList.add('rvc-mixer-acc-step');
  accDown.title = t.mixerAccStepDown;
  accDown.setAttribute('aria-label', t.mixerAccStepDown);
  const accUp = ui.button('＋', { size: 'sm', onClick: () => nudgeAcc(1) });
  accUp.classList.add('rvc-mixer-acc-step');
  accUp.title = t.mixerAccStepUp;
  accUp.setAttribute('aria-label', t.mixerAccStepUp);
  const accVal = ui.h('span', 'rvc-mixer-key-val');
  const accNum = ui.h('b');
  const accCaption = ui.h('em', null, t.mixerAccCaption);
  accVal.append(accNum, accCaption);
  const accAutoBtn = ui.button(t.mixerAccAuto, { size: 'sm', onClick: () => resetAccAuto() });
  accAutoBtn.classList.add('rvc-mixer-acc-auto');
  accAutoBtn.title = t.mixerAccAutoBtnTitle;
  accAutoBtn.setAttribute('aria-label', t.mixerAccAutoBtnTitle);
  const accHover = ui.button(t.mixerAccManual, { size: 'sm', onClick: () => enableAccManual() });
  accHover.classList.add('rvc-mixer-acc-hover');
  accHover.title = t.mixerAccManualBtnTitle;
  accHover.setAttribute('aria-label', t.mixerAccManualBtnTitle);
  accBox.append(accDown, accVal, accUp, accAutoBtn, accHover);
  const grow = ui.h('div', 'rvc-mixer-grow');
  // 右上角「未重唱」指示：画布上最新改动还没重跑写进当前成品时显示。
  const unsungBadge = ui.h('span', 'rvc-mixer-unsung', t.mixerUnsung);
  unsungBadge.hidden = true;
  unsungBadge.title = t.mixerUnsungTitle;
  // 「局部渲染」徽标：合成人声模式常驻，提示试听只重新合成了当前选区 / 8 秒段，不写入成品。
  const localBadge = ui.h('span', 'rvc-mixer-localbadge', t.mixerLocalBadge);
  localBadge.hidden = true;
  localBadge.title = t.mixerLocalBadgeTitle;
  // 右上角浮窗提示（重跑 / 重混 / 翻唱成功后自动淡出，失败显示原因）。
  const toastEl = ui.h('div', 'rvc-mixer-toast');
  toastEl.hidden = true;
  toastEl.setAttribute('role', 'status');
  root.append(toastEl);
  let toastTimer: Disposable | null = null;
  function showToast(message: string, bad = false): void {
    if (disposed || !message) return;
    toastEl.textContent = message;
    toastEl.classList.toggle('is-bad', bad);
    toastEl.hidden = false;
    toastEl.classList.remove('is-leaving', 'is-on');
    void toastEl.offsetWidth;
    toastEl.classList.add('is-on');
    toastTimer?.dispose();
    toastTimer = ctx.timeout(() => {
      toastEl.classList.remove('is-on');
      toastEl.classList.add('is-leaving');
      toastTimer = ctx.timeout(() => {
        toastEl.hidden = true;
        toastEl.classList.remove('is-leaving');
      }, 280);
    }, 2600);
  }
  const back = ui.button(t.mixerBack, { size: 'sm', onClick: () => leave() });
  back.classList.add('rvc-mixer-back');
  back.title = t.mixerBackTitle;
  // 配色主题选择：深蓝（默认）/ 墨绿 / 紫夜 / 暖夜，都是深色系保证频谱对比度。
  const themeSelect = document.createElement('select');
  themeSelect.className = 'rvc-mixer-select rvc-mixer-theme-select';
  themeSelect.title = t.mixerThemeTitle;
  themeSelect.setAttribute('aria-label', t.mixerThemeLabel);
  const themeLabels: Record<MixerThemeId, string> = {
    dark: t.mixerThemeDark,
    forest: t.mixerThemeForest,
    violet: t.mixerThemeViolet,
    sunset: t.mixerThemeSunset,
  };
  for (const id of MIXER_THEME_IDS) {
    const option = document.createElement('option');
    option.value = id;
    option.textContent = themeLabels[id];
    themeSelect.append(option);
  }
  themeSelect.value = theme;
  themeSelect.addEventListener('change', () => applyTheme(normalizeMixerTheme(themeSelect.value)));
  // 音色（权重）选择 + 重跑改动：放在顶栏右侧，和主操作按钮放一起
  const voiceSelect = document.createElement('select');
  voiceSelect.className = 'rvc-mixer-select';
  voiceSelect.title = t.mixerVoiceTitle;
  voiceSelect.setAttribute('aria-label', t.mixerVoiceTitle);
  voiceSelect.hidden = true;
  voiceSelect.addEventListener('change', () => { void onVoiceChange(); });
  const rerunBtn = ui.button(t.mixerRerun, { size: 'sm', onClick: () => void rerunChanges() });
  rerunBtn.classList.add('rvc-mixer-rerun');
  rerunBtn.title = t.mixerRerunTitle;
  rerunBtn.hidden = true;
  bar.append(title, sub, keyBox, accBox, hint, grow, unsungBadge, localBadge, themeSelect, voiceSelect, rerunBtn, back);

  // 左栏（会话 / 成品 / 混音 / 翻唱参数 / 输入与分离层 / 翻唱库，可折叠）+ 右侧主工作区
  const work = ui.h('div', 'rvc-mixer-work');
  const side = ui.h('aside', 'rvc-mixer-side');
  const sideHead = ui.h('div', 'rvc-mixer-side-head');
  const sideCollapseBtn = ui.button('‹', { size: 'sm', onClick: () => toggleSidebar() });
  sideCollapseBtn.classList.add('rvc-mixer-side-collapse');
  sideCollapseBtn.title = t.mixerSidebarCollapseTitle;
  sideCollapseBtn.setAttribute('aria-label', t.mixerSidebarCollapseTitle);
  sideHead.append(ui.h('span', 'rvc-mixer-side-title', t.mixerSidebarTitle), sideCollapseBtn);
  const sideBody = ui.h('div', 'rvc-mixer-side-body');
  side.append(sideHead, sideBody);
  const sideOpenBtn = ui.button('›', { size: 'sm', onClick: () => toggleSidebar() });
  sideOpenBtn.classList.add('rvc-mixer-side-open');
  sideOpenBtn.title = t.mixerSidebarExpandTitle;
  sideOpenBtn.setAttribute('aria-label', t.mixerSidebarExpandTitle);
  sideOpenBtn.hidden = true;
  const body = ui.h('div', 'rvc-mixer-body');

  // 工具栏：工具 / 六层频谱 / 播放循环 / 主题 / 缩放都收成分段式控件，右侧一行工具提示。
  const toolbar = ui.h('div', 'rvc-mixer-toolbar');
  toolbar.hidden = true;

  const toolBar = ui.h('div', 'rvc-mixer-seg rvc-mixer-toolset');
  toolBar.setAttribute('role', 'group');
  const toolButtons = new Map<Tool, HTMLButtonElement>();
  const toolDefs: Array<{ id: Tool; label: string; title: string }> = [
    { id: 'select', label: t.mixerToolSelect, title: t.mixerToolSelectTitle },
    { id: 'draw', label: t.mixerToolDraw, title: t.mixerToolDrawTitle },
    { id: 'cut', label: t.mixerToolCut, title: t.mixerToolCutTitle },
  ];
  for (const def of toolDefs) {
    const btn = ui.button(def.label, { size: 'sm', onClick: () => setTool(def.id) });
    btn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-tool-btn');
    btn.dataset.tool = def.id;
    btn.title = def.title;
    btn.setAttribute('aria-label', def.title);
    toolButtons.set(def.id, btn);
    toolBar.append(btn);
  }

  const layerBar = ui.h('div', 'rvc-mixer-seg rvc-mixer-layers');
  layerBar.setAttribute('role', 'group');
  layerBar.setAttribute('aria-label', t.mixerLayersAria);

  const playBar = ui.h('div', 'rvc-mixer-seg rvc-mixer-playbar');
  playBar.setAttribute('role', 'group');
  const playBtn = ui.button(t.mixerPlay, { size: 'sm', onClick: () => void togglePlay() });
  playBtn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-play-btn');
  playBtn.title = t.mixerPlayTitle;
  const loopBtn = ui.button(t.mixerLoop, { size: 'sm', onClick: () => toggleLoop() });
  loopBtn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-loop-btn');
  loopBtn.title = t.mixerLoopTitle;
  loopBtn.setAttribute('aria-pressed', 'false');
  playBar.append(playBtn, loopBtn);

  // 试听方式：乐器音 / 她的声音 / 听分轨 / 成品 + A/B 成品对照
  const modeBar = ui.h('div', 'rvc-mixer-seg rvc-mixer-modebar');
  modeBar.setAttribute('role', 'group');
  modeBar.setAttribute('aria-label', t.mixerModeAria);
  const modeButtons = new Map<MixerMode, HTMLButtonElement>();
  const modeDefs: Array<{ id: MixerMode; label: string; title: string }> = [
    { id: 'synth', label: t.mixerModeSynth, title: t.mixerModeSynthTitle },
    { id: 'her', label: t.mixerModeHer, title: t.mixerModeHerTitle },
    { id: 'stem', label: t.mixerModeStem(t.mixerLayerLabel('dry')), title: t.mixerModeStemTitle(t.mixerLayerLabel('dry')) },
    { id: 'mix', label: t.mixerModeMix, title: t.mixerModeMixTitle },
  ];
  for (const def of modeDefs) {
    const btn = ui.button(def.label, { size: 'sm', onClick: () => setMode(def.id) });
    btn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-mode-btn');
    btn.dataset.mode = def.id;
    btn.title = def.title;
    modeButtons.set(def.id, btn);
    modeBar.append(btn);
  }
  const abBtn = ui.button(t.mixerAb('B'), { size: 'sm', onClick: () => toggleAb() });
  abBtn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-ab-btn');
  abBtn.title = t.mixerAbTitle;
  abBtn.setAttribute('aria-label', t.mixerAbAria);
  modeBar.append(abBtn);
  // A/B 版本选择：A 默认上一版（.prev），B 默认当前成品，可换成会话里任意成品；按会话记住。
  const compareASel = document.createElement('select');
  compareASel.className = 'rvc-mixer-select rvc-mixer-compare-select';
  compareASel.title = t.mixerAbATitle;
  compareASel.setAttribute('aria-label', t.mixerAbATitle);
  compareASel.addEventListener('change', () => setCompare('a', compareASel.value));
  const compareBSel = document.createElement('select');
  compareBSel.className = 'rvc-mixer-select rvc-mixer-compare-select';
  compareBSel.title = t.mixerAbBTitle;
  compareBSel.setAttribute('aria-label', t.mixerAbBTitle);
  compareBSel.addEventListener('change', () => setCompare('b', compareBSel.value));
  const compareBar = ui.h('div', 'rvc-mixer-comparebar');
  compareBar.append(compareASel, compareBSel);
  compareBar.hidden = true;

  const tip = ui.h('span', 'rvc-mixer-tip', t.mixerHintSelect);
  const zoomOut = ui.button('－', { size: 'sm', onClick: () => zoomTimeBy(1 / 1.6) });
  zoomOut.title = t.mixerZoomOutTitle;
  zoomOut.setAttribute('aria-label', t.mixerZoomOutTitle);
  const zoomIn = ui.button('＋', { size: 'sm', onClick: () => zoomTimeBy(1.6) });
  zoomIn.title = t.mixerZoomInTitle;
  zoomIn.setAttribute('aria-label', t.mixerZoomInTitle);
  const fitBtn = ui.button(t.mixerFit, { size: 'sm', onClick: () => resetView() });
  fitBtn.title = t.mixerFitTitle;
  const tools = ui.h('div', 'rvc-mixer-tools');
  tools.append(zoomOut, zoomIn, fitBtn);
  // 结果编辑抽屉：选段重跑 / 体检 / 段落 / 成品 / 母带 / 导出 都收在这里
  const resultsBtn = ui.button(t.mixerResultsOpen, { size: 'sm', onClick: () => results?.toggle() });
  resultsBtn.classList.add('rvc-mixer-results-btn');
  resultsBtn.title = t.mixerResultsTitle;
  const helpBtn = ui.button('?', { size: 'sm', onClick: () => toggleHelp() });
  helpBtn.classList.add('rvc-mixer-help');
  helpBtn.title = t.mixerHelp;
  helpBtn.setAttribute('aria-label', t.mixerHelp);
  toolbar.append(toolBar, layerBar, playBar, modeBar, compareBar, tip, tools, resultsBtn, helpBtn);

  // 主卷帘画布（圆角卡片）+ 右下角图例 + 居中的加载 / 错误状态
  const stage = ui.h('div', 'rvc-mixer-stage');
  const canvas = document.createElement('canvas');
  canvas.className = 'rvc-mixer-canvas';
  canvas.title = t.mixerWheelHint;
  canvas.setAttribute('aria-label', t.mixerTitle);
  // 画布可聚焦：Tab 顺序里能到达，聚焦后键盘快捷键（空格 / 方向键 / Ctrl+C/V 等）直接作用在画布上。
  canvas.tabIndex = 0;
  const legend = ui.h('div', 'rvc-mixer-legend');
  legend.hidden = true;
  legend.setAttribute('aria-hidden', 'true');
  const legendItems: Array<[string, string]> = [
    ['w', t.mixerLegendTarget],
    ['o', t.mixerLegendRaw],
    ['b', t.mixerLegendRange],
    ['r', t.mixerLegendOut],
    ['u', t.mixerLegendPending],
  ];
  let bandLegendItem: HTMLElement | null = null;
  let bandLegendText: HTMLElement | null = null;
  for (const [markClass, text] of legendItems) {
    const item = ui.h('span', 'rvc-mixer-legend-item');
    const label = ui.h('span', null, text);
    item.append(ui.h('i', markClass), label);
    if (markClass === 'b') {
      bandLegendItem = item;
      bandLegendText = label;
    }
    legend.append(item);
  }
  const state = ui.h('div', 'rvc-mixer-state');
  stage.append(canvas, legend, state);

  // 整首缩略图（40px 圆角卡片）
  const overview = document.createElement('canvas');
  overview.className = 'rvc-mixer-overview';
  overview.title = t.mixerWheelHint;
  overview.setAttribute('aria-label', t.mixerOverviewAria);

  // 操作条：选区读数 + 音高编辑动作 + 对准 / 拉直滑杆 + 保存状态
  const acts = ui.h('div', 'rvc-mixer-acts');
  acts.hidden = true;
  const selInfo = ui.h('span', 'rvc-mixer-selinfo', t.mixerSelectionNone);
  const actionsRow = ui.h('div', 'rvc-mixer-actions');
  const octaveUp = ui.button(t.mixerOctaveUp, { size: 'sm', onClick: () => shiftSelection(12) });
  octaveUp.title = t.mixerOctaveUpTitle;
  const octaveDown = ui.button(t.mixerOctaveDown, { size: 'sm', onClick: () => shiftSelection(-12) });
  octaveDown.title = t.mixerOctaveDownTitle;
  const semitoneUp = ui.button(t.mixerSemitoneUp, { size: 'sm', onClick: () => shiftSelection(1) });
  semitoneUp.title = t.mixerSemitoneUpTitle;
  const semitoneDown = ui.button(t.mixerSemitoneDown, { size: 'sm', onClick: () => shiftSelection(-1) });
  semitoneDown.title = t.mixerSemitoneDownTitle;
  const tuneOpenBtn = ui.button(t.mixerTuneOpen, { size: 'sm', onClick: () => openTune() });
  tuneOpenBtn.title = t.mixerTuneOpenTitle;
  const joinBtn = ui.button(t.mixerJoin, { size: 'sm', onClick: () => joinSelection() });
  joinBtn.title = t.mixerJoinTitle;
  const resetAutoBtn = ui.button(t.mixerResetAuto, { size: 'sm', onClick: () => resetSelection() });
  resetAutoBtn.title = t.mixerResetAutoTitle;
  const useRawBtn = ui.button(t.mixerUseRaw, { size: 'sm', onClick: () => useRawSelection() });
  useRawBtn.title = t.mixerUseRawTitle;
  const actionGap = ui.h('span', 'rvc-mixer-action-gap');
  const undoBtn = ui.button('↶', { size: 'sm', onClick: () => undo() });
  undoBtn.title = t.mixerUndoTitle;
  undoBtn.setAttribute('aria-label', t.mixerUndo);
  const redoBtn = ui.button('↷', { size: 'sm', onClick: () => redo() });
  redoBtn.title = t.mixerRedoTitle;
  redoBtn.setAttribute('aria-label', t.mixerRedo);
  actionsRow.append(
    octaveUp, octaveDown, semitoneUp, semitoneDown, tuneOpenBtn, joinBtn, resetAutoBtn, useRawBtn,
    actionGap, undoBtn, redoBtn,
  );

  const tuneRow = ui.h('div', 'rvc-mixer-tune');
  tuneRow.hidden = true;
  const tuneCenterLabel = ui.h('label', 'rvc-mixer-tune-field');
  tuneCenterLabel.title = t.mixerTuneCenterTitle;
  const tuneCenterText = ui.h('span', null, t.mixerTuneCenter);
  const tuneCenterInput = document.createElement('input');
  tuneCenterInput.type = 'range';
  tuneCenterInput.min = '0';
  tuneCenterInput.max = '100';
  tuneCenterInput.step = '1';
  tuneCenterInput.value = '100';
  tuneCenterInput.className = 'rvc-mixer-range';
  const tuneCenterVal = ui.h('b', null, '100%');
  tuneCenterLabel.append(tuneCenterText, tuneCenterInput, tuneCenterVal);
  const tuneFlattenLabel = ui.h('label', 'rvc-mixer-tune-field');
  tuneFlattenLabel.title = t.mixerTuneFlattenTitle;
  const tuneFlattenText = ui.h('span', null, t.mixerTuneFlatten);
  const tuneFlattenInput = document.createElement('input');
  tuneFlattenInput.type = 'range';
  tuneFlattenInput.min = '0';
  tuneFlattenInput.max = '100';
  tuneFlattenInput.step = '1';
  tuneFlattenInput.value = '0';
  tuneFlattenInput.className = 'rvc-mixer-range';
  const tuneFlattenVal = ui.h('b', null, '0%');
  tuneFlattenLabel.append(tuneFlattenText, tuneFlattenInput, tuneFlattenVal);
  const tuneApplyBtn = ui.button(t.mixerTuneApply, { size: 'sm', onClick: () => applyTune() });
  tuneApplyBtn.classList.add('is-primary');
  tuneApplyBtn.title = t.mixerTuneApplyTitle;
  const tuneCancelBtn = ui.button(t.mixerTuneCancel, { size: 'sm', onClick: () => cancelTune() });
  tuneCancelBtn.title = t.mixerTuneCancelTitle;
  tuneRow.append(tuneCenterLabel, tuneFlattenLabel, tuneApplyBtn, tuneCancelBtn);

  const saveEl = ui.h('span', 'rvc-mixer-savestate');
  acts.append(selInfo, actionsRow, tuneRow, saveEl);

  // 底部状态条与鼠标读数
  const foot = ui.h('div', 'rvc-mixer-foot');
  const status = ui.h('span', 'rvc-mixer-status');
  const retryBtn = ui.button(t.mixerSaveRetry, { size: 'sm', onClick: () => retrySave() });
  retryBtn.classList.add('rvc-mixer-retry');
  retryBtn.title = t.mixerSaveRetryTitle;
  retryBtn.hidden = true;
  const cursorEl = ui.h('span', 'rvc-mixer-cursor');
  foot.append(status, retryBtn, cursorEl);

  // 快捷键帮助弹层
  const helpOverlay = ui.h('div', 'rvc-mixer-help-overlay');
  helpOverlay.hidden = true;
  const helpCard = ui.h('div', 'rvc-mixer-help-card');
  const helpTitle = ui.h('h3', null, t.mixerHelpTitle);
  const helpList = ui.h('dl');
  for (const item of t.mixerShortcutList()) {
    helpList.append(ui.h('dt', null, item.keys), ui.h('dd', null, item.text));
  }
  helpCard.append(helpTitle, helpList);
  helpOverlay.append(helpCard);

  const mainEl = ui.h('div', 'rvc-mixer-main');
  mainEl.append(stage, overview);
  // 底栏与操作条放到滚动区之外：无论窗口多矮，它们始终占据自己的固定高度，不会被裁掉。
  body.append(toolbar, mainEl);
  work.append(side, sideOpenBtn, body);
  // 状态行移到顶栏下方（不再放最底下），任何窗口高度都能看到；操作条仍在底部。
  root.append(bar, foot, work, acts, helpOverlay);

  // ── 状态 ────────────────────────────────────────────────────────────────
  let data: MixerData | null = null;
  let rawF0: number[] = [];
  let baseF0: number[] = [];
  let targetF0: number[] = [];
  let editorNotes: EditNote[] = [];
  let notes: RollNote[] = [];
  let history: OpsHistory = createHistory();
  let savedOps: EditOp[] = [];
  /** 上一次重跑（整首或改动部分）实际应用过的编辑片段；用于「重跑改动」只挑没应用/被撤销的片段。 */
  let appliedSpans: AppliedSpan[] = [];
  let pendingSummaryCache: {
    present: EditOp[];
    legacy: boolean;
    applied: AppliedSpan[];
    keyShift: number;
    appliedShift: number;
    voice: string;
    appliedVoice: string;
    accManual: number | null;
    data: MixerData | null;
    result: PendingChanges;
  } | null = null;
  let saveState: SaveState = 'saved';
  let saveError = '';
  let saveTimer: Disposable | null = null;
  let saving = false;
  let saveQueued = false;
  let tool: Tool = 'select';
  let tune: { center: number; flatten: number } | null = null;
  let loop = false;
  let playing = false;
  let playRaf = 0;
  let preview: MixerPreview | null = null;
  let mode: MixerMode = 'mix';
  let abSide: 'A' | 'B' = 'B';
  let busyText = '';
  let playToken = 0;
  let playFromSec = 0;
  let phraseCache: { sig: string; buffer: AudioBuffer; start: number; end: number } | null = null;
  /** 「合成人声」试听的伴奏增益（默认 0.6）：只影响试听，播放中实时生效，不写会话、不进成品。 */
  const PREVIEW_ACC_STORAGE_KEY = 'rvc-mixer-preview-accomp-gain';
  function loadPreviewAccGain(): number {
    try {
      const raw = window.localStorage.getItem(PREVIEW_ACC_STORAGE_KEY);
      if (raw !== null) return clampPreviewAccGain(Number(raw));
    } catch {
      // 本地存储不可用时用默认值
    }
    return PREVIEW_ACCOMP_GAIN_DEFAULT;
  }
  let previewAccGain = loadPreviewAccGain();
  /** 当前「合成人声」段落叠加的整首移调伴奏缓冲（下一段无缝续播时复用）。 */
  let herAccomp: AudioBuffer | null = null;
  /** 合成人声：播放下一段时预取的音频块（播完当前段无缝接上，不再 8 秒就停）。 */
  let nextPhrase: { sig: string; buffer: AudioBuffer; start: number; end: number } | null = null;
  let nextPhraseBusy = false;
  let voices: Array<{ name: string; hoarseState?: string; hoarseError?: string }> = [];
  let selectedVoice = '';
  let rerunBusy = false;
  /** 会话已应用的变调与当前待重跑的变调（左上角步进器改的是 keyShift）。 */
  let appliedShift = 0;
  let keyShift = 0;
  /** 伴奏手动移调（半音，-12..12）；null = 自动跟整首变调匹配。 */
  let accManual: number | null = null;
  /** 最近一次伴奏移调保存的 Promise；重跑 / 重新混音前会等它写完，保证后端读到最新设置。 */
  let accSave: Promise<void> | null = null;
  const ACC_SHIFT_LIMIT = 12;
  /** 整首「重新分离并翻唱」/ B 站翻唱任务状态。 */
  let coverBusy = false;
  let hoarsePollSeq = 0;
  let hoarsePollEndsAt = 0;
  /** 面板 state（UV R5 / 分离权重 / 默认参数），只取调音台需要的字段。 */
  let mixerState: {
    ready?: boolean;
    uvr5?: boolean;
    highSeparator?: boolean;
    melband?: { phase?: string; done?: number; total?: number; detail?: string };
    defaults?: {
      keepSource?: boolean; saveToLibrary?: boolean; splitLead?: boolean; dereverb?: boolean;
      autoKey?: boolean; pitchMode?: string; backGain?: number; dereverbStrength?: number;
      chunkMode?: string; breathGuard?: boolean; highGuard?: boolean; f0OctaveFix?: boolean; highRescue?: boolean;
    };
  } | null = null;
  let sepInited = false;
  let sepPollTimer = 0;
  /** 结果编辑抽屉控制器（稍后在挂载末尾创建，按钮回调通过闭包访问）。 */
  let results: MixerResultsController | null = null;
  /** 旧会话只有编辑曲线、没有 ops 记录时也视为「有编辑」。 */
  let legacyEdited = false;
  /** 会话成品清单（混音 + 母带，来自 refineState.files）；成品模式按所选版本播放。 */
  let outputFiles: MixerResultFile[] = [];
  let pickedResultFile: MixerResultFile | null = null;
  /** 切换成品恢复曲线快照的序号：连续点选时只认最后一次。 */
  let outputCurveSeq = 0;
  /** A/B 对比选择：'prev' = 对方成品的上一版（.prev）；或某条成品路径；空串 = 自动。 */
  let compareA = '';
  let compareB = '';
  let deletingOutput = false;
  let deleteArmPath = '';
  let deleteArmTimer = 0;
  // 左侧栏：会话 / 成品 / 混音 / 翻唱库
  let sidebarCollapsed = false;
  let switchingSession = false;
  let mixBusy = false;
  let sessionList: Array<{
    id: string; updatedAt: string; durationSec: number; voice: string; outputs: number;
    source?: { name?: string } | null;
    edited?: boolean;
  }> = [];
  let libraryEntries: Array<{
    id: string; title: string; kind: string; format: string; durationSec: number; voice?: string;
  }> = [];
  const libAudioEl = document.createElement('audio');
  libAudioEl.hidden = true;
  let libAudioUrl: string | null = null;
  /** 翻唱库播放器当前载入的条目（暂停时仍然保留）与加载序号。 */
  let libCurrentId = '';
  let libLoadSeq = 0;
  let libVolumeValue = 1;
  root.append(libAudioEl);
  // 翻唱库播放器（固定在左侧栏底部，参考原仓库的迷你播放条）
  const libDisc = ui.h('span', 'rvc-mixer-lib-disc');
  const libTitleEl = ui.h('strong', 'rvc-mixer-lib-title');
  const libMetaEl = ui.h('span', 'rvc-mixer-lib-meta');
  const libPrevBtn = ui.button('‹', { size: 'sm', onClick: () => void stepLibrary(-1) });
  libPrevBtn.classList.add('rvc-mixer-lib-ctl');
  libPrevBtn.title = t.mixerSideLibraryPrev;
  libPrevBtn.setAttribute('aria-label', t.mixerSideLibraryPrev);
  const libPlayBtn = ui.button(t.mixerPlay, { size: 'sm', onClick: () => void toggleLibPlayer() });
  libPlayBtn.classList.add('rvc-mixer-lib-ctl', 'rvc-mixer-lib-play');
  libPlayBtn.title = t.mixerSideLibraryTitle('');
  const libNextBtn = ui.button('›', { size: 'sm', onClick: () => void stepLibrary(1) });
  libNextBtn.classList.add('rvc-mixer-lib-ctl');
  libNextBtn.title = t.mixerSideLibraryNext;
  libNextBtn.setAttribute('aria-label', t.mixerSideLibraryNext);
  const libMetaBox = ui.h('div', 'rvc-mixer-lib-metabox');
  libMetaBox.append(libTitleEl, libMetaEl);
  const libNowRow = ui.h('div', 'rvc-mixer-lib-now');
  libNowRow.append(libDisc, libMetaBox, libPrevBtn, libPlayBtn, libNextBtn);
  const libProgress = document.createElement('input');
  libProgress.type = 'range';
  libProgress.className = 'rvc-mixer-lib-range rvc-mixer-lib-progress';
  libProgress.min = '0';
  libProgress.max = '100';
  libProgress.step = '0.1';
  libProgress.value = '0';
  libProgress.title = t.mixerSideLibraryProgress;
  libProgress.setAttribute('aria-label', t.mixerSideLibraryProgress);
  const libCurTime = ui.h('span', 'rvc-mixer-lib-time', '0:00');
  const libTotalTime = ui.h('span', 'rvc-mixer-lib-time', '0:00');
  const libProgRow = ui.h('div', 'rvc-mixer-lib-progrow');
  libProgRow.append(libCurTime, libProgress, libTotalTime);
  const libVolume = document.createElement('input');
  libVolume.type = 'range';
  libVolume.className = 'rvc-mixer-lib-range rvc-mixer-lib-volume';
  libVolume.min = '0';
  libVolume.max = '1';
  libVolume.step = '0.01';
  libVolume.value = '1';
  libVolume.title = t.mixerSideLibraryVolume;
  libVolume.setAttribute('aria-label', t.mixerSideLibraryVolume);
  const libVolRow = ui.h('div', 'rvc-mixer-lib-volrow');
  libVolRow.append(ui.h('span', null, t.mixerSideLibraryVolume), libVolume);
  const libPlayer = ui.h('div', 'rvc-mixer-libplayer');
  libPlayer.hidden = true;
  libPlayer.append(libNowRow, libProgRow, libVolRow);
  side.append(libPlayer);
  libProgress.addEventListener('input', () => {
    const duration = Number.isFinite(libAudioEl.duration) && libAudioEl.duration > 0 ? libAudioEl.duration : 0;
    const value = Math.max(0, Math.min(duration, Number(libProgress.value) || 0));
    if (libAudioEl.src) {
      try { libAudioEl.currentTime = value; } catch { /* 元数据未就绪 */ }
    }
    paintLibRange(libProgress, duration > 0 ? value / duration : 0);
    libCurTime.textContent = clockTime(value);
  });
  libVolume.addEventListener('input', () => {
    libVolumeValue = Math.max(0, Math.min(1, Number(libVolume.value) || 0));
    libAudioEl.volume = libVolumeValue;
    paintLibRange(libVolume, libVolumeValue);
  });
  libAudioEl.addEventListener('play', () => {
    if (disposed) return;
    setStatus(t.mixerLibraryPlaying(libCurrentEntry()?.title || ''));
    syncLibraryPlayer();
  });
  libAudioEl.addEventListener('pause', () => { if (!disposed) syncLibraryPlayer(); });
  libAudioEl.addEventListener('timeupdate', () => { if (!disposed) syncLibraryPlayer(); });
  libAudioEl.addEventListener('durationchange', () => { if (!disposed) syncLibraryPlayer(); });
  libAudioEl.addEventListener('loadedmetadata', () => { if (!disposed) syncLibraryPlayer(); });
  libAudioEl.addEventListener('error', () => {
    if (disposed || !libCurrentId || !libAudioEl.src) return;
    setStatus(t.mixerPlayFailed(t.mixerLibraryPlaying(libCurrentEntry()?.title || '')), true);
    stopLibraryAudio();
  });
  libAudioEl.addEventListener('ended', () => {
    if (disposed || !libCurrentId) return;
    if (libraryEntries.length > 1) {
      void stepLibrary(1);
      return;
    }
    try { libAudioEl.currentTime = 0; } catch { /* ignore */ }
    syncLibraryPlayer();
  });
  const mixForm: {
    vocalGainDb: number; instGainDb: number; fadeInSec: number; fadeOutSec: number;
    clipMode: 'limit' | 'scale'; format: 'wav' | 'mp3'; withBgm: boolean; backGain: number; dereverbStrength: number;
  } = {
    vocalGainDb: 0, instGainDb: 0, fadeInSec: 0, fadeOutSec: 0,
    clipMode: 'limit', format: 'wav', withBgm: true, backGain: 0.4, dereverbStrength: 0.6,
  };
  // ── 翻唱参数 / 输入与分离层（对齐翻唱页，供「整首重跑」和「重新分离并翻唱」使用）──
  type MixerChunkMode = 'silence' | 'fixed' | 'full';
  interface MixerCand {
    bvid: string; title: string; author?: string; durationSec?: number; play?: number;
    matchLevel?: string; warnings?: string[]; partCount?: number;
    pages?: Array<{ cid: number; page: number; part: string; durationSec: number }>;
    p?: number; cid?: number;
  }
  const inferForm = { indexRate: 0.3, protect: 33 };
  const sepForm = {
    high: false, splitLead: false, dereverb: false, autoKey: false,
    backGain: 0.4, dereverbStrength: 0.6, chunkMode: 'silence' as MixerChunkMode,
    breathGuard: false, highGuard: false, f0OctaveFix: false, highRescue: false,
    keepSource: true, toLibrary: false,
    biliQuery: '', biliKind: 'cover' as 'cover' | 'clean',
  };
  const inputState: {
    pickedPath: string; pickedName: string; searching: boolean; line: string; lineBad: boolean;
    candidates: MixerCand[]; previewId: string; previewUrl: string; previewBusy: string;
  } = {
    pickedPath: '', pickedName: '', searching: false, line: '', lineBad: false,
    candidates: [], previewId: '', previewUrl: '', previewBusy: '',
  };
  const candAudioEl = document.createElement('audio');
  candAudioEl.hidden = true;
  root.append(candAudioEl);
  let previewShift: { a: number; b: number; delta: number } | null = null;
  let helpOpen = false;
  let vp: MixerViewport | null = null;
  let selection: Selection | null = null;
  let playheadSec = 0;
  let showPlayhead = false;
  let hover: { x: number; y: number; midi: number | null } | null = null;
  let layer: MixerLayerId = 'dry';
  let spec: SpecView | null = null;
  let specSeq = 0;
  let specStatusText = '';
  let specStatusBad = false;
  let cssW = 0;
  let cssH = 0;
  let dpr = 1;
  let overviewW = 0;
  let overviewH = 0;
  let raf = 0;
  let disposed = false;
  const layerButtons = new Map<MixerLayerId, HTMLButtonElement>();
  const layerCache = new Map<MixerLayerId, SpecView>();
  let palette: MixerPalette = { ...DARK_PALETTE };
  type Drag =
    | {
      kind: 'select'; anchorT: number; anchorMidi: number;
      startX: number; startY: number; moved: boolean; base: Selection | null;
    }
    | { kind: 'note'; noteIndex: number; range: { a: number; b: number }; startY: number; delta: number }
    | {
      kind: 'draw'; frames: Map<number, number>;
      last: { i: number; m: number }; start: { i: number; m: number };
    }
    | { kind: 'erase'; a: number; b: number }
    | { kind: 'playhead' }
    | { kind: 'overview' };
  let drag: Drag | null = null;
  /** 拖动时指针在画布左右边缘：持续平移时间线（选区 / 画笔可拖出当前视口）。 */
  let dragPointer: { x: number; y: number } | null = null;
  let autoPanRaf = 0;
  let autoPanLast = 0;
  /** 单击音符时：这个音符是否落在已有选区内（是则单击取消选区）。 */
  let noteClickInSelection = false;
  /** 复制的音高曲线（选区内的目标 f0，Hz，0 = 无声帧）；Ctrl+C 写入，Ctrl+V 粘到播放头。 */
  let noteClipboard: { hz: number[] } | null = null;

  // ── 离开与基础换算 ──────────────────────────────────────────────────────
  function leave(): void {
    // Coopanion 的 Electron 窗口里绝不能调 window.close()，那会关掉整个宿主窗口/进程；
    // 那种环境只改 hash 去掉 mixer 参数，由宿主路由重挂普通翻唱面板。
    if (/Electron|Coopanion/i.test(navigator.userAgent)) {
      if (window.location.hash !== rvcCoverHash()) window.location.hash = rvcCoverHash();
      return;
    }
    // 系统浏览器里调音台是独立标签页：返回就关掉这个标签页，不再跳到整页 Coopanion WebUI。
    window.close();
    // 浏览器只允许脚本关闭由 window.open 打开的标签页；外部浏览器打开时关不掉，给明确提示。
    ctx.timeout(() => {
      if (!window.closed) hint.textContent = t.mixerCloseHint;
    }, 200);
  }

  function frameRate(): number {
    return data?.frameRate || 100;
  }

  function totalFrames(): number {
    return Math.max(targetF0.length, rawF0.length);
  }

  function plot() {
    return plotBox(cssW, cssH, Boolean(data && data.lyrics.length));
  }

  function currentViewport(): MixerViewport {
    const duration = data?.durationSec ?? 1;
    const p = plot();
    if (!vp) vp = fitViewport(duration, p.h);
    vp = clampViewport(vp, duration, p.h);
    return vp;
  }

  function clampTime(value: number): number {
    const duration = data?.durationSec ?? 0;
    return Math.min(duration, Math.max(0, value));
  }

  function clampFrame(value: number): number {
    const last = Math.max(0, totalFrames() - 1);
    return Math.min(last, Math.max(0, Math.round(value)));
  }

  function selectionFrames(): { a: number; b: number } | null {
    if (!selection || !data) return null;
    const count = totalFrames();
    const rate = frameRate();
    const a = Math.max(0, Math.min(count, Math.round(selection.a * rate)));
    const b = Math.max(0, Math.min(count, Math.round(selection.b * rate)));
    if (b <= a) return null;
    return { a, b };
  }

  function hitNotesInSelection(): EditNote[] {
    const range = selectionFrames();
    if (!range) return [];
    return editorNotes.filter((note) => note.a < range.b && note.b > range.a);
  }

  // ── 状态条 ──────────────────────────────────────────────────────────────
  function setStatus(text: string, bad = false): void {
    status.textContent = text;
    status.classList.toggle('is-bad', bad);
  }

  function refreshStatus(): void {
    const parts: string[] = [];
    if (data) parts.push(t.mixerSummary(clockTime(data.durationSec), notes.length, history.present.length > 0 || Boolean(data.edited)));
    if (data?.f0Note) parts.push(t.mixerF0Note(data.f0Note));
    if (specStatusText) parts.push(specStatusText);
    setStatus(parts.join(' · '), specStatusBad);
  }

  function updateBandLegend(): void {
    const source = data?.singable?.source ?? 'default';
    const fallback = source !== 'cache';
    if (bandLegendItem) {
      bandLegendItem.title = t.mixerBandTitle(source);
      bandLegendItem.classList.toggle('is-fallback', fallback);
    }
    if (bandLegendText) bandLegendText.textContent = fallback ? t.mixerLegendRangeFallback : t.mixerLegendRange;
  }

  /** 把音域带按当前 pending 变调换算；实测表来源保持不变。 */
  function shiftedSingable(next: MixerData['singable']): MixerData['singable'] {
    const prev = Number.isFinite(next.shift) ? next.shift : 0;
    const baseLow = typeof next.baseLowMidi === 'number' ? next.baseLowMidi : next.lowMidi + prev;
    const baseHigh = typeof next.baseHighMidi === 'number' ? next.baseHighMidi : next.highMidi + prev;
    return {
      ...next,
      baseLowMidi: baseLow,
      baseHighMidi: baseHigh,
      lowMidi: baseLow - keyShift,
      highMidi: baseHigh - keyShift,
      shift: keyShift,
    };
  }

  function syncKeyBox(): void {
    const pending = keyShift !== appliedShift;
    keyNum.textContent = `${keyShift > 0 ? '+' : ''}${keyShift}`;
    keyBox.classList.toggle('is-pending', pending);
    keyBox.title = pending ? t.mixerKeyPendingTitle : t.mixerKeyHint;
    keyDown.disabled = !data || keyShift <= -24;
    keyUp.disabled = !data || keyShift >= 24;
  }

  function clampAccShift(value: number): number {
    return Math.max(-ACC_SHIFT_LIMIT, Math.min(ACC_SHIFT_LIMIT, Math.round(value)));
  }

  function signedSemis(value: number): string {
    return `${value > 0 ? '+' : ''}${value}`;
  }

  /** 顶栏伴奏移调：默认只读显示自动匹配数值（悬停浮出「手动移调」）；手动模式可 ±1 半音调，点「自动」恢复。 */
  function syncAccBox(): void {
    if (!data) {
      accBox.hidden = true;
      return;
    }
    accBox.hidden = false;
    const value = accompShift();
    const manual = accManual !== null;
    accNum.textContent = signedSemis(value);
    accBox.classList.toggle('is-manual', manual);
    accDown.hidden = !manual;
    accUp.hidden = !manual;
    accAutoBtn.hidden = !manual;
    accHover.hidden = manual;
    accDown.disabled = !manual || (accManual !== null && accManual <= -ACC_SHIFT_LIMIT);
    accUp.disabled = !manual || (accManual !== null && accManual >= ACC_SHIFT_LIMIT);
    accBox.title = manual ? t.mixerAccManualTitle(signedSemis(value)) : t.mixerAccAutoTitle(signedSemis(value));
  }

  /** 把伴奏移调设置写进会话（null = 恢复自动）；失败只在状态行提示。 */
  async function persistAccShift(): Promise<void> {
    const id = sessionId;
    const value = accManual;
    try {
      await ctx.invoke('mixerAccShift', [id, { accShift: value }]);
    } catch (err) {
      if (!disposed) setStatus(t.mixerAccSaveFailed(err instanceof Error ? err.message : String(err)), true);
    }
  }

  /** 伴奏移调改了：停掉正在播的旧伴奏试听（下次按新移调取缓存伴奏），刷新控件与「未重唱」。 */
  function applyAccShiftChange(): void {
    if (playing) stopPlayback();
    herAccomp = null;
    preview?.forget('accomp:');
    syncAccBox();
    syncActions();
    redraw();
  }

  /** 点「手动移调」：从当前自动匹配值出发解锁手动调整，避免数值跳变。 */
  function enableAccManual(): void {
    if (!data || accManual !== null) return;
    accManual = clampAccShift(autoAccShift());
    accHover.blur();
    accSave = persistAccShift();
    applyAccShiftChange();
    setStatus(t.mixerAccUnlocked(signedSemis(accManual)));
  }

  /** 手动伴奏移调 ±1 半音（只改伴奏，不改人声）。 */
  function nudgeAcc(delta: number): void {
    if (!data || accManual === null) return;
    const next = clampAccShift(accManual + delta);
    if (next === accManual) return;
    accManual = next;
    accSave = persistAccShift();
    applyAccShiftChange();
    setStatus(t.mixerAccChanged(signedSemis(accManual)));
  }

  /** 恢复伴奏自动移调（跟着左上角整首变调自动匹配）。 */
  function resetAccAuto(): void {
    if (!data || accManual === null) return;
    accManual = null;
    accSave = persistAccShift();
    applyAccShiftChange();
    setStatus(t.mixerAccBackAuto(signedSemis(autoAccShift())));
  }

  /** 左上角变调器：改整首变调（半音），试听 / 伴奏 / 音域带立即跟着变，重跑时写入成品。 */
  function nudgeKey(delta: number): void {
    if (!data) return;
    const next = Math.max(-24, Math.min(24, keyShift + delta));
    if (next === keyShift) return;
    // 选区 lo/hi 存的是显示坐标，跟随变调一起平移，保持框住同一段音符。
    const appliedDelta = next - keyShift;
    if (selection) selection = { ...selection, lo: selection.lo + appliedDelta, hi: selection.hi + appliedDelta };
    keyShift = next;
    writePendingKey();
    phraseCache = null;
    if (playing) stopPlayback();
    preview?.forget('accomp:');
    if (data.singable) data = { ...data, singable: shiftedSingable(data.singable) };
    syncKeyBox();
    syncAccBox();
    results?.setKeyShift(keyShift);
    syncActions();
    updateBandLegend();
    refreshStatus();
    redraw();
  }

  /** 把音色列表填进顶栏下拉框；当前选中项不在列表里时也保留（标注为会话音色）。 */
  function populateVoiceSelect(): void {
    voiceSelect.textContent = '';
    const names = voices.map((voice) => voice.name);
    if (selectedVoice && !names.includes(selectedVoice)) names.unshift(selectedVoice);
    for (const name of names) {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      voiceSelect.append(option);
    }
    if (selectedVoice) voiceSelect.value = selectedVoice;
    const hasVoice = names.length > 0 && Boolean(data);
    voiceSelect.hidden = !hasVoice;
    rerunBtn.hidden = !hasVoice;
  }

  async function loadVoices(): Promise<void> {
    try {
      const res = await ctx.invoke<{ voices?: typeof voices }>('voices');
      if (disposed) return;
      voices = Array.isArray(res?.voices)
        ? res.voices.filter((voice) => voice && typeof voice.name === 'string')
        : [];
      populateVoiceSelect();
      syncActions();
    } catch {
      // 音色列表读不到不影响调音台其它功能
    }
  }

  async function refreshSingableForVoice(): Promise<void> {
    if (!data || !selectedVoice) return;
    const requested = selectedVoice;
    try {
      const res = await ctx.invoke<{ voice: string; singable: MixerData['singable'] }>('mixerRange', [sessionId, requested]);
      if (disposed || !data || selectedVoice !== requested || !res?.singable) return;
      data = { ...data, singable: shiftedSingable(res.singable) };
      updateBandLegend();
      refreshStatus();
      redraw();
    } catch {
      // 音域表读不到时保持原来的音域带
    }
  }

  const hoarseAutoTried = new Set<string>();

  /** 轮询后台沙哑度体检（voices 的 hoarseState），完成后刷新音域带。 */
  async function pollHoarse(voice: string): Promise<void> {
    const token = ++hoarsePollSeq;
    const startedAt = Date.now();
    let lastNotice = -1;
    for (let i = 0; i < 360; i += 1) {
      if (disposed || token !== hoarsePollSeq) return;
      await new Promise((resolve) => setTimeout(resolve, 2000));
      if (disposed || token !== hoarsePollSeq) return;
      let res: { voices?: typeof voices } | null = null;
      try { res = await ctx.invoke<{ voices?: typeof voices }>('voices'); } catch { continue; }
      if (disposed || token !== hoarsePollSeq) return;
      const list = Array.isArray(res?.voices) ? res.voices : null;
      if (list) voices = list;
      const row = list?.find((item) => item.name === voice);
      if (row?.hoarseState === 'measured') {
        if (data && selectedVoice === voice) await refreshSingableForVoice();
        if (!disposed) {
          setStatus(t.mixerHoarseMeasured(voice));
          renderSidebar();
        }
        return;
      }
      if (row?.hoarseState === 'failed') {
        setStatus(t.mixerHoarseFailed(voice, row.hoarseError || ''), true);
        renderSidebar();
        return;
      }
      // 整首干声 × 32 个移调要跑几分钟，状态行定期报已等待时间，避免看起来没反应。
      const elapsed = Math.floor((Date.now() - startedAt) / 1000);
      if (elapsed >= 10 && elapsed - lastNotice >= 10) {
        lastNotice = elapsed;
        if (!status.classList.contains('is-bad')) setStatus(t.mixerHoarseCheckingElapsed(voice, elapsed));
      }
    }
  }

  /** 手动点「体检音域」：排队实测当前音色，并显示进度 / 结果。 */
  async function runHoarseCheckNow(): Promise<void> {
    const voice = selectedVoice;
    if (!voice) return;
    hoarseAutoTried.add(voice);
    try {
      const res = await ctx.invoke<{ ok?: boolean; state?: string; error?: string }>('hoarseCheck', [voice, false]);
      if (disposed) return;
      if (res?.error) throw new Error(res.error);
      if (res?.state === 'measured') {
        await refreshSingableForVoice();
        renderSidebar();
        return;
      }
      setStatus(t.mixerHoarseChecking(voice));
      renderSidebar();
      void pollHoarse(voice);
    } catch (err) {
      if (!disposed) setStatus(t.mixerHoarseFailed(voice, err instanceof Error ? err.message : String(err)), true);
      renderSidebar();
    }
  }

  /** 引擎已就绪且当前音色没有实测表时，后台自动排一次体检；不主动拉起未就绪 / 已停的引擎。 */
  function maybeAutoMeasure(): void {
    if (!data || !selectedVoice || mixerState?.ready !== true) return;
    if (data.singable?.source === 'cache') return;
    if (hoarseAutoTried.has(selectedVoice)) return;
    const voice = selectedVoice;
    hoarseAutoTried.add(voice);
    void ctx.invoke<{ ok?: boolean; state?: string; error?: string }>('hoarseCheck', [voice, false]).then((res) => {
      if (disposed || res?.error) return;
      if (res?.state === 'measured') {
        void refreshSingableForVoice();
        return;
      }
      setStatus(t.mixerHoarseChecking(voice));
      renderSidebar();
      void pollHoarse(voice);
    }).catch(() => undefined);
  }

  async function onVoiceChange(): Promise<void> {
    const next = voiceSelect.value;
    if (!next || next === selectedVoice) return;
    selectedVoice = next;
    phraseCache = null;
    syncActions();
    await refreshSingableForVoice();
    maybeAutoMeasure();
    renderSidebar();
  }

  interface MixerJobState {
    job?: { at?: number; phase?: string; detail?: string; error?: string } | null;
    lastCover?: { sessionId?: string; separatorNote?: string } | null;
  }

  /** 等后台任务结束；成功后只丢弃 world 里的大 base64 结果。 */
  async function waitMixerJob(startedAt: number, tries = 2400, interval = 800): Promise<{
    ok: boolean; error?: string; state?: MixerJobState;
  }> {
    for (let i = 0; i < tries; i += 1) {
      if (disposed) return { ok: false, error: t.mixerSheetClosed };
      await new Promise((resolve) => setTimeout(resolve, interval));
      if (disposed) return { ok: false, error: t.mixerSheetClosed };
      const st = await ctx.invoke<MixerJobState>('state');
      if (disposed) return { ok: false, error: t.mixerSheetClosed };
      const job = st?.job;
      if (!job) continue;
      if (startedAt && job.at && job.at !== startedAt) continue;
      if (job.phase === 'done') {
        try { await ctx.invoke('takeResult', [true]); } catch { /* ignore */ }
        return { ok: true, state: st };
      }
      if (job.phase === 'error') return { ok: false, error: job.error || job.detail || t.mixerJobFailed, state: st };
    }
    return { ok: false, error: t.mixerJobTimeout };
  }

  /**
   * 调音台里需要引擎的操作先确认引擎已就绪：未就绪（闲置回收 / 手动停过 / 上次失败）就
   * 直接调 `start` 拉起，期间状态栏显示「启动中…」；启动失败或超时抛错交给调用方提示。
   */
  async function ensureMixerEngine(): Promise<void> {
    let ready = false;
    try {
      const st = await ctx.invoke<{ ready?: boolean }>('state');
      ready = st?.ready === true;
    } catch { /* 状态读不到时仍尝试启动 */ }
    if (ready || disposed) return;
    setBusy(t.mixerEngineStarting);
    setStatus(t.mixerEngineStarting);
    try { await ctx.invoke('start'); } catch { /* 启动失败由下面的状态轮询给出原因 */ }
    for (let i = 0; i < 900; i += 1) {
      if (disposed) return;
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (disposed) return;
      let st: { ready?: boolean; phase?: string; detail?: string } | null = null;
      try { st = await ctx.invoke<{ ready?: boolean; phase?: string; detail?: string }>('state'); } catch { continue; }
      if (st?.ready) {
        setBusy('');
        return;
      }
      if (st?.phase === 'error') throw new Error(t.mixerEngineStartFailed(st.detail || t.mixerEngineStartTimeout));
    }
    throw new Error(t.mixerEngineStartTimeout);
  }

  /**
   * 「重跑改动」：只重跑改过的部分。
   * - 音高只改了几段：按改动的帧区间合并后逐段走选段重跑（用编辑后的曲线），不重跑整首；
   * - 换了音色或改了变调（影响整首）：仍整首重跑（复用分轨，不重新分离）；
   * - 没有改动：按钮禁用，不做事。
   */
  async function rerunChanges(): Promise<void> {
    if (!data || rerunBusy || coverBusy) return;
    const info = pendingSummary();
    if (!info.hasAny) {
      setStatus(t.mixerRerunNothing);
      syncActions();
      return;
    }
    if (accSave) await accSave;
    if (disposed) return;
    // 只有伴奏移调改了：只需按新移调重新混音（毫秒级，不重跑模型）。
    if (info.accChanged && !info.voiceChanged && !info.keyChanged && !info.ranges.length) {
      await remixCurrent();
      return;
    }
    if (!selectedVoice) {
      setStatus(t.mixerRerunFailed(t.mixerRerunNoVoices), true);
      return;
    }
    if (playing) stopPlayback();
    rerunBusy = true;
    syncActions();
    try {
      // 编辑防抖可能还没落盘：重跑前先保存，保证后端读到的 f0-edit.csv 是最新曲线。
      if (!(await flushSave())) {
        setStatus(t.pitchSaveFailedHint, true);
        return;
      }
      if (disposed) return;
      await ensureMixerEngine();
      if (disposed) return;
      if (info.voiceChanged || info.keyChanged) {
        // 音色 / 变调改了会影响整首，整首重跑。
        setBusy(t.mixerRerunBusy(selectedVoice));
        setStatus(t.mixerRerunBusy(selectedVoice));
        const started = await ctx.invoke<{ job?: { at?: number } }>('coverRerun', [
          sessionId, {
            voice: selectedVoice,
            f0Edit: true,
            pitch: keyShift,
            indexRate: inferForm.indexRate,
            protect: inferForm.protect / 100,
            chunkMode: sepForm.chunkMode,
          },
        ]);
        const done = await waitMixerJob(started?.job?.at ?? 0);
        if (disposed) return;
        if (!done.ok) {
          setStatus(t.mixerRerunFailed(done.error || t.mixerRerunTimeout), true);
          return;
        }
        rememberAppliedSpans();
        phraseCache = null;
        preview?.forget('mix:');
        preview?.forget('accomp:');
        redraw();
        await load();
        if (disposed) return;
        await results?.refresh();
        results?.pickNewestOutput();
        if (disposed) return;
        renderSidebar();
        syncActions();
        setStatus(t.mixerRerunDone);
        showToast(t.mixerRerunDone);
        return;
      }
      const ranges = info.ranges;
      if (!ranges.length) {
        setStatus(t.mixerRerunNothing);
        return;
      }
      // 只有音高改动：只重跑改动覆盖的那几段。
      for (let i = 0; i < ranges.length; i += 1) {
        if (disposed) return;
        const range = ranges[i]!;
        const label = t.mixerRerunRangeBusy(i + 1, ranges.length);
        setBusy(label);
        setStatus(label);
        const started = await ctx.invoke<{ job?: { at?: number } }>('rangeConvert', [sessionId, {
          startSec: range.a,
          endSec: range.b,
          pitch: keyShift,
          indexRate: inferForm.indexRate,
          protect: inferForm.protect / 100,
          format: 'wav',
          f0Edit: true,
          f0Method: 'none',
        }]);
        const done = await waitMixerJob(started?.job?.at ?? 0);
        if (disposed) return;
        if (!done.ok) {
          setStatus(t.mixerRerunFailed(done.error || t.mixerRerunTimeout), true);
          return;
        }
        await results?.refresh();
        if (disposed) return;
      }
      rememberAppliedSpans();
      phraseCache = null;
      preview?.forget('mix:');
      preview?.forget('accomp:');
      redraw();
      await results?.refresh();
      results?.pickNewestOutput();
      if (disposed) return;
      renderSidebar();
      setStatus(t.mixerRerunDone);
      showToast(t.mixerRerunDone);
    } catch (err) {
      if (disposed) return;
      const why = err instanceof Error ? err.message : String(err);
      setStatus(t.mixerRerunFailed(why), true);
      showToast(t.mixerRerunFailed(why), true);
    } finally {
      if (!disposed) {
        rerunBusy = false;
        setBusy('');
        syncActions();
      }
    }
  }

  // ── 配色主题（深色系多套，避免浅色下频谱/曲线反色异常）─────────────────
  /** 切换调音台配色主题：写 data 属性触发 CSS 变量覆盖，重新读取 Canvas 配色并记住选择。 */
  function applyTheme(next: MixerThemeId): void {
    theme = normalizeMixerTheme(next);
    root.dataset.mixerTheme = theme;
    root.dataset.mixerResolved = 'dark';
    themeSelect.value = theme;
    palette = readMixerPalette(root);
    try {
      window.localStorage.setItem(MIXER_THEME_STORAGE_KEY, theme);
    } catch {
      // 本地存储不可用时仍会写入 ctx.memo
    }
    ctx.memo.set(MIXER_THEME_MEMO_KEY, theme);
    redraw();
  }

  // ── 绘制 ────────────────────────────────────────────────────────────────
  function redraw(): void {
    if (disposed || raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      paint();
    });
  }

  function paint(): void {
    const g = canvas.getContext('2d');
    if (!g || cssW <= 0 || cssH <= 0) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!data) {
      g.clearRect(0, 0, cssW, cssH);
      g.fillStyle = palette.bg;
      g.fillRect(0, 0, cssW, cssH);
      return;
    }
    const v = currentViewport();
    // 音域带是音色实际唱出来的绝对音高，固定不动；变调时移动的是曲线与音符（显示在成品音高坐标里）。
    const bandLow = data.singable?.baseLowMidi ?? (data.singable ? data.singable.lowMidi + data.singable.shift : 0);
    const bandHigh = data.singable?.baseHighMidi ?? (data.singable ? data.singable.highMidi + data.singable.shift : 0);
    const singable = data.singable
      ? { lowMidi: bandLow, highMidi: bandHigh, source: data.singable.source }
      : null;
    // 拖音符时先按临时增量预览目标线与音符块；松手后才记成 op。
    let drawRaw = rawF0;
    let drawPlan = targetF0;
    let drawNotes = notes;
    if (previewShift && previewShift.delta !== 0) {
      drawPlan = targetF0.slice();
      const ratio = 2 ** (previewShift.delta / 12);
      for (let i = previewShift.a; i < previewShift.b && i < drawPlan.length; i += 1) {
        if (drawPlan[i]! > 0) drawPlan[i] = drawPlan[i]! * ratio;
      }
      const shift = previewShift;
      drawNotes = notes.map((note) => {
        const a = Math.round(note.startSec * frameRate());
        const b = Math.round(note.endSec * frameRate());
        const hit = a < shift.b && b > shift.a;
        return hit ? { ...note, midi: note.midi + shift.delta, targetMidi: note.targetMidi + shift.delta } : note;
      });
    }
    let draftCurve = drag?.kind === 'draw' && drag.frames.size ? drawOpFromFrames(drag.frames) : null;
    // 整首变调：把曲线、音符、原始检测都按当前变调移到成品音高（键盘/音名也跟着显示成品音高），
    // 内部编辑仍用原调 f0，指针命中时再减回 keyShift。
    if (keyShift !== 0) {
      const keyRatio = 2 ** (keyShift / 12);
      const shiftHz = (list: number[]): number[] => list.map((hz) => (hz > 0 ? hz * keyRatio : 0));
      drawRaw = shiftHz(rawF0);
      drawPlan = shiftHz(drawPlan);
      drawNotes = drawNotes.map((note) => ({
        ...note,
        midi: note.midi + keyShift,
        targetMidi: note.targetMidi + keyShift,
      }));
      if (draftCurve) draftCurve = { ...draftCurve, hz: shiftHz(draftCurve.hz) };
    }
    // 未重唱的改动片段（和「重跑改动」实际会重跑的范围一致）+ 整首级待重唱
    const pending = pendingSummary();
    const pendingRanges = pending.ranges;
    const pendingWhole = pending.keyChanged || pending.voiceChanged || pending.accChanged;
    // 合成人声正在播放的片段：局部渲染区（淡蓝虚线框）
    const phraseRange = mode === 'her' && playing && phraseCache
      ? { a: phraseCache.start, b: phraseCache.end }
      : null;
    renderRoll(g, {
      width: cssW,
      height: cssH,
      vp: v,
      durationSec: data.durationSec,
      frameRate: data.frameRate || 100,
      rawF0: drawRaw,
      planF0: drawPlan,
      notes: drawNotes,
      singable,
      lyrics: data.lyrics,
      spec,
      selection,
      playheadSec,
      hoverMidi: hover?.midi ?? null,
      showPlayhead,
      palette,
      draftCurve,
      pendingRanges,
      pendingWhole,
      pendingLabel: t.mixerUnsung,
      phraseRange,
      phraseLabel: t.mixerLocalBadge,
    });
    const og = overview.getContext('2d');
    if (og && overviewW > 0 && overviewH > 0) {
      og.setTransform(dpr, 0, 0, dpr, 0, 0);
      renderOverview(og, {
        width: overviewW,
        height: overviewH,
        durationSec: data.durationSec,
        frameRate: data.frameRate || 100,
        planF0: drawPlan,
        notes: drawNotes,
        singable,
        t0: v.t0,
        t1: v.t1,
        selection,
        playheadSec,
        showPlayhead,
        palette,
        pendingRanges,
        pendingWhole,
      });
    }
  }

  function resize(): void {
    const rect = stage.getBoundingClientRect();
    cssW = Math.max(200, Math.round(rect.width));
    cssH = Math.max(120, Math.round(rect.height));
    dpr = Math.max(1, Math.min(2.5, window.devicePixelRatio || 1));
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    const oRect = overview.getBoundingClientRect();
    overviewW = Math.max(100, Math.round(oRect.width));
    overviewH = Math.max(20, Math.round(oRect.height));
    overview.width = Math.round(overviewW * dpr);
    overview.height = Math.round(overviewH * dpr);
    if (data) currentViewport();
    redraw();
  }

  // ── 频谱图层 ────────────────────────────────────────────────────────────
  function syncLayerButtons(): void {
    for (const [id, btn] of layerButtons) {
      const on = id === layer;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const stemBtn = modeButtons.get('stem');
    if (stemBtn) {
      const label = t.mixerLayerLabel(layer);
      stemBtn.textContent = t.mixerModeStem(label);
      stemBtn.title = t.mixerModeStemTitle(label);
    }
  }

  async function loadLayer(next: MixerLayerId, ensureEngine = false): Promise<void> {
    if (!data) return;
    const info = data.layers.find((item) => item.id === next);
    if (!info || !info.available) return;
    const changed = layer !== next;
    layer = next;
    syncLayerButtons();
    if (changed && playing && mode === 'stem') stopPlayback();
    if (changed) syncActions();
    const token = ++specSeq;
    const cached = layerCache.get(next);
    if (cached) {
      spec = cached;
      specStatusBad = false;
      specStatusText = t.mixerSpecDone(
        t.mixerLayerLabel(next), cached.meta.frames, String(Number(cached.meta.frameRate.toFixed(2))), 0, true,
      );
      refreshStatus();
      redraw();
      return;
    }
    spec = null;
    specStatusBad = false;
    specStatusText = t.mixerSpecLoading(t.mixerLayerLabel(next));
    refreshStatus();
    redraw();
    try {
      if (ensureEngine) {
        await ensureMixerEngine();
        if (token !== specSeq || disposed) return;
      }
      const payload = await ctx.invoke<MixerSpecPayload>('mixerSpec', [sessionId, next]);
      if (token !== specSeq || disposed) return;
      const decoded = decodeSpec(payload);
      const view: SpecView = { meta: decoded, canvas: buildSpecCanvas(decoded) };
      layerCache.set(next, view);
      spec = view;
      specStatusBad = false;
      specStatusText = t.mixerSpecDone(
        t.mixerLayerLabel(next),
        decoded.frames,
        String(Number(decoded.frameRate.toFixed(2))),
        Number(payload.ms ?? 0),
        payload.cached === true,
      );
    } catch (err) {
      if (token !== specSeq || disposed) return;
      specStatusBad = true;
      specStatusText = t.mixerSpecFailed(err instanceof Error ? err.message : String(err));
    }
    refreshStatus();
    redraw();
  }

  function buildLayerButtons(): void {
    layerBar.textContent = '';
    layerButtons.clear();
    if (!data) return;
    for (const info of data.layers) {
      const btn = ui.button(t.mixerLayerLabel(info.id), {
        size: 'sm',
        onClick: () => {
          if (!btn.disabled) void loadLayer(info.id, true);
        },
      });
      btn.classList.add('rvc-mixer-seg-btn', 'rvc-mixer-layer');
      btn.dataset.layer = info.id;
      btn.disabled = !info.available;
      btn.title = info.available
        ? t.mixerLayerTitle(t.mixerLayerLabel(info.id))
        : t.mixerNoStem(t.mixerLayerLabel(info.id));
      layerButtons.set(info.id, btn);
      layerBar.append(btn);
    }
    syncLayerButtons();
  }

  // ── 音高 ops：目标曲线、撤销重做、自动保存 ──────────────────────────────
  function pendingTuneOp(): EditOp | null {
    const range = selectionFrames();
    if (!tune || !range) return null;
    return { a: range.a, b: range.b, kind: 'tune', center: tune.center / 100, flatten: tune.flatten / 100 };
  }

  function recompute(previewOp: EditOp | null = null): void {
    const ops = previewOp ? [...history.present, previewOp] : history.present;
    targetF0 = compose(rawF0, baseF0, ops);
    const rate = frameRate();
    editorNotes = notesOf(targetF0, marksOf(ops));
    notes = editorNotes.map((note) => ({
      startSec: note.a / rate,
      endSec: note.b / rate,
      midi: note.midi,
      targetMidi: Math.round(note.midi),
      frames: note.b - note.a,
    }));
  }

  /** 按当前 ops（对准 / 拉直打开时把预览 op 也算进去）重算目标曲线与音符。 */
  function rebuildTarget(): void {
    recompute(tune ? pendingTuneOp() : null);
  }

  function isDirty(): boolean {
    return opsDirty(savedOps, history.present);
  }

  function markDirtyAndSave(): void {
    if (isDirty()) {
      saveState = 'dirty';
      saveError = '';
      scheduleSave();
    } else {
      // 撤销 / 重做回到已保存的状态：不用再写盘。
      if (saveTimer) {
        saveTimer.dispose();
        saveTimer = null;
      }
      saveState = 'saved';
      saveError = '';
      saving = false;
      saveQueued = false;
    }
    refreshStatus();
    syncActions();
  }

  function scheduleSave(): void {
    if (saveTimer) saveTimer.dispose();
    saveTimer = ctx.timeout(() => {
      saveTimer = null;
      void doSave();
    }, 400);
  }

  async function doSave(): Promise<void> {
    if (!data || !sessionId || disposed) return;
    if (!isDirty()) {
      saveState = 'saved';
      saveError = '';
      refreshStatus();
      syncActions();
      return;
    }
    if (saving) {
      saveQueued = true;
      return;
    }
    saving = true;
    const snapshot = history.present;
    const snapshotJson = JSON.stringify(snapshot);
    const target = compose(rawF0, baseF0, snapshot);
    saveState = 'saving';
    saveError = '';
    refreshStatus();
    syncActions();
    try {
      if (snapshot.length === 0) {
        // snapshot: true → 同时把当前成品的曲线快照写成空，切换成品时不会带回旧曲线
        await ctx.invoke('saveF0Edit', [sessionId, { clear: true, snapshot: true }]);
        legacyEdited = false;
      } else {
        // snapshot: true → 自动保存同步写进当前成品的 .ops.json，未重跑的编辑切走再切回来也不丢
        await ctx.invoke('saveF0Edit', [sessionId, { f0: target, ops: snapshot, snapshot: true }]);
      }
      if (disposed) return;
      savedOps = snapshot;
      saveState = JSON.stringify(history.present) === snapshotJson ? 'saved' : 'dirty';
      if (saveState === 'dirty') saveQueued = true;
    } catch (err) {
      if (disposed) return;
      saveState = 'failed';
      saveError = err instanceof Error ? err.message : String(err);
    } finally {
      saving = false;
    }
    refreshStatus();
    syncActions();
    if (saveQueued && saveState !== 'failed') {
      saveQueued = false;
      void doSave();
    }
  }

  function retrySave(): void {
    if (saving) {
      saveQueued = true;
      return;
    }
    void doSave();
  }

  /** 结果编辑抽屉用：立即把防抖中的音高编辑落盘；返回是否成功（失败不吞原因）。 */
  async function flushSave(): Promise<boolean> {
    if (saveTimer) {
      saveTimer.dispose();
      saveTimer = null;
    }
    if (saving) {
      saveQueued = true;
      for (let i = 0; i < 200 && saving; i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (isDirty() || saveState === 'failed') await doSave();
    for (let i = 0; i < 20 && saveQueued && saveState !== 'failed'; i += 1) {
      saveQueued = false;
      await doSave();
    }
    return saveState !== 'failed' && !isDirty();
  }

  /** 是否存在会进推理的编辑曲线（ops 或旧会话的 f0-edit.csv）。 */
  function hasEdits(): boolean {
    return history.present.length > 0 || legacyEdited;
  }

  function hashText(text: string): string {
    let hash = 2166136261;
    for (let i = 0; i < text.length; i += 1) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function appliedStorageKey(): string {
    return `rvc-mixer-applied:${sessionId}`;
  }

  /** 每个会话自己的「待写入变调」：切走再切回来时恢复之前调过的调，不丢。 */
  function pendingKeyStorageKey(): string {
    return `rvc-mixer-key:${sessionId}`;
  }

  function readPendingKey(): number | null {
    try {
      const raw = window.localStorage.getItem(pendingKeyStorageKey());
      if (raw === null) return null;
      const value = Number(raw);
      return Number.isFinite(value) && Math.abs(value) <= 24 ? Math.round(value) : null;
    } catch {
      return null;
    }
  }

  function writePendingKey(): void {
    try {
      if (keyShift === appliedShift) window.localStorage.removeItem(pendingKeyStorageKey());
      else window.localStorage.setItem(pendingKeyStorageKey(), String(keyShift));
    } catch {
      // localStorage 不可用时只保留内存状态
    }
  }

  function loadAppliedSpans(): AppliedSpan[] {
    try {
      const raw = window.localStorage.getItem(appliedStorageKey());
      if (!raw) return [];
      const list = JSON.parse(raw) as unknown;
      if (!Array.isArray(list)) return [];
      return list.flatMap((item) => {
        if (!item || typeof item !== 'object') return [];
        const span = item as Record<string, unknown>;
        if (typeof span.h !== 'string' || !Number.isFinite(Number(span.a)) || !Number.isFinite(Number(span.b))) return [];
        return [{ h: span.h, a: Number(span.a), b: Number(span.b) }];
      });
    } catch {
      return [];
    }
  }

  function saveAppliedSpans(spans: AppliedSpan[]): void {
    try {
      window.localStorage.setItem(appliedStorageKey(), JSON.stringify(spans));
    } catch {
      // localStorage 不可用 / 已满时只保留内存记录
    }
  }

  /** 当前编辑片段：ops 的指纹 + 帧区间；旧会话没有 ops 时用 raw 与编辑曲线的差异段。 */
  function currentEditSpans(): AppliedSpan[] {
    if (history.present.length) {
      return history.present
        .filter((op) => op.kind !== 'cut' && op.kind !== 'join')
        .map((op) => ({ h: hashText(JSON.stringify(op)), a: op.a, b: op.b }));
    }
    if (!legacyEdited) return [];
    const spans: AppliedSpan[] = [];
    const count = Math.max(rawF0.length, baseF0.length);
    let start = -1;
    for (let i = 0; i <= count; i += 1) {
      const differs = i < count && Math.abs((rawF0[i] ?? 0) - (baseF0[i] ?? 0)) > 0.01;
      if (differs && start < 0) start = i;
      if (!differs && start >= 0) {
        spans.push({ h: `legacy:${start}:${i}`, a: start, b: i });
        start = -1;
      }
    }
    return spans;
  }

  /** 对比「当前编辑」与「上次已重跑」的片段（多重集差异）：新增 / 改过 / 被撤销的片段都算改动。 */
  function diffSpans(current: AppliedSpan[], applied: AppliedSpan[]): AppliedSpan[] {
    const counts = new Map<string, number>();
    for (const span of applied) counts.set(span.h, (counts.get(span.h) ?? 0) + 1);
    const changed: AppliedSpan[] = [];
    for (const span of current) {
      const left = counts.get(span.h) ?? 0;
      if (left > 0) counts.set(span.h, left - 1);
      else changed.push(span);
    }
    for (const span of applied) {
      const left = counts.get(span.h) ?? 0;
      if (left > 0) {
        counts.set(span.h, left - 1);
        changed.push(span);
      }
    }
    return changed;
  }

  /** 帧区间 → 秒区间：左右各补 0.3 秒，间隙小于 0.5 秒的合并，最短 0.05 秒。 */
  function spansToRanges(spans: AppliedSpan[]): Array<{ a: number; b: number }> {
    if (!data || !spans.length) return [];
    const fps = frameRate() || 100;
    const duration = data.durationSec;
    const pad = 0.3;
    const list = spans
      .map((span) => ({
        a: Math.max(0, span.a / fps - pad),
        b: Math.min(duration, span.b / fps + pad),
      }))
      .filter((range) => range.b - range.a >= 0.05)
      .sort((x, y) => x.a - y.a);
    const merged: Array<{ a: number; b: number }> = [];
    for (const range of list) {
      const last = merged[merged.length - 1];
      if (last && range.a <= last.b + 0.5) last.b = Math.max(last.b, range.b);
      else merged.push({ ...range });
    }
    return merged.filter((range) => range.b - range.a >= 0.05);
  }

  /** 当前成品里实际混进去的伴奏移调（相对会话伴奏分轨）；旧成品没记录时按它的变调与自动定调推算。 */
  function appliedAccShift(): number {
    const outs = data?.outputs ?? [];
    const workingPath = data?.session.workingOutput || '';
    const work = outs.find((item) => item.path === workingPath) ?? outs[outs.length - 1];
    if (work && typeof work.accShift === 'number' && Number.isFinite(work.accShift)) {
      return clampAccShift(work.accShift);
    }
    const pitch = work && typeof work.pitch === 'number' && Number.isFinite(work.pitch)
      ? Math.round(work.pitch)
      : Math.round(Number(data?.session.defaults?.pitch ?? data?.singable?.shift ?? 0) || 0);
    return backingShiftSemis(pitch) - (data?.session.autoKey?.backingShift ?? 0);
  }

  /** 当前还需要重跑的内容：音高改动片段 / 换音色 / 改变调 / 伴奏移调。 */
  function pendingSummary(): PendingChanges {
    const appliedVoice = data?.session?.engine?.voice || data?.session?.voice || '';
    const cache = pendingSummaryCache;
    if (cache
      && cache.present === history.present
      && cache.legacy === legacyEdited
      && cache.applied === appliedSpans
      && cache.keyShift === keyShift
      && cache.appliedShift === appliedShift
      && cache.voice === selectedVoice
      && cache.appliedVoice === appliedVoice
      && cache.accManual === accManual
      && cache.data === data) {
      return cache.result;
    }
    const voiceChanged = Boolean(data && selectedVoice) && selectedVoice !== appliedVoice;
    const keyChanged = Boolean(data) && keyShift !== appliedShift;
    const accChanged = Boolean(data)
      && data?.session.mix?.withBgm !== false
      && accompShift() !== appliedAccShift();
    const currentSpans = data ? currentEditSpans() : [];
    const changed = diffSpans(currentSpans, appliedSpans);
    const ranges = spansToRanges(changed);
    const opsPending = changed.length > 0;
    const result: PendingChanges = {
      ranges,
      voiceChanged,
      keyChanged,
      accChanged,
      opsPending,
      hasAny: voiceChanged || keyChanged || accChanged || ranges.length > 0,
    };
    pendingSummaryCache = {
      present: history.present,
      legacy: legacyEdited,
      applied: appliedSpans,
      keyShift,
      appliedShift,
      voice: selectedVoice,
      appliedVoice,
      accManual,
      data,
      result,
    };
    return result;
  }

  function rememberAppliedSpans(): void {
    const spans = currentEditSpans();
    appliedSpans = spans;
    saveAppliedSpans(spans);
  }

  /** 给结果编辑抽屉的当前选区（秒）；太短视作没有选区。 */
  function getSelectionSec(): { a: number; b: number } | null {
    if (!selection || !data) return null;
    const a = clampTime(Math.min(selection.a, selection.b));
    const b = clampTime(Math.max(selection.a, selection.b));
    if (b - a < 0.05) return null;
    return { a, b };
  }

  /** 从体检跑调区间 / 段落网格跳转：在画布上选中并缩放到该段。 */
  function selectRangeSec(a: number, b: number): void {
    if (!data) return;
    const from = clampTime(Math.min(a, b));
    const to = clampTime(Math.max(a, b));
    selection = { a: from, b: Math.max(from, to), lo: MIDI_LO, hi: MIDI_HI };
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    const p = plot();
    const pad = Math.max(0.15, (to - from) * 0.06);
    vp = clampViewport({ ...currentViewport(), t0: from - pad, t1: to + pad }, data.durationSec, p.h);
    playheadSec = from;
    showPlayhead = true;
    syncActions();
    redraw();
  }

  /** 结果编辑抽屉刷新了会话：只更新成品 / 段落相关数据，不重置音高编辑状态与视口。 */
  function applyResultSession(fileList: MixerResultFile[], nextSession: MixerResultSession): void {
    const nextList = Array.isArray(fileList) ? fileList : [];
    const sig = (list: MixerResultFile[]): string => list
      .map((f) => `${f.kind}:${f.index}:${f.path}:${f.at}:${f.bytes}:${f.working ? 1 : 0}:${f.prev ? 1 : 0}`)
      .join('|');
    // 成品被覆盖/删除/另存后，解码缓存里按序号存的旧音频要清掉，不能再用旧版本播放。
    if (sig(outputFiles) !== sig(nextList)) preview?.forget('mix:');
    outputFiles = nextList;
    if (!data) return;
    if (pickedResultFile && !outputFiles.some((file) => file.path === pickedResultFile!.path)) {
      pickedResultFile = null;
    }
    data = {
      ...data,
      session: {
        ...data.session,
        mix: (nextSession.mix ?? data.session.mix) as Record<string, unknown>,
        ...(typeof nextSession.workingOutput === 'string' ? { workingOutput: nextSession.workingOutput } : {}),
        updatedAt: nextSession.updatedAt ?? data.session.updatedAt,
      },
      outputs: Array.isArray(nextSession.outputs) ? nextSession.outputs : data.outputs,
      masters: Array.isArray(nextSession.masters) ? nextSession.masters : data.masters,
    };
    if (!pickedResultFile) {
      const outputs = data.outputs ?? [];
      const lastIndex = outputs.length - 1;
      pickedResultFile = outputFiles.find((file) => file.kind === 'output' && file.working)
        ?? outputFiles.find((file) => file.kind === 'output' && file.index === lastIndex)
        ?? null;
    }
    syncActions();
    refreshStatus();
    renderSidebar();
    redraw();
  }

  /** 取某个成品自己的曲线快照（.ops.json）；null 表示旧成品没有快照。 */
  async function loadOutputOps(path: string): Promise<EditOp[] | null> {
    try {
      const res = await ctx.invoke<{ ops?: EditOp[] | null }>('outputOps', [sessionId, path]);
      return Array.isArray(res?.ops) ? normalizeOps(res.ops) : null;
    } catch {
      return null;
    }
  }

  /**
   * 把画布切到所选成品自己的曲线快照（每个成品像独立工程），同时写回会话工作曲线，
   * 保证后续重跑（读 out/f0-edit.csv）跟画布一致。没有快照的旧成品保持当前曲线。
   */
  async function restoreOutputCurve(ops: EditOp[]): Promise<void> {
    if (!data || disposed) return;
    if (JSON.stringify(history.present) === JSON.stringify(ops)) {
      savedOps = ops;
      legacyEdited = false;
      saveState = 'saved';
      saveError = '';
      syncActions();
      return;
    }
    history = createHistory(ops);
    previewShift = null;
    tune = null;
    pendingSummaryCache = null;
    rebuildTarget();
    const target = targetF0.slice();
    saveState = 'saving';
    saveError = '';
    syncActions();
    refreshStatus();
    redraw();
    try {
      // 不带 snapshot 标记：目标成品自己的快照就是这份 ops，只需写会话工作曲线。
      if (ops.length === 0) await ctx.invoke('saveF0Edit', [sessionId, { clear: true }]);
      else await ctx.invoke('saveF0Edit', [sessionId, { f0: target, ops }]);
      if (disposed) return;
      savedOps = ops;
      legacyEdited = false;
      saveState = 'saved';
      if (data) data = { ...data, edited: ops.length > 0 };
    } catch (err) {
      if (disposed) return;
      saveState = 'failed';
      saveError = err instanceof Error ? err.message : String(err);
    }
    refreshStatus();
    syncActions();
  }

  /**
   * 切到某个成品时，把左上角变调切到该成品记录的实际变调；用户主动点选时再恢复该成品自己的曲线快照。
   * appliedShift 只表示会话 conv.wav 当前真正用着的变调，不跟着成品改：否则点回旧成品后
   * 重跑会被误判成「没改变调」，只局部重跑一小段，其余部分仍是旧变调。
   */
  async function applyOutputPitch(
    file: MixerResultFile | null, restoreCurve = false, seq?: number,
  ): Promise<void> {
    if (!data || !file) return;
    if (typeof file.pitch === 'number' && Number.isFinite(file.pitch)) {
      const pitch = Math.max(-24, Math.min(24, Math.round(file.pitch)));
      // 后台刷新同步时，若用户已有未写入的待重跑变调（keyShift ≠ appliedShift）不去覆盖它；
      // 只有用户主动点选成品才把目标变调切到该成品记录的变调。
      if (pitch !== keyShift && (restoreCurve || keyShift === appliedShift)) {
        keyShift = pitch;
        writePendingKey();
        phraseCache = null;
        if (playing && mode !== 'mix') stopPlayback();
        if (data.singable) data = { ...data, singable: shiftedSingable(data.singable) };
        syncKeyBox();
        syncAccBox();
        results?.setKeyShift(keyShift);
        syncActions();
        updateBandLegend();
        refreshStatus();
        redraw();
      }
    }
    if (!restoreCurve) return;
    const ops = await loadOutputOps(file.path);
    if (disposed || !data || (seq !== undefined && seq !== outputCurveSeq)) return;
    if (ops) await restoreOutputCurve(ops);
  }

  /**
   * 用户主动选中某条成品（独立工程语义）：
   * 先把当前编辑落盘（自动保存会同步到当前成品快照），再切「当前成品」并恢复目标成品自己的曲线与变调。
   */
  async function pickOutputForUser(file: MixerResultFile): Promise<void> {
    const seq = (outputCurveSeq += 1);
    await flushSave();
    if (disposed || seq !== outputCurveSeq) return;
    if (file.kind === 'output') await switchWorkingOutput(file.path);
    if (disposed || seq !== outputCurveSeq) return;
    await applyOutputPitch(file, true, seq);
    if (disposed) return;
    renderSidebar();
    syncActions();
  }

  /** 把某条混音成品设为「当前成品」（后端持久化）；之后重跑 / 重混 / 选段重跑覆盖它。 */
  async function switchWorkingOutput(path: string): Promise<void> {
    // 任务进行中不切当前成品：后端任务用的是启动时读到的会话快照，中途切指针会被写回盖掉。
    if (!data || !path || rerunBusy || coverBusy || mixBusy || deletingOutput) return;
    const cur = outputList().find((file) => file.path === path);
    if (!cur || cur.working) return;
    outputFiles = outputFiles.map((file) => file.kind === 'output'
      ? (file.path === path ? { ...file, working: true } : (file.working ? { ...file, working: false } : file))
      : file);
    renderSidebar();
    syncActions();
    try {
      const res = await ctx.invoke<{ session?: MixerResultSession; files?: MixerResultFile[] }>('outputWorking', [sessionId, path]);
      if (disposed || !res?.files || !res?.session) return;
      applyResultSession(res.files, res.session);
    } catch { /* 写失败不影响本次试听与编辑；下次重跑仍按原当前成品覆盖 */ }
  }

  function chooseResultOutput(file: MixerResultFile, userPick = false): void {
    if (userPick && (rerunBusy || coverBusy || mixBusy || deletingOutput)) return;
    const same = pickedResultFile?.path === file.path && pickedResultFile?.kind === file.kind;
    pickedResultFile = file;
    if (!outputFiles.some((item) => item.path === file.path)) outputFiles = [...outputFiles, file];
    if (userPick) {
      // 重复点同一条成品不重载（保护内存里还没落盘的编辑）；切到另一条才切当前成品并恢复它的曲线。
      if (!same) void pickOutputForUser(file);
      else if (file.kind === 'output') void switchWorkingOutput(file.path);
    } else if (!same) {
      // 后台刷新同步成品时不动曲线（避免覆盖正在编辑的工作曲线），只按需同步变调。
      void applyOutputPitch(file, false);
    }
    renderSidebar();
  }

  /** 成品页签「试听」：切到成品模式并从开头播放所选版本。 */
  function playResultFile(file: MixerResultFile): void {
    if (rerunBusy || coverBusy || mixBusy || deletingOutput) return;
    const same = pickedResultFile?.path === file.path && pickedResultFile?.kind === file.kind;
    pickedResultFile = file;
    if (!same) void pickOutputForUser(file);
    else if (file.kind === 'output') void switchWorkingOutput(file.path);
    abSide = 'B';
    if (playing) stopPlayback();
    mode = 'mix';
    syncActions();
    void startPlayback(0);
  }

  // ── 成品：当前 / 上一版 / A/B 对比选择 / 删除 ───────────────────────────
  function outputList(): MixerResultFile[] {
    return outputFiles.filter((file) => file.kind === 'output');
  }

  function outputNum(file: MixerResultFile): number {
    return typeof file.num === 'number' && Number.isFinite(file.num) ? file.num : file.index + 1;
  }

  function compareStorageKey(): string {
    return `rvc-mixer-compare:${sessionId}`;
  }

  function loadCompare(): void {
    compareA = '';
    compareB = '';
    try {
      const raw = window.localStorage.getItem(compareStorageKey());
      if (!raw) return;
      const parsed = JSON.parse(raw) as { a?: unknown; b?: unknown };
      compareA = typeof parsed?.a === 'string' ? parsed.a : '';
      compareB = typeof parsed?.b === 'string' ? parsed.b : '';
    } catch { /* localStorage 不可用时用默认 */ }
  }

  function saveCompare(): void {
    try {
      window.localStorage.setItem(compareStorageKey(), JSON.stringify({ a: compareA, b: compareB }));
    } catch { /* ignore */ }
  }

  function setCompare(side: 'a' | 'b', value: string): void {
    if (side === 'a') compareA = value;
    else compareB = value;
    saveCompare();
    syncCompareControls();
    syncActions();
    if (playing && mode === 'mix') {
      const at = preview?.playing ? preview.time : playheadSec;
      void startPlayback(at, true);
    }
  }

  /** B（默认当前成品；可选会话里任意成品）。 */
  function compareBFile(): MixerResultFile | null {
    const outs = outputList();
    if (!outs.length) return null;
    if (compareB) {
      const hit = outs.find((file) => file.path === compareB);
      if (hit) return hit;
    }
    const work = outs.find((file) => file.working);
    if (work) return work;
    if (pickedResultFile?.kind === 'output') {
      const hit = outs.find((file) => file.path === pickedResultFile!.path);
      if (hit) return hit;
    }
    // 旧后端没有 working 标记时退回最新一条成品。
    return [...outs].sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0] ?? null;
  }

  /** A（默认 B 的上一版 .prev；没有 .prev 就退回最新的其他成品）；null 表示没有可对比版本。 */
  function compareAFile(b: MixerResultFile | null): { file: MixerResultFile; prev: boolean } | null {
    if (!b) return null;
    const outs = outputList();
    if (compareA && compareA !== 'prev') {
      const hit = outs.find((file) => file.path === compareA && file.path !== b.path);
      if (hit) return { file: hit, prev: false };
    }
    if (b.prev) return { file: b, prev: true };
    const others = outs.filter((file) => file.path !== b.path).sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
    return others[0] ? { file: others[0], prev: false } : null;
  }

  /** 刷新 A/B 下拉选项：B 列全部成品；A 列「上一版」+ 除 B 外的其他成品，无上一版时按钮置灰。 */
  function syncCompareControls(): void {
    const outs = outputList();
    compareBar.hidden = outs.length < 1;
    const b = compareBFile();
    const bPath = b?.path ?? '';
    const labelOf = (file: MixerResultFile): string => `${file.working ? `${t.mixerWorkingTag} · ` : ''}#${outputNum(file)} · ${t.outputKindMix}`;
    compareBSel.textContent = '';
    for (const file of outs) {
      const opt = document.createElement('option');
      opt.value = file.path;
      opt.textContent = labelOf(file);
      compareBSel.append(opt);
    }
    compareBSel.value = bPath;
    compareBSel.disabled = outs.length < 1;
    compareASel.textContent = '';
    const prevOpt = document.createElement('option');
    prevOpt.value = 'prev';
    prevOpt.textContent = t.mixerAbPrev;
    prevOpt.disabled = !b?.prev;
    compareASel.append(prevOpt);
    for (const file of outs) {
      if (file.path === bPath) continue;
      const opt = document.createElement('option');
      opt.value = file.path;
      opt.textContent = labelOf(file);
      compareASel.append(opt);
    }
    const bPrev = Boolean(b?.prev);
    const otherPaths = outs.filter((file) => file.path !== bPath).map((file) => file.path);
    let shownA: string;
    if (compareA && compareA !== 'prev') shownA = otherPaths.includes(compareA) ? compareA : '';
    else if (compareA === 'prev') shownA = bPrev ? 'prev' : '';
    else shownA = '';
    if (!shownA) {
      if (bPrev) shownA = 'prev';
      else {
        const latestOther = [...outs].filter((file) => file.path !== bPath)
          .sort((x, y) => Date.parse(y.at) - Date.parse(x.at))[0]?.path ?? '';
        shownA = latestOther;
      }
    }
    if (!shownA) {
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '—';
      compareASel.append(blank);
      shownA = '';
    }
    compareASel.value = shownA;
    compareASel.disabled = !compareAFile(b);
  }

  /** 侧栏「另存为成品」：复制当前成品为新编号副本，并把当前切到新副本。 */
  async function saveCurrentAsOutput(): Promise<void> {
    if (!data || deletingOutput) return;
    if (!outputFiles.some((file) => file.kind === 'output')) return;
    try {
      await ctx.invoke('outputSaveAs', [sessionId]);
      if (disposed) return;
      await results?.refresh();
      if (disposed) return;
      const copy = outputFiles.find((file) => file.kind === 'output' && file.working);
      if (copy) {
        pickedResultFile = copy;
        await applyOutputPitch(copy, true);
        results?.selectOutput(copy.path);
      }
      if (disposed) return;
      renderSidebar();
      syncActions();
      setStatus(t.mixerOutputSaveAsDone(copy ? `#${outputNum(copy)}` : ''));
    } catch (err) {
      if (!disposed) setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function deleteOutputFile(file: MixerResultFile): Promise<void> {
    if (!data || deletingOutput) return;
    deletingOutput = true;
    try {
      if (playing) stopPlayback();
      await ctx.invoke('outputDelete', [sessionId, file.kind, file.path]);
      if (disposed) return;
      preview?.forget('mix:');
      await results?.refresh();
      if (disposed) return;
      renderSidebar();
      syncActions();
      const num = outputNum(file);
      const kindLabel = file.kind === 'master' ? t.outputKindMaster : t.outputKindMix;
      setStatus(t.mixerOutputDeleted(`${kindLabel} #${num}`));
    } catch (err) {
      if (!disposed) setStatus(err instanceof Error ? err.message : String(err), true);
    } finally {
      deletingOutput = false;
      if (!disposed) renderSidebar();
    }
  }

  async function armDeleteOutput(file: MixerResultFile): Promise<void> {
    if (deletingOutput) return;
    if (deleteArmPath === file.path) {
      deleteArmPath = '';
      if (deleteArmTimer) {
        window.clearTimeout(deleteArmTimer);
        deleteArmTimer = 0;
      }
      await deleteOutputFile(file);
      return;
    }
    deleteArmPath = file.path;
    if (deleteArmTimer) window.clearTimeout(deleteArmTimer);
    deleteArmTimer = window.setTimeout(() => {
      deleteArmTimer = 0;
      if (deleteArmPath === file.path) {
        deleteArmPath = '';
        if (!disposed) renderSidebar();
      }
    }, 3000);
    renderSidebar();
  }

  // ── 左侧栏：会话 / 成品 / 混音参数 / 翻唱库 ─────────────────────────────
  function toggleSidebar(): void {
    sidebarCollapsed = !sidebarCollapsed;
    applySidebar();
  }

  function applySidebar(): void {
    // 即使还没选会话，左侧栏也要能展开用来选「最近翻唱」和播放翻唱库。
    const open = !sidebarCollapsed;
    side.classList.toggle('is-open', open);
    work.classList.toggle('is-sidebar-hidden', sidebarCollapsed);
    sideCollapseBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    sideOpenBtn.hidden = !sidebarCollapsed;
  }

  function sideFold(key: string, title: string, bodyEl: HTMLElement, open: boolean): HTMLElement {
    const fold = document.createElement('details');
    fold.className = 'rvc-mixer-fold';
    const memoKey = `mixerSide:${key}`;
    fold.open = Boolean(ctx.memo.get(memoKey, open));
    fold.addEventListener('toggle', () => { ctx.memo.set(memoKey, fold.open); });
    const summary = document.createElement('summary');
    summary.textContent = title;
    summary.title = title;
    fold.append(summary, bodyEl);
    return fold;
  }

  function sideNumber(
    label: string, value: number, min: number, max: number, step: number,
    title: string, onChange: (value: number) => void,
  ): HTMLElement {
    const wrap = ui.h('label', 'rvc-mixer-side-field');
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'rvc-mixer-side-num';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(Number.isFinite(value) ? value : 0);
    input.title = title;
    input.addEventListener('input', () => {
      const n = Number(input.value);
      if (Number.isFinite(n)) onChange(n);
    });
    wrap.append(ui.h('span', null, label), input);
    return wrap;
  }

  /** 侧栏滑杆（试听伴奏音量）：拖动时即时回调，不在拖动中重建侧栏；已填轨道按比例自绘。 */
  function sideSlider(
    label: string, value: number, min: number, max: number, step: number,
    title: string, onInput: (value: number) => void,
  ): HTMLElement {
    const wrap = ui.h('label', 'rvc-mixer-side-field rvc-mixer-side-slider');
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'rvc-mixer-range';
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.title = title;
    input.setAttribute('aria-label', label);
    const safe = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
    input.value = String(safe);
    const out = ui.h('b', 'rvc-mixer-side-slider-val', safe.toFixed(2));
    const paint = (v: number): void => {
      const pct = max > min ? Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100)) : 0;
      input.style.setProperty('--rvc-mix-pct', `${pct.toFixed(1)}%`);
    };
    paint(safe);
    input.addEventListener('input', () => {
      const n = Number(input.value);
      if (!Number.isFinite(n)) return;
      out.textContent = n.toFixed(2);
      paint(n);
      onInput(n);
    });
    const head = ui.h('span', 'rvc-mixer-side-slider-head');
    head.append(ui.h('span', null, label), out);
    wrap.append(head, input);
    return wrap;
  }

  function sideSelect(
    label: string, options: Array<[string, string]>, value: string, title: string,
    onChange: (value: string) => void,
  ): HTMLElement {
    const wrap = ui.h('label', 'rvc-mixer-side-field');
    const select = document.createElement('select');
    select.className = 'rvc-mixer-side-select';
    select.title = title;
    for (const [val, text] of options) {
      const option = document.createElement('option');
      option.value = val;
      option.textContent = text;
      select.append(option);
    }
    select.value = value;
    select.addEventListener('change', () => onChange(select.value));
    wrap.append(ui.h('span', null, label), select);
    return wrap;
  }

  function sideToggle(
    label: string, checked: boolean, title: string, onChange: (checked: boolean) => void,
  ): HTMLElement {
    const wrap = ui.h('label', 'rvc-mixer-side-check');
    wrap.title = title;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = checked;
    input.title = title;
    input.addEventListener('change', () => onChange(input.checked));
    wrap.append(input, ui.h('span', null, label));
    return wrap;
  }

  function resetMixForm(): void {
    const mix = (data?.session?.mix ?? {}) as Record<string, unknown>;
    const num = (key: string, fallback: number): number => {
      const value = Number(mix[key]);
      return Number.isFinite(value) ? value : fallback;
    };
    mixForm.vocalGainDb = num('vocalGainDb', 0);
    mixForm.instGainDb = num('instGainDb', 0);
    mixForm.fadeInSec = num('fadeInSec', 0);
    mixForm.fadeOutSec = num('fadeOutSec', 0);
    mixForm.backGain = num('backGain', 0.4);
    mixForm.dereverbStrength = num('dereverbStrength', 0.6);
    mixForm.clipMode = mix.clipMode === 'scale' ? 'scale' : 'limit';
    mixForm.withBgm = mix.withBgm !== false;
    const outputs = data?.outputs ?? [];
    const latest = outputs[outputs.length - 1];
    mixForm.format = latest && latest.format === 'mp3' ? 'mp3' : 'wav';
    const defaults = data?.session?.defaults ?? {};
    const ir = Number(defaults.indexRate);
    inferForm.indexRate = Number.isFinite(ir) ? ir : 0.3;
    const prot = Number(defaults.protect);
    inferForm.protect = Number.isFinite(prot) ? Math.round(Math.min(1, Math.max(0, prot)) * 100) : 33;
    if (defaults.chunkMode === 'fixed' || defaults.chunkMode === 'full' || defaults.chunkMode === 'silence') {
      sepForm.chunkMode = defaults.chunkMode;
    }
  }

  // ── 翻唱参数 / 输入与分离层 ─────────────────────────────────────────────
  function persistSideToggles(): void {
    void ctx.invoke('coverToggles', [{
      breathGuard: sepForm.breathGuard,
      highGuard: sepForm.highGuard,
      f0OctaveFix: sepForm.f0OctaveFix,
      highRescue: sepForm.highRescue,
      splitLead: sepForm.splitLead,
      dereverb: sepForm.dereverb,
      pitchMode: sepForm.autoKey ? 'auto' : 'manual',
      keepSource: sepForm.keepSource,
      saveToLibrary: sepForm.toLibrary,
    }]).catch(() => undefined);
  }

  function scheduleSepPoll(): void {
    if (sepPollTimer || disposed) return;
    sepPollTimer = window.setTimeout(() => {
      sepPollTimer = 0;
      if (!disposed) void refreshMixerState();
    }, 1500);
  }

  async function refreshMixerState(): Promise<void> {
    try {
      const st = await ctx.invoke<NonNullable<typeof mixerState>>('state');
      if (disposed || !st) return;
      mixerState = st;
      if (!sepInited && st.defaults) {
        sepInited = true;
        const d = st.defaults;
        sepForm.high = st.highSeparator === true;
        sepForm.splitLead = d.splitLead === true;
        sepForm.dereverb = d.dereverb === true;
        sepForm.autoKey = d.pitchMode === 'auto' || (d.pitchMode === undefined && d.autoKey === true);
        const bg = Number(d.backGain);
        sepForm.backGain = Number.isFinite(bg) ? Math.min(1, Math.max(0, bg)) : 0.4;
        const ds = Number(d.dereverbStrength);
        sepForm.dereverbStrength = Number.isFinite(ds) ? Math.min(1, Math.max(0, ds)) : 0.6;
        // 长音频模式优先用会话自己的默认值（load 里 resetMixForm 已读入），只在还没会话时兜底。
        if (!data) sepForm.chunkMode = d.chunkMode === 'fixed' || d.chunkMode === 'full' ? d.chunkMode : 'silence';
        sepForm.breathGuard = d.breathGuard === true;
        sepForm.highGuard = d.highGuard === true;
        sepForm.f0OctaveFix = d.f0OctaveFix === true;
        sepForm.highRescue = d.highRescue === true;
        sepForm.keepSource = d.keepSource !== false;
        sepForm.toLibrary = d.saveToLibrary === true;
      } else {
        sepForm.high = st.highSeparator === true;
      }
      if (st.melband?.phase === 'working') scheduleSepPoll();
      maybeAutoMeasure();
      renderSidebar();
    } catch {
      // state 读不到不影响调音台其它功能
    }
  }

  async function setSepTier(high: boolean): Promise<void> {
    const prev = sepForm.high;
    sepForm.high = high;
    renderSidebar();
    try {
      await ctx.setConfig('world:rvc:service', { 'worlds.rvc.highSeparator': high });
      if (mixerState) mixerState.highSeparator = high;
      if (high) {
        setStatus(t.sepDownloading(0));
        try {
          await ctx.invoke('downloadSeparator');
        } catch (err) {
          setStatus(err instanceof Error ? err.message : String(err), true);
        }
        void refreshMixerState();
      }
    } catch (err) {
      sepForm.high = prev;
      setStatus(err instanceof Error ? err.message : String(err), true);
      renderSidebar();
    }
  }

  async function pickSource(): Promise<void> {
    try {
      const path = await ctx.pickPath({ kind: 'file', title: t.filePick });
      if (!path || disposed) return;
      inputState.pickedPath = path;
      inputState.pickedName = path.split(/[\\/]/).pop() || path;
      renderSidebar();
    } catch (err) {
      if (!disposed) setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  function stopCandAudio(): void {
    candAudioEl.pause();
    candAudioEl.removeAttribute('src');
    if (inputState.previewUrl) {
      URL.revokeObjectURL(inputState.previewUrl);
      inputState.previewUrl = '';
    }
    inputState.previewId = '';
    inputState.previewBusy = '';
  }
  candAudioEl.addEventListener('ended', () => {
    if (disposed) return;
    stopCandAudio();
    renderSidebar();
  });

  async function searchBili(): Promise<void> {
    const query = sepForm.biliQuery.trim();
    if (!query) {
      inputState.line = t.biliNeedSong;
      inputState.lineBad = true;
      setStatus(t.biliNeedSong, true);
      renderSidebar();
      return;
    }
    stopCandAudio();
    inputState.searching = true;
    inputState.lineBad = false;
    inputState.line = t.biliSearching;
    inputState.candidates = [];
    renderSidebar();
    try {
      const r = await ctx.invoke<{
        confident?: boolean; reason?: string; candidates?: MixerCand[]; skippedOverlong?: number;
      }>('biliSearch', [query]);
      if (disposed) return;
      const list = Array.isArray(r?.candidates) ? r.candidates : [];
      inputState.candidates = list;
      const skipped = r?.skippedOverlong ? ` ${t.biliSkippedOverlong(r.skippedOverlong)}` : '';
      if (!list.length) {
        inputState.line = `${t.biliNoResult}${skipped}`;
        inputState.lineBad = true;
      } else {
        inputState.line = `${r?.confident ? t.biliPickOne : t.biliLowConfidence(r?.reason || '')}${skipped}`;
        inputState.lineBad = !r?.confident;
      }
    } catch (err) {
      if (disposed) return;
      inputState.line = err instanceof Error ? err.message : String(err);
      inputState.lineBad = true;
    } finally {
      if (!disposed) {
        inputState.searching = false;
        renderSidebar();
      }
    }
  }

  function candKey(cand: MixerCand): string {
    return `${cand.bvid}|${cand.cid ?? ''}|${cand.p ?? ''}`;
  }

  async function previewCand(cand: MixerCand): Promise<void> {
    const key = candKey(cand);
    if (inputState.previewId === key) {
      stopCandAudio();
      renderSidebar();
      return;
    }
    stopCandAudio();
    inputState.previewBusy = key;
    inputState.lineBad = false;
    inputState.line = t.biliPreviewLoading(cand.title);
    renderSidebar();
    try {
      const blob = await ctx.invokeBinary('biliPreview', [cand]);
      if (disposed) return;
      const url = URL.createObjectURL(blob);
      inputState.previewUrl = url;
      inputState.previewId = key;
      inputState.previewBusy = '';
      inputState.line = t.biliPreviewing(cand.title);
      candAudioEl.src = url;
      renderSidebar();
      await candAudioEl.play();
    } catch (err) {
      if (disposed) return;
      stopCandAudio();
      inputState.line = err instanceof Error ? err.message : String(err);
      inputState.lineBad = true;
      renderSidebar();
    }
  }

  /** 重新分离翻唱 / B 站翻唱的请求参数：与翻唱页 currentParams 对齐。 */
  function buildCoverArgs(useSourcePath: boolean): Record<string, unknown> {
    const args: Record<string, unknown> = {
      voice: selectedVoice || '',
      pitch: keyShift,
      indexRate: inferForm.indexRate,
      protect: inferForm.protect / 100,
      vocalGain: mixForm.vocalGainDb,
      format: mixForm.format,
      clipMode: mixForm.clipMode,
      chunkMode: sepForm.chunkMode,
      keepSource: sepForm.keepSource,
      toLibrary: sepForm.toLibrary,
      withBgm: mixForm.withBgm,
      splitLead: sepForm.splitLead,
      dereverb: sepForm.dereverb,
      autoKey: sepForm.autoKey,
      backGain: sepForm.backGain,
      dereverbStrength: sepForm.dereverbStrength,
      breathGuard: sepForm.breathGuard,
      highGuard: sepForm.highGuard,
      f0OctaveFix: sepForm.f0OctaveFix,
      highRescue: sepForm.highRescue,
    };
    if (useSourcePath) args.path = inputState.pickedPath;
    else args.sessionId = sessionId;
    return args;
  }

  async function runCoverTask(
    busyLabel: string,
    launch: () => Promise<{ job?: { at?: number } }>,
  ): Promise<void> {
    if (coverBusy || disposed) return;
    coverBusy = true;
    if (playing) stopPlayback();
    stopCandAudio();
    renderSidebar();
    syncActions();
    try {
      await ensureMixerEngine();
      if (disposed) return;
      setBusy(busyLabel);
      setStatus(busyLabel);
      const started = await launch();
      const done = await waitMixerJob(started?.job?.at ?? 0);
      if (disposed) return;
      if (!done.ok) throw new Error(done.error || t.mixerJobTimeout);
      const newId = done.state?.lastCover?.sessionId || '';
      if (newId && newId !== sessionId) {
        await switchSession(newId);
        if (disposed) return;
      } else {
        await load();
        if (disposed) return;
      }
      const sepNote = done.state?.lastCover?.separatorNote;
      const coverDone = sepNote ? `${t.mixerSideCoverDone} · ${sepNote}` : t.mixerSideCoverDone;
      setStatus(coverDone);
      showToast(coverDone);
    } catch (err) {
      if (!disposed) {
        const why = t.mixerSideCoverFailed(err instanceof Error ? err.message : String(err));
        setStatus(why, true);
        showToast(why, true);
      }
    } finally {
      coverBusy = false;
      if (!disposed) {
        setBusy('');
        renderSidebar();
        syncActions();
        void refreshSessions();
      }
    }
  }

  /** 用当前原声（已选本地文件或会话保存的原声副本）重新分离、变声、混音；新建会话并切过去。 */
  async function runFullCover(): Promise<void> {
    if (coverBusy || rerunBusy || mixBusy) return;
    if (!selectedVoice) {
      setStatus(t.mixerRerunFailed(t.mixerRerunNoVoices), true);
      return;
    }
    if (mixerState?.uvr5 === false) {
      setStatus(t.coverNeedsUvr, true);
      return;
    }
    const hasPicked = Boolean(inputState.pickedPath);
    if (!hasPicked && !data?.session?.source?.file) {
      setStatus(t.mixerSideNoSource, true);
      return;
    }
    const name = hasPicked
      ? inputState.pickedName
      : (data?.session?.source?.name || `session.${data?.session?.source?.format || 'wav'}`);
    await runCoverTask(t.mixerSideFullCoverBusy, () => ctx.invoke<{ job?: { at?: number } }>('cover', [
      name, '', buildCoverArgs(hasPicked),
    ]));
  }

  async function runBiliCover(cand: MixerCand): Promise<void> {
    if (coverBusy || rerunBusy || mixBusy) return;
    if (!selectedVoice) {
      setStatus(t.mixerRerunFailed(t.mixerRerunNoVoices), true);
      return;
    }
    if (mixerState?.uvr5 === false) {
      setStatus(t.coverNeedsUvr, true);
      return;
    }
    const query = sepForm.biliQuery.trim() || cand.title;
    mixForm.withBgm = sepForm.biliKind !== 'clean';
    await runCoverTask(t.biliGenerating(cand.title), () => {
      const args = buildCoverArgs(false);
      delete args.sessionId;
      args.candidates = [cand];
      args.title = cand.title;
      return ctx.invoke<{ job?: { at?: number } }>('biliCover', [query, args]);
    });
  }

  function libCurrentEntry(): { id: string; title: string; kind: string; format: string; durationSec: number; voice?: string } | null {
    return libraryEntries.find((entry) => entry.id === libCurrentId) ?? null;
  }

  function paintLibRange(el: HTMLInputElement, ratio: number): void {
    const pct = `${Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0)) * 100}%`;
    el.style.setProperty('--rvc-lib-p', pct);
  }

  /** 同步翻唱库迷你播放器（标题、播放/暂停、进度、时间、音量、列表高亮）。 */
  function syncLibraryPlayer(): void {
    const entry = libCurrentEntry();
    if (!entry) {
      libPlayer.hidden = true;
      for (const el of sideBody.querySelectorAll<HTMLElement>('[data-lib-id]')) {
        el.classList.remove('is-on', 'is-playing');
      }
      return;
    }
    libPlayer.hidden = false;
    const audioDur = Number.isFinite(libAudioEl.duration) && libAudioEl.duration > 0 ? libAudioEl.duration : 0;
    const duration = audioDur || entry.durationSec || 0;
    const current = Math.min(duration, Math.max(0, libAudioEl.currentTime || 0));
    const isPlaying = Boolean(libAudioEl.src) && !libAudioEl.paused && !libAudioEl.ended;
    libTitleEl.textContent = entry.title || entry.id;
    libTitleEl.title = entry.title || entry.id;
    libMetaEl.textContent = [
      (entry.format || 'wav').toUpperCase(),
      duration ? clockTime(duration) : '',
      entry.voice || '',
    ].filter(Boolean).join(' · ');
    libDisc.classList.toggle('is-playing', isPlaying);
    libPlayBtn.textContent = isPlaying ? t.mixerPause : t.mixerPlay;
    libPlayBtn.title = t.mixerSideLibraryTitle(entry.title || entry.id);
    libPrevBtn.disabled = libraryEntries.length <= 1;
    libNextBtn.disabled = libraryEntries.length <= 1;
    libProgress.max = String(Math.max(0, duration));
    if (document.activeElement !== libProgress) libProgress.value = String(current);
    libCurTime.textContent = clockTime(current);
    libTotalTime.textContent = clockTime(duration);
    paintLibRange(libProgress, duration > 0 ? current / duration : 0);
    libVolume.value = String(libVolumeValue);
    paintLibRange(libVolume, libVolumeValue);
    for (const el of sideBody.querySelectorAll<HTMLElement>('[data-lib-id]')) {
      const on = el.dataset.libId === libCurrentId;
      el.classList.toggle('is-on', on);
      el.classList.toggle('is-playing', on && isPlaying);
    }
  }

  function stopLibraryAudio(): void {
    libLoadSeq += 1;
    libAudioEl.pause();
    libAudioEl.removeAttribute('src');
    try { libAudioEl.load(); } catch { /* ignore */ }
    if (libAudioUrl) {
      URL.revokeObjectURL(libAudioUrl);
      libAudioUrl = null;
    }
    libCurrentId = '';
    syncLibraryPlayer();
  }

  async function refreshSessions(): Promise<void> {
    try {
      const res = await ctx.invoke<{ sessions?: typeof sessionList }>('mixerSessions');
      if (disposed) return;
      sessionList = Array.isArray(res?.sessions) ? res.sessions : [];
      renderSidebar();
    } catch {
      // 侧栏会话读不到不影响调音台其它功能
    }
  }

  async function refreshLibrary(): Promise<void> {
    try {
      const res = await ctx.invoke<{ entries?: typeof libraryEntries }>('libraryState');
      if (disposed) return;
      libraryEntries = Array.isArray(res?.entries) ? res.entries : [];
      if (libCurrentId && !libraryEntries.some((entry) => entry.id === libCurrentId)) stopLibraryAudio();
      renderSidebar();
    } catch {
      // 翻唱库读不到不影响调音台其它功能
    }
  }

  /** 播放翻唱库某一条：停掉主试听，取回音频后用播放器播放。 */
  async function playLibraryEntry(entry: { id: string; title: string }): Promise<void> {
    const seq = ++libLoadSeq;
    if (playing) stopPlayback();
    if (libAudioEl.paused === false) libAudioEl.pause();
    libAudioEl.removeAttribute('src');
    if (libAudioUrl) {
      URL.revokeObjectURL(libAudioUrl);
      libAudioUrl = null;
    }
    libCurrentId = entry.id;
    setStatus(t.mixerLibraryLoading(entry.title));
    syncLibraryPlayer();
    try {
      const blob = await ctx.invokeBinary('libraryFile', [entry.id]);
      if (disposed || seq !== libLoadSeq) return;
      libAudioUrl = URL.createObjectURL(blob);
      libAudioEl.src = libAudioUrl;
      libAudioEl.volume = libVolumeValue;
      try { libAudioEl.load(); } catch { /* ignore */ }
      syncLibraryPlayer();
      await libAudioEl.play();
      if (disposed || seq !== libLoadSeq) return;
      syncLibraryPlayer();
    } catch (err) {
      if (disposed || seq !== libLoadSeq) return;
      stopLibraryAudio();
      setStatus(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function toggleLibraryPlay(entry: { id: string; title: string }): Promise<void> {
    if (entry.id === libCurrentId && libAudioEl.src) {
      if (libAudioEl.paused) {
        try {
          await libAudioEl.play();
          if (!disposed) syncLibraryPlayer();
        } catch (err) {
          if (!disposed) setStatus(err instanceof Error ? err.message : String(err), true);
        }
      } else {
        libAudioEl.pause();
        syncLibraryPlayer();
      }
      return;
    }
    await playLibraryEntry(entry);
  }

  async function toggleLibPlayer(): Promise<void> {
    const entry = libCurrentEntry();
    if (!entry) {
      if (libraryEntries[0]) await playLibraryEntry(libraryEntries[0]);
      return;
    }
    if (!libAudioEl.src) {
      await playLibraryEntry(entry);
      return;
    }
    if (libAudioEl.paused) {
      try {
        libAudioEl.volume = libVolumeValue;
        await libAudioEl.play();
        if (!disposed) syncLibraryPlayer();
      } catch (err) {
        if (!disposed) setStatus(err instanceof Error ? err.message : String(err), true);
      }
    } else {
      libAudioEl.pause();
      syncLibraryPlayer();
    }
  }

  async function stepLibrary(delta: number): Promise<void> {
    if (!libraryEntries.length) return;
    const index = libraryEntries.findIndex((entry) => entry.id === libCurrentId);
    const nextIndex = index < 0
      ? (delta >= 0 ? 0 : libraryEntries.length - 1)
      : (index + delta + libraryEntries.length) % libraryEntries.length;
    const entry = libraryEntries[nextIndex];
    if (entry) await playLibraryEntry(entry);
  }

  /** 翻唱库列表（带 data-lib-id，播放器事件期间只切换高亮，不重建侧栏）。 */
  function libraryListBody(): HTMLElement {
    const libBody = ui.h('div', 'rvc-mixer-side-list');
    libBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideLibraryHint));
    if (!libraryEntries.length) libBody.append(ui.h('div', 'rvc-mixer-side-empty', t.mixerSideLibraryEmpty));
    for (const entry of libraryEntries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rvc-mixer-side-item';
      btn.dataset.libId = entry.id;
      if (entry.id === libCurrentId) btn.classList.add('is-on');
      if (entry.id === libCurrentId && !libAudioEl.paused) btn.classList.add('is-playing');
      const meta = [
        (entry.format || 'wav').toUpperCase(),
        clockTime(entry.durationSec || 0),
        entry.voice || '',
      ].filter(Boolean).join(' · ');
      btn.append(
        ui.h('strong', null, entry.title || entry.id),
        ui.h('span', null, meta),
      );
      btn.title = t.mixerSideLibraryTitle(entry.title || entry.id);
      btn.addEventListener('click', () => void toggleLibraryPlay(entry));
      libBody.append(btn);
    }
    return libBody;
  }

  function sessionListBody(): HTMLElement {
    const sessBody = ui.h('div', 'rvc-mixer-side-list');
    if (!sessionList.length) sessBody.append(ui.h('div', 'rvc-mixer-side-empty', t.mixerSideSessionsEmpty));
    for (const item of sessionList) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rvc-mixer-side-item';
      if (item.id === sessionId) btn.classList.add('is-on');
      const name = item.source?.name?.replace(/\.[a-z0-9]{1,5}$/i, '') || t.mixerSessionLabel(item.id);
      btn.append(
        ui.h('strong', null, name),
        ui.h('span', null, [
          t.mixerSideSessionMeta(clockTime(item.durationSec), item.voice || '', item.outputs),
          item.edited ? t.mixerEditedTag : '',
        ].filter(Boolean).join(' · ')),
      );
      btn.title = t.mixerSideSwitchTitle(item.id);
      btn.addEventListener('click', () => void switchSession(item.id));
      sessBody.append(btn);
    }
    return sessBody;
  }

  function renderSidebar(): void {
    if (!data) {
      // 空选状态：左侧仍显示最近翻唱与翻唱库，点会话后再载入曲线。
      sideBody.textContent = '';
      sideBody.append(
        sideFold('sessions', t.mixerSideSessions, sessionListBody(), true),
        sideFold('library', t.mixerSideLibrary, libraryListBody(), false),
      );
      syncLibraryPlayer();
      applySidebar();
      return;
    }
    sideBody.textContent = '';
    // 会话
    const sessBody = sessionListBody();
    // 成品
    const outBody = ui.h('div', 'rvc-mixer-side-list');
    outBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideOutputsHint));
    // 重跑只覆盖当前成品，想保留这一版直接在侧栏点「另存为成品」（结果编辑 → 成品里也有同一按钮）。
    const keepBtn = ui.button(t.mixerOutputSaveAs, { size: 'sm', onClick: () => void saveCurrentAsOutput() });
    keepBtn.classList.add('rvc-mixer-side-mini', 'rvc-mixer-out-keep');
    keepBtn.title = t.mixerOutputSaveAsTitle;
    keepBtn.disabled = !outputFiles.some((file) => file.kind === 'output') || deletingOutput || mixBusy || coverBusy || rerunBusy;
    outBody.append(keepBtn);
    if (!outputFiles.length) outBody.append(ui.h('div', 'rvc-mixer-side-empty', t.mixerSideOutputsEmpty));
    for (const file of [...outputFiles].reverse()) {
      const row = ui.h('div', 'rvc-mixer-outrow');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'rvc-mixer-side-item';
      if (file.path === pickedResultFile?.path) btn.classList.add('is-on');
      const kindLabel = file.kind === 'master'
        ? `${t.outputKindMaster}${file.targetLufs ? ` ${file.targetLufs} LUFS` : ''}`
        : t.outputKindMix;
      const label = `${kindLabel} · ${(file.format || 'wav').toUpperCase()}`;
      const when = file.at ? new Date(file.at).toLocaleTimeString() : '';
      const workingTag = file.kind === 'output' && file.working ? t.mixerWorkingTag : '';
      // 成品变调仍保留在数据里用于切换对齐，但列表只显示「当前 / 时间 / 编号」，不再显示「变调 0」。
      btn.append(
        ui.h('strong', null, label),
        ui.h('span', null, [
          workingTag, when, t.mixerSideOutputIndex(outputNum(file)),
        ].filter(Boolean).join(' · ')),
      );
      btn.title = t.mixerSideOutputTitle(label);
      btn.addEventListener('click', () => {
        if (!file) return;
        results?.selectOutput(file.path);
        playResultFile(file);
        renderSidebar();
      });
      const armed = deleteArmPath === file.path;
      const delBtn = ui.button(armed ? t.mixerOutputDeleteConfirmShort : '×', { size: 'sm', onClick: () => void armDeleteOutput(file) });
      delBtn.classList.add('rvc-mixer-out-del');
      if (armed) delBtn.classList.add('is-armed');
      delBtn.title = armed ? t.mixerOutputDeleteConfirmTitle : t.mixerSideOutputDeleteTitle;
      delBtn.setAttribute('aria-label', armed ? t.mixerOutputDeleteConfirm : t.mixerOutputDelete);
      delBtn.disabled = deletingOutput;
      row.append(btn, delBtn);
      outBody.append(row);
    }
    // 混音参数
    const mixBody = ui.h('div', 'rvc-mixer-side-mix');
    mixBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideMixHint));
    const grid = ui.h('div', 'rvc-mixer-side-grid');
    grid.append(
      sideNumber(t.vocalGain, mixForm.vocalGainDb, -24, 24, 0.5, t.mixerSideMixHint, (v) => { mixForm.vocalGainDb = v; }),
      sideNumber(t.instGain, mixForm.instGainDb, -24, 24, 0.5, t.mixerSideMixHint, (v) => { mixForm.instGainDb = v; }),
      sideNumber(t.fadeIn, mixForm.fadeInSec, 0, 30, 0.1, t.mixerSideMixHint, (v) => { mixForm.fadeInSec = v; }),
      sideNumber(t.fadeOut, mixForm.fadeOutSec, 0, 30, 0.1, t.mixerSideMixHint, (v) => { mixForm.fadeOutSec = v; }),
      sideNumber(t.mixerSideBackGain, mixForm.backGain, 0, 1, 0.05, t.mixerSideMixHint, (v) => { mixForm.backGain = v; }),
      sideSelect(t.clipMode, [['limit', t.clipLimit], ['scale', t.clipScale]], mixForm.clipMode, t.mixerSideMixHint, (v) => {
        mixForm.clipMode = v === 'scale' ? 'scale' : 'limit';
      }),
      sideSelect(t.format, [['wav', 'WAV'], ['mp3', 'MP3']], mixForm.format, t.mixerSideMixHint, (v) => {
        mixForm.format = v === 'mp3' ? 'mp3' : 'wav';
      }),
      sideSelect(t.bgmMode, [['bgm', t.bgmWith], ['clean', t.bgmWithout]], mixForm.withBgm ? 'bgm' : 'clean', t.mixerSideMixHint, (v) => {
        mixForm.withBgm = v !== 'clean';
      }),
    );
    const remixBtn = ui.button(mixBusy ? t.remixing : t.remix, { variant: 'primary', size: 'sm', onClick: () => void remixCurrent() });
    remixBtn.classList.add('rvc-mixer-side-primary');
    remixBtn.title = t.mixerSideRemixTitle;
    remixBtn.disabled = mixBusy;
    const accSlider = sideSlider(
      t.mixerPreviewAcc, previewAccGain, 0, PREVIEW_ACCOMP_GAIN_MAX, 0.05, t.mixerPreviewAccTitle,
      (v) => {
        previewAccGain = clampPreviewAccGain(v);
        try {
          window.localStorage.setItem(PREVIEW_ACC_STORAGE_KEY, String(previewAccGain));
        } catch {
          // 本地存储不可用时只在本次打开内生效
        }
        preview?.setAccompanimentGain(previewAccGain);
      },
    );
    // 试听伴奏只作用于「合成人声」本地试听：不写会话 / 不进成品，和上面的成品混音参数互不影响。
    mixBody.append(grid, remixBtn, accSlider, ui.h('div', 'rvc-mixer-side-note', t.mixerPreviewAccHint));

    // 翻唱参数：索引率 / 保护 / 自动定调 / 长音频 / 输出保护与高音修复
    const inferBody = ui.h('div', 'rvc-mixer-side-mix');
    inferBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideInferHint));
    if (data.singable.source !== 'cache') {
      const bandBox = ui.h('div', 'rvc-mixer-side-bandbox');
      bandBox.append(ui.h('div', 'rvc-mixer-side-note', t.mixerHoarseFallbackNote));
      const checkBtn = ui.button(t.mixerHoarseCheck, { size: 'sm', onClick: () => void runHoarseCheckNow() });
      checkBtn.classList.add('rvc-mixer-side-mini');
      checkBtn.title = t.mixerHoarseCheckTitle;
      checkBtn.disabled = coverBusy;
      bandBox.append(checkBtn);
      inferBody.append(bandBox);
    }
    const inferGrid = ui.h('div', 'rvc-mixer-side-grid');
    inferGrid.append(
      sideNumber(t.indexRate, inferForm.indexRate, 0, 1, 0.05, t.rangeHint, (v) => { inferForm.indexRate = v; }),
      sideNumber(t.protect, inferForm.protect, 0, 100, 1, t.rangeHint, (v) => { inferForm.protect = v; }),
      sideSelect(
        t.pitchModeLabel,
        [['manual', t.pitchModeManual], ['auto', t.pitchModeAuto]],
        sepForm.autoKey ? 'auto' : 'manual',
        t.mixerSideInferHint,
        (v) => { sepForm.autoKey = v === 'auto'; persistSideToggles(); },
      ),
      sideSelect(
        t.chunkMode,
        [['silence', t.chunkSilence], ['fixed', t.chunkFixed], ['full', t.chunkFull]],
        sepForm.chunkMode,
        t.mixerSideInferHint,
        (v) => { sepForm.chunkMode = v === 'fixed' || v === 'full' ? v : 'silence'; },
      ),
    );
    const inferChecks = ui.h('div', 'rvc-mixer-side-checks');
    inferChecks.append(
      sideToggle(t.coverBreathGuard, sepForm.breathGuard, t.coverGuardHint, (v) => { sepForm.breathGuard = v; persistSideToggles(); }),
      sideToggle(t.coverHighGuard, sepForm.highGuard, t.coverGuardHint, (v) => { sepForm.highGuard = v; persistSideToggles(); }),
      sideToggle(t.coverF0OctaveFix, sepForm.f0OctaveFix, t.coverGuardHint, (v) => { sepForm.f0OctaveFix = v; persistSideToggles(); }),
      sideToggle(t.coverHighRescue, sepForm.highRescue, t.coverGuardHint, (v) => { sepForm.highRescue = v; persistSideToggles(); }),
    );
    inferBody.append(inferGrid, inferChecks, ui.h('div', 'rvc-mixer-side-note', t.coverGuardHint));

    // 输入与分离层：原声（本地 / 本会话副本）、B 站搜歌、分离档、拆主唱、去混响、重新分离并翻唱
    const inBody = ui.h('div', 'rvc-mixer-side-mix');
    inBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideInputHint));
    inBody.append(ui.h('div', 'rvc-mixer-side-note', t.mixerSideInputPitchNote));
    const source = data.session.source;
    const sourceText = inputState.pickedPath
      ? `${t.mixerSidePickedSource}：${inputState.pickedName}`
      : source?.file
        ? `${t.mixerSideSessionSource}：${source.name || source.file}`
        : t.mixerSideNoSource;
    const pickRow = ui.h('div', 'rvc-mixer-side-source');
    const hasSource = Boolean(inputState.pickedPath || source?.file);
    const sourceLabel = ui.h('div', `rvc-mixer-side-source-text${hasSource ? '' : ' is-empty'}`, sourceText);
    sourceLabel.title = sourceText;
    const pickBtn = ui.button(t.filePick, { size: 'sm', onClick: () => void pickSource() });
    pickBtn.classList.add('rvc-mixer-side-mini');
    pickBtn.title = t.mixerSidePickSourceTitle;
    pickBtn.disabled = coverBusy;
    pickRow.append(sourceLabel, pickBtn);
    inBody.append(pickRow);

    const biliRow = ui.h('div', 'rvc-mixer-side-bilirow');
    const biliInput = document.createElement('input');
    biliInput.type = 'search';
    biliInput.className = 'rvc-mixer-side-text';
    biliInput.placeholder = t.mixerSideBiliPlaceholder;
    biliInput.value = sepForm.biliQuery;
    biliInput.title = t.mixerSideBiliSearchTitle;
    biliInput.setAttribute('aria-label', t.mixerSideBiliSong);
    biliInput.addEventListener('input', () => { sepForm.biliQuery = biliInput.value; });
    biliInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        void searchBili();
      }
    });
    const biliKind = document.createElement('select');
    biliKind.className = 'rvc-mixer-side-select';
    biliKind.title = t.biliKind;
    for (const [val, label] of [['cover', t.biliKindCover], ['clean', t.biliKindClean]] as Array<[string, string]>) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      biliKind.append(opt);
    }
    biliKind.value = sepForm.biliKind;
    biliKind.addEventListener('change', () => { sepForm.biliKind = biliKind.value === 'clean' ? 'clean' : 'cover'; });
    biliRow.append(biliInput, biliKind);
    const searchBtn = ui.button(inputState.searching ? t.biliSearching : t.mixerSideBiliSearch, { size: 'sm', onClick: () => void searchBili() });
    searchBtn.classList.add('rvc-mixer-side-mini');
    searchBtn.title = t.mixerSideBiliSearchTitle;
    searchBtn.disabled = inputState.searching || coverBusy;
    inBody.append(biliRow, searchBtn);
    if (inputState.line) {
      inBody.append(ui.h('div', `rvc-mixer-side-note${inputState.lineBad ? ' is-bad' : ''}`, inputState.line));
    }
    if (inputState.candidates.length) {
      const candList = ui.h('div', 'rvc-mixer-side-cands');
      for (const cand of inputState.candidates.slice(0, 12)) {
        const key = candKey(cand);
        const row = ui.h('div', 'rvc-mixer-side-cand');
        const titleEl = ui.h('strong', null, cand.title || cand.bvid);
        titleEl.title = cand.title || cand.bvid;
        const meta = [
          cand.author || '',
          cand.durationSec ? clockTime(cand.durationSec) : '',
          cand.partCount && cand.partCount > 1 ? `P${cand.p ?? 1}/${cand.partCount}` : '',
        ].filter(Boolean).join(' · ');
        const acts = ui.h('div', 'rvc-mixer-side-cand-acts');
        const previewing = inputState.previewId === key;
        const loadingThis = inputState.previewBusy === key;
        const previewBtn = ui.button(
          loadingThis ? t.biliPreviewLoading('…') : (previewing ? t.biliPreviewStop : t.biliPreview),
          { size: 'sm', onClick: () => void previewCand(cand) },
        );
        previewBtn.classList.add('rvc-mixer-side-mini');
        previewBtn.title = t.biliHint;
        previewBtn.disabled = coverBusy || Boolean(inputState.previewBusy && !loadingThis);
        const useBtn = ui.button(coverBusy ? t.mixerSideCoverBusy : t.mixerSideBiliUse, { size: 'sm', onClick: () => void runBiliCover(cand) });
        useBtn.classList.add('rvc-mixer-side-mini', 'is-primary');
        useBtn.title = t.mixerSideBiliUseTitle(cand.title || cand.bvid);
        useBtn.disabled = coverBusy;
        acts.append(previewBtn, useBtn);
        row.append(titleEl, ui.h('span', null, meta), acts);
        candList.append(row);
      }
      inBody.append(candList);
    }

    const sepGrid = ui.h('div', 'rvc-mixer-side-grid');
    sepGrid.append(
      sideSelect(
        t.sepModel,
        [['fast', t.sepFast], ['high', t.sepHigh]],
        sepForm.high ? 'high' : 'fast',
        t.mixerSideInputHint,
        (v) => { void setSepTier(v === 'high'); },
      ),
      sideNumber(t.mixerSideBackGain, sepForm.backGain, 0, 1, 0.05, t.coverMixControlHint, (v) => { sepForm.backGain = v; }),
      sideNumber(t.coverDereverbStrength, sepForm.dereverbStrength, 0, 1, 0.05, t.coverMixControlHint, (v) => { sepForm.dereverbStrength = v; }),
    );
    const sepChecks = ui.h('div', 'rvc-mixer-side-checks');
    sepChecks.append(
      sideToggle(t.coverSplitLead, sepForm.splitLead, t.coverSwitchHint, (v) => { sepForm.splitLead = v; persistSideToggles(); }),
      sideToggle(t.coverDereverb, sepForm.dereverb, t.coverSwitchHint, (v) => { sepForm.dereverb = v; persistSideToggles(); }),
      sideToggle(t.keepSource, sepForm.keepSource, t.keepSourceHint, (v) => { sepForm.keepSource = v; persistSideToggles(); }),
      sideToggle(t.saveToLibrary, sepForm.toLibrary, t.saveToLibraryHint, (v) => { sepForm.toLibrary = v; persistSideToggles(); }),
    );
    const sepLine = mixerState?.melband?.phase === 'working'
      ? t.sepDownloading(mixerState.melband.total
        ? Math.min(99, Math.floor(((mixerState.melband.done ?? 0) / mixerState.melband.total) * 100))
        : 0)
      : mixerState?.highSeparator && mixerState.melband?.phase === 'error'
        ? t.sepDownloadFailed(mixerState.melband.detail || '')
        : '';
    if (sepLine) inBody.append(ui.h('div', 'rvc-mixer-side-note', sepLine));
    // 整首重建成本高（分钟级且新建会话），与毫秒级的「重新混音」区分：用次要按钮样式并先说明后果。
    const fullBtn = ui.button(coverBusy ? t.mixerSideCoverBusy : t.mixerSideFullCover, {
      size: 'sm', onClick: () => void runFullCover(),
    });
    fullBtn.classList.add('rvc-mixer-side-secondary');
    fullBtn.title = t.mixerSideFullCoverTitle;
    fullBtn.disabled = coverBusy || mixBusy || rerunBusy;
    inBody.append(
      sepGrid, sepChecks, ui.h('div', 'rvc-mixer-side-note', t.coverSwitchHint),
      ui.h('div', 'rvc-mixer-side-note rvc-mixer-side-warn', t.mixerSideFullCoverHint), fullBtn,
    );

    // 翻唱库
    const libBody = libraryListBody();

    sideBody.append(
      sideFold('sessions', t.mixerSideSessions, sessBody, true),
      sideFold('outputs', t.mixerSideOutputs, outBody, true),
      sideFold('mix', t.mixerSideMix, mixBody, true),
      sideFold('params', t.mixerSideInfer, inferBody, false),
      sideFold('input', t.mixerSideInput, inBody, false),
      sideFold('library', t.mixerSideLibrary, libBody, false),
    );
    syncLibraryPlayer();
    applySidebar();
  }

  async function switchSession(nextId: string): Promise<void> {
    if (!nextId || nextId === sessionId || switchingSession) return;
    switchingSession = true;
    try {
      if (!(await flushSave())) {
        setStatus(t.pitchSaveFailedHint, true);
        return;
      }
      if (playing) stopPlayback();
      stopCandAudio();
      root.classList.add('is-switching');
      hoarsePollSeq += 1;
      outputCurveSeq += 1;
      inputState.pickedPath = '';
      inputState.pickedName = '';
      inputState.candidates = [];
      inputState.line = '';
      inputState.lineBad = false;
      inputState.searching = false;
      sessionId = nextId;
      appliedShift = 0;
      keyShift = 0;
      accManual = null;
      accSave = null;
      compareA = '';
      compareB = '';
      deleteArmPath = '';
      if (deleteArmTimer) {
        window.clearTimeout(deleteArmTimer);
        deleteArmTimer = 0;
      }
      syncKeyBox();
      data = null;
      syncAccBox();
      rawF0 = [];
      baseF0 = [];
      targetF0 = [];
      editorNotes = [];
      notes = [];
      history = createHistory();
      savedOps = [];
      legacyEdited = false;
      selection = null;
      playheadSec = 0;
      showPlayhead = false;
      tune = null;
      layerCache.clear();
      spec = null;
      specStatusText = '';
      specStatusBad = false;
      phraseCache = null;
      outputFiles = [];
      pickedResultFile = null;
      preview?.forget('mix:');
      preview?.forget('stem:');
      preview?.forget('accomp:');
      try { window.history.replaceState(null, '', mixerPanelHash(sessionId)); } catch { /* ignore */ }
      results?.reset(sessionId);
      renderSidebar();
      syncActions();
      redraw();
      await load();
      void refreshSessions();
    } finally {
      switchingSession = false;
      if (!disposed) {
        requestAnimationFrame(() => {
          if (!disposed) root.classList.remove('is-switching');
        });
      }
    }
  }

  async function remixCurrent(): Promise<void> {
    if (!data || mixBusy || coverBusy || rerunBusy) return;
    if (accSave) await accSave;
    if (disposed || !data) return;
    mixBusy = true;
    renderSidebar();
    syncActions();
    try {
      await ensureMixerEngine();
      if (disposed) return;
      // 重新混音只重做混音，不会重新跑变声：变调/音色有未写入的改动时先让用户整首重跑。
      const pending = pendingSummary();
      if (pending.keyChanged || pending.voiceChanged) {
        setStatus(t.mixerRemixNeedsRerun, true);
        return;
      }
      if (playing) stopPlayback();
      setBusy(t.remixing);
      setStatus(t.remixing);
      const started = await ctx.invoke<{ job?: { at?: number } }>('remix', [sessionId, {
        vocalGainDb: mixForm.vocalGainDb,
        instGainDb: mixForm.instGainDb,
        fadeInSec: mixForm.fadeInSec,
        fadeOutSec: mixForm.fadeOutSec,
        format: mixForm.format,
        clipMode: mixForm.clipMode,
        withBgm: mixForm.withBgm,
        backGain: mixForm.backGain,
        dereverbStrength: mixForm.dereverbStrength,
      }]);
      const startedAt = started?.job?.at ?? 0;
      let ok = false;
      let failure = '';
      for (let i = 0; i < 1200; i += 1) {
        if (disposed) return;
        await new Promise((resolve) => setTimeout(resolve, 700));
        if (disposed) return;
        const st = await ctx.invoke<{ job?: { at?: number; phase?: string; error?: string; detail?: string } | null }>('state');
        const job = st?.job;
        if (!job) continue;
        if (startedAt && job.at && job.at !== startedAt) continue;
        if (job.phase === 'done') { ok = true; break; }
        if (job.phase === 'error') { failure = job.error || job.detail || ''; break; }
      }
      if (!ok) throw new Error(failure || t.mixerJobTimeout);
      try { await ctx.invoke('takeResult', [true]); } catch { /* ignore */ }
      await results?.refresh();
      results?.pickNewestOutput();
      redraw();
      renderSidebar();
      setStatus(t.mixerSideRemixDone);
      showToast(t.mixerSideRemixDone);
    } catch (err) {
      if (!disposed) {
        const why = err instanceof Error ? err.message : String(err);
        setStatus(why, true);
        showToast(why, true);
      }
    } finally {
      mixBusy = false;
      if (!disposed) {
        setBusy('');
        renderSidebar();
        syncActions();
      }
    }
  }

  function applyOp(op: EditOp): void {
    history = pushOps(history, [...history.present, op]);
    previewShift = null;
    rebuildTarget();
    markDirtyAndSave();
    redraw();
  }

  function undo(): void {
    if (!history.past.length) return;
    history = undoOps(history);
    previewShift = null;
    rebuildTarget();
    markDirtyAndSave();
    redraw();
  }

  function redo(): void {
    if (!history.future.length) return;
    history = redoOps(history);
    previewShift = null;
    rebuildTarget();
    markDirtyAndSave();
    redraw();
  }

  // ── 编辑动作 ────────────────────────────────────────────────────────────
  function shiftSelection(semitones: number): void {
    const range = selectionFrames();
    if (!range) return;
    applyOp({ a: range.a, b: range.b, kind: 'shift', semitones });
  }

  function resetSelection(): void {
    const range = selectionFrames();
    if (!range) return;
    applyOp({ a: range.a, b: range.b, kind: 'source', source: 'plan' });
  }

  function useRawSelection(): void {
    const range = selectionFrames();
    if (!range) return;
    applyOp({ a: range.a, b: range.b, kind: 'source', source: 'raw' });
  }

  function joinSelection(): void {
    const range = selectionFrames();
    if (!range || hitNotesInSelection().length < 2) return;
    applyOp({ a: range.a, b: range.b, kind: 'join' });
  }

  function openTune(): void {
    if (!selectionFrames()) return;
    tune = { center: 100, flatten: 0 };
    tuneCenterInput.value = '100';
    tuneFlattenInput.value = '0';
    tuneCenterVal.textContent = '100%';
    tuneFlattenVal.textContent = '0%';
    rebuildTarget();
    syncActions();
    redraw();
  }

  function applyTune(): void {
    const op = pendingTuneOp();
    if (!op) {
      tune = null;
      rebuildTarget();
      syncActions();
      return;
    }
    tune = null;
    applyOp(op);
  }

  function cancelTune(): void {
    if (!tune) return;
    tune = null;
    rebuildTarget();
    syncActions();
    redraw();
  }

  function onTuneInput(): void {
    if (!tune) return;
    tune = { center: Number(tuneCenterInput.value), flatten: Number(tuneFlattenInput.value) };
    tuneCenterVal.textContent = `${tune.center}%`;
    tuneFlattenVal.textContent = `${tune.flatten}%`;
    rebuildTarget();
    redraw();
  }
  tuneCenterInput.addEventListener('input', onTuneInput);
  tuneFlattenInput.addEventListener('input', onTuneInput);

  function clearSelection(): void {
    selection = null;
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    syncActions();
    redraw();
  }

  function selectAll(): void {
    if (!data) return;
    const count = totalFrames();
    if (!count) return;
    const end = Math.min(data.durationSec, count / frameRate());
    selection = { a: 0, b: end, lo: MIDI_LO, hi: MIDI_HI };
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    syncActions();
    redraw();
  }

  /** 复制选区里的目标音高曲线（会话原调坐标的 Hz；0 = 无声帧）。 */
  function copySelection(): void {
    if (!data) return;
    const sel = getSelectionSec();
    if (!sel) {
      setStatus(t.mixerCopyNothing);
      return;
    }
    const rate = frameRate() || 100;
    const total = totalFrames();
    const a = Math.max(0, Math.min(total, Math.round(sel.a * rate)));
    const b = Math.max(a, Math.min(total, Math.round(sel.b * rate)));
    const hz: number[] = [];
    for (let i = a; i < b; i += 1) {
      const value = targetF0[i] ?? 0;
      hz.push(value > 0 && Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);
    }
    if (!hz.some((value) => value > 0)) {
      setStatus(t.mixerCopyNothing);
      return;
    }
    noteClipboard = { hz };
    setStatus(t.mixerCopied(clockTime(sel.a, true), clockTime(sel.b, true), (b - a) / rate));
  }

  /** 把复制的音高曲线粘到播放头位置：写成 draw op，只改目标位置原本有音的帧。 */
  function pasteAtPlayhead(): void {
    if (!data) return;
    const clip = noteClipboard as { hz: number[] } | null;
    if (!clip) {
      setStatus(t.mixerPasteNothing);
      return;
    }
    const rate = frameRate() || 100;
    const total = totalFrames();
    const dest = Math.max(0, Math.min(total - 1, Math.round(clampTime(playheadSec) * rate)));
    const width = Math.min(clip.hz.length, total - dest);
    if (width < 1) {
      setStatus(t.mixerPasteNothing);
      return;
    }
    const hz = clip.hz.slice(0, width);
    if (!hz.some((value) => value > 0)) {
      setStatus(t.mixerPasteNothing);
      return;
    }
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    selection = { a: dest / rate, b: (dest + width) / rate, lo: MIDI_LO, hi: MIDI_HI };
    applyOp({ a: dest, b: dest + width, kind: 'draw', hz });
    syncActions();
    setStatus(t.mixerPasted(clockTime(dest / rate, true)));
  }

  /** 选区边界 / 播放头吸附：离音符起点或终点不到 pxTol 像素时贴过去；按住 Alt 临时关闭。 */
  function snapTime(time: number, v: MixerViewport, p: PlotBox, pxTol = 7, bypass = false): number {
    if (bypass || !data) return time;
    const pxPerSec = p.w / Math.max(1e-3, v.t1 - v.t0);
    const rate = frameRate() || 100;
    let best = time;
    let bestPx = pxTol;
    for (const note of editorNotes) {
      for (const edge of [note.a / rate, note.b / rate]) {
        const px = Math.abs(edge - time) * pxPerSec;
        if (px <= bestPx) {
          bestPx = px;
          best = edge;
        }
      }
    }
    return Math.max(0, Math.min(data.durationSec, best));
  }

  function syncActions(): void {
    if (!data) {
      acts.hidden = true;
      resultsBtn.disabled = true;
      unsungBadge.hidden = true;
      localBadge.hidden = true;
      return;
    }
    acts.hidden = false;
    resultsBtn.disabled = false;
    const range = selectionFrames();
    const hitCount = range ? hitNotesInSelection().length : 0;
    const sel = selection;
    selInfo.textContent = sel
      ? t.mixerSelection(clockTime(sel.a, sel.b - sel.a < 2), clockTime(sel.b, sel.b - sel.a < 2))
      : t.mixerSelectionNone;
    octaveUp.disabled = !range;
    octaveDown.disabled = !range;
    semitoneUp.disabled = !range;
    semitoneDown.disabled = !range;
    tuneOpenBtn.disabled = !range;
    resetAutoBtn.disabled = !range;
    useRawBtn.disabled = !range;
    joinBtn.disabled = hitCount < 2;
    undoBtn.disabled = !history.past.length;
    redoBtn.disabled = !history.future.length;
    actionsRow.hidden = Boolean(tune);
    tuneRow.hidden = !tune;
    tuneApplyBtn.disabled = !range;
    const saveBad = saveState === 'failed';
    saveEl.classList.toggle('is-bad', saveBad);
    if (saveState === 'failed') saveEl.textContent = t.mixerSaveFailed(saveError);
    else if (saveState === 'saved') saveEl.textContent = t.mixerSaveSaved;
    else saveEl.textContent = t.mixerSaveSaving;
    retryBtn.hidden = saveState !== 'failed';
    playBtn.textContent = playing ? t.mixerPause : t.mixerPlay;
    loopBtn.classList.toggle('is-on', loop);
    loopBtn.setAttribute('aria-pressed', loop ? 'true' : 'false');
    for (const [id, btn] of toolButtons) {
      btn.classList.toggle('is-on', id === tool);
      btn.setAttribute('aria-pressed', id === tool ? 'true' : 'false');
    }
    for (const [id, btn] of modeButtons) {
      btn.classList.toggle('is-on', id === mode);
      btn.setAttribute('aria-pressed', id === mode ? 'true' : 'false');
    }
    const outs = outputList();
    const cmpB = compareBFile();
    const cmpA = compareAFile(cmpB);
    if (abSide === 'A' && !cmpA) abSide = 'B';
    abBtn.hidden = outs.length < 1;
    abBtn.disabled = !cmpA;
    abBtn.textContent = t.mixerAb(abSide);
    abBtn.title = cmpA ? t.mixerAbTitle : t.mixerAbNoPrevTitle;
    abBtn.classList.toggle('is-on', mode === 'mix' && abSide === 'A' && Boolean(cmpA));
    syncCompareControls();
    const changes = data ? pendingSummary() : null;
    // 右上角「未重唱」：画布最新改动（曲线 / 变调 / 音色）还没重跑写进当前成品时显示。
    unsungBadge.hidden = !changes || !changes.hasAny;
    // 「局部渲染」徽标：合成人声模式常驻（只重渲当前选区 / 8 秒段，不写入成品）。
    localBadge.hidden = mode !== 'her';
    const nothingToRerun = !changes || !changes.hasAny;
    rerunBtn.disabled = rerunBusy || coverBusy || !selectedVoice || nothingToRerun;
    rerunBtn.textContent = rerunBusy ? t.mixerRerunBusyLabel : t.mixerRerun;
    const onlyAcc = Boolean(changes && changes.accChanged && !changes.voiceChanged && !changes.keyChanged && !changes.ranges.length);
    rerunBtn.title = nothingToRerun
      ? t.mixerRerunNothingTitle
      : onlyAcc
        ? t.mixerRerunAccTitle
        : (changes && (changes.voiceChanged || changes.keyChanged))
          ? t.mixerRerunWholeTitle
          : t.mixerRerunTitle;
    voiceSelect.disabled = rerunBusy || coverBusy;
    refreshTip();
  }

  function toolHint(): string {
    return tool === 'draw' ? t.mixerHintDraw : tool === 'cut' ? t.mixerHintCut : t.mixerHintSelect;
  }

  function refreshTip(): void {
    tip.textContent = busyText || (mode === 'her' ? t.mixerHintHer : toolHint());
  }

  function setBusy(text: string): void {
    busyText = text;
    refreshTip();
  }

  // ── 试听（WebAudio：乐器音 / 她的声音 / 听分轨 / 成品 + 循环 + A/B）──────
  function ensurePreview(): MixerPreview {
    if (!preview) preview = new MixerPreview();
    return preview;
  }

  function currentKey(): number {
    return keyShift;
  }

  /** 自动匹配的伴奏移调（相对当前 inst 分轨）：只移不到八度、挑最近方向，并抵消 autoKey 已烤进分轨的那次移调。 */
  function autoAccShift(): number {
    return backingShiftSemis(currentKey()) - (data?.session.autoKey?.backingShift ?? 0);
  }

  /** 当前生效的伴奏移调：手动优先（±12 内），否则自动匹配。 */
  function accompShift(): number {
    return accManual !== null ? accManual : autoAccShift();
  }

  function loopBounds(): { start: number; end: number } | null {
    if (!loop || !data) return null;
    const sel = selection && selection.b - selection.a > 0.05 ? selection : null;
    return abRange(sel ? sel.a : 0, sel ? sel.b : data.durationSec, data.durationSec);
  }

  function setMode(next: MixerMode): void {
    if (mode === next) return;
    if (playing && data) {
      // 正在播放时切试听方式：旧音频继续响，新方式加载好后从当前播放位置淡入衔接。
      const at = preview?.playing ? preview.time : playheadSec;
      mode = next;
      syncActions();
      void startPlayback(at, true);
      return;
    }
    mode = next;
    syncActions();
  }

  function toggleLoop(): void {
    loop = !loop;
    syncActions();
  }

  function toggleAb(): void {
    if (!data) return;
    const b = compareBFile();
    if (!compareAFile(b)) return;
    abSide = abSide === 'A' ? 'B' : 'A';
    if (playing && mode === 'mix') {
      // A/B 版本对照也按同一个播放位置无缝切换（旧版淡出、新版淡入）。
      const at = preview?.playing ? preview.time : playheadSec;
      syncActions();
      void startPlayback(at, true);
      return;
    }
    syncActions();
  }

  function stopPlayback(): void {
    playToken += 1;
    const wasPlaying = playing;
    // 暂停停在当前位置，不回到这次播放的起点。
    const at = preview?.playing ? preview.time : playheadSec;
    playing = false;
    nextPhrase = null;
    nextPhraseBusy = false;
    if (playRaf) {
      cancelAnimationFrame(playRaf);
      playRaf = 0;
    }
    if (preview) {
      preview.onEnded = null;
      preview.stop();
    }
    herAccomp = null;
    if (wasPlaying) {
      playheadSec = clampTime(at);
      showPlayhead = true;
      redraw();
    }
    setBusy('');
    syncActions();
    refreshStatus();
  }

  function handleEnded(): void {
    if (!data || disposed) {
      playing = false;
      syncActions();
      return;
    }
    const bounds = loopBounds();
    if (bounds) {
      void startPlayback(bounds.start);
      return;
    }
    // 合成人声：一段播完，有预取好的下一段就无缝接上继续走。
    if (mode === 'her' && nextPhrase && phraseCache && preview
      && Math.abs(nextPhrase.start - phraseCache.end) < 0.02) {
      const next = nextPhrase;
      nextPhrase = null;
      phraseCache = { sig: next.sig, buffer: next.buffer, start: next.start, end: next.end };
      const endAt = Math.min(data.durationSec, next.end);
      preview.onEnded = () => handleEnded();
      preview.playBuffer(next.buffer, {
        from: next.start, bufferStart: next.start, to: endAt, mode: 'her',
        accompaniment: herAccomp, accompanimentGain: previewAccGain,
      });
      playing = true;
      showPlayhead = true;
      syncActions();
      if (!playRaf) playRaf = requestAnimationFrame(tickPlayback);
      return;
    }
    playing = false;
    playheadSec = playFromSec;
    redraw();
    syncActions();
  }

  function tickPlayback(): void {
    if (!playing || !preview || !data) {
      playRaf = 0;
      return;
    }
    playheadSec = Math.min(data.durationSec, Math.max(0, preview.time));
    showPlayhead = true;
    // 合成人声播到当前段末尾前 1.6 秒，预取下一段 8 秒（曲线/音色/变调变了就作废重取）。
    if (mode === 'her' && phraseCache && preview.time >= phraseCache.end - 1.6) scheduleNextPhrase();
    // 播放头离开当前视口时自动翻页：摆到窗口左侧 15%
    const v = currentViewport();
    if (playheadSec < v.t0 || playheadSec > v.t1) {
      const p = plot();
      const span = v.t1 - v.t0;
      const start = playheadSec - span * 0.15;
      vp = clampViewport({ ...v, t0: start, t1: start + span }, data.durationSec, p.h);
    }
    redraw();
    playRaf = requestAnimationFrame(tickPlayback);
  }

  /** 合成人声：后台预取下一段（同曲线 / 音色 / 变调），播完当前段直接接上；有选区时不预取（只播选区）。 */
  function scheduleNextPhrase(): void {
    if (!data || mode !== 'her' || !phraseCache || nextPhrase || nextPhraseBusy || disposed) return;
    if (selection && selection.b - selection.a > 0.05) return;
    const duration = data.durationSec;
    const nextStart = phraseCache.end;
    if (nextStart >= duration - 0.15) return;
    const nextEnd = Math.min(duration, nextStart + 8);
    const sig = `${nextStart.toFixed(3)}|${nextEnd.toFixed(3)}|${currentKey()}|${selectedVoice}|${f0Fingerprint(targetF0)}`;
    const pending = nextPhrase as { sig: string } | null;
    if (pending && pending.sig === sig) return;
    nextPhraseBusy = true;
    const p = ensurePreview();
    void (async () => {
      try {
        await ensureMixerEngine();
        if (disposed) return;
        const blob = await ctx.invokeBinary('mixerPhrase', [
          sessionId, {
            start: nextStart, end: nextEnd, key: currentKey(), f0Curve: targetF0,
            voice: selectedVoice || undefined,
          },
        ]);
        if (disposed) return;
        const buffer = await p.decode('', blob);
        if (disposed) return;
        const still = mode === 'her' && playing && phraseCache
          && `${nextStart.toFixed(3)}|${nextEnd.toFixed(3)}|${currentKey()}|${selectedVoice}|${f0Fingerprint(targetF0)}` === sig;
        if (still) nextPhrase = { sig, buffer, start: nextStart, end: nextEnd };
      } catch {
        // 预取失败不影响当前段；播完后重新点播放会重新合成
      } finally {
        nextPhraseBusy = false;
      }
    })();
  }

  async function decodedBlob(cacheKey: string, load: () => Promise<Blob>): Promise<AudioBuffer> {
    const p = ensurePreview();
    if (p.has(cacheKey)) return p.decode(cacheKey, new Blob());
    const blob = await load();
    return p.decode(cacheKey, blob);
  }

  async function startPlayback(fromOverride?: number, seamless = false): Promise<void> {
    if (!data || disposed) return;
    // 主试听开始播放时暂停翻唱库播放器，避免两路声音叠在一起。
    if (libCurrentId && libAudioEl.src && !libAudioEl.paused) {
      libAudioEl.pause();
      syncLibraryPlayer();
    }
    const p = ensurePreview();
    const duration = data.durationSec;
    const sel = selection && selection.b - selection.a > 0.05 ? selection : null;
    const bounds = loopBounds();
    // 暂停后继续：播放头若还在选区内就从播放头接着播，否则从选区起点播；没选区从播放头播。
    let from = fromOverride !== undefined
      ? clampTime(fromOverride)
      : (sel
        ? (playheadSec >= sel.a && playheadSec < sel.b - 0.05 ? playheadSec : sel.a)
        : Math.min(playheadSec, Math.max(0, duration - 0.05)));
    if (bounds && (from < bounds.start || from >= bounds.end)) from = bounds.start;
    nextPhrase = null;
    nextPhraseBusy = false;
    const endAt = Math.min(duration, Math.max(from + 0.02, bounds ? bounds.end : (sel ? sel.b : duration)));
    const seamlessActive = seamless && playing && p.playing;
    // 无缝切换时，新音频要等异步取音频 / 渲染完成后才能开播；期间旧音频还在放，
    // 所以开播位置取「那一刻」旧音频的实时位置，而不是请求发出时的位置。
    const liveFrom = (): number => {
      if (!seamlessActive) return from;
      let at = clampTime(p.playing ? p.time : playheadSec);
      if (bounds && (at < bounds.start || at >= bounds.end - 0.02)) at = bounds.start;
      return Math.max(0, Math.min(at, Math.max(0.01, endAt - 0.02)));
    };
    const token = ++playToken;
    setBusy('');
    try {
      await p.resume();
      if (token !== playToken || disposed) return;
      let started = false;
      if (mode === 'synth') {
        setBusy(t.mixerBusyAccomp);
        let acc: AudioBuffer | null = null;
        try {
          await ensureMixerEngine();
          if (token !== playToken || disposed) return;
          setBusy(t.mixerBusyAccomp);
          const shift = accompShift();
          acc = await decodedBlob(`accomp:${shift}`, () => ctx.invokeBinary('mixerAccomp', [sessionId, { shift }]));
        } catch (err) {
          if (token !== playToken || disposed) return;
          setStatus(t.mixerAccompFailed(err instanceof Error ? err.message : String(err)), true);
        }
        if (token !== playToken || disposed) return;
        setBusy('');
        const startAt = liveFrom();
        p.playSynth({ f0: targetF0, key: currentKey(), from: startAt, to: Math.max(startAt + 0.02, endAt), accompaniment: acc });
        started = true;
      } else if (mode === 'her') {
        const phraseStart = sel ? sel.a : Math.max(0, from - 0.2);
        const phraseEnd = sel ? sel.b : Math.min(duration, from + 8);
        const sig = `${phraseStart.toFixed(3)}|${phraseEnd.toFixed(3)}|${currentKey()}|${selectedVoice}|${f0Fingerprint(targetF0)}`;
        let buffer: AudioBuffer;
        if (phraseCache && phraseCache.sig === sig) {
          buffer = phraseCache.buffer;
        } else {
          setBusy(t.mixerBusyPhrase);
          await ensureMixerEngine();
          if (token !== playToken || disposed) return;
          setBusy(t.mixerBusyPhrase);
          const blob = await ctx.invokeBinary('mixerPhrase', [
            sessionId, {
              start: phraseStart, end: phraseEnd, key: currentKey(), f0Curve: targetF0,
              voice: selectedVoice || undefined,
            },
          ]);
          if (token !== playToken || disposed) return;
          buffer = await p.decode('', blob);
          phraseCache = { sig, buffer, start: phraseStart, end: phraseEnd };
          setStatus(t.mixerPhraseDone(buffer.duration.toFixed(1)));
        }
        if (token !== playToken || disposed) return;
        // 伴奏单独成轨：整首、已按当前变调移调；浏览器播放层与人声叠加，拖动「试听伴奏」即时生效，
        // 不需要重新合成人声（伴奏缓冲按 shift 缓存在预览层，和乐器音模式共用）。
        let acc: AudioBuffer | null = null;
        try {
          await ensureMixerEngine();
          if (token !== playToken || disposed) return;
          const shift = accompShift();
          acc = await decodedBlob(`accomp:${shift}`, () => ctx.invokeBinary('mixerAccomp', [sessionId, { shift }]));
        } catch (err) {
          if (token !== playToken || disposed) return;
          acc = null;
          setStatus(t.mixerAccompUnavailable(err instanceof Error ? err.message : String(err)), true);
        }
        if (token !== playToken || disposed) return;
        herAccomp = acc;
        setBusy('');
        const phraseLimit = phraseStart + buffer.duration;
        const startOnTimeline = Math.max(
          phraseStart,
          Math.min(seamlessActive ? liveFrom() : from, phraseLimit - 0.02),
        );
        if (startOnTimeline < phraseLimit - 0.02) {
          p.playBuffer(buffer, {
            from: startOnTimeline,
            bufferStart: phraseStart,
            to: Math.min(endAt, phraseLimit),
            mode: 'her',
            accompaniment: acc,
            accompanimentGain: previewAccGain,
          });
          started = true;
        }
      } else if (mode === 'stem') {
        setBusy(t.mixerBusyStem);
        const buffer = await decodedBlob(`stem:${layer}`, () => ctx.invokeBinary('mixerStem', [sessionId, layer]));
        if (token !== playToken || disposed) return;
        setBusy('');
        const startAt = liveFrom();
        p.playBuffer(buffer, { from: startAt, bufferStart: 0, to: Math.max(startAt + 0.02, endAt), mode: 'stem' });
        started = true;
      } else {
        setBusy(t.mixerBusyMix);
        const outputs = data.outputs ?? [];
        let index = -1;
        let kind: 'output' | 'master' | 'prev' = 'output';
        const cmpB = compareBFile();
        const cmpA = compareAFile(cmpB);
        if (abSide === 'A' && cmpA) {
          index = cmpA.file.index;
          kind = cmpA.prev ? 'prev' : 'output';
        } else if (pickedResultFile && (pickedResultFile.kind === 'master' || !cmpB || pickedResultFile.path === cmpB.path)) {
          index = pickedResultFile.index;
          kind = pickedResultFile.kind;
        } else if (cmpB) {
          index = cmpB.index;
          kind = 'output';
        } else if (outputs.length) {
          index = outputs.length - 1;
        }
        if (index < 0) {
          setBusy('');
          setStatus(t.mixerNoOutput, true);
          return;
        }
        const cacheKey = kind === 'prev' ? `mix:prev:${index}` : `mix:${kind}:${index}`;
        const buffer = await decodedBlob(cacheKey, () => ctx.invokeBinary('refineAudio', [sessionId, index, kind]));
        if (token !== playToken || disposed) return;
        setBusy('');
        const startAt = liveFrom();
        p.playBuffer(buffer, { from: startAt, bufferStart: 0, to: Math.max(startAt + 0.02, endAt), mode: 'mix' });
        started = true;
      }
      if (!started || token !== playToken || disposed) return;
      playing = true;
      showPlayhead = true;
      // 记录这次播放的起点（自然播完 / 循环回到这里；暂停则停在当前位置）。
      if (!seamlessActive) playFromSec = from;
      p.onEnded = () => handleEnded();
      syncActions();
      if (!playRaf) playRaf = requestAnimationFrame(tickPlayback);
    } catch (err) {
      if (token !== playToken || disposed) return;
      // 切模式失败时把旧音频也停掉，避免界面已切到新模式却还在响旧内容。
      if (p.playing) {
        p.onEnded = null;
        p.stop();
      }
      if (playRaf) {
        cancelAnimationFrame(playRaf);
        playRaf = 0;
      }
      playing = false;
      setBusy('');
      syncActions();
      setStatus(t.mixerPlayFailed(err instanceof Error ? err.message : String(err)), true);
    }
  }

  async function togglePlay(): Promise<void> {
    if (!data) return;
    if (playing) {
      stopPlayback();
      return;
    }
    await startPlayback();
  }

  // ── 工具与帮助 ──────────────────────────────────────────────────────────
  function setTool(next: Tool): void {
    if (tool === next) return;
    tool = next;
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    refreshTip();
    syncActions();
    redraw();
  }

  function toggleHelp(open = !helpOpen): void {
    helpOpen = open;
    helpOverlay.hidden = !helpOpen;
  }
  helpOverlay.addEventListener('click', () => toggleHelp(false));
  helpCard.addEventListener('click', (event) => event.stopPropagation());

  // ── 命中测试与指针 ──────────────────────────────────────────────────────
  function localPoint(event: { clientX: number; clientY: number }): { x: number; y: number } {
    const rect = canvas.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function hitNoteIndex(x: number, y: number): number {
    if (!data) return -1;
    const v = currentViewport();
    const p = plot();
    if (x < KEY_W || x > p.x + p.w || y < p.y || y > p.y + p.h) return -1;
    const time = xToTime(x, v, p);
    // 画布显示的是成品音高（原调 + 当前变调），命中内部音符/编辑前先减回原调坐标。
    const midi = yToMidi(y, v, p) - keyShift;
    const rate = frameRate();
    for (let index = 0; index < editorNotes.length; index += 1) {
      const note = editorNotes[index]!;
      const a = note.a / rate;
      const b = note.b / rate;
      if (time < a || time > b) continue;
      if (Math.abs(Math.round(note.midi) - Math.round(midi)) < 0.55 || Math.abs(note.midi - midi) < 0.6) return index;
    }
    return -1;
  }

  function pointToFrameMidi(x: number, y: number): { i: number; m: number } {
    const v = currentViewport();
    const p = plot();
    const time = clampTime(xToTime(Math.min(Math.max(x, p.x), p.x + p.w), v, p));
    // 画笔 / 剪刀等编辑用原调 MIDI；画布显示已按 keyShift 移到成品音高。
    const midi = yToMidi(Math.min(Math.max(y, p.y), p.y + p.h), v, p) - keyShift;
    return { i: clampFrame(time * frameRate()), m: midi };
  }

  function applyHoverCursor(x: number, y: number): void {
    if (!data) {
      canvas.style.cursor = 'crosshair';
      return;
    }
    const p = plot();
    if (y < p.y) {
      canvas.style.cursor = x >= KEY_W ? 'ew-resize' : 'default';
      return;
    }
    if (x < KEY_W || x > p.x + p.w) {
      canvas.style.cursor = 'default';
      return;
    }
    if (tool === 'draw') {
      canvas.style.cursor = 'crosshair';
      return;
    }
    const hit = hitNoteIndex(x, y) >= 0;
    if (tool === 'cut') {
      canvas.style.cursor = hit ? 'col-resize' : 'default';
      return;
    }
    canvas.style.cursor = hit ? 'ns-resize' : 'crosshair';
  }

  function zoomTimeBy(factor: number): void {
    if (!data) return;
    const v = currentViewport();
    vp = zoomTime(v, factor, (v.t0 + v.t1) / 2, data.durationSec, plot().h);
    redraw();
  }

  function resetView(): void {
    if (!data) return;
    vp = fitViewport(data.durationSec, plot().h);
    redraw();
  }

  /** F：缩放到选中的一段；没选中就整首。 */
  function fitSelectionOrAll(): void {
    if (!data) return;
    const range = selectionFrames();
    if (selection && range) {
      const p = plot();
      const pad = Math.max(0.15, (selection.b - selection.a) * 0.06);
      vp = clampViewport({
        ...currentViewport(),
        t0: selection.a - pad,
        t1: selection.b + pad,
      }, data.durationSec, p.h);
      redraw();
      return;
    }
    resetView();
  }

  /** ← / → 平移时间线；Shift 一次平移半屏。 */
  function panViewportBy(frac: number): void {
    if (!data) return;
    const v = currentViewport();
    const span = v.t1 - v.t0;
    vp = panTime(v, span * frac, data.durationSec, plot().h);
    redraw();
  }

  /** 点画布前把焦点从下拉 / 输入框 / 按钮上拿开，避免空格触发按钮点击、↑↓ 被下拉吃掉。 */
  function blurActiveControl(): void {
    const ae = document.activeElement as HTMLElement | null;
    if (!ae || ae === document.body) return;
    const tag = ae.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || ae.isContentEditable) {
      try {
        ae.blur();
      } catch {
        // 拿不到焦点也继续
      }
    }
  }

  function stopAutoPan(): void {
    dragPointer = null;
    if (autoPanRaf) {
      cancelAnimationFrame(autoPanRaf);
      autoPanRaf = 0;
    }
  }

  /** 拖动中把指针位置记下来；越靠近画布左右边缘平移速度越快。 */
  function armAutoPan(x: number, y: number): void {
    dragPointer = { x, y };
    if (autoPanRaf) return;
    autoPanLast = performance.now();
    const step = (now: number): void => {
      autoPanRaf = 0;
      if (!drag || drag.kind === 'overview' || !dragPointer || !data || disposed) {
        dragPointer = null;
        return;
      }
      const dt = Math.min(0.05, Math.max(0.004, (now - autoPanLast) / 1000));
      autoPanLast = now;
      const p = plot();
      const v = currentViewport();
      const { x, y } = dragPointer;
      const edge = Math.max(24, Math.min(64, p.w * 0.04));
      const leftEdge = KEY_W + edge;
      const rightEdge = p.x + p.w - edge;
      let dir = 0;
      if (x < leftEdge) dir = -1;
      else if (x > rightEdge) dir = 1;
      if (dir !== 0) {
        const factor = dir < 0
          ? Math.min(3, 1 + (leftEdge - x) / Math.max(40, edge))
          : Math.min(3, 1 + (x - rightEdge) / Math.max(40, edge));
        const span = v.t1 - v.t0;
        const next = panTime(v, dir * span * 0.55 * factor * dt, data.durationSec, p.h);
        if (next.t0 !== v.t0 || next.t1 !== v.t1) {
          vp = next;
          const clampedY = Math.min(Math.max(y, p.y), p.y + p.h);
          if (drag.kind === 'select' && drag.moved) {
            const time = clampTime(dir < 0 ? next.t0 : next.t1);
            const midi = Math.min(MIDI_HI, Math.max(MIDI_LO, yToMidi(clampedY, next, p)));
            const nextSel: Selection = {
              a: Math.min(drag.anchorT, time),
              b: Math.max(drag.anchorT, time),
              lo: Math.min(drag.anchorMidi, midi),
              hi: Math.max(drag.anchorMidi, midi),
            };
            selection = drag.base ? {
              a: Math.min(drag.base.a, nextSel.a),
              b: Math.max(drag.base.b, nextSel.b),
              lo: Math.min(drag.base.lo, nextSel.lo),
              hi: Math.max(drag.base.hi, nextSel.hi),
            } : nextSel;
          } else if (drag.kind === 'draw') {
            const edgeX = dir < 0 ? KEY_W + 1 : p.x + p.w - 1;
            const { i, m } = pointToFrameMidi(edgeX, clampedY);
            paintStroke(drag, drag.last.i, drag.last.m, i, m);
            drag.last = { i, m };
          } else if (drag.kind === 'erase') {
            const edgeX = dir < 0 ? KEY_W + 1 : p.x + p.w - 1;
            const { i } = pointToFrameMidi(edgeX, clampedY);
            drag.a = Math.min(drag.a, i);
            drag.b = Math.max(drag.b, i);
            const rate = frameRate();
            selection = { a: drag.a / rate, b: (drag.b + 1) / rate, lo: MIDI_LO, hi: MIDI_HI };
          } else if (drag.kind === 'playhead') {
            playheadSec = clampTime(dir < 0 ? next.t0 : next.t1);
            showPlayhead = true;
          }
          redraw();
        }
      }
      autoPanLast = now;
      autoPanRaf = requestAnimationFrame(step);
    };
    autoPanRaf = requestAnimationFrame(step);
  }

  function paintStroke(d: Extract<Drag, { kind: 'draw' }>, i0: number, m0: number, i1: number, m1: number): void {
    const [a, b] = i0 <= i1 ? [i0, i1] : [i1, i0];
    const count = totalFrames();
    if (count <= 0) return;
    if (a === b) {
      if (a >= 0 && a < count && targetF0[a]! > 0) d.frames.set(a, hzOf(m1));
      return;
    }
    for (let i = Math.max(0, a); i <= Math.min(count - 1, b); i += 1) {
      if (!(targetF0[i]! > 0)) continue;
      const m = m0 + (m1 - m0) * ((i - i0) / (i1 - i0));
      d.frames.set(i, hzOf(m));
    }
  }

  canvas.addEventListener('pointerdown', (event) => {
    if (!data) return;
    if (event.button === 2 && tool !== 'draw') return;
    if (event.button !== 0 && event.button !== 2) return;
    event.preventDefault();
    blurActiveControl();
    noteClickInSelection = false;
    const { x, y } = localPoint(event);
    const v = currentViewport();
    const p = plot();
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      // 拿不到指针捕获也能拖，只是拖出画布就停
    }
    if (y < p.y) {
      if (event.button !== 0) return;
      if (playing) stopPlayback();
      // 选择工具下点上方频谱 / 时间尺区域：顺手取消当前框选。
      if (tool === 'select' && selection) selection = null;
      drag = { kind: 'playhead' };
      armAutoPan(x, y);
      playheadSec = snapTime(clampTime(xToTime(Math.max(KEY_W, x), v, p)), v, p, 7, event.altKey);
      showPlayhead = true;
      redraw();
      return;
    }
    if (x < KEY_W) {
      drag = null;
      return;
    }
    const { i, m } = pointToFrameMidi(x, y);
    if (tool === 'cut') {
      if (event.button !== 0) return;
      const index = hitNoteIndex(x, y);
      const note = index >= 0 ? editorNotes[index]! : null;
      if (note && i - note.a >= 2 && note.b - i >= 2) {
        selection = null;
        if (tune) tune = null;
        applyOp({ a: i, b: i + 1, kind: 'cut' });
      }
      return;
    }
    if (tool === 'draw') {
      if (event.button === 2) {
        drag = { kind: 'erase', a: i, b: i };
        armAutoPan(x, y);
        redraw();
        return;
      }
      const stroke: Extract<Drag, { kind: 'draw' }> = {
        kind: 'draw', frames: new Map(), last: { i, m }, start: { i, m },
      };
      drag = stroke;
      armAutoPan(x, y);
      paintStroke(stroke, i, m, i, m);
      redraw();
      return;
    }
    if (event.button !== 0) return;
    if (tune) {
      tune = null;
      rebuildTarget();
    }
    const noteIndex = hitNoteIndex(x, y);
    if (noteIndex >= 0) {
      const note = editorNotes[noteIndex]!;
      const rate = frameRate();
      const overlapsSel = selection && note.a / rate < selection.b && note.b / rate > selection.a;
      if (event.shiftKey && selection) {
        selection = {
          a: Math.min(selection.a, note.a / rate),
          b: Math.max(selection.b, note.b / rate),
          lo: MIDI_LO,
          hi: MIDI_HI,
        };
      } else if (!overlapsSel) {
        selection = { a: note.a / rate, b: note.b / rate, lo: MIDI_LO, hi: MIDI_HI };
      }
      // 单击已经在选区内的音符（没拖动）＝取消选区；拖它仍可移调。
      noteClickInSelection = Boolean(selection && overlapsSel);
      const range = selectionFrames() ?? { a: note.a, b: note.b };
      drag = { kind: 'note', noteIndex, range, startY: y, delta: 0 };
      armAutoPan(x, y);
      // 拖音符时按当前音高一直响着（跟着手动），松手释放
      const pv = ensurePreview();
      void pv.resume();
      pv.holdTone(hzOf(note.midi + currentKey()));
      syncActions();
      redraw();
      return;
    }
    drag = {
      kind: 'select',
      anchorT: snapTime(clampTime(xToTime(x, v, p)), v, p, 7, event.altKey),
      anchorMidi: Math.min(MIDI_HI, Math.max(MIDI_LO, yToMidi(y, v, p))),
      startX: x,
      startY: y,
      moved: false,
      base: event.shiftKey ? selection : null,
    };
    armAutoPan(x, y);
    if (!event.shiftKey) selection = null;
    syncActions();
    redraw();
  });

  canvas.addEventListener('pointermove', (event) => {
    if (!data) return;
    const { x, y } = localPoint(event);
    if (drag && drag.kind !== 'overview') {
      dragPointer = { x, y };
      armAutoPan(x, y);
    }
    const v = currentViewport();
    const p = plot();
    const inPlot = x >= KEY_W && x <= p.x + p.w && y >= p.y && y <= p.y + p.h;
    const inKey = x < KEY_W && y >= p.y && y <= p.y + p.h;
    const midiNow = inPlot || inKey ? Math.round(yToMidi(y, v, p)) : null;
    const prevMidi = hover?.midi ?? null;
    hover = { x, y, midi: midiNow };
    if (inPlot) {
      const time = clampTime(xToTime(x, v, p));
      const midiExact = yToMidi(y, v, p);
      cursorEl.textContent = t.mixerCursor(
        clockTime(time, true), noteName(Math.round(midiExact)), hzOf(midiExact).toFixed(1),
      );
    } else {
      cursorEl.textContent = '';
    }
    const current = drag;
    if (!current) {
      applyHoverCursor(x, y);
      if (midiNow !== prevMidi) redraw();
      return;
    }
    if (current.kind === 'overview') return;
    if (current.kind === 'playhead') {
      playheadSec = snapTime(clampTime(xToTime(Math.min(Math.max(x, KEY_W), p.x + p.w), v, p)), v, p, 7, event.altKey);
      showPlayhead = true;
      redraw();
      return;
    }
    if (current.kind === 'note') {
      const rawDelta = (current.startY - y) / v.pxPerSemitone;
      const delta = event.altKey ? Math.round(rawDelta * 10) / 10 : Math.round(rawDelta);
      if (delta !== current.delta) {
        current.delta = delta;
        previewShift = delta === 0 ? null : { a: current.range.a, b: current.range.b, delta };
        const note = editorNotes[current.noteIndex];
        if (note && preview) preview.moveTone(hzOf(note.midi + delta + currentKey()));
        redraw();
      }
      return;
    }
    if (current.kind === 'draw') {
      const { i, m } = pointToFrameMidi(x, y);
      if (event.shiftKey) {
        current.frames.clear();
        paintStroke(current, current.start.i, current.start.m, i, m);
      } else {
        paintStroke(current, current.last.i, current.last.m, i, m);
      }
      current.last = { i, m };
      redraw();
      return;
    }
    if (current.kind === 'erase') {
      const { i } = pointToFrameMidi(x, y);
      current.a = Math.min(current.a, i);
      current.b = Math.max(current.b, i);
      const rate = frameRate();
      selection = { a: current.a / rate, b: (current.b + 1) / rate, lo: MIDI_LO, hi: MIDI_HI };
      redraw();
      return;
    }
    if (current.kind === 'select') {
      if (Math.abs(x - current.startX) > 3 || Math.abs(y - current.startY) > 3) current.moved = true;
      if (!current.moved) return;
      const time = snapTime(clampTime(xToTime(Math.min(Math.max(x, KEY_W), p.x + p.w), v, p)), v, p, 7, event.altKey);
      const midi = Math.min(MIDI_HI, Math.max(MIDI_LO, yToMidi(Math.min(Math.max(y, p.y), p.y + p.h), v, p)));
      const next: Selection = {
        a: Math.min(current.anchorT, time),
        b: Math.max(current.anchorT, time),
        lo: Math.min(current.anchorMidi, midi),
        hi: Math.max(current.anchorMidi, midi),
      };
      selection = current.base
        ? {
          a: Math.min(current.base.a, next.a),
          b: Math.max(current.base.b, next.b),
          lo: Math.min(current.base.lo, next.lo),
          hi: Math.max(current.base.hi, next.hi),
        }
        : next;
      redraw();
    }
  });

  function finishDrag(event: PointerEvent): void {
    const finished = drag;
    drag = null;
    noteClickInSelection = false;
    stopAutoPan();
    previewShift = null;
    preview?.releaseTone();
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // 指针捕获已经释放
    }
    if (!finished || !data) {
      redraw();
      return;
    }
    if (finished.kind === 'note') {
      if (finished.delta !== 0) {
        applyOp({ a: finished.range.a, b: finished.range.b, kind: 'shift', semitones: finished.delta });
      } else if (noteClickInSelection) {
        // 单击选区内的曲线 / 音符：取消框选
        clearSelection();
        return;
      } else {
        rebuildTarget();
        syncActions();
        redraw();
      }
      return;
    }
    if (finished.kind === 'draw') {
      const op = drawOpFromFrames(finished.frames);
      if (op) {
        const rate = frameRate();
        selection = { a: op.a / rate, b: op.b / rate, lo: MIDI_LO, hi: MIDI_HI };
        applyOp(op);
      } else {
        syncActions();
        redraw();
      }
      return;
    }
    if (finished.kind === 'erase') {
      applyOp({ a: finished.a, b: finished.b + 1, kind: 'source', source: 'plan' });
      return;
    }
    if (finished.kind === 'select') {
      if (!finished.moved) {
        selection = finished.base;
        if (!finished.base) {
          const { x } = localPoint(event);
          const v = currentViewport();
          const p = plot();
          // 只是点了一下空白：清掉框选，把播放头放到点击的时间
          if (x >= KEY_W) {
            if (playing) stopPlayback();
            playheadSec = snapTime(clampTime(xToTime(Math.min(x, p.x + p.w), v, p)), v, p, 7, event.altKey);
            showPlayhead = true;
          }
        }
      }
      syncActions();
      redraw();
      return;
    }
    syncActions();
    redraw();
  }
  canvas.addEventListener('pointerup', finishDrag);
  canvas.addEventListener('pointercancel', (event) => {
    drag = null;
    noteClickInSelection = false;
    stopAutoPan();
    previewShift = null;
    preview?.releaseTone();
    try {
      canvas.releasePointerCapture(event.pointerId);
    } catch {
      // 指针捕获已经释放
    }
    rebuildTarget();
    redraw();
  });
  canvas.addEventListener('pointerleave', () => {
    if (drag) return;
    hover = null;
    cursorEl.textContent = '';
    redraw();
  });
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());

  canvas.addEventListener('dblclick', (event) => {
    if (!data) return;
    const { x, y } = localPoint(event);
    const v = currentViewport();
    const p = plot();
    if (x < KEY_W || y < p.y || y > p.y + p.h) return;
    if (tool === 'select') {
      const index = hitNoteIndex(x, y);
      if (index < 0) {
        resetView();
        return;
      }
      const note = editorNotes[index]!;
      const rate = frameRate();
      selection = { a: note.a / rate, b: note.b / rate, lo: MIDI_LO, hi: MIDI_HI };
      applyOp({ a: note.a, b: note.b, kind: 'snap' });
      return;
    }
    if (tool === 'cut') {
      const i = Math.round(xToTime(x, v, p) * frameRate());
      const rate = frameRate();
      const tolerance = Math.max(3, (6 / Math.max(1, p.w / (v.t1 - v.t0))) * rate);
      for (let k = 1; k < editorNotes.length; k += 1) {
        const prev = editorNotes[k - 1]!;
        const cur = editorNotes[k]!;
        if (prev.b === cur.a && Math.abs(cur.a - i) <= tolerance) {
          applyOp({ a: prev.a, b: cur.b, kind: 'join' });
          return;
        }
      }
      return;
    }
    resetView();
  });

  canvas.addEventListener('wheel', (event) => {
    if (!data) return;
    event.preventDefault();
    const { x, y } = localPoint(event);
    const v = currentViewport();
    const p = plot();
    const duration = data.durationSec;
    const height = p.h;
    const zoom = Math.exp(-event.deltaY * 0.0015);
    if (event.ctrlKey || event.metaKey) {
      const anchor = Math.min(duration, Math.max(0, xToTime(Math.min(Math.max(x, KEY_W), p.x + p.w), v, p)));
      vp = zoomTime(v, zoom, anchor, duration, height);
    } else if (event.shiftKey) {
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      vp = panTime(v, (delta / p.w) * (v.t1 - v.t0), duration, height);
    } else if (event.altKey) {
      const anchor = Math.min(MIDI_HI, Math.max(MIDI_LO, yToMidi(Math.min(Math.max(y, p.y), p.y + p.h), v, p)));
      vp = zoomPitch(v, zoom, anchor, duration, height);
    } else if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      vp = panTime(v, (event.deltaX / p.w) * (v.t1 - v.t0), duration, height);
    } else {
      vp = panPitch(v, -event.deltaY * 0.02, duration, height);
    }
    redraw();
  }, { passive: false, signal: ctx.signal });

  function overviewMove(event: PointerEvent): void {
    if (!data) return;
    const rect = overview.getBoundingClientRect();
    const x = Math.min(overviewW, Math.max(0, event.clientX - rect.left));
    const time = (x / Math.max(1, overviewW)) * data.durationSec;
    const v = currentViewport();
    const span = v.t1 - v.t0;
    vp = clampViewport({ ...v, t0: time - span / 2, t1: time + span / 2 }, data.durationSec, plot().h);
    redraw();
  }
  overview.addEventListener('pointerdown', (event) => {
    if (!data || event.button !== 0) return;
    overview.setPointerCapture(event.pointerId);
    drag = { kind: 'overview' };
    overviewMove(event);
  });
  overview.addEventListener('pointermove', (event) => {
    if (drag?.kind === 'overview') overviewMove(event);
  });
  const endOverview = (event: PointerEvent): void => {
    if (drag?.kind === 'overview') drag = null;
    try {
      overview.releasePointerCapture(event.pointerId);
    } catch {
      // 指针捕获已经释放
    }
  };
  overview.addEventListener('pointerup', endOverview);
  overview.addEventListener('pointercancel', endOverview);

  // ── 快捷键 ──────────────────────────────────────────────────────────────
  /** Esc 在调音台内永远就地消费，不能冒泡到 Coopanion 宿主（宿主把 Esc 当返回上一页）。 */
  function swallowEscape(event: KeyboardEvent): void {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  }
  function onKeyDown(event: KeyboardEvent): void {
    if (disposed) return;
    if (event.key === 'Escape') {
      swallowEscape(event);
      if (results?.isOpen()) results.close();
      else if (helpOpen) toggleHelp(false);
      else if (tune) cancelTune();
      else if (selection) clearSelection();
      return;
    }
    if (results?.isOpen()) return;
    const target = event.target as HTMLElement | null;
    // 输入框里打字时让出快捷键；下拉框与按钮上的焦点先移开再跑快捷键，
    // 否则空格会触发按钮点击 / 打开下拉、↑↓ 被下拉选项吃掉。
    if (target && (
      target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
    )) return;
    if (target && (target.tagName === 'SELECT' || target.tagName === 'BUTTON')) {
      try {
        target.blur();
      } catch {
        // 忽略
      }
    }
    if (helpOpen) {
      if (event.key === '?') {
        toggleHelp(false);
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!data) return;
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    let used = true;
    if (tune) {
      used = false;
    } else if (event.code === 'Space') {
      void togglePlay();
    } else if (mod && key === 'z' && !event.shiftKey) {
      undo();
    } else if (mod && ((key === 'z' && event.shiftKey) || key === 'y')) {
      redo();
    } else if (mod && !event.shiftKey && key === 'c') {
      copySelection();
    } else if (mod && !event.shiftKey && key === 'v') {
      pasteAtPlayhead();
    } else if (mod && key === 'a') {
      selectAll();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      panViewportBy((event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 0.5 : 0.15));
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      shiftSelection((event.key === 'ArrowUp' ? 1 : -1) * (event.shiftKey ? 12 : 1));
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      resetSelection();
    } else if (!mod && (key === 'v' || key === '1')) {
      setTool('select');
    } else if (!mod && (key === 'b' || key === '2')) {
      setTool('draw');
    } else if (!mod && (key === 'k' || key === '3')) {
      setTool('cut');
    } else if (!mod && key === 'j') {
      joinSelection();
    } else if (!mod && key === 'l') {
      toggleLoop();
    } else if (!mod && key === 'f') {
      fitSelectionOrAll();
    } else if (event.key === '?' || (event.shiftKey && event.code === 'Slash')) {
      toggleHelp(true);
    } else {
      used = false;
    }
    if (used) {
      event.preventDefault();
      event.stopPropagation();
    }
  }
  window.addEventListener('keydown', onKeyDown, { capture: true, signal: ctx.signal });
  // 宿主可能在 keyup 上也监听 Esc；这里一并拦掉，避免松开按键时被宿主导航走。
  window.addEventListener('keyup', (event) => {
    if (disposed) return;
    if (event.key === 'Escape') swallowEscape(event);
  }, { capture: true, signal: ctx.signal });

  // 有未保存改动时离开页面先拦一下（保存很快，只在防抖窗口内触发）。
  const onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (!isDirty()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  window.addEventListener('beforeunload', onBeforeUnload, { signal: ctx.signal });

  // ── 加载会话 ────────────────────────────────────────────────────────────
  function clearState(): void {
    state.hidden = true;
    state.textContent = '';
  }

  async function load(): Promise<void> {
    if (!sessionId) {
      // 每次打开调音台都空选：只把最近翻唱和翻唱库列出来，等用户点会话再载入曲线。
      try {
        const [sres, lres] = await Promise.all([
          ctx.invoke<{ sessions?: typeof sessionList }>('mixerSessions'),
          ctx.invoke<{ entries?: typeof libraryEntries }>('libraryState'),
        ]);
        if (disposed) return;
        sessionList = Array.isArray(sres?.sessions) ? sres.sessions : [];
        libraryEntries = Array.isArray(lres?.entries) ? lres.entries : [];
      } catch {
        // 列表读不到时按空处理
      }
      renderSidebar();
      applySidebar();
      state.hidden = false;
      state.textContent = sessionList.length ? t.mixerPickSession : t.mixerNoSession;
      state.classList.remove('is-bad');
      setStatus(sessionList.length ? t.mixerPickSession : t.mixerNoSession);
      return;
    }
    state.hidden = false;
    state.textContent = t.mixerLoading;
    state.classList.remove('is-bad');
    setStatus(t.mixerLoading);
    try {
      const res = await ctx.invoke<MixerData>('mixerData', [sessionId]);
      if (disposed) return;
      // 核对 id，避免悄悄打开错的那首。
      if (!res?.session || res.session.id !== sessionId) {
        state.textContent = t.mixerMissing(sessionId);
        state.classList.add('is-bad');
        setStatus(t.mixerMissing(sessionId), true);
        return;
      }
      appliedShift = res.singable?.shift ?? 0;
      // 该会话上次还没写入成品的变调（切走前改过）也一并恢复；已重跑写入后自动清掉。
      const storedKey = readPendingKey();
      keyShift = storedKey !== null && storedKey !== appliedShift ? storedKey : appliedShift;
      if (keyShift === appliedShift) {
        try { window.localStorage.removeItem(pendingKeyStorageKey()); } catch { /* ignore */ }
      }
      data = res.singable ? { ...res, singable: shiftedSingable(res.singable) } : res;
      // 会话里保存的手动伴奏移调（mix.accShift）：有就恢复成手动模式，没有就是自动匹配。
      const savedAcc = res.session.mix ? res.session.mix.accShift : undefined;
      accManual = typeof savedAcc === 'number' && Number.isFinite(savedAcc) ? clampAccShift(savedAcc) : null;
      accSave = null;
      rawF0 = Array.isArray(res.f0?.raw) ? res.f0.raw : [];
      baseF0 = Array.isArray(res.f0?.plan) && res.f0.plan.length ? res.f0.plan : rawF0;
      history = createHistory(normalizeOps(res.ops));
      savedOps = history.present;
      legacyEdited = Boolean(res.edited) && history.present.length === 0;
      appliedSpans = loadAppliedSpans();
      pendingSummaryCache = null;
      outputFiles = [];
      pickedResultFile = null;
      loadCompare();
      results?.reset(sessionId);
      void results?.refresh();
      resetMixForm();
      renderSidebar();
      applySidebar();
      void refreshSessions();
      void refreshLibrary();
      void refreshMixerState();
      if (res.singable?.source !== 'cache') hoarseAutoTried.delete(res.session.voice || '');
      saveState = 'saved';
      saveError = '';
      tune = null;
      tool = 'select';
      rebuildTarget();
      vp = fitViewport(res.durationSec, plot().h);
      selection = null;
      playheadSec = 0;
      showPlayhead = false;
      const sourceName = (res.session.source?.name || '').replace(/\.[a-z0-9]{1,5}$/i, '');
      sub.textContent = `${sourceName || t.mixerSessionLabel(sessionId)} · ${clockTime(res.durationSec)}${res.edited ? ` · ${t.mixerEditedTag}` : ''}`;
      sub.title = `${sessionId}${res.edited ? ` · ${t.mixerEditedTag}` : ''}`;
      syncKeyBox();
      keyBox.hidden = false;
      syncAccBox();
      if (!selectedVoice || res.session.voice === selectedVoice) selectedVoice = res.session.voice || selectedVoice;
      updateBandLegend();
      populateVoiceSelect();
      void loadVoices();
      buildLayerButtons();
      toolbar.hidden = false;
      toolbar.classList.add('is-enter');
      legend.hidden = false;
      legend.classList.add('is-enter');
      setBusy('');
      refreshTip();
      clearState();
      syncActions();
      refreshStatus();
      const preferred = (['dry', 'lead', 'vocals', 'inst', 'orig', 'back'] as MixerLayerId[])
        .find((id) => res.layers.some((item) => item.id === id && item.available));
      if (preferred) void loadLayer(preferred);
      redraw();
    } catch (err) {
      if (disposed) return;
      const statusCode = (err as { status?: unknown }).status;
      state.hidden = false;
      state.textContent = statusCode === 401
        ? t.mixerNeedLogin
        : t.mixerLoadFailed(err instanceof Error ? err.message : String(err));
      state.classList.add('is-bad');
      setStatus(state.textContent, true);
    }
  }

  const previousTitle = document.title;
  document.title = t.mixerTitle;
  const observer = new ResizeObserver(() => resize());
  observer.observe(stage);
  observer.observe(overview);
  results = createMixerResults({
    ctx,
    t,
    sessionId,
    root,
    getData: () => data,
    getSelection: getSelectionSec,
    selectRange: selectRangeSec,
    hasEdits,
    flushSave,
    setStatus: (text, bad = false) => setStatus(text, bad),
    setBusy: (text) => setBusy(text),
    onSession: applyResultSession,
    playFile: playResultFile,
    chooseOutput: chooseResultOutput,
    stopPlayback: () => { if (playing) stopPlayback(); },
    getKeyShift: () => keyShift,
    ensureEngine: ensureMixerEngine,
    notify: showToast,
  });
  // 调音台打开期间给引擎续保活租约（45 秒一次，租约 90 秒）；不拉起手动停止 / 未启动的引擎。
  const keepAlivePing = (): void => {
    if (disposed || !sessionId) return;
    void ctx.invoke('mixerKeepAlive', [sessionId, true]).catch(() => undefined);
  };
  keepAlivePing();
  const keepAliveTimer = window.setInterval(keepAlivePing, 45_000);
  ctx.own({
    dispose: () => {
      disposed = true;
      window.clearInterval(keepAliveTimer);
      if (sessionId) void ctx.invoke('mixerKeepAlive', [sessionId, false]).catch(() => undefined);
      results?.dispose();
      results = null;
      hoarsePollSeq += 1;
      if (sepPollTimer) {
        window.clearTimeout(sepPollTimer);
        sepPollTimer = 0;
      }
      stopLibraryAudio();
      if (libAudioUrl) {
        URL.revokeObjectURL(libAudioUrl);
        libAudioUrl = null;
      }
      libAudioEl.remove();
      stopCandAudio();
      candAudioEl.remove();
      observer.disconnect();
      if (saveTimer) {
        saveTimer.dispose();
        saveTimer = null;
      }
      if (playRaf) {
        cancelAnimationFrame(playRaf);
        playRaf = 0;
      }
      if (preview) {
        preview.onEnded = null;
        preview.dispose();
        preview = null;
      }
      if (raf) cancelAnimationFrame(raf);
      if (root.open) root.close();
      root.remove();
      document.title = previousTitle;
    },
  });
  // Esc 不再退出调音台：拦截 dialog 默认关闭与冒泡（退出全屏 / 清选区 / 关抽屉由各自逻辑处理）。
  root.addEventListener('cancel', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  ctx.root.append(root);
  try { root.showModal(); } catch { /* 环境不支持 modal 时降级成普通覆盖层 */ }
  root.classList.add('is-enter');
  // 先落主题属性与配色再画底，避免等会话数据时露出宿主页面底色。
  applyTheme(theme);
  resize();
  void load();
}
