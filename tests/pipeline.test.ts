import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PIPELINE = fileURLToPath(new URL('../vendor/rvc/infer/vc/pipeline.py', import.meta.url));
const VENDOR = fileURLToPath(new URL('../vendor/rvc', import.meta.url));
/** 系统 python 只需 numpy；torch / parselmouth / librosa 等在脚本里用空模块顶替。 */
const PYTHON = spawnSync('python', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? 'python' : '';

type Outcome = {
  masks: Record<string, number[]>;
  forwardUnchanged: boolean;
  medianMismatches: number;
  medianCases: number;
  legacyWin: number[];
  silentWin: number[];
};

function runPipelineHelpers(): Outcome {
  const script = String.raw`
import contextlib, io, json, sys, types
import numpy as np

for name in ("faiss", "librosa", "parselmouth", "torch", "torch.nn",
             "torch.nn.functional", "scipy", "scipy.signal"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["torch"].nn = sys.modules["torch.nn"]
sys.modules["torch.nn"].functional = sys.modules["torch.nn.functional"]
sys.modules["scipy"].signal = sys.modules["scipy.signal"]
sys.modules["scipy.signal"].butter = lambda **kw: (np.array([1.0]), np.array([1.0]))
for name, attrs in (("infer.hubert", ("extract_hubert_features",)),
                    ("tools.cuda_graph", ("cuda_graph_enabled", "run_cuda_graph"))):
    mod = types.ModuleType(name)
    for attr in attrs:
        setattr(mod, attr, lambda *a, **k: None)
    sys.modules[name] = mod

sys.path.insert(0, sys.argv[1])
from infer.vc import pipeline as P

def pm_mask(pairs):
    p = np.array([x[0] for x in pairs], dtype=float)
    s = np.array([x[1] for x in pairs], dtype=float)
    return P._sw2_use_pm(p, s).astype(int).tolist()

masks = {}
masks["forward"] = pm_mask([(1300.0, 620.0), (1220.0, 1000.0), (2400.0, 1000.0),
                            (1219.0, 1000.0), (2401.0, 1000.0)])
masks["forward_guard"] = pm_mask([(599.0, 480.0), (1300.0, 0.0), (0.0, 620.0),
                                  (600.0, 490.0)])
masks["reverse"] = pm_mask([(622.0, 1256.0), (600.0, 1000.0), (1000.0, 2000.0),
                            (622.0, 1555.0), (622.0, 1036.6667)])
masks["reverse_miss"] = pm_mask([(622.0, 1556.0), (622.0, 1035.0),
                                 (600.0, 2100.0), (599.0, 1198.0),
                                 (0.0, 1200.0)])
masks["low"] = pm_mask([(200.0, 400.0), (300.0, 600.0), (599.0, 1200.0)])
masks["pm_low"] = pm_mask([(400.0, 800.0), (599.0, 1000.0)])

# 正向分支必须与改动前的单向判据逐帧一致。
rng = np.random.default_rng(7)
p = rng.uniform(0.0, 2600.0, 500)
s = rng.uniform(0.0, 2600.0, 500)
ratio = np.divide(p, np.maximum(s, 1e-9))
legacy = ((p > 0) & (s > 0) & (p >= 600.0)
          & (ratio >= 1.22) & (ratio <= 2.4))
new = P._sw2_use_pm(p, s)
forward_unchanged = bool(np.array_equal(new & (ratio >= 1.22) & (ratio <= 2.4), legacy))

def reference(f0, win):
    if win <= 1 or f0.size == 0:
        return f0
    half = win // 2
    pad = np.concatenate([np.zeros(half), f0, np.zeros(half)])
    log = np.where(pad > 0, np.log2(np.maximum(pad, 1e-9)), np.nan)
    out = np.zeros_like(f0)
    for i in range(f0.size):
        window = log[i:i + win]
        voiced = window[np.isfinite(window)]
        out[i] = 2 ** np.median(voiced) if voiced.size else 0.0
    return out

median_mismatches = 0
median_cases = 0
for n in (0, 1, 2, 3, 5, 8, 20, 101):
    for win in (1, 2, 3, 4, 5, 7):
        for _ in range(20):
            f0 = rng.uniform(0.0, 1200.0, n)
            f0[rng.random(n) < 0.35] = 0.0
            got = P._median_filter_voiced(f0.copy(), win)
            want = reference(f0.copy(), win)
            median_cases += 1
            if not np.array_equal(np.asarray(got), np.asarray(want)):
                median_mismatches += 1
legacy_win = P._median_filter_voiced(
    np.array([0.0, 0.0, 128.0, 0.0, 0.0, 128.0, 0.0]), 5).tolist()
silent_win = P._median_filter_voiced(np.zeros(5), 5).tolist()

print(json.dumps({
    "masks": masks,
    "forwardUnchanged": forward_unchanged,
    "medianMismatches": median_mismatches,
    "medianCases": median_cases,
    "legacyWin": legacy_win,
    "silentWin": silent_win,
}))
`;
  const result = spawnSync(PYTHON, ['-c', script, VENDOR], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Outcome;
}

let cached: Outcome | null = null;
function outcome(): Outcome {
  if (!cached) cached = runPipelineHelpers();
  return cached;
}

describe('sw2 双向八度守卫', () => {
  it.skipIf(!PYTHON)('保留正向分支（pm 高、比值 1.22–2.4）', () => {
    expect(outcome().masks.forward).toEqual([1, 1, 1, 0, 0]);
    expect(outcome().masks.forward_guard).toEqual([0, 0, 0, 1]);
    expect(outcome().forwardUnchanged).toBe(true);
  });

  it.skipIf(!PYTHON)('反向分支：pm/swift 0.4–0.6 时采用 pm，边界包含', () => {
    expect(outcome().masks.reverse).toEqual([1, 1, 1, 1, 1]);
  });

  it.skipIf(!PYTHON)('反向分支不命中：比值越界、低于 600 Hz、清音', () => {
    expect(outcome().masks.reverse_miss).toEqual([0, 0, 0, 0, 0]);
    expect(outcome().masks.low).toEqual([0, 0, 0]);
    expect(outcome().masks.pm_low).toEqual([0, 0]);
  });

  it('sw2 路径确实调用了双向守卫和中值滤波', () => {
    const source = readFileSync(PIPELINE, 'utf8');
    expect(source).toContain('f0_s = np.where(_sw2_use_pm(f0_p, f0_s), f0_p, f0_s)');
    expect(source).toContain('f0 = _median_filter_voiced(f0_s, HY2_MEDIAN)');
  });
});

describe('中值滤波向量化', () => {
  it.skipIf(!PYTHON)('与逐帧循环逐值完全一致（含边界与 0 值帧）', () => {
    expect(outcome().medianCases).toBeGreaterThan(0);
    expect(outcome().medianMismatches).toBe(0);
    // 零值按清音处理：整窗清音输出 0；有声尖峰在 5 帧窗覆盖范围内保留。
    expect(outcome().silentWin).toEqual([0, 0, 0, 0, 0]);
    expect(outcome().legacyWin).toEqual([128, 128, 128, 128, 128, 128, 128]);
  });
});
