/**
 * v4.1.0 回归单测（纯离线，0 外网）。
 *
 * 覆盖本轮 5 类改动：
 *   ① 退出播放 0ms：UI 先切、停播/清缓存全后台、带序号防误杀
 *   ② mpv 热保活：`mpv:stop` 不退进程；回收器**绝不动 stage.setEngine**
 *   ③ 直播「最新点击抢占」：liveReqSeq + abortPendingLoad + commit 即返回
 *   ④ 返回上一层 / 回到首页 双按钮 + 快照存 detail / drawerPan / panOpened
 *   ⑤ 丢帧口径统一（OSD 与面板同源增量）+ 状态卡白话 + 底栏不折行
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { describeFps, vfFor } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
/** 去掉 UTF-8 BOM（渲染层文件带 BOM，`toContain` 首行会因此失配） */
const read = (p: string): string => readSourceCluster(p).replace(/^\uFEFF/, '');

/** 去掉注释，避免"文档里写了关键词"被误判成实现 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

describe('v4.1.0 ①：退出播放 0ms 丝滑', () => {
  const app = codeOnly(read('src/renderer/app/App.tsx'));

  it('exitPlaybackToOrigin：clearPlaybackUi() 之前不能有任何 await', () => {
    const at = app.indexOf('const exitPlaybackToOrigin = useCallback(');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1800);
    const setIdx = body.indexOf('playbackActions.clearPlaybackUi()');
    expect(setIdx).toBeGreaterThan(-1);
    /** 关键：界面切走那一行之前一个 await 都不许有 */
    expect(body.slice(0, setIdx)).not.toContain('await ');
  });

  it('停播 / 清缓存 / 退全屏全在后台 void 里跑，且带统一会话序号', () => {
    const at = app.indexOf('const exitPlaybackToOrigin = useCallback(');
    const body = app.slice(at, at + 1800);
    expect(body).toContain('const seq = playbackActions.bumpPlaySession();');
    expect(body).toContain('void (async () => {');
    expect(body).toContain("await b.invoke('mpv:stop')");
    expect(body).toContain('if (seq !== playbackActions.currentPlaySession()) return;');
    expect(body).toContain("await b.invoke('quark:cleanLocal')");
    expect(body).toContain("await b.invoke('stage:setFullscreen', false)");
    expect(app).toContain('let playSessionSeq = 0;');
  });

  it('goHomeFromPlayback 清掉快照再回大厅', () => {
    const at = app.indexOf('const goHomeFromPlayback = useCallback(');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1200);
    expect(body).toContain('clearDiscoverSnap()');
    expect(body).toContain("uiActions.setNav('discover')");
    /** 它同样走 0ms：clearPlaybackUi() 在最前面 */
    expect(body.indexOf('playbackActions.clearPlaybackUi()')).toBeLessThan(body.indexOf('void (async () => {'));
  });

  it('PlayerStage 拿到 onGoHome', () => {
    expect(app).toContain('onGoHome={goHomeFromPlayback}');
  });
});

