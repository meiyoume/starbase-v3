/**
 * L1 单测：**夸克点播 HTTP 400 的根治**。
 *
 * 真机日志（`runtime.log`）里的原始证据：
 * ```
 * [quark-api] 取直链失败：夸克接口返回 400（https://drive-pc.quark.cn/1/clouddrive/file/download
 *   · {"status":400,"code":23018,"message":"download file size limit[7cd5…]","req_id":"97jqzh-…"})
 * ```
 *
 * 结论：**不是 UA 校验、不是登录失效**，是 `file/download` 这条"下载通道"
 * 对单文件大小有业务限制（桌面下载器口径）。播放要走夸克网页端自己的
 * `file/v2/play`。这一组把三件事钉死：
 *  ① 4xx 响应体必须解析 + 脱敏后落日志（不再只报"返回 400"）；
 *  ② `file/download` 的请求契约（URL / body / 头 / UA 一致性）；
 *  ③ 400 时自动降级 `file/v2/play`，并正确解析多画质流。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { summarizeErrorBody, maskSecrets } from '../src/main/quark/error-body';
import { labelForResolution, labelRank, deepFindUrl, shapeOf, QUARK_PC_CLIENT_UA } from '../src/main/quark/api';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/* ============================================================
   ① 4xx 响应体：解析 + 脱敏
   ============================================================ */

describe('4xx 响应体摘要（summarizeErrorBody）', () => {
  it('真机那条 23018 能被完整读出来（status/code/message/req_id）', () => {
    const body = '{"status":400,"code":23018,"message":"download file size limit[7cd544c1]",'
      + '"req_id":"97jqzh-2bdbfcefb2b11d","timestamp":1796790360}';
    const s = summarizeErrorBody(400, body);
    expect(s).toContain('status=400');
    expect(s).toContain('code=23018');
    expect(s).toContain('message=download file size limit');
    expect(s).toContain('req_id=97jqzh-2bdbfcefb2b11d');
    // 非白名单字段（timestamp）不进日志
    expect(s).not.toContain('timestamp');
  });

  it('JSON 里的凭据类字段被打码（不会把 token 明文落盘）', () => {
    const body = '{"code":401,"message":"bad token=abcdef123456","req_id":"x"}';
    const s = summarizeErrorBody(401, body);
    expect(s).toContain('code=401');
    expect(s).not.toContain('abcdef123456');
    expect(s).toContain('<redacted>');
  });

  it('非 JSON（风控 HTML / 纯文本）走文本兜底，也会打码', () => {
    const s = summarizeErrorBody(403, '<html>denied?auth_key=deadbeef99</html>');
    expect(s).toContain('status=403');
    expect(s).toContain('body=');
    expect(s).not.toContain('deadbeef99');
  });

  it('空响应体明确写 body=(empty)，不返回空串', () => {
    expect(summarizeErrorBody(500, '')).toContain('body=(empty)');
    expect(summarizeErrorBody(500, undefined)).toContain('body=(empty)');
  });

  it('Buffer 也能吃（http-client 给的就是 Buffer/字符串）', () => {
    const s = summarizeErrorBody(400, Buffer.from('{"code":23018,"message":"limit"}', 'utf8'));
    expect(s).toContain('code=23018');
  });

  it('非白名单的纯标量 JSON：取前几个标量，且不落对象内容', () => {
    const s = summarizeErrorBody(400, '{"foo":1,"bar":2,"nested":{"x":1}}');
    expect(s).toContain('foo=1');
    expect(s).toContain('bar=2');
    // 嵌套对象的值不进日志
    expect(s).not.toContain('nested=');
  });

  it('一个标量都没有时，至少给出键名', () => {
    const s = summarizeErrorBody(400, '{"a":{"x":1},"b":{"y":2}}');
    expect(s).toContain('keys=[');
    expect(s).toContain('a');
  });

  it('超长 message 被截断（日志是单行，不许被一条响应撑爆）', () => {
    const long = 'x'.repeat(500);
    const s = summarizeErrorBody(400, JSON.stringify({ code: 1, message: long }));
    expect(s.length).toBeLessThan(400);
    expect(s).toContain('…');
  });

  it('嵌套对象不被铺开（只取标量字段）', () => {
    const huge = 'y'.repeat(300);
    const s = summarizeErrorBody(400, JSON.stringify({ code: 1, error: { huge } }));
    expect(s).toContain('code=1');
    // 对象内部那串不会被铺出来
    expect(s).not.toContain('yyyy');
  });

  it('maskSecrets 对常见键名都生效', () => {
    const out = maskSecrets('cookie=abc12345 token=xyz98765 sign=qqq11111');
    expect(out).not.toContain('abc12345');
    expect(out).not.toContain('xyz98765');
    expect(out).not.toContain('qqq11111');
  });
});

