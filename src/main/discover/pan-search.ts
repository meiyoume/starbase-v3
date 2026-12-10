/**
 * **多源聚合搜盘服务**（主进程）。
 *
 * 设计要点：
 *  ① **并发聚合 + 单源隔离**：`Promise.allSettled` 并发，单源 6 秒超时；
 *     任一源挂掉/超时/风控**静默跳过**，绝不拖慢其它源、绝不整体失败。
 *  ② **5 分钟内存缓存**：同一关键词短时间重复搜不重复打外网（搜盘源都很脆，
 *     限流一次就可能黑名单），`force: true` 强刷。
 *  ③ **源配置持久化**到 `userData/pan-sources.json`，支持开关/改域名/新增/恢复默认。
 *  ④ **冷启动零外网**：构造时不发任何请求，第一次 `search()` 才建连
 *     （`npm run audit:offline` 的红线靠这个保证）。
 *
 * 为什么内置源只有 PanSou 兼容协议：
 * 2026-12-10 真机探活 8 个候选站，只有 `so.252035.xyz` 的 REST 接口
 * 免登录免验证码且能稳定返回真实夸克链接（5/5 关键词，18~95 条，1.4~5.8s）；
 * 其余是空壳 SPA（搜索结果在客户端渲染，HTML 里没有）或被 Cloudflare 拦
 * （`yingso.fun` / `zhuiju.us` / `kkso.net` 均命中 challenge）。
 * 所以默认源只放实测可用的，扩展靠用户加自定义 PanSou 兼容源。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  PanResource, PanSearchResult, PanSourceConfig, PanSourceStat,
} from '../../shared/discover';
import { buildSearchUrl, normalizeKeyword, normalizePanSource, parsePansou, sortPanResources, summarizeSources } from './pan-parse';

/**
 * 单源超时（ms）。
 *
 * v3.2.0 真机复测：上游 `so.252035.xyz` 的延迟**波动极大** ——
 * 同一关键词连打三次拿到 400 / **200（5508ms）** / 502。
 * 原来的 6000ms 只比成功那次的 5.5 秒多 0.5 秒余量，
 * 网络稍抖就被判超时 → 用户看到"搜盘 0 条"（日志里
 * `[pan] 搜索「流浪地球」→ 0 条（全部 1 个源都没响应）`）。
 * 放宽到 12 秒，并在 5xx 时重试一次（见 `searchOne`）。
 */
export const PAN_SOURCE_TIMEOUT_MS = 12000;
/**
 * **单源最多发几次请求**（v3.2.0）。
 *
 * 真机实测（同日同机连续 4 次搜「流浪地球」，用真实 `PanSearchService`）：
 * ```
 * ① 5939ms → 40 条
 * ② 7912ms → 35 条
 * ③ 12016ms → 超时（12000ms）
 * ④ 12016ms → 超时（12000ms）      ← 紧接着换个词也一样超时
 * ```
 * 上游边缘节点会**成段**变慢（不是单次抖动）。只打一次的话，
 * 用户在那几秒里搜索就会看到"0 条"，而几十秒后自己就好了 ——
 * 所以要给一次带退避的补打：首发超时/5xx → 退避 1.5s → 再打一次。
 * 403/429 仍然**绝不重试**（那会加重频控，见 `http-client.ts` 的同类教训）。
 */
const MAX_TRIES = 2;
const RETRY_BACKOFF_MS = 1500;
/** 聚合结果缓存时长（ms） */
export const PAN_CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * **失败结果的短缓存时长**（ms）。
 *
 * 公共搜盘源有频控：真机实测连打几次就会回 403。失败后 60 秒内复用同一个
 * 失败结果，避免用户连点"搜盘"把自己打进黑名单 —— 也避免同一轮里
 * 顶部搜索栏和抽屉搜索重复打同一个源。
 */
