"""常驻 RVC 推理 worker。

由 `src/engine.ts` 启动：`python worker.py <codeDir> <voicesDir> <assetsDir>`。
`codeDir` 是包内的 `vendor/rvc`（只读），模型资产在 `assetsDir`（hubert_base/、rmvpe/）。
人声分离模型路径由环境变量 `RVC_UVR_MODEL` 给（空表示没装，分离相关请求直接报错）。
启动时载入 RVC 代码与默认音色、预热一次，然后按行读 stdin 的 JSON 请求、按行写 stdout 的 JSON 结果。

stdout 只放协议行（原 fd 被 dup 出来单独写，其余输出统统改到 stderr），
所以上游 RVC / i18n / torch 的 print 不会污染协议。

请求：
  {"op":"convert","id":1,"input":"a.wav","output":"b.wav","voice":"daifeiyu",
   "pitch":0,"indexRate":0.3,"protect":0.33,"format":"wav"}
  {"op":"separate","id":2,"input":"song.wav","output":"vocals.wav"}
  {"op":"cover","id":3,"input":"song.mp3","output":"cover.wav","voice":"daifeiyu",
   "pitch":0,"indexRate":0.3,"protect":0.33,"format":"wav","vocalGain":0,
   "dereverb":0,"dereverbStrength":0.6,"dereverbModel":"",
   "sessionDir":"<dataDir>/sessions/20261109-221501-a1b2"}
  {"op":"remix","id":4,"vocals":"conv.wav","inst":"inst.wav","output":"mix.wav",
   "format":"wav","vocalGain":0,"instGain":0,"fadeIn":0,"fadeOut":0,"rmsRatio":1.0}
  {"op":"convertRange","id":5,"stem":"stems/vocals.wav","conv":"vocals/conv.wav",
   "startSec":32.0,"endSec":41.0,"contextSec":0.5,"seamSec":0.3,"outSr":44100,
   "voice":"daifeiyu","pitch":2,"indexRate":0.3,"protect":0.33,"inputPeak":0.91,
   "backupPath":"segments/s2.bak.wav"}
  {"op":"restoreRange","id":7,"conv":"vocals/conv.wav","backup":"segments/s2.bak.wav",
   "start":1764000,"end":2205000}  # start/end 是整数样本
  {"op":"peaks","id":6,"path":"vocals/conv.wav","buckets":1200}
  {"op":"mixerSpec","id":9,"path":"stems/vocals.wav"}
  {"op":"mixerAccomp","id":10,"inst":"stems/inst.wav","back":"","backGain":0.4,
   "shift":-2,"output":"out/mixer-accomp-m2.wav"}
  {"op":"mixerPhrase","id":11,"stem":"stems/vocals.wav","inst":"stems/inst.wav",
   "startSec":12.0,"endSec":20.0,"f0Curve":[220.0,0.0],"pitch":2,"output":"tmp/phrase.wav"}
  {"op":"master","id":8,"input":"out/mix-1.wav","output":"out/master-1.wav",
   "format":"wav","targetLufs":-14,"ceilingDb":-1}
  {"op":"shutdown"}

回复：
  {"type":"ready","device":"cuda:0","model":"daifeiyu","warn":null}
  {"type":"result","id":1,"ok":true,"ms":123,"sampleRate":40000}
  {"type":"result","id":3,"ok":true,"ms":12345,"sampleRate":44100,
   "stages":{"separate":6800,"dereverb":0,"convert":7200,"mix":40},"peakScale":0.87,
   "inputPeak":0.91,"rmsRatio":1.23,"durationSec":213.4}
  {"type":"result","id":1,"ok":false,"kind":"decode|infer|param","error":"..."}
  {"type":"result","id":3,"ok":false,"kind":"infer","stage":"separate|convert|mix","error":"..."}  # cover 失败带阶段
  {"type":"fatal","error":"..."}
"""

import json
import math
import os
import sys
import time
import traceback
from io import BytesIO
from pathlib import Path


def _register_runtime_dll_dirs() -> None:
    """把共享运行时的 CUDA / cuDNN / onnxruntime DLL 目录加进 Windows 的 DLL 搜索路径。

    Python 3.8 起扩展模块加载不再只看 PATH；onnxruntime-gpu 需要的 cudnn64_9 / cublas64_12
    在共享运行时的 torch\\lib 里，不调用 os.add_dll_directory 会报「DLL 初始化例程失败」。
    """
    if os.name != "nt":
        return
    candidates = []
    try:
        import importlib.util
        import sysconfig

        for name in ("torch", "onnxruntime"):
            try:
                spec = importlib.util.find_spec(name)
            except Exception:
                spec = None
            origin = getattr(spec, "origin", None) if spec else None
            if origin:
                package = os.path.dirname(os.path.abspath(origin))
                candidates.append(os.path.join(package, "lib"))
                candidates.append(os.path.join(package, "capi"))
        for key in ("purelib", "platlib"):
            purelib = sysconfig.get_paths().get(key)
            if not purelib:
                continue
            candidates.append(os.path.join(purelib, "torch", "lib"))
            candidates.append(os.path.join(purelib, "onnxruntime", "capi"))
            candidates.append(os.path.join(purelib, "ctranslate2"))
        for base in (sys.base_prefix, sys.prefix, sys.exec_prefix):
            if not base:
                continue
            site = os.path.join(base, "Lib", "site-packages")
            candidates.append(os.path.join(site, "torch", "lib"))
            candidates.append(os.path.join(site, "onnxruntime", "capi"))
            candidates.append(os.path.join(base, "Library", "bin"))
            candidates.append(os.path.join(base, "Scripts"))
    except Exception:
        pass
    seen = set()
    existing = []
    for path in candidates:
        if not path or not os.path.isdir(path):
            continue
        full = os.path.abspath(path)
        key = os.path.normcase(full)
        if key in seen:
            continue
        seen.add(key)
        existing.append(full)
    if not existing:
        return
    add_dll_dir = getattr(os, "add_dll_directory", None)
    if add_dll_dir is not None:
        for path in existing:
            try:
                add_dll_dir(path)
            except Exception:
                pass
    os.environ["PATH"] = os.pathsep.join(existing + [os.environ.get("PATH", "")])


def _is_foreign_tools(path: str, root: str) -> bool:
    """gpt-sovits 运行时根也在 sys.path 上，它那份 tools/ 会遮住本项目的 tools.cuda_graph。
    只看有没有 tools 目录，不依赖 tools/asr：运行时包缺 asr 时同样会遮住。"""
    try:
        return os.path.isdir(os.path.join(path, "tools")) and os.path.abspath(path) != root
    except OSError:
        return False


def union_guard_weights(high_w, breath_w):
    """气声/高音幻觉两个 mask 的并集：`1-(1-h)(1-b)`，任一侧为 None 时用另一侧。"""
    import numpy as np

    if high_w is None:
        return breath_w
    if breath_w is None:
        return high_w
    n = min(len(high_w), len(breath_w))
    h = np.asarray(high_w[:n], dtype=np.float32)
    b = np.asarray(breath_w[:n], dtype=np.float32)
    return (1.0 - (1.0 - h) * (1.0 - b)).astype(np.float32)


def blend_guard(conv, dry, weights, integer):
    """按权重把干声混回输出；权重是逐采样 0..1。"""
    import numpy as np

    data = np.asarray(conv, dtype=np.float32)
    mixed = data.copy()
    n = min(mixed.size, len(dry), len(weights))
    if n > 0:
        w = np.asarray(weights[:n], dtype=np.float32)
        d = np.asarray(dry[:n], dtype=np.float32)
        mixed[:n] = data[:n] * (1.0 - w) + d * w
    if integer:
        return (np.clip(mixed, -1.0, 1.0) * 32767.0).astype(np.int16)
    return mixed


def first_guard_pass(conv, dry, high_w, integer):
    """高音幻觉 mask 的第一段混合；返回 `(量化后的输出或 None, 气声 mask 的判断基准)`。

    整数输出与旧版一致：先量化回 int16，再除以 32768 作为气声判断的中间信号。
    """
    import numpy as np

    if high_w is None:
        return None, np.asarray(conv, dtype=np.float32)
    mixed = blend_guard(conv, dry, high_w, integer)
    basis = mixed.astype(np.float32) / 32768.0 if integer else mixed
    return mixed, basis


def second_guard_pass(intermediate, dry, breath_w, integer):
    """气声 mask 的第二段混合；没有气声 mask 时原样返回。"""
    if breath_w is None:
        return intermediate
    return blend_guard(intermediate, dry, breath_w, integer)


# ---------------------------------------------------------------------------
# 母带：ITU-R BS.1770-4 / EBU R128 响度 + 4 倍过采样真峰值 + 只削峰限幅
#
# 全部用运行时已有的 numpy / scipy，不引入新依赖。K 加权系数按 libebur128 的
# 公式从采样率推导（不写死 48 kHz 的那组），44.1 / 48 kHz 都适用。
# ---------------------------------------------------------------------------

LOUDNESS_PRESETS = (-14.0, -16.0, -23.0)


def _k_weighting(audio, sample_rate):
    """两级 K 加权（高架 + 38 Hz 高通），返回同形状 float64。"""
    import math

    import numpy as np
    from scipy.signal import lfilter

    # 第一级：高架（BS.1770 表格参数，按采样率重算双线性变换系数）
    f0 = 1681.974450955533
    gain_db = 3.999843853973347
    q = 0.7071752369554196
    k = math.tan(math.pi * f0 / sample_rate)
    vh = 10.0 ** (gain_db / 20.0)
    vb = vh ** 0.4996667741545416
    a0 = 1.0 + k / q + k * k
    b1 = np.array([(vh + vb * k / q + k * k) / a0, 2.0 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0])
    a1 = np.array([1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0])

    # 第二级：高通
    f0 = 38.13547087602444
    q = 0.5003270373238773
    k = math.tan(math.pi * f0 / sample_rate)
    a0 = 1.0 + k / q + k * k
    b2 = np.array([1.0, -2.0, 1.0])
    a2 = np.array([1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0])

    data = np.asarray(audio, dtype=np.float64)
    return lfilter(b2, a2, lfilter(b1, a1, data, axis=-1), axis=-1)


def _integrated_lufs(audio, sample_rate):
    """门限积分响度（LUFS）：400 ms 块、100 ms 步进、-70 LUFS 绝对门 + 相对 -10 LU 门。"""
    import numpy as np

    y = _k_weighting(audio, sample_rate)
    if y.ndim == 1:
        y = y.reshape(1, -1)
    blocks = max(1, int(round(0.4 * sample_rate)))
    hop = max(1, int(round(0.1 * sample_rate)))
    frames = int(y.shape[1])
    if frames <= 0:
        return float("-inf")
    if frames < blocks:
        power = np.mean(y * y, axis=1)
        total = float(power.sum())
        return -0.691 + 10.0 * np.log10(max(total, 1e-20))

    # 累加平方和，一次算出所有块，避免逐块切片。
    squares = np.cumsum(y * y, axis=1)
    squares = np.concatenate([np.zeros((y.shape[0], 1)), squares], axis=1)
    starts = np.arange(0, frames - blocks + 1, hop)
    means = (squares[:, starts + blocks] - squares[:, starts]) / blocks
    power = means.sum(axis=0)
    loudness = -0.691 + 10.0 * np.log10(np.maximum(power, 1e-20))

    absolute = loudness > -70.0
    if not absolute.any():
        return float("-inf")
    ungated = -0.691 + 10.0 * np.log10(max(float(power[absolute].mean()), 1e-20))
    relative = absolute & (loudness > ungated - 10.0)
    if not relative.any():
        relative = absolute
    return -0.691 + 10.0 * np.log10(max(float(power[relative].mean()), 1e-20))


def _true_peak_db(audio, sample_rate):
    """真峰值：每声道 4 倍过采样后再取绝对值峰值（dBTP）。

    直接拿原始采样点峰值当 true peak 会低估 0.3–1 dB，这里按 BS.1770 的建议
    先做 4 倍多相重采样，再取峰值。
    """
    import numpy as np
    from scipy.signal import resample_poly

    data = np.asarray(audio, dtype=np.float32)
    if data.ndim == 1:
        data = data.reshape(1, -1)
    peak = 0.0
    for channel in data:
        upsampled = resample_poly(channel, 4, 1)
        peak = max(peak, float(np.max(np.abs(upsampled))))
    return 20.0 * np.log10(max(peak, 1e-12))


