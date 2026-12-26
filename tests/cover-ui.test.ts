import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const client = readFileSync(fileURLToPath(new URL('../src/webui/client.ts', import.meta.url)), 'utf8');
const text = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
const world = readFileSync(fileURLToPath(new URL('../src/world.ts', import.meta.url)), 'utf8');
const style = readFileSync(fileURLToPath(new URL('../src/webui/style.css', import.meta.url)), 'utf8');

/** 截出某个函数体，避免整份 client.ts 里的其它调用干扰断言。 */
function functionBlock(name: string): string {
  const start = client.indexOf(name);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = client.indexOf('\n    }', start);
  expect(end).toBeGreaterThan(start);
  return client.slice(start, end);
}

describe('引擎未开启时按钮可点并弹「正在启动引擎」', () => {
  it('B 站搜索 / 开始翻唱 / 转换按钮不再因引擎未就绪而置灰', () => {
    expect(client).toContain("coverBtn.disabled = busy || (action === 'cover' && !state?.uvr5) || needSource;");
    expect(client).toContain('biliBtn.disabled = busy || !state?.uvr5;');
    expect(client).toContain("convertBtn.disabled = s.job?.phase === 'working';");
    expect(client).toContain('rerunRangeBtn.disabled = busy || !session;');
    expect(client).toContain('auditionBtn.disabled = busy || !session;');
    expect(client).toContain('masterBtn.disabled = busy || !session || !session.outputs.length;');
    expect(client).not.toContain('t.notReady');
  });

  it('点击时弹浮层小窗并主动拉起引擎，后续动作等它就绪', () => {
    expect(client).toContain('function startEngineIfNeeded(): void {');
    expect(client).toContain('if (state?.ready) return;');
    expect(client).toContain('showEngineStartingPopup(ctx, t.engineStarting);');
    expect(client).toContain("void ctx.invoke('start').catch(() => undefined);");
    expect(client).toContain('startEngineIfNeeded();');
    expect(text).toContain("engineStarting: '正在启动引擎'");
    expect(text).toContain("engineStarting: 'Starting the engine'");
  });

  it('小提示做成居中浮层小窗（类似弹窗），自动淡出且不拦点击', () => {
    expect(client).toContain("el.className = 'rvc-popup';");
    expect(client).toContain("el.setAttribute('role', 'status');");
    expect(client).toContain('ctx.root.append(el);');
    expect(client).not.toContain('document.body');
    expect(style).toContain('.rvc-popup {');
    expect(style).toContain('position: fixed;');
    expect(style).toContain('pointer-events: none;');
    expect(style).toContain('animation: rvc-popup-in');
  });
});

describe('B 站候选卡片「试听」', () => {
  it('每张候选卡片（含多 P 合集的分 P）旁都有试听按钮，点它下载原声播放', () => {
    expect(client).toContain("biliPreviewing === biliKey(cand) ? t.biliPreviewStop : t.biliPreview");
    expect(client).toContain("ctx.invokeBinary('biliPreview', [cand])");
    expect(client).toContain('async function previewBiliCandidate(cand: BiliCandidate)');
    expect(client).toContain('const biliAudio = document.createElement(\'audio\');');
    expect(world).toContain("if (method === 'biliPreview') return this.biliPreviewFromPanel(args);");
    expect(world).toContain('private async biliPreviewFromPanel(args: unknown[])');
    expect(text).toContain("biliPreview: '试听'");
    expect(text).toContain("biliPreview: 'Preview'");
    expect(text).toContain("biliPreviewStop: '停止试听'");
    expect(text).toContain("biliPreviewStop: 'Stop preview'");
  });
});

