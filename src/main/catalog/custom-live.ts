/**
 * **直播源解析与自定义源管理**（m3u / m3u8 / txt）。
 *
 * 这一层全是**纯函数 + 一个薄持久化**，所以能被单测穷举：
 *   · 解析器不认识 Electron，只吃字符串；
 *   · 文件读取与持久化在下面的 `CustomLiveStore` 里，测试用临时目录。
 *
 * 支持的格式（都是实测中真实遇到的形态）：
 *   ① 标准 m3u：
 *        #EXTM3U
 *        #EXTINF:-1 tvg-name="CCTV1" group-title="央视",CCTV-1 综合
 *        http://a/b/cctv1.m3u8
 *   ② 带逐台头（VLC 风格，**每个频道可以有自己的 User-Agent / Referer**）：
 *        #EXTVLCOPT:http-user-agent=Mozilla/5.0 ...
 *        #EXTVLCOPT:http-referrer=https://example.com/
 *   ③ 同名多线路合并：两条 `#EXTINF` 名字相同但地址不同 → 合成一个频道，
 *      界面里显示"线路 1/2"，切线路即换 URL。
 *   ④ `#genre#` 分组：`央视,#genre#` 之后的频道都归到「央视」组。
 *   ⑤ txt（"台名,地址"每行一条，兼容 `,` 与全角 `，`、`=` 分隔）。
 */
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join } from 'node:path';
import {
  LIVE_LOCAL_EXTS, LIVE_LOCAL_MAX_BYTES, LIVE_SOURCES_FILE,
} from '../../shared/constants';
import type { LiveChannel, LiveSourceRecord } from '../../shared/ipc-contract';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';

/* ============================================================
   解析（纯函数）
   ============================================================ */

/** 逐台请求头（VLC 风格） */
export interface ChannelHeaders {
  readonly userAgent?: string;
  readonly referrer?: string;
}

/** 解析结果里的一个通道（带 headers 与线路列表） */
export interface ParsedChannel {
  readonly name: string;
  readonly group: string;
  /** 多线路：同一台名的所有地址（按出现顺序） */
  readonly urls: readonly string[];
  readonly headers: ChannelHeaders;
}

export interface ParseResult {
  readonly channels: ParsedChannel[];
  /** 解析中跳过的行数（无地址、非法协议等） */
  readonly skipped: number;
  /** 白话说明（格式不认识 / 空文件等） */
  readonly reason?: string;
}

/** 这一行是不是合法的直播地址 */
export function isPlayableUrl(s: string): boolean {
  const t = String(s || '').trim();
  return /^https?:\/\/[^\s]+$/i.test(t) || /^rtmp:\/\/[^\s]+$/i.test(t);
}

/** 从 `#EXTINF` 行里抽属性（tvg-name / group-title）与显示名 */
export function parseExtinf(line: string): { name: string; group: string } {
  const s = String(line || '');
  /**
   * 属性段 = **逗号之前**那一截（`#EXTINF:-1 tvg-name="A" group-title="B"`）。
   * 显示名 = 逗号之后。
   *
   * ⚠ 这里曾经把"前缀+属性"用 replace 抹掉、只留显示名，等于把属性段丢掉了，
   * `group-title` 永远读不到（所有频道分组都退化成默认值）。
   * 单测 `标准 m3u：#EXTM3U + group-title 正确落到频道上` 抓到的就是这个。
   */
  const idx = findDisplayNameSplit(s);
  const attrPart = idx >= 0 ? s.slice(0, idx) : s;
  const name = idx >= 0 ? s.slice(idx + 1).trim() : '';
  const group = /group-title\s*=\s*"([^"]*)"/i.exec(attrPart)?.[1]?.trim() ?? '';
  const tvg = /tvg-name\s*=\s*"([^"]*)"/i.exec(attrPart)?.[1]?.trim() ?? '';
  return { name: name || tvg, group };
}

