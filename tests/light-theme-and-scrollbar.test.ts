import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**错误文案统一 + 浅色默认主题 + 直播无滚动条**。
 *
 * 三条都是用户真机实测反馈：
 *  ① 「Toast 直接显示 `[object Object] ×2`」—— 渲染层把 `{ message, code }`
 *     普通对象丢进 `String(err)`。
 *  ② 「默认深色过于压抑」—— 要白天白。
 *  ③ 「视频画面最底边有一条刺眼亮白色横向滚动条」。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { formatErrorMessage, errorKind, isAuthError } from '../src/shared/format-error';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/* ============================================================
   ① formatErrorMessage
   ============================================================ */

describe('formatErrorMessage：永远给人话，绝不 [object Object]', () => {
  it('Error → message', () => {
    expect(formatErrorMessage(new Error('网络连接失败'))).toBe('网络连接失败');
  });

  it('普通对象 { code, message } → 取 message', () => {
    expect(formatErrorMessage({ code: 'AUTH', message: '夸克登录已失效，请重新扫码' }))
      .toBe('夸克登录已失效，请重新扫码');
  });

  it('Result 形状 { ok:false, error:{ message } } → 递归取出', () => {
    expect(formatErrorMessage({ ok: false, error: { code: 'NETWORK', message: '夸克接口返回 400' } }))
      .toBe('夸克接口返回 400');
  });

  it('嵌套对象 → 深度内也能挖到', () => {
    expect(formatErrorMessage({ error: { error: { detail: '直链已过期' } } })).toBe('直链已过期');
  });

  it('字符串 → 原样（折叠空白）', () => {
    expect(formatErrorMessage('  播放失败\n请重试  ')).toBe('播放失败 请重试');
  });

  it('**任何输入都不产出 [object Object]**', () => {
    const junk: unknown[] = [
      {}, { a: 1 }, { x: {} }, [1, 2, 3], null, undefined, 42, true,
      { message: '[object Object]' }, { error: {} }, Object.create(null),
      new Error(''), { code: 500 },
    ];
    let i = 0;
    for (const j of junk) {
      const out = formatErrorMessage(j);
      // ⚠ 不要在这里 String(j)：`Object.create(null)` 转不了原始值会抛
      expect(out, `第 ${i} 个输入产出了 [object Object]`).not.toContain('[object Object]');
      expect(out.length, `第 ${i} 个输入产出了空串`).toBeGreaterThan(0);
      i++;
    }
  });

  it('空 Error → 用兜底文案（不是空串）', () => {
    expect(formatErrorMessage(new Error(''))).toBe('操作失败，请稍后再试');
    expect(formatErrorMessage(new Error(''), '自定义兜底')).toBe('自定义兜底');
  });

  it('数字 → 带上错误码', () => {
    expect(formatErrorMessage(500)).toBe('操作失败（错误码 500）');
  });

  it('数组 → 前几项拼接', () => {
    expect(formatErrorMessage([new Error('A'), new Error('B')])).toBe('A；B');
  });
});

describe('errorKind / isAuthError：登录失效判定', () => {
  it('AppError 形状的 kind/code 能识别', () => {
    expect(errorKind({ code: 'AUTH', message: 'x' })).toBe('AUTH');
    expect(errorKind({ kind: 'NETWORK' })).toBe('NETWORK');
    expect(errorKind({ error: { code: 'AUTH' } })).toBe('AUTH');
  });

  it('业务数字码不会被误当成 AUTH', () => {
    expect(errorKind({ code: 31001 })).toBe('');
  });

  it('isAuthError 认 AUTH 类别', () => {
    expect(isAuthError({ code: 'AUTH', message: '随便什么' })).toBe(true);
  });

  it('isAuthError 认中文失效文案', () => {
    expect(isAuthError(new Error('夸克登录状态已失效，请重新扫码登录'))).toBe(true);
    expect(isAuthError('还没登录夸克，请先扫码登录')).toBe(true);
  });

  it('普通网络错误不算 AUTH', () => {
    expect(isAuthError(new Error('连不上 drive-pc.quark.cn'))).toBe(false);
    expect(isAuthError({ code: 'NETWORK', message: '夸克接口返回 400' })).toBe(false); // 不误判
  });
});

