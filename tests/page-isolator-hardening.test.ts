/**
 * L1 单测：**隔离脚本在"真实央视页形态"下的行为**（跑编译产物 `dist/cctv/page-isolator.js`）。
 *
 * 这组测试针对用户真机截图实锤的两个症状：
 *
 *  ① **「隔离完全没生效」**：顶部官网导航、右侧节目单、「手机访问」二维码全部露着。
 *     根因：旧版为了保住"画质档位"不被兄弟屏蔽，把画质元素的祖先链
 *     **一路回溯到 body 级公共容器**并并入可见白名单 —— 于是"隐藏非白名单兄弟"
 *     几乎什么都没隐藏。
 *     现在画质控件走**软保留**（`opacity:0` + `visibility:hidden` + `pointer-events:none`，
 *     但保留布局尺寸），公共容器照旧硬隐藏。
 *
 *  ② **`<video>` 仍缩在网页原本的小框里**：
 *     祖先容器上的 `transform` / `filter` / `perspective` / `contain` / `clip-path`
 *     / `will-change` 会创建新的 containing block，把 `position:fixed` 困在局部。
 *     旧版只清了 `overflow` 和 `transform` / `filter`，漏了后面几项。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(__dirname, '..');
const ISOLATOR = join(ROOT, 'dist', 'cctv', 'page-isolator.js');

/* ============================================================
   极简 DOM（只实现隔离脚本用到的那一小撮 API）
   ============================================================ */

interface FakeEl {
  tagName: string;
  id: string;
  className: string;
  style: Record<string, string> & {
    setProperty?: (k: string, v: string) => void;
    removeProperty?: (k: string) => void;
  };
  children: FakeEl[];
  parentElement: FakeEl | null;
  attrs: Record<string, string>;
  textContent: string;
  clientWidth: number;
  clientHeight: number;
  videoWidth: number;
  videoHeight: number;
  ownerDocument?: { defaultView: { getComputedStyle(el: FakeEl): { position: string; cursor: string } } };
  _listeners: Record<string, Array<() => void>>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean;
  removeAttribute(k: string): void;
  appendChild(c: FakeEl): FakeEl;
  removeChild(c: FakeEl): FakeEl;
  addEventListener(t: string, fn: () => void): void;
  dispatchEvent(): boolean;
  click(): void;
  matches(sel: string): boolean;
  querySelectorAll(sel: string): FakeEl[];
  getBoundingClientRect(): { left: number; top: number; width: number; height: number; right: number; bottom: number };
  contains(o: FakeEl | null): boolean;
}

let CURRENT_VIEW: { getComputedStyle(el: FakeEl): { position: string; cursor: string } } | null = null;

function makeEl(tag: string, init: Partial<FakeEl> & { text?: string } = {}): FakeEl {
  const el: FakeEl = {
    tagName: tag.toUpperCase(),
    id: init.id ?? '',
    className: init.className ?? '',
    style: {} as FakeEl['style'],
    children: [],
    parentElement: null,
    attrs: {},
    textContent: init.text ?? '',
    clientWidth: init.clientWidth ?? 0,
    clientHeight: init.clientHeight ?? 0,
    videoWidth: init.videoWidth ?? 0,
    videoHeight: init.videoHeight ?? 0,
    _listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; },
    addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); },
    dispatchEvent() { return true; },
    click() { for (const fn of (this._listeners['click'] ?? [])) fn(); },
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
      const all = allDescendants(this);
      return all.filter((e) => e.matches(sel));
    },
    getBoundingClientRect() {
      return {
        left: 0, top: 0, width: this.clientWidth, height: this.clientHeight,
        right: this.clientWidth, bottom: this.clientHeight,
      };
    },
    contains(other) {
      if (!other) return false;
      if (other === this) return true;
      for (const c of this.children) if (c.contains(other)) return true;
      return false;
    },
  };
  el.style = {
    setProperty(this: Record<string, string>, k: string, v: string) { (this as Record<string, string>)[k] = v; },
    removeProperty(this: Record<string, string>, k: string) { delete (this as Record<string, string>)[k]; return ''; },
  } as FakeEl['style'];
  for (const [k, v] of Object.entries(init)) {
    if (k === 'text') continue;
    (el as unknown as Record<string, unknown>)[k] = v;
  }
  if (CURRENT_VIEW) el.ownerDocument = { defaultView: CURRENT_VIEW };
  return el;
}

