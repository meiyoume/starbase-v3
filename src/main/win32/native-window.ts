/**
 * **原生 Win32 窗口控制（koffi 直调，零 PowerShell）**。
 *
 * 为什么不再用 PowerShell：
 * 旧项目为了 `SetWindowPos` / 读窗口方块，起了一个**常驻 powershell.exe** 客户端。
 * 代价是：每次定位 7~51ms（进程间 IPC + 字符串协议）、启动期进程风暴、
 * 打包后还要保证 .ps1 能读到（asar 里读不到，得内联成模板串）。
 * `koffi` 是预编译好的 FFI（不需要 node-gyp / VS 编译），直接在同一进程里调 Win32，
 * 单次定位 < 1ms，且**不产生任何子进程**（验收会断言 powershell.exe 新增数量 = 0）。
 *
 * ⚠ **严禁 HWND_TOPMOST(-1)**：置顶会让我们的窗口盖住用户所有其他程序。
 * 三层窗口栈靠**属主链（owner chain）**排序，不靠 topmost。
 * 源码里有静态守卫（单测会扫源码），出现 `HWND_TOPMOST` / `-1` 常量就红。
 */
import type { PhysicalRect } from '../../shared/types';
import { physicalRect } from '../../shared/types';

/* ============================================================
   Win32 常量
   ============================================================ */

export const SW_HIDE = 0;
export const SW_SHOWNOACTIVATE = 4;
export const SW_SHOW = 5;
export const SW_SHOWNA = 8;

export const GWL_EXSTYLE = -20;
export const GWLP_HWNDPARENT = -8;
export const GWL_STYLE = -16;

export const WS_EX_TOOLWINDOW = 0x00000080;
export const WS_EX_NOACTIVATE = 0x08000000;
export const WS_EX_TOPMOST = 0x00000008;
export const WS_EX_APPWINDOW = 0x00040000;

export const WS_VISIBLE = 0x10000000;
export const WS_CHILD = 0x40000000;
export const WS_POPUP = 0x80000000;
/** 可调边框/标题栏/最大化/最小化/系统菜单 —— 这些让窗口能被"撑大" */
export const WS_THICKFRAME = 0x00040000;
export const WS_CAPTION = 0x00c00000;
export const WS_MAXIMIZEBOX = 0x00010000;
export const WS_MINIMIZEBOX = 0x00020000;
export const WS_SYSMENU = 0x00080000;
/**
 * ⚠ **绝不用于 mpv**：`WS_EX_LAYERED` 会让 DWM 走软件合成路径，
 * 破坏 `--vo=gpu` 的硬件直出，表现为画面撕裂/黑屏/掉帧。
 */
export const WS_EX_LAYERED = 0x00080000;

export const SWP_NOZORDER = 0x0004;
export const SWP_NOACTIVATE = 0x0010;
export const SWP_SHOWWINDOW = 0x0040;
export const SWP_FRAMECHANGED = 0x0020;
export const SWP_NOMOVE = 0x0002;
export const SWP_NOSIZE = 0x0001;

/**
 * `GetWindow(h, GW_HWNDNEXT)` 用的方向常量（v3.5.0 链式遍历）。
 *
 * `GW_HWNDNEXT = 2` 取 Z 序里**下一个更低**的兄弟窗；
 * `GetTopWindow(NULL)` 拿到 Z 序最顶的顶层窗，两者配合就是"零回调 EnumWindows"。
 */
export const GW_HWNDNEXT = 2;

/** 放置窗口时的 z-order 锚点：只是"插在某窗口之后"，**不是置顶** */
export const HWND_TOP: bigint = 0n;
export const HWND_BOTTOM: bigint = 1n;

export const DWMWA_EXTENDED_FRAME_BOUNDS = 9;
/**
 * Win11 DWM 窗口属性。
 *
 * ⚠ **`DWMWCP_DONOTROUND` 是 1，不是 2**。
 * 官方枚举（dwmapi.h）：
 *   `DWMWCP_DEFAULT = 0` / `DWMWCP_DONOTROUND = 1` / `DWMWCP_ROUND = 2` / `DWMWCP_ROUNDSMALL = 3`
 * 旧代码把 2 当成"不要圆角"写进 `DwmSetWindowAttribute`，实际等于**主动要求圆角** ——
 * 这就是透明 HUD 在播视频时被系统描出一圈圆角灰边 + 投影的直接原因。
 */
export const DWMWA_WINDOW_CORNER_PREFERENCE = 33;
export const DWMWCP_DONOTROUND = 1;
/** 窗口边框颜色：0xFFFFFFFE = DWMWA_COLOR_NONE（不画边框） */
export const DWMWA_BORDER_COLOR = 34;
export const DWMWA_COLOR_NONE = 0xfffffffe;
/** 窗口标题/文字色（不透明彩色窗口用不到，但一起置成"无"更保险） */
export const DWMWA_CAPTION_COLOR = 35;

const GA_ROOT = 2;
const GA_ROOTOWNER = 3;

/* ============================================================
   形状（koffi 的 struct 定义）
   ============================================================ */

/**
 * Win32 RECT 的**真实布局是 `{left, top, right, bottom}`**（右下是坐标，不是宽高）。
 *
 * ⚠ 这里曾经把它声明成 `{left, top, width, height}` —— koffi 只是按 4 个 int32
 * 顺序填，于是 `r.width` 实际读到的是 `right`、`r.height` 读到的是 `bottom`。
 * 实测证据：主窗口在 (260,39)，"width" 报 2300（= right），
 * 真实宽度 2300-260=2040 = 1360 DIP × 1.5 —— 完全对得上。
 * 这个错误被"用同一把坏尺子来回比较"掩盖过（越比越偏却看不出）。
 */
interface WinRect { left: number; top: number; right: number; bottom: number }
/** 归一化后的矩形（宽高已算好） */
interface Rect32 { left: number; top: number; width: number; height: number }
interface Point32 { x: number; y: number }

/* ============================================================
   koffi 绑定（延迟加载：让单测能在没有 koffi 的环境里跑纯逻辑）
   ============================================================ */

type KoffiLib = {
  func: (name: string, ret: string, args: string[]) => (...a: unknown[]) => unknown;
  struct: (name: string, def: Record<string, string>) => unknown;
  types: Record<string, unknown>;
  pointer: (target: unknown) => string;
  /** 回调原型声明：`koffi.proto('bool Fn(void* hwnd, intptr lp)')` */
  proto: (decl: string) => unknown;
  /** 注册 JS 回调为原生函数指针（koffi.register 是**模块**静态方法） */
  register: (fn: (...a: unknown[]) => unknown, protoPtr: string | unknown) => unknown;
  unregister: (ptr: unknown) => void;
  load: (name: string) => unknown;
};

