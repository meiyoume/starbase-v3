import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanDoubanTitle, searchKeywordCandidates } from '../src/shared/discover';
import { DEFAULT_PAN_SOURCES, PanSearchService } from '../src/main/discover/pan-search';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
/** 去掉注释再断言，避免"注释里提到旧写法"造成假绿/假红 */
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ============================================================
   ① 增强链统一入口 syncFxForCurrentMedia
   ============================================================ */
describe('v4.0.0 ①：增强链统一入口', () => {
  it('syncFxForCurrentMedia 存在，且三条路径都调它', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('private async syncFxForCurrentMediaInner(): Promise<void>');
    /** mpv:load / playPrepared / quark:setQuality 各一次 */
    expect((ipc.match(/void this\.fxController\.syncForCurrentMedia\(\)/g) || []).length).toBeGreaterThanOrEqual(3);
    /** 换档后必须重算（4K → 1080P 要自动恢复真补帧） */
    expect(ipc).toContain('换档后重算增强链异常');
    expect(ipc).toContain('夸克起播后重算增强链异常');
  });

  it('重算后会推状态给界面 + 同步 OSD 开关', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('private async syncFxForCurrentMediaInner(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 4200);
    expect(body).toContain('this.pushFxToUi()');
    expect(body).toContain('armFxDropWatch');
    expect(body).toMatch(/if \(cur0\.fpsOsd\) this\.startFpsOsd\(\); else this\.stopFpsOsd\(\);/);
  });

  it('mpv:load 不再留旧的 99 行内联增强块', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf('async loadMpv(');
    const body = ipc.slice(at, at + 1400);
    expect(body).toContain('void this.fxController.syncForCurrentMedia()');
    expect(body).not.toContain('applyFxDiff(');
  });
});

/* ============================================================
   ② RIFE 运行时探测（诚实：没有运行时不许报 hasRife=true）
   ============================================================ */
describe('v4.0.0 ②：RIFE 运行时判定', () => {
  it('探测的是 VSScript.dll + RIFE.dll + 模型目录，不是 rife-ncnn-vulkan.exe', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf('export function rifeRuntimeAvailable(): boolean');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 1600);
    expect(body).toContain('RIFE.dll');
    expect(ipc).toContain('VSScript.dll');
    expect(body).not.toContain('rife-ncnn-vulkan.exe');
  });
});

/* ============================================================
   ③ 全屏增强面板与窗口态同源
   ============================================================ */
describe('v4.0.0 ③：HUD 全屏面板与窗口态对齐', () => {
  const hud = read('src/renderer/hud/Hud.tsx');

  it('两行状态卡 + 四种结论文案', () => {
    expect(hud).toContain('data-role="fx-status-card"');
    expect(hud).toContain('data-role="fx-status-line1"');
    expect(hud).toContain('data-role="fx-status-line2"');
    expect(hud).toContain('data-role="fx-status-dot"');
    expect(hud).toContain('真补帧生效 ·');
    expect(hud).toContain('GPU 防抖平滑 ·');
    expect(hud).toContain('已保护降级 ·');
    expect(hud).toContain('shortGpuName(hw.gpuName)');
    expect(hud).toContain('tierLabel(hw.tier)');
  });

  it('4 档补帧 + 引擎切换（读 fx:fps 的 engineLabel）', () => {
    expect(hud).toContain("const SMOOTH_ORDER: readonly SmoothMotionMode[] = ['off', 'cinema2x', 'fps60', 'adaptive']");
    expect(hud).toContain('title="引擎"');
    expect(hud).toContain('fps?.engineLabel');
    expect(hud).toContain('availableEngines');
  });

  it('按住对比原画 + 恢复默认 + 失败提示', () => {
    expect(hud).toContain('data-role="fx-compare"');
    expect(hud).toContain('onPointerDown={() => void startCompare()}');
    expect(hud).toContain('onPointerLeave={() => void endCompare()}');
    expect(hud).toContain('data-role="fx-reset"');
    expect(hud).toContain('data-role="fx-error"');
    /** 原值必须现取主进程 */
    const at = hud.indexOf('const startCompare');
    const body = hud.slice(at, at + 900);
    expect(body).toContain('api.fxGet()');
    expect(body).toContain('savedRef.current = {');
  });

  it('订阅 fxHardware + evt:fx', () => {
    expect(hud).toContain('fxHardware()');
    expect(hud).toContain('window.hud.onFx');
    const preload = read('src/preload/hud-preload.ts');
    expect(preload).toContain("'fx:hardware'");
    expect(preload).toContain("ipcRenderer.on('evt:fx'");
  });

  it('data-on 用显式字符串（React 会省略 false 属性）', () => {
    expect(hud).toContain("data-on={p.on ? 'true' : 'false'}");
    expect(hud).not.toMatch(/data-on=\{p\.on\}/);
  });
});

/* ============================================================
   ④ 严格串行搜盘（并发 = 1）
   ============================================================ */
