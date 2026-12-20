import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { decideEngine } from '../src/shared/fx-settings';
import {
  cleanKeyword,
  extractLatinTitle,
  makeRelevanceTarget,
  passesRelevanceGate,
} from '../src/main/subtitle/service';
import {
  normalizeTitle,
  pickBestSuggestion,
  stremioLangLabel,
} from '../src/main/subtitle/imdb';
import { listZipEntries } from '../src/main/subtitle/codec';
import {
  normalizeShareKey,
  shareIdOf,
  shareKeyId,
  splitShareKeyEpisode,
} from '../src/shared/share-link';
import { LibraryStore, type FsLike } from '../src/main/library/store';
import { ProgressTracker } from '../src/main/library/progress';
import { displayPhysical } from '../src/main/win32/geometry';
import { uiActions, uiStore } from '../src/renderer/store/ui-store';

const ROOT = join(__dirname, '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function makeMemFs(): FsLike {
  const files = new Map<string, string>();
  return {
    existsSync: (p) => files.has(p),
    mkdirSync: () => undefined,
    readFileSync: (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error('ENOENT');
      return v;
    },
    writeFileSync: (p, d) => { files.set(p, d); },
    renameSync: (a, b) => {
      const v = files.get(a);
      if (v !== undefined) { files.set(b, v); files.delete(a); }
    },
    unlinkSync: (p) => { files.delete(p); },
  };
}

/** 构造一个最小合法 ZIP（用于验证 flag bit 11 = 0 时按 GB18030 解码中文文件名） */
function buildRawZip(nameBytes: Uint8Array, payload: Uint8Array, utf8Flag = false): Uint8Array {
  const flags = utf8Flag ? 0x0800 : 0x0000;
  const lhLen = 30 + nameBytes.length;
  const cdLen = 46 + nameBytes.length;
  const total = lhLen + payload.length + cdLen + 22;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  // Local File Header
  dv.setUint32(0, 0x04034b50, true);
  dv.setUint16(4, 20, true);
  dv.setUint16(6, flags, true);
  dv.setUint16(8, 0, true);
  dv.setUint32(18, payload.length, true);
  dv.setUint32(22, payload.length, true);
  dv.setUint16(26, nameBytes.length, true);
  buf.set(nameBytes, 30);
  buf.set(payload, lhLen);
  // Central Directory Header
  const cdOff = lhLen + payload.length;
  dv.setUint32(cdOff, 0x02014b50, true);
  dv.setUint16(cdOff + 4, 20, true);
  dv.setUint16(cdOff + 6, 20, true);
  dv.setUint16(cdOff + 8, flags, true);
  dv.setUint16(cdOff + 10, 0, true);
  dv.setUint32(cdOff + 20, payload.length, true);
  dv.setUint32(cdOff + 24, payload.length, true);
  dv.setUint16(cdOff + 28, nameBytes.length, true);
  dv.setUint32(cdOff + 42, 0, true);
  buf.set(nameBytes, cdOff + 46);
  // End of Central Directory
  const eocdOff = cdOff + cdLen;
  dv.setUint32(eocdOff, 0x06054b50, true);
  dv.setUint16(eocdOff + 8, 1, true);
  dv.setUint16(eocdOff + 10, 1, true);
  dv.setUint32(eocdOff + 12, cdLen, true);
  dv.setUint32(eocdOff + 16, cdOff, true);
  return buf;
}