interface NativeBindings {
  /** koffi 模块本身（register/pointer/proto 是它的静态方法，不是库对象上的） */
  koffi: KoffiLib;
  user32: KoffiLib;
  dwmapi: KoffiLib;
  Rect: unknown;
  Point: unknown;
  /** EnumWindows 的回调原型（注册时要用） */
  enumProcProto: unknown;
  fns: {
    /**
     * EnumWindows 收的是**函数指针**，不能直接传 JS 函数
     * （实测会抛 `TypeError: Cannot pass function to type void *`）。
     * 正确姿势：`koffi.proto` 声明原型 → `koffi.register(fn, proto)` → 传给这个函数。
     */
    EnumWindows: (cbPtr: unknown, lparam: bigint) => boolean;
    /** 链式遍历用（v3.5.0 起 findWindowsByPid 走这条路，不再依赖回调） */
    GetTopWindow: (hwnd: bigint) => bigint;
    GetWindow: (hwnd: bigint, cmd: number) => bigint;
    /** 标量出参用**单元素数组**承载（koffi 规则：struct 用对象、标量用数组） */
    GetWindowThreadProcessId: (hwnd: bigint, out: number[]) => number;
    IsWindowVisible: (hwnd: bigint) => boolean;
    IsWindow: (hwnd: bigint) => boolean;
    GetWindowLongPtrW: (hwnd: bigint, idx: number) => bigint;
    SetWindowLongPtrW: (hwnd: bigint, idx: number, val: bigint) => bigint;
    SetWindowPos: (hwnd: bigint, after: bigint, x: number, y: number, cx: number, cy: number, flags: number) => boolean;
    ShowWindow: (hwnd: bigint, cmd: number) => boolean;
    GetWindowRect: (hwnd: bigint, out: WinRect) => boolean;
    GetClientRect: (hwnd: bigint, out: WinRect) => boolean;
    DwmGetWindowAttribute: (hwnd: bigint, attr: number, out: unknown, size: number) => number;
    DwmSetWindowAttribute: (hwnd: bigint, attr: number, valPtr: unknown, size: number) => number;
    GetCursorPos: (out: Point32) => boolean;
    GetForegroundWindow: () => bigint;
    GetAncestor: (hwnd: bigint, flags: number) => bigint;
    ClientToScreen: (hwnd: bigint, out: Point32) => boolean;
    /** 入参是 POINT 结构（按值传），所以调用时传 `{ x, y }` 对象 */
    WindowFromPoint: (pt: Point32) => bigint;
    SetProcessDpiAwarenessContext: (ctx: number) => boolean;
    PostMessageW: (hwnd: bigint, msg: number, w: number, l: number) => boolean;
    /** 强杀（v3.8.2）：kernel32 直调，微秒级，不用起 taskkill 进程 */
    OpenProcess: (access: number, inherit: boolean, pid: number) => bigint;
    TerminateProcess: (h: bigint, code: number) => boolean;
    CloseHandle: (h: bigint) => boolean;
    /** Job Object（Phase 3）：主进程异常退出时由内核自动回收 mpv.exe，零孤儿/零紫图标 */
    CreateJobObjectW: (attr: unknown, name: unknown) => bigint;
    SetInformationJobObject: (job: bigint, infoClass: number, info: Buffer, len: number) => boolean;
    AssignProcessToJobObject: (job: bigint, proc: bigint) => boolean;
  };
}

let cached: NativeBindings | null = null;
let initError: string | null = null;

/** koffi 已注册类型缓存（同进程内 struct/proto 名字只能注册一次） */
interface KoffiRegistry {
  Rect?: unknown;
  Point?: unknown;
  EnumProc?: unknown;
}
const REGISTRY_KEY = Symbol.for('starbase.v3.koffi.registry');
function koffiRegistry(): KoffiRegistry {
  const g = globalThis as unknown as Record<symbol, KoffiRegistry | undefined>;
  let r = g[REGISTRY_KEY];
  if (!r) { r = {}; g[REGISTRY_KEY] = r; }
  return r;
}

/**
 * 初始化 koffi 绑定 + 开启 Per-Monitor V2 DPI 感知。
 *
 * `SetProcessDpiAwarenessContext(-4)` 必须在**创建任何窗口之前**调用，
 * 否则 Windows 会按 96 DPI 缩放我们的窗口，物理像素换算全错。
 * 返回值：成功 true；失败会记下原因（`nativeStatus()` 可读）。
 */
