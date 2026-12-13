/**
 * L1 单测：mpv 引擎的**纯逻辑部分**（NDJSON 半包/粘包、请求头清洗、音量单位）。
 *
 * 这些是旧项目真机踩过的坑，全部用纯函数锁住，不需要真起 mpv。
 */
import { describe, it, expect } from 'vitest';
import { NdjsonLineBuffer, splitHeaders, toMpvVolume } from '../src/main/stage/mpv-engine';
import { volume } from '../src/shared/types';

describe('NDJSON 行缓冲', () => {
  it('一次给一整行', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"a":1}\n')).toEqual(['{"a":1}']);
  });

  it('**粘包**：一次给三行要切出三条', () => {
    const b = new NdjsonLineBuffer();
    const out = b.push('{"a":1}\n{"b":2}\n{"c":3}\n');
    expect(out).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('**半包**：一行分两段到达', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"event":"pro')).toEqual([]);
    expect(b.push('perty"}\n')).toEqual(['{"event":"property"}']);
  });

  it('半包 + 粘包混合（真实场景）', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"id":1}')).toEqual([]);
    expect(b.push('\n{"id":2}\n{"id"')).toEqual(['{"id":1}', '{"id":2}']);
    expect(b.push(':3}\n')).toEqual(['{"id":3}']);
    expect(b.pending()).toBe('');
  });

  it('CRLF 也能处理', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('{"a":1}\r\n')).toEqual(['{"a":1}']);
  });

  it('空行被丢弃（不会让 JSON.parse 抛）', () => {
    const b = new NdjsonLineBuffer();
    expect(b.push('\n\n{"a":1}\n\n')).toEqual(['{"a":1}']);
  });

  it('超长无换行的缓冲被丢弃（防内存爆）', () => {
    const b = new NdjsonLineBuffer();
    b.push('x'.repeat(5 * 1024 * 1024));
    expect(b.pending()).toBe('');
  });

  it('reset 清空', () => {
    const b = new NdjsonLineBuffer();
    b.push('{"partial"');
    b.reset();
    expect(b.pending()).toBe('');
  });
});

describe('请求头清洗', () => {
  it('Referer/Referrer 走原生属性，不进 header 列表', () => {
    const r = splitHeaders({ Referer: 'https://a.com/', 'Referrer': 'https://b.com/' });
    expect(r.referrer).toBe('https://b.com/');
    expect(r.headerFields).toEqual([]);
  });

  it('User-Agent 走原生属性', () => {
    const r = splitHeaders({ 'User-Agent': 'Mozilla/5.0 X' });
    expect(r.userAgent).toBe('Mozilla/5.0 X');
    expect(r.headerFields).toEqual([]);
  });

  it('**含逗号的头原样保留**（Cookie: a=1,b=2 不能被切）', () => {
    const r = splitHeaders({ Cookie: 'a=1,b=2', 'Accept-Language': 'zh-CN,zh;q=0.9' });
    expect(r.headerFields).toContain('Cookie: a=1,b=2');
    expect(r.headerFields).toContain('Accept-Language: zh-CN,zh;q=0.9');
  });

  it('**含 CR/LF/NUL 的头被丢弃**（防注入拆命令）', () => {
    const r = splitHeaders({
      'X-Bad': 'value\r\nloadfile http://evil',
      'X-Nul': 'a\0b',
      'X-Ok': 'fine',
    });
    expect(r.headerFields).toEqual(['X-Ok: fine']);
    expect(r.dropped.length).toBe(2);
  });

  it('空 map / undefined 都安全', () => {
    expect(splitHeaders(undefined).headerFields).toEqual([]);
    expect(splitHeaders({}).headerFields).toEqual([]);
  });

  it('Referer 同时出现在列表里不会重复（只走原生属性）', () => {
    const r = splitHeaders({ referer: 'https://x/', 'X-A': '1' });
    expect(r.headerFields).toEqual(['X-A: 1']);
    expect(r.referrer).toBe('https://x/');
  });
});

describe('音量单位', () => {
  it('toMpvVolume 输出 0~100 整数', () => {
    expect(toMpvVolume(volume(75))).toBe(75);
    expect(toMpvVolume(volume(0))).toBe(0);
    expect(toMpvVolume(volume(100))).toBe(100);
  });

  it('**0.9 不会被当成 0.9%**（它是 0~100 口径的 0.9 → 1）', () => {
    expect(toMpvVolume(volume(0.9))).toBe(1);
  });

  it('非有限值兜底为 100（不会静音）', () => {
    expect(toMpvVolume(NaN)).toBe(100);
    expect(toMpvVolume(Number.POSITIVE_INFINITY)).toBe(100);
  });

  it('超范围钳住', () => {
    expect(toMpvVolume(-50)).toBe(0);
    expect(toMpvVolume(999)).toBe(100);
  });
});

