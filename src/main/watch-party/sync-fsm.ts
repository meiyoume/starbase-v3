/**
 * **一起看显式有限状态机（SyncSessionFsm）**（v5.0.0 核心重构）。
 *
 * 彻底取代原本散落在 `WatchPartyService` 中的 5 个重叠布尔/对象态
 * （`barrier` / `lateJoining` / `awaitingBarrierMedia` / `pendingSyncMedia` / `pausedForPeerBuffering`）
 * 以及零散防回弹窗。每次状态转移自动清理前态残留，确保不可能状态组合（如同时
 * `lateJoining && barrier && peerBufferingHold`）在结构上永远不会发生。
 */
import { isSameWatchPartyMedia, type WatchPartyMedia } from '../../shared/watch-party';

export type SyncPhase =
  | 'disconnected'
  | 'connected_idle'
  | 'loading_media'
  | 'barrier_waiting'
  | 'late_joining'
  | 'synced'
  | 'peer_buffering_hold';

export interface BarrierSnapshot {
  readonly id: string;
  participants: Set<string>;
  ready: Set<string>;
  timeoutAt: number;
  targetPosSec: number;
  awaitingMedia: boolean;
}

export class SyncSessionFsm {
  private _phase: SyncPhase = 'disconnected';
  /** 单调递增的本地媒体切换代次：任何本地切集/切台或接受远端切片均递增 */
  private _mediaEpoch = 0;

  /** 本地主动切集防回弹保护窗 */
  private _localSwitchFrom: WatchPartyMedia | null = null;
  private _localSwitchGuardUntilMs = 0;

  /** 正在拉起的远端片源 */
  private _pendingRemoteMedia: WatchPartyMedia | null = null;
  private _pendingRemoteEpoch = 0;

  /** 屏障态（仅 phase === 'barrier_waiting' 时非空） */
  private _barrier: BarrierSnapshot | null = null;

  /** 对端缓冲互等保持点（仅 phase === 'peer_buffering_hold' 时有效） */
  private _peerBufferingHoldSec = -1;

  get phase(): SyncPhase { return this._phase; }
  get mediaEpoch(): number { return this._mediaEpoch; }
  get pendingRemoteMedia(): WatchPartyMedia | null { return this._pendingRemoteMedia; }
  get pendingRemoteEpoch(): number { return this._pendingRemoteEpoch; }
  get barrier(): BarrierSnapshot | null { return this._barrier; }
  get awaitingBarrierMedia(): boolean { return this._barrier?.awaitingMedia === true; }
  get lateJoining(): boolean { return this._phase === 'late_joining'; }
  get pausedForPeerBuffering(): boolean { return this._phase === 'peer_buffering_hold'; }
  get peerBufferingHoldSec(): number { return this._peerBufferingHoldSec; }

  /** 是否处于任意阻断常规漂移/自动播的同步等待阶段 */
  isBlockingDrift(): boolean {
    return this._phase === 'barrier_waiting'
      || this._phase === 'late_joining'
      || this._phase === 'peer_buffering_hold'
      || this.awaitingBarrierMedia;
  }

  /** 断开连接或离房：彻底归零所有会话态 */
  transitionToDisconnected(): void {
    this._phase = 'disconnected';
    this._barrier = null;
    this._pendingRemoteMedia = null;
    this._peerBufferingHoldSec = -1;
    this._localSwitchFrom = null;
    this._localSwitchGuardUntilMs = 0;
  }

  /** 已连接但未在观影同步 */
  transitionToConnectedIdle(): void {
    this._phase = 'connected_idle';
    this._barrier = null;
    this._pendingRemoteMedia = null;
    this._peerBufferingHoldSec = -1;
  }

  /**
   * 本地主动发起切集/切台（t=0，在网络转存/解析前调用）：
   * 递增 mediaEpoch，清掉全部旧屏障/后入/缓冲互等状态，开启防回弹保护窗。
   */
  beginLocalMediaSwitch(fromMedia: WatchPartyMedia | null, nowMs = Date.now(), guardMs = 6_500): number {
    this._mediaEpoch += 1;
    this._localSwitchFrom = fromMedia;
    this._localSwitchGuardUntilMs = nowMs + guardMs;
    this._pendingRemoteMedia = null;
    this._barrier = null;
    this._peerBufferingHoldSec = -1;
    if (this._phase !== 'disconnected') {
      this._phase = 'loading_media';
    }
    return this._mediaEpoch;
  }

  /** 仅清除本地切集防回弹保护窗 */
  clearLocalSwitchGuard(): void {
    this._localSwitchFrom = null;
    this._localSwitchGuardUntilMs = 0;
  }

  /** 服务端确认已切入新集后自动解除防回弹保护窗 */
  confirmLocalSwitchAck(incoming: WatchPartyMedia | null, localMedia: WatchPartyMedia | null, nowMs = Date.now()): void {
    if (!incoming || nowMs >= this._localSwitchGuardUntilMs) return;
    if (isSameWatchPartyMedia(localMedia, incoming) && !isSameWatchPartyMedia(this._localSwitchFrom, incoming)) {
      this._localSwitchFrom = null;
      this._localSwitchGuardUntilMs = 0;
      this.finishLocalMediaSwitch();
    }
  }

  /** 延长或激活本地切集防回弹保护窗（保留最早的离开源） */
  extendLocalSwitchGuard(fromMedia: WatchPartyMedia | null, nowMs = Date.now(), guardMs = 4_500): void {
    if (!this._localSwitchFrom || nowMs >= this._localSwitchGuardUntilMs) {
      this._localSwitchFrom = fromMedia;
    }
    this._localSwitchGuardUntilMs = nowMs + guardMs;
  }

