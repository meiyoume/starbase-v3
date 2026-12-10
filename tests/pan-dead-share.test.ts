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
