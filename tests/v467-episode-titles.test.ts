/**
 * **v4.6.7 剧名与集数规范回归**（双端规则一致的 PC 侧实现）。
 */
import { describe, expect, it } from 'vitest';
import {
  formatEpisodeLabel, isWeakTitle, parseEpisodeNumber, pickRealTitle, splitCrumbs, titleFromFileName,
} from '../src/shared/episode-titles';

describe('v4.6.7 ①：弱目录名黑名单', () => {
  const weak = [
    'Season 1', 'Season01', 'S01', 'S1', '第1季', '第一季',
    '001-176', '1-100', '01-24', '第1-24集',
    '4K', '2160P', '1080P', '国语', '国粤双语', '合集', '全集', '正片', '蓝光原盘',
    'WEB-DL', 'H265', '中字',
  ];
  for (const w of weak) {
    it('弱：' + w, () => {
      expect(isWeakTitle(w)).toBe(true);
    });
  }

  const strong = ['凡人修仙传', 'The Shawshank Redemption', '4K花园', '斗罗大陆 4K', '仙逆（2024）'];
  for (const s of strong) {
    it('强：' + s, () => {
      expect(isWeakTitle(s)).toBe(false);
    });
  }
});

describe('v4.6.7 ②：集号解析', () => {
  it('S01E23 → 季 1 集 23', () => {
    expect(parseEpisodeNumber('凡人修仙传.S01E23.2160p.WEB-DL.H265.mkv')).toEqual({
      season: 1, episode: 23, hasSeason: true,
    });
  });

  it('S02E05 → 季 2 集 5', () => {
    expect(parseEpisodeNumber('Some.Show.S02E05.1080p')).toEqual({ season: 2, episode: 5, hasSeason: true });
  });

  it('E023 → 集 23（无季）', () => {
    expect(parseEpisodeNumber('凡人修仙传.E023.4K.mp4')).toEqual({ season: 0, episode: 23, hasSeason: false });
  });

  it('EP23 → 集 23', () => {
    expect(parseEpisodeNumber('Show EP23 1080p')).toEqual({ season: 0, episode: 23, hasSeason: false });
  });

  it('第23集 / 第23话 → 集 23', () => {
    expect(parseEpisodeNumber('凡人修仙传 第23集.mp4').episode).toBe(23);
    expect(parseEpisodeNumber('凡人修仙传 第23话.mp4').episode).toBe(23);
  });

  it('第二十三集 → 集 23（中文数字）', () => {
    expect(parseEpisodeNumber('凡人修仙传 第二十三集').episode).toBe(23);
  });

  it('开头数字 177 4K.mp4 → 集 177', () => {
    expect(parseEpisodeNumber('177 4K.mp4').episode).toBe(177);
  });

  it('年份不当集号', () => {
    expect(parseEpisodeNumber('Some.Movie.2024.1080p.mkv').episode).toBe(0);
  });

  it('分辨率不当集号', () => {
    expect(parseEpisodeNumber('Show.2160p.mkv').episode).toBe(0);
    expect(parseEpisodeNumber('Show.1080p.mkv').episode).toBe(0);
  });

  it('完全没有数字 → 0', () => {
    expect(parseEpisodeNumber('凡人修仙传.mkv').episode).toBe(0);
  });
});

describe('v4.6.7 ③：集数展示文案', () => {
  it('S01E23 → 第 23 集（单季不加 S 前缀）', () => {
    expect(formatEpisodeLabel('凡人修仙传.S01E23.2160p.WEB-DL.H265.mkv')).toBe('第 23 集');
  });

  it('S02E05 → S02 · 第 5 集', () => {
    expect(formatEpisodeLabel('Show.S02E05.mkv')).toBe('S02 · 第 5 集');
  });

  it('解析不到 → 回退 index + 1', () => {
    expect(formatEpisodeLabel('凡人修仙传.mkv', 4)).toBe('第 5 集');
    expect(formatEpisodeLabel('', 0)).toBe('第 1 集');
  });

  it('绝不把原文件名当展示文案', () => {
    const raw = 'S01E01.2160p.WEB-DL.H265.mkv';
    const label = formatEpisodeLabel(raw, 0);
    expect(label).toBe('第 1 集');
    expect(label).not.toContain('2160p');
  });
});

describe('v4.6.7 ④：真实剧名优先级', () => {
  it('分享标题优先于面包屑', () => {
    expect(pickRealTitle({ shareTitle: '凡人修仙传', crumbs: ['Season 1'], fileName: 'S01E01.mkv' }))
      .toBe('凡人修仙传');
  });

  it('分享标题是弱名 → 用面包屑首个非弱目录', () => {
    expect(pickRealTitle({ shareTitle: 'Season 1', crumbs: ['Season 1', '凡人修仙传'], fileName: 'x.mkv' }))
      .toBe('凡人修仙传');
  });

  it('面包屑全是弱名 → 用文件名去噪', () => {
    expect(pickRealTitle({
      shareTitle: '', crumbs: ['001-176', 'Season 1'], fileName: '凡人修仙传.S01E23.2160p.WEB-DL.H265.mkv',
    })).toBe('凡人修仙传');
  });

  it('全都不可得 → 兜底', () => {
    expect(pickRealTitle({ fallback: '夸克分享' })).toBe('夸克分享');
  });

  it('splitCrumbs 给出外层剧名 + 叶目录', () => {
    expect(splitCrumbs(['凡人修仙传', 'Season 1'])).toEqual({ title: '凡人修仙传', dirName: 'Season 1' });
    expect(splitCrumbs(['001-176'])).toEqual({ title: '', dirName: '001-176' });
  });
});

describe('v4.6.7 ⑤：文件名去噪', () => {
  it('剥掉集号与清晰度', () => {
    expect(titleFromFileName('凡人修仙传.S01E23.2160p.WEB-DL.H265.mkv')).toBe('凡人修仙传');
  });

  it('保留真实片名里的数字', () => {
    expect(titleFromFileName('流浪地球2.mkv')).toBe('流浪地球2');
    expect(titleFromFileName('流浪地球2.2023.1080p.mkv')).toBe('流浪地球2');
  });
});
