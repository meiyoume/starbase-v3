/**
 * **v3.7.0 单测**：4 档补帧 / 智能降档 / 搜盘去死锁 / 续播 fast + 精准分类。
 *
 * 全部离线、零网络（搜盘用注入的本地 mock fetch）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SETTINGS, type FxSettings } from '../src/shared/types';
import {
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS, SMOOTH_MOTION_PROPS,
  asSmoothMode, fxToProps, isSmoothOn, nextSmoothDowngrade, normalizeFx,
} from '../src/shared/fx-settings';
import { explainResumeFailure } from '../src/shared/library';
import { simplifyKeyword, normalizeKeyword } from '../src/main/discover/pan-parse';
import { DEFAULT_PAN_SOURCES, PAN_COOLDOWN_MS, PanSearchService } from '../src/main/discover/pan-search';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

export {};

const withMode = (smoothMotion: FxSettings['smoothMotion'], extra: Partial<FxSettings> = {}): FxSettings =>
  ({ ...DEFAULT_FX_SETTINGS, smoothMotion, ...extra });

/* ============================================================
   ① 4 档补帧映射
   ============================================================ */

describe('① 4 档补帧 → mpv 属性映射', () => {
  it('off：audio + interpolation=false（原生直出）', () => {
    const p = fxToProps(withMode('off'), 24);
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
    expect(p['tscale']).toBe('linear');
    expect(p['tscale-clamp']).toBeUndefined();
  });

  it('light：display-resample + linear（最轻）', () => {
    const p = fxToProps(withMode('light'), 24);
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
    expect(p['tscale']).toBe('linear');
    expect(p['tscale-clamp']).toBeUndefined();
  });

  it('standard：display-resample + oversample（mpv 官方影院档）', () => {
    const p = fxToProps(withMode('standard'), 24);
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
    expect(p['tscale']).toBe('oversample');
    expect(p['tscale-clamp']).toBeUndefined();
  });

  it('smooth：display-resample + mitchell + tscale-clamp=0（最强）', () => {
    const p = fxToProps(withMode('smooth'), 24);
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
    expect(p['tscale']).toBe('mitchell');
    expect(p['tscale-clamp']).toBe(0);
  });

  it('4 档的 tscale 互不相同（不是同一套属性的别名）', () => {
    const scales = (['off', 'light', 'standard', 'smooth'] as const)
      .map((m) => fxToProps(withMode(m), 24)['tscale']);
    /** off/light 共用 linear 是设计（关档不参与渲染），但开档三档必须各异 */
    const onScales = [scales[1], scales[2], scales[3]];
    expect(new Set(onScales).size).toBe(3);
  });

  it('interpolation 永远是 boolean（字符串 yes 会让 mpv 静默失效）', () => {
    for (const m of ['off', 'light', 'standard', 'smooth'] as const) {
      expect(typeof fxToProps(withMode(m), 24)['interpolation'], m).toBe('boolean');
    }
  });

  it('SMOOTH_MOTION_PROPS / LABELS / HINTS 四档齐全', () => {
    const modes = ['off', 'light', 'standard', 'smooth'] as const;
    for (const m of modes) {
      expect(SMOOTH_MOTION_PROPS[m], m).toBeTruthy();
      expect(SMOOTH_MOTION_LABELS[m], m).toBeTruthy();
      expect(SMOOTH_MOTION_HINTS[m].length, m).toBeGreaterThan(4);
    }
    expect(SMOOTH_MOTION_LABELS.off).toBe('关闭');
    expect(SMOOTH_MOTION_LABELS.light).toBe('柔和');
    expect(SMOOTH_MOTION_LABELS.standard).toBe('标准');
    expect(SMOOTH_MOTION_LABELS.smooth).toBe('强力');
  });

  it('isSmoothOn：只有 off 是关', () => {
    expect(isSmoothOn('off')).toBe(false);
    expect(isSmoothOn('light')).toBe(true);
    expect(isSmoothOn('standard')).toBe(true);
    expect(isSmoothOn('smooth')).toBe(true);
  });
});

/* ============================================================
   ② 旧 'on' 兼容
   ============================================================ */