describe('引擎启动参数与 dispose（源码级守卫）', () => {
  const src = (() => {
    const { readFileSync } = require('node:fs') as typeof import('node:fs');
    const { join } = require('node:path') as typeof import('node:path');
    return readFileSync(join(__dirname, '..', 'src', 'main', 'stage', 'mpv-engine.ts'), 'utf8') as string;
  })();

  it('启动参数包含必需项（且**不含 --wid**）', () => {
    /**
     * v3.3.1：`--hwdec=d3d11va` → `--hwdec=d3d11va-copy`（帧回读内存再上屏，
     * 保证窗口参与 DWM 合成、桌面截图抓得到真实画面）。
     */
    const required = [
      '--idle=yes', '--no-border', '--no-window-dragging', '--no-osd-bar',
      '--osc=no', '--hwdec=d3d11va-copy', '--cache=yes', '--demuxer-max-bytes=256MiB', '--keep-open=yes',
      // v3.2.0 4K / HDR
      '--vo=gpu-next', '--gpu-api=d3d11', '--tone-mapping=bt.2446a',
      '--cache-pause-wait=1.5', '--demuxer-max-back-bytes=64MiB', '--demuxer-readahead-secs=30',
      // v3.3.1 轻载默认
      '--video-sync=audio', '--interpolation=no',
      '--hdr-compute-peak=no', '--target-colorspace-hint=no',
    ];
    for (const flag of required) expect(src).toContain(flag);
    expect(src).not.toMatch(/'--wid=/);
  });

  it('生成 input.conf 把全部键鼠事件发回主进程（统一 sb-* 前缀）', () => {
    /**
     * **所有绑定都只发 `script-message`，语义在主进程**（`actEscape` /
     * `actToggleFullscreen` / …）。这样 mpv 侧不存在"第二套逻辑"：
     * 键盘、双击、滚轮走的是与 HUD、主窗、央视视图完全相同的动作方法。
     */
    expect(src).toContain('ESC script-message sb-escape');
    expect(src).toContain('script-message sb-toggle-fullscreen');
    expect(src).toContain('script-message sb-toggle-pause');
    expect(src).toContain('script-message sb-toggle-mute');
    expect(src).toContain('script-message sb-seek');
    expect(src).toContain('script-message sb-vol');
    expect(src).toContain('script-message sb-mouse-move');
    expect(src).toContain('MBTN_LEFT script-message');
    expect(src).toContain('MBTN_LEFT_DBL script-message');
    expect(src).toContain('WHEEL_UP script-message');
    expect(src).toContain('WHEEL_DOWN script-message');
  });

  it('input.conf 用**固定名**并清理历史随机名残留（v4.0.3）', () => {
    expect(src).toContain("const inputPath = join(workDir, 'mpv-input.conf');");
    /** 启动时把历史 `mpv-input-xxxxxxxx.conf` 清掉，用户目录不再越堆越多 */
    expect(src).toMatch(/mpv-input-\[0-9a-f\]\{8\}/);
    expect(src).toContain('unlinkSync(');
    expect(src).toMatch(/--input-conf=' \+ inputPath/);
  });

  it('几何锁死参数齐备：禁 mpv 自主改尺寸 / 保宽高比 / 原生全屏 / 默认绑定', () => {
    /**
     * 真机事故：3840×1608 宽屏片起播后 mpv 自己按 2.39:1 把窗口拉宽，
     * 左右冲出软件边界，盖住桌面与左侧 72px 导航栏。
     * 这几组参数是"几何护栏不被 mpv 自己抹掉"的前提条件，缺一不可。
     */
    for (const flag of [
      '--no-auto-window-resize',
      '--no-keepaspect-window',
      '--fs=no',
      '--no-input-default-bindings',
      '--input-vo-keyboard=yes',
    ]) {
      expect(src).toContain(flag);
    }
    // 绝不让 mpv 自己拖窗口
    expect(src).toContain('--no-window-dragging');
  });

  it('每次起播强制重设 referrer / user-agent / http-header-fields', () => {
    expect(src).toMatch(/setProp\('http-header-fields'/);
    expect(src).toMatch(/setProp\('referrer'/);
    expect(src).toMatch(/setProp\('user-agent'/);
    // 顺序：先清空头，再 loadfile
    const headerAt = src.indexOf("setProp('http-header-fields'");
    const loadAt = src.indexOf("'loadfile'");
    expect(headerAt).toBeGreaterThan(-1);
    expect(loadAt).toBeGreaterThan(headerAt);
  });

  it('每次起播强制重设 volume 与 mute（长驻进程会留上一台的状态）', () => {
    expect(src).toMatch(/setProp\('volume',\s*toMpvVolume\(/);
    expect(src).toMatch(/setProp\('mute',\s*this\.state\.muted\)/);
  });

  it('observe_property 用**整数 id**，并维护 id→名字映射', () => {
    expect(src).toMatch(/propNames/);
    expect(src).toMatch(/nextPropId\+\+/);
    expect(src).toMatch(/\['observe_property',\s*id,\s*name\]/);
    expect(src).toContain('OBSERVED_PROPS');
  });

  it('dispose 顺序：quit → 等 → kill → taskkill /F /T', () => {
    /**
     * ⚠ v3.8.2 起 `mpv-engine.ts` 里有**两个**关闭方法：
     *  · `disposeSync()`  应用退出路径，全同步（无 sleep）
     *  · `dispose()`      普通停止，保留 `await sleep(600)` 让 mpv 优雅退
     *
     * 所以断言必须**只看 `dispose()` 那一段**，否则会误抓到 `disposeSync`
     * 里的 `taskkill`（它排在 `sleep(600)` 之前，`i3 > i2` 就会假红）。
     */
    const at = src.indexOf('async dispose(): Promise<void>');
    expect(at).toBeGreaterThan(-1);
    const body = src.slice(at, at + 1800);
    const i1 = body.indexOf("['quit']");
    const i2 = body.indexOf('proc.kill()');
    const i3 = body.indexOf("'taskkill'");
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(body).toMatch(/'\/F',\s*'\/T',\s*'\/PID'/);
    expect(body).toMatch(/await sleep\(600\)/);
  });

  it('**disposeSync 全同步强杀**（v3.8.2 治关窗任务栏紫图标）', () => {
    /**
     * 真机：点关闭 → 主窗口消失 → 任务栏闪出紫色 mpv 图标停 2~4 秒。
     * 根因是异步 dispose 里 `await sleep(600)`，Electron 先退出、mpv 还活着。
     * 退出路径必须走全同步版本（无 await）+ kernel32 直调强杀。
     */
    const at = src.indexOf('disposeSync(): void {');
    expect(at).toBeGreaterThan(-1);
    /** 按方法边界切（后面的 `async dispose()` 里有 await sleep(600)） */
    const end = src.indexOf('async dispose(): Promise<void>', at);
    expect(end).toBeGreaterThan(at);
    const body = src.slice(at, end);
    const codeOnly = body
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
    expect(codeOnly).not.toMatch(/\bawait\b/);
    /**
     * ⚠ **不许调 Node 的 `proc.kill()`**（v3.8.2 实测）。
     * Windows 上它走 libuv 进程回收，单独就要 ~300ms
     * （`before-quit` 整段 363ms 基本全是它）；而 `TerminateProcess`
     * 只是通知内核终止，不等回收。先 kill 再 Terminate 等于白等一次。
     */
    expect(codeOnly).not.toMatch(/proc\.kill\(/);
    /** 优先 kernel32 直调强杀（微秒级），taskkill 仅兜底 */
    expect(codeOnly).toContain('terminateProcessSync');
    expect(codeOnly).toContain("'taskkill'");
    expect(codeOnly).toMatch(/'\/F',\s*'\/T',\s*'\/PID'/);
    /** 不许在这里再 sleep 等 mpv 优雅退出 */
    expect(codeOnly).not.toMatch(/sleep\(/);
  });

  it('getTracks 区分 video/audio/sub 并按视频分辨率降序', () => {
    // 实现用的是白名单排除法：`if (type !== 'video' && type !== 'audio' && type !== 'sub') continue`
    expect(src).toMatch(/type\s*!==\s*'video'/);
    expect(src).toMatch(/type\s*!==\s*'audio'/);
    expect(src).toMatch(/type\s*!==\s*'sub'/);
    expect(src).toMatch(/b\.height - a\.height/);
  });

  it('setTrack 用 vid/aid/sid 属性名', () => {
    expect(src).toMatch(/'vid'/);
    expect(src).toMatch(/'aid'/);
    expect(src).toMatch(/'sid'/);
  });
});