/**
 * 找「属性段结束、显示名开始」的那个逗号。
 *
 * 不能简单用 `indexOf(',')`：`#EXTINF:-1 tvg-name="A,B",真实名字`
 * 里属性值内部可能有逗号。做法是扫一遍，跳过引号内部。
 */
function findDisplayNameSplit(s: string): number {
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (ch === ',' && !inQuote) return i;
  }
  return -1;
}

/**
 * 解析 m3u / m3u8 / txt 文本。
 *
 * 返回的 channels 里**同名已合并**（`urls` 多于一说明有多条线路）。
 */
export function parseLiveSource(text: string, fallbackName = '自定义源'): ParseResult {
  const raw = String(text || '');
  if (!raw.trim()) return { channels: [], skipped: 0, reason: '文件是空的' };

  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const isM3u = /^\s*#EXTM3U/mi.test(raw);

  if (!isM3u) return parseTxtLines(lines, fallbackName);

  const out: ParsedChannel[] = [];
  let skipped = 0;
  let pending: { name: string; group: string; headers: ChannelHeaders } | null = null;
  let currentGroup = '';
  /** 同名合并表：name → 索引 */
  const byName = new Map<string, number>();

  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line) continue;

    // ---- 分组标记：`央视,#genre#` ----
    const genre = /^(.*?)\s*,\s*#genre#\s*$/i.exec(line);
    if (genre) {
      currentGroup = (genre[1] ?? '').trim();
      continue;
    }

    // ---- 逐台头 ----
    const ua = /^#EXTVLCOPT\s*:\s*http-user-agent\s*=\s*(.+)$/i.exec(line);
    if (ua) {
      pending = pending ?? { name: '', group: '', headers: {} };
      pending = { ...pending, headers: { ...pending.headers, userAgent: (ua[1] ?? '').trim() } };
      continue;
    }
    const ref = /^#EXTVLCOPT\s*:\s*http-referrer\s*=\s*(.+)$/i.exec(line)
      ?? /^#EXTVLCOPT\s*:\s*http-referer\s*=\s*(.+)$/i.exec(line);
    if (ref) {
      pending = pending ?? { name: '', group: '', headers: {} };
      pending = { ...pending, headers: { ...pending.headers, referrer: (ref[1] ?? '').trim() } };
      continue;
    }

    // ---- EXTINF ----
    if (/^#EXTINF/i.test(line)) {
      const { name, group } = parseExtinf(line);
      pending = {
        name: name || '',
        group: group || currentGroup,
        headers: pending?.headers ?? {},
      };
      continue;
    }

    // 其它 # 注释直接忽略（不计数为 skipped，那是正常的元数据）
    if (line.startsWith('#')) continue;

    // ---- 地址行 ----
    if (!isPlayableUrl(line)) { skipped++; continue; }
    const name = pending?.name && pending.name.length > 0
      ? pending.name
      : ('频道 ' + (out.length + 1));
    const group = (pending?.group && pending.group.length > 0)
      ? pending.group
      : (currentGroup || fallbackName);
    const headers = pending?.headers ?? {};

    const hit = byName.get(name);
    if (hit !== undefined) {
      // 同名 → 合并成多线路
      const prev = out[hit]!;
      out[hit] = { ...prev, urls: [...prev.urls, line] };
    } else {
      byName.set(name, out.length);
      out.push({ name, group, urls: [line], headers });
    }
    pending = { name: '', group: '', headers: {} };
  }

  if (!out.length) {
    return { channels: [], skipped, reason: '没解析出任何可用频道（可能不是直播源文件）' };
  }
  return { channels: out, skipped };
}

/**
 * txt 形态：每行「台名,地址」。
 *
 * 分隔符兼容 `,` `，` `=` `|`；也允许只有地址（台名用序号）。
 */
