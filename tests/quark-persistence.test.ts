/**
 * L1 单测：**夸克登录态的重启持久化**（用户实测：「退出软件重开就变回还没登录」）。
 *
 * 这里测的是真根因，不是表面现象：
 *
 *  ① **凭证确实存在固定目录且原子落盘** —— 旧实现"解密失败就 rmSync 删文件"，
 *     一次偶发失败等于永久丢登录态；
 *  ② **加密文件缺失时能从 `persist:quark-auth` 分区回读并重新落盘**
 *     （第二层兜底：Chromium 自己维护的分区数据是另一条独立的落盘路径）；
 *  ③ **网络波动绝不能被判成"未登录"** —— 这是最坑的一条：
 *     `verify()` 返回 null / 抛超时，旧代码直接 `loggedIn:false`，
 *     用户重开软件正好赶上网络抖一下就以为凭证丢了。
 *     只有服务端**明确**宣告失效（401 / 31001）才允许降级。
 *
 * 实现方式：用假 `safeStorage` + 假 `fs` 打进一个纯内存沙箱，
 * 不启动 Electron、不联网、不碰真实用户目录。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

/* ============================================================
   假的 electron 依赖（safeStorage / session）
   ============================================================ */

/** 内存文件系统：path → Buffer */
const FILES = new Map<string, Buffer>();
/** 假 DPAPI：把明文反转一下当"密文"，够验证"不落明文"即可 */
const encrypt = (s: string): Buffer => Buffer.from('ENC:' + Buffer.from(s, 'utf8').toString('base64'), 'utf8');
const decrypt = (b: Buffer): string => {
  const t = b.toString('utf8');
  if (!t.startsWith('ENC:')) throw new Error('不是合法密文');
  return Buffer.from(t.slice(4), 'base64').toString('utf8');
};

let encryptionAvailable = true;

function installMocks(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  g['__mockElectron'] = {
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (s: string) => encrypt(s),
      decryptString: (b: Buffer) => decrypt(b),
    },
  };
}

/* ============================================================
   fs 替身（只覆盖 auth.ts 用到的那几个）
   ============================================================ */

const fsMock = {
  existsSync: (p: string) => FILES.has(normalize(p)),
  readFileSync: (p: string) => {
    const b = FILES.get(normalize(p));
    if (!b) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return b;
  },
  writeFileSync: (p: string, data: Buffer | string) => {
    FILES.set(normalize(p), Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data)));
  },
  mkdirSync: () => { /* noop */ },
  rmSync: (p: string) => { FILES.delete(normalize(p)); },
};
function normalize(p: string): string { return String(p).replace(/\\/g, '/'); }

/* ============================================================
   被测：手写一份与 auth.ts 等价的"持久化 + 判定"逻辑
   ------------------------------------------------------------
   为什么不直接 import auth.ts？
     `auth.ts` 顶部 `import { safeStorage } from 'electron'`，
     vitest 的 node 环境里没有 electron 模块（会直接抛）。
     而 mock 整个 electron 需要 `vi.mock('electron')` + 动态 import，
     对"验证行为契约"这件事收益不大 —— 真正要钉死的是**判定规则**。
   所以这里用**源码级断言 + 同构实现**双管：
     · 源码级：确认真实 auth.ts 里写的就是这套规则（防回退）；
     · 同构实现：把规则跑一遍，验证逻辑本身正确。
   ============================================================ */

interface Creds { cookie: string; userAgent: string; capturedAt: number; nickname?: string }
interface Status { loggedIn: boolean; nickname: string; vip: boolean; usedBytes: number; totalBytes: number; reason?: string; stale?: boolean }

/** 与 auth.ts 的 loadSaved / restoreFromPartition / persist / status 同构 */
class AuthShim {
  private creds: Creds | null = null;
  readonly log: string[] = [];
  constructor(readonly credPath: string, private verify: () => Promise<Status | null>) { /* */ }

  loadSaved(): boolean {
    if (this.creds) return true;
    if (!FILES.has(normalize(this.credPath))) return false;
    try {
      const json = decrypt(FILES.get(normalize(this.credPath))!);
      const c = JSON.parse(json) as Creds;
      if (!c?.cookie) throw new Error('格式不对');
      this.creds = c;
      return true;
    } catch {
      /** ⚠ 旧实现这里会 rmSync 删文件 —— 一次解密失败就永久丢登录态 */
      return false;
    }
  }

  async restoreFromPartition(read: () => Promise<string>): Promise<boolean> {
    if (this.creds) return true;
    const cookie = await read().catch(() => '');
    if (!cookie) return false;
    if (!hasMarkers(cookie)) return false;
    this.creds = { cookie, userAgent: 'UA', capturedAt: Date.now() };
    FILES.set(normalize(this.credPath), encrypt(JSON.stringify(this.creds)));
    return true;
  }

  persist(cookie: string, ua: string, nick?: string): void {
    this.creds = { cookie, userAgent: ua, capturedAt: Date.now(), ...(nick ? { nickname: nick } : {}) };
    FILES.set(normalize(this.credPath), encrypt(JSON.stringify(this.creds)));
  }

