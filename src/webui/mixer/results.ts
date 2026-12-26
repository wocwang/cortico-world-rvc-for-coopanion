/**
 * 调音台「结果编辑」抽屉（步骤 5）：把结果编辑里已有能力接进调音台。
 *
 * 包含六个页签：选段重跑（含重跑历史 / 还原本条 / 回到这次之前）、音高体检（摘要 + 跑调区间）、
 * 20 秒段落网格（重做 / 还原 / 静音 / 切分 / 合并）、成品（下拉 / 试听 / 下载 / 另存 MP3 / 存到翻唱库）、
 * 一键母带（-14 / -16 / -23 LUFS、wav / mp3）、导出原始检测 / 编辑曲线 CSV。
 * 全部复用 world 既有面板方法（rangeConvert / segment* / rangeRevertTo / master / exportF0* /
 * refineAudio / outputMp3 / librarySave / refinePitch / refineState），不新增对外 HTTP 路由。
 */
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { RvcPanelText } from '../text.ts';
import type { PitchAnalysis, PitchRegion } from '../../pitch.ts';
import type { MixerData } from './types.ts';
import { clockTime } from './view.ts';

export interface MixerResultFile {
  kind: 'output' | 'master';
  index: number;
  format: string;
  path: string;
  at: string;
  bytes: number;
  mediaKind?: 'cover' | 'clean';
  targetLufs?: number;
  /** 该成品生成时实际用的变调（半音）；旧版本没有该字段。 */
  pitch?: number;
  /** 文件名里的稳定编号（mix-3 / master-2 → 3 / 2）；旧后端没有时退回 index+1。 */
  num?: number;
  /** 当前成品：重跑 / 重混 / 选段重跑覆盖这条。 */
  working?: boolean;
  /** 这条成品存在上一版备份（.prev）。 */
  prev?: boolean;
}

export interface MixerResultSegment {
  id: string;
  start: number;
  end: number;
  revision: number;
  at: string;
  kind: string;
  params: { pitch: number; indexRate: number; protect: number };
  muted?: boolean;
  backup?: string;
  reverted?: boolean;
  revertedAt?: string;
}

export interface MixerResultSession {
  id: string;
  segments: MixerResultSegment[];
  outputs: Array<{ format: string; path: string; at: string; kind?: 'cover' | 'clean'; pitch?: number; accShift?: number }>;
  masters?: Array<{
    format: string; path: string; at: string; targetLufs: number;
    inputLufs: number; inputTruePeakDb: number; outputLufs: number; outputTruePeakDb: number;
    pitch?: number;
  }>;
  converted?: { defaults?: { pitch?: number; indexRate?: number; protect?: number } };
  mix?: Record<string, unknown>;
  updatedAt?: string;
  workingOutput?: string;
  [key: string]: unknown;
}

export interface MixerResultsHost {
  ctx: WebUiPanelContext;
  t: RvcPanelText;
  sessionId: string;
  /** 调音台 dialog 根元素；结果面板的遮罩与卡片挂在它上面。 */
  root: HTMLElement;
  getData(): MixerData | null;
  getSelection(): { a: number; b: number } | null;
  selectRange(a: number, b: number): void;
  hasEdits(): boolean;
  flushSave(): Promise<boolean>;
  setStatus(text: string, bad?: boolean): void;
  setBusy(text: string): void;
  onSession(files: MixerResultFile[], session: MixerResultSession): void;
  playFile(file: MixerResultFile): void;
  /** userPick 为真（用户主动点选成品）时同步恢复该成品生成时的曲线快照。 */
  chooseOutput(file: MixerResultFile, userPick?: boolean): void;
  /** 写回 conv / 成品（选段重跑、还原、段落重做、母带）前先停掉试听播放，避免占用/播着旧版本。 */
  stopPlayback(): void;
  /** 当前变调（半音）：左上角变调器或会话已应用的变调；选段重跑默认跟着它。 */
  getKeyShift?: () => number;
  /** 需要引擎的任务开始前调用：引擎没开时调音台会自己拉起并显示「启动中…」。 */
  ensureEngine?: () => Promise<void>;
  /** 任务完成 / 失败时的浮窗提示（调音台顶层的 toast，自动淡出）。 */
  notify?: (text: string, bad?: boolean) => void;
}

export interface MixerResultsController {
  toggle(): void;
  open(): void;
  close(): void;
  isOpen(): boolean;
  refresh(): Promise<void>;
  reset(nextSessionId?: string): void;
  /** 侧栏点某一个成品：同步结果抽屉里的选择并通知调音台播放器。 */
  selectOutput(path: string): void;
  /** 后台任务完成后把选择落到最新混音（供混音/重跑等刷新后调用）。 */
  pickNewestOutput(): void;
  /** 左上角变调器改了：选段重跑的默认变调跟着变（用户手动填过的值仍可继续改）。 */
  setKeyShift(shift: number): void;
  dispose(): void;
}

type Tab = 'range' | 'pitch' | 'segments' | 'outputs' | 'master' | 'export';
type Tracker = 'rmvpe' | 'sw2' | 'none';

interface PanelStateLite {
  job?: { kind?: string; at?: number; phase?: string; error?: string; detail?: string } | null;
  lastMaster?: {
    inputLufs?: number; outputLufs?: number; outputTruePeakDb?: number;
    gainDb?: number; limitedDb?: number; savedPath?: string;
  } | null;
}

