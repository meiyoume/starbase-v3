/**
 * v4.6.9：电脑版自 v4.6.7 起夸克片源无法播放的根治。
 *
 * 真机 `runtime.log`（v4.6.8，2026-12-21 13:06）原始证据：
 * ```
 * [quark] 文件 1217MB > 100MB，直接走 v2/play（省一次必败）
 * [quark-api] v2/play 就绪：4 档清晰度，默认 4K（4K / 超清 / 高清 / 流畅）
 * [stream] 会话就绪 024.mkv (1276594352 B) → http://127.0.0.1:7003/s/<token>/024.mkv
 * [play] mpv 起播完成（415ms）
 * [fx] 已按当前片源重算补帧链（3840x2160 · 0.0fps）
 * [stage] 窗口认领守卫超时 15s（mpv 迟迟不出首帧）
 * ```
 *
 * 三处根因：
 *  ① 取链：没试过 `file/download` 就凭体积预判跳过它，并把会话记忆钉死；
 *  ② 封装：`v2/play` 的转码流被塞进 `StreamProxy`，还套着原 MKV 的文件名与字节数；
 *  ③ 请求头：转码流直出给 mpv 时没带夸克的 UA / Cookie。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { QuarkService } from '../src/main/quark/service';
import { ok, fail } from '../src/shared/types';
import { fxToProps } from '../src/shared/fx-settings';
import { buildQuarkStreamHeaders, isHlsUrl, pickPlayStream } from '../src/main/quark/play-stream';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

const MKV_URL = 'https://cdn.example.invalid/raw/024.mkv?sign=x';
const M3U8_URL = 'https://hls.example.invalid/v/024/4k/index.m3u8?token=y';
const FMP4_URL = 'https://vod.example.invalid/v/024/4k/index.mp4?token=z';

function makeService(opts: {
  download?: () => Promise<ReturnType<typeof ok> | ReturnType<typeof fail>>;
  play?: () => Promise<ReturnType<typeof ok> | ReturnType<typeof fail>>;
}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'sbx-v469-'));
  const svc = new QuarkService({ userDataDir: dataDir });
  const api = svc.api as unknown as Record<string, unknown>;
  api['hasSession'] = () => true;
  api['getDownloadUrl'] = vi.fn(async () => opts.download?.());
  api['getPlayUrl'] = vi.fn(async () => opts.play?.());
  const sessions: Array<Record<string, unknown>> = [];
  (svc as unknown as { proxy: unknown }).proxy = {
    start: async () => {},
    basePort: 18080,
    status: () => ({ running: true, port: 18080 }),
    createSession: (input: Record<string, unknown>) => {
      sessions.push(input);
      return { token: `t${sessions.length}`, url: `http://127.0.0.1:18080/s/t${sessions.length}/x` };
    },
    destroySession: async () => {},
    stats: () => ({ sessionBytes: 0, totalBytes: 0, maxBytes: 0, chunks: 0, pinnedChunks: 0, speedBps: 0, inflight: 0, hitBytes: 0, servedBytes: 0 }),
  };
  return { svc, api, sessions, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

const made: Array<() => void> = [];
afterEach(() => { while (made.length) made.pop()?.(); });
function make(o: Parameters<typeof makeService>[0]) { const m = makeService(o); made.push(m.cleanup); return m; }

describe('① 取链策略：没撞过 23018 就先走 file/download', () => {
  it('大文件也先试 file/download，不凭体积预判跳过', async () => {
    const m = make({ download: async () => ok({ url: MKV_URL, sizeBytes: 1_276_594_352, fileName: '024.mkv', transcode: [] }) });
    await m.svc.setCacheConfig({ preferOriginal: true });
    const r = await m.svc.playOwnFile('fid-024');
    /** 先请求的是下载直链；播放接口只在后台补拉画质菜单，不参与起播 */
    const order = (m.api['getDownloadUrl'] as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    const playOrder = (m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0] ?? Infinity;
    expect(order).toBeLessThan(playOrder);
    expect(m.sessions).toHaveLength(1);
    expect(m.sessions[0]?.['totalBytes']).toBe(1_276_594_352);
    expect(r.ok && r.data.streamUrl?.startsWith('http://127.0.0.1:18080/')).toBe(true);
  });

  it('file/download 成功时不把会话记忆置为已命中', () => {
    const svc = read('src/main/quark/service.ts');
    const at = svc.indexOf('private async resolveStreamFor');
    const body = svc.slice(at, svc.indexOf('async playResolved', at));
    /** 去掉注释后再断言：预判块（按体积跳过下载接口）必须从代码里消失 */
    const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(svc).not.toContain('QUARK_DOWNLOAD_LIMIT_HINT_BYTES');
    expect(svc).not.toContain('knownSizeBytes');
    expect(code).not.toMatch(/sizeBytes\s*>\s*QUARK_DOWNLOAD/);
    /** 记忆只在真实撞到 23018 之后才置位：置位点前面必须是失败分支，不能紧跟着成功返回 */
    const setAt = code.indexOf('this.downloadSizeLimitHit = true');
    expect(setAt).toBeGreaterThan(-1);
    expect(code.slice(Math.max(0, setAt - 200), setAt)).toMatch(/23018\|file size limit/);
    expect(code.slice(setAt, setAt + 120)).not.toMatch(/return ok\(\{ link: direct\.data, viaPlayApi: true \}\);\s*\}/);
  });

  it('真实命中 23018 后才记忆，之后的大文件直接走 v2/play', async () => {
    let downloadCalls = 0;
    const m = make({
      download: async () => { downloadCalls++; return fail({ code: 'NETWORK', message: '夸克接口返回 400（download file size limit' }); },
      play: async () => ok({ url: FMP4_URL, sizeBytes: 1_276_594_352, fileName: '024.mkv', transcode: [] }),
    });
    await m.svc.setCacheConfig({ preferOriginal: true });
    await m.svc.playOwnFile('fid-a');
    expect(downloadCalls).toBe(1);
    await m.svc.playOwnFile('fid-b');
    expect(downloadCalls).toBe(1);
    expect((m.api['getPlayUrl'] as ReturnType<typeof vi.fn>).mock.calls.length).toBe(2);
  });

  it('预判块消失后，撞 23018 的记忆分支仍在', () => {
    const svc = read('src/main/quark/service.ts');
    const at = svc.indexOf('private async resolveStreamFor');
    const body = svc.slice(at, at + 3200);
    expect(body).toMatch(/if \(this\.downloadSizeLimitHit\) \{[\s\S]{0,300}getPlayUrl/);
    expect(body).toMatch(/23018\|file size limit/);
    expect(body).toMatch(/RATE_LIMIT' \|\| dl\.error\.code === 'AUTH'/);
  });
});

