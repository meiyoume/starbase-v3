import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  normalizePanText, panCoreWord, panRelevance, rankPanResources, sortPanResources,
  type PanResource,
} from '../src/shared/discover';
import { vfFor, fxToProps } from '../src/shared/fx-settings';
import { DEFAULT_PAN_SOURCES } from '../src/main/discover/pan-search';
import { parseYunso } from '../src/main/discover/pan-parse';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

const R = (id: string, title: string, badges: PanResource['badges'] = [], date = '2026-01-01'): PanResource => ({
  shareId: id,
  url: `https://pan.quark.cn/s/${id}`,
  password: '',
  title,
  badges,
  source: 'PanSou 公共盘搜',
  publishedAt: date,
});

/* ============================================================ */
describe('v4.0.3 ②：搜盘相关性 Tier + Tier 0 过滤', () => {
  it('normalizePanText 去掉标点/年份/规格词', () => {
    expect(normalizePanText('突如其来 (2024) 4K HDR')).toBe('突如其来');
    expect(normalizePanText('突然.来了')).toBe('突然来了');
  });

  it('panCoreWord 去掉尾部的季/集数字', () => {
    expect(panCoreWord('突发新闻 第2季')).toContain('突发新闻');
    expect(panCoreWord('流浪地球')).toBe('流浪地球');
  });

  it('Tier 3：标题完整包含片名（忽略标点与规格）', () => {
    expect(panRelevance('【4K】突如其来 2024 国语中字', '突如其来')).toBe(3);
    expect(panRelevance('突如其来(2023) 1080P', '突如其来')).toBe(3);
  });

  it('Tier 0：标题里根本没有片名（搜《突如其来》出《攀登梅鲁峰》）', () => {
    expect(panRelevance('攀登梅鲁峰 Meru 2015 1080p', '突如其来')).toBe(0);
    expect(panRelevance('金刚狼3 殊死一战 4K 蓝光', '突如其来')).toBe(0);
  });

  it('Tier ≥2 存在时 Tier 0 被直接过滤，且保持 Tier 降序', () => {
    const items = [
      R('a', '攀登梅鲁峰 Meru 2015 1080p', ['1080P']),
      R('b', '金刚狼3 殊死一战 4K', ['4K']),
      R('c', '突如其来 2024 4K 国语', ['4K']),
      R('d', '突如其来 2023 1080P', ['1080P']),
    ];
    const { items: kept, weak } = rankPanResources(items, [], '突如其来');
    expect(weak).toBe(false);
    expect(kept.map((x) => x.shareId)).toEqual(['c', 'd']);
  });

  it('全是 Tier 0 时不丢结果，但标 weak（灰标提示，不假装精确）', () => {
    const items = [R('a', '攀登梅鲁峰'), R('b', '金刚狼3')];
    const { items: kept, weak } = rankPanResources(items, [], '突如其来的爱');
    expect(weak).toBe(true);
    expect(kept).toHaveLength(2);
  });

  it('相关性权重高于清晰度与日期（垃圾 4K 不能压真 1080P）', () => {
    const items = [
      R('x', '无关大片 4K 原盘', ['原盘', '4K'], '2026-12-01'),
      R('y', '流浪地球 1080P', ['1080P'], '2020-01-01'),
    ];
    const sorted = sortPanResources(items, [], '流浪地球');
    expect(sorted[0]!.shareId).toBe('y');
  });

  it('无 query 时保持旧排序（清晰度优先），不误伤其它调用方', () => {
    const items = [R('a', 'x', ['1080P']), R('b', 'y', ['4K'])];
    expect(sortPanResources(items)[0]!.shareId).toBe('b');
  });

  it('PanSearchResult.weak 通过类型与主进程透出', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toContain('rankPanResources(');
    expect(ps).toContain('weak: true');
    expect(read('src/renderer/app/PanSearch.tsx')).toContain('以下为模糊关联结果，可能非本片');
  });
});

