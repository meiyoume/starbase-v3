import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WatchPartyService } from '../src/main/watch-party/service';
import type { WatchPartyMedia } from '../src/shared/watch-party';
import { playbackActions, playbackStore } from '../src/renderer/store/playback-store';
import { extractEpisodeNumber, formatEpisodeTile } from '../src/renderer/player/episode-display';
import type { HudSnapshot } from '../src/shared/ipc-contract';

const ROOT = join(__dirname, '..');
const SERVER_SCRIPT = join(ROOT, 'server', 'watch-together', 'server.mjs');
const SECRET = 'v4615-e2e-secret';
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(pred: () => boolean, timeoutMs = 4500, stepMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await wait(stepMs);
  }
  return pred();
}

describe('v4.6.15 全面缺陷修复（全屏换集同步 / 后入不拉回 00:00 / 缓冲互等防抖 / 选集外观统一）', () => {
  let proc: ChildProcess;
  let serverUrl = '';
  const tempDirs: string[] = [];

  beforeAll(async () => {
    proc = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        SYNC_SECRET: SECRET,
        BARRIER_TIMEOUT_MS: '6000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server.mjs 启动超时')), 6000);
      let buf = '';
      proc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const m = /WATCH_TOGETHER_LISTENING port=(\d+)/.exec(buf);
        if (m?.[1]) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      proc.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server.mjs 提前退出 code=${code}`));
      });
    });
    serverUrl = `ws://127.0.0.1:${port}`;
  }, 10_000);

  afterAll(async () => {
    try { proc?.kill('SIGTERM'); } catch { /* */ }
    await wait(120);
    for (const d of tempDirs) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* */ }
    }
  });

  function makeDir(): string {
    const d = mkdtempSync(join(tmpdir(), 'sb-v4615-'));
    tempDirs.push(d);
    return d;
  }

  it('① 全屏 HUD 切集后 evt:snapshot 同步更新主窗口 playbackStore（退出全屏绝不蹦回旧集）', () => {
    playbackActions.resetAllForTest();
    const eps1 = [
      { fid: 'f1', name: 'S01E001.mp4', sizeBytes: 100 },
      { fid: 'f2', name: 'S01E002.mp4', sizeBytes: 100 },
      { fid: 'f3', name: 'S01E003.mp4', sizeBytes: 100 },
    ];
    playbackActions.setActiveVod({
      title: '凡人修仙传',
      episodes: eps1,
      index: 0,
      shareBrowse: {
        shareId: 'sh1', passcode: '', stoken: 'st', shareTitle: '凡人修仙传',
        pdirFid: 'dirA', crumbs: [{ fid: '0', name: '根目录' }, { fid: 'dirA', name: '001-176' }], folders: [],
      },
    });
    // 模拟全屏 HUD 切到了第 3 集（index=2）并推送 evt:snapshot
    const snap: HudSnapshot = {
      state: {
        ready: true, playing: true, paused: false, fileLoaded: true,
        positionSec: 1, durationSec: 1200, volume: 100, muted: false, speed: 1, width: 3840, height: 2160,
      },
      tracks: [],
      title: '凡人修仙传',
      fullscreen: true,
      menuOpen: false,
      rect: { left: 0, top: 0, width: 1920, height: 1080 } as never,
      engine: 'mpv',
      episodes: eps1,
      epIndex: 2,
      shareBrowse: {
        shareId: 'sh1', passcode: '', stoken: 'st', shareTitle: '凡人修仙传',
        pdirFid: 'dirB', crumbs: [{ fid: '0', name: '根目录' }, { fid: 'dirB', name: '177-205' }], folders: [],
      },
    };
    playbackActions.syncFromHudSnapshot(snap);
    const st = playbackStore.getState();
    expect(st.epIndex).toBe(2);
    expect(st.shareBrowse?.pdirFid).toBe('dirB');
    expect(st.epPending).toBeNull();

    // 已退出播放态时，迟到的 evt:snapshot 不得把播放态复活
    playbackActions.clearPlaybackUi();
    playbackActions.syncFromHudSnapshot(snap);
    expect(playbackStore.getState().playing).toBe(false);
    expect(playbackStore.getState().epIndex).toBe(0);
    playbackActions.resetAllForTest();
  });

  it('② 真实 server.mjs E2E：后入设备打开远端片源时保持 lateJoining，绝不提前退出或把房主拽回 00:00 暂停', async () => {
    const room = 'RoomV4615LateJoin01';
    const ep: WatchPartyMedia = {
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'sh4615A',
      passcode: '',
      pdirFid: 'dir1',
      episodeIndex: 5,
      episodeFid: 'ep-fid-6',
      episodeName: 'S01E006.mp4',
    };

    const hostControls: Array<{ action: string; target: number }> = [];
    const hostPos = 310.0;
    const host = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: hostPos, paused: false, speed: 1 }),
      onRemoteControl: (c) => { hostControls.push({ action: c.action, target: c.targetPositionSec }); },
    });
    const lateControls: Array<{ action: string; target: number }> = [];
    const late = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 0, paused: true, speed: 1 }),
      onRemoteControl: (c) => { lateControls.push({ action: c.action, target: c.targetPositionSec }); },
    });

    try {
      await host.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '房主' });
      host.notifyLocalMedia(ep, { positionSec: hostPos, paused: false, speed: 1 });
      await wait(150);

      // 后入设备加入 → 应进入 lateJoining
      await late.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '后入者' });
      const enteredLate = await waitUntil(() => late.getState().lateJoining === true, 2500);
      expect(enteredLate).toBe(true);

      // 模拟 mpv 加载完远端片源，PlaybackController 调用 notifyLocalMedia(ep, { positionSec: 0, paused: false })
      late.notifyLocalMedia(ep, { positionSec: 0, paused: false, speed: 1 });
      // 修复前：此处 lateJoining 会被误清成 false！修复后必须保持 true
      expect(late.getState().lateJoining).toBe(true);

      // 模拟起播瞬间 mpv 吐出 paused=true, pos=0 触发 notifyLocalControl('pause')：必须被 lateJoining 拦截，绝不广播给房主！
      late.notifyLocalControl('pause', { positionSec: 0, paused: true, speed: 1 });
      await wait(250);
      expect(hostControls.filter((c) => c.action === 'pause')).toHaveLength(0);

      // 首帧就绪后 completeLateJoin 对齐到 ~310s 并退出 lateJoining
      late.notifyLocalPlayerReady();
      expect(late.getState().lateJoining).toBe(false);
      expect(lateControls.some((c) => c.action === 'play' && c.target >= 305)).toBe(true);
    } finally {
      host.leave();
      late.leave();
    }
  }, 15_000);

  it('③ 真实 server.mjs E2E：对方缓冲互等防抖（原地恢复不前跳 + 600ms 稳态恢复 + 6s 冷却杜绝频繁暂停/开始）', async () => {
    const room = 'RoomV4615BufOsc02';
    const ep: WatchPartyMedia = {
      kind: 'quark-share',
      title: '凡人修仙传',
      shareId: 'sh4615B',
      passcode: '',
      pdirFid: 'dir1',
      episodeIndex: 0,
      episodeFid: 'ep-fid-1',
      episodeName: '001.mp4',
    };

    let pcPos = 120.0;
    let pcPaused = false;
    const pcActions: Array<{ action: string; target: number; at: number }> = [];

    const pc = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: pcPos, paused: pcPaused, speed: 1 }),
      onRemoteControl: (c) => {
        pcActions.push({ action: c.action, target: c.targetPositionSec, at: Date.now() });
        if (c.action === 'pause') pcPaused = true;
        if (c.action === 'play') {
          pcPaused = false;
          pcPos = c.targetPositionSec;
        }
      },
    });
    const phone = new WatchPartyService({
      userDataDir: makeDir(),
      log: () => { /* */ },
      onReportPosition: () => ({ positionSec: 120.0, paused: false, speed: 1 }),
    });

    try {
      await pc.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '电脑' });
      await phone.connect({ code: room, serverUrl, serverToken: SECRET, protocol: 'starbase-sync', nick: '手机' });

      pc.notifyLocalMedia(ep, { positionSec: pcPos, paused: false, speed: 1 });
      await waitUntil(() => phone.getState().barrier !== null, 2500);
      phone.notifyLocalMedia(ep, { positionSec: pcPos, paused: true, speed: 1 });
      pc.notifyLocalPlayerReady();
      phone.notifyLocalPlayerReady();
      await waitUntil(() => pc.getState().barrier === null && phone.getState().barrier === null, 3000);
      await wait(450);

      pcActions.length = 0;
      pcPos = 125.0;
      pcPaused = false;

      // 手机持续缓冲：1.8s 防抖后电脑才暂停并锁定在 125.0s
      phone.notifyLocalBuffering(true);
      await wait(900); // 650ms 上报 + 250ms < 1800ms 宽限，此时不应暂停
      expect(pcPaused).toBe(false);

      const paused = await waitUntil(() => pcPaused === true, 3_200);
      expect(paused).toBe(true);
      const pauseRecord = pcActions.find((a) => a.action === 'pause');
      expect(pauseRecord).toBeDefined();

      // 手机 120ms 内抖动一下 false → true：900ms 恢复防抖必须取消恢复，绝不闪烁 play！
      phone.notifyLocalBuffering(false);
      await wait(120);
      phone.notifyLocalBuffering(true);
      await wait(1_000);
      expect(pcPaused).toBe(true);
      expect(pcActions.filter((a) => a.action === 'play')).toHaveLength(0);

      // 手机稳定恢复：900ms 后电脑原地恢复在 ~125.0s（而非向前外推跳到 129s+）
      phone.notifyLocalBuffering(false);
      const resumed = await waitUntil(() => pcPaused === false, 2_500);
      expect(resumed).toBe(true);
      const playRecord = pcActions.find((a) => a.action === 'play');
      expect(playRecord).toBeDefined();
      expect(Math.abs(playRecord!.target - 125.0)).toBeLessThan(0.5);

      // 6s 冷却期内手机再次缓冲：电脑绝不立刻二次暂停形成乒乓振荡
      phone.notifyLocalBuffering(true);
      await wait(2_700);
      expect(pcPaused).toBe(false);
    } finally {
      pc.leave();
      phone.leave();
    }
  }, 20_000);

  it('④ 选集短号提取与片名去噪：网格标号精准、列表可读且全屏/窗口统一', () => {
    expect(extractEpisodeNumber('S01E001.2020.2160p.WEB-DL.H264.AAC.mp4')).toBe('01');
    expect(extractEpisodeNumber('S01E023.2020.2160p.WEB-DL.H264.AAC.mp4')).toBe('23');
    expect(extractEpisodeNumber('177 4K（重置版）.mp4')).toBe('177');
    expect(extractEpisodeNumber('凡人修仙传 第08集 筑基之战 4K HDR.mkv')).toBe('08');

    const t1 = formatEpisodeTile('S01E023.2020.2160p.WEB-DL.H264.AAC.mp4', 22);
    expect(t1.shortBadge).toBe('23');
    expect(t1.cleanName).toBe('第 23 集');

    const t2 = formatEpisodeTile('177 4K（重置版）.mp4', 0);
    expect(t2.shortBadge).toBe('177');
    expect(t2.miniTag).toBe('重置');
    expect(t2.cleanName).toContain('重置版');

    // 全屏切目录只浏览不强播第一集（与窗口右侧抽屉完全一致）
    const hudDir = read('src/renderer/player/use-hud-episodes-dir.ts');
    expect(hudDir).not.toContain('playBrowsedEpisode(0)');

    // 主进程 pushHudSnapshot 同步推主窗口 + App.tsx 订阅 evt:snapshot
    expect(read('src/main/playback/playback-controller.ts')).toContain("this.mainWindow.webContents.send('evt:snapshot', snap)");
    expect(read('src/renderer/app/App.tsx')).toContain("b.on('evt:snapshot'");
    // 窗口右侧抽屉与全屏 HUD 均具备网格/列表切换
    expect(read('src/renderer/player/HudEpisodesMenu.tsx')).toContain('data-role="hud-episodes-view-grid"');
    expect(read('src/renderer/app/PlayerStage.tsx')).toContain('data-role="rail-view-grid"');
  });
});
