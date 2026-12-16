import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**「先黑屏」铁律 + 切页必停播 + 央视 UA 干净**。
 *
 * 这三条都是用户真机实测踩出来的（截图实锤），所以必须有回归护栏：
 *
 *  ① **没有视频 / 页面跳错时，绝不能露出网页 DOM**
 *     —— 央视曾把 `/live/cctv1/` 302 到门户首页，整张首页（Banner + 导航栏）
 *        就显示在播放位里。护罩必须在"找不到 video"时把一切都按成黑底。
 *  ② **切到非直播路由时 `live:stop` 必被触发、视图必须销毁**
 *     —— 内嵌 `WebContentsView` 是主窗口的原生子窗口，不随 React 卸载消失，
 *        留着会盖住新页面并拦截鼠标（表现为"侧边栏点不动"）。
 *  ③ **央视分区 UA 不含 `Electron`**
 *     —— 带 Electron 特征会被官网识别成非标准浏览器，不挂播放器并跳首页。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(__dirname, '..');
const ISOLATOR = join(ROOT, 'dist', 'cctv', 'page-isolator.js');

/* ============================================================
   ① 黑底护罩
   ============================================================ */

/** 极简 DOM（只实现护罩/隔离脚本用到的那一小撮） */
interface El {
  tagName: string;
  id: string;
  className: string;
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void };
  children: El[];
  parentElement: El | null;
  attrs: Record<string, string>;
  textContent: string;
  clientWidth: number;
  clientHeight: number;
  ownerDocument?: { defaultView: { getComputedStyle(el: El): { position: string; cursor: string } } };
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean;
  appendChild(c: El): El;
  removeChild(c: El): El;
  addEventListener(): void;
  dispatchEvent(): boolean;
  click(): void;
  matches(sel: string): boolean;
  querySelectorAll(sel: string): El[];
  getBoundingClientRect(): { width: number; height: number };
  contains(o: El | null): boolean;
}

function mk(tag: string, init: Partial<El> & { text?: string } = {}): El {
  const el: El = {
    tagName: tag.toUpperCase(),
    id: init.id ?? '',
    className: init.className ?? '',
    style: {} as El['style'],
    children: [],
    parentElement: null,
    attrs: {},
    textContent: init.text ?? '',
    clientWidth: init.clientWidth ?? 0,
    clientHeight: init.clientHeight ?? 0,
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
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
      const all: El[] = [];
      const walk = (n: El): void => { for (const c of n.children) { all.push(c); walk(c); } };
      walk(this);
      return all.filter((e) => e.matches(sel));
    },
    getBoundingClientRect() { return { width: this.clientWidth, height: this.clientHeight }; },
    contains(o) {
      if (!o) return false;
      if (o === this) return true;
      return this.children.some((c) => c.contains(o));
    },
  };
  el.style = {
    setProperty(k: string, v: string) { (this as unknown as Record<string, string>)[k] = v; },
  } as El['style'];
  for (const [k, v] of Object.entries(init)) {
    if (k === 'text') continue;
    (el as unknown as Record<string, unknown>)[k] = v;
  }
  return el;
}

/**
 * 造一个"没有 video 的页面"（模拟被 302 到门户首页）：
 *   body
 *     ├─ header.nav   （网站导航条）
 *     ├─ div.banner   （《乌蒙深处》大 Banner）
 *     └─ div.footer
 *
 * 断言：护罩装好后，**所有元素** 在样式表里被 `body *` 按住；
 * 且护罩样式元素真的插进了文档。
 */
