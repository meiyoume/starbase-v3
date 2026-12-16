import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PAN_SOURCES, PAN_CACHE_TTL_MS, PAN_ROUND_BUDGET_MS, PAN_SOURCE_TIMEOUT_MS, PanSearchService,
} from '../src/main/discover/pan-search';
import { DEFAULT_FX_SETTINGS, FX_SCHEMA_VERSION } from '../src/shared/types';
import { migrateFxFromDisk, decideEngine, vfFor } from '../src/shared/fx-settings';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);
const codeOnly = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');

/* ============================================================ */
describe('v4.0.1 ①：搜盘超时回到 16s + 只对 200-OK-0 条换词', () => {
  it('常量：16s 单源 / 24s 整轮 / 30 分钟缓存', () => {
    expect(PAN_SOURCE_TIMEOUT_MS).toBe(16000);
    expect(PAN_ROUND_BUDGET_MS).toBe(24000);
    expect(PAN_CACHE_TTL_MS).toBe(30 * 60 * 1000);
  });

  it('精简词补搜只在**所有源都 ok** 时触发', () => {
    const ps = codeOnly(read('src/main/discover/pan-search.ts'));
    expect(ps).toContain('const allSourcesOk = stats.length > 0 && stats.every((s) => s.ok);');
    expect(ps).toMatch(/if \(!items\.length && allSourcesOk\) \{/);
    /** 有源失败 → 明确记一条"不补搜" */
    expect(ps).toContain('0 条且有源失败（超时/限流/网络）→ 不再补搜');
  });

  it('**源站失败时不发第二个请求**（真实 mock：第一发 500）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v401-nosimp-'));
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      return {
        ok: false, status: 500,
        headers: { get: () => 'application/json' },
        text: async () => '{}', json: async () => ({}),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const r = await svc.search('某部片 第二季');
    expect(r.items).toHaveLength(0);
    /** 5xx 有 1 次重试（同源、秒回），但绝不该出现"精简词"的第二轮（两倍次数） */
    expect(calls).toBeLessThanOrEqual(2);
    expect(r.sources[0]!.ok).toBe(false);
  }, 30000);

  it('**200 OK 且 0 条 → 允许一次精简词补搜**', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v401-simp-'));
    const seen: string[] = [];
    const impl = (async (url: string | URL | Request) => {
      const u = decodeURIComponent(String(url));
      const kw = /kw=([^&]*)/.exec(u)?.[1] ?? '';
      seen.push(kw);
      /** 带空格的完整词 0 条；单核心词才命中 */
      const body = {
        data: {
          merged_by_type: {
            quark: kw.includes(' ')
              ? []
              : [{ url: 'https://pan.quark.cn/s/simplified001', note: '精简词命中' }],
          },
        },
      };
      return {
        ok: true, status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body), json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const r = await svc.search('流浪地球 2160p HDR 国语中字');
    expect(seen.length, `seen=${JSON.stringify(seen)} stats=${JSON.stringify(r.sources)}`).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toContain('流浪地球');
    if (!r.items.length) throw new Error(`empty: seen=${JSON.stringify(seen)} used=${String(r.usedQuery)} stats=${JSON.stringify(r.sources)}`);
    expect(r.usedQuery).toBeTruthy();
  }, 30000);
});

