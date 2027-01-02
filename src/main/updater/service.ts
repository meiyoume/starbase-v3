/**
 * **应用内自动更新引擎**（v3.5.0）。
 *
 * 对接本仓的标准 GitHub Release 产物：
 *   · `Starbase-vX.Y.Z-Win-x64-Setup.exe`
 *   · `SHA256SUMS.txt`
 *
 * 设计取舍（都是"不依赖复杂外部服务"的具体体现）：
 *   · 用 GitHub 的公开 REST API 查最新 release，不引入 update server；
 *   · 下载走 Node 的流式 `https`，边写盘边回进度，可取消；
 *   · 校验用 release 里那份 `SHA256SUMS.txt`，不信任任何"服务端说没事"；
 *   · **`STARBASE_OFFLINE=1` 时一行网络请求都不发**（离线审计硬闸），
 *     这条在 `check()` / `download()` 的入口就先判，不走"请求了再拦"。
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { OFFLINE_ENV_KEY } from '../../shared/constants';
import {
  type AppError, type Result, type UpdatePhase, type UpdateState,
  appError, fail, ok,
} from '../../shared/types';

/* ============================================================
   常量
   ============================================================ */

/** 本仓的 GitHub 坐标（与发布脚本一致） */
export const REPO_OWNER = 'meiyoume';
export const REPO_NAME = 'starbase-v3';
export const RELEASES_API = `https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest`;
/** 手动下载兜底页（网络受限用户） */
export const RELEASES_PAGE = `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases`;

/**
 * **CNB 镜像（国内直连优先，v4.6.5）**。
 *
 * CNB 与 GitHub 同 tag 同附件、无需 token：发布页 HTML 可匿名解析出最新 tag
 * 与附件清单，附件直链是确定性的 `/-/releases/download/<tag>/<name>?share=true`。
 * 检查更新与下载都先走这里，失败或解析不到再回退 GitHub。
 */
export const CNB_REPO_URL = `https://cnb.cool/${REPO_OWNER}/${REPO_NAME}`;
export const CNB_RELEASES_PAGE = `${CNB_REPO_URL}/-/releases`;
export function cnbAssetUrl(tag: string, name: string): string {
  return `${CNB_REPO_URL}/-/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}?share=true`;
}

/** 请求超时（用户要求 10s） */
const HTTP_TIMEOUT_MS = 10000;
/** 安装包命名：`Starbase-v3.5.0-Win-x64-Setup.exe` */
const SETUP_RE = /^Starbase-v(\d+\.\d+\.\d+)-Win-x64-Setup\.exe$/i;
const SUMS_NAME = 'SHA256SUMS.txt';

/* ============================================================
   GitHub 令牌（本仓是私有仓，匿名 API 一律 404）
   ============================================================ */

/**
 * 读一个可用的 GitHub token。
 *
 * 本仓（`meiyoume/starbase-v3`）是**私有仓库**：匿名调
 * `releases/latest` 会直接 404，release 资产也拉不动。
 * 更新引擎必须带上 token 才能工作。
 *
 * 取值顺序（先显式、再工具链约定）：
 *  ① `STARBASE_GH_TOKEN` —— 本应用专用
 *  ② `GH_TOKEN` / `GITHUB_TOKEN` —— GitHub 通用约定
 *  ③ `gh` CLI 的 `hosts.yml` —— 用户已经 `gh auth login` 过时直接复用，
 *     不需要再手工配一遍（这台机器上就是这种情况）
 *
 * 只读文件、不落盘、不进日志。**公开仓库下这段完全不必要**，
 * 但带上也无害（GitHub 对已授权请求的配额更高）。
 */