export function initNative(): boolean {
  if (cached) return true;
  /* eslint-disable @typescript-eslint/no-var-requires */
  let koffi: KoffiLib;
  try {
    // koffi 是原生模块：打包时已 asarUnpack，asar 内 require 会自动解析到 unpacked
    koffi = require('koffi') as KoffiLib;
  } catch (e) {
    initError = `加载 koffi 失败：${e instanceof Error ? e.message : String(e)}`;
    return false;
  }

  try {
    /**
     * **struct / proto 名字在同进程内只能注册一次**。
     * 实测：`initNative()` 被调两次（模块被 require 两次、或先失败重试）
     * 会抛 `Duplicate type name 'SBX_RECT'`，而且**整条原生链路就废了**
     * （表现为 `[main] 原生模块不可用`，HUD 拿不到 HWND）。
     * koffi 没有"查重/复用"的 API，所以自己缓存一份已注册的表。
     */
    const registry = koffiRegistry();
    /**
     * ⚠ **`SBX_RECT` 按 Win32 的 RECT 布局声明 `{left, top, right, bottom}`**。
     * 早期版本写成 `{left, top, width, height}` —— koffi 不管字段名，只按顺序塞 4 个 int32，
     * 结果 `width` 字段里装的是 `right`、`height` 里装的是 `bottom`，
     * 所有几何虚胖一圈（主窗口 260..2300 被读成 width=2300 而不是 2040）。
     * 更糟的是"自己和自己比"永远自洽，看不出错。
     */
    const Rect = registry.Rect ?? (registry.Rect = koffi.struct('SBX_RECT', {
      left: 'int32', top: 'int32', right: 'int32', bottom: 'int32',
    }));
    const Point = registry.Point ?? (registry.Point = koffi.struct('SBX_POINT', {
      x: 'int32', y: 'int32',
    }));
    /**
     * ⚠ **不能写 `String(koffi.types['intptr'])`** —— 它返回的是一个**类型对象**
     * （{name:'intptr_t', primitive:'Int64', size:8,...}），String() 会得到
     * "[object Object]"，koffi.func() 解析参数数组时抛 `Invalid array length`，
     * 而 initNative() 的 catch 把整条原生链路标成不可用 —— 看起来像"koffi 坏了"。
     * 直接用字符串 'intptr'（koffi 认这个内建名）。
     */
    const intPtr: string = 'intptr';

    const user32 = koffi.load('user32.dll') as KoffiLib;
    const dwmapi = koffi.load('dwmapi.dll') as KoffiLib;
    /**
     * **kernel32 直调强杀**（v3.8.2）。
     *
     * 退出路径要"返回时进程已死"，`execFileSync('taskkill')` 每次要起一个
     * 新进程（实测 200~400ms），而且它自己也要排队等调度。
     * `OpenProcess + TerminateProcess` 是**同进程内的两次系统调用**，
     * 微秒级完成 —— 这才是"关窗 500ms 内 mpv 归零"能达标的关键。
     */
    const kernel32 = koffi.load('kernel32.dll') as KoffiLib;

    /**
     * ⚠ **koffi 输出参数必须用 `'_Out_ X*'` 声明**。
     *
     * 实测对照（tools/_smoke-outparam.cjs）：
     *   · `koffi.pointer(Point)`  → {"x":0,"y":0}  ← 未初始化，静默错
     *   · `'P2*'` 裸指针          → {"x":0,"y":0}  ← 同上
     *   · `'_Out_ P2*'`           → {"x":939,"y":505} ✓ 正确回填
     * 这条错了 `GetCursorPos()` 永远返回左上角 → HUD 的"鼠标移动唤醒"彻底不工作，
     * 而且**没有任何报错**。所有带 struct 输出的 Win32 调用都必须用 `_Out_`。
     */
    /**
     * EnumWindows 需要 `koffi.proto` + `koffi.register`（见下方 findWindowsByPid）。
     * 直接传 JS 函数会 `TypeError: Cannot pass function to type void *`。
     */
    const EnumProc = registry.EnumProc ?? (registry.EnumProc = koffi.proto('bool SBX_EnumProc(void* hwnd, intptr lparam)'));

    const fns: NativeBindings['fns'] = {
      EnumWindows: user32.func('EnumWindows', 'bool', [koffi.pointer(EnumProc), 'intptr']) as unknown as NativeBindings['fns']['EnumWindows'],
      GetTopWindow: user32.func('GetTopWindow', 'void*', ['void*']) as unknown as NativeBindings['fns']['GetTopWindow'],
      GetWindow: user32.func('GetWindow', 'void*', ['void*', 'uint32']) as unknown as NativeBindings['fns']['GetWindow'],
      GetWindowThreadProcessId: user32.func('GetWindowThreadProcessId', 'uint32', ['void*', '_Out_ uint32*']) as unknown as NativeBindings['fns']['GetWindowThreadProcessId'],
      IsWindowVisible: user32.func('IsWindowVisible', 'bool', ['void*']) as unknown as NativeBindings['fns']['IsWindowVisible'],
      IsWindow: user32.func('IsWindow', 'bool', ['void*']) as unknown as NativeBindings['fns']['IsWindow'],
      GetWindowLongPtrW: user32.func('GetWindowLongPtrW', intPtr, ['void*', 'int']) as unknown as NativeBindings['fns']['GetWindowLongPtrW'],
      SetWindowLongPtrW: user32.func('SetWindowLongPtrW', intPtr, ['void*', 'int', 'intptr']) as unknown as NativeBindings['fns']['SetWindowLongPtrW'],
      SetWindowPos: user32.func('SetWindowPos', 'bool', ['void*', 'void*', 'int', 'int', 'int', 'int', 'uint32']) as unknown as NativeBindings['fns']['SetWindowPos'],
      ShowWindow: user32.func('ShowWindow', 'bool', ['void*', 'int']) as unknown as NativeBindings['fns']['ShowWindow'],
      GetWindowRect: user32.func('GetWindowRect', 'bool', ['void*', '_Out_ SBX_RECT*']) as unknown as NativeBindings['fns']['GetWindowRect'],
      GetClientRect: user32.func('GetClientRect', 'bool', ['void*', '_Out_ SBX_RECT*']) as unknown as NativeBindings['fns']['GetClientRect'],
      DwmGetWindowAttribute: dwmapi.func('DwmGetWindowAttribute', 'int32', ['void*', 'uint32', '_Out_ SBX_RECT*', 'uint32']) as unknown as NativeBindings['fns']['DwmGetWindowAttribute'],
      DwmSetWindowAttribute: dwmapi.func('DwmSetWindowAttribute', 'int32', ['void*', 'uint32', 'void*', 'uint32']) as unknown as NativeBindings['fns']['DwmSetWindowAttribute'],
      GetCursorPos: user32.func('GetCursorPos', 'bool', ['_Out_ SBX_POINT*']) as unknown as NativeBindings['fns']['GetCursorPos'],
      GetForegroundWindow: user32.func('GetForegroundWindow', 'void*', []) as unknown as NativeBindings['fns']['GetForegroundWindow'],
      GetAncestor: user32.func('GetAncestor', 'void*', ['void*', 'uint32']) as unknown as NativeBindings['fns']['GetAncestor'],
      ClientToScreen: user32.func('ClientToScreen', 'bool', ['void*', '_Out_ SBX_POINT*']) as unknown as NativeBindings['fns']['ClientToScreen'],
      // WindowFromPoint(POINT) —— POINT 是 8 字节结构按值传；用 SBX_POINT 声明
      WindowFromPoint: user32.func('WindowFromPoint', 'void*', ['SBX_POINT']) as unknown as NativeBindings['fns']['WindowFromPoint'],
      SetProcessDpiAwarenessContext: user32.func('SetProcessDpiAwarenessContext', 'bool', ['intptr']) as unknown as NativeBindings['fns']['SetProcessDpiAwarenessContext'],
      PostMessageW: user32.func('PostMessageW', 'bool', ['void*', 'uint32', 'intptr', 'intptr']) as unknown as NativeBindings['fns']['PostMessageW'],
      /** 强杀用（v3.8.2）：OpenProcess → TerminateProcess → CloseHandle */
      OpenProcess: kernel32.func('OpenProcess', 'void*', ['uint32', 'bool', 'uint32']) as unknown as NativeBindings['fns']['OpenProcess'],
      TerminateProcess: kernel32.func('TerminateProcess', 'bool', ['void*', 'uint32']) as unknown as NativeBindings['fns']['TerminateProcess'],
      CloseHandle: kernel32.func('CloseHandle', 'bool', ['void*']) as unknown as NativeBindings['fns']['CloseHandle'],
      /** Job Object（Phase 3）：KILL_ON_JOB_CLOSE 兜底 */
      CreateJobObjectW: kernel32.func('CreateJobObjectW', 'void*', ['void*', 'void*']) as unknown as NativeBindings['fns']['CreateJobObjectW'],
      SetInformationJobObject: kernel32.func('SetInformationJobObject', 'bool', ['void*', 'uint32', 'void*', 'uint32']) as unknown as NativeBindings['fns']['SetInformationJobObject'],
      AssignProcessToJobObject: kernel32.func('AssignProcessToJobObject', 'bool', ['void*', 'void*']) as unknown as NativeBindings['fns']['AssignProcessToJobObject'],
    };

    // Per-Monitor V2 = -4。必须在建窗口前调用。
    try { fns.SetProcessDpiAwarenessContext(-4); } catch { /* 已设置过会失败，忽略 */ }

    /**
     * ⚠ `koffi.register` / `koffi.pointer` / `koffi.proto` 是**koffi 模块的静态方法**，
     * `koffi.load()` 返回的库对象上**没有**它们。
     * 之前写成 `n.user32.register(...)` → 抛 TypeError → 被 catch 静默吞掉
     * → `findWindowsByPid` 永远返回空 → mpv 窗口永远找不到（而日志里什么都没有）。
     * 正确做法：把 koffi 模块本身也存进 cached。
     */
    cached = { koffi, user32, dwmapi, Rect, Point, enumProcProto: EnumProc, fns };
    initError = null;
    return true;
  } catch (e) {
    initError = `绑定 Win32 失败：${e instanceof Error ? e.message : String(e)}`;
    return false;
  }
}

