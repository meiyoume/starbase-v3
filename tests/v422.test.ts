/**
 * **v4.2.2 回归测试**（四项根治 + 永久门禁的红线锁死）。
 *
 * 覆盖：
 *  ① `posterSrc` 必须把 http(s) 改写成 `star://poster`（海报全裂图根因）；
 *  ② 热保活误杀：4 个起播入口都 cancel + 序号自增，回收回调有播放中硬守卫，
 *     超时可由 `STARBASE_MPV_IDLE_MS` 压缩；`writeRifeConfig` 保证脚本存在；
 *  ③ 字幕：中字优先过滤 + 英文原声兜底提示 + 可读轨名 + 顶栏标题解码 +
 *     专业站入口 + 拖放热挂载；
 *  ④ 播放页顶栏不再有「× 关闭」，只留「返回上一层」「回到首页」；
 *  ⑤ `verify:full` 门禁存在且覆盖 10 大模块。
 */
import { readFileSync } from 'node:fs';
import { readSourceCluster } from './_src-read';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { posterSrc } from '../src/renderer/app/poster-src';
import { decodeHtmlEntities } from '../src/shared/html-entities';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readSourceCluster(p);

/** 剔注释（保留字符串/正则里的 `//`：这里只做粗剔，关键断言都另写原文匹配） */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/* ============================================================
   ① 海报：http(s) 必须走主进程代理
   ============================================================ */

describe('v4.2.2 ①：posterSrc 强制走 star://poster', () => {
  it('豆瓣图床 https 地址必须改写成 star://poster?u=', () => {
    const u = 'https://img3.doubanio.com/view/photo/s_ratio_poster/public/p2935109312.jpg';
    const out = posterSrc(u);
    expect(out.startsWith('star://poster?u=')).toBe(true);
    expect(out).not.toMatch(/^https:/);
    expect(decodeURIComponent(out.replace('star://poster?u=', ''))).toBe(u);
  });

  it('http（非 https）同样不直通', () => {
    expect(posterSrc('http://img1.doubanio.com/a.jpg').startsWith('star://poster?u=')).toBe(true);
  });

  it('任意 http(s) 都不许直通（不止豆瓣）', () => {
    for (const u of ['https://example.com/x.jpg', 'http://foo.bar/y.png']) {
      expect(posterSrc(u).startsWith('star://poster?u=')).toBe(true);
    }
  });

  it('data: / blob: / star: / file: 保持原样（已在本地或已代理）', () => {
    expect(posterSrc('data:image/png;base64,AAA')).toBe('data:image/png;base64,AAA');
    expect(posterSrc('blob:star://abc')).toBe('blob:star://abc');
    expect(posterSrc('star://poster?u=x')).toBe('star://poster?u=x');
    expect(posterSrc('file:///C:/a.jpg')).toBe('file:///C:/a.jpg');
  });

  it('空值返回空串', () => {
    expect(posterSrc('')).toBe('');
    expect(posterSrc(null)).toBe('');
    expect(posterSrc(undefined)).toBe('');
  });

  it('源码里直通正则**不含** https?:', () => {
    const src = read('src/renderer/app/poster-src.ts');
    /** 运行时那行：`if (/^(data:|blob:|star:|file:)/i.test(s)) return s;` */
    const lines = src.split(/\r?\n/).filter((l) => /\.test\(s\)\) return s/.test(l) && !/^\s*\*/.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).not.toContain('http');
  });
});

/* ============================================================
   ② 热保活：绝不误杀在播 mpv
   ============================================================ */

