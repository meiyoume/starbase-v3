/**
 * **夸克取流后的交付判定**（v4.6.9）。
 *
 * 真机根因（v4.6.7 回归）：`file/v2/play` 回的是**转码流**（HLS 或 fMP4），
 * 却被当成原 MKV 文件塞进 `StreamProxy` —— 文件名、字节数全是原文件的，
 * 于是 mpv 拿到分辨率却解不出第一帧（`窗口认领守卫超时 15s`）。
 *
 * 三条交付规则：
 *  · `file/download` 的原画直链 → 进本地代理（滚动缓存 + 4 路预读），用原文件名与真实字节数；
 *  · `v2/play` 的 HLS → **绝不进代理**，地址直接交给 mpv，并带上夸克请求头；
 *  · `v2/play` 的 fMP4 → 进代理，但后缀规整为 `.mp4`、总长交给上游 `Content-Range` 探测。
 */
export interface PlayStreamLike {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly url: string;
}

export function isHlsUrl(url: string): boolean {
  return /\.m3u8(\?|$)/i.test(url);
}

/**
 * 每个清晰度只留一条流：**HLS (.m3u8) 优先于 fMP4**（v5.1.1 对齐夸克官方播放器：
 * 4~6 秒微切片直通 mpv 原生 HLS 解复用，零本地大块磁盘代理开销，0.3s 秒开 + 拖动瞬响；
 * 需要无损原盘时在画质菜单一键切「原画（会员直链）」走 4 路本地代理）。
 */
export function dedupePlayStreams(streams: readonly PlayStreamLike[]): PlayStreamLike[] {
  const byId = new Map<string, PlayStreamLike>();
  for (const s of streams) {
    if (!s.url) continue;
    const cur = byId.get(s.id);
    if (!cur || (!isHlsUrl(cur.url) && isHlsUrl(s.url))) byId.set(s.id, s);
  }
  return [...byId.values()];
}

/** 默认起播流：去重后按分辨率最高的一档 */
export function pickPlayStream(streams: readonly PlayStreamLike[]): PlayStreamLike | null {
  const uniq = dedupePlayStreams(streams);
  uniq.sort((a, b) => (b.height || 0) - (a.height || 0));
  return uniq[0] ?? null;
}

/**
 * 转码流直出给 mpv 时必须带的身份：与签发直链时完全一致，否则分片 403。
 * `User-Agent` / `Referer` 由 mpv 引擎拆到原生属性，其余走 `http-header-fields`。
 */
export function buildQuarkStreamHeaders(cookie: string, userAgent: string): { headers: Record<string, string> } {
  const headers: Record<string, string> = {
    'User-Agent': userAgent,
    Referer: 'https://pan.quark.cn/',
  };
  const c = String(cookie ?? '').trim();
  if (c) headers['Cookie'] = c;
  return { headers };
}