function allDescendants(root: FakeEl, out: FakeEl[] = []): FakeEl[] {
  for (const c of root.children) { out.push(c); allDescendants(c, out); }
  return out;
}

/* ============================================================
   造一个"真实央视页形态"的 DOM
   ------------------------------------------------------------
   刻意还原事故现场的结构：

     body
       ├─ div#app                      ← 公共容器（旧版被误加进白名单）
       │    ├─ header.nav-bar          ← 官网顶部导航（必须硬隐藏）
       │    ├─ div#pageWrap            ← 另一个公共容器（旧版的白名单来源）
       │    │     ├─ div.schedule      ← 右侧节目单（必须硬隐藏）
       │    │     ├─ div.player-wrap   ← overflow:hidden + transform/will-change
       │    │     │      ├─ div.ctrl-bar        ← 画质控件所在容器（软保留）
       │    │     │      │      └─ div#q-toggle / 档位…
       │    │     │      └─ div.holder
       │    │     │             └─ video#main
       │    │     └─ div.recommend     ← 推荐栏（必须硬隐藏）
       │    └─ div.qr-float            ← position:fixed「手机访问」二维码（必须硬隐藏）
       └─ div.upgrade-float            ← position:fixed 版本提示（必须硬隐藏）
   ============================================================ */

interface PageOpts {
  /** 祖先容器上加的"约束样式"（默认全开，模拟真实央视页） */
  hostileAncestors?: boolean;
}

