/**
 * **云端 `/星幕缓存/` 清理器**（白名单账本 + 60 秒防抖）。
 *
 * 设计原则（按"绝不误删用户东西"排序）：
 *
 *  ① **只删账本里记过的 fid**。账本 = 本软件自己转存成功、并明确记下来的文件。
 *     **绝不扫目录、绝不按名字匹配、绝不动用户网盘原有文件**。
 *     即使 `/星幕缓存/` 里出现了用户自己放进去的文件，也不会被删。
 *
 *  ② **60 秒防抖合并**：切集/退播时把上一集的 fid 入队，等
 *     `QUARK_CLOUD_CLEAN_DEBOUNCE_MS(60s)` 后一次性批量删除。
 *     这段时间内用户如果切回同一集/重贴同一条链接，**取消待删并复用云端现成文件**，
 *     避免"删了又转存"这种又慢又招风控的抖动。
 *
 *  ③ **写操作间隔 ≥ 2s**（由 QuarkApi.deleteFiles 内部的 writeGap 保证）。
 *
 *  ④ **退出兜底**：正常退出时若有待删项，立刻发一次合并清理（最多等 3 秒不卡退出）；
 *     没删完的留在账本里，下次启动联网时静默清理。
 *
 * 账本文件（JSON，明文即可 —— 里面只有 fid 和文件名，**不含任何凭据**）：
 *   { "version": 1, "entries": [ { "fid": "...", "name": "...", "dirFid": "...", "savedAt": 123, "state": "pending"|"deleting" } ] }
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { QUARK_CLOUD_CLEAN_DEBOUNCE_MS, QUARK_EXIT_CLEAN_BUDGET_MS } from '../../shared/constants';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';

export interface CloudEntry {
  /** 转存后的 fid（**唯一删除依据**） */
  readonly fid: string;
  /** 文件名（只用于日志/界面展示） */
  readonly name: string;
  /** 它所在的目录 fid（`/星幕缓存/` 的 fid） */
  readonly dirFid: string;
  /** 转存成功时间 */
  readonly savedAt: number;
  /** pending = 待清理；deleting = 已发出删除请求但未确认成功 */
  state: 'pending' | 'deleting';
  /** 这条是谁转存的（分享 id + 集数），用于"60 秒内复用"的判断 */
  readonly originKey: string;
}

interface Ledger {
  version: 1;
  entries: CloudEntry[];
}

/** 删除执行器（生产实现 = QuarkApi.deleteFiles） */
export type CloudDeleter = (fids: readonly string[]) => Promise<Result<number>>;

export interface CloudCleanerOptions {
  /** 账本文件路径 */
  readonly ledgerPath: string;
  readonly deleter: CloudDeleter;
  /** 防抖窗口（测试可调小） */
  readonly debounceMs?: number;
  /** 退出兜底预算（ms） */
  readonly exitBudgetMs?: number;
  readonly log?: (msg: string) => void;
  /** 注入时钟（测试） */
  readonly now?: () => number;
}

/**
 * 清理器。
 *
 * 注意它不是"定时器一直在跑"的模型 —— 每次 `schedule()` 都会重置计时器，
 * 这样"连续切 5 集"只会触发**一次**批量删除（而不是 5 次）。
 */
export class CloudCleaner {
  private readonly opts: CloudCleanerOptions;
  private readonly log: (m: string) => void;
  private readonly debounceMs: number;
  private readonly exitBudgetMs: number;
  private readonly now: () => number;
  private ledger: Ledger = { version: 1, entries: [] };
  private timer: NodeJS.Timeout | null = null;
  /** 清理进行中的标志（防重入） */
  private running = false;
  /** 瞬态失败退避重试计数（成功后归零） */
  private retryCount = 0;

  constructor(opts: CloudCleanerOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
    this.debounceMs = opts.debounceMs ?? QUARK_CLOUD_CLEAN_DEBOUNCE_MS;
    this.exitBudgetMs = opts.exitBudgetMs ?? QUARK_EXIT_CLEAN_BUDGET_MS;
    this.now = opts.now ?? (() => Date.now());
    this.load();
  }

  /* ============================================================
     账本
     ============================================================ */

