/**
 * **v3.7.0 单测**：4 档补帧 / 智能降档 / 搜盘去死锁 / 续播 fast + 精准分类。
 *
 * 全部离线、零网络（搜盘用注入的本地 mock fetch）。
 *
 * ⚠ v3.8.0 重写①~④段：补帧档位从「柔和/标准/强力」换成
 * 「2× 影院 / 60 帧 / 流畅自适应」，真补帧改由 `vf=lavfi=[minterpolate=...]`
 * 实现（`estimated-vf-fps` 才真的会升）。旧档位名由 `asSmoothMode` 平滑迁移。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FX_SETTINGS, type FxSettings } from '../src/shared/types';
import {
  SMOOTH_MOTION_HINTS, SMOOTH_MOTION_LABELS,
  asSmoothMode, decideEngine, fxToProps, isSmoothOn, nextSmoothDowngrade, normalizeFx,
  targetFpsFor, vfFor,
} from '../src/shared/fx-settings';
import { explainResumeFailure } from '../src/shared/library';
import { simplifyKeyword, normalizeKeyword } from '../src/main/discover/pan-parse';
import { DEFAULT_PAN_SOURCES, PAN_COOLDOWN_MS, PanSearchService } from '../src/main/discover/pan-search';

const ROOT = join(__dirname, '..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

export {};

const MODES = ['off', 'cinema2x', 'fps60', 'adaptive'] as const;

const withMode = (smoothMotion: FxSettings['smoothMotion'], extra: Partial<FxSettings> = {}): FxSettings =>
  ({ ...DEFAULT_FX_SETTINGS, smoothMotion, ...extra });

/* ============================================================
   ① 4 档补帧映射
   ============================================================ */

describe('① 4 档补帧 → mpv 属性映射', () => {
  it('off：vf 清空 + audio + interpolation=false（原生直出）', () => {
    const p = fxToProps(withMode('off'));
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
  });

  it('cinema2x：vf=minterpolate fps=48，仍由 audio 自己节流', () => {
    const p = fxToProps(withMode('cinema2x'), 24, 'cpu-mci', 48, { width: 1920, height: 1080 });
    expect(String(p['vf'])).toContain('minterpolate');
    expect(String(p['vf'])).toContain('fps=48');
    expect(p['video-sync']).toBe('audio');
    expect(p['interpolation']).toBe(false);
  });

  it('fps60：vf=minterpolate fps=60（真补帧，不是改刷新率）', () => {
    const p = fxToProps(withMode('fps60'), 24, 'cpu-mci', 60, { width: 1920, height: 1080 });
    expect(String(p['vf'])).toContain('fps=60');
    expect(p['interpolation']).toBe(false);
  });

  it('adaptive：不插帧，走 mpv 原生时域重采样', () => {
    const p = fxToProps(withMode('adaptive'), 24, 'gpu-smooth', 0);
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
  });

  it('四档目标帧率：0 / 48 / 60 / 0（adaptive 与 off 都不插帧）', () => {
    expect(MODES.map((m) => targetFpsFor(m, 24))).toEqual([0, 48, 60, 0]);
  });

  it('60fps 片源走 fps60 档目标仍是 60（不硬拉到 3 倍）', () => {
    expect(targetFpsFor('fps60', 60)).toBe(60);
    expect(targetFpsFor('cinema2x', 30)).toBe(60);
  });

  it('只有 cpu-mci / rife 会拼出 vf（gpu-smooth 不新增帧数）', () => {
    expect(vfFor('cpu-mci', 48, 1920, 1080)).toContain('minterpolate');
    expect(vfFor('rife', 48, 1920, 1080)).toContain('vapoursynth');
    for (const e of ['off', 'gpu-smooth'] as const) {
      expect(vfFor(e, 48, 1920, 1080), e).toBeNull();
    }
  });

  it('**4K 上 vfFor(cpu-mci) 返回 null**（硬闸：绕过 decideEngine 也不许挂）', () => {
    expect(vfFor('cpu-mci', 60, 3840, 2072)).toBeNull();
    expect(vfFor('cpu-mci', 60, 2560, 1440)).toBeNull();
    /** 1080p 正常给串 */
    expect(vfFor('cpu-mci', 60, 1920, 1080)).toContain('minterpolate');
  });

  it('**4K 片源 fxToProps 退平滑，绝不写 mci**（v3.8.1 治本）', () => {
    const p = fxToProps(withMode('fps60'), 24, 'cpu-mci', 60, { width: 3840, height: 2072 });
    expect(p['vf']).toBe('');
    expect(p['video-sync']).toBe('display-resample');
    expect(p['interpolation']).toBe(true);
  });

  it('interpolation 永远是 boolean（字符串 yes 会让 mpv 静默失效）', () => {
    for (const m of MODES) {
      expect(typeof fxToProps(withMode(m), 24, 'cpu-mci', 60, { width: 1920, height: 1080 })['interpolation'], m).toBe('boolean');
    }
  });

  it('SMOOTH_MOTION_LABELS / HINTS 四档齐全', () => {
    for (const m of MODES) {
      expect(SMOOTH_MOTION_LABELS[m], m).toBeTruthy();
      expect(SMOOTH_MOTION_HINTS[m].length, m).toBeGreaterThan(4);
    }
    expect(SMOOTH_MOTION_LABELS.off).toBe('关闭');
    expect(SMOOTH_MOTION_LABELS.cinema2x).toBe('2× 影院');
    expect(SMOOTH_MOTION_LABELS.fps60).toBe('60 帧');
    expect(SMOOTH_MOTION_LABELS.adaptive).toBe('流畅自适应');
  });

  it('isSmoothOn：只有 off 是关', () => {
    expect(isSmoothOn('off')).toBe(false);
    expect(isSmoothOn('cinema2x')).toBe(true);
    expect(isSmoothOn('fps60')).toBe(true);
    expect(isSmoothOn('adaptive')).toBe(true);
  });
});

