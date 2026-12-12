/**
 * 搜盘解析与聚合的离线单测（**0 外网**）。
 *
 * 红线：`npm run audit:offline` 要求测试进程全程不建任何非本地连接。
 * 所以这里两件事：
 *  ① 解析层全是纯函数（输入是真实接口的响应片段当夹具）；
 *  ② 聚合层注入 **本地 mock fetch**，绝不 true-fetch。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSearchUrl, cleanTitle, detectBadges, extractPassword, normalizeKeyword, normalizePanSource,
  parsePansou, quarkShareId, sortPanResources, summarizeSources,
} from '../src/main/discover/pan-parse';
import { DEFAULT_PAN_SOURCES, PAN_CACHE_TTL_MS, PanSearchService } from '../src/main/discover/pan-search';

/* ============================================================
   夹具：真实接口响应（2026-12-10 从 so.252035.xyz 抓的原文片段）
   ============================================================ */

const REAL_PAYLOAD = {
  code: 0,
  message: 'success',
  data: {
    total: 4,
    merged_by_type: {
      quark: [
        {
          url: 'https://pan.quark.cn/s/3a39a26d9e88?pwd=B1LY',
          password: 'B1LY',
          note: '🗄 庆余年(两季合集)【4K.高码率】【杜比视界】【内嵌简中】【张若昀/李沁/陈道明】',
          datetime: '2025-11-26T09:18:08Z',
          source: 'tg:yunpanx',
        },
        {
          url: 'https://pan.quark.cn/s/e2f2f3384664',
          password: '',
          note: '🗄 庆余年2 (2024) 4K 全集',
          datetime: '2025-12-14T11:52:06Z',
          source: 'tg:yunpanx',
        },
        {
          /** 重复 shareId（不同频道转发同一资源）——必须被去重 */
          url: 'https://pan.quark.cn/s/e2f2f3384664?pwd=abcd',
          password: '',
          note: '庆余年2 重复条目',
          datetime: '2025-12-15T00:00:00Z',
        },
        {
          /** 非夸克链接（百度）——必须被过滤掉 */
          url: 'https://pan.baidu.com/s/1abcdefg',
          password: '',
          note: '庆余年 百度网盘',
          datetime: '2025-12-01T00:00:00Z',
        },
      ],
    },
  },
};

/** 旧版 PanSou 形状（results[].links[]） */
const LEGACY_PAYLOAD = {
  code: 0,
  data: {
    results: [
      {
        title: '流浪地球2 4K 国语中字',
        datetime: '2025-10-01T00:00:00Z',
        links: [
          { url: 'https://pan.quark.cn/s/aaaabbbbcccc', password: 'X9Z2' },
          { url: 'https://pan.quark.cn/s/ddddeeeeffff', password: '' },
        ],
      },
    ],
  },
};

/* ============================================================
   ① 基础解析
   ============================================================ */

describe('夸克链接与提取码提取', () => {
  it('从标准链接里取出 shareId', () => {
    expect(quarkShareId('https://pan.quark.cn/s/3a39a26d9e88')).toBe('3a39a26d9e88');
    expect(quarkShareId('https://pan.quark.cn/s/3a39a26d9e88?pwd=B1LY')).toBe('3a39a26d9e88');
  });

  it('非夸克链接返回空串（不误判）', () => {
    expect(quarkShareId('https://pan.baidu.com/s/1abc')).toBe('');
    expect(quarkShareId('')).toBe('');
    expect(quarkShareId('pan.quark.cn/s/')).toBe('');
  });

  it('提取码三种来源都能认出（查询串 / 中文标签 / 大小写）', () => {
    expect(extractPassword('https://pan.quark.cn/s/abc?pwd=b1ly')).toBe('B1LY');
    expect(extractPassword('链接 密码: x9z2')).toBe('X9Z2');
    expect(extractPassword('提取码：A1b2')).toBe('A1B2');
  });

  it('没有提取码时返回空串（不编造）', () => {
    expect(extractPassword('https://pan.quark.cn/s/abc')).toBe('');
    expect(extractPassword('随便一段话')).toBe('');
  });
});

