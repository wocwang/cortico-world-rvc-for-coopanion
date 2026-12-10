import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const F0_EDIT = fileURLToPath(new URL('../vendor/rvc/infer/vc/f0_edit.py', import.meta.url));
const PIPELINE = fileURLToPath(new URL('../vendor/rvc/infer/vc/pipeline.py', import.meta.url));
const WORKER = fileURLToPath(new URL('../src/python/worker.py', import.meta.url));
const WORLD = fileURLToPath(new URL('../src/world.ts', import.meta.url));
const PYTHON = spawnSync('python', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? 'python' : '';

type Outcome = {
  editWins: number[];
  conflict: boolean[];
  count: number;
  fillGaps: number[];
  fillConflict: boolean[];
  shortPlan: number[];
  noneMethod: string;
  invalidMethod: string;
};

function runHelpers(): Outcome {
  const script = String.raw`
import importlib.util, json, sys
import numpy as np

def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

f0edit = load("rvc_f0_edit", sys.argv[1])
worker = load("rvc_worker", sys.argv[2])

# 编辑优先：检测判 200 / 0 的帧，只要编辑曲线有值就用编辑值。
edit_wins, conflict = f0edit.merge_edit_override([100.0, 0.0, 200.0, 0.0], [0.0, 300.0, 400.0, 0.0])
# 新检测只填充编辑曲线没覆盖的帧。
fill, fill_conflict = f0edit.merge_edit_override([100.0, 0.0, 0.0, 250.0], [0.0, 0.0, 400.0, 0.0])
# 曲线比检测短时居中贴齐，仍按编辑优先。
short, _ = f0edit.merge_edit_override([100.0, 0.0, 200.0, 0.0, 50.0], [300.0, 0.0])
out = {
    "editWins": edit_wins.tolist(),
    "conflict": conflict.tolist(),
    "count": int(np.sum(conflict)),
    "fillGaps": fill.tolist(),
    "fillConflict": fill_conflict.tolist(),
    "shortPlan": short.tolist(),
    "noneMethod": worker._pick_request_f0_method("none", "rmvpe"),
    "invalidMethod": worker._pick_request_f0_method("bogus", "rmvpe"),
}
print(json.dumps(out))
`;
  const result = spawnSync(PYTHON, ['-c', script, F0_EDIT, WORKER], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Outcome;
}

describe('编辑优先的 f0 合并', () => {
  it.skipIf(!PYTHON)('编辑曲线在所有有值帧上覆盖检测，检测只补没覆盖的帧', () => {
    const out = runHelpers();
    // 第 1 帧检测为清音、第 2 帧检测有值：两帧都用编辑值。
    expect(out.editWins).toEqual([100, 300, 400, 0]);
    // 冲突帧 = 编辑有值但新检测判清音；第 0 帧检测有值不算冲突。
    expect(out.conflict).toEqual([false, true, false, false]);
    expect(out.count).toBe(1);
    // 编辑曲线为 0 的帧由新检测填充（第 3 帧 250 保留）。
    expect(out.fillGaps).toEqual([100, 0, 400, 250]);
    // 只有编辑覆盖的那一帧算冲突：第 2 帧检测 0、编辑 400。
    expect(out.fillConflict).toEqual([false, false, true, false]);
    // 曲线比检测短时居中贴齐：plan 0 → detected 1，plan 1 为 0 保留检测值。
    expect(out.shortPlan).toEqual([100, 300, 200, 0, 50]);
  });

  it.skipIf(!PYTHON)('none 是独立语义，不会被归一化成某个检测器默认值', () => {
    const out = runHelpers();
    expect(out.noneMethod).toBe('none');
    expect(out.invalidMethod).toBe('rmvpe');
  });

  it('pipeline 的 none 分支不调用任何检测器', () => {
    const source = readFileSync(PIPELINE, 'utf8');
    const start = source.indexOf('if f0_method == "none":');
    const end = source.indexOf('elif f0_method in ("swift", "sw2"):', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = source.slice(start, end);
    expect(block).toContain('np.zeros');
    expect(block).not.toContain('SwiftF0');
    expect(block).not.toContain('model_rmvpe');
    expect(block).not.toContain('get_f0(');
    // 编辑优先走独立的小模块，pipeline 不再自己写一套覆盖逻辑。
    expect(source).toContain('from infer.vc.f0_edit import merge_edit_override');
  });

  it('worker 把强制保留帧数回传给面板', () => {
    const worker = readFileSync(WORKER, 'utf8');
    expect(worker).toContain('"f0ForcedFrames": forced_frames');
    expect(worker).toContain('if method == "none" and not user_curve:');
    const world = readFileSync(WORLD, 'utf8');
    expect(world).toContain("raw.f0Method === 'none'");
    expect(world).toContain('还没有编辑过曲线，请先编辑音高或改用其它检测方式');
  });
});