  private load(): void {
    const p = this.opts.ledgerPath;
    if (!existsSync(p)) { this.ledger = { version: 1, entries: [] }; return; }
    try {
      const j = JSON.parse(readFileSync(p, 'utf8')) as Ledger;
      if (j && j.version === 1 && Array.isArray(j.entries)) {
        this.ledger = {
          version: 1,
          entries: j.entries.filter((e): e is CloudEntry => !!e && typeof e.fid === 'string' && !!e.fid),
        };
      } else {
        this.ledger = { version: 1, entries: [] };
      }
    } catch {
      this.log('[cloud] 账本损坏，从空账本开始（不会删除任何东西）');
      this.ledger = { version: 1, entries: [] };
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.opts.ledgerPath), { recursive: true });
      writeFileSync(this.opts.ledgerPath, JSON.stringify(this.ledger, null, 2), 'utf8');
    } catch (e) {
      this.log('[cloud] 写账本失败: ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** 只读快照（诊断/界面） */
  pending(): readonly CloudEntry[] {
    return this.ledger.entries.filter((e) => e.state === 'pending' || e.state === 'deleting');
  }

  /** 账本里所有 fid（白名单的唯一来源） */
  knownFids(): readonly string[] {
    return this.ledger.entries.map((e) => e.fid);
  }

  /**
   * **记录一个刚转存成功的文件**（唯一往账本里加东西的入口）。
   * `originKey` 用于 60 秒内复用判断（通常是 `shareId:fid`）。
   */
  recordSaved(input: {
    readonly fid: string;
    readonly name: string;
    readonly dirFid: string;
    readonly originKey: string;
  }): void {
    if (!input.fid) return;
    // 同一个 fid 不重复记
    if (this.ledger.entries.some((e) => e.fid === input.fid)) {
      // 但要把状态改回 pending（如果之前被标成 deleting 但其实没删掉）
      for (const e of this.ledger.entries) {
        if (e.fid === input.fid && e.state === 'deleting') e.state = 'pending';
      }
      return;
    }
    this.ledger.entries.push({
      fid: input.fid,
      name: input.name,
      dirFid: input.dirFid,
      savedAt: this.now(),
      state: 'pending',
      originKey: input.originKey,
    });
    this.save();
    this.log(`[cloud] 记账：${input.name} (${input.fid.slice(0, 8)}…)`);
  }

  /**
   * **60 秒内复用**：如果这个 originKey 对应的文件还在账本里且仍是 pending，
   * 取消它的待删状态并返回 fid（调用方直接复用，不重新转存）。
   */
  tryReuse(originKey: string): { fid: string; name: string } | null {
    const hit = this.ledger.entries.find((e) => e.originKey === originKey && e.state === 'pending');
    if (!hit) return null;
    // 从"待删"队列里移除（不是从账本删 —— 它还该在退出时清掉）
    this.removeFromQueue(hit.fid);
    this.log(`[cloud] 60 秒内复用：${hit.name}`);
    return { fid: hit.fid, name: hit.name };
  }

  /**
   * **作废一个已确认不存在的 fid**（v3.7.0 真机根因）。
   *
   * 真机账单：HUANY 分享转存后拿到 `f6219324…`，随后
   * `file/download` 与 `file/v2/play` 双双回
   * `status=404 code=21001 message=file not found`。
   * 那个 fid **在云盘里根本不存在**（转存响应给了 id，但文件没落地），
   * 而 60 秒复用缓存一直把它当"现成文件"反复复用 ——
   * 用户连点两次，两次都撞同一条死 fid，最后被糊成「网络有点问题」。
   *
   * 作废后：这条从账本里彻底移除（留着也删不掉，只会污染复用判断），
   * 下次起播会重新走一遍转存。
   */
  forgetBroken(fid: string): boolean {
    const i = this.ledger.entries.findIndex((e) => e.fid === fid);
    if (i < 0) { this.queueRemove(fid); return false; }
    const [gone] = this.ledger.entries.splice(i, 1);
    this.queueRemove(fid);
    this.save();
    this.log(`[cloud] 已作废失效 fid（云盘里找不到）：${(gone?.name ?? '').slice(0, 40)} `
      + `(${String(fid).slice(0, 8)}…)`);
    return true;
  }

  /* ============================================================
     入队 / 防抖删除
     ============================================================ */

  /**
   * 把一些 fid 放进待清理队列（切集/退播时调用）。
   *
   * **只会处理账本里存在的 fid** —— 不在账本里的一律忽略（白名单语义）。
   */
  schedule(fids: readonly string[]): void {
    const allowed = new Set(this.knownFids());
    let n = 0;
    for (const f of fids) {
      if (!allowed.has(f)) {
        this.log(`[cloud] 拒绝删除非账本 fid（安全白名单）：${String(f).slice(0, 8)}…`);
        continue;
      }
      // 已在队列里就不用重复加
      if (!this.queueHas(f)) { this.queuePush(f); n++; }
    }
    if (!n && !this.pending().length) return;
    this.armTimer();
  }

  /**
   * 待清理队列直接用账本 entry 的 state 表示：
   *   `pending` + 在 `queued` 集合里 = 排队等删。
   *
   * 为了简单可靠，这里用一个显式的 Set（不落盘 —— 队列是运行期状态，
   * 重启后"账本里所有非 deleting 的 pending 项"都应视作待清理）。
   */
  private readonly queued = new Set<string>();
  private queuePush(fid: string): void { this.queued.add(fid); }
  private queueHas(fid: string): boolean { return this.queued.has(fid); }
  private queueRemove(fid: string): void { this.queued.delete(fid); }

  /** 把某条从待删队列移除（60 秒内复用/重新播放时用） */
  removeFromQueue(fid: string): void {
    this.queueRemove(fid);
    if (!this.queued.size && this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  private armTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushNow('debounce');
    }, this.debounceMs);
    this.timer.unref?.();
  }

  /**
   * 立刻执行一次合并清理。
   *
   * **重入语义**（这里踩过一个真 bug）：
   * 上一版在 `running` 时直接 `return {deleted:0,failed:0}` ——
   * 但 `manual`/`startup` 那种"把所有 pending 塞进队列"的代码排在它后面，
   * 于是用户在「防抖清理正在跑」的 2 秒窗口里点"立即清理云端"，
   * 会看到"成功删除了 0 项"，而实际什么都没删（旧项目同款假成功）。
   *
   * 现在改成：**在跑就把这批挂到"跑完再来一轮"的标志上**，等当前轮结束后
   * 自动再刷一次，并把这轮真实结果返回给调用方。
   *
   * @param why 触发原因（日志用）：`debounce` / `exit` / `startup` / `manual`
   */
  async flushNow(why: 'debounce' | 'exit' | 'startup' | 'manual' = 'manual'): Promise<{ deleted: number; failed: number }> {
    // 启动/手动：把所有 pending 项都算进队列（重启后队列是空的）
    if (why === 'startup' || why === 'manual') {
      for (const e of this.ledger.entries) {
        if (e.state === 'pending' || e.state === 'deleting') this.queuePush(e.fid);
      }
    }

    if (this.running) {
      /**
       * 已经有一轮在跑：**等它结束**（有上限），然后自己再跑一轮。
       *
       * 为什么必须有上限：`flushForExit` 在 `before-quit` 里调，而那时
       * 上一轮可能正卡在一个慢请求上；无条件 `while(running)` 让退出流程
       * 永远等不到头（实测真机验收里 cleanCloud 直接挂到 CDP 超时）。
       * 这里给一个明确预算：超了就返回"没删完"，调用方自己决定怎么提示。
       */
      this.log('[cloud] 已有一轮清理在跑，排队等它结束');
      const waitDeadline = this.now() + 10_000;
      while (this.running && this.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      /**
       * ⚠ **等完必须重新收集队列**：上一轮成功时会把已删的 fid 从 `queued`
       * 里摘掉、并把它从账本删掉；这一轮如果沿用进来的旧队列，
       * 这些 fid 已经不在账本里，`batch` 可能直接是空（实测过：
       * 第二次手动清理返回 deleted=0，看起来像"没东西可删"）。
       */
      for (const e of this.ledger.entries) {
        if (e.state === 'pending' || e.state === 'deleting') this.queuePush(e.fid);
      }
      if (!this.queued.size) return { deleted: 0, failed: 0 };
      if (this.running) {
        // 等超时了还没结束：这一轮的活儿留给下一轮（绝不假装成功）
        this.log('[cloud] 等上一轮超时，这一批留待下次');
        return { deleted: 0, failed: this.queued.size };
      }
    }

    const batch = [...this.queued];
    if (!batch.length) return { deleted: 0, failed: 0 };

    this.running = true;
    let deleted = 0, failed = 0;
    try {
      this.log(`[cloud] 开始清理 ${batch.length} 项（${why}）`);
      // 先标 deleting（万一中途崩溃，下次启动会重试这些）
      for (const f of batch) this.setDeleting(f, true);
      this.save();

      /**
       * 删除调用加**硬超时**：`deleter` 内部要过 2s 写间隔 + 1.5s 同域间隔，
       * 正常 4 秒内回来；一旦卡住（网络挂起/客户端排队），不能让 `running`
       * 永远为 true —— 那会把后面所有 `flushNow`（含退出清理、手动清理）
       * 全堵死，用户看到的是"永远转圈"（真机实测踩过）。
       */
      const r = await Promise.race([
        this.opts.deleter(batch),
        new Promise<Result<number>>((resolve) => {
          const t = setTimeout(() => {
            resolve({
              ok: false,
              error: { code: 'TIMEOUT', message: '删除请求超时（夸克没在 45 秒内回应）' } as import('../../shared/types').AppError,
            });
          }, 45_000);
          t.unref?.();
        }),
      ]);      if (r.ok) {
        this.retryCount = 0;
        deleted = r.data;
        // 从账本删掉（只删这批，且必须 fid 精确匹配）
        const set = new Set(batch);
        this.ledger.entries = this.ledger.entries.filter((e) => !set.has(e.fid));
        for (const f of batch) this.queueRemove(f);
        this.save();
        this.log(`[cloud] 清理完成：删除 ${deleted} 项`);
      } else {
        failed = batch.length;
        const detail = r.error.detail ? ` | ${r.error.detail}` : '';
        // 若云盘已报 file not found（文件早已不存在），直接摘除账本避免永久重试
        const notFound = /not.?found|21001|不存在/i.test(`${r.error.message} ${r.error.detail ?? ''}`);
        if (notFound) {
          const set = new Set(batch);
          this.ledger.entries = this.ledger.entries.filter((e) => !set.has(e.fid));
          for (const f of batch) this.queueRemove(f);
          this.save();
          this.log(`[cloud] 远端已不存在（${r.error.message}），已从账本摘除 ${batch.length} 项`);
          deleted = batch.length;
          failed = 0;
        } else {
          // 删除失败：状态退回 pending，保留在账本里并排一次退避重试
          for (const f of batch) this.setDeleting(f, false);
          this.save();
          this.log(`[cloud] 清理失败（${r.error.message}${detail}），${failed} 项留待重试`);
          if (why !== 'exit' && this.retryCount < 3) {
            this.retryCount += 1;
            const backoffMs = Math.min(180_000, this.debounceMs * this.retryCount);
            if (!this.timer) {
              this.timer = setTimeout(() => {
                this.timer = null;
                void this.flushNow('debounce');
              }, backoffMs);
              this.timer.unref?.();
            }
          }
        }
      }
    } catch (e) {
      failed = batch.length;
      for (const f of batch) this.setDeleting(f, false);
      this.save();
      this.log('[cloud] 清理异常: ' + (e instanceof Error ? e.message : String(e)));
    } finally {
      this.running = false;
    }
    return { deleted, failed };
  }

  private setDeleting(fid: string, on: boolean): void {
    for (const e of this.ledger.entries) {
      if (e.fid === fid) e.state = on ? 'deleting' : 'pending';
    }
  }

  /**
   * **退出兜底**：限时（默认 3 秒）发一次合并清理，不卡退出。
   * 没删完的留在账本里，下次启动 `flushNow('startup')` 静默清理。
   */
  async flushForExit(): Promise<{ deleted: number; failed: number; timedOut: boolean }> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const e of this.ledger.entries) {
      if (e.state === 'pending' || e.state === 'deleting') this.queuePush(e.fid);
    }
    if (!this.queued.size) return { deleted: 0, failed: 0, timedOut: false };

    const p = this.flushNow('exit');
    const timeout = new Promise<'timeout'>((r) => {
      const t = setTimeout(() => r('timeout'), this.exitBudgetMs);
      t.unref?.();
    });
    const winner = await Promise.race([p, timeout]);
    if (winner === 'timeout') {
      this.log(`[cloud] 退出清理超时（${this.exitBudgetMs}ms），剩余项留待下次启动`);
      return { deleted: 0, failed: this.queued.size, timedOut: true };
    }
    return { ...winner, timedOut: false };
  }

  /** 停掉计时器（dispose 时用，不代表清理完成） */
  dispose(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  /* ============================================================
     安全审计（给验收/界面用）
     ============================================================ */

  /**
   * 检查一批 fid 是否**全部**在账本里。
   * 验收脚本用它证明"清理只碰自建 fid，绝不碰非账本 fid"。
   */
  isWhitelisted(fids: readonly string[]): boolean {
    const allowed = new Set(this.knownFids());
    return fids.every((f) => allowed.has(f));
  }
}