/* ============================================================ */
describe('v4.0.1 ①：30 分钟磁盘缓存（重启秒出）', () => {
  it('成功结果落盘到 discover-cache/pan-cache.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v401-cache-'));
    const impl = (async () => {
      const body = { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/cache12345678', note: '缓存片 4K' }] } } };
      return {
        ok: true, status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body), json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    await svc.search('缓存验证');
    const f = join(dir, 'discover-cache', 'pan-cache.json');
    expect(existsSync(f)).toBe(true);
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Record<string, { at: number; value: { items: unknown[] } }>;
    const entry = Object.values(raw)[0]!;
    expect(entry.value.items.length).toBe(1);
  }, 30000);

  it('**新进程读磁盘缓存 → 一次外网都不打**', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'v401-cache2-'));
    /** 直接写一份合法缓存，模拟"上次搜过、这次刚启动" */
    writeFileSync(join(dir, 'pan-cache.json'), '{}', 'utf8');
    const cacheDir = join(dir, 'discover-cache');
    // 先跑一次让它自己落盘
    const impl = (async () => {
      const body = { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/warm0123456789', note: '热缓存' }] } } };
      return {
        ok: true, status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body), json: async () => body,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc1 = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc1.saveSources([
      ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
      { id: 'a', name: 'A源', endpoint: 'https://a.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    await svc1.search('重启秒出验证');
    expect(existsSync(join(cacheDir, 'pan-cache.json'))).toBe(true);

    /** 第二个实例（模拟重启）：fetch 一调就报错，证明它压根没联网 */
    let netCalls = 0;
    const deadFetch = (async () => { netCalls += 1; throw new Error('不该联网'); }) as unknown as typeof fetch;
    const svc2 = new PanSearchService({ userDataDir: dir, fetchImpl: deadFetch, log: () => { /* */ } });
    const t0 = Date.now();
    const r2 = await svc2.search('重启秒出验证');
    expect(r2.items.length).toBe(1);
    expect(r2.cached).toBe(true);
    expect(netCalls).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1000);
  }, 30000);
});

/* ============================================================ */
describe('v4.0.1 ①：抽屉不再拿超时后的第二候选词硬打', () => {
  it('第一候选全源失败 → flush 后 break', () => {
    const page = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));
    const at = page.indexOf('const runDrawerPan');
    const body = page.slice(at, page.indexOf('const closeDetail', at));
    expect(body).toContain('const allFailed = r.data.sources.length > 0 && r.data.sources.every((s) => !s.ok);');
    expect(body).toContain('if (merged.size === 0 && allFailed) {');
    /** 语义断言：全源失败时先落一次再跳出，绝不换词再打一轮（缩进不锁死） */
    expect(body).toMatch(/if \(merged\.size === 0 && allFailed\) \{\s*flush\(\);\s*break;/);
  });

  it('空态文案说清「源站响应超时，点击重试」', () => {
    const ps = read('src/renderer/app/PanSearch.tsx');
    expect(ps).toContain('源站响应超时，点击重试');
    expect(ps).toContain('anyTimeout');
  });
});

/* ============================================================ */
describe('v4.0.1 ②：首页秒开（IPC 顺序 / SWR / 海报分批）', () => {
  it('main.ts：建壳与 loadURL 分开，loadURL 在 registerIpc 之后', () => {
    const main = codeOnly(read('src/main/main.ts'));
    const shellAt = main.indexOf('function createMainWindow(): BrowserWindow {');
    expect(shellAt).toBeGreaterThan(-1);
    const shellEnd = main.indexOf('async function loadMainWindow(', shellAt);
    const shellBody = main.slice(shellAt, shellEnd);
    expect(shellBody).not.toContain('loadURL(');
    expect(shellBody).toContain('return win;');

    const reg = main.indexOf('registerIpc(ipcCtx);');
    const load = main.indexOf('loadMainWindow(mainWindow);');
    expect(reg).toBeGreaterThan(-1);
    expect(load).toBeGreaterThan(reg);
    /** 建壳也不能再 await（壳是同步的） */
    expect(main).toContain('mainWindow = createMainWindow();');
    /** v4.0.2：HUD 不再在启动路径上 await，改由 reveal() 首屏后 2 秒懒建 */
    expect(main).not.toContain('await hud.create(mainWindow);');
    expect(main).toContain('const ensureHud = (): Promise<boolean> => {');
    /** 首屏走 ui:ready + 1.2s 兜底，两者都只调 reveal 一次（幂等） */
    expect(main).toContain("reveal('ui:ready')");
    expect(main).toContain('setTimeout(() => reveal(');
    expect(main).toContain('1200');
  });

  it('主窗口不吃后台节流（隐藏窗/最小化也满速渲染）', () => {
    const main = codeOnly(read('src/main/main.ts'));
    expect(main).toContain('backgroundThrottling: false,');
  });

  it('discover/service.ts：磁盘旧缓存立刻返回 + 后台刷新', () => {
    const svc = codeOnly(read('src/main/discover/service.ts'));
    expect(svc).toContain('void this.refreshInBackground(key, cat, sort, start);');
    expect(svc).toContain('private async refreshInBackground(');
    /** 过期也照样先返回（不再要求 cacheFresh） */
    const at = svc.indexOf('if (!opts.force) {');
    const body = svc.slice(at, at + 900);
    expect(body).toContain('if (disk && disk.value.length) {');
    expect(body).toContain('const fresh = cacheFresh(disk, this.now());');
  });

  it('图床单独一条快队列（4 路 / 80ms），JSON 队列不动', () => {
    const svc = read('src/main/discover/service.ts');
    expect(svc).toContain('private readonly imgHttp: RateLimitedHttpClient;');
    expect(svc).toMatch(/gapSameHostMs: 80,\s*\n\s*maxConcurrencyPerHost: 4,/);
    expect(svc).toContain('this.imgHttp.request(u,');
    expect(svc).toContain('const POSTER_CONCURRENCY = 8;');
  });

  it('渲染层海报只走 star://poster（v4.2.1：删掉 base64 双倍请求）', () => {
    const page = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));
    /**
     * v4.0.1 那版每批 6 张调 `discover:posters` 拿 base64 → `setPosters`
     * 触发整面墙重渲染；而 `<img>` 又已经指向 `star://poster`，
     * 于是每张海报送两遍。v4.2.1 统一只走自定义协议：
     * Chromium 自己请求/缓存，渲染层一个字节都不收。
     */
    expect(page).toContain('posterSrc(');
    expect(page).not.toContain("invoke('discover:posters'");
    expect(page).not.toContain('setPosters');
  });
});