describe('结果编辑选择会话后的跳转', () => {
  it('会话下拉不滚动，只刷新结果编辑数据', () => {
    const block = functionBlock('function chooseSession(');
    expect(block).not.toContain('scrollIntoView');
    expect(block).toContain('void loadRefine(id)');
    expect(block).toContain('drawWave()');
  });

  it('从最近翻唱点「继续编辑」直接打开全屏调音台并选中该会话', () => {
    const start = client.indexOf('ui.button(t.recentResume');
    const end = client.indexOf('ui.button(t.recentExport', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = client.slice(start, end);
    expect(block).toContain('chooseSession(s.id)');
    expect(block).toContain("window.open(mixerUrl(window.location, s.id), '_blank')");
    expect(block).not.toContain('scrollIntoView');
    expect(block).toContain('t.recentResumeTitle');
  });

  it('选跑调区间只展开折叠卡，不滚动页面', () => {
    expect(client).not.toContain('waveSheet.el.scrollIntoView');
    const block = functionBlock('function selectRegion(');
    expect(block).not.toContain('scrollIntoView');
    expect(block).toContain('.open = true');
  });
});

describe('选段重跑的请求级音高跟踪器', () => {
  it('下拉把 f0Method 作为本次请求参数下发，并支持「不重新追踪」', () => {
    expect(client).toContain("const f0Method = rangeF0.value === 'sw2' ? 'sw2' : noRetrack ? 'none' : 'rmvpe';");
    expect(client).toContain("rangeF0.value = s.defaults.f0Method === 'sw2' ? 'sw2' : 'rmvpe'");
    expect(client).toContain('{ value: \'none\', label: t.f0TrackerNone }');
    expect(text).toContain('f0TrackerHint');
    expect(text).toContain('f0TrackerNone');
  });

  it('标签改名为「重新追踪音高」，说明文字讲的是要不要重新检测', () => {
    expect(text).toContain("f0Tracker: '重新追踪音高'");
    expect(text).toContain("f0Tracker: 'Re-track pitch'");
    expect(text).toContain('决定重跑时要不要重新检测这一段');
    expect(text).toContain('choose whether this span is pitch-detected again');
  });

  it('没有编辑曲线时禁用「沿用已编辑的曲线」并明确提示', () => {
    expect(client).toContain('if (rangeF0None) rangeF0None.disabled = !hasCurve;');
    expect(client).toContain('if (!hasCurve && rangeF0.value === \'none\') rangeF0.value = \'rmvpe\';');
    expect(client).toContain('if (noRetrack && !(editSaved || editDirty))');
    expect(text).toContain('f0TrackerNoCurve');
    expect(text).toContain('还没有编辑过曲线');
  });

  it('编辑优先：有编辑曲线时不再锁死下拉，改检测器只补未编辑的帧', () => {
    expect(client).toContain('rangeF0.disabled = false;');
    expect(client).toContain('rangeTrackerLine.textContent = hasCurve ? t.f0TrackerCurveHint : t.f0TrackerHint;');
    expect(text).toContain('f0TrackerCurveHint');
    expect(text).toContain('所有手动编辑都优先保留');
  });

  it('重跑完成后只在冲突帧数大于 0 时提示', () => {
    expect(client).toContain('const forced = done?.forcedFrames ?? 0;');
    expect(client).toContain('${forced > 0 ? ` · ${t.rangeForcedKept(forced)}` : \'\'}');
    expect(text).toContain('rangeForcedKept');
    expect(text).toContain('因新检测判为清音而被强制保留');
  });
});

describe('导出音高拆成两个入口', () => {
  it('原始检测与编辑曲线分开命名、分开请求，中英文都能一眼分清', () => {
    expect(client).toContain("const f0Btn = ui.button(t.exportF0Raw");
    expect(client).toContain("const f0EditBtn = ui.button(t.exportF0Edit");
    expect(client).toContain("ctx.invoke<{");
    expect(client).toContain(">('exportF0', [selectedId])");
    expect(client).toContain(">('exportF0Edit', [selectedId])");
    expect(text).toContain("exportF0Raw: '导出原始检测'");
    expect(text).toContain("exportF0Edit: '导出编辑曲线'");
    expect(text).toContain("exportF0Raw: 'Export raw detection'");
    expect(text).toContain("exportF0Edit: 'Export edited curve'");
    expect(text).toContain("exportF0EditNone: '还没有编辑过的曲线'");
    expect(text).toContain("exportF0EditNone: 'No edited curve yet'");
  });

  it('没有编辑过时禁用编辑曲线导出，生成基线时明确提示', () => {
    expect(client).toContain("f0EditBtn.disabled = busy || !session || !(editSaved || editDirty);");
    expect(client).toContain("f0EditBtn.disabled = !(selectedId && state?.job?.phase !== 'working' && hasCurve);");
    expect(client).toContain("if (!(editSaved || editDirty)) { msg.textContent = t.exportF0EditNone;");
    expect(client).toContain('r.generated');
    expect(text).toContain('f0RawGenerated');
    expect(text).toContain('这次生成了检测基线');
    expect(text).toContain('Detection baseline generated this time');
  });
});

describe('重跑历史入口', () => {
  it('面板里直接列出重跑历史，不藏在二级折叠菜单里', () => {
    expect(client).toContain("ui.h('strong', '', t.rangeHistoryTitle)");
    expect(client).toContain('rangeHistoryList');
    expect(client).toContain("ctx.invoke('rangeRevertTo', [selectedId, { segmentId, format: mixFormat.value }])");
    expect(client).toContain('renderRangeHistory(session, state?.job?.phase === \'working\')');
    expect(text).toContain("rangeHistoryTitle: '重跑历史'");
    expect(text).toContain("rangeHistoryRevertOne: '还原这条'");
    expect(text).toContain("rangeHistoryRevertTo: '回到这次之前'");
    expect(text).toContain("rangeHistoryTitle: 'Re-run history'");
    expect(text).toContain("rangeHistoryRevertOne: 'Revert this one'");
    expect(text).toContain("rangeHistoryRevertTo: 'Revert to before this one'");
  });
});

describe('音高编辑区收尾', () => {
  it('三条滑杆复用翻唱页同一套 .rvc-slider 轨道与 --rvc-fill 填充', () => {
    expect(client).toContain('const editCenter = slider(t.pitchCenter, 0, 1, 0.05, t.pitchPercentValue);');
    expect(client).toContain('const editFlatten = slider(t.pitchFlatten, 0, 1, 0.05, t.pitchPercentValue);');
    expect(client).toContain('const editTranspose = slider(');
    expect(client).toContain('TRANSPOSE_CENTS_DRAG_STEP,');
    expect(client).toContain('t.pitchCentsValue,');
    expect(client).toContain('syncSliderFill(input)');
  });

  it('跑调区间包成默认收起的折叠卡，展开状态走 foldSheet 的持久化 memo', () => {
    const start = client.indexOf("ui.foldSheet('rvc-pitch-regions'");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = client.slice(start, client.indexOf('});', start));
    expect(block).toContain('defaultOpen: false');
    expect(client).toContain('pitchRegionsSheet.body.append(pitchList)');
    expect(client).toContain('pitchRegionsSheet.el');
  });

  it('移调改音分：±1200、粗步进滑杆、精确到 1 音分的数字框', () => {
    expect(client).toContain("editTranspose.input.classList.add('rvc-slider-center')");
    expect(client).toContain('snapTransposeCents(raw)');
    expect(client).toContain('clampTransposeCents(');
    expect(client).toContain('editTransposeNumber.step = \'1\'');
    expect(client).toContain('editTranspose.wrap.append(editTransposeNumber)');
    expect(text).toContain("pitchTranspose: '移调（音分）'");
    expect(text).toContain("pitchTranspose: 'Transpose (cents)'");
  });

  it('量化强度默认 0；点量化时明确提示不会改动曲线', () => {
    expect(client).toContain('setSlider(editCenter, 0);');
    expect(client).toContain('if (!(centerValue > 0)) { msg.textContent = t.pitchCenterZero; return; }');
    expect(text).toContain('pitchCenterZero');
  });

  it('量化强度与保留原曲线下方的小字中英文都在', () => {
    expect(text).toContain('把唱偏的音往准音上拉多少');
    expect(text).toContain('一个音内部的颤音、滑音留多少');
    expect(text).toContain('How far off-key notes are pulled');
    expect(text).toContain('How much of each note');
    expect(client).toContain('t.pitchCenterHint');
    expect(client).toContain('t.pitchFlattenHint');
  });
});

describe('音高编辑文案', () => {
  it('下拉改名并说明只移动选区，中英文同步', () => {
    expect(text).toContain("pitchNoteSelect: '音符定位（设为选区）'");
    expect(text).toContain("pitchNoteSelect: 'Locate note (sets selection)'");
  });

  it('说明三个编辑项作用在选区，无选区时为整首', () => {
    expect(text).toContain('下面三项都作用在波形上当前拖出的选区；没有选区时是整首');
    expect(text).toContain('All three edit controls act on the selection you drag on the waveform');
  });
});

describe('还原选中段', () => {
  it('原始曲线取未编辑的 out/f0.csv，编辑仍只写 out/f0-edit.csv', () => {
    expect(world).toContain('const base = frames.map((frame) => frame.f0);');
    expect(world).toContain('// 原始检测曲线（未编辑的 out/f0.csv）：面板「还原选中段」按帧写回它。');
    expect(world).toContain("const target = join(dir, 'out', 'f0-edit.csv');");
  });

  it('按钮放在底部按钮行、紧挨「还原」，并有独立的中英文案', () => {
    expect(client).toContain('rangeActs.append(rerunRangeBtn, rangeRevertBtn, restoreSelBtn, auditionBtn, f0Btn, f0EditBtn);');
    expect(text).toContain("pitchRestoreSelection: '还原选中段'");
    expect(text).toContain("pitchRestoreSelection: 'Restore selection'");
  });

  it('没有选区时禁用并提示先选一段，不会退回整首', () => {
    expect(client).toContain('restoreSelBtn.disabled = !(selectedId && editF0 && editBase && !busy && hasSel);');
    expect(client).toContain('restoreSelBtn.title = hasSel ? t.pitchRestoreHint : t.pitchRestoreNeedSelection;');
    expect(text).toContain("pitchRestoreNeedSelection: '先在波形上选一段。'");
    expect(text).toContain("pitchRestoreNeedSelection: 'Select a span on the waveform first.'");
    const block = functionBlock('function restoreSelection(');
    expect(block).toContain('if (!hasWaveSelection())');
    expect(block).toContain('restoreF0Range(editF0, editBase, from, to)');
  });

  it('选区内本来没改过时提示而不是静默成功', () => {
    expect(client).toContain('if (!result.restored) { msg.textContent = t.pitchRestoreUnchanged; return; }');
    expect(text).toContain("pitchRestoreUnchanged: '这段没有改动过，无需还原。'");
    expect(text).toContain("pitchRestoreUnchanged: 'This span has no changes to restore.'");
  });

  it('与「还原曲线」区分：新按钮只还原选区，整条丢弃仍走「还原曲线」', () => {
    expect(text).toContain("pitchResetHint: '丢弃整条编辑曲线（所有段落），不只是选区。'");
    expect(text).toContain("pitchResetHint: 'Discards the entire edited curve (all spans), not just the selection.'");
    expect(client).toContain('editResetBtn.title = t.pitchResetHint;');
  });
});
