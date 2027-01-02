/**
 * **观看记录 / 我的收藏 的本地持久化**（`userData/library/`）。
 *
 * 三条硬要求：
 *  ① **原子写**：先写 `.tmp` 再 rename。进程被杀时最多丢掉最后一次写入，
 *     绝不会留下半截 JSON（下次启动读到坏文件 = 用户记录全没，这是最伤的）。
 *  ② **损坏兜底**：JSON 解析失败时把坏文件改名成 `.corrupt-<时间戳>` 保留证据，
 *     然后从空列表继续 —— 不崩、不静默丢弃、也给用户留了人工恢复的可能。
 *  ③ **确定性去重**：`id` 由 `sourceType + 唯一业务键` 拼成，
 *     同一个文件被点播一百次也只有一条记录。
 *
 * 全部 IO 走注入的 fs 接口（`LibraryStoreOptions.fs`），
 * 这样 `npm test` 里可以用内存假 fs 覆盖"损坏 / 并发 / 上限"等分支，
 * 不碰真实磁盘。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { FavoriteEntry, HistoryEntry, SourceType } from '../../shared/library';
import { HISTORY_LIMIT, percentOf } from '../../shared/library';
import { decodeHtmlEntities } from '../../shared/html-entities';
import { isWeakTitle, pickRealTitle, formatEpisodeLabel } from '../../shared/episode-titles';
import { shareIdOf, shareKeyId, normalizeShareKey } from '../../shared/share-link';

export type { FavoriteEntry, HistoryEntry, SourceType } from '../../shared/library';
export { formatClock, percentOf, decideResume, RESUME_MAX_PERCENT, RESUME_MIN_SEC } from '../../shared/library';

export interface LibraryStoreOptions {
  /** userData 目录（会建 `library/` 子目录） */
  readonly userDataDir: string;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** 注入 fs（测试用）；默认用 node:fs */
  readonly fs?: FsLike;
  /** 观看记录上限，默认 200 */
  readonly historyLimit?: number;
}

/** 最小 fs 面（只声明真正用到的，测试里好造假） */
export interface FsLike {
  existsSync(p: string): boolean;
  mkdirSync(p: string, opts?: { recursive?: boolean }): unknown;
  readFileSync(p: string, enc: 'utf8'): string;
  writeFileSync(p: string, data: string, enc: 'utf8'): void;
  renameSync(a: string, b: string): void;
  unlinkSync(p: string): void;
}

const NODE_FS: FsLike = {
  existsSync, mkdirSync,
  readFileSync: (p, enc) => readFileSync(p, enc),
  writeFileSync: (p, d, enc) => { writeFileSync(p, d, enc); },
  renameSync, unlinkSync,
};

/**
 * 生成稳定主键。
 *
 * 优先级：`filePath`（本地）→ `shareKey`（分享）→ `fid`（网盘）。
 * 用 `|` 分隔，形状固定，便于单测断言。
 *
 * ⚠ **`shareKey` 必须归一成裸 id**（v3.3.1）：v3.3.0 落盘的是裸 id，
 * v3.3.1 改成完整链接 `https://pan.quark.cn/s/<id>`。若直接拿原串拼键，
 * 同一条视频会分裂成两条记录、老记录的进度再也读不到。
 */
export function historyId(input: {
  sourceType: SourceType; fid?: string; filePath?: string; shareKey?: string;
}): string {
  const pick = input.sourceType === 'local'
    ? (input.filePath || '')
    : input.shareKey
      ? shareKeyId(input.shareKey)
      : (input.fid || '');
  return `${input.sourceType}|${pick}`;
}

/* ============================================================
   存储
   ============================================================ */

export class LibraryStore {
  private readonly dir: string;
  private readonly historyPath: string;
  private readonly favPath: string;
  private readonly now: () => number;
  private readonly fs: FsLike;
  private readonly log: (line: string) => void;
  private readonly limit: number;
  private history: HistoryEntry[] = [];
  private favorites: FavoriteEntry[] = [];
  private loaded = false;
  /** v4.2.7：真实磁盘走异步防抖写盘；注入 fs（单测）保持同步 */
  private readonly useAsync: boolean;
  private readonly pendingWrites = new Map<string, string>();
  private writeTimer: NodeJS.Timeout | null = null;

  constructor(opts: LibraryStoreOptions) {
    this.dir = join(opts.userDataDir, 'library');
    this.useAsync = !opts.fs;
    this.historyPath = join(this.dir, 'history.json');
    this.favPath = join(this.dir, 'favorites.json');
    this.now = opts.now ?? (() => Date.now());
    this.fs = opts.fs ?? NODE_FS;
    this.log = opts.log ?? (() => { /* 静默 */ });
    this.limit = Math.max(1, opts.historyLimit ?? HISTORY_LIMIT);
  }

