/**
 * L1 单测：**顶栏命令条双模分流 + 央视限播自动顺延 + 发现大厅接入点**。
 *
 * 这组全是**静态断言**（读源码），因为它们是"接线是否正确"的问题：
 * 逻辑在 App/LivePage 里，靠渲染测试成本太高，而接线错一次就是
 * "粘链接不播了"或"自动起播永远卡在 CCTV-1"。
 */
import { describe, it, expect } from 'vitest';
import { readSourceCluster } from './_src-read';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

function codeOnly(src: string): string {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*');
    })
    .join('\n');
}

/* ============================================================
   ① 顶栏命令条：链接 vs 关键词
   ============================================================ */

describe('顶栏命令条双模分流', () => {
  const app = codeOnly(read('src/renderer/app/App.tsx'));

  it('夸克分享链接走目录浏览（单集直播、多集/多文件夹弹选集）', () => {
    const at = app.indexOf('const runCommand = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 2200);
    expect(body).toMatch(/pan\\\.quark\\\.cn\\\/s\\\//);
    /** v4.4.0：粘贴分享链接先只读浏览目录，单集电影直播（playBrowsedEpisode），多集/多文件夹弹选集弹窗 */
    expect(body).toContain("invoke('quark:browseShare'");
    expect(body).toContain('playBrowsedEpisode(');
  });

  it('普通关键词 → 切到发现大厅搜索（不再盲目搜网盘）', () => {
    const at = app.indexOf('const runCommand = useCallback');
    const body = app.slice(at, at + 2200);
    /** v4.0.0：seed 换成 { kw, seq } 对象，统一走 pushDiscoverSearch */
    expect(body).toContain('pushDiscoverSearch(raw)');
    expect(body).toContain("setNav('discover')");
    /** 旧行为（关键词 → 直接 setQuarkSearchSeed）必须消失 */
    expect(body).not.toContain('setQuarkSearchSeed(raw)');
  });

  it('链接判定在关键词分支之前（顺序错了链接会被当搜索词）', () => {
    const at = app.indexOf('const runCommand = useCallback');
    const body = app.slice(at, at + 2200);
    const linkIdx = body.indexOf('pan\\.quark\\.cn');
    const discoverIdx = body.indexOf("setNav('discover')");
    expect(linkIdx).toBeGreaterThan(-1);
    expect(discoverIdx).toBeGreaterThan(linkIdx);
  });

  it('发现页收到 searchSeed 后用完即清（不会反复重搜）', () => {
    expect(app).toContain('onSearchSeedUsed');
  });

  it('详情面板「在我的网盘中找此片」走 findInQuark', () => {
    const at = app.indexOf('const findInQuark = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 700);
    expect(body).toContain('setQuarkSearchSeed(t)');
    expect(body).toContain("setNav('quark')");
  });

  it('详情面板「粘贴夸克链接」聚焦命令条并给提示', () => {
    const at = app.indexOf('const askPasteLink = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 600);
    expect(body).toContain('[data-role="command-bar"]');
    expect(body).toContain('focus()');
  });
});

/* ============================================================
/* ============================================================
   ② 央视限播：手动点台如实展示 + 显式「一键切到下一可播频道」
   ============================================================ */

describe('直播：限播状态卡（v3.7.1 口径）', () => {
  const live = codeOnly(read('src/renderer/app/LivePage.tsx'));

  it('进页不再自动起播，因此也没有"自动顺延"这条隐式换台路径', () => {
    /**
     * v3.7.0 及以前：进页自动起播第一台，遇到限播就偷偷顺延到下一台。
     * v3.7.1：用户要求「选中频道才播」—— 自动起播连同 `autoPlayWithFallback`
     * 一起删除，换台**只能由用户显式点击**触发，绝不会"点了 A 台变成 B 台"。
     */
    expect(live).not.toContain('autoPlayWithFallback');
    expect(live).not.toContain('autoStartedRef');
  });

  it('限播判定只读 embedDiag().restricted（不做任何伪造请求绕过）', () => {
    const at = live.indexOf('const waitForRestriction');
    expect(at).toBeGreaterThan(-1);
    const body = live.slice(at, at + 1200);
    expect(body).toContain("invoke('live:embedDiag')");
    expect(body).toContain('d.restricted');
  });

  it('手动点台命中限播 → 如实展示状态卡（不偷偷换台）', () => {
    /** play() 里等限播结果，命中就 setRestrictedCh（渲染状态卡） */
    const at = live.indexOf('const play = useCallback');
    expect(at).toBeGreaterThan(-1);
    const body = live.slice(at, at + 2400);
    expect(body).toContain('waitRestrictionRef.current');
    expect(body).toContain('setRestrictedCh');
  });

  it('状态卡给出「一键切到下一可播频道」的显式按钮', () => {
    expect(live).toMatch(/data-role="live-restricted-next"/);
    const at = live.indexOf('data-role="live-restricted-next"');
    const body = live.slice(at, at + 900);
    /** 显式按钮里调 play(next) —— 换台是用户点的，不是代码偷偷做的 */
    expect(body).toMatch(/void play\(next\)/);
  });

  it('用户手动点台的路径原样保留（onClick → play）', () => {
    expect(live).toMatch(/onClick=\{\(\) => void play\(c\)\}/);
  });
});

describe('央视限播检测（隔离脚本 + 服务层透传）', () => {
  const iso = read('src/main/cctv/page-isolator.ts');

  it('隔离脚本识别三种官方措辞', () => {
    expect(iso).toContain('暂不支持播放该时段内容');
    expect(iso).toContain('暂时无法播放');
    expect(iso).toContain('由于播出安排变更');
  });

  it('只读页面提示，不构造任何伪造请求', () => {
    const at = iso.indexOf('function detectRestriction');
    expect(at).toBeGreaterThan(-1);
    const body = iso.slice(at, at + 1400);
    expect(body).toContain('querySelector');
    /** 绝不允许出现伪造 header / 改 UA 去骗排期校验 */
    expect(body).not.toMatch(/fetch\(|XMLHttpRequest|User-Agent/);
  });

  it('stats 带回 restricted（界面据此决定换台）', () => {
    expect(iso).toContain('restricted: rg.restricted');
    expect(iso).toContain('restrictionText: rg.text');
  });

  const svc = read('src/main/cctv/live-service.ts');
  it('LiveService 把 restricted 透传到 embedDiag', () => {
    expect(svc).toContain('restricted: !!this.lastIsolateStats.restricted');
  });
});

/* ============================================================
   ③ 发现大厅 / 记录页接线
   ============================================================ */

describe('发现大厅与记录页接线', () => {
  const app = codeOnly(read('src/renderer/app/App.tsx'));

  it('nav=discover 渲染 DiscoverPage', () => {
    expect(app).toContain("nav === 'discover'");
    expect(app).toContain('<DiscoverPage');
  });

  it('nav=library 渲染 HistoryPage', () => {
    expect(app).toContain("nav === 'library'");
    expect(app).toContain('<HistoryPage');
  });

  it('记录页整行点击 → resumeFromHistory（一键续播）', () => {
    expect(app).toContain('resumeFromHistory');
    const at = app.indexOf('const resumeFromHistory');
    const body = app.slice(at, at + 3600);
    expect(body).toContain("invoke('quark:playFile'");
    expect(body).toContain("invoke('quark:playShare'");
    expect(body).toContain('decideResume');
  });

  it('续播 Toast 带「从头播放」行内动作', () => {
    const at = app.indexOf('const onQuarkPlayed');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 1400);
    expect(body).toContain('继续播放');
    expect(body).toContain("label: '从头播放'");
    expect(body).toContain('resume-restart');
  });

  const discover = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));
  it('海报走主进程代理（不直接 <img src=https://img*.doubanio.com>）', () => {
    /**
     * v4.2.1：海报**只走 `star://poster` 二进制直出**。
     *
     * 旧断言要求渲染层调 `discover:posters` 拿 base64 —— 那一版每张海报
     * 送两遍（base64 字符串 + 二进制流），`setPosters` 反复触发整面墙重渲染，
     * 真机就是"刚打开卡一下"。现在 `<img>` 直接指自定义协议，一个字节都不收。
     */
    expect(discover).toContain('posterSrc(');
    expect(discover).toContain("from './poster-src'");
    /** 运行时不再发冗余的 base64 批量请求 */
    expect(discover).not.toContain("invoke('discover:posters'");
    /** 也不许把豆瓣图床直连塞进 <img> */
    expect(discover).not.toMatch(/src=\{`https:\/\/img\d?\.doubanio/);
  });

  it('海报失败有降级封面（不是破图）', () => {
    expect(discover).toContain('showFallback');
    expect(discover).toContain('onError={() => setBroken(true)}');
  });

  it('详情抽屉动作按钮齐全（v3.4.0：4 个紧凑横排动作键）', () => {
    /** 主操作仍是「搜夸克片源」 */
    expect(discover).toContain('搜夸克片源');
    expect(discover).toContain('网盘中找');
    expect(discover).toContain('粘贴开播');
    /** 收藏是图标键：靠 data-role 与 title 表达 */
    expect(discover).toContain('data-role="detail-fav"');
    expect(discover).toContain("'取消收藏' : '收藏'");
  });

  it('抽屉动作区是 `.dr-acts` 网格，结果区可滚动', () => {
    expect(discover).toContain('className="dr-acts"');
    expect(discover).toContain('data-role="drawer-pan-block"');
    expect(discover).toContain('overflowY');
    /** 设计稿的 4 列模板：主操作 1.4fr + 两个 1fr + 图标位 */
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/\.dr-acts\s*\{[^}]*grid-template-columns:\s*1\.4fr 1fr 1fr auto/);
  });

  it('抽屉提供「看全部 N 条」出口（跳到全宽结果页）', () => {
    expect(discover).toContain('data-role="drawer-pan-see-all"');
    expect(discover).toContain('看全部');
  });

  it('抽屉内搜盘用当前片名调 discover:panSearch，且不预加载（点开才请求）', () => {
    /** 请求入口在 DiscoverPage 的 runDrawerPan，走 panSearch 通道 */
    const at = discover.indexOf('const runDrawerPan');
    expect(at).toBeGreaterThan(-1);
    /** v4.0.0 加了"先到先显"的 flush 助手，切片要放宽到函数末尾 */
    const body = discover.slice(at, discover.indexOf('const closeDetail', at));
    expect(body).toContain("invoke('discover:panSearch'");
    /** 抽屉一打开不应该就发请求：panOpened 初值 false */
    expect(discover).toContain('useState(false)');
  });

  it('发现页根容器有 relative（否则 absolute 遮罩会盖住系统标题栏按钮）', () => {
    /**
     * v3.4.0：抽屉改成 fixed 定位（`top: calc(var(--topbar-h) + 12px)`），
     * 顶部严格落在 64px 顶栏之下 —— 这比 relative 更直接地保证了
     * 「绝不遮挡右上角 — □ ×」。两条都要在。
     */
    expect(discover).toContain('relative flex h-full min-h-0 flex-col');
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/\.drawer\s*\{[^}]*top:\s*calc\(var\(--topbar-h\) \+ 12px\)/);
  });

  it('有观看记录时发现页出现「继续观看」卡片（v3.4.0 横排多卡）', () => {
    expect(discover).toContain('data-role="resume-card"');
    expect(discover).toContain('data-role="resume-row"');
    expect(discover).toContain('resumeRows.map');
    /** 只有一条且没传列表时才退回旧的单卡路径 */
    expect(discover).toContain('props.resume ?');
  });

  it('分类与排序常驻顶部', () => {
    expect(discover).toContain('DISCOVER_CATEGORIES.map');
    expect(discover).toContain('DISCOVER_SORTS.map');
  });

  const lib = codeOnly(read('src/renderer/app/HistoryPage.tsx'));
  it('清空记录需要二次确认', () => {
    expect(lib).toContain('confirmClear');
    expect(lib).toContain('确定清空全部记录');
  });

  it('记录行有蓝色进度条与「已看 / 总长」', () => {
    /** v3.4.0 走设计稿 `.hr-prog`：左边进度条 + 右边百分比 */
    expect(lib).toContain('className="hr-prog"');
    expect(lib).toContain('formatClock(h.currentTime)');
    expect(lib).toContain('formatClock(h.duration)');
    expect(lib).toContain('{pct.toFixed(1)}%');
    /** 进度条填充色来自 `.prog i` 的 `--accent` */
    const css = read('src/renderer/styles.css');
    expect(css).toMatch(/\.prog i\s*\{[^}]*background:\s*var\(--accent\)/);
  });
});

/* ============================================================
   ④ 主进程：海报代理带正确 Referer
   ============================================================ */

describe('豆瓣海报代理（防盗链）', () => {
  const svc = read('src/main/discover/service.ts');

  it('请求图床时带 `Referer: https://movie.douban.com/`', () => {
    expect(svc).toContain('DOUBAN_REFERER');
    expect(svc).toContain("Referer: DOUBAN_REFERER");
    expect(svc).toContain("const DOUBAN_REFERER = 'https://movie.douban.com/'");
  });

  it('返回 data: URL（渲染层无需再发请求，也就绕开了防盗链）', () => {
    expect(svc).toContain('data:${mime};base64,');
  });

  it('只代理豆瓣图床（不当开放代理）', () => {
    expect(svc).toContain('isDoubanImage(u)');
  });

  it('豆瓣接口请求也带 Referer + 浏览器 UA', () => {
    expect(svc).toMatch(/Referer: DOUBAN_REFERER/);
    expect(svc).toContain('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
  });

  it('403/418 归类为限流而不是"连不上"（给用户白话提示）', () => {
    expect(svc).toContain('r.data.status === 403 || r.data.status === 418');
  });

  it('30 分钟缓存：磁盘 + 内存双层', () => {
    expect(svc).toContain('cacheFresh(cached, this.now())');
    expect(svc).toContain('readDisk(key)');
    expect(svc).toContain('writeDisk(key');
  });
});

/* ============================================================
   ⑤ 主进程：续播判定与追踪接入
   ============================================================ */

describe('主进程续播接线', () => {
  const ipc = read('src/main/ipc.ts');

  it('playPrepared 里做续播判定并带 startSec 给 mpv', () => {
    const at = ipc.indexOf('async playPrepared(');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 2600);
    expect(body).toContain('decideResume');
    expect(body).toContain('startSec');
    expect(body).toContain('historyId');
  });

  it('起播成功后开始追踪进度', () => {
    /* v4.6.7：playPrepared 已拆到 playback-controller.ts */
    const ctrl = read('src/main/playback/playback-controller.ts');    const at = ctrl.indexOf('async playPrepared(');
    const body = ctrl.slice(at, at + 3600);
    expect(body).toContain('progress?.begin');
  });

  it('pushState 是进度保存的唯一注入点（不额外轮询）', () => {
    const at = ipc.indexOf('export function pushState');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 600);
    expect(body).toContain('ctx.progress?.onState(s)');
  });

  it('mpv:stop / live:stop 均立即隐窗停播并挂载热保活回收（零残留）', () => {
    expect(ipc).toContain('await this.mpv.dispose();');
    expect(ipc).toContain('this.mpv.disposeSync()');
    const armCount = (ipc.match(/this\.armMpvIdleRecycle\(\)/g) ?? []).length;
    expect(armCount).toBeGreaterThanOrEqual(2);
  });
});
