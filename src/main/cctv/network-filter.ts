/**
 * **央视页面的网络层清障**（第一层，先于 DOM 手术）。
 *
 * 为什么要网络层先拦一遍：
 *   · 「手机访问」二维码、悬浮工具条、统计脚本都是**独立资源**，
 *     在 DOM 里删掉之前它们已经加载/渲染过一帧，用户会看到闪一下；
 *   · 有些浮层是 iframe（二维码就是个 iframe），DOM 隐藏只能盖住，
 *     里面还在跑脚本、还在占内存。
 * 所以在这里直接不让它们加载。
 *
 * ⚠ **放行清单是硬要求**：鉴权（login/passport/token）、CDM/DRM、
 * 播放核心（hls/dash/player/m3u8/ts/mp4）、央视自己的接口（api/get）——
 * 拦错一个就变成"画面黑着但音频在响"，极难定位。
 *
 * 匹配的是**完整 URL**（不是只看域名），所以`/api/v1/get` 不受
 * `ad`/`stat` 之类宽泛词的影响 —— 关键词都写成带边界的具体形态。
 */
import type { Session } from 'electron';

/**
 * 命中即拦截的资源特征（小写匹配完整 URL）。
 *
 * 每一条都必须**指向一个具体的东西**，不能用 `ad`/`pop` 这种两字母词：
 * 那会把 `upload`/`load`/`player` 一起误杀（旧项目踩过，播放器直接加载不出来）。
 */
const BLOCK_PATTERNS: readonly RegExp[] = [
  /\/qr(?:code)?[\/_.-]/i,                        // 二维码图片/组件
  /qrcode/i,                                       // qrcode.min.js 之类
  /\/sharedownload/i,                              // 「下载客户端」浮条
  /\/float(?:ing)?[-_]?(?:bar|banner|tool)/i,      // 悬浮工具条
  /\/toolbar[-_]?float/i,
  /cctv\.com\/[^/]*\/stat/i,                       // 统计脚本
  /\/statistics?\//i,
  /hm\.baidu\.com|cnzz\.com|google-analytics|googletagmanager/i,
  /\/advert(?:isement)?s?\//i,                     // 广告位资源
  /\/ads?[-_/]?(?:banner|slot|box)/i,
  /\/(?:popup|pop[-_]?up)[-_/.]/i,                 // 弹窗
];

/**
 * **放行清单（优先级最高）**：只要命中这些，无论上面怎么配都放行。
 *
 * 少放行一条的后果：
 *   · 鉴权被拦 → 登录窗永远登不上（表现为"扫码成功但页面还是未登录"）；
 *   · CDM 被拦 → 1080P/蓝光档一选就黑屏（DRM 解密失败）；
 *   · 播放核心被拦 → 有声音没画面，或者干脆转圈。
 */
const ALLOW_PATTERNS: readonly RegExp[] = [
  /login|passport|oauth|sso|token|ticket|auth/i,
  /\/api\//i,                                      // 央视接口（含播放地址、鉴权）
  /cdm|drm|widevine|playready|clearkey|license/i,   // 版权解密
  /player|hls|dash|m3u8|\.ts(\?|$)|\.mp4(\?|$)|\.m4s(\?|$)/i,
  /\.js(\?|$)|\.css(\?|$)|\.html?(\?|$)/i,         // 页面自身的资源（放行，靠 DOM 层清浮层）
];

/** 这个 URL 该不该拦（纯函数，单测直接覆盖） */
export function shouldBlockUrl(url: string): boolean {
  const u = String(url || '');
  if (!u) return false;
  // 非 http(s) 一律不拦（app://、devtools://、data: 等）
  if (!/^https?:/i.test(u)) return false;
  for (const a of ALLOW_PATTERNS) if (a.test(u)) return false;
  for (const b of BLOCK_PATTERNS) if (b.test(u)) return true;
  return false;
}

/**
 * 把过滤器挂到 session 上。
 *
 * 用 `onBeforeRequest` 而不是 `onHeadersReceived`：前者在**请求发出前**就能取消，
 * 后者资源已经下来了（只会省渲染，不省流量、也会闪）。
 */
export function installCctvNetworkFilter(ses: Session, log?: (m: string) => void): () => void {
  const handler = (details: { url: string }, callback: (r: { cancel: boolean }) => void): void => {
    if (shouldBlockUrl(details.url)) {
      log?.('[cctv-net] 拦截：' + details.url.slice(0, 120));
      callback({ cancel: true });
      return;
    }
    callback({ cancel: false });
  };
  try {
    ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, handler);
  } catch (e) {
    log?.('[cctv-net] 挂载过滤器失败：' + (e instanceof Error ? e.message : String(e)));
  }
  return () => {
    try { ses.webRequest.onBeforeRequest(null); } catch { /* */ }
  };
}
