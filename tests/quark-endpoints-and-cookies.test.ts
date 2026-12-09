/**
 * L1 单测：**夸克接口路径分离 + Set-Cookie 回写 + 错误不误报**。
 *
 * 用户真机实测的三条症状，全部在这一组里钉死：
 *
 *  ① **状态栏一直「刷新中」** —— `account/info` 被错挂到
 *     `drive-pc.quark.cn/1/clouddrive/account/info`（404）。
 *     真实接口在 `https://pan.quark.cn/account/info?fr=pc&platform=pc`，
 *     **不带 `/1/clouddrive` 前缀**。
 *  ② **目录正常、点开视频报登录失效** —— `file/download` 少了
 *     `pr=ucpro&fr=pc&uc_param_str=` 参数；同时 `drive-pc` 响应会通过
 *     `Set-Cookie` 刷新 `__puus`，旧实现从不回写，下次直链就拿着旧值被判失效。
 *  ③ **非登录错误被误报成「登录已失效」** —— 旧实现对 message 做
 *     `/login|失效/` 正则匹配，任何带"登录"字样的参数错都会走到 AUTH 分支。
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeSetCookies } from '../src/main/quark/auth';
import { QuarkApi, DEFAULT_ENDPOINT, QUARK_COMMON_PARAMS } from '../src/main/quark/api';
import type { RateLimitedHttpClient, HttpResponse } from '../src/main/net/http-client';

const ROOT = join(__dirname, '..');

function readApi(): string {
  return readFileSync(join(ROOT, 'src', 'main', 'quark', 'api.ts'), 'utf8');
}

/** 去掉注释行，只留代码（文件头正在用注释解释这几条路径） */
function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 路径分离
   ============================================================ */

describe('账号 / 会员 / 网盘 三条路径各归各位', () => {
  const code = codeOnly(readApi());

  it('account/info 走 accountBase（pan.quark.cn），且**不带** /1/clouddrive', () => {
    const at = code.indexOf('account/info');
    expect(at).toBeGreaterThan(-1);
    const line = code.slice(code.lastIndexOf('\n', at) + 1, code.indexOf('\n', at));
    expect(line, `account/info 这行写错了：${line}`).toContain('this.endpoint.accountBase');
    expect(line, 'account/info 不能带 /1/clouddrive 前缀').not.toContain('QUARK_API_PREFIX');
  });

  it('member 走 memberBase + /1/clouddrive，并带 fetch_subscribe / _ch=home', () => {
    const at = code.indexOf('/member`');
    expect(at).toBeGreaterThan(-1);
    const around = code.slice(Math.max(0, at - 260), at + 200);
    expect(around).toContain('this.endpoint.memberBase');
    expect(around).toContain('QUARK_API_PREFIX');
    expect(around).toContain('fetch_subscribe=true');
    expect(around).toContain('_ch=home');
  });

  it('file/sort、file/search、file/download、file、file/delete 仍走 apiBase + /1/clouddrive', () => {
    for (const p of ['file/sort', 'file/search', 'file/download', 'file?pr=', 'file/delete']) {
      const at = code.indexOf(p);
      expect(at, `找不到 ${p}`).toBeGreaterThan(-1);
      const line = code.slice(code.lastIndexOf('\n', at) + 1, code.indexOf('\n', at) + 1);
      expect(line, `${p} 必须走 apiBase + QUARK_API_PREFIX`).toContain('this.endpoint.apiBase');
      expect(line, `${p} 必须带 QUARK_API_PREFIX`).toMatch(/QUARK_API_PREFIX|QUARK_COMMON_PARAMS/);
    }
  });

  it('DEFAULT_ENDPOINT 里 accountBase 是 pan.quark.cn（不是 drive-pc）', () => {
    expect(DEFAULT_ENDPOINT.apiBase).toBe('https://drive-pc.quark.cn');
    expect(DEFAULT_ENDPOINT.accountBase).toBe('https://pan.quark.cn');
    expect(DEFAULT_ENDPOINT.memberBase).toBe('https://drive-pc.quark.cn');
  });

  it('file/download 带齐 pr=ucpro&fr=pc&uc_param_str=', () => {
    expect(QUARK_COMMON_PARAMS).toBe('pr=ucpro&fr=pc&uc_param_str=');
    const at = code.indexOf('file/download');
    const line = code.slice(code.lastIndexOf('\n', at) + 1, code.indexOf('\n', at) + 1);
    expect(line).toContain('QUARK_COMMON_PARAMS');
  });

  it('请求头带 Origin / Referer / Accept / User-Agent（风控要求整套一致）', () => {
    /** `headers()` 现在带可选 UA 覆写参数，按前缀定位即可 */
    const at = code.indexOf('private headers(');
    const body = code.slice(at, at + 500);
    expect(body).toContain("Origin: 'https://pan.quark.cn'");
    expect(body).toContain("Referer: 'https://pan.quark.cn/'");
    expect(body).toContain("Accept: 'application/json, text/plain, */*'");
    expect(body).toContain("'User-Agent'");
  });
});

