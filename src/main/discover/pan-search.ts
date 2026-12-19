/**
 * **多源聚合搜盘服务**（主进程）。
 *
 * 设计要点：
 *  ① **严格串行 + 单源隔离**（v4.0.0）：一次只打 1 个源，单源 7.5 秒超时，
 *     拿到 ≥6 条立刻收工；任一源挂掉/超时/风控**静默跳过**，绝不整体失败。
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
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type {
  PanResource, PanSearchResult, PanSourceConfig, PanSourceStat,
} from '../../shared/discover';
import { buildSearchUrl, normalizeKeyword, normalizePanSource, parsePansou, parseYunso, simplifyKeyword, sortPanResources, summarizeSources } from './pan-parse';
import { rankPanResources } from '../../shared/discover';

/**
 * 单源超时（ms）。
 *
 * **v4.0.1 回到 16000**：唯一可用源 `so.252035.xyz` 常态 5~13 秒，
 * v4.0.0 的 7.5 秒把常态成功全掐断（真机 3 个词全 0 条）。
 * 16000 覆盖 5~13 秒常态区间，同时仍是硬上限 —— 超了就停，不再原地补打。
 */
export const PAN_SOURCE_TIMEOUT_MS = 16000;
/** **未知速度的源**默认按这个毫秒数排（排在已知快的源之后） */
const DEFAULT_SPEED_MS = 6000;
/**
 * **单源最多发几次请求**（v3.2.0）。
 * v4.0.0：只有「HTTP 400 / 5xx」（秒回、可重试）才用掉第 2 次；**超时直接放弃换源**。
 */
const MAX_TRIES = 2;
/**
 * 5xx 补打的退避（ms）；HTTP 400 用 3000ms（站点的瞬时连打保护窗口更长）。
 * 超时一律不补打（v4.0.0）。
 */
const RETRY_BACKOFF_MS = 1500;
/** **成功结果的本地磁盘缓存时长**（v4.0.1：5 分钟 → 30 分钟，重启后秒出） */
export const PAN_CACHE_TTL_MS = 30 * 60 * 1000;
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
 * **整轮时间预算（ms）**。
 *
 * **v4.0.1 回到 24000**：单源 16 秒 + 200-OK-0 条时的精简词补搜要装得下，
 * 但仍是硬上限 —— 超时/限流立刻结束，不在这里傻等。
 */
export const PAN_ROUND_BUDGET_MS = 24000;
/** **任一源拿到这么多条就立刻结束本轮**（后面的源不再请求，省配额防封 IP） */
export const PAN_ENOUGH_ITEMS = 6;
/** 单源最多保留多少条（防止某个源刷几百条把界面拖死） */
const MAX_PER_SOURCE = 40;
/** 聚合后最多返回多少条 */
const MAX_TOTAL = 60;
/**
 * **首轮最少查几个源**（v4.0.3）。
 *
 * 有 ≥2 个不同域名的启用源时，即使第一个源已经给了很多条，也继续按
 * 速度顺序查第二个 —— 用户点一次「搜夸克片源」应该看到**多个源站**的结果
 * （每条带源名 + 渠道名），而不是被单个源的上游索引饿死。
 * 仍严格串行（并发 = 1，防封 IP），预算不够就自然停下。
 */
export const PAN_MULTI_SOURCE_TARGET = 2;

/**
 * **非 JSON / 连败后的风控冷却**（ms，v4.2.3）。
 *
 * 真机账单：`yunso` 被风控后每次返回 462 字节 PHP 报错页，
 * 但 `recordSpeed()` 只记成功样本 → 它靠历史旧速度一直排第一，
 * 每轮先卡 13 秒再轮到真正能用的源，用户体感就是"搜不动"。
 * 现在「返回非 JSON」「连续失败」都写 5 分钟冷却，直接跳过。
 */
export const PAN_RISK_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * **失败源的速度惩罚分**（v4.2.3）。
 *
 * 写进 `speedEwma` 后它自然沉到队尾；冷却到期仍失败会继续被推到队尾，
 * 绝不会再凭历史旧速度抢到第一顺位。
 */
const SPEED_PENALTY_MS = 60000;
/**
 * **跨域名并发的宽限窗口**（ms，v4.2.3）。
 *
 * 任一健康源拿到 ≥`PAN_ENOUGH_ITEMS` 条后，再等这么久看有没有更快的源
 * 也带结果回来；窗口一到就用已到手的合并返回，不必等慢源跑完
 * （慢源继续在后台跑，结果进缓存供下次命中）。
 */
export const PAN_RACE_GRACE_MS = 1500;

/** 云搜（yunso）接口的解析分派判据 */
const isYunsoEndpoint = (endpoint: string): boolean => /opensearch\.php|\/yunso\b/i.test(endpoint);

/**
 * **三层并发流式通道**（v4.4.0 真机实测，api.pansou.io）。
 *
 * 2026-12-19 实测冷词（诛仙 / 沙丘 / 狂飙）首包对比：
 * ```
 * plugins=melost,yunso              200 / 560~896ms   / quark=70~113 ← 极速首包（<1s 秒上屏）
 * tg top6 精选频道                  200 / 761~1923ms  / quark=33~63  ← 极速补流
 * src=all&refresh=false             200 / 1250~5700ms / quark=250+   ← 全量完整合集补齐
 * ```
 * 三路并行不互相阻塞（去掉旧版 `src=all` 后再睡 1.2s 重复打 `src=plugin` 的 11 秒长等）；
 * 任一通道先回立刻经 `evt:panPartial` 推上屏，遇 403/429 仍严格走落盘冷却。
 */
