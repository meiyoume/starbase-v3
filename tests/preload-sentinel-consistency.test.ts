/**
 * L1 单测：**成品验收脚本探测的 preload 哨兵必须真实存在**。
 *
 * 真机事故（v3.1.1 打包验收）：
 * `verify-packaged.cjs` 探 `window.__SBX_PRELOAD__` / `window.__sbxDblclickBound`，
 * 但 `src/preload/cctv-preload.ts` **从来没有写过这两个名字** ——
 * 于是 `preloadOk` 恒为 false，断言只能靠 `iso.hasVideo` 兜底。
 * 央视在限播时段页面上没有 `<video>`，就直接误判成「preload 未随包加载」。
 *
 * 这类"验收脚本探命名不存在的哨兵"的错，tsc 抓不到、单测不写就永远静默失效。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

describe('成品验收的 preload 哨兵与源码一致', () => {
  const preload = read('src/preload/cctv-preload.ts');
  const verifier = read('tools/verify-packaged.cjs');

  it('preload 真的写了 __sbxFlashKilled 哨兵', () => {
    expect(preload).toContain('__sbxFlashKilled');
  });

  it('验收脚本探的就是这个哨兵（不是不存在的旧哨兵）', () => {
    /** 只看**求值表达式**：注释里会提到旧名字作历史说明，不算 */
    const at = verifier.indexOf('preloadOk = await cctv.eval(');
    expect(at).toBeGreaterThan(-1);
    const expr = verifier.slice(at, at + 400);
    expect(expr).toContain('__sbxFlashKilled');
    expect(expr).not.toContain('__SBX_PRELOAD__');
    expect(expr).not.toContain('__sbxDblclickBound');
  });

  it('哨兵判定带 Flash 伪装兜底（限播时段无 video 也能证明 preload 执行过）', () => {
    const at = verifier.indexOf('preloadOk = await cctv.eval(');
    expect(at).toBeGreaterThan(-1);
    const block = verifier.slice(at, at + 400);
    expect(block).toContain('isFlashPlayer');
  });
});