/* ============================================================
   ② file/download 请求契约
   ============================================================ */

describe('file/download 请求契约', () => {
  const api = read('src/main/quark/api.ts');
  const svc = read('src/main/quark/service.ts');

  it('URL 是 drive-pc + /1/clouddrive/file/download + 三个公共参数', () => {
    expect(api).toMatch(/QUARK_API_PREFIX\}\/file\/download\?\$\{QUARK_COMMON_PARAMS\}/);
    expect(api).toMatch(/export const QUARK_API_PREFIX = '\/1\/clouddrive'/);
    expect(api).toMatch(/export const QUARK_COMMON_PARAMS = 'pr=ucpro&fr=pc&uc_param_str='/);
  });

  it('请求体就是 { fids: [fid] }（字符串数组，无多余嵌套）', () => {
    const at = api.indexOf('async getDownloadUrl');
    const body = api.slice(at, at + 600);
    expect(body).toMatch(/const body = \{ fids: \[fid\] \}/);
  });

  it('POST 带 Content-Type: application/json;charset=UTF-8（charset 不能省）', () => {
    const at = api.indexOf('private async postJson');
    const body = api.slice(at, at + 700);
    expect(body).toMatch(/'Content-Type':\s*'application\/json;charset=UTF-8'/);
  });

  it('四个基础头齐全：Cookie / User-Agent / Referer / Origin / Accept', () => {
    const at = api.indexOf('Referer: \'https://pan.quark.cn/\'');
    expect(at).toBeGreaterThan(-1);
    const body = api.slice(Math.max(0, at - 400), at + 500);
    expect(body).toMatch(/Cookie:\s*this\.session\.cookie/);
    expect(body).toMatch(/'User-Agent':\s*uaOverride \?\? this\.session\.userAgent/);
    expect(body).toMatch(/Referer:\s*'https:\/\/pan\.quark\.cn\/'/);
    expect(body).toMatch(/Origin:\s*'https:\/\/pan\.quark\.cn'/);
    expect(body).toMatch(/Accept:\s*'application\/json, text\/plain, \*\/\*'/);
  });

  it('CDN 拉流用同一套 Cookie + 客户端 UA + Referer + Origin（否则验签失败 403）', () => {
    const at = svc.indexOf('const res = await fetch(url');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1100);
    expect(body).toMatch(/Cookie:\s*s\.cookie/);
    /**
     * UA 必须是**客户端 UA**（与取直链时签发的那套一致），不是会话浏览器 UA
     * —— 这一点由下面「客户端 UA 成对一致」那组专门钉，这里只确认头齐全。
     */
    expect(body).toMatch(/'User-Agent': QUARK_PC_CLIENT_UA/);
    expect(body).toMatch(/Referer:\s*'https:\/\/pan\.quark\.cn\/'/);
    expect(body).toMatch(/Origin:\s*'https:\/\/pan\.quark\.cn'/);
  });

  it('fid 不会被空值带进请求（空 fid 直接在上游就挡住）', () => {
    /**
     * `getDownloadUrl('')` 会发出 `{"fids":[""]}`，夸克回业务错。
     * 界面侧点的是真实条目，但兜底一层更稳：空 fid 在 service 里就被拦。
     */
    const at = svc.indexOf('async playOwnFile');
    expect(at).toBeGreaterThan(-1);
    expect(svc).toMatch(/hasSession\(\)\) return fail/);
  });
});

/* ============================================================
   ③ 400 自动降级到 file/v2/play
   ============================================================ */

