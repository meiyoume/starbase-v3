/**
 * L1 单测：**央视「有流却纯黑」的三个修复点 + 画质错标 4K 的根因**。
 *
 * 用户真机实锤：
 *  · 点 CCTV-5 后底栏已准确读出 `1280×720`（说明流已解码播放），但舞台一片纯黑；
 *  · 未登录的 720P 画面被错标成 `4K`。
 *
 * 根因与护栏：
 *
 *  ① **护罩 CSS 从没被撤掉** —— 旧 `injectBlackoutCss` 丢掉 `insertCSS` 的返回值，
 *     全工程没有一处 `removeInsertedCSS`。护罩里的 `body *{visibility:hidden}` 永远生效。
 *     而且旧版用了 `cssOrigin: 'user'`（用户级样式在层叠里**压过页面内联 important**），
 *     于是隔离脚本那套 `visibility:visible !important` 全输 —— "隔离成功、画面全黑"。
 *  ② **没有"有画面就出画"的保险丝** —— 任何一步 DOM 手术出错都让用户对着黑屏等。
 *  ③ **画质扫描范围太大** —— 扫整页会把官网顶栏的「4K 专区」站外链接当档位，
 *     `autoUpgrade` 还会真的点下去（runtime.log 里紧跟一条"被重定向离开直播页"）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

describe('护罩 CSS 必须能被撤掉（「有流却纯黑」根因①）', () => {
  const src = read('src/main/cctv/embed-engine.ts');

  it('保存 insertCSS 的返回值（v4.0.4 起是 blackoutKeys 集合）', () => {
    /**
     * v4.0.4：单个 `blackoutCssKey` 换成 `blackoutKeys: Set<string>`。
     * 原因是 `insertCSS` 异步：`liftBlackout` 若在 promise 落地前跑完，
     * 单 key 版本会把迟到 resolve 的 key 又写回去 → 护罩永久残留。
     */
    expect(src).toMatch(/blackoutKeys = new Set<string>\(\)/);
    expect(src).toMatch(/insertCSS\(css\)\.then\(\(key\)\s*=>/);
    expect(src).toMatch(/this\.blackoutKeys\.add\(key\)/);
  });

  it('liftBlackout 真的调 removeInsertedCSS（不是"再盖一层样式"）', () => {
    const at = src.indexOf('private async liftBlackout');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 2200);
    /** v4.0.4：遍历整个 Set 逐个移除 */
    expect(body).toMatch(/for \(const key of keys\)/);
    expect(body).toMatch(/removeInsertedCSS\(key\)/);
    // 幂等：同一代文档只真正 remove 一次
    expect(body).toMatch(/if \(this\.blackoutRemoved\) return;/);
    expect(body).toMatch(/this\.blackoutRemoved = true;/);
  });

  it('**不许**用 cssOrigin: "user"（用户级样式会压过隔离脚本的内联 important）', () => {
    /**
     * 只查代码，不查注释：文件头正在用这段注释解释为什么不能用它。
     */
    const code = src.split('\n')
      .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
      .join('\n');
    expect(code).not.toMatch(/cssOrigin:\s*'user'/);
  });

  it('护罩里的 CSS 不再把 video 也按死（避免和"放行"互相打架）', () => {
    const at = src.indexOf('const css = [');
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 500);
    // 只按 html/body 与 body *，不写 video{visibility:hidden}
    expect(block).not.toMatch(/video\{visibility:hidden/);
    expect(block).toMatch(/body \*\{visibility:hidden/);
  });

  it('隔离脚本确认 hasVideo 时立刻撤护罩（正常路径）', () => {
    expect(src).toMatch(/hasVideo[\s\S]{0,200}liftBlackout/);
  });
});

