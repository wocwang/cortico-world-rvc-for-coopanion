/**
 * 调音台 WebAudio 试听播放层（步骤 4）：
 * - 整首音频由 ctx.invokeBinary 取回 Blob → decodeAudioData 进内存（不走自定义协议 / Range，也不锁文件）；
 * - 乐器音 synth：长笛音色按目标 f0 吹奏 + 移调伴奏，随当前目标曲线与调变化；
 * - 她的声音 / 分轨 / 成品：AudioBufferSource 播放，进度取自 AudioContext 时钟；
 * - 切换试听方式时旧音频淡出、新音频从当前位置淡入（跨模式无缝衔接）；
 * - 拖音符 holdTone / moveTone / releaseTone；
 * - 一段自然放完用 onEnded 通知面板（循环还是停由面板决定）。
 */
import { PITCH_FPS } from '../../pitch-ops.ts';

export type MixerMode = 'synth' | 'her' | 'stem' | 'mix';

/** 同一首歌的解码缓存上限：分轨 / 成品 / 伴奏 AudioBuffer 最多留 8 条（LRU，最近用过的保留）。 */
export const PREVIEW_BUFFER_LIMIT = 8;

/** 切换试听方式时新旧音频的交叉淡化时长（秒）。 */
export const PREVIEW_CROSSFADE_SEC = 0.12;

/** 「合成人声」试听里伴奏相对人声的增益：默认 0.6（与旧版 worker 固定值一致），可调到 0（纯人声）~ 1.5。 */
export const PREVIEW_ACCOMP_GAIN_DEFAULT = 0.6;
export const PREVIEW_ACCOMP_GAIN_MAX = 1.5;
export function clampPreviewAccGain(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return PREVIEW_ACCOMP_GAIN_DEFAULT;
  return Math.max(0, Math.min(PREVIEW_ACCOMP_GAIN_MAX, n));
}

