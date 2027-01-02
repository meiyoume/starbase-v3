/**
 * **夸克网盘 API 客户端**。
 *
 * 所有请求都走阶段 1 的 `RateLimitedHttpClient`：
 *   · 按域限速（同域 ≥1.5s 间隔、单域并发 ≤2）
 *   · 403/418/429 立刻熔断并抛**白话中文**错误，绝不盲目重试
 *   · 离线硬闸：`STARBASE_OFFLINE=1` 时只允许回环（验收期零外网）
 *
 * 请求头三件套必须**整套一致**：`Cookie` / `User-Agent` / `Referer: https://pan.quark.cn/`。
 * 少一样或换一个 UA，夸克的风控就会认为"不是同一个客户端"，
 * 表现为随机的 401/403（关凭据事，非常难查）。
 *
 * 写操作（建目录/转存/删除）额外受 `QUARK_CLOUD_WRITE_GAP_MS(2s)` 节流 ——
 * 云盘写接口是最容易被判定为"脚本行为"的地方。
 */
import { randomUUID } from 'node:crypto';
import type { QuarkAccountStatus, QuarkEntry, QuarkListing } from '../../shared/ipc-contract';
import { QUARK_CLOUD_WRITE_GAP_MS, QUARK_CACHE_DIR_NAME, RATE_LIMIT_STATUSES } from '../../shared/constants';
import { isRateLimited, looksLikeDeadShare, summarizeErrorBody } from './error-body';
import { RateLimitedHttpClient } from '../net/http-client';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import { isSubtitleName, isVideoName } from './share-parser';
import { mergeSetCookies } from './auth';
import { dedupePlayStreams, isHlsUrl } from './play-stream';

/** 夸克 API 基地址（可被测试替换成本地 mock） */
export interface QuarkEndpoint {
  /** 网盘 API 基（默认 https://drive-pc.quark.cn） */
  readonly apiBase: string;
  /** 分享 API 基（默认 https://drive-h.quark.cn） */
  readonly shareBase: string;
  /**
   * **账号信息 API 基**（默认 https://pan.quark.cn）。
   *
   * 账号信息**不在 drive-pc 上**：真实接口是
   * `https://pan.quark.cn/account/info?fr=pc&platform=pc`
   * —— 挂在 drive-pc 的 `/1/clouddrive/account/info` 上会直接 404
   * （runtime.log 里那句「账号信息拿不到: 夸克接口返回 404」就是它）。
   */
  readonly accountBase?: string;
  /**
   * **会员/容量 API 基**（默认 https://drive-pc.quark.cn）。
   *
   * 会员与容量是独立接口：
   * `/1/clouddrive/member?pr=ucpro&fr=pc&fetch_subscribe=true&_ch=home`
   * 旧实现从 account/info 里猜 `member_type` / `used_size`，字段名一变就全空。
   */
  readonly memberBase?: string;
}

export const DEFAULT_ENDPOINT: QuarkEndpoint = {
  apiBase: 'https://drive-pc.quark.cn',
  shareBase: 'https://drive-h.quark.cn',
  accountBase: 'https://pan.quark.cn',
  memberBase: 'https://drive-pc.quark.cn',
};

/**
 * 网盘接口的统一路径前缀（`drive-pc` / `drive-h` 上的接口都挂在这一层下）。
 *
 * ⚠ **不要一刀切给所有接口加这个前缀**：
 *   · `drive-pc.quark.cn`  / `drive-h.quark.cn` → 要 `/1/clouddrive` 前缀；
 *   · `pan.quark.cn/account/info`              → **不要**前缀（加了就 404）。
 * 上一轮把 account/info 也加了前缀，正好踩中这个坑（真机日志实锤）。
 */
export const QUARK_API_PREFIX = '/1/clouddrive';

/** 网盘接口必备参数（缺了会被网关判成非法请求 → 400） */
export const QUARK_COMMON_PARAMS = 'pr=ucpro&fr=pc&uc_param_str=';

/**
 * **夸克官方 PC 客户端的 UA**（`quark-cloud-drive/…`）。
 *
 * 为什么必须有它：`file/download` 对**普通浏览器 UA + 大文件**会直接回
 * `{"code":23018,"message":"download file size limit"}` —— 这是夸克的产品策略
 * （网页端不允许下大文件，必须用桌面客户端），换 cookie / 补参数都绕不过去。
 * 只有带上客户端 UA，这条接口才会把大文件的原画直链发出来。
 *
 * ⚠ **成对使用**：请求 `file/download` 拿直链时用它，
 * 之后 `stream-proxy` 拉那个 `download_url` 时**必须用同一个 UA**
 * （直链签名把 UA 算进去，两者不一致 CDN 会 403）。
 * 其余登录 / 浏览 / 会员接口继续沿用登录时记录的浏览器 UA ——
 * 那些接口换 UA 反而更容易被风控（与扫码登录时的客户端不一致）。
 */
export const QUARK_PC_CLIENT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
  + 'AppleWebKit/537.36 (KHTML, like Gecko) '
  + 'quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 '
  + 'Safari/537.36 Channel/pckk_other_ch';

/** 请求凭据（由 QuarkAuth 提供） */
export interface QuarkSession {
  readonly cookie: string;
  readonly userAgent: string;
}

export interface QuarkApiOptions {
  readonly client: RateLimitedHttpClient;
  readonly endpoint?: QuarkEndpoint;
  readonly log?: (msg: string) => void;
  /** 写操作间隔（测试可调小） */
  readonly writeGapMs?: number;
  /** 注入 sleep（测试用） */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * **Cookie 刷新回调**：每次响应里的 `Set-Cookie` 被吸收后调用。
   *
   * `drive-pc.quark.cn` 会通过 `Set-Cookie` 刷新 `__puus`（直链签名强依赖），
   * 不把它同步回内存与落盘，下一次 `file/download` 就会拿着旧值被判「登录失效」。
   * 由 service 层接上 `QuarkAuth.persist()` 完成落盘。
   */
  readonly onCookieRefresh?: (cookie: string) => void;
}

/** 官方转码清晰度 */
export interface QuarkTranscode {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly url: string;
}

/** 直链信息 */
export interface QuarkDirectLink {
  readonly url: string;
  readonly sizeBytes: number;
  readonly fileName: string;
  readonly md5?: string;
  readonly transcode: readonly QuarkTranscode[];
}

/** 转存结果 */
export interface QuarkSaveResult {
  readonly fid: string;
  readonly name: string;
  readonly dirFid: string;
}

/** 夸克只读交互接口的轻量同域间隔（ms）：避免翻目录/拿直链被 1.5s 硬睡拖成 6 秒，仍受并发与 403/429 熔断保护 */
const QUARK_READ_GAP_MS = 250;

/** 分享 token 与元信息（含标题与分享者昵称，用于文件夹/选集浏览头） */
export interface QuarkShareTokenInfo {
  readonly stoken: string;
  readonly title: string;
  readonly author: string;
}

/** 创建夸克临时分享后的结果 */
export interface QuarkCreatedShare {
  readonly shareId: string;
  readonly pwdId: string;
  readonly shareUrl: string;
  readonly passcode: string;
}

export class QuarkApi {
  private readonly client: RateLimitedHttpClient;
  private readonly endpoint: Required<QuarkEndpoint>;
  private readonly log: (m: string) => void;
  private readonly writeGapMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onCookieRefresh: ((cookie: string) => void) | null;
  private lastWriteAt = 0;
  private session: QuarkSession | null = null;
  /** 最近一次 shareToken 拿到的分享标题与作者（供文件夹选集浏览头显示） */
  private readonly shareMetaByPwd = new Map<string, { title: string; author: string }>();