describe('标题清洗与规格徽章', () => {
  it('去掉 emoji 前缀与多余空白', () => {
    expect(cleanTitle('🗄 庆余年(两季合集)')).toBe('庆余年(两季合集)');
    expect(cleanTitle('  多  空格\n换行 ')).toBe('多 空格 换行');
  });

  it('识别 4K / 合集 / 国语中字', () => {
    const b = detectBadges('庆余年(两季合集)【4K.高码率】【杜比视界】【内嵌简中】');
    expect(b).toContain('4K');
    expect(b).toContain('合集');
    expect(b).toContain('国语中字');
    expect(b).toContain('杜比视界');
  });

  it('分辨率维度只留一个（4K 与 2160P 不重复计）', () => {
    const b = detectBadges('某片 4K 2160P 蓝光');
    expect(b.filter((x) => x === '4K' || x === '1080P' || x === '720P')).toHaveLength(1);
    expect(b).toContain('4K');
    expect(b).toContain('蓝光');
  });

  it('原盘 / 蓝光 / 1080P 分别识别', () => {
    expect(detectBadges('某片 原盘 BDMV')).toContain('原盘');
    expect(detectBadges('某片 BluRay REMUX')).toContain('蓝光');
    expect(detectBadges('某片 1080p 中字')).toContain('1080P');
  });

  it('普通标题不给假徽章', () => {
    expect(detectBadges('庆余年 第二季')).toEqual([]);
  });
});

/* ============================================================
   ② parsePansou
   ============================================================ */

describe('PanSou 响应解析', () => {
  it('新版 merged_by_type 解析出 2 条（过滤百度、去重）', () => {
    const items = parsePansou(REAL_PAYLOAD, '测试源');
    expect(items).toHaveLength(2);
    expect(items.map((x) => x.shareId)).toEqual(['3a39a26d9e88', 'e2f2f3384664']);
  });

  it('提取码优先用接口字段，缺失时从 url 查询串再抠', () => {
    const items = parsePansou(REAL_PAYLOAD, '测试源');
    expect(items[0]!.password).toBe('B1LY');
    expect(items[1]!.password).toBe('');
  });

  it('url 归一成不带查询串的规范链接', () => {
    const items = parsePansou(REAL_PAYLOAD, '测试源');
    expect(items[0]!.url).toBe('https://pan.quark.cn/s/3a39a26d9e88');
  });

  it('旧版 results[].links[] 形状同样能解析', () => {
    const items = parsePansou(LEGACY_PAYLOAD, '旧源');
    expect(items).toHaveLength(2);
    expect(items[0]!.password).toBe('X9Z2');
    expect(items[0]!.badges).toContain('4K');
  });

  it('脏输入（null / 字符串 / 空对象）返回空数组而不是抛错', () => {
    expect(parsePansou(null, 'x')).toEqual([]);
    expect(parsePansou('not json', 'x')).toEqual([]);
    expect(parsePansou({}, 'x')).toEqual([]);
    expect(parsePansou({ data: { merged_by_type: { quark: 'boom' } } }, 'x')).toEqual([]);
  });

  it('按发布时间倒序，无时间的排后面', () => {
    const items = parsePansou(REAL_PAYLOAD, '测试源');
    const sorted = sortPanResources(items);
    /** e2f2 (2025-12-14) 比 3a39 (2025-11-26) 新 */
    expect(sorted[0]!.shareId).toBe('e2f2f3384664');
  });
});

/* ============================================================
   ③ URL 拼接与源校验
   ============================================================ */

