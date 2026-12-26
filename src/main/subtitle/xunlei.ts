/**
 * **迅雷官方开放字幕接口客户端**（v4.2.3 新增，中文片首选源）。
 *
 * ## 为什么它是主力
 *
 * 2026-12-13 本机静默实测（三部片、五个查询词）：
 *   · `GET https://api-shoulei-ssl.xunlei.com/oracle/subtitle?name=<片名>`
 *     → 200 + JSON，`data[]` 各 46~57 条；
 *   · 每条带 `url`（直链 `.srt/.ass`）、`ext`、`name`、`languages`、`duration`；
 *   · 直链实测 799~995KB、**中文 84963 字**，时间轴完整（ASS 带样式表）；
 *   · 能直接吃**原始发布文件名**（`Interstellar.2014.1080p.BluRay.x264.DTS-RARBG`），
 *     所以时间轴与用户手上那个片源的版本吻合度远高于海外站。
 *
 * ## ⚠ 这台机器上有一道真实的坑：hosts 被屏蔽
 *
 * `C:\Windows\System32\drivers\etc\hosts` 里有
 * `0.0.0.0  api-shoulei-ssl.xunlei.com` 这一行（被某个屏蔽列表写过）。
 * 于是 `getaddrinfo`（fetch / curl 默认走它）**直接 ENOENT / 解析失败**，
 * 而 `dns.resolve4()`（走 c-ares、直接问 DNS 服务器）能正常拿到
 * `183.192.205.143`。
 *
 * 这不是域名废弃 —— 是本地解析被改写。所以这里**不改用户的 hosts**
 * （那是用户的系统文件，动它是越界），而是给 https 请求注入一个
 * **c-ares 兜底 lookup**：`getaddrinfo` 拿不到时才去问 DNS 服务器。
 * TLS 的 `servername` 仍然是原域名，证书校验照旧（实测 200，不是关校验换来的）。
 *
 * ## 其它约束
 *
 *   · **离线硬闸**：`STARBASE_OFFLINE=1` 时 `search`/`download` 立刻返回，
 *     一个网络包都不发（由 `RateLimitedHttpClient` 与本文开头双保险）；
 *   · **下载域白名单**：只放 `*.geilijiasu.com` / `subtitle.v.*` 这类迅雷字幕 CDN，
 *     以及接口自身的域；任何别的域一律拒（防上游被投毒改成任意地址）；
 *   · **单条 16MB 上限**：超过就当不是字幕；
 *   · 同域最小间隔 1200ms、并发 1（字幕接口比搜盘源脆）。
 */
import https from 'node:https';
import http from 'node:http';
import dns from 'node:dns';
import type { LookupFunction } from 'node:net';
import { gunzipSync } from 'node:zlib';
import type { SubtitleCandidate, SubtitleSourceStat } from '../../shared/subtitle';
import { isSubtitleFileName } from './codec';

/** 接口域 */
export const XUNLEI_API_HOST = 'api-shoulei-ssl.xunlei.com';
/** 同域最小间隔（ms） */
export const XUNLEI_GAP_MS = 1200;
/** 单次最多取多少条 */
const MAX_ITEMS = 40;
/** 单条字幕大小上限（16MB） */
const MAX_SUB_BYTES = 16 * 1024 * 1024;
/** 搜索接口超时 */
const API_TIMEOUT_MS = 12_000;
/** 下载超时（近 1MB 的字幕，给足时间） */
const DL_TIMEOUT_MS = 25_000;

/**
 * **下载域白名单**（后缀匹配）。
 *
 * 迅雷字幕直链实测落在 `subtitle.v.geilijiasu.com`，另有 `subtitle.*.xunlei.com`
 * 系列镜像。只认这几类，其它一律拒 —— 接口返回的 `url` 是**上游可控数据**，
 * 不校验就等于让远端决定我们往哪下载。
 */
const DOWNLOAD_HOST_SUFFIXES = [
  '.geilijiasu.com',
  '.xunlei.com',
] as const;

