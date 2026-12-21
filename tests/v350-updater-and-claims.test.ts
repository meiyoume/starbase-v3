/**
 * **v3.5.0 单测**：mpv 脱管根治 + 应用内更新引擎。
 *
 * 全部**零外网**：更新引擎的 fetch / spawn / quit 全部注入，
 * 离线闸门用显式 `offline: true` 断言，不依赖环境变量。
 */
import { existsSync, readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  REPO_NAME, REPO_OWNER,
  UpdateService,
  compareSemver,
  isOfflineMode,
  parseRelease,
  parseSums,
} from '../src/main/updater/service';
import type { UpdateState } from '../src/shared/types';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/* ============================================================
   ① 窗口认领：链式遍历 + 15s 守卫 + 负坐标
   ============================================================ */

describe('① mpv 不再脱管成独立大窗', () => {
  const nw = read('src/main/win32/native-window.ts');
  const sc = read('src/main/stage/stage-coordinator.ts');
  const mpv = read('src/main/stage/mpv-engine.ts');

  it('findWindowsByPid 用 GetTopWindow + GW_HWNDNEXT，不用 EnumWindows 回调', () => {
    expect(nw).toContain("user32.func('GetTopWindow'");
    expect(nw).toContain("user32.func('GetWindow'");
    expect(nw).toContain('GW_HWNDNEXT = 2');
    /** 函数体内不许再注册回调 */
    const at = nw.indexOf('export function findWindowsByPid');
    const body = nw.slice(at, nw.indexOf('/** void* 句柄 → bigint'));
    expect(body).not.toContain('koffi.register(');
    expect(body).not.toContain('EnumWindows(');
  });

  it('窗口认领守卫每 100ms 复查、最长 15 秒', () => {
    expect(sc).toContain('CLAIM_GUARD_MS = 15000');
    expect(sc).toContain('CLAIM_GUARD_GAP_MS = 100');
    expect(sc).toContain('private startClaimGuard()');
    expect(sc).toContain('stopClaimGuard()');
  });

  it('守卫四项条件全满足才停止：句柄尺寸 / 属主链 / 样式 / 几何 ±2px', () => {
    const at = sc.indexOf('private claimGuardOnce()');
    const fn = sc.slice(at, at + 4200);
    expect(fn).toContain('getOwner(h) === this.mainHwnd');
    expect(fn).toContain('WS_EX_TOPMOST');
    expect(fn).toContain('WS_THICKFRAME | WS_CAPTION | WS_MAXIMIZEBOX');
    expect(fn).toContain('<= 2');
  });

  it('起播后挂上守卫；停播 / 切引擎 / 切播立刻取消', () => {
    expect(sc).toMatch(/scheduleBoundsCheck\(\)[\s\S]{0,400}this\.startClaimGuard\(\)/);
    expect(sc).toMatch(/async setEngine\([\s\S]{0,1200}this\.stopClaimGuard\(\)/);
    expect(sc).toMatch(/forgetMpvWindow\(\): void \{[\s\S]{0,300}this\.stopClaimGuard\(\)/);
    expect(sc).toMatch(/async play\([\s\S]{0,1600}this\.stopClaimGuard\(\)/);
  });

  it('play() 每次 load 前都实时重算舞台几何（防二次播放用旧坐标）', () => {
    const at = sc.indexOf('async play(');
    const body = sc.slice(at, at + 1800);
    expect(body).toContain('const fresh = this.targetStagePhysical()');
    expect(body).toContain('this.pendingInitialGeometry = fresh');
    /** 重算必须发生在 load 之前 */
    expect(body.indexOf('this.pendingInitialGeometry = fresh'))
      .toBeLessThan(body.indexOf('this.mpv.load(opts)'));
  });

  it('mpv:stop 会复位 stage 状态（引擎归零 + 忘掉句柄）', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('async stopMpv(');
    const body = ipc.slice(at, at + 1600);
    expect(body).toContain('stage.forgetMpvWindow()');
    /**
     * v4.1.0：`setEngine(null)` 会 `active.stop() + active.dispose()`，
     * 停播路径用它等于把热待命的 mpv 进程杀掉。改用只清引用的
     * `detachActiveEngine()` —— 引擎引用归零、进程保留。
     */
    expect(body).toContain('stage.detachActiveEngine()');
    expect(body).not.toContain('await stage.setEngine(null)');
  });

  it('applyLayerOrder 的首帧摆位用裁剪后的目标矩形', () => {
    expect(sc).toMatch(/const want = this\.fullscreen \? this\.fullscreenPhysical\(\) : \(this\.targetStagePhysical\(\) \?\? this\.videoPhysical\(\)\)/);
  });

  it('safeMpvDip 让开 44px 播放标题栏，safeBoxDip 不让', () => {
    expect(sc).toContain('private safeMpvDip()');
    expect(sc).toContain('private safeBoxDip()');
    const at = sc.indexOf('private safeMpvDip()');
    const body = sc.slice(at, at + 700);
    expect(body).toContain('PLAYER_TITLEBAR_DIP');
    expect(body).toContain('base.top + PLAYER_TITLEBAR_DIP');
    /** safeBoxDip 本身不许加（内嵌视图不需要） */
    const at2 = sc.indexOf('private safeBoxDip()');
    const body2 = sc.slice(at2, at2 + 700);
    expect(body2).not.toContain('PLAYER_TITLEBAR_DIP');
  });

  it('PLAYER_TITLEBAR_DIP = 44 与 CSS 的 --titlebar-h 一致', () => {
    const geo = read('src/main/cctv/embed-geometry.ts');
    expect(geo).toContain('export const PLAYER_TITLEBAR_DIP = 44');
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/--titlebar-h:\s*44px/);
  });

  it('geometryArgs：负坐标原样拼（不出现 +-），显式关掉三种脱管状态', () => {
    const at = mpv.indexOf('private geometryArgs()');
    const body = mpv.slice(at, at + 2600);
    expect(body).toContain('const sx = x >= 0 ? `+${x}` : `${x}`');
    expect(body).toContain('const sy = y >= 0 ? `+${y}` : `${y}`');
    expect(body).not.toMatch(/`--geometry=\$\{size\}\+\$\{x\}\+\$\{y\}`/);
    expect(body).toContain("'--window-maximized=no'");
    /**
     * v3.8.0：`--window-minimized` 改为受 `STARBASE_HIDE_WINDOWS` 控制 ——
     * 静默验收要它对 `yes`（真机上这是**唯一**能让 mpv 窗口不进前台的开关），
     * 日常使用仍必须是 `no`。
     */
    expect(body).toContain("hidden ? '--window-minimized=yes' : '--window-minimized=no'");
    expect(body).toContain("'--ontop=no'");
  });

  it('顶栏粘贴链接起播：先同步挂载 PlayerStage，再 playShareFile', () => {
    const app = read('src/renderer/app/App.tsx');
    /** v4.4.0：runCommand 先 browseShare，单集电影或选集点击后走 playBrowsedEpisode 同步挂载 PlayerStage 再 playShareFile */
    const at = app.indexOf('const playBrowsedEpisode = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 2400);
    const pending = body.indexOf('playbackActions.enterPending(');
    const nav = body.indexOf("uiActions.setNav('quark')");
    const play = body.indexOf("invoke('quark:playShareFile'");
    expect(pending).toBeGreaterThan(-1);
    expect(nav).toBeGreaterThan(pending);
    expect(play).toBeGreaterThan(nav);
  });
});

/* ============================================================
   ② 更新引擎：纯函数
   ============================================================ */

describe('② Semver 比较', () => {
  it('补丁号/次版本号/主版本号单调', () => {
    expect(compareSemver('3.5.1', '3.5.0')).toBe(1);
    expect(compareSemver('3.6.0', '3.5.9')).toBe(1);
    expect(compareSemver('4.0.0', '3.99.99')).toBe(1);
    expect(compareSemver('3.5.0', '3.5.0')).toBe(0);
    expect(compareSemver('3.4.0', '3.5.0')).toBe(-1);
  });

  it('接受 v 前缀与两位数', () => {
    expect(compareSemver('v3.10.0', '3.9.0')).toBe(1);
    expect(compareSemver('v3.5.0', '3.5.0')).toBe(0);
  });

  it('预发布版低于同号正式版', () => {
    expect(compareSemver('3.5.0-beta', '3.5.0')).toBe(-1);
    expect(compareSemver('3.5.0', '3.5.0-beta')).toBe(1);
    expect(compareSemver('3.5.0-beta', '3.5.0-beta')).toBe(0);
  });

  it('解析不出来时判相等（不误报"有更新"）', () => {
    expect(compareSemver('abc', '3.5.0')).toBe(0);
    expect(compareSemver('', '')).toBe(0);
  });
});

describe('② GitHub Release 资产筛选', () => {
  const rel = {
    tag_name: 'v3.5.0',
    name: '星幕影院 V3 · v3.5.0',
    body: '## 更新\n- 修了闪跳\n- 加了更新器',
    html_url: 'https://github.com/meiyoume/starbase-v3/releases/tag/v3.5.0',
    published_at: '2026-12-11T02:00:00Z',
    assets: [
      { name: 'Starbase-v3.5.0-Win-x64-Portable.zip', browser_download_url: 'https://x/portable.zip', size: 160249587 },
      { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/sums.txt', size: 500 },
      { name: 'Starbase-v3.5.0-Win-x64-Setup.exe', browser_download_url: 'https://x/setup.exe', size: 118659226 },
      { name: 'Starbase-v3.5.0-Win-x64-Setup.exe.blockmap', browser_download_url: 'https://x/bm', size: 200 },
    ],
  };

  it('只挑 Setup.exe 与 SHA256SUMS.txt，忽略 Portable/blockmap', () => {
    const r = parseRelease(rel)!;
    expect(r).not.toBeNull();
    expect(r.version).toBe('3.5.0');
    expect(r.setupUrl).toBe('https://x/setup.exe');
    expect(r.setupSize).toBe(118659226);
    expect(r.sumsUrl).toBe('https://x/sums.txt');
    expect(r.pageUrl).toContain('/releases/tag/v3.5.0');
  });

  it('版本号从文件名取，不信 tag（tag 写法可以很随意）', () => {
    const r = parseRelease({ ...rel, tag_name: 'release-build-2026' })!;
    expect(r.version).toBe('3.5.0');
  });

  it('没有 Setup.exe 时仍报出版本，但不给安装包地址（v4.6.9：便携包发布也能检查更新）', () => {
    /** 版本号从 tag 里取 */
    const r = parseRelease({ ...rel, assets: [{ name: 'Starbase-v3.5.0-Win-x64-Portable.zip', browser_download_url: 'https://x/p.zip' }] })!;
    expect(r).not.toBeNull();
    expect(r.version).toBe('3.5.0');
    expect(r.setupUrl).toBe('');
    expect(r.sumsUrl).toBe('');
  });

  it('版本号既不在文件名也不在 tag 里 → null', () => {
    expect(parseRelease({ ...rel, tag_name: 'nightly', assets: [{ name: 'a.zip', browser_download_url: 'https://x/a.zip' }] })).toBeNull();
  });

  it('畸形输入返回 null 而不是抛', () => {
    expect(parseRelease(null)).toBeNull();
    expect(parseRelease({})).toBeNull();
    expect(parseRelease('nope')).toBeNull();
  });

  it('仓库坐标与真实仓一致', () => {
    expect(REPO_OWNER).toBe('meiyoume');
    expect(REPO_NAME).toBe('starbase-v3');
  });
});

describe('② SHA256SUMS 解析', () => {
  const sums = [
    '# Starbase v3.5.0 SHA256',
    '',
    '4d6ef12837e4cf03cd256b153454cb03c04bdeef07199254dae0c53db188cd07  Starbase-v3.5.0-Win-x64-Setup.exe  (113.2 MB)',
    'efafa07a7c629706804528bbfbcde74ba65fc06cf7de871e9f310e9c71a44195  Starbase-v3.5.0-Win-x64-Portable.zip  (152.8 MB)',
  ].join('\n');

  it('按文件名精确取，后缀注释不影响', () => {
    expect(parseSums(sums, 'Starbase-v3.5.0-Win-x64-Setup.exe'))
      .toBe('4d6ef12837e4cf03cd256b153454cb03c04bdeef07199254dae0c53db188cd07');
    expect(parseSums(sums, 'Starbase-v3.5.0-Win-x64-Portable.zip'))
      .toBe('efafa07a7c629706804528bbfbcde74ba65fc06cf7de871e9f310e9c71a44195');
  });

  it('找不到 / 空文本 → null（调用方据此降级）', () => {
    expect(parseSums(sums, 'Starbase-v9.9.9-Win-x64-Setup.exe')).toBeNull();
    expect(parseSums('', 'x')).toBeNull();
    expect(parseSums('not a sums file', 'x')).toBeNull();
  });

  it('忽略注释行与空行', () => {
    expect(parseSums('# only comments\n\n', 'a')).toBeNull();
  });
});

/* ============================================================
   ② 离线闸门：STARBASE_OFFLINE=1 时零网络请求
   ============================================================ */

describe('② 离线模式下更新模块零外网请求', () => {
  it('isOfflineMode 认显式参数与环境变量', () => {
    expect(isOfflineMode(true)).toBe(true);
    expect(isOfflineMode(false)).toBe(false);
    const saved = process.env['STARBASE_OFFLINE'];
    process.env['STARBASE_OFFLINE'] = '1';
    expect(isOfflineMode()).toBe(true);
    if (saved === undefined) delete process.env['STARBASE_OFFLINE'];
    else process.env['STARBASE_OFFLINE'] = saved;
  });

  /** 造一个"只要被调用就失败"的 fetch */
  const explodingFetch = (): typeof fetch => vi.fn(() => {
    throw new Error('离线模式下不该发请求！');
  }) as unknown as typeof fetch;

  const mkState = (): UpdateState => ({
    phase: 'idle', currentVersion: '3.5.0', latestVersion: '', releaseTitle: '',
    releaseNotes: '', releaseUrl: '', publishedAt: '', assetSize: 0,
    downloadedBytes: 0, totalBytes: 0, percent: -1, bytesPerSec: 0,
    message: '', lastCheckedAt: 0,
  });
  void mkState;

  it('check() 在离线时一次 fetch 都不调', async () => {
    const fetchImpl = explodingFetch();
    const svc = new UpdateService({
      currentVersion: '3.5.0',
      updatesDir: join(ROOT, '.tmp-test-updates'),
      offline: true,
      fetchImpl,
    });
    const r = await svc.check();
    expect(r.ok).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(svc.getState().phase).toBe('uptodate');
  });

  it('download() 在离线时直接拒绝（不发请求）', async () => {
    const fetchImpl = explodingFetch();
    const svc = new UpdateService({
      currentVersion: '3.5.0',
      updatesDir: join(ROOT, '.tmp-test-updates'),
      offline: true,
      fetchImpl,
    });
    const r = await svc.download();
    expect(r.ok).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    if (!r.ok) expect(r.error.code).toBe('OFFLINE_BLOCKED');
  });
});

/* ============================================================
   ② 状态机：用自己的假 fetch 走完整流程
   ============================================================ */

function fakeFetch(opts: {
  release?: unknown;
  /** setup 内容（用于算真实 SHA256） */
  setupBody?: Uint8Array;
  sumsText?: string;
  setupStatus?: number;
  releaseStatus?: number;
}): typeof fetch {
  return (async (url: string) => {
    const u = String(url);
    if (u.includes('/releases/latest')) {
      const status = opts.releaseStatus ?? 200;
      return new Response(
        status === 200 ? JSON.stringify(opts.release ?? {}) : 'not found',
        { status, headers: { 'content-type': 'application/json' } },
      );
    }
    if (u.endsWith('SHA256SUMS.txt')) {
      return new Response(opts.sumsText ?? '', { status: 200 });
    }
    /** setup 下载：返回一个 ReadableStream，模拟分块 */
    const body = opts.setupBody ?? new Uint8Array(2048);
    const status = opts.setupStatus ?? 200;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        /** 4 块，每块 1/4 */
        const quarter = Math.ceil(body.length / 4);
        for (let i = 0; i < body.length; i += quarter) c.enqueue(body.slice(i, i + quarter));
        c.close();
      },
    });
    return new Response(stream, {
      status,
      headers: { 'content-length': String(body.length) },
    });
  }) as unknown as typeof fetch;
}

