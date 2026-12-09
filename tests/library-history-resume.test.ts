/**
 * L1 单测：**观看记录 / 收藏 / 断点续播阈值 / 进度节流**。
 *
 * 全部用**内存假 fs**，不碰真实磁盘 —— 这样"原子写 / 损坏兜底 / 上限淘汰"
 * 这些分支才能被穷举（真实磁盘很难造出写一半被杀的状态）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { join } from 'node:path';
import {
  LibraryStore, favoriteIdOf, historyId,
  type FsLike,
} from '../src/main/library/store';
import { ProgressTracker } from '../src/main/library/progress';
import { decideResume, formatClock, percentOf } from '../src/shared/library';

/* ============================================================
   内存假 fs
   ============================================================ */

function memFs(seed: Record<string, string> = {}): FsLike & { files: Map<string, string>; renames: Array<[string, string]> } {
  const files = new Map<string, string>(Object.entries(seed));
  const renames: Array<[string, string]> = [];
  return {
    files,
    renames,
    existsSync: (p) => files.has(p),
    mkdirSync: () => undefined,
    readFileSync: (p) => {
      const v = files.get(p);
      if (v === undefined) throw new Error('ENOENT ' + p);
      return v;
    },
    writeFileSync: (p, d) => { files.set(p, d); },
    renameSync: (a, b) => {
      const v = files.get(a);
      if (v === undefined) throw new Error('ENOENT ' + a);
      files.delete(a);
      files.set(b, v);
      renames.push([a, b]);
    },
    unlinkSync: (p) => { files.delete(p); },
  };
}

const DIR = 'C:\\fake\\userData';
const HISTORY = join(DIR, 'library', 'history.json');
const FAV = join(DIR, 'library', 'favorites.json');

/* ============================================================
   主键
   ============================================================ */

describe('去重主键', () => {
  it('本地视频用 filePath', () => {
    expect(historyId({ sourceType: 'local', filePath: 'D:\\a.mp4' })).toBe('local|D:\\a.mp4');
  });

  it('分享优先用 shareKey（重新解析要它）', () => {
    expect(historyId({ sourceType: 'quark-share', shareKey: 'https://pan.quark.cn/s/x', fid: 'f1' }))
      .toBe('quark-share|https://pan.quark.cn/s/x');
  });

  it('网盘文件用 fid', () => {
    expect(historyId({ sourceType: 'quark', fid: 'f2' })).toBe('quark|f2');
  });

  it('同一文件多次点播 → 同一个 id（这就是去重）', () => {
    const a = historyId({ sourceType: 'quark', fid: 'f2' });
    const b = historyId({ sourceType: 'quark', fid: 'f2' });
    expect(a).toBe(b);
  });

  it('不同 sourceType 的同名 fid 不冲突', () => {
    expect(historyId({ sourceType: 'quark', fid: 'x' }))
      .not.toBe(historyId({ sourceType: 'quark-share', shareKey: 'x' }));
  });

  it('收藏主键优先豆瓣条目 id', () => {
    expect(favoriteIdOf({ subjectId: '1292052' })).toBe('douban|1292052');
    expect(favoriteIdOf({ sourceType: 'quark', fid: 'f9' })).toBe('quark|f9');
  });
});

/* ============================================================
   **续播阈值**（用户原文的三个分区 + 两条边界）
   ============================================================ */

