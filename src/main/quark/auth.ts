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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
   * **分区 Cookie 回读器**（第二层持久化兜底）。
   *
   * 加密凭证文件缺失 / 解密失败 / 刚重启还没恢复时，去 `persist:quark-auth`
   * 会话分区里把真实 Cookie 捞回来。
   *
   * 为什么需要这一层：加密文件是"我们自己写的"，而分区 Cookie 是 **Chromium 自己**
   * 在 `userData/Partitions/quark-auth` 里维护的持久化数据 —— 两套独立的落盘路径。
   * 只要其中一套活着，用户就不该被迫重新扫码。
   */
  readonly readPartitionCookies?: () => Promise<string>;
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

  /** 启动时加载已保存的凭证（解密）。失败就当未登录，但**绝不删除文件**。 */
  loadSaved(): boolean {
    if (this.creds) return true;
    const p = this.opts.credPath;
    if (!existsSync(p)) {
      this.log('[quark-auth] 没有本地凭证文件（首次启动或已登出）');
      return false;
    }
    try {
      const blob = readFileSync(p);
      if (!safeStorage.isEncryptionAvailable()) {
        /**
         * ⚠ **不删文件**。
         * 旧实现这里 `rmSync(p)` —— 如果那一刻 DPAPI 恰好不可用（系统服务没起来、
         * 换了系统账户、远程桌面会话切换中），用户的登录态就被**永久删除**了，
         * 只能重新扫码。现在只报告，让 `restoreFromPartition()` 兜底。
         */
        this.log('[quark-auth] 系统暂不支持加密存储，先按未登录处理（文件保留）');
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
      this.log(`[quark-auth] 已加载本地凭证（加密，Cookie ${cookieCount(this.creds.cookie)} 项）`);
      return true;
    } catch (e) {
      /**
       * ⚠ **同样不删文件**。
       * 解密失败可能是"这次的 DPAPI 调用偶发失败"，下次启动就好了；
       * 直接删掉等于把可恢复的问题变成永久问题。分区兜底会把新凭证写回来覆盖它。
       */
      this.log('[quark-auth] 读取凭证失败（文件保留，走分区兜底）：'
        + redact(e instanceof Error ? e.message : String(e)));
      return false;
    }
  }

  /**
   * **第二层持久化兜底**：从 `persist:quark-auth` 会话分区回读 Cookie。
   *
   * 触发条件（任意一条）：
   *   · 加密凭证文件不存在；
   *   · 解密失败（换了机器/系统账户、文件损坏）；
   *   · 刚重启，`loadSaved()` 还没拿到东西。
   *
   * 拿到后**立刻重新加密落盘** —— 这样即使下次分区又被清掉（Chromium 偶尔
   * 会因为版本升级重建 Partitions 目录），加密文件仍在。
   *
   * 返回是否成功恢复。
   */
  async restoreFromPartition(): Promise<boolean> {
    if (this.creds) return true;
    if (!this.opts.readPartitionCookies) return false;
    let cookie = '';
    try {
      cookie = await this.opts.readPartitionCookies();
    } catch (e) {
      this.log('[quark-auth] 分区 Cookie 回读失败：' + redact(e instanceof Error ? e.message : String(e)));
      return false;
    }
    if (!cookie) {
      this.log('[quark-auth] 分区里没有夸克 Cookie（确实没登录过）');
      return false;
    }
    if (!hasLoginMarkers(cookie)) {
      this.log(`[quark-auth] 分区里有 ${cookieCount(cookie)} 项 Cookie 但没有登录标志字段，忽略`);
      return false;
    }
    const ua = defaultUserAgent();
    this.creds = { cookie, userAgent: ua, capturedAt: Date.now() };
    this.log(`[quark-auth] 已从分区回读登录态（Cookie ${cookieCount(cookie)} 项），重新落盘`);
    try {
      this.saveCreds(this.creds);
    } catch (e) {
      /** 落盘失败不影响本次使用 —— 内存里已经有了，用户至少这次不用重扫 */
      this.log('[quark-auth] 回读后重新落盘失败：' + redact(e instanceof Error ? e.message : String(e)));
    }
    return true;
  }

  /**
   * **覆盖式保存**（供上层在拿到更完整 Cookie 时调用，例如登录后补采 drive-pc 字段）。
   * 会同时更新内存与磁盘。
   */
  persist(cookie: string, userAgent: string, nickname?: string): boolean {
    if (!cookie) return false;
    const next: QuarkCredentials = {
      cookie,
      userAgent: userAgent || defaultUserAgent(),
      capturedAt: Date.now(),
      ...(nickname ? { nickname } : {}),
    };
    try {
      this.saveCreds(next);
      this.creds = next;
      this.log(`[quark-auth] 凭证已更新并落盘（Cookie ${cookieCount(cookie)} 项）`);
      return true;
    } catch (e) {
      this.log('[quark-auth] 保存凭证失败：' + redact(e instanceof Error ? e.message : String(e)));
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
    const tmp = `${this.opts.credPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, blob);
    // 真原子替换（先落盘再 rename，避免写入中途崩溃破坏凭证）
    try {
      renameSync(tmp, this.opts.credPath);
    } catch {
      try { rmSync(this.opts.credPath, { force: true }); } catch { /* */ }
      renameSync(tmp, this.opts.credPath);
    }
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

        // v5.2.0：用 SHA-1 完整哈希检测 Cookie 变化，避免中段核心字段等长刷新被首尾切片漏检
        const sig = createHash('sha1').update(cookie).digest('hex');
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
    return buildCookieHeader(list);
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

  /** 诊断：当前内存里是否持有凭证（**不返回内容**） */
  hasCreds(): boolean { return !!this.creds; }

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
   * 当前账号状态。
   *
   * ⚠⚠ **这里是"退出重开就变未登录"的第二个根因，别再退回旧写法。**
   *
   * 旧实现：`verify()` 返回 null（网络超时 / 接口 500 / 字段结构变了 / 风控页）
   * → 直接返回 `loggedIn:false`。用户重开软件时恰好碰上网络抖动，
   * 界面就变成"还没登录夸克"，还以为凭证丢了 —— 实际上 Cookie 一直好着。
   *
   * 现在三条分支：
   *  ① 远端**明确**说未登录（`verify` 返回 `loggedIn:false` 且带了明确原因）
   *     或抛了 AUTH 类错误 → 才算失效；
   *  ② 远端**拿不到结论**（null / 网络异常 / 超时）→ **保持已登录**
   *     并标记 `stale`，界面只轻提示"状态刷新中"；
   *  ③ 成功 → 用远端数据（顺手回写昵称，供下次秒显）。
   *
   * 判据的关键：**本地有没有 Cookie** 是"是否登录"的唯一依据；
   * 远端接口只负责"补充昵称/容量"和"明确宣告失效"。
   */
  async status(): Promise<QuarkAccountStatus> {
    if (!this.creds) {
      return { loggedIn: false, nickname: '', vip: false, usedBytes: -1, totalBytes: -1, reason: '还没登录夸克' };
    }
    const fallbackNick = this.creds.nickname ?? '';
    try {
      const st = await this.opts.verify(this.creds.cookie, this.creds.userAgent);

      /**
       * `null` = **没有结论**（网络失败/字段变化）。
       * 这**不是**"未登录" —— 保持登录态。
       */
      if (!st) {
        this.log('[quark-auth] 账号接口没有返回结论（网络/字段问题），保持本地登录态');
        return {
          loggedIn: true, nickname: fallbackNick, vip: false,
          usedBytes: -1, totalBytes: -1,
          reason: '状态刷新中（网络不稳，已保持登录）',
          stale: true,
        };
      }

      /**
       * `st.loggedIn === false` 只有 verify 实现**明确**判定失效时才会返回
       * （HTTP 401 / 夸克 31001 等登录失效码）。这时才真的按未登录处理。
       */
      if (!st.loggedIn) {
        this.log('[quark-auth] 服务端明确判定登录失效');
        return {
          loggedIn: false, nickname: fallbackNick, vip: false,
          usedBytes: -1, totalBytes: -1,
          reason: st.reason || '夸克登录状态已失效，请重新扫码登录',
        };
      }

      // 成功：回写昵称（下次启动即使接口挂了也能显示出是谁）
      if (st.nickname && st.nickname !== this.creds.nickname) {
        try {
          this.creds = { ...this.creds, nickname: st.nickname };
          this.saveCreds(this.creds);
        } catch { /* 回写失败无所谓 */ }
      }
      return { ...st, stale: false };
    } catch (e) {
      /**
       * 抛异常 = 网络层直接炸了（DNS/超时/证书）。同样**不是**未登录。
       * 只有错误码是 AUTH 时才降级。
       */
      const msg = e instanceof Error ? e.message : String(e);
      const isAuthError = /登录状态已失效|请重新扫码|AUTH/i.test(msg);
      this.log('[quark-auth] 账号状态查询异常：' + redact(msg) + (isAuthError ? '（判定失效）' : '（保持登录）'));
      if (isAuthError) {
        return {
          loggedIn: false, nickname: fallbackNick, vip: false,
          usedBytes: -1, totalBytes: -1,
          reason: '夸克登录状态已失效，请重新扫码登录',
        };
      }
      return {
        loggedIn: true, nickname: fallbackNick, vip: false,
        usedBytes: -1, totalBytes: -1,
        reason: '状态刷新中（暂时连不上夸克，已保持登录）',
        stale: true,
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

/** Cookie 串里有几项（诊断用；**不含任何值**） */
export function cookieCount(cookie: string): number {
  if (!cookie) return 0;
  return cookie.split(';').filter((s) => s.trim().includes('=')).length;
}

/** Chromium Cookie 的最小形状（只取去重需要的字段） */
export interface RawCookie {
  readonly name?: string;
  readonly value?: string;
  readonly domain?: string;
  readonly path?: string;
  readonly expirationDate?: number;
}

/**
 * **把多个子域的 Cookie 合成一个合法的 `Cookie:` 头**。
 *
 * ⚠⚠ 这是"夸克接口 HTTP 400"的第二个真根因。
 *
 * `session.cookies.get({ domain: 'quark.cn' })` 会同时返回
 * `.quark.cn` / `pan.quark.cn` / `drive-pc.quark.cn` 下的记录，
 * **同名 Cookie 会出现多条**（`__pus`、`__puus`、`ctoken`、`__uid` 都常见）。
 * 旧实现用 `Map.set(name, value)` 后遍历 —— 看似去重了，但实际有两个漏洞：
 *   ① `Map` 的插入顺序决定"留下谁"，而 Chromium 返回顺序**不保证**
 *      （不同版本/不同写入顺序下会变），于是这次留下的可能是**旧值**；
 *   ② 完全没过滤非法字符：Cookie 值里带换行（多行粘贴、被截断的 Base64）
 *      会让整个 `Cookie` 头变成非法格式，网关直接 400。
 *
 * 现在的规则：
 *   · **按 name 去重，只保留一条**；
 *   · 优先级：`drive-pc.quark.cn` > `pan.quark.cn` > `.quark.cn`（父域）> 其它；
 *     同优先级下取 `expirationDate` **更晚**的那条（更新鲜）；
 *   · 名字/值里出现 `;`、`,`、空白、控制字符的直接丢弃（那是脏数据）；
 *   · 输出按 name 字典序，保证**同样的输入总是得到同样的头**（便于排障比对）。
 *
 * 为什么优先子域：`drive-pc` / `pan` 上的是"当前这套客户端"下发的，
 * 父域 `.quark.cn` 上常残留其它产品线（如网盘商城）写的老值。
 */
export function buildCookieHeader(list: readonly RawCookie[]): string {
  /** name → { value, score } —— score 越大越优先 */
  const best = new Map<string, { value: string; score: number }>();

  const domainScore = (d: string): number => {
    const host = String(d || '').toLowerCase().replace(/^\./, '');
    if (host === 'drive-pc.quark.cn') return 4;
    if (host === 'pan.quark.cn') return 3;
    if (host === 'drive-h.quark.cn') return 2;
    if (host === 'quark.cn') return 1;
    return 0;
  };

  /** name 必须是不含分隔符/空白/控制字符的 token */
  const isCleanName = (s: string): boolean => /^[^\s;,\u0000-\u001f\u007f]+$/.test(s);
  /**
   * 值只挡**真正会破坏 Cookie 头**的字符：分号、逗号、空白、控制字符。
   * `=` 必须放行 —— `__pus` 这类 Base64 值天然带 `=` 填充，
   * 挡掉它等于把正常凭据扔了（这一步曾误伤过，务必保留）。
   */
  const isCleanValue = (s: string): boolean => !/[;,\s\u0000-\u001f\u007f]/.test(s);

  for (const c of list) {
    const name = String(c.name ?? '').trim();
    const value = String(c.value ?? '');
    if (!name || !value) continue;
    if (!isCleanName(name)) continue;
    if (!isCleanValue(value)) continue;

    const score = domainScore(String(c.domain ?? '')) * 1e13 + (Number(c.expirationDate) || 0);
    const cur = best.get(name);
    if (!cur || score > cur.score) best.set(name, { value, score });
  }

  return [...best.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v.value}`)
    .join('; ');
}

/** 把一条 `Set-Cookie` 原始串拆成 name/value */
function parseSetCookie(raw: string): { name: string; value: string } | null {
  const first = String(raw || '').split(';')[0] ?? '';
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;
  return { name, value };
}

/**
 * **把响应里的 `Set-Cookie` 合并回现有 Cookie 头**。
 *
 * ⚠⚠ 这是「点开视频就报登录失效」的**真根因之一**。
 *
 * 夸克登录后，`drive-pc.quark.cn` 的响应会通过 `Set-Cookie` **刷新 `__puus`**
 * （它是直链签名/风控校验强依赖的字段）。旧实现只单向使用启动时那份 Cookie：
 *   · 页面上的 `file/sort` 能过（它不校验 `__puus` 新鲜度）—— 所以目录能列出来；
 *   · 但 `file/download` 要的是"当前这一代"的 `__puus`，
 *     拿到旧值就回 `code=31001`（登录失效）—— 于是"目录正常、点播报失效"。
 *
 * 现在每次响应都把新值吸收回来，并同步落盘（见 `absorbSetCookies`）。
 *
 * 规则：
 *   · 只接受**同名覆盖**（新值替换旧值），不新增我们不认识的字段之外的东西；
 *   · 空值 = 服务端要求删除（例如登出），直接丢弃该项；
 *   · 输出仍按 name 排序，保证同样的输入得到同样的头。
 */
export function mergeSetCookies(
  currentHeader: string,
  setCookies: readonly string[],
): { cookie: string; changed: boolean } {
  const Map0 = new Map<string, string>();
  for (const part of String(currentHeader || '').split(';')) {
    const t = part.trim();
    if (!t) continue;
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    Map0.set(t.slice(0, eq).trim(), t.slice(eq + 1));
  }

  let changed = false;
  for (const raw of setCookies) {
    const kv = parseSetCookie(raw);
    if (!kv) continue;
    if (!kv.value) {
      if (Map0.delete(kv.name)) changed = true;
      continue;
    }
    if (Map0.get(kv.name) !== kv.value) {
      Map0.set(kv.name, kv.value);
      changed = true;
    }
  }
  if (!changed) return { cookie: String(currentHeader || ''), changed: false };

  return {
    cookie: [...Map0.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('; '),
    changed: true,
  };
}

/** 兜底 UA（与登录窗一致：去掉 Electron 标识的桌面 Chrome） */
export function defaultUserAgent(): string {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 便捷：凭证文件默认路径（userData 下） */
export function defaultCredPath(userDataDir: string): string {
  return join(userDataDir, 'quark-credentials.enc');
}
