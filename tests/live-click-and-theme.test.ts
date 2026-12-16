/**
 * L1 单测：**直播「点击即播」的完整链路 + 默认影院暗黑主题**。
 *
 * 这一组对应两条真实反馈：
 *
 *  ① **「直播现在直接点不动 / 播放不了」**
 *     两个真根因（都不是"点击没绑定"）：
 *       a) `.stage-surface { position: relative }` 写在 `@tailwind utilities` 之后，
 *          同优先级覆盖了 `.absolute`，`inset-0` 随即失效 →
 *          舞台高度恒为 0 → 渲染层量不出可信矩形 → 主进程只能拿**猜的**盒子摆视图。
 *       b) `afterLiveStarted()` 把 `getGeometry().videoDip`（无有效量测时返回
 *          `safeVideoDip()` 那个猜的盒子）喂回 `setVideoRect`，把猜测**洗成了真实量测**
 *          （`videoRectValid` 变 true），之后所有几何校验全部失效。
 *
 *  ② **「默认界面依然难看」**
 *     默认必须是深邃影院暗黑，且粘贴框提示必须是 Windows 的 `Ctrl+V`（不是 `⌘V`）。
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');

function read(rel: string): string {
  return readSourceCluster(rel);
}

function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => { const t = l.trim(); return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
    .join('\n');
}

/* ============================================================
   ① 舞台高度：`position` 冲突是这个 bug 的核心
   ============================================================ */

describe('舞台 DOM 必须真的撑开（否则几何链路整条失效）', () => {
  const css = read('src/renderer/styles.css');

  it('`.stage-surface` 里**不许**出现 position 声明（会和 .absolute 打架）', () => {
    const at = css.indexOf('.stage-surface');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    /**
     * 这是整个 bug 的根：本文件排在 `@tailwind utilities` 之后，
     * 同优先级下 `.stage-surface { position: relative }` 会覆盖 `.absolute`，
     * 于是 `inset-0` 完全失效、元素高度塌成 0。
     */
    expect(block).not.toMatch(/position\s*:/);
  });

  it('舞台元素同时带 `.absolute` 与 `.inset-0`（高度由父容器撑开）', () => {
    const live = read('src/renderer/app/LivePage.tsx');
    expect(live).toMatch(/id="liveVideoStage"[^>]*className="[^"]*absolute[^"]*inset-0/);
    const player = read('src/renderer/app/PlayerStage.tsx');
    expect(player).toMatch(/stage-surface absolute inset-0/);
  });

  it('舞台的父容器是 flex-1 + min-h-0（高度真的能分到）', () => {
    const live = read('src/renderer/app/LivePage.tsx');
    expect(live).toMatch(/stage-frame relative min-h-0 flex-1/);
  });

  it('CSS 里不再有任何 `.absolute` 会被覆盖的 position 声明（防复吸）', () => {
    // 只有 .stage-surface 这条曾经出问题；确认它现在干净
    const matches = [...css.matchAll(/\.([\w-]+)\s*\{[^}]*position\s*:[^}]*\}/g)];
    const names = matches.map((m) => m[1]);
    // stage-surface 不能出现
    expect(names).not.toContain('stage-surface');
  });
});

/* ============================================================
   ② 不能把"猜的矩形"洗成真实量测
   ============================================================ */