/* ============================================================ */
describe('v4.0.3 ②：云搜（yunso）第二真源', () => {
  it('默认源含 2 个不同域名（so.252035 + yunso）', () => {
    const hosts = DEFAULT_PAN_SOURCES.map((s) => new URL(s.endpoint).hostname);
    expect(new Set(hosts).size).toBe(hosts.length);
    expect(hosts).toContain('so.252035.xyz');
    expect(hosts).toContain('www.yunso.net');
  });

  it('parseYunso 只收夸克、去重、带渠道标与时间', () => {
    const raw = {
      Data: [
        { ScrName: '流浪地球（2019）', Scrurl: 'https://pan.quark.cn/s/415b7daabe58?', addtime: '1797089338000', Scrurlname: '夸克' },
        { ScrName: '流浪地球（2019）', Scrurl: 'https://pan.quark.cn/s/415b7daabe58?', addtime: '1797089338000', Scrurlname: '夸克' },
        { ScrName: '流浪地球1-2', Scrurl: 'https://pan.baidu.com/s/13RB1v2A', addtime: '1789307789000', Scrurlname: '百度' },
        { ScrName: '流浪地球2 4K', Scrurl: 'https://pan.quark.cn/s/641ee1986155?', addtime: '1797094342000', Scrurlname: '夸克' },
      ],
    };
    const out = parseYunso(raw, '云搜聚合');
    expect(out).toHaveLength(2);
    expect(out[0]!.shareId).toBe('415b7daabe58');
    expect(out[0]!.source).toBe('云搜聚合 · 夸克');
    expect(out[1]!.badges).toContain('4K');
    expect(out[0]!.publishedAt).toContain('T');
  });

  it('多源首轮查满 2 个可用源（补搜路径仍严格串行）', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toContain('PAN_MULTI_SOURCE_TARGET = 2');
    expect(ps).toContain('okRuns >= sourceTarget');
    /** `runAll`（精简词补搜用的那条）仍是 for...await 串行 */
    expect(ps).toContain('for (const src of this.orderBySpeed(active)) {');
    expect(ps).toContain('const one = await this.searchOne(');
    /** v4.2.5 流式首轮：组内严格串行（同一个 for 循环里 await） */
    expect(ps).toContain('for (const ch of group) {');
  });
});

/* ============================================================ */
describe('v4.0.3 ①：详情抽屉片源区紧跟动作键', () => {
  it('drawer-pan-block 渲染在 dr-acts 之后、meta-grid 之前', () => {
    const src = read('src/renderer/app/DiscoverPage.tsx');
    const acts = src.indexOf('className="dr-acts"');
    const pan = src.indexOf('data-role="drawer-pan-block"');
    const meta = src.indexOf('className="meta-grid"');
    expect(acts).toBeGreaterThan(-1);
    expect(pan).toBeGreaterThan(acts);
    expect(meta).toBeGreaterThan(pan);
  });

  it('提示文案改成「按速度逐源搜索可用夸克片源」', () => {
    const src = read('src/renderer/app/DiscoverPage.tsx');
    expect(src).toContain('按速度逐源搜索可用夸克片源');
    expect(src).not.toContain('并发搜索各个搜盘源');
  });
});

