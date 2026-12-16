/**
 * **v4.2.3 回归测试**：在线字幕"全是错片"的根治 + 新源。
 *
 * 覆盖 brief 第三节的四类断言，**全部纯函数/注入式，0 外网、0 窗口**：
 *  ① 迅雷接口 JSON 解析与下载白名单（含 hosts 被屏蔽时的 DNS 兜底）；
 *  ② IMDb Suggest 解析 ttId、剧集 `S01E02` 提取、候选挑选；
 *  ③ **错片拦截硬测试**：《流浪地球》塞 Dragon Ball Z、《肖申克的救赎》塞
 *     The Odyssey 2026 —— 必须 100% 被相关性闸丢弃；
 *  ④ 多源合并中文优先排序 + 离线硬闸（`STARBASE_OFFLINE=1` 时 0 请求）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  XUNLEI_API_HOST, downloadXunlei, isAllowedDownloadUrl, makeBypassLookup, scoreXunlei,
  searchXunlei, toXunleiCandidate, xunleiFormat, xunleiLangLabel,
  type XunleiEntry,
} from '../src/main/subtitle/xunlei';
import {
  coreWords, extractEpisode, imdbNumeric, isChineseLang, isImdbId, normalizeTitle,
  parseStremioJson, parseSuggestJson, pickBestSuggestion, stremioLangLabel, suggestUrl,
  type ImdbSuggestion,
} from '../src/main/subtitle/imdb';
import {
  baseTitle, dedupeCandidates, isDerivativeOrHash, makeRelevanceTarget, passesRelevanceGate,
  searchOnline, sortCandidates, titleInstallment,
} from '../src/main/subtitle/service';
import type { SubtitleCandidate } from '../src/shared/subtitle';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/** 剔掉注释，避免"注释里提到旧实现"被误判 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/**
 * **临时解除离线硬闸**跑一段逻辑。
 *
 * `vitest.config.ts` 里 `env: { STARBASE_OFFLINE: '1' }` 是**全局硬闸**
 * （保证所有单测 0 外连）。本文件里凡是要走"在线分支"的用例
 * （注入假源的 searchOnline）都得先把它摘掉，否则第一行就被拦。
 * 用例本身不发网络 —— 所有源都注入了假实现。
 */
async function withOnline<T>(fn: () => Promise<T>): Promise<T> {
  const saved = process.env['STARBASE_OFFLINE'];
  delete process.env['STARBASE_OFFLINE'];
  try { return await fn(); } finally {
    if (saved === undefined) delete process.env['STARBASE_OFFLINE'];
    else process.env['STARBASE_OFFLINE'] = saved;
  }
}

/* ============================================================
   ① 迅雷接口：解析 / 白名单 / 评分 / 下载
   ============================================================ */

