/**
 * L1 单测：**零 HWND_TOPMOST 静态守卫**。
 *
 * 这是硬红线：置顶会让我们的窗口盖住用户所有其他程序（旧项目就栽过）。
 * 三层窗口栈必须靠**属主链**排序。这组测试扫源码，
 * 一旦出现 `HWND_TOPMOST` 或 `(IntPtr)(-1)` / `setAlwaysOnTop(true)` 就红。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const SRC = join(ROOT, 'src');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

/** 剥掉注释后再判断（避免匹配到自己写的解释性注释 —— 旧项目踩过） */
function stripComments(s: string): string {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('严禁 HWND_TOPMOST', () => {
  const files = walk(SRC);

  it('源码里没有任何 HWND_TOPMOST 常量（注释除外）', () => {
    const hits: string[] = [];
    for (const f of files) {
      const body = stripComments(readFileSync(f, 'utf8'));
      if (/HWND_TOPMOST/.test(body)) hits.push(f.replace(ROOT, ''));
    }
    expect(hits).toEqual([]);
  });

  it('没有把 -1 当 HWND 传给 SetWindowPos（-1 就是 TOPMOST 的魔数）', () => {
    const hits: string[] = [];
    for (const f of files) {
      const body = stripComments(readFileSync(f, 'utf8'));
      // SetWindowPos(..., -1 /* after */, ...) 或 BigInt(-1)
      if (/SetWindowPos[\s\S]{0,120}?,\s*-1\s*,/.test(body)) hits.push(f.replace(ROOT, '') + ' (SetWindowPos -1)');
      if (/insertAfterHwnd[\s\S]{0,40}?-\s*1/.test(body)) hits.push(f.replace(ROOT, '') + ' (insertAfter -1)');
    }
    expect(hits).toEqual([]);
  });

  it('没有用 Electron 的 setAlwaysOnTop(true)', () => {
    const hits: string[] = [];
    for (const f of files) {
      const body = stripComments(readFileSync(f, 'utf8'));
      if (/setAlwaysOnTop\(\s*true\s*\)/.test(body)) hits.push(f.replace(ROOT, ''));
    }
    expect(hits).toEqual([]);
  });

  it('窗口层级靠 setOwner（GWLP_HWNDPARENT）实现', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toContain('GWLP_HWNDPARENT');
    expect(src).toMatch(/SetWindowLongPtrW\(childHwnd,\s*GWLP_HWNDPARENT,\s*ownerHwnd\)/);
    // 常量值必须是 -8
    expect(src).toMatch(/GWLP_HWNDPARENT\s*=\s*-8/);
  });

  it('协调器把 mpv 与 HUD 的 owner 分别绑到主窗口/mpv', () => {
    const src = readFileSync(join(SRC, 'main', 'stage', 'stage-coordinator.ts'), 'utf8');
    expect(src).toMatch(/setOwner\(this\.mpvHwnd,\s*this\.mainHwnd\)/);
    expect(src).toMatch(/hud\.setOwnerTo/);
    // HUD 的 owner 必须是"mpv 或者主窗口"，不能是别的
    expect(src).toMatch(/const hudOwner = .*mpvHwnd.*\?\?.*mainHwnd/s);
  });
});

