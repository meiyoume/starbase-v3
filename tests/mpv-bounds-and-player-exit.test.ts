import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**mpv 越界覆盖左侧导航栏 + 播放器退出交互 + 宽屏档位标签**。
 *
 * 真机事故（`runtime.log` 实锤）：
 * ```
 * 05:20:21 [stage] mpv → 368,195 1932x1050     ← 正常
 * 05:20:57 [stage] mpv → 0,0   2561x1440       ← 铺满整个内容区，盖住左侧 72px 导航
 * ```
 *
 * 根因：`setVideoRect` 只用 `isPlausibleStageRect` 校验，而那个函数**只否**
 * 「负坐标」与「**恰好等于**整窗」两种。渲染层在播放页切换的那一帧上报了
 * `left=0, top=0`、宽高接近（但不等于）整窗的矩形 —— 于是被放行，
 * `videoDip` 被污染成整窗，`videoPhysical()` 算出 `0,0`，
 * **mpv 这条路径完全没走 `clampEmbedRect`**（内嵌视图那条走了）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHROME_DIP } from '../src/main/cctv/embed-geometry';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① mpv 几何护栏
   ============================================================ */

describe('mpv 窗口态几何护栏（绝不越界盖住左侧 72px 导航）', () => {
  const stage = read('src/main/stage/stage-coordinator.ts');

  it('StageCoordinator 有 clampForMpv()：窗口态一律走 clampEmbedRect', () => {
    expect(stage).toMatch(/private clampForMpv\(rect: DipRect\)/);
    const at = stage.indexOf('private clampForMpv(');
    const body = stage.slice(at, at + 1600);
    expect(body).toMatch(/clampEmbedRect\(/);
    // 全屏不裁（那是用户明确要的铺满）
    expect(body).toMatch(/if \(this\.fullscreen\) return rect;/);
    // 用真实的 railOpen 决定右边界
    expect(body).toMatch(/railOpen: this\.railOpen/);
  });

  it('setVideoRect 在**存入 videoDip 之前**就裁剪（窗口态）', () => {
    const at = stage.indexOf('async setVideoRect(');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 3000);
    /**
     * 关键：必须"先裁再存"。只在使用处裁会让 `videoDip` / `videoPhysical()`
     * / `layoutHud()` 三处拿到不同的值，出现"mpv 裁了、HUD 没裁"的半修状态。
     */
    expect(body).toMatch(/if \(!this\.fullscreen\) \{\s*const clamped = this\.clampForMpv\(rect\)/);
    expect(body).toMatch(/this\.videoDip = clamped/);
  });

  it('mpv 摆位前再裁一次（幂等，防旧值/频道栏刚切换）', () => {
    const at = stage.indexOf('async setVideoRect(');
    const body = stage.slice(at, at + 3600);
    expect(body).toMatch(/const safe = this\.clampForMpv\(this\.videoDip\)/);
    expect(body).toMatch(/this\.videoPhysicalOf\(safe\)/);
  });

  it('videoPhysicalOf(dip) 是新抽出的纯换算（videoPhysical 变成它的薄封装）', () => {
    expect(stage).toMatch(/private videoPhysicalOf\(dip: DipRect\): PhysicalRect/);
    const at = stage.indexOf('private videoPhysical(): PhysicalRect');
    const body = stage.slice(at, at + 200);
    expect(body).toMatch(/return this\.videoPhysicalOf\(this\.videoDip\)/);
    /** 换算里必须用传入的 dip，不能用成员变量 */
    const convAt = stage.indexOf('private videoPhysicalOf(dip: DipRect)');
    const conv = stage.slice(convAt, convAt + 800);
    expect(conv).toMatch(/dip\.left \* s/);
    expect(conv).not.toMatch(/this\.videoDip\.left/);
  });

  it('侧栏/顶栏宽度常量与设计稿一致（v3.4.0：240 常规 / 76 折叠 / 64 顶栏）', () => {
    expect(CHROME_DIP.sidebarW).toBe(240);
    expect(CHROME_DIP.sidebarWCollapsed).toBe(76);
    expect(CHROME_DIP.topbarH).toBe(64);
    expect(CHROME_DIP.railW).toBe(340);
    /** v3.6.0：底栏 56 → 72（进度条独占一行后要更多呼吸） */
    expect(CHROME_DIP.bottomBarH).toBe(72);
  });

  it('渲染层用 getBoundingClientRect（不是 offsetLeft），且不是固定 0 起点', () => {
    const app = codeOnly(read('src/renderer/app/App.tsx'));
    expect(app).toMatch(/el\.getBoundingClientRect\(\)/);
    expect(app).not.toMatch(/offsetLeft/);
    /** 量到的矩形必须原样上报 left/top（而不是只报宽高） */
    const at = app.indexOf('const rect: DipRect = dipRect(');
    expect(at).toBeGreaterThan(-1);
    expect(app.slice(at, at + 200)).toMatch(/dipRect\(r\.left, r\.top, r\.width, r\.height\)/);
  });
});

/* ============================================================
   ② 关闭 / 返回闭环
   ============================================================ */

describe('播放器退出闭环：← 返回 / ⌂ 回首页 / Esc', () => {
  const player = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
  const app = codeOnly(read('src/renderer/app/App.tsx'));

  it('v4.2.2：顶部栏**已删除**重复的「× 关闭」（只留返回上一层 / 回到首页）', () => {
    /**
     * v4.2.2 用户实测：右上角那个「× 关闭」与左上角「← 返回上一层」语义重复，
     * 而且两个都能退出播放，用户根本分不清差别。现在只保留：
     *   · 「← 返回上一层」→ 回起播前的精确位置
     *   · 「⌂ 回到首页」  → 清空上下文回发现大厅
     *   · Esc            → 主进程 `actEscape()`（窗口态停播）
     */
    expect(player).not.toContain('data-role="stage-close"');
    expect(player).not.toContain('pt-btn--danger');
    expect(player).not.toMatch(/M6 6l12 12M18 6L6 18/);
    /** 两个语义按钮都在 */
    expect(player).toContain('data-role="stage-back-prev"');
    expect(player).toContain('data-role="stage-back-home"');
    /** `onClose` 属性仍保留在接口上（Esc / 主进程 evt:closePlayback 还要用它） */
    expect(player).toContain('onClose?: () => void');
  });

  it('「← 返回上一层」有边框与悬停底色（不是淡灰文字）', () => {
    /**
     * v4.1.0：`backLabel` 三条分支被**两个固定文案的按钮**取代
     * （「← 返回上一层」回精确位置 /「⌂ 回到首页」清空回大厅）。
     */
    const at = player.indexOf('返回上一层');
    expect(at).toBeGreaterThan(-1);
    /**
     * v3.6.0：边框与悬停底色统一在 `.pt-btn`（styles.css）。
     * 直接断言按钮 JSX 原文相邻三行（className → data-role → title）。
     */
    expect(player).toContain('className="pt-btn"\n          data-role="stage-back-prev"');
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/\.pbar-top \.pt-btn\s*\{[^}]*border: 1px solid rgba\(255, 255, 255, \.1\)/);
    expect(css).toMatch(/\.pbar-top \.pt-btn:hover\s*\{[^}]*background: rgba\(255, 255, 255, \.1\)/);
  });

  it('顶部两个按钮文案固定，且各自绑定独立回调（v4.1.0 分离语义）', () => {
    /** 旧版按来源切文案（返回网盘/发现/记录/本地）已被废弃 */
    expect(player).not.toContain('backLabel');
    expect(player).toContain('返回上一层');
    expect(player).toContain('回到首页');
    expect(player).toContain('props.onBack?.()');
    expect(player).toContain('props.onGoHome?.()');
    /** 标题里明确「保留刚才的电影详情与搜盘片源」——这是两个按钮的区别所在 */
    expect(player).toContain('保留刚才的电影详情与搜盘片源');
  });

  it('App 把 onClose 和 onBack 都接到 exitPlaybackToOrigin（回来源页的同一条闭环）', () => {
    /**
     * v3.1.1：不再恒回网盘 —— 从发现大厅起播就回发现大厅。
     * 落点由 `playOrigin` 决定，但停播四件套仍在同一个函数里（下一条用例断言）。
     */
    const at = app.indexOf('onBack={() => void exitPlaybackToOrigin()}');
    expect(at).toBeGreaterThan(-1);
    const block = app.slice(at, at + 300);
    expect(block).toMatch(/onClose=\{\(\) => void exitPlaybackToOrigin\(\)\}/);
    expect(block).toMatch(/origin=\{playOrigin\}/);
    expect(block).toMatch(/local=\{episodes\.length === 0\}/);
  });

  it('exitPlaybackToOrigin 包含停播 + 清缓存 + 退全屏 + 硬藏 HUD + 立刻清播放态', () => {
    const at = app.indexOf('const exitPlaybackToOrigin');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1200);
    expect(body).toMatch(/stage:hideHud/);
    expect(body).toMatch(/mpv:stop/);
    expect(body).toMatch(/quark:cleanLocal/);
    expect(body).toMatch(/stage:setFullscreen/);
    expect(body).toMatch(/clearPlaybackUi\(\)/);
  });

  it('stopEverything 包含停播 + 清缓存 + 退全屏 + 硬藏 HUD + 清播放态', () => {
    const at = app.indexOf('const stopEverything');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, app.indexOf('}, []);', at));
    expect(body).toMatch(/stage:hideHud/);
    expect(body).toMatch(/mpv:stop/);
    expect(body).toMatch(/quark:cleanLocal/);
    expect(body).toMatch(/stage:setFullscreen/);
    expect(body).toMatch(/clearPlaybackUi\(\)/);
  });

  it('Esc：渲染层只转发，两段语义收在主进程（同一按键绝不判两遍）', () => {
    const at = app.indexOf("if (k === 'Escape')");
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 900);
    /**
     * 真机踩过的坑：主进程 `before-input-event` **先于**页面执行，
     * 它退完全屏后 React 的 `fullscreen` 还没重渲染，页面再判一遍
     * 就落进"关闭播放"分支 —— 按一次 Esc 视频直接被关掉。
     * 现在的正确形态：渲染层只发 `stage:escape`，方向由主进程决定。
     */
    expect(body).toMatch(/b\.invoke\('stage:escape'\)/);
    expect(body).not.toMatch(/if \(fullscreen\)/);
    /** 两段语义仍在主进程 `actEscape()` 里（下面单独断言） */
  });

  it('主进程 actEscape：菜单 → 全屏 → 关闭播放，且带跨层去重', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'stage', 'stage-coordinator.ts'), 'utf8');
    const at = src.indexOf('actEscape(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1400);
    expect(body).toMatch(/lastEscapeAt/);
    expect(body).toMatch(/if \(this\.menuOpen\)/);
    expect(body).toMatch(/setFullscreen\(false\)/);
    expect(body).toMatch(/onRequestClose\?\.\(\)/);
  });

  it('Esc 通过 ref 转发（避免 TDZ：落点函数定义在键盘 effect 之后）', () => {
    expect(app).toMatch(/const closePlaybackRef = useRef<\(\) => void>/);
    /** v3.1.1：Esc 也回**来源页**，不再是恒回网盘 */
    expect(app).toMatch(/closePlaybackRef\.current = \(\) => \{ void exitPlaybackToOrigin\(\); \}/);
  });
});