  constructor(opts: QuarkApiOptions) {
    this.client = opts.client;
    const ep = opts.endpoint ?? DEFAULT_ENDPOINT;
    this.endpoint = {
      apiBase: ep.apiBase,
      shareBase: ep.shareBase,
      accountBase: ep.accountBase ?? DEFAULT_ENDPOINT.accountBase!,
      memberBase: ep.memberBase ?? ep.apiBase,
    };
    this.log = opts.log ?? (() => { /* silent */ });
    this.writeGapMs = opts.writeGapMs ?? QUARK_CLOUD_WRITE_GAP_MS;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onCookieRefresh = opts.onCookieRefresh ?? null;
  }

  setSession(s: QuarkSession | null): void { this.session = s; }
  hasSession(): boolean { return !!this.session; }
  /** 当前登录态 Cookie（转码流直出给 mpv 时随请求头带过去）；未登录为空串 */
  currentCookie(): string { return this.session?.cookie ?? ''; }

  /**
   * **吸收响应里的 `Set-Cookie`**（`__puus` 刷新）。
   *
   * 只做"同名覆盖"，并立刻回调上层落盘 —— 见 `mergeSetCookies` 的说明。
   * 失败绝不影响本次请求（刷新失败下次还能再来）。
   */
  private absorbSetCookies(res: { setCookies?: readonly string[] }): void {
    const s = this.session;
    if (!s || !res.setCookies || res.setCookies.length === 0) return;
    try {
      const merged = mergeSetCookies(s.cookie, res.setCookies);
      if (!merged.changed) return;
      this.session = { cookie: merged.cookie, userAgent: s.userAgent };
      this.log(`[quark-api] 已吸收 ${res.setCookies.length} 条 Set-Cookie（Cookie ${merged.cookie.split(';').length} 项）`);
      try { this.onCookieRefresh?.(merged.cookie); } catch { /* 落盘失败不影响本次请求 */ }
    } catch { /* 解析失败忽略 */ }
  }

  /* ============================================================
     底层请求
     ============================================================ */

  private headers(uaOverride?: string): Record<string, string> {
    if (!this.session) return {};
    return {
      Cookie: this.session.cookie,
      'User-Agent': uaOverride ?? this.session.userAgent,
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      Accept: 'application/json, text/plain, */*',
    };
  }

