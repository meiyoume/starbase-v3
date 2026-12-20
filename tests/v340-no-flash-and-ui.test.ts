import { readSourceCluster } from './_src-read';
/**
 * L1 单测：**v3.4.0 防闪跳（mpv 建窗即舞台）+ 几何护栏 240/76/64**。
 *
 * 这一组盯的是三件靠肉眼看不出来的事：
 *  ① mpv 的**启动参数里真的带了** `--geometry` / `--autofit` / `--autofit-larger`，
 *     且取的是"建窗前那一刻算出来的目标舞台物理矩形"；
 *  ② `mpv.load()` **不再阻塞在断点续播的 seek 上**（否则窗口摆位被押后 1~3 秒）；
 *  ③ `syncMpvBounds` 收到事件时**零延迟认领句柄**（`video-reconfig` / `file-loaded`）。
 *
 * 这些一旦回归，用户看到的就是"点开视频先蹦一个 2560×1072 大窗"。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 去掉注释（`//` 与块注释），只看真正的代码 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

describe('① mpv 建窗即舞台：启动参数里就带目标几何', () => {
  const mpv = read('src/main/stage/mpv-engine.ts');
  const code = codeOnly(mpv);

  it('spawn 参数里插入了 geometryArgs()', () => {
    /** 必须在 args 数组里（不是事后 set_property），建窗那一刻就要生效 */
    const at = code.indexOf("'--force-window=no'");
    expect(at).toBeGreaterThan(-1);
    const block = code.slice(at, at + 2600);
    expect(block).toContain('...this.geometryArgs()');
  });

  it('geometryArgs 生成 --geometry / --autofit / --autofit-larger 三条', () => {
    const at = code.indexOf('private geometryArgs()');
    expect(at).toBeGreaterThan(-1);
    const body = code.slice(at, at + 1400);
    expect(body).toContain('--geometry=');
    expect(body).toContain('--autofit=');
    expect(body).toContain('--autofit-larger=');
    /** 物理像素口径：文档注释里必须留下实测结论，防止后人又除一次 scale */
    expect(mpv).toMatch(/`--geometry` 走物理像素|--geometry.*物理像素/);
  });

  it('拿不到矩形时只留最小安全参数（行为不会比 v3.3.1 更差）', () => {
    const at = code.indexOf('private geometryArgs()');
    const body = code.slice(at, at + 2400);
    /**
     * v3.8.0：拿不到矩形时**静默模式仍要给最小可见性护栏**
     * （`--window-minimized=yes`），普通模式返回空数组退回旧行为。
     */
    expect(body).toMatch(/return hidden \? \['--window-minimized=yes'\] : \[\];/);
    /** 尺寸下限保护：太小/非法的矩形不喂给 mpv */
    expect(body).toMatch(/w < 40 \|\| h < 40/);
  });

  it('MpvEngineOptions 暴露 initialGeometry（惰性求值，spawn 时才问）', () => {
    const at = mpv.indexOf('initialGeometry?:');
    expect(at).toBeGreaterThan(-1);
    const block = mpv.slice(at, at + 600);
    expect(block).toContain('=>');
    /** 返回 undefined 就不传，类型上必须允许 */
    expect(block).toMatch(/\|\s*undefined/);
  });

  it('main.ts 把 stage.initialGeometry() 接进 MpvEngine', () => {
    const main = read('src/main/main.ts');
    expect(main).toContain('initialGeometry: () =>');
    expect(main).toMatch(/stage\?\.initialGeometry\(\)/);
  });

  it('StageCoordinator.initialGeometry() 优先用预置值，否则现算', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    const at = stage.indexOf('initialGeometry(): PhysicalRect | null');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 400);
    expect(body).toContain('pendingInitialGeometry');
    expect(body).toContain('targetStagePhysical()');
  });
});

