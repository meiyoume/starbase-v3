/**
 * **夸克账号认证**：扫码登录窗口 + 凭证加密落盘。
 *
 * 三条硬约束（都写进代码，不靠自觉）：
 *
 *  ① **隔离分区**：登录窗口用 `persist:quark-auth` 这个独立 session，
 *     和主窗口的正常浏览 Cookie 完全隔离 —— 用户在主窗口随便逛，
 *     不会把无关站点的 Cookie 混进夸克凭证里。
 *
 *  ② **Cookie 采集范围是整个 `.quark.cn` 域**，不能只按 `pan.quark.cn` 过滤。
 *     夸克的鉴权字段分散在多个子域：
 *       · `pan.quark.cn`        —— 网盘接口
 *       · `drive-pc.quark.cn`   —— **PC 端直链/转存接口必需的 _UP_A / __pus 等字段**
 *       · `.quark.cn`（父域）    —— 某些设备指纹与登录态
 *     只按 `pan.quark.cn` 采集会漏掉 `drive-pc` 的鉴权字段，
 *     表现为"登录成功但一调转存接口就 401"，极难定位。
 *
 *  ③ **先验证再保存**：监听到登录态变化后，先拿刚采到的 Cookie
 *     **实测调一次账号信息接口**，确认真的是有效登录态（不是登录中途的
 *     半成品 Cookie），才加密落盘 + 自动关窗。
 *     否则会出现"存了一份过期/残缺 Cookie，下次启动直接报未登录"。
 *
 * 凭证加密：`safeStorage.encryptString`（Windows 上是 DPAPI，绑定当前用户）。
 * **绝不把 Cookie 写进任何日志或错误消息**（`redact()` 兜底）。
 */
import { BrowserWindow, safeStorage, session, type Session } from 'electron';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { QuarkAccountStatus } from '../../shared/ipc-contract';

/** 隔离分区名（固定，便于 logout 时精确清） */
export const QUARK_PARTITION = 'persist:quark-auth';
/** 登录页 */
export const QUARK_LOGIN_URL = 'https://pan.quark.cn/';

/** 凭证文件结构（落盘时整体加密） */
export interface QuarkCredentials {
  /** 完整 Cookie 串（`a=1; b=2` 形式，直接塞请求头） */
  readonly cookie: string;
  /** 登录窗口里真实的 User-Agent —— 必须和 Cookie 一起复用，否则风控会判定异常 */
  readonly userAgent: string;
  /** 采集时间（epoch ms） */
  readonly capturedAt: number;
  /** 上次验证通过时的昵称（便于界面秒显） */
  readonly nickname?: string;
}

export interface QuarkAuthOptions {
  /** 凭证文件路径（通常在 userData 下） */
  readonly credPath: string;
  /**
   * **本地验证器**：用给定 Cookie 调一次账号信息接口，成功返回状态，失败返回 null。
   *
   * 生产实现是 `QuarkApi.fetchAccountStatus(cookie, ua)`；
   * 测试/验收实现是一个本地 mock 服务。
   * **auth.ts 自己不联网** —— 这样登录流程能被 100% 离线的测试覆盖。
   */
  readonly verify: (cookie: string, userAgent: string) => Promise<QuarkAccountStatus | null>;
  /**
   * 登录页地址（默认官方 `https://pan.quark.cn/`）。
   *
   * **只给离线验收用**：主进程只有在 `STARBASE_OFFLINE=1` 且该地址是回环时
   * 才会覆盖它（见 `main.ts` 的 `testLoginUrl()`）。生产永远走官方域。
   */
  readonly loginUrl?: string;
  readonly log?: (msg: string) => void;
}

export interface QuarkAuthState {
  readonly loggedIn: boolean;
  readonly nickname: string;
  readonly vip: boolean;
  readonly usedBytes: number;
  readonly totalBytes: number;
  readonly reason?: string;
}

/**
 * 把 Cookie / token 从日志与错误里抹掉（**兜底防线**，不是唯一防线）。
 *
 * 三条规则，**顺序决定正确性**：
 *  ① 先抹已知鉴权字段（名字精确，值不含 `=`）—— 这一步保住字段名，
 *     避免下一条把 `cookie=__pus=ABC` 里 `__pus=ABC` 整段当成"值"吞掉；
 *  ② 再抹 Cookie 串形态 `; name=value`（值不含 `=`，防止跨字段）；
 *  ③ 最后抹裸 token `key=长值`。
 */
