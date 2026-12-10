/**
 * 钉住的上游代码与模型资产：每个文件写明字节数、SHA-256 与按顺序尝试的来源。
 *
 * 包体只带推理源码（`vendor/rvc`，约 0.5 MB），**不带权重**：hubert / rmvpe / 示例音色共约 910 MB，
 * 首次安装时下到插件数据目录（`<dataDir>/assets`、`<dataDir>/voices`），断点续传、校验通过才落位。
 *
 * 来源顺序：自有 ModelScope 仓库（`wocwang/rvc-for-coopanion`，七项资产均已上传且哈希一致）→
 * hf-mirror（国内可达）→ huggingface。
 */

/** 上游推理代码仓库与 commit；`vendor/rvc` 就是这份代码的瘦身副本（见 `VENDOR_NOTE`）。 */
export const UPSTREAM_REPO = 'RVC-Project/Retrieval-based-Voice-Conversion-WebUI';
export const UPSTREAM_COMMIT = '81eed5e8f68b6bed1789f682fe78cdd324495afc';

/** `vendor/rvc` 里保留的目录：推理链只用到这些（不含 assets / train / WebUI / VST，也不含用不到的语言包）。 */
export const VENDOR_NOTE = 'infer, configs, i18n/{i18n.py,locale/{zh_CN,en_US}.json}, tools/{cuda_graph,file_io,progress}.py + LICENSE';

/**
 * 内置示例音色：显示名「小肥鱼」，落盘 ID 沿用上游 `daifeiyu`。
 * 官方 `YukiKaze1337/DaFeiYu_rvc_v2_40k` 在本项目里叫「星落落大肥鱼」，已不再内置。
 * 权重是用 gpt-sovits 的 dfy 干音自训的 RVC v2 40k 模型（606 条日语干音 / 29.46 分钟，底模来自 RVC-Project）。
 * 授权**不是 MIT**：仅供个人学习、娱乐和非商业使用，注明音源即可，禁止冒充/诈骗/伪造，商用需另行授权。
 * 音源见 README「示例音色」与 B 站 `BV1cbH56KER3`；训练素材为机械合成音（非真人录音）。
 */
export const SAMPLE_VOICE = 'daifeiyu';

export interface PinnedFile {
  /** 落盘位置：`ASSET_FILES` 相对 `<dataDir>/assets`，`VOICE_FILES` 相对 `<dataDir>/voices`。 */
  path: string;
  bytes: number;
  sha256: string;
  /** 下载地址，按顺序尝试；前一个失败（网络、HTTP 状态、校验）才试下一个。 */
  sources: readonly string[];
}

/** 自有魔搭仓库；ffmpeg 的副本（`ffmpeg/<zip>`）也放在这里，见 `src/ffmpeg.ts`。 */
export const MODELSCOPE_REPO = 'wocwang/rvc-for-coopanion';
export const MS_OWN = `https://www.modelscope.cn/models/${MODELSCOPE_REPO}/resolve/master`;
/** 同一个魔搭仓库的下载接口（302 到 CDN）；`resolve` 链路改动时还能从这条走。 */
export const MS_API = `https://www.modelscope.cn/api/v1/models/${MODELSCOPE_REPO}/repo`;
/** 自有魔搭仓库的 `resolve` 与下载接口两端点，按「先 resolve 后 api」前置到其它来源之前。 */
export const msOwn = (path: string): readonly string[] => [
  `${MS_OWN}/${path}`,
  `${MS_API}?Revision=master&FilePath=${path}`,
];
/** pymss 的魔搭镜像：分离/拆主唱权重先走这里，上游 HF 只当后备。 */
const MS_PYMSS = 'https://www.modelscope.cn/models/pymss-project/pymss-models/resolve/master';
const MS_PYMSS_API = 'https://www.modelscope.cn/api/v1/models/pymss-project/pymss-models/repo';
const HF_MIRROR = 'https://hf-mirror.com';
const HF = 'https://huggingface.co';
const UPSTREAM_PATH = 'lj1995/VoiceConversionWebUI/resolve/main';

