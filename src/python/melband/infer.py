"""Mel-Band RoFormer 推理（KimberleyJSN 的 MIT 权重）。

只依赖运行时已有的 torch / numpy / librosa，不引入新的 pip 包。
Mel-Band 结构 vendored 自 KimberleyJensen/Mel-Band-Roformer-Vocal-Model（MIT）；
拆主唱用的 BS-RoFormer 复用同一套 BandSplit / MaskEstimator / Transformer，
按 anvuew/karaoke_bs_roformer（GPL-3.0）的 62 带配置推理。
"""
import numpy as np
import torch
import torch.nn as nn

from .model import BSRoformer, MelBandRoformer

SAMPLE_RATE = 44100
CHUNK_SIZE = 352800  # 8 秒 @ 44.1 kHz，训练时同款
NUM_OVERLAP = 2

CONFIG = dict(
    dim=384,
    depth=6,
    stereo=True,
    num_stems=1,
    time_transformer_depth=1,
    freq_transformer_depth=1,
    num_bands=60,
    dim_head=64,
    heads=8,
    attn_dropout=0,
    ff_dropout=0,
    flash_attn=True,
    dim_freqs_in=1025,
    sample_rate=SAMPLE_RATE,
    stft_n_fft=2048,
    stft_hop_length=441,
    stft_win_length=2048,
    stft_normalized=False,
    mask_estimator_depth=2,
    multi_stft_resolution_loss_weight=1.0,
    multi_stft_resolutions_window_sizes=(4096, 2048, 1024, 512, 256),
    multi_stft_hop_size=147,
    multi_stft_normalized=False,
)


def _windowing_array(size: int, fade: int, device) -> torch.Tensor:
    fadein = torch.linspace(0, 1, fade)
    fadeout = torch.linspace(1, 0, fade)
    window = torch.ones(size)
    window[-fade:] *= fadeout
    window[:fade] *= fadein
    return window.to(device)


def _demix(
        model: nn.Module,
        mix: torch.Tensor,
        device,
        chunk_size: int = CHUNK_SIZE,
        step: int = CHUNK_SIZE // NUM_OVERLAP,
        fade: int = None,
) -> np.ndarray:
    """滑窗推理并做加权拼接；mix 是 CPU 上的 [2, n]，返回同形状的 vocals。

    逐块 H2D/D2H，加权累加留在 CPU，避免在 GPU 上常驻整曲混音与累加张量。
    """
    chunk = chunk_size
    fade = chunk // 10 if fade is None else fade
    border = chunk - step

    if mix.shape[1] > 2 * border and border > 0:
        mix = nn.functional.pad(mix, (border, border), mode="reflect")

    windowing = _windowing_array(chunk, fade, "cpu")
    total = mix.shape[1]
    result = torch.zeros((1, 2, total), dtype=torch.float32)
    counter = torch.zeros((1, 2, total), dtype=torch.float32)

    with torch.inference_mode():
        i = 0
        while i < total:
            part = mix[:, i:i + chunk]
            length = part.shape[-1]
            if length < chunk:
                if length > chunk // 2 + 1:
                    part = nn.functional.pad(part, (0, chunk - length), mode="reflect")
                else:
                    part = nn.functional.pad(part, (0, chunk - length, 0, 0), mode="constant", value=0)

            with torch.autocast("cuda", dtype=torch.float16):
                out = model(part.unsqueeze(0).to(device))[0]
            out = out.cpu().float()

            window = windowing.clone()
            if i == 0:
                window[:fade] = 1
            elif i + chunk >= total:
                window[-fade:] = 1

            result[..., i:i + length] += out[..., :length] * window[..., :length]
            counter[..., i:i + length] += window[..., :length]
            i += step

    sources = (result / counter).numpy()
    np.nan_to_num(sources, copy=False, nan=0.0)
    if mix.shape[1] > 2 * border and border > 0:
        sources = sources[..., border:-border]
    return sources[0]


