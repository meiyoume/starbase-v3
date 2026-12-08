/**
 * L1 单测：**DIP ↔ 物理像素换算**（多 DPI + 多屏负坐标）。
 *
 * 这组测试挡的是旧项目"全屏后画面缩在左上角"那类 bug：
 * 把 DIP 当物理像素用（或多乘一次 scaleFactor），在 100% 缩放下看不出来，
 * 一到 150%/200% 就整块错位。
 */
import { describe, it, expect } from 'vitest';
import { dipRect, physicalRect, volume, intersectPhysical } from '../src/shared/types';
import {
  dipToPhysical, physicalToDip, displayPhysical, pickDisplayForDip, fullscreenVideoPhysical,
} from '../src/main/win32/geometry';

describe('DIP → 物理像素', () => {
  it('100% 缩放：主窗口在 (0,0)，视频区 (10,20,800x450)', () => {
    const got = dipToPhysical(dipRect(10, 20, 800, 450), { x: 0, y: 0 }, 1);
    expect([got.x, got.y, got.width, got.height]).toEqual([10, 20, 800, 450]);
  });

  it('150% 缩放：同样的 DIP 拿到 1.5 倍物理像素', () => {
    const got = dipToPhysical(dipRect(10, 20, 800, 450), { x: 0, y: 0 }, 1.5);
    expect([got.x, got.y, got.width, got.height]).toEqual([15, 30, 1200, 675]);
  });

  it('200% 缩放 + 主窗口偏移 (100,50)', () => {
    const got = dipToPhysical(dipRect(10, 20, 400, 300), { x: 100, y: 50 }, 2);
    // (100+10)*2=220, (50+20)*2=140
    expect([got.x, got.y, got.width, got.height]).toEqual([220, 140, 800, 600]);
  });

  it('**副屏负坐标**：主窗口在 (-1920,0) 时物理坐标也是负的', () => {
    const got = dipToPhysical(dipRect(0, 0, 800, 600), { x: -1920, y: 0 }, 1);
    expect(got.x).toBe(-1920);
    expect(got.width).toBe(800);
  });

  it('负坐标 + 150% 缩放一起用不出错', () => {
    const got = dipToPhysical(dipRect(8, 8, 400, 200), { x: -1280, y: -200 }, 1.5);
    expect([got.x, got.y]).toEqual([Math.round((-1280 + 8) * 1.5), Math.round((-200 + 8) * 1.5)]);
  });

  it('scaleFactor 传 0/NaN 时退化为 1（不产生 undefined 坐标）', () => {
    for (const bad of [0, NaN, -1, Number.POSITIVE_INFINITY]) {
      const got = dipToPhysical(dipRect(10, 10, 100, 100), { x: 0, y: 0 }, bad);
      expect(Number.isFinite(got.x)).toBe(true);
      expect(got.width).toBeGreaterThan(0);
    }
  });

  it('物理 → DIP 是逆运算（往返一致）', () => {
    const d = dipRect(13, 27, 811, 457);
    const p = dipToPhysical(d, { x: 5, y: 9 }, 1.5);
    const back = physicalToDip(p, 1.5);
    // 反向时窗口偏移已经含在物理坐标里，所以只比宽高
    expect(back.width).toBeCloseTo(d.width, 0);
    expect(back.height).toBeCloseTo(d.height, 0);
  });
});

describe('显示器选择', () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 2, bounds: { x: -1280, y: 0, width: 1280, height: 1024 }, scaleFactor: 1.25 },
  ];

  it('主屏上的矩形选主屏', () => {
    const picked = pickDisplayForDip(dipRect(100, 100, 800, 600), displays);
    expect(picked?.id).toBe(1);
  });

  it('**左侧副屏（负坐标）上的矩形选副屏**', () => {
    const picked = pickDisplayForDip(dipRect(-900, 100, 400, 300), displays);
    expect(picked?.id).toBe(2);
  });

  it('跨屏时选重叠面积更大的那块', () => {
    // 主屏占 100 宽、副屏占 400 宽
    const picked = pickDisplayForDip(dipRect(-400, 100, 500, 300), displays);
    expect(picked?.id).toBe(2);
  });

  it('完全不相交也有兜底（不会返回 null 导致全屏不铺）', () => {
    const picked = pickDisplayForDip(dipRect(99999, 99999, 10, 10), displays);
    expect(picked).not.toBeNull();
  });

  it('空列表返回 null', () => {
    expect(pickDisplayForDip(dipRect(0, 0, 10, 10), [])).toBeNull();
  });
});

describe('真全屏铺满', () => {
  it('**不减任务栏/边框**：整块显示器物理矩形原样返回', () => {
    const d = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 };
    const r = fullscreenVideoPhysical(d);
    expect([r.x, r.y, r.width, r.height]).toEqual([0, 0, 1920, 1080]);
  });

  it('150% 缩放下铺满是 2880x1620（物理），不是 1920x1080', () => {
    const d = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 };
    const r = displayPhysical(d);
    expect([r.width, r.height]).toEqual([2880, 1620]);
  });

  it('副屏负坐标铺满时 x/y 保持负值', () => {
    const d = { id: 2, bounds: { x: -1280, y: 0, width: 1280, height: 1024 }, scaleFactor: 1 };
    const r = displayPhysical(d);
    expect(r.x).toBe(-1280);
  });
});

describe('品牌类型与工具函数', () => {
  it('volume 钳到 0~100 整数', () => {
    expect(volume(-5)).toBe(0);
    expect(volume(105)).toBe(100);
    expect(volume(50.6)).toBe(51);
    expect(volume(NaN)).toBe(100);
  });

  it('**0.9 这种比例值不会被误当成 0~1 音量**（旧 bug：0.9/100=0.009≈静音）', () => {
    // 传 0.9 进 0~100 的构造函数 → 应该是 1，不是 0.009
    expect(volume(0.9)).toBe(1);
    // 真正要静音必须显式传 0
    expect(volume(0)).toBe(0);
  });

  it('physicalRect 对非有限值兜底为 0（不会把 NaN 传给 Win32）', () => {
    const r = physicalRect(NaN, 10, Number.POSITIVE_INFINITY, 100);
    expect(r.x).toBe(0);
    expect(r.width).toBe(0);
  });

  it('intersectPhysical 处理负坐标', () => {
    const a = physicalRect(-100, -100, 200, 200);
    const b = physicalRect(0, 0, 200, 200);
    const r = intersectPhysical(a, b);
    expect(r && [r.x, r.y, r.width, r.height]).toEqual([0, 0, 100, 100]);
  });

  it('不相交返回 null', () => {
    expect(intersectPhysical(physicalRect(0, 0, 10, 10), physicalRect(50, 50, 10, 10))).toBeNull();
  });
});
