/**
 * v4.6.7 模块 2（PC 侧）：**观看记录真剧名 / 同剧合并 / 第 XX 集 / 准确续播**。
 *
 * 真机账单（v4.6.6）：夸克分享进 `Season 1` 子目录后，记录页出现 37 条
 * `凡人修仙传` 的分集记录，标题一律 `Season 1`、集号被截成 `S01E0…`。
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryStore, historyId } from '../src/main/library/store';
import {
  formatEpisodeLabel, isWeakTitle, parseEpisodeNumber, pickRealTitle, titleFromFileName,
} from '../src/shared/episode-titles';
import { shareKeyId } from '../src/shared/share-link';
import { readSourceCluster } from './_src-read';

const read = (p: string): string => readSourceCluster(p);

function mkStore(): { store: LibraryStore; dir: string } {
  const userDataDir = mkdtempSync(join(tmpdir(), 'sb-v467-lib-'));
  const store = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
  return { store, dir: join(userDataDir, 'library') };
}

/* ============================================================
   ① 弱目录名黑名单
   ============================================================ */

describe('弱目录名黑名单（分季/集数区间/清晰度）', () => {
  it('分季目录名一律判弱', () => {
    for (const t of ['Season 1', 'Season01', 'season 2', 'S01', 'S1', '第1季', '第一季', '第十二季']) {
      expect(isWeakTitle(t), t).toBe(true);
    }
  });

  it('集数区间目录名判弱', () => {
    for (const t of ['001-176', '1-100', '01-24', '第1-24集', '1-24集']) {
      expect(isWeakTitle(t), t).toBe(true);
    }
  });

  it('清晰度/语言/合集标签判弱', () => {
    for (const t of ['4K', '2160P', '1080P', '国语', '国粤双语', '合集', '全集', '正片', '蓝光原盘']) {
      expect(isWeakTitle(t), t).toBe(true);
    }
  });

  it('带真实主名的段落不算弱（不误伤《4K花园》）', () => {
    for (const t of ['凡人修仙传 4K', '庆余年 第二季 2160P', '4K花园']) {
      expect(isWeakTitle(t), t).toBe(false);
    }
  });
});

/* ============================================================
   ② 集数格式化
   ============================================================ */

describe('集数展示文案（双端唯一格式）', () => {
  it('单季集号统一成 `第 N 集`', () => {
    expect(formatEpisodeLabel('凡人修仙传.S01E23.2160p.WEB-DL.mkv')).toBe('第 23 集');
    expect(formatEpisodeLabel('E023.mkv')).toBe('第 23 集');
    expect(formatEpisodeLabel('EP23.mp4')).toBe('第 23 集');
    expect(formatEpisodeLabel('第23集.mp4')).toBe('第 23 集');
    expect(formatEpisodeLabel('第二十三集.mp4')).toBe('第 23 集');
    expect(formatEpisodeLabel('177 4K.mp4')).toBe('第 177 集');
  });

  it('多季才加 `S02 · ` 前缀', () => {
    expect(formatEpisodeLabel('S02E05.mkv')).toBe('S02 · 第 5 集');
    expect(formatEpisodeLabel('S01E05.mkv')).toBe('第 5 集');
    expect(formatEpisodeLabel('S12E100.mkv')).toBe('S12 · 第 100 集');
  });

  it('解析不到集号时回退 `第 N 集`（N=index+1）', () => {
    expect(formatEpisodeLabel('凡人修仙传 正片.mkv')).toBe('第 1 集');
    expect(formatEpisodeLabel('凡人修仙传 正片.mkv', 22)).toBe('第 23 集');
    expect(formatEpisodeLabel(undefined, 4)).toBe('第 5 集');
  });

  it('绝不把原文件名当展示文案', () => {
    const label = formatEpisodeLabel('S01E01.2160p.WEB-DL.H265.mkv');
    expect(label).toBe('第 1 集');
    expect(label).not.toContain('.mkv');
    expect(label).not.toContain('2160p');
  });

  it('年份与分辨率不被当成集号', () => {
    expect(parseEpisodeNumber('2024 2160p').episode).toBe(0);
    expect(parseEpisodeNumber('某剧 2023').episode).toBe(0);
    expect(parseEpisodeNumber('剧名 1080p').episode).toBe(0);
  });
});

