# RVC 扩展改进建议（针对 `cortico-world-rvc-for-coopanion`）

> 日期：2026-12-26（按 **v0.7.1** 复核）｜ 核查对象：GitHub 公开仓库 `wocwang/cortico-world-rvc-for-coopanion` v0.7.1（2026-12-26）
> 配套文档：训练侧见《RVC权重训练提升建议.md》；模型生态与迁移排名见《AI翻唱-音色与唱法联合建模方案调研.md》第 8–10 节。
> **0.7.0 / 0.7.1 复核结论**：这两版是「全屏浏览器调音台正式版」及快捷键 / 无障碍 / 触屏补全；`src/catalog.ts`、`src/voices.ts`、`src/config.ts`、`src/python/melband/infer.py` 与 0.6.1 逐字节相同，`F0_METHODS` 与 `UPSTREAM_COMMIT = 81eed5e` 未变，**本文所有模型 / 分离 / F0 / 元数据方面的缺口结论仍成立**。变化的是版本号、测试基线（37 文件 596 通过 / 2 跳过）与「已实现能力」清单。

---

## 0. 结论先行：现在的模型要不要换？

**不换。** 继续以 **RVC v2 40k** 作为唯一推理引擎，不替换成 DDSP-SVC 6.3 或 So-VITS-SVC 4.1。需要补的是**可选能力**，不是换底座：

| 层次 | 当前 | 判断 | 理由 |
|---|---|---|---|
| **推理引擎模型** | RVC v2 40k（上游 `81eed5e`） | **保留** | 与 `rvc_training` 的 25 min 训练集、`sw2` 标签、1700 Hz 分箱、§10 验收体系完全配套；DDSP/sov 仍是 SVC，唱法依旧继承推理源，换引擎治不了「唱法与目标音色不匹配」 |
| **内容编码器（HuBERT）** | 英文 ContentVec `hubert_base`（189 MB） | **默认不换，加可选档** | 训练与推理必须同一 embedder；现有权重偷换 `chinese-hubert-base` 必糊。等训练侧产出中文 HuBERT 权重后，按元数据切换 |
| **内置示例音色「小肥鱼」** | `daifeiyu`，29.46 min 日语合成干音自训 | **保留，但标明边界** | 适合开箱试玩；中文正经翻唱请用 `rvc_training` 的中文权重（`manman01_e30` / `chunkun01_e10` / `lanyu02_e50`），音色页标清语言与素材来源 |
| **上游代码版本** | `81eed5e`（2.2 时代） | **可评估升到 2.3.260718** | 拿 FCPE、PyMSS、效果修复；基础模型不变、权重通用，但须先跑全量测试 + 真实冒烟 |

> 补充：RVC 官方 `2.3.260718`（2026-07-21 发布）明确写「基础模型不变，用现有微调模型在新版代码下重新推理，均有可能效果会有提升」。所以「不换模型」也包括：**旧 `.pth` + 新代码重跑一遍**本身是零成本可试的改善，不是换音色。

### 0.1 RVC 2.3.260718 专节：什么时候出的、提升了什么

- **发布时间**：GitHub Release `2.3.260718` 发布于 **2026-07-21 02:28 UTC**（北京时间 7 月 21 日 10:28），tag commit `8f2fdbf`（tag 日期 7/20，离线整合包文件名 `RVC20260718Nvidia.7z`）；changelog 分 **2026-07-18** 与 **2026-07-23** 两批。上一版 `2.2.231006` 的功能更新停在 2023-10-06，**时隔近两年**。
- **对效果有直接影响的更新**：
  1. **基础模型不变 + 若干影响效果的修复**：官方明确写「使用现有微调模型更新整合包/代码包版本重新推理，或者使用新版本重新训练再推理，均有可能效果会有提升」→ **现有权重完全通用**，且旧权重在新代码下重跑即可能改善。
  2. **支持 FCPE 音高提取算法** → 对应本文件 P0-2。
  3. **人声与伴奏分离后端由 UVR5 更换为 PyMSS**，支持推理时中断（官方称更好分离能显著提高推理效果）。
  4. **实时变声 GUI 支持 CUDA Graph 加速**：延时最高 **4.7×**（4090D 实测），显存相对降 **20–30%**；另修实时降噪与 CUDA Graph 冲突。
  5. **输入音频读取与重采样优先走 GPU**，降低 CPU 占用。