describe('v4.3.1 ①：音画同步、60fps 解锁与补帧管线', () => {
  it('decideEngine：独显 + 60fps 在 4K 上放行 60fps（RIFE 与 MVTools），核显仍受保护', () => {
    const rife4k = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 23.976, width: 3840, height: 2160, drops: 0, hasRife: true, hasVs: true,
    });
    expect(rife4k.engine).toBe('rife');
    expect(rife4k.targetFps).toBe(60);
    expect(rife4k.downgraded).toBe(false);

    const mv4k = decideEngine({
      mode: 'fps60', prefer: 'cpu-mci', tier: 'discrete',
      sourceFps: 23.976, width: 3840, height: 2160, drops: 0, hasRife: false, hasVs: true,
    });
    expect(mv4k.engine).toBe('cpu-mci');
    expect(mv4k.targetFps).toBe(60);
    expect(mv4k.downgraded).toBe(false);

    const integ4kNoVs = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated',
      sourceFps: 23.976, width: 3840, height: 2160, drops: 0, hasRife: true, hasVs: false,
    });
    expect(integ4kNoVs.engine).toBe('gpu-smooth');

    const integ4kVs = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'integrated',
      sourceFps: 23.976, width: 3840, height: 2160, drops: 0, hasRife: true, hasVs: true,
    });
    expect(integ4kVs.targetFps).toBe(48);
    expect(integ4kVs.downgraded).toBe(true);

    const adaptive4k = decideEngine({
      mode: 'adaptive', prefer: 'auto', tier: 'discrete',
      sourceFps: 23.976, width: 3840, height: 2160, drops: 0, hasRife: true, hasVs: true,
    });
    expect(adaptive4k.engine).toBe('rife');
    expect(adaptive4k.targetFps).toBe(48);
  });

  it('VapourSynth 脚本使用精确有理数帧率（24000/1001）、非零 container_fps 兜底与 BT.2020 色彩矩阵', () => {
    const mv = read('assets/vs/starbase_mvtools.vpy');
    const rf = read('assets/vs/starbase_rife.vpy');
    for (const s of [mv, rf]) {
      expect(s).toContain('def _exact_fps_frac');
      expect(s).toContain('24000, 1001');
      expect(s).toContain('container_fps');
      expect(s).toContain('fpsnum=_in_num');
    }
    expect(rf).toContain("'2020ncl'");
    /** v4.5.0：4K 60fps CPU 流场宽从糊的 960 提升至 1600（实测 115.6fps，配合 spline36 不再发糊） */
    expect(mv).toContain('_FLOW_W = 1600');
  });

  it('mpv 与 FxController：hr-seek-framedrop=no、video-sync-max-video-change=1、avsync 监控与杜比视界旁路', () => {
    const mpv = read('src/main/stage/mpv-engine.ts');
    const fx = read('src/main/fx/fx-controller.ts');
    expect(mpv).toContain('--hr-seek-framedrop=no');
    expect(mpv).toContain('--video-sync-max-video-change=1');
    expect(mpv).toContain('absolute+keyframes');
    expect(fx).toContain('vapoursynth=(?:file=)?');
    expect(fx).toContain('dolbyvision');
    expect(fx).toContain('avsync');
    expect(fx).toContain("'display-fps-override': 0");
  });
});

describe('v4.3.1 ②：流代理优先级与夸克字幕 412 修复', () => {
  it('StreamProxy 采用双优先级等待队列、后向 seek 立即中止旧预读与 openEnd 区间放宽', () => {
    const sp = read('src/main/quark/stream-proxy.ts');
    expect(sp).toContain('pumpWaiters');
    expect(sp).toContain('prefetchWaiters');
    expect(sp).toContain('openEnd');
    expect(sp).toContain('got.totalBytes !== s.cache.totalBytes');
  });

  it('QuarkApi.downloadFileBytes 携带 Cookie 与 Origin 避免 412 Precondition Failed', () => {
    const api = read('src/main/quark/api.ts');
    const at = api.indexOf('async downloadFileBytes(');
    expect(at).toBeGreaterThan(-1);
    const body = api.slice(at, at + 1600);
    expect(body).toContain("headers['Cookie'] = this.session.cookie");
    expect(body).toContain("Origin: 'https://pan.quark.cn'");
  });
});

