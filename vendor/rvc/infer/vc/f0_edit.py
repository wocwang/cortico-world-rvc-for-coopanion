"""编辑曲线与检测结果的合并：编辑优先。

面板保存的编辑曲线（10 ms 一帧，Hz，0 = 清音）只在其有值的帧上覆盖检测结果；
检测结果只填充编辑曲线没覆盖到的帧。因此新检测把某帧判成清音时，用户在那一帧
的编辑仍然保留，不会被清音抹掉。

`merge_edit_override` 同时返回冲突掩码：编辑曲线有值、但新检测判为清音的帧。
只依赖 numpy，方便单测直接加载本文件。
"""

import numpy as np


def merge_edit_override(detected, curve):
    """按帧对齐后合并编辑曲线与检测曲线。

    返回 `(merged, conflict)`：
    - `merged`：编辑曲线有值（>0）的帧用编辑值，其余帧保留检测值。
    - `conflict`：与 `curve` 等长的布尔数组，True = 该帧编辑有值但新检测判为清音。
      曲线为空或完全对不上时返回空数组。
    """
    f0 = np.asarray(detected, dtype=np.float64).reshape(-1)
    plan = np.asarray(curve, dtype=np.float64).reshape(-1)
    merged = f0.copy()
    if f0.size == 0 or plan.size == 0:
        return merged, np.zeros(0, dtype=bool)

    # 与上游 Applio 一致：曲线按帧居中贴到检测曲线上，两头允许检测更长。
    pad = max(0, (f0.size - plan.size) // 2)
    count = min(plan.size, f0.size - pad)
    if count <= 0:
        return merged, np.zeros(0, dtype=bool)

    full = np.zeros(f0.size, dtype=np.float64)
    full[pad:pad + count] = plan[:count]
    conflict = (full > 0) & (f0 <= 0)
    merged = np.where(full > 0, full, f0)
    return merged, conflict[pad:pad + count]
