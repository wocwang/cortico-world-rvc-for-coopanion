import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { convertDefaults, PROTECT_MAX, RVC_DEFAULTS } from '../src/config.ts';
import { readConvertJob } from '../src/server.ts';

const VENDOR = fileURLToPath(new URL('../vendor/rvc', import.meta.url));
/** 系统 python 只需 numpy；torch / parselmouth / librosa 等在脚本里用空模块顶替。 */
const PYTHON = spawnSync('python', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? 'python' : '';

type Outcome = {
  weights: Record<string, number | null>;
  monotonicWeight: boolean;
  monotonicProtection: boolean;
  defaultExact: boolean;
  boundaryExact: boolean;
  blendMonotonic: boolean;
  maskAligned: boolean;
};

function runProtectHelpers(): Outcome {
  const script = String.raw`
import json, math, sys, types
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

values = [-0.2, 0.0, 0.1, 0.33, 0.5, 0.75, 1.0, 1.7, float("nan")]
weights = {}
for v in values:
    key = "nan" if math.isnan(v) else ("%.2f" % v)
    raw = float(P._protect_converted_weight(v))
    weights[key] = None if math.isnan(raw) else raw

grid = np.linspace(0.0, 1.0, 101)
c = np.array([P._protect_converted_weight(v) for v in grid])
monotonic_weight = bool(np.all(np.diff(c) <= 1e-12))
monotonic_protection = bool(np.all(np.diff(1.0 - c) >= -1e-12))
default_exact = bool(P._protect_converted_weight(0.33) == 0.33)
boundary_exact = bool(P._protect_converted_weight(0.0) == 1.0
                      and P._protect_converted_weight(1.0) == 0.0)

# 合成一段无音高帧：模型特征与原始特征方向相反；保护越强应越接近原特征。
pitchf = np.array([0.0, 0.0, 0.0, 0.0])
feats = np.array([1.0, 2.0, -1.0, 0.5])
feats0 = np.array([0.0, 0.0, 0.0, 0.0])
distances = []
for v in (0.0, 0.33, 0.5, 0.75, 1.0):
    w = P._protect_converted_weight(v)
    mixed = feats * w + feats0 * (1.0 - w)
    distances.append(float(np.mean(np.abs(mixed - feats0))))
blend_monotonic = bool(np.all(np.diff(distances) <= 1e-12))

mask_aligned = bool(
    P._align_protect_mask([0, 1, 0, 1], 4).tolist() == [False, True, False, True]
    and P._align_protect_mask([1, 0], 4).tolist() == [True, False, False, False]
    and P._align_protect_mask([1, 1, 1], 2).tolist() == [True, True]
)

print(json.dumps({
    "weights": weights,
    "monotonicWeight": monotonic_weight,
    "monotonicProtection": monotonic_protection,
    "defaultExact": default_exact,
    "boundaryExact": boundary_exact,
    "blendMonotonic": blend_monotonic,
    "maskAligned": mask_aligned,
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
  if (!cached) cached = runProtectHelpers();
  return cached;
}

const body = (fields: Record<string, string>) => ({
  fields,
  file: { filename: 'a.wav', data: Buffer.from('RIFF') },
});

describe('保护清辅音：0–1 线性单调语义', () => {
  it.skipIf(!PYTHON)('边界：0 = 完全不保护，1 = 无音高帧全用原特征', () => {
    expect(PROTECT_MAX).toBe(1);
    expect(outcome().weights['0.00']).toBe(1);
    expect(outcome().weights['1.00']).toBe(0);
    expect(outcome().boundaryExact).toBe(true);
  });

  it.skipIf(!PYTHON)('越界 clamp：负数按 0 处理，>1 按 1 处理，NaN 回默认', () => {
    const w = outcome().weights;
    expect(w['-0.20']).toBe(1);
    expect(w['1.70']).toBe(0);
    expect(w['nan']).toBeCloseTo(0.33, 12);
  });

  it.skipIf(!PYTHON)('0.33 与旧代码混合权重一致（模型特征占比仍是 0.33）', () => {
    expect(outcome().weights['0.33']).toBeCloseTo(0.33, 12);
    expect(outcome().defaultExact).toBe(true);
  });

  it.skipIf(!PYTHON)('五档单调：保护越强，无音高帧离原特征越近', () => {
    expect(outcome().monotonicWeight).toBe(true);
    expect(outcome().monotonicProtection).toBe(true);
    expect(outcome().blendMonotonic).toBe(true);
    expect(outcome().maskAligned).toBe(true);
    // 0.5 必须落在 0.33 与 0.75 之间，不再是旧版的「关闭」。
    const c = outcome().weights;
    expect(c['0.50']!).toBeLessThan(c['0.33']!);
    expect(c['0.50']!).toBeGreaterThan(c['0.75']!);
  });

  it('HTTP 接口接受 0 / 0.5 / 1.0，拒绝越界', () => {
    for (const value of ['0', '0.5', '1', '1.0']) {
      expect(readConvertJob(body({ protect: value })).protect).toBe(Number(value));
    }
    expect(() => readConvertJob(body({ protect: '1.1' }))).toThrow(/protect/);
    expect(() => readConvertJob(body({ protect: '-0.1' }))).toThrow(/protect/);
  });

  it('默认值回归：出厂 0.33，缺省请求仍是 0.33', () => {
    expect(RVC_DEFAULTS.protect).toBe(0.33);
    expect(convertDefaults({ pitch: 0, indexRate: 0.3, protect: 0.33 }).protect).toBe(0.33);
    expect(readConvertJob(body({})).protect).toBe(0.33);
    // 旧配置里的 0.5 / 0.8 不再被截到 0.5，而是按新语义保留。
    expect(convertDefaults({ protect: 0.8 }).protect).toBe(0.8);
    expect(convertDefaults({ protect: 1.6 }).protect).toBe(1);
  });
});
