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
import { RateLimitedHttpClient } from '../net/http-client';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import { isSubtitleName, isVideoName } from './share-parser';

/** 夸克 API 基地址（可被测试替换成本地 mock） */
export interface QuarkEndpoint {
  /** 网盘 API 基（默认 https://drive-pc.quark.cn） */
  readonly apiBase: string;
  /** 分享 API 基（默认 https://drive-h.quark.cn） */
  readonly shareBase: string;
}

export const DEFAULT_ENDPOINT: QuarkEndpoint = {
  apiBase: 'https://drive-pc.quark.cn',
  shareBase: 'https://drive-h.quark.cn',
};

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

export class QuarkApi {
  private readonly client: RateLimitedHttpClient;
  private readonly endpoint: QuarkEndpoint;
  private readonly log: (m: string) => void;
  private readonly writeGapMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastWriteAt = 0;
  private session: QuarkSession | null = null;

  constructor(opts: QuarkApiOptions) {
    this.client = opts.client;
    this.endpoint = opts.endpoint ?? DEFAULT_ENDPOINT;
    this.log = opts.log ?? (() => { /* silent */ });
    this.writeGapMs = opts.writeGapMs ?? QUARK_CLOUD_WRITE_GAP_MS;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  setSession(s: QuarkSession | null): void { this.session = s; }
  hasSession(): boolean { return !!this.session; }

  /* ============================================================
     底层请求
     ============================================================ */

  private headers(): Record<string, string> {
    if (!this.session) return {};
    return {
      Cookie: this.session.cookie,
      'User-Agent': this.session.userAgent,
      Referer: 'https://pan.quark.cn/',
      Origin: 'https://pan.quark.cn',
      Accept: 'application/json, text/plain, */*',
    };
  }

  /** GET JSON（带风控白名单错误转白眼） */
  private async getJson(url: string, hostKey?: string): Promise<Result<unknown>> {
    if (!this.session) {
      return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    }
    const r = await this.client.request(url, { method: 'GET', headers: this.headers(), ...(hostKey ? { hostKey } : {}) });
    if (!r.ok) return r;
    const res = r.data;
    if (RATE_LIMIT_STATUSES.includes(res.status)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `HTTP ${res.status}`));
    }
    if (res.status === 401) {
      return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录'));
    }
    if (res.status < 200 || res.status >= 300) {
      return fail(appError('NETWORK', `夸克接口返回 ${res.status}，请稍后再试`, String(res.text).slice(0, 200)));
    }
    let j: unknown;
    try { j = JSON.parse(res.text); }
    catch { return fail(appError('NETWORK', '夸克接口返回的不是合法 JSON，可能被风控拦截了')); }