describe('源配置与 URL 拼接', () => {
  it('{kw} 占位被替换（编码中文）', () => {
    const u = buildSearchUrl('https://a.com/api/search?kw={kw}&cloud_types=quark', '流浪地球');
    expect(u).toContain(encodeURIComponent('流浪地球'));
    expect(u).not.toContain('{kw}');
  });

  it('已有 kw= 参数时不重复追加', () => {
    const u = buildSearchUrl('https://a.com/api/search?kw=x', '三体');
    expect(u).toBe('https://a.com/api/search?kw=x');
  });

  it('裸接口自动追加 ?kw=', () => {
    expect(buildSearchUrl('https://a.com/api', '三体')).toBe('https://a.com/api?kw=' + encodeURIComponent('三体'));
    expect(buildSearchUrl('https://a.com/api?x=1', '三体')).toBe('https://a.com/api?x=1&kw=' + encodeURIComponent('三体'));
  });

  it('只允许 http/https（file:// 与自定义协议一律拒绝）', () => {
    expect(normalizePanSource({ name: 'a', endpoint: 'https://a.com/x?kw={kw}', kind: 'custom' }, 'id1')).not.toBeNull();
    expect(normalizePanSource({ name: 'a', endpoint: 'http://a.com/x', kind: 'custom' }, 'id1')).not.toBeNull();
    expect(normalizePanSource({ name: 'a', endpoint: 'file:///C:/secret.txt' }, 'id1')).toBeNull();
    expect(normalizePanSource({ name: 'a', endpoint: 'javascript:alert(1)' }, 'id1')).toBeNull();
    expect(normalizePanSource({ name: 'a', endpoint: 'ftp://a.com/x' }, 'id1')).toBeNull();
  });

  it('缺名称或缺地址一律拒绝', () => {
    expect(normalizePanSource({ name: '', endpoint: 'https://a.com' }, 'id')).toBeNull();
    expect(normalizePanSource({ name: 'a', endpoint: '' }, 'id')).toBeNull();
    expect(normalizePanSource(null, 'id')).toBeNull();
  });

  it('源统计只列有命中的源', () => {
    const s = summarizeSources([
      { id: 'a', name: 'A', ok: true, count: 5, error: '', ms: 10 },
      { id: 'b', name: 'B', ok: true, count: 0, error: '', ms: 10 },
      { id: 'c', name: 'C', ok: false, count: 0, error: 'HTTP 502', ms: 10 },
    ]);
    expect(s).toContain('A 5');
    expect(s).not.toContain('B 0');
  });
});

/* ============================================================
   ③-b 搜索词归一化（豆瓣标题 → 盘搜关键词）
   ============================================================ */

describe('搜索词归一化', () => {
  it('去掉零宽/方向控制符（豆瓣标题常见）', () => {
    expect(normalizeKeyword('伟大的长征\u200E (2026)')).toBe('伟大的长征');
    expect(normalizeKeyword('片名\u200B\u200F')).toBe('片名');
  });

  it('去掉年份括号（中英文括号都算）', () => {
    expect(normalizeKeyword('流浪地球 (2019)')).toBe('流浪地球');
    expect(normalizeKeyword('流浪地球（2019）')).toBe('流浪地球');
  });

  it('去掉季数后缀（基础片名命中率高得多）', () => {
    expect(normalizeKeyword('庆余年 第二季')).toBe('庆余年');
    expect(normalizeKeyword('庆余年 Season 2')).toBe('庆余年');
    expect(normalizeKeyword('某剧第13季')).toBe('某剧');
  });

  it('把副标题分隔符换成空格（不丢词但拆开）', () => {
    expect(normalizeKeyword('沙丘：第二部')).toBe('沙丘 第二部');
  });

  it('多空白压成一个、首尾去空白', () => {
    expect(normalizeKeyword('  流浪   地球  ')).toBe('流浪 地球');
  });

  it('普通片名原样返回（不过度清洗）', () => {
    expect(normalizeKeyword('让子弹飞')).toBe('让子弹飞');
    expect(normalizeKeyword('Spider-Man')).toBe('Spider-Man');
  });
});

/* ============================================================
   ④ 聚合服务（本地 mock fetch，绝不 true-fetch）
   ============================================================ */