export function nativeStatus(): { ok: boolean; reason?: string } {
  if (cached) return { ok: true };
  return initError ? { ok: false, reason: initError } : { ok: false, reason: '未初始化' };
}

function need(): NativeBindings {
  if (!cached) {
    if (!initNative()) throw new Error(initError ?? '原生模块不可用');
  }
  return cached as NativeBindings;
}

/* ============================================================
   HWND 包装
   ============================================================ */

const HWND_TYPE = 'void*';

function asHwnd(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (v === null || v === undefined) return 0n;
  return BigInt(v as never);
}

/* ============================================================
   查询
   ============================================================ */

/**
 * 枚举 pid 的顶层窗口。
 *
 * `visibleOnly`（默认 true）：只要可见的 —— 找 mpv 视频窗口用这个口径，
 * 因为隐藏的窗口不该被当成画面。
 *
 * 但 **HUD 刚创建时是 `show:false`（隐藏）**，必须用 `visibleOnly=false`
 * 才能枚举到它并提前配好样式/属主；否则会一直找不到 HUD 的 HWND
 * （实测：默认口径下只拿到 1 个窗口，HUD 那个被 IsWindowVisible 滤掉了）。
 */
export function findWindowsByPid(pid: number, opts: { visibleOnly?: boolean } = {}): bigint[] {
  const visibleOnly = opts.visibleOnly !== false;
  const n = need();
  const out: bigint[] = [];

  /**
   * **零回调的链式遍历**（v3.5.0）。
   *
   * 这版 koffi 的 `EnumWindows` + `koffi.register` 回调**随时可能静默失效**：
   * 回调本身不抛错，只是永远不被调用，于是枚举结果为空、mpv 窗口永远找不到，
   * 而且在日志里留不下任何痕迹 —— `tools/verify-no-flash.cjs` 里已经实锤过。
   *
   * 换成 `GetTopWindow(0)` 拿到 Z 序最顶的顶层窗，再一路 `GetWindow(h, GW_HWNDNEXT)`
   * 往下走：纯标量入参/返回值，没有函数指针，没有回调生命周期，
   * 也就没有"注册成功但从不回调"这种状态。
   */
  let h: bigint = 0n;
  try { h = asHwnd(n.fns.GetTopWindow(0n)); } catch { return out; }
  /** 防御：窗口数异常时别把主线程卡死（正常桌面 < 2000 个顶层窗） */
  for (let guard = 0; h !== 0n && guard < 20000; guard++) {
    try {
      if (!visibleOnly || n.fns.IsWindowVisible(h)) {
        // **标量出参必须传数组**（实测：传 {value:0} 抛
        // `Unexpected Object value, expected uint32_t *`，
        // 导致 findWindowsByPid 永远返回空 → mpv 窗口永远找不到）
        const holder: number[] = [0];
        n.fns.GetWindowThreadProcessId(h, holder);
        if (holder[0] === pid) out.push(h);
      }
      h = asHwnd(n.fns.GetWindow(h, GW_HWNDNEXT));
    } catch {
      break;
    }
  }
  return out;
}

/** void* 句柄 → bigint（koffi 可能给 null / number / bigint / 外部指针对象） */
function toBigInt(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.trunc(v));
  if (v === null || v === undefined) return 0n;
  if (typeof v === 'string') { try { return BigInt(v); } catch { return 0n; } }
  const anyV = v as { address?: unknown };
  if (anyV.address !== undefined) return toBigInt(anyV.address);
  return 0n;
}

/** 在 pid 的窗口里挑最像视频窗口的那个（面积最大 + 可见） */
export function findWindowByPid(pid: number): bigint | null {
  const list = findWindowsByPid(pid);
  if (!list.length) return null;
  let best: bigint | null = null;
  let bestArea = -1;
  for (const h of list) {
    const r = getWindowRectRaw(h);
    const area = r ? Math.abs(r.width * r.height) : 0;
    if (area > bestArea) { bestArea = area; best = h; }
  }
  return best;
}

export function isWindow(hwnd: bigint): boolean {
  try { return !!need().fns.IsWindow(hwnd); } catch { return false; }
}

export function isWindowVisible(hwnd: bigint): boolean {
  try { return !!need().fns.IsWindowVisible(hwnd); } catch { return false; }
}

export function getExStyle(hwnd: bigint): number {
  try { return Number(need().fns.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)); } catch { return 0; }
}

/**
 * 普通样式位（`GWL_STYLE`，v3.5.0）。
 *
 * 认领守卫用它复核 `WS_THICKFRAME / WS_CAPTION / WS_MAXIMIZEBOX` 是否真的清干净了 ——
 * 只看"我调过 stripResizableFrame"不够，mpv 可能在同一帧里把样式又改回去。
 */
export function getStyle(hwnd: bigint): number {
  try { return Number(need().fns.GetWindowLongPtrW(hwnd, GWL_STYLE)); } catch { return 0; }
}

export function getOwner(hwnd: bigint): bigint {
  try { return asHwnd(need().fns.GetWindowLongPtrW(hwnd, GWLP_HWNDPARENT)); } catch { return 0n; }
}

export function getRootOwner(hwnd: bigint): bigint {
  try { return asHwnd(need().fns.GetAncestor(hwnd, GA_ROOTOWNER)); } catch { return 0n; }
}

