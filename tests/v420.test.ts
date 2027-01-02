/**
 * v4.2.0 回归单测（纯离线，0 外网）。
 *
 * 覆盖本轮三大块：
 *   ① 性能减负：状态泵 250ms / App 只收离散字段 / 隐藏 HUD 不推 state /
 *      HUD 按需跑 fxFps / PlayerStage 无定时轮询 / 无重型 CSS 模糊 / memo+useCallback
 *   ② 字幕系统：编码检测与转码 / zip 解包与评分 / 关键词清洗 /
 *      离线硬闸 / 延迟读写 / 夸克同目录字幕自动挂载 / 菜单 UI 四段结构
 *   ③ 海报二进制协议：star://poster 路由 + 渲染层用 URL 而非 base64
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  decodeToUtf8, detectEncoding, extractZipEntry, isStrictUtf8, isSubtitleFileName,
  isZip, listZipEntries, pickBestZipEntry, scoreSubtitleName, subtitleExtOf,
} from '../src/main/subtitle/codec';
import { cleanKeyword, hasCjk, splitQueryYear } from '../src/main/subtitle/service';
import { formatLabel, langLabel, scoreEntry, toCandidate } from '../src/main/subtitle/opensubtitles';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p).replace(/^\uFEFF/, '');
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

/* ============================================================
   ① 性能减负
   ============================================================ */

describe('v4.2.0 ①：状态泵降频 + 渲染隔离', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('状态泵节流是 250ms（4Hz），不再是 100ms', () => {
    expect(ipc).toContain('PUMP_THROTTLE_MS = 250');
    expect(ipc).not.toContain('PUMP_THROTTLE_MS = 100');
  });

  it('both() 对隐藏的 HUD 丢弃 evt:state', () => {
    const at = ipc.indexOf('function both(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 1400);
    expect(body).toContain("evtName('state')");
    expect(body).toContain('isVisible()');
    /** 不可见时必须在 send 之前 return */
    const visIdx = body.indexOf('isVisible()');
    const sendIdx = body.lastIndexOf('ctx.hud.send');
    expect(visIdx).toBeGreaterThan(-1);
    expect(sendIdx).toBeGreaterThan(visIdx);
  });

  it('App.tsx 顶层只按离散字段指纹更新 state（不含 positionSec）', () => {
    const app = codeOnly(read('src/renderer/app/App.tsx'));
    expect(app).toContain("b.on('evt:state', (s) => { playbackActions.applyMpvEvent(s); })");
    const at = app.indexOf('applyMpvEvent(s: PlaybackState)');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1200);
    /** 指纹里必须有这些离散字段 */
    for (const f of ['playing', 'paused', 'ready', 'durationSec', 'volume', 'muted', 'speed']) {
      expect(body).toContain(f);
    }
    /** 指纹的 join 段里不能把 positionSec 算进去 */
    const keyAt = body.indexOf('const key = [');
    expect(keyAt).toBeGreaterThan(-1);
    const keyBlock = body.slice(keyAt, body.indexOf('].join', keyAt) + 8);
    expect(keyBlock).not.toContain('positionSec');
    /** 指纹相同就直接 return，不 setState */
    expect(body).toContain('if (key === lastDiscreteKey) return');
  });

  it('进度面拆成独立组件（LiveProgressStrip）并由它自己订阅 evt:state', () => {
    const strip = codeOnly(read('src/renderer/app/LiveProgressStrip.tsx'));
    expect(strip).toContain("bridge().on('evt:state'");
    /** v5.1.4：用低功耗 10Hz 节流定时器 + 隐藏暂停替代 165Hz rAF 空转，CPU 占用更低 */
    expect(strip).toContain('window.setInterval');
    expect(strip).toContain('document.hidden');
    expect(strip).toContain('memo(');
    /** 外推必须有安全上限，否则暂停后进度会一直往前飘 */
    expect(strip).toContain('MAX_EXTRAPOLATE_MS');
    /** PlayerStage 必须用它，而不是自己算时间 */
    const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    expect(stage).toContain('LiveProgressStrip');
  });

  it('HUD 的 fxFps 轮询只在「可见 + 增强菜单」时启动', () => {
    const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(hud).toContain('active={visible && menu === \'enhance\'}');
    expect(hud).toContain('if (!active) return;');
  });

  it('PlayerStage 里没有任何 setInterval 定时轮询（fx:get / playMeta 都改成事件驱动）', () => {
    const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    expect(stage).not.toContain('setInterval');
  });

  it('Sidebar / CmdBar / EnhancePanel / PosterCard / PanResultList 都上了 memo', () => {
    expect(codeOnly(read('src/renderer/app/Sidebar.tsx'))).toContain('export const Sidebar = memo(function Sidebar');
    expect(codeOnly(read('src/renderer/app/CmdBar.tsx'))).toContain('export const CmdBar = memo(function CmdBar');
    expect(codeOnly(read('src/renderer/app/EnhancePanel.tsx'))).toContain('export const EnhancePanel = memo(function EnhancePanel');
    expect(codeOnly(read('src/renderer/app/DiscoverPage.tsx'))).toContain('const PosterCard = memo(');
    expect(codeOnly(read('src/renderer/app/PanSearch.tsx'))).toContain('export const PanResultList = memo(function PanResultList');
  });

  it('App 传给 memo 子组件的回调都是 useCallback 稳定引用', () => {
    const app = codeOnly(read('src/renderer/app/App.tsx'));
    for (const cb of ['cbOpenLocal', 'cbPanManage', 'cbSidebarWidth', 'cbCmdSubmit', 'cbCmdSearch', 'cbCmdPanDirect']) {
      expect(app).toContain(`const ${cb} = useCallback(`);
    }
    /** 渲染处必须传稳定引用，不能就地写箭头函数 */
    expect(app).toContain('onOpenLocal={cbOpenLocal}');
    expect(app).toContain('onWidthChange={cbSidebarWidth}');
    expect(app).toContain('onSubmit={cbCmdSubmit}');
  });
});