describe('② 建流封装：HLS 直出，fMP4 才进代理', () => {
  it('v2/play 回 HLS 时绝不建 StreamProxy 会话，直出 m3u8 地址', async () => {
    const m = make({
      download: async () => fail({ code: 'NETWORK', message: 'download file size limit' }),
      play: async () => ok({ url: M3U8_URL, sizeBytes: 1_276_594_352, fileName: '024.mkv', transcode: [] }),
    });
    const r = await m.svc.playOwnFile('fid-hls');
    expect(m.sessions).toHaveLength(0);
    expect(r.ok && r.data.streamUrl).toBe(M3U8_URL);
  });

  it('v2/play 回 fMP4 时建会话：后缀规整为 .mp4，totalBytes 传 0', async () => {
    const m = make({
      download: async () => fail({ code: 'NETWORK', message: 'download file size limit' }),
      play: async () => ok({ url: FMP4_URL, sizeBytes: 1_276_594_352, fileName: '024.mkv', transcode: [] }),
    });
    await m.svc.playOwnFile('fid-fmp4');
    expect(m.sessions).toHaveLength(1);
    expect(String(m.sessions[0]?.['fileName'])).toMatch(/\.mp4$/);
    expect(m.sessions[0]?.['totalBytes']).toBe(0);
  });

  it('file/download 的原画直链保持原文件名与真实字节数', async () => {
    const m = make({ download: async () => ok({ url: MKV_URL, sizeBytes: 1_276_594_352, fileName: '024.mkv', transcode: [] }) });
    await m.svc.setCacheConfig({ preferOriginal: true });
    await m.svc.playOwnFile('fid-raw');
    expect(m.sessions).toHaveLength(1);
    expect(m.sessions[0]?.['fileName']).toBe('024.mkv');
    expect(m.sessions[0]?.['totalBytes']).toBe(1_276_594_352);
  });

  it('分享路径与单文件路径共用同一套建流规则', () => {
    const svc = read('src/main/quark/service.ts');
    const share = svc.slice(svc.indexOf('// ---- ⑥ 销毁旧流会话，建新的 ----'));
    expect(share.slice(0, 1800)).toContain('buildStreamDelivery(');
    expect(svc.slice(svc.indexOf('async playOwnFile'), svc.indexOf('private async resolveStreamFor'))).toContain('buildStreamDelivery(');
    expect(svc).not.toMatch(/totalBytes: dl\.data\.link\.sizeBytes/);
    expect(svc).not.toMatch(/totalBytes: dl\.link\.sizeBytes/);
  });
});

