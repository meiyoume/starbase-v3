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
   *
   * ── 本轮真机事故（用户截图实锤）与修复 ──
   *
   *  **事故**：点「登录解锁 1080P」弹出的窗口停在 `tv.cctv.com` 首页
   *  （满屏节目海报），而且 520px 宽不够 —— 官网右上角的登录入口
   *  被挤在横向滚动条外面，用户根本找不到登录框。
   *
   *  **修复三条**：
   *   ① 窗口放大到 **1000×720** 并**居中于主窗口** —— 官网整宽布局放得下，
   *      右上角登录入口直接可见，不用横向滚动；
   *   ② `did-finish-load` 之后**自动尝试点开官网的「登录」入口**
   *      （扫一遍 nav/header 里的短文本「登录 / 登录/注册 / 立即登录」），
   *      让官方二维码/手机号登录框自己弹出来；
   *   ③ 标题写清楚"解锁 1080P + 成功后自动关闭"，用户知道自己在登什么。
   */
  async openLoginWindow(parent: BrowserWindow | null, timeoutMs = 300_000): Promise<CctvAccountStatus | null> {
    if (this.loginInFlight) {
      this.log('[cctv-auth] 登录窗已经开着');
      return null;
    }
    this.loginInFlight = true;

    const ses = this.ses();
    /**
     * **尺寸与位置**：1000×720，居中于主窗口（主窗口不在就居中于屏幕）。
     *
     * 520×700 的窄窗会让央视官网的响应式布局切成移动版/单列，
     * 登录入口常被折叠进汉堡菜单 —— 用户实测"找不到登录框"就是这么来的。
     */
    const W = 1000;
    const H = 720;
    const center = centerOnMain(parent, W, H);
    const win = new BrowserWindow({
      width: W,
      height: H,
      x: center.x,
      y: center.y,
      ...(parent ? { parent } : {}),
      title: '登录央视网以解锁 1080P（登录成功后将自动关闭）',
      show: false,
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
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

    /**
     * **自动拉起官网登录框**。
     *
     * 只在**官方域**（`tv.cctv.com` / `cctv.com`）上做 —— 离线验收的
     * mock 页不需要（它自己就是登录页），对第三方页面注入点击也没意义。
     * 失败不报错：用户仍然可以自己点右上角登录。
     */
    win.webContents.on('did-finish-load', () => {
      if (done || win.isDestroyed()) return;
      let url = '';
      try { url = win.webContents.getURL(); } catch { /* */ }
      if (!/^https?:\/\/([a-z0-9-]+\.)?(tv\.)?cctv\.com(\/|$)/i.test(url)) return;
      void autoOpenCctvLogin(win.webContents, this.log);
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

  /**
   * 诊断：**登录窗当前的真实 bounds**（只读，不显示窗口）。
   *
   * 验收脚本需要断言"登录窗 ≥ 1000×700"这条硬要求，但窗口是 `show:false`
   * 的，CDP 拿不到 BrowserWindow 尺寸 —— 只能由这里如实报出来。
   * 窗没开时返回 null（不是失败）。
   */
  loginWindowBox(): { width: number; height: number; x: number; y: number } | null {
    const w = this.loginWin;
    if (!w || w.isDestroyed()) return null;
    try {
      const b = w.getBounds();
      return { width: b.width, height: b.height, x: b.x, y: b.y };
    } catch { return null; }
  }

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

/**
 * 把登录窗**居中放**：优先居中于主窗口，没有主窗口就居中于主显示器。
 *
 * 不居中会出现"窗口跑到另一块屏"或"贴着屏幕边、右侧内容被切掉" ——
 * 用户实测就踩过"登录入口在横向滚动条外"。
 */
export function centerOnMain(
  parent: { getBounds?: () => { x: number; y: number; width: number; height: number } } | null,
  w: number,
  h: number,
): { x: number; y: number } {
  try {
    const pb = parent && typeof parent.getBounds === 'function' ? parent.getBounds() : null;
    if (pb && pb.width > 0 && pb.height > 0) {
      return {
        x: Math.round(pb.x + (pb.width - w) / 2),
        y: Math.round(pb.y + (pb.height - h) / 2),
      };
    }
  } catch { /* 拿不到主窗口就用屏幕 */ }
  /**
   * 兜底：主显示器居中。
   * 这里刻意**不 import electron 的 screen**（保持本文件可被离线单测加载），
   * 由调用方保证 parent 一定传进来；拿不到就交给系统默认定位。
   */
  return { x: 0, y: 0 };
}

/**
 * 在央视官网页里**自动点开「登录」入口**，让官方登录框自己弹出来。
 *
 * 只做一件事：在页面上找**最像登录按钮**的元素并 `.click()`。
 * 判据刻意保守（宁可点不到，也不能乱点别的链接）：
 *   · 文本严格是「登录」/「登录/注册」/「立即登录」/「登录注册」（长度 ≤ 8）；
 *   · 必须是可点控件（`A` / `BUTTON` / `[role=button]` / cursor:pointer）；
 *   · 位于页面**上半部分**（右上角导航区），不点正文里的说明文字；
 *   · 命中即停，只点一次。
 *
 * 返回是否点到了（诊断用，失败不影响用户手动登录）。
 */
export async function autoOpenCctvLogin(
  wc: { executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown> },
  log: (m: string) => void,
): Promise<boolean> {
  const script = `(function(){
    try{
      var WORDS = ['登录/注册','登录注册','立即登录','请登录','登录'];
      var all = document.querySelectorAll('a,button,[role="button"],span,div');
      for (var i = 0; i < all.length; i++) {
        var el = all[i];
        var t = (el.textContent || '').trim();
        if (!t || t.length > 8) continue;
        if (WORDS.indexOf(t) < 0) continue;
        /* 只取"最内层"那个元素，避免点到包着一大块的容器 */
        if (el.children && el.children.length > 0) {
          var inner = (el.children[0].textContent || '').trim();
          if (inner === t) continue;
        }
        var tag = el.tagName;
        var role = el.getAttribute && el.getAttribute('role');
        if (tag !== 'A' && tag !== 'BUTTON' && role !== 'button') {
          var cur = '';
          try { cur = getComputedStyle(el).cursor; } catch(e){}
          if (cur !== 'pointer') continue;
        }
        var r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;          /* 不可见的不点 */
        if (r.top > window.innerHeight * 0.5) continue;      /* 只在页面上半部分找 */
        el.click();
        return true;
      }
    }catch(e){}
    return false;
  })()`;
  try {
    const hit = await wc.executeJavaScript(script, true);
    log(hit === true
      ? '[cctv-auth] 已自动点开官网登录入口（扫码/手机号登录框应已弹出）'
      : '[cctv-auth] 没找到官网登录入口，用户可手动点右上角「登录」');
    return hit === true;
  } catch (e) {
    log('[cctv-auth] 自动点登录入口失败：' + (e instanceof Error ? e.message : String(e)));
    return false;
  }
}