/** 上游资产（hubert / rmvpe）：先走自有魔搭仓库的 `assets/` 副本，再退 hf-mirror 与官方 HF。 */
function pinnedUpstream(path: string, remote: string, bytes: number, sha256: string): PinnedFile {
  return {
    path,
    bytes,
    sha256,
    sources: [...msOwn(`assets/${path}`), `${HF_MIRROR}/${remote}`, `${HF}/${remote}`],
  };
}

/**
 * 推理资产，落到 `<dataDir>/assets`：
 * - `hubert_base/`：transformers 格式的 ContentVec（上游 `81eed5e` 不再用 fairseq）；
 * - `rmvpe/rmvpe.pt`：F0 提取器。
 */
export const ASSET_FILES: readonly PinnedFile[] = [
  pinnedUpstream('hubert_base/config.json', `${UPSTREAM_PATH}/hubert_base/config.json`, 1492, '0346950779dfb7f9316fa74ed846e2b8a22a08eedfdc5387b73f327cb1a4a7cf'),
  pinnedUpstream('hubert_base/preprocessor_config.json', `${UPSTREAM_PATH}/hubert_base/preprocessor_config.json`, 225, '7c1976a680fb7acc757cd36fb08eef878fa36c70b4c9d2d595df9c608bbbbf0e'),
  pinnedUpstream('hubert_base/pytorch_model.bin', `${UPSTREAM_PATH}/hubert_base/pytorch_model.bin`, 189206711, 'cc8c20f4b90a520757260197a3ff2505705a7adbd20ad9eeaa4e1a9b38442ef5'),
  pinnedUpstream('rmvpe/rmvpe.pt', `${UPSTREAM_PATH}/rmvpe.pt`, 181184272, '6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'),
];

/**
 * 自训音色，落到 `<dataDir>/voices`：自有魔搭仓库的两个端点（`resolve` 与下载接口）。
 * 原先还有一条 GitHub Release `voice-20261028` 兜底，2026-12-08 核查该仓库
 * `wocwang/cortico-world-rvc-for-coopanion` 没有任何 release 与 tag，旧地址均 404，
 * 且没有同名资产的替代仓库，因此直接移除；魔搭当前可用，不再指向未经验证的地址。
 * 索引落盘统一改名成同名 `.index`。
 */
const voiceFile = (path: string, bytes: number, sha256: string): PinnedFile => ({
  path,
  bytes,
  sha256,
  sources: msOwn(`voices/${path}`),
});

/** 官方 DaFeiYu（显示名「星落落大肥鱼」）的落盘 ID；与自训的 `daifeiyu`（小肥鱼）区分开。 */
export const OFFICIAL_VOICE = 'xll';

/**
 * 官方模型落到自有魔搭仓库 `voices/`（2026-12-08 上传，哈希与钉值一致），再退上游 Hugging Face：
 * 先 hf-mirror，最后原站（国内多半不通，只当兜底）。
 */
const OFFICIAL_VOICE_PATH = 'YukiKaze1337/DaFeiYu_rvc_v2_40k/resolve/main';
const officialVoiceFile = (path: string, remote: string, bytes: number, sha256: string): PinnedFile => ({
  path,
  bytes,
  sha256,
  sources: [
    ...msOwn(`voices/${path}`),
    `${HF_MIRROR}/${OFFICIAL_VOICE_PATH}/${remote}`,
    `${HF}/${OFFICIAL_VOICE_PATH}/${remote}`,
  ],
});

export const VOICE_FILES: readonly PinnedFile[] = [
  voiceFile(`${SAMPLE_VOICE}.pth`, 55223661, 'ff64ca1e5978073058882fc86ebd68acd5ac0b1a7d846e6d0c0137b7bf582a02'),
  voiceFile(`${SAMPLE_VOICE}.index`, 266765099, '3387bece70af26610f80858d52e8d7343ffc6904b95c73f6006ca7c302568196'),
  officialVoiceFile(`${OFFICIAL_VOICE}.pth`, 'dafeiyu.pth', 55229202, 'eaa043e9329fa7a6c9002ccff4efe7667d42ab8187eb5f9297c5f2b2628c9935'),
  officialVoiceFile(`${OFFICIAL_VOICE}.index`, 'added_IVF1314_Flat_nprobe_1_dafeiyu_v2.index', 161949619, '01da84f7efd48f713835e6dfc87f9ee865cd0e223f8bc40eb35b15696b0058a7'),
];