/* ============================================================
   ② Set-Cookie 回写（__puus 刷新）
   ============================================================ */

describe('Set-Cookie 合并（__puus 刷新回写）', () => {
  it('同名覆盖：新的 __puus 替换旧值', () => {
    const r = mergeSetCookies(
      '__pus=A; __puus=OLD; ctoken=T',
      ['__puus=NEW; Path=/; Domain=drive-pc.quark.cn; HttpOnly'],
    );
    expect(r.changed).toBe(true);
    expect(r.cookie).toContain('__puus=NEW');
    expect(r.cookie).not.toContain('OLD');
    // 其它字段原样保留
    expect(r.cookie).toContain('__pus=A');
    expect(r.cookie).toContain('ctoken=T');
  });

  it('多条 Set-Cookie 一次吸收，且按 name 排序稳定', () => {
    const r = mergeSetCookies(
      'b=2; a=1',
      ['a=9; Path=/', 'c=3; Path=/'],
    );
    expect(r.cookie).toBe('a=9; b=2; c=3');
    expect(mergeSetCookies(r.cookie, ['a=9; Path=/']).changed).toBe(false);
  });

  it('值里带逗号的 Expires 不会被切断（绝不 split 逗号）', () => {
    const r = mergeSetCookies(
      '__puus=OLD',
      ['__puus=NEW; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/; Secure; HttpOnly'],
    );
    expect(r.cookie).toBe('__puus=NEW');
  });

  it('空值 = 服务端要求删除该项', () => {
    const r = mergeSetCookies('a=1; b=2', ['a=; Max-Age=0; Path=/']);
    expect(r.changed).toBe(true);
    expect(r.cookie).toBe('b=2');
  });

  it('没有变化时 changed=false（避免无谓落盘）', () => {
    const r = mergeSetCookies('a=1', ['a=1; Path=/']);
    expect(r.changed).toBe(false);
    expect(r.cookie).toBe('a=1');
  });

  it('垃圾 Set-Cookie（没有 =）被忽略，不影响其它项', () => {
    const r = mergeSetCookies('a=1', ['garbage', 'a=2; Path=/']);
    expect(r.cookie).toBe('a=2');
  });
});

/* ============================================================
   ③ 错误不误报 + Cookie 回写真的接上了（用假 client 打真 QuarkApi）
   ============================================================ */

interface Call { url: string; method: string; headers: Record<string, string>; body?: string }

function fakeClient(responses: Array<Partial<HttpResponse>>): {
  client: RateLimitedHttpClient; calls: Call[];
} {
  const calls: Call[] = [];
  let i = 0;
  const client = {
    request: async (url: string, opts: { method?: string; headers?: Record<string, string>; body?: string }) => {
      calls.push({ url, method: opts.method ?? 'GET', headers: opts.headers ?? {}, ...(opts.body ? { body: opts.body } : {}) });
      const r = responses[Math.min(i++, responses.length - 1)] ?? {};
      return {
        ok: true as const,
        data: {
          status: r.status ?? 200,
          ok: (r.status ?? 200) < 400,
          headers: r.headers ?? {},
          setCookies: r.setCookies ?? [],
          text: r.text ?? '{"code":0,"data":{}}',
          bytes: (r.text ?? '').length,
          url,
        },
      };
    },
  } as unknown as RateLimitedHttpClient;
  return { client, calls };
}

const EP = {
  apiBase: 'https://drive-pc.quark.cn',
  shareBase: 'https://drive-h.quark.cn',
  accountBase: 'https://pan.quark.cn',
  memberBase: 'https://drive-pc.quark.cn',
};

