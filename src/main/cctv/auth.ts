/**
 * **央视账号登录（解锁真 1080P / 蓝光）**。
 *
 * 与夸克的关键差异：央视**没有可用的开放接口**来"验证 Cookie 有效性"，
 * 而且我们要的不是 API 数据，是**播放器里那些需要登录才解锁的档位**。
 *
 * 所以策略是：
 *   · 登录窗与直播 `WebContentsView` **共用同一个持久化分区** `persist:cctv-auth`；
 *     登录成功后 Cookie 自动就位，直播页刷新一次即可用（不需要手工搬运）。
 *   · "是否已登录"的判定用**两条证据交叉**：
 *       ① 分区里出现了央视登录态 Cookie（`SSC`/`cctv_uid`/`uid` 等，存在且非空）；
 *       ② 登录窗里能读到"我的/退出登录/昵称"这类已登录 UI 痕迹。
 *     任一成立就算登录（宁可放过，不可误杀：判成未登录会让用户看不了 1080P）。
 *   · 登录成功后**自动关窗**并回调，让正在播的频道立刻刷新升档。
 *
 * 凭证不需要 extra 加密：Cookie 本身由 Chromium 存在该分区的加密存储里
 * （Windows 上是 DPAPI 保护的 Local State + Cookies 文件），我们不落任何明文。
 * 也因此这里**没有**"导出 Cookie"的代码 —— 不需要，也不该有。
 */
import { BrowserWindow, session, type Session } from 'electron';
import { CCTV_LOGIN_URL, CCTV_PARTITION } from '../../shared/constants';
import type { CctvAccountStatus } from '../../shared/ipc-contract';

/** 央视登录态可能用到的 Cookie 名（不同时期/不同端不一样，宁多勿少） */
const AUTH_COOKIE_NAMES: readonly string[] = [
  'SSC', 'ssc', 'cctv_uid', 'cctvuid', 'uid', 'userid', 'user_id',
  'cctv_token', 'token', 'access_token', 'login_status', 'is_login',
];

/** 页面上"已登录"的 UI 痕迹（用于交叉验证） */
const LOGGED_IN_UI = /(退出登录|个人中心|我的账号|我的收藏|欢迎你|已登录)/;

export interface CctvAuthOptions {
  readonly log?: (msg: string) => void;
  /**
   * **仅离线验收**：登录窗口加载本地 mock 页（主进程只在
   * `STARBASE_OFFLINE=1` + 回环地址时才允许覆盖，见 main.ts）。
   */
  readonly loginUrl?: string;
  /** 登录窗口里"已登录"的探测表达式（验收期可替换为读 mock 页标记） */
  readonly probeLoggedIn?: () => Promise<boolean>;
  /**
   * **仅自动化验收**：登录窗不 show（渲染照常，`STARBASE_HIDE_WINDOWS=1`）。
   * 验收红线要求零弹窗零抢焦点。
   */
  readonly hideWindow?: boolean;
}

export class CctvAuth {
  private readonly opts: CctvAuthOptions;
  private readonly log: (m: string) => void;
  private loginWin: BrowserWindow | null = null;
  private loginInFlight = false;
  private cancelWait: (() => void) | null = null;
  /** 最近一次成功登录的时间（诊断用） */
  private lastLoginAt = 0;

