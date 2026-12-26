/**
 * **发现大厅数据服务**（主进程）。
 *
 * 三件事：
 *  ① 真实豆瓣公开接口（主进程直连，带标准浏览器 UA/Referer）
 *  ② 30 分钟本地磁盘 + 内存双层缓存（避免频繁请求被豆瓣限流）
 *  ③ **海报代理**：豆瓣图床有防盗链 —— 实测（tools/_probe-douban2.cjs）
 *     `Referer: https://movie.douban.com/` → 200
 *     无 Referer → **418**
 *     `Referer: https://evil.example.com/` → **403**
 *     所以浏览器里直接 `<img src="https://img3.doubanio.com/...">` 从我们的
 *     `star://app` 页面里加载一定 418/403 裂图，`referrerPolicy="no-referrer"`
 *     只会让它变成 418（不是"能出图"）。唯一解是**主进程代理**：主进程带正确
 *     Referer 取回字节，再以 `data:` 或本地临时文件给渲染层。
 *     这里选 `data:` —— 无临时文件、无残留、也能走缓存。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { RateLimitedHttpClient } from '../net/http-client';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import {
  type CacheEntry, type DiscoverCategory, type DiscoverItem, type DiscoverSort, type DiscoverSubjectDetail,
  CHART_TYPE, CATEGORY_TAG, REXXAR_COLLECTION, categoryType, cacheFresh, isDoubanImage, mergeUnique,
  normalizePoster, parseChartTopList, parseRexxarCollection, parseSearchSubjects, parseSubjectAbstract, parseSuggest,
  sortItems,
} from './types';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const MOBILE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const DOUBAN_REFERER = 'https://movie.douban.com/';
const DOUBAN_MOBILE_REFERER = 'https://m.douban.com/movie/';
const SEARCH_LIMIT = 24;
/**
 * **每批海报数**（v4.0.1：4 → 8）。
 * 渲染层按 6 张一批拿（Hero + 首屏一排），服务端一次多备一点也不亏 ——
 * 图床按 `img*.doubanio.com` 分域名，4 路并发是安全的。
 */
const POSTER_CONCURRENCY = 8;
/**
 * 海报磁盘缓存版本号。
 *
 * 写进文件名，**改坏过的缓存自然失效** —— 不需要让用户去手动清目录。
 * v1 时代用 `text`（UTF-8 解码）当字节源，存下来的 base64 是损坏的，
 * 升级到 v2 后旧文件直接不再命中。
 */
const POSTER_CACHE_VERSION = 2;

/**
 * **海报二进制磁盘缓存版本**（v4.2.1）。
 *
 * 与上面的 base64 缓存并存但互不覆盖：`poster-bin-v3-<hash>.bin` 里
 * 是**原始图片字节**（不做 base64），主进程读出来可以 `new Response(bytes)`
 * 直接吐给 Chromium，也可以就地算 Content-Type —— 省掉一次编解码。
 */
const POSTER_BIN_CACHE_VERSION = 3;

/**
 * 海报二进制内存 LRU 上限（v4.2.1，120 张）。
 *
 * 一张海报 ~150KB，120 张 ≈ 18MB —— 够铺满「首屏 24 + 详情 + 历史页」，
 * 又不会像无上限 Map 那样逛一小时发现页后吃掉几百 MB。
 */
const POSTER_BIN_MEM_MAX = 120;

/**
 * **字节 → 图片 MIME**（v4.2.1，按文件魔数判）。
 *
 * 二进制缓存命中时没有 HTTP 头可读，只能靠魔数反推 Content-Type；
 * 顺便当作**缓存完整性校验**：认不出来说明文件是半截的/坏的，
 * 调用方会删掉重取（返回空串）。
 */
export function mimeOfImageBytes(b: Buffer): string {
  if (!b || b.length < 4) return '';
  /** JPEG: FF D8 FF */
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  /** PNG: 89 50 4E 47 0D 0A 1A 0A */
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  /** GIF: 47 49 46 38 */
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  /** WebP: 52 49 46 46 .... 57 45 42 50 */
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b.length >= 12 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return '';
}

