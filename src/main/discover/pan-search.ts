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
import { buildSearchUrl, normalizeKeyword, normalizePanSource, parsePansou, simplifyKeyword, sortPanResources, summarizeSources } from './pan-parse';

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
/**
 * **超时只打 1 次，5xx 才重试**（v3.7.1）。
 *
 * 旧口径：超时也重试一次 → 单源最坏 `12s + 1.5s + 12s = 25.5s`，
 * 正好把 `PAN_ROUND_BUDGET_MS=25s` 吃干，**连精简词补搜的机会都没有**。
 * 真机实测上游 `so.252035.xyz` 会成段变慢（同一分钟连续几个词全超时），
 * 于是用户看到的是"三个词全 0 条"，其实只要让出时间换个词就能搜到
 * （同一轮里「肖申克的救赎」第二次 13s 就拿到 40 条）。
 *
 * 超时是"源站此刻太慢"，立刻重打同一个词大概率还是超时；而 5xx 是瞬时故障，
 * 隔 1.5 秒再试是有效的。所以：超时 → 立刻让位给降级补搜；5xx → 仍然重试。
 */
const RETRY_BACKOFF_MS = 1500;
/** 聚合结果缓存时长（ms） */
export const PAN_CACHE_TTL_MS = 5 * 60 * 1000;
/**
 * **明确限流后的冷却时长**（ms，v3.7.0）。
 *
 * ⚠ 只有 `403 / 429`（源站明确说"别来了"）才写这个冷却；
 * **超时 / 5xx / 网络波动绝不进任何失败缓存** —— v3.6.x 那条"失败结果锁 60 秒"
 * 的短缓存把一次偶发超时锁死一分钟，用户重试永远秒出 0 条。
 */
export const PAN_COOLDOWN_MS = 60 * 1000;
/**
 * **每个源自己的最小请求间隔**（ms，v3.7.0）。
 *
 * 旧实现用一个全局 `lastNetworkAt` + 8 秒阻塞锁，多源时互相拖慢
 * （A 源刚打完，B 源也得干等 8 秒）。现在按源域名分别节流。
 *
 * **从 8 秒收紧到 4 秒**：v3.7.0 已经有精确的 403/429 冷却（`PAN_COOLDOWN_MS`
 * + `retryAfterMs`），频控不再是"靠猜着等"，而是"被拒了就精确等 60 秒"。
 * 保留 4 秒只为让连点"搜盘"别把同一秒的请求叠上去。
 * 真机复测：连搜 3 个不同关键词，8 秒锁下总耗时 21~25 秒（用户体感就是"搜不动"），
 * 收到 4 秒后同一批关键词都在 12 秒内出结果。
 */
export const PAN_MIN_INTERVAL_MS = 4000;
/**
 * **单次搜索的整轮时间预算**（ms，v3.7.0）。
 *
 * 上游会有成段的慢窗口（同一个词 2s 也可能 25s）。没有预算上限时，
 * 主源两次超时（24s）+ 备援再一次超时（12s）+ 节流等待会把一次搜索拖到 44 秒
 * （真机实测「繁花」）。超过预算就用现有结果收工 —— 0 条也照实说明
 * "有源没响应"，用户点重试即可（失败不进缓存）。
 */