  constructor(opts: CctvAuthOptions = {}) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
  }

  /** 共用分区（登录窗与直播内嵌视图都用它） */
  ses(): Session {
    return session.fromPartition(CCTV_PARTITION);
  }

  /* ============================================================
     登录
     ============================================================ */

  /**
   * 打开央视官方登录窗，等用户登录完成后自动关窗。
   *
   * 保留原生的手机号/扫码登录方式：我们**不模拟任何登录动作**，
   * 只提供窗口 + 检测登录态。这样既不碰密码，也不会被风控认成脚本。
   */
  async openLoginWindow(parent: BrowserWindow | null, timeoutMs = 300_000): Promise<CctvAccountStatus | null> {
    if (this.loginInFlight) {
      this.log('[cctv-auth] 登录窗已经开着');
      return null;
    }
    this.loginInFlight = true;

    const ses = this.ses();
    const win = new BrowserWindow({
      width: 520,
      height: 700,
      ...(parent ? { parent } : {}),
      title: '登录央视（登录成功后会自动关闭这个窗口）',
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        partition: CCTV_PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.loginWin = win;
    if (!this.opts.hideWindow) win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });

    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
      this.loginInFlight = false;
      this.loginWin = null;
      try { if (!win.isDestroyed()) win.close(); } catch { /* */ }
    };

    win.on('closed', () => {
      if (!done) {
        done = true;
        if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
        this.loginInFlight = false;
        this.loginWin = null;
        this.log('[cctv-auth] 用户关闭了登录窗口');
      }
    });

    try {
      await win.loadURL(this.opts.loginUrl || CCTV_LOGIN_URL);
    } catch (e) {
      this.log('[cctv-auth] 登录页加载失败：' + (e instanceof Error ? e.message : String(e)));
      finish();
      return null;
    }

    // 轮询登录态（1.2s 一次，两个证据任一成立即通过）
    const deadline = Date.now() + timeoutMs;
    const poll = async (): Promise<boolean> => {
      while (!done && Date.now() < deadline) {
        await sleep(1200);
        if (done || win.isDestroyed()) return false;

        // ① Cookie 证据
        let hasCookie = false;
        try {
          const list = await ses.cookies.get({ domain: 'cctv.com' });
          hasCookie = list.some((c) => AUTH_COOKIE_NAMES.includes(c.name) && String(c.value || '').length > 0);
        } catch (e) { /* 读不到就当没有 */ }

        // ② UI 证据（可选注入器，验收期用 mock）
        let hasUi = false;
        try {
          hasUi = this.opts.probeLoggedIn
            ? await this.opts.probeLoggedIn()
            : await this.probeLoggedInUi(win);
        } catch (e) { /* */ }

        if (hasCookie || hasUi) {
          this.lastLoginAt = Date.now();
          this.log(`[cctv-auth] 检测到登录态（cookie=${hasCookie} ui=${hasUi}），自动关窗`);
          finish();
          return true;
        }
      }
      return false;
    };

    const ok = await poll();
    if (!ok) {
      this.log('[cctv-auth] 登录未完成（超时或取消）');
      finish();
      return null;
    }
    return await this.status();
  }

  /** 在登录窗里找"已登录"痕迹（不存在/报错都算未登录） */
  private async probeLoggedInUi(win: BrowserWindow): Promise<boolean> {
    if (!win || win.isDestroyed()) return false;
    const text = await win.webContents.executeJavaScript(
      'document.body ? document.body.innerText.slice(0, 4000) : ""', true,
    ) as string;
    return typeof text === 'string' && LOGGED_IN_UI.test(text);
  }

  /** 取消登录（外部调用） */
  cancelLogin(): void {
    if (this.cancelWait) { this.cancelWait(); this.cancelWait = null; }
    const w = this.loginWin;
    this.loginWin = null;
    this.loginInFlight = false;
    try { if (w && !w.isDestroyed()) w.close(); } catch { /* */ }
  }

  /* ============================================================
     状态 / 登出
     ============================================================ */

  /**
   * 当前登录态。
   *
   * **只读分区 Cookie，不联网、不调接口** —— 这样它能被 100% 离线的测试覆盖，
   * 也不会在"检测登录态"这件小事上多打一次央视接口。
   */
  async status(): Promise<CctvAccountStatus> {
    try {
      const list = await this.ses().cookies.get({ domain: 'cctv.com' });
      const hit = list.find((c) => AUTH_COOKIE_NAMES.includes(c.name) && String(c.value || '').length > 0);
      if (!hit) {
        return { loggedIn: false, nickname: '', reason: '还没登录央视（登录后可解锁 1080P / 蓝光）' };
      }
      // 昵称：优先找非敏感标识，**绝不回显手机号全号**
      const nick = pickNickname(list);
      return { loggedIn: true, nickname: nick, reason: '' };
    } catch (e) {
      return { loggedIn: false, nickname: '', reason: '读取央视登录状态失败：' + (e instanceof Error ? e.message : String(e)) };
    }
  }

  /** 登出：清空该分区的全部会话数据（Cookie + 存储 + 缓存） */
  async logout(): Promise<void> {
    this.lastLoginAt = 0;
    try {
      await this.ses().clearStorageData();
      this.log('[cctv-auth] 已清空央视会话数据');
    } catch (e) {
      this.log('[cctv-auth] 清空会话失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }

  /** 诊断：最近一次登录时间 */
  lastLoginTime(): number { return this.lastLoginAt; }

  /** 登录窗是否开着 */
  isLoginOpen(): boolean { return this.loginInFlight; }
}

/**
 * 从 Cookie 里挑一个安全的昵称/标识。
 *
 * 优先 `cctv_uid` / `uid`（通常是一串数字，取后 4 位掩码显示），
 * 如果只有手机号形态的值，**一定要打码**（只留前 3 后 4）。
 */
export function pickNickname(cookies: readonly { name: string; value: string }[]): string {
  const prefer = ['cctv_uid', 'cctvuid', 'uid', 'userid', 'user_id'];
  for (const n of prefer) {
    const c = cookies.find((x) => x.name === n && String(x.value || '').length > 0);
    if (c) {
      const v = String(c.value);
      return v.length <= 6 ? v : '…' + v.slice(-4);
    }
  }
  // 兜底：找一个可能是手机号的，打码
  for (const c of cookies) {
    const v = String(c.value || '');
    if (/^1\d{10}$/.test(v)) return v.slice(0, 3) + '****' + v.slice(-4);
  }
  return '已登录';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
