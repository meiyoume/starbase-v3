/**
 * **观看记录 / 我的收藏的共享类型**（Main / Renderer 共用）。
 *
 * 与 `src/main/library/store.ts` 的关系：store 负责 IO 与原子写，
 * 这里只放结构 + **纯判定函数**（续播阈值、时长格式化）——
 * 后者渲染层也要用（进度条文案），放 shared 才不用重复实现一份。
 */

/** 来源类型：夸克网盘 / 夸克分享 / 本地视频 */
export type SourceType = 'quark' | 'quark-share' | 'local';

export const SOURCE_LABEL: Readonly<Record<SourceType, string>> = {
  quark: '夸克网盘',
  'quark-share': '夸克分享',
  local: '本地视频',
};

/**
 * 一条观看记录。
 *
 * **v4.6.7 同剧合并**：同一分享（按 `pwdId` / 规范化分享 URL）只保留一条，
 * 切集时更新这条记录的集数与进度 —— 不再为每集各存一条（旧版会把
 * `凡人修仙传` 拆成 37 条记录）。因此需要额外持久化集数与子目录信息，
 * 续播时才能准确回到「哪一集、哪个子目录的哪个文件」。
 */
export interface HistoryEntry {
  readonly id: string;
  readonly title: string;
  readonly sourceType: SourceType;
  readonly fid: string;
  readonly filePath: string;
  readonly dirFid: string;
  readonly shareKey: string;
  readonly currentTime: number;
  readonly duration: number;
  /** 0~100，一位小数 */
  readonly percent: number;
  readonly poster: string;
  readonly updatedAt: number;
  /** 集索引（0 起）；-1 / 缺省 = 未知 */
  readonly episodeIndex?: number;
  /** 人类可读集数（如 `第 23 集` / `S02 · 第 5 集`） */
  readonly episodeLabel?: string;
  /** 该集的原始名（文件名或集标题），续播定位用 */
  readonly episodeName?: string;
  /** 该集在网盘里的 fid（转存后 / 分享内） */
  readonly episodeFid?: string;
  /** 该集所在子目录 fid（`Season 1` / `001-176` 这类） */
  readonly pdirFid?: string;
  /** 分享的 pwdId（同剧合并键，也用于续播直达） */
  readonly pwdId?: string;
}

/** 一条收藏 */
export interface FavoriteEntry {
  readonly id: string;
  readonly title: string;
  /** 豆瓣条目 id（发现大厅收藏的都有） */
  readonly subjectId: string;
  readonly poster: string;
  readonly score: number;
  readonly year: string;
  readonly sourceType: SourceType;
  readonly fid: string;
  readonly filePath: string;
  readonly dirFid: string;
  readonly shareKey: string;
  readonly updatedAt: number;
}

/** 写入观看记录的入参（id 可省，主进程按业务键派生） */
export type HistoryUpsertInput = Omit<HistoryEntry, 'id' | 'percent' | 'updatedAt'> & { readonly id?: string };

/** 写入收藏的入参 */
export type FavoriteInput = Omit<FavoriteEntry, 'id' | 'updatedAt'> & { readonly id?: string };

/** **续播阈值**：少于 10 秒不续播；看到 95% 以上视为看完，从头播 */
export const RESUME_MIN_SEC = 10;
export const RESUME_MAX_PERCENT = 95;

/** 观看记录最多保留条数 */
export const HISTORY_LIMIT = 200;

export type ResumeDecision =
  | { readonly action: 'resume'; readonly atSec: number }
  | { readonly action: 'restart'; readonly reason: 'too-early' | 'finished' | 'invalid' };

/**
 * 决定要不要续播（纯函数，主进程与单测共用）。
 *
 *   · `< 10s`      → 从头（`too-early`）
 *   · `10s ~ <95%` → 续播
 *   · `>= 95%`     → 从头（`finished`）
 *
 * 边界：**正好 10s 续播**，**正好 95% 重播**（用户原文："`10 秒` 且 `< 95%`"、
 * "`>= 95%`"）。两条边界都有单测钉住。
 */
export function decideResume(currentTime: number, duration: number): ResumeDecision {
  const c = Number(currentTime);
  const d = Number(duration);
  if (!Number.isFinite(c) || !Number.isFinite(d) || d <= 0 || c < 0) {
    return { action: 'restart', reason: 'invalid' };
  }
  if (c < RESUME_MIN_SEC) return { action: 'restart', reason: 'too-early' };
  if ((c / d) * 100 >= RESUME_MAX_PERCENT) return { action: 'restart', reason: 'finished' };
  return { action: 'resume', atSec: c };
}

/** 进度百分比（0~100，一位小数） */
export function percentOf(currentTime: number, duration: number): number {
  const c = Number(currentTime);
  const d = Number(duration);
  if (!Number.isFinite(c) || !Number.isFinite(d) || d <= 0) return 0;
  return Math.round(Math.min(100, Math.max(0, (c / d) * 100)) * 10) / 10;
}

/** 秒 → `MM:SS` / `H:MM:SS` */
export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