describe('v4.1.0 ②：mpv 热保活', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('回收器只退进程，绝不碰 stage.setEngine（真机黑屏回归根因）', () => {
    const at = ipc.indexOf('reapMpvNow(why: string, sync = false): void {');
    expect(at).toBeGreaterThan(-1);
    /** 取到下一个方法声明为止，避免越界读到别处 */
    const body = ipc.slice(at, ipc.indexOf('armMpvIdleRecycle()', at));
    /** 这是 v4.1.0 真机回归的**唯一防线** */
    expect(body).not.toContain('setEngine(null)');
    expect(body).toContain('await this.mpv.dispose();');
  });

  it('切央视互斥走同步 disposeSync（不等 600ms，不抢 proc）', () => {
    expect(ipc).toContain("reapMpvNow('切央视内嵌互斥', true)");
    const at = ipc.indexOf('reapMpvNow(why: string, sync = false)');
    const body = ipc.slice(at, ipc.indexOf('armMpvIdleRecycle()', at));
    expect(body).toContain('this.mpv.disposeSync()');
  });

  it('空闲回收默认 2 分钟（v4.2.2 可由 env 压缩）+ 起播取消回收 + 播放中硬守卫', () => {
    /**
     * v4.2.2：默认值改成"可被 `STARBASE_MPV_IDLE_MS` 覆盖"的形式
     * （静默验收要在几秒内复现"停止后又起播"的竞态），默认仍是 2 分钟。
     */
    expect(ipc).toContain("process.env['STARBASE_MPV_IDLE_MS']");
    expect(ipc).toContain('2 * 60 * 1000');
    expect(ipc).toContain('armMpvIdleRecycle');
    expect(ipc).toContain('cancelMpvIdleRecycle();');
    const loadAt = ipc.indexOf('async loadMpv(');
    expect(loadAt).toBeGreaterThan(-1);
    expect(ipc.slice(loadAt, loadAt + 900)).toContain('cancelMpvIdleRecycle()');
    /** v4.2.2：回收回调必须有"播放中绝不回收"硬守卫 */
    const armAt = ipc.indexOf('armMpvIdleRecycle(): void {');
    expect(armAt).toBeGreaterThan(-1);
    expect(ipc.slice(armAt, armAt + 1800)).toMatch(/if \(playing \|\| mpvActive\)/);
  });

  it('mpv:stop 不再 dispose 进程（只 hide + stop + 释放滤镜）', () => {
    const at = ipc.indexOf('async stopMpv(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 2200);
    expect(body).toContain('stage.hideMpvWindowNow(');
    /** v4.1.0：stop / releaseFilters 在异步块中执行，不阻塞 IPC 返回 */
    expect(body).toContain('this.mpv.stop()');
    expect(body).toContain('this.mpv.releaseFilters()');
    expect(body).not.toContain('mpv.dispose()');
    /**
     * ⚠ **停播路径绝不能 `setEngine(null)`**：它的实现是
     * `active.stop() + active.dispose()`，而 active 就是 mpv 时等于杀进程。
     * 验收实测过这个回归（`mpv:stop` 后 0 个 mpv.exe）。
     */
    expect(body).not.toContain('stage.setEngine(null)');
    expect(body).toContain('stage.detachActiveEngine()');
    /** 收尾必须按序号判断再挂回收定时器 */
    expect(body).toContain('if (mySeq === this.mpvStopSeq) this.armMpvIdleRecycle();');
  });

  it('detachActiveEngine 只清引用、不碰进程', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    const at = stage.indexOf('detachActiveEngine(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 200);
    expect(body).toContain('this.active = null;');
    expect(body).not.toContain('dispose');
    expect(body).not.toContain('stop()');
  });

  it('退出路径同步强杀热待命进程（否则关软件留孤儿）', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    const at = stage.indexOf('disposeForExitSync(reason: string): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 2000);
    /** 热保活下 active 已被 setEngine(null) 清空，必须显式杀 this.mpv */
    expect(body).toContain('this.mpv.disposeSync?.()');
    expect(body).toContain('this.active?.disposeSync?.()');
  });

  it('mpv 引擎新增 releaseFilters()（公共方法，清 vf 释放显存）', () => {
    const mpv = codeOnly(read('src/main/stage/mpv-engine.ts'));
    expect(mpv).toContain('async releaseFilters(): Promise<void> {');
    const at = mpv.indexOf('async releaseFilters(): Promise<void> {');
    expect(mpv.slice(at, at + 260)).toContain("this.setProp('vf', '')");
  });

  it('probe/unref：回收定时器不拖住进程', () => {
    expect(ipc).toContain('mpvIdleTimer.unref?.();');
  });
});