/**
 * 粗验 `data:image/...;base64,...` 是否真的是一张图。
 *
 * 只看前缀是不够的：损坏的 base64 前缀依然合法（历史 bug）。
 * 这里解出前 12 个字节，比对 JPEG / PNG / GIF / WebP 的魔数。
 */
export function isPlausibleImageDataUrl(dataUrl: string): boolean {
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/i.exec(dataUrl.trim());
  if (!m) return false;
  let head: Buffer;
  try {
    head = Buffer.from(m[1]!.slice(0, 24), 'base64');
  } catch {
    return false;
  }
  if (head.length < 4) return false;
  /** JPEG: FF D8 FF */
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;
  /** PNG: 89 50 4E 47 0D 0A 1A 0A */
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return true;
  /** GIF: 47 49 46 38 */
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x38) return true;
  /** WebP: 52 49 46 46 ... 57 45 42 50 */
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) return true;
  return false;
}

export interface DiscoverPage {
  readonly items: readonly DiscoverItem[];
  /** 是否还有下一页（豆瓣 search_subjects 靠 page_start 翻页） */
  readonly hasMore: boolean;
  /** 本次实际用的 page_start（渲染层下次拿它 + items.length） */
  readonly nextStart: number;
  /** 命中缓存时为 true（真机验收要能区分"真的拉到了"和"读的缓存"） */
  readonly cached: boolean;
}

export interface DiscoverServiceOptions {
  /** 缓存目录（userData 下）；不给就只用内存 */
  readonly cacheDir?: string;
  readonly http?: RateLimitedHttpClient;
  readonly now?: () => number;
  /** 注入 fetch（测试用） */
  readonly fetchImpl?: typeof fetch;
  readonly log?: (line: string) => void;
}

interface DiskCache {
  readonly at: number;
  readonly items: readonly DiscoverItem[];
}

export class DiscoverService {
  private readonly http: RateLimitedHttpClient;
  /**
   * **光图床专用客户端**（v4.0.1）。
   *
   * 图床和豆瓣 JSON 接口是两套频控：
   * `img*.doubanio.com` 是纯 CDN（一张图几十 KB，4 路并发 + 80ms 间隔完全安全），
   * 而 `movie.douban.com` 的 JSON 接口 320ms/2 路都不能松。
   * 共用一条队列时，24 张海报会把 JSON 请求挤在后面 —— 这就是"打开首页等十几秒"。
   */
  private readonly imgHttp: RateLimitedHttpClient;
  private readonly now: () => number;
  private readonly cacheDir: string | null;
  private readonly log: (line: string) => void;
  private readonly mem = new Map<string, CacheEntry<readonly DiscoverItem[]>>();
  private readonly detailMem = new Map<string, CacheEntry<DiscoverSubjectDetail>>();
  /** 海报 data: URL 缓存（同一张图不重复取） */
  private readonly posterMem = new Map<string, CacheEntry<string>>();
  /**
   * **海报原始字节 LRU**（v4.2.1）：`star://poster` 走这条，上限 120 张。
   * Map 的插入顺序就是 LRU 顺序（命中时 delete+set 把它推到末尾）。
   */
  private readonly posterBinMem = new Map<string, { at: number; bytes: Buffer; mime: string }>();
  /** 正在下载的海报合并去重（同一张图并发请求不重复打图床与竞写 `.tmp`） */
  private readonly posterInflight = new Map<string, Promise<{ bytes: Buffer; mime: string } | null>>();
  private tmpSeq = 0;
  /** 正在后台刷新的 key（同一 key 不重复打） */
  private readonly refreshing = new Set<string>();

  constructor(opts: DiscoverServiceOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.cacheDir = opts.cacheDir ?? null;
    this.log = opts.log ?? (() => { /* 静默 */ });
    this.http = opts.http ?? new RateLimitedHttpClient({
      gapSameHostMs: 320,
      maxConcurrencyPerHost: 2,
      fetchImpl: opts.fetchImpl,
    });
    this.imgHttp = opts.http ?? new RateLimitedHttpClient({
      gapSameHostMs: 80,
      maxConcurrencyPerHost: 4,
      fetchImpl: opts.fetchImpl,
    });
    if (this.cacheDir) {
      try { mkdirSync(this.cacheDir, { recursive: true }); } catch { /* 已存在 */ }
    }
  }