describe('③ 请求头：转码流直出时带夸克身份', () => {
  it('User-Agent 与 Referer 走 mpv 原生属性，Cookie 走 header 列表', () => {
    const h = buildQuarkStreamHeaders('__cookie__', 'ua-test');
    expect(h.headers['User-Agent']).toBe('ua-test');
    expect(h.headers['Referer']).toBe('https://pan.quark.cn/');
    expect(h.headers['Cookie']).toBe('__cookie__');
  });

  it('没登录态时不伪造 Cookie', () => {
    const h = buildQuarkStreamHeaders('', 'ua-test');
    expect('Cookie' in h.headers).toBe(false);
  });

  it('playOwnFile 把请求头随结果带回，供 stage.play 透传', async () => {
    const m = make({
      download: async () => fail({ code: 'NETWORK', message: 'download file size limit' }),
      play: async () => ok({ url: M3U8_URL, sizeBytes: 1, fileName: '024.mkv', transcode: [] }),
    });
    (m.api as unknown as { session: unknown }).session = { cookie: '__cookie__', userAgent: 'ua' };
    const r = await m.svc.playOwnFile('fid-h');
    expect(r.ok && r.data.streamHeaders?.['Referer']).toBe('https://pan.quark.cn/');
  });

  it('播放控制器起播与换档都把请求头交给 stage.play', () => {
    const pc = read('src/main/playback/playback-controller.ts');
    expect(pc).toMatch(/stage\.play\(\{\s*url: prep\.streamUrl[^}]*streamHeaders/);
    expect(pc).toMatch(/stage\.play\(\{\s*url: r\.data\.streamUrl[^}]*streamHeaders/);
    expect(pc).not.toMatch(/stage\.play\(\{\s*url: (prep|r\.data)\.streamUrl,\s*(title: prep\.title, )?(\.\.\.\(pos > 0\.5|startSec:)/);
  });
});

describe('④ getPlayUrl：同清晰度 HLS (.m3u8) 优先于 fMP4（v5.1.1 对齐夸克官方轻快播放）', () => {
  it('同一清晰度两种封装都返回时选 HLS (.m3u8)', () => {
    const picked = pickPlayStream([
      { id: 'play:4k', label: '4K', width: 3840, height: 2160, url: FMP4_URL },
      { id: 'play:4k', label: '4K', width: 3840, height: 2160, url: M3U8_URL },
    ]);
    expect(picked?.url).toBe(M3U8_URL);
  });

  it('只有 m3u8 时照用 m3u8', () => {
    const picked = pickPlayStream([{ id: 'play:high', label: '高清', width: 1920, height: 1080, url: M3U8_URL }]);
    expect(picked?.url).toBe(M3U8_URL);
  });

  it('isHlsUrl 认 m3u8 结尾与带查询串', () => {
    expect(isHlsUrl('https://a.invalid/x/index.m3u8')).toBe(true);
    expect(isHlsUrl('https://a.invalid/x/index.m3u8?k=v')).toBe(true);
    expect(isHlsUrl('https://a.invalid/x/index.mp4?k=v')).toBe(false);
  });
});

describe('⑤ fxToProps：开补帧时浮标属性不能丢', () => {
  const fx = { smoothMotion: 'fps60', fpsOsd: true } as never;
  const decision = { smooth: true, targetFps: 60, downgraded: false, reason: '' };

  it('真补帧分支同时输出 vf 与 osd 属性', () => {
    const p = fxToProps(fx, 24, decision, { hasVs: true });
    expect(String(p['vf'])).toContain('starbase_mvtools_60.vpy');
    expect(p['osd-level']).toBe(1);
    expect(p['osd-margin-y']).toBe(46);
  });

  it('补帧关掉时浮标照常输出', () => {
    const p = fxToProps(fx, 24, { smooth: false, targetFps: 0, downgraded: false, reason: '' }, { hasVs: false });
    expect(p['vf']).toBe('');
    expect(p['osd-level']).toBe(1);
  });

  it('浮标关掉时显式清空残留的浮标属性', () => {
    const p = fxToProps({ smoothMotion: 'fps60', fpsOsd: false } as never, 24, decision, { hasVs: true });
    expect(p['osd-level']).toBe(0);
    expect(p['osd-msg1']).toBe('');
    expect('osd-margin-y' in p).toBe(false);
  });
});