describe('② 旧配置 on → light（不破坏用户选择）', () => {
  it("asSmoothMode('on') === 'light'", () => {
    expect(asSmoothMode('on')).toBe('light');
  });

  it('4 个合法值原样通过，脏值回落默认', () => {
    for (const m of ['off', 'light', 'standard', 'smooth'] as const) {
      expect(asSmoothMode(m)).toBe(m);
    }
    expect(asSmoothMode('maybe')).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(asSmoothMode(42)).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(asSmoothMode(null)).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
  });

  it("normalizeFx 把盘上的 'on' 迁成 'light'，且不重置其它字段", () => {
    const s = normalizeFx({
      smoothMotion: 'on', sharpen: 'strong', scaleQuality: 'cinema',
      deband: true, colorStyle: 'vivid', hdrAuto: false,
    });
    expect(s.smoothMotion).toBe('light');
    expect(s.sharpen).toBe('strong');
    expect(s.scaleQuality).toBe('cinema');
    expect(s.deband).toBe(true);
    expect(s.colorStyle).toBe('vivid');
    expect(s.hdrAuto).toBe(false);
  });

  it("'on' 映射到的 light 与当年语义等价（linear）", () => {
    const legacy = fxToProps(normalizeFx({ smoothMotion: 'on' }), 24);
    expect(legacy['tscale']).toBe('linear');
    expect(legacy['video-sync']).toBe('display-resample');
  });
});

/* ============================================================
   ③ 智能逐级降档
   ============================================================ */

describe('③ 丢帧熔断：智能逐级降档', () => {
  it('smooth → light（保留补帧，不直接关）', () => {
    expect(nextSmoothDowngrade('smooth')).toBe('light');
  });

  it('standard → off / light → off', () => {
    expect(nextSmoothDowngrade('standard')).toBe('off');
    expect(nextSmoothDowngrade('light')).toBe('off');
  });

  it('off → null（不再降）', () => {
    expect(nextSmoothDowngrade('off')).toBeNull();
  });

  it('降档链是单调递减且必然收敛到 off（不会来回跳）', () => {
    const chain: string[] = [];
    let cur: FxSettings['smoothMotion'] | null = 'smooth';
    while (cur) { chain.push(cur); cur = nextSmoothDowngrade(cur); }
    expect(chain).toEqual(['smooth', 'light', 'off']);
  });

  it('ipc 的熔断按档位分叉：smooth 走 light，其余走 off', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('const tripFxBreaker');
    const body = ipc.slice(at, at + 3200);
    expect(body).toContain('nextSmoothDowngrade(cur.smoothMotion)');
    expect(body).toContain("fx?.set({ smoothMotion: 'light' })");
    expect(body).toContain('已自动降为柔和档');
    expect(body).toContain('fastDisableSmooth()');
  });

  it('降档只写 tscale 相关属性，绝不重发 scaler（否则重建视频链再丢一批）', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('const tripFxBreaker');
    const body = ipc.slice(at, at + 3200);
    const downBlock = body.slice(body.indexOf("smoothMotion: 'light'"), body.indexOf('已自动降为柔和档'));
    expect(downBlock).not.toContain("'scale'");
    expect(downBlock).not.toContain("'cscale'");
    expect(downBlock).not.toContain("'dscale'");
    expect(downBlock).toContain("tscale: 'linear'");
  });
});

/* ============================================================
   ④ 高帧率片源仍然跳过
   ============================================================ */

describe('④ ≥48fps 片源：任何开档都不插帧', () => {
  it('四档在 60fps 片源上都落到 audio/false', () => {
    for (const m of ['off', 'light', 'standard', 'smooth'] as const) {
      const p = fxToProps(withMode(m), 60);
      expect(p['video-sync'], m).toBe('audio');
      expect(p['interpolation'], m).toBe(false);
    }
  });

  it('界面文案如实说明"已是高帧率，无需补帧"', () => {
    const fx = read('src/shared/fx-settings.ts');
    expect(fx).toContain('已是高帧率');
  });
});

/* ============================================================
   ⑤ 续播：fast:true + 精准错误分类
   ============================================================ */

