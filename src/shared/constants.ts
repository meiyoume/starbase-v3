/**
 * 全局常量：风控、缓存、HUD 时序。
 *
 * 全部集中在这里，**后续阶段（夸克网盘、片源池、央视内嵌）直接复用**，
 * 不许各模块自己写魔法数字 —— 旧项目就是因为每个文件各写一个 1500/2000，
 * 调风控时改了七处还没改全。
 */

/** 全屏下鼠标静止多久后彻底隐藏 HUD（ms） */
export const HUD_IDLE_HIDE_MS = 2500;

/** HUD 唤醒检测的轮询间隔（ms）；80ms 换算 12.5Hz，肉眼无感、CPU 可忽略 */
export const HUD_CURSOR_POLL_MS = 80;

/** 光标移动超过多少像素才算"用户动了鼠标"（滤掉抖动/亚像素噪声） */
export const HUD_CURSOR_JITTER_PX = 4;

/** 全屏 HUD 底部控制条高度（px，逻辑像素）—— 验收要断言这块区域无残条 */
export const HUD_BOTTOM_BAR_DIP = 48;

/* ============================================================
   双击 / 单击
   ============================================================ */

/**
 * 双击判定窗口（ms）。三处必须一致：
 *  · mpv `--input-doubleclick-time`；
 *  · 主进程单击延迟执行（等一等看是不是双击的第一下）；
 *  · 央视隔离脚本自己合成的双 `pointerdown` 判定。
 *
 * v3.2.0：350 → **240**。真机反馈「单击暂停慢半拍」——
 * 单击必须等满整个双击窗口才敢执行，所以这个值直接就是单击延迟。
 * 240ms 仍在人手动双击的常见区间（180~300ms）之上，实测不误触；
 * 同时 mpv 侧同步改成 240，两层口径一致。
 */
export const DOUBLE_CLICK_WINDOW_MS = 240;

/**
 * **窗口态居中暂停浮层延迟弹出**（v4.6.6，ms）。
 *
 * 窗口态单击暂停后如果立刻把透明 HUD 窗口浮到 mpv 之上，
 * 双击的第二下会落在另一个 HWND 上被丢掉 —— 于是「窗口态双击进全屏」永远不成立。
 * 取 260 > `DOUBLE_CLICK_WINDOW_MS`(240)：第二下仍交给 mpv 处理，双击后才能安全浮出。
 */
export const CENTER_OVERLAY_WINDOWED_DELAY_MS = 260;

/**
 * mpv 墙面单击延迟执行时长。
 *
 * v3.3.0：**210 → 0（取消延迟）**。
 *
 * 上一版靠 `setTimeout(210ms)` 给双击让路 —— 用户体感就是「点了慢半拍」。
 * 现在改成**立刻暂停**，双击时再**把它还原回去**（`actDoubleClick` 里
 * `pendingClickPaused` 记着"这一下是单击还是双击的第一下"）。
 * 副作用只是双击瞬间画面闪一下暂停（<240ms），换来单击真正 0 延迟。
 *
 * 保留常量（=0）是为了让"单击/双击"两层的口径仍然集中在一处定义，
 * 且单测可以断言它确实为 0。
 */
export const CLICK_DELAY_MS = 0;

/**
 * **跨输入层双击冷却**（ms）。
 *
 * 全屏是「切换」语义，若两层同时上报就自己抵消（真机实测过一次）。
 * 窗口取得比 `DOUBLE_CLICK_WINDOW_MS` 宽，保证同一个物理双击被两层
 * 各报一次时只执行一次；人手最快连点也在 400ms 以上，不会误吞。
 */
export const DOUBLE_CLICK_COOLDOWN_MS = 420;

/**
 * **双击后吞单击的时长**（ms）。
 *
 * mpv 一次物理双击实测会发三次事件：`MBTN_LEFT` → `MBTN_LEFT_DBL` → `MBTN_LEFT`。
 * 尾随的第三下如果被当成单击，320ms 后就会暂停播放 ——
 * 用户感知是"双击进全屏，然后视频自己停了"。这里只吞掉紧随其后的单击，
 * 不影响用户真实的再单击（人手间隔通常 > 500ms）。
 */
export const CLICK_SWALLOW_MS = 700;

/**
 * **HUD 透明命中层的底透明度**。
 *
 * Windows 上 Electron `transparent: true` 窗口里 alpha === 0 的区域会被 DWM
 * 判为「不可命中」并让鼠标穿透过去 —— 于是写在 HUD 里的 `dblclick` 监听
 * 在纯透明画面区**永远不会触发**（这正是"双击退不出全屏"的一半原因）。
 * 0.005 的 alpha 肉眼完全看不出，但足以让 DWM 认为这块像素是实心的。
 */