export function getRoot(hwnd: bigint): bigint {
  try { return asHwnd(need().fns.GetAncestor(hwnd, GA_ROOT)); } catch { return 0n; }
}

export function getForegroundWindow(): bigint {
  try { return asHwnd(need().fns.GetForegroundWindow()); } catch { return 0n; }
}

export function getCursorPos(): { x: number; y: number } {
  try {
    const p: Point32 = { x: 0, y: 0 };
    need().fns.GetCursorPos(p);
    return { x: Number(p.x) || 0, y: Number(p.y) || 0 };
  } catch { return { x: 0, y: 0 }; }
}

/**
 * 读窗口矩形（`GetWindowRect` → 归一化成 left/top/width/height）。
 *
 * ⚠ **必须按 `{left,top,right,bottom}` 收**，Win32 的 RECT 没有 width/height 字段。
 * 曾经按 `{left,top,width,height}` 声明，结果 width 里装的是 right、height 里装的是 bottom，
 * 于是所有几何都虚胖一圈，而"自己和自己比"却看不出问题。
 */
function getWindowRectRaw(hwnd: bigint): Rect32 | null {
  try {
    const r: WinRect = { left: 0, top: 0, right: 0, bottom: 0 };
    if (!need().fns.GetWindowRect(hwnd, r)) return null;
    return { left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top };
  } catch { return null; }
}

/** 读客户区矩形（`GetClientRect` 的 left/top 恒为 0，只有宽高有意义） */
function getClientRectRaw(hwnd: bigint): Rect32 | null {
  try {
    const r: WinRect = { left: 0, top: 0, right: 0, bottom: 0 };
    if (!need().fns.GetClientRect(hwnd, r)) return null;
    return { left: r.left, top: r.top, width: r.right - r.left, height: r.bottom - r.top };
  } catch { return null; }
}

/**
 * 读窗口的**可见边界**。
 *
 * 口径说明（实测很重要）：返回值是 **`GetWindowRect`（窗口矩形，屏幕物理坐标）**，
 * 也就是"这个窗口在屏幕上占的那块"。
 *
 * ⚠ **不要拿它去和 `SetWindowPos` 的入参直接比大小** —— 在 Electron 的
 * `frame:false` 窗口上实测：`SetWindowPos(40,40,520,320)` 之后
 * `GetWindowRect = 560x360`、`GetClientRect = 520x320`。
 * 也就是说 Chromium 会把 `SetWindowPos` 的尺寸当**客户区**处理，
 * 外面再加一圈不可见的 resize border，于是窗口矩形比你请求的大。
 * （`tools/_diag-thickframe.cjs` 有完整对照；去掉 WS_THICKFRAME 也改不了。）
 *
 * 所以：
 *  · **mpv / 第三方窗口**：`SetWindowPos` 设的就是窗口矩形，这里读到的和入参一致。
 *  · **Electron 自己的窗口**：想对齐"窗口矩形"就要用 `placeWindow(..., { asClientArea: false })`
 *    走两轮差值补偿；想对齐"可绘制内容区"就用 `{ asClientArea: true }`（一轮就够）。
 */
export function getVisibleBounds(hwnd: bigint): PhysicalRect | null {
  /**
   * **以 `GetWindowRect` 为准**。实测（1240x760 无边框窗 @1.5x）：
   *   GetWindowRect → 2040 x 1290（= 1360x860 DIP × 1.5，真正的窗口占位）
   * DWM extended frame bounds 在无边框窗上会多算一圈阴影，不能用。
   * 只有 GetWindowRect 和 SetWindowPos 是同一把尺子。
   */
  const raw = getWindowRectRaw(hwnd);
  if (raw) return physicalRect(raw.left, raw.top, raw.width, raw.height);
  try {
    const n = need();
    const r: WinRect = { left: 0, top: 0, right: 0, bottom: 0 };
    const hr = n.fns.DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, r as unknown, 16);
    if (hr === 0 && (r.right || r.bottom)) {
      return physicalRect(r.left, r.top, r.right - r.left, r.bottom - r.top);
    }
  } catch { /* 忽略 */ }
  return null;
}

/**
 * 读窗口的**客户区**矩形（屏幕上可绘制区域）。
 *
 * 位置 = 客户区原点转屏幕坐标（`ClientToScreen(0,0)`），不是窗口左上角：
 * 有边框的窗口两者差一圈标题栏/边框。无边框 Electron 窗口两者重合。
 */
export function getClientBounds(hwnd: bigint): PhysicalRect | null {
  const n = need();
  const cli = getClientRectRaw(hwnd);
  if (!cli) {
    const win = getWindowRectRaw(hwnd);
    return win ? physicalRect(win.left, win.top, win.width, win.height) : null;
  }
  // 客户区原点 → 屏幕坐标
  let ox = 0, oy = 0;
  try {
    const pt: Point32 = { x: 0, y: 0 };
    if (n.fns.ClientToScreen(hwnd, pt)) { ox = pt.x; oy = pt.y; }
    else {
      const win = getWindowRectRaw(hwnd);
      if (win) { ox = win.left; oy = win.top; }
    }
  } catch {
    const win = getWindowRectRaw(hwnd);
    if (win) { ox = win.left; oy = win.top; }
  }
  return physicalRect(ox, oy, cli.width, cli.height);
}

/* ============================================================
   修改
   ============================================================ */

/**
 * 把窗口变成"视频层"：不进任务栏/Alt+Tab、不抢焦点、Win11 不要圆角。
 * `WS_EX_TOOLWINDOW` 从任务栏移除，`WS_EX_NOACTIVATE` 保证点击不夺焦点。
 */
export function configureVideoWindow(hwnd: bigint): boolean {
  const n = need();
  try {
    const cur = getExStyle(hwnd);
    const next = (cur | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW;
    if (next !== cur) n.fns.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(next));
  } catch { /* 拿不到 exStyle 不致命 */ }
  stripDwmChrome(hwnd);
  return true;
}

/**
 * **剥掉能让窗口自己被"撑大"的样式位**（mpv 专用）。
 *
 * 真机事故：3840×1608 的宽屏片起播后，mpv 窗口左右冲出软件边界、盖到桌面。
 * 除了 mpv 自己的 `auto-window-resize` / `keepaspect-window`，
 * Windows 侧的 `WS_THICKFRAME` 也会让窗口具备"可改变尺寸"的边框语义，
 * 某些 mpv 构建在 reconfig 时会据此重算客户区。
 *
 * 同时清掉标题栏/最大化/最小化/系统菜单，让它彻底变成一个**纯画面方块**：
 * 没有边框可拖、没有标题栏可双击最大化 —— 几何只由 `placeWindow` 说了算。
 *
 * ⚠ **绝不加 `WS_EX_LAYERED`**：那会让 DWM 走软件合成，
 * `--vo=gpu` 的硬件直出就废了（表现为撕裂 / 黑屏 / 掉帧）。
 */