describe('v4.2.0 ①：渲染开销（CSS）', () => {
  const css = read('src/renderer/styles.css');
  const hudCss = read('src/renderer/hud/hud.css');

  it('hero-glow 用 radial-gradient 而不是 filter: blur(90px)', () => {
    const at = css.indexOf('.hero-glow');
    expect(at).toBeGreaterThan(-1);
    const body = css.slice(at, at + 700);
    expect(body).toContain('radial-gradient');
    expect(body).not.toContain('blur(90px)');
  });

  it('海报卡与角标不再用 backdrop-filter', () => {
    /** 只看真实声明：注释里写"已去掉 backdrop-filter"不能被误判 */
    const strip = (s: string): string => s.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(strip(css)).not.toContain('backdrop-filter');
    expect(strip(hudCss)).not.toContain('backdrop-filter');
  });

  it('海报卡容器有 content-visibility: auto + contain-intrinsic-size', () => {
    expect(css).toContain('content-visibility: auto');
    expect(css).toContain('contain-intrinsic-size');
  });
});

/* ============================================================
   ② 字幕系统：编码 / zip / 关键词 / 评分
   ============================================================ */

describe('v4.2.0 ②：字幕编码识别与转码', () => {
  it('UTF-8 严格校验：合法序列通过，非法字节拒绝', () => {
    expect(isStrictUtf8(new Uint8Array([0x61, 0x62, 0x63]))).toBe(true);
    /** 「中」= E4 B8 AD */
    expect(isStrictUtf8(new Uint8Array([0xe4, 0xb8, 0xad]))).toBe(true);
    /** 截断的多字节序列 */
    expect(isStrictUtf8(new Uint8Array([0xe4, 0xb8]))).toBe(false);
    /** 0xFF 永远不会出现在合法 UTF-8 里 */
    expect(isStrictUtf8(new Uint8Array([0x61, 0xff, 0x62]))).toBe(false);
  });

  it('BOM / UTF-16 零字节 / GB 系 都能识别', () => {
    expect(detectEncoding(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toBe('utf-8-bom');
    expect(detectEncoding(new Uint8Array([0xff, 0xfe, 0x41, 0x00]))).toBe('utf-16le');
    expect(detectEncoding(new Uint8Array([0xfe, 0xff, 0x00, 0x41]))).toBe('utf-16be');
    expect(detectEncoding(new TextEncoder().encode('hello'))).toBe('utf-8');
    /** GBK 的「中文」= D6 D0 CE C4，不是合法 UTF-8 */
    expect(detectEncoding(new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]))).toBe('gb18030');
  });

  it('GBK → UTF-8：中文正确还原', () => {
    /** 「你好」GBK = C4 E3 BA C3 */
    const r = decodeToUtf8(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]));
    expect(r.text).toBe('你好');
    expect(r.encoding).toBe('gb18030');
    expect(r.converted).toBe(true);
  });

  it('UTF-16LE → UTF-8：中文与 ASCII 都正确', () => {
    const 你好 = '你好 abc';
    const buf = new Uint8Array(你好.length * 2);
    for (let i = 0; i < 你好.length; i++) {
      const c = 你好.charCodeAt(i);
      buf[i * 2] = c & 0xff;
      buf[i * 2 + 1] = (c >> 8) & 0xff;
    }
    const r = decodeToUtf8(buf);
    expect(r.text).toBe(你好);
    expect(r.encoding).toBe('utf-16le');
    expect(r.converted).toBe(true);
  });

  it('UTF-8 原样返回，不标记为 converted（避免无谓重写）', () => {
    const r = decodeToUtf8(new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n字幕\n'));
    expect(r.converted).toBe(false);
    expect(r.text).toContain('字幕');
  });
});

