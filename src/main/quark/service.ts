/**
 * **夸克服务层**：把 auth / api / resolver / proxy / cache / cleaner 组装成
 * IPC 可直接调用的一个对象。
 *
 * 「粘贴即播」的完整链路（`playShare`）：
 *
 *   ① 解析文案 → resolveShare（换 stoken + 递归展开 + 清洗 + 排序 + 分流）
 *   ② 若 60 秒内复用命中 → 直接拿现成 fid，**跳过转存**（省一次写风控）
 *   ③ 否则：确保 `/星幕缓存/` → 只转存**目标那一集**（多集也只要一集）→ 记账
 *   ④ 拉原画直链 → 建流代理会话 → 返回本地 URL 给 mpv
 *   ⑤ 上一集的临时 fid 入清理队列（60s 防抖）
 *
 * 所有对外方法都返回 `Result<T>`：主进程不抛异常穿过 IPC。
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type {
  OwnDrivePlayContext, OwnFilePlayRequest,
  QuarkAccountStatus, QuarkCacheConfig, QuarkCacheStats, QuarkEntry, QuarkListing,
  QuarkPlayMeta, ShareBrowseContext, ShareBrowseCrumb, ShareBrowseFile, ShareBrowseFolder,
  ShareBrowsePage, ShareBrowseRequest, SharePlayFileRequest, SharePlayResult, ShareResolution,
} from '../../shared/ipc-contract';
import type { Result } from '../../shared/types';
import { appError, fail, ok } from '../../shared/types';
import {
  CACHE_CHUNK_BYTES,
  LOCAL_CACHE_DEFAULT_MAX_BYTES,
  LOCAL_CACHE_MAX_BYTES,
  LOCAL_CACHE_MIN_BYTES,
  OFFLINE_ENV_KEY,
  QUARK_CACHE_DIR_NAME,
} from '../../shared/constants';
import { QuarkApi, friendlyRateLimit, QUARK_PC_CLIENT_UA,
  type QuarkEndpoint, type QuarkDirectLink, type QuarkTranscode } from './api';
import { QuarkAuth, QUARK_PARTITION, buildCookieHeader } from './auth';
import { CloudCleaner } from './cloud-cleaner';
import { isFileNotFound, isSelfShareSaveError } from './error-body';
import { resolveShare, pickFidsToSave } from './share-resolver';
import {
  buildEpisodes, buildShareLink, cleanDirectoryEntries, guessTitle, normalizeShareKey, parseShareText,
} from './share-parser';
import { splitShareKeyEpisode } from '../../shared/share-link';
import { isWeakTitle, pickRealTitle } from '../../shared/episode-titles';
import { normalizeEpisodeFileName } from '../../shared/watch-party';
import { bareEpisodeNumber, isBareEpisodeLabel } from '../../shared/share-sync-match';
import { StreamProxy } from './stream-proxy';
import { sweepOrphanSessions, sessionDirName } from './cache-manager';
import { RateLimitedHttpClient, isLoopback } from '../net/http-client';
import { QUARK_DIR_CACHE_MS } from '../../shared/constants';
import { buildQuarkStreamHeaders, isHlsUrl } from './play-stream';

/**
 * 面包屑：根目录 + 当前目录两段。
 * 真实实现需要路径栈；界面主要就「进目录 / 返回上一级」两个动作。
 */
function crumbsOf(fid: string): { fid: string; name: string }[] {
  return (fid && fid !== '0')
    ? [{ fid: '0', name: '我的网盘' }, { fid, name: '当前目录' }]
    : [{ fid: '0', name: '我的网盘' }];
}

export interface QuarkServiceOptions {
  readonly userDataDir: string;
  readonly client: RateLimitedHttpClient;
  readonly endpoint?: QuarkEndpoint;
  /** 缓存根目录（默认 userData/cache） */
  readonly cacheRoot?: string;
  readonly log?: (msg: string) => void;
  /** 缓存上限（默认 1.5GB，可被设置页覆盖） */
  readonly maxCacheBytes?: number;
  /** 注入 sleep（测试） */
  readonly sleep?: (ms: number) => Promise<void>;
  /** **仅离线验收**：登录窗口加载本地测试页（见 main.ts 的 testLoginUrl） */
  readonly loginUrl?: string;
  /**
   * **转码档位异步到货回调**（v3.3.0）。
   *
   * `file/download` 成功起播后，后台还会去 `file/v2/play` 补拉转码档；
   * 拿到后通过这里推给界面，画质菜单与底栏按钮立刻从 1 项变成 N 项 ——
   * 不需要用户重开这一集。
   */
  readonly onTranscodeReady?: (update: {
    readonly qualities: readonly { readonly id: string; readonly label: string }[];
    readonly selectedQuality: string;
  }) => void;
}

/**
 * 设置页里那几项缓存配置（落盘在 `userData/quark-cache-config.json`）。
 *
 * **不含任何凭据**，就是三个普通偏好项；读坏了就当默认值，绝不影响启动。
 */
export interface QuarkPersistedConfig {
  /** 缓存根目录（可以指到 D 盘） */
  readonly cacheDir?: string;
  /** 上限字节（512MB ~ 4GB） */
  readonly maxCacheBytes?: number;
  /** 退播后是否自动清理云端 `/星幕缓存/`（默认开） */
  readonly autoCleanCloud?: boolean;
  /** v5.1.0：默认优先原画直链（false=夸克官方 4K 流畅流优先，随时可一键切原画） */
  readonly preferOriginal?: boolean;
}

export interface MyPlayState {
  /** 当前分享 id */
  readonly pwdId: string;
  /** 当前集下标 */
  readonly index: number;
  /** 当前集在云端的 fid（转存后的） */
  readonly cloudFid: string;
  readonly title: string;
  readonly episodes: ShareResolution['episodes'];
  /** 流代理 token（销毁时要它） */
  readonly streamToken: string;
  /** 当前生效直链（原画或当前所选转码档） */
  readonly directUrl: string;
  /** 原画直链（不可变备份：切到转码档后再切回原画时读它，避免被覆写） */
  readonly originalDirectUrl: string;
  /** 该 fid 的 originKey（复用判断） */
  readonly originKey: string;
  /** 画质档位 + 当前档（'original' = 会员直链原画） */
  readonly qualities: readonly { readonly id: string; readonly label: string }[];
  readonly selectedQuality: string;
  /** 转码档的直链（id → url），切档时用 */
  readonly transcodeUrls: ReadonlyMap<string, string>;
  /** v5.1.6：转码档拉取时间戳（超过 8 分钟切档自动续签，防过期直链 403） */
  readonly transcodeFetchedAt?: number;
  /** v5.1.7：原画直链拉取时间戳（切走超过 8 分钟再切回原画时自动续签，防过期直链 403） */
  readonly originalFetchedAt?: number;
  /** v5.2.0：原画文件总字节数（切回原画复用未过期直链时保留 totalBytes） */
  readonly originalSizeBytes?: number;
  /** 随正片一起转存到 `/星幕缓存/` 的伴随字幕等附带云端 fid，停播/切集一并清理 */
  readonly extraCloudFids?: readonly string[];
}

export class QuarkService {
  readonly auth: QuarkAuth;
  readonly api: QuarkApi;
  readonly proxy: StreamProxy;
  readonly cleaner: CloudCleaner;
  private readonly opts: QuarkServiceOptions;
  private readonly log: (m: string) => void;
  /** 缓存根目录（可被设置页改；改完重启生效） */
  private cacheRoot: string;
  private maxCacheBytes: number;
  /** 退播自动清理云端 `/星幕缓存/`（默认开） */
  private autoCleanCloud = true;
  /** v5.1.0：默认走夸克官方播放器 4K 转码流（低带宽秒开）；为 true 时默认走原画直链 */
  private preferOriginal = false;
  private current: MyPlayState | null = null;
  /**
   * **分享包内自带外挂字幕**（v4.2.0）。
   *
   * 起播时把同目录字幕一起转存，这里记下它在**自己网盘**里的 fid 与文件名；
   * 首帧出来后由 `mountBundledSubtitle()` 静默下载 → 转 UTF-8 → 返回本地路径，
   * IPC 层再 `mpv sub-add`。**不阻塞起播**（首帧优先）。
   */
  private pendingSubtitle: { fid: string; name: string } | null = null;
  /** 60s 转存复用表对应的伴随字幕（避免复用时丢失同目录字幕） */
  private readonly bundledSubByOrigin = new Map<string, { fid: string; name: string }>();
  /** `status()` 内存 TTL 缓存（避免侧栏定时拉取每 30s 触发夸克双接口 + 双写 DPAPI 落盘） */
  private statusCache: { at: number; value: QuarkAccountStatus } | null = null;
  /** 最近一次解析结果（切集时复用，避免重复解析；超过 15 分钟自动刷新 stoken/share_fid_token） */
  private lastResolution: {
    pwdId: string;
    stoken: string;
    res: ShareResolution;
    fidTokens: Map<string, string>;
    resolvedAt: number;
  } | null = null;
  /**
   * 上一次解析用的原文 + 是否快速模式。
   *
   * 用途：快速解析（搜盘一键播放）为了省请求会跳过部分目录，
   * 导致某些 fid 的 `share_fid_token` 没记录 → 转存 404。
   * 这时用这里的原文**退回完整解析一次**（慢 2~3 秒但不会失败）。
   */
  private lastRawShare: { raw: string; fast: boolean } = { raw: '', fast: false };
  private sweepDone = false;
  /** 速度采样点（两次调用之差算 B/s） */
  private speedSample: { token: string; at: number; served: number } | null = null;
  /**
   * **转码档补拉的 in-flight 去重**（v3.3.0，键 = `transcode:<fid>`）。
   *
   * 同一部片可能被"顶部结果页点播"和"抽屉点播"先后触发两次起播，
   * 没有它就会并发打两次 `v2/play`（多一次配额 + 可能触发频控）。
   */
  private readonly transcodeInflight = new Set<string>();
  /**
   * **按 fid 缓存转码直链**（v3.3.0）。
   *
   * `v2/play` 拿到的转码档 URL 是带签名的 CDN 直链，有效期足够一次播放。
   * 缓存起来有两个好处：切回原画再切流畅档时不用重新请求；
   * 补拉到货后合并进 `current.transcodeUrls` 时也有单一事实来源。
   */
  private readonly transcodeUrlsByFidMap = new Map<string, Map<string, string>>();
  /**
   * `/星幕缓存/` 的 fid 缓存。
   *
   * `ensureCacheDir()` 每次都要先 listDir 根目录找一遍 —— 这一次请求
   * 在限速客户端下要等 1.5s（同域间隔）。起播链路上已经有 4~5 次请求，
   * 少这一跳就少 1.5 秒。目录被用户手动删掉时，转存会失败 → 这里清掉缓存重试一次。
   */
  private cacheDirFid: string | null = null;

  /**
   * **目录列表内存热缓存**（fid → {entries, at}）。
   *
   * 真机：点文件夹 → 1.5s 同域间隔 + 网络 → 才出列表；返回上一级又是 1.5s。
   * 用户感受就是"点什么都顿一下"。30 秒内复用，来回切目录瞬间完成。
   * 「刷新」按钮走 `list(fid, {force:true})` 跳过缓存。
   */
  private dirCache = new Map<string, { at: number; entries: QuarkEntry[] }>();
  /** 分享浏览热缓存（5 分钟）：翻文件夹/来回切换 0ms 秒开 */
  private shareTokenCache = new Map<string, { at: number; stoken: string; title: string; author: string; passcode: string }>();
  private shareDirCache = new Map<string, { at: number; entries: QuarkEntry[] }>();
  /** 当前正在播放分享的目录上下文（供切集时原样带回右侧选集栏） */
  private currentBrowseContext: ShareBrowseContext | null = null;
  /** v4.6.6：最近一次 `browseShare` 的完整结果（全屏 HUD 切子目录用） */
  private lastBrowsePage: ShareBrowsePage | null = null;
  /** v4.6.14：当前正在播放「我的网盘」的目录选集上下文（支持网盘内切集与一起看复用临时分享） */
  private ownDriveContext: {
    readonly pdirFid: string;
    readonly dirName: string;
    readonly entries: readonly QuarkEntry[];
    readonly episodes: ShareResolution['episodes'];
    readonly syncShareMeta?: { readonly shareId: string; readonly passcode: string; readonly ownerTag?: string };
  } | null = null;
  /** v4.6.14 / v5.0.3：我的网盘自动临时分享缓存（按文件 fid 索引，附带 batchIndex 防止 >50 集分批广播越界） */
  private readonly driveShareCache = new Map<string, {
    readonly shareId: string;
    readonly passcode: string;
    readonly shareUrl: string;
    readonly batchIndex: number;
    readonly createdAt: number;
  }>();
  /** v4.6.14：同一文件创建临时分享并发去重 */
  private readonly driveShareInflight = new Map<string, Promise<Result<{ readonly shareId: string; readonly passcode: string; readonly shareUrl: string; readonly batchIndex: number }>>>();
  /** v5.0.3：直链续签单飞锁 + 短窗时间戳，杜绝 4 路并发 403/502 引发 4 倍续签风暴 */
  private readonly refreshInflight = new Map<string, Promise<string | null>>();
  private readonly lastRefreshedAt = new Map<string, number>();
  /** v5.1.2：官方 file/v2/play 多档 HLS 地址 10 分钟内存缓存（对齐夸克 ApolloPreload，重开/回切 0ms 网络延迟） */
  private readonly playUrlCache = new Map<string, { readonly at: number; readonly data: QuarkDirectLink }>();
  private static readonly PLAY_URL_CACHE_TTL_MS = 10 * 60 * 1000;
  private static readonly PLAY_URL_CACHE_MAX = 64;

  /**
   * **`file/download` 的 23018 记忆**。
   *
   * 真机实测：> 100MB 的视频上 `file/download` 必然回
   * `23018 download file size limit`，而每次要白等 600~900ms 才降级。
   * 命中一次之后，本会话后续大文件直接走 `file/v2/play`。
   */
  private downloadSizeLimitHit = false;
  /**
   * **直链缓存（fid → 当前有效 URL）**。
   *
   * 为什么不能只存在 `current.directUrl` 里：
   * 续签路径是 `流代理发现 403 → 调 refreshUrl(fid) → 拿新 URL → 用**同一个 fid** 重试`。
   * 如果新 URL 只写进 `current`，而那一刻 `current` 正好被摘掉/换成了别的集
   * （切集、停播、`current=null` 的竞态窗口），重试就会读到空 URL →
   * 返回 404 → 代理熔断 → 画面卡在 0.00s。
   * **实测就是这么翻车的**（`上游 404：没有当前播放会话` 之后反复重试）。
   * 所以续签结果必须按 fid 存住，重试时按 fid 命中。
   */
  private readonly directUrls = new Map<string, string>();
  /**
   * **起播操作序号**（防并发重入）。
   *
   * 用户连续点选集时，两次 `playResolved` 会并发跑：各自转存、各自拉直链、
   * 各自销毁/创建流会话，最后 `current` 被**后完成的那次**覆盖 ——
   * 但先完成的那次已经把 mpv 的 URL 换成自己那一集，
   * 于是出现"点了第 2 集，画面播的却是第 1 集"，而且第 2 集的转存结果
   * 可能永远没人清理（真机实测踩过：日志里 转存E02 → 起播第1集）。
   *
   * 每次起播领一个序号；任何 await 之后发现自己已经不是最新，
   * 就立刻放弃（已转存的文件有账本兜底，会被 60s 防抖清掉）。
   */
  private playSeq = 0;

  constructor(opts: QuarkServiceOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => { /* silent */ });
    const saved = loadCacheConfig(opts.userDataDir, this.log);
    this.cacheRoot = opts.cacheRoot ?? (saved.cacheDir && saved.cacheDir.trim() ? saved.dirAbs : join(opts.userDataDir, 'cache'));
    this.maxCacheBytes = clampCache(opts.maxCacheBytes ?? saved.maxCacheBytes ?? LOCAL_CACHE_DEFAULT_MAX_BYTES);
    this.autoCleanCloud = saved.autoCleanCloud ?? true;
    this.preferOriginal = saved.preferOriginal === true;
    loadDriveShareCache(opts.userDataDir, this.driveShareCache, this.log);