- **工程与易用性更新**：降低网页使用难度（输入无需手填路径、自动检测匹配 index、保存小模型后自动刷新列表）、特征提取/训练/索引可中途掐断续跑、GPU 自动识别推理模式与精度、单卡训练不用 DDP、网页自动探寻可用端口、修复 pyworld/fairseq/matplotlib/pyav/onnxruntime-gpu 依赖与编码问题、修 Windows 训练进程 libuv 兼容。
- **发行包**：N 卡 `<50x0` / `>=50x0`、AMD/Intel 完整包，以及实时变声 VST2/VST3 插件。
- **本扩展的落点**：当前钉 `81eed5e`（2.2 系列），拿不到上述能力。两条路径——**短期**单独补 FCPE（P0-2），**中期**评估升 `2.3.260718`（P1-3，需先过全量测试与真实冒烟）。

### 0.2 什么时候才真的需要换模型：零成本对照判据

大报告 §5 P0 给出的判据应保留为「是否换模型」的门槛，不要凭体感直接换引擎：

拿同一段干净干声，分别跑 ① 现有 RVC；② SoulX-Singer-SVC 零样本（Apache-2.0，≥6 GB 卡，Q8_0）；③ Seed-VC 44k f0 档（`--f0-condition True`，50–100 步）。
- 若 ②③ 的咬字、气声、颤音明显更贴，但唱法仍跟着源走 → 属「诉求 A」（细节被抹平），优先补上游分离 + FCPE + 唱法多样性训练，**仍不必换主引擎**；
- 若 ②③ 也继承原唱的错误唱法 → 属「诉求 B」（要搬唱法），SVC 全系都做不到，此时才需要走 DiffSinger 自建声库 / SVS 路线（见大报告 §3、§5 P2 与本文件 P2-2），而不是换到 DDSP 或 sov。

---

## 1. 现状盘点（先确认哪些已经做了，避免重复造轮子）

| 模块 | 当前实现 | 代码位置 |
|---|---|---|
| 上游推理代码 | `RVC-Project @ 81eed5e`，无 fairseq（transformers HuBERT） | `src/catalog.ts` `UPSTREAM_COMMIT` |
| 内容/F0 资产 | `hubert_base`（189 MB）、`rmvpe.pt`（181 MB），自有 ModelScope 优先 + 多源校验 | `ASSET_FILES` |
| 内置音色 | `daifeiyu`（小肥鱼，55 MB `.pth` + 267 MB `.index`）、`xll`（星落落大肥鱼，可选下载） | `VOICE_FILES` / `OFFICIAL_VOICE` |
| F0 跟踪器 | `pm / rmvpe / hy2 / swift / sw2` + 外部 f0 曲线 + 音高编辑 | `F0_METHODS` in `src/python/worker.py` |
| 输出保护 | 静音门、高音幻觉保护、气声保护、高音补救、八度修复、`protect` 新语义 | `README.md` / `worker.py` |
| 分离栈 | 默认 `UVR-MDX-NET-Inst_HQ_3.onnx`（63.7 MB）；可选 Mel-Band RoFormer 高质量档（871 MB）；拆主唱 `bs_roformer_karaoke_anvuew`（195 MB）；去混响 `dereverb_bs_roformer_anvuew_sdr_22.5050`（195 MB） | `src/catalog.ts` / `src/python/melband/infer.py` |
| 混音与母带 | 人声/伴奏增益、淡入淡出、峰值限幅/整体缩放、一键母带（−14/−16/−23 LUFS） | `src/engine.ts` / `worker.py` |
| 工程能力 | 静音点切片 + 0.3 s 交叉淡化、选段重跑与还原、A/B 试听、B 站一键生成与候选试听、QQ 语音条附件、自动定调、引擎按需拉起与闲置回收 | `src/world.ts` / `src/webui/` |
| **0.7.0 / 0.7.1 新增：全屏调音台** | 浏览器全屏调音台：钢琴卷帘 / 六层频谱分轨 / 不哑音域带 / 整首缩略图；音高编辑（拖音符 / 画笔 / 剪刀 / 对准拉直 / 撤销重做 / 自动保存）；四种试听与 A/B；「当前成品」版本模型（覆盖留 `.prev`、另存、删除、每成品独立曲线快照）；整首变调与伴奏自动跟调 / 手动解锁移调；「未重唱」改动片段可视化；`Ctrl+C`/`Ctrl+V` 复制粘贴选区曲线、吸附音符起止点、无障碍与触屏适配 | `src/webui/` / `docs/调音台使用说明.md` |
| **0.6.12 起：沙哑度表** | 导入音色可附带 `hoarse/<音色>.json`（决定自动定调评分与调音台蓝色音域带），未附带时后台自动体检补齐，音色页显示「实测 / 体检中 / 体检失败」；训练目录的 `config.json` 会被拒绝 | `README.md` / `src/world.ts` |

**结论**：社区 90% 的翻唱坑 + 完整调音台已经做完。下面是尚未覆盖的缺口。

---

## 2. 改进建议清单