  /** 本地新片源已落地并广播完成：若不在屏障等待则进入已同步态 */
  finishLocalMediaSwitch(): void {
    this._pendingRemoteMedia = null;
    if (this._phase === 'loading_media' || this._phase === 'connected_idle') {
      this._phase = 'synced';
    }
  }

  /** 接受远端 media_change，进入拉片加载态（返回新代次供异步取消校验） */
  beginRemoteMediaLoad(target: WatchPartyMedia, opts?: { readonly lateJoin?: boolean }): number {
    this._mediaEpoch += 1;
    this._localSwitchFrom = null;
    this._localSwitchGuardUntilMs = 0;
    this._pendingRemoteMedia = target;
    this._pendingRemoteEpoch = this._mediaEpoch;
    this._peerBufferingHoldSec = -1;
    if (opts?.lateJoin) {
      this._barrier = null;
      this._phase = 'late_joining';
    } else if (this._barrier) {
      this._barrier.awaitingMedia = true;
      this._phase = 'barrier_waiting';
    } else {
      this._phase = 'loading_media';
    }
    return this._mediaEpoch;
  }

  /** 清除待拉起远端片源（成功对齐或失败中止） */
  clearPendingRemoteMedia(expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && expectedEpoch !== this._pendingRemoteEpoch) return;
    this._pendingRemoteMedia = null;
    if (this._barrier) {
      this._barrier.awaitingMedia = false;
    }
    if (this._phase === 'loading_media') {
      this._phase = 'synced';
    }
  }

  /** 激活/更新点播 Ready Barrier（自动清空 lateJoining 与 peerBufferingHold） */
  enterBarrier(params: {
    readonly id: string;
    readonly participants: readonly string[];
    readonly ready: readonly string[];
    readonly timeoutAt: number;
    readonly targetPosSec: number;
    readonly awaitingMedia: boolean;
  }): { readonly isNew: boolean; readonly posMoved: boolean } {
    this._peerBufferingHoldSec = -1;
    if (this._barrier && this._barrier.id === params.id) {
      if (params.participants.length > 0) {
        this._barrier.participants = new Set(params.participants);
      }
      this._barrier.ready = new Set(params.ready.filter((x) => this._barrier!.participants.has(x)));
      this._barrier.timeoutAt = params.timeoutAt;
      if (params.awaitingMedia) this._barrier.awaitingMedia = true;
      const posMoved = params.targetPosSec >= 0
        && this._barrier.targetPosSec >= 0
        && Math.abs(params.targetPosSec - this._barrier.targetPosSec) > 0.5;
      if (posMoved) this._barrier.targetPosSec = params.targetPosSec;
      this._phase = 'barrier_waiting';
      return { isNew: false, posMoved };
    }
    const members = new Set(params.participants);
    this._barrier = {
      id: params.id,
      participants: members,
      ready: new Set(params.ready.filter((x) => members.has(x))),
      timeoutAt: params.timeoutAt,
      targetPosSec: params.targetPosSec,
      awaitingMedia: params.awaitingMedia,
    };
    this._phase = 'barrier_waiting';
    return { isNew: true, posMoved: false };
  }

  markBarrierMediaReady(): void {
    if (this._barrier) this._barrier.awaitingMedia = false;
  }

  /** 退出屏障（放行/取消/超时） */
  exitBarrier(): void {
    this._barrier = null;
    if (this._phase === 'barrier_waiting') {
      this._phase = 'synced';
    }
  }

  /** 进入后入静默预缓冲态（自动清空旧屏障与缓冲互等） */
  enterLateJoin(): void {
    this._barrier = null;
    this._peerBufferingHoldSec = -1;
    this._phase = 'late_joining';
  }

  /** 退出后入预缓冲态 */
  exitLateJoin(): void {
    if (this._phase === 'late_joining') {
      this._phase = 'synced';
    }
  }

  /** 进入对端缓冲互等暂停态（仅常规 synced 态允许进入） */
  enterPeerBufferingHold(holdSec: number): boolean {
    if (this._phase !== 'synced') return false;
    this._peerBufferingHoldSec = holdSec;
    this._phase = 'peer_buffering_hold';
    return true;
  }

  /** 退出对端缓冲互等态 */
  exitPeerBufferingHold(): number {
    const hold = this._peerBufferingHoldSec;
    this._peerBufferingHoldSec = -1;
    if (this._phase === 'peer_buffering_hold') {
      this._phase = 'synced';
    }
    return hold;
  }

  /**
   * 唯一防回弹判断：本地刚主动切集/切台期间，屏蔽携带旧集的在途状态/快照/回声包，
   * 彻底杜绝「点下一集却播回上一集」或「刚切台被旧台包拽回」。
   */
  isStaleMediaDuringLocalSwitch(
    incoming: WatchPartyMedia | null,
    localMedia: WatchPartyMedia | null,
    op?: string,
    nowMs = Date.now(),
  ): boolean {
    if (!incoming || nowMs >= this._localSwitchGuardUntilMs) return false;
    if (op === 'media_change') {
      return !!this._localSwitchFrom
        && isSameWatchPartyMedia(this._localSwitchFrom, incoming)
        && !isSameWatchPartyMedia(localMedia, incoming);
    }
    if (this._localSwitchFrom && isSameWatchPartyMedia(this._localSwitchFrom, incoming)) {
      return true;
    }
    return !!localMedia && !isSameWatchPartyMedia(localMedia, incoming);
  }
}