  /** 懒加载（第一次访问才读盘，构造不开 IO） */
  private ensure(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.history = this.readList<HistoryEntry>(this.historyPath, 'history');
    this.favorites = this.readList<FavoriteEntry>(this.favPath, 'favorites');
    this.migrateShareKeys();
    this.mergeSameShareHistory();
  }
  /**
   * **同剧合并去重**（v4.6.7）。
   *
   * 旧版把集号编进主键（`quark-share|<id>#ep=23`），同一部剧每看一集就多一条
   * 记录 —— 真机账单里 `凡人修仙传` 出现 37 条，全都显示 `Season 1` 或
   * `S01E0...`。这里在首次读盘时做一次性迁移：
   *
   *  ① 主键统一成 `quark-share|<pwdId>`（无 `#ep`）；
   *  ② 同一 `pwdId` 的多条按 `updatedAt` 只保留**最新**一条（它的进度最接近真实）；
   *  ③ 顺手清洗脏标题（`Season 1` / `001-176` 等弱名）并补齐 `episodeLabel`。
   */
  private mergeSameShareHistory(): void {
    let dirty = false;
    const byKey = new Map<string, number>();

    /* 第一轮：清洗标题 + 统一主键 + 补集数标签 */
    for (let i = 0; i < this.history.length; i++) {
      const h = this.history[i];
      if (!h) continue;
      if (h.sourceType !== 'quark-share' && h.sourceType !== 'quark') continue;

      const rawShare = String(h.shareKey ?? '');
      const pwdId = shareIdOf(rawShare) || (h.sourceType === 'quark' ? String(h.fid ?? '') : '');
      const cleanTitle = isWeakTitle(h.title)
        ? pickRealTitle({
          shareTitle: '',
          crumbs: [String(h.title ?? '')],
          fileName: String(h.episodeName ?? ''),
          fallback: h.sourceType === 'quark' ? '夸克网盘' : '夸克分享',
        })
        : decodeHtmlEntities(String(h.title || '')).trim() || h.title;
      /* 弱名全不可得时 pickRealTitle 会回落到 fallback，不该把记录改成 "夸克分享" */
      const title = cleanTitle && !isWeakTitle(cleanTitle) ? cleanTitle : h.title;
      const fabricatedFromUrl = !h.episodeName && typeof h.episodeIndex !== 'number' && !!rawShare
        && !!h.episodeLabel && h.episodeLabel === formatEpisodeLabel(rawShare, 0);
      const episodeLabel = fabricatedFromUrl
        ? undefined
        : (h.episodeLabel
          || (h.episodeName
            ? formatEpisodeLabel(h.episodeName, typeof h.episodeIndex === 'number' ? h.episodeIndex : 0)
            : (typeof h.episodeIndex === 'number' ? formatEpisodeLabel('', h.episodeIndex) : undefined)));
      const id = pwdId ? `${h.sourceType}|${pwdId}` : h.id;

      if (title !== h.title || episodeLabel !== h.episodeLabel || id !== h.id || (pwdId && h.pwdId !== pwdId)) {
        const { episodeLabel: _dropEp, ...rest } = h;
        this.history[i] = {
          ...rest,
          id,
          title,
          ...(episodeLabel ? { episodeLabel } : {}),
          ...(pwdId ? { pwdId } : {}),
        };
        dirty = true;
      }
    }

    /* 第二轮：同主键只留最新一条 */
    const merged: HistoryEntry[] = [];
    for (const h of this.history) {
      const at = byKey.get(h.id);
      if (at === undefined) {
        byKey.set(h.id, merged.length);
        merged.push(h);
        continue;
      }
      const keep = merged[at]!;
      /* 保留更新的一条；新纪录的 updatedAt 更大就替换 */
      if ((h.updatedAt || 0) > (keep.updatedAt || 0)) {
        merged[at] = h;
        dirty = true;
      } else {
        dirty = true;
      }
      /* 合并集元信息：新记录有而旧记录缺失的字段补齐 */
      const best = merged[at]!;
      const filled: HistoryEntry = {
        ...best,
        episodeIndex: typeof best.episodeIndex === 'number' ? best.episodeIndex
          : (typeof keep.episodeIndex === 'number' ? keep.episodeIndex : undefined),
        episodeName: best.episodeName || keep.episodeName,
        episodeFid: best.episodeFid || keep.episodeFid,
        pdirFid: best.pdirFid || keep.pdirFid,
      };
      if (JSON.stringify(filled) !== JSON.stringify(best)) {
        merged[at] = filled;
        dirty = true;
      }
    }
    if (merged.length !== this.history.length) dirty = true;
    this.history = merged;

    if (!dirty) return;
    this.write(this.historyPath, this.history);
    this.log(`[library] v4.6.7 同剧合并：记录收敛为 ${this.history.length} 条`);
  }