/* ============================================================
   账本工具（单测/验收用）
   ============================================================ */

export function emptyLedger(): Ledger {
  return { version: 1, entries: [] };
}

export function clearLedgerFile(p: string): void {
  try { rmSync(p, { force: true }); } catch { /* */ }
}

/** 用给定 fid 造一个"看似来自本软件"的账本文件（验收里模拟历史残留） */
export function writeLedger(p: string, entries: readonly Omit<CloudEntry, 'savedAt' | 'state'>[]): void {
  const led: Ledger = {
    version: 1,
    entries: entries.map((e) => ({ ...e, savedAt: Date.now(), state: 'pending' })),
  };
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(led, null, 2), 'utf8');
}

/** 校验：账本里不能出现空 fid / 重复 fid（写坏账本会让清理变成"乱删"） */
export function validateLedger(led: Ledger): { ok: boolean; reason?: string } {
  if (!led || led.version !== 1 || !Array.isArray(led.entries)) {
    return { ok: false, reason: '账本结构不对' };
  }
  const seen = new Set<string>();
  for (const e of led.entries) {
    if (!e || typeof e.fid !== 'string' || !e.fid) return { ok: false, reason: '存在空 fid' };
    if (seen.has(e.fid)) return { ok: false, reason: '存在重复 fid: ' + e.fid };
    seen.add(e.fid);
  }
  return { ok: true };
}
