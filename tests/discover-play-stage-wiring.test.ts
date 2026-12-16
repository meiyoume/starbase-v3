import { readSourceCluster } from './_src-read';
/**
 * **L1 单测：发现页起播必须切到完整 PlayerStage**（v3.1.1 回归门禁）。
 *
 * 真机事故（用户手测截图实锤）：发现页点「直接播放」后 mpv 变成
 * **浮在海报墙与详情抽屉上、没有播放顶栏/底栏、关不掉的悬浮窗**，
 * 左侧导航还停在「发现」。坐标证据：mpv.top = 117
 * （= 顶栏 52 + 0），而正常 PlayerStage 是 52+44 = 96 DIP → 183 物理(1.5x)。
 *
 * 根因：`playPan` 在 DiscoverPage 里直接调 `quark:playShare`，
 * `nav` 仍是 `'discover'` → PlayerStage 没挂载 → stageRef 为 null →
 * 渲染层从不上报舞台矩形 → 主进程走 `safeVideoDip()` 兜底（top=52）。
 *
 * 这组是**静态接线断言**（读源码）：渲染测试成本太高，
 * 而这类"少接一根线"的错恰恰只有真机能暴露。
 */
import { describe, it, expect } from 'vitest';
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

const app = codeOnly(read('src/renderer/app/App.tsx'));
const discover = codeOnly(read('src/renderer/app/DiscoverPage.tsx'));
const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));

/** 取某个函数的函数体（按下一个顶层 const/useCallback 边界切） */
function bodyOf(src: string, marker: string, len = 4200): string {
  const at = src.indexOf(marker);
  expect(at, `找不到 ${marker}`).toBeGreaterThan(-1);
  /** 截到下一个顶层「}, [...]);」收尾或取 len，避免窗口随意截断后半段 */
  const rest = src.slice(at);
  const end = rest.search(/\n  \}, \[[^\]]*\]\);/);
  const span = end > 0 ? end + 20 : len;
  return rest.slice(0, Math.max(len, span));
}

