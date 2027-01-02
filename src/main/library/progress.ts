/**
 * **观看进度自动保存器**（主进程）。
 *
 * 触发点（用户要求）：
 *   · 每 10 秒（播放中）
 *   · 暂停 / 切集 / 关闭播放 / 退出软件
 *
 * 设计要点：
 *  ① **不做时间轮询 mpv**：mpv 的状态本就通过 `evt:state` 以 ~4Hz 推上来，
 *     这里只需在收到状态时判断"距上次保存是否超过 10 秒"，零额外 IPC。
 *  ② **节流落盘**：`LibraryStore.upsertHistory` 每次都写盘，
 *     4Hz 直接写会把磁盘打满 —— 所以这里自己做 10 秒节流，
 *     但"暂停/关闭"这类**终态**必须强制落盘（flush）。
 *  ③ **身份绑定**：`begin()` 时确定这条播放属于谁（夸克 fid / 分享 / 本地路径），
 *     之后所有 `onState()` 都写同一个 id，避免"片名变了但 id 没变"的串条。
 */
import type { PlaybackState } from '../../shared/types';
import type { LibraryStore } from './store';
import type { SourceType } from '../../shared/library';
import { historyId } from './store';

export const AUTOSAVE_INTERVAL_MS = 10_000;

export interface NowPlaying {
  readonly title: string;
  readonly sourceType: SourceType;
  readonly fid?: string;
  readonly filePath?: string;
  readonly dirFid?: string;
  readonly shareKey?: string;
  readonly poster?: string;
  /** v4.6.7：集元信息（同剧合并后必须随进度一起更新） */
  readonly episodeIndex?: number;
  readonly episodeLabel?: string;
  readonly episodeName?: string;
  readonly episodeFid?: string;
  readonly pdirFid?: string;
  readonly pwdId?: string;
  /** v5.1.2：断点续播目标秒数（前 4.5s 内拦截 <2.5s 假读数，防快速退出覆盖历史进度） */
  readonly resumeTargetSec?: number;
}

export class ProgressTracker {
  private readonly store: LibraryStore;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly log: (line: string) => void;
  private current: (NowPlaying & { readonly id: string }) | null = null;
  private beganAt = 0;
  private lastSavedAt = 0;
  private lastPaused: boolean | null = null;
  /** 缓存最近一次收到播放状态的实时位置/总长，确保 flush() 落盘最新位置而非 10s 前旧值 */
  private lastSample: { positionSec: number; durationSec: number } | null = null;

  constructor(opts: {
    store: LibraryStore;
    now?: () => number;
    intervalMs?: number;
    log?: (line: string) => void;
  }) {
    this.store = opts.store;
    this.now = opts.now ?? (() => Date.now());
    this.intervalMs = Math.max(1000, opts.intervalMs ?? AUTOSAVE_INTERVAL_MS);
    this.log = opts.log ?? (() => { /* 静默 */ });
  }

  /** 开始追踪一条播放（起播时调；会先 flush 上一条） */
  begin(np: NowPlaying): string {
    this.flush('切换播放');
    const id = historyId({
      sourceType: np.sourceType,
      fid: np.fid, filePath: np.filePath, shareKey: np.shareKey,
    });
    this.current = { ...np, id };
    this.beganAt = this.now();
    this.lastSavedAt = 0;
    this.lastPaused = null;
    this.lastSample = null;
    this.log(`[progress] 开始追踪 ${np.title}（${id}）`);
    return id;
  }

  /** 当前追踪的 id（没在追踪时 null） */
  currentId(): string | null {
    return this.current?.id ?? null;
  }