  /** GET JSON（带风控白名单错误转白眼） */
  private async getJson(url: string, opts: { hostKey?: string; gapMs?: number } = {}): Promise<Result<unknown>> {
    if (!this.session) {
      return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    }
    const r = await this.client.request(url, {
      method: 'GET',
      headers: this.headers(),
      ...(opts.hostKey ? { hostKey: opts.hostKey } : {}),
      ...(opts.gapMs !== undefined ? { gapMs: opts.gapMs } : {}),
    });
    if (!r.ok) return r;
    const res = r.data;
    this.absorbSetCookies(res);
    if (RATE_LIMIT_STATUSES.includes(res.status)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `HTTP ${res.status}`));
    }
    if (res.status === 401) {
      return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录'));
    }
    if (res.status < 200 || res.status >= 300) {
      /**
       * ⚠ **非 401 的 HTTP 错误一律不是"登录失效"**。
       * 400 多半是路径/参数不对，403 是风控，404 是路径错，5xx 是服务端。
       * 把它们映射成 AUTH 会让用户白白重扫一遍，还丢掉真正的排障线索。
       *
       * **非 2xx 必须解析响应体**：真机上 `file/download` 回 400，
       * 响应体里写着 `{"code":23018,"message":"download file size limit"}` ——
       * 只报"返回 400"等于把唯一线索扔了。现在按白名单摘出
       * status/code/message/req_id（`summarizeErrorBody` 会顺带脱敏）。
       */
      const detail = `${url.replace(/\?.*$/, '')} · ${summarizeErrorBody(res.status, res.text)}`;
      return fail(appError('NETWORK', `夸克接口返回 ${res.status}，请稍后再试`, detail));
    }
    let j: unknown;
    try { j = JSON.parse(res.text); }
    catch { return fail(appError('NETWORK', '夸克接口返回的不是合法 JSON，可能被风控拦截了')); }

    // 夸克业务错误码：常见 status/code 非 0
    const obj = j as Record<string, unknown>;
    /**
     * ⚠ **`code` 可能是非数字**（`"ok"` / `null` / 对象 / 根本没有）。
     *
     * `pan.quark.cn/account/info` 的响应在部分版本里是
     * `{"status":"ok","data":{...}}` 这种形状 —— `Number("ok")` 得到 `NaN`，
     * 旧写法 `code !== 0 && code !== 200` 会把**完全正常的响应**判成错误
     * （真机日志：`夸克返回错误：未知错误（code=NaN）`，账号栏因此一直刷新中）。
     *
     * 正确语义：**只有拿到明确的数字错误码才算错误**；
     * 非数字 / 缺失一律当"没有错误码"，按成功处理（字段层再校验数据本身）。
     */
    const rawCode = obj['code'] ?? obj['status'] ?? 0;
    const code = typeof rawCode === 'number' ? rawCode : Number(String(rawCode));
    const codeKnown = Number.isFinite(code);
    const msg = String(obj['message'] ?? obj['msg'] ?? '');
    /**
     * **只在明确是登录失效的业务码上判 AUTH**。
     * 夸克登录失效码是 31001 / 31002 / 31003（历史版本还有 31000）。
     * 绝不能用 `/login|失效/` 去匹配 message —— 那会把
     * 「请先登录后使用该功能」（未登录访客提示）、
     * 「登录已过期请重新登录」之外的任何含"登录"字样的**参数错误**也判成失效。
     */
    if (codeKnown && (code === 31000 || code === 31001 || code === 31002 || code === 31003)) {
      return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录', `code=${code} ${msg}`));
    }
    // 频控业务码
    if (codeKnown && (code === 429 || code === 50003)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${code} ${msg}`));
    }
    if (/频繁|过快|too.?many/i.test(msg)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${codeKnown ? code : '?'} ${msg}`));
    }
    if (codeKnown && code !== 0 && code !== 200) {
      /**
       * 其它业务码（参数错/路径错/风控/无权限）**都不是登录失效**。
       * 说明放进 detail，`rlog` 会脱敏后落盘，排障时要能看到真实 code。
       */
      return fail(appError('NETWORK', `夸克返回错误：${msg || '未知错误'}（code=${code}）`, `code=${code}`));
    }
    return ok(j);
  }

  /**
   * POST JSON。
   *
   * ⚠ **不要在这里无条件套 2 秒写间隔**。
   * 「换 stoken」「取直链」虽然也是 POST，但它们**不写云盘**；
   * 无脑套写间隔会让「粘贴→开播」白等 4~8 秒（真机实测：整条链 20 秒，
   * CDP 都超时了）。写间隔只在真正改云端的地方显式调用 `writeGap()`：
   * 建目录 / 转存 / 删除。
   */
  private async postJson(
    url: string,
    body: Record<string, unknown>,
    opts: { readonly ua?: string; readonly gapMs?: number } = {},
  ): Promise<Result<unknown>> {
    if (!this.session) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const gapMs = opts.gapMs ?? (opts.ua === QUARK_PC_CLIENT_UA ? QUARK_READ_GAP_MS : undefined);
    const r = await this.client.request(url, {
      method: 'POST',
      /**
       * `charset=UTF-8` 不能省：夸克桌面端自己发的是完整 media type，
       * 少了 charset 部分网关会按"非客户端"处理（真机上表现为 400）。
       */
      headers: {
        ...(opts.ua ? this.headers(opts.ua) : this.headers()),
        'Content-Type': 'application/json;charset=UTF-8',
      },
      body: JSON.stringify(body),
      ...(gapMs !== undefined ? { gapMs } : {}),
    });
    if (!r.ok) return r;
    const res = r.data;
    /** 同样要吸收 Set-Cookie —— 转存/直链都属于"会让服务端刷新 __puus"的调用 */
    this.absorbSetCookies(res);
    if (RATE_LIMIT_STATUSES.includes(res.status)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `HTTP ${res.status}`));
    }
    if (res.status === 401) return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录'));
    if (res.status < 200 || res.status >= 300) {
      /** 同上：非 401 的 HTTP 错误不是登录失效；响应体必须解析后脱敏落盘 */
      const detail = `${url.replace(/\?.*$/, '')} · ${summarizeErrorBody(res.status, res.text)}`;
      return fail(appError('NETWORK', `夸克接口返回 ${res.status}，请稍后再试`, detail));
    }
    let j: unknown;
    try { j = JSON.parse(res.text); } catch { return fail(appError('NETWORK', '夸克接口返回的不是合法 JSON')); }
    const obj = j as Record<string, unknown>;
    /** 与 getJson 同一套判据：非数字 code 视为"没有错误码"，不是错误 */
    const rawCode = obj['code'] ?? obj['status'] ?? 0;
    const code = typeof rawCode === 'number' ? rawCode : Number(String(rawCode));
    const codeKnown = Number.isFinite(code);
    const msg = String(obj['message'] ?? obj['msg'] ?? '');
    /** 只有登录失效业务码才判 AUTH（与 getJson 保持同一套判据） */
    if (codeKnown && (code === 31000 || code === 31001 || code === 31002 || code === 31003)) {
      return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录', `code=${code} ${msg}`));
    }
    if (codeKnown && (code === 429 || code === 50003)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${code}`));
    }
    if (/频繁|过快|too.?many/i.test(msg)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${codeKnown ? code : '?'}`));
    }
    if (codeKnown && code !== 0 && code !== 200) {
      return fail(appError('NETWORK', `夸克返回错误：${msg || '未知错误'}（code=${code}）`, `code=${code}`));
    }
    return ok(j);
  }

  /** 写操作节流：距上次写不足 writeGapMs 就等够 */
  private async writeGap(): Promise<void> {
    const now = Date.now();
    const gap = now - this.lastWriteAt;
    if (gap < this.writeGapMs) {
      await this.sleep(this.writeGapMs - gap);
    }
    this.lastWriteAt = Date.now();
  }

  /* ============================================================
     账号
     ============================================================ */

  /**
   * 账号信息（`pan.quark.cn/account/info`）。
   *
   * ⚠ **这条路径不在 `drive-pc` 上，也不带 `/1/clouddrive` 前缀**。
   * 真实接口就是 `https://pan.quark.cn/account/info?fr=pc&platform=pc`；
   * 上一轮给所有 drive-pc 接口统一加前缀时把它一起加了，
   * 结果 `drive-pc.quark.cn/1/clouddrive/account/info` 直接 404
   * —— runtime.log 里的「账号信息拿不到: 夸克接口返回 404」正是它，
   * 进而让 `status()` 一直显示「状态刷新中」。
   */
  async fetchAccountStatus(s: QuarkSession): Promise<QuarkAccountStatus | null> {
    const prev = this.session;
    this.session = s;
    try {
      const url = `${this.endpoint.accountBase}/account/info?fr=pc&platform=pc`;
      const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
      if (!r.ok) {
        this.log('[quark-api] 账号信息拿不到: ' + r.error.message
          + (r.error.detail ? `（${r.error.detail}）` : ''));
        if (r.error.code === 'AUTH') {
          return {
            loggedIn: false,
            nickname: '',
            vip: false,
            usedBytes: -1,
            totalBytes: -1,
            reason: r.error.message || '夸克登录状态已失效，请重新扫码登录',
          };
        }
        return null;
      }
      const d = asObj((r.data as Record<string, unknown>)['data']);
      const flat = r.data as Record<string, unknown>;
      const src = d ?? flat;
      const nick = String(
        src['nickname'] ?? src['nick_name'] ?? src['nickName'] ?? src['member_name'] ?? '',
      );
      if (!nick && !src['member_id'] && !src['uid']) {
        /**
         * **结构诊断**：只打顶层 key 名（不含任何值），
         * 万一真实响应长成我们没预料过的形状，下一次日志里就能直接看到，
         * 不用再靠猜。这是这一轮 400/404/NaN 三次反复之后加的。
         */
        this.log('[quark-api] 账号信息里没有可识别字段，顶层 keys=['
          + Object.keys(flat).slice(0, 12).join(',')
          + '] data keys=['
          + (d ? Object.keys(d).slice(0, 16).join(',') : '-') + ']');
        return null;
      }
      /**
       * 会员与容量**另打 member 接口**（见 `fetchMember`）。
       * account/info 的 member_type / used_size 字段在不同版本里时有时无，
       * 光靠它会让状态栏容量条与 VIP 标记长期是"未知"。
       * 这里先用 account 里的值兜底，`fetchMember` 拿得到就覆盖。
       */
      return {
        loggedIn: true,
        nickname: nick || '夸克用户',
        vip: !!(src['vip'] ?? src['is_vip'] ?? src['vip_info'])
          || String(src['member_type'] ?? '0') !== '0',
        usedBytes: toBytes(src['used_size'] ?? src['usedSpace'] ?? src['total_used']),
        totalBytes: toBytes(src['total_size'] ?? src['totalSpace'] ?? src['total_capacity']),
      };
    } finally {
      this.session = prev;
    }
  }

  /**
   * **会员与容量**（`drive-pc.quark.cn/1/clouddrive/member`）。
   *
   * 与 account/info 是两个独立接口：account 只回答"这是谁"，
   * member 才回答"是不是会员、用了多少容量"。
   * 拿不到就返回 null（界面保持"—"），**绝不因此判定未登录**。
   */
  async fetchMember(): Promise<{ vip: boolean; usedBytes: number; totalBytes: number } | null> {
    if (!this.session) return null;
    const url = `${this.endpoint.memberBase}${QUARK_API_PREFIX}/member`
      + `?${QUARK_COMMON_PARAMS}&fetch_subscribe=true&_ch=home`;
    const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
    if (!r.ok) {
      this.log('[quark-api] 会员信息拿不到: ' + r.error.message
        + (r.error.detail ? `（${r.error.detail}）` : ''));
      return null;
    }
    const d = asObj((r.data as Record<string, unknown>)['data']);
    if (!d) return null;
    /**
     * 真实字段（不同版本会变）：`member_type`（0=普通，>0=会员）、
     * `total_capacity` / `use_capacity`（字节）。
     * 用 `sub` 结构兜一层：部分版本的容量挂在 `data.capacity`。
     */
    const cap = asObj(d['capacity']);
    const vip = String(d['member_type'] ?? '0') !== '0'
      || !!(d['vip'] ?? d['is_vip'] ?? d['vip_info']);
    return {
      vip,
      usedBytes: toBytes(d['use_capacity'] ?? d['used_size'] ?? cap?.['used']),
      totalBytes: toBytes(d['total_capacity'] ?? d['total_size'] ?? cap?.['total']),
    };
  }

  /* ============================================================
     浏览
     ============================================================ */

  /** 列出目录（fid='0' 为「我的网盘」根；支持 >200 集自动分页至最多 5 页 1000 条） */
  async listDir(fid: string): Promise<Result<QuarkEntry[]>> {
    const f = fid || '0';
    const PAGE_SIZE = 200;
    const MAX_PAGES = 5;
    const all: QuarkEntry[] = [];
    const seen = new Set<string>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/file/sort?pr=ucpro&fr=pc&uc_param_str=&pdir_fid=${encodeURIComponent(f)}`
        + `&_page=${page}&_size=${PAGE_SIZE}&_sort=file_type:asc,updated_at:desc`;
      const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
      if (!r.ok) {
        if (page === 1) return r;
        break;
      }
      const d = asObj((r.data as Record<string, unknown>)['data']);
      const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
      const parsed = list.map(toEntry).filter((e): e is QuarkEntry => !!e);
      for (const e of parsed) {
        if (!seen.has(e.fid)) {
          seen.add(e.fid);
          all.push(e);
        }
      }
      if (list.length < PAGE_SIZE) break;
    }
    return ok(all);
  }

  /** 带面包屑的目录列表（需要维护路径栈，由上层传入） */
  async listing(fid: string, crumbs: readonly { fid: string; name: string }[]): Promise<Result<QuarkListing>> {
    const r = await this.listDir(fid);
    if (!r.ok) return r;
    return ok({ fid: fid || '0', crumbs, entries: r.data });
  }

  /** 在自己网盘里搜索 */
  async search(keyword: string): Promise<Result<QuarkEntry[]>> {
    const k = keyword.trim();
    if (!k) return ok([]);
    const url = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/file/search?pr=ucpro&fr=pc&uc_param_str=&q=${encodeURIComponent(k)}&_page=1&_size=100`;
    const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
    /* v5.0.3：网盘搜索保留文件夹条目（方便直达剧集目录），仅过滤无效项 */
    return ok(list.map(toEntry).filter((e): e is QuarkEntry => !!e));
  }

  /* ============================================================
     直链 / 转码
     ============================================================ */

  /**
   * 拿原画直链 + 官方转码清晰度列表。
   *
   * 三件事缺一不可（这就是「点开视频报登录失效」的另外两个原因）：
   *  ① 路径：`drive-pc.quark.cn/1/clouddrive/file/download`；
   *  ② **参数 `pr=ucpro&fr=pc&uc_param_str=`** —— 少了它网关按非法请求处理，
   *     很容易回一个"看起来像登录问题"的错误；
   *  ③ `Referer` 必须是 `https://pan.quark.cn/`（直链签名把它算进去，写错 403）。
   */
  async getDownloadUrl(fid: string): Promise<Result<QuarkDirectLink>> {
    if (!this.session) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const body = { fids: [fid] };
    const apiUrl = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/file/download?${QUARK_COMMON_PARAMS}`;
    /**
     * **必须是客户端 UA**：普通浏览器 UA 请求大文件会被回
     * `code:23018 / download file size limit`（真机实锤）。这是产品策略，
     * 不是参数问题 —— 只有 `quark-cloud-drive/…` 才会拿到原画直链。
     */
    const r = await this.postJson(apiUrl, body, { ua: QUARK_PC_CLIENT_UA });
    if (!r.ok) {
      this.log('[quark-api] 取直链失败：' + r.error.message
        + (r.error.detail ? `（${r.error.detail}）` : ''));
      return r;
    }
    const data = (r.data as Record<string, unknown>)['data'];
    /**
     * **响应形状有两种**（真实夸克会随版本/接口变）：
     *   ① `{ data: { list: [{ download_url }] } }`
     *   ② `{ data: [{ download_url }] }`（直接把数组挂在 data 上）
     * 旧实现只认 ①，遇到 ② 就报「夸克没返回这条视频的下载地址」——
     * 这也是「点视频播不了」的可能成因之一，两种都兼容。
     */
    let first: unknown = null;
    if (Array.isArray(data)) {
      first = (data as unknown[])[0] ?? null;
    } else {
      const d = asObj(data);
      if (d) {
        if (Array.isArray(d['list'])) first = (d['list'] as unknown[])[0] ?? null;
        else if (Array.isArray(d['fids'])) first = (d['fids'] as unknown[])[0] ?? null;
        else if (d['download_url'] || d['downloadUrl']) first = d;
      }
    }
    const o = asObj(first);
    if (!o) {
      this.log('[quark-api] 直链响应里没有可识别条目，data keys=['
        + (Array.isArray(data) ? 'array' : Object.keys(asObj(data) ?? {}).slice(0, 12).join(',')) + ']');
      return fail(appError('NETWORK', '夸克没返回这条视频的下载地址'));
    }
    const url = String(o['download_url'] ?? o['downloadUrl'] ?? o['url'] ?? '');
    if (!url) {
      /**
       * 有些文件（会员专享 / 违规降级）会带 `message` 说明原因，
       * 把它带出来，别只丢一句"地址是空的"。
       */
      const why = String(o['message'] ?? o['msg'] ?? '');
      this.log('[quark-api] 直链为空：keys=[' + Object.keys(o).slice(0, 12).join(',') + ']'
        + (why ? ` message=${why}` : ''));
      return fail(appError('NETWORK',
        why ? `夸克说这条视频不能直接播：${why}` : '夸克返回的下载地址是空的（可能这个文件没权限）'));
    }
    const transcode: QuarkTranscode[] = [];
    const vids = Array.isArray(o['video_list']) ? o['video_list'] as unknown[] : [];
    for (const v of vids) {
      const vv = asObj(v);
      if (!vv) continue;
      const u = String(vv['video_url'] ?? vv['url'] ?? '');
      if (!u) continue;
      const h = Number(vv['height'] ?? vv['resolution_h'] ?? 0) || 0;
      const label = String(vv['label'] ?? vv['resolution'] ?? (h > 0 ? `${h}P` : '转码'));
      transcode.push({
        id: String(vv['video_id'] ?? vv['id'] ?? label),
        label,
        width: Number(vv['width'] ?? 0) || 0,
        height: h,
        url: u,
      });
    }
    return ok({
      url,
      sizeBytes: toBytes(o['size'] ?? o['file_size']),
      fileName: String(o['file_name'] ?? o['fileName'] ?? ''),
      ...(o['md5'] ? { md5: String(o['md5']) } : {}),
      transcode,
    });
  }

  /**
   * **下载一个小文件的原始字节**（v4.2.0：分享包内自带字幕用）。
   *
   * 与视频流不同：字幕只有几十 KB，不需要流代理与滚动缓存，一次性拉完即可。
   * 但仍走同一个 `RateLimitedHttpClient`（按域限并发/间隔、403/429 熔断、
   * `STARBASE_OFFLINE=1` 离线硬闸全部继承）。
   */
  async downloadFileBytes(
    fid: string,
    maxBytes = 16 * 1024 * 1024,
  ): Promise<Result<{ name: string; bytes: Uint8Array }>> {
    const dl = await this.getDownloadUrl(fid);
    if (!dl.ok) return dl;
    const size = dl.data.sizeBytes;
    if (size > maxBytes) return fail(appError('BAD_INPUT', `文件太大（${Math.round(size / 1024)}KB），不像字幕`));
    const headers: Record<string, string> = {
      'User-Agent': QUARK_PC_CLIENT_UA,
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      Accept: '*/*',
    };
    if (this.session?.cookie) headers['Cookie'] = this.session.cookie;
    const r = await this.client.request(dl.data.url, {
      headers,
      /** CDN 域与 API 域分开限流，避免互相拖慢 */
      hostKey: 'quark-cdn',
    });
    if (!r.ok) return fail(r.error);
    this.absorbSetCookies(r.data);
    if (r.data.status !== 200) return fail(appError('NETWORK', `字幕下载返回 ${r.data.status}`));
    if (!r.data.rawBytes.length) return fail(appError('NETWORK', '字幕下载到 0 字节'));
    if (r.data.rawBytes.length > maxBytes) return fail(appError('BAD_INPUT', '字幕文件超过大小上限'));
    return ok({ name: dl.data.fileName || `${fid}.srt`, bytes: r.data.rawBytes });
  }

  /* ============================================================
     官方网页播放接口（`file/download` 的兜底）
     ============================================================ */

  /**
   * **夸克网页端自己的播放接口**：`POST /1/clouddrive/file/v2/play`。
   *
   * 为什么需要它：真机上 `file/download` 会对部分文件回
   * `{"code":23018,"message":"download file size limit"}` —— 那是**下载通道**
   * 的大小限制（桌面客户端下载器用的），跟我们"只想播"没关系。
   * 而夸克网页播放器自己走的是 `file/v2/play`，它没有这条限制，
   * 并且直接回一组带签名的播放流（4K / 2K / 超清 / 高清 / 标清）。
   *
   * 请求体与网页端逐字一致：
   *   `{ fid, resolutions: "normal,low,high,super,2k,4k", supports: "fmp4,m3u8" }`
   *
   * 拿到的是**直连 CDN 的播放地址**（不是我们本地代理的地址）：这条路没有
   * 本地滚动缓存能力，属于降级路径，用 `id` 前缀 `play:` 与缓存路径区分开。
   */
  async getPlayUrl(fid: string): Promise<Result<QuarkDirectLink>> {
    if (!this.session) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const apiUrl = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/file/v2/play`
      + `?${QUARK_COMMON_PARAMS}`;
    const r = await this.postJson(apiUrl, {
      fid,
      resolutions: 'normal,low,high,super,2k,4k',
      supports: 'fmp4,m3u8',
    }, { ua: QUARK_PC_CLIENT_UA });
    if (!r.ok) {
      this.log('[quark-api] v2/play 也失败：' + r.error.message
        + (r.error.detail ? `（${r.error.detail}）` : ''));
      return r;
    }
    const data = (r.data as Record<string, unknown>)['data'];
    const d = asObj(data);
    if (!d) {
      this.log('[quark-api] v2/play 响应没有 data 对象，keys=['
        + Object.keys(asObj(r.data) ?? {}).slice(0, 12).join(',') + ']');
      return fail(appError('NETWORK', '夸克没返回可播放的地址'));
    }

    /**
     * 响应形状（真机实测 + 版本兼容）：
     *   · `data.video_list` 是**播放条目数组**，每项真实长这样：
     *     `{ resolution: '4k', video_info: { url, width, height } }`
     *     —— **URL 不在条目顶层**（真机因此一条流都没解析出来）；
     *   · 也可能 `video_list` 是 `{ '4k': {...}, high: {...} }` 这种对象表；
     *   · 少数版本直接给 `data.url / data.play_url`。
     *
     * 解析顺序（由确定到宽松，逐级兜底）：
     *   ① 条目里的 `video_info.url` / `video_info.play_url`（**真机形状，优先**）；
     *   ② 条目顶层的 `url` / `play_url` / `hls_url`；
     *   ③ 深度搜索（限 3 层，跳过缩略图之类的干扰字段）。
     * 宽高与清晰度**优先从 `video_info` 同层读**，再回退条目顶层。
     */
    const rawList: unknown[] = Array.isArray(d['video_list'])
      ? d['video_list'] as unknown[]
      : Array.isArray(d['list'])
        ? d['list'] as unknown[]
        : asObj(d['video_list'])
          ? Object.entries(d['video_list'] as Record<string, unknown>).map(([k, v]) => ({ __resKey: k, ...(asObj(v) ?? {}) }))
          : [];

    const streams: QuarkTranscode[] = [];
    for (const item of rawList) {
      const o = asObj(item);
      if (!o) continue;
      /** ① `video_info` 是真实承载 url/宽高的那一层 */
      const info = asObj(o['video_info']);
      let url = '';
      if (info) {
        url = String(info['url'] ?? info['play_url'] ?? info['hls_url'] ?? '');
      }
      /** ② 条目顶层 */
      if (!url) url = String(o['url'] ?? o['play_url'] ?? o['hls_url'] ?? o['video_url'] ?? '');
      /** ③ 深度兜底 */
      let holder: Record<string, unknown> = info ?? o;
      if (!url) {
        const found = deepFindUrl(o, 0);
        if (found) { url = found.url; holder = found.holder; }
      }
      if (!url || !/^https?:\/\//i.test(url)) continue;

      const h = numOf(info?.['height']) || numOf(o['height'])
        || numOf(info?.['resolution_h']) || numOf(o['resolution_h'])
        || numOf(holder['height']) || 0;
      const w = numOf(info?.['width']) || numOf(o['width']) || numOf(holder['width']) || 0;
      const resKey = String(o['resolution'] ?? info?.['resolution'] ?? o['__resKey'] ?? o['quality'] ?? '');
      const label = labelForResolution(resKey, h);
      streams.push({
        id: `play:${resKey || h || streams.length}`,
        label,
        width: w,
        height: h,
        url,
      });
    }

    /** 只有单条地址的兜底（`data.url` / `data.play_url` 或 data 里任意一处 http 地址） */
    if (streams.length === 0) {
      const direct = String(d['url'] ?? d['play_url'] ?? '');
      const deep = direct ? { url: direct, holder: d } : deepFindUrl(d, 0);
      if (deep) {
        streams.push({ id: 'play:auto', label: '原画', width: 0, height: 0, url: deep.url });
      }
    }
    if (streams.length === 0) {
      /**
       * **200 但 0 条有效流：必须把真实结构写进日志。**
       * 只打顶层 keys 不够 —— URL 藏在第二层（真机这次就是）时看不出来。
       * `shapeOf` 只输出**键名与类型**，不含任何值，天然不泄密。
       */
      const first = Array.isArray(d['video_list'])
        ? (d['video_list'] as unknown[])[0]
        : undefined;
      this.log('[quark-api] v2/play 返回 200 但 0 条有效流 · data 结构=' + shapeOf(d)
        + ' · video_list='
        + (Array.isArray(d['video_list'])
          ? `array(${(d['video_list'] as unknown[]).length})`
          : typeof d['video_list'])
        + (first !== undefined ? ' · video_list[0] 结构=' + shapeOf(first) : '')
        + (asObj(d['video_info']) ? ' · data.video_info 结构=' + shapeOf(d['video_info']) : ''));
      return fail(appError('NETWORK', '夸克播放接口没有返回可用的视频流'));
    }

    /**
     * **按清晰度去重后从高到低排序**，最高档作为默认起播流。
     * v4.6.9：同一清晰度的 fMP4 与 m3u8 不再互相覆盖（见 pickPlayStream）。
     */
    const uniq = dedupePlayStreams(streams);
    uniq.sort((a, b) => (b.height || labelRank(b.label)) - (a.height || labelRank(a.label)));
    const best = uniq[0];
    if (!best) {
      return fail(appError('NETWORK', '夸克播放接口没有返回可用的视频流'));
    }
    this.log(`[quark-api] v2/play 就绪：${uniq.length} 档清晰度，默认 ${best.label}`
      + `（${uniq.map((s) => s.label).join(' / ')}）· ${isHlsUrl(best.url) ? 'HLS' : 'fMP4'}`);

    return ok({
      url: best.url,
      /**
       * v4.6.9：`data.size` / `data.file_name` 是**原文件**的，对转码流不成立。
       * 旧实现把它们原样带回，起播方便拿 1.2GB 的 MKV 名字与字节数去包一条转码流。
       */
      sizeBytes: 0,
      fileName: '',
      ...(d['md5'] ? { md5: String(d['md5']) } : {}),
      /** 除默认档以外，其余档也进转码列表（供 HUD 切档） */
      transcode: uniq,
    });
  }

  /* ============================================================
     分享
     ============================================================ */

  /** 拿到分享的 stoken（同时缓存标题与作者，供文件夹/选集浏览头使用） */
  async shareToken(pwdId: string, passcode: string): Promise<Result<string>> {
    const body: Record<string, unknown> = { pwd_id: pwdId, passcode: passcode || '' };
    const r = await this.postJson(
      `${this.endpoint.shareBase}/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=`,
      body,
      { gapMs: QUARK_READ_GAP_MS },
    );
    if (!r.ok) {
      const clue = `${String(r.error.detail ?? '')} ${r.error.message}`;
      if (looksLikeDeadShare(clue)) {
        return fail(appError('BAD_INPUT', '这条夸克分享已失效（分享者取消或已过期），换一条再试',
          r.error.detail));
      }
      if (isRateLimited(r.error)) {
        return fail(appError('RATE_LIMIT', '夸克请求太频繁，请等 15 秒再试', r.error.detail));
      }
      return r;
    }
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const st = String(d?.['stoken'] ?? '');
    if (!st) {
      return fail(
        appError('BAD_INPUT',
          passcode
            ? '提取码不对，或这条分享已经失效'
            : '这条分享已经失效（分享者取消或已过期）',
          'sharepage/token 返回 200 但 stoken 为空'),
      );
    }
    const authorObj = asObj(d?.['author']);
    const author = String(authorObj?.['nick_name'] ?? authorObj?.['nickname'] ?? d?.['creator'] ?? '').trim();
    const title = String(d?.['title'] ?? '').trim();
    this.shareMetaByPwd.set(pwdId, { title, author });
    return ok(st);
  }

  /** 读取 shareToken 顺带缓存的分享标题与作者（用于选集浏览弹窗副标题） */
  async shareTokenInfo(pwdId: string, passcode: string): Promise<Result<QuarkShareTokenInfo>> {
    const r = await this.shareToken(pwdId, passcode);
    if (!r.ok) return r;
    const meta = this.shareMetaByPwd.get(pwdId);
    return ok({ stoken: r.data, title: meta?.title ?? '', author: meta?.author ?? '' });
  }

  /** 列出分享里的目录内容 */
  async shareDir(pwdId: string, stoken: string, pdirFid: string, page = 1, size = 200): Promise<Result<QuarkEntry[]>> {
    const url = `${this.endpoint.shareBase}/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc&uc_param_str=`
      + `&pwd_id=${encodeURIComponent(pwdId)}&stoken=${encodeURIComponent(stoken)}`
      + `&pdir_fid=${encodeURIComponent(pdirFid || '0')}&force=0&_page=${page}&_size=${size}`
      + '&_sort=file_type:asc,file_name:asc';
    const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
    return ok(list.map(toEntry).filter((e): e is QuarkEntry => !!e));
  }

  /**
   * 转存到自己的网盘。
   *
   * `toPdirFid` 是目标目录 fid；调用方要保证目录已存在（用 `ensureCacheDir`）。
   */
  async saveShare(input: {
    readonly pwdId: string;
    readonly stoken: string;
    readonly fids: readonly string[];
    readonly toPdirFid: string;
    readonly fidTokenList: readonly { fid: string; share_fid_token: string }[];
  }): Promise<Result<QuarkSaveResult[]>> {
    // 转存是**云盘写**：与建目录/删除共享 2s 写间隔
    await this.writeGap();
    const body = {
      fid_list: input.fids,
      fid_token_list: input.fidTokenList.map((x) => x.share_fid_token),
      to_pdir_fid: input.toPdirFid,
      pwd_id: input.pwdId,
      stoken: input.stoken,
      pdir_fid: '0',
      scene: 'link',
    };
    const r = await this.postJson(`${this.endpoint.shareBase}/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc&uc_param_str=`, body);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    // 异步任务：拿到 task_id 后要轮询
    const taskId = String(d?.['task_id'] ?? '');
    if (taskId) {
      const done = await this.waitSaveTask(taskId);
      if (!done.ok) return done;
      return done;
    }
    const saveAs = asObj(d?.['save_as']);
    const saveAsFids = Array.isArray(saveAs?.['save_as_top_fids'])
      ? (saveAs!['save_as_top_fids'] as unknown[]).map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    if (saveAsFids.length > 0) {
      return ok(saveAsFids.map((fid) => ({
        fid,
        name: '',
        dirFid: input.toPdirFid,
      })));
    }
    const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
    const out: QuarkSaveResult[] = [];
    for (const it of list) {
      const o = asObj(it);
      if (!o) continue;
      out.push({
        fid: String(o['fid'] ?? ''),
        name: String(o['file_name'] ?? o['name'] ?? ''),
        dirFid: String(o['pdir_fid'] ?? input.toPdirFid),
      });
    }
    return ok(out);
  }

  /**
   * 轮询转存任务（异步任务，夸克会返回 task_id）。
   *
   * ⚠ **路径在 `drive-pc` 上，不是 `drive-h`**（v3.1.0 真机血泪）：
   * 旧写法打 `<shareBase>/1/clouddrive/share/sharepage/task/query`，
   * 该路由**根本不存在** —— 匿名实测回 Spring 的
   * `{"status":404,"message":"No message available","error":"Not Found"}`，
   * 与 task_id 无关。于是**每一条**搜盘分享都在"转存成功、只差知道结果"时
   * 报「夸克接口返回 404」，一键直播 100% 失败。
   *
   * 正确路由：`<apiBase>/1/clouddrive/task?task_id=...`
   * （匿名打它回 401 `require login`，说明路由存在、只是要登录态）。
   */
  private async waitSaveTask(taskId: string, maxMs = 30_000): Promise<Result<QuarkSaveResult[]>> {
    const deadline = Date.now() + maxMs;
    // 转存任务的首次轮询要等一下（立刻问通常还是 pending）
    await this.sleep(600);
    while (Date.now() < deadline) {
      const url = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/task?pr=ucpro&fr=pc&uc_param_str=&task_id=${encodeURIComponent(taskId)}`;
      const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
      if (!r.ok) return r;
      const d = asObj((r.data as Record<string, unknown>)['data']);
      const status = Number(d?.['status'] ?? -1);
      /**
       * **结构诊断**（只打 key 名，不带值）：真机上这个接口的
       * `save_as` 形状和文档里不一样，一次日志就能看清，不用再猜。
       */
      if (status === 2) {
        const sa = d!['save_as'];
        const shape = Array.isArray(sa) ? `array[${sa.length}]`
          : sa && typeof sa === 'object' ? `object{${Object.keys(sa as object).slice(0, 8).join(',')}}`
            : String(sa === null ? 'null' : typeof sa);
        this.log('[quark-api] 转存任务完成，data keys=['
          + Object.keys(d ?? {}).slice(0, 14).join(',') + `] · save_as=${shape}`);
      }
      // 2 = 完成
      if (status === 2) {
        /**
         * **`save_as` 是一个对象**（真机实测结构，2026-12）：
         * ```
         * { save_as_select_top_fids: [...], save_as_top_fids: [...],
         *   first_video: {...}, to_pdir_fid: '...', save_as_sum_num, is_pack,
         *   remain_capacity, play_guide }
         * ```
         * 旧实现只认 `Array.isArray(save_as)`，于是**每条**转存都"成功但拿不到 fid"。
         * 这里按可信度依次取：顶层 fids 数组 → first_video → 顶层对象自身。
         */
        const sa = asObj(d!['save_as']);
        const dirFid = String(sa?.['to_pdir_fid'] ?? d!['to_pdir_fid'] ?? '');
        const out: QuarkSaveResult[] = [];
        const pushFid = (fid: unknown, name: unknown): void => {
          const f = String(fid ?? '');
          if (!f) return;
          if (out.some((x) => x.fid === f)) return;
          out.push({ fid: f, name: String(name ?? ''), dirFid });
        };
        for (const key of ['save_as_select_top_fids', 'save_as_top_fids']) {
          const arr = sa?.[key] ?? d![key];
          if (Array.isArray(arr)) for (const x of arr) pushFid(x, '');
        }
        const fv = asObj(sa?.['first_video'] ?? d!['first_video']);
        if (fv) pushFid(fv['fid'] ?? fv['file_id'], fv['file_name'] ?? fv['name']);
        /** 兜底：`save_as` 自己带 fid（部分版本单文件是扁平的） */
        if (sa) pushFid(sa['fid'], sa['file_name'] ?? sa['name']);
        /** 再兜底：数组形状（老版本 / 文档形状） */
        for (const key of ['save_as', 'list', 'save_list']) {
          const arr = d![key];
          if (!Array.isArray(arr)) continue;
          for (const it of arr) {
            const o = asObj(it);
            if (o) pushFid(o['fid'] ?? o['file_id'], o['file_name'] ?? o['name']);
          }
        }
        return ok(out);
      }
      if (status === 3) {   // 失败
        const msg = String(d?.['message'] ?? '');
        if (/space|容量|不足/i.test(msg)) {
          return fail(appError('NETWORK', '你的夸克网盘空间不足，转存失败'));
        }
        return fail(appError('NETWORK', `转存失败：${msg || '未知原因'}`));
      }
      await this.sleep(1200);
    }
    return fail(appError('TIMEOUT', '转存超时了，请稍后再试'));
  }

  /* ============================================================
     目录管理（写操作）
     ============================================================ */

  /** 找目录（按名字，parent 下），找不到返回 null */
  async findDir(parentFid: string, name: string): Promise<Result<QuarkEntry | null>> {
    const r = await this.listDir(parentFid);
    if (!r.ok) return r;
    const hit = r.data.find((e) => e.isDir && e.name === name);
    return ok(hit ?? null);
  }

  /** 建目录（**云盘写**：受 2s 写间隔约束） */
  async mkdir(parentFid: string, name: string): Promise<Result<QuarkEntry>> {
    await this.writeGap();
    const body = { pdir_fid: parentFid || '0', file_name: name, dir_path: '', dir_init_lock: false };
    const r = await this.postJson(`${this.endpoint.apiBase}${QUARK_API_PREFIX}/file?pr=ucpro&fr=pc&uc_param_str=`, body);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const fid = String(d?.['fid'] ?? '');
    if (!fid) return fail(appError('NETWORK', '建目录失败（夸克没返回目录 id）'));
    return ok({
      fid, name, isDir: true, sizeBytes: 0, modifiedAt: Date.now(),
      isVideo: false, isSubtitle: false,
    });
  }

  /** 确保 `/星幕缓存/` 存在，返回其 fid */
  async ensureCacheDir(): Promise<Result<string>> {
    const found = await this.findDir('0', QUARK_CACHE_DIR_NAME);
    if (!found.ok) return found;
    if (found.data) return ok(found.data.fid);
    const made = await this.mkdir('0', QUARK_CACHE_DIR_NAME);
    if (!made.ok) return made;
    return ok(made.data.fid);
  }

  /** 删除文件（**云盘写**：受 2s 写间隔约束；调用方负责白名单校验） */
  async deleteFiles(fids: readonly string[]): Promise<Result<number>> {
    const list = fids.filter(Boolean);
    if (!list.length) return ok(0);
    await this.writeGap();
    const body = { action_type: 2, filelist: list, exclude_fids: [] };
    const r = await this.postJson(`${this.endpoint.apiBase}${QUARK_API_PREFIX}/file/delete?pr=ucpro&fr=pc&uc_param_str=`, body);
    if (!r.ok) return r;
    return ok(list.length);
  }

  /**
   * 为自己网盘里的视频文件创建临时分享链接（v4.6.14 一起看跨账号同步用）。
   *
   * 3 步官方链路：
   *   ① `POST /1/clouddrive/share`（受 2s 云盘写间隔约束，`url_type=1` 免提取码、`expired_type=2` 短期自动过期）
   *   ② 若返回 `task_id`，轮询 `GET /1/clouddrive/task` 直到 `status=2` 拿到 `share_id`
   *   ③ `POST /1/clouddrive/share/password` 拿到最终 `share_url` / `pwd_id` / `passcode`
   */
  async createShare(input: {
    readonly fids: readonly string[];
    readonly title: string;
    readonly urlType?: number;
    readonly expiredType?: number;
  }): Promise<Result<QuarkCreatedShare>> {
    const fidList = input.fids.map((x) => String(x || '').trim()).filter(Boolean);
    if (!fidList.length) return fail(appError('BAD_INPUT', '没有可分享的网盘文件'));
    await this.writeGap();
    const cleanTitle = String(input.title || '').trim().slice(0, 60) || '星幕一起看';
    const body = {
      fid_list: fidList,
      title: cleanTitle,
      url_type: input.urlType ?? 1,
      expired_type: input.expiredType ?? 2,
    };
    const r = await this.postJson(
      `${this.endpoint.apiBase}${QUARK_API_PREFIX}/share?pr=ucpro&fr=pc&uc_param_str=`,
      body,
    );
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    let shareId = extractShareId(d);
    const directPwd = extractPwdId(d);
    const directUrl = String(d?.['share_url'] ?? '').trim();
    if (!shareId && directPwd) {
      return ok({
        shareId: directPwd,
        pwdId: directPwd,
        shareUrl: directUrl || `https://pan.quark.cn/s/${directPwd}`,
        passcode: String(d?.['passcode'] ?? '').trim(),
      });
    }
    const taskId = String(d?.['task_id'] ?? '').trim();
    if (!shareId && taskId) {
      const polled = await this.waitShareTask(taskId);
      if (!polled.ok) return polled;
      shareId = polled.data;
    }
    if (!shareId) {
      this.log('[quark-api] 创建分享未拿到 share_id，data keys=[' + Object.keys(d ?? {}).slice(0, 12).join(',') + ']');
      return fail(appError('NETWORK', '夸克创建临时分享未返回 share_id'));
    }
    const pwRes = await this.postJson(
      `${this.endpoint.apiBase}${QUARK_API_PREFIX}/share/password?pr=ucpro&fr=pc&uc_param_str=`,
      { share_id: shareId },
      { gapMs: QUARK_READ_GAP_MS },
    );
    if (!pwRes.ok) return pwRes;
    const pd = asObj((pwRes.data as Record<string, unknown>)['data']);
    const shareUrl = String(pd?.['share_url'] ?? '').trim();
    const pwdId = extractPwdId(pd);
    const passcode = String(pd?.['passcode'] ?? '').trim();
    if (!pwdId) {
      this.log('[quark-api] share/password 未拿到 pwd_id，data keys=[' + Object.keys(pd ?? {}).slice(0, 12).join(',') + ']');
      return fail(appError('NETWORK', '夸克未返回有效的分享链接'));
    }
    return ok({
      shareId,
      pwdId,
      shareUrl: shareUrl || `https://pan.quark.cn/s/${pwdId}`,
      passcode,
    });
  }

  private async waitShareTask(taskId: string, maxMs = 18_000): Promise<Result<string>> {
    const deadline = Date.now() + maxMs;
    /* v5.1.6：只读任务轮询提速（200ms 首查 + 350ms 复查），冷建临时分享平均提速 ~1s */
    await this.sleep(200);
    let idx = 0;
    while (Date.now() < deadline) {
      const url = `${this.endpoint.apiBase}${QUARK_API_PREFIX}/task?pr=ucpro&fr=pc&uc_param_str=&task_id=${encodeURIComponent(taskId)}&retry_index=${idx++}`;
      const r = await this.getJson(url, { gapMs: QUARK_READ_GAP_MS });
      if (!r.ok) return r;
      const d = asObj((r.data as Record<string, unknown>)['data']);
      const status = Number(d?.['status'] ?? -1);
      if (status === 2) {
        const sid = extractShareId(d);
        if (sid) return ok(sid);
        this.log('[quark-api] 分享任务完成但缺 share_id，data keys=[' + Object.keys(d ?? {}).slice(0, 14).join(',') + ']');
        return fail(appError('NETWORK', '夸克分享任务完成但未返回 share_id'));
      }
      if (status === 3) {
        const msg = String(d?.['message'] ?? '').trim();
        return fail(appError('NETWORK', `该网盘文件无法创建分享：${msg || '可能受版权或内容限制'}`));
      }
      await this.sleep(350);
    }
    return fail(appError('TIMEOUT', '创建临时分享超时'));
  }
}