/** 写入 LRU 缓存：已存在先挪到队尾，超过上限丢最久没用的。 */
export function putPreviewBuffer<K, V>(map: Map<K, V>, key: K, value: V, limit = PREVIEW_BUFFER_LIMIT): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > Math.max(1, limit)) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** 命中后挪到队尾，保持 LRU 顺序。 */
export function touchPreviewBuffer<K, V>(map: Map<K, V>, key: K): V | undefined {
  if (!map.has(key)) return undefined;
  const hit = map.get(key) as V;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

/** 长笛一样的音色：基音为主，一点点二三次谐波。 */
const PARTIALS = [0, 1, 0.32, 0.1, 0.04];

/** 目标 f0 曲线的轻量指纹：编辑后变化，用来判断「她的声音」片段缓存是否还能复用。 */
export function f0Fingerprint(f0: number[]): string {
  let hash = 2166136261;
  for (let i = 0; i < f0.length; i += 1) {
    const value = Number.isFinite(f0[i]!) && f0[i]! > 0 ? Math.round(f0[i]! * 10) : 0;
    hash ^= value;
    hash = Math.imul(hash, 16777619);
  }
  return `${f0.length}:${(hash >>> 0).toString(16)}`;
}

export interface SynthOptions {
  f0: number[];
  /** RVC 应用的变调（半音）：合成音高 = f0 * 2^(key/12)。 */
  key: number;
  from: number;
  to: number;
  /** 已移好调的伴奏；没有时只吹长笛音色。 */
  accompaniment: AudioBuffer | null;
  frameRate?: number;
}

export interface BufferOptions {
  /** 时间轴起点（秒）。 */
  from: number;
  /** buffer 第 0 秒对应整首时间轴的哪一秒。 */
  bufferStart: number;
  /** 播放到整首时间轴的哪一秒停；缺省播到 buffer 末尾。 */
  to?: number;
  mode: MixerMode;
  gain?: number;
  /** 合成人声：整首已移调的伴奏，由播放层单独成轨叠加（播放中可调音量）；不需要时省略。 */
  accompaniment?: AudioBuffer | null;
  /** 叠加伴奏的初始增益；缺省 / 非法时按 0.6。 */
  accompanimentGain?: number;
}

function createContext(): AudioContext {
  const Ctor = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error('当前浏览器不支持 WebAudio');
  return new Ctor();
}

interface PlaySession {
  mode: MixerMode;
  master: GainNode;
  sources: AudioScheduledSourceNode[];
  startedAt: number;
  offset: number;
  end: number;
  /** 合成人声模式下叠加伴奏的增益节点（实时调音量用）；没有伴奏轨时为 null。 */
  accompGain: GainNode | null;
}

export class MixerPreview {
  private readonly ctx: AudioContext;
  /** 当前正在播放的会话；切模式时旧会话移到 fading 里淡出。 */
  private current: PlaySession | null = null;
  private readonly fading = new Set<PlaySession>();
  private wave: PeriodicWave | null = null;
  private held: { osc: OscillatorNode; gain: GainNode } | null = null;
  /** 没有活动会话时对外报告的最后位置。 */
  private offset = 0;
  private readonly buffers = new Map<string, AudioBuffer>();
  /** 一段自然放完（不是被 stop / 切模式打断）时回调。 */
  onEnded: (() => void) | null = null;

  constructor(ctx?: AudioContext) {
    this.ctx = ctx ?? createContext();
  }

  get mode(): MixerMode | null {
    return this.current?.mode ?? null;
  }

  get playing(): boolean {
    return this.current !== null;
  }

  /** 当前播放位置（秒）：按 AudioContext 时钟推进，不受定时器误差影响。 */
  get time(): number {
    const session = this.current;
    if (!session) return this.offset;
    return Math.min(
      session.end,
      session.offset + Math.max(0, this.ctx.currentTime - session.startedAt),
    );
  }

  has(key: string): boolean {
    return this.buffers.has(key);
  }

  /** 丢掉某类缓存（例如重新翻唱后旧的成品混音 `mix:` 与伴奏 `accomp:`）。 */
  forget(prefix: string): void {
    for (const key of [...this.buffers.keys()]) {
      if (key.startsWith(prefix)) this.buffers.delete(key);
    }
  }

  async resume(): Promise<void> {
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  /** 从 Blob 解码成 AudioBuffer；key 为空表示不缓存（例如每句不同的试听片段）。 */
  async decode(key: string, blob: Blob): Promise<AudioBuffer> {
    if (key) {
      const hit = touchPreviewBuffer(this.buffers, key);
      if (hit) return hit;
    }
    const data = await blob.arrayBuffer();
    const buffer = await this.ctx.decodeAudioData(data);
    if (key) putPreviewBuffer(this.buffers, key, buffer);
    return buffer;
  }

  private fluteWave(): PeriodicWave {
    if (!this.wave) {
      this.wave = this.ctx.createPeriodicWave(new Float32Array(PARTIALS), new Float32Array(PARTIALS.length));
    }
    return this.wave;
  }

  /** 彻底停掉一个会话（立即静音并释放节点），不触发 onEnded。 */
  private killSession(session: PlaySession): void {
    for (const src of session.sources) {
      try {
        src.onended = null;
      } catch {
        // 某些实现 onended 只读
      }
      try {
        src.stop();
      } catch {
        // 已经停了
      }
    }
    try {
      session.master.disconnect();
    } catch {
      // 已断开
    }
  }

  /** 旧会话淡出：先把 current 摘掉，旧 onended 就不会再回调面板。 */
  private fadeOutCurrent(fadeSec: number): boolean {
    const old = this.current;
    if (!old) return false;
    const now = this.ctx.currentTime;
    this.offset = Math.min(old.end, old.offset + Math.max(0, now - old.startedAt));
    this.current = null;
    try {
      const gain = old.master.gain;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(0, now + fadeSec);
    } catch {
      // 不支持自动化时直接按 fadeSec 后停止
    }
    for (const src of old.sources) {
      try {
        src.stop(now + fadeSec + 0.02);
      } catch {
        // 已经停了
      }
    }
    this.fading.add(old);
    globalThis.setTimeout(() => {
      this.fading.delete(old);
      try {
        old.master.disconnect();
      } catch {
        // 已断开
      }
    }, Math.ceil((fadeSec + 0.12) * 1000));
    return true;
  }

  /** 等这一段「主」节点自然放完再报 onEnded；被 stop() / 切模式打断的不报。 */
  private watch(session: PlaySession, primary: AudioScheduledSourceNode): void {
    primary.onended = () => {
      if (this.current !== session) return;
      const end = session.end;
      this.current = null;
      this.offset = end;
      try {
        session.master.disconnect();
      } catch {
        // 已断开
      }
      this.onEnded?.();
    };
  }

  stop(): void {
    if (this.current) {
      const old = this.current;
      this.offset = Math.min(old.end, old.offset + Math.max(0, this.ctx.currentTime - old.startedAt));
      this.current = null;
      this.killSession(old);
    }
    for (const session of this.fading) this.killSession(session);
    this.fading.clear();
  }

  private createMaster(hadOld: boolean, at: number, limiter = false): GainNode {
    const master = this.ctx.createGain();
    if (hadOld) {
      // 有旧音频在淡出时，新音频从 0 淡入，避免突然叠加出爆音。
      master.gain.setValueAtTime(0, at);
      master.gain.linearRampToValueAtTime(1, at + 0.06);
    } else {
      master.gain.value = 1;
    }
    // 合成人声叠加伴奏时加一级限幅：临时调高伴奏比例也不至于在 0 dBFS 处硬削爆音。
    if (limiter && typeof this.ctx.createDynamicsCompressor === 'function') {
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -1;
      comp.knee.value = 3;
      comp.ratio.value = 16;
      comp.attack.value = 0.003;
      comp.release.value = 0.12;
      master.connect(comp);
      comp.connect(this.ctx.destination);
    } else {
      master.connect(this.ctx.destination);
    }
    return master;
  }

  private connectBuffer(
    buffer: AudioBuffer,
    bufferOffset: number,
    duration: number,
    at: number,
    gainValue: number,
    master: GainNode,
  ): AudioBufferSourceNode {
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const gain = this.ctx.createGain();
    gain.gain.value = gainValue;
    src.connect(gain).connect(master);
    src.start(at, Math.max(0, Math.min(buffer.duration, bufferOffset)));
    if (Number.isFinite(duration)) src.stop(at + Math.max(0.01, duration));
    return src;
  }

  playBuffer(buffer: AudioBuffer, options: BufferOptions): void {
    // 不在开头硬停：旧会话由 fadeOutCurrent 淡出，新会话从原位置接着播。
    const hadOld = this.fadeOutCurrent(PREVIEW_CROSSFADE_SEC);
    const at = this.ctx.currentTime + 0.03;
    const master = this.createMaster(hadOld, at, Boolean(options.accompaniment));
    const bufferEnd = options.bufferStart + buffer.duration;
    const from = Math.max(options.bufferStart, Math.min(options.from, bufferEnd));
    const to = options.to === undefined ? bufferEnd : Math.min(options.to, bufferEnd);
    const duration = Math.max(0.01, to - from);
    const src = this.connectBuffer(buffer, from - options.bufferStart, duration, at, options.gain ?? 1, master);
    const sources: AudioScheduledSourceNode[] = [src];
    let accompGain: GainNode | null = null;
    if (options.accompaniment) {
      // 伴奏按整首时间轴对齐：伴奏缓冲第 0 秒 = 整首第 0 秒，所以起播偏移直接取 from。
      const acc = options.accompaniment;
      const accOffset = Math.max(0, Math.min(from, acc.duration));
      const accSpan = Math.min(duration, Math.max(0, acc.duration - accOffset));
      if (accSpan > 0.01) {
        const accSrc = this.ctx.createBufferSource();
        accSrc.buffer = acc;
        accompGain = this.ctx.createGain();
        accompGain.gain.value = clampPreviewAccGain(options.accompanimentGain ?? PREVIEW_ACCOMP_GAIN_DEFAULT);
        accSrc.connect(accompGain).connect(master);
        accSrc.start(at, accOffset);
        accSrc.stop(at + accSpan);
        sources.push(accSrc);
      }
    }
    const session: PlaySession = {
      mode: options.mode,
      master,
      sources,
      startedAt: at,
      offset: from,
      end: from + duration,
      accompGain,
    };
    this.current = session;
    this.offset = from;
    this.watch(session, src);
  }

  /** 合成人声播放中实时调整伴奏增益：只改增益节点，不重建音源、不重新合成。 */
  setAccompanimentGain(value: number): void {
    const node = this.current?.accompGain;
    if (!node) return;
    const gain = clampPreviewAccGain(value);
    const now = this.ctx.currentTime;
    try {
      node.gain.setTargetAtTime(gain, now, 0.02);
    } catch {
      node.gain.value = gain;
    }
  }

  playSynth(options: SynthOptions): void {
    const hadOld = this.fadeOutCurrent(PREVIEW_CROSSFADE_SEC);
    const { ctx } = this;
    const at = ctx.currentTime + 0.03;
    const master = this.createMaster(hadOld, at);
    const sources: AudioScheduledSourceNode[] = [];
    const rate = options.frameRate ?? PITCH_FPS;
    const from = Math.max(0, options.from);
    const to = Math.max(from + 0.02, options.to);
    const duration = to - from;
    if (options.accompaniment) {
      sources.push(this.connectBuffer(options.accompaniment, from, duration, at, 0.55, master));
    }
    const osc = ctx.createOscillator();
    osc.setPeriodicWave(this.fluteWave());
    const gain = ctx.createGain();
    gain.gain.value = 0;
    osc.connect(gain).connect(master);
    const ratio = 2 ** (options.key / 12);
    const a = Math.max(0, Math.floor(from * rate));
    const b = Math.min(options.f0.length, Math.ceil(to * rate));
    let last = -1;
    let on = false;
    for (let i = a; i < b; i += 1) {
      const t = at + (i - a) / rate;
      const hz = options.f0[i]! > 0 ? options.f0[i]! * ratio : 0;
      if (hz > 0 && Math.abs(hz - last) > 0.3) {
        osc.frequency.setValueAtTime(hz, t);
        last = hz;
      }
      const voiced = hz > 0;
      if (voiced !== on) {
        gain.gain.setTargetAtTime(voiced ? 0.22 : 0, t, 0.012);
        on = voiced;
      }
    }
    gain.gain.setTargetAtTime(0, at + duration, 0.02);
    osc.start(at);
    osc.stop(at + duration + 0.05);
    sources.push(osc);
    const session: PlaySession = {
      mode: 'synth',
      master,
      sources,
      startedAt: at,
      offset: from,
      end: to,
      accompGain: null,
    };
    this.current = session;
    this.offset = from;
    this.watch(session, osc);
  }

  /** 拖音符时一直响着这个音，跟着手走。 */
  holdTone(hz: number): void {
    this.releaseTone();
    void this.resume();
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    osc.setPeriodicWave(this.fluteWave());
    osc.frequency.value = hz;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    gain.gain.setTargetAtTime(0.2, now, 0.015);
    osc.connect(gain).connect(this.ctx.destination);
    osc.start(now);
    this.held = { osc, gain };
  }

  moveTone(hz: number): void {
    this.held?.osc.frequency.setTargetAtTime(hz, this.ctx.currentTime, 0.012);
  }

  releaseTone(): void {
    if (!this.held) return;
    const now = this.ctx.currentTime;
    const { osc, gain } = this.held;
    this.held = null;
    gain.gain.setTargetAtTime(0, now, 0.03);
    try {
      osc.stop(now + 0.25);
    } catch {
      // 已停
    }
  }

  dispose(): void {
    this.stop();
    this.releaseTone();
    this.buffers.clear();
    void this.ctx.close().catch(() => undefined);
  }
}