/* ============================================================
   ③ 真剧名优先级
   ============================================================ */

describe('真剧名优先级：分享标题 → 面包屑 → 文件名 → 兜底', () => {
  it('分享标题最权威', () => {
    expect(pickRealTitle({ shareTitle: '庆余年', crumbs: ['Season 1'], fileName: 'S01E01.mkv' })).toBe('庆余年');
  });

  it('分享标题是弱名时取面包屑首个非弱目录', () => {
    expect(pickRealTitle({ shareTitle: '合集', crumbs: ['Season 1', '庆余年', '4K'], fileName: 'S01E01.mkv' }))
      .toBe('庆余年');
  });

  it('面包屑全弱时用文件名去噪', () => {
    expect(pickRealTitle({
      shareTitle: '1080P', crumbs: ['Season 1'], fileName: '凡人修仙传.S01E01.2160p.WEB-DL.H265.mkv',
    })).toBe('凡人修仙传');
  });

  it('全拿不到时才用兜底', () => {
    expect(pickRealTitle({ shareTitle: '', crumbs: ['S01'], fileName: 'E01.mkv', fallback: '夸克分享' }))
      .toBe('夸克分享');
  });

  it('文件名去噪会删掉词组级噪声（WEB-DL / 国粤双语）', () => {
    /* `第二季` 属于弱分季标记（与 `Season 2` 同待遇），剧名只留主名 */
    expect(titleFromFileName('庆余年.第二季.S01E01.WEB-DL.国粤双语.mkv')).toBe('庆余年');
    expect(titleFromFileName('凡人修仙传.S01E23.2160p.WEB-DL.H265.mkv')).toBe('凡人修仙传');
  });
});

/* ============================================================
   ④ 历史主键：不再按集拆分
   ============================================================ */

describe('历史主键不再拼 #ep（同剧只留一条）', () => {
  it('shareKeyId 剥离 #ep=N', () => {
    expect(shareKeyId('https://pan.quark.cn/s/abc123def456#ep=4')).toBe('abc123def456');
    expect(shareKeyId('https://pan.quark.cn/s/abc123def456')).toBe('abc123def456');
  });

  it('historyId 对同一分享的不同集返回同一 id', () => {
    const a = historyId({ sourceType: 'quark-share', shareKey: 'https://pan.quark.cn/s/abc123#ep=1' });
    const b = historyId({ sourceType: 'quark-share', shareKey: 'https://pan.quark.cn/s/abc123#ep=2' });
    expect(a).toBe(b);
  });
});

/* ============================================================
   ⑤ 启动迁移：37 条 → 1 条，清洗 Season 1，补 episodeLabel
   ============================================================ */

