import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideEngine, vfFor, describeFps } from '../src/shared/fx-settings';
import { parsePansou } from '../src/main/discover/pan-parse';
import { chooseEpisodeAfterFullResolve } from '../src/main/quark/service';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ============================================================ */
describe('v4.0.2 ①：首屏 0 白屏 + 卡白屏根因（启动不再等 HUD）', () => {
  const main = codeOnly(read('src/main/main.ts'));

  it('启动路径不再 await HUD（v4.2.1：连 2 秒懒建也删了，纯按需）', () => {
    expect(main).not.toContain('await hud.create(mainWindow)');
    expect(main).toContain('const ensureHud = (): Promise<boolean> => {');
    /**
     * v4.0.2 曾用"首屏后 2 秒强建 HUD"兜底；v4.2.1 把它删掉了 ——
     * 逛发现大厅时多一个 renderer 就多一份 GPU/合成开销，真机表现是
     * "刚打开卡一下"。现在 HUD **纯按需**创建（进播放/全屏/弹菜单时）。
     */
    expect(main).not.toContain('const hudTimer = setTimeout(');
    expect(main).toContain('ensureHud: () => ensureHud()');
  });

  it('夸克 / 直播挪到 reveal() 且让出首屏交互帧（v4.2.1：400ms）', () => {
    const revealAt = main.indexOf('const reveal = (why: string): void => {');
    expect(revealAt).toBeGreaterThan(-1);
    const body = main.slice(revealAt, revealAt + 2200);
    expect(body).toContain('quark?.start()');
    expect(body).toContain('live?.start()');
    /** 让出首屏帧再初始化后台服务，窗口亮出那一毫秒就能滚动 */
    expect(body).toMatch(/setTimeout\(\(\) => \{[\s\S]{0,600}?quark\?\.start\(\)/);
    expect(body).toContain('}, 400);');
    /** 启动期绝不碰 RIFE（拷脚本 / 独显探测都会和首屏抢主线程与 GPU） */
    expect(body).not.toMatch(/prepareRifeScript\(/);
    expect(body).not.toMatch(/detectRifeGpuId\(\)/);
    expect(main).toContain("reveal('ui:ready')");
    /** 兜底 1200ms：渲染层没发 ui:ready 也必须亮窗 */
    expect(main).toContain('uiFallback = setTimeout(');
    expect(main).toContain('1200');
  });

  it('index.html：内联主题骨架 + 骨架 div（不依赖 React 首帧）', () => {
    const html = read('src/renderer/app/index.html');
    expect(html).toContain('id="boot-splash"');
    expect(html).toContain('starbase.theme');
    expect(html).toContain('data-theme');
    /** 主题脚本必须在 <body> 开头之前跑完（否则首帧是白底） */
    expect(html.indexOf('starbase.theme')).toBeLessThan(html.indexOf('<body'));
  });

  it('main.tsx：渲染完成后双 rAF → 撤骨架 → 发 ui:ready', () => {
    const tsx = read('src/renderer/app/main.tsx');
    expect(tsx).toContain('requestAnimationFrame');
    expect(tsx).toContain('boot-splash');
    expect(tsx).toContain("'ui:ready'");
  });
});

/* ============================================================ */
describe('v4.0.2 ②：选集精确命中目标集 + 0ms 高亮', () => {
  /**
   * 真机 bug 的最小复现：8 集里只有第 1 集和第 4 集带 token。
   * 旧逻辑 `findIndex(有 token)` → 永远拿到第 0 项（点 4 播 1）。
   */
  const eps = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ fid: `fid${n}` }));
  const tokens = new Map([['fid1', 't1'], ['fid4', 't4']]);
  const tokenOf = (fid: string): string | undefined => tokens.get(fid);

  it('点第 4 集且它自带 token → 精确命中第 4 集（不回跳第 1 集）', () => {
    const r = chooseEpisodeAfterFullResolve(eps, 'fid4', tokenOf);
    expect(r.exact).toBe(true);
    expect(r.index).toBe(3);
  });

  it('点第 2 集（无 token）→ 才回退到第 1 个可转存集，并标记非精确', () => {
    const r = chooseEpisodeAfterFullResolve(eps, 'fid2', tokenOf);
    expect(r.exact).toBe(false);
    expect(r.index).toBe(0);
  });

  it('目标 fid 不在列表里（目录被改）→ 同样走回退', () => {
    const r = chooseEpisodeAfterFullResolve(eps, 'gone', tokenOf);
    expect(r.exact).toBe(false);
    expect(r.index).toBe(0);
  });

  it('一个 token 都没有 → index=-1（好让上层报错，而不是瞎转存）', () => {
    const r = chooseEpisodeAfterFullResolve(eps, 'fid4', () => undefined);
    expect(r.index).toBe(-1);
    expect(r.exact).toBe(false);
  });

  it('quark/service.ts：完整解析后按**目标集 fid** 取 token，不再回跳第 1 集', () => {
    const svc = codeOnly(read('src/main/quark/service.ts'));
    expect(svc).toContain('chooseEpisodeAfterFullResolve(');
    expect(svc).toContain('full.data.episodes, ep.fid');
    /** 目标集确实缺 token 时才改播别的集 */
    expect(svc).toContain('确实缺 token');
  });

  it('App.tsx：点击立即高亮 + loading + Toast，失败回退', () => {
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain('playbackActions.setEpisodeState({ epIndex: i, epPending: i })');
    expect(app).toContain('正在切换至第 ');
    expect(app).toContain('epSwitchSeq');
    expect(app).toContain('epPending={epPending}');
  });

  it('PlayerStage.tsx：抽屉宽度走 --rail-w(340)，pending 集显示转圈', () => {
    const ps = read('src/renderer/app/PlayerStage.tsx');
    expect(ps).toContain("style={{ width: 'var(--rail-w)' }}");
    /** 代码里不再写死 260（注释里留着解释"旧实现"是允许的） */
    expect(codeOnly(ps)).not.toContain('w-[260px]');
    expect(ps).toContain('data-pending');
    expect(ps).toContain('epPending');
    const css = read('src/renderer/styles.css');
    expect(css).toContain('--rail-w: 340px');
    expect(css).toContain('.ch-spin');
  });
});