describe('断点续播阈值', () => {
  it('0 秒 → 从头（too-early：还没看够 10 秒）', () => {
    expect(decideResume(0, 1000)).toEqual({ action: 'restart', reason: 'too-early' });
  });

  it('9.99 秒 → 从头（too-early，<10s）', () => {
    expect(decideResume(9.99, 1000)).toEqual({ action: 'restart', reason: 'too-early' });
  });

  it('**正好 10 秒 → 续播**（边界含等号）', () => {
    expect(decideResume(10, 1000)).toEqual({ action: 'resume', atSec: 10 });
  });

  it('10 秒 ~ <95% → 续播', () => {
    expect(decideResume(600, 1000)).toEqual({ action: 'resume', atSec: 600 });
  });

  it('94.9% → 续播', () => {
    expect(decideResume(949, 1000).action).toBe('resume');
  });

  it('**正好 95% → 从头**（先看完再点，默认重看）', () => {
    expect(decideResume(950, 1000)).toEqual({ action: 'restart', reason: 'finished' });
  });

  it('100% → 从头（finished）', () => {
    expect(decideResume(1000, 1000)).toEqual({ action: 'restart', reason: 'finished' });
  });

  it('时长为 0 / 负数 / NaN → invalid（拿不到时长时不能瞎续播）', () => {
    expect(decideResume(100, 0).action).toBe('restart');
    expect(decideResume(100, -5).action).toBe('restart');
    expect(decideResume(NaN, 100).action).toBe('restart');
    expect(decideResume(100, NaN).action).toBe('restart');
  });

  it('负数进度 → invalid', () => {
    expect(decideResume(-1, 100).action).toBe('restart');
  });
});

describe('进度百分比与时长格式', () => {
  it('百分比一位小数', () => {
    expect(percentOf(333, 1000)).toBe(33.3);
    expect(percentOf(1000, 1000)).toBe(100);
    expect(percentOf(0, 1000)).toBe(0);
  });

  it('时长无效时百分比给 0（不是 NaN）', () => {
    expect(percentOf(10, 0)).toBe(0);
    expect(percentOf(NaN, 100)).toBe(0);
  });

  it('MM:SS / H:MM:SS', () => {
    expect(formatClock(0)).toBe('00:00');
    expect(formatClock(65)).toBe('01:05');
    expect(formatClock(3661)).toBe('1:01:01');
    expect(formatClock(-5)).toBe('00:00');
  });
});

/* ============================================================
   LibraryStore
   ============================================================ */