  /* ---------------- 分类列表 ---------------- */

  async list(
    cat: DiscoverCategory,
    sort: DiscoverSort,
    start = 0,
    opts: { force?: boolean } = {},
  ): Promise<Result<DiscoverPage>> {
    const key = `${cat}|${sort}|${start}`;
    const cached = this.mem.get(key);
    if (!opts.force && cacheFresh(cached, this.now())) {
      return ok({ items: cached!.value, hasMore: cached!.value.length >= SEARCH_LIMIT, nextStart: start + cached!.value.length, cached: true });
    }
    /** 翻页 / 重启都用磁盘缓存 —— **SWR：有旧缓存就 10ms 内先给，别让用户看骨架屏** */
    if (!opts.force) {
      const disk = await this.readDisk(key);
      if (disk && disk.value.length) {
        this.mem.set(key, disk);
        const fresh = cacheFresh(disk, this.now());
        if (!fresh) {
          /** 过期了就在后台静默拉一次写盘：这次先显示旧的，下次进来就是新的 */
          this.log(`[discover] ${key} 缓存过期 → 先返回旧列表，后台刷新`);
          void this.refreshInBackground(key, cat, sort, start);
        }
        return ok({ items: disk.value, hasMore: disk.value.length >= SEARCH_LIMIT, nextStart: start + disk.value.length, cached: true });
      }
    }

    const fetched = cat === 'top' ? await this.fetchChart(cat, sort, start) : await this.fetchSearch(cat, sort, start);
    if (!fetched.ok) return fetched;

    this.mem.set(key, { at: this.now(), value: fetched.data });
    await this.writeDisk(key, fetched.data);
    return ok({ items: fetched.data, hasMore: fetched.data.length >= SEARCH_LIMIT, nextStart: start + fetched.data.length, cached: false });
  }

  /** **后台静默刷新**（SWR 的第二半）：不 await，失败完全静默 */
  private async refreshInBackground(
    key: string,
    cat: DiscoverCategory,
    sort: DiscoverSort,
    start: number,
  ): Promise<void> {
    if (this.refreshing.has(key)) return;
    this.refreshing.add(key);
    try {
      const fetched = cat === 'top' ? await this.fetchChart(cat, sort, start) : await this.fetchSearch(cat, sort, start);
      if (!fetched.ok || !fetched.data.length) return;
      this.mem.set(key, { at: this.now(), value: fetched.data });
      await this.writeDisk(key, fetched.data);
      this.log(`[discover] 后台刷新完成 ${key} → ${fetched.data.length} 条`);
    } catch { /* 静默：旧列表照用 */ } finally {
      this.refreshing.delete(key);
    }
  }

  private async fetchRexxar(cat: DiscoverCategory, sort: DiscoverSort, start: number): Promise<Result<readonly DiscoverItem[]>> {
    const col = REXXAR_COLLECTION[cat];
    if (!col) return fail(appError('BAD_INPUT', '未知豆瓣集合'));
    const url = `https://m.douban.com/rexxar/api/v2/subject_collection/${col}/items?start=${start}&count=${SEARCH_LIMIT}&items_only=1&for_mobile=1`;
    const r = await this.requestJson(url, true);
    if (!r.ok) return r;
    const items = parseRexxarCollection(r.data);
    if (!items.length) return fail(appError('NETWORK', '豆瓣移动端集合返回空列表'));
    return ok(sortItems(items, sort));
  }

  private async fetchSearch(cat: DiscoverCategory, sort: DiscoverSort, start: number): Promise<Result<readonly DiscoverItem[]>> {
    /* v5.0.2：优先走移动端 Rexxar 接口（规避桌面 /j/* HTTP 403 拦截），失败再回退桌面接口 */
    const rx = await this.fetchRexxar(cat, sort, start);
    if (rx.ok && rx.data.length > 0) return rx;
    const tag = CATEGORY_TAG[cat];
    const type = categoryType(cat);
    const url = `https://movie.douban.com/j/search_subjects?type=${type}&tag=${encodeURIComponent(tag)}&page_limit=${SEARCH_LIMIT}&page_start=${start}`;
    const r = await this.requestJson(url);
    if (!r.ok) return r;
    const items = parseSearchSubjects(r.data);
    return ok(sortItems(items, sort));
  }