describe('⑤ 首页继续观看 → 分享续播', () => {
  it('续播分享统一传 fast: true（与发现页一键起播同一条快速路径）', () => {
    const app = read('src/renderer/app/App.tsx');
    const at = app.indexOf('resumeFromHistory');
    expect(at).toBeGreaterThan(-1);
    const body = app.slice(at, at + 6000);
    expect(body).toContain("{ rawText: shareKey, fast: true }");
    /** 不允许再出现漏传 fast 的旧调用 */
    expect(body).not.toContain("{ rawText: shareKey }");
  });

  it('分享失败且有 fid → 用 playFile 兜底（云盘文件还在就秒播）', () => {
    const app = read('src/renderer/app/App.tsx');
    const at = app.indexOf('resumeFromHistory');
    const body = app.slice(at, at + 6000);
    expect(body).toContain("bridge().invoke('quark:playFile', h.fid)");
    expect(body).toContain('已用云盘里的同一份文件起播');
  });

  it('shareToken 空 stoken → BAD_INPUT（不是 NETWORK）', () => {
    const api = read('src/main/quark/api.ts');
    const at = api.indexOf('async shareToken(');
    const body = api.slice(at, at + 2600);
    expect(body).toContain('if (!st) {');
    expect(body).toContain("appError('BAD_INPUT'");
    expect(body).not.toMatch(/if \(!st\) return fail\(appError\('NETWORK'/);
  });

  it('夸克分享失效码 41012/41031/41008/41010/41011 全部归入死链', () => {
    const eb = read('src/main/quark/error-body.ts');
    expect(eb).toContain('/41012|41031|41008|41010|41011/');
  });

  it('限流单独分类为 RATE_LIMIT，并给人话', () => {
    const api = read('src/main/quark/api.ts');
    const at = api.indexOf('async shareToken(');
    expect(api.slice(at, at + 2200)).toContain("appError('RATE_LIMIT'");
  });

  it('file not found（21001）→ 作废 fid 并重新转存一次', () => {
    const svc = read('src/main/quark/service.ts');
    expect(svc).toContain('isFileNotFound(dl.error) && !opts.skipReuse');
    expect(svc).toContain('this.cleaner.forgetBroken(cloudFid)');
    expect(svc).toContain('return this.playResolved(res, i, { skipReuse: true })');
  });

  it('CloudCleaner 提供 forgetBroken（作废死 fid）', () => {
    const cc = read('src/main/quark/cloud-cleaner.ts');
    expect(cc).toContain('forgetBroken(fid: string): boolean {');
    /** 必须真的从账本移除，否则还会被 tryReuse 命中 */
    expect(cc).toContain('this.ledger.entries.splice(');
    expect(cc).toContain('this.queueRemove(fid)');
  });
});

/* ============================================================
   ⑥ explainResumeFailure 精准分类
   ============================================================ */

describe('⑥ 续播失败人话：只在真网络问题时才提网络', () => {
  it('21001 file not found → 文件不存在（不是网络）', () => {
    const msg = explainResumeFailure(
      { code: 'NETWORK', message: '这条视频打不开：夸克接口返回 404，请稍后再试', detail: 'status=404 code=21001 message=file not found' },
      'HUANY',
    );
    expect(msg).toContain('文件已经不存在');
    expect(msg).not.toContain('网络');
  });

  it('分享失效码 → 分享链接已失效', () => {
    const msg = explainResumeFailure({ code: 'BAD_INPUT', message: 'x', detail: 'code=41012' }, 'T');
    expect(msg).toContain('分享链接已经失效');
    expect(msg).not.toContain('网络');
  });

  it('提取码 / 空 stoken → 提取码不对', () => {
    const msg = explainResumeFailure({ code: 'BAD_INPUT', message: '提取码不对，或这条分享已经失效' }, 'T');
    expect(msg).toContain('提取码');
  });

  it('限流 → 等 15 秒（不是网络）', () => {
    const msg = explainResumeFailure({ code: 'RATE_LIMIT', message: '夸克请求太频繁' }, 'T');
    expect(msg).toContain('15 秒');
    expect(msg).not.toContain('网络');
  });

  it('RATE_LIMIT 不带 code 也能从文案识别', () => {
    const msg = explainResumeFailure({ code: 'NETWORK', message: '夸克返回 429 too many requests' }, 'T');
    expect(msg).toContain('频繁');
  });

  it('无可用流 → 换清晰度/换源', () => {
    const msg = explainResumeFailure({ code: 'NETWORK', message: '夸克播放接口没有返回可用的视频流' }, 'T');
    expect(msg).toContain('可播流');
  });

  it('真超时才说网络连接超时', () => {
    const msg = explainResumeFailure({ code: 'NETWORK', message: '请求超时（12000ms）' }, 'T');
    expect(msg).toContain('网络连接超时');
  });

  it('AUTH 优先：任何文案都先给扫码登录', () => {
    const msg = explainResumeFailure({ code: 'AUTH', message: 'file not found 41012' }, 'T');
    expect(msg).toContain('扫码登录');
  });

  it('片名出现在文案里（用户知道是哪一条）', () => {
    expect(explainResumeFailure({ code: 'BAD_INPUT', message: 'x' }, 'HUANY')).toContain('「HUANY」');
  });
});

/* ============================================================
   ⑦ 搜盘：去 60 秒死锁 + 按源独立节流 + 限流冷却
   ============================================================ */

describe('⑦ 搜盘稳定化', () => {
  it('源码里不再有 PAN_FAIL_TTL_MS（60 秒失败死锁已删）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    /** 只允许在解释"为什么删掉它"的注释里出现，不允许是真实声明 */
    expect(ps).not.toMatch(/export const PAN_FAIL_TTL_MS/);
    expect(ps).not.toMatch(/PAN_FAIL_TTL_MS\s*=\s*\d/);
  });

  it('超时/5xx 不写冷却；只有 403/429 写', () => {
    const ps = read('src/main/discover/pan-search.ts');
    const at = ps.indexOf('private async searchOne(');
    const body = ps.slice(at, at + 6000);
    /** 403/429 分支写 cooldown */
    expect(body).toContain("if (res.status === 403 || res.status === 429)");
    expect(body).toContain('this.cooldownUntilByHost.set(host, Date.now() + PAN_COOLDOWN_MS)');
    /** 超时/5xx 的收尾分支不写冷却 */
    const tail = body.slice(body.lastIndexOf('超时 / 5xx / 网络异常'));
    expect(tail).not.toContain('cooldownUntilByHost.set');
  });

  it('节流按源域名分桶（Map<host, ts>），不是全局单值', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('private readonly lastHitByHost = new Map<string, number>()');
    expect(ps).toContain('private readonly cooldownUntilByHost = new Map<string, number>()');
    /** 旧的全局锁字段必须消失 */
    expect(ps).not.toContain('private lastNetworkAt');
  });

  it('0 条且有源失败 → 不写缓存（下次立刻重试）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('0 条且有源失败 → 不写缓存');
  });

  it('0 条且未被限流 → 自动用精简词补搜一次', () => {
    const ps = read('src/main/discover/pan-search.ts');
    /**
     * v3.7.1：判据从「至少一个源 ok」放宽到「没有源在限流冷却」。
     * 上游成段变慢时所有源都是超时（`ok=false`），旧的 `some(s => s.ok)`
     * 恰好把最该补搜的场景挡住（真机：三个关键词全 0 条）。
     */
    expect(ps).toContain('const rateLimited = r.sources.some((s) => (s.retryAfterMs ?? 0) > 0)');
    expect(ps).toContain('if (!r.items.length && !rateLimited)');
    expect(ps).toContain('simplifyKeyword(q)');
    expect(ps).toContain('usedQuery: alt');
  });

  it('超时只打 1 次不补打（把预算让给精简词补搜）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    /** 超时补打要多吃 1.5s + 12s，正好把 25s 整轮预算吃干 */
    expect(ps).toMatch(/if \(aborted\) break;/);
    expect(ps).toContain('超时只打 1 次，5xx 才重试');
  });

  it('PAN_COOLDOWN_MS 是 60 秒（明确限流才等 1 分钟）', () => {
    expect(PAN_COOLDOWN_MS).toBe(60_000);
  });

  it('内置源不止一个（有备援），且都是 https + {kw} 占位', () => {
    expect(DEFAULT_PAN_SOURCES.length).toBeGreaterThanOrEqual(2);
    for (const s of DEFAULT_PAN_SOURCES) {
      expect(s.endpoint).toMatch(/^https:\/\//);
      expect(s.endpoint).toContain('{kw}');
      expect(s.enabled).toBe(true);
    }
  });

  /**
   * **同域源先主后备**（v3.7.0 真机修正）：两条内置源同一域名，
   * 每轮都并发打会让请求量翻倍 → 连搜 3 个词就被 403 锁 60 秒。
   */
  it('同域只先打主源，主源 0 条才用备援补一次', () => {
    const ps = read('src/main/discover/pan-search.ts');
    const at = ps.indexOf('private async runAll(');
    const body = ps.slice(at, at + 3000);
    expect(body).toContain('const byHost = new Map<string, PanSourceConfig[]>()');
    expect(body).toContain('list.slice(1)');
    expect(body).toContain('if (backups.length && budgetLeft > 2000)');
    /** 不允许再出现"每轮同域全部并发"的旧写法 */
    expect(body).not.toContain('hostsThisRound');
  });

  it('已有结果就不再为慢源补打（省 12s+1.5s）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('opts.state && opts.state.gotResults');
    expect(ps).toContain('已有别的源出结果 → 放弃补打');
  });

  it('节流间隔收紧到 4 秒（有精确 403/429 冷却兜底后不必干等 8 秒）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('export const PAN_MIN_INTERVAL_MS = 4000');
  });

  it('整轮时间预算 25 秒，超预算不再补备援（防 44 秒转圈）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('export const PAN_ROUND_BUDGET_MS = 25000');
    expect(ps).toContain('budgetLeft > 2000');
    expect(ps).toContain('跳过备援补搜');
  });
});

