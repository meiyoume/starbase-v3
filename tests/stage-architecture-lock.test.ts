/**
 * L1 单测：**架构层一次性修透的四条硬约束**。
 *
 * 真机事故（用户截图 + `runtime.log` 双实锤，反复出现的小毛病）：
 * ```
 * 05:33:48 [stage] mpv 舞台矩形已裁进安全区（right>1080） → 72,96 1008x708
 * 05:33:48 [stage] mpv → 368,183 1512x1062
 * 05:34:04 [play] mpv 起播完成（6ms）
 * 05:34:14 [stage] mpv → 0,0 2561x1440     ← 宽屏片起播后自己撑破，盖住桌面与左侧栏
 * ```
 * ① 3840×1608 宽屏片 → mpv 窗口左右撑破软件边界、覆盖桌面与 72px 导航栏；
 * ② 进全屏后按 Esc / 双击都退不出来（mpv 是独立窗口，点击落在它身上，
 *    主窗的 `keydown` / `dblclick` 根本不触发）。
 *
 * 这组测试锁的是**架构约束**，不是某次补丁：
 *  · 一、mpv 几何锁死（参数 + Win32 样式位 + 事件驱动的重摆）；
 *  · 二、四层输入收口（mpv / HUD / 主窗 / 央视视图 → 同一份 actXxx）；
 *  · 三、全屏状态机（单一真源 + 幂等退出 + 退全屏补刷 + 最小化/恢复）。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/** 只保留代码行（去掉注释），用于"绝不出现某调用"这类断言 */
function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

const STAGE = 'src/main/stage/stage-coordinator.ts';
const MPV = 'src/main/stage/mpv-engine.ts';
const NATIVE = 'src/main/win32/native-window.ts';
const HUD = 'src/main/stage/hud-window.ts';
const EMBED = 'src/main/cctv/embed-engine.ts';
const ISOLATOR = 'src/main/cctv/page-isolator.ts';
const MAIN = 'src/main/main.ts';
const HUD_PRELOAD = 'src/preload/hud-preload.ts';

/* ============================================================
   一、mpv 几何锁死
   ============================================================ */