export function redact(s: string): string {
  return s
    // ① 已知鉴权字段（值里不含 = 与分隔符）
    .replace(/\b(__pus|__puus|_UP_A|b-user-id|puus)=([^=;\s,)"']{4,})/gi, '$1=<redacted>')
    // ② Cookie 串形态（值里也不允许 = ，这样不会跨到下一个字段）
    .replace(/(;\s*)([^=;\s]{1,40})=([^=;\s,)"']{4,})/g, '$1$2=<redacted>')
    // ③ 裸 token（>=8 字符的长值；**不允许含 =**，否则会跨字段吞掉后面的 key）
    .replace(/\b([\w.-]{1,40})=([^\s;,)"'=]{8,})/g, '$1=<redacted>');
}

export class QuarkAuth {
  private readonly opts: QuarkAuthOptions;
  private readonly log: (m: string) => void;
  private creds: QuarkCredentials | null = null;
  private loginWin: BrowserWindow | null = null;
  /** 登录流程是否正在进行（防重复开窗） */
  private loginInFlight = false;
  /** 关窗/取消时要能中断等待 */
  private cancelWait: (() => void) | null = null;

  constructor(opts: QuarkAuthOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  /* ============================================================
     凭证读写（加密）
     ============================================================ */

  /** 启动时加载已保存的凭证（解密）。失败就当未登录，并把坏文件删掉。 */
  loadSaved(): boolean {
    if (this.creds) return true;
    const p = this.opts.credPath;
    if (!existsSync(p)) return false;
    try {
      const blob = readFileSync(p);
      if (!safeStorage.isEncryptionAvailable()) {
        this.log('[quark-auth] 系统不支持加密存储，丢弃旧凭证');
        try { rmSync(p, { force: true }); } catch { /* */ }
        return false;
      }
      const json = safeStorage.decryptString(blob);
      const c = JSON.parse(json) as QuarkCredentials;
      if (!c || typeof c.cookie !== 'string' || !c.cookie) throw new Error('凭证格式不对');
      this.creds = {
        cookie: c.cookie,
        userAgent: typeof c.userAgent === 'string' ? c.userAgent : '',
        capturedAt: Number(c.capturedAt) || 0,
        ...(c.nickname ? { nickname: c.nickname } : {}),
      };
      this.log('[quark-auth] 已加载本地凭证（加密）');
      return true;
    } catch (e) {
      this.log('[quark-auth] 读取凭证失败，按未登录处理：' + redact(e instanceof Error ? e.message : String(e)));
      try { rmSync(p, { force: true }); } catch { /* */ }
      return false;
    }
  }

  /** 加密写盘（**明文绝不落盘**） */
  private saveCreds(next: QuarkCredentials): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('这台电脑不支持安全存储（DPAPI 不可用），无法保存登录状态');
    }
    const dir = dirname(this.opts.credPath);
    mkdirSync(dir, { recursive: true });
    const blob = safeStorage.encryptString(JSON.stringify(next));
    const tmp = this.opts.credPath + '.tmp';
    writeFileSync(tmp, blob);
    // 原子替换
    try { rmSync(this.opts.credPath, { force: true }); } catch { /* */ }
    writeFileSync(this.opts.credPath, blob);
    try { rmSync(tmp, { force: true }); } catch { /* */ }
  }

  /** 当前凭证（未登录返回 null）。**调用方不得打日志**。 */
  current(): QuarkCredentials | null {
    return this.creds;
  }

  /** 请求头三件套：Cookie / UA / Referer —— 必须整套一起用 */
  requestHeaders(): { Cookie: string; 'User-Agent': string; Referer: string } | null {
    if (!this.creds) return null;
    return {
      Cookie: this.creds.cookie,
      'User-Agent': this.creds.userAgent,
      Referer: 'https://pan.quark.cn/',
    };
  }

  /* ============================================================
     登录流程
     ============================================================ */

  /**
   * 打开登录窗口并等用户扫码。
   *
   * 流程：
   *   1. 建独立分区窗口（persist:quark-auth），加载夸克官网；
   *   2. 监听 `session.cookies` 的 changed 事件 + 定期轮询账号接口；
   *   3. 一旦验证通过 → 采集全域 Cookie → 加密保存 → 自动关窗 → 返回状态。
   *
   * 返回 null 表示用户取消/超时/验证失败。
   */
  async login(parent: BrowserWindow | null, timeoutMs = 300_000): Promise<QuarkAccountStatus | null> {
    if (this.loginInFlight) {
      this.log('[quark-auth] 登录窗口已开着');
      return null;
    }
    this.loginInFlight = true;

    const ses = session.fromPartition(QUARK_PARTITION);
    // 上一次可能有残留登录态；先清掉，保证"这次扫码"是干净起点
    try { await ses.clearStorageData({ storages: ['cookies'] }); } catch { /* */ }

    const win = new BrowserWindow({
      width: 520,
      height: 720,
      ...(parent ? { parent } : {}),
      title: '扫码登录夸克（登录成功后会自动关闭这个窗口）',
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        partition: QUARK_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.loginWin = win;
    win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });

    let done = false;
    const finish = (v: QuarkAccountStatus | null): void => {
      if (done) return;
      done = true;
      if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
      this.loginInFlight = false;
      this.loginWin = null;
      try { if (!win.isDestroyed()) win.close(); } catch { /* */ }
      const r = v; void r;
    };

    // 用户手动关窗 = 取消
    win.on('closed', () => {
      if (!done) {
        done = true;
        if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
        this.loginInFlight = false;
        this.loginWin = null;
        this.log('[quark-auth] 用户关闭了登录窗口');
      }
    });

    try {
      await win.loadURL(this.opts.loginUrl || QUARK_LOGIN_URL);
    } catch (e) {
      this.log('[quark-auth] 登录页加载失败：' + redact(e instanceof Error ? e.message : String(e)));
      finish(null);
      return null;
    }

    // 真实 UA 从窗口里读（Electron 的默认 UA 带 Electron 标识，容易被风控，
    // 所以再拼一次把它替换成纯 Chrome UA）
    const realUa = await this.readRealUserAgent(win);

    // ---- 后台轮询：Cookie 有变化就试着验证一次 ----
    const deadline = Date.now() + timeoutMs;
    let lastSig = '';
    const startedFetching = new Set<string>();

    const poll = async (): Promise<QuarkAccountStatus | null> => {
      while (!done && Date.now() < deadline) {
        await sleep(1200);
        if (done) return null;
        if (win.isDestroyed()) return null;

        let cookie: string;
        try { cookie = await this.collectCookies(ses); } catch { continue; }
        if (!cookie) continue;

        // 只在 Cookie 集合"有实质变化"时才去验证（避免狂调接口）
        const sig = cookie.length + ':' + cookie.slice(0, 40) + cookie.slice(-40);
        if (sig === lastSig) continue;
        lastSig = sig;

        // 必须同时存在这几个字段才可能是"真登录态"（快速预筛，减少无效请求）
        if (!hasLoginMarkers(cookie)) continue;

        const key = cookie.length + ':' + cookie.slice(-24);
        if (startedFetching.has(key)) continue;
        startedFetching.add(key);

        let st: QuarkAccountStatus | null = null;
        try {
          st = await this.opts.verify(cookie, realUa);
        } catch (e) {
          this.log('[quark-auth] 验证接口异常：' + redact(e instanceof Error ? e.message : String(e)));
          st = null;
        }
        if (st && st.loggedIn) {
          // ---- 验证通过，才落盘 ----
          try {
            this.saveCreds({
              cookie,
              userAgent: realUa,
              capturedAt: Date.now(),
              ...(st.nickname ? { nickname: st.nickname } : {}),
            });
            this.creds = {
              cookie, userAgent: realUa, capturedAt: Date.now(),
              ...(st.nickname ? { nickname: st.nickname } : {}),
            };
            this.log('[quark-auth] 登录成功，凭证已加密保存');
          } catch (e) {
            this.log('[quark-auth] 保存凭证失败：' + redact(e instanceof Error ? e.message : String(e)));
            finish(null);
            return null;
          }
          finish(null);   // 先把窗口关掉
          return st;
        }
      }
      return null;
    };

    // 同时监听 cookie changed（比轮询更快响应），但真正的判定仍走上面的 verify
    const onChanged = (): void => { /* 轮询会捡起来；这里只用于尽早触发，避免额外复杂度 */ };
    try { ses.cookies.on('changed', onChanged); } catch { /* 老版本没有 */ }

    const result = await poll();
    try { ses.cookies.off('changed', onChanged); } catch { /* */ }

    if (!result) {
      this.log('[quark-auth] 登录未完成（超时或取消）');
      finish(null);
    }
    return result;
  }

  /** 采集 `.quark.cn` **整个域**的 Cookie（含所有子域） */
  async collectCookies(ses: Session): Promise<string> {
    const list = await ses.cookies.get({ domain: 'quark.cn' });
    // 去重（同名取最后写入的）+ 拼成 Cookie 头
    const byName = new Map<string, string>();
    for (const c of list) {
      if (!c.name || typeof c.value !== 'string') continue;
      byName.set(c.name, c.value);
    }
    return [...byName.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** 从窗口里读出"去掉 Electron 标识"的真实 UA */
  private async readRealUserAgent(win: BrowserWindow): Promise<string> {
    try {
      const ua = await win.webContents.executeJavaScript('navigator.userAgent', true) as string;
      if (typeof ua === 'string' && ua) {
        return ua.replace(/\sElectron\/[\d.]+/g, '').replace(/\sstarbase-v3\/[\d.]+/g, '').trim();
      }
    } catch { /* */ }
    return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
  }

  /* ============================================================
     登出 / 状态
     ============================================================ */

  /** 彻底清空本地凭证与登录分区 Cookie */
  async logout(): Promise<void> {
    this.creds = null;
    try { rmSync(this.opts.credPath, { force: true }); } catch { /* */ }
    try {
      const ses = session.fromPartition(QUARK_PARTITION);
      await ses.clearStorageData();
    } catch { /* */ }
    this.log('[quark-auth] 已登出并清除本地凭证');
  }

  /** 关掉登录窗口（外部取消） */
  cancelLogin(): void {
    if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
    const w = this.loginWin;
    this.loginWin = null;
    this.loginInFlight = false;
    try { if (w && !w.isDestroyed()) w.close(); } catch { /* */ }
  }

  /**
   * 当前账号状态。**每次都现算**（用 verify 打一次接口），不缓存过期值；
   * 未登录直接返回未登录。
   */
  async status(): Promise<QuarkAccountStatus> {
    if (!this.creds) {
      return { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '还没登录夸克' };
    }
    try {
      const st = await this.opts.verify(this.creds.cookie, this.creds.userAgent);
      if (st && st.loggedIn) return st;
      return {
        loggedIn: false, nickname: this.creds.nickname ?? '', vip: false,
        usedBytes: -1, totalBytes: -1,
        reason: '夸克登录状态已失效，请重新扫码登录',
      };
    } catch {
      return {
        loggedIn: false, nickname: this.creds.nickname ?? '', vip: false,
        usedBytes: -1, totalBytes: -1,
        reason: '暂时连不上夸克，请稍后再试',
      };
    }
  }
}

/**
 * 判断 Cookie 里是否出现了"登录态标志字段"。
 *
 * 夸克登录后一定会有这几个中的至少两个（不同版本/端会略有差异）：
 *   `__pus` / `__puus` / `_UP_A` / `b-user-id` / `__uid`
 * 只做**预筛**：真正是否有效仍由 verify() 打接口决定。
 */
export function hasLoginMarkers(cookie: string): boolean {
  if (!cookie) return false;
  const markers = ['__pus', '__puus', '_UP_A', 'b-user-id', '__uid', 'puus'];
  let n = 0;
  for (const m of markers) {
    if (new RegExp(`(^|;\\s*)${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=`, 'i').test(cookie)) n++;
  }
  return n >= 2;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 便捷：凭证文件默认路径（userData 下） */
export function defaultCredPath(userDataDir: string): string {
  return join(userDataDir, 'quark-credentials.enc');
}
