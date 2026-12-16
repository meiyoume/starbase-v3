/**
 * **v4.2.1 回归测试**（真机手测 v4.2.0 暴露的三类问题）。
 *
 * 覆盖 brief 第四节的六项硬断言：
 *  ① `decodeHtmlEntities` 解码 `&#39;` / `&amp;` / 十六进制实体；
 *  ② `snapshot()` 绝不把 `http://127.0.0.1:...` 或 `file:///` 当 `title`；
 *  ③ `parseSuggest` 保留 `originalTitle`；中英/中法混排片名能正确抽出外文名；
 *  ④ `FX_SCHEMA_VERSION = 5` 把 v4 脏配置重置为全关；
 *  ⑤ `posterBytes` 异步读写二进制、`DiscoverPage` 不再发 `discover:posters`；
 *  ⑥ `main.ts` `reveal()` 不调 `detectRifeGpuId()`、不挂 2 秒 HUD 定时器。
 *
 * 全部是**静态/纯函数**断言，0 外网、0 窗口、0 副作用。
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { decodeHtmlEntities } from '../src/shared/html-entities';
import { FX_SCHEMA_VERSION, DEFAULT_FX_SETTINGS } from '../src/shared/types';
import { migrateFxFromDisk } from '../src/shared/fx-settings';
import { parseSuggest } from '../src/main/discover/types';
import {
  cleanKeyword, extractLatinTitle, hasCjk, resolveEnglishName, splitQueryYear,
} from '../src/main/subtitle/service';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 剔掉注释，避免"注释里提到旧实现"被误判 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/* ============================================================
   ① HTML 实体解码
   ============================================================ */

describe('v4.2.1 ①：decodeHtmlEntities', () => {
  it('十进制实体：&#39; → 撇号（J&#39;écris → J\'écris）', () => {
    expect(decodeHtmlEntities('J&#39;écris ton nom')).toBe("J'écris ton nom");
    expect(decodeHtmlEntities('Bataille De Gaulle J&#039;écris')).toBe("Bataille De Gaulle J'écris");
  });

  it('命名实体：&amp; &quot; &lt; &gt; &apos;', () => {
    expect(decodeHtmlEntities('Tom &amp; Jerry')).toBe('Tom & Jerry');
    expect(decodeHtmlEntities('&quot;沙丘&quot;')).toBe('"沙丘"');
    expect(decodeHtmlEntities('a &lt; b &gt; c')).toBe('a < b > c');
    expect(decodeHtmlEntities('it&apos;s')).toBe("it's");
  });

  it('十六进制实体：&#x27; / &#x4E2D;', () => {
    expect(decodeHtmlEntities('J&#x27;ecris')).toBe("J'ecris");
    expect(decodeHtmlEntities('&#x4E2D;&#x6587;')).toBe('中文');
  });

  it('双层转义（&amp;#39;）解两轮', () => {
    expect(decodeHtmlEntities('J&amp;#39;écris')).toBe("J'écris");
  });

  it('非法/越界实体原样保留，不抛异常', () => {
    expect(decodeHtmlEntities('&#0;')).toBe('&#0;');
    expect(decodeHtmlEntities('&#99999999;')).toBe('&#99999999;');
    expect(decodeHtmlEntities('&#xD800;')).toBe('&#xD800;');
    expect(decodeHtmlEntities('&notarealentity;')).toBe('&notarealentity;');
    expect(decodeHtmlEntities('')).toBe('');
  });

  it('replacement char (&#65533;) 也解出来，不残留', () => {
    expect(decodeHtmlEntities('a&#65533;b')).toBe('a\uFFFDb');
  });
});

/* ============================================================
   ② snapshot() 绝不把流地址当 title
   ============================================================ */

