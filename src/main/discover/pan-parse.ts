/**
 * **夸克搜盘的纯解析逻辑**（主进程用，但零 I/O、零网络）。
 *
 * 为什么单独拆出来：`pan-search.ts` 要做超时、并发、缓存、持久化，
 * 全塞在一起这段就没法在 `npm test` 里跑（离线单测红线不允许建连）。
 * 这里全是纯函数，输入是接口原文，输出是统一结构 —— 拿真实响应片段
 * 当夹具逐条断言（`tests/pan-search.test.ts`）。
 *
 * 实际接口形状（2026-12-10 真机探活，so.252035.xyz）：
 * ```json
 * {"code":0,"message":"success","data":{
 *   "total":58,
 *   "merged_by_type":{"quark":[
 *     {"url":"https://pan.quark.cn/s/3a39a26d9e88?pwd=B1LY","password":"B1LY",
 *      "note":"🗄 庆余年(两季合集)【4K.高码率】【杜比视界】【内嵌简中】",
 *      "datetime":"2025-11-26T09:18:08Z","source":"tg:yunpanx","images":[...]},
 *     {"url":"https://pan.quark.cn/s/e2f2f3384664","password":"",
 *      "note":"🗄 庆余年2 (2024) 4K 全集","datetime":"2025-12-14T11:52:06Z"}
 *   ]},
 *   "results":[{"title":"…","links":[{"url":"…","password":"…"}]}]   // 旧版 PanSou
 * }}
 * ```
 */
import type { PanResource, PanSourceConfig, PanSourceStat } from '../../shared/discover';
import { PAN_BADGE_RULES } from '../../shared/discover';
import type { PanBadgeLabel } from '../../shared/discover';

/** 分享链接里的 ID（夸克分享 ID 是 12 位十六进制，但历史上也有其它长度） */
const QUARK_ID_RE = /pan\.quark\.cn\/s\/([A-Za-z0-9]{4,})/;

/**
 * 从任意文本里抠出夸克分享 ID。
 * 返回空串表示这条文本不是夸克链接。
 */
export function quarkShareId(url: string): string {
  const m = QUARK_ID_RE.exec(String(url || ''));
  return m ? m[1]! : '';
}

/**
 * 从任意文本里抠出 4 位提取码。
 *
 * 三种真实来源（都实测见过）：
 *   · `?pwd=B1LY` 查询串
 *   · `密码: B1LY` / `提取码：B1LY` 中文标签
 *   · PanSou 的 `password` 字段（调用方直接给）
 * 提取码是 4 位字母数字；全小写或全大写都算，统一转大写（夸克不区分大小写）。
 */
export function extractPassword(text: string): string {
  const s = String(text || '');
  const q = /[?&]pwd=([A-Za-z0-9]{4})\b/.exec(s);
  if (q) return q[1]!.toUpperCase();
  const cn = /(?:密码|提取码|提取碼|密碼)\s*[:：]?\s*([A-Za-z0-9]{4})\b/.exec(s);
  if (cn) return cn[1]!.toUpperCase();
  return '';
}