    this.auth = new QuarkAuth({
      credPath: join(opts.userDataDir, 'quark-credentials.enc'),
      verify: async (cookie, ua) => {
        // 用 api 打一次账号信息接口（这是"先验证再保存"的落地）
        return this.api.fetchAccountStatus({ cookie, userAgent: ua });
      },
      /**
       * **第二层持久化兜底**：从 `persist:quark-auth` 分区回读 Cookie。
       *
       * 加密凭证文件是"我们自己写的"，分区 Cookie 是 Chromium 自己维护的 ——
       * 两套独立落盘路径。只要有一套活着，用户就不该被迫重新扫码。
       * 注意这里只在**主进程**可用（要 electron 的 session 模块），
       * 所以用惰性 require，避免单测环境（无 electron）导入即崩。
       */
      readPartitionCookies: async () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-var-requires
          const { session } = require('electron') as typeof import('electron');
          const ses = session.fromPartition(QUARK_PARTITION);
          const list = await ses.cookies.get({ domain: 'quark.cn' });
          /**
           * **必须走同一套去重**（`buildCookieHeader`）：
           * 这里同样会捞出多个子域下的同名 Cookie，
           * 脏拼接会让后续所有接口 400（详见 auth.ts 里那段说明）。
           */
          return buildCookieHeader(list);
        } catch (e) {
          this.log('[quark] 分区 Cookie 回读异常：' + (e instanceof Error ? e.message : String(e)));
          return '';
        }
      },
      log: this.log,
      ...(opts.loginUrl ? { loginUrl: opts.loginUrl } : {}),
    });

    this.api = new QuarkApi({
      client: opts.client,
      ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),
      log: this.log,
      ...(opts.sleep ? { sleep: opts.sleep } : {}),
      /**
       * **`Set-Cookie` 回写落盘**。
       *
       * `drive-pc` 会通过 `Set-Cookie` 刷新 `__puus`（直链签名强依赖）。
       * 只更新内存不落盘的话，下次重启又拿回旧值；
       * 只落盘不更新内存的话，本次会话的后续请求还是旧值 —— 两边都要。
       * `persist()` 内部会同时改内存与加密文件。
       */
      onCookieRefresh: (cookie: string) => {
        const cur = this.auth.current();
        /** 必须把已有 nickname 原样带回，否则会把昵称置空导致下一次 status() 重复加密落盘 */
        this.auth.persist(cookie, cur?.userAgent ?? '', cur?.nickname);
      },
    });

    this.proxy = new StreamProxy({
      fetchUpstream: (a) => this.fetchUpstream(a),
      refreshUrl: (fid) => this.refreshDirectUrl(fid),
      getThumbHeaders: () => {
        const cookie = this.currentCookie();
        return {
          Referer: 'https://pan.quark.cn/',
          Origin: 'https://pan.quark.cn',
          'User-Agent': QUARK_PC_CLIENT_UA,
          ...(cookie ? { Cookie: cookie } : {}),
        };
      },
      cacheRoot: this.cacheRoot,
      maxCacheBytes: this.maxCacheBytes,
      log: this.log,
    });

    this.cleaner = new CloudCleaner({
      ledgerPath: join(opts.userDataDir, 'quark-temp-manifest.json'),
      deleter: async (fids) => this.api.deleteFiles(fids),
      log: this.log,
    });
  }

  /* ============================================================
     启动 / 关闭
     ============================================================ */

  /**
   * **启动单飞**（v4.0.3）。
   *
   * v4.0.2 把 `quark.start()` 推迟到首屏之后 → 用户把「网盘」设为默认首页、
   * 或秒进网盘时，`status/list` 可能先到：旧实现这时流代理还没起、凭证还没加载，
   * 界面直接报"未登录/端口 0"。现在所有入口先 `await this.ensureStarted()`。
   */
  private readyPromise: Promise<void> | null = null;
  private ensureStarted(): Promise<void> {
    return this.start();
  }

  /** 启动：加载凭证（含分区兜底）+ 清扫本地残留 + 静默清理云端残留 + 起流代理 */
  async start(): Promise<void> {
    if (this.readyPromise) return this.readyPromise;
    const p = this.doStart().catch((err) => {
      if (this.readyPromise === p) this.readyPromise = null;
      throw err;
    });
    this.readyPromise = p;
    return p;
  }

  private async doStart(): Promise<void> {
    /**
     * **凭证恢复的完整顺序（这就是"退出重开还能记住登录"的落实）**：
     *   ① 读加密凭证文件（`userData/quark-credentials.enc`）；
     *   ② 读不到 → 去 `persist:quark-auth` 分区回读 Cookie 并重新加密落盘；
     *   ③ 两处都没有 → 确实没登录过。
     *
     * 旧版只有 ①，而且 `loadSaved()` 失败时会**删掉**凭证文件 ——
     * 一次解密失败就永久把登录态丢了，用户只能重扫。
     */
    const fromFile = this.auth.loadSaved();
    if (!fromFile) {
      const restored = await this.auth.restoreFromPartition();
      this.log(`[quark] 启动凭证恢复：文件=${fromFile ? 'Y' : 'n'} 分区=${restored ? 'Y' : 'n'}`
        + ` → ${this.auth.hasCreds() ? '已登录' : '未登录'}`);
    } else {
      this.log('[quark] 启动凭证恢复：已从加密文件加载');
    }

    const s = this.auth.current();
    if (s) this.api.setSession({ cookie: s.cookie, userAgent: s.userAgent });

    await this.proxy.start();

    /* v5.2.0：流代理就绪后把孤儿会话目录清扫放进后台异步执行，不再阻塞冷启首播 */
    if (!this.sweepDone) {
      this.sweepDone = true;
      void (async () => {
        try {
          mkdirSync(this.cacheRoot, { recursive: true });
          const n = await sweepOrphanSessions(this.cacheRoot, this.log);
          if (n > 0) this.log(`[quark] 启动清扫删掉 ${n} 个历史会话目录`);
        } catch (e) {
          this.log('[quark] 清扫失败: ' + (e instanceof Error ? e.message : String(e)));
        }
      })();
    }

    // 云端残留：只在已登录时静默清一次（不阻塞启动）
    if (this.auth.current()) {
      void this.cleaner.flushNow('startup').catch(() => { /* */ });
    }
  }

  async dispose(): Promise<void> {
    this.cleaner.dispose();
    if (this.current) await this.stopPlayback();
    await this.proxy.stop();
  }

  /* ============================================================
     账号
     ============================================================ */

  async login(parent: import('electron').BrowserWindow | null): Promise<Result<QuarkAccountStatus>> {
    const st = await this.auth.login(parent);
    this.statusCache = null;
    if (!st) return fail(appError('AUTH', '登录没有完成（窗口被关闭或超时），请重试'));
    const s = this.auth.current();
    if (s) this.api.setSession({ cookie: s.cookie, userAgent: s.userAgent });
    // 登录后立刻清一次历史云端残留
    void this.cleaner.flushNow('startup').catch(() => { /* */ });
    return ok(st);
  }

  async status(force = false): Promise<QuarkAccountStatus> {
    await this.ensureStarted();
    const s = this.auth.current();
    if (!s) {
      this.statusCache = null;
      // 没凭证也返回结构化状态（界面据此显示"扫码登录"引导）
      return await this.auth.status();
    }
    this.api.setSession({ cookie: s.cookie, userAgent: s.userAgent });
    /** 已登录且非 stale 时缓存 3 分钟，杜绝侧栏轮询每 30s 打远端 + 刷盘 */
    if (!force && this.statusCache && this.statusCache.value.loggedIn && !this.statusCache.value.stale
      && Date.now() - this.statusCache.at < 180_000) {
      return this.statusCache.value;
    }
    const st = await this.auth.status();
    let finalSt: QuarkAccountStatus = st;
    if (st.loggedIn && (st.usedBytes < 0 || st.totalBytes < 0 || !st.vip)) {
      try {
        const m = await this.api.fetchMember();
        if (m) {
          const { stale: _drop, reason: _drop2, ...rest } = st;
          void _drop; void _drop2;
          finalSt = {
            ...rest,
            vip: st.vip || m.vip,
            usedBytes: m.usedBytes >= 0 ? m.usedBytes : st.usedBytes,
            totalBytes: m.totalBytes >= 0 ? m.totalBytes : st.totalBytes,
            stale: false,
            reason: '',
          };
        }
      } catch { /* 附属接口失败不影响登录结论 */ }
    }
    if (finalSt.loggedIn && !finalSt.stale) {
      this.statusCache = { at: Date.now(), value: finalSt };
    }
    return finalSt;
  }

  async logout(): Promise<void> {
    this.statusCache = null;
    await this.stopPlayback();
    await this.auth.logout();
    this.api.setSession(null);
    this.lastResolution = null;
    this.dirCache.clear();
    this.shareTokenCache.clear();
    this.shareDirCache.clear();
    this.currentBrowseContext = null;
    this.ownDriveContext = null;
    this.driveShareCache.clear();
    clearDriveShareCache(this.opts.userDataDir);
    this.driveShareInflight.clear();
    this.cacheDirFid = null;
    this.directUrls.clear();
    this.playUrlCache.clear();
    this.transcodeUrlsByFidMap.clear();
    this.transcodeInflight.clear();
    this.downloadSizeLimitHit = false;
    this.pendingSubtitle = null;
    this.speedSample = null;
  }

  /* ============================================================
     浏览
     ============================================================ */

  async list(fid: string, opts: { force?: boolean } = {}): Promise<Result<QuarkListing>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const key = fid || '0';
    /** 30 秒内复用（「刷新」按钮传 force 跳过） */
    if (!opts.force) {
      const hit = this.dirCache.get(key);
      if (hit && Date.now() - hit.at < QUARK_DIR_CACHE_MS) {
        return ok({ fid: key, crumbs: crumbsOf(key), entries: hit.entries });
      }
    }
    const r = await this.api.listDir(fid);
    if (!r.ok) return r;
    const entries = this.localizeEntries(r.data);
    this.dirCache.set(key, { at: Date.now(), entries });
    return ok({ fid: key, crumbs: crumbsOf(key), entries });
  }

  /** v5.1.3：把夸克自带缩略图 URL 包装到本地带鉴权+内存缓存的 /thumb 代理，避免前端 403 且零重复拉取 */
  private localizeThumb(rawUrl?: string): string | undefined {
    const u = String(rawUrl || '').trim();
    if (!u || !/^https?:\/\//i.test(u)) return undefined;
    if (/^http:\/\/127\.0\.0\.1:\d+\/thumb\?/i.test(u)) return u;
    const port = this.proxy.basePort;
    if (!port) return u;
    return `http://127.0.0.1:${port}/thumb?u=${encodeURIComponent(Buffer.from(u, 'utf8').toString('base64url'))}`;
  }

  private localizeEntries(list: readonly QuarkEntry[]): QuarkEntry[] {
    return list.map((e) => {
      const t = this.localizeThumb(e.thumbnail);
      return t && t !== e.thumbnail ? { ...e, thumbnail: t } : e;
    });
  }

  private localizeEpisodes<T extends ShareResolution['episodes'][number]>(list: readonly T[]): T[] {
    return list.map((ep) => {
      const t = this.localizeThumb(ep.thumbnail);
      return t && t !== ep.thumbnail ? { ...ep, thumbnail: t } : ep;
    });
  }

  /** 某个目录的缓存是否还在（诊断/单测用） */
  hasCachedDir(fid: string): boolean {
    const hit = this.dirCache.get(fid || '0');
    return !!hit && Date.now() - hit.at < QUARK_DIR_CACHE_MS;
  }

  /** 清目录缓存（登录态变化 / 转存后目录变了 时必须调，否则会读到旧列表） */
  invalidateDirCache(fid?: string): void {
    if (fid === undefined) this.dirCache.clear();
    else this.dirCache.delete(fid || '0');
  }

  async search(kw: string): Promise<Result<QuarkEntry[]>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const r = await this.api.search(kw);
    if (!r.ok) return r;
    return ok(this.localizeEntries(r.data));
  }

  /**
   * 确保 `/星幕缓存/` 存在（**带 fid 缓存**）。
   *
   * 每次起播都现查一遍目录要多吃一次同域间隔（1.5s）；
   * 缓存住之后只有"目录被手动删了"才会重建（转存失败时清缓存重试一次）。
   */
  private async ensureCacheDirCached(): Promise<Result<string>> {
    if (this.cacheDirFid) return ok(this.cacheDirFid);
    const r = await this.api.ensureCacheDir();
    if (!r.ok) return r;
    this.cacheDirFid = r.data;
    return r;
  }

  /**
   * **统一建流交付**（v4.6.9）：`playResolved` / `playOwnFile` 共用同一套判定。
   *
   * 真机根因（v4.6.7）：`v2/play` 的转码流被当成原 MKV 塞进 `StreamProxy`，文件名与
   * 字节数全用原文件的 —— mpv 拿到分辨率却解不出首帧（`窗口认领守卫超时 15s`）。
   *
   *  · 原画直链（`file/download`）→ 进代理，原文件名 + 真实字节数；
   *  · 转码 HLS → **不进代理**，直出地址并带夸克请求头（分片才不 403）；
   *  · 转码 fMP4 → 进代理，后缀规整为 `.mp4`，总长交给上游 `Content-Range` 探测。
   */
  private buildStreamDelivery(
    fid: string,
    link: QuarkDirectLink,
    viaPlayApi: boolean,
    fallbackName: string,
  ): { streamUrl: string; streamToken: string; streamHeaders?: Record<string, string> } {
    const url = link.url;
    /** 地址来自 `file/v2/play` 的转码流（HLS 或 fMP4），不是原文件本身 */
    if (viaPlayApi && isHlsUrl(url)) {
      const { headers } = buildQuarkStreamHeaders(this.currentCookie(), QUARK_PC_CLIENT_UA);
      this.log(`[quark] 官方转码流为 HLS → 直出 mpv（不经本地代理）：${url.slice(0, 72)}`);
      return { streamUrl: url, streamToken: '', streamHeaders: headers };
    }
    const baseName = viaPlayApi ? `${fallbackName.replace(/\.[^.]+$/, '')}.mp4` : fallbackName;
    const sess = this.proxy.createSession({
      fid,
      fileName: baseName,
      totalBytes: viaPlayApi ? 0 : link.sizeBytes,
      cacheDir: this.cacheRoot,
      maxCacheBytes: this.maxCacheBytes,
      ...(viaPlayApi ? { gentleOnDemand: true } : {}),
    });
    this.log(`[stream] 会话就绪 ${baseName} (${viaPlayApi ? '转码流·按需温和，总长由上游探测' : link.sizeBytes + ' B'}) → ${sess.url}`);
    return { streamUrl: sess.url, streamToken: sess.token };
  }

  /** 当前登录态的 Cookie（转码流直出时随请求头带给 mpv；未登录为空串） */
  private currentCookie(): string {
    try { return this.api.currentCookie(); } catch { return ''; }
  }

  /* ============================================================
     粘贴即播
     ============================================================ */

  /** 只解析，不起播（界面上"先看看这个链接里有什么"用） */
  async resolve(rawText: string, opts: { fast?: boolean } = {}): Promise<Result<ShareResolution>> {
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const r = await resolveShare(rawText, this.api, {
      log: this.log,
      /** 快速模式：拿到第一个可播视频就停（搜盘一键播放用） */
      ...(opts.fast ? { stopAtFirstVideo: true } : {}),
    });
    if (!r.ok) {
      /**
       * ⚠ **解析失败必须清掉上一次的缓存**。
       *
       * 真机事故（v3.1.0 搜盘验收）：点第二条分享时解析 404 失败，
       * 但 `lastResolution` 还留着**上一条**的 pwdId/stoken；
       * 下一条如果分享 id 恰好不同也不会被误用 —— 真正的问题是
       * `playShare` 里"同一条分享复用解析结果"的分支会在失败后
       * 继续信任旧数据，导致"点一下 373ms 就 404"（根本没发请求）。
       */
      this.lastResolution = null;
      this.lastRawShare = { raw: '', fast: false };
      return r;
    }
    /** 记住原文：快速解析可能缺 `share_fid_token`，转存前要能退回完整解析 */
    this.lastRawShare = { raw: rawText, fast: opts.fast === true };
    this.lastResolution = {
      pwdId: r.data.pwdId,
      stoken: r.data.stoken,
      res: r.data.resolution,
      fidTokens: new Map(r.data.fidTokens),
      resolvedAt: Date.now(),
    };
    return ok(r.data.resolution);
  }

  /**
   * 粘贴即播：解析 → (复用 or 转存) → 直链 → 流代理 → 准备给 mpv 的 URL。
   *
   * **注意：本方法不自己起播**（不碰 mpv），只把 URL 与元信息返回给上层
   * （上层 = ipc handler → stage.play）。这样"解析/转存"与"播放器"解耦，
   * 单测与真机验收都能分别验证。
   *
   * **同一条分享第二次粘贴不会重新展开**：实测"换 stoken + 递归列目录"
   * 是两次请求，在限速客户端下要等 3 秒（1.5s/次同域间隔）；
   * 而重复展开超大分享（600 条上限）还会白烧几十次请求 —— 风控最敏感的地方。
   * 所以只要 `shareId` 和上次一样，直接复用上次的解析结果。
   */
  async playShare(rawText: string, opts: { fast?: boolean; episodeIndex?: number; episodeFid?: string; episodeName?: string } = {}): Promise<Result<SharePlayResult>> {
    await this.ensureStarted();
    this.ownDriveContext = null;
    /**
     * **历史记录里的裸 `shareId` 也要能播**（v3.3.1），多集历史带 `#ep=N` 也要直达对应集。
     */
    const { cleanKey, episodeIndex: keyEp } = splitShareKeyEpisode(rawText);
    const wantIdx = typeof opts.episodeIndex === 'number' && Number.isFinite(opts.episodeIndex) && opts.episodeIndex >= 0
      ? Math.floor(opts.episodeIndex)
      : (keyEp ?? 0);
    const wantFid = String(opts.episodeFid || '').trim();
    const wantName = normalizeEpisodeFileName(String(opts.episodeName || ''));
    const normalized = normalizeShareKey(cleanKey);
    if (normalized !== cleanKey.trim()) {
      this.log(`[quark] shareKey 是裸 id，已补全为完整链接（${normalized.length} 字符）`);
    }
    const matchEpisodeIdx = (episodes: readonly { readonly fid: string; readonly name: string }[]): number => {
      if (wantFid) {
        const i = episodes.findIndex((e) => e.fid === wantFid);
        if (i >= 0) return i;
      }
      if (wantName) {
        const i = episodes.findIndex((e) => normalizeEpisodeFileName(e.name) === wantName);
        if (i >= 0) return i;
      }
      const rawEpName = String(opts.episodeName || '').trim();
      if (rawEpName && isBareEpisodeLabel(rawEpName)) {
        const n = bareEpisodeNumber(rawEpName);
        if (n > 0) {
          const i = episodes.findIndex((e) => bareEpisodeNumber(e.name) === n);
          if (i >= 0) return i;
        }
      }
      return -1;
    };

    const parsed = parseShareText(normalized);
    const lr = this.lastResolution;
    if (parsed && lr && parsed.shareId === lr.pwdId) {
      const hit = matchEpisodeIdx(lr.res.episodes);
      if (hit >= 0) {
        this.log('[quark] 同一条分享，精确命中并复用上次解析结果');
        if (this.currentBrowseContext?.shareId !== parsed.shareId) this.currentBrowseContext = null;
        return this.playResolved(lr.res, hit);
      }
      if (!wantFid && !wantName && wantIdx < lr.res.episodes.length) {
        this.log('[quark] 同一条分享，复用上次解析结果（省 2 次请求 / 3 秒）');
        if (this.currentBrowseContext?.shareId !== parsed.shareId) this.currentBrowseContext = null;
        return this.playResolved(lr.res, wantIdx);
      }
    }
    /** 需要直达非首集或精确匹配 fid/文件名时，必须做完整解析（不能 stopAtFirstVideo） */
    const seqBeforeResolve = this.playSeq;
    const res = await this.resolve(normalized, { fast: opts.fast === true && wantIdx === 0 && !wantFid && !wantName });
    if (!res.ok) return res;
    /* v5.0.3：若解析期间已被更新的起播请求抢占，绝不覆写活跃会话的 currentBrowseContext */
    if (this.playSeq !== seqBeforeResolve) {
      return fail(appError('BAD_INPUT', '已切换到其他视频，取消本次起播'));
    }
    /* 完整解析是跨子目录扁平列表：清掉残留的旧子目录上下文，防止广播错 pdirFid */
    this.currentBrowseContext = null;
    const exactIdx = matchEpisodeIdx(res.data.episodes);
    const safeIdx = exactIdx >= 0
      ? exactIdx
      : Math.min(wantIdx, Math.max(0, res.data.episodes.length - 1));
    return this.playResolved(res.data, safeIdx);
  }

  /**
   * **按文件夹懒加载浏览夸克分享**（v4.4.0，对齐安卓版选集体验）。
   *
   * 特点：
   *  ① 零转存、只读 1~2 次请求（带 5 分钟热缓存，来回切文件夹 0ms）；
   *  ② 根目录若只有 1 个子文件夹且 0 视频，自动穿透外壳（最多 2 层，保留面包屑）；
   *  ③ 文件夹按自然序排前面（如 `001-176`），视频经广告清洗+同目录字幕配对后按自然集数排序。
   */
  async browseShare(req: ShareBrowseRequest): Promise<Result<ShareBrowsePage>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));

    const SHARE_CACHE_TTL_MS = 5 * 60 * 1000;
    const parsed = req.rawText ? parseShareText(normalizeShareKey(req.rawText)) : null;
    const shareId = String(req.shareId || parsed?.shareId || '').trim();
    const passcode = String(req.passcode ?? parsed?.passcode ?? '').trim();
    if (!shareId) {
      return fail(appError('BAD_INPUT', '这段文字里没找到夸克分享链接，请检查是不是复制全了'));
    }

    const now = Date.now();
    let stoken = String(req.stoken || '').trim();
    let shareTitle = String(parsed?.title || '').trim();
    let author = '';

    const tokHit = !req.force ? this.shareTokenCache.get(shareId) : undefined;
    if (tokHit && now - tokHit.at < SHARE_CACHE_TTL_MS && (!passcode || tokHit.passcode === passcode)) {
      if (!stoken) stoken = tokHit.stoken;
      if (!shareTitle) shareTitle = tokHit.title;
      author = tokHit.author;
    }

    if (!stoken) {
      const tok = await this.api.shareTokenInfo(shareId, passcode);
      if (!tok.ok) return tok;
      stoken = tok.data.stoken;
      if (!shareTitle && tok.data.title) shareTitle = tok.data.title;
      author = tok.data.author;
      this.shareTokenCache.set(shareId, { at: Date.now(), stoken, title: shareTitle, author, passcode });
    }

    const fetchDir = async (fid: string, allowTokenRetry = true): Promise<Result<QuarkEntry[]>> => {
      const key = `${shareId}:${fid || '0'}`;
      if (!req.force) {
        const hit = this.shareDirCache.get(key);
        if (hit && Date.now() - hit.at < SHARE_CACHE_TTL_MS) return ok(hit.entries);
      }
      const all: QuarkEntry[] = [];
      for (let page = 1; page <= 3; page++) {
        const r = await this.api.shareDir(shareId, stoken, fid || '0', page, 200);
        if (!r.ok) {
          /** v4.6.13：stoken 过期时真正失效缓存、重换新 stoken 并重试 1 次（旧版只删了缓存没重试） */
          if (page === 1 && allowTokenRetry && r.error.code !== 'AUTH' && r.error.code !== 'RATE_LIMIT') {
            this.shareTokenCache.delete(shareId);
            const tok2 = await this.api.shareTokenInfo(shareId, passcode);
            if (tok2.ok && tok2.data.stoken) {
              stoken = tok2.data.stoken;
              if (!shareTitle && tok2.data.title) shareTitle = tok2.data.title;
              author = tok2.data.author || author;
              this.shareTokenCache.set(shareId, { at: Date.now(), stoken, title: shareTitle, author, passcode });
              return fetchDir(fid, false);
            }
          }
          return r;
        }
        all.push(...r.data);
        if (r.data.length < 200) break;
      }
      this.shareDirCache.set(key, { at: Date.now(), entries: all });
      return ok(all);
    };

    const parseEntries = (entries: readonly QuarkEntry[]) => {
      const folders: ShareBrowseFolder[] = entries
        .filter((e) => e.isDir)
        .map((e) => ({ fid: e.fid, name: e.name }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true }));
      const tokenByFid = new Map<string, string>();
      for (const e of entries) {
        if (!e.isDir && e.shareFidToken) tokenByFid.set(e.fid, e.shareFidToken);
      }
      const cleaned = cleanDirectoryEntries(entries);
      const eps = this.localizeEpisodes(buildEpisodes(cleaned.videos, cleaned.subtitles));
      const videos: ShareBrowseFile[] = eps.map((ep) => ({
        ...ep,
        shareFidToken: tokenByFid.get(ep.fid) ?? '',
        ...(ep.subtitleFid && tokenByFid.get(ep.subtitleFid)
          ? { subtitleFidToken: tokenByFid.get(ep.subtitleFid)! }
          : {}),
      }));
      return { folders, videos, filteredCount: cleaned.filtered.length };
    };

    let curFid = String(req.pdirFid || '0').trim() || '0';
    let crumbs: ShareBrowseCrumb[] = req.crumbs && req.crumbs.length
      ? req.crumbs.map((c) => ({ fid: c.fid, name: c.name }))
      : [{ fid: '0', name: '根目录' }];
    if (curFid !== '0') {
      const idx = crumbs.findIndex((c) => c.fid === curFid);
      if (idx >= 0) crumbs = crumbs.slice(0, idx + 1);
      else crumbs = [...crumbs, { fid: curFid, name: req.folderName || '文件夹' }];
    } else {
      crumbs = [{ fid: '0', name: '根目录' }];
    }

    const r0 = await fetchDir(curFid);
    if (!r0.ok) return r0;
    let parsedDir = parseEntries(r0.data);

    /** 首次打开根目录且只有单个外壳文件夹（0 视频）→ 自动穿透最多 2 层，免去无意义多点一次 */
    if (curFid === '0' && !req.noAutoUnwrap) {
      for (let depth = 0; depth < 2; depth++) {
        if (parsedDir.videos.length > 0 || parsedDir.folders.length !== 1) break;
        const only = parsedDir.folders[0]!;
        const rSub = await fetchDir(only.fid);
        if (!rSub.ok) break;
        curFid = only.fid;
        crumbs = [...crumbs, { fid: only.fid, name: only.name }];
        /* v4.6.7：自动穿透遇到的目录名可能是 `Season 1` / `001-176`，
           这种弱名不能当成分享标题，否则记录页全是 `Season 1` */
        if (!shareTitle && !isWeakTitle(only.name)) shareTitle = only.name;
        parsedDir = parseEntries(rSub.data);
      }
    }

    if (!shareTitle) {
      shareTitle = pickRealTitle({
        crumbs: crumbs.filter((c) => c.fid !== '0').map((c) => c.name),
        fileName: parsedDir.videos[0]?.name,
        fallback: guessTitle(parsedDir.videos.map((v) => v.name), '') || '夸克分享',
      });
    }

    this.log(`[share-browse] ${shareId} pdir=${curFid} → ${parsedDir.folders.length} 文件夹 · ${parsedDir.videos.length} 集`);
    const page: ShareBrowsePage = {
      shareId,
      passcode,
      stoken,
      shareTitle,
      author,
      pdirFid: curFid,
      crumbs,
      folders: parsedDir.folders,
      videos: parsedDir.videos,
      filteredCount: parsedDir.filteredCount,
    };
    /* v4.6.6：缓存最近一次浏览页，全屏 HUD 切子目录时直接复用 */
    this.lastBrowsePage = page;
    return ok(page);
  }

  /**
   * **从文件夹/选集浏览器直接起播某一集**（v4.4.0）。
   *
   * 把当前文件夹的全部视频装进 `lastResolution`（保证播放页右侧选集切集秒切换），
   * 同时保存 `currentBrowseContext` 让播放页也能直接进入 `001-176` 等兄弟/子文件夹。
   */
  async playShareFile(req: SharePlayFileRequest): Promise<Result<SharePlayResult>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    if (!req.videos || !req.videos.length) {
      return fail(appError('BAD_INPUT', '当前文件夹里没有可播放的视频'));
    }

    const fidTokens = new Map<string, string>();
    for (const v of req.videos) {
      if (v.shareFidToken) fidTokens.set(v.fid, v.shareFidToken);
      if (v.subtitleFid && v.subtitleFidToken) fidTokens.set(v.subtitleFid, v.subtitleFidToken);
    }

    const title = String(req.titleHint || req.shareTitle || '').trim() || '夸克分享';
    const res: ShareResolution = {
      kind: req.videos.length === 1 ? 'single' : 'series',
      shareId: req.shareId,
      passcode: req.passcode || '',
      title,
      episodes: req.videos,
      filtered: [],
    };
    const prevRawShare = this.lastRawShare;
    const prevResolution = this.lastResolution;
    const prevBrowseCtx = this.currentBrowseContext;
    const prevOwnCtx = this.ownDriveContext;

    this.lastRawShare = { raw: buildShareLink(req.shareId, req.passcode), fast: false };
    this.lastResolution = {
      pwdId: req.shareId,
      stoken: req.stoken,
      res,
      fidTokens,
      resolvedAt: Date.now(),
    };
    const ctx: ShareBrowseContext = {
      shareId: req.shareId,
      passcode: req.passcode || '',
      stoken: req.stoken,
      shareTitle: req.shareTitle || title,
      author: req.author || '',
      pdirFid: req.pdirFid || '0',
      crumbs: req.crumbs,
      folders: req.folders,
    };
    this.currentBrowseContext = ctx;
    this.ownDriveContext = null;

    const safeIdx = Math.max(0, Math.min(Math.floor(req.index || 0), req.videos.length - 1));
    const played = await this.playResolved(res, safeIdx);
    if (!played.ok) {
      /* v5.0.3：子目录起播失败时无损回滚旧会话上下文，防破坏正在播剧集的选集抽屉 */
      if (this.lastResolution?.pwdId === req.shareId && this.currentBrowseContext === ctx) {
        this.lastRawShare = prevRawShare;
        this.lastResolution = prevResolution;
        this.currentBrowseContext = prevBrowseCtx;
        this.ownDriveContext = prevOwnCtx;
      }
      return played;
    }
    return ok({ ...played.data, browseContext: ctx });
  }

  /** 同步作废在途起播/转存（退出播放或取消加载时由主进程第一行调用，杜绝后台偷播） */
  cancelPendingPlay(): void {
    ++this.playSeq;
  }

  /** 切集（按当前活跃播放源判定「我的网盘」或分享链接，避免播放网盘时解析过分享导致切集被劫持） */
  async selectEpisode(index: number): Promise<Result<SharePlayResult>> {
    if (this.ownDriveContext && (!this.current || this.current.pwdId === '')) {
      const ctx = this.ownDriveContext;
      const safe = Math.max(0, Math.min(Math.floor(index || 0), ctx.episodes.length - 1));
      const target = ctx.episodes[safe];
      if (!target) return fail(appError('BAD_INPUT', '选集下标越界'));
      /*
        v4.6.16：绝不把上一集的 ctx.syncShareMeta 盲传给另一集！
        超过 50 集分批边界（第 50 → 51 集）或首集降级单集分享时，旧 shareId 里根本没有目标集，
        盲传会导致对端 100% 找不到剧集。交由 buildOwnDriveResult 按 target.fid 查每集独立的 driveShareCache，
        未命中时自动走 ensureTempShareForOwnFile 为新批次生成临时分享。
      */
      return this.playOwnFile({
        fid: target.fid,
        pdirFid: ctx.pdirFid,
        dirName: ctx.dirName,
        fileName: target.name,
        siblings: ctx.entries,
      });
    }
    if (!this.lastResolution) {
      return fail(appError('BAD_INPUT', '还没有解析过分享链接，请先粘贴一条夸克分享'));
    }
    const r = await this.playResolved(this.lastResolution.res, index);
    if (!r.ok) return r;
    return ok({
      ...r.data,
      ...(this.currentBrowseContext && this.currentBrowseContext.shareId === this.lastResolution.pwdId
        ? { browseContext: this.currentBrowseContext }
        : {}),
    });
  }
  /** 播放自己网盘里的一个文件（不涉及分享/转存；v4.6.14 支持同目录选集与一起看同步上下文） */
  async playOwnFile(fidOrReq: string | OwnFilePlayRequest): Promise<Result<SharePlayResult>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const req: OwnFilePlayRequest = typeof fidOrReq === 'string' ? { fid: fidOrReq } : fidOrReq;
    const fid = String(req?.fid ?? '').trim();
    if (!fid) return fail(appError('BAD_INPUT', '缺少要播放的网盘文件 id'));
    const seq = ++this.playSeq;
    const stale = (): boolean => seq !== this.playSeq;
    const got = await this.resolveStreamFor(fid);
    if (!got.ok) return got;
    if (stale()) return fail(appError('BAD_INPUT', '已切换到其他视频，取消本次起播'));
    const dl = got.data;

    await this.enqueuePrevious(fid);
    if (stale()) return fail(appError('BAD_INPUT', '已切换到其他视频，取消本次起播'));
    const prev = this.current;
    this.current = null;
    if (prev) {
      void this.proxy.destroySession(prev.streamToken).catch(() => { /* 后台清理失败不影响起播 */ });
    }

    this.directUrls.set(fid, dl.link.url);
    const fileName = req.fileName || dl.link.fileName || 'video.mp4';
    const delivery = this.buildStreamDelivery(fid, dl.link, dl.viaPlayApi, fileName);
    const qualities = buildQualities(dl.link.transcode);
    const selected = dl.viaPlayApi ? (dl.link.transcode[0]?.id ?? 'original') : 'original';
    const built = await this.buildOwnDriveResult(fid, fileName, dl.link.sizeBytes, req, stale);
    if (stale()) return fail(appError('BAD_INPUT', '已切换到其他视频，取消本次起播'));
    this.lastResolution = null;
    this.currentBrowseContext = null;
    this.current = {
      pwdId: '', index: built.index, cloudFid: fid, title: built.title,
      episodes: built.episodes, streamToken: delivery.streamToken, directUrl: dl.link.url, originalDirectUrl: dl.viaPlayApi ? '' : dl.link.url, originKey: 'own:' + fid,
      qualities, selectedQuality: selected,
      transcodeUrls: new Map(dl.link.transcode.map((t) => [t.id, t.url])),
      transcodeFetchedAt: Date.now(),
      ...(!dl.viaPlayApi ? { originalFetchedAt: Date.now() } : {}),
    };
    return ok({
      ok: true, index: built.index, total: built.episodes.length, title: built.title,
      episodes: built.episodes,
      streamUrl: delivery.streamUrl,
      ...(delivery.streamHeaders ? { streamHeaders: delivery.streamHeaders } : {}),
      fid,
      qualities,
      driveContext: built.driveContext,
    });
  }


  /**
   * **取可播放直链（v5.1.0 夸克官方播放器流策略 + 按需原画双模式）**：
   *
   *  · **默认模式（`preferOriginal = false`，对齐夸克官方客户端）**：
   *    优先调用 `file/v2/play` 获取官方 4K/2K/超清/高清/流畅 HLS 转码流（仅需 0.6~1.2 MB/s 即可秒开 4K，
   *    拖动即响、一起看亚秒对齐）；画质菜单中仍常驻「原画（会员直链）」，点击即按需拉取 `file/download`；
   *    若视频尚未转码导致 `v2/play` 无流（非 AUTH/RATE_LIMIT），自动回落 `file/download` 原画直链。
   *  · **默认原画模式（`preferOriginal = true`）**：
   *    优先调用 `file/download` 会员原画直链，同时后台静默补拉 `file/v2/play` 档位；
   *    若遇 23018 大小限制等非鉴权/非频控错误则自动降级 `file/v2/play`。
   */
  private async resolveStreamFor(
    fid: string,
    knownSize = 0,
  ): Promise<Result<{ readonly link: QuarkDirectLink; readonly viaPlayApi: boolean }>> {
    void knownSize;
    if (!this.preferOriginal) {
      const cached = this.playUrlCache.get(fid);
      if (cached && (Date.now() - cached.at) < QuarkService.PLAY_URL_CACHE_TTL_MS) {
        const map = this.transcodeUrlsByFid(fid);
        for (const s of cached.data.transcode ?? []) {
          if (s.url) map.set(s.id, s.url);
        }
        this.log('[quark] 命中官方播放流缓存（0ms 网络延迟）：' + cached.data.url.slice(0, 80));
        return ok({ link: cached.data, viaPlayApi: true });
      }
      const playFirst = await this.api.getPlayUrl(fid);
      if (playFirst.ok) {
        if (this.playUrlCache.size >= QuarkService.PLAY_URL_CACHE_MAX) {
          const oldestKey = this.playUrlCache.keys().next().value;
          if (oldestKey !== undefined) this.playUrlCache.delete(oldestKey);
        }
        this.playUrlCache.set(fid, { at: Date.now(), data: playFirst.data });
        const map = this.transcodeUrlsByFid(fid);
        for (const s of playFirst.data.transcode ?? []) {
          if (s.url) map.set(s.id, s.url);
        }
        this.log('[quark] 已启用夸克官方播放流（4K/多档低带宽秒开，随时可切原画）：' + playFirst.data.url.slice(0, 80));
        return ok({ link: playFirst.data, viaPlayApi: true });
      }
      if (playFirst.error.code === 'RATE_LIMIT' || playFirst.error.code === 'AUTH') return playFirst;
      this.log('[quark] 官方播放流暂不可用，自动回落原画直链：' + playFirst.error.message);
      const dlFallback = await this.api.getDownloadUrl(fid);
      if (dlFallback.ok) {
        return ok({ link: dlFallback.data, viaPlayApi: false });
      }
      this.log(`[quark] 两路都失败 · file/v2/play=${playFirst.error.message} · file/download=${dlFallback.error.message}`);
      return fail(appError('NETWORK', `这条视频打不开：${playFirst.error.message}`, playFirst.error.detail));
    }

    if (this.downloadSizeLimitHit) {
      this.log('[quark] 本会话已确认大文件走不了 file/download，直接请求 v2/play（省一次必败）');
      const direct = await this.api.getPlayUrl(fid);
      if (direct.ok) {
        return ok({ link: direct.data, viaPlayApi: true });
      }
      this.log('[quark] 直连 v2/play 失败，回退完整链路：' + direct.error.message);
    }
    const dl = await this.api.getDownloadUrl(fid);
    if (dl.ok) {
      void this.supplementTranscode(fid);
      return ok({ link: dl.data, viaPlayApi: false });
    }
    if (/23018|file size limit|下载.*大小|size limit/i.test(dl.error.message)) {
      if (!this.downloadSizeLimitHit) {
        this.downloadSizeLimitHit = true;
        this.log('[quark] 记住：23018（下载通道大小限制）→ 本会话后续大文件直接走 v2/play');
      }
    }
    if (dl.error.code === 'RATE_LIMIT' || dl.error.code === 'AUTH') return dl;

    this.log('[quark] file/download 不可用，自动降级到官方播放接口 file/v2/play：'
      + dl.error.message);
    const pl = await this.api.getPlayUrl(fid);
    if (!pl.ok) {
      this.log(`[quark] 两路都失败 · file/download=${dl.error.message}`
        + ` · file/v2/play=${pl.error.message}`
        + (pl.error.detail ? `（${pl.error.detail}）` : ''));
      return fail(appError('NETWORK', `这条视频打不开：${pl.error.message}`, pl.error.detail));
    }
    this.log('[quark] 已切到官方播放流（无本地滚动缓存）：' + pl.data.url.slice(0, 80));
    return ok({ link: pl.data, viaPlayApi: true });
  }

  /** v4.6.13：清空指定分享的 stoken 与目录缓存，防止继续携带超过 15 分钟的陈旧令牌 */
  private invalidateShareCaches(pwdId: string): void {
    this.shareTokenCache.delete(pwdId);
    const prefix = `${pwdId}:`;
    for (const k of [...this.shareDirCache.keys()]) {
      if (k.startsWith(prefix)) this.shareDirCache.delete(k);
    }
  }

  /**
   * v4.6.13：刷新当前分享的 `stoken` 与 `share_fid_token` 映射。
   * 优先走当前所在子目录（`currentBrowseContext`）2 次请求快速刷新；无浏览上下文时退回完整 `resolve`。
   */
  private async refreshResolutionTokens(pwdId: string): Promise<boolean> {
    this.invalidateShareCaches(pwdId);
    const ctx = this.currentBrowseContext;
    if (ctx && ctx.shareId === pwdId) {
      let br = await this.browseShare({
        shareId: ctx.shareId,
        passcode: ctx.passcode,
        pdirFid: ctx.pdirFid,
        crumbs: ctx.crumbs,
        force: true,
        noAutoUnwrap: true,
      });
      /* v4.6.16：若旧子目录 fid 在扁平临时分享中不可列或为空，自动回退根目录 '0' 刷新令牌 */
      if ((!br.ok || br.data.videos.length === 0) && ctx.pdirFid && ctx.pdirFid !== '0') {
        const rootBr = await this.browseShare({
          shareId: ctx.shareId,
          passcode: ctx.passcode,
          pdirFid: '0',
          crumbs: [],
          force: true,
          noAutoUnwrap: true,
        });
        if (rootBr.ok && rootBr.data.videos.length > 0) br = rootBr;
      }
      if (br.ok && this.lastResolution && this.lastResolution.pwdId === pwdId) {
        const freshMap = new Map(this.lastResolution.fidTokens);
        for (const v of br.data.videos) {
          if (v.shareFidToken) freshMap.set(v.fid, v.shareFidToken);
          if (v.subtitleFid && v.subtitleFidToken) freshMap.set(v.subtitleFid, v.subtitleFidToken);
        }
        this.lastResolution = {
          ...this.lastResolution,
          stoken: br.data.stoken,
          fidTokens: freshMap,
          resolvedAt: Date.now(),
        };
        this.currentBrowseContext = { ...ctx, stoken: br.data.stoken, pdirFid: br.data.pdirFid || ctx.pdirFid };
        this.log(`[quark] 已刷新分享目录令牌（stoken + ${br.data.videos.length} 集 share_fid_token）`);
        return true;
      }
    }
    if (this.lastRawShare.raw) {
      const full = await this.resolve(this.lastRawShare.raw);
      return full.ok;
    }
    return false;
  }

  /** 核心：给定已解析结果 + 集下标，走完"转存/复用 → 直链 → 流代理" */
  private async playResolved(
    res: ShareResolution,
    index: number,
    /**
     * 内部重试标记（v3.7.0）。`true` 时**跳过 60 秒复用缓存**，强制重新转存：
     * 真机账单里 HUANY 复用了一条**云盘里不存在**的 fid（`code=21001 file not found`），
     * 必须作废并重新转存，否则用户连点多少次都是同一条死 fid。
     */
    opts: { skipReuse?: boolean } = {},
  ): Promise<Result<SharePlayResult>> {
    if (res.kind === 'empty' || !res.episodes.length) {
      return fail(appError('BAD_INPUT', res.reason || '这个分享里没有能播的视频'));
    }
    const i = Math.max(0, Math.min(index, res.episodes.length - 1));
    const ep = res.episodes[i];
    if (!ep) return fail(appError('BAD_INPUT', '选集下标越界'));

    let lr: NonNullable<typeof this.lastResolution> = this.lastResolution!;
    if (!lr) return fail(appError('BAD_INPUT', '解析结果丢失，请重新粘贴分享'));    const originKey = `${res.shareId}:${ep.fid}`;

    /**
     * 领一个序号，并在每个 await 之后核对"我还是最新的吗"。
     * 不是最新的就直接放弃 —— 避免两次点击交错把 `current` 写成错乱组合
     * （实测：转存了第 2 集，播的却是第 1 集）。
     */
    const mySeq = ++this.playSeq;
    /** 每次新起播立刻清空上一部遗留的伴随字幕，防止失败/抢占时串片挂载 */
    this.pendingSubtitle = null;
    const stale = (): boolean => mySeq !== this.playSeq;
    const STALE = (): Result<SharePlayResult> => {
      this.log('[quark] 这次起播已被更晚的选择取代，放弃（已转存的文件交给清理账本）');
      return fail(appError('BAD_INPUT', '已经切到别的集了'));
    };

    // ---- ① 60 秒内复用：直接拿现成 fid，不转存 ----
    const reused = opts.skipReuse ? null : this.cleaner.tryReuse(originKey);
    let cloudFid = reused?.fid ?? '';
    const extraCloudFids: string[] = [];

    if (!cloudFid) {
      // ---- ② 只转存**这一集** ----
      let pick = pickFidsToSave(res, i);
      if (!pick.fids.length) return fail(appError('BAD_INPUT', pick.reason));
      this.log(`[quark] ${pick.reason}`);

      /**
       * **`share_fid_token` 缺一条，整次转存就会 404。**
       *
       * 真机实测（v3.1.0 搜盘快速模式）：快速解析只展开到"第一个有视频的目录"，
       * 某些 fid 的 token 没被记录到，`fid_token_list` 里出现空串 →
       * 夸克回 `404 file not found`，用户看到"起播失败"。
       *
       * 这里的处理：**缺 token 就退回完整解析一次**（慢 2~3 秒，但不会失败），
       * 完整解析走的是同一条 `resolveShare`，只是不传 `stopAtFirstVideo`。
       */
      const missingToken = pick.fids.some((f) => !lr.fidTokens.get(f));
      if (missingToken && this.lastRawShare.raw) {
        this.log('[quark] share_fid_token 不完整（快速解析导致），退回完整解析一次');
        const full = await this.resolve(this.lastRawShare.raw);
        if (full.ok) {
          /**
           * **按目标集的 `fid` 精确回查**（v4.0.2 治本）。
           *
           * 旧实现写的是 `episodes.findIndex((e) => 有 token)` —— 返回值是
           * **第一个**有 token 的集，于是用户点第 4 集、完整解析后又被"改播第 1 集"
           * 覆盖回去（真机复现：点 4 播 1）。现在先按 `fid` 找用户点的那一集：
           * 它只要有 token 就**原地继续**；只有它确实没有 token 才回退。
           */
          const lr2 = this.lastResolution;
          if (stale()) return STALE();
          const chosen = chooseEpisodeAfterFullResolve(
            full.data.episodes, ep.fid, (f) => lr2?.fidTokens.get(f),
          );
          const idx2 = chosen.index;
          if (idx2 >= 0 && chosen.exact) {
            this.log(`[quark] 完整解析后第 ${idx2 + 1} 集已有 token → 继续转存这一集（不回跳）`);
            res = full.data;
            if (lr2) lr = lr2;
            pick = pickFidsToSave(res, idx2);
          } else if (idx2 >= 0) {
            /**
             * **目标集本身确实没有 token**（夸克对某些资源不回
             * `share_fid_token`，转存必然 404）→ 才退到最近的可转存集，
             * 并在日志里明确写清"是哪一集缺、退到哪一集"。
             */
            this.log(`[quark] 第 ${i + 1} 集确实缺 token，改播第 ${idx2 + 1} 集（可转存）`);
            return this.playResolved(full.data, idx2);
          } else {
            this.log('[quark] 完整解析后仍没有可转存的集（源未提供 share_fid_token）');
          }
        } else {
          this.log('[quark] 完整解析也失败：' + full.error.message);
        }
      }

      /**
       * **分享包内自带外挂字幕：跟正片一起转存**（v4.2.0）。
       *
       * `share-parser` 早已解析出 `ep.subtitleFid`（同目录同名/同集数的字幕），
       * 但一直没人用 —— 用户得自己去点「加载本地字幕」。这里把字幕并进同一次
       * 转存请求：夸克的 `save` 接口本来就收 `fids` 数组，多带一个文件的成本是 0。
       *
       * ⚠ 只带**当前这一集**的字幕（多集分享里其它集的字幕没必要转存）。
       * 转存回来后按文件名找回它的云盘 fid，交给 `pendingSubtitle`，
       * 起播完成后由 `mountBundledSubtitle()` 静默下载 + 挂载。
       */
      /** 仅在同目录字幕也有合法 share_fid_token 时一并转存，避免缺 token 拖垮整次正片转存 */
      const wantSubFid = ep.subtitleFid
        && !pick.fids.includes(ep.subtitleFid)
        && !!lr.fidTokens.get(ep.subtitleFid)
        ? ep.subtitleFid
        : '';
      if (wantSubFid) {
        pick = { ...pick, fids: [...pick.fids, wantSubFid] };
        this.log(`[quark] 同目录字幕一并转存：${ep.subtitleName || wantSubFid.slice(0, 8)}`);
      }

      /**
       * v4.6.13：夸克 `stoken` / `share_fid_token` 约 25~30 分钟过期；
       * 超过 15 分钟主动刷新一次，避免连续追剧第 3 集换集转存 100% 失败。
       */
      if (Date.now() - lr.resolvedAt >= 15 * 60 * 1000) {
        this.log('[quark] 分享令牌缓存已满 15 分钟，主动刷新 stoken 与 share_fid_token');
        const refreshed = await this.refreshResolutionTokens(lr.pwdId);
        if (stale()) return STALE();
        if (refreshed && this.lastResolution && this.lastResolution.pwdId === lr.pwdId) {
          lr = this.lastResolution;
        }
      }

      const saveOnce = async (toDir: string) => {
        const fidTokens = pick.fids.map((f) => ({ fid: f, share_fid_token: lr.fidTokens.get(f) ?? '' }));
        return this.api.saveShare({
          pwdId: lr.pwdId,
          stoken: lr.stoken,
          fids: pick.fids,
          toPdirFid: toDir,
          fidTokenList: fidTokens,
        });
      };

      let dir = await this.ensureCacheDirCached();
      if (!dir.ok) return dir;
      if (stale()) return STALE();
      let saved = await saveOnce(dir.data);
      /**
       * 目录被用户在网盘里手动删掉了 → 转存会报"目录不存在"。
       * 这时清掉 fid 缓存、重建目录，**只重试一次**（不循环）。
       */
      if (!saved.ok && /目录|dir|not.?exist/i.test(saved.error.message)) {
        this.cacheDirFid = null;
        const dir2 = await this.ensureCacheDirCached();
        if (!dir2.ok) return dir2;
        dir = dir2;
        saved = await saveOnce(dir2.data);
      }
      /**
       * v4.6.13 / v5.0.2：命中 41017（禁止转存自己的分享）立即 0 重试短路，
       * 并自动在自己网盘按文件名+体积定位原文件无缝直开，绝不再白撞写接口或弹出 41017 报错！
       */
      if (!saved.ok && isSelfShareSaveError(saved.error)) {
        const located = await this.findOwnDriveFileForSelfShare(ep.name, ep.sizeBytes);
        if (located) {
          this.log(`[quark] 命中 41017 自转存 → 自动直开自己网盘原文件 ${located.name} (${located.fid})`);
          return this.playOwnFile({
            fid: located.fid,
            ...(located.pdirFid ? { pdirFid: located.pdirFid } : {}),
            fileName: located.name,
            syncShareMeta: {
              shareId: lr.pwdId,
              passcode: lr.res.passcode || '',
              ...(this.ownerTag() ? { ownerTag: this.ownerTag() } : {}),
            },
          });
        }
        return fail(appError(
          'BAD_INPUT',
          '这是你自己网盘分享的视频，夸克不允许转存自己的分享，请直接到「我的网盘」里打开播放',
        ));
      }
      if (!saved.ok
        && saved.error.code !== 'AUTH'
        && saved.error.code !== 'RATE_LIMIT'
        && !/容量|空间|space/i.test(saved.error.message)) {
        this.log(`[quark] 转存首试失败（${saved.error.message}），刷新 stoken 与 share_fid_token 后重试`);
        const refreshed = await this.refreshResolutionTokens(lr.pwdId);
        if (stale()) return STALE();
        if (refreshed && this.lastResolution && this.lastResolution.pwdId === lr.pwdId) {
          lr = this.lastResolution;
          saved = await saveOnce(dir.data);
        }
      }
      if (!saved.ok) return saved;
      const isSubExt = (n: string): boolean => /\.(srt|ass|ssa|vtt|sub)$/i.test(n);
      /** 避免夸克返回数组把伴随字幕排在第 0 位导致拿字幕当视频起播 */
      const first = saved.data.find((x) => x.fid && (!x.name || !isSubExt(x.name))) ?? saved.data[0];
      if (!first || !first.fid) {
        return fail(appError('NETWORK', '转存似乎成功了，但没拿到文件 id，请再点一次试播'));
      }
      cloudFid = first.fid;
      // ---- ③ 记账（白名单的唯一来源）----
      this.cleaner.recordSaved({
        fid: cloudFid,
        name: first.name || ep.name,
        dirFid: dir.data,
        originKey,
      });
      if (wantSubFid && ep.subtitleName) {
        const subSaved = saved.data.find((x) => x.fid !== cloudFid && x.name === ep.subtitleName)
          ?? saved.data.find((x) => x.fid !== cloudFid && (!x.name || isSubExt(x.name)))
          ?? saved.data.find((x) => x.fid !== cloudFid);
        if (subSaved?.fid) {
          const subInfo = { fid: subSaved.fid, name: subSaved.name || ep.subtitleName };
          this.pendingSubtitle = subInfo;
          this.bundledSubByOrigin.set(originKey, subInfo);
          extraCloudFids.push(subSaved.fid);
          /** 字幕也进清理账本，停播后跟正片一起清掉 */
          this.cleaner.recordSaved({
            fid: subSaved.fid,
            name: subInfo.name,
            dirFid: dir.data,
            originKey: `${originKey}:sub`,
          });
        }
      }
    } else {
      this.log('[quark] 复用 60 秒内已转存的文件，跳过转存');
      const reusedSub = this.bundledSubByOrigin.get(originKey);
      if (reusedSub) {
        this.pendingSubtitle = reusedSub;
        extraCloudFids.push(reusedSub.fid);
      }
    }
    if (stale()) return STALE();

    // ---- ④ 直链（失败则无感降级到 file/v2/play）----
    const dl = await this.resolveStreamFor(cloudFid, ep.sizeBytes ?? 0);
    if (!dl.ok) {
      /**
       * **`file not found` = 这个 fid 在云盘里不存在，必须作废并重新转存**（v3.7.0）。
       *
       * 真机账单（HUANY）：转存接口回了 `f6219324…`，但随后
       * `file/download` 与 `file/v2/play` 双双 `status=404 code=21001
       * message=file not found`。这是**转存没落地**（或文件已被云盘侧清掉），
       * 不是网络问题。旧实现把它归成 NETWORK、还留着这条 fid 让 60 秒复用
       * 继续命中 —— 用户连点两次都撞同一条死 fid，界面只显示"网络有点问题"。
       *
       * 现在：作废账本条目 + **强制重新转存一次**（跳过复用缓存）。
       * 重新转存仍失败就如实返回给用户（此时才是真正的"这条片打不开"）。
       */
      if (isFileNotFound(dl.error) && !opts.skipReuse) {
        this.log('[quark] 直链报 file not found → 该 fid 在云盘不存在，作废并重新转存一次');
        this.cleaner.forgetBroken(cloudFid);
        return this.playResolved(res, i, { skipReuse: true });
      }
      return dl;
    }
    this.directUrls.set(cloudFid, dl.data.link.url);   // 续签/重试时按 fid 命中
    if (stale()) return STALE();

    // ---- ⑤ 上一集入清理队列（切集时）----
    await this.enqueuePrevious(cloudFid);
    if (stale()) return STALE();

    // ---- ⑥ 销毁旧流会话，建新的 ----
    /**
     * **先把 `current` 摘掉，再销毁旧会话。**
     *
     * 顺序反了会有一个真实的竞态窗口：`destroySession` 是异步的（要等
     * 上游 abort 完成 + 递归删缓存目录，Windows 上可能几百毫秒），
     * 这段时间里旧会话的在飞请求还会打到 `fetchUpstream`，
     * 而 `this.current` 仍指向**旧的一集** —— 如果此时 fid 已被换成新的，
     * 那些旧请求就会拿到"fid 不匹配 → 404"，日志里表现为
     * `上游 404：没有当前播放会话`（实测就是这么来的，画面卡在 0.00s）。
     */
    const prev = this.current;
    this.current = null;
    if (prev) {
      /**
       * **同步摘引用 + 异步销毁**（v4.1.0 切集提速）。
       *
       * 旧实现 `await destroySession(prev.streamToken)`：它内部要
       * abort 上游连接、再**递归删整个滚动缓存目录** —— Windows 上
       * 几百毫秒到 1 秒，而这段时间新一集的 `createSession` 还没开始，
       * 用户点了下一集就干等，体感就是"切集要愣一下"。
       *
       * 现在：`current` 已经置 null（旧的在飞请求立刻拿不到会话，不会再
       * 命中旧 fid），销毁本身**不 await** —— abort 与删盘在后台跑，
       * 新会话立刻建立。`destroySession` 内部对拿到新 token 的路径是
       * 按 token 隔离的，不会误删新会话的缓存目录。
       */
      void this.proxy.destroySession(prev.streamToken).catch(() => { /* 后台清理失败不影响起播 */ });
    }
    const fileName = ep.name || dl.data.link.fileName || 'video.mp4';
    /** v4.6.9：原画直链进代理；官方转码流按封装分流（HLS 直出、fMP4 规整后进代理） */
    this.directUrls.set(cloudFid, dl.data.link.url);
    const delivery = this.buildStreamDelivery(cloudFid, dl.data.link, dl.data.viaPlayApi, fileName);
    const streamUrl = delivery.streamUrl;
    const token = delivery.streamToken;

    const qualities = buildQualities(dl.data.link.transcode);
    const selected = dl.data.viaPlayApi ? (dl.data.link.transcode[0]?.id ?? 'original') : 'original';
    const localizedEpisodes = this.localizeEpisodes(res.episodes);
    this.current = {
      pwdId: lr.pwdId, index: i, cloudFid,
      title: res.title, episodes: localizedEpisodes,
      streamToken: token, directUrl: dl.data.link.url, originalDirectUrl: dl.data.viaPlayApi ? '' : dl.data.link.url, originKey,
      /** 走的是官方转码流时如实记录档位，续签才不会串回原画 MKV */
      qualities, selectedQuality: selected,
      transcodeUrls: new Map(dl.data.link.transcode.map((t) => [t.id, t.url])),
      transcodeFetchedAt: Date.now(),
      ...(!dl.data.viaPlayApi ? { originalFetchedAt: Date.now() } : {}),
      ...(extraCloudFids.length ? { extraCloudFids } : {}),
    };

    // 外挂字幕：下载到会话临时目录（由上层调 mpv.addSubtitle）
    return ok({
      ok: true, index: i, total: localizedEpisodes.length, title: res.title,
      episodes: localizedEpisodes,
      streamUrl,
      ...(delivery.streamHeaders ? { streamHeaders: delivery.streamHeaders } : {}),
      qualities,
      /** 当前这一集的云端 fid（断点续播按它去重） */
      fid: cloudFid,
      /**
       * **续播去重键 + 重新解析用的完整分享链接**（v3.3.1 修正）。
       *
       * 旧实现存的是裸 `res.shareId`（不带域名、丢了提取码），而
       * `parseShareText` 只认 `pan.quark.cn/s/<id>` —— 于是
       * 「首页继续观看」点进去 100% 解析失败、永远播不了。
       *
       * 现在一律存完整链接 `https://pan.quark.cn/s/<id>[?pwd=<code>]`：
       * 历史记录/收藏直接喂回 `quark:playShare` 就能重新解析。
       */
      shareKey: buildShareLink(res.shareId, res.passcode),
    });
  }

  /**
   * **取走"这一集自带的外挂字幕"**（v4.2.0）。
   *
   * 起播时已经把字幕跟正片一起转存，这里返回它在网盘里的 fid 与原名；
   * 拿过一次就清空（同一集不该被重复挂载）。
   */
  takeBundledSubtitle(): { fid: string; name: string } | null {
    const p = this.pendingSubtitle;
    this.pendingSubtitle = null;
    return p;
  }

  /**
   * **下载一条自己网盘里的字幕文件**（v4.2.0）。
   *
   * 只走只读的 `file/download` 直链 —— 没有转存、没有清理账本副作用，
   * 所以调用方可以放心地"下载失败就算了"（没有外挂字幕也不影响看片）。
   */
  async downloadOwnFile(fid: string): Promise<{ name: string; bytes: Uint8Array } | null> {
    const id = String(fid || '').trim();
    if (!id) return null;
    const r = await this.api.downloadFileBytes(id);
    if (!r.ok) {
      this.log(`[quark] 字幕下载失败：${r.error.message}`);
      return null;
    }
    return r.data;
  }

  /** 切集/退播时把上一集（含同目录字幕 fid）放进清理队列（60s 防抖） */
  private async enqueuePrevious(newFid: string): Promise<void> {
    const cur = this.current;
    if (!cur || !cur.cloudFid || cur.cloudFid === newFid) return;
    if (!cur.pwdId) return;              // 自己网盘的文件不删
    if (!this.autoCleanCloud) return;    // 用户关了自动清理就不入队（账本仍留着）
    const fids = [cur.cloudFid, ...(cur.extraCloudFids ?? [])];
    this.cleaner.schedule(fids);
    this.log(`[cloud] 上一集入队待清（60s 防抖，${fids.length} 项）：${cur.cloudFid.slice(0, 8)}…`);
  }

  /**
   * 停止播放：abort 流、删本地会话缓存、把云端 fid（含伴随字幕）入队。
   * **本地是"秒删"**（强保证零残留）。
   */
  async stopPlayback(): Promise<void> {
    /** 无论当前是否已建好 current，先作废在途 playShare/playResolved，根治退出后后台起播 */
    ++this.playSeq;
    const cur = this.current;
    this.current = null;
    this.pendingSubtitle = null;
    if (!cur) return;
    try { await this.proxy.destroySession(cur.streamToken); } catch { /* */ }
    this.directUrls.delete(cur.cloudFid);
    if (this.autoCleanCloud && cur.pwdId && cur.cloudFid) {
      this.cleaner.schedule([cur.cloudFid, ...(cur.extraCloudFids ?? [])]);
    }
  }

  /** 退出时清理：先删本地，再限时清云端 */
  async disposeForExit(): Promise<void> {
    if (this.current) {
      try { await this.proxy.destroySession(this.current.streamToken); } catch { /* */ }
      this.current = null;
    }
    this.cleaner.dispose();
    try { await this.cleaner.flushForExit(); } catch { /* */ }
    await this.proxy.stop();
  }

  /* ============================================================
     上游取数（流代理回调）
     ============================================================ */

  /**
   * 流代理要数据 → 这里带着 Cookie/UA/Referer 去 CDN 拉。
   *
   * 注意：**并发由 StreamProxy 的信号量统一管**，这里不加自己的并发控制
   * （否则两处限流会互相干扰，实际并发数变得不可预测）。
   */
  private async fetchUpstream(a: {
    fid: string; start: number; end: number; signal: AbortSignal; refreshAttempt: number; onBytes?: (bytes: number) => void;
  }): Promise<{ body: Buffer; status: number; totalBytes: number; start: number; end: number }> {
    const cur = this.current;
    /**
     * 先按 fid 查续签缓存（**这一步是 403 续签能真正生效的关键**），
     * 再退回当前会话的直链。
     */
    const cached = this.directUrls.get(a.fid);
    const url = cached || (cur && cur.cloudFid === a.fid ? cur.directUrl : '');
    if (!url) {
      /**
       * **这条日志是排障的关键**：它区分三种完全不同的故障
       *   ① 没有当前会话（cur=null）—— 说明播放态被清掉了（停播/退出/切集竞态）
       *   ② fid 对不上 —— 说明**旧会话还在向代理要数据**（切集后没被 abort 干净）
       *   ③ 有会话但 directUrl 为空 —— 说明直链没拿到
       * 没有它就只能看到"画面黑着"，无从下手（实测踩过）。
       */
      this.log(`[quark] 上游 404：${cur ? `fid 不匹配（会话 ${a.fid.slice(0, 8)}… vs 当前 ${cur.cloudFid.slice(0, 8)}…）` : '没有当前播放会话'}（offset ${a.start}）`);
      return { body: Buffer.alloc(0), status: 404, totalBytes: 0, start: a.start, end: a.start };
    }

    const s = this.auth.current();
    if (!s) return { body: Buffer.alloc(0), status: 401, totalBytes: 0, start: a.start, end: a.start };

    /**
     * **离线硬闸也罩住直链拉流**。
     *
     * `RateLimitedHttpClient` 只管 API 请求；CDN 直链走的是这里的裸 `fetch`。
     * 验收期（`STARBASE_OFFLINE=1`）一旦直链指到真实域名，这里必须直接挡掉 ——
     * 否则"零外网"就只覆盖了一半链路，审计结论是假的。
     */
    if (process.env[OFFLINE_ENV_KEY] === '1') {
      try {
        const u = new URL(url);
        if (!isLoopback(u.hostname)) {
          this.log('[quark] 离线模式拒绝拉取非回环直链：' + u.hostname);
          return { body: Buffer.alloc(0), status: 403, totalBytes: 0, start: a.start, end: a.start };
        }
      } catch {
        return { body: Buffer.alloc(0), status: 400, totalBytes: 0, start: a.start, end: a.start };
      }
    }

    // 直接 fetch：CDN 不走限速客户端的域配额（它有自己的并发信号量在管）
    /**
     * **必须有超时**（v3.3.0 真机踩到）。
     *
     * 真机实测：夸克 CDN 对某些大 Range 会**接受请求但长时间不返包** ——
     * 4 个预读任务全部挂在 `await fetch()` 上，`cacheBytes` 十三次采样
     * 一个字节都不动，而 `inflight` 恒为 4：并发名额被永久占满，
     * 新位置（seek 后）无路可走，画面直接卡死并连丢 30 帧。
     *
     * 超时口径：一片 4 MiB 在 4 MB/s 下 ~1 秒，给 15 秒已经极宽松；
     * 超时后按 502 返回，`fetchWithConcurrency` 会走续签/熔断，
     * 名额立刻释放，不会拖死整个会话。
     */
    /**
     * **流式空闲看门狗超时**（v5.0.8 根治晚高峰慢网 15s 误杀熔断）：
     *  · 响应头首字节超时 15s（连头都不回立刻判定假死续签）；
     *  · 收到响应头后切流式读取，每收到数据块重置 12s 空闲看门狗，总兜底上限 90s；
     *  · 哪怕晚高峰单路降到 150 KB/s，只要数据一直在传就稳稳下完，绝不半路扔掉已下 3.5 MiB！
     */
    const HEADER_TIMEOUT_MS = 15_000;
    const IDLE_TIMEOUT_MS = 12_000;
    const HARD_CAP_MS = 90_000;
    const ctl = new AbortController();
    let abortReason = '';
    const abortWith = (why: string): void => {
      if (!abortReason) abortReason = why;
      try { ctl.abort(); } catch { /* */ }
    };
    const onClientAbort = (): void => { abortWith('client'); };
    a.signal.addEventListener('abort', onClientAbort, { once: true });
    let idleTimer: NodeJS.Timeout | null = setTimeout(() => abortWith('响应头 15s 超时'), HEADER_TIMEOUT_MS);
    const hardTimer = setTimeout(() => abortWith('单块 90s 兜底超时'), HARD_CAP_MS);
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => abortWith('数据流 12s 无新字节'), IDLE_TIMEOUT_MS);
    };
    try {
      const res = await fetch(url, {
        method: 'GET',
        /**
         * **CDN 也要"整套同源头"，且 UA 必须是取直链时用的那个客户端 UA。**
         *
         * 夸克直链的签名把 **UA + Referer + Cookie** 都算进去：
         * `file/download` 是用 `quark-cloud-drive/…` 客户端 UA 签发的，
         * 拉流时换成浏览器 UA 就会被判"不是同一个客户端"→ 403 / 断流。
         * 所以这里**不能**用 `s.userAgent`（那是我方登录时记录的浏览器 UA），
         * 必须用与签发时完全相同的 `QUARK_PC_CLIENT_UA`。
         */
        headers: {
          Cookie: s.cookie,
          'User-Agent': QUARK_PC_CLIENT_UA,
          Referer: 'https://pan.quark.cn/',
          Origin: 'https://pan.quark.cn',
          Accept: '*/*',
          'Accept-Encoding': 'identity',
          Range: `bytes=${a.start}-${a.end - 1}`,
        },
        signal: ctl.signal,
      });
      resetIdleTimer();
      // v5.0.3：严格拒绝 CDN 忽略 Range 返回 200 OK（start>0）——无论文件大小绝不把偏移 0 写入非 0 块导致花屏/解码错误
      const maxReadBytes = Math.max(CACHE_CHUNK_BYTES * 2, (a.end - a.start) + 65536);
      const cl = parseInt(res.headers.get('content-length') ?? '0', 10);
      if (res.status === 200 && a.start > 0) {
        try { await res.body?.cancel(); } catch { /* */ }
        this.log(`[quark] 上游忽略 Range(start=${a.start}) 返回 200（${cl || 'chunked'} B），已拒收防流错位`);
        return { body: Buffer.alloc(0), status: 502, totalBytes: Number.isFinite(cl) && cl > 0 ? cl : 0, start: a.start, end: a.start };
      }
      let buf: Buffer;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let gotBytes = 0;
        const cap = res.status === 200 && (a.end - a.start) > 0
          ? Math.min(maxReadBytes, Math.max(1, a.end - a.start))
          : maxReadBytes;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength > 0) {
              resetIdleTimer();
              const remain = cap - gotBytes;
              if (value.byteLength >= remain) {
                const slice = value.subarray(0, remain);
                chunks.push(slice);
                gotBytes += slice.byteLength;
                a.onBytes?.(slice.byteLength);
                try { await reader.cancel(); } catch { /* */ }
                break;
              }
              chunks.push(value);
              gotBytes += value.byteLength;
              a.onBytes?.(value.byteLength);
            }
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
      } else {
        buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0) a.onBytes?.(buf.length);
      }
      let total = 0;
      let actualStart = a.start;
      const cr = res.headers.get('content-range');
      if (cr) {
        const mRange = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(cr.trim());
        if (mRange) {
          actualStart = parseInt(mRange[1]!, 10);
          if (mRange[3] && mRange[3] !== '*') total = parseInt(mRange[3], 10) || 0;
        } else {
          const m = /\/(\d+)\s*$/.exec(cr);
          if (m && m[1]) total = parseInt(m[1], 10) || 0;
        }
      } else if (res.status === 200 && Number.isFinite(cl) && cl > 0) {
        total = cl;
      }
      if (res.status === 206 && actualStart !== a.start) {
        this.log(`[quark] 上游 206 Content-Range 偏移不符（want=${a.start}, got=${actualStart}），已拒收`);
        return { body: Buffer.alloc(0), status: 502, totalBytes: total, start: a.start, end: a.start };
      }
      return { body: buf, status: res.status, totalBytes: total, start: actualStart, end: actualStart + buf.length };
    } catch (e) {
      if (a.signal.aborted) throw e;
      const detail = abortReason || (e instanceof Error ? e.message : String(e));
      this.log('[quark] 上游拉取失败: ' + detail);
      /**
       * **超时也要能被上层识别成"可以重试"**：返回 502 + 空 body，
       * `fetchWithConcurrency` 会续签一次再试（真机复现的那次确实是
       * 直链过期导致的静默挂起，续签后立刻恢复）。
       */
      return { body: Buffer.alloc(0), status: 502, totalBytes: 0, start: a.start, end: a.start };
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      a.signal.removeEventListener('abort', onClientAbort);
    }
  }

  /** 直链续签（CDN 401/403/502 时流代理会调一次；v5.0.3 单飞锁 + 禁止原画跨容器降级） */
  private async refreshDirectUrl(fid: string): Promise<string | null> {
    const recentAt = this.lastRefreshedAt.get(fid) ?? 0;
    const cachedUrl = this.directUrls.get(fid);
    if (cachedUrl && Date.now() - recentAt < 3_000) {
      return cachedUrl;
    }
    const inflight = this.refreshInflight.get(fid);
    if (inflight) return inflight;

    const job = (async (): Promise<string | null> => {
      const cur = this.current;
      // 若当前在播的是官方转码档，优先续签对应转码档，避免中途换回原画导致流编码突变崩溃
      if (cur && cur.cloudFid === fid && cur.selectedQuality !== 'original') {
        const wantId = cur.selectedQuality;
        this.playUrlCache.delete(fid);
        const playRes = await this.api.getPlayUrl(fid);
        if (playRes.ok) {
          const streams = playRes.data.transcode ?? [];
          const map = this.transcodeUrlsByFid(fid);
          for (const s of streams) { if (s.url) map.set(s.id, s.url); }
          const matched = streams.find((s) => s.id === wantId && s.url);
          if (matched) {
            this.directUrls.set(fid, matched.url);
            this.lastRefreshedAt.set(fid, Date.now());
            if (this.current && this.current.cloudFid === fid && this.current.selectedQuality === wantId) {
              this.current = { ...this.current, directUrl: matched.url, transcodeUrls: new Map(map), transcodeFetchedAt: Date.now() };
            }
            this.log(`[quark] 转码档(${wantId})直链已续签`);
            return matched.url;
          }
        }
        /** 正在播转码档但续签未命中时绝不退回原画 MKV 直链，避免把 MKV 字节流硬塞进 fmp4 解码器 */
        this.log(`[quark] 转码档(${wantId})续签未命中，放弃跨编码回落`);
        return null;
      }

      /* v5.0.3：原画会话续签严格只走 file/download，严禁降级到 v2/play 把 m3u8/fMP4 字节拼进 MKV 代理流 */
      if (cur && cur.cloudFid === fid && cur.selectedQuality === 'original' && cur.originalDirectUrl) {
        const dlRes = await this.api.getDownloadUrl(fid);
        if (!dlRes.ok || !dlRes.data.url) {
          this.log(`[quark] 原画直链续签失败（拒绝跨容器降级）：${dlRes.ok ? '空地址' : dlRes.error.message}`);
          return null;
        }
        this.directUrls.set(fid, dlRes.data.url);
        this.lastRefreshedAt.set(fid, Date.now());
        if (this.current && this.current.cloudFid === fid && this.current.selectedQuality === 'original') {
          this.current = { ...this.current, directUrl: dlRes.data.url, originalDirectUrl: dlRes.data.url };
        }
        this.log('[quark] 原画直链已续签（单飞）');
        return dlRes.data.url;
      }

      const r = await this.resolveStreamFor(fid);
      if (!r.ok) {
        this.log('[quark] 直链续签失败：' + r.error.message);
        return null;
      }
      this.directUrls.set(fid, r.data.link.url);
      this.lastRefreshedAt.set(fid, Date.now());
      if (this.current && this.current.cloudFid === fid) {
        this.current = { ...this.current, directUrl: r.data.link.url, originalDirectUrl: r.data.viaPlayApi ? this.current.originalDirectUrl : r.data.link.url };
      }
      this.log('[quark] 直链已续签（按 fid 记住）'
        + (r.data.viaPlayApi ? ' · 走官方播放流' : ''));
      return r.data.link.url;
    })();

    this.refreshInflight.set(fid, job);
    try {
      return await job;
    } finally {
      if (this.refreshInflight.get(fid) === job) this.refreshInflight.delete(fid);
    }
  }

  /* ============================================================
     缓存配置 / 统计 / 清理
     ============================================================ */

  cacheStats(): QuarkCacheStats {
    const p = this.proxy.status();
    const cur = this.current;
    const st = cur ? this.proxy.sessionStats(cur.streamToken) : null;
    const disk = dirBytes(this.cacheRoot);
    return {
      sessionBytes: st ? st.cache.sessionBytes : 0,
      totalBytes: disk,
      maxBytes: this.maxCacheBytes,
      chunks: st ? st.cache.chunks : 0,
      pinnedChunks: st ? st.cache.pinnedChunks : 0,
      speedBps: 0,   // 速度由界面自己用两次采样算，主进程不额外维护计时器
      inflight: p.inflight,
      hitBytes: st ? st.hitBytes : 0,
      servedBytes: st ? st.servedBytes : 0,
    };
  }

  cacheConfig(_dir?: string): QuarkCacheConfig {
    return {
      dir: this.cacheRoot,
      maxBytes: this.maxCacheBytes,
      autoCleanCloud: this.autoCleanCloud,
      preferOriginal: this.preferOriginal,
    };
  }

  /**
   * 改缓存配置。
   *
   *  · `maxBytes` —— **立刻生效**（下一次写块就按新上限淘汰）；
   *  · `dir` —— 立刻生效：先把**旧目录**里的会话全部销毁并清空（本地硬零残留），
   *     再切到新目录。绝不把旧目录的残渣留在硬盘上；
   *  · `autoCleanCloud` —— 关掉后 `stopPlayback` 不再往队列里塞 fid，
   *     但**账本不删**：下次打开开关仍能清掉历史残留。
   */
  async setCacheConfig(patch: Partial<QuarkCacheConfig>): Promise<QuarkCacheConfig> {
    if (patch.maxBytes !== undefined) {
      this.maxCacheBytes = clampCache(patch.maxBytes);
      this.proxy.setMaxCacheBytes(this.maxCacheBytes);
    }
    if (patch.autoCleanCloud !== undefined) this.autoCleanCloud = !!patch.autoCleanCloud;
    if (patch.preferOriginal !== undefined) this.preferOriginal = !!patch.preferOriginal;

    const nextDir = typeof patch.dir === 'string' ? patch.dir.trim() : '';
    if (nextDir && nextDir !== this.cacheRoot) {
      /* 切换缓存目录前先验证目标目录存在且可写，防止坏路径或拔掉的移动盘把配置写死 */
      let writable = false;
      try {
        mkdirSync(nextDir, { recursive: true });
        const probe = join(nextDir, `.starbase-probe-${process.pid}-${Date.now()}`);
        writeFileSync(probe, 'ok', 'utf8');
        try { unlinkSync(probe); } catch { /* */ }
        writable = true;
      } catch (e) {
        this.log(`[quark] 目标缓存目录不可写（${nextDir}）：${e instanceof Error ? e.message : String(e)}，保留原目录`);
      }
      if (writable) {
        const old = this.cacheRoot;
        if (this.current) {
          try { await this.proxy.destroySession(this.current.streamToken); } catch { /* */ }
          this.current = null;
        }
        try { await sweepOrphanSessions(old, this.log); } catch { /* */ }
        this.cacheRoot = nextDir;
        this.proxy.setCacheRoot(nextDir);
        this.log('[quark] 缓存目录已切换：' + this.cacheRoot);
      }
    }

    saveCacheConfig(this.opts.userDataDir, {
      cacheDir: this.cacheRoot,
      maxCacheBytes: this.maxCacheBytes,
      autoCleanCloud: this.autoCleanCloud,
      preferOriginal: this.preferOriginal,
    }, this.log);
    return this.cacheConfig();
  }

  /** 一键清空本地缓存（销毁当前会话 + 清扫全部 sess-*） */
  async cleanLocal(): Promise<Result<{ freedBytes: number }>> {
    const before = dirBytes(this.cacheRoot);
    if (this.current) {
      try { await this.proxy.destroySession(this.current.streamToken); } catch { /* */ }
      this.current = null;
    }
    await sweepOrphanSessions(this.cacheRoot, this.log);
    const after = dirBytes(this.cacheRoot);
    return ok({ freedBytes: Math.max(0, before - after) });
  }

  /** 一键清空云端 `/星幕缓存/`（只删账本里的） */
  async cleanCloud(): Promise<Result<{ deleted: number; failed: number }>> {
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const r = await this.cleaner.flushNow('manual');
    return ok({ deleted: r.deleted, failed: r.failed });
  }

  /** v4.6.14 / v5.0.2：当前登录夸克账号的不可逆 12 位短哈希（回退读 auth.current().nickname 防止冷启动漏传） */
  ownerTag(): string {
    const statusNick = this.statusCache?.value?.loggedIn ? this.statusCache.value.nickname : '';
    const authNick = this.auth.current()?.nickname ?? '';
    const nick = String(statusNick || authNick || '').trim();
    if (!nick || nick === '夸克用户') return '';
    return computeQuarkOwnerTag(nick);
  }

  /** v5.0.2：命中 41017 自转存时，按文件名 + 体积在自己网盘精准定位原文件 */
  private async findOwnDriveFileForSelfShare(
    fileName: string,
    sizeBytes?: number,
  ): Promise<{ readonly fid: string; readonly name: string; readonly pdirFid: string } | null> {
    const raw = String(fileName || '').trim();
    if (!raw) return null;
    const stem = raw.replace(/\.[^.]+$/, '').trim();
    const keywords = [...new Set([raw, stem].filter(Boolean))];
    const normWant = normalizeEpisodeFileName(raw);
    const wantSize = Number(sizeBytes || 0);
    for (const kw of keywords) {
      const r = await this.api.search(kw).catch(() => null);
      if (!r?.ok || !r.data.length) continue;
      const files = r.data.filter((e) => !e.isDir && e.fid);
      if (!files.length) continue;
      const exactSize = wantSize > 0
        ? files.find((e) => e.name === raw && e.sizeBytes === wantSize)
        : undefined;
      const exactName = files.find((e) => e.name.toLowerCase() === raw.toLowerCase());
      const normSize = wantSize > 0 && normWant
        ? files.find((e) => e.sizeBytes === wantSize && normalizeEpisodeFileName(e.name) === normWant)
        : undefined;
      const best = exactSize ?? exactName ?? normSize;
      if (best) {
        return { fid: best.fid, name: best.name, pdirFid: best.pdirFid || '' };
      }
    }
    return null;
  }

  /** 确保已拿到当前账号 ownerTag（若缓存为空且已登录则拉一次账号状态） */
  async ensureOwnerTag(): Promise<string> {
    const cached = this.ownerTag();
    if (cached) return cached;
    if (!this.auth.current()) return '';
    try {
      const st = await this.status(false);
      if (st.loggedIn && st.nickname && st.nickname.trim() && st.nickname.trim() !== '夸克用户') {
        return computeQuarkOwnerTag(st.nickname.trim());
      }
    } catch { /* 静默回退为空 */ }
    return '';
  }

  /** 当前正在播放的网盘目录上下文（供一起看广播前生成多集临时分享复用） */
  currentOwnDriveContext(): {
    readonly pdirFid: string;
    readonly dirName: string;
    readonly siblingVideoFids: readonly string[];
  } | null {
    const c = this.ownDriveContext;
    if (!c) return null;
    return {
      pdirFid: c.pdirFid,
      dirName: c.dirName,
      siblingVideoFids: c.episodes.map((e) => e.fid),
    };
  }

  /** 查询某个网盘文件是否已有 12 小时内未过期的临时分享缓存 */
  cachedDriveShare(fid: string): { readonly shareId: string; readonly passcode: string; readonly shareUrl: string; readonly batchIndex: number } | null {
    const hit = this.driveShareCache.get(fid);
    if (!hit) return null;
    if (Date.now() - hit.createdAt > DRIVE_SHARE_CACHE_MS) {
      this.driveShareCache.delete(fid);
      return null;
    }
    return { shareId: hit.shareId, passcode: hit.passcode, shareUrl: hit.shareUrl, batchIndex: hit.batchIndex };
  }

  /**
   * v4.6.14：为「我的网盘」视频按需创建短期免提取码临时分享，供一起看跨账号同步拉起。
   * - 12 小时内复用缓存（同剧切集零重复创建）；
   * - 子目录纯视频按 50 集分批分享（绝不含照片/文档，根目录只分享单文件）；
   * - 若批量分享失败（非 AUTH/RATE_LIMIT），自动降级仅分享当前单集再试一次。
   */
  async ensureTempShareForOwnFile(input: {
    readonly fid: string;
    readonly pdirFid?: string;
    readonly title: string;
    readonly dirName?: string;
    readonly siblingVideoFids?: readonly string[];
  }): Promise<Result<{ readonly shareId: string; readonly passcode: string; readonly shareUrl: string; readonly batchIndex: number }>> {
    await this.ensureStarted();
    if (!this.api.hasSession()) return fail(appError('AUTH', '还没登录夸克，请先扫码登录'));
    const fid = String(input.fid || '').trim();
    if (!fid) return fail(appError('BAD_INPUT', '缺少文件 id'));
    const cached = this.cachedDriveShare(fid);
    if (cached) return ok(cached);

    const inflight = this.driveShareInflight.get(fid);
    if (inflight) return inflight;

    const job = (async (): Promise<Result<{ readonly shareId: string; readonly passcode: string; readonly shareUrl: string; readonly batchIndex: number }>> => {
      const pdir = String(input.pdirFid || '').trim();
      const dirName = String(input.dirName || '').trim();
      const allowBatch = Boolean(
        pdir && pdir !== '0'
        && !EXCLUDED_SHARE_DIR_NAMES.has(dirName)
        && input.siblingVideoFids && input.siblingVideoFids.length > 1,
      );
      let batchFids: string[] = [fid];
      if (allowBatch && input.siblingVideoFids) {
        const uniq = [...new Set(input.siblingVideoFids.map((x) => String(x || '').trim()).filter(Boolean))];
        const pos = uniq.indexOf(fid);
        if (pos >= 0 && uniq.length <= DRIVE_SHARE_MAX_BATCH) {
          batchFids = uniq;
        } else if (pos >= 0) {
          const chunkStart = Math.floor(pos / DRIVE_SHARE_MAX_BATCH) * DRIVE_SHARE_MAX_BATCH;
          batchFids = uniq.slice(chunkStart, chunkStart + DRIVE_SHARE_MAX_BATCH);
        }
      }
      const shareTitle = String(input.title || dirName || '星幕一起看').trim().slice(0, 50) || '星幕一起看';
      let res = await this.api.createShare({ fids: batchFids, title: shareTitle, urlType: 1, expiredType: 2 });
      if (!res.ok && batchFids.length > 1 && res.error.code !== 'AUTH' && res.error.code !== 'RATE_LIMIT') {
        this.log(`[quark] 批量创建网盘临时分享失败（${res.error.message}），降级为单集分享`);
        batchFids = [fid];
        res = await this.api.createShare({ fids: [fid], title: shareTitle, urlType: 1, expiredType: 2 });
      }
      if (!res.ok) return res;
      const nowAt = Date.now();
      for (let bi = 0; bi < batchFids.length; bi++) {
        const f = batchFids[bi]!;
        this.driveShareCache.set(f, {
          shareId: res.data.pwdId,
          passcode: res.data.passcode,
          shareUrl: res.data.shareUrl,
          batchIndex: bi,
          createdAt: nowAt,
        });
      }
      saveDriveShareCache(this.opts.userDataDir, this.driveShareCache, this.log);
      const myBatchIndex = Math.max(0, batchFids.indexOf(fid));
      if (this.ownDriveContext && this.ownDriveContext.episodes.some((e) => e.fid === fid)) {
        const tag = this.ownerTag();
        this.ownDriveContext = {
          ...this.ownDriveContext,
          syncShareMeta: { shareId: res.data.pwdId, passcode: res.data.passcode, ...(tag ? { ownerTag: tag } : {}) },
        };
      }
      this.log(`[quark] 我的网盘临时分享已就绪（共 ${batchFids.length} 集，批内下标 ${myBatchIndex}，12 小时内复用）`);
      return ok({ shareId: res.data.pwdId, passcode: res.data.passcode, shareUrl: res.data.shareUrl, batchIndex: myBatchIndex });
    })();

    this.driveShareInflight.set(fid, job);
    try {
      return await job;
    } finally {
      if (this.driveShareInflight.get(fid) === job) this.driveShareInflight.delete(fid);
    }
  }

  /** 构建「我的网盘」播放选集与同步上下文（含同目录字幕自动挂载与同账号复用信息） */
  private async buildOwnDriveResult(
    fid: string,
    fallbackName: string,
    sizeBytes: number,
    req: OwnFilePlayRequest,
    isStale?: () => boolean,
  ): Promise<{
    readonly index: number;
    readonly title: string;
    readonly episodes: ShareResolution['episodes'];
    readonly driveContext: OwnDrivePlayContext;
  }> {
    const pdirFid = String(req.pdirFid || '').trim();
    const rawDirName = String(req.dirName || '').trim();
    const cleanDirName = (rawDirName && !GENERIC_DRIVE_DIR_NAMES.has(rawDirName) && !isWeakTitle(rawDirName)) ? rawDirName : '';
    const crumbNames = (req.crumbs ?? [])
      .map((c) => String(c.name || '').trim())
      .filter((n) => n && !GENERIC_DRIVE_DIR_NAMES.has(n));
    let entries: readonly QuarkEntry[] = req.siblings && req.siblings.length > 0 ? req.siblings : [];
    if (entries.length === 0 && pdirFid) {
      const cached = this.dirCache.get(pdirFid);
      if (cached && cached.entries.length > 0) {
        entries = cached.entries;
      } else {
        const listed = await this.list(pdirFid).catch(() => null);
        if (listed?.ok && listed.data.entries.length > 0) entries = listed.data.entries;
      }
    }
    const cleanEntries = entries.length > 0 ? cleanDirectoryEntries(entries) : { videos: [], subtitles: [], filtered: [] };
    let episodes = this.localizeEpisodes(buildEpisodes(cleanEntries.videos, cleanEntries.subtitles));
    let idx = episodes.findIndex((e) => e.fid === fid);
    if (idx < 0) {
      const matched = entries.find((e) => e.fid === fid);
      const singleName = matched?.name || fallbackName;
      const singleThumb = this.localizeThumb(matched?.thumbnail);
      const single = {
        fid,
        name: singleName,
        sizeBytes: matched?.sizeBytes ?? sizeBytes,
        episode: 0,
        ...(singleThumb ? { thumbnail: singleThumb } : {}),
        ...(matched?.durationSec && matched.durationSec > 0 ? { durationSec: matched.durationSec } : {}),
      };
      episodes = episodes.length > 0 ? [single, ...episodes] : [single];
      idx = 0;
    }
    const curEp = episodes[idx]!;
    const title = pickRealTitle({
      shareTitle: cleanDirName,
      crumbs: crumbNames,
      fileName: curEp.name || fallbackName,
      fallback: cleanDirName || curEp.name || fallbackName || '夸克网盘',
    });
    const cachedShare = this.cachedDriveShare(fid);
    /* v4.6.16 / v5.0.4：按 fid 独立的 driveShareCache 优先，同时透传 batchIndex 防 >50 集广播越界 */
    const syncShareId = cachedShare?.shareId || req.syncShareMeta?.shareId || '';
    const syncPasscode = cachedShare ? cachedShare.passcode : (req.syncShareMeta?.passcode ?? '');
    const syncBatchIndex = cachedShare
      ? cachedShare.batchIndex
      : (typeof req.syncShareMeta?.batchIndex === 'number' ? req.syncShareMeta.batchIndex : undefined);
    /* v5.1.3：绝不在开播关键路径上 await ensureOwnerTag()（真机日志证实它会多打 2 次账号接口白白卡住 953ms）；改同步读缓存 + 后台预热 */
    const ownerTag = this.ownerTag() || req.syncShareMeta?.ownerTag || '';
    if (!ownerTag) void this.ensureOwnerTag().catch(() => { /* */ });
    /* v5.0.3：await 回来若请求已被更新的起播覆盖（stale），严禁污染 ownDriveContext 与 pendingSubtitle */
    if (!isStale?.()) {
      if (curEp.subtitleFid && curEp.subtitleName) {
        this.pendingSubtitle = { fid: curEp.subtitleFid, name: curEp.subtitleName };
      } else {
        this.pendingSubtitle = null;
      }
      this.ownDriveContext = {
        pdirFid: pdirFid || '0',
        dirName: title,
        entries,
        episodes,
        ...(syncShareId ? { syncShareMeta: { shareId: syncShareId, passcode: syncPasscode, ...(ownerTag ? { ownerTag } : {}) } } : {}),
      };
    }
    return {
      index: idx,
      title,
      episodes,
      driveContext: {
        fid,
        pdirFid: pdirFid || '0',
        fileName: curEp.name || fallbackName,
        ...(title ? { dirName: title } : {}),
        siblingVideoFids: episodes.map((e) => e.fid),
        ...(ownerTag ? { ownerTag } : {}),
        ...(syncShareId ? { syncShareId, syncPasscode } : {}),
        ...(typeof syncBatchIndex === 'number' && syncBatchIndex >= 0 ? { syncBatchIndex } : {}),
      },
    };
  }

  /**
   * v4.6.6：全屏 HUD 选集面板数据（当前剧集列表 + 选中下标 + 分享目录上下文）。
   * `episodes` 只在夸克会话内有效；直播/本地返回空数组，HUD 据此隐藏「选集」按钮。
   */
  hudEpisodes(): {
    episodes: readonly ShareResolution['episodes'][number][];
    epIndex: number;
    browseContext: ShareBrowseContext | null;
  } {
    const c = this.current;
    if (!c) return { episodes: [], epIndex: 0, browseContext: null };
    return {
      episodes: c.episodes,
      epIndex: c.index,
      browseContext: this.currentBrowseContext && this.lastResolution
        && this.currentBrowseContext.shareId === this.lastResolution.pwdId
        ? this.currentBrowseContext
        : null,
    };
  }

  /**
   * v4.6.6：全屏切换分享子目录时用的当前浏览页。
   * 取 `currentBrowseContext` 的目录 + 最近一次浏览结果里的视频/文件夹条目。
   */
  activeBrowsePage(): ShareBrowsePage | null {
    const ctx = this.currentBrowseContext;
    const page = this.lastBrowsePage;
    if (!ctx || !page || page.shareId !== ctx.shareId) return null;
    return page;
  }

  /** 当前播放状态（给界面/HUD 用） */
  playState(): { title: string; index: number; total: number } | null {
    const c = this.current;
    if (!c) return null;
    return { title: c.title, index: c.index, total: Math.max(1, c.episodes.length) };
  }

  /** 当前夸克播放元信息（界面显示缓存/速度用；HUD 走 snapshot 里的 quark） */
  playMeta(): QuarkPlayMeta | null {
    const c = this.current;
    if (!c) {
      this.speedSample = null;
      return null;
    }
    const st = this.proxy.sessionStats(c.streamToken);
    const status = this.proxy.status();
    const now = Date.now();
    /**
     * **速度必须按"真实下载字节"算**（v3.3.0）。
     *
     * 原来用 `servedBytes`（吐给 mpv 的字节）—— 预读把数据先落盘，
     * 用户看到的速度其实是"播放消耗速度"（跟随码率，恒定 3.5 MB/s），
     * 完全反映不出 4 路并发是否真的把带宽吃满了。
     * 现在用 `downloadBytes`（上游真实收到多少），这才是"速度 x MB/s"。
     */
    let speedBps = 0;
    if (st && this.speedSample && this.speedSample.token === c.streamToken) {
      const dt = now - this.speedSample.at;
      const db = st.downloadBytes - this.speedSample.served;
      if (dt > 250 && db >= 0) speedBps = Math.round((db * 1000) / dt);
    }
    if (st) this.speedSample = { token: c.streamToken, at: now, served: st.downloadBytes };
    return {
      /** 片名（v4.2.1）：HUD 顶部与字幕搜索预填都读它，不给流地址留机会 */
      title: c.title,
      index: c.index,
      total: Math.max(1, c.episodes.length),
      qualities: c.qualities,
      selectedQuality: c.selectedQuality,
      cacheBytes: st ? st.cache.sessionBytes : 0,
      cacheMaxBytes: this.maxCacheBytes,
      hitBytes: st ? st.hitBytes : 0,
      servedBytes: st ? st.servedBytes : 0,
      inflight: status.inflight,
      speedBps,
      upstreamLanes: status.maxConcurrency,
      throttled: status.throttled,
    };
  }

  /**
   * 切换画质（原画 / 官方转码档，v5.1.0 升级为按需异步拉取）。
   *
   *  · 当以官方 4K 转码流起播后，用户点击「原画（会员直链）」→ 按需调用 `file/download` 获取无损原画直链，
   *    无缝切换至 4 路并发本地滚动缓存；
   *  · 当以原画起播后，用户点击「4K / 超清 / 高清 / 流畅」→ 命中缓存或按需调用 `file/v2/play`；
   *  · 不重新转存（同一个云端 fid，只换源 URL），零额外云盘写操作。
   */
  async setQuality(
    id: string,
    opts: { readonly forceRefresh?: boolean } = {},
  ): Promise<Result<{ streamUrl: string; quality: string; streamHeaders?: Record<string, string> }>> {
    const c = this.current;
    if (!c) return fail(appError('BAD_INPUT', '当前没有正在播放的夸克视频'));
    const next = String(id || 'original');
    if (!c.qualities.some((q) => q.id === next)) {
      return fail(appError('BAD_INPUT', '没有这一档画质'));
    }
    if (next === c.selectedQuality && !opts.forceRefresh) {
      if (!c.streamToken && c.directUrl && isHlsUrl(c.directUrl)) {
        const { headers } = buildQuarkStreamHeaders(this.currentCookie(), QUARK_PC_CLIENT_UA);
        return ok({ streamUrl: c.directUrl, quality: next, streamHeaders: headers });
      }
      return ok({ streamUrl: this.streamUrlOf(c.streamToken, c.title), quality: next });
    }

    const TRANSCODE_URL_STALE_MS = 8 * 60 * 1000;
    let url = next === 'original'
      ? c.originalDirectUrl
      : (c.transcodeUrls.get(next) ?? this.transcodeUrlsByFidMap.get(c.cloudFid)?.get(next));
    let originalUrl = c.originalDirectUrl;
    let originalSizeBytes = c.originalSizeBytes ?? 0;
    let freshOriginalFetchedAt = c.originalFetchedAt ?? 0;
    let freshTranscodeMap: Map<string, string> | null = null;
    let freshFetchedAt = c.transcodeFetchedAt ?? 0;

    const originalStale = freshOriginalFetchedAt > 0 && Date.now() - freshOriginalFetchedAt > TRANSCODE_URL_STALE_MS;
    const transcodeStale = freshFetchedAt > 0 && Date.now() - freshFetchedAt > TRANSCODE_URL_STALE_MS;

    if (next === 'original' && (!url || opts.forceRefresh || originalStale)) {
      this.log(`[quark] 切原画：${!url ? '拉取' : '续签'}直链`);
      const dl = await this.api.getDownloadUrl(c.cloudFid);
      if (!this.current || this.current.cloudFid !== c.cloudFid) return fail(appError('BAD_INPUT', '已切换到其他视频，取消换画质'));
      if (!dl.ok) {
        if (/23018|file size limit|下载.*大小|size limit/i.test(dl.error.message)) {
          return fail(appError('NETWORK', '该文件超过夸克下载通道大小限制，暂无法切原画（请使用 4K 官方播放流）'));
        }
        if (!url || opts.forceRefresh || originalStale) return dl;
      } else {
        url = dl.data.url;
        originalUrl = dl.data.url;
        originalSizeBytes = dl.data.sizeBytes;
        freshOriginalFetchedAt = Date.now();
      }
    } else if (next !== 'original' && (!url || opts.forceRefresh || transcodeStale)) {
      this.log(`[quark] 刷新转码档 ${next}`);
      this.playUrlCache.delete(c.cloudFid);
      const pl = await this.api.getPlayUrl(c.cloudFid);
      if (!this.current || this.current.cloudFid !== c.cloudFid) return fail(appError('BAD_INPUT', '已切换到其他视频，取消换画质'));
      if (!pl.ok) {
        if (!url || opts.forceRefresh || transcodeStale) return pl;
      } else {
        const nowAt = Date.now();
        this.playUrlCache.set(c.cloudFid, { at: nowAt, data: pl.data });
        const map = this.transcodeUrlsByFid(c.cloudFid);
        for (const s of pl.data.transcode ?? []) { if (s.url) map.set(s.id, s.url); }
        freshTranscodeMap = new Map(map);
        freshFetchedAt = nowAt;
        url = map.get(next) ?? url;
      }
    }

    const latest = this.current;
    if (!latest || latest.cloudFid !== c.cloudFid) {
      return fail(appError('BAD_INPUT', '已切换到其他视频，取消换画质'));
    }
    if (!url) {
      return fail(appError('BAD_INPUT',
        '这一档画质没有可用地址（该影片夸克暂未提供此档，或转码档还在准备中）'));
    }

    // 换会话（旧会话立刻销毁：abort 上游 + 删本地块），令牌换新
    if (latest.streamToken) {
      void this.proxy.destroySession(latest.streamToken).catch(() => { /* */ });
    }

    const nextTranscodeUrls = freshTranscodeMap ?? latest.transcodeUrls;
    const nextFetchedAt = freshFetchedAt || latest.transcodeFetchedAt;

    /** 转码档多为 HLS .m3u8 或 fmp4；HLS 直接交给 mpv，fmp4/原画走本地滚动代理 */
    const isHls = next !== 'original' && /\.m3u8(\?|$)/i.test(url);
    if (isHls) {
      this.directUrls.set(latest.cloudFid, url);
      this.current = {
        ...latest,
        streamToken: '',
        directUrl: url,
        originalDirectUrl: originalUrl,
        selectedQuality: next,
        transcodeUrls: nextTranscodeUrls,
        ...(nextFetchedAt ? { transcodeFetchedAt: nextFetchedAt } : {}),
      };
      this.speedSample = null;
      const { headers } = buildQuarkStreamHeaders(this.currentCookie(), QUARK_PC_CLIENT_UA);
      this.log(`[quark] 画质切到 ${next}（HLS 直出）`);
      try {
        this.opts.onTranscodeReady?.({ qualities: this.current.qualities, selectedQuality: next });
      } catch { /* */ }
      return ok({ streamUrl: url, quality: next, streamHeaders: headers });
    }
    const epName = latest.episodes[latest.index]?.name || latest.title;
    const baseName = next === 'original' ? epName : `${epName.replace(/\.[^.]+$/, '')}.mp4`;
    const s = this.proxy.createSession({
      fid: latest.cloudFid,
      fileName: baseName,
      totalBytes: next === 'original' ? originalSizeBytes : 0,
      cacheDir: this.cacheRoot,
      maxCacheBytes: this.maxCacheBytes,
      ...(next !== 'original' ? { gentleOnDemand: true } : {}),
    });
    this.directUrls.set(latest.cloudFid, url);
    this.current = {
      ...latest,
      streamToken: s.token,
      directUrl: url,
      originalDirectUrl: originalUrl,
      selectedQuality: next,
      transcodeUrls: nextTranscodeUrls,
      ...(nextFetchedAt ? { transcodeFetchedAt: nextFetchedAt } : {}),
      ...(freshOriginalFetchedAt ? { originalFetchedAt: freshOriginalFetchedAt } : {}),
      ...(originalSizeBytes > 0 ? { originalSizeBytes } : {}),
      ...(freshOriginalFetchedAt ? { originalFetchedAt: freshOriginalFetchedAt } : {}),
    };
    this.speedSample = null;
    this.log(`[quark] 画质切到 ${next}`);
    try {
      this.opts.onTranscodeReady?.({ qualities: this.current.qualities, selectedQuality: next });
    } catch { /* */ }
    return ok({ streamUrl: s.url, quality: next });
  }

  /** 会话 token → 可播 URL（切档时同档直接复用） */
  private streamUrlOf(token: string, fileName: string): string {
    return `http://127.0.0.1:${this.proxy.basePort}/s/${token}/${encodeURIComponent(fileName)}`;
  }

  /** 按 fid 取（或建）转码直链表 */
  private transcodeUrlsByFid(fid: string): Map<string, string> {
    let m = this.transcodeUrlsByFidMap.get(fid);
    if (!m) {
      if (this.transcodeUrlsByFidMap.size >= 64) {
        const oldest = this.transcodeUrlsByFidMap.keys().next().value;
        if (oldest !== undefined) this.transcodeUrlsByFidMap.delete(oldest);
      }
      m = new Map<string, string>();
      this.transcodeUrlsByFidMap.set(fid, m);
    }
    return m;
  }

  /**
   * **异步补拉转码档并合并进当前会话**（v3.3.0）。
   *
   * 为什么必须单独一条路：`file/download`（原画直链，会员最高画质）的响应里
   * 通常 `video_list` 为空 —— 真正带 `4K / 2K / 超清 1080P / 高清 720P /
   * 流畅 480P` 的是 `file/v2/play`。旧实现只在 `file/download` **失败**时
   * 才调它，所以成功起播的片子画质菜单永远只有 1 项。
   *
   * 三条纪律：
   *  ① **不拖慢起播**：调用方 `void` 掉它，不 await；
   *  ② **不改原画直链**：只把转码档补进 `transcodeUrls`，用户当前看到的还是原画；
   *  ③ **只补当前 fid**：补回来时会核对 `current.cloudFid`，切集/换片后到货的
   *     旧结果直接丢弃（否则画质菜单会串到别的片子）。
   */
  private async supplementTranscode(fid: string): Promise<void> {
    const key = 'transcode:' + fid;
    if (this.transcodeInflight.has(key)) return;
    this.transcodeInflight.add(key);
    try {
      const r = await this.api.getPlayUrl(fid);
      if (!r.ok) {
        this.log('[quark] 转码档补拉失败（不影响原画播放）：' + r.error.message);
        return;
      }
      const streams = r.data.transcode ?? [];
      if (!streams.length) {
        this.log('[quark] v2/play 没有返回转码档（该片可能未转码）');
        return;
      }
      /* v5.0.2：先写入按 fid 索引的持久化转码表，防止补拉早于 this.current 赋值到达时被静默丢弃 */
      const fidMap = this.transcodeUrlsByFid(fid);
      for (const s of streams) {
        if (s.url) fidMap.set(s.id, s.url);
      }
      const cur = this.current;
      /** 到货时可能已经切集/换片 —— 只认当前 fid 的结果 */
      if (!cur || cur.cloudFid !== fid) {
        this.log('[quark] 转码档到货已暂存 fid 表，当前非该文件');
        return;
      }
      /** 把新档并进 transcodeUrls（原画 id 'original' 不动） */
      for (const s of streams) {
        if (!s.url) continue;
        this.transcodeUrlsByFid(fid).set(s.id, s.url);      }
      const merged = buildQualities(
        streams.map((s) => ({ id: s.id, label: s.label })),
      );
      this.current = { ...cur, qualities: merged, transcodeUrls: new Map(fidMap), transcodeFetchedAt: Date.now() };
      this.log(`[quark] 转码档已合并：共 ${merged.length} 档（${merged.map((q) => q.label).join(' / ')}）`);
      try {
        this.opts.onTranscodeReady?.({ qualities: merged, selectedQuality: this.current.selectedQuality });
      } catch { /* 界面没挂好 */ }
    } catch (e) {
      this.log('[quark] 转码档补拉异常：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      this.transcodeInflight.delete(key);
    }
  }

  /** 诊断：当前会话的目录名（验收里断言"目录已删"用）；HLS 直出没有本地会话 */
  currentSessionDirName(): string | null {
    const c = this.current;
    return c && c.streamToken ? sessionDirName(c.streamToken) : null;
  }

  /**
   * 诊断：当前会话的可播本地 URL（**只给验收/自检用**，不进界面）。
   *
   * 界面上用不到它（mpv 已经在放），但真机验收需要"像 mpv 那样"直接打代理
   * 来验证 403 续签、并发上限这些**只在上游路径上**才有的行为。
   * 它带的是本机回环地址 + 高熵 token，不出本机，不构成凭据泄漏。
   */
  currentStreamUrl(): string | null {
    const c = this.current;
    if (!c) return null;
    /** HLS 转码流不进本地代理，mpv 拿到的就是上游地址本身 */
    return c.streamToken ? this.streamUrlOf(c.streamToken, c.title) : c.directUrl;
  }

  cacheRootDir(): string { return this.cacheRoot; }
  currentMaxBytes(): number { return this.maxCacheBytes; }
  cacheDirFidName(): string { return QUARK_CACHE_DIR_NAME; }
}