describe('3 秒防卡黑保险丝（「有流却纯黑」根因②）', () => {
  const src = read('src/main/cctv/embed-engine.ts');

  it('startBlackoutFuse 存在，且探针只看 readyState / videoWidth', () => {
    const at = src.indexOf('private startBlackoutFuse');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 2000);
    expect(body).toContain('this.hasDecodedFrame()');
    const probeAt = src.indexOf('private async hasDecodedFrame');
    expect(probeAt).toBeGreaterThan(-1);
    const probeBody = src.slice(probeAt, probeAt + 800);
    expect(probeBody).toMatch(/readyState\s*>=\s*2/);
    expect(probeBody).toMatch(/videoWidth\s*>\s*0/);
  });

  it('15 秒窗口 / 400ms 轮询（v4.0.4：弱势网络首帧可能要 10s+）', () => {
    const at = src.indexOf('private startBlackoutFuse');
    const body = src.slice(at, at + 2200);
    /** 旧值 3 秒在真实央视页上经常在出画前就放弃退出 */
    expect(body).toMatch(/FUSE_MS = 15000/);
    expect(body).toMatch(/400/);
  });

  it('命中就无条件撤护罩，不看任何扫描结果', () => {
    const at = src.indexOf('private startBlackoutFuse');
    const body = src.slice(at, at + 2400);
    expect(body).toMatch(/if \(hit === true\)[\s\S]{0,120}liftBlackout/);
  });

  it('stop() 会停掉保险丝（切台/离开不再空转）', () => {
    expect(src).toMatch(/stopBlackoutFuse\(\)/);
    const at = src.indexOf('stopBlackoutFuse()', src.indexOf('async stop(') - 1);
    expect(at).toBeGreaterThan(-1);
  });
});