describe('v4.2.1 ②：displayTitleOf 过滤流地址', () => {
  /**
   * ⚠ 这两条**必须读原文**，不能用 `codeOnly`：
   * 目标就是正则字面量 `:\/\/`，而 `codeOnly` 会把里面的 `//` 当行注释剥掉。
   */
  const ipcRaw = read('src/main/ipc.ts');
  const engRaw = read('src/main/stage/mpv-engine.ts');
  const ipc = codeOnly(ipcRaw);

  it('ipc.ts 有 displayTitleOf，且正则拒掉任何 scheme://', () => {
    expect(ipc).toContain('export function displayTitleOf(');
    /** 源码里是 `if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) continue;` */
    expect(ipcRaw).toContain('^[a-z][a-z0-9+.-]*:\\/\\//i.test(raw)');
  });

  it('snapshot 用 displayTitleOf(meta?.title, mpv.getTitle())', () => {
    expect(ipc).toMatch(/const title = displayTitleOf\(meta\?\.title, this\.mpv\.getTitle\(\)\)/);
  });

  it('mpv-engine：applyProperty("path") 拒收 URL，load() 用 basenameFromUrl', () => {
    expect(engRaw).toContain('export function basenameFromUrl(');
    /** 流地址不许进 titleCache（源码：`if (p && !/^[a-z][a-z0-9+.-]*:\/\//i.test(p))`） */
    expect(engRaw).toContain('^[a-z][a-z0-9+.-]*:\\/\\//i.test(p)');
    expect(codeOnly(engRaw)).toMatch(/this\.titleCache = opts\.title\s*\n\s*\|\| basenameFromUrl\(url\)/);
  });

  it('QuarkPlayMeta 带 title（夸克起播时主进程能给出真实片名）', () => {
    const contract = codeOnly(read('src/shared/ipc-contract.ts'));
    expect(contract).toMatch(/interface QuarkPlayMeta[\s\S]{0,1200}?readonly title: string/);
    expect(codeOnly(read('src/main/quark/service.ts'))).toMatch(/title: c\.title/);
  });
});

/* ============================================================
   ③ parseSuggest 保留 originalTitle + 混排片名提取外文名
   ============================================================ */

describe('v4.2.1 ③：中文片名 → 外文原名', () => {
  /**
   * `parseSuggest` 收的是豆瓣 `j/subject_suggest` 的**顶层数组**
   * （`[{id,title,sub_title,year,img}]`），不是 `{data:{items}}`。
   */
  it('parseSuggest 保留 sub_title 里的 originalTitle（并解码实体）', () => {
    const raw = [{
      id: '35674355',
      title: '流浪地球2',
      sub_title: 'The Wandering Earth II / 流浪地球2',
      year: '2023',
      img: 'https://img1.doubanio.com/x.jpg',
    }];
    const list = parseSuggest(raw);
    expect(list.length).toBe(1);
    expect(list[0]!.title).toBe('流浪地球2');
    expect(list[0]!.originalTitle).toBe('The Wandering Earth II');
  });

  it('parseSuggest 解码 sub_title 里的 &#39;（法语片名）', () => {
    const raw = [{
      id: '1',
      title: '戴高乐之战',
      sub_title: 'La Bataille De Gaulle J&#39;écris ton nom',
      year: '2024',
      img: '',
    }];
    expect(parseSuggest(raw)[0]!.originalTitle).toBe("La Bataille De Gaulle J'écris ton nom");
  });

  it('sub_title 与 title 相同 → 不写 originalTitle（避免污染）', () => {
    const raw = [{ id: '2', title: '肖申克的救赎', sub_title: '肖申克的救赎', year: '1994', img: '' }];
    expect(parseSuggest(raw)[0]!.originalTitle).toBeUndefined();
  });

  it('sub_title 只有中文 → 不写 originalTitle', () => {
    const raw = [{ id: '3', title: '霸王别姬', sub_title: '霸王别姬 / 再见我的妾', year: '1993', img: '' }];
    expect(parseSuggest(raw)[0]!.originalTitle).toBeUndefined();
  });

  it('extractLatinTitle：中英混排取外文段（不把两段糊在一起）', () => {
    /** 罗马数字 `II` 是片名的一部分，必须保留（不做技术词剔除） */
    expect(extractLatinTitle('Inside the Wandering Earth II.2024.2160p'))
      .toBe('Inside the Wandering Earth II');
    expect(extractLatinTitle('流浪地球2.The.Wandering.Earth.II.2023.2160p'))
      .toBe('The Wandering Earth II');
    expect(extractLatinTitle("戴高乐之战：我写下你的名字.La Bataille De Gaulle J'écris ton nom"))
      .toBe("La Bataille De Gaulle J'écris ton nom");
  });

  it('extractLatinTitle：纯中文 / 只有技术词 → 空串', () => {
    expect(extractLatinTitle('肖申克的救赎')).toBe('');
    expect(extractLatinTitle('沙丘.2160p.HDR.x265')).toBe('');
    expect(extractLatinTitle('')).toBe('');
  });

  it('resolveEnglishName：混排片名第①级直接抽外文，不查豆瓣', async () => {
    let called = false;
    const r = await resolveEnglishName(async () => { called = true; return null; },
      'Inside the Wandering Earth II.2024.2160p');
    expect(r.query).toBe('Inside the Wandering Earth II');
    expect(r.translated).toBe(true);
    expect(called).toBe(false);
  });

  it('resolveEnglishName：纯中文第②级走豆瓣 originalTitle + year', async () => {
    const r = await resolveEnglishName(async () => ({
      title: '肖申克的救赎', year: '1994', originalTitle: 'The Shawshank Redemption',
    }), '肖申克的救赎');
    expect(r.query).toBe('The Shawshank Redemption');
    expect(r.year).toBe('1994');
    expect(r.translated).toBe(true);
  });

  it('resolveEnglishName：豆瓣没原名 → 退回中文词（第③级，不返回空）', async () => {
    const r = await resolveEnglishName(async () => ({ title: '某部国产片', year: '2021' }), '某部国产片');
    expect(r.query).toBe('某部国产片');
    expect(r.year).toBe('2021');
    expect(r.translated).toBe(false);
  });

  it('cleanKeyword 入口统一解码 HTML 实体（J&#39;écris 不再乱码）', () => {
    expect(cleanKeyword('J&#39;écris ton nom')).toContain("J'écris");
    expect(cleanKeyword('Tom &amp; Jerry')).toContain('Tom & Jerry');
  });
});