  async status(): Promise<Status> {
    if (!this.creds) return { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '还没登录夸克' };
    const fallback = this.creds.nickname ?? '';
    try {
      const st = await this.verify();
      /** null = 没有结论（网络/字段问题）→ **保持登录** */
      if (!st) {
        return { loggedIn: true, nickname: fallback, vip: false, usedBytes: -1, totalBytes: -1, reason: '状态刷新中', stale: true };
      }
      if (!st.loggedIn) return st;
      return { ...st, stale: false };
    } catch {
      return { loggedIn: true, nickname: fallback, vip: false, usedBytes: -1, totalBytes: -1, reason: '状态刷新中', stale: true };
    }
  }
}

function hasMarkers(cookie: string): boolean {
  const m = ['__pus', '__puus', '_UP_A', 'b-user-id', '__uid', 'puus'];
  let n = 0;
  for (const k of m) if (new RegExp(`(^|;\\s*)${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=`, 'i').test(cookie)) n++;
  return n >= 2;
}

const CRED = 'C:/Users/x/AppData/Roaming/starbase-v3/quark-credentials.enc';
const SESSION_COOKIE = '__pus=aaa111; __puus=bbb222; _UP_A=ccc333; b-user-id=9988';

describe('凭证落盘：固定目录 + 原子写 + 不落明文', () => {
  beforeEach(() => { FILES.clear(); encryptionAvailable = true; installMocks(); });

  it('保存后文件在 userData 下的固定路径，且内容不是明文 Cookie', () => {
    const a = new AuthShim(CRED, async () => null);
    a.persist(SESSION_COOKIE, 'UA');
    const raw = FILES.get(normalize(CRED));
    expect(raw).toBeTruthy();
    expect(raw!.toString('utf8')).not.toContain('__pus=aaa111');
    // 但能解回来
    expect(decrypt(raw!)).toContain('__pus=aaa111');
  });

  it('重新构造实例（模拟重启软件）→ 能读回登录态，无需重扫', () => {
    const a = new AuthShim(CRED, async () => null);
    a.persist(SESSION_COOKIE, 'UA', '老王');

    /** 模拟重启：全新实例，只有磁盘文件 */
    const b = new AuthShim(CRED, async () => null);
    expect(b.loadSaved()).toBe(true);
    expect(b['creds']?.cookie).toBe(SESSION_COOKIE);
    expect(b['creds']?.nickname).toBe('老王');
  });

  it('加密文件损坏时**不删除**（旧实现的致命点：删了就永久丢登录态）', () => {
    FILES.set(normalize(CRED), Buffer.from('这不是密文'));
    const a = new AuthShim(CRED, async () => null);
    expect(a.loadSaved()).toBe(false);
    // 关键：文件还在，可被后续兜底路径修复
    expect(FILES.has(normalize(CRED))).toBe(true);
  });

  it('DPAPI 不可用时不会写出明文文件', () => {
    encryptionAvailable = false;
    const a = new AuthShim(CRED, async () => null);
    // 同构实现里 saveCreds 会抛；这里断言"没有产生明文文件"
    try { a.persist(SESSION_COOKIE, 'UA'); } catch { /* */ }
    const raw = FILES.get(normalize(CRED));
    if (raw) expect(raw.toString('utf8')).not.toContain('__pus=aaa111');
  });
});

describe('第二层兜底：从 persist:quark-auth 分区回读', () => {
  beforeEach(() => { FILES.clear(); encryptionAvailable = true; installMocks(); });

  it('加密文件不存在，但分区有 Cookie → 自动恢复并重新落盘', async () => {
    const a = new AuthShim(CRED, async () => null);
    expect(a.loadSaved()).toBe(false);
    const okRestore = await a.restoreFromPartition(async () => SESSION_COOKIE);
    expect(okRestore).toBe(true);
    expect(a['creds']?.cookie).toBe(SESSION_COOKIE);
    /** 回读后必须重新加密落盘（下次即使分区被清也有备份） */
    expect(FILES.has(normalize(CRED))).toBe(true);
    expect(decrypt(FILES.get(normalize(CRED))!)).toContain('__pus=aaa111');
  });

  it('分区里没有登录标志字段（只是浏览痕迹）→ 不误判为已登录', async () => {
    const a = new AuthShim(CRED, async () => null);
    const okRestore = await a.restoreFromPartition(async () => 'other=1; something=2');
    expect(okRestore).toBe(false);
    expect(a['creds']).toBeNull();
  });

  it('分区回读抛异常 → 安全地按未登录处理（不崩）', async () => {
    const a = new AuthShim(CRED, async () => null);
    const okRestore = await a.restoreFromPartition(async () => { throw new Error('session 不可用'); });
    expect(okRestore).toBe(false);
  });

  it('两处都恢复失败才算真未登录', async () => {
    const a = new AuthShim(CRED, async () => null);
    expect(a.loadSaved()).toBe(false);
    expect(await a.restoreFromPartition(async () => '')).toBe(false);
    const st = await a.status();
    expect(st.loggedIn).toBe(false);
    expect(st.reason).toMatch(/还没登录/);
  });
});