function extractShareId(d: Record<string, unknown> | null): string {
  if (!d) return '';
  const direct = String(d['share_id'] ?? '').trim();
  if (direct) return direct;
  const shareObj = asObj(d['share']);
  const nested = String(shareObj?.['share_id'] ?? '').trim();
  if (nested) return nested;
  const saveAs = asObj(d['save_as']);
  return String(saveAs?.['share_id'] ?? '').trim();
}

function extractPwdId(d: Record<string, unknown> | null): string {
  if (!d) return '';
  const direct = String(d['pwd_id'] ?? '').trim();
  if (direct) return direct;
  const url = String(d['share_url'] ?? '').trim();
  const m = /pan\.quark\.cn\/s\/([A-Za-z0-9]+)/i.exec(url);
  return m?.[1] || '';
}

/* ============================================================
   工具
   ============================================================ */

/** 把夸克的原始条目转成我们的 QuarkEntry */
export function toEntry(raw: unknown): QuarkEntry | null {
  const o = asObj(raw);
  if (!o) return null;
  const fid = String(o['fid'] ?? '');
  if (!fid) return null;
  const name = String(o['file_name'] ?? o['name'] ?? '');
  const isDir = Number(o['file_type'] ?? 0) === 0 || o['dir'] === true || o['is_dir'] === true;
  const sizeBytes = toBytes(o['size'] ?? o['file_size']);
  const modifiedAt = toMs(o['updated_at'] ?? o['modified_at'] ?? o['l_updated_at']);
  /**
   * `share_fid_token` 必须原样带出来 —— 转存接口的 `fid_token_list`
   * 要的就是它。漏掉会变成"全是空串"，真机上直接转存失败。
   */
  const tok = o['share_fid_token'] ?? o['shareFidToken'];
  const pdirRaw = String(o['pdir_fid'] ?? o['pdirFid'] ?? '').trim();
  const extra = asObj(o['extra']);
  const vinfo = asObj(o['video_info']);
  const thumbRaw = pickHttpUrl(
    o['preview_url'],
    o['big_thumbnail'],
    o['thumbnail'],
    o['thumb'],
    extra?.['preview_url'],
    extra?.['big_thumbnail'],
    extra?.['thumbnail'],
    vinfo?.['thumbnail'],
  );
  const durSec = parseDurationSec(
    o['video_duration'] ?? o['duration'] ?? extra?.['duration'] ?? vinfo?.['duration'],
  );
  return {
    fid,
    ...(pdirRaw ? { pdirFid: pdirRaw } : {}),
    name, isDir, sizeBytes, modifiedAt,
    isVideo: !isDir && isVideoName(name),
    isSubtitle: !isDir && isSubtitleName(name),
    ...(thumbRaw ? { thumbnail: thumbRaw } : {}),
    ...(durSec > 0 ? { durationSec: durSec } : {}),
    ...(typeof tok === 'string' && tok ? { shareFidToken: tok } : {}),
  };
}