describe('渲染层不再有裸 String(err) 泄漏路径', () => {
  it('App.tsx / QuarkPage.tsx 里没有 String(e) 形式的错误拼接', () => {
    for (const f of ['src/renderer/app/App.tsx', 'src/renderer/app/QuarkPage.tsx']) {
      const src = read(f);
      expect(src, `${f} 里还有 String(e) 的错误拼接`).not.toMatch(/String\((e|err)\)/);
      expect(src, `${f} 里还有 instanceof Error ? .message :`).not.toMatch(/instanceof Error \? \w+\.message :/);
    }
  });

  it('pushError 走 formatErrorMessage', () => {
    const app = read('src/renderer/app/App.tsx');
    const at = app.indexOf('pushError(err: unknown');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 700);
    expect(body).toMatch(/formatErrorMessage\(err\)/);
    expect(body).toMatch(/isAuthError\(/);
  });
});

/* ============================================================
   ② 默认浅色主题
   ============================================================ */

describe('默认主题：白天白', () => {
  const css = read('src/renderer/styles.css');

  it('`:root` 是浅色（不是深色）', () => {
    /** `:root` 块里第一个 --bg 就是默认主题 */
    const rootAt = css.indexOf(':root {');
    expect(rootAt).toBeGreaterThan(-1);
    const rootBlock = css.slice(rootAt, css.indexOf('\n}', rootAt));
    expect(rootBlock).toMatch(/--bg:\s*#ffffff/);
    /** v3.4.0 设计稿 tokens：侧栏 #fafbfc / 分割线 #eceef2 */
    expect(rootBlock).toMatch(/--side:\s*#fafbfc/);
    expect(rootBlock).toMatch(/--line:\s*#eceef2/);
    expect(rootBlock).toMatch(/--text:\s*#0d1120/);
    expect(rootBlock).toMatch(/--accent:\s*#3b6cf6/);
    expect(rootBlock).toMatch(/color-scheme:\s*light/);
  });

  it('深色主题放在 html[data-theme="dark"] 里，不再占用 :root', () => {
    const at = css.indexOf("html[data-theme='dark'] {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('\n}', at));
    expect(block).toMatch(/--bg:\s*#121317/);
    expect(block).toMatch(/color-scheme:\s*dark/);
  });

  it('主按钮是明快蓝（不是纯黑实心大块）', () => {
    const at = css.indexOf('.btn-primary {');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/background:\s*var\(--accent\)/);
    // 不许再出现"浅色下用墨黑填充"的写法
    expect(css).not.toMatch(/html\[data-theme='light'\] \.btn-primary\s*\{[^}]*var\(--ink-strong\)/);
  });

  it('App 的 theme 缺省是 light 且尊重 localStorage 持久化；main.tsx 缺省也是 light', () => {
    const app = read('src/renderer/app/App.tsx');
    const at = app.indexOf('function readSavedTheme');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 300);
    expect(body).toContain("return 'light'");
    expect(body).toContain("starbase.theme");
    const main = read('src/renderer/app/main.tsx');
    expect(main).toMatch(/saved === 'dark' \? 'dark' : 'light'/);
  });

  it('主窗口 titleBarOverlay 默认是白底深灰符号；首帧底色 #ffffff', () => {
    const m = read('src/main/main.ts');
    const at = m.indexOf('titleBarOverlay: {');
    expect(at).toBeGreaterThan(-1);
    const block = m.slice(at, at + 200);
    expect(block).toMatch(/color:\s*'#FFFFFF'/i);
    expect(block).toMatch(/symbolColor:\s*'#475569'/i);
    expect(m).toMatch(/backgroundColor:\s*'#ffffff'/i);
  });

  it('切主题时 overlay 同步（浅色 #FFFFFF/#475569，深色 #0B0D12/#9CA3AF）', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('setTitleBarOverlay');
    const block = ipc.slice(at, at + 340);
    expect(block).toMatch(/#FFFFFF/i);
    expect(block).toMatch(/#475569/i);
    expect(block).toMatch(/#0B0D12/i);
    expect(block).toMatch(/#9CA3AF/i);
  });
});

describe('大厅文案：不许出现开发者占位话术', () => {
  it('Placeholder 里没有「阶段 N」这类内部术语', () => {
    const src = read('src/renderer/app/Placeholder.tsx');
    expect(src).not.toMatch(/阶段\s*\d/);
    expect(src).not.toMatch(/EmbedEngine|QUARK_MAX_CONCURRENCY|槽位|播放内核/);
    /**
     * 面向用户的三条引导（文案可微调，但**这两件事必须说清楚**）：
     * 顶部命令栏粘贴夸克链接 / 拖入本地视频。
     */
    expect(src).toContain('粘贴到顶部命令栏');
    expect(src).toContain('拖进窗口');
  });

  it('全渲染层扫描：没有残留的开发者占位文案', () => {
    const files = [
      'src/renderer/app/Placeholder.tsx',
      'src/renderer/app/App.tsx',
      'src/renderer/app/QuarkPage.tsx',
      'src/renderer/app/LivePage.tsx',
    ];
    for (const f of files) {
      const src = read(f);
      expect(src, `${f} 里还有阶段话术`).not.toMatch(/阶段\s*[123]\s*(先|接入|新增)/);
    }
  });
});

/* ============================================================
   ③ 央视页无滚动条
   ============================================================ */

describe('央视隔离：亮白滚动条必须消失', () => {
  const src = read('src/main/cctv/page-isolator.ts');

  it('护罩里 html/body 强制 overflow:hidden + 满视口', () => {
    expect(src).toMatch(/html,body\{background:#000 !important;overflow:hidden !important/);
    expect(src).toMatch(/width:100vw !important;height:100vh !important/);
    expect(src).toMatch(/max-width:100vw !important;max-height:100vh !important/);
  });

  it('三口径关滚动条（scrollbar-width + ::-webkit-scrollbar）', () => {
    expect(src).toMatch(/scrollbar-width:none !important/);
    expect(src).toMatch(/::-webkit-scrollbar\{display:none !important;width:0 !important;height:0 !important;\}/);
    expect(src).toMatch(/::-webkit-scrollbar-thumb,::-webkit-scrollbar-track/);
  });

  it('撤护罩后另注一条 no-scroll 样式（否则白条会重新冒出来）', () => {
    expect(src).toMatch(/NOSCROLL_ID/);
    expect(src).toMatch(/function ensureNoScroll\(/);
    const at = src.indexOf('function liftShield(');
    const body = src.slice(at, at + 1200);
    expect(body).toMatch(/ensureNoScroll\(doc\)/);
  });

  it('forceRevealIfPlaying 也压住 overflow/尺寸（有画面时同样无滚动条）', () => {
    const at = src.indexOf('function forceRevealIfPlaying(');
    expect(at).toBeGreaterThan(-1);
    /** 无帧分支也放宽了，函数变长，窗口要跟着放大 */
    const body = src.slice(at, at + 4000);
    expect(body).toMatch(/setImportant\(doc\.body, 'overflow', 'hidden'\)/);
    expect(body).toMatch(/setImportant\(doc\.body, 'height', '100vh'\)/);
  });
});

describe('运行时：注入后的护罩样式真的含无滚动条规则', () => {
  const ISOLATOR = join(ROOT, 'dist', 'cctv', 'page-isolator.js');

  interface El {
    tagName: string; id: string; className: string;
    style: Record<string, string> & { setProperty(k: string, v: string): void };
    children: El[]; parentElement: El | null; attrs: Record<string, string>;
    textContent: string; clientWidth: number; clientHeight: number;
    setAttribute(k: string, v: string): void; getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean; appendChild(c: El): El; removeChild(c: El): El;
    addEventListener(): void; dispatchEvent(): boolean; click(): void;
    matches(s: string): boolean; querySelectorAll(s: string): El[];
    getBoundingClientRect(): { width: number; height: number }; contains(o: El | null): boolean;
  }

  function mk(tag: string, init: Partial<El> & { text?: string } = {}): El {
    const el: El = {
      tagName: tag.toUpperCase(), id: init.id ?? '', className: init.className ?? '',
      style: {} as El['style'], children: [], parentElement: null, attrs: {},
      textContent: init.text ?? '', clientWidth: init.clientWidth ?? 0, clientHeight: init.clientHeight ?? 0,
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentElement = null; return c; },
      addEventListener() { /* */ }, dispatchEvent() { return true; }, click() { /* */ },
      matches(sel) {
        if (sel.includes(',')) return sel.split(',').some((x) => this.matches(x.trim()));
        if (sel === '*') return true;
        if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
        if (sel.startsWith('#')) return this.id === sel.slice(1);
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
    };
    el.style = { setProperty(k: string, v: string) { (this as unknown as Record<string, string>)[k] = v; } } as El['style'];
    for (const [k, v] of Object.entries(init)) { if (k !== 'text') (el as unknown as Record<string, unknown>)[k] = v; }
    return el;
  }

  function buildNoVideo(): { sb: Record<string, unknown>; head: El } {
    const html = mk('html');
    const head = mk('head');
    const body = mk('body');
    html.appendChild(head);
    html.appendChild(body);
    const nav = mk('header', { className: 'nav', text: '央视网' });
    body.appendChild(nav);
    const all = (): El[] => {
      const out = [html, body];
      const walk = (n: El): void => { for (const c of n.children) { out.push(c); walk(c); } };
      walk(body);
      return out;
    };
    const doc = {
      head, body, documentElement: html,
      getElementById: (id: string) => all().find((e) => e.id === id) ?? null,
      querySelector: (s: string) => all().find((e) => e.matches(s)) ?? null,
      querySelectorAll: (s: string) => all().filter((e) => e.matches(s)),
      createElement: (t: string) => mk(t),
      addEventListener() { /* */ }, removeEventListener() { /* */ },
    } as unknown as Record<string, unknown>;
    const view = { getComputedStyle: (el: El) => ({ position: String(el.style.position ?? ''), cursor: 'auto' }) };
    for (const el of all()) (el as unknown as { ownerDocument?: unknown }).ownerDocument = { defaultView: view };
    const sb: Record<string, unknown> = {
      document: doc, console,
      setTimeout: (fn: () => void) => setTimeout(fn, 0),
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => { /* */ },
      requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
      MutationObserver: class { observe(): void { /* */ } disconnect(): void { /* */ } takeRecords(): [] { return []; } },
      MouseEvent: class { constructor() { /* */ } },
      Event: class { constructor() { /* */ } },
      getComputedStyle: view.getComputedStyle,
    };
    sb['window'] = sb;
    return { sb, head };
  }

  it('护罩 <style> 文本里同时含 overflow:hidden 与 ::-webkit-scrollbar', () => {
    if (!existsSync(ISOLATOR)) throw new Error('缺少编译产物：' + ISOLATOR);
    const code = readFileSync(ISOLATOR, 'utf8');
    const { sb, head } = buildNoVideo();
    vm.runInNewContext(code, sb);
    const shield = head.children.find((e) => e.id === '__sbx_shield');
    expect(shield, '护罩样式没注入').toBeTruthy();
    const css = shield!.textContent;
    expect(css).toMatch(/html,body\{background:#000 !important;overflow:hidden/);
    expect(css).toMatch(/scrollbar-width:none/);
    expect(css).toMatch(/::-webkit-scrollbar\{display:none/);
  });
});
