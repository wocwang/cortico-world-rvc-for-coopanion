import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const WORKER = fileURLToPath(new URL('../src/python/worker.py', import.meta.url));
const PYTHON = spawnSync('python', ['--version'], { stdio: 'ignore' }).status === 0 ? 'python' : '';
const NUMPY = PYTHON
  ? spawnSync(PYTHON, ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0
  : false;
const SCIPY = NUMPY
  ? spawnSync(PYTHON, ['-c', 'import scipy.signal, scipy.ndimage'], { stdio: 'ignore' }).status === 0
  : false;

/** 在子进程里 import worker.py，只调用模块级的纯函数（不初始化 torch / 模型）。 */
function runWorkerHelpers(): Record<string, unknown> {
  const script = [
    'import importlib.util, json, os',
    `spec = importlib.util.spec_from_file_location("rvc_worker", r"${WORKER}")`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'os.environ.pop("RVC_SILENCE_CHUNK", None)',
    'fallback = mod._req_switch({}, "silenceChunk", "RVC_SILENCE_CHUNK", "0")',
    'os.environ["RVC_SILENCE_CHUNK"] = "1"',
    'env_fallback = mod._req_switch({}, "silenceChunk", "RVC_SILENCE_CHUNK", "0")',
    'os.environ["RVC_SILENCE_GATE"] = "1"',
    'override = mod._req_switch({"silenceGate": False}, "silenceGate", "RVC_SILENCE_GATE", "1")',
    'string_override = mod._req_switch({"highGuard": "0"}, "highGuard", "RVC_HIGH_GUARD", "1")',
    'os.environ.pop("RVC_BREATH_GUARD", None)',
    'breath_fallback = mod._req_switch({}, "breathGuard", "RVC_BREATH_GUARD", "1")',
    'breath_override = mod._req_switch({"breathGuard": False}, "breathGuard", "RVC_BREATH_GUARD", "1")',
    'high_guard_override = mod._req_switch({"highGuard": False}, "highGuard", "RVC_HIGH_GUARD", "1")',
    'rescue_override = mod._req_switch({"highRescue": True}, "highRescue", "RVC_HIGH_RESCUE", "1")',
    'octave_override = mod._req_switch({"f0OctaveFix": True}, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")',
    'out = {',
    '  "normalized": mod._normalize_f0_method("SW2"),',
    '  "invalid": mod._normalize_f0_method("bogus"),',
    '  "fallback": fallback,',
    '  "envFallback": env_fallback,',
    '  "override": override,',
    '  "stringOverride": string_override,',
    '  "breathFallback": breath_fallback,',
    '  "breathOverride": breath_override,',
    '  "highGuardOverride": high_guard_override,',
    '  "rescueOverride": rescue_override,',
    '  "octaveOverride": octave_override,',
    '  "merge": mod._merge_f0_plan([100.0, 0.0, 0.0, 200.0], [0.0, 110.0, 0.0, 210.0]).tolist(),',
    '  "mergeKeep": mod._merge_f0_plan([100.0, 0.0, 200.0, 300.0], [150.0, 110.0, 250.0, 999.0]).tolist(),',
    '  "mergeEmpty": mod._merge_f0_plan([], [120.0, 0.0]).tolist(),',
    '  "mergeNan": mod._merge_f0_plan([float("nan"), 0.0, 130.0], [90.0, 110.0, 0.0]).tolist(),',
    '}',
    'print(json.dumps(out))',
  ].join('\n');
  const result = spawnSync(PYTHON, ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

/** 伴奏检测需要用 numpy 造已知电平的轨道；单独跑，没装 numpy 时只跳过这一组。 */
function runAccompanimentHelpers(): Record<string, unknown> {
  const script = [
    'import importlib.util, json, numpy as np',
    `spec = importlib.util.spec_from_file_location("rvc_worker", r"${WORKER}")`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'out = {',
    '  "stemSilentDb": round(mod._stem_rms_db(np.zeros((2, 4410), dtype=np.float32)), 1),',
    '  "stemHalfDb": round(mod._stem_rms_db(np.full(4410, 0.5, dtype=np.float32)), 1),',
    '  "noAccSilent": mod._no_accompaniment(-240.0, -18.0),',
    '  "noAccFloor": mod._no_accompaniment(-61.0, -18.0),',
    '  "noAccRelative": mod._no_accompaniment(-65.0, -18.0),',
    '  "noAccBoundary": mod._no_accompaniment(-58.0, -18.0),',
    '  "noAccJustAbove": mod._no_accompaniment(-57.9, -18.0),',
    '  "withBgmSkipped": mod._effective_with_bgm(True, True),',
    '  "withBgmKept": mod._effective_with_bgm(True, False),',
    '  "withBgmClean": mod._effective_with_bgm(False, False),',
    '}',
    'print(json.dumps(out))',
  ].join('\n');
  const result = spawnSync(PYTHON, ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('worker 请求级参数', () => {
  it.skipIf(!PYTHON)('请求值覆盖环境变量，请求没带才回落到 env', () => {
    const out = runWorkerHelpers();
    // 请求没带 + env 未设：用给定的默认值（这里 silenceChunk 默认关）。
    expect(out.fallback).toBe(false);
    // 请求没带 + env 打开：回落到 env。
    expect(out.envFallback).toBe(true);
    // 请求显式关闭，即使 env 是开：请求优先。
    expect(out.override).toBe(false);
    // 字符串形式的开关同样按请求值解析。
    expect(out.stringOverride).toBe(false);
    // 七个请求级开关里的输出保护 / 高音修复：请求没带回落默认，带了以请求为准。
    expect(out.breathFallback).toBe(true);
    expect(out.breathOverride).toBe(false);
    expect(out.highGuardOverride).toBe(false);
    expect(out.rescueOverride).toBe(true);
    expect(out.octaveOverride).toBe(true);
  });

  it.skipIf(!NUMPY)('伴奏检测：RMS 阈值与无伴奏时跳过混音', () => {
    const out = runAccompanimentHelpers();
    // RMS：数字静音按 -240 dB，0.5 满幅半量程是 -6 dB。
    expect(out.stemSilentDb).toBe(-240);
    expect(out.stemHalfDb).toBe(-6);
    // 绝对下限 -60 dBFS、相对差 -40 dB（含边界）都判定无伴奏。
    expect(out.noAccSilent).toBe(true);
    expect(out.noAccFloor).toBe(true);
    expect(out.noAccRelative).toBe(true);
    expect(out.noAccBoundary).toBe(true);
    expect(out.noAccJustAbove).toBe(false);
    // 无伴奏时请求 cover 也只输出人声；请求 clean 本来就输出人声。
    expect(out.withBgmSkipped).toBe(false);
    expect(out.withBgmKept).toBe(true);
    expect(out.withBgmClean).toBe(false);
  });

  it.skipIf(!PYTHON)('f0 跟踪器名归一化，非法值交回调用方回落', () => {
    const out = runWorkerHelpers();
    expect(out.normalized).toBe('sw2');
    expect(out.invalid).toBe('');
  });

  it.skipIf(!PYTHON)('八度修复 plan 以 RMVPE 为基准，只在它无值时补所选跟踪器', () => {
    const out = runWorkerHelpers();
    // 第一参数（RMVPE）有值的帧原样保留，只有 0 帧用第二参数补。
    expect(out.merge).toEqual([100, 110, 0, 200]);
    // RMVPE 有值的帧一律保留，即使所选跟踪器的值不同（可能是倍频）。
    expect(out.mergeKeep).toEqual([100, 110, 200, 300]);
    // base 为空（或比 fill 短）时保留 fill，不丢补位。
    expect(out.mergeEmpty).toEqual([120, 0]);
    // NaN 也按无值处理，优先用 fill 补。
    expect(out.mergeNan).toEqual([90, 110, 130]);
  });

  it('cover 的自动定调与真正转换共用同一个请求级 f0 跟踪器', () => {
    const source = readFileSync(WORKER, 'utf8');
    expect(source).toContain('f0 = _key_f0(vocal_path, req_f0)');
    expect(source).toContain('f0_method_override=req_f0,');
    expect(source).toContain('def req_f0_method(req: dict) -> str:');
  });

  it('八度修复 plan 跟随本次 f0 跟踪器，但以 RMVPE 为基准补位', () => {
    const source = readFileSync(WORKER, 'utf8');
    expect(source).toContain('def _f0_plan(audio, method=None):');
    expect(source).toContain('plan = _f0_plan(audio, method)');
    expect(source).toContain('source = _merge_f0_plan(rmvpe, primary)');
    expect(source).toContain('vc.pipeline.get_f0(np.asarray(audio, dtype=np.float32), p_len, 0, method)[1]');
    // RMVPE 有值的帧必须保留 RMVPE，不能被所选跟踪器覆盖。
    expect(source).toContain('mask = (rmvpe[:n] <= 0)');
  });
});

function runWorkerProbe(snippet: string): Record<string, unknown> {
  const script = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location("rvc_worker", r"${WORKER}")`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    snippet,
  ].join('\n');
  const result = spawnSync(PYTHON, ['-c', script], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  if (result.status !== 0) throw new Error(result.stderr || `python exited ${result.status}`);
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

describe('worker ffmpeg 缺失提示', () => {
  it.skipIf(!PYTHON)('WinError 2 的解码失败明确指向 ffmpeg 与一键安装', () => {
    const out = runWorkerProbe(String.raw`
err = FileNotFoundError(2, "系统找不到指定的文件。", "ffmpeg")
print(json.dumps({
    "msg": mod._decode_error_message(err),
    "other": mod._decode_error_message(ValueError("坏文件")),
}))
`);
    expect(out.msg).toContain('ffmpeg');
    expect(out.msg).toContain('一键安装');
    expect(out.other).not.toContain('一键安装');
  });

  it.skipIf(!PYTHON)('高音补救缺 ffmpeg 时给出可见原因，不再静默跳过', () => {
    const out = runWorkerProbe(String.raw`
import shutil
real = shutil.which
shutil.which = lambda name: None
try:
    mod._shift_pitch_formant([0.0] * 100, 44100, 3)
    message = "no-error"
except Exception as error:
    message = str(error)
finally:
    shutil.which = real
print(json.dumps({"msg": message}))
`);
    expect(out.msg).toContain('ffmpeg');
    expect(out.msg).toContain('一键安装');
  });
});

describe('worker 混音防削波', () => {
  it.skipIf(!NUMPY)('防削波方式缺省/非法时回落峰值限幅，scale 仅认显式值', () => {
    const out = runWorkerProbe(String.raw`
print(json.dumps({
    "default": mod._clip_mode({}),
    "limit": mod._clip_mode({"clipMode": "limit"}),
    "scale": mod._clip_mode({"clipMode": "scale"}),
    "upper": mod._clip_mode({"clipMode": " SCALE "}),
    "bogus": mod._clip_mode({"clipMode": "hard"}),
}))
`);
    expect(out.default).toBe('limit');
    expect(out.limit).toBe('limit');
    expect(out.scale).toBe('scale');
    expect(out.upper).toBe('scale');
    expect(out.bogus).toBe('limit');
  });

  it.skipIf(!SCIPY)('峰值限幅只压超限瞬态峰：其余样本不动，人声抬高不再连累伴奏', () => {
    const out = runWorkerProbe(String.raw`
import numpy as np
sr = 44100
n = sr
t = np.arange(n) / sr
inst = 0.5 * np.sin(2 * np.pi * 110 * t)
voc = 0.4 * np.sin(2 * np.pi * 440 * t)
voc[22050] += 0.8
mix = inst + voc * 1.5
over = int(abs(mix).max() > 0.99)
lim, lscale, ldb = mod._apply_clip_guard(mix, "limit")
sca, sscale, sdb = mod._apply_clip_guard(mix, "scale")
flat = np.asarray(lim).reshape(-1)
quiet = 5000
print(json.dumps({
    "over": over,
    "limitScale": float(lscale),
    "limitDb": float(ldb),
    "scaleScale": float(sscale),
    "scaleDb": float(sdb),
    "limitPeak": float(np.abs(np.asarray(lim)).max()),
    "scalePeak": float(np.abs(np.asarray(sca)).max()),
    "limitQuietErr": float(abs(flat[quiet] - mix[quiet])),
    "scaleQuietDiff": float(abs(np.asarray(sca).reshape(-1)[quiet] - mix[quiet])),
    "expectedScaleQuietDiff": float(abs(mix[quiet] - mix[quiet] * float(sscale))),
    "peakReduced": float(abs(flat[22050]) < abs(mix[22050])),
    "belowScale": float(mod._apply_clip_guard(inst, "limit")[1]),
    "belowDb": float(mod._apply_clip_guard(inst, "limit")[2]),
}))
`);
    expect(out.over).toBe(1);
    // 峰值限幅：不整体缩放，只压超限峰；远离峰值的样本原样保留（伴奏不变小）。
    expect(out.limitScale).toBe(1);
    expect(Number(out.limitDb)).toBeGreaterThan(0);
    expect(Number(out.limitPeak)).toBeLessThanOrEqual(0.9901);
    expect(Number(out.limitQuietErr)).toBeLessThan(1e-6);
    expect(out.peakReduced).toBe(1);
    // 整体缩放（旧行为）：全曲一起按 0.99/peak 缩小。
    expect(Number(out.scaleScale)).toBeLessThan(1);
    expect(out.scaleDb).toBe(0);
    expect(Number(out.scalePeak)).toBeLessThanOrEqual(0.99 + 1e-6);
    expect(Number(out.scaleQuietDiff)).toBeCloseTo(Number(out.expectedScaleQuietDiff), 6);
    // 没有超限时不缩放也不限幅。
    expect(out.belowScale).toBe(1);
    expect(out.belowDb).toBe(0);
  });

  it.skipIf(!SCIPY)('流式块限幅增益：远离峰值处为 1，峰值处压低且输出不超上限', () => {
    const out = runWorkerProbe(String.raw`
import numpy as np
sr = 44100
n = sr
t = np.arange(n) / sr
sig = 0.3 * np.sin(2 * np.pi * 220 * t)
sig[22050] = 1.4
stereo = np.stack([sig, sig * 0.8], axis=1)
gain = mod._limit_block_gain(stereo, sr, 0.99)
applied = stereo * gain[:, None]
print(json.dumps({
    "frames": int(gain.shape[0]),
    "far": float(gain[5000]),
    "atPeak": float(gain[22050]),
    "peak": float(np.abs(applied).max()),
    "bounded": int(float(gain.min()) > 0 and float(gain.max()) <= 1.0),
}))
`);
    expect(out.frames).toBe(44100);
    expect(out.far).toBe(1);
    expect(Number(out.atPeak)).toBeLessThan(1);
    expect(Number(out.peak)).toBeLessThanOrEqual(0.99 + 1e-6);
    expect(out.bounded).toBe(1);
  });
});

describe('worker 分离模型清理', () => {
  it.skipIf(!PYTHON)('只清目标模型，清掉后能按路径重建，缓存命中不重复构建', () => {
    const out = runWorkerProbe(String.raw`
state = {
    "model": "fast",
    "high": "high", "highPath": "high.ckpt",
    "lead": "lead", "leadPath": "lead.ckpt",
    "dereverb": "dereverb", "dereverbPath": "dereverb.ckpt",
}
mod._release_separator(state, "lead")
released = dict(state)
calls = []
def build():
    calls.append(len(calls) + 1)
    return {"n": len(calls)}
first = mod._cached_separator(state, "lead", "lead.ckpt", build)
second = mod._cached_separator(state, "lead", "lead.ckpt", build)
mod._release_separator(state, "lead")
third = mod._cached_separator(state, "lead", "lead.ckpt", build)
fourth = mod._cached_separator(state, "lead", "other.ckpt", build)
mod._flush_cuda()
print(json.dumps({
    "released": released,
    "builds": len(calls),
    "cacheHit": first is second,
    "rebuilt": third is not first,
    "pathChanged": fourth is not third,
    "path": state["leadPath"],
    "flush": "ok",
}))
`);
    const released = out.released as Record<string, unknown>;
    expect(released.lead).toBeNull();
    expect(released.leadPath).toBe('');
    // 其它模型（默认分离、高质量、去混响）一个都不能动。
    expect(released.model).toBe('fast');
    expect(released.high).toBe('high');
    expect(released.highPath).toBe('high.ckpt');
    expect(released.dereverb).toBe('dereverb');
    expect(released.dereverbPath).toBe('dereverb.ckpt');
    expect(out.builds).toBe(3);
    expect(out.cacheHit).toBe(true);
    expect(out.rebuilt).toBe(true);
    expect(out.pathChanged).toBe(true);
    expect(out.path).toBe('other.ckpt');
    expect(out.flush).toBe('ok');
  });

  it('拆主唱/去混响在各自 separate 之后、run_vc 之前断引用', () => {
    const source = readFileSync(WORKER, 'utf8');
    const leadRun = source.indexOf('lead_sep.separate(full_vocals)');
    const leadDrop = source.indexOf('_release_separator(separation, "lead")');
    const dereverbRun = source.indexOf('dereverb_sep.separate(lead, dereverb_strength)');
    const dereverbDrop = source.indexOf('_release_separator(separation, "dereverb")');
    const vc = source.indexOf('result = run_vc(', dereverbDrop);
    expect(leadRun).toBeGreaterThan(0);
    expect(leadDrop).toBeGreaterThan(leadRun);
    expect(dereverbRun).toBeGreaterThan(leadDrop);
    expect(dereverbDrop).toBeGreaterThan(dereverbRun);
    expect(vc).toBeGreaterThan(dereverbDrop);
    // 清理时先断局部引用，再清缓存。
    expect(source.slice(leadRun, leadDrop)).toContain('lead_sep = None');
    expect(source.slice(dereverbRun, dereverbDrop)).toContain('dereverb_sep = None');
    // 清理后到 VC 之间不能再碰这两个模型（否则结果会依赖被释放的实例）。
    expect(source.slice(leadDrop, vc)).not.toContain('lead_sep.separate');
    expect(source.slice(dereverbDrop, vc)).not.toContain('dereverb_sep.separate');
    // 两处都走同一套释放：清缓存 + gc + empty_cache。
    expect(source.slice(leadDrop, vc)).toContain('_flush_cuda()');
    expect(source.slice(dereverbDrop, vc)).toContain('_flush_cuda()');
  });
});

