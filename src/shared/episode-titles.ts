/**
 * **剧名清洗与集数格式化**（纯函数，Main / Renderer 共用）。
 *
 * 真机账单（v4.6.6 之前）：夸克分享进 `Season 1` / `001-176` 子目录后，
 * 历史标题被写成叶目录名 `Season 1`，记录页出现 37 条同剧分集记录，
 * 集数栏被截成 `S01E0...`。本文件是**唯一口径**，双端（PC/安卓）规则一致：
 *
 *  ① **弱目录名黑名单**：纯分季、集数区间、清晰度/语言/编码标签一律不当剧名；
 *  ② **真实剧名优先级**：分享标题 → 面包屑首个非弱目录 → 文件名去噪 → 兜底；
 *  ③ **集数格式化**：`S01E23` / `E023` / `EP23` / `第23集` / 开头数字
 *     统一成 `第 23 集`（多季 `S02E05` → `S02 · 第 5 集`）；命中不了才回退
 *     `第 N 集`（N = index + 1）。
 *
 * ⚠ 绝不允许把 `S01E01.2160p.WEB-DL.H265.mkv` 这样的原文件名塞进展示位。
 */

/** 清洗符号噪声：保留中文/字母/数字/常见标点，去掉竖线乱码与不可见字符 */
export function tidyText(raw: string): string {
  return String(raw ?? '')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .replace(/[|｜¦]/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * **清晰度/编码/语言标签**（出现即视为噪声 token）。
 *
 * 这些词单独成段时毫无剧名价值，拼接正则时用 `\b` 或整段等值判定，
 * 避免误伤 `4K花园` 这种真实片名。
 */
const NOISE_TOKENS: readonly string[] = [
  '4k', '8k', '2160p', '1080p', '720p', '480p', 'uhd', 'hdr', 'hdr10', 'dv', 'dolby',
  'web-dl', 'webdl', 'webrip', 'bluray', 'blu-ray', 'bdrip', 'remux', 'hdtv', 'dvdrip',
  'h264', 'h265', 'hevc', 'avc', 'x264', 'x265', 'aac', 'ac3', 'dts', 'flac', 'atmos',
  '国语', '粤语', '国粤双语', '中字', '中英双字', '双语', '字幕', '内嵌', '简繁',
  '合集', '全集', '正片', '蓝光原盘', '原盘', '完结', '更新中', '高清', '超清', '标清',
  'season', 'complete', 'repack', 'proper', 'extended', 'uncut',
];

/** 该 token 是否是噪声（大小写不敏感，整段等值） */
export function isNoiseToken(tok: string): boolean {
  const t = tidyText(tok).toLowerCase().replace(/^[.[\](){}《》\-–—_]+|[.[\](){}《》\-–—_]+$/g, '');
  if (!t) return true;
  if (NOISE_TOKENS.includes(t)) return true;
  /* `web-dl` / `blu-ray` 这类连字符词：去掉连字符再比一次 */
  if (NOISE_TOKENS.includes(t.replace(/[-_.]/g, ''))) return true;
  /* `S01` / `S1` / `Season01` / `第1季` / `第一季` */
  if (/^s\d{1,2}$/.test(t)) return true;
  if (/^season\s*\d{1,2}$/.test(t)) return true;
  if (/^第[0-9一二三四五六七八九十百]+季$/.test(t)) return true;
  /* `001-176` / `1-100` / `01-24` 这类集数区间 */
  if (/^\d{1,4}\s*[-~—–]\s*\d{1,4}$/.test(t)) return true;
  /* `第1-24集` / `1-24集` */
  if (/^\d{1,4}\s*[-~—–]\s*\d{1,4}\s*[集话話]$/.test(t)) return true;
  if (/^第?\d{1,4}\s*[-~—–]\s*\d{1,4}\s*[集话話]$/.test(t)) return true;
  /* 纯年份（1900–2100）当噪声 */
  if (/^(19|20)\d{2}$/.test(t)) return true;
  return false;
}

/**
 * **弱目录名判定**（整段判定，不做子串匹配）。
 *
 * 只有整段都是噪声/分季/集数区间时才算弱；
 * `凡人修仙传 4K` 这种带真实主名的段落 **不算弱**。
 */
export function isWeakTitle(raw: string): boolean {
  const t = tidyText(raw);
  if (!t) return true;
  /* 整段一个噪声词 */
  if (isNoiseToken(t)) return true;
  /* 拆 token 后全部是噪声 → 弱 */
  const toks = t.split(/[\s._\-–—()\[\]{}《》/\\]+/).filter(Boolean);
  if (toks.length && toks.every((x) => isNoiseToken(x))) return true;
  return false;
}

/** 从文件名里剥掉扩展名 */
export function stripExt(name: string): string {
  return tidyText(name).replace(/\.(mkv|mp4|avi|ts|m2ts|flv|wmv|mov|rmvb|webm|m4v|mpg|mpeg)$/i, '');
}

/** 集数解析结果 */
export interface EpisodeNumber {
  /** 季号（`S02E05` → 2）；无季信息为 0 */
  readonly season: number;
  /** 集号（1 起）；解析不到为 0 */
  readonly episode: number;
  /** 命中解析时是否带季号（决定展示是否加 `S02 · `） */
  readonly hasSeason: boolean;
}

const CN_NUM: Readonly<Record<string, number>> = {
  零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15, 十六: 16, 十七: 17, 十八: 18, 十九: 19,
  二十: 20,
};

function cnToNumber(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  const v = CN_NUM[s];
  if (v !== undefined) return v;
  /* 二十一 ~ 九十九 的简单组合 */
  const m = /^([一二三四五六七八九])十([一二三四五六七八九])?$/.exec(s);
  if (m) return (CN_NUM[m[1] ?? ''] ?? 0) * 10 + (m[2] ? (CN_NUM[m[2]] ?? 0) : 0);
  return 0;
}

/**
 * **从任意文本里抽集号**（文件名 / 集标题 / 目录名）。
 *
 * 依次尝试：
 *  ① `S02E05` / `S02.E05` / `S02 EP05`
 *  ② `E023` / `EP23` / `Episode 23`
 *  ③ `第23集` / `第23话` / `第23話` / `第二十三集`
 *  ④ 独立的连续数字段（`177 4K.mp4` → 177），但拒绝年份（1900–2100）与分辨率（2160/1080/720/480）
 *  ⑤ `- 23` / `_23` 这类尾段数字
 */
export function parseEpisodeNumber(text: string): EpisodeNumber {
  const s = stripExt(String(text ?? ''));
  const none: EpisodeNumber = { season: 0, episode: 0, hasSeason: false };
  if (!s) return none;

  /* ① S02E05 / S02.E05 / S02 EP05 */
  const se = /(?:^|[^A-Za-z])S(\d{1,2})[\s._-]*(?:E|EP|Episode\s*)(\d{1,4})(?![0-9])/i.exec(s);
  if (se) {
    const season = Number(se[1]);
    const ep = Number(se[2]);
    if (ep > 0) return { season, episode: ep, hasSeason: season > 0 };
  }

  /* ② E023 / EP23 / Episode 23（不带季号） */
  const eOnly = /(?:^|[^A-Za-z])E(?:P(?:ISODE)?)?[\s._-]*(\d{1,4})(?![0-9])/i.exec(s);
  if (eOnly) {
    const ep = Number(eOnly[1]);
    if (ep > 0) return { season: 0, episode: ep, hasSeason: false };
  }

  /* ③ 第23集 / 第23话 / 第二十三集 */
  const cn = /第\s*([0-9]{1,4}|[一二三四五六七八九十]{1,3})\s*[集话話]/.exec(s);
  if (cn && cn[1]) {
    const ep = cnToNumber(cn[1]);
    if (ep > 0) return { season: 0, episode: ep, hasSeason: false };
  }

  /* ④ 独立数字段（先剥离编码/声道/位深噪声段，拒绝 H.265/DDP5.1/年份/分辨率误判集号） */
  const noCodec = s
    .replace(/(?:^|[^A-Za-z0-9])(?:[hx]\.?26[45]|ddp?\s*\d(?:\.\d)?|aac\s*\d(?:\.\d)?|ac3|dts[\s._-]*hd|dts|hdr10\+?|dv|10bit|8bit|[57]\.[01])(?![A-Za-z0-9])/gi, ' ')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ');
  const tokens = noCodec.split(/[\s._\-–—()\[\]{}《》/\\]+/).filter(Boolean);
  for (const tok of tokens) {
    if (!/^\d{1,4}$/.test(tok)) continue;
    const n = Number(tok);
    if (n <= 0) continue;
    /* 年份 */
    if (n >= 1900 && n <= 2100) continue;
    /* 分辨率 / 常见刷新率 */
    if ([2160, 1440, 1080, 720, 480, 360, 240, 60, 120, 144].includes(n)) continue;
    /* 连续数字必须“像集号”：1..999 */
    if (n > 999) continue;
    return { season: 0, episode: n, hasSeason: false };
  }

  /* ⑤ 尾段 `- 23`（同样基于清洗后的串，兜底连写形态） */
  const tail = /(?:^|[^0-9])(\d{1,3})$/.exec(noCodec.trim());
  if (tail && tail[1]) {
    const n = Number(tail[1]);
    if (n > 0 && n <= 999 && ![720, 480, 360, 240, 60, 120, 144].includes(n)) {
      return { season: 0, episode: n, hasSeason: false };
    }
  }

  return none;
}

/**
 * **集数展示文案**（双端唯一格式）。
 *
 * ```
 * S02E05  → S02 · 第 5 集
 * E023    → 第 23 集
 * 第23集  → 第 23 集
 * 177 4K  → 第 177 集
 * 无集号  → 第 N 集（N = episodeIndex + 1）
 * ```
 */
export function formatEpisodeLabel(
  raw: string | undefined | null,
  episodeIndex = 0,
): string {
  const parsed = parseEpisodeNumber(String(raw ?? ''));
  if (parsed.episode > 0) {
    /* 只有**多季剧**（season ≥ 2）才加 `S02 · ` 前缀；S01 属于单季，前缀是噪声 */
    return parsed.hasSeason && parsed.season >= 2
      ? `S${String(parsed.season).padStart(2, '0')} · 第 ${parsed.episode} 集`
      : `第 ${parsed.episode} 集`;
  }
  const idx = Number.isFinite(episodeIndex) && episodeIndex >= 0 ? Math.floor(episodeIndex) : 0;
  return `第 ${idx + 1} 集`;
}

/** 从文件名里剥掉集号/清晰度/编码噪声，留下可能的剧名（用于第 ③ 级兜底） */
export function titleFromFileName(raw: string): string {
  let s = stripExt(raw);
  /* 去掉 S01E01 / E01 / 第1集 段 */
  s = s.replace(/(?:^|[^A-Za-z])S\d{1,2}[\s._-]*(?:E|EP|Episode\s*)\d{1,4}/gi, ' ');
  s = s.replace(/(?:^|[^A-Za-z])E(?:P(?:ISODE)?)?[\s._-]*\d{1,4}(?![0-9])/gi, ' ');
  s = s.replace(/第\s*(?:\d{1,4}|[一二三四五六七八九十]{1,3})\s*[集话話]/g, ' ');
  /**
   * **词组级噪声先删**：`WEB-DL` / `Blu-Ray` / `国粤双语` 这类带分隔符的
   * 复合词拆成 token 后就认不出来了（`WEB` 与 `DL` 都不在单词表里），
   * 所以必须在分词前整段删掉。
   */
  s = s.replace(/\b(web[\s._-]?dl|web[\s._-]?rip|blu[\s._-]?ray|bd[\s._-]?rip|h\.?26[45]|x\.?26[45]|dolby[\s._-]?vision)\b/gi, ' ');
  s = s.replace(/(?:国粤双语|中英双字|蓝光原盘)/g, ' ');
  s = s.replace(/[.\s_\-–—()[\]{}]+/g, ' ');
  const toks = s.split(/\s+/).filter((t) => t && !isNoiseToken(t));
  const out = toks.join(' ').trim();
  return out;
}

/**
 * **真实剧名提取**（优先级链，纯函数）。
 *
 * @param shareTitle  分享本身的标题（最权威）
 * @param crumbs      面包屑目录名，从外到内
 * @param fileName    当前视频文件名（最后兜底）
 * @param fallback    全都拿不到时的兜底（通常是 `夸克分享`）
 */
export function pickRealTitle(opts: {
  readonly shareTitle?: string;
  readonly crumbs?: readonly string[];
  readonly fileName?: string;
  readonly fallback?: string;
}): string {
  const share = tidyText(opts.shareTitle ?? '');
  if (share && !isWeakTitle(share)) return share;

  for (const c of opts.crumbs ?? []) {
    const t = tidyText(c);
    if (t && !isWeakTitle(t)) return t;
  }

  const fromFile = titleFromFileName(opts.fileName ?? '');
  if (fromFile && !isWeakTitle(fromFile)) return fromFile;

  const fb = tidyText(opts.fallback ?? '');
  return fb || '未命名';
}

/**
 * **面包屑里的“外层真实剧名 + 内层子目录”**。
 *
 * 返回 `{ title, dirName }`：
 *  · `title`     = 首个非弱目录（外层真实剧名）；
 *  · `dirName`   = 最后一个目录名（可能是 `Season 1` / `001-176`，用于界面副标题）。
 */
export function splitCrumbs(crumbs: readonly string[]): { title: string; dirName: string } {
  const list = (crumbs ?? []).map((c) => tidyText(c)).filter(Boolean);
  const title = list.find((c) => !isWeakTitle(c)) ?? '';
  const dirName = list.length ? list[list.length - 1]! : '';
  return { title, dirName };
}