### P0-1｜`.binmeta.json` 与 `voices.ts` 增加 `embedder` 字段（最先做）

- **现状**：`src/voices.ts` 的 `readBinMeta()` 只读 `f0Bin` 和 `f0Max`；`binmeta.json` 无 embedder 信息。
- **改法**：训练侧写 `"embedder": "hubert_base"`（或 `"chinese-hubert-base"`），`readBinMeta()` 读该字段，`worker.py` 据此选择 `<dataDir>/assets/<embedder>/`；缺省回落 `hubert_base` 保证向后兼容。
- **价值**：这是「中文 HuBERT 可选档」的前提；否则装库后训练/推理错配会静默劣化，且面板无法提示。

### P0-2｜接入 FCPE 跟踪器

- **现状**：`F0_METHODS = ("pm", "rmvpe", "hy2", "swift", "sw2")`，无 FCPE。
- **改法**：RVC 2.3 已内置 `fcpe`；若暂不升上游，可单独把 FCPE 推理实现补进 `vendor/rvc` 与 `F0_METHODS`、`config.ts` 的 `RvcF0Method`、`config.ts` 描述文案。默认仍 `rmvpe`，让用户按素材 A/B。
- **价值**：零训练成本；对气声、弱谐波与颤音段更稳，社区评价「更自然、不吃配置」。

### P0-3｜补「去延迟/去回声」档（复用已有 62 带推理器）

- **现状**：`catalog.ts` 只有 karaoke（拆主唱）和 dereverb（去混响）两个可选档，没有专门的 de-echo。
- **改法**：`src/python/melband/infer.py` 的 `MelBandSeparator` / `DereverbSeparator` 共用 anvuew 62 带 BS-RoFormer 配置，直接加一个模型档即可，候选权重：
  - `UVR-De-Echo-Normal.pth` / `UVR-De-Echo-Aggressive.pth`（UVR5 VR-Arch），或
  - `dereverb_echo_mbr_fused_0.5_v2_0.25_big_0.25_super.ckpt`（MSST，去混响+去回声融合）
- **价值**：B 站高播放案例「AI祥子《朋友的酒DJ》」简介里明确写「人声延迟 RIPX 修半小时没消掉，丢给 UVR-De-Echo 才干净」——这是上游分离链的明确缺口，且改造成本低。注意权重许可（GPL-3.0 / 上游条款）。

### P1-1｜评估把默认分离档从 MDX-Net 升为 Mel-Band RoFormer

- **现状**：默认 `UVR-MDX-NET-Inst_HQ_3.onnx`（63.7 MB），871 MB 的 `MelBandRoformer.ckpt` 需手动选高质量档。
- **依据**：0.5.34 已把 Mel-Band 峰值从 2184 MiB 压到约 1091.5 MiB（分块 H2D/D2H + fp16 权重），且耗时基本持平、输出位级一致。
- **改法**：把高质量档设为默认，显存不足自动回落 MDX-Net；并在下列 MSST 模型上做同曲 A/B 再定具体档位（项目 `ZFTurbo/Music-Source-Separation-Training` + `SUC-DriverOld/MSST-WebUI`，国内可走 Gitee 镜像）：
  - `melband_roformer_instvox_duality_v2.ckpt`：人声与伴奏双向都好，适合默认；
  - `big_beta5e.ckpt`：专提人声；
  - 六轨需求：`logic_bs_roformer` / `BS-Roformer-SW`。

### P1-2｜补降噪档

- 加入 `denoise_mel_band_roformer_aufr33_sdr_27.9959.ckpt`（MSST）或 `UVR-DeNoise.pth`，套现有按需下载 + 两步卸载框架，处理手机录音/低码率源的底噪与分离伪影。
- 注意与已有静音门区分：静音门管静音段，降噪管有声段底噪。

### P1-2b｜补拆主唱备选档与低码率修复档（大报告 §9.2 遗漏项）

- **拆主唱备选**：现用 `anvuew/karaoke_bs_roformer`；可补 `model_mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt`（MSST 推荐）或 `5_HP-Karaoke-UVR.pth`（UVR5），供和声极重的歌对比。注意权重多 GPL-3.0。
- **低码率修复**：`Apollo_LQ_MP3_restoration.ckpt`（MSST），用于老 MP3 / 低码率 B 站源的前置修复，不改变主链路。
- 这两档均按「可选 + 按需下载」接入，不进默认路径。

### P1-3｜上游钉值 `81eed5e` → `2.3.260718` 评估（完整更新清单见 §0.1）

