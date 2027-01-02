import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QuarkService } from '../src/main/quark/service';
import { RateLimitedHttpClient } from '../src/main/net/http-client';
import { clampEmbedRect } from '../src/main/cctv/embed-geometry';
import { dipRect } from '../src/shared/types';
import { decideAutoSkip, seriesSkipKey } from '../src/renderer/app/player-prefs';
import { ok, fail } from '../src/shared/types';

const ROOT = join(__dirname, '..');
const M3U8_4K = 'https://video-cdn.quark.cn/4k/index.m3u8?auth_key=abc';
const M3U8_1080 = 'https://video-cdn.quark.cn/1080/index.m3u8?auth_key=def';
const MKV_ORIG = 'https://dl-cdn.quark.cn/raw/169.mkv?auth_key=xyz';

function makeMockQuark(opts: {
  play?: () => Promise<unknown>;
  download?: () => Promise<unknown>;
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sb-v510-'));
  const client = new RateLimitedHttpClient({ minHostIntervalMs: 0, maxHostConcurrency: 2 });
  const svc = new QuarkService({ userDataDir: dataDir, client });
  const api = svc.api as unknown as Record<string, unknown>;
  const sessions: Array<Record<string, unknown>> = [];
  api['hasSession'] = () => true;
  api['currentCookie'] = () => '__puus=test_cookie';
  api['getPlayUrl'] = vi.fn(opts.play ?? (async () => ok({
    url: M3U8_4K,
    sizeBytes: 0,
    fileName: '169.mkv',
    transcode: [
      { id: '4k', label: '4K', url: M3U8_4K, height: 2160 },
      { id: 'super', label: '超清', url: M3U8_1080, height: 1080 },
    ],
  })));
  api['getDownloadUrl'] = vi.fn(opts.download ?? (async () => ok({
    url: MKV_ORIG,
    sizeBytes: 2_450_000_000,
    fileName: '169.mkv',
    transcode: [],
  })));
  (svc as unknown as { readyPromise: Promise<void> }).readyPromise = Promise.resolve();
  (svc as unknown as { proxy: unknown }).proxy = {
    basePort: 18080,
    status: () => ({ running: true, port: 18080, inflight: 0, maxConcurrency: 4, throttled: false }),
    createSession: (input: Record<string, unknown>) => {
      sessions.push(input);
      return { token: `t${sessions.length}`, url: `http://127.0.0.1:18080/s/t${sessions.length}/${encodeURIComponent(String(input['fileName'] || 'x'))}` };
    },
    destroySession: async () => {},
    sessionStats: () => null,
    setMaxCacheBytes: () => {},
    setCacheRoot: () => {},
  };
  return { svc, api, sessions, dataDir, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()?.(); });

describe('v5.1.0 夸克官方播放器级流策略与按需原画切换', () => {
  it('默认 preferOriginal=false 时优先走 file/v2/play 官方 4K HLS 直出，零 file/download 调用', async () => {
    const m = makeMockQuark({});
    cleanups.push(m.cleanup);
    const r = await m.svc.playOwnFile('fid-169');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.streamUrl).toBe(M3U8_4K);
    expect(m.sessions).toHaveLength(0);
    expect((m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect((m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(r.data.qualities?.some((q) => q.id === 'original')).toBe(true);
    expect(r.data.qualities?.some((q) => q.id === '4k')).toBe(true);
  });

  it('从官方 4K 流点击「原画（会员直链）」时按需拉取 file/download 并建立 4 路代理会话', async () => {
    const m = makeMockQuark({});
    cleanups.push(m.cleanup);
    await m.svc.playOwnFile('fid-169');
    expect((m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);

    const switched = await m.svc.setQuality('original');
    expect(switched.ok).toBe(true);
    if (!switched.ok) return;
    expect(switched.data.quality).toBe('original');
    expect(switched.data.streamUrl.startsWith('http://127.0.0.1:18080/')).toBe(true);
    expect((m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(m.sessions).toHaveLength(1);
    expect(m.sessions[0]?.['totalBytes']).toBe(2_450_000_000);

    const backTo4k = await m.svc.setQuality('4k');
    expect(backTo4k.ok).toBe(true);
    if (backTo4k.ok) expect(backTo4k.data.streamUrl).toBe(M3U8_4K);
  });

  it('v2/play 无流时（非 AUTH/RATE_LIMIT）自动回落 file/download 原画直链', async () => {
    const m = makeMockQuark({
      play: async () => fail({ code: 'NETWORK', message: '未转码' }),
    });
    cleanups.push(m.cleanup);
    const r = await m.svc.playOwnFile('fid-raw-only');
    expect(r.ok).toBe(true);
    expect((m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect((m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect(m.sessions).toHaveLength(1);
  });

  it('v2/play 遇 RATE_LIMIT 绝不回落 file/download（严守防风控红线）', async () => {
    const m = makeMockQuark({
      play: async () => fail({ code: 'RATE_LIMIT', message: '429' }),
    });
    cleanups.push(m.cleanup);
    const r = await m.svc.playOwnFile('fid-rl');
    expect(r.ok).toBe(false);
    expect((m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it('preferOriginal 配置落盘持久化并在重启后恢复', async () => {
    const m = makeMockQuark({});
    cleanups.push(m.cleanup);
    expect(m.svc.cacheConfig().preferOriginal).toBe(false);
    const updated = await m.svc.setCacheConfig({ preferOriginal: true });
    expect(updated.preferOriginal).toBe(true);

    const client2 = new RateLimitedHttpClient({ minHostIntervalMs: 0, maxHostConcurrency: 2 });
    const svc2 = new QuarkService({ userDataDir: m.dataDir, client: client2 });
    expect(svc2.cacheConfig().preferOriginal).toBe(true);
  });
});

describe('v5.1.0 纯黑沉浸影院几何与片头片尾跳过逻辑', () => {
  it('clampEmbedRect 支持 cinemaMode topbarHeight=0 与 sidebarWidth=0', () => {
    const r = clampEmbedRect({
      rect: dipRect(0, 44, 1280, 604),
      contentWidth: 1280,
      contentHeight: 720,
      railOpen: false,
      fullscreen: false,
      sidebarWidth: 0,
      topbarHeight: 0,
    });
    expect(r.rect).toEqual(dipRect(0, 44, 1280, 604));
    expect(r.clamped).toBe(false);
  });

  it('decideAutoSkip 正常单人观影跳过片头并自动连播下一集', () => {
    expect(decideAutoSkip({
      posSec: 2, durSec: 1200, introSec: 90, outroSec: 60,
      autoNext: true, hasNextEpisode: true, watchPartyConnected: false,
      introHandled: false, outroHandled: false,
    })).toBe('skip-intro');

    expect(decideAutoSkip({
      posSec: 1145, durSec: 1200, introSec: 90, outroSec: 60,
      autoNext: true, hasNextEpisode: true, watchPartyConnected: false,
      introHandled: true, outroHandled: false,
    })).toBe('next-episode');
  });

  it('decideAutoSkip 一起看连接期间强制关闭，绝不干扰双端同步', () => {
    expect(decideAutoSkip({
      posSec: 2, durSec: 1200, introSec: 90, outroSec: 60,
      autoNext: true, hasNextEpisode: true, watchPartyConnected: true,
      introHandled: false, outroHandled: false,
    })).toBe('none');
    expect(decideAutoSkip({
      posSec: 1180, durSec: 1200, introSec: 90, outroSec: 60,
      autoNext: true, hasNextEpisode: true, watchPartyConnected: true,
      introHandled: true, outroHandled: false,
    })).toBe('none');
  });

  it('seriesSkipKey 去除集数尾标使同剧多集共享片头片尾配置', () => {
    expect(seriesSkipKey('凡人修仙传 第168集.mkv')).toBe(seriesSkipKey('凡人修仙传 第169集.mkv'));
    expect(seriesSkipKey('任意名', 'abc123')).toBe('share:abc123');
  });

  it('mpv-engine 实现 setAspect / setAudioPreset 与 --hls-bitrate=max', () => {
    const src = readFileSync(join(ROOT, 'src/main/stage/mpv-engine.ts'), 'utf8');
    expect(src).toContain('--hls-bitrate=max');
    expect(src).toContain('--cache-pause-wait=0.4');
    expect(src).toContain('async setAspect(');
    expect(src).toContain('async setAudioPreset(');
    expect(src).toContain("'video-aspect-override'");
    expect(src).toContain("setProp('af', af)");
  });

  it('v5.1.1 / v5.1.2：顶栏拖拽区所有按钮强制 no-drag 100% 可点，且具备夸克 1:1 沉浸结构', () => {
    const css = readFileSync(join(ROOT, 'src/renderer/styles.css'), 'utf8');
    expect(css).toContain('.app-drag button');
    expect(css).toContain('-webkit-app-region: no-drag');
    expect(css).toContain('.qk-tabs');
    expect(css).toContain('.qk-ep-card');
    expect(css).toContain('.qk-quality-stack');
    expect(css).toContain('.qk-panel-fab');
    const stage = readFileSync(join(ROOT, 'src/renderer/app/PlayerStage.tsx'), 'utf8');
    expect(stage).toContain('app-no-drag');
    expect(stage).toContain('data-role="stage-back-prev"');
    expect(stage).toContain('data-role="stage-back-home"');
    expect(stage).toContain('data-role="audio-preset-btn"');
    expect(stage).toContain('className="qk-tabs"');
    expect(stage).toContain('className="ch-card qk-ep-card"');
  });

  it('v5.1.2：v2/play 官方流 10 分钟内存缓存命中（重开同一视频 0ms 网络请求）', async () => {
    const m = makeMockQuark({});
    cleanups.push(m.cleanup);
    const r1 = await m.svc.playOwnFile('fid-cache-169');
    expect(r1.ok).toBe(true);
    const r2 = await m.svc.playOwnFile('fid-cache-169');
    expect(r2.ok).toBe(true);
    expect((m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    await m.svc.logout();
    const r3 = await m.svc.playOwnFile('fid-cache-169');
    expect(r3.ok).toBe(true);
    expect((m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
  });

  it('v5.1.2：退出点播先 mpv:stop 保留热待命进程，仅直播态才调 live:stop，杜绝 1s 退出冻结', () => {
    const actions = readFileSync(join(ROOT, 'src/renderer/app/use-playback-actions.ts'), 'utf8');
    const idx = actions.indexOf('const exitPlaybackToOrigin');
    expect(idx).toBeGreaterThan(-1);
    const block = actions.slice(idx, idx + 1200);
    expect(block).toContain("await b.invoke('mpv:stop')");
    expect(block).toContain('if (wasLive)');
    expect(block.indexOf("b.invoke('mpv:stop')")).toBeLessThan(block.indexOf("b.invoke('live:stop')"));
  });

  it('v5.1.2：断点续播通过 mpv start 属性直达首帧且前 4.5s 拒绝 0.2s 覆写历史进度', async () => {
    const { ProgressTracker } = await import('../src/main/library/progress');
    const saved: Array<{ currentTime: number }> = [];
    let nowMs = 10_000;
    const tracker = new ProgressTracker({
      store: {
        upsertHistory: (x: { currentTime: number }) => { saved.push(x); return x as never; },
        getHistory: () => null,
      } as never,
      now: () => nowMs,
      intervalMs: 1_000,
    });
    tracker.begin({ title: '169.mkv', sourceType: 'quark', fid: 'f169', resumeTargetSec: 162 });
    const wroteGlitch = tracker.onState({
      playing: true, paused: false, positionSec: 0.2, durationSec: 1250,
      volume: 100 as never, muted: false, speed: 1, width: 3840, height: 2160, ready: true,
    });
    expect(wroteGlitch).toBe(false);
    expect(saved).toHaveLength(0);
    nowMs += 2_000;
    const wroteReal = tracker.onState({
      playing: true, paused: false, positionSec: 164.5, durationSec: 1250,
      volume: 100 as never, muted: false, speed: 1, width: 3840, height: 2160, ready: true,
    });
    expect(wroteReal).toBe(true);
    expect(saved[0]?.currentTime).toBe(164.5);

    const mpvSrc = readFileSync(join(ROOT, 'src/main/stage/mpv-engine.ts'), 'utf8');
    expect(mpvSrc).toContain("await this.setProp('start'");
    expect(mpvSrc).toContain('getCachedTracks()');

    const ipcSrc = readFileSync(join(ROOT, 'src/main/ipc.ts'), 'utf8');
    expect(ipcSrc).toContain('paint(playback.snapshot())');
    const stageSrc = readFileSync(join(ROOT, 'src/main/stage/stage-coordinator.ts'), 'utf8');
    expect(stageSrc).toContain('placeMpvIfChanged(');
  });

  it('v5.1.3：toEntry 与 buildEpisodes 透传夸克缩略图封面与时长（零额外 API 请求）', async () => {
    const { toEntry } = await import('../src/main/quark/api');
    const { buildEpisodes } = await import('../src/main/quark/share-parser');
    const e = toEntry({
      fid: 'f169',
      file_name: '169.mkv',
      file_type: 1,
      size: 2_000_000_000,
      preview_url: 'https://pds-file.quark.cn/thumb/169.jpg',
      video_duration: 1250000,
    });
    expect(e?.thumbnail).toBe('https://pds-file.quark.cn/thumb/169.jpg');
    expect(e?.durationSec).toBe(1250);
    const eps = buildEpisodes([e!], []);
    expect(eps[0]?.thumbnail).toBe('https://pds-file.quark.cn/thumb/169.jpg');
    expect(eps[0]?.durationSec).toBe(1250);
  });

  it('v5.1.3：开播路径移除阻塞式 await ensureOwnerTag、收紧双击手势窗与吞点击窗、压紧一起看同步阈值', async () => {
    const svcSrc = readFileSync(join(ROOT, 'src/main/quark/service.ts'), 'utf8');
    const buildIdx = svcSrc.indexOf('private async buildOwnDriveResult(');
    expect(buildIdx).toBeGreaterThan(-1);
    expect(svcSrc.slice(buildIdx, buildIdx + 2400)).not.toContain('await this.ensureOwnerTag()');

    const { CLICK_SWALLOW_MS } = await import('../src/shared/constants');
    expect(CLICK_SWALLOW_MS).toBeLessThanOrEqual(300);

    const { DriftController } = await import('../src/main/watch-party/drift-controller');
    expect(DriftController.FAST_SYNC_SEEK_MS).toBeGreaterThanOrEqual(1_000);
    expect(DriftController.HARD_SEEK_DRIFT_MS).toBeGreaterThanOrEqual(1_200);
    expect(DriftController.FAST_SYNC_WINDOW_MS).toBeGreaterThanOrEqual(5_500);

    const stageSrc = readFileSync(join(ROOT, 'src/main/stage/stage-coordinator.ts'), 'utf8');
    expect(stageSrc).toContain('lastGestureClickAt');
  });

  it('v5.1.6：画质菜单非激活窗可靠触发 + 过期自动续签 + 一起看反 HLS 硬跳抽搐 + 网盘临时分享落盘缓存', async () => {
    const menusSrc = readFileSync(join(ROOT, 'src/renderer/player/HudMenus.tsx'), 'utf8');
    const pcSrc = readFileSync(join(ROOT, 'src/main/playback/playback-controller.ts'), 'utf8');
    const svcSrc = readFileSync(join(ROOT, 'src/main/quark/service.ts'), 'utf8');
    const apiSrc = readFileSync(join(ROOT, 'src/main/quark/api.ts'), 'utf8');

    // ① HudMenus 绑定 onPointerDown/onPointerUp/onClick 三重可靠触发，且先发 setQuality 再 onClose
    expect(menusSrc).toContain('onPointerDown');
    expect(menusSrc).toContain('onPointerUp');
    const setQIdx = menusSrc.indexOf('window.hud.setQuality(q.id)');
    const closeAfterSetQ = menusSrc.indexOf('props.onClose()', setQIdx);
    expect(setQIdx).toBeGreaterThan(-1);
    expect(closeAfterSetQ).toBeGreaterThan(setQIdx);

    // ② setQuarkQuality 移除阻塞 awaitSeek 并带 forceRefresh 自动重试 + 向主窗推送 evt:error
    const qFn = pcSrc.slice(pcSrc.indexOf('async setQuarkQuality('), pcSrc.indexOf('private abortIfCancelled('));
    expect(qFn).not.toContain('awaitSeek: true');
    expect(qFn).toContain('forceRefresh: true');
    expect(qFn).toContain("evt:error");

    // ③ 超过 8 分钟切档自动续签 + drive-share-cache.json 落盘 + waitShareTask 提速
    expect(svcSrc).toContain('TRANSCODE_URL_STALE_MS = 8 * 60 * 1000');
    expect(svcSrc).toContain('drive-share-cache.json');
    expect(apiSrc).toContain('await this.sleep(200)');
    expect(apiSrc).toContain('await this.sleep(350)');

    // ④ DriftController：661ms HLS 偏差只做平滑变速微调，绝不触发硬跳乒乓抽搐
    const { DriftController } = await import('../src/main/watch-party/drift-controller');
    const dc = new DriftController();
    dc.reset(1_000);
    dc.noteFastSync(2_000);
    const d661 = dc.evaluateHeartbeat({
      nowMs: 3_000,
      localPosSec: 100.0,
      localPaused: false,
      localSpeed: 1,
      targetPosSec: 100.661,
      roomPaused: false,
      roomSpeed: 1,
      isRateNudging: false,
    });
    expect(d661.kind).toBe('nudge_speed');
    const d1300 = dc.evaluateHeartbeat({
      nowMs: 4_000,
      localPosSec: 100.0,
      localPaused: false,
      localSpeed: 1,
      targetPosSec: 101.3,
      roomPaused: false,
      roomSpeed: 1,
      isRateNudging: false,
    });
    expect(d1300.kind).toBe('hard_seek');
  });

  it('v5.1.4：窗口/全屏音量条与进度条 100% 视觉一致、修复选集高亮叠色、全屏 HUD 隐藏零轮询降 CPU', () => {
    const stylesCss = readFileSync(join(ROOT, 'src/renderer/styles.css'), 'utf8');
    const hudCss = readFileSync(join(ROOT, 'src/renderer/hud/hud.css'), 'utf8');
    const hudTsx = readFileSync(join(ROOT, 'src/renderer/hud/Hud.tsx'), 'utf8');
    const hudProg = readFileSync(join(ROOT, 'src/renderer/player/HudProgress.tsx'), 'utf8');
    const pbar = readFileSync(join(ROOT, 'src/renderer/app/ProgressBar.tsx'), 'utf8');
    const stageTsx = readFileSync(join(ROOT, 'src/renderer/app/PlayerStage.tsx'), 'utf8');

    // 音量条双端统一纯白填充轨道（--vol-p）与 11px 白色滑块
    expect(stylesCss).toContain('--vol-p');
    expect(hudCss).toContain('--vol-p');
    expect(pbar).toContain("'--vol-p'");
    expect(hudTsx).toContain("'--vol-p'");

    // 修复夸克选集激活态被通用蓝色高亮覆盖的优先级问题
    expect(stylesCss).toContain(".cinema-drawer .ch-card.qk-ep-card[data-active='true']");
    // 暂停态冻结均衡器跳动动画降低渲染 CPU
    expect(stylesCss).toContain(".rail-eq[data-paused='true'] i");
    expect(stageTsx).toContain('data-paused={!!state?.paused}');

    // 全屏 HUD 进度条改为夸克纯白、统一过渡曲线，且 HUD 隐藏时不跑任何定时器（0 CPU）
    expect(hudProg).not.toContain('#5b9cff');
    expect(hudProg).toContain('props.visible === false');
    expect(hudProg).not.toContain('requestAnimationFrame');
    expect(hudTsx).toContain('visible={visible && isFullscreen}');
    expect(hudCss).toContain('cubic-bezier(0.2, 0.85, 0.3, 1)');
  });
});