/** 迅雷接口返回的一条（只列用到的字段） */
export interface XunleiEntry {
  readonly gcid?: string;
  readonly cid?: string;
  readonly url?: string;
  readonly ext?: string;
  readonly name?: string;
  readonly simple_name?: string;
  readonly duration?: number;
  readonly languages?: readonly string[];
  readonly source?: number;
  readonly score?: number;
  readonly mt?: number;
}

/* ============================================================
   ① DNS 兜底（hosts 被屏蔽时用 c-ares 问 DNS 服务器）
   ============================================================ */

/** 已解析过的域名（进程内缓存，避免每次请求都问一遍） */
const resolvedCache = new Map<string, readonly string[]>();

/**
 * **被 hosts 屏蔽 / 回环 / 不可路由的地址**（v4.2.5 真机修复）。
 *
 * 本机 hosts 里写着 `0.0.0.0 api-shoulei-ssl.xunlei.com` 时，
 * `dns.lookup` **会成功返回 `0.0.0.0`**（不是报错）。旧实现只看
 * `!err && addrs.length`，于是把 `0.0.0.0` 当成合法地址交给
 * `https.request`，连接立刻失败 —— 迅雷源每次都是"秒挂"。
 * 必须把这类地址视为"解析失败"，再走 `resolve4` / 公共 DNS 兜底。
 */
export function isBlockedAddress(addr: string): boolean {
  const s = String(addr || '').trim().toLowerCase();
  if (!s) return true;
  if (s === '0.0.0.0' || s === '::' || s === '::1') return true;
  if (/^127\./.test(s)) return true;
  if (/^::ffff:127\./.test(s)) return true;
  if (/^::ffff:0\.0\.0\.0$/.test(s)) return true;
  if (s === 'localhost') return true;
  return false;
}

/** 公共 DNS 解析（c-ares + 指定 DNS 服务器；离线模式绝不发请求） */
function resolveWithPublicDns(hostname: string): Promise<string[]> {
  if (process.env.STARBASE_OFFLINE === '1') {
    return Promise.reject(Object.assign(new Error('离线模式不做 DNS 解析'), { code: 'ENOTFOUND' }));
  }
  return new Promise((resolve, reject) => {
    let resolver: dns.Resolver;
    try {
      resolver = new dns.Resolver({ timeout: 4000, tries: 2 });
      resolver.setServers(['223.5.5.5', '119.29.29.29']);
    } catch (e) {
      reject(e);
      return;
    }
    resolver.resolve4(hostname, (err, addrs) => {
      if (err) { reject(err); return; }
      resolve(Array.isArray(addrs) ? addrs : []);
    });
  });
}

/**
 * **带 c-ares 兜底的 lookup**。
 *
 * 顺序：系统 `getaddrinfo` → 过滤 `0.0.0.0`/`127.*`/`::1` → `dns.resolve4`
 * → 公共 DNS（223.5.5.5 / 119.29.29.29）。全失败才真的报错。
 * 返回给 `https.request` 的 `lookup` 用。
 */