describe('发现页起播 → 切 PlayerStage（不再浮窗）', () => {
  it('DiscoverPage 绝不再自己调 quark:playShare（这是浮窗的根因）', () => {
    expect(discover).not.toContain("invoke('quark:playShare'");
  });

  it('DiscoverPage 的播放动作通过 props.onPlayPan 交给 App', () => {
    expect(discover).toContain('props.onPlayPan');
    const body = bodyOf(discover, 'const requestPlay = useCallback');
    expect(body).toContain('onPlayPan');
    expect(body).toContain("origin: 'discover'");
  });

  it('App.startPanPlayback 第一件事就是同步入舞台（保证 PlayerStage 立刻挂载）', () => {
    const body = bodyOf(app, 'const startPanPlayback = useCallback', 1200);
    expect(body).toContain("playbackActions.enterPending(titleHint || item.title, 'discover')");
    expect(body).toContain("uiActions.setNav('quark')");
    /** 顺序要求：切舞台必须在起播 await 之前 */
    const navIdx = body.indexOf("uiActions.setNav('quark')");
    const playIdx = body.indexOf("invoke('quark:playShare'");
    expect(navIdx).toBeGreaterThan(-1);
    if (playIdx > -1) expect(navIdx).toBeLessThan(playIdx);
  });

  it('App 把 onPlayPan 真接到了 DiscoverPage', () => {
    /** v4.2.7：Keep-Alive 下回调目标必须稳定，走 useCallback 包装的 cbPlayPan */
    expect(app).toContain('onPlayPan={cbPlayPan}');
    expect(app).toContain('const cbPlayPan = useCallback((req: PlayPanRequest) => { void startPanPlayback(req); }, [startPanPlayback]);');
  });

  it('PlayerStage 收到 origin，且返回/关闭都走来源页', () => {
    expect(app).toContain('onBack={() => void exitPlaybackToOrigin()}');
    expect(app).toContain('onClose={() => void exitPlaybackToOrigin()}');
    expect(app).toContain('origin={playOrigin}');
    expect(stage).toContain('props.origin === \'discover\'');
    /**
     * v4.1.0：顶栏不再按来源拼文案（「返回发现」那类），改成两个固定按钮：
     * 「← 返回上一层」（回精确位置）/「⌂ 回到首页」（清空回大厅）。
     * 来源判断仍在（决定 onBack 的落点），只是不再出现在按钮文案里。
     */
    expect(stage).toContain('返回上一层');
    expect(stage).toContain('回到首页');
    expect(stage).not.toContain('返回发现');
  });

  it('Esc / evt:closePlayback 也回来源页（不是恒回网盘）', () => {
    /** closePlaybackRef 必须绑到 exitPlaybackToOrigin */
    expect(app).toMatch(/closePlaybackRef\.current\s*=\s*\(\)\s*=>\s*\{\s*void exitPlaybackToOrigin\(\)/);
  });

  it('exitPlaybackToOrigin 按来源选落点（discover / library / quark 三分支）', () => {
    const body = bodyOf(app, 'const exitPlaybackToOrigin = useCallback', 1600);
    expect(body).toContain("origin === 'discover'");
    expect(body).toContain("setNav('discover')");
    expect(body).toContain("origin === 'library'");
    expect(body).toContain("setNav('quark')");
    /** 停播三件套缺一不可 */
    expect(body).toContain("invoke('mpv:stop')");
    expect(body).toContain("invoke('stage:hideHud')");
    expect(body).toContain("invoke('quark:cleanLocal')");
  });

  it('发现页状态快照：切去播放页前存、回来原样恢复（搜索词与结果不丢）', () => {
    /**
     * 真机问题：`nav` 切到 `quark` 时 `DiscoverPage` 被卸载，
     * 它的 `panKw` / `panResult` 全丢 → 关掉播放回到发现大厅是空白页。
     * 用户明确要求"保留刚才的搜索词与结果列表"。
     */
    expect(discover).toContain('props.snapshot?.panKw');
    expect(discover).toContain('props.snapshot?.panResult');
    /** v4.1.0：快照多了 detail / drawerPan / panOpened（返回上一层要精确复原） */
    const snapAt = discover.indexOf('props.onSnapshot?.({');
    expect(snapAt).toBeGreaterThan(-1);
    const snapBody = discover.slice(snapAt, snapAt + 320);
    expect(snapBody).toContain('panKw, panResult, query, resultTab');
    expect(snapBody).toContain('detail,');
    expect(snapBody).toContain('drawerPan,');
    expect(snapBody).toContain('panOpened,');
    const propsAt = app.indexOf('snapshot={discoverSnap}');
    expect(propsAt).toBeGreaterThan(-1);
    expect(app.slice(propsAt, propsAt + 120)).toContain('onSnapshot={setDiscoverSnap}');
  });

  it('双 Tab 提供「一键直搜」入口（搜盘没跑过时也能一键开搜）', () => {
    /** 只有豆瓣结果、搜盘还没跑时，Tab 上的「夸克片源（0 条）」是死按钮 */
    expect(discover).toContain('data-role="tab-pan-search"');
    const at = discover.indexOf('data-role="tab-pan-search"');
    const block = discover.slice(at, at + 700);
    expect(block).toContain('cleanDoubanTitle(panKw || query)');
    expect(block).toContain('setResultTab(\'pan\')');
    expect(block).toContain('runPanSearch(kw)');
  });

  it('默认 Tab 是 douban，且无搜盘数据时兜底渲染海报墙（绝不空白）', () => {
    /**
     * 成品验收实测回归：`resultTab` 默认 `'pan'` 且无搜盘数据时，
     * 三元落到空态分支 → 海报墙整块不渲染（`卡片数=0`）。
     * 现在：默认 `'douban'`，且搜盘视图必须**同时**满足有数据才显示。
     */
    expect(discover).toMatch(/useState<'pan' \| 'douban'>\(props\.snapshot\?\.resultTab \?\? 'douban'\)/);
    expect(discover).toContain("resultTab === 'pan' && (panResult || panLoading || panError) ? (");
    /** 不存在「两个 Tab 都没内容」的空态分支（豆瓣分支是兜底） */
    expect(discover).not.toContain('还没有搜索内容');
  });
});

describe('起播失败不留黑舞台', () => {
  it('全部换源失败 → 回发现页并清 playing（绝不停在空舞台）', () => {
    const raw = read('src/renderer/app/App.tsx');
    const at = raw.indexOf('const startPanPlayback = useCallback');
    expect(at).toBeGreaterThan(-1);
    const endAt = raw.indexOf('}, [scheduleRectSync]);', at);
    expect(endAt).toBeGreaterThan(at);
    const body = raw.slice(at, endAt);
    const tail = body.slice(body.lastIndexOf('playbackActions.clearPlaybackUi()'));
    expect(tail).toContain('playbackActions.clearPlaybackUi()');
    expect(tail).toContain("uiActions.setNav('discover')");
    expect(tail).toContain('libraryActions.markPanDead(dead)');
  });
});