export function stripResizableFrame(hwnd: bigint): boolean {
  const n = need();
  try {
    const style = Number(n.fns.GetWindowLongPtrW(hwnd, GWL_STYLE) ?? 0n);
    if (!style) return false;
    const strip = WS_THICKFRAME | WS_CAPTION | WS_MAXIMIZEBOX | WS_MINIMIZEBOX | WS_SYSMENU;
    const next = style & ~strip;
    if (next !== style) {
      n.fns.SetWindowLongPtrW(hwnd, GWL_STYLE, BigInt(next));
      /**
       * 改完 style 必须让 DWM 重算非客户区，否则旧边框还在屏幕上占位
       * （`SetWindowPos` 带 `SWP_FRAMECHANGED` 就是干这个的）。
       */
      try {
        n.fns.SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0,
          SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
      } catch { /* 老系统忽略 */ }
    }
    /**
     * 防御性断言：**绝不允许** exStyle 带上 LAYERED。
     * 万一外部（mpv 自己/第三方注入）加上了，这里主动摘掉。
     */
    const ex = getExStyle(hwnd);
    if ((ex & WS_EX_LAYERED) !== 0) {
      n.fns.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(ex & ~WS_EX_LAYERED));
    }
    return true;
  } catch { return false; }
}

/**
 * **彻底剥掉 Win11 给窗口加的系统外框**：圆角、边框色、投影。
 *
 * 透明窗口（`transparent: true` + `frame: false`）在 Win11 上仍然会被 DWM 描一圈
 * 圆角与 1px 边框 —— 对不透明窗口是"精致"，对透明 HUD 就是**一条浮在视频上的灰框**。
 *
 * 三个属性都要设：
 *   · `DWMWA_WINDOW_CORNER_PREFERENCE = DWMWCP_DONOTROUND(1)` —— 不要圆角；
 *   · `DWMWA_BORDER_COLOR = DWMWA_COLOR_NONE(0xFFFFFFFE)` —— 不画边框；
 *   · `DWMWA_CAPTION_COLOR = DWMWA_COLOR_NONE` —— 标题区不染色。
 *
 * 属性在 Win10 上不存在，`DwmSetWindowAttribute` 会返回非 0；**逐个 try 掉**，
 * 不能因为第一个失败就跳过后面（老系统上至少能少画点东西）。
 */
export function stripDwmChrome(hwnd: bigint): void {
  let n: ReturnType<typeof need>;
  try { n = need(); } catch { return; }
  const setInt = (attr: number, value: number): void => {
    try {
      const buf = Buffer.alloc(4);
      buf.writeInt32LE(value | 0, 0);
      n.fns.DwmSetWindowAttribute(hwnd, attr, buf, 4);
    } catch { /* 该属性在当前系统不支持 */ }
  };
  setInt(DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND);
  setInt(DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE | 0);
  setInt(DWMWA_CAPTION_COLOR, DWMWA_COLOR_NONE | 0);
}

/**
 * 绑定属主链：`SetWindowLongPtrW(child, GWLP_HWNDPARENT, owner)`。
 *
 * 效果：owned window 永远浮在 owner 之上、随 owner 一起最小化/沉底、
 * 并且**不出现在 Alt+Tab**（配合 TOOLWINDOW）。
 * 这是三层窗口栈排序的**唯一**手段 —— 绝不用 `HWND_TOPMOST`。
 */
export function setOwner(childHwnd: bigint, ownerHwnd: bigint): boolean {
  try {
    need().fns.SetWindowLongPtrW(childHwnd, GWLP_HWNDPARENT, ownerHwnd);
    return true;
  } catch { return false; }
}

export function showWindow(hwnd: bigint, cmd: number): boolean {
  try { return !!need().fns.ShowWindow(hwnd, cmd); } catch { return false; }
}

/**
 * **把 `hwnd` 抬到 `aboveIs` 之上，但不让任何一方变成 topmost**（v3.6.1）。
 *
 * 场景：HUD 与 mpv 都 owner 到主窗时是兄弟窗，z 序按"谁后建"排。
 * mpv 起播才建窗，于是压住 HUD —— `WindowFromPoint` 在 HUD 的按钮上命中 mpv，
 * 用户点菜单毫无反应（真机实测）。
 *
 * ⚠ **`SetWindowPos` 的 `hWndInsertAfter` 语义是"排在这个窗口**前面**"**：
 * `SetWindowPos(hud, mpvHwnd)` 会把 HUD 压到 mpv **下面**（v3.6.1 真机踩到：
 * 真机复测 16/16 个按钮中心全命中 `mpv.exe`）。正确方向是把 `aboveIs`
 * 摆到 `hwnd` 后面 —— `SetWindowPos(aboveIs, hwnd, ...)`，等价于"hwnd 紧贴
 * aboveIs 之上"。两者都留在非 topmost 的普通 z 序里，不会压住别的软件。
 *
 * @returns 是否成功（单测替身/原生层不可用时返回 false，调用方按现状继续）
 */
export function raiseWindowAbove(hwnd: bigint, aboveIs: bigint): boolean {
  try {
    return !!need().fns.SetWindowPos(
      aboveIs, hwnd, 0, 0, 0, 0,
      SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
    );
  } catch { return false; }
}

export function setWindowVisible(hwnd: bigint, visible: boolean): boolean {
  return showWindow(hwnd, visible && !HIDE_WINDOWS ? SW_SHOWNOACTIVATE : SW_HIDE);
}

/**
 * **同步终止一个进程**（v3.8.2）—— `kernel32!TerminateProcess` 直调。
 *
 * 为什么不用 `taskkill`：
 *  · `execFileSync('taskkill', ...)` 每次要 **新建一个进程**，
 *    实测 200~400ms（进程创建 + 参数解析 + 服务调用）；
 *  · 而 `OpenProcess + TerminateProcess` 是**同进程内两次系统调用**，微秒级。
 *
 * 退出路径的硬指标是「关窗后 500ms 内 `mpv.exe` 归零」，靠 taskkill 做不到
 * （实测 796ms）。这里返回 `true` 表示**系统已经受理终止**，进程随即消失。
 *
 * @param pid       目标进程 id
 * @param exitCode  传给 TerminateProcess 的退出码（默认 1）
 */
