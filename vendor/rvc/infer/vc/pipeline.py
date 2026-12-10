import os
import traceback
import logging

logger = logging.getLogger(__name__)

from time import time as ttime

import faiss
import librosa
import numpy as np
import parselmouth
import torch
import torch.nn.functional as F
from scipy import signal

from infer.hubert import extract_hubert_features
from infer.vc.f0_edit import merge_edit_override
from tools.cuda_graph import cuda_graph_enabled, run_cuda_graph

bh, ah = signal.butter(N=5, Wn=48, btype="high", fs=16000)

# ── hy2 混合跟踪参数（可用环境变量覆盖；默认值由 25 条宽音域素材 + 音频级复测调出） ──



def _env_str(name, default):
    value = os.environ.get(name)
    return default if value is None else str(value).strip()

def _env_float(name, default):
    try:
        return float(os.environ.get(name, default))
    except (TypeError, ValueError):
        return float(default)


# 保护清辅音的出厂默认值。新参数 0..1 是「保护强度」，越高越保留原特征；
# 旧实现的 protect 实际是「无音高帧的模型特征占比」，0.33 为默认、>=0.5 直接跳过保护。
PROTECT_DEFAULT = 0.33


def _protect_converted_weight(protect):
    """把 0..1 的保护强度映射成无音高帧的模型特征占比。

    以旧默认 0.33 为锚点做分段线性映射，保证：
      0.0  -> 1.0  完全不保护（等于旧版 0.5 的「跳过」）
      0.33 -> 0.33 与旧代码的混合权重一致（模型 33% / 原特征 67%；
                    旧版因 f0 插值从未真正执行到这里，实际输出仍会变）
      1.0  -> 0.0  无音高帧完全用原特征
    区间内单调：保护值越高，模型特征占比越低，保留的原清辅音越多。
    """
    value = float(protect)
    if not np.isfinite(value):
        value = PROTECT_DEFAULT
    value = min(1.0, max(0.0, value))
    # 端点与默认点直接返回常量，避免浮点误差破坏逐样本回归。
    if value == PROTECT_DEFAULT:
        return PROTECT_DEFAULT
    if value <= 0.0:
        return 1.0
    if value >= 1.0:
        return 0.0
    if value < PROTECT_DEFAULT:
        # 0 -> 1，0.33 -> 0.33
        return PROTECT_DEFAULT + (1.0 - PROTECT_DEFAULT) * (
            (PROTECT_DEFAULT - value) / PROTECT_DEFAULT
        )
    return PROTECT_DEFAULT * ((1.0 - value) / (1.0 - PROTECT_DEFAULT))


def _align_protect_mask(uv, n):
    """把清音掩码对齐到当前帧数；短了补 False，长了截断。"""
    mask = np.asarray(uv, dtype=bool).reshape(-1)
    if mask.size < n:
        return np.pad(mask, (0, n - mask.size), constant_values=False)
    return mask[:n]


HY2_MIN_PM_HZ = _env_float("RVC_HY2_MIN_PM_HZ", 600.0)  # pm 低于此频率一律不采信
HY2_RATIO_LO = _env_float("RVC_HY2_RATIO_LO", 1.22)  # pm/rmvpe 下界，约 3.5 半音
HY2_RATIO_HI = _env_float("RVC_HY2_RATIO_HI", 2.4)  # 上界，略高于一个八度
# sw2 反向守卫：SwiftF0 的真实失败方向是往上翻一个八度，此时 pm/swift ≈ 0.5。
# 真倍频帧实测落在 0.45–0.55（中位 0.4944），取 0.4–0.6 留余量；
# pm/swift < 0.30 是 pm 自己掉了八度（不是一个八度关系），天然落在窗口外。
HY2_RATIO_REV_LO = 0.4
HY2_RATIO_REV_HI = 0.6
HY2_MEDIAN = int(_env_float("RVC_HY2_MEDIAN", 5))  # 有声区中值滤波窗（帧，10 ms/帧）
HOP_SWIFT = 256  # SwiftF0 帧移（16 kHz / 256 = 16 ms）


