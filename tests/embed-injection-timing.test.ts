import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**内嵌引擎的注入时机与几何防御**（`embed-engine.ts` 源码级 + 行为级）。
 *
 * 三个必须钉死的点，每个都对应一次真机事故：
 *
 *  ① **黑底护罩必须在导航之后注入**
 *     `loadURL()` 之前调 `insertCSS`，会在页面提交导航的瞬间被 Chromium 清空 ——
 *     实测完全不起作用，用户看到的就是"隔离完全没生效，整张网页都在"。
 *     现在必须挂在 `did-start-navigation` / `dom-ready` / `did-finish-load` 上，
 *     且**每个文档重注一次**。
 *
 *  ② **隔离脚本必须在 `dom-ready` 与子帧 `did-frame-finish-load` 上执行**
 *     真实央视页把 `<video>` 放进 iframe 的情况，主框架注入碰不到子帧。
 *     同时任何 `executeJavaScript` 异常都必须打到主进程日志，**严禁静默吞错**。
 *
 *  ③ **没有可信矩形就隐藏视图**，绝不按 `(0,0,1280,720)` 这种默认值摆
 *     —— 那是「侧边栏 / 顶栏 / 频道栏全部点不到」的直接成因。
 *
 * 说明：这些断言是"源码契约"级别的（不启动 Electron）。理由是这个引擎与
 * `WebContentsView` 强耦合，在 vitest 里真起窗口既违反"零弹窗"红线，
 * 也测不出"事件挂在哪"这件事 —— 而那恰恰是本次的根因。
 * 行为级的部分（`clampEmbedRect`）已经在 `embed-geometry.test.ts` 里穷举过。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

function read(rel: string): string {
  return readSourceCluster(rel);
}