/** 上次观看时间 → 「刚刚 / 5 分钟前 / 昨天 / 12-08」 */
export function formatWatchedAt(ts: number, now = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const min = Math.floor(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day === 1) return '昨天';
  if (day < 7) return `${day} 天前`;
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 起播前"要不要续播"的回答（主进程算好，渲染层只管用） */
export interface ResumeHint {
  readonly resume: boolean;
  /** 续播起点（秒）；不续播时 0 */
  readonly atSec: number;
  /** 上次进度百分比 */
  readonly percent: number;
  /** 已看时长（秒） */
  readonly currentTime: number;
  /** 总时长（秒） */
  readonly duration: number;
  /** 不续播的原因：`too-early` / `finished` / `invalid`；续播时为空串 */
  readonly reason: 'too-early' | 'finished' | 'invalid' | '';
}

/**
 * **续播失败的白话文案**（v3.3.1，v3.7.0 重写分类）。
 *
 * 旧实现把 `NETWORK` 一律糊成「网络有点问题」—— 真机账单里 HUANY 的
 * 真实原因是 `code=21001 file not found`（转存后的 fid 在云盘里不存在），
 * 用户看到"网络问题"只会反复重试同一条死 fid。
 *
 * 现在的分类顺序（越具体越先判）：
 *  ① 登录失效 → 扫码登录
 *  ② 分享失效（41012 / 41031 / …）→ 换一条
 *  ③ 提取码 / 空 stoken → 码不对
 *  ④ 限流（429 / 50003 / 频繁）→ 等一会再试
 *  ⑤ 云盘文件不存在（21001 / file not found）→ 这条片被删了
 *  ⑥ 无可用流 → 换清晰度/换源
 *  ⑦ 真正的超时/断网 → 才是"网络问题"
 */
export function explainResumeFailure(
  err: { readonly code?: string; readonly message?: string; readonly detail?: string },
  title: string,
): string {
  const name = String(title ?? '').trim();
  const who = name ? `「${name}」` : '这条记录';
  const code = String(err?.code ?? '');
  const raw = String(err?.message ?? '').trim();
  const detail = String(err?.detail ?? '');
  const all = `${code} ${raw} ${detail}`;

  if (code === 'AUTH' || /登录|扫码|AUTH|未登录|token 失效/i.test(all)) {
    return `${who}需要重新登录夸克。请到「设置 → 夸克账号」扫码登录后再试。`;
  }
  /**
   * **提取码不对 / 空 stoken 先于"分享失效"判定**（v3.7.0）。
   *
   * 「提取码不对，或这条分享已经失效」这句同时含"失效"字样，
   * 若先跑死链正则就会被吞成「分享链接已失效」—— 用户以为要换片源，
   * 实际只是码错了。所以提取码必须优先判。
   */
  if (/提取码|passcode|stoken 为空/i.test(all)) {
    return `${who}打不开：提取码不对，或分享已失效。可以换一条片源再试。`;
  }
  /** 分享本身没了（分享者取消 / 过期 / 被删） */
  if (/41012|41031|41008|41010|41011|分享.*(失效|不存在|已删除|已过期|取消)/.test(all)) {
    return `${who}的分享链接已经失效或被删除了。可以在搜索页换一条片源，或点卡片右上角 × 清掉这条记录。`;
  }
  /** 限流：给出可执行的等待动作，而不是"网络" */
  if (code === 'RATE_LIMIT' || /429|50003|频繁|限流|too many|rate.?limit/i.test(all)) {
    return `${who}暂时打不开：夸克请求太频繁，请等 15 秒再点一次。`;
  }
  /** 云盘里的文件没了（转存没落地 / 被清掉）—— HUANY 就是这条 */
  if (/21001|file not found|文件已删除|文件不存在/i.test(all)) {
    return `${who}在云盘里的文件已经不存在了（分享已转存过但文件被清理）。请重新在搜索页找这条片。`;
  }
  /** 接口通了但没有可播流 */
  if (/没有返回可用的视频流|暂无.*(流|画质)|no (playable )?stream/i.test(all)) {
    return `${who}这条线路暂时没有可播流，可以换个清晰度或换一条片源再试。`;
  }
  /** 解析器层面的失效 */
  if (/没有能播的视频|没找到夸克分享|解析失败|BAD_INPUT/.test(all)) {
    return `${who}的分享链接已经失效或被删除了。可以点卡片右上角 × 清掉这条记录。`;
  }
  /** **只有真正的连接问题才提网络** */
  if (code === 'NETWORK' && /超时|timeout|ECONN|ENOTFOUND|断网|连不上|network|fetch failed|socket/i.test(all)) {
    return `${who}暂时打不开：网络连接超时，稍后再点一次试试。`;
  }
  /** 其它 NETWORK 但仍不该说"网络"（例如"两路都失败"带具体原因）→ 把原因如实给出 */
  if (raw) return `${who}打不开了：${raw}${detail ? `（${detail.slice(0, 80)}）` : ''}`;
  return `${who}打不开了，稍后再试。`;
}