describe('② 起播不再被续播 seek 阻塞', () => {
  const mpv = read('src/main/stage/mpv-engine.ts');
  const code = codeOnly(mpv);

  it('load() 里 seekAfterLoaded 不 await（后台跑）', () => {
    const at = code.indexOf("['loadfile', url, 'replace']");
    expect(at).toBeGreaterThan(-1);
    const block = code.slice(at, at + 1600);
    /** 绝不能阻塞：既不能 await，也不能被 return 链住 */
    expect(block).not.toMatch(/await this\.seekAfterLoaded\(/);
    /**
     * 实际写法：先 `const seek = this.seekAfterLoaded(...)` 存住 promise，
     * 再 `void seek.then(...)`（只有 `awaitSeek` 分支才 await 同一个变量）。
     * 断言"发出去就 return"，而不是钉死某个语法形态。
     */
    expect(block).toMatch(/const seek = this\.seekAfterLoaded\(/);
    expect(block).toMatch(/void seek\.then\(/);
    /** seek 必须在 return 之前就发出（不能"回来再播"） */
    const seekAt = block.indexOf('const seek = this.seekAfterLoaded(');
    const retAt = block.lastIndexOf('return { ok: true }');
    expect(seekAt).toBeGreaterThan(-1);
    expect(retAt).toBeGreaterThan(seekAt);
  });

  it('用 loadSeq 防串台：连播两部时旧 seek 作废', () => {
    expect(code).toContain('private loadSeq = 0');
    const at = code.indexOf('const seek = this.seekAfterLoaded(');
    expect(at).toBeGreaterThan(-1);
    const block = code.slice(at, at + 900);
    expect(block).toMatch(/seq !== this\.loadSeq/);
    /** 落位成功要发事件，上层才知道"真的从 42s 开始放" */
    expect(block).toContain("kind: 'seek-applied'");
  });

  it('MpvEvent 里有 seek-applied 变体', () => {
    expect(mpv).toMatch(/\{\s*kind:\s*'seek-applied'\s*\}/);
  });
});

describe('③ video-reconfig 零延迟认领句柄', () => {
  const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));

  it('syncMpvBounds 一进门就认领（不等渲染层）', () => {
    const at = stage.indexOf('syncMpvBounds(why = ');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 600);
    const claim = body.indexOf('this.claimMpvWindowIfNeeded()');
    const fs = body.indexOf('if (this.fullscreen)');
    expect(claim).toBeGreaterThan(-1);
    expect(claim).toBeLessThan(fs);
  });

  it('claimMpvWindowIfNeeded 完整五步：找窗 → 配样式 → 剥边框 → 绑 owner → 摆位', () => {
    const at = stage.indexOf('private claimMpvWindowIfNeeded()');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 2600);
    expect(body).toContain('findWindowByPid(pid)');
    expect(body).toContain('configureVideoWindow(');
    expect(body).toContain('stripResizableFrame(');
    expect(body).toContain('setOwner(');
    expect(body).toContain('placeWindow(');
  });

  it('句柄判据是「宽高都 ≥ 60」——只判存活会锁死在 mpv 的 1x1 占位窗', () => {
    const at = stage.indexOf('private claimMpvWindowIfNeeded()');
    const body = stage.slice(at, at + 2600);
    expect(body).toMatch(/b\.width >= 60 && b\.height >= 60/);
  });

  it('setEngine(\'mpv\') 不再空等 25 轮（quick 只 3×60ms）', () => {
    const at = stage.indexOf("if (kind === 'mpv')");
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 2200);
    expect(body).toContain("claimWindow: 'quick'");
    const applyAt = stage.indexOf('async applyLayerOrder(');
    const applyBody = stage.slice(applyAt, applyAt + 2200);
    expect(applyBody).toMatch(/const rounds = quick \? 3 : 25/);
    expect(applyBody).toMatch(/const gapMs = quick \? 60 : 120/);
  });

  it('起播后补三次短延迟对账（80/220/500ms），不做长轮询', () => {
    const at = stage.indexOf('private scheduleBoundsCheck()');
    expect(at).toBeGreaterThan(-1);
    const body = stage.slice(at, at + 700);
    expect(body).toMatch(/\[80, 220, 500\]/);
    expect(body).toContain('syncMpvBounds(');
  });
});

