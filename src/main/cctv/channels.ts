/**
 * **央视 18 台 + 精选卫视清单**（纯数据，零副作用）。
 *
 * slug 都是官网 `tv.cctv.com/live/<slug>/` 实际存在的地址 ——
 * 不能凭频道名猜（`cctv9` 是 404，正确是 `cctvjilu`；`cctv14` 也是 404，正确是 `cctvchild`）。
 * 这些 slug 是实测过的，改错会直接 404，界面表现为"点了没反应"。
 */
import type { LiveChannel } from '../../shared/ipc-contract';

interface CctvDef {
  readonly slug: string;
  readonly name: string;
}

/**
 * 央视 18 台（官网直播页 slug）。
 *
 * ⚠ 这批 slug 是**官网真实路径**，不是频道号：
 *   · CCTV-5+  → `cctv5plus`（不是 `cctv5plus` 之外的写法）
 *   · CCTV-9   → `cctvjilu`  （纪实，**不是** `cctv9`）
 *   · CCTV-14  → `cctvchild` （少儿，**不是** `cctv14`）
 *   · CCTV-17  → `cctv17`    （农业农村）
 */
export const CCTV_CHANNELS: readonly CctvDef[] = [
  { slug: 'cctv1', name: 'CCTV-1 综合' },
  { slug: 'cctv2', name: 'CCTV-2 财经' },
  { slug: 'cctv3', name: 'CCTV-3 综艺' },
  { slug: 'cctv4', name: 'CCTV-4 中文国际' },
  { slug: 'cctv5', name: 'CCTV-5 体育' },
  { slug: 'cctv5plus', name: 'CCTV-5+ 体育赛事' },
  { slug: 'cctv6', name: 'CCTV-6 电影' },
  { slug: 'cctv7', name: 'CCTV-7 国防军事' },
  { slug: 'cctv8', name: 'CCTV-8 电视剧' },
  { slug: 'cctvjilu', name: 'CCTV-9 纪录' },
  { slug: 'cctv10', name: 'CCTV-10 科教' },
  { slug: 'cctv11', name: 'CCTV-11 戏曲' },
  { slug: 'cctv12', name: 'CCTV-12 社会与法' },
  { slug: 'cctv13', name: 'CCTV-13 新闻' },
  { slug: 'cctvchild', name: 'CCTV-14 少儿' },
  { slug: 'cctv15', name: 'CCTV-15 音乐' },
  { slug: 'cctv17', name: 'CCTV-17 农业农村' },
  { slug: 'cctv4k', name: 'CCTV-16 奥林匹克' },
];

/** 取台标用的 2 字缩写（`CCTV-5+ 体育赛事` → `C5+`） */
export function channelShort(name: string): string {
  const m = /^CCTV-?(\d+\+?|[A-Za-z]+)/i.exec(name);
  if (m && m[1]) return 'C' + m[1];
  // 卫视：「湖南卫视」→「湖南」
  const s = name.replace(/(卫视|电视台|频道|直播)$/, '').trim();
  return s.slice(0, 2) || name.slice(0, 2);
}

/** 央视 18 台（给界面的 LiveChannel 形态） */
export function cctvChannels(): LiveChannel[] {
  return CCTV_CHANNELS.map((c) => ({
    id: 'cctv:' + c.slug,
    name: c.name,
    kind: 'cctv' as const,
    slug: c.slug,
    group: '央视',
    short: channelShort(c.name),
    available: true,
  }));
}

/* ============================================================
   精选卫视
   ------------------------------------------------------------
   ⚠ **这里只放把自己明确标为「测试/示例」的公开源**，不放任何
   "抓来的资源站地址"：阶段 3 的目标是"能播 + 能自定义"，
   源地址由用户自己在「+ 添加源」里贴（这才是可持续的做法）。
   内置这几条的作用是：第一次打开直播页时界面不是空的，
   并且能让"卫视走 mpv"这条链路在真机上至少有一条可跑通的路径。

   如果这些地址将来失效（HLS 源常见），界面会把频道标成"不可用"并置灰，
   不会让用户对着一个永远转圈的台发呆。
   ============================================================ */

interface SatDef {
  readonly name: string;
  readonly url: string;
}

/**
 * 内置卫视示例源。
 *
 * 用的是公开测试流（Big Buck Bunny / Apple 官方示例 HLS），
 * **它们不是真实电视台**，只是用来验证"卫视 → mpv"这条链路能出画面。
 * 真实卫视请用户用「+ 添加源」贴自己的 m3u。
 */
export const SATELLITE_CHANNELS: readonly SatDef[] = [
  {
    name: '示例频道 · 1080P 测试流',
    url: 'https://devstreaming-cdn.apple.com/videos/streaming/examples/img_bipbop_adv_example_fmp4/master.m3u8',
  },
  {
    name: '示例频道 · HLS 测试流',
    url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8',
  },
];

/** 精选卫视（LiveChannel 形态） */
export function satelliteChannels(): LiveChannel[] {
  return SATELLITE_CHANNELS.map((s, i) => ({
    id: 'sat:' + i,
    name: s.name,
    kind: 'satellite' as const,
    url: s.url,
    group: '精选卫视',
    short: channelShort(s.name),
    available: true,
  }));
}

/** 央视某个 slug 的直播页地址 */
export function cctvLiveUrl(slug: string, template: string): string {
  return template.replace('{slug}', slug);
}