/** 把标题里的换行、连续空白、emoji 前缀清理成一行可读文本 */
export function cleanTitle(raw: string): string {
  return String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    /* 源里大量 `🗄`/`📁`/`🔥` 之类的前缀图标，去掉后标题更整齐 */
    .replace(/^[\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}·•\-—–]+/u, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 识别标题里的规格徽章。
 *
 * 去重策略：**同一维度只留第一个命中的**（4K 和 2160P 是同一件事），
 * 但不同维度都要（4K + 合集 + 国语中字 是有用信息）。
 * `PAN_BADGE_RULES` 的顺序就是优先级。
 */
export function detectBadges(text: string): PanBadgeLabel[] {
  const s = String(text || '');
  const out: PanBadgeLabel[] = [];
  const seenGroup = new Set<string>();
  /** 分辨率维度：4K/1080P/720P 只留最先命中的那个 */
  const resGroup = new Set(['4K', '1080P', '720P']);
  for (const rule of PAN_BADGE_RULES) {
    if (!rule.re.test(s)) continue;
    const group = resGroup.has(rule.label) ? 'res' : rule.label;
    if (seenGroup.has(group)) continue;
    seenGroup.add(group);
    out.push(rule.label as PanBadgeLabel);
  }
  return out;
}

/** 从接口原文里取出 `merged_by_type.quark` 数组（新版 PanSou） */
function quarkListOf(raw: unknown): unknown[] {
  const d = (raw as { data?: unknown })?.data;
  if (!d || typeof d !== 'object') return [];
  const m = (d as { merged_by_type?: unknown }).merged_by_type;
  if (!m || typeof m !== 'object') return [];
  const q = (m as { quark?: unknown }).quark;
  return Array.isArray(q) ? q : [];
}

/**
 * 旧版 PanSou 的 `results[].links[]` 形状（有的实例还在用）。
 * 与新版合并处理，两种都能解析。
 */
function resultsLinksOf(raw: unknown): { url: string; password: string; title: string; date: string }[] {
  const d = (raw as { data?: unknown })?.data;
  if (!d || typeof d !== 'object') return [];
  const results = (d as { results?: unknown }).results;
  if (!Array.isArray(results)) return [];
  const out: { url: string; password: string; title: string; date: string }[] = [];
  for (const r of results) {
    const o = r as Record<string, unknown>;
    const title = String(o.title ?? o.name ?? '');
    const date = String(o.datetime ?? o.date ?? '');
    const links = Array.isArray(o.links) ? o.links : [];
    for (const l of links) {
      const lo = l as Record<string, unknown>;
      const url = String(lo.url ?? '');
      if (!url) continue;
      out.push({ url, password: String(lo.password ?? ''), title, date });
    }
  }
  return out;
}

/**
 * **云搜（yunso）聚合接口解析**（v4.0.3）。
 *
 * `https://www.yunso.net/api/opensearch.php?wd=<kw>&mode=90001` 返回：
 * ```json
 * { "Data": [ { "ScrName": "流浪地球（2019）", "Scrurl": "https://pan.quark.cn/s/xxxx",
 *              "Scrpass": "", "addtime": "1797089338000", "Scrurlname": "夸克" } ] }
 * ```
 * 只保留 `pan.quark.cn/s/<id>`，其余（百度/阿里等）不进来 —— 本应用只播夸克。
 * 3 个片名真机实测（2026-12-12）：流浪地球 30 条 / 突如其来 31 条 / 逃出布迪秀 31 条，
 * 0.9~1.9s，免登录、无 Cloudflare。
 */
export function parseYunso(raw: unknown, source: string): PanResource[] {
  const data = (raw as { Data?: unknown })?.Data;
  if (!Array.isArray(data)) return [];
  const out: PanResource[] = [];
  const seen = new Set<string>();
  for (const row of data) {
    const o = row as Record<string, unknown>;
    const url = String(o.Scrurl ?? '').replace(/\\\//g, '/');
    const shareId = quarkShareId(url);
    if (!shareId || seen.has(shareId)) continue;
    seen.add(shareId);
    const title = cleanTitle(String(o.ScrName ?? ''));
    const channel = String(o.Scrurlname ?? '').trim().slice(0, 20);
    const ms = Number(o.addtime ?? 0);
    /** `addtime` 是毫秒时间戳（个别实例给秒） */
    const dateMs = Number.isFinite(ms) && ms > 0 ? (ms > 1e12 ? ms : ms * 1000) : 0;
    out.push({
      shareId,
      url: `https://pan.quark.cn/s/${shareId}`,
      password: (String(o.Scrpass ?? '').trim().toUpperCase() || extractPassword(url)),
      title: title || shareId,
      badges: detectBadges(`${title} ${String(o.ScrName ?? '')}`),
      source: channel && channel !== source ? `${source} · ${channel}` : source,
      publishedAt: dateMs ? new Date(dateMs).toISOString() : '',
    });
  }
  return out;
}

/**
 * 把 PanSou 兼容响应解析成统一的 `PanResource[]`。
 *
 * 职责：
 *   ① 兼容新旧两种 PanSou 形状；
 *   ② 只保留含合法夸克分享 ID 的条目；
 *   ③ **按 shareId 去重**（同一部片在多个源/多个 Telegram 频道里重复出现很常见）；
 *   ④ 补全 `password`（接口字段为空时从 url 查询串里再抠一次）；
 *   ⑤ 识别规格徽章。
 *
 * @param raw    接口 JSON（已 parse）
 * @param source 源显示名（写进结果，界面显示"来自哪个源"）
 */
export function parsePansou(raw: unknown, source: string): PanResource[] {
  const out: PanResource[] = [];
  const seen = new Set<string>();

  const push = (url: string, password: string, title: string, date: string, label = source): void => {
    const shareId = quarkShareId(url);
    if (!shareId || seen.has(shareId)) return;
    seen.add(shareId);
    const pwd = (password || '').trim().toUpperCase() || extractPassword(url);
    const clean = cleanTitle(title);
    out.push({
      shareId,
      /** 统一成不带查询串的规范链接，提取码单独给（界面要单独显示） */
      url: `https://pan.quark.cn/s/${shareId}`,
      password: pwd,
      title: clean || shareId,
      badges: detectBadges(`${clean} ${title}`),
      source: label,
      publishedAt: String(date || ''),
    });
  };

  /* 新版：merged_by_type.quark[] */
  for (const it of quarkListOf(raw)) {
    const o = it as Record<string, unknown>;
    /**
     * **透出聚合源里的真实渠道名**（v4.0.2）。
     *
     * `so.252035.xyz` 的每条记录自带 `source`（`tg:yunpanx` / `plugin:xxx`），
     * 旧实现把它整片覆盖成"PanSou 公共盘搜"。现在保留源站名，同时拼出
     * 精简渠道标：`PanSou 公共盘搜 · tg:yunpanx`。
     */
    const chan = String(o.source ?? '').trim().slice(0, 40);
    const label = chan && chan !== source ? `${source} · ${chan}` : source;
    push(String(o.url ?? ''), String(o.password ?? ''), String(o.note ?? o.title ?? ''), String(o.datetime ?? ''), label);
  }
  /* 旧版：results[].links[] */
  for (const it of resultsLinksOf(raw)) {
    push(it.url, it.password, it.title, it.date);
  }
  return out;
}

/**
 * 结果排序 —— **已迁到 `shared/discover.ts`**（`sortPanResources`），
 * 因为渲染层也要用它（发现页结果列表按"有效/高清优先、失效沉底"重排）。
 * 这里重新导出，保持主进程既有调用点不变。
 */
export { sortPanResources } from '../../shared/discover';

/* ============================================================
   源配置校验（纯函数）
   ============================================================ */

/**
 * 校验并归一一个源配置。
 *
 * 安全底线：**只允许 http/https**。
 * `endpoint` 会被主进程 `fetch()`，如果放进 `file://` 或自定义协议，
 * 就等于给了渲染层一条本地文件读取/协议处理器触发通道。
 */
export function normalizePanSource(input: unknown, fallbackId: string): PanSourceConfig | null {
  const o = input as Partial<PanSourceConfig> | null;
  if (!o || typeof o !== 'object') return null;
  const name = String(o.name ?? '').trim().slice(0, 40);
  const endpoint = String(o.endpoint ?? '').trim();
  if (!name || !endpoint) return null;
  let proto = '';
  try { proto = new URL(endpoint).protocol; } catch { return null; }
  if (proto !== 'http:' && proto !== 'https:') return null;
  const kind = o.kind === 'custom' ? 'custom' : 'builtin';
  return {
    id: String(o.id ?? fallbackId).trim() || fallbackId,
    name,
    endpoint,
    enabled: o.enabled !== false,
    kind,
  };
}

/** 拼出真正的请求 URL：`{kw}` 占位 > 已有 `?kw=` > 追加 `?kw=` */
export function buildSearchUrl(endpoint: string, keyword: string): string {
  const kw = encodeURIComponent(keyword);
  if (endpoint.includes('{kw}')) return endpoint.replace(/\{kw\}/g, kw);
  if (/[?&]kw=/.test(endpoint)) return endpoint;
  return endpoint + (endpoint.includes('?') ? '&' : '?') + 'kw=' + kw;
}

/** 汇总各源统计（界面「命中源统计」一行） */
export function summarizeSources(stats: readonly PanSourceStat[]): string {
  const okOnes = stats.filter((s) => s.ok);
  if (!okOnes.length) return `全部 ${stats.length} 个源都没响应`;
  /** 只列有命中的源，避免"3 个源成功但 0 条"这种误导 */
  const hit = okOnes.filter((s) => s.count > 0);
  if (!hit.length) return `${okOnes.length} 个源响应正常，但这几个词没有资源`;
  return hit.map((s) => `${s.name} ${s.count}`).join(' · ');
}

/**
 * **搜索词归一化**。
 *
 * 豆瓣标题带大量对盘搜无意义的装饰：
 *   · 不可见字符（`‎` = U+200E、`​` = U+200B）
 *   · 年份括号 `(2026)` / `（2023）`
 *   · 季数 `第二季` / `Season 2`（盘搜里 `庆余年` 命中远多于 `庆余年第二季`）
 *   · 副标题分隔符 `:` / `：` / ` - `
 *
 * 真机实测：用豆瓣原样标题搜「伟大的长征‎ (2026)」命中 30 条，
 * 但加装饰符的同一部片在源里经常 0 条 —— 归一化能把命中率拉回来。
 */
export function normalizeKeyword(raw: string): string {
  let s = String(raw || '');
  /** 去掉零宽/方向控制符（豆瓣标题里很常见，肉眼看不见但会破坏匹配） */
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
  /** 去英文/中文年份括号 */
  s = s.replace(/[(（]\s*(?:19|20)\d{2}\s*[)）]/g, ' ');
  /** 去季数后缀（保留季数反而是常见搜索词，但先试基础片名命中率更高） */
  s = s.replace(/\s*(?:第\s*[一二三四五六七八九十\d]+\s*季|Season\s*\d+)\s*/gi, ' ');
  /** 去副标题（盘搜源基本都是"主标题 + 规格"，带副标题反而缩小命中） */
  s = s.replace(/[:：]/g, ' ');
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

/**
 * **自动降级补搜用的"精简核心词"**（v3.7.0）。
 *
 * 归一化过的关键词仍可能带回一整串规格（`流浪地球2 2160p HDR DDP5.1 国语中字`），
 * 盘搜源对这种长串常常 0 条，而只留片名就能命中。
 *
 * 规则（按优先级逐条尝试，取第一个非空且与原词不同的结果）：
 *  ① 去掉所有 `1080p/2160p/4K/HDR/WEB-DL/BluRay/DDP/x265/中字/国语` 之类规格词；
 *  ② 中英混排时，若中文部分长度 ≥ 2，只留中文段（外文片名整串常搜不到）；
 *  ③ 去掉所有标点与多余空白；
 *  ④ 都没变化就取前 2~4 个"词"（空格/连字符切分）拼回去。
 *
 * @returns 精简后的词；无法再精简时返回空串（调用方据此跳过补搜）
 */
export function simplifyKeyword(raw: string): string {
  const base = normalizeKeyword(raw);
  if (!base) return '';

  const SPEC_RE = /(?:^|\s)(?:\d{3,4}[pi]|[248]k|uhd|hdr(?:10)?|dv|dovi|sdr|web[- ]?dl|webrip|blu[- ]?ray|bdrip|remux|h\.?26[45]|hevc|avc|x26[45]|aac|ac3|ddp?\d?(?:\.\d)?|atmos|dts(?:-hd)?(?:\.?ma)?|truehd|10bit|8bit|hq|60fps|50fps|中字|中文字幕|国语|粤语|双语|简繁|内嵌|外挂|全集|高清|超清)(?=\s|$)/gi;

  const strip = (s: string): string => s
    .replace(SPEC_RE, ' ')
    /** **粘连的中文规格后缀**（v4.0.1）：`流浪地球 国语中字` 里 `国语中字` 是整词，
     *  SPEC_RE 的词边界匹配不到 —— 不剥掉就会拿长串去搜、必然 0 条。 */
    .replace(/(?:国语|粤语|中英|中字|双语|简繁|内嵌|外挂|高清|超清|全集)+$/g, ' ')
    .replace(/[·•\-–—_/\\|,，。.、!！?？"'“”‘’()[\]{}【】<>《》]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const noSpec = strip(base);
  if (noSpec && noSpec !== base) return noSpec;

  /** ② 中英混排：只留中文段（去掉开头的英文片名） */
  const cjk = base.replace(/[^\u3400-\u9FFF\u3000-\u303F]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (cjk && cjk !== base && cjk.replace(/\s/g, '').length >= 2) return cjk;

  /** ④ 退化：取前 3 个词 */
  const words = base.split(/\s+/).filter(Boolean);
  if (words.length > 3) return words.slice(0, 3).join(' ');

  return '';
}