describe('v4.1.0 ③：直播最新点击抢占', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));
  const live = codeOnly(read('src/main/cctv/live-service.ts'));
  const embed = codeOnly(read('src/main/cctv/embed-engine.ts'));

  it('liveReqSeq 递增 + 两次序号比对（进队列前 / 结果落地后）', () => {
    expect(ipc).toContain('const myReq = ++this.liveReqSeq;');
    const at = ipc.indexOf('async playLiveChannel(');
    const body = ipc.slice(at, at + 2400);
    expect(body).toContain('if (myReq !== this.liveReqSeq) {');
    /** 必须有两处：排队前跳过 + 结果丢弃 */
    expect((body.match(/myReq !== this\.liveReqSeq/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('抢占时调 abortPendingLoad（webContents.stop 掐断旧导航）', () => {
    const at = ipc.indexOf('async playLiveChannel(');
    expect(ipc.slice(at, at + 1200)).toContain('this.live.abortPendingLoad()');
    expect(live).toContain('abortPendingLoad(): void {');
    expect(live).toContain('this.opts.embed.abortPendingLoad()');
    const ea = embed.indexOf('abortPendingLoad(): void {');
    expect(ea).toBeGreaterThan(-1);
    expect(embed.slice(ea, ea + 400)).toContain('v.webContents.stop()');
  });

  it('EmbedEngine.load 收到 did-navigate / dom-ready 即返回（最多 1.5s）', () => {
    const at = embed.indexOf('async load(');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 6000);
    expect(body).toContain("wc2.once('did-navigate', finish)");
    expect(body).toContain("wc2.once('dom-ready', finish)");
    expect(body).toContain('setTimeout(finish, 1500)');
    /** 不能退回到"死等整个 loadURL"（几十个广告 iframe 会拖十几秒） */
    expect(body).toContain('await Promise.race([committed, navPromise]);');
  });

  it('LiveService.channelKindOf 供互斥判断', () => {
    expect(live).toContain('channelKindOf(id: string): LiveSourceKind | null {');
    expect(live).toContain('this.ensureStarted();');
  });
});

describe('v4.1.0 ④：返回上一层 / 回到首页 分离', () => {
  const page = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));
  const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));

  it('快照存 detail / drawerPan / panOpened', () => {
    const at = page.indexOf('export interface DiscoverPageSnapshot');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 900);
    expect(body).toContain('readonly detail?:');
    expect(body).toContain('readonly drawerPan?:');
    expect(body).toContain('readonly panOpened?:');
  });

  it('三份状态从快照恢复 + 上报时带上', () => {
    expect(page).toContain('useState<DiscoverSubjectDetail | null>(props.snapshot?.detail ?? null)');
    expect(page).toContain('useState<PanSearchResult | null>(props.snapshot?.drawerPan ?? null)');
    expect(page).toContain('useState<boolean>(props.snapshot?.panOpened ?? false)');
    /** 上报载荷里三个字段都要在 */
    const at = page.indexOf('props.onSnapshot?.({');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 400);
    expect(body).toContain('detail,');
    expect(body).toContain('drawerPan,');
    expect(body).toContain('panOpened,');
  });

  it('DetailDrawer 接受受控 opened / onOpenChange', () => {
    expect(page).toContain('readonly opened?: boolean;');
    expect(page).toContain('readonly onOpenChange?: (v: boolean) => void;');
    expect(page).toContain('const panOpened = props.pan.opened ?? false;');
    /** 未受控时降级成空函数（注释措辞会变，只断言结构） */
    expect(page).toContain('const setPanOpened = props.pan.onOpenChange ?? ((): void => {');
  });

  it('PlayerStage 两个独立按钮 + onGoHome 属性', () => {
    expect(stage).toContain('readonly onGoHome?: () => void;');
    expect(stage).toContain('data-role="stage-back-prev"');
    expect(stage).toContain('data-role="stage-back-home"');
    expect(stage).toContain('返回上一层');
    expect(stage).toContain('回到首页');
    /** 两个按钮各自绑不同的回调 */
    expect(stage).toContain('props.onBack?.()');
    expect(stage).toContain('props.onGoHome?.()');
    /** 不再用单按钮 backLabel 那套 */
    expect(stage).not.toContain('backLabel');
  });
});

