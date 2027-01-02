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

  it('空页面 → null；只有 tag、没有安装包的页面仍报出版本（安装包地址留空）', () => {
    expect(parseCnbReleasesPage('')).toBeNull();
    const only = parseCnbReleasesPage('<a href="/x/-/releases/tag/v9.9.9">x</a>')!;
    expect(only).not.toBeNull();
    expect(only.version).toBe('9.9.9');
    expect(only.setupUrl).toBe('');
  });

  it('v4.6.9：只发便携包（没有 Setup.exe）的发布页也能检查到版本', () => {
    /**
     * 真机日志：`CNB 发布页解析不到版本，回退 GitHub` → `最新版本里没有找到安装包`。
     * 旧实现把 Setup.exe 当硬条件，自 v4.6.1 改发便携包后每次检查都报失败。
     */
    const html = `
<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.8">星幕影院 v4.6.8</a>
<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.8/Starbase-v4.6.8-Win-x64-Portable.zip">zip</a>
<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.7">旧版</a>
`;
    const info = parseCnbReleasesPage(html)!;
    expect(info).not.toBeNull();
    expect(info.version).toBe('4.6.8');
    expect(info.setupUrl).toBe('');
    expect(info.pageUrl).toContain('/-/releases/tag/v4.6.8');
  });

  it('v4.6.9：远端版本与本地相同且无安装包 → 已是最新（不再报检查失败）', async () => {
    const html = '<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.8">星幕影院 v4.6.8</a>'
      + '<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.8/Starbase-v4.6.8-Win-x64-Portable.zip">zip</a>';
    const fetchImpl = (async (url: string) => {
      if (String(url) === CNB_RELEASES_PAGE) return new Response(html, { status: 200 });
      throw new Error('不该请求别的地方');
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.8', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    const r = await svc.check();
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('uptodate');
    expect(svc.getState().latestVersion).toBe('4.6.8');
    expect(svc.getState().releaseUrl).toContain('cnb.cool');
    expect(svc.getState().manualOnly).toBeFalsy();
  });

  it('v4.6.9：远端有新版本但只发便携包 → 提示有新版本，不进入下载', async () => {
    const html = '<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.9">星幕影院 v4.6.9</a>'
      + '<a href="/meiyoume/starbase-v3/-/releases/download/v4.6.9/Starbase-v4.6.9-Win-x64-Portable.zip">zip</a>';
    const fetchImpl = (async (url: string) => {
      if (String(url) === CNB_RELEASES_PAGE) return new Response(html, { status: 200 });
      throw new Error('不该请求别的地方');
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.8', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    const r = await svc.check();
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('available');
    expect(svc.getState().latestVersion).toBe('4.6.9');
    expect(svc.getState().manualOnly).toBe(true);
    const d = await svc.download();
    expect(d.ok).toBe(false);
  });

  it('有安装包的发布不标 manualOnly（自动下载与安装流程保持不变）', async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url) === CNB_RELEASES_PAGE) return new Response(CNB_HTML, { status: 200 });
      throw new Error('不该请求别的地方');
    }) as unknown as typeof fetch;
    const svc = new UpdateService({ currentVersion: '4.6.3', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    await svc.check();
    expect(svc.getState().phase).toBe('available');
    expect(svc.getState().manualOnly).toBe(false);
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

  it('v5.1.5：默认 releaseUrl 指向 CNB；即便检查回退到 GitHub，下载与跳转链接仍优先 CNB 国内源', async () => {
    const { INITIAL_UPDATE_STATE } = await import('../src/main/updater/service');
    expect(INITIAL_UPDATE_STATE.releaseUrl).toBe(CNB_RELEASES_PAGE);

    const body = new TextEncoder().encode('z'.repeat(4096));
    const hash = (await import('node:crypto')).createHash('sha256').update(Buffer.from(body)).digest('hex');
    const hits: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = String(url);
      hits.push(u);
      if (u === CNB_RELEASES_PAGE) return new Response('busy', { status: 503 });
      if (u.includes('/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v5.1.5',
          name: '星幕影院 PC v5.1.5',
          body: '- CNB 优先',
          html_url: 'https://github.com/meiyoume/starbase-v3/releases/tag/v5.1.5',
          assets: [
            { name: 'Starbase-v5.1.5-Win-x64-Setup.exe', browser_download_url: 'https://github.com/meiyoume/starbase-v3/releases/download/v5.1.5/Starbase-v5.1.5-Win-x64-Setup.exe', size: body.length },
            { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/meiyoume/starbase-v3/releases/download/v5.1.5/SHA256SUMS.txt', size: 120 },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u.includes('SHA256SUMS.txt')) {
        return new Response(`${hash}  Starbase-v5.1.5-Win-x64-Setup.exe\n`, { status: 200 });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(body); c.close(); },
      }), { status: 200, headers: { 'content-length': String(body.length) } });
    }) as unknown as typeof fetch;

    const svc = new UpdateService({ currentVersion: '5.1.4', updatesDir: '.tmp-test-cnb', offline: false, fetchImpl });
    await svc.check();
    expect(svc.getState().phase).toBe('available');
    expect(svc.getState().releaseUrl).toBe(`${CNB_RELEASES_PAGE}/tag/v5.1.5`);

    const dl = await svc.download();
    expect(dl.ok).toBe(true);
    const dlHits = hits.filter((u) => u.includes('Starbase-v5.1.5-Win-x64-Setup.exe'));
    expect(dlHits[0]).toContain('cnb.cool/meiyoume/starbase-v3/-/releases/download/v5.1.5/');
    const sumsHits = hits.filter((u) => u.includes('SHA256SUMS.txt'));
    expect(sumsHits[0]).toContain('cnb.cool/meiyoume/starbase-v3/-/releases/download/v5.1.5/');
  });
});