  /**
   * 豆瓣高分：优先走 Rexxar `movie_top250`（支持分页），失败再回退桌面 `chart/top_list`。
   */
  private async fetchChart(cat: DiscoverCategory, sort: DiscoverSort, start = 0): Promise<Result<readonly DiscoverItem[]>> {
    const rx = await this.fetchRexxar(cat, sort, start);
    if (rx.ok && rx.data.length > 0) return rx;
    const type = cat === 'anime' ? 'anime' : 'movie';
    const code = CHART_TYPE[type];
    const url = `https://movie.douban.com/j/chart/top_list?type=${code}&interval_id=100:90&action=&start=${start}&limit=${SEARCH_LIMIT}`;
    const r = await this.requestJson(url);
    if (!r.ok) return r;
    const items = parseChartTopList(r.data);
    return ok(sortItems(items, sort));
  }

  /* ---------------- 搜索 ---------------- */

  async search(query: string): Promise<Result<readonly DiscoverItem[]>> {
    const q = query.trim();
    if (!q) return fail(appError('BAD_INPUT', '搜索词不能为空。'));
    const key = `search|${q}`;
    const cached = this.mem.get(key);
    if (cacheFresh(cached, this.now())) return ok(cached!.value);

    /**
     * **带退避的轻量重试**（v3.7.0，v5.0.4 遇 403/418 风控立刻短路不放大请求）。
     */
    const trySuggest = async (): Promise<Result<readonly DiscoverItem[]>> => {
      const sug = await this.requestJson(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`);
      if (!sug.ok) return sug;
      return ok(parseSuggest(sug.data));
    };
    let sugRes = await trySuggest();
    if (!sugRes.ok && sugRes.error.code === 'RATE_LIMITED') return sugRes;
    let items = sugRes.ok ? sugRes.data : [];
    if (!items.length) {
      await new Promise<void>((r) => setTimeout(r, 400));
      sugRes = await trySuggest();
      if (!sugRes.ok && sugRes.error.code === 'RATE_LIMITED') return sugRes;
      items = sugRes.ok ? sugRes.data : [];
      if (!items.length) this.log(`[discover] suggest 重试仍为空（${q}）`);
    }
    if (items.length) {
      this.mem.set(key, { at: this.now(), value: items });
      return ok(items);
    }
    /** suggest 空 → 退回 search_subjects（按 tag 检索），遇风控不重试 */
    const tryFallback = async () => this.requestJson(
      `https://movie.douban.com/j/search_subjects?type=movie&tag=${encodeURIComponent(q)}&page_limit=${SEARCH_LIMIT}&page_start=0`,
    );
    let fb = await tryFallback();
    if (!fb.ok && fb.error.code !== 'RATE_LIMITED') {
      await new Promise<void>((r) => setTimeout(r, 600));
      fb = await tryFallback();
    }
    if (!fb.ok) return fail(fb.error);
    const merged = mergeUnique(parseSearchSubjects(fb.data));
    this.mem.set(key, { at: this.now(), value: merged });
    return ok(merged);
  }

  /* ---------------- 详情 ---------------- */

  async detail(id: string, posterHint = ''): Promise<Result<DiscoverSubjectDetail>> {
    const sid = String(id || '').trim();
    if (!/^\d+$/.test(sid)) return fail(appError('BAD_INPUT', '豆瓣条目 id 不合法。'));
    const cached = this.detailMem.get(sid);
    if (cacheFresh(cached, this.now())) return ok(cached!.value);

    const r = await this.requestJson(`https://movie.douban.com/j/subject_abstract?subject_id=${sid}`);
    if (!r.ok) return fail(r.error);
    const d = parseSubjectAbstract(r.data, posterHint);
    if (!d) return fail(appError('UNKNOWN', '豆瓣没有返回这个条目的详情。'));
    const withPoster = { ...d, poster: normalizePoster(d.poster || posterHint) };
    this.detailMem.set(sid, { at: this.now(), value: withPoster });
    return ok(withPoster);
  }

  /* ---------------- 海报代理 ---------------- */

  /**
   * 取一张海报，返回 `data:image/...;base64,...`。
   *
   * 关键点：**必须带 `Referer: https://movie.douban.com/`**，
   * 否则豆瓣图床返回 418（空 Referer）或 403（错误 Referer）。
   */
  async poster(url: string): Promise<Result<string>> {
    const u = normalizePoster(String(url || ''));
    if (!u) return fail(appError('BAD_INPUT', '海报地址为空。'));
    if (!isDoubanImage(u)) return fail(appError('BAD_INPUT', '只代理豆瓣图床。'));

    const hit = this.posterMem.get(u);
    if (cacheFresh(hit, this.now(), 6 * 60 * 60 * 1000)) return ok(hit!.value);

    /** 磁盘缓存：海报是不变资源，存 base64 文本即可 */
    const diskKey = `poster-v${POSTER_CACHE_VERSION}-${hashName(u)}`;
    const diskPath = this.cacheDir ? join(this.cacheDir, diskKey + '.txt') : '';
    if (diskPath && existsSync(diskPath)) {
      try {
        const txt = readFileSync(diskPath, 'utf8').trim();
        /**
         * ⚠ **必须校验真解码**，不能只看 `data:image/` 前缀。
         *
         * 早期版本用 `text`（UTF-8 解码）当字节源，写出的 base64 是**损坏的**，
         * 但前缀依然合法 —— 于是坏缓存被永久命中，`<img>` 100% 裂图，
         * 且怎么改代码都不恢复。这里解码前几个字节验图片魔数：
         * JPEG `FF D8 FF`、PNG `89 50 4E 47`、WebP `RIFF....WEBP`。
         */
        if (txt.startsWith('data:image/') && isPlausibleImageDataUrl(txt)) {
          this.posterMem.set(u, { at: this.now(), value: txt });
          return ok(txt);
        }
        /** 坏缓存直接删掉，让它重取 */
        try { unlinkSync(diskPath); } catch { /* */ }
      } catch { /* 坏了就重取 */ }
    }

    /** 内存/磁盘都没命中才进图床队列（缓存命中 0ms，不占并发） */
    const r = await this.imgHttp.request(u, { headers: { Referer: DOUBAN_REFERER, Accept: 'image/*' } });
    if (!r.ok) return fail(r.error);
    if (r.data.status !== 200) {
      return fail(appError('NETWORK', `豆瓣图床返回 ${r.data.status}（海报取不到）。`));
    }
    const mime = (r.data.headers['content-type'] || 'image/jpeg').split(';')[0]!.trim();
    /**
     * ⚠ **必须用 `rawBytes`，不能用 `text`。**
     *
     * `text` 是 UTF-8 解码结果：JPEG 里大量 >0x7F 的字节会被替换成 U+FFFD，
     * 转回 base64 就是一堆无效编码 —— 真机症状是"代理成功但 `<img>` 全裂"。
     */
    const b64 = Buffer.from(r.data.rawBytes).toString('base64');
    if (!b64) return fail(appError('NETWORK', '豆瓣图床返回了空内容。'));
    const dataUrl = `data:${mime};base64,${b64}`;
    this.posterMem.set(u, { at: this.now(), value: dataUrl });
    if (diskPath) writeAtomic(diskPath, dataUrl);
    return ok(dataUrl);
  }

  /** 批量取海报（限并发，避免一把打爆图床） */
  async posters(urls: readonly string[]): Promise<Record<string, string>> {
    const uniq = [...new Set(urls.map(normalizePoster).filter(Boolean))];
    const out: Record<string, string> = {};
    for (let i = 0; i < uniq.length; i += POSTER_CONCURRENCY) {
      const batch = uniq.slice(i, i + POSTER_CONCURRENCY);
      const rs = await Promise.all(batch.map((u) => this.poster(u).catch(() => null)));
      rs.forEach((r, j) => {
        const u = batch[j]!;
        if (r && r.ok) out[u] = r.data;
      });
    }
    return out;
  }

  /**
   * **取海报的二进制字节**（v4.2.0 引入，v4.2.1 全异步化）。
   *
   * 为什么不再走 `poster()` 那条 `data:image/...;base64,...`：
   *   · 一张 200KB 的 JPEG 编成 base64 是 267KB 的**字符串**；
   *   · 它要经 IPC 序列化 → 渲染进程反序列化 → 塞进 React state →
   *     再赋给 `<img src>`，每一步都复制一遍；
   *   · 一屏 40~50 张就是几十 MB 的字符串在进程间来回搬。
   *
   * **v4.2.1 改了三件事**（真机「打开发现页卡一下」的根因）：
   *   ① 磁盘不再存 base64 文本，直接存**原始字节**（`poster-bin-v3-<hash>.bin`）；
   *   ② 读写全部 `fs.promises` —— 旧版 `readFileSync` 在**主线程**同步读一个
   *      几百 KB 的文本文件，40 张就是 40 次同步 IO，事件循环直接停住；
   *   ③ 内存改成 120 张上限的 LRU，逛久了不会无限涨。
   *
   * ⚠ 不再借道 `poster()`：那条路会把字节编成 base64 字符串再解回来，
   * 每次命中都要多两趟大字符串分配 —— 正是要消掉的开销。
   */
  async posterBytes(url: string): Promise<{ bytes: Buffer; mime: string } | null> {
    const u = normalizePoster(String(url || ''));
    if (!u || !isDoubanImage(u)) return null;

    /** ① 内存 LRU 命中：delete + set 把它推到末尾（= 最近使用） */
    const hit = this.posterBinMem.get(u);
    if (hit && this.now() - hit.at < 6 * 60 * 60 * 1000) {
      this.posterBinMem.delete(u);
      this.posterBinMem.set(u, hit);
      return { bytes: hit.bytes, mime: hit.mime };
    }
    if (hit) this.posterBinMem.delete(u);

    /** ② 磁盘二进制缓存（全异步） */
    const diskPath = this.cacheDir
      ? join(this.cacheDir, `poster-bin-v${POSTER_BIN_CACHE_VERSION}-${hashName(u)}.bin`)
      : '';
    if (diskPath) {
      try {
        const bytes = await fsp.readFile(diskPath);
        const mime = mimeOfImageBytes(bytes);
        if (mime) {
          this.rememberPosterBin(u, bytes, mime);
          return { bytes, mime };
        }
        /** 魔数不对 → 半截写入/坏文件，删掉重取 */
        void fsp.unlink(diskPath).catch(() => { /* 已没了 */ });
      } catch { /* 不存在或读失败：走网络 */ }
    }

    /** ③ 走图床（带正确 Referer；同 URL 并发共享同一请求，避免重复抓图与竞写 `.tmp`） */
    const inflight = this.posterInflight.get(u);
    if (inflight) return inflight;
    const task = (async (): Promise<{ bytes: Buffer; mime: string } | null> => {
      const r = await this.imgHttp.request(u, { headers: { Referer: DOUBAN_REFERER, Accept: 'image/*' } });
      if (!r.ok) return null;
      if (r.data.status !== 200) {
        this.log(`[discover] 海报 ${r.data.status}：${u.slice(0, 80)}`);
        return null;
      }
      const bytes = Buffer.from(r.data.rawBytes);
      if (!bytes.length) return null;
      const mime = mimeOfImageBytes(bytes)
        || (r.data.headers['content-type'] || 'image/jpeg').split(';')[0]!.trim();
      this.rememberPosterBin(u, bytes, mime);
      if (diskPath) {
        /**
         * **异步原子写**：先落唯一 `.tmp` 再 rename（同分区 rename 是原子的）。
         * `void` 掉：写盘失败只影响下次冷启动重取，不该拖慢这次出图。
         */
        const tmp = `${diskPath}.${process.pid}.${++this.tmpSeq}.tmp`;
        void (async () => {
          try {
            await fsp.writeFile(tmp, bytes);
            await fsp.rename(tmp, diskPath);
          } catch {
            try { await fsp.unlink(tmp); } catch { /* */ }
          }
        })();
      }
      return { bytes, mime };
    })();
    this.posterInflight.set(u, task);
    try {
      return await task;
    } finally {
      if (this.posterInflight.get(u) === task) this.posterInflight.delete(u);
    }
  }

  /** 写海报字节 LRU（超上限从最旧的开始淘汰） */
  private rememberPosterBin(u: string, bytes: Buffer, mime: string): void {
    this.posterBinMem.delete(u);
    this.posterBinMem.set(u, { at: this.now(), bytes, mime });
    while (this.posterBinMem.size > POSTER_BIN_MEM_MAX) {
      const oldest = this.posterBinMem.keys().next();
      if (oldest.done) break;
      this.posterBinMem.delete(oldest.value);
    }
  }

  /** 诊断：当前缓存条目数（真机验收/排障用） */
  stats(): { mem: number; posters: number; posterBins: number; details: number; diskDir: string | null } {
    return {
      mem: this.mem.size,
      posters: this.posterMem.size,
      posterBins: this.posterBinMem.size,
      details: this.detailMem.size,
      diskDir: this.cacheDir,
    };
  }

  /* ---------------- 内部 ---------------- */

  private async requestJson(url: string, mobile = false): Promise<Result<unknown>> {
    const r = await this.http.request(url, {
      headers: {
        'User-Agent': mobile ? MOBILE_UA : UA,
        Referer: mobile ? DOUBAN_MOBILE_REFERER : DOUBAN_REFERER,
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    });
    if (!r.ok) return fail(r.error);
    if (r.data.status === 403 || r.data.status === 418) {
      return fail(appError('RATE_LIMITED', '豆瓣暂时拒绝了我们的请求，请稍后再试。',
        `HTTP ${r.data.status}（豆瓣风控）`));
    }
    if (r.data.status !== 200) {
      return fail(appError('NETWORK', `豆瓣返回 ${r.data.status}。`, url.slice(0, 100)));
    }
    try {
      const text = r.data.text.trim();
      const parsed: unknown = JSON.parse(text);
      return ok(parsed);
    } catch (e) {
      this.log(`[discover] JSON 解析失败：${(e as Error).message}`);
      return fail(appError('UNKNOWN', '豆瓣返回的内容不是有效 JSON（可能被风控拦截）。'));
    }
  }

  private diskPathOf(key: string): string | null {
    if (!this.cacheDir) return null;
    return join(this.cacheDir, `list-${hashName(key)}.json`);
  }

  private async readDisk(key: string): Promise<CacheEntry<readonly DiscoverItem[]> | null> {
    const p = this.diskPathOf(key);
    if (!p || !existsSync(p)) return null;
    try {
      const raw = JSON.parse(await fsp.readFile(p, 'utf8')) as DiskCache;
      if (!raw || typeof raw.at !== 'number' || !Array.isArray(raw.items)) return null;
      return { at: raw.at, value: raw.items };
    } catch {
      /** 损坏就删掉，别让它一直拖慢 */
      try { await fsp.unlink(p); } catch { /* */ }
      return null;
    }
  }

  private async writeDisk(key: string, items: readonly DiscoverItem[]): Promise<void> {
    const p = this.diskPathOf(key);
    if (!p) return;
    const payload: DiskCache = { at: this.now(), items };
    const tmp = `${p}.${process.pid}.${++this.tmpSeq}.tmp`;
    try {
      await fsp.writeFile(tmp, JSON.stringify(payload), 'utf8');
      await fsp.rename(tmp, p);
    } catch {
      try { await fsp.unlink(tmp); } catch { /* */ }
    }
  }
}

/* ============================================================
   工具
   ============================================================ */

/** 稳定的短文件名 hash（避免 key 里的 `|` 等字符进文件名） */
function hashName(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * **原子写**：先写 `.tmp` 再 `rename`。
 *
 * 直接 `writeFileSync` 到目标路径，进程在写一半时被杀会留下半截 JSON ——
 * 下次启动读到就是坏的。rename 在同一分区上是原子的，要么旧要么新。
 */
export function writeAtomic(filePath: string, content: string): void {
  const tmp = `${filePath}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
  } catch {
    try { unlinkSync(tmp); } catch { /* */ }
  }
}
