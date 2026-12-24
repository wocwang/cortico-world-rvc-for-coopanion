/**
 * 调音台面板（步骤 1：全屏壳 + 会话加载）。
 * 宿主 WebUI 路由 `#/provider/world%3A<id>/mixer?session=<会话编号>` 挂载本面板；
 * 以固定定位的全屏覆盖层铺满浏览器视口，后续步骤在这里接入卷帘、频谱与试听。
 */
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import { panelText } from '../text.ts';
import { rvcCoverHash, sessionFromHash } from './route.ts';

interface MixerStatePayload {
  session: {
    id: string;
    outputs?: unknown[];
  } | null;
}

export function mountMixer(ctx: WebUiPanelContext): void {
  const t = panelText(ctx.language);
  const { ui } = ctx;
  const root = ui.h('div', 'rvc-mixer');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', t.mixerTitle);

  const bar = ui.h('div', 'rvc-mixer-bar');
  const title = ui.h('strong', 'rvc-mixer-title', t.mixerTitle);
  const sub = ui.h('span', 'rvc-mixer-sub');
  const grow = ui.h('div', 'rvc-mixer-grow');
  const back = ui.button(t.mixerBack, { size: 'sm', onClick: () => leave() });
  bar.append(title, sub, grow, back);

  const body = ui.h('div', 'rvc-mixer-body');
  const state = ui.h('div', 'rvc-mixer-state');
  body.append(state);
  root.append(bar, body);
  ctx.root.append(root);

  function leave(): void {
    window.close();
    // 不是 script 打开的标签页关不掉：退回 RVC 翻唱页。
    ctx.timeout(() => {
      if (!window.closed) window.location.hash = rvcCoverHash();
    }, 150);
  }

  let seq = 0;
  async function load(): Promise<void> {
    const sessionId = sessionFromHash(window.location.hash);
    const token = ++seq;
    sub.textContent = sessionId ? t.mixerSessionLabel(sessionId) : '';
    if (!sessionId) {
      state.textContent = t.mixerNoSession;
      state.classList.remove('is-bad');
      return;
    }
    state.textContent = t.mixerLoading;
    state.classList.remove('is-bad');
    try {
      const res = await ctx.invoke<MixerStatePayload>('refineState', [sessionId]);
      if (token !== seq) return;
      // refineState 在编号不在清单里时会回落到别的会话；必须核对 id，避免悄悄打开错的那首。
      if (!res.session || res.session.id !== sessionId) {
        state.textContent = t.mixerMissing(sessionId);
        state.classList.add('is-bad');
        return;
      }
      state.textContent = t.mixerLoaded(sessionId, res.session.outputs?.length ?? 0);
    } catch (err) {
      if (token !== seq) return;
      const status = (err as { status?: unknown }).status;
      state.textContent = status === 401
        ? t.mixerNeedLogin
        : t.mixerLoadFailed(err instanceof Error ? err.message : String(err));
      state.classList.add('is-bad');
    }
  }

  window.addEventListener('hashchange', () => void load(), { signal: ctx.signal });
  ctx.own({ dispose: () => { root.remove(); } });
  void load();
}