/* ============================================================
   ⑧ simplifyKeyword
   ============================================================ */

describe('⑧ 关键词精简（自动降级补搜）', () => {
  it('去掉规格词，只留片名', () => {
    const out = simplifyKeyword('流浪地球 2160p HDR DDP5.1 国语中字');
    expect(out).toContain('流浪地球');
    expect(out).not.toContain('2160p');
    expect(out.toLowerCase()).not.toContain('hdr');
  });

  it('中英混排取中文段', () => {
    const out = simplifyKeyword('The Wandering Earth 流浪地球');
    expect(out).toBe('流浪地球');
  });

  it('长英文标题退化取前 3 个词', () => {
    const out = simplifyKeyword('La Bola Negra Qshan Directors Cut Extended Edition');
    expect(out.split(/\s+/).length).toBeLessThanOrEqual(3);
  });

  it('已经是单一片名 → 返回空串（调用方据此跳过补搜）', () => {
    expect(simplifyKeyword('繁花')).toBe('');
  });

  it('空输入返回空串', () => {
    expect(simplifyKeyword('')).toBe('');
    expect(simplifyKeyword('   ')).toBe('');
  });

  it('normalizeKeyword 先去年份/季数（副标题只去冒号）', () => {
    expect(normalizeKeyword('庆余年 (2019) 第二季')).toBe('庆余年');
    expect(normalizeKeyword('庆余年：新篇')).toBe('庆余年 新篇');
  });
});