/* ============================================================ */
describe('v4.0.2 ③：RIFE 吞吐（独显 + 低分辨率流场 + 并发管线）', () => {
  it('vf 带并发参数；脚本名带帧率', () => {
    expect(vfFor('rife', 60, 1920, 1080)).toBe(
      'vapoursynth=starbase_rife_60.vpy:buffered-frames=8:concurrent-frames=4',
    );
    expect(vfFor('rife', 48, 1920, 1080)).toContain('starbase_rife_48.vpy');
  });

  it('1080P 与独显 RIFE 4K 均放行 60 帧；核显无 RIFE 4K 锁 2× 48fps 并标降档', () => {
    const hd = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete', sourceFps: 24, width: 1920, height: 1080,
      drops: 0, hasRife: true,
    });
    expect(hd.engine).toBe('rife');
    expect(hd.targetFps).toBe(60);
    const uhdRife = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete', sourceFps: 24, width: 3840, height: 2160,
      drops: 0, hasRife: true,
    });
    expect(uhdRife.engine).toBe('rife');
    expect(uhdRife.targetFps).toBe(60);
    expect(uhdRife.downgraded).toBe(false);
    const uhdIgpu = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated', sourceFps: 24, width: 3840, height: 2160,
      drops: 0, hasRife: false, hasVs: true,
    });
    expect(uhdIgpu.targetFps).toBe(48);
    expect(uhdIgpu.downgraded).toBe(true);
  });

  it('vpy：显式 gpu_id（核显陷阱）+ 按片源查表的流场 + gpu_thread 3 + sc', () => {
    const vpy = read('assets/vs/starbase_rife.vpy');
    /** ncnn 默认取 device 0＝核显（1.6fps），必须读主进程探测的 gpuId */
    expect(vpy).toContain("get('gpuId'");
    expect(vpy).toContain("STARBASE_RIFE_GPU_ID");
    expect(vpy).toContain('_rife_kwargs[\'gpu_id\'] = _gpu_id');
    /**
     * v4.2.4：**不再一刀切 540P**。旧断言把 `_FLOW_W = 960` 当成契约，
     * 而那正是"开了显卡补帧画面明显发糊"的根因；现在按片源宽度 + 目标帧率
     * 查实测表（1440 / 1024，见 tests/v424.test.ts 与 vpy 里的实测表）。
     */
    expect(vpy).toContain('_FLOW_TABLE');
    expect(vpy).toContain('width=_FLOW_W, height=_FLOW_H');
    expect(vpy).not.toContain('_FLOW_W = 960');
    /** 旧实现的 CPU 反向放大（_OUT_W 封顶 1080p/720p）已删除，放大交给 GPU */
    expect(vpy).not.toContain('_OUT_W = 1280 if _SRC_W >= 2560');
    expect(vpy).toContain('core.num_threads = max(2, min(8');
    expect(vpy).toContain('_gpu_thread = 3');
    expect(vpy).toContain('sc=_sc');
  });

  it('main.ts：独显探测 + gpuId 落 rife-config.json（保住 fps/srcFps）', () => {
    expect(main0()).toContain('function detectRifeGpuId()');
    expect(main0()).toContain('function pickDiscreteGpuId(');
    expect(main0()).toContain('gpuId: gpu');
    expect(main0()).toContain('rifeGpuId = id');
  });

  function main0(): string {
    return codeOnly(read('src/main/main.ts'));
  }
});