export function terminateProcessSync(pid: number, exitCode = 1): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  let b: NativeBindings;
  /** 退出路径不能抛：原生模块不可用时如实返回 false，让调用方回落 taskkill */
  try { b = need(); } catch { return false; }
  /** PROCESS_TERMINATE(0x0001) | PROCESS_QUERY_LIMITED_INFORMATION(0x1000) */
  const ACCESS = 0x0001 | 0x1000;
  let h: bigint | null = null;
  try {
    h = b.fns.OpenProcess(ACCESS, false, pid);
    /** 0n = 打不开（进程已退出 / 权限不足），都算"目标不在了" */
    if (!h || h === 0n) return false;
    const okTerm = b.fns.TerminateProcess(h, exitCode);
    return okTerm;
  } catch {
    return false;
  } finally {
    if (h && h !== 0n) { try { b.fns.CloseHandle(h); } catch { /* */ } }
  }
}

/**
 * **Windows Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）**（Phase 3）。
 *
 * 将外部子进程（如 `mpv.exe`）绑定到本进程持有的内核 Job 对象上：
 * 即使 Electron 主进程遭遇崩溃、被任务管理器强杀或异常终止，
 * Windows 内核也会在句柄关闭瞬间同步销毁所有归属子进程 ——
 * 从操作系统层面杜绝孤儿 `mpv.exe` 与任务栏紫色残留图标。
 */
let sharedKillOnCloseJob: bigint | null = null;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

function ensureKillOnCloseJob(b: NativeBindings): bigint | null {
  if (sharedKillOnCloseJob && sharedKillOnCloseJob !== 0n) return sharedKillOnCloseJob;
  try {
    const job = asHwnd(b.fns.CreateJobObjectW(null, null));
    if (!job || job === 0n) return null;
    /**
     * JOBOBJECT_EXTENDED_LIMIT_INFORMATION:
     *  - x64 / arm64: sizeof = 144 字节；BasicLimitInformation.LimitFlags (DWORD) 位于偏移 16
     *  - ia32:        sizeof = 112 字节；BasicLimitInformation.LimitFlags (DWORD) 位于偏移 16
     */
    const structSize = process.arch === 'ia32' ? 112 : 144;
    const info = Buffer.alloc(structSize, 0);
    info.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    if (!b.fns.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, structSize)) {
      try { b.fns.CloseHandle(job); } catch { /* */ }
      return null;
    }
    sharedKillOnCloseJob = job;
    return job;
  } catch {
    return null;
  }
}

/** 把目标子进程加入 `KILL_ON_JOB_CLOSE` Job（失败静默降级，不阻断起播） */
export function assignProcessToKillOnCloseJob(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  let b: NativeBindings;
  try { b = need(); } catch { return false; }
  const job = ensureKillOnCloseJob(b);
  if (!job) return false;
  /** PROCESS_SET_QUOTA(0x0100) | PROCESS_TERMINATE(0x0001) */
  const ACCESS = 0x0100 | 0x0001;
  let h: bigint | null = null;
  try {
    h = asHwnd(b.fns.OpenProcess(ACCESS, false, pid));
    if (!h || h === 0n) return false;
    return !!b.fns.AssignProcessToJobObject(job, h);
  } catch {
    return false;
  } finally {
    if (h && h !== 0n) { try { b.fns.CloseHandle(h); } catch { /* */ } }
  }
}

/**
 * **静默验收：全程不许显示任何窗口**（`STARBASE_HIDE_WINDOWS=1`）。
 *
 * 只读一次环境变量：`placeWindow` / `setWindowVisible` 都靠它决定要不要
 * 真把窗口摆上屏。视频链仍要真实 VO 才跑（`--vo=null` 不产帧），
 * 所以窗口必须建、必须摆到离屏位置，只是不能 `SWP_SHOWWINDOW`。
 */
export const HIDE_WINDOWS = process.env['STARBASE_HIDE_WINDOWS'] === '1';

export interface PlaceOptions {
  /**
   * 把 rect 当成**客户区（可绘制区域）**来对齐。
   *
   * - `true`（Electron 自己的窗口用）：`SetWindowPos` 的尺寸会被 Chromium 当客户区，
   *   外面自动加一圈不可见边框，所以**一轮就 0px 命中**（实测 GetClientRect == 请求值）。
   * - `false`（默认，mpv 等第三方窗口用）：`SetWindowPos` 设的就是窗口矩形，
   *   需要两轮差值补偿把 DWM/边框偏移修平。
   */
  readonly asClientArea?: boolean;
  /**
   * 摆位时是否**顺带显示**窗口（`SWP_SHOWWINDOW`），默认 `true`。
   *
   * ⚠ **HUD 必须传 `false`**。`layoutHud()` 会在每次重排时调 `place()`，
   * 而 `placeWindow` 一直带着 `SWP_SHOWWINDOW` —— 等于"每次重排都把 HUD
   * 强行显示一次"。真机实锤：窗口态（没进全屏）时 JS 侧 `isVisible()`
   * 仍是 false，但 Win32 `IsWindowVisible()` 返回 true，屏幕上出现一整块
   * 覆盖视频区的不透明黑块（`rgba(0,0,0,0.005)` 的命中底被 DWM 合成成实心），
   * 用户看到的就是"黑块压在底部控制栏上"。
   */
  readonly show?: boolean;
  /**
   * **是否允许顺带改 z 序**（v3.7.1）。
   *
   * 旧行为：没传 `insertAfterHwnd` 就用 `HWND_TOP` —— 即"每次摆位都把这个
   * 窗口顶到同组最前"。mpv 与 HUD 都挂在同一条属主链上时，任何一次
   * `placeWindow(mpv)`（resize / reconfig / 起播对账）都会把 mpv 顶到
   * HUD 前面，菜单立刻点不动（v3.7.0 真机残留的就是这条）。
   *
   * 现在默认 **`SWP_NOZORDER`**：摆位只管几何，z 序唯一由属主链 +
   * `raiseWindowAbove()` 决定。只有显式传了 `insertAfterHwnd` 才动 z 序。
   */
  readonly changeZOrder?: boolean;
}

/**
 * 把窗口摆到指定**物理像素**矩形，做到 0px 误差。
 *
 * 两种口径（实测依据见 `getVisibleBounds` 的注释与 tools/_diag-thickframe.cjs）：
 *  · `asClientArea: true` —— 对齐"能画的区域"。Electron frame:false 窗口上
 *    `SetWindowPos(520x320)` 之后 `GetClientRect` 正好 520x320，**一轮精确命中**。
 *  · `asClientArea: false`（默认）—— 对齐"窗口在屏幕上的占位"。用两轮差值补偿。
 *
 * 绝不做"N 轮迭代逼近"：差值恒定会让迭代变成正反馈（实测把窗口越拉越大）。
 */