/* ============================================================
   工具
   ============================================================ */

function clampCache(n: number): number {
  if (!Number.isFinite(n)) return LOCAL_CACHE_DEFAULT_MAX_BYTES;
  return Math.max(LOCAL_CACHE_MIN_BYTES, Math.min(LOCAL_CACHE_MAX_BYTES, Math.trunc(n)));
}

/**
 * **完整解析后该继续播哪一集**（v4.0.2，纯函数便于离线单测）。
 *
 * 旧实现用 `episodes.findIndex((e) => 有 token)`，返回的是**第一个**可转存集：
 * 用户点第 4 集、完整解析回来又被"改播第 1 集"覆盖（真机：点 4 播 1）。
 *
 * 规则：
 *   · 目标集（按 `fid` 精确匹配）**有 token** → 原地继续，`exact: true`
 *   · 目标集确实没 token → 才退到第一个可转存集（`exact: false`）
 *   · 一个可转存的都没有 → `index: -1`
 */
export function chooseEpisodeAfterFullResolve(
  episodes: readonly { readonly fid: string }[],
  targetFid: string,
  tokenOf: (fid: string) => string | undefined,
): { index: number; exact: boolean } {
  const idx = episodes.findIndex((e) => e.fid === targetFid);
  if (idx >= 0 && tokenOf(episodes[idx]!.fid)) return { index: idx, exact: true };
  const usable = episodes.findIndex((e) => tokenOf(e.fid));
  return { index: usable, exact: false };
}

