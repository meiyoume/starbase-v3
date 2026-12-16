/**
 * **v4.2.5 回归测试**：三条真机修复 + 一键搜字幕 + 双击奇偶。
 *
 * 纯本地：不联网、不开窗。DNS 兜底全部注入假实现。
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  isBlockedAddress, makeBypassLookup, resetXunleiDnsCache, xunleiLangLabel,
} from '../src/main/subtitle/xunlei';
import { decideEngine } from '../src/shared/fx-settings';
import { makeRelevanceTarget } from '../src/main/subtitle/service';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

describe('v4.2.5 ① 进度条：悬停不跳 + 单击/拖动只发 1 次 seek', () => {
  it('LiveProgressStrip 喂给 ProgressBar 的是真实进度 shown，不是 preview', () => {
    const src = codeOnly(read('src/renderer/app/LiveProgressStrip.tsx'));
    expect(src).toContain('positionSec={shown}');
    expect(src).not.toContain('positionSec={pos}');
    /** 预览时间仍然只写给左下角读数 */
    expect(src).toContain('fmtClock(pos)');
  });

  it('ProgressBar 只认左键，且松手后的 click 被吞掉', () => {
    const src = codeOnly(read('src/renderer/app/ProgressBar.tsx'));
    expect(src).toContain('if (e.button !== 0) return;');
    expect(src).toContain('suppressClickRef.current');
    expect(src).toContain('suppressTimer.current');
    /** onClick 里必须先消费 suppress 标记，再判断 dragging */
    const onClick = src.slice(src.indexOf('const onClick'), src.indexOf('const onKeyDown'));
    expect(onClick).toContain('if (suppressClickRef.current)');
    expect(onClick.indexOf('suppressClickRef.current')).toBeLessThan(onClick.indexOf('draggingRef.current'));
  });

  it('HUD 进度条同样只认左键并去重', () => {
    const src = codeOnly(read('src/renderer/hud/Hud.tsx'));
    expect(src).toContain('if (e.button !== 0) return;');
    expect(src).toContain('suppressClick.current');
  });
});

describe('v4.2.5 ② 迅雷：hosts 0.0.0.0 绕过 + 中文字幕识别', () => {
  it('屏蔽/回环地址判定', () => {
    expect(isBlockedAddress('0.0.0.0')).toBe(true);
    expect(isBlockedAddress('127.0.0.1')).toBe(true);
    expect(isBlockedAddress('127.8.9.10')).toBe(true);
    expect(isBlockedAddress('::1')).toBe(true);
    expect(isBlockedAddress('::')).toBe(true);
    expect(isBlockedAddress('::ffff:0.0.0.0')).toBe(true);
    expect(isBlockedAddress('')).toBe(true);
    expect(isBlockedAddress('183.192.205.143')).toBe(false);
    expect(isBlockedAddress('2408:8000::1')).toBe(false);
  });

  it('系统解析返回 0.0.0.0 时改走 c-ares 的 resolve4', async () => {
    resetXunleiDnsCache();
    const lookup = (_h: string, _o: unknown, cb: (e: null, a: { address: string }[]) => void): void => {
      cb(null, [{ address: '0.0.0.0' }, { address: '127.0.0.1' }]);
    };
    const resolve4 = async (): Promise<string[]> => ['183.192.205.143'];
    const fn = makeBypassLookup(lookup as never, resolve4);
    const got = await new Promise<{ err: unknown; addr: string }>((resolve) => {
      fn('api-shoulei-ssl.xunlei.com', { all: false }, (err: unknown, addr: string | { address: string }[]) => {
        resolve({ err, addr: String(addr) });
      });
    });
    expect(got.err).toBeNull();
    expect(got.addr).toBe('183.192.205.143');
  });

  it('系统 DNS 也返回无效地址时用公共 DNS 兜底', async () => {
    resetXunleiDnsCache();
    const lookup = (_h: string, _o: unknown, cb: (e: null, a: { address: string }[]) => void): void => {
      cb(null, [{ address: '0.0.0.0' }]);
    };
    const resolve4 = async (): Promise<string[]> => [];
    const pub = async (): Promise<string[]> => ['119.29.29.29'];
    const fn = makeBypassLookup(lookup as never, resolve4, pub);
    const got = await new Promise<{ err: unknown; addr: string }>((resolve) => {
      fn('api-shoulei-ssl.xunlei.com', { all: false }, (err: unknown, addr: string | { address: string }[]) => {
        resolve({ err, addr: String(addr) });
      });
    });
    expect(got.err).toBeNull();
    expect(got.addr).toBe('119.29.29.29');
  });

  it('languages 为空时从 simple_name / 文件名识别中文', () => {
    expect(xunleiLangLabel([], 'x.ass', '简体[ASS]流浪地球2')).toBe('简体');
    expect(xunleiLangLabel(undefined, '流浪地球2.中英字幕.srt')).toBe('双语');
    expect(xunleiLangLabel([], 'The.Wandering.Earth.II.chs.srt')).toBe('简体');
    expect(xunleiLangLabel([], 'The.Wandering.Earth.II.cht.srt')).toBe('繁体');
    /** 文件名含汉字但无语言标记 → 按中文字幕处理，不再一律「未知」被杀 */
    expect(xunleiLangLabel([], '流浪地球2.ass')).toBe('简体');
    expect(xunleiLangLabel([], 'movie.eng.srt')).toBe('英文');
  });

  it('中文冒号副标题拆开后主标题也进入核心词', () => {
    const t = makeRelevanceTarget('戴高乐之战：我写下你的名字');
    expect(t.cjkWords || []).toContain('戴高乐之战');
    expect(t.fullTitles || []).toContain('戴高乐之战');
  });

  it('字幕搜索跨域并发（迅雷链与 IMDb 链同时启动）', () => {
    const src = codeOnly(read('src/main/subtitle/service.ts'));
    const imdbAt = src.indexOf('const imdbP = (async');
    const xunleiAt = src.indexOf('let xunleiEntries');
    const awaitAt = src.indexOf('await Promise.all([imdbP, kwP])');
    expect(imdbAt).toBeGreaterThan(0);
    expect(xunleiAt).toBeGreaterThan(0);
    expect(awaitAt).toBeGreaterThan(xunleiAt);
    /** imdb 任务在迅雷循环之前创建 = 同时开跑 */
    expect(imdbAt).toBeLessThan(xunleiAt);
  });

  it('窗口态打开抽屉即自动搜、全屏按钮改成一键搜', () => {
    const panel = codeOnly(read('src/renderer/app/SubtitlePanel.tsx'));
    expect(panel).toContain('autoSearched');
    expect(panel).toContain('void runSearch()');
    const hud = read('src/renderer/hud/Hud.tsx');
    expect(hud).toContain('🔍 一键搜字幕');
    expect(hud).toContain('setSubSearchOpen(true)');
  });
});

