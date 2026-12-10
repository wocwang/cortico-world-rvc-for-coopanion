import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  createAutoSaver,
  createCurveHistory,
  createFrameScheduler,
  curveDirty,
  hasEditedCurve,
  isTextEntryTarget,
  sameCurve,
} from '../src/webui/pitch-edit.ts';

const client = readFileSync(fileURLToPath(new URL('../src/webui/client.ts', import.meta.url)), 'utf8');
const text = readFileSync(fileURLToPath(new URL('../src/webui/text.ts', import.meta.url)), 'utf8');
const style = readFileSync(fileURLToPath(new URL('../src/webui/style.css', import.meta.url)), 'utf8');

describe('撤回栈', () => {
  it('后进先出：逐步退回执行前的快照，空栈返回 null', () => {
    const history = createCurveHistory();
    history.push([1, 2, 3]);
    history.push([1, 2, 4]);
    expect(history.canUndo).toBe(true);
    expect(history.undo()).toEqual([1, 2, 4]);
    expect(history.undo()).toEqual([1, 2, 3]);
    expect(history.undo()).toBeNull();
    expect(history.canUndo).toBe(false);
  });

  it('入栈时复制快照，之后原数组被改写也不影响撤回结果', () => {
    const history = createCurveHistory();
    const curve = [1, 2, 3];
    history.push(curve);
    curve[0] = 99;
    expect(history.undo()).toEqual([1, 2, 3]);
  });

  it('超过上限丢最早的：深度 3 时只保留最近 3 步', () => {
    const history = createCurveHistory(3);
    for (const value of [1, 2, 3, 4, 5]) history.push([value]);
    expect(history.depth).toBe(3);
    expect(history.undo()).toEqual([5]);
    expect(history.undo()).toEqual([4]);
    expect(history.undo()).toEqual([3]);
    expect(history.undo()).toBeNull();
  });

  it('切换会话时 clear 清空历史，自动保存不会调用 clear', () => {
    const history = createCurveHistory();
    history.push([1, 2, 3]);
    history.push([1, 2, 4]);
    history.clear();
    expect(history.canUndo).toBe(false);
    expect(history.undo()).toBeNull();
  });

  it('保存成功后历史仍保留，可连续撤回多步', () => {
    const history = createCurveHistory();
    history.push([1]);
    history.push([2]);
    history.push([3]);
    // 自动保存只更新磁盘基线，不清栈；这里模拟保存后连续撤回。
    expect(history.undo()).toEqual([3]);
    expect(history.undo()).toEqual([2]);
    expect(history.undo()).toEqual([1]);
    expect(history.canUndo).toBe(false);
  });
});

describe('脏标记', () => {
  it('撤回回到磁盘基线时应清掉脏标记', () => {
    const disk = [440, 441, 442];
    const history = createCurveHistory();
    history.push(disk);
    const changed = [440, 500, 442];
    expect(curveDirty(changed, disk)).toBe(true);
    const restored = history.undo();
    expect(restored).toEqual(disk);
    expect(curveDirty(restored, disk)).toBe(false);
  });

  it('按 1e-6 容差比较，尾数抖动不算改动', () => {
    expect(sameCurve([1, 2], [1 + 1e-9, 2])).toBe(true);
    expect(sameCurve([1, 2], [1 + 1e-3, 2])).toBe(false);
    expect(curveDirty([1, 2], [1, 2])).toBe(false);
    expect(curveDirty([1, 2], null)).toBe(true);
    expect(curveDirty(null, [1, 2])).toBe(false);
  });
});

