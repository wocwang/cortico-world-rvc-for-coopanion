import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bucketRect, viewX, wheelHitsWave, zoomView } from '../src/webui/preview.ts';

const client = readFileSync(fileURLToPath(new URL('../src/webui/client.ts', import.meta.url)), 'utf8');
const css = readFileSync(fileURLToPath(new URL('../src/webui/style.css', import.meta.url)), 'utf8');

describe('波形视窗换算', () => {
  it('时间映射到画布 x，视窗两端落在 0 与 width', () => {
    const view = { from: 20, to: 40 };
    expect(viewX(20, 500, view)).toBe(0);
    expect(viewX(40, 500, view)).toBe(500);
    expect(viewX(30, 500, view)).toBe(250);
  });

  it('缩放以指针为锚点：锚点时间在缩放前后的屏幕 x 不变', () => {
    const before = { from: 20, to: 40 };
    const anchorRatio = 0.25;
    const anchor = before.from + anchorRatio * (before.to - before.from);
    const after = zoomView(before, anchorRatio, 0.8, 100);
    expect(after).toEqual({ from: 21, to: 37 });
    expect(viewX(anchor, 500, after)).toBeCloseTo(viewX(anchor, 500, before), 9);
  });

  it('缩放夹在整首时长内，且跨度不小于 0.5 秒', () => {
    const full = zoomView({ from: 40, to: 60 }, 0.5, 10, 100);
    expect(full).toEqual({ from: 0, to: 100 });
    const tail = zoomView({ from: 90, to: 100 }, 1, 0.8, 100);
    expect(tail).toEqual({ from: 92, to: 100 });
    const tiny = zoomView({ from: 0, to: 100 }, 0.5, 1e-6, 100);
    expect(tiny.to - tiny.from).toBeCloseTo(0.5, 9);
  });

  it('时长未知时不产生非法视窗', () => {
    expect(zoomView({ from: 0, to: 0 }, 0.5, 0.8, 0)).toEqual({ from: 0, to: 0 });
  });
});

describe('各图层共用同一套桶矩形', () => {
  it('不同桶数的数据在同一时间边界换算到相同的 x', () => {
    const view = { from: 0, to: 20 };
    const wave = bucketRect(200, 2000, 100, 500, view)!;
    const pitch = bucketRect(50, 500, 100, 500, view)!;
    expect(wave.x).toBeCloseTo(250, 9);
    expect(pitch.x).toBeCloseTo(250, 9);
    expect(wave.width).toBeCloseTo(1.25, 9);
    expect(pitch.width).toBeCloseTo(5, 9);
  });

  it('桶矩形与 viewX 对齐：中心点落在区间中点', () => {
    const view = { from: 10, to: 20 };
    const slot = bucketRect(30, 200, 100, 500, view)!;
    expect(slot.x + slot.width / 2).toBeCloseTo(viewX(15.25, 500, view), 9);
  });

  it('完全在视窗外的桶不返回矩形', () => {
    const view = { from: 10, to: 20 };
    expect(bucketRect(0, 200, 100, 500, view)).toBeNull();
    expect(bucketRect(199, 200, 100, 500, view)).toBeNull();
  });
});

describe('滚轮命中区域', () => {
  const rect = { left: 10, top: 20, width: 100, height: 50 };

  it('画布内与边界算命中', () => {
    expect(wheelHitsWave(rect, 60, 45)).toBe(true);
    expect(wheelHitsWave(rect, 10, 20)).toBe(true);
    expect(wheelHitsWave(rect, 110, 70)).toBe(true);
  });

  it('画布外不命中，滚轮交还页面', () => {
    expect(wheelHitsWave(rect, 9.9, 45)).toBe(false);
    expect(wheelHitsWave(rect, 110.1, 45)).toBe(false);
    expect(wheelHitsWave(rect, 60, 19.9)).toBe(false);
    expect(wheelHitsWave(rect, 60, 70.1)).toBe(false);
  });
});

describe('翻唱页接线', () => {
  it('滚轮缩放不依赖画线模式，且走统一命中判定', () => {
    expect(client).toContain('wheelHitsWave(rect, event.clientX, event.clientY)');
    expect(client).toContain('zoomView(currentView()');
    expect(client).not.toContain('if (!drawMode || !peaks) return;');
  });

  it('波形与热力条都按视窗换算，底图缓存仍按视窗失效', () => {
    expect(client).toContain('bucketRect(i, count, peaks.durationSec');
    expect(client).toContain('viewX(times[i], width, view)');
    expect(client).toContain('paint.fillRect(x1, stripTop, Math.max(1, x2 - x1), stripHeight)');
    expect(client).toContain('view.from.toFixed(3)');
    expect(client).toContain('view.to.toFixed(3)');
  });

  it('主表单拿到居中类，样式只补回水平自动边距', () => {
    expect(client).toContain("sheet.classList.add('rvc-cover-main')");
    expect(css).toContain('.sectionhead.rvc-cover-main { margin-inline: auto; }');
  });
});