/* ============================================================
   ④ FX_SCHEMA_VERSION = 5 强制重置
   ============================================================ */

describe('v4.2.1 ④：FX 配置被测试污染后一次性重置', () => {
  it('FX_SCHEMA_VERSION 与默认值都是 5', () => {
    expect(FX_SCHEMA_VERSION).toBe(5);
    expect(DEFAULT_FX_SETTINGS.schemaVersion).toBe(5);
  });

  it('默认七项严格全关', () => {
    expect(DEFAULT_FX_SETTINGS).toMatchObject({
      smoothMotion: 'off',
      sharpen: 'off',
      scaleQuality: 'eco',
      deband: false,
      colorStyle: 'natural',
      hdrAuto: false,
      fpsOsd: false,
    });
  });

  it('v4 脏配置（上轮 verify 留下的全开）→ 整份重置为全关', () => {
    const dirty = {
      smoothMotion: 'fps60', engine: 'rife', sharpen: 'strong',
      scaleQuality: 'extreme', deband: true, colorStyle: 'warm',
      hdrAuto: true, fpsOsd: true, schemaVersion: 4,
    };
    const m = migrateFxFromDisk(dirty);
    expect(m.migrated).toBe(true);
    expect(m.settings).toMatchObject({
      smoothMotion: 'off',
      sharpen: 'off',
      scaleQuality: 'eco',
      deband: false,
      colorStyle: 'natural',
      hdrAuto: false,
      fpsOsd: false,
      schemaVersion: 5,
    });
  });

  it('v5 合法配置 → 不动（用户自己开的档位不会被反复重置）', () => {
    const cur = { ...DEFAULT_FX_SETTINGS, smoothMotion: 'fps60' as const };
    const m = migrateFxFromDisk(cur);
    expect(m.migrated).toBe(false);
    expect(m.settings.smoothMotion).toBe('fps60');
  });
});

/* ============================================================
   ⑤ 海报链路：异步二进制 + 渲染层只走 star://poster
   ============================================================ */

describe('v4.2.1 ⑤：海报零冗余请求', () => {
  const svc = codeOnly(read('src/main/discover/service.ts'));
  const page = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));

  it('posterBytes 不再借道 base64，磁盘存原始字节', () => {
    expect(svc).toContain('async posterBytes(');
    expect(svc).not.toContain("Buffer.from(m[2]!, 'base64')");
    expect(svc).toContain('poster-bin-v${POSTER_BIN_CACHE_VERSION}');
    expect(svc).toContain('POSTER_BIN_CACHE_VERSION = 3');
  });

  it('读写全异步（fs.promises），主线程不再 readFileSync 读大文本', () => {
    expect(svc).toContain("import { promises as fsp } from 'node:fs';");
    expect(svc).toContain('await fsp.readFile(diskPath)');
    expect(svc).toContain('await fsp.writeFile(tmp, bytes)');
    expect(svc).toContain('await fsp.rename(tmp, diskPath)');
  });

  it('内存 LRU 上限 120 张', () => {
    expect(svc).toContain('POSTER_BIN_MEM_MAX = 120');
    expect(svc).toContain('while (this.posterBinMem.size > POSTER_BIN_MEM_MAX)');
  });

  it('mimeOfImageBytes 按魔数判（缓存命中没有 HTTP 头）', () => {
    expect(svc).toContain('export function mimeOfImageBytes(');
  });

  it('DiscoverPage 运行时不再发 discover:posters，也不再持有 base64 state', () => {
    expect(page).not.toContain("invoke('discover:posters'");
    expect(page).not.toContain('setPosters');
    expect(page).toContain('posterSrc(');
  });

  it('discover:posters IPC 仍保留（单测/历史记录兼容）', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain("handle('discover:posters'");
  });
});

