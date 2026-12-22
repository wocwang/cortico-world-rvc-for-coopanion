# rvc变声与翻唱 — Coopanion World

把任意一段音频换成桌宠的音色；也能整首歌翻唱：分离人声与伴奏 → 主唱换音色 → 混回完整的一首歌。全程本机推理，不上传任何录音。

> **第一次用？** 先看 [使用说明](docs/使用说明.md)：从装扩展、服务页每一项，到点歌、翻唱、清唱、变声和音高编辑，都按「你会怎么用」讲。翻唱出现哑音、破音、音高乱跳时，先看 [翻唱问题自查与调音台操作](docs/翻唱问题自查与调音台操作.md)（按听到的现象查表、对应到面板里点哪个按钮）；更深的原理与历史改动复盘见 [哑音、破音调整法](docs/哑音、破音调整法.md)、[哑音修复的错法复盘](docs/哑音修复的错法复盘.md)。

## 支持我

项目开源免费，特别喜欢可前往我的[爱发电主页](https://afdian.com/a/wocwang) 支持我～

- `POST /convert`（`multipart/form-data`，默认 `127.0.0.1:9881`）：上传音频，拿回变声后的 wav/mp3；
  `separator=uvr5` 时先分离人声再变声，回的是人声（不含伴奏）。
- 面板：服务状态、变声、**翻唱**（整首歌）、音色管理；翻唱时自动分离、变声、混音并落盘。
- 只做**推理**，不做训练；不处理文字、不直接发 QQ 消息。工具回执可附带语音条 WAV 附件，由聊天插件自己发送，见下。

## 和其他两个插件一起用

这三个是本机一条完整的声音链路，可以单独装，也可以一起装：

| 插件 | 端口 | 作用 | 启动占用 |
| --- | --- | --- | --- |
| **gpt-sovits**（更好的 GPTSovits 语音） | `:9880` | 说话：文字 → 语音，本机外放，或交给 QQ | 显卡档约 2–3 GB 显存（按需加载后 1.5–2.5 GB）；CPU 档约 4–6 GB 内存 |
| **本插件**（RVC 变声） | `:9881` | 把干声换成小肥鱼 / 星落落大肥鱼的音色 | 显卡档约 1 GB 显存、内存约 2.5 GB（实测）；CPU 档不占显存、内存约 1–2 GB；启动约 25–30 秒 |
| **DiffSinger 唱歌** | `:9882` | 唱歌：歌词 → 绮萱的歌声 | 纯 CPU，内存约 1.3 GB、不占显存（实测）；引擎载入约 7–11 秒 |

配合方式：

- gpt-sovits 的「出口变声」可以把**交给 QQ 的语音**先过这里（0.5.13 起）；
- 唱歌插件的「RVC 后处理」可以把**唱出来的干声**换成这里的音色（`indexRate` / `protect` 可调）；
- 两个开关互不影响：想只换说话、或只换唱歌，分别开关即可。

## QQ 语音条附件

- `rvc_convert` 成功时回执附带一个或多个语音条 WAV 附件；`rvc_sing` 传 `forQq=true` 时，命中翻唱库的回执、以及后台生成翻唱开始播放的 `rvc.playback` 事件也会附带。
- 附件每段不超过 15 MiB（低于 QQ-final `voiceFile` 的 16 MiB 上限）：原 WAV 合规就原样复用；需要整理时转成单声道 PCM16，过大依次降到 24 kHz / 16 kHz / 8 kHz，仍放不下就切段。
- 模型把每个附件句柄按顺序交给 `qq_send` 的 `voiceFile` 发成语音条；本插件不直接发送 QQ 消息，也不做文件回退。

## 状态

当前 **0.5.31**（2026-12-10）。核心链路（变声、翻唱、桌宠点歌、9881 接口、gpt-sovits 出口变声）已在实机使用。
0.5.x 的主要增量：长音频三态（整段 / 固定 20 秒 / 静音点）、调音面板与外部 f0 曲线、自动定调、
拆主唱与去混响、输出保护 / 高音修复改为请求级、波形缩放与音高编辑自动保存、B 站搜索重做、
CUDA Graph 默认关闭与 OOM 修复；逐版动机与实测数据见 `CHANGELOG.md`。

gpt-sovits 0.5.13 起可在「与其他插件联动」页打开「出口变声」：交给 QQ 等插件的音频会先过这里，
失败或超时原样放行。整链冒烟脚本在 `pr-gpt-sovits/repo/scripts/smoke-rvc.mts`。
0.1.1 修复：CPU 档运行时缺 `tools/asr` 时，其 `tools/` 会遮住本插件的同名模块，worker 起不来；
0.1.2 起改为只在缺目录/路径不存在时给出明确原因，并正确剔除运行时的 `tools/`。
0.1.2 修复：宿主的 `ctx.packageDir` 指向加载它的 bot 包（`resources/app/build/cortico/bots/<bot>`），
不是本扩展的安装目录；现在改用本包 `src/definition.ts` 的 `import.meta.url` 定位 `vendor/rvc`。
0.2.0 起「推理档」可选自动 / 显卡 / CPU：切档后点「重启引擎」会自动重建派生 venv（GPU 档约 0.6–0.8 GB 显存）。
0.2.1：示例音色授权改为「个人非商业」（非 MIT）；删掉「建议 60 秒以内」；面板与配置补显存/内存占用提示。

## 接口

`GET /health` → `{ ok, ready, device, model, queue }`

`POST /convert`（字段全部可选，`file` 必填）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `file` | — | wav / flac / mp3 / ogg / m4a |
| `voice` | 配置的默认音色 | `.pth` 文件名，不含扩展名 |
| `pitch` | `0` | 半音，−24..24 |
| `indexRate` | `0.3` | 0..1，音色没有 `.index` 时忽略 |
| `protect` | `0.33` | 0..1，保护强度；越高越保留原清辅音，1 为无音高帧完全用原特征（听感接近不变声），0 为完全不保护。面板按 0–100% 显示。旧版 0.33 因 f0 插值实际未生效、≥0.5 等于关闭，本版都会真正保护；旧版 <0.33 越小越强，新语义相反 |
| `separator` | `off` | `off`；`uvr5` 先分离人声再变声（回的是人声；分离模型没装时 400） |
| `format` | `wav` | `wav` / `mp3` |
| `save` | `0` | `1` 时另存到插件数据目录，响应带 `X-Rvc-Saved` |
| `chunk` | `1` | `0` 为整段一次进模型，`1` 为切片；与 `chunkMode` 同时给时以 `chunkMode` 为准 |
| `chunkMode` | 空 | `full`（整段）/ `fixed`（固定 20 秒）/ `silence`（按静音点）；缺省按 `chunk` 与配置迁移 |

成功回音频字节与 `X-Rvc-Ms`；错误码：400 参数/解码、401 令牌、409 模型未就绪、502 推理失败、503 队列满。
接口只监听 `127.0.0.1`；配了令牌时要求 `Authorization: Bearer` 或 `?token=`。
并发 1，排队上限 4，超出立即 503。

## 面板

- **服务**：引擎 / 依赖 / ffmpeg / 权重 / 分离模型 / 高质量分离 / 拆主唱 / 去混响 / 音色 / 接口十行状态，一键安装、取消、重启、启停引擎，日志尾部；
  「占用与清理」列出共享运行时、派生 venv、推理权重、音色、分离模型各自的字节数与「RVC 可释放」合计，
  除共享运行时（gpt-sovits / 唱歌插件也依赖）外都能单独卸载（两段式确认），卸载后可一键装回。
  一键安装先装 ffmpeg 三件套（zip，约 197 MB；已可用则跳过），再建派生 venv 并补 `faiss-cpu`、`praat-parselmouth`（显卡档再补 `onnxruntime-gpu`），再下约 910 MB 权重（hubert / rmvpe 约 370 MB + 两个示例音色约 539 MB）与 64 MB 分离模型，装完自动重拉引擎。ffmpeg 失败只记在它自己那一行，不会影响权重等已经装好的部分。
  分离模型区还列出可选的 **Mel-Band RoFormer 高质量档**（约 871 MB）：可单独下载 / 取消 / 两步确认卸载，
  两个模型都在位时状态显示「两个」；翻唱页选用高质量档才会加载它，显存不足自动回退默认档。
- **变声**：上传音频 → 变调 / 索引率 / 保护清辅音 → 试听 → 下载；结果同时存到 `<插件数据目录>/out`。
- **高音区**：f0 跟踪默认用 `rmvpe`（与训练标签同源，真实人声最稳）。`sw2` 以 SwiftF0（14k 参数、135 KB ONNX，MIT 许可，模型随插件分发）打底，再用 Praat 自相关（`pm`）做双向八度守卫，最后对有声音区做 50 ms 中值滤波；它在公开基准的语音/单音语料上 F1@50c 较高，适合纯音、器乐、口哨、弱谐波高音等素材。它不会像 `rmvpe` 那样往下掉八度，但在真实高音人声上可能向上翻八度。25 条宽音域干声逐帧对齐 pyin 的 `sw2` ±1 半音 97.3%、八度错 0.02% 只代表那批偏语音/单音的素材，不能外推到所有真实高音：140 秒真实高音女声上 `sw2` 全段八度错 5.7%、97–107 s 高音段 14–15%。参数、接口、面板都不用改；环境变量 `RVC_F0_METHOD=swift`（纯 SwiftF0，最省 cpu）/ `sw2` / `hy2` / `rmvpe` / `pm` 可切换或完全回退旧行为。
- **跟踪器选择**：`rmvpe`（默认，与训练标签同源，真实人声最稳）> `sw2`（SwiftF0 + pm 双向八度守卫，纯音/器乐/口哨/弱谐波高音）> `swift`（纯 SwiftF0）> `hy2`（rmvpe + pm 正向八度守卫）> `pm`（纯 Praat，高音准但低音/气声段会乱跳）。SwiftF0 在 CPU 上跑（约 180× 实时），不额外占显存。
- **音高分箱**：载入权重时按 `enc_p.emb_pitch.weight` 的实际行数（256 / 360）与 `info.f0_max` 自动设定 coarse 分箱，音色页会标注「xx bin · ≤N Hz」。跟踪器（`sw2` / `swift` / `rmvpe` / `pm` / `hy2`）只负责给出 Hz 频率，不随分箱变化，所以 360 bin 权重不需要额外配置。
- **调参**：`hy2` 的融合判据可以用环境变量覆盖——`RVC_HY2_MIN_PM_HZ`（默认 600，pm 低于此频率不采信）、`RVC_HY2_RATIO_LO` / `RVC_HY2_RATIO_HI`（默认 1.22 / 2.4，pm 与 rmvpe 的比值窗口，对应约 3.5 半音到一个八度多）、`RVC_HY2_MEDIAN`（默认 5 帧，设为 1 关闭滤波）。默认值是拿 25 条宽音域干声做网格搜索 + 音频级复测定出来的，一般不用动。
- **静音门**：分离残留、气口、尾音被 RVC 放大后会变成嘶声，所以 `convert` / `cover` / `reconvert` 默认按**同一份干声**的 10 ms RMS 包络做后处理：阈值 `max(−55 dBFS, 有声段 99 分位 − 45 dB)`，掩码外扩 80 ms、40 ms 平滑，本来没人的段直接乘 0。实测《雨爱》整首门掉 23.3% 时长，前奏与尾巴变成数字静音，有声段与整曲电平不变（电平比例仍按门控前 RMS 算）。面板「变声参数」里有开关（默认开），关掉即等同 `RVC_SILENCE_GATE=0`；开关随每次请求下发，改完下一次转换即生效，无需重启引擎。
- **高音幻觉保护**：干声里本来没有高音内容时，模型偶尔会自己「唱」出一个高八度的音（1100–1600 Hz 的窄带噪声，谐噪比只有 1–3 dB），听起来像突然尖叫或整句移调。convert / cover / reconvert / 选段重跑默认做后处理：凡是输出 f0 ≥ 800 Hz，并且（输出比干声按当前变调折算高出 1.35 倍以上，或干声该帧压根没有音高），干声有电平（> −45 dBFS），且输出这一段谐噪比 < 10 dB 的帧，换回原干声。只处理 30–400 ms 的短段（更长的当真实高音保留），两端 10 ms 淡化。实测《雨爱》262 秒 / mifengwide15：≥1100 Hz 的帧 94 → 79（−16%），1300–1600 带谐噪比 1.58 → 3.65 dB，950–1100 带（真正的高音）15.52 → 15.56 基本不动；整曲只动 1.75% 帧（458 帧，中位 1 帧/段），正常演唱段（20–32 秒）24 帧里 21 帧是清辅音。面板「变声参数」里有开关（默认开），关掉等同 RVC_HIGH_GUARD=0；阈值 RVC_HIGH_RATIO（默认 1.35）、RVC_HIGH_FLOOR（默认 800 Hz）、RVC_HIGH_HNR（默认 10 dB）可调；开关随每次请求下发，改完下一次转换即生效，无需重启引擎。
- **气声保护**：模型遇到气声/轻声（只有气息、没有基频）时会自己「编」一段低频嗡鸣——实测干声 −33 dBFS 的气声段，输出被写成 −18.8 dBFS、基频 141 Hz、谐噪比 0.7 dB，听起来像被压低喉咙唱出来（喂进去的音高明明是 1013 Hz，模型不跟；三种跟踪器、开/关无声帧插值、protect 0.25–1.0 都试过，全都发生）。所以 `convert` / `cover` / `reconvert` / 选段重跑默认做后处理：干声逐帧谐噪比 < 6 dB 且干声有电平（> −50 dBFS）且输出比干声高 6 dB 以上 → 这些帧换回干声，20 ms 淡化，只保留 ≥50 ms 的连续段。实测整曲只动 4.5% 帧、正常演唱段 0%。面板「变声参数」里有开关（默认开），关掉等同 `RVC_BREATH_GUARD=0`；阈值 `RVC_BREATH_HNR` / `RVC_BREATH_OVER_DB` 可调；开关随每次请求下发，改完下一次转换即生效，无需重启引擎。
- **翻唱（分离 + 变声 + 混音）**：上传整首歌 → ① 分离人声/伴奏 → ② 主唱变声 → ③ 混回整首（人声增益 -12..12 dB，默认按原电平）
  → 试听 / 下载，结果存到 `out/cover-*.wav|mp3`；面板显示分离 / 变声 / 混音三段耗时，防削波时说明整体压低了音量。
  变声与翻唱都在后台跑：点完可以切到别的页，回来时进度和结果都在。
  页内直接列出三段各自的设备、耗时与占用，见下表。
- **B 站一键生成**：翻唱页顶部填歌名、选清唱/翻唱，点「B 站搜索」→ 搜索 → 下载音频
  → 自动走分离 + 变声 + 混音。搜索不需要登录（普通 UA + `buvid3`）；下载遇到 412/失效会重取
  playurl 并换下一条候选。低置信（同名多版本、像伴奏/片段、没搜到）会列出候选让你选，不硬跑。
  超过 15 分钟的单 P 视频会直接跳过并提示跳过了几条；多 P 合集保留为候选，面板里展开选分 P，
  桌宠侧会先返回分 P 列表，再用 `p` / `cid` 只下载选中那一 P。
  勾「完成后保存到翻唱库」训完直接入库，不用再去「最近翻唱」点保存；默认勾选与默认类型
  都可以在配置的「点歌与翻唱默认值」里改。
- **桌宠点歌的兜底**：翻唱库优先；库里没有但用户说了歌名时，按同一套 B 站流程自动生成一版
  （默认类型读配置，初始清唱）、入库并播放。首次生成约 2–5 分钟，工具会立刻回「正在生成」，
  生成完自动播放；再点一首会先停掉上一首和上一次生成。
- **桌宠单文件变声 / 翻唱**：对话里给一段录音要求「换成小肥鱼的声音」时，`rvc_convert` 默认 `mode=voice`，复用同一条变声链路，把文件换成当前音色并另存到 `out/`；传目录会按修改时间列出最近 10 个音频（带时长）让用户选。要翻唱本地歌曲（「你翻唱我桌面上那首歌」）时传 `mode=cover`：走现有的分离 → 变声 → 混音链路，`kind` 选清唱 / 带伴奏；分离后自动检测伴奏，输入本身没有伴奏就跳过混音、只输出人声，并在回执里说明。返回保存路径、用时、实际参数与实际走的路径。
- **音色**：列出 `.pth` / `.index`，导入自备权重，一键设为默认。

### 翻唱三段：设备、占用、效果（实测）

| 步骤 | 设备 | 占用 | 耗时 | 效果与局限 |
| --- | --- | --- | --- | --- |
| ① 分离 | 显卡（onnxruntime-gpu）或 CPU | 模型 63.7 MB；显卡档另装 `onnxruntime-gpu` 约 215 MB；2 分钟歌进程内存峰值约 3.0 GB（含 torch/onnx 基线） | 12.3 s 音频：显卡 1.3 s（9.5× 实时）/ CPU 9.5 s（1.3× 实时）；120 s 音频 CPU 51–54 s | 拆成人声与伴奏。缺 CUDA/cuDNN 或显存不够时自动退回 CPU；人声可能带少量伴奏残响，伴奏里也可能残留人声尾音 |
| ② 变声 | 显卡或 CPU | 显卡档显存峰值 545–773 MB、内存约 2.5 GB；CPU 档内存约 1–2 GB | 显卡热态 5.4 s 音频 0.33 s（约 16× 实时）；CPU 12.3 s 音频 7 s（约 0.57× 实时） | 音色与音高替换。整首歌一次性进 HuBERT 很吃显存：显卡被别的插件占满时（本机 12 GB 用到 10.9 GB）2 分钟以上的人声会 CUDA OOM，翻唱前先停掉其他显卡插件 |
| ③ 混音 | CPU（numpy） | 3 份 float32，约 85 MB / 4 分钟音频 | 12 s 的歌 0.04 s | 按原人声 RMS 叠回伴奏，可加 −12..12 dB 人声增益；总峰值超过 0.99 时整体等比压回，不削波 |

显卡全链路：显卡档会给人声分离也装上 `onnxruntime-gpu`（约 215 MB，阿里云镜像，装不上自动留在 CPU），
分离、变声都跑显卡，混音仍是毫秒级 CPU；显卡被占满或显存不够时，分离会自动退回 CPU 重跑，不让翻唱失败。

面板产物是 `dist/webui.js` + `dist/webui.css`（`pnpm run build`，esbuild 打包；当前 `dist/webui.js` 约 157 kB、`dist/webui.css` 约 8 kB）；
上传走 World 内部调用 `convert`：base64 进、`$binary` 出，不经 gpt-sovits。配置组走框架自带配置视图。

## 运行时

- RVC 推理代码：`RVC-Project/Retrieval-based-Voice-Conversion-WebUI` @ `81eed5e`（无 fairseq，HuBERT 走 transformers）。
  瘦身副本随包分发在 `vendor/rvc`（`infer`、`configs`、`i18n` 的 `zh_CN`/`en_US` 语言包、几个 `tools/*.py`），
  33 个文件 / 约 0.42 MB（不含运行时生成的 `__pycache__`；工作树含缓存时约 62 个文件 / 0.82 MB）；
  整包 tgz 约 935 kB（解包约 2.5 MB，含面板 bundle 与分离代码）。
- **权重不进包**：`hubert_base`（transformers 三件套）、`rmvpe.pt`、示例音色共约 910 MB，首次安装时下到
  `<插件数据目录>/assets` 与 `<插件数据目录>/voices`：先写 `.partial` 再校验 SHA-256 才改名，断点续传；
  来源顺序为自有 ModelScope 仓库（`resolve` 与 `repo` 两个端点）→ hf-mirror → huggingface。
  也可把现成的 `.pth` / `.index` 直接放进 `voices` 目录。
- **人声分离**（翻唱用）：`UVR-MDX-NET-Inst_HQ_3.onnx`（UVR 项目训练，MIT，63.7 MB），下到 `<插件数据目录>/uvr5`；
  先取自有 ModelScope 仓库，再退 hf-mirror 的两个镜像仓库，SHA-256 与 UVR 官方发布一致。推理代码是包内的 `vendor/uvr/mdx.py`
  （移植自 python-audio-separator 0.9.0，MIT，只留 MDX-Net ONNX 路径），跑在运行时自带的 `onnxruntime` 上，
  **不新增 pip 依赖**、不改共享运行时。
- **拆主唱**（可选，默认关闭）：`bs_roformer_karaoke_anvuew.ckpt`（约 195 MB，含同参数 yaml），来自
  `anvuew/karaoke_bs_roformer`，许可 **GPL-3.0**；开启「拆主唱」后首次翻唱才按需下载到
  `<插件数据目录>/uvr5`。模型权重不随包分发、按需从上游下载，各自适用其上游许可；本次新增的 karaoke
  权重为 `anvuew/karaoke_bs_roformer`，许可 GPL-3.0，仍归 GPL-3.0。
- **去混响**（可选，默认关闭）：`dereverb_bs_roformer_anvuew_sdr_22.5050.ckpt`（约 195 MB，含同参数 yaml），
  上游为 `anvuew/dereverb_mel_band_roformer` 的 BS-RoFormer 版本，经 ModelScope 镜像
  `pymss-project/pymss-models` 的 `reverb_echo_control/dereverb/` 分发，许可 **GPL-3.0**；开启「去混响」后首次翻唱才按需下载到
  `<插件数据目录>/uvr5`。默认关闭时不下载、不加载、不计算；强度默认 60%（dry/wet 的 wet 比例），100% 会明显削掉气声和尾音。
- 解释器：从共享运行时派生的私有 venv（`--system-site-packages`），只补 `faiss-cpu`、`praat-parselmouth`；
  pip 索引依次试阿里云 → 腾讯云 → 中科大 → 官方 PyPI，前一个失败才换下一个；
  **不复制、也不修改**共享运行时。共享运行时优先复用部署里 `runtimes/gpt-sovits/` 下的任意一档（谁装的都行），
  没有的话点面板「安装」会自己下一份（`auto` 检测到 NVIDIA 就下显卡档约 4 GB，否则 CPU 档约 1 GB，
  装到同一位置，和 gpt-sovits / 唱歌插件共用），所以不装 gpt-sovits 插件也能单用。
  下载按 64 MB 一片、最多 8 路并行（魔搭单连接会被限到约 0.3 MB/s，并行实测 5–7 MB/s），分片各自断点续传，
  拼好后校验大小与 SHA-256 才解压落位；磁盘余量不够会在下载前直接报出来。
  显卡档 4.14 GB 只有魔搭放整包（GitHub 单附件 2 GiB 放不下），代码里配了魔搭的
  `resolve` 与 `repo` 两个下载端点；**魔搭本身仍是单点**，要彻底异地备份得再传一份到别的仓库。
- 长音频三种模式（面板逐次可选）：**整段**一次进模型，最快但吃显存；**固定 20 秒**按 20 秒硬切；
  **按静音切**在目标切点前后各 6 秒内找能量最低的静音段下刀（单段上限 41 秒），找不到才退回固定 20 秒。
  切片模式每片带 0.3 秒重叠、交叉淡入淡出，按绝对时间轴裁/补到应有长度，长歌拼完不会人声比伴奏慢。
  `convert` 与 `cover` 都支持；接口用 `chunkMode=full|fixed|silence`，旧字段 `chunk=1|0` 仍兼容
  （默认按静音切），worker 日志会打「切片 i/n」。
- 常驻 worker + 启动预热：显卡档热态 5.4 秒音频 0.33 秒，显存峰值 545–773 MB；
  CPU 档热态 12.3 秒音频 7 秒（约 0.57× 实时。Ryzen 9 8945HX 16 核 / 31 GB 内存实测，
  换低压轻薄本核显机大约慢一倍）。worker 只从 `assetsDir` 读权重，不写 `vendor`。
- 翻唱整链（CPU 档实测）：12.31 秒的歌分离 8.8 s + 变声 7.7 s + 混音 0.04 s；分离固定跑 CPU 的
  onnxruntime，一首 4 分钟的歌分离约 2 分钟、变声约 2.5 分钟。混音时按原人声电平叠回伴奏，峰值超 0.99 整体压回。

## ffmpeg

**ffmpeg 现在随一键安装一起装好**，服务页有独立的必装行：播放（`ffplay`）、mp3 / 整首歌解码
（`ffmpeg`，`ffprobe` 用来读声道与采样率）都靠它。安装不写系统 `PATH`、不需要管理员权限：

- **安装位置**：`<runtimesRoot>/ffmpeg/<build>/`，与 gpt-sovits 运行时同级，三个插件共用；
  已完整可用（三个 exe 都能跑 `-version`）时一键安装会跳过，不重复下载。
- **查找顺序**：自装目录 → 共享运行时的 `runtime` 目录 → 系统 `PATH`。播放器也会按这个顺序找，
  不再只认宿主 `PATH`；worker 的 `PATH` 同时包含运行时 `runtime` 与自装目录。
- **来源与体积**：BtbN 的 Windows GPL 静态包（zip，含 `ffmpeg.exe` /
  `ffprobe.exe` / `ffplay.exe`），实测约 206.1 MB（196.6 MiB）。下载顺序为
  **自有魔搭仓库副本 `ffmpeg/<zip>` → `gh-proxy.com` → `ghfast.top` → GitHub 直连**，
  四家共用同一组文件名 / 字节数 / SHA-256；任一家校验失败会自动回退下一家并记日志。
  当前钉的是 BtbN 的 master 分支**夜间构建** `N-129746-g840e827cc0`，不是官方稳定版。
  也保留手动安装：`winget install --id Gyan.FFmpeg -e`，或从
  <https://www.gyan.dev/ffmpeg/builds/> / <https://github.com/BtbN/FFmpeg-Builds/releases>
  下 full / gpl 包后把 `bin` 加进系统 `PATH`。
- **更新魔搭副本**：手动运行 `pnpm ffmpeg:publish`（取最新 autobuild，或 `--build <autobuild-...>`
  指定），下载校验后上传魔搭并改写代码里的钉值，按提示提交新文件；`--dry-run` 只下载与算哈希。
  凭据按「显式参数 → `MODELSCOPE_API_TOKEN` → `MODELSCOPE_CREDENTIALS_PATH/git_token` →
  `~/.modelscope/credentials/git_token`（`modelscope login` 的落盘位置）」回退，不写进仓库。
- **验证**：`ffmpeg -version`、`ffprobe -version`、`ffplay -version` 都能打印版本；
  服务页会显示版本、路径、用的是「项目运行时」还是「系统 PATH」，以及自装时从哪个下载源
  （魔搭 / ghfast.top / gh-proxy.com / GitHub）装的。缺任何一个 exe 会标成「版本不完整」
  并列出缺哪个。
- **缺了会怎样**：
  - 翻唱库 / 桌宠点歌会提示「ffplay 不可用」（面板提示里指向本节），不会静默无声；
    WAV 与 mp3 都走同一条播放链路。
  - worker 解码时，CUDA 档会先尝试 torchaudio（有 torchaudio 解码路径），失败或 CPU 档则直接
    用 ffmpeg；找不到 ffmpeg 时报「解码失败」并明确指向服务页一键安装或手动加入 `PATH`，
    不再只给一个 `WinError 2`。
- **影响范围**：安装运行时、下载权重不依赖 ffmpeg；但 CPU 档没有 torchaudio 兜底，缺 ffmpeg
  会卡在解码、整首翻唱无法开始；CUDA 档通常还能靠 torchaudio 继续。高音补救需要 ffmpeg，
  缺失时会跳过并把原因写进结果说明与日志。

## 示例音色

内置两个可选音色，都由安装流程下载到 `voices`：

- **小肥鱼**（ID `daifeiyu`）：用 gpt-sovits 的 `dfy` 干音自训的 RVC v2 40k 模型；
- **星落落大肥鱼**（ID `xll`）：官方 `YukiKaze1337/DaFeiYu_rvc_v2_40k`，MIT 授权，先取自自有 ModelScope 仓库，再退 hf-mirror。

`.pth` 与 `.index` 不随包分发。

内置权重是用 gpt-sovits 的 `dfy` 干音自训的 RVC v2 40k 模型（生成器 + faiss 索引），底模
`f0G40k.pth` / `f0D40k.pth` 来自 RVC-Project 官方预训练。训练集是全部 606 条日语干音 / 29.46 分钟：
21 条《人是猫》翻唱切片（B 站 `BV1freb6iErC`，AI 合成人声）+ 585 条 GPT-SoVITS 合成素材，切成 648 段
40 kHz 音频；RMVPE f0，HuBERT 768 维特征。RVC 训练只吃音频，不需要文本或语言标注；这批素材是日语，所以换中文输入会
带一点日语口音与韵律。官方模型即上面的「星落落大肥鱼」，可与小肥鱼并存在音色列表里切换。

**小肥鱼的授权不是 MIT**：**仅供个人学习、娱乐和非商业使用，注明音源即可；请勿冒充他人、用于诈骗或伪造。**
训练素材是机械合成音（非真人录音），音色来源见 B 站 `BV1cbH56KER3`（UP 主「星落落_oi」：
「自用随意，不可商用」）；**音源作者已确认非商业使用、注明音源即可**，所以本插件在非商业场景内置该音色，
并在 README、市场简介与面板里注明来源。**商用需另行取得音源作者授权。** 上游 RVC-Project 为 MIT；
`hubert_base` / `rmvpe.pt` 来自 `lj1995/VoiceConversionWebUI`。

## 开发

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm run build   # 面板 bundle → dist/webui.js + dist/webui.css
# 真实链路冒烟（需要本机的派生 venv 与一份上游 assets/；可用 RVC_SMOKE_* 覆盖路径）
# 默认用包内 vendor/rvc 当代码目录，权重硬链接到 %TEMP%\rvc-smoke\assets 模拟安装结果
pnpm exec tsx scripts/smoke.mts
```

## 许可

**AGPL-3.0-or-later**，见 `LICENSE`（含版权人声明头）。选择 `-or-later` 是因为它允许接收方按 FSF
后续发布的版本使用，兼容性更好。

外部贡献需签署 `CLA.md`：贡献者保留著作权，但同时授予维护者按任意条款（含商业许可）再许可的权利，
这样协议调整或商业授权不会因个别 PR 而被卡住。

第三方组件保留各自许可（均为 MIT，与本项目兼容，不改变其归属）：

- `vendor/rvc/LICENSE`：RVC 推理/训练代码，© liujing04、源文雨、Ftps；
- `vendor/uvr/NOTICE.md`：分离代码移植自 python-audio-separator 0.9.0 与 Ultimate Vocal Remover，
  分离模型由 UVR 项目训练、另行下载、不随包分发；
- 拆主唱权重 `anvuew/karaoke_bs_roformer`：GPL-3.0，另行按需下载、不随包分发；
- 去混响权重 `anvuew/dereverb_mel_band_roformer` 的 BS-RoFormer 版（经 ModelScope 镜像 `pymss-project/pymss-models` 获取）：GPL-3.0，另行按需下载、不随包分发；
- `vendor/audify/LICENSE`：音频 IO。

示例音色（如 `daifeiyu`）为音源作者的**个人非商业**授权，不属于本项目许可范围。
0.4.42–0.4.44 等**已发布**版本仍按其发布时的 MIT 条款有效（已发出的授权不可撤回）。
