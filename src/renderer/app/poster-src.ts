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
 * ⚠⚠ **绝不能放 `https?:` 直通**（v4.2.2 根治「发现页海报全裂图」）。
 *
 * 旧版 `if (/^(data:|blob:|star:|file:|https?:)/i.test(s)) return s;` 把
 * `https://img1.doubanio.com/...` 原样返回 → `<img src>` 直连豆瓣图床 →
 * 豆瓣防盗链按 Referer 判定：无 Referer 418、错误 Referer 403 →
 * **整面海报墙全裂**（真机截图）。豆瓣图床只认
 * `Referer: https://movie.douban.com/`，而浏览器里发出的请求带的是
 * `star://app/`，必然被拒。所以 http(s) **必须**改写成
 * `star://poster?u=...`，由主进程带正确 Referer 取字节再吐回来。
 */
export function posterSrc(u: string | null | undefined): string {
  const s = String(u || '').trim();
  if (!s) return '';
  /** 本地/已代理出来的地址直接用；**http(s) 不在其列**，必须走主进程 */
  if (/^(data:|blob:|star:|file:)/i.test(s)) return s;
  return `star://poster?u=${encodeURIComponent(s)}`;
}