function parseTxtLines(lines: readonly string[], fallbackName: string): ParseResult {
  const out: ParsedChannel[] = [];
  const byName = new Map<string, number>();
  let skipped = 0;

  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (!line || line.startsWith('#')) continue;
    // 支持「台名,地址」「台名,线路1,线路2」以及全角逗号
    const parts = line.split(/[,，=|]/).map((s) => s.trim()).filter(Boolean);
    let name = '';
    let urls: string[] = [];
    if (parts.length >= 2) {
      const last = parts[parts.length - 1] ?? '';
      if (isPlayableUrl(last)) {
        name = parts[0] ?? '';
        urls = parts.slice(1).filter(isPlayableUrl);
      }
    }
    if (!urls.length) {
      // 只有地址
      if (isPlayableUrl(line)) {
        name = '';
        urls = [line];
      } else { skipped++; continue; }
    }
    const finalName = name || ('频道 ' + (out.length + 1));
    const hit = byName.get(finalName);
    if (hit !== undefined) {
      const prev = out[hit]!;
      out[hit] = { ...prev, urls: [...prev.urls, ...urls] };
    } else {
      byName.set(finalName, out.length);
      out.push({ name: finalName, group: fallbackName, urls, headers: {} });
    }
  }

  if (!out.length) return { channels: [], skipped, reason: '没解析出任何可用频道（文件里没有 http/https 地址）' };
  return { channels: out, skipped };
}

/** 解析结果 → LiveChannel（带线路信息写进 id，便于界面切线路） */
export function toLiveChannels(
  parsed: readonly ParsedChannel[],
  sourceId: string,
  sourceName: string,
): LiveChannel[] {
  return parsed.map((p, i) => {
    const hdrs: Record<string, string> = {};
    if (p.headers.userAgent) hdrs['User-Agent'] = p.headers.userAgent;
    if (p.headers.referrer) hdrs['Referer'] = p.headers.referrer;
    return {
      id: `${sourceId}#${i}`,
      name: p.urls.length > 1 ? `${p.name}（${p.urls.length} 线路）` : p.name,
      kind: 'custom' as const,
      url: p.urls[0] ?? '',
      ...(p.urls.length > 1 ? { urls: p.urls } : {}),
      ...(Object.keys(hdrs).length > 0 ? { headers: hdrs } : {}),
      group: p.group || sourceName,
      short: p.name.replace(/(卫视|电视台|频道|直播)$/, '').trim().slice(0, 2) || p.name.slice(0, 2),
      available: !!p.urls[0],
    };
  });
}

/* ============================================================
   文件读取（带白名单 + 大小上限）
   ============================================================ */

export interface ReadLiveFileResult {
  readonly text: string;
  readonly bytes: number;
}

/** 读本地直播源文件（扩展名白名单 + 64MB 上限） */
export function readLiveFile(p: string): Result<ReadLiveFileResult> {
  const path = String(p || '').trim();
  if (!path) return fail(appError('BAD_INPUT', '没有指定文件路径'));
  if (!isAbsolute(path)) return fail(appError('BAD_INPUT', '请给绝对路径'));
  if (!existsSync(path)) return fail(appError('BAD_INPUT', '这个文件不存在：' + path));
  const ext = extname(path).toLowerCase();
  if (!LIVE_LOCAL_EXTS.includes(ext)) {
    return fail(appError('BAD_INPUT', `只支持 ${LIVE_LOCAL_EXTS.join(' / ')} 文件，你给的是 ${ext || '无扩展名'}`));
  }
  let size = 0;
  try { size = statSync(path).size; } catch { return fail(appError('BAD_INPUT', '读不到这个文件的大小')); }
  if (size <= 0) return fail(appError('BAD_INPUT', '文件是空的'));
  if (size > LIVE_LOCAL_MAX_BYTES) {
    return fail(appError('BAD_INPUT',
      `文件太大（${(size / 1048576).toFixed(1)}MB），上限 ${(LIVE_LOCAL_MAX_BYTES / 1048576).toFixed(0)}MB`));
  }
  try {
    return ok({ text: readFileSync(path, 'utf8'), bytes: size });
  } catch (e) {
    return fail(appError('BAD_INPUT', '读文件失败：' + (e instanceof Error ? e.message : String(e))));
  }
}

