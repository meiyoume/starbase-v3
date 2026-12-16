/**
 * **「粘贴即播」分享解析器**：把一段乱糟糟的分享文案变成可播列表，并做分流。
 *
 * 完整链路：
 *   文案 → parseShareText（抽 shareId/passcode/title）
 *        → shareToken（换 stoken）
 *        → 递归展开目录（深度/条目数双重上限，请求走限速客户端）
 *        → cleanDirectoryEntries（滤广告小视频/图片/txt，挑字幕）
 *        → buildEpisodes（自然集数排序 + 字幕配对）
 *        → classifyResolution（single / series / empty）
 *
 * **零多余点击分流**（这是产品要求，也是"用户少一步就少一次风控机会"）：
 *   · `single` —— 只有一部正片：调用方直接转存这 1 个文件 → 拉直链 → 进播放页，
 *     **不弹确认框、不进目录页**；
 *   · `series` —— 多集：把完整列表交给右侧选集栏，**只转存并起播第 1 集**
 *     （严禁一次性转存整部剧，那是云盘写接口的大忌）。
 *
 * 本模块**不做转存**（那是 service 的事），只负责"解析出该播什么"。
 */
import { QUARK_SHARE_MAX_DEPTH, QUARK_SHARE_MAX_ENTRIES } from '../../shared/constants';
import type { QuarkEntry, ShareEpisode, ShareResolution } from '../../shared/ipc-contract';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import type { QuarkApi } from './api';
import {
  buildEpisodes, classifyResolution, cleanDirectoryEntries, guessTitle, parseShareText,
} from './share-parser';

export interface ResolveOptions {
  /** 递归深度上限（默认 QUARK_SHARE_MAX_DEPTH） */
  readonly maxDepth?: number;
  /** 条目总数上限（默认 QUARK_SHARE_MAX_ENTRIES） */
  readonly maxEntries?: number;
  /**
   * **快速模式**（搜盘一键播放用）。
   *
   * 为什么需要：搜盘站点给的分享大量是"几百条的大合集"，
   * 完整展开要按 `maxEntries` 走几十次限速请求（1.5s/次）——
   * 真机实测点了「直接播放」后 2 分钟还没出画，用户以为卡死。
   * 快速模式下**只展开到拿到第一个可播视频就停**，
   * 通常 1~2 次请求就够（单文件分享 1 次、`/片名/xxx.mp4` 结构 2 次）。
   *
   * 取舍：拿不到完整选集列表（`episodes` 只含已展开部分），
   * 但搜盘场景用户要的是"立刻看"，选集可以在播放页再解析。
   */
  readonly stopAtFirstVideo?: boolean;
  readonly log?: (msg: string) => void;
}

export interface ResolvedShare {
  /** 解析结果（给界面的完整信息） */
  readonly resolution: ShareResolution;
  /** 分享 id 与 stoken（后续转存必需，不进界面） */
  readonly pwdId: string;
  readonly stoken: string;
  /** 每个 fid 对应的 share_fid_token（转存必需，必须原样带回） */
  readonly fidTokens: ReadonlyMap<string, string>;
}

/** 解析过程中的内部累积 */
interface Accum {
  videos: { entry: QuarkEntry; depth: number; dirName: string }[];
  subs: QuarkEntry[];
  filtered: string[];
  entriesSeen: number;
}

/**
 * 解析一段分享文案，得到"该播什么"。
 *
 * 失败时给出**白话原因**（不是技术栈信息）：
 *   · 文案里没链接 → "这段文字里没找到夸克分享链接"
 *   · 提取码错/失效 → 由 api 抛"分享链接打不开（提取码可能不对，或分享已失效）"
 *   · 分享里没有视频 → "这个分享里没找到能播的视频"
 */