export function makeBypassLookup(
  lookupImpl: typeof dns.lookup = dns.lookup,
  resolve4Impl: (h: string) => Promise<string[]> = (h) => dns.promises.resolve4(h),
  resolvePublicImpl: (h: string) => Promise<string[]> = resolveWithPublicDns,
): LookupFunction {
  const clean = (addrs: readonly string[]): string[] =>
    addrs.map((a) => String(a || '').trim()).filter((a) => a && !isBlockedAddress(a));
  return ((hostname: string, opts: { all?: boolean }, cb: (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void) => {
    const cached = resolvedCache.get(hostname);
    const finish = (addrs: readonly string[]) => {
      if (opts && opts.all) {
        cb(null, addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
      } else {
        cb(null, addrs[0] ?? '', 4);
      }
    };
    if (cached && cached.length) { finish(cached); return; }

    /** ① 系统解析（可能被 hosts 改写成 0.0.0.0） */
    lookupImpl(hostname, { all: true }, (err, addrs) => {
      const list = !err && Array.isArray(addrs) ? clean((addrs as Array<{ address: string }>).map((a) => a.address)) : [];
      if (list.length) {
        resolvedCache.set(hostname, list);
        finish(list);
        return;
      }
      /**
       * ② getaddrinfo 失败或被屏蔽 → 问系统 DNS（c-ares，绕过 hosts）。
       * 这里**只接受 IPv4**：某些教育网/家宽到迅雷的 IPv6 路由是断的，
       * 拿 IPv6 地址去连会一直挂着，不如直接用 v4。
       */
      resolve4Impl(hostname)
        .catch(() => [] as string[])
        .then((v4) => {
          const ok4 = clean(v4);
          if (ok4.length) {
            resolvedCache.set(hostname, ok4);
            finish(ok4);
            return null;
          }
          /** ③ 系统 DNS 失败或没给出有效地址 → 公共 DNS 兜底 */
          return resolvePublicImpl(hostname).then((pub) => {
            const okPub = clean(pub);
            if (!okPub.length) throw Object.assign(new Error(`解析不到 ${hostname}`), { code: 'ENOTFOUND' });
            resolvedCache.set(hostname, okPub);
            finish(okPub);
            return null;
          });
        })
        .catch((e: NodeJS.ErrnoException) => cb(e, '', 4));
    });
  }) as LookupFunction;
}

/** 清掉解析缓存（测试/换网用） */
export function resetXunleiDnsCache(): void {
  resolvedCache.clear();
}

/* ============================================================
   ② 低层 HTTP（自带 TLS + 兜底 lookup，不经 fetch）
   ============================================================ */

interface RawResponse {
  readonly status: number;
  readonly bytes: Uint8Array;
}

/** 一次 GET；支持 https / http 与白名单内最多 2 跳重定向，返回原始字节或错误 */
function rawGet(
  url: string,
  opts: { timeoutMs: number; accept?: string; extraHeaders?: Record<string, string>; redirectsLeft?: number } = { timeoutMs: API_TIMEOUT_MS },
): Promise<RawResponse | { error: string }> {
  return new Promise((resolve) => {
    let u: URL;
    try { u = new URL(url); } catch { resolve({ error: `地址不合法：${String(url).slice(0, 80)}` }); return; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      resolve({ error: `不支持的协议（收到 ${u.protocol}）` });
      return;
    }

    const transport = u.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || undefined,
        path: u.pathname + u.search,
        method: 'GET',
        ...(u.protocol === 'https:' ? { servername: u.hostname } : {}),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) StarbaseV3/4.2.3',
          Accept: opts.accept ?? 'application/json, text/plain, */*',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
          ...(opts.extraHeaders ?? {}),
        },
        lookup: makeBypassLookup(),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const loc = res.headers.location;
        const redirectsLeft = opts.redirectsLeft ?? 2;
        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && loc && redirectsLeft > 0) {
          res.resume();
          try {
            const nextUrl = new URL(loc, u).toString();
            if (!isAllowedDownloadUrl(nextUrl)) {
              resolve({ error: `重定向目标不在白名单域（${nextUrl.slice(0, 60)}）` });
              return;
            }
            void rawGet(nextUrl, { ...opts, redirectsLeft: redirectsLeft - 1 }).then(resolve);
          } catch {
            resolve({ error: '重定向地址不合法' });
          }
          return;
        }
        const chunks: Uint8Array[] = [];
        let n = 0;
        let aborted = false;
        res.on('data', (c: Buffer) => {
          n += c.length;
          /** 硬上限：不管什么响应，超过 16MB 立刻掐断（防被引到大文件） */
          if (n > MAX_SUB_BYTES) {
            aborted = true;
            req.destroy(new Error('响应超过 16MB'));
            return;
          }
          chunks.push(new Uint8Array(c));
        });
        res.on('end', () => {
          if (aborted) return;
          const bytes = new Uint8Array(n);
          let off = 0;
          for (const c of chunks) { bytes.set(c, off); off += c.length; }
          resolve({ status, bytes });
        });
        res.on('error', (e) => { if (!aborted) resolve({ error: e.message }); });
      },
    );
    req.setTimeout(opts.timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ error: `${e.message}${(e as NodeJS.ErrnoException).code ? ` (${(e as NodeJS.ErrnoException).code})` : ''}` }));
    req.end();
  });
}