/* ============================================================
   持久化（userData/live-sources.json）
   ============================================================ */

interface StoreShape {
  version: 1;
  records: LiveSourceRecord[];
}

export class CustomLiveStore {
  private readonly filePath: string;
  private readonly log: (m: string) => void;
  private records: LiveSourceRecord[] = [];
  /** 每条源解析出的频道缓存（不落盘：启动时按需重解析） */
  private readonly channelsById = new Map<string, LiveChannel[]>();

  constructor(userDataDir: string, log?: (m: string) => void) {
    this.filePath = join(userDataDir, LIVE_SOURCES_FILE);
    this.log = log ?? (() => { /* silent */ });
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const j = JSON.parse(readFileSync(this.filePath, 'utf8')) as StoreShape;
      if (j && j.version === 1 && Array.isArray(j.records)) {
        this.records = j.records.filter((r): r is LiveSourceRecord =>
          !!r && typeof r.id === 'string' && typeof r.target === 'string');
      }
    } catch (e) {
      this.log('[live] 源配置文件损坏，从空开始：' + (e instanceof Error ? e.message : String(e)));
      this.records = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, JSON.stringify({ version: 1, records: this.records }, null, 2), 'utf8');
    } catch (e) {
      this.log('[live] 写源配置失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  list(): LiveSourceRecord[] { return this.records.slice(); }

  /** 某条源解析出的频道（内部缓存；用于拼总清单） */
  channelsOf(id: string): LiveChannel[] {
    return (this.channelsById.get(id) ?? []).slice();
  }

  /** 所有自定义源拼成的频道清单 */
  allChannels(): LiveChannel[] {
    const out: LiveChannel[] = [];
    for (const r of this.records) out.push(...this.channelsOf(r.id));
    return out;
  }

  /**
   * 添加一条源（网络 URL 或本地文件）。
   *
   * 落盘前一定**先解析成功**：解析不出频道就不写进配置，
   * 免得用户重启后看到一条永远 0 频道的坏源。
   */
  add(input: { url?: string; filePath?: string; name?: string }): Result<LiveSourceRecord> {
    const url = String(input.url || '').trim();
    const file = String(input.filePath || '').trim();
    if (!url && !file) return fail(appError('BAD_INPUT', '请填一个网络地址，或选一个本地文件'));
    if (url && file) return fail(appError('BAD_INPUT', '网络地址和本地文件只能选一个'));

    let text = '';
    let target = '';
    let origin: 'url' | 'file' = 'url';
    let displayName = String(input.name || '').trim();

    if (url) {
      if (!isPlayableUrl(url) && !/^https?:\/\//i.test(url)) {
        return fail(appError('BAD_INPUT', '地址必须以 http:// 或 https:// 开头'));
      }
      target = url;
      origin = 'url';
      if (!displayName) displayName = guessSourceName(url);
      // 网络源不在这里下载（离线验收要求 0 外连）；先记为"待解析"，
      // 真正拉取由调用方（在线时）完成 —— 见 resolveRemote()。
      text = '';
    } else {
      const r = readLiveFile(file);
      if (!r.ok) return r;
      target = file;
      origin = 'file';
      text = r.data.text;
      if (!displayName) displayName = guessSourceName(file);
    }

    if (!text) {
      return fail(appError('BAD_INPUT', '网络源需要在线拉取后才能确认，请先在联网状态下添加'));
    }

    const parsed = parseLiveSource(text, displayName);
    if (!parsed.channels.length) {
      return fail(appError('BAD_INPUT', parsed.reason ?? '这个文件里没有可用的直播频道'));
    }

    const id = 'src-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const rec: LiveSourceRecord = {
      id,
      name: displayName,
      target,
      origin,
      channelCount: parsed.channels.length,
      addedAt: Date.now(),
      ...(parsed.skipped > 0 ? { error: `已忽略 ${parsed.skipped} 行非法地址` } : {}),
    };
    this.records.push(rec);
    this.channelsById.set(id, toLiveChannels(parsed.channels, id, displayName));
    this.save();
    this.log(`[live] 已添加源 ${displayName}（${parsed.channels.length} 个频道，${origin}）`);
    return ok(rec);
  }

  /**
   * 用**已下载好的文本**添加网络源（在线流程：先 fetch 再调这里）。
   *
   * 拆成两步是为了让"下载"与"解析/落盘"解耦：
   * 单测与离线验收只覆盖后者，永远不碰外网。
   */
  addFromText(input: { url: string; name?: string; text: string }): Result<LiveSourceRecord> {
    const url = String(input.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return fail(appError('BAD_INPUT', '地址必须以 http:// 或 https:// 开头'));
    const displayName = String(input.name || '').trim() || guessSourceName(url);
    const parsed = parseLiveSource(input.text, displayName);
    if (!parsed.channels.length) {
      return fail(appError('BAD_INPUT', parsed.reason ?? '这个地址里没有可用的直播频道'));
    }
    const id = 'src-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const rec: LiveSourceRecord = {
      id, name: displayName, target: url, origin: 'url',
      channelCount: parsed.channels.length, addedAt: Date.now(),
    };
    this.records.push(rec);
    this.channelsById.set(id, toLiveChannels(parsed.channels, id, displayName));
    this.saveUrlCache(id, input.text);
    this.save();
    return ok(rec);
  }

  private urlCachePath(id: string): string {
    return join(dirname(this.filePath), 'live-sources', `${id}.m3u`);
  }

  private saveUrlCache(id: string, text: string): void {
    try {
      const p = this.urlCachePath(id);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, text, 'utf8');
    } catch { /* 缓存失败不阻断添加 */ }
  }

  /** 启动时重解析本地文件源及已缓存的网络源（重启后网络订阅源不再归零） */
  rehydrate(): void {
    for (const r of this.records) {
      if (r.origin === 'url') {
        const cacheFile = this.urlCachePath(r.id);
        if (!existsSync(cacheFile)) continue;
        try {
          const text = readFileSync(cacheFile, 'utf8');
          const parsed = parseLiveSource(text, r.name);
          this.channelsById.set(r.id, toLiveChannels(parsed.channels, r.id, r.name));
        } catch {
          this.channelsById.set(r.id, []);
        }
        continue;
      }
      if (r.origin !== 'file') continue;
      const fr = readLiveFile(r.target);
      if (!fr.ok) {
        this.channelsById.set(r.id, []);
        this.log(`[live] 源 ${r.name} 读取失败（${fr.error.message}），标记为空`);
        continue;
      }
      const parsed = parseLiveSource(fr.data.text, r.name);
      this.channelsById.set(r.id, toLiveChannels(parsed.channels, r.id, r.name));
    }
  }

  remove(id: string): Result<void> {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    this.channelsById.delete(id);
    try { unlinkSync(this.urlCachePath(id)); } catch { /* */ }
    if (this.records.length === before) return fail(appError('BAD_INPUT', '没找到这条源'));
    this.save();
    return ok(undefined);
  }

  /** 诊断：存储文件路径 */
  storePath(): string { return this.filePath; }
}

/** 从地址/路径猜一个源名（`.../iptv.m3u` → `iptv`） */
export function guessSourceName(target: string): string {
  const s = String(target || '').trim();
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      const last = u.pathname.split('/').filter(Boolean).pop() ?? u.hostname;
      return last.replace(/\.(m3u8?|txt)$/i, '') || u.hostname;
    }
  } catch { /* */ }
  const base = s.split(/[\\/]/).pop() ?? s;
  return base.replace(/\.(m3u8?|txt)$/i, '') || '自定义源';
}