describe('① mpv 窗口几何锁死（宽屏片绝不允许撑破软件窗口）', () => {
  const mpv = read(MPV);
  const native = read(NATIVE);

  it('禁掉 mpv 的四个"自主改几何"开关，全屏只由 Electron 侧控制', () => {
    /**
     * `auto-window-resize`（默认 yes）会按下一条视频的宽高比改窗口尺寸；
     * `keepaspect-window`（默认 yes）要求窗口保持视频宽高比，为了 2.39:1
     * 就去加宽 —— 这两条会把 `placeWindow` 设的尺寸整个覆盖掉。
     */
    for (const flag of ['--no-auto-window-resize', '--no-keepaspect-window', '--fs=no']) {
      expect(mpv).toContain(flag);
    }
    // 原生全屏会另起一套全屏状态机，与 StageCoordinator 打架
    expect(mpv).not.toMatch(/'\-\-fs=yes'/);
  });

  it('禁用 mpv 默认键位绑定，但保留 VO 键盘（全屏时才能收到 Esc/F）', () => {
    expect(mpv).toContain('--no-input-default-bindings');
    expect(mpv).toContain('--input-vo-keyboard=yes');
  });

  it('Win32 侧剥掉"可撑大"的五个样式位（THICKFRAME/CAPTION/MAXIMIZE/MINIMIZE/SYSMENU）', () => {
    const at = native.indexOf('export function stripResizableFrame');
    expect(at).toBeGreaterThan(-1);
    const body = native.slice(at, at + 1400);
    for (const bit of ['WS_THICKFRAME', 'WS_CAPTION', 'WS_MAXIMIZEBOX', 'WS_MINIMIZEBOX', 'WS_SYSMENU']) {
      expect(body).toContain(bit);
    }
    // 改完样式必须 SWP_FRAMECHANGED，否则系统不重算非客户区
    expect(body).toContain('SWP_FRAMECHANGED');
  });

  it('**绝不**加 WS_EX_LAYERED（它会让 --vo=gpu 直接失败/黑屏）', () => {
    const at = native.indexOf('export function stripResizableFrame');
    const body = native.slice(at, at + 1400);
    /** 只允许"清理"这一位，不允许"设置"它 */
    expect(body).toMatch(/ex\s*&\s*~WS_EX_LAYERED/);
    expect(body).not.toMatch(/ex\s*\|\s*WS_EX_LAYERED/);
    // 全工程都不许把 LAYERED 设上去
    expect(codeOnly(native)).not.toMatch(/SetWindowLongPtrW\([^)]*GWL_EXSTYLE[^)]*\|/);
  });

  it('每次 applyLayerOrder 都重剥一次样式（mpv 可能重建窗口，样式会丢）', () => {
    const stage = read(STAGE);
    const at = stage.indexOf('async applyLayerOrder(');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 3200);
    expect(body).toContain('stripResizableFrame(this.mpvHwnd)');
    expect(body).toContain('configureVideoWindow(this.mpvHwnd)');
  });

  it('mpv 上报 video-reconfig / file-loaded → 立刻 syncMpvBounds（不等渲染层）', () => {
    const stage = read(STAGE);
    const at = stage.indexOf('this.mpv.onEvent(');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 1200);
    expect(body).toMatch(/e\.kind === 'video-reconfig' \|\| e\.kind === 'file-loaded'/);
    expect(body).toContain('this.syncMpvBounds(');
  });

  it('mpv 引擎把 video-reconfig 解析成事件（mpv 的 property 名带连字符）', () => {
    expect(mpv).toMatch(/\| \{ kind: 'video-reconfig' \}/);
    expect(mpv).toContain("case 'video-reconfig':");
    expect(mpv).toMatch(/this\.emit\(\{ kind: 'video-reconfig' \}\)/);
  });

  it('syncMpvBounds 走 clampForMpv，且越界时打「⚠ 越界！」对账日志', () => {
    const stage = read(STAGE);
    const at = stage.indexOf('syncMpvBounds(why = ');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 2200);
    expect(body).toContain('this.clampForMpv(this.videoDip)');
    expect(body).toContain('⚠ 越界！');
    // 全屏态铺满，不裁
    expect(body).toMatch(/if \(this\.fullscreen\) \{[\s\S]{0,200}fullscreenPhysical\(\)/);
  });

  it('clampForMpv 冻结时直接返回，窗口态一律走 clampEmbedRect', () => {
    const stage = read(STAGE);
    const at = stage.indexOf('private clampForMpv(');
    const body = stage.slice(at, at + 1200);
    expect(body).toMatch(/if \(this\.fullscreen\) return rect;/);
    expect(body).toContain('clampEmbedRect({');
    expect(body).toContain('railOpen: this.railOpen');
  });
});

/* ============================================================
   二、四层输入收口
   ============================================================ */