/** 统一画质档位：**第一档永远是「原画（会员直链）」** */
export function buildQualities(
  transcode: readonly { readonly id: string; readonly label: string }[],
): readonly { readonly id: string; readonly label: string }[] {
  return [
    { id: 'original', label: '原画（会员直链）' },
    ...transcode.map((t) => ({ id: t.id, label: t.label })),
  ];
}

/** 设置文件路径（在 userData 下，纯偏好，不含凭据） */
export function cacheConfigPath(userDataDir: string): string {
  return join(userDataDir, 'quark-cache-config.json');
}

interface LoadedCacheConfig extends QuarkPersistedConfig {
  /** 绝对化的缓存目录（给内部用） */
  readonly dirAbs: string;
}

/**
 * 读设置。
 *
 * 三条防御：
 *  ① 文件不存在/坏 JSON → 全部走默认；
 *  ② `cacheDir` 必须是**存在的目录或可创建的绝对路径**，否则忽略（防止用户手改成 `C:\` 根把盘写满）；
 *  ③ `maxBytes` 一律再 clamp 一次（防止手改成 5TB）。
 */
export function loadCacheConfig(userDataDir: string, log?: (m: string) => void): LoadedCacheConfig {
  const p = cacheConfigPath(userDataDir);
  const fallbackDir = join(userDataDir, 'cache');
  if (!existsSync(p)) return { dirAbs: fallbackDir };
  try {
    const j = JSON.parse(readFileSync(p, 'utf8')) as QuarkPersistedConfig;
    let dir = typeof j.cacheDir === 'string' ? j.cacheDir.trim() : '';
    if (dir) {
      // 只接受绝对路径，且不能是盘根（盘根会被我们当缓存目录乱清）
      const abs = isAbsolute(dir) ? dir : '';
      if (!abs || /^[a-zA-Z]:[\\/]?$/.test(abs)) {
        log?.('[quark] 缓存目录设置非法，已忽略：' + dir);
        dir = '';
      }
    }
    const out: LoadedCacheConfig = {
      dirAbs: dir || fallbackDir,
      ...(dir ? { cacheDir: dir } : {}),
      ...(typeof j.maxCacheBytes === 'number' ? { maxCacheBytes: clampCache(j.maxCacheBytes) } : {}),
      ...(typeof j.autoCleanCloud === 'boolean' ? { autoCleanCloud: j.autoCleanCloud } : {}),
      ...(typeof j.preferOriginal === 'boolean' ? { preferOriginal: j.preferOriginal } : {}),
    };
    return out;
  } catch (e) {
    log?.('[quark] 读缓存设置失败，走默认：' + (e instanceof Error ? e.message : String(e)));
    return { dirAbs: fallbackDir };
  }
}

