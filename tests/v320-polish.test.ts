import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**v3.2.0 性能/手感/颜值精修**的静态接线断言。
 *
 * 这一组全是"少接一根线就静默失效"的错，真机才有表现：
 *  · 单集播放右侧 420px 黑边（`railOpen` 从不上报）
 *  · 进度条 3px 热区点不中
 *  · 点按钮要等一个 IPC 来回图标才变
 *  · 4K 走 `auto-safe` 退化成软解
 *  · CCTV 的 Flash 伪装在隔离世界里自嗨
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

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
   ① 单集播放：railOpen 必须显式同步
   ============================================================ */

describe('单集播放：右侧栏占位状态必须同步给主进程', () => {
  const app = codeOnly(read('src/renderer/app/App.tsx'));
  const stage = read('src/main/stage/stage-coordinator.ts');

  it('App 算出 railOccupies 且口径与 PlayerStage.showRail 一致', () => {
    /**
     * 真机事故：单集电影右侧空出 420px 黑边。
     * `StageCoordinator.railOpen` 默认 true，而只有 LivePage 上报，
     * PlayerStage 从不上报 → clampForMpv 一直扣掉 280 DIP。
     *
     * v3.7.1：右侧栏从"开关"改成互斥态 `rightPanel`（none/episodes/enhance），
     * `enhance` 抽屉同样占位 —— 它就是要在右侧切开 340px 让 mpv 收窄。
     */
    const at = app.indexOf('const railOccupies');
    expect(at).toBeGreaterThan(-1);
    const line = app.slice(at, at + 260);
    expect(line).toContain('episodes.length > 1');
    expect(line).toContain("rightPanel === 'enhance'");
  });

  it('起播 effect 里先 setRailOpen 再量矩形（顺序不能反）', () => {
    const at = app.indexOf("void bridge().invoke('stage:setRailOpen', railOccupies)");
    expect(at).toBeGreaterThan(-1);
    const rectAt = app.indexOf('void reportVideoRect()', at);
    expect(rectAt).toBeGreaterThan(at);
  });

  it('主进程 setRailOpen 会重排 mpv（不只是 embed）', () => {
    const at = stage.indexOf('setRailOpen(open: boolean)');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 700);
    expect(body).toContain("this.active?.kind === 'embed'");
    expect(body).toContain("this.active?.kind === 'mpv'");
    expect(body).toContain('relayoutActive');
  });
});

/* ============================================================
   ② 进度条热区
   ============================================================ */

