/**
 * L1 单测：**双击全屏 / 直播首台卡帧 / 网盘响应感** 三项根治的守卫。
 *
 * 全部断言基于 `runtime.log` 里的真机证据（不是猜的）：
 * ```
 * 06:02:21.829 [stage] 全屏 → 开（进入前普通窗口）
 * 06:02:25.207 [stage] 全屏 → 关（缓存=false 实际=true）   ← 一次双击被两层各执行一遍
 *
 * 06:02:31.755 [embed] WebContentsView 已创建              ← 自动起播
 * 06:02:36.986 [live] 已停止（CCTV-1 综合）                 ← 3 秒后被 live:stop 杀掉
 * 06:02:38.642 [live] 起播请求：cctv:cctv1                 ← 手动重点，重建视图
 * 06:02:44.982 [live] 一直没读到清晰度列表                  ← 卡首帧
 *
 * 06:02:13.764 [play] 点播网盘文件                          ← 点击
 * 06:02:14.625 [stream] 会话就绪 02.mp4                     ← 861ms，全程停在列表上无反馈
 * ```
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DOUBLE_CLICK_WINDOW_MS, CLICK_DELAY_MS, DOUBLE_CLICK_COOLDOWN_MS,
  HUD_HIT_LAYER_ALPHA, HUD_HIT_LAYER_BG, QUARK_DIR_CACHE_MS,
} from '../src/shared/constants';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 只保留代码行（去掉注释），用于"绝不出现某调用"这类断言 */
function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 双击全屏（mpv + HUD + 央视 三线）
   ============================================================ */