export const HUD_HIT_LAYER_ALPHA = 0.005;

/**
 * HUD 全屏命中层的 CSS 底（与 `HUD_HIT_LAYER_ALPHA` 同值）。
 *
 * 渲染层不能直接 import 主进程常量（两边构建目标不同），
 * 所以这里给出成品字符串，单测会断言两边数值一致。
 */
export const HUD_HIT_LAYER_BG = 'rgba(0, 0, 0, 0.005)';

/* ============================================================
   夸克网盘响应感
   ============================================================ */

/**
 * 目录列表的内存热缓存时长（ms）。
 *
 * 真机：点文件夹 → 等 1.5s（同域间隔）+ 网络 → 才出列表；返回上一级又是 1.5s。
 * 用户感受是"点什么都顿一下"。30 秒内同一目录直接复用上次结果，
 * 返回上级/来回切目录瞬间完成。点「刷新」按钮走 `force` 跳过缓存。
 */
export const QUARK_DIR_CACHE_MS = 30_000;

/**
 * `file/download` 命中 `23018`（download file size limit）后，
 * 本会话内超过这个大小的视频**直接走** `file/v2/play`。
 *
 * 真机实测：`file/download` 在 100MB 以上的文件上必然回 23018，
 * 而每次白等约 600~900ms 才降级（`02.mp4` 那次点击 → 会话就绪 861ms）。
 * 记住一次之后，后续大文件省掉这次必败的请求。
 */
export const QUARK_DOWNLOAD_LIMIT_HINT_BYTES = 100 * 1024 * 1024;

/* ============================================================
   网络风控
   ============================================================ */

/** 跨站点请求之间的强制间隔（ms） */
export const GAP_BETWEEN_SITES_MS = 500;

/** 同一域名两次请求之间的最小间隔（ms） */
export const GAP_SAME_HOST_MS = 1500;

/** 单域名最大并发（1~2 是实测安全值，再高就开始吃 429） */
export const MAX_CONCURRENCY_PER_HOST = 2;

/** 命中这些状态码立刻熔断该域名，绝不盲目重试 */
export const RATE_LIMIT_STATUSES: readonly number[] = [403, 418, 429];

/** 熔断冷却时长（ms）—— 从命中 403/418/429 起算 */
export const RATE_LIMIT_COOLDOWN_MS = 60_000;

/** 单次请求超时（ms） */
export const HTTP_TIMEOUT_MS = 15_000;

/* ============================================================
   夸克网盘（阶段 2 用，这里先固化）
   ============================================================ */

/**
 * 夸克 CDN 的**流媒体并发上限**。
 *
 * v3.3.0：2 → **4**。真机实测单路只有 `3.5 MB/s`，4K 原盘（60~90 Mbps
 * ≈ 8~11 MB/s）根本喂不满 → 频繁缓冲。改成 4 路并发分片预读后
 * 实测聚合速度能到 `14+ MB/s`。
 *
 * 为什么敢到 4：夸克按账号+IP 做频控，风险点是**请求频率**而不是并发读
 * 同一个文件。4 路 Range 读同一文件是 CDN 的正常用法（网页播放器也在用）。
 * 仍保留**平滑降并发**：一旦上游回 429/403，自动退到 2 路并退避，
 * 绝不死锁、绝不重试风暴（见 `StreamProxy` 的 `throttleLevel`）。
 */
export const QUARK_MAX_CONCURRENCY = 4;

/**
 * **降并发后的并发数**（v3.3.0）。
 *
 * 上游回 403/429 时立刻从 4 路退到这个值并保持 `STREAM_THROTTLE_COOLDOWN_MS`。
 * 取 2 而不是 1：单路实测喂不满 4K，退到 1 会直接卡住；
 * 2 是实测「不触发限流 + 还能播」的平衡点。
 */
export const QUARK_THROTTLED_CONCURRENCY = 2;

/** 降并发的冷却时长（ms）：这段时间内只用 2 路，过了再试探性恢复到 4 */
export const STREAM_THROTTLE_COOLDOWN_MS = 20_000;

/**
 * **顺序预读的分片数**（v3.3.0 的 4 路并发预读）。
 *
 * 播放位置前方预取 32 片 × 4 MiB = **128 MiB**（≈ 4K 原盘 12 秒）。
 * 调大是**真机实测刚需**：5 片（40 MiB）在 4K 原盘上 ~5 秒就被播放吃光，
 * 之后回到"按需一片一片取"的单路模式 —— 采样里 `inflight` 峰值只有 2、
 * 带宽掉到 5 MB/s。现在预读**持续**跑在播放前面，4 路并发能稳定吃满
 * （缓存本身仍有 LRU 上限，不会无限占盘）。
 */