describe('进度条：20px 热区 + PointerCapture', () => {
  const bar = read('src/renderer/app/ProgressBar.tsx');

  it('窗口态热区是 h-5（20px），不是 h-[3px]', () => {
    expect(bar).toContain('data-role="progress-hit"');
    expect(bar).toMatch(/className="group relative flex h-5 w-full/);
    expect(bar).not.toContain('h-[3px]');
  });

  it('用 setPointerCapture 实时拖动（移出元素也不断）', () => {
    expect(bar).toContain('setPointerCapture');
    expect(bar).toContain('releasePointerCapture');
    expect(bar).toContain('onPointerDown');
    expect(bar).toContain('onPointerMove');
  });

  it('拖动中只更新本地、松手才 onSeek；且有 400ms 防回弹', () => {
    /**
     * v3.6.0：防回弹状态从 `dragRatio` 拆成 `holdRatio`（松手后单独锁定
     * 400ms），语义不变 —— 松手后不能立刻回落到服务端旧进度。
     */
    expect(bar).toMatch(/holdTimer\.current = window\.setTimeout\(\(\) => \{ setHoldRatio\(null\)/);
    expect(bar).toContain('}, 400);');
    /** v4.2.5：提交逻辑拆到 `commitDrag`（元素级与 window 级兜底共用） */
    const at = bar.indexOf('const commitDrag');
    const body = bar.slice(at, at + 1300);
    expect(body).toContain('props.onSeek(target)');
    expect(body).toContain('draggingRef.current = false;');
    /** 拖动过程绝不发 IPC（v3.6.0 核心）—— 去掉注释后断言，注释里写着"不许发" */
    const move = codeOnly(bar.slice(bar.indexOf('const onPointerMove'), bar.indexOf('const finishDrag')));
    expect(move).not.toContain('onSeekPreview');
    expect(move).not.toContain('mpv:seek');
    expect(move).not.toContain("invoke('mpv:");
  });

  it('悬停时间改到底栏时间区显示（不再浮气泡，气泡会被 mpv 盖住）', () => {
    /** v3.6.0：气泡会向上越出底栏、钻进 mpv 原生窗口区域，用户看不到 */
    expect(bar).not.toContain('data-role="progress-bubble"');
    expect(bar).toContain('onPreviewSec');
    const ps = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    expect(ps).toContain('onPreviewSec={setPreviewSec}');
    /**
     * v4.2.0：时间区搬进 `LiveProgressStrip`（独立订阅 evt:state 的轻量组件）。
     * PlayerStage 只负责把 previewSec 传下去，具体渲染在组件里。
     */
    expect(ps).toContain('LiveProgressStrip');
    const strip = codeOnly(read('src/renderer/app/LiveProgressStrip.tsx'));
    expect(strip).toContain('data-role="player-time"');
    expect(strip).toContain('data-preview={preview !== null}');
  });

  it('PlayerStage 真的用了新组件（旧 3px 实现已删除）', () => {
    const ps = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    /** v4.2.0：进度条本体在 LiveProgressStrip 里（它内部渲染 <ProgressBar>） */
    expect(ps).toContain('<LiveProgressStrip');
    expect(ps).not.toContain('h-[3px]');
    expect(codeOnly(read('src/renderer/app/LiveProgressStrip.tsx'))).toContain('<ProgressBar');
  });

  it('HUD 全屏进度条同样 20px 热区', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('data-role="hud-progress-hit"');
    const at = hud.indexOf('data-role="hud-progress-hit"');
    const block = hud.slice(at, at + 300);
    expect(block).toContain('height: 20');
  });
});

/* ============================================================
   ③ 乐观更新 / 防回弹
   ============================================================ */

describe('乐观更新：0ms 本地状态 + 防回弹锁', () => {
  const opt = read('src/renderer/app/use-optimistic.ts');
  const ps = codeOnly(read('src/renderer/app/PlayerStage.tsx'));

  it('防回弹：锁期内不采纳服务端推送', () => {
    expect(opt).toContain('lockUntil');
    expect(opt).toMatch(/if \(Date\.now\(\) < lockUntil\.current\) return;/);
    expect(opt).toContain('holdMs = 350');
  });

  it('播放/暂停与静音都走乐观更新（先翻转图标再发 IPC）', () => {
    expect(ps).toContain('pausedUI.toggle()');
    expect(ps).toContain('mutedUI.set(next)');
    /** 关键：toggle 在 invoke 之前（0ms 生效），不能 await */
    const at = ps.indexOf('pausedUI.toggle()');
    const after = ps.slice(at, at + 200);
    expect(after).toContain("invoke('mpv:togglePause')");
    expect(after).not.toContain('await');
  });

  it('±10s 走单个相对命令，不再先读 state 再算', () => {
    /** v3.6.0：底栏改为精致的 −10s / +10s 图标键（用户要求大跳步） */
    expect(ps).toContain("invoke('mpv:seekBy', -10)");
    expect(ps).toContain("invoke('mpv:seekBy', 10)");
    /** 旧的两次往返实现必须消失 */
    expect(ps).not.toContain('const st = await b.invoke(\'mpv:state\')');
  });

  it('主进程注册了 mpv:seekBy 并映射到 MpvEngine.seekBy', () => {
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain("handle('mpv:seekBy'");
    expect(ipc).toContain('mpv.seekBy');
    const contract = read('src/shared/ipc-contract.ts');
    expect(contract).toContain("'mpv:seekBy'");
  });

  it('音量滑块本地即时 + 30ms 节流', () => {
    const bar = read('src/renderer/app/ProgressBar.tsx');
    expect(bar).toContain('export function VolumeSlider');
    const at = bar.indexOf('const apply = useCallback');
    const body = bar.slice(at, at + 500);
    expect(body).toContain('lockUntil.current = Date.now() + 350');
    expect(body).toContain('lastSent.current >= 30');
  });
});

/* ============================================================
   ④ 交互延迟
   ============================================================ */

describe('操控延迟：单击 0ms / 双击 240 / 泵 100ms / 同步 16ms', () => {
  const c = read('src/shared/constants.ts');
  const ipc = read('src/main/ipc.ts');
  const stage = read('src/main/stage/stage-coordinator.ts');

  it('双击窗口 240、单击延迟 0（v3.3.0 起单击不等双击判定）', () => {
    expect(c).toMatch(/DOUBLE_CLICK_WINDOW_MS = 240/);
    expect(c).toMatch(/CLICK_DELAY_MS = 0/);
  });

  it('mpv 的 --input-doubleclick-time 用同一个常量', () => {
    const mpv = read('src/main/stage/mpv-engine.ts');
    expect(mpv).toContain("'--input-doubleclick-time=' + DOUBLE_CLICK_WINDOW_MS");
  });

  /**
   * **v4.2.0：状态泵从 100ms 降到 250ms（4Hz）**。
   *
   * 100ms（10Hz）意味着整棵 App 树每秒重渲染 10 次；配合「顶层只收离散字段
   * + 进度面独立 rAF 外推」之后，4Hz 的信息量已经完全够用（人眼对进度条的
   * 感知靠外推，不靠 IPC 频率）。这条断言锁的是"别又改回 100ms"。
   */
  it('状态泵 250ms（4Hz）且只在值变化时推送', () => {
    expect(ipc).toContain('PUMP_THROTTLE_MS = 250');
    /**
     * v4.6.7：定时器从常驻 `setInterval(…, PUMP_THROTTLE_MS)` 改成
     * **有事件才续命**的自续 `setTimeout(…, PUMP_THROTTLE_MS)` ——
     * 暂停/空闲时不再每秒白醒 4 次跨 IPC 读 mpv 状态。
     */
    expect(ipc).toContain('setTimeout(tick, PUMP_THROTTLE_MS)');
    expect(ipc).toContain('function currentKey(');
    /** 指纹相同就不推（v4.2.0 写成 `if (k === lastKey) { dirty = false; return; }`） */
    expect(ipc).toMatch(/if \(k !== lastKey\) \{ lastKey = k; pushState\(ctx\); \}/);
    /** 不能回退到 100ms */
    expect(ipc).not.toContain('PUMP_THROTTLE_MS = 100');
    /**
     * v4.2.0：**只能有一个推送来源**（定时器）。
     * onEvent 里再写一次 `now - last < ...` 判断会让实际频率翻倍
     * （真的踩过：250ms 节流跑出 ~8Hz）。断言前先剥注释，
     * 因为说明"为什么删掉它"的那段注释里会提到这行代码。
     */
    const bare = ipc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
    expect(bare).not.toContain('if (now - last < PUMP_THROTTLE_MS) return;');
  });

  it('窗口拖动同步 16ms（一帧）', () => {
    const at = stage.indexOf('const syncSoon = ');
    const body = stage.slice(at, at + 900);
    expect(body).toContain('}, 16);');
  });
});

/* ============================================================
   ⑤ 4K 解码参数
   ============================================================ */

describe('4K 解码：gpu-next + d3d11va + 大缓冲', () => {
  const mpv = read('src/main/stage/mpv-engine.ts');

  it('显式 d3d11va-copy（不用 auto-safe，避免退化 dxva2）', () => {
    /**
     * v3.3.1：从 `d3d11va` 改成 `d3d11va-copy`。
     * 零拷贝直通时解码帧留在 GPU 私有纹理、配合 HDR 覆盖层会绕开桌面合成，
     * `CopyFromScreen` 与用户肉眼都看不到画面；`-copy` 回读内存再上屏，
     * 窗口永远参与 DWM 合成，截图/录屏/颜色都正常，4K 仍能硬解。
     */
    expect(mpv).toContain("'--hwdec=d3d11va-copy'");
    expect(mpv).not.toContain("'--hwdec=auto-safe'");
    expect(mpv).toContain("'--hwdec-extra-frames=6'");
  });

  it('HDR/DV 走 gpu-next + tone-mapping，但不强开 HDR 交换链', () => {
    expect(mpv).toContain("'--vo=gpu-next'");
    expect(mpv).toContain("'--gpu-api=d3d11'");
    expect(mpv).toContain("'--tone-mapping=bt.2446a'");
    /** v3.3.1：动态峰值与 HDR 交换链一律关（DV 黑屏 + 掉帧双根因） */
    expect(mpv).toContain("'--hdr-compute-peak=no'");
    expect(mpv).toContain("'--target-colorspace-hint=no'");
    expect(mpv).not.toContain("'--target-colorspace-hint=yes'");
  });

  it('缓冲 256MiB 前向 / 64MiB 回退 / 预读 30s', () => {
    expect(mpv).toContain("'--demuxer-max-bytes=256MiB'");
    expect(mpv).toContain("'--demuxer-max-back-bytes=64MiB'");
    expect(mpv).toContain("'--demuxer-readahead-secs=30'");
    expect(mpv).toContain("'--cache-pause=yes'");
    expect(mpv).toContain("'--cache-pause-wait=1.5'");
  });
});

/* ============================================================
   ⑥ CCTV：Flash 伪装必须在主世界
   ============================================================ */

describe('CCTV：Flash 伪装必须作用于页面世界', () => {
  const embed = read('src/main/cctv/embed-engine.ts');
  const preload = read('src/preload/cctv-preload.ts');

  it('WebContentsView 关闭 contextIsolation（否则 preload 改不到页面世界）', () => {
    expect(embed).toContain('contextIsolation: false');
    /**
     * 只看 **代码行**（注释里会解释"为什么原来用 true"，直接搜全文会误判）。
     */
    const at = embed.indexOf('new WebContentsView(');
    expect(at).toBeGreaterThan(-1);
    const block = embed.slice(at, at + 1800);
    const code = block.split('\n')
      .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
      .join('\n');
    expect(code).toContain('contextIsolation: false');
    expect(code).not.toMatch(/contextIsolation:\s*true/);
  });

  it('Flash 变量用 getter + 空 setter（不能被页面写回 true）', () => {
    expect(preload).toContain('get: () => false');
    expect(preload).toContain('set: () => { /* 吞掉页面写入');
  });

  it('限播识别有全页文本兜底（央视改版后选择器失效）', () => {
    const iso = read('src/main/cctv/page-isolator.ts');
    const at = iso.indexOf('function detectRestriction');
    const body = iso.slice(at, at + 2400);
    expect(body).toContain('body.innerText');
    expect(body).toContain('RESTRICTION_PATTERNS');
  });

  it('LivePage 有限播状态卡 + 一键切台', () => {
    const live = codeOnly(read('src/renderer/app/LivePage.tsx'));
    expect(live).toContain('data-role="live-restricted"');
    expect(live).toContain('data-role="live-restricted-next"');
    expect(live).toContain('setRestrictedCh');
  });

  /**
   * **`restricted` 全链路透传**（v3.2.0 最深的那个坑）。
   *
   * 真机症状：页面内 `__SBX__.stats().restricted === true`，
   * 而 `live:embedDiag().restricted` 恒为 false → 状态卡永不出现。
   * 三层各有问题，缺一条整条链路就断：
   *  ① `main.ts` 的 `onReady` 回调漏拷 `restricted`/`restrictionText`；
   *  ② `injectAll` 的一次性快照会覆盖轮询判定；
   *  ③ `noteIsolateStats` 整体替换对象会把 `undefined` 写回 false。
   */
  it('main.ts 的 onReady 必须透传 restricted（① 漏拷根因）', () => {
    const main = read('src/main/main.ts');
    const at = main.indexOf('onReady: (info) => {');
    expect(at).toBeGreaterThan(-1);
    const block = main.slice(at, at + 900);
    expect(block).toContain('restricted: !!info.restricted');
    expect(block).toContain('info.restrictionText');
  });

  it('injectAll 只"只增不减"地上报 restricted（② 覆盖根因）', () => {
    const embed = read('src/main/cctv/embed-engine.ts');
    const at = embed.indexOf('private async injectAll');
    expect(at).toBeGreaterThan(-1);
    const block = embed.slice(at, at + 3800);
    const firstCall = block.slice(block.indexOf('this.opts.onReady?.({'), block.indexOf('this.opts.onReady?.({') + 600);
    /**
     * 口径：快照里**有限播**才写 `restricted: true`；
     * 没有就**什么都不说**（绝不写 false）—— 否则会覆盖轮询的正确判定。
     */
    expect(firstCall).toContain('after?.restricted ? { restricted: true }');
    expect(firstCall).not.toContain('restricted: false');
    expect(firstCall).not.toContain('restricted: !!');
  });

  it('injectAll 抓到限播文案时写进实例级粘滞（两条来源共用证据）', () => {
    const embed = read('src/main/cctv/embed-engine.ts');
    expect(embed).toContain('private restrictedLatch = ');
    const at = embed.indexOf('private async injectAll');
    const block = embed.slice(at, at + 3800);
    expect(block).toContain('this.restrictedLatch = after.restrictionText');
  });

  it('noteIsolateStats 字段级合并不是整体替换（③ 冲掉根因）', () => {
    const svc = read('src/main/cctv/live-service.ts');
    const at = svc.indexOf('noteIsolateStats(s: {');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1100);
    expect(body).toContain("typeof s.restricted === 'boolean' ? s.restricted : this.lastIsolateStats.restricted");
    expect(body).not.toContain('restricted: !!s.restricted,');
  });

  /**
   * **诊断面的自洽性**（真机量测发现）：CCTV-2 真的出画后粘滞文本已清，
   * `restricted=false`，但 `restrictionText` 还留着上一台的提示 ——
   * 一份 `restricted=false` 却带"暂不支持播放该时段内容"的诊断会误导排查。
   * 文本只在 `restricted` 为真时透出。
   */
  it('embedDiag 的 restrictionText 只在 restricted 为真时透出', () => {
    const svc = read('src/main/cctv/live-service.ts');
    const at = svc.indexOf('embedDiag(): LiveEmbedDiag {');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1600);
    const line = body.split('\n').find((l) => l.includes('lastIsolateStats.restrictionText &&'));
    expect(!!line).toBe(true);
    expect(String(line)).toContain('this.lastIsolateStats.restricted');
  });

  it('startStatsWatch 存在跨文档粘滞（只有真出画才清）', () => {
    const embed = read('src/main/cctv/embed-engine.ts');
    const at = embed.indexOf('private startStatsWatch');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 3000);
    expect(body).toContain('this.restrictedLatch');
    expect(body).toContain('readyState>=2');
    expect(body).toContain("if (st === true) this.restrictedLatch = '';");
  });

  it('换台（load）清空粘滞，避免把上一台的限播带给下一台', () => {
    const embed = read('src/main/cctv/embed-engine.ts');
    const at = embed.indexOf('async load(opts: LoadOptions)');
    expect(at).toBeGreaterThan(-1);
    const body = embed.slice(at, at + 1600);
    expect(body).toContain("this.restrictedLatch = '';");
  });

  it('进度条拖动判定读 ref（同一帧 press→release 不能吞掉 seek）', () => {
    const bar = read('src/renderer/app/ProgressBar.tsx');
    expect(bar).toContain('const draggingRef = useRef(false)');
    const at = bar.indexOf('const commitDrag');
    const body = bar.slice(at, at + 900);
    expect(body).toContain('if (!draggingRef.current) return;');
    expect(body).toContain('draggingRef.current = false;');
    /** 旧实现读 state，快速点击会直接 return */
    expect(body).not.toContain('if (!dragging) return;');
  });

  it('隔离脚本有静默卡死判定（MSE 已挂但无数据）', () => {
    const iso = read('src/main/cctv/page-isolator.ts');
    expect(iso).toContain('function detectSilentStall');
    expect(iso).toContain('stallLatched');
    expect(iso).toContain('STALL_MIN_DOC_MS');
    /** healWatch 里要驱动它 */
    const at = iso.indexOf('function startHealWatch');
    const body = iso.slice(at, at + 1200);
    expect(body).toContain('detectSilentStall(doc)');
  });
});