/* ============================================================ */
describe('v4.0.3 ③：全屏 HUD 唤醒（presentHudAboveVideo + 放宽判据）', () => {
  const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));

  it('presentHudAboveVideo：绑 owner → 布局 → showNoActivate → raiseWindowAbove', () => {
    const at = stage.indexOf('presentHudAboveVideo(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 900);
    expect(body).toContain('this.hud.setOwnerTo(this.mpvHwnd)');
    expect(body).toContain('this.layoutHud()');
    expect(body).toContain('this.hud.showNoActivate()');
    expect(body).toContain('raiseWindowAbove(hudHwnd, this.mpvHwnd)');
  });

  it('三条唤醒路径都走 presentHudAboveVideo', () => {
    for (const fn of ['showHud(): void {', 'actMouseMove(): void {']) {
      const at = stage.indexOf(fn);
      expect(at, fn).toBeGreaterThan(-1);
      expect(stage.slice(at, at + 700), fn).toContain('presentHudAboveVideo()');
    }
    /** startCursorWatch 的 tick 内也要走统一入口 */
    const cw = stage.indexOf('private startCursorWatch(): void {');
    expect(stage.slice(cw, cw + 1400)).toContain('presentHudAboveVideo()');
  });

  it('hudWakeAllowed：全屏 + 光标在本屏 + 不被别人置顶窗压着', () => {
    expect(stage).toContain('private hudWakeAllowed(): boolean {');
    const at = stage.indexOf('private hudWakeAllowed(): boolean {');
    const body = stage.slice(at, at + 1500);
    /** v4.0.3 反向断言：Electron 对从未 show 过的窗口永不回报 isFullScreen，
     *  所以这里**必须**只认自己的 this.fullscreen，不能依赖 main.isFullScreen() */
    expect(body).not.toContain('this.main.isFullScreen()');
    expect(body).toContain('if (!this.fullscreen) return false;');
    expect(body).toContain('WS_EX_TOPMOST');
    expect(body).toContain('whole.width * whole.height * 0.5');
  });

  it('ipc 入口都 ensureHud（setFullscreen / openHudMenu / mpv:load / playPrepared / live:playChannel）', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const count = (ipc.match(/await (?:ctx|this)\.ensureHud\?\.\(\)\.catch\(\(\) => false\)/g) || []).length;
    expect(count).toBeGreaterThanOrEqual(5);
    expect(ipc).toContain('readonly ensureHud?: () => Promise<boolean>;');
  });

  it('Hud.tsx：fsState 兜底 + snap 为空时补拉 snapshot', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('const [fsState, setFsState]');
    expect(hud).toContain('setFsState({ fullscreen: f.fullscreen, menuOpen: f.menuOpen })');
    /** v4.2.5：fsState 优先；Phase 4：用 snapRef 避开陈旧闭包 */
    expect(hud).toContain('fsState?.fullscreen ?? snap?.fullscreen ?? false');
    expect(hud).toContain('if (f.fullscreen && !snapRef.current)');
    expect(hud).toContain('void window.hud.snapshot()');
  });

  it('HUD 帧率轮询与窗口态对齐 1000ms（共用 SharedEnhancePanel）', () => {
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('refreshFps(); }, 1000)');
    expect(read('src/renderer/app/EnhancePanel.tsx')).toContain('refreshFps(); }, 1000)');
  });
});

/* ============================================================ */
describe('v4.0.3 ④：增强面板点外收起 + 点视频关菜单吞暂停', () => {
  it('PlayerStage：pointerdown 对 right-panel / enhance-btn / subtitle-btn 之外直接收起', () => {
    const ps = read('src/renderer/app/PlayerStage.tsx');
    /** v4.2.1：字幕抽屉与增强抽屉同一套"点外收起" */
    expect(ps).toContain("const sideOpen = panel === 'enhance' || panel === 'subtitle';");
    expect(ps).toContain('t.closest(\'[data-role="right-panel"]\')');
    expect(ps).toContain('t.closest(\'[data-role="enhance-btn"]\')');
    expect(ps).toContain('t.closest(\'[data-role="subtitle-btn"]\')');
    expect(ps).toContain("props.onSetRightPanel('none')");
  });

  it('evt:closeMenu 同时清 activeMenu 与增强面板', () => {
    const ps = read('src/renderer/app/PlayerStage.tsx');
    const at = ps.indexOf("bridge().on('evt:closeMenu'");
    expect(at).toBeGreaterThan(-1);
    const body = ps.slice(at, at + 320);
    expect(body).toContain('setActiveMenu(null)');
    expect(body).toContain("props.onSetRightPanel('none')");
  });

  it('actClick：菜单开着 → 关菜单并吞掉暂停', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    const at = stage.indexOf('actClick(at?: number): void {');
    const body = stage.slice(at, at + 1600);
    /** v4.0.4：右侧增强面板也算「开着」，一起走"先收面板不暂停" */
    expect(body).toContain('if (this.menuOpen || this.sidePanelOpen) {');
    expect(body).toContain('this.onMenuClosedByClick?.()');
    expect(body).toContain('吞掉本次暂停');
  });

  it('main.ts 广播 evt:closeMenu 到主窗与 HUD', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('onMenuClosedByClick:');
    expect(main).toContain("mainWindow?.webContents.send('evt:closeMenu')");
  });
});