describe('① 双击进/退全屏：三条链路都不依赖"运气"', () => {
  const mpv = read('src/main/stage/mpv-engine.ts');
  const stage = read('src/main/stage/stage-coordinator.ts');
  const hud = read('src/main/stage/hud-window.ts');
  const hudTsx = read('src/renderer/hud/Hud.tsx');
  const embed = read('src/main/cctv/embed-engine.ts');
  const cctvPreload = read('src/preload/cctv-preload.ts');
  const ipc = read('src/main/ipc.ts');

  it('三处双击判定窗口用同一个常量口径（mpv / 单击去抖 / 冷却）', () => {
    /** 350ms 判定窗口、320ms 单击延迟、420ms 跨层冷却 —— 顺序必须自洽 */
    expect(DOUBLE_CLICK_WINDOW_MS).toBe(240);
    expect(CLICK_DELAY_MS).toBeLessThan(DOUBLE_CLICK_WINDOW_MS);
    expect(DOUBLE_CLICK_COOLDOWN_MS).toBeGreaterThan(DOUBLE_CLICK_WINDOW_MS);
    // mpv 侧用常量拼参数（不是硬编码 350，改一处即可）
    expect(mpv).toContain("'--input-doubleclick-time=' + DOUBLE_CLICK_WINDOW_MS");
  });

  it('mpv 显式开 --input-cursor=yes（鼠标事件的前提）', () => {
    /**
     * `--input-vo-keyboard=yes` 只管键盘；鼠标（MBTN_LEFT / MBTN_LEFT_DBL）
     * 要靠 `--input-cursor`。mpv 默认是 yes，但必须显式写死 ——
     * 否则将来换默认值时就静默失效，而"双击没反应"极难归因。
     */
    expect(mpv).toContain("'--input-cursor=yes'");
    expect(mpv).toContain("'--input-vo-keyboard=yes'");
  });

  it('mpv 必须同时关掉 **builtin bindings**（双击被 mpv 自己抢走的真凶）', () => {
    /**
     * 真机链路自测抓到的证据（`tools/_verify-mpv-dblclick-real.cjs`）：
     *   `MBTN_LEFT_DBL` 上有两条绑定 ——
     *   `cycle fullscreen`（builtin） + `script-message sb-dbl-click`（我们）。
     *
     * mpv 的输入绑定分两套，彼此独立：
     *   · `input-default-bindings`（input.conf 里的默认表）；
     *   · `input-builtin-bindings`（编译进 exe 的内置绑定）。
     * 只关前者时双击会先让 mpv 自己 `cycle fullscreen`（脱离我们的几何控制、
     * 另起一套全屏状态机），紧接着我们再切一次 —— 两套打架，
     * 用户看到"双击进不去 / 退不出来"。
     */
    expect(mpv).toContain("'--no-input-default-bindings'");
    expect(mpv).toContain("'--no-input-builtin-bindings'");
  });

  it('mpv 单击与双击**分开绑定**（mbTN_LEFT 不再直接暂停）', () => {
    expect(mpv).toContain('MBTN_LEFT_DBL script-message sb-dbl-click');
    expect(mpv).toContain('MBTN_LEFT script-message sb-click');
    // 绝不能再让单击直接调暂停（那会把双击的第一下变成暂停）
    expect(mpv).not.toContain('MBTN_LEFT script-message sb-toggle-pause');
  });

  it('主进程单击 **0ms 立刻翻转**、双击到达即把这一下还原', () => {
    const at = stage.indexOf('actClick(at?: number): void {');
    expect(at).toBeGreaterThan(-1);
    /** v4.0.3：actClick 前面多了菜单开着先收起并吞暂停的分支，窗口放大 */
    const body = stage.slice(at, at + 3400);
    /** v3.3.0：不再等 `CLICK_DELAY_MS` 去歧义 —— 立刻 toggle，手感 0 延迟 */
    expect(body).not.toContain('setTimeout(');
    /** v4.2.5：暂停写入串行化，避免并发 toggle 覆盖双击的恢复值 */
    expect(body).toContain('this.queuePause(');
    expect(body).toContain('this.mpv.togglePause()');
    /** Phase 3：串行链内记录 gestureFlips / gestureStartedAt，双击按真实翻转奇偶还原 */
    expect(body).toContain('this.gestureFlips += 1');
    expect(body).toContain('this.gestureStartedAt = nowClick');
    /** 中央瞬态图标同帧通知 */
    expect(body).toContain('this.onTogglePauseVisual?.()');

    const dbl = stage.indexOf('actDoubleClick(at?: number): void {');
    expect(dbl).toBeGreaterThan(-1);
    const dblBody = stage.slice(dbl, dbl + 4200);
    /**
     * 双击必须把第一击误翻的暂停**还原**。
     *
     * v4.2.5 定稿：手势起点 `clickGestureStart` 由 `actClick` 在**串行 pause 链里**
     * 用 `togglePause()` 的真实返回值反推（`!r`），不读 ~4Hz 的 paused 缓存。
     * 240ms / 700ms 窗口只作兜底；不再用 `clickHistory` 配对。
     */
    expect(dblBody).toContain('const needFlip = flips > 0 && (flips % 2) === 1');
    expect(dblBody).toContain('this.gestureFlips');
    expect(dblBody).not.toContain('this.clickHistory');
    expect(dblBody).toContain('this.mpv.togglePause()');
    expect(dblBody).toContain('this.actToggleFullscreen()');
  });

  it('双击尾随的第三次 MBTN_LEFT 被吞掉（不会在进全屏后自己暂停）', () => {
    /**
     * 真机日志实测顺序：`sb-click` → `sb-dbl-click` → `sb-click`。
     * 第三下是 mpv 双击判定结束后补发的尾随单击；只取消**当时**排队的定时器
     * 是不够的 —— 它会重新排一个，320ms 后把播放暂停。
     */
    const dbl = stage.indexOf('actDoubleClick(at?: number): void {');
    const dblBody = stage.slice(dbl, dbl + 4200);
    expect(dblBody).toContain('this.swallowClicksUntil = Math.max(Date.now(), nowDbl) + CLICK_SWALLOW_MS');

    const click = stage.indexOf('actClick(at?: number): void {');
    /** v4.2.5：比较用**事件时间戳** `nowClick`，不再用 `Date.now()`（IPC 排队会滞后） */
    const clickBody = stage.slice(click, click + 2600);
    expect(clickBody).toContain('this.swallowClicksUntil > nowClick');
    /** 吞掉时必须有日志，否则下次排障又要靠猜 */
    expect(clickBody).toContain('双击尾随的单击');
  });

  it('跨层双击冷却：两层同时上报时只执行一次（真机抵消事故的修复）', () => {
    const at = stage.indexOf('actToggleFullscreen(): void {');
    /** v4.0.3：actClick 前面多了菜单开着先收起并吞暂停的分支，窗口放大 */
    const body = stage.slice(at, at + 1700);
    expect(body).toMatch(/if \(now - this\.lastToggleAt < DOUBLE_CLICK_COOLDOWN_MS\)/);
    expect(body).toContain('this.lastToggleAt = now');
    /** 被忽略时要留痕，不然下次又只能猜 */
    expect(body).toContain('跨层去重');
  });

  it('mpv 收到的每个非 move 的 script-message 都写进 runtime.log', () => {
    /**
     * 排障刚需：双击不生效时第一个要回答的问题是
     * "mpv 到底有没有把 MBTN_LEFT_DBL 发上来"。
     */
    const at = mpv.indexOf("case 'client-message':");
    expect(at).toBeGreaterThan(-1);
    const body = mpv.slice(at, at + 1200);
    expect(body).toContain("cmd !== 'sb-mouse-move'");
    expect(body).toContain("this.log('[mpv] script-message: '");
  });

  it('HUD 全屏命中层有非零 alpha（Windows DWM 判 alpha=0 为不可命中）', () => {
    /**
     * 这是"双击退不出全屏"的一半根因：
     * `transparent: true` 窗口里 alpha===0 的像素会被 DWM 直接穿透，
     * 写在 HUD 里的 dblclick 监听在纯透明画面区**永远不会触发**。
     */
    expect(HUD_HIT_LAYER_ALPHA).toBeGreaterThan(0);
    expect(HUD_HIT_LAYER_BG).toBe('rgba(0, 0, 0, 0.005)');
    /** 渲染层必须真的用这个常量，不能又写回 transparent */
    expect(hudTsx).toContain('HUD_HIT_LAYER_BG');
    const code = codeOnly(hudTsx);
    expect(code).not.toMatch(/position: 'absolute', inset: 0, background: 'transparent'/);
    // 两处全屏根容器都要用非零 alpha 命中底色（直播态 HudLiveView + 点播态 Hud）
    expect(code.match(/background: (?:HIT_BG|HUD_HIT_LAYER_BG)/g)?.length).toBe(2);
  });

  it('HUD 注入的双击监听排除控制条与控件（不抢按钮上的双击）', () => {
    const at = hud.indexOf('__sbxDblBound');
    expect(at).toBeGreaterThan(-1);
    const body = hud.slice(at, at + 1400);
    expect(body).toContain('.hud-top');
    expect(body).toContain('.hud-bottom');
    expect(body).toContain('.hud-menu');
    expect(body).toContain('sbxToggleFullscreen');
  });

  it('央视用独立 preload 走 ipcRenderer.send（不靠 console 哨兵）', () => {
    /**
     * console 哨兵的三条死路：官网重写 console、页面吞 dblclick、
     * 播放器对 mousedown 调 preventDefault 时 Chromium 根本不合成 dblclick。
     */
    expect(cctvPreload).toContain("ipcRenderer.send('cctv:dblclick')");
    // 三通道兜底：dblclick / pointerdown / mouseup 各一个
    expect(cctvPreload).toContain("addEventListener('dblclick'");
    expect(cctvPreload).toContain("addEventListener('pointerdown'");
    expect(cctvPreload).toContain("addEventListener('mouseup'");
    // 三段都用捕获阶段（页面 stopPropagation 拿不走）
    expect(cctvPreload.match(/\}, true\);/g)?.length).toBe(3);
    // 播放器控件上的双击不抢
    expect(cctvPreload).toContain("[role=\"button\"]");
    // 零本地 import（sandbox preload 只能 require electron）
    const imports = cctvPreload.split('\n').filter((l) => /^import\s/.test(l));
    expect(imports).toEqual(["import { ipcRenderer } from 'electron';"]);
  });

  it('央视 preload 被真正挂到 WebContentsView 上', () => {
    expect(embed).toContain('preload: this.preloadPath');
    expect(embed).toMatch(/preloadPath\s*=\s*opts\.preloadPath\s*\?\?/);
    expect(embed).toContain("join(__dirname, '..', '..', 'preload', 'cctv-preload.js')");
  });

  it('cctv:dblclick 的监听只注册一次，且校验发送方', () => {
    /**
     * 引擎会随切页反复 dispose/start —— 监听若注册在引擎里，
     * 切 N 次台就会累积 N 个监听，一次双击触发 N 次全屏切换。
     */
    expect(ipc).toContain("ipcMain.on('cctv:dblclick'");
    const at = ipc.indexOf("ipcMain.on('cctv:dblclick'");
    const body = ipc.slice(at, at + 700);
    expect(body).toContain('evt.sender !== wc');
    expect(body).toContain('stage.actToggleFullscreen()');
    // 引擎文件里绝不能再注册 ipcMain.on（同一通道）
    expect(embed).not.toContain("ipcMain.on('cctv:dblclick'");
    // 但 console 哨兵作为最后兜底保留
    expect(embed).toContain("'__SBX_DBLCLICK__'");
  });
});

