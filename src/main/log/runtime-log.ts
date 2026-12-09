/**
 * **运行时持久化日志**（`userData/logs/runtime.log`）。
 *
 * 为什么需要它：真机出问题时，开发者终端是看不到的（用户是双击 exe 启动的），
 * `console.log` 全部丢失。此前只能靠"画面黑着"这类现象猜，成本极高。
 *
 * 四条硬约束：
 *  ① **脱敏**：所有文本过 `redactLog()`，绝不落 Cookie / token 明文；
 *  ② **绝不阻塞主线程**（这条是踩出来的）：**不用 `appendFileSync`**。
 *     主进程日志在起播/清理链上非常密集，同步写盘会把事件循环一点点堵死 ——
 *     实测表现为「云端删除请求 45 秒超时」这种完全不相干的故障。
 *     现在改成**内存缓冲 + 定时批量 flush**（异步 `appendFile`），
 *     单条日志的开销从"一次磁盘 IO"降到"一次数组 push"。
 *  ③ **有上限**：超过 4MB 就滚动成 `.1`，避免无限增长吃满盘；
 *  ④ **退出不丢**：`flushSync()` 在 `before-quit` 里调一次（此时可以接受同步）。
 */
import { appendFile, appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 单文件上限 4MB —— 超过就滚动 */
const MAX_BYTES = 4 * 1024 * 1024;
/** 批量落盘间隔：100ms 攒一批写一次（高频日志下能把 IO 次数降两个数量级） */
const FLUSH_INTERVAL_MS = 100;
/** 缓冲上限：极端刷屏时丢弃新日志，绝不无限吃内存 */
const MAX_BUFFER_LINES = 2000;

let logPath: string | null = null;
let buffer: string[] = [];
let flushTimer: NodeJS.Timeout | null = null;
let wroteHeader = false;

/**
 * 初始化日志文件路径。**必须在 `app.whenReady()` 之后调用**（需要 userData）。
 * 返回实际路径，供界面/文档展示"日志在哪"。
 */
export function initRuntimeLog(userDataDir: string): string {
  logPath = join(userDataDir, 'logs', 'runtime.log');
  try { mkdirSync(dirname(logPath), { recursive: true }); } catch { /* */ }
  return logPath;
}

/** 当前日志路径（未初始化返回 null） */
export function runtimeLogPath(): string | null {
  return logPath;
}

/**
 * 脱敏：抹掉一切看起来像凭据的东西。
 *
 * 与 `auth.ts` 的 `redact` 同源规则，但这里独立实现一份 ——
 * 日志模块被 main/quark/cctv 多方引用，不能反向依赖 auth（会形成循环）。
 */
export function redactLog(s: string): string {
  return String(s)
    // 已知鉴权字段
    .replace(/\b(__pus|__puus|_UP_A|b-user-id|puus|SSC|stoken)=([^=;\s,)"']{4,})/gi, '$1=<redacted>')
    // Cookie 串形态
    .replace(/(;\s*)([^=;\s]{1,40})=([^=;\s,)"']{4,})/g, '$1$2=<redacted>')
    // 裸 token
    .replace(/\b([\w.-]{1,40})=([^\s;,)"'=]{8,})/g, '$1=<redacted>')
    // 直链里的签名参数
    .replace(/([?&](sign|token|auth_key|expires|ssig))=([^&\s]{4,})/gi, '$1=<redacted>');
}

/** 异步批量落盘（永不阻塞调用方） */
function scheduleFlush(): void {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushNow();
  }, FLUSH_INTERVAL_MS);
  flushTimer.unref?.();
}

function flushNow(): void {
  if (!logPath || !buffer.length) return;
  const batch = buffer.join('');
  buffer = [];
  try {
    /** 滚动检查放在 flush 时（非热路径） */
    if (existsSync(logPath)) {
      try {
        if (statSync(logPath).size > MAX_BYTES) renameSync(logPath, logPath + '.1');
      } catch { /* */ }
    }
    appendFile(logPath, batch, 'utf8', () => { /* 失败就丢，日志不能影响主流程 */ });
  } catch { /* */ }
}

/**
 * 写一行日志（**只入内存缓冲，立刻返回**）。
 *
 * 格式：`2026-12-09T12:34:56.789Z [tag] message`
 * 时间用 ISO（跨时区排查时不用猜本地时区）。
 */
export function rlog(tag: string, message: string): void {
  const line = `${new Date().toISOString()} [${tag}] ${redactLog(message)}\n`;
  // 始终也打一份到 stdout（开发期能看到，打包后无副作用）
  try { process.stdout.write(line); } catch { /* */ }
  if (!logPath) return;
  if (!wroteHeader) {
    wroteHeader = true;
    buffer.push(`--- 日志开始 ${new Date().toISOString()} ---\n`);
  }
  if (buffer.length >= MAX_BUFFER_LINES) return;   // 极端刷屏时丢弃，不无限吃内存
  buffer.push(line);
  scheduleFlush();
}

/** 便捷：带错误对象 */
export function rlogErr(tag: string, message: string, e: unknown): void {
  const detail = e instanceof Error ? `${e.message}` : String(e);
  rlog(tag, `${message}：${detail}`);
}

/**
 * **同步**把缓冲刷下去（只在退出时调）。
 *
 * 平时绝不调 —— 同步写盘会阻塞事件循环（这正是本轮修掉的性能陷阱）。
 */
export function flushRuntimeLogSync(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (!logPath || !buffer.length) return;
  const batch = buffer.join('');
  buffer = [];
  try { appendFileSync(logPath, batch, 'utf8'); } catch { /* */ }
}