describe('v4.2.2 ②：热保活回收不误杀在播 mpv', () => {
  const ipc = codeOnly(read('src/main/ipc.ts'));

  it('回收超时可由 STARBASE_MPV_IDLE_MS 压缩（验收用），默认 2 分钟', () => {
    expect(ipc).toContain("process.env['STARBASE_MPV_IDLE_MS']");
    expect(ipc).toContain('2 * 60 * 1000');
  });

  it('回收回调有"播放中绝不回收"硬守卫', () => {
    const at = ipc.indexOf('armMpvIdleRecycle(): void {');
    expect(at).toBeGreaterThan(-1);
    const body = ipc.slice(at, at + 1800);
    expect(body).toMatch(/mpv\.getState\(\)\.playing/);
    expect(body).toMatch(/stage\.activeKind\(\) === 'mpv'/);
    expect(body).toMatch(/if \(playing \|\| mpvActive\)/);
    expect(body).toContain('放弃回收');
  });

  it('四个起播入口都 cancel + 序号自增', () => {
    /** mpv:load */
    const loadAt = ipc.indexOf('async loadMpv(');
    const loadBody = ipc.slice(loadAt, loadAt + 900);
    expect(loadBody).toContain('cancelMpvIdleRecycle()');
    expect(loadBody).toContain('mpvStopSeq++');

    /** playPrepared */
    const prepAt = ipc.indexOf('async playPrepared(');
    const prepBody = ipc.slice(prepAt, prepAt + 1200);
    expect(prepBody).toContain('cancelMpvIdleRecycle()');
    expect(prepBody).toContain('mpvStopSeq++');

    /** quark:setQuality */
    const qAt = ipc.indexOf('async setQuarkQuality(');
    const qBody = ipc.slice(qAt, qAt + 700);
    expect(qBody).toContain('cancelMpvIdleRecycle()');
    expect(qBody).toContain('mpvStopSeq++');

    /** live:playChannel */
    const lAt = ipc.indexOf('async playLiveChannel(');
    const lBody = ipc.slice(lAt, lAt + 900);
    expect(lBody).toContain('cancelMpvIdleRecycle()');
    expect(lBody).toContain('mpvStopSeq++');
  });

  it('writeRifeConfig 保证 rife/mvtools 脚本存在（源缺失时不炸）', () => {
    const main = codeOnly(read('src/main/main.ts'));
    const at = main.indexOf('function writeRifeConfigAsync(');
    expect(at).toBeGreaterThan(-1);
    const body = main.slice(at, at + 2400);
    expect(body).toContain('const rifeSrc = join(vsDir,');
    expect(body).toContain("existsSync(rifeSrc)");
    expect(body).toMatch(/else if \(!existsSync\(named\)\)/);
    expect(body).toContain('RIFE 脚本缺失');
    expect(body).toContain("existsSync(mvSrc)");
  });
});

/* ============================================================
   ③ 字幕：中字优先 + 可读轨名 + 标题解码 + 专业站 + 拖放
   ============================================================ */