/* ============================================================ */
describe('v4.0.1 ③：画面增强默认全关 + v3→v4 迁移归零', () => {
  it('DEFAULT_FX_SETTINGS 八项全关', () => {
    expect(DEFAULT_FX_SETTINGS).toMatchObject({
      smoothMotion: 'off',
      engine: 'auto',
      sharpen: 'off',
      scaleQuality: 'eco',
      deband: false,
      colorStyle: 'natural',
      hdrAuto: false,
      fpsOsd: false,
    });
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(5);
    expect(FX_SCHEMA_VERSION).toBe(5);
  });

  it('**旧 v3 配置整份重置**（强烈锐化/影院暖色/60 帧全部归零）', () => {
    const m = migrateFxFromDisk({
      smoothMotion: 'fps60', engine: 'cpu-mci', sharpen: 'strong',
      scaleQuality: 'cinema', deband: true, colorStyle: 'warm',
      hdrAuto: true, fpsOsd: true, schemaVersion: 3,
    });
    expect(m.migrated).toBe(true);
    expect(m.settings.smoothMotion).toBe('off');
    expect(m.settings.sharpen).toBe('off');
    expect(m.settings.scaleQuality).toBe('eco');
    expect(m.settings.deband).toBe(false);
    expect(m.settings.colorStyle).toBe('natural');
    expect(m.settings.hdrAuto).toBe(false);
    expect(m.settings.fpsOsd).toBe(false);
    expect(m.settings.schemaVersion).toBe(5);
  });
});

/* ============================================================ */
describe('v4.0.1 ④：RIFE 运行时接入', () => {
  it('4K 只放行「独显 + 有运行时」；核显一律防抖', () => {
    const integ = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated',
      sourceFps: 24, width: 3840, height: 2160, drops: 0, hasRife: true,
    });
    expect(integ.engine).toBe('gpu-smooth');
    const disc = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 24, width: 3840, height: 2160, drops: 0, hasRife: true,
    });
    expect(disc.engine).toBe('rife');
    /** v4.3.1：独显 + RIFE 用户明选 60fps 时按 60fps 运行（uhd 半分辨率流场） */
    expect(disc.targetFps).toBe(60);
    expect(disc.downgraded).toBe(false);
  });

  it('vf 串只给带帧率的脚本名（参数会 fatal，帧率写文件名）', () => {
    const vf = vfFor('rife', 60, 3840, 2160);
    /** v4.0.2：并发放大（buffered-frames=8 / concurrent-frames=4）是流畅的关键 */
    expect(vf).toBe('vapoursynth=starbase_rife_60.vpy:buffered-frames=8:concurrent-frames=4');
    expect(vfFor('rife', 48, 3840, 2160)).toBe(
      'vapoursynth=starbase_rife_48.vpy:buffered-frames=8:concurrent-frames=4',
    );
    expect(vf).not.toContain('minterpolate');
    expect(vf).not.toContain('rifeFps');
  });

  it('mpv 拿到 VS 环境变量（PATH / PYTHONHOME / PYTHONPATH）', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('function vsExtraEnv()');
    expect(main).toContain('extraEnv: vsExtraEnv()');
    expect(main).toContain('PYTHONHOME: py');
    const eng = read('src/main/stage/mpv-engine.ts');
    expect(eng).toContain('readonly extraEnv?');
    expect(eng).toContain('env: { ...process.env, ...this.opts.extraEnv }');
  });

  it('VS 脚本被复制到 mpv 的 CWD（相对路径才找得到）', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('async function prepareRifeScriptsAsync(');
    /**
     * v4.2.1：**严格懒加载** —— 不再在 `reveal()` 里无条件拷，
     * 而是由 `ensureRifeReady()` 在用户首次真的开补帧时调一次。
     * Phase 2 进一步升级为非阻塞异步 `prepareRifeScriptsAsync`。
     */
    expect(main).toContain('async function ensureRifeReady(');
    expect(main).toMatch(/async function ensureRifeReady\([\s\S]{0,900}?prepareRifeScriptsAsync\(workDir/);
    /** 启动期（reveal）绝不许再碰 RIFE */
    const at = main.indexOf('const reveal = (why: string): void => {');
    expect(at).toBeGreaterThan(-1);
    const revealBody = main.slice(at, at + 1800);
    expect(revealBody).not.toMatch(/prepareRifeScript\(/);
    expect(revealBody).not.toMatch(/detectRifeGpuId\(\)/);
  });

  it('目标帧率写进脚本名（mpv 只在 vf 字符串变化时重建滤镜链）', () => {
    const main = read('src/main/main.ts');
    /** 启动时备好 48/60 两份，切档位时 vf 字符串真的会变 */
    expect(main).toContain('starbase_rife_${fps}.vpy');
    const vpy = read('assets/vs/starbase_rife.vpy');
    /** 脚本自己从文件名取帧率，配置只兜底 */
    expect(vpy).toContain('os.path.splitext(os.path.basename(__file__))');
    expect(vpy).toContain("rsplit('_', 1)");
  });

  it('三件套判据含 librife.dll 与 python/ 布局', () => {
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain("existsSync(join(d, 'librife.dll'))");
    expect(ipc).toContain("existsSync(join(d, 'python', 'VSScript.dll'))");
  });
});
