/**
 * **上游错误响应体摘要器**（纯函数，零依赖）。
 *
 * 为什么必须有它：真机上 `file/download` 返回 400，旧代码只把
 * `String(res.text).slice(0,160)` 塞进 detail —— 既不可读、又可能把
 * Cookie / token 之类的长串截一半进日志。
 *
 * 现在的口径：
 *  ① 能解析成 JSON 就**只按白名单取** `status` / `code` / `message` / `req_id`，
 *     绝不把整个响应体原样落盘（响应体里可能有签名、路径、分享 token）；
 *  ② 解析不了（HTML 风控页 / 空体 / 纯文本）就取一小段**去掉控制字符**的文本，
 *     并且把看起来像凭据的键值对打码；
 *  ③ 永远给出可读的一句话，绝不返回空串。
 *
 * 真机上这条日志是定位 400 的唯一线索，所以宁可多带几个字段，
 * 也不能再回到「夸克接口返回 400，请稍后再试」这种没法排障的状态。
 */

/** 摘要里允许出现的 JSON 顶层字段（其余一律丢弃） */
const KEEP_KEYS = ['status', 'code', 'message', 'msg', 'req_id', 'request_id', 'error', 'detail'] as const;

/** 响应体里"像凭据"的键名（出现在文本里时要打码） */
const SECRET_KEY_RE = /([\w.-]*(?:cookie|token|sign|auth|key|secret|pass|session)[\w.-]*)\s*[:=]\s*([^\s,;"'}]{4,})/gi;

/** 取前 n 个字符，并压掉换行/制表符（日志是单行） */
function clip(s: string, n: number): string {
  const flat = s.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n) + '…' : flat;
}

/** 文本里疑似凭据的键值对打码（JSON 解析失败时的兜底路径） */
export function maskSecrets(s: string): string {
  return s.replace(SECRET_KEY_RE, '$1=<redacted>');
}

/**
 * **分享已失效**的判定（纯函数，api / 单测共用同一口径）。
 *
 * 真机匿名实测（不带登录态直接打 `sharepage/token`）：
 *   · `code=41012` → 「好友已取消了分享」（HTTP 404，72~80ms 返回）
 *   · `code=41031` → 分享已过期/被删（HTTP 404）
 * 这两种都表示**这条资源本身没了**，界面应自动换下一条；
 * 误判成普通网络错误，用户只会对着同一条死链反复重试。
 *
 * ⚠ 限流（429 / 50003）、登录失效（3100x）、5xx **一律不算**。
 */
export function looksLikeDeadShare(text: string): boolean {
  const s = String(text || '');
  if (/41012|41031|41008|41010|41011/.test(s)) return true;
  /**
   * 裸 404（响应体没带业务码）：路径是对的但分享没了，同样按失效处理。
   * 三种写法都要认：`status=404`（detail 摘要）、`HTTP 404`、
   * `返回 404`（只有 message、没有 detail 时）。
   */
  return /status=404|HTTP 404|返回 404/.test(s);
}

/**
 * **「这个 fid 在云盘里不存在」**（v3.7.0 真机根因，纯函数）。
 *
 * 真机账单（HUANY 续播）：分享解析/转存都成功、拿到了 `f6219324…`，
 * 但 `file/download` 与 `file/v2/play` 双双回
 * `status=404 code=21001 message=file not found [文件已删除: f6219324…]`。
 * 这不是网络问题，是**那个 fid 在云盘里根本不存在**（转存没落地）。
 *
 * 判据（必须同时具备"找不到"语义，避免把普通 404 误判）：
 *   · 业务码 `21001`（夸克 file not found）；
 *   · 或 message 里出现 `file not found` / `文件已删除` / `文件不存在`。
 */
export function isFileNotFound(err: {
  readonly code?: string;
  readonly message?: string;
  readonly detail?: string;
}): boolean {
  const text = `${String(err?.detail ?? '')} ${String(err?.message ?? '')}`;
  if (/\b21001\b/.test(text)) return true;
  return /file not found|文件已删除|文件不存在|no such file/i.test(text);
}

/**
 * **限流 / 过于频繁**（纯函数）。
 *
 * 夸克的频控有几种表现：HTTP 429、业务码 `50003`、message 里带
 * 「频繁 / 太频繁 / too many / rate limit」。这类**必须给"等 X 秒再试"**，
 * 而不是"网络有点问题" 或"分享失效"。
 */
export function isRateLimited(err: {
  readonly code?: string;
  readonly message?: string;
  readonly detail?: string;
}): boolean {
  const text = `${String(err?.detail ?? '')} ${String(err?.message ?? '')}`;
  if (/\b429\b|\b50003\b/.test(text)) return true;
  return /频繁|限流|too many|rate.?limit|请求过快/i.test(text);
}

/**
 * **禁止转存自己的分享**（v5.0.2，纯函数）：
 * 夸克业务码 `41017`（用户禁止转存自己的分享）。绝不盲目重试转存，应直接转入自己网盘原文件直开。
 */
export function isSelfShareSaveError(err: {
  readonly code?: string;
  readonly message?: string;
  readonly detail?: string;
} | null | undefined): boolean {
  const text = `${String(err?.detail ?? '')} ${String(err?.message ?? '')}`;
  if (/\b41017\b/.test(text)) return true;
  return /禁止转存自己|转存自己的分享/.test(text);
}

/**
 * 把一次失败响应的 `status` + `body` 压成一句可落盘的人话。
 *
 * @example
 *   summarizeErrorBody(400, '{"status":400,"code":23018,"message":"download file size limit"}')
 *   // → 'status=400 code=23018 message=download file size limit'
 */
export function summarizeErrorBody(httpStatus: number, body: string | Buffer | undefined): string {
  const text = body === undefined || body === null
    ? ''
    : (Buffer.isBuffer(body) ? body.toString('utf8') : String(body));

  const parts: string[] = [];

  if (text.trim()) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* 不是 JSON，走文本兜底 */ }

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      let picked = 0;
      /** 先按白名单取标量字段（嵌套对象不铺开，可能有很大内容） */
      for (const k of KEEP_KEYS) {
        const v = obj[k];
        if (v === undefined || v === null || v === '') continue;
        if (typeof v === 'object') continue;
        /**
         * 响应体里的 `status` 往往就是 HTTP 状态码本身 —— 与外面那个重复，
         * 跳过它（真机日志里出现过 `status=400 status=400` 这种噪音）。
         */
        if (k === 'status' && String(v) === String(httpStatus)) continue;
        parts.push(`${k}=${clip(maskSecrets(String(v)), 160)}`);
        picked++;
      }
      if (picked === 0) {
        /**
         * 白名单全是对象 / 都没有 → 退一步取**任意标量**顶层字段。
         * 这一层很关键：真机可能回 `{ "error": {...}, "code": 23018 }` 之外
         * 还有别的键名，直接把整个 JSON 落盘既难读又可能带敏感串。
         */
        for (const [k, v] of Object.entries(obj)) {
          if (picked >= 4) break;
          if (v === null || v === undefined || v === '') continue;
          if (typeof v === 'object') continue;
          parts.push(`${k}=${clip(maskSecrets(String(v)), 160)}`);
          picked++;
        }
      }
      if (picked === 0) {
        /** 真的一个标量都没有 —— 至少把键名给出来（不落值） */
        parts.push(`keys=[${Object.keys(obj).slice(0, 10).join(',')}]`);
      }
    } else {
      parts.push(`body=${clip(maskSecrets(text), 180)}`);
    }
  } else {
    parts.push('body=(empty)');
  }

  /** HTTP 状态码永远打头（它是唯一不会缺的信息） */
  return [`status=${httpStatus}`, ...parts].join(' ');
}