describe('几何：猜测的矩形不许污染真实量测', () => {
  const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('ipc.ts 里不再有 setVideoRect(getGeometry().videoDip) 这种自污染写法', () => {
    /**
     * `getGeometry()` 在没量过时返回 `safeVideoDip()`（猜的盒子）。
     * 把它喂回 `setVideoRect` 会让 `videoRectValid=true`，
     * 之后 `applyEmbedBounds()` 就再也不 hideView 了 —— 整条防护失效。
     */
    expect(ipc).not.toMatch(/setVideoRect\(stage\.getGeometry\(\)\.videoDip\)/);
    expect(ipc).not.toMatch(/setVideoRect\(\s*stage\.layoutSnapshot/);
  });

  it('协调器提供 relayoutActive()（只重摆，不重报矩形）', () => {
    expect(stage).toMatch(/async relayoutActive\(\)/);
    const at = stage.indexOf('async relayoutActive');
    const body = stage.slice(at, at + 800);
    // 里面不许出现 setVideoRect
    expect(body).not.toMatch(/setVideoRect\(/);
    expect(body).toMatch(/applyEmbedBounds\(\)/);
  });

  it('起播后用 relayoutActive 而不是 setVideoRect', () => {
    expect(ipc).toMatch(/afterLiveStarted[\s\S]{0,400}relayoutActive/);
    // 三处起播（mpv:load / playPrepared / live:playChannel）都走它
    const hits = (ipc.match(/relayoutActive\(\)/g) ?? []).length;
    expect(hits).toBeGreaterThanOrEqual(2);
  });

  it('hasValidVideoRect() 可查（起播前置检查/诊断）', () => {
    expect(stage).toMatch(/hasValidVideoRect\(\)/);
  });
});

/* ============================================================
   ③ 点击必须有即时反馈 + 错误必弹
   ============================================================ */

describe('点击频道：立刻反馈 + 上报矩形 + 错误必弹', () => {
  const live = read('src/renderer/app/LivePage.tsx');
  const code = codeOnly(live);

  it('点击后立刻置 pendingChannel（卡片高亮 + 底栏文案 + 转圈）', () => {
    expect(code).toMatch(/setPendingChannel\(ch\.id\)/);
    // 底栏在 pending 时显示"正在连接 …"
    expect(live).toContain('正在连接');
    // 卡片序号位换成转圈
    expect(code).toMatch(/isPending \? <span className="stage-spinner stage-spinner--sm" \/>/);
    // 卡片选中态包含 pending
    expect(code).toMatch(/data-active=\{isPlaying \|\| isPending\}/);
    expect(code).toMatch(/const isPending = pendingChannel === c\.id;/);
  });

  it('起播前先上报舞台矩形（点击那一刻 DOM 一定已排版）', () => {
    const at = code.indexOf('const play = useCallback');
    const body = code.slice(at, at + 2000);
    const reportAt = body.indexOf("invoke('stage:setVideoRect'");
    const playAt = body.indexOf("invoke('live:playChannel'");
    expect(reportAt).toBeGreaterThan(-1);
    expect(playAt).toBeGreaterThan(reportAt);
    expect(body).toMatch(/getBoundingClientRect\(\)/);
  });

  it('起播失败必须弹 toast（带频道名），绝不静默', () => {
    const at = code.indexOf('const play = useCallback');
    const body = code.slice(at, at + 2000);
    expect(body).toMatch(/if \(!r\.ok\)[\s\S]{0,300}onToast\(/);
    expect(body).toMatch(/打不开|起播失败/);
    // catch 分支也要弹
    expect(body).toMatch(/catch \(e\)[\s\S]{0,300}onToast\(/);
  });

  it('主进程侧失败会同时写日志 + 推 evt:error', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    const at = ipc.indexOf('async playLiveChannel(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 1800);
    expect(body).toMatch(/rlog\('live'/);
    expect(body).toMatch(/evt:error/);
    expect(body).toMatch(/起播失败/);
  });

  it('连接中的空态有转圈 + 两行文案（不是干等）', () => {
    const at = code.indexOf('!active ?');
    const body = code.slice(at, at + 1400);
    expect(body).toMatch(/pendingChannel \|\| busy/);
    expect(body).toMatch(/stage-spinner/);
    expect(body).toMatch(/正在加载频道页面/);
  });
});

/* ============================================================
   ④ 默认影院暗黑主题 + Windows 快捷键文案
   ============================================================ */

describe('默认白天白（浅色），深色可选', () => {
  it('App 的 theme 初值是 light', () => {
    const src = codeOnly(read('src/renderer/app/App.tsx'));
    expect(src).toMatch(/useState<ThemeMode>\('light'\)/);
    // 用户明确要求默认白天白，不许回退成 dark
    expect(src).not.toMatch(/useState<ThemeMode>\('dark'\)/);
  });

  it('首帧脚本缺省也是 light（浅色窗口不会闪一帧深色）', () => {
    const src = codeOnly(read('src/renderer/app/main.tsx'));
    expect(src).toMatch(/saved === 'dark' \? 'dark' : 'light'/);
  });

  it('深色色板与产品要求的影院配色一致（放在 data-theme=dark 块里）', () => {
    const css = read('src/renderer/styles.css');
    /**
     * 深色现在在 `html[data-theme='dark']` 里（浅色才占 `:root`），
     * 所以必须从那个块里取词。
     */
    const at = css.indexOf("html[data-theme='dark'] {");
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('\n}', at));
    const token = (n: string): string => {
      const m = new RegExp(`--${n}\\s*:\\s*([^;]+);`).exec(block);
      expect(m, `深色块缺 --${n}`).toBeTruthy();
      return m![1]!.trim().toLowerCase();
    };
    expect(token('bg')).toBe('#121317');
    expect(token('side')).toBe('#0e0f12');
    expect(token('bg-soft')).toBe('#1b1d23');
    expect(token('hover')).toBe('#1d2026');
    expect(token('text')).toBe('#eef0f4');
    expect(token('text-2')).toBe('#a7adba');
    expect(token('accent')).toBe('#5b84ff');
    // 分割线必须是极淡的冷灰（不是死黑）
    expect(token('line')).toBe('#23262d');
  });

  it('主按钮是明快蓝（不是死黑/死白实心块，也不是渐变）', () => {
    const css = read('src/renderer/styles.css');
    const at = css.indexOf('.btn-primary {');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, css.indexOf('}', at));
    expect(block).toMatch(/background:\s*var\(--accent\)/);
    // 深色下只加深阴影，不换底色
    expect(css).toMatch(/html\[data-theme='dark'\] \.btn-primary/);
    // 浅色下绝不许再退回"纯黑填充"
    expect(css).not.toMatch(/html\[data-theme='light'\] \.btn-primary\s*\{[^}]*var\(--ink-strong\)/);
  });

  it('粘贴框提示是 Ctrl+K（v3.4.0 命令栏快捷键），全仓不再有 ⌘V', () => {
    /** v3.4.0：命令栏从「Ctrl+V 提示」升级为「Ctrl K 快捷键徽章」 */
    const cmd = read('src/renderer/app/CmdBar.tsx');
    expect(cmd).toContain('Ctrl K');
    const app = read('src/renderer/app/App.tsx');
    /** 全局热键在本层注册（输入框里也要生效，所以不能放在 CmdBar 内部） */
    expect(app).toMatch(/e\.ctrlKey \|\| e\.metaKey/);
    expect(app).not.toContain('⌘V');
    // 全渲染层扫一遍
    const fsMod = require('node:fs') as typeof import('node:fs');
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const n of fsMod.readdirSync(dir)) {
        const p = join(dir, n);
        if (fsMod.statSync(p).isDirectory()) out.push(...walk(p));
        else if (/\.(tsx|ts|css|html)$/.test(n)) out.push(p);
      }
      return out;
    };
    for (const f of walk(join(ROOT, 'src', 'renderer'))) {
      expect(readFileSync(f, 'utf8'), `${f} 里还有 ⌘`).not.toContain('⌘');
    }
  });
});

/* ============================================================
   ⑤ 夸克播放的无缝影院壳子
   ============================================================ */

describe('夸克播放：统一影院壳子 + 无闪烁过渡 + 返回不断层', () => {
  const player = read('src/renderer/app/PlayerStage.tsx');
  const code = codeOnly(player);

  it('顶部有「返回网盘」+ 片名 + 状态徽章（不再一进去就只剩一块黑）', () => {
    expect(player).toContain('返回网盘');
    expect(code).toMatch(/onClick=\{\(\) => props\.onBack\?\.\(\)\}/);
    // 缓冲中 / 档位徽章
    expect(player).toContain('缓冲中');
    expect(code).toMatch(/localQualityLabel/);
  });

  it('首帧前显示居中文案加载态（避免原生黑窗突兀闪跳）', () => {
    /**
     * 直接定位"居中加载态"那一块（顶部信息条里也有一个小 spinner，
     * 所以要找 `pointer-events-none absolute inset-0 grid place-items-center` 那个，
     * 而不是第一个 spinner）。
     */
    const spinAt = code.indexOf('pointer-events-none absolute inset-0 grid place-items-center');
    expect(spinAt).toBeGreaterThan(-1);
    // 门控就在它上面几十个字符处
    const before = code.slice(Math.max(0, spinAt - 200), spinAt);
    expect(before).toMatch(/!ready \? \(/);
    const block = code.slice(spinAt, spinAt + 1200);
    expect(block).toMatch(/stageHint\(/);
    // ready 才收掉
    expect(code).toMatch(/const ready = !!state\?\.ready/);
  });

  it('加载文案分阶段（解析直链 → 缓冲首帧），不是干等', () => {
    expect(player).toMatch(/正在解析夸克原画直链/);
    expect(player).toMatch(/原画直链已就绪，等待首帧/);
  });

  it('选集抽屉在壳子内部（与直播右栏同材质），可一键收起', () => {
    /** v3.7.1：右侧栏改成互斥态 `rightPanel`，选集占用 `episodes` 那一格 */
    expect(code).toMatch(/const showRail = panel === 'episodes'/);
    expect(player).toContain('选集');
    expect(code).toMatch(/onSetRightPanel\('none'\)/);
  });

  it('返回网盘：停播 + 清缓存 + 退全屏，且不重置网盘浏览位置', () => {
    const app = codeOnly(read('src/renderer/app/App.tsx'));
    const at = app.indexOf('const backToQuark');
    expect(at).toBeGreaterThan(-1);
    /**
     * 用**函数边界**取体（`}, [])` 之后就是下一个声明），
     * 而不是猜一个字符长度 —— 长度切法会把相邻的 `playLocal`（里面确实有 setNav）
     * 一起算进来，误报成"返回时切了 nav"。
     */
    const body = app.slice(at, app.indexOf('}, []);', at) + 8);
    expect(body).toMatch(/invoke\('mpv:stop'\)/);
    expect(body).toMatch(/invoke\('quark:cleanLocal'\)/);
    expect(body).toMatch(/setPlaying\(false\)/);
    /**
     * 关键：**不许把用户送回根目录**。
     * 不切 nav（本来就还在 quark 页，只是 playing=false），
     * 也**不重置**网盘浏览位置 —— 位置由 QuarkPage 的 sessionStorage 自己保住。
     */
    expect(body).not.toMatch(/setNav\(/);
    expect(body).not.toMatch(/sessionStorage\.clear/);
  });

  it('QuarkPage 用 sessionStorage 记住目录，返回时不踢回根目录', () => {
    const q = codeOnly(read('src/renderer/app/QuarkPage.tsx'));
    expect(q).toMatch(/starbase\.quark\.lastDir/);
    expect(q).toMatch(/sessionStorage\.getItem/);
    expect(q).toMatch(/sessionStorage\.setItem/);
    /**
     * 「上次目录已被删 → 退回根目录」这条兜底仍然要在。
     * （现在登录失效会走 onError 带「立即扫码登录」，所以用更宽的窗口找 root 兜底）
     */
    expect(q).toMatch(/startFid !== '0'[\s\S]{0,700}quark:list', '0'/);
  });

  it('App 不再重复渲染选集栏（已并入 PlayerStage，避免双份/错位）', () => {
    const app = read('src/renderer/app/App.tsx');
    // 旧的外挂 aside 必须消失
    expect(app).not.toMatch(/点播选集栏：只在/);
  });
});