export const STREAM_PREFETCH_CHUNKS = 32;

/**
 * **预读分片大小（字节）：4 MiB = 缓存块大小**（v3.3.0 真机修正）。
 *
 * 上一版用 8 MiB（与缓存块 4 MiB 不同）：一个预读任务要跨 **两个** 缓存块，
 * 而 `fetchWithConcurrency` 一次只取**一个** chunk(4 MiB)，所以每个预读任务
 * 实际串行两轮 acquire —— 4 路名义并发退化成 ~2 路有效并发，
 * 且实测夸克 CDN 对 8 MiB Range 会长时间不返包（真机 `cacheBytes`
 * 卡在 83.9 MB 不动、`inflight` 恒为 4、带宽掉到 3.3 MB/s、连丢 30 帧）。
 *
 * 对齐成 4 MiB 后：一个任务 = 一个 chunk = 一次 acquire = 一次 Range，
 * 4 路并发是真的 4 路，写盘也不再需要切块。
 */
export const STREAM_PREFETCH_CHUNK_BYTES = 4 * 1024 * 1024;

/** 夸克云盘**写操作**（建目录/转存/删除）之间的强制间隔（ms） */
export const QUARK_CLOUD_WRITE_GAP_MS = 2000;

/** 云端 `/星幕缓存/` 清理的防抖窗口（ms）：这段时间内切回同一集就复用，不重复转存 */
export const QUARK_CLOUD_CLEAN_DEBOUNCE_MS = 60_000;

/** 软件退出时给云端清理的最长等待（ms）—— 超时就不等了，留给下次启动 */
export const QUARK_EXIT_CLEAN_BUDGET_MS = 3000;

/** 分享解析的目录递归深度上限（防死循环 / 炸请求数），夸克分享极少超过 3 层 */
export const QUARK_SHARE_MAX_DEPTH = 6;

/** 分享解析里最多展开多少个条目（含文件夹内的），防止超大分享把接口打满 */
export const QUARK_SHARE_MAX_ENTRIES = 600;

/** 广告/宣传小文件判定阈值：小于这个体积且同目录有更大正片时过滤掉 */
export const QUARK_AD_JUNK_MAX_BYTES = 20 * 1024 * 1024;

/** 只认这些扩展名是"正片视频"（其它一律不当可播项） */
export const QUARK_VIDEO_EXTS: readonly string[] = [
  '.mp4', '.mkv', '.avi', '.mov', '.webm', '.ts', '.m2ts', '.flv', '.wmv', '.m4v', '.rmvb', '.mpg', '.mpeg',
];

/** 外挂字幕扩展名 */
export const QUARK_SUBTITLE_EXTS: readonly string[] = ['.srt', '.ass', '.ssa', '.vtt'];

/** 本软件在夸克网盘里创建专属目录（转存目标 + 清理白名单的作用域） */
export const QUARK_CACHE_DIR_NAME = '星幕缓存';

/* ============================================================
   本地滚动缓存（文件分块）
   ============================================================ */

/** 本地缓存分块大小：4 MiB（对齐 CDN Range 常见粒度，便于精确淘汰） */
export const CACHE_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * 首尾索引块的**永久锁定区**：各 8 MiB。
 *
 * MP4 的 `moov` 常在头部或尾部、MKV 的 cues 在尾部。
 * 一旦被滚动淘汰，seek 到文件末尾就会触发整段重下甚至"文件损坏"。
 * 这两块**永不参与淘汰**。
 */
export const CACHE_PINNED_HEAD_BYTES = 8 * 1024 * 1024;
export const CACHE_PINNED_TAIL_BYTES = 8 * 1024 * 1024;

/** 播放点前方的顺序预读窗口（给"前方块"加引用锁，别急着淘汰） */
export const CACHE_READAHEAD_BYTES = 24 * 1024 * 1024;

/** 本地缓存上限的可调范围（设置页用） */
export const LOCAL_CACHE_MIN_BYTES = 512 * 1024 * 1024;
export const LOCAL_CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** 本地缓存默认上限：1.5 GiB */
export const LOCAL_CACHE_DEFAULT_MAX_BYTES = 1.5 * 1024 * 1024 * 1024;

/**
 * 淘汰时磁盘占用允许的超出量：**恰好一块**。
 *
 * 语义是"写入这一块的过程中允许短暂踩线"（先腾空间再写，腾到
 * `maxBytes` 之下，写完刚好可能回到 `maxBytes + chunk` 以内）。
 * ⚠ 别设成 2 块甚至更多：那等于把上限偷偷放宽 30%~60%，
 * 实测 12MB 上限配 2 块容差 → 20MB 都不淘汰，配置形同虚设。
 */