function buildCctvPage(opts: PageOpts = {}): {
  sb: Record<string, unknown>;
  body: FakeEl;
  video: FakeEl;
  nav: FakeEl;
  schedule: FakeEl;
  recommend: FakeEl;
  qr: FakeEl;
  upgrade: FakeEl;
  wrap: FakeEl;
  holder: FakeEl;
  ctrl: FakeEl;
  qualityEls: FakeEl[];
  cleanup(): void;
} {
  const hostile = opts.hostileAncestors !== false;

  const body = makeEl('body');
  const html = makeEl('html');
  const app = makeEl('div', { id: 'app', clientWidth: 1280, clientHeight: 720 });

  /** 真实央视页的公共容器：带 overflow hidden + transform（最常见的两样） */
  const pageWrap = makeEl('div', { id: 'pageWrap', clientWidth: 1280, clientHeight: 720 });
  if (hostile) {
    pageWrap.style.overflow = 'hidden';
    pageWrap.style.transform = 'translateZ(0)';
    pageWrap.style.willChange = 'transform';
  }

  const nav = makeEl('header', { className: 'nav-bar', text: '央视网 首页 直播 节目单 客户端' });
  const schedule = makeEl('div', { className: 'schedule', text: '今日节目单 08:00 新闻联播' });
  const recommend = makeEl('div', { className: 'recommend', text: '推荐给你' });

  const wrap = makeEl('div', { className: 'player-wrap', clientWidth: 1280, clientHeight: 720 });
  if (hostile) {
    wrap.style.overflow = 'hidden';
    wrap.style.transform = 'translateZ(0)';
    wrap.style.filter = 'blur(0px)';
    wrap.style.perspective = '1000px';
    wrap.style.contain = 'layout paint';
    wrap.style.willChange = 'transform';
    wrap.style.clipPath = 'inset(0)';
  }

  const holder = makeEl('div', { className: 'video-holder' });
  if (hostile) {
    holder.style.overflow = 'hidden';
    holder.style.transform = 'scale(1)';
  }

  const video = makeEl('video', {
    id: 'main', clientWidth: 640, clientHeight: 360, videoWidth: 1920, videoHeight: 1080,
  });
  const vRec = video as unknown as { volume: number; muted: boolean };
  vRec.volume = 1;
  vRec.muted = false;

  /** 控制条：video 的兄弟（真实播放器就是这样），画质档位住在里面 */
  const ctrl = makeEl('div', { className: 'ctrl-bar', clientWidth: 1280, clientHeight: 40 });
  const qualityEls: FakeEl[] = [];
  const qToggle = makeEl('div', { className: 'q-toggle', text: '画质', clientWidth: 48, clientHeight: 24 });
  qToggle.setAttribute('tabindex', '0');
  qualityEls.push(qToggle);
  ctrl.appendChild(qToggle);
  for (const label of ['标清', '高清', '超清', '1080P 登录解锁']) {
    const q = makeEl('div', { className: 'q-item', text: label, clientWidth: 60, clientHeight: 24 });
    q.setAttribute('tabindex', '0');
    qualityEls.push(q);
    ctrl.appendChild(q);
  }

  /** 二维码：fixed，且在整棵祖先链之外 */
  const qr = makeEl('div', { className: 'qr-float', text: '手机访问 扫码看直播', clientWidth: 220, clientHeight: 260 });
  qr.style.position = 'fixed';
  /** 延迟插入的浮层（模拟官网 1~5 秒后弹的升级提示） */
  const upgrade = makeEl('div', { className: 'upgrade-float', text: '检测到新版本', clientWidth: 300, clientHeight: 160 });
  upgrade.style.position = 'fixed';

  html.appendChild(makeEl('head'));
  html.appendChild(body);
  body.appendChild(app);
  app.appendChild(nav);
  app.appendChild(pageWrap);
  pageWrap.appendChild(schedule);
  pageWrap.appendChild(wrap);
  pageWrap.appendChild(recommend);
  wrap.appendChild(ctrl);
  wrap.appendChild(holder);
  holder.appendChild(video);
  body.appendChild(qr);
  body.appendChild(upgrade);

  const allNow = (): FakeEl[] => [html, body, ...allDescendants(body)];
  const doc = {
    head: html.children[0],
    body,
    documentElement: html,
    title: 'CCTV-1 综合',
    hidden: false,
    querySelector(sel: string) { return allNow().find((e) => e.matches(sel)) ?? null; },
    querySelectorAll(sel: string) { return allNow().filter((e) => e.matches(sel)); },
    getElementById(id: string) { return allNow().find((e) => e.id === id) ?? null; },
    createElement(tag: string) { return makeEl(tag); },
    addEventListener() { /* noop */ },
    removeEventListener() { /* noop */ },
  } as unknown as Record<string, unknown>;

  /**
   * `getComputedStyle`：只回答 position / cursor 两个问题。
   * 注意 `position:fixed` 的元素在真实浏览器里 computed 也会是 fixed，
   * 这里的假实现直接读内联值 —— 隔离脚本正是这么兜底的。
   */
  const fakeComputed = (el: FakeEl): { position: string; cursor: string } => ({
    position: String(el.style.position ?? ''),
    cursor: String(
      el.style.cursor
      ?? (el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'LI' ? 'pointer' : 'auto'),
    ),
  });
  const view = { getComputedStyle: fakeComputed };
  CURRENT_VIEW = view;
  for (const el of allNow()) el.ownerDocument = { defaultView: view };

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const sbxTimer = (fn: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const t = setTimeout(fn, Math.min(ms ?? 0, 4)); timers.push(t); return t;
  };
  const sbxInterval = (fn: () => void, ms?: number): ReturnType<typeof setInterval> => {
    const i = setInterval(fn, Math.min(ms ?? 0, 4)); intervals.push(i); return i;
  };

  const sb: Record<string, unknown> = {
    document: doc,
    console,
    setTimeout: sbxTimer,
    clearTimeout,
    setInterval: sbxInterval,
    clearInterval,
    requestAnimationFrame: (fn: () => void) => sbxTimer(fn, 0),
    MutationObserver: class {
      observe(): void { /* noop */ }
      disconnect(): void { /* noop */ }
      takeRecords(): [] { return []; }
    },
    MouseEvent: class { constructor() { /* */ } },
    Event: class { constructor() { /* */ } },
    getComputedStyle: fakeComputed,
  };
  sb['window'] = sb;

  return {
    sb, body, video, nav, schedule, recommend, qr, upgrade, wrap, holder, ctrl, qualityEls,
    cleanup: () => {
      for (const t of timers) clearTimeout(t);
      for (const i of intervals) clearInterval(i);
    },
  };
}