- **收益**：FCPE、PyMSS 分离后端、实时 CUDA Graph 4.7× 加速与显存降 20–30%、单卡训练不用 DDP、中断续跑、输入重采样 GPU 化、效果修复。
- **风险**：`vendor/rvc` 是瘦身副本（只留 `infer, configs, i18n, tools/{cuda_graph,file_io,progress}`），2.3 可能改了模块路径/依赖；共享 venv 的 torch/transformers 版本也需核对。
- **做法**：在分支上替换 `UPSTREAM_COMMIT` 与 `vendor/rvc`，跑 `pnpm typecheck` + 全量 vitest（0.7.1 基线：37 文件 596 通过 / 2 跳过）+ `scripts/smoke.mts` 真实链路，A/B 同一段干声后再决定是否进主线。**不要动已交付权重**。

### P1-4｜音色页展示权重元数据与推荐参数

- 音色列表增加 `embedder` / 语言 / **唱法覆盖** / 训练素材时长 / 推荐 `indexRate`+`protect`（按 `rvc_training` 的 `选中轮次.txt` 或 `.binmeta.json` 标定），并提示「小肥鱼为日语素材，中文输入带口音」。「唱法覆盖」字段直接对应训练侧 P2「补唱法多样性」，让选音色时能看出它训过哪些唱法。
- **protect 语义务必标清**（当前 README 已改新语义，容易与旧资料混淆）：`0.0 = 最大保护原清辅音/气声`，`0.5 = 不保护`；唱歌推荐 `0.05–0.20` 属**强保护**，`indexRate` 甜点 `0.4–0.6`。
- **补上训练侧 P6 的衔接缺口**：仅展示还不够——`readBinMeta()` 应同时读 `recommended: {indexRate, protect, rmsMixRate}`，切换音色时提供「一键套用该音色推荐参数」按钮（或作为该音色的默认值，但不静默覆盖用户手动改过的值）。这样训练侧写进元数据才真正闭环。
- 成本：面板展示层 + 一次元数据读取，零推理开销。

### P2-1｜吐字频段轻 EQ 预设

- 现混音只有增益/淡入淡出/母带。加一个「清晰档」轻 EQ 预设（参考 350 Hz −1.8、3500 Hz +4.0、9000 Hz +3.5 dB），配合已有 A/B 试听。
- 直接改善「口齿不清」听感，不解决模型层，但成本极低、可一键回退。

### P2-2｜与 `:9882` DiffSinger 插件的显式一键串联

- README 已提到唱歌插件有「RVC 后处理」，可把「DiffSinger 排谱渲染 → 9881 RVC → 母带」做成显式入口，并保留气声/颤音参数与推荐 protect 值。
- 正好落地「SVS 造正确唱法 + SVC 换音色」的组合路线，绕开 RVC 不学唱法的先天限制。

---

## 3. 落地顺序与验收

| 顺序 | 项 | 验收方式 |
|---|---|---|
| 1 | P0-1（embedder 字段） | 旧 `binmeta.json` 无字段时回落 `hubert_base`、596 项测试全绿；与训练侧 `rvc_training` 约定字段格式一致 |
| 2 | P0-2（FCPE） | 同一段含气声/颤音干声，`rmvpe` vs `fcpe` 各跑 3 次取中位，看 HNR 与八度错 |
| 3 | P0-3（去回声档） | 选一段副歌有延迟的歌，开/关 de-echo 对比周期性（参考社区实测 0.47→0.71） |
| 4 | P1-1 / P1-2 / P1-2b（分离档） | 同曲同音色，A/B 人声残留和声与底噪、拆主唱丢字与低码率修复效果，记录显存峰值与耗时 |
| 5 | P1-4（元数据展示） | 装库后音色页正确显示 embedder 与推荐参数 |
| 6 | P1-3（上游 2.3） | 分支冒烟 + 全量测试 + 真实干声 A/B；通过后再合并 |
| 7 | P2-1 / P2-2 | 轻 EQ A/B 试听；DiffSinger 串联整链冒烟 |

---

## 4. 明确不做

| 不做 | 理由 |
|---|---|
| 把主引擎换成 DDSP 6.3 / sov 4.1 | 推翻训练侧整套规范；仍属 SVC，不治唱法；本插件已针对 RVC 做了大量稳定性工程 |
| 只在推理端换 `chinese-hubert-base` 给现有权重用 | 训练/推理 embedder 必须一致，必糊（见 §0） |
| 给「小肥鱼」换掉内置音色 | 授权清晰、开箱可用；中文场景改推荐装 `rvc_training` 产出的中文权重即可 |
| 顺手升级 ffmpeg 钉值到稳定分支 | 当前夜间构建已实测四源校验通过，无故障不动 |
| 因 2.3 发布而换掉主引擎 | 2.3 官方注明「基础模型不变」，只是代码与分离后端升级；换引擎收益低于迁移成本（见 §0.1） |