export const CACHE_OVERSHOOT_TOLERANCE_BYTES = CACHE_CHUNK_BYTES;

/** 删除文件遇到 EBUSY/EPERM 时的退避重试次数与间隔（Windows 句柄释放有延迟） */
export const CACHE_DELETE_RETRIES = 6;
export const CACHE_DELETE_RETRY_GAP_MS = 120;

/* ============================================================
   流代理
   ============================================================ */

/** 流代理 URL 里会话 Token 的字节长度（hex 后 2 倍），防本机其它进程盗链 */
export const STREAM_TOKEN_BYTES = 24;

/** 直链签名过期（401/403）时的**静默续签次数上限**：只续 1 次，再失败就熔断 */
export const STREAM_REFRESH_LIMIT = 1;

/** 绑定地址：只允许回环，绝不 0.0.0.0 */
export const STREAM_BIND_HOST = '127.0.0.1';

/* ============================================================
   离线硬闸
   ============================================================ */

/** 这个环境变量为 '1' 时，只允许回环地址（测试/审计用） */
export const OFFLINE_ENV_KEY = 'STARBASE_OFFLINE';

export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'];

/* ============================================================
   央视直播（阶段 3）
   ============================================================ */

/**
 * 央视登录与直播内嵌**共用的持久化分区**。
 *
 * 必须是同一个分区：登录窗拿到的 Cookie 要能直接被直播页的 WebContentsView 用上，
 * 否则"登录了却还是 720P"这种问题会非常难查。
 * 同时它和 `persist:quark-auth`、主界面默认分区**完全隔离**。
 */
export const CCTV_PARTITION = 'persist:cctv-auth';

/** 央视登录页（官方） */
export const CCTV_LOGIN_URL = 'https://tv.cctv.com/';

/** 央视某个频道的直播页地址模板（`{slug}` 由 channels.ts 提供） */
export const CCTV_LIVE_URL_TEMPLATE = 'https://tv.cctv.com/live/{slug}/';

/**
 * **央视分区专用的 Chrome User-Agent**（必须不带 `Electron` / 应用名痕迹）。
 *
 * 为什么这条是硬要求（用户真机实测踩到的）：
 *   Electron 默认 UA 形如 `... Chrome/126.0.0.0 Electron/33.4.11 Safari/537.36`。
 *   央视官网的播放器引导脚本识别出"不是标准浏览器"后**不挂载播放器**，
 *   并把 `/live/cctv1/` 用 302 送到门户首页 `https://tv.cctv.com/` ——
 *   用户看到的会是《乌蒙深处》Banner + 网站导航栏，而不是直播画面。
 *
 * 取值策略：与当前 Electron 内核同版本的桌面 Chrome UA（版本号对齐，
 * 避免 UA 字符串与 UA-CH 客户端提示自相矛盾触发别的风控）。
 */
export const CCTV_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 央视直播页路径特征（用于判定"是否被 302 踢出了 /live/ 直播页"） */
export const CCTV_LIVE_PATH_RE = /\/live\/[a-z0-9]+\/?/i;

/** 央视登录成功后自动切到最高清时的等待上限（ms） */
export const CCTV_QUALITY_SWITCH_TIMEOUT_MS = 12_000;

/** 开播后盯防官网把 `video.muted` 改回 true 的时长（ms） */
export const CCTV_UNMUTE_GUARD_MS = 8000;

/** 盯防轮询间隔（ms） */
export const CCTV_UNMUTE_GUARD_POLL_MS = 250;

/** 隔离脚本的最大重试次数（页面导航/播放器重建时） */
export const CCTV_ISOLATE_MAX_ATTEMPTS = 12;

/** 隔离脚本每轮重试间隔（ms） */
export const CCTV_ISOLATE_RETRY_MS = 700;

/** 全屏下 HUD 鼠标静止多久彻底隐藏（沿用阶段 1 的语义，这里显式给直播用） */
export const HUD_LIVE_IDLE_HIDE_MS = 2500;

/* ============================================================
   自定义直播源
   ============================================================ */

/** 自定义源的本地文件扩展名白名单 */
export const LIVE_LOCAL_EXTS: readonly string[] = ['.m3u', '.m3u8', '.txt'];

/** 自定义源本地文件大小上限：64MB */
export const LIVE_LOCAL_MAX_BYTES = 64 * 1024 * 1024;

/** 自定义源的存储文件名（userData 下，纯偏好，不含凭据） */
export const LIVE_SOURCES_FILE = 'live-sources.json';