describe('v4.2.3 ①：迅雷字幕接口', () => {
  /** 真实响应里的典型一条（2026-12-13 本机实测摘录） */
  const real: XunleiEntry = {
    gcid: '0A9B5D1F14CF74271E8D17D50D59379F12353F9F',
    cid: '0A9B5D1F14CF74271E8D17D50D59379F12353F9F',
    url: 'https://subtitle.v.geilijiasu.com/0A/9B/0A9B5D1F14CF74271E8D17D50D59379F12353F9F.ass',
    ext: 'ass',
    name: '【流浪地球2】视觉震撼！国产科幻巨制震撼来袭.ass',
    simple_name: '简体[ASS]流浪地球2',
    duration: 10402040,
    languages: ['简体'],
    source: 0,
    score: 0,
    mt: 5,
  };

  it('API 域与实测一致（含 hosts 屏蔽的那台机器）', () => {
    expect(XUNLEI_API_HOST).toBe('api-shoulei-ssl.xunlei.com');
  });

  it('语言标签：简体/繁体/双语/英文', () => {
    expect(xunleiLangLabel(['简体'])).toBe('简体');
    expect(xunleiLangLabel(['繁体'])).toBe('繁体');
    expect(xunleiLangLabel(['简体', '繁体'])).toBe('双语');
    expect(xunleiLangLabel(['英文'])).toBe('英文');
    expect(xunleiLangLabel([])).toBe('未知');
    expect(xunleiLangLabel(undefined)).toBe('未知');
  });

  it('格式：ext 优先，缺失时从文件名推', () => {
    expect(xunleiFormat('ass', 'x.ass')).toBe('ass');
    expect(xunleiFormat('', 'Movie.chs.srt')).toBe('srt');
    expect(xunleiFormat(undefined, 'noext')).toBe('未知');
  });

  it('下载域白名单：只放迅雷字幕 CDN', () => {
    expect(isAllowedDownloadUrl(real.url!)).toBe(true);
    expect(isAllowedDownloadUrl('https://subtitle.v.xunlei.com/a/b.srt')).toBe(true);
    /** 被投毒的地址必须被拒 */
    expect(isAllowedDownloadUrl('https://evil.example.com/x.srt')).toBe(false);
    expect(isAllowedDownloadUrl('http://127.0.0.1/x.srt')).toBe(false);
    expect(isAllowedDownloadUrl('file:///C:/x.srt')).toBe(false);
    expect(isAllowedDownloadUrl('')).toBe(false);
    /** 后缀伪装：`geilijiasu.com.evil.cn` 不能过 */
    expect(isAllowedDownloadUrl('https://geilijiasu.com.evil.cn/x.srt')).toBe(false);
  });

  it('候选归一：中文条目能过，非白名单域被丢弃', () => {
    const c = toXunleiCandidate(real, ['流浪地球2']);
    expect(c).not.toBeNull();
    expect(c!.source).toBe('迅雷字幕');
    expect(c!.lang).toBe('简体');
    expect(c!.format).toBe('ass');
    expect(c!.id.startsWith('xunlei:')).toBe(true);

    const bad = toXunleiCandidate({ ...real, url: 'https://evil.example.com/x.ass' }, ['流浪地球2']);
    expect(bad).toBeNull();
    expect(toXunleiCandidate({ ...real, url: '' }, [])).toBeNull();
    expect(toXunleiCandidate({ ...real, name: '' }, [])).toBeNull();
  });

  it('评分：片名核心词命中 > 未命中；花絮倒扣', () => {
    /**
     * ⚠ `simple_name` 必须**两边都设同一个值**：它由接口按查询词生成，
     * 每条响应都带，不参与打分（见 scoreXunlei 注释）。不控住它，
     * 两个样本的基线就不一样，测出来的差值没有意义。
     */
    const base: XunleiEntry = {
      url: real.url, languages: ['简体'], ext: 'srt', duration: 9_942_400, simple_name: '简体[SRT]',
    };
    const hit = scoreXunlei({ ...base, name: '流浪地球2.The.Wandering.Earth.II.2023.chs.srt' }, ['流浪地球2']);
    const miss = scoreXunlei({ ...base, name: 'Some.Other.Movie.2020.chs.srt' }, ['流浪地球2', 'The Wandering Earth II']);
    expect(hit).toBeGreaterThan(miss);
    const trailer = scoreXunlei({ ...base, name: '流浪地球2.预告片.chs.srt' }, ['流浪地球2']);
    expect(trailer).toBeLessThan(miss);
  });

  it('搜索：注入固定响应，解析 data[] 并按分排序', async () => {
    /**
     * `simple_name` 置空：它由接口按查询词生成、每条都带，
     * 且**不参与打分**。留着它只会让两个样本基线一致而无从比较。
     */
    const body = JSON.stringify({
      code: 0,
      data: [
        { ...real, name: 'A.other.chs.srt', simple_name: '', languages: ['简体'], ext: 'srt' },
        { ...real, name: '流浪地球2.The.Wandering.Earth.II.chs.srt', simple_name: '', languages: ['简体'], ext: 'srt' },
      ],
    });
    const r = await searchXunlei('流浪地球2', {
      wantNames: ['流浪地球2'],
      getImpl: (async () => ({ status: 200, bytes: new TextEncoder().encode(body) })) as never,
    });
    expect(r.stat.ok).toBe(true);
    expect(r.stat.id).toBe('xunlei');
    expect(r.items).toHaveLength(2);
    /** 核心词命中的排在前面 */
    expect(r.items[0]!.title).toContain('流浪地球2');
  });

  it('搜索：结构不对 / 空关键词 / 离线 都不抛异常', async () => {
    const mk = (body: string): typeof searchXunlei => ((_q: string, o = {}) => searchXunlei(_q, {
      ...o,
      getImpl: (async () => ({ status: 200, bytes: new TextEncoder().encode(body) })) as never,
    })) as typeof searchXunlei;

    const noData = await mk('{"code":0}' )('x', {});
    expect(noData.stat.ok).toBe(false);
    expect(noData.items).toEqual([]);

    const notJson = await mk('<html>502</html>')('x', {});
    expect(notJson.stat.ok).toBe(false);
    expect(notJson.stat.error).toContain('JSON');

    const empty = await searchXunlei('   ', {});
    expect(empty.stat.error).toContain('空');

    const off = await searchXunlei('流浪地球2', { offline: true });
    expect(off.stat.ok).toBe(false);
    expect(off.stat.error).toContain('离线');
  });

  it('下载：白名单 + 16MB + gzip 解压', async () => {
    const gz = await import('node:zlib');
    const plain = '1\r\n00:00:01,000 --> 00:00:04,000\r\n你好\r\n';
    const packed = new Uint8Array(gz.gzipSync(Buffer.from(plain, 'utf8')));

    const okr = await downloadXunlei(real.url!, 'x.ass', {
      getImpl: (async () => ({ status: 200, bytes: packed })) as never,
    });
    expect('error' in okr).toBe(false);
    if (!('error' in okr)) {
      expect(okr.bytes.length).toBeGreaterThan(0);
      expect(new TextDecoder().decode(okr.bytes)).toContain('你好');
      expect(okr.name).toBe('x.ass');
    }

    const bad = await downloadXunlei('https://evil.example.com/x.ass', 'x.ass', {
      getImpl: (async () => ({ status: 200, bytes: packed })) as never,
    });
    expect('error' in bad && bad.error).toMatch(/白名单/);
  });

  it('DNS 兜底：getaddrinfo 失败时改问 DNS 服务器（hosts 被写成 0.0.0.0 的那台机器）', async () => {
    const calls: string[] = [];
    const lookup = makeBypassLookup(
      ((h: string, _o: unknown, cb: (e: NodeJS.ErrnoException | null) => void) => {
        calls.push(`lookup:${h}`);
        cb(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      }) as never,
      (async (h: string) => {
        calls.push(`resolve4:${h}`);
        return ['183.192.205.143'];
      }) as never,
    );
    const got = await new Promise<string>((resolve) => {
      lookup('api-shoulei-ssl.xunlei.com', { all: false }, (err, addr) => {
        resolve(err ? `ERR:${err.code}` : String(addr));
      });
    });
    expect(got).toBe('183.192.205.143');
    expect(calls).toContain('lookup:api-shoulei-ssl.xunlei.com');
    expect(calls).toContain('resolve4:api-shoulei-ssl.xunlei.com');
  });

  it('DNS 兜底：getaddrinfo 正常时不去问 DNS 服务器', async () => {
    let resolve4Calls = 0;
    const lookup = makeBypassLookup(
      ((_h: string, _o: unknown, cb: (e: null, a: Array<{ address: string; family: number }>) => void) => {
        cb(null, [{ address: '1.2.3.4', family: 4 }]);
      }) as never,
      (async () => { resolve4Calls++; return ['9.9.9.9']; }) as never,
    );
    const got = await new Promise<string>((resolve) => {
      lookup('other.example.com', { all: false }, (err, addr) => resolve(err ? 'ERR' : String(addr)));
    });
    expect(got).toBe('1.2.3.4');
    expect(resolve4Calls).toBe(0);
  });
});

/* ============================================================
   ② IMDb 精确通道
   ============================================================ */

describe('v4.2.3 ②：IMDb Suggest 与精确 ID', () => {
  const suggestions: ImdbSuggestion[] = [
    { id: 'tt0816692', l: 'Interstellar', y: 2014, q: 'feature' },
    { id: 'tt4172224', l: "Interstellar: Nolan's Odyssey", y: 2014, q: 'tvMovie' },
    { id: 'tt26699362', l: 'Interstellar Ella', y: 2022, q: 'tvSeries' },
  ];

  it('ttId 校验与数字提取', () => {
    expect(isImdbId('tt0111161')).toBe(true);
    expect(isImdbId('tt0816692')).toBe(true);
    expect(isImdbId('0111161')).toBe(false);
    expect(isImdbId('tt12')).toBe(false);
    expect(imdbNumeric('tt0111161')).toBe('0111161');
    expect(imdbNumeric('0111161')).toBe('0111161');
  });

  it('Suggest URL：首字母小写；纯中文不给', () => {
    expect(suggestUrl('Interstellar')).toBe('https://v3.sg.media-imdb.com/suggestion/i/Interstellar.json');
    expect(suggestUrl('The Shawshank Redemption')).toContain('/suggestion/t/The%20Shawshank%20Redemption.json');
    expect(suggestUrl('流浪地球2')).toBe('');
    expect(suggestUrl('')).toBe('');
  });

  it('核心词：剔除停用词与年份', () => {
    expect(coreWords('The Shawshank Redemption')).toEqual(['shawshank', 'redemption']);
    expect(coreWords('The.Wandering.Earth.II.2023')).toEqual(['wandering', 'earth', 'ii']);
    expect(normalizeTitle('  The   Shawshank  ')).toBe('the shawshank');
  });

  it('剧集标记：S01E02 / 1x02 / 第3季第5集', () => {
    expect(extractEpisode('Show.S01E02.1080p.mkv')).toEqual({ season: 1, episode: 2 });
    expect(extractEpisode('Show.1x02.mkv')).toEqual({ season: 1, episode: 2 });
    expect(extractEpisode('剧名 第3季 第5集.mp4')).toEqual({ season: 3, episode: 5 });
    expect(extractEpisode('Movie.2023.1080p.mkv')).toBeNull();
  });

  it('挑选候选：同类同名的 feature 胜出，衍生片被淘汰', () => {
    const hit = pickBestSuggestion(suggestions, 'Interstellar', '2014');
    expect(hit?.imdbId).toBe('tt0816692');
    expect(hit?.year).toBe('2014');
  });

  it('挑选候选：年份差 > 2 的淘汰（同名重拍片）', () => {
    const list: ImdbSuggestion[] = [
      { id: 'tt1111111', l: 'The Wandering Earth', y: 2023, q: 'feature' },
      { id: 'tt2222222', l: 'The Wandering Earth', y: 2019, q: 'feature' },
    ];
    const hit = pickBestSuggestion(list, 'The Wandering Earth', '2019');
    expect(hit?.imdbId).toBe('tt2222222');
  });

  it('挑选候选：完全无关的片一律不给 ID（宁缺毋滥）', () => {
    expect(pickBestSuggestion(suggestions, 'Dragon Ball Z', '1989')).toBeNull();
    expect(pickBestSuggestion(suggestions, 'The Odyssey', '2026')).toBeNull();
  });

  it('Suggest JSON 与 Stremio JSON 解析', () => {
    expect(parseSuggestJson({ d: suggestions })).toHaveLength(3);
    expect(parseSuggestJson({})).toEqual([]);
    expect(parseSuggestJson(null)).toEqual([]);

    const stremio = parseStremioJson({
      subtitles: [
        { id: '5994862', url: 'https://subs5.strem.io/x', lang: 'zht', subtitleFileName: 'Interstellar.2014.cht.srt' },
        { id: 'x', url: 'https://subs5.strem.io/y', lang: 'eng' },
      ],
    });
    expect(stremio).toHaveLength(2);
    expect(parseStremioJson({})).toEqual([]);
  });

  it('中文语言码与简繁判定', () => {
    for (const l of ['zho', 'chi', 'zht', 'zh', 'zh-CN', 'zh-TW']) expect(isChineseLang(l)).toBe(true);
    expect(isChineseLang('eng')).toBe(false);
    expect(stremioLangLabel('zht', 'Interstellar.2014.cht.srt')).toBe('繁体');
    expect(stremioLangLabel('zho', 'x.chs.srt')).toBe('简体');
    expect(stremioLangLabel('chi', 'x.chs.srt')).toBe('简体');
  });
});

/* ============================================================
   ③ 错片拦截硬测试（本轮的验收核心）
   ============================================================ */

describe('v4.2.3 ③：错片 100% 拦截', () => {
  it('《流浪地球2》塞 Dragon Ball Z → 丢弃', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    const v = passesRelevanceGate(target, ['Dragon.Ball.Z.1989.EP01.chs.srt', 'Dragon Ball Z', 'Dragon Ball Z']);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('核心词');
  });

  it('《肖申克的救赎》塞 The Odyssey 2026 → 丢弃', () => {
    const target = makeRelevanceTarget('肖申克的救赎', 'The Shawshank Redemption', '1994');
    const v = passesRelevanceGate(target, ['The.Odyssey.2026.chs.srt', 'The Odyssey', 'The Odyssey']);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('核心词');
  });

  it('正确的片通过：中文核心词命中', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    expect(passesRelevanceGate(target, ['流浪地球2.The.Wandering.Earth.II.2023.chs.srt']).ok).toBe(true);
  });

  it('正确的片通过：英文核心词命中', () => {
    const target = makeRelevanceTarget('肖申克的救赎', 'The Shawshank Redemption', '1994');
    const v = passesRelevanceGate(target, ['The.Shawshank.Redemption.1994.BluRay.720p.x264-WiKi.chs.srt']);
    expect(v.ok).toBe(true);
  });

  it('年份差 > 2 的同名片被年份闸拦下', () => {
    const target = makeRelevanceTarget('The Wandering Earth', 'The Wandering Earth', '2019');
    const v = passesRelevanceGate(target, ['The.Wandering.Earth.2.2023.1080p.chs.srt']);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('年份');
  });

  it('花絮/预告一律丢弃（即使片名对得上）', () => {
    const target = makeRelevanceTarget('肖申克的救赎', 'The Shawshank Redemption', '1994');
    expect(passesRelevanceGate(target, ['The.Shawshank.Redemption.Behind.the.Scenes.chs.srt']).ok).toBe(false);
    expect(passesRelevanceGate(target, ['肖申克的救赎.预告片.chs.srt']).ok).toBe(false);
    expect(passesRelevanceGate(target, ['The.Shawshank.Redemption.Cast.Interviews.chs.srt']).ok).toBe(false);
  });

  it('候选没有片名 → 丢弃', () => {
    const target = makeRelevanceTarget('流浪地球2', '', '2023');
    expect(passesRelevanceGate(target, ['', '  ']).ok).toBe(false);
  });

  /* ---- 续集编号：真机实测「流浪地球2 搜出第一部」的根治点 ---- */

  it('titleInstallment 认得所有写法', () => {
    expect(titleInstallment('流浪地球2')).toBe(2);
    expect(titleInstallment('沙丘2')).toBe(2);
    expect(titleInstallment('Dune Part Two')).toBe(2);
    expect(titleInstallment('The Wandering Earth II')).toBe(2);
    expect(titleInstallment('流浪地球')).toBe(null);
    expect(titleInstallment('Interstellar')).toBe(null);
    /** 纯数字片名不是续集（`1917` 必须当 0 处理，不能读成第 7 部） */
    expect(titleInstallment('1917')).toBe(null);
  });

  it('baseTitle 去掉尾部编号', () => {
    expect(baseTitle('流浪地球2')).toBe('流浪地球');
    expect(baseTitle('The Wandering Earth II')).toBe('the wandering earth');
    expect(baseTitle('Interstellar')).toBe('interstellar');
  });

  it('《流浪地球2》搜出 2019 年第一部 → 丢弃', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    const v = passesRelevanceGate(target, [
      'The.Wandering.Earth.2019.CHINESE.1080p.BluRay.x264.TrueHD.7.1.Atmos-FGT.chs.ass',
    ]);
    expect(v.ok).toBe(false);
    expect(v.reason).toContain('部');
  });

  it('《流浪地球2》搜出没写编号的「流浪地球」→ 也丢弃（疑似前作）', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    expect(passesRelevanceGate(target, ['流浪地球.简体中文.ass']).ok).toBe(false);
  });

  it('第二部本身的各写法都放行', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    for (const name of [
      '流浪地球2.ass',
      '流浪地球2.The.Wandering.Earth.2.2023.BDRip.1080p.seleZen.ass',
      'The.Wandering.Earth.II.2023.BluRay.2160p.DTS-HD.MA.5.1.DoVi.HDR-DreamHD.ass',
      'ASS-流浪地球2.ass',
      '流浪地球2(IMAX+HDR高码版)-简体中英01.ass',
    ]) {
      expect(passesRelevanceGate(target, [name]).ok, name).toBe(true);
    }
  });

  it('纯哈希文件名 → 丢弃', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    expect(passesRelevanceGate(target, ['33F15E4CAB488B01F9B79E154342E9AA52F53EFA.ass']).ok).toBe(false);
    expect(isDerivativeOrHash('33F15E4CAB488B01F9B79E154342E9AA52F53EFA.ass')).toBe(true);
    expect(isDerivativeOrHash('流浪地球2.ass')).toBe(false);
  });

  it('衍生/混剪类一律丢弃（真机实测混进来的那几条）', () => {
    const target = makeRelevanceTarget('流浪地球2', 'The Wandering Earth II', '2023');
    for (const name of [
      '流浪地球预告片恶搞（2019.02）.ass',
      '混剪《流浪地球》光年之外eng.srt',
      'Discovery.Channel.The.Science.of.Interstellar.2014-HDTV.x264-W4F.chs.srt',
    ]) {
      expect(passesRelevanceGate(target, [name]).ok, name).toBe(false);
    }
  });

  it('searchOnline 端到端：错片源一条都不留（注入假源）', async () => {
    /**
     * 直接注入"错片源"：OpenSubtitles 返回 3 条 Dragon Ball Z，
     * 迅雷/IMDb 通道都空。最终 items 必须是空数组 —— 绝不放行。
     */
    const wrongCandidates = [1, 2, 3].map((i) => ({
      id: String(i),
      title: `Dragon.Ball.Z.EP0${i}.chs.srt`,
      source: 'OpenSubtitles',
      lang: '简体',
      format: 'srt',
      sizeBytes: 1000,
      score: 38,
      detailUrl: '',
    })) satisfies SubtitleCandidate[];
    const entries = [1, 2, 3].map((i) => ({
      IDSubtitleFile: String(i),
      SubFileName: `Dragon.Ball.Z.EP0${i}.chs.srt`,
      SubLanguageID: 'chi',
      SubFormat: 'srt',
      SubDownloadLink: 'https://dl.opensubtitles.org/x.gz',
      MovieName: 'Dragon Ball Z',
      MovieYear: '1989',
      MovieReleaseName: 'Dragon.Ball.Z.EP01',
    }));

    const r = await withOnline(() => searchOnline('流浪地球2', {
      lookup: null,
      deps: {
        searchXunleiImpl: (async () => ({ items: [], stat: { id: 'xunlei', name: '迅雷字幕', ok: true, count: 0, elapsedMs: 1, error: '' }, entries: [] })) as never,
        resolveImdbIdImpl: (async () => null) as never,
        searchOpenSubtitlesImpl: (async () => ({ items: wrongCandidates, stat: { id: 'opensubtitles', name: 'OpenSubtitles', ok: true, count: 3, elapsedMs: 1, error: '' }, entries })) as never,
      },
    }));
    expect(r.items).toEqual([]);
    expect(r.noResultNote).toContain('未找到');
    expect(r.noResultNote).toContain('流浪地球2');
  });

  it('searchOnline：正确条目能通过（同一注入路径）', async () => {
    const good: SubtitleCandidate = {
      id: '9', title: '流浪地球2.The.Wandering.Earth.II.2023.chs.srt', source: 'OpenSubtitles',
      lang: '简体', format: 'srt', sizeBytes: 1000, score: 30, detailUrl: '',
    };
    const r = await withOnline(() => searchOnline('流浪地球2', {
      lookup: null,
      deps: {
        searchXunleiImpl: (async () => ({ items: [], stat: { id: 'xunlei', name: '迅雷字幕', ok: true, count: 0, elapsedMs: 1, error: '' }, entries: [] })) as never,
        resolveImdbIdImpl: (async () => null) as never,
        searchOpenSubtitlesImpl: (async () => ({
          items: [good],
          stat: { id: 'opensubtitles', name: 'OpenSubtitles', ok: true, count: 1, elapsedMs: 1, error: '' },
          entries: [{ IDSubtitleFile: '9', SubFileName: good.title, SubLanguageID: 'chi', SubDownloadLink: 'https://dl.opensubtitles.org/x.gz', MovieName: 'The Wandering Earth II', MovieYear: '2023' }],
        })) as never,
      },
    }));
    expect(r.items).toHaveLength(1);
    expect(r.noResultNote).toBeUndefined();
  });
});

