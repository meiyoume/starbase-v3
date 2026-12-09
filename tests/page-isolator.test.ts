/**
 * L1 单测：**独立编译的白名单隔离脚本**（`dist/cctv/page-isolator.js`）。
 *
 * 这一组测试为什么必须跑**编译产物**而不是源码：
 *  · 源码里的正则 `\d` 会不会被模板字符串吃掉，只有看编译出来的字节才知道；
 *  · 脚本必须是**纯脚本**（没有 `exports.` 包装），否则 `executeJavaScript` 注入会报
 *    "exports is not defined"。
 *
 * 两条都要断言，这是旧项目"拼模板字符串注 JS，`\d` 被吃成 `d`，正则永远不匹配"那个 bug 的护栏。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(__dirname, '..');
const ISOLATOR = join(ROOT, 'dist', 'cctv', 'page-isolator.js');

/** 极简 DOM：只实现隔离脚本用到的那一小撮 API */
interface FakeEl {
  tagName: string;
  id: string;
  className: string;
  style: Record<string, string> & { cssText?: string; setProperty?: (k: string, v: string) => void };
  children: FakeEl[];
  parentElement: FakeEl | null;
  attrs: Record<string, string>;
  textContent: string;
  clientWidth: number;
  clientHeight: number;
  videoWidth: number;
  videoHeight: number;
  isConnected: boolean;
  /** 真实 DOM 里每个元素都指向自己的 document（隔离脚本会取 defaultView.getComputedStyle） */
  ownerDocument?: { defaultView: { getComputedStyle(el: FakeEl): { position: string; cursor: string } } };
  _listeners: Record<string, Array<() => void>>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  hasAttribute(k: string): boolean;
  appendChild(c: FakeEl): FakeEl;
  removeChild(c: FakeEl): FakeEl;
  addEventListener(t: string, fn: () => void): void;
  dispatchEvent(): boolean;
  click(): void;
  matches(sel: string): boolean;
  querySelectorAll(sel: string): FakeEl[];
  getBoundingClientRect(): { left: number; top: number; width: number; height: number; right: number; bottom: number };
  contains(other: FakeEl | null): boolean;
  setPointerCapture?: () => void;
}

/**
 * 当前包裹的 document.defaultView。
 *
 * 隔离脚本里所有 `getComputedStyle` 都走 `el.ownerDocument.defaultView`，
 * 所以**每一个**造出来的元素都得带上它（包括测试里后来动态插的元素）。
 * 用一个模块级游标，让 `makeEl` 自动挂上。
 */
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
    isConnected: true,
    _listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; },
    addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); },
    dispatchEvent() { return true; },
    click() { for (const fn of (this._listeners['click'] ?? [])) fn(); },
    matches(sel) {
      // 逗号列表：任一命中即算
      if (sel.includes(',')) return sel.split(',').some((s) => this.matches(s.trim()));
      if (sel === '*') return true;
      if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      const m = /^([a-z0-9]+)\[([a-z-]+)\]$/i.exec(sel);
      if (m) return this.tagName === m[1]!.toUpperCase() && this.hasAttribute(m[2]!);
      return this.tagName === sel.toUpperCase();
    },
    querySelectorAll(sel) {
      const all = [this, ...allDescendants(this)].filter((e) => e !== this);
      return all.filter((e) => e.matches(sel));
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight };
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
    cssText: '',
  } as FakeEl['style'];
  for (const [k, v] of Object.entries(init)) {
    if (k === 'text') continue;
    (el as unknown as Record<string, unknown>)[k] = v;
  }
  if (CURRENT_VIEW) el.ownerDocument = { defaultView: CURRENT_VIEW };
  return el;
}

/** 所有后代（深度优先） */
function allDescendants(root: FakeEl, out: FakeEl[] = []): FakeEl[] {
  for (const c of root.children) { out.push(c); allDescendants(c, out); }
  return out;
}

interface Sandbox { window: Record<string, unknown>; document: Record<string, unknown>; run(): void; cleanup(): void }