  /**
   * **历史数据迁移**（v3.3.1）。
   *
   * v3.3.0 的 `shareKey` 是裸 `shareId`，而 `parseShareText` 只认完整链接
   * → 首页「继续观看」点进去 100% 解析失败。这里就地升格成完整链接，
   * 并把主键按裸 id 归一（`shareKeyId` 对新旧两种形态结果一致，所以
   * 老记录不会因为这次迁移变成第二条记录、也不会丢进度）。
   */
  private migrateShareKeys(): void {
    let dirty = false;
    for (let i = 0; i < this.history.length; i++) {
      const h = this.history[i];
      if (!h || !h.shareKey || h.sourceType !== 'quark-share') continue;
      const full = normalizeShareKey(h.shareKey);
      const id = `quark-share|${shareKeyId(h.shareKey)}`;
      if (full !== h.shareKey || id !== h.id) {
        this.history[i] = { ...h, shareKey: full, id };
        dirty = true;
      }
    }
    for (let i = 0; i < this.favorites.length; i++) {
      const f = this.favorites[i];
      if (!f || !f.shareKey) continue;
      const full = normalizeShareKey(f.shareKey);
      if (full !== f.shareKey) {
        this.favorites[i] = { ...f, shareKey: full };
        dirty = true;
      }
    }
    if (!dirty) return;
    this.write(this.historyPath, this.history);
    this.write(this.favPath, this.favorites);
    this.log(`[library] 已迁移 shareKey → 完整分享链接（记录 ${this.history.length} / 收藏 ${this.favorites.length}）`);
  }

  /**
   * 读列表 + 损坏兜底。
   *
   * 坏文件不删（改名保留证据），因为用户可能想人工抢救；
   * 改名失败才删，避免每次启动都重复解析同一坏文件。
   */
  private readList<T>(p: string, label: string): T[] {
    try {
      if (!this.fs.existsSync(p)) return [];
      const txt = this.fs.readFileSync(p, 'utf8');
      if (!txt.trim()) return [];
      const parsed: unknown = JSON.parse(txt);
      if (!Array.isArray(parsed)) {
        this.quarantine(p, label, '不是数组');
        return [];
      }
      return parsed.filter((x): x is T => !!x && typeof x === 'object');
    } catch (e) {
      this.quarantine(p, label, (e as Error).message);
      return [];
    }
  }

  private quarantine(p: string, label: string, why: string): void {
    const bad = `${p}.corrupt-${this.now()}`;
    try {
      this.fs.renameSync(p, bad);
      this.log(`[library] ${label} 损坏（${why}），已备份到 ${bad}`);
    } catch {
      try { this.fs.unlinkSync(p); } catch { /* */ }
      this.log(`[library] ${label} 损坏（${why}），备份失败已删除`);
    }
  }

  /** 同步原子写（注入 fs 的单测、或退出前 flush 走这里） */
  private writeNow(p: string, content: string): void {
    const tmp = `${p}.tmp`;
    try {
      this.fs.mkdirSync(this.dir, { recursive: true });
      this.fs.writeFileSync(tmp, content, 'utf8');
      this.fs.renameSync(tmp, p);
    } catch (e) {
      try { this.fs.unlinkSync(tmp); } catch { /* */ }
      this.log(`[library] 写入失败：${(e as Error).message}`);
    }
  }

  private writeSeq = 0;
  private readonly writeChain = new Map<string, Promise<void>>();

  /** 异步原子写（唯一临时文件名 + 按路径串行化，防止并发防抖互踩 EBUSY/EPERM） */
  private writeAsync(p: string, content: string): Promise<void> {
    const prev = this.writeChain.get(p) ?? Promise.resolve();
    const run = prev.catch(() => { /* */ }).then(async () => {
      const tmp = `${p}.${process.pid}.${++this.writeSeq}.tmp`;
      try {
        await fsp.mkdir(this.dir, { recursive: true });
        await fsp.writeFile(tmp, content, 'utf8');
        await fsp.rename(tmp, p);
      } catch (e) {
        try { await fsp.unlink(tmp); } catch { /* */ }
        this.log(`[library] 异步写入失败：${(e as Error).message}`);
      }
    });
    this.writeChain.set(p, run);
    void run.finally(() => {
      if (this.writeChain.get(p) === run) this.writeChain.delete(p);
    });
    return run;
  }