const RELEASE_350 = {
  tag_name: 'v3.5.0',
  name: '星幕影院 V3 · v3.5.0',
  body: '## 更新\n- 修了闪跳',
  html_url: 'https://github.com/meiyoume/starbase-v3/releases/tag/v3.5.0',
  published_at: '2026-12-11T02:00:00Z',
  assets: [
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/SHA256SUMS.txt', size: 400 },
    { name: 'Starbase-v3.5.0-Win-x64-Setup.exe', browser_download_url: 'https://x/setup.exe', size: 2048 },
  ],
};

describe('② 更新状态机', () => {
  const dir = join(ROOT, '.tmp-test-updates');

  it('发现新版本 → phase=available，带体积与日志', async () => {
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: false,
      fetchImpl: fakeFetch({ release: RELEASE_350 }),
    });
    const r = await svc.check();
    expect(r.ok).toBe(true);
    const s = svc.getState();
    expect(s.phase).toBe('available');
    expect(s.latestVersion).toBe('3.5.0');
    expect(s.assetSize).toBe(2048);
    expect(s.releaseNotes).toContain('修了闪跳');
  });

  it('本地版本更高 → phase=uptodate（不误报）', async () => {
    const svc = new UpdateService({
      currentVersion: '3.6.0',
      updatesDir: dir,
      offline: false,
      fetchImpl: fakeFetch({ release: RELEASE_350 }),
    });
    await svc.check();
    expect(svc.getState().phase).toBe('uptodate');
  });

  it('静默检查遇到网络错误**完全静默**（不弹错）', async () => {
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: false,
      fetchImpl: fakeFetch({ release: RELEASE_350, releaseStatus: 500 }),
    });
    const r = await svc.check({ silent: true });
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('uptodate');
    expect(svc.getState().message).toBe('');
  });

  it('手动检查遇到网络错误**如实报错**', async () => {
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: false,
      fetchImpl: fakeFetch({ release: RELEASE_350, releaseStatus: 500 }),
    });
    const r = await svc.check({ silent: false });
    expect(r.ok).toBe(false);
    expect(svc.getState().phase).toBe('error');
    expect(svc.getState().message).toContain('500');
  });

  it('SHA256 不匹配 → 删掉坏包 + 白话错误，绝不进入 downloaded', async () => {
    const body = new TextEncoder().encode('this is not a real installer');
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: false,
      /** 故意给一个错的哈希 */
      fetchImpl: fakeFetch({
        release: { ...RELEASE_350, assets: [
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/SHA256SUMS.txt' },
          { name: 'Starbase-v3.5.0-Win-x64-Setup.exe', browser_download_url: 'https://x/setup.exe', size: body.length },
        ] },
        setupBody: body,
        sumsText: '0000000000000000000000000000000000000000000000000000000000000000  Starbase-v3.5.0-Win-x64-Setup.exe  (0.1 MB)',
      }),
    });
    await svc.check();
    const r = await svc.download();
    expect(r.ok).toBe(false);
    expect(svc.getState().phase).toBe('error');
    expect(svc.getState().message).toContain('校验');
    /**
     * 坏包必须删掉：本用例的目录里**不能**留下这个安装包。
     * （不用 `downloadedSetup()` 判——它会扫整个 updatesDir，
     *   而上面那条"校验通过"的用例已经把同一个文件名写进去了。）
     */
    expect(existsSync(join(dir, 'Starbase-v3.5.0-Win-x64-Setup.exe.part'))).toBe(false);
  });

  it('SHA256 匹配 → downloaded，install() 拉起 Setup 并退出', async () => {
    const body = new TextEncoder().encode('fake installer payload for hash check');
    const { createHash } = await import('node:crypto');
    const good = createHash('sha256').update(body).digest('hex');
    const spawnMock = vi.fn(() => ({ unref: () => { /* */ } }));
    const quitMock = vi.fn();
    const beforeInstall = vi.fn(async () => { /* 清理 */ });

    let clock = 0;
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: false,
      fetchImpl: fakeFetch({
        release: { ...RELEASE_350, assets: [
          { name: 'SHA256SUMS.txt', browser_download_url: 'https://x/SHA256SUMS.txt' },
          { name: 'Starbase-v3.5.0-Win-x64-Setup.exe', browser_download_url: 'https://x/setup.exe', size: body.length },
        ] },
        setupBody: body,
        sumsText: `${good}  Starbase-v3.5.0-Win-x64-Setup.exe  (0.1 MB)`,
      }),
      spawnImpl: spawnMock as never,
      quit: quitMock,
      beforeInstall,
      now: () => { clock += 250; return clock; },
    });
    await svc.check();
    const r = await svc.download();
    expect(r.ok).toBe(true);
    expect(svc.getState().phase).toBe('downloaded');
    expect(svc.getState().percent).toBe(100);
    /** 校验通过的包应该真的落盘 */
    expect(svc.downloadedSetup()).not.toBe('');

    const inst = await svc.install();
    expect(inst.ok).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    /** 参数是本地 exe 路径 + detached */
    const [exe, , opt] = spawnMock.mock.calls[0] as unknown as [string, unknown, { detached?: boolean }];
    expect(String(exe)).toContain('Starbase-v3.5.0-Win-x64-Setup.exe');
    expect(opt.detached).toBe(true);

    /** 退出当前进程是延时的（给安装程序先建好自己） */
    await new Promise((res) => setTimeout(res, 1400));
    expect(quitMock).toHaveBeenCalledTimes(1);
  }, 20000);

  it('没下载就点安装 → 明确拒绝', async () => {
    const svc = new UpdateService({
      currentVersion: '3.4.0',
      updatesDir: dir,
      offline: true,
      fetchImpl: fakeFetch({}),
    });
    const r = await svc.install();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('BAD_INPUT');
  });
});