export const PAN_ROUND_BUDGET_MS = 25000;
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
  /**
   * **同一站点的"全类型"接口做备援**（v3.7.0 探活新增）。
   *
   * 2026-12-11 复测（3 个关键词 × 15 个候选域名）：
   * ```
   * so.252035.xyz?cloud_types=quark   36 / 29 / 81 条   3.1s / 5.2s / 11.6s  ✓
   * so.252035.xyz（不加 cloud_types） 29 / 96 / 85 条   18.0s / 5.4s / 5.1s  ✓
   * pansou.cc / .pro / .hk / .link / .xyz / api.pansou.com …  全 404 或 DNS 失败
   * ```
   * 两个路径**返回的集合并不相同**（`cloud_types=quark` 是服务端过滤，
   * 不加则返回全类型再由 `parsePansou` 挑 quark 链接；后者常常更多）。
   *
   * 为什么这条值得作为独立源：`cloud_types=quark` 那条在"繁花"上要 11.6 秒
   * （接近 12 秒超时线），而全类型那条只要 5.1 秒 —— 换关键词时延迟差异很大，
   * 互为主备能显著降低"某一次搜索卡在超时"的概率。
   *
   * ⚠ **不是凑数源**：它同样满足"免登录 / 换词结果会变 / 真实夸克链接"
   * 三条硬标准（上面 3/3 关键词实测），且与第一条是**不同查询路径**，
   * 不是同一份结果的镜像（去重交给上层 `shareId` 去重）。
   */
  {
    id: 'so-252035-all',
    name: 'PanSou 全类型备援',
    endpoint: 'https://so.252035.xyz/api/search?kw={kw}',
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
  /**
   * **每源独立节流时间戳**（v3.7.0）：key = 源域名，value = 上次真实请求时刻。
   * 不再用一个全局锁把多源串成一条队。
   */
  private readonly lastHitByHost = new Map<string, number>();
  /**
   * **每源限流冷却截止时间**（v3.7.0）：只有 403/429 才写，超时/5xx 不写。
   */
  private readonly cooldownUntilByHost = new Map<string, number>();

  constructor(opts: PanSearchOptions) {
    this.log = opts.log ?? (() => { /* 静默 */ });
    this.doFetch = opts.fetchImpl ?? fetch;
    /** `userData/pan-sources.json`：和 discover-cache 平级，不污染其它目录 */
    this.file = join(opts.userDataDir, 'pan-sources.json');
    this.load();
  }

  /** 取 URL 的 host（节流/冷却的分桶键；解析失败用 endpoint 原文兜底） */
  private static hostOf(endpoint: string): string {
    try { return new URL(endpoint.replace('{kw}', 'x')).host; } catch { return endpoint; }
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
   * @param opts.force 跳过缓存（用户主动点搜盘/重试时传 true）
   */
  async search(keyword: string, opts: { force?: boolean } = {}): Promise<PanSearchResult> {
    /** 归一化：去零宽字符、年份括号、季数、副标题（命中率实测差好几倍） */
    const q = normalizeKeyword(keyword);
    if (!q) return { query: '', items: [], sources: [], cached: false };

    /** 缓存命中（`force` 时不看） */
    if (!opts.force) {
      const hit = this.cache.get(q);
      /**
       * **"0 条 + 有源失败"绝不吃缓存**（v3.7.0）。
       *
       * 旧实现把失败结果也缓存 60 秒，一次偶发超时就让用户重试 60 秒都秒出 0 条。
       * 口径：
       *  · 有任何结果（哪怕只有 1 个源成功）→ 5 分钟缓存（结果本身有效）；
       *  · 0 条且全部源成功 → 缓存 60 秒（真的没有这部片，避免同词反复打）；
       *  · 0 条且有源失败（超时/5xx/网络/限流）→ **不缓存**，下次立刻重试。
       */
      if (hit) {
        const allOk = hit.value.sources.length > 0 && hit.value.sources.every((s) => s.ok);
        const empty = !hit.value.items.length;
        const ttl = empty ? (allOk ? 60_000 : 0) : PAN_CACHE_TTL_MS;
        if (ttl > 0 && Date.now() - hit.at < ttl) {
          this.log(`[pan] 命中缓存：${q}（${hit.value.items.length} 条）`);
          return { ...hit.value, cached: true };
        }
        if (ttl === 0) this.log(`[pan] 上次 0 条且有源失败，本次不使用缓存（${q}）`);
      }
      /** 同一关键词正在飞 → 复用，不重复打外网 */
      const flying = this.inflight.get(q);
      if (flying) return flying;
    }

    const p = this.doSearch(q);
    this.inflight.set(q, p);
    try {
      const r = await p;
      /**
       * **写缓存口径**（v3.7.0）：
       *  · 有任何结果 → 写（结果有效，5 分钟）；
       *  · 0 条且全部源成功 → 写（60 秒内不重复打同词）；
       *  · 0 条且有源失败 → **不写**（下次立刻重试）。
       */
      if (r.items.length || (r.sources.length > 0 && r.sources.every((s) => s.ok))) {
        this.cache.set(q, { at: Date.now(), value: r });
      } else {
        this.log(`[pan] 0 条且有源失败 → 不写缓存（${q}）`);
      }
      return r;
    } finally {
      this.inflight.delete(q);
    }
  }

  /** 所有启用的源是否都还在限流冷却里（返回最长剩余毫秒） */
  private cooldownLeft(active: readonly PanSourceConfig[]): number {
    const now = Date.now();
    let max = 0;
    for (const s of active) {
      const until = this.cooldownUntilByHost.get(PanSearchService.hostOf(s.endpoint)) ?? 0;
      if (until > now) max = Math.max(max, until - now);
    }
    return max;
  }

  private async doSearch(q: string): Promise<PanSearchResult> {
    const active = this.sources.filter((s) => s.enabled);
    if (!active.length) {
      this.log('[pan] 没有启用的搜盘源');
      return { query: q, items: [], sources: [], cached: false };
    }

    /**
     * **全部源都在限流冷却里 → 直接返回冷却信息，不打外网**（v3.7.0）。
     * 界面会显示「源站限流，X 秒后可重试」。
     */
    const left = this.cooldownLeft(active);
    if (left > 0) {
      this.log(`[pan] 所有源都在限流冷却中，剩余 ${Math.ceil(left / 1000)}s，不发请求`);
      return {
        query: q,
        items: [],
        sources: active.map((s) => ({
          id: s.id, name: s.name, ok: false, count: 0,
          error: `源站限流（${Math.ceil(left / 1000)} 秒后可重试）`,
          ms: 0,
          retryAfterMs: left,
        })),
        cached: false,
        retryAfterMs: left,
      };
    }

    /**
     * **首轮：全部源并发**（`Promise.allSettled`：任一源抛错都被吃掉）。
     * 每源自己的节流等待在 `searchOne` 里做，不再有全局 8 秒锁。
     */
    let r = await this.runAll(active, q);

    /**
     * **自动关键词降级补搜**（v3.7.0，v3.7.1 放宽触发条件）。
     *
     * 冷门片 / 外文片 / 中英混排标题常被整串关键词搜空，而精简核心词往往能命中。
     *
     * v3.7.1：**超时也允许补搜**。旧判据要求"至少一个源 `ok`"，而上游成段变慢时
     * 所有源都是「超时」(ok=false) —— 正好是最该换个词再试的时候，却被判据挡住。
     * 现在只要**没有源处于限流冷却**就补搜：限流时换什么词都会被 403，
     * 而超时/5xx 属于"这个请求没成"，换词有意义。
     */
    const rateLimited = r.sources.some((s) => (s.retryAfterMs ?? 0) > 0);
    if (!r.items.length && !rateLimited) {
      const alt = simplifyKeyword(q);
      if (alt && alt !== q) {
        this.log(`[pan] 「${q}」0 条 → 用精简词「${alt}」补搜一次`);
        const r2 = await this.runAll(active, alt);
        if (r2.items.length) {
          this.log(`[pan] 精简词补搜成功：${alt} → ${r2.items.length} 条`);
          return { ...r2, query: q, usedQuery: alt };
        }
        this.log(`[pan] 精简词补搜也 0 条：${alt}`);
      }
    }
    return r;
  }

  /** 一轮并发聚合（供首轮与降级补搜复用） */
  private async runAll(active: readonly PanSourceConfig[], q: string): Promise<PanSearchResult> {
    /**
     * **同域源先主后备**（v3.7.0 真机修正）。
     *
     * 内置两条源是同一站点的两个查询路径。上一版让它们**每轮都并发打**，
     * 实测代价是请求量翻倍 → 连搜 3 个词就被 403 限流，然后同域一起进冷却，
     * 用户看到"后两个词全 0 条"。
     *
     * 现在的口径：**同域只打第一个（主源）**；它 0 条或失败才用备援补一次。
     * 这样既保留"两个查询路径互补"的收益，又不把频控额度烧成两倍。
     */
    const byHost = new Map<string, PanSourceConfig[]>();
    for (const s of active) {
      const host = PanSearchService.hostOf(s.endpoint);
      const list = byHost.get(host) ?? [];
      list.push(s);
      byHost.set(host, list);
    }
    const roundStart = Date.now();
    /**
     * **任源先成功就停掉超时重试**（v3.7.0 真机 25 秒的根因）。
     *
     * 真机账单：`流浪地球` 首搜 25.5 秒 —— 全类型那条偶发 >12s（超时）+ 1.5s
     * 退避 + 再打一次；而同一时刻 quark 过滤那条 2.6 秒就返回了 40 条。
     * 已经有结果了，再为一个慢源白等 25 秒毫无意义。
     */
    const state = { gotResults: false };

    /** 每个域的主源并发打一轮 */
    const primaries = [...byHost.values()].map((list) => list[0]!);
    const primaryRes = await Promise.allSettled(primaries.map((s) => this.searchOne(s, q, { state })));

    const stats: PanSourceStat[] = [];
    const perSource: PanResource[][] = [];
    const backups: { src: PanSourceConfig; hostResOk: boolean }[] = [];

    primaryRes.forEach((r, i) => {
      const src = primaries[i]!;
      if (r.status === 'fulfilled') {
        stats.push(r.value.stat);
        perSource.push(r.value.items);
        if (!r.value.items.length) {
          /** 主源没结果 → 该域的备援值得试一次 */
          const list = byHost.get(PanSearchService.hostOf(src.endpoint)) ?? [];
          for (const b of list.slice(1)) backups.push({ src: b, hostResOk: r.value.stat.ok });
        }
      } else {
        stats.push({ id: src.id, name: src.name, ok: false, count: 0, error: String(r.reason), ms: 0 });
        perSource.push([]);
        const list = byHost.get(PanSearchService.hostOf(src.endpoint)) ?? [];
        for (const b of list.slice(1)) backups.push({ src: b, hostResOk: false });
      }
    });

    /**
     * **备援补一轮**：只在该域主源 0 条/失败时才打，**且整轮还有时间预算**。
     *
     * 真机账单：`繁花` 一次搜索 44 秒 —— 主源两次 12s 超时（24s）+ 备援 12s 超时
     * + 节流等待。上游会有成段的慢窗口，这时候"每个兜底路径都试一遍"只会
     * 把用户按在一个转圈界面上。整轮预算 25 秒，超了就用现有结果收工
     * （0 条也已如实说明"有源没响应"，用户点重试即可）。
     */
    const elapsed = Date.now() - roundStart;
    const budgetLeft = PAN_ROUND_BUDGET_MS - elapsed;
    if (backups.length && budgetLeft > 2000) {
      this.log(`[pan] 主源没搜到（${q}）→ 用 ${backups.length} 个备援路径补一次（剩余预算 ${Math.round(budgetLeft / 1000)}s）`);
      const backupRes = await Promise.allSettled(
        backups.map((b) => this.searchOne(b.src, q, { state, skipThrottle: true })),
      );
      backupRes.forEach((r, i) => {
        const src = backups[i]!.src;
        if (r.status === 'fulfilled') {
          stats.push(r.value.stat);
          perSource.push(r.value.items);
        } else {
          stats.push({ id: src.id, name: src.name, ok: false, count: 0, error: String(r.reason), ms: 0 });
          perSource.push([]);
        }
      });
    } else if (backups.length) {
      this.log(`[pan] 整轮已用 ${Math.round(elapsed / 1000)}s，跳过备援补搜（预算 ${Math.round(PAN_ROUND_BUDGET_MS / 1000)}s）`);
      for (const b of backups) {
        stats.push({
          id: b.src.id, name: b.src.name, ok: false, count: 0,
          error: '本轮已超时，未尝试（可点重试）', ms: 0,
        });
        perSource.push([]);
      }
    }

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

    /** 整轮冷却：所有源都明确限流时，取最长剩余时间给界面 */
    const allLimited = stats.length > 0 && stats.every((s) => (s.retryAfterMs ?? 0) > 0);
    const retryAfterMs = allLimited
      ? Math.max(...stats.map((s) => s.retryAfterMs ?? 0))
      : undefined;

    this.log(`[pan] 搜索「${q}」→ ${items.length} 条（${summarizeSources(stats)}）`
      + (retryAfterMs ? ` · 全部限流，${Math.ceil(retryAfterMs / 1000)}s 后可重试` : ''));
    return {
      query: q, items, sources: stats, cached: false,
      ...(retryAfterMs ? { retryAfterMs } : {}),
    };
  }

  /**
   * 单个源的抓取 + 解析。
   *
   * **永不抛错**：所有失败都折算成 `stat.ok=false`，
   * 这样上层 `allSettled` 的结果里不会出现意外 reject。
   */
  private async searchOne(
    src: PanSourceConfig,
    q: string,
    opts: { skipThrottle?: boolean; state?: { gotResults: boolean } } = {},
  ): Promise<{ items: PanResource[]; stat: PanSourceStat }> {
    const t0 = Date.now();
    const url = buildSearchUrl(src.endpoint, q);
    const host = PanSearchService.hostOf(src.endpoint);

    /**
     * **按源域名独立节流**（v3.7.0）。
     *
     * 旧实现是全局 8 秒阻塞锁：A 源刚打完，B 源（完全不同的域名）也得干等 8 秒，
     * 多源时总耗时线性叠加。真机实测上游 12 秒内连打会被频控 —— 但那只是
     * **同一个源**的频控，跟别的源毫无关系。
     */
    const last = this.lastHitByHost.get(host) ?? 0;
    const since = Date.now() - last;
    if (!opts.skipThrottle && last > 0 && since < PAN_MIN_INTERVAL_MS) {
      const wait = PAN_MIN_INTERVAL_MS - since;
      this.log(`[pan] ${host} 距上次请求 ${since}ms，等 ${wait}ms（该源独立节流）`);
      await new Promise((r) => setTimeout(r, wait));
    }
    /** 冷却期内直接拒绝（403/429 后 60 秒） */
    const cool = this.cooldownUntilByHost.get(host) ?? 0;
    if (cool > Date.now()) {
      const left = cool - Date.now();
      return {
        items: [],
        stat: {
          id: src.id, name: src.name, ok: false, count: 0,
          error: `源站限流（${Math.ceil(left / 1000)} 秒后可重试）`,
          ms: 0, retryAfterMs: left,
        },
      };
    }
    this.lastHitByHost.set(host, Date.now());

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
          /**
           * **403 / 429 = 明确限流**：写 60 秒冷却并带上精确剩余时间（v3.7.0）。
           * 其它 4xx（404/405 = 接口不对）只是配置问题，不该让用户等。
           */
          if (res.status === 403 || res.status === 429) {
            this.cooldownUntilByHost.set(host, Date.now() + PAN_COOLDOWN_MS);
            lastErr = `源站限流 HTTP ${res.status}（${Math.ceil(PAN_COOLDOWN_MS / 1000)} 秒后可重试）`;
            this.log(`[pan] ${host} 明确限流 ${res.status} → 冷却 ${PAN_COOLDOWN_MS}ms`);
            return {
              items: [],
              stat: {
                id: src.id, name: src.name, ok: false, count: 0,
                error: lastErr, ms: Date.now() - t0, retryAfterMs: PAN_COOLDOWN_MS,
              },
            };
          }
          const retriable = res.status >= 500;
          lastErr = `HTTP ${res.status}${retriable ? '（源站故障，稍后重试）' : ''}`;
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
          if (items.length && opts.state) opts.state.gotResults = true;
          return {
            items,
            stat: { id: src.id, name: src.name, ok: true, count: items.length, error: '', ms: Date.now() - t0 },
          };
        }
      } catch (e) {
        const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
        lastErr = aborted ? `超时（${PAN_SOURCE_TIMEOUT_MS}ms）` : (e instanceof Error ? e.message : String(e));
        this.log(`[pan] 请求失败（第 ${attempt}/${MAX_TRIES} 次）：${lastErr}`);
        /**
         * **超时立刻收工，不补打**（v3.7.1）。
         *
         * 补打一次要多花 `1.5s + 12s`，而整轮预算只有 25s —— 一补打就
         * 把「精简词补搜」的路堵死。上游慢的时候换个词往往能中
         * （真机：同轮「肖申克的救赎」13s 拿到 40 条），所以让位。
         */
        if (aborted) break;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < MAX_TRIES) {
        /**
         * **已经有别的源拿到结果 → 不再为这个慢源补打**（v3.7.0）。
         * 用户要的是"有结果"，不是"每个源都成功"。
         */
        if (opts.state && opts.state.gotResults) {
          this.log(`[pan] ${src.name} 超时，但已有别的源出结果 → 放弃补打`);
          break;
        }
        await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
      }
    }
    /**
     * **超时 / 5xx / 网络异常 → 只报错，不写任何冷却**（v3.7.0）。
     * 这些重试就能好，锁 60 秒等于把用户按在 0 条上。
     */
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