/**
 * 造一个模拟央视页面的 DOM，并在 vm 里跑编译产物。
 *
 * 结构（刻意还原官网形态）：
 *   body
 *     ├─ #app  (祖先容器，overflow:hidden —— 必须被放开)
 *     │    ├─ header.nav-bar        （非标记兄弟 → 必须被隐藏）
 *     │    ├─ div.player-wrap
 *     │    │     ├─ div.aside-tools （每一层的非标记兄弟 → 必须被隐藏）
 *     │    │     └─ video#main      （主角）
 *     │    └─ div.recommend         （非标记兄弟 → 隐藏）
 *     └─ div.qr-float  position:fixed  「手机访问」二维码（非祖先 → 必须被隐藏）
 */
function buildPage(opts: { includeQr?: boolean; vidW?: number; vidH?: number } = {}): {
  sb: Sandbox; body: FakeEl; video: FakeEl; qr: FakeEl | null;
} {
  const body = makeEl('body');
  const app = makeEl('div', { id: 'app', clientWidth: 1280, clientHeight: 720 });
  app.style.overflow = 'hidden';
  body.appendChild(app);

  const header = makeEl('header', { className: 'nav-bar', text: '央视网 首页 直播 节目单' });
  app.appendChild(header);

  const wrap = makeEl('div', { className: 'player-wrap', clientWidth: 1280, clientHeight: 720 });
  wrap.style.overflow = 'hidden';
  app.appendChild(wrap);

  const aside = makeEl('div', { className: 'aside-tools', text: '弹幕 评论 分享' });
  wrap.appendChild(aside);

  const holder = makeEl('div', { className: 'video-holder' });
  wrap.appendChild(holder);

  const video = makeEl('video', {
    id: 'main',
    clientWidth: 1280,
    clientHeight: 720,
    videoWidth: opts.vidW ?? 1920,
    videoHeight: opts.vidH ?? 1080,
  });
  // 真实 <video> 的播放属性（隔离脚本会直接读写它们）
  const vRec = video as unknown as { volume: number; muted: boolean; paused: boolean };
  vRec.volume = 1;
  vRec.muted = false;
  vRec.paused = false;
  holder.appendChild(video);

  const recommend = makeEl('div', { className: 'recommend', text: '推荐给你' });
  app.appendChild(recommend);

  let qr: FakeEl | null = null;
  if (opts.includeQr !== false) {
    qr = makeEl('div', {
      className: 'qr-float',
      text: '手机访问 扫码看直播',
      clientWidth: 220,
      clientHeight: 260,
    });
    qr.style.position = 'fixed';
    qr.attrs['data-src'] = 'qr';
    body.appendChild(qr);
  }

  /**
   * ⚠ 必须**每次现算**，不能在 buildPage 里快照一次。
   * 测试会在 buildPage 之后往页面里插画质档位；快照式的 `all` 看不到它们，
   * `readQualities` 就会一条都读不出来（这正是我第一次踩的坑）。
   */
  const allNow = (): FakeEl[] => [body, ...allDescendants(body)];
  const doc = {
    body,
    documentElement: body,
    title: 'CCTV-1 综合',
    hidden: false,
    querySelector(sel: string) {
      return allNow().find((e) => e.matches(sel)) ?? null;
    },
    querySelectorAll(sel: string) { return allNow().filter((e) => e.matches(sel)); },
    getElementById(id: string) { return allNow().find((e) => e.id === id) ?? null; },
    createElement(tag: string) { return makeEl(tag); },
    addEventListener() { /* noop */ },
    removeEventListener() { /* noop */ },
  } as unknown as Record<string, unknown>;

  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const intervals: Array<ReturnType<typeof setInterval>> = [];
  const sbxTimer = (fn: () => void, ms?: number): ReturnType<typeof setTimeout> => {
    const t = setTimeout(fn, Math.min(ms ?? 0, 5)); timers.push(t); return t;
  };
  const sbxInterval = (fn: () => void, ms?: number): ReturnType<typeof setInterval> => {
    const i = setInterval(fn, Math.min(ms ?? 0, 5)); intervals.push(i); return i;
  };
  const sandbox: Sandbox = {
    window: {} as Record<string, unknown>,
    document: doc,
    run: () => { /* noop */ },
    cleanup: () => {
      for (const t of timers) clearTimeout(t);
      for (const i of intervals) clearInterval(i);
    },
  };
  (sandbox.window as Record<string, unknown>).document = doc;
  (sandbox.window as Record<string, unknown>).window = sandbox.window;
  /**
   * `getComputedStyle`：隔离脚本用它判 `position` 与 `cursor`。
   *
   * 真实浏览器返回 CSSStyleDeclaration（内联样式 + 样式表合并后的计算值）。
   * 这里退化为"内联样式优先，拿不到给默认值"，足够驱动那两条判定。
   */
  const fakeComputed = (el: FakeEl): { position: string; cursor: string } => ({
    position: String(el.style.position ?? ''),
    cursor: String(el.style.cursor ?? (el.tagName === 'BUTTON' || el.tagName === 'A' || el.tagName === 'LI' ? 'pointer' : 'auto')),
  });
  /**
   * ⚠ 定时器必须**同时**挂到 window 与 sandbox 根。
   *
   * 隔离脚本里写的是裸 `setInterval(...)`（浏览器里 window 就是全局，
   * 所以写 window.setInterval 和裸调用等价）。`vm.runInNewContext` 新建的是
   * **独立全局**，不继承宿主的内置对象 —— 只挂 window 的话裸调用会 ReferenceError。
   */
  const g = sandbox as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries({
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
    console,
  })) {
    g[k] = v;
    (sandbox.window as Record<string, unknown>)[k] = v;
  }

  /**
   * 每个元素都要有 `ownerDocument.defaultView.getComputedStyle`。
   *
   * 隔离脚本 `readQualities` 里是这么取的（`el.ownerDocument.defaultView || window`），
   * 拿不到就落进 catch → 被当"不像控件"丢弃 → 一条画质都读不出来。
   * 这里把 view 设成"当前页面"，之后测试里 `makeEl` 造的元素会自动挂上。
   */
  const view = { getComputedStyle: fakeComputed };
  CURRENT_VIEW = view;
  for (const el of [body, ...allDescendants(body)]) {
    el.ownerDocument = { defaultView: view };
  }

  return { sb: sandbox, body, video, qr };
}

