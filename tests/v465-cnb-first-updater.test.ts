import { describe, expect, it, vi } from 'vitest';
/**
 * **v4.6.5 单测**：更新链路把 CNB 作为第一选择。
 *
 * 用户要求「更新链接和下载链接第一选择要 CNB 因为比较快」。
 * CNB 发布页可匿名 SSR 出 tag 与附件名，附件直链是确定性的
 * `/-/releases/download/<tag>/<name>?share=true`，无需 token。
 * 这里钉住三件事：① HTML 解析；② check() 先打 CNB；③ download() 先走 CNB 直链。
 */
import { UpdateService, parseCnbReleasesPage, cnbAssetUrl, CNB_RELEASES_PAGE } from '../src/main/updater/service';

const CNB_HTML = `
<div><a class="font-bold truncate" href="/meiyoume/starbase-v3/-/releases/tag/v4.6.4" target="_self">星幕影院 v4.6.4</a></div>
<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.4/Starbase-v4.6.4-Win-x64-Setup.exe">setup</a>
<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.4/SHA256SUMS.txt">sums</a>
<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.3">旧版</a>
<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.3/Starbase-v4.6.3-Win-x64-Setup.exe">old</a>
`;

describe('v4.6.5 ① CNB 发布页解析', () => {
  it('取语义化版本最大的 tag，并拼出确定性直链', () => {
    const info = parseCnbReleasesPage(CNB_HTML)!;
    expect(info).not.toBeNull();
    expect(info.version).toBe('4.6.4');
    expect(info.source).toBe('cnb');
    expect(info.setupUrl).toBe(cnbAssetUrl('v4.6.4', 'Starbase-v4.6.4-Win-x64-Setup.exe'));
    expect(info.setupUrl).toContain('cnb.cool/meiyoume/starbase-v3/-/releases/download/v4.6.4/');
    expect(info.sumsUrl).toContain('SHA256SUMS.txt');
  });

  it('页面里没有安装包 / 空页面 → null（交给 GitHub 兜底）', () => {
    expect(parseCnbReleasesPage('')).toBeNull();
    expect(parseCnbReleasesPage('<a href="/x/-/releases/tag/v9.9.9">x</a>')).toBeNull();
  });
});

describe('v4.6.5 ② check() 先打 CNB，失败才回退 GitHub', () => {
  it('CNB 有更新 → 直接 available，且不再请求 GitHub', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      if (String(url) === CNB_RELEASES_PAGE) return new Response(CNB_HTML, { status: 200 });
      throw new Error('不该回退到 GitHub');
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.3', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    const r = await svc.check();
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('available');
    expect(svc.getState().latestVersion).toBe('4.6.4');
    expect(svc.getState().releaseUrl).toContain('cnb.cool');
    expect(calls).toEqual([CNB_RELEASES_PAGE]);
  });

  it('CNB 不可用 → 回退 GitHub API（原有能力不丢）', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      if (String(url) === CNB_RELEASES_PAGE) return new Response('nope', { status: 503 });
      return new Response(JSON.stringify({
        tag_name: 'v4.6.4',
        name: '星幕影院 v4.6.4',
        body: '- 修复',
        html_url: 'https://github.com/meiyoume/starbase-v3/releases/tag/v4.6.4',
        assets: [{ name: 'Starbase-v4.6.4-Win-x64-Setup.exe', browser_download_url: 'https://github.com/x/setup.exe', size: 100 }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.3', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    await svc.check();
    expect(svc.getState().phase).toBe('available');
    expect(svc.getState().latestVersion).toBe('4.6.4');
    expect(calls.length).toBe(2);
    expect(calls[0]).toBe(CNB_RELEASES_PAGE);
  });
});

describe('v4.6.5 ③ download() 先走 CNB 直链', () => {
  it('CNB 直链优先，SHA256 也从 CNB 取', async () => {
    const body = new TextEncoder().encode('x'.repeat(4096));
    const hash = (await import('node:crypto')).createHash('sha256').update(Buffer.from(body)).digest('hex');
    const hits: string[] = [];
    const fetchImpl = (async (url: string) => {
      hits.push(String(url));
      if (String(url) === CNB_RELEASES_PAGE) return new Response(CNB_HTML, { status: 200 });
      if (String(url).includes('SHA256SUMS.txt')) {
        return new Response(`${hash}  Starbase-v4.6.4-Win-x64-Setup.exe\n`, { status: 200 });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(body); c.close(); },
      }), { status: 200, headers: { 'content-length': String(body.length) } });
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.3', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    await svc.check();
    const r = await svc.download();
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('downloaded');
    const setupHit = hits.find((u) => u.includes('Starbase-v4.6.4-Win-x64-Setup.exe') && u.includes('cnb.cool'));
    expect(setupHit).toBeTruthy();
    expect(setupHit).toContain('?share=true');
    expect(hits.some((u) => u.includes('SHA256SUMS.txt') && u.includes('cnb.cool'))).toBe(true);
  });
});