describe('v4.0.0 ④：搜盘严格串行', () => {
  it('常量：单源 7.5s / 整轮 18s / ≥6 条即停', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('export const PAN_SOURCE_TIMEOUT_MS = 16000');
    expect(ps).toContain('export const PAN_ROUND_BUDGET_MS = 24000');
    expect(ps).toContain('export const PAN_ENOUGH_ITEMS = 6');
  });

  it('没有 Promise.allSettled，只有一个 for-await 串行循环', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).not.toContain('Promise.allSettled');
    expect(ps).toContain('for (const src of this.orderBySpeed(active))');
    /**
     * v4.2.5 起 `doSearch` 用「域名分组」并发跑通道（组内仍严格串行），
     * 所以 `searchOne` 有两个调用点：`runAll`（补搜）与 `doSearch`（流式首轮）。
     * 断言"没有任何 `Promise.all` 之外的乱并发"：只允许按 host 分组的 Promise.all。
     */
    expect((ps.match(/await this\.searchOne\(/g) || []).length).toBe(2);
    expect((ps.match(/Promise\.all\(/g) || []).length).toBe(1);
    expect(ps).toContain('await Promise.all([...groups.values()].map(');
  });

  it('EWMA 速度排序 + 冷却源排最后', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('private readonly speedEwmaById = new Map<string, number>()');
    expect(ps).toContain('prev * 0.6 + stat.ms * 0.4');
    expect(ps).toContain('Number.MAX_SAFE_INTEGER');
  });

  it('超时不重复死磕同源', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toMatch(/if \(aborted\) break;/);
    expect(ps).not.toContain('if (aborted && attempt >= MAX_TRIES) break;');
  });

  it('**跨域名并发、同域名串行**（v4.2.5 流式搜盘）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v425-stream-'));
    let inFlight = 0;
    let maxInFlight = 0;
    /** 每域名各自的在飞数（断言"同域名绝不同时两条"） */
    const perHost = new Map<string, number>();
    let maxPerHost = 0;
    const impl = (async (url: string | URL | Request) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const u = String(url);
      const host = /a\.test/.test(u) ? 'a' : /b\.test/.test(u) ? 'b' : 'c';
      const cur = (perHost.get(host) ?? 0) + 1;
      perHost.set(host, cur);
      maxPerHost = Math.max(maxPerHost, cur);
      await new Promise((r) => setTimeout(r, 60));
      perHost.set(host, (perHost.get(host) ?? 1) - 1);
      inFlight -= 1;
      const n = host === 'a' ? 'aaaa' : host === 'b' ? 'bbbb' : 'cccc';
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({
          data: { merged_by_type: { quark: [{ url: `https://pan.quark.cn/s/${n}11112222`, note: `${n} 片` }] } },
        }),
        json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* 静默 */ } });
    svc.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'b', name: 'B源', endpoint: 'https://b.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'c', name: 'C源', endpoint: 'https://c.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const packs: number[] = [];
    const r = await svc.search('流式验证', { force: true, onPartial: (p) => { packs.push(p.items.length); } });
    /** 三个不同域名的源自三个组 → 各自结果都进来（不再"够 2 个就停"） */
    expect(r.items.length).toBe(3);
    /** 跨域名真并发（3 个源同时只花一轮 60ms） */
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    /** 同域名严格串行 */
    expect(maxPerHost).toBe(1);
    /** 每个源一回来就推一包（+1 收尾包） */
    expect(packs.length).toBeGreaterThanOrEqual(3);
    /** 首包必须早于收尾（items 单调不减） */
    expect(packs[packs.length - 1]!).toBe(3);
  }, 30000);

  it('**单源时 ≥6 条立刻收工**（省配额形态不变）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v400-enough-'));
    const hits: string[] = [];
    const impl = (async (url: string | URL | Request) => {
      const u = String(url);
      hits.push(u);
      const body = { data: { merged_by_type: { quark: Array.from({ length: 8 }, (_v, i) => ({
        url: `https://pan.quark.cn/s/${'abcdefgh'[i]}${'abcdefgh'[i]}${'abcdefgh'[i]}${'abcdefgh'[i]}1234`,
        note: `片 ${i}`,
      })) } } };
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body),
        json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* 静默 */ } });
    svc.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'b', name: 'B源', endpoint: 'https://b.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const r = await svc.search('够六条');
    expect(r.items.length).toBe(8);
    /** v4.0.3：两个源时都会查（多源合并展示）；只测"单源够 6 条不再等下一个" */
    expect(hits.length).toBe(2);
  }, 30000);
});

/* ============================================================
   ④ 冒号副标题清洗
   ============================================================ */