export const PAN_FAIL_TTL_MS = 60 * 1000;
/**
 * **两次真实外网搜索之间的最小间隔**（ms）。
 *
 * 真机实测（2026-12-09 日志）：
 *   `16:51:12` 搜「流浪地球」→ 36 条成功
 *   `16:51:24` 搜「伟大的长征」→ 0 条（全部源没响应）
 * 也就是**间隔 12 秒就被上游频控**了。连点「搜盘」会把自己打进 403。
 * 这里用 8 秒的最小间隔把请求摊开；命中缓存 / 在飞复用都不算请求。
 */
export const PAN_MIN_INTERVAL_MS = 8000;
/** 单源最多保留多少条（防止某个源刷几百条把界面拖死） */
const MAX_PER_SOURCE = 40;
/** 聚合后最多返回多少条 */
const MAX_TOTAL = 60;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * **内置默认源**（只放真机实测通过硬标准的）。
 *
 * 硬标准（2026-12-10 实测，8 个候选站逐个打过）：
 *   ① 免登录、免验证码；
 *   ② 换关键词**结果真的会变**（这点淘汰了 `kkso.net` ——
 *      它的 `/api/search` 对 `kw`/`keyword`/`q` 全返回同一批「回魂计」，
 *      是固定列表而不是搜索；接进来只会让用户搜「流浪地球」看到别的片）；
 *   ③ 能稳定返回真实 `pan.quark.cn/s/...`。
 *
 * 只有 `so.252035.xyz` 三条全过（5/5 关键词，18~96 条，0.4~5.8s）。
 * 其余候选的实测结论：
 *   · `yingso.fun` / `zhuiju.us` / `kkso.net` 首页 → Cloudflare challenge；
 *   · `pansou.de` / `haisou.cc` / `pan.funletu.com` / `www.pandashi8.com`
 *     → 空壳 SPA，HTML 与 SSR 数据块里都没有搜索结果（客户端渲染）；
 *   · 另扫了 26 个可能的 PanSou 公共实例域名，全部 0 条 / 连不上 / 404/405。
 *
 * **v3.1.1 复检（2026-12-10，要求"突破纯 HTML 限制再挖一轮"）**：
 * 这轮不信 HTML 直觉，改抓真实 XHR + 反查前端 bundle，逐条有证据：
 *   · `haisou.cc`（Nuxt）：用 CDP 加载 `/s/{片名}` 抓真实请求，只打
 *     `/api/v2/configuration|stats|users/me` 三个账号类接口，**没有任何搜索请求**，
 *     页面 title 直接是「分享不可用」；手试 `/api/v2/search`、`/api/search`、
 *     POST 变体 → 全 404。
 *   · `pan.funletu.com`（Next）：`/api/search|/api/s|/api/so` 全 404；
 *     CDP 加载 `/search?q=` 时页面**跳转到 fireoa.com / geekerline.com 营销页**。
 *   · `pansou.app` / `pansou.us`：首页真实可达，但 `/api/search` 分别 503/404，
 *     CDP 抓不到任何搜索 XHR（`pansou.us` 全程只有 1 个文档请求，纯静态落地页）。
 *   · `pansou.ink` / `pansou.top`：`{"code":200,"data":{"total_result":0,"items":[]}}`
 *     —— HTTP 200 但**恒空**，是假 API；换 8 种参数组合仍恒空。
 *   · `kkso.net` 复测确认：6 个不同关键词（含不存在的片名）**返回完全相同的
 *     40 条**、`total_result` 恒为 6998 → 确实忽略关键词，淘汰判定正确。
 *   · 另扫 24 个新域名（pansou.club/pro/sbs/cc/icu/xyz/site/link/one、panso.net、
 *     pansearch.top/cloud/me/wiki/guru/fun/live/online/today 等）→ 连不上/404/空壳。
 * 结论：**当前网络可达范围内，`so.252035.xyz` 是唯一真实可用的公共源**。
 * 不为了凑数接假 API（恒空接口会让用户看到"0 条"却以为产品坏了）。
 * 要更多源用「搜盘源」弹窗加自定义 PanSou 兼容接口。
 */