/** 造一个最小合法 zip（单条 stored 或 deflate） */
function makeZip(entries: readonly { name: string; data: Uint8Array; deflate?: boolean }[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  const enc = new TextEncoder();
  for (const e of entries) {
    const nameB = enc.encode(e.name);
    const method = e.deflate ? 8 : 0;
    const body = e.deflate ? new Uint8Array(deflateRawSync(e.data)) : e.data;
    const crc = 0; // 我们的解析器不校验 CRC，只按长度切；这里留 0
    const lh = new Uint8Array(30 + nameB.length);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(8, method, true);
    dv.setUint32(18, body.length, true);
    dv.setUint32(22, e.data.length, true);
    dv.setUint16(26, nameB.length, true);
    lh.set(nameB, 30);
    locals.push(lh, body);

    const ch = new Uint8Array(46 + nameB.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, nameB.length, true);
    cv.setUint32(42, offset, true);
    cv.setUint32(16, crc, true);
    ch.set(nameB, 46);
    centrals.push(ch);
    offset += lh.length + body.length;
  }
  const cdStart = offset;
  const cdSize = centrals.reduce((a, x) => a + x.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  const parts = [...locals, ...centrals, eocd];
  const total = parts.reduce((a, x) => a + x.length, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) { out.set(part, p); p += part.length; }
  return out;
}

describe('v4.2.0 ②：zip 解包与「最佳字幕」挑选', () => {
  const srt = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n你好\n');

  it('能列出并取出 stored 条目', () => {
    const zip = makeZip([{ name: 'a.srt', data: srt }]);
    expect(isZip(zip)).toBe(true);
    const list = listZipEntries(zip);
    expect(list.map((e) => e.name)).toEqual(['a.srt']);
    const got = extractZipEntry(zip, 'a.srt');
    expect(got).not.toBeNull();
    expect(new TextDecoder().decode(got!)).toContain('你好');
  });

  it('能解 deflate 压缩条目', () => {
    const big = new TextEncoder().encode('1\n00:00:01,000 --> 00:00:02,000\n'.repeat(40) + '终\n');
    const zip = makeZip([{ name: 'b.srt', data: big, deflate: true }]);
    const got = extractZipEntry(zip, 'b.srt');
    expect(got).not.toBeNull();
    expect(got!.length).toBe(big.length);
  });

  it('评分：简体 > 繁体 > 英文；ass/srt 高于 vtt；带片名加分', () => {
    const simp = scoreSubtitleName('Movie.2024.chs.srt', 'Movie.2024');
    const trad = scoreSubtitleName('Movie.2024.cht.srt', 'Movie.2024');
    const eng = scoreSubtitleName('Movie.2024.eng.srt', 'Movie.2024');
    expect(simp).toBeGreaterThan(trad);
    expect(trad).toBeGreaterThan(eng);

    const ass = scoreSubtitleName('Movie.chs.ass');
    const vtt = scoreSubtitleName('Movie.chs.vtt');
    expect(ass).toBeGreaterThan(vtt);

    const withStem = scoreSubtitleName('Movie.2024.chs.ass', 'Movie.2024');
    const noStem = scoreSubtitleName('Other.chs.ass', 'Movie.2024');
    expect(withStem).toBeGreaterThan(noStem);
  });

  it('双语加成最高；垃圾（sample/macOS 元数据/非字幕）被排除', () => {
    const both = scoreSubtitleName('Movie.chs&eng.srt');
    const simp = scoreSubtitleName('Movie.chs.srt');
    expect(both).toBeGreaterThan(simp);
    expect(scoreSubtitleName('__MACOSX/._x.srt')).toBeLessThan(-1e8);
    expect(scoreSubtitleName('readme.txt')).toBeLessThan(-1e8);
    expect(scoreSubtitleName('Movie.sample.srt')).toBeLessThan(0);
  });

  it('pickBestZipEntry 在一堆候选里挑中简体 ass', () => {
    const zip = makeZip([
      { name: 'movie.eng.srt', data: srt },
      { name: 'movie.cht.srt', data: srt },
      { name: 'movie.chs.ass', data: srt },
      { name: '__MACOSX/._movie.chs.ass', data: srt },
    ]);
    const best = pickBestZipEntry(listZipEntries(zip), 'movie');
    expect(best?.name).toBe('movie.chs.ass');
  });

  it('扩展名工具', () => {
    expect(subtitleExtOf('a.SRT')).toBe('.srt');
    expect(subtitleExtOf('noext')).toBe('');
    expect(isSubtitleFileName('x.vtt')).toBe(true);
    expect(isSubtitleFileName('x.mp4')).toBe(false);
  });
});

describe('v4.2.0 ②：关键词清洗', () => {
  it('从长发布名里洗出片名 + 年份', () => {
    expect(cleanKeyword('The.Mosquito.Bowl.2026.2160p.WEB-DL.DDP5.1.H.264-GROUP.mkv'))
      .toBe('The Mosquito Bowl 2026');
  });

  it('剥掉集号（S01E05 / 第3集 / 裸数字）', () => {
    expect(cleanKeyword('Breaking.Bad.S01E05.1080p.mkv')).toBe('Breaking Bad');
    expect(cleanKeyword('繁花 第3集.mp4')).toBe('繁花');
    expect(cleanKeyword('02.mp4', '繁花')).toBe('繁花');
  });

  it('中文片名原样保留', () => {
    expect(cleanKeyword('肖申克的救赎.mkv')).toBe('肖申克的救赎');
  });

  it('splitQueryYear 能拆出年份', () => {
    expect(splitQueryYear('Interstellar 2014')).toEqual({ query: 'Interstellar', year: '2014' });
    expect(splitQueryYear('肖申克的救赎')).toEqual({ query: '肖申克的救赎', year: '' });
  });

  it('hasCjk 判定', () => {
    expect(hasCjk('流浪地球')).toBe(true);
    expect(hasCjk('Interstellar')).toBe(false);
  });
});

describe('v4.2.0 ②：OpenSubtitles 打分与归一', () => {
  it('简体 chi 高于繁体 zht，高于英文', () => {
    const chi = scoreEntry({ SubLanguageID: 'chi', SubFormat: 'srt', SubFileName: 'a.srt' });
    const zht = scoreEntry({ SubLanguageID: 'zht', SubFormat: 'srt', SubFileName: 'b.srt' });
    const eng = scoreEntry({ SubLanguageID: 'eng', SubFormat: 'srt', SubFileName: 'c.srt' });
    expect(chi).toBeGreaterThan(zht);
    expect(zht).toBeGreaterThan(eng);
  });

  it('年份吻合加分、不吻合扣分', () => {
    const ok = scoreEntry({ SubLanguageID: 'chi', MovieYear: '2014', SubFileName: 'x.srt' }, '2014');
    const bad = scoreEntry({ SubLanguageID: 'chi', MovieYear: '2026', SubFileName: 'x.srt' }, '2014');
    expect(ok).toBeGreaterThan(bad);
  });

  it('语言与格式标签归一', () => {
    expect(langLabel('chi')).toBe('简体');
    expect(langLabel('zht')).toBe('繁体');
    expect(langLabel('eng')).toBe('英文');
    expect(formatLabel('', 'x.ass')).toBe('ass');
    expect(formatLabel('srt', 'x')).toBe('srt');
  });

  it('toCandidate：缺 id 或 link 的条目被丢弃', () => {
    expect(toCandidate({ SubFileName: 'x.srt' })).toBeNull();
    const c = toCandidate({
      IDSubtitleFile: '123', SubDownloadLink: 'https://dl.opensubtitles.org/x.gz',
      SubFileName: 'x.chs.srt', SubLanguageID: 'chi', SubFormat: 'srt', SubSize: '1000',
    });
    expect(c).not.toBeNull();
    expect(c!.id).toBe('123');
    expect(c!.lang).toBe('简体');
    expect(c!.source).toBe('OpenSubtitles');
  });
});

describe('v4.2.0 ②：字幕服务与离线硬闸', () => {
  const svc = codeOnly(read('src/main/subtitle/service.ts'));

  it('搜索前检查 STARBASE_OFFLINE，离线时不发请求直接返回', () => {
    expect(svc).toContain('STARBASE_OFFLINE');
    const at = svc.indexOf('export async function searchOnline');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 3000);
    expect(body).toContain('offlineBlocked: true');
    /**
     * 离线分支必须在**任何一个源**开打之前 return。
     * v4.2.3 源从 1 个变 3 个（迅雷 / IMDb 精确 / OpenSubtitles 关键词），
     * 断言改成"早于最早的源调用"，而不是钉死某一个函数名。
     */
    const offIdx = body.indexOf('offlineBlocked: true');
    const callIdx = Math.min(
      ...[body.indexOf('runXunlei('), body.indexOf('runOs('), body.indexOf('runResolve(')]
        .filter((i) => i > 0),
    );
    expect(offIdx).toBeGreaterThan(-1);
    expect(callIdx).toBeGreaterThan(offIdx);
  });

  it('下载前也挡离线', () => {
    const at = svc.indexOf('export async function mountOnline');
    const body = svc.slice(at, at + 700);
    expect(body).toContain('STARBASE_OFFLINE');
    expect(body).toContain('return { error:');
  });

  it('落盘一律 UTF-8、无 BOM', () => {
    expect(svc).toContain("writeFileSync(p, dec.text, 'utf8')");
    expect(svc).not.toContain("'utf8-bom'");
  });

  it('大小上限存在（字幕 16MB / zip 64MB）', () => {
    expect(svc).toContain('MAX_SUBTITLE_BYTES = 16 * 1024 * 1024');
    expect(svc).toContain('MAX_ZIP_BYTES = 64 * 1024 * 1024');
  });

  it('分享包内字幕走独立落盘标签', () => {
    expect(svc).toContain('分享包内');
    expect(svc).toContain('export function prepareBundled');
  });
});

describe('v4.2.0 ②：字幕延迟（sub-delay）', () => {
  const engine = codeOnly(read('src/main/stage/mpv-engine.ts'));

  it('mpv-engine 提供 getSubDelay / setSubDelay，单位秒且夹在 ±600', () => {
    expect(engine).toContain('async getSubDelay()');
    expect(engine).toContain('async setSubDelay(sec: number)');
    expect(engine).toContain("this.getProp('sub-delay')");
    expect(engine).toContain("this.setProp('sub-delay', v)");
    expect(engine).toContain('Math.max(-600, Math.min(600');
  });

  it('IPC 契约里 subtitle:setDelay / getDelay 都在，且 IPC_CHANNELS 同步', () => {
    const contract = read('src/shared/ipc-contract.ts');
    expect(contract).toContain("'subtitle:setDelay': { args: [number]; ret: Result<number> }");
    expect(contract).toContain("'subtitle:getDelay': { args: []; ret: number }");
    for (const ch of ['subtitle:search', 'subtitle:mountOnline', 'subtitle:pickLocal',
      'subtitle:mountPath', 'subtitle:setDelay', 'subtitle:getDelay', 'subtitle:state', 'subtitle:reset']) {
      expect(contract).toContain(`'${ch}'`);
    }
    /** IPC_CHANNELS 数组里也要有（preload 的 assertHandlers 靠它） */
    const arrAt = contract.indexOf('IPC_CHANNELS');
    expect(arrAt).toBeGreaterThan(-1);
    expect(contract.slice(arrAt)).toContain("'subtitle:search'");
  });

  it('HUD preload 白名单包含字幕通道', () => {
    const p = read('src/preload/hud-preload.ts');
    for (const ch of ['subtitle:search', 'subtitle:mountOnline', 'subtitle:pickLocal',
      'subtitle:setDelay', 'subtitle:getDelay', 'subtitle:state']) {
      expect(p).toContain(`'${ch}'`);
    }
  });
});

describe('v4.2.0 ②：夸克同目录外挂字幕自动挂载', () => {
  const q = codeOnly(read('src/main/quark/service.ts'));
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('转存请求里带上同目录字幕 fid', () => {
    expect(q).toContain('wantSubFid');
    expect(q).toContain('ep.subtitleFid');
    /** 字幕必须并进同一次 save（多一个 fid），不能再开一次转存 */
    expect(q).toContain('fids: [...pick.fids, wantSubFid]');
  });

  it('字幕也记账（停播后被一起清掉，不在云端留垃圾）', () => {
    expect(q).toContain('originKey: `${originKey}:sub`');
  });

  it('IPC 在起播成功后后台挂载，且不 await（不阻塞首帧）', () => {
    const at = ipc.indexOf('takeBundledSubtitle');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(Math.max(0, at - 700), at + 1800);
    expect(body).toContain('void (async () => {');
    expect(body).toContain('downloadOwnFile');
    expect(body).toContain('prepareBundled');
    expect(body).toContain('applySubtitleMount');
    /** 不能出现 await takeBundledSubtitle 这种把首帧一起拖住的写法 */
    expect(body).not.toContain('await quark.takeBundledSubtitle');
  });
});

describe('v4.2.0 ②：字幕菜单 UI（窗口态与全屏态统一）', () => {
  const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));

  it('四段结构齐全：已加载轨 / 在线搜 / 本地加载 / 延迟微调', () => {
    expect(hud).toContain('data-role="sub-track"');
    expect(hud).toContain('data-role="sub-off"');
    expect(hud).toContain('data-role="sub-search-toggle"');
    expect(hud).toContain('data-role="sub-pick-local"');
    expect(hud).toContain('data-role="sub-search-input"');
    expect(hud).toContain('data-role="sub-result"');
    expect(hud).toContain('data-role="sub-delay-minus"');
    expect(hud).toContain('data-role="sub-delay-reset"');
    expect(hud).toContain('data-role="sub-delay-plus"');
  });

  it('三档延迟是 −0.5 / 归零(显式 0) / +0.5', () => {
    expect(hud).toContain('setDelayValue(subDelay - 0.5)');
    expect(hud).toContain('setDelayValue(subDelay + 0.5)');
    expect(hud).toContain('setDelayValue(0)');
  });

  it('打开菜单时预填片名并读回延迟', () => {
    expect(hud).toContain('subtitleState()');
    expect(hud).toContain('setSubDelay(s.delaySec)');
    /** 预填用当前片名 */
    expect(hud).toContain('snap?.title');
  });

  it('v4.2.1：窗口态字幕搬进**原生抽屉**（HUD 是 focusable:false，打不了字）', () => {
    const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
    /**
     * v4.2.0 让窗口态也弹 HUD 浮层，前提是"HUD 能收键盘"—— 前提不成立：
     * HUD 是 `focusable: false` 的透明覆盖窗，鼠标点得进、键盘（含中文输入法）
     * 一个键都进不去。v4.2.1 改为窗口态走主窗口自己的原生抽屉。
     */
    expect(stage).toContain("data-menu-btn={props.fullscreen ? 'subtitle' : undefined}");
    expect(stage).toContain('toggleSubtitle(');
    expect(stage).toContain("panel === 'subtitle'");
    expect(stage).toContain("data-panel=\"subtitle\"");
    expect(stage).toContain('<SubtitlePanel');
    /** 抽屉本体四段齐全 + 输入框可聚焦 + 按钮不折行 */
    const panel = codeOnly(read('src/renderer/app/SubtitlePanel.tsx'));
    expect(panel).toContain('data-role="sub-panel-input"');
    expect(panel).toContain('data-role="sub-panel-go"');
    expect(panel).toContain('data-role="sub-panel-local"');
    expect(panel).toContain('data-role="sub-panel-result"');
    expect(panel).toContain('data-role="sub-panel-load"');
    expect(panel).toContain('data-role="sub-panel-delay-minus"');
    expect(panel).toContain('data-role="sub-panel-delay-plus"');
    /** 按钮一律不折行（340px 抽屉里「加载本地」被折成两行是 v4.2.0 的真机问题） */
    expect(read('src/renderer/app/SubtitlePanel.tsx')).toContain("whiteSpace: 'nowrap'");
  });
});