describe('LibraryStore：观看记录', () => {
  let fsx: ReturnType<typeof memFs>;
  let store: LibraryStore;
  let now = 1_700_000_000_000;

  beforeEach(() => {
    fsx = memFs();
    now = 1_700_000_000_000;
    store = new LibraryStore({ userDataDir: DIR, fs: fsx, now: () => now });
  });

  it('同 id 反复写入只有一条（去重）', () => {
    const base = {
      title: '02.mp4', sourceType: 'quark' as const, fid: 'f02',
      filePath: '', dirFid: '', shareKey: '', poster: '',
    };
    store.upsertHistory({ ...base, currentTime: 30, duration: 1000 });
    now += 5000;
    store.upsertHistory({ ...base, currentTime: 90, duration: 1000 });
    const list = store.listHistory();
    expect(list).toHaveLength(1);
    expect(list[0]!.currentTime).toBe(90);
    expect(list[0]!.percent).toBe(9);
  });

  it('listHistory 按 updatedAt 倒序（最近看的在最上）', () => {
    store.upsertHistory({ title: 'A', sourceType: 'quark', fid: 'a', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    now += 1000;
    store.upsertHistory({ title: 'B', sourceType: 'quark', fid: 'b', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    expect(store.listHistory().map((h) => h.title)).toEqual(['B', 'A']);
  });

  it('超过上限按 updatedAt 淘汰最旧的（不是截断尾部）', () => {
    const small = new LibraryStore({ userDataDir: DIR, fs: fsx, now: () => now, historyLimit: 3 });
    for (let i = 0; i < 5; i++) {
      now += 1000;
      small.upsertHistory({
        title: `V${i}`, sourceType: 'quark', fid: `f${i}`, filePath: '', dirFid: '', shareKey: '', poster: '',
        currentTime: 30, duration: 100,
      });
    }
    const list = small.listHistory();
    expect(list).toHaveLength(3);
    /** 最新三条 V4/V3/V2 在，最旧的 V0/V1 被淘汰 */
    expect(list.map((h) => h.title)).toEqual(['V4', 'V3', 'V2']);
  });

  it('**原子写**：每次都先写 .tmp 再 rename（不会留半截 JSON）', () => {
    store.upsertHistory({ title: 'A', sourceType: 'quark', fid: 'a', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    const renames = fsx.renames.filter(([a]) => a.endsWith('.tmp'));
    expect(renames.length).toBeGreaterThan(0);
    expect(renames[0]![1]).toBe(HISTORY);
  });

  it('删除单条', () => {
    store.upsertHistory({ title: 'A', sourceType: 'quark', fid: 'a', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    const id = store.listHistory()[0]!.id;
    expect(store.removeHistory(id)).toBe(true);
    expect(store.listHistory()).toEqual([]);
    expect(store.removeHistory(id)).toBe(false);
  });

  it('清空返回条数', () => {
    store.upsertHistory({ title: 'A', sourceType: 'quark', fid: 'a', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    store.upsertHistory({ title: 'B', sourceType: 'quark', fid: 'b', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    expect(store.clearHistory()).toBe(2);
    expect(store.listHistory()).toEqual([]);
  });
});

describe('LibraryStore：JSON 损坏兜底', () => {
  it('坏 JSON 不崩，备份成 .corrupt-*，以空列表继续', () => {
    const fsx = memFs({ [HISTORY]: '{ this is not json' });
    const logs: string[] = [];
    const store = new LibraryStore({ userDataDir: DIR, fs: fsx, now: () => 12345, log: (l) => logs.push(l) });
    expect(store.listHistory()).toEqual([]);
    /** 备份文件在（保留证据供人工抢救） */
    const backups = [...fsx.files.keys()].filter((p) => p.includes('.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(backups[0]).toContain('12345');
    expect(logs.join('\n')).toContain('损坏');
  });

  it('内容是数组但元素不是对象 → 过滤掉脏元素', () => {
    const fsx = memFs({ [HISTORY]: '[1, "x", null, {"id":"ok","title":"T","sourceType":"quark","fid":"f","filePath":"","dirFid":"","shareKey":"","currentTime":30,"duration":100,"percent":30,"poster":"","updatedAt":1}]' });
    const store = new LibraryStore({ userDataDir: DIR, fs: fsx });
    const list = store.listHistory();
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('T');
  });

  it('空文件当作空列表（不是损坏）', () => {
    const fsx = memFs({ [HISTORY]: '   ' });
    const store = new LibraryStore({ userDataDir: DIR, fs: fsx });
    expect(store.listHistory()).toEqual([]);
    /** 不留 .corrupt 备份（空文件不是损坏） */
    expect([...fsx.files.keys()].filter((p) => p.includes('.corrupt-'))).toHaveLength(0);
  });
});

describe('LibraryStore：我的收藏', () => {
  let store: LibraryStore;
  beforeEach(() => {
    store = new LibraryStore({ userDataDir: DIR, fs: memFs(), now: () => 1_700_000_000_000 });
  });

  it('加收藏 → 幂等（同 id 不重复）', () => {
    const base = {
      title: '肖申克的救赎', subjectId: '1292052', poster: '', score: 9.7, year: '1994',
      sourceType: 'quark' as const, fid: '', filePath: '', dirFid: '', shareKey: '',
    };
    store.addFavorite(base);
    store.addFavorite(base);
    expect(store.listFavorites()).toHaveLength(1);
  });

  it('toggle 一次加入、再一次取消', () => {
    const base = {
      title: 'X', subjectId: '1', poster: '', score: 8, year: '2020',
      sourceType: 'quark' as const, fid: '', filePath: '', dirFid: '', shareKey: '',
    };
    expect(store.toggleFavorite(base).favorited).toBe(true);
    expect(store.isFavorite('douban|1')).toBe(true);
    expect(store.toggleFavorite(base).favorited).toBe(false);
    expect(store.isFavorite('douban|1')).toBe(false);
  });

  it('取消收藏返回 false 当不存在', () => {
    expect(store.removeFavorite('nope')).toBe(false);
  });

  it('收藏与记录分别落在两个文件（互不污染）', () => {
    const fsx = memFs() as ReturnType<typeof memFs>;
    const s = new LibraryStore({ userDataDir: DIR, fs: fsx });
    s.upsertHistory({ title: 'H', sourceType: 'quark', fid: 'h', filePath: '', dirFid: '', shareKey: '', poster: '', currentTime: 30, duration: 100 });
    s.addFavorite({ title: 'F', subjectId: '9', poster: '', score: 0, year: '', sourceType: 'quark', fid: '', filePath: '', dirFid: '', shareKey: '' });
    expect(fsx.files.has(HISTORY)).toBe(true);
    expect(fsx.files.has(FAV)).toBe(true);
  });
});

/* ============================================================
   ProgressTracker（10 秒节流 + 暂停立刻存）
   ============================================================ */

describe('ProgressTracker', () => {
  let store: LibraryStore;
  let t: ProgressTracker;
  let now = 1_700_000_000_000;

  const np = {
    title: '02.mp4', sourceType: 'quark' as const, fid: 'f02',
    filePath: '', dirFid: '', shareKey: '', poster: '',
  };

  beforeEach(() => {
    now = 1_700_000_000_000;
    store = new LibraryStore({ userDataDir: DIR, fs: memFs(), now: () => now });
    t = new ProgressTracker({ store, now: () => now, intervalMs: 10_000 });
    t.begin(np);
  });

  const st = (positionSec: number, durationSec = 1000, paused = false) => ({
    playing: true, paused, positionSec, durationSec,
    volume: 100 as never, muted: false, speed: 1, width: 640, height: 360, ready: true,
  });

  it('首次立即落盘', () => {
    expect(t.onState(st(30))).toBe(true);
    expect(store.listHistory()[0]!.currentTime).toBe(30);
  });

  it('10 秒内的后续状态**不落盘**（节流）', () => {
    t.onState(st(30));
    now += 3000;
    expect(t.onState(st(45))).toBe(false);
    expect(store.listHistory()[0]!.currentTime).toBe(30);
  });

  it('满 10 秒后落盘', () => {
    t.onState(st(30));
    now += 10_000;
    expect(t.onState(st(60))).toBe(true);
    expect(store.listHistory()[0]!.currentTime).toBe(60);
  });

  it('**暂停立刻落盘**（不等 10 秒）', () => {
    t.onState(st(30));
    now += 2000;
    expect(t.onState(st(40, 1000, true))).toBe(true);
    expect(store.listHistory()[0]!.currentTime).toBe(40);
  });

  it('duration 为 0 时不写（避免把已有进度冲成 0）', () => {
    t.onState(st(30));
    now += 20_000;
    expect(t.onState(st(50, 0))).toBe(false);
    expect(store.listHistory()[0]!.currentTime).toBe(30);
  });

  it('position 为 0 时不写（还没起播成功）', () => {
    expect(t.onState(st(0))).toBe(false);
    expect(store.listHistory()).toEqual([]);
  });

  it('flush 用库里现有进度落盘（不会写 0 回去）', () => {
    t.onState(st(120));
    expect(t.flush('关闭播放')).toBe(true);
    expect(store.listHistory()[0]!.currentTime).toBe(120);
  });

  it('stop 后不再追踪', () => {
    t.onState(st(30));
    t.stop('停播');
    now += 20_000;
    expect(t.onState(st(999))).toBe(false);
    expect(t.currentId()).toBeNull();
  });

  it('begin 换片会先 flush 上一条', () => {
    t.onState(st(30));
    t.begin({ ...np, title: '03.mp4', fid: 'f03' });
    const list = store.listHistory();
    expect(list).toHaveLength(1);
    expect(list[0]!.title).toBe('02.mp4');
    expect(t.currentId()).toBe('quark|f03');
  });

  it('currentId 反映当前追踪目标', () => {
    expect(t.currentId()).toBe('quark|f02');
  });
});