class MelBandSeparator:
    """和 MdxSeparator 一样提供 `separate(mix) -> (vocals, inst)`，mix 是 [2, n]。"""

    def __init__(self, model_path: str):
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA 不可用")
        free, _total = torch.cuda.mem_get_info()
        # 逐块推理 + Linear fp16 后整首（约 2 分 14 秒）峰值约 1.1 GB（模型常驻约 0.45 GB）：
        # 留一点余量，低于 3 GB 直接回退。
        if free < 3 * 1024 ** 3:
            raise RuntimeError("显存不足（可用 %.1f GB，需要约 3 GB）" % (free / 1024 ** 3))

        self.device = torch.device("cuda")
        self.model = MelBandRoformer(**CONFIG)
        state = torch.load(model_path, map_location="cpu", weights_only=True)
        self.model.load_state_dict(state)
        # 冻结参数并只把 Linear 权重/偏置存成 fp16：前向走 autocast 时不再为 fp32 权重
        # 生成第二份 fp16 缓存，也省掉每次 matmul 的权重重转。
        self.model.requires_grad_(False)
        for module in self.model.modules():
            if isinstance(module, nn.Linear):
                module.half()
        self.model.to(self.device).eval()
        torch.backends.cudnn.benchmark = True
        self.provider = "CUDA"

    def separate(self, mix: np.ndarray):
        source = np.ascontiguousarray(mix, dtype=np.float32)
        tensor = torch.from_numpy(source)
        vocals = _demix(self.model, tensor, self.device)
        instrumental = source - vocals
        return vocals, instrumental


# anvuew/karaoke_bs_roformer：BS-RoFormer，62 个显式分带，单输出（lead），
# back 由输入减 lead 得到，和上面 Mel-Band 的 vocals/inst 拆分方式一致。
KARAOKE_FREQS_PER_BANDS = (
    (2,) * 24 + (4,) * 12 + (12,) * 8 + (24,) * 8 + (48,) * 8 + (128, 129)
)
KARAOKE_CONFIG = dict(
    dim=256,
    depth=12,
    stereo=True,
    num_stems=1,
    time_transformer_depth=1,
    freq_transformer_depth=1,
    freqs_per_bands=KARAOKE_FREQS_PER_BANDS,
    dim_head=64,
    heads=8,
    attn_dropout=0,
    ff_dropout=0,
    flash_attn=True,
    stft_n_fft=2048,
    stft_hop_length=512,
    stft_win_length=2048,
    stft_normalized=False,
    mask_estimator_depth=1,
)
KARAOKE_CHUNK_SIZE = 640000  # yaml 的 training.chunk_size
KARAOKE_OVERLAP_SIZE = 32000  # yaml 的 inference.overlap_size


# anvuew/dereverb_mel_band_roformer 的 BS-RoFormer 版（去混响）：同样是 62 个显式分带，
# 单输出（noreverb）。yaml 的 audio.hop_length 不参与模型，实际用 model.stft_hop_length=512，
# 与 karaoke 一致；yaml 的 mask_estimator_depth=2 与权重实际布局不符，按 1 加载。
DEREVERB_CONFIG = dict(
    dim=256,
    depth=12,
    stereo=True,
    num_stems=1,
    time_transformer_depth=1,
    freq_transformer_depth=1,
    freqs_per_bands=KARAOKE_FREQS_PER_BANDS,
    dim_head=64,
    heads=8,
    attn_dropout=0,
    ff_dropout=0,
    flash_attn=True,
    stft_n_fft=2048,
    stft_hop_length=512,
    stft_win_length=2048,
    stft_normalized=False,
    # yaml 写 2，但 anvuew 的权重实际是 MLP 只有一层（与 karaoke 同一套布局），用 1 才能对上。
    mask_estimator_depth=1,
)
DEREVERB_CHUNK_SIZE = 448000  # yaml 的 audio.chunk_size
DEREVERB_OVERLAP_SIZE = 22400  # yaml 的 inference.overlap_size
DEREVERB_STRENGTH_DEFAULT = 0.6