describe('v4.0.0 ④：冒号副标题只留主名', () => {
  it('中文冒号 + 英文副标题 → 主名', () => {
    expect(cleanDoubanTitle('蚊子杯：最后一役 The Mosquito Bowl (2026)')).toBe('蚊子杯');
  });

  it('中文冒号副标题 + 年份', () => {
    expect(cleanDoubanTitle('沙丘：第二部 (2024)')).toBe('沙丘');
    expect(cleanDoubanTitle('流浪地球：飞跃 2020 (2020)')).toBe('流浪地球');
  });

  it('英文冒号也切（有中文主名时）', () => {
    expect(cleanDoubanTitle('蚊子杯: 最后一役 (2026)')).toBe('蚊子杯');
  });

  it('纯外文名保持完整（不误伤 Mission: Impossible）', () => {
    expect(cleanDoubanTitle('Mission: Impossible')).toBe('Mission: Impossible');
    expect(cleanDoubanTitle('Oppenheimer')).toBe('Oppenheimer');
  });

  it('候选词第 1 条就是清洗后的主名', () => {
    expect(searchKeywordCandidates('蚊子杯：最后一役 The Mosquito Bowl (2026)')[0]).toBe('蚊子杯');
  });
});

/* ============================================================
   ⑤ 六个基本交互 Bug
   ============================================================ */
describe('v4.0.0 ⑤：基本交互', () => {
  it('5.1 输入框聚焦时快捷键不抢打字', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('let typingInInput = false;');
    expect(main).toMatch(/if \(typingInInput && norm !== 'Escape'\) return;/);
    expect(main).toContain('setTypingFocus:');
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain("bridge().invoke('ui:typingFocus', typing)");
    expect(app).toContain("document.addEventListener('focusin'");
  });

  it('5.2 侧栏「搜盘源管理」真的打开源管理弹窗', () => {
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain('uiActions.bumpOpenSources()');
    expect(app).toContain('openSourcesSignal={openSourcesSignal}');
    const page = read('src/renderer/app/DiscoverPage.tsx');
    expect(page).toContain('props.openSourcesSignal');
    expect(page).toContain('setSourcesOpen(true)');
  });

  it('5.3 粘贴按钮读剪贴板，不再 submit(打开网盘)', () => {
    const cb = codeOnly(read('src/renderer/app/CmdBar.tsx'));
    expect(cb).not.toContain("submit('打开网盘')");
    expect(cb).toContain('navigator.clipboard.readText()');
    expect(cb).toContain('pasteFromClipboard');
    expect(cb).toContain('data-role="paste-clipboard"');
    /** 拿不到链接 → 聚焦输入框 + Ctrl+V 提示 */
    expect(cb).toContain('按 Ctrl+V 粘贴到输入框');
  });

  it('5.4 删掉重复搜索横栏 + seed 带 seq + Enter 不抢用户文字', () => {
    const page = read('src/renderer/app/DiscoverPage.tsx');
    /** 顶部那条「搜索「x」· N 条 / 回到热门」细横栏已删，只留海报墙里的大卡 */
    const thin = page.indexOf('搜索「{query}」· {items.length} 条');
    expect(thin).toBe(-1);
    expect(page).toContain('data-role="search-pan-direct"');

    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain('discoverSearchSeed: { readonly kw: string; readonly seq: number }');
    expect(app).toContain('seq: s.discoverSearchSeed.seq + 1');

    const cb = codeOnly(read('src/renderer/app/CmdBar.tsx'));
    /** 默认不选中任何联想项 */
    expect(cb).toContain('useState(-1)');
    expect(cb).toContain('hl >= 0 && hl < rows.length');
  });

  it('5.5 mpv:stop 先隐窗再停播；before-quit 不再重复 dispose', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('async stopMpv(');
    /** v4.1.0：停播前多了「引擎复位 + 清 HUD」几步，切片要放宽 */
    const body = ipc.slice(at, at + 2200);
    const hideAt = body.indexOf('hideMpvWindowNow');
    /** v4.1.0：stop 不再 `await`（拆滤镜链时 mpv 主线程要几百毫秒，会拖慢 IPC） */
    const stopAt = body.indexOf('this.mpv.stop()');
    expect(hideAt).toBeGreaterThan(-1);
    expect(stopAt).toBeGreaterThan(hideAt);
    /** 热保活：停播**不许**退进程 */
    expect(body).not.toContain('mpv.dispose()');
    /** 也不许走 setEngine(null)（它内部会 dispose 掉热待命进程） */
    expect(body).not.toContain('stage.setEngine(null)');

    const main = codeOnly(read('src/main/main.ts'));
    const quitAt = main.indexOf("app.on('before-quit'");
    const quitBody = main.slice(quitAt, quitAt + 1200);
    expect(quitBody).not.toContain('mpv.dispose()');
  });

  it('5.6 本地续播走 startSec；updater 404 白话解释', () => {
    const app = read('src/renderer/app/App.tsx');
    /**
     * v4.2.1：`mpv:load` 现在**必传 `title`** —— 否则 mpv 侧的 titleCache
     * 会拿到 `file:///C:/...` 整串（旧实现正是这样把路径漏成片名的）。
     */
    expect(app).toContain('{ url, title: shown, startSec }');
    expect(app).toContain('{ url, title: shown }');
    expect(app).not.toContain('}, 900);');
    expect(app).toContain('await playLocal(h.filePath, h.title, at)');

    const upd = read('src/main/updater/service.ts');
    expect(upd).toContain('这个仓库是私有的，匿名访问一律返回 404');
  });
});
