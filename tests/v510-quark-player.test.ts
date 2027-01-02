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

  it('v5.1.1：顶栏拖拽区所有按钮强制 no-drag 100% 可点，且具备夸克 1:1 沉浸结构', () => {
    const css = readFileSync(join(ROOT, 'src/renderer/styles.css'), 'utf8');
    expect(css).toContain('.app-drag button');
    expect(css).toContain('-webkit-app-region: no-drag');
    expect(css).toContain('.qk-tabs');
    expect(css).toContain('.qk-ep-card');
    expect(css).toContain('.qk-quality-stack');
    const stage = readFileSync(join(ROOT, 'src/renderer/app/PlayerStage.tsx'), 'utf8');
    expect(stage).toContain('className="app-no-drag flex shrink-0 items-center gap-1"');
    expect(stage).toContain('data-role="stage-back-prev"');
    expect(stage).toContain('data-role="stage-back-home"');
    expect(stage).toContain('data-role="audio-preset-btn"');
    expect(stage).toContain('className="qk-tabs"');
    expect(stage).toContain('className="ch-card qk-ep-card"');
  });
});