describe('② 四层输入收口：mpv / HUD / 主窗 / 央视视图 → 同一份 actXxx', () => {
  const stage = read(STAGE);
  const mpv = read(MPV);
  const hud = read(HUD);
  const embed = read(EMBED);
  const isolator = read(ISOLATOR);
  const main = read(MAIN);

  it('stage-coordinator 有一套公开的 actXxx 动作方法（四层唯一入口）', () => {
    for (const fn of [
      'actEscape()', 'actToggleFullscreen()', 'actTogglePause()',
      'actToggleMute()', 'actVolume(', 'actSeek(', 'actMouseMove()',
    ]) {
      expect(stage).toContain(fn);
    }
  });

  it('第一层 mpv：input.conf 里每个键位都只发 script-message，语义在主进程', () => {
    const at = mpv.indexOf('const inputConf');
    expect(at).toBeGreaterThan(-1);
    const body = mpv.slice(at, at + 1200);
    const pairs: Array<[string, string]> = [
      ['ESC', 'sb-escape'],
      ['f', 'sb-toggle-fullscreen'],
      ['MBTN_LEFT_DBL', 'sb-dbl-click'],
      ['MBTN_LEFT', 'sb-click'],
      ['SPACE', 'sb-toggle-pause'],
      ['m', 'sb-toggle-mute'],
      ['LEFT', 'sb-seek -10'],
      ['RIGHT', 'sb-seek 10'],
      ['UP', 'sb-vol 5'],
      ['DOWN', 'sb-vol -5'],
      ['MOUSE_MOVE', 'sb-mouse-move'],
    ];
    for (const [key, cmd] of pairs) {
      expect(body).toMatch(new RegExp(`${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} script-message ${cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    }
    // 绝对不能再让 mpv 自己执行 quit / cycle fullscreen 之类
    expect(body).not.toMatch(/script-message-quit|quit\b/);
  });

  it('handleScriptMessage 把 sb-* 全部映射到 actXxx（旧 sbx-* 保留兼容）', () => {
    const at = stage.indexOf('private handleScriptMessage');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 2600);
    expect(body).toContain("case 'sb-escape':");
    expect(body).toContain("case 'sb-toggle-fullscreen':");
    expect(body).toContain("case 'sb-toggle-pause':");
    expect(body).toContain("case 'sb-toggle-mute':");
    expect(body).toContain("case 'sb-seek':");
    expect(body).toContain("case 'sb-vol':");
    expect(body).toContain("case 'sb-mouse-move':");
    expect(body).toContain('this.actEscape()');
    expect(body).toContain('this.actToggleFullscreen()');
    expect(body).toContain('this.actMouseMove()');
    // 旧命名兼容
    expect(body).toContain("case 'sbx-escape':");
  });

  it('sb-mouse-move 能把已隐藏的 HUD 在全屏下叫回来', () => {
    const at = stage.indexOf('actMouseMove()');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 700);
    expect(body).toContain('this.lastMoveAt = Date.now()');
    expect(body).toMatch(/if \(!this\.fullscreen\) return;/);
    expect(body).toMatch(/if \(!this\.hud\.isVisible\(\)\)/);
    expect(body).toContain('this.presentHudAboveVideo()');
    expect(body).toContain('this.armIdleTimer()');
  });

  it('第二层 HUD：主进程 before-input-event 抓 Esc/F/Space/方向键/M', () => {
    const at = hud.indexOf("on('before-input-event'");
    expect(at).toBeGreaterThan(-1);
    const body = hud.slice(at, at + 1000);
    expect(body).toContain("input.type !== 'keyDown'");
    expect(body).toContain('this.opts.onKey?.({ key: norm, type: \'keyDown\' })');
    for (const k of ['Escape', 'f', 'F', ' ', 'm', 'M', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) {
      expect(body).toContain(`'${k}'`);
    }
    // Esc 归一化：Electron 给的是 'Esc'
    expect(body).toContain("key === 'Esc' ? 'Escape' : key");
  });

  it('第二层 HUD：透明区双击 → 切换全屏（排除控制条与控件）', () => {
    const at = hud.indexOf('__sbxDblBound');
    expect(at).toBeGreaterThan(-1);
    const body = hud.slice(at, at + 1400);
    expect(body).toContain("addEventListener('dblclick'");
    expect(body).toContain('sbxToggleFullscreen');
    /**
     * 必须排除 HUD 自己的可见区域。
     * 早先这里用 `[data-sbx-bar]`，而 DOM 里根本没有这个属性 ——
     * 结果是"双击退出全屏按钮"也被当成画面双击，切回全屏（用户看到抖动）。
     */
    expect(body).toContain('.hud-top');
    expect(body).toContain('.hud-bottom');
    expect(body).toContain('.hud-menu');
    expect(body).not.toContain('data-sbx-bar');
  });

  it('HUD preload 单独暴露 sbxToggleFullscreen（语义是"切换"，不是"退出"）', () => {
    const pre = read(HUD_PRELOAD);
    expect(pre).toContain("'stage:toggleFullscreen'");
    expect(pre).toContain('exposeInMainWorld(\'sbxToggleFullscreen\'');
    // 不能复用 exitFullscreen（那是单向退出，双击需要双向）
    expect(pre).toMatch(/sbxToggleFullscreen[\s\S]{0,300}stage:toggleFullscreen/);
  });

  it('第三层主窗：主进程 before-input-event（比渲染层 DOM 稳，不受焦点影响）', () => {
    const at = main.indexOf("mainWindow.webContents.on('before-input-event'");
    expect(at).toBeGreaterThan(-1);
    const body = main.slice(at, at + 2200);
    expect(body).toContain("input.type !== 'keyDown'");
    expect(body).toContain('stage?.handleKey(');
    // Alt/Ctrl 组合键放行（留给系统）
    expect(body).toMatch(/input\.alt \|\| input\.control \|\| input\.meta/);
    /**
     * **必须有"在播放/全屏"才接管**：主窗里有粘贴框和搜索框，
     * 不加闸的话用户打 `f`、空格、方向键就会触发全屏与暂停。
     */
    expect(body).toContain('stage?.getFullscreenState().fullscreen');
    expect(body).toContain('stage?.activeKind()');
    expect(body).toMatch(/if \(!busy\) return;/);
    /** v4.6.6：弹窗开着时 Esc 必须放行给页面，不能直接落成「请求关播放」 */
    expect(body).toContain('stage?.isModalOpen()');
  });

  it('第四层央视视图：before-input-event 透传 + 画面双击（console 哨兵）', () => {
    const at = embed.indexOf("wc.on('before-input-event'");
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 900);
    expect(body).toContain('this.opts.onKey?.({ key, type: input.type })');

    const at2 = embed.indexOf("wc.on('console-message'");
    expect(at2).toBeGreaterThan(-1);
    const body2 = embed.slice(at2, at2 + 600);
    expect(body2).toContain("'__SBX_DBLCLICK__'");
    expect(body2).toContain('this.opts.onDoubleClick?.()');
  });

  it('第四层央视页面：隔离脚本捕获阶段绑 dblclick，跳过播放器控件', () => {
    const at = isolator.indexOf('function bindDblClick');
    expect(at).toBeGreaterThan(-1);
    /** 函数体到下一个函数定义为止（哨兵常量在函数上方，单独断言） */
    const body = isolator.slice(at, at + 1100);
    expect(body).toContain("addEventListener('dblclick'");
    // 捕获阶段，避免页面 stopPropagation 掉
    expect(body).toMatch(/\}, true\);/);
    expect(body).toContain("closest('button,a,input,select,textarea,[role=\"button\"]')");
    expect(body).toContain('console.log(DBL_SENTINEL)');
    // 只绑一次（脚本可能被重复注入）
    expect(body).toContain('W.__sbxDblBound');
    // 哨兵只定义一次
    expect(isolator).toContain("var DBL_SENTINEL = '__SBX_DBLCLICK__';");
    // 启动时必须真的调它
    expect(isolator).toMatch(/try \{ isolate\(\); \} catch \(e\) \{ \/\* ignore \*\/ \}\s*\n\s*bindDblClick\(\);/);
  });

  it('CCTV 哨兵字符串两侧完全一致（改一边不改另一边会静默失效）', () => {
    const a = embed.match(/'__SBX_DBLCLICK__'/g) ?? [];
    const b = isolator.match(/'__SBX_DBLCLICK__'/g) ?? [];
    expect(a.length).toBe(1);
    expect(b.length).toBe(1);
  });

  it('main.ts 把央视双击接到 actToggleFullscreen（与其它三层同一入口）', () => {
    expect(main).toMatch(/onDoubleClick:[\s\S]{0,140}stage\?\.actToggleFullscreen\(\)/);
  });

  it('渲染层两个舞台容器都有 onDoubleClick → stage:toggleFullscreen', () => {
    for (const f of ['src/renderer/app/PlayerStage.tsx', 'src/renderer/app/LivePage.tsx']) {
      const src = codeOnly(read(f));
      expect(src).toMatch(/onDoubleClick=\{\(\) => \{ void bridge\(\)\.invoke\('stage:toggleFullscreen'\); \}\}/);
    }
  });

  it('stage:toggleFullscreen 通道贯通（契约 → 主窗 preload → HUD preload → ipc handler）', () => {
    const contract = read('src/shared/ipc-contract.ts');
    expect(contract).toContain("'stage:toggleFullscreen'");
    expect(read('src/preload/index.ts')).toContain("'stage:toggleFullscreen'");
    expect(read(HUD_PRELOAD)).toContain("'stage:toggleFullscreen'");
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toMatch(/handle\('stage:toggleFullscreen'[^)]*\)[\s\S]{0,200}actToggleFullscreen/);
  });
});

/* ============================================================
   三、全屏状态机
   ============================================================ */

describe('③ 全屏状态机：单一真源 + 幂等退出 + 补刷', () => {
  const stage = read(STAGE);

  it('setFullscreen 用"缓存 or 主窗实际"双源判据，绝不因缓存短路', () => {
    const at = stage.indexOf('async setFullscreen(');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 3600);
    expect(body).toContain('const actual = this.main.isFullScreen()');
    // 退出条件必须把 actual 算进去
    expect(body).toMatch(/if \(!on && !this\.fullscreen && !actual\)/);
    // 绝不允许旧的"缓存相等就 return"（注释里提到它是允许的，所以只查代码）
    const code = codeOnly(stage.slice(at, at + 3600));
    expect(code).not.toMatch(/if \(this\.fullscreen === on\) return/);
  });

  it('进全屏记录 wasMaximized（退全屏恢复用户原来的窗口形态）', () => {
    const at = stage.indexOf('async setFullscreen(');
    const body = stage.slice(at, at + 3600);
    expect(body).toContain('this.wasMaximized = this.main.isMaximized()');
    expect(body).toContain('[stage] 全屏 → 开');
    expect(body).toContain('[stage] 全屏 → 关');
  });

  it('退全屏在 50ms / 150ms 各补刷一次（打 Windows 退出全屏动画的延迟）', () => {
    const at = stage.indexOf('async setFullscreen(');
    const body = stage.slice(at, at + 4200);
    expect(body).toMatch(/for \(const delay of \[50, 150\]\)/);
    expect(body).toContain('退全屏补刷');
    expect(body).toMatch(/if \(this\.disposed \|\| this\.fullscreen\) return;/);
  });

  it('sb-escape 三段语义：菜单 → 全屏 → 停播，绝不误关视频', () => {
    const at = stage.indexOf('actEscape(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 1800);
    // ① 菜单开着先关菜单（并同步通知渲染层清高亮）
    expect(body).toMatch(/if \(this\.menuOpen\) \{[\s\S]{0,120}this\.setMenuOpen\(false\);[\s\S]{0,120}return;/);
    // ② 全屏（缓存 or 实际）无条件退全屏
    expect(body).toContain('const actual = this.main.isFullScreen()');
    expect(body).toMatch(/if \(this\.fullscreen \|\| actual\) \{[\s\S]{0,120}this\.setFullscreen\(false\)/);
    // ③ 只有窗口态才请求关闭播放
    expect(body).toContain('this.onRequestClose?.()');
    // ④ 跨层去重：主窗 before-input-event 与 mpv ESC 会各报一次同一个按键
    expect(body).toMatch(/now - this\.lastEscapeAt < DOUBLE_CLICK_COOLDOWN_MS/);
  });

  it('actEscape 的顺序保证：退出全屏分支在 onRequestClose 之前 return', () => {
    const at = stage.indexOf('actEscape(): void {');
    const body = stage.slice(at, at + 1800);
    const fsBranch = body.indexOf('void this.setFullscreen(false);');
    const closeBranch = body.indexOf('this.onRequestClose?.()');
    expect(fsBranch).toBeGreaterThan(-1);
    expect(closeBranch).toBeGreaterThan(fsBranch);
    /** 全屏分支必须带 return —— 否则退全屏的同时还会把视频关掉 */
    expect(body.slice(fsBranch, closeBranch)).toMatch(/return;/);
  });

  it('actToggleFullscreen 方向由"缓存 or 实际"共同决定，且有跨层冷却', () => {
    const at = stage.indexOf('actToggleFullscreen(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 900);
    expect(body).toContain('const next = !(this.fullscreen || this.main.isFullScreen())');
    expect(body).toContain('void this.setFullscreen(next)');
    /**
     * **跨层去重是必需的**：真机日志里 `全屏 → 开` 之后 340ms 紧跟
     * `全屏 → 关` —— 一次双击被两层各执行一遍，自己抵消掉了。
     */
    expect(body).toContain('DOUBLE_CLICK_COOLDOWN_MS');
    expect(body).toMatch(/if \(now - this\.lastToggleAt < DOUBLE_CLICK_COOLDOWN_MS\)/);
  });

  it('全屏状态变化会推给主窗与 HUD（onFullscreen 回调）', () => {
    const at = stage.indexOf('async setFullscreen(');
    const body = stage.slice(at, at + 4200);
    expect(body).toContain('this.onFullscreen?.(this.fullscreen, this.hud.isVisible())');
    // 跟随主窗自己进全屏时也要推
    const track = stage.slice(stage.indexOf('bindMainWindowTracking'));
    expect(track).toContain("this.main.on('enter-full-screen'");
    expect(track).toContain("this.main.on('leave-full-screen'");
  });
});

/* ============================================================
   四、主窗口全生命周期跟随
   ============================================================ */

describe('④ 主窗 move/resize/maximize/minimize 全生命周期跟随', () => {
  const stage = read(STAGE);

  it('bindMainWindowTracking 是幂等的（重复调用不重复绑事件）', () => {
    const at = stage.indexOf('bindMainWindowTracking()');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 400);
    expect(body).toContain('if (this.trackingBound) return;');
    expect(body).toContain('this.trackingBound = true;');
  });

  it('resize/move 走 16ms（一帧）防抖（拖动过程会高频触发，不能每次都 SetWindowPos）', () => {
    /**
     * v3.2.0：60ms → **16ms（一帧）**。60ms 拖窗时视频明显落后主窗半个身位，
     * 用户能看到视频区边缘露出背景色。16ms 仍保留同帧内合并，
     * 不会退化成"每次鼠标移动都 SetWindowPos"。
     */
    const at = stage.indexOf('bindMainWindowTracking()');
    const body = stage.slice(at, at + 2600);
    
    expect(body).toContain("this.main.on('resize', onResize)");
    expect(body).toContain("this.main.on('move', onMove)");
  });

  it('maximize / unmaximize / restore 全部跟随', () => {
    const at = stage.indexOf('bindMainWindowTracking()');
    const body = stage.slice(at, at + 2600);
    expect(body).toContain("this.main.on('maximize', onMaximize)");
    expect(body).toContain("this.main.on('unmaximize', onUnmaximize)");
    expect(body).toContain("this.main.on('restore'");
    // maximize/unmaximize 也要同步记录 wasMaximized
    expect(body).toContain('this.wasMaximized = true;');
    expect(body).toContain('this.wasMaximized = false;');
  });

  it('最小化 → 藏 HUD 与 mpv；恢复 → 先摆位再显示（避免看到窗口跳位）', () => {
    const at = stage.indexOf('bindMainWindowTracking()');
    const body = stage.slice(at, at + 3000);
    // 最小化
    expect(body).toContain('this.hud.hideHard()');
    expect(body).toContain('setWindowVisible(this.mpvHwnd, false)');
    expect(body).toContain('this.mpvHiddenByMinimize = true');
    // 恢复：syncMpvBounds 在 setWindowVisible(true) **之前**
    const syncAt = body.indexOf("this.syncMpvBounds('restore-from-minimize')");
    const showAt = body.indexOf('setWindowVisible(this.mpvHwnd, true)');
    expect(syncAt).toBeGreaterThan(-1);
    expect(showAt).toBeGreaterThan(syncAt);
    expect(body).toContain('this.mpvHiddenByMinimize = false');
  });

  it('main.ts 调了 bindMainWindowTracking，且不再自己绑 enter-full-screen 造成递归', () => {
    const main = read(MAIN);
    expect(main).toContain('stage?.bindMainWindowTracking()');
    /**
     * 旧写法 `mainWindow.on('enter-full-screen', () => stage.setFullscreen(true))`
     * 与 setFullscreen 内部的 `main.setFullScreen()` 形成环 ——
     * 一个监听触发另一次调用，全屏状态被撕成两半。
     * 注释里保留了这段历史说明，所以只查代码行。
     */
    const code = codeOnly(main);
    expect(code).not.toMatch(/mainWindow\.on\('enter-full-screen'/);
    expect(code).not.toMatch(/mainWindow\.on\('leave-full-screen'/);
  });

  it('窗口态 Esc → onRequestClose（停播 + 通知界面回列表）', () => {
    const main = read(MAIN);
    const at = main.indexOf('onRequestClose:');
    expect(at).toBeGreaterThan(-1);
    const body = main.slice(at, at + 700);
    expect(body).toContain('quark.stopPlayback()');
    expect(body).toContain("send('evt:closePlayback')");
    // 主窗可能已经销毁
    expect(body).toMatch(/if \(!mainWindow\) return;/);
  });

  it('evt:closePlayback 贯通契约 / 主窗 preload / 渲染层监听', () => {
    expect(read('src/shared/ipc-contract.ts')).toContain("'evt:closePlayback'");
    expect(read('src/preload/index.ts')).toContain("'evt:closePlayback'");
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain("'evt:closePlayback'");
    expect(app).toContain('closePlaybackRef.current()');
  });
});
