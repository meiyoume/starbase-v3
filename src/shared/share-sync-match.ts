/**
 * **一起看跨端拉片：分享目录页的匹配判定**（v4.6.8）。
 *
 * 安卓端 v4.1.10 修掉的同一条故障链：按 `episodeIndex` 兜底被用在了「只看到
 * 一部分目录」的快路上。电脑端的 `syncQuarkShare` 也有这个快路 ——
 * `quark:browseShare` 只返回**一个目录**的内容，目标集却可能藏在子目录里。
 *
 * 这里的规则与安卓 `SyncMediaLauncher.findExactTarget` 严格对齐：
 *  **只有精确命中（fid / 归一化文件名 / 集号）才算找到**；
 *  `episodeIndex` 兜底只在「这个目录已经是叶子（没有子目录）」时才允许，
 *  因为此时不存在「目标集其实在别的目录」的可能。
 */
import { normalizeEpisodeFileName } from './watch-party';

export interface SharePageLike {
  readonly pdirFid?: string;
  readonly folders: readonly { readonly fid: string; readonly name: string }[];
  readonly videos: readonly { readonly fid: string; readonly name: string }[];
}

export interface ShareMediaLike {
  readonly episodeFid?: string;
  readonly episodeName?: string;
  readonly episodeIndex: number;
}

export interface SharePageMatch {
  /** 是否精确命中了目标集（fid / 文件名 / 集号） */
  readonly exact: boolean;
  /** 能否直接用这一页开播（精确命中，或已到叶子目录可按序号兜底） */
  readonly canPlay: boolean;
  /** 应开播的下标；不可播时为 -1 */
  readonly index: number;
}

/** `第 19 集` / `第19集` / `EP05` / `E5` / `S02 · 第 5 集` —— 不含片名的纯集号 */
const BARE_LABEL = /^(?:s\d{1,2}|第\s*[一二三四五六七八九十\d]+\s*季)?\s*(?:[·•・\-]\s*)?(?:第\s*(\d{1,4})\s*[集话話期回]|ep?(\d{1,4}))$/i;

/** 文件名里任意位置的集号 */
const ANY_EPISODE = /第\s*(\d{1,4})\s*[集话話期回]|s\d{1,2}e(\d{1,4})|ep(\d{1,4})/i;

/** 这段文本是不是「只有集号、没有片名」的裸集标签 */
export function isBareEpisodeLabel(raw: string): boolean {
  const t = String(raw || '').trim();
  return t.length > 0 && !t.includes('/') && !t.includes('\\') && BARE_LABEL.test(t);
}

/** 从集标签或文件名里解析集号；解析不出来返回 -1 */
export function bareEpisodeNumber(raw: string): number {
  const t = String(raw || '').trim();
  if (!t) return -1;
  const bare = BARE_LABEL.exec(t);
  if (bare) return toInt(bare[1], bare[2]);
  const any = ANY_EPISODE.exec(t);
  if (any) return toInt(any[1], any[2], any[3]);
  return -1;
}

function toInt(...groups: (string | undefined)[]): number {
  for (const g of groups) {
    if (g) return Number.parseInt(g, 10);
  }
  return -1;
}

/**
 * 判断「当前浏览的这一页」能否直接开播，以及该播哪一项。
 *
 * @param page      `quark:browseShare` 返回的单层目录
 * @param media     对端推来的媒体描述
 */
export function decideSharePageMatch(page: SharePageLike, media: ShareMediaLike): SharePageMatch {
  const videos = page.videos;
  if (videos.length === 0) return { exact: false, canPlay: false, index: -1 };

  const wantFid = String(media.episodeFid || '').trim();
  if (wantFid) {
    const i = videos.findIndex((v) => v.fid === wantFid);
    if (i >= 0) return { exact: true, canPlay: true, index: i };
  }

  const wantName = String(media.episodeName || '').trim();
  if (wantName) {
    const norm = normalizeEpisodeFileName(wantName);
    if (norm) {
      const i = videos.findIndex((v) => normalizeEpisodeFileName(v.name) === norm);
      if (i >= 0) return { exact: true, canPlay: true, index: i };
    }
    /* 对端（v4.1.9 存量记录）只给了裸集标签：按集号找，绝不因此回落到序号 */
    if (isBareEpisodeLabel(wantName)) {
      const n = bareEpisodeNumber(wantName);
      if (n > 0) {
        const i = videos.findIndex((v) => bareEpisodeNumber(v.name) === n);
        if (i >= 0) return { exact: true, canPlay: true, index: i };
      }
    }
  }

  /*
   * 没有精确命中：
   *  · 目录下面还有子目录 → 目标集可能在别处，这一页不能直接开播；
   *  · 已经是叶子目录 → 不存在「别的目录」，此时按序号兜底是安全的。
   */
  if (page.folders.length > 0) return { exact: false, canPlay: false, index: -1 };
  const clamped = Math.max(0, Math.min(videos.length - 1, Math.floor(Number(media.episodeIndex) || 0)));
  return { exact: false, canPlay: true, index: clamped };
}

/** 自动拉起的去重键：与安卓 `SyncUiLogic.mediaKey` 同构，并补上目录（见 isSameWatchPartyMedia） */
export function shareMediaKey(media: ShareMediaLike & { readonly shareId: string; readonly pdirFid?: string }): string {
  const fid = String(media.episodeFid || '').trim();
  if (fid) return `q:${media.shareId}|f:${fid}`;
  const name = normalizeEpisodeFileName(media.episodeName || '');
  if (name) return `q:${media.shareId}|n:${name}|${media.pdirFid || ''}`;
  return `q:${media.shareId}|i:${media.episodeIndex}|${media.pdirFid || ''}`;
}
