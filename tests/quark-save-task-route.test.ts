/**
 * **L1 单测：转存任务轮询的正确路由**（v3.1.0 真机事故钉死）。
 *
 * 真机事故链（每条搜盘分享 100% 触发）：
 *   `sharepage/save` 成功 → 拿到 `task_id` → 轮询
 *   `<shareBase>/1/clouddrive/share/sharepage/task/query` → **HTTP 404**
 *   → 用户看到「夸克接口返回 404，请稍后再试」，一键直播全灭。
 *
 * 匿名实测证明这个 404 不是"分享失效"也不是"参数错"，而是**路由不存在**：
 *   `drive-h.quark.cn/1/clouddrive/share/sharepage/task/query` → Spring
 *       `{"status":404,"message":"No message available","error":"Not Found"}`
 *   `drive-pc.quark.cn/1/clouddrive/task?task_id=...`           → 401 `require login`
 * 后者回 401 而不是 404，说明**路由存在**、只差登录态 —— 这才是正确路径。
 *
 * 这类"旧路径恰好也返回一个错误码"的问题，只有把 URL 形状钉在单测里才防得住。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

/** 去掉注释行，只留代码（文件里正用注释解释这段历史） */
function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

const api = codeOnly(readFileSync(join(ROOT, 'src', 'main', 'quark', 'api.ts'), 'utf8'));

/** 切出 waitSaveTask 的方法体 */
function waitTaskBody(): string {
  const at = api.indexOf('private async waitSaveTask');
  expect(at, 'waitSaveTask 方法不存在了？').toBeGreaterThan(-1);
  const next = api.indexOf('\n  /* ====', at);
  return api.slice(at, next > at ? next : at + 2000);
}

describe('转存任务轮询路由', () => {
  it('打的是 apiBase（drive-pc）+ /1/clouddrive/task', () => {
    const body = waitTaskBody();
    expect(body).toContain('this.endpoint.apiBase');
    /** 前缀用常量（`QUARK_API_PREFIX`），与全文件其它 drive-pc 接口同一口径 */
    expect(body).toMatch(/QUARK_API_PREFIX\}[^`]*\/task\?|\/1\/clouddrive\/task\?/);
    expect(body).toContain('/task?');
  });

  it('绝不能再用不存在的 sharepage/task/query（真机 404 根源）', () => {
    const body = waitTaskBody();
    expect(body).not.toContain('sharepage/task/query');
    expect(body).not.toContain('sharepage/task');
  });

  it('绝不能再把这个轮询挂到 shareBase（drive-h）上', () => {
    const body = waitTaskBody();
    expect(body).not.toContain('shareBase');
  });

  it('task_id 走 encodeURIComponent（防止上游回带特殊字符）', () => {
    expect(waitTaskBody()).toContain('encodeURIComponent(taskId)');
  });
});