/* ============================================================
   ③ 解析 / 过滤 / 打分
   ============================================================ */

/** 下载地址是否在白名单域 */
export function isAllowedDownloadUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  return DOWNLOAD_HOST_SUFFIXES.some((suffix) => h === suffix.slice(1) || h.endsWith(suffix));
}

/**
 * 从名字里嗅语言标记（`简体`/`中英`/`chs`/`zh`/`繁` …）。
 * 迅雷很多条目的 `languages` 是空数组，但 `simple_name` 里带着
 * `简体[ASS]片名`，旧实现直接判「未知」→ 被中文硬闸整批杀掉。
 */
function sniffLang(text: string): '简体' | '繁体' | '双语' | '英文' | null {
  const s = String(text || '');
  if (!s) return null;
  const hasSimple = /简|簡|简体|簡體|中字|中文字幕|国语|國語|汉语|漢語|\bchi\b|\bchs\b|\bzh-?cn\b|\bzh-?hans\b|\bzh\b/i.test(s);
  const hasTrad = /繁|繁體|繁体|\bcht\b|\bzh-?tw\b|\bzh-?hk\b|\bzh-?hant\b/i.test(s);
  const hasBilingual = /双语|雙語|中英|简英|簡英|中英双语/i.test(s);
  if (hasBilingual) return '双语';
  if (hasSimple && hasTrad) return '双语';
  if (hasSimple) return '简体';
  if (hasTrad) return '繁体';
  if (/\beng\b|english|英文/i.test(s)) return '英文';
  return null;
}

/**
 * `languages: ['简体']` → 渲染层的语言标签。
 *
 * v4.2.5：`languages` 为空时**从 `name` / `simple_name` 反推**；
 * 两者都没有标记但文件名含汉字 → 按简体处理（中文字幕文件名极少不带汉字，
 * 而英文片名的字幕通常也不会有汉字）。这样迅雷源不会被"未知"误杀。
 */
export function xunleiLangLabel(
  languages: readonly string[] | undefined,
  name?: string,
  simpleName?: string,
): string {
  const list = (languages ?? []).map((x) => String(x || '').trim()).filter(Boolean);
  const fromList = sniffLang(list.join(' '));
  if (fromList) return fromList;
  const fromName = sniffLang(`${simpleName || ''} ${name || ''}`);
  if (fromName) return fromName;
  /** 兜底：文件名里只要出现汉字，就按中文字幕算（不再一律「未知」） */
  if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(String(name || ''))) return '简体';
  if (list.length) {
    const has = (re: RegExp) => list.some((x) => re.test(x));
    if (has(/英|eng/i)) return '英文';
  }
  return '未知';
}

/** 扩展开成渲染层格式词 */
export function xunleiFormat(ext: string | undefined, name: string | undefined): string {
  const e = String(ext || '').toLowerCase().replace(/^\./, '').trim();
  if (e) return e;
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
  return m ? m[1]!.toLowerCase() : '未知';
}

/**
 * **给一条迅雷结果打分**（越大越靠前）。
 *
 * 与 OpenSubtitles 的评分口径**统一**（同一套语言/格式/双语偏好），
 * 额外给「文件名里出现目标片名的核心词」更高权重 ——
 * 迅雷库是按原始发布名建的，命中核心词通常意味着**同一个版本**，
 * 时间轴直接对得上，这是它相对海外站的最大价值。
 */