/* ============================================================
   ⑥ 冷启动：零 RIFE 探测 / 零 HUD 抢跑
   ============================================================ */

describe('v4.2.1 ⑥：冷启动 0 阻塞', () => {
  const main = codeOnly(read('src/main/main.ts'));

  it('reveal() 不调 detectRifeGpuId / prepareRifeScript', () => {
    const at = main.indexOf('const reveal = (why: string): void => {');
    expect(at).toBeGreaterThan(-1);
    const body = main.slice(at, at + 2000);
    expect(body).not.toMatch(/detectRifeGpuId\(\)/);
    expect(body).not.toMatch(/prepareRifeScript\(/);
  });

  it('reveal() 里没有 2 秒强建 HUD 的定时器', () => {
    expect(main).not.toContain('const hudTimer = setTimeout(');
    /** HUD 纯按需：只留 ensureHud 这一个入口 */
    expect(main).toContain('const ensureHud = (): Promise<boolean> => {');
  });

  it('夸克/直播让出首屏交互帧（setTimeout 400）', () => {
    const at = main.indexOf('const reveal = (why: string): void => {');
    const body = main.slice(at, at + 2000);
    expect(body).toMatch(/setTimeout\(\(\) => \{[\s\S]{0,700}?quark\?\.start\(\)/);
    expect(body).toContain('}, 400);');
  });

  it('RIFE 严格懒加载 + 可 await：ensureRifeReady 在 setRifeTargetFps 里返回 Promise', () => {
    expect(main).toContain('async function ensureRifeReady(');
    expect(main).toMatch(/setRifeTargetFps: \(fps: number, srcFps\?: number\) => ensureRifeReady\(fps, srcFps\)/);
    /** 下发 vf 前必须 await（applyFxDiff + syncFxForCurrentMediaInner 各合并覆盖 rife 与 cpu-mci） */
    const ipc = read('src/main/ipc.ts');
    expect((ipc.match(/await this\.setRifeTargetFps\?\./g) || []).length).toBeGreaterThanOrEqual(2);
    expect(ipc).toContain("engine.engine === 'rife' || (engine.engine === 'cpu-mci' && engine.targetFps > 0)");
    expect(ipc).toContain("dec.engine === 'rife' || (dec.engine === 'cpu-mci' && dec.targetFps > 0)");
    /** 启动主路径（whenReady 开头到 loadMainWindow）不许出现任何 RIFE 调用 */
    const bootAt = main.indexOf('app.whenReady().then(async () => {');
    const loadAt = main.indexOf('await loadMainWindow(mainWindow);');
    expect(bootAt).toBeGreaterThan(-1);
    expect(loadAt).toBeGreaterThan(bootAt);
    const boot = main.slice(bootAt, loadAt);
    expect(boot).not.toMatch(/detectRifeGpuId\(\)/);
    expect(boot).not.toMatch(/prepareRifeScript\(/);
  });

  it('gpuId 已落盘（>=0）时不再起 python 探测', () => {
    expect(main).toMatch(/persisted >= 0\)\s*\{?\s*rifeGpuId = persisted/);
    expect(main).toMatch(/if \(persisted < 0\) \{[\s\S]{0,300}?detectRifeGpuId\(\)/);
    /** 就绪日志必须带真实 gpu_id（验收断言靠它） */
    expect(main).toContain('RIFE gpu_id=');
  });
});

/* ============================================================
   ⑦ 字幕抽屉 / HUD 菜单
   ============================================================ */

describe('v4.2.1 ⑦：字幕交互链路', () => {
  const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
  const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
  const panel = codeOnly(read('src/renderer/app/SubtitlePanel.tsx'));

  it('PlayerRightPanel 加了 subtitle 档', () => {
    expect(stage).toContain("export type PlayerRightPanel = 'none' | 'episodes' | 'enhance' | 'subtitle';");
  });

  it('窗口态字幕按钮开原生抽屉（不再走 HUD）', () => {
    expect(stage).toMatch(/if \(props\.fullscreen\) \{[\s\S]{0,120}?toggleMenu\('subtitle'/);
    expect(stage).toContain("props.onSetRightPanel('subtitle')");
    expect(stage).toContain('data-panel="subtitle"');
  });

  it('字幕抽屉四段结构齐全', () => {
    expect(panel).toContain('data-role="sub-panel-tracks"');
    expect(panel).toContain('data-role="sub-panel-search"');
    expect(panel).toContain('data-role="sub-panel-results"');
    expect(panel).toContain('data-role="sub-panel-delay"');
  });

  it('输入框可聚焦、回车即搜、按钮不折行', () => {
    expect(panel).toContain('data-role="sub-panel-input"');
    expect(panel).toMatch(/onKeyDown=\{\(e\) => \{[\s\S]{0,200}?e\.key === 'Enter'[\s\S]{0,80}?!e\.nativeEvent\.isComposing/);
    expect(panel).toContain("whiteSpace: 'nowrap'");
  });

  it('结果行带语言徽章 / 格式 / 来源 + 一键加载', () => {
    expect(panel).toContain('LANG_TONE');
    expect(panel).toContain('data-role="sub-panel-load"');
    expect(panel).toContain('c.source');
  });

  it('降级说明必须显示（fallbackNote）', () => {
    expect(panel).toContain('r.fallbackNote');
    expect(hud).toContain('r.fallbackNote');
  });

  it('HUD 字幕菜单 360 宽 + 按钮 nowrap', () => {
    expect(hud).toContain("menu === 'subtitle'");
    expect(hud).toContain('width: 360, minWidth: 360');
    expect(hud).toMatch(/data-role="sub-pick-local"[\s\S]{0,260}?whiteSpace: 'nowrap'/);
  });

  it('HUD 输入框聚焦 → 临时 setFocusable(true)，失焦/提交/关菜单 → false', () => {
    expect(hud).toMatch(/data-role="sub-search-input"[\s\S]{0,2600}?hudTypingFocus\(true\)/);
    expect(hud).toContain('hudTypingFocus(false)');
    /** 主进程侧真的 setFocusable + 恢复 */
    const hw = codeOnly(read('src/main/stage/hud-window.ts'));
    expect(hw).toContain('setTypingFocusable(on: boolean): boolean');
    expect(hw).toContain('this.win.setFocusable(!!on)');
    expect(hw).toContain('setNoActivate(hwnd, false)');
    expect(hw).toContain('setNoActivate(hwnd, true)');
  });

  it('关菜单/卸载都会把 HUD 可聚焦态收回去（不留抢焦点残留）', () => {
    expect(hud).toMatch(/if \(menu !== 'subtitle'\) \{[\s\S]{0,220}?hudTypingFocus\(false\)/);
    expect(hud).toMatch(/useEffect\(\(\) => \(\) => \{ void window\.hud\.hudTypingFocus\(false\)/);
  });
});

/* ============================================================
   ⑧ 零 PowerShell / 零 HWND_TOPMOST 红线
   ============================================================ */

describe('v4.2.1 ⑧：项目红线', () => {
  it('src/ 内没有**真的调用** PowerShell（注释里提旧实现是允许的）', () => {
    const files = [
      'src/main/main.ts', 'src/main/ipc.ts', 'src/main/stage/hud-window.ts',
      'src/main/win32/native-window.ts', 'src/main/discover/service.ts',
      'src/renderer/app/SubtitlePanel.tsx', 'src/renderer/app/PlayerStage.tsx',
      'src/renderer/hud/Hud.tsx',
    ];
    for (const f of files) {
      const s = codeOnly(read(f));
      /** 真调用只有几种形态：spawn/exec/execFile 一个 powershell/pwsh 可执行文件 */
      expect(s).not.toMatch(/(?:spawn|exec|execFile|execFileSync|spawnSync)\(\s*['"`][^'"`]*(?:powershell|pwsh)/i);
    }
  });

  it('没有真的用 HWND_TOPMOST（-1 常量不得出现在 SetWindowPos 的入参里）', () => {
    for (const f of ['src/main/main.ts', 'src/main/stage/hud-window.ts', 'src/main/win32/native-window.ts']) {
      const s = codeOnly(read(f));
      expect(s).not.toMatch(/HWND_TOPMOST\s*[,)]/);
      expect(s).not.toMatch(/SetWindowPos\([^)]*-\s*1\s*,/);
    }
  });

  it('splitQueryYear / hasCjk 基本行为不变（回归护栏）', () => {
    expect(splitQueryYear('沙丘 2021')).toEqual({ query: '沙丘', year: '2021' });
    expect(splitQueryYear('Dune.2021.2160p').year).toBe('2021');
    expect(hasCjk('肖申克')).toBe(true);
    expect(hasCjk('The Shawshank Redemption')).toBe(false);
  });
});
