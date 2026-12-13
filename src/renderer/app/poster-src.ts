/**
 * **海报 URL → 自定义协议直出地址**（v4.2.0）。
 *
 * 旧链路把海报代理成 `data:image/...;base64,...` 再塞进 React state：
 * 一张 200KB 的 JPEG 编成 267KB 字符串，一屏 50 张就是十几 MB
 * 在「主进程 → IPC → 渲染进程 → state → img src」之间反复复制。
 *
 * 新链路让 `<img>` 直接指自定义协议，主进程命中缓存后以二进制流返回，
 * Chromium 自己解码 + 走它自己的图片缓存（`immutable`）。
 * 好处是 IPC 上一个字节都不传，`posters` state 也可以不再增长。
 *
 * ⚠⚠ **scheme 必须是 `star://`，不是 `app://`**。
 *
 * 项目注册的自定义协议是 `APP_SCHEME = 'star'`（见 `shared/app-paths.ts`），
 * 主进程的 `protocol.handle(APP_SCHEME, ...)` 只接管 `star://`。
 * 写成 `app://poster` 时会落到 Chromium 的默认 `app:` 处理上 →
 * `fetch` 报 "Failed to fetch"、`<img>` 直接 `onerror`，
 * 而且**看起来像"协议没实现"**（真机诊断踩过一次）。
 *
 * ⚠ **保留 `data:` 原值直通**：调用方若已经拿到 base64（旧缓存/单测注入），
 * 这里原样返回，不强行加工 —— 保证 `discover:posters` 的旧行为仍然可用。
 */
export function posterSrc(u: string | null | undefined): string {
  const s = String(u || '').trim();
  if (!s) return '';
  /** 已经是 data:/blob:/star:/file: 就直接用 */
  if (/^(data:|blob:|star:|file:|https?:)/i.test(s)) return s;
  return `star://poster?u=${encodeURIComponent(s)}`;
}
