/**
 * **选集展示格式化与视图偏好**（v4.6.15：全屏 HUD 与窗口右侧抽屉共用同一套视觉口径）。
 *
 * 把杂乱的原始网盘文件名（如 `S01E023.2020.2160p.WEB-DL.H264.AAC.mp4`、`177 4K（重置版）.mp4`）
 * 提炼为网格方块短标（`23` / `177`）与干净可读的列表名，并保留原始文件名供 tooltip 查看。
 */

export type EpisodeViewMode = 'grid' | 'list';

export interface FormattedEpisodeTile {
  /** 网格方块主标签（如 `01`、`23`、`177`） */
  readonly shortBadge: string;
  /** 列表主标题（去除画质编码/扩展名噪声后的可读剧集名） */
  readonly cleanName: string;
  /** 可选精简角标（如 `重置` / `番外` / `SP` / `剧场`） */
  readonly miniTag?: string;
}

const VIEW_STORAGE_KEY = 'starbase.episodes.view';

export function readEpisodeViewMode(totalCount: number): EpisodeViewMode {
  try {
    const raw = window.localStorage.getItem(VIEW_STORAGE_KEY);
    if (raw === 'grid' || raw === 'list') return raw;
  } catch { /* 无 storage 权限时忽略 */ }
  return totalCount >= 6 ? 'grid' : 'list';
}

export function saveEpisodeViewMode(mode: EpisodeViewMode): void {
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, mode);
  } catch { /* 忽略 */ }
}

const EXT_RE = /\.(mp4|mkv|avi|mov|webm|ts|m2ts|flv|wmv|m4v|rmvb)$/i;
const TECH_NOISE_RE = /(?:^|[\s._\-[\]()（）])(?:2160p|1080p|720p|480p|4k|8k|hdr10\+?|hdr|dv|dolby[\s._-]?vision|web[-_.]?dl|webrip|bluray|bdrip|remux|h\.?264|h\.?265|x264|x265|hevc|avc|10bit|8bit|60fps|aac|ac3|ddp\d*(?:\.\d)?|atmos|flac|dts|truehd|hq|高码率?|高帧率?|臻彩|杜比视界)(?=$|[\s._\-[\]()（）])/gi;
const YEAR_ONLY_RE = /(?:^|[\s._\-[\]()（）])(19\d{2}|20\d{2})(?=$|[\s._\-[\]()（）])/g;

function extractMiniTag(stem: string): string | undefined {
  if (/重置版|重制版|remaster/i.test(stem)) return '重置';
  if (/特别篇|番外|ova|oad|\bsp\d*\b/i.test(stem)) return '特别';
  if (/剧场版|大电影|movie/i.test(stem)) return '剧场';
  if (/预告|pv|trailer/i.test(stem)) return '预告';
  if (/花絮|幕后|彩蛋/i.test(stem)) return '花絮';
  return undefined;
}

function padEpNumber(raw: string): string {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return raw;
  return n < 10 ? `0${n}` : String(n);
}

/** 从文件名提取网格短号（尽量还原真实集号，如 S01E023 → 23，177 4K → 177） */
export function extractEpisodeNumber(name: string): string | null {
  const stem = String(name || '').replace(EXT_RE, '').trim();
  if (!stem) return null;
  const se = /\bS\d{1,2}\s*E(\d{1,4})\b/i.exec(stem);
  if (se?.[1]) return padEpNumber(se[1]);
  const zh = /第\s*(\d{1,4})\s*[集话話回期]/u.exec(stem);
  if (zh?.[1]) return padEpNumber(zh[1]);
  const ep = /(?:^|[\s._\-()（）[\]【】])(?:EP?|集)\s*(\d{1,4})(?=$|[\s._\-()（）[\]【】\u4e00-\u9fa5])/i.exec(stem);
  if (ep?.[1]) return padEpNumber(ep[1]);
  const lead = /^(\d{1,4})(?=$|[\s._\-()（）[\]【】\u4e00-\u9fa5])/.exec(stem);
  if (lead?.[1]) {
    const val = parseInt(lead[1], 10);
    if (!(val >= 1900 && val <= 2099)) return padEpNumber(lead[1]);
  }
  const tail = /[\s._\-](\d{1,4})$/.exec(stem.replace(TECH_NOISE_RE, ' ').trim());
  if (tail?.[1]) {
    const val = parseInt(tail[1], 10);
    if (!(val >= 1900 && val <= 2099)) return padEpNumber(tail[1]);
  }
  return null;
}

export function formatEpisodeTile(name: string, index: number): FormattedEpisodeTile {
  const raw = String(name || '').trim();
  const stem = raw.replace(EXT_RE, '').trim();
  const miniTag = extractMiniTag(stem);
  const extracted = extractEpisodeNumber(raw);
  const shortBadge = extracted ?? padEpNumber(String(index + 1));

  // 清洗技术噪声（保留剧集副标题与重置/特别等有意义信息）
  let cleaned = stem
    .replace(TECH_NOISE_RE, ' ')
    .replace(YEAR_ONLY_RE, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // 如果只剩下类似 `S01E023` 或纯数字，转成干净的 `第 23 集`
  if (!cleaned || /^S\d{1,2}\s*E\d{1,4}$/i.test(cleaned) || /^\d{1,4}$/.test(cleaned)) {
    const n = parseInt(shortBadge, 10);
    cleaned = Number.isFinite(n)
      ? `第 ${n} 集${miniTag ? ` · ${miniTag}版` : ''}`
      : (stem || `第 ${index + 1} 集`);
  }

  return {
    shortBadge,
    cleanName: cleaned,
    ...(miniTag ? { miniTag } : {}),
  };
}