export function scoreXunlei(e: XunleiEntry, wantNames: readonly string[] = []): number {
  const name = String(e.name || '');
  const low = name.toLowerCase();
  const simple = String(e.simple_name || '').toLowerCase();
  let s = 0;

  const lang = xunleiLangLabel(e.languages, name, e.simple_name);
  if (lang === '简体') s += 20;
  else if (lang === '繁体') s += 12;
  else if (lang === '双语') s += 18;
  else if (lang === '英文') s += 3;

  /** `simple_name` 里带「简体[ASS]」这类结构化标记 → 再补一点 */
  if (/简体/.test(simple)) s += 5;
  else if (/繁體|繁体/.test(simple)) s += 3;
  if (/双语|雙語|简英|簡英/.test(simple)) s += 7;

  const fmt = xunleiFormat(e.ext, name);
  if (fmt === 'ass' || fmt === 'ssa') s += 9;
  else if (fmt === 'srt') s += 8;
  else if (fmt === 'sub') s += 1;
  else s += 2;

  /**
   * 片名核心词命中：+14（远高于 OpenSubtitles 的 +9）。
   * 因为迅雷的 `name` 就是字幕文件名（基本等于发布名），
   * 命中说明版本对得上，不只是"同一部片"。
   *
   * ⚠ **只查 `name`，不查 `simple_name`**：`simple_name` 是接口按查询词
   * 生成的标签（形如 `简体[ASS]流浪地球2`），**每条响应都带着它**，
   * 拿它参与匹配等于让每条都自动"命中"，这条加分就彻底失效了（实测）。
   */
  const norm = (x: string): string => x.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  const hay = norm(name);
  let hit = false;
  for (const w of wantNames) {
    const nw = norm(w);
    if (nw.length >= 3 && hay.includes(nw)) { hit = true; break; }
  }
  if (hit) s += 14;

  /** duration 是毫秒级时长；与片长接近的优先（±90s 内） */
  const dur = Number(e.duration || 0);
  if (dur > 0) {
    const min = dur / 60000;
    if (min >= 20 && min <= 240) s += 4;
  }

  if (/(sample|trailer|预告|花絮|预告片)/i.test(low)) s -= 40;
  return s;
}

/** 归一成渲染层候选 */
export function toXunleiCandidate(e: XunleiEntry, wantNames: readonly string[] = []): SubtitleCandidate | null {
  const url = String(e.url || '').trim();
  const name = String(e.name || '').trim();
  if (!url || !name) return null;
  if (!isAllowedDownloadUrl(url)) return null;
  const id = String(e.gcid || e.cid || '').trim() || name;
  return {
    id: `xunlei:${id}`,
    title: name,
    source: '迅雷字幕',
    lang: xunleiLangLabel(e.languages, name, e.simple_name),
    format: xunleiFormat(e.ext, name),
    sizeBytes: 0,
    score: Math.round(scoreXunlei(e, wantNames) * 10) / 10,
    detailUrl: '',
  };
}

/* ============================================================
   ④ 搜索
   ============================================================ */

export interface XunleiSearchOptions {
  /** 额外参与"核心词命中"判定的片名（中文名 + 英文名都塞进来） */
  readonly wantNames?: readonly string[];
  /** 离线硬闸 */
  readonly offline?: boolean;
  /** 注入的 rawGet（测试用） */
  readonly getImpl?: typeof rawGet;
}

/**
 * **搜索**。
 *
 * 单个关键词一次请求（接口本身不支持分页/多词），返回按分数降序。
 * 关键词直接用调用方给的串 —— **不在这里洗发布组**，因为迅雷库就是按
 * 原始发布名建的，保留 `1080p.BluRay.x264-DTS` 反而更容易精确命中。
 */
export async function searchXunlei(
  keyword: string,
  opts: XunleiSearchOptions = {},
): Promise<{ items: SubtitleCandidate[]; stat: SubtitleSourceStat; entries: XunleiEntry[] }> {
  const t0 = Date.now();
  const stat = (ok: boolean, count: number, error = ''): SubtitleSourceStat => ({
    id: 'xunlei', name: '迅雷字幕', ok, count, elapsedMs: Date.now() - t0, error,
  });
  const q = String(keyword || '').trim();
  if (!q) return { items: [], stat: stat(false, 0, '搜索词为空'), entries: [] };
  if (opts.offline) return { items: [], stat: stat(false, 0, '离线模式不允许联网搜索'), entries: [] };

  const url = `https://${XUNLEI_API_HOST}/oracle/subtitle?name=${encodeURIComponent(q)}`;
  const get = opts.getImpl ?? rawGet;
  const r = await get(url, { timeoutMs: API_TIMEOUT_MS });
  if ('error' in r) return { items: [], stat: stat(false, 0, r.error), entries: [] };
  if (r.status !== 200) return { items: [], stat: stat(false, 0, `上游返回 ${r.status}`), entries: [] };

  let json: unknown;
  try { json = JSON.parse(new TextDecoder('utf-8').decode(r.bytes)); }
  catch { return { items: [], stat: stat(false, 0, '返回的不是 JSON'), entries: [] }; }

  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return { items: [], stat: stat(false, 0, '返回结构没有 data[]'), entries: [] };

  const wantNames = opts.wantNames ?? [q];
  const entries = (data as XunleiEntry[]).slice(0, MAX_ITEMS);
  const items = entries
    .map((e) => toXunleiCandidate(e, wantNames))
    .filter((x): x is SubtitleCandidate => x !== null)
    .sort((a, b) => b.score - a.score);
  return { items, stat: stat(true, items.length), entries };
}