/** 造一个受控的 mock fetch：按 URL 决定响应 */
function mockFetch(plan: Record<string, { status?: number; body?: unknown; delayMs?: number; abort?: boolean }>) {
  const calls: string[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    /** 找出匹配的 key（用域名或路径片段匹配） */
    const key = Object.keys(plan).find((k) => u.includes(k));
    const p = key ? plan[key]! : { status: 404, body: {} };
    if (p.delayMs) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, p.delayMs);
        /** 尊重 abort 信号（模拟真实 fetch 的超时行为） */
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    if (p.abort) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    const status = p.status ?? 200;
    const text = typeof p.body === 'string' ? p.body : JSON.stringify(p.body ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => text,
      json: async () => JSON.parse(text),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

/**
 * 造服务并把**内置源全部停用**。
 *
 * 为什么必须这样做：`saveSources()` 会把缺失的内置源自动补回（这是防用户
 * 误删的保护）。单测如果只传自定义源，内置的 `so.252035.xyz` 会一起参与搜索，
 * 断言里的源数量/请求次数就会多一个 —— 本轮亲测踩到。
 */
function makeService(
  dir: string,
  impl: typeof fetch,
  customs: readonly { id: string; name: string; endpoint: string; enabled?: boolean }[],
): PanSearchService {
  const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* 静默 */ } });
  svc.saveSources([
    ...DEFAULT_PAN_SOURCES.map((s) => ({ ...s, enabled: false })),
    ...customs.map((c) => ({ ...c, enabled: c.enabled !== false, kind: 'custom' as const })),
  ]);
  return svc;
}

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'pan-test-')); });
afterEach(() => { /* 临时目录交给系统回收，测试不删用户数据 */ });

