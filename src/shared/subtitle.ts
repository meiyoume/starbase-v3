/**
 * **字幕系统共享类型**（v4.2.0）。
 *
 * 主进程 / preload / 渲染层三方共用；纯数据，无副作用。
 */

/** 一条"候选字幕"（在线搜索结果条目） */
export interface SubtitleCandidate {
  /** 源内唯一 id（用于 `subtitle:mountOnline`） */
  readonly id: string;
  /** 展示标题（通常是片源名 + 语言标记） */
  readonly title: string;
  /** 来源站（"SubHD" 等） */
  readonly source: string;
  /** 语言标记（已归一化：简体 / 繁体 / 双语 / 英文 / 未知） */
  readonly lang: string;
  /** 格式（srt / ass / ssa / vtt / zip / sup / 未知） */
  readonly format: string;
  /** 文件大小（字节；未知 0） */
  readonly sizeBytes: number;
  /** 评分（越高越靠前，渲染层只排序不重算） */
  readonly score: number;
  /** 详情页地址（"在浏览器里打开"用；空串表示没有） */
  readonly detailUrl: string;
}

/** 一次搜索的结果 */
export interface SubtitleSearchResult {
  /** 归一化后的实际搜索词 */
  readonly query: string;
  /** 命中的源名列表（本次真的参与了） */
  readonly sources: readonly string[];
  /** 候选（已按 score 降序） */
  readonly items: readonly SubtitleCandidate[];
  /** 各源的状态（失败原因、条数） */
  readonly stats: readonly SubtitleSourceStat[];
  /** 是否因为离线硬闸被拦 */
  readonly offlineBlocked: boolean;
  /**
   * **降级说明**（v4.2.1）。
   *
   * 非空表示"这次不是首选结果"：
   *  · `去掉年份后命中` —— 年份写错/豆瓣年份不准；
   *  · `未找到中文字幕，已提供英文原声字幕` —— 中文 0 条，已拉 `eng` 兜底。
   * 界面必须把它显示出来，否则用户会以为拿到的是中文字幕。
   */
  readonly fallbackNote?: string;
  /**
   * **零命中说明**（v4.2.3）。
   *
   * 非空表示"这部片一条相关字幕都没找到"。与 [fallbackNote] 的区别：
   * `fallbackNote` 是"给的是次优结果（比如英文原声）"，
   * 而 `noResultNote` 是"**确实没有**，别拿别的片充数"。
   *
   * 界面必须在列表为空时把它显示出来，并保留「去中文站」入口 ——
   * 用户至少要有一条明确的下一步，而不是对着空白框猜。
   */
  readonly noResultNote?: string;
}

export interface SubtitleSourceStat {
  readonly id: string;
  readonly name: string;
  readonly ok: boolean;
  readonly count: number;
  readonly elapsedMs: number;
  /** 失败原因（成功时为空） */
  readonly error: string;
}

/** 挂载结果 */
export interface SubtitleMountResult {
  /** 落盘后的本地 UTF-8 字幕绝对路径 */
  readonly path: string;
  /** 源编码（转换前） */
  readonly encoding: string;
  /** 是否做了编码转换 */
  readonly converted: boolean;
  /** 实际写入的扩展名 */
  readonly ext: string;
  /** mpv 侧新增/选中的轨道 id */
  readonly trackId: number;
  /** 应用的字幕延迟（秒） */
  readonly delaySec: number;
  /**
   * **可读轨名**（v4.2.2）。
   *
   * 落盘文件名是内容哈希（`36e180706f3edc27.srt`），不传这个的话
   * 字幕菜单里显示的就是那串十六进制 —— 用户分不清简体/双语/英文。
   * 形如 `简体 · SubHD` / `本地 · ass` / `分享包内 · 简体`。
   */
  readonly label?: string;
}

/** 当前字幕状态快照（渲染层用来渲染菜单） */
export interface SubtitleState {
  /** sub-delay 当前值（秒） */
  readonly delaySec: number;
  /** 最近一次挂载的本地路径（空串表示没挂过） */
  readonly lastPath: string;
  /** 最近一次挂载的来源标签（"在线 · SubHD" / "本地" / "分享包内"） */
  readonly lastLabel: string;
}

/** 本地选择字幕的入参 */
export interface SubtitlePickRequest {
  /** 调用点标签（决定落盘子目录与提示文案） */
  readonly from?: 'hud' | 'stage' | 'auto';
  /** 视频文件名（用于在 zip 里挑「最佳」，可选） */
  readonly videoStem?: string;
}