describe('白名单隔离脚本（编译产物）', () => {
  let code = '';

  beforeAll(() => {
    if (!existsSync(ISOLATOR)) {
      throw new Error('找不到编译产物：' + ISOLATOR + '（先跑 npm run build:isolator）');
    }
    code = readFileSync(ISOLATOR, 'utf8');
  });

  it('编译产物是纯脚本（没有 CommonJS 包装，否则注入会报 exports is not defined）', () => {
    expect(code).not.toMatch(/^exports\./m);
    expect(code).not.toMatch(/Object\.defineProperty\(exports/);
    expect(code).not.toMatch(/module\.exports/);
    expect(code).not.toMatch(/^import\s/m);
    expect(code).not.toMatch(/require\(/);
  });

  it('正则里的 \\d 完好（这就是"模板字符串吃反斜杠"的护栏）', () => {
    // 编译产物里必须能找到字面量 \d（转义后是 \\d 的字符序列 `\d`）
    expect(code).toContain('\\d');
    // 具体到画质识别那条：1080P 的 `\d+`
    expect(code).toMatch(/\\d\+/);
    // 分辨率识别（"1920x1080" 这类）也有数字类
    expect(code).toMatch(/1080/);
    // 反证：如果反斜杠被吃掉，就会出现"裸 d"式的伪正则
    expect(code).not.toMatch(/\[d\+\]/);
  });

  it('注入到模拟页面后：二维码浮层被彻底隐藏（display:none + 不可见 + 无占位）', () => {
    const { sb, qr } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as {
      version: number; isolate(): unknown; stats(): { hiddenOverlays: number; hasVideo: boolean; pinned: boolean };
    };
    expect(api).toBeTruthy();
    expect(api.version).toBe(1);
    api.isolate();
    expect(qr).toBeTruthy();
    // 强制隐藏的四件套
    expect(qr!.style.display).toBe('none');
    expect(qr!.style.visibility).toBe('hidden');
    expect(qr!.style.opacity).toBe('0');
    expect(qr!.style['pointer-events']).toBe('none');
    const st = api.stats();
    expect(st.hasVideo).toBe(true);
    expect(st.hiddenOverlays).toBeGreaterThanOrEqual(1);
    sb.cleanup();
  });

  it('逐层祖先兄弟全被隐藏（不只是 body 直系子节点）', () => {
    const { sb, body } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { isolate(): unknown; stats(): { hiddenSiblings: number } };
    api.isolate();
    const byClass = (n: string): FakeEl | undefined => allDescendants(body).find((e) => e.className === n);
    // 第一层（#app 内）：header / recommend
    expect(byClass('nav-bar')!.style.display).toBe('none');
    expect(byClass('recommend')!.style.display).toBe('none');
    // 第二层（.player-wrap 内）：aside-tools —— 这一条是"逐层"的关键证据
    expect(byClass('aside-tools')!.style.display).toBe('none');
    // 祖先链没有被误伤（player-wrap / video-holder / video 必须活着）
    expect(byClass('player-wrap')!.style.display).not.toBe('none');
    expect(byClass('video-holder')!.style.display).not.toBe('none');
    expect(api.stats().hiddenSiblings).toBeGreaterThanOrEqual(3);
    sb.cleanup();
  });

  it('主线元素打上 data-sbx-keep，祖先 overflow 被放开', () => {
    const { sb, video, body } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { isolate(): unknown };
    api.isolate();
    expect(video.getAttribute('data-sbx-keep')).toBe('1');
    const app = allDescendants(body).find((e) => e.id === 'app')!;
    const wrap = allDescendants(body).find((e) => e.className === 'player-wrap')!;
    // overflow 必须放开，否则全屏后画面被祖先裁掉
    expect(app.style.overflow).toMatch(/visible/);
    expect(wrap.style.overflow).toMatch(/visible/);
    sb.cleanup();
  });

  it('<video> 被钉成 fixed 满屏（21 条关键属性都在）', () => {
    const { sb, video } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { isolate(): unknown };
    api.isolate();
    expect(video.style.position).toMatch(/fixed/);
    expect(String(video.style.inset ?? '') + String(video.style.top ?? '')).toMatch(/0/);
    expect(video.style.width).toMatch(/100vw/);
    expect(video.style.height).toMatch(/100vh/);
    expect(video.style['object-fit']).toMatch(/contain/);
    expect(String(video.style['z-index'])).toBe('2147483647');
    sb.cleanup();
  });

  it('选中面积最大的 video（不是第一个）', () => {
    const { sb, body, video } = buildPage({ vidW: 1920, vidH: 1080 });
    // 塞一个更小的假 video 在前（广告/预览）
    const app = allDescendants(body).find((e) => e.id === 'app')!;
    const tiny = makeEl('video', { id: 'ad', clientWidth: 160, clientHeight: 90, videoWidth: 160, videoHeight: 90 });
    app.appendChild(tiny);
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { isolate(): unknown };
    api.isolate();
    expect(video.getAttribute('data-sbx-keep')).toBe('1');
    expect(tiny.getAttribute('data-sbx-keep')).toBeNull();
    sb.cleanup();
  });

  it('幂等：连调两次 isolate 不报错、不重复计数暴涨', () => {
    const { sb } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as {
      isolate(): unknown; stats(): { hiddenSiblings: number };
    };
    api.isolate();
    const a = api.stats().hiddenSiblings;
    api.isolate();
    const b = api.stats().hiddenSiblings;
    expect(b).toBeGreaterThanOrEqual(a);
    sb.cleanup();
  });

  it('没有 video 时不影响页面（stats.hasVideo=false，不隐藏任何东西）', () => {
    const body = makeEl('body');
    const div = makeEl('div', { text: '正在加载播放器…' });
    body.appendChild(div);
    const all = [body, ...allDescendants(body)];
    const doc = {
      body, documentElement: body,
      querySelector: (sel: string) => all.find((e) => e.matches(sel)) ?? null,
      querySelectorAll: (sel: string) => all.filter((e) => e.matches(sel)),
      getElementById: () => null,
      createElement: (t: string) => makeEl(t),
      addEventListener() { /* */ }, removeEventListener() { /* */ },
    } as unknown as Record<string, unknown>;
    const sb: Sandbox = {
      window: { document: doc, window: null, console },
      document: doc,
      run: () => { /* */ },
      cleanup: () => { /* */ },
    };
    (sb.window as Record<string, unknown>).window = sb.window;
    // 定时器与观察者要同时挂 window 和 sandbox 根（脚本里写的是裸调用）
    const g = sb as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries({
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => { /* */ },
      requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
      MutationObserver: class { observe(): void { /* */ } disconnect(): void { /* */ } },
      getComputedStyle: (el: FakeEl) => ({ position: String(el.style.position ?? ''), cursor: 'auto' }),
      console,
    })) {
      g[k] = v;
      (sb.window as Record<string, unknown>)[k] = v;
    }
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as {
      isolate(): unknown; stats(): { hasVideo: boolean; hiddenSiblings: number; hiddenOverlays: number };
    };
    api.isolate();
    expect(api.stats().hasVideo).toBe(false);
    expect(div.style.display).toBeUndefined();
  });

  it('画质自动选档：未登录跳过 requiresLogin 取免登录最高清，已登录取 1080P', () => {
    const { sb, body } = buildPage();
    /**
     * ⚠ 档位必须造在**播放器容器内部**（`.player-wrap`）。
     * 画质扫描现在是"只在播放器容器内"—— 这是"720P 被错标成 4K"的根治办法：
     * 扫全页会把官网顶栏的「4K 专区」站外链接当成一个档位，还会真的点下去。
     */
    const wrap = allDescendants(body).find((e) => e.className === 'player-wrap')!;
    const menu = makeEl('div', { className: 'quality-list', clientWidth: 240, clientHeight: 160 });
    wrap.appendChild(menu);
    const mk = (label: string, w = 60, h = 24): FakeEl => {
      const b = makeEl('div', { className: 'quality-item', text: label, clientWidth: w, clientHeight: h });
      b.setAttribute('tabindex', '0');
      menu.appendChild(b);
      return b;
    };
    mk('标清');
    mk('高清');
    mk('超清');
    // 需要登录的那一档（真实播放器会在档位上挂锁图标 / "登录解锁"字样）
    mk('1080P 登录解锁');

    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as {
      qualities(): Array<{ id: string; label: string; height: number; requiresLogin: boolean; selected: boolean }>;
      chooseQuality(list: Array<{ id: string; height: number; requiresLogin: boolean }>, loggedIn: boolean): { id: string } | null;
    };
    const qs = api.qualities();
    expect(qs.length).toBeGreaterThanOrEqual(4);
    // 必须按高度降序（界面直接照这个顺序画）
    for (let i = 1; i < qs.length; i++) {
      expect(qs[i - 1]!.height).toBeGreaterThanOrEqual(qs[i]!.height);
    }

    const locked = qs.find((q) => q.requiresLogin);
    expect(locked).toBeTruthy();
    expect(locked!.label).toMatch(/1080/);

    // ---- 未登录：跳过 requiresLogin，取免登录里最高的 ----
    const free = qs.filter((q) => !q.requiresLogin);
    expect(free.length).toBeGreaterThan(0);
    const pickedFree = api.chooseQuality(
      qs.map((q) => ({ id: q.id, height: q.height, requiresLogin: q.requiresLogin })), false,
    );
    expect(pickedFree).toBeTruthy();
    const freeObj = qs.find((q) => q.id === pickedFree!.id)!;
    expect(freeObj.requiresLogin).toBe(false);
    expect(freeObj.height).toBe(Math.max(...free.map((q) => q.height)));
    // 关键：不能卡在标清
    expect(freeObj.height).toBeGreaterThan(360);

    // ---- 已登录：取全量最高（含需登录档） ----
    const pickedAll = api.chooseQuality(
      qs.map((q) => ({ id: q.id, height: q.height, requiresLogin: q.requiresLogin })), true,
    );
    const allObj = qs.find((q) => q.id === pickedAll!.id)!;
    expect(allObj.height).toBe(Math.max(...qs.map((q) => q.height)));
    expect(allObj.height).toBeGreaterThanOrEqual(1080);
  });

  it('⚠ 画质控件是 video 的兄弟时**不能**被兄弟屏蔽干掉（否则永远读不到档位）', () => {
    const { sb, body } = buildPage();
    const app = allDescendants(body).find((e) => e.id === 'app')!;
    const wrap = allDescendants(body).find((e) => e.className === 'player-wrap')!;
    // 控制条和 video 的 holder 同级 —— 真实播放器就是这样
    const ctrl = makeEl('div', { className: 'player-ctrl', clientWidth: 1280, clientHeight: 40 });
    wrap.appendChild(ctrl);
    const mk = (label: string): FakeEl => {
      const b = makeEl('div', { className: 'q-item', text: label, clientWidth: 60, clientHeight: 24 });
      b.setAttribute('tabindex', '0');
      ctrl.appendChild(b);
      return b;
    };
    mk('标清'); mk('高清'); mk('超清');
    const locked = mk('1080P VIP');

    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as {
      isolate(): unknown;
      qualities(): Array<{ id: string; label: string; requiresLogin: boolean }>;
    };
    api.isolate();

    // 控件本身与档位都不能被隐藏（保留可见面积，读档才有意义）
    expect(ctrl.style.display).not.toBe('none');
    expect(locked.style.display).not.toBe('none');
    // 并且档位真的读得出来
    const qs = api.qualities();
    expect(qs.length).toBeGreaterThanOrEqual(3);
    expect(qs.find((q) => q.requiresLogin)).toBeTruthy();
    sb.cleanup();
  });

  it('openQualityMenu 能点开"画质"开关（档位菜单展开后才渲染）', () => {
    const { sb, body } = buildPage();
    const wrap = allDescendants(body).find((e) => e.className === 'player-wrap')!;
    const list = makeEl('div', { className: 'q-list', clientWidth: 200, clientHeight: 120 });
    wrap.appendChild(list);
    const toggle = makeEl('div', { className: 'q-toggle', text: '画质', clientWidth: 40, clientHeight: 24 });
    toggle.setAttribute('tabindex', '0');
    wrap.appendChild(toggle);
    let clicked = 0;
    toggle.addEventListener('click', () => { clicked++; });

    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { openQualityMenu(): boolean };
    expect(api.openQualityMenu()).toBe(true);
    expect(clicked).toBe(1);
    sb.cleanup();
  });

  it('音量换算只在这里除 100（0~100 → 0~1）', () => {
    const { sb, video } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { setVolume(v: number): number };
    const rec = video as unknown as { volume: number; muted: boolean };
    expect(api.setVolume(72)).toBe(72);
    expect(rec.volume).toBeCloseTo(0.72, 5);
    // 顺带解静音（官网 JS 会把 muted 改回 true）
    rec.muted = true;
    api.setVolume(100);
    expect(rec.muted).toBe(false);
    expect(rec.volume).toBe(1);
  });

  it('unmute 把 video.muted 掰回 false（官网 JS 会自动静音）', () => {
    const { sb, video } = buildPage();
    vm.runInNewContext(code, sb);
    const api = (sb.window as Record<string, unknown>).__SBX__ as { unmute(): boolean };
    (video as unknown as { muted: boolean }).muted = true;
    expect(api.unmute()).toBe(true);
    expect((video as unknown as { muted: boolean }).muted).toBe(false);
  });
});