/* ============================================================ */
describe('v4.0.3 ⑤：MVTools 多线程 CPU 补帧', () => {
  it('CPU 档在运行时可用时走 MVTools 脚本（8/4 并发；v4.1.0 起与 RIFE 同口径）', () => {
    const vf = vfFor('cpu-mci', 48, 1920, 1080, { hasVs: true });
    /**
     * v4.1.0：旧值 4/2 在 1080P 上 VS 喂帧赶不上 mpv 出帧，稳态丢帧明显更高；
     * 统一成 8/4（与 RIFE 那条一致）。
     */
    expect(vf).toBe('vapoursynth=starbase_mvtools_48.vpy:buffered-frames=8:concurrent-frames=4');
    expect(vfFor('cpu-mci', 48, 1920, 1080)).toContain('minterpolate');
  });

  it('4K 闸只在**没有 MVTools 运行时**时拦（v4.0.4 解除）', () => {
    /** 无运行时：4K CPU 光流一律不认（单线程 minterpolate 必卡死） */
    expect(vfFor('cpu-mci', 48, 3840, 2160, { hasVs: false })).toBeNull();
    expect(vfFor('cpu-mci', 48, 3840, 2160)).toBeNull();
    /** 有 MVTools：4K 走 vpy（内部 1280 流场 + 直出，GPU 放大） */
    expect(vfFor('cpu-mci', 48, 3840, 2160, { hasVs: true }))
      .toBe('vapoursynth=starbase_mvtools_48.vpy:buffered-frames=8:concurrent-frames=4');
  });

  it('fxToProps 透传 runtime 给 vfFor', () => {
    const props = fxToProps(
      { ...({ smoothMotion: 'cinema2x', engine: 'cpu-mci', sharpen: 'off', scaleQuality: 'eco', deband: false, colorStyle: 'natural', hdrAuto: false, fpsOsd: false } as never) },
      24, 'cpu-mci', 48, { width: 1920, height: 1080 }, null, { hasVs: true },
    );
    expect(String(props['vf'])).toContain('starbase_mvtools_48.vpy');
  });

  it('ipc 探测 libmvtools.dll 并把 hasVs 传给 fxToProps', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('export function mvtoolsRuntimeAvailable(): boolean');
    expect(ipc).toContain("join(d, 'plugins', 'libmvtools.dll')");
    expect((ipc.match(/mvtoolsRuntimeAvailable\(\)/g) || []).length).toBeGreaterThanOrEqual(4);
  });

  it('vpy 脚本：Super/Analyse/FlowFPS + AssumeFPS 兜底 + 线程数', () => {
    const vpy = read('assets/vs/starbase_mvtools.vpy');
    expect(vpy).toContain('core.mv.Super(');
    expect(vpy).toContain('core.mv.Analyse(');
    expect(vpy).toContain('core.mv.FlowFPS(');
    /** v4.0.3 二次调优：块大小自适应（1080P 用 32 把块数降到 1/4，实测吞吐 305fps） */
    expect(vpy).toContain("_blk = _env_int('STARBASE_MVT_BLK'");
    expect(vpy).toContain('blksize=_blk, overlap=_ovl');
    expect(vpy).toContain('32 if _SRC_W >= 1000 else 16');
    expect(vpy).toContain('core.std.AssumeFPS(');
    expect(vpy).toContain("os.environ.get('STARBASE_MVT_THREADS')");
    expect(vpy).toContain('libmvtools.dll');
  });

  it('RIFE 脚本保留 4060 已验证的硬参数（gpu_id / gpu_thread / sc），流场按表取值', () => {
    const vpy = read('assets/vs/starbase_rife.vpy');
    expect(vpy).toContain("get('gpuId'");
    /** v4.2.4 把「960 一刀切」换成实测表；这里改为钉住"按表取值"这个行为契约 */
    expect(vpy).toContain('_FLOW_TABLE');
    expect(vpy).not.toContain('_FLOW_W = 960');
    expect(vpy).toContain('_gpu_thread = 3');
    expect(vpy).toContain('sc=_sc');
  });

  it('main.ts 把 mvtools 脚本按帧率命名复制到工作目录', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain("const mvFrom = join(dir, 'starbase_mvtools.vpy');");
    expect(main).toContain('starbase_mvtools_${fps}.vpy');
  });
});