function saveCacheConfig(userDataDir: string, cfg: QuarkPersistedConfig, log?: (m: string) => void): void {
  try {
    const p = cacheConfigPath(userDataDir);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
  } catch (e) {
    log?.('[quark] 写缓存设置失败：' + (e instanceof Error ? e.message : String(e)));
  }
}

/** 递归统计目录字节数（不存在返回 0） */
export function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const stack: string[] = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let names: string[] = [];
    try { names = readdirSync(cur); } catch { continue; }
    for (const n of names) {
      const p = join(cur, n);
      try {
        const st = statSync(p);
        if (st.isDirectory()) stack.push(p);
        else total += st.size;
      } catch { /* */ }
    }
  }
  return total;
}

const DRIVE_SHARE_CACHE_MS = 12 * 60 * 60 * 1000;
const DRIVE_SHARE_MAX_BATCH = 50;
const EXCLUDED_SHARE_DIR_NAMES = new Set(['星幕缓存', '星幕临时影院', '星幕收藏夹', '我的网盘', '根目录', '当前目录']);
const GENERIC_DRIVE_DIR_NAMES = new Set(['我的网盘', '根目录', '当前目录', '星幕缓存', '星幕临时影院', '星幕收藏夹']);

interface DriveShareEntry {
  readonly shareId: string;
  readonly passcode: string;
  readonly shareUrl: string;
  readonly batchIndex: number;
  readonly createdAt: number;
}

