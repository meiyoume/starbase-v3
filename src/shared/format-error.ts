/**
 * **统一错误文案提取器**（纯函数，可单测）。
 *
 * ⚠⚠ 这是「Toast 里显示 `[object Object] ×2`」的根因修复。
 *
 * 事故现场：夸克点播失败时，渲染层传的是
 * `props.onError({ message: r.error.message, code: r.error.code })` —— 一个**普通对象**；
 * App 里用 `err instanceof Error ? err.message : String(err)` 处理，
 * 而 `String({...})` 的结果就是字面量 `"[object Object]"`。
 * 用户看到的报错不仅没信息量，还连着两条叠在顶上。
 *
 * 现在的规则（按可信度从高到低取），**永远返回人话**：
 *   ① 字符串 → 原样（去掉首尾空白、折叠换行）
 *   ② `Error` → `.message`
 *   ③ 对象 → 依次试 `message` / `error` / `detail` / `reason` / `msg` / `text`
 *      （`error` 本身还可能是对象，所以递归 + 深度上限）
 *   ④ Electron 的 `Result` 形状 `{ ok:false, error:{ message } }` → 走 ③ 的 `error`
 *   ⑤ 其它（数字/布尔/null/数组）→ 兜底中文
 *
 * 另外：**任何情况下都不许返回 `[object Object]`**，最后一道兜底会把它换掉。
 */

const MAX_DEPTH = 4;

/** 对象里优先取的字段（顺序即优先级） */
const MSG_KEYS = ['message', 'error', 'detail', 'reason', 'msg', 'text', 'description'] as const;

function clean(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

function fromObject(obj: Record<string, unknown>, depth: number): string {
  if (depth > MAX_DEPTH) return '';
  for (const k of MSG_KEYS) {
    if (!(k in obj)) continue;
    const v = obj[k];
    if (typeof v === 'string') {
      const t = clean(v);
      if (t && t !== '[object Object]') return t;
      continue;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const t = fromObject(v as Record<string, unknown>, depth + 1);
      if (t) return t;
    }
  }
  return '';
}

/**
 * 把任意抛出物转成一句**可读中文**。
 *
 * @param err 任何东西（Error / Result / 对象 / 字符串 / null）
 * @param fallback 完全提取不出时的兜底文案
 */
export function formatErrorMessage(err: unknown, fallback = '操作失败，请稍后再试'): string {
  // ① 字符串
  if (typeof err === 'string') {
    const t = clean(err);
    return t && t !== '[object Object]' ? t : fallback;
  }
  // ② Error（包括各种子类）
  if (err instanceof Error) {
    const t = clean(err.message || '');
    if (t && t !== '[object Object]') return t;
    // 有些库把细节挂在 name 上（如 `TimeoutError`）
    const n = clean(err.name || '');
    if (n && n !== 'Error' && n !== '[object Object]') return `${n}：${fallback}`;
    return fallback;
  }
  // ③ 对象（含 Electron Result / AppError / 普通 {code,message}）
  if (err && typeof err === 'object') {
    if (Array.isArray(err)) {
      const parts = err
        .slice(0, 3)
        .map((x) => formatErrorMessage(x, ''))
        .filter(Boolean);
      return parts.length ? parts.join('；') : fallback;
    }
    const t = fromObject(err as Record<string, unknown>, 0);
    if (t) return t;
    return fallback;
  }
  // ④ 数字 / 布尔 / null / undefined
  if (typeof err === 'number' && Number.isFinite(err)) return `操作失败（错误码 ${err}）`;
  return fallback;
}

/**
 * 从抛出物里取**错误类别**（`AUTH` / `RATE_LIMIT` / `NETWORK` …）。
 *
 * 这是「登录失效要挂『立即扫码登录』按钮」的判据来源。
 * 旧实现靠正则匹配中文文案——文案一改就失配，而且
 * `{ code, message }` 这种对象上根本没有 `code` 字段（字段名是 `code` 但值是业务码，
 * 不是我们的错误类别），所以必须同时看 `kind` / `code` / `type`。
 */
export function errorKind(err: unknown): string {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth <= MAX_DEPTH; depth++) {
    if (!cur || typeof cur !== 'object' || seen.has(cur)) break;
    seen.add(cur);
    const o = cur as Record<string, unknown>;
    for (const k of ['kind', 'type', 'code'] as const) {
      const v = o[k];
      if (typeof v === 'string' && /^[A-Z_]{3,}$/.test(v)) return v;
    }
    // 往下钻一层：`{ error: { kind } }`
    cur = o['error'];
  }
  return '';
}

/** 是否为「需要重新登录」类错误（决定要不要挂扫码按钮） */
export function isAuthError(err: unknown, message?: string): boolean {
  if (errorKind(err) === 'AUTH') return true;
  const msg = message ?? formatErrorMessage(err, '');
  if (!msg) return false;
  // 中文口径（与 main 侧 api.ts 的文案保持一致）
  if (/登录状态已失效|重新扫码登录|还没登录|登录已过期/.test(msg)) return true;
  // 兜底：AUTH 全大写单词（避免误伤 "author" 之类，用词边界）
  return /\bAUTH\b/.test(msg);
}