describe('v4.2.2 ③：字幕中字优先与完整交互', () => {
  const svc = codeOnly(read('src/main/subtitle/service.ts'));
  const panel = codeOnly(read('src/renderer/app/SubtitlePanel.tsx'));
  const hud = codeOnly(read('src/renderer/hud/Hud.tsx'));
  const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));
  const eng = codeOnly(read('src/main/stage/mpv-engine.ts'));

  it('有中字时只保留中文/双语，不混英文', () => {
    /**
     * v4.2.3 改成"每个源各自只收中文，再合并排序"：迅雷 / Stremio /
     * OS-imdb / OS 关键词四条都在收集时用 `简体|繁体|双语` 过滤，
     * 不再在最后一步做 chineseOnly 二次筛选。断言改成盯收口处的过滤意图。
     */
    expect(svc).toMatch(/简体\|繁体\|双语/);
    expect(svc).toContain('sortCandidates');
    expect(svc).toContain('dedupeCandidates');
  });

  it('无中字时给明确提示，绝不拿别的片充数', () => {
    /**
     * v4.2.3 口径变了：**宁缺毋滥**。
     * 以前"中文 0 条 → 拉英文原声充数"；现在中文为 0 就直接返回空列表，
     * 并给 noResultNote（"未找到《片名》的在线中文字幕…去中文站"）。
     */
    expect(svc).toContain('未找到');
    expect(svc).toContain('noResultNote');
    expect(svc).toContain('去中文站');
  });

  it('语言标记缺失时按文件名后缀兜底识别中字', () => {
    /**
     * v4.2.3：这条兜底搬进了 xunlei / imdb 的语言标签函数。
     *
     * ⚠ 这里必须用**原始源码**（`read`）而不是 `codeOnly`：
     * `codeOnly` 的 `//` 剥离会把 `/(chs|sc|zh-cn|简|简中)/i` 里的
     * `//` 之外的中文行整段吃掉，正则本身也会被截断 —— 用它断言必然假红。
     */
    const x = read('src/main/subtitle/xunlei.ts');
    const im = read('src/main/subtitle/imdb.ts');
    expect(x).toMatch(/简\|簡\|.*\\bchi\\b/i);
    expect(x).toContain('chs');
    expect(im).toContain('chs|sc|zh-cn');
  });

  it('addSubtitle 传可读轨名（sub-add path select title）', () => {
    expect(eng).toContain('async addSubtitle(filePath: string, title?: string): Promise<void>');
    expect(eng).toContain("'sub-add', p, 'select', safe");
    /** 注释被 codeOnly 剔掉了，所以断言运行时那行拼接 */
    expect(eng).toMatch(/safe\s*\n?\s*\?\s*\['sub-add', p, 'select', safe\]/);
  });

  it('addSubtitleAndSelect 用 label 而不是哈希文件名', () => {
    const ipc = codeOnly(read('src/main/ipc.ts'));
    expect(ipc).toContain('await this.mpv.addSubtitle(filePath, label);');
    expect(ipc).toContain('const label = String(r.label ||');
  });

  it('在线挂载的轨名是「简体 · 在线」这种短标签', () => {
    expect(svc).toContain('const label = `${lang} · 在线`;');
  });

  it('SubtitleMountResult 带 label 字段', () => {
    expect(codeOnly(read('src/shared/subtitle.ts'))).toMatch(/readonly label\?: string/);
  });

  it('顶栏片名经 decodeHtmlEntities（消灭 J&#39;écris）', () => {
    expect(stage).toMatch(/const displayTitle = useMemo\(\(\) => decodeHtmlEntities/);
    expect(stage).toContain("from '../../shared/html-entities'");
    expect(stage).toContain('{shortTitle(displayTitle)');
  });

  it('观看记录写入与读出都解码 HTML 实体', () => {
    const store = codeOnly(read('src/main/library/store.ts'));
    expect(store).toContain('decodeHtmlEntities(String(input.title');
    expect(store).toMatch(/private decodeEntry\(h: HistoryEntry\)/);
    expect(store).toMatch(/\.map\(\(h\) => this\.decodeEntry\(h\)\)/);
  });

  it('SubtitlePanel 有中文字幕站直达入口（SubHD / 字幕库 / A4K）', () => {
    expect(panel).toContain('data-role="sub-panel-pro-link"');
    expect(panel).toContain("'subhd'");
    expect(panel).toContain("'zimuku'");
    expect(panel).toContain("'assrt'");
    expect(panel).toContain('app:openExternal');
    expect(panel).toContain('subhd.tv/search/');
    expect(panel).toContain('zimuku.org/search');
    expect(panel).toContain('assrt.net/sub/');
  });

  it('专业站用清洗后的片名（去掉年份/技术尾巴）', () => {
    expect(panel).toMatch(/const cleanName = useMemo\(/);
    expect(panel).toMatch(/2160p\|1080p\|720p/);
    expect(panel).toContain('const url = site ===');
  });

  it('支持拖放 .srt/.ass/.ssa/.vtt/.zip 直接热挂载', () => {
    expect(panel).toContain('onDragOver=');
    expect(panel).toContain("e.dataTransfer.dropEffect = 'copy'");
    expect(panel).toContain('const onDropFiles = useCallback');
    expect(panel).toContain("invoke('subtitle:mountPath'");
    /** 后缀白名单（源码里是 (srt|ass|ssa|vtt|zip)） */
    expect(panel).toContain('srt|ass|ssa|vtt|zip');
    /** 舞台转发 */
    expect(stage).toContain('sbx:drop-subtitle');
    expect(panel).toContain("addEventListener('sbx:drop-subtitle'");
  });

  it('英文原声兜底在列表顶部醒目提示（面板 + HUD 两处）', () => {
    expect(panel).toContain('data-role="sub-panel-fallback"');
    expect(panel).toContain('setFallbackNote(String(r.fallbackNote');
    expect(hud).toContain('data-role="sub-fallback"');
    expect(hud).toContain('setSubFallback(String(r.fallbackNote');
  });
});