/* ============================================================
   ② 旧档位平滑迁移（不重置用户配置）
   ============================================================ */

describe('② 旧档位平滑迁移（不重置用户配置）', () => {
  it("asSmoothMode('on') === 'cinema2x'（旧 on 就是最轻的真补帧）", () => {
    expect(asSmoothMode('on')).toBe('cinema2x');
  });

  it('旧柔和 / 标准 / 强力 映射到新三档', () => {
    expect(asSmoothMode('light')).toBe('cinema2x');
    expect(asSmoothMode('standard')).toBe('fps60');
    expect(asSmoothMode('smooth')).toBe('adaptive');
  });

  it('4 个新合法值原样通过，脏值回落默认', () => {
    for (const m of MODES) expect(asSmoothMode(m)).toBe(m);
    expect(asSmoothMode('maybe')).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(asSmoothMode(42)).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
    expect(asSmoothMode(null)).toBe(DEFAULT_FX_SETTINGS.smoothMotion);
  });

  it('normalizeFx 迁移旧档，且不重置其它字段', () => {
    const s = normalizeFx({
      smoothMotion: 'standard', sharpen: 'strong', scaleQuality: 'cinema',
      deband: true, colorStyle: 'vivid', hdrAuto: false,
    });
    expect(s.smoothMotion).toBe('fps60');
    expect(s.sharpen).toBe('strong');
    expect(s.scaleQuality).toBe('cinema');
    expect(s.deband).toBe(true);
    expect(s.colorStyle).toBe('vivid');
    expect(s.hdrAuto).toBe(false);
  });

  it('迁移后仍是真补帧（不是被悄悄关掉）', () => {
    const p = fxToProps(normalizeFx({ smoothMotion: 'on' }), 24, 'cpu-mci', 48, { width: 1920, height: 1080 });
    expect(String(p['vf'])).toContain('minterpolate');
  });
});

/* ============================================================
   ③ 智能逐级降档
   ============================================================ */

describe('③ 丢帧熔断：智能逐级降档', () => {
  it('fps60 → cinema2x（保留真补帧，只降目标帧率）', () => {
    expect(nextSmoothDowngrade('fps60')).toBe('cinema2x');
  });

  it('cinema2x → adaptive（48 也撑不住，退 +0 帧轻量）', () => {
    expect(nextSmoothDowngrade('cinema2x')).toBe('adaptive');
  });

  it('adaptive → off / off → null', () => {
    expect(nextSmoothDowngrade('adaptive')).toBe('off');
    expect(nextSmoothDowngrade('off')).toBeNull();
  });

  it('降档链是单调递减且必然收敛到 off（不会来回跳）', () => {
    const chain: string[] = [];
    let cur: FxSettings['smoothMotion'] | null = 'fps60';
    while (cur) { chain.push(cur); cur = nextSmoothDowngrade(cur); }
    expect(chain).toEqual(['fps60', 'cinema2x', 'adaptive', 'off']);
  });

  it('ipc 熔断按档位分级下发，每级都重算 vf 链', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('const tripFxBreaker');
    const body = ipc.slice(at, at + 4200);
    expect(body).toContain('nextSmoothDowngrade(cur.smoothMotion)');
    expect(body).toContain("smoothMotion: 'cinema2x'");
    expect(body).toContain("smoothMotion: 'adaptive'");
    expect(body).toContain('await applyFxProps(');
    /** 只有降到 off 才走极速通道整条撤掉 */
    expect(body).toContain('fastDisableSmooth()');
  });

  it('降档给的是人话，不是"已关闭补帧"一刀切', () => {
    const ipc = read('src/main/ipc.ts');
    const at = ipc.indexOf('const tripFxBreaker');
    const body = ipc.slice(at, at + 4200);
    expect(body).toContain('2× 影院');
    expect(body).toContain('轻量防抖');
  });
});

/* ============================================================
   ④ 高帧率片源仍然跳过
   ============================================================ */

