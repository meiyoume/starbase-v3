/**
 * L1 单测：**云端清理账本**（安全性是第一优先级）。
 *
 * 要证明的核心命题：
 *  · 只删账本里记过的 fid，**绝不碰非账本 fid**（哪怕名字看起来像我们建的）；
 *  · 60 秒防抖只触发**一次**批量删除（连切 5 集不炸 5 次写接口）；
 *  · 60 秒内重播同一集能**取消待删并复用**，不重复转存；
 *  · 退出兜底限时不卡退出，未删完的留在账本里；
 *  · 账本损坏 → 从空账本开始（宁可什么都不删）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudCleaner, validateLedger, writeLedger, clearLedgerFile } from '../src/main/quark/cloud-cleaner';
import { removeDirForce } from '../src/main/quark/cache-manager';
import type { Result } from '../src/shared/types';
import { ok } from '../src/shared/types';

let root = '';
let ledgerPath = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sbx-ledger-'));
  ledgerPath = join(root, 'quark-temp-manifest.json');
});

afterEach(async () => {
  await removeDirForce(root);
});

/** 记录删除调用的假 deleter */
function makeDeleter(): { calls: string[][]; fn: (fids: readonly string[]) => Promise<Result<number>> } {
  const calls: string[][] = [];
  return {
    calls,
    fn: async (fids) => { calls.push([...fids]); return ok(fids.length); },
  };
}

describe('安全白名单：只删账本里记过的 fid', () => {
  it('非账本 fid 一律拒绝删除（哪怕传进来）', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 10 });
    // 账本里只有一个
    c.recordSaved({ fid: 'known-1', name: 'a.mp4', dirFid: 'cache', originKey: 'x' });
    // 试图删一个不认识的
    c.schedule(['known-1', 'user-own-file-2', 'random-3']);
    await c.flushNow('manual');

    expect(d.calls.length).toBe(1);
    expect(d.calls[0]).toEqual(['known-1']);   // 只有账本里那个
    expect(d.calls[0]).not.toContain('user-own-file-2');
    expect(d.calls[0]).not.toContain('random-3');
  });

  it('**全是他人的 fid → 一次删除都不发**', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 10 });
    c.schedule(['someone-elses-file', 'another-one']);
    await c.flushNow('manual');
    expect(d.calls.length).toBe(0);
  });

  it('isWhitelisted 能正确判定一批 fid', () => {
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    c.recordSaved({ fid: 'k1', name: 'a', dirFid: 'd', originKey: 'o1' });
    c.recordSaved({ fid: 'k2', name: 'b', dirFid: 'd', originKey: 'o2' });
    expect(c.isWhitelisted(['k1', 'k2'])).toBe(true);
    expect(c.isWhitelisted(['k1', 'nope'])).toBe(false);
  });

  it('账本里没有 → 默认 pending() 为空，不会误删', () => {
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    expect(c.pending().length).toBe(0);
    expect(c.knownFids().length).toBe(0);
  });

  it('同一 fid 重复 recordSaved 不重复记账', () => {
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    c.recordSaved({ fid: 'dup', name: 'a', dirFid: 'd', originKey: 'o' });
    c.recordSaved({ fid: 'dup', name: 'a', dirFid: 'd', originKey: 'o' });
    expect(c.knownFids().length).toBe(1);
  });
});

describe('60 秒防抖：连切多集只删一次', () => {
  it('schedule 5 次 → 只触发 1 次批量删除（且合并成一个请求）', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 50 });
    for (let i = 1; i <= 5; i++) {
      c.recordSaved({ fid: `f${i}`, name: `e${i}.mp4`, dirFid: 'd', originKey: `o${i}` });
      c.schedule([`f${i}`]);
    }
    // 等防抖窗口过
    await new Promise((r) => setTimeout(r, 150));

    expect(d.calls.length, '只该有一次合并请求').toBe(1);
    expect(d.calls[0]!.length).toBe(5);          // 5 个合并进同一批
    expect(c.pending().length).toBe(0);          // 账本已清
  });

  it('防抖期间不断 schedule 会不断延后（不是每次立刻删）', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 120 });
    c.recordSaved({ fid: 'a', name: 'a', dirFid: 'd', originKey: 'oa' });
    c.schedule(['a']);
    await new Promise((r) => setTimeout(r, 70));
    expect(d.calls.length).toBe(0);              // 还没到窗口
    c.recordSaved({ fid: 'b', name: 'b', dirFid: 'd', originKey: 'ob' });
    c.schedule(['b']);                           // 重置计时器
    await new Promise((r) => setTimeout(r, 70));
    expect(d.calls.length).toBe(0);              // 仍没到（被重置了）
    await new Promise((r) => setTimeout(r, 120));
    expect(d.calls.length).toBe(1);
    expect(d.calls[0]!.sort()).toEqual(['a', 'b']);
  });
});