/* ============================================================
   ⑨ 前端：限流倒计时 + 重试闭环
   ============================================================ */

describe('⑨ 搜空/限流的前端闭环', () => {
  it('PanResultList 空态给「X 秒后可重试」+ 重试按钮', () => {
    const ui = read('src/renderer/app/PanSearch.tsx');
    expect(ui).toContain('源站限流，${Math.ceil(retryMs / 1000)} 秒后可重试');
    expect(ui).toContain('data-role="pan-retry"');
    expect(ui).toContain('限流中（${Math.ceil(retryMs / 1000)}s）');
  });

  it('空态区分"限流 / 有源失败 / 真没资源"三种', () => {
    const ui = read('src/renderer/app/PanSearch.tsx');
    expect(ui).toContain('搜盘源正在限流');
    expect(ui).toContain('这次没搜到（有源没响应）');
    expect(ui).toContain('没搜到可用的夸克资源');
  });

  it('重试按钮真的走 force 强刷', () => {
    const dp = read('src/renderer/app/DiscoverPage.tsx');
    expect(dp).toContain("onRetry={() => void runPanSearch(panKw, true)}");
  });
});

/* ============================================================
   ⑩ CmdBar 防抖 + 豆瓣退避 + 直搜强制刷新
   ============================================================ */

describe('⑩ 搜索防风控', () => {
  it('CmdBar 联想防抖放宽到 550ms', () => {
    const cb = read('src/renderer/app/CmdBar.tsx');
    expect(cb).toContain('}, 550);');
    expect(cb).not.toContain('}, 380);');
  });

  it('同词短缓存 + 过期响应令牌（不覆盖新结果）', () => {
    const cb = read('src/renderer/app/CmdBar.tsx');
    expect(cb).toContain('hitsCache');
    expect(cb).toContain('reqSeq');
    expect(cb).toContain('mySeq !== reqSeq.current');
  });

  it('豆瓣 suggest 空/失败 → 带退避补打一次', () => {
    const svc = read('src/main/discover/service.ts');
    const at = svc.indexOf('async search(');
    const body = svc.slice(at, at + 2600);
    expect(body).toContain('setTimeout(r, 400)');
    expect(body).toContain('suggest 重试仍为空');
    /** 兜底接口也要重试 */
    expect(body).toContain('setTimeout(r, 600)');
  });
});