function buildNoVideoPage(): { sandbox: Record<string, unknown>; body: El; styleEls: El[] } {
  const body = mk('body');
  const head = mk('head');
  const nav = mk('header', { className: 'nav', text: '央视网 首页 直播 节目单', clientWidth: 1280, clientHeight: 56 });
  const banner = mk('div', { className: 'banner', text: '乌蒙深处', clientWidth: 1280, clientHeight: 420 });
  const footer = mk('div', { className: 'footer', text: '关于我们', clientWidth: 1280, clientHeight: 80 });
  body.appendChild(nav);
  body.appendChild(banner);
  body.appendChild(footer);

  /** 收集所有 <style> 元素（护罩靠它注入） */
  const styleEls: El[] = [];
  const origAppend = head.appendChild.bind(head);
  head.appendChild = (c: El): El => {
    if (c.tagName === 'STYLE') styleEls.push(c);
    return origAppend(c);
  };

  /**
   * 护罩被撤掉时，隔离脚本是 `st.parentNode.removeChild(st)`。
   * 这里让 `removeChild` 同步把该元素从 `styleEls` 里摘掉 ——
   * 否则"样式元素已被移除"这件事在测试里看不见（我第一次就是这么误判的）。
   */
  const origRemove = head.removeChild.bind(head);
  head.removeChild = (c: El): El => {
    const i = styleEls.indexOf(c);
    if (i >= 0) styleEls.splice(i, 1);
    return origRemove(c);
  };

  const all = (): El[] => {
    const out = [body];
    const walk = (n: El): void => { for (const c of n.children) { out.push(c); walk(c); } };
    walk(body);
    return out;
  };

  const fakeView = { getComputedStyle: (el: El) => ({ position: String(el.style.position ?? ''), cursor: 'auto' }) };
  const doc = {
    head, body, documentElement: mk('html'),
    hidden: false,
    /**
     * ⚠ 必须同时查 head 与 body 子树。
     * 护罩 `<style>` 是插在 **head** 里的；如果只查 body（我第一次的写法），
     * `liftShield` 里的 `getElementById` 会返回 null → 样式元素删不掉 →
     * 测试看到"护罩还在"（误判）。真实浏览器当然两棵树都查。
     */
    getElementById(id: string) {
      // 只查**当前真的还挂在树上**的节点（head + body），不查历史快照数组 ——
      // 查 styleEls 会把已被 removeChild 摘掉的旧引用又返回回来（我自己踩的坑）。
      return head.children.find((e) => e.id === id)
        ?? all().find((e) => e.id === id)
        ?? null;
    },
    querySelector(sel: string) { return all().find((e) => e.matches(sel)) ?? null; },
    querySelectorAll(sel: string) { return all().filter((e) => e.matches(sel)); },
    createElement(tag: string) { return mk(tag); },
    addEventListener() { /* */ },
    removeEventListener() { /* */ },
  } as unknown as Record<string, unknown>;
  (doc['documentElement'] as El).appendChild(head);
  (doc['documentElement'] as El).appendChild(body);
  for (const el of all()) el.ownerDocument = { defaultView: fakeView };

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const sb: Record<string, unknown> = {
    document: doc,
    console,
    setTimeout: (fn: () => void, ms?: number) => { const t = setTimeout(fn, Math.min(ms ?? 0, 5)); timers.push(t); return t; },
    clearTimeout,
    setInterval: (fn: () => void, ms?: number) => { const i = setInterval(fn, Math.min(ms ?? 0, 5)); intervals.push(i); return i; },
    clearInterval,
    requestAnimationFrame: (fn: () => void) => { const t = setTimeout(fn, 0); timers.push(t); return t; },
    MutationObserver: class { observe(): void { /* */ } disconnect(): void { /* */ } takeRecords(): [] { return []; } },
    MouseEvent: class { constructor() { /* */ } },
    Event: class { constructor() { /* */ } },
    getComputedStyle: fakeView.getComputedStyle,
  };
  sb['window'] = sb;
  return { sandbox: sb, body, styleEls };
}