/* ============================================================
   ⑦ 发现页精简
   ============================================================ */

describe('发现页：唯一搜索入口 + 片名美化 + 卡片质感', () => {
  const disc = read('src/renderer/app/DiscoverPage.tsx');

  it('页面里不再有大号搜盘栏（搜索只剩顶部命令条）', () => {
    expect(disc).not.toContain('<PanSearchBar');
    /** 只导入结果列表与源管理弹窗，不导搜索栏 */
    const at = disc.indexOf("from './PanSearch'");
    const line = disc.slice(disc.lastIndexOf('import', at), at + 20);
    expect(line).toContain('PanResultList');
    expect(line).not.toContain('PanSearchBar');
    /** 源管理入口还在（图标按钮） */
    expect(disc).toContain('data-role="pan-sources-btn"');
  });

  it('只剩一层顶栏（含分类胶囊 + 排序 + 源图标）', () => {
    expect(disc).toContain('data-role="discover-nav"');
    /** 旧的第二层分类栏（重复渲染 DISCOVER_CATEGORIES）已删 */
    const count = (disc.match(/DISCOVER_CATEGORIES\.map/g) ?? []).length;
    expect(count).toBe(1);
  });

  it('继续观看用美化后的片名 + 4K 标签 + 进度条', () => {
    expect(disc).toContain('data-role="resume-card"');
    /** v3.4.0：两条入参（真实记录 / 旧精简结构）统一走 beautifyMediaTitle */
    expect(disc).toContain('beautifyMediaTitle(raw)');
    const at = disc.indexOf('tag4k ?');
    expect(at).toBeGreaterThan(-1);
    const block = disc.slice(at, at + 900);
    expect(block).toContain('4K');
    /** 细进度条（宽度按 pct 渲染） */
    expect(block).toContain('pct}%');
  });

  it('海报墙走设计稿 `.posters`（gap 30/22 + 自适应 158px 列宽）', () => {
    /** v3.4.0：从 Tailwind 的 grid-cols-* + gap-5 换成设计稿的 .posters 网格 */
    expect(disc).toContain('className="posters"');
    expect(disc).toContain('className="page"');
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/\.posters\s*\{[^}]*minmax\(158px, 1fr\)[^}]*gap:\s*30px 22px/);
  });
});