/* ============================================================
   ③ 海报二进制协议
   ============================================================ */

describe('v4.2.0 ③：star://poster 二进制流', () => {
  const main = codeOnly(read('src/main/main.ts'));
  const discover = codeOnly(read('src/main/discover/service.ts'));

  it('main 里注册了 star://poster 分支，返回二进制 + 长缓存', () => {
    expect(main).toContain("u.host === 'poster'");
    expect(main).toContain('posterBytes');
    expect(main).toContain('public, max-age=86400, immutable');
    /** 必须返回字节而不是 base64 字符串 */
    expect(main).toContain('new Response(hit.bytes');
  });

  it('DiscoverService 提供 posterBytes（字节 + mime）', () => {
    expect(discover).toContain('async posterBytes(');
    /**
     * v4.2.1：不再借道 base64 —— 磁盘直接存原始字节（`poster-bin-v3-*.bin`），
     * 读写全 `fs.promises`（旧版 `readFileSync` 在主线程同步读大文本，
     * 40 张就是 40 次同步 IO，正是"刚打开卡一下"的根因）。
     */
    expect(discover).not.toContain("Buffer.from(m[2]!, 'base64')");
    expect(discover).toContain('poster-bin-v${POSTER_BIN_CACHE_VERSION}');
    expect(discover).toContain('await fsp.readFile(');
    expect(discover).toContain('POSTER_BIN_MEM_MAX = 120');
  });

  it('渲染层海报走 star://poster 而不是内联 base64', () => {
    const helper = codeOnly(read('src/renderer/app/poster-src.ts'));
    expect(helper).toContain('star://poster?u=');
    expect(helper).toContain('encodeURIComponent');
    /**
     * ⚠ 不能是 `app://`：项目注册的 scheme 是 `star`。
     * 写成 `app://poster` 会落到 Chromium 默认的 app: 处理上，
     * `fetch` 直接 "Failed to fetch"、`<img>` 直接 onerror（真机踩过）。
     */
    expect(helper).not.toContain("'app://poster");
    /** scheme 必须与 APP_SCHEME 一致 */
    expect(read('src/shared/app-paths.ts')).toContain("APP_SCHEME = 'star'");

    for (const f of ['src/renderer/app/DiscoverPage.tsx', 'src/renderer/app/HistoryPage.tsx']) {
      const src = codeOnly(read(f));
      expect(src).toContain('posterSrc(');
      expect(src).toContain('loading="lazy"');
      expect(src).toContain('decoding="async"');
    }
  });

  it('离线硬闸仍然生效（海报命中缓存不联网，未命中直接失败）', () => {
    /** RateLimitedHttpClient 的离线闸是所有外网请求的唯一入口 */
    const http = codeOnly(read('src/main/net/http-client.ts'));
    expect(http).toContain('OFFLINE_BLOCKED');
    expect(http).toContain('isLoopback');
  });
});