def _peak_envelope(audio, sample_rate):
    """把 4 倍过采样峰值折回每个基础采样点，供限幅器使用。"""
    import numpy as np
    from scipy.signal import resample_poly

    data = np.asarray(audio, dtype=np.float32)
    if data.ndim == 1:
        data = data.reshape(1, -1)
    frames = int(data.shape[1])
    envelope = np.zeros(frames, dtype=np.float32)
    for channel in data:
        upsampled = np.abs(resample_poly(channel, 4, 1)).astype(np.float32)
        usable = (upsampled.size // 4) * 4
        folded = upsampled[:usable].reshape(-1, 4).max(axis=1)
        if folded.size < frames:
            folded = np.pad(folded, (0, frames - folded.size), mode="edge")
        envelope = np.maximum(envelope, folded[:frames])
    return envelope


# 混音防削波：limit = 只压超限瞬态峰（默认）；scale = 整条等比缩放（旧行为）。
CLIP_CEILING = 0.99
CLIP_CEILING_DB = 20.0 * math.log10(CLIP_CEILING)
CLIP_MODES = ("limit", "scale")


def _clip_mode(req: dict) -> str:
    """请求里的防削波方式；没带或非法时按默认的峰值限幅处理。"""
    mode = str(req.get("clipMode") or "").strip().lower()
    return mode if mode in CLIP_MODES else "limit"


def _limit_block_gain(data, sample_rate=44100, ceiling=CLIP_CEILING):
    """给一段混合信号算平滑限幅增益（逐帧 1 维）；流式混音用，只压超限瞬态峰。"""
    import numpy as np
    from scipy.ndimage import minimum_filter1d
    from scipy.signal import resample_poly

    arr = np.asarray(data, dtype=np.float64)
    if arr.ndim == 1:
        arr = arr[:, None]
    frames = int(arr.shape[0])
    envelope = np.zeros(frames, dtype=np.float64)
    for ch in range(arr.shape[1]):
        upsampled = np.abs(resample_poly(arr[:, ch], 4, 1))
        usable = (upsampled.size // 4) * 4
        folded = upsampled[:usable].reshape(-1, 4).max(axis=1)
        if folded.size < frames:
            folded = np.pad(folded, (0, frames - folded.size), mode="edge")
        envelope = np.maximum(envelope, folded[:frames])
    gain = np.minimum(1.0, ceiling / np.maximum(envelope, 1e-9))
    if float(gain.min()) >= 0.999999:
        return np.ones(frames, dtype=np.float64)
    # 前视 3 ms + 汉宁平滑：和母带限幅同一套形状，但只作用在流式块上。
    lookahead = max(1, int(round(0.003 * sample_rate)))
    window = 2 * lookahead + 1
    ahead = minimum_filter1d(gain, size=window, mode="nearest")
    smooth = np.hanning(window + 2)[1:-1].astype(np.float64)
    smooth /= smooth.sum()
    return np.minimum(np.clip(np.convolve(ahead, smooth, mode="same"), 0.0, 1.0), 1.0)


def _apply_clip_guard(audio, mode, sample_rate=44100):
    """整段已混好的信号按防削波方式处理；返回 (处理后音频, 整体缩放倍率, 最大限幅 dB)。"""
    import numpy as np

    data = np.asarray(audio, dtype=np.float64)
    peak = float(np.abs(data).max()) if data.size else 0.0
    if peak <= CLIP_CEILING:
        return data, 1.0, 0.0
    if mode == "scale":
        scale = CLIP_CEILING / peak
        return data * scale, scale, 0.0
    limited, reduction = _limit_true_peak(data, sample_rate, CLIP_CEILING_DB)
    return limited, 1.0, float(reduction)


def _limit_true_peak(audio, sample_rate, ceiling_db):
    """只压超过 ceiling 的峰：前视 3 ms + 汉宁平滑，返回 (处理后的音频, 最大衰减 dB)。"""
    import numpy as np
    from scipy.ndimage import minimum_filter1d

    data = np.asarray(audio, dtype=np.float32)
    if data.ndim == 1:
        data = data.reshape(1, -1)
    ceiling = 10.0 ** (ceiling_db / 20.0)
    envelope = _peak_envelope(data, sample_rate)
    gain = np.minimum(1.0, ceiling / np.maximum(envelope, 1e-9)).astype(np.float32)
    if float(gain.min()) >= 0.999999:
        return data, 0.0

    # 前视：让增益在峰值到达之前就降下来，避免削掉波头。
    lookahead = max(1, int(round(0.003 * sample_rate)))
    window = 2 * lookahead + 1
    # 对称滑窗最小值：提前与拖后各 3 ms，听感上比瞬时限幅干净。
    ahead = minimum_filter1d(gain, size=window, mode="nearest")
    smooth = np.hanning(window + 2)[1:-1].astype(np.float32)
    smooth /= smooth.sum()
    smooth_gain = np.convolve(ahead, smooth, mode="same").astype(np.float32)
    gain = np.minimum(np.clip(smooth_gain, 0.0, 1.0), 1.0)

    out = (data * gain[None, :]).astype(np.float32)
    # 平滑后再测一次；仍有残余过峰就整体收一点点（通常 < 0.1 dB）。
    peak = _true_peak_db(out, sample_rate)
    if peak > ceiling_db:
        out *= 10.0 ** ((ceiling_db - peak) / 20.0)
    return out, float(-20.0 * np.log10(max(float(gain.min()), 1e-9)))


def master_audio(audio, sample_rate, target_lufs, ceiling_db=-1.0):
    """把音频做响度归一化并限幅；返回 (处理后音频, 各项实测值)。"""
    import numpy as np

    data = np.asarray(audio, dtype=np.float32)
    if data.ndim == 1:
        data = data.reshape(1, -1)
    input_lufs = _integrated_lufs(data, sample_rate)
    input_peak = _true_peak_db(data, sample_rate)
    if not np.isfinite(input_lufs):
        raise ValueError("音频是静音或太轻，量不到响度")

    gain_db = float(target_lufs) - input_lufs
    out = (data * (10.0 ** (gain_db / 20.0))).astype(np.float32)
    limited_db = 0.0
    # 限幅会把响度拉下来一点；最多回头补 3 次增益，再补就只是在压峰。
    for _ in range(4):
        out, current = _limit_true_peak(out, sample_rate, ceiling_db)
        limited_db = max(limited_db, current)
        measured = _integrated_lufs(out, sample_rate)
        delta = float(target_lufs) - measured
        if abs(delta) <= 0.1:
            break
        out = (out * (10.0 ** (delta / 20.0))).astype(np.float32)
    out, current = _limit_true_peak(out, sample_rate, ceiling_db)
    limited_db = max(limited_db, current)
    output_lufs = _integrated_lufs(out, sample_rate)
    output_peak = _true_peak_db(out, sample_rate)
    return out, {
        "targetLufs": round(float(target_lufs), 2),
        "ceilingDb": round(float(ceiling_db), 2),
        "inputLufs": round(float(input_lufs), 2),
        "inputTruePeakDb": round(float(input_peak), 2),
        "outputLufs": round(float(output_lufs), 2),
        "outputTruePeakDb": round(float(output_peak), 2),
        "gainDb": round(float(gain_db), 2),
        "limitedDb": round(float(limited_db), 2),
    }


def _last_line(text, limit: int = 300) -> str:
    """只留上游状态文本的最后一行。

    `vc_single` 失败时给的是「【单次推理】/ 状态: 失败 / …」这样的多行日志，
    整段塞进面板既看不清重点，也会把无关的运行记录一起暴露出来。
    """
    lines = [line.strip() for line in str(text or "").splitlines() if line.strip()]
    return (lines[-1] if lines else str(text or "推理失败"))[:limit]


FFMPEG_HINT = "在「服务」页点「一键安装」自动装好，或安装完整版 ffmpeg（含 ffprobe / ffplay）并加入 PATH"


def _looks_like_missing_ffmpeg(text) -> bool:
    """解码失败是不是「找不到 ffmpeg / ffprobe」——Windows 的 WinError 2 最典型。"""
    raw = str(text or "")
    low = raw.lower()
    if "winerror 2" in low or "filenotfounderror" in low:
        return True
    if "系统找不到指定的文件" in raw:
        return True
    if ("ffmpeg" in low or "ffprobe" in low) and (
        "not found" in low or "no such file" in low or "找不到" in raw or "没有" in raw
    ):
        return True
    return False


def _decode_error_message(error) -> str:
    """worker 解码失败的统一文案：ffmpeg 缺失时明确指出，并给出可操作的办法。"""
    text = str(error)
    if _looks_like_missing_ffmpeg(text):
        return "解码失败：%s（解码需要 ffmpeg，但当前找不到或无法执行它；%s）" % (text, FFMPEG_HINT)
    return "解码失败：%s" % text


def _env_switch(name: str, default: str = "1") -> bool:
    return (os.environ.get(name) or default).strip().lower() not in ("0", "off", "false", "no")


F0_METHODS = ("pm", "rmvpe", "hy2", "swift", "sw2")


def _normalize_f0_method(value) -> str:
    method = str(value or "").strip().lower()
    return method if method in F0_METHODS else ""


def _pick_request_f0_method(value, fallback: str) -> str:
    """请求里的跟踪器：`none` 是独立语义（沿用曲线、不检测），不参与检测器归一化。"""
    method = str(value or "").strip().lower()
    if method == "none":
        return "none"
    return _normalize_f0_method(method) or fallback


def _req_switch(req: dict, key: str, env_name: str, default: str = "1") -> bool:
    """请求参数优先；请求没带时才回落到启动时的环境变量兜底。"""
    value = req.get(key)
    if value is None:
        return _env_switch(env_name, default)
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "off", "false", "no", "")
    return bool(value)


# 高音补救：模型在超出音域的段会整段掉八度（或唱到别的音），此时「降到音域内重唱、
# 再用保共振峰的方式升回去」能保住音高正确。质量不如直接唱，但比整句错调/尖叫好。
HIGH_RESCUE = _env_switch("RVC_HIGH_RESCUE")
RESCUE_FLOOR = float(os.environ.get("RVC_HIGH_RESCUE_FLOOR") or 800.0)
RESCUE_ERR_ST = float(os.environ.get("RVC_HIGH_RESCUE_ERR") or 3.0)
RESCUE_MIN_BAD = float(os.environ.get("RVC_HIGH_RESCUE_MIN") or 0.15)
RESCUE_STEPS = max(1, int(float(os.environ.get("RVC_HIGH_RESCUE_STEPS") or 3)))


def _rescue_stats(enabled=None, **overrides):
    """高音补救统计：是否触发 / 是否采用 / 修复前后错音率 / 移调步数。"""
    stats = {
        "enabled": bool(HIGH_RESCUE if enabled is None else enabled),
        "triggered": False,
        "applied": False,
        "badBefore": 0.0,
        "badAfter": 0.0,
        "totalFrames": 0,
        "steps": int(RESCUE_STEPS),
    }
    stats.update(overrides)
    return stats

# A 组三项（默认全关；关闭时走原来的固定 20 s 分片与 RMVPE，输出不变）：
#   RVC_SILENCE_CHUNK    按能量静音点找切点，找不到再退回固定 20 s。
#   RVC_F0_OCTAVE_FIX    生成「只升不降」的八度修复曲线，并交给注入使用。
SILENCE_CHUNK = _env_switch("RVC_SILENCE_CHUNK", "0")
F0_OCTAVE_FIX = _env_switch("RVC_F0_OCTAVE_FIX", "0")


def _request_f0_curve(req):
    """请求里带的外部 f0 曲线（10 ms 一帧，Hz，0 = 清音）；没带或为空返回 None。"""
    raw = req.get("f0Curve")
    if not isinstance(raw, list) or not raw:
        return None
    import numpy as np

    return np.asarray(raw, dtype=np.float64).reshape(-1)




def _pitch_curve(samples, sample_rate):
    """10 ms 网格的 F0 曲线（Hz，0 表示清音）；上限放到 2400 以覆盖宽音域音色。"""
    import numpy as np
    import parselmouth

    data = np.asarray(samples, dtype=np.float64)
    if data.ndim > 1:
        data = data.mean(axis=1)
    if data.size < int(0.05 * sample_rate):
        return np.zeros(0, dtype=np.float32)
    pitch = parselmouth.Sound(data, sampling_frequency=float(sample_rate)).to_pitch_ac(
        time_step=0.01, voicing_threshold=0.6, pitch_floor=75.0, pitch_ceiling=2400.0
    )
    return np.asarray(pitch.selected_array["frequency"], dtype=np.float32)


def _high_error_ratio(src_f0, out_f0, pitch: int):
    """高音段里「输出音高错得离谱」的帧占比；错得离谱 = 差 3 个半音以上（含整八度）。"""
    import numpy as np

    count = min(int(src_f0.size), int(out_f0.size))
    if count < 40:
        return 0.0, 0
    expected = src_f0[:count].astype(np.float32) * float(2.0 ** (float(pitch) / 12.0))
    got = out_f0[:count]
    mask = (expected >= RESCUE_FLOOR) & (src_f0[:count] > 0) & (got > 0)
    total = int(mask.sum())
    if total < 40:
        return 0.0, total
    ratio = np.maximum(got[mask] / np.maximum(expected[mask], 1e-6), 1e-6)
    steps = np.abs(12.0 * np.log2(ratio))
    return float((steps >= RESCUE_ERR_ST).mean()), total


ACTIVE_FRAME_SECONDS = 0.1
ACTIVE_DB_BELOW_P95 = 30.0


def _active_ratio(audio, sample_rate: int = 44100):
    """人声活跃占比：100 ms RMS ≥ 该轨 95 分位 − 30 dB 的帧占全曲比例。

    只做体检提示，不参与门控。数据太短 / 全静音时返回 None。
    """
    import numpy as np

    x = np.asarray(audio, dtype=np.float64)
    if x.ndim > 1:
        x = x.mean(axis=0)
    x = x.reshape(-1)
    win = max(1, int(round(ACTIVE_FRAME_SECONDS * sample_rate)))
    frames = int(x.size) // win
    if frames < 2:
        return None
    blocks = x[: frames * win].reshape(frames, win)
    rms = np.sqrt(np.mean(blocks ** 2, axis=1) + 1e-12)
    reference = float(np.percentile(rms, 95))
    if reference <= 0:
        return None
    threshold = reference * (10.0 ** (-ACTIVE_DB_BELOW_P95 / 20.0))
    return float(np.mean(rms >= threshold))


# 拆主唱 / lead rescue（默认关闭拆主唱；rescue 随拆主唱自动启用，环境变量只用于调试关闭）。
SPLIT_LEAD_DEFAULT = _env_switch("RVC_SPLIT_LEAD", "0")
BACK_GAIN_DEFAULT = 0.4
# 去混响：默认关；强度默认 60%（100% 会明显削掉气声和尾音）。环境变量只用于调试默认值。
DEREVERB_DEFAULT = _env_switch("RVC_DEREVERB", "0")
DEREVERB_STRENGTH_DEFAULT = 0.6
LEAD_RESCUE = _env_switch("RVC_LEAD_RESCUE", "1")
LEAD_RESCUE_LOSS_DB = 10.0
LEAD_RESCUE_GAP_FRAMES = 4
LEAD_RESCUE_MIN_SECONDS = 1.0
LEAD_RESCUE_FADE_SECONDS = 0.05


def _frame_rms_db(audio, sample_rate: int, win: int):
    """按固定帧长算 RMS 电平（dB），多声道先平均。返回 (db, 帧数)。"""
    import numpy as np

    x = np.asarray(audio, dtype=np.float64)
    if x.ndim > 1:
        x = x.mean(axis=0)
    x = x.reshape(-1)
    frames = int(x.size) // win
    if frames <= 0:
        return np.zeros(0, dtype=np.float64), 0
    blocks = x[: frames * win].reshape(frames, win)
    rms = np.sqrt(np.mean(blocks ** 2, axis=1) + 1e-12)
    return 20.0 * np.log10(rms + 1e-12), frames


# 伴奏检测：分离后的伴奏轨 RMS 比人声轨低 40 dB 以上，或绝对电平低于 -60 dBFS，
# 判定输入本身没有伴奏。分离残留通常在 -35 dB 以下，留 5 dB 余量；绝对下限用来兜住
# 「整轨数字静音 / 近静音」这类相对差没有意义的情况（两轨都在 -240 dB 附近）。
ACCOMPANIMENT_REL_DB = -40.0
ACCOMPANIMENT_FLOOR_DB = -60.0


def _stem_rms_db(stem):
    """整条分轨的 RMS 电平（dBFS）；空轨按 -240 dB。

    30 分钟的立体声有上亿个样本，按 100 万样本分块累加平方和，
    避免一次性转 float64 再算 mean 时多占一份整轨内存。
    """
    import numpy as np

    x = np.asarray(stem, dtype=np.float32).reshape(-1)
    if x.size == 0:
        return -240.0
    total = 0.0
    block = 1 << 20
    for start in range(0, x.size, block):
        piece = x[start:start + block].astype(np.float64)
        total += float(np.dot(piece, piece))
    rms = float(np.sqrt(total / x.size))
    return 20.0 * float(np.log10(rms + 1e-12))


def _no_accompaniment(inst_db: float, vocal_db: float) -> bool:
    """伴奏轨低于人声 40 dB，或自身低于 -60 dBFS，就当作没有伴奏可混。"""
    return bool(inst_db <= ACCOMPANIMENT_FLOOR_DB or inst_db - vocal_db <= ACCOMPANIMENT_REL_DB)


def _effective_with_bgm(with_bgm: bool, no_accompaniment: bool) -> bool:
    """没有伴奏时即使请求带 BGM 也只输出人声，避免混出一条近似静音的伴奏。"""
    return bool(with_bgm) and not bool(no_accompaniment)


def _rescue_lead(lead, back, vocals, sample_rate: int = 44100):
    """把「人声在唱但主唱丢失」的段用整条 vocals 补回，并把对应 back 静音。

    判据：100 ms 一帧 RMS；vocals 的 p95 − 30 dB 以上算在唱；
    lead 比 vocals 低 10 dB 以上算主唱丢失。间隔 ≤4 帧并段，并段后短于 1 s 不处理；
    命中段边缘做 50 ms 线性淡入淡出。始终按整条轨的长度写回，不做最短轨截断。
    """
    import numpy as np

    if not LEAD_RESCUE:
        return lead, back, []

    lead_arr = np.asarray(lead, dtype=np.float32)
    back_arr = np.asarray(back, dtype=np.float32)
    vocal_arr = np.asarray(vocals, dtype=np.float32)
    if lead_arr.size == 0 or back_arr.size == 0 or vocal_arr.size == 0:
        return lead, back, []

    squeeze = lead_arr.ndim == 1
    if squeeze:
        lead_arr = lead_arr[None, :]
        back_arr = back_arr[None, :]
        vocal_arr = vocal_arr[None, :]

    n = min(lead_arr.shape[1], back_arr.shape[1], vocal_arr.shape[1])
    if n <= 0:
        return lead, back, []
    # 只把前 n 个样本用于判据；写回仍保留 lead/back 的完整长度，避免按最短轨砍尾。
    lead_view = lead_arr[:, :n]
    back_view = back_arr[:, :n]
    vocal_view = vocal_arr[:, :n]

    win = max(1, int(round(ACTIVE_FRAME_SECONDS * sample_rate)))
    vocal_db, frames = _frame_rms_db(vocal_view, sample_rate, win)
    lead_db, _ = _frame_rms_db(lead_view, sample_rate, win)
    if frames < 2:
        return lead, back, []

    reference = float(np.percentile(vocal_db, 95))
    if not np.isfinite(reference) or reference <= -100.0:
        return lead, back, []

    active = vocal_db >= reference - ACTIVE_DB_BELOW_P95
    lost = (lead_db - vocal_db) < -LEAD_RESCUE_LOSS_DB
    mask = active & lost

    runs = []
    start = None
    for index, hit in enumerate(mask):
        if hit and start is None:
            start = index
        elif not hit and start is not None:
            runs.append([start, index])
            start = None
    if start is not None:
        runs.append([start, frames])

    merged = []
    for run_start, run_end in runs:
        if merged and run_start - merged[-1][1] <= LEAD_RESCUE_GAP_FRAMES:
            merged[-1][1] = run_end
        else:
            merged.append([run_start, run_end])

    min_samples = int(round(LEAD_RESCUE_MIN_SECONDS * sample_rate))
    fade = max(1, int(round(LEAD_RESCUE_FADE_SECONDS * sample_rate)))
    out_lead = lead_arr.copy()
    out_back = back_arr.copy()
    segments = []
    for run_start, run_end in merged:
        a = max(0, int(run_start) * win)
        b = min(n, int(run_end) * win)
        if b - a < min_samples:
            continue
        length = b - a
        crossfade = min(fade, max(1, length // 2))
        weight = np.ones(length, dtype=np.float64)
        weight[:crossfade] = np.linspace(0.0, 1.0, crossfade, endpoint=False)
        weight[-crossfade:] = np.linspace(1.0, 0.0, crossfade, endpoint=False)
        out_lead[:, a:b] = lead_view[:, a:b] * (1.0 - weight) + vocal_view[:, a:b] * weight
        out_back[:, a:b] = back_view[:, a:b] * (1.0 - weight)
        segments.append((a / float(sample_rate), b / float(sample_rate)))

    if not segments:
        return lead, back, []
    if squeeze:
        return out_lead[0], out_back[0], segments
    return out_lead, out_back, segments


def _silence_chunk_cuts(
    audio,
    sample_rate: int = 16000,
    target: float = 20.0,
    max_len: float = 41.0,
    min_len: float = 4.0,
    search: float = 6.0,
    silence_db: float = -34.0,
):
    """在目标切点附近找能量最低的静音段中心作为切点；找不到就退回固定长度。

    返回绝对样本切点列表（不含 0 和结尾）。切点落在 10 ms 帧边界上，
    这样后续交叉淡化与 f0 分片都按同一网格对齐。
    """
    import numpy as np

    x = np.asarray(audio, dtype=np.float32).reshape(-1)
    n = int(x.size)
    target_n = int(round(target * sample_rate))
    if n <= target_n:
        return []
    hop = 160
    win = max(hop, int(round(0.02 * sample_rate)))
    if n < win:
        return []
    frames = (n - win) // hop + 1
    if frames < 4:
        return []
    # 10 ms 一格的短时 RMS，dBFS。
    squares = np.concatenate(([0.0], np.cumsum(x.astype(np.float64) ** 2)))
    starts = np.arange(frames, dtype=np.int64) * hop
    rms = np.sqrt(np.maximum(squares[starts + win] - squares[starts], 0.0) / win)
    level = 20.0 * np.log10(rms + 1e-9)
    loud = float(np.percentile(level, 95))
    threshold = max(-70.0, loud + silence_db)
    min_n = max(1, int(round(min_len * sample_rate)))
    max_n = max(min_n, int(round(max_len * sample_rate)))
    search_n = max(0, int(round(search * sample_rate)))

    cuts = []
    start = 0
    while n - start > target_n:
        desired = start + target_n
        # 离结尾不足一段最小值时把剩下的并进最后一片，别切出几百毫秒的尾巴。
        if n - desired < min_n:
            break
        hi = min(n, start + max_n)
        lo = max(start + min_n, desired - search_n)
        if hi <= lo:
            break
        f_lo = max(0, lo // hop)
        f_hi = min(frames, hi // hop + 1)
        cut = min(desired, hi)
        if f_hi > f_lo:
            window = level[f_lo:f_hi]
            idx = int(np.argmin(window))
            if window[idx] <= threshold:
                at = f_lo + idx
                left = at
                right = at
                while left > f_lo and level[left - 1] <= threshold:
                    left -= 1
                while right + 1 < f_hi and level[right + 1] <= threshold:
                    right += 1
                cut = ((left + right) // 2) * hop
                cut = max(start + min_n, min(cut, hi))
        if cut <= start:
            break
        cuts.append(int(cut))
        start = int(cut)
    return cuts


def _octave_st(f0):
    """Hz → MIDI 半音（0 / 负值视为清音，返回 NaN）。"""
    import numpy as np

    x = np.asarray(f0, dtype=np.float64)
    return np.where(x > 0, 69.0 + 12.0 * np.log2(np.where(x > 0, x, 1.0) / 440.0), np.nan)


def _octave_low_is_lead(audio, raw):
    """干声里低八度那个人本来就是主唱时，不要把他升上去。

    按 RMVPE 测到的音高算奇数次谐波（f,3f,5f,7f）比偶数次强多少 dB；
    每个音（音高连续、相邻差不到 7 个半音）取中位数，>= 0 dB 的整音标出来。
    """
    import librosa
    import numpy as np

    x = np.asarray(audio, dtype=np.float32).reshape(-1)
    raw = np.asarray(raw, dtype=np.float64).reshape(-1)
    n = int(raw.size)
    out = np.zeros(n, dtype=bool)
    if n < 8 or x.size < 160:
        return out
    try:
        spec = np.abs(librosa.stft(x, n_fft=2048, hop_length=160)) ** 2
    except Exception:
        return out
    m = min(n, spec.shape[1])
    if m <= 0:
        return out
    odd_even = np.full(n, np.nan, dtype=np.float64)
    voiced = np.flatnonzero(raw[:m] > 0)
    if voiced.size:
        bins = np.round(
            raw[voiced, None] * np.arange(1, 9)[None, :] / (16000.0 / 2048.0)
        ).astype(np.int64)
        energy = sum(
            spec[np.clip(bins + d, 0, spec.shape[0] - 1), voiced[:, None]]
            for d in (-1, 0, 1)
        )
        odd_even[voiced] = 10.0 * np.log10(
            (energy[:, 0::2].sum(axis=1) + 1e-12)
            / (energy[:, 1::2].sum(axis=1) + 1e-12)
        )
    semis = _octave_st(raw)
    j = 0
    while j < n:
        if np.isnan(semis[j]):
            j += 1
            continue
        end = j
        while (
            end + 1 < n
            and not np.isnan(semis[end + 1])
            and abs(semis[end + 1] - semis[end]) < 7
        ):
            end += 1
        values = odd_even[j : end + 1]
        if np.any(~np.isnan(values)):
            out[j : end + 1] = np.nanmedian(values) >= 0.0
        j = end + 1
    return out


def _octave_window_rule(raw, allowed):
    """窗口规则：0.5 s 内八度跳变 >= 2 次，且窗口里出现高一个八度的帧 → 整个音升。"""
    import numpy as np

    n = int(raw.size)
    window = 25
    semis = _octave_st(raw)
    jump = np.zeros(n, dtype=bool)
    jump[1:] = (
        ~np.isnan(semis[1:])
        & ~np.isnan(semis[:-1])
        & (np.abs(semis[1:] - semis[:-1]) >= 9)
        & (np.abs(semis[1:] - semis[:-1]) <= 15)
    )
    cumulative = np.concatenate(([0], np.cumsum(jump)))
    up = np.zeros(n, dtype=bool)
    for t in np.flatnonzero(~np.isnan(semis)):
        a, b = max(0, t - window), min(n, t + window + 1)
        if cumulative[b] - cumulative[a] >= 2 and np.any(
            (semis[a:b] - semis[t] >= 9) & (semis[a:b] - semis[t] <= 15)
        ):
            up[t] = True
    # 一个音要么整个升、要么不动；上面那层占 >= 5% 才认为有第二个声部。
    fold = lambda value: (value + 6) % 12 - 6
    j = 0
    while j < n:
        if np.isnan(semis[j]):
            j += 1
            continue
        end = j
        while (
            end + 1 < n
            and not np.isnan(semis[end + 1])
            and abs(fold(semis[end + 1] - semis[end])) < 1.5
        ):
            end += 1
        seg = semis[j : end + 1]
        top = np.nanpercentile(seg, 95)
        upper = (top - seg) <= 3
        lower = (top - seg) >= 9
        allow = np.mean(allowed[j : end + 1]) >= 0.5 if allowed is not None else True
        up[j : end + 1] = bool(
            up[j : end + 1].any()
            and upper.mean() >= 0.05
            and lower.any()
            and allow
        )
        j = end + 1
    fixed = raw.copy()
    fixed[up] = raw[up] * 2.0
    return fixed


def _octave_find_repeats(chroma, raw, window=250, hop=125, max_cost=0.12):
    """整首按 2.5 s 窗口找重复段（音级特征 subsequence DTW）。"""
    import librosa
    import numpy as np
    from scipy.ndimage import minimum_filter1d

    n = min(chroma.shape[1], raw.size)
    if n < window + 2:
        return []
    C, raw = chroma[:, :n], raw[:n]
    steps = np.array([[1, 1], [1, 2], [2, 1]])
    found = []
    for a in range(0, n - window, hop):
        if (raw[a : a + window] > 0).mean() < 0.5:
            continue
        b = a + window
        try:
            cost = (
                librosa.sequence.dtw(
                    X=C[:, a:b],
                    Y=C,
                    metric="cosine",
                    subseq=True,
                    backtrack=False,
                    step_sizes_sigma=steps,
                )[-1]
                / window
            )
        except Exception:
            continue
        local = np.flatnonzero(
            (cost == minimum_filter1d(cost, max(3, window // 2))) & (cost <= max_cost)
        )
        candidates = []
        for end in local[np.argsort(cost[local])]:
            lo = max(0, end - 2 * window)
            try:
                _, path = librosa.sequence.dtw(
                    X=C[:, a:b],
                    Y=C[:, lo : end + 1],
                    metric="cosine",
                    subseq=True,
                    step_sizes_sigma=steps,
                )
            except Exception:
                continue
            start = lo + path[-1][1]
            if not 0.7 <= (end + 1 - start) / window <= 1.4:
                continue
            if min(end + 1, b) - max(start, a) > 0:
                continue
            if any(abs(start - c[0]) < window / 2 for c in candidates):
                continue
            candidates.append((int(start), int(end + 1), round(float(cost[end]), 3)))
            if len(candidates) >= 6:
                break
        if candidates:
            found.append({"a": (a, b), "refs": sorted(candidates)})
    return found


def _octave_repeat_rule(chroma, source, raw, table, allowed, pad=100, refx=2.0):
    """重复对照：这一段比最像的几处低一个八度左右、持续 >= 150 ms → 升。"""
    import librosa
    import numpy as np

    n = int(source.size)
    fixed = source.copy()
    for entry in table:
        a_slice = slice(*entry["a"])
        best = min(cost for _, _, cost in entry["refs"])
        refs = []
        for c0, c1, cost in entry["refs"]:
            if cost > refx * max(best, 0.005):
                continue
            a = max(0, a_slice.start - pad)
            b = min(n, a_slice.stop + pad)
            c = max(0, c0 - pad)
            d = min(n, c1 + pad)
            try:
                _, path = librosa.sequence.dtw(X=chroma[:, a:b], Y=chroma[:, c:d], metric="cosine")
            except Exception:
                continue
            ref = np.full(b - a, np.nan)
            for p, q in path[::-1]:
                at = c + q
                if 0 <= at < n:
                    ref[p] = _octave_st(source[at : at + 1])[0]
            refs.append(ref[a_slice.start - a : a_slice.start - a + a_slice.stop - a_slice.start])
        if not refs:
            continue
        ref = np.nanmedian(np.vstack(refs), axis=0) if len(refs) > 1 else refs[0]
        seg = _octave_st(source[a_slice])
        low = ((ref - seg) >= 9) & ((ref - seg) <= 15)
        region = np.convolve(low.astype(float), np.ones(31) / 31, "same") > 0.5
        k = 0
        while k < len(seg):
            if not region[k]:
                k += 1
                continue
            end = k
            while end + 1 < len(seg) and region[end + 1]:
                end += 1
            allow = np.mean(allowed[a_slice.start + k : a_slice.start + end + 1]) >= 0.5
            if end - k + 1 >= 15 and allow:
                idx = a_slice.start + k + np.flatnonzero(low[k : end + 1])
                fixed[idx] = source[idx] * 2.0
            k = end + 1
    # 一个音里升了的超过三分之一 → 整个音都升。
    raised = fixed > source * 1.5
    j = 0
    while j < n:
        if source[j] <= 0:
            j += 1
            continue
        end = j
        while (
            end + 1 < n
            and source[end + 1] > 0
            and abs(12.0 * np.log2(source[end + 1] / source[end])) < 0.7
        ):
            end += 1
        if raised[j : end + 1].mean() > 1.0 / 3.0:
            fixed[j : end + 1] = source[j : end + 1] * 2.0
        j = end + 1
    return np.where(raw > 0, np.minimum(fixed, raw * 2.0), fixed)


def _octave_blip_rule(fixed, raw, allowed, short=15, near=10):
    """短时掉八度：<=150 ms、比前后都低 9–15 个半音 → 升。"""
    import numpy as np

    n = int(fixed.size)
    semis = _octave_st(fixed)
    voiced = ~np.isnan(semis)
    result = fixed.copy()

    def side(at, step):
        got = []
        i = at
        while 0 <= i < n and len(got) < 5:
            if voiced[i]:
                got.append(semis[i])
            elif not got and abs(i - at) >= near:
                break
            i += step
        return np.median(got) if len(got) == 5 else np.nan

    count = 0
    j = 0
    while j < n:
        if not voiced[j]:
            j += 1
            continue
        end = j
        while end + 1 < n and voiced[end + 1] and abs(semis[end + 1] - semis[end]) < 7:
            end += 1
        if end - j + 1 <= short:
            left, right = side(j - 1, -1), side(end + 1, 1)
            lower = np.min([left, right])
            d = lower - np.max(semis[j : end + 1])
            allow = np.mean(allowed[j : end + 1]) >= 0.5
            if (
                not np.isnan(d)
                and 9 <= lower - np.median(semis[j : end + 1]) <= 15
                and d >= 7
                and allow
            ):
                result[j : end + 1] = np.minimum(
                    fixed[j : end + 1] * 2.0,
                    np.where(raw[j : end + 1] > 0, raw[j : end + 1] * 2.0, fixed[j : end + 1] * 2.0),
                )
                count += 1
        j = end + 1
    return result


def _octave_edge_rule(fixed, raw, gap=3, edge=2.0):
    """边界防拆断：升上去的一片紧挨着没升、且原始测量在交界处连续 → 整片恢复。"""
    import numpy as np

    result = fixed.copy()
    n = int(result.size)
    semis = _octave_st(raw)
    raised = (raw > 0) & (result > raw * 1.5)
    j = 0
    while j < n:
        if not raised[j]:
            j += 1
            continue
        end = j
        while True:
            k = end + 1
            while k < n and raw[k] <= 0 and k - end <= gap:
                k += 1
            if k < n and k - end <= gap + 1 and raised[k]:
                end = k
            else:
                break
        broken = False
        for at, step in ((j, -1), (end, 1)):
            k = at + step
            while 0 <= k < n and raw[k] <= 0 and abs(k - at) <= gap:
                k += step
            if 0 <= k < n and raw[k] > 0 and not raised[k] and abs(semis[k] - semis[at]) < edge:
                broken = True
        if broken:
            result[j : end + 1] = np.where(raised[j : end + 1], raw[j : end + 1], result[j : end + 1])
        j = end + 1
    return result


def _merge_f0_plan(base, fill):
    """以 RMVPE 为基准，只在它无值的帧上用本次跟踪器补位。

    sw2 在高音区可能自己上翻一个八度（它的 pm 守卫是单向的），rmvpe 有值的帧
    一律保留 rmvpe；只有 rmvpe=0 而所选跟踪器有值时才补，覆盖低频/颤音等漏检。
    """
    import numpy as np

    base = np.asarray(base, dtype=np.float64).reshape(-1)
    fill = np.asarray(fill, dtype=np.float64).reshape(-1)
    if base.size == 0:
        return fill.copy()
    out = np.where(np.isfinite(base), base, 0.0)
    fill = np.where(np.isfinite(fill), fill, 0.0)
    n = min(out.size, fill.size)
    if n > 0:
        gap = out[:n] <= 0
        out[:n] = np.where(gap & (fill[:n] > 0), fill[:n], out[:n])
    return out


def _octave_rule_error(exc):
    """八度规则在空候选段会触发已捕获的 ValueError；只留真实异常栈。"""
    if isinstance(exc, ValueError) and "sample points is empty" in str(exc):
        return
    traceback.print_exc()


def _repair_f0_octave_up(audio, raw):
    """八度修复：只升不降，每帧最多比 RMVPE 原始测量高一个八度。

    四条规则全部来自 dsh-singinglab 的 assets/sing/pitch_fix.py（窗口跳变、重复段 DTW 对照、
    短时掉八度、边界防拆断）。A 组没有拆主唱/和声轨，因此没有「和声比人声低多少 dB」这一层；
    改用干声奇偶谐波判断「低八度的人是不是本来就是主唱」，命中就不升。
    """
    import librosa
    import numpy as np

    raw = np.asarray(raw, dtype=np.float64).reshape(-1)
    n = int(raw.size)
    if n < 40:
        return raw.copy()
    # 整段都没有有音高的帧：四条规则都是空集合上的 no-op，直接返回，
    # 省掉一次 CQT，也避免下游 find_peaks 在空数组上打 traceback。
    if not np.any(raw > 0):
        return raw.copy()
    x = np.asarray(audio, dtype=np.float32).reshape(-1)
    lead = np.zeros(n, dtype=bool)
    try:
        lead = _octave_low_is_lead(x, raw)
    except Exception as exc:
        _octave_rule_error(exc)
    allowed = ~lead

    chroma = None
    try:
        chroma = librosa.feature.chroma_cqt(y=x, sr=16000, hop_length=160)
        m = min(chroma.shape[1], n)
        if m < n:
            chroma = np.pad(chroma, ((0, 0), (0, n - m)), mode="edge")
        else:
            chroma = chroma[:, :n]
        chroma[:, chroma.sum(axis=0) == 0] = 1.0 / 12.0
    except Exception as exc:
        _octave_rule_error(exc)

    try:
        fixed = _octave_window_rule(raw, allowed)
    except Exception as exc:
        _octave_rule_error(exc)
        fixed = raw.copy()
    if chroma is not None:
        try:
            table = _octave_find_repeats(chroma, raw)
            if table:
                fixed = _octave_repeat_rule(chroma, fixed, raw, table, allowed)
        except Exception as exc:
            _octave_rule_error(exc)
    try:
        fixed = _octave_blip_rule(fixed, raw, allowed)
    except Exception as exc:
        _octave_rule_error(exc)
    try:
        fixed = _octave_edge_rule(fixed, raw)
    except Exception as exc:
        _octave_rule_error(exc)
    fixed = np.nan_to_num(fixed, nan=0.0, posinf=0.0, neginf=0.0)
    # 只升不降，且最多升一个八度。
    return np.where(raw > 0, np.clip(fixed, raw, raw * 2.0), fixed)


def _align_latency(shifted, reference, sample_rate, max_ms: float = 120.0):
    """补偿移调器引入的整体延迟（rubberband 会把输出整体推后十几毫秒）。

    用短时能量包络做互相关找延迟——包络对音高变化不敏感，定得准；
    找不到可信峰值就原样返回，绝不把音频越裁越糟。
    """
    import numpy as np

    n = min(np.asarray(shifted).size, np.asarray(reference).size)
    if n < int(0.2 * sample_rate):
        return shifted
    hop = max(1, int(0.005 * sample_rate))
    win = max(1, int(0.010 * sample_rate))
    count = (n - win) // hop
    if count < 8:
        return shifted

    def envelope(samples):
        data = np.asarray(samples, dtype=np.float32)[: n]
        frames = np.lib.stride_tricks.sliding_window_view(data, win)[::hop][:count]
        return np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))

    try:
        a = envelope(reference)
        b = envelope(shifted)
    except Exception:
        return shifted
    a = a - a.mean()
    b = b - b.mean()
    if not np.any(a) or not np.any(b):
        return shifted
    size = 1
    while size < 2 * count:
        size *= 2
    corr = np.fft.irfft(np.fft.rfft(b, size) * np.conj(np.fft.rfft(a, size)), size)[:count]
    limit = max(1, int(max_ms / 5.0))
    lags = np.concatenate((corr[-limit:], corr[:limit]))
    offsets = np.concatenate((np.arange(-limit, 0), np.arange(0, limit)))
    best = int(offsets[int(np.argmax(lags))]) * hop
    peak = float(lags.max() / (np.std(a) * np.std(b) * count + 1e-9))
    if abs(best) < hop or peak < 0.15:
        return shifted
    data = np.asarray(shifted, dtype=np.float32)
    if best > 0:
        out = data[best:]
    else:
        out = np.pad(data, (-best, 0))
    if out.size < np.asarray(reference).size:
        out = np.pad(out, (0, np.asarray(reference).size - out.size))
    return out[: np.asarray(reference).size]


def _shift_pitch_formant(samples, sample_rate, semitones: float, label: str = "高音补救"):
    """升 semitones 半音并保持共振峰（ffmpeg rubberband），走管道不落临时文件。"""
    import shutil
    import subprocess

    import numpy as np

    exe = shutil.which("ffmpeg")
    if not exe:
        # 不再静默跳过：抛给调用方，让 stats.note 与日志都能看到原因。
        raise RuntimeError("%s需要 ffmpeg，但当前找不到；%s" % (label, FFMPEG_HINT))
    rate = float(2.0 ** (float(semitones) / 12.0))
    wave = np.asarray(samples, dtype=np.float32)
    if wave.ndim > 1:
        wave = wave.mean(axis=1)
    wave = np.ascontiguousarray(wave.reshape(-1), dtype="<f4")
    if wave.size < 16:
        return None
    proc = subprocess.run(
        [exe, "-hide_banner", "-loglevel", "error",
         "-f", "f32le", "-ar", str(int(sample_rate)), "-ac", "1", "-i", "pipe:0",
         "-af", "rubberband=pitch=%.6f:formant=preserved" % rate,
         "-f", "f32le", "-ar", str(int(sample_rate)), "-ac", "1", "pipe:1"],
        input=wave.tobytes(), capture_output=True,
    )
    if proc.returncode != 0 or not proc.stdout:
        tail = _last_line(proc.stderr.decode("utf-8", "replace")) if proc.stderr else "returncode %s" % proc.returncode
        print("[rvc] %s跳过：ffmpeg rubberband 不可用（%s）" % (label, tail), file=sys.stderr)
        return None
    out = np.frombuffer(proc.stdout, dtype="<f4").astype(np.float32, copy=True)
    if out.size < 16:
        return None
    return out, int(sample_rate)


def _shift_stem(samples, sample_rate, semitones: int):
    """整条分轨按半音移调，保持原长度与声道；失败返回 None。

    rubberband 会引入十几毫秒的整体延迟，按原声道做包络对齐后再裁/补到原长度，
    保证混音时人声和伴奏不错位、时长不变。
    """
    import numpy as np

    if not semitones:
        return np.asarray(samples, dtype=np.float32)
    arr = np.asarray(samples, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[None, :]
    out = []
    for channel in arr:
        shifted = _shift_pitch_formant(channel, sample_rate, semitones, label="伴奏移调")
        if shifted is None:
            return None
        data, rate = shifted
        if int(rate) != int(sample_rate):
            return None
        data = _align_latency(data, channel, sample_rate)
        if data.size < channel.size:
            data = np.pad(data, (0, channel.size - data.size))
        else:
            data = data[: channel.size]
        data = np.nan_to_num(np.asarray(data, dtype=np.float32), nan=0.0, posinf=0.0, neginf=0.0)
        out.append(data)
    return np.stack(out, axis=0)

def _release_memory() -> None:
    """把本轮推理释放的堆还给系统。

    Windows 上 Python/CRT 的堆不会因为引用归零就收缩；反复整首重跑会把提交内存
    越推越高，最后连 30 MB 的 numpy 分配都会失败（_ArrayMemoryError）。
    """
    try:
        import gc

        gc.collect()
    except Exception:
        pass
    try:
        from tools.cuda_graph import release_all_cuda_graphs

        release_all_cuda_graphs()
    except Exception:
        pass
    if os.name == "nt":
        try:
            import ctypes

            ctypes.CDLL("msvcrt")._heapmin()
        except Exception:
            pass


def _release_separator(state: dict, kind: str) -> None:
    """只清掉指定的分离模型缓存，下次用到时由 get_*_separator 重新载入。"""
    state[kind] = None
    state[kind + "Path"] = ""


def _flush_cuda() -> None:
    """先回收 Python 侧不可达对象，再把它们占用的 CUDA 块还给驱动。

    只做 gc + empty_cache：不碰 RVC 的 CUDA graph，也不清其它模型缓存。
    """
    try:
        import gc

        gc.collect()
    except Exception:
        pass
    try:
        import torch

        torch.cuda.empty_cache()
    except Exception:
        pass


def _replace_with_retry(src: str, dst: str, attempts: int = 8) -> None:
    """用临时文件覆盖目标文件（conv / 成品）；被杀毒或播放器短暂占用时短重试并给出明确原因。"""
    last = None
    for index in range(max(1, attempts)):
        try:
            os.replace(src, dst)
            return
        except OSError as error:
            # Windows 的共享冲突 / 拒绝访问：winerror 5、32、33；其它错误直接抛。
            lock_error = isinstance(error, PermissionError) or getattr(error, "winerror", None) in (5, 32, 33)
            if not lock_error:
                raise
            last = error
            time.sleep(0.08 * (index + 1))
    try:
        if os.path.exists(src):
            os.remove(src)
    except OSError:
        pass
    raise RuntimeError(
        "无法写入 %s：文件可能正在播放或被其它程序占用，请停止播放 / 关闭占用后重试（%s）" % (dst, last)
    )


def _cached_separator(state: dict, kind: str, model_path: str, build, on_load=None):
    """按模型路径缓存分离器；缓存被清或路径变了就重建。"""
    if state[kind] is not None and state[kind + "Path"] == model_path:
        return state[kind]
    separator = build()
    state[kind] = separator
    state[kind + "Path"] = model_path
    if on_load is not None:
        on_load(separator)
    return separator


def main() -> int:
    if len(sys.argv) < 4:
        print("usage: worker.py <codeDir> <voicesDir> <assetsDir>", file=sys.stderr)
        return 2
    root = os.path.abspath(sys.argv[1])
    voices = os.path.abspath(sys.argv[2])
    assets = os.path.abspath(sys.argv[3])

    # 协议通道：先复制一份原 stdout，再把 fd 1 指向 stderr。
    proto = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)

    def emit(obj) -> None:
        proto.write(json.dumps(obj, ensure_ascii=False) + "\n")
        proto.flush()

    # 在 import torch / onnxruntime / RVC 之前先把共享运行时的 CUDA、cuDNN、onnxruntime DLL 目录挂上。
    _register_runtime_dll_dirs()

    if not os.path.isdir(root):
        emit({"type": "fatal", "error": "推理代码目录不存在：%s" % root})
        return 1
    # 资产缺失就在 import torch 之前报出来：引擎能立刻报错，不必等到 3 分钟超时。
    missing = [
        os.path.join(assets, "hubert_base", "config.json"),
        os.path.join(assets, "hubert_base", "pytorch_model.bin"),
        os.path.join(assets, "rmvpe", "rmvpe.pt"),
    ]
    absent = [p for p in missing if not os.path.isfile(p)]
    if absent:
        emit({"type": "fatal", "error": "缺少模型资产：%s（在面板里安装，或把 assets 目录指到已有权重）" % "、".join(absent)})
        return 1
    os.makedirs(voices, exist_ok=True)
    os.makedirs(assets, exist_ok=True)

    sys.path[:] = [p for p in sys.path if not (p and _is_foreign_tools(p, root))]
    # 包内代码（melband）与 worker.py 同目录。共享运行时可能以隔离模式启动，
    # 脚本目录不一定在 sys.path 上；显式补一次，别让高质量分离白白回退。
    here = os.path.dirname(os.path.abspath(__file__))
    if here not in sys.path:
        sys.path.insert(0, here)
    # 人声分离的移植代码在包内 `vendor/uvr`（与 `vendor/rvc` 同级），只读。
    uvr_dir = os.path.join(os.path.dirname(root), "uvr")
    if os.path.isdir(uvr_dir):
        sys.path.insert(0, uvr_dir)
    sys.path.insert(0, root)
    # 共享运行时的 site-packages 里带一份 CPU 版 onnxruntime；派生 venv 里装的是
    # onnxruntime-gpu。venv 的 purelib 本来就在 sys.path 里，但排在运行时后面，
    # 直接 import 会拿到 CPU 版（UVR / SwiftF0 因此回落 CPU）。挪到最前再用。
    try:
        import sysconfig

        purelib = sysconfig.get_paths().get("purelib")
        if purelib and os.path.isdir(purelib):
            sys.path[:] = [
                p for p in sys.path if os.path.abspath(p) != os.path.abspath(purelib)
            ]
            sys.path.insert(0, purelib)
    except Exception:
        pass
    os.chdir(root)

    os.environ["weight_root"] = voices
    os.environ["index_root"] = voices
    os.environ["outside_index_root"] = voices
    os.environ["rmvpe_root"] = os.path.join(assets, "rmvpe")
    os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")
    os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
    # numba 把编译缓存放在源码旁的 __pycache__，启动时用 tempfile 探测目录可写性。
    # Windows 上这个探测在受保护目录（共享运行时的 site-packages）里会按 TMP_MAX 次反复重试，
    # 实测把启动卡死数分钟。目录本身可写，跳过探测，直接建目录。
    try:
        import numba.core.caching as _numba_caching

        def _ensure_cache_path(self) -> None:
            os.makedirs(self.get_cache_path(), exist_ok=True)

        _numba_caching._CacheLocator.ensure_cache_path = _ensure_cache_path
    except Exception:
        pass

    started = time.time()
    from configs.config import Config  # noqa: E402  (先修好 sys.path 再 import)

    saved_argv, sys.argv = sys.argv, [sys.argv[0]]
    try:
        config = Config()
    finally:
        sys.argv = saved_argv
    print(
        "[rvc] 推理设备：%s（%s）"
        % (config.device, "fp16" if config.is_half else "fp32"),
        file=sys.stderr,
    )

    from infer.audio import load_audio, wav2  # noqa: E402
    from infer.vc.modules import VC  # noqa: E402
    from infer import hubert as _hubert  # noqa: E402
    # 上游把 hubert 目录写死在代码根下；资产放在插件数据目录，这里改指过去（模块读的是这个全局量）。
    _hubert.HUBERT_MODEL_PATH = Path(assets, "hubert_base").resolve()

    vc = VC(config)
    current = {"voice": "", "index": ""}

    # f0 跟踪器（分箱映射在三条路径上完全一致）：
    #   rmvpe = 默认。与训练侧默认标签同源（中低音稳；900 Hz 以上容易掉八度）
    #   sw2   = SwiftF0 打底（公开基准精度最高、八度错最少），再用 pm 做八度守卫
    #   swift = 纯 SwiftF0（最快、最省 cpu，无 pm 守卫）
    #   hy2   = 旧默认：rmvpe 打底、只在高音区用 pm 修八度上跳
    #   pm    = 纯 Praat 自相关（高音准，但低音/气声段容易乱跳、把音量打空）
    #   rmvpe = 上游旧默认（中低音稳，900 Hz 以上容易掉八度；也用来做“完全旧行为”回退）
    # 覆盖方式：环境变量 RVC_F0_METHOD=<上面任意一个>（请求里的 f0Method 优先）
    f0_method = _normalize_f0_method(os.environ.get("RVC_F0_METHOD")) or "rmvpe"
    print("[rvc] f0 跟踪器：%s" % f0_method, file=sys.stderr)

    def req_f0_method(req: dict) -> str:
        """本次请求的跟踪器；没带才回落到启动时的环境变量。`none` = 沿用曲线不检测。"""
        return _pick_request_f0_method(req.get("f0Method"), f0_method)


    def voice_path(name: str) -> str:
        base = name if name.lower().endswith(".pth") else name + ".pth"
        return os.path.join(voices, base)

    def write_bin_meta(base: str) -> None:
        """把权重的音高分箱（256/360 bin 与上限 Hz）写到 sidecar，供面板标注。"""
        try:
            meta = {
                "voice": base,
                "f0Bin": int(getattr(vc, "f0_bin", 256)),
                "f0Max": float(getattr(vc, "f0_max", 1100.0)),
            }
            with open(
                os.path.join(voices, base + ".binmeta.json"), "w", encoding="utf-8"
            ) as fh:
                json.dump(meta, fh, ensure_ascii=False, indent=1)
        except Exception as error:  # noqa: BLE001 - 标注失败不影响转换
            print("[rvc] 写分箱信息失败：%s" % error, file=sys.stderr)

    def load_voice(name: str) -> None:
        """换音色（含同名 .index）；同名音色不重复载入。"""
        name = (name or "").strip()
        if not name:
            raise LookupError("没有指定音色")
        path = voice_path(name)
        if not os.path.isfile(path):
            raise LookupError("音色不存在：%s" % path)
        base = os.path.splitext(os.path.basename(path))[0]
        if current["voice"] == base:
            return
        vc.get_vc(os.path.basename(path))
        index = os.path.join(voices, base + ".index")
        current["voice"] = base
        current["index"] = index if os.path.isfile(index) else ""
        print(
            "[rvc] 已载入音色 %s（index: %s，%d bin / %.0f Hz）"
            % (base, current["index"] or "无", vc.f0_bin, vc.f0_max),
            file=sys.stderr,
        )
        write_bin_meta(base)

    default_voice = (os.environ.get("RVC_DEFAULT_VOICE") or "").strip()
    if not default_voice:
        candidates = sorted(n for n in os.listdir(voices) if n.lower().endswith(".pth"))
        default_voice = os.path.splitext(candidates[0])[0] if candidates else ""
    warn = None
    if default_voice:
        try:
            load_voice(default_voice)
        except Exception as error:
            warn = "默认音色载入失败：%s" % error
            print("[rvc] %s" % warn, file=sys.stderr)
    else:
        warn = "音色目录里没有 .pth"
        print("[rvc] %s" % warn, file=sys.stderr)

    # 预热一次（RMVPE 初始化 / CUDA graph 捕获都在首次推理里，约 17 秒）。用一段低音量正弦。
    if current["voice"]:
        try:
            import numpy as np
            import soundfile as sf

            sr = 16000
            t = np.arange(sr * 2, dtype=np.float32) / sr
            # 每个 worker 用独立临时目录：两个 worker 同时启动时不要抢同一个预热文件。
            import shutil
            import tempfile

            warm_dir = tempfile.mkdtemp(prefix="rvc-warmup-")
            warm = os.path.join(warm_dir, "warmup.wav")
            sf.write(warm, (0.1 * np.sin(2 * np.pi * 220.0 * t)).astype(np.float32), sr)
            status, result = vc.vc_single(0, warm, 0, f0_method, current["index"], 0.3, 0, 1.0, 0.33)
            if not result or result[1] is None:
                warn = "预热失败（仍按就绪处理）：%s" % str(status).splitlines()[-1][:200]
                print("[rvc] %s" % warn, file=sys.stderr)
            shutil.rmtree(warm_dir, ignore_errors=True)
        except Exception as error:
            warn = "预热异常（仍按就绪处理）：%s" % error
            print("[rvc] %s\n%s" % (warn, traceback.format_exc()), file=sys.stderr)

    emit({
        "type": "ready",
        "device": getattr(config, "device", None),
        "model": current["voice"] or None,
        "warn": warn,
        "loadMs": int((time.time() - started) * 1000),
    })

    # LAME 只认这几档采样率；RVC v2 出的是 40 kHz，直接编码会在 avcodec_open2 报 EINVAL。
    MP3_RATES = (8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000)

    def write_audio(path: str, audio, sample_rate: int, output_format: str) -> None:
        import numpy as np
        import soundfile as sf

        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        if output_format in ("wav", "flac"):
            sf.write(path, audio, sample_rate)
            return
        if output_format == "mp3" and sample_rate not in MP3_RATES:
            from math import gcd

            from scipy.signal import resample_poly

            # run_vc 给的是 int16 波形，重采样前先归一化；否则 sf.write 会把 ±3 万的值削成全幅方波。
            data = np.asarray(audio)
            data = data.astype(np.float32) / 32768.0 if np.issubdtype(data.dtype, np.integer) else data.astype(np.float32)
            target = min(MP3_RATES, key=lambda rate: abs(rate - sample_rate))
            step = gcd(target, sample_rate)
            audio = resample_poly(data, target // step, sample_rate // step, axis=0)
            sample_rate = target
        with BytesIO() as wav_file:
            sf.write(wav_file, audio, sample_rate, format="wav")
            wav_file.seek(0)
            with open(path, "wb") as out:
                wav2(wav_file, out, output_format)

    uvr_model = (os.environ.get("RVC_UVR_MODEL") or "").strip()
    separation = {"model": None, "high": None, "highPath": "", "lead": None, "leadPath": "", "dereverb": None, "dereverbPath": ""}
    # 长音频切片：整段一次性喂给 HuBERT，显卡紧张时会 CUDA OOM（实测 2 分钟人声 + gpt-sovits 共存）。
    CHUNK_SECONDS = 20.0
    OVERLAP_SECONDS = 0.3

    def _f0_plan(audio, method=None):
        """按本次选中的跟踪器补 RMVPE 的漏帧，再做只升不降的八度修复，给注入用。

        `rmvpe` 分支与旧行为逐样本一致；其它跟踪器只补 RMVPE=0 的帧，RMVPE 有值的
        帧一律保留，避免 sw2 的倍频误判污染 plan。
        """
        import numpy as np

        method = method or f0_method
        model = getattr(vc.pipeline, "model_rmvpe", None)
        if model is None:
            from infer.rmvpe import RMVPE

            model = RMVPE(os.path.join(assets, "rmvpe", "rmvpe.pt"), False)
            vc.pipeline.model_rmvpe = model
        rmvpe = np.asarray(model.infer_from_audio(np.asarray(audio, dtype=np.float32), thred=0.03), dtype=np.float64)
        filled = 0
        fill_median = 0.0
        if method == "rmvpe":
            source = rmvpe
        else:
            # 与真正转换用同一套 get_f0，p_len 口径也保持一致。
            p_len = max(1, int(np.ceil(float(np.asarray(audio).size) / float(vc.pipeline.window))))
            primary = np.asarray(
                vc.pipeline.get_f0(np.asarray(audio, dtype=np.float32), p_len, 0, method)[1],
                dtype=np.float64,
            )
            n = min(rmvpe.size, primary.size)
            mask = (rmvpe[:n] <= 0) & np.isfinite(primary[:n]) & (primary[:n] > 0)
            filled = int(np.sum(mask))
            if filled:
                fill_median = float(np.median(primary[:n][mask]))
            source = _merge_f0_plan(rmvpe, primary)
        plan = _repair_f0_octave_up(audio, source)
        changed = int(np.sum((source > 0) & (plan > source * 1.5)))
        plan_voiced = plan[plan > 0]
        plan_median = float(np.median(plan_voiced)) if plan_voiced.size else 0.0
        plan_ratio = (100.0 * plan_voiced.size / plan.size) if plan.size else 0.0
        print(
            "[rvc] 八度修复（RMVPE 基准 + %s 补 %d 帧，补位中位 %.1f Hz）："
            "plan %d 帧，有效帧 %.1f%%，中位音高 %.1f Hz，升八度 %d 帧"
            % (method, filled, fill_median, plan.size, plan_ratio, plan_median, changed),
            file=sys.stderr,
        )
        return plan

    def _key_f0(path, method=None):
        """自动定调只测音高：跟随本次转换所用的 f0 跟踪器，避免两套跟踪器差一个八度。

        rmvpe 保持旧行为（用与训练标签同源的 RMVPE）；sw2 / swift / hy2 / pm 走
        `vc.pipeline.get_f0`，与真正转换时用的是同一套实现。
        """
        import numpy as np

        from infer.audio import load_audio

        method = method or f0_method
        audio = load_audio(path, 16000)
        if method == "rmvpe":
            model = getattr(vc.pipeline, "model_rmvpe", None)
            if model is None:
                from infer.rmvpe import RMVPE

                model = RMVPE(os.path.join(assets, "rmvpe", "rmvpe.pt"), False)
                vc.pipeline.model_rmvpe = model
            return np.asarray(model.infer_from_audio(audio, thred=0.03), dtype=np.float64)
        p_len = max(1, int(np.ceil(float(np.asarray(audio).size) / float(vc.pipeline.window))))
        return np.asarray(
            vc.pipeline.get_f0(np.asarray(audio, dtype=np.float32), p_len, 0, method)[1],
            dtype=np.float64,
        )

    def _plan_slice(plan, start, end):
        if plan is None:
            return None
        a = max(0, int(start) // 160)
        b = min(int(plan.size), int(end) // 160 + 1)
        return plan[a:b] if b > a else None

    def run_vc(
        path: str,
        pitch: int,
        index_rate: float,
        protect: float,
        chunked: bool = True,
        _rescue: bool = True,
        f0_curve=None,
        *,
        f0_method_override=None,
        silence_chunk=None,
        f0_octave_fix=None,
        rescue_enabled=None,
        forced_span=None,
    ):
        """整段或分段跑 RVC，返回 (sampleRate, int16 波形, 高音补救统计, 强制保留帧数)。

        分段时按**绝对时间轴**摆放每一片：每片输出先裁/补到它应有的长度，再叠进总缓冲，
        接缝处用互补权重交叉淡入淡出。这样每片的长度误差不会累积，不会出现「唱到后面人声比伴奏慢」。
        每片还按它相对全局的峰值补回音量（RVC 会把每片输出峰值归一化到 0.99，不补会忽大忽小）。

        `f0_curve` 是可选的 10 ms 帧外部 f0（Hz，0 = 清音），编辑优先：曲线有值的帧
        一律采用曲线值，新检测只补曲线没覆盖的帧。`f0Method=none` 时完全不跑检测器，
        必须带曲线。第四项是编辑有值但新检测判为清音、仍被强制保留的帧数。
        """
        import numpy as np
        import soundfile as sf

        audio = load_audio(path, 16000)
        method = f0_method_override or f0_method
        use_silence_chunk = SILENCE_CHUNK if silence_chunk is None else bool(silence_chunk)
        use_octave_fix = F0_OCTAVE_FIX if f0_octave_fix is None else bool(f0_octave_fix)
        if f0_curve is not None:
            f0_curve = np.asarray(f0_curve, dtype=np.float64).reshape(-1)
        user_curve = f0_curve is not None
        if method == "none" and not user_curve:
            raise ValueError("f0Method=none 需要沿用现有曲线（f0Curve）")
        # 冲突帧按全局 10 ms 网格去重累计：分片重叠区不会重复计数。
        total_frames = max(1, int(np.ceil(float(np.asarray(audio).size) / 160.0)))
        forced_mask = np.zeros(total_frames, dtype=bool)

        def _reset_forced():
            vc.pipeline._last_f0_forced_plan_mask = None

        def _collect_forced(offset_frames):
            if not user_curve:
                return
            mask = getattr(vc.pipeline, "_last_f0_forced_plan_mask", None)
            if mask is None:
                return
            arr = np.asarray(mask, dtype=bool).reshape(-1)
            if not arr.size:
                return
            start = max(0, int(offset_frames))
            end = min(total_frames, start + arr.size)
            if end > start:
                forced_mask[start:end] |= arr[: end - start]

        def _forced_total():
            # 选段重跑只统计选区本身；上下文窗口里的冲突只影响听感，不写回 conv。
            if forced_span is None:
                return int(forced_mask.sum())
            a = max(0, int(forced_span[0]))
            b = min(total_frames, int(forced_span[1]))
            return int(forced_mask[a:b].sum()) if b > a else 0
        plan = None
        # 内部通路：调用方显式传了曲线（调音面板保存的编辑曲线）就直接用；
        # 没传时才看八度修复。
        if f0_curve is not None:
            plan = f0_curve
        elif use_octave_fix:
            try:
                plan = _f0_plan(audio, method)
            except Exception:
                print("[rvc] 八度修复跳过：%s" % traceback.format_exc()[-800:], file=sys.stderr)
                plan = None

        chunk = int(CHUNK_SECONDS * 16000)
        if not chunked or len(audio) <= chunk:
            # vc_single 返回 (状态文本, (采样率, 波形))。直接透传会让调用方把状态文本
            # 当成采样率（`int("【单次推理】…")` → ValueError），短于 20 秒必现；
            # 变声（convert）与翻唱（cover）都走这里，改的时候两条路径一起看。
            _reset_forced()
            status, result = vc.vc_single(
                0, path, pitch, method, current["index"], index_rate, 0, 1.0, protect, f0_curve=plan
            )
            _collect_forced(0)
            if not result or result[0] is None or result[1] is None:
                return status, None, _rescue_stats(enabled=rescue_enabled), 0
            # none 模式连高音补救也跳过：它内部会用 parselmouth 重新测音高，
            # 与「完全不跑检测器、原样使用曲线」的承诺冲突。
            if _rescue and method != "none":
                result, rescue_stats = _maybe_rescue(
                    path, result, pitch, index_rate, protect, chunked, plan,
                    rescue_enabled=rescue_enabled, f0_method_override=method,
                    silence_chunk=use_silence_chunk, f0_octave_fix=use_octave_fix,
                )
                return result[0], result[1], rescue_stats, _forced_total()
            return result[0], result[1], _rescue_stats(enabled=rescue_enabled), _forced_total()

        overlap = int(OVERLAP_SECONDS * 16000)
        global_peak = float(np.abs(audio).max()) or 1.0
        pieces = []
        if use_silence_chunk:
            try:
                starts = [0] + _silence_chunk_cuts(audio)
            except Exception:
                print("[rvc] 静音点分片跳过：%s" % traceback.format_exc()[-800:], file=sys.stderr)
                starts = list(range(0, len(audio), chunk))
        else:
            starts = list(range(0, len(audio), chunk))
        total_chunks = len(starts)
        tmp = path + ".part.wav"
        try:
            for index, start in enumerate(starts):
                # 还没到最后一片时多带一段尾巴，供拼接时交叉淡入淡出。
                tail = overlap if index + 1 < total_chunks else 0
                end = min(len(audio), starts[index + 1] + tail) if index + 1 < total_chunks else len(audio)
                segment = audio[start:end]
                sf.write(tmp, segment, 16000, subtype="FLOAT")
                print("[rvc] 切片 %d/%d：%.1f 秒" % (index + 1, total_chunks, len(segment) / 16000.0), file=sys.stderr)
                _reset_forced()
                status, result = vc.vc_single(
                    0,
                    tmp,
                    pitch,
                    method,
                    current["index"],
                    index_rate,
                    0,
                    1.0,
                    protect,
                    f0_curve=_plan_slice(plan, start, end),
                )
                _collect_forced(start // 160)
                if not result or result[0] is None or result[1] is None:
                    return status, None, _rescue_stats(enabled=rescue_enabled), 0
                sample_rate = int(result[0])
                piece = np.asarray(result[1]).astype(np.float32) / 32768.0
                peak = float(np.abs(segment).max()) or 1.0
                piece *= min(1.0, peak / global_peak)
                pieces.append((start, end, piece, sample_rate))
                try:
                    import torch

                    if str(getattr(config, "device", "")) != "cpu":
                        torch.cuda.empty_cache()
                except Exception:
                    pass
        finally:
            try:
                os.remove(tmp)
            except OSError:
                pass
        if not pieces:
            return "没有可转换的音频", None, _rescue_stats(enabled=rescue_enabled), 0

        # 绝对时间轴拼装：总长 = 输入时长 × 输出采样率，避免逐片拼接把误差累加成延迟。
        sample_rate = pieces[0][3]
        total_out = int(round(len(audio) / 16000.0 * sample_rate))
        mixed = np.zeros(total_out, dtype=np.float32)
        weight = np.zeros(total_out, dtype=np.float32)
        ov = max(1, int(OVERLAP_SECONDS * sample_rate))
        for start, end, piece, _sr in pieces:
            at = int(round(start / 16000.0 * sample_rate))
            expected = int(round((end - start) / 16000.0 * sample_rate))
            if len(piece) >= expected:
                piece = piece[:expected]
            else:
                piece = np.pad(piece, (0, expected - len(piece)))
            ramp = np.ones(expected, dtype=np.float32)
            if start > 0:
                k = min(ov, expected)
                ramp[:k] = np.linspace(0.0, 1.0, k, dtype=np.float32)
            if end < len(audio):
                k = min(ov, expected)
                ramp[-k:] = np.linspace(1.0, 0.0, k, dtype=np.float32)
            stop = min(total_out, at + expected)
            span = stop - at
            if span <= 0:
                continue
            mixed[at:stop] += piece[:span] * ramp[:span]
            weight[at:stop] += ramp[:span]
        mixed /= np.maximum(weight, 1e-3)
        output = (sample_rate, (np.clip(mixed, -1.0, 1.0) * 32767).astype(np.int16))
        rescue_stats = _rescue_stats(enabled=rescue_enabled)
        if _rescue and method != "none":
            output, rescue_stats = _maybe_rescue(
                path, output, pitch, index_rate, protect, chunked, plan,
                rescue_enabled=rescue_enabled, f0_method_override=method,
                silence_chunk=use_silence_chunk, f0_octave_fix=use_octave_fix,
            )
        return output[0], output[1], rescue_stats, _forced_total()

    def _maybe_rescue(path, result, pitch, index_rate, protect, chunked, f0_curve=None,
                      *, rescue_enabled=None, f0_method_override=None,
                      silence_chunk=None, f0_octave_fix=None):
        """高音段整段唱错（掉八度/跑到别的音）时，降几半音重唱再保共振峰升回去。

        只在「高音帧里错音比例超过阈值」时触发，重唱后必须确实变好才采用；
        否则原样返回，任何异常都吞掉——这是补救，不该把整次转换搞失败。
        返回 `(result, stats)`，stats 记录是否触发/采用、修复前后错音率与移调步数。
        若这次调用本身就是在重唱（`_rescue=False`），stats 的 `enabled` 仍按本次请求的开关填。
        """
        stats = _rescue_stats(enabled=rescue_enabled)
        if not (HIGH_RESCUE if rescue_enabled is None else bool(rescue_enabled)):
            return result, stats
        try:
            import numpy as np

            sample_rate = int(result[0])
            raw = np.asarray(result[1])
            scale = 32768.0 if raw.dtype.kind in "iu" else 1.0
            original = raw.astype(np.float32) / scale
            if original.ndim > 1:
                original = original.mean(axis=1)
            if original.size < sample_rate:
                return result, stats
            # 干声按 44.1 kHz 解码再测 F0：16 kHz 下 parselmouth 在 1 kHz 以上会掉八度、
            # 清浊判断也偏，测出来的错音比例不可信；44.1 kHz 与输出同一个 10 ms 网格。
            src_mono = load_audio(path, 44100)
            src_rate = 44100
            _src_curve = _pitch_curve(src_mono, src_rate)
            _out_curve = _pitch_curve(original, sample_rate)
            bad, total = _high_error_ratio(_src_curve, _out_curve, pitch)
            stats.update(badBefore=round(float(bad), 4), totalFrames=int(total))
            if total < 40:
                return result, stats
            print("[rvc] 高音检查：%d 个高音帧，错音 %.1f%%" % (total, bad * 100.0), file=sys.stderr)
            if bad < RESCUE_MIN_BAD:
                return result, stats
            stats["triggered"] = True
            lower = pitch - RESCUE_STEPS
            if lower < -24:
                stats["note"] = "补唱目标低于 -24 半音，跳过"
                return result, stats
            alt_rate, alt_wave, _, _ = run_vc(
                path, lower, index_rate, protect, chunked, _rescue=False, f0_curve=f0_curve,
                f0_method_override=f0_method_override, silence_chunk=silence_chunk,
                f0_octave_fix=f0_octave_fix, rescue_enabled=rescue_enabled,
            )
            if alt_rate is None or alt_wave is None:
                print(
                    "[rvc] 高音补救：降 %d 半音重唱失败，保留原输出（%s）"
                    % (RESCUE_STEPS, _last_line(alt_rate if alt_rate else "无结果")),
                    file=sys.stderr,
                )
                stats["note"] = "降调重唱失败"
                return result, stats
            alt_raw = np.asarray(alt_wave)
            alt_scale = 32768.0 if alt_raw.dtype.kind in "iu" else 1.0
            lower_wave = alt_raw.astype(np.float32) / alt_scale
            if lower_wave.ndim > 1:
                lower_wave = lower_wave.mean(axis=1)
            shifted = _shift_pitch_formant(lower_wave, int(alt_rate), RESCUE_STEPS)
            if shifted is None:
                stats["note"] = "保共振峰升调失败"
                return result, stats
            up, up_rate = shifted
            if up.ndim > 1:
                up = up.mean(axis=1)
            up = _align_latency(up, lower_wave, up_rate)
            fixed = up[: original.size] if up.size >= original.size else np.pad(up, (0, original.size - up.size))
            bad_after, total_after = _high_error_ratio(
                _pitch_curve(src_mono, src_rate), _pitch_curve(fixed, up_rate), pitch
            )
            stats.update(badAfter=round(float(bad_after), 4), totalFrames=int(total_after))
            if total_after >= 40 and bad_after < bad - 0.05:
                stats["applied"] = True
                print(
                    "[rvc] 高音补救生效：错音 %.1f%% → %.1f%%（降 %d 半音重唱后升回）"
                    % (bad * 100.0, bad_after * 100.0, RESCUE_STEPS),
                    file=sys.stderr,
                )
                return (up_rate, (np.clip(fixed, -1.0, 1.0) * 32767).astype(np.int16)), stats
            print(
                "[rvc] 高音补救无效：错音 %.1f%% → %.1f%%，保留原输出"
                % (bad * 100.0, bad_after * 100.0),
                file=sys.stderr,
            )
            stats["note"] = "修复后没有明显变好，保留原输出"
        except Exception as error:
            if _env_switch("RVC_RESCUE_DEBUG", "0"):
                print("[rvc] 高音补救异常：%s" % traceback.format_exc(), file=sys.stderr)
            else:
                print("[rvc] 高音补救跳过：%s" % error, file=sys.stderr)
            stats["note"] = str(error)[:200]
        return result, stats


    def encode(req: dict) -> None:
        """把已有的 WAV 成品转成 MP3（面板「以 MP3 保存」用）。"""
        req_id = req.get("id")
        src = req.get("input") or ""
        dst = req.get("output") or ""
        fmt = (req.get("format") or "mp3").lower()
        if fmt != "mp3":
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "只支持转成 MP3"})
            return
        if not src or not os.path.isfile(src):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到音频：%s" % src})
            return
        if not dst:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "缺少输出路径"})
            return
        began = time.time()
        try:
            os.makedirs(os.path.dirname(os.path.abspath(dst)), exist_ok=True)
            if src.lower().endswith((".wav", ".wave")):
                with open(src, "rb") as source, open(dst, "wb") as sink:
                    wav2(source, sink, fmt)
            else:
                import soundfile as sf

                data, sr = sf.read(src, always_2d=True, dtype="float32")
                write_audio(dst, data, sr, fmt)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result", "id": req_id, "ok": True,
            "ms": int((time.time() - began) * 1000), "bytes": os.path.getsize(dst),
        })

    def get_separator():
        """按需载入分离模型（63 MB，ONNX）；没装就把原因抛给面板。"""
        if separation["model"] is not None:
            return separation["model"]
        if not uvr_model or not os.path.isfile(uvr_model):
            raise LookupError("人声分离模型未安装：%s（在服务页点「一键安装」补上，约 64 MB）" % (uvr_model or "(未配置路径)"))
        # 派生 venv 的 site-packages 排在共享运行时后面，不提到最前就会用到底座那份 CPU 版 onnxruntime。
        try:
            import sysconfig

            purelib = sysconfig.get_paths().get("purelib")
            if purelib and os.path.isdir(purelib):
                # 必须在最前，否则共享运行时的 CPU 版 onnxruntime 会先被找到。
                sys.path[:] = [
                    p for p in sys.path
                    if os.path.abspath(p) != os.path.abspath(purelib)
                ]
                sys.path.insert(0, purelib)
        except Exception:
            pass
        from mdx import MdxSeparator

        separation["model"] = MdxSeparator(uvr_model)
        print("[rvc] 人声分离模型已载入 %s（%s）" % (uvr_model, getattr(separation["model"], "provider", "CPU")), file=sys.stderr)
        return separation["model"]

    def get_high_separator(model_path):
        """高质量档：Mel-Band RoFormer（CUDAGPU）；失败由调用方回退默认档。"""
        if not model_path or not os.path.isfile(model_path):
            raise RuntimeError("高质量分离权重未下载：%s" % (model_path or "(未配置路径)"))
        from melband import MelBandSeparator

        return _cached_separator(
            separation, "high", model_path,
            lambda: MelBandSeparator(model_path),
            lambda sep: print("[rvc] 高质量分离模型已载入 %s（%s）" % (model_path, sep.provider), file=sys.stderr),
        )

    def get_lead_separator(model_path):
        """拆主唱：BS-RoFormer karaoke（只用 GPU）；失败由调用方回退整轨人声。"""
        if not model_path or not os.path.isfile(model_path):
            raise RuntimeError("拆主唱权重未下载：%s" % (model_path or "(未配置路径)"))
        from melband import KaraokeSeparator

        return _cached_separator(
            separation, "lead", model_path,
            lambda: KaraokeSeparator(model_path),
            lambda sep: print("[rvc] 拆主唱模型已载入 %s（%s）" % (model_path, sep.provider), file=sys.stderr),
        )

    def get_dereverb_separator(model_path):
        """去混响：BS-RoFormer dereverb（只用 GPU）；失败由调用方回退原始人声。"""
        if not model_path or not os.path.isfile(model_path):
            raise RuntimeError("去混响权重未下载：%s" % (model_path or "(未配置路径)"))
        from melband import DereverbSeparator

        return _cached_separator(
            separation, "dereverb", model_path,
            lambda: DereverbSeparator(model_path),
            lambda sep: print("[rvc] 去混响模型已载入 %s（%s）" % (model_path, sep.provider), file=sys.stderr),
        )

    def load_song(path: str):
        """整首歌解码成 44.1 kHz 立体声 float32（分离模型固定用这个采样率）。

        不用 `librosa.load`：这个运行时里它会在打开文件后卡住（实测无输出、单核空转），
        改用 RVC 自己的 ffmpeg 解码（`_decode_audio_ffmpeg` 保留原采样率与声道），
        再用 scipy 重采样——两条路径都不依赖 numba。
        """
        import numpy as np

        from infer.audio import _decode_audio_ffmpeg, _load_audio_ffmpeg
        from math import gcd

        from scipy.signal import resample_poly

        try:
            mix, sr = _decode_audio_ffmpeg(path)
        except Exception:
            # ffmpeg 判不出声道之类：退回单声道 44.1 kHz，至少能跑。
            mix, sr = _load_audio_ffmpeg(path, 44100, force_mono=True).reshape(1, -1), 44100
        if int(sr) != 44100:
            g = gcd(int(sr), 44100)
            mix = resample_poly(mix, 44100 // g, int(sr) // g, axis=1).astype(np.float32)
        if mix.shape[0] == 1:
            mix = np.repeat(mix, 2, axis=0)
        elif mix.shape[0] > 2:
            mix = mix[:2]
        return np.ascontiguousarray(mix, dtype=np.float32)

    def resample_to_44100(audio, sample_rate: int):
        """把 RVC 输出的 40 kHz（或别的）音频重采样到 44.1 kHz。"""
        import numpy as np

        from math import gcd

        from scipy.signal import resample_poly

        if int(sample_rate) == 44100:
            return audio.astype(np.float32, copy=False)
        g = gcd(int(sample_rate), 44100)
        return resample_poly(audio, 44100 // g, int(sample_rate) // g, axis=-1).astype(np.float32)

    # 静音门：RVC 会把分离残留、气口、尾音放大成嘶声，所以按「同一份干声」的 RMS 包络生成
    # 掩码，把本来就没人的段压成数字静音。阈值取 max(-55 dBFS, 有声段 99 分位 - 45 dB)，
    # 掩码扩边 80 ms（不切断起音）、40 ms 平滑（不出咔哒）。默认开；要原样输出设
    # RVC_SILENCE_GATE=0。
    GATE_ENABLED = (os.environ.get("RVC_SILENCE_GATE") or "1").strip().lower() not in ("0", "off", "false", "no")

    def gate_mask(src, src_sr, out_len, out_sr, floor_db=-55.0, rel_db=45.0,
                  hop_ms=10.0, expand_ms=80.0, fade_ms=40.0):
        """按干声 RMS 包络生成 0..1 掩码：有声≈1，静音/残留≈0，长度对齐到输出采样率。"""
        import numpy as np

        hop = max(1, int(round(src_sr * hop_ms / 1000.0)))
        src = np.asarray(src, dtype=np.float32).reshape(-1)
        n_frames = max(1, int(np.ceil(src.size / float(hop))))
        padded = np.zeros(n_frames * hop, dtype=np.float32)
        padded[: src.size] = np.abs(src[: n_frames * hop])
        rms = np.sqrt(np.mean(padded.reshape(n_frames, hop) ** 2, axis=1) + 1e-12)
        db = 20.0 * np.log10(rms + 1e-9)
        loud = db[db > -70.0]
        ref = float(np.percentile(loud, 99)) if loud.size else -20.0
        threshold = max(float(floor_db), ref - float(rel_db))
        mask = (db > threshold).astype(np.float32)
        grow = int(round(expand_ms / hop_ms))
        if grow > 0:
            grown = mask.copy()
            for i in range(1, grow + 1):
                grown[i:] = np.maximum(grown[i:], mask[:-i])
                grown[:-i] = np.maximum(grown[:-i], mask[i:])
            mask = grown
        fade = int(round(fade_ms / hop_ms))
        if fade > 1:
            window = np.hanning(fade + 2)[1:-1].astype(np.float32)
            mask = np.convolve(mask, window / window.sum(), mode="same")
        centre = (np.arange(n_frames, dtype=np.float64) + 0.5) * hop / float(src_sr)
        ticks = np.arange(max(1, int(out_len)), dtype=np.float64) / float(out_sr)
        return np.interp(ticks, centre, mask).astype(np.float32)

    def gate_vocal(conv, src, src_sr, conv_sr, enabled=None):
        """静音门后处理：conv 是 RVC 输出（int16 或 float），src 是同一段干声。"""
        import numpy as np

        if not (GATE_ENABLED if enabled is None else bool(enabled)):
            return conv
        try:
            data = np.asarray(conv)
            integer = np.issubdtype(data.dtype, np.integer)
            scale = 32768.0 if integer else 1.0
            data = data.astype(np.float32) / scale
            mask = gate_mask(src, src_sr, data.size, conv_sr)
            gated = data * mask
            if integer:
                return (np.clip(gated, -1.0, 1.0) * 32767.0).astype(np.int16)
            return gated
        except Exception as error:
            print("[rvc] 静音门跳过：%s" % error, file=sys.stderr)
            return conv

    def _empty_guard_stats():
        """保护没运行 / 算不出来时的统计：全 0，面板与排障时能明确区分。"""
        return {"meanWeight": 0.0, "frames": 0, "framesGeHalf": 0, "frameRatioGeHalf": 0.0, "replacedSec": 0.0}

    def _guard_stats(weights, sample_rate):
        """把逐采样权重汇总成可读统计：平均权重、≥0.5 的帧占比、替换秒数（权重积分）。"""
        import numpy as np

        if weights is None:
            return _empty_guard_stats()
        w = np.asarray(weights, dtype=np.float32).reshape(-1)
        if w.size == 0 or sample_rate <= 0:
            return _empty_guard_stats()
        hop = max(1, int(round(float(sample_rate) * 0.01)))
        n_frames = max(1, int(np.ceil(w.size / float(hop))))
        padded = np.zeros(n_frames * hop, dtype=np.float32)
        padded[: w.size] = w[: n_frames * hop]
        frame_mean = padded.reshape(n_frames, hop).mean(axis=1)
        ge_half = int(np.sum(frame_mean >= 0.5))
        return {
            "meanWeight": round(float(w.mean()), 4),
            "frames": int(n_frames),
            "framesGeHalf": ge_half,
            "frameRatioGeHalf": round(ge_half / float(n_frames), 4),
            "replacedSec": round(float(w.sum()) / float(sample_rate), 3),
        }

    # 气声保护：模型遇到气声/轻声（干声几乎没有谐波结构）时会自己「编」一段低频嗡鸣，音量还比
    # 干声高 15–25 dB，听感像被压低喉咙唱出来。这里按「干声谐噪比低 + 输出明显比干声更响」反推
    # 这些帧，把干声原样混回去（20 ms 交叉淡化）。正常演唱段几乎不动（实测整曲 4.5% 帧）。
    # 默认开；要原样输出设 RVC_BREATH_GUARD=0。阈值可用 RVC_BREATH_HNR / RVC_BREATH_OVER_DB 调。
    BREATH_ENABLED = (os.environ.get("RVC_BREATH_GUARD") or "1").strip().lower() not in ("0", "off", "false", "no")
    BREATH_HNR_MAX = float(os.environ.get("RVC_BREATH_HNR") or 6.0)
    BREATH_OVER_DB = float(os.environ.get("RVC_BREATH_OVER_DB") or 6.0)

    def breath_weights(src, src_sr, conv, conv_sr, hop_ms=10.0, hnr_max=None, over_db=None,
                       floor_db=-50.0, min_run_ms=50.0, fade_ms=20.0):
        """返回「该用干声」的权重曲线（0..1，采样点对齐到 conv）；算不出来返回 None。"""
        import numpy as np

        try:
            import parselmouth
        except Exception:
            return None
        hnr_max = BREATH_HNR_MAX if hnr_max is None else float(hnr_max)
        over_db = BREATH_OVER_DB if over_db is None else float(over_db)
        src = np.asarray(src, dtype=np.float32).reshape(-1)
        conv = np.asarray(conv, dtype=np.float32).reshape(-1)
        if src.size < int(src_sr * 0.05) or conv.size < 2:
            return None
        # 干声逐帧 RMS
        hop = max(1, int(round(src_sr * hop_ms / 1000.0)))
        n_frames = max(1, int(np.ceil(src.size / float(hop))))
        padded = np.zeros(n_frames * hop, dtype=np.float32)
        padded[: src.size] = src[: n_frames * hop]
        src_rms = np.sqrt(np.mean(padded.reshape(n_frames, hop) ** 2, axis=1) + 1e-12)
        src_db = 20.0 * np.log10(src_rms + 1e-9)
        # 输出逐帧 RMS（按时间对齐到干声帧）
        ratio = float(conv_sr) / float(src_sr)
        conv_hop = max(1, int(round(hop * ratio)))
        n_conv = max(1, int(np.ceil(conv.size / float(conv_hop))))
        cp = np.zeros(n_conv * conv_hop, dtype=np.float32)
        cp[: conv.size] = conv[: n_conv * conv_hop]
        conv_rms = np.sqrt(np.mean(cp.reshape(n_conv, conv_hop) ** 2, axis=1) + 1e-12)
        conv_db_full = 20.0 * np.log10(conv_rms + 1e-9)
        src_ticks = (np.arange(n_frames, dtype=np.float64) + 0.5) * hop / float(src_sr)
        conv_ticks = (np.arange(n_conv, dtype=np.float64) + 0.5) * conv_hop / float(conv_sr)
        conv_db = np.interp(src_ticks, conv_ticks, conv_db_full)
        # 干声谐噪比（parselmouth，10 ms 帧；无声/无周期帧会给 -200 之类的低值）
        try:
            sound = parselmouth.Sound(np.asarray(src, dtype=np.float64), sampling_frequency=int(src_sr))
            harms = sound.to_harmonicity_cc(time_step=hop_ms / 1000.0, minimum_pitch=70.0, silence_threshold=0.03)
            hnr = np.asarray(harms.values[0], dtype=np.float64)
        except Exception:
            return None
        hnr = np.pad(hnr, (0, max(0, n_frames - hnr.size)), mode="edge")[:n_frames]
        mask = (hnr < hnr_max) & (src_db > float(floor_db)) & ((conv_db - src_db) > over_db)
        # 只保留 >= min_run_ms 的连续段（避免把单个清辅音全换掉），两端各外扩 2 帧
        keep = np.zeros(n_frames, dtype=bool)
        min_run = max(1, int(round(min_run_ms / hop_ms)))
        edges = np.flatnonzero(np.diff(np.r_[0, mask.astype(np.int8), 0]))
        for start, end in zip(edges[::2], edges[1::2]):
            if end - start >= min_run:
                keep[max(0, start - 2): min(n_frames, end + 2)] = True
        fade = max(1, int(round(fade_ms / hop_ms)))
        window = np.hanning(fade + 2)[1:-1] if fade > 2 else np.array([1.0])
        weights = np.convolve(keep.astype(np.float64), window / window.sum(), mode="same") if window.sum() > 0 else keep.astype(np.float64)
        out_ticks = np.arange(conv.size, dtype=np.float64) / float(conv_sr)
        return np.interp(out_ticks, src_ticks, weights).astype(np.float32)

    # 高音幻觉保护：干声里根本没有高音内容时，模型偶尔会凭空「唱」出一个高八度的音
    # （1300–1600 Hz、谐噪比只有 2–4 dB 的噪声帧），听感像突然尖叫或整句移调。这里把干声与
    # 输出的 f0 都测出来，凡是输出比「干声 × 变调比」高出 ratio（默认 1.35 倍 ≈ 5.2 个半音）、
    # 并且本身高于 floor（默认 800 Hz）的帧，就把该帧换回干声（与气声保护同一套混合机制）。
    # 默认开；要原样输出设 RVC_HIGH_GUARD=0。阈值可用 RVC_HIGH_RATIO / RVC_HIGH_FLOOR 调。
    HIGH_ENABLED = (os.environ.get("RVC_HIGH_GUARD") or "1").strip().lower() not in ("0", "off", "false", "no")
    HIGH_RATIO = float(os.environ.get("RVC_HIGH_RATIO") or 1.35)
    HIGH_FLOOR_HZ = float(os.environ.get("RVC_HIGH_FLOOR") or 800.0)
    HIGH_HNR_MAX = float(os.environ.get("RVC_HIGH_HNR") or 10.0)

    def _f0_curve(sig, sr, hop_ms=10.0, floor=60.0, ceiling=2400.0, voicing=0.5):
        """parselmouth AC 逐帧 f0；无声帧为 0。算不出来返回 None。"""
        import numpy as np

        try:
            import parselmouth
        except Exception:
            return None
        sig = np.asarray(sig, dtype=np.float32).reshape(-1)
        if sig.size < int(sr * 0.05):
            return None
        try:
            sound = parselmouth.Sound(sig.astype(np.float64), sampling_frequency=int(sr))
            pitch = sound.to_pitch_ac(
                time_step=hop_ms / 1000.0,
                pitch_floor=float(floor),
                pitch_ceiling=float(ceiling),
                voicing_threshold=float(voicing),
            )
        except Exception:
            return None
        return np.asarray(pitch.selected_array["frequency"], dtype=np.float64)

    def high_weights(src, src_sr, conv, conv_sr, pitch=0, hop_ms=10.0, ratio=None,
                     floor_hz=None, floor_db=-45.0, min_run_ms=30.0, fade_ms=10.0, hnr_max=None):
        """返回「输出音高明显高于干声、该换回干声」的权重曲线（0..1，对齐到 conv）；算不出来返回 None。"""
        import numpy as np

        ratio = HIGH_RATIO if ratio is None else float(ratio)
        floor_hz = HIGH_FLOOR_HZ if floor_hz is None else float(floor_hz)
        src = np.asarray(src, dtype=np.float32).reshape(-1)
        conv = np.asarray(conv, dtype=np.float32).reshape(-1)
        if src.size < int(src_sr * 0.05) or conv.size < 2:
            return None
        f_dry = _f0_curve(src, src_sr, hop_ms=hop_ms)
        f_out = _f0_curve(conv, conv_sr, hop_ms=hop_ms)
        if f_dry is None or f_out is None or f_dry.size == 0 or f_out.size == 0:
            return None
        # 干声逐帧电平（换回去的帧必须是有内容的，纯静音交给静音门）
        hop = max(1, int(round(src_sr * hop_ms / 1000.0)))
        n_frames = max(1, int(np.ceil(src.size / float(hop))))
        padded = np.zeros(n_frames * hop, dtype=np.float32)
        padded[: src.size] = src[: n_frames * hop]
        src_rms = np.sqrt(np.mean(padded.reshape(n_frames, hop) ** 2, axis=1) + 1e-12)
        src_db = 20.0 * np.log10(src_rms + 1e-9)
        src_ticks = (np.arange(n_frames, dtype=np.float64) + 0.5) * hop / float(src_sr)
        out_ticks = (np.arange(f_out.size, dtype=np.float64) + 0.5) * hop / float(conv_sr)
        f_dry_on_src = np.pad(f_dry, (0, max(0, n_frames - f_dry.size)), mode="edge")[:n_frames]
        f_out_on_src = np.interp(src_ticks, out_ticks, f_out)
        expect = pow(2.0, float(pitch) / 12.0)
        with np.errstate(divide="ignore", invalid="ignore"):
            jump = (f_out_on_src > 0.0) & (f_dry_on_src > 0.0)
            over = np.where(jump, (f_out_on_src / np.maximum(f_dry_on_src * expect, 1e-6)), 0.0)
        # 两种都算「凭空多出来的高音」：干声有音高但输出远超它，或干声根本没音高（气声/清辅音）而输出在唱高音。
        mask = (f_out_on_src > floor_hz) & (src_db > float(floor_db)) & (
            (jump & (over > ratio)) | (~jump))
        # 只保留 >= min_run_ms 的连续段，两端各外扩 2 帧，再做 10 ms 淡化；段太长（>0.4 s）不当幻觉，
        # 那通常是真高音，留着不动。另外只认可「输出本身也是噪声」的段（默认 HNR < 10 dB）——
        # 干净的高音即使比干声高也不该被换掉。
        hnr_max = HIGH_HNR_MAX if hnr_max is None else float(hnr_max)
        keep = np.zeros(n_frames, dtype=bool)
        min_run = max(1, int(round(min_run_ms / hop_ms)))
        max_run = max(min_run, int(round(0.4 / hop_ms)))
        edges = np.flatnonzero(np.diff(np.r_[0, mask.astype(np.int8), 0]))
        try:
            import parselmouth
        except Exception:
            parselmouth = None
        for start, end in zip(edges[::2], edges[1::2]):
            if end - start < min_run or end - start > max_run:
                continue
            if parselmouth is not None:
                t0 = max(0, start - 3)
                t1 = min(n_frames, end + 3)
                sr_ratio = float(conv_sr) / float(src_sr)
                a = int(t0 * hop * sr_ratio)
                b = min(conv.size, int(t1 * hop * sr_ratio))
                if b - a < int(conv_sr * 0.02):
                    continue
                try:
                    snip = parselmouth.Sound(conv[a:b].astype(np.float64), sampling_frequency=int(conv_sr))
                    hv = np.asarray(snip.to_harmonicity_cc(time_step=hop_ms / 1000.0, minimum_pitch=70.0,
                                                         silence_threshold=0.03).values[0], dtype=np.float64)
                    hv = hv[np.isfinite(hv)]
                    if hv.size and float(np.median(hv)) >= hnr_max:
                        continue
                except Exception:
                    pass
            keep[max(0, start - 2): min(n_frames, end + 2)] = True
        fade = max(1, int(round(fade_ms / hop_ms)))
        window = np.hanning(fade + 2)[1:-1] if fade > 2 else np.array([1.0])
        weights = np.convolve(keep.astype(np.float64), window / window.sum(), mode="same") if window.sum() > 0 else keep.astype(np.float64)
        ticks = np.arange(conv.size, dtype=np.float64) / float(conv_sr)
        return np.interp(ticks, src_ticks, weights).astype(np.float32)

    def output_guard(conv, src, src_sr, conv_sr, pitch=0, high_enabled=None, breath_enabled=None):
        """输出保护：高音幻觉 + 气声共用一套混合机制，先算两个 mask 再取并集。

        与旧版「先 high_guard 再 breath_guard」逐样本等价的要点：气声 mask 必须在
        「高音幻觉已换回干声」的中间信号上测量——旧顺序正是靠这个副作用让被高音保护
        换掉的帧不再满足气声条件。这里把这一步显式化，两个 mask 都算完后再统一混合。
        返回 `(conv, high_stats, breath_stats)`。
        """
        import numpy as np

        high_on = HIGH_ENABLED if high_enabled is None else bool(high_enabled)
        breath_on = BREATH_ENABLED if breath_enabled is None else bool(breath_enabled)
        high_stats = _empty_guard_stats()
        breath_stats = _empty_guard_stats()
        if not high_on and not breath_on:
            return conv, high_stats, breath_stats
        try:
            data = np.asarray(conv)
            integer = np.issubdtype(data.dtype, np.integer)
            scale = 32768.0 if integer else 1.0
            data = data.astype(np.float32) / scale
            from math import gcd
            from scipy.signal import resample_poly

            dry = np.asarray(src, dtype=np.float32).reshape(-1)
            if int(src_sr) != int(conv_sr):
                g = gcd(int(src_sr), int(conv_sr))
                dry = resample_poly(dry, int(conv_sr) // g, int(src_sr) // g).astype(np.float32)
            # mask 1：高音幻觉，在原始输出上判断。
            high_w = high_weights(src, src_sr, data, conv_sr, pitch=pitch) if high_on else None
            if high_w is not None:
                high_stats = _guard_stats(high_w, conv_sr)
            # 中间信号：只把高音幻觉 mask 混回干声，供气声 mask 判断用。
            # 整数输出沿用旧版的两段量化（high_guard 返回 int16 后再进 breath_guard），
            # 这样两个 mask 的计算与最终样本都与合并前逐位一致。
            high_mixed, intermediate = first_guard_pass(data, dry, high_w, integer)
            # mask 2：气声，在中间信号上判断（显式复刻旧顺序的副作用）。
            breath_w = breath_weights(src, src_sr, intermediate, conv_sr) if breath_on else None
            if breath_w is not None:
                breath_stats = _guard_stats(breath_w, conv_sr)
            # 两个 mask 都算完后再混合：并集权重见 union_guard_weights；混合仍按旧版
            # 的先后两段执行，保证浮点舍入与量化结果逐样本不变。
            if high_w is None and breath_w is None:
                return conv, high_stats, breath_stats
            if breath_w is None:
                return high_mixed, high_stats, breath_stats
            mixed = second_guard_pass(intermediate, dry, breath_w, integer)
            return mixed, high_stats, breath_stats
        except Exception as error:
            print("[rvc] 输出保护跳过：%s" % error, file=sys.stderr)
            return conv, _empty_guard_stats(), _empty_guard_stats()

    def convert(req: dict) -> None:


        req_id = req.get("id")
        target = (req.get("voice") or "").strip() or default_voice
        fmt = (req.get("format") or "wav").lower()
        if fmt not in ("wav", "mp3"):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "未知的输出格式：%s" % fmt})
            return
        try:
            load_voice(target)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        source = req.get("input") or ""
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到输入音频：%s" % source})
            return
        try:
            src_mono = load_audio(source, 16000)  # 先单独解码一次，解码失败按 400 报，不算推理失败
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": _decode_error_message(error)})
            return
        began = time.time()
        silence_gate_on = _req_switch(req, "silenceGate", "RVC_SILENCE_GATE", "1")
        breath_guard_on = _req_switch(req, "breathGuard", "RVC_BREATH_GUARD", "1")
        high_guard_on = _req_switch(req, "highGuard", "RVC_HIGH_GUARD", "1")
        high_rescue_on = _req_switch(req, "highRescue", "RVC_HIGH_RESCUE", "1")
        silence_chunk_on = _req_switch(req, "silenceChunk", "RVC_SILENCE_CHUNK", "0")
        octave_fix_on = _req_switch(req, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")
        req_f0 = req_f0_method(req)
        try:
            result = run_vc(
                source,
                int(req.get("pitch") or 0),
                float(req.get("indexRate", 0.3)),
                float(req.get("protect", 0.33)),
                bool(req.get("chunk", 1)),
                f0_curve=_request_f0_curve(req),
                f0_method_override=req_f0,
                silence_chunk=silence_chunk_on,
                f0_octave_fix=octave_fix_on,
                rescue_enabled=high_rescue_on,
            )
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-1500:]})
            return
        if not result or result[0] is None or result[1] is None:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": _last_line(result[0] if result else "没有可转换的音频")})
            return
        rescue_stats = result[2] if len(result) > 2 else _rescue_stats(enabled=high_rescue_on)
        forced_frames = int(result[3]) if len(result) > 3 else 0
        # 高音幻觉保护与气声保护合并成一套输出保护：先算两个 mask，再取并集混回干声；最后静音门。
        conv, high_stats, breath_stats = output_guard(
            result[1], src_mono, 16000, int(result[0]), pitch=int(req.get("pitch") or 0),
            high_enabled=high_guard_on, breath_enabled=breath_guard_on,
        )
        result = (result[0], gate_vocal(conv, src_mono, 16000, int(result[0]), enabled=silence_gate_on))
        try:
            write_audio(req.get("output") or "", result[1], int(result[0]), fmt)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "写出失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result", "id": req_id, "ok": True, "ms": int((time.time() - began) * 1000),
            "sampleRate": int(result[0]),
            "breathGuard": breath_stats, "highGuard": high_stats, "highRescue": rescue_stats,
            "f0Method": req_f0, "silenceChunk": silence_chunk_on, "f0OctaveFix": octave_fix_on,
            "f0ForcedFrames": forced_frames,
        })

    def separate(req: dict) -> None:
        """只分离，不变声：给 `POST /convert?separator=uvr5` 与自检用。"""
        req_id = req.get("id")
        source = req.get("input") or ""
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到输入音频：%s" % source})
            return
        try:
            sep = get_separator()
        except LookupError as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        try:
            mix = load_song(source)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": _decode_error_message(error)})
            return
        began = time.time()
        try:
            vocals, instrumental = sep.separate(mix)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-1500:]})
            return
        try:
            import soundfile as sf

            # 分离出来的 float 波形可能超过 ±1，写 PCM_16 会削波；FLOAT wav 原样保留，RVC 用 ffmpeg 读得动。
            os.makedirs(os.path.dirname(os.path.abspath(req.get("output") or "")), exist_ok=True)
            sf.write(req.get("output") or "", vocals.T, 44100, subtype="FLOAT")
            inst_path = req.get("instrumental") or ""
            if inst_path:
                os.makedirs(os.path.dirname(os.path.abspath(inst_path)), exist_ok=True)
                sf.write(inst_path, instrumental.T, 44100, subtype="FLOAT")
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "写出失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({"type": "result", "id": req_id, "ok": True, "ms": int((time.time() - began) * 1000), "sampleRate": 44100})

    def cover(req: dict) -> None:
        """整首歌：分离人声/伴奏 → 人声变声 → 混回整首。"""
        import numpy as np

        req_id = req.get("id")
        target = (req.get("voice") or "").strip() or default_voice
        fmt = (req.get("format") or "wav").lower()
        if fmt not in ("wav", "mp3"):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "stage": "separate", "error": "未知的输出格式：%s" % fmt})
            return
        try:
            load_voice(target)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "stage": "convert", "error": str(error)})
            return
        source = req.get("input") or ""
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "stage": "separate", "error": "读不到输入音频：%s" % source})
            return
        note = ""
        tier = (req.get("sepModel") or "fast").strip().lower()
        sep = None
        used_high = False
        if tier == "high":
            try:
                sep = get_high_separator((req.get("melbandModel") or "").strip())
                used_high = True
            except Exception as error:
                note = str(error)[:200]
                print("[rvc] 高质量分离不可用，已回退默认档：%s" % note, file=sys.stderr)
        if sep is None:
            try:
                sep = get_separator()
            except LookupError as error:
                emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "stage": "separate", "error": str(error)})
                return
        try:
            mix = load_song(source)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "stage": "separate", "error": _decode_error_message(error)})
            return

        began = time.time()
        try:
            vocals, instrumental = sep.separate(mix)
        except Exception as error:
            if used_high:
                # 显存不够 / 推理失败：先放掉高频档模型，换回默认档，不让整首翻唱失败。
                note = str(error)[:200]
                print("[rvc] 高质量分离失败，已回退默认档：%s" % note, file=sys.stderr)
                separation["high"] = None
                separation["highPath"] = ""
                sep = None
                _flush_cuda()
                try:
                    sep = get_separator()
                    vocals, instrumental = sep.separate(mix)
                    used_high = False
                except Exception:
                    emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "separate", "error": "分离失败：%s" % traceback.format_exc()[-1500:]})
                    return
            else:
                emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "separate", "error": "分离失败：%s" % traceback.format_exc()[-1500:]})
                return
        separate_ms = int((time.time() - began) * 1000)
        if used_high:
            # 分离完成后立刻把 Mel-Band 放掉：后面 RVC 变声要显存，常驻 1 GB 会把
            # CUDA Graph / 长音频变声挤到 OOM；下次用再载入（实测约 5 秒）。
            sep = None
            _release_separator(separation, "high")
            _flush_cuda()

        full_vocals = vocals
        # 伴奏检测：分离已经做过，这里只多算两条轨的 RMS，不额外分离。
        # 桌宠 rvc_convert 的 cover 模式会打开；面板 / rvc_sing 不传，行为保持不变。
        detect_accompaniment = bool(req.get("detectAccompaniment", 0))
        no_accompaniment = False
        inst_rms_db = None
        vocal_rms_db = None
        if detect_accompaniment:
            inst_rms_db = _stem_rms_db(instrumental)
            vocal_rms_db = _stem_rms_db(full_vocals)
            no_accompaniment = _no_accompaniment(inst_rms_db, vocal_rms_db)
            print("[rvc] 伴奏检测：伴奏 RMS %.1f dBFS / 人声 %.1f dBFS / 差 %.1f dB → %s"
                  % (inst_rms_db, vocal_rms_db, inst_rms_db - vocal_rms_db,
                     "无伴奏" if no_accompaniment else "有伴奏"), file=sys.stderr)
        lead = vocals
        back = None
        split_lead = bool(req.get("splitLead", SPLIT_LEAD_DEFAULT))
        try:
            back_gain = float(req.get("backGain", BACK_GAIN_DEFAULT))
            if not np.isfinite(back_gain):
                back_gain = BACK_GAIN_DEFAULT
            back_gain = min(1.0, max(0.0, back_gain))
        except (TypeError, ValueError):
            back_gain = BACK_GAIN_DEFAULT
        split_note = ""
        lead_back_ratio_db = None
        rescue_seconds = 0.0
        if split_lead:
            lead_sep = None
            try:
                lead_sep = get_lead_separator((req.get("karaokeModel") or "").strip())
                lead, back = lead_sep.separate(full_vocals)
            except Exception as error:
                split_lead = False
                split_note = str(error)[:200]
                print("[rvc] 拆主唱不可用，已回退整轨人声：%s" % split_note, file=sys.stderr)
            finally:
                if lead_sep is not None:
                    # 拆完立刻放掉：separation 缓存和局部变量都持有模型，只清字典不够
                    # （实测进 VC 时仍有约 0.87 GB 常驻）；下次请求由 get_lead_separator 重建。
                    lead_sep = None
                    _release_separator(separation, "lead")
                    _flush_cuda()
            if split_lead and LEAD_RESCUE:
                lead, back, rescued = _rescue_lead(lead, back, full_vocals, 44100)
                rescue_seconds = float(sum(end - start for start, end in rescued))
                if rescued:
                    print("[rvc] lead rescue：%d 段 / %.2f 秒" % (len(rescued), rescue_seconds), file=sys.stderr)
            if split_lead:
                rms_lead = float(np.sqrt(np.mean(np.asarray(lead, dtype=np.float64) ** 2)))
                rms_back = float(np.sqrt(np.mean(np.asarray(back, dtype=np.float64) ** 2)))
                if rms_lead > 1e-8 and rms_back > 1e-8:
                    lead_back_ratio_db = 20.0 * float(np.log10(rms_lead / rms_back))
                print("[rvc] 拆主唱：lead RMS %.5f / back RMS %.5f / 比例 %.2f dB"
                      % (rms_lead, rms_back, lead_back_ratio_db or 0.0), file=sys.stderr)
                print("[rvc] RVC 只读 lead（%.2f 秒）；back（%.2f 秒）不进入模型，仅按 %.2f 回混"
                      % (lead.shape[1] / 44100.0, back.shape[1] / 44100.0, back_gain), file=sys.stderr)

        # 调音台「主唱」层：去混响前的主唱；去混响会换掉 lead，先留一份引用。
        lead_before_dereverb = lead

        # 去混响：在拆主唱 / rescue 之后、写 stems/vocals.wav 与进 RVC 之前处理 lead。
        # splitLead 关闭时 lead 就是整条 vocals，因此清唱模式同样生效。
        # 任何失败（权重缺失、显存不足、CUDA 不可用、推理异常）都保留原始 lead 继续出成品。
        dereverb_on = bool(req.get("dereverb", DEREVERB_DEFAULT))
        try:
            dereverb_strength = float(req.get("dereverbStrength", DEREVERB_STRENGTH_DEFAULT))
            if not np.isfinite(dereverb_strength):
                dereverb_strength = DEREVERB_STRENGTH_DEFAULT
        except (TypeError, ValueError):
            dereverb_strength = DEREVERB_STRENGTH_DEFAULT
        dereverb_strength = min(1.0, max(0.0, dereverb_strength))
        dereverb_applied = False
        dereverb_note = ""
        dereverb_ms = 0
        if dereverb_on and dereverb_strength > 0.0:
            dereverb_began = time.time()
            dereverb_sep = None
            try:
                dereverb_sep = get_dereverb_separator((req.get("dereverbModel") or "").strip())
                processed = np.asarray(dereverb_sep.separate(lead, dereverb_strength), dtype=np.float32)
                if processed.ndim == 1:
                    processed = processed[None, :]
                n_lead = lead.shape[1]
                if processed.shape[0] != lead.shape[0] or processed.shape[1] != n_lead:
                    raise RuntimeError("去混响输出形状 %s 与输入 %s 不一致" % (processed.shape, lead.shape))
                if not np.all(np.isfinite(processed)):
                    raise RuntimeError("去混响输出含 NaN/Inf")
                lead = processed
                dereverb_applied = True
                print("[rvc] 去混响：强度 %.2f，%d 样本，耗时 %d ms"
                      % (dereverb_strength, n_lead, int((time.time() - dereverb_began) * 1000)), file=sys.stderr)
            except Exception as error:
                dereverb_note = str(error)[:200]
                print("[rvc] 去混响不可用，已用原始人声继续：%s" % dereverb_note, file=sys.stderr)
            finally:
                if dereverb_sep is not None:
                    # 和拆主唱一样：局部引用 + 缓存一起断，再回收显存。
                    # 下次请求由 get_dereverb_separator 按路径重建。
                    dereverb_sep = None
                    _release_separator(separation, "dereverb")
                    _flush_cuda()
            dereverb_ms = int((time.time() - dereverb_began) * 1000)

        stem_dir = (req.get("sessionDir") or "").strip()
        if stem_dir:
            # 会话模式：分轨落在 session 里，任务结束也不删。
            vocal_path = os.path.join(stem_dir, "stems", "vocals.wav")
            inst_path = os.path.join(stem_dir, "stems", "inst.wav")
            back_path = os.path.join(stem_dir, "stems", "back.wav")
        else:
            vocal_path = source + ".vocals.wav"
            inst_path = ""
            back_path = ""
        try:
            import soundfile as sf

            os.makedirs(os.path.dirname(os.path.abspath(vocal_path)), exist_ok=True)
            sf.write(vocal_path, lead.T, 44100, subtype="FLOAT")
            if inst_path:
                os.makedirs(os.path.dirname(os.path.abspath(inst_path)), exist_ok=True)
                sf.write(inst_path, instrumental.T, 44100, subtype="FLOAT")
            if split_lead and back_path:
                os.makedirs(os.path.dirname(os.path.abspath(back_path)), exist_ok=True)
                sf.write(back_path, back.T, 44100, subtype="FLOAT")
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "convert", "error": "写出人声失败：%s" % traceback.format_exc()[-800:]})
            return

        # 调音台六层频谱的额外留存：原曲 / 人声（含和声）/ 去混响前主唱。
        # 现有逻辑只读 stems/vocals.wav（干声）；这里写失败只降级这几层，不让整首翻唱失败。
        extra_stems = {"orig": False, "full": False, "lead": False}
        if stem_dir:
            extra_targets = (
                ("orig", os.path.join(stem_dir, "stems", "orig.wav"), mix),
                ("full", os.path.join(stem_dir, "stems", "full.wav"), full_vocals),
                # 去混响没生效时主唱和干声是同一条，不重复写；调音台用 vocals.wav 代替。
                ("lead", os.path.join(stem_dir, "stems", "lead.wav"), lead_before_dereverb if dereverb_applied else None),
            )
            for extra_name, extra_path, extra_data in extra_targets:
                if extra_data is None:
                    continue
                try:
                    sf.write(extra_path, np.asarray(extra_data).T, 44100, subtype="PCM_16")
                    extra_stems[extra_name] = True
                except Exception as error:
                    print("[rvc] 留存分轨 %s 失败（不影响成品）：%s" % (extra_name, str(error)[:200]), file=sys.stderr)

        # 本次请求的开关与跟踪器：自动定调与真正转换必须用同一个 f0 跟踪器。
        silence_gate_on = _req_switch(req, "silenceGate", "RVC_SILENCE_GATE", "1")
        breath_guard_on = _req_switch(req, "breathGuard", "RVC_BREATH_GUARD", "1")
        high_guard_on = _req_switch(req, "highGuard", "RVC_HIGH_GUARD", "1")
        high_rescue_on = _req_switch(req, "highRescue", "RVC_HIGH_RESCUE", "1")
        silence_chunk_on = _req_switch(req, "silenceChunk", "RVC_SILENCE_CHUNK", "0")
        octave_fix_on = _req_switch(req, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")
        req_f0 = req_f0_method(req)

        # 自动定调：先测 lead（拆主唱后 vocals.wav 就是 lead）的音高，再按每个音色的沙哑度表
        # 选整首移动的半音数。伴奏按 dsh 的 backing_shift 只移最近方向（±6 内，差整八度仍在调上）。
        pitch = int(req.get("pitch") or 0)
        auto_key_info = None
        if bool(req.get("autoKey", 0)):
            auto_key_began = time.time()
            try:
                from hoarse import backing_shift, choose_key

                f0 = _key_f0(vocal_path, req_f0)
                picked = choose_key(f0, req.get("hoarseTable") or [])
                key = int(picked["key"])
                move = int(backing_shift(key))
                shifted_inst = _shift_stem(instrumental, 44100, move) if move else instrumental
                if shifted_inst is None:
                    raise RuntimeError("伴奏移调失败")
                shifted_back = None
                if split_lead and back is not None and move:
                    shifted_back = _shift_stem(back, 44100, move)
                    if shifted_back is None:
                        raise RuntimeError("和声移调失败")
                instrumental = shifted_inst
                if shifted_back is not None:
                    back = shifted_back
                if move and stem_dir:
                    sf.write(inst_path, instrumental.T, 44100, subtype="FLOAT")
                    if split_lead and back is not None and back_path:
                        sf.write(back_path, back.T, 44100, subtype="FLOAT")
                pitch = key
                auto_key_info = {
                    "applied": True,
                    "key": key,
                    "shift": key,
                    "backingShift": move,
                    "medianHz": round(float(picked.get("medianHz") or 0), 1),
                    "score": picked.get("score"),
                    "notes": int(picked.get("notes") or 0),
                    "scores": picked.get("scores") or {},
                    "tableSource": req.get("hoarseTableSource") or "default",
                    "f0Method": req_f0,
                    "note": "",
                    "ms": int((time.time() - auto_key_began) * 1000),
                }
                print("[rvc] 自动定调：移 %+d 半音（伴奏 %+d），原唱中位 %.0f Hz，沙哑度 %s，跟踪器 %s"
                      % (key, move, float(picked.get("medianHz") or 0), picked.get("score"), req_f0),
                      file=sys.stderr)
            except Exception as error:
                auto_key_info = {
                    "applied": False, "key": 0, "shift": 0, "backingShift": 0,
                    "medianHz": 0, "score": None, "notes": 0, "scores": {},
                    "tableSource": req.get("hoarseTableSource") or "default",
                    "f0Method": req_f0,
                    "note": "自动定调失败，已沿用面板变调：%s" % str(error)[:200],
                    "ms": int((time.time() - auto_key_began) * 1000),
                }
                print("[rvc] %s" % auto_key_info["note"], file=sys.stderr)

        convert_began = time.time()
        active_ratio = _active_ratio(full_vocals, 44100)
        try:
            result = run_vc(
                vocal_path,
                pitch,
                float(req.get("indexRate", 0.3)),
                float(req.get("protect", 0.33)),
                bool(req.get("chunk", 1)),
                f0_curve=_request_f0_curve(req),
                f0_method_override=req_f0,
                silence_chunk=silence_chunk_on,
                f0_octave_fix=octave_fix_on,
                rescue_enabled=high_rescue_on,
            )
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "convert", "error": traceback.format_exc()[-1500:]})
            return
        finally:
            if not stem_dir:
                try:
                    os.remove(vocal_path)
                except OSError:
                    pass
        if not result or result[0] is None or result[1] is None:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "convert", "error": _last_line(result[0] if result else "没有可转换的音频")})
            return
        rescue_stats = result[2] if len(result) > 2 else _rescue_stats(enabled=high_rescue_on)
        forced_frames = int(result[3]) if len(result) > 3 else 0
        convert_ms = int((time.time() - convert_began) * 1000)

        # 会话模式额外记两个数：后续区间重跑复现音量、重混沿用同一电平比例。
        input_peak = 0.0
        if stem_dir:
            try:
                input_peak = float(np.abs(load_audio(vocal_path, 16000)).max())
            except Exception:
                input_peak = float(np.abs(lead).max())

        try:
            conv_sr, conv = int(result[0]), np.asarray(result[1])
            if conv.ndim > 1:
                conv = conv.mean(axis=1)
            # RVC 回的是 int16（已归一到约 0.99 峰值）；换成 float 才能和人声/伴奏相加。
            conv = conv.astype(np.float32) / 32768.0 if conv.dtype.kind in "iu" else conv.astype(np.float32)
            conv = resample_to_44100(conv, conv_sr)
            n = instrumental.shape[1]
            conv = conv[:n] if conv.size >= n else np.pad(conv, (0, n - conv.size))
            # 电平比例按「未门控」的 RMS 算，否则静音被压掉会让整首歌人声变大。
            lead_mono = lead.mean(axis=0)
            conv, high_stats, breath_stats = output_guard(
                conv, lead_mono, 44100, 44100, pitch=pitch,
                high_enabled=high_guard_on, breath_enabled=breath_guard_on,
            )
            rms_conv_raw = float(np.sqrt(np.mean(conv.astype(np.float64) ** 2)))
            conv = gate_vocal(conv, lead_mono, 44100, 44100, enabled=silence_gate_on)
            if stem_dir:
                conv_path = os.path.join(stem_dir, "vocals", "conv.wav")
                os.makedirs(os.path.dirname(os.path.abspath(conv_path)), exist_ok=True)
                sf.write(conv_path, conv, 44100, subtype="FLOAT")
            # 电平对齐：RVC 输出被峰值归一化过，直接叠会盖过伴奏；按原人声的 RMS 比例把音量拉回来。
            rms_vocal = float(np.sqrt(np.mean(np.asarray(lead, dtype=np.float64) ** 2)))
            rms_conv = rms_conv_raw
            ratio = 1.0 if rms_vocal < 1e-5 or rms_conv < 1e-5 else min(4.0, max(0.25, rms_vocal / rms_conv))
            gain = ratio * (10 ** (float(req.get("vocalGain") or 0) / 20.0))
            with_bgm = _effective_with_bgm(bool(req.get("withBgm", True)), no_accompaniment)
            back_mix = None
            if split_lead and back is not None:
                back_mix = np.asarray(back, dtype=np.float32)
                if back_mix.shape[1] < n:
                    back_mix = np.pad(back_mix, ((0, 0), (0, n - back_mix.shape[1])))
                elif back_mix.shape[1] > n:
                    back_mix = back_mix[:, :n]
            clip_mode = _clip_mode(req)
            if with_bgm:
                out = instrumental + np.tile(conv, (2, 1)) * gain
                if back_mix is not None:
                    out = out + back_mix * back_gain
                out, scale, limit_db = _apply_clip_guard(out, clip_mode, 44100)
                write_audio(req.get("output") or "", out.T, 44100, fmt)
            else:
                # 清唱：lead 走 RVC，back 原样按比例补回；响度与翻唱版用同一 rmsRatio / vocalGain。
                clean = conv * gain
                if back_mix is not None:
                    clean = clean + back_mix.mean(axis=0) * back_gain
                clean, scale, limit_db = _apply_clip_guard(clean, clip_mode, 44100)
                if np.ndim(clean) > 1:
                    clean = np.asarray(clean)[0]
                clean_path = req.get("output") or ""
                write_audio(clean_path, clean.T, 44100, fmt)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "stage": "mix", "error": "混音失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "stages": {"separate": separate_ms, "dereverb": dereverb_ms, "convert": convert_ms,
                       "mix": int((time.time() - began) * 1000) - separate_ms - dereverb_ms - convert_ms},
            "peakScale": round(scale, 3),
            "clipMode": clip_mode,
            "limitDb": round(limit_db, 2),
            "inputPeak": round(input_peak, 4),
            "modelSampleRate": int(conv_sr),
            "rmsRatio": round(ratio, 4),
            "withBgm": with_bgm,
            "noAccompaniment": no_accompaniment,
            "instRmsDb": round(inst_rms_db, 1) if inst_rms_db is not None else None,
            "vocalRmsDb": round(vocal_rms_db, 1) if vocal_rms_db is not None else None,
            "pitch": pitch,
            "autoKey": auto_key_info,
            "durationSec": round(n / 44100.0, 3),
            "separator": "mel_band" if used_high else "mdx",
            "separatorNote": note,
            "splitLead": split_lead,
            "backGain": round(back_gain, 3) if split_lead else None,
            "leadBackRatioDb": round(lead_back_ratio_db, 2) if lead_back_ratio_db is not None else None,
            "leadRescueSec": round(rescue_seconds, 2),
            "splitNote": split_note,
            "dereverb": dereverb_applied,
            "dereverbStrength": round(dereverb_strength, 3),
            "dereverbMs": dereverb_ms,
            "dereverbNote": dereverb_note,
            "activeRatio": round(active_ratio, 3) if active_ratio is not None else None,
            "breathGuard": breath_stats,
            "highGuard": high_stats,
            "highRescue": rescue_stats,
            "f0Method": req_f0,
            "silenceChunk": silence_chunk_on,
            "f0OctaveFix": octave_fix_on,
            "f0ForcedFrames": forced_frames,
            "extraStems": extra_stems,
        })

    def reconvert(req: dict) -> None:
        """复用已分离的人声分轨重跑整首变声，原地替换 conv.wav（不改伴奏、不重做分离）。

        与 cover 的区别：跳过 UVR 分离。旧 conv 先备份成 `conv.bak.wav`，新结果写到临时文件
        再原子替换；模型输出长度与旧成品差太多就中止，绝不静默产生错位的混音。
        """
        import shutil

        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        voice_name = (req.get("voice") or "").strip() or default_voice
        stem = req.get("stem") or ""
        inst = req.get("inst") or ""
        conv_path = req.get("conv") or ""
        if not stem or not os.path.isfile(stem):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声分轨：%s" % stem})
            return
        if not inst or not os.path.isfile(inst):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到伴奏分轨：%s" % inst})
            return
        if not conv_path or not os.path.isfile(conv_path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "旧变声结果不存在，无法原地重跑：%s" % conv_path})
            return
        try:
            load_voice(voice_name)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return

        try:
            inst_frames = int(sf.info(inst).frames)
            old_frames = int(sf.info(conv_path).frames)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到会话音频信息：%s" % error})
            return
        if inst_frames <= 0:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "伴奏是空文件"})
            return
        # 旧 conv 应当与伴奏等长（cover 写盘前已对齐）；对不上说明会话本身已经错位。
        if abs(old_frames - inst_frames) > int(0.05 * 44100):
            emit({
                "type": "result", "id": req_id, "ok": False, "kind": "param",
                "error": "旧成品与分轨时长不一致（%.3f 秒 vs %.3f 秒），已中止，未覆盖原成品"
                         % (old_frames / 44100.0, inst_frames / 44100.0),
            })
            return
        expected = float(req.get("expectedSec") or 0)
        if expected > 0 and abs(inst_frames / 44100.0 - expected) > 0.05:
            emit({
                "type": "result", "id": req_id, "ok": False, "kind": "param",
                "error": "分轨时长（%.3f 秒）与原始记录（%.3f 秒）不一致，已中止，未覆盖原成品"
                         % (inst_frames / 44100.0, expected),
            })
            return

        began = time.time()
        silence_gate_on = _req_switch(req, "silenceGate", "RVC_SILENCE_GATE", "1")
        breath_guard_on = _req_switch(req, "breathGuard", "RVC_BREATH_GUARD", "1")
        high_guard_on = _req_switch(req, "highGuard", "RVC_HIGH_GUARD", "1")
        high_rescue_on = _req_switch(req, "highRescue", "RVC_HIGH_RESCUE", "1")
        silence_chunk_on = _req_switch(req, "silenceChunk", "RVC_SILENCE_CHUNK", "0")
        octave_fix_on = _req_switch(req, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")
        req_f0 = req_f0_method(req)
        try:
            result = run_vc(
                stem,
                int(req.get("pitch") or 0),
                float(req.get("indexRate", 0.3)),
                float(req.get("protect", 0.33)),
                bool(req.get("chunk", 1)),
                f0_curve=_request_f0_curve(req),
                f0_method_override=req_f0,
                silence_chunk=silence_chunk_on,
                f0_octave_fix=octave_fix_on,
                rescue_enabled=high_rescue_on,
            )
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-1500:]})
            return
        if not result or result[0] is None or result[1] is None:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": _last_line(result[0] if result else "没有可转换的音频")})
            return

        rescue_stats = result[2] if len(result) > 2 else _rescue_stats(enabled=high_rescue_on)
        forced_frames = int(result[3]) if len(result) > 3 else 0
        high_stats = _empty_guard_stats()
        breath_stats = _empty_guard_stats()
        conv_sr, conv = int(result[0]), np.asarray(result[1])
        if conv.ndim > 1:
            conv = conv.mean(axis=1)
        conv = conv.astype(np.float32) / 32768.0 if conv.dtype.kind in "iu" else conv.astype(np.float32)
        conv = resample_to_44100(conv, conv_sr)
        if abs(conv.size - inst_frames) > int(0.2 * 44100):
            emit({
                "type": "result", "id": req_id, "ok": False, "kind": "param",
                "error": "重跑时长（%.3f 秒）与旧成品（%.3f 秒）不一致，已中止，未覆盖原成品"
                         % (conv.size / 44100.0, inst_frames / 44100.0),
            })
            return
        conv = conv[:inst_frames] if conv.size >= inst_frames else np.pad(conv, (0, inst_frames - conv.size))
        _rms_raw = float(np.sqrt(np.mean(conv.astype(np.float64) ** 2)))
        try:
            _stem, _ = sf.read(stem, dtype="float32", always_2d=False)
            if getattr(_stem, "ndim", 1) > 1:
                _stem = _stem.mean(axis=1)
            _stem_f = np.asarray(_stem, dtype=np.float32)
            conv, high_stats, breath_stats = output_guard(
                conv, _stem_f, 44100, 44100, pitch=int(req.get("pitch") or 0),
                high_enabled=high_guard_on, breath_enabled=breath_guard_on,
            )
            conv = gate_vocal(conv, _stem_f, 44100, 44100, enabled=silence_gate_on)
        except Exception:
            pass

        backup_path = (req.get("backup") or "").strip() or os.path.join(os.path.dirname(os.path.abspath(conv_path)), "conv.bak.wav")
        tmp_path = conv_path + ".new.wav"
        try:
            os.makedirs(os.path.dirname(os.path.abspath(conv_path)), exist_ok=True)
            shutil.copyfile(conv_path, backup_path)
            sf.write(tmp_path, conv, 44100, subtype="FLOAT")
            _replace_with_retry(tmp_path, conv_path)
        except Exception:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "写回变声结果失败：%s" % traceback.format_exc()[-800:]})
            return

        try:
            vocal, _ = sf.read(stem, dtype="float32", always_2d=False)
            if getattr(vocal, "ndim", 1) > 1:
                vocal = vocal.mean(axis=1)
            rms_vocal = float(np.sqrt(np.mean(np.asarray(vocal, dtype=np.float64) ** 2)))
            rms_conv = _rms_raw
            ratio = 1.0 if rms_vocal < 1e-5 or rms_conv < 1e-5 else min(4.0, max(0.25, rms_vocal / rms_conv))
        except Exception:
            ratio = 1.0

        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "modelSampleRate": conv_sr,
            "durationSec": round(inst_frames / 44100.0, 3),
            "rmsRatio": round(ratio, 4),
            "backupPath": backup_path,
            "breathGuard": breath_stats,
            "highGuard": high_stats,
            "highRescue": rescue_stats,
            "f0Method": req_f0,
            "silenceChunk": silence_chunk_on,
            "f0OctaveFix": octave_fix_on,
            "f0ForcedFrames": forced_frames,
        })

    def remix(req: dict) -> None:
        """只重做混音：读已分离的伴奏与变声后人声，按增益/淡入淡出混成一条。

        不重新分离、不变声；分块流式读写，长音频也不会整首进内存。
        电平比例（rmsRatio）由首次翻唱算好后冻结传入，避免局部重跑后整首忽大忽小。
        """
        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        fmt = (req.get("format") or "wav").lower()
        if fmt not in ("wav", "mp3"):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "未知的输出格式：%s" % fmt})
            return
        vocals = req.get("vocals") or ""
        inst = req.get("inst") or ""
        back = (req.get("back") or "").strip()
        output = req.get("output") or ""
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "缺少输出路径"})
            return
        for path in (vocals, inst):
            if not path or not os.path.isfile(path):
                emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到音频：%s" % path})
                return
        if back and not os.path.isfile(back):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到和声分轨：%s" % back})
            return

        began = time.time()
        try:
            import contextlib

            ratio = float(req.get("rmsRatio") or 1.0)
            if not np.isfinite(ratio) or ratio <= 0:
                ratio = 1.0
            vgain = ratio * (10 ** (float(req.get("vocalGain") or 0) / 20.0))
            igain = 10 ** (float(req.get("instGain") or 0) / 20.0)
            bgain = float(req.get("backGain", BACK_GAIN_DEFAULT))
            if not np.isfinite(bgain):
                bgain = BACK_GAIN_DEFAULT
            bgain = min(1.0, max(0.0, bgain))
            fade_in = max(0.0, float(req.get("fadeIn") or 0))
            fade_out = max(0.0, float(req.get("fadeOut") or 0))
            # 段落静音只作用于人声：区间内把 mono 乘 0，伴奏保持原样。
            muted = []
            for item in req.get("mutedRanges") or []:
                if not isinstance(item, dict):
                    continue
                start = max(0.0, float(item.get("start") or 0))
                end = float(item.get("end") or 0)
                if end > start:
                    muted.append((start, end))
            block = 1 << 20

            back_ctx = sf.SoundFile(back) if back else contextlib.nullcontext()
            with sf.SoundFile(inst) as fi, sf.SoundFile(vocals) as fv, back_ctx as fb:
                if int(fi.samplerate) != 44100 or int(fv.samplerate) != 44100 or (
                        fb is not None and int(fb.samplerate) != 44100):
                    raise ValueError("混音只支持 44.1 kHz 的会话文件")
                total = int(fi.frames)
                if total <= 0:
                    raise ValueError("伴奏是空文件")
                duration = total / 44100.0

                def span_at(pos, n):
                    fi.seek(pos)
                    a = fi.read(n, dtype="float32", always_2d=True)
                    fv.seek(pos)
                    b = fv.read(n, dtype="float32", always_2d=True)
                    if b.shape[0] < n:
                        b = np.pad(b, ((0, n - b.shape[0]), (0, 0)))
                    mono = b.mean(axis=1).astype(np.float64)
                    if fb is not None:
                        fb.seek(pos)
                        c = fb.read(n, dtype="float32", always_2d=True)
                        if c.shape[0] < n:
                            c = np.pad(c, ((0, n - c.shape[0]), (0, 0)))
                        if c.shape[1] == 1:
                            c = np.repeat(c, 2, axis=1)
                        c = c[:, :2].astype(np.float64)
                    else:
                        c = None
                    if muted:
                        t = (np.arange(pos, pos + n, dtype=np.float64) + 0.5) / 44100.0
                        gate = np.ones(n, dtype=np.float64)
                        for start, end in muted:
                            gate[(t >= start) & (t < end)] = 0.0
                        mono = mono * gate
                        if c is not None:
                            c = c * gate[:, None]
                    return a.astype(np.float64), mono, c

                def blocks():
                    pos = 0
                    while pos < total:
                        n = min(block, total - pos)
                        a, mono, c = span_at(pos, n)
                        yield pos, a, mono, c
                        pos += n

                def weights(pos: int, n: int):
                    t = (np.arange(pos, pos + n, dtype=np.float64) + 0.5) / 44100.0
                    w = np.ones(n, dtype=np.float64)
                    if fade_in > 0:
                        w = np.minimum(w, np.clip(t / fade_in, 0.0, 1.0))
                    if fade_out > 0:
                        w = np.minimum(w, np.clip((duration - t) / fade_out, 0.0, 1.0))
                    return w

                def mixed(pos: int, a, mono, c):
                    out = a * igain + np.tile(mono[:, None], (1, 2)) * vgain
                    if c is not None:
                        out = out + c * bgain
                    return out * weights(pos, a.shape[0])[:, None]

                # 第一遍只找峰值：先按防削波方式处理再写，避免整首削波。
                peak = 0.0
                for pos, a, mono, c in blocks():
                    peak = max(peak, float(np.abs(mixed(pos, a, mono, c)).max()))
                clip_mode = _clip_mode(req)
                over = peak > CLIP_CEILING
                scale = CLIP_CEILING / peak if over and clip_mode == "scale" else 1.0
                use_limit = over and clip_mode == "limit"

                os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
                tmp = output + ".tmp.wav"
                limit_db = 0.0
                with sf.SoundFile(tmp, "w", samplerate=44100, channels=2, subtype="PCM_16") as sink:
                    if not use_limit:
                        for pos, a, mono, c in blocks():
                            sink.write((np.clip(mixed(pos, a, mono, c), -1.0, 1.0) * scale).astype(np.float32))
                    else:
                        # 峰值限幅：每块前后各留一段余量供前视/平滑使用，只写中间那一段。
                        halo = 2048
                        pos = 0
                        while pos < total:
                            n = min(block, total - pos)
                            start = max(0, pos - halo)
                            end = min(total, pos + n + halo)
                            a, mono, c = span_at(start, end - start)
                            chunk = mixed(start, a, mono, c)
                            gain = _limit_block_gain(chunk, 44100, CLIP_CEILING)
                            lo = pos - start
                            mid = slice(lo, lo + n)
                            worst = float(gain[mid].min())
                            if worst < 1.0:
                                limit_db = max(limit_db, float(-20.0 * np.log10(max(worst, 1e-9))))
                            sink.write(np.clip(chunk[mid] * gain[mid][:, None], -1.0, 1.0).astype(np.float32))
                            pos += n
                if fmt == "wav":
                    _replace_with_retry(tmp, output)
                else:
                    with open(tmp, "rb") as src, open(output, "wb") as dst:
                        wav2(src, dst, fmt)
                    os.remove(tmp)
        except ValueError as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "重混失败：%s" % traceback.format_exc()[-1200:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "peakScale": round(scale, 3),
            "clipMode": clip_mode,
            "limitDb": round(limit_db, 2),
            "durationSec": round(duration, 3),
            "backGain": round(bgain, 3) if back else None,
        })

    def vocal_only(req: dict) -> None:
        """清唱：只渲染变声后的人声，按与翻唱版相同的 rmsRatio / vocalGain 对齐响度。

        只读 `vocals/conv.wav`，不重新分离/变声；输出单声道 44.1 kHz，
        格式跟随 `format`（wav / mp3），桌宠播放器两种都能播。
        """
        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        vocals = req.get("vocals") or ""
        back = (req.get("back") or "").strip()
        output = req.get("output") or ""
        fmt = (req.get("format") or "wav").lower()
        if fmt not in ("wav", "mp3"):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "未知的输出格式：%s" % fmt})
            return
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "缺少输出路径"})
            return
        if not vocals or not os.path.isfile(vocals):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声：%s" % vocals})
            return
        if back and not os.path.isfile(back):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到和声分轨：%s" % back})
            return

        began = time.time()
        try:
            import contextlib

            ratio = float(req.get("rmsRatio") or 1.0)
            if not np.isfinite(ratio) or ratio <= 0:
                ratio = 1.0
            vgain = ratio * (10 ** (float(req.get("vocalGain") or 0) / 20.0))
            bgain = float(req.get("backGain", BACK_GAIN_DEFAULT))
            if not np.isfinite(bgain):
                bgain = BACK_GAIN_DEFAULT
            bgain = min(1.0, max(0.0, bgain))
            fade_in = max(0.0, float(req.get("fadeIn") or 0))
            fade_out = max(0.0, float(req.get("fadeOut") or 0))
            muted = []
            for item in req.get("mutedRanges") or []:
                if not isinstance(item, dict):
                    continue
                start = max(0.0, float(item.get("start") or 0))
                end = float(item.get("end") or 0)
                if end > start:
                    muted.append((start, end))
            block = 1 << 20

            back_ctx = sf.SoundFile(back) if back else contextlib.nullcontext()
            with sf.SoundFile(vocals) as fv, back_ctx as fb:
                if int(fv.samplerate) != 44100 or (fb is not None and int(fb.samplerate) != 44100):
                    raise ValueError("清唱只支持 44.1 kHz 的会话文件")
                total = int(fv.frames)
                if total <= 0:
                    raise ValueError("人声是空文件")
                duration = total / 44100.0

                def span_at(pos, n):
                    fv.seek(pos)
                    data = fv.read(n, dtype="float32", always_2d=True)
                    mono = data.mean(axis=1).astype(np.float64)
                    if fb is not None:
                        fb.seek(pos)
                        c = fb.read(n, dtype="float32", always_2d=True)
                        if c.shape[0] < n:
                            c = np.pad(c, ((0, n - c.shape[0]), (0, 0)))
                        back_mono = c.mean(axis=1).astype(np.float64)
                    else:
                        back_mono = None
                    if muted:
                        t = (np.arange(pos, pos + n, dtype=np.float64) + 0.5) / 44100.0
                        gate = np.ones(n, dtype=np.float64)
                        for start, end in muted:
                            gate[(t >= start) & (t < end)] = 0.0
                        mono = mono * gate
                        if back_mono is not None:
                            back_mono = back_mono * gate
                    return mono, back_mono

                def blocks():
                    pos = 0
                    while pos < total:
                        n = min(block, total - pos)
                        mono, back_mono = span_at(pos, n)
                        yield pos, mono, back_mono
                        pos += n

                def weights(pos: int, n: int):
                    t = (np.arange(pos, pos + n, dtype=np.float64) + 0.5) / 44100.0
                    w = np.ones(n, dtype=np.float64)
                    if fade_in > 0:
                        w = np.minimum(w, np.clip(t / fade_in, 0.0, 1.0))
                    if fade_out > 0:
                        w = np.minimum(w, np.clip((duration - t) / fade_out, 0.0, 1.0))
                    return w

                def shaped(pos: int, mono, back_mono):
                    out = mono * vgain
                    if back_mono is not None:
                        out = out + back_mono * bgain
                    return out * weights(pos, mono.shape[0])

                peak = 0.0
                for pos, mono, back_mono in blocks():
                    peak = max(peak, float(np.abs(shaped(pos, mono, back_mono)).max()))
                clip_mode = _clip_mode(req)
                over = peak > CLIP_CEILING
                scale = CLIP_CEILING / peak if over and clip_mode == "scale" else 1.0
                use_limit = over and clip_mode == "limit"

                os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
                tmp = output + ".tmp.wav"
                limit_db = 0.0
                with sf.SoundFile(tmp, "w", samplerate=44100, channels=1, subtype="PCM_16") as sink:
                    if not use_limit:
                        for pos, mono, back_mono in blocks():
                            sink.write(np.clip(shaped(pos, mono, back_mono) * scale, -1.0, 1.0).astype(np.float32))
                    else:
                        halo = 2048
                        pos = 0
                        while pos < total:
                            n = min(block, total - pos)
                            start = max(0, pos - halo)
                            end = min(total, pos + n + halo)
                            mono, back_mono = span_at(start, end - start)
                            chunk = shaped(start, mono, back_mono)
                            gain = _limit_block_gain(chunk, 44100, CLIP_CEILING)
                            lo = pos - start
                            mid = slice(lo, lo + n)
                            worst = float(gain[mid].min())
                            if worst < 1.0:
                                limit_db = max(limit_db, float(-20.0 * np.log10(max(worst, 1e-9))))
                            sink.write(np.clip(chunk[mid] * gain[mid], -1.0, 1.0).astype(np.float32))
                            pos += n
                if fmt == "wav":
                    _replace_with_retry(tmp, output)
                else:
                    with open(tmp, "rb") as src, open(output, "wb") as dst:
                        wav2(src, dst, fmt)
                    os.remove(tmp)
        except ValueError as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "清唱渲染失败：%s" % traceback.format_exc()[-1200:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "channels": 1,
            "peakScale": round(scale, 3),
            "clipMode": clip_mode,
            "limitDb": round(limit_db, 2),
            "durationSec": round(duration, 3),
            "backGain": round(bgain, 3) if back else None,
        })

    def convert_range(req: dict) -> None:
        """只重跑一段时间，拼回 conv.wav；选区外的样本一个都不动。

        窗口比选区多读 `contextSec`（默认 0.5 秒）给模型上下文，但只把 `[startSec, endSec)`
        的结果写回去。交叉淡化放在选区**内部**，因此选区外逐样本不变，接缝又不会爆音。
        """
        import shutil
        import tempfile
        from math import gcd

        import numpy as np
        import soundfile as sf
        from scipy.signal import resample_poly

        req_id = req.get("id")

        def as_float(value, default):
            try:
                result = float(value)
                return result if np.isfinite(result) else default
            except (TypeError, ValueError):
                return default

        voice_name = (req.get("voice") or "").strip() or default_voice
        stem = req.get("stem") or ""
        conv_path = req.get("conv") or ""
        if not stem or not os.path.isfile(stem):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声分轨：%s" % stem})
            return
        if not conv_path or not os.path.isfile(conv_path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到变声结果：%s" % conv_path})
            return
        try:
            load_voice(voice_name)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return

        start_sec = as_float(req.get("startSec"), None)
        end_sec = as_float(req.get("endSec"), None)
        if start_sec is None or end_sec is None or start_sec < 0 or end_sec - start_sec < 0.05:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "选段无效：需要 startSec ≥ 0 且 endSec - startSec ≥ 0.05 秒"})
            return
        out_sr = int(as_float(req.get("outSr"), 44100))
        if out_sr <= 0:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "输出采样率无效"})
            return
        context = min(5.0, max(0.0, as_float(req.get("contextSec"), 0.5)))
        seam_sec = min(2.0, max(0.0, as_float(req.get("seamSec"), 0.3)))

        try:
            conv, _ = sf.read(conv_path, dtype="float32", always_2d=False)
            if conv.ndim > 1:
                conv = conv.mean(axis=1)
            conv = np.asarray(conv, dtype=np.float32)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到变声结果：%s" % conv_path})
            return
        total = int(conv.shape[0])
        # 一律先换成整数样本再算长度与偏移，避免浮点累计误差。
        a = max(0, min(int(round(start_sec * out_sr)), total))
        b = max(a, min(int(round(end_sec * out_sr)), total))
        expected = b - a
        if expected < 1:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "选段超出音频长度"})
            return

        # 段落首次重做前留一份原始音频（只留第一次，后续重做不覆盖）。
        backup_path = (req.get("backupPath") or "").strip()
        backed_up = False
        if backup_path:
            try:
                if not os.path.isfile(backup_path):
                    os.makedirs(os.path.dirname(os.path.abspath(backup_path)), exist_ok=True)
                    sf.write(backup_path, conv[a:b], out_sr, subtype="FLOAT")
                    backed_up = True
            except Exception:
                emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "写段落备份失败：%s" % traceback.format_exc()[-800:]})
                return

        try:
            stem_info = sf.info(stem)
            stem_sr = int(stem_info.samplerate) or out_sr
            stem_duration = int(stem_info.frames) / float(stem_sr)
            win_start_sec = max(0.0, start_sec - context)
            win_end_sec = min(stem_duration, end_sec + context)
            read_start = max(0, int(round(win_start_sec * stem_sr)))
            read_frames = max(1, int(round(win_end_sec * stem_sr)) - read_start)
            window, window_sr = sf.read(stem, start=read_start, frames=read_frames, dtype="float32", always_2d=True)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声分轨：%s" % stem})
            return
        mono = window.mean(axis=1).astype(np.float32)
        if int(window_sr) != out_sr:
            g = gcd(int(window_sr), out_sr)
            mono = resample_poly(mono, out_sr // g, int(window_sr) // g).astype(np.float32)

        # 编辑曲线是整首时间轴上的 10 ms 帧；按窗口起点切出这一段的曲线。
        source_curve = _request_f0_curve(req)
        window_curve = None
        if source_curve is not None:
            first = max(0, int(round(win_start_sec * 100.0)))
            last = min(int(source_curve.size), int(round(win_end_sec * 100.0)) + 1)
            if last > first:
                window_curve = source_curve[first:last]

        # 选区在窗口里的起点；模型输出与输入窗口等长，按这个偏移取回 [a, b)。
        offset = max(0, int(round(a - win_start_sec * out_sr)))
        target_peak = 0.0
        target = mono[offset:offset + expected]
        if target.size:
            target_peak = float(np.abs(target).max())
        input_peak = as_float(req.get("inputPeak"), 0.0) or 0.0
        factor = 1.0
        if input_peak > 1e-6 and target_peak > 0:
            factor = min(1.0, target_peak / input_peak)

        began = time.time()
        high_guard_on = _req_switch(req, "highGuard", "RVC_HIGH_GUARD", "1")
        breath_guard_on = _req_switch(req, "breathGuard", "RVC_BREATH_GUARD", "1")
        high_rescue_on = _req_switch(req, "highRescue", "RVC_HIGH_RESCUE", "1")
        silence_chunk_on = _req_switch(req, "silenceChunk", "RVC_SILENCE_CHUNK", "0")
        octave_fix_on = _req_switch(req, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")
        req_f0 = req_f0_method(req)
        warm = tempfile.mkdtemp(prefix="rvc-range-")
        win_path = os.path.join(warm, "window.wav")
        try:
            sf.write(win_path, mono, out_sr, subtype="PCM_16")
            # run_vc 返回 (sampleRate, int16 波形, 高音补救统计, 强制保留帧数)；失败时第二项是 None。
            sample_rate, piece, rescue_stats, forced_frames = run_vc(
                win_path,
                int(as_float(req.get("pitch"), 0)),
                as_float(req.get("indexRate"), 0.3),
                as_float(req.get("protect"), 0.33),
                True,
                f0_curve=window_curve,
                f0_method_override=req_f0,
                silence_chunk=silence_chunk_on,
                f0_octave_fix=octave_fix_on,
                rescue_enabled=high_rescue_on,
                forced_span=(
                    max(0, int(round((start_sec - win_start_sec) * 100.0))),
                    max(0, int(round((end_sec - win_start_sec) * 100.0))),
                ),
            )
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-1500:]})
            return
        finally:
            shutil.rmtree(warm, ignore_errors=True)
        if piece is None:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": _last_line(sample_rate)})
            return

        model_sr, piece = int(sample_rate), np.asarray(piece)
        if piece.ndim > 1:
            piece = piece.mean(axis=1)
        piece = piece.astype(np.float32) / 32768.0 if piece.dtype.kind in "iu" else piece.astype(np.float32)
        if model_sr != out_sr:
            g = gcd(model_sr, out_sr)
            piece = resample_poly(piece, out_sr // g, model_sr // g).astype(np.float32)
        # 选段重跑也走高音幻觉保护与气声保护（干声窗口与输出窗口同起点、同采样率）。
        high_stats = _empty_guard_stats()
        breath_stats = _empty_guard_stats()
        try:
            piece, high_stats, breath_stats = output_guard(
                piece, mono, out_sr, out_sr, pitch=int(as_float(req.get("pitch"), 0)),
                high_enabled=high_guard_on, breath_enabled=breath_guard_on,
            )
        except Exception as error:
            print("[rvc] 选段气声保护跳过：%s" % error, file=sys.stderr)
        piece = piece[offset:offset + expected] if piece.size > offset else np.zeros(0, dtype=np.float32)
        if piece.size < expected:
            piece = np.pad(piece, (0, expected - piece.size))
        piece = piece * factor

        # 交叉淡化只作用于选区内：区间外一个样本都不改写。
        old = conv[a:b].astype(np.float32, copy=True)
        seam = min(int(round(seam_sec * out_sr)), expected // 2)
        if seam > 0:
            w = np.ones(expected, dtype=np.float32)
            w[:seam] = np.linspace(0.0, 1.0, seam, endpoint=False, dtype=np.float32)
            w[-seam:] = np.linspace(1.0, 0.0, seam, dtype=np.float32)
            conv[a:b] = old * (1.0 - w) + piece * w
        else:
            conv[a:b] = piece

        try:
            os.makedirs(os.path.dirname(os.path.abspath(conv_path)), exist_ok=True)
            # 先留一份上一次的整轨，写坏了还能手动找回。
            shutil.copyfile(conv_path, conv_path + ".bak")
            tmp = conv_path + ".part.wav"
            sf.write(tmp, conv, out_sr, subtype="FLOAT")
            if int(sf.info(tmp).frames) != total:
                raise ValueError("拼接后的长度与原文件不一致")
            _replace_with_retry(tmp, conv_path)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "写回失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": out_sr,
            "durationSec": round(total / float(out_sr), 3),
            "peakFactor": round(factor, 4),
            "backedUp": backed_up,
            "spliced": {"start": a, "end": b, "expected": expected},
            "breathGuard": breath_stats,
            "highGuard": high_stats,
            "highRescue": rescue_stats,
            "f0Method": req_f0,
            "silenceChunk": silence_chunk_on,
            "f0OctaveFix": octave_fix_on,
            "f0ForcedFrames": forced_frames,
        })

    def peaks(req: dict) -> None:
        """返回波形绘制用的 min/max 包络（约 1200 个桶），面板拖选用。"""
        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        path = req.get("path") or ""
        if not path or not os.path.isfile(path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到音频：%s" % path})
            return
        began = time.time()
        try:
            data, sr = sf.read(path, dtype="float32", always_2d=True)
            mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
            n = int(mono.shape[0])
            buckets = int(np.clip(int(req.get("buckets") or 1200), 64, 4000))
            edges = np.linspace(0, n, buckets + 1).astype(np.int64)
            low = []
            high = []
            for i in range(buckets):
                s, e = int(edges[i]), int(edges[i + 1])
                if e <= s:
                    low.append(0.0)
                    high.append(0.0)
                    continue
                seg = mono[s:e]
                low.append(round(float(seg.min()), 4))
                high.append(round(float(seg.max()), 4))
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读取波形失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": int(sr),
            "durationSec": round(n / float(sr), 3),
            "peaks": {"buckets": buckets, "frames": n, "min": low, "max": high},
        })

    def mixer_spec(req: dict) -> None:
        """调音台频谱：CQT（MIDI 36–96，每半音 3 格），uint8 矩阵 base64 回传，客户端 Canvas 绘制。

        时间方向目标 50 fps（20 ms 一列），长音频按 2 的幂降采样，矩阵列数不超过 maxFrames。
        不依赖 PIL / matplotlib，只读音频、不写文件。
        """
        import base64

        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        path = req.get("path") or ""
        if not path or not os.path.isfile(path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到音频：%s" % path})
            return
        began = time.time()
        try:
            from scipy.signal import resample_poly

            import librosa

            # 不用 librosa.load：当前运行时里它可能卡住；soundfile 读、scipy 重采样。
            data, sr = sf.read(path, dtype="float32", always_2d=True)
            mono = data.mean(axis=1) if data.shape[1] > 1 else data[:, 0]
            mono = np.asarray(mono, dtype=np.float32)
            if int(sr) != 16000:
                common = math.gcd(int(sr), 16000)
                mono = resample_poly(mono, 16000 // common, int(sr) // common).astype(np.float32)
            duration = float(mono.shape[0]) / 16000.0
            max_frames = int(np.clip(int(req.get("maxFrames") or 12000), 600, 60000))
            rate = 50.0
            while rate > 1.0 and duration * rate > max_frames:
                rate /= 2.0
            hop = max(1, int(round(16000.0 / rate)))
            midi_low = 36
            bins = 180
            # 等价的 librosa.midi_to_hz(36) = 65.406 Hz；直接算，避免依赖不同版本的 API。
            fmin = 440.0 * (2.0 ** ((midi_low - 69) / 12.0))
            if mono.size < 2048:
                mono = np.pad(mono, (0, 2048 - mono.size))
            cqt = np.abs(librosa.cqt(
                mono, sr=16000, hop_length=hop, fmin=fmin, n_bins=bins, bins_per_octave=36,
            ))
            peak = float(np.max(cqt)) if cqt.size else 0.0
            if peak > 0:
                db = 20.0 * np.log10(np.maximum(cqt / peak, 1e-9))
                value = np.clip((db + 72.0) / 72.0, 0.0, 1.0)
                grid = np.round(value * 255.0).astype(np.uint8)
            else:
                grid = np.zeros(cqt.shape, dtype=np.uint8)
            cols = int(grid.shape[1])
            payload = base64.b64encode(np.ascontiguousarray(grid).tobytes()).decode("ascii")
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "频谱计算失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "spec": {
                "bins": int(grid.shape[0]),
                "midiLow": midi_low,
                "binsPerSemitone": 3,
                "frames": cols,
                "frameRate": round(16000.0 / hop, 4),
                "durationSec": round(duration, 3),
                "format": "u8",
                "data": payload,
            },
        })

    def mixer_accomp(req: dict) -> None:
        """调音台伴奏：inst + back×backGain 按 shift 半音移调（保持共振峰与时长），写缓存 WAV。"""
        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        inst_path = req.get("inst") or ""
        output = req.get("output") or ""
        if not inst_path or not os.path.isfile(inst_path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到伴奏分轨：%s" % inst_path})
            return
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "没有指定伴奏输出路径"})
            return
        began = time.time()
        try:
            shift = int(req.get("shift") or 0)
            raw_gain = req.get("backGain")
            back_gain = 0.4 if raw_gain is None else float(raw_gain)
            inst, sr = sf.read(inst_path, dtype="float32", always_2d=True)
            matrix = inst.T.astype(np.float32)  # (channels, samples)
            if matrix.shape[0] > 2:
                matrix = matrix.mean(axis=0, keepdims=True)
            back_path = req.get("back") or ""
            if back_path and os.path.isfile(back_path) and back_gain != 0.0:
                back, bsr = sf.read(back_path, dtype="float32", always_2d=True)
                if int(bsr) != int(sr):
                    raise ValueError("和声分轨采样率 %d 与伴奏 %d 不一致" % (int(bsr), int(sr)))
                bm = back.T.astype(np.float32)
                if bm.shape[0] != matrix.shape[0]:
                    if bm.shape[0] == 1:
                        bm = np.repeat(bm, matrix.shape[0], axis=0)
                    elif matrix.shape[0] == 1:
                        matrix = np.repeat(matrix, bm.shape[0], axis=0)
                    else:
                        bm = bm.mean(axis=0, keepdims=True)
                        matrix = matrix.mean(axis=0, keepdims=True)
                total = max(matrix.shape[1], bm.shape[1])
                mixed = np.zeros((matrix.shape[0], total), dtype=np.float32)
                mixed[:, :matrix.shape[1]] += matrix
                mixed[:, :bm.shape[1]] += bm * back_gain
                matrix = mixed
            if shift:
                moved = _shift_stem(matrix, int(sr), shift)
                if moved is None:
                    raise RuntimeError("伴奏移调失败：ffmpeg rubberband 不可用或输出为空")
                matrix = moved
            matrix = np.nan_to_num(np.asarray(matrix, dtype=np.float32), nan=0.0, posinf=0.0, neginf=0.0)
            peak = float(np.max(np.abs(matrix))) if matrix.size else 0.0
            if peak > 1.0:
                matrix = matrix / peak
            os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
            tmp = output + ".tmp.wav"
            sf.write(tmp, matrix.T, int(sr), subtype="PCM_16")
            _replace_with_retry(tmp, output)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "伴奏移调失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": int(sr),
            "durationSec": round(float(matrix.shape[1]) / float(sr), 3),
            "shift": shift,
        })

    def mixer_phrase(req: dict) -> None:
        """调音台「合成人声」试听：按给定 f0 曲线局部渲染一段干声，写临时 WAV，不改会话。

        vocOnly=True 时只输出合成人声（伴奏由浏览器播放层单独叠加并实时调音量）；
        缺省仍按 0.6 叠加伴奏，兼容旧调用。
        """
        import shutil
        import tempfile

        import numpy as np
        import soundfile as sf
        from scipy.signal import resample_poly

        req_id = req.get("id")
        stem = req.get("stem") or ""
        output = req.get("output") or ""
        if not stem or not os.path.isfile(stem):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声分轨：%s" % stem})
            return
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "没有指定试听输出路径"})
            return
        try:
            start_sec = float(req.get("startSec"))
            end_sec = float(req.get("endSec"))
        except (TypeError, ValueError):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "试听区间无效"})
            return
        if not (np.isfinite(start_sec) and np.isfinite(end_sec)) or end_sec - start_sec < 0.05:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "试听区间至少 0.05 秒"})
            return
        if end_sec - start_sec > 30.0:
            end_sec = start_sec + 30.0
        voice_name = (req.get("voice") or "").strip() or default_voice
        try:
            load_voice(voice_name)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        began = time.time()
        out_sr = 44100
        context = 0.6
        pitch = int(round(float(req.get("pitch") or 0)))
        index_rate = float(req.get("indexRate", 0.3))
        protect = float(req.get("protect", 0.33))
        high_guard_on = _req_switch(req, "highGuard", "RVC_HIGH_GUARD", "1")
        breath_guard_on = _req_switch(req, "breathGuard", "RVC_BREATH_GUARD", "1")
        high_rescue_on = _req_switch(req, "highRescue", "RVC_HIGH_RESCUE", "1")
        silence_chunk_on = _req_switch(req, "silenceChunk", "RVC_SILENCE_CHUNK", "0")
        octave_fix_on = _req_switch(req, "f0OctaveFix", "RVC_F0_OCTAVE_FIX", "0")
        req_f0 = req_f0_method(req)
        expected = 0
        try:
            info = sf.info(stem)
            stem_sr = int(info.samplerate) or out_sr
            stem_duration = int(info.frames) / float(stem_sr)
            start_sec = max(0.0, min(start_sec, max(0.0, stem_duration - 0.05)))
            end_sec = max(start_sec + 0.05, min(end_sec, stem_duration))
            win_start = max(0.0, start_sec - context)
            win_end = min(stem_duration, end_sec + context)
            read_start = max(0, int(round(win_start * stem_sr)))
            read_frames = max(1, int(round(win_end * stem_sr)) - read_start)
            window, window_sr = sf.read(stem, start=read_start, frames=read_frames, dtype="float32", always_2d=True)
            mono = window.mean(axis=1).astype(np.float32)
            if int(window_sr) != out_sr:
                g = math.gcd(int(window_sr), out_sr)
                mono = resample_poly(mono, out_sr // g, int(window_sr) // g).astype(np.float32)
            source_curve = _request_f0_curve(req)
            window_curve = None
            if source_curve is not None:
                first = max(0, int(round(win_start * 100.0)))
                last = min(int(source_curve.size), int(round(win_end * 100.0)) + 1)
                if last > first:
                    window_curve = source_curve[first:last]
            warm = tempfile.mkdtemp(prefix="rvc-phrase-")
            win_path = os.path.join(warm, "window.wav")
            try:
                sf.write(win_path, mono, out_sr, subtype="PCM_16")
                sample_rate, piece, _rescue_stats, _forced_frames = run_vc(
                    win_path, pitch, index_rate, protect, True,
                    f0_curve=window_curve, f0_method_override=req_f0,
                    silence_chunk=silence_chunk_on, f0_octave_fix=octave_fix_on,
                    rescue_enabled=high_rescue_on,
                    forced_span=(
                        max(0, int(round((start_sec - win_start) * 100.0))),
                        max(0, int(round((end_sec - win_start) * 100.0))),
                    ),
                )
            finally:
                shutil.rmtree(warm, ignore_errors=True)
            if piece is None:
                raise RuntimeError(_last_line(sample_rate))
            model_sr = int(sample_rate)
            piece = np.asarray(piece)
            if piece.ndim > 1:
                piece = piece.mean(axis=1)
            piece = piece.astype(np.float32) / 32768.0 if piece.dtype.kind in "iu" else piece.astype(np.float32)
            if model_sr != out_sr:
                g = math.gcd(model_sr, out_sr)
                piece = resample_poly(piece, out_sr // g, model_sr // g).astype(np.float32)
            try:
                piece, _hs, _bs = output_guard(
                    piece, mono, out_sr, out_sr, pitch=pitch,
                    high_enabled=high_guard_on, breath_enabled=breath_guard_on,
                )
            except Exception as error:
                print("[rvc] 试听气声保护跳过：%s" % error, file=sys.stderr)
            # piece 只覆盖窗口 [win_start, win_end]，按窗口内偏移裁出选区（不是整首绝对时间）
            offset = max(0, int(round((start_sec - win_start) * out_sr)))
            expected = max(1, int(round((end_sec - start_sec) * out_sr)))
            voc = piece[offset:offset + expected].astype(np.float32)
            if voc.size < expected:
                voc = np.pad(voc, (0, expected - voc.size))
            voc = voc[:expected]
            active = voc[np.abs(voc) > 0.01]
            if active.size:
                rms = float(np.sqrt(np.mean(active.astype(np.float64) ** 2)))
                if rms > 1e-4:
                    voc = voc * (10.0 ** (-17.0 / 20.0) / rms)
            # 伴奏：inst + back×backGain，按 accShift 半音移调后切同一区间。
            # vocOnly=True（调音台「合成人声」）时只返回纯合成人声，伴奏由浏览器单独成轨叠加，
            # 这样播放中能实时调伴奏比例而不用重新合成；缺省仍按 0.6 混伴奏，兼容旧调用。
            voc_only = bool(req.get("vocOnly"))
            mix = voc
            if not voc_only:
                acc = np.zeros(expected, dtype=np.float32)
                acc_shift = int(round(float(req.get("accShift") or 0)))
                inst_path = req.get("inst") or ""

                def read_acc(path, gain):
                    info2 = sf.info(path)
                    sr2 = int(info2.samplerate) or out_sr
                    s2 = max(0, int(round(start_sec * sr2)))
                    n2 = max(1, int(round((end_sec - start_sec) * sr2)))
                    data2, sr2 = sf.read(path, start=s2, frames=n2, dtype="float32", always_2d=True)
                    mono2 = data2.mean(axis=1).astype(np.float32) * gain
                    if int(sr2) != out_sr:
                        g2 = math.gcd(int(sr2), out_sr)
                        mono2 = resample_poly(mono2, out_sr // g2, int(sr2) // g2).astype(np.float32)
                    if mono2.size < expected:
                        mono2 = np.pad(mono2, (0, expected - mono2.size))
                    return mono2[:expected]

                if inst_path and os.path.isfile(inst_path):
                    try:
                        acc = acc + read_acc(inst_path, 1.0)
                        back_path = req.get("back") or ""
                        back_gain = float(req.get("backGain", 0.4))
                        if back_path and os.path.isfile(back_path) and back_gain != 0.0:
                            acc = acc + read_acc(back_path, back_gain)
                        if acc_shift:
                            shifted = _shift_stem(acc, out_sr, acc_shift)
                            if shifted is not None:
                                shifted = np.asarray(shifted, dtype=np.float32).reshape(-1)
                                if shifted.size < expected:
                                    shifted = np.pad(shifted, (0, expected - shifted.size))
                                acc = shifted[:expected]
                            else:
                                print("[rvc] 试听伴奏移调失败，只放人声", file=sys.stderr)
                    except Exception as error:
                        print("[rvc] 试听伴奏读取失败：%s" % error, file=sys.stderr)
                mix = acc * 0.6 + voc
            peak = float(np.abs(mix).max()) if mix.size else 0.0
            if peak > 0.95:
                mix = mix * (0.95 / peak)
            fade = min(int(0.02 * out_sr), expected // 2)
            if fade > 0:
                ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
                mix[:fade] *= ramp
                mix[-fade:] *= ramp[::-1]
            os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
            tmp = output + ".tmp.wav"
            sf.write(tmp, mix, out_sr, subtype="PCM_16")
            _replace_with_retry(tmp, output)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "试听渲染失败：%s" % traceback.format_exc()[-1200:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": out_sr,
            "durationSec": round(expected / float(out_sr), 3),
            "startSec": round(start_sec, 3),
            "endSec": round(end_sec, 3),
        })

    def restore_range(req: dict) -> None:
        """用段落备份逐样本还原 conv 的一段：不跑模型、不做淡化，样本级一致。"""
        import shutil

        import numpy as np
        import soundfile as sf

        req_id = req.get("id")
        conv_path = req.get("conv") or ""
        backup_path = req.get("backup") or ""
        if not conv_path or not os.path.isfile(conv_path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到变声结果：%s" % conv_path})
            return
        if not backup_path or not os.path.isfile(backup_path):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "找不到段落备份：%s" % backup_path})
            return
        try:
            start = int(req.get("start"))
            end = int(req.get("end"))
        except (TypeError, ValueError):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "还原区间必须是整数样本"})
            return
        began = time.time()
        try:
            conv, sr = sf.read(conv_path, dtype="float32", always_2d=False)
            if conv.ndim > 1:
                conv = conv.mean(axis=1)
            conv = np.asarray(conv, dtype=np.float32)
            piece, _ = sf.read(backup_path, dtype="float32", always_2d=False)
            if piece.ndim > 1:
                piece = piece.mean(axis=1)
            piece = np.asarray(piece, dtype=np.float32)
            total = int(conv.shape[0])
            start = max(0, min(start, total))
            end = max(start, min(end, total))
            if piece.shape[0] != end - start:
                raise ValueError("备份长度与段落不一致（%d vs %d）" % (piece.shape[0], end - start))
            conv[start:end] = piece
            shutil.copyfile(conv_path, conv_path + ".bak")
            tmp = conv_path + ".part.wav"
            sf.write(tmp, conv, int(sr), subtype="FLOAT")
            if int(sf.info(tmp).frames) != total:
                raise ValueError("还原后的长度与原文件不一致")
            _replace_with_retry(tmp, conv_path)
        except ValueError as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "还原失败：%s" % traceback.format_exc()[-800:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": int(sr),
            "durationSec": round(total / float(sr), 3),
            "restored": {"start": start, "end": end},
        })

    f0_cache = {"model": None}

    def export_f0(req: dict) -> None:
        """只读导出音高曲线：对分离人声跑一次 RMVPE，写 `time,f0` CSV（10 ms 一帧）。"""
        import numpy as np

        req_id = req.get("id")
        source = req.get("input") or ""
        output = req.get("output") or ""
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到人声分轨：%s" % source})
            return
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "没有指定 CSV 输出路径"})
            return
        began = time.time()
        try:
            from infer.audio import load_audio
            from infer.rmvpe import RMVPE

            if f0_cache["model"] is None:
                f0_cache["model"] = RMVPE(os.path.join(assets, "rmvpe", "rmvpe.pt"), False)
            threshold = float(req.get("threshold") or 0.03)
            audio = load_audio(source, 16000)
            f0 = np.asarray(f0_cache["model"].infer_from_audio(audio, thred=threshold), dtype=np.float64)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-1500:]})
            return
        try:
            os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
            tmp = output + ".tmp.csv"
            with open(tmp, "w", encoding="utf-8", newline="") as sink:
                sink.write("time,f0\n")
                for index, value in enumerate(f0):
                    sink.write("%.3f,%.3f\n" % (index / 100.0, float(value)))
            _replace_with_retry(tmp, output)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "写 CSV 失败：%s" % traceback.format_exc()[-800:]})
            return
        frames = int(f0.shape[0])
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "frames": frames,
            "frameRate": 100,
            "durationSec": round(frames / 100.0, 3),
        })

    def measure_hoarse(req: dict) -> None:
        """测量一个音色的沙哑度表：同一段干声按多个半音移调跑 RVC，再按输出音高统计 HNR<10 的帧占比。

        只给离线工具用（`scripts/hoarse.mts`），每次翻唱不会走这里。结果由工具落盘缓存。
        """
        import numpy as np

        req_id = req.get("id")
        source = req.get("input") or ""
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到测量音频：%s" % source})
            return
        target = (req.get("voice") or "").strip() or default_voice
        try:
            load_voice(target)
        except Exception as error:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": str(error)})
            return
        raw_shifts = req.get("shifts")
        if not isinstance(raw_shifts, list) or not raw_shifts:
            raw_shifts = list(range(-12, 20))
        shifts = []
        for value in raw_shifts:
            try:
                shift = int(value)
            except (TypeError, ValueError):
                continue
            if -24 <= shift <= 24:
                shifts.append(shift)
        if not shifts:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "移调列表为空"})
            return
        index_rate = float(req.get("indexRate", 0.3))
        protect = float(req.get("protect", 0.33))
        try:
            from hoarse import HOARSE_LEN, measure_hnr
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": traceback.format_exc()[-800:]})
            return

        counts = [0] * HOARSE_LEN
        hoarse = [0] * HOARSE_LEN
        frames = 0
        per_shift = []
        began = time.time()
        for shift in shifts:
            start = time.time()
            try:
                result = run_vc(source, shift, index_rate, protect, False, _rescue=False)
            except Exception:
                per_shift.append({"shift": shift, "error": traceback.format_exc()[-400:]})
                continue
            if not result or result[0] is None or result[1] is None:
                per_shift.append({"shift": shift, "error": _last_line(result[0] if result else "没有可转换的音频")})
                continue
            sample_rate, wave = int(result[0]), np.asarray(result[1])
            if wave.ndim > 1:
                wave = wave.mean(axis=1)
            wave = wave.astype(np.float32) / 32768.0 if wave.dtype.kind in "iu" else wave.astype(np.float32)
            try:
                local_counts, local_hoarse, voiced = measure_hnr(wave, sample_rate)
            except Exception:
                per_shift.append({"shift": shift, "error": traceback.format_exc()[-400:]})
                continue
            for index in range(HOARSE_LEN):
                counts[index] += local_counts[index]
                hoarse[index] += local_hoarse[index]
            frames += voiced
            per_shift.append({
                "shift": shift,
                "ms": int((time.time() - start) * 1000),
                "frames": voiced,
            })
            print("[rvc] 沙哑度测量 %s：移 %+d 半音，%d 个有声帧" % (target, shift, voiced), file=sys.stderr)

        if frames <= 0:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer",
                  "error": "没有测到有声帧；换一段更长的干声或检查模型"})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "hoarse": {
                "from": 42,
                "thresholdDb": 10.0,
                "counts": counts,
                "hoarse": hoarse,
                "frames": frames,
                "shifts": per_shift,
            },
        })

    def master(req: dict) -> None:
        """母带：按 EBU R128 目标响度整体增益，再只对超过真峰值上限的峰做限幅。

        输出另存，不碰原混音。响度与真峰值都在处理前后实测并回报。
        """
        req_id = req.get("id")
        source = req.get("input") or ""
        output = req.get("output") or ""
        fmt = (req.get("format") or "wav").lower()
        if fmt not in ("wav", "mp3"):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "未知的输出格式：%s" % fmt})
            return
        if not source or not os.path.isfile(source):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "decode", "error": "读不到混音：%s" % source})
            return
        if not output:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "缺少输出路径"})
            return
        try:
            target = float(req.get("targetLufs", -14.0))
            ceiling = float(req.get("ceilingDb", -1.0))
        except (TypeError, ValueError):
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "响度参数不是数字"})
            return
        if target not in LOUDNESS_PRESETS:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param",
                  "error": "只支持 -14 / -16 / -23 LUFS 三档"})
            return
        if not -6.0 <= ceiling <= 0.0:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "param", "error": "真峰值上限应在 -6 到 0 dB 之间"})
            return

        began = time.time()
        try:
            audio = load_song(source)
            processed, stats = master_audio(audio, 44100, target, ceiling)
            os.makedirs(os.path.dirname(os.path.abspath(output)), exist_ok=True)
            tmp = output + ".tmp.wav"
            write_audio(tmp, processed.T, 44100, fmt)
            _replace_with_retry(tmp, output)
        except Exception:
            emit({"type": "result", "id": req_id, "ok": False, "kind": "infer", "error": "母带处理失败：%s" % traceback.format_exc()[-1200:]})
            return
        emit({
            "type": "result",
            "id": req_id,
            "ok": True,
            "ms": int((time.time() - began) * 1000),
            "sampleRate": 44100,
            "durationSec": round(audio.shape[1] / 44100.0, 3),
            "loudness": stats,
        })

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            print("[rvc] 忽略非 JSON 行：%s" % line[:200], file=sys.stderr)
            continue
        op = req.get("op")
        if op == "shutdown":
            break
        handler = {
            "convert": convert,
            "separate": separate,
            "cover": cover,
            "reconvert": reconvert,
            "remix": remix,
            "vocalOnly": vocal_only,
            "encode": encode,
            "convertRange": convert_range,
            "peaks": peaks,
            "mixerSpec": mixer_spec,
            "mixerAccomp": mixer_accomp,
            "mixerPhrase": mixer_phrase,
            "restoreRange": restore_range,
            "f0": export_f0,
            "hoarse": measure_hoarse,
            "master": master,
        }.get(op)
        if not handler:
            print("[rvc] 未知指令：%s" % op, file=sys.stderr)
            continue
        try:
            handler(req)
        except Exception as error:
            # 单条指令的未捕获异常不能带走整个常驻进程，回一条失败结果让面板显示原因。
            print("[rvc] 指令 %s 执行异常：%s" % (op, traceback.format_exc()[-1600:]), file=sys.stderr)
            try:
                emit({
                    "type": "result",
                    "id": req.get("id"),
                    "ok": False,
                    "kind": "infer",
                    "error": "RVC worker 内部错误：%s" % _last_line(str(error))[:400],
                })
            except Exception:
                pass
        finally:
            # 整首重跑/切片推理会留下大量已释放但不还给系统的堆；不收缩的话，
            # 反复重跑会把提交内存越推越高，最后连 30 MB 的分配都失败。
            if op != "peaks":
                _release_memory()
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130)