describe('④ 几何护栏：240 侧栏 / 76 折叠 / 64 顶栏 / 340 频道栏', () => {
  const css = read('src/renderer/styles.css');
  const geo = read('src/main/cctv/embed-geometry.ts');

  it('CHROME_DIP 是 240 / 76 / 64 / 340 / 72（v3.6.0 底栏 56→72）', () => {
    expect(geo).toMatch(/sidebarW:\s*240/);
    expect(geo).toMatch(/sidebarWCollapsed:\s*76/);
    expect(geo).toMatch(/topbarH:\s*64/);
    expect(geo).toMatch(/railW:\s*340/);
    expect(geo).toMatch(/bottomBarH:\s*72/);
  });

  it('CSS 布局变量与 CHROME_DIP 逐项对齐（含折叠态）', () => {
    expect(css).toMatch(/--sidebar-w:\s*240px/);
    expect(css).toMatch(/--sidebar-w-collapsed:\s*76px/);
    expect(css).toMatch(/--topbar-h:\s*64px/);
    expect(css).toMatch(/--rail-w:\s*340px/);
    expect(css).toMatch(/--bottombar-h:\s*72px/);
  });

  it('折叠断点是 980px，与 SIDEBAR_COLLAPSE_BREAKPOINT 一致', () => {
    expect(css).toMatch(/@media \(max-width: 980px\)/);
    expect(geo).toMatch(/SIDEBAR_COLLAPSE_BREAKPOINT = 980/);
  });

  it('clampEmbedRect 接受实时侧栏宽度（折叠态不再写死）', () => {
    expect(geo).toContain('sidebarWidth?: number');
    const at = geo.indexOf('function clampEmbedRect');
    const body = geo.slice(at, at + 2400);
    expect(body).toContain('sidebarOf(input.sidebarWidth)');
    /** 非法值必须退回默认，不能被一个坏数字撑爆布局 */
    expect(geo).toMatch(/v < 0 \|\| v > 400/);
  });

  it('StageCoordinator 把实时宽度透传给 embed 的 layoutCtx', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(stage).toContain('setSidebarDip(dip: number)');
    const at = stage.indexOf('this.embed.setLayoutContext?.({');
    const body = stage.slice(at, at + 300);
    expect(body).toContain('sidebarWidth: this.sidebarDip');
  });

  it('safeVideoDip 读实时 sidebarDip 而不是常量', () => {
    const stage = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    const at = stage.indexOf('private safeVideoDip()');
    const body = stage.slice(at, at + 1400);
    expect(body).toContain('this.sidebarDip > 0 ? this.sidebarDip : CHROME_DIP.sidebarW');
  });

  it('IPC 通道 stage:setSidebarWidth 已注册（contract + preload + handler 三处都在）', () => {
    expect(read('src/shared/ipc-contract.ts')).toContain("'stage:setSidebarWidth'");
    expect(read('src/preload/index.ts')).toContain("'stage:setSidebarWidth'");
    const ipc = read('src/main/ipc.ts');
    expect(ipc).toContain("handle('stage:setSidebarWidth'");
    expect(ipc).toMatch(/stage\.setSidebarDip\(/);
  });

  it('侧栏用 ResizeObserver 量真实宽度并上报', () => {
    const side = read('src/renderer/app/Sidebar.tsx');
    expect(side).toContain('new ResizeObserver(');
    expect(side).toContain('getBoundingClientRect()');
    expect(side).toContain('onWidthChange');
    /** App 把回调接到 IPC */
    const app = read('src/renderer/app/App.tsx');
    expect(app).toContain("invoke('stage:setSidebarWidth', w)");
  });
});

