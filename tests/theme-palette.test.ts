/**
 * L1 单测：**配色体系 + 无边框窗口**（默认白天白）。
 *
 * 用户原话：「默认深色主题过于压抑，要求改为默认明亮清爽的白天白色主题
 * （深色模式保留在左下角供手动切换）」，并明确否决「脏米色」与「生硬黑大按钮」。
 *
 * 这一组把两套色板 + 无边框配置钉死，同时**明确禁止**旧的米黄/琥珀橙回流
 * —— 这类设计回归靠肉眼看不住，但 grep 得住。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const RENDERER = join(ROOT, 'src', 'renderer');

function readFile(p: string): string {
  return readFileSync(p, 'utf8');
}

/** 递归收集渲染层所有 .css / .ts / .tsx */
function rendererFiles(dir = RENDERER): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...rendererFiles(p));
    else if (/\.(css|ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

/**
 * 取某个块里的 token（块由 `open` 定位到第一个 `}`）。
 *
 * `color-scheme` 是**真实 CSS 属性**（不带 `--`），其余都是自定义属性；
 * 混用一个 helper 会把 `--color-scheme:` 当成 token 去找，永远找不到。
 */
function tokenIn(css: string, blockStart: number, name: string): string {
  const block = css.slice(blockStart, css.indexOf('\n}', blockStart));
  const pattern =
    name === 'color-scheme'
      ? new RegExp(`(?:^|[\\s{;])color-scheme\\s*:\\s*([^;]+);`)
      : new RegExp(`--${name}\\s*:\\s*([^;]+);`);
  const m = pattern.exec(block);
  expect(m, `块里找不到 ${name === 'color-scheme' ? name : `--${name}`}`).toBeTruthy();
  return m![1]!.trim();
}

/* ============================================================
   浅色（默认）
   ============================================================ */

describe('浅色模式：白天白（默认主题）', () => {
  const css = readFile(join(RENDERER, 'styles.css'));
  const rootAt = css.indexOf(':root {');

  it(':root 就是浅色块（不是深色）', () => {
    expect(rootAt).toBeGreaterThan(-1);
    expect(tokenIn(css, rootAt, 'color-scheme')).toBe('light');
  });

  it('画布纯白 #FFFFFF / 次级 #F5F6F8 / 沉底 #EEF0F3 / 侧栏 #FAFBFC', () => {
    expect(tokenIn(css, rootAt, 'bg').toUpperCase()).toBe('#FFFFFF');
    expect(tokenIn(css, rootAt, 'bg-soft').toUpperCase()).toBe('#F5F6F8');
    expect(tokenIn(css, rootAt, 'bg-sunk').toUpperCase()).toBe('#EEF0F3');
    expect(tokenIn(css, rootAt, 'side').toUpperCase()).toBe('#FAFBFC');
  });

  it('分割线是极淡冷灰 #ECEEF2（强分割 #E1E4EA）', () => {
    expect(tokenIn(css, rootAt, 'line').toUpperCase()).toBe('#ECEEF2');
    expect(tokenIn(css, rootAt, 'line-strong').toUpperCase()).toBe('#E1E4EA');
  });

  it('主文石墨黑 #0D1120 / 次文 #525A6B / 辅助 #9BA1AE', () => {
    expect(tokenIn(css, rootAt, 'text').toUpperCase()).toBe('#0D1120');
    expect(tokenIn(css, rootAt, 'text-2').toUpperCase()).toBe('#525A6B');
    expect(tokenIn(css, rootAt, 'text-3').toUpperCase()).toBe('#9BA1AE');
  });

  it('强调色现代蓝 #3B6CF6 / 深色 #2C58DC / 选中底 #EEF2FF', () => {
    expect(tokenIn(css, rootAt, 'accent').toUpperCase()).toBe('#3B6CF6');
    expect(tokenIn(css, rootAt, 'accent-ink').toUpperCase()).toBe('#2C58DC');
    expect(tokenIn(css, rootAt, 'accent-soft').toUpperCase()).toBe('#EEF2FF');
  });

  it('圆角体系 --r-xl 22 / --r-lg 16 / --r-md 12 / --r-sm 9（设计稿 1:1）', () => {
    expect(tokenIn(css, rootAt, 'r-xl')).toBe('22px');
    expect(tokenIn(css, rootAt, 'r-lg')).toBe('16px');
    expect(tokenIn(css, rootAt, 'r-md')).toBe('12px');
    expect(tokenIn(css, rootAt, 'r-sm')).toBe('9px');
  });

  it('不发黄：整份 CSS 里没有米黄系色值', () => {
    const lower = css.toLowerCase();
    for (const yellow of ['#f7f6f2', '#fbfaf7', '#f5f3ef', '#fef9c3', '#fdf6e3']) {
      expect(lower).not.toContain(yellow);
    }
  });
});

/* ============================================================
   深色（可选）
   ============================================================ */

describe('深色模式：无边框影院暗黑（可选）', () => {
  const css = readFile(join(RENDERER, 'styles.css'));
  const darkAt = css.indexOf("html[data-theme='dark'] {");

  it('深色在 data-theme=dark 块里', () => {
    expect(darkAt).toBeGreaterThan(-1);
    expect(tokenIn(css, darkAt, 'color-scheme')).toBe('dark');
  });

  it('背景 #121317 → 侧栏 #0E0F12 → 抬升 #1B1D23，悬停 #1D2026', () => {
    expect(tokenIn(css, darkAt, 'bg').toUpperCase()).toBe('#121317');
    expect(tokenIn(css, darkAt, 'side').toUpperCase()).toBe('#0E0F12');
    expect(tokenIn(css, darkAt, 'bg-soft').toUpperCase()).toBe('#1B1D23');
    expect(tokenIn(css, darkAt, 'hover').toUpperCase()).toBe('#1D2026');
    expect(tokenIn(css, darkAt, 'accent').toUpperCase()).toBe('#5B84FF');
  });

  it('深色不是纯黑（避免 OLED 拖影与刺眼对比）', () => {
    expect(tokenIn(css, darkAt, 'bg').toUpperCase()).not.toBe('#000000');
    expect(tokenIn(css, darkAt, 'side').toUpperCase()).not.toBe('#000000');
  });
});

/* ============================================================
   无边框窗口 & 默认标题栏配色
   ============================================================ */

describe('无边框窗口（默认浅色标题栏）', () => {
  const main = readFile(join(ROOT, 'src', 'main', 'main.ts'));

  it('主窗口用 titleBarStyle: hidden', () => {
    expect(main).toMatch(/titleBarStyle:\s*'hidden'/);
  });

  it('默认 overlay 是白底 + 深灰符号（#FFFFFF / #475569 / 44px）', () => {
    const at = main.indexOf('titleBarOverlay: {');
    expect(at).toBeGreaterThan(-1);
    const block = main.slice(at, at + 220);
    expect(block).toMatch(/color:\s*'#FFFFFF'/i);
    expect(block).toMatch(/symbolColor:\s*'#475569'/i);
    expect(block).toMatch(/height:\s*44/);
  });

  it('首帧底色 #ffffff（与浅色 --bg 一致，不闪色）', () => {
    expect(main).toMatch(/backgroundColor:\s*'#ffffff'/i);
  });

  it('切主题时同步换 overlay（深色 #0B0D12/#9CA3AF，浅色 #FFFFFF/#475569）', () => {
    const ipc = readFile(join(ROOT, 'src', 'main', 'ipc.ts'));
    const at = ipc.indexOf('setTitleBarOverlay');
    expect(at).toBeGreaterThan(-1);
    const block = ipc.slice(at, at + 340);
    expect(block).toMatch(/#FFFFFF/i);
    expect(block).toMatch(/#475569/i);
    expect(block).toMatch(/#0B0D12/i);
    expect(block).toMatch(/#9CA3AF/i);
  });

  it('渲染层声明了拖拽区 / 非拖拽区，顶栏用了 app-drag', () => {
    const css = readFile(join(RENDERER, 'styles.css'));
    expect(css).toMatch(/\.app-drag\s*\{\s*-webkit-app-region:\s*drag/);
    expect(css).toMatch(/\.app-no-drag\s*\{\s*-webkit-app-region:\s*no-drag/);
    const app = readFile(join(RENDERER, 'app', 'App.tsx'));
    expect(app).toMatch(/app-chrome app-drag/);
  });
});

/* ============================================================
   禁止旧色回流
   ============================================================ */

describe('旧的米黄 / 琥珀橙彻底消失', () => {
  const files = rendererFiles();

  it('渲染层任何文件里都不含 #F7F6F2 / #D97706 / #F0A032', () => {
    const banned = ['#f7f6f2', '#d97706', '#f0a032', '#fbfaf7', '#f5f3ef'];
    const hits: string[] = [];
    for (const f of files) {
      const text = readFile(f).toLowerCase();
      for (const b of banned) {
        if (text.includes(b)) hits.push(`${f.replace(ROOT, '')} → ${b}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('没有残留的 --amber CSS 变量定义', () => {
    const css = readFile(join(RENDERER, 'styles.css'));
    expect(css).not.toMatch(/--amber\s*:/);
    expect(css).not.toMatch(/--amber-soft\s*:/);
    expect(css).not.toMatch(/--rose\s*:/);
  });

  it('`.tag` 这个历史类名保留但已是中性（不再指向橙色）', () => {
    const css = readFile(join(RENDERER, 'styles.css'));
    const at = css.indexOf('.tag {');
    expect(at).toBeGreaterThan(-1);
    const body = css.slice(at, css.indexOf('}', at) + 1);
    expect(body).toMatch(/var\(--bg-soft\)|var\(--surface-hover\)/);
    expect(body).not.toMatch(/d97706|f0a032/i);
  });

  it('主按钮是明快蓝，不是橙色块也不是纯黑实心', () => {
    const css = readFile(join(RENDERER, 'styles.css'));
    const at = css.indexOf('.btn-primary {');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).not.toMatch(/d97706|f0a032/i);
    expect(block).toMatch(/background:\s*var\(--accent\)/);
  });
});

/* ============================================================
   去掉"框套框"
   ============================================================ */

describe('去掉"框套框"：舞台与控制条不画外框', () => {
  const css = readFile(join(RENDERER, 'styles.css'));

  it('.stage-surface 里不许出现 position 声明（否则 inset-0 失效、高度塌成 0）', () => {
    const at = css.indexOf('.stage-surface');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).not.toMatch(/position\s*:/);
  });

  it('.stage-frame 无圆角、无阴影', () => {
    const at = css.indexOf('.stage-frame');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/border-radius:\s*0/);
    expect(block).toMatch(/box-shadow:\s*none/);
  });

  it('直播控制条走设计稿 `.lctl`（1px 描边 + 18px 圆角卡，不再贴边）', () => {
    const src = readFile(join(RENDERER, 'app', 'LivePage.tsx'));
    const at = src.indexOf('app-chrome lctl shrink-0');
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 300);
    expect(block).toMatch(/data-role="live-control-bar"|height:\s*'var\(--bottombar-h\)'/);
    /** 视觉来自 CSS 类 `.lctl`：1px 描边 + 18px 圆角 */
    const css = readFile(join(RENDERER, 'styles.css'));
    const cssAt = css.indexOf('.lctl {');
    expect(cssAt).toBeGreaterThan(-1);
    const cssBlock = css.slice(cssAt, css.indexOf('}', cssAt));
    expect(cssBlock).toMatch(/border:\s*1px solid var\(--line\)/);
    expect(cssBlock).toMatch(/border-radius:\s*18px/);
  });

  it('直播页删掉了刺眼的实心蓝「全屏」块（改成幽灵图标按钮）', () => {
    const src = readFile(join(RENDERER, 'app', 'LivePage.tsx'));
    expect(src).toMatch(/title="全屏"/);
    /** 幽灵按钮：`btn-ghost` + 正方形图标位，绝不是 `btn-primary` 实心块 */
    /** v4.1.0：补了 `shrink-0`（底栏按钮统一不折行不缩） */
    expect(src).toMatch(/btn btn-ghost h-8 w-8 shrink-0 px-0" title="全屏"/);
    expect(src).not.toMatch(/btn btn-primary[^"]*"\s*\n\s*title="全屏"/);
  });
});

/* ============================================================
   右栏精简 / 顶栏纯粹
   ============================================================ */

describe('频道行只留序号 + 频道名', () => {
  it('不再渲染 c.group 副标题，也不再贴 CCTV/卫视 标签', () => {
    const src = readFile(join(RENDERER, 'app', 'LivePage.tsx'));
    expect(src).not.toMatch(/\{c\.group\}/);
    expect(src).not.toMatch(/c\.kind === 'cctv' \? 'CCTV'/);
    expect(src).not.toMatch(/官方实时/);
    // 正在播的一行用声波表达
    expect(src).toMatch(/sound-wave/);
  });

  it('台标是中性圆标（ch-logo 走 --surface-hover）', () => {
    const css = readFile(join(RENDERER, 'styles.css'));
    const at = css.indexOf('.ch-logo');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/var\(--surface-hover\)/);
  });
});

describe('顶栏保持纯粹（无按钮）', () => {
  it('顶栏里不再有「本地视频」按钮（已收进设置页）', () => {
    const app = readFile(join(RENDERER, 'app', 'App.tsx'));
    const headerAt = app.indexOf('app-chrome app-drag');
    const headerEnd = app.indexOf('</header>', headerAt);
    expect(headerAt).toBeGreaterThan(-1);
    /**
     * 先剥掉 JSX 注释再断言：注释里解释「本地视频已收进设置页」是文档，
     * 不是渲染内容，不能算成按钮文案。
     */
    const header = app
      .slice(headerAt, headerEnd)
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    expect(header).not.toContain('本地视频');
    // 但设置页里必须还能选本地文件
    const settings = readFile(join(RENDERER, 'app', 'SettingsPanel.tsx'));
    expect(settings).toContain('选择视频文件');
  });
});

/* ============================================================
   品牌标 / 首帧
   ============================================================ */

describe('品牌标与首帧主题', () => {
  it('侧栏 Logo 是设计稿同款蓝紫渐变 + 四角星芒 SVG（不是发闷的深海军蓝）', () => {
    const src = readFile(join(RENDERER, 'app', 'Sidebar.tsx'));
    expect(src).toMatch(/BrandMark/);
    /**
     * v3.4.0 设计稿：`.logo` 用
     * `linear-gradient(145deg, #6a98ff 0%, #3b63f6 52%, #5b4ae6 100%)`
     * —— 更亮的蓝紫渐变（早期版本是深海军蓝，在白画布上发闷）。
     * 渐变写在 styles.css 的 `.logo` 里，组件只挂类名。
     */
    const css = readFile(join(RENDERER, 'styles.css'));
    const at = css.indexOf('.logo {');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/linear-gradient\(145deg, #6a98ff 0%, #3b63f6 52%, #5b4ae6 100%\)/);
    // 四角星芒路径必须和设计稿一致
    expect(src).toMatch(/M12 1\.5c\.9 6 4\.5 9\.6 10\.5 10\.5/);
  });

  it('main.tsx 在 render 之前写 dataset.theme，缺省 light', () => {
    const src = readFile(join(RENDERER, 'app', 'main.tsx'));
    const themeAt = src.indexOf('dataset.theme');
    const renderAt = src.indexOf('createRoot(el).render');
    expect(themeAt).toBeGreaterThan(-1);
    expect(renderAt).toBeGreaterThan(themeAt);
    expect(src).toMatch(/saved === 'dark' \? 'dark' : 'light'/);
  });

  it('主题切换会持久化并通知主进程换 overlay', () => {
    const src = readFile(join(RENDERER, 'app', 'App.tsx'));
    expect(src).toMatch(/localStorage\.setItem\('starbase\.theme'/);
    expect(src).toMatch(/'app:theme'/);
  });
});
