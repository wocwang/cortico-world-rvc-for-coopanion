import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('../src/python/worker.py', import.meta.url));
/** 系统 python 只需 numpy；worker 顶层只 import 标准库，不会启动推理。 */
const PYTHON = spawnSync('python', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0 ? 'python' : '';

type Outcome = {
  unionFormula: boolean;
  int16Exact: Record<string, boolean>;
  floatExact: Record<string, boolean>;
  int16MaxDiff: Record<string, number>;
};

function runGuardHelpers(): Outcome {
  const script = String.raw`
import importlib.util, json, sys
import numpy as np

spec = importlib.util.spec_from_file_location("rvc_worker", sys.argv[1])
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)

rng = np.random.default_rng(20261209)
n = 8192
raw = rng.uniform(-0.9, 0.9, n).astype(np.float32)
dry = rng.uniform(-0.9, 0.9, n).astype(np.float32)
high = rng.uniform(0.0, 1.0, n).astype(np.float32)
breath = rng.uniform(0.0, 1.0, n).astype(np.float32)
orig16 = (np.clip(raw, -1.0, 1.0) * 32767.0).astype(np.int16)
data = orig16.astype(np.float32) / 32768.0

def legacy(hw, bw):
    x = data
    hi = None
    if hw is not None:
        hi = (np.clip(x * (1.0 - hw) + dry * hw, -1.0, 1.0) * 32767.0).astype(np.int16)
        x = hi.astype(np.float32) / 32768.0
    if bw is None:
        return hi if hi is not None else orig16
    return (np.clip(x * (1.0 - bw) + dry * bw, -1.0, 1.0) * 32767.0).astype(np.int16)

def merged(hw, bw):
    first, basis = w.first_guard_pass(data, dry, hw, True)
    if hw is None and bw is None:
        return orig16
    if bw is None:
        return first
    return w.second_guard_pass(basis, dry, bw, True)

def legacy_f(hw, bw):
    x = data
    if hw is not None:
        x = x * (1.0 - hw) + dry * hw
    if bw is not None:
        x = x * (1.0 - bw) + dry * bw
    return x

def merged_f(hw, bw):
    first, basis = w.first_guard_pass(data, dry, hw, False)
    if bw is None:
        return basis if hw is None else first
    return w.second_guard_pass(basis, dry, bw, False)

combos = {
    "none": (None, None),
    "highOnly": (high, None),
    "breathOnly": (None, breath),
    "both": (high, breath),
}
exact16 = {}
exact_f = {}
maxdiff = {}
for name, (hw, bw) in combos.items():
    a, b = legacy(hw, bw), merged(hw, bw)
    exact16[name] = bool(np.array_equal(a, b))
    maxdiff[name] = int(np.max(np.abs(a.astype(np.int32) - b.astype(np.int32))))
    exact_f[name] = bool(np.array_equal(legacy_f(hw, bw), merged_f(hw, bw)))

union = w.union_guard_weights(high, breath)
union_formula = bool(np.allclose(union, 1.0 - (1.0 - high) * (1.0 - breath), atol=1e-6))

print(json.dumps({
    "unionFormula": union_formula,
    "int16Exact": exact16,
    "floatExact": exact_f,
    "int16MaxDiff": maxdiff,
}))
`;
  const result = spawnSync(PYTHON, ['-c', script, WORKER], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Outcome;
}

let cached: Outcome | null = null;
const outcome = (): Outcome => (cached ??= runGuardHelpers());

describe('输出保护：气声 + 高音幻觉合并后的逐样本等价性', () => {
  it.skipIf(!PYTHON)('四种开关组合都与旧版逐样本一致（int16）', () => {
    expect(outcome().unionFormula).toBe(true);
    expect(outcome().int16Exact).toEqual({ none: true, highOnly: true, breathOnly: true, both: true });
    expect(outcome().int16MaxDiff).toEqual({ none: 0, highOnly: 0, breathOnly: 0, both: 0 });
  });

  it.skipIf(!PYTHON)('浮点路径四种组合也与旧版逐样本一致', () => {
    expect(outcome().floatExact).toEqual({ none: true, highOnly: true, breathOnly: true, both: true });
  });
});