  /**
   * 收到播放状态。
   *
   * 返回 `true` 表示这次真的落盘了（真机验收可据此断言 10 秒节流生效）。
   */
  onState(s: PlaybackState): boolean {
    if (!this.current) return false;
    if (s.durationSec > 0 && s.positionSec > 0) {
      this.lastSample = { positionSec: s.positionSec, durationSec: s.durationSec };
    }
    const now = this.now();
    /** **暂停必须立刻存**：暂停是"我要离开一会儿"的强信号，
     *  等 10 秒节流到点才存，用户这时候关软件就丢了。 */
    const justPaused = s.paused === true && this.lastPaused !== true;
    this.lastPaused = s.paused === true;
    if (justPaused) return this.write(s, '暂停');

    if (now - this.lastSavedAt < this.intervalMs) return false;
    return this.write(s, '周期');
  }

  /** 强制落盘（关闭播放 / 切集 / 退出软件）：优先写最近实时进度，避免丢掉最后 10s */
  flush(reason: string): boolean {
    if (!this.current) return false;
    if (this.lastSample && this.lastSample.durationSec > 0 && this.lastSample.positionSec > 0) {
      return this.write(this.lastSample, reason);
    }
    /** 没有新的状态时，仅当仍在同一集才继承旧进度，防止同剧切集未起播前把上一集进度写到新集 */
    const existing = this.store.getHistory(this.current.id);
    if (!existing) return false;
    const curFid = String(this.current.episodeFid || '').trim();
    const oldFid = String(existing.episodeFid || '').trim();
    if (curFid && oldFid && curFid !== oldFid) return false;
    if (
      typeof this.current.episodeIndex === 'number'
      && typeof existing.episodeIndex === 'number'
      && this.current.episodeIndex !== existing.episodeIndex
    ) {
      return false;
    }
    return this.write({ positionSec: existing.currentTime, durationSec: existing.duration }, reason);
  }

  /** 停止追踪（停播完成时调；内部先 flush） */
  stop(reason: string): void {
    this.flush(reason);
    if (this.current) this.log(`[progress] 结束追踪 ${this.current.title}（${reason}）`);
    this.current = null;
    this.lastSavedAt = 0;
    this.lastPaused = null;
    this.lastSample = null;
  }

  private write(s: { positionSec: number; durationSec: number; paused?: boolean }, reason: string): boolean {
    if (!this.current) return false;
    /** 时长为 0 或进度为 0 时**不写**：那通常意味着还没起播成功，
     *  写进去会把用户已有的进度覆盖成 0。 */
    if (!(s.durationSec > 0) || !(s.positionSec > 0)) return false;
    /* v5.1.2：断点续播起播前 4.5s 内若 mpv 短暂上报 <2.5s，拒绝覆盖用户原进度 */
    if (
      this.current.resumeTargetSec
      && this.current.resumeTargetSec > 5
      && s.positionSec < 2.5
      && (this.now() - this.beganAt) < 4_500
    ) {
      return false;
    }
    this.store.upsertHistory({
      id: this.current.id,
      title: this.current.title,
      sourceType: this.current.sourceType,
      fid: this.current.fid ?? '',
      filePath: this.current.filePath ?? '',
      dirFid: this.current.dirFid ?? '',
      shareKey: this.current.shareKey ?? '',
      currentTime: s.positionSec,
      duration: s.durationSec,
      poster: this.current.poster ?? '',
      ...(typeof this.current.episodeIndex === 'number' ? { episodeIndex: this.current.episodeIndex } : {}),
      ...(this.current.episodeLabel ? { episodeLabel: this.current.episodeLabel } : {}),
      ...(this.current.episodeName ? { episodeName: this.current.episodeName } : {}),
      ...(this.current.episodeFid ? { episodeFid: this.current.episodeFid } : {}),
      ...(this.current.pdirFid ? { pdirFid: this.current.pdirFid } : {}),
      ...(this.current.pwdId ? { pwdId: this.current.pwdId } : {}),
    });
    this.lastSavedAt = this.now();
    this.log(`[progress] 已保存 ${this.current.title} ${s.positionSec.toFixed(1)}s/${s.durationSec.toFixed(1)}s（${reason}）`);
    return true;
  }
}