interface RefineResp {
  session?: MixerResultSession | null;
  files?: MixerResultFile[];
}

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function createMixerResults(host: MixerResultsHost): MixerResultsController {
  const { ctx, t } = host;
  let sessionId = host.sessionId;
  const ui = ctx.ui;
  const delay = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as { unref?: () => void }).unref?.();
  });

  // ── 外壳：右侧滑出的结果编辑卡片（盖在画布上，不挤占卷帘高度）─────────────
  const overlay = ui.h('div', 'rvc-mixer-sheet-overlay');
  overlay.hidden = true;
  const card = ui.h('div', 'rvc-mixer-sheet');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', t.mixerResultsTitle);
  const head = ui.h('div', 'rvc-mixer-sheet-head');
  const title = ui.h('strong', 'rvc-mixer-sheet-title', t.mixerResultsTitle);
  const closeBtn = ui.button(t.mixerSheetClose, { size: 'sm', onClick: () => close() });
  closeBtn.classList.add('rvc-mixer-sheet-close');
  closeBtn.title = t.mixerSheetCloseTitle;
  closeBtn.setAttribute('aria-label', t.mixerSheetCloseTitle);
  head.append(title, ui.h('div', 'rvc-mixer-grow'), closeBtn);
  const tabsEl = ui.h('div', 'rvc-mixer-sheet-tabs');
  tabsEl.setAttribute('role', 'tablist');
  const bodyEl = ui.h('div', 'rvc-mixer-sheet-body');
  const msgEl = ui.h('div', 'rvc-mixer-sheet-msg');
  card.append(head, tabsEl, bodyEl, msgEl);
  overlay.append(card);
  host.root.append(overlay);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) close();
  });
  card.addEventListener('click', (event) => event.stopPropagation());

  let opened = false;
  let disposed = false;
  let tab: Tab = 'range';
  let session: MixerResultSession | null = null;
  let files: MixerResultFile[] = [];
  let pickedOutput = '';
  let pitch: PitchAnalysis | null = null;
  let pitchLoading = false;
  let pitchError = '';
  let pitchSeq = 0;
  let busy = '';
  let msg = '';
  let msgBad = false;
  /** 删除二次确认：第一次点记下路径，3 秒内再点才真删。 */
  let deleteArm = '';
  let refreshSeq = 0;
  let selectedSegId = '';
  let rangeInited = false;
  const range: { pitch: number; indexRate: number; protect: number; tracker: Tracker } = {
    pitch: 0, indexRate: 0.3, protect: 33, tracker: 'rmvpe',
  };
  const segDraft = new Map<string, { pitch: string; indexRate: string; protect: string }>();
  let masterLufs = -14;
  let masterFmt: 'wav' | 'mp3' = 'wav';

  const TAB_DEFS: Array<{ id: Tab; label: string; title: string }> = [
    { id: 'range', label: t.mixerTabRange, title: t.mixerTabRangeTitle },
    { id: 'pitch', label: t.mixerTabPitch, title: t.mixerTabPitchTitle },
    { id: 'segments', label: t.mixerTabSegments, title: t.mixerTabSegmentsTitle },
    { id: 'outputs', label: t.mixerTabOutputs, title: t.mixerTabOutputsTitle },
    { id: 'master', label: t.mixerTabMaster, title: t.mixerTabMasterTitle },
    { id: 'export', label: t.mixerTabExport, title: t.mixerTabExportTitle },
  ];
  const tabButtons = new Map<Tab, HTMLButtonElement>();
  for (const def of TAB_DEFS) {
    const btn = ui.button(def.label, { size: 'sm', onClick: () => switchTab(def.id) });
    btn.classList.add('rvc-mixer-sheet-tab');
    btn.dataset.tab = def.id;
    btn.title = def.title;
    btn.setAttribute('role', 'tab');
    tabButtons.set(def.id, btn);
    tabsEl.append(btn);
  }

  function setMsg(text: string, bad = false): void {
    msg = text;
    msgBad = bad;
    if (msgEl) {
      msgEl.textContent = text;
      msgEl.classList.toggle('is-bad', bad);
    }
    host.setStatus(text, bad);
  }

  function syncTabs(): void {
    for (const [id, btn] of tabButtons) {
      const on = id === tab;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.disabled = Boolean(busy);
    }
  }

  function note(text: string): HTMLElement {
    return ui.h('div', 'rvc-mixer-note', text);
  }

  function field(label: string, control: HTMLElement): HTMLElement {
    const wrap = ui.h('label', 'rvc-mixer-field');
    wrap.append(ui.h('span', 'rvc-mixer-field-label', label), control);
    return wrap;
  }

  function numInput(
    value: string, min: string, max: string, step: string, title: string, onInput: (value: string) => void,
  ): HTMLInputElement {
    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'rvc-mixer-num';
    input.min = min;
    input.max = max;
    input.step = step;
    input.value = value;
    input.title = title;
    input.addEventListener('input', () => onInput(input.value));
    return input;
  }

  function selInput(
    options: Array<{ value: string; label: string; disabled?: boolean; title?: string }>,
    value: string, title: string, onChange: (value: string) => void, cls = 'rvc-mixer-fieldsel',
  ): HTMLSelectElement {
    const select = document.createElement('select');
    select.className = cls;
    select.title = title;
    select.setAttribute('aria-label', title);
    for (const option of options) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      if (option.disabled) el.disabled = true;
      if (option.title) el.title = option.title;
      select.append(el);
    }
    select.value = value;
    select.addEventListener('change', () => onChange(select.value));
    return select;
  }

  function actionBtn(
    label: string, title: string, onClick: () => void, primary = false, disabled = false,
  ): HTMLButtonElement {
    const btn = ui.button(label, { size: 'sm', onClick });
    btn.classList.add('rvc-mixer-sheet-btn');
    if (primary) btn.classList.add('is-primary');
    btn.title = title;
    btn.disabled = disabled || Boolean(busy);
    return btn;
  }

  function triggerDownload(blob: Blob, name: string): void {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = name;
    a.style.display = 'none';
    ctx.root.append(a);
    a.click();
    a.remove();
    ctx.timeout(() => URL.revokeObjectURL(href), 5000);
  }

  function outputNumOf(file: MixerResultFile): number {
    return typeof file.num === 'number' && Number.isFinite(file.num) ? file.num : file.index + 1;
  }

  function outputLabel(file: MixerResultFile): string {
    const kind = file.kind === 'master'
      ? `${t.outputKindMaster}${file.targetLufs ? ` ${file.targetLufs} LUFS` : ''}`
      : t.outputKindMix;
    return `${kind} #${outputNumOf(file)}`;
  }

  function defaultPickPath(): string {
    const outputs = files.filter((file) => file.kind === 'output');
    return (outputs.find((file) => file.working) ?? outputs[outputs.length - 1] ?? files[files.length - 1])?.path ?? '';
  }

  function pickedFile(): MixerResultFile | null {
    return files.find((file) => file.path === pickedOutput) ?? null;
  }

  /** 后台任务新增成品后，把成品选择落到最新混音并同步给调音台播放器。 */
  function pickNewestOutput(): void {
    const outputs = files.filter((file) => file.kind === 'output');
    const newest = outputs[outputs.length - 1];
    if (!newest) return;
    pickedOutput = newest.path;
    host.chooseOutput(newest);
  }

  function initRangeDefaults(): void {
    const defaults = session?.converted?.defaults;
    if (defaults && typeof defaults.pitch === 'number' && Number.isFinite(defaults.pitch)) range.pitch = defaults.pitch;
    const keyShift = host.getKeyShift?.();
    if (typeof keyShift === 'number' && Number.isFinite(keyShift)) range.pitch = keyShift;
    if (defaults && typeof defaults.indexRate === 'number' && Number.isFinite(defaults.indexRate)) range.indexRate = defaults.indexRate;
    if (defaults && typeof defaults.protect === 'number' && Number.isFinite(defaults.protect)) {
      range.protect = Math.round(defaults.protect * 100);
    }
    rangeInited = true;
  }

  function applyRefine(res: RefineResp): void {
    if (res?.session) session = res.session;
    if (Array.isArray(res?.files)) files = res.files;
    if (!rangeInited) initRangeDefaults();
    const prevPicked = pickedOutput;
    if (!pickedOutput || !files.some((file) => file.path === pickedOutput)) pickedOutput = defaultPickPath();
    // 原选中成品被删掉后自动落到当前成品：按用户点选处理，同步恢复它的变调与曲线快照。
    const repicked = prevPicked !== pickedOutput;
    if (deleteArm && !files.some((file) => file.path === deleteArm)) deleteArm = '';
    if (selectedSegId && !(session?.segments ?? []).some((seg) => seg.id === selectedSegId)) selectedSegId = '';
    if (session) {
      host.onSession(files, session);
      const picked = pickedFile();
      if (picked) host.chooseOutput(picked, repicked);
    }
  }

  async function refresh(): Promise<void> {
    if (disposed || !sessionId) return;
    const seq = ++refreshSeq;
    try {
      const res = await ctx.invoke<RefineResp>('refineState', [sessionId]);
      if (disposed || seq !== refreshSeq) return;
      applyRefine(res ?? {});
      if (opened) render();
    } catch (err) {
      if (disposed || seq !== refreshSeq) return;
      if (opened) setMsg(err instanceof Error ? err.message : String(err), true);
    }
  }

  async function loadPitch(): Promise<void> {
    const seq = ++pitchSeq;
    pitchLoading = true;
    pitchError = '';
    if (opened) render();
    try {
      const res = await ctx.invoke<PitchAnalysis>('refinePitch', [sessionId]);
      if (disposed || seq !== pitchSeq) return;
      pitch = res;
    } catch (err) {
      if (disposed || seq !== pitchSeq) return;
      pitch = null;
      pitchError = err instanceof Error ? err.message : String(err);
    } finally {
      if (!disposed && seq === pitchSeq) {
        pitchLoading = false;
        if (opened) render();
      }
    }
  }

  function switchTab(next: Tab): void {
    if (busy || tab === next) return;
    tab = next;
    render();
    if (next === 'pitch' && !pitch && !pitchLoading) void loadPitch();
  }

  function open(): void {
    if (disposed) return;
    opened = true;
    overlay.hidden = false;
    render();
    void refresh().then(() => {
      if (opened && tab === 'pitch' && !pitch && !pitchLoading) void loadPitch();
    });
  }

  function close(): void {
    opened = false;
    overlay.hidden = true;
  }

  function reset(nextSessionId?: string): void {
    if (nextSessionId) sessionId = nextSessionId;
    refreshSeq += 1;
    pitchSeq += 1;
    session = null;
    files = [];
    pickedOutput = '';
    pitch = null;
    pitchLoading = false;
    pitchError = '';
    selectedSegId = '';
    segDraft.clear();
    rangeInited = false;
    if (!busy) {
      msg = '';
      msgBad = false;
    }
  }

  async function waitJob(started: unknown): Promise<{ ok: boolean; error?: string; state?: PanelStateLite }> {
    const startedAt = (started as { job?: { at?: number } } | null)?.job?.at ?? 0;
    for (let i = 0; i < 2400; i += 1) {
      await delay(800);
      if (disposed) return { ok: false, error: t.mixerSheetClosed };
      const st = await ctx.invoke<PanelStateLite>('state');
      const job = st?.job;
      if (!job) continue;
      if (startedAt && job.at && job.at !== startedAt) continue;
      if (job.phase === 'done') {
        try { await ctx.invoke('takeResult', [true]); } catch { /* 清结果失败不影响刷新 */ }
        return { ok: true, state: st };
      }
      if (job.phase === 'error') {
        return { ok: false, error: job.error || job.detail || t.mixerJobFailed, state: st };
      }
    }
    return { ok: false, error: t.mixerJobTimeout };
  }

  async function runWithBusy(label: string, task: () => Promise<void>): Promise<void> {
    if (busy || disposed) return;
    busy = label;
    setMsg(label);
    host.setBusy(label);
    render();
    try {
      if (host.ensureEngine) {
        await host.ensureEngine();
        if (disposed) return;
        setMsg(label);
        host.setBusy(label);
        render();
      }
      await task();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      setMsg(why, true);
      host.notify?.(why, true);
    } finally {
      busy = '';
      host.setBusy('');
      if (!disposed && opened) render();
    }
  }

  // ── 各页签动作 ──────────────────────────────────────────────────────────
  async function rerunRange(): Promise<void> {
    const sel = host.getSelection();
    if (!sel) {
      setMsg(t.rangeSelectFirst, true);
      return;
    }
    if (range.tracker === 'none' && !host.hasEdits()) {
      setMsg(t.f0TrackerNoCurve, true);
      return;
    }
    if (!(await host.flushSave())) {
      setMsg(t.pitchSaveFailedHint, true);
      return;
    }
    const edited = host.hasEdits();
    await runWithBusy(t.rangeRunning, async () => {
      host.stopPlayback();
      const started = await ctx.invoke('rangeConvert', [sessionId, {
        startSec: sel.a,
        endSec: sel.b,
        pitch: Math.round(range.pitch),
        indexRate: range.indexRate,
        protect: range.protect / 100,
        format: 'wav',
        f0Edit: edited || range.tracker === 'none',
        f0Method: range.tracker,
      }]);
      const done = await waitJob(started);
      if (!done.ok) throw new Error(done.error || t.mixerJobFailed);
      await refresh();
      pickNewestOutput();
      setMsg(t.mixerRangeRerunDone);
      host.notify?.(t.mixerRangeRerunDone);
      void loadPitchIfPitchTab();
    });
  }

  function loadPitchIfPitchTab(): void {
    if (tab === 'pitch') void loadPitch();
  }

  async function revertRange(segmentId: string, toHere: boolean): Promise<void> {
    await runWithBusy(t.mixerRangeRevertRunning, async () => {
      host.stopPlayback();
      const started = await ctx.invoke(toHere ? 'rangeRevertTo' : 'segmentRevert', [
        sessionId, { segmentId, format: 'wav' },
      ]);
      const done = await waitJob(started);
      if (!done.ok) throw new Error(done.error || t.mixerJobFailed);
      await refresh();
      pickNewestOutput();
      setMsg(t.mixerRangeRevertDone);
      host.notify?.(t.mixerRangeRevertDone);
    });
  }

  async function segmentJob(method: 'segmentRedo' | 'segmentRevert', seg: MixerResultSegment): Promise<void> {
    const payload: Record<string, unknown> = { segmentId: seg.id, format: 'wav' };
    if (method === 'segmentRedo') {
      const draft = segDraft.get(seg.id) ?? {
        pitch: String(seg.params.pitch), indexRate: String(seg.params.indexRate), protect: String(Math.round(seg.params.protect * 100)),
      };
      payload.pitch = Math.round(Number(draft.pitch));
      payload.indexRate = Number(draft.indexRate);
      payload.protect = Number(draft.protect) / 100;
    }
    await runWithBusy(method === 'segmentRedo' ? t.mixerSegmentsRedoBusy : t.mixerSegmentsRevertBusy, async () => {
      host.stopPlayback();
      const started = await ctx.invoke(method, [sessionId, payload]);
      const done = await waitJob(started);
      if (!done.ok) throw new Error(done.error || t.mixerJobFailed);
      await refresh();
      pickNewestOutput();
      const segDone = method === 'segmentRedo' ? t.mixerSegmentsRedoDone : t.mixerSegmentsRevertDone;
      setMsg(segDone);
      host.notify?.(segDone);
    });
  }

  async function segmentMeta(method: 'segmentMute' | 'segmentCut' | 'segmentMerge', seg: MixerResultSegment): Promise<void> {
    if (busy || disposed) return;
    const payload: Record<string, unknown> = { segmentId: seg.id };
    if (method === 'segmentMute') payload.muted = !seg.muted;
    if (method === 'segmentCut') {
      const sel = host.getSelection();
      const middle = sel ? (sel.a + sel.b) / 2 : Number.NaN;
      const inside = Boolean(sel) && (sel!.b - sel!.a) > 0.05 && middle > seg.start + 0.05 && middle < seg.end - 0.05;
      payload.atSec = inside ? middle : (seg.start + seg.end) / 2;
    }
    let text = '';
    try {
      const res = await ctx.invoke<RefineResp>(method, [sessionId, payload]);
      if (disposed) return;
      applyRefine(res ?? {});
      if (method === 'segmentMute') text = seg.muted ? t.segmentUnmuted(seg.id) : t.segmentMuted(seg.id);
      else if (method === 'segmentCut') text = t.segmentCutDone(seg.id);
      else text = t.segmentMerged(seg.id);
      if (opened) render();
    } catch (err) {
      text = err instanceof Error ? err.message : String(err);
      if (opened) {
        setMsg(text, true);
        return;
      }
    }
    setMsg(text);
  }

  async function runMaster(): Promise<void> {
    await runWithBusy(t.mastering, async () => {
      host.stopPlayback();
      const started = await ctx.invoke('master', [sessionId, { targetLufs: masterLufs, format: masterFmt }]);
      const done = await waitJob(started);
      if (!done.ok) throw new Error(done.error || t.masterFailed);
      const st = done.state ?? await ctx.invoke<PanelStateLite>('state');
      const lm = st?.lastMaster;
      await refresh();
      // 自动选中刚生成的母带，切到「成品」就能试听/下载
      const masters = files.filter((file) => file.kind === 'master');
      const newest = masters[masters.length - 1];
      if (newest) {
        pickedOutput = newest.path;
        host.chooseOutput(newest);
      }
      if (opened) render();
      const masterText = lm && typeof lm.inputLufs === 'number' && typeof lm.outputLufs === 'number'
        ? `${t.masterDone(
          lm.inputLufs.toFixed(1), lm.outputLufs.toFixed(1), (lm.outputTruePeakDb ?? 0).toFixed(2), lm.savedPath ?? '',
        )} · ${t.masterLimit((lm.gainDb ?? 0).toFixed(1), (lm.limitedDb ?? 0).toFixed(1))}`
        : t.mixerMasterDone;
      setMsg(masterText);
      host.notify?.(masterText);
    });
  }

  async function exportCurve(edited: boolean): Promise<void> {
    if (edited && !host.hasEdits()) {
      setMsg(t.exportF0EditNone, true);
      return;
    }
    if (edited && !(await host.flushSave())) {
      setMsg(t.pitchSaveFailedHint, true);
      return;
    }
    await runWithBusy(t.f0Running, async () => {
      if (edited) {
        const r = await ctx.invoke<{
          name: string; csv: string; frames: number; frameRate: number; savedPath: string;
        }>('exportF0Edit', [sessionId]);
        triggerDownload(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }), r.name || 'f0-edit.csv');
        setMsg(t.f0EditDone(r.frames, r.frameRate, r.savedPath));
      } else {
        const r = await ctx.invoke<{
          name: string; csv: string; frames: number; frameRate: number; savedPath: string; generated?: boolean;
        }>('exportF0', [sessionId]);
        triggerDownload(new Blob([r.csv], { type: 'text/csv;charset=utf-8' }), r.name || 'f0-rmvpe-0.03.csv');
        setMsg(r.generated ? t.f0RawGenerated(r.frames, r.frameRate, r.savedPath) : t.f0RawDone(r.frames, r.frameRate, r.savedPath));
      }
    });
  }

  async function downloadOutput(file: MixerResultFile): Promise<void> {
    await runWithBusy(t.mixerOutputBusy, async () => {
      const blob = await ctx.invokeBinary('refineAudio', [sessionId, file.index, file.kind]);
      const ext = file.format || 'wav';
      const name = `${file.kind === 'master' ? 'master' : 'cover'}-${sessionId}.${ext}`;
      triggerDownload(blob, name);
      setMsg(t.mixerOutputDownloaded(name));
    });
  }

  async function saveMp3(file: MixerResultFile): Promise<void> {
    await runWithBusy(t.mixerOutputBusy, async () => {
      const blob = await ctx.invokeBinary('outputMp3', [sessionId, file.index, file.kind]);
      const name = `${file.kind === 'master' ? 'master' : 'cover'}-${sessionId}.mp3`;
      triggerDownload(blob, name);
      setMsg(t.mixerOutputMp3Done(name));
    });
  }

  async function saveLibrary(file: MixerResultFile): Promise<void> {
    await runWithBusy(t.mixerOutputBusy, async () => {
      const kind = file.mediaKind ?? (session?.mix?.withBgm === false ? 'clean' : 'cover');
      const res = await ctx.invoke<{ entry?: { title?: string }; duplicate?: boolean }>('librarySave', [
        sessionId, file.kind, file.index, kind, '',
      ]);
      const title = res?.entry?.title || '';
      setMsg(t.mixerOutputSaved(title, res?.duplicate === true));
    });
  }

  // ── 渲染 ────────────────────────────────────────────────────────────────
  function renderRange(): void {
    const sel = host.getSelection();
    bodyEl.append(note(sel
      ? t.mixerRangeSelection(clockTime(sel.a, true), clockTime(sel.b, true))
      : t.mixerRangeNoSelection));
    const form = ui.h('div', 'rvc-mixer-form');
    form.append(
      field(t.pitch, numInput(String(range.pitch), '-24', '24', '1', t.rangeHint, (value) => {
        const n = Number(value);
        if (Number.isFinite(n)) range.pitch = n;
      })),
      field(t.indexRate, numInput(String(range.indexRate), '0', '1', '0.05', t.rangeHint, (value) => {
        const n = Number(value);
        if (Number.isFinite(n)) range.indexRate = n;
      })),
      field(t.protect, numInput(String(range.protect), '0', '100', '1', t.rangeHint, (value) => {
        const n = Number(value);
        if (Number.isFinite(n)) range.protect = n;
      })),
    );
    if (range.tracker === 'none' && !host.hasEdits()) range.tracker = 'rmvpe';
    const trackerSelect = selInput([
      { value: 'rmvpe', label: t.f0TrackerRmvpe, title: t.f0TrackerHint },
      { value: 'sw2', label: t.f0TrackerSw2, title: t.f0TrackerHint },
      {
        value: 'none', label: t.f0TrackerNone,
        disabled: !host.hasEdits(), title: host.hasEdits() ? t.f0TrackerCurveHint : t.f0TrackerNoCurve,
      },
    ], range.tracker, t.f0TrackerHint, (value) => {
      range.tracker = value === 'sw2' || value === 'none' ? value : 'rmvpe';
    });
    form.append(field(t.f0Tracker, trackerSelect));
    bodyEl.append(form, note(t.f0TrackerHint));

    const runRow = ui.h('div', 'rvc-mixer-sheet-actions');
    runRow.append(actionBtn(t.rangeRerun, t.mixerRangeRerunTitle, () => void rerunRange(), true));
    bodyEl.append(runRow);

    bodyEl.append(ui.h('div', 'rvc-mixer-sheet-subtitle', t.rangeHistoryTitle));
    const ranges = (session?.segments ?? [])
      .filter((seg) => seg.kind === 'range')
      .slice()
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    if (!ranges.length) {
      bodyEl.append(note(t.rangeHistoryEmpty));
      return;
    }
    bodyEl.append(note(t.rangeHistoryCount(ranges.length)));
    const list = ui.h('div', 'rvc-mixer-history');
    for (const seg of ranges) {
      const row = ui.h('div', 'rvc-mixer-history-row');
      const info = ui.h('div', 'rvc-mixer-history-info');
      const top = ui.h('div', 'rvc-mixer-history-head');
      top.append(
        ui.h('strong', null, seg.at ? new Date(seg.at).toLocaleString() : '—'),
        ui.h('span', null, t.rangeHistorySpan(clockTime(seg.start, true), clockTime(seg.end, true))),
      );
      const state = seg.reverted
        ? t.rangeHistoryReverted
        : seg.backup ? t.rangeHistoryPending : t.rangeHistoryNoBackup;
      info.append(top, ui.h('div', 'rvc-mixer-note', state));
      const acts = ui.h('div', 'rvc-mixer-sheet-actions');
      const canRestore = Boolean(seg.backup) && !seg.reverted;
      acts.append(
        actionBtn(t.rangeHistoryRevertOne, t.mixerRangeRevertOneTitle, () => void revertRange(seg.id, false), false, !canRestore),
        actionBtn(t.rangeHistoryRevertTo, t.rangeHistoryRevertToHint, () => void revertRange(seg.id, true), false, !canRestore),
      );
      row.append(info, acts);
      list.append(row);
    }
    bodyEl.append(list);
  }

  function renderPitch(): void {
    if (pitchLoading) {
      bodyEl.append(note(t.pitchLoading));
      return;
    }
    if (pitchError) {
      bodyEl.append(note(t.pitchFailed(pitchError)));
      bodyEl.append(actionBtn(t.mixerPitchRetry, t.mixerPitchRetryTitle, () => void loadPitch()));
      return;
    }
    if (!pitch) {
      bodyEl.append(note(t.pitchLoading));
      void loadPitch();
      return;
    }
    const retryRow = ui.h('div', 'rvc-mixer-sheet-actions');
    retryRow.append(actionBtn(t.mixerPitchRetry, t.mixerPitchRetryTitle, () => void loadPitch()));
    if (pitch.voicedRatio <= 0) {
      bodyEl.append(note(t.pitchNoVoice), retryRow);
      return;
    }
    const summary = ui.h('div', 'rvc-mixer-pitch-summary');
    summary.append(
      note(t.pitchSummary(Math.round(pitch.inTuneRatio * 100), pitch.regionCount)),
      note(t.pitchMeta(
        pitch.tuningOffsetCents, pitch.thresholds.cents, Math.round((pitch.thresholds.minRegionFrames / pitch.frameRate) * 1000),
      )),
    );
    if (typeof pitch.measurableRatio === 'number') {
      summary.append(note(t.pitchMeasurable(Math.round(pitch.voicedRatio * 100), Math.round(pitch.measurableRatio * 100))));
    }
    bodyEl.append(summary, retryRow);
    bodyEl.append(ui.h('div', 'rvc-mixer-sheet-subtitle', t.pitchRegions));
    if (!pitch.regions.length) {
      bodyEl.append(note(t.pitchEmpty));
      return;
    }
    const duration = host.getData()?.durationSec ?? pitch.durationSec;
    const shown = pitch.regions.slice(0, 60);
    const list = ui.h('div', 'rvc-mixer-region-list');
    for (const region of shown) {
      list.append(regionRow(region, duration));
    }
    bodyEl.append(list);
    if (pitch.regionCount > shown.length) {
      bodyEl.append(note(t.pitchMore(pitch.regionCount - shown.length)));
    }
  }

  function regionRow(region: PitchRegion, duration: number): HTMLElement {
    const row = ui.h('div', 'rvc-mixer-region-row');
    row.append(ui.h('span', null, t.pitchRegion(
      clockTime(region.start, true), clockTime(region.end, true), region.meanCents.toFixed(0),
    )));
    row.append(actionBtn(t.pitchSelect, t.mixerPitchSelectTitle(clockTime(region.start, true), clockTime(region.end, true)), () => {
      host.selectRange(Math.max(0, Math.min(duration, region.start)), Math.max(0, Math.min(duration, region.end + 0.05)));
      host.setStatus(t.pitchJump);
      close();
    }));
    return row;
  }

  function renderSegments(): void {
    const segs = (session?.segments ?? []).filter((seg) => seg.kind === 'segment');
    bodyEl.append(note(t.segmentHint), note(t.segmentCutHint));
    if (!segs.length) {
      bodyEl.append(note(t.segmentEmpty));
      return;
    }
    const grid = ui.h('div', 'rvc-mixer-seg-grid');
    for (const seg of segs) {
      const sec = seg.end - seg.start;
      const ratio = Math.max(1, Math.round(sec / 20));
      const tile = ui.button(`${seg.id} · ${clockTime(seg.start, true)}–${clockTime(seg.end, true)}`, {
        size: 'sm',
        onClick: () => {
          if (busy) return;
          selectedSegId = seg.id;
          if (!segDraft.has(seg.id)) {
            segDraft.set(seg.id, {
              pitch: String(seg.params.pitch),
              indexRate: String(seg.params.indexRate),
              protect: String(Math.round(seg.params.protect * 100)),
            });
          }
          render();
        },
      });
      tile.classList.add('rvc-mixer-seg-tile');
      if (seg.id === selectedSegId) tile.classList.add('is-on');
      if (seg.muted) tile.classList.add('is-muted');
      tile.dataset.seg = seg.id;
      tile.dataset.span = String(ratio);
      tile.title = `${t.mixerSegmentsTileTitle} · ${t.segmentState(seg.revision, Boolean(seg.muted), Boolean(seg.backup))}`;
      grid.append(tile);
    }
    bodyEl.append(grid);
    const seg = segs.find((item) => item.id === selectedSegId);
    if (!seg) {
      bodyEl.append(note(t.mixerSegmentsPickHint));
      return;
    }
    const draft = segDraft.get(seg.id) ?? {
      pitch: String(seg.params.pitch), indexRate: String(seg.params.indexRate), protect: String(Math.round(seg.params.protect * 100)),
    };
    segDraft.set(seg.id, draft);
    const detail = ui.h('div', 'rvc-mixer-seg-detail');
    const head = ui.h('div', 'rvc-mixer-history-head');
    head.append(
      ui.h('strong', null, seg.id),
      ui.h('span', null, t.segmentLine(clockTime(seg.start, true), clockTime(seg.end, true))),
      ui.h('span', null, t.segmentState(seg.revision, Boolean(seg.muted), Boolean(seg.backup))),
    );
    const form = ui.h('div', 'rvc-mixer-form');
    form.append(
      field(t.pitch, numInput(draft.pitch, '-24', '24', '1', t.segmentHint, (value) => { draft.pitch = value; })),
      field(t.indexRate, numInput(draft.indexRate, '0', '1', '0.05', t.segmentHint, (value) => { draft.indexRate = value; })),
      field(t.protect, numInput(draft.protect, '0', '100', '1', t.segmentHint, (value) => { draft.protect = value; })),
    );
    const acts = ui.h('div', 'rvc-mixer-sheet-actions');
    acts.append(
      actionBtn(t.segmentRedo, t.mixerSegmentsRedoTitle, () => void segmentJob('segmentRedo', seg), true),
      actionBtn(t.segmentRevert, t.mixerSegmentsRevertTitle, () => void segmentJob('segmentRevert', seg)),
      actionBtn(seg.muted ? t.segmentUnmute : t.segmentMute, seg.muted ? t.mixerSegmentsUnmuteTitle : t.mixerSegmentsMuteTitle, () => void segmentMeta('segmentMute', seg)),
      actionBtn(t.segmentCut, t.mixerSegmentsCutTitle, () => void segmentMeta('segmentCut', seg)),
      actionBtn(t.segmentMerge, t.mixerSegmentsMergeTitle, () => void segmentMeta('segmentMerge', seg)),
      actionBtn(t.mixerSegmentsLocate, t.mixerSegmentsLocateTitle, () => {
        host.selectRange(seg.start, seg.end);
        close();
      }),
    );
    detail.append(head, form, acts);
    bodyEl.append(detail);
  }

  function renderOutputs(): void {
    if (!files.length) {
      bodyEl.append(note(t.outputNone));
      return;
    }
    if (!files.some((file) => file.path === pickedOutput)) pickedOutput = defaultPickPath();
    const sel = selInput(
      files.map((file) => ({
        value: file.path,
        label: [
          file.kind === 'output' && file.working ? t.mixerWorkingTag : '',
          `#${outputNumOf(file)}`,
          t.outputOption(
            new Date(file.at).toLocaleTimeString(),
            (file.format || 'wav').toUpperCase(),
            fmtBytes(file.bytes),
            file.kind === 'master'
              ? `${t.outputKindMaster}${file.targetLufs ? ` ${file.targetLufs} LUFS` : ''}`
              : t.outputKindMix,
          ),
        ].filter(Boolean).join(' · '),
      })),
      pickedOutput,
      t.mixerOutputPickTitle,
      (value) => {
        pickedOutput = value;
        const picked = pickedFile();
        if (picked) host.chooseOutput(picked, true);
        render();
      },
    );
    bodyEl.append(field(t.output, sel), note(t.outputHint));
    const file = pickedFile();
    if (!file) return;
    const hasWork = files.some((item) => item.kind === 'output' && item.working);
    const acts = ui.h('div', 'rvc-mixer-sheet-actions');
    acts.append(
      actionBtn(t.mixerOutputPlay, t.mixerOutputPlayTitle, () => {
        host.playFile(file);
        close();
      }, true),
      actionBtn(t.mixerOutputDownload, t.mixerOutputDownloadTitle, () => void downloadOutput(file)),
      actionBtn(t.saveMp3, t.mixerOutputMp3Title, () => void saveMp3(file), false, file.format !== 'wav'),
      actionBtn(t.mixerOutputSaveLib, t.mixerOutputLibTitle, () => void saveLibrary(file)),
      actionBtn(t.mixerOutputSaveAs, t.mixerOutputSaveAsTitle, () => void saveAsOutput(file), false, !hasWork),
    );
    bodyEl.append(acts);
    const delActs = ui.h('div', 'rvc-mixer-sheet-actions rvc-mixer-sheet-danger');
    const delBtn = actionBtn(
      deleteArm === file.path ? t.mixerOutputDeleteConfirm : t.mixerOutputDelete,
      deleteArm === file.path ? t.mixerOutputDeleteConfirmTitle : t.mixerOutputDeleteTitle,
      () => {
        if (deleteArm === file.path) {
          void deleteOutput(file);
          return;
        }
        deleteArm = file.path;
        const armed = file.path;
        render();
        ctx.timeout(() => {
          if (disposed || deleteArm !== armed) return;
          deleteArm = '';
          if (opened) render();
        }, 3000);
      },
    );
    if (deleteArm === file.path) delBtn.classList.add('is-danger');
    delActs.append(delBtn);
    bodyEl.append(delActs);
  }

  /** 另存当前成品为新编号副本（当前指针切到新副本），之后重跑只改新副本。 */
  async function saveAsOutput(file: MixerResultFile): Promise<void> {
    if (busy || disposed) return;
    await runWithBusy(t.mixerOutputSaveAsBusy, async () => {
      host.stopPlayback();
      const res = await ctx.invoke<RefineResp>('outputSaveAs', [sessionId]);
      if (disposed) return;
      applyRefine(res ?? {});
      const copy = files.find((item) => item.kind === 'output' && item.working)
        ?? files.filter((item) => item.kind === 'output' && item.path !== file.path).pop();
      if (copy) {
        pickedOutput = copy.path;
        host.chooseOutput(copy, true);
      }
      if (opened) render();
      const savedText = t.mixerOutputSaveAsDone(copy ? `#${outputNumOf(copy)}` : '');
      setMsg(savedText);
      host.notify?.(savedText);
    });
  }

  /** 删除选中的成品（二次确认后调用）：后端删文件与记录，这里刷新清单并把选择落到当前成品。 */
  async function deleteOutput(file: MixerResultFile): Promise<void> {
    if (busy || disposed) return;
    deleteArm = '';
    await runWithBusy(t.mixerOutputDeleting, async () => {
      host.stopPlayback();
      const res = await ctx.invoke<RefineResp>('outputDelete', [sessionId, file.kind, file.path]);
      if (disposed) return;
      applyRefine(res ?? {});
      if (opened) render();
      const deletedText = t.mixerOutputDeleted(outputLabel(file));
      setMsg(deletedText);
      host.notify?.(deletedText);
    });
  }

  function renderMaster(): void {
    bodyEl.append(note(t.masterHint));
    const form = ui.h('div', 'rvc-mixer-form');
    const lufs = selInput(
      [-14, -16, -23].map((value) => ({ value: String(value), label: `${value} LUFS` })),
      String(masterLufs),
      t.masterPreset,
      (value) => { masterLufs = Number(value) || -14; },
    );
    const fmt = selInput(
      [{ value: 'wav', label: 'WAV' }, { value: 'mp3', label: 'MP3' }],
      masterFmt,
      t.masterHint,
      (value) => { masterFmt = value === 'mp3' ? 'mp3' : 'wav'; },
    );
    form.append(field(t.masterPreset, lufs), field(t.mixerMasterFormat, fmt));
    const acts = ui.h('div', 'rvc-mixer-sheet-actions');
    acts.append(actionBtn(t.master, t.mixerMasterRunTitle, () => void runMaster(), true));
    bodyEl.append(form, acts);
  }

  function renderExport(): void {
    bodyEl.append(note(t.mixerExportHint));
    const acts = ui.h('div', 'rvc-mixer-sheet-actions');
    acts.append(
      actionBtn(t.exportF0Raw, t.mixerExportRawTitle, () => void exportCurve(false)),
      actionBtn(t.exportF0Edit, t.mixerExportEditTitle, () => void exportCurve(true)),
    );
    bodyEl.append(acts, note(host.hasEdits() ? t.exportF0EditHint : t.exportF0EditNone));
  }

  function render(): void {
    if (disposed) return;
    syncTabs();
    msgEl.textContent = msg;
    msgEl.classList.toggle('is-bad', msgBad);
    bodyEl.textContent = '';
    if (busy) {
      bodyEl.append(note(busy));
    }
    if (tab === 'range') renderRange();
    else if (tab === 'pitch') renderPitch();
    else if (tab === 'segments') renderSegments();
    else if (tab === 'outputs') renderOutputs();
    else if (tab === 'master') renderMaster();
    else renderExport();
  }

  function toggle(): void {
    if (opened) close();
    else open();
  }

  function selectOutput(path: string): void {
    const file = files.find((item) => item.path === path);
    if (!file) return;
    pickedOutput = path;
    host.chooseOutput(file, true);
    if (opened) render();
  }

  function publicPickNewestOutput(): void {
    pickNewestOutput();
    if (opened) render();
  }

  function setKeyShift(shift: number): void {
    if (!Number.isFinite(shift)) return;
    range.pitch = shift;
    if (opened && tab === 'range' && !busy) render();
  }

  function dispose(): void {
    disposed = true;
    opened = false;
    overlay.remove();
  }

  return {
    toggle,
    open,
    close,
    isOpen: () => opened,
    refresh,
    reset,
    selectOutput,
    pickNewestOutput: publicPickNewestOutput,
    setKeyShift,
    dispose,
  };
}