  private write(p: string, data: unknown): void {
    const content = JSON.stringify(data, null, 2);
    if (!this.useAsync) { this.writeNow(p, content); return; }
    this.pendingWrites.set(p, content);
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      const batch = [...this.pendingWrites.entries()];
      this.pendingWrites.clear();
      for (const [path, text] of batch) void this.writeAsync(path, text);
    }, 250);
    this.writeTimer.unref?.();
  }

  /** 退出前同步把所有待写内容落盘（main.ts before-quit 调用） */
  flushSync(): void {
    if (this.writeTimer) { clearTimeout(this.writeTimer); this.writeTimer = null; }
    if (!this.pendingWrites.size) return;
    const batch = [...this.pendingWrites.entries()];
    this.pendingWrites.clear();
    for (const [path, text] of batch) this.writeNow(path, text);
  }

  /* ---------------- 观看记录 ---------------- */

  /**
   * **读出前统一解 HTML 实体**（v4.2.2）。
   *
   * 旧版本会把豆瓣来的 `La Bataille De Gaulle J&#39;écris ton nom` 原样写进
   * `history.json`，于是记录页卡片、收藏卡片、顶栏全部显示实体转义。
   * 写入侧已经修了，但用户盘上那份脏数据还在 —— 所以读出侧也解一次。
   */
  private decodeEntry(h: HistoryEntry): HistoryEntry {
    const t = decodeHtmlEntities(String(h.title || '')).trim();
    return t && t !== h.title ? { ...h, title: t } : h;
  }

  listHistory(): HistoryEntry[] {
    this.ensure();
    return [...this.history]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((h) => this.decodeEntry(h));
  }

  getHistory(id: string): HistoryEntry | null {
    this.ensure();
    const h = this.history.find((x) => x.id === id) ?? null;
    return h ? this.decodeEntry(h) : null;
  }

  /**
   * 写入/更新一条记录。
   *
   * 同 id **替换**而不是追加（去重的唯一实现点）；
   * 超过上限时**按 updatedAt 淘汰最旧的**，而不是简单截断尾部 ——
   * 因为列表是无序维护的，截断会误删刚看过的。
   */
  upsertHistory(input: Omit<HistoryEntry, 'id' | 'percent' | 'updatedAt'> & { id?: string }): HistoryEntry {
    this.ensure();
    const id = input.id ?? historyId(input);
    const pct = percentOf(input.currentTime, input.duration);
    const entry: HistoryEntry = {
      id,
      /** v4.2.2：写入时就解码，别把 `&#39;` 存进盘里 */
      title: decodeHtmlEntities(String(input.title || '')).trim() || input.title,
      sourceType: input.sourceType,
      fid: input.fid ?? '',
      filePath: input.filePath ?? '',
      dirFid: input.dirFid ?? '',
      shareKey: input.shareKey ?? '',
      currentTime: Math.max(0, Number(input.currentTime) || 0),
      duration: Math.max(0, Number(input.duration) || 0),
      percent: pct,
      poster: input.poster ?? '',
      updatedAt: this.now(),
      ...(typeof input.episodeIndex === 'number' && input.episodeIndex >= 0
        ? { episodeIndex: Math.floor(input.episodeIndex) } : {}),
      ...(input.episodeLabel ? { episodeLabel: input.episodeLabel } : {}),
      ...(input.episodeName ? { episodeName: input.episodeName } : {}),
      ...(input.episodeFid ? { episodeFid: input.episodeFid } : {}),
      ...(input.pdirFid ? { pdirFid: input.pdirFid } : {}),
      ...(input.pwdId ? { pwdId: input.pwdId } : {}),
    };
    const at = this.history.findIndex((h) => h.id === id);
    if (at >= 0) {
      /**
       * **切集时保留上一条的集元信息**（v4.6.7）。
       *
       * `ProgressTracker` 在播放中只带进度，不知道集号；若这里用"新条目整体替换"，
       * 集号会被抹成 undefined，续播就回不到正确的集。所以把旧值补齐。
       */
      const old = this.history[at]!;
      const sameEpisodeFid = !entry.episodeFid || !old.episodeFid || entry.episodeFid === old.episodeFid;
      const merged: HistoryEntry = {
        ...entry,
        episodeIndex: entry.episodeIndex ?? old.episodeIndex,
        episodeLabel: entry.episodeLabel ?? (sameEpisodeFid ? old.episodeLabel : undefined),
        episodeName: entry.episodeName ?? old.episodeName,
        episodeFid: entry.episodeFid ?? old.episodeFid,
        /* v5.0.3：切换不同 episodeFid 且新条目未带 pdirFid 时绝不继承旧集子目录 fid，防续播去错目录 */
        pdirFid: entry.pdirFid ?? (sameEpisodeFid ? old.pdirFid : undefined),
        pwdId: entry.pwdId ?? old.pwdId,
        poster: entry.poster || old.poster,
        dirFid: entry.dirFid || old.dirFid,
      };
      this.history[at] = merged;
      if (this.history.length > this.limit) {
        this.history.sort((a, b) => b.updatedAt - a.updatedAt);
        this.history = this.history.slice(0, this.limit);
      }
      this.write(this.historyPath, this.history);
      return merged;
    }
    this.history.unshift(entry);

    if (this.history.length > this.limit) {
      this.history.sort((a, b) => b.updatedAt - a.updatedAt);
      this.history = this.history.slice(0, this.limit);
    }
    this.write(this.historyPath, this.history);
    return entry;
  }

  removeHistory(id: string): boolean {
    this.ensure();
    const before = this.history.length;
    this.history = this.history.filter((h) => h.id !== id);
    if (this.history.length === before) return false;
    this.write(this.historyPath, this.history);
    return true;
  }

  clearHistory(): number {
    this.ensure();
    const n = this.history.length;
    this.history = [];
    this.write(this.historyPath, this.history);
    return n;
  }

  /* ---------------- 我的收藏 ---------------- */

  listFavorites(): FavoriteEntry[] {
    this.ensure();
    return [...this.favorites].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  isFavorite(id: string): boolean {
    this.ensure();
    return this.favorites.some((f) => f.id === id);
  }

  /** 加收藏（幂等：已存在则只刷新 updatedAt 与元信息） */
  addFavorite(input: Omit<FavoriteEntry, 'id' | 'updatedAt'> & { id?: string }): FavoriteEntry {
    this.ensure();
    const id = input.id ?? favoriteIdOf(input);
    const entry: FavoriteEntry = {
      id,
      title: input.title,
      subjectId: input.subjectId ?? '',
      poster: input.poster ?? '',
      score: Number(input.score) || 0,
      year: input.year ?? '',
      sourceType: input.sourceType ?? 'quark',
      fid: input.fid ?? '',
      filePath: input.filePath ?? '',
      dirFid: input.dirFid ?? '',
      /** 收藏也统一存完整链接，点收藏续播不会再被解析器拒 */
      shareKey: normalizeShareKey(input.shareKey ?? ''),
      updatedAt: this.now(),
    };
    const at = this.favorites.findIndex((f) => f.id === id);
    if (at >= 0) this.favorites[at] = entry;
    else this.favorites.unshift(entry);
    this.write(this.favPath, this.favorites);
    return entry;
  }

  removeFavorite(id: string): boolean {
    this.ensure();
    const before = this.favorites.length;
    this.favorites = this.favorites.filter((f) => f.id !== id);
    if (this.favorites.length === before) return false;
    this.write(this.favPath, this.favorites);
    return true;
  }

  /** 收藏 / 取消收藏切换（界面心形按钮直接用） */
  toggleFavorite(input: Omit<FavoriteEntry, 'id' | 'updatedAt'> & { id?: string }): { favorited: boolean; entry: FavoriteEntry | null } {
    this.ensure();
    const id = input.id ?? favoriteIdOf(input);
    if (this.isFavorite(id)) {
      this.removeFavorite(id);
      return { favorited: false, entry: null };
    }
    return { favorited: true, entry: this.addFavorite({ ...input, id }) };
  }

  /** 目录路径（不触发磁盘懒加载，供冷启动日志直接读取） */
  get directory(): string {
    return this.dir;
  }

  /** 诊断（真机验收/排障） */
  stats(): { history: number; favorites: number; dir: string } {
    this.ensure();
    return { history: this.history.length, favorites: this.favorites.length, dir: this.dir };
  }
}

/** 收藏主键：豆瓣条目优先，其次业务键 */
export function favoriteIdOf(input: {
  subjectId?: string; sourceType?: SourceType; fid?: string; filePath?: string; shareKey?: string;
}): string {
  if (input.subjectId) return `douban|${input.subjectId}`;
  return historyId({
    sourceType: input.sourceType ?? 'quark',
    fid: input.fid, filePath: input.filePath, shareKey: input.shareKey,
  });
}