/* ============================================================
   ④ 播放页顶栏：删掉重复的「× 关闭」
   ============================================================ */

describe('v4.2.2 ④：播放页顶栏只留「返回上一层」「回到首页」', () => {
  const stage = codeOnly(read('src/renderer/app/PlayerStage.tsx'));

  it('没有 stage-close / pt-btn--danger 关闭按钮', () => {
    expect(stage).not.toContain('data-role="stage-close"');
    expect(stage).not.toContain('pt-btn--danger');
  });

  it('保留「返回上一层」与「回到首页」', () => {
    expect(stage).toContain('data-role="stage-back-prev"');
    expect(stage).toContain('data-role="stage-back-home"');
    expect(stage).toContain('返回上一层');
    expect(stage).toContain('回到首页');
  });

  it('Esc 仍走 stage:escape（能力没丢）', () => {
    expect(codeOnly(read('src/main/ipc.ts'))).toContain("handle('stage:escape'");
  });
});

/* ============================================================
   ⑤ 永久门禁 verify:full
   ============================================================ */

describe('v4.2.2 ⑤：永久全功能静默回归门禁', () => {
  it('package.json 注册了 npm run verify:full', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts['verify:full']).toBe('node tools/verify-full.cjs');
  });

  it('verify-full.cjs 覆盖 10 大模块', () => {
    const src = read('tools/verify-full.cjs');
    for (let i = 1; i <= 10; i += 1) {
      expect(src).toContain(`beginModule(${i},`);
    }
    /** 十个模块名关键词 */
    const names = [
      '冷启动与首屏流畅度',
      '发现大厅真实出图与滚动',
      '搜盘聚合与相关性过滤',
      '播放稳定性',
      '全屏 HUD 唤醒与退出闭环',
      '字幕完整链路',
      '画面增强与补帧',
      '央视直播真实出画与底栏布局',
      '观看记录',
      '退出零残留',
    ];
    for (const n of names) expect(src).toContain(n);
  });

  it('门禁走 fx-settings 守卫，结束时还原用户配置', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain("require('./_fx-settings-guard.cjs')");
    expect(src).toContain('GUARD.begin(');
    expect(src).toMatch(/function finish\([\s\S]{0,400}?guard\.restore\(\)/);
  });

  it('门禁全程静默：HIDE_WINDOWS + 零枪前台断言', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain("env.STARBASE_HIDE_WINDOWS = '1'");
    expect(src).toContain('全程抢前台次数 = 0');
    expect(src).toContain('GetForegroundWindow');
    /**
     * 绝不出现这些危险调用。
     * ⚠ 断言"没有任何调用形态"，但允许**注释里**提到它们（源码说明为什么要避开）。
     */
    for (const bad of ['SetForegroundWindow', 'SetCursorPos', 'mouse_event', 'SendInput']) {
      const callRe = new RegExp(`(?:execFileSync|spawn|exec)\\([^)]*${bad}`);
      expect(callRe.test(src)).toBe(false);
    }
  });

  it('门禁真的验像素/DOM/mpv 属性，不是只调纯函数', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('naturalWidth');
    expect(src).toContain("invoke('mpv:state')");
    expect(src).toContain("invoke('mpv:tracks')");
    expect(src).toContain("invoke('fx:fps')");
    expect(src).toContain("invoke('live:embedDiag')");
    expect(src).toContain('decodePng');
  });

  it('门禁覆盖热保活误杀场景（压缩空闲超时实测）', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('STARBASE_MPV_IDLE_MS');
    expect(src).toContain('跨过空闲回收超时后 B 片仍在播');
  });

  it('门禁可重复跑：片源缺失时自建（不依赖上一次留下的 tmp/）', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('_make-silent-clips.cjs');
    expect(src).toMatch(/if \(!fs\.existsSync\(srcA\) \|\| !fs\.existsSync\(srcB\)\) \{/);
    expect(src).toContain('测试片源缺失，正在离线合成');
  });

  it('门禁覆盖海报全链路（star:// + 0 裂图 + 滚到底部）', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('100% 走 star://poster（无裸豆瓣 URL）');
    expect(src).toContain('滚到底部后底部海报也 0 裂图');
  });

  it('门禁覆盖中字优先与可读轨名', () => {
    const src = read('tools/verify-full.cjs');
    /** v4.2.3：门禁扩成"三部片 × (有中字 + 0 错片) + 落盘编码"，标签随之改写 */
    expect(src).toContain('有中文字幕');
    expect(src).toContain('0 错片（每条都命中所搜片名）');
    expect(src).toContain('轨名可读（不是 16 位哈希）');
    expect(src).toContain('落盘字幕含真实中文（无乱码）');
  });

  it('门禁末尾有 10 行模块结果表', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('全功能静默回归 —— 十大模块结果');
    expect(src).toContain('green === 10');
    expect(src).toContain('禁止打包，必须修完重跑');
  });
});