export function readGithubToken(env: NodeJS.ProcessEnv = process.env): string {
  for (const k of ['STARBASE_GH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']) {
    const v = (env[k] || '').trim();
    if (v) return v;
  }
  /** gh CLI 的配置文件位置（Windows 与类 Unix 各一处） */
  const candidates = [
    process.env['APPDATA'] ? join(process.env['APPDATA'], 'GitHub CLI', 'hosts.yml') : '',
    process.env['XDG_CONFIG_HOME'] ? join(process.env['XDG_CONFIG_HOME'], 'gh', 'hosts.yml') : '',
    process.env['HOME'] ? join(process.env['HOME'], '.config', 'gh', 'hosts.yml') : '',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (!existsSync(p)) continue;
      const txt = readFileSync(p, 'utf8');
      /**
       * 只认 `github.com:` 这一段下的 `oauth_token:`。
       * hosts.yml 是嵌套 YAML，但不值得为此引入解析库 ——
       * 结构固定，按"找到 github.com 段 → 段内第一个 oauth_token"取即可。
       */
      const at = txt.indexOf('github.com:');
      if (at === -1) continue;
      const seg = txt.slice(at);
      const m = /oauth_token:\s*(\S+)/.exec(seg);
      if (m && m[1]) return m[1].replace(/^["']|["']$/g, '').trim();
    } catch { /* 读不到就试下一个 */ }
  }
  /**
   * 最后一条路：直接问 gh 要。
   *
   * ⚠ **Windows 上 token 不在 hosts.yml 里** —— gh 把它存进了
   * Credential Manager，hosts.yml 只剩 `users:` / `user:` 两行
   * （这台机器实测就是这样，读文件永远拿不到 token）。
   * `gh auth token` 是官方出口，会自己从凭据管理器取。
   *
   * 用 spawnSync + 1.5s 超时：gh 不在 PATH 或没登录时立刻失败，
   * 绝不拖慢启动。结果只留在内存，不落盘、不进日志。
   */
  try {
    const r = spawnSync('gh', ['auth', 'token'], {
      encoding: 'utf8', timeout: 1500, windowsHide: true,
    });
    const t = (r.stdout || '').trim();
    if (r.status === 0 && /^[A-Za-z0-9_\-]{20,}$/.test(t)) return t;
  } catch { /* gh 不在 PATH / 没登录 */ }
  return '';
}

/** 带不带 token 都行：返回附加的认证头 */
function authHeaders(token: string): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/* ============================================================
   类型
   ============================================================ */

export type { UpdatePhase, UpdateState };

export const INITIAL_UPDATE_STATE: UpdateState = {
  phase: 'idle',
  currentVersion: '',
  latestVersion: '',
  releaseTitle: '',
  releaseNotes: '',
  releaseUrl: CNB_RELEASES_PAGE,
  publishedAt: '',
  assetSize: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  percent: -1,
  bytesPerSec: 0,
  message: '',
  lastCheckedAt: 0,
};

/** GitHub API 里我们真正用到的字段（宽松解析，缺字段不算错） */
interface GhAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
  readonly size?: unknown;
  /** 私有仓下载要走这个（`.../releases/assets/<id>`），配 `Accept: octet-stream` */
  readonly url?: unknown;
  readonly id?: unknown;
}
interface GhRelease {
  readonly tag_name?: unknown;
  readonly name?: unknown;
  readonly body?: unknown;
  readonly html_url?: unknown;
  readonly published_at?: unknown;
  readonly assets?: unknown;
}

export interface UpdateServiceOptions {
  /** 应用当前版本 */
  readonly currentVersion: string;
  /** `userData/updates` 目录（由调用方传，便于测试） */
  readonly updatesDir: string;
  /** 状态变化回调（主进程据此推送 IPC 事件） */
  readonly onState?: (s: UpdateState) => void;
  /** 日志 */
  readonly log?: (line: string) => void;
  /** 注入 fetch（测试用） */
  readonly fetchImpl?: typeof fetch;
  /** 注入"离线"判断（测试用）；默认读环境变量 */
  readonly offline?: boolean;
  /**
   * GitHub 令牌（私有仓必需）。
   * 不传则走 `readGithubToken()`（环境变量 → gh CLI 配置）。传空串 = 强制匿名。
   */
  readonly token?: string;
  /** 注入 spawn（测试用；安装时拉起 Setup.exe） */
  readonly spawnImpl?: typeof spawn;
  /** 注入"退出当前应用"（测试用） */
  readonly quit?: () => void;
  /** 注入清理回调（安装前停 mpv / 落盘记录） */
  readonly beforeInstall?: () => Promise<void> | void;
  /** 注入时钟 */
  readonly now?: () => number;
}

/* ============================================================
   纯函数（全部可单测，零副作用）
   ============================================================ */

/**
 * **Semver 比较**：`a > b` 返回 1，`a < b` 返回 -1，相等 0。
 *
 * 只处理 `X.Y.Z` 三段数字（可能带 `v` 前缀、可能带 `-beta` 预发布后缀）。
 * 预发布后缀一律视为**低于**同号正式版（`3.5.0-beta < 3.5.0`），
 * 这是 Semver 的规范行为，也是"装了 beta 的人不该被判成最新"的依据。
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.num[i]! !== pb.num[i]!) return pa.num[i]! > pb.num[i]! ? 1 : -1;
  }
  /** 都有预发布 → 逐段比；一个有一个没有 → 有后缀的那个更小 */
  if (pa.pre && !pb.pre) return -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && pb.pre) return pa.pre === pb.pre ? 0 : (pa.pre > pb.pre ? 1 : -1);
  return 0;
}

function parseSemver(v: string): { num: [number, number, number]; pre: string } | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(v || '').trim());
  if (!m) return null;
  return {
    num: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ?? '',
  };
}

export interface ReleaseInfo {
  readonly version: string;
  readonly title: string;
  readonly notes: string;
  readonly pageUrl: string;
  readonly publishedAt: string;
  /** Setup.exe 直链（找不到为空） */
  readonly setupUrl: string;
  readonly setupSize: number;
  /** SHA256SUMS.txt 直链（找不到为空） */
  readonly sumsUrl: string;
  /** 本次 release 的来源（决定下载优先级与失败回退） */
  readonly source?: 'cnb' | 'github';
  /** CNB 上该 tag 的分支名（用于拼直链；非 CNB 来源为空） */
  readonly cnbTag?: string;
  /**
   * **API 资产端点**（私有仓必需）。
   * `browser_download_url` 对私有仓需要登录态，匿名 fetch 会 404；
   * `https://api.github.com/repos/.../releases/assets/<id>` 配
   * `Accept: application/octet-stream` + token 才能下。
   */
  readonly setupApiUrl: string;
  readonly sumsApiUrl: string;
}

