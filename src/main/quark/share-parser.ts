/**
 * **夸克分享文案解析**（纯函数，零 IO）。
 *
 * 用户从微信/QQ/贴吧复制来的是一整段乱七八糟的文本，例如：
 *
 *   「我用夸克网盘给你分享了「流浪地球2.2023.2160p」，点击链接或复制整段内容，
 *     打开「夸克APP」即可获取。 /~a1b2cD3eF4/
 *     链接：https://pan.quark.cn/s/0123456789ab
 *     提取码：x7k9」
 *
 * 也可能是：
 *   `pan.quark.cn/s/abc123def456`（没有协议头）
 *   `https://pan.quark.cn/s/abc123def456?pwd=x7k9`（密码在 query）
 *   `https://pan.quark.cn/s/abc123def456 提取码: x7k9`
 *
 * 这一层只负责「把文本变成 {shareId, passcode, title}」，
 * 不联网、不碰文件系统 —— 所以能被单测穷举。
 */
import type { QuarkEntry, ShareEpisode } from '../../shared/ipc-contract';
import { QUARK_AD_JUNK_MAX_BYTES, QUARK_SUBTITLE_EXTS, QUARK_VIDEO_EXTS } from '../../shared/constants';
import { isBareShareId } from '../../shared/share-link';

export interface ParsedShareLink {
  /** pan.quark.cn/s/<id> 里的 id */
  readonly shareId: string;
  /** 4 位提取码；没有则空串 */
  readonly passcode: string;
  /** 从文案里抽到的标题（可能为空） */
  readonly title: string;
}

/**
 * 裸 id / 分享链接的规整逻辑统一在 `shared/share-link.ts`（渲染层也要用），
 * 这里只做再导出，保证主进程侧的 import 路径不变。
 */
export { buildShareLink, isBareShareId, isShareLink, normalizeShareKey } from '../../shared/share-link';

/**
 * 从任意文本里抽夸克分享信息。
 * 抽不到返回 null（调用方据此提示"这段文字里没找到夸克分享链接"）。
 */
