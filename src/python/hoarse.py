"""自动定调用的沙哑度表与 HNR 测量。

表的口径沿用 dsh-singinglab 的 `assets/sing/prepare.py`：
- 从 MIDI 42（F#2）起，每个半音一格；比表低按第一格、比表高按最后一格。
- 一格的沙哑度 = 这个音上 Praat HNR < 10 dB 的帧占比（只看有声帧）。
- 定调时去掉整首歌最高、最低各 5% 的音，再对 −12..+19 个候选移调求平均沙哑度。

这个模块只放纯计算，worker.py 负责载入模型、跑 RVC、落盘。
"""

from __future__ import annotations

import math

HOARSE_FROM = 42
HOARSE_LEN = 44
HNR_THRESHOLD_DB = 10.0
EDGE_PERCENT = 5.0
NEAR_SCORE = 0.01
KEY_MIN = -12
KEY_MAX = 19

# 没有本机音色表时的兜底：dsh-singinglab 里 plain200 的实测值。
HOARSE_DEFAULT = (
    0.68, 0.73, 0.68, 0.74, 0.57, 0.56, 0.39, 0.34, 0.24, 0.19, 0.24,
    0.14, 0.16, 0.14, 0.14, 0.17, 0.10, 0.08, 0.07, 0.08, 0.05, 0.05,
    0.05, 0.05, 0.04, 0.04, 0.04, 0.05, 0.03, 0.03, 0.04, 0.03, 0.04,
    0.07, 0.06, 0.28, 0.56, 0.83, 0.97, 0.98, 1.0, 0.99, 1.0, 1.0,
)


def _clean_table(table) -> list[float]:
    """把外部传入的表收成 44 个 0..1 的数；长度不对就用兜底表。"""
    try:
        values = [float(v) for v in table]
    except (TypeError, ValueError):
        return list(HOARSE_DEFAULT)
    if len(values) != HOARSE_LEN:
        return list(HOARSE_DEFAULT)
    if not all(math.isfinite(v) for v in values):
        return list(HOARSE_DEFAULT)
    return [min(1.0, max(0.0, v)) for v in values]


def choose_key(f0, table=None) -> dict:
    """按沙哑度表选整首移动的半音数。

    返回 `{key, medianHz, score, scores, notes}`；没有可测音高时 key=0。
    """
    import numpy as np

    values = _clean_table(table if table is not None else HOARSE_DEFAULT)
    sung = np.asarray(f0, dtype=np.float64)
    sung = sung[np.isfinite(sung) & (sung > 0)]
    if not sung.size:
        return {"key": 0, "medianHz": 0.0, "score": None, "scores": {}, "notes": 0}

    notes = 12.0 * np.log2(sung / 440.0) + 69.0
    lo, hi = np.percentile(notes, [EDGE_PERCENT, 100.0 - EDGE_PERCENT])
    body = notes[(notes >= lo) & (notes <= hi)]
    if not body.size:
        body = notes
    rounded = np.round(body).astype(int)
    arr = np.asarray(values, dtype=np.float64)
    scores = {}
    for key in range(KEY_MIN, KEY_MAX + 1):
        cells = np.clip(rounded + key - HOARSE_FROM, 0, len(arr) - 1)
        scores[key] = float(arr[cells].mean())
    best = min(scores.values())
    # 差不到 NEAR 的算一样好，选离原调最近的；Python 的 min 在同样近时先遇到负数。
    key = min((k for k in range(KEY_MIN, KEY_MAX + 1) if scores[k] <= best + NEAR_SCORE), key=abs)
    return {
        "key": int(key),
        "medianHz": float(np.median(sung)),
        "score": round(float(scores[key]), 4),
        "scores": {str(k): round(float(v), 4) for k, v in scores.items()},
        "notes": int(rounded.size),
    }


def backing_shift(key: int) -> int:
    """伴奏只移不到八度的那部分，挑移得少的方向（+17 → +5，+19 → -5，-3 → -3）。"""
    return (int(key) + 6) % 12 - 6


def fill_table(samples, hoarse_counts, min_samples: int = 20) -> tuple[list[float], list[int]]:
    """把每格 HNR<10 的占比算成表；样本太少的格用最近的可靠格补。

    返回 (table, 实际使用的样本数)。
    """
    import numpy as np

    counts = np.asarray(samples, dtype=np.float64)
    bad = np.asarray(hoarse_counts, dtype=np.float64)
    if counts.size != HOARSE_LEN or bad.size != HOARSE_LEN:
        raise ValueError("沙哑度统计长度应为 %d" % HOARSE_LEN)
    usable = counts >= max(1, int(min_samples))
    raw = np.divide(bad, counts, out=np.full(HOARSE_LEN, np.nan), where=counts > 0)
    table = np.zeros(HOARSE_LEN, dtype=np.float64)
    used = np.zeros(HOARSE_LEN, dtype=np.int64)
    if not usable.any():
        usable = counts > 0
    good = np.flatnonzero(usable)
    if not good.size:
        return list(HOARSE_DEFAULT), [0] * HOARSE_LEN
    for index in range(HOARSE_LEN):
        if usable[index]:
            table[index] = raw[index]
            used[index] = int(counts[index])
        else:
            nearest = int(good[np.argmin(np.abs(good - index))])
            table[index] = raw[nearest]
            used[index] = int(counts[nearest])
    return [round(float(min(1.0, max(0.0, value))), 4) for value in table], [int(v) for v in used]


def measure_hnr(wave, sample_rate: int, threshold_db: float = HNR_THRESHOLD_DB) -> tuple[list[int], list[int], int]:
    """量一段已转换音频：每个 MIDI 格的总帧数、HNR<10 帧数、有声帧总数。

    只看 Praat 判为有声（pitch > 0）且 HNR 有效的帧，避免静音段把整张表推高。
    """
    import numpy as np
    import parselmouth

    y = np.asarray(wave, dtype=np.float64)
    if y.ndim > 1:
        y = y.mean(axis=1)
    y = np.nan_to_num(y, nan=0.0, posinf=0.0, neginf=0.0)
    if y.size < 64 or sample_rate <= 0:
        return [0] * HOARSE_LEN, [0] * HOARSE_LEN, 0

    sound = parselmouth.Sound(y, float(sample_rate))
    harmonicity = sound.to_harmonicity_cc(time_step=0.01, minimum_pitch=50.0, silence_threshold=0.1)
    pitch = sound.to_pitch_cc(time_step=0.01, pitch_floor=50.0, pitch_ceiling=2000.0)
    hnr = np.asarray(harmonicity.values, dtype=np.float64).reshape(-1)
    frames = min(hnr.size, int(pitch.get_number_of_frames()))
    counts = [0] * HOARSE_LEN
    hoarse = [0] * HOARSE_LEN
    voiced = 0
    for index in range(frames):
        hz = float(pitch.get_value_in_frame(index))
        value = float(hnr[index])
        if not math.isfinite(hz) or hz <= 0:
            continue
        if not math.isfinite(value) or value <= -100.0:
            continue
        midi = int(round(12.0 * math.log2(hz / 440.0) + 69.0))
        if midi < HOARSE_FROM or midi >= HOARSE_FROM + HOARSE_LEN:
            continue
        cell = midi - HOARSE_FROM
        counts[cell] += 1
        voiced += 1
        if value < threshold_db:
            hoarse[cell] += 1
    return counts, hoarse, voiced