def _sw2_use_pm(f0_p, f0_s):
    """sw2 的 pm 采信掩码：正反两个八度方向都用 pm 纠正。

    正向（pm 比 swift 高 1.22–2.4 倍）沿用 hy2 的掉八度修复；
    反向（pm/swift 0.4–0.6）修 SwiftF0 向上翻一个八度。两个方向都要求 pm >= 600 Hz：
    放开下限后，低音区大量正常的 pm/swift≈0.5 帧会被误改到低八度（实测改错 216 帧）。
    """
    f0_p = np.asarray(f0_p, dtype=np.float64)
    f0_s = np.asarray(f0_s, dtype=np.float64)
    ratio = np.divide(f0_p, np.maximum(f0_s, 1e-9))
    forward = (ratio >= HY2_RATIO_LO) & (ratio <= HY2_RATIO_HI)
    reverse = (ratio >= HY2_RATIO_REV_LO) & (ratio <= HY2_RATIO_REV_HI)
    return (f0_p > 0) & (f0_s > 0) & (f0_p >= HY2_MIN_PM_HZ) & (forward | reverse)


def _cep_blend(f0, f0_c, strength, min_strength=4.0, stab=0.10):
    """用倒谱基频兜底：清音帧补回；与主曲线差一个八度且倒谱自身稳定、主曲线抖动时采信倒谱。"""
    f0 = np.asarray(f0, dtype=np.float64).reshape(-1).copy()
    f0_c = np.asarray(f0_c, dtype=np.float64).reshape(-1)
    strength = np.asarray(strength, dtype=np.float64).reshape(-1)
    n = min(f0.size, f0_c.size, strength.size)
    if n < 8:
        return f0
    f0, f0_c, strength = f0[:n], f0_c[:n], strength[:n]
    good = (f0_c > 0) & (strength >= min_strength)
    f0 = np.where(good & (f0 <= 0), f0_c, f0)
    both = good & (f0 > 0)
    ratio = np.divide(f0_c, np.maximum(f0, 1e-9))
    dis = both & (((ratio > 0.45) & (ratio < 0.56)) | ((ratio > 1.8) & (ratio < 2.2)))
    if dis.any():
        k = 5
        def local_std(a):
            pad = np.pad(a, (k, k), mode="edge")
            return np.std(np.lib.stride_tricks.sliding_window_view(pad, 2 * k + 1), axis=1)
        s_c = local_std(np.log2(np.maximum(f0_c, 1e-9)))
        s_s = local_std(np.log2(np.maximum(f0, 1e-9)))
        f0 = np.where(dis & (s_c < stab) & (s_s > stab), f0_c, f0)
    return f0