/* ============================================================
   ⑥ 门禁新增的验收 IPC
   ============================================================ */

describe('v4.2.2 ⑥：stage:wakeHud 验收入口', () => {
  it('contract / preload / ipc 三处都注册了', () => {
    expect(read('src/shared/ipc-contract.ts')).toContain("'stage:wakeHud'");
    expect(read('src/preload/index.ts')).toContain("'stage:wakeHud'");
    expect(read('src/main/ipc.ts')).toContain("handle('stage:wakeHud'");
  });

  it('force 分支跳过遮挡守卫，但不改 actMouseMove 本身', () => {
    const coord = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(coord).toContain('forceWakeHudForVerify(opts: { holdMs?: number } = {}): { visible: boolean; physical: boolean; silent: boolean }');
    /** 原 actMouseMove 的守卫必须还在（产品行为不能被验收改掉） */
    expect(coord).toMatch(/actMouseMove\(\): void \{[\s\S]{0,300}?if \(!this\.hudWakeAllowed\(\)\) return;/);
  });

  it('静默模式下如实报告 physical=false（不伪装成上屏）', () => {
    const coord = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(coord).toContain("process.env['STARBASE_HIDE_WINDOWS'] === '1'");
    expect(coord).toContain('静默=${silent}');
  });

  it('win32Snapshot 暴露 mainVisible（门禁要读主窗真实可见性）', () => {
    const coord = codeOnly(read('src/main/stage/stage-coordinator.ts'));
    expect(coord).toContain('mainVisible: !!this.mainHwnd');
    const contract = codeOnly(read('src/shared/ipc-contract.ts'));
    expect(contract).toContain('readonly mainVisible: boolean;');
  });
});

/* ============================================================
   ⑦ 静默模式绝不上屏：4 处原生 API 拦截（真机白框事故）
   ============================================================ */

describe('v4.2.2 ⑦：HIDE_WINDOWS 下绝不把隐藏窗拽上屏', () => {
  const coord = codeOnly(read('src/main/stage/stage-coordinator.ts'));
  const hud = codeOnly(read('src/main/stage/hud-window.ts'));
  const main = codeOnly(read('src/main/main.ts'));

  it('setFullscreen 不调系统 setFullScreen（会弹 1360×860 纯白空窗）', () => {
    expect(coord).toContain('if (HIDE_WINDOWS) {');
    expect(coord).toContain('静默模式跳过 setFullScreen');
    /** 真正的原生调用必须落在 else 分支里 */
    const at = coord.indexOf('静默模式跳过 setFullScreen');
    const tail = coord.slice(at, at + 320);
    expect(tail).toContain('this.main.setFullScreen(on)');
  });

  it('moveTop 带 !HIDE_WINDOWS 条件', () => {
    expect(coord).toContain('if (!this.fullscreen && !HIDE_WINDOWS) {');
    expect(coord).toContain('this.main.moveTop()');
  });

  it('HUD 三处 showInactive 全部被 HIDE_WINDOWS 拦掉', () => {
    expect(hud).toContain('if (!wasEL && !HIDE_WINDOWS) this.win.showInactive();');
    expect(hud).toContain('if (!HIDE_WINDOWS) this.win.showInactive();');
    expect(hud).toMatch(/showNoActivate\(\): void \{[\s\S]{0,400}?if \(HIDE_WINDOWS\) \{/);
    /** 逻辑可见态仍要更新（验收靠它判断状态机） */
    const at = hud.indexOf('showNoActivate(): void {');
    const body = hud.slice(at, at + 500);
    expect(body).toContain('this.visible = true');
    expect(body).toContain('this.onShown?.()');
  });

  it('setTypingFocusable 静默下不亮窗也不 focus', () => {
    const at = hud.indexOf('setTypingFocusable(on: boolean): boolean {');
    const body = hud.slice(at, at + 900);
    expect(body).toContain('if (!HIDE_WINDOWS) {');
    expect(body).toContain('this.win.focus()');
  });

  it('second-instance 静默下不 restore/show/focus', () => {
    const at = main.indexOf("app.on('second-instance', () => {");
    expect(at).toBeGreaterThan(-1);
    const body = main.slice(at, at + 800);
    expect(body).toContain('if (HIDE_WINDOWS) {');
    expect(body).toContain('静默模式：不唤醒窗口、不抢焦点');
    /** 三个动作都在 HIDE_WINDOWS 之后（即静默分支会提前 return） */
    const silentAt = body.indexOf('if (HIDE_WINDOWS) {');
    expect(body.indexOf('w.restore()')).toBeGreaterThan(silentAt);
    expect(body.indexOf('w.show()')).toBeGreaterThan(silentAt);
    expect(body.indexOf('w.focus()')).toBeGreaterThan(silentAt);
  });

  it('门禁进程外枚举可见窗口，主窗/HUD 上屏即 FAIL', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain('startDeskWatch');
    expect(src).toContain('EnumWindows');
    expect(src).toContain('IsWindowVisible');
    expect(src).toContain('全程主窗口与 HUD 在桌面上 IsWindowVisible 恒为 false');
    /** 绝不走 CDP（会抢渲染线程，把被测对象压死造成假红） */
    const at = src.indexOf('function startDeskWatch()');
    const body = src.slice(at, at + 2600);
    expect(body).not.toContain('invoke(');
    expect(body).toContain('windowsHide: true');
  });

  it('门禁的画面证据走与上屏无关的通道（mpv 解码帧 / naturalWidth）', () => {
    const src = read('tools/verify-full.cjs');
    expect(src).toContain("invoke('mpv:diagScreenshot'");
    expect(src).toContain('screenshot-to-file');
    expect(src).toContain('naturalWidth');
    /** 直播出画：embed-engine 的页面内 `<video>` → canvas 兜底（与合成无关） */
    expect(src).toContain("invoke('live:embedDiag'");
    expect(read('src/main/cctv/embed-engine.ts')).toContain('drawImage');
  });
});