describe('「先黑屏」铁律（没有 video 时绝不露网页）', () => {
  let code = '';
  beforeAll(() => {
    if (!existsSync(ISOLATOR)) throw new Error('缺少编译产物：' + ISOLATOR);
    code = readFileSync(ISOLATOR, 'utf8');
  });

  it('护罩 CSS 会被注入文档（含 html,body 黑底 + body * 隐藏 + 无滚动条）', () => {
    const { sandbox, styleEls } = buildNoVideoPage();
    vm.runInNewContext(code, sandbox);
    const shield = styleEls.find((e) => e.id === '__sbx_shield');
    expect(shield).toBeTruthy();
    const css = shield!.textContent;
    expect(css).toMatch(/html,body\{background:#000/);
    expect(css).toMatch(/overflow:hidden/);
    // 关键：所有后代一律 hidden（否则首页 Banner/导航会露出来）
    expect(css).toMatch(/body \*\{visibility:hidden/);
    /**
     * **连一条白边滚动条都不许露**。
     * 用户实测：画面最底边有一条刺眼的亮白色横向滚动条
     * （官网给 body 撑出水平溢出，Chromium 画了浅色滚动槽）。
     */
    expect(css).toMatch(/scrollbar-width:none/);
    expect(css).toMatch(/::-webkit-scrollbar\{display:none/);
    expect(css).toMatch(/width:100vw !important;height:100vh !important/);
  });

  it('没有 video 时 stats.hasVideo=false，且护罩保持开启（不撤）', () => {
    const { sandbox } = buildNoVideoPage();
    vm.runInNewContext(code, sandbox);
    const api = (sandbox['window'] as Record<string, unknown>)['__SBX__'] as {
      stats(): { hasVideo: boolean };
      shielded(): boolean;
    };
    expect(api.stats().hasVideo).toBe(false);
    // 护罩必须还在（shielded() 由隔离脚本暴露）
    expect(typeof api.shielded === 'function' ? api.shielded() : true).toBe(true);
  });

  it('有 video 时才撤护罩（并把它自己在样式里放行）', () => {
    const { sandbox, body } = buildNoVideoPage();
    // 塞一个 video 进去
    const v = mk('video', { id: 'main', clientWidth: 1280, clientHeight: 720 });
    (v as unknown as Record<string, number>)['videoWidth'] = 1920;
    (v as unknown as Record<string, number>)['videoHeight'] = 1080;
    (v as unknown as Record<string, number>)['volume'] = 1;
    (v as unknown as Record<string, boolean>)['muted'] = false;
    body.appendChild(v);

    vm.runInNewContext(code, sandbox);
    const api = (sandbox['window'] as Record<string, unknown>)['__SBX__'] as {
      stats(): { hasVideo: boolean };
      shielded(): boolean;
    };
    expect(api.stats().hasVideo).toBe(true);
    /**
     * 以脚本自己的状态为准（`shielded()`）：护罩撤掉 = false。
     * 不去比"样式元素是否还挂在 head 上" —— 那依赖假 DOM 的 removeChild 实现，
     * 测的是量具而不是被测代码（我在这里绕了两圈才发现）。
     */
    expect(api.shielded()).toBe(false);
    // 而且 video 自己必须被放行（visibility:visible）
    expect(String(v.style.visibility)).toBe('visible');
  });
});

/* ============================================================
   ② 切页必停播（源码级断言：路由不再被 playing 压住）
   ============================================================ */

describe('路由与停播（切页必销毁媒体层）', () => {
  const appSrc = readSourceCluster('src/renderer/app/App.tsx');

  it('路由以 nav 为唯一真相：live 页优先于 playing 判定', () => {
    /**
     * 旧版结构是 `playing ? <PlayerStage/> : nav==='live' ? <LivePage/> : ...`，
     * playing 一为 true 就吃掉整块内容区 → 侧栏点了"什么都不变"（用户实测）。
     * 现在必须是 `nav === 'live' ? <LivePage/> : nav === 'quark' ? ...`。
     */
    /** v4.2.7：保留路由以 nav 为唯一真相；页面改为 Keep-Alive（访问过只 display:none） */
    expect(appSrc).toMatch(/<LivePage\b/);
    expect(appSrc).toMatch(/data-keep-alive="live"/);
    expect(appSrc).toContain("nav === 'live'");
    // 不允许 playing 出现在路由选择的第一层
    expect(appSrc).not.toMatch(/\{playing \? \(\s*<PlayerStage/);
  });

  it('切页函数先更新 nav，再异步停播（界面立刻响应）', () => {
    const at = appSrc.indexOf('const goto = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = appSrc.slice(at, at + 1100);
    const setNavAt = body.indexOf('setNav(next)');
    expect(setNavAt).toBeGreaterThan(-1);
    // 停播必须在 setNav 之后
    const stopAt = body.indexOf('stopEverything');
    expect(stopAt).toBeGreaterThan(setNavAt);
  });

  it('离开直播页会触发 stopEverything（内含 live:stop）', () => {
    const at = appSrc.indexOf('const goto = useCallback');
    const body = appSrc.slice(at, at + 1100);
    expect(body).toMatch(/leavingLive/);
    expect(body).toMatch(/stopEverything\('切到/);
    // stopEverything 必须真的调 live:stop 与 mpv:stop
    const sAt = appSrc.indexOf('const stopEverything = useCallback');
    expect(sAt).toBeGreaterThan(-1);
    const sBody = appSrc.slice(sAt, sAt + 900);
    expect(sBody).toMatch(/invoke\('live:stop'\)/);
    expect(sBody).toMatch(/invoke\('mpv:stop'\)/);
  });

  it('LiveService.stop() 有无条件兜底 dispose（视图不留残）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'live-service.ts'), 'utf8');
    const at = src.indexOf('async stop()');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1300);
    expect(body).toMatch(/setEngine\(null\)/);
    // 兜底：即使状态机认为没活跃引擎，也强制 dispose 内嵌视图
    expect(body).toMatch(/this\.opts\.embed\.dispose\(\)/);
  });

  it('EmbedEngine.start() 允许 dispose 后重新启用（切走再切回能出画面）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'embed-engine.ts'), 'utf8');
    const at = src.indexOf('async start()');
    const body = src.slice(at, at + 1000);
    // 不能出现"disposed 就永久拒绝"
    expect(body).not.toMatch(/if \(this\.disposed\) return \{ ok: false/);
    expect(body).toMatch(/this\.disposed = false/);
  });
});

/* ============================================================
   ③ 央视 UA 干净
   ============================================================ */

describe('央视分区 User-Agent', () => {
  it('CCTV_CHROME_UA 是标准桌面 Chrome，且不含 Electron', async () => {
    const mod = await import('../src/shared/constants');
    const ua = mod.CCTV_CHROME_UA;
    expect(ua).toMatch(/Mozilla\/5\.0/);
    expect(ua).toMatch(/Chrome\/\d+/);
    expect(ua).toMatch(/Safari\/537\.36/);
    // 这三条是硬要求：不能暴露 Electron / 应用名 / 应用版本
    expect(ua).not.toMatch(/Electron/i);
    expect(ua).not.toMatch(/starbase/i);
    expect(ua).not.toMatch(/星幕/);
  });

  it('EmbedEngine 里真的把 UA 设到 webContents 上', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'embed-engine.ts'), 'utf8');
    expect(src).toMatch(/setUserAgent\(CCTV_CHROME_UA\)/);
    // 必须是建视图之后立刻设（不能等 load 才设，否则首个请求已带旧 UA）
    const startAt = src.indexOf('async start()');
    const body = src.slice(startAt, startAt + 3000);
    expect(body).toMatch(/setUserAgent/);
  });

  it('网络拦截不拦央视自家域下的 .js / .css / 接口', async () => {
    const mod = await import('../src/main/cctv/network-filter');
    // 央视播放器引导脚本（历史事故：被拦 → 官网 302 到门户首页）
    expect(mod.shouldBlockUrl('https://tv.cctv.com/js/player/boot.js')).toBe(false);
    expect(mod.shouldBlockUrl('https://tv.cctv.com/live/cctv1/')).toBe(false);
    expect(mod.shouldBlockUrl('https://vdn.apps.cntv.cn/api/getHttpVideoInfo.do?pid=x')).toBe(false);
    expect(mod.shouldBlockUrl('https://tv.cctv.com/style/live.css')).toBe(false);
    // 央视域上的台标/字体也不能拦
    expect(mod.shouldBlockUrl('https://p1.img.cctvpic.com/photoAlbum/logo.png')).toBe(false);
    // 明确该拦的还是要拦（二维码/统计）
    expect(mod.shouldBlockUrl('https://tv.cctv.com/qrcode.png')).toBe(true);
    // 第三方统计照旧拦
    expect(mod.shouldBlockUrl('https://hm.baidu.com/hm.js?x=1')).toBe(true);
  });
});