/** 去掉注释行，只留代码（避免把解释文字当实现断言） */
function codeOnly(src: string): string {
  return src
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

const EMBED = 'src/main/cctv/embed-engine.ts';

describe('黑底护罩的注入时机', () => {
  it('loadURL 之前那次 insertCSS 只是兜底，真正的注入必须挂在导航事件上', () => {
    const src = read(EMBED);
    const code = codeOnly(src);
    // 三个关键时机一个都不能少
    expect(code).toMatch(/on\('did-start-navigation'/);
    expect(code).toMatch(/on\('dom-ready'/);
    expect(code).toMatch(/on\('did-finish-load'/);
    // 而且这些监听里都要调注入
    const at = code.indexOf("on('did-start-navigation'");
    const seg = code.slice(at, at + 2600);
    expect(seg).toMatch(/injectBlackoutCss\(/);
  });

  it('黑底注入按"文档代"去重（导航后必须重注，不能只注一次就锁死）', () => {
    const src = read(EMBED);
    const code = codeOnly(src);
    expect(code).toMatch(/blackoutDocSeq/);
    // 去重条件必须是"同一个文档才跳过"
    expect(code).toMatch(/if \(this\.blackoutDocSeq === this\.docSeq\) return;/);
    // 导航开始时重置，才能让下一份文档重新注入
    expect(code).toMatch(/this\.blackoutDocSeq = -1/);
    const at = code.indexOf("on('did-start-navigation'");
    expect(code.slice(at, at + 900)).toMatch(/blackoutDocSeq = -1/);
  });

  it('insertCSS 的 Promise 拒绝会被记录（而不是悄悄消失）', () => {
    const code = codeOnly(read(EMBED));
    const at = code.indexOf('insertCSS(css');
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, at + 500)).toMatch(/\.catch\(/);
  });
});

describe('隔离脚本的注入时机', () => {
  it('dom-ready / did-finish-load / did-frame-finish-load 三处都注入', () => {
    const src = read(EMBED);
    const code = codeOnly(src);
    for (const evt of ['dom-ready', 'did-finish-load', 'did-frame-finish-load']) {
      expect(code, `缺少 ${evt} 监听`).toContain(`on('${evt}'`);
    }
    // 子帧事件要显式跳过主框架（主框架由上面两处覆盖）
    const at = code.indexOf("on('did-frame-finish-load'");
    expect(code.slice(at, at + 400)).toMatch(/isMainFrame/);
  });

  it('注入去重按"文档代"，不是按 webContents.id（否则 302 纠正后的第二份文档永远不注入）', () => {
    const src = read(EMBED);
    const code = codeOnly(src);
    expect(code).toMatch(/injectedDocSeq/);
    expect(code).toMatch(/docSeq\+\+/);
    // 旧的 webContents id 去重必须消失
    expect(code).not.toMatch(/injectedFor/);
  });

  it('子帧真的被逐个注入（framesInSubtree）', () => {
    const code = codeOnly(read(EMBED));
    expect(code).toMatch(/framesInSubtree/);
    expect(code).toMatch(/for \(const f of frames\)/);
    // 子帧注入失败也必须留日志
    const at = code.indexOf('for (const f of frames)');
    expect(code.slice(at, at + 900)).toMatch(/子帧隔离失败/);
  });

  it('executeJavaScript 异常必须打到主进程日志（严禁静默吞错）', () => {
    const code = codeOnly(read(EMBED));
    // injectAll 的 catch 要 log
    const at = code.indexOf('private async injectAll');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 3400);
    expect(body).toMatch(/catch \(e\)[\s\S]{0,300}this\.log\(/);
    expect(body).toMatch(/注入隔离脚本失败/);
    // callIsolator 也一样
    const at2 = code.indexOf('private async callIsolator');
    const body2 = code.slice(at2, at2 + 900);
    expect(body2).toMatch(/catch \(e\)[\s\S]{0,220}this\.log\(/);
  });

  it('注入后会立刻 isolate 一次并回报 stats（不是装完脚本就结束）', () => {
    const code = codeOnly(read(EMBED));
    const at = code.indexOf('private async injectAll');
    const body = code.slice(at, at + 2600);
    expect(body).toMatch(/callIsolator[^)]*'isolate'/);
    expect(body).toMatch(/'stats'/);
    expect(body).toMatch(/onReady/);
  });
});

describe('几何：没有可信矩形不许乱摆', () => {
  it('新建视图后立刻 setVisible(false)，等可信矩形才显示', () => {
    const code = codeOnly(read(EMBED));
    const at = code.indexOf("new WebContentsView");
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1500);
    expect(body).toMatch(/setViewVisible\(v, false\)/);
  });

  it('setBounds 走 clampEmbedRect 硬校验；裁不出空间就隐藏（绝不回退整窗）', () => {
    const code = codeOnly(read(EMBED));
    expect(code).toMatch(/clampEmbedRect\(/);
    const at = code.indexOf('setBounds(rect: DipRect)');
    const body = code.slice(at, at + 2400);
    expect(body).toMatch(/if \(!r\.rect\)/);
    expect(body).toMatch(/setViewVisible\(v, false\)/);
    // 绝不出现"回退成整窗"的写法
    expect(body).not.toMatch(/getContentSize\(\)[\s\S]{0,120}setBounds/);
  });

  it('stop()/dispose() 都会先隐藏再移除（避免残留一帧挡住鼠标）', () => {
    const code = codeOnly(read(EMBED));
    for (const fn of ['async stop()', 'async dispose()']) {
      const at = code.indexOf(fn);
      expect(at).toBeGreaterThan(-1);
      const body = code.slice(at, at + 1200);
      expect(body, `${fn} 缺 setVisible(false)`).toMatch(/setViewVisible\(v, false\)/);
      expect(body, `${fn} 缺 removeChildView`).toMatch(/removeChildView\(v\)/);
    }
  });

  it('dispose 真的 close 掉 webContents（否则后台继续解码烧 CPU）', () => {
    const code = codeOnly(read(EMBED));
    const at = code.indexOf('async dispose()');
    expect(code.slice(at, at + 1200)).toMatch(/webContents\.close\(\)/);
  });
});

describe('协调器：假量测必须被丢弃', () => {
  const STAGE = 'src/main/stage/stage-coordinator.ts';

  it('setVideoRect 先过 isPlausibleStageRect，不可信就作废', () => {
    const code = codeOnly(read(STAGE));
    expect(code).toMatch(/isPlausibleStageRect\(/);
    expect(code).toMatch(/if \(!plaus\.ok\)/);
    expect(code).toMatch(/this\.videoRectValid = false/);
  });

  it('初始矩形是 1x1 哨兵 + videoRectValid=false（不再是写死的 1280x720）', () => {
    const code = codeOnly(read(STAGE));
    expect(code).toMatch(/dipRect\(0, 0, 1, 1\)/);
    expect(code).toMatch(/videoRectValid = false/);
    // 旧的写死值必须消失
    expect(code).not.toMatch(/dipRect\(0, 0, 1280, 720\)/);
  });

  it('窗口态没量过时用**安全区估算**兜底（既安全又不黑屏），全屏才铺满内容区', () => {
    const code = codeOnly(read(STAGE));
    const at = code.indexOf('private applyEmbedBounds');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 3200);
    /**
     * 全屏判定用 `inFs`（`this.fullscreen || main.isFullScreen()`）——
     * 真机上 `setFullScreen()` 后 `getContentSize()` 会滞后一两百毫秒，
     * 只看缓存 `this.fullscreen` 会在全屏瞬间量到窗口尺寸，把视图钉死在窗口矩形。
     */
    expect(body).toMatch(/if \(inFs\)/);
    expect(body).toMatch(/if \(this\.videoRectValid\)/);
    /**
     * 兜底必须是 `safeVideoDip()`（内容区减侧栏/顶栏/频道栏/底栏），
     * **不是** hideView()。
     *
     * 为什么改这条：hideView 在"直接起播、还没进直播页"的路径上会让画面全黑，
     * 用户看到的是"点了频道之后什么都没有"。而 safeVideoDip 算出来的盒子
     * 天然落在安全区内（左 76 / 上 56 / 右扣 300 / 下扣 52），
     * 不可能盖住界面 —— 且引擎侧还有 `clampEmbedRect` 兜第二道。
     */
    expect(body).toMatch(/safeVideoDip\(\)/);
    expect(body).not.toMatch(/hideView\?\.\(\)/);
  });

  it('每次摆位都同步 layoutContext 给引擎（内容区 / 频道栏 / 全屏）', () => {
    const code = codeOnly(read(STAGE));
    expect(code).toMatch(/setLayoutContext\?\.\(/);
    const at = code.indexOf('private applyEmbedBounds');
    const body = code.slice(at, at + 3200);
    expect(body).toMatch(/railOpen: this\.railOpen/);
    expect(body).toMatch(/fullscreen: inFs/);
  });
});

describe('切页：视图必须立刻让出鼠标', () => {
  it('App 的 stopEverything 第一句就是 live:hideNow（不等清理链）', () => {
    const code = codeOnly(read('src/renderer/app/App.tsx'));
    const at = code.indexOf('const stopEverything = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1400);
    const hideAt = body.indexOf("invoke('live:hideNow')");
    const mpvStopAt = body.indexOf("invoke('mpv:stop')");
    expect(hideAt).toBeGreaterThan(-1);
    expect(mpvStopAt).toBeGreaterThan(hideAt);
    // 必须是"发了就走"，不 await（否则就失去了止血的意义）
    const line = body.split('\n').find((l) => l.includes("invoke('live:hideNow')")) ?? '';
    expect(line).toMatch(/void b\.invoke/);
    expect(line).not.toMatch(/await/);
  });

  it('live:hideNow 有 handler，且调用 embedEngine().hideView()', () => {
    const code = codeOnly(read('src/main/ipc.ts'));
    const at = code.indexOf("handle('live:hideNow'");
    expect(at).toBeGreaterThan(-1);
    expect(code.slice(at, at + 400)).toMatch(/hideView\?\.\(\)/);
  });

  it('频道栏开/关如实上报（stage:setRailOpen）', () => {
    const live = codeOnly(read('src/renderer/app/LivePage.tsx'));
    expect(live).toMatch(/invoke\('stage:setRailOpen', railOpen\)/);
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toMatch(/handle\('stage:setRailOpen'/);
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(stage).toMatch(/setRailOpen\(open: boolean\)/);
  });
});

describe('舞台 DOM 有稳定 id，渲染层丢弃"整窗"量测', () => {
  it('LivePage 的舞台容器带 id="liveVideoStage"', () => {
    const src = read('src/renderer/app/LivePage.tsx');
    expect(src).toMatch(/id="liveVideoStage"/);
    expect(src).toMatch(/ref=\{props\.stageRef\}/);
  });

  it('App 上报前会丢弃 (0,0)+整窗 的量测', () => {
    const code = codeOnly(read('src/renderer/app/App.tsx'));
    const at = code.indexOf('const reportVideoRect');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1400);
    expect(body).toMatch(/window\.innerWidth/);
    expect(body).toMatch(/已丢弃/);
  });

  it('首帧用 rAF + 160ms 兜底重新量测（避免拿到未排版的中间值）', () => {
    const code = codeOnly(read('src/renderer/app/App.tsx'));
    expect(code).toMatch(/requestAnimationFrame/);
    expect(code).toMatch(/setTimeout\(report, 160\)/);
  });
});
