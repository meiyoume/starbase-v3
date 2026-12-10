/**
 * **失效分享 → 人话**（v3.1.0 真机数据驱动）。
 *
 * 真机匿名实测（不带任何登录态，直接打 `sharepage/token`）：
 *   40f8aca4508c → HTTP 404 `{"code":41012,"message":"好友已取消了分享"}`
 *   334310e1c46b → HTTP 404 `{"code":41031,...}`
 * 搜盘站点索引里这类死链占比很高（「伟大的长征」前 5 条有 4 条）。
 *
 * 这类失败**必须是 `BAD_INPUT`**：它代表"这条资源本身不行"，
 * 界面据此自动换下一条源；若判成 NETWORK，界面会以为是环境问题而停手，
 * 用户就只能对着一条死链反复点。
 */
import { describe, it, expect } from 'vitest';
import { looksLikeDeadShare, summarizeErrorBody } from '../src/main/quark/error-body';
import { isRealDeadShare, sortPanResources } from '../src/shared/discover';
import type { PanResource } from '../src/shared/discover';

describe('失效分享识别（looksLikeDeadShare）', () => {
  it('41012「好友已取消了分享」→ 死链', () => {
    const body = '{"status":404,"code":41012,"message":"好友已取消了分享","req_id":"9f7tze-2bdd6ace83c875"}';
    expect(looksLikeDeadShare(summarizeErrorBody(404, body))).toBe(true);
  });

  it('41031（分享已过期/被删）→ 死链', () => {
    expect(looksLikeDeadShare('status=404 code=41031')).toBe(true);
  });

  it('裸 404（响应体没业务码）→ 死链', () => {
    expect(looksLikeDeadShare('夸克接口返回 404，请稍后再试')).toBe(true);
    expect(looksLikeDeadShare(summarizeErrorBody(404, ''))).toBe(true);
  });

  it('限流 / 登录失效 / 5xx **绝不能**判成死链（否则会冤枉好资源）', () => {
    expect(looksLikeDeadShare('夸克触发临时频控，请稍后再试（大约等 1 分钟）')).toBe(false);
    expect(looksLikeDeadShare('夸克登录状态已失效，请重新扫码登录 code=31001')).toBe(false);
    expect(looksLikeDeadShare(summarizeErrorBody(502, '{"code":50003,"message":"gateway"}'))).toBe(false);
    expect(looksLikeDeadShare('夸克接口返回的不是合法 JSON，可能被风控拦截了')).toBe(false);
    expect(looksLikeDeadShare('')).toBe(false);
  });

  it('200 的响应体里即使出现 41012 字样也不算（只看失败路径才调用它）', () => {
    /** 只是确认判定函数本身不吞正常数据：调用方保证只在 !ok 时用它 */
    expect(looksLikeDeadShare(summarizeErrorBody(200, '{"code":0,"message":"ok"}'))).toBe(false);
  });
});

/* ============================================================
   isRealDeadShare：**只有真失效才标「已失效」**（v3.1.1 误标修复）
   ============================================================ */

describe('isRealDeadShare：不把「能播的」标成失效', () => {
  it('41012 / 41031 / 裸 404 → 真失效', () => {
    expect(isRealDeadShare({
      code: 'BAD_INPUT',
      message: '这条夸克分享已失效（分享者取消了），换一条再试',
      detail: 'status=404 code=41012 message=好友已取消了分享',
    })).toBe(true);
    expect(isRealDeadShare({ code: 'BAD_INPUT', message: 'x', detail: 'status=404 code=41031' })).toBe(true);
    expect(isRealDeadShare({ code: 'BAD_INPUT', message: '夸克接口返回 404，请稍后再试' })).toBe(true);
  });

  it('**分享里没有可播视频 → 链接是活的，绝不标失效**', () => {
    expect(isRealDeadShare({
      code: 'BAD_INPUT', message: '这个分享里没找到能播的视频，换一条再试',
    })).toBe(false);
    expect(isRealDeadShare({
      code: 'BAD_INPUT', message: '这个分享里只有广告/图片之类，没有能播的视频，换一条再试',
    })).toBe(false);
  });

  it('非 BAD_INPUT 一律不算（限流/登录/网络是环境问题）', () => {
    expect(isRealDeadShare({ code: 'RATE_LIMIT', message: '夸克触发临时频控' })).toBe(false);
    expect(isRealDeadShare({ code: 'AUTH', message: '夸克登录状态已失效' })).toBe(false);
    expect(isRealDeadShare({ code: 'NETWORK', message: '夸克接口返回 502', detail: 'status=502' })).toBe(false);
  });
});

/* ============================================================
   sortPanResources：有效/高清/较新优先，失效沉底
   ============================================================ */

const R = (id: string, badges: string[], date: string): PanResource => ({
  shareId: id, url: 'https://pan.quark.cn/s/' + id, password: '', title: id,
  badges, source: 's', publishedAt: date,
});

describe('sortPanResources：失效沉底 + 高清优先', () => {
  it('已失效的排到最后，哪怕它最新最高清', () => {
    const items = [R('dead', ['原盘', '4K'], '2026-12-01'), R('ok1', [], '2020-01-01')];
    const out = sortPanResources(items, ['dead']);
    expect(out.map((x) => x.shareId)).toEqual(['ok1', 'dead']);
  });

  it('同有效性下按清晰度降序：原盘 > 4K > 蓝光 > 1080P', () => {
    const items = [R('p1080', ['1080P'], '2026-01-01'), R('bd', ['蓝光'], '2026-01-01'),
      R('uhd', ['4K'], '2026-01-01'), R('iso', ['原盘'], '2026-01-01')];
    expect(sortPanResources(items).map((x) => x.shareId)).toEqual(['iso', 'uhd', 'bd', 'p1080']);
  });

  it('同清晰度下按日期倒序（新的在前）', () => {
    const items = [R('old', ['4K'], '2020-01-01'), R('new', ['4K'], '2026-06-01')];
    expect(sortPanResources(items).map((x) => x.shareId)).toEqual(['new', 'old']);
  });

  it('不传 deadIds 时等价于只按清晰度+日期排', () => {
    const items = [R('a', ['720P'], '2026-01-01'), R('b', ['4K'], '2025-01-01')];
    expect(sortPanResources(items).map((x) => x.shareId)).toEqual(['b', 'a']);
  });

  it('不改原数组（纯函数）', () => {
    const items = [R('a', [], '2020-01-01'), R('b', ['4K'], '2026-01-01')];
    const copy = [...items];
    sortPanResources(items);
    expect(items).toEqual(copy);
  });
});
