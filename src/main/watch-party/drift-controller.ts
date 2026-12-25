/**
 * **确定性追帧控制器（DriftController）**（v5.0.0 核心重构）。
 *
 * 将原本散落在 `PlaybackController` 550 行代码中的同步阶梯、起播保护窗、
 * 快速收敛窗、硬跳冷却与动态 seek 提前量全部抽为纯粹的、无 I/O、无定时器的
 * 状态机，使双端追帧策略 100% 确定性且可直接单测。
 */

export type DriftDecision =
  | { readonly kind: 'none' }
  | { readonly kind: 'set_paused'; readonly paused: boolean }
  | { readonly kind: 'restore_speed'; readonly speed: number }
  | { readonly kind: 'nudge_speed'; readonly speed: number; readonly factor: number }
  | { readonly kind: 'hard_seek'; readonly targetSec: number; readonly resetSpeed: boolean; readonly speed: number };

export interface DriftHeartbeatInput {
  readonly nowMs: number;
  readonly localPosSec: number;
  readonly localPaused: boolean;
  readonly localSpeed: number;
  readonly targetPosSec: number;
  readonly roomPaused: boolean;
  readonly roomSpeed: number;
  readonly isRateNudging: boolean;
}

export interface StartupGuardInput {
  readonly nowMs: number;
  readonly posSec: number;
  readonly paused: boolean;
  readonly fileLoaded: boolean;
  readonly seeking: boolean;
  readonly pausedForCache: boolean;
}

export class DriftController {
  /** 死区：小于 120ms 一律不动（避免画面微抖） */
  static readonly DEADZONE_MS = 120;
  /** 温和追平区间下界（120–350ms → ±5%） */
  static readonly GENTLE_DRIFT_MS = 350;
  /** 硬跳阈值（≥1500ms 直接精准 seek） */
  static readonly HARD_SEEK_DRIFT_MS = 1_500;
  /** 快速收敛窗内的硬跳阈值（开播/拖动后 4.5s 内 ≥1100ms 一步跳齐） */
  static readonly FAST_SYNC_SEEK_MS = 1_100;
  /** 硬跳后的冷却窗口（2.5s 内不重复硬跳也不调速率） */
  static readonly HARD_SEEK_COOLDOWN_MS = 2_500;
  /** 起播稳定保护窗（2.5s 内屏蔽 mpv 初期吐出的 0.0s / 瞬态 pause） */
  static readonly STARTUP_GUARD_MS = 2_500;
  /** 开播/拖动后快速收敛窗 */
  static readonly FAST_SYNC_WINDOW_MS = 4_500;
  /** 同位置本地 seek 屏蔽屏障重 seek 窗口 */
  static readonly LOCAL_SEEK_MATCH_MS = 3_000;

  private hardSeekCooldownUntilMs = 0;
  private startupGuardUntilMs = 0;
  private fastSyncUntilMs = 0;
  private heartbeatGapMs = 1_000;
  private lastHeartbeatAtMs = 0;
  private localSeekTargetSec = -1;
  private localSeekAtMs = 0;

  reset(nowMs = Date.now()): void {
    this.hardSeekCooldownUntilMs = 0;
    this.startupGuardUntilMs = nowMs + DriftController.STARTUP_GUARD_MS;
    this.fastSyncUntilMs = 0;
    this.heartbeatGapMs = 1_000;
    this.lastHeartbeatAtMs = 0;
    this.localSeekTargetSec = -1;
    this.localSeekAtMs = 0;
  }

  noteFastSync(nowMs = Date.now()): void {
    this.fastSyncUntilMs = nowMs + DriftController.FAST_SYNC_WINDOW_MS;
  }

  noteHardSeek(nowMs = Date.now()): void {
    this.hardSeekCooldownUntilMs = nowMs + DriftController.HARD_SEEK_COOLDOWN_MS;
  }

  noteLocalSeek(targetSec: number, nowMs = Date.now()): void {
    this.localSeekTargetSec = Math.max(0, targetSec);
    this.localSeekAtMs = nowMs;
  }

  /** 判断刚收到的屏障目标是否与本机 3 秒内刚手动 seek 过的位置一致（防止二次重 seek 打断缓冲） */
  isRecentSameLocalSeek(targetSec: number, nowMs = Date.now()): boolean {
    return this.localSeekTargetSec >= 0
      && nowMs - this.localSeekAtMs < DriftController.LOCAL_SEEK_MATCH_MS
      && Math.abs(this.localSeekTargetSec - targetSec) <= 1.2;
  }