describe('画质错标 4K（根因③：扫描范围必须限定在播放器容器内）', () => {
  const src = read('src/main/cctv/page-isolator.ts');

  it('存在 findPlayerRoot / isQualityCandidate 两个收敛入口', () => {
    expect(src).toMatch(/function findPlayerRoot\(/);
    expect(src).toMatch(/function isQualityCandidate\(/);
  });

  it('三个扫描函数全部走 isQualityCandidate（readQualities / collectQualityPath / openQualityMenu）', () => {
    for (const fn of ['function readQualities(', 'function collectQualityPath(', 'function openQualityMenu(']) {
      const at = src.indexOf(fn);
      expect(at, `找不到 ${fn}`).toBeGreaterThan(-1);
      const body = src.slice(at, at + 1500);
      expect(body, `${fn} 没有走 isQualityCandidate`).toMatch(/isQualityCandidate\(el, root\)/);
    }
  });

  it('`<a href>` 一律不参评（「4K 专区」就是站外链接）', () => {
    const at = src.indexOf('function isQualityCandidate(');
    const body = src.slice(at, at + 700);
    expect(body).toMatch(/el\.tagName === 'A' && el\.hasAttribute\('href'\)/);
    expect(body).toMatch(/closest\('a\[href\]'\)/);
  });

  it('header / nav / footer 及其后代不参评', () => {
    const at = src.indexOf('function insideChrome(');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 800);
    expect(body).toMatch(/HEADER/);
    expect(body).toMatch(/NAV/);
    expect(body).toMatch(/FOOTER/);
  });

  it('readQualities 不再从 document 直接扫全页（必须是 root.querySelectorAll）', () => {
    const at = src.indexOf('function readQualities(');
    const body = src.slice(at, at + 1400);
    expect(body).toMatch(/root\.querySelectorAll\(/);
    expect(body).not.toMatch(/document\.querySelectorAll\('a,button/);
  });

  it('PLAYER_HINT 不含裸 video（否则会停在 video-holder，把兄弟控制条排除掉）', () => {
    const at = src.indexOf('var PLAYER_HINT');
    expect(at).toBeGreaterThan(-1);
    const line = src.slice(at, src.indexOf('\n', at));
    expect(line).not.toMatch(/\|video\|/);
  });
});

describe('隔离脚本必须强制露出视频（黑屏兜底）', () => {
  const src = read('src/main/cctv/page-isolator.ts');

  it('forceRevealIfPlaying 在 isolate() 里被调用', () => {
    expect(src).toMatch(/function forceRevealIfPlaying\(/);
    /** v4.2.7：isolate() 加了 observer disconnect/reconnect 外壳，主流程在 isolateCore() */
    const at = src.indexOf('function isolateCore(');
    const body = src.slice(at, at + 2200);
    expect(body).toMatch(/forceRevealIfPlaying\(doc\)/);
  });

  it('它只看视频自己有没有帧，不依赖任何扫描结果', () => {
    const at = src.indexOf('function forceRevealIfPlaying(');
    const body = src.slice(at, at + 1500);
    expect(body).toMatch(/videoWidth > 0/);
    expect(body).toMatch(/readyState >= 2/);
  });

  it('video + 整条祖先链 + html/body 全部强制可见', () => {
    const at = src.indexOf('function forceRevealIfPlaying(');
    const body = src.slice(at, at + 1800);
    // video 三件套
    expect(body).toMatch(/setImportant\(v, 'visibility', 'visible'\)/);
    expect(body).toMatch(/setImportant\(v, 'opacity', '1'\)/);
    expect(body).toMatch(/setImportant\(v, 'display', 'block'\)/);
    // 祖先链
    expect(body).toMatch(/collectChain\(v, doc\)/);
    // html / body
    expect(body).toMatch(/doc\.documentElement/);
    expect(body).toMatch(/doc\.body/);
  });
});

/* ============================================================
   运行时行为：真跑编译产物（vm + 假 DOM）
   ============================================================ */

import vm from 'node:vm';

interface El {
  tagName: string; id: string; className: string;
  style: Record<string, string> & { setProperty(k: string, v: string): void };
  children: El[]; parentElement: El | null; attrs: Record<string, string>;
  textContent: string; clientWidth: number; clientHeight: number;
  videoWidth: number; videoHeight: number; readyState: number;
  ownerDocument?: unknown;
  setAttribute(k: string, v: string): void; getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean; removeAttribute(k: string): void;
  appendChild(c: El): El; removeChild(c: El): El;
  addEventListener(): void; dispatchEvent(): boolean; click(): void;
  matches(s: string): boolean; querySelectorAll(s: string): El[];
  getBoundingClientRect(): { width: number; height: number };
  contains(o: El | null): boolean;
  closest?(s: string): El | null;
}

function mk(tag: string, init: Partial<El> & { text?: string } = {}): El {
  const el: El = {
    tagName: tag.toUpperCase(),
    id: init.id ?? '',
    className: init.className ?? '',
    style: {} as El['style'],
    children: [], parentElement: null, attrs: {},
    textContent: init.text ?? '',
    clientWidth: init.clientWidth ?? 0,
    clientHeight: init.clientHeight ?? 0,
    videoWidth: init.videoWidth ?? 0,
    videoHeight: init.videoHeight ?? 0,
    readyState: init.readyState ?? 0,
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; },
    addEventListener() { /* */ },
    dispatchEvent() { return true; },
    click() { /* */ },
    matches(sel) {
      if (sel.includes(',')) return sel.split(',').some((s) => this.matches(s.trim()));
      if (sel === '*') return true;
      if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      const m = /^([a-z0-9]+)\[([a-z-]+)\]$/i.exec(sel);
      if (m) return this.tagName === m[1]!.toUpperCase() && this.hasAttribute(m[2]!);
      return this.tagName === sel.toUpperCase();
    },
    querySelectorAll(sel) {
      const out: El[] = [];
      const walk = (n: El): void => { for (const c of n.children) { out.push(c); walk(c); } };
      walk(this);
      return out.filter((e) => e.matches(sel));
    },
    getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; },
    contains(o) { if (!o) return false; if (o === this) return true; return this.children.some((c) => c.contains(o)); },
    closest(s) {
      let cur: El | null = this;
      while (cur) { if (cur.matches(s)) return cur; cur = cur.parentElement; }
      return null;
    },
  };
  el.style = {
    setProperty(k: string, v: string) { (this as unknown as Record<string, string>)[k] = v; },
  } as El['style'];
  for (const [k, v] of Object.entries(init)) { if (k !== 'text') (el as unknown as Record<string, unknown>)[k] = v; }
  return el;
}

/**
 * 造一个"玩家页顶部导航里挂着 4K 专区链接"的页面：
 *
 *   body
 *     └─ #app
 *          ├─ header.nav-bar
 *          │     └─ a[href="/4K/index.shtml"]  「4K 专区」   ← 绝不能被当成画质档位
 *          └─ div.player-wrap
 *                ├─ div.ctrl-bar（档位：标清 / 高清 / 超清 / 1080P 登录解锁）
 *                └─ div.video-holder > video（readyState=4, videoWidth=1280）
 */
function buildPageWithNav4K(): {
  sandbox: Record<string, unknown>; body: El; video: El; nav4k: El; ctrl: El;
} {
  const html = mk('html');
  const head = mk('head');
  const body = mk('body');
  html.appendChild(head);
  html.appendChild(body);

  const app = mk('div', { id: 'app', clientWidth: 1280, clientHeight: 720 });
  body.appendChild(app);

  const nav = mk('header', { className: 'nav-bar', text: '央视网 首页 直播' });
  app.appendChild(nav);
  const nav4k = mk('a', { className: 'nav-link', text: '4K 专区', clientWidth: 80, clientHeight: 28 });
  nav4k.setAttribute('href', '/4K/index.shtml');
  nav.appendChild(nav4k);
  /** 再挂一个"4K"短文本（有些官网直接写 4K 两个字） */
  const nav4kShort = mk('a', { className: 'nav-link', text: '4K', clientWidth: 40, clientHeight: 28 });
  nav4kShort.setAttribute('href', '/4K/index.shtml');
  nav.appendChild(nav4kShort);

  const wrap = mk('div', { className: 'player-wrap', clientWidth: 1280, clientHeight: 720 });
  app.appendChild(wrap);

  const ctrl = mk('div', { className: 'ctrl-bar', clientWidth: 1280, clientHeight: 40 });
  wrap.appendChild(ctrl);
  for (const label of ['标清', '高清', '超清', '1080P 登录解锁']) {
    const q = mk('div', { className: 'q-item', text: label, clientWidth: 60, clientHeight: 24 });
    q.setAttribute('tabindex', '0');
    ctrl.appendChild(q);
  }

  const holder = mk('div', { className: 'video-holder' });
  wrap.appendChild(holder);
  const video = mk('video', {
    id: 'main', clientWidth: 1280, clientHeight: 720,
    videoWidth: 1280, videoHeight: 720, readyState: 4,
  });
  (video as unknown as { volume: number; muted: boolean }).volume = 1;
  (video as unknown as { volume: number; muted: boolean }).muted = false;
  holder.appendChild(video);

  const all = (): El[] => [html, body, ...(() => {
    const out: El[] = [];
    const walk = (n: El): void => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(body);
    return out;
  })()];

  const doc = {
    head, body, documentElement: html,
    getElementById: (id: string) => all().find((e) => e.id === id) ?? null,
    querySelector: (s: string) => all().find((e) => e.matches(s)) ?? null,
    querySelectorAll: (s: string) => all().filter((e) => e.matches(s)),
    createElement: (t: string) => mk(t),
    addEventListener() { /* */ }, removeEventListener() { /* */ },
  } as unknown as Record<string, unknown>;

  const fakeView = { getComputedStyle: (el: El) => ({ position: String(el.style.position ?? ''), cursor: 'auto' }) };
  for (const el of all()) el.ownerDocument = { defaultView: fakeView };

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const sb: Record<string, unknown> = {
    document: doc, console,
    setTimeout: (fn: () => void, ms?: number) => { const t = setTimeout(fn, Math.min(ms ?? 0, 4)); timers.push(t); return t; },
    clearTimeout, setInterval: (fn: () => void, ms?: number) => { const i = setInterval(fn, Math.min(ms ?? 0, 4)); intervals.push(i); return i; },
    clearInterval,
    requestAnimationFrame: (fn: () => void) => { const t = setTimeout(fn, 0); timers.push(t); return t; },
    MutationObserver: class { observe(): void { /* */ } disconnect(): void { /* */ } takeRecords(): [] { return []; } },
    MouseEvent: class { constructor() { /* */ } },
    Event: class { constructor() { /* */ } },
    getComputedStyle: fakeView.getComputedStyle,
  };
  sb['window'] = sb;
  /** 测试结束统一清（挂到 sandbox 上，调用方手动清） */
  (sb as Record<string, unknown>)['__cleanup'] = () => {
    for (const t of timers) clearTimeout(t);
    for (const i of intervals) clearInterval(i);
  };
  return { sandbox: sb, body, video, nav4k, ctrl };
}

describe('运行时：顶部导航的「4K」绝不能被当成画质档位', () => {
  const ISOLATOR = join(ROOT, 'dist', 'cctv', 'page-isolator.js');

  it('读到的档位里没有来自 <nav> 的 4K', () => {
    const code = readFileSync(ISOLATOR, 'utf8');
    const { sandbox, nav4k } = buildPageWithNav4K();
    vm.runInNewContext(code, sandbox);
    const api = (sandbox['window'] as Record<string, unknown>)['__SBX__'] as {
      isolate(): unknown;
      qualities(): Array<{ id: string; label: string; height: number }>;
    };
    api.isolate();
    const qs = api.qualities();
    // 读到了播放器自己的四档
    expect(qs.length).toBeGreaterThanOrEqual(4);
    // 绝不能出现 4K
    expect(qs.find((q) => q.label === '4K')).toBeUndefined();
    expect(qs.find((q) => q.height >= 2160)).toBeUndefined();
    // 站外链接本身没有被标记成档位
    expect(nav4k.getAttribute('data-sbx-q')).toBeNull();
    (sandbox as Record<string, unknown>)['__cleanup']?.();
  });

  it('autoUpgrade 不会点任何站外链接（4K 专区）', () => {
    const code = readFileSync(ISOLATOR, 'utf8');
    const { sandbox, nav4k } = buildPageWithNav4K();
    let navClicks = 0;
    nav4k.addEventListener = undefined as never;
    (nav4k as unknown as { click: () => void }).click = () => { navClicks++; };

    vm.runInNewContext(code, sandbox);
    const api = (sandbox['window'] as Record<string, unknown>)['__SBX__'] as {
      isolate(): unknown;
      autoUpgrade(loggedIn: boolean): { ok: boolean; label?: string };
    };
    api.isolate();
    const r = api.autoUpgrade(false);
    expect(navClicks).toBe(0);
    // 未登录时最高只到免登录的「超清」，绝不是 4K
    if (r.ok) expect(r.label).not.toBe('4K');
    (sandbox as Record<string, unknown>)['__cleanup']?.();
  });

  it('有帧的 video 被强制露出（visibility / opacity / display 三件套）', () => {
    const code = readFileSync(ISOLATOR, 'utf8');
    const { sandbox, video } = buildPageWithNav4K();
    vm.runInNewContext(code, sandbox);
    const api = (sandbox['window'] as Record<string, unknown>)['__SBX__'] as {
      isolate(): unknown; shielded(): boolean;
    };
    api.isolate();
    expect(video.style['visibility']).toBe('visible');
    expect(video.style['opacity']).toBe('1');
    expect(video.style['display']).toBe('block');
    expect(api.shielded()).toBe(false);
    (sandbox as Record<string, unknown>)['__cleanup']?.();
  });
});