describe('零 PowerShell 子进程', () => {
  it('src 里没有任何 powershell / pwsh 调用', () => {
    const hits: string[] = [];
    for (const f of walk(SRC)) {
      const body = stripComments(readFileSync(f, 'utf8'));
      if (/powershell(\.exe)?/i.test(body) || /\bpwsh\b/i.test(body)) hits.push(f.replace(ROOT, ''));
    }
    expect(hits).toEqual([]);
  });

  it('native-window.ts 用 koffi 直调，不 spawn 任何进程', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toContain("require('koffi')");
    expect(src).not.toMatch(/child_process/);
    expect(src).not.toMatch(/\bspawn\s*\(/);
  });

  it('Win32 输出参数一律用 _Out_ 声明（实测 koffi.pointer 不回填）', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    // GetCursorPos / GetWindowRect / DwmGetWindowAttribute 必须用 _Out_
    expect(src).toMatch(/'GetCursorPos'[\s\S]{0,120}'_Out_ SBX_POINT\*'/);
    expect(src).toMatch(/'GetWindowRect'[\s\S]{0,120}'_Out_ SBX_RECT\*'/);
    expect(src).toMatch(/'GetWindowThreadProcessId'[\s\S]{0,120}'_Out_ uint32\*'/);
    // 不允许用 koffi.pointer 传输出参数
    expect(src).not.toMatch(/GetCursorPos[\s\S]{0,80}koffi\.pointer/);
  });

  /**
   * v3.5.0 起 `findWindowsByPid` **不再用 EnumWindows 回调**。
   *
   * 这版 koffi 的 `register` + `proto` 回调会静默失效（注册成功但从不被调用），
   * 枚举结果为空、mpv 窗口永远找不到，而日志里毫无痕迹 ——
   * `tools/verify-no-flash.cjs` 里已经实测确认过。
   * 现在走 `GetTopWindow(0)` + `GetWindow(h, GW_HWNDNEXT)` 链式遍历：零回调。
   */
  it('findWindowsByPid 用 GetTopWindow + GW_HWNDNEXT 链式遍历（零回调）', () => {
    const src = stripComments(readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8'));
    /** 必须真的用上链式遍历的两把钥匙 */
    expect(src).toMatch(/'GetTopWindow'/);
    expect(src).toMatch(/'GetWindow'/);
    expect(src).toMatch(/GW_HWNDNEXT/);
    /** 枚举函数体内不许再出现回调注册 */
    const body = src.slice(src.indexOf('export function findWindowsByPid'));
    const fn = body.slice(0, body.indexOf('\n}\n'));
    expect(fn).not.toMatch(/koffi\.register\(/);
    expect(fn).not.toMatch(/EnumWindows\(/);
  });

  it('标量出参用数组承载（传 {value:0} 会抛 Unexpected Object value）', () => {
    const src = stripComments(readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8'));
    expect(src).toMatch(/const holder: number\[\] = \[0\]/);
    expect(src).toMatch(/holder\[0\] === pid/);
    expect(src).not.toMatch(/holder\.value === pid/);
  });

  it('intptr 用字符串字面量（koffi.types.intptr 是对象，String() 会变 [object Object]）', () => {
    const src = stripComments(readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8'));
    expect(src).toMatch(/const intPtr: string = 'intptr'/);
    expect(src).not.toMatch(/String\(koffi\.types\['intptr'\]\)/);
  });

  it('**Win32 RECT 按 {left,top,right,bottom} 声明**（写成 width/height 会虚胖一圈）', () => {
    const src = stripComments(readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8'));
    // struct 定义必须是 right/bottom
    expect(src).toMatch(/koffi\.struct\('SBX_RECT',\s*\{\s*left: 'int32', top: 'int32', right: 'int32', bottom: 'int32'/);
    // 归一化时必须做减法（right-left / bottom-top）
    expect(src).toMatch(/width: r\.right - r\.left/);
    expect(src).toMatch(/height: r\.bottom - r\.top/);
    // 绝不允许把 RECT 字段声明成 width/height
    expect(src).not.toMatch(/koffi\.struct\('SBX_RECT',\s*\{[^}]*width: 'int32'/);
  });

  it('截屏前核对像素归属用 WindowFromPoint + GetAncestor(GA_ROOT)', () => {
    const src = stripComments(readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8'));
    expect(src).toMatch(/WindowFromPoint'[\s\S]{0,120}\['SBX_POINT'\]/);
    expect(src).toMatch(/GetAncestor\(h,\s*GA_ROOT\)/);
    expect(src).toMatch(/export function windowFromPointRoot/);

    // 验收脚本必须真的调用它（不能只写不查）
    const verify = readFileSync(join(ROOT, 'tools', 'verify-stage1.cjs'), 'utf8');
    expect(verify).toContain('windowFromPointRoot');
    // 归属判定必须用"我们的 pid 集合"（含 mpv 子进程），不能只认主进程 pid ——
    // 否则 mpv 铺满全屏时会被误判成"别人的窗口"（实测假红过一次）
    expect(verify).toMatch(/const ourPids = new Set\(\)/);
    expect(verify).toMatch(/ours: ourPids\.has\(r\.pid\)/);
    expect(verify).toMatch(/ourPids\.add\(mpvPid\)/);
    // 截屏函数必须真的在归属不对时重试并最终报错（不是无条件返回成功）
    expect(verify).toMatch(/if \(own\.ours\) \{/);
    expect(verify).toMatch(/不是本应用/);
  });

  it('前台拉起用 AttachThreadInput（不是 mouse_event 乱点）', () => {
    // **必须剥注释**：解释里就写着 "不用 mouse_event" 这个反例
    const verify = stripComments(readFileSync(join(ROOT, 'tools', 'verify-stage1.cjs'), 'utf8'));
    expect(verify).toMatch(/AttachThreadInput/);
    // 必须解除附加，别把两个线程输入队列长期绑一起
    expect(verify).toMatch(/AttachThreadInput\(ourTid, fgTid, false\)/);
    // 绝不发真实鼠标事件（会把前台送给不可控的窗口）
    expect(verify).not.toMatch(/mouse_event/);
  });

  it('数进程用 tasklist（powershell 会把自己数进去）', () => {
    const verify = stripComments(readFileSync(join(ROOT, 'tools', 'verify-stage1.cjs'), 'utf8'));
    // 必须用 tasklist 采样
    expect(verify).toMatch(/'tasklist'/);
    // 不允许把 powershell 当**执行器**去跑 -Command（那就是自污染源）
    expect(verify).not.toMatch(/'powershell\.exe',\s*\[/);
    expect(verify).not.toMatch(/Get-CimInstance/);
  });

  it('DPI 感知在 initNative 里设置（Per-Monitor V2 = -4）', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toMatch(/SetProcessDpiAwarenessContext\(-4\)/);
  });

  it('main.ts 在建窗口之前调用 initNative()', () => {
    const src = readFileSync(join(SRC, 'main', 'main.ts'), 'utf8');
    const initAt = src.indexOf('initNative()');
    const whenReadyAt = src.indexOf('app.whenReady()');
    expect(initAt).toBeGreaterThan(-1);
    expect(whenReadyAt).toBeGreaterThan(-1);
    expect(initAt).toBeLessThan(whenReadyAt);
  });
});

describe('窗口样式配置', () => {
  it('视频窗口设置 TOOLWINDOW + NOACTIVATE（不进任务栏/Alt+Tab、不抢焦点）', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toMatch(/WS_EX_TOOLWINDOW\s*\|\s*WS_EX_NOACTIVATE/);
    expect(src).toMatch(/&\s*~WS_EX_APPWINDOW/);
  });

  it('关掉 Win11 圆角（DWMWA_WINDOW_CORNER_PREFERENCE = 33，DONOTROUND = 1）', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toMatch(/DWMWA_WINDOW_CORNER_PREFERENCE\s*=\s*33/);
    /**
     * ⚠ **必须是 1**。这条断言以前写的是 2，而 dwmapi.h 里 `DWMWCP_ROUND = 2`
     * —— 那正是透明 HUD 在播视频时被系统描一圈圆角灰边的根因。
     */
    expect(src).toMatch(/DWMWCP_DONOTROUND\s*=\s*1;/);
    expect(src).not.toMatch(/DWMWCP_DONOTROUND\s*=\s*2/);
    // 边框色也必须一起清掉（Win11 那圈 1px 系统边框）
    expect(src).toMatch(/DWMWA_BORDER_COLOR\s*=\s*34/);
  });

  it('placeWindow 支持两种口径（asClientArea）且不做 N 轮迭代', () => {
    const src = readFileSync(join(SRC, 'main', 'win32', 'native-window.ts'), 'utf8');
    expect(src).toContain('DWMWA_EXTENDED_FRAME_BOUNDS = 9');
    expect(src).toContain('getVisibleBounds');
    // 必须有客户区口径（Electron 窗口一轮命中）
    expect(src).toMatch(/asClientArea\?: boolean/);
    expect(src).toContain('getClientBounds');
    // 不许再写成 3 轮迭代（差值恒定会正反馈）
    expect(src).not.toMatch(/round < 3/);
    // 差值补偿只做一轮
    expect(src).toMatch(/dx === 0 && dy === 0 && dw === 0 && dh === 0/);
  });

  it('HUD 摆放用 asClientArea 口径（Electron 自己的窗口）', () => {
    const src = readFileSync(join(SRC, 'main', 'stage', 'hud-window.ts'), 'utf8');
    expect(src).toMatch(/asClientArea: true/);
  });

  it('HUD 窗口参数正确（transparent / frame:false / skipTaskbar / 无阴影）', () => {
    const src = readFileSync(join(SRC, 'main', 'stage', 'hud-window.ts'), 'utf8');
    expect(src).toMatch(/transparent:\s*true/);
    expect(src).toMatch(/frame:\s*false/);
    expect(src).toMatch(/skipTaskbar:\s*true/);
    expect(src).toMatch(/hasShadow:\s*false/);
    expect(src).toMatch(/#00000000/);
  });

  it('HUD 隐藏用 SW_HIDE（不是透明度/移出屏幕）', () => {
    const src = readFileSync(join(SRC, 'main', 'stage', 'hud-window.ts'), 'utf8');
    expect(src).toContain('hideHard');
    expect(src).toMatch(/setWindowVisible\(this\.hwnd,\s*false\)/);
    const coord = readFileSync(join(SRC, 'main', 'stage', 'stage-coordinator.ts'), 'utf8');
    expect(coord).toMatch(/hideHudHard[\s\S]{0,200}hud\.hideHard\(\)/);
  });
});
