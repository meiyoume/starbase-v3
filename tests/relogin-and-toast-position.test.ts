import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**「提示重新登录，但用户找不到按钮」的两处修复**。
 *
 * 用户实锤两个症状：
 *  ① Toast 压在夸克状态栏右侧的操作按钮上，点不到；
 *  ② 提示说「登录状态已失效」，但界面上没有任何"重新扫码"的入口
 *     —— 只有几个看不懂的极简小图标。
 *
 * 这一组钉死：
 *  · Toast 位置：**顶部居中、顶栏下方 12px**（不是右上角、不是屏幕中央）；
 *  · Toast 支持**行内动作**（登录失效时挂「立即扫码登录」）；
 *  · 夸克状态栏有**常驻文字按钮「重新扫码」**（不是纯图标）；
 *  · 登录类错误统一走 `onError` → 换成带动作的提示。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EMPTY_TOAST_STATE, pushToast } from '../src/renderer/app/toast-store';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

describe('Toast 位置：顶部居中，顶栏下方 12px', () => {
  const css = read('src/renderer/styles.css');

  it('.toast-wrap 用 top: calc(titlebar + topbar + 12px) + 水平居中', () => {
    const at = css.indexOf('.toast-wrap');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/top:\s*calc\(var\(--titlebar-h\)\s*\+\s*var\(--topbar-h\)\s*\+\s*12px\)/);
    expect(block).toMatch(/left:\s*50%/);
    expect(block).toMatch(/transform:\s*translateX\(-50%\)/);
    // 绝不贴右边（那会压住状态栏按钮）
    expect(block).not.toMatch(/right:\s*\d/);
  });

  it('App 里 Toast 容器是 .toast-wrap（不是旧的 fixed bottom 居中）', () => {
    const app = read('src/renderer/app/App.tsx');
    expect(app).toMatch(/className="toast-wrap"/);
    expect(app).not.toMatch(/fixed bottom-6 left-1\/2/);
  });

  it('Toast 内按钮用 .toast-action（一眼看出可点）', () => {
    expect(css).toMatch(/\.toast-action\s*\{/);
    const at = css.indexOf('.toast-action');
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/border:\s*1px solid currentColor/);
    expect(block).toMatch(/cursor:\s*pointer/);
  });
});

describe('Toast 行内动作（「立即扫码登录」）', () => {
  it('pushToast 能带 action，并按 id 挂在当前条上', () => {
    const s = pushToast(EMPTY_TOAST_STATE, '夸克登录已失效，请重新扫码', 'error', 1000, {
      label: '立即扫码登录', kind: 'quark-login',
    });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.action).toEqual({ label: '立即扫码登录', kind: 'quark-login' });
  });

  it('5 秒内去重时，新 action 会覆盖旧条（不会丢按钮）', () => {
    let s = pushToast(EMPTY_TOAST_STATE, '夸克登录已失效，请重新扫码', 'error', 1000);
    expect(s.items[0]!.action).toBeUndefined();
    s = pushToast(s, '夸克登录已失效，请重新扫码', 'error', 1500, {
      label: '立即扫码登录', kind: 'quark-login',
    });
    expect(s.items).toHaveLength(1);
    expect(s.items[0]!.count).toBe(2);
    expect(s.items[0]!.action?.label).toBe('立即扫码登录');
  });

  it('不传 action 时不产生 action 字段（普通提示保持干净）', () => {
    const s = pushToast(EMPTY_TOAST_STATE, '已切到超清', 'info', 1000);
    expect(s.items[0]!.action).toBeUndefined();
  });
});

describe('夸克状态栏：常驻「重新扫码」文字按钮', () => {
  const q = read('src/renderer/app/QuarkPage.tsx');

  it('有明确的「重新扫码」文字（不是只有图标）', () => {
    expect(q).toContain('重新扫码');
    /**
     * v3.4.0：账号横幅里是 `<button className="btn btn-sm" ...>重新扫码</button>`。
     * 从**按钮里那一次**开始切（文件头注释里也提到"重新扫码"，用 indexOf 会切偏）。
     */
    const at = q.indexOf('>重新扫码</button>');
    expect(at, '找不到「重新扫码」按钮的文字节点').toBeGreaterThan(-1);
    const block = q.slice(Math.max(0, at - 260), at + 20);
    expect(block).toMatch(/<button/);
    expect(block).toMatch(/btn btn-sm/);
  });

  it('点击走 onLoginClick（与 Toast 动作同一个出口），不是页内另写一套', () => {
    const at = q.indexOf('async function doLogin');
    expect(at).toBeGreaterThan(-1);
    const body = q.slice(at, at + 500);
    expect(body).toMatch(/props\.onLoginClick/);
    // 页内兜底仍然保留（父组件没接线时不至于哑掉）
    expect(body).toMatch(/invoke\('quark:login'\)/);
  });

  it('登录失败/失效统一走 onError（会自动换成带动作的提示）', () => {
    const hits = (q.match(/props\.onError/g) ?? []).length;
    expect(hits).toBeGreaterThanOrEqual(3); // 列目录 / 进目录 / 播放
    expect(q).toMatch(/夸克登录已失效，请重新扫码/);
  });

  it('reloadSeed 变化会重拉状态（登录成功后目录自动刷新）', () => {
    expect(q).toMatch(/reloadSeed/);
    const at = q.indexOf('props.reloadSeed === prevReloadSeedRef.current');
    expect(at).toBeGreaterThan(-1);
    const block = q.slice(at, at + 400);
    expect(block).toMatch(/setDirLoaded\(false\)/);
    expect(block).toMatch(/refreshStatus\(\)/);
  });
});

describe('App：登录出口 + 错误分类', () => {
  const app = read('src/renderer/app/App.tsx');

  it('openQuarkLogin 是唯一登录出口，调 quark:login 并推高 reloadSeed', () => {
    const at = app.indexOf('const openQuarkLogin');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1200);
    expect(body).toMatch(/invoke\('quark:login'\)/);
    expect(body).toMatch(/bumpQuarkReload\(\)/);
  });

  it('pushError 把登录类错误换成带「立即扫码登录」动作的提示', () => {
    const at = app.indexOf('pushError(err: unknown');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 900);
    /**
     * 文案与判定都收进了 `format-error.ts`（`formatErrorMessage` / `isAuthError`）——
     * 这样 `[object Object]` 才不会再漏出来。这里断言 App 只是**接线**，
     * 具体口径由 `tests/light-theme-and-scrollbar.test.ts` 覆盖。
     */
    expect(body).toMatch(/formatErrorMessage\(err\)/);
    expect(body).toMatch(/isAuthError\(/);
    expect(body).toMatch(/label:\s*'立即扫码登录'/);
    expect(body).toMatch(/kind:\s*'quark-login'/);
  });

  it('evt:error 里的登录失效文本也挂动作', () => {
    const at = app.indexOf("b.on('evt:error'");
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 600);
    expect(body).toMatch(/立即扫码登录/);
  });

  it('Toast 渲染会用 t.action 生成按钮，并调用 openQuarkLogin', () => {
    const at = app.indexOf('{t.action ?');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 400);
    expect(body).toMatch(/toast-action/);
    expect(body).toMatch(/openQuarkLogin/);
  });
});