/* ============================================================ */
describe('v4.0.2 ③b：熔断监控 vf + init 预热保护', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('vf 非空也算在补帧（RIFE 不走 interpolation）', () => {
    const at = ipc.indexOf('private startFxDropWatch(');
    const body = ipc.slice(at, at + 2600);
    expect(body).toContain("'vf'");
    expect(body).toContain('!interpOn && !vfOn');
  });

  it('前 8 秒只重置基线（滤镜链重建那一波丢帧不判熔断）', () => {
    expect(ipc).toContain('now - this.fxDropArmAt < 8000');
    expect(ipc).toContain('this.fxDropArmAt = Date.now()');
  });
});

/* ============================================================ */
describe('v4.0.2 ④：实时帧率（realFps = 标称 − 每秒丢帧）', () => {
  it('主进程按 400ms 窗口算丢帧速率，realFps 不高于标称', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('dropsPerSec = Math.max(0, (droppedTotal - this.fpsDropSample.drops) / dtSec)');
    /** v4.2.5：窗口不可见时不扣呈现层假丢帧（gpu-next 对隐藏窗每帧都记丢） */
    expect(ipc).toContain('const effectiveDropsPerSec = presenting ? dropsPerSec : 0');
    expect(ipc).toContain('const realFps = !paused && outputFps > 0 ? Math.max(0, outputFps - effectiveDropsPerSec) : 0');
    expect(ipc).toContain("'real-fps': realFps");
    expect(ipc).toContain("'drops-per-sec': effectiveDropsPerSec");
  });

  it('OSD 1000ms、增强面板 1000ms', () => {
    const ipc = read('src/main/ipc.ts');
    const osdAt = ipc.indexOf('private startFpsOsd(');
    expect(ipc.slice(osdAt, osdAt + 2200)).toContain('}, 1000);');
    expect(read('src/renderer/app/EnhancePanel.tsx')).toContain('refreshFps(); }, 1000)');
  });

  it('describeFps：`原24 → 实59.6 fps (+36 · 丢0)` / 暂停', () => {
    const compact = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 60, 'real-fps': 59.6, 'frame-drop-count': 0 },
      '显卡 AI 补帧', false, 'compact', 'rife',
    );
    expect(compact).toBe('24 → 实59.6 fps (+36 · 丢0)');
    const paused = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 48, 'real-fps': 48, pause: true },
      '显卡 AI 补帧', false, 'compact', 'rife',
    );
    expect(paused).toContain('暂停');
    const full = describeFps(
      { 'container-fps': 24, 'estimated-vf-fps': 48, 'real-fps': 47.9, 'frame-drop-count': 3 },
      '显卡 AI 补帧', false, 'full', 'rife',
    );
    expect(full).toContain('→ 实 47.9 fps');
    expect(full).toContain('丢帧 3');
  });
});

/* ============================================================ */
describe('v4.0.2 ⑤：搜盘渠道标 + 继续从其他源搜', () => {
  it('parsePansou 保留 source，并拼渠道标 `源 · 渠道`', () => {
    const raw = {
      data: {
        merged_by_type: {
          quark: [{
            url: 'https://pan.quark.cn/s/abcdef123456',
            note: '沙丘2 4K',
            datetime: '2026-01-01',
            source: 'tg:yunpanx',
          }],
        },
      },
    };
    const [r] = parsePansou(raw, 'PanSou 公共盘搜');
    expect(r?.source).toBe('PanSou 公共盘搜 · tg:yunpanx');
  });

  it('service：按关键词记住已查源 + searchMore 只补没查过的', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toContain('queriedByQuery');
    expect(ps).toContain('attempted');
    expect(ps).toContain('async searchMore(');
    expect(ps).toContain('remainingSources');
  });

  it('并发=1 串行（最快源先出结果即停）', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toMatch(/for \(const src of/);
    expect(ps).toContain('PAN_SOURCE_TIMEOUT_MS');
  });

  it('列表底部按钮：继续从其他源搜更多（有未查源才显示）', () => {
    const ui = read('src/renderer/app/PanSearch.tsx');
    expect(ui).toContain('继续从其他源搜更多');
    expect(ui).toContain('remainingSources');
    expect(read('src/renderer/app/DiscoverPage.tsx')).toContain("'discover:panSearchMore'");
  });
});