describe('v4.2.5 ③ 补帧：adaptive + cpu-mci 锁 2×，熔断不再死循环', () => {
  it('独显机 adaptive + cpu-mci 目标 2×（48fps），不是 60', () => {
    const d = decideEngine({
      mode: 'adaptive', prefer: 'cpu-mci', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: 0, hasVs: true,
    });
    expect(d.engine).toBe('cpu-mci');
    expect(d.targetFps).toBe(48);
  });

  it('rife 引擎的 adaptive 仍按独显 60 帧口径', () => {
    const d = decideEngine({
      mode: 'adaptive', prefer: 'rife', tier: 'discrete',
      sourceFps: 24, width: 1920, height: 1080, drops: 0, hasRife: true,
    });
    expect(d.engine).toBe('rife');
    expect(d.targetFps).toBe(60);
  });

  it('熔断退 adaptive 时同步把引擎改成 gpu-smooth', () => {
    const src = read('src/main/ipc.ts');
    expect(src).toContain("fx?.set({ smoothMotion: 'adaptive', engine: 'gpu-smooth' })");
    expect(src).toContain("applyFxProps({ smoothMotion: 'adaptive', engine: 'gpu-smooth' })");
  });

  it('diff 以真实已写入属性为基线（连点不漏 vf）', () => {
    const src = codeOnly(read('src/main/ipc.ts'));
    expect(src).toContain('lastAppliedProps');
    expect(src).toContain('const baseline = this.lastAppliedProps ?? prevProps;');
  });

  it('RIFE 爬坡期丢帧不误触熔断', () => {
    const src = read('src/main/ipc.ts');
    expect(src).toContain("'estimated-vf-fps'");
    expect(src).toContain('outFps < le.targetFps * 0.92');
  });

  it('MVTools 脚本：读 rife-config 的 srcFps、线程封顶 6、Spline36', () => {
    const vpy = read('assets/vs/starbase_mvtools.vpy');
    expect(vpy).toContain("_jc.get('srcFps')");
    expect(vpy).toContain('min(6, max(2, (os.cpu_count() or 8) // 3))');
    expect(vpy).toContain('core.resize.Spline36(src');
    const code = vpy.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    expect(code).not.toContain('resize.Bilinear(');
  });
});

describe('v4.2.5 ④ 单击/双击与 HUD 加载', () => {
  it('双击落回手势起始态（慢速 HUD 输入也不暂停）', () => {
    const src = read('src/main/stage/stage-coordinator.ts');
    /** v4.2.5 定稿：起点由串行链里的 toggle 返回值反推，不读 paused 缓存 */
    expect(src).toContain('this.gestureFlips += 1');
    expect(src).toContain('const needFlip = flips > 0 && (flips % 2) === 1');
    expect(src).toContain('this.lastTogglePaused = r');
  });

  it('HUD 走 star:// 协议加载（file:// 挡 ES module）', () => {
    const src = read('src/main/stage/hud-window.ts');
    expect(src).toContain("`${APP_SCHEME}://hud/hud/index.html`");
    expect(src).not.toContain("loadFile(join(this.opts.rendererDir, 'hud', 'index.html'))");
  });

  it('AppUserModelId 固定为 com.meiyoume.starbase.v3', () => {
    const src = read('src/main/main.ts');
    expect(src).toContain("app.setAppUserModelId('com.meiyoume.starbase.v3')");
  });
});