/** v5.1.6：我的网盘 12h 临时分享缓存落盘路径（不含 Cookie/Token，重开软件 0ms 复用） */
export function driveShareCachePath(userDataDir: string): string {
  return join(userDataDir, 'drive-share-cache.json');
}

function loadDriveShareCache(
  userDataDir: string,
  target: Map<string, DriveShareEntry>,
  log?: (m: string) => void,
): void {
  const p = driveShareCachePath(userDataDir);
  if (!existsSync(p)) return;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Record<string, DriveShareEntry>;
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    let loaded = 0;
    for (const [fid, v] of Object.entries(raw)) {
      if (!fid || !v || typeof v.shareId !== 'string' || !v.shareId) continue;
      if (typeof v.createdAt !== 'number' || now - v.createdAt > DRIVE_SHARE_CACHE_MS) continue;
      target.set(fid, {
        shareId: v.shareId,
        passcode: String(v.passcode ?? ''),
        shareUrl: String(v.shareUrl ?? `https://pan.quark.cn/s/${v.shareId}`),
        batchIndex: Number.isFinite(v.batchIndex) && v.batchIndex >= 0 ? Math.trunc(v.batchIndex) : 0,
        createdAt: v.createdAt,
      });
      loaded++;
    }
    if (loaded > 0) log?.(`[quark] 已恢复 ${loaded} 条网盘临时分享缓存（12h 内零创建延迟）`);
  } catch { /* 损坏忽略 */ }
}

function saveDriveShareCache(
  userDataDir: string,
  source: Map<string, DriveShareEntry>,
  log?: (m: string) => void,
): void {
  try {
    const now = Date.now();
    const out: Record<string, DriveShareEntry> = {};
    const entries = [...source.entries()]
      .filter(([, v]) => now - v.createdAt <= DRIVE_SHARE_CACHE_MS)
      .slice(-400);
    for (const [fid, v] of entries) out[fid] = v;
    const p = driveShareCachePath(userDataDir);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(out), 'utf8');
  } catch (e) {
    log?.('[quark] 写网盘临时分享缓存失败：' + (e instanceof Error ? e.message : String(e)));
  }
}

function clearDriveShareCache(userDataDir: string): void {
  try {
    const p = driveShareCachePath(userDataDir);
    if (existsSync(p)) unlinkSync(p);
  } catch { /* */ }
}

/** 与安卓端字节级一致的夸克账号短标签（不可逆 SHA-256 前 12 位 hex，绝不含隐私明文） */
export function computeQuarkOwnerTag(nickname: string): string {
  const clean = String(nickname || '').trim();
  if (!clean) return '';
  return createHash('sha256').update(`starbase-qk:${clean}`, 'utf8').digest('hex').slice(0, 12);
}