describe('60 秒内复用：取消待删 + 不重复转存', () => {
  it('tryReuse 命中 → 从队列移除 → 防抖到点也不删它', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 60 });
    c.recordSaved({ fid: 'ep1', name: 'e1.mp4', dirFid: 'd', originKey: 'shareX:fid1' });
    c.schedule(['ep1']);                          // 以为要切走了

    // 用户 60 秒内又切回来了
    const reused = c.tryReuse('shareX:fid1');
    expect(reused).not.toBeNull();
    expect(reused!.fid).toBe('ep1');

    await new Promise((r) => setTimeout(r, 150));
    // 队列已空 → 不该有任何删除
    expect(d.calls.length).toBe(0);
    // 但账本里仍保留（退出时还要清）
    expect(c.knownFids()).toContain('ep1');
  });

  it('originKey 不匹配就不复用（不同分享的同一个名字不能混）', () => {
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    c.recordSaved({ fid: 'f1', name: 'e1.mp4', dirFid: 'd', originKey: 'shareA:f1' });
    expect(c.tryReuse('shareB:f1')).toBeNull();
  });

  it('没有记录时 tryReuse 返回 null', () => {
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    expect(c.tryReuse('whatever')).toBeNull();
  });
});

describe('退出兜底与失败恢复', () => {
  it('flushForExit 在预算内完成删除', async () => {
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn, debounceMs: 99999, exitBudgetMs: 500 });
    c.recordSaved({ fid: 'x1', name: 'x', dirFid: 'd', originKey: 'o' });
    c.schedule(['x1']);                           // 防抖很长，靠退出兜底
    const r = await c.flushForExit();
    expect(r.timedOut).toBe(false);
    expect(r.deleted).toBe(1);
    expect(c.pending().length).toBe(0);
  });

  it('删除失败 → fid 留在账本里等下次（不静默丢）', async () => {
    const failDeleter = async (): Promise<Result<number>> => ({
      ok: false, error: { code: 'RATE_LIMIT', message: '夸克触发临时频控' },
    });
    const c = new CloudCleaner({ ledgerPath, deleter: failDeleter, debounceMs: 10 });
    c.recordSaved({ fid: 'keep-me', name: 'k', dirFid: 'd', originKey: 'o' });
    c.schedule(['keep-me']);
    const r = await c.flushNow('manual');
    expect(r.failed).toBe(1);
    expect(c.knownFids()).toContain('keep-me');   // 还在账本
    expect(c.pending().length).toBe(1);           // 还是 pending
  });

  it('失败后重试成功 → 账本清空', async () => {
    let fail = true;
    const c = new CloudCleaner({
      ledgerPath,
      deleter: async (fids) => (fail
        ? { ok: false, error: { code: 'NETWORK', message: 'x' } }
        : ok(fids.length)),
      debounceMs: 10,
    });
    c.recordSaved({ fid: 'r1', name: 'r', dirFid: 'd', originKey: 'o' });
    await c.flushNow('manual');
    expect(c.knownFids()).toContain('r1');
    fail = false;
    await c.flushNow('manual');
    expect(c.knownFids()).not.toContain('r1');
  });

  it('flushForExit 超时（budget 很小）→ timedOut=true，不卡住', async () => {
    const slow = async (): Promise<Result<number>> => {
      await new Promise((r) => setTimeout(r, 500));
      return ok(1);
    };
    const c = new CloudCleaner({ ledgerPath, deleter: slow, debounceMs: 99999, exitBudgetMs: 30 });
    c.recordSaved({ fid: 'slow1', name: 's', dirFid: 'd', originKey: 'o' });
    c.schedule(['slow1']);
    const r = await c.flushForExit();
    expect(r.timedOut).toBe(true);
    // 账本里还留着，下次启动继续
    expect(c.knownFids()).toContain('slow1');
  });
});

