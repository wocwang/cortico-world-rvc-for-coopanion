import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMixerHash, mixerPanelHash, mixerSessionFromHash, mixerUrl, rvcCoverHash } from '../src/webui/mixer/route.ts';
import { MIXER_THEME_IDS, normalizeMixerTheme } from '../src/webui/mixer/themes.ts';

const panelSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/panel.ts', import.meta.url)), 'utf8');
const resultsSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/results.ts', import.meta.url)), 'utf8');
const clientSource = readFileSync(fileURLToPath(new URL('../src/webui/client.ts', import.meta.url)), 'utf8');
const styleSource = readFileSync(fileURLToPath(new URL('../src/webui/style.css', import.meta.url)), 'utf8');

describe('调音台路由', () => {
  it('挂在翻唱面板上并带上会话编号，不新增面板页签', () => {
    expect(mixerPanelHash('20261224-120000-abcd')).toBe(
      '#/provider/world%3Arvc/cover?mixer=20261224-120000-abcd',
    );
    expect(rvcCoverHash()).toBe('#/provider/world%3Arvc/cover');
  });

  it('打开地址把 127.0.0.1 换成 localhost 并落到根 WebUI，交给系统浏览器', () => {
    expect(mixerUrl({ protocol: 'http:', hostname: '127.0.0.1', port: '17788' }, 'a/b c')).toBe(
      'http://localhost:17788/#/provider/world%3Arvc/cover?mixer=a%2Fb%20c',
    );
    expect(mixerUrl({ protocol: 'http:', hostname: 'localhost', port: '8848' }, 'id1')).toBe(
      'http://localhost:8848/#/provider/world%3Arvc/cover?mixer=id1',
    );
    expect(mixerUrl({ protocol: 'https:', hostname: 'rvc.example', port: '' }, 'id2')).toBe(
      'https://rvc.example/#/provider/world%3Arvc/cover?mixer=id2',
    );
  });

  it('从 location.hash 里取回的会话编号与写入的一致', () => {
    expect(mixerSessionFromHash(mixerPanelHash('20261224-120000-abcd'))).toBe('20261224-120000-abcd');
    expect(mixerSessionFromHash('#/provider/world%3Arvc/cover')).toBe('');
    expect(mixerSessionFromHash('#/provider/world%3Arvc/cover?mixer=')).toBe('');
    expect(mixerSessionFromHash('')).toBe('');
    expect(mixerSessionFromHash(mixerPanelHash('a b/c'))).toBe('a b/c');
    // 空选打开的 `?mixer=` 仍算调音台路由，不能落回普通翻唱页
    expect(isMixerHash('#/provider/world%3Arvc/cover?mixer=')).toBe(true);
    expect(isMixerHash(mixerPanelHash('abc'))).toBe(true);
    expect(isMixerHash('#/provider/world%3Arvc/cover')).toBe(false);
    expect(isMixerHash('')).toBe(false);
  });

  it('返回在 Electron 里只改 hash 回翻唱页；系统浏览器里只尝试关标签页并给提示，不跳到整页 WebUI；调音台不注册成独立面板页签', () => {
    expect(panelSource).toMatch(/if \(\/Electron\|Coopanion\/i\.test\(navigator\.userAgent\)\) \{[\s\S]*window\.location\.hash = rvcCoverHash\(\)/);
    expect(panelSource).toContain('window.close();');
    expect(panelSource).toContain('mixerCloseHint');
    expect(clientSource).not.toContain('mixer: mixerPanel');
    expect(clientSource).toContain('recentSheet.el, sheet, audio, resultLine, dlRow,');
    expect(clientSource).toContain('mixerRow, librarySheet.el,');
    expect(clientSource).not.toContain('refineSheet.el, mixerRow, waveSheet.el');
    expect(clientSource).toContain('cover: coverPanel,');
    expect(clientSource).toContain('if (isMixerHash(window.location.hash)) {');
  });

  it('调音台沿用深色系工作台：不再跟随宿主 / 浏览器明暗，不提供浅色切换；字阶圆角动效对齐设计系统', () => {
    expect(panelSource).toContain('function applyTheme');
    expect(panelSource).toContain('root.dataset.mixerTheme = theme');
    expect(panelSource).toContain("root.dataset.mixerResolved = 'dark'");
    expect(panelSource).not.toContain('prefers-color-scheme');
    expect(panelSource).not.toContain('resolveTheme(');
    expect(panelSource).not.toContain('themeBar');
    expect(panelSource).toContain('readMixerPalette(root)');
    expect(panelSource).toContain('palette,');
    expect(styleSource).toContain('--rvc-mx-bg:');
    expect(styleSource).toContain('.rvc-mixer-seg-btn');
    expect(styleSource).toContain('--rvc-mx-fs-16:');
    expect(styleSource).toContain('--rvc-mx-r: 12px;');
    expect(styleSource).toContain('--rvc-mx-dur: 750ms;');
    expect(styleSource).toContain('prefers-reduced-motion');
  });

  it('多套深色配色主题：深蓝 / 墨绿 / 紫夜 / 暖夜，选择会记住并重读 Canvas 配色', () => {
    expect(MIXER_THEME_IDS).toEqual(['dark', 'forest', 'violet', 'sunset']);
    expect(normalizeMixerTheme('forest')).toBe('forest');
    expect(normalizeMixerTheme('unknown')).toBe('dark');
    expect(normalizeMixerTheme(null)).toBe('dark');
    expect(panelSource).toContain('rvc-mixer-theme-select');
    expect(panelSource).toContain('MIXER_THEME_IDS');
    expect(panelSource).toContain('localStorage.getItem(MIXER_THEME_STORAGE_KEY)');
    expect(panelSource).toContain('localStorage.setItem(MIXER_THEME_STORAGE_KEY, theme)');
    expect(panelSource).toContain('ctx.memo.set(MIXER_THEME_MEMO_KEY, theme)');
    expect(panelSource).toContain('themeSelect.addEventListener(\'change\'');
    expect(panelSource).toContain('applyTheme(theme)');
    for (const id of ['forest', 'violet', 'sunset']) {
      expect(styleSource).toContain(`dialog.rvc-mixer[data-mixer-theme="${id}"]`);
    }
    expect(styleSource).toContain('.rvc-mixer .rvc-mixer-theme-select');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    for (const key of ['mixerThemeLabel', 'mixerThemeTitle', 'mixerThemeDark', 'mixerThemeForest', 'mixerThemeViolet', 'mixerThemeSunset']) {
      expect(textSource).toContain(key);
    }
  });

  it('Esc 不再退出调音台：拦截 dialog cancel、keydown/keyup 捕获并 stopImmediatePropagation；全屏按钮已移除；返回只能点按钮', () => {
    expect(panelSource).toContain('function swallowEscape');
    expect(panelSource).toContain('event.stopImmediatePropagation');
    expect(panelSource).toContain("if (event.key === 'Escape') {\n      swallowEscape(event);");
    expect(panelSource).toContain("window.addEventListener('keyup'");
    expect(panelSource).toMatch(/root\.addEventListener\('cancel', \(event\) => \{[\s\S]*?event\.preventDefault\(\);/);
    expect(panelSource).not.toMatch(/cancel'[\s\S]{0,160}leave\(/);
    expect(panelSource).not.toContain('requestFullscreen');
    expect(panelSource).toContain('onClick: () => leave()');
  });

  it('左侧栏承载翻唱页功能：会话切换、成品选择、混音参数、翻唱库', () => {
    expect(panelSource).toContain("ui.h('aside', 'rvc-mixer-side')");
    expect(panelSource).toContain('mixerSessions');
    expect(panelSource).toContain('switchSession');
    expect(panelSource).toContain("ctx.invoke<{ job?: { at?: number } }>('remix'");
    expect(panelSource).toContain('libraryFile');
    expect(panelSource).toContain('rvc-mixer-fold');
    expect(panelSource).toContain('rvc-mixer-side-collapse');
    expect(panelSource).toContain('rvc-mixer-side-open');
    expect(panelSource).not.toContain('rvc-mixer-sidebar-btn');
    expect(resultsSource).toContain('reset(nextSessionId?: string)');
    expect(resultsSource).toContain('selectOutput(path: string)');
    expect(styleSource).toContain('.rvc-mixer-work');
    expect(styleSource).toContain('.rvc-mixer-side');
    expect(styleSource).toContain('.rvc-mixer-fold');
    // 全屏翻唱页并非目标，已经从翻唱页移除
    expect(clientSource).not.toContain('rvc-studio');
  });

  it('调音台顶栏权重选择与「重跑改动」：音高只重跑改过的片段，换音色/改调整首重跑；保留选段重跑与跟踪器', () => {
    expect(panelSource).toContain('rvc-mixer-select');
    expect(panelSource).toContain('rvc-mixer-rerun');
    expect(panelSource).toContain('mixerRange');
    expect(panelSource).toContain("'coverRerun'");
    expect(panelSource).toContain('rerunChanges');
    expect(panelSource).toContain("'rangeConvert'");
    expect(panelSource).toContain("f0Method: 'none'");
    expect(panelSource).toContain('rememberAppliedSpans');
    expect(panelSource).toContain('diffSpans');
    expect(panelSource).toContain('spansToRanges');
    expect(panelSource).toContain('mixerVoiceTitle');
    expect(panelSource).toContain('mixerRerunTitle');
    expect(panelSource).toContain('mixerRerunWholeTitle');
    expect(panelSource).toContain('mixerRerunNothingTitle');
    expect(panelSource).toContain('mixerUndoTitle');
    expect(panelSource).toContain('mixerSaveRetryTitle');
    expect(panelSource).toContain('mixerBandTitle');
    expect(styleSource).toContain('.rvc-mixer-rerun');
    expect(styleSource).toContain('.rvc-mixer-select');
    expect(panelSource).toContain('pitch: keyShift');
    expect(resultsSource).toContain("f0Method: range.tracker");
    expect(resultsSource).toContain('f0TrackerRmvpe');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(textSource).toContain("mixerRerun: '重跑改动'");
    expect(textSource).not.toContain("mixerRerun: '整首重跑'");
    expect(textSource).toContain('只重跑改过的部分');
  });

  it('顶栏按钮叫「关闭调音台」；打开调音台不再要求先选会话，自动进入最近会话', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(textSource).toContain("mixerBack: '关闭调音台'");
    expect(textSource).not.toContain("mixerBack: '返回 RVC 页'");
    expect(textSource).toContain('mixerOpenTitle');
    expect(clientSource).toContain('mixerBtn.title = t.mixerOpenTitle');
    expect(clientSource).toContain("window.open(mixerUrl(window.location, ''), '_blank')");
    expect(clientSource).not.toContain('summaries[0]?.id');
    expect(clientSource).toContain('mixerBtn.disabled = false;');
    expect(clientSource).not.toContain('mixerBtn.disabled = !session');
    expect(panelSource).toContain('t.mixerPickSession');
    expect(panelSource).not.toContain('const latest = sessionList[0]?.id');
    expect(panelSource).toContain('sideOpenBtn.hidden = !sidebarCollapsed');
    expect(panelSource).toContain("window.history.replaceState(null, '', mixerPanelHash(sessionId))");
  });

  it('翻唱页「打开调音台」默认空选：左侧显示最近翻唱与翻唱库，选会话后才载入该会话自己的曲线', () => {
    expect(panelSource).toMatch(/if \(!sessionId\) \{[\s\S]*?每次打开调音台都空选/);
    expect(panelSource).toContain('const open = !sidebarCollapsed;');
    expect(panelSource).toContain('sideFold(\'sessions\', t.mixerSideSessions, sessionListBody(), true)');
    expect(panelSource).toContain('sideFold(\'library\', t.mixerSideLibrary, libraryListBody(), false)');
    expect(panelSource).toContain('rawF0 = Array.isArray(res.f0?.raw) ? res.f0.raw : [];');
    expect(panelSource).toContain('mixerSideOutputsHint');
    expect(panelSource).toContain('mixerSideLibraryHint');
    expect(panelSource).toContain('const sourceName = (res.session.source?.name');
    expect(panelSource).toContain('function applyOutputPitch');
    expect(panelSource).toContain('void applyOutputPitch(file, false);');
    // 0.6.36 起成品列表不再显示「变调 ±N」，pitch 数据仍保留在数据层
    expect(panelSource).not.toContain('t.mixerSideOutputPitch(file.pitch)');
    expect(panelSource).not.toContain('t.mixerSideOutputPitchUnknown');
    expect(panelSource).toContain('t.mixerEditedTag');
    // 每个会话自己的待写入变调与已保存编辑标记
    expect(panelSource).toContain('pendingKeyStorageKey');
    expect(panelSource).toContain('readPendingKey');
    expect(panelSource).toContain('writePendingKey');
    expect(panelSource).toContain('item.edited ? t.mixerEditedTag');
    const sessionSource = readFileSync(fileURLToPath(new URL('../src/session.ts', import.meta.url)), 'utf8');
    expect(sessionSource).toContain('const edited = existsSync(join(dir, \'out\', \'f0-ops.json\'))');
    expect(sessionSource).toContain('edited,');
    expect(panelSource).toContain('data = null;');
    expect(panelSource).toContain('rawF0 = [];');
  });

  it('翻唱库迷你播放器：播放/暂停、上一首/下一首、进度条与音量，切歌复用播放器', () => {
    for (const text of [
      'rvc-mixer-libplayer', 'rvc-mixer-lib-progress', 'rvc-mixer-lib-volume',
      'stepLibrary', 'toggleLibPlayer', 'playLibraryEntry', 'syncLibraryPlayer', 'paintLibRange',
    ]) {
      expect(panelSource).toContain(text);
    }
    expect(panelSource).toContain("libAudioEl.addEventListener('ended'");
    expect(panelSource).toContain("libAudioEl.addEventListener('timeupdate'");
    expect(panelSource).toContain('if (document.activeElement !== libProgress)');
    expect(panelSource).toContain('data-lib-id');
    expect(panelSource).toContain('if (playing) stopPlayback();');
    expect(panelSource).toContain('if (libCurrentId && libAudioEl.src && !libAudioEl.paused)');
    expect(styleSource).toContain('.rvc-mixer-row {\n  display: flex;\n  justify-content: flex-end;');
    expect(styleSource).toContain('.rvc-mixer-libplayer');
    expect(styleSource).toContain('.rvc-mixer-lib-disc.is-playing');
    expect(styleSource).toContain('--rvc-lib-p');
    expect(styleSource).toContain('.rvc-mixer-lib-range');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    for (const key of ['mixerSideLibraryPrev', 'mixerSideLibraryNext', 'mixerSideLibraryVolume', 'mixerSideLibraryProgress', 'mixerLibraryLoading']) {
      expect(textSource).toContain(key);
    }
  });

  it('侧栏原声行高亮、侧栏 / 折叠 / 切换会话都有过渡动画，体检中显示等待进度', () => {
    expect(panelSource).toContain('rvc-mixer-side-source-text');
    expect(panelSource).toContain("classList.add('is-switching')");
    expect(panelSource).toContain("classList.remove('is-switching')");
    expect(panelSource).toContain('mixerHoarseCheckingElapsed');
    expect(styleSource).toContain('.rvc-mixer-side-source-text');
    expect(styleSource).toContain('@keyframes rvc-mixer-fold-in');
    expect(styleSource).toContain('.rvc-mixer-fold[open] > :not(summary)');
    expect(styleSource).toContain('.rvc-mixer.is-switching .rvc-mixer-main');
    expect(styleSource).toContain('.rvc-mixer-side-body');
    expect(styleSource).toContain('prefers-reduced-motion');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(textSource).toContain('mixerHoarseCheckingElapsed');
    expect(textSource).toContain('3–5 分钟');
  });

  it('侧栏折叠改成左栏内小箭头，右上角不再有侧栏按钮；收起后左边缘小箭头可展开', () => {
    expect(panelSource).toContain('rvc-mixer-side-head');
    expect(panelSource).toContain('rvc-mixer-side-collapse');
    expect(panelSource).toContain('rvc-mixer-side-open');
    expect(panelSource).toContain('sideOpenBtn.hidden = true');
    expect(panelSource).not.toContain('sidebarBtn');
    expect(panelSource).toContain('bar.append(title, sub, keyBox, accBox, hint, grow, unsungBadge, localBadge, themeSelect, voiceSelect, rerunBtn, back)');
    expect(styleSource).toContain('.rvc-mixer-side-collapse');
    expect(styleSource).toContain('.rvc-mixer-side-open');
    expect(styleSource).toContain('.rvc-mixer-side-body');
  });

  it('左上角变调可点击：联动试听 / 音域带 / 整首重跑与选段重跑默认值', () => {
    expect(panelSource).toContain('onClick: () => nudgeKey(-1)');
    expect(panelSource).toContain('onClick: () => nudgeKey(1)');
    expect(panelSource).toContain('function nudgeKey');
    expect(panelSource).toContain('function shiftedSingable');
    expect(panelSource).toContain('function syncKeyBox');
    expect(panelSource).toContain('results?.setKeyShift(keyShift)');
    expect(panelSource).not.toMatch(/keyDown\.disabled = true/);
    expect(resultsSource).toContain('setKeyShift(shift: number)');
    expect(resultsSource).toContain('host.getKeyShift?.()');
    // 变调移动曲线与音符（成品音高坐标），音域带用音色绝对音高固定不动；命中/画笔再换算回原调
    expect(panelSource).toContain('data.singable?.baseLowMidi');
    expect(panelSource).toContain('const shiftHz = (list: number[]): number[]');
    expect(panelSource).toContain('midi: note.midi + keyShift');
    expect(panelSource).toContain('const midi = yToMidi(y, v, p) - keyShift;');
    expect(panelSource).toContain('const midi = yToMidi(Math.min(Math.max(y, p.y), p.y + p.h), v, p) - keyShift;');
    expect(panelSource).toContain('selection.lo + appliedDelta');
  });

  it('未体检音域带改灰色虚线参考且不标红音符；可自动 / 手动触发沙哑度体检', () => {
    const drawSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/draw.ts', import.meta.url)), 'utf8');
    expect(drawSource).toContain('reliableBand');
    expect(drawSource).toContain("singable.source !== 'default'");
    expect(drawSource).toContain('rgba(158, 172, 196, .06)');
    expect(panelSource).toContain('mixerLegendRangeFallback');
    expect(panelSource).toContain("'hoarseCheck'");
    expect(panelSource).toContain('maybeAutoMeasure');
    expect(panelSource).toContain('mixerHoarseFallbackNote');
    expect(panelSource).toContain('runHoarseCheckNow');
    expect(panelSource).toContain('pollHoarse');
    expect(styleSource).toContain('.rvc-mixer-key.is-pending');
    expect(styleSource).toContain('.rvc-mixer-side-bandbox');
  });

  it('左侧栏补齐输入 / 分离层 / 翻唱参数：本地原声、B 站搜歌试听、重新分离翻唱、分离档与去混响', () => {
    for (const key of [
      'mixerSideInfer', 'mixerSideInferHint', 'mixerSideInput', 'mixerSideInputHint', 'mixerSideFullCover',
      'mixerSideBiliSearch', 'mixerSideBiliUse', 'mixerSidePickSourceTitle', 'mixerSideNoSource',
    ]) {
      expect(panelSource).toContain(key);
    }
    for (const method of ["'biliSearch'", "'biliPreview'", "'biliCover'", "'cover'", "'downloadSeparator'", "'coverToggles'"]) {
      expect(panelSource).toContain(method);
    }
    expect(panelSource).toContain('ctx.pickPath(');
    expect(panelSource).toContain('ctx.setConfig(');
    expect(panelSource).toContain('buildCoverArgs');
    expect(panelSource).toContain('runFullCover');
    expect(panelSource).toContain('runBiliCover');
    expect(panelSource).toContain('sideToggle');
    expect(panelSource).toContain('sepForm.chunkMode');
    expect(panelSource).toContain('sepForm.autoKey');
    expect(panelSource).toContain('sepForm.splitLead');
    expect(panelSource).toContain('sepForm.dereverb');
    expect(panelSource).toContain('rvc-mixer-side-bilirow');
    expect(styleSource).toContain('.rvc-mixer-side-cand');
    expect(styleSource).toContain('.rvc-mixer-side-checks');
    // 后端：调音台「重新分离翻唱」可以复用会话保存的原声副本
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    expect(worldSource).toContain('sourceSessionId');
    expect(worldSource).toContain('这个会话没有保存原声副本');
    // 主次区分：只有「重新混音」用主按钮样式，「重新分离并翻唱」用次要按钮并先说明整首重跑与新建会话
    expect(panelSource).toContain("remixBtn.classList.add('rvc-mixer-side-primary')");
    expect(panelSource).toContain("fullBtn.classList.add('rvc-mixer-side-secondary')");
    expect(panelSource).not.toContain("fullBtn.classList.add('rvc-mixer-side-primary')");
    expect(panelSource).toContain('mixerSideFullCoverHint');
    expect(styleSource).toContain('.rvc-mixer-side-secondary');
    expect(styleSource).toContain('.rvc-mixer-side-warn');
  });

  it('调音台用模态 dialog 进 top layer 占满视口，盖住宿主侧栏与页头', () => {
    expect(panelSource).toContain("ui.h('dialog', 'rvc-mixer')");
    expect(panelSource).toContain('root.showModal()');
    expect(panelSource).toContain("document.title = t.mixerTitle");
    expect(styleSource).toContain('dialog.rvc-mixer');
    expect(styleSource).toContain('dialog.rvc-mixer::backdrop');
  });

  it('调音台结果编辑抽屉：选段重跑 / 体检 / 段落 / 成品 / 母带 / 导出都复用现有 world 面板方法', () => {
    expect(panelSource).toContain('createMixerResults');
    expect(panelSource).toContain('mixerResultsOpen');
    expect(panelSource).toContain('rvc-mixer-results-btn');
    expect(panelSource).toContain('playResultFile');
    expect(panelSource).toContain('flushSave');
    expect(panelSource).toContain('refineAudio');
    expect(resultsSource).toContain('createMixerResults');
    // 复用既有面板方法，不新增对外 HTTP 路由
    for (const method of [
      "'refineState'", "'rangeConvert'", "'segmentRevert'", "'rangeRevertTo'", "'refinePitch'",
      "'segmentRedo'", "'segmentMute'", "'segmentCut'", "'segmentMerge'", "'master'",
      "'exportF0Edit'", "'exportF0'", "'outputMp3'", "'librarySave'", "'refineAudio'",
    ]) {
      expect(resultsSource).toContain(method);
    }
    // 后台任务完成后只丢弃 world 里的大 base64 结果，避免整首再传一遍
    expect(resultsSource).toContain("ctx.invoke('takeResult', [true])");
    // 六个页签都带用法提示（title）
    for (const tab of ['mixerTabRange', 'mixerTabPitch', 'mixerTabSegments', 'mixerTabOutputs', 'mixerTabMaster', 'mixerTabExport']) {
      expect(resultsSource).toContain(`${tab}Title`);
    }
    expect(resultsSource).toContain('btn.title = title');
    expect(styleSource).toContain('.rvc-mixer-sheet-overlay');
    expect(styleSource).toContain('.rvc-mixer-sheet-body');
    expect(styleSource).toContain('.rvc-mixer-seg-grid');
  });

  it('状态行移到顶栏下方，任何窗口高度都能看到；操作条独立于滚动区', () => {
    expect(panelSource).toContain('body.append(toolbar, mainEl);');
    expect(panelSource).toContain('root.append(bar, foot, work, acts, helpOverlay);');
    expect(styleSource).toMatch(/\.rvc-mixer-foot \{[\s\S]*?border-bottom: 1px solid rgba\(255, 255, 255, \.05\);/);
    expect(styleSource).toMatch(/\.rvc-mixer-work \{[\s\S]*?flex: 1 1 0;/);
    expect(styleSource).toMatch(/\.rvc-mixer-body \{[\s\S]*?overflow: hidden auto;/);
    expect(styleSource).toMatch(/\.rvc-mixer-bar \{[\s\S]*?flex: none;/);
    expect(styleSource).toMatch(/\.rvc-mixer-toolbar \{[\s\S]*?flex: none;/);
    expect(styleSource).toMatch(/\.rvc-mixer-acts \{[\s\S]*?flex: none;/);
    expect(styleSource).toMatch(/\.rvc-mixer-main \{[\s\S]*?min-height: 110px;/);
    expect(styleSource).toMatch(/\.rvc-mixer-stage \{[\s\S]*?min-height: 0;/);
    expect(styleSource).toMatch(/\.rvc-mixer-foot \{[\s\S]*?flex: none;/);
    expect(styleSource).toMatch(/@media \(max-height: 620px\) \{/);
  });

  it('试听方式与 A/B 切换无缝衔接：播放中不硬停，按当前播放位置交叉淡化', () => {
    const playerSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/player.ts', import.meta.url)), 'utf8');
    expect(panelSource).toContain('startPlayback(at, true)');
    expect(panelSource).toMatch(/function setMode\(next: MixerMode\)[\s\S]*?if \(playing && data\)/);
    expect(panelSource).toMatch(/function setMode\(next: MixerMode\)[\s\S]*?const at = preview\?\.playing \? preview\.time : playheadSec/);
    expect(panelSource).toContain('const liveFrom = (): number =>');
    expect(panelSource).toContain("// 无缝切换时，新音频要等异步取音频 / 渲染完成后才能开播");
    expect(panelSource).toContain('if (!seamlessActive) playFromSec = from;');
    expect(playerSource).toContain('PREVIEW_CROSSFADE_SEC');
    expect(playerSource).toContain('fadeOutCurrent');
    expect(playerSource).toContain('createMaster');
    expect(playerSource).toContain('linearRampToValueAtTime(0');
    const playBufferBlock = playerSource.slice(playerSource.indexOf('playBuffer(buffer'), playerSource.indexOf('playSynth(options'));
    expect(playBufferBlock).toContain('fadeOutCurrent(PREVIEW_CROSSFADE_SEC)');
    expect(playBufferBlock).not.toContain('this.stop()');
  });

  it('调音台保活与写回前停播放（步骤 6）：心跳续租 + 关闭释放 + 任务前停播', () => {
    expect(panelSource).toContain("'mixerKeepAlive'");
    expect(panelSource).toContain('45_000');
    expect(panelSource).toContain('stopPlayback: () => { if (playing) stopPlayback(); }');
    expect(resultsSource).toContain('host.stopPlayback();');
    expect(resultsSource).toContain('stopPlayback(): void;');
  });

  it('成品切换不再谎报已应用的变调；记录每个成品的曲线快照并在点选时恢复', () => {
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    // 不能被成品记录改写 appliedShift（它只表示会话 conv.wav 当前的变调）
    expect(panelSource).not.toContain('appliedShift = pitch;');
    // 每个成品曲线独立：用户点选另一条成品时恢复它自己的曲线快照
    expect(panelSource).toContain('function restoreOutputCurve');
    expect(panelSource).toContain("ctx.invoke<{ ops?: EditOp[] | null }>('outputOps'");
    expect(worldSource).toContain('outputOpsFromPanel');
    expect(worldSource).toContain("if (method === 'outputOps')");
    expect(worldSource).toContain(".ops.json'");
    // 重跑前先落盘防抖中的编辑
    expect(panelSource).toMatch(/async function rerunChanges[\s\S]*?if \(!\(await flushSave\(\)\)\)/);
    // 引擎未就绪时自动拉起并显示「启动中…」
    expect(panelSource).toContain('async function ensureMixerEngine()');
    expect(panelSource).toContain("await ctx.invoke('start')");
    expect(panelSource).toContain('t.mixerEngineStarting');
    expect(panelSource).toContain('await ensureMixerEngine();');
    expect(resultsSource).toContain('ensureEngine?: () => Promise<void>;');
    expect(resultsSource).toContain('await host.ensureEngine();');
    expect(textSource).toContain("mixerEngineStarting: '启动中…'");
    // 翻唱页调音台行居中（宿主内容列），按钮靠最右
    expect(styleSource).toContain('margin-left: auto;\n  margin-right: auto;');
  });

  it('成品管理（0.6.33）：当前成品覆盖写入 + 上一版备份 + 另存/删除 + A/B 任选对比', () => {
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(worldSource).toContain('function workingOutputPath');
    expect(worldSource).toContain('session.workingOutput = rel');
    expect(worldSource).toContain('.prev.');
    expect(worldSource).toContain("if (method === 'outputSaveAs')");
    expect(worldSource).toContain("if (method === 'outputDelete')");
    expect(worldSource).toContain("if (method === 'outputWorking')");
    expect(panelSource).toContain('function compareAFile');
    expect(panelSource).toContain('function compareBFile');
    expect(panelSource).toContain('rvc-mixer-comparebar');
    expect(panelSource).toContain("'outputWorking'");
    expect(panelSource).toContain('armDeleteOutput');
    expect(panelSource).toContain('t.mixerWorkingTag');
    expect(resultsSource).toContain("'outputSaveAs'");
    expect(resultsSource).toContain("'outputDelete'");
    expect(resultsSource).toContain('t.mixerOutputDeleteConfirm');
    expect(textSource).toContain("mixerWorkingTag: '当前'");
    expect(styleSource).toContain('.rvc-mixer-out-del');
  });

  it('0.6.34：整首变调伴奏跟着移调、成品记录刷新、曲线快照缓存失效、侧栏可另存、模式改中性用词', () => {
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(worldSource).toContain('backingShift(overallPitch)');
    expect(worldSource).toContain('mixer-accomp-${accShift >= 0');
    expect(worldSource).toContain('pitch: Math.round(Number(result.session.converted.defaults.pitch) || 0)');
    expect(panelSource).not.toContain('outputOpsCache');
    expect(panelSource).toContain('async function saveCurrentAsOutput');
    expect(panelSource).toContain('saveCurrentAsOutput()');
    expect(panelSource).toContain('t.mixerSideInputPitchNote');
    expect(textSource).toContain("mixerModeHer: '合成人声'");
    expect(textSource).not.toContain("她的声音");
    expect(textSource).toContain("mixerSideInputPitchNote: '翻唱变调统一用左上角");
  });

  it('0.6.36：右上角「未重唱」指示、重跑成功浮窗、撤销/重做箭头、切成品不覆写工作曲线', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(panelSource).toContain('rvc-mixer-unsung');
    expect(panelSource).toContain('unsungBadge.hidden = !changes || !changes.hasAny;');
    expect(panelSource).toContain("ui.button('↶'");
    expect(panelSource).toContain("ui.button('↷'");
    expect(panelSource).toContain('function showToast');
    expect(panelSource).toContain('rvc-mixer-toast');
    expect(panelSource).toContain('showToast(t.mixerRerunDone);');
    expect(panelSource).toContain('showToast(t.mixerSideRemixDone);');
    expect(panelSource).toContain('notify: showToast');
    expect(resultsSource).toContain('notify?: (text: string, bad?: boolean) => void;');
    expect(resultsSource).toContain('host.notify?.(t.mixerRangeRerunDone);');
    expect(textSource).toContain("mixerUnsung: '未重唱'");
    expect(styleSource).toContain('.rvc-mixer-unsung');
    expect(styleSource).toContain('.rvc-mixer-toast');
  });

  it('0.6.37：每个成品曲线独立，切成品恢复各自曲线快照，自动保存同步写当前成品快照', () => {
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    expect(panelSource).toContain('async function pickOutputForUser');
    expect(panelSource).toContain('await restoreOutputCurve(ops);');
    expect(panelSource).toContain('snapshot: true');
    expect(worldSource).toContain('raw.snapshot !== true');
    expect(worldSource).toContain('writeSnap(payload);');
  });

  it('0.6.39：取消选区/焦点移开、暂停留原位、合成人声续播、拖动边缘自动滚动、←→平移时间线', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(panelSource).toContain('function blurActiveControl');
    expect(panelSource).toContain("if (tool === 'select' && selection) selection = null;");
    expect(panelSource).toContain('noteClickInSelection');
    expect(panelSource).toContain('function scheduleNextPhrase');
    expect(panelSource).toContain('function armAutoPan');
    expect(panelSource).toContain('function panViewportBy');
    expect(panelSource).toContain("event.key === 'ArrowLeft' || event.key === 'ArrowRight'");
    expect(panelSource).toContain('playheadSec = clampTime(at);');
    expect(textSource).toContain("keys: '← / →'");
    expect(textSource).toContain('拖到左右边缘');
  });

  it('0.6.40：合成人声试听伴奏可调且播放中实时生效，只影响试听不影响成品', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    const playerSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/player.ts', import.meta.url)), 'utf8');
    const workerSource = readFileSync(fileURLToPath(new URL('../src/python/worker.py', import.meta.url)), 'utf8');
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    // 播放层：伴奏单独成轨 + 播放中实时改增益
    expect(playerSource).toContain('export function clampPreviewAccGain');
    expect(playerSource).toContain('setAccompanimentGain(value: number): void');
    expect(playerSource).toContain('accompGain');
    // 面板：合成人声取整首移调伴奏、传给 playBuffer、侧栏滑杆实时调预览伴奏
    expect(panelSource).toContain('preview?.setAccompanimentGain(previewAccGain);');
    expect(panelSource).toContain('accompaniment: acc,');
    expect(panelSource).toContain('accompaniment: herAccomp, accompanimentGain: previewAccGain,');
    expect(panelSource).toContain('function sideSlider');
    expect(panelSource).toContain('t.mixerPreviewAcc');
    // 后端：试听只渲染合成人声（vocOnly），旧 0.6 混伴奏路径保留兼容
    expect(worldSource).toContain('vocOnly: true,');
    expect(workerSource).toContain('voc_only = bool(req.get("vocOnly"))');
    expect(workerSource).toContain('mix = acc * 0.6 + voc');
    expect(textSource).toContain("mixerPreviewAcc: '试听伴奏（合成人声）'");
    expect(textSource).toContain("mixerAccompUnavailable: (err: string) => `伴奏不可用，只放合成人声：${err}`");
    expect(styleSource).toContain('.rvc-mixer-side-slider');
  });

  it('0.6.41：未重唱片段在画布 / 时间尺 / 缩略图标出，合成人声显示「局部渲染」徽标与提示', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    const drawSource = readFileSync(fileURLToPath(new URL('../src/webui/mixer/draw.ts', import.meta.url)), 'utf8');
    // 面板：把待重跑片段与当前局部渲染段交给绘制；顶栏局部渲染徽标只在合成人声模式显示
    expect(panelSource).toContain('const pending = pendingSummary();');
    expect(panelSource).toContain('const pendingRanges = pending.ranges;');
    expect(panelSource).toContain('pendingLabel: t.mixerUnsung,');
    expect(panelSource).toContain('phraseRange,');
    expect(panelSource).toContain('phraseLabel: t.mixerLocalBadge,');
    expect(panelSource).toContain("localBadge.hidden = mode !== 'her';");
    expect(panelSource).toContain("mode === 'her' ? t.mixerHintHer : toolHint()");
    expect(panelSource).toContain("['u', t.mixerLegendPending]");
    // 绘制：卷帘琥珀底 / 虚线边 / 时间尺横条 / 缩略图标记 / 局部渲染淡蓝虚线框
    expect(drawSource).toContain('input.pendingRanges');
    expect(drawSource).toContain('input.pendingWhole');
    expect(drawSource).toContain('input.phraseRange');
    expect(drawSource).toContain('PHRASE_STROKE');
    expect(drawSource).toContain('PENDING_BAR');
    // 文案与样式
    expect(textSource).toContain("mixerLegendPending: '未重唱片段'");
    expect(textSource).toContain("mixerLocalBadge: '局部渲染'");
    expect(textSource).toContain('mixerHintHer:');
    expect(textSource).toContain("mixerBusyPhrase: '正在局部渲染这一段…'");
    expect(styleSource).toContain('.rvc-mixer-localbadge');
    expect(styleSource).toContain('.rvc-mixer-legend i.u');
  });

  it('0.6.42：变调旁有伴奏移调，默认只读显示自动值、悬停「手动移调」解锁手动 ±1 半音并可恢复自动', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    const worldSource = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
    const sessionSource = readFileSync(fileURLToPath(new URL('../src/session.ts', import.meta.url)), 'utf8');
    // 顶栏顺序：变调步进器旁就是伴奏移调
    expect(panelSource).toContain("const accBox = ui.h('div', 'rvc-mixer-key rvc-mixer-acc');");
    expect(panelSource).toContain('accBox.append(accDown, accVal, accUp, accAutoBtn, accHover);');
    // 默认只读、悬停浮出「手动移调」按钮；点击解锁 → ±1 半音步进 + 「自动」恢复
    expect(panelSource).toContain('function syncAccBox');
    expect(panelSource).toContain('function enableAccManual');
    expect(panelSource).toContain('function nudgeAcc');
    expect(panelSource).toContain('function resetAccAuto');
    expect(panelSource).toContain("ctx.invoke('mixerAccShift', [id, { accShift: value }])");
    expect(panelSource).toContain('accHover.hidden = manual;');
    expect(panelSource).toContain('accAutoBtn.hidden = !manual;');
    // 伴奏移调参与试听、待重唱判断与成品写入
    expect(panelSource).toContain('return accManual !== null ? accManual : autoAccShift();');
    expect(panelSource).toContain('function appliedAccShift');
    expect(panelSource).toContain('accChanged');
    expect(panelSource).toContain('await remixCurrent();');
    // 后端：手动值存会话 mix.accShift，混音按它移伴奏并记进成品条目
    expect(worldSource).toContain('private mixerAccShiftFromPanel');
    expect(worldSource).toContain("if (method === 'mixerAccShift') return this.mixerAccShiftFromPanel(args);");
    expect(worldSource).toContain('delete session.mix.accShift;');
    expect(worldSource).toContain('workingEntry.accShift = appliedAccShift;');
    expect(sessionSource).toContain('accShift?: number;');
    // 文案与样式
    expect(textSource).toContain("mixerAccManual: '手动移调'");
    expect(textSource).toContain("mixerAccAuto: '自动'");
    expect(textSource).toContain("mixerAccCaption: '伴奏 (半音)'");
    expect(styleSource).toContain('.rvc-mixer-acc-hover');
    expect(styleSource).toContain('.rvc-mixer-acc.is-manual');
  });

  it('0.7.0：切换成品 / 会话时伴奏移调状态同步刷新，结果刷新带回当前成品并重绘', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    // 结果编辑刷新会话时带回 workingOutput，伴奏移调待重唱判断不再按旧当前成品算
    expect(panelSource).toContain("...(typeof nextSession.workingOutput === 'string' ? { workingOutput: nextSession.workingOutput } : {}),");
    // 切成品改变调时伴奏框自动值同步刷新；切会话清空上一会话手动状态并先隐藏
    expect((panelSource.match(/syncAccBox\(\);/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(panelSource).toContain('accManual = null;');
    expect(panelSource).toContain('accSave = null;');
    // 解锁时用单独的提示，不误报「写入成品」
    expect(panelSource).toContain('setStatus(t.mixerAccUnlocked(signedSemis(accManual)));');
    expect(textSource).toContain('mixerAccUnlocked:');
  });

  it('0.7.1：复制粘贴 / 播放头与选区吸附 / Tab 焦点顺序 / 触屏窄屏适配', () => {
    const textSource = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
    expect(panelSource).toContain('canvas.tabIndex = 0;');
    expect(panelSource).toContain('function selectAll');
    expect(panelSource).toContain('function copySelection');
    expect(panelSource).toContain('function pasteAtPlayhead');
    expect(panelSource).toContain('function snapTime');
    expect(panelSource).toContain("mod && !event.shiftKey && key === 'c'");
    expect(panelSource).toContain("mod && !event.shiftKey && key === 'v'");
    expect(panelSource).toContain("btn.setAttribute('aria-pressed', id === tool ? 'true' : 'false');");
    expect(textSource).toContain("keys: 'Ctrl+C'");
    expect(textSource).toContain('mixerCopied:');
    expect(styleSource).toContain(':focus-visible');
    expect(styleSource).toContain('@media (max-width: 760px)');
    expect(styleSource).toContain('(hover: none), (pointer: coarse)');
  });
});