/** 两类资产总字节，面板显示总量用。 */
export const ASSET_BYTES = ASSET_FILES.reduce((n, f) => n + f.bytes, 0);
export const VOICE_BYTES = VOICE_FILES.reduce((n, f) => n + f.bytes, 0);

/**
 * 人声分离模型，落到 `<dataDir>/uvr5`：UVR-MDX-NET-Inst_HQ_3（UVR 项目训练，MIT），
 * 63.7 MB。先走自有魔搭仓库的 `uvr5/` 副本，再退 hf-mirror（两个镜像仓库同一份文件，
 * SHA-256 相同），官方 HF 只当兜底。
 * 不随包分发；第一次点「一键安装」时下。
 */
export const UVR_MODEL_FILE = 'UVR-MDX-NET-Inst_HQ_3.onnx';
const UVR_REMOTE = 'UVR-MDX-NET-Inst_HQ_3.onnx';
export const UVR_FILES: readonly PinnedFile[] = [
  {
    path: UVR_MODEL_FILE,
    bytes: 66759214,
    sha256: '317554b07fe1ea5279a77f2b1520a41ea4b93432560c4ffd08792c30fddf9adc',
    sources: [
      ...msOwn(`uvr5/${UVR_REMOTE}`),
      `${HF_MIRROR}/seanghay/uvr_models/resolve/main/${UVR_REMOTE}`,
      `${HF_MIRROR}/Blane187/all_public_uvr_models/resolve/main/${UVR_REMOTE}`,
      `${HF}/seanghay/uvr_models/resolve/main/${UVR_REMOTE}`,
    ],
  },
];
export const UVR_BYTES = UVR_FILES.reduce((n, f) => n + f.bytes, 0);

/**
 * 高质量分离档：Mel-Band RoFormer（KimberleyJSN，MIT），约 871 MB。
 * 只在配置里显式选「高质量」时才下载；国内先走 pymss 魔搭镜像（实测比 hf-mirror 快一倍，
 * 内容哈希一致），再退 hf-mirror 与官方 HF。
 */
export const MELBAND_FILE = 'MelBandRoformer.ckpt';
export const MELBAND_FILES: readonly PinnedFile[] = [
  {
    path: MELBAND_FILE,
    bytes: 913106900,
    sha256: '87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e',
    sources: [
      `${MS_PYMSS}/vocal/vocal_extraction/${MELBAND_FILE}`,
      `${MS_PYMSS_API}?Revision=master&FilePath=vocal/vocal_extraction/${MELBAND_FILE}`,
      `${HF_MIRROR}/KimberleyJSN/melbandroformer/resolve/main/${MELBAND_FILE}`,
      `${HF}/KimberleyJSN/melbandroformer/resolve/main/${MELBAND_FILE}`,
    ],
  },
];
export const MELBAND_BYTES = MELBAND_FILES.reduce((n, f) => n + f.bytes, 0);

/**
 * 拆主唱档：anvuew/karaoke_bs_roformer（BS-RoFormer karaoke，GPL-3.0），约 195 MB。
 * 只在开启「拆主唱」后第一次翻唱时下载；不随包分发，各自适用上游许可。
 * 上游文件名是 `karaoke_bs_roformer_anvuew.*`，落盘改成 `bs_roformer_karaoke_anvuew.*`
 * 与应用内命名一致；yaml 只作来源/参数留档，推理常量已按它固定。
 *
 * 先走 pymss 魔搭镜像：2026-12 上游 anvuew 的 yaml 已改版（1973 B / 5cb3f127…），
 * 与这里钉的 1978 B / 14d6df6d… 不一致，hf-mirror / 官方 HF 会校验失败；
 * pymss 那份仍是 1978 B 且哈希一致。
 */
