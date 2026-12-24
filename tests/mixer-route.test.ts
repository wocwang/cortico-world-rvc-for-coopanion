import { describe, expect, it } from 'vitest';
import { mixerPanelHash, mixerUrl, rvcCoverHash, sessionFromHash } from '../src/webui/mixer/route.ts';

describe('调音台路由', () => {
  it('hash 指向宿主 WebUI 的 mixer 面板并带上会话编号', () => {
    expect(mixerPanelHash('20261224-120000-abcd')).toBe(
      '#/provider/world%3Arvc/mixer?session=20261224-120000-abcd',
    );
    expect(rvcCoverHash()).toBe('#/provider/world%3Arvc/cover');
  });

  it('完整地址沿用宿主当前的 origin / 路径，会话编号做 URL 编码', () => {
    expect(mixerUrl({ origin: 'http://127.0.0.1:8848', pathname: '/', search: '' }, 'a/b c')).toBe(
      'http://127.0.0.1:8848/#/provider/world%3Arvc/mixer?session=a%2Fb%20c',
    );
    expect(mixerUrl({ origin: 'http://127.0.0.1:9000', pathname: '/app', search: '?x=1' }, 'id1')).toBe(
      'http://127.0.0.1:9000/app?x=1#/provider/world%3Arvc/mixer?session=id1',
    );
  });

  it('从 location.hash 里取回的会话编号与写入的一致', () => {
    const hash = mixerPanelHash('20261224-120000-abcd');
    expect(sessionFromHash(hash)).toBe('20261224-120000-abcd');
    expect(sessionFromHash('#/provider/world%3Arvc/mixer')).toBe('');
    expect(sessionFromHash('#/provider/world%3Arvc/mixer?session=')).toBe('');
    expect(sessionFromHash('')).toBe('');
    expect(sessionFromHash(mixerPanelHash('a b/c'))).toBe('a b/c');
  });
});