/* ============================================================
   ④ 排序 / 去重 / 离线硬闸
   ============================================================ */

describe('v4.2.3 ④：中文优先排序与离线硬闸', () => {
  const mk = (id: string, lang: string, src: string, fmt: string, score = 50): SubtitleCandidate => ({
    id, title: `t-${id}`, source: src, lang, format: fmt, sizeBytes: 0, score, detailUrl: '',
  });

  it('简体 > 双语 > 繁体 > 未知 > 英文', () => {
    const sorted = sortCandidates([
      mk('1', '英文', '迅雷字幕', 'srt'),
      mk('2', '繁体', '迅雷字幕', 'srt'),
      mk('3', '双语', '迅雷字幕', 'srt'),
      mk('4', '简体', '迅雷字幕', 'srt'),
      mk('5', '未知', '迅雷字幕', 'srt'),
    ]);
    expect(sorted.map((x) => x.lang)).toEqual(['简体', '双语', '繁体', '未知', '英文']);
  });

  it('同语言下：迅雷 > OpenSubtitles > 其它', () => {
    const sorted = sortCandidates([
      mk('1', '简体', '其它站', 'srt'),
      mk('2', '简体', 'OpenSubtitles', 'srt'),
      mk('3', '简体', '迅雷字幕', 'srt'),
    ]);
    expect(sorted.map((x) => x.source)).toEqual(['迅雷字幕', 'OpenSubtitles', '其它站']);
  });

  it('同源同语言下：ass > srt', () => {
    const sorted = sortCandidates([
      mk('1', '简体', '迅雷字幕', 'srt'),
      mk('2', '简体', '迅雷字幕', 'ass'),
    ]);
    expect(sorted[0]!.format).toBe('ass');
  });

  it('去重：同标题同语言只留一条', () => {
    const items = [
      mk('1', '简体', '迅雷字幕', 'srt'),
      { ...mk('2', '简体', 'OpenSubtitles', 'srt'), title: 't-1' },
      mk('3', '繁体', '迅雷字幕', 'srt'),
    ];
    const out = dedupeCandidates(items);
    expect(out).toHaveLength(2);
  });

  it('离线硬闸：STARBASE_OFFLINE=1 时 0 请求、明确报错', async () => {
    const prev = process.env['STARBASE_OFFLINE'];
    process.env['STARBASE_OFFLINE'] = '1';
    try {
      let called = 0;
      const r = await searchOnline('流浪地球2', {
        deps: {
          searchXunleiImpl: (async () => { called++; return { items: [], stat: { id: 'x', name: 'x', ok: true, count: 0, elapsedMs: 0, error: '' }, entries: [] }; }) as never,
          searchOpenSubtitlesImpl: (async () => { called++; return { items: [], stat: { id: 'y', name: 'y', ok: true, count: 0, elapsedMs: 0, error: '' }, entries: [] }; }) as never,
          resolveImdbIdImpl: (async () => { called++; return null; }) as never,
        },
      });
      expect(called).toBe(0);
      expect(r.offlineBlocked).toBe(true);
      expect(r.items).toEqual([]);
      expect(r.stats.every((s) => /离线/.test(s.error))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env['STARBASE_OFFLINE'];
      else process.env['STARBASE_OFFLINE'] = prev;
    }
  });

  it('迅雷源离线时也不发请求', async () => {
    const r = await searchXunlei('x', { offline: true });
    expect(r.stat.ok).toBe(false);
    expect(r.items).toEqual([]);
  });
});

/* ============================================================
   ⑤ 静态断言：源码里不许再出现"评分当准入"
   ============================================================ */

describe('v4.2.3 ⑤：实现约束', () => {
  it('service.ts 对关键词源调用 passesRelevanceGate', () => {
    const svc = codeOnly(read('src/main/subtitle/service.ts'));
    expect(svc).toContain('passesRelevanceGate');
    expect(svc).toContain('已过滤');
  });

  it('service.ts 三源都在（迅雷 / IMDb 精确 / OpenSubtitles 关键词）', () => {
    const svc = codeOnly(read('src/main/subtitle/service.ts'));
    for (const marker of ['searchXunlei', 'searchStremioExact', 'searchOpenSubtitlesByImdb', 'searchOpenSubtitles']) {
      expect(svc, marker).toContain(marker);
    }
  });

  it('xunlei.ts 带离线硬闸、白名单、16MB 上限、DNS 兜底', () => {
    const x = codeOnly(read('src/main/subtitle/xunlei.ts'));
    expect(x).toContain('offline');
    expect(x).toContain('DOWNLOAD_HOST_SUFFIXES');
    expect(x).toContain('MAX_SUB_BYTES = 16 * 1024 * 1024');
    expect(x).toContain('makeBypassLookup');
    /** 绝不允许关证书校验 */
    expect(x).not.toContain('rejectUnauthorized: false');
  });

  it('imdb.ts 用 imdbid- 精确段（不是模糊 query-）', () => {
    const svc = read('src/main/subtitle/service.ts');
    expect(svc).toContain('/search/imdbid-');
  });

  it('共享类型有 noResultNote（零命中必须给明确提示）', () => {
    expect(codeOnly(read('src/shared/subtitle.ts'))).toMatch(/readonly noResultNote\?: string/);
  });
});