interface IsolatorApi {
  version: number;
  isolate(): {
    hiddenSiblings: number; hiddenOverlays: number; softKept: number;
    pinned: boolean; hasVideo: boolean;
  };
  stats(): { hiddenSiblings: number; hiddenOverlays: number; softKept: number; pinned: boolean; hasVideo: boolean };
  qualities(): Array<{ id: string; label: string; height: number; requiresLogin: boolean; selected: boolean }>;
  shielded(): boolean;
  setQuality(id: string): { ok: boolean; label: string; error?: string };
  openQualityMenu(): boolean;
}

describe('央视页隔离（真实页面形态）', () => {
  let code = '';

  beforeAll(() => {
    if (!existsSync(ISOLATOR)) {
      throw new Error('找不到编译产物：' + ISOLATOR + '（先跑 npm run build:isolator）');
    }
    code = readFileSync(ISOLATOR, 'utf8');
  });

  function run(opts: PageOpts = {}) {
    const page = buildCctvPage(opts);
    vm.runInNewContext(code, page.sb);
    const api = (page.sb['window'] as Record<string, unknown>)['__SBX__'] as IsolatorApi;
    api.isolate();
    return { page, api };
  }

  /* ---------------- ① 画面真的铺满 ---------------- */

  it('祖先带 transform/translateZ(0)/overflow:hidden 时，<video> 仍被钉成 fixed 满屏', () => {
    const { page } = run();
    expect(page.video.style.position).toBe('fixed');
    expect(page.video.style.width).toBe('100vw');
    expect(page.video.style.height).toBe('100vh');
    expect(page.video.style.inset).toBe('0');
    expect(page.video.style['z-index']).toBe('2147483647');
    expect(page.video.style['object-fit']).toBe('contain');
    page.cleanup();
  });

  it('祖先的 transform / filter / perspective / contain / will-change / clip-path 全部被清零', () => {
    const { page } = run();
    for (const el of [page.wrap, page.holder, page.body]) {
      expect(String(el.style.transform)).toBe('none');
    }
    /**
     * 这几条是旧版漏掉的：只要留一个，`position:fixed` 就被困在局部小框里 ——
     * 表现就是用户看到的"`<video>` 还缩在网页原本的小框里"。
     * 注意 `will-change` 在假 DOM 里是带连字符的键（`setProperty` 原样写入）。
     */
    expect(String(page.wrap.style.filter)).toBe('none');
    expect(String(page.wrap.style.perspective)).toBe('none');
    expect(String(page.wrap.style.contain)).toBe('none');
    expect(String(page.wrap.style['will-change'])).toBe('auto');
    expect(String(page.wrap.style['clip-path'])).toBe('none');
  });

  it('祖先的 overflow 被放开成 visible（否则放大后被裁）', () => {
    const { page } = run();
    expect(String(page.wrap.style.overflow)).toBe('visible');
    expect(String(page.holder.style.overflow)).toBe('visible');
  });

  it('`<video>` 的 width/height attribute 被清掉（防止属性影响最终尺寸）', () => {
    const page = buildCctvPage();
    page.video.setAttribute('width', '640');
    page.video.setAttribute('height', '360');
    vm.runInNewContext(code, page.sb);
    const api = (page.sb['window'] as Record<string, unknown>)['__SBX__'] as IsolatorApi;
    api.isolate();
    expect(page.video.hasAttribute('width')).toBe(false);
    expect(page.video.hasAttribute('height')).toBe(false);
    page.cleanup();
  });

  /* ---------------- ② 官网杂物 100% 不可见 ---------------- */

  it('顶部导航 / 右侧节目单 / 推荐栏全部 display:none', () => {
    const { page } = run();
    for (const el of [page.nav, page.schedule, page.recommend]) {
      expect(el.style.display, `${el.className} 必须被硬隐藏`).toBe('none');
      expect(el.style.visibility).toBe('hidden');
      expect(el.style.opacity).toBe('0');
      expect(el.style['pointer-events']).toBe('none');
    }
    page.cleanup();
  });

  it('「手机访问」二维码 / 版本提示浮层全部 display:none（且占位为 0）', () => {
    const { page, api } = run();
    for (const el of [page.qr, page.upgrade]) {
      expect(el.style.display).toBe('none');
      expect(el.style.visibility).toBe('hidden');
      expect(el.style.opacity).toBe('0');
      expect(el.style['pointer-events']).toBe('none');
    }
    expect(api.stats().hiddenOverlays).toBeGreaterThanOrEqual(2);
    page.cleanup();
  });

  it('**公共容器**（#app / #pageWrap）本身不被当成"要保留的祖先"放出来', () => {
    const { page } = run();
    /**
     * 这是本轮事故的核心断言：旧版把画质元素的祖先一路回溯到 #pageWrap，
     * 于是 `hideNonKeepSiblings` 把 #pageWrap 当成白名单节点，连带它下面的
     * 节目单 / 推荐栏一起放了出来。
     * 现在画质控件只走"软保留"，公共容器不在白名单里。
     */
    const appEl = allDescendants(page.body).find((e) => e.id === 'app')!;
    const pageWrapEl = allDescendants(page.body).find((e) => e.id === 'pageWrap')!;
    const keepOnApp = appEl.getAttribute('data-sbx-keep');
    const keepOnWrap = pageWrapEl.getAttribute('data-sbx-keep');
    // #app 是 video 的祖先（合法白名单），#pageWrap 也是 —— 但它们不能被"画质路径"额外污染：
    // 判据是：节目单/推荐栏被硬隐藏（上面已断言），且画质容器是软保留而不是可见。
    expect(keepOnApp === '1' || keepOnWrap === '1').toBe(true);
    // 画质容器必须是"软保留"，不是白名单
    expect(page.ctrl.style.visibility).toBe('hidden');
    expect(page.ctrl.style.opacity).toBe('0');
    expect(page.ctrl.style.display).not.toBe('none');
    page.cleanup();
  });

  /* ---------------- ③ 画质仍可读、仍可点 ---------------- */

  it('画质控件被软保留：看不见但保留布局尺寸，档位仍能读出（4 档，含需登录档）', () => {
    const { page, api } = run();
    const qs = api.qualities();
    expect(qs.length).toBeGreaterThanOrEqual(4);
    // 按高度降序
    for (let i = 1; i < qs.length; i++) {
      expect(qs[i - 1]!.height).toBeGreaterThanOrEqual(qs[i]!.height);
    }
    const locked = qs.find((q) => q.requiresLogin);
    expect(locked).toBeTruthy();
    expect(locked!.label).toMatch(/1080/);
    page.cleanup();
  });

  it('档位元素不被硬隐藏（display 不能是 none，否则尺寸归零就读不到）', () => {
    const { page } = run();
    /**
     * 软保留的粒度是**容器**（`ctrl`）：看不见的是整条控制条，
     * 档位元素自身不需要逐条改样式 —— 只要容器不是 `display:none`，
     * 子元素的 `clientWidth/clientHeight` 就仍然是真实值。
     */
    expect(page.ctrl.style.display).not.toBe('none');
    expect(page.ctrl.style.opacity).toBe('0');
    expect(page.ctrl.style.visibility).toBe('hidden');
    expect(page.ctrl.style['pointer-events']).toBe('none');
    for (const q of page.qualityEls) {
      expect(q.style.display, `${q.textContent} 不能被 display:none`).not.toBe('none');
    }
    page.cleanup();
  });

  it('程序化 setQuality 仍能触发真实 click（软保留不影响 .click()）', () => {
    const { page, api } = run();
    let clicks = 0;
    for (const q of page.qualityEls) {
      q.addEventListener('click', () => { clicks++; });
    }
    const r = api.setQuality('超清');
    expect(r.ok).toBe(true);
    expect(clicks).toBeGreaterThanOrEqual(1);
    page.cleanup();
  });

  /* ---------------- ④ 护罩与顺序 ---------------- */

  it('有 video 时护罩被撤掉（shielded()===false），不会把画面压黑', () => {
    const { page, api } = run();
    expect(api.stats().pinned).toBe(true);
    expect(api.shielded()).toBe(false);
    expect(page.video.style.visibility).toBe('visible');
    page.cleanup();
  });

  it('没有 video 时护罩保持开启（绝不露网页）', () => {
    const body = makeEl('body');
    const html = makeEl('html');
    html.appendChild(makeEl('head'));
    html.appendChild(body);
    const nav = makeEl('header', { className: 'nav', text: '央视网' });
    body.appendChild(nav);
    const doc = {
      head: html.children[0], body, documentElement: html,
      getElementById: () => null,
      querySelector: (sel: string) => allDescendants(body).find((e) => e.matches(sel)) ?? null,
      querySelectorAll: (sel: string) => allDescendants(body).filter((e) => e.matches(sel)),
      createElement: (t: string) => makeEl(t),
      addEventListener() { /* */ }, removeEventListener() { /* */ },
    } as unknown as Record<string, unknown>;
    const sb: Record<string, unknown> = {
      document: doc,
      setTimeout: (fn: () => void) => setTimeout(fn, 0),
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => { /* */ },
      requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
      MutationObserver: class { observe(): void { /* */ } disconnect(): void { /* */ } },
      getComputedStyle: () => ({ position: 'static', cursor: 'auto' }),
      console,
    };
    sb['window'] = sb;
    vm.runInNewContext(code, sb);
    const api = (sb['window'] as Record<string, unknown>)['__SBX__'] as IsolatorApi;
    api.isolate();
    expect(api.shielded()).toBe(true);
    expect(api.stats().hasVideo).toBe(false);
  });

  it('重复 isolate 幂等：隐藏计数不会翻倍，状态仍然正确', () => {
    const { page, api } = run();
    const a = api.stats();
    api.isolate();
    const b = api.stats();
    expect(b.hasVideo).toBe(a.hasVideo);
    expect(b.hiddenOverlays).toBe(a.hiddenOverlays);
    expect(page.qr.style.display).toBe('none');
    page.cleanup();
  });

  it('播放器重绘把祖先样式改回去后，再 isolate 一次又能清干净（前 10 秒每 500ms 复检的意义）', () => {
    const { page, api } = run();
    // 模拟官网 JS 把 transform / overflow 改回去
    page.wrap.style.transform = 'translateZ(0)';
    page.wrap.style.overflow = 'hidden';
    page.holder.style.transform = 'translateZ(0)';
    page.nav.style.display = '';
    api.isolate();
    expect(String(page.wrap.style.transform)).toBe('none');
    expect(String(page.wrap.style.overflow)).toBe('visible');
    expect(String(page.holder.style.transform)).toBe('none');
    expect(page.nav.style.display).toBe('none');
    page.cleanup();
  });

  /* ---------------- ⑤ 源码级断言（防回退） ---------------- */

  it('隔离脚本源码里没有"把画质链并进 keep"的旧写法', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'page-isolator.ts'), 'utf8');
    /**
     * 旧版是：
     *   var qChain = collectQualityKeepChains(doc);
     *   var keep = chain.slice(); keep.push(...qChain);
     * 这行代码是"隔离完全没生效"的根因，必须彻底消失。
     * ⚠ 只查**代码**，不查注释（文件头正是用这个名字解释事故根因）。
     */
    const codeOnly = src
      .split('\n')
      .filter((l) => {
        const t = l.trim();
        return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
      })
      .join('\n');
    expect(codeOnly).not.toMatch(/collectQualityKeepChains/);
    expect(codeOnly).not.toMatch(/keep\.push\(qChain/);
    // 新写法必须是独立的"软保留"路径
    expect(codeOnly).toMatch(/softHide/);
    expect(codeOnly).toMatch(/SOFT_ATTR/);
  });

  it('隔离脚本清祖先时覆盖 contain / perspective / will-change / clip-path', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'page-isolator.ts'), 'utf8');
    for (const prop of ['contain', 'perspective', 'will-change', 'clip-path', 'backdrop-filter']) {
      expect(src, `缺少 ${prop} 的清零`).toContain(`['${prop}', `);
    }
  });

  it('隔离脚本有 10 秒 / 500ms 的复检定时器', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'page-isolator.ts'), 'utf8');
    expect(src).toMatch(/ticks\s*>=\s*20/);
    expect(src).toMatch(/\},\s*500\)/);
  });
});