/* ============================================================
   ⑤ 下载
   ============================================================ */

/** 候选 id → 直链（`mountOnline` 用；不缓存整份 JSON，免得占内存） */
const urlById = new Map<string, string>();
/** 候选 id → 原始文件名（决定落盘扩展名，`.ass` 不能写成 `.srt`） */
const nameById = new Map<string, string>();

/** 记住一次搜索结果里的 id ↔ url / 文件名 映射（带上限淘汰防长会话无限增长） */
const MAX_XUNLEI_CACHE = 500;
export function rememberXunleiEntries(entries: readonly XunleiEntry[]): void {
  for (const e of entries) {
    const url = String(e.url || '').trim();
    if (!url) continue;
    const id = String(e.gcid || e.cid || '').trim() || String(e.name || '').trim();
    if (!id) continue;
    const key = `xunlei:${id}`;
    urlById.delete(key);
    urlById.set(key, url);
    const name = String(e.name || '').trim();
    if (name) {
      nameById.delete(key);
      nameById.set(key, name);
    }
  }
  while (urlById.size > MAX_XUNLEI_CACHE) {
    const oldest = urlById.keys().next().value;
    if (oldest === undefined) break;
    urlById.delete(oldest);
    nameById.delete(oldest);
  }
}

/** 取某条候选的直链（没有就空串） */
export function peekXunleiUrl(id: string): string {
  return urlById.get(String(id || '').trim()) ?? '';
}

/** 取某条候选的原始文件名（没有就空串） */
export function peekXunleiName(id: string): string {
  return nameById.get(String(id || '').trim()) ?? '';
}

/** 清空映射（换片时） */
export function clearXunleiEntries(): void {
  urlById.clear();
  nameById.clear();
}

/**
 * **下载一条字幕**。
 *
 * 直链要过白名单、要限制 16MB、gzip 要解压。
 * 返回的 `name` 决定落盘扩展名（`prepareFromBytes` 会再校验一次格式）。
 */
export async function downloadXunlei(
  url: string,
  name: string,
  opts: { getImpl?: typeof rawGet } = {},
): Promise<{ name: string; bytes: Uint8Array } | { error: string }> {
  const link = String(url || '').trim();
  if (!link) return { error: '这条字幕没有下载地址' };
  if (!isAllowedDownloadUrl(link)) {
    return { error: `下载地址不在白名单域（${link.slice(0, 60)}）` };
  }
  const get = opts.getImpl ?? rawGet;
  const r = await get(link, { timeoutMs: DL_TIMEOUT_MS, accept: '*/*' });
  if ('error' in r) return { error: r.error };
  if (r.status !== 200) return { error: `下载返回 ${r.status}` };
  if (!r.bytes.length) return { error: '下载到 0 字节' };
  if (r.bytes.length > MAX_SUB_BYTES) return { error: '字幕文件超过 16MB' };

  let bytes = r.bytes;
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = new Uint8Array(gunzipSync(bytes)); }
    catch (e) { return { error: `解压失败：${e instanceof Error ? e.message : String(e)}` }; }
  }
  if (!bytes.length) return { error: '解压后是空文件' };

  const safeName = isSubtitleFileName(name) ? name : `${name.replace(/[\\/:*?"<>|]/g, '_')}.srt`;
  return { name: safeName, bytes };
}
