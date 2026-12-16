import { readSourceCluster } from './_src-read';
/**
 * **L1 静态断言：抽屉组件的作用域封闭性**（v3.1.0 真机事故防回归）。
 *
 * 真机事故：`DetailDrawer`（顶层函数组件）里直接写了 `deadIds={panDead}`，
 * 而 `panDead` 是 `DiscoverPage` 里的 state —— **JSX 里的自由变量 TS 抓不到**
 * （同文件里确实有这个名字，作用域却不在一起），
 * 于是运行期抛 `ReferenceError: panDead is not defined`，整个抽屉渲染崩溃：
 * 搜盘明明成功返回 33 条，界面上一行都没有，抽屉直接从 DOM 消失。
 *
 * 这类错误**只能靠静态作用域检查**在离线阶段拦住：把所有顶层函数组件的
 * 函数体切出来，凡是用到 `DiscoverPage` 内部 state 名字的，必须带 `props.` 前缀。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const src = readSourceCluster('src/renderer/app/DiscoverPage.tsx');

/** 把源码按顶层函数组件（可带 `export`）切成若干段，返回 [{name, body}] */
function splitComponents(text: string): { name: string; body: string }[] {
  const lines = text.split('\n');
  const starts: { name: string; line: number }[] = [];
  lines.forEach((l, i) => {
    const m = /^(?:export\s+)?function ([A-Z][A-Za-z0-9]*)\(/.exec(l);
    if (m) starts.push({ name: m[1]!, line: i });
  });
  return starts.map((s, k) => ({
    name: s.name,
    body: lines.slice(s.line, k + 1 < starts.length ? starts[k + 1]!.line : lines.length).join('\n'),
  }));
}

/** DiscoverPage 里声明的 useState 变量名 */
function discoverStateNames(body: string): string[] {
  const out: string[] = [];
  const re = /const \[(\w+)(?:,\s*(\w+))?\]\s*=\s*useState/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    out.push(m[1]!);
    if (m[2]) out.push(m[2]);
  }
  return out;
}

describe('抽屉组件作用域封闭（panDead 崩溃防回归）', () => {
  const comps = splitComponents(src);
  const discover = comps.find((c) => c.name === 'DiscoverPage');
  const drawer = comps.find((c) => c.name === 'DetailDrawer');

  it('两个组件都能被切出来（解析没跑偏）', () => {
    expect(discover).toBeTruthy();
    expect(drawer).toBeTruthy();
  });

  it('DiscoverPage 里确实存在这些 state（判定基础成立）', () => {
    const names = discoverStateNames(discover!.body);
    expect(names).toContain('drawerPan');
    expect(names).toContain('panResult');
    /**
     * ⚠ v3.1.1 起 `panDead` **不再是 DiscoverPage 的 state**：
     * 它被提升到 App（起播/换源也在 App 层做，且切页会卸载 DiscoverPage）。
     * 结构上仍要保证抽屉拿的是 props 而不是自由变量。
     */
    expect(names).not.toContain('panDead');
    expect(discover!.body).toContain('props.knownDead');
  });

  it('DetailDrawer **绝不能**直接引用 DiscoverPage 的 state（必须走 props）', () => {
    const names = discoverStateNames(discover!.body);
    const drawerBody = drawer!.body;
    /**
     * 只查"组件自己声明过同名字段"的误报：
     * `props.detail` / `props.pan.loading` 这类**穿过 props 的**不算泄漏；
     * `drawerPan` / `panDead` / `sourcesOpen` 这类只在 DiscoverPage 里
     * `useState` 出来、抽屉里却裸用的才是真泄漏。
     */
    const leaked = names.filter((n) => {
      const re = new RegExp(`(?<![.\\w])${n}\\b`, 'g');
      let mm: RegExpExecArray | null;
      while ((mm = re.exec(drawerBody))) {
        const before = drawerBody.slice(Math.max(0, mm.index - 6), mm.index);
        /** `props.` 前缀是合法来源 */
        if (/props\.$/.test(before)) continue;
        /** `pan?.` / `result.` 之类成员访问不算自由变量 */
        if (/[.?:]$/.test(before.trimEnd())) continue;
        return true;
      }
      return false;
    });
    /** 明确点名这几个真出过事的，断言必须为空 */
    expect(leaked.filter((n) => ['panDead', 'drawerPan', 'sourcesOpen', 'panResult', 'panKw'].includes(n)))
      .toEqual([]);
  });

  it('抽屉的 deadIds 通过 pan 对象传入（本次修复的具体形态）', () => {
    expect(drawer!.body).toContain('deadIds={props.pan.deadIds}');
    expect(drawer!.body).not.toContain('deadIds={panDead}');
  });
});