/* ============================================================
   ② 直播首台卡帧
   ============================================================ */

describe('② 进直播页自动播 CCTV-1 卡首帧', () => {
  const main = read('src/main/main.ts');
  const ipc = read('src/main/ipc.ts');
  const isolator = read('src/main/cctv/page-isolator.ts');

  it('autoplay-policy 在 whenReady **之前**设定（进程级开关，晚一行就无效）', () => {
    /** 只在**代码行**里比对：文件头注释里也提到了 `app.whenReady()` */
    const code = codeOnly(main);
    const sw = code.indexOf("app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')");
    const ready = code.indexOf('app.whenReady().then(');
    expect(sw).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(-1);
    expect(sw).toBeLessThan(ready);
  });

  it('直播命令串行化：play / step / stop 不再交错', () => {
    /**
     * 真机：自动起播创建视图后 3 秒被 live:stop 杀掉，日志里是
     * 「已停止（CCTV-1）」→ 再「起播请求：cctv:cctv1」重建视图。
     * 两边各跑各的多步异步链，谁先到谁赢。
     */
    expect(ipc).toContain('private liveSerial<T>');
    const at = ipc.indexOf('private liveSerial<T>');
    const body = ipc.slice(at, at + 600);
    expect(body).toContain('this.liveChain.then(fn, fn)');
    /** 链本身不许 reject，否则后续命令全被跳过 */
    expect(body).toContain('this.liveChain = run.catch(() => undefined)');

    // 三个入口都进队列
    expect(ipc).toMatch(/liveSerial\(async \(\) => \{[\s\S]{0,400}live!\.playChannel/);
    expect(ipc).toMatch(/liveSerial\(async \(\) => \{[\s\S]{0,300}live!\.stepChannel/);
    expect(ipc).toMatch(/liveSerial\(async \(\) => \{[\s\S]{0,400}live!\.stop\(\)/);
  });

  it('live:stop 的同步止血动作在队列外（立刻让位，不等 play 跑完）', () => {
    const at = ipc.indexOf('async stopLive(');
    const body = ipc.slice(at, at + 1100);
    const hideIdx = body.indexOf('hideView');
    const serialIdx = body.indexOf('liveSerial(');
    expect(hideIdx).toBeGreaterThan(-1);
    expect(serialIdx).toBeGreaterThan(hideIdx);
    expect(body).toContain("hideHudForIdle('live:stop')");
  });

  it('隔离脚本主动 kick play，被拒时临时静音重试', () => {
    const at = isolator.indexOf('function kickPlay');
    expect(at).toBeGreaterThan(-1);
    const body = isolator.slice(at, at + 1200);
    expect(body).toContain('if (userPaused || !v.paused) return');
    expect(body).toContain('v.play()');
    /** 非静音被拒 → 临时静音再试 → 成功后恢复 */
    expect(body).toContain('v.muted = true');
    expect(body).toContain('v.muted = wasMuted');
  });

  it('首帧冻结自愈：readyState 够但 currentTime 2.5s 不动 → 再踢', () => {
    const at = isolator.indexOf('function startHealWatch');
    expect(at).toBeGreaterThan(-1);
    const body = isolator.slice(at, at + 1800);
    expect(body).toContain('lastProgressAt');
    expect(body).toMatch(/now - lastProgressAt >= 2500/);
    expect(body).toContain('kickTries < 4');       // 有上限，不无限重试
    expect(body).toContain('kickPlay(v, \'frozen\')');
    /** 兜底：点播放器自己的播放按钮 */
    expect(body).toContain('vjs-big-play-button');
  });

  it('用户主动暂停后绝不自动踢回来（区分"暂停"与"卡住"，且限时窗口防全屏双击误锁）', () => {
    expect(isolator).toContain('var userPaused = false');
    expect(isolator).toContain('var lastGestureAt = 0');
    const at = isolator.indexOf('function kickPlay');
    const body = isolator.slice(at, at + 400);
    expect(body).toContain('if (userPaused');
  });

  it('isolate() 找到 video 后立刻挂上 kick 与自愈（幂等）', () => {
    const at = isolator.indexOf('kickPlay(video, ');
    expect(at).toBeGreaterThan(-1);
    const after = isolator.slice(at, at + 200);
    expect(after).toContain('startHealWatch(doc)');
  });

  it('video 样式含 object-fit + object-position（画面不贴顶偏位）', () => {
    expect(isolator).toContain("['object-fit', 'contain']");
    expect(isolator).toContain("['object-position', 'center center']");
  });
});

/* ============================================================
   ③ 网盘响应感
   ============================================================ */

describe('③ 夸克网盘"点什么都顿一下"', () => {
  const service = read('src/main/quark/service.ts');
  const api = read('src/main/quark/api.ts');
  const page = read('src/renderer/app/QuarkPage.tsx');
  const app = read('src/renderer/app/App.tsx');
  const player = read('src/renderer/app/PlayerStage.tsx');

  it('2s 写节流只包写操作，绝不卡只读浏览与取流', () => {
    /**
     * 真机账单里"点文件夹也要顿"如果来自写冷却，那就是误伤。
     * 逐个核对 `writeGap()` 的调用点：只有 saveShare / mkdir / deleteFiles 三处。
     */
    const calls: number[] = [];
    let i = 0;
    while ((i = api.indexOf('this.writeGap()', i + 1)) > 0) calls.push(i);
    expect(calls.length).toBe(4);
    for (const at of calls) {
      const before = api.slice(Math.max(0, at - 600), at);
      expect(before).toMatch(/saveShare|mkdir|deleteFiles|createShare/);
    }
    /** listDir / getDownloadUrl / getPlayUrl 里绝不能出现 writeGap */
    for (const fn of ['async listDir(', 'async getDownloadUrl(', 'async getPlayUrl(']) {
      const at = api.indexOf(fn);
      expect(at).toBeGreaterThan(-1);
      const body = api.slice(at, at + 2000);
      expect(body).not.toContain('writeGap');
    }
  });

  it('目录列表有 30 秒内存热缓存（返回上级瞬间完成）', () => {
    expect(QUARK_DIR_CACHE_MS).toBe(30_000);
    expect(service).toContain('private dirCache = new Map');
    const at = service.indexOf('async list(');
    expect(at).toBeGreaterThan(-1);
    const body = service.slice(at, at + 1400);
    expect(body).toContain('QUARK_DIR_CACHE_MS');
    expect(body).toContain('opts.force');
    expect(body).toContain('this.dirCache.set(');
  });

  it('「刷新」按钮绕过缓存（force:true 一路贯通到 api 调用）', () => {
    expect(service).toContain('invalidateDirCache');
    expect(page).toContain('forceRefreshRef');
    expect(page).toMatch(/invoke\('quark:list', startFid, \{ force \}\)/);
    expect(read('src/main/ipc.ts')).toMatch(/handle\('quark:list', async \(fid: string, opts\?: \{ force\?: boolean \}\)/);
    expect(read('src/shared/ipc-contract.ts')).toMatch(/'quark:list': \{ args: \[string, \(\{ force\?: boolean \} \| undefined\)\?\]/);
  });

  it('命中 23018 后记住，本会话后续直接走 v2/play（省掉必败白等）', () => {
    expect(service).toContain('private downloadSizeLimitHit = false');
    const at = service.indexOf('private async resolveStreamFor');
    const body = service.slice(at, at + 6000);
    /** 记忆命中 → 先直接要 play 流 */
    expect(body).toMatch(/if \(this\.downloadSizeLimitHit\) \{[\s\S]{0,300}getPlayUrl/);
    /** v4.6.9：不再按已知体积预判跳过，没撞过之前一律先试 file/download */
    expect(body).not.toMatch(/knownSizeBytes\(fid\)/);
    expect(body).not.toContain('QUARK_DOWNLOAD_LIMIT_HINT_BYTES');
    expect(body).toMatch(/const dl = await this\.api\.getDownloadUrl\(fid\)/);
    /** 撞墙时记住（只认 23018 / size limit 这类） */
    expect(body).toMatch(/23018\|file size limit/);
    /** 频控与登录问题不参与记忆（不能靠换接口绕过） */
    expect(body).toMatch(/RATE_LIMIT' \|\| dl\.error\.code === 'AUTH'/);
  });

  it('点击视频 0ms 切舞台：onOpening 在 await 之前同步调用', () => {
    const at = page.indexOf('async function playEntry');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 1200);
    const openIdx = body.indexOf('props.onOpening?.(e.name)');
    const awaitIdx = body.indexOf('await invokeWithTimeout(');
    expect(openIdx).toBeGreaterThan(-1);
    expect(awaitIdx).toBeGreaterThan(openIdx);
    /** 加载文案要说清在干什么 */
    expect(body).toContain('正在解析夸克原画流');
  });

  it('失败必须退回列表（不能把用户留在永远转圈的加载层）', () => {
    const at = page.indexOf('async function playEntry');
    const body = page.slice(at, at + 2200);
    // 失败分支与 catch 分支都要调 onOpenFailed
    expect(body.match(/props\.onOpenFailed\?\.\(\)/g)?.length).toBe(2);
    expect(body).toContain('props.onOpenSettled?.()');
  });

  it('App 侧：enterStagePending 同步置 playing+parsing，失败可回退', () => {
    expect(app).toContain('parsing: false,');
    const at = app.indexOf('const enterStagePending');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 300);
    expect(body).toContain('playbackActions.enterPending(');
    const storeAt = app.indexOf('enterPending(title: string');
    expect(storeAt).toBeGreaterThan(-1);
    const storeBody = app.slice(storeAt, storeAt + 500);
    expect(storeBody).toContain('playing: true,');
    expect(storeBody).toContain('parsing: true,');
    expect(app).toContain('const leaveStagePending');
    expect(app).toContain('const settleStagePending');
    // 三个回调真的接到了 QuarkPage 上
    expect(app).toContain('onOpening={enterStagePending}');
    expect(app).toContain('onOpenFailed={leaveStagePending}');
    expect(app).toContain('onOpenSettled={settleStagePending}');
    // 并透传给 PlayerStage
    expect(app).toContain('parsing={parsing}');
  });

  it('PlayerStage 在解析中显示「正在解析夸克原画流…」而不是"等待首帧"', () => {
    expect(player).toContain('readonly parsing?: boolean');
    const at = player.indexOf('props.parsing ?');
    expect(at).toBeGreaterThan(-1);
    expect(player.slice(at, at + 260)).toContain('正在加载夸克官方播放流');
  });

  it('进目录也有即时反馈（清旧列表 + 列目录提示）', () => {
    const at = page.indexOf('async function openDir');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 1000);
    expect(body).toContain('setListing(null)');
    expect(body).toContain('正在列目录');
    /** 目录已经拿到就清掉 busy */
    expect(body).toContain("setBusy('')");
  });
});

/* ============================================================
   ④ 常量口径一致
   ============================================================ */

describe('④ 常量口径（跨进程单点定义）', () => {
  it('HUD 命中层 CSS 与 alpha 常量同值（渲染层不能 import 主进程数值）', () => {
    const alpha = Number(HUD_HIT_LAYER_BG.match(/([\d.]+)\)$/)?.[1] ?? NaN);
    expect(alpha).toBe(HUD_HIT_LAYER_ALPHA);
  });

  it('三处双击窗口共享一个常量（mpv 参数 / 单击延迟 / 跨层冷却）', () => {
    expect(DOUBLE_CLICK_WINDOW_MS).toBe(240);
    /** v3.3.0：单击不再延迟（0ms 立刻翻转，双击靠 `pendingClickPaused` 还原） */
    expect(CLICK_DELAY_MS).toBe(0);
    expect(DOUBLE_CLICK_COOLDOWN_MS).toBe(420);
  });

  it('目录缓存 30 秒（用户要求的口径）', () => {
    expect(QUARK_DIR_CACHE_MS).toBe(30_000);
  });
});
