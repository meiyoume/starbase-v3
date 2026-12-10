/**
 * L1 单测：**种子文件名 → 干净片名**（v3.2.0「继续观看」卡片用）。
 *
 * 真机问题：继续观看横条直接显示
 * `The.Incredible.Hulk.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.DTS-HD.MA.5.1-FGT`
 * 这种原始种子名，又长又难看。
 */
import { describe, it, expect } from 'vitest';
import { beautifyMediaTitle } from '../src/shared/discover';

describe('beautifyMediaTitle：剥离技术后缀', () => {
  it('典型 4K REMUX 蓝光原盘文件名', () => {
    const r = beautifyMediaTitle('The.Incredible.Hulk.2008.2160p.BluRay.REMUX.DV.HDR.HEVC.DTS-HD.MA.5.1-FGT.mkv');
    expect(r.title).toBe('The Incredible Hulk');
    expect(r.year).toBe(2008);
    expect(r.tag4k).toBe(true);
  });

  it('中文片名 + 年份 + WEB-DL', () => {
    const r = beautifyMediaTitle('流浪地球2.2023.2160p.WEB-DL.H265.10bit.DDP5.1-ZmWeb.mp4');
    expect(r.title).toBe('流浪地球2');
    expect(r.year).toBe(2023);
    expect(r.tag4k).toBe(true);
  });

  it('1080p 不给 4K 标签', () => {
    const r = beautifyMediaTitle('花样年华.In.the.Mood.for.Love.2000.1080p.BluRay.x264.mkv');
    expect(r.title).toBe('花样年华');
    expect(r.year).toBe(2000);
    expect(r.tag4k).toBe(false);
  });

  it('已经干净的片名原样保留', () => {
    const r = beautifyMediaTitle('The Incredible Hulk');
    expect(r.title).toBe('The Incredible Hulk');
    expect(r.year).toBeUndefined();
    expect(r.tag4k).toBe(false);
  });

  it('中文片名之间不留空格', () => {
    const r = beautifyMediaTitle('流 浪 地 球 2160p.mkv');
    expect(r.title).toBe('流浪地球');
    expect(r.tag4k).toBe(true);
  });

  it('方括号压制组被剥掉', () => {
    const r = beautifyMediaTitle('庆余年 第二季 [YYeTs] 2160p.mkv');
    expect(r.title).not.toContain('YYeTs');
    expect(r.tag4k).toBe(true);
  });

  it('空输入安全', () => {
    expect(beautifyMediaTitle('').title).toBe('');
    expect(beautifyMediaTitle('   ').title).toBe('');
    expect(beautifyMediaTitle('').tag4k).toBe(false);
  });

  it('全被切光时回退到清洗后的原串（绝不返回空）', () => {
    const r = beautifyMediaTitle('2160p.mkv');
    expect(r.title.length).toBeGreaterThan(0);
    expect(r.tag4k).toBe(true);
  });
});