/* ============================================================
   ③ IPC / 前端接线
   ============================================================ */

describe('③ 更新模块的接线', () => {
  it('IPC 契约里 5 个通道 + evt:updateState 都在', () => {
    const c = read('src/shared/ipc-contract.ts');
    for (const ch of ['updater:check', 'updater:download', 'updater:cancel', 'updater:install', 'updater:state']) {
      expect(c).toContain(`'${ch}'`);
    }
    expect(c).toContain("'evt:updateState'");
  });

  it('preload 白名单同步（通道 + 事件）', () => {
    const p = read('src/preload/index.ts');
    for (const ch of ['updater:check', 'updater:download', 'updater:cancel', 'updater:install', 'updater:state']) {
      expect(p).toContain(`'${ch}'`);
    }
    expect(p).toContain("'evt:updateState'");
  });

  it('主进程注册了全部 updater handler', () => {
    const ipc = read('src/main/ipc.ts');
    for (const ch of ['updater:check', 'updater:download', 'updater:cancel', 'updater:install', 'updater:state']) {
      expect(ipc).toContain(`handle('${ch}'`);
    }
  });

  it('启动 8 秒后静默检查一次；安装前先停引擎 + 落盘进度', () => {
    const m = read('src/main/main.ts');
    expect(m).toMatch(/setTimeout\([\s\S]{0,400},\s*8000\)/);
    expect(m).toContain('check({ silent: true })');
    expect(m).toContain('beforeInstall');
    expect(m).toContain('progress?.flush(');
  });

  it('设置页有完整状态流：检查/下载/取消/安装/手动下载', () => {
    const s = read('src/renderer/app/SettingsPanel.tsx');
    expect(s).toContain("invoke('updater:check'");
    expect(s).toContain("invoke('updater:download'");
    expect(s).toContain("invoke('updater:cancel'");
    expect(s).toContain("invoke('updater:install'");
    expect(s).toContain('data-role="updater"');
    expect(s).toContain('data-role="updater-progress"');
    expect(s).toContain('立即重启并安装');
    expect(s).toContain('立即下载更新');
    expect(s).toContain('检查更新');
    expect(s).toContain('手动下载');
  });

  it('侧栏「设置」有新版本圆点', () => {
    const sb = read('src/renderer/app/Sidebar.tsx');
    expect(sb).toContain('updateReady');
    expect(sb).toContain('data-role="update-dot"');
    expect(sb).toContain('side-dot');
    const css = read('src/renderer/styles.css');
    expect(css).toContain('.side-dot');
    expect(css).toContain('.upd-bar');
  });

  it('App 订阅 evt:updateState 并在挂载时补拉', () => {
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain("b.on('evt:updateState'");
    expect(app).toContain("invoke('updater:state')");
    expect(app).toContain("s.phase === 'available' || s.phase === 'downloaded'");
  });
});