describe('账本持久化与健壮性', () => {
  it('重启后从磁盘读回账本（未删的还在）', async () => {
    const c1 = new CloudCleaner({ ledgerPath, deleter: async () => ok(0), debounceMs: 99999 });
    c1.recordSaved({ fid: 'persist-1', name: 'p', dirFid: 'd', originKey: 'o' });
    expect(existsSync(ledgerPath)).toBe(true);

    const c2 = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    expect(c2.knownFids()).toContain('persist-1');
  });

  it('账本损坏（非法 JSON）→ 从空账本开始，不崩', () => {
    writeFileSync(ledgerPath, '{ this is not json', 'utf8');
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn });
    expect(c.knownFids().length).toBe(0);
  });

  it('账本里出现垃圾条目（空 fid）→ 被过滤掉', () => {
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      entries: [{ fid: '', name: 'bad' }, { fid: 'good', name: 'ok', dirFid: 'd', savedAt: 1, state: 'pending', originKey: 'o' }],
    }), 'utf8');
    const c = new CloudCleaner({ ledgerPath, deleter: async () => ok(0) });
    expect(c.knownFids()).toEqual(['good']);
  });

  it('validateLedger 能查出重复 fid', () => {
    const bad = {
      version: 1 as const,
      entries: [
        { fid: 'a', name: 'x', dirFid: 'd', savedAt: 1, state: 'pending' as const, originKey: 'o' },
        { fid: 'a', name: 'y', dirFid: 'd', savedAt: 1, state: 'pending' as const, originKey: 'o' },
      ],
    };
    const r = validateLedger(bad);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('重复');
  });

  it('writeLedger / clearLedgerFile 工具可用', async () => {
    writeLedger(ledgerPath, [{ fid: 'w1', name: 'w', dirFid: 'd', originKey: 'o' }]);
    expect(existsSync(ledgerPath)).toBe(true);
    const raw = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { entries: { fid: string }[] };
    expect(raw.entries[0]!.fid).toBe('w1');
    clearLedgerFile(ledgerPath);
    expect(existsSync(ledgerPath)).toBe(false);
  });

  it('启动清理（startup）会把账本里所有 pending 都纳入', async () => {
    writeLedger(ledgerPath, [
      { fid: 'old-1', name: 'a', dirFid: 'd', originKey: 'o1' },
      { fid: 'old-2', name: 'b', dirFid: 'd', originKey: 'o2' },
    ]);
    const d = makeDeleter();
    const c = new CloudCleaner({ ledgerPath, deleter: d.fn });
    await c.flushNow('startup');
    expect(d.calls.length).toBe(1);
    expect(d.calls[0]!.sort()).toEqual(['old-1', 'old-2']);
    expect(c.pending().length).toBe(0);
  });

  /**
   * 真 bug 回归：**"正在清理"时再点「立即清理」不能假成功**。
   *
   * 旧实现在 `running` 时直接 `return {deleted:0, failed:0}`，
   * 而"把 pending 塞进队列"的代码排在它后面 —— 于是用户点"立即清理云端"，
   * 拿到的是"成功删除 0 项"这种假成功，而**那批 fid 会一直躺在账本里**
   * （真机验收里就是这么假绿的：cleanCloud 返回 ok，deleted=0，云端一个没少）。
   *
   * 正确语义：不管哪一轮真正执行，**最终账本必须清空**，
   * 而且绝不能在"还有 pending"的情况下静默返回 0。
   */
  it('清理进行中再调 flushNow(manual) → 不能假成功，最终账本必须清空', async () => {
    const seq = (() => {
      const calls: string[][] = [];
      let first = true;
      const fn = async (fids: readonly string[]): Promise<Result<number>> => {
        calls.push([...fids]);
        // 第一轮故意慢，制造"正在清理"的窗口
        if (first) { first = false; await new Promise((r) => setTimeout(r, 200)); }
        return ok(fids.length);
      };
      return { fn, calls };
    })();

    // debounceMs 给极大值：避免防抖定时器也来抢这一批（那是另一条路径）
    const c = new CloudCleaner({ ledgerPath, deleter: seq.fn, debounceMs: 999_999 });
    c.recordSaved({ fid: 'seq-1', name: 'a', dirFid: 'd', originKey: 'o1' });
    c.recordSaved({ fid: 'seq-2', name: 'b', dirFid: 'd', originKey: 'o2' });

    // 第一轮手动清理（会删两个，但故意慢）
    const p1 = c.flushNow('manual');
    await new Promise((r) => setTimeout(r, 30));
    // 上一轮还在跑时，用户又点了一次「立即清理」
    const p2 = c.flushNow('manual');

    const [r1, r2] = await Promise.all([p1, p2]);

    // ① 最关键：最终账本必须清空（旧实现会留下 seq-2 永远删不掉）
    expect(c.knownFids().length).toBe(0);
    expect(c.pending().length).toBe(0);
    // ② 两次调用的删除总数 = 2，且**不允许**出现"明明有 pending 却报 0"
    expect(r1.deleted + r2.deleted).toBe(2);
    expect(r1.deleted).toBeGreaterThanOrEqual(1);
    // ③ 也不能把同一个 fid 删两遍（白名单要精确）
    const all = seq.calls.flat();
    expect(all.length).toBe(2);
    expect(new Set(all).size).toBe(2);
  });
});