export const DEFAULT_PAN_SOURCES: readonly PanSourceConfig[] = [
  {
    id: 'so-252035',
    name: 'PanSou 公共盘搜',
    endpoint: 'https://so.252035.xyz/api/search?kw={kw}&cloud_types=quark',
    enabled: true,
    kind: 'builtin',
  },
];

export interface PanSearchOptions {
  /** userData 目录（源配置落在 `<dir>/pan-sources.json`） */
  readonly userDataDir: string;
  /** 日志句柄（主进程 runtime.log） */
  readonly log?: (line: string) => void;
  /** 允许注入 fetch（单测用本地 mock，绝不外部建连） */
  readonly fetchImpl?: typeof fetch;
}

interface CacheEntry {
  readonly at: number;
  readonly value: PanSearchResult;
}

export class PanSearchService {
  private readonly file: string;
  private readonly log: (line: string) => void;
  private readonly doFetch: typeof fetch;
  private sources: PanSourceConfig[] = [...DEFAULT_PAN_SOURCES];
  private readonly cache = new Map<string, CacheEntry>();
  /** 并发去重：同一关键词在飞的请求只发一份 */
  private readonly inflight = new Map<string, Promise<PanSearchResult>>();
  /** 上一次真实外网搜索的时刻（`PAN_MIN_INTERVAL_MS` 节流用） */
  private lastNetworkAt = 0;

  constructor(opts: PanSearchOptions) {
    this.log = opts.log ?? (() => { /* 静默 */ });
    this.doFetch = opts.fetchImpl ?? fetch;
    /** `userData/pan-sources.json`：和 discover-cache 平级，不污染其它目录 */
    this.file = join(opts.userDataDir, 'pan-sources.json');
    this.load();
  }

  /* ============================================================
     源配置
     ============================================================ */

  /** 读磁盘配置；文件损坏/不存在一律回落默认源（绝不让用户卡在坏配置上） */
  private load(): void {
    try {
      if (!existsSync(this.file)) {
        this.sources = [...DEFAULT_PAN_SOURCES];
        return;
      }
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { sources?: unknown };
      const arr = Array.isArray(raw?.sources) ? raw.sources : [];
      const parsed: PanSourceConfig[] = [];
      for (const s of arr) {
        const n = normalizePanSource(s, `custom-${parsed.length}`);
        if (n) parsed.push(n);
      }
      this.sources = parsed.length ? parsed : [...DEFAULT_PAN_SOURCES];
      this.log(`[pan] 已加载 ${this.sources.length} 个搜盘源（${parsed.length ? '用户配置' : '默认'}）`);
    } catch (e) {
      this.log('[pan] 源配置读取失败，回落默认：' + (e instanceof Error ? e.message : String(e)));
      this.sources = [...DEFAULT_PAN_SOURCES];
    }
  }