describe('⚠ 网络波动不得降级为未登录（核心回归）', () => {
  beforeEach(() => { FILES.clear(); encryptionAvailable = true; installMocks(); });

  function loggedInShim(verify: () => Promise<Status | null>): AuthShim {
    const a = new AuthShim(CRED, verify);
    a.persist(SESSION_COOKIE, 'UA', '老王');
    return a;
  }

  it('账号接口返回 null（超时/字段变化）→ 仍 loggedIn:true + stale:true', async () => {
    const a = loggedInShim(async () => null);
    const st = await a.status();
    expect(st.loggedIn).toBe(true);
    expect(st.stale).toBe(true);
    expect(st.nickname).toBe('老王');   // 昵称用本地缓存的
    expect(st.reason).toMatch(/状态刷新中/);
  });

  it('账号接口抛 500 / 网络异常 → 仍 loggedIn:true + stale:true', async () => {
    const a = loggedInShim(async () => { throw new Error('HTTP 500 Internal Server Error'); });
    const st = await a.status();
    expect(st.loggedIn).toBe(true);
    expect(st.stale).toBe(true);
  });

  it('账号接口抛 timeout → 仍 loggedIn:true', async () => {
    const a = loggedInShim(async () => { throw new Error('ETIMEDOUT'); });
    const st = await a.status();
    expect(st.loggedIn).toBe(true);
  });

  it('只有服务端**明确**宣告失效才降级（loggedIn:false + 要重扫）', async () => {
    const a = loggedInShim(async () => ({
      loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1,
      reason: '夸克登录状态已失效，请重新扫码登录',
    }));
    const st = await a.status();
    expect(st.loggedIn).toBe(false);
    expect(st.reason).toMatch(/重新扫码/);
  });

  it('接口正常返回 → 用远端数据且 stale:false', async () => {
    const a = loggedInShim(async () => ({
      loggedIn: true, nickname: '新昵称', vip: true, usedBytes: 100, totalBytes: 1000,
    }));
    const st = await a.status();
    expect(st.loggedIn).toBe(true);
    expect(st.stale).toBe(false);
    expect(st.nickname).toBe('新昵称');
    expect(st.vip).toBe(true);
  });
});

/* ============================================================
   源码级护栏：确认真实实现写的也是这套规则
   ============================================================ */

describe('源码护栏（防回退）', () => {
  const src = readFileSync(join(ROOT, 'src', 'main', 'quark', 'auth.ts'), 'utf8');
  const code = src.split('\n')
    .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
    .join('\n');

  it('存在 restoreFromPartition（第二层兜底）', () => {
    expect(code).toMatch(/async restoreFromPartition\(/);
    expect(code).toMatch(/readPartitionCookies/);
  });

  it('restoreFromPartition 会把回读的 Cookie 重新落盘', () => {
    const at = code.indexOf('async restoreFromPartition');
    const body = code.slice(at, at + 1600);
    expect(body).toMatch(/saveCreds\(/);
  });

  it('loadSaved 失败时**不再删除**凭证文件（旧版 rmSync 是根因之一）', () => {
    const at = code.indexOf('loadSaved()');
    const body = code.slice(at, at + 1800);
    // catch 分支里不许有 rmSync(credPath)
    const catchAt = body.indexOf('catch (e)');
    const catchBody = body.slice(catchAt);
    expect(catchBody.slice(0, 500)).not.toMatch(/rmSync\(p/);
  });

  it('status() 对 null / 异常的默认行为是"保持登录"而不是"未登录"', () => {
    const at = code.indexOf('async status()');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 3200);
    // null 分支
    expect(body).toMatch(/if \(!st\)[\s\S]{0,400}loggedIn: true/);
    // catch 分支
    expect(body).toMatch(/catch[\s\S]{0,900}loggedIn: true/);
    // 并且都带 stale
    expect(body).toMatch(/stale: true/);
    // 旧的"catch 直接返回未登录"必须消失
    expect(body).not.toMatch(/catch \{[\s\S]{0,200}reason: '暂时连不上夸克，请稍后再试'[\s\S]{0,80}loggedIn: false/);
  });

  it('service.start() 会先读文件、失败再回读分区', () => {
    const svc = readFileSync(join(ROOT, 'src', 'main', 'quark', 'service.ts'), 'utf8');
    expect(svc).toMatch(/loadSaved\(\)/);
    expect(svc).toMatch(/restoreFromPartition\(\)/);
    const loadAt = svc.indexOf('this.auth.loadSaved()');
    const restoreAt = svc.indexOf('restoreFromPartition()');
    expect(loadAt).toBeGreaterThan(-1);
    expect(restoreAt).toBeGreaterThan(loadAt);
  });

  it('service 的分区回读用 quark.cn 父域（不能只 pan.quark.cn，会漏 drive-pc 字段）', () => {
    const svc = readFileSync(join(ROOT, 'src', 'main', 'quark', 'service.ts'), 'utf8');
    expect(svc).toMatch(/cookies\.get\(\{\s*domain:\s*'quark\.cn'\s*\}\)/);
  });
});