describe('v4.3.1 ③：字幕清洗、相关性门禁、IMDb 年份消歧、ZIP GBK 与多集历史', () => {
  it('cleanKeyword 剥除括号年份时不残留孤立 (，且正确剥除复合画质/编码标签', () => {
    const cleaned = cleanKeyword('戴高乐之战：淬炼时代 (2026)');
    expect(cleaned).not.toContain('(');
    expect(cleaned).not.toContain(')');
    expect(cleaned).toContain('戴高乐之战：淬炼时代');
    expect(cleanKeyword('Whalefall.2026.2160p.WEB-DL.H.265.DDP5.1.Atmos-AMZN')).toBe('Whalefall 2026');
    expect(cleanKeyword('Test.Movie.2025.1080p.iT.H.264.DDP5.1-Qshan')).toBe('Test Movie 2025');
  });

  it('extractLatinTitle 允许高辨识度单词英文片名，并拦截纯噪声短词', () => {
    expect(extractLatinTitle('Wicker 2026')).toBe('Wicker');
    expect(extractLatinTitle('Whalefall 2026')).toBe('Whalefall');
    expect(extractLatinTitle('2160p WEB-DL')).toBe('');
  });

  it('passesRelevanceGate 词边界匹配：拦截 sun 误命中 Sunset，且多词英文名要求核心词覆盖', () => {
    const sunTarget = makeRelevanceTarget('Sun 2026', 'Sun', '2026');
    expect(passesRelevanceGate(sunTarget, ['Sunset.Boulevard.1950.srt']).ok).toBe(false);
    expect(passesRelevanceGate(sunTarget, ['Sun.2026.1080p.WEB-DL.chs.srt']).ok).toBe(true);

    const multi = makeRelevanceTarget('The Whale Fall', 'The Whale Fall', '2026');
    expect(passesRelevanceGate(multi, ['The.Whale.2022.1080p.srt']).ok).toBe(false);
    expect(passesRelevanceGate(multi, ['The.Whale.Fall.2026.1080p.srt']).ok).toBe(true);
  });

  it('IMDb 候选消歧：重音折叠 + 淘汰年份差超过 2 年的陈年同名片', () => {
    expect(normalizeTitle("J'écris l'été")).toBe('j ecris l ete');
    const oldHit = pickBestSuggestion(
      [{ id: 'tt0060001', l: 'Whalefall', y: 1968, qid: 'movie' }],
      'Whalefall',
      '2026',
    );
    expect(oldHit).toBeNull();
    const freshHit = pickBestSuggestion(
      [
        { id: 'tt0060001', l: 'Whalefall', y: 1968, qid: 'movie' },
        { id: 'tt9992026', l: 'Whalefall', y: 2026, qid: 'movie' },
      ],
      'Whalefall',
      '2026',
    );
    expect(freshHit?.imdbId).toBe('tt9992026');
  });

  it('stremioLangLabel 与 xunlei sniffLang 词边界：不把 scifi/Chicago 误判成简体中文', () => {
    expect(stremioLangLabel('eng', 'SciFi.Disc.1080p.srt')).toBe('英文');
    expect(stremioLangLabel('zho', 'Movie.chs.srt')).toBe('简体');
    const xunlei = read('src/main/subtitle/xunlei.ts');
    expect(xunlei).toContain('\\bchi\\b');
    const os = read('src/main/subtitle/opensubtitles.ts');
    expect(os).not.toContain('.replace(/%20/g, \'%2B\')');
  });

  it('ZIP 中文字幕文件名在未置 UTF-8 标志位时按 GB18030 正确解码（不乱码）', () => {
    // 「中文.srt」的 GBK 字节序列：D6 D0 CE C4 2E 73 72 74
    const gbkName = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2e, 0x73, 0x72, 0x74]);
    const zip = buildRawZip(gbkName, new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n你好\n'), false);
    const entries = listZipEntries(zip);
    expect(entries.length).toBe(1);
    expect(entries[0]?.name).toBe('中文.srt');
  });

  it('多集分享历史键保留 #ep=N 区分各集进度，同时可无损剥离用于分享链接解析', () => {
    const key = 'https://pan.quark.cn/s/abc123def456#ep=4';
    expect(splitShareKeyEpisode(key)).toEqual({
      cleanKey: 'https://pan.quark.cn/s/abc123def456',
      episodeIndex: 4,
    });
    expect(shareIdOf(key)).toBe('abc123def456');
    expect(shareKeyId(key)).toBe('abc123def456#ep=4');
    expect(normalizeShareKey('abc123def456#ep=4')).toBe('https://pan.quark.cn/s/abc123def456#ep=4');
    expect(shareKeyId('https://pan.quark.cn/s/abc123def456')).toBe('abc123def456');
  });
});