/**
 * **从 CNB 发布页 HTML 解析最新版本**（国内直连首选，v4.6.5）。
 *
 * CNB 没有可匿名调用的 releases API，但发布页 SSR 出了全部 tag 与附件名：
 *   `<a href="/meiyoume/starbase-v3/-/releases/tag/v4.6.4">星幕影院 v4.6.4</a>`
 *   `releases/download/v4.6.4/Starbase-v4.6.4-Win-x64-Setup.exe`
 * 取语义化版本号最大的 tag，附件直链用 `cnbAssetUrl()` 确定性拼（无需 token）。
 */
export function parseCnbReleasesPage(html: string): ReleaseInfo | null {
  const text = String(html || '');
  if (!text) return null;
  const tags = new Set<string>();
  const tagRe = /\/releases\/tag\/([A-Za-z0-9._-]+)/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(text)) !== null) tags.add(decodeURIComponent(m[1]!));
  let bestTag = '';
  let bestVer = '';
  for (const tag of tags) {
    const v = /(\d+\.\d+\.\d+)/.exec(tag);
    if (!v) continue;
    if (!bestVer || compareSemver(v[1]!, bestVer) > 0) { bestVer = v[1]!; bestTag = tag; }
  }
  if (!bestTag || !bestVer) return null;
  /**
   * v4.6.9：安装包不再是硬条件。自 v4.6.1 起发布的是便携包（`Portable.zip`），
   * 没有 `Setup.exe` —— 旧实现在这里直接返回 null，于是日志写「解析不到版本」、
   * 界面报「检查失败」，其实版本号已经解析到了。现在照常返回版本信息，
   * 由 `applyRelease` 区分「已是最新」与「有新版本，请到发布页下载」。
   */
  const setupName = `Starbase-v${bestVer}-Win-x64-Setup.exe`;
  const hasSetup = text.includes(setupName);
  /** 从页面里抠该 tag 的更新说明（`<h3>验证</h3>` 之前那段可读文本比较脆，这里只取标题） */
  const titleRe = new RegExp(`releases/tag/${bestTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*>([^<]{1,80})<`);
  const title = (titleRe.exec(text)?.[1] || '').trim();
  return {
    version: bestVer,
    title,
    notes: '',
    pageUrl: `${CNB_RELEASES_PAGE}/tag/${bestTag}`,
    publishedAt: '',
    setupUrl: hasSetup ? cnbAssetUrl(bestTag, setupName) : '',
    setupSize: 0,
    sumsUrl: hasSetup ? cnbAssetUrl(bestTag, SUMS_NAME) : '',
    setupApiUrl: '',
    sumsApiUrl: '',
    source: 'cnb',
    cnbTag: bestTag,
  };
}

/**
 * **从 GitHub Release JSON 里挑出我们要的东西**。
 *
 * 判据是**文件名**而不是"第一个 exe"：release 里可能同时挂着 Portable.zip、
 * blockmap、旧版本资产；只有 `Starbase-vX.Y.Z-Win-x64-Setup.exe` 才是安装包。
 * 版本号从**文件名**里取（比 tag 更可靠：tag 可能写成 `release-3.5.0`）。
 */
export function parseRelease(json: unknown): ReleaseInfo | null {
  if (!json || typeof json !== 'object') return null;
  const r = json as GhRelease;
  const assets: GhAsset[] = Array.isArray(r.assets) ? (r.assets as GhAsset[]) : [];
  let setupUrl = '';
  let setupSize = 0;
  let version = '';
  let sumsUrl = '';
  let setupApiUrl = '';
  let sumsApiUrl = '';
  for (const a of assets) {
    const name = typeof a.name === 'string' ? a.name : '';
    const url = typeof a.browser_download_url === 'string' ? a.browser_download_url : '';
    if (!name || !url) continue;
    /** 私有仓必须走 API 资产端点（browser_download_url 需要登录态） */
    const apiUrl = typeof a.url === 'string' ? a.url : '';
    if (name === SUMS_NAME) { sumsUrl = url; sumsApiUrl = apiUrl; continue; }
    const m = SETUP_RE.exec(name);
    if (m) {
      setupUrl = url;
      setupApiUrl = apiUrl;
      version = m[1]!;
      setupSize = Number(a.size) || 0;
    }
  }
  /** 文件名里没版本号时退回 tag（去掉前缀 v） */
  const rawTag = typeof r.tag_name === 'string' ? r.tag_name.trim() : '';
  if (!version) {
    const m = /(\d+\.\d+\.\d+)/.exec(rawTag);
    version = m ? m[1]! : '';
  }
  if (!version) return null;
  /** v5.1.5：即便检查回退到了 GitHub，也记录 CNB 对应 tag，保证下载与手动跳转一律优先走 CNB 国内源 */
  const cnbTag = /^v?\d+\.\d+\.\d+/.test(rawTag) ? (rawTag.startsWith('v') ? rawTag : `v${rawTag}`) : `v${version}`;
  return {
    version,
    title: typeof r.name === 'string' ? r.name : '',
    notes: typeof r.body === 'string' ? r.body : '',
    pageUrl: typeof r.html_url === 'string' ? r.html_url : '',
    publishedAt: typeof r.published_at === 'string' ? r.published_at : '',
    setupUrl,
    setupSize,
    sumsUrl,
    /** 私有仓优先用 API 端点下载 */
    setupApiUrl,
    sumsApiUrl,
    source: 'github',
    cnbTag,
  };
}

