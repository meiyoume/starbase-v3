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

/** 夸克接口低并发防风控 */
export const QUARK_MAX_CONCURRENCY = 2;

/** 夸克云盘写入（转存/移动）之间的间隔（ms） */
export const QUARK_CLOUD_WRITE_GAP_MS = 2000;

/** 夸克云盘清理动作的防抖窗口（ms） */
export const QUARK_CLOUD_CLEAN_DEBOUNCE_MS = 60_000;

/* ============================================================
   本地缓存
   ============================================================ */

/** 本地缓存默认上限：1.5 GiB */
export const LOCAL_CACHE_DEFAULT_MAX_BYTES = 1.5 * 1024 * 1024 * 1024;

/* ============================================================
   离线硬闸
   ============================================================ */

/** 这个环境变量为 '1' 时，只允许回环地址（测试/审计用） */
export const OFFLINE_ENV_KEY = 'STARBASE_OFFLINE';

export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'];
