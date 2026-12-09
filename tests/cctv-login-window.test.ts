/**
 * L1 单测：**央视登录窗口（尺寸 / 居中 / 自动拉起登录框 / 标题）**。
 *
 * 用户实锤：点「登录解锁 1080P」弹出的窗口停在 `tv.cctv.com` 首页
 * （满屏节目海报），而且 520px 太窄 —— 官网右上角的登录入口被挤在
 * 横向滚动条外面，用户根本找不到登录框。
 *
 * 这一组钉死四条：
 *  ① 窗口默认尺寸 **≥ 1000×700**，并**居中于主窗口**；
 *  ② 标题明确写「解锁 1080P + 成功后自动关闭」；
 *  ③ 官方域上 `did-finish-load` 会**自动点开「登录」入口**；
 *  ④ 自动点击的判据保守：只认短文本、只取最内层、只在上半部分、命中即停。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { centerOnMain, autoOpenCctvLogin } from '../src/main/cctv/auth';

const ROOT = join(__dirname, '..');
const src = (): string => readFileSync(join(ROOT, 'src', 'main', 'cctv', 'auth.ts'), 'utf8');

describe('登录窗口尺寸与标题', () => {
  it('默认尺寸 ≥ 1000×700（窄窗会把官网布局切成移动版、藏起登录入口）', () => {
    const s = src();
    const m = /const W = (\d+);\s*\n\s*const H = (\d+);/.exec(s);
    expect(m, '找不到 W/H 常量').toBeTruthy();
    expect(Number(m![1])).toBeGreaterThanOrEqual(1000);
    expect(Number(m![2])).toBeGreaterThanOrEqual(700);
  });

  it('窗口用 W/H + centerOnMain 定位（不是随手写死 520×700）', () => {
    const s = src();
    expect(s).toMatch(/width:\s*W,/);
    expect(s).toMatch(/height:\s*H,/);
    expect(s).toMatch(/centerOnMain\(parent, W, H\)/);
  });

  it('标题写清楚「解锁 1080P」与「成功后自动关闭」', () => {
    const s = src();
    expect(s).toContain('登录央视网以解锁 1080P（登录成功后将自动关闭）');
  });

  it('不再出现旧的 520 宽 / 旧标题', () => {
    const s = src();
    expect(s).not.toMatch(/width:\s*520/);
    expect(s).not.toContain('登录央视（登录成功后会自动关闭这个窗口）');
  });
});

describe('居中算法', () => {
  it('有主窗口时：居中于主窗口', () => {
    const c = centerOnMain({ getBounds: () => ({ x: 100, y: 50, width: 1200, height: 800 }) }, 1000, 720);
    expect(c).toEqual({ x: 200, y: 90 });
  });

  it('主窗口拿不到（null / 抛错）时不崩，返回可用的兜底值', () => {
    expect(() => centerOnMain(null, 1000, 720)).not.toThrow();
    const bad = { getBounds: () => { throw new Error('boom'); } };
    expect(() => centerOnMain(bad, 1000, 720)).not.toThrow();
    const zero = centerOnMain({ getBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }) }, 1000, 720);
    expect(Number.isFinite(zero.x)).toBe(true);
    expect(Number.isFinite(zero.y)).toBe(true);
  });

  it('结果都是整数（setBounds 传小数在部分 DPI 下会被截断出偏移）', () => {
    const c = centerOnMain({ getBounds: () => ({ x: 1, y: 3, width: 1361, height: 861 }) }, 1000, 720);
    expect(Number.isInteger(c.x)).toBe(true);
    expect(Number.isInteger(c.y)).toBe(true);
  });
});

describe('自动拉起官网登录框', () => {
  function fakeWc(result: unknown): { executeJavaScript: (c: string) => Promise<unknown>; code: string[] } {
    const code: string[] = [];
    return {
      executeJavaScript: async (c: string) => { code.push(c); return result; },
      code,
    };
  }

  it('点到就返回 true，并写日志', async () => {
    const wc = fakeWc(true);
    const logs: string[] = [];
    const hit = await autoOpenCctvLogin(wc, (m) => logs.push(m));
    expect(hit).toBe(true);
    expect(logs.join('')).toMatch(/已自动点开官网登录入口/);
    expect(wc.code).toHaveLength(1);
  });

  it('点不到返回 false，并给出"可手动点右上角"的提示', async () => {
    const wc = fakeWc(false);
    const logs: string[] = [];
    const hit = await autoOpenCctvLogin(wc, (m) => logs.push(m));
    expect(hit).toBe(false);
    expect(logs.join('')).toMatch(/没找到官网登录入口/);
  });

  it('executeJavaScript 抛错时不炸，返回 false', async () => {
    const wc = { executeJavaScript: async () => { throw new Error('page gone'); } };
    const logs: string[] = [];
    await expect(autoOpenCctvLogin(wc, (m) => logs.push(m))).resolves.toBe(false);
    expect(logs.join('')).toMatch(/自动点登录入口失败/);
  });

  it('注入脚本的判据保守：短文本白名单 + 最内层 + 上半屏 + 命中即停', async () => {
    const wc = fakeWc(false);
    await autoOpenCctvLogin(wc, () => { /* */ });
    const js = wc.code[0]!;
    // 只认这几个词
    expect(js).toContain("'登录/注册'");
    expect(js).toContain("'立即登录'");
    // 长度门槛
    expect(js).toMatch(/t\.length > 8/);
    // 最内层（父节点的文本等于自己的就跳过父节点）
    expect(js).toMatch(/inner === t/);
    // 只在上半屏找
    expect(js).toMatch(/innerHeight \* 0\.5/);
    // 命中即停
    expect(js).toMatch(/el\.click\(\);\s*\n\s*return true/);
    // 不可见元素不点
    expect(js).toMatch(/r\.width < 8 \|\| r\.height < 8/);
  });

  it('只在官方域上自动点（mock 页 / 第三方页不注入）', () => {
    const s = src();
    /** 用 `did-finish-load'` 这个带引号的事件名切片，避免切到注释里的同名文本 */
    const at = s.indexOf("webContents.on('did-finish-load'");
    expect(at).toBeGreaterThan(-1);
    const block = s.slice(at, at + 900);
    expect(block).toMatch(/cctv\\\.com/);
    expect(block).toMatch(/autoOpenCctvLogin/);
  });
});

describe('登录态回写链路保持畅通', () => {
  it('登录成功仍然自动关窗（finish → win.close）', () => {
    const s = src();
    const at = s.indexOf('const finish = ');
    const body = s.slice(at, at + 500);
    expect(body).toMatch(/win\.close\(\)/);
  });

  it('轮询仍在读 persist:cctv-auth 的 Cookie（登录窗与直播共用同一分区）', () => {
    const s = src();
    expect(s).toMatch(/this\.ses\(\)/);
    expect(s).toMatch(/cookies\.get\(\{\s*domain:\s*'cctv\.com'/);
  });

  it('live-service 在登录成功后仍会重载当前频道并升档', () => {
    const ls = readFileSync(join(ROOT, 'src', 'main', 'cctv', 'live-service.ts'), 'utf8');
    const at = ls.indexOf('async afterLogin');
    expect(at).toBeGreaterThan(-1);
    const body = ls.slice(at, at + 500);
    expect(body).toMatch(/reloadCurrentAndUpgrade/);
  });
});