export function placeWindow(
  hwnd: bigint,
  rect: PhysicalRect,
  insertAfterHwnd?: bigint,
  opts: PlaceOptions = {},
): PhysicalRect | null {
  const n = need();
  /**
   * ⚠ **零/负尺寸矩形绝不送进 SetWindowPos**（v3.1.0 真机血泪）。
   *
   * 上游有一次传了 `(0,0,0,0)`（`videoDip` 还是初始值时算了物理矩形），
   * `SetWindowPos` 不会"什么都不做" —— Windows 把它钳到最小跟踪尺寸，
   * 窗口变成 `15x15@173,26`（原地不动、缩成一点），画面全黑。
   * 这里直接拒掉，让调用方保留上一次的有效几何。
   */
  if (!(rect.width >= 1) || !(rect.height >= 1)) return null;
  /**
   * **静默验收：完全不碰窗口几何**（v3.8.0 真机实测）。
   *
   * 即使不带 `SWP_SHOWWINDOW`，`SetWindowPos` 对一个**最小化**的窗口
   * 也会让 Windows 先把它还原（且抢走前台）—— 实测 209 次采样里
   * 109 次 `GetForegroundWindow` 变成 mpv 的窗口。
   *
   * 静默模式下窗口本来就不该被看见，几何对齐毫无意义：
   * 直接返回当前几何，连 `SetWindowPos` 都不调。
   */
  if (HIDE_WINDOWS) return getVisibleBounds(hwnd) ?? null;
  /**
   * `SWP_SHOWWINDOW` 只在明确要求显示时才带。
   * 少了这个开关，"摆位"和"显示"就绑死了：想把窗口挪到某处却保持隐藏
   * 是做不到的 —— 而 HUD 恰恰需要这种行为（窗口态改尺寸时不许显示）。
   */
  const flags = SWP_NOACTIVATE
    | (opts.show === false || HIDE_WINDOWS ? 0 : SWP_SHOWWINDOW)
    /**
     * **默认不改 z 序**（v3.7.1）：只有调用方明确给了 `insertAfterHwnd`
     * 或显式 `changeZOrder: true` 才参与排序。否则一律 `SWP_NOZORDER`，
     * 杜绝"摆位时把 mpv 顶到 HUD 前面"（那是窗口态增强面板点不动的根因之一）。
     */
    | (insertAfterHwnd === undefined && opts.changeZOrder !== true ? SWP_NOZORDER : 0);
  const after: bigint = insertAfterHwnd ?? HWND_TOP;
  const measure = opts.asClientArea === true
    ? (h: bigint) => getClientBounds(h)
    : (h: bigint) => getVisibleBounds(h);

  // 第一轮：按目标直接设
  if (!n.fns.SetWindowPos(hwnd, after, rect.x, rect.y, rect.width, rect.height, flags)) return null;
  const first = measure(hwnd);
  if (!first) return null;

  // 精确命中就收工
  const dx = rect.x - first.x;
  const dy = rect.y - first.y;
  const dw = rect.width - first.width;
  const dh = rect.height - first.height;
  if (dx === 0 && dy === 0 && dw === 0 && dh === 0) return first;

  // 一轮差值补偿（以"当前窗口矩形"为基准，避免累加）
  const cur = getWindowRectRaw(hwnd);
  if (!cur) return first;
  const tx = cur.left + dx;
  const ty = cur.top + dy;
  const tw = cur.width + dw;
  const th = cur.height + dh;

  if (!n.fns.SetWindowPos(hwnd, after, tx, ty, tw, th, flags)) return first;
  const second = measure(hwnd);
  return second ?? first;
}

/** 窗口是否"在 Alt+Tab 里"（用于验收：视频层应该在 TOOLWINDOW 且不在任务栏） */
export function hasExStyle(hwnd: bigint, flag: number): boolean {
  return (getExStyle(hwnd) & flag) !== 0;
}

/**
 * **临时增删 `WS_EX_NOACTIVATE`**（v4.2.1，HUD 字幕输入框专用）。
 *
 * HUD 平时带 `WS_EX_NOACTIVATE`（点它不夺焦点，也不抢其他软件的激活）。
 * 但全屏态的字幕搜索框要能打字 —— 键盘（尤其中文输入法）只认**已激活**的窗口。
 *
 * `false` 摘掉后调 `SetForegroundWindow` 才真的能拿到键盘；
 * `true` 加回来即可恢复"点了也不夺焦点"的覆盖层语义。
 * ⚠ 一定要成对使用，且恢复后不要再 `SetForegroundWindow`。
 */
export function setNoActivate(hwnd: bigint, on: boolean): boolean {
  const n = need();
  try {
    const cur = getExStyle(hwnd);
    const next = on ? (cur | WS_EX_NOACTIVATE) : (cur & ~WS_EX_NOACTIVATE);
    if (next === cur) return true;
    n.fns.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, BigInt(next));
    return true;
  } catch { return false; }
}

/**
 * 某个**屏幕坐标**上的像素属于哪个窗口（顶层的）。
 *
 * 验收用：截屏前必须核对"这块像素真是本应用的"，否则会截到旁边的浏览器
 * 还判通过（v2.2.1 就这样假绿过一次）。
 *
 * 注意用 `GetAncestor(GA_ROOT)`：`WindowFromPoint` 可能返回子窗口，
 * 我们要的是顶层（属主链判断都基于顶层）。
 */
export function windowFromPointRoot(x: number, y: number): { hwnd: bigint; pid: number } | null {
  const n = need();
  try {
    const h = n.fns.WindowFromPoint({ x: Math.round(x), y: Math.round(y) });
    if (!h || h === 0n) return null;
    const root = n.fns.GetAncestor(h, GA_ROOT) || h;
    const holder: number[] = [0];
    n.fns.GetWindowThreadProcessId(root, holder);
    return { hwnd: root, pid: holder[0] ?? -1 };
  } catch {
    return null;
  }
}

/** 便捷：给一个 hwnd 打描述（诊断/验收输出用） */
export function describeWindow(hwnd: bigint): {
  hwnd: string;
  visible: boolean;
  exStyle: number;
  topmost: boolean;
  toolwindow: boolean;
  noactivate: boolean;
  owner: string;
  bounds: PhysicalRect | null;
} {
  const ex = getExStyle(hwnd);
  return {
    hwnd: String(hwnd),
    visible: isWindowVisible(hwnd),
    exStyle: ex,
    topmost: (ex & WS_EX_TOPMOST) !== 0,
    toolwindow: (ex & WS_EX_TOOLWINDOW) !== 0,
    noactivate: (ex & WS_EX_NOACTIVATE) !== 0,
    owner: String(getOwner(hwnd)),
    bounds: getVisibleBounds(hwnd),
  };
}

/** 内部：给单测/验收暴露 HWND 类型串（避免重复声明） */
export const __hwndType = HWND_TYPE;