/* ============================================================ */
describe('v4.0.3 ⑥：六个隐藏 Bug', () => {
  it('记录页/收藏页豆瓣海报走零拷贝 posterSrc 协议（不再走 base64 批量 IPC）', () => {
    const hp = read('src/renderer/app/HistoryPage.tsx');
    expect(hp).toContain('posterSrc(h.poster)');
    expect(hp).toContain('posterSrc(f.poster)');
    expect(hp).not.toContain("bridge().invoke('discover:posters'");
  });

  it('QuarkService 防启动竞态：readyPromise + ensureStarted', () => {
    const qs = codeOnly(read('src/main/quark/service.ts'));
    expect(qs).toContain('private readyPromise: Promise<void> | null = null;');
    expect(qs).toContain('private ensureStarted(): Promise<void> {');
    for (const m of ['async status(', 'async list(', 'async search(', 'async playShare(', 'async playOwnFile(']) {
      const at = qs.indexOf(m);
      expect(at, m).toBeGreaterThan(-1);
      expect(qs.slice(at, at + 220), m).toContain('await this.ensureStarted();');
    }
  });

  it('LivePage 三个下拉点外即收', () => {
    const lp = read('src/renderer/app/LivePage.tsx');
    expect(lp).toContain("t.closest('[data-live-menu]')");
    expect(lp).toContain('setQualityOpen(false);');
    expect(lp).toContain('setSrcMenuOpen(false);');
    expect(lp).toContain('setAddOpen(false);');
    expect(lp).toContain('w-48');
  });

  it('键盘快进/快退统一 ±10s（input.conf / 方向键 / HUD）', () => {
    const eng = read('src/main/stage/mpv-engine.ts');
    expect(eng).toContain("'LEFT script-message sb-seek -10'");
    expect(eng).toContain("'RIGHT script-message sb-seek 10'");
    const stage = read('src/main/stage/stage-coordinator.ts');
    expect(stage).toContain('this.actSeek(-10)');
    expect(stage).toContain('this.actSeek(10)');
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('window.hud.seekBy(-10)');
    expect(hud).toContain('window.hud.seekBy(10)');
  });

  it('CmdBar 下拉不被 onBlur 吞点击，回车选中后清空输入', () => {
    const cb = read('src/renderer/app/CmdBar.tsx');
    const downs = (cb.match(/onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/g) || []).length;
    expect(downs).toBeGreaterThanOrEqual(3);
    expect(cb).toContain("props.onSearch(hit.title); props.onChange('');");
    expect(cb).toContain("props.onSearch(r.title); props.onChange('');");
  });

  it('mpv-input.conf 固定名 + 清理历史随机名', () => {
    const eng = read('src/main/stage/mpv-engine.ts');
    expect(eng).toContain("const inputPath = join(workDir, 'mpv-input.conf');");
    expect(eng).toContain('readdirSync(workDir)');
    expect(eng).toContain('unlinkSync(');
  });
});