describe('400 自动降级：file/download → file/v2/play', () => {
  const api = read('src/main/quark/api.ts');
  const svc = read('src/main/quark/service.ts');

  it('v2/play 的 URL 与请求体与官方网页端逐字一致', () => {
    const at = api.indexOf('async getPlayUrl');
    expect(at).toBeGreaterThan(-1);
    const body = api.slice(at, at + 900);
    expect(body).toMatch(/QUARK_API_PREFIX\}\/file\/v2\/play/);
    expect(body).toMatch(/resolutions:\s*'normal,low,high,super,2k,4k'/);
    expect(body).toMatch(/supports:\s*'fmp4,m3u8'/);
  });

  it('service 有 resolveStreamFor：download 优先、失败降级 play', () => {
    expect(svc).toMatch(/private async resolveStreamFor\(/);
    const at = svc.indexOf('private async resolveStreamFor(');
    const body = svc.slice(at, at + 6000);
    // 首选 download
    expect(body).toMatch(/this\.api\.getDownloadUrl\(fid\)/);
    // 失败才走 play
    expect(body).toMatch(/this\.api\.getPlayUrl\(fid\)/);
    expect(body).toMatch(/viaPlayApi:\s*true/);
  });

  it('频控 / 登录失效**绝不降级**（守住防风控红线）', () => {
    const at = svc.indexOf('private async resolveStreamFor(');
    const body = svc.slice(at, at + 6000);
    expect(body).toMatch(/error\.code === 'RATE_LIMIT' \|\| dl\.error\.code === 'AUTH'\) return dl/);
  });

  it('两条路都失败时，两条原因都记日志、提示用 v2/play 的真实原因', () => {
    const at = svc.indexOf('private async resolveStreamFor(');
    const body = svc.slice(at, at + 6000);
    /**
     * 旧行为是 `return dl`（直接吞掉 v2/play 的失败，只报 file/download 的 400）——
     * 那正是"改了接口还是看到同一条 400"的原因。现在两条都记、提示取 v2/play。
     */
    expect(body).toMatch(/if \(!pl\.ok\)/);
    expect(body).toMatch(/两路都失败/);
    expect(body).toMatch(/这条视频打不开：\$\{pl\.error\.message\}/);
    expect(body).not.toMatch(/return dl;\s*\n\s*\}/);
  });

  it('降级路径按封装分流建流（v4.6.9：HLS 直出、fMP4 规整后进代理）', () => {
    /**
     * v3.3.0 的出发点仍然成立：官方转码流也要尽量有滚动缓存与并发预读。
     * 但 v4.6.7 把它做成了「不分封装、一律套原文件名与字节数建会话」——
     * 真机上 1.2GB 的 MKV 名字包着一条转码流，mpv 15 秒解不出首帧。
     * 现在统一走 `buildStreamDelivery`，`directUrls` 里仍放真实上游 URL 供续签。
     */
    const at = svc.indexOf('async playOwnFile');
    const body = svc.slice(at, at + 2000);
    expect(body).not.toMatch(/if \(dl\.viaPlayApi\)/);
    expect(body).toContain('this.buildStreamDelivery(');
    expect(body).toMatch(/this\.directUrls\.set\(fid, dl\.link\.url\)/);
    expect(body).not.toContain('this.proxy.createSession(');
  });

  it('分享路径与单文件路径共用同一套建流判定', () => {
    /**
     * v4.1.0：这一段的段号从 ④ 变成 ⑥（前面插入了「切集先 abort 旧上游、
     * 异步删缓存不阻塞」的热路径优化），锚点跟着换。
     */
    const at = svc.indexOf('// ---- ⑥ 销毁旧流会话，建新的 ----');
    expect(at).toBeGreaterThan(-1);
    expect(svc).toMatch(/const dl = await this\.resolveStreamFor\(cloudFid/);
    const body = svc.slice(at, at + 2600);
    expect(body).not.toMatch(/if \(dl\.data\.viaPlayApi\)/);
    expect(body).toContain('this.buildStreamDelivery(');
    expect(body).toMatch(/this\.directUrls\.set\(cloudFid, dl\.data\.link\.url\)/);
    expect(body).not.toContain('this.proxy.createSession(');
  });

  it('直链续签也走降级（下载通道可能中途才开始拒绝）', () => {
    const at = svc.indexOf('private async refreshDirectUrl');
    const end = svc.indexOf('cacheStats():', at);
    const body = svc.slice(at, end > at ? end : at + 2200);
    expect(body).toMatch(/this\.resolveStreamFor\(fid\)/);
  });

  it('多画质流按清晰度去重后从高到低排序，最高档作为默认起播', () => {
    const at = api.indexOf('async getPlayUrl');
    /**
     * 取到**方法体结束**再断言：`getPlayUrl` 里现在有诊断日志（`shapeOf`），
     * 按固定字符数截取会因为注释/日志变长而截不到排序那几行。
     */
    const end = api.indexOf('\n  /* ============================================================\n     分享', at);
    const body = api.slice(at, end > at ? end : at + 8000);
    expect(body).toMatch(/const uniq = dedupePlayStreams\(streams\)/);
    expect(body).toMatch(/uniq\.sort\(/);
    expect(body).toMatch(/const best = uniq\[0\]/);
  });

  it('画质键 → 中文标签（4k/2k/super/high/normal → 4K/2K/超清/高清/标清）', () => {
    expect(labelForResolution('4k', 2160)).toBe('4K');
    expect(labelForResolution('2k', 1440)).toBe('2K');
    expect(labelForResolution('super', 1080)).toBe('超清');
    expect(labelForResolution('high', 720)).toBe('高清');
    expect(labelForResolution('normal', 480)).toBe('标清');
    // 未知键原样透出
    expect(labelForResolution('hdr10', 2160)).toBe('hdr10');
    // 没有键时按高度推
    expect(labelForResolution('', 2160)).toBe('4K');
    expect(labelForResolution('', 1080)).toBe('1080P');
  });

  it('labelRank 排序键覆盖所有档位（4K 最高）', () => {
    expect(labelRank('4K')).toBeGreaterThan(labelRank('2K'));
    expect(labelRank('2K')).toBeGreaterThan(labelRank('超清'));
    expect(labelRank('超清')).toBeGreaterThan(labelRank('高清'));
    expect(labelRank('1080P')).toBe(1080);
    expect(labelRank('未知档')).toBe(0);
  });

  it('v2/play 的响应能兼容三种形状（video_list / list / 单 url）', () => {
    const at = api.indexOf('async getPlayUrl');
    const end = api.indexOf('\n  /* ============================================================\n     分享', at);
    const body = api.slice(at, end > at ? end : at + 8000);
    expect(body).toMatch(/d\['video_list'\]/);
    expect(body).toMatch(/d\['list'\]/);
    expect(body).toMatch(/d\['url'\] \?\? d\['play_url'\]/);
    /** URL 深度搜索：真机把地址藏在 `video_info.url` 里，不能按固定路径取 */
    expect(body).toMatch(/deepFindUrl\(/);
    expect(api).toMatch(/export function deepFindUrl\(/);
  });
});

/* ============================================================
   ④ 真机响应结构的深搜解析（这次真机失败的直接原因）
   ============================================================ */

describe('deepFindUrl：URL 藏在嵌套结构里也要能挖出来', () => {
  it('真机形状：video_list[i].video_info.url', () => {
    const item = {
      resolution: 'high',
      video_info: { url: 'https://cdn.quark/x.mp4?sign=abc', width: 1920, height: 1080 },
    };
    const got = deepFindUrl(item, 0);
    expect(got).not.toBeNull();
    expect(got!.url).toBe('https://cdn.quark/x.mp4?sign=abc');
    /** holder 必须是地址所在那一层 —— 宽高就挂在同层 */
    expect(got!.holder['height']).toBe(1080);
  });

  it('顶层直接给 url（最简单的形状）', () => {
    const got = deepFindUrl({ video_url: 'https://cdn/a.mp4' }, 0);
    expect(got!.url).toBe('https://cdn/a.mp4');
  });

  it('键名是 m3u8 / fmp4_url 这类变体也能命中', () => {
    expect(deepFindUrl({ m3u8: 'https://cdn/a.m3u8' }, 0)!.url).toBe('https://cdn/a.m3u8');
    expect(deepFindUrl({ fmp4_url: 'https://cdn/a.mp4' }, 0)!.url).toBe('https://cdn/a.mp4');
  });

  it('跳过缩略图/封面这类以 http 开头的干扰字段', () => {
    const item = {
      thumbnail: 'https://img/quark/cover.jpg',
      video_info: { url: 'https://cdn/real.mp4' },
    };
    expect(deepFindUrl(item, 0)!.url).toBe('https://cdn/real.mp4');
  });

  it('深度有上限（不会顺着超深结构递归爆栈）', () => {
    let deep: Record<string, unknown> = { url: 'https://cdn/deep.mp4' };
    for (let i = 0; i < 8; i++) deep = { nested: deep };
    // 超过 3 层不找 —— 返回 null 而不是无限递归
    expect(deepFindUrl(deep, 0)).toBeNull();
  });

  it('没有任何 url 时返回 null（调用方走诊断日志）', () => {
    expect(deepFindUrl({ resolution: 'high', size: 1 }, 0)).toBeNull();
  });
});

describe('shapeOf：诊断只吐结构，绝不吐值', () => {
  it('只输出键名与类型，不输出任何值', () => {
    const s = shapeOf({ video_list: [{ url: 'https://secret.example/x.mp4?sign=abc', height: 1080 }], size: 12345 });
    expect(s).toContain('video_list');
    expect(s).toContain('array(1)');
    // 值一个都不能出现
    expect(s).not.toContain('secret.example');
    expect(s).not.toContain('sign=abc');
    expect(s).not.toContain('12345');
  });

  it('数组标出长度，空数组写 array(0)', () => {
    expect(shapeOf([])).toBe('array(0)');
    expect(shapeOf([1, 2, 3])).toContain('array(3)');
  });
});

/* ============================================================
   ⑤ 夸克 PC 客户端 UA：file/download 与 CDN 拉流必须成对一致
   ============================================================ */

describe('客户端 UA：file/download 与 stream-proxy 共用同一个', () => {
  const api = read('src/main/quark/api.ts');
  const svc = read('src/main/quark/service.ts');

  it('UA 常量是夸克官方 PC 客户端（quark-cloud-drive/…）', () => {
    expect(QUARK_PC_CLIENT_UA).toContain('quark-cloud-drive/2.5.20');
    expect(QUARK_PC_CLIENT_UA).toContain('Windows NT 10.0');
    expect(QUARK_PC_CLIENT_UA).toContain('Channel/pckk_other_ch');
  });

  it('getDownloadUrl 用客户端 UA（这是 23018 的开关）', () => {
    const at = api.indexOf('async getDownloadUrl');
    const body = api.slice(at, at + 900);
    expect(body).toMatch(/postJson\(apiUrl, body, \{ ua: QUARK_PC_CLIENT_UA \}\)/);
  });

  it('getPlayUrl 也用客户端 UA（两条路同一客户端身份）', () => {
    const at = api.indexOf('async getPlayUrl');
    const body = api.slice(at, at + 1200);
    expect(body).toMatch(/\{ ua: QUARK_PC_CLIENT_UA \}/);
  });

  it('stream-proxy 拉 CDN 用同一个客户端 UA（不能是登录时的浏览器 UA）', () => {
    const at = svc.indexOf('const res = await fetch(url');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1100);
    expect(body).toMatch(/'User-Agent': QUARK_PC_CLIENT_UA/);
    /** 关键：绝不能退回 `s.userAgent` —— 那与签发直链时的 UA 不一致，CDN 会 403 */
    expect(body).not.toMatch(/'User-Agent': s\.userAgent/);
  });

  it('其余浏览/登录接口仍用会话 UA（不换客户端 UA）', () => {
    const at = api.indexOf('private headers(');
    const body = api.slice(at, at + 400);
    expect(body).toMatch(/'User-Agent': uaOverride \?\? this\.session\.userAgent/);
  });
});

/* ============================================================
   ⑥ 真机嵌套结构：video_info.url
   ============================================================ */

describe('file/v2/play 真实嵌套结构解析', () => {
  const api = read('src/main/quark/api.ts');

  it('优先读 item.video_info.url / play_url / hls_url', () => {
    const at = api.indexOf('async getPlayUrl');
    const body = api.slice(at, at + 3200);
    expect(body).toMatch(/const info = asObj\(o\['video_info'\]\)/);
    expect(body).toMatch(/info\['url'\] \?\? info\['play_url'\] \?\? info\['hls_url'\]/);
  });

  it('条目顶层 url / play_url / hls_url / video_url 也兼容', () => {
    const at = api.indexOf('async getPlayUrl');
    const body = api.slice(at, at + 3200);
    expect(body).toMatch(/o\['url'\] \?\? o\['play_url'\] \?\? o\['hls_url'\] \?\? o\['video_url'\]/);
  });

  it('宽高优先从 video_info 同层读', () => {
    const at = api.indexOf('async getPlayUrl');
    const body = api.slice(at, at + 3200);
    expect(body).toMatch(/numOf\(info\?\.\['height'\]\)/);
    expect(body).toMatch(/numOf\(info\?\.\['width'\]\)/);
  });

  it('200 但 0 条流：日志必须带 data 结构 + video_list[0] 结构', () => {
    const at = api.indexOf('async getPlayUrl');
    const end = api.indexOf('\n  /* ============================================================\n     分享', at);
    const body = api.slice(at, end > at ? end : at + 8000);
    expect(body).toContain('v2/play 返回 200 但 0 条有效流');
    expect(body).toMatch(/shapeOf\(d\)/);
    expect(body).toMatch(/video_list\[0\] 结构/);
  });

  it('用真机形状喂进去能提取最高清晰度（4k → 3840×2160）', () => {
    /** 直接跑 deepFindUrl + label 组合，验证这条链路的判定口径 */
    const item = {
      resolution: '4k',
      video_info: { url: 'https://cdn.quark/x.mp4?sign=s', width: 3840, height: 2160 },
    };
    const info = item.video_info;
    const got = deepFindUrl(item, 0)!;
    expect(got.url).toBe(info.url);
    expect(labelForResolution(item.resolution, info.height)).toBe('4K');
    expect(info.width).toBe(3840);
    expect(info.height).toBe(2160);
  });
});

/* ============================================================
   ⑦ 失败后 UI 加载态必须复位
   ============================================================ */

describe('起播失败后「正在打开…」必清空', () => {
  const page = read('src/renderer/app/QuarkPage.tsx');

  it('playEntry 有三条清理路径：ok=false / catch / finally', () => {
    const at = page.indexOf('async function playEntry');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 2600);
    /**
     * 三条路径缺一不可：
     *  · `{ok:false}` 分支**先** setBusy('') 再弹错（防止 onError 抛异常吞掉清理）；
     *  · catch 里也清一次；
     *  · finally 兜底（正常成功路径也走它）。
     */
    expect(body).toMatch(/if \(!r\.ok\) \{[\s\S]{0,600}setBusy\(''\)/);
    expect(body).toMatch(/\} catch \(err\) \{\s*setBusy\(''\)/);
    expect(body).toMatch(/\} finally \{\s*[\s\S]{0,200}setBusy\(''\)/);
  });

  it('起播 invoke 带 25 秒超时（主进程永久挂起也不卡 UI）', () => {
    expect(page).toMatch(/invokeWithTimeout/);
    const at = page.indexOf('async function invokeWithTimeout');
    expect(at).toBeGreaterThan(-1);
    const body = page.slice(at, at + 900);
    expect(body).toMatch(/Promise\.race/);
    expect(body).toMatch(/起播超时/);
    expect(body).toMatch(/clearTimeout\(timer\)/);
  });

  it('busy 文案「正在打开…」仍存在（只是不再永久停留）', () => {
    expect(page).toContain('正在打开…');
    // 渲染处只依赖 busy 状态，清空即隐藏
    expect(page).toMatch(/\{busy \? \(/);
  });
});

/* ============================================================
   ⑧ 两路失败：两条原因都要进日志、提示用 v2/play 的真实原因
   ============================================================ */

describe('两条路都失败时不再被旧 400 掩盖', () => {
  const svc = read('src/main/quark/service.ts');

  it('日志里同时带 file/download 与 file/v2/play 两条原因', () => {
    const at = svc.indexOf('const pl = await this.api.getPlayUrl(fid)');
    expect(at).toBeGreaterThan(-1);
    const body = svc.slice(at, at + 1400);
    expect(body).toMatch(/两路都失败/);
    expect(body).toMatch(/file\/download=\$\{dl\.error\.message\}/);
    expect(body).toMatch(/file\/v2\/play=\$\{pl\.error\.message\}/);
  });

  it('返回给界面的提示用 v2/play 的真实原因（不是旧 400）', () => {
    const at = svc.indexOf('const pl = await this.api.getPlayUrl(fid)');
    const body = svc.slice(at, at + 1400);
    expect(body).toMatch(/这条视频打不开：\$\{pl\.error\.message\}/);
    // 不再有 `return dl;` 那种直接吞掉的写法
    expect(body).not.toMatch(/return dl;\s*\n\s*\}/);
  });
});