describe('QuarkApi：URL 与参数（真跑一遍构造）', () => {
  it('account/info 打到 pan.quark.cn/account/info?fr=pc&platform=pc（无前缀）', async () => {
    const { client, calls } = fakeClient([{ text: '{"code":0,"data":{"nickname":"小明","uid":"1"}}' }]);
    const api = new QuarkApi({ client, endpoint: EP });
    const st = await api.fetchAccountStatus({ cookie: '__pus=A; __puus=B', userAgent: 'UA' });
    expect(st?.nickname).toBe('小明');
    expect(calls[0]!.url).toBe('https://pan.quark.cn/account/info?fr=pc&platform=pc');
    expect(calls[0]!.url).not.toContain('/1/clouddrive');
  });

  it('member 打到 drive-pc/1/clouddrive/member?pr=ucpro&fr=pc&uc_param_str=&fetch_subscribe=true&_ch=home', async () => {
    const { client, calls } = fakeClient([{
      text: '{"code":0,"data":{"member_type":"1","use_capacity":100,"total_capacity":1000}}',
    }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const m = await api.fetchMember();
    expect(m).toEqual({ vip: true, usedBytes: 100, totalBytes: 1000 });
    expect(calls[0]!.url).toBe(
      'https://drive-pc.quark.cn/1/clouddrive/member?pr=ucpro&fr=pc&uc_param_str=&fetch_subscribe=true&_ch=home',
    );
  });

  it('file/download 是 POST 且带 pr=ucpro&fr=pc&uc_param_str= + Content-Type', async () => {
    const { client, calls } = fakeClient([{
      text: '{"code":0,"data":{"list":[{"download_url":"https://cdn/x.mp4","file_name":"x.mp4","size":1}]}}',
    }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const r = await api.getDownloadUrl('fid1');
    expect(r.ok).toBe(true);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe('https://drive-pc.quark.cn/1/clouddrive/file/download?pr=ucpro&fr=pc&uc_param_str=');
    /**
     * `charset=UTF-8` 是夸克桌面端的完整 media type —— 少了一半，
     * 网关会按"非客户端请求"处理。
     */
    expect(calls[0]!.headers['Content-Type']).toBe('application/json;charset=UTF-8');
    expect(calls[0]!.headers.Origin).toBe('https://pan.quark.cn');
    expect(calls[0]!.headers.Referer).toBe('https://pan.quark.cn/');
  });
});

describe('QuarkApi：错误不误报「登录已失效」', () => {
  it('HTTP 400 → NETWORK 错误（不是 AUTH），且带状态码', async () => {
    const { client } = fakeClient([{ status: 400, text: '{"code":400,"message":"参数错误"}' }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const r = await api.getDownloadUrl('fid1');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('NETWORK');
      expect(r.error.message).toMatch(/400/);
    }
  });

  it('非 401/非登录码的业务错误（如 code=23018 参数错）→ NETWORK，不判 AUTH', async () => {
    const { client } = fakeClient([{ text: '{"code":23018,"message":"请先登录后使用该功能"}' }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const r = await api.getDownloadUrl('fid1');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('NETWORK');
      expect(r.error.message).toMatch(/23018/);
      // 关键：绝不能出现"请重新扫码"
      expect(r.error.message).not.toMatch(/重新扫码|已失效/);
    }
  });

  it('code=31001 → 才是 AUTH', async () => {
    const { client } = fakeClient([{ text: '{"code":31001,"message":"not login"}' }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const r = await api.getDownloadUrl('fid1');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AUTH');
  });

  it('HTTP 401 → AUTH（标准语义保留）', async () => {
    const { client } = fakeClient([{ status: 401, text: '{}' }]);
    const api = new QuarkApi({ client, endpoint: EP });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    const r = await api.getDownloadUrl('fid1');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('AUTH');
  });
});

describe('QuarkApi：Set-Cookie 吸收后同步给上层', () => {
  it('响应里的 Set-Cookie 会替换内存 Cookie 并回调落盘', async () => {
    const { client } = fakeClient([{
      setCookies: ['__puus=FRESH; Path=/; Domain=drive-pc.quark.cn; HttpOnly'],
      text: '{"code":0,"data":{"list":[{"download_url":"https://cdn/x.mp4"}]}}',
    }]);
    const onCookieRefresh = vi.fn();
    const api = new QuarkApi({ client, endpoint: EP, onCookieRefresh });
    api.setSession({ cookie: '__pus=A; __puus=STALE', userAgent: 'UA' });
    await api.getDownloadUrl('fid1');
    expect(onCookieRefresh).toHaveBeenCalledTimes(1);
    const saved = String(onCookieRefresh.mock.calls[0]![0]);
    expect(saved).toContain('__puus=FRESH');
    expect(saved).not.toContain('STALE');
    // 下一次请求必须已经用上新值
    const { client: c2, calls: calls2 } = fakeClient([{ text: '{"code":0,"data":{}}' }]);
    const api2 = new QuarkApi({ client: c2, endpoint: EP });
    api2.setSession({ cookie: saved, userAgent: 'UA' });
    await api2.fetchMember();
    expect(calls2[0]!.headers.Cookie).toContain('__puus=FRESH');
  });

  it('没有 Set-Cookie 时不回调（不产生无谓落盘）', async () => {
    const { client } = fakeClient([{ text: '{"code":0,"data":{"list":[{"download_url":"https://cdn/x.mp4"}]}}' }]);
    const onCookieRefresh = vi.fn();
    const api = new QuarkApi({ client, endpoint: EP, onCookieRefresh });
    api.setSession({ cookie: '__pus=A', userAgent: 'UA' });
    await api.getDownloadUrl('fid1');
    expect(onCookieRefresh).not.toHaveBeenCalled();
  });

  it('http-client 透传 getSetCookie（绝不 split 合并后的字符串）', () => {
    const src = readFileSync(join(ROOT, 'src', 'main', 'net', 'http-client.ts'), 'utf8');
    expect(src).toContain('getSetCookie');
    const code = codeOnly(src);
    // 不许出现对 set-cookie 做 split 的写法
    expect(code).not.toMatch(/set-cookie['"]\]\s*\.split/);
  });
});