def _median_filter_voiced(f0, win):
    """对有声帧做 log 域中值滤波，清音位置保持不变；win<=1 时原样返回。

    向量化实现（与逐帧循环逐值一致）：NaN 表示清音，中位数只取有限值；
    整窗都是清音时输出 0。排序后取中间两个有限值求平均，奇偶窗与 np.median 相同。
    """
    if win <= 1 or f0.size == 0:
        return f0
    half = win // 2
    pad = np.concatenate([np.zeros(half), f0, np.zeros(half)])
    log = np.where(pad > 0, np.log2(np.maximum(pad, 1e-9)), np.nan)
    windows = np.lib.stride_tricks.sliding_window_view(log, win)[: f0.size]
    finite = np.isfinite(windows)
    counts = finite.sum(axis=1)
    filled = np.where(finite, windows, np.inf)
    filled.sort(axis=1)
    out = np.zeros(f0.size, dtype=f0.dtype)
    has = np.nonzero(counts > 0)[0]
    if has.size:
        k = counts[has]
        lo = filled[has, (k - 1) // 2]
        hi = filled[has, k // 2]
        out[has] = 2.0 ** ((lo + hi) * 0.5)
    return out


def _frame_db(x, p_len, sr, hop=160, win=1024):
    """每 10 ms 一格的短时 RMS（dBFS）。"""
    x = np.asarray(x, dtype=np.float64).reshape(-1)
    out = np.full(p_len, -120.0)
    for i in range(p_len):
        a = i * hop
        seg = x[a:a + win]
        if seg.size < 160:
            break
        out[i] = 20.0 * np.log10(np.sqrt(np.mean(seg ** 2) + 1e-12) + 1e-12)
    return out


def _fill_unvoiced(f0, db, max_frames, thresh_db):
    """把有能量但被判清音的短空洞用两端有声帧的 log 插值补上。"""
    if max_frames <= 0 or f0.size == 0:
        return f0
    out = np.asarray(f0, dtype=np.float64).copy()
    i, n = 0, out.size
    while i < n:
        if out[i] > 0:
            i += 1
            continue
        j = i
        while j < n and out[j] <= 0:
            j += 1
        length = j - i
        left = out[i - 1] if i > 0 else 0.0
        right = out[j] if j < n else 0.0
        if 0 < length <= max_frames and left > 0 and right > 0:
            if float(np.mean(db[i:j])) > thresh_db:
                ll, lr = np.log2(left), np.log2(right)
                for k in range(length):
                    w = (k + 1.0) / (length + 1.0)
                    out[i + k] = 2 ** (ll * (1 - w) + lr * w)
        i = j
    return out


def change_rms(data1, sr1, data2, sr2, rate):  # 1是输入音频，2是输出音频,rate是2的占比
    # print(data1.max(),data2.max())
    rms1 = librosa.feature.rms(
        y=data1, frame_length=sr1 // 2 * 2, hop_length=sr1 // 2
    )  # 每半秒一个点
    rms2 = librosa.feature.rms(y=data2, frame_length=sr2 // 2 * 2, hop_length=sr2 // 2)
    rms1 = torch.from_numpy(rms1)
    rms1 = F.interpolate(
        rms1.unsqueeze(0), size=data2.shape[0], mode="linear"
    ).squeeze()
    rms2 = torch.from_numpy(rms2)
    rms2 = F.interpolate(
        rms2.unsqueeze(0), size=data2.shape[0], mode="linear"
    ).squeeze()
    rms2 = torch.max(rms2, torch.zeros_like(rms2) + 1e-6)
    data2 *= (
        torch.pow(rms1, torch.tensor(1 - rate))
        * torch.pow(rms2, torch.tensor(rate - 1))
    ).numpy()
    return data2


class Pipeline(object):
    def __init__(self, tgt_sr, config):
        self.x_pad, self.x_query, self.x_center, self.x_max, self.is_half = (
            config.x_pad,
            config.x_query,
            config.x_center,
            config.x_max,
            config.is_half,
        )
        self.sr = 16000  # hubert输入采样率
        self.window = 160  # 每帧点数
        self.t_pad = self.sr * self.x_pad  # 每条前后pad时间
        self.t_pad_tgt = tgt_sr * self.x_pad
        self.t_pad2 = self.t_pad * 2
        self.t_query = self.sr * self.x_query  # 查询切点前后查询时间
        self.t_center = self.sr * self.x_center  # 查询切点位置
        self.t_max = self.sr * self.x_max  # 免查询时长阈值
        self.device = config.device
        # 音高 coarse 分箱：上游默认 256 bin 覆盖 50–1100 Hz；360 bin 权重载入时由 VC 改写。
        self.f0_bin = 256
        self.f0_max = 1100.0
        self.model_swift = None

    def set_f0_bins(self, f0_bin, f0_max):
        """按权重实际行数设定 coarse 音高分箱；256 bin 权重等价于上游默认行为。"""
        self.f0_bin = max(16, int(f0_bin))
        self.f0_max = float(f0_max) if f0_max and f0_max > 0 else 1100.0

    def _swift_f0_curve(self, x, p_len):
        """SwiftF0（16 ms 帧）映射到本 pipeline 的 10 ms 帧网格；置信度 <0.5 记清音。"""
        if self.model_swift is None:
            from infer.swift_f0 import SwiftF0

            logger.info("Loading swift f0 model")
            self.model_swift = SwiftF0()
        y = np.asarray(x, dtype=np.float32)
        if y.ndim > 1:
            y = y.mean(axis=1)
        # 检测上限跟着权重自己的 f0_max 走（至少覆盖上游 1600）：写死 1600 会让
        # 1700/1900 分箱的权重在 1600 Hz 以上只剩饱和值，和训练侧标签对不上。
        ceiling = max(float(getattr(self, "f0_max", 1100.0) or 1100.0), 1600.0)
        ceiling = _env_float("RVC_F0_SWIFT_MAX", ceiling)
        pitch, confidence = self.model_swift.detect(y, 60.0, ceiling)
        pitch = np.where(np.asarray(confidence) >= 0.5, np.asarray(pitch, dtype=np.float64), 0.0)
        if pitch.size < 2:
            return np.zeros(p_len)
        step = self.window / self.sr  # 0.01 s
        grid = np.arange(p_len) * step
        idx = np.clip(np.rint(grid / (HOP_SWIFT / 16000.0)).astype(int), 0, pitch.size - 1)
        out = pitch[idx]
        out[grid > (pitch.size - 1) * (HOP_SWIFT / 16000.0)] = 0.0
        return out[:p_len]

    def _cep_f0_curve(self, x, p_len):
        """倒谱基频（看谐波间距）：气声/弱周期段比慢速检测稳，用作兜底。

        返回 (f0, strength)：f0 为 Hz（0 = 不可用），strength 为倒谱峰相对强度。
        """
        y = np.asarray(x, dtype=np.float64)
        if y.ndim > 1:
            y = y.mean(axis=1)
        n_fft, hop = 1024, self.window
        need = (p_len - 1) * hop + n_fft
        if y.size < need:
            y = np.pad(y, (0, need - y.size))
        frames = np.lib.stride_tricks.sliding_window_view(y, n_fft)[::hop][:p_len]
        if frames.shape[0] == 0:
            return np.zeros(p_len), np.zeros(p_len)
        win = np.hanning(n_fft)
        spec = np.fft.rfft(frames * win, axis=1)
        logp = np.log(np.abs(spec) ** 2 + 1e-12)
        ceps = np.real(np.fft.ifft(logp, axis=1))
        q = np.arange(ceps.shape[1]) / 16000.0
        band = (q >= 1.0 / 1200.0) & (q <= 1.0 / 60.0)
        cb = ceps[:, band]
        idx = np.argmax(cb, axis=1)
        f0 = np.where(cb.max(axis=1) > 0, 1.0 / q[band][idx], 0.0)
        # 强度：倒谱峰 / 该帧倒谱的标准差，越大越可信
        strength = cb.max(axis=1) / (np.std(ceps, axis=1) + 1e-9)
        out = np.zeros(p_len)
        str_out = np.zeros(p_len)
        n = min(p_len, f0.size)
        out[:n] = f0[:n]
        str_out[:n] = strength[:n]
        return out, str_out

    def get_f0(
        self,
        x,
        p_len,
        f0_up_key,
        f0_method,
        f0_override=None,
    ):
        # 无音高帧掩码：必须在下面的插值之前留下，否则 protect 永远看不到清辅音帧。
        self._last_unvoiced = None
        self._last_f0_forced = 0
        self._last_f0_forced_plan_mask = None
        if f0_method not in ("pm", "rmvpe", "fcpe", "hy2", "swift", "sw2", "none"):
            raise ValueError(f"Unsupported F0 method: {f0_method}")
        time_step = self.window / self.sr * 1000
        f0_min = 50
        f0_max = float(getattr(self, "f0_max", 1100.0) or 1100.0)
        f0_bin = max(16, int(getattr(self, "f0_bin", 256) or 256))
        f0_mel_min = 1127 * np.log(1 + f0_min / 700)
        f0_mel_max = 1127 * np.log(1 + f0_max / 700)
        if f0_method == "none":
            # 「沿用现有曲线」：一个检测器都不跑，只用传入曲线。
            if f0_override is None:
                raise ValueError("f0Method=none 需要传入 f0Curve（沿用现有曲线）")
            f0 = np.zeros(int(p_len), dtype=np.float64)
        elif f0_method in ("swift", "sw2"):
            # SwiftF0 打底（公开基准的语音/单音语料上 F1@50c 较高）；sw2 再叠加 pm 双向八度守卫：
            # 正向（pm 为 swift 的 1.22~2.4 倍）修掉八度，反向（pm/swift 0.4~0.6）修 SwiftF0
            # 往上翻一个八度；两个方向都要求 pm >= 600 Hz，最后做 5 帧（50 ms）中值滤波。
            f0_s = self._swift_f0_curve(x, p_len)
            n = min(len(f0_s), p_len)
            f0_s = np.asarray(f0_s, dtype=np.float64)[:n]
            if f0_method == "sw2":
                f0_p = self.get_f0(x, p_len, 0, "pm")[1]
                n = min(len(f0_s), len(f0_p), p_len)
                f0_s = f0_s[:n]
                f0_p = np.asarray(f0_p, dtype=np.float64)[:n]
                f0_s = np.where(_sw2_use_pm(f0_p, f0_s), f0_p, f0_s)
            if _env_str("RVC_F0_CEP_FALLBACK", "0") not in ("", "0", "off", "false", "no"):
                f0_c, c_str = self._cep_f0_curve(x, f0_s.size)
                f0_s = _cep_blend(f0_s, f0_c, c_str)
            f0 = _median_filter_voiced(f0_s, HY2_MEDIAN)
            fill_ms = _env_float("RVC_F0_FILL_MS", 0)
            if fill_ms > 0:
                db = _frame_db(x, f0.size, 16000)
                f0 = _fill_unvoiced(
                    f0, db, int(fill_ms / 10.0), _env_float("RVC_F0_FILL_DB", -45.0)
                )
        elif f0_method == "hy2":
            # 混合跟踪：rmvpe 打底（中低音稳），只在高音区且呈八度上跳
            # （pm 为 rmvpe 的 1.22~2.4 倍且 >= 600 Hz）时采用 pm。
            # 这样既修掉 rmvpe 的高音掉八度，又避免 pm 在低音/气声段乱跳。
            # 最后对有声区做 5 帧（50 ms）中值滤波，去掉单帧毛刺。
            f0_r = self.get_f0(x, p_len, 0, "rmvpe")[1]
            f0_p = self.get_f0(x, p_len, 0, "pm")[1]
            n = min(len(f0_r), len(f0_p), p_len)
            f0_r = np.asarray(f0_r, dtype=np.float64)[:n]
            f0_p = np.asarray(f0_p, dtype=np.float64)[:n]
            ratio = np.divide(f0_p, np.maximum(f0_r, 1e-9))
            use_pm = (
                (f0_p > 0)
                & (f0_r > 0)
                & (f0_p >= HY2_MIN_PM_HZ)
                & (ratio >= HY2_RATIO_LO)
                & (ratio <= HY2_RATIO_HI)
            )
            f0 = _median_filter_voiced(np.where(use_pm, f0_p, f0_r), HY2_MEDIAN)
        elif f0_method == "pm":
            f0 = (
                parselmouth.Sound(x, self.sr)
                .to_pitch_ac(
                    time_step=time_step / 1000,
                    voicing_threshold=0.6,
                    pitch_floor=f0_min,
                    # 追踪上限只影响 pm 的检测范围（宽音域素材能到 1500 Hz）；
                    # 分箱映射按权重自己的 f0_max 走（256 bin→1100，360 bin→1600）。
                    pitch_ceiling=max(f0_max, 2400),
                )
                .selected_array["frequency"]
            )
            pad_size = (p_len - len(f0) + 1) // 2
            if pad_size > 0 or p_len - len(f0) - pad_size > 0:
                f0 = np.pad(
                    f0, [[pad_size, p_len - len(f0) - pad_size]], mode="constant"
                )
        elif f0_method == "rmvpe":
            if not hasattr(self, "model_rmvpe"):
                from infer.rmvpe import RMVPE

                logger.info(
                    "Loading rmvpe model,%s" % "%s/rmvpe.pt" % os.environ["rmvpe_root"]
                )
                self.model_rmvpe = RMVPE(
                    "%s/rmvpe.pt" % os.environ["rmvpe_root"],
                    is_half=self.is_half,
                    device=self.device,
                )
            f0 = self.model_rmvpe.infer_from_audio(x, thred=0.03)

            if "privateuseone" in str(self.device):  # clean ortruntime memory
                del self.model_rmvpe.model
                del self.model_rmvpe
                logger.info("Cleaning ortruntime memory")
        elif f0_method == "fcpe":
            if not hasattr(self, "model_fcpe"):
                from infer.fcpe import FCPEInfer

                logger.info("Loading fcpe model")
                self.model_fcpe = FCPEInfer(self.device)
            f0 = self.model_fcpe.infer(
                torch.from_numpy(x).unsqueeze(0).float(),
                sr=self.sr,
                decoder_mode="local_argmax",
                threshold=0.006,
            ).squeeze().detach().cpu().numpy()

        # 可选外部 f0（编辑优先）：编辑曲线有值的帧一律采用编辑值，不管新检测怎么判；
        # 新检测只填充编辑曲线没覆盖到的帧。冲突掩码按曲线帧返回，供调用方统计
        # 「编辑有值但新检测判为清音、仍被强制保留」的帧数。
        # f0_override 为 None 时一个分支都不走，输出与原来逐样本一致。
        if f0_override is not None:
            try:
                f0, conflict = merge_edit_override(f0, f0_override)
                # 「不重新追踪」没有新检测，冲突计数没有意义，保持 0。
                if f0_method != "none":
                    self._last_f0_forced_plan_mask = conflict
                    self._last_f0_forced = int(np.sum(conflict))
            except Exception:
                traceback.print_exc()
        try:
            uv = f0 == 0
            # 保留插值前的清音掩码：RVC 的 protect 就是靠它把无音高帧拉回原特征。
            self._last_unvoiced = np.asarray(uv, dtype=bool).copy()
            if np.any(~uv):
                f0[uv] = np.interp(np.where(uv)[0], np.where(~uv)[0], f0[~uv])
            # 整段都无音高帧时没有插值基准；保持 0，不要让 np.interp 在空数组上报错。
        except Exception:
            traceback.print_exc()
        f0 *= pow(2, f0_up_key / 12)
        f0bak = f0.copy()
        f0_mel = 1127 * np.log(1 + f0 / 700)
        f0_mel[f0_mel > 0] = (f0_mel[f0_mel > 0] - f0_mel_min) * (f0_bin - 2) / (
            f0_mel_max - f0_mel_min
        ) + 1
        f0_mel[f0_mel <= 1] = 1
        f0_mel[f0_mel > f0_bin - 1] = f0_bin - 1
        f0_coarse = np.rint(f0_mel).astype(np.int32)
        return f0_coarse, f0bak  # 1-0

    def vc(
        self,
        model,
        net_g,
        sid,
        audio0,
        pitch,
        pitchf,
        times,
        index,
        index_vectors,
        index_rate,
        version,
        protect,
        uv=None,
    ):
        feats = torch.from_numpy(audio0)
        if self.is_half:
            feats = feats.half()
        else:
            feats = feats.float()
        if feats.dim() == 2:  # double channels
            feats = feats.mean(-1)
        assert feats.dim() == 1, feats.dim()
        feats = feats.view(1, -1)
        padding_mask = torch.BoolTensor(feats.shape).to(self.device).fill_(False)

        t0 = ttime()
        with torch.no_grad():
            feats = extract_hubert_features(
                model,
                feats.to(self.device),
                version,
                padding_mask=padding_mask,
            )
        if pitch is not None and pitchf is not None:
            feats0 = feats.clone()
        if (
            not isinstance(index, type(None))
            and not isinstance(index_vectors, type(None))
            and index_rate != 0
        ):
            npy = feats[0].cpu().numpy()
            if self.is_half:
                npy = npy.astype("float32")

            score, ix = index.search(npy, k=8)
            weight = np.square(1 / score)
            weight /= weight.sum(axis=1, keepdims=True)
            npy = np.sum(index_vectors[ix] * np.expand_dims(weight, axis=2), axis=1)

            if self.is_half:
                npy = npy.astype("float16")
            feats = (
                torch.from_numpy(npy).unsqueeze(0).to(self.device) * index_rate
                + (1 - index_rate) * feats
            )

        feats = F.interpolate(feats.permute(0, 2, 1), scale_factor=2).permute(0, 2, 1)
        if pitch is not None and pitchf is not None:
            feats0 = F.interpolate(feats0.permute(0, 2, 1), scale_factor=2).permute(
                0, 2, 1
            )
        t1 = ttime()
        p_len = audio0.shape[0] // self.window
        if feats.shape[1] < p_len:
            p_len = feats.shape[1]
            if pitch is not None and pitchf is not None:
                pitch = pitch[:, :p_len]
                pitchf = pitchf[:, :p_len]

        if pitch is not None and pitchf is not None:
            protect_weight = _protect_converted_weight(protect)
            pitchff = pitchf.clone()
            pitchff[pitchf > 0] = 1
            if uv is None:
                # 兼容旧调用：没有保留清音掩码时退回按 pitchf 的 0 值判断。
                pitchff[pitchf < 1] = protect_weight
            else:
                mask = _align_protect_mask(uv, pitchf.shape[1])
                pitchff = pitchff.masked_fill(
                    torch.from_numpy(mask).to(pitchf.device).unsqueeze(0),
                    protect_weight,
                )
            pitchff = pitchff.unsqueeze(-1)
            feats = feats * pitchff + feats0 * (1 - pitchff)
            feats = feats.to(feats0.dtype)
        p_len = torch.tensor([p_len], device=self.device).long()
        with torch.no_grad():
            hasp = pitch is not None and pitchf is not None
            if hasp:
                synthesized = run_cuda_graph(
                    net_g,
                    "rvc-synth-f0",
                    lambda phone, lengths, coarse, continuous, speaker: net_g.infer(
                        phone, lengths, coarse, continuous, speaker
                    )[0],
                    feats,
                    p_len,
                    pitch,
                    pitchf,
                    sid,
                )
            else:
                synthesized = run_cuda_graph(
                    net_g,
                    "rvc-synth-no-f0",
                    lambda phone, lengths, speaker: net_g.infer(
                        phone, lengths, speaker
                    )[0],
                    feats,
                    p_len,
                    sid,
                )
            audio1 = synthesized[0, 0].data.cpu().float().numpy()
            del hasp, synthesized
        del feats, p_len, padding_mask
        if torch.cuda.is_available() and not cuda_graph_enabled(self.device):
            torch.cuda.empty_cache()
        t2 = ttime()
        times[0] += t1 - t0
        times[2] += t2 - t1
        return audio1

    def pipeline(
        self,
        model,
        net_g,
        sid,
        audio,
        times,
        f0_up_key,
        f0_method,
        file_index,
        index_rate,
        if_f0,
        tgt_sr,
        resample_sr,
        rms_mix_rate,
        version,
        protect,
        f0_override=None,
    ):
        if (
            file_index != ""
            and os.path.exists(file_index)
            and index_rate != 0
        ):
            try:
                index = faiss.read_index(file_index)
                index_vectors = index.reconstruct_n(0, index.ntotal)
            except:
                traceback.print_exc()
                index = index_vectors = None
        else:
            index = index_vectors = None
        audio = signal.filtfilt(bh, ah, audio)
        audio_pad = np.pad(audio, (self.window // 2, self.window // 2), mode="reflect")
        opt_ts = []
        if audio_pad.shape[0] > self.t_max:
            audio_sum = np.zeros_like(audio)
            for i in range(self.window):
                audio_sum += np.abs(audio_pad[i : i - self.window])
            for t in range(self.t_center, audio.shape[0], self.t_center):
                opt_ts.append(
                    t
                    - self.t_query
                    + np.where(
                        audio_sum[t - self.t_query : t + self.t_query]
                        == audio_sum[t - self.t_query : t + self.t_query].min()
                    )[0][0]
                )
        s = 0
        audio_opt = []
        t = None
        t1 = ttime()
        audio_pad = np.pad(audio, (self.t_pad, self.t_pad), mode="reflect")
        p_len = audio_pad.shape[0] // self.window
        sid = torch.tensor(sid, device=self.device).unsqueeze(0).long()
        pitch, pitchf = None, None
        uv = None
        if if_f0 == 1:
            pitch, pitchf = self.get_f0(
                audio_pad,
                p_len,
                f0_up_key,
                f0_method,
                f0_override=f0_override,
            )
            pitch = pitch[:p_len]
            pitchf = pitchf[:p_len]
            pitchf = pitchf.astype(np.float32)
            uv = getattr(self, "_last_unvoiced", None)
            if uv is not None:
                uv = np.asarray(uv, dtype=bool).reshape(-1)[:p_len]
            pitch = torch.tensor(pitch, device=self.device).unsqueeze(0).long()
            pitchf = torch.tensor(pitchf, device=self.device).unsqueeze(0).float()
        t2 = ttime()
        times[1] += t2 - t1
        for t in opt_ts:
            t = t // self.window * self.window
            if if_f0 == 1:
                audio_opt.append(
                    self.vc(
                        model,
                        net_g,
                        sid,
                        audio_pad[s : t + self.t_pad2 + self.window],
                        pitch[:, s // self.window : (t + self.t_pad2) // self.window],
                        pitchf[:, s // self.window : (t + self.t_pad2) // self.window],
                        times,
                        index,
                        index_vectors,
                        index_rate,
                        version,
                        protect,
                        uv[s // self.window : (t + self.t_pad2) // self.window]
                        if uv is not None
                        else None,
                    )[self.t_pad_tgt : -self.t_pad_tgt]
                )
            else:
                audio_opt.append(
                    self.vc(
                        model,
                        net_g,
                        sid,
                        audio_pad[s : t + self.t_pad2 + self.window],
                        None,
                        None,
                        times,
                        index,
                        index_vectors,
                        index_rate,
                        version,
                        protect,
                    )[self.t_pad_tgt : -self.t_pad_tgt]
                )
            s = t
        if if_f0 == 1:
            audio_opt.append(
                self.vc(
                    model,
                    net_g,
                    sid,
                    audio_pad[t:],
                    pitch[:, t // self.window :] if t is not None else pitch,
                    pitchf[:, t // self.window :] if t is not None else pitchf,
                    times,
                    index,
                    index_vectors,
                    index_rate,
                    version,
                    protect,
                    uv[t // self.window :] if (uv is not None and t is not None) else uv,
                )[self.t_pad_tgt : -self.t_pad_tgt]
            )
        else:
            audio_opt.append(
                self.vc(
                    model,
                    net_g,
                    sid,
                    audio_pad[t:],
                    None,
                    None,
                    times,
                    index,
                    index_vectors,
                    index_rate,
                    version,
                    protect,
                )[self.t_pad_tgt : -self.t_pad_tgt]
            )
        audio_opt = np.concatenate(audio_opt)
        if rms_mix_rate != 1:
            audio_opt = change_rms(audio, 16000, audio_opt, tgt_sr, rms_mix_rate)
        if tgt_sr != resample_sr >= 16000:
            audio_opt = librosa.resample(
                audio_opt, orig_sr=tgt_sr, target_sr=resample_sr
            )
        audio_max = np.abs(audio_opt).max() / 0.99
        max_int16 = 32768
        if audio_max > 1:
            max_int16 /= audio_max
        audio_opt = (audio_opt * max_int16).astype(np.int16)
        del pitch, pitchf, sid
        if torch.cuda.is_available() and not cuda_graph_enabled(self.device):
            torch.cuda.empty_cache()
        return audio_opt