class DereverbSeparator:
    """去混响：BS-RoFormer 输出「干声」估计，再按强度做 dry/wet 混合。

    `separate(mix, strength)` 返回 [2, n]：`strength=0` 原样返回（不下模型），
    `strength=1` 全量替换成模型估计；默认 0.6 保留一部分房间声，避免削掉气声和尾音。
    """

    def __init__(self, model_path: str):
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA 不可用")
        free, _total = torch.cuda.mem_get_info()
        # 实测整首峰值约 1.3–1.6 GB；按需求留到 2 GB，低于就回退。
        if free < 2 * 1024 ** 3:
            raise RuntimeError("显存不足（可用 %.1f GB，需要约 2 GB）" % (free / 1024 ** 3))

        self.device = torch.device("cuda")
        self.model = BSRoformer(**DEREVERB_CONFIG)
        state = torch.load(model_path, map_location="cpu", weights_only=True)
        self.model.load_state_dict(state)
        self.model.to(self.device).eval()
        torch.backends.cudnn.benchmark = True
        self.provider = "CUDA"

    def separate(self, mix: np.ndarray, strength: float = DEREVERB_STRENGTH_DEFAULT):
        source = np.ascontiguousarray(mix, dtype=np.float32)
        amount = min(1.0, max(0.0, float(strength)))
        if amount <= 0.0:
            return source.copy()
        tensor = torch.from_numpy(source)
        dry = _demix(
            self.model,
            tensor,
            self.device,
            chunk_size=DEREVERB_CHUNK_SIZE,
            step=DEREVERB_CHUNK_SIZE - DEREVERB_OVERLAP_SIZE,
            fade=min(DEREVERB_CHUNK_SIZE // 10, DEREVERB_OVERLAP_SIZE),
        )
        # 长度以输入为准；模型偶尔会因滑窗补零多出几个样本，裁掉或补零都保持逐样本对齐。
        n = source.shape[1]
        if dry.shape[1] >= n:
            dry = dry[:, :n]
        else:
            dry = np.pad(dry, ((0, 0), (0, n - dry.shape[1])))
        np.nan_to_num(dry, copy=False, nan=0.0)
        if amount >= 1.0:
            return dry.astype(np.float32, copy=False)
        return (source * (1.0 - amount) + dry * amount).astype(np.float32, copy=False)


class KaraokeSeparator:
    """把 vocals 拆成 lead / back，接口与 MelBandSeparator 一致：separate(mix) -> (lead, back)。"""

    def __init__(self, model_path: str):
        if not torch.cuda.is_available():
            raise RuntimeError("CUDA 不可用")
        free, _total = torch.cuda.mem_get_info()
        # 实测整首约 1.3 GB 峰值，低于 2 GB 直接回退。
        if free < 2 * 1024 ** 3:
            raise RuntimeError("显存不足（可用 %.1f GB，需要约 2 GB）" % (free / 1024 ** 3))

        self.device = torch.device("cuda")
        self.model = BSRoformer(**KARAOKE_CONFIG)
        state = torch.load(model_path, map_location="cpu", weights_only=True)
        self.model.load_state_dict(state)
        self.model.to(self.device).eval()
        torch.backends.cudnn.benchmark = True
        self.provider = "CUDA"

    def separate(self, mix: np.ndarray):
        source = np.ascontiguousarray(mix, dtype=np.float32)
        tensor = torch.from_numpy(source)
        lead = _demix(
            self.model,
            tensor,
            self.device,
            chunk_size=KARAOKE_CHUNK_SIZE,
            step=KARAOKE_CHUNK_SIZE - KARAOKE_OVERLAP_SIZE,
            fade=min(KARAOKE_CHUNK_SIZE // 10, KARAOKE_OVERLAP_SIZE),
        )
        back = source - lead
        return lead, back