  /** 原子写盘（先写临时文件再 rename，断电不会写坏） */
  private save(): void {
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = this.file + '.tmp';
      writeFileSync(tmp, JSON.stringify({ version: 1, sources: this.sources }, null, 2), 'utf8');
      renameSync(tmp, this.file);
      this.log(`[pan] 源配置已保存（${this.sources.length} 个）`);
    } catch (e) {
      this.log('[pan] 源配置保存失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  listSources(): PanSourceConfig[] {
    return this.sources.map((s) => ({ ...s }));
  }

  /**
   * 保存源配置（整体覆盖）。
   *
   * 校验规则：
   *   · 只允许 http/https（`file://` 之类会让主进程变成任意文件读取器）；
   *   · 内置源不可删（只保留开关），避免用户误操作把默认源全清空；
   *   · id 冲突自动加后缀。
   */
  saveSources(input: readonly unknown[]): PanSourceConfig[] {
    const next: PanSourceConfig[] = [];
    const ids = new Set<string>();
    for (const raw of input) {
      const n = normalizePanSource(raw, `custom-${next.length}`);
      if (!n) continue;
      let id = n.id;
      let n2 = 1;
      while (ids.has(id)) { id = `${n.id}-${n2++}`; }
      ids.add(id);
      next.push({ ...n, id });
    }
    /** 内置源兜底：配置里没有的内置源自动补回来（用户删不掉它们） */
    for (const d of DEFAULT_PAN_SOURCES) {
      if (!next.some((s) => s.endpoint === d.endpoint)) next.push({ ...d });
    }
    this.sources = next;
    this.save();
    this.cache.clear();
    return this.listSources();
  }

  /** 一键恢复默认（删掉所有自定义源） */
  resetSources(): PanSourceConfig[] {
    this.sources = DEFAULT_PAN_SOURCES.map((s) => ({ ...s }));
    this.save();
    this.cache.clear();
    return this.listSources();
  }

  /* ============================================================
     搜索
     ============================================================ */

  /**
   * 聚合搜索。
   *
   * @param keyword 关键词（空白直接返回空结果，不打外网）
   * @param opts.force 跳过 5 分钟缓存
   */
  async search(keyword: string, opts: { force?: boolean } = {}): Promise<PanSearchResult> {
    /** 归一化：去零宽字符、年份括号、季数、副标题（命中率实测差好几倍） */
    const q = normalizeKeyword(keyword);
    if (!q) return { query: '', items: [], sources: [], cached: false };

    /** 缓存命中（`force` 时不看） */
    if (!opts.force) {
      const hit = this.cache.get(q);
      if (hit) {
        /**
         * **成功结果缓存 5 分钟，失败结果只缓存 60 秒**。
         * 失败缓存的作用：用户连点"搜盘"时不再重复打上游（会被频控黑名单），
         * 但 60 秒后就允许重试，不会把用户永久锁在空结果上。
         */
        const failed = !hit.value.items.length && hit.value.sources.length > 0
          && hit.value.sources.every((s) => !s.ok);
        const ttl = failed ? PAN_FAIL_TTL_MS : PAN_CACHE_TTL_MS;
        if (Date.now() - hit.at < ttl) {
          this.log(`[pan] 命中缓存：${q}（${hit.value.items.length} 条${failed ? ' · 上次失败，60s 内不重试' : ''}）`);
          return { ...hit.value, cached: true };
        }
      }
      /** 同一关键词正在飞 → 复用，不重复打外网 */
      const flying = this.inflight.get(q);
      if (flying) return flying;
    }

    const p = this.doSearch(q);
    this.inflight.set(q, p);
    try {
      const r = await p;
      this.cache.set(q, { at: Date.now(), value: r });
      return r;
    } finally {
      this.inflight.delete(q);
    }
  }

  private async doSearch(q: string): Promise<PanSearchResult> {
    const active = this.sources.filter((s) => s.enabled);
    if (!active.length) {
      this.log('[pan] 没有启用的搜盘源');
      return { query: q, items: [], sources: [], cached: false };
    }

    /**
     * **摊开请求间隔**（真机实测上游 12 秒内第二次搜索就 403）。
     * 这里串行等待：多等 8 秒，好过让用户看到"全部源没响应"。
     */
    const since = Date.now() - this.lastNetworkAt;
    if (this.lastNetworkAt > 0 && since < PAN_MIN_INTERVAL_MS) {
      const wait = PAN_MIN_INTERVAL_MS - since;
      this.log(`[pan] 距上次外网搜索 ${since}ms，等 ${wait}ms 再打（防频控）`);
      await new Promise((r) => setTimeout(r, wait));
    }
    this.lastNetworkAt = Date.now();

    /**
     * **`Promise.allSettled` 而不是 `Promise.all`**：
     * 任何一源抛错都必须被吃掉，其余源照常合并。
     */
    const settled = await Promise.allSettled(
      active.map((s) => this.searchOne(s, q)),
    );

    const stats: PanSourceStat[] = [];
    const perSource: PanResource[][] = [];
    settled.forEach((r, i) => {
      const src = active[i]!;
      if (r.status === 'fulfilled') {
        stats.push(r.value.stat);
        perSource.push(r.value.items);
      } else {
        /** 理论上 `searchOne` 自己不会 reject，这里是最后一道保险 */
        stats.push({ id: src.id, name: src.name, ok: false, count: 0, error: String(r.reason), ms: 0 });
        perSource.push([]);
      }
    });

    /** 跨源去重（按 shareId），保持源顺序 + 每源内部排序 */
    const seen = new Set<string>();
    const items: PanResource[] = [];
    for (const list of perSource) {
      for (const it of list) {
        if (seen.has(it.shareId)) continue;
        seen.add(it.shareId);
        items.push(it);
        if (items.length >= MAX_TOTAL) break;
      }
      if (items.length >= MAX_TOTAL) break;
    }

    this.log(`[pan] 搜索「${q}」→ ${items.length} 条（${summarizeSources(stats)}）`);
    return { query: q, items, sources: stats, cached: false };
  }

  /**
   * 单个源的抓取 + 解析。
   *
   * **永不抛错**：所有失败都折算成 `stat.ok=false`，
   * 这样上层 `allSettled` 的结果里不会出现意外 reject。
   */
  private async searchOne(src: PanSourceConfig, q: string): Promise<{ items: PanResource[]; stat: PanSourceStat }> {
    const t0 = Date.now();
    const url = buildSearchUrl(src.endpoint, q);
    const HEADERS = {
      'User-Agent': UA,
      Accept: 'application/json,text/plain,*/*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    } as const;
    let lastErr = '';
    /**
     * **最多打 `MAX_TRIES` 次**：超时 / 5xx / 网络异常才补打；
     * 403/429/4xx 与"返回非 JSON"（风控页）**立刻返回**，绝不重试。
     * 每次重试都换新的 AbortController —— 上一轮的 signal 已经 abort 过了，
     * 复用它会让第二次请求一发出就被取消（这是最初写成单次的隐患）。
     */
    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), PAN_SOURCE_TIMEOUT_MS);
      try {
        const res = await this.doFetch(url, { method: 'GET', headers: HEADERS, signal: ac.signal });
        if (!res.ok) {
          const retriable = res.status >= 500;
          const hint = res.status === 403 ? '（源站限流，等 1 分钟再试）'
            : res.status === 429 ? '（请求太频繁，等 1 分钟再试）'
              : res.status >= 500 ? '（源站故障，稍后重试）' : '';
          lastErr = `HTTP ${res.status}${hint}`;
          if (!retriable) {
            return {
              items: [],
              stat: { id: src.id, name: src.name, ok: false, count: 0, error: lastErr, ms: Date.now() - t0 },
            };
          }
          this.log(`[pan] 上游 HTTP ${res.status}（第 ${attempt}/${MAX_TRIES} 次）`);
        } else {
          const text = await res.text();
          let json: unknown = null;
          try { json = JSON.parse(text); }
          catch {
            /** 风控页（Cloudflare challenge）重试也没用 */
            return {
              items: [],
              stat: { id: src.id, name: src.name, ok: false, count: 0, error: '返回的不是 JSON（可能被风控）', ms: Date.now() - t0 },
            };
          }
          const all = parsePansou(json, src.name);
          const items = sortPanResources(all).slice(0, MAX_PER_SOURCE);
          return {
            items,
            stat: { id: src.id, name: src.name, ok: true, count: items.length, error: '', ms: Date.now() - t0 },
          };
        }
      } catch (e) {
        const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
        lastErr = aborted ? `超时（${PAN_SOURCE_TIMEOUT_MS}ms）` : (e instanceof Error ? e.message : String(e));
        this.log(`[pan] 请求失败（第 ${attempt}/${MAX_TRIES} 次）：${lastErr}`);
      } finally {
        clearTimeout(timer);
      }
      if (attempt < MAX_TRIES) {
        await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
      }
    }
    return {
      items: [],
      stat: { id: src.id, name: src.name, ok: false, count: 0, error: lastErr, ms: Date.now() - t0 },
    };
  }

  /** 缓存诊断（验收断言"确实走了缓存"） */
  stats(): { sources: number; enabled: number; cached: number; file: string } {
    return {
      sources: this.sources.length,
      enabled: this.sources.filter((s) => s.enabled).length,
      cached: this.cache.size,
      file: this.file,
    };
  }
}