export async function resolveShare(
  rawText: string,
  api: QuarkApi,
  opts: ResolveOptions = {},
): Promise<Result<ResolvedShare>> {
  const log = opts.log ?? (() => { /* silent */ });
  const maxDepth = opts.maxDepth ?? QUARK_SHARE_MAX_DEPTH;
  const maxEntries = opts.maxEntries ?? QUARK_SHARE_MAX_ENTRIES;

  // ---- 1. 文案 → link ----
  const parsed = parseShareText(rawText);
  if (!parsed) {
    return fail(appError('BAD_INPUT', '这段文字里没找到夸克分享链接，请检查是不是复制全了'));
  }
  log(`[share] pwd_id=${parsed.shareId} 有提取码=${parsed.passcode ? '是' : '否'}`);

  // ---- 2. 换 stoken ----
  const tok = await api.shareToken(parsed.shareId, parsed.passcode);
  if (!tok.ok) return tok;
  const stoken = tok.data;

  // ---- 3. 递归展开 ----
  const acc: Accum = { videos: [], subs: [], filtered: [], entriesSeen: 0 };
  const fidTokens = new Map<string, string>();
  const walked = new Set<string>();     // 防同一目录重复展开（死循环/互链）

  const walk = async (pdirFid: string, depth: number, dirName = ''): Promise<Result<void>> => {
    if (depth > maxDepth) {
      log(`[share] 达到深度上限 ${maxDepth}，停止展开`);
      return ok(undefined);
    }
    if (acc.entriesSeen >= maxEntries) {
      log(`[share] 达到条目上限 ${maxEntries}，停止展开`);
      return ok(undefined);
    }
    const key = pdirFid || '0';
    if (walked.has(key)) return ok(undefined);
    walked.add(key);

    const page = await api.shareDir(parsed.shareId, stoken, pdirFid);
    if (!page.ok) return page;
    const entries = page.data;
    acc.entriesSeen += entries.length;

    const subdirs: QuarkEntry[] = [];
    for (const e of entries) {
      if (e.isDir) { subdirs.push(e); continue; }
      // 记住每个文件的 share_fid_token（转存时必须原样带）
      if (e.shareFidToken) fidTokens.set(e.fid, e.shareFidToken);
    }

    // 本层清洗（广告过滤/字幕识别都只在同一目录内比较，跨目录不比较体积）
    const cleaned = cleanDirectoryEntries(entries);
    for (const v of cleaned.videos) acc.videos.push({ entry: v, depth, dirName });
    acc.subs.push(...cleaned.subtitles);
    acc.filtered.push(...cleaned.filtered);

    /**
     * **快速模式：本层已经找到可播视频就停**（搜盘一键播放用）。
     * 首层就是单文件/平铺剧集时，1 次请求即可返回。
     *
     * ⚠ **不能"本层没视频就收手"**：真机实测大量分享的根目录只有
     * 「必看说明.txt / 扫码关注.jpg / 第一季/」这类条目，视频都在子目录里。
     * 所以快速模式只在**已经拿到视频**时才提前退出，否则照常往下递归
     * （只是不再遍历已拿到视频之后的兄弟目录）。
     */
    if (opts.stopAtFirstVideo && acc.videos.length > 0) {
      log(`[share] 快速模式：本层已找到 ${acc.videos.length} 个视频，停止展开`);
      return ok(undefined);
    }

    // 递归子目录（顺序执行，靠 RateLimitedHttpClient 保证间隔）
    for (const d of subdirs) {
      if (acc.entriesSeen >= maxEntries) break;
      const r = await walk(d.fid, depth + 1, d.name || dirName);
      if (!r.ok) return r;
      /** 快速模式：子目录里拿到视频就立刻收手，不再遍历后面的兄弟目录 */
      if (opts.stopAtFirstVideo && acc.videos.length > 0) {
        log('[share] 快速模式：子目录已找到视频，停止展开');
        break;
      }
    }
    return ok(undefined);
  };

  const walked0 = await walk('0', 0, '');
  if (!walked0.ok) return walked0;

  // ---- 4. 组集 + 排序 ----
  const videos = acc.videos.map((v) => v.entry);
  const episodes: ShareEpisode[] = buildEpisodes(videos, acc.subs);
  const kind = classifyResolution(episodes);

  const guessed = guessTitle(episodes.map((e) => e.name), '');
  const isWeakTitle = (t: string): boolean => {
    const s = String(t || '').trim();
    if (!s) return true;
    const stripped = s
      .replace(/\.[^.]{2,5}$/, '')
      .replace(/\b(?:19|20)\d{2}\b[\s\S]*$/, '')
      .replace(/\b(?:S\d{1,2}E\d{1,3}|E(?:P)?\d{1,3}|2160p|1080p|720p|4k|uhd|hdr\w*|dv|web-?dl|h\.?26[45]|hevc|ddp\d?\.?\d?)\b/gi, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
    return stripped.length < 2;
  };
  const dirFallback = acc.videos.find((v) => v.dirName && !isWeakTitle(v.dirName))?.dirName ?? '';
  const title = parsed.title
    || (guessed && !isWeakTitle(guessed) ? guessed : '')
    || dirFallback
    || guessed
    || '夸克分享';

  if (kind === 'empty') {
    return ok({
      resolution: {
        kind: 'empty',
        shareId: parsed.shareId,
        passcode: parsed.passcode,
        title,
        episodes: [],
        reason: acc.filtered.length
          ? '这个分享里只有广告/图片之类，没有能播的视频，换一条再试'
          : '这个分享里没找到能播的视频，换一条再试',
        filtered: acc.filtered,
      },
      pwdId: parsed.shareId,
      stoken,
      fidTokens,
    });
  }

  log(`[share] 解析出 ${episodes.length} 集（${kind}），过滤 ${acc.filtered.length} 项`);
  return ok({
    resolution: {
      kind,
      shareId: parsed.shareId,
      passcode: parsed.passcode,
      title,
      episodes,
      filtered: acc.filtered,
    },
    pwdId: parsed.shareId,
    stoken,
    fidTokens,
  });
}

/**
 * 根据分流结果决定"这一轮要转存哪些 fid"。
 *
 * · single → 就那 1 个
 * · series → **只有第 index 集**（严禁整部剧一起转存）
 *
 * 这条逻辑单独抽出来，就是为了能被单测直接断言：
 * "多集时只返回 1 个 fid"。
 */
export function pickFidsToSave(
  res: ShareResolution,
  index: number,
): { fids: string[]; reason: string } {
  if (res.kind === 'empty' || res.episodes.length === 0) {
    return { fids: [], reason: '没有可播的集' };
  }
  const i = Math.max(0, Math.min(index, res.episodes.length - 1));
  const ep = res.episodes[i];
  if (!ep) return { fids: [], reason: '选集下标越界' };
  if (res.kind === 'single') {
    return { fids: [ep.fid], reason: '单集电影：只转存这 1 个文件' };
  }
  return { fids: [ep.fid], reason: `多集剧集：只转存第 ${i + 1} 集（共 ${res.episodes.length} 集，切到哪集存哪集）` };
}