function pickHttpUrl(...cands: unknown[]): string {
  for (const c of cands) {
    if (typeof c === 'string') {
      const s = c.trim();
      if (/^https?:\/\//i.test(s)) return s;
    }
  }
  return '';
}

function parseDurationSec(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  /* 夸克部分接口返回毫秒（如 1250400），超过 24 小时视为毫秒并换算为秒 */
  return n > 86_400 ? Math.round(n / 1000) : Math.round(n);
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

function numOf(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 看起来像播放地址的键名（越靠前越优先） */
const URL_KEYS = ['video_url', 'play_url', 'url', 'src', 'backup_url'] as const;

/**
 * **在条目里深度找一个 http(s) 播放地址**（限 3 层）。
 *
 * 为什么不能按固定路径取：真机 `v2/play` 的 `video_list[i]` 把地址藏在
 * `video_info.url` 里，顶层只有 `resolution` —— 按 `item.video_url` 取
 * 结果一条都没有（日志：`v2/play 没有可用流`）。
 *
 * 返回 `{ url, holder }`：`holder` 是地址所在的那一层对象，
 * 宽高/清晰度往往也挂在同一层，后续从这里读比回顶层猜更准。
 */
export function deepFindUrl(
  obj: Record<string, unknown>,
  depth: number,
): { readonly url: string; readonly holder: Record<string, unknown> } | null {
  if (depth > 3) return null;
  /** ① 先按优先键找 */
  for (const k of URL_KEYS) {
    const v = obj[k];
    if (typeof v === 'string' && /^https?:\/\//i.test(v)) return { url: v, holder: obj };
  }
  /** ② 再扫任意字符串值（有些版本键名是 `m3u8` / `fmp4_url` 之类） */
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') continue;
    if (!/^https?:\/\//i.test(v)) continue;
    if (!/url|m3u8|mp4|video|play|src/i.test(k)) continue;
    return { url: v, holder: obj };
  }
  /** ③ 递归进嵌套对象 / 数组元素（跳过明显不是流的字段） */
  for (const [k, v] of Object.entries(obj)) {
    if (/^(thumbnail|cover|poster|image|audio|subtitle|logo)/i.test(k)) continue;
    const nested = Array.isArray(v) ? (v as unknown[])[0] : v;
    const o = asObj(nested);
    if (!o) continue;
    const got = deepFindUrl(o, depth + 1);
    if (got) return got;
  }
  return null;
}

/**
 * **只输出结构（键名 + 类型），不输出任何值** —— 用于"解析不出来"时定位真实形状。
 * 嵌套对象展开一层，数组标出长度。天然不含凭据。
 */
export function shapeOf(v: unknown, depth = 0): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    const first = v[0];
    return first === undefined
      ? 'array(0)'
      : `array(${v.length})<${shapeOf(first, depth + 1)}>`;
  }
  if (typeof v !== 'object') return typeof v;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (depth >= 1) return `{${keys.slice(0, 8).join(',')}${keys.length > 8 ? ',…' : ''}}`;
  return '{' + keys.slice(0, 14).map((k) => `${k}:${shapeOf(o[k], depth + 1)}`).join(', ') + '}';
}

function toBytes(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

function toMs(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 秒级时间戳（夸克有时给秒）→ 毫秒
  return n < 1e12 ? n * 1000 : n;
}

/**
 * `file/v2/play` 的 `resolution` 键 → 中文清晰度标签。
 *
 * 夸克网页播放器的档位键是 `4k / 2k / super / high / normal / low`，
 * 界面上要显示成用户认识的"4K / 2K / 超清 / 高清 / 标清"。
 * 未知键原样透出（有些版本会直接给 `"1080P"` 这种），高度兜底当标签。
 */
export function labelForResolution(key: string, height: number): string {
  const k = key.trim().toLowerCase();
  const map: Record<string, string> = {
    '4k': '4K',
    '2k': '2K',
    super: '超清',
    high: '高清',
    normal: '标清',
    low: '流畅',
  };
  if (map[k]) return map[k]!;
  if (k) return key.trim();
  if (height >= 2000) return '4K';
  if (height >= 1300) return '2K';
  if (height >= 1000) return '1080P';
  if (height >= 700) return '720P';
  return '标清';
}

/** 标签→数值档位（没有 height 时用它排序，保证 4K 在最前） */
export function labelRank(label: string): number {
  const s = label.toUpperCase();
  if (s.includes('4K')) return 2160;
  if (s.includes('2K')) return 1440;
  const m = /(\d{3,4})\s*P/.exec(s);
  if (m) return Number(m[1]);
  if (s.includes('超清')) return 1080;
  if (s.includes('高清')) return 720;
  if (s.includes('标清')) return 480;
  if (s.includes('流畅')) return 360;
  return 0;
}

/** 统一的频控白话提示（界面直接显示这句） */
export function friendlyRateLimit(): string {
  return '夸克触发临时频控，请稍后再试（大约等 1 分钟）';
}

/** 生成一个随机的会话标识（日志/账本用，不含任何凭据） */
export function newSessionId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}