describe('v4.1.0 ⑤：丢帧口径 / 补帧管线 / 文案', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));
  const fx = codeOnly(read('src/shared/fx-settings.ts'));

  it('describeFps 优先读 droppedFrames（增量），回落 frame-drop-count', () => {
    const at = fx.indexOf('export function describeFps(');
    expect(at).toBeGreaterThan(-1);
    const body = fx.slice(at, at + 1400);
    expect(body).toContain("props['droppedFrames']");
    expect(body).toContain("props['frame-drop-count']");
  });

  it('readFpsInfo 把增量以 droppedFrames 塞进 props（OSD 与面板同源）', () => {
    const at = ipc.indexOf('private async readFpsInfo(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 4200);
    expect(body).toContain('const fxDropped = this.fxDropBase === null ? droppedTotal : Math.max(0, droppedTotal - this.fxDropBase);');
    expect(body).toContain('droppedFrames: effectiveDropped');
    /** props 里必须真的带上，否则 describeFps 还是会读进程累计值 */
    expect(body).toContain('pause: paused, droppedFrames: effectiveDropped');
  });

  it('OSD 与面板走同一个 readFpsInfoCached（不可能两处数字不一致）', () => {
    const osdAt = ipc.indexOf('private startFpsOsd(');
    expect(osdAt).toBeGreaterThan(-1);
    expect(ipc.slice(osdAt, osdAt + 1400)).toContain('readFpsInfoCached()');
    expect(ipc).toContain("handle('fx:fps', () => fxCtrl.fps());");
    expect(ipc).toContain('return this.readFpsInfoCached();');
  });

  it('MVTools 管线 8/4（与 RIFE 同口径）', () => {
    const vf = vfFor('cpu-mci', 48, 1920, 1080, { hasVs: true });
    expect(vf).toContain('buffered-frames=8:concurrent-frames=4');
    expect(vf).not.toContain('buffered-frames=4:concurrent-frames=2');
    const rife = vfFor('rife', 60, 1920, 1080, { hasVs: true, hasRife: true });
    expect(rife).toContain('buffered-frames=8:concurrent-frames=4');
  });

  it('vpy：FlowFPS 为默认，BlockFPS 保留开关（A/B 实测它不出补帧）', () => {
    const vpy = read('assets/vs/starbase_mvtools.vpy');
    expect(vpy).toContain("(os.environ.get('STARBASE_MVT_ALGO') or 'flow')");
    expect(vpy).toContain("if _algo == 'block':");
    expect(vpy).toContain('core.mv.BlockFPS(');
    expect(vpy).toContain('core.mv.FlowFPS(');
    /** A/B 实测结论要写进脚本，避免以后有人"优化"成默认 BlockFPS */
    expect(vpy).toContain('BlockFPS → 24.00 fps');
  });

  it('describeFps compact：丢帧读数来自增量（OSD 文案回归）', () => {
    const props = {
      'container-fps': 24,
      'estimated-vf-fps': 60,
      'real-fps': 60,
      /** 进程累计值故意给个大数：只要 droppedFrames 在，就必须用它 */
      'frame-drop-count': 149,
      droppedFrames: 2,
    };
    const compact = describeFps(props, 'CPU 光流补帧', false, 'compact', 'cpu-mci');
    expect(compact).toContain('丢2');
    expect(compact).not.toContain('丢149');
    const full = describeFps(props, 'CPU 光流补帧', false, 'full', 'cpu-mci');
    expect(full).toContain('丢帧 2');
    expect(full).not.toContain('丢帧 149');
  });

  it('状态卡第 2 行白话：「当前计算：显卡 AI（…）」/「CPU 多线程」', () => {
    const panel = codeOnly(read('src/renderer/app/EnhancePanel.tsx'));
    expect(panel).toContain('当前计算：显卡 AI');
    expect(panel).toContain('当前计算：CPU 多线程');
    expect(panel).toContain('独显');
    /** 旧的「引擎：… · 硬件：…」术语串不再作为状态行拼装 */
    expect(panel).not.toContain('`引擎：${engineText} · 硬件：${hwText}`');
  });

  it('左上角帧率副文案去掉 Markdown 反引号', () => {
    const panel = read('src/renderer/app/EnhancePanel.tsx');
    expect(panel).toContain('角标显示：24 → 60 fps (+36)');
    expect(panel).not.toContain('小角标：`24 → 60 fps (+36)`');
  });
});