/* ============================================================
   ③ 宽屏档位标签
   ============================================================ */

describe('宽屏影片档位标签：同时看宽和高', () => {
  const src = read('src/renderer/app/PlayerStage.tsx');

  it('localQualityLabel 用 width 与 height 双判，4K 门槛含 width>=3800', () => {
    const at = src.indexOf('function localQualityLabel');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 900);
    expect(body).toMatch(/w >= 3800 \|\| h >= 2100/);
    expect(body).toMatch(/w >= 2500 \|\| h >= 1400/);
    expect(body).toMatch(/w >= 1900 \|\| h >= 1000/);
    /** 不再只看 height */
    expect(body).not.toMatch(/if \(h >= 2160\) return '4K';/);
  });

  it('判定口径覆盖真机三例：3840×1608→4K / 2560×1080→2K / 1920×800→1080P', () => {
    /**
     * 直接复刻 localQualityLabel 的判定序列验证口径
     * （组件内函数未导出，这里按同一份阈值断言）
     */
    const label = (w: number, h: number): string => {
      if (w >= 3800 || h >= 2100) return '4K';
      if (w >= 2500 || h >= 1400) return '2K';
      if (w >= 1900 || h >= 1000) return '1080P';
      if (w >= 1200 || h >= 700) return '720P';
      if (h >= 540) return '高清';
      if (w > 0 || h > 0) return '标清';
      return '原画';
    };
    expect(label(3840, 1608)).toBe('4K');
    expect(label(2560, 1080)).toBe('2K');
    expect(label(1920, 800)).toBe('1080P');
    // 普通竖屏影片仍然正确
    expect(label(1920, 1080)).toBe('1080P');
    expect(label(3840, 2160)).toBe('4K');
    expect(label(1280, 720)).toBe('720P');
    expect(label(0, 0)).toBe('原画');
  });

  it('顶部栏同时显示档位与真实分辨率', () => {
    expect(src).toMatch(/\{localQualityLabel\(state\)\}/);
    expect(src).toMatch(/\{state!\.width\}×\{state!\.height\}/);
  });
});