export const PANSOU_FAST_ENDPOINT = 'https://api.pansou.io/api/search?kw={kw}&res=merge&src=plugin&cloud_types=quark&plugins=melost,yunso';
export const PANSOU_TG_FAST_ENDPOINT = 'https://api.pansou.io/api/search?kw={kw}&res=merge&src=tg&cloud_types=quark&channels=TG654TG,kuyupan,clouddriveresources,guoman4K,XiangxiuNBB,Quark_Movies';
export const PANSOU_FULL_ENDPOINT = 'https://api.pansou.io/api/search?kw={kw}&res=merge&src=all&cloud_types=quark&refresh=false';
/** 同域名普通派生通道间隔（ms）；pansou 三路同轮并发时为 0 */
const SAME_HOST_CHANNEL_GAP_MS = 250;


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
  /**
   * **v4.2.3 新主源：api.pansou.io**。
   *
   * 2026-12-13 真机探活（严格串行、换词验真）：
   * ```
   * 流浪地球  200 / 98KB / total=281 / quark=164  1.6s
   * 黑球      200 / 49KB / total=253 / quark=164  5.0s
   * 沙丘2     200 / 37KB / total=111 / quark= 76  4.8s
   * 繁花      200 / 283KB/ total=1105/ quark=956  8.4s
   * ```
   * 换词结果真的变（每条 `note` 带真实片名）、免登录、无 Cloudflare，
   * 返回真实 `pan.quark.cn/s/<id>`。形状是标准 PanSou
   * `data.merged_by_type.quark[]`（`url` / `password` / `note` / `datetime` / `source`），
   * 现有 `parsePansou` 直接吃。
   */
  {
    id: 'pansou-io',
    name: 'PanSou 聚合',
    endpoint: 'https://api.pansou.io/api/search?kw={kw}&res=merge&src=all',
    enabled: true,
    kind: 'builtin',
  },
  /**
   * **原主源 `so.252035.xyz`：v4.2.3 降为默认关闭**。
   *
   * 2026-12-13 探活结论（4 个关键词逐个打，间隔 2s）：
   * ```
   * 流浪地球  20008ms timeout
   * 黑球      1041ms HTTP 400（"plain HTTP request was sent to HTTPS port"）
   * 沙丘2     19007ms socket timeout
   * TCP 443 直接握手超时
   * ```
   * 站点已经不健康了：留着它每轮只会白烧 16 秒预算。**保留配置项但 `enabled:false`**，
   * 站点恢复后用户可以在「搜盘源」弹窗里手动打开，不用等我们发新版。
   */
  {
    id: 'so-252035',
    name: 'PanSou 公共盘搜',
    endpoint: 'https://so.252035.xyz/api/search?kw={kw}&cloud_types=quark',
    enabled: false,
    kind: 'builtin',
  },
  /**
   * **`www.yunso.net`（云搜聚合）：v4.2.3 默认关闭**。
   *
   * 2026-12-13 探活：TCP 443 通（219ms），但接口恒返回
   * ```
   * 200 / 462 字节 / 非 JSON
   * <b>Warning</b>: require_once(.../ApiCommon.php): failed to open stream
   * ```
   * 换成 `Referer: https://www.yunso.net/` + `X-Requested-With: XMLHttpRequest`
   * 也一模一样 —— 是站点自己缺文件，不是风控能绕过的。留着它就是那个
   * 「每轮先卡 13 秒」的元凶。
   */
  {
    id: 'yunso',
    name: '云搜聚合',
    endpoint: 'https://www.yunso.net/api/opensearch.php?wd={kw}&mode=90001',
    enabled: false,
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
  /** 每个关键词**已经查过**的源 id（v4.0.2「继续从其他源搜更多」用） */
  private readonly queriedByQuery = new Map<string, Set<string>>();
  /** 并发去重：同一关键词在飞的请求只发一份 */
  private readonly inflight = new Map<string, Promise<PanSearchResult>>();
  /**
   * **在飞请求的增量订阅者**（v4.2.5）。
   *
   * 抽屉打开会自动搜一轮，用户再点「搜夸克片源」时命中 `inflight` 复用了
   * 同一个 Promise —— 旧实现直接 `return flying`，**新调用方的 onPartial
   * 永远收不到已发出的增量包**，只能干等第一轮 16 秒超时结束（实测首包 15865ms）。
   * 现在把订阅者挂到这一轮上，重启推送时逐个转发。
   */
  private readonly inflightSubs = new Map<string, Set<(p: {
    query: string;
    items: readonly PanResource[];
    sources: readonly PanSourceStat[];
    done: boolean;
    firstMs?: number;
    cached?: boolean;
    weak?: boolean;
  }) => void>>();
  /** 每个关键词**最后一次推送的包**：复用的调用方立刻补一包，不用等下一批 */
  private readonly lastPackByQuery = new Map<string, {
    query: string;
    items: readonly PanResource[];
    sources: readonly PanSourceStat[];
    done: boolean;
    firstMs?: number;
    cached?: boolean;
    weak?: boolean;
  }>();
  /**
   * **每源独立节流时间戳**（v3.7.0）：key = 源域名，value = 上次真实请求时刻。
   * 不再用一个全局锁把多源串成一条队。
   */
  private readonly lastHitByHost = new Map<string, number>();
  /**
   * **每源限流冷却截止时间**（v3.7.0）：只有 403/429 才写，超时/5xx 不写。
   *
   * ⚠ **v3.8.2 起会落盘**（`pan-cooldown.json`）。真机复现：三次连搜拿到
   * `40 / 28 条` 之后，第四次立刻被 `HTTP 403` 挡了 60 秒；此时只要
   * **退出重开应用**，内存里的冷却就没了，用户看到"刚才还能搜、现在一条都没有"，
   * 越点越被拒（每次重开都先把额度打满）。落盘之后重启也尊重站点冷却。
   */
  private readonly cooldownUntilByHost = new Map<string, number>();
  /**
   * **每个源的历史响应速度**（v4.0.0，EWMA 毫秒，key = 源 id）。
   * 严格串行时用它决定"先打谁"：快的先打，先到先显。
   */
  private readonly speedEwmaById = new Map<string, number>();
  /** 冷却落盘文件（与源配置同目录） */
  private readonly cooldownFile: string;
  /** **成功结果的磁盘缓存**（v4.0.1：`userData/discover-cache/pan-cache.json`） */
  private readonly cacheFile: string;

  constructor(opts: PanSearchOptions) {
    this.log = opts.log ?? (() => { /* 静默 */ });
    this.doFetch = opts.fetchImpl ?? fetch;
    /** `userData/pan-sources.json`：和 discover-cache 平级，不污染其它目录 */
    this.file = join(opts.userDataDir, 'pan-sources.json');
    this.cooldownFile = join(opts.userDataDir, 'pan-cooldown.json');
    this.cacheFile = join(opts.userDataDir, 'discover-cache', 'pan-cache.json');
    this.load();
    this.loadCooldown();
    this.loadCache();
  }

  /** 读磁盘缓存（只留未过期的「有结果」项；坏文件一律当空） */
  private loadCache(): void {
    try {
      if (!existsSync(this.cacheFile)) return;
      const raw = JSON.parse(readFileSync(this.cacheFile, 'utf8')) as Record<string, { at?: number; value?: PanSearchResult }>;
      const now = Date.now();
      for (const [kw, e] of Object.entries(raw ?? {})) {
        const at = Number(e?.at);
        const v = e?.value;
        if (!v || !Number.isFinite(at) || now - at >= PAN_CACHE_TTL_MS) continue;
        if (!Array.isArray(v.items) || !v.items.length) continue;
        this.cache.set(kw, { at, value: { ...v, cached: false } });
      }
      if (this.cache.size) this.log(`[pan] 恢复 ${this.cache.size} 条磁盘搜盘缓存（重启秒出）`);
    } catch { /* 坏文件 = 无缓存 */ }
  }

  /** 落盘（v4.2.7：异步写，主线程不碰同步磁盘 IO） */
  private async saveCache(): Promise<void> {
    try {
      if (!this.cache.size) return;
      const now = Date.now();
      const entries = [...this.cache.entries()]
        .filter(([, e]) => e.value.items.length > 0 && now - e.at < PAN_CACHE_TTL_MS)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 200);
      if (!entries.length) return;
      await fsp.mkdir(this.cacheFile.replace(/[^\\/]+$/, ''), { recursive: true });
      const obj: Record<string, { at: number; value: PanSearchResult }> = {};
      for (const [kw, e] of entries) obj[kw] = e;
      const tmp = `${this.cacheFile}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(obj), 'utf8');
      await fsp.rename(tmp, this.cacheFile);
    } catch { /* 写不进去不影响搜索 */ }
  }

  /** 读冷却（过期项直接丢；文件坏了一律当空，绝不因坏文件锁死搜索） */
  private loadCooldown(): void {
    try {
      if (!existsSync(this.cooldownFile)) return;
      const raw = JSON.parse(readFileSync(this.cooldownFile, 'utf8')) as Record<string, unknown>;
      const now = Date.now();
      for (const [host, v] of Object.entries(raw ?? {})) {
        const t = Number(v);
        if (Number.isFinite(t) && t > now) this.cooldownUntilByHost.set(host, t);
      }
      if (this.cooldownUntilByHost.size) {
        this.log(`[pan] 恢复 ${this.cooldownUntilByHost.size} 个未到期的源冷却（重启不重置额度）`);
      }
    } catch { /* 坏文件 = 无冷却 */ }
  }

  /** 冷却落盘（v4.2.7：异步写） */
  private async saveCooldown(): Promise<void> {
    try {
      await fsp.mkdir(this.cooldownFile.replace(/[^\\/]+$/, ''), { recursive: true });
      const now = Date.now();
      const obj: Record<string, number> = {};
      for (const [host, t] of this.cooldownUntilByHost) if (t > now) obj[host] = t;
      const tmp = `${this.cooldownFile}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(obj), 'utf8');
      await fsp.rename(tmp, this.cooldownFile);
    } catch { /* 写不进去不影响搜索 */ }
  }

  /** 清空内存 + 磁盘缓存（源配置变了，旧结果不再可信） */
  private clearCache(): void {
    this.cache.clear();
    this.queriedByQuery.clear();
    try {
      if (existsSync(this.cacheFile)) writeFileSync(this.cacheFile, '{}', 'utf8');
    } catch { /* 删不掉也不影响搜索 */ }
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
    this.clearCache();
    return this.listSources();
  }

  /** 一键恢复默认（删掉所有自定义源） */
  resetSources(): PanSourceConfig[] {
    this.sources = DEFAULT_PAN_SOURCES.map((s) => ({ ...s }));
    this.save();
    this.clearCache();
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
  async search(
    keyword: string,
    opts: {
      force?: boolean;
      /** 流式搜盘增量回调（v4.2.5）：每拿到一批就推一次合并后的全量 */
      onPartial?: (p: {
        query: string;
        items: readonly PanResource[];
        sources: readonly PanSourceStat[];
        done: boolean;
        firstMs?: number;
        cached?: boolean;
        weak?: boolean;
      }) => void;
    } = {},
  ): Promise<PanSearchResult> {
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
          try {
            opts.onPartial?.({
              query: q, items: hit.value.items, sources: hit.value.sources,
              done: true, firstMs: 0, cached: true, ...(hit.value.weak ? { weak: true } : {}),
            });
          } catch { /* 推送失败不影响结果 */ }
          return { ...hit.value, cached: true };
        }
        if (ttl === 0) this.log(`[pan] 上次 0 条且有源失败，本次不使用缓存（${q}）`);
      }
      /**
       * 同一关键词正在飞 → **复用请求，但仍给新调用方补发增量包**（v4.2.5）。
       *
       * 抽屉自动搜一轮 + 用户手动再点一次时，旧实现只 `return flying`，
       * 第二次调用的 `onPartial` 一包都收不到（首包实测 15865ms ≈ 干等到超时）。
       * 这里先补一包"当前已到手的结果"（若能读到进度），再挂上后续订阅。
       */
      const flying = this.inflight.get(q);
      if (flying) {
        if (opts.onPartial) {
          const subs = this.inflightSubs.get(q) ?? new Set();
          subs.add(opts.onPartial);
          this.inflightSubs.set(q, subs);
          const lastPack = this.lastPackByQuery.get(q);
          if (lastPack) { try { opts.onPartial({ ...lastPack }); } catch { /* */ } }
        }
        return flying;
      }
    }

    /**
     * 把 `onPartial` 包一层 fan-out：本轮自己的调用方 + 后续复用这一轮的订阅者。
     */
    type Pack = {
      query: string;
      items: readonly PanResource[];
      sources: readonly PanSourceStat[];
      done: boolean;
      firstMs?: number;
      cached?: boolean;
      weak?: boolean;
    };
    const own = opts.onPartial as ((p: Pack) => void) | undefined;
    const fanout = (p: Pack): void => {
      this.lastPackByQuery.set(q, p);
      try { own?.(p); } catch { /* */ }
      const subs = this.inflightSubs.get(q);
      if (subs) for (const fn of subs) { try { fn(p); } catch { /* */ } }
    };

    const p = this.doSearch(q, fanout);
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
        await this.saveCache();
      } else {
        this.log(`[pan] 0 条且有源失败 → 不写缓存（${q}）`);
      }
      return r;
    } finally {
      if (this.inflight.get(q) === p) {
        this.inflight.delete(q);
        this.inflightSubs.delete(q);
        this.lastPackByQuery.delete(q);
      }
    }
  }

  /**
   * 仅当**全部**启用源都还在限流冷却里时返回剩余毫秒（最短剩余时间）；
   * 只要还有任意 1 个健康源未冷却就返回 0，绝不因单源限流连坐封杀健康源。
   */
  private cooldownLeft(active: readonly PanSourceConfig[]): number {
    if (!active.length) return 0;
    const now = Date.now();
    let minLeft = Number.POSITIVE_INFINITY;
    for (const s of active) {
      const until = this.cooldownUntilByHost.get(PanSearchService.hostOf(s.endpoint)) ?? 0;
      if (until <= now) return 0;
      minLeft = Math.min(minLeft, until - now);
    }
    return Number.isFinite(minLeft) ? minLeft : 0;
  }

  private async doSearch(
    q: string,
    onPartial?: (p: {
      query: string;
      items: readonly PanResource[];
      sources: readonly PanSourceStat[];
      done: boolean;
      firstMs?: number;
      cached?: boolean;
      weak?: boolean;
    }) => void,
  ): Promise<PanSearchResult> {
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

    const deadline = Date.now() + PAN_ROUND_BUDGET_MS;
    /** 记录**真正发出过请求**的源：没轮到的留给「继续从其他源搜更多」 */
    const attempted = new Set<string>();
    const t0 = Date.now();

    /**
     * **流式增量聚合**（v4.2.5）。
     *
     * 旧实现：`for ... await` 串行等所有源跑完才返回 → 用户盯着转圈 5~13 秒。
     * 现在把内置 pansou 拆成两条通道（极速 all / 完整 plugin），再叠加所有启用源：
     *   · **同域名串行**（仍是最不容易被 403 的形态）；
     *   · **跨域名并发**（不同源互不拖累，任一回来立刻 merge 推送）；
     *   · 每次推的都是合并去重后的全量，前端整表替换即可。
     */
    const stats: PanSourceStat[] = [];
    const items: PanResource[] = [];
    const seen = new Set<string>();
    const state = { gotResults: false };
    let firstMs: number | undefined;

    const flush = (done: boolean): void => {
      if (!onPartial) return;
      const ranked = rankPanResources(items, [], q);
      try {
        onPartial({
          query: q,
          items: ranked.items,
          sources: [...stats],
          done,
          ...(firstMs !== undefined ? { firstMs } : {}),
          ...(ranked.weak ? { weak: true } : {}),
        });
      } catch { /* 推送失败不影响结果 */ }
    };

    /** 通道 = 源 + 同域名最小间隔；pansou 三路同轮并行抢跑首包，其他源按域名串行 */
    interface Channel {
      readonly src: PanSourceConfig;
      readonly minIntervalMs: number;
      readonly host: string;
      readonly ownerId: string;
      readonly groupKey: string;
    }
    const channels: Channel[] = [];
    const pansou = active.find((s) => s.id === 'pansou-io');
    if (pansou) {
      const pHost = PanSearchService.hostOf(PANSOU_FAST_ENDPOINT);
      channels.push({
        src: { ...pansou, id: 'pansou-io#fast', name: 'PanSou 极速', endpoint: PANSOU_FAST_ENDPOINT },
        minIntervalMs: 0,
        host: pHost,
        ownerId: pansou.id,
        groupKey: `${pHost}#fast`,
      });
      channels.push({
        src: { ...pansou, id: 'pansou-io#tg', name: 'PanSou 频道', endpoint: PANSOU_TG_FAST_ENDPOINT },
        minIntervalMs: 0,
        host: pHost,
        ownerId: pansou.id,
        groupKey: `${pHost}#tg`,
      });
      channels.push({
        src: { ...pansou, id: 'pansou-io#full', name: 'PanSou 全量', endpoint: PANSOU_FULL_ENDPOINT },
        minIntervalMs: 0,
        host: pHost,
        ownerId: pansou.id,
        groupKey: `${pHost}#full`,
      });
    }
    for (const s of active) {
      if (s.id === 'pansou-io') continue;
      const h = PanSearchService.hostOf(s.endpoint);
      channels.push({
        src: s, minIntervalMs: PAN_MIN_INTERVAL_MS,
        host: h, ownerId: s.id, groupKey: h,
      });
    }

    /** 按组分组：组内串行，组间并发（pansou 三路并行抢跑，560~900ms 即出首包） */
    const groups = new Map<string, Channel[]>();
    for (const ch of channels) {
      const g = groups.get(ch.groupKey);
      if (g) g.push(ch);
      else groups.set(ch.groupKey, [ch]);
    }

    void SAME_HOST_CHANNEL_GAP_MS;

    await Promise.all([...groups.values()].map(async (group) => {
      for (const ch of group) {
        const host = ch.host;
        const cool = this.cooldownUntilByHost.get(host) ?? 0;
        if (cool > Date.now()) {
          const rest = cool - Date.now();
          stats.push({
            id: ch.src.id, name: ch.src.name, ok: false, count: 0,
            error: `源站限流（${Math.ceil(rest / 1000)} 秒后可重试）`, ms: 0, retryAfterMs: rest,
          });
          flush(false);
          continue;
        }
        if (deadline - Date.now() <= 800) {
          stats.push({ id: ch.src.id, name: ch.src.name, ok: false, count: 0, error: '本轮预算用尽，未尝试（可点重试）', ms: 0 });
          flush(false);
          continue;
        }
        attempted.add(ch.ownerId);
        const one = await this.searchOne(ch.src, q, { state, deadline, minIntervalMs: ch.minIntervalMs });
        stats.push(one.stat);
        /** 双通道同源：fast 样本记到 ownerId，失败源计入惩罚分 */
        if (!ch.src.id.includes('#') || ch.src.id.endsWith('#fast')) {
          this.recordSpeed(ch.ownerId, one.stat);
        }
        for (const it of one.items) {
          if (seen.has(it.shareId)) continue;
          seen.add(it.shareId);
          items.push(it);
          if (items.length >= MAX_TOTAL) break;
        }
        if (items.length && firstMs === undefined) {
          firstMs = Date.now() - t0;
          this.log(`[pan] 「${q}」首包 ${firstMs}ms（${items.length} 条，${ch.src.name}）`);
        }
        /** 一回来就推：慢源还在飞，用户已经能点播了 */
        flush(false);
      }
    }));

    const allLimited = stats.length > 0 && stats.every((s) => (s.retryAfterMs ?? 0) > 0);
    const retryAfterMs = allLimited ? Math.max(...stats.map((s) => s.retryAfterMs ?? 0)) : undefined;
    this.log(`[pan] 搜索「${q}」→ ${items.length} 条（${summarizeSources(stats)}）`
      + (retryAfterMs ? ` · 全部限流，${Math.ceil(retryAfterMs / 1000)}s 后可重试` : ''));

    /**
     * **自动关键词降级补搜**（v3.7.0 起）。
     *
     * ⚠ **v4.0.1 收紧判据：只有「源站 200 OK 且真的 0 条」才补搜。**
     * 超时/403/429/网络错误之后再换词只会多烧一次配额。
     */
    const allSourcesOk = stats.length > 0 && stats.every((s) => s.ok);
    if (!items.length && allSourcesOk) {
      const alt = simplifyKeyword(q);
      if (alt && alt !== q && deadline - Date.now() >= 2000) {
        this.log(`[pan] 「${q}」0 条（源站 200 OK）→ 用精简词「${alt}」补搜一次（剩余 ${Math.round((deadline - Date.now()) / 1000)}s）`);
        const r2 = await this.runAll(active, alt, deadline, attempted);
        if (r2.items.length) {
          this.log(`[pan] 精简词补搜成功：${alt} → ${r2.items.length} 条`);
          items.push(...r2.items);
          stats.push(...r2.sources);
          flush(true);
          return this.withRemaining({ ...r2, query: q, usedQuery: alt }, q, active, attempted);
        }
        this.log(`[pan] 精简词补搜也 0 条：${alt}`);
      } else if (alt && alt !== q) {
        this.log(`[pan] 「${q}」0 条，预算不足 → 跳过精简词补搜`);
      }
    } else if (!items.length) {
      this.log(`[pan] 「${q}」0 条且有源失败（超时/限流/网络）→ 不再补搜，直接如实报错`);
    }

    const ranked = rankPanResources(items, [], q);
    const value: PanSearchResult = {
      query: q,
      items: ranked.items,
      sources: stats,
      cached: false,
      ...(ranked.weak ? { weak: true } : {}),
      ...(retryAfterMs ? { retryAfterMs } : {}),
    };
    flush(true);
    return this.withRemaining(value, q, active, attempted);
  }

  /** 把"还有几个源没查"写进结果，并登记本次已查过的源（v4.0.2） */
  private withRemaining(
    r: PanSearchResult,
    q: string,
    active: readonly PanSourceConfig[],
    attempted: ReadonlySet<string>,
  ): PanSearchResult {
    const done = this.queriedByQuery.get(q) ?? new Set<string>();
    for (const id of attempted) done.add(id);
    this.queriedByQuery.set(q, done);
    const remaining = active.filter((s) => !done.has(s.id)).length;
    return { ...r, remainingSources: remaining };
  }

  /**
   * **继续从其他源搜更多**（v4.0.2）：只打上次没轮到的启用源，
   * 结果按 `shareId` 合并进缓存，不再重复请求已查过的源。
   * 用户显式点一次才跑 —— 平时仍保持"够 6 条就停"的省配额形态。
   */
  async searchMore(qRaw: string): Promise<PanSearchResult> {
    const q = normalizeKeyword(String(qRaw || ''));
    if (!q) return { query: q, items: [], sources: [], cached: false, remainingSources: 0 };
    const active = this.sources.filter((s) => s.enabled);
    const done = this.queriedByQuery.get(q) ?? new Set<string>();
    const rest = active.filter((s) => !done.has(s.id));
    const prev = this.cache.get(q)?.value;
    if (!rest.length) {
      return { ...(prev ?? { query: q, items: [], sources: [], cached: false }), remainingSources: 0, cached: !!prev };
    }
    this.log(`[pan] 「${q}」继续搜更多 → 还有 ${rest.length} 个源：${rest.map((s) => s.name).join(' / ')}`);
    const deadline = Date.now() + PAN_ROUND_BUDGET_MS;
    const attempted = new Set<string>();
    const r = await this.runAll(rest, q, deadline, attempted);
    const mergedSeen = new Set<string>();
    const merged: PanResource[] = [];
    for (const it of [...(prev?.items ?? []), ...r.items]) {
      if (mergedSeen.has(it.shareId)) continue;
      mergedSeen.add(it.shareId);
      merged.push(it);
    }
    const value: PanSearchResult = {
      query: q,
      items: rankPanResources(merged, [], q).items,
      sources: [...(prev?.sources ?? []), ...r.sources],
      cached: false,
      ...(rankPanResources(merged, [], q).weak ? { weak: true } : {}),
    };
    const withRest = this.withRemaining(value, q, active, attempted);
    this.cache.set(q, { at: Date.now(), value: withRest });
    await this.saveCache();
    return withRest;
  }

  /** 按历史速度排源：快的在前；冷却中的排到最后（本轮只登记状态，不打请求） */
  private orderBySpeed(list: readonly PanSourceConfig[]): PanSourceConfig[] {
    const now = Date.now();
    const score = (s: PanSourceConfig): number => {
      const cool = this.cooldownUntilByHost.get(PanSearchService.hostOf(s.endpoint)) ?? 0;
      if (cool > now) return Number.MAX_SAFE_INTEGER;
      return this.speedEwmaById.get(s.id) ?? DEFAULT_SPEED_MS;
    };
    return [...list].sort((a, b) => score(a) - score(b));
  }

  /** 记录 EWMA 速度（成功按真实耗时；非限流失败施加惩罚分，避免坏源凭历史旧速度霸占队首） */
  private recordSpeed(id: string, stat: PanSourceStat): void {
    const prev = this.speedEwmaById.get(id);
    if (!stat.ok) {
      if ((stat.retryAfterMs ?? 0) > 0) return;
      this.speedEwmaById.set(id, prev === undefined ? SPEED_PENALTY_MS : Math.min(SPEED_PENALTY_MS, prev * 0.5 + SPEED_PENALTY_MS * 0.5));
      return;
    }
    this.speedEwmaById.set(id, prev === undefined ? stat.ms : prev * 0.6 + stat.ms * 0.4);
  }

  /**
   * **一轮严格串行聚合**（v4.0.0，供首轮与降级补搜复用）。
   *
   * 全网在飞请求硬上限 = **1**：`for ... await` 逐个打，拿到 ≥6 条立刻收工。
   * 这样站点永远只看到一条单线请求流，是我们自己最不容易被 403 的形态。
   */
  private async runAll(
    active: readonly PanSourceConfig[],
    q: string,
    deadline: number,
    /** 真正发出过请求的源 id（`searchMore` 靠它跳过已查过的源） */
    attempted?: Set<string>,
  ): Promise<PanSearchResult> {
    const stats: PanSourceStat[] = [];
    const items: PanResource[] = [];
    const seen = new Set<string>();
    const state = { gotResults: false };
    /** 首轮至少查这么多个源（有第二个源时不再"够 6 条就停"） */
    const sourceTarget = Math.min(active.length, PAN_MULTI_SOURCE_TARGET);
    let okRuns = 0;

    for (const src of this.orderBySpeed(active)) {
      const host = PanSearchService.hostOf(src.endpoint);
      const cool = this.cooldownUntilByHost.get(host) ?? 0;
      if (cool > Date.now()) {
        const left = cool - Date.now();
        stats.push({
          id: src.id, name: src.name, ok: false, count: 0,
          error: `源站限流（${Math.ceil(left / 1000)} 秒后可重试）`, ms: 0, retryAfterMs: left,
        });
        continue;
      }
      const left = deadline - Date.now();
      if (left <= 800) {
        stats.push({ id: src.id, name: src.name, ok: false, count: 0, error: '本轮预算用尽，未尝试（可点重试）', ms: 0 });
        continue;
      }
      /** ← 这里就是"单飞"：await 完一个源才轮到下一个 */
      attempted?.add(src.id);
      const one = await this.searchOne(src, q, { state, deadline });
      stats.push(one.stat);
      if (one.stat.ok) okRuns += 1;
      this.recordSpeed(src.id, one.stat);
      for (const it of one.items) {
        if (seen.has(it.shareId)) continue;
        seen.add(it.shareId);
        items.push(it);
        if (items.length >= MAX_TOTAL) break;
      }
      /**
       * 收工判据（v4.0.3）：
       *  · 有 ≥2 个启用源 → 查满前 2 个可用源（合并去重展示多源结果）；
       *  · 只有一个源 → 保留旧的"够 6 条就停"，省配额。
       */
      if (okRuns >= sourceTarget) {
        if (sourceTarget >= 2) {
          this.log(`[pan] 「${q}」已按速度查满 ${okRuns} 个源（共 ${items.length} 条）→ 本轮停止`);
        } else if (items.length >= PAN_ENOUGH_ITEMS) {
          this.log(`[pan] 「${q}」已拿到 ${items.length} 条（≥${PAN_ENOUGH_ITEMS}）→ 本轮停止，后续源不再请求`);
        }
        break;
      }
    }

    /** 整轮冷却：所有源都明确限流时，取最长剩余时间给界面 */
    const allLimited = stats.length > 0 && stats.every((s) => (s.retryAfterMs ?? 0) > 0);
    const retryAfterMs = allLimited
      ? Math.max(...stats.map((s) => s.retryAfterMs ?? 0))
      : undefined;

    this.log(`[pan] 搜索「${q}」→ ${items.length} 条（${summarizeSources(stats)}）`
      + (retryAfterMs ? ` · 全部限流，${Math.ceil(retryAfterMs / 1000)}s 后可重试` : ''));
    /** 相关性排序 + Tier 0 垃圾过滤（v4.0.3） */
    const ranked = rankPanResources(items, [], q);
    return {
      query: q, items: ranked.items, sources: stats, cached: false,
      ...(ranked.weak ? { weak: true } : {}),
      ...(retryAfterMs ? { retryAfterMs } : {}),
    };
  }

  /**
   * 单个源的抓取 + 解析。
   *
   * **永不抛错**：所有失败都折算成 `stat.ok=false`，
   * 这样串行轮里一个源出错不会打断后面的源。
   */
  private async searchOne(
    src: PanSourceConfig,
    q: string,
    opts: {
      state?: { gotResults: boolean };
      deadline?: number;
      /** 同域名最小间隔覆盖（流式双通道用 1.2s，默认 4s） */
      minIntervalMs?: number;
    } = {},
  ): Promise<{ items: PanResource[]; stat: PanSourceStat }> {
    const t0 = Date.now();
    const url = buildSearchUrl(src.endpoint, q);
    const host = PanSearchService.hostOf(src.endpoint);
    /** 剩余预算：超时与退避都不能越过整轮的绝对截止时间 */
    const remaining = (): number => (opts.deadline ?? Number.POSITIVE_INFINITY) - Date.now();
    const minInterval = opts.minIntervalMs ?? PAN_MIN_INTERVAL_MS;

    /** **按源域名独立节流**：同源最小间隔 `PAN_MIN_INTERVAL_MS`，不占用整轮以外的额外等待 */
    const last = this.lastHitByHost.get(host) ?? 0;
    const since = Date.now() - last;
    if (last > 0 && since < minInterval) {
      const wait = Math.min(minInterval - since, Math.max(0, remaining()));
      this.log(`[pan] ${host} 距上次请求 ${since}ms，等 ${wait}ms（该源独立节流）`);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    if (remaining() <= 0) {
      return {
        items: [],
        stat: { id: src.id, name: src.name, ok: false, count: 0, error: '本轮预算用尽，未尝试（可点重试）', ms: Date.now() - t0 },
      };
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
      /** 单次超时不能越过整轮截止时间 */
      const budget = Math.min(PAN_SOURCE_TIMEOUT_MS, Math.max(1000, remaining()));
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), budget);
      try {
        const res = await this.doFetch(url, { method: 'GET', headers: HEADERS, signal: ac.signal });
        if (!res.ok) {
          /**
           * **403 / 429 = 明确限流**：写 60 秒冷却并带上精确剩余时间（v3.7.0）。
           * 其它 4xx（404/405 = 接口不对）只是配置问题，不该让用户等。
           */
          if (res.status === 403 || res.status === 429) {
            this.cooldownUntilByHost.set(host, Date.now() + PAN_COOLDOWN_MS);
            /** 落盘：重启应用也要尊重站点冷却（否则每次重开都先把额度打满） */
            await this.saveCooldown();
            lastErr = `源站限流 HTTP ${res.status}（${Math.ceil(PAN_COOLDOWN_MS / 1000)} 秒后可重试）`;
            this.log(`[pan] ${host} 明确限流 ${res.status} → 冷却 ${PAN_COOLDOWN_MS}ms（已落盘）`);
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
          /**
           * **HTTP 400 要重试，不能当"接口不对"立刻放弃**（v3.8.2 真机）。
           *
           * 实测账单：3 个词刚成功拿到 40/3/40 条，紧接着同一进程再搜
           * 「流浪地球」「繁花」→ **0.6~0.8 秒内返回 HTTP 400**。
           * 这不是路径错了（上一秒还在正常返回 JSON），而是站点的
           * **瞬时拒绝**（短时间连打的保护）。旧实现把它归进
           * "4xx = 配置问题，立刻返回"，用户看到的就是「这次没搜到」。
           *
           * 现在把 400 也算可重试：退避 1.5s 再打一次，正常就会过。
           * 401/403/404/405 仍是配置错误，绝不重试。
           */
          if (res.status === 400) {
            this.log(`[pan] 上游 HTTP 400（瞬时拒绝，第 ${attempt}/${MAX_TRIES} 次）→ 将退避重试`);
            lastErr = `HTTP 400（源站瞬时拒绝，已重试）`;
            continue;
          }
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
            /** 风控页（Cloudflare / PHP 报错页）写入 5 分钟风控冷却并跳过 */
            this.cooldownUntilByHost.set(host, Date.now() + PAN_RISK_COOLDOWN_MS);
            await this.saveCooldown();
            return {
              items: [],
              stat: { id: src.id, name: src.name, ok: false, count: 0, error: '返回的不是 JSON（可能被风控）', ms: Date.now() - t0 },
            };
          }
          const all = isYunsoEndpoint(src.endpoint)
            ? parseYunso(json, src.name)
            : parsePansou(json, src.name);
          const items = sortPanResources(all, [], q).slice(0, MAX_PER_SOURCE);
          if (items.length && opts.state) opts.state.gotResults = true;
          return {
            items,
            stat: { id: src.id, name: src.name, ok: true, count: items.length, error: '', ms: Date.now() - t0 },
          };
        }
      } catch (e) {
        const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message));
        lastErr = aborted ? `超时（${budget}ms）` : (e instanceof Error ? e.message : String(e));
        this.log(`[pan] 请求失败（第 ${attempt}/${MAX_TRIES} 次）：${lastErr}`);
        /**
         * **超时不再补打同一个源**（v4.0.0）。
         *
         * 串行之后"换个源/换个词"比"原地再等一遍"有价值得多：
         * 7.5 秒都没回，再打一次只会把整轮预算吃光，用户看到的是转圈更久、结果更少。
         */
        if (aborted) break;
      } finally {
        clearTimeout(timer);
      }
      if (attempt < MAX_TRIES) {
        /** 已经有源拿到结果 → 不为这个慢源补打 */
        if (opts.state && opts.state.gotResults) {
          this.log(`[pan] ${src.name} 未返回，但已有源出结果 → 放弃补打`);
          break;
        }
        /** 剩余预算装不下"退避 + 一次请求"就别补打了 */
        const isInstantReject = /HTTP 400/.test(lastErr);
        const backoff = isInstantReject ? 3000 : RETRY_BACKOFF_MS;
        if (remaining() < backoff + 1000) {
          this.log(`[pan] ${src.name} 剩余预算不足（${Math.max(0, Math.round(remaining()))}ms）→ 放弃补打`);
          break;
        }
        this.log(`[pan] ${src.name} 退避 ${backoff}ms 后补打（原因：${lastErr}）`);
        await new Promise((r) => setTimeout(r, backoff));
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
