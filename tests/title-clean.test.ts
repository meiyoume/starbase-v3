/**
 * **L1 单测：豆瓣标题 → 搜盘关键词清洗**（v3.1.1）。
 *
 * 真机数据来源（v3.1.0 手测）：
 *   · `黑球 La bola negra (2026)` 直接搜 → **0 条**
 *   · 清洗成 `黑球` 后 → 5~30 条
 *   · `懦夫 Coward (2026)` / `花样年华 In the Mood for Love (2000)` 同理
 *
 * 这类"标题里带英文副标题 + 年份括号"的豆瓣条目占绝大多数，
 * 清洗函数错了等于整个搜盘功能对国产片全废 —— 必须钉死在单测里。
 */
import { describe, it, expect } from 'vitest';
import { cleanDoubanTitle, searchKeywordCandidates } from '../src/shared/discover';

describe('cleanDoubanTitle：中英混合 + 年份括号', () => {
  it('中文 + 英文副标题 + 年份括号 → 只剩中文片名', () => {
    expect(cleanDoubanTitle('黑球 La bola negra (2026)')).toBe('黑球');
    expect(cleanDoubanTitle('懦夫 Coward (2026)')).toBe('懦夫');
    expect(cleanDoubanTitle('花样年华 In the Mood for Love (2000)')).toBe('花样年华');
  });

  it('全角括号年份同样剥掉', () => {
    expect(cleanDoubanTitle('流浪地球（2019）')).toBe('流浪地球');
    expect(cleanDoubanTitle('流浪地球2（2023）')).toBe('流浪地球2');
  });

  it('纯中文 + 年份：数字片名不能被误伤', () => {
    expect(cleanDoubanTitle('流浪地球2 (2023)')).toBe('流浪地球2');
    expect(cleanDoubanTitle('沙丘2 (2024)')).toBe('沙丘2');
  });

  it('季数后缀要剥掉（否则公共源按整串匹配命中率极低）', () => {
    expect(cleanDoubanTitle('庆余年 第二季 (2024)')).toBe('庆余年');
    expect(cleanDoubanTitle('权力的游戏 Season 8 (2019)')).toBe('权力的游戏');
    expect(cleanDoubanTitle('怪奇物语 S4 (2022)')).toBe('怪奇物语');
  });

  it('纯英文片名原样保留（不强行截断）', () => {
    expect(cleanDoubanTitle('Oppenheimer')).toBe('Oppenheimer');
    expect(cleanDoubanTitle('In the Mood for Love (2000)')).toBe('In the Mood for Love');
  });

  it('中文后紧跟括注但无空格也能切干净', () => {
    expect(cleanDoubanTitle('三体 Three-Body (2023)')).toBe('三体');
  });

  it('零宽字符 / 多余空白 / 首尾标点都要清掉', () => {
    expect(cleanDoubanTitle('\u200b流浪地球\u200b (2019)')).toBe('流浪地球');
    expect(cleanDoubanTitle('  流浪地球   ')).toBe('流浪地球');
    expect(cleanDoubanTitle('· 流浪地球')).toBe('流浪地球');
  });

  it('空 / 纯空白 / 纯标点不抛异常', () => {
    expect(cleanDoubanTitle('')).toBe('');
    expect(cleanDoubanTitle('   ')).toBe('');
    expect(cleanDoubanTitle('· - —')).toBe('');
  });

  it('连写两层年份括号也要剥干净', () => {
    expect(cleanDoubanTitle('某某 (2024) (2025)')).toBe('某某');
  });
});

describe('searchKeywordCandidates：先清洗、后补搜', () => {
  it('第 1 个候选永远是最干净的片名', () => {
    expect(searchKeywordCandidates('黑球 La bola negra (2026)')[0]).toBe('黑球');
  });

  it('补搜候选里保留完整标题（含英文副标题），供 <3 条时兜底', () => {
    const c = searchKeywordCandidates('花样年华 In the Mood for Love (2000)');
    expect(c[0]).toBe('花样年华');
    expect(c).toContain('花样年华 In the Mood for Love');
    expect(c).toContain('花样年华 In the Mood for Love (2000)');
  });

  it('去重且保序（同一串不重复出现）', () => {
    const c = searchKeywordCandidates('流浪地球');
    expect(c).toEqual(['流浪地球']);
  });

  it('纯英文片名：清洗后与原文相同 → 只有一个候选', () => {
    expect(searchKeywordCandidates('Oppenheimer')).toEqual(['Oppenheimer']);
  });

  it('清洗后为空时不能把空串放进候选（会让上游白跑一次）', () => {
    const c = searchKeywordCandidates('(2024)');
    expect(c.every((x) => x.trim().length > 0)).toBe(true);
    expect(c.length).toBeGreaterThan(0);
  });
});