/**
 * **从 `SHA256SUMS.txt` 里取出指定文件名的哈希**。
 *
 * 格式就是 `sha256sum` 的经典输出：
 *   `4d6ef128...  Starbase-v3.5.0-Win-x64-Setup.exe  (113.2 MB)`
 * 末尾那段 `(113.2 MB)` 是我们自己加的注释，解析时不能当成文件名的一部分 ——
 * 所以按"第一段是哈希、第二段是文件名"取，忽略后面。
 */
export function parseSums(text: string, fileName: string): string | null {
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+?)(?:\s+\(.*\))?$/.exec(line);
    if (!m) continue;
    if (m[2]!.trim() === fileName) return m[1]!.toLowerCase();
  }
  return null;
}

/** 本地文件的 SHA256（十六进制小写） */
export function sha256File(filePath: string): string {
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

/** 是否处于离线模式（离线审计硬闸） */
export function isOfflineMode(flag?: boolean): boolean {
  if (typeof flag === 'boolean') return flag;
  return process.env[OFFLINE_ENV_KEY] === '1';
}

/* ============================================================
   服务
   ============================================================ */

export class UpdateService {
  private state: UpdateState;
  private release: ReleaseInfo | null = null;
  /** 检查更新防重入复用锁 */
  private checkingPromise: Promise<Result<UpdateState>> | null = null;
  private checkManualRequested = false;
  /** 下载取消标记 */
  private cancelled = false;
  private downloading = false;
  /** 下载中用来中止 https 请求 */
  private abortCtrl: AbortController | null = null;
  private readonly opts: UpdateServiceOptions;
  private readonly now: () => number;

  constructor(opts: UpdateServiceOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.state = { ...INITIAL_UPDATE_STATE, currentVersion: opts.currentVersion };
  }

  getState(): UpdateState { return this.state; }

  private set(patch: Partial<UpdateState>): void {
    this.state = { ...this.state, ...patch };
    try { this.opts.onState?.(this.state); } catch { /* 推送失败不影响主流程 */ }
  }

  private log(line: string): void {
    try { this.opts.log?.(line); } catch { /* */ }
  }

  private get offline(): boolean { return isOfflineMode(this.opts.offline); }

  private isGithubHost(rawUrl: string): boolean {
    try {
      const h = new URL(rawUrl).hostname.toLowerCase();
      return h === 'github.com' || h === 'api.github.com' || h.endsWith('.github.com');
    } catch {
      return false;
    }
  }

  /* -------------------- 检测 -------------------- */

  /**
   * **检查更新**。
   *
   * 离线模式直接返回 `uptodate` 且**不发任何请求** —— 这是硬闸，
   * 不是"发出去再拦"。`verify:packaged` / `audit:offline` 都靠这条。
   */
  async check(opts: { silent?: boolean } = {}): Promise<Result<UpdateState>> {
    if (!opts.silent) this.checkManualRequested = true;
    if (this.checkingPromise) return this.checkingPromise;
    this.checkManualRequested = !opts.silent;
    const task = this.runCheck(opts).finally(() => {
      if (this.checkingPromise === task) this.checkingPromise = null;
    });
    this.checkingPromise = task;
    return task;
  }

  private async runCheck(opts: { silent?: boolean }): Promise<Result<UpdateState>> {
    if (this.offline) {
      this.log('[updater] 离线模式：跳过检查，零外网请求');
      if (this.checkManualRequested) this.set({ phase: 'uptodate', message: '' });
      return ok(this.state);
    }
    this.set({ phase: 'checking', message: '' });
    try {
      const fetchImpl = this.opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
      /**
       * **国内直连优先**（v4.6.5）：CNB 与 GitHub 同 tag 同附件且下载免 token，
       * 先去 CNB 发布页解析最新版本；解析不到/网络失败再回退 GitHub API。
       */
      const cnbInfo = await this.fetchCnbRelease(fetchImpl);
      if (cnbInfo) {
        this.release = cnbInfo;
        return this.applyRelease(cnbInfo, opts);
      }
      const token = this.opts.token !== undefined ? this.opts.token : readGithubToken();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetchImpl(RELEASES_API, {
          headers: {
            /** GitHub API 强制要求 UA，不带会 403 */
            'User-Agent': 'Starbase-Updater/1.0',
            Accept: 'application/vnd.github+json',
            ...authHeaders(token),
          },
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) {
        /**
         * 404 两种成因说清楚（v4.0.0）：私有仓匿名访问**永远**是 404，
         * 用户看到"GitHub 返回 404"只会以为软件坏了。
         */
        const msg = res.status === 404
          ? (token
            ? '这个仓库还没有发布过任何版本（GitHub 返回 404）。发布 Release 后就能在这里检查到。'
            : '这个仓库是私有的，匿名访问一律返回 404。请到「设置 → 更新」填入有仓库读取权限的 GitHub 令牌；或者手动下载新安装包覆盖安装。')
          : `GitHub 返回 ${res.status}，暂时查不到更新。`;
        return this.failCheck(msg, !this.checkManualRequested);
      }
      const json = await res.json() as unknown;
      const info = parseRelease(json);
      if (!info) return this.failCheck('没查到已发布的版本。', !this.checkManualRequested);
      this.release = info;
      return this.applyRelease(info, opts);
    } catch (e) {
      const aborted = e instanceof Error && /abort/i.test(e.name + e.message);
      return this.failCheck(aborted ? '检查超时，请检查网络。' : '网络异常，暂时查不到更新。', !this.checkManualRequested);
    }
  }

  /** CNB 发布页解析（失败一律返回 null，不抛错） */
  private async fetchCnbRelease(fetchImpl: typeof fetch): Promise<ReleaseInfo | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
    try {
      const res = await fetchImpl(CNB_RELEASES_PAGE, {
        headers: { 'User-Agent': 'Starbase-Updater/1.0', Accept: 'text/html' },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        this.log(`[updater] CNB 发布页不可用（HTTP ${res.status}），回退 GitHub`);
        return null;
      }
      const info = parseCnbReleasesPage(await res.text());
      if (info) this.log(`[updater] CNB 最新版本 ${info.version}（国内直连）`);
      else this.log('[updater] CNB 发布页解析不到版本，回退 GitHub');
      return info;
    } catch {
      this.log('[updater] CNB 发布页请求失败，回退 GitHub');
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** 把解析结果落到状态机（版本比较 + 推送 available/uptodate） */
  private applyRelease(info: ReleaseInfo, opts: { silent?: boolean }): Result<UpdateState> {
    /** v5.1.5：对外展示与浏览器手动下载链接一律优先指向 CNB 国内发布页 */
    const cnbPageUrl = info.source === 'cnb'
      ? (info.pageUrl || CNB_RELEASES_PAGE)
      : (info.cnbTag ? `${CNB_RELEASES_PAGE}/tag/${encodeURIComponent(info.cnbTag)}` : CNB_RELEASES_PAGE);
    const cmp = compareSemver(info.version, this.opts.currentVersion);
    if (cmp <= 0) {
      this.set({
        phase: 'uptodate',
        latestVersion: info.version,
        releaseTitle: info.title,
        releaseNotes: '',
        releaseUrl: cnbPageUrl,
        publishedAt: info.publishedAt,
        assetSize: info.setupSize,
        message: '',
        lastCheckedAt: this.now(),
      });
      this.log(`[updater] 已是最新（本地 ${this.opts.currentVersion} ≥ 远端 ${info.version}）`);
      return ok(this.state);
    }
    this.set({
      phase: 'available',
      latestVersion: info.version,
      releaseTitle: info.title,
      releaseNotes: info.notes,
      releaseUrl: cnbPageUrl,
      publishedAt: info.publishedAt,
      assetSize: info.setupSize,
      totalBytes: info.setupSize,
      downloadedBytes: 0,
      percent: 0,
      bytesPerSec: 0,
      message: '',
      lastCheckedAt: this.now(),
      manualOnly: !info.setupUrl,
    });
    this.log(`[updater] 发现新版本 ${info.version}（本地 ${this.opts.currentVersion}，来源 ${info.source ?? 'github'}）`
      + (info.setupUrl ? '' : ' · 没有安装包，需到发布页手动下载'));
    return ok(this.state);
  }

  /**
   * 检查失败：**静默模式完全静默**（启动时后台检查不该弹任何东西），
   * 手动点按钮才把白话错误显示出来。
   */
  private failCheck(message: string, silent?: boolean): Result<UpdateState> {
    this.log('[updater] 检查失败：' + message);
    if (silent) {
      this.set({ phase: 'uptodate', message: '', lastCheckedAt: this.now() });
      return ok(this.state);
    }
    this.set({ phase: 'error', message, lastCheckedAt: this.now() });
    return fail(appError('NETWORK', message));
  }

  /* -------------------- 下载 -------------------- */

  /** 安装包落盘路径（`.part` 是下载中的临时名） */
  private setupPath(version: string): string {
    return join(this.opts.updatesDir, `Starbase-v${version}-Win-x64-Setup.exe`);
  }
  private partPath(version: string): string {
    return this.setupPath(version) + '.part';
  }

  /** 已下载且校验通过的安装包路径（没有就空串） */
  downloadedSetup(): string {
    const v = this.release?.version || this.state.latestVersion;
    if (!v) return '';
    const p = this.setupPath(v);
    return existsSync(p) ? p : '';
  }

  /** 取消下载（幂等） */
  cancel(): void {
    if (!this.downloading) return;
    this.cancelled = true;
    try { this.abortCtrl?.abort(); } catch { /* */ }
    this.log('[updater] 用户取消下载');
    this.set({ phase: this.release ? 'available' : 'idle', message: '', downloadedBytes: 0, percent: 0, bytesPerSec: 0 });
  }

  /**
   * **流式下载 + SHA256 校验**。
   *
   * 全程不超过一次连接：进度按"累计字节 / 总字节"上报，
   * 速度按滑动窗口（最近 ~1s）算，避免平均速度看起来一直不变。
   * 校验失败会删掉坏包并返回白话错误 —— **绝不让坏包进入安装**。
   */
  async download(): Promise<Result<UpdateState>> {
    if (this.downloading) return fail(appError('BAD_INPUT', '已经在下载了。'));
    if (this.offline) return fail(appError('OFFLINE_BLOCKED', '离线模式下不能下载更新。'));
    const info = this.release;
    if (!info) return fail(appError('BAD_INPUT', '请先检查更新。'));

    try { mkdirSync(this.opts.updatesDir, { recursive: true }); } catch { /* 已存在 */ }
    const part = this.partPath(info.version);
    const finalPath = this.setupPath(info.version);
    /** 先删掉可能残留的半截包，避免"续传"出坏文件 */
    try { unlinkSync(part); } catch { /* 没有就没关系 */ }

    this.cancelled = false;
    this.downloading = true;
    this.set({
      phase: 'downloading',
      downloadedBytes: 0,
      totalBytes: info.setupSize,
      percent: info.setupSize > 0 ? 0 : -1,
      bytesPerSec: 0,
      message: '',
    });

    const fetchImpl = this.opts.fetchImpl ?? ((...a) => globalThis.fetch(...a));
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;
    let received = 0;
    let total = info.setupSize;
    /** 速度采样窗 */
    let winStart = this.now();
    let winBytes = 0;

    try {
      /**
       * **CNB 直连优先**（v4.6.5 / v5.2.0）：国内下载快且免 token；
       * 仅当实际请求 GitHub 域时才读取 GitHub token，纯 CNB 下载零同步 `gh` 阻塞。
       */
      const cnbUrl = info.source === 'cnb'
        ? info.setupUrl
        : (info.cnbTag ? cnbAssetUrl(info.cnbTag, `Starbase-v${info.version}-Win-x64-Setup.exe`) : '');
      const ghUrl = info.source === 'github'
        ? (info.setupApiUrl || info.setupUrl)
        : `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${info.version}/Starbase-v${info.version}-Win-x64-Setup.exe`;
      const sources: Array<{ readonly name: string; readonly url: string; readonly auth: boolean }> = [];
      if (cnbUrl) sources.push({ name: 'CNB', url: cnbUrl, auth: false });
      if (ghUrl && ghUrl !== cnbUrl) sources.push({ name: 'GitHub', url: ghUrl, auth: this.isGithubHost(ghUrl) });
      if (!sources.length) throw new Error('下载失败：发布信息里没有可用地址。');

      let lazyGhToken: string | null = null;
      const getGhToken = (): string => {
        if (lazyGhToken === null) {
          lazyGhToken = this.opts.token !== undefined ? this.opts.token : readGithubToken();
        }
        return lazyGhToken;
      };

      let res: Response | null = null;
      let lastErr = '';
      for (const src of sources) {
        const hdrCtrl = new AbortController();
        const onOuterAbort = (): void => { try { hdrCtrl.abort(ctrl.signal.reason); } catch { /* */ } };
        ctrl.signal.addEventListener('abort', onOuterAbort, { once: true });
        const hdrTimer = setTimeout(() => { try { hdrCtrl.abort(new Error('header timeout')); } catch { /* */ } }, 15_000);
        try {
          const r = await fetchImpl(src.url, {
            headers: {
              'User-Agent': 'Starbase-Updater/1.0',
              /** 资产端点必须明确要二进制，否则 GitHub 返回 JSON 元数据 */
              Accept: 'application/octet-stream',
              ...(src.auth ? authHeaders(getGhToken()) : {}),
            },
            signal: hdrCtrl.signal,
            redirect: 'follow',
          });
          clearTimeout(hdrTimer);
          ctrl.signal.removeEventListener('abort', onOuterAbort);
          if (!r.ok) { lastErr = `${src.name} HTTP ${r.status}`; this.log(`[updater] ${lastErr}，尝试下一个下载源`); continue; }
          res = r;
          this.log(`[updater] 下载源：${src.name}`);
          break;
        } catch (e) {
          clearTimeout(hdrTimer);
          ctrl.signal.removeEventListener('abort', onOuterAbort);
          if (this.cancelled) throw e;
          lastErr = `${src.name} ${e instanceof Error ? e.message : String(e)}`;
          this.log(`[updater] ${lastErr}，尝试下一个下载源`);
        }
      }
      if (!res) throw new Error(`下载失败：${lastErr || '所有下载源都不可用'}`);
      const len = Number(res.headers.get('content-length'));
      if (Number.isFinite(len) && len > 0) total = len;
      this.set({ totalBytes: total });

      if (!res.body) throw new Error('下载失败：服务器没有返回内容。');

      const ws = createWriteStream(part);
      const reader = res.body.getReader();
      const hash = createHash('sha256');
      try {
        for (;;) {
          let readTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
            try { ctrl.abort(new Error('download stall timeout')); } catch { /* */ }
          }, 30_000);
          let step: Awaited<ReturnType<typeof reader.read>>;
          try {
            step = await reader.read();
          } finally {
            if (readTimer) { clearTimeout(readTimer); readTimer = null; }
          }
          const { done, value } = step;
          if (done) break;
          if (this.cancelled) throw new Error('__CANCELLED__');
          const chunk = Buffer.from(value);
          hash.update(chunk);
          received += chunk.length;
          winBytes += chunk.length;
          await new Promise<void>((resolve, reject) => {
            ws.write(chunk, (err) => (err ? reject(err) : resolve()));
          });
          /** 每 200ms 推一次，避免把渲染层刷爆 */
          const t = this.now();
          if (t - winStart >= 200) {
            const speed = Math.round((winBytes * 1000) / Math.max(1, t - winStart));
            winStart = t;
            winBytes = 0;
            this.set({
              downloadedBytes: received,
              totalBytes: total,
              percent: total > 0 ? Math.min(99, Math.floor((received * 100) / total)) : -1,
              bytesPerSec: speed,
            });
          }
        }
      } finally {
        try { reader.releaseLock(); } catch { /* */ }
        await new Promise<void>((resolve) => ws.end(() => resolve()));
      }

      if (this.cancelled) throw new Error('__CANCELLED__');

      this.set({ downloadedBytes: received, totalBytes: total, percent: 100, bytesPerSec: 0 });

      /** ---- SHA256 校验 ---- */
      const localHash = hash.digest('hex').toLowerCase();
      let wantHash = '';
      /** 校验清单也优先 CNB 直链（绝不带 GitHub token），仅严格校验属于 GitHub 域时才附鉴权头 */
      const sumsCandidates: Array<{ url: string; auth: boolean }> = [];
      const seenSums = new Set<string>();
      const pushSums = (u: string, wantAuth: boolean): void => {
        if (!u || seenSums.has(u)) return;
        seenSums.add(u);
        sumsCandidates.push({ url: u, auth: wantAuth && this.isGithubHost(u) });
      };
      const cnbSums = info.source === 'cnb'
        ? (info.sumsUrl || (info.cnbTag ? cnbAssetUrl(info.cnbTag, SUMS_NAME) : ''))
        : (info.cnbTag ? cnbAssetUrl(info.cnbTag, SUMS_NAME) : '');
      const ghSums = info.source === 'github'
        ? (info.sumsApiUrl || info.sumsUrl)
        : `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/download/v${info.version}/${SUMS_NAME}`;
      pushSums(cnbSums, false);
      pushSums(ghSums, true);
      for (const cand of sumsCandidates) {
        if (!cand.url || this.cancelled) continue;
        const sumCtrl = new AbortController();
        const onOuter = (): void => { try { sumCtrl.abort(ctrl.signal.reason); } catch { /* */ } };
        ctrl.signal.addEventListener('abort', onOuter, { once: true });
        const sumTimer = setTimeout(() => { try { sumCtrl.abort(new Error('sums timeout')); } catch { /* */ } }, 10_000);
        try {
          const sr = await fetchImpl(cand.url, {
            headers: {
              'User-Agent': 'Starbase-Updater/1.0',
              Accept: 'application/octet-stream',
              ...(cand.auth ? authHeaders(getGhToken()) : {}),
            },
            signal: sumCtrl.signal,
            redirect: 'follow',
          });
          if (!sr.ok) continue;
          const txt = await sr.text();
          wantHash = parseSums(txt, `Starbase-v${info.version}-Win-x64-Setup.exe`) ?? '';
          if (wantHash) break;
        } catch { /* 换下一个源 */ }
        finally {
          clearTimeout(sumTimer);
          ctrl.signal.removeEventListener('abort', onOuter);
        }
      }
      if (!wantHash) {
        /**
         * 没有 SHA256SUMS 时**不能假装验过**。
         * 退一步做"文件非空 + 尺寸与 release 一致"的检查，
         * 并如实告诉用户没做强校验。
         */
        const size = (() => { try { return statSync(part).size; } catch { return 0; } })();
        if (size < 1024 * 1024) {
          try { unlinkSync(part); } catch { /* */ }
          return this.failDownload('下载的安装包不完整（体积异常），已删除，请重试。');
        }
        if (info.setupSize > 0 && Math.abs(size - info.setupSize) > 1024 * 1024) {
          try { unlinkSync(part); } catch { /* */ }
          return this.failDownload('下载的安装包体积与发布信息不一致，已删除，请重试。');
        }
        this.log('[updater] 没有 SHA256SUMS.txt，仅做了体积/完整性检查');
      } else if (localHash !== wantHash) {
        try { unlinkSync(part); } catch { /* */ }
        this.log(`[updater] SHA256 不匹配：本地 ${localHash} ≠ 发布 ${wantHash}`);
        return this.failDownload('安装包校验没通过（文件可能损坏），已删除，请重新下载。');
      } else {
        this.log('[updater] SHA256 校验通过 ' + localHash.slice(0, 16));
      }

      /** 校验通过才改名 —— `.part` 一旦变成正式名就代表"可安装" */
      await new Promise<void>((resolve, reject) => {
        try {
          // 用 rename 覆盖（Windows 上目标存在会失败，先删）
          try { if (existsSync(finalPath)) unlinkSync(finalPath); } catch { /* */ }
          const { renameSync } = require('node:fs') as typeof import('node:fs');
          renameSync(part, finalPath);
          resolve();
        } catch (e) { reject(e); }
      });

      this.set({ phase: 'downloaded', percent: 100, message: '' });
      this.log('[updater] 下载完成，可以安装：' + finalPath);
      return ok(this.state);
    } catch (e) {
      try { unlinkSync(part); } catch { /* */ }
      if (this.cancelled || (e instanceof Error && e.message === '__CANCELLED__')) {
        this.set({ phase: 'available', message: '', downloadedBytes: 0, percent: 0 });
        return fail(appError('BAD_INPUT', '已取消下载。'));
      }
      const msg = e instanceof Error && /abort/i.test(e.name + e.message)
        ? '下载超时，请检查网络后重试。'
        : `下载失败：${e instanceof Error ? e.message : String(e)}`;
      return this.failDownload(msg);
    } finally {
      /* v5.2.0：无论体积/SHA256 校验早退还是成功/失败，一律复位下载锁，防止重试永久被拒 */
      this.downloading = false;
      this.abortCtrl = null;
    }
  }

  private failDownload(message: string): Result<UpdateState> {
    this.log('[updater] ' + message);
    this.set({ phase: 'error', message, bytesPerSec: 0, percent: 0 });
    return fail(appError('NETWORK', message));
  }

  /* -------------------- 安装 -------------------- */

  /**
   * **一键安装重启**。
   *
   * 顺序（每一步都必要）：
   *  ① `beforeInstall()` —— 干净停掉 mpv 与流代理、把播放记录落盘；
   *  ② 以 `detached: true` 拉起 Setup.exe；子进程**不随父进程退出而死**；
   *  ③ 退出当前 Starbase 进程 —— 让 NSIS 能覆盖旧文件。
   *
   * 若文件不存在（比如用户重启过应用）但磁盘上有已下载且**校验过**的包，
   * 走"复用已下载文件"分支，不重新下载。
   */
  async install(): Promise<Result<{ launched: boolean; setupPath: string }>> {
    const p = this.downloadedSetup();
    if (!p) {
      return fail(appError('BAD_INPUT', '还没有下载好安装包，请先下载。'));
    }
    try {
      await this.opts.beforeInstall?.();
    } catch (e) {
      this.log('[updater] 安装前清理失败（继续安装）：' + (e instanceof Error ? e.message : String(e)));
    }
    try {
      const spawnImpl = this.opts.spawnImpl ?? spawn;
      /**
       * `detached: true` + `stdio: 'ignore'`：安装程序必须在
       * 当前进程退出后继续跑。`unref()` 断开父子关系，否则
       * Electron 退出时会把子进程一起带走，用户会看到"点了安装，什么都没发生"。
       */
      const child = spawnImpl(p, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref();
      this.log('[updater] 已启动安装程序：' + p);
      /** 给安装程序一点点时间先建好自己，再退当前进程 */
      setTimeout(() => {
        try { this.opts.quit?.(); } catch { /* */ }
      }, 1200);
      return ok({ launched: true, setupPath: p });
    } catch (e) {
      const msg = `启动安装程序失败：${e instanceof Error ? e.message : String(e)}`;
      this.log('[updater] ' + msg);
      this.set({ phase: 'error', message: msg });
      return fail(appError('ENGINE', msg));
    }
  }

  /** 清掉已下载的安装包（用户取消 / 版本已装好时） */
  async clearDownloads(): Promise<void> {
    const v = this.release?.version;
    if (!v) return;
    for (const p of [this.setupPath(v), this.partPath(v)]) {
      try { await rm(p, { force: true }); } catch { /* */ }
    }
  }
}
