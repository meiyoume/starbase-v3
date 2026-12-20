/**
 * **v4.6.7 模块 5：流畅度与 UI 打磨**的回归闸门。
 *
 * 这一批改动全部是"没有可见功能差异、但真机手感/耗电明显不同"的类型，
 * 靠功能测试抓不到回退，所以直接对源码做静态断言。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const read = (p: string): string => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n');
/** 剥掉注释再断言"不该出现"，否则整改说明里引用的旧写法会把自己判红 */
const code = (p: string): string =>
  read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

function body(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  expect(a, `找不到锚点：${from}`).toBeGreaterThan(-1);
  const b = src.indexOf(to, a + from.length);
  expect(b, `找不到结束锚点：${to}`).toBeGreaterThan(a);
  return src.slice(a, b);
}

describe('① 状态泵空闲不耗电', () => {
  const ipc = code('src/main/ipc.ts');

  it('定时器改成事件驱动自续，不再常驻 setInterval', () => {
    const pump = body(ipc, 'export function startStatePump(', 'function currentKey(');
    expect(pump).not.toContain('setInterval');
    expect(pump).toContain('setTimeout(tick, PUMP_THROTTLE_MS)');
    /* 未在播放就不续命 —— 这是"空闲不耗电"的核心 */
    expect(pump).toContain('if (playing && !paused) arm();');
  });

  it('仍在 250ms 节流，且指纹相同不推', () => {
    const pump = body(ipc, 'export function startStatePump(', 'function currentKey(');
    expect(pump).toContain('PUMP_THROTTLE_MS = 250');
    expect(pump).toContain('if (k !== lastKey) { lastKey = k; pushState(ctx); }');
  });

  it('暂停状态翻转仍然即时推送（不受节流延迟）', () => {
    const pump = body(ipc, 'export function startStatePump(', 'function currentKey(');
    expect(pump).toContain('if (lastPaused !== null && p !== lastPaused)');
    /* 即时分支必须自己清 dirty，否则同一帧会再被 tick 推一次 */
    expect(pump).toMatch(/dirty = false;\s*pushState\(ctx\);\s*return;/);
  });
});

describe('② 显示器查询不再重复 IPC', () => {
  const stage = code('src/main/stage/stage-coordinator.ts');

  it('currentDisplay 只取一次 getAllDisplays', () => {
    /* 剥注释后 `\n  /**` 已不存在，用真实代码行做结束锚点 */
    const fn = body(stage, 'private currentDisplay()', 'return displays[0]');
    expect((fn.match(/getAllDisplays\(\)/g) ?? []).length).toBe(1);
    expect(fn).toContain('const displays = screen.getAllDisplays();');
    expect(fn).toContain('displays.find((d) => d.id === picked.id)');
  });
});

describe('③ 音量滑块不留陈旧闭包', () => {
  const bar = code('src/renderer/app/ProgressBar.tsx');
  /* 锚点必须避开函数签名里的 `}): JSX.Element {`（也含一个 `\n}`） */
  const fn = body(bar, 'export function VolumeSlider(', 'aria-label="音量"');

  it('回调走 ref，apply 依赖为空', () => {
    expect(fn).toContain('const onChangeRef = useRef(props.onChange);');
    expect(fn).toContain('}, []);');
    expect(fn).not.toContain('}, [props]);');
  });

  it('30ms 节流有尾随补发（松手后滑块与 mpv 必须一致）', () => {
    expect(fn).toContain('flushTimer.current = setTimeout(');
    expect(fn).toContain('onChangeRef.current(localRef.current);');
  });

  it('滚轮读 localRef 而不是渲染时捕获的 local', () => {
    expect(fn).toContain('apply(localRef.current + (e.deltaY < 0 ? 5 : -5))');
    expect(fn).not.toContain('apply(local + (e.deltaY < 0 ? 5 : -5))');
  });
});

describe('④ 一起看胶囊不再折行', () => {
  const css = read('src/renderer/styles.css');

  it('顶栏第三列按内容取宽（auto），左列可收缩', () => {
    expect(css).toMatch(/\.top\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(320px, 560px\) auto/);
    expect(css).not.toMatch(/\.top\s*\{[^}]*grid-template-columns:\s*1fr minmax\(320px, 560px\) 1fr/);
  });

  it('胶囊内部一律 nowrap', () => {
    const pill = code('src/renderer/app/WatchPartyPill.tsx');
    /* 主入口按钮、文字 span、容器三处都要 nowrap，缺一处就会在窄窗口折行 */
    expect((pill.match(/whitespace-nowrap/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });
});