describe('v4.3.1 ④⑤：进度落盘、150% DPI 偶像素、央视防盲升 4K 与前端修复', () => {
  it('ProgressTracker.flush() 使用 onState 最新采样位置而非 10s 前的陈旧值', () => {
    let clock = 1_000_000;
    const store = new LibraryStore({ userDataDir: '/mem', fs: makeMemFs(), now: () => clock });
    const tracker = new ProgressTracker({ store, now: () => clock });
    tracker.begin({ title: '测试片', sourceType: 'local', filePath: 'D:\\demo.mp4' });
    tracker.onState({
      playing: true, paused: false, ready: true, positionSec: 120, durationSec: 3600,
      width: 1920, height: 1080, volume: 100, muted: false, speed: 1, eof: false, title: '测试片',
    });
    // 只过了 3 秒（未触发 10s 定时保存），立刻停播 flush
    clock += 3000;
    tracker.onState({
      playing: true, paused: false, ready: true, positionSec: 123, durationSec: 3600,
      width: 1920, height: 1080, volume: 100, muted: false, speed: 1, eof: false, title: '测试片',
    });
    tracker.stop('停止播放');
    const saved = store.listHistory()[0];
    expect(saved?.currentTime).toBe(123);
  });

  it('displayPhysical 在 150% DPI 下将 1707×1.5=2561 对齐到偶数 2560', () => {
    const r = displayPhysical({
      bounds: { x: 0, y: 0, width: 1707, height: 960 },
      scaleFactor: 1.5,
    });
    expect(r.width).toBe(2560);
    expect(r.height).toBe(1440);
  });

  it('uiStore.pushToast 无 action 时自动清空旧 toastActionHandler，防误触发陈旧回调', () => {
    let fired = 0;
    uiActions.setToastAction(() => { fired++; });
    uiActions.pushToast('普通提示');
    uiActions.runToastAction();
    expect(fired).toBe(0);
    expect(uiStore.getState().toasts.items[0]?.text).toBe('普通提示');
  });

  it('央视 page-isolator：未登录自动选档跳过 4K（避免盲撞 SVG 锁标）且支持拉黑回退', () => {
    const code = read('dist/cctv/page-isolator.js');
    const fakeDoc = {
      documentElement: { style: { setProperty: () => undefined, removeProperty: () => undefined }, tagName: 'HTML' },
      body: { style: { setProperty: () => undefined, removeProperty: () => undefined }, tagName: 'BODY', innerText: '' },
      head: { appendChild: () => undefined },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute: () => undefined }),
      addEventListener: () => undefined,
    };
    const win: Record<string, unknown> = {
      document: fakeDoc,
      setInterval: () => 0,
      clearInterval: () => undefined,
      setTimeout: () => 0,
      clearTimeout: () => undefined,
      MutationObserver: class { observe() {} disconnect() {} },
      getComputedStyle: () => ({ position: 'static', display: 'block', visibility: 'visible', opacity: '1' }),
    };
    win['window'] = win;
    win['globalThis'] = win;
    const ctx = createContext(win);
    runInContext(code, ctx);
    const sbx = win['__SBX__'] as {
      chooseQuality: (
        list: Array<{ id: string; height: number; requiresLogin: boolean }>,
        loggedIn: boolean,
        excludeIds?: string[],
      ) => { id: string } | null;
      markQualityFailed: (id: string) => void;
    };
    const tiers = [
      { id: '4K', height: 2160, requiresLogin: false },
      { id: '1080P', height: 1080, requiresLogin: false },
      { id: '720P', height: 720, requiresLogin: false },
    ];
    expect(sbx.chooseQuality(tiers, false)?.id).toBe('1080P');
    expect(sbx.chooseQuality(tiers, true)?.id).toBe('4K');
    sbx.markQualityFailed('1080P');
    expect(sbx.chooseQuality(tiers, false)?.id).toBe('720P');
  });

  it('前端关键交互防回归：拖放字幕阻断冒泡、限播卡隐藏原生视图、悬停不覆写时间', () => {
    const ps = read('src/renderer/app/PlayerStage.tsx');
    const app = read('src/renderer/app/App.tsx');
    const live = read('src/renderer/app/LivePage.tsx');
    const strip = read('src/renderer/app/LiveProgressStrip.tsx');
    const bar = read('src/renderer/app/ProgressBar.tsx');
    const cmd = read('src/renderer/app/CmdBar.tsx');

    expect(ps).toContain('e.stopPropagation();');
    expect(app).toContain('/\\.(srt|ass|ssa|vtt|zip)$/i.test(f.name)');
    expect(live).toContain("bridge().invoke('live:hideNow')");
    expect(strip).toContain('c.preview === null && timeRef.current');
    expect(bar).toContain('left: -6,');
    expect(cmd).toContain('posterSrc(r.poster)');
  });
});