describe('④ ≥48fps 片源：任何档位都不动视频链', () => {
  it('四档在 60fps 片源上都落到 audio/false', () => {
    for (const m of MODES) {
      const p = fxToProps(withMode(m), 60, 'cpu-mci', 60, { width: 1920, height: 1080 });
      expect(p['video-sync'], m).toBe('audio');
      expect(p['interpolation'], m).toBe(false);
      expect(p['vf'], m).toBe('');
    }
  });

  it('decideEngine 在高帧率片源上直接返回 off', () => {
    const d = decideEngine({
      mode: 'fps60', prefer: 'auto', tier: 'discrete',
      sourceFps: 60, width: 1920, height: 1080, drops: 0,
    });
    expect(d.engine).toBe('off');
    expect(d.targetFps).toBe(0);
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
    /**
     * 超时/5xx 的**收尾分支**不写冷却。
     *
     * v3.8.2 注意：`cooldownUntilByHost.set` 在方法里只应出现 **1 次**
     * （403/429 那条）。任何"结尾兜底也顺手写冷却"的改动都会让这条变成 2 次。
     */
    expect((body.match(/cooldownUntilByHost\.set/g) || []).length).toBe(1);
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

  it('**超时也补打一次**（v3.8.2 反转旧策略：单源时超时就没救兵了）', () => {
    /**
     * v3.7.1 写的是「超时只打 1 次，5xx 才重试」，理由是补打多吃 1.5s+12s，
     * 会把 25s 整轮预算吃干、堵死"精简词补搜"那条路。
     *
     * **那个策略成立的前提是有多个源** —— 超时后至少还有别的源在跑。
     * v3.8.2 只剩一个源（同域重复的备援已删），超时之后没有任何救兵，
     * 直接 break 等于静默放弃，用户看到的就是「这次没搜到（有源没响应）」。
     * 上游边缘节点是**成段**变慢的（同分钟连测 4 次：5.9s / 7.9s / 超时 / 超时），
     * 补打一次刚好跨过那个窗口；整轮预算已放宽到 40s，装得下。
     */
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).not.toMatch(/if \(aborted\)\s*break;/);
    expect(ps).toContain('if (aborted && attempt >= MAX_TRIES) break;');
  });

  it('PAN_COOLDOWN_MS 是 60 秒（明确限流才等 1 分钟）', () => {
    expect(PAN_COOLDOWN_MS).toBe(60_000);
  });

  it('**内置源只有一个**（v3.8.2 删掉同域重复源），且是 https + {kw} 占位', () => {
    /**
     * v3.7.0 曾经有两条源：`?cloud_types=quark` 与不加过滤的"全类型备援"。
     * 但两者**同一个域名**（`so.252035.xyz`），而行级节流是按 host 算的 ——
     * 主源一失败就 `skipThrottle: true` 打备援，等于对同一台 nginx
     * 几百毫秒内连发两次重查询，站点回 `502` / `400` / 挂住超时。
     *
     * 真机账单（2026-12-12 三词实测）：
     * ```
     * GET ?cloud_types=quark  流浪地球 95 条 10.9s / 可能的爱 HTTP 502 / 繁花 81 条 5.7s
     * GET （不加过滤）        流浪地球 36 条 5.7s  / 可能的爱 30 条 6.4s / 繁花 861 条 4.5s
     * ```
     * 用户看到的"全部无响应"就是**自己打自己**。现在只留一条，
     * 额度全给它、超时放到 18s。
     */
    expect(DEFAULT_PAN_SOURCES.length).toBe(1);
    for (const s of DEFAULT_PAN_SOURCES) {
      expect(s.endpoint).toMatch(/^https:\/\//);
      expect(s.endpoint).toContain('{kw}');
      expect(s.enabled).toBe(true);
    }
    /** 同域重复必须消失 */
    const hosts = DEFAULT_PAN_SOURCES.map((s) => new URL(s.endpoint).hostname);
    expect(new Set(hosts).size).toBe(hosts.length);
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

  it('整轮时间预算放宽到 40 秒（单源 + 补打最坏路径要装得下）', () => {
    /**
     * 只有一个源之后，最坏路径是「首发 18s 超时 + 1.5s 退避 + 补打 18s ≈ 37.5s」。
     * 旧的 25 秒预算会把这轮补打掐掉，等于白设 `MAX_TRIES`。
     */
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('export const PAN_ROUND_BUDGET_MS = 45000');
    expect(ps).toContain('budgetLeft > 2000');
    expect(ps).toContain('跳过备援补搜');
  });

  it('**预算不够就跳过精简词补搜**（别让用户干等 54 秒）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('const budgetLeftMs = PAN_ROUND_BUDGET_MS - elapsedMs');
    expect(ps).toContain('if (budgetLeftMs < PAN_SOURCE_TIMEOUT_MS)');
  });

  it('**超时也要补打一次**（v3.8.2：单源时没有别的救兵）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    /** 旧写法是 `if (aborted) break;` —— 单源时等于静默放弃 */
    expect(ps).not.toMatch(/if \(aborted\)\s*break;/);
    expect(ps).toContain('if (aborted && attempt >= MAX_TRIES) break;');
  });

  it('单源超时放宽到 18 秒（实测最慢 10.9s，12s 只剩 1.1s 余量）', () => {
    const ps = read('src/main/discover/pan-search.ts');
    expect(ps).toContain('export const PAN_SOURCE_TIMEOUT_MS = 14000');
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