export function parseShareText(raw: string): ParsedShareLink | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.replace(/\r\n?/g, '\n');

  // ---- 1. 找分享 id ----
  /**
   * **裸 shareId 也要认**（v3.3.1）：历史记录的 `shareKey` 就是裸 id，
   * 直接喂进来时必须能解析，否则「继续观看」永远打不开。
   * 先按链接匹配；匹配不到再看整段文本是不是"只有一个裸 id"。
   */
  const idMatch = text.match(
    /(?:https?:\/\/)?(?:[\w.-]*\.)?pan\.quark\.cn\/s\/([0-9a-zA-Z]{6,32})/,
  );
  let shareId = '';
  if (idMatch && idMatch[1]) {
    shareId = idMatch[1];
  } else {
    const bare = text.trim();
    if (isBareShareId(bare)) shareId = bare;
  }
  if (!shareId) return null;

  // ---- 2. 找提取码 ----
  // 优先级：?pwd=xxx > 「提取码/密码/口令」后面的 4 位
  let passcode = '';
  const q = text.match(/[?&]pwd=([0-9a-zA-Z]{4})/);
  if (q && q[1]) passcode = q[1];
  if (!passcode) {
    // 提取码 / 密码 / 访问码 / 口令，允许中间有冒号、空格、全角冒号
    const p = text.match(
      /(?:提取码|提取碼|密码|密碼|访问码|訪問碼|口令)\s*[:：=]?\s*([0-9a-zA-Z]{4})(?![0-9a-zA-Z])/,
    );
    if (p && p[1]) passcode = p[1];
  }
  if (!passcode) {
    // 有些文案把码单独放一行：`x7k9` 或 `提取码 x7k9`
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean);
    for (const line of lines) {
      const m = line.match(/^([0-9a-zA-Z]{4})$/);
      if (m && m[1]) { passcode = m[1]; break; }
    }
  }

  // ---- 3. 找标题 ----
  // 「我用夸克网盘给你分享了「XXX」」是最典型的格式
  let title = '';
  const t1 = text.match(/分享[了给][^「『"]*[「『"]([^」』"]{1,120})[」』"]/);
  if (t1 && t1[1]) title = t1[1].trim();
  if (!title) {
    const t2 = text.match(/[「『"]([^」』"]{2,120})[」』"]/);
    if (t2 && t2[1]) title = t2[1].trim();
  }

  return { shareId, passcode, title };
}

/* ============================================================
   文件名 / 扩展名工具
   ============================================================ */

export function extOf(name: string): string {
  const m = /(\.[0-9a-zA-Z]{1,6})$/.exec(name.trim());
  return m && m[1] ? m[1].toLowerCase() : '';
}

export function baseName(name: string): string {
  const s = name.replace(/^.*[\\/]/, '');
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(0, dot) : s;
}

export function isVideoName(name: string): boolean {
  return QUARK_VIDEO_EXTS.includes(extOf(name));
}

export function isSubtitleName(name: string): boolean {
  return QUARK_SUBTITLE_EXTS.includes(extOf(name));
}

/* ============================================================
   自然集数解析与排序
   ============================================================ */

/**
 * 从文件名里解析"第几集"，兼容这些写法：
 *   第01集 / 第1话 / 第十二集
 *   E01 / EP01 / e12
 *   S01E01 / s2e003
 *   纯数字序号（`12.mp4`、`[Group] Title - 12 [1080p].mkv`）
 *   中文数字（一~九十九）
 *
 * 解析不出来返回 0（排序时排到最后，但仍可播）。
 */
export function parseEpisodeNumber(name: string): number {
  const base = baseName(name);

  // S01E01 / s2e003
  const se = /[Ss]\d{1,2}[\s._-]?[Ee][Pp]?(\d{1,4})/.exec(base);
  if (se && se[1]) return clampEp(parseInt(se[1], 10));

  // 第X集 / 第X话 / 第X話（支持阿拉伯与中文数字）
  const cn = /第\s*([0-9]{1,4}|[零一二三四五六七八九十百]{1,4})\s*[集话話期回]/.exec(base);
  if (cn && cn[1]) {
    const n = /^[0-9]+$/.test(cn[1]) ? parseInt(cn[1], 10) : cnNumberToInt(cn[1]);
    if (n > 0) return clampEp(n);
  }

  // E01 / EP01（要求前面是分隔符，避免把 "SEASON" 之类误判）
  const ep = /(?:^|[\s._\-[])(?:EP?|ep?)[\s._-]?(\d{1,4})(?![0-9])/.exec(base);
  if (ep && ep[1]) return clampEp(parseInt(ep[1], 10));

  // 纯数字文件名 12.mp4
  if (/^\d{1,4}$/.test(base.trim())) return clampEp(parseInt(base.trim(), 10));

  // 先清洗编码/声道/年份，避免把 H.265 / DDP5.1 / 2024 误判为集号
  const preCleaned = base
    .replace(/\b\d{3,4}\s*[pPiI]\b/g, ' ')
    .replace(/\b(?:480|540|576|720|1080|1440|2160|4320)\b/g, ' ')
    .replace(/(?:^|[^A-Za-z0-9])(?:[xh]\.?26[45]|ddp?\s*\d(?:\.\d)?|aac\s*\d(?:\.\d)?|[57]\.[01]|hdr10\+?|10bit|8bit)(?![A-Za-z0-9])/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ');

  // 末尾的 - 12 / _12 / 空格 12（取最后一个数字串，长度 1~4）
  const tail = /[-\s._[](\d{1,4})(?:\s*(?:[\]\[]|$|1080|2160|720|4k|hdr|x26))/i.exec(preCleaned);
  if (tail && tail[1]) {
    const n = parseInt(tail[1], 10);
    if (!isResolutionNumber(n) && !(n >= 1900 && n <= 2100)) return clampEp(n);
  }

  // 兜底：最后一个独立的 1~4 位数字（常见于 `[Group] Show Name - 07 [1080p]`）
  const cleaned = preCleaned
    .replace(/\b(?:4k|8k|uhd|hdr|sdr|dv|atmos|dts|aac|flac)\b/gi, ' ');
  const all = [...cleaned.matchAll(/(?:^|[^\d])(\d{1,4})(?![\d])/g)];
  if (all.length) {
    const last = all[all.length - 1];
    if (last && last[1]) {
      const n = parseInt(last[1], 10);
      if (!isResolutionNumber(n) && !(n >= 1900 && n <= 2100)) return clampEp(n);
    }
  }
  return 0;
}

function clampEp(n: number): number {
  return Number.isFinite(n) && n > 0 && n < 10000 ? Math.trunc(n) : 0;
}

/** 这些数字是分辨率，不是集数 */
const RESOLUTION_NUMBERS = new Set([240, 360, 480, 540, 576, 720, 1080, 1440, 2160, 4320]);
function isResolutionNumber(n: number): boolean {
  return RESOLUTION_NUMBERS.has(n);
}

const CN_DIGITS: Record<string, number> = {
  零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};

/** 中文数字 → 整数（支持 十/十二/二十/二十三/一百/一百零二，够剧集用） */
export function cnNumberToInt(s: string): number {
  if (!s) return 0;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  let total = 0;
  let section = 0;
  let hasAny = false;
  for (const ch of s) {
    if (ch === '百') { section = (section || 1) * 100; total += section; section = 0; hasAny = true; }
    else if (ch === '十') { section = (section || 1) * 10; total += section; section = 0; hasAny = true; }
    else {
      const d = CN_DIGITS[ch];
      if (d === undefined) continue;
      section = section * 0 + d;
      hasAny = true;
    }
  }
  if (!hasAny) return 0;
  return total + section;
}

/**
 * 按"自然集数"排序，并把解析不出集数的按文件名排序放最后。
 * 返回新数组（不改入参）。
 */
export function sortEpisodes(list: readonly ShareEpisode[]): ShareEpisode[] {
  const out = list.slice();
  out.sort((a, b) => {
    const ae = a.episode, be = b.episode;
    if (ae > 0 && be > 0) {
      if (ae !== be) return ae - be;
      return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
    }
    if (ae > 0) return -1;    // 有集数的排前面
    if (be > 0) return 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
  });
  return out;
}

/* ============================================================
   条目清洗：广告过滤 / 字幕匹配
   ============================================================ */

export interface CleanResult {
  readonly videos: QuarkEntry[];
  readonly subtitles: QuarkEntry[];
  /** 被过滤掉的文件名（给界面显示"已忽略 N 个疑似广告"） */
  readonly filtered: string[];
}

/**
 * 从一个目录的条目里挑出正片视频与字幕，滤掉广告。
 *
 * 过滤规则（都只作用在**同一目录内**，不跨目录比较）：
 *  ① 体积 < QUARK_AD_JUNK_MAX_BYTES(20MB) 且同目录存在更大的正片 → 判为广告小视频；
 *  ② 文件名含明显广告词（加群/关注公众号/最新地址/vx/v信/客服/宣传/引流）→ 过滤；
 *  ③ 非视频非字幕的（图片、txt、url、apk、exe）→ 不进结果，但**只记入 filtered 的可见子集**
 *     （图片/txt 太多，界面不需要全列，这里只记前 20 个，避免噪声）。
 */
const AD_WORDS = /(加群|进群|公众号|关注|最新地址|发布页|永久地址|防走失|客服|引流|推广|优惠|充值|会员群|微信|vx|v信|qq群|扫码|广告|宣传)/i;

export function cleanDirectoryEntries(entries: readonly QuarkEntry[]): CleanResult {
  const videosAll = entries.filter((e) => !e.isDir && isVideoName(e.name));
  const subs = entries.filter((e) => !e.isDir && isSubtitleName(e.name));
  const filtered: string[] = [];

  // 同目录最大正片体积（用于判断"小视频是不是广告"）
  let maxVideoSize = 0;
  for (const v of videosAll) if (v.sizeBytes > maxVideoSize) maxVideoSize = v.sizeBytes;

  const videos: QuarkEntry[] = [];
  for (const v of videosAll) {
    if (AD_WORDS.test(v.name)) { filtered.push(v.name); continue; }
    const tiny = v.sizeBytes > 0 && v.sizeBytes < QUARK_AD_JUNK_MAX_BYTES;
    const hasBigger = maxVideoSize > v.sizeBytes && maxVideoSize >= QUARK_AD_JUNK_MAX_BYTES;
    if (tiny && hasBigger) { filtered.push(v.name); continue; }
    videos.push(v);
  }

  // 非视频/字幕的东西：只把**看起来像干扰项**的少量记入 filtered（避免界面爆量）
  let junkShown = 0;
  for (const e of entries) {
    if (e.isDir) continue;
    if (isVideoName(e.name) || isSubtitleName(e.name)) continue;
    if (junkShown >= 20) break;
    const ext = extOf(e.name);
    if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.txt', '.url', '.html', '.htm', '.apk', '.exe', '.db'].includes(ext)) {
      filtered.push(e.name);
      junkShown++;
    }
  }

  return { videos, subtitles: subs, filtered };
}

/**
 * 给一个视频找最匹配的字幕：优先同名，其次同集数，再次目录里唯一的字幕。
 * 找不到返回 null。
 */
export function matchSubtitle(video: QuarkEntry, subs: readonly QuarkEntry[]): QuarkEntry | null {
  if (!subs.length) return null;
  const vBase = baseName(video.name).toLowerCase();

  // 1) 同名（忽略大小写与语言后缀 .chs/.cht/.zh/.en）
  const stripLang = (s: string): string => s.replace(/\.(chs|cht|chi|zh|zh-cn|zh-tw|sc|tc|en|eng|jpn|jp)$/i, '');
  for (const s of subs) {
    if (stripLang(baseName(s.name).toLowerCase()) === stripLang(vBase)) return s;
  }

  // 2) 同集数
  const vEp = parseEpisodeNumber(video.name);
  if (vEp > 0) {
    for (const s of subs) {
      if (parseEpisodeNumber(s.name) === vEp) return s;
    }
  }

  // 3) 只有一个字幕就直接用（单集电影配单个字幕是最常见情况）
  if (subs.length === 1) return subs[0] ?? null;

  return null;
}

/**
 * 把「视频 + 字幕」配对成 ShareEpisode 列表（已排序）。
 */
export function buildEpisodes(videos: readonly QuarkEntry[], subs: readonly QuarkEntry[]): ShareEpisode[] {
  const eps: ShareEpisode[] = videos.map((v) => {
    const s = matchSubtitle(v, subs);
    return {
      fid: v.fid,
      name: v.name,
      sizeBytes: v.sizeBytes,
      episode: parseEpisodeNumber(v.name),
      ...(v.thumbnail ? { thumbnail: v.thumbnail } : {}),
      ...(v.durationSec && v.durationSec > 0 ? { durationSec: v.durationSec } : {}),
      ...(s ? { subtitleName: s.name, subtitleFid: s.fid } : {}),
    };
  });
  return sortEpisodes(eps);
}

/**
 * 判定单集 / 多集。
 *
 * 注意：**集数解析失败但有多个视频**也要算 series（用户就是会传
 * 「上集/下集」「Part1/Part2」这种），只有恰好 1 个视频才算 single。
 */
export function classifyResolution(episodes: readonly ShareEpisode[]): 'single' | 'series' | 'empty' {
  if (episodes.length === 0) return 'empty';
  return episodes.length === 1 ? 'single' : 'series';
}

/** 从目录名猜片名（用于 HUD 标题）：去掉常见后缀噪声 */
export function guessTitle(names: readonly string[], fallback: string): string {
  for (const n of names) {
    const t = baseName(n).trim();
    if (!t) continue;
    return t;
  }
  return fallback;
}