    // 夸克业务错误码：常见 status/code 非 0
    const obj = j as Record<string, unknown>;
    const code = Number(obj['code'] ?? obj['status'] ?? 0);
    const msg = String(obj['message'] ?? obj['msg'] ?? '');
    if (code === 31001 || code === 31002 || code === 31003 || /login|not.?login|expired|失效/i.test(msg)) {
      return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录', msg));
    }
    // 频控业务码
    if (code === 429 || code === 50003 || /频繁|过快|too.?many|rate/i.test(msg)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${code} ${msg}`));
    }
    if (code !== 0 && code !== 200) {
      return fail(appError('NETWORK', `夸克返回错误：${msg || '未知错误'}`, `code=${code}`));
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
  private async postJson(url: string, body: Record<string, unknown>): Promise<Result<unknown>> {
    if (!this.session) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const r = await this.client.request(url, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) return r;
    const res = r.data;
    if (RATE_LIMIT_STATUSES.includes(res.status)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `HTTP ${res.status}`));
    }
    if (res.status === 401) return fail(appError('AUTH', '夸克登录状态已失效，请重新扫码登录'));
    if (res.status < 200 || res.status >= 300) {
      return fail(appError('NETWORK', `夸克接口返回 ${res.status}，请稍后再试`));
    }
    let j: unknown;
    try { j = JSON.parse(res.text); } catch { return fail(appError('NETWORK', '夸克接口返回的不是合法 JSON')); }
    const obj = j as Record<string, unknown>;
    const code = Number(obj['code'] ?? obj['status'] ?? 0);
    const msg = String(obj['message'] ?? obj['msg'] ?? '');
    if (code === 429 || code === 50003 || /频繁|过快|too.?many/i.test(msg)) {
      return fail(appError('RATE_LIMIT', friendlyRateLimit(), `code=${code}`));
    }
    if (code !== 0 && code !== 200) {
      return fail(appError('NETWORK', `夸克返回错误：${msg || '未知错误'}`, `code=${code}`));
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

  /** 账号信息（服务端 /account/info）。也用 auth.verify() 做登录态校验。 */
  async fetchAccountStatus(s: QuarkSession): Promise<QuarkAccountStatus | null> {
    const prev = this.session;
    this.session = s;
    try {
      const r = await this.getJson(`${this.endpoint.apiBase}/account/info?fr=pc&platform=pc`);
      if (!r.ok) {
        this.log('[quark-api] 账号信息拿不到: ' + r.error.message);
        return null;
      }
      const d = asObj((r.data as Record<string, unknown>)['data']);
      if (!d) {
        // 有些版本把字段平铺在顶层
        const flat = r.data as Record<string, unknown>;
        const nick = String(flat['nickname'] ?? flat['nick_name'] ?? flat['nickName'] ?? '');
        if (!nick) return null;
        return {
          loggedIn: true, nickname: nick,
          vip: !!flat['vip'] || !!flat['is_vip'] || String(flat['member_type'] ?? '') !== '0',
          usedBytes: toBytes(flat['used_size'] ?? flat['usedSpace']),
          totalBytes: toBytes(flat['total_size'] ?? flat['totalSpace']),
        };
      }
      const nick = String(d['nickname'] ?? d['nick_name'] ?? d['nickName'] ?? d['member_name'] ?? '');
      if (!nick && !d['member_id'] && !d['uid']) return null;
      return {
        loggedIn: true,
        nickname: nick || '夸克用户',
        vip: !!(d['vip'] ?? d['is_vip'] ?? d['vip_info']) || String(d['member_type'] ?? '0') !== '0',
        usedBytes: toBytes(d['used_size'] ?? d['usedSpace'] ?? d['total_used']),
        totalBytes: toBytes(d['total_size'] ?? d['totalSpace'] ?? d['total_capacity']),
      };
    } finally {
      this.session = prev;
    }
  }

  /* ============================================================
     浏览
     ============================================================ */

  /** 列出目录（fid='0' 为「我的网盘」根） */
  async listDir(fid: string): Promise<Result<QuarkEntry[]>> {
    const f = fid || '0';
    const url = `${this.endpoint.apiBase}/file/sort?pr=ucpro&fr=pc&uc_param_str=&pdir_fid=${encodeURIComponent(f)}`
      + '&_page=1&_size=200&_sort=file_type:asc,updated_at:desc';
    const r = await this.getJson(url);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
    return ok(list.map(toEntry).filter((e): e is QuarkEntry => !!e));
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
    const url = `${this.endpoint.apiBase}/file/search?pr=ucpro&fr=pc&uc_param_str=&q=${encodeURIComponent(k)}&_page=1&_size=100`;
    const r = await this.getJson(url);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const list = Array.isArray(d?.['list']) ? d!['list'] as unknown[] : [];
    return ok(list.map(toEntry).filter((e): e is QuarkEntry => !!e).filter((e) => !e.isDir));
  }

  /* ============================================================
     直链 / 转码
     ============================================================ */

  /**
   * 拿原画直链 + 官方转码清晰度列表。
   *
   * 注意 `Referer` 必须是 `https://pan.quark.cn/`（不是 apiBase）——
   * 夸克的直链签名把 Referer 也算进去，写错会 403。
   */
  async getDownloadUrl(fid: string): Promise<Result<QuarkDirectLink>> {
    if (!this.session) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const body = { fids: [fid] };
    const r = await this.postJson(`${this.endpoint.apiBase}/file/download`, body);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const first = Array.isArray(d?.['list']) ? (d!['list'] as unknown[])[0] : null;
    const o = asObj(first);
    if (!o) return fail(appError('NETWORK', '夸克没返回这条视频的下载地址'));
    const url = String(o['download_url'] ?? o['downloadUrl'] ?? '');
    if (!url) return fail(appError('NETWORK', '夸克返回的下载地址是空的（可能这个文件没权限）'));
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

  /* ============================================================
     分享
     ============================================================ */

  /** 拿到分享的 stoken（拿分享内容必须先换这一步） */
  async shareToken(pwdId: string, passcode: string): Promise<Result<string>> {
    const body: Record<string, unknown> = { pwd_id: pwdId, passcode: passcode || '' };
    const r = await this.postJson(`${this.endpoint.shareBase}/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=`, body);
    if (!r.ok) return r;
    const d = asObj((r.data as Record<string, unknown>)['data']);
    const st = String(d?.['stoken'] ?? '');
    if (!st) return fail(appError('NETWORK', '分享链接打不开（提取码可能不对，或分享已失效）'));
    return ok(st);
  }

  /** 列出分享里的目录内容 */
  async shareDir(pwdId: string, stoken: string, pdirFid: string, page = 1, size = 200): Promise<Result<QuarkEntry[]>> {
    const url = `${this.endpoint.shareBase}/1/clouddrive/share/sharepage/detail?pr=ucpro&fr=pc&uc_param_str=`
      + `&pwd_id=${encodeURIComponent(pwdId)}&stoken=${encodeURIComponent(stoken)}`
      + `&pdir_fid=${encodeURIComponent(pdirFid || '0')}&force=0&_page=${page}&_size=${size}`
      + '&_sort=file_type:asc,file_name:asc';
    const r = await this.getJson(url);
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
    const list = Array.isArray(d?.['save_as']?.toString ? [] : (d?.['list'] ?? [])) ? d!['list'] as unknown[] : [];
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

  /** 轮询转存任务（异步任务，夸克会返回 task_id） */
  private async waitSaveTask(taskId: string, maxMs = 30_000): Promise<Result<QuarkSaveResult[]>> {
    const deadline = Date.now() + maxMs;
    // 转存任务的首次轮询要等一下（立刻问通常还是 pending）
    await this.sleep(600);
    while (Date.now() < deadline) {
      const url = `${this.endpoint.shareBase}/1/clouddrive/share/sharepage/task/query?pr=ucpro&fr=pc&uc_param_str=&task_id=${encodeURIComponent(taskId)}`;
      const r = await this.getJson(url);
      if (!r.ok) return r;
      const d = asObj((r.data as Record<string, unknown>)['data']);
      const status = Number(d?.['status'] ?? -1);
      // 2 = 完成
      if (status === 2) {
        const list = Array.isArray(d?.['save_as']) ? d!['save_as'] as unknown[] : [];
        const out: QuarkSaveResult[] = [];
        for (const it of list) {
          const o = asObj(it);
          if (!o) continue;
          out.push({
            fid: String(o['fid'] ?? ''),
            name: String(o['file_name'] ?? o['name'] ?? ''),
            dirFid: String(o['pdir_fid'] ?? ''),
          });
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
    const r = await this.postJson(`${this.endpoint.apiBase}/file?pr=ucpro&fr=pc&uc_param_str=`, body);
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
    const r = await this.postJson(`${this.endpoint.apiBase}/file/delete?pr=ucpro&fr=pc&uc_param_str=`, body);
    if (!r.ok) return r;
    return ok(list.length);
  }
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
  return {
    fid, name, isDir, sizeBytes, modifiedAt,
    isVideo: !isDir && isVideoName(name),
    isSubtitle: !isDir && isSubtitleName(name),
    ...(typeof tok === 'string' && tok ? { shareFidToken: tok } : {}),
  };
}

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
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

/** 统一的频控白话提示（界面直接显示这句） */
export function friendlyRateLimit(): string {
  return '夸克触发临时频控，请稍后再试（大约等 1 分钟）';
}

/** 生成一个随机的会话标识（日志/账本用，不含任何凭据） */
export function newSessionId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}
