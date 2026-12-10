/**
 * 测量每个 RVC 音色的沙哑度表（HOARSE），结果写到 `<dataDir>/hoarse/<音色>.json`。
 *
 * 用法（在 repo 目录下）：
 *   npx tsx scripts/hoarse.mts \
 *     --source "…/sessions/<id>/stems/vocals.wav" \
 *     --data "D:\Program Files\Coopanion\data\home\companion\data\rvc" \
 *     --voices-list "daifeiyu,mifeng_bb3,xll,弥枫"
 *
 * 省略的路径按插件数据目录推断：--voices <data>/voices、--assets <data>/assets、
 * --python <data>/venv/Scripts/python.exe、--code <repo>/vendor/rvc。
 * `--source` 优先用拆主唱后的 lead（同目录有 back.wav 时 stems/vocals.wav 就是 lead）；
 * 没有 lead 时用整轨 vocals。默认跑 −12..+19 共 32 个移调，`--force` 重测已有缓存。
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RvcEngine } from '../src/engine.ts';
import { HOARSE_LEN, readHoarseTable, tableFromCounts, writeHoarseTable } from '../src/hoarse.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function arg(name: string): string {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : '';
}

function parseShifts(text: string): number[] {
  if (!text.trim()) return Array.from({ length: 32 }, (_, index) => index - 12);
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const chunk = part.trim();
    if (!chunk) continue;
    const range = /^(-?\d+)\s*\.\.\s*(-?\d+)$/.exec(chunk);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let value = Math.min(start, end); value <= Math.max(start, end); value += 1) out.add(value);
      continue;
    }
    const value = Number(chunk);
    if (Number.isFinite(value)) out.add(Math.trunc(value));
  }
  return [...out].filter((value) => value >= -24 && value <= 24).sort((a, b) => a - b);
}

async function main(): Promise<number> {
  const source = resolve(arg('source'));
  const data = resolve(arg('data') || join(ROOT, 'data'));
  const voicesDir = resolve(arg('voices') || join(data, 'voices'));
  const assetsDir = resolve(arg('assets') || join(data, 'assets'));
  const pythonPath = resolve(arg('python') || join(data, 'venv', 'Scripts', 'python.exe'));
  const codeDir = resolve(arg('code') || join(ROOT, 'vendor', 'rvc'));
  const runtimeDir = arg('runtime') ? resolve(arg('runtime')) : '';
  const voices = (arg('voices-list') || 'daifeiyu,mifeng_bb3,xll,弥枫')
    .split(',').map((name) => name.trim()).filter(Boolean);
  const shifts = parseShifts(arg('shifts'));
  const force = process.argv.includes('--force');

  if (!existsSync(source)) {
    console.error(`找不到测量音频：${source}`);
    return 2;
  }
  for (const [label, path] of [
    ['音色目录', voicesDir], ['模型资产', assetsDir], ['python', pythonPath], ['推理代码', codeDir],
  ] as const) {
    if (!existsSync(path)) {
      console.error(`${label}不存在：${path}`);
      return 2;
    }
  }
  if (runtimeDir && !existsSync(runtimeDir)) {
    console.error(`运行时目录不存在：${runtimeDir}`);
    return 2;
  }

  const log = {
    trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, emit: () => {},
    child() { return log; },
  };
  const engine = new RvcEngine({
    pythonPath, codeDir, voicesDir, assetsDir,
    scriptPath: join(ROOT, 'src', 'python', 'worker.py'),
    voice: voices[0]!,
    ...(runtimeDir ? { runtimeDir } : {}),
    log: log as never,
  });

  console.log(`测量音频：${source}`);
  console.log(`试移半音：${shifts.join(', ')}`);
  console.log(`音色：${voices.join(', ')}`);
  const began = Date.now();
  await engine.start();
  let failed = 0;
  try {
    for (const voice of voices) {
      const cached = readHoarseTable(data, voice, voicesDir);
      if (!force && cached.source === 'cache') {
        console.log(`[skip] ${voice}：已有缓存（${cached.measuredAt ?? '未知时间'}）`);
        continue;
      }
      const started = Date.now();
      try {
        const measured = await engine.hoarse({ input: source, voice, shifts, indexRate: 0.3, protect: 0.33 });
        const { table, samples } = tableFromCounts(measured.counts, measured.hoarse);
        const elapsed = Date.now() - started;
        writeHoarseTable(data, voice, voicesDir, table, {
          samples, source, elapsedMs: elapsed, shifts: measured.shifts,
        });
        const totalCounts = measured.counts.reduce((sum, value) => sum + value, 0);
        console.log(JSON.stringify({
          voice,
          ms: elapsed,
          frames: measured.frames,
          counts: totalCounts,
          table,
          samples,
        }, null, 2));
        if (table.length !== HOARSE_LEN) throw new Error('表长度不是 44');
      } catch (err) {
        failed += 1;
        console.error(`[fail] ${voice}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    await engine.stop();
  }
  console.log(`总耗时 ${((Date.now() - began) / 1000).toFixed(1)} 秒；缓存目录 ${join(data, 'hoarse')}`);
  return failed ? 1 : 0;
}

main().then((code) => process.exit(code)).catch((err) => {
  console.error(err);
  process.exit(1);
});