describe('v4.1.0 ⑥：直播底栏不折行 + 登录胶囊去重', () => {
  const page = read('src/renderer/app/LivePage.tsx');
  const code = codeOnly(page);

  it('底栏每个按钮都是 whitespace-nowrap + shrink-0', () => {
    const at = code.indexOf('data-role="live-control-bar"');
    expect(at).toBeGreaterThan(-1);
    const bar = code.slice(at, at + 7000);
    /** 登录胶囊两态：`flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full` */
    expect((bar.match(/whitespace-nowrap rounded-full/g) || []).length).toBe(2);
    expect((bar.match(/h-8 shrink-0 items-center/g) || []).length).toBeGreaterThanOrEqual(2);
    /** 画质键：`btn btn-ghost flex h-8 shrink-0 items-center gap-1 whitespace-nowrap px-2` */
    expect(bar).toContain('shrink-0 items-center gap-1 whitespace-nowrap');
    /** 静音 / 折叠 / 全屏三个图标键 */
    expect((bar.match(/btn btn-ghost h-8 w-8 shrink-0 px-0/g) || []).length).toBeGreaterThanOrEqual(3);
    /** 上一个 / 下一个频道键也在底栏，同样不许折行 */
    expect((code.match(/btn btn-ghost h-8 w-8 shrink-0 px-0/g) || []).length).toBe(5);
  });

  it('登录胶囊只在频道栏折叠时出现（避免与大横幅重复）', () => {
    expect(code).toContain("active?.kind === 'cctv' && !railOpen");
    /** 展开时的大横幅仍在（它是折叠态下胶囊被隐藏的理由） */
    expect(code).toContain('登录央视可解锁');
  });

  it('折叠态胶囊文案是精简单行「登录 1080P」', () => {
    expect(code).toContain('登录 1080P');
    expect(code).not.toContain('登录解锁 1080P');
  });

  it('状态卡：白话结论 + 立即登录 / 切换下一台 两个按钮', () => {
    const at = code.indexOf('data-role="live-restricted"');
    expect(at).toBeGreaterThan(-1);
    const card = code.slice(at, at + 3000);
    expect(card).toContain('当前频道需要登录央视账号，或这个时段暂不可播');
    expect(card).toContain('data-role="live-restricted-login"');
    expect(card).toContain('data-role="live-restricted-next"');
    expect(card).toContain('立即登录');
    expect(card).toContain('切换下一台');
  });
});

describe('v4.1.0 ⑦：央视黑屏根治（祖先链 / 踢活 / 10s 状态卡）', () => {
  const embed = codeOnly(read('src/main/cctv/embed-engine.ts'));

  it('祖先链放行到 documentElement（上限 64 层）', () => {
    const at = embed.indexOf('private async liftBlackout(');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 3000);
    /** 注入的 JS 是拼接串，实际写法 `while(p&&n<64)` */
    expect(body).toContain('while(p&&n<64)');
    /** 三层属性都必须 !important，否则官网内联样式会压回来 */
    expect(body).toContain('"visibility","visible","important"');
    expect(body).toContain('"opacity","1","important"');
    expect(body).toContain('"display","block","important"');
    /** 旧版硬限 6 层必须已经不在了 */
    expect(body).not.toContain('n<6)');
  });

  it('videoWidth>0 但 currentTime 不推进 → 自动踢活 play()', () => {
    const at = embed.indexOf('private startStatsWatch(');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 6000);
    expect(body).toContain('this.lastCurTime');
    expect(body).toContain('stuck');
    /** Phase 5：统一收口到隔离脚本 window.__SBX__.playActive()（内部调 v.play()） */
    expect(body).toContain("this.callIsolator<boolean>('playActive')");
    expect(read('src/main/cctv/page-isolator.ts')).toContain('function playActive(');
    expect(body).toContain('踢活');
  });

  it('10 秒仍无帧 → 上报 restricted（前端弹白话状态卡）', () => {
    const at = embed.indexOf('private startStatsWatch(');
    const body = embed.slice(at, at + 6000);
    expect(body).toContain('ms > 10000');
    expect(body).toContain('this.noFrameReported');
    expect(body).toContain('当前频道需要登录央视账号，或这个时段暂不可播');
  });
});