export const KARAOKE_FILE = 'bs_roformer_karaoke_anvuew.ckpt';
export const KARAOKE_YAML_FILE = 'bs_roformer_karaoke_anvuew.yaml';
const KARAOKE_REMOTE = 'anvuew/karaoke_bs_roformer/resolve/main';
const KARAOKE_PYMSS_PATH = 'karaoke';
export const KARAOKE_FILES: readonly PinnedFile[] = [
  {
    path: KARAOKE_FILE,
    bytes: 204486925,
    sha256: '206d04757cb5f75ca3b55f8a0a48f5c26aa2351d4ff3c7adbfc9affa30ea3ae4',
    sources: [
      `${MS_PYMSS}/${KARAOKE_PYMSS_PATH}/karaoke_bs_roformer_anvuew.ckpt`,
      `${MS_PYMSS_API}?Revision=master&FilePath=${KARAOKE_PYMSS_PATH}/karaoke_bs_roformer_anvuew.ckpt`,
      `${HF_MIRROR}/${KARAOKE_REMOTE}/karaoke_bs_roformer_anvuew.ckpt`,
      `${HF}/${KARAOKE_REMOTE}/karaoke_bs_roformer_anvuew.ckpt`,
    ],
  },
  {
    path: KARAOKE_YAML_FILE,
    bytes: 1978,
    sha256: '14d6df6dcf9ddf2eb27f60aa3f26ba3e614996747e291ed46cd70bf453adf722',
    sources: [
      `${MS_PYMSS}/${KARAOKE_PYMSS_PATH}/karaoke_bs_roformer_anvuew.yaml`,
      `${MS_PYMSS_API}?Revision=master&FilePath=${KARAOKE_PYMSS_PATH}/karaoke_bs_roformer_anvuew.yaml`,
      `${HF_MIRROR}/${KARAOKE_REMOTE}/karaoke_bs_roformer_anvuew.yaml`,
      `${HF}/${KARAOKE_REMOTE}/karaoke_bs_roformer_anvuew.yaml`,
    ],
  },
];
export const KARAOKE_BYTES = KARAOKE_FILES.reduce((n, f) => n + f.bytes, 0);

/**
 * 去混响档：anvuew 的 BS-RoFormer dereverb（SDR 22.5050），约 195 MB。
 * 上游是 `anvuew/dereverb_mel_band_roformer` 的 BS-RoFormer 版本，权重从 ModelScope
 * 镜像 `pymss-project/pymss-models` 的 `reverb_echo_control/dereverb/` 取。
 * 只在开启「去混响」后第一次翻唱时下载；不随包分发，各自适用上游许可。
 * yaml 只作来源/参数留档，推理常量已按它固定。
 */
export const DERVERB_FILE = 'dereverb_bs_roformer_anvuew_sdr_22.5050.ckpt';
export const DERVERB_YAML_FILE = 'dereverb_bs_roformer_anvuew_sdr_22.5050.yaml';
const DERVERB_REMOTE = 'reverb_echo_control/dereverb';
const DERVERB_MS = 'https://www.modelscope.cn/models/pymss-project/pymss-models/resolve/master';
const DERVERB_MS_API = 'https://www.modelscope.cn/api/v1/models/pymss-project/pymss-models/repo';
const dereverbSource = (name: string): string[] => [
  `${DERVERB_MS}/${DERVERB_REMOTE}/${name}`,
  `${DERVERB_MS_API}?Revision=master&FilePath=${DERVERB_REMOTE}/${name}`,
];
export const DERVERB_FILES: readonly PinnedFile[] = [
  {
    path: DERVERB_FILE,
    bytes: 204496717,
    sha256: 'b4dfa4c4aa251c0afc303e5d512d904a1c2255e51d8d0dbfbddb18d740563d42',
    sources: dereverbSource('dereverb_bs_roformer_anvuew_sdr_22.5050.ckpt'),
  },
  {
    path: DERVERB_YAML_FILE,
    bytes: 1626,
    sha256: '3e2e8ec6b33384b089e5a6d9c80e858d7f10cfa8febbfe28d808d963df56365d',
    sources: dereverbSource('dereverb_bs_roformer_anvuew_sdr_22.5050.yaml'),
  },
];
export const DERVERB_BYTES = DERVERB_FILES.reduce((n, f) => n + f.bytes, 0);