  recordHeartbeatSample(nowMs = Date.now()): void {
    if (this.lastHeartbeatAtMs > 0) {
      this.heartbeatGapMs = Math.max(200, Math.min(5_000, nowMs - this.lastHeartbeatAtMs));
    }
    this.lastHeartbeatAtMs = nowMs;
  }

  /**
   * 动态硬跳补偿量（秒）：
   * `targetPositionSec` 已按本地时钟外推到此刻，此处只补一次 mpv 解码/seek 落位耗时（0.10–0.18s × speed）。
   */
  computeSeekLeadSec(baseSpeed: number): number {
    const t = Math.max(0, Math.min(1, (this.heartbeatGapMs - 900) / 900));
    return (0.10 + 0.08 * t) * baseSpeed;
  }

  /** 新片刚加载/未出首帧或起播保护窗内的 00:00 瞬态 pause 屏蔽 */
  isStartupPauseGlitch(input: StartupGuardInput): boolean {
    return !input.fileLoaded
      || input.seeking
      || (input.nowMs < this.startupGuardUntilMs && input.posSec < 1.5 && input.paused);
  }

  /** 起播瞬间 mpv 吐出 time-pos=0.0 的瞬态 seek 屏蔽 */
  isStartupSeekGlitch(input: StartupGuardInput): boolean {
    return !input.fileLoaded
      || input.seeking
      || input.pausedForCache
      || (input.nowMs < this.startupGuardUntilMs && input.posSec < 1.5);
  }

  /** 四级确定性纠偏阶梯：返回唯一动作，绝不直接触碰 mpv 或定时器 */
  evaluateHeartbeat(input: DriftHeartbeatInput): DriftDecision {
    const baseSpeed = Math.max(0.25, Math.min(4, Number(input.roomSpeed) || 1));
    if (input.roomPaused) {
      if (!input.localPaused) return { kind: 'set_paused', paused: true };
      if (input.isRateNudging) return { kind: 'restore_speed', speed: baseSpeed };
      return { kind: 'none' };
    }
    if (input.localPaused) {
      return { kind: 'set_paused', paused: false };
    }

    const signedErr = input.targetPosSec - input.localPosSec;
    const driftMs = Math.abs(signedErr) * 1000;
    const speedMismatch = Math.abs((input.localSpeed || 1) - baseSpeed) > 0.01;

    /* v5.0.3：冷却窗必须先于常规硬跳生效（仅允许 >15s 极端漂移破冷却），彻底终结 4K 慢 seek 连环硬跳死循环 */
    if (input.nowMs < this.hardSeekCooldownUntilMs && driftMs < 15_000) {
      if (driftMs < DriftController.DEADZONE_MS && input.isRateNudging) {
        return { kind: 'restore_speed', speed: baseSpeed };
      }
      return { kind: 'none' };
    }

    if (driftMs >= DriftController.HARD_SEEK_DRIFT_MS) {
      this.noteHardSeek(input.nowMs);
      return {
        kind: 'hard_seek',
        targetSec: Math.max(0, input.targetPosSec + this.computeSeekLeadSec(baseSpeed)),
        resetSpeed: speedMismatch,
        speed: baseSpeed,
      };
    }

    if (input.nowMs < this.fastSyncUntilMs && driftMs >= DriftController.FAST_SYNC_SEEK_MS) {
      this.noteHardSeek(input.nowMs);
      return {
        kind: 'hard_seek',
        targetSec: Math.max(0, input.targetPosSec + this.computeSeekLeadSec(baseSpeed)),
        resetSpeed: speedMismatch,
        speed: baseSpeed,
      };
    }

    if (driftMs >= DriftController.GENTLE_DRIFT_MS) {
      const t = Math.min(
        1,
        (driftMs - DriftController.GENTLE_DRIFT_MS)
          / (DriftController.HARD_SEEK_DRIFT_MS - DriftController.GENTLE_DRIFT_MS),
      );
      const mag = 0.12 + 0.08 * t;
      const factor = signedErr > 0 ? 1 + mag : 1 - mag;
      return {
        kind: 'nudge_speed',
        factor,
        speed: Number(Math.max(0.5, Math.min(2.5, baseSpeed * factor)).toFixed(3)),
      };
    }

    if (driftMs >= DriftController.DEADZONE_MS) {
      const factor = signedErr > 0 ? 1.05 : 0.95;
      return {
        kind: 'nudge_speed',
        factor,
        speed: Number(Math.max(0.5, Math.min(2.5, baseSpeed * factor)).toFixed(3)),
      };
    }

    if (input.isRateNudging || speedMismatch) {
      return { kind: 'restore_speed', speed: baseSpeed };
    }
    return { kind: 'none' };
  }
}