/* ============================================================
   ④ 字幕源结论落档（防止后人"凭感觉"改回死链源）
   ============================================================ */

describe('v4.2.0 ④：在线源选择有实测依据', () => {
  const os = read('src/main/subtitle/opensubtitles.ts');

  it('OpenSubtitles 客户端记录了语言段必须用斜杠（逗号会 400）', () => {
    expect(os).toContain('sublanguageid-chi/zht');
    expect(os).toContain('400');
  });

  it('中文词会全文乱匹配，必须换英文原名（注释里写明真实反例）', () => {
    expect(os).toContain('肖申克的救赎');
    expect(os).toContain('The.Odyssey');
  });

  it('服务里逐条记录了被排除的源与真实原因', () => {
    const svc = read('src/main/subtitle/service.ts');
    /**
     * v4.2.3 重写文件头时保留了全部实测结论，并补上 2.assrt.net 的复测结果。
     * `Turnstile` 换成更准确的 `Cloudflare`（SubHD 那道墙的成因）。
     */
    for (const k of ['SubHD', 'zimuku', 'Cloudflare', 'ECONNRESET', 'ENOTFOUND', 'A4K', '2.assrt.net']) {
      expect(svc).toContain(k);
    }
  });

  it('下载地址白名单校验（只允许 opensubtitles.org）', () => {
    expect(os).toContain('opensubtitles\\.org');
    expect(os).toContain('下载地址不在白名单域');
  });
});