describe('⑤ 新 UI 骨架与交互（设计稿 1:1）', () => {
  const css = read('src/renderer/styles.css');
  const app = read('src/renderer/app/App.tsx');
  const side = read('src/renderer/app/Sidebar.tsx');
  const cmd = read('src/renderer/app/CmdBar.tsx');

  it('骨架是 240px 侧栏 + 1fr，≤980 折叠 76', () => {
    expect(css).toMatch(/\.app-shell\s*\{[^}]*grid-template-columns:\s*var\(--sidebar-w\) 1fr/);
    /** 折叠块：从 980 断点起找第一个 `grid-template-columns` 声明 */
    const at = css.indexOf('@media (max-width: 980px)');
    expect(at).toBeGreaterThan(-1);
    const block = css.slice(at, at + 600);
    expect(block).toMatch(/grid-template-columns:\s*var\(--sidebar-w-collapsed\) 1fr/);
  });

  it('顶栏是 64px 三列网格（标题 / 命令栏 / 右侧留白）', () => {
    expect(css).toMatch(/\.top\s*\{[^}]*height:\s*var\(--topbar-h\)/);
    /* v4.6.7：左列改 minmax(0,1fr)、右列改 auto ——
       原来两侧都是 1fr，一起看胶囊被等分宽度挤到折行 */
    expect(css).toMatch(/\.top\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(320px, 560px\) auto/);
  });

  it('侧栏有品牌 + 分组导航 + 账号卡 + 底脚', () => {
    expect(side).toContain('brand');
    expect(side).toContain('nav-label');
    expect(side).toContain('data-role="account-card"');
    expect(side).toContain('side-spacer');
    expect(side).toContain('data-role="theme-toggle"');
    /** 账号卡真实读 quark:status（不是假数据） */
    expect(side).toContain("invoke('quark:status')");
    expect(side).toContain('usedBytes');
    expect(side).toContain('totalBytes');
  });

  it('账号卡有 VIP 徽章 + 渐变容量条 + 未登录引导', () => {
    expect(side).toContain('className="vip"');
    expect(side).toContain('className="cap"');
    expect(side).toContain('点击扫码登录');
    expect(css).toMatch(/\.vip\s*\{/);
    expect(css).toMatch(/\.cap i\s*\{[^}]*linear-gradient/);
  });

  it('命令栏：Ctrl+K 聚焦 / Alt 1~4 切页 / 夸克链接检测 / 豆瓣联想', () => {
    /** Ctrl+K 在 App 层注册（输入框里也要生效） */
    expect(app).toMatch(/\(e\.ctrlKey \|\| e\.metaKey\) && \(e\.key === 'k'/);
    expect(app).toContain('cmdInputRef.current?.focus()');
    /** Alt 1~4 */
    expect(app).toMatch(/'1': 'discover', '2': 'quark', '3': 'live', '4': 'library'/);
    /** 链接检测卡 */
    expect(cmd).toContain('检测到夸克分享链接');
    expect(cmd).toContain('data-role="link-detected"');
    /** 豆瓣联想 + 一键直搜 */
    expect(cmd).toContain("invoke('discover:search'");
    expect(cmd).toContain('data-role="pan-direct"');
  });

  it('顶栏命令栏是设计稿的圆角 13 + 聚焦光环', () => {
    expect(css).toMatch(/\.cmd-box\s*\{[^}]*border-radius:\s*13px/);
    expect(css).toMatch(/\.cmd\[data-focus='true'\] \.cmd-box\s*\{[^}]*box-shadow:\s*0 0 0 4px var\(--accent-soft\)/);
  });

  it('侧栏导航项能显示 Alt 1~4 提示与直播红点', () => {
    expect(side).toContain("kbd: 'Alt 1'");
    expect(side).toContain("kbd: 'Alt 2'");
    expect(side).toContain("kbd: 'Alt 4'");    expect(side).toContain('live-pip');
    expect(css).toMatch(/\.side-item:hover kbd\s*\{[^}]*opacity:\s*1/);
  });
});

describe('⑥ 发现页：Hero 轮播 + 继续观看横排 + 海报墙 + 抽屉', () => {
  const css = read('src/renderer/styles.css');
  const disc = read('src/renderer/app/DiscoverPage.tsx');

  it('Hero 340px / 圆角 26 / 8 秒自动轮播 / 悬停暂停', () => {
    expect(css).toMatch(/\.hero\s*\{[^}]*height:\s*340px/);
    expect(css).toMatch(/\.hero\s*\{[^}]*border-radius:\s*26px/);
    /** v4.2.7：轮播回调多了「非当前 Tab / Hero 不在视口不轮播」两个守卫 */
    expect(disc).toMatch(/window\.setInterval\(\(\) => \{[\s\S]{0,400}\}, 8000\)/);
    expect(disc).toContain('onMouseEnter={() => props.onPause(true)}');
    expect(disc).toContain('onMouseLeave={() => props.onPause(false)}');
  });

  it('Hero 用的是当前分类的真实热门前 3 部（不造假）', () => {
    expect(disc).toMatch(/const heroList = useMemo\(\(\) => items\.slice\(0, 3\)/);
    expect(disc).toContain('data-role="hero"');
    expect(disc).toContain('data-role="hero-play"');
  });

  it('Hero 右侧 3 张真实海报叠卡 + 分页进度条', () => {
    expect(disc).toContain('hero-stack');
    expect(disc).toContain('data-role="hero-card"');
    expect(css).toMatch(/\.hero-pager button\[data-on='true'\]::after[\s\S]{0,200}animation:\s*heroBar 8s linear forwards/);
  });

  it('抽屉 580px / 圆角 24 / 顶部落在 64px 顶栏之下（绝不遮挡 — □ ×）', () => {
    expect(css).toMatch(/\.drawer\s*\{[^}]*width:\s*580px/);
    expect(css).toMatch(/\.drawer\s*\{[^}]*border-radius:\s*24px/);
    /** 关键：top = topbar-h + 12 = 76px > 系统按钮区 44px */
    expect(css).toMatch(/\.drawer\s*\{[^}]*top:\s*calc\(var\(--topbar-h\) \+ 12px\)/);
  });

  it('抽屉有 5 星评分块 + 2 列元信息 + 4 个动作键', () => {
    expect(disc).toContain('className="rate-box"');
    expect(disc).toContain('Array.from({ length: 5 })');
    expect(disc).toContain('className="meta-grid"');
    expect(disc).toContain('className="dr-acts"');
  });

  it('海报卡：左上评分徽章 / 右上收藏 / 悬停圆形播放键', () => {
    expect(disc).toContain('className="pc-rate"');
    expect(disc).toContain('className="pc-fav"');
    expect(disc).toContain('className="pc-hover"');
    expect(css).toMatch(/\.pc-rate\s*\{[^}]*left:\s*9px/);
    expect(css).toMatch(/\.pc-fav\s*\{[^}]*right:\s*8px/);
  });

  /**
   * **v4.2.0：海报加载策略已翻转**。
   *
   * v3.4.0 的规则是「不许 lazy」—— 因为那时海报是主进程代理回来的 data URI，
   * 字节已经在内存里，懒加载省不掉任何请求，只会让视口外的图等滚动才开始解码。
   *
   * v4.2.0 起海报改走 `app://poster?u=...` **二进制流协议**（真实的
   * HTTP 响应 + `Cache-Control: immutable`），懒加载从此真的有收益：
   * 视口外的图一个字节都不取，滚动到才发请求。所以现在**必须**有两个属性。
   */
  it('海报 img 用 app://poster + loading="lazy" + decoding="async"（v4.2.0 协议化后）', () => {
    const strip = (s: string): string => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const src of [strip(disc), strip(read('src/renderer/app/HistoryPage.tsx'))]) {
      expect(src).toMatch(/loading=["']lazy["']/);
      expect(src).toMatch(/decoding=["']async["']/);
    }
    /** 渲染层必须经 posterSrc() 走协议，而不是自己拼 data URI */
    expect(strip(disc)).toContain('posterSrc(');
    expect(strip(read('src/renderer/app/HistoryPage.tsx'))).toContain('posterSrc(');
  });
});

describe('⑦ 网盘/直播/记录/设置 统一设计语言', () => {
  const css = read('src/renderer/styles.css');
  const quark = read('src/renderer/app/QuarkPage.tsx');
  const live = read('src/renderer/app/LivePage.tsx');
  const hist = read('src/renderer/app/HistoryPage.tsx');
  const set = read('src/renderer/app/SettingsPanel.tsx');

  it('网盘：渐变账号横幅 + 面包屑 + 页内微搜索 + 圆角表格', () => {
    expect(quark).toContain('className="cloud-head"');
    expect(quark).toContain('className="crumbs"');
    expect(quark).toContain('className="mini-search"');
    expect(quark).toContain('className="ft"');
    expect(css).toMatch(/\.cloud-head\s*\{[^}]*linear-gradient/);
    expect(css).toMatch(/\.ft-row\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) 110px 150px 120px/);
  });

  it('网盘：未登录是扫码登录卡（左码 + 右权益），不是一句干巴巴的提示', () => {
    expect(quark).toContain('className="login-card"');
    expect(quark).toContain('className="checks"');
    expect(quark).toContain('data-role="quark-login-card"');
  });

  it('直播：16:9 圆角舞台 + 圆角控制条 + 340 频道面板 + 央视登录横幅', () => {
    expect(live).toContain('className="live"');
    expect(live).toContain('live-main');
    expect(live).toContain('className="app-chrome lctl shrink-0"');
    expect(live).toContain('className="chs"');
    expect(live).toContain('className="cctv-banner"');
    expect(css).toMatch(/\.live\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) 340px/);
    expect(css).toMatch(/\.lctl\s*\{[^}]*border-radius:\s*18px/);
  });

  it('记录：分段 + 圆角大行 + 内联二次确认', () => {
    expect(hist).toContain('className="seg"');
    expect(hist).toContain('className="hist-list"');
    expect(hist).toMatch(/className="hr"/);
    expect(hist).toContain('className="confirm"');
    expect(hist).toContain('确定清空全部记录');
  });

  it('设置：主题预览卡 + 缓存滑块档位 + 自动清理开关', () => {
    expect(set).toContain('className="theme-opts"');
    expect(set).toContain('data-role="theme-light"');
    expect(set).toContain('data-role="theme-dark"');
    expect(set).toContain('className="toggle"');
    expect(set).toContain('data-on={!!cfg?.autoCleanCloud}');
    expect(css).toMatch(/\.topt\s*\{[^}]*border-radius:\s*16px/);
    expect(css).toMatch(/\.toggle\[data-on='true'\]\s*\{[^}]*background:\s*var\(--accent\)/);
  });
});

describe('⑧ 防闪跳真机监测脚本存在且断言完整', () => {
  const tool = read('tools/verify-no-flash.cjs');

  it('40ms 采样 + 40px 尺寸容差 + 越界判定', () => {
    expect(tool).toMatch(/const SAMPLE_MS = 40/);
    expect(tool).toMatch(/const SIZE_TOL = 40/);
    expect(tool).toContain('EnumWindows');
    expect(tool).toContain('GetWindowRect');
  });

  it('三条硬断言：首帧不超目标 / 全程不超目标 / 全程不越界', () => {
    expect(tool).toMatch(/① 窗口首次出现即不超目标 \+ 40px/);
    expect(tool).toMatch(/② 全程无任何一帧超目标 \+ 40px/);
    expect(tool).toMatch(/③ 全程从未越出主窗口/);
  });

  it('采样在点击之前就开跑（否则抓不到"出现的第一帧"）', () => {
    const samplerAt = tool.indexOf('const sampler = (async () =>');
    expect(samplerAt).toBeGreaterThan(-1);
    /**
     * `Input.dispatchMouseEvent` 只是 `realClick()` **helper 的定义**
     * （源文件里在采样器之前），真正发出点击是 `await playOnce(...)`。
     * 所以断言"第一次真点"在"采样器定义"之后。
     */
    const firstPlayAt = tool.indexOf('await playOnce(');
    expect(firstPlayAt).toBeGreaterThan(samplerAt);
    /** 采样器必须是真异步先跑起来的 IIFE，不是被 await 住再点 */
    expect(tool.slice(samplerAt, firstPlayAt)).not.toContain('await sampler');
  });

  it('npm script 已注册', () => {
    const pkg = read('package.json');
    expect(pkg).toContain('"verify:no-flash"');
  });
});