describe('历史迁移：合并同剧 + 清洗弱标题', () => {
  function seed(userDataDir: string): void {
    const now = Date.now();
    const list = Array.from({ length: 37 }, (_, i) => ({
      id: `quark-share|abc123def456#ep=${i + 1}`,
      title: 'Season 1',
      sourceType: 'quark-share',
      fid: '',
      filePath: '',
      dirFid: '',
      shareKey: 'https://pan.quark.cn/s/abc123def456',
      currentTime: 100 + i,
      duration: 2400,
      percent: 10,
      poster: '',
      updatedAt: now - (37 - i) * 60_000,
      episodeIndex: i,
      episodeName: `凡人修仙传.S01E${String(i + 1).padStart(2, '0')}.mkv`,
    }));
    mkdirSync(join(userDataDir, 'library'), { recursive: true });
    writeFileSync(join(userDataDir, 'library', 'history.json'), JSON.stringify(list), 'utf8');
  }

  it('37 条分集记录合并成 1 条，保留最新进度', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'sb-v467-mig-'));
    try {
      seed(userDataDir);
      const store = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
      const list = store.listHistory();
      expect(list.length).toBe(1);
      const one = list[0]!;
      expect(one.id).toBe('quark-share|abc123def456');
      /* 最后一条（episodeIndex 36）updatedAt 最大 */
      expect(one.currentTime).toBe(100 + 36);
      expect(one.episodeIndex).toBe(36);
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('Season 1 这类弱标题被清洗成真剧名', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'sb-v467-mig2-'));
    try {
      seed(userDataDir);
      const store = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
      const one = store.listHistory()[0]!;
      expect(one.title).toBe('凡人修仙传');
      expect(isWeakTitle(one.title)).toBe(false);
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('补齐 episodeLabel（不是原文件名）', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'sb-v467-mig3-'));
    try {
      seed(userDataDir);
      const store = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
      const one = store.listHistory()[0]!;
      expect(one.episodeLabel).toBe('第 37 集');
      expect(String(one.episodeLabel)).not.toContain('.mkv');
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('迁移落盘（下次启动不再重复合并）', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'sb-v467-mig4-'));
    try {
      seed(userDataDir);
      const s1 = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
      const first = s1.listHistory();
      /** 迁移走的是节流写盘，测试里显式落盘 */
      s1.flushSync();
      const hp = join(userDataDir, 'library', 'history.json');
      expect(existsSync(hp)).toBe(true);
      const raw = JSON.parse(readFileSync(hp, 'utf8')) as unknown[];
      expect(raw.length).toBe(1);
      const s2 = new LibraryStore({ userDataDir, log: () => { /* 静默 */ } });
      expect(s2.listHistory()).toEqual(first);
    } finally {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  it('进度写入不会抹掉集元信息', () => {
    const { store, dir } = mkStore();
    try {
      store.upsertHistory({
        title: '庆余年', sourceType: 'quark-share', fid: '', filePath: '', dirFid: '',
        shareKey: 'https://pan.quark.cn/s/abc999', currentTime: 300, duration: 2400, poster: '',
        id: 'quark-share|abc999', episodeIndex: 4, episodeLabel: '第 5 集',
        episodeName: '庆余年.S02E05.mkv', episodeFid: 'fid-ep5', pwdId: 'abc999',
      });
      /* 进度追踪只写进度（不带集元） */
      store.upsertHistory({
        title: '庆余年', sourceType: 'quark-share', fid: '', filePath: '', dirFid: '',
        shareKey: 'https://pan.quark.cn/s/abc999', currentTime: 900, duration: 2400, poster: '',
        id: 'quark-share|abc999',
      });
      const one = store.listHistory()[0]!;
      expect(one.currentTime).toBe(900);
      expect(one.episodeIndex).toBe(4);
      expect(one.episodeLabel).toBe('第 5 集');
      expect(one.episodeFid).toBe('fid-ep5');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ============================================================
   ⑥ 接线：解析器与记录页/续播都走统一口径
   ============================================================ */

describe('PC 侧接线（源码静态断言）', () => {
  it('分享解析器统一走 pickRealTitle（不再自带 isWeakTitle）', () => {
    const src = read('src/main/quark/share-resolver.ts');
    expect(src).toContain("from '../../shared/episode-titles'");
    expect(src).toContain('pickRealTitle({');
    expect(src).not.toContain('const isWeakTitle = (t: string): boolean =>');
  });

  it('分享浏览自动穿透时弱目录名不当分享标题', () => {
    const svc = read('src/main/quark/service.ts');
    expect(svc).toContain('if (!shareTitle && !isWeakTitle(only.name)) shareTitle = only.name;');
    expect(svc).toContain('pickRealTitle({');
  });

  it('起播时写入真实剧名 + 集元信息', () => {
    const ctrl = read('src/main/playback/playback-controller.ts');
    expect(ctrl).toContain('pickRealTitle({');
    expect(ctrl).toContain('formatEpisodeLabel(');
    expect(ctrl).toContain('episodeFid');
    expect(ctrl).toContain('pdirFid');
    /* 历史主键不再拼 #ep */
    expect(ctrl).not.toContain('#ep=${');
  });

  it('记录行展示集号标签', () => {
    const page = read('src/renderer/app/HistoryPage.tsx');
    expect(page).toContain('data-role="history-ep"');
    expect(page).toContain('h.episodeLabel');
  });

  it('续播携带 pdirFid/episodeFid/episodeIndex', () => {
    const acts = read('src/renderer/app/use-playback-actions.ts');
    expect(acts).toContain('episodeFid: h.episodeFid');
    expect(acts).toContain('episodeName: h.episodeName');
    expect(acts).toContain('h.episodeIndex');
  });

  it('进度追踪透传集元信息', () => {
    const prog = read('src/main/library/progress.ts');
    expect(prog).toContain('episodeLabel');
    expect(prog).toContain('episodeFid');
    expect(prog).toContain('pwdId');
  });
});