describe('PanSearchService 聚合', () => {
  it('并发抓多源并按 shareId 跨源去重', async () => {
    const { impl } = mockFetch({
      'a.test': {
        body: { data: { merged_by_type: { quark: [
          { url: 'https://pan.quark.cn/s/aaaa11112222', note: '片 A 4K' },
          { url: 'https://pan.quark.cn/s/bbbb33334444', note: '片 B' },
        ] } } },
      },
      'b.test': {
        /** b 源把 aaaa11112222 又返回一次，必须被去重 */
        body: { data: { merged_by_type: { quark: [
          { url: 'https://pan.quark.cn/s/aaaa11112222', note: '片 A 重复' },
          { url: 'https://pan.quark.cn/s/cccc55556666', note: '片 C 合集' },
        ] } } },
      },
    });
    const svc = makeService(dir, impl, [
      { id: 'a', name: 'A源', endpoint: 'https://a.test/api?kw={kw}' },
      { id: 'b', name: 'B源', endpoint: 'https://b.test/api?kw={kw}' },
    ]);
    const r = await svc.search('测试片');
    expect(r.items).toHaveLength(3);
    expect(new Set(r.items.map((x) => x.shareId)).size).toBe(3);
    /** 只统计**启用**的源（内置源已被 makeService 停用） */
    const active = r.sources.filter((s) => s.id === 'a' || s.id === 'b');
    expect(active).toHaveLength(2);
    expect(active.every((s) => s.ok)).toBe(true);
  });

  it('单源 500 / 非 JSON / 超时都被隔离，其它源照常返回', async () => {
    const { impl } = mockFetch({
      'ok.test': { body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/good11112233', note: '好源结果' }] } } } },
      'err.test': { status: 500, body: {} },
      'html.test': { status: 200, body: '<html>Just a moment</html>' },
      'slow.test': { delayMs: 60000, body: {} },
    });
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([
      { id: 'ok', name: '正常', endpoint: 'https://ok.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'err', name: '五百', endpoint: 'https://err.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'html', name: '风控', endpoint: 'https://html.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'slow', name: '慢源', endpoint: 'https://slow.test/s?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const t0 = Date.now();
    const r = await svc.search('任意');
    const cost = Date.now() - t0;
    /**
     * 慢源 60s 必须被 `PAN_SOURCE_TIMEOUT_MS` 切断，整体不能等它。
     *
     * **v3.7.0 起不再补打**：正常源已经拿到结果，就不为一个慢源再白等一轮
     * （真机就是 25 秒"搜不动"的来源）。
     *
     * ⚠ **v3.8.2：超时从 12s 放宽到 18s**（实测最慢 10.9s，12s 只剩 1.1s 余量）。
     * 上限相应改成 18s 超时 + 2s 机器抖动余量 = 20s。
     * 仍然**必须**远小于「12s 超时 + 1.5s 退避 + 12s 补打」的 25.5s ——
     * 这条断言钉的就是"有结果就放弃补打"。
     */
    expect(cost).toBeLessThan(20000);
    expect(cost).toBeLessThan(25000);
    expect(r.items).toHaveLength(1);
    const byName = new Map(r.sources.map((s) => [s.name, s]));
    expect(byName.get('正常')!.ok).toBe(true);
    expect(byName.get('五百')!.ok).toBe(false);
    expect(byName.get('五百')!.error).toContain('500');
    expect(byName.get('风控')!.ok).toBe(false);
    expect(byName.get('慢源')!.ok).toBe(false);
    expect(byName.get('慢源')!.error).toContain('超时');
  }, 60000);

  it('5 分钟缓存：第二次搜索不重复请求（force 会重打）', async () => {
    const { impl, calls } = mockFetch({
      'c.test': { body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/cache0123456', note: '缓存片' }] } } } },
    });
    const svc = makeService(dir, impl, [{ id: 'c', name: '缓存源', endpoint: 'https://c.test/s?kw={kw}' }]);

    const r1 = await svc.search('同一词');
    expect(r1.cached).toBe(false);
    const n1 = calls.length;

    const r2 = await svc.search('同一词');
    expect(r2.cached).toBe(true);
    expect(calls.length).toBe(n1);

    await svc.search('同一词', { force: true });
    expect(calls.length).toBe(n1 + 1);
    expect(PAN_CACHE_TTL_MS).toBe(5 * 60 * 1000);
  }, 20000);

  it('空关键词不打外网', async () => {
    const { impl, calls } = mockFetch({});
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    const r = await svc.search('   ');
    expect(r.items).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it('并发同名搜索只发一轮请求（in-flight 复用）', async () => {
    const { impl, calls } = mockFetch({
      'd.test': {
        delayMs: 300,
        body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/cccc11112222', note: '片' }] } } },
      },
    });
    const svc = makeService(dir, impl, [{ id: 'd', name: 'D', endpoint: 'https://d.test/s?kw={kw}' }]);
    const [a, b, c] = await Promise.all([svc.search('同词'), svc.search('同词'), svc.search('同词')]);
    expect(a.items).toHaveLength(1);
    expect(b.items).toHaveLength(1);
    expect(c.items).toHaveLength(1);
    expect(calls).toHaveLength(1);
  }, 15000);

  it('所有源都失败时返回空列表 + 每个源的原因（不抛错）', async () => {
    /**
     * 502 会触发一次重试（v3.2.0 真机：边缘节点随机 502）。
     * 两次都 502 才判失败 —— 断言错误文案里仍是 502。
     */
    const { impl } = mockFetch({ 'x.test': { status: 502, body: {} } });
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([{ id: 'x', name: 'X', endpoint: 'https://x.test/s?kw={kw}', enabled: true, kind: 'custom' }]);
    const r = await svc.search('随便');
    expect(r.items).toEqual([]);
    expect(r.sources[0]!.ok).toBe(false);
    expect(r.sources[0]!.error).toContain('502');
  }, 20000);

  it('5xx 会重试一次，第二次成功就正常返回（v3.2.0）', async () => {
    let n = 0;
    const impl = (async () => {
      n++;
      const status = n === 1 ? 502 : 200;
      const body = n === 1 ? {} : { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/retry00011122', note: '重试成功' }] } } };
      const text = JSON.stringify(body);
      return {
        ok: status === 200, status,
        headers: { get: () => 'application/json' },
        text: async () => text,
        json: async () => JSON.parse(text),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc = makeService(dir, impl, [{ id: 'r', name: 'R', endpoint: 'https://r.test/s?kw={kw}' }]);
    const r = await svc.search('重试词');
    expect(n).toBe(2);
    expect(r.items).toHaveLength(1);
    expect(r.sources[0]!.ok).toBe(true);
  }, 20000);

  it('403 绝不重试（避免加重上游频控）', async () => {
    let n = 0;
    const impl = (async () => {
      n++;
      const text = JSON.stringify({});
      return {
        ok: false, status: 403,
        headers: { get: () => 'application/json' },
        text: async () => text,
        json: async () => JSON.parse(text),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const svc = makeService(dir, impl, [{ id: 'f', name: 'F', endpoint: 'https://f.test/s?kw={kw}' }]);
    const r = await svc.search('频控词');
    expect(n).toBe(1);
    expect(r.sources[0]!.error).toContain('403');
  }, 20000);
});

/* ============================================================
   ⑤ 源配置持久化
   ============================================================ */

describe('源配置持久化', () => {
  it('保存后写盘，新实例能读回', () => {
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: mockFetch({}).impl, log: () => { /* */ } });
    svc.saveSources([
      { id: 'mine', name: '我的源', endpoint: 'https://mine.test/api?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const file = join(dir, 'pan-sources.json');
    expect(existsSync(file)).toBe(true);
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { sources: { name: string; enabled: boolean }[] };
    expect(saved.sources.some((s) => s.name === '我的源' && s.enabled)).toBe(true);

    /** 新实例（模拟重启）读回同样的配置 */
    const svc2 = new PanSearchService({ userDataDir: dir, fetchImpl: mockFetch({}).impl, log: () => { /* */ } });
    expect(svc2.listSources().some((s) => s.name === '我的源')).toBe(true);
  });

  it('内置源删不掉（保存时自动补回）', () => {
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: mockFetch({}).impl, log: () => { /* */ } });
    svc.saveSources([]);
    const got = svc.listSources();
    expect(got.some((s) => s.kind === 'builtin')).toBe(true);
    expect(got.length).toBe(DEFAULT_PAN_SOURCES.length);
  });

  it('非法 URL 在保存时被剔除', () => {
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: mockFetch({}).impl, log: () => { /* */ } });
    svc.saveSources([
      { id: 'evil', name: '坏源', endpoint: 'file:///C:/Windows/System32/drivers/etc/hosts', enabled: true, kind: 'custom' },
      { id: 'good', name: '好源', endpoint: 'https://good.test/api?kw={kw}', enabled: true, kind: 'custom' },
    ]);
    const got = svc.listSources();
    expect(got.some((s) => s.name === '坏源')).toBe(false);
    expect(got.some((s) => s.name === '好源')).toBe(true);
  });

  it('停用的源不参与搜索', async () => {
    const { impl, calls } = mockFetch({
      'on.test': { body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/on111222333', note: '开' }] } } } },
      'off.test': { body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/off11122233', note: '关' }] } } } },
    });
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([
      { id: 'on', name: '开', endpoint: 'https://on.test/s?kw={kw}', enabled: true, kind: 'custom' },
      { id: 'off', name: '关', endpoint: 'https://off.test/s?kw={kw}', enabled: false, kind: 'custom' },
    ]);
    const r = await svc.search('词');
    expect(r.items).toHaveLength(1);
    expect(calls.some((u) => u.includes('off.test'))).toBe(false);
  });

  it('配置文件损坏时回落默认源（不让用户卡死）', () => {
    writeFileSync(join(dir, 'pan-sources.json'), '{ 这不是 JSON', 'utf8');
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: mockFetch({}).impl, log: () => { /* */ } });
    expect(svc.listSources().length).toBe(DEFAULT_PAN_SOURCES.length);
  });

  it('stats 报告源数量与缓存条目数', async () => {
    const { impl } = mockFetch({
      's.test': { body: { data: { merged_by_type: { quark: [{ url: 'https://pan.quark.cn/s/s111222333444', note: 'x' }] } } } },
    });
    const svc = new PanSearchService({ userDataDir: dir, fetchImpl: impl, log: () => { /* */ } });
    svc.saveSources([{ id: 's', name: 'S', endpoint: 'https://s.test/s?kw={kw}', enabled: true, kind: 'custom' }]);
    await svc.search('q1');
    const st = svc.stats();
    expect(st.enabled).toBeGreaterThanOrEqual(1);
    expect(st.cached).toBe(1);
    expect(st.file).toContain('pan-sources.json');
  });
});