describe('还原曲线前是否需要确认', () => {
  it('没有任何编辑时不弹窗', () => {
    expect(hasEditedCurve({ current: [440], base: [440], dirty: false, saved: false })).toBe(false);
    expect(hasEditedCurve({ current: null, base: null, dirty: false, saved: false })).toBe(false);
  });

  it('有未保存改动时要确认', () => {
    expect(hasEditedCurve({ current: [500], base: [440], dirty: true, saved: false })).toBe(true);
  });

  it('磁盘上的编辑与原始检测一致时不算有编辑', () => {
    expect(hasEditedCurve({ current: [440], base: [440], dirty: false, saved: true })).toBe(false);
    expect(hasEditedCurve({ current: [500], base: [440], dirty: false, saved: true })).toBe(true);
  });
});

describe('Ctrl/Cmd+Z 的输入框判定', () => {
  it('文本、数字、文本域与 contenteditable 内不拦截', () => {
    expect(isTextEntryTarget({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'input', type: 'number' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextEntryTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('滑杆、按钮、画布与空目标不拦截', () => {
    expect(isTextEntryTarget({ tagName: 'INPUT', type: 'range' })).toBe(false);
    expect(isTextEntryTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextEntryTarget({ tagName: 'CANVAS' })).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
  });
});

describe('同一帧内合并重绘', () => {
  function fakeHost(): {
    host: { request: (cb: () => void) => number; cancel: (id: number) => void };
    flush: () => void;
    requests: () => number;
  } {
    let next = 1;
    const callbacks = new Map<number, () => void>();
    let requested = 0;
    return {
      host: {
        request: (callback) => {
          requested += 1;
          const id = next;
          next += 1;
          callbacks.set(id, callback);
          return id;
        },
        cancel: (id) => {
          callbacks.delete(id);
        },
      },
      flush: () => {
        const pending = [...callbacks.values()];
        callbacks.clear();
        for (const callback of pending) callback();
      },
      requests: () => requested,
    };
  }

  it('同一帧多次 schedule 只请求一次、只绘制一次', () => {
    const fake = fakeHost();
    const draw = vi.fn();
    const scheduler = createFrameScheduler(draw, fake.host);
    scheduler.schedule();
    scheduler.schedule();
    scheduler.schedule();
    expect(fake.requests()).toBe(1);
    expect(scheduler.pending).toBe(true);
    expect(draw).not.toHaveBeenCalled();
    fake.flush();
    expect(draw).toHaveBeenCalledTimes(1);
    expect(scheduler.pending).toBe(false);
  });

  it('下一帧可以再次请求，cancel 会丢掉待执行的重绘', () => {
    const fake = fakeHost();
    const draw = vi.fn();
    const scheduler = createFrameScheduler(draw, fake.host);
    scheduler.schedule();
    scheduler.cancel();
    expect(scheduler.pending).toBe(false);
    fake.flush();
    expect(draw).not.toHaveBeenCalled();
    scheduler.schedule();
    fake.flush();
    expect(draw).toHaveBeenCalledTimes(1);
  });
});

function settle(): Promise<void> {
  return (async () => {
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  })();
}

function fakeClock(): {
  setTimer: (callback: () => void, ms: number) => number;
  clearTimer: (handle: number) => void;
  advance: (ms: number) => void;
  count: () => number;
} {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    setTimer(callback, ms) {
      const id = next;
      next += 1;
      timers.set(id, { at: now + ms, run: callback });
      return id;
    },
    clearTimer(handle) {
      timers.delete(handle);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.run();
      }
    },
    count: () => timers.size,
  };
}

describe('自动保存的防抖与串行写入', () => {
  it('连续多次编辑只重置计时，停顿 250ms 后写一次', async () => {
    const clock = fakeClock();
    const write = vi.fn(async () => {});
    const statuses: string[] = [];
    const saver = createAutoSaver({
      write,
      delay: 250,
      onStatus: (status) => statuses.push(status),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    saver.request();
    clock.advance(100);
    saver.request();
    clock.advance(100);
    saver.request();
    expect(write).not.toHaveBeenCalled();
    expect(saver.status).toBe('saving');
    clock.advance(249);
    await settle();
    expect(write).not.toHaveBeenCalled();
    clock.advance(1);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    expect(saver.status).toBe('saved');
    expect(statuses).toEqual(['saving', 'saved']);
  });

  it('写入期间又有编辑：当前写完后用最新内容再写一次', async () => {
    const clock = fakeClock();
    const gates: Array<() => void> = [];
    const written: string[] = [];
    let content = 'a';
    const write = vi.fn(() => new Promise<void>((resolve) => {
      written.push(content);
      gates.push(resolve);
    }));
    const saver = createAutoSaver({
      write,
      delay: 250,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    saver.request();
    clock.advance(250);
    await settle();
    expect(written).toEqual(['a']);
    content = 'b';
    saver.request();
    gates[0]();
    await settle();
    expect(written).toEqual(['a', 'b']);
    gates[1]();
    await settle();
    expect(saver.status).toBe('saved');
  });

  it('失败保留失败状态且不自动重试；点重试后写成功', async () => {
    const clock = fakeClock();
    const write = vi.fn()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);
    const statuses: string[] = [];
    const errors: unknown[] = [];
    const saver = createAutoSaver({
      write,
      delay: 250,
      onStatus: (status, error) => {
        statuses.push(status);
        if (error) errors.push(error);
      },
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    saver.request();
    clock.advance(250);
    await settle();
    expect(saver.status).toBe('failed');
    expect(errors).toHaveLength(1);
    clock.advance(2000);
    await settle();
    expect(write).toHaveBeenCalledTimes(1);
    await saver.flush();
    expect(write).toHaveBeenCalledTimes(2);
    expect(saver.status).toBe('saved');
    expect(statuses).toEqual(['saving', 'failed', 'saving', 'saved']);
  });

  it('cancel 丢掉尚未触发的写入', async () => {
    const clock = fakeClock();
    const write = vi.fn(async () => {});
    const saver = createAutoSaver({
      write,
      delay: 250,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    saver.request();
    saver.cancel();
    clock.advance(1000);
    await settle();
    expect(write).not.toHaveBeenCalled();
    expect(saver.status).toBe('idle');
    expect(saver.pending).toBe(false);
  });
});

describe('音高编辑区接线', () => {
  it('撤回按钮在编辑操作行最左，手动保存入口已移除', () => {
    expect(client).toContain('editActs.append(editSaveStatus, undoBtn, quantBtn, transposeBtn, paintBtn, editResetBtn);');
    expect(client).not.toContain('editSaveBtn');
    expect(client).not.toContain('saveEditCurve');
    expect(text).not.toContain('pitchSave:');
    expect(text).not.toContain('pitchSaved:');
    expect(client).toContain('const undoStack = createCurveHistory();');
  });

  it('五类编辑都会先记快照并请求自动保存', () => {
    expect(client).toContain('pushEditSnapshot();');
    expect(client).toMatch(/composeF0\(editF0[\s\S]{0,400}pushEditSnapshot\(\)/);
    expect(client).toMatch(/transposeF0\(editF0[\s\S]{0,400}pushEditSnapshot\(\)/);
    expect(client).toMatch(/restoreF0Range\(editF0[\s\S]{0,400}pushEditSnapshot\(\)/);
    expect(client).toContain('drawMode && editF0');
    expect(client).toContain('editSaver.request();');
  });

  it('还原曲线先判有没有编辑，再走 ui.confirm 的确认/取消分支', () => {
    const block = client.slice(client.indexOf('async function resetEditCurve('));
    expect(block).toContain('hasEditedCurve({');
    expect(block).toContain('msg.textContent = t.pitchResetNothing;');
    expect(block).toContain('const ok = await ui.confirm({');
    expect(block).toContain('body: t.pitchResetConfirmBody');
    expect(block).toContain('if (!ok) return;');
    expect(text).toContain("pitchResetNothing: '当前没有编辑过的曲线。'");
    expect(text).toContain("pitchResetNothing: 'There is no edited curve to reset.'");
    expect(text).toContain('包括所有段落，不只是当前选区');
    expect(text).toContain('including all spans, not just the current selection');
  });

  it('Ctrl/Cmd+Z 只在编辑区内、且不在文本输入里响应', () => {
    expect(client).toContain("if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;");
    expect(client).toContain("if (event.key.toLowerCase() !== 'z') return;");
    expect(client).toContain('isTextEntryTarget(event.target instanceof HTMLElement ? event.target : null)');
    expect(client).toContain("const editArea = ui.h('div', 'rvc-pitch-edit');");
    expect(client).toContain("editArea.addEventListener('keydown'");
    expect(client).toContain('canvas.tabIndex = 0;');
  });

  it('撤回后按磁盘基线重算脏标记；保存成功只更新基线，不清撤回栈', () => {
    expect(client).toContain('editDirty = curveDirty(editF0, editDisk);');
    expect(client).toContain('editResetBtn.disabled = locked || (!editSaved && !editDirty);');
    const writeBlock = client.slice(
      client.indexOf('const editSaver = createAutoSaver({'),
      client.indexOf('ctx.own(disposable(() => editSaver.cancel()));'),
    );
    expect(writeBlock).toContain('delay: 250');
    expect(writeBlock).toContain('editDisk = snapshot;');
    expect(writeBlock).not.toContain('undoStack.clear()');
    expect(writeBlock).not.toContain('editDirty = false');
  });

  it('撤回后同样触发自动保存，且不清空历史', () => {
    const block = client.slice(client.indexOf('function undoEdit('), client.indexOf('function refreshSaveStatus('));
    expect(block).toContain('markCurveChanged();');
    expect(block).not.toContain('undoStack.clear()');
    expect(client).toContain('editSaver.request();');
  });

  it('自动保存状态三态中英文案齐全，失败可点重试', () => {
    expect(text).toContain("pitchSaveSaving: '保存中…'");
    expect(text).toContain("pitchSaveSaved: '已保存'");
    expect(text).toContain("pitchSaveFailed: '保存失败，点此重试'");
    expect(text).toContain("pitchSaveSaving: 'Saving…'");
    expect(text).toContain("pitchSaveSaved: 'Saved'");
    expect(text).toContain("pitchSaveFailed: 'Save failed — retry'");
    expect(client).toContain("if (editSaveState !== 'failed') return;");
    expect(client).toContain('void editSaver.flush();');
    expect(text).toContain("pitchEditUnsaved: '曲线已修改，但还没写入磁盘");
    expect(text).toContain("pitchEditUnsaved: 'Curve changed but not yet written to disk");
  });

  it('状态块固定宽度，切换文案不改变按钮布局', () => {
    expect(style).toMatch(/\.rvc-save-status\s*\{[^}]*flex:\s*none/);
    expect(style).toMatch(/\.rvc-save-status\s*\{[^}]*width:\s*11em/);
    expect(style).toMatch(/\.rvc-save-status\s*\{[^}]*overflow:\s*hidden/);
  });

  it('「还原选中段」的无改动判断仍对比磁盘上的原始检测曲线', () => {
    const block = client.slice(client.indexOf('function restoreSelection('), client.indexOf('function paintAt('));
    const start = block.indexOf('restoreF0Range(');
    expect(block.slice(start, block.indexOf(')', start))).toContain('editBase');
    expect(block).not.toContain('curveDirty');
  });

  it('编辑曲线不再进底图缓存 key，画线只请求局部重绘', () => {
    const drawBlock = client.slice(client.indexOf('function drawWaveNow('), client.indexOf('function drawPitch('));
    expect(drawBlock).not.toContain('editF0?.length');
    expect(drawBlock).toContain('drawEditCurve(paint, width, height, view, null)');
    expect(client).toContain('scheduleWaveRegion(Math.min(x1, x2) - 2, Math.max(x1, x2) + 2);');
    expect(client).toContain('const waveScheduler = createFrameScheduler(() => flushWaveDraw());');
  });
});
